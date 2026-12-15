// shunqi_supply_audit.js -- 供给侧门禁事后审计：改写-only 班次里有没有混入新写稿。
//
// 判据：改写稿正文基本保留原稿（§2c ④ 事实与数字不动、正文基本保留），只换标题+首段第一句。
// 所以用「正文相似度」识别：对计划里每篇稿取正文（去掉首段），与比对源做
// bigram Jaccard，最高相似度 ≥0.55 ⇒ 判定为改写；否则 ⇒ 新写（门禁日混入的新写要报出来）。
// 比对源＝存量池索引（≥2 天前稿）∪ 当日盘上稿全集（1105 晚起——改写源可能是当天早班稿）。
//
// 用法（在跑班的机器上、跑班的用户身份）：
//   node publish-pipeline/scripts/shunqi_supply_audit.js [--date YYYYMMDD] [--round N] [--threshold 0.55]
//   node publish-pipeline/scripts/shunqi_supply_audit.js [--date YYYYMMDD] --files [--since HH:mm]
// 两种取稿来源：
//   plan（默认）＝ 计划 JSON 里该轮的条目；计划缺那轮时自动退到 files，不会静默审 0 篇。
//   files       ＝ 扫 `产物库\文档\*<日期>*.md`（滤链接汇总/试发/运行记录；只留顺企稿——
//                 文件名带「顺企网」或 frontmatter `platform` 含「顺企」，别的平台用 --filter 换），
//                 --since 只审该时刻后写盘的稿。
//   --gate-file <当日正在用的 prompt 副本>  ⇒ 顺带读出当班门禁模式（rewrite-only / rewrite-first），
//                 输出多一个 mode 字段；送达/巡检据此决定「fresh>0 要不要报警」。
//   --out <path>  ⇒ 把结果 JSON 同时写盘（班内自查 sq_daily_run 读它点名下轮；stdout 行为不变）。
// 输出一行 JSON：{date,source,round,mode,audited,rewrite,fresh,freshTitles:[..]}
// 退出码：0=无混入或非法改-only 未启用；1=改写-only 轮里查出 fresh>0（供巡检/告警判负）。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
}
const d = new Date();
const DATE = arg('--date', `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`).replace(/-/g, '');
const THRESH = Number(arg('--threshold', '0.55'));
const PLAN = path.join(ROOT, '临时文件', `shunqi-plan-${DATE}.json`);
const POOL = path.join(ROOT, '临时文件', 'sq-pool-index.json');

function bigrams(s) {
  const set = new Set();
  const t = (s || '').replace(/\s+/g, '');
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}
function jac(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}
// 正文（去 frontmatter、去首段）前 600 字——改写稿的非首段基本原样保留，足够指纹化
function resolveDoc(p) {
  if (!p) return null;
  if (path.isAbsolute(p) && fs.existsSync(p)) return p;
  const full = path.join(ROOT, '产物库', '文档', p);
  return fs.existsSync(full) ? full : null;
}
function bodyFingerprint(file) {
  try {
    const full = resolveDoc(file);
    if (!full) return new Set();
    let t = fs.readFileSync(full, 'utf8');
    t = t.replace(/^---[\s\S]*?---\s*/, '');
    const paras = t.split(/\r?\n\r?\n/).filter(x => x.trim());
    const rest = paras.slice(1).join('').replace(/[#>*`\-\s]+/g, '');
    return bigrams(rest.slice(0, 600));
  } catch (_) { return new Set(); }
}

if (!fs.existsSync(POOL)) { console.log(JSON.stringify({ error: 'POOL_MISSING' })); process.exit(0); }
const pool = JSON.parse(fs.readFileSync(POOL, 'utf8'));
const poolFps = (pool.items || []).map(it => ({ fp: bodyFingerprint(it.file) }));
if (!poolFps.some(p => p.fp.size)) { console.log(JSON.stringify({ error: 'POOL_EMPTY_FP' })); process.exit(0); }

function has(n) { return process.argv.includes(n); }
// 1105 补：计划 JSON 可能漏记某一轮（实测 15:35 那轮产了稿却没进 shunqi-plan），只靠计划会漏审。
// 所以支持按文件扫：--files 扫 `产物库\文档\*<日期>*.md`，--since HH:mm 只审该时刻之后写盘的稿。
const FILES = has('--files');
const SINCE = arg('--since', '');
// 文件模式默认只审顺企稿：文件名带「顺企网」（示例企业A）或 frontmatter 的 platform 含「顺企」（示例企业D）。
// 别的流程复用时用 --filter <片段> 换（如「微博」）。
const NAME_FILTER = arg('--filter', '顺企');
const GATE_DATE = arg('--gate-date', '');
// --gate-file 直接给路径；--gate-date 让脚本自己在临时文件里找 supply-effective-<日期>.txt。
// 起班器的 $Date 有两种写法（2026-11-05 / 20261105），两种都试，别只认一种。
const GATE_FILE = (() => {
  const explicit = arg('--gate-file', '');
  if (explicit) return explicit;
  if (!GATE_DATE) return '';
  const compact = GATE_DATE.replace(/-/g, '');
  const dashed = compact.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  const cands = [...new Set([compact, dashed])].map((d) => path.join(ROOT, '临时文件', 'supply-effective-' + d + '.txt'));
  return cands.find((p) => fs.existsSync(p)) || cands[0];
})();

function gateMode() {
  if (!GATE_FILE) return '';
  try {
    const t = fs.readFileSync(GATE_FILE, 'utf8');
    const line = t.split(/\r?\n/).find((l) => l.includes('供给侧门禁')) || '';
    if (!line) return 'none';
    if (line.includes('只许存量轻改写') || line.includes('禁止新写')) return 'rewrite-only';
    if (line.includes('破格')) return 'rewrite-first(force)';
    if (line.includes('改写优先')) return 'rewrite-first';
    return 'unknown';
  } catch (_) { return 'missing'; }
}

function platformOf(full) {  try {
    const head = fs.readFileSync(full, 'utf8').slice(0, 1200);
    const m = head.match(/^---[\s\S]*?\n---/);
    if (!m) return '';
    const p = m[0].match(/^\s*platform:\s*(.+)$/m);
    return p ? p[1].trim() : '';
  } catch (_) { return ''; }
}

function collectFiles(applySince) {
  const dir = path.join(ROOT, '产物库', '文档');
  const out = [];
  let sinceMs = 0;
  if (applySince && SINCE) {
    const m = SINCE.match(/^(\d{1,2}):(\d{2})$/);
    if (m) { const t = new Date(); t.setHours(Number(m[1]), Number(m[2]), 0, 0); sinceMs = t.getTime(); }
  }
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return out; }
  for (const name of names) {
    if (!name.endsWith('.md') || !name.includes(DATE)) continue;
    if (/链接汇总|试发|README|运行记录/.test(name)) continue;
    const full = path.join(dir, name);
    let st;
    try { st = fs.statSync(full); } catch (_) { continue; }
    if (sinceMs && st.mtimeMs < sinceMs) continue;
    if (NAME_FILTER && !name.includes(NAME_FILTER) && !platformOf(full).includes(NAME_FILTER)) continue;
    out.push({ title: name.replace(/\.md$/, ''), file: full });
  }
  return out;
}

let source = 'plan';
let entries = [];
if (!FILES && fs.existsSync(PLAN)) {
  const plan = JSON.parse(fs.readFileSync(PLAN, 'utf8'));
  entries = plan.entries || [];
  const maxRound = Math.max(0, ...entries.map(e => Number(e.round) || 0));
  const ROUND = arg('--round', String(maxRound));
  entries = entries.filter(e => String(e.round) === String(ROUND));
  var roundOut = Number(ROUND);
  if (!entries.length) source = 'files';
} else {
  source = 'files';
}
if (source === 'files') { entries = collectFiles(true); roundOut = null; }

// 1105 晚补：改写源可能是「当天更早班次的新写稿」（池索引只收 ≥2 天前的稿，1105 实测
// 39 篇改写自当天早班稿被误判新写）。所以比对源＝池 ∪ 当日盘上稿全集（不受 --since 限制；
// 排除 entry 自己——同路径不比）。
const dayFiles = collectFiles(false);
const dayFps = dayFiles.map(it => ({ file: it.file, fp: bodyFingerprint(it.file) }));

const freshTitles = [];
let rewrite = 0;
for (const e of entries) {
  const fp = bodyFingerprint(e.file);
  const selfFull = resolveDoc(e.file);
  let best = 0;
  for (const p of poolFps) {
    if (!p.fp.size) continue;
    const j = jac(fp, p.fp);
    if (j > best) best = j;
  }
  for (const p of dayFps) {
    if (!p.fp.size || p.file === selfFull) continue;
    const j = jac(fp, p.fp);
    if (j > best) best = j;
  }
  if (best >= THRESH) rewrite++;
  else freshTitles.push({ title: e.title, sim: +best.toFixed(3) });
}
const out = { date: DATE, source, round: roundOut, mode: gateMode(), audited: entries.length, rewrite, fresh: freshTitles.length, freshTitles: freshTitles.slice(0, 10) };
const OUT = arg('--out', '');
if (OUT) { try { fs.writeFileSync(OUT, JSON.stringify(out), 'utf8'); } catch (_) { /* --out 写失败不阻断 stdout */ } }
console.log(JSON.stringify(out));
process.exit(freshTitles.length ? 1 : 0);
