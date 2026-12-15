'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const path = require('path');

const { createApp } = require('../src/app');

const FIXTURE_ROOT = path.join(__dirname, 'fixtures', 'ws');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function startApp(options = {}) {
  const app = createApp({
    root: FIXTURE_ROOT,
    publicDir: PUBLIC_DIR,
    authManagerUrl: 'http://127.0.0.1:1/',
    selfOrigin: 'http://127.0.0.1:9896',
    ...options
  });
  const server = http.createServer(app.handler);
  const port = await listen(server);
  return {
    base: `http://127.0.0.1:${port}`,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      })
  };
}

async function getJson(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { res, body, text };
}

test('server: 总览与健康检查', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const health = await getJson(`${app.base}/api/health`);
  assert.equal(health.res.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(health.body.mode, '单机只读');
  assert.equal(health.body.sources.length, 13);

  const overview = await getJson(`${app.base}/api/overview`);
  assert.equal(overview.res.status, 200);
  assert.equal(overview.body.progress.total, 5);
  assert.equal(overview.body.progress.batches, 4);
  assert.equal(overview.body.quotas.count, 3);
  assert.ok(overview.body.dailyRuns.recent.length >= 2);
  assert.equal(overview.body.shadow.latest.date, '2026-12-14');
  assert.ok(overview.body.sources.every((s) => !s.required || (s.exists && s.jsonOk)));
});

test('server: 失败/重试接口不泄露凭据', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const all = await getJson(`${app.base}/api/failures?limit=10`);
  assert.equal(all.body.total, 3);
  assert.equal(all.body.counts.failed, 1);

  const failed = await getJson(`${app.base}/api/failures?status=failed&limit=10`);
  assert.equal(failed.body.total, 1);
  assert.equal(failed.body.items[0].task, 'task-a');
  assert.ok(!failed.text.includes('SECRET'));
  assert.ok(!failed.text.includes('pv_sig='));
  assert.ok(!failed.text.includes('token='));
});

test('server: 批次接口包含台账/任务组/示例企业B批次', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const { res, body } = await getJson(`${app.base}/api/batches?limit=10`);
  assert.equal(res.status, 200);
  assert.equal(body.taskGroups.total, 4);
  assert.equal(body.runs.total, 3);
  assert.equal(body.runs.recent[0].date, '2026-12-14');
  assert.equal(body.example_bBatches.items.length, 2);
  assert.equal(body.example_bBatches.items[0].batch, 2);
});

test('server: 配额接口不输出 note 与凭据文件路径', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const { res, body, text } = await getJson(`${app.base}/api/quotas`);
  assert.equal(res.status, 200);
  assert.equal(body.items.length, 3);
  assert.ok(!text.includes('SECRET'));
  assert.ok(!text.includes('13900000000'));
  const example_a = body.items.find((item) => item.id === 'quota-example_a-shunqi');
  assert.equal(example_a.totals.product, 40);
});

test('server: 日志尾部读取、脱敏与非法文件名拒绝', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const tail = await getJson(`${app.base}/api/logs?file=pipeline-20261214.log&limit=2`);
  assert.equal(tail.res.status, 200);
  assert.equal(tail.body.selected.lines.length, 2);
  assert.ok(!tail.text.includes('SHOULD_NOT_LEAK'));
  assert.ok(tail.body.selected.lines.join('\n').includes('完成'));

  const invalid = await getJson(`${app.base}/api/logs?file=..%2Fprogress.json&limit=2`);
  assert.equal(invalid.res.status, 400);
  assert.match(invalid.body.error, /白名单/);
});

test('server: 只读边界（POST 405、路径遍历 404、未知 API 404）', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const post = await getJson(`${app.base}/api/overview`, { method: 'POST' });
  assert.equal(post.res.status, 405);
  assert.equal(post.body.error, 'read-only');

  const traversal = await fetch(`${app.base}/..%2F..%2Fpackage.json`);
  assert.equal(traversal.status, 404);

  const unknown = await getJson(`${app.base}/api/nope`);
  assert.equal(unknown.res.status, 404);

  const index = await fetch(`${app.base}/`);
  assert.equal(index.status, 200);
  assert.equal(index.headers.get('x-frame-options'), 'DENY');
  assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await index.text();
  assert.ok(html.includes('只读状态台'));

  const vue = await fetch(`${app.base}/vendor/vue.global.prod.js`);
  assert.equal(vue.status, 200);
  assert.ok((await vue.text()).includes('vue v3'));

  const head = await fetch(`${app.base}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await head.text()).length, 0);
});

test('server: 每日看板扫描、同源预览、相对资源与下载', async (t) => {
  const app = await startApp();
  t.after(() => app.close());

  const list = await getJson(`${app.base}/api/dashboards?days=14`);
  assert.equal(list.res.status, 200);
  assert.equal(list.body.total, 2);
  assert.equal(list.body.latest.date, '2026-12-14');
  assert.match(list.body.commands.scheduledTask, /PublishCenter-DailyDashboard/);

  const preview = await fetch(`${app.base}/daily-dashboard/20261214/`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(preview.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  const previewText = await preview.text();
  assert.ok(previewText.includes('fixture 每日看板'));
  assert.ok(previewText.includes('href="assets/preview.css"'));
  assert.ok(!previewText.includes('SECRETSIG'));

  const asset = await fetch(`${app.base}/daily-dashboard/20261214/assets/preview.css`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /text\/css/);
  assert.ok((await asset.text()).includes('color'));

  const traversal = await fetch(`${app.base}/daily-dashboard/20261214/..%2F..%2Fprogress.json`);
  assert.equal(traversal.status, 404);

  const download = await fetch(`${app.base}/api/dashboards/download?date=20261214`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.match(download.headers.get('content-disposition'), /filename\*=UTF-8''/);
  const downloadText = await download.text();
  assert.ok(!downloadText.includes('SECRETSIG')); // 下载同样脱敏，原件仍在本地看板目录
  assert.ok(downloadText.includes('每日创作与发布看板'));

  const missing = await getJson(`${app.base}/api/dashboards/download?date=20261211`);
  assert.equal(missing.res.status, 404);

  const redirect = await fetch(`${app.base}/daily-dashboard/20261214`, { redirect: 'manual' });
  assert.equal(redirect.status, 302);
  assert.match(redirect.headers.get('location'), /\/daily-dashboard\/20261214\/$/);
});

test('server: 授权中心不可达时返回启动方式', async (t) => {
  const probeServer = http.createServer((req, res) => res.end('x'));
  const probePort = await listen(probeServer);
  await new Promise((resolve) => probeServer.close(resolve));

  const app = await startApp({ authManagerUrl: `http://127.0.0.1:${probePort}/` });
  t.after(() => app.close());

  const { res, body } = await getJson(`${app.base}/api/auth-manager?probe=1`);
  assert.equal(res.status, 200);
  assert.equal(body.reachable, false);
  assert.equal(body.frame.allowed, null);
  assert.match(body.startHint, /start-auth-manager\.bat/);
  assert.ok(body.note.includes('不代理'));
});

test('server: 授权中心禁止嵌入时返回降级判据', async (t) => {
  const authServer = http.createServer((req, res) => {
    res.writeHead(200, { 'X-Frame-Options': 'DENY' });
    res.end('denied');
  });
  const authPort = await listen(authServer);
  t.after(
    () =>
      new Promise((resolve) => {
        authServer.closeAllConnections();
        authServer.close(resolve);
      })
  );

  const app = await startApp({ authManagerUrl: `http://127.0.0.1:${authPort}/` });
  t.after(() => app.close());

  const { body } = await getJson(`${app.base}/api/auth-manager?probe=1`);
  assert.equal(body.reachable, true);
  assert.equal(body.frame.allowed, false);
  assert.match(body.frame.reason, /X-Frame-Options/);
});
