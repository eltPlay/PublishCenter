#!/usr/bin/env node
// sq_daily_run.js —— 顺企日班的「单实例班锁 + 启动器」。
//
// 为什么需要（1031 实测）：同一天有两路 agent 会话在跑同一班（12:16–12:49、12:29–12:43），
// 账号级 publock 只挡「同一账号」，挡不住「两个班各领不同账号」；两路一起跑会互抢额度、
// 也可能把同一批稿投两次。
//
// 锁必须由「活着的进程」持有 ⇒ 由本脚本持锁并同步等子进程结束，而不是在 bat 里临时写一个 pid 就退出。
// 活进程不限锁龄；探活不确定拒绝接管，释放只认本班 owner。
//
// 用法：node sq_daily_run.js   （bat 只调它）
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { acquire: acquireRunLock } = require('../lib/sq-run-lock');
const { sentinelDecision } = require('../lib/batch-exit');
const { decide: foDecide, PAIRS: FO_CHAIN } = require('../lib/sq-model-failover'); // 1103 优化①：创作模型自动 failover

const ROOT = path.resolve(__dirname, '..', '..');
const LOCK = path.join(ROOT, '临时文件', 'sq-daily.lock');
// 1102：日志改由脚本自己落盘。原因＝bat 里 `>> C:\Windows\Temp\sq-daily-run.log` 一旦被
// 僵尸进程占着句柄，cmd 就打不开文件、**后面的 node 命令根本不执行**，而计划任务仍报成功：
// 1102 02:05–10:05 九轮全部这样静默空跑（当天 35 篇后一片死寂），排查了 3 小时才定位。
const LOGFILE = path.join(ROOT, '临时文件', 'sq-daily-run.log');
const log = (...a) => {
  const line = '[' + new Date().toTimeString().slice(0, 8) + '][sq-run] ' + a.join(' ');
  console.log(line);
  try { fs.appendFileSync(LOGFILE, line + '\n', 'utf8'); } catch (_) { /* 写不了日志也不能影响跑班 */ }
};

let releaseRunLock;
try { releaseRunLock = acquireRunLock(LOCK); }
catch (error) { log('lock unavailable: ' + error.message); process.exit(2); }
if (!releaseRunLock) {
  log('another run is active — skip this round');
  process.exit(0);
}
log('lock acquired pid=' + process.pid);

// 1109 应急开关：示例企业A机 opencode 全链额度/凭据失效时，用本机 mcode CLI 承接同一份任务书。
// 开关＝临时文件/sq-executor.json（按机下发、不入库）{"executor":"mcode"}，或环境变量 SQ_EXECUTOR。
// 缺省/文件不存在一律保持 opencode，别影响其它机器。
const EXEC_FILE = path.join(ROOT, '临时文件', 'sq-executor.json');
let EXECUTOR = process.env.SQ_EXECUTOR || 'opencode';
if (!process.env.SQ_EXECUTOR && fs.existsSync(EXEC_FILE)) {
  try { EXECUTOR = JSON.parse(fs.readFileSync(EXEC_FILE, 'utf8')).executor || 'opencode'; } catch (_) {}
}
const PS = path.join(ROOT, 'publish-pipeline', 'scripts',
  EXECUTOR === 'mcode' ? 'mcode_daily_publish_example_a.ps1' : 'opencode_daily_publish.ps1');
log('executor=' + EXECUTOR + ' wrapper=' + path.basename(PS));
const PF = path.join(ROOT, 'publish-pipeline', 'scripts', 'preflight.js');
const RL = path.join(ROOT, 'publish-pipeline', 'scripts', 'shunqi_round_ledger.js');
const argv = [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS,
  '-PromptTemplate', path.join(ROOT, 'publish-pipeline', 'cron', 'example_a-shunqi-pointer.prompt.txt'),
  '-Ledger', path.join(ROOT, 'publish-pipeline', 'auth-state', 'shunqi-matrix-0430-ledger.json'),
  '-OpenCode', path.join(ROOT, 'tools', 'opencode', 'opencode.exe'),
  // 1103 定（用户）：创作模型多供应商轮换，先看额度再切，各家的接法都已固化。
  //   ① opencode zen 免费档 deepseek-v4.1-flash-free（1105 起主力，零成本、同模型族）；
  //   ② kimi（kimi-code-plan-cn/kimi-for-coding，K2.8，Anthropic 协议）——按 5 小时窗口限流，窗口用完要等；
  //   ③ 基元律动 deepseek（token-rhythnm/deepseek-v4.1-flash-1017，OpenAI 兼容，按量）——兜底。
  // opencode-go 弃用（额度 429 + 发票/报销口径）。
  // 1105 用户定：主力换 opencode zen 免费档（kimi 额度见底），kimi 与基元律动降为后备——
  // 顺序与切换判据的唯一正本在 lib/sq-model-failover.js 的 PAIRS。
  // 凭据形态＝自定义 provider（~/.config/opencode/opencode.json，baseURL + apiKey 直配）：示例企业A机 opencode
  // （10-30 版）模型目录旧，搬 credential 行报 no-route，必须走 provider 定义。
  // 部署/换机重配：publish-pipeline/scripts/opencode-kimi-setup.py（--export/--import/--key，--provider 切供应商；
  // ⚠ meshc 是 SYSTEM 身份，写 Administrator 的配置要带 --config）。
  // 凭据按用户存（C:\Users\<用户>\.local\share\opencode\opencode.db），计划任务跑 Administrator。
  // 之前误判「路由没了」是因为 meshc 远程通道跑在 nt authority\system 下，SYSTEM 的库与 Administrator
  // 不是一份。**结论：排障时不要用 meshc 手动起班来验模型，用计划任务跑。**
  // 应急仍可用 SQ_MODEL 环境变量覆盖。
  '-Model', process.env.SQ_MODEL || 'opencode/deepseek-v4.1-flash-free',
];

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 1106 看门狗改造后主流程带 await，包一层 async IIFE——锁释放（finally）必须等 child 退出后才发生，
// 否则 watchdog 周期(45min) > 哨兵间隔(30min) 时锁提前释放、下哨与未死的本轮创作并行。
(async () => {
try {
  // 1102: 起班前先自查台账「是不是被上一轮的误记锁死了」。必须排在 preflight 之前——
  // 15:22 那轮把「本轮 40 篇发完」记成 complete，16:05 的 preflight 读到 complete 就
  // 报 STOP:already-complete 直接结束，当天卡在 117/310。判据正本在 shunqi_round_ledger.js
  // （剩余 > 0 而台账写 complete ⇒ 误记），这里只负责在起班前把误记改回 partial。
  // ⚠ 1102 P0 更正：自查失败必须中止本轮（见下方 decision）——旧注释说「不阻断起班」，
  // 结果是修账失败后 preflight 仍读到 complete 就 STOP、外壳退 0，当天永远不再排产。
  let rlStatus = null;   // 1102 P0：自查没修好就不许进「今天没活」
  if (fs.existsSync(RL)) {
    const rl = spawnSync(process.execPath, [RL, '--date', localToday(), '--check', '--fix-mismatch'], { cwd: ROOT, encoding: 'utf8' });
    const rlLine = String(rl.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()
      || String(rl.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    rlStatus = rl.status;
    log('ledger self-check exit=' + rl.status + ' :: ' + rlLine);
  } else {
    log('shunqi_round_ledger.js missing -> skip ledger self-check');
  }
  // 1101: 一条预检取代任务书里那五段（机器身份 / 跳过日 / 当日台账 / 账号位 / 活锁）。
  // 判据正本在 preflight.js —— 这里只认它的退出码，不复制任何判据。
  //   退 1 = 今天不该跑（零 token 结束，下一哨重来）
  //   退 2 = 判据读不到（台账坏了等），必须让人看见，绝不能当成"今天没活"
  // 1102: 老工作空间（示例企业A机 2026.11.01-r2）没有 preflight.js。缺文件就退回到
  // opencode_daily_publish.ps1 自己的两道闸（skip_days + daily_run_guard，它会打印
  // "GATE: both gates passed"），否则整班会以 exit=1 静默变成"今天没活"。
  const hasPreflight = fs.existsSync(PF);
  if (!hasPreflight) log('preflight.js missing -> fallback to ps1 gates');
  const pf = hasPreflight
    ? spawnSync(process.execPath, [PF, '--profile', 'yunyi', '--date', localToday()], { cwd: ROOT, encoding: 'utf8' })
    : { status: 0, stdout: 'RUN fallback', stderr: '' };
  const pfLine = String(pf.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || String(pf.stderr || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  log('preflight exit=' + pf.status + ' :: ' + pfLine);
  // 1102 P0：台账自查没修好就不能进「今天没活」分支。旧写法只把退码写进日志，
  // 随后 preflight 读到 complete 就 STOP，外壳当正常结束（exit 0）——每个哨都报成功、
  // 当天永远不再排产（1102 卡在 117/310 的同构）。判定收在 lib/batch-exit.js。
  const decision = sentinelDecision(rlStatus, pf.status);
  if (decision.action === 'abort') {
    log(decision.reason === 'ledger-selfcheck'
      ? 'ledger self-check failed (exit=' + rlStatus + ') -> aborting this sentinel'
      : 'preflight ERROR -> aborting instead of silently doing nothing');
    process.exitCode = decision.exit;
  } else if (decision.action === 'stop') {
    log('preflight STOP -> nothing to do this sentinel');
    process.exitCode = 0;
  } else {
    // 1103 优化①：创作模型自动 failover（判据正本在 lib/sq-model-failover.js）——
    // provider 类连错自动沿池链切下一个（1105 晚起：kimi 优先、免费档过渡、基元律动已移除），
    // 连续 3 轮失败写告警。SQ_MODEL 环境变量仍是最高优先级（人工强制本轮模型），failover 只改无强制时的默认。
    // defaultModel 必须取链头（PAIRS[0]）：链定义变化时 failover 会把 current 重置回 defaultModel，
    // 写死旧链头会把班拉回已退场的档位（1105 晚改链后实测重置到 free 档、2 秒撞限）。
    const fo = foDecide({
      defaultModel: FO_CHAIN[0],
      logFile: path.join(ROOT, '临时文件', 'opencode_daily_publish_' + localToday() + '.log'),
      stateFile: path.join(ROOT, '临时文件', 'sq-model-state.json'),
      alarmFile: path.join(ROOT, '临时文件', 'sq-alarm.json'),
    });
    let roundModel = fo.model;
    if (!process.env.SQ_MODEL) argv[argv.indexOf('-Model') + 1] = roundModel;
    log('model=' + roundModel + ' reason=' + fo.reason + ' envSQ=' + (process.env.SQ_MODEL || '-') + (fo.alarm ? ' [ALARM] see 临时文件/sq-alarm.json' : ''));

    // 1105 晚：把「本轮实际用的模型」写进 state——opencode 的 error JSON 里没有模型字段
    // （实测只有 sessionID），failover 靠这个标记归属下一哨读到的错误；不写的话，current 被
    // 链重置/人工修正改动后，上一轮的错误会挂到错误的模型头上（kimi 被冤挂 5h 冷却的根因）。
    try {
      const stP = path.join(ROOT, '临时文件', 'sq-model-state.json');
      const st = JSON.parse(fs.readFileSync(stP, 'utf8'));
      st.runningModel = process.env.SQ_MODEL || roundModel;
      fs.writeFileSync(stP, JSON.stringify(st, null, 1));
    } catch (_) { /* state 写不进不阻断起班 */ }

    // 1105 供给侧门禁（判据与复用说明正本在 lib/supply-gate.js；用户 1105 问定：存量够覆盖当日
    // 目标 ⇒ 本班只改写、不新写）。每班重算并注进指针，避免「任务书有规则但班头没看」的漂移
    // （1105 实测 round1 在 §2c 已写的情况下 50 篇全 new）。破格：target json 置 forceNewWrite=true。
    let supplyLine = '';
    let gateMode = '';   // 1105 晚：提到外层——班内自查（child 成功后）要判 rewrite-only 才跑审计
    try {
      const targetJson = path.join(ROOT, 'publish-pipeline', 'cron', 'example_a-shunqi-daily-target.json');
      let forceNewWrite = false;
      try { forceNewWrite = !!JSON.parse(fs.readFileSync(targetJson, 'utf8')).forceNewWrite; } catch (_) {}
      const g = require('../lib/supply-gate').decide({
        // 1202：池路径由目标 JSON 的 poolIndex 指定（示例企业A独立池）；不再写死聚合 sq-pool-index.json。
        indexScriptPath: path.join(ROOT, 'publish-pipeline', 'scripts', 'sq-pool-index.js'),
        targetJsonPath: targetJson,
        forceNewWrite,
      });
      if (g.line) log('supply gate: mode=' + g.mode + ' usable=' + g.usable + ' target=' + g.target + (forceNewWrite ? ' [forceNewWrite]' : ''));
      supplyLine = g.line;
      gateMode = g.mode;
      // 1105 晚 班内自查（rewrite-only 日）：把上一轮审计出的违规篇目点名注进指针——
      // 事后巡检要等 4 小时、且罚不到具体轮；下轮点名让创作 agent 立刻面对上轮证据。
      if (g.mode === 'rewrite-only') {
        try {
          const a = JSON.parse(fs.readFileSync(path.join(ROOT, '临时文件', 'sq-audit-last.json'), 'utf8'));
          if (Number(a.fresh) > 0 && Array.isArray(a.freshTitles) && a.freshTitles.length) {
            const names = a.freshTitles.slice(0, 3).map(t => t.title).join('、');
            supplyLine += ` ⚠ 上一轮审计发现新写 ${a.fresh} 篇（如：${names}）——本班仍只许存量轻改写；这些角度若池内无覆盖，换池内稿改写，禁止再新写。`;
          }
        } catch (_) { /* 无违规文件=上轮无违规或当天首班，不点名 */ }
      }
    } catch (e) { log('supply gate unavailable: ' + e.message); }
    if (supplyLine) {
      try {
        const tplAt = argv.indexOf('-PromptTemplate') + 1;
        const baseTpl = fs.readFileSync(argv[tplAt], 'utf8');
        const effPath = path.join(ROOT, '临时文件', 'example_a-shunqi-pointer.effective.txt');
        fs.writeFileSync(effPath, baseTpl.replace(/\s*$/, '') + '\n' + supplyLine + '\n', 'utf8');
        argv[tplAt] = effPath;
        log('supply gate injected: ' + supplyLine.slice(0, 50) + '...');
      } catch (e) { log('supply gate inject FAILED: ' + e.message); }
    }

    // 1105 晚：记录本轮开始时刻，班内自查 --since 用它只审本轮产出（不审会重复算早班的量）
    const roundStart = new Date();

    // 1106 ①创作侧看门狗：正常一轮 7-15 分钟（实测健康轮），超时未退出视为挂起——
    // 今天 22:05 那轮 kimi 单请求挂起 38 分钟就是缺它，靠人工发现+强杀。
    // 异步 spawn + taskkill /T 杀整棵进程树（只杀 powershell 会留 opencode 孤儿），
    // 与发布侧 1029「单篇 15 分钟硬超时」同纪律：杀完记 exit≠0，failover 下一哨接手。
    const WATCHDOG_MIN = 45;
    const r = await new Promise((resolve) => {
      const child = spawn('powershell', argv, { cwd: ROOT, stdio: 'inherit' });
      const wd = setTimeout(() => {
        log('child WATCHDOG: exceeded ' + WATCHDOG_MIN + 'min, killing tree pid=' + child.pid);
        try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
      }, WATCHDOG_MIN * 60e3);
      child.on('exit', (code, signal) => { clearTimeout(wd); resolve({ status: code, signal }); });
      child.on('error', (e) => { clearTimeout(wd); resolve({ status: 1, error: e }); });
    });
    log('child exit=' + r.status + (r.signal ? ' signal=' + r.signal : ''));
    process.exitCode = r.status == null ? 1 : r.status;

    // 1105 晚 班内自查：rewrite-only 日创作成功立刻审计本轮产出，违规落文件供下轮指针点名。
    // 本地 Node 脚本、3 秒级、0 token；任何失败只记日志、绝不阻断收尾（与 supply-gate 同纪律）。
    if (r.status === 0 && gateMode === 'rewrite-only') {
      try {
        const since = String(roundStart.getHours()).padStart(2, '0') + ':' + String(roundStart.getMinutes()).padStart(2, '0');
        const outFile = path.join(ROOT, '临时文件', 'sq-audit-last.json');
        // --date 必须给 compact（YYYYMMDD）：文件名里是 20261106，横线格式会 0 命中（1106 01:10 巡检实测）
        const dateCompact = roundStart.getFullYear() + String(roundStart.getMonth() + 1).padStart(2, '0') + String(roundStart.getDate()).padStart(2, '0');
        spawnSync(process.execPath, [
          path.join(ROOT, 'publish-pipeline', 'scripts', 'shunqi_supply_audit.js'),
          '--date', dateCompact, '--files', '--since', since, '--out', outFile,
        ], { cwd: ROOT, encoding: 'utf8' });
        const j = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        log('round audit: audited=' + j.audited + ' rewrite=' + j.rewrite + ' fresh=' + j.fresh);
      } catch (e) { log('round audit skipped: ' + e.message); }
    }
  }
} finally {
  try { if (releaseRunLock()) log('lock released'); }
  catch (error) { log('lock release failed: ' + error.message); process.exitCode = 2; }
}
})().catch((e) => { log('FATAL: ' + (e && e.message)); process.exitCode = 2; });
