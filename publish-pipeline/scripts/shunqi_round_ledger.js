#!/usr/bin/env node
// shunqi_round_ledger.js —— 一轮顺企班收尾时记台账，**由脚本判 complete / partial**。
//
// ── 为什么要有（1102 事故）──────────────────────────────────────────────
// 1102 15:22 那轮把「本轮 40 篇发完」记成了台账的 complete。第 0 步的判据是
// 「同日 complete ⇒ 整班停」，于是 16:05 下一轮一开工就被 STOP:already-complete
// 挡回去，当天卡在 117/310 不再发——**把「一轮结束」当成了「一天结束」**。
// 根因不是模型粗心，是任务书让模型自己挑状态：同一句话里「全部账号处理完」既可
// 读成「这一轮」，也可读成「今天」。凡是「模型每次都要自己算一遍」的判据，迟早
// 会在某一轮算反；所以把判断搬进这里，任务书只负责调用。
//
// ── 判据（唯一实现，别在任务书里复制）──────────────────────────────────
// 剩余 = Σ 参与账号 max(0, 目标 − 已发)
//   目标 = example_a-shunqi-daily-target.json 的 product+news（paused:true 的账号不计）
//   已发 = progress.json 里今天 `*yy<YYMMDD>*shunqi*` 且 status=done 的条数（按账号前缀分）
// 剩余 ≤ 0 ⇒ complete（今天真发满了）；否则 partial（partial 不挡下一轮）。
// 额度/图池/时间封顶这类「今天就是发不动了」的情况，用 --force-complete 显式声明。
//
// 用法：
//   node publish-pipeline/scripts/shunqi_round_ledger.js [--date 2026-11-02|20261102] [--round 4] [--dry-run] [--force-complete --reason "图池 106 篇/账号"]
//   node publish-pipeline/scripts/shunqi_round_ledger.js --date <日期> --check [--fix-mismatch]
//     --check          只读自查：台账写 complete 但按目标还差 N 篇 ⇒ 打印 MISMATCH 并退 2
//     --fix-mismatch   连着 --check 用：把这种误记自动改回 partial（sq_daily_run.js 起班前调用，
//                      必须排在 preflight 之前，否则 preflight 先读到 complete 就停班了）
//   node publish-pipeline/scripts/shunqi_round_ledger.js --selftest
//     正反自测（临时目录里的假工作空间，不动真账本）：证明 --check 能红、--fix-mismatch
//     只在「台账 complete 且还差篇数」时动手、暂停账号的稿子不进分子分母。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TARGET = path.join(ROOT, 'publish-pipeline', 'cron', 'example_a-shunqi-daily-target.json');
const PROGRESS = path.join(ROOT, 'publish-pipeline', 'progress.json');
const LEDGER = path.join(ROOT, 'publish-pipeline', 'auth-state', 'shunqi-matrix-0430-ledger.json');
const GUARD = path.join(ROOT, 'publish-pipeline', 'scripts', 'daily_run_guard.js');
// 1102 I5：目标/已发/剩余的算法搬进 lib/shunqi-progress.js —— 交付底账现在也读同一份判据，
// 两处各算一遍必然漂（记账说 139/310、底账说 0/0 就是这么来的）。
const sp = require('../lib/shunqi-progress');
const CUSTOMER = '示例企业A';

const argv = process.argv.slice(2);
const has = (n) => argv.includes(n);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
// 1116 加：未知参数当场拒。根因＝旧版把任何不认识的参数都当「没写」，于是 `--show`（本脚本根本没有
// 这个分支）被解读成「不带 --check 的记账」，**静默把当日封顶行改写成 partial**、封顶标记被冲掉，
// 下一哨就会白起一轮。凡是「拼错参数＝静默改账」的入口，都不该存在。
const KNOWN = new Set(['--date', '--round', '--reason', '--dry-run', '--check', '--fix-mismatch', '--force-complete', '--selftest']);
const unknown = argv.filter((a) => a.startsWith('--') && !KNOWN.has(a));
if (unknown.length) {
  console.error('ERROR: 不认识的参数 ' + unknown.join(' ') + '（只认 ' + [...KNOWN].join(' ') + '）');
  process.exit(2);
}
const pad = (n) => String(n).padStart(2, '0');
const today = (() => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; })();
let date = arg('--date', today);
// 1113 修：任务书守护 1 与收尾记账的命令模板写的是紧凑 --date <YYYYMMDD>，而台账行与
// daily_run_guard.okDate 都是 ISO。此前这里按原串比较 ⇒ 两个静默症状：
//   ① --check 读不到当日行，封顶日的 CLOSED 被误报成 ledger=none（1113 08:35 班撞上）；
//   ② mark 抛「日期不合法」，按模板跑的收尾记账会直接失败。
// 入口归一后两种写法同一天（口径与 preflight.js 的 8 位归一一致）。
if (/^\d{8}$/.test(date)) date = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
const round = arg('--round', '');
const reason = arg('--reason', '');
const DRY = has('--dry-run');

let selftestFailed = false;
if (has('--selftest')) { selftest(); process.exit(selftestFailed ? 1 : 0); }

// ── 自测：在临时目录搭一个最小工作空间，把每条分支都逼出来（含反向对照）─────────
// 为什么值得写：1102 那类事故的共同点是「判据从不判负」——脚本天天打 OK，谁也不知道
// 它在该红的时候到底会不会红。这里每条断言都配一个必须红的例子。
function selftest() {
  const TMP = path.join(os.tmpdir(), 'shunqi-round-ledger-selftest-' + process.pid);
  const PP = path.join(TMP, 'publish-pipeline');
  const RL = path.join(PP, 'scripts', 'shunqi_round_ledger.js');
  const LG = path.join(PP, 'auth-state', 'shunqi-matrix-0430-ledger.json');
  const D = '2026-10-30';
  // ⚠ 日期必须**不是今天**：1102 I2-4a 那次「修账说修好了、其实写错了天」就是靠这个藏住的——
  //   mark 不带日期时 partial 写到今天，而夹具若拿今天当 D，读哪一行都是 partial，照样 PASS。
  //   这里用过去的日期，并且断言**逐行按 date 取**，改错天立刻红。

  const writeJson = (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 1), 'utf8');
  function reset() {
    fs.rmSync(TMP, { recursive: true, force: true });
    for (const d of ['scripts', 'cron', 'auth-state', 'lib']) fs.mkdirSync(path.join(PP, d), { recursive: true });
    fs.copyFileSync(__filename, RL);
    fs.copyFileSync(GUARD, path.join(PP, 'scripts', 'daily_run_guard.js'));
    // daily_run_guard 1102 起 require('../lib/file-lock')，假工作空间也得有这份依赖，
    // 否则 mark 直接 MODULE_NOT_FOUND 退 1（夹具会误报成「修账失败」）。
    fs.copyFileSync(path.join(__dirname, '..', 'lib', 'file-lock.js'), path.join(PP, 'lib', 'file-lock.js'));
    // 1102 I5：目标/已发/剩余的算法搬进 lib/shunqi-progress.js（记账与底账共用），
    // 假工作空间也得带这份依赖，否则 selftest 全红在 MODULE_NOT_FOUND 上。
    fs.copyFileSync(path.join(__dirname, '..', 'lib', 'shunqi-progress.js'), path.join(PP, 'lib', 'shunqi-progress.js'));
    writeJson(path.join(PP, 'cron', 'example_a-shunqi-daily-target.json'), {
      // 示例企业A2 ＝ 真实形态：paused:true，但 product/news 还留在 16/9（老板只叫停发、
      // 没人保证顺手把数字清零）⇒ 判据必须靠 paused 这个开关，不能靠数字为 0。
      accounts: {
        '示例企业A': { product: 2, news: 1 },
        '示例企业A1': { product: 2, news: 1 },
        '示例企业A2': { product: 16, news: 9, paused: true },
      },
    });
  }
  // done(n)：前 3 篇记示例企业A，其余记示例企业A1；示例企业A2 的稿子用 donePaused 单独加
  const YMD = 'yy' + D.replace(/-/g, '').slice(2);      // 进度键里的日期段必须跟着 D 走
  function setProgress(n, paused) {
    const j = {};
    for (let i = 0; i < n; i++) j[(i < 3 ? '示例企业A' : '示例企业A1') + ':' + YMD + '-shunqi-x' + i + ':shunqi'] = { status: 'done' };
    for (let i = 0; i < (paused || 0); i++) j['示例企业A2:' + YMD + '-shunqi-p' + i + ':shunqi'] = { status: 'done' };
    writeJson(path.join(PP, 'progress.json'), j);
  }
  function setLedger(status, customer, note) {
    writeJson(LG, { runs: [{ date: D, customer: customer || '示例企业A', status, note: note || 'selftest', at: '2026/11/2 10:00:00' }] });
  }
  const run = (...args) => {
    const r = spawnSync(process.execPath, [RL].concat(args), { encoding: 'utf8' });
    return { code: r.status, out: String((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/)[0] || '' };
  };
  // 逐行按 (date, customer) 取：这样「partial 写到今天」不会被当成「历史行修好了」。
  const rowFor = (customer) => {
    const rows = (JSON.parse(fs.readFileSync(LG, 'utf8')).runs || [])
      .filter((r) => r.date === D && (!customer || r.customer === customer));
    return rows.pop() || null;
  };
  const lastLedger = (customer) => { const r = rowFor(customer); return r ? r.status : 'MISSING'; };

  function check(name, got, wantCode, wantText) {
    const okCode = got.code === wantCode;
    const okText = !wantText || got.out.includes(wantText);
    const pass = okCode && okText;
    if (!pass) selftestFailed = true;
    console.log(`${pass ? 'PASS' : 'FAIL'} [${got.code}] ${name}`);
    console.log(`       ${got.out}`);
    if (!pass) console.log(`       期望 code=${wantCode}${wantText ? ' 且含「' + wantText + '」' : ''}`);
  }

  // 1. 该红的：台账写今天跑完了，实际还差 4 篇 ⇒ MISMATCH 退 2
  reset(); setProgress(2); setLedger('complete');
  check('complete 但还差 4 篇 ⇒ MISMATCH 退 2', run('--date', D, '--check'), 2, 'MISMATCH');

  // 2. 不该红的：partial + 还差 4 篇是正常态 ⇒ OK 退 0
  reset(); setProgress(2); setLedger('partial');
  check('partial 且还差 4 篇 ⇒ OK 退 0', run('--date', D, '--check'), 0, ' OK');

  // 3. 不该红的：真发满了 + complete ⇒ OK 退 0
  reset(); setProgress(6); setLedger('complete');
  check('发满 + complete ⇒ OK 退 0', run('--date', D, '--check'), 0, ' OK');

  // 4. 记账判据：发满了即使台账是 partial，记账也该判 complete
  reset(); setProgress(6); setLedger('partial');
  check('发满 + partial ⇒ 记账判 complete', run('--date', D, '--dry-run'), 0, 'status=complete');

  // 5. 修复：complete + 还差 4 篇 + --fix-mismatch ⇒ 自动改回 partial 并退 0
  reset(); setProgress(2); setLedger('complete');
  const fixed = run('--date', D, '--check', '--fix-mismatch');
  const after = lastLedger();
  check('complete 且还差 4 篇 + --fix-mismatch ⇒ 改回 partial 退 0（台账现为 ' + after + '）', fixed, 0, 'FIXED->partial');
  if (after !== 'partial') { selftestFailed = true; console.log('FAIL 修复后台账仍是 ' + after); }

  // 6. 反向对照：配对不上的情况一律别动台账（否则等于把 complete 全废了）
  reset(); setProgress(6); setLedger('complete');
  const keep = run('--date', D, '--check', '--fix-mismatch');
  const after2 = lastLedger();
  check('发满 + complete + --fix-mismatch ⇒ OK 退 0', keep, 0, ' OK');
  if (after2 !== 'complete') { selftestFailed = true; console.log('FAIL 不该动台账，现在成了 ' + after2); }

  // 7. 暂停账号：目标还写着 16/9、稿子也有 5 篇 done，但一个都不该进分子分母
  reset(); setProgress(0, 5); setLedger('partial');
  check('暂停账号（目标仍 16/9 + 5 篇 done）整体不计 ⇒ remaining=6', run('--date', D, '--check'), 0, 'remaining=6');

  // 8. all 行拦住具名客户：误记落在 all 行上时，修也必须修 all 那一行
  //    （只把本客户那行改成 partial＝"界面说改好了，闸还拦"，比不改更骗人）
  reset(); setProgress(2); setLedger('complete', 'all');
  const allFix = run('--date', D, '--check', '--fix-mismatch');
  const after8 = rowFor('all');
  check('all 行误记 complete + --fix-mismatch ⇒ 退 0', allFix, 0, 'FIXED->partial');
  if (!(after8 && after8.customer === 'all' && after8.status === 'partial')) {
    selftestFailed = true;
    console.log('FAIL all 行没被改（现在 ' + JSON.stringify(after8) + '）——闸还拦得住，等于没修');
  }

  // 9. 封顶日：complete + 还差篇数 + 备注带「封顶」⇒ 是「今天真发不动了」，不是误记，
  //    --check 必须放行且 --fix-mismatch 不许改（否则每小时白起一轮）
  reset(); setProgress(2); setLedger('complete', null, '本轮记 complete（r6）：累计 2/6，剩余 4（封顶：图池 106 篇/账号）');
  const capped = run('--date', D, '--check', '--fix-mismatch');
  const after9 = lastLedger();
  check('封顶日 complete + --fix-mismatch ⇒ CLOSED 放行、台账不动', capped, 0, 'CLOSED');
  if (after9 !== 'complete') { selftestFailed = true; console.log('FAIL 封顶日被改成 ' + after9 + '，下一哨会白起一轮'); }

  // 10. 封顶必须给出原因：不给 --reason 的 --force-complete 直接拒（否则「封顶」会变成
  //    随手一写的逃口，和「误记 complete」长得一模一样）
  reset(); setProgress(2); setLedger('partial');
  check('--force-complete 不给 --reason ⇒ 退 2', run('--date', D, '--force-complete'), 2, '--reason');

  // 11. 同日 all 与具名行都误记 complete ⇒ 两行都得改（只改一行＝闸还拦得住）
  reset(); setProgress(2);
  writeJson(LG, { runs: [
    { date: D, customer: 'all', status: 'complete', note: 'selftest', at: '2026/10/30 10:00:00' },
    { date: D, customer: '示例企业A', status: 'complete', note: 'selftest', at: '2026/10/30 10:05:00' },
  ] });
  const both = run('--date', D, '--check', '--fix-mismatch');
  check('all + 具名两行都误记 ⇒ 两行一起改 partial', both, 0, 'rows=all+示例企业A');
  for (const who of ['all', '示例企业A']) {
    const r = rowFor(who);
    if (!r || r.status !== 'partial') { selftestFailed = true; console.log('FAIL ' + who + ' 行仍是 ' + (r ? r.status : '缺失')); }
  }

  // 12. 修账必须落在 --date 那一天：mark 漏日期时 partial 会写到今天（历史行仍 complete，
  //    脚本却打 FIXED->partial 退 0）——所以判据是「台账里不许出现别的日期行」。
  //    这里用 all 行：它在旧实现里本来就会被改，好让 4a 不被 4b 挡住而单独暴露。
  reset(); setProgress(2); setLedger('complete', 'all');
  run('--date', D, '--check', '--fix-mismatch');
  const stray = (JSON.parse(fs.readFileSync(LG, 'utf8')).runs || []).filter((r) => r.date !== D);
  if (stray.length) {
    selftestFailed = true;
    console.log('FAIL 修账写到了别的日期：' + JSON.stringify(stray.map((r) => r.date + ':' + r.customer)));
  } else {
    console.log('PASS [0] 修账只写 --date 那一天（台账里没有别的日期行）');
  }

  // 13. 1113 紧凑日期：夜间班任务书的守护 1 与收尾命令都用 --date 20261113 形态；旧实现按
  //    原串比较台账行 ⇒ ①封顶行读不见（ledger=none），②guard mark 被 okDate 拒「日期不合法」。
  //    两个症状各配一条必红断言（改回原串比较即红）。
  const DC = D.replace(/-/g, '');
  reset(); setProgress(2); setLedger('complete', null, '本轮记 complete（r6）：累计 2/6，剩余 4（封顶：图池 106 篇/账号）');
  const cappedC = run('--date', DC, '--check', '--fix-mismatch');
  check('紧凑日期封顶日 --check ⇒ 仍见当日行 CLOSED（不是 ledger=none）', cappedC, 0, 'CLOSED');
  reset(); setProgress(2); setLedger('partial');
  const markC = run('--date', DC, '--round', '7');
  check('紧凑日期 --round 记账 ⇒ LEDGER 退 0（旧实现 mark 抛日期不合法、退码非 0）', markC, 0, 'rc=0');
  const row13 = rowFor('示例企业A');
  if (!(row13 && row13.date === D)) { selftestFailed = true; console.log('FAIL 紧凑日期记账后台账没有 ISO 当日行（D=' + D + ' 实际 ' + (row13 ? row13.date : '无行') + '）'); }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(selftestFailed ? '\n结果：有 FAIL（上面的判据不可信，先修再上机）' : '\n结果：全部 PASS');
}

function readJson(p, what) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { console.error(`ERROR: 读不到 ${what} -> ${p}（${e.message}）`); process.exit(2); }
}

const target = readJson(TARGET, '当日目标');
const progress = readJson(PROGRESS, '进度');

const sum = sp.summarize(target, progress, date);
if (!sum.accounts.length) { console.error('ERROR: 目标表里没有参与账号（全 paused？）'); process.exit(2); }
const tgt = sum.planned;
const done = sum.done;
const remaining = sum.remaining;
const doneOther = sum.doneOther;
const detail = sum.detail.map((d) => `${d.account} ${d.done}/${d.target}`);

// 台账现状（只读）：班前自查「是不是被上一轮的 complete 锁死了」。
// 1102 事故：15:22 记成 complete，16:05 一开工就被 STOP:already-complete 挡回。
// 判据＝两份数对齐：台账说 complete，就必須 remaining=0；对不上就是误记。
// ⚠ 拦人的那一行未必是本客户的：daily_run_guard.js 里 `all` 行会拦任何具名客户查询，
//   所以修的时候得改**真正拦人的那一行**，否则改完还是被拦（改了却不动，比不改更骗人）。
let ledgerStatus = 'none';
let ledgerNote = '';
let ledgerRow = CUSTOMER;
let allRow = null;
let ownRow = null;
try {
  const led = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  const rows = (led.runs || []).filter((r) => r.date === date && (r.customer === CUSTOMER || r.customer === 'all'));
  allRow = rows.filter((r) => r.customer === 'all').pop();
  ownRow = rows.filter((r) => r.customer === CUSTOMER).pop();
  const pick = allRow && allRow.status === 'complete' ? allRow : (ownRow || allRow);
  if (pick) {
    ledgerStatus = pick.status || 'unknown';
    ledgerNote = String(pick.note || '');
    ledgerRow = pick.customer === 'all' ? 'all' : CUSTOMER;
  }
} catch (_) { ledgerStatus = 'unreadable'; }

// 台账 complete 但还差篇数，有两种可能：①上一轮把「本轮发完」误记成「今天发完」（要改回来）；
// ②今天确实封顶了（额度/图池/时间），收尾时用 --force-complete --reason 明确声明过（别动）。
// 两者都长成 complete + remaining>0，只能靠备注里的「封顶」标记区分——这就是那个标记存在的理由。
const closed = ledgerStatus === 'complete' && /封顶/.test(ledgerNote);

// --force-complete 必须带 --reason：只有「额度/图池/时间」真封顶才允许提前收工。
// 这个原因会写进台账备注，并被 --check 认出来（见下面 CLOSED 分支）——否则起班前的自查
// 会把「封顶」当成「误记」改回 partial，于是当天每小时白起一轮、白烧 token。
if (has('--force-complete') && !reason) {
  console.error('ERROR: --force-complete 需要 --reason 说明封顶原因（额度/图池/时间 + 具体数字）');
  process.exit(2);
}
const status = has('--force-complete') ? 'complete' : (remaining <= 0 ? 'complete' : 'partial');
const note = `本轮记 ${status}${round ? '（r' + round + '）' : ''}：累计 ${done}/${tgt}，剩余 ${remaining}`
  + (status === 'complete' && reason ? `（封顶：${reason}）` : '')
  + (doneOther ? `；另有暂停账号 ${doneOther} 篇不计入` : '');

// --check：班前自查用。台账 complete 但还差篇数 ⇒ 退 2（判据自相矛盾，人能看见）。
// --fix-mismatch：连着 --check 用时，把这种「台账说跑完了、其实还差 N 篇」的误记自动改回 partial，
//   免得像 1102 那样一轮的误记把一整天锁死（sq_daily_run.js 起班前会调它）。
if (has('--check')) {
  const mismatch = ledgerStatus === 'complete' && remaining > 0 && !closed;
  const tag = ledgerRow === 'all' ? 'complete[all]' : ledgerStatus;
  if (closed) {
    console.log(`CHECK ledger=${tag} remaining=${remaining} CLOSED（今天已封顶，别再起班） OK`);
    process.exit(0);
  }
  if (mismatch && has('--fix-mismatch')) {
    const fixNote = `班前自查：台账误记 complete，按目标还差 ${remaining} 篇，已自动改回 partial`;
    // 1102 P0：① mark 必须带日期（旧实现不带 → partial 写到今天，历史日仍 complete，退 0 却没用）；
    //          ② 拦人的行可能是 all、也可能是本客户具名行，两行都要改。
    const targets = [];
    if (allRow && allRow.status === 'complete') targets.push('all');
    if (ownRow && ownRow.status === 'complete' && CUSTOMER !== 'all') targets.push(CUSTOMER);
    let rc = 0;
    for (const who of targets) {
      const fx = spawnSync(process.execPath, [GUARD, 'mark', date, '--status', 'partial', '--customer', who, '--note', fixNote, '--ledger', LEDGER], { encoding: 'utf8' });
      if (fx.status !== 0) {
        rc = fx.status || 2;
        console.error('  mark(' + who + ') 失败：' + String((fx.stdout || '') + (fx.stderr || '')).trim().slice(-200));
      }
    }
    // 复验以磁盘为准：还有会拦本次查询的 complete 行就算没修好（别拿 mark 的退码自证）。
    let still = 0;
    try {
      const j2 = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
      still = (j2.runs || []).filter((r) => r.date === date && r.status === 'complete'
        && (r.customer === CUSTOMER || r.customer === 'all')).length;
    } catch (_) { still = 1; }
    if (still) rc = rc || 2;
    console.log(`CHECK ledger=${tag} remaining=${remaining} FIXED->partial rows=${targets.join('+') || 'none'} rc=${rc}${still ? ' STILL-BLOCKED' : ''}`);
    process.exit(rc ? 2 : 0);
  }
  console.log(`CHECK ledger=${tag} remaining=${remaining}`
    + (mismatch ? ` MISMATCH（台账写今天跑完了，按目标还差 ${remaining} 篇）` : ' OK'));
  process.exit(mismatch ? 2 : 0);
}

if (DRY) {
  console.log(`DRY status=${status} target=${tgt} done=${done} remaining=${remaining} ledger=${ledgerStatus}`);
  console.log('  ' + detail.join(' | '));
  console.log('  note=' + note);
  process.exit(0);
}

const r = spawnSync(process.execPath, [GUARD, 'mark', date, '--status', status, '--customer', CUSTOMER, '--note', note, '--ledger', LEDGER], { encoding: 'utf8' });
const line = String((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/).filter(Boolean).pop() || '';
console.log(`LEDGER status=${status} target=${tgt} done=${done} remaining=${remaining} rc=${r.status}`);
console.log('  ' + detail.join(' | '));
if (r.status !== 0) { console.error('  mark 失败：' + line); process.exit(r.status || 1); }
