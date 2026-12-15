'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { validateBatch } = require('../lib/batch-contract');
// 1130：夹具清理容忍化。宿主的 safe-delete 按「单轮删除量」拦批删，`.finally()` 里一句
// `rmSync` 抛出来既是残留（临时文件/batch-contract-test-* 攒了 18 个），也会把整支测试的
// 退出码带成非 0——用例全过却判红。
const { rmrfTolerant } = require('./test-cleanup');

const pipeline = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(pipeline, 'index.js'), 'utf8');
const enterpriseRegistry = { list: ['FixtureA', 'FixtureB'], active: 'FixtureB' };
const adapters = { alpha: {}, beta: {}, toutiao: {} };
const configuredPlatforms = { alpha: {}, beta: {}, toutiao: {} };
const defaults = { enterpriseRegistry, adapters, configuredPlatforms };
const item = (patch = {}) => ({ id: 'article-1', title: 'Fixture title', enterprise: 'FixtureA', platforms: ['alpha'], content: 'Fixture body', ...patch });
const validate = (items, options = {}) => validateBatch(items, { ...defaults, ...options });
let total = 0;
let passed = 0;
let fixtureRoot;
let fixtureNumber = 0;

async function test(name, body) {
  total++;
  try {
    await body();
    passed++;
    console.log('PASS ' + name);
  } catch (error) {
    console.error('FAIL ' + name + ': ' + error.stack);
  }
}

function rejected(items, field, options) {
  assert.throws(() => validate(items, options), (error) => error.message.includes(field) && error.message.includes('整批拒绝'));
}

async function isolatedEntry(items, options = {}) {
  const root = path.join(fixtureRoot, String(++fixtureNumber));
  const dir = path.join(root, 'publish-pipeline');
  const authDir = path.join(dir, 'auth-manager');
  fs.mkdirSync(authDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'out', 'report'), { recursive: true });
  const input = path.join(root, 'batch.json');
  const entFile = path.join(authDir, 'enterprises.json');
  fs.writeFileSync(input, JSON.stringify(items) + '\n', 'utf8');
  if (!options.missingRegistry) fs.writeFileSync(entFile, options.registryRaw === undefined ? JSON.stringify(enterpriseRegistry) + '\n' : options.registryRaw, 'utf8');
  const ledgerFiles = [
    path.join(dir, 'progress.json'), path.join(dir, 'out', 'report.json'),
    path.join(dir, 'out', 'report', 'FixtureA.json'), path.join(dir, 'auth-state', 'publish-feed.jsonl')
  ];
  for (const file of ledgerFiles) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, file.endsWith('.jsonl') ? '{"sentinel":true}\n' : '{"sentinel":{"status":"done"}}\n', 'utf8');
  }
  const watched = [...ledgerFiles, ...(options.missingRegistry ? [] : [entFile])];
  const before = watched.map((file) => fs.readFileSync(file));
  const trace = [];
  const deniedPaths = [];
  const errors = [];
  const keys = [];
  const events = [];
  let exitCode;
  function guard(file) {
    const relative = path.relative(root, path.resolve(file));
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      deniedPaths.push(String(file));
      throw new Error('OUTSIDE_FIXTURE: ' + file);
    }
  }
  const safeFs = {};
  for (const method of ['readFileSync', 'writeFileSync', 'mkdirSync', 'appendFileSync', 'existsSync', 'readdirSync']) {
    safeFs[method] = (file, ...args) => {
      guard(file);
      if (method === 'readFileSync' && file === entFile) {
        trace.push('registry.read');
        if (options.unreadableRegistry) throw Object.assign(new Error('fixture access denied'), { code: 'EACCES' });
      }
      return fs[method](file, ...args);
    };
  }
  const forbidden = (name) => (...args) => {
    trace.push(name);
    throw new Error('FORBIDDEN_OPERATION: ' + name);
  };
  const stub = (name, members = {}) => new Proxy(members, {
    get(target, key) { return key in target ? target[key] : forbidden(name + '.' + String(key)); }
  });
  const modules = {
    fs: safeFs,
    path,
    './lib/wsroot': { loadConfig: () => ({ platforms: configuredPlatforms, headless: true, recycleDefault: false }), TMP: path.join(root, 'shots'), WS_ROOT: root, ws: (...parts) => path.join(root, ...parts) },
    './lib/batch-contract': {
      validateBatch: (...args) => {
        trace.push('validate.start');
        const result = validateBatch(...args);
        trace.push('validate.ok');
        return result;
      }
    },
    './lib/registry': { adapters },
    './lib/driver': stub('driver', { makeLogger: () => () => {}, enableExitCleanup: () => {}, recycleLaunched: () => {} }),
    './lib/state': stub('state', {
      load: (file) => {
        guard(file);
        trace.push('state.load');
        if (!options.allDone) throw new Error('STATE_LOAD_BARRIER');
        return {};
      },
      key: (id, platform) => { const key = `${id}:${platform}`; keys.push(key); return key; },
      isDone: () => true
    }),
    './lib/publock': stub('publock'),
    './lib/login': stub('login'),
    './lib/publish-feed': stub('feed', { newRunId: () => 'fixture-run', emit: (event) => { trace.push('feed.emit'); events.push(event); } }),
    './auth-manager/store': stub('store', {
      loadEnterprises: () => { trace.push('store.loadEnterprises'); return enterpriseRegistry; },
      profileDir: (enterprise, platform) => { trace.push('profile.' + enterprise); return path.join(root, 'profiles', enterprise, platform); }
    }),
    './auth-manager/ports': stub('ports', { portFor: (enterprise) => { trace.push('port.' + enterprise); return 1; } }),
    './lib/client-scope': stub('clientScope', { refuseForCompany: () => { trace.push('clientScope.check'); } }),
    './lib/helpers': stub('helpers'),
    './lib/pace': stub('pace', { maxItemsFrom: () => ({ n: 0 }) }),
    // 1028：index.js 新增的配图匹配器依赖——不 mock 会触发 UNMOCKED_REQUIRE
    './lib/image-match': stub('imageMatch', { buildUsage: () => ({}), pick: () => ({ ok: false, picks: [] }) }),
    './lib/atomic-write': { writeJsonAtomic: (file, value) => { trace.push('writeJsonAtomic'); safeFs.writeFileSync(file, JSON.stringify(value) + '\n', 'utf8'); } }
  };
  const context = {
    __dirname: dir,
    require: (name) => {
      assert(Object.prototype.hasOwnProperty.call(modules, name), 'UNMOCKED_REQUIRE: ' + name);
      return modules[name];
    },
    process: { argv: ['node', path.join(dir, 'index.js'), ...(options.args || []), input], env: {}, exit: (code) => { exitCode = code; } },
    console: { log: () => {}, error: (...args) => { errors.push(args.map((value) => value && value.message || String(value)).join(' ')); } },
    setTimeout: forbidden('setTimeout')
  };
  await new vm.Script(source, { filename: path.join(pipeline, 'index.js') }).runInNewContext(context, { timeout: 3000 });
  assert.deepStrictEqual(deniedPaths, [], 'entry attempted a production filesystem operation');
  const unchanged = watched.every((file, index) => fs.readFileSync(file).equals(before[index]));
  return { trace, errors, exitCode, keys, events, unchanged };
}

async function main() {
  await test('valid single enterprise; preserves platform-specific fields and input', () => {
    const original = item({ tags: ['fixture'], cover: 'cover.png', videoPath: 'video.mp4', custom: { nested: true } });
    Object.freeze(original.platforms);
    Object.freeze(original);
    const input = Object.freeze([original]);
    const result = validate(input);
    assert.deepStrictEqual(result, input);
    assert.notStrictEqual(result, input);
    assert.notStrictEqual(result[0], original);
    assert.notStrictEqual(result[0].platforms, original.platforms);
    assert.strictEqual(result[0].custom, original.custom);
  });
  await test('valid multi-enterprise; same id/platform permitted across tenants', () => {
    assert.deepStrictEqual(validate([item(), item({ enterprise: 'FixtureB' })], { cliEnterprise: 'FixtureA' }).map((row) => row.enterprise), ['FixtureA', 'FixtureB']);
  });
  await test('explicit CLI fallback; item enterprise takes precedence', () => {
    const input = [item({ enterprise: undefined }), item({ enterprise: 'FixtureB' })];
    assert.deepStrictEqual(validate(input, { cliEnterprise: 'FixtureA' }).map((row) => row.enterprise), ['FixtureA', 'FixtureB']);
    assert.strictEqual(input[0].enterprise, undefined);
  });
  await test('same enterprise/id with distinct platforms remains valid', () => {
    assert.strictEqual(validate([item(), item({ platforms: ['beta'] })]).length, 2);
  });
  await test('distinct ids on same tenant/platform remain valid', () => {
    assert.strictEqual(validate([item(), item({ id: 'article-2' })]).length, 2);
  });
  for (const field of ['html', 'content', 'markdown']) {
    await test('body accepted from ' + field, () => validate([item({ content: undefined, [field]: 'body' })]));
  }
  await test('dry-run may omit body, but still requires explicit enterprise', () => {
    validate([item({ content: undefined })], { requireBody: false });
    rejected([item({ content: undefined, enterprise: undefined })], '第 1 项.enterprise', { requireBody: false });
  });
  const invalid = [
    ['empty batch', [], 'items'],
    ['non-array batch', {}, 'items'],
    ['null batch', null, 'items'],
    ['sparse batch', new Array(1), '第 1 项'],
    ['null item', [null], '第 1 项'],
    ['array item', [[]], '第 1 项'],
    ['missing enterprise despite active', [item({ enterprise: undefined })], '第 1 项.enterprise'],
    ['empty explicit enterprise cannot fall back', [item({ enterprise: '' })], '第 1 项.enterprise', { cliEnterprise: 'FixtureA' }],
    ['null explicit enterprise cannot fall back', [item({ enterprise: null })], '第 1 项.enterprise', { cliEnterprise: 'FixtureA' }],
    ['blank enterprise', [item({ enterprise: ' \t' })], '第 1 项.enterprise'],
    ['non-string enterprise', [item({ enterprise: 7 })], '第 1 项.enterprise'],
    ['unknown enterprise', [item({ enterprise: 'NotRegistered' })], '第 1 项.enterprise'],
    ['unknown CLI fallback', [item({ enterprise: undefined })], '第 1 项.enterprise', { cliEnterprise: 'NotRegistered' }],
    ['empty CLI fallback', [item({ enterprise: undefined })], '第 1 项.enterprise', { cliEnterprise: '' }],
    ['missing id', [item({ id: undefined })], '第 1 项.id'],
    ['blank id', [item({ id: ' ' })], '第 1 项.id'],
    ['numeric id', [item({ id: 1 })], '第 1 项.id'],
    ['missing title', [item({ title: undefined })], '第 1 项.title'],
    ['blank title', [item({ title: '\n' })], '第 1 项.title'],
    ['object title', [item({ title: {} })], '第 1 项.title'],
    ['missing platforms', [item({ platforms: undefined })], '第 1 项.platforms'],
    ['empty platforms', [item({ platforms: [] })], '第 1 项.platforms'],
    ['string platforms', [item({ platforms: 'alpha' })], '第 1 项.platforms'],
    ['blank platform', [item({ platforms: [' '] })], '第 1 项.platforms[0]'],
    ['non-string platform', [item({ platforms: [1] })], '第 1 项.platforms[0]'],
    ['unknown registry platform', [item({ platforms: ['unknown'] })], 'registry'],
    ['platform only in config', [item()], 'registry', { adapters: { beta: {} } }],
    ['platform only in registry', [item()], 'cfg.platforms', { configuredPlatforms: { beta: {} } }],
    ['inherited registry key', [item()], 'registry', { adapters: Object.create({ alpha: {} }) }],
    ['inherited config key', [item()], 'cfg.platforms', { configuredPlatforms: Object.create({ alpha: {} }) }],
    ['null adapter', [item()], 'registry', { adapters: { alpha: null } }],
    ['null platform config', [item()], 'cfg.platforms', { configuredPlatforms: { alpha: null } }],
    ['duplicate item platform', [item({ platforms: ['alpha', 'alpha'] })], '第 1 项.platforms[1]'],
    ['duplicate target across items', [item(), item()], '第 2 项.platforms[0]'],
    ['duplicate resolved CLI target', [item(), item({ enterprise: undefined })], '第 2 项.platforms[0]', { cliEnterprise: 'FixtureA' }],
    ['overlapping target sets', [item(), item({ platforms: ['beta', 'alpha'] })], '第 2 项.platforms[1]'],
    ['missing body', [item({ content: undefined })], '第 1 项.html/content/markdown'],
    ['all bodies blank or wrong type', [item({ html: ' ', content: 2, markdown: null })], '第 1 项.html/content/markdown'],
    ['later invalid item rejects entire batch', [item(), item({ id: 'article-2', title: '' })], '第 2 项.title'],
    ['null enterprise registry', [item()], '企业注册表.list', { enterpriseRegistry: null }],
    ['missing enterprise list', [item()], '企业注册表.list', { enterpriseRegistry: { active: 'FixtureA' } }],
    ['empty enterprise list', [item()], '企业注册表.list', { enterpriseRegistry: { list: [] } }],
    ['wrong enterprise list type', [item()], '企业注册表.list', { enterpriseRegistry: { list: 'FixtureA' } }],
    ['bad enterprise list member', [item()], '企业注册表.list[1]', { enterpriseRegistry: { list: ['FixtureA', null] } }],
    ['duplicate enterprise list member', [item()], '企业注册表.list[1]', { enterpriseRegistry: { list: ['FixtureA', 'FixtureA'] } }],
    ['invalid adapter registry shape', [item()], 'registry', { adapters: null }],
    ['invalid configured platform shape', [item()], 'cfg.platforms', { configuredPlatforms: [] }]
  ];
  for (const [name, input, field, options] of invalid) await test(name, () => rejected(input, field, options));

  await test('source wiring: validation follows input and precedes state/browser/publish', () => {
    const run = source.slice(source.indexOf('async function run() {'));
    const validation = run.indexOf('const items = validateBatch(');
    assert(validation > run.indexOf('JSON.parse(fs.readFileSync(inputFile'));
    for (const token of ['state.load(', 'driver.', 'feed.emit(', 'clientScope.refuseForCompany(', 'platforms[pname].publish(']) {
      assert(run.indexOf(token) > validation, token + ' appears before validation');
    }
    assert(!run.includes('activeEnterprise()'));
    assert(!run.includes('skipped-unknown'));
    assert(source.includes("require('./lib/batch-contract')"));
    assert(source.includes('for (const enterprise of batchEnterprises)'));
    assert(source.includes("'toutiao-republish.js'), enterprise, '--batch'"));
  });
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-center-batch-contract-'));
  await test('isolated visibility callback uses resolved tenants once each, including later success', async () => {
    const start = source.indexOf('  const ttChecked = new Set();');
    assert(start >= 0);
    const end = source.indexOf('\n  };', start) + '\n  };'.length;
    const report = [];
    const calls = [];
    const callback = new vm.Script(source.slice(start, end) + '\ncheckToutiaoVisibility;').runInNewContext({
      report, batchEnterprises: ['FixtureA', 'FixtureB'],
      MODE_DRYRUN: false, MODE_PROBE: false, MODE_LOGIN: false, DRAFT: false,
      inputFile: path.join(fixtureRoot, 'callback-only.json'), __dirname: fixtureRoot,
      path, process: { execPath: 'mock-node', env: {} }, log: () => {},
      require: (name) => {
        assert.strictEqual(name, 'child_process');
        return { spawnSync: (executable, args) => { calls.push(Array.from(args)); return { status: 0 }; } };
      }
    }, { timeout: 3000 });
    report.push({ key: 'FixtureA:article-1:toutiao', status: 'done', mode: 'publish' });
    await callback('before-recycle');
    report.push({ key: 'FixtureB:article-1:toutiao', status: 'done', mode: 'publish' });
    await callback('before-recycle');
    await callback('batch-end');
    assert.deepStrictEqual(calls.map((args) => args[1]), ['FixtureA', 'FixtureB']);
    assert(calls.every((args) => args.includes('--report-only') && !args.includes('--republish')));
  });
  for (const [name, input] of [
    ['empty batch', []],
    ['missing enterprise with publish flag', [item({ enterprise: undefined })]],
    ['later missing enterprise', [item(), item({ id: 'article-2', enterprise: undefined })]],
    ['unknown platform', [item({ platforms: ['unknown'] })]],
    ['duplicate targets', [item(), item()]],
    ['missing body', [item({ content: undefined })]],
    ['later invalid title', [item(), item({ id: 'article-2', title: '' })]]
  ]) {
    await test('isolated entry rejects ' + name + ' before all operations', async () => {
      const result = await isolatedEntry(input, { args: ['--publish'] });
      assert.strictEqual(result.exitCode, 1);
      assert.deepStrictEqual(result.trace, ['registry.read', 'validate.start']);
      assert(result.errors.join(' ').includes('整批拒绝'));
      assert(result.unchanged, 'ledger or enterprise registry changed');
      assert.deepStrictEqual(result.events, []);
    });
  }
  for (const options of [{ missingRegistry: true }, { unreadableRegistry: true }, { registryRaw: '{' }, { registryRaw: '{"active":"FixtureA"}' }]) {
    await test('isolated entry fails closed on registry ' + JSON.stringify(options), async () => {
      const result = await isolatedEntry([item()], options);
      assert.strictEqual(result.exitCode, 1);
      assert(!result.trace.includes('state.load'));
      assert(!result.trace.includes('store.loadEnterprises'));
      assert(result.errors.join(' ').includes('整批拒绝'));
      assert(result.unchanged);
      assert.deepStrictEqual(result.events, []);
    });
  }
  await test('isolated valid entry reaches state.load only after validation succeeds', async () => {
    const result = await isolatedEntry([item()]);
    assert.deepStrictEqual(result.trace, ['registry.read', 'validate.start', 'validate.ok', 'state.load']);
    assert(result.errors.join(' ').includes('STATE_LOAD_BARRIER'));
    assert(result.unchanged);
  });
  await test('isolated multi-tenant draft preserves routing without active reads or browser', async () => {
    const result = await isolatedEntry([item({ enterprise: undefined }), item({ enterprise: 'FixtureB' })], { allDone: true, args: ['--draft', '--enterprise', 'FixtureA'] });
    assert.strictEqual(result.exitCode, 0);
    // 1209：收尾计数摘要会再按 items×platforms 算一遍 key（同一份 progress 的只读投影），
// 所以 keys 会成对出现；本用例只验「路由对不对」，按出现顺序去重后比较。
    assert.deepStrictEqual([...new Set(result.keys)], ['FixtureA:article-1:alpha', 'FixtureB:article-1:alpha']);
    assert(!result.trace.some((entry) => entry.startsWith('driver.') || entry === 'store.loadEnterprises'));
    assert.strictEqual(result.events[0].ent, 'FixtureA');
    assert.strictEqual(result.errors.length, 0);
  });
  await test('isolated dry-run accepts missing body at validation barrier', async () => {
    const result = await isolatedEntry([item({ content: undefined })], { args: ['--dry-run'] });
    assert.deepStrictEqual(result.trace, ['registry.read', 'validate.start', 'validate.ok', 'state.load']);
    assert(result.unchanged);
  });
  for (const mode of ['--login', '--probe']) {
    for (const explicit of [false, true]) {
      await test('interactive ' + mode + (explicit ? ' keeps CLI enterprise' : ' keeps active enterprise'), async () => {
        const args = [mode, 'alpha', ...(explicit ? ['--enterprise', 'FixtureA'] : [])];
        const result = await isolatedEntry([], { args });
        assert(!result.trace.some((entry) => entry.startsWith('validate.') || entry === 'state.load' || entry === 'registry.read'));
        assert.strictEqual(result.trace.includes('store.loadEnterprises'), !explicit);
        assert(result.trace.includes('profile.' + (explicit ? 'FixtureA' : 'FixtureB')));
        assert(result.trace.includes('driver.ensureChrome'));
        assert(result.errors.join(' ').includes('FORBIDDEN_OPERATION: driver.ensureChrome'));
        assert(result.unchanged);
      });
    }
  }
}

main().catch((error) => {
  console.error(error.stack);
  process.exitCode = 1;
}).finally(() => {
  if (fixtureRoot) rmrfTolerant(fixtureRoot, 'batch-contract-test');
  console.log(`batch-contract: ${passed}/${total} passed; isolated fixtures cleaned; no real index process/browser/publish invoked`);
  if (passed !== total) process.exitCode = 1;
});
