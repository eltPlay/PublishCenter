// lib/task-state.js —— 「某个计划任务此刻在不在跑」的探针与解析（1101 立）。
//
// ── 为什么单独成模块 ────────────────────────────────────────────────────
// 示例企业D的创作班有三代任务名：OpenCode 时代 `WorkBuddy-DailyCreate-ExampleD`、
// mcode 换执行器之后 `WorkBuddy-DailyCreate-ExampleD-MCode`（注册器
// `install_mcode_daily_task.ps1` 里 `$creName` 就是后者，前者只作克隆来源），
// 1112 起 1103 改名潮落到日班任务上 ⇒ `PublishCenter-DailyCreate-ExampleD`。
// 只探其中一个 ⇒ 改名那天门禁变成「永远 absent」⇒ 06:00 发布班与创作班
// 示例企业D创作班的任务名有三代＋一次改名：OpenCode 时代 `WorkBuddy-DailyCreate-ExampleD`、
// 带执行器后缀的 `-OpenCode`/`-MCode` 两变体、1103 起 8443 命名规范改叫
// `PublishCenter-DailyCreate-ExampleD`（1110 本机改名；注册器
// `install_mcode_daily_task.ps1` 里 `$creName` 是 MCode 变体，仅作克隆来源）。
// ⚠ 1110 补：`-OpenCode` 变体此前**从未在表里**（1108 起实际在跑的就是它）⇒
// 「创作班让路」对实际任务一直是盲的，改名时一并接上。
// 只探其中一个 ⇒ 换执行器那天门禁变成「永远 absent」⇒ 06:00 发布班与 04:30 创作班
// 同时写同一棵树，**全程不报错**（这就是 1013 加这道门要防的事）。
// 所以判据是「任一在跑 ⇒ running」，探针名字表放在这里，preflight 与夹具都读它。
//
// ── 判定（fail-closed）──────────────────────────────────────────────────
//   running = 任一 State 是 Running
//   idle    = 至少一个存在、且都不在 Running（Ready / Disabled 都算不在跑）
//   absent  = 一个都不存在
//   unknown = 探针本身没给出可解析的输出（PowerShell 缺失/超时/报错）——**不当 idle**
// 为什么 unknown 不当 idle：门禁存在的唯一意义就是拦「创作班还在写」，猜成 idle 等于把门拆了。
'use strict';
const { spawnSync } = require('child_process');

// 顺序＝先探新名（现役执行器），再退老名；多代并存时任一在跑都算在跑。
const CREATE_TASK_NAMES = [
  'PublishCenter-DailyCreate-ExampleD',      // 1112 起（1103 改名潮）
  'WorkBuddy-DailyCreate-ExampleD-OpenCode',
  'WorkBuddy-DailyCreate-ExampleD-MCode',
  'WorkBuddy-DailyCreate-ExampleD',
];

const STATES = ['running', 'idle', 'absent', 'unknown'];

/** 解析探针输出（每行 `<名字>=<State>`，取不到就是 `Missing`）。返回 { 名字: State }。 */
function parseStates(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(.+?)\s*=\s*(\S+)\s*$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** 由 { 名字: State } 得出 running/idle/absent/unknown（判据顺序见文件头注）。 */
function decide(map) {
  const keys = Object.keys(map || {});
  if (!keys.length) return 'unknown';
  const vals = keys.map((k) => String(map[k]));
  if (vals.some((v) => v === 'Running')) return 'running';
  const existing = vals.filter((v) => v !== 'Missing');
  if (!existing.length) return 'absent';
  // 认得的状态只有这几个；出现别的（含探针自己出错写进来的值）就按 unknown 处理
  const known = ['Ready', 'Disabled', 'Queued', 'Unknown'];
  if (existing.every((v) => known.includes(v))) return 'idle';
  return 'unknown';
}

/**
 * 真的去问操作系统。只读，改不了任何东西。
 * 返回 { state, raw, map }；state ∈ running|idle|absent|unknown。
 */
function probe(names, opts) {
  const list = names && names.length ? names : CREATE_TASK_NAMES;
  const timeout = (opts && opts.timeout) || 20000;
  // 任务名是 ASCII，不用担心客户机 GBK 命令行的糊字问题（这正是把它做成字符串的原因）
  const ps = '$ns=@(' + list.map((n) => "'" + String(n).replace(/'/g, "''") + "'").join(',') + ');'
    + 'foreach($n in $ns){$t=Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue;'
    + 'if($t){"$n="+[string]$t.State}else{"$n=Missing"}}';
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout });
  const raw = String(r.stdout || '');
  const map = parseStates(raw);
  // 一个都没解析出来 ＝ 探针没工作（PowerShell 不在/超时/权限），不能当「没有这个任务」
  return { state: decide(map), raw: raw.trim(), map, stderr: String(r.stderr || '').trim().slice(0, 200) };
}

module.exports = { CREATE_TASK_NAMES, STATES, parseStates, decide, probe };
