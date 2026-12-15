// lib/file-lock.js —— 跨进程「读-改-写」互斥（1102 P0）。
//
// 为什么需要：state.js 的落账、daily_run_guard 的记账都是「读整份 JSON → 改几行 → rename 回去」。
// 没有互斥时两个进程读到同一旧版，后写者把先写者的行整段盖掉：1102 实测 6 进程落账 360 条
// 只剩 85 条、12 个并发 mark 只剩 4 行，**全部退 0、没有任何报错**。
//
// 只锁这一小段（毫秒级），发布本身仍在锁外。锁文件用 `wx` 独占创建；持有者崩溃留下的
// 陈旧锁超过 staleMs 允许接管，避免一次崩溃把账本永久锁死。
'use strict';
const fs = require('fs');

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) { Atomics.wait(SLEEP_BUF, 0, 0, ms); }

// Windows 上锁文件刚被创建/删除或被杀毒软件扫描时，wx  open 还可能返回 EPERM/EACCES/EBUSY。
// 这些和 EEXIST 一样是抢锁竞争，不能在第 28 行直接终止整个落账进程；其他错误仍立即抛出。
const BUSY_ERRORS = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const BASE_DELAY_MS = 20;
const MAX_DELAY_MS = 200;

function acquire(file, opts) {
  const o = opts || {};
  const staleMs = Number(o.staleMs) > 0 ? Number(o.staleMs) : 2 * 60 * 1000;
  const waitMs = Number(o.waitMs) > 0 ? Number(o.waitMs) : 2000;
  const maxAttempts = Math.max(2, Math.ceil(waitMs / BASE_DELAY_MS) + 1);
  const lp = file + '.lock';
  const deadline = Date.now() + waitMs;
  let attempts = 0;
  let lastError = null;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lp, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      fs.closeSync(fd);
      fd = null;
      return () => { try { fs.rmSync(lp, { force: true }); } catch (_) {} };
    } catch (e) {
      if (fd !== null) {                                   // 只清理本次已独占创建的锁
        try { fs.closeSync(fd); } catch (_) {}
        try { fs.rmSync(lp, { force: true }); } catch (_) {}
      }
      if (!BUSY_ERRORS.has(e.code)) throw e;
      attempts++;
      lastError = e;

      // stat 失败时不能按 Infinity 年龄去删锁：锁可能恰好在此时被别的进程重建。
      let age = null;
      try { age = Date.now() - fs.statSync(lp).mtimeMs; }
      catch (statErr) {
        if (statErr.code !== 'ENOENT' && !BUSY_ERRORS.has(statErr.code)) throw statErr;
      }
      if (age !== null && age > staleMs) {                 // 持有者崩了：允许接管
        try { fs.rmSync(lp, { force: true }); } catch (_) {}
      }

      if (attempts >= maxAttempts || (attempts > 1 && Date.now() >= deadline)) {
        if (lastError.code !== 'EEXIST') throw lastError;
        throw new Error('文件被其它进程占用超过 ' + Math.round(waitMs / 1000) + ' 秒: ' + file,
          { cause: lastError });
      }

      // 20–49ms 起步，逐次翻倍并加抖动，最多约 200–229ms；总等待仍受 deadline 约束。
      const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(4, attempts - 1));
      sleepMs(delay + Math.floor(Math.random() * 30));
    }
  }
}

// 把 fn 包在锁里；fn 抛错也一定释放。
function withLock(file, fn, opts) {
  const release = acquire(file, opts);
  try { return fn(); } finally { release(); }
}

module.exports = { acquire, withLock };
