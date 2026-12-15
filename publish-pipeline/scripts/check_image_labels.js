#!/usr/bin/env node
'use strict';
/**
 * 配图标签覆盖率门禁（1106）
 * 目的：候选目录里的每一张图都必须在 配图标签.json 的 images 里有登记；
 *       未登记＝标签匹配看不见它、显式引用时也没有品类判据（静默放行），
 *       混图审计就是靠这一条才漏掉了示例企业F 06/07。
 * 1106 追加：`-专属-`/`-AI-` 图若 tags 里带业态词，note 必须含「画面」二字（写清画面里
 *       真实存在的空间）——治「按标题挂业态词」：为某篇标题生成的图，标题词≠画面词
 *       （酒店会所标题配出会议室画面、医美手术室挂上厂房桶的"洁净区"）。黄灯点名。
 * 1209 追加（来源纪律）：①每条 images 记录必须有 `source`（ai/ppt/selfmade/material/kol/unknown），
 *       缺字段即黄灯点名——缺 source 的图会被来源判据当「未定」，既不会被默认当 AI 补图注，
 *       也无法在换图/补注时校验图注是否贴错；②记录的 `source` 与 note/路径特征矛盾即黄灯点名；
 *       ③`--docs <YYYYMMDD|YYYY-MM>` 审计成稿「图注自称来源 vs 图片真实来源」，
 *       命中即退 1——治「AI 图注套在 PPT 讲解页/自制图/素材图上」（示例企业A 12-09 微信稿事故）；
 *       ④目录级模型（images 为空）的企业，`配图品类.素材来源` 必须给每个 `测评素材-*` 子目录登记来源，
 *       缺登记或来源词非法即黄灯——目录级企业没有逐图记录，来源只能挂在批次目录上。
 * 口径：候选面＝企业配图/<企业>/ 下所有图片，减去「忽略目录」里的存档/副本；
 *       敏感件（证照/资质/Logo）应当登记为 banned:true，而不是不登记。
 * 用法：node publish-pipeline/scripts/check_image_labels.js [--strict] [--json] [--docs <日期|YYYY-MM>] [--img-root <目录>]
 *       默认只报黄（exit 0）；--strict 有未登记/缺 source 等即 exit 1（拟挂 selfcheck 用）。
 *       --img-root 供夹具/单库审计使用（跳过企业注册表过滤）。
 */
const fs = require('fs');
const path = require('path');
const { SECTOR_BUCKETS } = require('../lib/image-match');
const SECTOR_WORDS = new Set([].concat(...SECTOR_BUCKETS));

const WS_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_IMG_ROOT = path.join(WS_ROOT, '企业配图');
let IMG_ROOT = DEFAULT_IMG_ROOT;
let ROOT_OVERRIDE = false; // --img-root：夹具/单库审计用，跳过企业注册表过滤
const DOC_ROOT = path.join(WS_ROOT, '产物库', '文档');
const ENT_REGISTRY = path.join(WS_ROOT, 'publish-pipeline', 'auth-manager', 'enterprises.json');
const EXTS = /\.(jpe?g|png|webp)$/i;
// 1209：图片真实来源词表。source 可显式写在 配图标签.json 的记录里；
// 没写时按 note/路径特征推断（与 md2batch.py 的 _img_source 同构）。
const SOURCE_ALIASES = {
  ai: 'ai', ai生成: 'ai', 'ai 生成': 'ai', aigc: 'ai',
  ppt: 'ppt', 讲解页: 'ppt', 讲解页截图: 'ppt', 幻灯片: 'ppt', slide: 'ppt',
  selfmade: 'selfmade', 自制: 'selfmade', 自制图: 'selfmade', 自制示意图: 'selfmade',
  material: 'material', 素材: 'material', 素材库: 'material', 实拍: 'material',
  kol: 'kol', koc: 'kol', 达人: 'kol', 达人测评: 'kol', 达人测评图: 'kol',
  unknown: 'unknown', 未定: 'unknown',
};
function normSource(v) {
  const s = String(v || '').trim().toLowerCase();
  return SOURCE_ALIASES[s] || null;
}
function inferSource(name, rec, rel) {
  const note = String((rec && rec.note) || '');
  const r = String(rel || name || '').replace(/\\/g, '/');
  const base = path.basename(r);
  // 路径强信号（企业配图内的归档目录本身就是来源证据）
  if (/(^|\/)_AI生成(\/|$)/.test(r)) return 'ai';
  if (/(^|\/)_PPT素材(\/|$)/.test(r)) return 'ppt';
  if (/(^|\/)总裁班实操班(\/|$)/.test(r)) return 'ppt';
  if (/(^|\/)(推广图|产品图|厂区实景|厂区实拍|案例-|资质证书|检测报告|logo|产品目录|素材库)/.test(r)) return 'material';
  // AI 只认「本图是 AI」的写法；「豆包AI生成」这类引述别图/排除项不算（示例企业B 125–127 实测）。
  if (/AI\s*生成(图|宣传|（|\(|，|,|、|:|\s|$)|AI\s*信息图|AIGC/i.test(note)) return 'ai';
  if (/PPT|讲解页|幻灯片|课件|deck|演示稿|截图|界面/i.test(note)) return 'ppt';
  if (/自制|自绘|文字卡|品牌页|简介卡|清单卡|三栏|信息卡/.test(note)) return 'selfmade';
  if (/实拍|照片|现场|抽帧|扫描件|版面|采访照|舞台照|合影|宣传照|宣传图|海报|曲目单|客户.{0,6}(提供|交付)|宣传册|实景|视频|banner|演唱|舞台|肖像|写真|特写|单人|艺人|歌手|同框|同台|证照|资质|目录|Logo/i.test(note)) return 'material';
  if (/-AI-|AI生成|_AI生成/.test(base)) return 'ai';
  if (base.startsWith('GEO图片') || base.startsWith('示例企业APPT-') || /ppt|slide/i.test(base)) return 'ppt';
  if (/海报版|纪实/.test(base)) return 'material';
  return 'unknown';
}
function resolveSource(name, rec, rel) {
  return normSource(rec && rec.source) || inferSource(name, rec, rel);
}
function captionKind(text) {
  if (/AI\s*生成/.test(text) || text.includes('AI生成')) return 'ai';
  if (text.includes('讲解页') || text.includes('PPT') || text.includes('ppt') || text.includes('幻灯片')) return 'ppt';
  if (text.includes('自制')) return 'selfmade';
  if (text.includes('素材')) return 'material';
  return 'other';
}

/**
 * 扫描面＝企业注册表的 list（1101 修）。
 * 改前扫 `企业配图/` 下所有目录，于是测试夹具（测试banned门/测试审核企业/测试子目录图，
 * 由 test-image-match.js 与 test-image-policy.js 每次运行创建）被当成真实企业审计，
 * 而夹具清理又被宿主的 safe-delete shim 按「单轮删除量」拦下 ⇒ 门禁常年判红、
 * 红在没人该修的地方（1130 实测两个夹具 16 条「坏记录」全是夹具自己）。
 * 注册表读不到时退回全目录扫描（fail-safe：宁可多扫，不能因注册表损坏而放行）。
 */
function scanTargets() {
  const dirs = fs.readdirSync(IMG_ROOT).filter((d) => {
    try { return fs.statSync(path.join(IMG_ROOT, d)).isDirectory(); } catch (e) { return false; }
  });
  if (ROOT_OVERRIDE) return { ents: dirs, unregistered: [], fallback: false };
  let registered = null;
  try {
    const reg = JSON.parse(fs.readFileSync(ENT_REGISTRY, 'utf8'));
    if (Array.isArray(reg.list) && reg.list.length) registered = reg.list;
  } catch (e) { /* 退回全扫 */ }
  if (!registered) return { ents: dirs, unregistered: [], fallback: true };
  return {
    ents: dirs.filter((d) => registered.includes(d)),
    unregistered: dirs.filter((d) => !registered.includes(d)),
    fallback: false,
  };
}

function walk(dir, base, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else if (EXTS.test(e.name)) out.push(path.relative(base, full).replace(/\\/g, '/'));
  }
}

function underAny(rel, prefixes) {
  return prefixes.some((p) => rel === p || rel.startsWith(p.replace(/\/$/, '') + '/'));
}

function auditEnterprise(ent) {
  const dir = path.join(IMG_ROOT, ent);
  const labelPath = path.join(dir, '配图标签.json');
  if (!fs.existsSync(labelPath)) return { ent, skip: '无配图标签.json' };
  let j;
  try { j = JSON.parse(fs.readFileSync(labelPath, 'utf8')); }
  catch (e) { return { ent, error: '标签表不是合法 JSON: ' + e.message }; }
  const images = j.images || null;
  if (!images) return { ent, skip: '标签表无 images 段' };
  const cat = (j['配图品类'] && typeof j['配图品类'] === 'object') ? j['配图品类'] : {};
  const dirCat = (cat['目录品类'] && typeof cat['目录品类'] === 'object') ? cat['目录品类'] : {};
  const fileCat = (cat['文件品类'] && typeof cat['文件品类'] === 'object') ? cat['文件品类'] : {};
  const files = [];
  walk(dir, dir, files);
  // 目录级模型（示例企业F）：images 为空、品类按子目录登记；未登记＝目录与文件都不在表里
  if (!Object.keys(images).length) {
    if (!Object.keys(dirCat).length) return { ent, skip: 'images 为空且无目录品类' };
    const ignore = [].concat(Array.isArray(cat['忽略目录']) ? cat['忽略目录'] : [],
      Array.isArray(j['忽略目录']) ? j['忽略目录'] : []);
    const auto = (j['自动选图'] && typeof j['自动选图'] === 'object') ? j['自动选图'] : {};
    const stopped = Array.isArray(auto['停用文件']) ? auto['停用文件'].map(String) : [];
    const dirKeys = Object.keys(dirCat);
    const fileKeys = Object.keys(fileCat);
    // 1209：目录级模型没有逐图记录，来源只能挂在批次目录上（配图品类.素材来源）。
    //   `测评素材-*` 必须登记；词表与 images.source 同构（ai/ppt/selfmade/material/kol/unknown）。
    const srcMap = (cat['素材来源'] && typeof cat['素材来源'] === 'object') ? cat['素材来源'] : {};
    const dirSourceMissing = dirKeys.filter((d) => /^测评素材-/.test(d) && !srcMap[d]).map((d) => '目录:' + d);
    const dirSourceBad = [];
    for (const [d, s] of Object.entries(srcMap)) {
      if (d.startsWith('_')) continue; // `_说明` 等元信息键不是目录
      if (!normSource(s)) dirSourceBad.push(`${d}（${s} 非法，只认 ai/ppt/selfmade/material/kol/unknown）`);
      if (!files.some((rel) => rel.split('/').slice(0, -1).includes(d))) dirSourceBad.push(`${d}（目录不存在）`);
    }
    // 忽略/文件键可能相对企业根，也可能相对「自动选图.图库根」，两种都认
    const isIgnored = (rel) => ignore.some((p) => {
      const q = String(p).replace(/\/$/, '');
      return rel === q || rel.startsWith(q + '/') || rel.split('/').slice(0, -1).includes(q);
    });
    const isStopped = (rel) => stopped.some((s) => rel === s || rel.endsWith('/' + s));
    const hasFileKey = (rel) => fileKeys.some((k) => rel === k || rel.endsWith('/' + k));
    const candidate = files.filter((r) => !isIgnored(r));
    const unregistered = candidate.filter((rel) => {
      if (hasFileKey(rel) || isStopped(rel)) return false;
      return !rel.split('/').slice(0, -1).some((s) => dirKeys.includes(s));
    });
    const missing = [];
    for (const d of dirKeys) {
      if (!files.some((rel) => rel.split('/').slice(0, -1).includes(d))) missing.push('目录:' + d);
    }
    for (const f of fileKeys) {
      if (!files.some((rel) => rel === f || rel.endsWith('/' + f))) missing.push(f);
    }
    const badRec = dirKeys.filter((d) => !dirCat[d] || typeof dirCat[d] !== 'string').map((d) => '目录:' + d);
    return { ent, mode: '目录级', candidate: candidate.length, registered: dirKeys.length + fileKeys.length,
      unregistered, missing, badRec, dirSourceMissing, dirSourceBad, ignore };
  }
  const ignore = Array.isArray(j['忽略目录']) ? j['忽略目录'] : [];
  const keys = new Set(Object.keys(images));
  const missing = [];
  const unregistered = [];
  const badRec = [];
  // 1106 画面业态纪律：专属/AI 图的 note 必须含「画面」二字（写清画面里真实存在的空间），
  //   否则「按标题挂业态词」的错标无从暴露（同日三起事故同源）。黄灯点名，不拦批次。
  const noScene = [];
  // 1209 来源纪律：显式 source 与 note/路径特征指向的来源必须一致。
  //   例：source=PPT 却住在 _AI生成/ 或 note 写「AI 生成」＝登记自相矛盾，黄灯点名。
  const srcConflict = [];
  // 1209：每条记录都必须有 source。缺失＝来源未定（既不会默认补 AI 图注，也无法校验图注贴错）。
  const missingSource = [];
  const srcUnknown = [];
  for (const rel of files) {
    if (underAny(rel, ignore)) continue;
    if (!keys.has(path.basename(rel))) unregistered.push(rel);
  }
  for (const [name, rec] of Object.entries(images)) {
    if (!files.includes(name) && !files.some((r) => path.basename(r) === name)) missing.push(name);
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.tags) || typeof rec.banned !== 'boolean') {
      badRec.push(name);
      continue;
    }
    const bn = path.basename(String(name));
    if (!rec.source) missingSource.push(bn);
    if (normSource(rec.source) === 'unknown') srcUnknown.push(bn);
    const isSpecial = bn.includes('-专属-') || bn.includes('-AI-');
    const hasSectorTag = Array.isArray(rec.tags) && rec.tags.some((t) => SECTOR_WORDS.has(String(t)));
    if (isSpecial && hasSectorTag && !String(rec.note || '').includes('画面')) noScene.push(bn);
    const explicit = normSource(rec.source);
    if (rec.source && !explicit) {
      srcConflict.push(`${bn}（source=${rec.source} 非法，只认 ai/ppt/selfmade/material/unknown）`);
    } else if (explicit) {
      const rel = files.find((r) => path.basename(r) === name) || name;
      const inferred = inferSource(name, rec, rel);
      if (inferred !== 'unknown' && inferred !== explicit) {
        srcConflict.push(`${bn}（source=${explicit}，记录/路径像 ${inferred}）`);
      }
    }
  }
  return { ent, candidate: files.filter((r) => !underAny(r, ignore)).length,
    registered: keys.size, unregistered, missing, badRec, noScene, srcConflict, missingSource, srcUnknown, ignore };
}

function walkMd(dir, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkMd(full, out);
    else if (/\.md$/i.test(e.name)) out.push(full);
  }
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function normalizeDocsSpec(raw) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  const d = s.replace(/-/g, '');
  return /^\d{8}$/.test(d) ? d : null;
}

/**
 * 1209：成稿「图片来源 vs 图注」一致性审计（--docs <YYYYMMDD|YYYY-MM>）。
 * 抓的正是本次事故形态：图注写「AI 生成」，但标签表/路径判定该图是 PPT 讲解页、
 * 自制图或素材图。只判**现有图注自称来源与图片真实来源冲突**；缺图注交给
 * check_draft_spec 的 ai_note_missing（它只管 AI 图）。
 */
function auditDocs(spec) {
  const files = [];
  walkMd(DOC_ROOT, files);
  const isDate = /^\d{8}$/.test(spec);
  const labelCache = new Map();
  const imagesOf = (ent) => {
    if (labelCache.has(ent)) return labelCache.get(ent);
    let out = null;
    const p = path.join(IMG_ROOT, ent, '配图标签.json');
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      out = (j && j.images && typeof j.images === 'object') ? j.images : null;
    } catch (e) { out = null; }
    labelCache.set(ent, out);
    return out;
  };
  const mismatches = [];
  let scanned = 0;
  for (const file of files) {
    const rel = path.relative(DOC_ROOT, file).replace(/\\/g, '/');
    if (isDate ? !path.basename(file).includes(spec) : !rel.includes(spec)) continue;
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fm) continue;
    const ent = ((fm[1].match(/^enterprise:\s*(.+)$/m) || [])[1] || '').trim();
    const imgLine = (fm[1].match(/^images:\s*(.+)$/m) || [])[1] || '';
    const imgs = imgLine.split(',').map((s) => s.trim()).filter(Boolean);
    if (!ent || !imgs.length) continue;
    const labels = imagesOf(ent);
    if (!labels) continue;
    scanned++;
    const body = text.slice(fm[0].length);
    const phs = [...body.matchAll(/<!--IMG\d+-->/g)];
    if (!phs.length) continue;
    const off = imgs.length === phs.length + 1 ? 1 : 0;
    for (let i = 0; i < imgs.length; i++) {
      const j = i - off;
      if (j < 0 || j >= phs.length) continue;
      const base = path.basename(imgs[i].replace(/\\/g, '/'));
      const rec = labels[base];
      if (!rec) continue;
      const src = resolveSource(imgs[i], rec, imgs[i]);
      const start = phs[j].index + phs[j][0].length;
      let seg = body.slice(start, start + 260);
      // 图注只认本占位符之后、下一个占位符之前的那一段；否则会串到下一张图的图注上。
      const nextPh = seg.search(/<!--IMG\d+-->/);
      if (nextPh >= 0) seg = seg.slice(0, nextPh);
      const cm = seg.match(/(示意图|配图)[：:]\s*([^\n\r]*)/);
      if (!cm) continue;
      const cap = cm[0].trim();
      const kind = captionKind(cap);
      if (kind !== 'other' && kind !== src) {
        mismatches.push({ ent, file: path.basename(file), image: base, source: src, caption: cap.slice(0, 90) });
      }
    }
  }
  return { spec, scanned, mismatches };
}

function main() {
  const strict = process.argv.includes('--strict');
  const asJson = process.argv.includes('--json');
  const rootIdx = process.argv.indexOf('--img-root');
  if (rootIdx >= 0) {
    const v = process.argv[rootIdx + 1];
    if (!v || String(v).startsWith('--')) { console.error('--img-root 需要一个目录'); process.exit(2); }
    IMG_ROOT = path.resolve(v);
    ROOT_OVERRIDE = true;
  }
  const docsIdx = process.argv.indexOf('--docs');
  let docsSpec = null;
  if (docsIdx >= 0) {
    const v = process.argv[docsIdx + 1];
    const raw = (v && !String(v).startsWith('--')) ? v : localToday();
    docsSpec = normalizeDocsSpec(raw);
    if (!docsSpec) {
      console.error('--docs 参数非法：' + raw + '（要 YYYYMMDD 或 YYYY-MM）');
      process.exit(2);
    }
  }
  const { ents, unregistered, fallback } = scanTargets();
  const rows = ents.map(auditEnterprise);
  const docs = docsSpec ? auditDocs(docsSpec) : null;
  if (asJson) { console.log(JSON.stringify(docs ? { rows, docs } : rows, null, 2)); }
  else {
    console.log('配图标签覆盖率｜企业配图/' + (strict ? '（strict）' : '') + (docsSpec ? '｜文档审计 ' + docsSpec : '')
      + `｜覆盖 ${rows.length} 家（企业注册表）`);
    for (const r of rows) {
      if (r.skip) { console.log(`  - ${r.ent}：跳过（${r.skip}）`); continue; }
      if (r.error) { console.log(`  ✗ ${r.ent}：${r.error}`); continue; }
      const flag = (r.unregistered.length || r.missing.length || r.badRec.length || (r.noScene || []).length || (r.srcConflict || []).length || (r.missingSource || []).length || (r.dirSourceMissing || []).length || (r.dirSourceBad || []).length) ? '✗' : '✓';
      const mode = r.mode ? r.mode + '｜' : '';
      console.log(`  ${flag} ${r.ent}：${mode}候选 ${r.candidate}｜已登记 ${r.registered}｜未登记 ${r.unregistered.length}｜标签指向不存在 ${r.missing.length}｜坏记录 ${r.badRec.length}｜缺画面描述 ${(r.noScene || []).length}｜来源冲突 ${(r.srcConflict || []).length}｜缺 source ${(r.missingSource || []).length}｜素材来源缺 ${(r.dirSourceMissing || []).length}｜素材来源非法 ${(r.dirSourceBad || []).length}`);
      if (r.unregistered.length) console.log('      未登记：' + r.unregistered.slice(0, 8).join(', ') + (r.unregistered.length > 8 ? ' …' : ''));
      if (r.missing.length) console.log('      不存在：' + r.missing.slice(0, 8).join(', ') + (r.missing.length > 8 ? ' …' : ''));
      if (r.badRec.length) console.log('      坏记录：' + r.badRec.slice(0, 8).join(', '));
      if ((r.noScene || []).length) console.log('      缺画面描述（专属/AI 图 note 须写「画面…」）：' + r.noScene.slice(0, 8).join(', ') + (r.noScene.length > 8 ? ' …' : ''));
      if ((r.srcConflict || []).length) console.log('      来源冲突（source 与 note/路径矛盾）：' + r.srcConflict.slice(0, 8).join('、') + (r.srcConflict.length > 8 ? ' …' : ''));
      if ((r.missingSource || []).length) console.log('      缺 source（记录必须标 ai/ppt/selfmade/material/kol/unknown）：' + r.missingSource.slice(0, 8).join(', ') + (r.missingSource.length > 8 ? ' …' : ''));
      if ((r.dirSourceMissing || []).length) console.log('      缺素材来源（目录级企业必须给每个 测评素材-* 登记 source）：' + r.dirSourceMissing.slice(0, 8).join(', '));
      if ((r.dirSourceBad || []).length) console.log('      素材来源登记有问题：' + r.dirSourceBad.slice(0, 8).join('、') + (r.dirSourceBad.length > 8 ? ' …' : ''));
      if ((r.srcUnknown || []).length) console.log('      unknown 待人工复核（不判负）：' + r.srcUnknown.slice(0, 8).join(', ') + (r.srcUnknown.length > 8 ? ' …' : ''));
    }
    if (docs) {
      console.log('');
      console.log(`配图来源/图注一致性｜${docs.spec}：扫描 ${docs.scanned} 篇，不一致 ${docs.mismatches.length} 处`);
      for (const m of docs.mismatches) {
        console.log(`  ✗ ${m.ent}/${m.file}：${m.image} 来源=${m.source}，图注=${m.caption}`);
      }
      if (!docs.mismatches.length) console.log('  ✅ 图注自称来源与图片真实来源一致');
    }
  }
  const docHard = !!(docs && docs.mismatches.length);
  const hard = docHard || rows.some((r) => !r.skip && (r.missing.length || r.badRec.length));
  // 未注册目录：`测试*` 是单元测试夹具（每次跑测试都重建，清理被宿主 safe-delete 拦），
  // 只作提示不判负；非测试类目录则报黄——新企业建了图库却忘了登记，发稿时取不到图。
  const fixtures = unregistered.filter((d) => d.startsWith('测试'));
  // `_` 开头＝内部/隔离位（如 `_隔离-示例企业F人脸-20261120`），按目录命名约定它不是企业，静默跳过。
  const unknown = unregistered.filter((d) => !d.startsWith('测试') && !d.startsWith('_'));
  const soft = rows.some((r) => !r.skip && (r.unregistered.length || (r.noScene || []).length || (r.srcConflict || []).length || (r.missingSource || []).length || (r.dirSourceMissing || []).length || (r.dirSourceBad || []).length))
    || unknown.length > 0;
  if (hard) {
    if (!asJson) {
      if (docHard) console.log('❌ 图注自称来源与图片真实来源不一致（--docs 命中，硬错，退 1）');
      else console.log('❌ 有标签指向不存在的文件或记录结构不合规（硬错，始终退 1）');
    }
    process.exit(1);
  }
  if (soft) {
    if (!asJson) {
      if (unknown.length) console.log('⚠ 企业配图/ 下有未注册目录（不是发布对象，未审计）：' + unknown.join('、') + ' —— 若是新企业，请登记进 publish-pipeline\\auth-manager\\enterprises.json 的 list');
      console.log(strict ? '❌ strict：仍有未登记图/缺画面描述/来源登记自相矛盾/缺 source/缺素材来源' : '⚠ 有未登记图、专属/AI 图缺「画面」描述、来源登记自相矛盾、缺 source 或缺素材来源（黄灯；--strict 会退 1）');
    }
    process.exit(strict ? 1 : 0);
  }
  if (!asJson) {
    if (fixtures.length) console.log('  （另跳过 ' + fixtures.length + ' 个测试夹具目录：' + fixtures.join('、') + '；它们不在企业注册表内）');
    if (fallback) console.log('  ⚠ 企业注册表读不到，本次为全目录扫描（fail-safe）');
    console.log('✅ 全部候选图已登记');
  }
  process.exit(0);
}

main();
