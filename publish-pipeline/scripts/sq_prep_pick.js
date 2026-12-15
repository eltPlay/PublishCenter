#!/usr/bin/env node
// sq_prep_pick.js —— 顺企夜班「预排下周」时的日期选择器（只停发布、不停创作）。
//
// 为什么要有（1120 用户令）：11-21/11-22 周末定时发布暂停，但创作班要提前备下周的稿。
// 夜班任务书原来只认「今天」，产出按今天日期命名/成批；周末照跑就会给周六日备稿，
// 而发布端 SqPubWorker 只扫当天批次 ⇒ 周末稿要么被周末发出去、要么周一永远扫不到。
// 所以预排窗口内由本脚本给出「本轮排哪一天」，任务书其余逻辑一概不变。
//
// 判据与任务书第 1 节同一套，不另造算法：
//   剩余 = Σ参与账号 max(0, 目标 − max(已发, 已排))
//   目标 = cron/example_a-shunqi-daily-target.json 的 product+news（paused:true 不计）
//   已发 = lib/shunqi-progress.summarize 按**实际发布日**统计（1112 定）
//   已排 = 临时文件\shunqi-plan-<YYYYMMDD>.json 的账号条目数（跨轮累积）
// 按 window.dates 顺序取第一个还有剩余的日期；全部排满 ⇒ PREP_DONE（本班不排新稿）。
//
// 用法（一律 runtime\node\node.exe publish-pipeline\scripts\sq_prep_pick.js …）：
//   --window publish-pipeline\cron\example_a-weekend-prep.json   预排窗口（from/to/dates）
//   --date 2026-11-21        模拟某一天（排障/自测；默认本机今天）
//   --json                   整份结果打到 stdout（供机器读）
//   --selftest               临时假工作空间正反自测（不动真账本）
// 输出（stdout 一行）：
//   PREP_OFF <today> 不在预排窗口 <from>..<to>      → 调用方用今天
//   PREP_DATE <YYYYMMDD> remaining=N done=D planned=P → 本轮用这一天
//   PREP_DONE <YYYYMMDD,...> 全部排满               → 写报告结束，不排新稿
// 退出码：0 = 正常（含 OFF/DONE）；2 = 判据读不到（窗口/目标/进度/计划表坏了）。
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const TMP_DIRNAME = '临时文件';

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = process.argv[i + 1];
  return v === undefined || String(v).startsWith('--') ? true : v;
}
const has = (n) => process.argv.includes('--' + n);

function pad(n) { return String(n).padStart(2, '0'); }
function localToday(d) {
  const x = d || new Date();
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
}
function normalizeDate(s) {
  const v = String(s || '').trim().replace(/\//g, '-');
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  if (/^\d{8}$/.test(v)) return `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
  return v;
}
const compact = (iso) => iso.replace(/-/g, '');

function readJson(file, what) {
  try {
    return { data: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    return { error: `${what}读不到（${file}）：${e.code === 'ENOENT' ? '不存在' : e.message}` };
  }
}

/** 某日「已排」：任务书第 1 节的 plan 文件，按参与账号累加条目数。 */
function plannedByAccount(root, isoDate) {
  const file = path.join(root, TMP_DIRNAME, `shunqi-plan-${compact(isoDate)}.json`);
  if (!fs.existsSync(file)) return { file, byAccount: {}, total: 0 };
  const j = readJson(file, '本轮计划表');
  if (j.error) throw new Error(j.error);
  const accounts = (j.data && j.data.accounts) || {};
  const byAccount = {};
  let total = 0;
  for (const [acct, v] of Object.entries(accounts)) {
    const items = Array.isArray(v) ? v : (v && Array.isArray(v.items) ? v.items : []);
    byAccount[acct] = items.length;
    total += items.length;
  }
  return { file, byAccount, total };
}

/** 窗口内按 dates 顺序挑第一个还有剩余的日期。返回 {state, date, remaining, done, planned, detail}。 */
function pick(root, windowData, todayIso) {
  const from = normalizeDate(windowData.from);
  const to = normalizeDate(windowData.to);
  const dates = (windowData.dates || []).map(normalizeDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new Error(`预排窗口的 from/to 不合法：from=${windowData.from} to=${windowData.to}`);
  }
  if (!dates.length || dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
    throw new Error(`预排窗口的 dates 不合法：${JSON.stringify(windowData.dates)}`);
  }
  if (todayIso < from || todayIso > to) return { state: 'PREP_OFF', today: todayIso, from, to };

  const t = readJson(path.join(root, 'publish-pipeline', 'cron', 'example_a-shunqi-daily-target.json'), '顺企目标表');
  if (t.error) throw new Error(t.error);
  const accounts = (t.data && t.data.accounts) || {};
  const active = Object.keys(accounts).filter((a) => !(accounts[a] && accounts[a].paused));

  const sp = require(path.join(root, 'publish-pipeline', 'lib', 'shunqi-progress'));
  const detail = [];
  for (const iso of dates) {
    const sum = sp.fromWorkspace(root, iso);
    if (sum.error) throw new Error(sum.error);
    const planned = plannedByAccount(root, iso);
    let remaining = 0, done = 0, plannedActive = 0;
    const rows = [];
    for (const a of active) {
      const target = Number(accounts[a].product || 0) + Number(accounts[a].news || 0);
      const d = Number(sum.byAccount[a] || 0);
      const p = Number(planned.byAccount[a] || 0);
      const r = Math.max(0, target - Math.max(d, p));
      remaining += r; done += d; plannedActive += p;
      rows.push({ account: a, target, done: d, planned: p, remaining: r });
    }
    // 计划表里若有暂停账号的条目，不进分子分母（与任务书第 1 节一致），但在明细里点名
    const pausedPlanned = Object.keys(planned.byAccount)
      .filter((a) => !active.includes(a))
      .map((a) => `${a}:${planned.byAccount[a]}`);
    const row = { date: compact(iso), remaining, done, planned: plannedActive, rows, pausedPlanned };
    detail.push(row);
    if (remaining > 0) return { state: 'PREP_DATE', date: row.date, remaining, done, planned: plannedActive, detail };
  }
  return { state: 'PREP_DONE', dates: dates.map(compact), detail };
}

function selftest() {
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-prep-pick-'));
  let pass = 0, total = 0;
  const chk = (name, cond, extra) => {
    total++;
    if (cond) { pass++; console.log('  PASS ' + name); }
    else console.log('  FAIL ' + name + (extra ? '  ' + JSON.stringify(extra) : ''));
  };
  const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 1), 'utf8'); };
  const PP = path.join(tmp, 'publish-pipeline');
  // 判据库与生产同一份：假工作空间也得有它，否则自测全红在 MODULE_NOT_FOUND 上
  fs.mkdirSync(path.join(PP, 'lib'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', 'lib', 'shunqi-progress.js'), path.join(PP, 'lib', 'shunqi-progress.js'));
  writeJson(path.join(PP, 'cron', 'example_a-shunqi-daily-target.json'), {
    accounts: {
      '示例企业A': { product: 2, news: 1 },
      '示例企业A1': { product: 2, news: 1 },
      '示例企业A2': { product: 9, news: 9, paused: true },
    },
  });
  writeJson(path.join(PP, 'progress.json'), {});
  const windowData = { from: '2026-11-21', to: '2026-11-22', dates: ['2026-11-23', '2026-11-24'] };
  const fillPlan = (iso, nNet, nA1) => {
    const items = (n) => Array.from({ length: n }, (_, i) => ({ file: `x${i}.md` }));
    writeJson(path.join(tmp, TMP_DIRNAME, `shunqi-plan-${compact(iso)}.json`), {
      date: compact(iso),
      accounts: { '示例企业A': { items: items(nNet) }, '示例企业A1': { items: items(nA1) } },
    });
  };

  let r = pick(tmp, windowData, '2026-11-20');
  chk('窗口前：PREP_OFF', r.state === 'PREP_OFF', r);
  r = pick(tmp, windowData, '2026-11-23');
  chk('窗口后：PREP_OFF（周一正常模式）', r.state === 'PREP_OFF', r);

  r = pick(tmp, windowData, '2026-11-21');
  chk('窗口内且都没排：取第一个日期 20261123、剩余 6', r.state === 'PREP_DATE' && r.date === '20261123' && r.remaining === 6, r);

  fillPlan('2026-11-23', 3, 3);
  r = pick(tmp, windowData, '2026-11-21');
  chk('1123 按计划表排满（未发布也算满）：跳到 20261124', r.state === 'PREP_DATE' && r.date === '20261124', r);
  chk('暂停账号不进剩余（示例企业A2 目标 18 不计）', r.detail.every((d) => d.rows.every((x) => x.account !== '示例企业A2')), r);

  fillPlan('2026-11-24', 3, 3);
  r = pick(tmp, windowData, '2026-11-22');
  chk('全部排满：PREP_DONE', r.state === 'PREP_DONE', r);

  // 反向对照：进度里 done 大于 plan 时，按 max(done, planned) 算，不会把已发过的当没排
  const progress = {
    '示例企业A:yy261123-shunqi-a:shunqi': { status: 'done', ts: new Date('2026-11-23T10:00:00+08:00').getTime() },
    '示例企业A1:yy261123-shunqi-b:shunqi': { status: 'done', ts: new Date('2026-11-23T10:01:00+08:00').getTime() },
    '示例企业A:yy261123-shunqi-c:shunqi': { status: 'done', ts: new Date('2026-11-23T10:02:00+08:00').getTime() },
  };
  writeJson(path.join(PP, 'progress.json'), progress);
  fs.rmSync(path.join(tmp, TMP_DIRNAME, 'shunqi-plan-20261123.json'), { force: true });
  fs.rmSync(path.join(tmp, TMP_DIRNAME, 'shunqi-plan-20261124.json'), { force: true });
  r = pick(tmp, windowData, '2026-11-21');
  chk('已发 3 篇也算已排：1123 剩余 3', r.state === 'PREP_DATE' && r.date === '20261123' && r.remaining === 3 && r.done === 3, r);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n自测：${pass}/${total} 通过`);
  return pass === total ? 0 : 1;
}

function main() {
  if (has('selftest')) return selftest();
  const root = String(arg('root', ROOT));
  const windowFile = String(arg('window', path.join(root, 'publish-pipeline', 'cron', 'example_a-weekend-prep.json')));
  const today = normalizeDate(arg('date', localToday()));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) { console.error('ERROR:bad-date ' + today); return 2; }
  const w = readJson(windowFile, '预排窗口');
  if (w.error) { console.error('ERROR:window-unreadable ' + w.error); return 2; }
  let r;
  try { r = pick(root, w.data, today); }
  catch (e) { console.error('ERROR:pick-failed ' + e.message); return 2; }

  if (has('json')) { console.log(JSON.stringify(r, null, 1)); return 0; }
  if (r.state === 'PREP_OFF') { console.log(`PREP_OFF ${r.today} 不在预排窗口 ${r.from}..${r.to}`); return 0; }
  if (r.state === 'PREP_DONE') { console.log(`PREP_DONE ${r.dates.join(',')} 全部排满`); return 0; }
  console.log(`PREP_DATE ${r.date} remaining=${r.remaining} done=${r.done} planned=${r.planned}`);
  return 0;
}

if (require.main === module) {
  let rc;
  try { rc = main(); }
  catch (e) { console.error('ERROR: ' + (e.message || e)); rc = 2; }
  process.exit(rc);
}

module.exports = { pick, plannedByAccount, normalizeDate, localToday };