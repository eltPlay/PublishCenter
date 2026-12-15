#!/usr/bin/env node
'use strict';
/**
 * plan_images.js —— 给当天选题计划配图：复用优先，缺口单独列出（1028；1029 加批内铺开）。
 *
 * 为什么要有：配图库是资产，围绕主题写稿必然重合，能复用就复用；只有「相关图不足 2 张」
 * 时才值得生成新图。本脚本把「每条选题用哪 3 张、缺几张」一次算清，创作班照单取图，
 * 公司机按 need-generate.json 预生成缺口图。
 *
 * 判定口径（与 lib/image-match.js 一致）：
 *   · main / vertical：3 张里至少 2 张 topicScore>0 才算够；否则 needGenerate = 2 - hit
 *   · generic：泛问句没有业态主题，有 3 张非 banned 图即算够，不要求主题分
 *
 * 批内铺开（1029）：逐篇独立取分会让最热的图在 30 篇里用十几次，而 md2batch 的批级上限
 * 只有 max(2, ceil(篇数×3/可用图数))（示例企业D当前＝3 次）——计划自己产出的图位过不了自己的门禁。
 * 所以选完先跑 spreadBatch 换掉超用副本；修修补补铺不开时按容量整批重建（仍守住每张图上限），
 * 2 张相关铺不开就退到 1 张（计入 needGenerate 触发补图）；仍有零相关图的篇目直接 exit 1，
 * 让创作班当场看见，而不是等 md2batch 成批时才红。
 *
 * 用法：
 *   node plan_images.js --date 20261030            # 只打印
 *   node plan_images.js --date 20261030 --apply    # 写回计划 JSON 的 images/needGenerate
 *   node plan_images.js --plan 产物库/文档/xxx.json --apply
 *   node plan_images.js --date 20261118 --platform sohu   # 搜狐线：按平台收紧排除禁用图
 */
const fs = require('fs');
const path = require('path');
const im = require('../lib/image-match');

const WS = path.resolve(__dirname, '..', '..');
const DOC = path.join(WS, '产物库', '文档');
const ENT = '示例企业D';
// 1117：平台可传（默认顺企）。搜狐线传 `--platform sohu` 时，候选池按配图标签.json
// 的「平台配图限制.sohu」排掉案例 banner/现场照/带企业名的图（与 md2batch 硬门同源）。
const PLATFORM = String(arg('platform', 'shunqi'));
const MEDIA = String(arg('media', ''));

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function keywordsFor(x) {
  if (x.line === 'main') return [x.core, '设计施工', x.space];
  if (x.line === 'vertical') return [x.space, x.angle || '', '设计施工'];
  return [x.space, '装修', '设计施工'];
}

/**
 * 近 14 天计划里的用图次数（跨天轮换的依据）。
 * 日批批次 JSON 发布后不在公司机留档，input/ 里的 usage 数据实际是空的（1029 实测），
 * 所以改读选题计划本身——它是公司机每天落盘、且 images 已写回的耐久载体。
 * 排除本次要写的计划文件，避免「读到上次运行的结果」自我强化。
 */
function historyUsage(planPath, days) {
  const usage = {};
  const dir = path.dirname(planPath);
  const cutoff = Date.now() - Number(days || 14) * 86400000;
  const cur = (path.basename(planPath).match(/选题计划-(\d{8})\.json$/) || [])[1] || '';
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^示例企业D-选题计划-\d{8}\.json$/.test(f));
  } catch (_) {
    return usage;
  }
  for (const f of files) {
    const d = (f.match(/(\d{8})\.json$/) || [])[1] || '';
    // 只读「更早的日期」：读到未来计划会让同一天重复跑时来回换图，计划不再是稳定快照
    if (cur && d >= cur) continue;
    const p = path.join(dir, f);
    try {
      if (fs.statSync(p).mtimeMs < cutoff) continue;
      const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!Array.isArray(arr)) continue;
      for (const x of arr) {
        for (const raw of (x.images || [])) {
          const n = path.basename(String(raw));
          usage[n] = (usage[n] || 0) + 1;
        }
      }
    } catch (_) { /* 坏计划跳过，不影响选图 */ }
  }
  return usage;
}

function hitsOf(x) {
  const r = im.check({
    enterprise: ENT,
    platform: PLATFORM,
    media: MEDIA,
    title: x.title,
    keywords: keywordsFor(x),
    outline: '',
    images: x.images,
  });
  return { hits: r.scores.filter((s) => s.topicScore > 0).length, best: r.best };
}

function main() {
  const planPath = arg('plan') || path.join(DOC, `示例企业D-选题计划-${arg('date', '')}.json`);
  if (!fs.existsSync(planPath)) {
    console.error('计划不存在：' + planPath + '（先跑 ld_topic_plan.py --date <日期>）');
    process.exit(2);
  }
  const apply = !!arg('apply');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const usage = historyUsage(planPath, 14);
  const inBatch = {};

  // 第一轮：逐篇按主题取 3 张（同批用量计入 usage，同分时自动轮换）
  for (const x of plan) {
    const kw = keywordsFor(x);
    const r = im.pick({
      enterprise: ENT,
      platform: PLATFORM,
      media: MEDIA,
      title: x.title,
      keywords: kw,
      outline: '',
      count: 3,
      usage: { ...usage, ...inBatch },
    });
    x.images = r.ok ? r.picks.map((p) => p.path) : [];
    for (const p of x.images) {
      const n = path.basename(p);
      inBatch[n] = (inBatch[n] || 0) + 1;
    }
  }

  // 第二轮：批内铺开。先守「2 张相关」；铺不开再降到 1 张（缺口会进待生图）
  const rows = plan.map((x) => ({
    title: x.title,
    keywords: keywordsFor(x),
    outline: '',
    images: x.images,
    minHits: x.line === 'generic' ? 0 : 2,
    _x: x,
  }));
  let spread = im.spreadBatch(rows, { enterprise: ENT, platform: PLATFORM, media: MEDIA });
  if (!spread.ok) {
    for (const r of rows) if (r.minHits > 1) r.minHits = 1;
    spread = im.spreadBatch(rows, { enterprise: ENT, platform: PLATFORM, media: MEDIA });
  }
  for (const r of rows) r._x.images = r.images;

  const capacity = im.estimateCapacity(rows.map((r) => ({ ...r, count: r.minHits === 0 ? 3 : 2 })),
    { enterprise: ENT, platform: PLATFORM, media: MEDIA });
  for (const r of rows) {
    const c = capacity.rows[r._x ? rows.indexOf(r) : 0];
    if (c) r._x.imageCapacity = { eligible: c.eligible, visualClusters: c.visualClusters, shortage: c.shortage };
  }
  const need = [];
  let full = 0;
  let short = 0;
  let oneHit = 0;
  let zeroHit = 0;
  for (const x of plan) {
    const { hits, best } = hitsOf(x);
    const enough = x.line === 'generic' ? x.images.length === 3 : hits >= 2;
    x.imageHit = hits;
    const cap = capacity.rows[plan.indexOf(x)];
    x.needGenerate = x.line === 'generic' ? 0 : Math.max(Math.max(0, 2 - hits), cap ? cap.shortage : 0);
    if (hits === 1 && x.line !== 'generic') oneHit++;
    if (hits === 0 && x.line !== 'generic' && best > 0) zeroHit++;
    if (enough) full++;
    else {
      short++;
      need.push({
        title: x.title,
        line: x.line,
        space: x.space,
        angle: x.angle || '',
        industry: x.industry || '',
        keywords: keywordsFor(x),
        need: x.needGenerate || 1,
      });
    }
  }

  if (apply) {
    fs.writeFileSync(planPath, JSON.stringify(plan, null, 2) + '\n', 'utf8');
    const needPath = planPath.replace(/\.json$/, '-待生图.json');
    fs.writeFileSync(needPath, JSON.stringify(need, null, 2) + '\n', 'utf8');
    console.log(`已写回 ${path.basename(planPath)}；缺口 ${need.length} 条 -> ${path.basename(needPath)}`);
  }

  console.log(`共 ${plan.length} 条：够用 ${full} / 缺口 ${short}`);
  console.log(`同批上限 ${spread.limit} 次（可用 ${spread.available} 张），铺开换图 ${spread.changed} 处：`
    + (spread.ok ? '✅ 无超用' : `🚫 仍有 ${spread.errors.length} 张超用`));
  console.log(`按主题/平台实算安全容量：缺口 ${capacity.totalShortage} 张；视觉索引待补 ${capacity.missingVisualIndex} 张`);
  if (oneHit) console.log(`⚠ ${oneHit} 篇只剩 1 张主题相关图（已计入待生图，补图后重跑可回升）`);
  if (zeroHit) console.log(`🚫 ${zeroHit} 篇零相关图（md2batch 会按「零交集」拦，先补图或补标签再重跑）`);
  if (!spread.ok) {
    for (const e of spread.errors) console.log(`  ✖ ${e.image} 用了 ${e.count} 次（上限 ${e.limit}）`);
  }
  if (!apply) {
    for (const x of plan) {
      const mark = x.needGenerate > 0 ? `缺${x.needGenerate}` : '够';
      console.log(`  [${mark}] hit=${x.imageHit} ${x.title}`);
      x.images.forEach((p) => console.log('      ' + path.basename(p)));
    }
  }
  process.exit(spread.ok && zeroHit === 0 ? 0 : 1);
}

main();
