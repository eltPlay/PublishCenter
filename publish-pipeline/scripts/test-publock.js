// scripts/test-publock.js —— 发布锁（企业×平台）行为自测
// 用法: node scripts/test-publock.js
// 验证硬规则（0909 加同平台串行队列时同步建立，防止回归）：
//   1. 同「企业×平台」必须排队：后来者拿不到锁，直到持有者释放
//   2. 不同平台互不阻塞：可与持锁任务并行拿到（并发能力不被误伤）
//   3. 残留锁能被接管：持有者进程已死 / 心跳超时 → 清理旧锁并接管，不会永久卡死
//   4. 同进程内两个任务也互斥（文件锁分不清同 pid，靠内存 Map 兜底）
//   5. 排队中可主动取消（授权中心「取消」按钮）
//   6. release 后锁文件不残留
//   7. 0920 故障回归：本进程孤儿锁（pid=自己、心跳新鲜、inProc 无记录）必须立刻接管，不许等满 TTL
//   9. 0921 活锁回归：残留锁的 unlink 被外部拦住（安全删除守卫）时，必须显式告警 + 按 POLL_MS 退避，
//      不许「谎报已清理 + continue 跳过退避」空转（原写法 5 秒刷 ~470 行日志、进程再也推不动）
//  10. 1031 心跳判据：pid 活着但心跳停 12 分钟 → 判残留（旧口径要等 30 分钟 TTL）
//  11. 1031 反向：心跳正常（beat/mtime 新鲜）不得误判残留
//  12. 1031 向后兼容：老锁没有 beat 字段仍按 mtime 判（新鲜放行／过期残留）
//  13. 1031：pid 已死但 mtime 新鲜 → 立即判残留（不再等 3 倍心跳）
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const publock = require('../lib/publock');
const NODE = process.execPath;
const LOCK_PATH = path.join(__dirname, '..', 'lib', 'publock.js');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 子进程：拿锁 → 持有 holdMs → 释放，打印一行 JSON {got, waited}
function spawnHolder(ent, platform, holdMs, waitMs = 20000) {
  const code = `
    const p = require(${JSON.stringify(LOCK_PATH)});
    (async () => {
      const t = Date.now();
      const h = await p.acquire(${JSON.stringify(ent)}, ${JSON.stringify(platform)}, { source: 'child' }, { waitMs: ${waitMs} });
      if (!h) { console.log(JSON.stringify({ got: false, waited: Date.now() - t })); process.exit(0); }
      console.log(JSON.stringify({ got: true, waited: Date.now() - t }));
      setTimeout(() => { h.release(); process.exit(0); }, ${holdMs});
    })();
  `;
  const c = spawn(NODE, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
  return new Promise(resolve => {
    let buf = '';
    c.stdout.on('data', d => {
      buf += d.toString();
      if (buf.includes('\n')) { try { resolve(JSON.parse(buf.trim().split('\n')[0])); } catch (e) { resolve(null); } }
    });
    c.on('exit', () => resolve(null));
  });
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

(async () => {
  try { fs.rmSync(publock.LOCK_DIR, { recursive: true, force: true }); } catch (e) {}
  const ENT = '测试企业A';

  // 1. 同企业×同平台排队
  {
    const holder = spawnHolder(ENT, 'csdn', 5000);
    await sleep(1200);
    const t = Date.now();
    const h = await publock.acquire(ENT, 'csdn', { source: 'self' }, { waitMs: 20000 });
    const waited = Date.now() - t;
    const child = await holder;
    check('同企业×同平台：后来者排队等待', !!h && waited > 2000 && !!child && child.got,
      `本进程等待 ${waited}ms，子进程先持有 ${child ? child.waited : '?'}ms`);
    if (h) h.release();
  }

  // 2. 不同平台并行不阻塞
  {
    const h1 = await publock.acquire(ENT, 'csdn', { source: 'self' }, { waitMs: 3000 });
    const t = Date.now();
    const h2 = await publock.acquire(ENT, 'sohu', { source: 'self' }, { waitMs: 3000 });
    const waited = Date.now() - t;
    check('不同平台：互不阻塞（并发能力保留）', !!h1 && !!h2 && waited < 1000, `第二个锁耗时 ${waited}ms`);
    if (h1) h1.release();
    if (h2) h2.release();
  }

  // 3. 残留锁接管（写死 pid + 过期 mtime）
  {
    fs.mkdirSync(publock.LOCK_DIR, { recursive: true });
    const f = path.join(publock.LOCK_DIR, `${ENT}__staleplat.lock`);
    fs.writeFileSync(f, JSON.stringify({ pid: 999999, owner: 'dead', ent: ENT, platform: 'staleplat', ts: Date.now() - 3600000, source: 'ghost' }));
    const past = new Date(Date.now() - 3600000);
    fs.utimesSync(f, past, past);
    const t = Date.now();
    const h = await publock.acquire(ENT, 'staleplat', { source: 'self' }, { waitMs: 3000 });
    check('残留锁（持有者已死）：自动清理并接管', !!h && Date.now() - t < 1500, `耗时 ${Date.now() - t}ms`);
    if (h) h.release();
  }

  // 4. 同进程内互斥（超时返回 null，不会自己抢自己）
  {
    const h1 = await publock.acquire(ENT, 'zhihu', { source: 'self' }, { waitMs: 2000 });
    const h2 = await publock.acquire(ENT, 'zhihu', { source: 'self2' }, { waitMs: 2000 });
    check('同进程内两个任务：也互斥（不自己抢自己）', !!h1 && h2 === null, `第二次 acquire 返回 ${h2 === null ? 'null(超时)' : '拿到锁(错误)'}`);
    if (h1) h1.release();
  }

  // 5. 排队中可主动取消（授权中心「取消」按钮）
  {
    const h1 = await publock.acquire(ENT, 'bilibili', { source: 'self' }, { waitMs: 20000 });
    let aborted = false;
    const t = Date.now();
    const h2 = await publock.acquire(ENT, 'bilibili', { source: 'self2' }, { waitMs: 20000, shouldAbort: () => { aborted = true; return true; } });
    check('排队中可取消：shouldAbort 立即放弃', h2 === null && aborted && Date.now() - t < 1500, `耗时 ${Date.now() - t}ms`);
    if (h1) h1.release();
  }

  // 6. release 后锁文件不残留
  {
    const h = await publock.acquire(ENT, 'toutiao', { source: 'self' }, { waitMs: 2000 });
    h.release();
    const left = publock.list().filter(l => l.ent === ENT && l.platform === 'toutiao');
    check('释放后锁文件清理干净', left.length === 0, `残留 ${left.length} 个`);
  }

  // 7. 自锁死回归（0920 示例企业B卡 17 分钟）：pid=本进程、心跳新鲜、inProc 无记录 → 立即接管
  {
    fs.mkdirSync(publock.LOCK_DIR, { recursive: true });
    const f = path.join(publock.LOCK_DIR, `${ENT}__selfdead.lock`);
    fs.writeFileSync(f, JSON.stringify({ pid: process.pid, owner: 'ghost-self', ent: ENT, platform: 'selfdead', ts: Date.now(), source: 'self' }));
    const nowD = new Date();
    fs.utimesSync(f, nowD, nowD);   // 心跳刻意新鲜：旧逻辑会判成「活锁」→ 干等 30 分钟 TTL
    const t = Date.now();
    const h = await publock.acquire(ENT, 'selfdead', { source: 'self' }, { waitMs: 8000 });
    const dt = Date.now() - t;
    check('自锁死自愈（本进程孤儿锁）：立即接管，不等 TTL', !!h && dt < 1500, `耗时 ${dt}ms`);
    if (h) h.release();
  }

  // 8. release 幂等 + 释放后同进程可立即重取（0920 自锁死场景的正面路径）
  {
    const h1 = await publock.acquire(ENT, 'kuaishou', { source: 'self' }, { waitMs: 2000 });
    h1.release();
    h1.release();                                  // 重复 release 不许抛异常
    const t = Date.now();
    const h2 = await publock.acquire(ENT, 'kuaishou', { source: 'self' }, { waitMs: 2000 });
    const dt = Date.now() - t;
    check('release 幂等且释放后可立即重取', !!h2 && dt < 1000, `重取耗时 ${dt}ms`);
    if (h2) h2.release();
  }

  // 9. 0921 活锁回归：残留锁 unlink 被外部拦住 → 显式告警 + 退避等待，不许空转/谎报
  {
    const f = path.join(publock.LOCK_DIR, `${ENT}__unlinkblock.lock`);
    fs.mkdirSync(publock.LOCK_DIR, { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ pid: 999998, owner: 'dead2', ent: ENT, platform: 'unlinkblock', ts: Date.now() - 3600000, source: 'ghost' }));
    const past = new Date(Date.now() - 3600000);
    fs.utimesSync(f, past, past);
    const orig = fs.unlinkSync;
    const logs = [];
    let h = null;
    fs.unlinkSync = function () { const e = new Error('EPERM: operation not permitted'); e.code = 'EPERM'; throw e; };
    const t = Date.now();
    try {
      h = await publock.acquire(ENT, 'unlinkblock', { source: 'self' }, { waitMs: 2500, log: (m) => logs.push(m) });
    } finally { fs.unlinkSync = orig; }
    const dt = Date.now() - t;
    const warned = logs.some(l => l.includes('残留锁清理失败'));
    const falseClaim = logs.some(l => l.includes('已清理并接管'));
    check('unlink 被拦：显式告警、不谎报已清理、按轮询退避（不空转）',
      h === null && warned && !falseClaim && dt >= 2000 && dt < 8000 && logs.length <= 6,
      `${dt}ms，日志 ${logs.length} 行，告警=${warned}，假接管=${falseClaim}`);
    if (h) h.release();
    try { orig.call(fs, f); } catch (e) {}
  }

  // 10-12. 1031 心跳判据回归（示例企业A3 挂页面事件）：判残留不再只看 30 分钟 TTL。
  //   用「活着的子进程 pid」当持有者，避免命中第 7 条的本进程孤儿锁分支。
  {
    const child = spawn(NODE, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    await sleep(400);
    const kid = child.pid;
    const nowMs = Date.now();
    const mk = (ageMs, extra = {}) => ({ pid: kid, ent: ENT, platform: 'hb', mtime: nowMs - ageMs, ts: nowMs - ageMs, source: 'alive', ...extra });

    // 10. pid 活着但心跳停了 12 分钟 —— 旧口径（TTL 30 分钟）返回 false，新口径必须 true
    const staleHb = publock.isStale(mk(12 * 60 * 1000));
    check('pid 活着但心跳停 12 分钟：判残留（不等 30 分钟 TTL）', staleHb === true, `isStale=${staleHb}`);

    // 11. 心跳正常（beat/mtime 都新鲜）不得误判，否则正常发布会被别人抢锁
    const freshHb = publock.isStale(mk(0, { beat: nowMs }));
    check('心跳正常（beat/mtime 新鲜）：不得误判残留', freshHb === false, `isStale=${freshHb}`);

    // 12. 老锁没有 beat 字段：仍按 mtime 判（新的放行、旧的残留）
    const legacyNew = publock.isStale(mk(0));
    const legacyOld = publock.isStale(mk(12 * 60 * 1000));
    check('老锁无 beat：仍按 mtime 判（新鲜放行／过期残留）', legacyNew === false && legacyOld === true,
      `新鲜=${legacyNew} 过期=${legacyOld}`);

    // 13. pid 已死但 mtime 新鲜：立即判残留（原逻辑要等 3 倍心跳）
    const deadFresh = publock.isStale({ pid: 999997, ent: ENT, platform: 'hb', mtime: nowMs, ts: nowMs });
    check('pid 已死但 mtime 新鲜：立即判残留', deadFresh === true, `isStale=${deadFresh}`);

    // 14. 1102 A2：探活本身失败（PATH 清空 → tasklist 起不来）＝ unknown，不是 dead。
    //     旧实现 catch 一律 return false ⇒ 把一条心跳正常的活锁判成残留抢走。
    const oldPath = process.env.PATH;
    process.env.PATH = '';
    const unknown = publock.pidState(process.pid);
    const unknownFresh = publock.isStale(mk(0, { beat: nowMs }));
    process.env.PATH = oldPath;
    check('探活失败＝unknown（不当 dead）；心跳新鲜的锁仍不判残留',
      unknown === 'unknown' && unknownFresh === false, `pidState=${unknown} isStale=${unknownFresh}`);

    try { child.kill(); } catch (e) {}
  }

  // 14-16. 1102 A2：探活三态 / 读不出的新鲜锁不许抢 / 释放只删自己的锁
  {
    check('pidState：活进程 alive、不存在的 pid dead', publock.pidState(process.pid) === 'alive' && publock.pidState(999997) === 'dead',
      `self=${publock.pidState(process.pid)} dead=${publock.pidState(999997)}`);

    // 心跳原子替换的窗口里，锁文件可能半截/读不出；旧实现把 null 当残留立刻抢。
    const f = path.join(publock.LOCK_DIR, '测试企业A__garbled.lock');
    fs.mkdirSync(publock.LOCK_DIR, { recursive: true });
    fs.writeFileSync(f, '{"pid":', 'utf8');            // 半截 JSON
    const t = Date.now();
    const h = await publock.acquire(ENT, 'garbled', { source: 'self' }, { waitMs: 1600, log: () => {} });
    const stillThere = fs.existsSync(f);
    check('读不出的新鲜锁：不许当残留抢走（等，不是 fail-open）',
      h === null && stillThere && Date.now() - t >= 1500, `${Date.now() - t}ms，文件仍在=${stillThere}`);
    if (h) h.release();
    try { fs.unlinkSync(f); } catch (e) {}

    // 被接管后，迟到的旧持有者不许删新持有者的锁
    const h2 = await publock.acquire(ENT, 'ownercheck', { source: 'self' }, { waitMs: 3000 });
    check('ownercheck 锁已拿到（前置）', !!h2);
    if (h2) {
      const f2 = path.join(publock.LOCK_DIR, '测试企业A__ownercheck.lock');
      const cur = JSON.parse(fs.readFileSync(f2, 'utf8'));
      cur.owner = 'someone-else';
      fs.writeFileSync(f2, JSON.stringify(cur), 'utf8');
      h2.release();
      const remains = fs.existsSync(f2);
      const owner = remains ? JSON.parse(fs.readFileSync(f2, 'utf8')).owner : null;
      check('release 只删自己的锁：被接管后不删别人的锁', remains && owner === 'someone-else', `文件仍在=${remains} owner=${owner}`);
      try { fs.unlinkSync(f2); } catch (e) {}
    }
  }

  try { fs.rmSync(publock.LOCK_DIR, { recursive: true, force: true }); } catch (e) {}
  const failed = results.filter(r => !r.ok);
  console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
})();
