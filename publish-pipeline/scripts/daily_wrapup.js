#!/usr/bin/env node
'use strict';
/**
 * daily_wrapup.js —— 每日收尾一条命令（1209 立）
 *
 * 为什么立：每天收尾都要现场写 `_links`／`_gen_result`／`_log`／`_clean_layout` 之类小脚本，
 *   每次重写、还要多轮工具调用；漏一步就出「链接表有、结果文档没有」的半份收尾。
 *   本命令把固定的四段按序做完，最后只回一行摘要。
 *
 * 四段（默认 dry-run，只有 --apply 才写产物）：
 *   [1] 出稿链接表   → 产物库/文档/_运营/映射台账/<YYYY-MM>/每日链接汇总-<YYYYMMDD>.md
 *   [2] 各企业结果文档 → 产物库/文档/<企业>/<YYYY-MM>/<企业>-每日发布结果-<YYYYMMDD>.md
 *   [3] 台账 mark    → daily_run_guard.js mark <date> --status complete|partial --customer all
 *   [4] 日志追加      → .workbuddy/memory/<YYYY-MM-DD>.md 追加「每日收尾」段
 *
 * 明确不做：不提交 git、不升版本号、不动 AGENTS.md。机器级遗留提交仍是 auto_wrapup.js 的事；
 *   本命令只产当日交付物，因此不会出现「收尾顺手把别人半成品提走」的问题。
 *
 * 复用（不复制第二份判据）：
 *   - 底账数据 = `delivery_report.js` 同源 `../lib/delivery-ledger.js`（计划/执行/核验/交付四段口径）
 *   - 链接形态 = `collect_links.py --date-seg yy<YYMMDD>`（公众号草稿、顺企单篇链接等推导都在那边）
 *   - 台账写入 = `daily_run_guard.js`（键＝日期+客户，带文件锁；本命令只调用，不重写）
 *
 * 缺数据时的口径：先算完全部产物再写；数据源读不到 / 链接收集失败 / 一家客户都解析不出
 *   → 打印 `WRAPUP-DATA-MISSING` 与缺什么，退出码 3，**一个产物都不写**（--apply 也不写）。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\daily_wrapup.js --date 20261209
 *   ... --date 20261209 --apply
 *   ... --date 20261209 --apply --verbose        # 逐段打印路径/计数（默认只回一行摘要）
 *   ... --date 20261209 --apply --force          # 覆盖已存在的结果文档（覆盖前备份）
 *   ... --date 20261209 --apply --force --ent 示例企业E  # 只覆盖这一家，其余文档不动
 *   ... --date 20261209 --root <夹具目录> --links-json <夹具链接行.json>   # 夹具/排查
 *
 * 退出码：0=正常（含 dry-run）；2=参数/日期错；3=数据缺口（未写任何产物）；4=写盘失败。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { WS_ROOT } = require('../lib/wsroot');
const ledger = require('../lib/delivery-ledger');
const guard = require('./daily_run_guard');

const has = (n) => process.argv.includes(n);
function arg(name, def) {
  const i = process.argv.indexOf(name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : def;
}

const ROOT = path.resolve(arg('--root', WS_ROOT));
const APPLY = has('--apply');
const FORCE = has('--force');
const LINKS_JSON = arg('--links-json', null);
// 只覆盖指定企业的结果文档（其余客户的文档不动）；链接表/台账/日志仍按全量处理。
const ENT = arg('--ent', null);
const RUNNER_LEDGER = path.join(ROOT, 'publish-pipeline', 'daily-run-log.json');

function pad(n) { return String(n).padStart(2, '0'); }
function localStamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function normalizeDate(raw) {
  const s = String(raw || '').trim();
  if (!s) {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  const t = s.replace(/[-/]/g, '');
  if (!/^\d{8}$/.test(t)) return null;
  const date = `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
  return guard.okDate(date) ? date : null;
}
const DATE = normalizeDate(arg('--date', ''));
if (!DATE) {
  console.error('参数错：--date 要 YYYYMMDD（如 20261209）或 YYYY-MM-DD');
  process.exit(2);
}
const YMD = DATE.replace(/-/g, '');
const YM = DATE.slice(0, 7);
const YYMMDD = YMD.slice(2);

function rel(p) { return path.relative(ROOT, p).split(path.sep).join('/'); }
function tableCell(v) { return String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim(); }
function fmtCell(v, planned) { return planned == null ? '—' : `${v}/${planned}`; }
function statusText(c) {
  return { complete: '✅ 完成', partial: '⚠ 待补', blocked: '⛔ 阻塞', skipped: '⏸ 跳过日', 'not-started': '— 无记录', remote: '🌐 远程实例' }[c.status] || c.status;
}
function sumPlanned(list, pick) {
  let planned = 0, done = 0, hasPlanned = false;
  for (const c of list) {
    const v = pick(c);
    if (!v || v.planned == null) continue;
    hasPlanned = true;
    planned += Number(v.planned) || 0;
    done += Number(v.done != null ? v.done : (v.accepted != null ? v.accepted : v.published != null ? v.published : v.backfilled)) || 0;
  }
  return { planned: hasPlanned ? planned : null, done };
}
function ratioText(r) { return r.planned == null ? '—' : `${r.done}/${r.planned}`; }

function failMissing(lines) {
  console.error('WRAPUP-DATA-MISSING ' + DATE);
  for (const l of lines) console.error('  ! ' + l);
  console.error('未写任何产物（--apply 也不写）。');
  process.exit(3);
}

// ---------- 数据源 ----------
function collectLedger() {
  try {
    return ledger.collect({ date: DATE, root: ROOT });
  } catch (e) {
    failMissing(['交付底账聚合失败：' + e.message]);
  }
}

function collectLinks() {
  if (LINKS_JSON) {
    const p = path.isAbsolute(LINKS_JSON) ? LINKS_JSON : path.join(ROOT, LINKS_JSON);
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!Array.isArray(j)) throw new Error('不是数组');
      return j;
    } catch (e) {
      failMissing(['--links-json 读不出：' + p + '（' + e.message + '）']);
    }
  }
  const script = path.join(ROOT, 'publish-pipeline', 'scripts', 'collect_links.py');
  if (!fs.existsSync(script)) failMissing(['找不到链接收集器：' + rel(script)]);
  const py = path.join(ROOT, 'runtime', 'python', 'python.exe');
  const bin = fs.existsSync(py) ? py : 'python';
  const r = spawnSync(bin, [script, '--date-seg', 'yy' + YYMMDD, '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
  });
  if (r.error) failMissing(['collect_links.py 起不来：' + r.error.message]);
  if (r.status !== 0) {
    failMissing(['collect_links.py 退出码 ' + r.status + '：' + String(r.stderr || '').trim().slice(0, 600)]);
  }
  let rows;
  try { rows = JSON.parse(String(r.stdout || '').trim()); }
  catch (e) { failMissing(['collect_links.py 输出不是 JSON：' + String(r.stdout || '').slice(0, 300)]); }
  if (!Array.isArray(rows)) failMissing(['collect_links.py 输出不是数组']);
  return rows;
}

// ---------- 产物内容 ----------
function buildLinkMarkdown(report, rows) {
  const L = [];
  L.push('# 每日链接汇总 · ' + DATE);
  L.push('');
  L.push('> 自动生成＝`publish-pipeline/scripts/daily_wrapup.js`（链接形态复用 `collect_links.py --date-seg yy' + YYMMDD + '`；裸 URL 便于复制）。');
  L.push('> 生成时刻：' + localStamp() + '（本地）。');
  L.push('');
  const byEnt = new Map();
  for (const r of rows) {
    const ent = r.ent || '未识别企业';
    if (!byEnt.has(ent)) byEnt.set(ent, []);
    byEnt.get(ent).push(r);
  }
  const order = report.customers.map((c) => c.enterprise);
  const ents = Array.from(byEnt.keys()).sort((a, b) => {
    const ia = order.indexOf(a), ib = order.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || String(a).localeCompare(String(b), 'zh');
  });
  for (const ent of ents) {
    const list = byEnt.get(ent);
    L.push(`## ${ent}（${list.length} 篇）`);
    L.push('');
    L.push('| # | 平台 | 标题 | 状态 | 链接 | 备注 |');
    L.push('|---|---|---|---|---|---|');
    list.forEach((r, i) => {
      L.push(`| ${i + 1} | ${tableCell(r.platform)} | ${tableCell(r.title)} | ${tableCell(r.status)} | ${tableCell(r.link || '—')} | ${tableCell(r.note || '')} |`);
    });
    L.push('');
  }
  const noLinks = report.customers.filter((c) => {
    const planned = c.summary.social.planned || 0;
    return planned > 0 && !byEnt.has(c.enterprise);
  });
  if (noLinks.length) {
    L.push('## 未配到逐篇链接的企业');
    L.push('');
    for (const c of noLinks) L.push(`- ${c.enterprise}：底账计数 ${c.summary.social.done}/${c.summary.social.planned} 篇，` +
      `但本机 progress.json 的 yy${YYMMDD} 段没有逐篇记录（客户机批次 / 链接随批次裁剪）；明细见该企业结果文档。`);
    L.push('');
  }

  const mediaRows = report.customers.filter((c) => c.summary.media.planned != null || c.summary.media.accepted);
  if (mediaRows.length) {
    L.push('## GEO 媒体单（当日）');
    L.push('');
    L.push('| 企业 | 受理 | 计划 | 不确定 | 被拒 | 媒体映射 |');
    L.push('|---|---|---|---|---|---|');
    for (const c of mediaRows) {
      const m = c.summary.media;
      const map = (c.summary.docs.mediaMap || []).map((x) => `\`${x}\``).join('、') || '—';
      L.push(`| ${tableCell(c.enterprise)} | ${m.accepted} | ${m.planned == null ? '—' : m.planned} | ${m.uncertain} | ${m.rejected} | ${tableCell(map)} |`);
    }
    L.push('');
    L.push('> 第三方媒体异步出稿，当天通常没有公开链接；taskId / 媒体名见各行「媒体映射」台账，出稿后按 taskId 回读，别把「已受理」写成有链接。');
    L.push('');
  }

  const siteRows = report.customers.filter((c) => c.summary.website.planned != null);
  if (siteRows.length) {
    L.push('## 官网（当日）');
    L.push('');
    for (const c of siteRows) {
      const w = c.summary.website;
      const reports = w.reports && w.reports.length ? `；报告 ${w.reports.map((x) => `\`${x}\``).join('、')}` : '';
      L.push(`- ${c.enterprise}：${fmtCell(w.published, w.planned)} 已发布${reports}`);
    }
    L.push('');
  }

  const notices = [];
  for (const c of report.customers) {
    for (const a of c.anomalies || []) {
      if (a.severity === 'warn' || a.severity === 'block' || a.severity === 'partial') {
        notices.push(`- ${c.enterprise}：${a.severity === 'block' ? '⛔' : a.severity === 'partial' ? '⚠' : 'ℹ'} \`${a.code}\` ${a.message}`);
      }
    }
  }
  if (notices.length) {
    L.push('## 当日缺口 / 提醒');
    L.push('');
    L.push(...notices);
    L.push('');
  }
  L.push('<!-- generated-by: daily_wrapup.js date=' + YMD + ' -->');
  L.push('');
  return L.join('\n');
}

function buildResultMarkdown(c, rows, date) {
  const s = c.summary;
  const L = [];
  L.push(`# ${c.enterprise} · 每日发布结果 ${date}`);
  L.push('');
  L.push('> 自动生成＝`publish-pipeline/scripts/daily_wrapup.js`（数据源＝`delivery_report.js` 同源底账 `lib/delivery-ledger.js`，只读聚合）。');
  L.push('> 生成时刻：' + localStamp() + '（本地）。已存在的结果文档默认不覆盖；人工补充写在文末「人工备注」段。');
  L.push('');
  L.push('## 总览');
  L.push('');
  L.push('| 项 | 值 |');
  L.push('|---|---|');
  L.push(`| 状态 | ${statusText(c)}（阻塞 ${c.blocking} · 缺口 ${c.partials} · 提醒 ${c.warnings}） |`);
  if (s.social.planned != null) {
    const unrun = Math.max(0, (Number(s.social.planned) || 0) - (Number(s.social.done) || 0) - (Number(s.social.failed) || 0));
    L.push(`| 平台发布 | ${s.social.done}/${s.social.planned}（失败 ${s.social.failed}、未跑 ${unrun}、草稿 ${s.social.draft}（按完成计，待群发）、缺链 ${s.social.noLink}） |`);
  } else {
    L.push('| 平台发布 | —（当日无自媒体批次） |');
  }
  if (s.client && s.client.batches && s.client.batches.length) {
    L.push(`| 客户机批次 | ${s.client.batches.map((b) => `${b.batch} ${b.done}/${b.planned}${b.hasResult ? '' : '（无收尾行）'}`).join('；')} |`);
  }
  if (s.geo.planned != null) L.push(`| GEO 后台回填 | ${s.geo.backfilled}/${s.geo.planned}（phase=${s.geo.phase || '—'}） |`);
  if (s.website.planned != null) L.push(`| 官网 | ${s.website.published}/${s.website.planned} |`);
  if (s.media.planned != null || s.media.accepted) L.push(`| GEO 媒体 | 受理 ${s.media.accepted}${s.media.planned != null ? '/' + s.media.planned : ''}（不确定 ${s.media.uncertain}、被拒 ${s.media.rejected}） |`);
  const docBits = [s.docs.result.length ? '结果 ' + s.docs.result.map((x) => `\`${x}\``).join('、') : '结果 —'];
  docBits.push(s.docs.links.length ? '链接 ' + s.docs.links.map((x) => `\`${x}\``).join('、') : (s.docs.linksInline ? `链接 内联于 \`${s.docs.linksInline}\`` : '链接 —'));
  docBits.push(s.docs.mediaMap.length ? '媒体映射 ' + s.docs.mediaMap.map((x) => `\`${x}\``).join('、') : '媒体映射 —');
  L.push(`| 交付物 | ${docBits.join('；')} |`);
  L.push('');

  const platforms = s.social.byPlatform || {};
  const platKeys = Object.keys(platforms);
  if (platKeys.length) {
    L.push('## 平台发布');
    L.push('');
    L.push('| 平台 | 计划 | 完成 | 失败 | 未跑 | 承接 |');
    L.push('|---|---|---|---|---|---|');
    for (const p of platKeys) {
      const v = platforms[p];
      const planned = (v.planned == null || (v.planned === 0 && v.done > 0)) ? '—' : v.planned;
      L.push(`| ${tableCell(p)} | ${planned} | ${v.done} | ${v.failed} | ${v.missing} | ${v.runBy || '—'} |`);
    }
    L.push('');
  }

  const myRows = rows.filter((r) => r.ent === c.enterprise);
  if (myRows.length) {
    L.push('## 逐篇链接');
    L.push('');
    L.push('| # | 平台 | 标题 | 状态 | 链接 | 备注 |');
    L.push('|---|---|---|---|---|---|');
    myRows.forEach((r, i) => {
      L.push(`| ${i + 1} | ${tableCell(r.platform)} | ${tableCell(r.title)} | ${tableCell(r.status)} | ${tableCell(r.link || '—')} | ${tableCell(r.note || '')} |`);
    });
    L.push('');
  } else if (s.social.planned) {
    L.push('## 逐篇链接');
    L.push('');
    L.push('> progress.json 当日没有可配的逐篇记录（客户机批次或链接随批次裁剪）；以上计数来自交付底账。');
    L.push('');
  }

  if (c.items.missing.length || c.items.failed.length) {
    L.push('## 缺口');
    L.push('');
    if (c.items.missing.length) L.push(`- 未跑 ${c.items.missing.length} 篇：${c.items.missing.slice(0, 20).map((m) => `\`${m.key}\``).join('、')}${c.items.missing.length > 20 ? ' …' : ''}`);
    if (c.items.failed.length) L.push(`- 失败/待处理 ${c.items.failed.length} 条：${c.items.failed.slice(0, 20).map((f) => `\`${f.key}\`=${f.status}`).join('、')}${c.items.failed.length > 20 ? ' …' : ''}`);
    L.push('');
  }

  L.push('## 异常 / 提醒');
  L.push('');
  if (!c.anomalies.length) {
    L.push('无。');
  } else {
    for (const a of c.anomalies) {
      const icon = a.severity === 'block' ? '⛔ 阻塞' : a.severity === 'partial' ? '⚠ 缺口' : a.severity === 'skipped' ? '⏸ 停摆' : a.severity === 'info' ? 'ℹ 信息' : 'ℹ 提醒';
      L.push(`- ${icon} \`${a.code}\` ${a.message}`);
    }
  }
  L.push('');
  L.push('## 人工备注');
  L.push('');
  L.push('<!-- 以下留给人工补充；本文件缺失时由 daily_wrapup.js 新建，已存在时不覆盖（--force 才覆盖并先备份）。 -->');
  L.push('');
  L.push('<!-- generated-by: daily_wrapup.js date=' + YMD + ' -->');
  L.push('');
  return L.join('\n');
}

// ---------- 写盘 ----------
function stampForFile() {
  const d = new Date();
  return `${YMD}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
function backupExisting(file) {
  if (!fs.existsSync(file)) return null;
  const dir = path.join(ROOT, '临时文件', 'wrapup-backup', YMD);
  fs.mkdirSync(dir, { recursive: true });
  let dst = path.join(dir, path.basename(file));
  if (fs.existsSync(dst)) dst = dst + '.' + stampForFile();
  fs.copyFileSync(file, dst);
  return dst;
}
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}
function readRuns() {
  try {
    const j = JSON.parse(fs.readFileSync(RUNNER_LEDGER, 'utf8'));
    return Array.isArray(j.runs) ? j.runs : [];
  } catch (_) { return []; }
}
function listFiles(dir) {
  try { return fs.readdirSync(dir); } catch (_) { return []; }
}
// 当日「执行痕迹」判据：底账里的 planned/accepted 可能来自月度媒体台账（月表无当日段时
// dateSection 会返回全文），不能单凭它判断当天跑过。至少要有一种带日期的痕迹才算。
function hasDayTrace(report, rows) {
  if (rows.length) return true;
  if (report.customers.some((c) => (c.summary.geo.backfilled || 0) > 0
    || (c.summary.website.published || 0) > 0
    || (c.summary.docs.result || []).some((p) => String(p).includes(YMD)))) return true;
  for (const name of listFiles(path.join(ROOT, 'publish-pipeline', 'input'))) {
    if (!name.endsWith('.json') || /test|dryrun/i.test(name)) continue;
    if (name.includes(YMD) || name.includes(YYMMDD)) return true;
  }
  for (const name of listFiles(path.join(ROOT, 'publish-pipeline', 'auth-state', 'safety', 'geo', 'orders'))) {
    if (!name.endsWith('.json')) continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'publish-pipeline', 'auth-state', 'safety', 'geo', 'orders', name), 'utf8'));
      if (j && j.date === DATE) return true;
    } catch (_) { /* 坏订单文件由底账报 */ }
  }
  if (readRuns().some((r) => r.date === DATE)) return true;
  const mem = path.join(ROOT, '.workbuddy', 'memory', `${DATE}.md`);
  try { if (fs.existsSync(mem) && fs.statSync(mem).size > 0) return true; } catch (_) { /* ignore */ }
  return false;
}
function markAll(status, note) {
  const orig = console.log;
  const buf = [];
  console.log = (...a) => buf.push(a.join(' '));
  try {
    guard.cmdMark(RUNNER_LEDGER, DATE, status, guard.ALL, note);
  } finally {
    console.log = orig;
  }
  return buf;
}

// ---------- 主流程：先算全部，再写 ----------
function main() {
  const report = collectLedger();
  const srcErrors = [].concat(report.sourceErrors || [], report.onboardingErrors || []);
  if (srcErrors.length) failMissing(['交付底账数据源读不到/不一致：', ...srcErrors.slice(0, 10)]);
  if (!report.customers.length) failMissing(['一家企业都没解析出来（接入清单/批次都读不到时不能产出半份收尾）']);

  const rows = collectLinks();
  if (!hasDayTrace(report, rows)) {
    failMissing(['progress.json 没有 yy' + YYMMDD + ' 段的记录，底账里也没有当日批次/订单/结果文档/日志痕迹；先确认当天任务是否跑过']);
  }

  // [1] 链接表
  const linkPath = path.join(ROOT, '产物库', '文档', '_运营', '映射台账', YM, `每日链接汇总-${YMD}.md`);
  const linkText = buildLinkMarkdown(report, rows);
  const linkEnts = new Set(rows.map((r) => r.ent)).size;

  // [2] 结果文档：只补缺失，不覆盖已有；--force 才覆盖（先备份）
  const docPlans = [];
  for (const c of report.customers) {
    if (ENT && c.enterprise !== ENT) continue;
    const target = path.join(ROOT, '产物库', '文档', c.enterprise, YM, `${c.enterprise}-每日发布结果-${YMD}.md`);
    const hasExisting = (c.summary.docs.result || []).length > 0 || fs.existsSync(target);
    let action;
    if (c.status === 'not-started' || c.status === 'skipped') action = 'no-data';
    else if (hasExisting && !FORCE) action = 'exists';
    else action = hasExisting ? 'overwrite' : 'new';
    docPlans.push({ ent: c.enterprise, target, action, text: action === 'exists' || action === 'no-data' ? null : buildResultMarkdown(c, rows, DATE) });
  }
  if (ENT && !docPlans.length) {
    console.error('参数错：--ent 指定的企业不在当日底账里：' + ENT);
    process.exit(2);
  }
  const docNew = docPlans.filter((d) => d.action === 'new').length;
  const docOver = docPlans.filter((d) => d.action === 'overwrite').length;
  const docExists = docPlans.filter((d) => d.action === 'exists').length;
  const docNoData = docPlans.filter((d) => d.action === 'no-data').length;

  // [3] 台账 mark（整份一条 all；已有记录不覆盖，保留人工 note）
  const included = report.customers.filter((c) => c.status !== 'skipped');
  const complete = included.length > 0 && included.every((c) => c.status === 'complete'
    && (c.items.missing || []).length === 0 && (c.summary.social.failed || 0) === 0);
  const markStatus = complete ? 'complete' : 'partial';
  const social = sumPlanned(report.customers, (c) => c.summary.social);
  const geo = sumPlanned(report.customers, (c) => c.summary.geo);
  const site = sumPlanned(report.customers, (c) => c.summary.website);
  const media = sumPlanned(report.customers, (c) => {
    const m = c.summary.media;
    if (!m || m.planned == null) return m;
    return { planned: m.planned, done: Math.min(Number(m.accepted) || 0, Number(m.planned) || 0) };
  });
  const gapCustomers = report.customers.filter((c) => ['blocked', 'partial', 'not-started'].includes(c.status));
  const missingItems = report.customers.reduce((n, c) => n + (c.items.missing || []).length, 0);
  const gapCount = gapCustomers.length;
  const markNote = `daily_wrapup ${DATE}：平台发布 ${ratioText(social)}；GEO回填 ${ratioText(geo)}；官网 ${ratioText(site)}；媒体受理 ${ratioText(media)}；企业缺口 ${gapCount}；缺篇 ${missingItems}；提醒 ${report.totals.warnings}`;
  const runs = readRuns();
  const already = runs.some((r) => r.date === DATE && r.customer === guard.ALL);

  // [4] 日志
  const memPath = path.join(ROOT, '.workbuddy', 'memory', `${DATE}.md`);
  let memText = '';
  try { memText = fs.readFileSync(memPath, 'utf8'); } catch (_) { memText = ''; }
  const marker = `## 每日收尾（daily_wrapup ${DATE}`;
  const logExists = memText.includes(marker);

  const finalLine = `WRAPUP ${DATE} · 平台发布 ${ratioText(social)} · GEO回填 ${ratioText(geo)} · 官网 ${ratioText(site)} · 媒体受理 ${ratioText(media)} · 家 ${report.customers.length}（完成 ${report.totals.complete} / 缺口 ${gapCount}）· 缺口 ${gapCount}${gapCustomers.length ? '（' + gapCustomers.map((c) => `${c.enterprise}=${c.status}`).join('、') + '）' : ''}${missingItems ? ' · 缺篇 ' + missingItems : ''} · 提醒 ${report.totals.warnings} · ${APPLY ? 'applied' : 'dry-run'}`;

  // 输出：默认只回一行摘要；--verbose 才逐段打印路径/计数（排障用）
  if (has('--verbose')) {
    const tag = APPLY ? '' : '（dry-run 未写）';
    console.log(`[1/4] 链接表 ${rows.length} 行 / ${linkEnts} 家 → ${rel(linkPath)}${tag}`);
    console.log(`[2/4] 结果文档 新建 ${docNew} / 覆盖 ${docOver} / 已存在跳过 ${docExists} / 无数据 ${docNoData}${tag}`);
    console.log(`[3/4] 台账 mark all=${markStatus}${already ? '（已存在，跳过）' : ''}${tag}`);
    console.log(`[4/4] 日志 ${logExists ? '已有当日收尾段，跳过' : '追加 ' + rel(memPath)}${tag}`);
  }

  if (!APPLY) {
    console.log(finalLine);
    return 0;
  }

  // 写盘：任何一步失败都停，并明确指出已完成/未完成
  try {
    backupExisting(linkPath);
    writeAtomic(linkPath, linkText);
  } catch (e) {
    console.error('❌ 链接表写盘失败：' + e.message);
    return 4;
  }
  for (const d of docPlans) {
    if (!d.text) continue;
    try {
      if (d.action === 'overwrite') backupExisting(d.target);
      writeAtomic(d.target, d.text);
    } catch (e) {
      console.error('❌ 结果文档写盘失败（' + d.ent + '）：' + e.message);
      return 4;
    }
  }
  if (!already) {
    try {
      markAll(markStatus, markNote);
    } catch (e) {
      console.error('❌ 台账 mark 失败：' + e.message);
      return 4;
    }
  }
  if (!logExists) {
    const block = [
      '',
      '',
      `${marker} ${localStamp().slice(11)}）`,
      `- 摘要：${finalLine}`,
      `- 链接表：\`${rel(linkPath)}\``,
      `- 结果文档：新建 ${docNew} 家${docOver ? `、覆盖 ${docOver} 家` : ''}${docExists ? `、已存在跳过 ${docExists} 家` : ''}${docNoData ? `、无数据 ${docNoData} 家` : ''}`,
      `- 台账：all=${markStatus}${already ? '（已存在，未改）' : ''}`,
      '',
    ].join('\n');
    try {
      fs.mkdirSync(path.dirname(memPath), { recursive: true });
      fs.appendFileSync(memPath, block, 'utf8');
    } catch (e) {
      console.error('❌ 日志追加失败：' + e.message);
      return 4;
    }
  }
  // 1210：本机台账汇总（只读聚合，独立脚本）。它不是本命令的一部分语义，
// 失败只提示、不阻断收尾——四段产物已经落盘，汇总缺一天明天还能补跑。
  try {
    const py = path.join(ROOT, 'runtime', 'python', 'python.exe');
    const dg = spawnSync(py, [path.join(ROOT, '工具脚本', 'daily_ledger_digest.py'), '--date', DATE, '--write'], { cwd: ROOT, encoding: 'utf8', timeout: 120000 });
    const out = String(dg.stdout || '') + String(dg.stderr || '');
    if (dg.status === 0) {
      const m = out.match(/已写：(.+)/);
      console.log('台账汇总：' + (m ? m[1].trim() : 'ok'));
    } else {
      console.warn('⚠ 台账汇总未生成（退 ' + dg.status + '）：' + out.split(/\r?\n/).filter(Boolean).slice(-2).join(' '));
    }
  } catch (e) {
    console.warn('⚠ 台账汇总异常：' + e.message);
  }
  console.log(finalLine);
  return 0;
}

try {
  process.exit(main());
} catch (e) {
  console.error('❌ daily_wrapup 异常：' + (e && e.message ? e.message : e));
  process.exit(4);
}
