// scripts/verify-toutiao-draft.js —— 用 pgc_id 打开草稿编辑页，验证草稿真实存在
// 用法: node scripts/verify-toutiao-draft.js <pgc_id>
const fs = require('fs');
const ports = require('../auth-manager/ports');   // 0915: 端口 = 平台基址 + 企业偏移
const store = require('../auth-manager/store');
const path = require('path');
const os = require('os');
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const ROOT = path.join(__dirname, '..');
const adapter = require(path.join(ROOT, 'platforms', 'toutiao.v4.js'));
const { Cdp, launchBridgeChrome, closeBridgeChrome, TOUTIAO_BASE } = adapter._internals;

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

withBrowserCleanup(async (_x, api) => {
  const pgcId = process.argv[2];
  if (!pgcId) { console.error('用法: node scripts/verify-toutiao-draft.js <pgc_id>'); process.exit(1); }

  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const driver = require(path.join(ROOT, 'lib', 'driver'));
  driver.enableExitCleanup();   // 1208：异常/退出也要关掉本进程自己拉起的头条实例
  const store = require(path.join(ROOT, 'auth-manager', 'store'));
  const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

  // 从持久化授权浏览器提取 Cookie
  const ent = store.loadEnterprises().active;
  const pcfg = { name: 'toutiao', ...cfg.platforms.toutiao, chromePath: cfg.chromePath, browser: cfg.browser };
  pcfg.profileDir = store.profileDir(ent, 'toutiao');
  driver.ensureChrome(pcfg, { headless: true });
  const browser = await driver.connect(ports.portFor(store.loadEnterprises().active, 'toutiao'));
  api.adopt(browser, ports.portFor(store.loadEnterprises().active, 'toutiao'));
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  const cookies = await page.context().cookies([TOUTIAO_BASE + '/']);
  await page.close();
  log('Cookie 条数:', cookies.length);

  const bridge = await launchBridgeChrome(log);
  let cdp = null;
  try {
    cdp = new Cdp(bridge.wsUrl, 60000);
    await cdp.connect();
    await cdp.call('Network.enable');
    await cdp.call('Page.enable');
    await cdp.call('Network.setCookies', {
      cookies: cookies.map((c) => {
        const o = { name: c.name, value: c.value, path: c.path || '/', secure: c.secure !== false };
        if (c.domain) o.domain = c.domain; else o.url = TOUTIAO_BASE + '/';
        if (c.expires && c.expires > 0) o.expires = c.expires;
        return o;
      })
    });
    await cdp.call('Page.navigate', { url: 'https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=' + pgcId });
    let title = '', found = false;
    for (let i = 0; i < 40; i++) {
      await sleep(1000);
      const r = await cdp.evaluate(`(() => {
        const t = document.querySelector('textarea[placeholder*="标题"], [class*=title] textarea, textarea');
        return { ready: document.readyState, title: t ? t.value : '' };
      })()`).catch(() => null);
      if (r && r.ready === 'complete' && r.title) { title = r.title; found = true; break; }
    }
    const shot = await cdp.call('Page.captureScreenshot', { format: 'png' });
    const shotPath = path.join(ROOT, 'out', 'toutiao_verify_' + pgcId + '_' + Date.now() + '.png');
    fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
    log(found ? '✅ 草稿存在，标题: ' + title : '❌ 未在草稿页取到标题（草稿可能不存在或加载慢）');
    log('截图:', shotPath);
    process.exitCode = found ? 0 : 2;
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    await closeBridgeChrome(bridge).catch(() => {});
    try { await browser.close(); } catch (e) {}
  }
}, { port: 0 }).catch((e) => { console.error('FATAL', e.message); process.exit(1); });
