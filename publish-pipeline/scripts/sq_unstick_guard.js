#!/usr/bin/env node
// sq_unstick_guard.js —— 班前解卡：清掉「持有者还活着但已经卡住」的顺企发布锁与僵死发布进程。
//
// 为什么需要（1031 实测）：
//   11:25 示例企业A3 一条发布挂在页面上，node 进程一直活着 ⇒ publock 的 pidAlive 判据永远认为锁有效，
//   其它轮次只会 retry（日志 16 条 retry），12:05 的定时触发又被计划任务以「已有实例在跑」拒绝。
//   同时 shunqi.v4 的「店铺 ID 基线」要 quota 扫描写，而扫描见到锁就跳过 ⇒ 死锁自我维持。
//
// 判据：**活跃证据超过 N 分钟没更新**＝卡住（默认 12 分钟，单篇 p50≈3.3 分钟）。活跃证据有三处，
//   任何一处新鲜都算活着：
//     ① 锁体里的 beat（publock 心跳每 60 秒回写，原子替换）；
//     ② 锁文件的 mtime（老锁没有 beat，退回这一项）；
//     ③ progress.json 的 mtime（每篇收尾都会写，锁在两篇之间被释放时靠它证明还在干活）。
//   ⚠ 1102 I3 之前只拿**进程存活时长**判：健康的 50 篇批次要跑约 2 小时，第 13 分钟就被
//   `killed stale publish node` 杀掉；而真正卡住的批次（锁在、beat 停）反而因为进程还活着被放过。
//   现在「进程年龄」只作为兜底的最小条件，是否动手由**活跃证据**决定。
//
// 动作：杀掉持有者进程（含子进程）并删锁；进程已死则只删锁。只动 shunqi 锁与 shunqi 发布进程，
//   不碰别的平台（白名单判据见 isShunqiPublish）。
//
// 用法：
//   node publish-pipeline/scripts/sq_unstick_guard.js [--max-age-min 12] [--dry] [--root <夹具目录>]
//     --dry   只报「会杀谁/会删哪把锁」，不动手（排障、夹具用）
'use strict';
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const args = process.argv.slice(2);
const has = (n) => args.includes(n);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const MAX_MIN = Number(arg('--max-age-min', '0')) || 12;
const DRY = has('--dry');
const WS = path.resolve(arg('--root', ROOT));
const LOCK_DIR = path.resolve(arg('--lock-dir', path.join(WS, 'publish-pipeline', 'auth-state', 'locks')));
const PROGRESS = path.resolve(arg('--progress', path.join(WS, 'publish-pipeline', 'progress.json')));
const now = Date.now();
const cut = MAX_MIN * 60 * 1000;
const log = (...a) => console.log('[unstick]', ...a);

function killTree(pid) {
  if (DRY) return 'would';
  try { execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' }); return 'ok'; } catch (_) { return 'fail'; }
}

// 活跃时刻：优先 beat（心跳回写），没有就退回 mtime。两者都读不到返回 null。
function lastActive(mtimeMs, lk) {
  const beat = lk && Number(lk.beat);
  if (Number.isFinite(beat) && beat > 0) return Math.max(beat, Number(mtimeMs) || 0);
  return Number(mtimeMs) || null;
}

function progressAgeMin() {
  try { return (now - fs.statSync(PROGRESS).mtimeMs) / 60000; } catch (_) { return null; }
}

// 白名单：只认顺企发布进程。旧实现「任何 index.js --publish 超过 N 分钟都杀」，
// 于是抖音/小红书的健康长批次也会被这一步按年龄处决。
function isShunqiPublish(cmdline) {
  if (!/index\.js.*--publish/.test(cmdline || '')) return false;
  return /shunqi|-sq\.json|-sq-|example_a-.*-sq/i.test(cmdline);
}

let acted = 0;
const freshLockPids = new Set();
if (fs.existsSync(LOCK_DIR)) {
  for (const f of fs.readdirSync(LOCK_DIR)) {
    if (!/\.lock$/.test(f) || !/shunqi/.test(f)) continue;
    const fp = path.join(LOCK_DIR, f);
    let st;
    try { st = fs.statSync(fp); } catch (_) { continue; }
    let lk = {};
    try { lk = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (_) { /* 坏锁按 mtime 判 */ }
    const last = lastActive(st.mtimeMs, lk);
    const ageMin = last ? (now - last) / 60000 : 0;
    const pid = Number(lk.pid);
    if (ageMin < MAX_MIN) { if (pid) freshLockPids.add(pid); continue; }
    let alive = false;
    if (pid) {
      try { const out = execSync(`tasklist /FI "PID eq ${pid}" /NH`, { encoding: 'utf8' }); alive = out.includes(String(pid)); } catch (_) {}
    }
    if (alive) {
      const k = killTree(pid);
      log(`${k === 'would' ? 'WOULD-KILL' : k === 'ok' ? 'killed' : 'KILL-FAILED'} pid=${pid} (lock ${f}, ${ageMin.toFixed(0)}min 无活跃证据)`);
    } else log(`dead pid=${pid || '?'} (lock ${f}, ${ageMin.toFixed(0)}min 无活跃证据)`);
    if (DRY) {
      log(`WOULD-UNLINK ${f}（--dry 不动手）`);
    } else {
      try { fs.unlinkSync(fp); } catch (_) {}
    }
    acted++;
  }
}

// 兜底：进程还活着但锁已经被删/从未建过的情况。判据三层，缺一不动手：
//   ① 命令行是顺企发布（白名单）；② 进程年龄 > 阈值；③ **没有**新鲜锁，且 progress.json
//   也超过阈值没更新（还在写进度＝还在干活，锁在两篇之间短暂释放不算卡住）。
const pAgeMin = progressAgeMin();
// 1130：进程枚举从 wmic 换成 PowerShell CIM。原因有二：
//   ① 宿主安全策略把 WMIC.exe 列入程序黑名单后，`wmic process ...` 直接返回「拒绝访问」，
//      兜底层静默失效——夹具⑤⑥两条「点了名却不杀」就是这么红的（11 通过 / 2 失败）；
//   ② wmic 会把中文命令行变乱码（driver.js:56 早已因同因改用 PowerShell），而顺企批次的
//      `--publish` 参数里带中文标题/企业名，乱码后 isShunqiPublish 也会漏判。
// 输出统一为 `pid\t创建时间(yyyy-MM-ddTHH:mm:ss)\t命令行`，时间在 PowerShell 侧格式化，
// 免得受机器区域设置影响（wmic 的 20261130112530.000000+480 形态不再需要自己解析）。
const PS_ENUM_PROC = [
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;',
  'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" |',
  'ForEach-Object { "$($_.ProcessId)`t$($_.CreationDate.ToString(\'yyyy-MM-ddTHH:mm:ss\'))`t$($_.CommandLine)" }',
].join(' ');
// -EncodedCommand（UTF-16LE base64）而不是 -Command "..."：PowerShell 的 -Command 里再嵌双引号
// 会被 cmd 转义吃掉（1130 实测：Get-CimInstance -Filter "Name='node.exe'" 直接语法错），
// 而命令行里还带中文路径/标题。编码后没有任何可转义字符，一次就对。
const psExec = (script) => execSync(
  'powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64'),
  { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] }
);
if (pAgeMin === null || pAgeMin >= MAX_MIN) {
  try {
    const out = psExec(PS_ENUM_PROC);
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue;
      // 命令行里可能带制表符吗？不会（Windows 命令行禁 TAB）⇒ 前两段切出来，剩下整段归命令行
      const first = line.indexOf('\t');
      if (first < 0) continue;
      const second = line.indexOf('\t', first + 1);
      if (second < 0) continue;
      const pid = Number(line.slice(0, first));
      const tsStr = line.slice(first + 1, second).trim();
      const cmdline = line.slice(second + 1);
      if (!pid || !isShunqiPublish(cmdline)) continue;
      if (freshLockPids.has(pid)) { log(`skip pid=${pid}（持有新鲜锁，正在干活）`); continue; }
      const ts = Date.parse(tsStr);
      if (!ts || (now - ts) < cut) continue;
      const k = killTree(pid);
      if (k !== 'fail') {
        log(`${k === 'would' ? 'WOULD-KILL' : 'killed'} stale publish node pid=${pid} (${((now - ts) / 60000).toFixed(0)}min, progress 停 ${pAgeMin === null ? '读不到' : pAgeMin.toFixed(0) + 'min'})`);
        acted++;
      } else {
        log(`KILL-FAILED pid=${pid}`);
      }
    }
  } catch (e) { /* PowerShell 也不可用：只剩锁层判据，别把异常当成功（下面 done 行会如实报 acted=0） */ }
} else {
  log(`skip stale-process scan: progress.json ${pAgeMin.toFixed(0)}min 前刚更新（有批次在干活）`);
}

log(`done, acted=${acted}, threshold=${MAX_MIN}min${DRY ? ', dry-run' : ''}`);
process.exit(0);
