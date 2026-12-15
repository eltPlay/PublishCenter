'use strict';
// test-daily-shift-lock.js —— 每日发布班单跑锁的回归夹具（auto 桶，纯临时目录，不碰生产锁）。
//
// 覆盖用户 1207 定的四条硬约束：
//   1) 并发双启：同一 scope/date/shift 8 个进程同时抢，恰好 1 个真跑；
//   2) 拒绝留痕：每个被拒进程都在 rejections.jsonl 留下「谁/何时/被哪把锁挡住」；
//   3) 崩溃回收：持有者进程退出（未 release）后下一个入口能自动接管，无需人工清锁；
//      会话型持有者（pid=0）租约过期同样自动回收；
//   4) 跨企业不误伤：两个不同企业可同时持有；all 与具名企业互斥；不同班次互不冲突。
//
// 运行：runtime\node\node.exe publish-pipeline\scripts\test-daily-shift-lock.js
// 退出码：0=全过；1=有失败。

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork, spawnSync } = require('child_process');
const lock = require('../lib/daily-shift-lock');

const DATE = '2026-12-07';
const CLI = path.join(__dirname, 'daily_shift_lock.js');

if (process.argv[2] === '--child') {
  const opts = JSON.parse(process.argv[3] || '{}');
  let release = null;
  const send = (m) => { try { process.send(m); } catch (_) {} };
  process.on('message', (m) => {
    if (!m || m.cmd !== 'go') return;
    try {
      const o = Object.assign({}, opts, { ownerPid: opts.ownerPid === undefined ? process.pid : opts.ownerPid });
      if (opts.probeAlive) o.probe = () => 'alive';
      const r = lock.acquire(o);
      if (r.ok) release = r.release;
      send({ ok: r.ok, reason: r.reason, holder: r.holder, token: r.token, file: r.file });
      if (opts.mode === 'die') setTimeout(() => process.exit(0), 60);
    } catch (error) { send({ error: error.message }); }
  });
  process.on('message', (m) => {
    if (!m || m.cmd !== 'release') return;
    let x = null;
    try { x = release ? release() : null; } catch (error) { x = { ok: false, error: error.message }; }
    send({ released: x });
    setTimeout(() => process.exit(0), 30);
  });
  process.send({ ready: true });
} else {
  (async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-shift-lock-'));
    let rootNo = 0;
    const newRoot = () => { const r = path.join(base, 'case-' + (++rootNo)); fs.mkdirSync(r, { recursive: true }); return r; };
    const children = [];
    let passed = 0;
    let total = 0;
    const test = async (name, fn) => {
      total++;
      try { await fn(); passed++; console.log('PASS ' + name); }
      catch (error) { console.log('FAIL ' + name + '\n  ' + (error && error.stack ? error.stack.split('\n').slice(0, 4).join('\n  ') : error)); }
    };
    const spawnChild = (opts) => {
      const child = fork(__filename, ['--child', JSON.stringify(opts)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      children.push(child);
      const ready = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('message', (m) => (m && m.ready ? resolve() : reject(new Error('child not ready'))));
      });
      const result = new Promise((resolve, reject) => {
        child.once('error', reject);
        // 注意：ready 消息先到，不能用 once（会被 ready 吃掉，后面的结果永远收不到）。
        child.on('message', (m) => { if (m && ('ok' in m || m.error)) resolve(m); });
      });
      return { child, ready, result };
    };
    const waitExit = (child) => new Promise((resolve) => child.once('exit', resolve));
    const readRejections = (root) => {
      const f = lock.rejectionFile(root);
      if (!fs.existsSync(f)) return [];
      return fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    };

    try {
      await test('并发双启：同 scope/date/shift 8 进程恰好 1 个拿到锁，7 个被拒且留痕', async () => {
        const root = newRoot();
        const kids = [];
        for (let i = 0; i < 8; i++) {
          kids.push(spawnChild({ root, scope: 'all', date: DATE, shift: 'daily', entry: 'child-' + i, ttlMs: 60000, mode: 'hold', probeAlive: true }));
        }
        await Promise.all(kids.map((k) => k.ready));
        kids.forEach((k) => k.child.send({ cmd: 'go' }));
        const results = await Promise.all(kids.map((k) => k.result));
        const winners = results.filter((r) => r.ok);
        assert.equal(winners.length, 1, 'winners=' + JSON.stringify(results));
        const denied = results.filter((r) => r.ok === false);
        assert.equal(denied.length, 7);
        assert.ok(denied.every((r) => r.reason === 'locked'), JSON.stringify(denied));
        assert.ok(denied.every((r) => r.holder && r.holder.entry && r.holder.token), JSON.stringify(denied[0]));
        const rej = readRejections(root);
        assert.equal(rej.length, 7, 'rejections=' + rej.length);
        for (const row of rej) {
          assert.equal(row.event, 'denied');
          assert.equal(row.scope, 'all');
          assert.equal(row.date, DATE);
          assert.equal(row.shift, 'daily');
          assert.ok(row.at && row.entry && row.pid, JSON.stringify(row));
          assert.ok(row.holder && row.holder.entry && row.holder.startedAt, JSON.stringify(row.holder));
          assert.ok(row.lockFile && fs.existsSync(row.lockFile) || row.lockFile, 'lockFile=' + row.lockFile);
        }
        const exits = kids.map((k) => waitExit(k.child));
        kids.forEach((k) => k.child.send({ cmd: 'release' }));
        await Promise.all(exits);
      });

      await test('崩溃回收：持有者进程退出（未 release）后下一个入口自动接管', async () => {
        const root = newRoot();
        const k = spawnChild({ root, scope: '示例企业D', date: DATE, shift: 'daily', entry: 'crashed', ttlMs: 120000, mode: 'die', probeAlive: false });
        const exited = waitExit(k.child);
        await k.ready;
        k.child.send({ cmd: 'go' });
        const r1 = await k.result;
        assert.equal(r1.ok, true, JSON.stringify(r1));
        await exited;
        const r2 = lock.acquire({ root, scope: '示例企业D', date: DATE, shift: 'daily', entry: 'after-crash', ownerPid: 0 });
        assert.equal(r2.ok, true, JSON.stringify(r2));
        assert.ok(r2.reclaimed.some((x) => x.reason === 'dead'), JSON.stringify(r2.reclaimed));
        const archived = fs.readdirSync(lock.archiveDir(root)).filter((f) => f.includes('dead'));
        assert.ok(archived.length >= 1, 'archive=' + JSON.stringify(fs.readdirSync(lock.archiveDir(root))));
        r2.release();
      });

      await test('租约过期：会话型持有者（pid=0）停止心跳后自动回收', async () => {
        const root = newRoot();
        const a = lock.acquire({ root, scope: '示例企业A', date: DATE, shift: 'daily', entry: 'session-a', ownerPid: 0, ttlMs: 120 });
        assert.equal(a.ok, true, JSON.stringify(a));
        await new Promise((r) => setTimeout(r, 220));
        const b = lock.acquire({ root, scope: '示例企业A', date: DATE, shift: 'daily', entry: 'session-b', ownerPid: 0, ttlMs: 60000 });
        assert.equal(b.ok, true, JSON.stringify(b));
        assert.ok(b.reclaimed.some((x) => x.reason === 'expired'), JSON.stringify(b.reclaimed));
        const late = a.beat(120);
        assert.equal(late.ok, false);
        assert.ok(['superseded', 'missing'].includes(late.reason), JSON.stringify(late));
        b.release();
      });

      await test('心跳续租：持续 beat 时超过原 TTL 仍拒绝第二个入口', async () => {
        const root = newRoot();
        const a = lock.acquire({ root, scope: '示例企业F', date: DATE, shift: 'daily', entry: 'heartbeat-a', ownerPid: 0, ttlMs: 220 });
        assert.equal(a.ok, true, JSON.stringify(a));
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 90));
          assert.equal(a.beat(220).ok, true, 'beat ' + i);
        }
        const b = lock.acquire({ root, scope: '示例企业F', date: DATE, shift: 'daily', entry: 'heartbeat-b', ownerPid: 0, ttlMs: 60000 });
        assert.equal(b.ok, false, 'B 不该拿到锁：' + JSON.stringify(b));
        assert.equal(b.reason, 'locked');
        a.release();
        const c = lock.acquire({ root, scope: '示例企业F', date: DATE, shift: 'daily', entry: 'heartbeat-c', ownerPid: 0, ttlMs: 60000 });
        assert.equal(c.ok, true, JSON.stringify(c));
        c.release();
      });

      await test('跨企业并发：不同企业同时持有；all 与具名企业互斥', async () => {
        const root = newRoot();
        const a = lock.acquire({ root, scope: '示例企业A', date: DATE, shift: 'daily', entry: 'e-example_a', ownerPid: 0 });
        const b = lock.acquire({ root, scope: '示例企业D', date: DATE, shift: 'daily', entry: 'e-example_d', ownerPid: 0 });
        const c = lock.acquire({ root, scope: '示例企业F', date: DATE, shift: 'daily', entry: 'e-example_f', ownerPid: 0 });
        assert.equal(a.ok && b.ok && c.ok, true, JSON.stringify([a.ok, b.ok, c.ok]));
        const all = lock.acquire({ root, scope: 'all', date: DATE, shift: 'daily', entry: 'e-all', ownerPid: 0 });
        assert.equal(all.ok, false, JSON.stringify(all));
        assert.equal(all.reason, 'locked');
        assert.ok(['示例企业A', '示例企业D', '示例企业F'].includes(all.holder.scope));
        a.release(); b.release(); c.release();
        const all2 = lock.acquire({ root, scope: 'all', date: DATE, shift: 'daily', entry: 'e-all', ownerPid: 0 });
        assert.equal(all2.ok, true, JSON.stringify(all2));
        const named = lock.acquire({ root, scope: '示例企业A', date: DATE, shift: 'daily', entry: 'e-example_a-2', ownerPid: 0 });
        assert.equal(named.ok, false, JSON.stringify(named));
        assert.equal(named.reason, 'locked');
        all2.release();
      });

      await test('不同班次互不冲突（daily vs example_b 可同时持有）', async () => {
        const root = newRoot();
        const a = lock.acquire({ root, scope: 'all', date: DATE, shift: 'daily', entry: 'shift-daily', ownerPid: 0 });
        const b = lock.acquire({ root, scope: 'all', date: DATE, shift: 'chunzi', entry: 'shift-example_b', ownerPid: 0 });
        assert.equal(a.ok && b.ok, true, JSON.stringify([a.ok, b.ok]));
        a.release(); b.release();
      });

      await test('迟到释放不删除继任者：旧持有者 release 返回 superseded', async () => {
        const root = newRoot();
        const a = lock.acquire({ root, scope: '示例企业C', date: DATE, shift: 'daily', entry: 'late-a', ownerPid: 999999, ttlMs: 120000 });
        assert.equal(a.ok, true, JSON.stringify(a));
        const b = lock.acquire({ root, scope: '示例企业C', date: DATE, shift: 'daily', entry: 'late-b', ownerPid: 0, ttlMs: 120000 });
        assert.equal(b.ok, true, JSON.stringify(b));
        const late = a.release();
        assert.equal(late.ok, false);
        assert.equal(late.reason, 'superseded');
        const rows = lock.inspect(root, { scope: '示例企业C', date: DATE, shift: 'daily', probe: () => 'alive' });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].entry, 'late-b');
        b.release();
      });

      await test('坏锁 fail-closed：新鲜坏锁不抢；过期坏锁可回收', async () => {
        const root = newRoot();
        const file = lock.lockFile(root, '示例企业E', DATE, 'daily');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '{broken', 'utf8');
        assert.throws(() => lock.acquire({ root, scope: '示例企业E', date: DATE, shift: 'daily', entry: 'bad', ownerPid: 0 }), /Invalid/);
        assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
        const old = new Date(Date.now() - 10 * 60 * 1000);
        fs.utimesSync(file, old, old);
        const ok = lock.acquire({ root, scope: '示例企业E', date: DATE, shift: 'daily', entry: 'after-corrupt', ownerPid: 0, corruptStaleMs: 60000 });
        assert.equal(ok.ok, true, JSON.stringify(ok));
        assert.ok(ok.reclaimed.some((x) => x.reason === 'corrupt'), JSON.stringify(ok.reclaimed));
        ok.release();
      });

      await test('CLI：同 entry 二次启动默认被拒（不隐式续租）；--resume 才放行；不同 entry 也被拒', async () => {
        const root = newRoot();
        const base = ['--root', root, '--scope', 'all', '--date', DATE, '--shift', 'daily'];
        const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
        const r1 = cli('acquire', ...base, '--entry', 'cli-a', '--ttl-min', '2');
        assert.equal(r1.status, 0, r1.stdout + r1.stderr);
        const r2 = cli('acquire', ...base, '--entry', 'cli-b', '--ttl-min', '2');
        assert.equal(r2.status, 3, r2.stdout + r2.stderr);
        assert.match(r2.stdout, /DENIED/);
        const r3 = cli('acquire', ...base, '--entry', 'cli-a', '--ttl-min', '2');
        assert.equal(r3.status, 3, '同 entry 也不许隐式续租：' + r3.stdout);
        const r4 = cli('acquire', ...base, '--entry', 'cli-a', '--ttl-min', '2', '--resume');
        assert.equal(r4.status, 0, r4.stdout + r4.stderr);
        assert.match(r4.stdout, /ALREADY/);
        const r5 = cli('release', ...base, '--entry', 'cli-a');
        assert.equal(r5.status, 0, r5.stdout + r5.stderr);
        const r6 = cli('acquire', ...base, '--entry', 'cli-b', '--ttl-min', '2');
        assert.equal(r6.status, 0, r6.stdout + r6.stderr);
        const r7 = cli('release', ...base, '--entry', 'cli-b');
        assert.equal(r7.status, 0, r7.stdout + r7.stderr);
        assert.equal(readRejections(root).length, 2);
      });

      console.log(`daily-shift-lock: ${passed}/${total} passed; isolated only`);
      if (passed !== total) process.exitCode = 1;
    } finally {
      for (const child of children) { try { if (child.exitCode === null) child.kill(); } catch (_) {} }
      try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) {}
    }
  })().catch((error) => { console.error(error); process.exitCode = 1; });
}
