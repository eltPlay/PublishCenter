// lib/publock.js —— 发布互斥锁（企业 × 平台 维度，跨进程生效）
// 0909 定：CDP 端口是按「平台」固定分配的（auth-manager/platforms.js / config.json：CSDN 恒 9234...），
// 没有企业维度，所以同一平台的两个任务必然抢同一个 Chrome 实例：
//   - 跨企业：driver.ensureChrome 校验 profile 不匹配 → taskkill /F 杀掉对方（lib/driver.js:93），发布中途互杀；
//   - 同企业：profile 匹配，复用同一实例，两个任务各开一个 page 抢同一个编辑器 → 串台。
// 本锁让「同企业×同平台」的任务排队等待，而不是抢端口。不同平台之间不受影响，仍可完全并行。
//
// 锁落在文件系统（auth-state/locks/），因此 index.js（CLI）与 9876 授权中心两个互相不感知的
// 进程共用同一把锁。同进程内的并发由内存 Map 兜住（pid 相同导致文件锁无法区分持有者）。
//
// 锁的持有区间 = 单篇发布全程（含篇间防风控休息）——休息期若释放锁，别人会在休息窗口抢走端口。
const fs = require('fs');
const path = require('path');
// 0924：同 driver.js —— execSync 走 exec-safe 兜底（管道 EBUSY 时改文件 fd）
const { execSync } = require('./exec-safe');

const LOCK_DIR = path.join(__dirname, '..', 'auth-state', 'locks');
const TTL_MS = 30 * 60 * 1000;                 // 持锁硬上限 30 分钟：单篇上限 480s + 篇间休息，超时视为残留
const HEARTBEAT_MS = 60 * 1000;                // 心跳续期间隔（刷新 mtime + 写 beat，证明持有者还活着）

// 1031：心跳停摆阈值（默认 10 分钟）——**改这里就改 config.json 的 behavior.lockStaleMs**，
//   临时覆盖用环境变量 PUBLOCK_STALE_MS（毫秒），都不给才用下面的默认值。
// 为什么单独一个阈值：TTL_MS 原本既要当「心跳停多久算死」又要当「持锁硬上限」，于是一条挂住的
//   发布要干等满 30 分钟才放手。1031 实测：示例企业A3 一条发布挂在页面上、node 进程一直活着，心跳
//   （60 秒刷 mtime）照常跑，锁因此永远「有效」，整班 retry 16 条、12:05 起每小时都被计划任务以
//   「已有实例」拒掉。心跳只证明进程没被事件循环卡死，不证明发布在推进——真正卡住的篇目由
//   index.js 的单篇硬超时（config.json behavior.itemTimeoutMs）收口，这里只负责「进程层面已失联」。
const DEFAULT_STALE_MS = 10 * 60 * 1000;
const STALE_MS = resolveStaleMs();

function resolveStaleMs() {
  try {
    const env = Number(process.env.PUBLOCK_STALE_MS);
    if (Number.isFinite(env) && env > 5000) return env;
  } catch (e) {}
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
    const v = Number(cfg && cfg.behavior && cfg.behavior.lockStaleMs);
    if (Number.isFinite(v) && v > 5000) return v;
  } catch (e) {}
  return DEFAULT_STALE_MS;
}
const DEFAULT_WAIT_MS = 120 * 60 * 1000;       // 默认最长排队 2 小时
const POLL_MS = 2000;                          // 排队轮询间隔

const inProc = new Map();                      // key → { owner, meta }：同进程互斥（文件锁分不清同 pid 的两个任务）

function ensureDir() { try { fs.mkdirSync(LOCK_DIR, { recursive: true }); } catch (e) {} }
function safeName(s) { return String(s || '').replace(/[\\/:*?"<>|]/g, '_'); }
function lockFile(ent, platform) { return path.join(LOCK_DIR, `${safeName(ent)}__${safeName(platform)}.lock`); }
function stamp() { return Date.now() + '_' + Math.random().toString(36).slice(2, 8); }

function readLock(file) {
  try {
    const lk = JSON.parse(fs.readFileSync(file, 'utf8'));
    let mt;
    try { mt = fs.statSync(file).mtimeMs; } catch (e) { return null; }
    return { ...lk, mtime: mt };
  } catch (e) { return null; }
}

// 1102 A2：区分「锁文件不存在」「读不出（半截 JSON / 无权限）」「读到」。
// 旧实现把后两者都当 null ⇒ isStale(null)=true ⇒ 立刻抢锁：心跳原子写的几百微秒窗口
// 里，另一个进程就可能把一条活锁清掉。读不出且**新鲜**时只能等，不能抢。
function lockInfo(file) {
  const lk = readLock(file);
  if (lk) return { state: 'ok', lk };
  let st = null;
  try { st = fs.statSync(file); } catch (e) { return { state: 'missing', lk: null }; }
  return { state: 'unreadable', lk: null, mtime: st.mtimeMs };
}

// Windows 用 tasklist（process.kill(pid,0) 在 Windows 语义不可靠），其他平台用 signal 0。
// 1102 P0/A2：改动前只返回 true/false——**探活本身失败也被当成「进程已死」**，于是
//   安全软件拦 tasklist、管道 EBUSY、权限不足时会去抢一条活着的锁，两个进程同时发同一个账号。
//   改成三态：alive / dead / unknown；unknown 只说明「问不到」，不能当死。
function pidState(pid) {
  if (!pid || !/^\d+$/.test(String(pid))) return 'dead';
  try {
    if (process.platform === 'win32') {
      const out = execSync(`tasklist /FI "PID eq ${pid}" /NH`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      return out.split(/\r?\n/).some(l => l.trim().startsWith(String(pid)) || l.includes('.exe')) ? 'alive' : 'dead';
    }
    process.kill(Number(pid), 0);
    return 'alive';
  } catch (e) {
    // ESRCH＝确实没有这个进程；其余（权限/被拦/管道忙）＝探活失败，不许据此判死
    return (e && e.code === 'ESRCH') ? 'dead' : 'unknown';
  }
}
function pidAlive(pid) { return pidState(pid) === 'alive'; }   // 兼容旧调用方（只回答「确认活着」）

// 残留判定：超时未释放、或持有者进程已死（含心跳停摆 + pid 不存在双重确认）
// 0920 增（自锁死根治）：锁文件持有者 pid 就是本进程、但 inProc 里已没有对应记录 →
//   这必然是本进程某次 release() 的 unlink 失败留下的孤儿锁（0920 示例企业B卡 17 分钟的根因）：
//   文件在、"持有者活着"，旧逻辑会判成正常活锁，同进程下一篇就一直「等自己释放」直到 30 分钟 TTL。
//   按 pid 自认立刻接管即可；pid 不同的进程不会命中这条分支，不会误伤别人的锁。
function isStale(lk) {
  if (!lk) return true;
  if (Number(lk.pid) === process.pid && !inProc.has(`${lk.ent}/${lk.platform}`)) return true;
  // 1031：pid 不在就立刻判残留。原逻辑要「心跳也停了」才认（now - mtime > 3*HEARTBEAT），
  //   pid 复用/僵尸进程场景下会白等满 TTL——而 pid 不在的证据本身就足够强。
  const state = pidState(lk.pid);
  if (state === 'dead') return true;
  // 1102 A2：问不到（unknown）不等于死了——继续用心跳/硬上限判，宁可按时间等，也不抢活锁。
  const now = Date.now();
  // 1031：优先看 beat（心跳回写的时间戳），没有 beat 的老锁退回 mtime——老锁口径不变。
  const hasBeat = Number.isFinite(Number(lk.beat)) && Number(lk.beat) > 0;
  const last = hasBeat ? Number(lk.beat) : lk.mtime;
  if (!Number.isFinite(last)) return true;
  if (now - last > STALE_MS) return true;
  // 兜底：心跳在跑但 beat/mtime 都没再更新（写盘一直失败）——按硬上限收，避免永远有效。
  if (now - lk.mtime > TTL_MS) return true;
  return false;
}

function tryCreate(file, data) {
  let fd;
  try { fd = fs.openSync(file, 'wx'); }
  catch (e) {
    // 1029 P1/A3：只有 EEXIST 才是「有人持有」。目录不可用/权限/磁盘满若也返回 false，
    //   调用方会拿到 null 锁 → isStale(null)=true → unlink 失败 → existsSync=false →
    //   continue 跳过退避，同步空转（夹具实测 1.5s 内 23 492 次 openSync，事件循环被冻住）。
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
  try { fs.writeSync(fd, JSON.stringify(data)); } finally { try { fs.closeSync(fd); } catch (e) {} }
  return true;
}

// 1031：心跳除了刷 mtime，还把 beat 时间戳回写进锁体（**原子替换**：先写 .hb 再 rename，
//   否则读方可能读到半截 JSON → readLock 返回 null → isStale(null)=true → 把活锁当残留抢走）。
function startHeartbeat(file) {
  const t = setInterval(() => {
    let beatOk = false;
    try {
      const lk = JSON.parse(fs.readFileSync(file, 'utf8'));
      lk.beat = Date.now();
      const tmp = file + '.hb';
      fs.writeFileSync(tmp, JSON.stringify(lk));
      fs.renameSync(tmp, file);
      beatOk = true;
    } catch (e) {}
    if (!beatOk) { try { fs.utimesSync(file, new Date(), new Date()); } catch (e) {} }
  }, HEARTBEAT_MS);
  if (t.unref) t.unref();
  return t;
}

/**
 * 获取「企业 × 平台」发布锁。拿不到就排队等待，直到 waitMs 超时。
 * @returns {Promise<{release:Function, key:string, meta:object, waitedMs:number}|null>} 超时返回 null
 */
async function acquire(ent, platform, meta = {}, opts = {}) {
  const { waitMs = DEFAULT_WAIT_MS, onWait = null, shouldAbort = null, log = () => {} } = opts;
  ensureDir();
  const key = `${ent}/${platform}`;
  const file = lockFile(ent, platform);
  const owner = stamp();
  const data = { pid: process.pid, owner, ent, platform, ts: Date.now(), source: meta.source || 'unknown', jobId: meta.jobId || null, title: meta.title || null };
  const started = Date.now();

  for (;;) {
    // 同进程内先过内存锁（文件锁无法区分同 pid 的多个任务）
    const mine = inProc.get(key);
    if (mine && mine.owner !== owner) {
      // fallthrough：视为被占，走等待
    } else if (tryCreate(file, data)) {
      inProc.set(key, { owner, meta: data });
      const hb = startHeartbeat(file);
      let released = false;
      return {
        key, meta: data, waitedMs: Date.now() - started,
        release() {
          if (released) return;
          released = true;
          clearInterval(hb);
          // 0920 定：无条件清 inProc。released 标志已保证幂等，原先的 owner 比对在 meta 串掉时
          // 反而会把幽灵记录留在内存里，下一篇同进程任务直接卡在内存锁这一层。
          try { inProc.delete(key); } catch (e) {}
          // 1102 A2：删之前先确认锁还是自己的。旧实现无条件 unlink——锁被 isStale 接管后，
          //   迟到的旧持有者会把**新持有者**的锁删掉，于是第三个进程也能进来，两人同时发同一账号。
          let cur = null;
          try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* 读不出下面按「可能不是自己的」处理 */ }
          const readable = cur && typeof cur === 'object';
          if (readable && cur.owner && cur.owner !== owner) {
            log(`⚠ 释放发布锁跳过：${key} 已被另一个持有者接管（owner=${cur.owner}），不删别人的锁`);
            return;
          }
          if (!readable) {
            let exists = false;
            try { exists = fs.existsSync(file); } catch (e) { exists = false; }
            if (exists) {
              log(`⚠ 释放发布锁跳过：${key} 锁文件读不出持有者（可能是别人的新锁），留给 isStale 判定`);
              return;
            }
          }
          // 0920 定：unlink 失败不再静默吞掉。吞掉之后锁文件残留，同进程下一篇就「等自己释放」，
          // 最长干等到 30 分钟 TTL（0920 示例企业B实测 17 分钟零进展，9876 的 /api/check/<平台> 一起挂死）。
          // 只记日志不抛出：release 多在发布成功后的收尾路径上调用，抛出会把已成功的发布打成失败。
          let err = null;
          try { fs.unlinkSync(file + '.hb'); } catch (e) {}   // 心跳原子写的临时件（1031）
          try { fs.unlinkSync(file); } catch (e) { err = e; }
          let still = false;
          try { still = fs.existsSync(file); } catch (e) { still = false; }
          if (still) {
            log(`⚠ 释放发布锁失败：${key} 锁文件仍在（${file}${err ? '，' + (err.code || err.message) : ''}）；内存记录已清，残留文件交由 isStale 自愈接管`);
          }
        }
      };
    }

    const waited = Date.now() - started;
    if (waited >= waitMs) {
      const lk = readLock(file);
      log(`⏳ 排队超时（${Math.round(waited / 1000)}s）仍拿不到 ${key} 发布锁，持有者: ${lk ? (lk.source + ' pid=' + lk.pid) : '未知'}`);
      return null;
    }
    const info = lockInfo(file);
    const lk = info.lk;
    if (info.state === 'missing') continue;             // 刚好被别人释放：立刻重试抢，不必睡 2 秒
    // 读不出的新鲜锁＝可能正被心跳原子替换，等下一轮；只有老到超过心跳阈值才敢清。
    const stale = info.state === 'unreadable' ? (Date.now() - info.mtime > STALE_MS) : isStale(lk);
    if (stale) {
      // 0921 修（活锁 + 静默降级）：原写法 `try{unlink}catch{}` 吞掉失败、照样打印「已清理并接管」，
      //   紧接着 `continue` **跳过本循环底部的退避 sleep** —— 一旦 unlink 被外部拦住（实测：WorkBuddy
      //   侧的安全删除守卫会把 os.remove 改成移入回收站，批量阈值一到就整段拒绝），文件仍在、isStale
      //   判据也不变 ⇒ 无 sleep 的死循环，把日志刷到每 5 秒 ~470 行、进程再也推不动（0921 示例企业A CSDN
      //   第 2 篇就卡在这里）。判据只有「文件真的没了」才算接管成功。
      let err = null;
      try { fs.unlinkSync(file); } catch (e) { err = e; }
      let still = false;
      try { still = fs.existsSync(file); } catch (e) { still = false; }
      if (!still) {
        log(`🧹 ${key} 发现残留锁（${lk ? 'pid=' + lk.pid + ' 已退出或超时' : '空文件'}），已清理并接管`);
        continue;                                  // 真清了 → 立刻重试抢锁（这一跳不空转）
      }
      // 清理失败 = 显式告警，绝不静默当成「清掉了」；随后**落到下面的等待分支**按 POLL_MS 退避，
      //   由 waitMs 兜底超时退出。宁可慢，也不许把进程烧成死循环。
      log(`⚠ ${key} 残留锁清理失败（文件仍在 ${file}${err ? '，' + (err.code || err.message) : ''}）→ 改为按 ${POLL_MS}ms 轮询等待，不再立即重试`);
    }
    if (typeof shouldAbort === 'function' && shouldAbort()) {
      log(`⏹ 排队已取消：${key}（等待 ${Math.round(waited / 1000)}s 后主动放弃）`);
      return null;
    }
    if (typeof onWait === 'function') onWait({ holder: lk, waitedMs: waited });
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}

/** 非阻塞探测：给 UI / 授权流程提示用，不参与排队 */
function peek(ent, platform) {
  const file = lockFile(ent, platform);
  if (inProc.has(`${ent}/${platform}`)) return { locked: true, holder: inProc.get(`${ent}/${platform}`).meta };
  const info = lockInfo(file);
  if (info.state === 'missing') return { locked: false, holder: null };
  // 1102 A2：读不出就当「占着」（fail-closed）——显示成空闲会诱导人工连点，实际抢不到锁。
  if (info.state === 'unreadable') return { locked: true, holder: null, unreadable: true };
  if (isStale(info.lk)) return { locked: false, holder: null };
  return { locked: true, holder: info.lk };
}

/** 列出全部有效锁（前端「排队中」展示） */
function list() {
  ensureDir();
  const out = [];
  try {
    for (const f of fs.readdirSync(LOCK_DIR)) {
      if (!f.endsWith('.lock')) continue;
      const lk = readLock(path.join(LOCK_DIR, f));
      if (lk && !isStale(lk)) out.push(lk);
    }
  } catch (e) {}
  return out;
}

module.exports = { acquire, peek, list, isStale, pidAlive, pidState, readLock, lockInfo, LOCK_DIR, TTL_MS, STALE_MS, HEARTBEAT_MS };
