#!/usr/bin/env node
'use strict';
/**
 * run_gates.js —— 把日常四道成稿门禁合成**一条命令**，输出只留 PASS/FAIL 汇总 + 失败条目（1209 立）。
 *
 * 为什么要有：这四道门原先要分四次敲、每次一屏输出（配图标签、成稿规格、头条查重、停用平台），
 *   一个班读四屏日志只为确认「都过了」；失败时还要在四屏里各找命中行。门禁本身没变，
 *   本脚本只负责**顺序调用 + 压成一行一门的结论**，完整输出落日志供核对。
 *
 * 跑什么（默认四道，顺序固定）：
 *   ① check_image_labels.js --docs <date>        配图标签覆盖率 + 成稿图注来源一致性（1209 起）
 *      ⚠ 配图标签门**始终扫企业注册表里的全部企业**，不受 --enterprise 收窄（今日只发一家也要看全库来源）；
 *   ② 工具脚本/check_draft_spec.py <date>        成稿规格（可选 --enterprise / --ai-note-only）
 *   ③ check_toutiao_dup.js <date>               头条近 30 天同题/高相似（可选 --enterprise）
 *   ④ check_disabled_platforms.py --date <date>  企业×平台停用登记
 *   --positions 追加 ⑤ fix_img_positions.py --check <date>（正文配图占位/落点）
 *
 * 覆盖范围（1209）：不传 --enterprise 时，②③ 按 enterprises.json 的 list **逐企业**各跑一遍，
 *   日常一次跑就能覆盖全部企业，而不是只覆盖默认那一家；传 --enterprise 则只跑该企业（定向班沿用）。
 *
 * 用法（工作空间根目录执行）：
 *   runtime\node\node.exe publish-pipeline\scripts\run_gates.js --date 20261209 --enterprise 示例企业A
 *   … --ai-note-only          # 传给 check_draft_spec（夜班示例企业A班现行口径）
 *   … --positions             # 追加上图的 --check
 *   … --strict-images         # check_image_labels 加 --strict（未登记即判负）
 *   … [--show 12] [--json]
 *
 * 退出码：0＝全部 PASS；1＝至少一门 FAIL；2＝环境错误（脚本缺失/参数非法/日志写不了）。
 * 完整输出落 临时文件\gates-<date>-<时间戳>.log；stdout 只给汇总与失败命中行。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const TMP = path.join(WS, '临时文件');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const argOf = (n, d) => {
  const i = argv.indexOf('--' + n);
  if (i < 0) return d;
  const v = argv[i + 1];
  return (v === undefined || String(v).startsWith('--')) ? d : v;
};

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}
function compactDate(raw) {
  if (!raw) return localToday();
  const s = String(raw).replace(/-/g, '');
  return /^\d{8}$/.test(s) ? s : null;
}

const DATE = compactDate(argOf('date'));
const ENT = argOf('enterprise');
const AI_NOTE_ONLY = flag('ai-note-only');
const POSITIONS = flag('positions');
const STRICT_IMAGES = flag('strict-images');
const AS_JSON = flag('json');
const SHOW = Math.max(1, Number(argOf('show', 12)) || 12);

// 保密发货题材词表——误判就改这里；命中标题或正文即算，别把词表散到各门。
const TOPIC_KEYWORDS = ['保密发货', '隐私发货', '无痕包装', '隐私包装', '面单'];
// 测评引用词表——误判就改这里；只用于 media=true 的媒体成稿，官网豁免（07 §十三）。
const QUOTE_MARKERS = ['博主', '达人', '测评原话', '测评视频', '测评截图', '据测评', '测评来源'];
// 题材稿触发词——误判就改这里；命中标题即要求配图来自题材池，别把词表散到别处。
const TOPIC_POOL_TRIGGERS = ['公司史', '十二年', '行业', '数据', '读数', '趋势', '术语', '参数名', '白皮书', '报告', '展会', '产线', '车间', '工厂', '供应链'];
const IMG_PATH_RE = /企业配图[\\/][^\s|"'）)]+?\.(?:jpg|jpeg|png|webp)/gi;
const IMG_BARE_RE = /[A-Za-z0-9_\-\u4e00-\u9fa5]+(?:-r\d+)?\.(?:jpg|jpeg|png|webp)/gi;
const PLAN_FILE = path.join(WS, 'publish-pipeline', 'cron', 'daily-plan.json');

if (!DATE) {
  console.error('[gates] 日期非法：' + argOf('date') + '（要 YYYYMMDD 或 YYYY-MM-DD）');
  process.exit(2);
}

const PY = fs.existsSync(path.join(WS, 'runtime', 'python', 'python.exe'))
  ? path.join(WS, 'runtime', 'python', 'python.exe')
  : 'python';

// 1209：企业清单正本＝enterprises.json 的 list；读不到就退回「不传 --enterprise」的单跑（fail-safe）。
function registeredEnterprises() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(WS, 'publish-pipeline', 'auth-manager', 'enterprises.json'), 'utf8'));
    return Array.isArray(j.list) ? j.list.filter((x) => typeof x === 'string' && x) : [];
  } catch (e) { return []; }
}

function loadPlanSections() {
  const j = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8'));
  return Array.isArray(j.sections) ? j.sections : [];
}

function fmtDocPattern(pattern, date) {
  const ymd = String(date);
  const ym = ymd.slice(0, 4) + '-' + ymd.slice(4, 6);
  return String(pattern)
    .replace(/\{date\}/g, `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`)
    .replace(/\{yyyymmdd\}/g, ymd)
    .replace(/\{YYYY-MM\}/g, ym)
    .replace(/\{YYYY\}/g, ymd.slice(0, 4))
    .replace(/\{mmdd\}/g, ymd.slice(4));
}

function expandDocPattern(pattern, date) {
  const p = fmtDocPattern(pattern, date);
  const abs = path.isAbsolute(p) ? p : path.join(WS, p);
  const dir = path.dirname(abs);
  const base = path.basename(abs);
  if (!base.includes('*')) return fs.existsSync(abs) ? [abs] : [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return []; }
  const re = new RegExp('^' + base.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return names.filter((n) => re.test(n)).map((n) => path.join(dir, n));
}

// 成稿按 `## N. 标题` 切篇；requireHead=true 时无该结构返回空（避免把映射表当稿件）。
function articlesOf(file, requireHead) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return []; }
  const heads = [];
  const re = /^##\s+(\d+)\.\s+(.+)$/gm;
  let m;
  while ((m = re.exec(text))) heads.push({ start: m.index, title: m[2].trim() });
  if (!heads.length) return requireHead ? [] : [{ title: path.basename(file, path.extname(file)), text }];
  return heads.map((h, i) => ({
    title: h.title,
    text: text.slice(h.start, i + 1 < heads.length ? heads[i + 1].start : text.length),
  }));
}

/**
 * 题材配额门（1209）：每节从 daily-plan 的 `topicQuota` 读上限与文档面（不写死数字），
 * 统计当天成稿里命中 TOPIC_KEYWORDS 的篇数；超线只报黄（warnOnly），不阻断发布。
 * 按配置全量检查，不随 --enterprise 收窄（同配图标签门的口径）。
 */
function checkTopicQuota(opts) {
  const t0 = Date.now();
  const o = opts || {};
  const date = o.date || DATE;
  let sections = o.sections;
  if (!Array.isArray(sections)) {
    try { sections = loadPlanSections(); }
    catch (e) {
      const msg = 'daily-plan.json 读不到：' + e.message;
      return { id: 'topic_quota', title: '保密发货题材配额', ok: false, warnOnly: true, code: 0, ms: Date.now() - t0, out: msg, warns: 1, reds: [msg] };
    }
  }
  const rows = [];
  for (const sec of sections) {
    const q = sec && sec.topicQuota;
    if (!q || typeof q.maxPerDay !== 'number' || !Array.isArray(q.docs)) continue;
    const seen = new Set();
    const titles = [];
    for (const pat of q.docs) {
      for (const file of expandDocPattern(pat, date)) {
        for (const art of articlesOf(file)) {
          if (seen.has(art.title)) continue;
          seen.add(art.title);
          if (TOPIC_KEYWORDS.some((k) => art.text.includes(k))) titles.push(art.title);
        }
      }
    }
    rows.push({
      section: sec.id, client: sec.client || '', topic: q.topic || '题材', channel: q.channel || '',
      count: titles.length, cap: q.maxPerDay, over: titles.length > q.maxPerDay, titles,
    });
  }
  const overRows = rows.filter((r) => r.over);
  const excess = overRows.length > 0;
  const fmt = (r) => `${r.client ? r.client + ' · ' : ''}${r.topic}${r.channel ? '·' + r.channel : ''} ${r.count}/${r.cap}${r.over ? '（超线）' : ''}${r.titles.length ? '：' + r.titles.map((t) => '《' + t + '》').join('') : ''}`;
  const out = ['topic_quota ' + (excess ? 'FAIL' : 'PASS')].concat(rows.length ? rows.map(fmt) : ['无题材配额配置']).join('\n');
  return {
    id: 'topic_quota', title: '保密发货题材配额', ok: !excess, warnOnly: true, code: 0,
    ms: Date.now() - t0, out, warns: excess ? 1 : 0, reds: overRows.map(fmt), rows,
  };
}

/**
 * 测评引用门（1209）：只扫 `quoteGuard.media=true` 的媒体成稿，官网不扫、不算「引用不当」。
 * 命中 QUOTE_MARKERS 只报黄（warnOnly），列出篇名，不阻断发布。
 */
function checkQuoteAttribution(opts) {
  const t0 = Date.now();
  const o = opts || {};
  const date = o.date || DATE;
  let sections = o.sections;
  if (!Array.isArray(sections)) {
    try { sections = loadPlanSections(); }
    catch (e) {
      const msg = 'daily-plan.json 读不到：' + e.message;
      return { id: 'quote_attribution', title: '博主/达人测评引用（媒体）', ok: false, warnOnly: true, code: 0, ms: Date.now() - t0, out: msg, warns: 1, reds: [msg] };
    }
  }
  const rows = [];
  for (const sec of sections) {
    const q = sec && sec.quoteGuard;
    if (!q || q.media !== true || !Array.isArray(q.docs)) continue;
    const seen = new Set();
    const titles = [];
    for (const pat of q.docs) {
      for (const file of expandDocPattern(pat, date)) {
        for (const art of articlesOf(file)) {
          if (seen.has(art.title)) continue;
          seen.add(art.title);
          if (QUOTE_MARKERS.some((k) => art.text.includes(k))) titles.push(art.title);
        }
      }
    }
    rows.push({ client: sec.client || '', channel: q.channel || '媒体', count: titles.length, titles });
  }
  const hitRows = rows.filter((r) => r.count > 0);
  const bad = hitRows.length > 0;
  const fmt = (r) => `${r.client ? r.client + ' · ' : ''}${r.channel} ${r.count} 篇：${r.titles.map((t) => '《' + t + '》').join('')}`;
  const out = ['quote_attribution ' + (bad ? 'FAIL' : 'PASS')]
    .concat(rows.length ? (bad ? hitRows.map(fmt) : ['媒体稿无博主／达人引用']) : ['无 quoteGuard 配置']).join('\n');
  return {
    id: 'quote_attribution', title: '博主/达人测评引用（媒体·黄灯）', ok: !bad, warnOnly: true, code: 0,
    ms: Date.now() - t0, out, warns: bad ? 1 : 0, reds: hitRows.map(fmt), rows,
  };
}

function ymdNum(s) { return Number(String(s).replace(/-/g, '').slice(0, 8)); }
function shiftYmd(ymd, delta) {
  const d = new Date(Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8)) + delta));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}
function dateInWindow(d, end, days) {
  const n = ymdNum(d); if (!n) return false;
  return n >= ymdNum(shiftYmd(end, -(days - 1))) && n <= ymdNum(end);
}
function fileDateOf(name) {
  const ms = String(name).replace(/-/g, '').match(/20\d{6}/g);
  return ms ? ms[ms.length - 1] : '';
}
function walkFiles(dir, pred, out) {
  const list = out || [];
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return list; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, pred, list);
    else if (!pred || pred(p)) list.push(p);
  }
  return list;
}
function imgRefs(text) {
  const refs = [];
  let m;
  IMG_PATH_RE.lastIndex = 0;
  while ((m = IMG_PATH_RE.exec(text))) refs.push(m[0]);
  IMG_BARE_RE.lastIndex = 0;
  while ((m = IMG_BARE_RE.exec(text))) refs.push(m[0]);
  return refs;
}
function imgBase(ref) {
  return String(ref).replace(/\\/g, '/').split('/').pop().replace(/-r\d+(?=\.)/i, '').toLowerCase();
}
function articleImages(text) {
  const seen = new Set();
  const out = [];
  for (const ref of imgRefs(text)) {
    const b = imgBase(ref);
    if (!b || seen.has(b)) continue;
    seen.add(b);
    out.push({ base: b, path: String(ref).replace(/\\/g, '/') });
  }
  return out;
}
let OUYASI_IMG_INDEX = null;
function imageIndex() {
  if (OUYASI_IMG_INDEX) return OUYASI_IMG_INDEX;
  const map = new Map();
  const root = path.join(WS, '企业配图', '示例企业F');
  for (const f of walkFiles(root, (p) => /\.(jpg|jpeg|png|webp)$/i.test(p))) {
    const b = imgBase(f);
    if (!map.has(b)) map.set(b, f.replace(/\\/g, '/'));
  }
  OUYASI_IMG_INDEX = map;
  return map;
}
function inTopicPool(img, dirs) {
  let p = img.path;
  if (!/企业配图\//.test(p)) p = imageIndex().get(img.base) || '';
  return (dirs || []).some((d) => {
    const pre = String(d).replace(/\*$/, '');
    return p.includes('/示例企业F/' + pre) || p.includes('/' + pre);
  });
}
function collectArticles(cfg, date) {
  const out = [];
  const root = path.isAbsolute(cfg.root || '') ? cfg.root : path.join(WS, cfg.root || '产物库/文档/示例企业F');
  const inc = cfg.include || [];
  for (const file of walkFiles(root, (p) => /\.md$/i.test(p))) {
    const base = path.basename(file);
    if (inc.length && !inc.some((t) => base.includes(t))) continue;
    const d = fileDateOf(base);
    if (!d || !dateInWindow(d, date, cfg.days || 7)) continue;
    for (const a of articlesOf(file, true)) out.push({ date: d, title: a.title, file, text: a.text });
  }
  if (cfg.payloads) {
    for (const file of expandDocPattern(cfg.payloads, date)) {
      if (!/\.json$/i.test(file)) continue;
      let j;
      try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { continue; }
      const items = Array.isArray(j) ? j : (Array.isArray(j.items) ? j.items : []);
      const fname = path.basename(file);
      for (const it of items) {
        const ent = String(it.enterprise || it.author || '');
        if (!/示例企业F/.test(ent) && !/示例企业F|ouyasi/i.test(fname)) continue;
        const d = fileDateOf(it.date || it.publishDate || '') || fileDateOf(fname);
        if (!d || !dateInWindow(d, date, cfg.days || 7)) continue;
        const imgs = [].concat(it.images || [], it.cover ? [it.cover] : [], it.image ? [it.image] : []).filter((x) => typeof x === 'string');
        out.push({ date: d, title: it.title || '(无标题)', file, text: imgs.join('\n') });
      }
    }
  }
  return out;
}

// 7 天同图去重：同一图片基名在窗口内出现次数 > maxPerWindow 报黄；上限/开关/窗口全从配置读。
function checkImageReuse(opts) {
  const t0 = Date.now();
  const o = opts || {};
  const date = o.date || DATE;
  let sections = o.sections;
  if (!Array.isArray(sections)) {
    try { sections = loadPlanSections(); }
    catch (e) {
      const msg = 'daily-plan.json 读不到：' + e.message;
      return { id: 'image_reuse', title: '7天同图去重（超线报黄）', ok: false, warnOnly: true, code: 0, ms: Date.now() - t0, out: msg, warns: 1, reds: [msg] };
    }
  }
  const rows = [];
  for (const sec of sections) {
    const c = sec && sec.imageReuse;
    if (!c || c.enabled !== true) continue;
    const arts = collectArticles(c, date);
    const occ = new Map();
    for (const a of arts) {
      for (const img of articleImages(a.text)) {
        if (!occ.has(img.base)) occ.set(img.base, []);
        occ.get(img.base).push({ date: a.date, title: a.title });
      }
    }
    const cap = Number(c.maxPerWindow) || 1;
    const over = [...occ.entries()].filter(([, list]) => list.length > cap).sort((a, b) => b[1].length - a[1].length);
    rows.push({ client: sec.client || '', section: sec.id, days: c.days || 7, cap, articles: arts.length, over });
  }
  const details = [];
  for (const r of rows) {
    for (const [img, list] of r.over) {
      const uniq = [...new Set(list.map((x) => x.date + '《' + x.title + '》'))];
      details.push(`${r.client ? r.client + ' · ' : ''}${r.days}天内 ${img} ×${list.length}（允许 ${r.cap} 次）：${uniq.join('；')}`);
    }
  }
  const excess = details.length > 0;
  const out = ['image_reuse ' + (excess ? 'FAIL' : 'PASS')]
    .concat(details.length ? details.slice(0, 20) : [rows.length ? `扫描 ${rows.map((r) => r.articles).join('/')} 篇，无超线同图` : '无同图去重配置']).join('\n');
  return {
    id: 'image_reuse', title: '7天同图去重（超线报黄）', ok: !excess, warnOnly: true, code: 0,
    ms: Date.now() - t0, out, warns: excess ? 1 : 0, reds: details.slice(0, 20), rows,
  };
}

// 题材稿必须取题材池：标题命中 TOPIC_POOL_TRIGGERS 时，配图出现池外单品图即报黄；池目录从配置读。
function checkTopicPool(opts) {
  const t0 = Date.now();
  const o = opts || {};
  const date = o.date || DATE;
  let sections = o.sections;
  if (!Array.isArray(sections)) {
    try { sections = loadPlanSections(); }
    catch (e) {
      const msg = 'daily-plan.json 读不到：' + e.message;
      return { id: 'topic_pool', title: '题材稿配题材池（错配报黄）', ok: false, warnOnly: true, code: 0, ms: Date.now() - t0, out: msg, warns: 1, reds: [msg] };
    }
  }
  const details = [];
  const rows = [];
  for (const sec of sections) {
    const c = sec && sec.topicPool;
    if (!c || c.enabled !== true) continue;
    const src = sec.imageReuse || {};
    const cfg = {
      root: c.root || src.root, include: c.include || src.include,
      days: c.days || src.days || 7, payloads: c.payloads || src.payloads,
    };
    const arts = collectArticles(cfg, date);
    let bad = 0;
    for (const a of arts) {
      if (!TOPIC_POOL_TRIGGERS.some((t) => a.title.includes(t))) continue;
      const imgs = articleImages(a.text);
      if (!imgs.length) continue;
      const outside = imgs.filter((x) => !inTopicPool(x, c.dirs));
      if (!outside.length) continue;
      bad += 1;
      details.push(`${sec.client ? sec.client + ' · ' : ''}${a.date}《${a.title}》用了非题材池图：${outside.map((x) => x.base).join('、')}`);
    }
    rows.push({ client: sec.client || '', section: sec.id, articles: arts.length, bad });
  }
  const excess = details.length > 0;
  const out = ['topic_pool ' + (excess ? 'FAIL' : 'PASS')]
    .concat(details.length ? details.slice(0, 20) : [rows.length ? '题材稿配图均在题材池内' : '无题材池配置']).join('\n');
  return {
    id: 'topic_pool', title: '题材稿配题材池（错配报黄）', ok: !excess, warnOnly: true, code: 0,
    ms: Date.now() - t0, out, warns: excess ? 1 : 0, reds: details.slice(0, 20), rows,
  };
}

function gateDefs() {
  const list = [
    {
      id: 'image_labels', title: '配图标签覆盖率', bin: process.execPath,
      script: path.join(WS, 'publish-pipeline', 'scripts', 'check_image_labels.js'),
      args: () => (STRICT_IMAGES ? ['--strict'] : []).concat(['--docs', DATE]),
    },
  ];
  // ②③ 是按企业过滤的门：不传 --enterprise 时逐企业跑遍全部注册企业。
  const targets = ENT ? [ENT] : registeredEnterprises();
  if (!targets.length) {
    list.push({
      id: 'draft_spec', title: '成稿规格', bin: PY,
      script: path.join(WS, '工具脚本', 'check_draft_spec.py'),
      args: () => [DATE, ...(AI_NOTE_ONLY ? ['--ai-note-only'] : [])],
    });
    list.push({
      id: 'toutiao_dup', title: '头条查重', bin: process.execPath,
      script: path.join(WS, 'publish-pipeline', 'scripts', 'check_toutiao_dup.js'),
      args: () => [DATE],
    });
  } else {
    for (const ent of targets) {
      list.push({
        id: 'draft_spec:' + ent, title: '成稿规格·' + ent, bin: PY,
        script: path.join(WS, '工具脚本', 'check_draft_spec.py'),
        args: () => [DATE, '--enterprise', ent, ...(AI_NOTE_ONLY ? ['--ai-note-only'] : [])],
      });
      list.push({
        id: 'toutiao_dup:' + ent, title: '头条查重·' + ent, bin: process.execPath,
        script: path.join(WS, 'publish-pipeline', 'scripts', 'check_toutiao_dup.js'),
        args: () => [DATE, '--enterprise', ent],
      });
    }
  }
  list.push({
    id: 'disabled_platforms', title: '停用平台登记', bin: PY,
    script: path.join(WS, 'publish-pipeline', 'scripts', 'check_disabled_platforms.py'),
    args: () => ['--date', DATE],
  });
  if (POSITIONS) {
    list.push({
      id: 'img_positions', title: '正文配图占位', bin: PY,
      script: path.join(WS, 'publish-pipeline', 'scripts', 'fix_img_positions.py'),
      args: () => ['--check', DATE],
    });
  }
  list.push({
    id: 'topic_quota', title: '保密发货题材配额（超线报黄）',
    inline: () => checkTopicQuota({ date: DATE }),
  });
  list.push({
    id: 'quote_attribution', title: '博主/达人测评引用（媒体·黄灯）',
    inline: () => checkQuoteAttribution({ date: DATE }),
  });
  list.push({
    id: 'image_reuse', title: '7天同图去重（超线报黄）',
    inline: () => checkImageReuse({ date: DATE }),
  });
  list.push({
    id: 'topic_pool', title: '题材稿配题材池（错配报黄）',
    inline: () => checkTopicPool({ date: DATE }),
  });
  return list;
}

const RED = /❌|✗|\[NG\]|\[FAIL\]|\bFAIL(?:ED)?\b|\bERROR\b|Traceback|error[:：]|不合规|^\s*未登记[:：]/i;
const WARN = /⚠|🟡|待复核|warn/i;

function pad(n) { return String(n).padStart(2, '0'); }
function stamp() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

const LOG = path.join(TMP, `gates-${DATE}-${stamp()}.log`);
try { fs.mkdirSync(TMP, { recursive: true }); } catch (_) {}

function runGate(def) {
  const t0 = Date.now();
  if (!fs.existsSync(def.script)) {
    return { ...def, ok: false, code: 'MISSING', ms: 0, out: `❌ 脚本缺失：${def.script}`, warns: 0, reds: [] };
  }
  const env = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
  const r = spawnSync(def.bin, [def.script].concat(def.args()), {
    cwd: WS, encoding: 'utf8', timeout: 15 * 60 * 1000, maxBuffer: 64 * 1024 * 1024, env,
  });
  const out = String(r.stdout || '') + (r.stderr ? '\n--- stderr ---\n' + r.stderr : '');
  const lines = out.split(/\r?\n/);
  let reds = lines.filter((l) => RED.test(l)).map((l) => l.trim()).filter(Boolean);
  // 有些门只在末尾打印「1 处判负」而不带 ❌/FAIL 前缀：没有命中行时退到最后 8 行，别让失败静默。
  if (!reds.length && r.status !== 0) reds = lines.map((l) => l.trim()).filter(Boolean).slice(-8);
  const warns = lines.filter((l) => WARN.test(l)).length;
  const code = r.error ? String(r.error.code || r.error.message) : r.status;
  return { ...def, ok: r.status === 0, code, ms: Date.now() - t0, out, warns, reds };
}

function main() {
  const defs = gateDefs();
  const results = [];
  const chunks = [`# run_gates ${new Date().toISOString()} date=${DATE} enterprise=${ENT || '-'} positions=${POSITIONS}`, `# ws=${WS}`];
  for (const def of defs) {
    const res = def.inline ? def.inline() : runGate(def);
    results.push(res);
    chunks.push(`\n===== ${res.id} ${res.title} exit=${res.code} ${res.ms}ms =====\n${res.out}`);
    if (!AS_JSON) {
      const mark = res.ok ? 'PASS' : 'FAIL';
      const warn = res.warns ? ` ⚠${res.warns}` : '';
      const yellow = !res.ok && res.warnOnly ? ' 黄·不阻断' : '';
      console.log(`${mark} ${res.id}（${res.title}）${(res.ms / 1000).toFixed(1)}s exit=${res.code}${warn}${yellow}`);
      if (!res.ok) {
        const shown = res.reds.slice(0, SHOW);
        for (const line of shown) console.log('  ' + line);
        if (res.reds.length > shown.length) console.log(`  …另有 ${res.reds.length - shown.length} 行命中，见日志`);
      }
    }
  }
  let logFailed = false;
  try { fs.writeFileSync(LOG, chunks.join('\n') + '\n', 'utf8'); } catch (e) {
    logFailed = true;
    console.error('[gates] 日志写不了：' + e.message);
    if (!AS_JSON) console.log(`[gates] 日志写不了：${e.message}`);
  }
  const failed = results.filter((r) => !r.ok && !r.warnOnly);
  const warned = results.filter((r) => !r.ok && r.warnOnly);
  const envErr = failed.some((r) => r.code === 'MISSING' || r.code === 'ENOENT');
  if (!AS_JSON) {
    console.log(`[gates] 配图标签覆盖 ${registeredEnterprises().length} 家企业（全注册表，不随 --enterprise 收窄）`);
    if (ENT) console.log(`[gates] 成稿规格/头条查重定向：${ENT}（配图标签仍全企业）`);
  }
  if (AS_JSON) {
    console.log(JSON.stringify({
      date: DATE, enterprise: ENT || null, log: path.relative(WS, LOG),
      results: results.map((r) => ({ id: r.id, title: r.title, ok: r.ok, code: r.code, ms: r.ms, warns: r.warns, warnOnly: !!r.warnOnly, yellow: !r.ok && !!r.warnOnly, reds: r.reds.slice(0, 50) })),
      failed: failed.map((r) => r.id),
      warned: warned.map((r) => r.id),
    }, null, 2));
  } else {
    console.log(`[gates] 日志=${path.relative(WS, LOG)}`);
    const passCount = results.length - failed.length - warned.length;
    const warnNote = warned.length ? `；黄(不阻断): ${warned.map((r) => r.id).join('、')}` : '';
    console.log(failed.length
      ? `GATES FAIL ${passCount}/${results.length}（失败: ${failed.map((r) => r.id).join('、')}${warnNote}）`
      : `GATES PASS ${passCount}/${results.length}${warned.length ? `（⚠ ${warned.map((r) => r.id).join('、')} 超线，不阻断）` : ''}`);
  }
  if (logFailed) process.exit(2);
  if (envErr) process.exit(2);
  if (failed.length) process.exit(1);
  process.exit(0);
}

if (require.main === module) main();

module.exports = { checkTopicQuota, checkQuoteAttribution, checkImageReuse, checkTopicPool };
