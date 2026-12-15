// 草稿箱发布脚本：打开管线 profile 的小红书草稿箱，把指定草稿载入编辑器并发布
// 用法: node publish-xhs-draft.js [标题关键词]
const path = require('path');
const ports = require('../auth-manager/ports');   // 0915: 端口 = 平台基址 + 企业偏移
const store = require('../auth-manager/store');
const { withBrowserCleanup } = require('../lib/browser-cleanup');
const fs = require('fs');
const ROOT = 'D:/path/to/workspace/publish-pipeline';
const driver = require(path.join(ROOT, 'lib/driver'));
const cfg = require(path.join(ROOT, 'config.json'));
const keyword = process.argv[2] || 'AI搜索获客测试笔记';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

withBrowserCleanup(async (_x, api) => {
  const ent = store.loadEnterprises().active;
  const pcfg = { name: 'xiaohongshu', ...cfg.platforms.xiaohongshu, chromePath: cfg.chromePath, browser: cfg.browser };
  pcfg.profileDir = store.profileDir(ent, 'xiaohongshu');
  driver.ensureChrome(pcfg, { headless: false });   // 可见窗口，扫码用
  let b = null;
  for (let i = 0; i < 3; i++) { try { b = await driver.connect(ports.portFor(store.loadEnterprises().active, 'xiaohongshu')); break; } catch (e) { await sleep(5000); } }
  if (!b) throw new Error('CDP 连接失败(重试3次)');
  api.adopt(b, ports.portFor(store.loadEnterprises().active, 'xiaohongshu'));
  const page = await b.contexts()[0].newPage();

  // 1. 打开图文发布页
  await page.goto('https://creator.xiaohongshu.com/publish/publish?from=menu&target=image', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(4000);
  if (!/creator\.xiaohongshu\.com/.test(page.url())) throw new Error('登录态失效');

  // 2. 打开草稿箱抽屉
  await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('*')).find((e) => /草稿箱/.test((e.innerText || '').trim()) && e.children.length === 0);
    if (el) el.click();
  });
  await sleep(2500);

  // 2b. 点「图文笔记」子 tab(抽屉默认不一定停在这个 tab)
  await page.evaluate(() => {
    const tab = Array.from(document.querySelectorAll('*')).find((e) => {
      const t = (e.innerText || '').trim();
      return /^图文笔记\(\d+\)$/.test(t) && e.children.length === 0;
    });
    if (tab) tab.click();
  });
  await sleep(2000);

  // 3. 找目标草稿卡片:点卡片上的「编辑」按钮载入草稿(点卡片本体不一定会载入)
  const picked = await page.evaluate((kw) => {
    const cards = Array.from(document.querySelectorAll('[class*="draft"]')).filter((e) => {
      if (e.offsetParent === null) return false;
      const r = e.getBoundingClientRect();
      return r.width > 80 && r.height > 50 && r.width < 800 && /编辑/.test(e.innerText || '');
    });
    const texts = cards.map((c) => (c.innerText || '').trim().slice(0, 60)).filter(Boolean);
    const byKw = cards.find((c) => (c.innerText || '').includes(kw));
    const target = byKw || cards[0];
    if (!target) return { ok: false, texts };
    const editBtn = Array.from(target.querySelectorAll('*')).find((e) => (e.innerText || '').trim() === '编辑');
    (editBtn || target).click();
    return { ok: true, clicked: byKw ? 'kw' : 'first', texts: texts.slice(0, 4) };
  }, keyword);
  console.log('草稿选择:', JSON.stringify(picked));
  if (!picked.ok) throw new Error('草稿箱中未找到可见草稿卡片');
  await sleep(5000);

  // 4. 确认编辑器已载入(标题框有值)
  const editorReady = await page.evaluate(() => {
    const inp = document.querySelector('input[maxlength="20"], input[placeholder*="标题"], [contenteditable="true"][placeholder*="标题"]');
    return { ready: !!inp, val: inp ? (inp.value || inp.innerText || '').slice(0, 30) : '' };
  });
  console.log('编辑器载入:', JSON.stringify(editorReady));

  // 5. 触发发布(xhs-publish-btn 方法 + 按钮兜底)
  const action = await page.evaluate(() => {
    const isVisible = (el) => { if (!el || el.offsetParent === null) return false; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    for (const host of Array.from(document.querySelectorAll('xhs-publish-btn')).filter(isVisible)) {
      for (const name of ['_onPublish', 'onPublish', '_onSubmit', '_handlePublish']) {
        if (typeof host[name] === 'function') { try { host[name](); return 'method:' + name; } catch (e) {} }
      }
    }
    for (const btn of document.querySelectorAll('button, [role="button"]')) {
      const t = (btn.innerText || '').trim();
      if ((t === '发布' || t.includes('发布')) && isVisible(btn) && !btn.disabled) { btn.click(); return 'click:' + t; }
    }
    return null;
  });
  console.log('发布触发:', action);

  // 6. 扫码验证等待(最长 120s)
  for (let i = 0; i < 60; i++) {
    const hasQr = await page.evaluate(() => /扫码验证/.test(document.body.innerText || '')).catch(() => false);
    if (!hasQr) break;
    if (i === 0) console.log('出现扫码验证弹窗，请扫码…');
    await sleep(2000);
  }
  // 验证后重点一次
  const re = await page.evaluate(() => {
    for (const host of Array.from(document.querySelectorAll('xhs-publish-btn'))) {
      for (const name of ['_onPublish', 'onPublish']) {
        if (typeof host[name] === 'function') { try { host[name](); return 'method:' + name; } catch (e) {} }
      }
    }
    for (const btn of document.querySelectorAll('button, [role="button"]')) {
      const t = (btn.innerText || '').trim();
      if (t === '发布' && btn.offsetParent !== null && !btn.disabled) { btn.click(); return 'click'; }
    }
    return null;
  });
  if (re) { console.log('验证后重试发布:', re); await sleep(2000); }

  // 7. 确认结果
  await sleep(4000);
  const ok = await page.evaluate(() => {
    const url = location.href;
    if (!url.includes('/publish/publish')) return 'navigated:' + url.slice(0, 70);
    for (const el of document.querySelectorAll('*')) {
      if (el.tagName === 'STYLE' || el.tagName === 'SCRIPT') continue;
      const text = (el.innerText || '').trim();
      if (text.length > 200) continue;
      if (el.children.length === 0 && /发布成功|上传成功/.test(text)) return 'marker:' + text.slice(0, 40);
    }
    return null;
  }).catch(() => null);
  if (ok) console.log('✅ 草稿发布成功:', ok);
  else console.log('❌ 未确认发布成功');
  const shot = path.join(ROOT, 'out', 'xhs_draftpub_' + Date.now() + '.png');
  try { await page.screenshot({ path: shot }); console.log('截图:', shot); } catch (e) {}
  await page.close();
  process.exit(ok ? 0 : 2);
}, { port: 0 }).catch((e) => { console.error('FATAL', e.message.slice(0, 120)); process.exit(1); });
