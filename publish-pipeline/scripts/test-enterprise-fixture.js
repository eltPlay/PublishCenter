'use strict';
// Test-only isolation: real CommonJS source, fixture-only fs, explicit dependency allowlist.
// No production require cache, environment, registry, browser, socket or child process is used.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.resolve(__dirname, '..');
// A blank package need not contain 临时文件 yet; keep that case equally runnable.
const TEMP_PARENT = fs.existsSync(path.resolve(ROOT, '..', '临时文件'))
  ? path.resolve(ROOT, '..', '临时文件') : require('os').tmpdir();
const REAL_MODULES = new Set([
  'auth-manager/ports.js', 'auth-manager/store.js', 'auth-manager/platforms.js', 'lib/atomic-write.js',
  'lib/enterprise-alias.js', 'auth-manager/lib/auth-cancel.js',
  // 1102 J2：server.js 改用它拉后台发布进程（等 'spawn' 再回执），夹具必须能加载这一份
  'lib/background-spawn.js',
  // 1202：server.js 新增 auth-service 三态接线（默认 legacy）——夹具照实加载适配层
  'auth-manager/lib/auth-service-adapter.js',
  // 1106：server.js 新增发布进程回执读取（delivery-reader）——已入库、纯函数解析，夹具照实加载
  'lib/delivery-reader.js', 'lib/feed-stream.js'
]);

function readSource(relative) {
  const file = path.resolve(ROOT, relative);
  assert.ok(file.startsWith(ROOT + path.sep), 'source must belong to the pipeline');
  return fs.readFileSync(file, 'utf8');
}
function uniqueIndex(text, anchor) {
  const index = text.indexOf(anchor);
  assert.ok(index >= 0, 'missing source anchor: ' + anchor);
  assert.equal(text.indexOf(anchor, index + anchor.length), -1, 'ambiguous source anchor: ' + anchor);
  return index;
}
function section(text, start, end) {
  const a = uniqueIndex(text, start), b = uniqueIndex(text, end);
  assert.ok(b > a, 'source anchors are out of order');
  return text.slice(a, b);
}
const plain = value => JSON.parse(JSON.stringify(value));

function createFixture(registry = { list: [], active: null, portOffsets: {} }, config = { portBand: 0 }) {
  assert.ok(fs.statSync(TEMP_PARENT).isDirectory());
  const home = fs.mkdtempSync(path.join(TEMP_PARENT, 'enterprise-test-'));
  const root = path.join(home, 'publish-pipeline');
  fs.mkdirSync(path.join(root, 'auth-manager'), { recursive: true });
  fs.mkdirSync(path.join(home, '临时文件'));
  const entFile = path.join(root, 'auth-manager', 'enterprises.json');
  const configFile = path.join(root, 'config.json');
  const violations = [];
  function guard(file) {
    const rel = path.relative(home, path.resolve(String(file)));
    if (!path.isAbsolute(String(file)) || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      violations.push(String(file));
      throw new Error('fixture fs denied: ' + file);
    }
  }
  const localFs = Object.create(null);
  for (const name of ['readFileSync', 'writeFileSync', 'existsSync', 'mkdirSync', 'rmSync',
    'rmdirSync', 'unlinkSync', 'readdirSync', 'statSync', 'utimesSync']) {
    localFs[name] = (file, ...args) => { guard(file); return fs[name](file, ...args); };
  }
  localFs.renameSync = (from, to) => { guard(from); guard(to); return fs.renameSync(from, to); };
  const writeRegistry = value => localFs.writeFileSync(entFile, JSON.stringify(value, null, 2), 'utf8');
  if (registry !== null) writeRegistry(registry);
  localFs.writeFileSync(configFile, JSON.stringify(config), 'utf8');
  let disposed = false;
  function dispose() {
    if (!disposed) {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      disposed = true;
      process.removeListener('exit', onExit);
      assert.ok(!fs.existsSync(home), 'fixture cleanup must really remove its directory');
    }
  }
  function onExit() { dispose(); }
  process.once('exit', onExit);
  function newProcess({ env = {}, stubs = {}, globals = {} } = {}) {
    const cache = new Map();
    const isolatedProcess = { env: { ...env }, pid: process.pid, platform: process.platform };
    function evaluate(relative, source) {
      const virtualFile = path.join(root, relative);
      const module = { exports: {} };
      const context = vm.createContext({
        Buffer, URL, console, AbortController, ...globals, process: isolatedProcess,
        module, exports: module.exports, __filename: virtualFile, __dirname: path.dirname(virtualFile)
      });
      context.require = spec => {
        if (Object.hasOwn(stubs, spec)) return stubs[spec];
        if (spec === 'fs') return localFs;
        if (spec === 'path') return path;
        if (spec === 'crypto') return require('crypto');
        if (spec === 'worker_threads') return require('worker_threads');
        if (spec === 'http' || spec === 'https' || spec === 'os' || spec === 'url') return require(spec);
        if (spec.startsWith('.')) {
          let rel = path.relative(root, path.resolve(path.dirname(virtualFile), spec)).replace(/\\/g, '/');
          if (!path.extname(rel)) rel += '.js';
          if (REAL_MODULES.has(rel)) return load(rel);
        }
        throw new Error('unmocked test dependency: ' + spec);
      };
      new vm.Script(source, { filename: path.join(ROOT, relative) }).runInContext(context, { timeout: 2000 });
      return module.exports;
    }
    function load(relative) {
      assert.ok(REAL_MODULES.has(relative), 'module not in test allowlist: ' + relative);
      if (!cache.has(relative)) cache.set(relative, evaluate(relative, readSource(relative)));
      return cache.get(relative);
    }
    return { load, evaluate, env: isolatedProcess.env };
  }
  return { home, root, entFile, configFile, fs: localFs, writeRegistry, newProcess, dispose,
    readRegistry: () => JSON.parse(localFs.readFileSync(entFile, 'utf8')),
    assertSafe: () => assert.deepEqual(violations, [], 'no production fs access is allowed') };
}

async function withFixture(fn, registry, config) {
  const fixture = createFixture(registry, config);
  try { return await fn(fixture); }
  finally { try { fixture.assertSafe(); } finally { fixture.dispose(); } }
}
function suite(label) {
  const cases = [];
  return {
    test(name, fn) { cases.push({ name, fn }); },
    async run() {
      let failed = 0;
      for (const { name, fn } of cases) {
        let timer;
        try {
          await Promise.race([
            Promise.resolve().then(fn),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('test timed out')), 5000); })
          ]);
          console.log('PASS ' + name);
        } catch (err) {
          failed++;
          console.error('FAIL ' + name + '\n' + err.stack);
        } finally { clearTimeout(timer); }
      }
      console.log(`${label}: ${cases.length - failed}/${cases.length} passed`);
      if (failed) process.exitCode = 1;
      return { total: cases.length, failed };
    }
  };
}

module.exports = { ROOT, createFixture, withFixture, readSource, uniqueIndex, section, plain, suite };
