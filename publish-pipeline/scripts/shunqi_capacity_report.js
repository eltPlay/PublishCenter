#!/usr/bin/env node
// shunqi_capacity_report.js —— 示例企业A顺企「承载 vs 目标」只读报告（1202 起）。
//
// 目标正本＝publish-pipeline/cron/example_a-shunqi-daily-target.json（不改它）；
// 已完成＝publish-pipeline/progress.json 里 `<账号>:<标题>:shunqi` 的 ts；
// 建议上限＝近 windowDays 天该账号实际完成最大值 × capMultiplier（无历史时用目标），
// 可在 publish-pipeline/references/shunqi-capacity-limits.json 里按账号覆盖。
//
// 只报告/告警，不阻断发布，也不改生产目标。`enabled=false`（默认）只出表；
// `enabled=true` 时对「目标 > 建议上限」或「当日实际 > 上限」打印 ⚠。启用方式见该 JSON 的 _enableHint。
//
// 用法：
//   runtime\node\node.exe publish-pipeline/scripts/shunqi_capacity_report.js [--date YYYYMMDD] [--days 14] [--json]
//   ... --batch publish-pipeline/input/example_a-...-sq.json  # 可选：补产品/新闻与 topicLine 分布
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const TARGET = path.join(ROOT, 'publish-pipeline', 'cron', 'example_a-shunqi-daily-target.json');
const DEFAULT_PROGRESS = path.join(ROOT, 'publish-pipeline', 'progress.json');
const CONFIG = path.join(ROOT, 'publish-pipeline', 'references', 'shunqi-capacity-limits.json');

function argOf(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const has = (name) => process.argv.includes(name);
function dayLocal(ts) {
  const d = new Date(Number(ts));
  return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}
function todayLocal() { return dayLocal(Date.now()); }
function dayNum(s) { return Math.floor(Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 86400000); }
function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/'); }

const date = argOf('--date', todayLocal());
if (!/^\d{8}$/.test(date)) { console.error('[capacity] --date 必须是 YYYYMMDD'); process.exit(2); }
const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const winDays = Number(argOf('--days', cfg.windowDays || 14));
const mult = Number(argOf('--cap-multiplier', cfg.capMultiplier || 1.1));
const target = JSON.parse(fs.readFileSync(TARGET, 'utf8'));
const accounts = Object.entries(target.accounts || {}).filter(([, v]) => !v || !v.paused);
const targetRows = accounts.map(([name, v]) => ({
  account: name,
  product: Number((v && v.product) || 0),
  news: Number((v && v.news) || 0),
  target: Number(((v && v.product) || 0) + ((v && v.news) || 0)),
}));

const progressPath = argOf('--progress', DEFAULT_PROGRESS);
const progress = JSON.parse(fs.readFileSync(progressPath, 'utf8'));
const perDay = new Map(); // account -> Map(day -> count)
for (const [k, v] of Object.entries(progress)) {
  if (!String(k).endsWith(':shunqi')) continue;   // 混入自媒体/官网会把 17 篇误算进顺企
  const account = String(k).split(':')[0];
  const ts = Number(v && v.ts);
  if (!ts) continue;
  const day = dayLocal(ts);
  if (!perDay.has(account)) perDay.set(account, new Map());
  const m = perDay.get(account);
  m.set(day, (m.get(day) || 0) + 1);
}
const cutoff = dayNum(date) - winDays + 1;
const byAccount = new Map();
for (const [account, days] of perDay) {
  let observedMax = 0;
  for (const [day, n] of days) if (dayNum(day) >= cutoff) observedMax = Math.max(observedMax, n);
  byAccount.set(account, { observedMax, today: days.get(date) || 0 });
}

const rows = targetRows.map((r) => {
  const obs = byAccount.get(r.account) || { observedMax: 0, today: 0 };
  const override = ((cfg.accounts || {})[r.account] || {}).maxPerDay;
  const suggested = Number.isFinite(Number(override)) && Number(override) > 0
    ? Number(override)
    : (obs.observedMax > 0 ? Math.ceil(obs.observedMax * mult) : r.target);
  return {
    ...r,
    actualToday: obs.today,
    observedMax: obs.observedMax,
    suggestedMax: suggested,
    basis: Number.isFinite(Number(override)) && Number(override) > 0 ? 'config' : (obs.observedMax > 0 ? 'observed' : 'target-fallback'),
    overCap: r.target > suggested,
    actualOverCap: obs.today > suggested,
  };
});

const batchArg = argOf('--batch', '');
const batchRows = [];
if (batchArg) {
  for (const p of batchArg.split(',').map((s) => s.trim()).filter(Boolean)) {
    const abs = path.isAbsolute(p) ? p : path.join(ROOT, p);
    if (!fs.existsSync(abs)) continue;
    const arr = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      batchRows.push({
        account: String(it.enterprise || ''),
        type: String(it.shunqiType || ''),
        topicLine: String(it.topicLine || ''),
      });
    }
  }
}
const byType = new Map(); // account -> {product,news}
const byLine = new Map(); // account -> Map(topicLine -> n)
for (const x of batchRows) {
  if (!byType.has(x.account)) byType.set(x.account, { product: 0, news: 0 });
  if (x.type === 'product' || x.type === 'news') byType.get(x.account)[x.type] += 1;
  if (!byLine.has(x.account)) byLine.set(x.account, new Map());
  const m = byLine.get(x.account);
  const k = x.topicLine || '(未标)';
  m.set(k, (m.get(k) || 0) + 1);
}

const result = {
  date,
  enterprise: cfg.enterprise || target.enterprise || '示例企业A',
  enabled: cfg.enabled === true,
  window_days: winDays,
  cap_multiplier: mult,
  target_file: rel(TARGET),
  progress_file: rel(progressPath),
  rows,
  batch: batchRows.length ? {
    files: batchArg.split(',').map((s) => s.trim()).filter(Boolean),
    by_account_type: Object.fromEntries([...byType.entries()].map(([k, v]) => [k, v])),
    by_account_topic_line: Object.fromEntries([...byLine.entries()].map(([k, m]) => [k, Object.fromEntries(m)])),
  } : null,
};
if (has('--json')) {
  console.log(JSON.stringify(result, null, 1));
} else {
  console.log(`[capacity] ${date} ${result.enterprise}（目标正本=${result.target_file}；只读，不改目标）`);
  console.log(`窗口=${winDays} 天  建议上限=观察最大值×${mult}  启用告警=${result.enabled ? '是' : '否'}`);
  console.log('账号        目标  今日实际  窗口峰值  建议上限  基准      状态');
  for (const r of rows) {
    const st = r.actualOverCap ? '⚠ 实际超建议' : (r.overCap ? '⚠ 目标超建议' : 'ok');
    console.log(`${r.account.padEnd(10)} ${String(r.target).padStart(4)}  ${String(r.actualToday).padStart(7)}  ${String(r.observedMax).padStart(7)}  ${String(r.suggestedMax).padStart(7)}  ${r.basis.padEnd(8)}  ${st}`);
  }
  if (result.batch) {
    console.log('\n批次结构（--batch）：');
    for (const [acct, t] of Object.entries(result.batch.by_account_type)) {
      const line = result.batch.by_account_topic_line[acct] || {};
      console.log(`  ${acct}: 产品=${t.product} 新闻=${t.news} topicLine=${JSON.stringify(line)}`);
    }
  } else {
    console.log('\n（未给 --batch：产品/新闻 与 topicLine 结构不统计）');
  }
  console.log('\nℹ 只统计 ' + result.progress_file + ' 里本机可见的 `*:shunqi` 记录；示例企业A机承接的顺企完成量在客户机 progress/裸仓，需在示例企业A机跑或传回后用 --progress 指向。');
  if (!result.enabled) console.log('ℹ enabled=false：只报告。启用＝把 references/shunqi-capacity-limits.json 的 enabled 改 true（仍只告警，不阻断）。');
}
process.exit(0);