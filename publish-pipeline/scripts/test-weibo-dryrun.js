// scripts/test-weibo-dryrun.js —— 微博链路自检（不发布任何内容）
// 用途：微博网页版没有草稿箱（0911 定论），需要「零公开内容」地验证登录态 + uid + 图片上传通道时跑这个。
// 做法：调用适配器的 publish(..., { draft:false, dryRun:true })，在提交发布前返回。
// 用法：node scripts/test-weibo-dryrun.js <企业名> [图1 图2 图3]
const fs = require('fs');
const ports = require('../auth-manager/ports');   // 0915: 端口 = 平台基址 + 企业偏移
const store = require('../auth-manager/store');
const path = require('path');
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const ROOT = path.join(__dirname, '..');
const adapter = require(path.join(ROOT, 'platforms', 'weibo.v4.js'));

withBrowserCleanup(async (_x, api) => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const driver = require(path.join(ROOT, 'lib', 'driver'));
  const store = require(path.join(ROOT, 'auth-manager', 'store'));
  const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

  // ⚠ 必须显式指定企业：不传会回落到 enterprises.json 的 active，可能串到别的企业账号（AGENTS.md 0910 定论）
  const ent = process.argv[2];
  if (!ent) { console.error('用法: node scripts/test-weibo-dryrun.js <企业名> [图1 图2 图3]'); process.exit(2); }
  const imgDir = store.enterpriseImageDir(ent);
  const args = process.argv.slice(3);
  const imgs = args.length ? args.map((n) => path.join(imgDir, n)) : store.pickImages(store.listImages(imgDir), 3);
  if (!imgs.length) { console.error('企业配图库为空: ' + imgDir); process.exit(1); }
  log('企业=' + ent + ' | 待传图 ' + imgs.map((p) => path.basename(p)).join(', '));

  const pcfg = { name: 'weibo', ...cfg.platforms.weibo, chromePath: cfg.chromePath, browser: cfg.browser };
  pcfg.profileDir = store.profileDir(ent, 'weibo');
  driver.ensureChrome(pcfg, { headless: false, startMinimized: true });
  const browser = await driver.connect(ports.portFor(store.loadEnterprises().active, 'weibo'));
  api.adopt(browser, ports.portFor(store.loadEnterprises().active, 'weibo'));
  const page = await browser.contexts()[0].newPage();
  const item = {
    id: 'dryrun_weibo_' + Date.now(),
    title: '链路自检（不发布）',
    content: '【链路自检】本条不会提交发布：仅验证登录态与图片上传通道。',
    images: imgs
  };
  try {
    const r = await adapter.publish(page, item, cfg.behavior, log, null, { draft: false, dryRun: true });
    log('✅ dryRun 结果: ' + JSON.stringify(r));
    log('说明：未产生任何微博内容，账号无公开痕迹。');
  } finally {
    try { await page.close(); } catch (e) {}
    try { await browser.close(); } catch (e) {}
  }
}, { port: 0 }).catch((e) => { console.error('FATAL', e.message); process.exit(1); });
