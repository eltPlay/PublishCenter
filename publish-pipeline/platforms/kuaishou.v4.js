// platforms/kuaishou.v4.js —— 快手图文发布适配器 v4(创作者服务平台 UI 自动化)
// 2026-09-09 接入。⚠ creator.kuaishou.com 307 → cp.kuaishou.com(2026-09 实测),发布页 tabType=2=图文。
// 流程(参考 social-auto-upload KSNote / zo4xia social-media-publisher kuaishou.js,选择器多层 fallback):
//   清 react-joyride 新手引导遮罩(不清会挡住一切点击) → 点「上传图片」按钮+捕获 filechooser 传图(≤31 张)
//   ⚠ 0910 实测:静态 input[type=file] setInputFiles 会静默无效(页面停在拖拽上传阶段,
//   编辑器/描述框不渲染),必须走按钮+filechooser 真实流程
//   → 等编辑器(#work-description-edit)渲染=传图成功标志(上传是异步的,不等完成就点发布会
//   弹 AntD 确认框死循环,SAU #277/#278)
//   → 描述框填「标题\n正文」(≤500 字,快手图文无独立标题框) → 点「发布」(精确文本,勿误中「定时发布」)
//   → 成功跳 article/manage/video?status=2&from=publish
// 快手无发布验证码公开案例(SAU issue 侧证);cp 接口带 __NS_sig3 签名→API 直调不做,走 UI 路线。
// 首版仅直发(网页端图文草稿入口未证实);Web 端 Cookie(webday7 系列)预计 7 天量级,实测后校准。
// 调研与来源: 产物库/文档/发布中心-抖音快手微博图文接入调研与实现方案-20260909.md
// 接口契约: publish(page, item, cfg, log, outDir, opts)

const fs = require('fs');
const path = require('path');
const { sleep, stripMarkdown, firstVisible } = require('../lib/adapter-kit');   // 同构工具唯一正本（0917 收编）

const PUBLISH_URL = 'https://cp.kuaishou.com/article/publish/video?tabType=2';
const DESC_SELECTORS = [
  '#work-description-edit',
  'div[class*=_description_][contenteditable="true"]',
  'div[contenteditable="true"]'
];
const UPLOAD_BTN_SELECTORS = ['button[class*=_upload-btn]', 'div[class*=_upload-btn]', 'div[class*=upload] button'];

// sleep/stripMarkdown/firstVisible —— 0917 起由 lib/adapter-kit 提供（原为本地逐字拷贝）

// 清 react-joyride 新手引导遮罩:先点跳过类按钮,再隐藏残留遮罩
async function clearJoyride(page) {
  const labels = ['跳过', '跳过引导', '我知道了', '知道了', '下一步', '立即体验', '完成', '关闭'];
  for (let round = 0; round < 5; round++) {
    const clicked = await page.evaluate((lbls) => {
      const isVisible = (el) => {
        if (!el || el.offsetParent === null) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      for (const el of document.querySelectorAll('button, [role="button"], a, div, span')) {
        const t = (el.innerText || '').trim();
        if (t && lbls.includes(t) && isVisible(el) && el.children.length <= 1) { el.click(); return t; }
      }
      document.querySelectorAll('[class*="joyride"], [class*="guide"], [class*="tour"]').forEach((el) => { el.style.display = 'none'; });
      return null;
    }, labels);
    if (!clicked) break;
    await sleep(800);
  }
}

// AntD 确认框兜底(上传未完就点发布会弹,点掉防死循环)
async function dismissAntdConfirm(page, log) {
  const hit = await page.evaluate(() => {
    const okBtn = document.querySelector('.ant-modal-confirm .ant-btn-primary, .ant-modal-confirm-btns button');
    if (okBtn) { okBtn.click(); return true; }
    return false;
  }).catch(() => false);
  if (hit) { log('  已关闭 AntD 确认弹窗'); await sleep(1000); }
}

// 找图片 file input(旧方案遗留;0910 起传图改走「上传图片」按钮+filechooser,此函数保留备用)
async function pickFileInput(page) {
  const inputs = page.locator('input[type="file"]');
  const n = await inputs.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const accept = await inputs.nth(i).getAttribute('accept').catch(() => '');
    if (accept && /image/i.test(accept)) return inputs.nth(i);
  }
  return n ? inputs.first() : null;
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  if (opts.draft !== false) throw new Error('blocked:快手图文首版仅支持直发(网页端图文草稿入口未证实),请用 --publish 直发');
  if (opts.cancel) throw new Error('用户取消');
  log('快手 v4(UI 模式,直发)…');

  const imgs = (Array.isArray(item.images) ? item.images : []).filter((p) => p && fs.existsSync(p));
  if (!imgs.length) throw new Error('blocked:快手图文必须至少 1 张配图(item.images),请检查企业配图库');
  if (imgs.length > 31) imgs.length = 31;
  const title = String(item.title || '').trim();
  const body = stripMarkdown(item.content || item.html || '');
  if (!body) throw new Error('blocked:快手图文正文为空');
  // 描述=标题+换行+正文,平台硬限 500 字
  const desc = (title ? title + '\n' : '') + body;
  if (desc.length > 500) throw new Error('blocked:快手图文标题+正文 ' + desc.length + ' 字超 500 上限,请创作侧出短版后再发');

  // 1. 打开发布页(图文 tab)
  await page.goto(PUBLISH_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(4000);
  const curUrl = page.url();
  if (!/cp\.kuaishou\.com/.test(curUrl) || /passport|\/login/i.test(curUrl)) {
    throw new Error('blocked:快手登录态失效(被重定向到 ' + curUrl.slice(0, 60) + '),请到授权中心重新授权');
  }

  // 2. 清新手引导遮罩
  await clearJoyride(page);
  await sleep(1000);

  // 3. 传图：点击「上传图片」按钮 + 捕获 filechooser（0910 实测定论：静态 input 静默无效，
  //    页面停在拖拽上传阶段、编辑器/描述框根本不渲染——后续「找不到描述输入框」实为传图没成功）
  const chooserPromise = page.waitForEvent('filechooser', { timeout: 15000 });
  const upBtn = page.getByRole('button', { name: '上传图片' });
  if (await upBtn.count().catch(() => 0)) {
    await upBtn.click().catch(() => {});
  } else {
    await page.locator('text=拖拽图片到此或点击上传').first().click().catch(() => {});
  }
  const chooser = await chooserPromise;
  await chooser.setFiles(imgs);
  log('  已通过文件选择框传入 ' + imgs.length + ' 张图片');

  // 4. 等编辑器(#work-description-edit)渲染=传图成功标志,再等后台上传收尾(最长 5 分钟)
  let done = false;
  for (let i = 0; i < 100; i++) {
    const st = await page.evaluate(() => {
      const ed = document.querySelector('#work-description-edit');
      const r = ed && ed.getBoundingClientRect();
      return { editor: !!(ed && r && r.width > 0), uploading: /上传中|正在上传|等待上传/.test(document.body.innerText || '') };
    }).catch(() => ({}));
    if (st.editor && !st.uploading && i > 2) { done = true; break; }
    await sleep(3000);
  }
  log('  上传' + (done ? '完成,编辑器已出现' : '等待超时,继续尝试'));
  await dismissAntdConfirm(page, log);

  // 5. 填描述(标题\n正文)
  const descLoc = await firstVisible(page, DESC_SELECTORS, 15000);
  if (!descLoc) throw new Error('快手未找到描述输入框(选择器可能过时)');
  await descLoc.click().catch(() => {});
  await descLoc.type(desc).catch(async () => { await descLoc.fill(desc); });
  log('  已填描述(' + desc.length + ' 字)');
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(1000);

  // 6. 发布(精确文本「发布」,避免误中「定时发布」)
  const clicked = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    for (const btn of document.querySelectorAll('button, [role="button"], div[class*=_button]')) {
      const t = (btn.innerText || btn.textContent || '').trim();
      if (t === '发布' && isVisible(btn) && !btn.disabled) { btn.click(); return t; }
    }
    return null;
  });
  if (!clicked) throw new Error('快手未找到「发布」按钮(选择器可能过时)');
  log('  已点发布');

  // 7. 等结果:跳管理页(成功后 URL=/article/manage/video?status=2&from=publish——含 from=publish,
  // 故只认 /article/manage/ 路径,不能用 /publish/ 反向排除,0910 实测) 或 出现成功 toast(最长 60s)
  let success = false;
  for (let i = 0; i < 30; i++) {
    await sleep(2000);
    if (/article\/manage/.test(page.url())) { success = true; break; }
    const toast = await page.evaluate(() => {
      const els = document.querySelectorAll('[class*=message], [class*=toast], [class*=notice]');
      for (const el of els) { const t = (el.innerText || '').trim(); if (/发布成功/.test(t)) return t; }
      return '';
    }).catch(() => '');
    if (toast) { success = true; break; }
  }
  if (outDir) { try { await page.screenshot({ path: path.join(outDir, 'kuaishou_pub_' + item.id + '_' + Date.now() + '.png') }); } catch (e) {} }
  if (!success) throw new Error('快手发布未能确认: 未跳转管理页且无成功 toast(URL: ' + page.url().slice(0, 80) + '),请人工核对是否已发布,避免重复提交');
  log('  ✅ 快手图文已提交发布');
  return { url: 'https://cp.kuaishou.com/article/manage/video?status=2&from=publish', articleId: null, mode: 'publish', api: 'v4' };
}

// probe:打开发布管理页,未登录会被 302 到 passport(quickCheck 二段验证用)
async function probe(page, log) {
  await page.goto('https://cp.kuaishou.com/article/manage/video', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(3000);
  const url = page.url();
  const body = await page.evaluate(() => (document.body && document.body.innerText || '').slice(0, 1500)).catch(() => '');
  const onSite = /cp\.kuaishou\.com/.test(url) && !/passport|\/login/i.test(url);
  // 0909 晚：未登录不跳转（原地营销页含「立即登录」），必须看正文实检，不能只看 URL
  const loggedIn = onSite && !/立即登录|扫码登录|登录快手|密码登录/.test(body);
  log('快手 v4 checkAuth: ' + (loggedIn ? '已登录' : '未登录(' + url.slice(0, 50) + ')'));
  return { loggedIn };
}

module.exports = {
  name: 'kuaishou',
  meta: { label: '快手图文', icon: '/icons/kuaishou.png', capabilities: ['image_upload'] },
  publish, probe
};
