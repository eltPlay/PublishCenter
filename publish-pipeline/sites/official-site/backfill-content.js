#!/usr/bin/env node
'use strict';
/**
 * sites/official-site/backfill-content.js —— 回补已发文章的正文
 *
 * 为什么有这工具：1127 查出 `lib/run-publish.js` 旧实现只认 `it.html`，而 1124–1126 三天的
 * 批次字段名是 `content` ⇒ 那 30 篇正文只落了 summary 一段（前台实测 726–754 字，正常 2000+）。
 * 代码 1127 已修（`it.html || it.content`），但**已经发出去的稿子不会自己变**，故用本工具按
 * NewsId 重写 `ContentDetail`。
 *
 * 与 publish.js 的分工（别混）：
 *   · 本工具**不新建稿、不碰断点**（`out/official_site/progress.json` 一字不动，重跑也不会变多篇）
 *   · 只做「读编辑页 → 拼正文 → POST /Admin/News/EditNews → 读回校验」，最后按需触发一次整站发布
 *   · 正文拼装走 `lib/compose.js`（与首发同一函数）、整站发布走 `lib/site-publish.js`（同一实现）
 *
 * 配图不重传：复用首发报告 `临时文件/official_publish_<日期>-*.json` 里记录的 `images`，
 * 保证前台还是原来那三张、也不会在站点图库堆 90 张重复图。
 *
 * 用法:
 *   node .../backfill-content.js --days 20261124,20261125,20261126 --dry-run
 *   node .../backfill-content.js --days 20261124 --only 9310293 --publish-site
 *   node .../backfill-content.js --days 20261124,20261125,20261126 --publish-site
 *
 *   --days <d1,d2>    必填，批次日期（对应 产物库/文档/example官网内容批次/example_content_<d>.json）
 *   --only <id,id>    只处理指定 NewsId（单篇试跑用）
 *   --limit N         只处理前 N 篇
 *   --dry-run         只读编辑页 + 拼正文，不写库、不发站
 *   --publish-site    全部写完后触发一次整站发布并轮询到「远程发布完成」
 *   --force           忽略断点重做（断点里 done 的默认跳过）
 *   --min-len N       正文低于 N 字符视为异常、拒绝写入（默认 500）
 *
 * 断点：`publish-pipeline/out/official_site/backfill.json`（键=NewsId）
 * 报告：`临时文件/official_backfill_<时间戳>.json`
 */
const fs = require('fs');
const path = require('path');

const SITE_DIR = __dirname;
const PIPE = path.resolve(SITE_DIR, '..', '..');
const ROOT = path.resolve(PIPE, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(SITE_DIR, 'config.json'), 'utf8'));

const { createSession } = require(path.join(SITE_DIR, 'lib', 'session.js'));
const { composeBody, absoluteImg, splitBlocks } = require(path.join(SITE_DIR, 'lib', 'compose.js'));
const { createSitePublisher } = require(path.join(SITE_DIR, 'lib', 'site-publish.js'));

const abs = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[backfill]', ...a);

const argv = process.argv.slice(2);
const argOf = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const opt = {
  days: String(argOf('--days', '')).split(',').map((s) => s.trim()).filter(Boolean),
  only: String(argOf('--only', '')).split(',').map((s) => s.trim()).filter(Boolean),
  limit: parseInt(argOf('--limit', '0'), 10),
  dryRun: argv.includes('--dry-run'),
  force: argv.includes('--force'),
  publishSite: argv.includes('--publish-site'),
  minLen: parseInt(argOf('--min-len', '500'), 10),
  fromProgress: argv.includes('--from-progress'),
  since: argOf('--since', ''),
  until: argOf('--until', ''),
};

const OUT_DIR = abs(CFG.outDir);
const LEDGER = path.join(OUT_DIR, 'backfill.json');
const BATCH_DIR = path.join(ROOT, '产物库', '文档', 'example官网内容批次');
const REPORT = abs(argOf('--report', '') || path.join('临时文件', 'official_backfill_' + stampStr() + '.json'));

const session = createSession({ cfg: CFG, root: ROOT, log });
const publishSite = createSitePublisher({ session, cfg: CFG, log, sleep });

function stampStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// ---------------------------------------------------------------- 编辑页解析
function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(+d))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}
/** 取某个 id 的整个开标签（属性顺序不定，故先抓标签再取属性） */
function tagById(html, id) {
  const m = html.match(new RegExp('<[A-Za-z]+[^>]*\\bid="' + id + '"[^>]*>'));
  return m ? m[0] : '';
}
function attrOf(tag, name) {
  const m = String(tag || '').match(new RegExp('\\b' + name + '="([^"]*)"'));
  return m ? decodeEntities(m[1]) : '';
}
function textareaById(html, id) {
  const m = html.match(new RegExp('<textarea[^>]*\\bid="' + id + '"[^>]*>([\\s\\S]*?)</textarea>'));
  return m ? decodeEntities(m[1]) : '';
}

/** 读编辑页：拿现存的标题/简介/创建时间/封面/正文长度（正文要用于对比回补效果） */
async function readEdit(newsId) {
  const res = await session.httpFollow(session.SITE_HOST + '/Admin/News/EditNews/' + newsId);
  const html = await res.text();
  if (res.status !== 200) throw new Error('编辑页 HTTP ' + res.status + '（' + res.url + '）');
  const idm = html.match(/var\s+newsId\s*=\s*(\d+)\s*;/);
  if (!idm) throw new Error('编辑页里读不到 newsId 变量（可能被重定向到登录页）');
  if (idm[1] !== String(newsId)) throw new Error('编辑页 newsId=' + idm[1] + ' 与请求的 ' + newsId + ' 不符');
  return {
    title: attrOf(tagById(html, 'Title'), 'value'),
    summary: textareaById(html, 'Summary').trim(),
    createdDatetime: attrOf(tagById(html, 'CreatedDatetime'), 'value'),
    pictureId: attrOf(tagById(html, 'NewsImgId'), 'value'),
    pictureUrl: attrOf(tagById(html, 'NewsImg'), 'src'),
    allowComments: /\bchecked\b/.test(tagById(html, 'IsAllowComments')),
    allowAcl: /\bchecked\b/.test(tagById(html, 'IsAllowAcl')),
    metaKeywords: attrOf(tagById(html, 'MetaKeywords'), 'value'),
    metaDescription: textareaById(html, 'MetaDescription').trim(),
    searchKeywords: attrOf(tagById(html, 'SearchKeywords'), 'value'),
    currentHtml: textareaById(html, 'ContentDetail'),
  };
}

// ---------------------------------------------------------------- 计划
function loadPlan() {
  const rows = [];
  for (const day of opt.days) {
    const batchFile = path.join(BATCH_DIR, 'example_content_' + day + '.json');
    if (!fs.existsSync(batchFile)) throw new Error('批次不存在：' + batchFile);
    const raw = JSON.parse(fs.readFileSync(batchFile, 'utf8'));
    const items = Array.isArray(raw) ? raw : (raw.items || []);

    const repDir = path.join(ROOT, '临时文件');
    const reps = fs.readdirSync(repDir)
      .filter((f) => new RegExp('^official_publish_' + day + '-\\d+\\.json$').test(f)).sort();
    if (!reps.length) {
      throw new Error('找不到 ' + day + ' 的首发报告（临时文件/official_publish_' + day + '-*.json）——'
        + '没有它就拿不到 NewsId 与已上传图片 URL');
    }
    const repName = reps[reps.length - 1];
    const rep = JSON.parse(fs.readFileSync(path.join(repDir, repName), 'utf8'));
    const byTitle = new Map((rep.items || []).map((x) => [x.title, x]));

    items.forEach((it, i) => {
      const r = byTitle.get(it.title) || (rep.items || [])[i];
      rows.push({
        day, idx: i + 1,
        title: it.title,
        summary: it.summary || '',
        content: it.content || it.html || '',
        images: (r && r.images) || [],
        newsId: r && r.id ? String(r.id) : '',
        reportFile: repName,
      });
    });
  }
  let list = rows;
  if (opt.only.length) {
    const want = new Set(opt.only);
    list = list.filter((x) => want.has(String(x.newsId)));
  }
  if (opt.limit) list = list.slice(0, opt.limit);
  return list;
}

/**
 * 按进度账本全量回补（用于「同一个缺陷影响所有历史文章」的情况）。
 *
 * 与 --days 模式的区别：
 *   · NewsId 来自 `out/official_site/progress.json`（键=<标题>:official_site）
 *   · 批次按**发布那天**去找：先 example_content_<day>.json，再退回 website_content_<day>.json
 *     （1123 之前没有 example_ 前缀，直接用 GEO 官网同源批次发的）
 *   · 配图不依赖首发报告：从**当前后台正文里已有的 <img src>** 取，保证前台还是原来那几张
 */
const PROGRESS_FILE = path.join(OUT_DIR, 'progress.json');
const p2 = (n) => String(n).padStart(2, '0');
const dayOfTs = (ts) => { const d = new Date(ts); return '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()); };

/** 批次缓存：day -> Map(title -> item) */
const batchCache = new Map();
function batchForDay(day) {
  if (batchCache.has(day)) return batchCache.get(day);
  const cands = [
    path.join(BATCH_DIR, 'example_content_' + day + '.json'),
    path.join(ROOT, '产物库', '文档', '官网内容批次', 'website_content_' + day + '.json'),
  ];
  let map = null;
  for (const f of cands) {
    if (!fs.existsSync(f)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      const items = Array.isArray(raw) ? raw : (raw.items || []);
      map = new Map(items.map((it) => [it.title, it]));
      map.__file = path.basename(f);
      break;
    } catch (e) { /* 下一个 */ }
  }
  batchCache.set(day, map);
  return map;
}

function loadPlanFromProgress() {
  const prog = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
  const rows = [];
  for (const [k, v] of Object.entries(prog)) {
    if (!v || typeof v !== 'object' || !v.newsId || v.status !== 'done') continue;
    const title = k.replace(/:official_site$/, '');
    const day = dayOfTs(v.publishedAt || v.ts || 0);
    if (opt.since && day < opt.since) continue;
    if (opt.until && day > opt.until) continue;
    if (opt.only.length && !opt.only.includes(String(v.newsId))) continue;
    const map = batchForDay(day);
    const it = map ? map.get(title) : null;
    rows.push({
      day, idx: rows.length + 1, title,
      summary: (it && it.summary) || '',
      content: it ? (it.content || it.html || '') : '',
      images: [],
      newsId: String(v.newsId),
      reportFile: map ? map.__file : '',
      miss: !it ? (map ? '批次里没有同名条目：' + (map.__file || day) : '找不到 ' + day + ' 的批次文件') : '',
    });
  }
  rows.sort((a, b) => (a.day === b.day ? Number(a.newsId) - Number(b.newsId) : a.day < b.day ? -1 : 1));
  if (opt.limit) return rows.slice(0, opt.limit);
  return rows;
}

/** 纯文本（去标签去空白），用于「只增不减」安全闸 */
function plainTextOf(html) {
  return String(html || '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, '');
}

function loadLedger() {
  try { return JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch (e) { return {}; }
}
function saveLedger(l) {
  fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
  fs.writeFileSync(LEDGER, JSON.stringify(l, null, 2), 'utf8');
}

// ---------------------------------------------------------------- 主流程
(async () => {
  if (!opt.days.length && !opt.fromProgress) throw new Error('缺少 --days <YYYYMMDD[,YYYYMMDD]> 或 --from-progress');
  session.loadJar();
  const s = await session.ensureSession();
  log('会话 portal=' + s.portal + ' admin=' + (s.admin && s.admin.ok));
  if (!s.portal) {
    throw new Error('门户会话已过期（portal=false）：EditNews 是 POST，会 302 到登录页。'
      + '先跑 publish.js login（验证码图落盘等答案）再回来');
  }

  const plan = opt.fromProgress ? loadPlanFromProgress() : loadPlan();
  if (!plan.length) throw new Error('计划为空（检查 --days / --only / --since / --until）');
  const ledger = loadLedger();
  log('计划 ' + plan.length + ' 篇' + (opt.fromProgress ? '（按 progress.json 全量）' : '')
    + '；批次 ' + [...new Set(plan.map((x) => x.reportFile).filter(Boolean))].join(' / '));

  const report = { time: new Date().toISOString(), dryRun: opt.dryRun, fromProgress: !!opt.fromProgress, total: plan.length, ok: 0, skipped: 0, fail: 0, noop: 0, items: [] };

  for (const p of plan) {
    const rec = { newsId: p.newsId, day: p.day, i: p.idx, title: p.title };
    try {
      if (!p.newsId) throw new Error('没有 NewsId');
      if (p.miss) throw new Error(p.miss);
      if (!p.content || p.content.length < opt.minLen) {
        throw new Error('批次正文只有 ' + (p.content || '').length + ' 字符（< --min-len ' + opt.minLen + '），拒绝写入');
      }
      if (!opt.force && ledger[p.newsId] && ledger[p.newsId].status === 'done') {
        rec.skipped = true; report.skipped++;
        log('  ⏭ 已回补过（断点）：' + p.newsId + ' ' + p.title);
        report.items.push(rec); continue;
      }

      const ed = await readEdit(p.newsId);
      rec.beforeLen = ed.currentHtml.length;
      rec.createdDatetime = ed.createdDatetime;
      if (ed.title !== p.title) {
        throw new Error('标题不符（后台="' + ed.title + '" ≠ 批次="' + p.title + '"），为免写错稿已停止');
      }

      // 配图：优先用首发报告记录的 URL；没有报告（--from-progress）就从**当前正文已存的 <img>** 取
      if (!p.images.length) {
        p.images = [...ed.currentHtml.matchAll(/<img[^>]*\bsrc="([^"]+)"/g)].map((m) => m[1]).filter(Boolean);
        rec.imagesFrom = 'current-body';
      }
      if (!p.images.length) throw new Error('正文里读不到任何配图，无法保留原图，已跳过');

      const body = composeBody(p.content, p.images.map(absoluteImg));
      rec.htmlLen = body.length;
      rec.images = p.images.length;

      // 安全闸（只增不减）：现有正文的每一段都必须在新正文里原样存在，否则停手
      const oldText = plainTextOf(ed.currentHtml);
      const newText = plainTextOf(body);
      const lostBlocks = splitBlocks(ed.currentHtml)
        .map((b) => plainTextOf(b))
        .filter((t) => t.length >= 12 && !newText.includes(t));
      if (lostBlocks.length) {
        throw new Error('安全闸：回补后有 ' + lostBlocks.length + ' 段现有正文会消失（首段「' + lostBlocks[0].slice(0, 20) + '…」），已停止');
      }
      rec.gain = newText.length - oldText.length;

      // 只动「结构性丢失」：新增的块必须**全是** ul/ol/table/blockquote。
      // 若批次与线上正文还有别的差异（后来改过稿、人工润过色），一律不碰——
      // 那种情况下按批次重写会把线上更新的版本覆盖回旧稿。
      const addedBlocks = splitBlocks(p.content)
        .filter((b) => { const t = plainTextOf(b); return t.length >= 12 && !oldText.includes(t); });
      const nonStructural = addedBlocks.filter((b) => !/^\s*<(ul|ol|table|blockquote)\b/i.test(b));
      if (nonStructural.length) {
        rec.skipReason = '批次与线上正文有 ' + nonStructural.length + ' 处非列表差异（首处「'
          + plainTextOf(nonStructural[0]).slice(0, 16) + '…」），视为批次已改版、不覆盖';
        rec.addedBlocks = addedBlocks.length;
        report.skipped++;
        log('  ⊘ 不动：' + p.newsId + ' ' + rec.skipReason);
        report.items.push(rec); continue;
      }
      rec.addedListBlocks = addedBlocks.length;

      if (rec.gain < 20) {
        rec.noop = true; report.noop++;
        if (!opt.dryRun) {
          ledger[p.newsId] = { status: 'done', ts: Date.now(), day: p.day, title: p.title, noop: true, note: '无需回补（正文已完整）' };
          saveLedger(ledger);
        }
        log('  ＝ 无需回补：' + p.newsId + ' ' + p.title);
        report.items.push(rec); continue;
      }

      if (opt.dryRun) {
        rec.dryRun = true;
        log('[dry-run] ' + p.newsId + ' 现有正文 ' + ed.currentHtml.length + ' → 回补后 ' + body.length
          + ' 字符（净增 ' + rec.gain + ' 字）/ 图 ' + p.images.length + ' 张 | ' + p.title);
        report.items.push(rec); continue;
      }

      // 改前备份整篇旧正文（可回滚）：临时文件/official_backfill_backup_<批次戳>/<NewsId>.html
      const bkDir = path.join(ROOT, '临时文件', 'official_backfill_backup_' + stampStr());
      fs.mkdirSync(bkDir, { recursive: true });
      fs.writeFileSync(path.join(bkDir, p.newsId + '.html'), ed.currentHtml, 'utf8');
      rec.backup = path.relative(ROOT, path.join(bkDir, p.newsId + '.html'));

      const data = {
        Id: String(p.newsId),
        Title: p.title,
        Summary: ed.summary || p.summary,
        ContentDetail: body,
        CategoryId: String(CFG.categoryId),
        CreatedDatetime: ed.createdDatetime,
        MetaKeywords: ed.metaKeywords || '',
        SeoFriendName: '',
        MetaDescription: ed.metaDescription || (ed.summary || p.summary || '').slice(0, 200),
        IsAllowComments: String(!!ed.allowComments),
        IsAllowAcl: String(!!ed.allowAcl),
        IsToped: 'false',
        Published: 'true',
        SearchKeywords: ed.searchKeywords || '',
        PictureUrl: ed.pictureUrl || absoluteImg(p.images[0] || ''),
        PictureId: ed.pictureId || '',
        RichTextTemplateId: '0',
      };
      const res = await session.http(session.SITE_HOST + '/Admin/News/EditNews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
        body: new URLSearchParams(data).toString(),
      });
      const text = await res.text();
      let j = null;
      try { j = JSON.parse(text); } catch (e) { throw new Error('保存返回非 JSON(' + res.status + ')：' + text.slice(0, 200)); }
      if (!j.IsSuccess) throw new Error('保存失败：' + JSON.stringify(j).slice(0, 300));

      // 读回校验：重新打开编辑页，正文长度必须接近刚写进去的长度（站点会规范化属性，给 20% 容差）
      await sleep(500);
      const after = await readEdit(p.newsId);
      rec.afterLen = after.currentHtml.length;
      const ratio = rec.afterLen / body.length;
      if (ratio < 0.8) {
        throw new Error('读回偏短：写入 ' + body.length + ' 字符，后台只有 ' + rec.afterLen + '（比例 ' + ratio.toFixed(2) + '）');
      }
      if (after.title !== p.title) throw new Error('回补后标题变了：' + after.title);

      ledger[p.newsId] = {
        status: 'done', ts: Date.now(), day: p.day, title: p.title,
        beforeLen: rec.beforeLen, afterLen: rec.afterLen, gain: rec.gain,
        images: p.images.length, reportFile: p.reportFile,
      };
      saveLedger(ledger);
      report.ok++;
      log('  ✅ ' + p.newsId + ' 正文 ' + rec.beforeLen + ' → ' + rec.afterLen + ' 字符（净增 ' + rec.gain + ' 字）| ' + p.title);
    } catch (e) {
      rec.error = e.message;
      report.fail++;
      log('  ❌ ' + (p.newsId || '?') + ' ' + e.message);
    }
    report.items.push(rec);
    await sleep(400);
  }

  if (!opt.dryRun && opt.publishSite && report.ok > 0) {
    try {
      report.sitePublish = await publishSite();
    } catch (e) {
      report.sitePublish = { done: false, error: e.message };
      log('  ❌ 整站发布失败：' + e.message);
    }
  }

  fs.mkdirSync(path.dirname(REPORT), { recursive: true });
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');
  log('结果：成功 ' + report.ok + ' / 无需回补 ' + report.noop + ' / 跳过 ' + report.skipped + ' / 失败 ' + report.fail
    + (report.sitePublish ? ' / 整站发布 ' + (report.sitePublish.done ? '完成' : '未完成') : '')
    + ' → ' + REPORT);
  if (report.fail > 0) process.exitCode = 1;
})().catch((e) => { console.error('FAIL ' + e.message); process.exit(1); });
