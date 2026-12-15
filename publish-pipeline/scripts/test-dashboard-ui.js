'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { chromium } = require('playwright');
const { withBrowserCleanup } = require('../lib/browser-cleanup');
const { createStreamer } = require('../lib/feed-stream');
const root = path.resolve(__dirname, '../..');
const html = fs.readFileSync(path.join(root, 'publish-pipeline/auth-manager/public/index-unified.html'));
const streamFeedFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dash-sse-')), 'publish-feed.jsonl');
fs.writeFileSync(streamFeedFile, '');
const streamer = createStreamer({ file: streamFeedFile, pollMs: 60, keepAliveMs: 5000, maxClients: 4 });
const holds = new Map();
const requests = [];
const pageErrors = [];
const log = () => {};
let active = '甲企业';
let browser;
const customers = ['company', 'client', 'mixed'].map((socialRunBy, i) => ({
  enterprise: '夹具' + i, socialRunBy, machine: 'fixture-machine', status: 'partial',
  summary: {social:{planned:2,done:1,byPlatform:{sohu:{runBy:'company'},shunqi:{runBy:'client'}}}},
}));
function hold(key) {
  let arrived;
  const ready = new Promise(resolve => { arrived = resolve; });
  const entry = {ready,arrived,release:null};
  holds.set(key, entry);
  return entry;
}
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const query = u.searchParams;
  requests.push(req.url);
  const respond = (data, status = 200) => {
    res.writeHead(status, {'Content-Type':'application/json'});
    res.end(JSON.stringify(data));
  };
  if (u.pathname === '/') { res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); res.end(html); return; }
  if (u.pathname === '/api/enterprises/active') {
    let raw = ''; req.on('data', c => { raw += c; }); req.on('end', () => { active = JSON.parse(raw).name; respond({ok:true}); }); return;
  }
  if (u.pathname === '/api/enterprises') return respond({list:['甲企业','乙企业'],active});
  if (u.pathname === '/api/status') return respond({cards:{},platforms:[],enterprise:active});
  if (u.pathname === '/api/version') return respond({version:'fixture'});
  if (u.pathname === '/api/http-failure') return respond({message:'fixture failure'}, 503);
  if (u.pathname === '/api/publish/feed/stream') {
    const cursor = Number(query.get('cursor'));
    return streamer.add(req, res, Number.isFinite(cursor) ? cursor : undefined) ? undefined
      : respond({error:'fixture stream full'}, 503);
  }
  if (u.pathname === '/api/slow-test') return;
  if (u.pathname === '/api/publish/summary') return respond({today:{done:query.get('ent') === '甲企业' ? 11 : 22},recentFails:[]});
  const key = u.pathname === '/api/publish/feed' ? 'feed:' + (query.get('ent') || 'all')
    : u.pathname === '/api/delivery' ? 'date:' + query.get('date') : null;
  const data = u.pathname === '/api/publish/feed' ? {runs:[],live:{locks:[],publishing:[]}}
    : u.pathname === '/api/delivery' ? {date:query.get('date'),generatedAt:new Date().toISOString(),totals:{customers:3,partial:3},customers,sourceErrors:[]}
    : null;
  if (key && holds.has(key)) {
    const entry = holds.get(key); holds.delete(key);
    entry.release = (error) => respond(error ? {error} : data, error ? 500 : 200);
    entry.arrived(); return;
  }
  if (data) return respond(data);
  if (u.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  respond({error:'unexpected fixture route: ' + req.url}, 404);
});
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({executablePath:path.join(root,'chrome-win64/chrome.exe'),headless:true});
  await withBrowserCleanup(async () => {
    const page = await browser.newPage({viewport:{width:1440,height:1000}});
    await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort());
    await page.addInitScript(() => {
      window.setInterval = () => 0;
      const timeout = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) => fn.name === 'feedLoop' ? 0 : timeout(fn, ms, ...args);
      window.IntersectionObserver = class { observe() {} disconnect() {} };
    });
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(origin);
    await page.waitForFunction(() => document.querySelector('#dlUpdated').textContent.includes('生成'));
    await page.evaluate(() => renderFeed());
    assert.equal(await page.locator('#feedStats .s-num').first().textContent(), '11');
    console.log('PASS isolated dev server golden-path load');

    for (const staleError of [false, true]) {
      const old = hold('feed:甲企业');
      await page.evaluate(() => { activeEnt = '甲企业'; window.oldFeed = renderFeed(); });
      await old.ready;
      await page.evaluate(() => { activeEnt = '乙企业'; return renderFeed(); });
      old.release(staleError ? 'stale request failure' : null);
      await page.evaluate(() => window.oldFeed);
      assert.equal(await page.locator('#feedStats .s-num').first().textContent(), '22');
      assert.match(await page.locator('#feedUpdated').textContent(), /乙企业/);
      console.log('PASS stale enterprise ' + (staleError ? 'error' : 'success') + ' discarded');
    }
    const oldRange = hold('feed:乙企业');
    await page.evaluate(() => { window.oldFeed = renderFeed(); });
    await oldRange.ready;
    await page.locator('label.switch').filter({has:page.locator('#feedAllEnt')}).click();
    await page.waitForFunction(() => document.querySelector('#feedUpdated').textContent.includes('全部企业'));
    oldRange.release(); await page.evaluate(() => window.oldFeed);
    assert.match(await page.locator('#feedUpdated').textContent(), /全部企业/);
    console.log('PASS all-enterprise scope change retains latest result');

    const oldDate = hold('date:2026-11-05');
    await page.locator('#dlDate').fill('2026-11-05');
    await page.locator('#dlDate').dispatchEvent('change');
    await oldDate.ready;
    await page.locator('#dlDate').fill('2026-11-06');
    await page.locator('#dlDate').dispatchEvent('change');
    oldDate.release();
    await page.waitForFunction(() => document.querySelector('#dlUpdated').textContent.startsWith('2026-11-06'), null, {timeout:5000});
    assert(requests.some(url => url === '/api/delivery?date=2026-11-06'));
    console.log('PASS latest date refresh is not lost while busy');
    assert.equal(await page.locator('.dl-run').nth(0).textContent(), '公司机');
    assert.match(await page.locator('.dl-run').nth(1).textContent(), /外部机.*fixture-machine/);
    assert.match(await page.locator('.dl-run').nth(2).textContent(), /公司机.*外部机/);
    assert.match(await page.locator('.dl-run').nth(2).getAttribute('title'), /顺企网.*外部机/);
    console.log('PASS company/client/mixed labels use backend platform ownership');
    assert.match((await page.evaluate(() => api('/api/http-failure'))).error, /503/);
    assert.match((await page.evaluate(() => api('/api/slow-test', {timeoutMs:50}))).error, /超时/);
    console.log('PASS HTTP status and read timeout surfaced');
    await page.waitForFunction(() => typeof feedStream !== 'undefined' && feedStream && feedStream.readyState === EventSource.OPEN, null, {timeout:8000});
    const pushedBefore = requests.filter(url => url.startsWith('/api/publish/feed?')).length;
    fs.appendFileSync(streamFeedFile, JSON.stringify({ phase: 'item-end', ent: '甲企业', status: 'ok', ts: Date.now() }) + '\n');
    let pushedAfter = pushedBefore;
    for (let i = 0; i < 60 && pushedAfter <= pushedBefore; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      pushedAfter = requests.filter(url => url.startsWith('/api/publish/feed?')).length;
    }
    assert(pushedAfter > pushedBefore, 'SSE 事件没有触发看板刷新');
    console.log('PASS pushed event refreshes the board without waiting for the poll');
    await page.locator('#themeToggle').click();
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({path:path.join(root,'临时文件/dashboard-correctness.png'),fullPage:true});
    assert.deepEqual(pageErrors, []);
    console.log('dashboard-ui: 10/10 passed; real browser; fixture routes only');
  }, {browser,log});
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  streamer.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(path.dirname(streamFeedFile), {recursive:true, force:true});
});
