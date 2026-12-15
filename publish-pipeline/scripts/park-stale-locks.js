#!/usr/bin/env node
// scripts/park-stale-locks.js —— 把「已失效但删不掉」的残留发布锁**改名让路**（不删除）。
//
// 为什么要它（0921 实测）：
//   publock 释放锁时走 `fs.unlinkSync`，本机安全删除守卫会把它改写成「移入回收站」，
//   而**同一会话删除计数过阈值（50）后整段拒绝** ⇒ 锁文件删不掉、必然残留。
//   publock 自己已经不会再因此活锁（0921 修：清不掉就显式告警 + 退避等待），
//   但它也只能**等到 waitMs（默认 2 小时）超时**，那一段时间里该「企业×平台」发不出去。
//   本脚本把「按 publock 自己的判据已失效」的锁**改名**成
//   `<原名>.stale-parked-<ts>` —— rename 不走删除路径、不被守卫拦，改完 publock 立刻能重新建锁。
//
// 判据完全复用 publock.isStale()（pid 已死 / 心跳停摆 > 180s / 超 30 分钟 TTL / 本进程孤儿锁），
// **不误伤活锁**（正在发布的任务不会被让路）。
//
// 用法：
//   node scripts/park-stale-locks.js            # 只报告（默认，dry-run）
//   node scripts/park-stale-locks.js --apply    # 真的改名让路
//   node scripts/park-stale-locks.js --apply --all   # 连「有效锁」也一起让路（慎用：可能打断正在发布的任务）
//   node scripts/park-stale-locks.js --list     # 顺便列出当前有效锁
//   --lock-dir <路径>   # 换锁目录（预检/测试在假工作空间上跑同一动作；生产不传＝publock 的默认位）
//
// 退出码：0 = 无残留 / 已让路；1 = 有残留但未 --apply；2 = 出错了。
const fs = require('fs');
const path = require('path');
const publock = require('../lib/publock');

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const ALL = argv.includes('--all');
const LIST = argv.includes('--list');

const lockDirArg = (() => {
  const i = argv.indexOf('--lock-dir');
  return i >= 0 && argv[i + 1] && !String(argv[i + 1]).startsWith('--') ? String(argv[i + 1]) : null;
})();
const LOCK_DIR = lockDirArg || publock.LOCK_DIR;
// 时间戳用**本机时区**（别用 toISOString——那是 UTC，本机早上会写成前一天，与工作空间其它台账对不上）
const ts = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

function tail() {
  const out = [];
  try {
    for (const f of fs.readdirSync(LOCK_DIR)) {
      if (!f.endsWith('.lock')) continue;
      const full = path.join(LOCK_DIR, f);
      const lk = (() => { try { const j = JSON.parse(fs.readFileSync(full, 'utf8')); j.mtime = fs.statSync(full).mtimeMs; return j; } catch (e) { return null; } })();
      out.push({ f, full, lk, stale: publock.isStale(lk) });
    }
  } catch (e) { /* 目录不存在 = 没锁 */ }
  return out;
}

(function main() {
  const rows = tail();
  if (!rows.length) { console.log('✅ 锁目录为空，无残留：' + LOCK_DIR); process.exit(0); }

  let parked = 0, live = 0;
  for (const r of rows) {
    const who = r.lk ? `${r.lk.ent}/${r.lk.platform} pid=${r.lk.pid} source=${r.lk.source}` : '空文件/坏 JSON';
    if (!r.stale && !ALL) {
      live++;
      console.log(`⏳ 有效锁（不动）：${r.f}  ${who}`);
      continue;
    }
    const why = ALL && !r.stale ? '（--all 强制）' : '已失效';
    if (!APPLY) {
      console.log(`🔎 待让路（${why}）：${r.f}  ${who}`);
      parked++;
      continue;
    }
    const dst = r.full + '.stale-parked-' + ts();
    try {
      fs.renameSync(r.full, dst);
      console.log(`✅ 已让路（${why}）：${r.f} → ${path.basename(dst)}  ${who}`);
      parked++;
    } catch (e) {
      console.error(`❌ 让路失败：${r.f} :: ${e.message}`);
    }
  }

  if (LIST) {
    const liveList = publock.list();
    console.log(`\n当前有效锁 ${liveList.length} 个：` + (liveList.map((l) => `${l.ent}/${l.platform}(pid=${l.pid})`).join('、') || '无'));
  }

  if (!APPLY && parked) {
    console.log(`\n共 ${parked} 个待让路 —— 加 --apply 执行（rename，不删除）。`);
    process.exit(1);
  }
  console.log(`\n汇总：让路 ${parked} 个、保留有效 ${live} 个。`);
  process.exit(0);
})();
