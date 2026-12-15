#!/usr/bin/env node
// run_batch_until_done.js —— 「一轮 10 篇、发完再发一轮」这个循环搬进代码（1101 立，砍轮数第二刀）。
//
// ── 为什么要有它 ──────────────────────────────────────────────────────────
// 任务书第 5 步原来写的是：跑 `index.js --publish … --max-items 10`，发完就退出，
// **然后重复这条命令直到没有待投件**。这句话对 agent 意味着一串回合：
//   跑一轮 → 读一屏引擎日志 → 自己判断还剩几篇 → 再跑一轮 → …→ 再跑一轮确认"真的没了"。
// 30 篇实测 4 轮发布 + 1 轮确认 = 5 个回合，而**每一回合都会把整份任务书重发一遍**
// （示例企业D 48 KB、示例企业A 19 KB）。轮数与篇数成正比，这是日报里最贵的一段。
// 而"还剩几篇"根本不需要模型判断：批次 JSON 的 platforms × progress.json 的 status 就是确定值。
//
// ── 判据复用（不写第二份）────────────────────────────────────────────────
//   「这件算不算已完成」            → lib/state.js 的 isDone
//   「blocked 要不要重投」          → lib/pace.js 的 skipBlockedOnRerun（1017 教训：重投无益）
//   「单轮最多几篇 / 时间预算」      → index.js 自己的 --max-items / --time-budget
// 本脚本只负责**重复调用引擎并判断该不该继续**，一行业务判据都不新增。
//
// ── 不可逆动作的边界（这是本脚本唯一"自己修"的地方，必须说清）─────────────
// 发布是花钱且不可撤销的，所以本脚本**只做任务书已经授权的重复**：
//   · 不加重投旗标（永不传 --retry-blocked）：上一轮判 blocked 的件按 skipBlockedOnRerun 跳过
//   · 没进度就停：连续 --max-stalls 轮 `done` 数不变 ⇒ 立刻 STOP，绝不"再试一次看看"
//   · 有上限：--max-rounds / --deadline-min 双重封顶，到点收工留断点，下一哨续跑
//   · 判据读不到（批次缺失 / progress 坏 / 引擎 FATAL）⇒ ERROR，不当成"今天没活"
//
// ── 用法 ────────────────────────────────────────────────────────────────
//   runtime\node\node.exe publish-pipeline\scripts\run_batch_until_done.js --batch ld-1102-sq
//   … --batch publish-pipeline\input\ld-1102-sh.json --max-items 4
//   … [--enterprise 示例企业D] [--max-rounds 8] [--deadline-min 300] [--max-stalls 2]
//   … [--dry] [--json] [--root <工作空间>] [--engine <自定义引擎路径，仅供夹具>]
//
// 退出码（与 preflight.js 同一套两档口径）：
//   0 = 全部完成（或本来就没有待投件）
//   1 = 正常业务态停下：STOP:stalled / STOP:rounds-exhausted / STOP:deadline
//   2 = 判据读不到：ERROR:<原因>，必须让人看见
//
// 输出：每轮一行进度，最后一行是结论（调用方只读最后一行）。
//   全程引擎日志落 临时文件\run-batch-<批次>-<时间戳>.log，stdout 不刷屏。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const state = require('../lib/state');
const pace = require('../lib/pace');

const argv = process.argv.slice(2);
function arg(name, dflt) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  if (v === undefined || String(v).startsWith('--')) return true;
  return v;
}
const flag = (n) => argv.includes('--' + n);
const num = (name, dflt, min) => {
  const raw = arg(name);
  if (raw === undefined || raw === true) return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : dflt;
};

const WS_ROOTS = arg('root') ? [String(arg('root'))] : [path.resolve(__dirname, '..', '..')];
const WS = WS_ROOTS[0];
const PP = path.join(WS, 'publish-pipeline');
const TMP = path.join(WS, '临时文件');

const DRY = flag('dry');
const AS_JSON = flag('json');
const MAX_ITEMS = num('max-items', 10, 1);
const MAX_ROUNDS = num('max-rounds', 8, 1);
// 0 = 只算一次待投件就收工（夹具/排障用；生产的默认是 300 分钟）
const DEADLINE_MIN = num('deadline-min', 300, 0);
const MAX_STALLS = num('max-stalls', 2, 1);
const ENT_FALLBACK = typeof arg('enterprise') === 'string' ? String(arg('enterprise')) : null;
const ENGINE = String(arg('engine') || path.join(PP, 'index.js'));

const detail = { batch: null, file: null, rounds: [], startedAt: new Date().toISOString() };
// ⚠ 必须在任何 finish() 之前初始化：finish 会读它，而 `let` 在声明前访问＝ReferenceError
// （"参数不对"这种最该给出人话的分支反而会先崩）。
let logFile = null;

// ─────────────────────────────────────────────────────────── 参数解析与批次定位
const batchArg = arg('batch');
if (typeof batchArg !== 'string' || !batchArg) {
  finish(false, 'ERROR:bad-args --batch <批次名|批次 JSON 路径> 必填（例：--batch ld-1102-sq）', 2);
}
const batchFile = /[\\/]/.test(batchArg) || /\.json$/i.test(batchArg)
  ? path.resolve(batchArg)
  : path.join(PP, 'input', batchArg + '.json');
const batchName = path.basename(batchFile, '.json');
detail.batch = batchName;
detail.file = batchFile;

let items;
try {
  const j = JSON.parse(fs.readFileSync(batchFile, 'utf8'));
  items = Array.isArray(j) ? j : (Array.isArray(j.items) ? j.items : null);
} catch (e) {
  if (e.code === 'ENOENT') finish(false, `ERROR:batch-missing ${batchFile}`, 2);
  finish(false, `ERROR:batch-unreadable ${e.message}`, 2);
}
if (!items) finish(false, `ERROR:batch-not-array ${batchFile}（顶层既不是数组也没有 items 数组）`, 2);

let cfg;
try { cfg = pace.loadCfg(path.join(PP, 'config.json')); }
catch (e) { finish(false, `ERROR:config-unreadable ${e.message}`, 2); }

// ─────────────────────────────────────────────────────────── 待投件判据（唯一实现＝state/pace）
function readProgress() {
  const f = path.join(PP, 'progress.json');
  // state.load 已经把「文件不存在」当合法空账本（首跑）、把「读坏了」抛出来，
  // 所以这里不另做 ENOENT 分支——坏账本当空账本正是 1014 那条重复发布的通道。
  try { return state.load(f); }
  catch (e) { finish(false, `ERROR:progress-unreadable ${e.message}`, 2); }
}

/** 把一个 item 拆成「企业×平台」的投件单元；done / blocked-终态 不算待投。
 *  1102 A3：blocked 再分两类——noSubmit（排队超时，根本没提交 ⇒ 可安全重投）与
 *  timeout（单篇硬超时，可能已经提交 ⇒ 不自动重投，单列 needsCheck 交人工核对）。 */
function units(prog) {
  const pending = [];
  const terminal = [];
  const needsCheck = [];
  let total = 0;
  for (const item of items) {
    const ent = item.enterprise || ENT_FALLBACK;
    if (!ent) { finish(false, `ERROR:item-enterprise-missing id=${item.id}`, 2); }
    const plats = Array.isArray(item.platforms) ? item.platforms : (item.platform ? [item.platform] : []);
    if (!plats.length) { finish(false, `ERROR:item-platforms-missing id=${item.id}`, 2); }
    for (const p of plats) {
      total++;
      const k = state.key(`${ent}:${item.id}`, p);
      const entry = prog[k];
      // 1102 A1：本脚本固定调 `--publish`（见 engineRound），所以草稿 done 不算完成，必须留在待投里。
      if (state.isDone(prog, k, 'publish')) { terminal.push({ k, why: 'done' }); continue; }
      // 1017 教训：上一轮判 blocked 的同标题重投无益（判据正本在 pace，本脚本不另立标准）
      if (pace.skipBlockedOnRerun(cfg, p, entry)) {
        // 1102 A3：「超时」不是「平台拒了」——旧实现一律静默跳过，报告还写 DONE。
        if (entry && entry.noSubmit) {
          pending.push({ k, ent, platform: p, id: item.id, title: item.title, status: 'blocked', err: (entry.err || '') + '（排队超时，未提交，重投）' });
          continue;
        }
        if (entry && entry.timeout) {
          needsCheck.push({ k, ent, platform: p, id: item.id, title: item.title, status: 'blocked-timeout', err: entry.err || '' });
          continue;
        }
        terminal.push({ k, why: 'blocked' });
        continue;
      }
      // 1102 A1：草稿 done 会落到这里（不是终态）。点名成 draft-done，别在报告里显示成普通 done。
      const st = entry && entry.status === 'done' ? 'draft-done' : ((entry && entry.status) || 'new');
      pending.push({ k, ent, platform: p, id: item.id, title: item.title, status: st, err: (entry && entry.err) || '' });
    }
  }
  return { pending, terminal, needsCheck, total };
}

/** 把 units() 的结果压成对外可读的计数（1102 A3：blocked 不再只藏在 detail 里）。 */
function tally(u) {
  const skipped = u.terminal.filter((x) => x.why === 'blocked').length;
  const needsCheck = u.needsCheck.length;
  const done = u.total - u.pending.length - skipped - needsCheck;
  return { done, skipped, needsCheck };
}

function summarize(list) {
  const by = {};
  for (const u of list) by[u.status] = (by[u.status] || 0) + 1;
  return Object.keys(by).sort().map((k) => `${k}:${by[k]}`).join(',');
}

// ─────────────────────────────────────────────────────────── 引擎调用
function engineRound(roundNo, budgetSec) {
  const args = [ENGINE, '--publish', batchFile, '--max-items', String(MAX_ITEMS)];
  if (ENT_FALLBACK) args.push('--enterprise', ENT_FALLBACK);
  // 每轮都带时间预算：宁可本轮主动收工，也别被外层 wrapper 硬杀（硬杀会留未释放的锁）
  if (budgetSec > 0) args.push('--time-budget', String(budgetSec));
  detail.rounds.push({ round: roundNo, budgetSec, args: args.slice(1) });
  if (DRY) return { status: 0, elapsedSec: 0, dry: true };

  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, {
    cwd: WS,
    encoding: 'utf8',
    timeout: 0,                  // 引擎自己按 --time-budget 收工，这里不设假超时
    maxBuffer: 64 * 1024 * 1024,
  });
  const elapsedSec = Math.round((Date.now() - t0) / 1000);
  try {
    fs.mkdirSync(TMP, { recursive: true });
    const head = `\n===== round ${roundNo} @ ${new Date().toISOString()} exit=${r.status} ${elapsedSec}s =====\n`;
    fs.appendFileSync(logFile, head + String(r.stdout || '') + (r.stderr ? '\n--- stderr ---\n' + r.stderr : ''), 'utf8');
  } catch (e) { /* 日志写不进去不影响发布，但要在结论里留痕 */ detail.logError = e.message; }
  detail.rounds[detail.rounds.length - 1].exit = r.status;
  detail.rounds[detail.rounds.length - 1].elapsedSec = elapsedSec;
  // status=null ＝ 进程没正常退出（被信号杀 / 输出超 maxBuffer）。别只报 "exit=null"，那样看不出是哪种。
  const errText = (r.error && (r.error.code || r.error.message)) ? String(r.error.code || r.error.message) : String(r.stderr || '').slice(0, 300);
  return { status: r.status === null ? 'killed' : r.status, elapsedSec, stderr: errText };
}

// ─────────────────────────────────────────────────────────── 结论与输出
function finish(ok, line, code) {
  detail.verdict = line;
  detail.exitCode = code;
  detail.finishedAt = new Date().toISOString();
  detail.logFile = logFile;
  try {
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(path.join(TMP, `run-batch-${batchName}-${detail.startedAt.slice(0, 19).replace(/[:T]/g, '')}.json`), JSON.stringify(detail, null, 1), 'utf8');
  } catch (e) { /* 快照写不了不影响一行结论 */ }
  if (AS_JSON) console.log(JSON.stringify(detail, null, 1));
  else console.log(line);
  process.exit(code);
}

// ─────────────────────────────────────────────────────────── 主循环
logFile = path.join(TMP, `run-batch-${batchName}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.log`);
const t0 = Date.now();
const deadlineMs = DEADLINE_MIN * 60000;

let prog = readProgress();
const first = units(prog);
detail.total = first.total;
if (!first.pending.length) {
  const c0 = tally(first);
  detail.skippedBlocked = c0.skipped;
  detail.needsCheck = c0.needsCheck;
  finish(true, `DONE nothing-left done=${c0.done}/${first.total} SKIPPED-BLOCKED=${c0.skipped} NEEDS-CHECK=${c0.needsCheck} rounds=0`, 0);
}

let prevPending = first.pending.length;
let stalls = 0;
let round = 0;

while (true) {
  if (round >= MAX_ROUNDS) {
    finish(false, `STOP:rounds-exhausted pending=${prevPending} rounds=${round}`, 1);
  }
  const leftMs = deadlineMs - (Date.now() - t0);
  if (leftMs <= 0) finish(false, `STOP:deadline pending=${prevPending} rounds=${round}`, 1);

  round++;
  const budgetSec = Math.floor(leftMs / 1000);
  if (DRY) { finish(true, `DRY would-run rounds=1 pending=${prevPending} engine=${ENGINE}`, 0); }

  const r = engineRound(round, budgetSec);
  if (r.status !== 0) {
    // 引擎 FATAL（index.js 正常跑完恒 0；非 0 ＝崩了）。这不是"没活了"，必须报上去。
    finish(false, `ERROR:engine-exit=${r.status} round=${round} ${r.stderr || ''}`.trim(), 2);
  }

  prog = readProgress();
  const now = units(prog);
  const pending = now.pending.length;
  if (!AS_JSON) console.log(`[round ${round}] pending ${prevPending}->${pending} of ${now.total} (${r.elapsedSec}s, status=${summarize(now.pending) || 'none'})`);
  detail.rounds[detail.rounds.length - 1].pendingAfter = pending;

  if (pending === 0) {
    const c = tally(now);
    detail.skippedBlocked = c.skipped;
    detail.needsCheck = c.needsCheck;
    finish(true, `DONE done=${c.done}/${now.total} SKIPPED-BLOCKED=${c.skipped} NEEDS-CHECK=${c.needsCheck} rounds=${round} elapsed=${Math.round((Date.now() - t0) / 1000)}s`, 0);
  }
  if (pending >= prevPending) {
    stalls++;
    if (stalls >= MAX_STALLS) {
      // 零进度＝再跑也白跑。把卡住的件点名列出来，人一看就知道是登录态还是审核。
      const stuck = now.pending.slice(0, 6).map((u) => `${u.id}@${u.platform}:${u.status}`).join(' ');
      finish(false, `STOP:stalled pending=${pending} rounds=${round} status=${summarize(now.pending)} stuck=${stuck}`, 1);
    }
  } else {
    stalls = 0;
  }
  prevPending = pending;
}
