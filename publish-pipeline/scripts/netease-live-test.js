// 网易号活窗口测试：连接浏览器实例，侦察编辑器入口并存草稿
// 前置:发布中心已完成网易号授权（⚠ 0916 起不再要求窗口保持——凭证是约 365 天的 P_INFO，
//       关掉实例再拉起来照样是登录态；发布与存草稿都不需要窗口在，见 platforms.js netease 注释）
const path = require('path');
const { withBrowserCleanup } = require('../lib/browser-cleanup');
const ROOT = 'D:/path/to/workspace/publish-pipeline';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

withBrowserCleanup(async (_x, api) => {
  let pw; try { pw = require('playwright'); } catch (e) { pw = require('C:/Users/user/.workbuddy/binaries/node/browseruse/node_modules/playwright'); }
  const b = await pw.chromium.connectOverCDP('http://127.0.0.1:9245');
  api.adopt(b, 9245);
  const ctx = b.contexts()[0];
  const p = await ctx.newPage();

  // 1. 新版后台(subscribe_v4),侦察菜单入口
  await p.goto('https://mp.163.com/subscribe_v4/index.html#/article-publish', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(9000);
  console.log('后台URL:', p.url());
  const links = await p.evaluate(() => {
    const out = [];
    for (const a of document.querySelectorAll('a, [class*=menu] *, [class*=nav] *, li, [class*=sidebar] *')) {
      const t = (a.innerText || '').trim().slice(0, 14);
      const h = a.getAttribute('href') || '';
      if (t && t.length <= 14 && /写|发布|图文|文章|创作/.test(t)) out.push({ t, h });
    }
    return out.filter((x, i, arr) => arr.findIndex((y) => y.t === x.t && y.h === x.h) === i).slice(0, 15);
  }).catch(() => []);
  links.forEach((l) => console.log('LINK:', JSON.stringify(l)));

  // 2. 当前页就是编辑器(#/article-publish) → 检查标题框 → 填写并存草稿
  const st = await p.evaluate(() => ({
    url: location.href.slice(0, 90),
    hasTitle: !!document.querySelector('textarea[placeholder*="标题"]'),
    sample: (document.body.innerText || '').replace(/\n+/g, '|').slice(0, 100)
  })).catch(() => null);
  console.log('编辑器页:', JSON.stringify(st).slice(0, 220));

  // 3. 填写并存草稿
  if (st && st.hasTitle) {
    console.log('✅ 编辑器已打开,开始存草稿…');
    await p.locator('textarea[placeholder*="标题"]').first().fill('网易号链路测试稿（可删除）');
    await sleep(800);
    const ed = p.locator('div[data-contents="true"]').first();
    await ed.click().catch(() => {});
    for (const para of ['这是发布中心网易号 UI 模式的存草稿链路测试稿。', '本篇验证编辑器自动填表与存草稿按钮。看到即代表打通，可直接删除。']) {
      await p.keyboard.insertText(para);
      await p.keyboard.press('Enter');
      await sleep(300);
    }
    await sleep(1500);
    const clicked = await p.evaluate(() => {
      for (const btn of document.querySelectorAll('button, [role="button"], [class*=btn]')) {
        const t = (btn.innerText || '').trim();
        if (/^存草稿$/.test(t) && btn.offsetParent !== null) { btn.click(); return t; }
      }
      return null;
    });
    console.log('存草稿点击:', clicked);
    await sleep(4000);
    const after = await p.evaluate(() => (document.body.innerText || '').replace(/\n+/g, '|').slice(0, 150));
    console.log('存后页面:', after);
  } else {
    console.log('❌ 编辑器页未出现标题输入框');
  }
  await p.close();
  process.exit(0);
}, { port: 0 }).catch((e) => { console.error('FATAL', e.message.slice(0, 120)); process.exit(1); });
