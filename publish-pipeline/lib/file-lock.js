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

function acquire(file, opts) {
  const o = opts || {};
  const staleMs = Number(o.staleMs) > 0 ? Number(o.staleMs) : 2 * 60 * 1000;
  const waitMs = Number(o.waitMs) > 0 ? Number(o.waitMs) : 5000;
  const lp = file + '.lock';
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lp, 'wx');
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() })); }
      finally { fs.closeSync(fd); }
      return () => { try { fs.rmSync(lp, { force: true }); } catch (_) {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let age = Infinity;
      try { age = Date.now() - fs.statSync(lp).mtimeMs; } catch (_) { continue; }
      if (age > staleMs) {                                 // 持有者崩了：允许接管
        try { fs.rmSync(lp, { force: true }); } catch (_) {}
        continue;
      }
      if (Date.now() > deadline) throw new Error('文件被其它进程占用超过 ' + Math.round(waitMs / 1000) + ' 秒: ' + file);
      sleepMs(20 + Math.floor(Math.random() * 30));
    }
  }
}

// 把 fn 包在锁里；fn 抛错也一定释放。
function withLock(file, fn, opts) {
  const release = acquire(file, opts);
  try { return fn(); } finally { release(); }
}

module.exports = { acquire, withLock };
