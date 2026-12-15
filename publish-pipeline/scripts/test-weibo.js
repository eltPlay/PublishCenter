// scripts/test-weibo.js —— 微博图文单篇直发测试(发真实微博!发完请到后台及时删除)
// 用法: node scripts/test-weibo.js [企业名]   (缺省取活跃企业)
// 前置: 9876 已完成微博授权(profiles/<企业>/weibo 存在登录态)
const fs = require('fs');
const ports = require('../auth-manager/ports');   // 0915: 端口 = 平台基址 + 企业偏移
const store = require('../auth-manager/store');
const path = require('path');
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const ROOT = path.join(__dirname, '..');
const PLATFORM = 'weibo';
const adapter = require(path.join(ROOT, 'platforms', PLATFORM + '.v4.js'));

// ⚠ 真实发布闸（P0 拆雷·1012）：本脚本会向线上平台真发内容（平台见上方 PLATFORM）——有线上副作用、
//   发完需人工到后台删除，**不是只读回归测试**。默认拒绝执行，防「把 test-* 跑一遍」误发。
//   确要真发：先 set WB_LIVE_PUBLISH=1 再运行本脚本；只想验链路请用 dryRun 变体（如 test-weibo-dryrun.js）。
if (process.env.WB_LIVE_PUBLISH !== '1') {
  console.error('[已拒绝] 本脚本会向 ' + PLATFORM + ' 真实发布内容（线上副作用，发完需人工删除），不是只读测试。');
  console.error('         确要真发：先  set WB_LIVE_PUBLISH=1  再运行本脚本；只想验链路请用 dryRun 变体（如 test-weibo-dryrun.js）。');
  process.exit(3);
}

withBrowserCleanup(async (_x, api) => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const driver = require(path.join(ROOT, 'lib', 'driver'));
  const store = require(path.join(ROOT, 'auth-manager', 'store'));
  const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

  const ent = process.argv[2] || store.loadEnterprises().active;
  const imgDir = store.enterpriseImageDir(ent);
  const imgs = store.pickImages(store.listImages(imgDir), 3);
  if (!imgs.length) { console.error('企业配图库为空: ' + imgDir); process.exit(1); }
  log('企业: ' + ent + ' | 配图 ' + imgs.length + ' 张');

  const pcfg = { name: PLATFORM, ...cfg.platforms[PLATFORM], chromePath: cfg.chromePath, browser: cfg.browser };
  pcfg.profileDir = store.profileDir(ent, PLATFORM);
  driver.ensureChrome(pcfg, { headless: false, startMinimized: true });
  const browser = await driver.connect(ports.portFor(store.loadEnterprises().active, 'weibo'));
  api.adopt(browser, ports.portFor(store.loadEnterprises().active, 'weibo'));
  const page = await browser.contexts()[0].newPage();
  const item = {
    id: 'test_' + PLATFORM + '_' + Date.now(),
    title: '测试发布',
    content: '【测试发布】这是一条发布管线测试微博,验证图床上传与发布链路,发布后即删除。\n第二段:配图为企业配图库样图,内容仅用于链路验证,不含任何推广信息。',
    images: imgs
  };
  try {
    const r = await adapter.publish(page, item, cfg.behavior, log, path.join(ROOT, 'out'), { draft: false });
    log('✅ 发布结果: ' + JSON.stringify(r));
    log('⚠ 测试内容已真实发布,请到微博后台及时删除!');
  } finally {
    try { await page.close(); } catch (e) {}
    try { await browser.close(); } catch (e) {}
  }
}, { port: 0 }).catch((e) => { console.error('FATAL', e.message); process.exit(1); });
