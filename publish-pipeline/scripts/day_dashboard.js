'use strict';
/**
 * day_dashboard.js —— 每日创作与发布看板（只读聚合，v1）
 *
 * 数据来源（全部只读，不写任何业务文件）：
 *   ① delivery_report.js --json --no-md   （注意：可能退 3，必须读 stdout 的 JSON，不能看退码）
 *   ② 产物库/文档/_运营/映射台账/<YYYY-MM>/content-ledger-<YYYYMMDD>.jsonl
 *   ③ publish-pipeline/out/daily-watch-<YYYYMMDD>.json
 *   ④ publish-pipeline/progress.json        （当日发布明细，用于明细区）
 *   ⑤ publish-pipeline/out/remote-status-<YYYYMMDD>-<machine>.json
 *      （示例企业D机 / 示例企业A机采集件，正本生成器＝scripts/board_daily.js；1211 起卡片「计划完成率」
 *       优先吃该件自带的 planned，只有旧件没带 planned 时才回落公司侧底账）
 *
 * 输出：产物库/文档/_运营/看板/每日看板-<YYYYMMDD>.html
 *   - 单文件、数据内嵌、零外部依赖（file:// 下浏览器禁止 fetch 本地 JSON）
 *   - 双击即开；窄屏可读；可直接打印
 *
 * 1211 Phase 1：卡片把「执行宿主（谁在跑）」与「发布通道（走哪条链路）」拆成两行，
 *   两项统一由 ../lib/publish-ledger.js 归一化；--json 输出同样是 publish_ledger.js 的输入。
 *   改归一化判据只改 lib/publish-ledger.js，别在本文件再写一份。
 *
 * 1214 停发日（周末／跳过日）：05:00 早班按 cron/daily-plan.json 的 profile.daily.weekdays 排班，
 *   周末不排班；产 daily-watch 的看护任务（PublishCenter-DailyRunWatch）1214 起也覆盖周六日，
 *   但机器没醒当日仍会没有该件。判据＝本文件的 resolveRestDay：content-ledger／daily-watch
 *   在停发日记进 model.restNotes（留痕）、不进 model.integrity（不拦 08:40 流水线），
 *   看护件里的 skipped 节次落「停发日按计划跳过」而非卡点；非停发日照旧判红。
 *   01 区另把客户机那条线（如顺企网 210/210（示例企业A机））补成行内标签，完成/计划列的口径不动。
 *   早报简版见 daily_dashboard_cron.js。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\day_dashboard.js
 *   ... --date 2026-12-09
 *   ... --out <路径.html>       # 覆盖输出位置（夹具/排查）
 *   ... --json                  # 只打印汇总 JSON，不写 HTML
 *   ... --root <工作空间根>     # 夹具/排查：换根读数据
 *
 * 退码：0=已生成；2=参数错；3=核心数据源（delivery_report）读不到/解析失败。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { normalizeCustomer, sourceKindOf, CHANNEL_LABEL } = require(path.join(__dirname, '..', 'lib', 'publish-ledger'));
// 1211 守恒门：远程实例回传的 social.failed/missing 常与 done 打架（示例企业D 38+1+6>38），
// 判据唯一实现＝lib/social-conservation.js，与 Python 台账脚本同源。
const { applyConservation } = require(path.join(__dirname, '..', 'lib', 'social-conservation'));

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

function pad(n) { return String(n).padStart(2, '0'); }
function localDate(d) {
  const x = d || new Date();
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
}
function ymd(date) { return date.split('-').join(''); }
function parseArgs(argv) {
  const o = { date: null, out: null, json: false, verify: false, root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') o.date = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--json') o.json = true;
    else if (a === '--verify') o.verify = true;
    else if (a === '--root') o.root = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('未知参数：' + a);
  }
  return o;
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}
function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch (e) { return null; }
    }).filter(Boolean);
  } catch (e) { return null; }
}
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
function fmt(v) { const n = num(v); return n == null ? '缺数' : String(n); }
const PLATFORM_CN = { shunqi: '顺企', weixin: '公众号', baijiahao: '百家号', sohu: '搜狐号', zhihu: '知乎', toutiao: '头条', kuaishou: '快手', csdn: 'CSDN' };
const platCN = (p) => PLATFORM_CN[p] || p;
function pair(done, planned) {
  const a = num(done), b = num(planned);
  if (a == null && b == null) return '缺数';
  return `${a == null ? '缺数' : a}<span class="slash">/</span>${b == null ? '缺数' : b}`;
}
function pct(part, total) {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((part / total) * 100)));
}
function ageHours(iso) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!isFinite(t)) return null;
  return Math.floor((Date.now() - t) / 3600000);
}
function fileStat(file) {
  try { const st = fs.statSync(file); return { exists: true, mtime: st.mtime.toISOString(), bytes: st.size }; }
  catch (e) { return { exists: false, mtime: null, bytes: 0 }; }
}
function readTextSafe(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return null; }
}
const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];

// ── 停发日（周末／跳过日）判据（1214）───────────────────────────────
// 为什么要在看板这层判：05:00 早班按 cron/daily-plan.json 的 profile.daily.weekdays 排班，周末不排班
// ⇒ 当日没有 content-ledger；daily-watch 自 1214 起周末也产（看护任务已扩到周一至周日），但机器没醒
// 时当日仍会没有。这两件在工作日缺失＝真故障，在停发日缺失＝正常状态。完整性门不分这两种情形时，
// 08:40 流水线会把「周末只跑了 03:00 示例企业B独立任务」报成「数据不完整、早报未生成」（1212/1213 实测），
// 当日真有动作的那家也一起被吞掉。
// 判据不另写第二份：排班日取 plan.profiles.daily.weekdays，跳过日取 skip_days.js 的 hitsFor（scope=all）。
function resolveRestDay(root, date, plan) {
  const reasons = [];
  const [yy, mm, dd] = String(date).split('-').map(Number);
  const weekday = new Date(yy, mm - 1, dd).getDay();
  const weekdays = plan && plan.profiles && plan.profiles.daily && Array.isArray(plan.profiles.daily.weekdays)
    ? plan.profiles.daily.weekdays : null;
  if (weekdays && !weekdays.includes(weekday)) {
    reasons.push(`当日不在排班日（daily-plan 的 profile.daily.weekdays＝${weekdays.join('/')}，当日星期${WEEK_CN[weekday]}）`);
  }
  let skipError = null;
  try {
    const hits = require('./skip_days')
      .hitsFor(path.join(root, 'publish-pipeline', 'skip-days.json'), date, null, 'publish')
      .filter((s) => s.scope === 'all');
    for (const h of hits) reasons.push(`跳过日登记（scope=all）：${h.reason || '未填原因'}`);
  } catch (e) { skipError = e && e.message ? e.message : String(e); }
  return { active: reasons.length > 0, reasons, weekday, skipError };
}

// 当日真有动作＝今天拿得到产出证据（OpenChamber 业务线完成数 / 公司机当日发布 / 客户机回传完成数）。
// 只看计划数或月台账累计数（如示例企业E媒体「受理 8」）不算：停发日拿它当「有动作」会把没跑的说成跑了。
function customerHadWorkToday(c) {
  if ((num(c.done) || 0) > 0) return true;
  if ((c.lanes || []).some((l) => (num(l.compactDone) || 0) > 0)) return true;
  if (c.merge && (num(c.merge.remoteDone) || 0) > 0) return true;
  return false;
}
const PLATFORM_LABELS = {
  shunqi: '顺企网', weixin: '微信公众号', zhihu: '知乎', csdn: 'CSDN', sohu: '搜狐号',
  toutiao: '头条号', baijiahao: '百家号', kuaishou: '快手', xiaohongshu: '小红书',
  weibo: '微博', bilibili: 'B站', douyin: '抖音', jianshu: '简书'
};
const PLATFORM_ALIASES = {
  '顺企网': 'shunqi', '顺企': 'shunqi', '公众号': 'weixin', '微信': 'weixin',
  '知乎': 'zhihu', '搜狐号': 'sohu', '搜狐': 'sohu', '头条号': 'toutiao', '头条': 'toutiao',
  '百家号': 'baijiahao', '快手': 'kuaishou', '小红书': 'xiaohongshu', '微博': 'weibo',
  'B站': 'bilibili', '哔哩哔哩': 'bilibili', 'CSDN': 'csdn', '简书': 'jianshu'
};
// AI 创作声明：平台级配置，缺省 required。用户 2026-12-10 决定顺企网豁免。
function platformRequiresAiDeclaration(platform, rules) {
  const meta = rules && rules.platforms ? rules.platforms[platform] : null;
  return !(meta && meta.aiDeclarationRequired === false);
}
function missingByPlatform(platformTotals, declared, rules) {
  const by = {};
  for (const [p, total] of Object.entries(platformTotals || {})) {
    if (!platformRequiresAiDeclaration(p, rules)) continue;
    const miss = Math.max(0, Number(total || 0) - Number((declared || {})[p] || 0));
    if (miss > 0) by[p] = (by[p] || 0) + miss;
  }
  return by;
}
function declaredCountsFromNotes(notes) {
  const declared = {};
  for (const note of (notes || [])) {
    const re = /仅\s*(\d+)\s*条\s*([^，。；\s]+?)\s*为\s*ai_creation/g;
    let m;
    while ((m = re.exec(String(note)))) {
      const p = PLATFORM_ALIASES[m[2]] || m[2];
      declared[p] = (declared[p] || 0) + Number(m[1]);
    }
  }
  return declared;
}
function parseMediaSummary(md) {
  if (!md) return null;
  const m = /合计\s*(\d+)\s*单；([^\n]+)/.exec(md);
  if (!m) return null;
  const s = m[2];
  const g = (re) => { const x = re.exec(s); return x ? Number(x[1]) : null; };
  return {
    total: Number(m[1]),
    published: g(/已发布\s*(\d+)/),
    publishing: g(/发布中\s*(\d+)/),
    accepted: g(/已受理\s*(\d+)/),
    pending: g(/待处理\s*(\d+)/),
    rejected: g(/已拒稿\s*(\d+)/)
  };
}
// OpenChamber 接管的客户没有 publish-pipeline/input 批次；按各自业务线读当日台账，单位分列不加总。
function openChamberLanes(root, date, month, compact, ent) {
  const dir = path.join(root, '产物库', '文档', ent, month);
  const mediaMd = readTextSafe(path.join(dir, `${ent}-媒体发布映射-${compact}.md`));
  const ms = parseMediaSummary(mediaMd);
  const lanes = [];
  if (ent === '示例企业B') {
    const ledger = readJson(path.join(root, 'publish-pipeline', 'daily-run-log-example_b-standalone.json'));
    const run = ledger && Array.isArray(ledger.runs)
      ? ledger.runs.find((r) => String(r.date).replace(/\//g, '-') === date) : null;
    lanes.push({
      key: 'media', label: 'GEO 媒体（条）', planned: ms ? ms.total : null,
      compactDone: ms ? ms.total : null, channel: 'media',
      counts: ms ? { published: ms.published } : null,
      doneText: ms ? `建单 ${ms.total}/${ms.total}` : '无批次计划',
      detail: ms ? `已受理 ${fmt(ms.accepted)} · 待处理 ${fmt(ms.pending)} · 拒稿 ${fmt(ms.rejected)} · ￥135` : '未找到当日媒体映射',
      source: `示例企业B独立台账${run ? `（${run.status} @ ${run.at}）` : ''} + 媒体发布映射`
    });
    lanes.push({
      key: 'social', label: '平台自媒体（条）', planned: null, compactDone: null, channel: 'social',
      doneText: '无批次计划', detail: '10-08 起示例企业B不发自媒体平台稿', source: '—'
    });
  } else if (ent === '示例企业F') {
    // 1211：官网批次件的命名会漂（示例企业F-官网文章-20261210批次.md / 示例企业F-官网文章-20261211批次.md），
    // 且表格从「3 位 ID」改成「#456–459 已上线」。按文件名模糊匹配 + 链接取文章号，两者都不再绑死。
    let webFile = '';
    try {
      // 只要「文件名含当日日期 + 含官网 + 不是汇总/媒体映射」就认，前后缀随它怎么加；优先带「批次」的那份。
      webFile = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.md') && f.includes(compact) && /官网/.test(f) && !/每日发布结果|媒体发布映射/.test(f))
        .sort((a, b) => (b.includes('批次') ? 1 : 0) - (a.includes('批次') ? 1 : 0))[0] || '';
    } catch (e) { webFile = ''; }
    const webMd = webFile ? readTextSafe(path.join(dir, webFile)) : null;
    const web = parseWebBatch(webMd);
    const webIds = new Set(webMd ? [...webMd.matchAll(/示例企业F\.net\/(?:preferred|industry-trends)\/(\d+)\.html/g)].map((m) => m[1]) : []);
    const webCount = web ? web.planned : (webIds.size || null);
    const webDone = web ? web.done : (webMd ? (webMd.match(/已上线/g) || []).length : 0);
    lanes.push({
      key: 'website', label: '官网（篇）', planned: webCount, channel: 'site',
      compactDone: webCount ? Math.min(webDone || webCount, webCount) : null,
      doneText: webCount ? `${Math.min(webDone || webCount, webCount)}/${webCount} 已上线` : '当日无记录（官网批次未取到）',
      detail: webFile ? `批次件：${webFile}` : '未找到当日官网批次件',
      source: 'OpenChamber 官网发布报告（产物库/文档/示例企业F/<月>/…官网文章-<日期>…md）'
    });
    lanes.push({
      key: 'media', label: 'GEO 媒体（单）', planned: ms ? ms.total : null, channel: 'media',
      compactDone: ms ? ms.total : null,
      counts: ms ? { published: ms.published } : null,
      doneText: ms ? `${fmt(ms.published)} 已发布 · ${fmt(ms.publishing)} 发布中` : '无批次计划',
      detail: ms ? '含 1 单知乎删稿已退款（¥7）；状态按 15:40 后台现读' : '未找到当日媒体映射',
      source: 'GEO 媒体单（媒体发布映射 + 主台账 12-10 note）'
    });
    lanes.push({
      key: 'social', label: '平台自媒体（条）', planned: null, compactDone: null, channel: 'social',
      doneText: '无批次计划', detail: '当日无 publish-pipeline 自媒体批次', source: '—'
    });
  }
  return lanes;
}

// 官网批次件解析：只认文件里的第一张表（表头含 # / id / 序号），行数＝计划篇数，行内含「已上线/已发布/ok」＝已完成。
// 兼容两种历史写法：1204/1210 的「| 289 | 标题 | … | ok |」与 1211 的「| 1 | 类型 | 标题 | … | 已上线 #456 | 链接 |」。
function parseWebBatch(md) {
  if (!md) return null;
  const lines = String(md).split(/\r?\n/);
  const start = lines.findIndex((l) => /^\|\s*(#|id|序号)\s*\|/i.test(l));
  if (start < 0) return null;
  const rows = [];
  for (let i = start + 2; i < lines.length; i += 1) {
    if (!/^\|/.test(lines[i])) break;
    rows.push(lines[i]);
  }
  if (!rows.length) return null;
  return { planned: rows.length, done: rows.filter((r) => /已上线|已发布|\bok\b/i.test(r)).length };
}

// ── delivery_report：退码可能是 3，stdout 仍是完整 JSON ─────────────
function runDeliveryReport(root, date) {
  const script = path.join(root, 'publish-pipeline', 'scripts', 'delivery_report.js');
  const node = process.execPath;
  try {
    const out = execFileSync(node, [script, '--date', date, '--json', '--no-md'], {
      cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024, windowsHide: true
    });
    return JSON.parse(out);
  } catch (e) {
    const out = e && e.stdout ? String(e.stdout) : '';
    const start = out.indexOf('{');
    const end = out.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(out.slice(start, end + 1)); } catch (e2) { /* fallthrough */ }
    }
    throw new Error('delivery_report 输出无法解析：' + (e && e.message ? e.message : e));
  }
}

const SOURCE_LABEL = {
  pipeline: 'publish-pipeline',
  mixed: '流水线 + 客户机回传',
  openchamber: '产物库 · OpenChamber 承接'
};

// 逐家列出当日实际读取的文件（目录级、相对工作空间根），供来源徽标悬停与明细区展示，避免"这数哪来的"靠口头解释。
function collectSourceFiles(root, ent, month, compact) {
  const files = [];
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  const addIf = (p) => { if (fs.existsSync(p) && !files.includes(rel(p))) files.push(rel(p)); };
  try {
    const dir = path.join(root, 'publish-pipeline', 'input');
    for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith('.json') || !n.includes(compact)) continue;
      const p = path.join(dir, n);
      if (String(readTextSafe(p) || '').includes(ent)) addIf(p);
    }
  } catch (e) { /* 目录不存在时忽略 */ }
  addIf(path.join(root, 'publish-pipeline', 'progress.json'));
  addIf(path.join(root, '产物库', '文档', '_运营', '映射台账', month, `content-ledger-${compact}.jsonl`));
  const docDir = path.join(root, '产物库', '文档', ent, month);
  let docCount = 0;
  try {
    for (const n of fs.readdirSync(docDir)) {
      if (!n.includes(compact) || !n.endsWith('.md') || /每日发布结果/.test(n)) continue;
      // 关键件点名（官网批次件 / 媒体映射 / 发布汇总），其余创作件只报条数，避免一屏几十行
      if (/官网文章|官网批次|媒体发布映射|自媒体发布|顺企网发布/.test(n)) addIf(path.join(docDir, n));
      else docCount += 1;
    }
  } catch (e) { /* 该客户无产物库目录时忽略 */ }
  if (docCount) files.push(`产物库/文档/${ent}/${month}/（当日 ${docCount} 个创作件）`);
  if (ent === '示例企业B') addIf(path.join(root, 'publish-pipeline', 'daily-run-log-example_b-standalone.json'));
  for (const k of ['longding', 'yunyi']) {
    const p = path.join(root, 'publish-pipeline', 'out', `remote-status-${compact}-${k}.json`);
    if (!fs.existsSync(p)) continue;
    const j = readJson(p) || {};
    const names = (j.clients || []).map((x) => String(x.name)).join('|');
    if (names.includes(ent.replace('_示例企业F', '')) || ent.includes(names)) addIf(p);
  }
  return files;
}


const STATUS_LABEL = {
  complete: '完成', partial: '待补', blocked: '阻塞',
  'not-started': '无记录', skipped: '跳过', remote: '远程核验'
};
const SECTION_STATUS_LABEL = {
  done: '完成', partial: '待补', todo: '未跑', skipped: '跳过',
  blocked: '阻塞', external: '外部承接', 'not-started': '无记录'
};

// ── 创作/内容产出 ─────────────────────────────────────────────
// content-ledger 是 md2batch 的逐篇账，只覆盖公司机结构化批次；客户机（示例企业D/示例企业A顺企）
// 与 OpenChamber 的官网/GEO 媒体不在同一本账里。04 区块要把六家都列出来，所以这里
// 先把结构化账按「企业+平台+稿件文件名」去重，再从客户行的 merge/lanes 补各业务线数量。
// 单位不同（篇/条/单）只分列，不相加。
function creationLedgerKey(r) {
  const src = String(r.source_file || '').replace(/\\/g, '/');
  const base = src ? src.split('/').pop() : '';
  return `${r.platform || ''}|${base || r.title || ''}`;
}

function buildCreationRows(ledger, customers) {
  const rawCount = Array.isArray(ledger) ? ledger.length : 0;
  const byEnt = new Map();
  for (const r of (ledger || [])) {
    const name = r.customer || '未标注';
    if (!byEnt.has(name)) byEnt.set(name, { name, rows: 0, seen: new Set(), warn: new Set(), platforms: new Set() });
    const row = byEnt.get(name);
    row.rows += 1;
    const key = creationLedgerKey(r);
    if (num(r.warn_count) > 0) row.warn.add(key);
    if (row.seen.has(key)) continue;
    row.seen.add(key);
    if (r.platform) row.platforms.add(platCN(r.platform));
  }

  const supplements = new Map();
  for (const c of (customers || [])) {
    const parts = [];
    if (c.merge && num(c.merge.remoteDone) > 0) {
      const plats = (c.merge.remotePlats || []).map(platCN);
      parts.push({
        count: num(c.merge.remoteDone),
        text: `${c.merge.machineLabels || '客户机'}${plats.length ? ' ' + plats.join('/') : ''} ${fmt(c.merge.remoteDone)} 条（发布条目）`,
        source: '客户机采集',
        platforms: plats
      });
    }
    for (const lane of (c.lanes || [])) {
      if (lane.key === 'website' && num(lane.planned) > 0) {
        parts.push({
          count: num(lane.planned),
          text: `官网 ${fmt(lane.planned)} 篇`,
          source: '官网批次',
          platforms: ['官网']
        });
      }
      if (lane.key === 'media' && num(lane.planned) > 0) {
        const unit = /单/.test(lane.label || '') ? '单' : '条';
        parts.push({
          count: num(lane.planned),
          text: `GEO 媒体 ${fmt(lane.planned)} ${unit}`,
          source: '媒体映射',
          platforms: ['GEO 媒体']
        });
      }
    }
    if (parts.length) supplements.set(c.enterprise, parts);
  }

  const rows = [];
  const used = new Set();
  const push = (name, ledgerRow) => {
    const parts = supplements.get(name) || [];
    const count = ledgerRow ? ledgerRow.seen.size : 0;
    const platforms = new Set(ledgerRow ? Array.from(ledgerRow.platforms) : []);
    for (const p of parts) for (const x of (p.platforms || [])) platforms.add(x);
    const sourceParts = [];
    if (ledgerRow) {
      sourceParts.push(`content-ledger ${fmt(count)} 篇${ledgerRow.rows > count ? `（原始 ${fmt(ledgerRow.rows)} 行，按同篇去重）` : ''}`);
    }
    for (const p of parts) sourceParts.push(p.source);
    rows.push({
      name,
      count,
      rawCount: ledgerRow ? ledgerRow.rows : 0,
      warn: ledgerRow ? ledgerRow.warn.size : 0,
      otherText: parts.map((p) => p.text).join(' + ') || '—',
      sourceText: sourceParts.join(' + ') || '无结构化台账',
      platforms: Array.from(platforms)
    });
    used.add(name);
  };
  for (const c of (customers || [])) push(c.enterprise, byEnt.get(c.enterprise));
  for (const [name, row] of byEnt) if (!used.has(name)) push(name, row);
  return {
    rows,
    count: rows.reduce((n, r) => n + r.count, 0),
    rawCount,
    gateWarn: rows.reduce((n, r) => n + r.warn, 0)
  };
}

function buildModel(opts) {
  const root = opts.root;
  const date = opts.date || localDate();
  const compact = ymd(date);
  const month = date.slice(0, 7);

  const report = runDeliveryReport(root, date);

  const ledgerFile = path.join(root, '产物库', '文档', '_运营', '映射台账', month, `content-ledger-${compact}.jsonl`);
  const ledger = readJsonl(ledgerFile);

  const watchFile = path.join(root, 'publish-pipeline', 'out', `daily-watch-${compact}.json`);
  const watch = readJson(watchFile);

  const progressFile = path.join(root, 'publish-pipeline', 'progress.json');
  const progress = readJson(progressFile) || {};
  const platformRules = readJson(path.join(root, 'publish-pipeline', 'rules', 'platform-rules.json')) || { platforms: {} };

  // 1211：`auth-state/remote-instances.json`（旧 OpenChamber 实例快照）已停更在 11-12，
  // 看板不再读它——一个 28 天前的快照留在数据源表里，只会让人以为远程机状态还有第二个来源。
  // 1208：两台机器本地采集后回传的状态文件（示例企业D机 / 示例企业A机）
  const remoteStatusFiles = [
    { key: 'longding', label: '示例企业D机', file: path.join(root, 'publish-pipeline', 'out', `remote-status-${compact}-longding.json`) },
    { key: 'yunyi', label: '示例企业A机', file: path.join(root, 'publish-pipeline', 'out', `remote-status-${compact}-yunyi.json`) }
  ].map((m) => ({ ...m, data: readJson(m.file) }));

  const planFile = path.join(root, 'publish-pipeline', 'cron', 'daily-plan.json');
  const plan = readJson(planFile);
  const planSections = {};
  if (plan && Array.isArray(plan.sections)) {
    for (const s of plan.sections) planSections[s.id] = s;
  }
  // 1214：停发日（周末／跳过日）判定——决定「当日无台账」是故障还是正常状态，见 resolveRestDay 注释
  const restDay = resolveRestDay(root, date, plan);

  // ── 当日 progress 明细（本地日界） ──
  const [yy, mm, dd] = date.split('-').map(Number);
  const dayStart = new Date(yy, mm - 1, dd, 0, 0, 0, 0).getTime();
  const dayEnd = new Date(yy, mm - 1, dd + 1, 0, 0, 0, 0).getTime();
  const todayItems = [];
  for (const key of Object.keys(progress)) {
    const v = progress[key] || {};
    const ts = Number(v.ts);
    if (!isFinite(ts) || ts < dayStart || ts >= dayEnd) continue;
    const parts = key.split(':');
    const enterprise = parts[0] || '';
    const platform = parts.length > 1 ? parts[parts.length - 1] : '';
    const itemId = parts.length > 2 ? parts.slice(1, -1).join(':') : '';
    todayItems.push({
      key, enterprise, platform, itemId,
      status: v.status || '', mode: v.mode || '',
      url: v.url || '', ts, aiDeclaration: v.aiDeclaration || null
    });
  }
  todayItems.sort((a, b) => b.ts - a.ts);

  // 本机 AI 声明缺失：仅统计要求声明的平台；同一条多平台按平台分别判断。
  const localAiByPlatform = {};
  for (const it of todayItems) {
    if (it.status !== 'done' || it.aiDeclaration === 'ai_creation' || it.aiDeclaration === 'AI_CREATION') continue;
    if (!platformRequiresAiDeclaration(it.platform, platformRules)) continue;
    localAiByPlatform[it.platform] = (localAiByPlatform[it.platform] || 0) + 1;
  }
  const localAiMissing = Object.values(localAiByPlatform).reduce((a, b) => a + b, 0);

  // ── 平台维度：今日完成条数（含草稿，单独标注） ──
  const platformMap = new Map();
  for (const it of todayItems) {
    if (it.status !== 'done') continue;
    const name = it.platform || 'unknown';
    if (!platformMap.has(name)) platformMap.set(name, { name, publish: 0, draft: 0, failed: 0 });
    const row = platformMap.get(name);
    if (it.mode === 'draft') row.draft += 1; else row.publish += 1;
  }
  for (const it of todayItems) {
    if (it.status === 'done') continue;
    const name = it.platform || 'unknown';
    if (!platformMap.has(name)) platformMap.set(name, { name, publish: 0, draft: 0, failed: 0 });
    platformMap.get(name).failed += 1;
  }
  const platforms = Array.from(platformMap.values())
    .sort((a, b) => (b.publish + b.draft) - (a.publish + a.draft) || a.name.localeCompare(b.name));

  // OpenChamber 接管的客户：批次不在 publish-pipeline/input，计划/完成取当日实际业务线
  const OPENCHAMBER_CUSTOMERS = {
    '示例企业B': '产物库 · OpenChamber 承接（03:00 独立任务 oc-example_b；数据取当日媒体映射与独立运行台账）',
    '示例企业F': '产物库 · OpenChamber 承接（夜班 00:05 / 早班 05:00；数据取官网批次件与媒体映射）'
  };

  // ── 客户行 ──
  const customers = (report.customers || []).map((c) => {
    const summary = c.summary || {};
    const social = summary.social || {};
    const geo = summary.geo || null;
    const media = summary.media || null;
    const website = summary.website || null;
    const byPlatform = social.byPlatform || {};
    const rows = Object.keys(byPlatform).map((name) => ({
      name,
      planned: byPlatform[name].planned,
      done: byPlatform[name].done,
      failed: byPlatform[name].failed,
      missing: byPlatform[name].missing,
      runBy: byPlatform[name].runBy || ''
    })).sort((a, b) => (num(b.done) || 0) - (num(a.done) || 0));
    // 1211 守恒门：远程实例回传的 social 汇总层 failed/missing 常与 done 打架（示例企业D 38+1+6>38），
    // 直接抄会把"全发完"显示成「待补 37/38 失败1」。按 lib/social-conservation.js 重判后再落到看板字段。
    const cons = applyConservation(social);
    // 状态标签不在这里改：下方「按归一后 gap 重判」那段（897 行附近）统一按 c.missing/c.failed
    // 设 complete/partial，守恒后的 gap 已写回这两个字段，pill 自然跟着对（真失败仍显示待补）。
    const items = todayItems.filter((it) => it.enterprise === c.enterprise);
    // 1211 Phase 1：执行宿主与发布通道拆开；两项都由 lib/publish-ledger.js 归一化，
    // 看板与 publish-ledger-<date>.jsonl 共用同一套字段，避免两处各写一份判断。
    const norm = normalizeCustomer({ enterprise: c.enterprise, socialRunBy: c.socialRunBy });

    // OpenChamber 客户：按各业务线台账取数，单位分列、不相加；其余客户沿用交付底账
    const sourceNote = OPENCHAMBER_CUSTOMERS[c.enterprise] || '';
    const lanes = sourceNote ? openChamberLanes(root, date, month, compact, c.enterprise) : [];
    let planLane = null;
    if (lanes.length) {
      // 1211：OpenChamber 不产 input 批次，计划取自其业务线记录；优先取「有计划且拿到完成数」的那一路。
      const pick = lanes.find((l) => l.planned != null && l.compactDone != null)
        || lanes.find((l) => l.planned != null)
        || null;
      if (pick) planLane = { label: pick.label, planned: pick.planned, done: pick.compactDone };
    } else if (num(social.planned) == null) {
      if (media && num(media.planned) > 0) planLane = { label: '媒体', planned: num(media.planned), done: num(media.accepted) || 0 };
      else if (geo && num(geo.planned) > 0) planLane = { label: 'GEO 回填', planned: num(geo.planned), done: num(geo.backfilled) || 0 };
      else if (website && num(website.planned) > 0) planLane = { label: '官网', planned: num(website.planned), done: num(website.published) || 0 };
    }

    return {
      enterprise: c.enterprise,
      status: c.status,
      statusLabel: STATUS_LABEL[c.status] || c.status || '—',
      socialRunBy: c.socialRunBy || '',
      machine: c.machine || '',
      executor: norm.executor,
      executorLabel: norm.executorLabel,
      channels: norm.channels,
      channelLabel: norm.channelLabel,
      control: c.control || null,
      planned: cons ? cons.planned : num(social.planned),
      done: cons ? cons.done : num(social.done),
      failed: cons ? cons.failed : (num(social.failed) || 0),
      extraFailed: cons ? cons.extraFailed : (num(social.extraFailed) || 0),
      missing: cons ? cons.missing : (num(social.missing) || 0),
      conservationNote: cons ? cons.note : '',
      draft: num(social.draft) || 0,
      noLink: cons ? cons.noLink : (num(social.noLink) || 0),
      planLane,
      lanes,
      source: sourceKindOf(c.enterprise, norm.channels),
      sourceNote,
      sourceFiles: collectSourceFiles(root, c.enterprise, month, compact),
      platforms: rows,
      items,
      geo,
      media,
      website,
      shunqi: summary.shunqi || null,
      client: summary.client || null,
      docs: summary.docs || {},
      anomalies: c.anomalies || [],
      warnings: num(c.warnings) || 0,
      blocking: num(c.blocking) || 0,
      partials: num(c.partials) || 0
    };
  });

  // ── 远程机数据（示例企业D机 / 示例企业A机，读本机回传的采集文件） ──
  const remoteMachines = remoteStatusFiles.map((m) => {
    const d = m.data || {};
    const clients = Array.isArray(d.clients) ? d.clients : [];
    const sums = clients.reduce((a, c) => {
      a.done += num(c.done) || 0;
      a.failed += num(c.failed) || 0;
      a.draft += num(c.draft) || 0;
      a.noLink += num(c.missingLinks) || 0;
      return a;
    }, { done: 0, failed: 0, draft: 0, noLink: 0 });
    // 按平台统计缺失：平台条数 − 备注里明确已声明的条数；再剔除豁免平台。
    const platformTotals = {};
    for (const c of clients) for (const [p, n] of Object.entries(c.platforms || {})) {
      platformTotals[p] = (platformTotals[p] || 0) + (Number(n) || 0);
    }
    const aiByPlatform = missingByPlatform(platformTotals, declaredCountsFromNotes(d.notes), platformRules);
    if (!Object.keys(platformTotals).length) {
      let fallback = 0;
      for (const note of (d.notes || [])) {
        const mm = /(\d+)\s*条中\s*(\d+)\s*条\s*aiDeclaration=MISSING/i.exec(note);
        if (mm) fallback += Number(mm[2]);
      }
      if (fallback) aiByPlatform.unknown = fallback;
    }
    const aiMissing = Object.values(aiByPlatform).reduce((a, b) => a + b, 0);
    // 1211：计划/待补/链接优先吃采集件自带的字段（board_daily.js 产出）。
    // 旧件（12-10 那种手工采的）没有 planned，这里就留 null，由渲染层回落公司侧底账——
    // 混用的后果实测过：底账是 08:40 快照、采集件是现取，同一天会出现 35/38 与 36/38 两个数。
    const clientPlannedSum = clients.reduce((a, c) => a + (num(c.planned) || 0), 0);
    const plannedFromFeed = num(d.totals && d.totals.planned) != null || clients.some((c) => num(c.planned) != null);
    return {
      key: m.key, label: m.label, available: !!m.data, file: m.file, data: m.data,
      machine: d.machine || '', collectedAt: d.generatedAt || null,
      dataAsOf: d.dataAsOf || d.fileMtime || null,
      remoteDate: d.date || '',
      verified: d.verified !== false, collectedVia: d.collectedVia || '',
      clients, notes: d.notes || [],
      totals: d.totals || sums, sums, aiMissing, aiByPlatform,
      planned: plannedFromFeed ? (num(d.totals && d.totals.planned) != null ? num(d.totals.planned) : clientPlannedSum) : null,
      pending: num(d.totals && d.totals.pending), links: num(d.totals && d.totals.links),
      plannedFromFeed,
    };
  });
  const remoteTotals = remoteMachines.filter((m) => m.available).reduce((a, m) => {
    a.done += num(m.totals.done) || 0;
    a.failed += num(m.totals.failed) || 0;
    a.planFailed += Math.min(num(m.totals.failed) || 0, Math.max(0, (num(m.planned) || 0) - (num(m.totals.done) || 0)));
    a.extraFailed += Math.max(0, (num(m.totals.failed) || 0) - Math.min(num(m.totals.failed) || 0, Math.max(0, (num(m.planned) || 0) - (num(m.totals.done) || 0))));
    a.draft += num(m.totals.draft) || 0;
    a.noLink += num(m.totals.missingLinks) || 0;
    a.aiMissing += m.aiMissing || 0;
    if (m.planned != null) { a.planned += m.planned; a.hasPlanned = true; }
    if (num(m.pending) != null) { a.pending += num(m.pending); a.hasPending = true; }
    return a;
  }, { done: 0, failed: 0, planFailed: 0, extraFailed: 0, draft: 0, noLink: 0, aiMissing: 0, planned: 0, hasPlanned: false, pending: 0, hasPending: false });
  const longdingRemote = remoteMachines.find((m) => m.key === 'longding');
  const yunyiRemote = remoteMachines.find((m) => m.key === 'yunyi');

  // ── 多来源客户合并口径（1211）──
  // 同一客户的工作可能分布在公司机（自媒体）与客户机（顺企）；示例企业A的 示例企业A1/3/网络 是同一客户的账号分组。
  // 平台不重叠 → 相加（自媒体 + 顺企 = 合计）；平台重叠 → 同一工作流的两种测量，只并列不累加。
  const REMOTE_ACCOUNT_OWNER = { 示例企业A1: '示例企业A', 示例企业A3: '示例企业A', 示例企业A: '示例企业A', 示例企业D: '示例企业D' };
  const customerByName = new Map(customers.map((c) => [c.enterprise, c]));
  for (const m of remoteMachines) {
    if (!m.available) continue;
    for (const c of m.clients || []) {
      const loc = customerByName.get(REMOTE_ACCOUNT_OWNER[c.name] || c.name);
      if (!loc) continue;
      loc.remoteLanes = loc.remoteLanes || [];
      loc.remoteLanes.push({
        account: c.name, machineLabel: m.label, done: num(c.done) || 0,
        planned: num(c.planned), platformCounts: c.platforms || {},
        platforms: Object.keys(c.platforms || {})
      });
    }
  }
  for (const c of customers) {
    const lanes = c.remoteLanes || [];
    if (!lanes.length) { c.merge = null; continue; }
    const remoteDone = lanes.reduce((a, l) => a + l.done, 0);
    const remotePlats = [...new Set(lanes.flatMap((l) => l.platforms))];
    const localDone = num(c.done) || 0;
    const overlap = remotePlats.filter((p) => (c.platforms || []).some((x) => x.name === p));
    const machineLabels = [...new Set(lanes.map((l) => l.machineLabel))].join('/');
    // 1214：按平台聚合出「完成/计划」两份数，供 01 区行内标签（顺企网 210/210（示例企业A机））用。
    // 完成数取采集件的 platforms 计数（与 done 同源）；计划数只在「该账号只有一个平台」时全额归它，
    // 多平台账号不猜分配比例——宁可只显示完成数，也不要编一个计划数出来。
    const byPlatform = {};
    for (const l of lanes) {
      const plats = Object.entries(l.platformCounts || {});
      for (const [p, n] of plats) {
        const row = byPlatform[p] || (byPlatform[p] = { done: 0, planned: 0, hasPlanned: false });
        row.done += num(n) || 0;
        if (plats.length === 1 && num(l.planned) != null) { row.planned += num(l.planned); row.hasPlanned = true; }
      }
    }
    const hasRemotePlanned = lanes.some((l) => num(l.planned) != null);
    const remotePlannedSum = hasRemotePlanned ? lanes.reduce((a, l) => a + (num(l.planned) || 0), 0) : null;
    c.merge = overlap.length
      ? {
        kind: 'parallel', localDone, remoteDone, remotePlats, machineLabels,
        remotePlanned: remotePlannedSum, byPlatform,
        text: `采集件 ${remoteDone} · 本机台账 ${localDone}（同一工作流两种测量，不累加）`
      }
      : {
        kind: 'sum', localDone, remoteDone, total: localDone + remoteDone, remotePlats, machineLabels,
        remotePlanned: remotePlannedSum, byPlatform,
        text: `自媒体 ${localDone}（公司机）+ ${remotePlats.length ? remotePlats.map(platCN).join('/') : '客户机线'} ${remoteDone}${remotePlannedSum != null ? `/${remotePlannedSum}` : ''}（${machineLabels}）= ${localDone + remoteDone} 条`
      };
  }

  // AI 声明缺失合计：本机 + 远程，仅要求声明的平台。
  const aiByPlatform = { ...localAiByPlatform };
  for (const m of remoteMachines) {
    for (const [p, n] of Object.entries(m.aiByPlatform || {})) aiByPlatform[p] = (aiByPlatform[p] || 0) + n;
  }
  const aiMissing = Object.values(aiByPlatform).reduce((a, b) => a + b, 0);

  // ── 汇总 KPI ──
  const companyPublished = todayItems.filter((it) => it.status === 'done').length;
  const companyDraft = customers.reduce((s, c) => s + (c.draft || 0), 0);
  const companyNoLink = customers.reduce((s, c) => s + (c.noLink || 0), 0);
  const creation = buildCreationRows(ledger, customers);
  const kpi = {
    customersTotal: customers.length,
    customersComplete: customers.filter((c) => c.status === 'complete').length,
    created: ledger ? creation.count : null,
    createdGateWarn: ledger ? creation.gateWarn : null,
    published: companyPublished + remoteTotals.done,
    companyPublished,
    longdingPublished: longdingRemote && longdingRemote.available ? (num(longdingRemote.totals.done) || 0) : null,
    yunyiPublished: yunyiRemote && yunyiRemote.available ? (num(yunyiRemote.totals.done) || 0) : null,
    clientPublished: longdingRemote && longdingRemote.available ? (num(longdingRemote.totals.done) || 0) : null,
    failed: customers.reduce((s, c) => s + (c.failed || 0), 0),
    extraFailed: customers.reduce((s, c) => s + (c.extraFailed || 0), 0),
    failedTotal: customers.reduce((s, c) => s + (c.failedTotal || 0), 0),
    companyDraft,
    remoteDraft: remoteTotals.draft,
    draft: companyDraft + remoteTotals.draft,
    remoteNoLink: remoteTotals.noLink,
    noLink: companyNoLink + remoteTotals.noLink,
    missing: customers.reduce((s, c) => s + (c.missing || 0), 0),
    aiMissing,
    aiMissingLocal: localAiMissing,
    aiMissingRemote: remoteTotals.aiMissing,
    aiMissingByPlatform: aiByPlatform,
    aiMissingLongding: longdingRemote ? longdingRemote.aiMissing : 0,
    aiMissingYunyi: yunyiRemote ? yunyiRemote.aiMissing : 0
  };
  const mediaLanes = [];
  const websiteLanes = [];
  for (const c of customers) for (const l of (c.lanes || [])) {
    if (l.key === 'media' && num(l.planned)) mediaLanes.push({ name: c.enterprise, planned: l.planned, published: (l.counts && l.counts.published) || 0 });
    if (l.key === 'website' && num(l.planned)) websiteLanes.push({ name: c.enterprise, planned: l.planned, done: l.compactDone == null ? null : l.compactDone });
  }
  kpi.geoMediaOrders = mediaLanes.reduce((s, x) => s + x.planned, 0);
  kpi.geoMediaPublished = mediaLanes.reduce((s, x) => s + x.published, 0);
  kpi.geoMediaParts = mediaLanes.map((x) => `${x.name} ${x.planned}`);
  kpi.websiteCount = websiteLanes.reduce((s, x) => s + x.planned, 0);
  kpi.websiteDone = websiteLanes.reduce((s, x) => s + (num(x.done) || 0), 0);
  kpi.websiteParts = websiteLanes.map((x) => `${x.name} ${x.planned}`);

  // ── 核心指标（平台发布口径）+ 数据完整性 ──
  const core = { planned: 0, done: 0, failed: 0, extraFailed: 0, failedTotal: 0, missing: 0, draft: 0, noLink: 0, inPlan: 0, extra: 0, gap: 0 };
  const coreMissing = [];
  for (const c of customers) {
    const platformPlanned = (c.platforms || []).reduce((n, p) => n + (Number(p.planned) || 0), 0);
    // 1211：c.failed 已是「计划内失败」（计划名额没被 done 填满的那部分）；计划外失败单列。
    let gapFailed = c.failed || 0;
    let extraFailed = c.extraFailed || 0;
    if (platformPlanned > 0 && platformPlanned !== c.planned) {
      coreMissing.push(`${c.enterprise}：平台计划合计 ${platformPlanned} ≠ 客户计划 ${c.planned}（数据错误）`);
    }
    let gapMissing = 0;
    if (c.planned != null) {
      // 1211 修：未跑 = 计划 − 完成 − 失败。旧写法只减完成，失败被重复计入（出现 32+3+6 > 38）。
      gapMissing = Math.max(0, c.planned - (c.done || 0) - gapFailed);
      const inPlan = Math.max(0, c.planned - gapMissing - gapFailed);
      const extra = Math.max(0, (c.done || 0) - inPlan);
      if (inPlan + gapFailed + gapMissing !== c.planned) {
        coreMissing.push(`${c.enterprise}：完成 ${inPlan} + 失败 ${gapFailed} + 未跑 ${gapMissing} ≠ 计划 ${c.planned}（数据错误）`);
      }
      core.planned += c.planned;
      core.inPlan += inPlan;
      core.extra += extra;
      core.gap += gapMissing + gapFailed + (c.noLink || 0);
      // 供 --json / 定时早报复用同一口径；同时把归一后的未跑/失败写回，展示只认这一份数
      c.inPlan = inPlan;
      c.extra = extra;
      c.gap = gapMissing + gapFailed + (c.noLink || 0);
      c.missing = gapMissing;
      c.failed = gapFailed;
      c.extraFailed = extraFailed;
      c.failedTotal = gapFailed + extraFailed;
      // 1211：状态标签也以归一后的数为准，避免「完成 37/38」旁边挂一个「阻塞」。
      // 条目级 blocked 已计入 failed（或 missing），标签统一成 完成 / 待补。
      if (gapMissing > 0 || gapFailed > 0) { c.status = 'partial'; c.statusLabel = '待补'; }
      else { c.status = 'complete'; c.statusLabel = '完成'; }
    }
    if (c.planned != null) {
      for (const k of ['planned', 'done', 'failed', 'missing', 'draft', 'noLink']) {
        if (num(c[k]) == null) coreMissing.push(`${c.enterprise}.${k} 缺失`);
      }
    }
    core.done += c.done || 0;
    core.failed += c.planned != null ? gapFailed : (c.failed || 0);
    core.extraFailed += extraFailed;
    core.failedTotal += (c.planned != null ? gapFailed : (c.failed || 0)) + extraFailed;
    core.missing += c.planned != null ? gapMissing : (c.missing || 0);
    core.draft += c.draft || 0;
    core.noLink += c.noLink || 0;
  }
  const integrity = [...coreMissing];
  // 停发日的「当日无件」留痕：照常显示在看板与早报里，但不算数据故障（不进完整性门）
  const restNotes = [];
  if (!fs.existsSync(progressFile)) integrity.push(`progress.json 不存在（${progressFile}）`);
  // 1214 停发日：当日没有创作台账／体检快照是**排班本身**决定的（05:00 班次不排；看护任务 1214 起
  // 周末也跑，但机器没醒当日仍会没有），不是数据源坏了。记进 restNotes 留痕，不进完整性门——
  // 否则 08:40 流水线只会发「数据不完整」告警，把当日真有动作的示例企业B一起吞掉（1212/1213 实测）。
  // 其余各条（采集件日期不符／未核实／超龄、progress.json 缺失、台账数据自相矛盾）在停发日照样判红。
  if (!ledger) {
    const msg = `创作台账 content-ledger-${compact}.jsonl ${restDay.active ? '当日无（停发日不排 05:00 班次，属正常）' : '不存在（当日未生成或未跑记录）'}`;
    (restDay.active ? restNotes : integrity).push(msg);
  }
  if (!watch) {
    const msg = `daily-watch-${compact}.json ${restDay.active ? '当日无（停发日无班次，看护件缺失不影响判定，属正常）' : '不存在（卡点无法按快照回退）'}`;
    (restDay.active ? restNotes : integrity).push(msg);
  }
  if (restDay.skipError) integrity.push(`跳过日台账读不到（${restDay.skipError}）——停发日判据不可用，按工作日从严`);
  for (const m of remoteMachines) {
    if (!m.available) {
      const msg = `${m.label}采集文件 ${path.basename(String(m.file || `${m.key}.json`))} ${restDay.active ? '当日无（停发日该机未上报，按 0 计）' : '不存在'}`;
      (restDay.active ? restNotes : integrity).push(msg);
    } else {
      // 1211：远端数据「有文件」不等于「是今天的」。日期、核实标记、快照龄三条都查，
      // 防止 08:40 推送拿昨天的采集件冒充今天（只查存在性正是假绿灯的经典形状）。
      if (String(m.remoteDate || '') !== date) {
        integrity.push(`${m.label}采集件日期 ${m.remoteDate || '空'} ≠ ${date}（不能当今日数据）`);
      }
      if (!m.verified) integrity.push(`${m.label}采集件未核实（verified=false，可能来自镜像/回退）`);
      // 1211：采集件是「拉回来的」，不是客户机实时推的。生成时间太旧说明 08:30 的拉取没跑，
      // 不能拿上一班的文件当今日数据；日期/龄两条都查。
      const genTs = Date.parse(String(m.collectedAt || ''));
      if (!Number.isFinite(genTs)) {
        integrity.push(`${m.label}采集件缺 generatedAt，无法确认拉取时间`);
      } else {
        if (String(m.collectedAt || '').slice(0, 10) !== date) {
          integrity.push(`${m.label}采集件生成时间 ${m.collectedAt} ≠ ${date}`);
        }
        const genAgeH = (Date.now() - genTs) / 3600000;
        if (genAgeH > 6) integrity.push(`${m.label}采集件生成已 ${genAgeH.toFixed(1)} 小时（08:30 拉取任务可能没跑）`);
      }
      const ts = Date.parse(String(m.dataAsOf || ''));
      if (!Number.isFinite(ts)) {
        integrity.push(`${m.label}采集件缺 dataAsOf，无法确认数据新鲜度`);
      } else {
        const ageH = (Date.now() - ts) / 3600000;
        if (ageH > 18) integrity.push(`${m.label}数据快照已 ${ageH.toFixed(1)} 小时未更新（dataAsOf ${m.dataAsOf}）`);
      }
    }
  }

  // ── 卡点：daily-watch 快照只作为起点；能用当日实时数据复核的一律以实时为准 ──
  const watchSections = (watch && Array.isArray(watch.sections)) ? watch.sections : [];
  const watchAt = watch && watch.checkedAt ? watch.checkedAt : null;
  const liveVerdict = (s) => {
    const c = customers.find((x) => x.enterprise === s.client);
    if (!c) return null;
    const key = String(s.id).split('.').pop();
    if (key === 'shunqi') {
      const p = (c.platforms || []).find((x) => x.name === 'shunqi') || c.shunqi;
      if (p && num(p.planned) > 0 && num(p.done) >= num(p.planned) && !num(p.failed)) {
        return { evidence: `${fmt(p.done)}/${fmt(p.planned)}`, note: '实时复核：顺企计划内已完成' };
      }
    }
    if (key === 'selfmedia' && num(c.planned) != null && num(c.done) >= num(c.planned)) {
      const extra = Math.max(0, (num(c.done) || 0) - (num(c.planned) || 0));
      return { evidence: `${fmt(c.planned)}/${fmt(c.planned)}${extra ? ` + 补发 ${fmt(extra)}` : ''}`, note: '实时复核：计划内已完成，另有计划外补发（不计计划内）' };
    }
    if (key === 'geo' && c.geo && num(c.geo.planned) != null && num(c.geo.backfilled) >= num(c.geo.planned)) {
      return { evidence: `${fmt(c.geo.backfilled)}/${fmt(c.geo.planned)}`, note: `实时复核：GEO 已回填（${c.geo.phase || '—'}）` };
    }
    if (key === 'site') {
      // 1211：官网线（OpenChamber 承接）按当日批次件实时复核，不再沿用快照的 partial。
      const lane = (c.lanes || []).find((l) => l.key === 'website');
      if (lane && num(lane.planned) > 0) {
        const done = num(lane.compactDone) || 0;
        if (done >= num(lane.planned)) {
          return { evidence: `${fmt(done)}/${fmt(lane.planned)}`, note: '实时复核：官网批次件已全部上线' };
        }
        return { pending: true, note: `实时复核：官网 ${fmt(done)}/${fmt(lane.planned)}，缺 ${fmt(num(lane.planned) - done)} 篇未上线` };
      }
      return { pending: true, note: '实时复核：未找到当日官网批次件，需确认 OpenChamber 是否产出' };
    }
    if (key === 'batch' && c.status === 'complete' && (num(c.done) || 0) > 0) {
      return { evidence: '交付 complete', note: '实时复核：发布已完成；该线由 OpenChamber 承接，不产 input 批次 JSON' };
    }
    return null;
  };
  const resolvedBlockers = [];
  const declaredSkips = [];
  const blockers = [];
  for (const s of watchSections) {
    if (s.status === 'done' || s.status === 'external' || !(num(s.min) > 0 || s.status === 'blocked')) continue;
    const meta = planSections[s.id] || {};
    const base = {
      id: s.id,
      client: s.client || meta.client || '',
      title: meta.title || s.id,
      status: s.status,
      statusLabel: SECTION_STATUS_LABEL[s.status] || s.status,
      evidence: num(s.evidence) || 0,
      min: num(s.min) || 0,
      snapshotEvidence: num(s.evidence) || 0
    };
    const live = liveVerdict(s);
    const optional = /仅当|条件/.test(String(meta.title || '')) || meta.optional === true;
    if (restDay.active && s.status === 'skipped') {
      // 1214：看护任务扩到周六日后，停发日的 daily-watch 每节都是 skipped＝排班本身，不是缺口。
      // 但当日真跑过东西（有实时证据）仍按实时销项，别让豁免把真产出也一起吞掉。
      if (live && !live.pending) {
        resolvedBlockers.push({ ...base, status: 'done', statusLabel: '停发日已有实时证据', liveEvidence: live.evidence, liveNote: live.note, checkedAt: watchAt });
      } else {
        declaredSkips.push({ ...base, note: '停发日按计划跳过（当日不排班，不算缺口）' });
      }
    } else if (live) {
      if (live.pending) blockers.push({ ...base, note: live.note, checkedAt: watchAt });
      else resolvedBlockers.push({ ...base, status: 'done', statusLabel: '实时已解决', liveEvidence: live.evidence, liveNote: live.note, checkedAt: watchAt });
    } else if (s.status === 'skipped' && optional) {
      declaredSkips.push({ ...base, note: '按计划声明跳过（条件项未触发，不算缺口）' });
    } else {
      blockers.push(base);
    }
  }
  blockers.sort((a, b) => {
    const rank = { blocked: 0, partial: 1, todo: 2, skipped: 3, external: 4 };
    return (rank[a.status] == null ? 9 : rank[a.status]) - (rank[b.status] == null ? 9 : rank[b.status]);
  });
  const resolvedIds = new Set(resolvedBlockers.map((b) => b.id));
  const rawWarns = (watch && Array.isArray(watch.warns)) ? watch.warns : [];
  const watchWarns = rawWarns.map((w) => {
    if (/aiDeclaration|AI 创作声明|未回报\s*AI/i.test(w)) return null;
    if (/远程实例快照.*未刷新/.test(w) && remoteMachines.some((m) => m.available)) return null;
    if (/必需交付证据暂缺/.test(w)) {
      const ids = (String(w).split(/[：:]/)[1] || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean)
        .filter((id) => !resolvedIds.has(id));
      return ids.length ? `必需交付证据暂缺：${ids.join(',')}` : null;
    }
    return w;
  }).filter(Boolean);
  const watchReds = (watch && Array.isArray(watch.reds)) ? watch.reds.filter((w) => !/aiDeclaration|AI 创作声明/i.test(w)) : [];
  const watchNotes = (watch && Array.isArray(watch.notes)) ? watch.notes.filter((w) => {
    if (/aiDeclaration|AI 创作声明/i.test(w)) return false;
    if (/远程实例快照.*未刷新/.test(w) && remoteMachines.some((m) => m.available)) return false;
    return true;
  }) : [];

  // ── 总体状态 ──
  const totals = report.totals || {};
  const blockedCount = customers.filter((c) => c.status === 'blocked').length;
  const reasons = [];
  if (blockedCount > 0 || watchReds.length) reasons.push(`存在阻塞项（阻塞客户 ${fmt(blockedCount)}、红灯 ${watchReds.length}）`);
  if ((num(totals.partial) || 0) > 0) reasons.push(`${fmt(totals.partial)} 家客户待补`);
  if ((num(totals.notStarted) || 0) > 0) reasons.push(`${fmt(totals.notStarted)} 家客户无记录`);
  if ((num(totals.warnings) || 0) > 0) reasons.push(`${fmt(totals.warnings)} 条提醒`);
  const actionableBlockers = blockers.filter((b) => b.status !== 'skipped');
  if (actionableBlockers.length) reasons.push(`${actionableBlockers.length} 个节次待补/未跑`);
  let level = 'ok';
  let levelLabel = '正常';
  if (!customers.length || blockedCount > 0 || watchReds.length) { level = 'bad'; levelLabel = '异常'; }
  else if ((num(totals.partial) || 0) > 0 || (num(totals.notStarted) || 0) > 0 || watchWarns.length || blockers.length) { level = 'warn'; levelLabel = '预警'; }
  if (integrity.length) {
    level = 'bad';
    levelLabel = '数据不完整';
    reasons.unshift(`数据不完整 ${integrity.length} 项：${integrity.slice(0, 2).join('；')}${integrity.length > 2 ? ' 等' : ''}`);
  }
  if (watch && watch.status === 'RED' && level !== 'bad') { level = 'bad'; levelLabel = '异常'; }
  if (watch && watch.status === 'WARN' && level === 'ok') { level = 'warn'; levelLabel = '预警'; }
  // 1214 停发日：没排班的客户当日 0 条是**排班本身**，不是待补。总体状态改按「当日真有动作的线」判，
  // 并把「N 家客户待补／无记录」这类停发日噪声从摘要里摘掉。阻塞、红灯、完整性故障一律照旧判红，
  // 这条只降「没排班」，不降「出了问题」。
  if (restDay.active && !integrity.length && blockedCount === 0 && !watchReds.length && !(watch && watch.status === 'RED')) {
    const activeToday = customers.filter(customerHadWorkToday);
    const gapped = activeToday.filter((c) => (num(c.gap) || 0) > 0);
    for (let i = reasons.length - 1; i >= 0; i--) {
      if (/家客户待补|家客户无记录/.test(reasons[i])) reasons.splice(i, 1);
    }
    level = gapped.length || actionableBlockers.length ? 'warn' : 'ok';
    levelLabel = gapped.length || actionableBlockers.length ? '停发日·有缺口' : '停发日（仅独立任务）';
    reasons.unshift(`当日停发：${restDay.reasons.join('；')}。有动作的客户 ${activeToday.length} 家`
      + `${activeToday.length ? `（${activeToday.map((c) => c.enterprise).join('、')}）` : ''}`
      + `${gapped.length ? `，其中 ${gapped.length} 家有缺口` : ''}`);
    if (restNotes.length) reasons.push(`停发日属正常：${restNotes.length} 项当日无件（创作台账／每日体检／客户机上报）`);
  }

  // ── 远程机：只认两台机的采集件（旧 OpenChamber 实例快照 1211 起摘除，见数据源注释）──
  const remoteCollectedAt = remoteMachines.map((m) => m.collectedAt).filter(Boolean).sort().pop() || null;

  const sources = [
    { label: '交付底账', path: path.join('publish-pipeline', 'scripts', 'delivery_report.js'), stat: fileStat(path.join(root, 'publish-pipeline', 'scripts', 'delivery_report.js')) },
    { label: '创作台账', path: path.join('产物库', '文档', '_运营', '映射台账', month, `content-ledger-${compact}.jsonl`), stat: fileStat(ledgerFile) },
    { label: '每日体检', path: path.join('publish-pipeline', 'out', `daily-watch-${compact}.json`), stat: fileStat(watchFile) },
    { label: '发布明细', path: path.join('publish-pipeline', 'progress.json'), stat: fileStat(progressFile) },
    { label: '示例企业D机采集', path: path.join('publish-pipeline', 'out', `remote-status-${compact}-longding.json`), stat: fileStat(path.join(root, 'publish-pipeline', 'out', `remote-status-${compact}-longding.json`)) },
    { label: '示例企业A机采集', path: path.join('publish-pipeline', 'out', `remote-status-${compact}-yunyi.json`), stat: fileStat(path.join(root, 'publish-pipeline', 'out', `remote-status-${compact}-yunyi.json`)) }
  ];

  return {
    schema: 1,
    date,
    generatedAt: new Date().toISOString(),
    overall: { level, label: levelLabel, reasons },
    platformRules,
    kpi,
    core,
    integrity,
    restDay,
    restNotes,
    deliveryReport: report,
    customers,
    platforms,
    blockers,
    watch: {
      available: !!watch,
      status: watch ? watch.status : null,
      mode: watch ? watch.mode : null,
      checkedAt: watch ? watch.checkedAt : null,
      warns: watchWarns,
      reds: watchReds,
      notes: watchNotes,
      resolved: resolvedBlockers,
      skipped: declaredSkips
    },
    remote: {
      available: remoteMachines.some((m) => m.available),
      collectedAt: remoteCollectedAt,
      ageHours: remoteCollectedAt ? ageHours(remoteCollectedAt) : null,
      machines: remoteMachines,
      totals: remoteTotals,
      aiMissing: remoteTotals.aiMissing,
      planned: remoteTotals.hasPlanned ? remoteTotals.planned : null,
      pending: remoteTotals.hasPending ? remoteTotals.pending : null
    },
    creation: {
      available: !!ledger,
      file: path.join('产物库', '文档', '_运营', '映射台账', month, `content-ledger-${compact}.jsonl`),
      count: ledger ? creation.count : null,
      rawCount: ledger ? creation.rawCount : null,
      gateWarn: ledger ? creation.gateWarn : null,
      byCustomer: creation.rows
    },
    report: {
      totals,
      sourceErrors: report.sourceErrors || [],
      onboardingErrors: report.onboardingErrors || [],
      globalDocs: report.globalDocs || null
    },
    sources
  };
}

// ── HTML 渲染 ────────────────────────────────────────────────
function renderHtml(model) {
  const d = new Date(model.date + 'T00:00:00');
  const week = WEEK_CN[d.getDay()];
  const generated = new Date(model.generatedAt);
  const genText = `${generated.getFullYear()}-${pad(generated.getMonth() + 1)}-${pad(generated.getDate())} ${pad(generated.getHours())}:${pad(generated.getMinutes())}`;
  const k = model.kpi;
  const coreK = model.core;
  const planRate = coreK.planned ? pct(coreK.inPlan, coreK.planned) : null;
  const weixinDraft = (model.platforms.find((p) => p.name === 'weixin') || {}).draft || 0;
  const maxPlat = Math.max(1, ...model.platforms.map((p) => p.publish + p.draft));

  const kpiCard = (label, value, sub, tone) => `
    <div class="kpi ${tone || ''}">
      <div class="kpi-label">${esc(label)}</div>
      <div class="kpi-value">${esc(value)}</div>
      <div class="kpi-sub">${esc(sub)}</div>
    </div>`;

  const statusPill = (c) => `<span class="pill pill-${esc(c.status)}">${esc(c.statusLabel)}</span>`;

  const customerRows = model.customers.map((c, idx) => {
    // 统一口径（1211 修）：未跑 = 计划 − 完成 − 失败，已由 buildModel 归一写回 c.missing/c.failed；
    // 完成率只看计划内，计划外补发不计入完成率，也不冲抵缺口。
    const gapMissing = c.missing || 0;
    const gapFailed = c.failed || 0;
    const inPlanDone = c.planned == null ? null : (c.inPlan == null ? Math.max(0, c.planned - gapMissing - gapFailed) : c.inPlan);
    const extraDone = c.planned == null ? 0 : (c.extra == null ? Math.max(0, (c.done || 0) - inPlanDone) : c.extra);
    const barDone = c.planLane ? c.planLane.done : inPlanDone;
    const barPlanned = c.planLane ? c.planLane.planned : c.planned;
    const barPct = (num(barDone) != null && num(barPlanned)) ? pct(barDone, barPlanned) : 0;
    if (!c.lanes.length && c.planned != null) {
      const gap = gapMissing + gapFailed + (c.noLink || 0);
      c.status = gap > 0 ? 'partial' : 'complete';
      c.statusLabel = gap > 0 ? '待补' : '完成';
    }
    const platformTable = c.platforms.length ? `
      <table class="mini-table">
        <thead><tr><th>平台</th><th class="n">计划</th><th class="n">完成</th><th class="n">失败</th><th class="n">未跑</th><th>承接</th></tr></thead>
        <tbody>${c.platforms.map((p) => `<tr>
          <td>${esc(p.name)}</td><td class="n">${fmt(p.planned)}</td><td class="n">${fmt(p.done)}</td>
          <td class="n">${fmt(p.failed)}</td><td class="n">${fmt(p.missing)}</td><td>${esc(p.runBy || '—')}</td>
        </tr>`).join('')}</tbody>
      </table>` : `<p class="muted">${c.planLane ? `当日无 publish-pipeline 自媒体批次；计划/完成取自${esc(c.planLane.label)}线，见上方来源说明。` : '今日该客户无平台发布计划。'}</p>`;

    const itemRows = c.items.length ? `
      <table class="mini-table">
        <thead><tr><th>平台</th><th>条目</th><th>模式</th><th>状态</th><th>链接</th></tr></thead>
        <tbody>${c.items.map((it) => {
          const url = it.url || '';
          let link = '—';
          if (url) {
            const label = /cp\.kuaishou\.com/.test(url) ? '后台页' : /appmsg_edit/.test(url) ? '草稿编辑页' : '打开';
            link = `<a href="${esc(url)}" target="_blank" rel="noopener">${label}</a>`;
          }
          return `<tr>
            <td>${esc(it.platform)}</td><td class="mono">${esc(it.itemId || it.key)}</td>
            <td>${it.mode === 'draft' ? '草稿' : '直发'}</td>
            <td>${esc(it.status)}</td><td>${link}</td>
          </tr>`;
        }).join('')}</tbody>
      </table>` : '<p class="muted">progress.json 中无该客户当日明细。</p>';

    const extras = [];
    // 1211 守恒门留痕：汇总层字段打架时把重算依据显示出来，避免用户看到 37/38 以为是旧的错数。
    if (c.conservationNote) extras.push(c.conservationNote);
    if (c.geo && num(c.geo.planned)) extras.push(`GEO 回填 ${fmt(c.geo.backfilled)}/${fmt(c.geo.planned)}（${esc(c.geo.phase || '—')}）`);
    if (c.media && num(c.media.planned)) extras.push(`GEO 媒体 受理 ${fmt(c.media.accepted)}/${fmt(c.media.planned)}（不确定 ${fmt(c.media.uncertain)}、被拒 ${fmt(c.media.rejected)}）`);
    if (c.website && num(c.website.planned)) extras.push(`官网 ${fmt(c.website.published)}/${fmt(c.website.planned)}（失败 ${fmt(c.website.failed)}）`);
    if (c.shunqi && num(c.shunqi.planned)) extras.push(`顺企日班 ${fmt(c.shunqi.done)}/${fmt(c.shunqi.planned)}（剩 ${fmt(c.shunqi.remaining)}）`);

    const machineText = c.socialRunBy === 'mixed' ? '公司机＋客户机'
      : c.socialRunBy === 'client' ? '客户机'
        : c.socialRunBy === 'company' ? '公司机'
          : (c.socialRunBy || '—');
    const tags = [];
    if (!c.lanes.length) {
      if (c.geo && num(c.geo.planned)) tags.push(`GEO ${fmt(c.geo.backfilled)}/${fmt(c.geo.planned)}`);
      if (c.website && num(c.website.planned)) tags.push(`官网 ${fmt(c.website.published)}/${fmt(c.website.planned)}`);
      if (c.media && num(c.media.planned)) tags.push(`媒体 ${fmt(c.media.accepted)}/${fmt(c.media.planned)}`);
    }
    // 1214：客户机那条线（示例企业A机顺企网 210 条）以前只写在展开后的「多来源合并」里，
    // 收起时 01 区一行只看得到公司机的 12/17，看不出客户机当天发了多少。行内补一行标签；
    // 完成/计划列的口径**不动**（仍是公司机计划内），主指标与三方对账不受影响。
    // 只处理 kind=sum（两段不相交的工作）；kind=parallel（同一工作流两种测量）不补，免得看着像两笔活。
    if (c.merge && c.merge.kind === 'sum') {
      for (const [p, row] of Object.entries(c.merge.byPlatform || {})) {
        const doneN = num(row.done) || 0;
        const planN = num(row.planned);
        if (!doneN && !(planN > 0)) continue;
        tags.push(row.hasPlanned
          ? `${platCN(p)} ${fmt(doneN)}/${fmt(planN)}（${c.merge.machineLabels || '客户机'}）`
          : `${platCN(p)} ${fmt(doneN)}（${c.merge.machineLabels || '客户机'}）`);
      }
    }
    if (c.extraFailed) tags.push(`计划外失败 ${fmt(c.extraFailed)}`);

    const docs = [];
    if (c.docs && Array.isArray(c.docs.result)) for (const p of c.docs.result) docs.push(p);
    if (c.docs && Array.isArray(c.docs.links)) for (const p of c.docs.links) docs.push(p);
    if (c.docs && Array.isArray(c.docs.mediaMap)) for (const p of c.docs.mediaMap) docs.push(p);

    const anomalyList = c.anomalies.length ? `
      <ul class="anomalies">${c.anomalies.map((a) => `<li class="sev-${esc(a.severity || 'warn')}">
        <span class="anomaly-code">${esc(a.code || '')}</span>${esc(a.message || '')}
      </li>`).join('')}</ul>` : '<p class="muted">无异常。</p>';

    return `
    <details class="cust" ${idx === 0 ? '' : ''}>
      <summary class="cust-summary">
        <span class="cell cust-name"><b>${esc(c.enterprise)}</b><small class="exec-line">执行：${esc(c.executorLabel || '未识别')}${machineText !== '—' && !/客户机/.test(c.executorLabel || '') ? ' · ' + esc(machineText) : ''}${c.machine ? ' · ' + esc(c.machine) : ''}</small><small class="chan-line">通道：${esc(c.channelLabel || SOURCE_LABEL[c.source] || c.source)}<span class="src-badge src-${c.source}" title="实际读取：${esc((c.sourceFiles || []).join(' ｜ ') || '无文件命中')}">依据</span></small>${tags.length ? `<small class="cust-tags">${tags.map(esc).join(' · ')}</small>` : ''}</span>
        <span class="cell">${statusPill(c)}</span>
        <span class="cell n"><span class="cell-label">完成 / 计划（计划内）</span>${c.lanes.length && !c.planLane ? '<b class="no-caliber">无批次计划</b>' : `<b>${c.planLane ? `${fmt(c.planLane.done)}<span class="slash">/</span>${fmt(c.planLane.planned)}` : pair(inPlanDone, c.planned)}</b>`}${c.planLane ? `<small class="lane-tag">${esc(c.planLane.label)}${c.lanes.length > 1 ? ` +${c.lanes.length - 1} 路` : ''}</small>` : (extraDone ? `<small class="lane-tag extra">计划外补发 ${fmt(extraDone)}</small>` : '')}${barPlanned != null ? `<span class="progress" role="img" aria-label="计划完成率 ${barPct}%" title="计划完成率 ${barPct}%"><i style="width:${barPct}%"></i></span>` : ''}</span>
        <span class="cell n"><span class="cell-label">失败</span><b class="${c.failed ? 'bad-num' : ''}">${fmt(c.failed)}</b></span>
        <span class="cell n"><span class="cell-label">草稿</span><b>${fmt(c.draft)}</b></span>
        <span class="cell n"><span class="cell-label">缺链</span><b class="${c.noLink ? 'bad-num' : ''}">${fmt(c.noLink)}</b></span>
        <span class="cell cell-toggle"><span class="toggle-text">明细</span><span class="chev" aria-hidden="true"></span></span>
      </summary>
      <div class="cust-body">
        ${c.lanes.length ? `<table class="mini-table lane-table">
          <thead><tr><th>业务线</th><th class="n">计划</th><th>完成 / 状态</th><th>通道</th><th>依据</th></tr></thead>
          <tbody>${c.lanes.map((l) => `<tr>
            <td><b>${esc(l.label)}</b></td>
            <td class="n">${l.planned == null ? '无批次计划' : fmt(l.planned)}</td>
            <td>${esc(l.doneText)}${l.detail ? `<br><small>${esc(l.detail)}</small>` : ''}</td>
            <td><small>${esc(CHANNEL_LABEL[l.channel] || l.channel || '—')}</small></td>
            <td><small>${esc(l.source || '—')}</small></td>
          </tr>`).join('')}</tbody>
        </table>` : ''}
        <div class="cust-meta">
          <div class="meta-line"><span>计划</span><b>${c.lanes.length ? '分线见上表' : (c.planned == null ? '无批次计划' : fmt(c.planned))}</b></div>
          <div class="meta-line"><span>完成（计划内）</span><b>${c.lanes.length ? '分线见上表' : fmt(inPlanDone)}</b></div>
          ${!c.lanes.length && extraDone ? `<div class="meta-line"><span>计划外补发</span><b>${fmt(extraDone)}</b></div>` : ''}
          <div class="meta-line"><span>失败</span><b>${fmt(c.failed)}</b></div>
          ${c.extraFailed ? `<div class="meta-line"><span>计划外失败</span><b>${fmt(c.extraFailed)}</b></div>` : ''}
          <div class="meta-line"><span>未跑</span><b>${fmt(c.missing)}</b></div>
          <div class="meta-line"><span>草稿（按完成计）</span><b>${fmt(c.draft)}</b></div>
          <div class="meta-line"><span>缺公开链接</span><b>${fmt(c.noLink)}</b></div>
        </div>
        ${!c.lanes.length && c.planned != null ? `<p class="source-line"><b>计划口径：</b>计划内 ${fmt(inPlanDone)}/${fmt(c.planned)}；计划外补发 ${fmt(extraDone)}（不计入完成率，也不冲抵缺口）。${c.conservationNote ? `<br><span class="muted">${esc(c.conservationNote)}</span>` : ''}</p>` : ''}
        ${c.sourceNote ? `<p class="source-line"><b>来源：</b>${esc(c.sourceNote)}${c.lanes.length ? '；各业务线计划/完成分列见上表，单位不相加' : ''}</p>` : ''}
        <p class="source-line"><b>读取依据：</b>${(c.sourceFiles || []).length ? (c.sourceFiles || []).map((f) => `<span class="mono">${esc(f)}</span>`).join('、') : '<span class="muted">当日无文件命中</span>'}</p>
        ${c.merge ? `<p class="source-line merge-line"><b>多来源合并：</b>${esc(c.merge.text)}</p>` : ''}
        ${!c.lanes.length && extras.length ? `<p class="extra-line">${extras.map(esc).join('　·　')}</p>` : ''}
        <h4>平台明细</h4>
        ${platformTable}
        <h4>发布记录（progress.json · 当日）</h4>
        ${itemRows}
        <h4>提醒与异常</h4>
        ${anomalyList}
        ${docs.length ? `<h4>当日交付文档</h4><ul class="doc-list">${docs.map((p) => `<li class="mono">${esc(p)}</li>`).join('')}</ul>` : ''}
      </div>
    </details>`;
  }).join('');

  const platformBars = model.platforms.length ? model.platforms.map((p) => {
    const total = p.publish + p.draft;
    const w = pct(total, maxPlat);
    return `
      <div class="bar-row">
        <span class="bar-name">${esc(p.name)}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${w}%"></span></span>
        <span class="bar-num">${total}${p.draft ? `<small>（草稿 ${p.draft}）</small>` : ''}</span>
      </div>`;
  }).join('') : '<p class="muted">今日无平台发布记录。</p>';

  // 1211 看板 02：平台条数换成「发布通道」——统一账本的高度，六家全覆盖。
  const socialParts = [
    { label: '公司机', n: num(k.companyPublished), color: 'var(--accent)' },
    { label: '示例企业D', n: num(k.longdingPublished), color: 'var(--accent-2)' },
    { label: '示例企业A', n: num(k.yunyiPublished), color: '#7fa99d' }
  ];
  const socialKnown = socialParts.filter((x) => x.n != null);
  const socialTotal = socialKnown.reduce((s, x) => s + (x.n || 0), 0);
  const socialBar = socialTotal
    ? socialKnown.filter((x) => x.n > 0).map((x) => `<i style="width:${(x.n / socialTotal * 100).toFixed(1)}%;background:${x.color}"></i>`).join('')
    : '';
  const socialNote = socialParts.map((x) => `${x.label} ${x.n == null ? '未采集' : fmt(x.n)}`).join(' · ');
  const sitePill = k.websiteCount
    ? `<span class="pill ${k.websiteDone >= k.websiteCount ? 'pill-complete' : 'pill-partial'}">${fmt(k.websiteDone)}/${fmt(k.websiteCount)} 已上线</span>`
    : '<span class="pill">无批次</span>';
  const siteNote = k.websiteCount
    ? (k.websiteParts.join(' · ') || '当日无官网客户')
    : '当日无官网批次';
  const mediaPill = k.geoMediaOrders
    ? `<span class="pill ${k.geoMediaPublished >= k.geoMediaOrders ? 'pill-complete' : 'pill-partial'}">已发 ${fmt(k.geoMediaPublished)}</span>`
    : '<span class="pill">无批次</span>';
  const mediaNote = k.geoMediaOrders
    ? `发布中/待处理 ${fmt(Math.max(0, k.geoMediaOrders - (k.geoMediaPublished || 0)))}${k.geoMediaParts.length ? ' · ' + k.geoMediaParts.join(' · ') : ''}`
    : '当日无媒体批次';
  // 草稿箱按完成计（1211 口径）：它不是异常，只是群发这个人工动作还没做。
  // 所以「今日异常」只数失败与缺链；草稿另起一行写清「按完成计」并注明微信篇数。
  const excCount = (num(k.failed) || 0) + (num(k.noLink) || 0);
  const excText = `失败 ${fmt(k.failed)} · 缺链 ${fmt(k.noLink)}`;
  const draftText = `草稿 ${fmt(k.draft)}（按完成计，群发为人工动作${weixinDraft ? `；其中微信 ${fmt(weixinDraft)} 篇` : ''}）`;

  const clockLocal = (v) => {
    if (!v) return '—';
    const d = new Date(v);
    if (!isFinite(d.getTime())) return '—';
    return d.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit' });
  };
  const watchSnapshotText = clockLocal(model.watch.checkedAt);
  const blockerRows = model.blockers.length ? model.blockers.map((b) => `
    <tr>
      <td>${esc(b.client)}</td>
      <td><span class="mono">${esc(b.id)}</span><br><small>${esc(b.title)}</small></td>
      <td><span class="pill pill-sec-${esc(b.status)}">${esc(b.statusLabel)}</span></td>
      <td class="n">${b.evidence} / ${b.min || '—'}</td>
      <td>${b.note ? esc(b.note) : (b.evidence < b.min ? `缺 ${b.min - b.evidence} 项证据` : (b.status === 'skipped' ? '声明跳过' : '待人工确认'))}<br><small class="muted">快照 ${watchSnapshotText} 记录 ${b.snapshotEvidence}/${b.min || '—'}，已按实时数据复核</small></td>
    </tr>`).join('') : `<tr><td colspan="5" class="muted">无未解决卡点；快照中的 ${model.watch.resolved.length} 项已由实时数据复核解决。</td></tr>`;
  const resolvedRows = (model.watch.resolved || []).map((b) => `
    <tr>
      <td>${esc(b.client)}</td>
      <td><span class="mono">${esc(b.id)}</span><br><small>${esc(b.title)}</small></td>
      <td><span class="pill pill-complete">实时已解决</span></td>
      <td class="n">${esc(b.liveEvidence || '—')}</td>
      <td>${esc(b.liveNote || '')}<br><small class="muted">快照原记录 ${b.snapshotEvidence}/${b.min || '—'}</small></td>
    </tr>`).join('');

  const warnList = model.watch.warns.length ? `<ul class="warn-list">${model.watch.warns.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '<p class="muted">无额外提醒。</p>';

  const fmtClock = (v) => v ? String(v).replace('T', ' ').replace(/\+08:00$/, '') : '—';
  const collectedText = fmtClock(model.remote.collectedAt);

  // 远程卡片：进度条只表示「计划完成率」；机器之间的量级差异单独用「量级对比」条表示。
  const remoteMaxDone = Math.max(1, ...model.remote.machines.filter((m) => m.available).map((m) => num(m.totals.done) || 0));
  const planByEnt = new Map(
    model.customers.filter((c) => c.planned != null)
      .map((c) => [c.enterprise, { planned: c.planned, done: Math.max(0, Math.min(c.planned, c.done == null ? 0 : c.done)) }])
  );
  const remoteCards = model.remote.machines.map((m) => {
    if (!m.available) {
      return `
    <div class="remote-card missing">
      <div class="remote-card-head"><b>${esc(m.label)}</b><span class="mono">${esc(m.key)}</span></div>
      <p class="muted">未找到 remote-status-${ymd(model.date).replace(/-/g, '')}-${esc(m.key)}.json，本机未展示该机数据。</p>
    </div>`;
    }
    // 1211：计划数优先吃采集件自带的 planned（＝现取口径），采集件没带才回落公司侧底账。
    // 混用的后果实测过：底账是早班快照、采集件是现取，同一天会并列出现 35/38 与 36/38。
    let planPlanned = 0;
    let planDone = 0;
    const plannedNames = [];
    const unplanned = [];
    let feedPlannedN = 0;
    let ledgerPlannedN = 0;
    for (const cl of (m.clients || [])) {
      const fp = num(cl.planned);
      if (fp != null) {
        planPlanned += fp;
        planDone += Math.max(0, Math.min(fp, num(cl.done) || 0));
        plannedNames.push(cl.name);
        feedPlannedN++;
        continue;
      }
      const hit = planByEnt.get(cl.name);
      if (hit) { planPlanned += hit.planned; planDone += hit.done; plannedNames.push(cl.name); ledgerPlannedN++; }
      else unplanned.push(cl);
    }
    const planCaliber = feedPlannedN && ledgerPlannedN ? '计划口径＝采集件＋本机底账（该机采集件缺 planned）'
      : feedPlannedN ? '计划口径＝采集件 planned'
      : ledgerPlannedN ? '计划口径＝本机底账（采集件为旧格式，未带 planned）' : '';
    const unplannedDone = unplanned.reduce((n, c) => n + (num(c.done) || 0), 0);
    const planPct = planPlanned > 0 ? pct(planDone, planPlanned) : null;
    // 1211：远程卡也把「计划内失败」与「计划外失败」分开；旧采集件没有这两个字段时就地推导。
    const rFailedTotal = num(m.totals.failed) || 0;
    const rPlanFailed = num(m.totals.planFailed) != null
      ? num(m.totals.planFailed)
      : Math.min(rFailedTotal, Math.max(0, (num(m.planned) || 0) - (num(m.totals.done) || 0)));
    const rExtraFailed = num(m.totals.extraFailed) != null
      ? num(m.totals.extraFailed)
      : Math.max(0, rFailedTotal - rPlanFailed);
    const scalePct = pct(num(m.totals.done) || 0, remoteMaxDone);
    const planBlock = planPlanned > 0 ? `
      <div class="remote-metric">
        <span class="remote-metric-label">计划完成率</span>
        <span class="remote-metric-num">${fmt(planDone)}/${fmt(planPlanned)} · ${planPct}%</span>
      </div>
      <div class="remote-bar" role="img" aria-label="计划完成率 ${planPct}%"><i style="width:${planPct}%"></i></div>` : `
      <div class="remote-metric">
        <span class="remote-metric-label">计划完成率</span>
        <span class="remote-metric-num muted">该机客户无批次计划口径</span>
      </div>`;
    const scaleBlock = `
      <div class="remote-scale">
        <span class="remote-scale-label">量级对比<span class="asof">（本机发布条数，非完成度）</span></span>
        <span class="remote-scale-track"><i style="width:${scalePct}%"></i></span>
        <span class="remote-scale-num">${fmt(m.totals.done)} 条</span>
      </div>`;
    const caliberNote = unplanned.length && planPlanned > 0
      ? `<p class="muted">计划口径只含 ${esc(plannedNames.join('、'))}；${esc(unplanned.map((c) => c.name).join('、'))} 无批次计划，合计 ${fmt(unplannedDone)} 条计入量级、不计完成率。</p>`
      : '';
    return `
    <div class="remote-card">
      <div class="remote-card-head"><b>${esc(m.label)}</b><span class="mono">${esc(m.machine || m.key)}</span></div>
      <div class="remote-nums">
        <span><b>${fmt(m.totals.done)}</b>完成</span>
        <span><b>${fmt(rPlanFailed)}</b>失败${rExtraFailed ? `<small class="muted"> +计划外 ${fmt(rExtraFailed)}</small>` : ''}</span>
        <span><b>${fmt(m.totals.draft)}</b>草稿</span>
        <span><b>${fmt(m.totals.missingLinks)}</b>缺链</span>
      </div>
      ${planBlock}
      ${scaleBlock}
      ${caliberNote}
      <p class="muted">采集时间：${esc(fmtClock(m.collectedAt))} · 来源：remote-status-${ymd(model.date).replace(/-/g, '')}-${esc(m.key)}.json${m.available && m.verified === false ? ' · <b class="stale">未核实（view 镜像回落）</b>' : ''}${planCaliber ? ' · ' + esc(planCaliber) : ''}</p>
    </div>`;
  }).join('');

  const remoteRows = [];
  for (const m of model.remote.machines) {
    if (!m.available) continue;
    for (const c of (m.clients || [])) {
      const plats = Object.entries(c.platforms || {}).map(([k, v]) => `${k} ${v}`).join('、') || '—';
      const blockers = (c.blockers || []).filter((b) => !/aiDeclaration|未回报\s*AI|AI 创作声明/i.test(b));
      remoteRows.push(`<tr>
        <td>${esc(m.label)}</td><td><b>${esc(c.name || '—')}</b></td>
        <td class="n">${fmt(c.done)}</td><td class="n">${fmt(c.failed)}</td>
        <td class="n">${fmt(c.draft)}</td><td class="n">${fmt(c.missingLinks)}</td>
        <td>${esc(plats)}</td>
        <td><small>${esc(blockers.join('；') || '—')}</small></td>
      </tr>`);
    }
  }
  const remoteTable = remoteRows.length ? remoteRows.join('') : '<tr><td colspan="8" class="muted">未找到远程采集文件。</td></tr>';
  const creationRows = model.creation.available ? (model.creation.byCustomer.length ? model.creation.byCustomer.map((r) => `
    <tr><td>${esc(r.name)}</td><td class="n">${r.count ? fmt(r.count) : '—'}</td><td>${esc(r.otherText)}</td><td><small>${esc(r.sourceText)}</small></td><td class="n">${r.warn}</td><td>${esc(r.platforms.join('、') || '—')}</td></tr>`).join('') : '<tr><td colspan="6" class="muted">当日创作台账为空。</td></tr>')
    : `<tr><td colspan="6" class="muted">当日无创作台账（结构化创作台账自 2026-12-03 起）。</td></tr>`;
  const creationDedupeNote = model.creation.rawCount > model.creation.count
    ? `原始 ${fmt(model.creation.rawCount)} 行，按同篇去重后 ${fmt(model.creation.count)} 篇`
    : `${fmt(model.creation.count)} 篇`;

  const sourceRows = model.sources.map((s) => `
    <tr><td>${esc(s.label)}</td><td class="mono">${esc(s.path)}</td><td>${s.stat.exists ? '已读取' : '缺失'}</td></tr>`).join('');

  const srcErrors = model.report.sourceErrors || [];
  const sourceErrorNote = srcErrors.length
    ? `<div class="notice"><b>数据口径提示</b>本页按交付底账与当日明细汇总；数据源有 ${srcErrors.length} 条提示，可能影响个别客户计数，缺口已列入「卡点清单」。<details><summary>查看原始提示</summary><p>${srcErrors.map(esc).join('；')}</p></details></div>` : '';
  const reasonText = model.overall.reasons.length ? model.overall.reasons.join('；') : '各客户当日无阻塞或缺口。';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>每日创作与发布看板 · ${esc(model.date)}</title>
<style>
:root{
  --paper:#f5f3ef; --card:#ffffff; --ink:#1f2933; --ink-2:#4b5563; --ink-3:#7b8494;
  --line:#ddd8cf; --line-2:#ece8e1; --accent:#1d4e5f; --accent-2:#2f6b7d;
  --ok:#23694c; --ok-bg:#e8f2ec; --warn:#8a5a00; --warn-bg:#fbf1dc;
  --bad:#8e2f2f; --bad-bg:#f8e7e5; --mute:#6b7280; --mute-bg:#eef0f2;
}
*{box-sizing:border-box}
html,body{margin:0;padding:0}
body{
  background:var(--paper); color:var(--ink);
  font-family:"Microsoft YaHei","PingFang SC","Hiragino Sans GB","Source Han Sans SC",Arial,sans-serif;
  font-size:14px; line-height:1.6; -webkit-font-smoothing:antialiased;
}
.page{max-width:1120px;margin:0 auto;padding:36px 28px 48px}
.mono{font-family:"Cascadia Mono",Consolas,"Courier New",monospace;font-size:12px;word-break:break-all}
.masthead{border-bottom:2px solid var(--ink);padding-bottom:22px;margin-bottom:26px}
.mast-kicker{letter-spacing:.22em;font-size:11px;color:var(--ink-3);text-transform:uppercase}
.mast-top{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;margin-top:8px}
h1{font-family:"Songti SC","Noto Serif SC",Georgia,serif;font-weight:600;font-size:34px;line-height:1.2;margin:0}
.mast-date{margin:8px 0 0;color:var(--ink-2);font-size:15px}
.mast-note{margin:14px 0 0;color:var(--ink-3);font-size:12px}
.overall{display:inline-flex;align-items:center;gap:8px;padding:8px 16px;border-radius:999px;font-weight:600;font-size:14px;white-space:nowrap}
.overall-dot{width:8px;height:8px;border-radius:50%;display:inline-block}
.overall-ok{background:var(--ok-bg);color:var(--ok)}
.overall-ok .overall-dot{background:var(--ok)}
.overall-warn{background:var(--warn-bg);color:var(--warn)}
.overall-warn .overall-dot{background:var(--warn)}
.overall-bad{background:var(--bad-bg);color:var(--bad)}
.overall-bad .overall-dot{background:var(--bad)}
.summary-line{margin:16px 0 0;padding:12px 14px;background:#fff;border:1px solid var(--line);border-left:3px solid var(--accent);font-size:13px;color:var(--ink-2)}
.legend-line{margin:8px 0 0;color:var(--ink-3);font-size:12px;line-height:1.7}
.legend-line b{color:var(--ink-2)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin-bottom:30px}
.kpi{background:var(--card);border:1px solid var(--line);border-top:3px solid var(--accent);padding:14px 14px 12px}
.kpi-label{font-size:12px;color:var(--ink-3);letter-spacing:.04em}
.kpi-value{font-size:30px;font-weight:700;line-height:1.15;margin-top:4px;font-variant-numeric:tabular-nums}
.kpi-sub{font-size:11px;color:var(--ink-3);margin-top:2px}
.kpi.warn{border-top-color:var(--warn)} .kpi.warn .kpi-value{color:var(--warn)}
.kpi.bad{border-top-color:var(--bad)} .kpi.bad .kpi-value{color:var(--bad)}
.kpi.ok{border-top-color:var(--ok)} .kpi.ok .kpi-value{color:var(--ok)}
.block{background:var(--card);border:1px solid var(--line);padding:24px 24px 22px;margin-bottom:26px}
.block-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px 16px;border-bottom:1px solid var(--line-2);padding-bottom:12px;margin-bottom:16px}
.block-title{font-size:17px;font-weight:700;margin:0}
.block-title .no{color:var(--accent-2);font-family:Georgia,serif;font-size:13px;letter-spacing:.08em;margin-right:10px;vertical-align:2px}
.block-hint{font-size:12px;color:var(--ink-3);margin:0}
.btn{border:1px solid var(--line);background:#fff;color:var(--ink-2);padding:5px 12px;font-size:12px;cursor:pointer;font-family:inherit}
.btn:hover{border-color:var(--accent);color:var(--accent)}
.cust-table{width:100%}
.cust-head,.cust-summary{display:grid;grid-template-columns:minmax(180px,1.7fr) 92px 118px 72px 72px 72px 84px;gap:8px;align-items:center}
.cust-head{font-size:12px;color:var(--ink-3);padding:8px 10px;border-bottom:1px solid var(--line)}
.cust-head .n{text-align:right}
details.cust{border-bottom:1px solid var(--line-2)}
details.cust:last-child{border-bottom:none}
.cust-summary{list-style:none;cursor:pointer;padding:13px 10px;transition:background .15s}
.cust-summary::-webkit-details-marker{display:none}
.cust-summary:hover{background:#faf9f6}
.cust-name b{font-size:14px}
.cust-name small{display:block;color:var(--ink-3);font-size:11px;margin-top:1px}
.cust-name .exec-line{color:var(--ink-2);font-weight:500}
.cust-name .chan-line{color:var(--ink-3)}
.cust-name .cust-tags{color:var(--accent-2);font-size:10.5px;margin-top:2px;letter-spacing:.01em}
.src-badge{display:inline-block;margin-left:6px;padding:0 6px;border-radius:999px;font-size:10px;line-height:16px;border:1px solid var(--line);color:var(--ink-3);vertical-align:1px;white-space:nowrap}
.src-badge.src-openchamber{color:var(--accent);border-color:#bfd3da;background:#f2f7f8}
.src-badge.src-mixed{color:#8a5a12;border-color:#e3d3b4;background:#fbf6ea}
.lane-tag{display:block;font-size:10.5px;color:var(--accent-2);margin-top:1px}
.lane-tag.extra{color:#8a6d1f}
.no-caliber{font-size:12px;color:var(--warn);font-weight:600}
.lane-table{margin:10px 0 4px;border:1px solid var(--line-2)}
.lane-table th{background:#faf8f4}
.lane-table td:last-child{max-width:330px}
.source-line{margin:8px 0 2px;font-size:12px;color:var(--accent);background:#f4f8f9;border-left:2px solid var(--accent-2);padding:7px 10px}
.cell.n{text-align:right;font-variant-numeric:tabular-nums}
.cell .slash{color:var(--ink-3);margin:0 2px}
.cell-label{display:none}
.bad-num{color:var(--bad)}
.cell-toggle{text-align:right;color:var(--accent-2);font-size:12px;white-space:nowrap}
.chev{display:inline-block;width:7px;height:7px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(45deg);margin-left:6px;vertical-align:1px;transition:transform .2s}
details[open] .chev{transform:rotate(-135deg)}
.pill{display:inline-block;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap}
.pill-complete{background:var(--ok-bg);color:var(--ok)}
.pill-partial{background:var(--warn-bg);color:var(--warn)}
.pill-blocked{background:var(--bad-bg);color:var(--bad)}
.pill-not-started,.pill-skipped,.pill-remote{background:var(--mute-bg);color:var(--mute)}
.pill-sec-partial,.pill-sec-todo{background:var(--warn-bg);color:var(--warn)}
.pill-sec-blocked{background:var(--bad-bg);color:var(--bad)}
.pill-sec-skipped,.pill-sec-external,.pill-sec-not-started{background:var(--mute-bg);color:var(--mute)}
.cust-body{padding:6px 10px 22px;border-top:1px dashed var(--line-2);background:#fdfcfa}
.cust-meta{display:grid;grid-template-columns:repeat(6,1fr);gap:8px;margin:12px 0 6px}
.meta-line{border:1px solid var(--line-2);background:#fff;padding:8px 10px}
.meta-line span{display:block;font-size:11px;color:var(--ink-3)}
.meta-line b{font-size:18px;font-variant-numeric:tabular-nums}
.extra-line{margin:8px 0 4px;font-size:12px;color:var(--ink-2)}
.cust-body h4{font-size:12px;letter-spacing:.06em;color:var(--ink-3);margin:18px 0 7px;font-weight:700}
.mini-table{width:100%;border-collapse:collapse;font-size:12.5px}
.mini-table th{text-align:left;font-weight:600;color:var(--ink-3);border-bottom:1px solid var(--line);padding:6px 8px;white-space:nowrap}
.mini-table td{border-bottom:1px solid var(--line-2);padding:6px 8px;vertical-align:top}
.mini-table .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.mini-table a{color:var(--accent-2)}
.anomalies{margin:0;padding-left:18px;font-size:12.5px;color:var(--ink-2)}
.anomalies li{margin:5px 0}
.anomaly-code{display:inline-block;font-family:Consolas,monospace;font-size:11px;color:var(--ink-3);margin-right:6px}
.sev-bad{color:var(--bad)}
.doc-list{margin:0;padding-left:18px;color:var(--ink-2)}
.doc-list li{margin:3px 0}
.muted{color:var(--ink-3);font-size:12.5px;margin:6px 0}
.bars{display:flex;flex-direction:column;gap:9px}
.bar-row{display:grid;grid-template-columns:120px 1fr 120px;gap:12px;align-items:center;font-size:13px}
.bar-name{color:var(--ink-2)}
.bar-track{height:12px;background:#eeeae3;overflow:hidden}
.bar-fill{display:block;height:100%;background:linear-gradient(90deg,var(--accent),var(--accent-2))}
.bar-num{text-align:right;font-variant-numeric:tabular-nums}
.bar-num small{color:var(--ink-3);font-size:11px}
.table-wrap{overflow-x:auto}
.data-table{width:100%;border-collapse:collapse;font-size:13px;min-width:620px}
.data-table th{text-align:left;font-size:12px;color:var(--ink-3);font-weight:600;border-bottom:1px solid var(--line);padding:8px 10px;white-space:nowrap}
.data-table td{border-bottom:1px solid var(--line-2);padding:9px 10px;vertical-align:top}
.data-table .n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.data-table small{color:var(--ink-3)}
.warn-list{margin:0;padding-left:18px;font-size:13px;color:var(--ink-2)}
.warn-list li{margin:5px 0}
.remote-banner{display:flex;flex-wrap:wrap;gap:10px 22px;align-items:baseline;background:#fff;border:1px solid var(--line);padding:10px 14px;margin-bottom:14px;font-size:12.5px}
.remote-banner b{color:var(--accent)}
.remote-banner .stale{color:var(--warn);font-weight:600}
.remote-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin-bottom:16px}
.remote-card{border:1px solid var(--line);background:#fdfcfa;padding:12px 14px}
.remote-card.missing{background:#faf9f6;color:var(--ink-3)}
.remote-card-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;border-bottom:1px solid var(--line-2);padding-bottom:7px;margin-bottom:9px}
.remote-nums{display:flex;flex-wrap:wrap;gap:6px 16px;font-size:12px;color:var(--ink-3)}
.remote-nums b{font-size:18px;color:var(--ink);font-variant-numeric:tabular-nums;margin-right:3px}
.ai-alert{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline;background:var(--warn-bg);border:1px solid #eadfc4;border-left:3px solid var(--warn);padding:9px 12px;margin-bottom:14px;font-size:12.5px;color:#6d5320}
.ai-alert b{color:var(--warn)}
.unit-note{margin:-16px 0 26px;padding:10px 14px;background:#f4f8f9;border:1px solid #dbe7ea;border-left:3px solid var(--accent-2);font-size:12.5px;color:var(--ink-2);line-height:1.8}
.unit-note b{color:var(--accent)}
.notice{margin:0 0 18px;padding:10px 14px;background:#fdf8ec;border:1px solid #eadfc4;font-size:12.5px;color:#6d5320}
.notice b{margin-right:10px}
.notice details{margin-top:6px}
.notice summary{cursor:pointer;color:var(--ink-3);font-size:12px}
.notice p{margin:6px 0 0;color:var(--ink-3);font-size:12px;line-height:1.6}
.foot{border-top:1px solid var(--line);margin-top:34px;padding-top:18px;font-size:12px;color:var(--ink-3)}
.foot h5{font-size:12px;margin:0 0 8px;color:var(--ink-2);letter-spacing:.04em}
.foot .src-table{width:100%;border-collapse:collapse}
.foot .src-table td{border-bottom:1px solid var(--line-2);padding:5px 8px;vertical-align:top}
.foot .src-table td:first-child{white-space:nowrap;color:var(--ink-2)}
.foot p{margin:12px 0 0}
@media (max-width:900px){
  .kpis{grid-template-columns:repeat(3,1fr)}
  .cust-meta{grid-template-columns:repeat(3,1fr)}
}
@media (max-width:720px){
  .page{padding:22px 14px 34px}
  h1{font-size:26px}
  .mast-top{flex-direction:column;align-items:flex-start;gap:12px}
  .kpis{grid-template-columns:repeat(2,1fr)}
  .kpi-value{font-size:24px}
  .block{padding:16px 14px}
  .cust-head{display:none}
  .cust-summary{grid-template-columns:1fr 1fr;gap:6px 12px;padding:12px 4px}
  .cell.cust-name{grid-column:1 / -1;display:block}
  .cust-name b{white-space:nowrap}
  .cell{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;border-bottom:1px dotted var(--line-2);padding:3px 0;text-align:left}
  .cell .lane-tag{flex-basis:100%;text-align:right}
  .cell.n{text-align:left}
  .cell-label{display:inline;color:var(--ink-3);font-size:11px;font-weight:400}
  .cell-toggle{grid-column:1 / -1;justify-content:flex-end;border-bottom:none}
  .cust-meta{grid-template-columns:repeat(2,1fr)}
  .block-hint{display:none}
  .bar-row{grid-template-columns:88px 1fr 92px;gap:8px}
  .bar-name{font-size:12px}
}
@media print{
  body{background:#fff}
  .page{max-width:none;padding:0}
  .block{border-color:#ccc;break-inside:avoid}
  .btn{display:none}
  details.cust>.cust-body{display:block}
  a{color:inherit;text-decoration:none}
}
/* ── 1210 视觉重设计：克制配色、清晰层级、轻量图表 ── */
:root{
  --paper:#f5f5f2; --card:#fff; --ink:#15181d; --ink-2:#4c525b; --ink-3:#878d97;
  --line:#e4e3de; --line-2:#efeeea; --accent:#0e5f50; --accent-2:#2b7a6b;
  --ok:#176f5b; --ok-bg:#edf6f2; --warn:#8a5b16; --warn-bg:#f7f2e8;
  --bad:#9a3b35; --bad-bg:#f8eeed; --mute:#6f7680; --mute-bg:#f1f1ee;
}
body{background:var(--paper);font-family:"Segoe UI","Microsoft YaHei","PingFang SC","Hiragino Sans GB",system-ui,sans-serif;font-size:14.5px;line-height:1.65;color:var(--ink)}
.page{max-width:1080px;padding:46px 32px 56px}
h1{font-size:38px;font-weight:650;letter-spacing:-.025em;line-height:1.15}
.masthead{border-bottom:1px solid var(--line);padding-bottom:26px;margin-bottom:26px}
.mast-kicker{color:var(--accent);letter-spacing:.2em;font-size:10.5px;font-weight:600}
.mast-top{align-items:center}
.mast-date{font-size:13px;color:var(--ink-3);margin-top:10px;letter-spacing:.02em}
.mast-note{color:var(--ink-3);font-size:11.5px;margin-top:12px}
.overall{background:transparent!important;padding:0!important;border-radius:0;font-size:12px;letter-spacing:.04em;font-weight:600;gap:7px}
.overall .overall-dot{width:7px;height:7px}
.overall-ok{color:var(--ok)!important}
.overall-warn{color:var(--warn)!important}
.overall-bad{color:var(--bad)!important}
.summary-line{margin-top:18px;padding:0;background:none;border:0;font-size:16px;line-height:1.7;color:var(--ink-2);max-width:820px}
.summary-line b{color:var(--ink);font-weight:600}
.kpis{grid-template-columns:repeat(4,1fr);gap:14px;margin:4px 0 16px}
.kpi{background:var(--card);border:1px solid var(--line);border-top:0;border-radius:12px;padding:20px 20px 18px}
.kpi-label{font-size:11px;color:var(--ink-3);letter-spacing:.1em;text-transform:uppercase;font-weight:600}
.kpi-value{font-size:40px;font-weight:600;letter-spacing:-.03em;margin-top:6px;line-height:1}
.kpi-sub{font-size:11px;color:var(--ink-3);margin-top:7px;line-height:1.5}
.kpi.ok .kpi-value,.kpi.warn .kpi-value,.kpi.bad .kpi-value{color:var(--ink)}
.kpi.warn{border-color:#e6dccb}.kpi.warn .kpi-value{color:var(--warn)}
.kpi.bad{border-color:#ead9d7}.kpi.bad .kpi-value{color:var(--bad)}
.substats{display:flex;flex-wrap:wrap;gap:0 30px;margin:2px 0 26px;padding:14px 2px;border-top:1px solid var(--line-2);border-bottom:1px solid var(--line-2)}
.substats span{font-size:12px;color:var(--ink-3);white-space:nowrap}
.substats b{font-size:15px;color:var(--ink);font-weight:600;margin-right:5px;font-variant-numeric:tabular-nums}
.channel-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.channel-card{border:1px solid var(--line);border-radius:12px;padding:16px 16px 14px;background:#fff}
.channel-card.social{border-top:3px solid var(--accent)}
.channel-card.site{border-top:3px solid var(--accent-2)}
.channel-card.media{border-top:3px solid #b7791f}
.channel-k{font-size:11px;color:var(--ink-3);letter-spacing:.08em;text-transform:uppercase;font-weight:600}
.channel-v{font-size:36px;font-weight:600;letter-spacing:-.03em;line-height:1.1;margin-top:6px;font-variant-numeric:tabular-nums}
.channel-v span{font-size:12px;color:var(--ink-3);font-weight:400;margin-left:4px}
.channel-bar{height:8px;border-radius:999px;background:var(--line-2);overflow:hidden;display:flex;margin:12px 0 8px}
.channel-bar i{height:100%}
.channel-pill{margin:10px 0 6px}
.channel-note{font-size:11.5px;color:var(--ink-3);line-height:1.6}
.channel-exc{margin:14px 0 0;padding:10px 12px;border-left:2px solid var(--warn);background:#fdf8ee;font-size:12.5px;color:#6b4a12}
.channel-exc b{color:#5a3d0c}
.channel-exc.ok{border-left-color:var(--ok);background:var(--ok-bg);color:var(--ok)}
.channel-exc.ok b{color:var(--ok)}
.channel-draft{margin:6px 0 0;font-size:12px;color:var(--ink-3)}
.appendix-fold{margin:0 0 22px}
.fold{border-top:1px solid var(--line-2);margin:0 0 24px;padding:10px 0}
.fold summary{cursor:pointer;font-size:12px;color:var(--ink-3);letter-spacing:.03em}
.fold summary:hover{color:var(--accent)}
.fold[open] summary{margin-bottom:10px}
.fold .notice,.fold .unit-note{margin:8px 0;background:transparent;border:0;border-left:2px solid var(--line);padding:2px 0 2px 14px;color:var(--ink-3)}
.fold .notice b,.fold .unit-note b{color:var(--ink-2)}
.block{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px 28px 26px;margin-bottom:22px}
.block-head{padding-bottom:14px;margin-bottom:18px}
.block-title{font-size:18px;font-weight:650;letter-spacing:-.01em}
.block-title .no{color:var(--ink-3);font-family:inherit;font-size:11px;letter-spacing:.12em;margin-right:10px}
.block-hint{color:var(--ink-3);font-size:11.5px}
.btn{border-radius:7px;border-color:var(--line);color:var(--ink-2);padding:5px 11px}
.btn:hover{border-color:var(--accent);color:var(--accent)}
.cust-head{grid-template-columns:minmax(190px,1.7fr) 84px 150px 64px 64px 64px 70px;padding:9px 12px;font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3)}
.cust-summary{padding:16px 12px;gap:10px}
.cust-summary:hover{background:#fbfbf9}
.cust-name b{font-size:14.5px;font-weight:600}
.cust-name small{font-size:10.5px;color:var(--ink-3);margin-top:3px}
.cell.n b{font-weight:600;font-size:14px}
.progress{display:block;height:3px;background:#ecebe6;border-radius:99px;margin-top:7px;overflow:hidden}
.progress i{display:block;height:100%;background:var(--accent);border-radius:99px}
.lane-tag{font-size:10px;margin-top:4px;color:var(--ink-3)}
.lane-tag.extra{color:var(--warn)}
.pill{background:transparent!important;border:1px solid currentColor;padding:2px 8px;font-size:10.5px;font-weight:600;letter-spacing:.03em}
.pill-complete{color:var(--ok)!important}
.pill-partial,.pill-sec-partial,.pill-sec-todo{color:var(--warn)!important}
.pill-blocked,.pill-sec-blocked{color:var(--bad)!important}
.pill-not-started,.pill-skipped,.pill-remote,.pill-sec-skipped,.pill-sec-external,.pill-sec-not-started{color:var(--mute)!important}
.pill-sec-partial,.pill-sec-todo,.pill-sec-blocked,.pill-sec-skipped,.pill-sec-external,.pill-sec-not-started{border-color:currentColor;background:transparent!important}
.bars{gap:12px}
.bar-row{grid-template-columns:118px 1fr 116px;gap:14px;font-size:12.5px}
.bar-track{height:7px;border-radius:99px;background:#ecebe6}
.bar-fill{background:var(--accent);border-radius:99px}
.bar-num{font-size:12.5px;color:var(--ink-2)}
.bar-num small{color:var(--ink-3)}
.data-table th{font-size:10.5px;letter-spacing:.08em;text-transform:uppercase;padding:9px 11px}
.data-table td{padding:12px 11px}
.mini-table th{font-size:10.5px;letter-spacing:.06em;text-transform:uppercase}
.mini-table td{padding:8px}
.remote-card{border-radius:10px;background:#fbfbf9;padding:16px}
.remote-card-head{padding-bottom:9px;margin-bottom:11px}
.remote-nums b{font-size:22px;font-weight:600}
.remote-bar{height:5px;background:#ecebe6;border-radius:99px;margin:7px 0 14px;overflow:hidden}
.remote-bar i{display:block;height:100%;background:var(--accent);border-radius:99px}
.remote-metric{display:flex;justify-content:space-between;align-items:baseline;gap:10px;font-size:11.5px;color:var(--ink-2)}
.remote-metric-label{letter-spacing:.04em}
.remote-metric-num{font-variant-numeric:tabular-nums;color:var(--ink)}
.remote-scale{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:8px;margin-top:2px;font-size:11px;color:var(--ink-3)}
.remote-scale-label{white-space:nowrap}
.remote-scale-label .asof{color:var(--ink-3);font-size:10.5px}
.remote-scale-track{height:4px;background:#ecebe6;border-radius:99px;overflow:hidden}
.remote-scale-track i{display:block;height:100%;background:#c8c3b8;border-radius:99px}
.remote-scale-num{font-variant-numeric:tabular-nums;white-space:nowrap}
.integrity-alert{border:1px solid #e3c4c0;border-left:3px solid var(--bad);background:#fdf6f5;border-radius:10px;padding:14px 16px;margin:0 0 20px;color:#6f2f2a}
.integrity-alert b{font-size:14px}
.integrity-alert ul{margin:8px 0 6px;padding-left:18px;font-size:12.5px}
.integrity-alert p{margin:0;font-size:11.5px;color:#8a5b56}
.rest-note{border:1px solid #cfd8d4;border-left:3px solid var(--accent-2);background:#f6f9f8;border-radius:10px;padding:13px 16px;margin:0 0 20px;color:#3f5a54}
.rest-note b{font-size:14px}
.rest-note ul{margin:8px 0 6px;padding-left:18px;font-size:12.5px}
.rest-note p{margin:0;font-size:11.5px;color:var(--ink-3)}
.unit-note{margin:0;background:none;border:0;padding:0;font-size:12px;color:var(--ink-3);line-height:1.9}
.notice{background:transparent;border:0;border-left:2px solid var(--line);padding:2px 0 2px 14px;color:var(--ink-3)}
.foot{border-top:1px solid var(--line);margin-top:36px;padding-top:20px}
.foot .src-table td{border-bottom:1px solid var(--line-2);padding:7px 8px}
@media (max-width:900px){.kpis{grid-template-columns:repeat(2,1fr)}.cust-meta{grid-template-columns:repeat(3,1fr)}.channel-grid{grid-template-columns:1fr}}
@media (max-width:720px){
  .page{padding:26px 16px 36px}
  h1{font-size:29px}
  .kpi-value{font-size:32px}
  .kpi{padding:16px}
  .block{padding:20px 16px;border-radius:12px}
  .substats{gap:8px 20px}
  .cust-summary{grid-template-columns:1fr 1fr;gap:8px 14px;padding:14px 4px}
  .cust-name b{white-space:normal}
  .cell-label{margin-right:8px}
  .progress{max-width:150px;margin-left:auto}
  .bar-row{grid-template-columns:96px 1fr 90px}
  .remote-grid{grid-template-columns:1fr}
}
</style>
</head>
<body>
<div class="page">
  <header class="masthead">
    <div class="mast-kicker">Publish Center · Daily Report</div>
    <div class="mast-top">
      <div>
        <h1>每日创作与发布看板</h1>
        <p class="mast-date">${esc(model.date)} · 星期${week}</p>
      </div>
      <div class="overall overall-${esc(model.overall.level)}"><span class="overall-dot"></span>${esc(model.overall.label)}</div>
    </div>
    <p class="summary-line">${esc(reasonText)}</p>
    <p class="legend-line"><b>两个维度：</b>执行宿主＝谁在跑（OpenChamber 班次 / 客户机）；发布通道＝走哪条链路（publish-pipeline / 官网 CMS / GEO 媒体建单）。两者不是一回事；悬停「依据」看实际读取的文件。</p>
  </header>

  ${model.integrity.length ? `<div class="integrity-alert">
    <b>数据不完整（${model.integrity.length} 项）</b>
    <ul>${model.integrity.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <p>缺数项不填 0、不沿用上一次值；请先修复数据源再看指标。</p>
  </div>` : ''}

  ${(model.restDay && model.restDay.active) ? `<div class="rest-note">
    <b>当日停发（周末／跳过日）</b>
    <ul>${model.restDay.reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    ${(model.restNotes || []).length ? `<p>当日无件（属正常，不计数据故障）：${esc(model.restNotes.join('；'))}</p>` : ''}
    <p>当日只有独立任务与客户机上报；未排班的客户不计缺口，完成/计划列仍按各自计划口径。</p>
  </div>` : ''}

  <section class="kpis" aria-label="今日关键指标">
    ${kpiCard('计划完成率', planRate == null ? '—' : `${planRate}%`, planRate == null ? '当日无批次计划' : `计划内 ${fmt(coreK.inPlan)}/${fmt(coreK.planned)}`, planRate == null ? '' : planRate >= 95 ? 'ok' : 'warn')}
    ${kpiCard('失败', fmt(k.failed), k.extraFailed ? `计划内失败；计划外失败 ${fmt(k.extraFailed)}（不计入完成率）` : '全渠道计划内失败', k.failed ? 'bad' : '')}
    ${kpiCard('草稿（按完成计）', fmt(k.draft), `公司机 ${fmt(k.companyDraft)} · 远程 ${fmt(k.remoteDraft)}`, '')}
    ${kpiCard('缺公开链接', fmt(k.noLink), '社交平台缺链', k.noLink ? 'warn' : '')}
  </section>

  <div class="substats" aria-label="次级指标">
    <span><b>${fmt(k.published)}</b>平台发布（条）</span>
    <span><b>${fmt(k.created)}</b>结构化创作（篇）</span>
    <span><b>${fmt(k.geoMediaOrders)}</b>GEO 媒体（单）</span>
    <span><b>${fmt(k.websiteCount)}</b>官网（篇）</span>
    <span><b>${fmt(k.aiMissing)}</b>AI 声明缺失</span>
    <span><b>${fmt(k.customersComplete)}/${fmt(k.customersTotal)}</b>客户完成</span>
  </div>

  <details class="fold">
    <summary>数据口径、生成信息与原始提示</summary>
    <p class="mast-note">数据生成于 ${esc(genText)}（本地） · 只读聚合，不改任何业务数据 · 远程机数据以采集文件为准，不表示实时状态</p>
    <div class="unit-note">
      <b>口径分列（不同单位不相加）：</b>
      结构化创作 ${fmt(k.created)} 篇（content-ledger 按同篇去重；客户机/官网/媒体另计，见 04） ·
      平台发布 ${fmt(k.published)} 条（公司机 ${fmt(k.companyPublished)} / 示例企业D机 ${fmt(k.longdingPublished)} / 示例企业A机 ${fmt(k.yunyiPublished)}） ·
      GEO 媒体建单 ${fmt(k.geoMediaOrders)} 单（${esc(k.geoMediaParts.join(' + ') || '无')}） ·
      官网 ${fmt(k.websiteCount)} 篇（${esc(k.websiteParts.join(' + ') || '无')}）
    </div>
    ${sourceErrorNote}
  </details>

  <section class="block" aria-label="客户明细">
    <div class="block-head">
      <h2 class="block-title"><span class="no">01</span>客户完成情况</h2>
      <div style="display:flex;align-items:center;gap:10px">
        <p class="block-hint">点开一行看平台明细与链接；完成/计划只算计划内，计划外补发单列</p>
        <button class="btn" id="toggleAll" type="button">展开全部</button>
      </div>
    </div>
    <div class="cust-table">
      <div class="cust-head" aria-hidden="true">
        <span>客户</span><span>状态</span><span class="n">完成 / 计划（计划内）</span><span class="n">失败</span><span class="n">草稿</span><span class="n">缺链</span><span></span>
      </div>
      ${customerRows}
    </div>
  </section>

  <section class="block" aria-label="发布通道">
    <div class="block-head">
      <h2 class="block-title"><span class="no">02</span>发布通道</h2>
      <p class="block-hint">统一账本口径：社交按条、官网按篇、媒体按单；单位不同，不相加</p>
    </div>
    <div class="channel-grid">
      <div class="channel-card social">
        <div class="channel-k">社交平台</div>
        <div class="channel-v">${fmt(k.published)}<span>条</span></div>
        <div class="channel-bar" role="img" aria-label="社交发布构成">${socialBar}</div>
        <div class="channel-note">${esc(socialNote)}</div>
      </div>
      <div class="channel-card site">
        <div class="channel-k">官网</div>
        <div class="channel-v">${fmt(k.websiteCount)}<span>篇</span></div>
        <div class="channel-pill">${sitePill}</div>
        <div class="channel-note">${esc(siteNote)}</div>
      </div>
      <div class="channel-card media">
        <div class="channel-k">GEO 媒体</div>
        <div class="channel-v">${fmt(k.geoMediaOrders)}<span>单</span></div>
        <div class="channel-pill">${mediaPill}</div>
        <div class="channel-note">${esc(mediaNote)}</div>
      </div>
    </div>
    <p class="channel-exc ${excCount ? 'warn' : 'ok'}"><b>${excCount ? '今日异常' : '今日无异常'}：</b>${esc(excText)}</p>
    ${(num(k.draft) || 0) > 0 ? `<p class="channel-draft">${esc(draftText)}</p>` : ''}
  </section>

  <section class="block" aria-label="卡点清单">
    <div class="block-head">
      <h2 class="block-title"><span class="no">03</span>卡点清单</h2>
      <p class="block-hint">daily-watch 快照 ${watchSnapshotText}；已用 progress / delivery / 台账实时复核，冲突以实时为准</p>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>客户</th><th>节次</th><th>状态</th><th class="n">证据 / 下限</th><th>说明</th></tr></thead>
        <tbody>${blockerRows}</tbody>
      </table>
    </div>
    ${(model.watch.resolved || []).length ? `<details class="fold resolved-fold">
      <summary>已由实时数据复核解决 ${model.watch.resolved.length} 项（快照曾列为待补）</summary>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>客户</th><th>节次</th><th>状态</th><th class="n">实时证据</th><th>说明</th></tr></thead>
          <tbody>${resolvedRows}</tbody>
        </table>
      </div>
    </details>` : ''}
    ${(model.watch.skipped || []).length ? `<p class="muted">另有 ${model.watch.skipped.length} 项按计划声明跳过：${model.watch.skipped.map((b) => `${esc(b.client)} ${esc(b.id)}（${esc(b.note)}）`).join('；')}</p>` : ''}
    <h4 style="font-size:12px;letter-spacing:.06em;color:var(--ink-3);margin:18px 0 7px;font-weight:700">当日提醒</h4>
    ${warnList}
    ${model.watch.notes.length ? `<ul class="warn-list" style="margin-top:8px;color:var(--ink-3)">${model.watch.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
  </section>

  <section class="block" aria-label="今日创作">
    <div class="block-head">
      <h2 class="block-title"><span class="no">04</span>今日创作台账</h2>
      <p class="block-hint">六家全列；结构化台账 ${creationDedupeNote}；客户机按发布条目、官网按上线篇、GEO 媒体按建单数另列，单位不同不相加；门禁提醒＝warn 级（人工复核项，不拦发布）</p>
    </div>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>客户</th><th class="n">结构化台账（篇）</th><th>其他来源</th><th>来源说明</th><th class="n" title="warn 级门禁提醒：图文一致、图片清晰度等人工复核项；不拦发布，error 才会拦">门禁提醒</th><th>涉及平台</th></tr></thead>
        <tbody>
          ${creationRows}
          ${model.creation.available ? `<tr><td><b>结构化台账合计</b></td><td class="n"><b>${fmt(model.creation.count)}</b></td><td>其他来源按业务线单列，不合计</td><td><small>content-ledger ${creationDedupeNote}</small></td><td class="n">${fmt(model.creation.gateWarn)}</td><td>—</td></tr>` : ''}
        </tbody>
      </table>
    </div>
    ${model.creation.available ? '<p class="muted">说明：结构化台账由 md2batch 生成，只覆盖公司机自媒体/顺企批次；示例企业D机、示例企业A机的客户机批次与示例企业F官网、示例企业B GEO 媒体没有进这本账，按各自业务线数量单列。</p>' : '<p class="muted">说明：当日未找到创作台账文件，可能该日未跑结构化创作记录，或尚未生成。</p>'}
  </section>

  <section class="block" aria-label="远程机采集">
    <div class="block-head">
      <h2 class="block-title"><span class="no">05</span>远程机发布情况</h2>
      <p class="block-hint">数据来自示例企业D机 / 示例企业A机本地采集后回传；展示采集时间，不表示实时状态</p>
    </div>
    <div class="remote-banner">
      <span><b>采集时间：</b>${esc(collectedText)}</span>
      <span><b>来源：</b>示例企业D机 + 示例企业A机采集文件</span>
    </div>
    <div class="remote-grid">${remoteCards}</div>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>机器</th><th>客户 / 账号</th><th class="n">完成</th><th class="n">失败</th><th class="n">草稿</th><th class="n">缺链</th><th>平台分布</th><th>卡点</th></tr></thead>
        <tbody>${remoteTable}</tbody>
      </table>
    </div>
  </section>

  <details class="fold appendix-fold">
    <summary>附录：平台原始分布（公司机 progress.json 当日条目）</summary>
    <div class="bars">${platformBars}</div>
    <p class="muted">只统计公司机 progress.json 当日条目（${fmt(model.kpi.companyPublished)} 条）；示例企业D机 ${fmt(model.kpi.longdingPublished)} 条、示例企业A机 ${fmt(model.kpi.yunyiPublished)} 条来自远程采集文件，见区块 05，不与本表重复相加。</p>
  </details>

  <footer class="foot">
    <h5>数据来源与生成信息</h5>
    <table class="src-table">
      <tbody>${sourceRows}</tbody>
    </table>
    <p>生成脚本：publish-pipeline/scripts/day_dashboard.js · 生成时间：${esc(genText)}（本地） · 文件：产物库/文档/_运营/看板/每日看板-${ymd(model.date)}.html</p>
    <p>口径说明：发布完成数为公司机 + 示例企业D机 + 示例企业A机当日记录合计，含草稿箱条目；草稿箱条目按完成计，群发为人工动作；“缺公开链接”指已发布但该平台无单篇对外链接。远程机数据来自两台机器的采集文件，不代表当前实时状态。</p>
  </footer>
</div>
<script>
(function(){
  var btn = document.getElementById('toggleAll');
  if(!btn) return;
  var rows = Array.prototype.slice.call(document.querySelectorAll('details.cust'));
  btn.addEventListener('click', function(){
    var anyClosed = rows.some(function(d){ return !d.open; });
    rows.forEach(function(d){ d.open = anyClosed; });
    btn.textContent = anyClosed ? '收起全部' : '展开全部';
  });
})();
</script>
</body>
</html>`;
}

function sumDeliverySocial(report) {
  const t = {
    planned: 0, done: 0, failed: 0, missing: 0, draft: 0, noLink: 0,
    inPlan: 0, extra: 0, gap: 0, noPlan: [], rawMissing: 0, missingFields: []
  };
  for (const c of (report.customers || [])) {
    const s = (c.summary || {}).social || {};
    const ent = c.enterprise || '?';
    const p = num(s.planned);
    const done = num(s.done) || 0;
    if (p == null) {
      t.noPlan.push(ent);
      t.done += done;
      t.failed += num(s.failed) || 0;
      t.missing += num(s.missing) || 0;
      t.draft += num(s.draft) || 0;
      t.noLink += num(s.noLink) || 0;
      continue;
    }
    for (const k of ['done', 'failed', 'missing', 'draft', 'noLink']) {
      if (num(s[k]) == null) t.missingFields.push(`${ent}.${k} 缺失`);
    }
    const byp = s.byPlatform || {};
    const platPlanned = Object.values(byp).reduce((n, x) => n + (num(x.planned) || 0), 0);
    let miss, fail;
    if (platPlanned > 0) {
      miss = Object.values(byp).reduce((n, x) => n + (num(x.missing) || 0), 0);
      fail = Object.values(byp).reduce((n, x) => n + (num(x.failed) || 0), 0);
    } else {
      fail = num(s.failed) || 0;
      // 1211：未跑 = 计划 − 完成 − 失败（同看板口径；只减完成会把失败重复计入）。
      miss = Math.max(0, p - done - fail);
    }
    const inPlan = Math.max(0, p - miss - fail);
    const extra = Math.max(0, done - inPlan);
    t.planned += p;
    t.done += done;
    t.failed += fail;
    t.missing += miss;
    t.draft += num(s.draft) || 0;
    t.noLink += num(s.noLink) || 0;
    t.inPlan += inPlan;
    t.extra += extra;
    t.gap += miss + fail + (num(s.noLink) || 0);
    t.rawMissing += num(s.missing) || 0;
  }
  return t;
}

function verifyReconciliation(root, date, model) {
  const d = sumDeliverySocial(model.deliveryReport);
  const py = path.join(root, 'runtime', 'python', 'python.exe');
  const digest = path.join(root, '工具脚本', 'daily_ledger_digest.py');
  let ledger = null;
  let ledgerErr = '';
  try {
    const out = execFileSync(py, [digest, '--date', date, '--json'], {
      cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      // 1211：计划任务里没有控制台 UTF-8 环境，Python 打印中文 JSON 会退回 GBK 并抛
      // UnicodeEncodeError（今天 17:05 的「ledger 缺字段」假警报就是它）。显式钉住 UTF-8。
      env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' })
    });
    ledger = JSON.parse(out).social_totals || null;
  } catch (e) {
    ledgerErr = e && e.message ? e.message : String(e);
  }
  const dash = model.core || {};
  const rows = [
    ['计划', 'planned'], ['计划内完成', 'inPlan'], ['计划外补发', 'extra'], ['完成总量', 'done'],
    ['失败', 'failed'], ['未跑', 'missing'], ['草稿', 'draft'], ['缺公开链接', 'noLink'], ['缺口', 'gap']
  ];
  const missing = [];
  const restActive = !!(model.restDay && model.restDay.active);
  for (const [label, key] of rows) {
    for (const [name, src] of [['delivery', d], ['ledger', ledger], ['dashboard', dash]]) {
      // 1214 停发日：创作台账当日本来就不生成（05:00 班次不排），ledger 取不到数不是数据故障。
      // 只免「ledger 这一列取不到」这一件事；delivery 与 dashboard 两列照旧要求齐。
      if (name === 'ledger' && !ledger && restActive) continue;
      if (!src || num(src[key]) == null) missing.push(`${label}：${name} 缺字段 ${key}`);
    }
  }
  const lines = [];
  const say = (s = '') => { lines.push(s); console.log(s); };
  say(`# 三方对账 · ${date}`);
  say('指标'.padEnd(12) + 'delivery'.padEnd(12) + 'ledger'.padEnd(12) + 'dashboard'.padEnd(12) + '结果');
  say('-'.repeat(62));
  let bad = 0;
  for (const [label, key] of rows) {
    const vals = [d, ledger, dash].map((s) => (s && num(s[key]) != null ? num(s[key]) : null));
    // 1214 停发日：ledger 当日没有 ⇒ 这一列不参与「不一致」判定（只比 delivery 与 dashboard 两列）。
    // 非停发日照旧三列全比，少一列就是不一致。
    const cmp = restActive && !ledger ? [vals[0], vals[2]] : vals;
    const same = cmp.every((v) => v != null && v === cmp[0]);
    if (!same) bad += 1;
    say(
      label.padEnd(12) +
      String(vals[0] == null ? '缺数' : vals[0]).padEnd(12) +
      String(vals[1] == null ? '缺数' : vals[1]).padEnd(12) +
      String(vals[2] == null ? '缺数' : vals[2]).padEnd(12) +
      (same ? '一致' : '不一致')
    );
  }
  if (d.noPlan.length) say(`\n口径说明：计划只统计有批次计划的客户；无计划口径：${d.noPlan.join('、')}`);
  if (d.rawMissing !== d.missing) say(`口径说明：delivery 原始 social.missing=${d.rawMissing}，按平台级归一为 ${d.missing}（客户机汇总 missing 可能含条目 ID 噪声）。`);
  if (missing.length) {
    say('\n缺数项：');
    for (const m of missing) say('- ' + m);
  }
  if (model.integrity && model.integrity.length) {
    say('\n数据完整性检查：');
    for (const m of model.integrity) say('- ' + m);
  }
  if (restActive) {
    say('\n停发日（周末／跳过日，当日无件不计数据故障）：');
    for (const m of (model.restDay.reasons || [])) say('- ' + m);
    for (const m of (model.restNotes || [])) say('- ' + m);
  }
  // 1211：远端快照 vs 本地台账 —— 改为「客户 × 平台」比较，只有同平台同口径才判差异。
  // 阈值只保留提示档：同平台 done 差 ≥1 且比例 >2%；不计入 PASS/FAIL（是否升硬失败等跑顺几天再议）。
  const recon = { diff: [], skip: [], status: [] };
  const localByName = new Map((model.customers || []).map((c) => [String(c.enterprise), c]));
  for (const m of ((model.remote && model.remote.machines) || [])) {
    if (!m.available) continue;
    for (const c of m.clients || []) {
      const remotePlats = Object.entries(c.platforms || {}).map(([p, n]) => [p, num(n) || 0]);
      const loc = localByName.get(String(c.name));
      if (!loc) {
        recon.skip.push(`${m.label}/${c.name}：本地无该客户行（远端 ${remotePlats.map(([p, n]) => `${platCN(p)} ${n}`).join('、') || '无平台量'}）`);
        continue;
      }
      const localPlats = new Map((loc.platforms || []).map((p) => [p.name, p]));
      // 本地有量、远端快照没有的平台：按客户聚合成一行，避免同一客户刷出七八条
      const localOnly = [...localPlats.values()].filter((p) => !remotePlats.some(([rp]) => rp === p.name) && (num(p.done) || 0) > 0);
      if (localOnly.length) {
        const sum = localOnly.reduce((a, p) => a + (num(p.done) || 0), 0);
        const detail = localOnly.map((p) => `${platCN(p.name)} ${num(p.done) || 0}`).join('、');
        const by = localOnly.every((p) => p.runBy === 'company') ? '公司机' : (localOnly[0].runBy || '本机');
        recon.skip.push(`${loc.enterprise}：${detail} 共 ${sum} 条由${by}承接，远端快照无这些平台（口径不同，不判差异）`);
      }
      const remoteOnly = [];
      for (const [p, rd] of remotePlats) {
        const lp = localPlats.get(p);
        if (!lp) { remoteOnly.push(`${platCN(p)} ${rd}`); continue; }
        const ld = num(lp.done) || 0;
        const lf = num(lp.failed) || 0;
        const lm = num(lp.missing) || 0;
        const diff = rd - ld;
        const ratio = ld > 0 ? Math.abs(diff) / ld : (diff ? 1 : 0);
        if (!(Math.abs(diff) >= 1 && ratio > 0.02)) continue;
        if (ld + lf + lm === rd) {
          // 同量不同判：本地把其中若干条记成失败/未跑，远端记成 done（blocked/draft 归类差）
          recon.status.push(`${loc.enterprise}/${platCN(p)}：远端 done ${rd}，本地 done ${ld} + 失败 ${lf}${lm ? ` + 未跑 ${lm}` : ''} = ${rd}（同量不同判）`);
        } else {
          recon.diff.push(`${m.label}/${loc.enterprise}/${platCN(p)}：远端完成 ${rd}，本地完成 ${ld}，差 ${diff > 0 ? '+' : ''}${diff}（${(ratio * 100).toFixed(1)}%）`);
        }
      }
      if (remoteOnly.length) {
        recon.skip.push(`${loc.enterprise}：远端独有 ${remoteOnly.join('、')}（无本机计划，不判差异）`);
      }
    }
  }
  say('\n平台级差异（客户 × 平台，差 ≥1 条且比例 >2%；仅提示，不计入 PASS/FAIL）：');
  if (recon.diff.length) for (const w of recon.diff) say('- ' + w);
  else say('- 无');
  say('\n口径不可比（已跳过，不判差异）：');
  if (recon.skip.length) for (const w of recon.skip) say('- ' + w);
  else say('- 无');
  say('\n状态归并差（同平台同总量、done/failed/blocked 归类不一致）：');
  if (recon.status.length) for (const w of recon.status) say('- ' + w);
  else say('- 无');
  const pass = bad === 0 && missing.length === 0 && (!model.integrity || model.integrity.length === 0);
  say(`\n结论：${pass ? 'PASS' : 'FAIL'}（不一致 ${bad} 项，缺数 ${missing.length} 项，完整性 ${model.integrity ? model.integrity.length : 0} 项；平台级差异 ${recon.diff.length} 项、口径不可比 ${recon.skip.length} 项、状态归并差 ${recon.status.length} 项，均仅提示）`);
  const reconFile = path.join(root, 'publish-pipeline', 'out', `reconcile-${ymd(date)}.txt`);
  try {
    fs.mkdirSync(path.dirname(reconFile), { recursive: true });
    fs.writeFileSync(reconFile, lines.join('\n') + '\n', 'utf8');
    console.log(`报告文件：${reconFile}`);
  } catch (e) {
    console.error(`报告写入失败：${e.message}`);
  }
  return pass ? 0 : 1;
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (e) { console.error('参数错：' + e.message); return 2; }
  if (opts.help) {
    console.log('用法：node day_dashboard.js [--date YYYY-MM-DD] [--out <html>] [--json] [--verify] [--root <根>]');
    return 0;
  }
  if (opts.date && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) { console.error('日期格式应为 YYYY-MM-DD'); return 2; }
  let model;
  try { model = buildModel(opts); }
  catch (e) { console.error('生成失败：' + (e && e.stack ? e.stack : e.message)); return 3; }

  if (opts.verify) return verifyReconciliation(opts.root, model.date, model);

  if (opts.json) {
    console.log(JSON.stringify({
      date: model.date,
      overall: model.overall,
      kpi: model.kpi,
      core: model.core,
      integrity: model.integrity,
      // 1214：停发日标记与「当日无件」留痕——08:40 早报据此走简版（只列当日真有动作的客户）
      restDay: model.restDay,
      restNotes: model.restNotes,
      platforms: model.platforms,
      customers: model.customers.map((c) => ({
        enterprise: c.enterprise,
        status: c.status,
        statusLabel: c.statusLabel,
        executor: c.executor,
        executorLabel: c.executorLabel,
        channels: c.channels,
        channelLabel: c.channelLabel,
        platforms: c.platforms || [],
        source: c.source,
        planned: c.planned,
        done: c.done,
        inPlan: c.inPlan == null ? null : c.inPlan,
        extra: c.extra == null ? null : c.extra,
        gap: c.gap == null ? null : c.gap,
        failed: c.failed,
        extraFailed: c.extraFailed,
        failedTotal: c.failedTotal,
        missing: c.missing,
        draft: c.draft,
        noLink: c.noLink,
        planLane: c.planLane || null,
        merge: c.merge || null,
        sourceLabel: SOURCE_LABEL[c.source] || c.source,
        sourceFiles: c.sourceFiles || [],
        lanes: (c.lanes || []).map((l) => ({ key: l.key, label: l.label, channel: l.channel, planned: l.planned, compactDone: l.compactDone, counts: l.counts || null, doneText: l.doneText, detail: l.detail }))
      })),
      blockers: model.blockers,
      watch: {
        checkedAt: model.watch.checkedAt,
        status: model.watch.status,
        warns: model.watch.warns,
        notes: model.watch.notes,
        resolved: model.watch.resolved,
        skipped: model.watch.skipped
      },
      remote: {
        collectedAt: model.remote.collectedAt,
        totals: model.remote.totals,
        planned: model.remote.planned,
        pending: model.remote.pending,
        machines: model.remote.machines.map((m) => ({ key: m.key, label: m.label, available: m.available, collectedAt: m.collectedAt, totals: m.totals, aiMissing: m.aiMissing, planned: m.planned, pending: m.pending, plannedFromFeed: m.plannedFromFeed, verified: m.verified, clients: (m.clients || []).map((c) => ({ name: c.name, planned: num(c.planned), done: num(c.done), failed: num(c.failed), pending: num(c.pending) })) }))
      },
      sources: model.sources.map((s) => ({ label: s.label, exists: s.stat.exists }))
    }, null, 2));
    return 0;
  }

  const html = renderHtml(model);
  const out = opts.out
    ? path.resolve(opts.out)
    : path.join(opts.root, '产物库', '文档', '_运营', '看板', `每日看板-${ymd(model.date)}.html`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = out + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, html, 'utf8');
  fs.renameSync(tmp, out);

  console.log(`DAILY-DASHBOARD ${model.date} | ${model.overall.label} | 结构化创作 ${fmt(model.kpi.created)} · 发布 ${fmt(model.kpi.published)}（公司机 ${fmt(model.kpi.companyPublished)} / 示例企业D机 ${fmt(model.kpi.longdingPublished)} / 示例企业A机 ${fmt(model.kpi.yunyiPublished)}）· 失败 ${fmt(model.kpi.failed)}${model.kpi.extraFailed ? `（计划外失败 ${fmt(model.kpi.extraFailed)}）` : ''} · 草稿 ${fmt(model.kpi.draft)} · 缺链 ${fmt(model.kpi.noLink)} · 缺 AI 声明 ${fmt(model.kpi.aiMissing)} | ${out}`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
// customerHadWorkToday / resolveRestDay 一并导出：08:40 早报（daily_dashboard_cron.js）与回归夹具
// 都要用同一个「当日有没有动作」「今天是不是停发日」的判据，不许在调用方再抄一份。
module.exports = { main, buildModel, renderHtml, buildCreationRows, customerHadWorkToday, resolveRestDay };
