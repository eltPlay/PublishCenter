'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  AuthServiceAdapter,
  AuthServiceAdapterError,
  createFromEnv,
  loadConfig,
  normalizeMode,
  normalizeBase,
} = require('../lib/auth-service-adapter');

const KEY = { machine: 'm', tenant: '示例企业A2', account_code: 'a', platform: 'shunqi' };
const STATUS = {
  ...KEY, state: 'authorized', authorized: true,
  updated_at: '2026-12-02T10:00:00.000Z', last_check_at: '2026-12-02T10:00:00.000Z',
  expires_at: null, error_code: null, message: null, job_id: null, source: 'test',
};

function stubServer(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const body = raw ? JSON.parse(raw) : null;
      calls.push({ method: req.method, path: url.pathname, query: url.search, body });
      handler(req, res, { url, body });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, calls, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

function json(res, code, body) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

test('三态配置：默认 legacy，非法值拒绝，base 只允许回环', () => {
  assert.equal(loadConfig({}).mode, 'legacy');
  assert.equal(loadConfig({ AUTH_SERVICE_MODE: 'shadow' }).mode, 'shadow');
  assert.equal(loadConfig({ AUTH_SERVICE_MODE: 'PRIMARY' }).mode, 'primary');
  assert.throws(() => normalizeMode('active'), /只允许 legacy\/shadow\/primary/);
  assert.throws(() => normalizeBase('http://203.0.113.10:9881'), /只允许回环/);
  assert.throws(() => normalizeBase('file:///tmp/a'), /只允许回环/);
  assert.equal(normalizeBase('http://localhost:9881/'), 'http://localhost:9881');
  assert.equal(createFromEnv({ env: { AUTH_SERVICE_MODE: 'bad' } }).mode, 'legacy');
});

test('primary：start/check/revoke/cancel 走 auth-service，映射回 9876 形状', async () => {
  const { server, calls, baseUrl } = await stubServer((req, res, { url }) => {
    if (url.pathname === '/auth/start') return json(res, 200, { ok: true, request_id: 'auth_test', status: { ...STATUS, state: 'authorizing', authorized: false } });
    if (url.pathname === '/auth/check') return json(res, 200, { ok: true, status: STATUS });
    if (url.pathname === '/auth/revoke') return json(res, 200, { ok: true, status: { ...STATUS, state: 'unauthorized', authorized: false }, details: { killed: true, profile_deleted: true, error: null } });
    if (url.pathname === '/auth/cancel') return json(res, 200, { ok: true, cancelled: true, status: { ...STATUS, state: 'authorized', authorized: true }, details: { restored_status: 'authorized' } });
    return json(res, 404, { error: 'NOT_FOUND' });
  });
  try {
    const adapter = new AuthServiceAdapter({ env: {}, mode: 'primary', baseUrl, log: () => {}, machine: 'm', accountCode: 'a' });
    const started = await adapter.start(KEY.tenant, KEY.platform);
    assert.equal(started.ok, true);
    assert.equal(started.started, true);
    assert.equal(started.via, 'auth-service');
    assert.equal(started.status.state, 'authorizing');
    assert.deepEqual(calls[0].body, { ...KEY, method: 'auto' });

    const checked = await adapter.check(KEY.tenant, KEY.platform);
    assert.equal(checked.ok, true);
    assert.equal(checked.status.authorized, true);

    const revoked = await adapter.revoke(KEY.tenant, KEY.platform);
    assert.equal(revoked.ok, true);
    assert.equal(revoked.killed, true);
    assert.equal(revoked.profileDeleted, true);

    const cancelled = await adapter.cancel(KEY.tenant, KEY.platform);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.details.restored_status, 'authorized');

    assert.deepEqual(calls.map((call) => call.path), ['/auth/start', '/auth/check', '/auth/revoke', '/auth/cancel']);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test('shadow：只读 /auth/status，不复制写动作', async () => {
  const { server, calls, baseUrl } = await stubServer((req, res, { url }) => {
    if (url.pathname === '/auth/status') return json(res, 200, STATUS);
    return json(res, 200, { ok: true });
  });
  try {
    const adapter = new AuthServiceAdapter({ env: {}, mode: 'shadow', baseUrl, log: () => {}, machine: 'm', accountCode: 'a' });
    const status = await adapter.shadowStatus(KEY.tenant, KEY.platform, 'start');
    assert.equal(status.state, 'authorized');
    assert.deepEqual(calls.map((call) => call.path), ['/auth/status']);
    assert.ok(calls[0].query.includes('account_code=a'));
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test('legacy：不发任何 HTTP（9876 旧路径零变化）', async () => {
  const { server, calls, baseUrl } = await stubServer((req, res) => json(res, 200, { ok: true }));
  try {
    const adapter = new AuthServiceAdapter({ env: {}, mode: 'legacy', baseUrl, log: () => {}, machine: 'm', accountCode: 'a' });
    assert.equal(adapter.isLegacy, true);
    assert.equal(await adapter.shadowStatus(KEY.tenant, KEY.platform, 'start'), null);
    assert.equal(calls.length, 0);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test('primary 回退分类：连接拒绝/5xx 可回退，4xx 与超时不回退', async () => {
  const { server, baseUrl } = await stubServer((req, res, { url }) => {
    if (url.pathname === '/auth/start') return json(res, 503, { error: 'UNAVAILABLE', message: 'down' });
    if (url.pathname === '/auth/check') return json(res, 409, { error: 'AUTH_IN_PROGRESS', message: 'busy' });
    return json(res, 404, { error: 'NOT_FOUND' });
  });
  try {
    const adapter = new AuthServiceAdapter({ env: {}, mode: 'primary', baseUrl, log: () => {}, machine: 'm', accountCode: 'a' });
    await assert.rejects(
      () => adapter.start(KEY.tenant, KEY.platform),
      (error) => error instanceof AuthServiceAdapterError
        && error.code === 'UNAVAILABLE'
        && error.statusCode === 503
        && adapter.shouldFallback('start', error) === true,
    );
    await assert.rejects(
      () => adapter.check(KEY.tenant, KEY.platform),
      (error) => error.code === 'AUTH_IN_PROGRESS'
        && error.statusCode === 409
        && adapter.shouldFallback('check', error) === false,
    );
    assert.equal(adapter.shouldFallback('start', { fallbackEligible: true, kind: 'timeout' }), false);
    assert.equal(adapter.shouldFallback('check', { fallbackEligible: true, kind: 'timeout' }), true);
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }
});

test('primary 连接拒绝：标记可回退，9876 才能走 legacy', async () => {
  const probe = await stubServer((req, res) => json(res, 200, {}));
  const closedPort = new URL(probe.baseUrl).port;
  await new Promise((resolve) => probe.server.close(() => resolve()));
  const adapter = new AuthServiceAdapter({
    env: {}, mode: 'primary', baseUrl: `http://127.0.0.1:${closedPort}`, log: () => {}, machine: 'm', accountCode: 'a',
  });
  await assert.rejects(
    () => adapter.status(KEY.tenant, KEY.platform),
    (error) => error.code === 'AUTH_SERVICE_UNREACHABLE'
      && error.fallbackEligible === true
      && adapter.shouldFallback('check', error) === true,
  );
});