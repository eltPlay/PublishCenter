#!/usr/bin/env node
/**
 * scripts/health_brief.js —— 早班开场三行健康摘要（1208）。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\health_brief.js
 *
 * 只读两个文件 + 一次只读进程清单，不跑任何重活：
 *   ① 临时文件\.tidy_state.json 的 last_run → 「距上次瘦身 N 天」
 *   ② publish-pipeline\out\selfcheck-last.json（selfcheck 收尾写入，含 14 天 history）
 *      → 「昨日红项 N 条」
 *   ③ publish-pipeline\profiles 下 Chrome 实例的占用状态：--user-data-dir 落在 profiles 下，
 *      取进程启动时刻现算连续占用时长 → 「长跑实例 N 个（最长 X 小时）」。
 *      长跑＝连续占用 ≥3 小时（与 tidy_workspace.HOLD_YIELD_MAX_MIN 同口径）；最长 >6 小时标黄。
 *      ⚠ 发布锁（auth-state\locks）TTL 只有 30 分钟，够不到 3 小时 ⇒ 长跑只看进程占用。
 *
 * 输出固定三行，接在 cron/daily-morning.taskbook.md 第零步，汇报第一行直接引用。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TIDY = path.join(ROOT, '临时文件', '.tidy_state.json');
const LAST = path.join(ROOT, 'publish-pipeline', 'out', 'selfcheck-last.json');
const PROFILES = path.join(ROOT, 'publish-pipeline', 'profiles');
const instanceNaming = require(path.join(ROOT, 'publish-pipeline', 'lib', 'instance-naming.js'));

const LONGRUN_MIN_H = 3;      // 长跑阈值：与 tidy_workspace.HOLD_YIELD_MAX_MIN=180 分钟同口径
const LONGRUN_WARN_H = 6;     // 标黄阈值：最长超过 6 小时

function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function dayDiff(fromYmd, toYmd) {
  const a = Date.parse(fromYmd + 'T00:00:00Z');
  const b = Date.parse(toYmd + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return null; }
}

// ③ 长跑实例：只读进程清单（list-chrome-processes.ps1 与 chrome-instances.js 同一份来源），
//    按 user-data-dir 归并、取最早启动时刻＝这个 profile 被连续占用了多久。
//    取不到启动时刻（PowerShell 不可用/格式漂了）必须明说探测失败，不许写成「0 个」冒充干净。
function longRunLine() {
  const tmp = path.join(os.tmpdir(), 'wb_health_brief_procs.json');
  const ps1 = path.join(__dirname, 'list-chrome-processes.ps1');
  let rows;
  try {
    execFileSync('powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-OutFile', tmp],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 });
    const raw = fs.readFileSync(tmp, 'utf8').replace(/^\uFEFF/, '').trim();
    rows = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(rows)) rows = [rows];
  } catch (_) {
    return '⚠ 长跑实例 探测失败（取不到 chrome 进程清单）';
  }

  const now = Date.now();
  const started = new Map();   // 企业/平台 → 最早启动 epoch ms
  for (const r of rows) {
    const { ent, platform } = instanceNaming.parseProfileDir(r && r.udd, PROFILES);
    if (!ent || !platform) continue;          // 工作空间外的实例（GEO 9222 等）不认账
    const t = Number(r.createdAtMs);
    if (!Number.isFinite(t) || t <= 0) continue;
    const key = ent + '/' + platform;
    if (!started.has(key) || t < started.get(key)) started.set(key, t);
  }

  const hours = [...started.values()]
    .map((t) => (now - t) / 3600000)
    .filter((h) => h >= LONGRUN_MIN_H);
  const n = hours.length;
  const maxH = n ? Math.max(...hours) : 0;
  const body = `长跑实例 ${n} 个（最长 ${maxH.toFixed(1)} 小时）`;
  if (maxH <= LONGRUN_WARN_H) return body;
  const yellow = process.stdout.isTTY ? '\x1b[33m' : '';
  const reset = process.stdout.isTTY ? '\x1b[0m' : '';
  return `${yellow}⚠ ${body}${reset}`;
}

const today = new Date();
const todayStr = ymd(today);
const yesterday = ymd(new Date(today.getTime() - 86400000));

// ① 距上次瘦身
let tidyLine;
const tidy = readJson(TIDY);
const lastRun = tidy && tidy.last_run ? String(tidy.last_run).slice(0, 10) : null;
const days = lastRun ? dayDiff(lastRun, todayStr) : null;
tidyLine = days == null ? '距上次瘦身 无记录' : `距上次瘦身 ${days} 天`;

// ② 昨日红项
let redLine;
const sc = readJson(LAST);
const history = (sc && Array.isArray(sc.history) && sc.history.length)
  ? sc.history
  : (sc && sc.date ? [sc] : []);
const yEntry = history.find((e) => e && e.date === yesterday);
if (yEntry) {
  redLine = `昨日红项 ${Number(yEntry.redCount) || 0} 条`;
} else {
  const latest = history.filter((e) => e && e.date).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  if (latest) {
    const n = Number(latest.redCount) || 0;
    redLine = latest.date === todayStr
      ? `昨日红项 ${n} 条（最近自检 ${latest.date}）`
      : `昨日红项 ${n} 条（最近自检 ${latest.date}，非昨日）`;
  } else {
    redLine = '昨日红项 无记录';
  }
}

console.log(tidyLine);
console.log(redLine);
console.log(longRunLine());
