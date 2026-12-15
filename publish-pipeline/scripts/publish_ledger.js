'use strict';
/**
 * publish_ledger.js —— 生成统一发布账本（Phase 1，1211）
 *
 * 默认 dry-run：只打印将写入的事件摘要，不落盘；--apply 才写
 * 产物库/文档/_运营/映射台账/<YYYY-MM>/publish-ledger-<YYYYMMDD>.jsonl。
 *
 * 数据源：day_dashboard.js --json（它已经把六家的 executor/channels 归一化）。
 * Phase 3（1211）：自动并 publish-pipeline/out/tasks/<date>/events.jsonl——
 *   dry-run 事件跳过；同一 enterprise+channel 取 done 最大的一次任务；published 取 max；
 *   evidence/urls 取并集。任务结果不会把看板已统计的数改小。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\publish_ledger.js --date 2026-12-11
 *   ... --apply
 *   ... --json-file <day_dashboard.json>   # 夹具/离线复核
 *   ... --tasks <events.jsonl>             # 指定任务事件（夹具/补账）
 *   ... --no-tasks                         # 显式跳过任务并账
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { toEvents, mergeTaskEvents, readTaskEvents, writeLedgerEvents, ledgerFile } = require(path.join(__dirname, '..', 'lib', 'publish-ledger'));

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  const o = { date: null, root: DEFAULT_ROOT, apply: false, jsonFile: '', tasksFile: '', noTasks: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') o.date = argv[++i];
    else if (a === '--root') o.root = path.resolve(argv[++i]);
    else if (a === '--apply') o.apply = true;
    else if (a === '--json-file') o.jsonFile = path.resolve(argv[++i]);
    else if (a === '--tasks') o.tasksFile = path.resolve(argv[++i]);
    else if (a === '--no-tasks') o.noTasks = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('未知参数：' + a);
  }
  if (!o.date) {
    const d = new Date();
    o.date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  // 兼容 --date 20261211（daily_wrapup 那类命令习惯用紧凑日期），统一成 YYYY-MM-DD。
  if (/^\d{8}$/.test(o.date)) o.date = `${o.date.slice(0, 4)}-${o.date.slice(4, 6)}-${o.date.slice(6, 8)}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error('日期格式应为 YYYY-MM-DD 或 YYYYMMDD：' + o.date);
  return o;
}

function loadDashboard(o) {
  if (o.jsonFile) {
    return JSON.parse(fs.readFileSync(o.jsonFile, 'utf8'));
  }
  const dash = path.join(__dirname, 'day_dashboard.js');
  // 注意：day_dashboard.js 在数据源部分失败时会「退 3 但 stdout 仍有完整 JSON」，
  // 所以不能像普通命令那样见到非零码就放弃——只按 stdout 能否解析判成功。
  const r = spawnSync(process.execPath, [dash, '--date', o.date, '--json', '--root', o.root], {
    cwd: o.root,
    encoding: 'utf8',
    timeout: 240000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  const out = r.stdout || '';
  if (!out.trim()) {
    throw new Error(`day_dashboard.js 无 stdout（退码 ${r.status == null ? -1 : r.status}）：${String(r.stderr || '').slice(0, 300)}`);
  }
  try {
    return JSON.parse(out);
  } catch (e) {
    throw new Error(`day_dashboard.js stdout 不是 JSON（退码 ${r.status == null ? -1 : r.status}）：${String(out).slice(0, 200)}`);
  }
}

function main(argv) {
  const o = parseArgs(argv);
  if (o.help) {
    console.log('用法：node publish-pipeline\\scripts\\publish_ledger.js [--date YYYY-MM-DD] [--root <根>] [--apply] [--json-file <day_dashboard.json>] [--tasks <events.jsonl>] [--no-tasks]');
    return 0;
  }
  let data;
  try { data = loadDashboard(o); }
  catch (e) {
    console.error('读取看板数据失败：' + (e && e.message ? e.message : e));
    return 3;
  }
  const customers = Array.isArray(data.customers) ? data.customers : [];
  if (!customers.length) {
    console.error('看板数据里没有 customers，无法生成账本');
    return 2;
  }
  const date = data.date || o.date;
  let events = customers.flatMap((c) => toEvents(c, date));
  let taskStats = null;
  if (!o.noTasks) {
    const tr = readTaskEvents(o.root, date, o.tasksFile || '');
    if (tr.errors.length) {
      console.error(`任务事件有 ${tr.errors.length} 行解析失败（已跳过）：` + tr.errors.slice(0, 3).map((x) => `L${x.line} ${x.error}`).join('；'));
    }
    if (fs.existsSync(tr.file) || tr.events.length) {
      const merged = mergeTaskEvents(events, tr.events);
      events = merged.events;
      taskStats = Object.assign({ file: tr.file }, merged.stats);
    }
  }
  const file = ledgerFile(o.root, date);

  const byExec = {};
  const byChannel = {};
  for (const e of events) {
    byExec[e.executorLabel] = (byExec[e.executorLabel] || 0) + 1;
    byChannel[e.channelLabel] = (byChannel[e.channelLabel] || 0) + 1;
  }
  console.log(`PUBLISH-LEDGER ${date} | 客户 ${customers.length} | 事件 ${events.length}`);
  console.log('执行宿主：' + Object.entries(byExec).map(([k, v]) => `${k} ${v}`).join(' · '));
  console.log('发布通道：' + Object.entries(byChannel).map(([k, v]) => `${k} ${v}`).join(' · '));
  if (taskStats) {
    const where = fs.existsSync(taskStats.file) ? taskStats.file : taskStats.file + '（不存在）';
    console.log(`任务事件：${taskStats.input} 条（并账 ${taskStats.merged} / 新增 ${taskStats.added} / 跳过 dry-run ${taskStats.skippedDryRun} / 无效 ${taskStats.skippedInvalid}）`);
    console.log('  来源：' + where);
  } else if (!o.noTasks) {
    console.log('任务事件：0 条（当日无 events.jsonl；--no-tasks 可显式跳过）');
  }
  for (const e of events) {
    console.log(`  ${e.enterprise} | ${e.executorLabel} | ${e.channelLabel} | 计划 ${e.planned == null ? '—' : e.planned} / 完成 ${e.done == null ? '—' : e.done}${e.extra ? `（计划外 +${e.extra}）` : ''}${e.published != null && e.published !== e.done ? ` / 已发 ${e.published}` : ''}${e.task ? ` / 任务 ${e.task.status || '?'}` : ''}${e.note ? ' | ' + e.note : ''}`);
  }
  if (!o.apply) {
    console.log('DRY-RUN 未写盘；加 --apply 写入 ' + file);
    return 0;
  }
  const r = writeLedgerEvents(o.root, date, events);
  console.log('WROTE ' + r.file + '（' + r.events.length + ' 行）');
  return 0;
}

if (require.main === module) {
  try { process.exit(main(process.argv.slice(2))); }
  catch (e) { console.error('ERR ' + (e && e.stack ? e.stack : e)); process.exit(1); }
}
module.exports = { main, parseArgs };