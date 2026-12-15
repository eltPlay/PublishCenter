// scripts/test-douyin.js —— 抖音图文单篇直发测试(发真实图文!发完请到后台及时删除)
// 用法: node scripts/test-douyin.js [企业名]   (缺省取活跃企业)
// 前置: 9876 已完成抖音授权(profiles/<企业>/douyin 存在登录态)
// ⚠ 勿以 headless 跑抖音(会被识别);本脚本用有头实例最小化启动,弹「安全验证」时到任务栏点开窗口人工完成
const fs = require('fs');
const ports = require('../auth-manager/ports');   // 0915: 端口 = 平台基址 + 企业偏移
const store = require('../auth-manager/store');
const path = require('path');
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const ROOT = path.join(__dirname, '..');
const PLATFORM = 'douyin';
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
  const browser = await driver.connect(ports.portFor(store.loadEnterprises().active, 'douyin'));
  api.adopt(browser, ports.portFor(store.loadEnterprises().active, 'douyin'));
  const page = await browser.contexts()[0].newPage();
  const item = {
    id: 'test_' + PLATFORM + '_' + Date.now(),
    title: '发布管线测试',
    content: '【测试发布】这是一条发布管线测试图文,验证传图、标题描述填写与发布链路,发布后即删除。配图为企业配图库样图,内容仅用于链路验证,不含任何推广信息。',
    images: imgs
  };
  try {
    const r = await adapter.publish(page, item, cfg.behavior, log, path.join(ROOT, 'out'), { draft: false });
    log('✅ 发布结果: ' + JSON.stringify(r));
    log('⚠ 测试内容已真实发布,请到抖音后台及时删除!');
  } finally {
    try { await page.close(); } catch (e) {}
    try { await browser.close(); } catch (e) {}
  }
}, { port: 0 }).catch((e) => { console.error('FATAL', e.message); process.exit(1); });
