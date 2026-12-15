// lib/sq-pub-dispatch.js —— 示例企业A顺企发布调度判据（1103 优化②）：从批次文件 + progress + 发布锁
// 三方状态算出「这轮该发哪些账号的哪些批次」。纯函数、无副作用（fs 读文件除外），
// 供 sq-publish-worker.js 与 test-sq-publish-worker.js 共同 require——判据只允许这一份正本。
//
// 判据：
//   - 批次 item 跳过 progress 里 done/blocked 的（断点续发，不重复）；
//   - 同账号多批次只发一个（publock 同账号串行，并行起两个毫无意义）；
//   - 账号有活锁（agent 正在发）→ 这轮让开；
//   - 1112 加：`quotaDefer` 等于**今天**的条目这轮跳过（当日额度已确认用尽，再撞只是烧浏览器），
//     日期串过了一夜自然不再相等 ⇒ 次日 00:00 后第一哨自动回到待发面（不需要定时器，也不需要人记）。
'use strict';
const fs = require('fs');

// 本地日期串（顺企额度按 Asia/Shanghai 自然日重置，UTC 日会差一天）
function localDate(d) {
  const x = d || new Date();
  return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
}

function collectPending(batchFiles, progress, isLocked, today) {
  const dayKey = today || localDate();
  const tasks = [];
  const seenEnt = new Set();
  for (const f of batchFiles) {
    let items;
    try { items = JSON.parse(fs.readFileSync(f, 'utf8')); }
    catch (e) { continue; }
    if (!Array.isArray(items)) continue;
    const byEnt = new Map();
    for (const it of items) {
      const ent = String(it.enterprise || '');
      const key = ent + ':' + it.id + ':shunqi';
      const rec = (progress || {})[key] || {};
      const st = rec.status;
      if (st === 'done' || st === 'blocked') continue;
      // 1112：当日已判「额度用尽」的条目今天不再撞；隔天 dayKey 变了自动回到待发面
      if (rec.quotaDefer && rec.quotaDefer === dayKey) continue;
      if (!byEnt.has(ent)) byEnt.set(ent, []);
      byEnt.get(ent).push(it);
    }
    for (const [ent, arr] of byEnt) {
      if (seenEnt.has(ent)) continue;
      if (isLocked(ent, 'shunqi')) continue;
      seenEnt.add(ent);
      tasks.push({ file: f, ent, remaining: arr.length });
    }
  }
  return tasks;
}

module.exports = { collectPending, localDate };
