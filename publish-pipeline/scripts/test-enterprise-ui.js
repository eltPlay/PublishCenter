'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const Module = require('module');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '../..');
const fixture = fs.mkdtempSync(path.join(root, '临时文件', 'enterprise-ui-'));
const pipe = path.join(fixture, 'publish-pipeline');
const sourcePipe = path.join(root, 'publish-pipeline');
const realRegistry = path.join(sourcePipe, 'auth-manager', 'enterprises.json');
const before = fs.readFileSync(realRegistry);
let server, browser, authBrowser, ports, store;
const errors = [];
const log = [];
const noopLog = () => {};   // 闭尾选项里不能出现 {} 字面量（check-script-browser-cleanup 的 B4 形态判据）

async function main() {
  for (const dir of ['auth-manager', 'lib', 'platforms', 'scripts']) {
    fs.cpSync(path.join(sourcePipe, dir), path.join(pipe, dir), {
      recursive: true,
      filter: p => !['auth-state', 'enterprises.json', 'client-scope.json'].includes(path.basename(p))
    });
  }
  fs.writeFileSync(path.join(pipe, 'config.json'), JSON.stringify({
    portBand: 20000, chromePath: path.join(root, 'chrome-win64', 'chrome.exe'),
    browser: path.join(root, 'chrome-win64', 'chrome.exe'), idleCloseMin: 0, platforms: {}, externalInstances: []
  }));
  fs.copyFileSync(path.join(sourcePipe, 'VERSION.json'), path.join(pipe, 'VERSION.json'));
  fs.writeFileSync(path.join(pipe, 'auth-manager', 'enterprises.json'), '{"list":[],"active":null,"portOffsets":{}}');
  fs.writeFileSync(path.join(pipe, 'auth-manager', 'client-scope.json'), '{}');
  process.env.WS_ROOT = fixture;
  process.env.WB_MACHINE_ROLE = 'client';
  process.env.WB_OPS_ROOT = path.join(fixture, 'ops');
  const file = path.join(pipe, 'auth-manager', 'server.js');
  const source = fs.readFileSync(file, 'utf8');
  const boundary = source.indexOf('// 后台定时巡检已整体移除');
  assert(boundary > source.indexOf('const server = http.createServer'));
  const instance = new Module(file, module);
  instance.filename = file;
  instance.paths = Module._nodeModulePaths(path.dirname(file));
  // Run the unchanged HTTP service without startup/periodic process reapers on the shared workstation.
  instance._compile(source.slice(0, boundary) + '\nmodule.exports = { server, ports, store };', file);
  ({ server, ports, store } = instance.exports);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ executablePath: path.join(root, 'chrome-win64', 'chrome.exe'), headless: true });
  const { withBrowserCleanup } = require(path.join(sourcePipe, 'lib', 'browser-cleanup'));
  await withBrowserCleanup(async (_rootCtx, cleanupApi) => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url);
  await page.getByText('暂无企业，请点击「新增企业」', { exact: true }).waitFor();
  assert.equal(await page.locator('#cards .card').count(), 0);
  const emptyDelivery = await fetch(url + '/api/delivery').then(r => r.json());
  assert.equal(emptyDelivery.totals.customers, 0);
  log.push('PASS empty factory state: no inherited enterprise/cards/delivery records');

  async function add(name) {
    await page.locator('#btnAddEnt').click();
    await page.locator('#modalInput').fill(name);
    await page.locator('#modalOk').click();
    await page.waitForFunction(n => document.querySelector('#entSearch').value === n && document.querySelectorAll('#cards .card').length > 0, name);
  }
  await add('迁移验收A');
  await add('迁移验收B');
  assert(store.loadEnterprises().list.includes('迁移验收B'));
  log.push('PASS add after cache warm-up: cards load without restart');
  const waitAuth = page.waitForResponse(r => r.url().includes('/api/auth/shunqi?') && r.request().method() === 'POST', { timeout: 100000 });
  await page.locator('[data-act="auth"][data-p="shunqi"]').click();
  const authResponse = await waitAuth;
  const authResult = await authResponse.json();
  assert.equal(authResponse.status(), 200, JSON.stringify(authResult));
  assert.equal(authResult.started, true);
  authBrowser = await chromium.connectOverCDP('http://127.0.0.1:' + ports.portFor('迁移验收B', 'shunqi'));
  cleanupApi.adopt(authBrowser);   // 异常/exit 时也把夹具授权窗口的页面收掉（实例仍由 finally 定向关）
  const authPage = authBrowser.contexts()[0].pages()[0];
  assert(authPage);
  const cdp = await authPage.context().newCDPSession(authPage);
  const win = await cdp.send('Browser.getWindowForTarget');
  assert.equal(win.bounds.windowState, 'normal');
  assert(win.bounds.left >= 0 && win.bounds.top >= 0);
  await cdp.detach();
  await page.locator('[data-act="cancel"][data-p="shunqi"]').waitFor();
  await page.screenshot({ path: path.join(fixture, 'authorizing.png'), fullPage: true });
  log.push('PASS real Chrome opens for new enterprise; CDP window is on-screen');

  await page.locator('#btnDelEnt').click();
  await page.locator('#modalOk').click();
  await page.locator('#modalOk').click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('正在授权或检测'));
  assert(store.loadEnterprises().list.includes('迁移验收B'));
  log.push('PASS delete during authorization is blocked');

  await page.locator('[data-act="cancel"][data-p="shunqi"]').click();
  await page.locator('#modalOk').click();
  await page.waitForFunction(() => !!document.querySelector('[data-act="auth"][data-p="shunqi"]'), { timeout: 30000 });
  await authBrowser.close().catch(() => {}); authBrowser = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const r = await fetch(url + '/api/status?enterprise=' + encodeURIComponent('迁移验收B')).then(r => r.json());
    if (!r.cards.shunqi.inflight) break;
    await new Promise(r => setTimeout(r, 200));
  }
  const idlePort = ports.portFor('迁移验收B', 'shunqi') + 1;
  const child = require('child_process').spawn(path.join(root, 'chrome-win64', 'chrome.exe'), [
    '--no-sandbox', '--no-first-run', '--no-default-browser-check',
    '--user-data-dir=' + store.profileDir('迁移验收B', 'shunqi'),
    '--remote-debugging-port=' + idlePort, '--remote-allow-origins=*', 'about:blank'
  ], { detached: true, stdio: 'ignore', windowsHide: false });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
  let ready = false;
  const readyDeadline = Date.now() + 30000;
  while (!ready && Date.now() < readyDeadline) {
    try { ready = (await fetch('http://127.0.0.1:' + idlePort + '/json/version', { signal: AbortSignal.timeout(500) })).ok; } catch (_) {}
    if (!ready) await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert(ready, 'idle fixture Chrome did not start');
  for (const expected of ['迁移验收B', '迁移验收A']) {
    assert.equal(store.loadEnterprises().active, expected);
    await page.locator('#btnDelEnt').click();
    await page.locator('#modalOk').click();
    const response = page.waitForResponse(r => r.request().method() === 'DELETE');
    await page.locator('#modalOk').click();
    const deleted = await response;
    assert.equal(deleted.status(), 200, await deleted.text());
    await page.waitForFunction(n => document.querySelector('#entSearch').value !== n, expected);
  }
  await page.getByText('暂无企业，请点击「新增企业」', { exact: true }).waitFor();
  assert.deepEqual(store.loadEnterprises().list, []);
  assert.equal(store.loadEnterprises().active, null);
  assert.equal(await page.locator('#cards .card').count(), 0);
  let idleAlive = false;
  try { idleAlive = (await fetch('http://127.0.0.1:' + idlePort + '/json/version', { signal: AbortSignal.timeout(2000) })).ok; } catch (_) {}
  assert.equal(idleAlive, false);
  log.push('PASS deletion closes owned browser on legacy port; last enterprise remains empty');

  await add('错误反馈验收');
  await page.route('**/api/status?*', route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'fixture status failure' }) }));
  await page.getByText('授权状态读取失败：fixture status failure', { exact: true }).waitFor({ timeout: 12000 });
  assert.equal(await page.locator('#cards .card').count(), 0);
  await page.screenshot({ path: path.join(fixture, 'status-error.png'), fullPage: true });
  log.push('PASS status error is visible and previous cards are cleared');
  await page.unroute('**/api/status?*');
  await page.locator('[data-act="auth"][data-p="shunqi"]').waitFor({ timeout: 12000 });
  log.push('PASS status recovery redraws cards');
  assert.deepEqual(errors, []);
  assert(fs.readFileSync(realRegistry).equals(before));
  console.log(log.join('\n'));
  console.log('PASS no page errors; production enterprise registry unchanged');
  console.log('Evidence directory: ' + fixture);
  }, { browser, log: noopLog });
}
main().catch(e => { console.log(log.join('\n')); console.error(e); process.exitCode = 1; }).finally(async () => {
  if (authBrowser) {
    try { const s = await authBrowser.newBrowserCDPSession(); await s.send('Browser.close'); } catch (_) {}
    await authBrowser.close().catch(() => {});
  }
  try {
    const report = path.join(fixture, 'instances.json');
    require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(sourcePipe, 'scripts', 'list-chrome-instances.ps1'), '-OutFile', report], { stdio: 'ignore', timeout: 20000 });
    const rows = JSON.parse(fs.readFileSync(report, 'utf8').replace(/^\uFEFF/, ''));
    for (const row of rows) {
      const rel = path.relative(fixture, row.udd || root);
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      const version = await fetch('http://127.0.0.1:' + row.port + '/json/version', { signal: AbortSignal.timeout(4000) }).then(r => r.json());
      await new Promise((resolve, reject) => {
        const socket = new WebSocket(version.webSocketDebuggerUrl);
        const timer = setTimeout(() => { socket.close(); reject(new Error('Test browser cleanup timed out')); }, 5000);
        socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
        socket.onclose = () => { clearTimeout(timer); resolve(); };
        socket.onerror = () => { clearTimeout(timer); reject(new Error('Test browser cleanup failed')); };
      });
    }
  } catch (e) { console.error('Cleanup: ' + e.message); process.exitCode = 1; }
  if (browser) await browser.close().catch(() => {});
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  if (!fs.readFileSync(realRegistry).equals(before)) { console.error('Production registry changed during test'); process.exitCode = 1; }
  console.log('Evidence directory: ' + fixture);
  process.exit(process.exitCode || 0);
});
