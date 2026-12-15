'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const {
  analyzeFrameHeaders,
  probeAuthManager
} = require('../src/auth-manager');

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        url: `http://127.0.0.1:${server.address().port}/`
      });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
}

test('auth-manager: 无禁止响应头 → 允许嵌入', async (t) => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html>auth manager</html>');
  });
  t.after(() => closeServer(server));

  const result = await probeAuthManager(url, { selfOrigin: 'http://127.0.0.1:9896' });
  assert.equal(result.reachable, true);
  assert.equal(result.statusCode, 200);
  assert.equal(result.frame.allowed, true);
});

test('auth-manager: X-Frame-Options 拒绝 → 降级判定', async (t) => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(200, { 'X-Frame-Options': 'DENY' });
    res.end('denied');
  });
  t.after(() => closeServer(server));

  const result = await probeAuthManager(url, { selfOrigin: 'http://127.0.0.1:9896' });
  assert.equal(result.reachable, true);
  assert.equal(result.frame.allowed, false);
  assert.match(result.frame.reason, /X-Frame-Options/);
});

test('auth-manager: SAMEORIGIN 跨端口 → 不允许嵌入', async (t) => {
  const { server, url } = await startServer((req, res) => {
    res.writeHead(200, { 'X-Frame-Options': 'SAMEORIGIN' });
    res.end('sameorigin');
  });
  t.after(() => closeServer(server));

  const result = await probeAuthManager(url, { selfOrigin: 'http://127.0.0.1:9896' });
  assert.equal(result.frame.allowed, false);
  assert.match(result.frame.reason, /SAMEORIGIN/);
});

test('auth-manager: CSP frame-ancestors none/self 与放行来源', () => {
  const none = analyzeFrameHeaders(
    { 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" },
    'http://127.0.0.1:9896'
  );
  assert.equal(none.allowed, false);

  const selfOnly = analyzeFrameHeaders(
    { 'content-security-policy': "frame-ancestors 'self'" },
    'http://127.0.0.1:9896'
  );
  assert.equal(selfOnly.allowed, false);

  const allowed = analyzeFrameHeaders(
    { 'content-security-policy': 'frame-ancestors http://127.0.0.1:9896' },
    'http://127.0.0.1:9896'
  );
  assert.equal(allowed.allowed, true);

  const wildcard = analyzeFrameHeaders(
    { 'content-security-policy': 'frame-ancestors *' },
    'http://127.0.0.1:9896'
  );
  assert.equal(wildcard.allowed, true);
});

test('auth-manager: 9876 未运行 → 不可达提示', async () => {
  const { server, url } = await startServer((req, res) => res.end('x'));
  const port = server.address().port;
  await closeServer(server);

  const result = await probeAuthManager(`http://127.0.0.1:${port}/`, {
    timeoutMs: 600,
    selfOrigin: 'http://127.0.0.1:9896'
  });
  assert.equal(result.reachable, false);
  assert.equal(result.frame.allowed, null);
  assert.ok(result.error);
});

test('auth-manager: 跟随重定向后再判断响应头', async (t) => {
  const target = await startServer((req, res) => {
    res.writeHead(200, { 'X-Frame-Options': 'DENY' });
    res.end('target');
  });
  t.after(() => closeServer(target.server));

  const redirect = await startServer((req, res) => {
    res.writeHead(302, { Location: target.url });
    res.end();
  });
  t.after(() => closeServer(redirect.server));

  const result = await probeAuthManager(redirect.url, {
    selfOrigin: 'http://127.0.0.1:9896'
  });
  assert.equal(result.reachable, true);
  assert.equal(result.finalUrl, target.url);
  assert.equal(result.frame.allowed, false);
});
