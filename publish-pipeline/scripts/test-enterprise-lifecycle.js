'use strict';
// Offline lifecycle regression. Only the test fixture owns files; no server listen,
// OS process, CDP connection or HTTP request can escape the dependency allowlist.
// Run: runtime/node/node.exe publish-pipeline/scripts/test-enterprise-lifecycle.js
const assert = require('assert/strict');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const { withFixture, readSource, uniqueIndex, section, plain, suite } = require('./test-enterprise-fixture');
const tests = suite('enterprise lifecycle (isolated)');
const A = '生命周期甲', B = '生命周期乙';
const registry = () => ({ list: [A, B], active: A, portOffsets: { [A]: 0, [B]: 100 } });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const drain = () => new Promise(resolve => setImmediate(resolve));
function modules(f) {
  const proc = f.newProcess();
  return { proc, store: proc.load('auth-manager/store.js'), ports: proc.load('auth-manager/ports.js'),
    platforms: proc.load('auth-manager/platforms.js') };
}
function seed(f, store, name = A) {
  const profile = store.profileDir(name, 'weixin');
  f.fs.mkdirSync(profile, { recursive: true });
  f.fs.writeFileSync(path.join(profile, 'Cookies'), 'fixture-cookie');
  store.saveState(name, { weixin: { status: 'authorized', err: null, lastCheck: 123 } });
  f.fs.mkdirSync(store.enterpriseImageDir(name), { recursive: true });
  return path.dirname(profile);
}
function bytes(f, store) {
  return { registry: f.fs.readFileSync(f.entFile, 'utf8'),
    state: f.fs.readFileSync(path.join(store.STATE_DIR, A + '.json'), 'utf8') };
}
const storeCase = fn => withFixture(f => fn(f, modules(f)), registry());

tests.test('empty list persists across loads and process instances; first addition becomes active', () => withFixture(f => {
  const { store, ports } = modules(f);
  const before = f.fs.readFileSync(f.entFile, 'utf8');
  for (let i = 0; i < 3; i++) assert.deepEqual(plain(store.loadEnterprises()), { list: [], active: null, portOffsets: {} });
  assert.equal(f.fs.readFileSync(f.entFile, 'utf8'), before);
  assert.deepEqual(plain(ports.allPorts()), {});
  assert.deepEqual(plain(modules(f).store.loadEnterprises()).list, []);
  assert.equal(store.addEnterprise(A).active, A);
  assert.equal(f.readRegistry().active, A);
  assert.ok(f.fs.existsSync(store.enterpriseImageDir(A)));
}));

tests.test('deleting the last enterprise leaves a durable empty registry, not default customers', () => withFixture(f => {
  const { store, ports } = modules(f);
  store.addEnterprise(A); seed(f, store); ports.allPorts();
  store.removeEnterprise(A, true);
  for (const loaded of [store.loadEnterprises(), modules(f).store.loadEnterprises()]) {
    assert.deepEqual(plain(loaded), { list: [], active: null, portOffsets: {} });
  }
  assert.deepEqual(plain(ports.allPorts()), {});
  assert.throws(() => ports.offsetOf(A), /未知企业/);
  assert.ok(!f.fs.existsSync(path.join(store.STATE_DIR, A + '.json')));
  assert.equal(store.addEnterprise(B).active, B);
}));

tests.test('two warmed ports instances see store.add/remove for every platform without reload', () => storeCase((f, { store, ports, platforms }) => {
  const other = f.newProcess().load('auth-manager/ports.js');
  const original = plain(ports.allPorts());
  assert.deepEqual(plain(other.allPorts()), original);
  const added = '立即可授权';
  store.addEnterprise(added);
  const first = ports.portsOf(added), second = other.portsOf(added);
  assert.equal(Object.keys(first).length, Object.keys(platforms).length);
  assert.deepEqual(plain(first), plain(second));
  const oldNumbers = new Set(Object.values(original).flatMap(Object.values));
  for (const key of Object.keys(platforms)) {
    assert.ok(Number.isInteger(first[key]));
    assert.ok(!oldNumbers.has(first[key]));
  }
  assert.ok(Object.hasOwn(f.readRegistry().portOffsets, added));
  store.removeEnterprise(added, true);
  assert.ok(!Object.hasOwn(f.readRegistry().portOffsets, added));
  for (const instance of [ports, other]) {
    assert.throws(() => instance.offsetOf(added), /未知企业/);
    assert.deepEqual(plain(instance.allPorts()), original);
  }
}));

tests.test('same-length registry replacement refreshes both port caches by content', () => storeCase((f, { ports }) => {
  const other = f.newProcess().load('auth-manager/ports.js');
  const before = ports.portFor(A, 'weixin'); other.allPorts();
  const st = f.fs.statSync(f.entFile);
  const e = f.readRegistry(); e.portOffsets[A] = 100; e.portOffsets[B] = 0;
  f.writeRegistry(e); f.fs.utimesSync(f.entFile, st.atime, st.mtime);
  for (const instance of [ports, other]) assert.equal(instance.portFor(A, 'weixin'), before + 100);
}));

tests.test('missing registry initializes empty and can add its first enterprise', () => withFixture(f => {
  assert.ok(!f.fs.existsSync(f.entFile));
  const { store } = modules(f);
  assert.deepEqual(plain(store.loadEnterprises()), { list: [], active: null, portOffsets: {} });
  assert.deepEqual(f.readRegistry(), { list: [], active: null, portOffsets: {} });
  assert.equal(store.addEnterprise(A).active, A);
}, null));

for (const [label, raw] of [
  ['invalid JSON', '{broken'], ['missing list', '{}'],
  ['invalid active', JSON.stringify({ list: [A], active: B })],
  ['empty with stale active', JSON.stringify({ list: [], active: A })],
  ['unsafe name', JSON.stringify({ list: ['../escape'], active: '../escape' })]
]) tests.test('corrupt registry refuses overwrite: ' + label, () => withFixture(f => {
  f.fs.writeFileSync(f.entFile, raw);
  const { store } = modules(f);
  assert.throws(() => store.loadEnterprises());
  assert.throws(() => store.addEnterprise(A));
  assert.throws(() => store.removeEnterprise(A, true));
  assert.equal(f.fs.readFileSync(f.entFile, 'utf8'), raw);
  assert.ok(!f.fs.existsSync(store.enterpriseImageDir(A)));
}));

for (const kind of ['EBUSY', 'silent-no-op']) tests.test('profile cleanup ' + kind + ' preserves registry, offsets and auth state', () => storeCase((f, { store }) => {
  const root = seed(f, store), before = bytes(f, store);
  const rm = f.fs.rmSync;
  let attempted = 0;
  f.fs.rmSync = (file, options) => {
    if (file === root) {
      attempted++;
      if (kind === 'EBUSY') throw Object.assign(new Error('fixture EBUSY'), { code: 'EBUSY' });
      return;
    }
    return rm(file, options);
  };
  assert.throws(() => store.removeEnterprise(A, true), /未能清理 profiles.*企业仍保留/);
  assert.equal(attempted, 1);
  assert.deepEqual(bytes(f, store), before);
  assert.ok(f.fs.existsSync(root));
}));

for (const kind of ['no-profile', 'clean-success', 'clean-false']) tests.test('remove lifecycle: ' + kind, () => storeCase((f, { store, ports }) => {
  const root = seed(f, store); ports.allPorts();
  if (kind === 'no-profile') f.fs.rmSync(root, { recursive: true, force: true });
  const result = store.removeEnterprise(A, kind !== 'clean-false');
  assert.deepEqual(plain(result.list), [B]);
  assert.equal(result.active, B);
  assert.deepEqual(f.readRegistry().portOffsets, { [B]: 100 });
  assert.ok(!f.fs.existsSync(path.join(store.STATE_DIR, A + '.json')));
  assert.equal(f.fs.existsSync(root), kind === 'clean-false');
  if (kind === 'clean-false') assert.equal(f.fs.readFileSync(path.join(root, 'weixin', 'Cookies'), 'utf8'), 'fixture-cookie');
  assert.ok(!f.fs.existsSync(store.enterpriseImageDir(A)), 'empty image folder is removed');
  assert.throws(() => ports.portFor(A, 'weixin'), /未知企业/);
}));

for (const image of ['photo.png', '.hidden.png', '.keep']) tests.test('nonempty image folder survives deletion: ' + image, () => storeCase((f, { store }) => {
  seed(f, store);
  const file = path.join(store.enterpriseImageDir(A), image); f.fs.writeFileSync(file, 'fixture image');
  store.removeEnterprise(A, true);
  assert.equal(f.fs.readFileSync(file, 'utf8'), 'fixture image');
  assert.deepEqual(f.readRegistry().list, [B]);
}));

tests.test('unreadable image folder is retained rather than assumed empty', () => storeCase((f, { store }) => {
  seed(f, store);
  const img = store.enterpriseImageDir(A), original = f.fs.readdirSync;
  f.fs.readdirSync = (file, ...args) => { if (file === img) throw new Error('fixture EACCES'); return original(file, ...args); };
  const result = store.removeEnterprise(A, true);
  assert.ok(f.fs.existsSync(img));
  assert.match(result.imageDirNote, /无法读取.*保留/);
}));

// Load the unchanged server prefix, including real runAuth, Chrome helpers,
// deleteEnterprise, json/readBody and the COMPLETE HTTP callback. Cut only before
// startup orphan cleanup/timers/listen. All source boundaries must be unique.
function serverHarness(f) {
  const h = { rows: [], acquired: [], released: [], events: [], spawns: [], closed: [], commands: [],
    livePorts: new Set(), inflight: null, heartbeats: new Set(), enumFiles: [], requests: [],
    closeStuck: false, ownerMatches: true, launchLive: true };
  let handler, api;
  const source = readSource('auth-manager/server.js');
  uniqueIndex(source, 'async function runAuth(');
  uniqueIndex(source, 'async function deleteEnterprise(');
  uniqueIndex(source, 'const server = http.createServer(');
  // 1107：prefix 截到进程级收尾线之前。server.on('close', …)（deliveryReader/feedStreamer 清理）是
  // 进程生命周期接线，handler 级夹具用不到；括进来还得给假 server 补 EventEmitter，纯属噪音。
  const prefix = source.slice(0, uniqueIndex(source, "server.on('close'"));
  const platformSource = f.newProcess().load('auth-manager/platforms.js');
  const page = {
    url: () => platformSource.weixin.homeUrl,
    isClosed: () => false,
    goto: async () => {},
    evaluate: async () => ({ verify: false }),
    close: async () => { h.events.push('page-close'); }
  };
  const chromium = {
    async connectOverCDP(url) {
      h.events.push('connect');
      if (h.connectError) throw new Error(h.connectError);
      const port = Number(new URL(url).port);
      const ctx = { pages: () => [page], newPage: async () => page };
      return { contexts: () => [ctx], newContext: async () => ctx,
        close: async () => { h.events.push('disconnect'); },
        newBrowserCDPSession: async () => ({ send: async command => {
          assert.equal(command, 'Browser.close');
          h.closed.push(port);
          if (!h.closeStuck) h.livePorts.delete(port);
        } }) };
    }
  };
  const stubs = {
    http: { createServer(fn) { assert.equal(handler, undefined); handler = fn; return {}; } },
    // 1112：server.js 新挂远程实例模块（只读策略 + relay 探活）。企业生命周期夹具不跑那两条
    // 路由，也不该把 http/https/wsroot 一起拖进隔离 VM ⇒ 桩成最小形状，其余链路照旧真跑。
    '../lib/remote-instances': {
      summarize: () => ({ mode: 'legacy-return', relay: {}, instances: [], errors: [] }),
      probeRelay: async () => ({ ok: true, relay: {}, instances: [] })
    },
    child_process: {
      execSync(command) {
        h.commands.push(command);
        const match = command.match(/^curl -fsSL --max-time 3 http:\/\/127\.0\.0\.1:(\d+)\/json\/version$/);
        if (match) {
          if (h.livePorts.has(Number(match[1]))) return '{}';
          throw new Error('fixture port not listening');
        }
        if (/^netstat -ano \| findstr/.test(command)) return ''; // no fallback PID in the synthetic OS
        throw new Error('unexpected synthetic command: ' + command);
      },
      execFileSync(command, args) {
        assert.equal(command, 'powershell.exe');
        assert.equal(h.acquired.length, Object.keys(platformSource).length, 'enumeration requires ALL platform locks');
        assert.equal(h.released.length, 0);
        h.events.push('enumerate');
        const tmp = args[args.indexOf('-OutFile') + 1];
        assert.ok(tmp); h.enumFiles.push(tmp);
        if (h.enumError) throw new Error(h.enumError);
        f.fs.writeFileSync(tmp, h.enumRaw === undefined ? '\uFEFF' + JSON.stringify(h.rows) : h.enumRaw);
      },
      spawn(command, args, opts) {
        h.spawns.push({ command, args, opts }); h.events.push('spawn-call');
        const child = new EventEmitter(); child.exitCode = null;
        child.unref = () => { h.events.push('unref'); };
        queueMicrotask(() => {
          if (h.spawnError) { child.emit('error', new Error(h.spawnError)); return; }
          if (h.launchLive) h.livePorts.add(Number(args.find(s => s.startsWith('--remote-debugging-port=')).split('=')[1]));
          if (h.exitCode !== undefined) child.exitCode = h.exitCode;
          h.events.push('spawn-event'); child.emit('spawn');
        });
        return child;
      },
      spawnSync() { throw new Error('unexpected spawnSync in lifecycle test'); }
    },
    './session-expiry': { refresh() {}, view() { return { kind: 'unknown' }; } },
    '../lib/client-scope': { refuseForCompany() { return h.scopeClash || false; } },
    './lib/browser-path': { resolveBrowserPath() { return { path: path.join(f.home, 'fixture-chrome.exe') }; } },
    './lib/detect-login': { async judgeLoggedIn() { if (h.judgeGate) await h.judgeGate.promise; return { ok: true, url: page.url() }; } },
    '../lib/driver': {
      isPublishing: pdir => h.heartbeats.has(pdir), portOwnerMatches: () => h.ownerMatches,
      connect: port => chromium.connectOverCDP('http://127.0.0.1:' + port)
    },
    '../lib/publock': {
      async acquire(ent, platform, meta, options) {
        assert.equal(ent, A); assert.equal(meta.source, 'delete-enterprise'); assert.equal(options.waitMs, 0);
        if (h.acquireGate) await h.acquireGate.promise;
        if (h.lockBlockAt === h.acquired.length) return null;
        if (h.lockThrowAt === h.acquired.length) throw new Error('fixture lock error');
        h.acquired.push(platform); h.events.push('lock:' + platform);
        return { release() { assert.ok(!h.released.includes(platform)); h.released.push(platform); h.events.push('release:' + platform); } };
      }
    },
    '../lib/state': {}, '../lib/publish-feed': {}, '../lib/delivery-ledger': {},
    '../lib/helpers': { async restoreWindowOnScreen() { h.events.push('restore-start'); if (h.restoreGate) await h.restoreGate.promise; h.events.push('restore-done'); } },
    '../lib/win-window': { async normalizeInstanceWindows() { h.events.push('normalize'); } },
    '../lib/registry': { adapters: {} },
    playwright: { chromium },
    '../lib/wsroot': { loadConfig(file) { return JSON.parse(f.fs.readFileSync(file, 'utf8')); } }
  };
  const proc = f.newProcess({ stubs, globals: {
    setTimeout(fn) { queueMicrotask(fn); return 1; }, clearTimeout() {},
    console: { log() {}, error() {}, warn() {} }
  } });
  // 1107：prefix 现在截在 server.on('close' 之前，sleep 的定义（原 1526 行）被截掉了——
  // 它是 handler 路径要用的工具函数，在拼接处补一个等价定义（与 server.js 内实现一致）。
  api = proc.evaluate('auth-manager/server.js', prefix + '\nfunction sleep(ms) { return new Promise(r => setTimeout(r, ms)); }\nmodule.exports = { runAuth, deleteEnterprise, inflight, deletingEnterprises, checkAllProgress, portOwner };');
  Object.assign(h, api, { store: proc.load('auth-manager/store.js'), ports: proc.load('auth-manager/ports.js'), platforms: platformSource });
  h.startRequest = (method, url, body) => {
    h.requests.push({ method, url });
    const req = new EventEmitter(); req.method = method; req.url = url; req.destroy = () => {};
    const response = { status: null, body: null, ended: false };
    const res = {
      writeHead(status) { assert.equal(response.status, null, 'exactly one HTTP response'); response.status = status; },
      end(raw) { assert.equal(response.ended, false); response.ended = true; response.body = JSON.parse(String(raw)); }
    };
    const done = handler(req, res).then(() => { assert.ok(response.ended, 'handler must actually respond'); return response; });
    queueMicrotask(() => { if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body))); req.emit('end'); });
    return { response, done };
  };
  h.request = (method, url, body) => h.startRequest(method, url, body).done;
  return h;
}
const authUrl = name => '/api/auth/weixin?enterprise=' + encodeURIComponent(name);
const deleteUrl = (name = A, clean = true) => '/api/enterprises/' + encodeURIComponent(name) + '?clean=' + (clean ? '1' : '0');
const serverCase = fn => withFixture(f => fn(f, serverHarness(f)), registry());
function assertReleased(h) {
  assert.deepEqual(h.released, [...h.acquired].reverse());
  assert.ok(!h.deletingEnterprises.has(A));
}
function assertEnumCleaned(f, h) {
  for (const file of h.enumFiles) assert.ok(!f.fs.existsSync(file), 'enumeration temporary file is cleaned');
}

for (const [name, configure, expected] of [
  ['spawn error', h => { h.spawnError = 'fixture spawn ENOENT'; }, /spawn ENOENT/],
  ['Chrome exits early', h => { h.launchLive = false; h.exitCode = 9; }, /提前退出/],
  ['Chrome never listens', h => { h.launchLive = false; }, /Chrome 启动失败/],
  ['CDP connection fails', h => { h.connectError = 'fixture CDP refused'; }, /CDP refused/]
]) tests.test('real runAuth + HTTP: ' + name + ' is not 200 started and persists failed err', () => serverCase(async (f, h) => {
  configure(h);
  const response = await h.request('POST', authUrl(A));
  assert.equal(response.status, 500);
  assert.notEqual(response.body.started, true);
  assert.match(response.body.error, expected);
  const state = h.store.loadState(A).weixin;
  assert.equal(state.status, 'failed'); assert.match(state.err, expected);
  assert.equal(h.inflight.weixin, undefined);
  assert.equal(h.spawns.length, 1);
}));

tests.test('runAuth callback receives actual startup error and clears inflight', () => serverCase(async (f, h) => {
  h.spawnError = 'fixture callback failure';
  const callbacks = [];
  await h.runAuth(A, 'weixin', err => callbacks.push(err));
  assert.equal(callbacks.length, 1); assert.match(callbacks[0].message, /callback failure/);
  assert.equal(h.store.loadState(A).weixin.status, 'failed');
  assert.equal(h.inflight.weixin, undefined);
}));

tests.test('HTTP waits for browser launch + window restoration, then responds started for explicit enterprise', () => serverCase(async (f, h) => {
  h.restoreGate = deferred(); h.judgeGate = deferred();
  const pending = h.startRequest('POST', authUrl(B));
  await drain();
  assert.ok(h.events.includes('restore-start'));
  assert.equal(pending.response.ended, false, 'API must not claim started before the window is ready');
  assert.equal(h.spawns.length, 1);
  assert.ok(h.spawns[0].args.includes('--user-data-dir=' + h.store.profileDir(B, 'weixin')));
  assert.equal(h.spawns[0].opts.windowsHide, false);
  h.restoreGate.resolve();
  const response = await pending.done;
  assert.equal(response.status, 200); assert.equal(response.body.started, true); assert.equal(response.body.enterprise, B);
  assert.ok(h.events.indexOf('spawn-event') < h.events.indexOf('restore-done'));
  assert.equal(h.store.loadState(B).weixin.status, 'authorizing');
  h.judgeGate.resolve(); await drain();
  assert.equal(h.store.loadState(B).weixin.status, 'authorized');
  assert.equal(h.inflight.weixin, undefined);
  assert.deepEqual(plain(h.store.loadState(A)), {});
}));

for (const endpoint of ['/api/auth/weixin', '/api/check/weixin', '/api/check-all']) tests.test('HTTP rejects unknown enterprise without spawn: ' + endpoint, () => serverCase(async (f, h) => {
  const response = await h.request('POST', endpoint + '?enterprise=' + encodeURIComponent('未登记企业'));
  assert.equal(response.status, 400); assert.match(response.body.error, /已登记/);
  assert.equal(h.spawns.length, 0); assert.deepEqual(h.acquired, []);
  assert.ok(!f.fs.existsSync(path.join(h.store.STATE_DIR, '未登记企业.json')));
}));

tests.test('HTTP empty-package GET/add/status/delete lifecycle runs real handlers and leaves no defaults', () => withFixture(async f => {
  const h = serverHarness(f);
  let response = await h.request('GET', '/api/status');
  assert.deepEqual(response.body, { enterprise: null, cards: {} });
  response = await h.request('POST', '/api/auth/weixin'); assert.equal(response.status, 400);
  response = await h.request('POST', '/api/enterprises', { name: A });
  assert.equal(response.status, 200); assert.equal(response.body.active, A);
  response = await h.request('GET', '/api/status');
  assert.equal(response.status, 200); assert.equal(Object.keys(response.body.cards).length, Object.keys(h.platforms).length);
  response = await h.request('DELETE', deleteUrl()); assert.equal(response.status, 200);
  response = await h.request('GET', '/api/enterprises');
  assert.deepEqual(response.body, { list: [], active: null, portOffsets: {} });
  response = await h.request('GET', '/api/status?enterprise=' + encodeURIComponent(A)); assert.equal(response.status, 404);
  assert.equal(h.spawns.length, 0); assertReleased(h); assertEnumCleaned(f, h);
}));

for (const [label, setup, expected] of [
  ['authorization', h => { h.inflight.weixin = { enterprise: A, status: 'authorizing' }; }, /授权或检测/],
  ['single-platform check', h => { h.inflight.weixin = { enterprise: A, status: 'checking' }; }, /授权或检测/],
  ['check-all', h => { h.checkAllProgress[A] = { running: true }; }, /授权或检测/],
  ['publishing/view heartbeat', h => { h.heartbeats.add(h.store.profileDir(A, Object.keys(h.platforms)[2])); }, /心跳/],
  ['first lock occupied', h => { h.lockBlockAt = 0; }, /发布锁/],
  ['later lock occupied', h => { h.lockBlockAt = 2; }, /发布锁/],
  ['lock acquire throws', h => { h.lockThrowAt = 2; }, /lock error/]
]) tests.test('delete guard: ' + label + ' preserves enterprise and releases acquired locks', () => serverCase(async (f, h) => {
  seed(f, h.store); const before = bytes(f, h.store); setup(h);
  const response = await h.request('DELETE', deleteUrl());
  assert.equal(response.status, 400); assert.match(response.body.error, expected);
  assert.deepEqual(bytes(f, h.store), before);
  assert.deepEqual(h.closed, []); assert.deepEqual(h.enumFiles, []);
  if (/later|throws|heartbeat/.test(label)) assert.equal(h.acquired.length, 2);
  assertReleased(h);
}));

for (const [label, setup] of [
  ['enumerator throws', h => { h.enumError = 'fixture enumeration failure'; }],
  ['invalid JSON', h => { h.enumRaw = '{broken'; }],
  ['non-array process list', h => { h.enumRaw = '{}'; }]
]) tests.test('delete blocks ' + label + ' and releases ALL locks', () => serverCase(async (f, h) => {
  seed(f, h.store); const before = bytes(f, h.store); setup(h);
  const response = await h.request('DELETE', deleteUrl());
  assert.equal(response.status, 400); assert.ok(response.body.error);
  assert.deepEqual(bytes(f, h.store), before); assert.deepEqual(h.closed, []);
  assert.equal(h.acquired.length, Object.keys(h.platforms).length);
  assertReleased(h); assertEnumCleaned(f, h);
}));

for (const mode of ['owner-mismatch', 'close-still-listening', 'invalid-port']) tests.test('delete blocks ' + mode + ' with registry/state intact', () => serverCase(async (f, h) => {
  seed(f, h.store); const before = bytes(f, h.store);
  h.rows = [{ udd: h.store.profileDir(A, 'weixin'), port: mode === 'invalid-port' ? 0 : 19001 }];
  h.livePorts.add(19001);
  if (mode === 'owner-mismatch') h.ownerMatches = false;
  if (mode === 'close-still-listening') h.closeStuck = true;
  const response = await h.request('DELETE', deleteUrl());
  assert.equal(response.status, 400);
  assert.match(response.body.error, /归属无法确认|尚未退出|端口无法确认/);
  assert.deepEqual(bytes(f, h.store), before);
  assertReleased(h); assertEnumCleaned(f, h);
}));

tests.test('delete uses exact profile containment, actual legacy ports, all locks, and preserves unrelated owners', () => serverCase(async (f, h) => {
  const root = seed(f, h.store); seed(f, h.store, B);
  const otherState = f.fs.readFileSync(path.join(h.store.STATE_DIR, B + '.json'), 'utf8');
  const otherPorts = f.newProcess().load('auth-manager/ports.js'); otherPorts.allPorts(); h.ports.allPorts();
  const own = [19001, 19002], untouched = [19003, 19004, 19005, 19006, 19007];
  h.rows = [
    { udd: path.join(root, 'weixin'), port: own[0] },
    { udd: root, port: own[1] },
    { udd: h.store.profileDir(B, 'weixin'), port: untouched[0] },
    { udd: path.join(h.store.PROFILES_ROOT, A + '-相似前缀', 'weixin'), port: untouched[1] },
    { udd: path.join(root, '..', B, 'sohu'), port: untouched[2] },
    { udd: path.join(f.home, 'other-workspace', 'profiles', A, 'weixin'), port: untouched[3] },
    { udd: '', port: untouched[4] }
  ];
  for (const p of [...own, ...untouched]) h.livePorts.add(p);
  h.portOwner[19001] = { enterprise: A, platform: 'weixin' };
  h.portOwner[19003] = { enterprise: B, platform: 'weixin' };
  h.inflight.sohu = { enterprise: B, status: 'checking' }; // other enterprise does not block deletion
  h.checkAllProgress[A] = { running: false };
  const response = await h.request('DELETE', deleteUrl());
  assert.equal(response.status, 200);
  assert.deepEqual(h.closed, own);
  for (const p of untouched) assert.ok(h.livePorts.has(p));
  assert.ok(!f.fs.existsSync(root));
  assert.ok(f.fs.existsSync(h.store.profileDir(B, 'weixin')));
  assert.equal(f.fs.readFileSync(path.join(h.store.STATE_DIR, B + '.json'), 'utf8'), otherState);
  assert.deepEqual(f.readRegistry(), { list: [B], active: B, portOffsets: { [B]: 100 } });
  assert.throws(() => otherPorts.portFor(A, 'weixin'), /未知企业/);
  assert.equal(h.portOwner[19001], undefined); assert.equal(h.portOwner[19003].enterprise, B);
  assert.equal(h.checkAllProgress[A], undefined);
  assert.equal(h.acquired.length, Object.keys(h.platforms).length);
  assertReleased(h); assertEnumCleaned(f, h);
}));

for (const mode of ['clean-false', 'EBUSY']) tests.test('HTTP deletion store cleanup result: ' + mode, () => serverCase(async (f, h) => {
  const root = seed(f, h.store), before = bytes(f, h.store);
  if (mode === 'EBUSY') {
    const rm = f.fs.rmSync;
    f.fs.rmSync = (file, opts) => { if (file === root) throw new Error('fixture EBUSY'); return rm(file, opts); };
  }
  const response = await h.request('DELETE', deleteUrl(A, mode !== 'clean-false'));
  assert.equal(response.status, mode === 'EBUSY' ? 400 : 200);
  assert.ok(f.fs.existsSync(root));
  if (mode === 'EBUSY') assert.deepEqual(bytes(f, h.store), before);
  else assert.deepEqual(f.readRegistry().list, [B]);
  assertReleased(h); assertEnumCleaned(f, h);
}));

tests.test('in-progress deletion blocks duplicate delete, status, auth and check; guard is released', () => serverCase(async (f, h) => {
  seed(f, h.store); h.acquireGate = deferred();
  const pending = h.request('DELETE', deleteUrl()); await drain();
  assert.ok(h.deletingEnterprises.has(A));
  for (const [method, url, status] of [
    ['DELETE', deleteUrl(), 400], ['GET', '/api/status?enterprise=' + encodeURIComponent(A), 409],
    ['POST', authUrl(A), 409], ['POST', '/api/check/weixin?enterprise=' + encodeURIComponent(A), 409]
  ]) assert.equal((await h.request(method, url)).status, status);
  assert.equal(h.spawns.length, 0);
  h.acquireGate.resolve(); assert.equal((await pending).status, 200);
  assertReleased(h);
}));

// Minimal DOM implements mutation semantics, not business/render logic. Real UI
// api/render/renderCards/clearEnterpriseCards/stats/manual-state functions run in VM.
function uiHarness() {
  class Element {
    constructor() { this.children = []; this._html = ''; this._text = ''; this.dataset = {}; this.style = {}; this.className = ''; this.disabled = false; this.checked = false;
      this.classList = {
        add: name => this.classList.toggle(name, true), remove: name => this.classList.toggle(name, false),
        contains: name => this.className.split(/\s+/).includes(name),
        toggle: (name, on) => { const values = new Set(this.className.split(/\s+/).filter(Boolean)); if (on) values.add(name); else values.delete(name); this.className = [...values].join(' '); }
      };
    }
    set innerHTML(value) { this.children = []; this._text = ''; this._html = value; }
    get innerHTML() { return this._html + this._text + this.children.map(c => c.innerHTML).join(''); }
    set textContent(value) { this.children = []; this._html = ''; this._text = value; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
    replaceChildren(...nodes) { this._html = ''; this._text = ''; this.children = nodes; }
    appendChild(node) { this.children.push(node); return node; }
    addEventListener() {}
    querySelectorAll() { return []; }
    querySelector(selector) { assert.equal(selector, 'input'); return this.input; }
  }
  const source = readSource('auth-manager/public/index-unified.html');
  const nodes = new Map([...source.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], new Element()]));
  const manual = new Element(); manual.dataset.p = 'weixin'; manual.input = new Element();
  const h = { nodes, manual, calls: [], respond: () => { throw new Error('unconfigured fetch'); } };
  const document = {
    getElementById(id) { assert.ok(nodes.has(id), 'unknown DOM id: ' + id); return nodes.get(id); },
    createElement: () => new Element(),
    querySelectorAll(selector) { return selector === '#mnPlats label' ? [manual] : []; },
    querySelector(selector) { assert.match(selector, /mnMode/); return { value: 'draft' }; }
  };
  const code = [
    section(source, 'const PUBLISH_READY =', '// ===== 图标注入'),
    section(source, 'async function api(', 'function uiConfirm('),
    section(source, 'async function loadEnts(', 'function closeDropdown('),
    section(source, 'async function auth(', 'async function check('),
    section(source, 'let cardFilter =', 'async function onCardAction('),
    section(source, 'const PLAT_NOTES =', 'const noteOf ='),
    section(source, 'const mnDirectOnly =', 'function buildManualPlats('),
    section(source, 'function syncManualPlats(', 'function mnPick('),
    // 1112：renderDropdown 现在用全页唯一的 mnEsc 转义企业名，夹具必须把它一起切进来，
    // 否则 VM 里 ReferenceError: mnEsc is not defined（真实回归，21/57 那次就是这么红的）。
    section(source, 'function mnEsc(', 'function mnRenderImgs(')
  ].join('\n');
  const context = vm.createContext({ document, console, URL, AbortController,
    localStorage: { getItem() { return null; }, setItem() {} },
    setTimeout() { return 1; }, clearTimeout() {},
    fetch: async (url, options) => { h.calls.push({ url, options }); const value = await h.respond(url, options); return { status: 200, ok: true, json: async () => value }; }
  });
  new vm.Script(code + '\nglobalThis.ui = { render, auth, loadEnts, isExpiredCard, snapshot: () => ({ activeEnt, allEnts, lastCards }) };').runInContext(context, { timeout: 2000 });
  Object.assign(h, context.ui);
  h.healthy = async (name = A) => {
    h.respond = url => url === '/api/enterprises' ? { list: [name], active: name }
      : { enterprise: name, cards: { weixin: { status: 'authorized', label: '微信公众号', port: 9237 } } };
    await h.render();
    assert.equal(nodes.get('cards').children.length, 1);
    assert.ok(nodes.get('cards').children[0].classList.contains('card'), 'positive control must render a real card');
    assert.equal(h.manual.input.disabled, false);
    h.manual.input.checked = true;
  };
  h.assertCleared = message => {
    assert.deepEqual(plain(h.snapshot().lastCards), {});
    assert.equal(nodes.get('cards').children.length, 1);
    assert.ok(!nodes.get('cards').children[0].classList.contains('card'));
    assert.match(nodes.get('cards').textContent, message);
    assert.doesNotMatch(nodes.get('cards').innerHTML, /data-act="auth"|card-title/);
    assert.equal(nodes.get('banner').className, 'banner');
    assert.equal((nodes.get('stats').innerHTML.match(/class="s-num">0</g) || []).length, 5);
    assert.equal(h.manual.input.disabled, true); assert.equal(h.manual.input.checked, false);
  };
  return h;
}

tests.test('real UI render replaces old cards with empty state and disables enterprise actions', async () => {
  const h = uiHarness(); await h.healthy();
  const calls = h.calls.length;
  h.respond = () => ({ list: [], active: null }); await h.render();
  h.assertCleared(/暂无企业/);
  assert.equal(h.calls.length, calls + 1, 'empty state must not ask for an old enterprise status');
  assert.equal(h.nodes.get('btnDelEnt').disabled, true);
  assert.equal(h.nodes.get('btnRefreshAll').disabled, true);
  assert.equal(h.nodes.get('mnEnt').textContent, '未选择企业');
});

for (const mode of ['registry-error', 'registry-network-error', 'status-error', 'status-network-error', 'incomplete-status']) tests.test('real UI clears old cards on ' + mode, async () => {
  const h = uiHarness(); await h.healthy();
  h.respond = url => {
    if (url === '/api/enterprises') {
      if (mode === 'registry-error') return { error: 'fixture registry broken' };
      if (mode === 'registry-network-error') throw new Error('fixture offline');
      return { list: [A], active: A };
    }
    if (mode === 'status-network-error') throw new Error('fixture status offline');
    return mode === 'incomplete-status' ? { enterprise: A } : { error: 'fixture status broken' };
  };
  await h.render(); h.assertCleared(/读取失败/);
});

tests.test('UI discards delayed status from an older render after enterprise deletion', async () => {
  const h = uiHarness(); await h.healthy();
  const stale = deferred();
  h.respond = url => url === '/api/enterprises' ? { list: [A], active: A } : stale.promise;
  const pending = h.render(); await drain();
  h.respond = () => ({ list: [], active: null }); await h.render();
  stale.resolve({ enterprise: A, cards: { weixin: { status: 'authorized' } } }); await pending;
  h.assertCleared(/暂无企业/);
});

tests.test('UI recovers enterprise actions after an empty package receives its first enterprise', async () => {
  const h = uiHarness();
  h.respond = () => ({ list: [], active: null }); await h.render();
  assert.equal(h.nodes.get('btnRefreshAll').disabled, true);
  // The real add-enterprise UI runs loadEnts before render; exercise that ordering too.
  h.respond = () => ({ list: [A], active: A }); await h.loadEnts();
  await h.healthy(A);
  assert.equal(h.nodes.get('btnDelEnt').disabled, false);
  assert.equal(h.nodes.get('btnRefreshAll').disabled, false);
});

tests.test('UI: no-credential card goes neutral unless status is still authorized', () => {
  const h = uiHarness();
  // 1028（用户定）：读不到凭证 Cookie 就不显示已授权/失效；检测过一次也一样。
  assert.strictEqual(h.isExpiredCard({ status: 'unauthorized', lastCheck: null, expiry: { kind: 'no-credential' } }), false);
  assert.strictEqual(h.isExpiredCard({ status: 'unauthorized', lastCheck: Date.now(), expiry: { kind: 'no-credential' } }), false);
  // 只有「状态还挂着已授权、凭证却没了」才是真的失效。
  assert.strictEqual(h.isExpiredCard({ status: 'authorized', lastCheck: null, expiry: { kind: 'no-credential' } }), true);
  // 已授权但硬到期日已过也要判失效（示例企业D头条：绿色「已授权」+「已到期 12 天」自相矛盾）
  assert.strictEqual(h.isExpiredCard({ status: 'authorized', lastCheck: Date.now() - 20 * 86400000,
    expiry: { kind: 'cookie', at: Date.now() - 86400000, longTerm: false } }), true);
  // longTerm 的 at 只是评估窗，不代表 Cookie 到期 → 不算失效
  assert.strictEqual(h.isExpiredCard({ status: 'authorized', lastCheck: Date.now(),
    expiry: { kind: 'cookie', at: Date.now() - 86400000, longTerm: true } }), false);
});

tests.test('UI authorization sends explicit current enterprise and surfaces startup failure', async () => {
  const h = uiHarness(); await h.healthy(B);
  h.respond = () => ({ error: 'fixture launch failed' }); await h.auth('weixin');
  const call = h.calls[h.calls.length - 1];
  assert.equal(call.url, authUrl(B)); assert.equal(call.options.method, 'POST');
  assert.match(h.nodes.get('toast').textContent, /launch failed/);
  assert.doesNotMatch(h.nodes.get('toast').textContent, /已启动/);
  h.respond = () => ({ list: [], active: null }); await h.render();
  const count = h.calls.length; await h.auth('weixin');
  assert.equal(h.calls.length, count, 'empty enterprise must not issue auth request');
});

// 1029 G6：挑图池从「只扫一层」改为「递归但跳过 _ 目录」——否则按品类建子目录的企业
// （东莞示例企业E 213 张全在 产品图/A-… 下）只剩顶层 1 张营业执照可挑，且真挑中就是拿执照当配图。
tests.test('listImages: 递归子目录、跳过 _ 目录与证照', () => withFixture((f) => {
  const store = f.newProcess().load('auth-manager/store.js');
  const root = store.imageLibraryDir(A);
  const mk = (rel) => {
    const p = path.join(root, rel);
    f.fs.mkdirSync(path.dirname(p), { recursive: true });
    f.fs.writeFileSync(p, 'x');
  };
  mk('顶层配图1.jpg');
  mk('产品图/A-数据线/01.png');
  mk('产品图/B-HDMI/02.png');
  mk('厂区实景/办公楼.webp');
  mk('_一次性/临时图.jpg');
  mk('_watermark-backup/旧图.jpg');
  mk('总裁班实操班/下载.png');
  mk('营业执照.jpg');
  mk('.hidden.png');
  mk('说明.txt');
  const got = store.listImages(root).map((p) => path.relative(root, p).replace(/\\/g, '/'));
  assert.deepEqual(new Set(got), new Set([
    '顶层配图1.jpg',
    '产品图/A-数据线/01.png',
    '产品图/B-HDMI/02.png',
    '厂区实景/办公楼.webp',
  ]));
  assert.equal(store.listImages(null).length, 0);
  assert.equal(store.listImages(path.join(root, '不存在')).length, 0);
}));

tests.run().catch(err => { console.error(err); process.exitCode = 1; });
