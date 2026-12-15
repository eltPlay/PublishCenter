'use strict';
// lib/daily-shift-lock.js —— 每日发布班「企业 × 日期 × 班次」单跑锁（租约 + 心跳 + 超时回收）。
//
// 为什么需要：每日发布班有三类入口——Windows 计划任务（PublishCenter-DailyPublish-*）、
// 应用侧 05:00/06:00 承接、人工补发。此前只靠 prompt 自律与 daily_run_guard 台账：
// 台账只在「整份跑完」时 mark，两条通道同时起跑时双方都还没记账 ⇒ 双方都被放行，
// 于是示例企业B游标白进、示例企业A整批重复投放、媒体单多烧一批，全程不报错。
//
// 与既有锁的分工（不要写成第二份）：
//   lib/publock.js        → 企业 × 平台，**单篇发布**的互斥（账号/Chrome 实例层面）
//   lib/sq-run-lock.js    → 顺企日班「整班」以活进程持有，只管示例企业A顺企一条线
//   本文件                → 企业 × 日期 × 班次，**每日发布班入口**的单跑锁；
//                           `scope=all` 表示整份多企业任务，与任何具名企业互斥，
//                           两个不同具名企业互不冲突（不同企业并发不被误伤）。
//
// 三条硬约束（用户 1207 定）：
//   1) 同一企业同一天同一班次只允许一个实例真跑；
//   2) 被拒绝必须留下明确记录（谁、何时、被哪把锁挡住）——rejections.jsonl + CLI 一行；
//   3) 进程崩溃/被杀后锁自动失效——活进程心跳续租；持有者 pid 确认已死立即回收；
//      心跳停摆超过租约也回收；**绝不要求人工清锁**。
//
// 记录形状（锁文件 = <root>/<scope>__<date>__<shift>.lock）：
//   { schema:1,
//     key:{scope,date,shift},
//     owner:{pid, token, entry, user, host, startedAt},
//     lease:{ttlMs, heartbeatAt, expiresAt},
//     acquire:{via} }
// pid=0 表示「会话型持有者」：没有可探活的进程，只按租约/心跳判活（应用侧 agent 会话）。
// 原子性：所有「读-判-改」都在 <root>/.mutex__<date>__<shift>.lock 里做（lib/file-lock）；
// 锁体用 tmp+rename 原子替换，避免读方看到半截 JSON。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { withLock } = require('./file-lock');
const { pidState } = require('./sq-run-lock');

const DEFAULT_ROOT = path.join(__dirname, '..', '..', '临时文件', 'run-locks', 'daily-shift');
const DEFAULT_TTL_MS = 45 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 60 * 1000;
const CORRUPT_STALE_MS = 2 * 60 * 1000;
const ALL = 'all';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) { Atomics.wait(SLEEP_BUF, 0, 0, ms); }

function safeName(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 80) || '_';
}
function localToday(d) {
  const x = d || new Date();
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}
function normScope(scope) {
  const s = String(scope === undefined || scope === null ? '' : scope).trim();
  if (!s) throw new Error('scope 不能为空（企业名或 all）');
  return s;
}
function normShift(shift) {
  const s = String(shift === undefined || shift === null ? '' : shift).trim();
  return s || 'daily';
}
function positive(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}
function ensureDir(root) { fs.mkdirSync(root, { recursive: true }); }
function lockFile(root, scope, date, shift) {
  return path.join(root, `${safeName(scope)}__${safeName(date)}__${safeName(shift)}.lock`);
}
function mutexFile(root, date, shift) {
  return path.join(root, `.mutex__${safeName(date)}__${safeName(shift)}`);
}
function sessionFile(root, entry) {
  return path.join(root, 'session-' + safeName(entry) + '.json');
}
function rejectionFile(root) { return path.join(root, 'rejections.jsonl'); }
function archiveDir(root) { return path.join(root, 'archive'); }

function scopesOverlap(a, b) { return a === b || a === ALL || b === ALL; }

function recordState(rec, probe, now) {
  const ts = now || Date.now();
  const exp = Number(rec && rec.lease && rec.lease.expiresAt);
  const pid = Number(rec && rec.owner && rec.owner.pid);
  const pstate = Number.isSafeInteger(pid) && pid > 0 ? probe(pid) : 'session';
  if (pstate === 'dead') return { state: 'dead', pidState: pstate, expired: !(exp > ts) };
  if (!(exp > ts)) return { state: 'expired', pidState: pstate, expired: true };
  return { state: 'live', pidState: pstate, expired: false };
}

function readRecord(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let rec;
  try { rec = JSON.parse(raw); }
  catch (_) {
    const error = new Error('Invalid daily-shift lock; retained for reconciliation: ' + file);
    error.code = 'ELOCKCORRUPT';
    error.file = file;
    throw error;
  }
  if (!rec || rec.schema !== 1 || !rec.key || !rec.owner || !rec.owner.token) {
    const error = new Error('Invalid daily-shift lock; retained for reconciliation: ' + file);
    error.code = 'ELOCKCORRUPT';
    error.file = file;
    throw error;
  }
  return rec;
}

function listLockFiles(root) {
  let ents;
  try { ents = fs.readdirSync(root); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return ents.filter((f) => f.endsWith('.lock') && !f.startsWith('.mutex')).map((f) => path.join(root, f));
}

function writeAtomic(file, rec) {
  const tmp = file + '.tmp.' + process.pid + '.' + crypto.randomBytes(3).toString('hex');
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify(rec), 'utf8');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  let last = null;
  for (let i = 0; i < 5; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (error) {
      last = error;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || i === 4) break;
      sleepMs(20 * (i + 1));
    }
  }
  try { fs.rmSync(tmp, { force: true }); } catch (_) {}
  throw last;
}

function archiveLock(root, file, reason) {
  const dir = archiveDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(file, '.lock');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(2).toString('hex');
  const dest = path.join(dir, `${base}.${stamp}.${reason}.json`);
  try { fs.renameSync(file, dest); }
  catch (_) {
    fs.copyFileSync(file, dest);
    fs.unlinkSync(file);
  }
  let still = false;
  try { still = fs.existsSync(file); } catch (_) { still = false; }
  if (still) throw new Error('无法回收残留锁（文件仍在）：' + file);
  return dest;
}

function appendRejection(root, record) {
  ensureDir(root);
  fs.appendFileSync(rejectionFile(root), JSON.stringify(record) + '\n', 'utf8');
}

// 释放/中止时清锁：正常 unlink 若被宿主安全删除守卫拦下（文件仍在），改走 rename 归档，
// 绝不把「release 返回成功但锁还在」留成下一班的假活锁（publock 同族教训）。
function removeLockFile(root, file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT' && !fs.existsSync(file)) throw error; }
  let still = false;
  try { still = fs.existsSync(file); } catch (_) { still = false; }
  if (still) archiveLock(root, file, 'released');
}

function readCorruptOrRecord(file, now, corruptStaleMs) {
  try { return { ok: true, rec: readRecord(file) }; }
  catch (error) {
    if (error.code !== 'ELOCKCORRUPT') throw error;
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch (_) { return { ok: true, rec: null }; }
    if (now - mtime <= corruptStaleMs) throw error;   // 新鲜的坏锁＝可能正被别人写，fail-closed
    return { ok: false, corrupt: true, mtime, error };
  }
}

function holderView(rec, now, probe) {
  if (!rec) return null;
  const st = recordState(rec, probe, now);
  return {
    scope: rec.key.scope, date: rec.key.date, shift: rec.key.shift,
    entry: rec.owner.entry, pid: rec.owner.pid, user: rec.owner.user, host: rec.owner.host,
    token: rec.owner.token, startedAt: rec.owner.startedAt,
    heartbeatAt: rec.lease && rec.lease.heartbeatAt,
    expiresAt: rec.lease && rec.lease.expiresAt,
    state: st.state,
  };
}

function acquire(opts) {
  const o = opts || {};
  const root = path.resolve(String(o.root || DEFAULT_ROOT));
  const scope = normScope(o.scope);
  const date = String(o.date || localToday());
  const shift = normShift(o.shift);
  const entry = String(o.entry || 'unknown');
  const ttlMs = positive(o.ttlMs, DEFAULT_TTL_MS);
  const corruptStaleMs = Number.isFinite(Number(o.corruptStaleMs)) && Number(o.corruptStaleMs) >= 0
    ? Number(o.corruptStaleMs) : CORRUPT_STALE_MS;
  const probe = typeof o.probe === 'function' ? o.probe : (pid) => pidState(pid);
  const ownerPid = Number.isSafeInteger(Number(o.ownerPid)) && Number(o.ownerPid) > 0 ? Number(o.ownerPid) : 0;
  ensureDir(root);

  return withLock(mutexFile(root, date, shift), () => {
    const now = Date.now();
    const reclaimed = [];
    const conflicts = [];
    for (const file of listLockFiles(root)) {
      const read = readCorruptOrRecord(file, now, corruptStaleMs);
      if (!read.rec) {
        // 空文件/坏锁且已过腐败宽限：按残留回收，不能让一次崩溃留下永久障碍。
        if (!read.ok) reclaimed.push({ file, reason: 'corrupt', archive: archiveLock(root, file, 'corrupt') });
        continue;
      }
      const rec = read.rec;
      if (rec.key.date !== date || rec.key.shift !== shift) continue;
      if (!scopesOverlap(scope, rec.key.scope)) continue;   // 不同企业：互不误伤
      const st = recordState(rec, probe, now);
      if (st.state === 'live') { conflicts.push({ file, rec, st }); continue; }
      reclaimed.push({ file, reason: st.state, archive: archiveLock(root, file, st.state) });
    }

    if (conflicts.length) {
      const holder = holderView(conflicts[0].rec, now, probe);
      const rejection = {
        at: new Date().toISOString(),
        event: 'denied',
        scope, date, shift, entry,
        pid: process.pid,
        user: safeUser(),
        host: safeHost(),
        holder,
        lockFile: conflicts[0].file,
        reason: 'locked',
        note: '同一企业同一天同一班次已有实例在跑；本实例未执行任何发布。',
      };
      let rejectionWriteError = null;
      try { appendRejection(root, rejection); }
      catch (error) { rejectionWriteError = error.message; }
      return { ok: false, reason: 'locked', holder, rejection, rejectionWriteError, reclaimed };
    }

    const token = crypto.randomUUID();
    const rec = {
      schema: 1,
      key: { scope, date, shift },
      owner: {
        pid: ownerPid, token, entry,
        user: safeUser(), host: safeHost(),
        startedAt: now,
      },
      lease: { ttlMs, heartbeatAt: now, expiresAt: now + ttlMs },
      acquire: { via: String(o.via || 'api') },
    };
    const file = lockFile(root, scope, date, shift);
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(rec), 'utf8');
      fs.fsyncSync(fd);
    } catch (error) {
      try { fs.closeSync(fd); } catch (_) {}
      try { removeLockFile(root, file); } catch (_) {}
      throw error;
    }
    try { fs.closeSync(fd); } catch (_) {}

    let released = false;
    let lastBeat = now;
    const beat = (ttl) => {
      const t = positive(ttl, ttlMs);
      return withLock(mutexFile(root, date, shift), () => {
        const cur = readRecord(file);
        if (!cur) return { ok: false, reason: 'missing' };
        if (cur.owner.token !== token) return { ok: false, reason: 'superseded', holder: holderView(cur, Date.now(), probe) };
        const t2 = Date.now();
        cur.lease.heartbeatAt = t2;
        cur.lease.ttlMs = t;
        cur.lease.expiresAt = t2 + t;
        writeAtomic(file, cur);
        lastBeat = t2;
        return { ok: true, record: cur };
      });
    };
    const release = () => {
      if (released) return { ok: false, reason: 'already-released' };
      return withLock(mutexFile(root, date, shift), () => {
        const cur = readRecord(file);
        if (!cur) { released = true; return { ok: false, reason: 'missing' }; }
        if (cur.owner.token !== token) return { ok: false, reason: 'superseded', holder: holderView(cur, Date.now(), probe) };
        removeLockFile(root, file);
        released = true;
        return { ok: true, releasedAt: Date.now() };
      });
    };
    return { ok: true, token, file, record: rec, beat, release, reclaimed, lastBeat };
  }, { waitMs: 15000, staleMs: 30000 });
}

function beat(opts) {
  const o = opts || {};
  const root = path.resolve(String(o.root || DEFAULT_ROOT));
  const scope = normScope(o.scope);
  const date = String(o.date || localToday());
  const shift = normShift(o.shift);
  const token = String(o.token || '');
  if (!token) throw new Error('beat 需要 token');
  const file = lockFile(root, scope, date, shift);
  return withLock(mutexFile(root, date, shift), () => {
    const rec = readRecord(file);
    if (!rec) return { ok: false, reason: 'missing' };
    if (rec.owner.token !== token) return { ok: false, reason: 'superseded', holder: holderView(rec, Date.now(), (pid) => pidState(pid)) };
    const ttlMs = positive(o.ttlMs, Number(rec.lease && rec.lease.ttlMs) || DEFAULT_TTL_MS);
    const now = Date.now();
    rec.lease.heartbeatAt = now;
    rec.lease.ttlMs = ttlMs;
    rec.lease.expiresAt = now + ttlMs;
    writeAtomic(file, rec);
    return { ok: true, record: rec };
  }, { waitMs: 15000, staleMs: 30000 });
}

function release(opts) {
  const o = opts || {};
  const root = path.resolve(String(o.root || DEFAULT_ROOT));
  const scope = normScope(o.scope);
  const date = String(o.date || localToday());
  const shift = normShift(o.shift);
  const token = String(o.token || '');
  if (!token) throw new Error('release 需要 token');
  const file = lockFile(root, scope, date, shift);
  return withLock(mutexFile(root, date, shift), () => {
    let rec = null;
    try { rec = readRecord(file); } catch (error) { if (error.code !== 'ELOCKCORRUPT') throw error; }
    if (!rec) return { ok: false, reason: 'missing' };
    if (rec.owner.token !== token) return { ok: false, reason: 'superseded', holder: holderView(rec, Date.now(), (pid) => pidState(pid)) };
    removeLockFile(root, file);
    return { ok: true, releasedAt: Date.now() };
  }, { waitMs: 15000, staleMs: 30000 });
}

function inspect(root, filter) {
  const r = path.resolve(String(root || DEFAULT_ROOT));
  const f = filter || {};
  const now = Date.now();
  const probe = typeof f.probe === 'function' ? f.probe : (pid) => pidState(pid);
  const rows = [];
  for (const file of listLockFiles(r)) {
    let rec;
    try { rec = readRecord(file); }
    catch (error) {
      rows.push({ file, state: 'corrupt', error: error.message });
      continue;
    }
    if (f.date && rec.key.date !== f.date) continue;
    if (f.shift && rec.key.shift !== f.shift) continue;
    if (f.scope && rec.key.scope !== f.scope) continue;
    const st = recordState(rec, probe, now);
    rows.push({
      file, state: st.state, pidState: st.pidState,
      scope: rec.key.scope, date: rec.key.date, shift: rec.key.shift,
      entry: rec.owner.entry, pid: rec.owner.pid, user: rec.owner.user, host: rec.owner.host,
      startedAt: rec.owner.startedAt, heartbeatAt: rec.lease && rec.lease.heartbeatAt,
      expiresAt: rec.lease && rec.lease.expiresAt,
      ageMin: Math.round((now - Number(rec.owner.startedAt)) / 60000),
      remainingMin: Math.max(0, Math.round((Number(rec.lease && rec.lease.expiresAt) - now) / 60000)),
    });
  }
  return rows;
}

function saveSession(root, entry, data, fileOverride) {
  const r = path.resolve(String(root || DEFAULT_ROOT));
  ensureDir(r);
  const file = fileOverride ? path.resolve(String(fileOverride)) : sessionFile(r, entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, Object.assign({ schema: 1, savedAt: new Date().toISOString() }, data));
  return file;
}

function safeUser() { try { return os.userInfo().username; } catch (_) { return 'unknown'; } }
function safeHost() { try { return os.hostname(); } catch (_) { return 'unknown'; } }

module.exports = {
  ALL, DEFAULT_ROOT, DEFAULT_TTL_MS, DEFAULT_HEARTBEAT_MS, CORRUPT_STALE_MS,
  acquire, beat, release, inspect, recordState, saveSession,
  lockFile, mutexFile, sessionFile, rejectionFile, archiveDir,
  scopesOverlap, safeName, localToday,
};
