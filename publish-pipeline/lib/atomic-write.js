// lib/atomic-write.js —— 共享台账与状态文件的**唯一**落盘形态：同卷 tmp + rename 原子替换。
//
// 为什么单独成模块（1014）：原子写此前只散在 state.js / site-ledger.js / publish-feed.js 三处内联，
// 其余写点全是裸 writeFileSync —— enterprises.json（企业与端口偏移）、auth-state/<企业>.json、
// .publishing 发布心跳、.login.json、out/report-*.json。这些文件都有**另一个进程在读**：
//   · 心跳读到半截 ⇒ 空闲回收判不出「正在发布」⇒ 敢关正在跑的实例；
//   · 账本读到半截 ⇒ 合并时当成空 ⇒ 别家企业的键被整体抹掉（0917 事故的第二种形状）。
// ⚠ 本模块只负责「怎么写」；「写哪些键」的脏键合并语义仍归 state.js（两处语义别混）。
const fs = require('fs');

// Windows 上目标文件正被另一个进程读/替换时，rename 会抛 EPERM/EBUSY/EACCES；
// 这不是坏盘，是几百毫秒的竞态。1102 的 6 进程夹具里 5 个进程因此崩掉、360 条只落 85 条。
const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) { Atomics.wait(SLEEP_BUF, 0, 0, ms); }

function renameWithRetry(tmp, file) {
  let last = null;
  for (let i = 0; i < 5; i++) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      last = e;
      if (!RETRYABLE.has(e.code) || i === 4) break;
      sleepMs(20 * (i + 1));                              // 20/40/60/80ms
    }
  }
  throw last;
}

/**
 * JSON 原子写：先落 <file>.tmp-<pid>，再 rename 覆盖目标。
 * 失败时清掉 tmp 残件后照抛——静默吞写盘失败就是这个工作空间最贵的一类 bug。
 */
function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    renameWithRetry(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    throw e;
  }
}

module.exports = { writeJsonAtomic };
