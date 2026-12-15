// check_publish_busy.js —— 一次性闸门：此刻有没有发布批次在跑（给 usb_full_refresh.ps1 的前置闸用）。
//
// 为什么单独成一条命令，而不是在 PowerShell 里重写判据：
//   「什么算正在发布」的权威定义住在 lib/publock.js（锁 + TTL + 残留判定）与 lib/heartbeat.js
//   （15 分钟心跳 = 单篇上限 480s + 篇间 2min 的余量）。这两处同时是夜间瘦身让路的判据
//   （规范/工作空间瘦身整理.md）和 9876 看板 classifyLive 的判据。在 PS 里再抄一份 TTL 数字
//   ＝第四份「三处注释互相声称一致、没有任何机器校验」的老坑（heartbeat.js 头部记的就是这事）。
//
// 判据（与瘦身让路同形，但比它严）：
//   ① auth-state/locks 里的**非残留**发布锁 → BUSY（同企业×平台串行，锁在＝真在发）
//   ② profiles/<企业>/<平台>/.publishing 心跳，mtime 年龄 < HEARTBEAT_TTL_MS 且 src='publish' → BUSY
//   ③ 同一心跳 src='watch'（open-platform 的窗口保活，人在看页面）→ 只列 WARN，不拦
//      为什么不拦：保活可以整晚挂着，拦了等于全刷永远排不上；而它不写业务数据，与拷文件不冲突。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\check_publish_busy.js [--json]
// 退码：0=IDLE（可以动盘） 1=BUSY（让路） 2=判据读不到（fail-closed，同样不许动盘）
'use strict';
const fs = require('fs');
const path = require('path');

const publock = require('../lib/publock');
const { HEARTBEAT_TTL_MS } = require('../lib/heartbeat');

const PP_ROOT = path.resolve(__dirname, '..');
const PROFILES_DIR = path.join(PP_ROOT, 'profiles');

function out(tag, msg) { console.log(`[${tag}] ${msg}`); }

function readHeartbeat(file) {
  try {
    const st = fs.statSync(file);
    let body = {};
    try { body = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* 内容坏也照样按时间判 */ }
    return { ageMs: Date.now() - st.mtimeMs, src: String(body.src || 'unknown'), ts: body.ts || null };
  } catch (e) { return null; }
}

function scanHeartbeats() {
  const hits = [];
  if (!fs.existsSync(PROFILES_DIR)) return { ok: false, hits };
  let ents;
  try { ents = fs.readdirSync(PROFILES_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()); }
  catch (e) { return { ok: false, hits, err: e.message }; }
  for (const ent of ents) {
    let plats;
    const entDir = path.join(PROFILES_DIR, ent.name);
    try { plats = fs.readdirSync(entDir, { withFileTypes: true }).filter((d) => d.isDirectory()); }
    catch (e) { continue; }
    for (const plat of plats) {
      const hb = readHeartbeat(path.join(entDir, plat.name, '.publishing'));
      if (!hb || hb.ageMs > HEARTBEAT_TTL_MS) continue;
      hits.push({ ent: ent.name, platform: plat.name, ageMin: Math.round(hb.ageMs / 60000), src: hb.src });
    }
  }
  return { ok: true, hits };
}

function main() {
  const asJson = process.argv.includes('--json');
  let locks;
  try { locks = publock.list(); }   // list() 只返回**有效**锁（残留已被 isStale 滤掉），别再抄一遍判据
  catch (e) {
    out('ERR ', `cannot read publish locks: ${e.message}`);
    if (asJson) console.log(JSON.stringify({ state: 'unknown', error: e.message }));
    process.exit(2);
  }
  const hbScan = scanHeartbeats();
  if (!hbScan.ok) {
    out('ERR ', `cannot scan profile heartbeats: ${hbScan.err || (PROFILES_DIR + ' missing')}`);
    if (asJson) console.log(JSON.stringify({ state: 'unknown', error: hbScan.err || 'profiles missing', locks: locks.map((l) => `${l.ent}/${l.platform}`) }));
    process.exit(2);
  }

  const publishing = locks.map((l) => `lock ${l.ent}/${l.platform}`);
  const beating = hbScan.hits.filter((h) => h.src !== 'watch').map((h) => `heartbeat ${h.ent}/${h.platform} (${h.ageMin}min, src=${h.src})`);
  const watching = hbScan.hits.filter((h) => h.src === 'watch').map((h) => `watch-keepalive ${h.ent}/${h.platform} (${h.ageMin}min)`);

  const busy = publishing.length + beating.length > 0;
  if (asJson) {
    console.log(JSON.stringify({
      state: busy ? 'BUSY' : 'IDLE',
      ttlMin: Math.round(HEARTBEAT_TTL_MS / 60000),
      publishing, beating, watching,
    }));
  } else {
    publishing.forEach((s) => out('BUSY', s));
    beating.forEach((s) => out('BUSY', s));
    watching.forEach((s) => out('WARN', s + ' -- 窗口保活，不拦全刷'));
    if (busy) out('BUSY', `publishing locks ${publishing.length} + fresh publish heartbeats ${beating.length} -> stand down`);
    else out('IDLE', `no active lock, no fresh publish heartbeat (TTL ${Math.round(HEARTBEAT_TTL_MS / 60000)}min); ${watching.length} watch keep-alive ignored`);
  }
  process.exit(busy ? 1 : 0);
}

main();
