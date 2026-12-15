#!/usr/bin/env node
'use strict';
// daily_shift_lock.js —— 每日发布班「企业 × 日期 × 班次」单跑锁的 CLI。
//
// 判据/记录形状/回收规则正本＝../lib/daily-shift-lock.js，本文件只做参数、会话文件与退出码。
//
// 用法：
//   node daily_shift_lock.js acquire --scope all --entry app-06h [--date 2026-12-07] [--shift daily]
//                                       [--ttl-min 45] [--root <dir>] [--owner-pid <pid>] [--resume] [--json]
//   node daily_shift_lock.js beat    --entry app-06h | --scope <e> --date <d> --shift <s> --token <t>
//   node daily_shift_lock.js release --entry app-06h | --scope <e> --date <d> --shift <s> --token <t>
//   node daily_shift_lock.js status  [--date <d>] [--shift <s>] [--scope <e>] [--json]
//   node daily_shift_lock.js run     --scope <e> --entry windows-task -- <命令> [参数...]
//                                     （supervisor：持有锁并每 60 秒续租；Windows .cmd/.bat 自动走 ComSpec）
//
// 退出码：0 = 拿到/续租/释放成功；3 = 被别的入口挡住（明确打印 DENIED/持有者）或锁已丢失；
//         2 = 用法/读写错误。run 子命令把子进程退出码原样返回。
//
// 会话文件（acquire 默认写）：<root>/session-<entry>.json，含 token/scope/date/shift。
// `beat`/`release` 只给 --entry 时会读它；应用侧 agent 会话不需要手工保管 token。

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const lock = require('../lib/daily-shift-lock');

function out(s) { try { console.log(s); } catch (_) { console.log(String(s)); } }
function err(s) { try { console.error(s); } catch (_) { console.error(String(s)); } }

function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o._delim = i; break; }
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || n.startsWith('--')) o[k] = true;
      else { o[k] = n; i++; }
    } else o._.push(a);
  }
  return o;
}
function arg(a, names, dflt) {
  for (const n of names) if (a[n] !== undefined && a[n] !== true) return a[n];
  return dflt;
}
function rootOf(a) { return path.resolve(String(a.root || lock.DEFAULT_ROOT)); }
function scopeOf(a) { return String(a.scope || a.ent || 'all').trim(); }
function dateOf(a) { return String(a.date || lock.localToday()).replace(/\//g, '-'); }
function shiftOf(a) { return String(a.shift || 'daily').trim(); }
function entryOf(a) { return String(a.entry || 'manual').trim(); }
function ttlOf(a, dflt) {
  const min = Number(a['ttl-min']);
  if (Number.isFinite(min) && min > 0) return Math.round(min * 60000);
  return dflt === undefined ? null : dflt;
}
function hbOf(a) {
  const sec = Number(a['heartbeat-sec']);
  return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : lock.DEFAULT_HEARTBEAT_MS;
}
function stamp(ms) { return ms ? new Date(Number(ms)).toLocaleString('zh-CN') : '-'; }

function printDenied(a, r) {
  const h = r.holder || {};
  out(`DENIED scope=${scopeOf(a)} date=${dateOf(a)} shift=${shiftOf(a)} entry=${entryOf(a)}`);
  out(`  被持锁入口挡住：entry=${h.entry || '?'} pid=${h.pid || '?'} user=${h.user || '?'} host=${h.host || '?'}`);
  out(`  持有开始=${stamp(h.startedAt)} 心跳=${stamp(h.heartbeatAt)} 租约到期=${stamp(h.expiresAt)} token=${h.token || '?'}`);
  out(`  记录：${path.join(rootOf(a), 'rejections.jsonl')}（谁/何时/被哪把锁挡住，已落盘）`);
  if (r.rejectionWriteError) out(`  ⚠ 拒绝记录写盘失败：${r.rejectionWriteError}`);
}

function sessionFor(a) {
  if (a['session'] && a['session'] !== true) return path.resolve(String(a['session']));
  return lock.sessionFile(rootOf(a), entryOf(a));
}
function readSessionFor(a) {
  const file = sessionFor(a);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('session 文件读不出：' + file + '（' + error.message + '）');
  }
}
function removeSessionQuietly(file) { try { fs.rmSync(file, { force: true }); } catch (_) {} }

function cmdAcquire(a) {
  const root = rootOf(a);
  const scope = scopeOf(a);
  const date = dateOf(a);
  const shift = shiftOf(a);
  const entry = entryOf(a);
  const ttlMs = ttlOf(a, lock.DEFAULT_TTL_MS);
  const sessionFile = sessionFor(a);

  // 只有显式 --resume 才走「同一 entry 的 session 仍是自己」的续租捷径；
  // 默认每次都真抢锁——否则两个共用同一 entry 标签的入口（应用侧/OpenChamber）会互相
  // 把对方的 session 当成自己而双双放行。不同通道请使用不同 --entry。
  if (a.resume) {
    try {
      const s = readSessionFor(a);
      if (s && s.scope === scope && s.date === date && s.shift === shift && s.token) {
        const b = lock.beat({ root, scope, date, shift, token: s.token, ttlMs });
        if (b.ok) {
          out(`ALREADY scope=${scope} date=${date} shift=${shift} entry=${entry} expires=${stamp(b.record.lease.expiresAt)} session=${sessionFile}`);
          return 0;
        }
      }
    } catch (_) { /* session 坏了就走正常 acquire */ }
  }

  let r;
  try {
    r = lock.acquire({
      root, scope, date, shift, entry, ttlMs,
      ownerPid: Number(a['owner-pid']) > 0 ? Number(a['owner-pid']) : 0,
      via: String(a.via || 'cli'),
    });
  } catch (error) {
    err('ERROR: ' + error.message);
    return 2;
  }
  if (!r.ok) { printDenied(a, r); return 3; }

  let saved = null;
  try {
    saved = lock.saveSession(root, entry, {
      scope, date, shift, token: r.token, entry,
      lockFile: r.file, acquiredAt: new Date().toISOString(),
    }, (a.session && a.session !== true) ? sessionFile : null);
  } catch (error) {
    // 会话文件写不进去不应让锁成为孤儿：立刻释放，明确报错。
    try { r.release(); } catch (_) {}
    err('ERROR: session 文件写不进（已释放锁）：' + error.message);
    return 2;
  }
  if (a.json) {
    out(JSON.stringify({ ok: true, scope, date, shift, entry, token: r.token, file: r.file, session: saved, expiresAt: r.record.lease.expiresAt, reclaimed: r.reclaimed }, null, 2));
  } else {
    out(`ACQUIRED scope=${scope} date=${date} shift=${shift} entry=${entry} ownerPid=${r.record.owner.pid}`);
    out(`  token=${r.token} expires=${stamp(r.record.lease.expiresAt)} session=${saved}`);
    if (r.reclaimed && r.reclaimed.length) out(`  已回收残留锁 ${r.reclaimed.length} 把（崩溃/租约过期）：` + r.reclaimed.map((x) => x.reason).join(','));
  }
  return 0;
}

function cmdBeat(a) {
  let s = null;
  try { s = readSessionFor(a); } catch (error) { err('ERROR: ' + error.message); return 2; }
  const scope = (a.scope !== undefined || a.ent !== undefined) ? scopeOf(a) : (s && s.scope);
  const date = a.date !== undefined ? dateOf(a) : (s && s.date);
  const shift = a.shift !== undefined ? shiftOf(a) : (s && s.shift);
  const token = String(a.token || (s && s.token) || '');
  if (!scope || !date || !shift || !token) { err('ERROR: beat 需要 --entry 的 session 文件，或显式 --scope/--date/--shift/--token'); return 2; }
  let r;
  try { r = lock.beat({ root: rootOf(a), scope, date, shift, token, ttlMs: ttlOf(a, null) }); }
  catch (error) { err('ERROR: ' + error.message); return 2; }
  if (!r.ok) {
    out(`LOST scope=${scope} date=${date} shift=${shift} reason=${r.reason}`);
    return 3;
  }
  if (a.json) out(JSON.stringify({ ok: true, scope, date, shift, expiresAt: r.record.lease.expiresAt }, null, 2));
  else out(`BEAT scope=${scope} date=${date} shift=${shift} expires=${stamp(r.record.lease.expiresAt)}`);
  return 0;
}

function cmdRelease(a) {
  let s = null;
  try { s = readSessionFor(a); } catch (error) { err('ERROR: ' + error.message); return 2; }
  const scope = (a.scope !== undefined || a.ent !== undefined) ? scopeOf(a) : (s && s.scope);
  const date = a.date !== undefined ? dateOf(a) : (s && s.date);
  const shift = a.shift !== undefined ? shiftOf(a) : (s && s.shift);
  const token = String(a.token || (s && s.token) || '');
  if (!scope || !date || !shift || !token) { err('ERROR: release 需要 --entry 的 session 文件，或显式 --scope/--date/--shift/--token'); return 2; }
  let r;
  try { r = lock.release({ root: rootOf(a), scope, date, shift, token }); }
  catch (error) { err('ERROR: ' + error.message); return 2; }
  const file = sessionFor(a);
  if (r.ok) {
    removeSessionQuietly(file);
    out(`RELEASED scope=${scope} date=${date} shift=${shift}`);
    return 0;
  }
  if (r.reason === 'superseded' || r.reason === 'missing') removeSessionQuietly(file);
  out(`RELEASE-SKIP scope=${scope} date=${date} shift=${shift} reason=${r.reason}`);
  if (r.holder) out(`  holder=${r.holder.entry} pid=${r.holder.pid} expires=${stamp(r.holder.expiresAt)} token=${r.holder.token}`);
  return 3;
}

function cmdStatus(a) {
  const root = rootOf(a);
  let rows;
  try {
    rows = lock.inspect(root, { date: a.date ? dateOf(a) : null, shift: a.shift ? shiftOf(a) : null, scope: a.scope || a.ent ? scopeOf(a) : null });
  } catch (error) { err('ERROR: ' + error.message); return 2; }
  if (a.json) { out(JSON.stringify({ root, locks: rows }, null, 2)); return 0; }
  out(`daily-shift locks · root=${root}`);
  if (!rows.length) { out('（无锁）'); return 0; }
  for (const r of rows) {
    out(`  [${String(r.state).toUpperCase().padEnd(7)}] ${r.scope} ${r.date} ${r.shift}  entry=${r.entry} pid=${r.pid} 剩余=${r.remainingMin == null ? '-' : r.remainingMin + 'min'} 心跳=${stamp(r.heartbeatAt)}`);
  }
  return 0;
}

function spawnChildFor(cmd, args) {
  const opts = { stdio: 'inherit', cwd: process.cwd(), env: process.env, windowsHide: false };
  // Windows 上 .cmd/.bat 不能直接 CreateProcess：走 ComSpec /d /s /c，并按 cmd 规则逐参数
  // 双引号包裹（内嵌 " 双写）＋整行再包一层引号；已验证 & | < > % 中文与空格不被拆坏。
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
    const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
    const line = [q(cmd)].concat(args.map(q)).join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + line + '"'],
      Object.assign({ windowsVerbatimArguments: true }, opts));
  }
  return spawn(cmd, args, opts);
}

function cmdRun(a, argv) {
  const i = argv.indexOf('--');
  if (i < 0 || !argv[i + 1]) { err('用法：run --scope <企业|all> --entry <标签> -- <命令> [参数...]'); return 2; }
  const cmd = argv[i + 1];
  const args = argv.slice(i + 2);
  const root = rootOf(a);
  const scope = scopeOf(a);
  const date = dateOf(a);
  const shift = shiftOf(a);
  const entry = entryOf(a);
  const ttlMs = ttlOf(a, lock.DEFAULT_TTL_MS);
  const heartbeatMs = hbOf(a);

  let r;
  try { r = lock.acquire({ root, scope, date, shift, entry, ttlMs, ownerPid: process.pid, via: 'run' }); }
  catch (error) { err('ERROR: ' + error.message); return 2; }
  if (!r.ok) { printDenied(a, r); return 3; }
  out(`LOCK acquired scope=${scope} date=${date} shift=${shift} entry=${entry} pid=${process.pid} expires=${stamp(r.record.lease.expiresAt)}`);

  let child = null;
  let released = false;
  let heartbeatTimer = null;
  const finish = (code) => {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (!released) {
      released = true;
      try {
        const x = r.release();
        if (x.ok) out('LOCK released');
        else if (x.reason === 'superseded') out('LOCK release skipped: 已被新持有者接管');
      } catch (error) { err('LOCK release error: ' + error.message); }
    }
    process.exitCode = code;
  };
  const stopChild = () => {
    if (!child || child.exitCode !== null) return;
    try { child.kill(); } catch (_) {}
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 2000).unref();
  };
  process.on('SIGINT', () => { stopChild(); finish(130); });
  process.on('SIGTERM', () => { stopChild(); finish(143); });

  try {
    child = spawnChildFor(cmd, args);
  } catch (error) {
    finish(1);
    err('LOCK child spawn failed: ' + error.message);
    return 1;
  }
  heartbeatTimer = setInterval(() => {
    try {
      const b = r.beat(ttlMs);
      if (!b.ok) {
        err(`LOCK heartbeat lost (${b.reason}); 子进程继续跑但本班已失去单跑权，请查 ${root}`);
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      }
    } catch (error) { err('LOCK heartbeat error: ' + error.message); }
  }, heartbeatMs);

  child.on('error', (error) => { err('LOCK child error: ' + error.message); finish(1); });
  child.on('exit', (code, signal) => {
    out(`LOCK child exit code=${code == null ? 'null' : code}${signal ? ' signal=' + signal : ''}`);
    finish(code == null ? 1 : code);
  });
  return null;   // 异步等待 child
}

function main(argv) {
  const cmd = argv[0] || 'status';
  const rest = argv.slice(1);
  if (cmd === 'run') return cmdRun(parse(rest), rest);
  const a = parse(rest);
  if (cmd === 'acquire') return cmdAcquire(a);
  if (cmd === 'beat') return cmdBeat(a);
  if (cmd === 'release') return cmdRelease(a);
  if (cmd === 'status' || cmd === 'list') return cmdStatus(a);
  err('用法：acquire|beat|release|status|run [--scope <企业|all>] [--date YYYY-MM-DD] [--shift daily] [--entry <标签>] [--ttl-min N] [--json]');
  return 2;
}

if (require.main === module) {
  try {
    const code = main(process.argv.slice(2));
    if (code !== null && code !== undefined) process.exit(code);
  } catch (error) {
    err('ERROR: ' + (error && error.message ? error.message : error));
    process.exit(2);
  }
}

module.exports = { main };
