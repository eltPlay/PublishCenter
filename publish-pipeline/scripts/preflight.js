#!/usr/bin/env node
// preflight.js —— 「这个班现在该不该跑、哪条线能跑」压成一条命令、一行输出（1101 立）。
//
// ── 为什么要有它（这就是「砍轮数」的主刀）─────────────────────────────────
// agent 的成本 ≈ 轮数 × 上下文。任务书里每一条「如果 X 则 Y」，agent 都要花两轮：
//   跑一次 → 读输出 → 现场推理 → 再跑下一条，
// 而**每一轮都会把整份任务书重发一遍**（示例企业D 48 KB、示例企业A 19 KB）。
// 示例企业D班第 0 步有 8 项预检（端口 / 心跳 / 锁 / 登录态 / 创作班 / 批次长度…），
// 实测这一节要吃掉 20 轮上下；示例企业A班前置也是五段。
// 但这些判断**没有一条需要模型**：端口、锁、心跳、会话到期、JSON 数组长度、
// 计划任务状态，全是确定值。搬进代码以后，agent 只需要读一个词：RUN 还是 STOP。
//
// ── 与既有判据的分工（别写成第二份）──────────────────────────────────────
//   「登录态还够不够发完这批」  → require ld_gate.js 的 evaluate（同一份算式）
//   「什么算正在发布」          → lib/publock.js 的 readLock/isStale（不再是端口猜）
//   「这行台账拦不拦这次查询」  → daily_run_guard.js 的 rowBlocks
//   「哪天被声明跳过」          → skip_days.js 的 hitsFor
// 本脚本自己**只写四样新判断**：批次数组长度、创作班是否在跑、账号位清单、9876 授权卡摘要（只 --profile daily 用；状态正本仍是 /api/status 的卡片，这里只做折算）。
// 任何一处判据要改，只改正本，这里不复制数字。
//
// ── 为什么退出码分三档（0/1/2）──────────────────────────────────────────
// 1009 与 1023 各踩过一次「把故障当跳过」：整班静默不跑，直到有人问「今天怎么没发」。
// 所以 STOP（正常业务态：跳过日 / 已完成 / 创作班在跑 / 有别的班在发）必须是 1，
// ERROR（判据读不到、参数不对）必须是 2 —— 前者汇报即可，后者要人看。
//
// ── 用法 ────────────────────────────────────────────────────────────────
//   node publish-pipeline\scripts\preflight.js --profile ld-publish [--date 2026-11-01]
//   node publish-pipeline\scripts\preflight.js --profile ld-create  [--date ...]
//   node publish-pipeline\scripts\preflight.js --profile yunyi      [--date ...]
//   node publish-pipeline\scripts\preflight.js --profile daily      [--date ...]
//   可选：--dry（不触发自动重登、不写告警行、不真动残锁，排障用）
//         --no-park（不收拾残锁，只报告）
//         --board <基址>（默认 http://127.0.0.1:9876）｜--board-file <快照 json>（测试用）
//         --json（整份快照打到 stdout，供机器读）
//         --root <工作空间>（默认本文件上两层；测试/排障用）
//         --no-fix（登录态不足时不尝试自动重登，直接报 auth）
//         --task-state running|idle|absent（测试/排障用：跳过 PowerShell 探测）
//
// 退出码：0 = 至少一条线可跑（RUN）｜1 = 都不该跑（STOP，正常业务态）｜2 = 判据读不到（ERROR）
//
// 输出恒为一行（--json 除外）：
//   RUN sq=publish sh=publish
//   RUN sq=publish sh=stop:auth
//   STOP:all-lines-stopped sq=stop:auth sh=stop:auth
//   STOP:skip-day
//   STOP:already-complete
//   STOP:batch-exists
//   ERROR:lock-dir-unreadable ...
'use strict';
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
function arg(name, dflt) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  if (v === undefined || String(v).startsWith('--')) return true;   // 布尔旗标
  return v;
}
const flag = (n) => argv.includes('--' + n);

const WS = path.resolve(String(arg('root', path.join(__dirname, '..', '..'))));
const PP = path.join(WS, 'publish-pipeline');
const TMP = path.join(WS, '临时文件');

const ldGate = require('./ld_gate');
const runGuard = require('./daily_run_guard');
const skipDays = require('./skip_days');
const publock = require('../lib/publock');
const taskState = require('../lib/task-state');
// 1120：批次「齐没齐」的判据搬进 lib/ld-batch.js —— 与创作班目标日解析共用同一份 30/8
const ldBatch = require('../lib/ld-batch');
const { HEARTBEAT_TTL_MS } = require('../lib/heartbeat');

// ─────────────────────────────────────────────────────────── 参数与档案
const PROFILES = {
  // 06:00 示例企业D发布班：两线，任一线不过不影响另一线（边界条第 3 条）
  'ld-publish': {
    ent: '示例企业D',
    scope: '示例企业D',
    customer: '示例企业D',
    expect: { sq: 30, sh: 8 },     // 批次目标篇数（与任务书第 3/4B 步的断言同值；1117 曾为搜狐试跑窗放宽 [8,7]，当日窗口作废已回＝8——lineState 保留数组 want 支持，未来再有窗口只改 expect）
    // true = 本机有创作班任务（名字表在 lib/task-state.js，两代都探）；null = 不判
    createTask: true,
    lines: ['sq', 'sh'],
    // 1120：本班属于哪一类跳过日（skip-days 的 task 维度）。新增创作档案务必写 create，
    // 否则「只停发布」的周末会把创作班一起停掉（判据见 checkSkip）。
    task: 'publish',
  },
  // 00:30 示例企业D创作班（1111 起，原 04:30）：只写稿与成批，不发布 ⇒ 不判登录态
  'ld-create': {
    ent: '示例企业D',
    scope: '示例企业D',
    customer: '示例企业D',
    expect: { sq: 30, sh: 8 },
    createTask: null,
    lines: ['sq', 'sh'],
    task: 'create',
  },
  // 04:30 示例企业A五账号矩阵：专用台账（不能用 06:00 那份 daily-run-log.json）
  yunyi: {
    ent: '示例企业A',
    scope: '示例企业A',
    customer: '示例企业A',
    ledger: path.join(PP, 'auth-state', 'shunqi-matrix-0430-ledger.json'),
    expect: null,
    createTask: null,
    lines: ['shunqi'],
  },
  // 06:00 主发布班（示例企业A一~六 / 示例企业B七~八 / 示例企业D九 / 示例企业F十 / 示例企业E十·五，家数以正文开头那句企业清单为准）：**只跑公司机**，
  // 覆盖正文【第零步】+【第零·五步】⓪①②③ 里全部确定值——那两节原本要十几轮，
  // 而每一轮都要把整份正文重发一遍（体积现算＝跑 check_cron_prompt_contracts.py，它末行打印字符数与 KB）。判据一条不新造：跳过日/已跑/残锁/授权卡各用正本。
  daily: {
    ent: '示例企业A',
    scope: 'all',
    customer: 'all',
    expect: null,
    createTask: null,
    lines: [],
    role: 'company',
  },
};

const profileName = String(arg('profile', ''));
const P = PROFILES[profileName];
if (!P) {
  console.log('用法：node preflight.js --profile <' + Object.keys(PROFILES).join('|') + '> [--date YYYY-MM-DD] [--dry] [--json]');
  process.exit(2);
}

const DRY = flag('dry');
const AS_JSON = flag('json');
const NO_FIX = flag('no-fix');

function localToday(d) {
  const x = d || new Date();
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}
let DATE = String(arg('date', localToday()));
if (/^\d{8}$/.test(DATE)) DATE = `${DATE.slice(0, 4)}-${DATE.slice(4, 6)}-${DATE.slice(6, 8)}`;
if (!runGuard.okDate(DATE)) {
  console.log(`ERROR:bad-date ${DATE}`);
  process.exit(2);
}
const MMDD = DATE.slice(5, 7) + DATE.slice(8, 10);

// 结果容器：detail 落快照，line 拼一行
const detail = { profile: profileName, date: DATE, root: WS, steps: [], startedAt: new Date().toISOString() };
const kv = {};            // 拼进输出行的键值（顺序固定，便于 grep）
function step(name, verdict, extra) {
  // ⚠ 必须把带 verdict 的同一个对象返回给调用方：首版只 push 却 return extra，
  // 于是每个 stop 分支 look 起来都是 ok，整班继续往下跑（夹具当场抓到的）。
  const o = Object.assign({ name, verdict }, extra || {});
  detail.steps.push(o);
  return o;
}

// ─────────────────────────────────────────────────────────── 各判据
function checkRole() {
  let r;
  try { r = require('../lib/machine-role').resolveMachineRole({}); }
  catch (e) { return step('role', 'error', { code: 'role-unreadable', err: e.message }); }
  detail.role = { role: r.role, source: r.source, warnings: r.warnings };
  // 默认按客户班判（既有三个档案都是客户班）；06:00 主发布班只跑公司机，用 P.role 覆盖。
  const want = P.role || 'client';
  if (r.role !== want) return step('role', 'stop', { code: want === 'client' ? 'role-company' : 'role-client', role: r.role, source: r.source });
  return step('role', 'ok', { role: r.role });
}

function checkSkip() {
  const ledger = String(arg('skip-ledger', path.join(PP, 'skip-days.json')));
  // 1120：创作班只认 create/all 的跳过日；发布班只认 publish/all（周末可只停发布、创作照备稿）。
  // 类别取自档案表 P.task（ld-create 的 task='create'），别按档案名硬写，新增创作档案才不会漏。
  const task = P.task || 'publish';
  let hits;
  try { hits = skipDays.hitsFor(ledger, DATE, P.scope, task); }
  catch (e) { return step('skip', 'error', { code: 'skip-ledger-unreadable', ledger, err: e.message }); }
  if (hits.length) return step('skip', 'stop', { code: 'skip-day', hits: hits.map((h) => `${h.scope}:${h.reason || '(未写原因)'}`) });
  return step('skip', 'ok', {});
}

function checkGuard() {
  const ledger = String(arg('ledger', P.ledger || path.join(PP, 'daily-run-log.json')));
  let j;
  try { j = runGuard.load(ledger, false); }   // persist=false：预检只读，不替别人写盘
  catch (e) { return step('guard', 'error', { code: 'guard-ledger-unreadable', ledger, err: e.message }); }
  const hit = (j.runs || []).filter((r) => {
    if (r.date !== DATE || r.status !== 'complete') return false;
    // 老行（无 customer）语义＝all：迁移逻辑的正本在 daily_run_guard，这里只按同一取值喂给它
    const row = Object.assign({}, r, { customer: (r.customer === undefined || r.customer === null || r.customer === '') ? runGuard.ALL : r.customer });
    return runGuard.rowBlocks(row, P.customer);
  });
  if (hit.length) return step('guard', 'stop', { code: 'already-complete', ledger, by: hit[0].customer, at: hit[0].at, note: hit[0].note });
  return step('guard', 'ok', { ledger, ledgerMissing: !fs.existsSync(ledger) });
}

function readHeartbeats() {
  const profilesDir = path.join(PP, 'profiles');
  let ents;
  try { ents = fs.readdirSync(profilesDir, { withFileTypes: true }).filter((d) => d.isDirectory()); }
  catch (e) { return { error: e.code === 'ENOENT' ? 'profiles-dir-missing' : 'profiles-dir-unreadable', err: e.message }; }
  const live = [];
  for (const ent of ents) {
    const entDir = path.join(profilesDir, ent.name);
    let plats;
    try { plats = fs.readdirSync(entDir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch (e) { continue; }
    for (const plat of plats) {
      const f = path.join(entDir, plat.name, '.publishing');
      let st;
      try { st = fs.statSync(f); } catch (e) { continue; }
      const ageMs = Date.now() - st.mtimeMs;
      if (ageMs > HEARTBEAT_TTL_MS) continue;
      let src = 'unknown';
      try { src = String(JSON.parse(fs.readFileSync(f, 'utf8')).src || 'unknown'); } catch (e) { /* 内容坏也按时间判 */ }
      live.push({ ent: ent.name, platform: plat.name, ageMin: Math.round(ageMs / 60000), src });
    }
  }
  return { live };
}

function checkBusy() {
  const lockDir = String(arg('lock-dir', path.join(PP, 'auth-state', 'locks')));
  let files;
  try { files = fs.readdirSync(lockDir); }
  catch (e) {
    if (e.code !== 'ENOENT') return step('busy', 'error', { code: 'lock-dir-unreadable', lockDir, err: e.message });
    files = [];
  }
  const locks = [];
  for (const f of files) {
    if (!f.endsWith('.lock')) continue;
    const lk = publock.readLock(path.join(lockDir, f));
    if (!lk || publock.isStale(lk)) continue;     // 残留锁不算（判据正本＝publock.isStale）
    locks.push(`${lk.ent}/${lk.platform}`);
  }
  const hb = readHeartbeats();
  if (hb.error) return step('busy', 'error', { code: hb.error, err: hb.err });
  // src='watch' 是窗口保活，不代表在发（同 check_publish_busy.js 的判据）
  const beating = hb.live.filter((h) => h.src !== 'watch').map((h) => `${h.ent}/${h.platform}(${h.ageMin}min,${h.src})`);
  const watching = hb.live.filter((h) => h.src === 'watch').map((h) => `${h.ent}/${h.platform}`);
  if (locks.length || beating.length) return step('busy', 'stop', { code: 'busy', locks, beating });
  return step('busy', 'ok', { locks: 0, beating: 0, watching });
}

// 两线各自的批次状态：publish=齐了可发 / create=缺了要补创作
// 1120：判据正本＝lib/ld-batch.js（篇数 30/8 只写在那里），这里只把结果落进 detail。
function lineState(line) {
  return ldBatch.state(WS, DATE, line, P.expect[line]);
}

function createTaskState() {
  const override = arg('task-state', null);
  if (override) return String(override);        // 测试/排障用；生产不传
  if (!P.createTask) return 'n/a';
  // 两代任务名都探（`-MCode` 是现役，老名只作退路）——判据正本＝lib/task-state.js，
  // 只探一个名字会在换执行器那天静默变成「永远 absent」。
  const r = taskState.probe(taskState.CREATE_TASK_NAMES, { timeout: 20000 });
  detail.createTaskProbe = { map: r.map, state: r.state, raw: r.raw, stderr: r.stderr };
  return r.state;
}

function checkAuth() {
  // 传入显式目录：判据仍是 ld_gate 那一份，只是指向本次运行的工作空间（默认＝真实仓，行为不变）
  const gateOpts = {
    inputDir: path.join(PP, 'input'),
    progressFile: path.join(PP, 'progress.json'),
    registryDir: path.join(PP, 'auth-manager', 'auth-state'),
  };
  const v = ldGate.evaluate(P.ent, 'shunqi', `ld-${MMDD}-sq`, MMDD, gateOpts);
  detail.auth = { why: v.why, verdict: v.verdict };
  if (v.verdict === 'pass') return step('auth', 'ok', { why: v.why });
  if (DRY || NO_FIX) return step('auth', 'stop', { code: 'needs-auth', why: v.why, fixed: false });
  ldGate.tryFix('shunqi', P.ent);                 // 与 ld_gate.js 同一条恢复路径，不另写一套
  const v2 = ldGate.evaluate(P.ent, 'shunqi', `ld-${MMDD}-sq`, MMDD, gateOpts);
  detail.auth.afterFix = { why: v2.why, verdict: v2.verdict };
  if (v2.verdict === 'pass') return step('auth', 'ok', { why: v2.why, fixed: true });
  return step('auth', 'stop', { code: 'needs-auth', why: v2.why, fixed: true });
}

// 社交线四平台的登录态：任务书第 0 步 B3 原本要 agent 逐个读登记簿判，
// 那是纯查表 ⇒ 搬进来（1012 起登记簿会如实反映零凭证，读到空就是真没登录态）。
const SH_PLATFORMS = ['baijiahao', 'sohu', 'zhihu', 'weixin'];
function checkShAuth() {
  const reg = path.join(PP, 'auth-manager', 'auth-state', P.ent + '.json');
  let j;
  try { j = JSON.parse(fs.readFileSync(reg, 'utf8')); }
  catch (e) {
    // 登记簿不存在＝还没有任何登录凭证（新装机也走这条），按业务态报 needs-auth 而不是 ERROR；
    // 只有「文件在但读不出来」才是真故障。
    if (e.code === 'ENOENT') j = {};
    else return step('auth-sh', 'error', { code: 'sh-registry-unreadable', err: e.message });
  }
  const rows = SH_PLATFORMS.map((p) => {
    const b = j[p] || {};
    let s;
    if (b.noCredential || !b.sessionExpiresAt) s = 'no-credential';
    else if (Number(b.sessionExpiresAt) < Date.now()) s = 'expired';
    else if (b.status && b.status !== 'authorized') s = String(b.status);
    else s = 'authorized';
    return { platform: p, state: s };
  });
  const ok = rows.filter((r) => r.state === 'authorized');
  detail.authSh = rows;
  if (!ok.length) return step('auth-sh', 'stop', { code: 'needs-auth', rows });
  return step('auth-sh', 'ok', {
    usable: ok.length,
    total: rows.length,
    dead: rows.filter((r) => r.state !== 'authorized').map((r) => r.platform),
  });
}

// 示例企业A：账号位清单 + 登记簿里的登录态（便宜的地板值；真值仍由班内 shunqi-quota 现扫）
function yunyiAccounts() {
  const entFile = path.join(PP, 'auth-manager', 'enterprises.json');
  const alFile = path.join(PP, 'auth-manager', 'enterprise-aliases.json');
  const list = JSON.parse(fs.readFileSync(entFile, 'utf8')).list || [];
  let aliases = {};
  try { aliases = JSON.parse(fs.readFileSync(alFile, 'utf8')).accounts || {}; } catch (e) { /* 别名表缺失＝只有主企业 */ }
  const main = P.ent;
  const accts = [main];
  for (const k of Object.keys(aliases)) {
    const a = aliases[k] || {};
    if (a.of === main && (a.platforms || []).includes('shunqi')) accts.push(k);
  }
  return { all: accts.filter((a) => list.includes(a) || a === main), unknown: accts.filter((a) => !list.includes(a) && a !== main) };
}

// 1102 I4：暂停账号（目标表里的 paused:true）必须有机器硬闸。
// 为什么：示例企业A2 是老板点名留给技术测试的号（1102 起 paused:true，但 product/news 数字还留着
//   16/9）。判据原来只写在任务书里，而任务书的继续条件正是 `accounts=5`——preflight 照旧
//   报 5 个账号、模型漏读第 1 节就会给它发稿。开关的唯一读法在 lib/shunqi-target，
//   与 run-shunqi-account 同一份实现（两份各读一次＝迟早一处生效一处不生效）。
const shunqiTarget = require('../lib/shunqi-target');

function checkYunyiAccounts() {
  let a;
  try { a = yunyiAccounts(); }
  catch (e) { return step('accounts', 'error', { code: 'accounts-unreadable', err: e.message }); }

  const pausedSet = shunqiTarget.pausedSet(WS);
  const skipFile = (acct) => path.join(TMP, 'skip-' + acct + '.txt');
  // 暂停账号仍列在 rows 里（看得见它被暂停），但既不算 runnable 也不算 skipped。
  const rows = a.all.map((acct) => {
    const skipped = fs.existsSync(skipFile(acct));
    const paused = pausedSet.has(acct);
    let auth = 'unknown';
    const reg = path.join(PP, 'auth-manager', 'auth-state', acct + '.json');
    try {
      const blk = JSON.parse(fs.readFileSync(reg, 'utf8')).shunqi || {};
      if (blk.noCredential || !blk.sessionExpiresAt) auth = 'no-credential';
      else if (Number(blk.sessionExpiresAt) < Date.now()) auth = 'expired';
      else auth = 'authorized';
    } catch (e) { auth = 'no-registry'; }
    return { acct, auth, skipped, paused };
  });
  const runnable = rows.filter((r) => !r.skipped && !r.paused);
  detail.accounts = rows;
  if (!runnable.length) return step('accounts', 'stop', { code: 'all-accounts-skipped', rows });
  return step('accounts', 'ok', {
    total: rows.length,
    runnable: runnable.length,
    skipped: rows.filter((r) => r.skipped).map((r) => r.acct),
    paused: rows.filter((r) => r.paused).map((r) => r.acct),
    authorized: runnable.filter((r) => r.auth === 'authorized').length,
  });
}

// ─────────────────────────────────────────────────────────── 06:00 主发布班（--profile daily）
// 为什么单独一段：06:00 正文体积不小（现算＝跑 check_cron_prompt_contracts.py 看末行），而它开头那两节（第零步、第零·五步）里**没有一条需要模型**——
// 跳过日/今日已跑/残锁/9876 在听没/哪张授权卡不是 authorized，全是确定值。搬进这里以后，
// agent 从「十几轮」变成「读一行」。
//
// 残锁让路：动作仍由 park-stale-locks.js 做（同一判据 publock.isStale、同一命名），
// 这里只是顺手跑掉——本机安全删除守卫必拦 unlink，每轮跑完必留残锁，让 agent 为它再花一轮不值。
function parkStale() {
  const lockDir = String(arg('lock-dir', path.join(PP, 'auth-state', 'locks')));
  let stale = 0;
  try {
    for (const f of fs.readdirSync(lockDir)) {
      if (!f.endsWith('.lock')) continue;
      const lk = publock.readLock(path.join(lockDir, f));
      // 与 park-stale-locks.js 同一取舍：读不出来的坏锁也算残留（否则它永远躺在那儿）
      if (!lk || publock.isStale(lk)) stale++;
    }
  } catch (e) {
    if (e.code !== 'ENOENT') return step('park', 'error', { code: 'lock-dir-unreadable', lockDir, err: e.message });
  }
  if (!stale) return step('park', 'ok', { parked: 0, stale: 0 });
  if (DRY || flag('no-park')) return step('park', 'ok', { parked: 0, stale, dry: true });
  const { spawnSync } = require('child_process');
  const r = spawnSync(
    process.execPath,
    [path.join(__dirname, 'park-stale-locks.js'), '--apply', '--lock-dir', lockDir],
    { encoding: 'utf8', timeout: 30000 }
  );
  if (r.status !== 0) {
    return step('park', 'error', { code: 'park-failed', stale, err: String(r.stderr || r.stdout || '').trim().slice(0, 160) });
  }
  return step('park', 'ok', { parked: stale, stale });
}

// 本批**真要用**的平台。⚠ 只收示例企业A那 7 个（合起来 17 篇）：示例企业B 10-08 起自媒体侧整块停做、
// 示例企业D只走 GEO（wsy_geo，不经 9876）⇒ 这两家的卡不参与判定，否则「unauthorized」全是噪声
// （首版把 15 张卡全列，示例企业A 6 张、示例企业B 12 张，一行 300 字）。
// ⚠ 篇数映射**不写在这里**：篇数正本在正文【二】节，这里只回答「哪几个平台现在发不出去」。
const BOARD_PLATFORMS = {
  示例企业A: ['weixin', 'csdn', 'sohu', 'baijiahao', 'toutiao', 'zhihu', 'kuaishou'],
};

const EXPIRING_DAYS = 3;   // 与正文第零·五步③「距到期 ≤3 天要在报告里写预警」同值

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('http-' + res.status);
  return res.json();
}

// 9876 授权卡摘要：只折算**卡片上的确定值**，不在这里做任何探测
// （1023 口径：卡片 status 可能是上次检测的旧值 ⇒ 非 authorized 的平台由正文再单平台实测一次）
function summariseBoard(snap) {
  const rows = [];
  const bad = [];
  const expiring = [];
  const now = Date.now();
  for (const ent of Object.keys(BOARD_PLATFORMS)) {
    const cards = (snap[ent] || {}).cards || {};
    const badEnt = [];
    for (const plat of BOARD_PLATFORMS[ent]) {
      const o = cards[plat];
      // 缺卡 ≠ 掉登录态：可能是这版 /api/status 没给（旧库/新平台），照样报出来让人看一眼
      if (!o) { rows.push({ ent, plat, state: 'no-card' }); badEnt.push(`${plat}(no-card)`); continue; }
      // 1028：客户机承接的平台在公司机只读，不算「本机待授权」
      if (o.client && o.client.machine) { rows.push({ ent, plat, state: 'client-owned', machine: o.client.machine }); continue; }
      const exp = o.expiry || {};
      const at = Number(exp.at) || null;
      let state = String(o.status || 'unknown');
      // 1028：longTerm=true 时 expiry.at 只是评估窗，不作到期判据
      if (state === 'authorized' && at && at < now && exp.longTerm !== true) state = 'expired';
      if (state !== 'authorized') badEnt.push(`${plat}(${state})`);
      else if (at) {
        const days = (at - now) / 86400e3;
        if (days <= EXPIRING_DAYS) expiring.push(`${ent}:${plat}(${Math.floor(days)}d)`);
      }
      rows.push({ ent, plat, state, at });
    }
    bad.push(`${ent}+${badEnt.length ? badEnt.join(',') : 'ok'}`);
  }
  return { rows, bad, expiring };
}

async function checkBoard() {
  const snapFile = arg('board-file', null);
  const base = String(arg('board', 'http://127.0.0.1:9876'));
  const snap = {};
  if (snapFile) {
    try { Object.assign(snap, JSON.parse(fs.readFileSync(String(snapFile), 'utf8'))); }
    catch (e) { return step('board', 'error', { code: 'board-snapshot-unreadable', file: String(snapFile), err: e.message }); }
  } else {
    // 先判「有没有在听」：没在听时后面每家企业都会失败，先报一条清楚的
    try { await fetchJson(base + '/api/status'); }
    catch (e) { return step('board', 'stop', { code: '9876-down', base, err: e.message }); }
    for (const ent of Object.keys(BOARD_PLATFORMS)) {
      try { snap[ent] = await fetchJson(base + '/api/status?enterprise=' + encodeURIComponent(ent)); }
      catch (e) { return step('board', 'error', { code: 'board-status-unreadable', ent, err: e.message }); }
    }
  }
  const s = summariseBoard(snap);
  detail.board = s.rows;
  return step('board', 'ok', { bad: s.bad, expiring: s.expiring, cards: s.rows.length });
}

// ─────────────────────────────────────────────────────────── 告警行（与 12:30 巡检同格式）
// 巡检按行首日期 + NEEDS-AUTH/PARTIAL/COMPLETE 解析，所以字段顺序保持与 ld_gate.js 一致。
function emitAlert(code, why, platform, batch) {
  if (DRY) return;
  const ts = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  const line = `${ts} NEEDS-AUTH batch=${batch || ''} platform=${platform || 'shunqi'} ent=${P.ent} 原因=preflight(${profileName}):${code}:${why}_自动重登已试_人工兜底=代登录刷新会话后由下一哨自动续跑`;
  try {
    fs.mkdirSync(TMP, { recursive: true });
    fs.appendFileSync(path.join(TMP, 'opencode_channel_alerts.log'), line + '\n', 'utf8');
  } catch (e) { /* 告警写不进去不该改变本次判据的结论，但要落在快照里 */ detail.alertError = e.message; }
}

// ─────────────────────────────────────────────────────────── 主流程
function finish(line, code) {
  detail.verdict = line;
  detail.exitCode = code;
  detail.finishedAt = new Date().toISOString();
  try {
    fs.mkdirSync(TMP, { recursive: true });
    fs.writeFileSync(path.join(TMP, `preflight-${profileName}-${DATE}.json`), JSON.stringify(detail, null, 1), 'utf8');
  } catch (e) { /* 快照写不了不影响一行输出 */ }
  if (AS_JSON) console.log(JSON.stringify(detail, null, 1));
  else console.log(line);
  process.exit(code);
}

function stopWith(code, extraKv) {
  const kvStr = Object.keys(extraKv || {}).map((k) => `${k}=${extraKv[k]}`).join(' ');
  finish(`STOP:${code}${kvStr ? ' ' + kvStr : ''}`, 1);
}
function errorWith(code, msg) { finish(`ERROR:${code}${msg ? ' ' + String(msg).replace(/\s+/g, '_').slice(0, 160) : ''}`, 2); }

// 三段公共闸，任何一条不过就直接结束（顺序＝代价从低到高）
// 注意：step() 对 ok 也返回对象（要带 total/runnable 这类值），所以不能用真值判断，
// 必须看 verdict —— 否则每个班都会以 ERROR:undefined 结束（本文件首版就踩了）。
const isBad = (r) => !!r && (r.verdict === 'stop' || r.verdict === 'error');

async function main() {
  const r1 = checkRole();
  if (isBad(r1)) { if (r1.verdict === 'stop') stopWith(r1.code, { role: r1.role, source: r1.source }); errorWith(r1.code, r1.err); }

  const r2 = checkSkip();
  if (isBad(r2)) { if (r2.verdict === 'stop') stopWith(r2.code); errorWith(r2.code, r2.err); }

  const r3 = checkGuard();
  if (isBad(r3)) { if (r3.verdict === 'stop') stopWith(r3.code, { by: r3.by }); errorWith(r3.code, r3.err); }

  if (profileName === 'daily') {
    const rp = parkStale();
    if (rp.verdict === 'error') errorWith(rp.code, rp.err);
    kv.parked = rp.parked;
    const rb = await checkBoard();
    if (rb.verdict === 'stop') stopWith(rb.code, { board: String(rb.err || '').replace(/\s+/g, '_').slice(0, 80) });
    if (rb.verdict === 'error') errorWith(rb.code, rb.err);
    kv.board = 'up';
    // auth= 里 `+` 后面不是 ok 的平台＝卡片状态非 authorized（正文据此单平台实测、按平台调篇数）
    kv.auth = rb.bad.join(';');
    if (rb.expiring.length) kv.exp = rb.expiring.join(';');
    finish(`RUN ${Object.keys(kv).map((k) => `${k}=${kv[k]}`).join(' ')}`, 0);
  }

  if (profileName === 'yunyi') {
    const r4 = checkYunyiAccounts();
    if (isBad(r4)) { if (r4.verdict === 'stop') stopWith(r4.code); errorWith(r4.code, r4.err); }
    const r5 = checkBusy();
    if (isBad(r5)) { if (r5.verdict === 'stop') stopWith('busy', { locks: r5.locks.length, beating: r5.beating.length }); errorWith(r5.code, r5.err); }
    kv.accounts = r4.runnable;
    kv.skipped = r4.skipped.length;
    // paused= 是给任务書的硬信号：它非 0 时「accounts + paused」才是全量账号数。
    kv.paused = r4.paused.length;
    kv.authorized = r4.authorized;
    finish(`RUN ${Object.keys(kv).map((k) => `${k}=${kv[k]}`).join(' ')}`, 0);
  }

  // 示例企业D两班
  const states = {};
  let createNeeded = false;
  for (const ln of P.lines) {
    states[ln] = lineState(ln);
    if (states[ln].state === 'create') createNeeded = true;
  }
  detail.batches = states;

  if (profileName === 'ld-create') {
    // 创作班幂等：两批都齐 ⇒ 今天不用再写（任务书「两份都已存在且长度对＝直接退出」）
    if (!createNeeded) stopWith('batch-exists', { sq: `${states.sq.len}/${states.sq.want}`, sh: `${states.sh.len}/${states.sh.want}` });
    const rb = checkBusy();
    if (isBad(rb)) { if (rb.verdict === 'stop') stopWith('busy', { locks: rb.locks.length, beating: rb.beating.length }); errorWith(rb.code, rb.err); }
    const ready = P.lines.filter((l) => states[l].state === 'create').map((l) => `${l}:${states[l].err || states[l].len + '/' + states[l].want}`);
    finish(`RUN ready=${ready.join(',') || 'none'}`, 0);
  }

  // ld-publish
  if (createNeeded) {
    const ts = createTaskState();
    detail.createTask = ts;
    if (ts === 'running') stopWith('create-inprogress', { task: taskState.CREATE_TASK_NAMES.join('|') });
    // fail-closed：只要不是明确的 idle/absent，就当判不出来 —— 猜成 idle 会让发布班与创作班撞车
    if (ts !== 'idle' && ts !== 'absent') errorWith('create-task-unreadable', `${ts} tasks=${taskState.CREATE_TASK_NAMES.join('|')}`);
  }
  {
    const rb = checkBusy();
    // 忙 = 让路（正常业务态），交给下一哨
    if (isBad(rb)) { if (rb.verdict === 'stop') stopWith('busy', { locks: rb.locks.length, beating: rb.beating.length }); errorWith(rb.code, rb.err); }
  }
  // 顺企线登录态只在「有东西要发」时才判（批次齐了才谈得上够不够）
  let sqState = states.sq.state;
  if (sqState === 'publish') {
    const ra = checkAuth();
    if (ra.code === 'needs-auth') { sqState = 'stop:auth'; emitAlert('needs-auth', ra.why, 'shunqi', `ld-${MMDD}-sq`); }
    else if (ra.code) errorWith(ra.code, ra.err);
  }
  // 社交线四平台：只要还有平台能发就照发（边界条「剩几个发几个」）；四个全死才算停线。
  // 只在批次已齐（今天真要发）时才判 —— 批次还缺的话先让创作班把稿写出来再说。
  let shState = states.sh.state;
  if (shState === 'publish') {
    const rs = checkShAuth();
    if (rs.verdict === 'stop') { shState = 'stop:auth'; emitAlert('needs-auth', 'social:all-4-platforms-dead', 'baijiahao/sohu/zhihu/weixin', `ld-${MMDD}-sh`); }
    else if (rs.verdict === 'error') errorWith(rs.code, rs.err);
  }

  const seg = { sq: sqState === 'create' ? 'create' : sqState, sh: shState };
  const runnable = Object.keys(seg).filter((k) => seg[k] === 'publish' || seg[k] === 'create');
  if (!runnable.length) stopWith('all-lines-stopped', seg);
  finish(`RUN ${Object.keys(seg).map((k) => `${k}=${seg[k]}`).join(' ')}`, 0);
}

main().catch((e) => errorWith('internal', e && e.message ? e.message : String(e)));
