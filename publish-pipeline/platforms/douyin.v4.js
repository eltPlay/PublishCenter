// platforms/douyin.v4.js —— 抖音图文发布适配器 v4(creator 后台 UI 自动化)
// 2026-09-09 接入。入口 creator.douyin.com/creator-micro/content/upload?default-tab=3(直接落图文 Tab)。
// 流程(参考 social-auto-upload DouYinNote,选择器多层 fallback):
//   传图(≤10 张,阈值读规则正本) → 标题(≤20 字) → 描述(≤4000 字,阈值读规则正本) → 点「发布」(精确文本,勿误中「定时发布」)
//   → 成功跳 content/manage?enter_from=publish
// ⚠ 发布时可能弹 uc-ui-verify「安全验证」(短信)→ 检测到即 blocked + 截图,窗口保留人工完成,不自动打码
// ⚠ headless 会被识别(SAU issue #224)——管线 connectOverCDP 真实 chrome-win64 实例天然满足,勿用 headless 发抖音
// 发布前可能弹「自主声明」semi-modal,自动点确认;API 直调(/web/api/media/aweme/create/)作二期备选。
// 调研与来源: 产物库/文档/发布中心-抖音快手微博图文接入调研与实现方案-20260909.md
// 接口契约: publish(page, item, cfg, log, outDir, opts)

const fs = require('fs');
const path = require('path');
const { restoreWindowOnScreen } = require('../lib/helpers');
const { sleep, stripMarkdown, firstVisible } = require('../lib/adapter-kit');   // 同构工具唯一正本（0917 收编）

const PUBLISH_URL = 'https://creator.douyin.com/creator-micro/content/upload?default-tab=3';
const TITLE_SELECTORS = [
  'input[placeholder*="添加作品标题"]',
  'input[placeholder*="作品标题"]',
  'input[placeholder*="标题"]'
];
const DESC_SELECTORS = [
  'div.zone-container[contenteditable="true"]',
  'div[class*=zone-container][contenteditable="true"]',
  'div[contenteditable="true"]'
];
const FILE_SELECTORS = ['input.upload-btn-input', 'div[class^="container"] input[accept]', 'input[type="file"]'];

// 平台硬线正本＝publish-pipeline/rules/platform-rules.json 的 md2batch.limits.douyin
// （2026-12-14 用户定稿：正文 ≤4000 字、图 ≤10 张；旧 1000 字/35 图口径作废）。
// 读不到或字段缺失时回退同一组值——适配器不能因规则文件缺失/旧包未带 rules/ 就拒绝发货；
// 回退值与正本的一致性由 offline 冒烟（scripts/test-douyin-guards.js）与契约测试保障。
const DOUYIN_LIMITS = (() => {
  const fallback = { body_max: 4000, image_max: 10 };
  try {
    const rules = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rules', 'platform-rules.json'), 'utf8'));
    const lim = (((rules || {}).md2batch || {}).limits || {}).douyin || {};
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    return { body_max: num(lim.body_max, fallback.body_max), image_max: num(lim.image_max, fallback.image_max) };
  } catch (_) {
    return fallback;
  }
})();

// 发布前硬线（图数截断 + 标题/正文门）：独立成函数供离线冒烟直接验，
// publish() 必须走这一份，避免测试与发布判定分叉。
function prepareContent(item, log) {
  const imgs = (Array.isArray(item.images) ? item.images : []).filter((p) => p && fs.existsSync(p));
  if (!imgs.length) throw new Error('blocked:抖音图文必须至少 1 张配图(item.images),请检查企业配图库');
  if (imgs.length > DOUYIN_LIMITS.image_max) {
    log('  ⚠ 配图 ' + imgs.length + ' 张超上限 ' + DOUYIN_LIMITS.image_max + '，按上限截断');
    imgs.length = DOUYIN_LIMITS.image_max;
  }
  const title = String(item.title || '').trim().slice(0, 20);
  const body = stripMarkdown(item.content || item.html || '');
  if (!body) throw new Error('blocked:抖音图文正文为空');
  if (body.length > DOUYIN_LIMITS.body_max) {
    throw new Error('blocked:抖音图文正文 ' + body.length + ' 字超 ' + DOUYIN_LIMITS.body_max + ' 上限,请创作侧压缩后再发');
  }
  return { imgs, title, body };
}

// sleep/stripMarkdown/firstVisible —— 0917 起由 lib/adapter-kit 提供（原为本地逐字拷贝）

// 找图片 file input(优先 upload-btn-input,避免命中视频通道 input)
async function pickFileInput(page) {
  const inputs = page.locator('input[type="file"]');
  const n = await inputs.count().catch(() => 0);
  for (let i = 0; i < n; i++) {
    const cls = (await inputs.nth(i).getAttribute('class').catch(() => '')) || '';
    if (/upload-btn-input/.test(cls)) return inputs.nth(i);
    const accept = await inputs.nth(i).getAttribute('accept').catch(() => '');
    if (accept && /image/i.test(accept)) return inputs.nth(i);
  }
  return n ? inputs.first() : null;
}

// 若落在视频 Tab(标题 placeholder=「填写作品标题」),点「发布图文/图文」切到图文 Tab
async function ensureImageTab(page, log) {
  const videoMark = await page.locator('input[placeholder*="填写作品标题"]').count().catch(() => 0);
  if (!videoMark) return;
  const clicked = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    for (const el of document.querySelectorAll('div, span, li, [role="tab"]')) {
      const t = (el.innerText || '').trim();
      if (/^发布图文$|^上传图文$|^图文$/.test(t) && isVisible(el) && el.children.length <= 1) { el.click(); return t; }
    }
    return null;
  });
  if (clicked) { log('  已切到图文 Tab: ' + clicked); await sleep(2500); }
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  if (opts.draft !== false) throw new Error('blocked:抖音图文首版仅支持直发(网页端图文草稿入口未证实),请用 --publish 直发');
  if (opts.cancel) throw new Error('用户取消');
  log('抖音 v4(UI 模式,直发)…');

  const { imgs, title, body } = prepareContent(item, log);

  // 1. 打开发布页(直落图文 Tab)
  await page.goto(PUBLISH_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(4000);
  const curUrl = page.url();
  if (/sso\.douyin\.com|\/login/i.test(curUrl) || !/creator\.douyin\.com/.test(curUrl)) {
    throw new Error('blocked:抖音登录态失效(被重定向到 ' + curUrl.slice(0, 60) + '),请到授权中心重新授权');
  }
  await ensureImageTab(page, log);

  // 2. 传图(懒挂载时先点上传容器触发)
  let fileLoc = await pickFileInput(page);
  if (!fileLoc) {
    await page.locator('[class*=container], [class*=upload]').filter({ visible: true }).first().click().catch(() => {});
    await sleep(1500);
    fileLoc = await pickFileInput(page);
  }
  if (!fileLoc) throw new Error('抖音未找到图片上传入口(选择器可能过时)');
  await fileLoc.setInputFiles(imgs);
  log('  已上传 ' + imgs.length + ' 张图片,等待处理…');

  // 3. 轮询上传完成(「上传中」标记消失;最长 5 分钟)
  let done = false;
  for (let i = 0; i < 100; i++) {
    const uploading = await page.evaluate(() => /上传中|正在上传/.test(document.body.innerText || '')).catch(() => true);
    if (!uploading && i > 2) { done = true; break; }
    await sleep(3000);
  }
  log('  上传' + (done ? '完成' : '等待超时,继续尝试'));

  // 4. 标题 + 描述
  const titleLoc = await firstVisible(page, TITLE_SELECTORS, 15000);
  if (titleLoc) { await titleLoc.fill(title).catch(() => {}); log('  已填标题(' + title.length + ' 字)'); }
  else log('  ⚠ 未找到标题输入框(可能仍在视频 Tab),跳过标题');
  const descLoc = await firstVisible(page, DESC_SELECTORS, 15000);
  if (!descLoc) throw new Error('抖音未找到描述输入框(选择器可能过时)');
  await descLoc.click().catch(() => {});
  await descLoc.type(body).catch(async () => { await descLoc.fill(body); });
  log('  已填描述(' + body.length + ' 字)');
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(1000);

  // 5. 发布(精确文本「发布」;「自主声明」弹窗自动确认)
  const clicked = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    for (const btn of document.querySelectorAll('button, [role="button"]')) {
      const t = (btn.innerText || btn.textContent || '').trim();
      if (t === '发布' && isVisible(btn) && !btn.disabled) { btn.click(); return t; }
    }
    return null;
  });
  if (!clicked) throw new Error('抖音未找到「发布」按钮(选择器可能过时)');
  log('  已点发布');

  // 「自主声明」semi-modal 自动确认
  await sleep(2000);
  const declared = await page.evaluate(() => {
    const isVisible = (el) => {
      if (!el || el.offsetParent === null) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const hasModal = /自主声明|我已知晓/.test(document.body.innerText || '');
    if (!hasModal) return false;
    for (const btn of document.querySelectorAll('button, [role="button"]')) {
      const t = (btn.innerText || '').trim();
      if (/^(确认|确定|同意|我已知晓|知道了|同意并继续)$/.test(t) && isVisible(btn)) { btn.click(); return t; }
    }
    return false;
  }).catch(() => false);
  if (declared) { log('  已确认「自主声明」弹窗: ' + declared); await sleep(1500); }

  // 6. 等结果:成功跳 manage;出现 uc-ui-verify/安全验证 → 拉回屏内等人工完成短信(3分钟)再继续
  //    (0912 改:原"检测即抛错"在 index.js 每篇后关页的机制下人工根本来不及完成,改为原地等人)
  let success = false;
  const resultDeadline = Date.now() + 240000;
  while (Date.now() < resultDeadline) {
    await sleep(2000);
    if (/creator-micro\/content\/manage/.test(page.url())) { success = true; break; }
    const verify = await page.evaluate(() => {
      if (document.querySelector('[class*="uc-ui-verify"], [class*="secVerify"], [class*="captcha_verify"]')) return '验证组件';
      const t = document.body.innerText || '';
      if (/安全验证|短信验证|身份验证/.test(t)) return '验证文案';
      return '';
    }).catch(() => '');
    if (verify) {
      if (outDir) { try { await page.screenshot({ path: path.join(outDir, 'douyin_verify_' + item.id + '_' + Date.now() + '.png') }); } catch (e) {} }
      // 实例平时屏幕外待命（0912 窗口策略），验证墙必须人工操作 → 先把窗口拉回屏内
      await restoreWindowOnScreen(page, log).catch(() => {});
      log('  ⏸ 检测到「安全验证」(' + verify + ')，窗口已拉回屏内，请在窗口中完成短信验证（最长等 3 分钟）…');
      let resolved = false;
      const vDeadline = Date.now() + 180000;
      while (Date.now() < vDeadline) {
        await sleep(3000);
        if (/creator-micro\/content\/manage/.test(page.url())) { success = true; break; }
        const still = await page.evaluate(() => ({
          comp: !!document.querySelector('[class*="uc-ui-verify"], [class*="secVerify"], [class*="captcha_verify"]'),
          txt: /安全验证|短信验证|身份验证/.test(document.body.innerText || '')
        })).catch(() => ({ comp: true, txt: true }));
        if (!still.comp && !still.txt) { resolved = true; log('  ✅ 验证已解除，继续等发布结果…'); break; }
      }
      if (success) break;
      if (!resolved) throw new Error('blocked:抖音「安全验证」等待人工完成超时(3分钟)，请人工完成短信验证后重跑批次');
    }
  }
  if (outDir) { try { await page.screenshot({ path: path.join(outDir, 'douyin_pub_' + item.id + '_' + Date.now() + '.png') }); } catch (e) {} }
  if (!success) throw new Error('抖音发布未能确认: 未跳转管理页(URL: ' + page.url().slice(0, 80) + '),请人工核对是否已发布,避免重复提交');
  log('  ✅ 抖音图文已提交发布');
  return { url: 'https://creator.douyin.com/creator-micro/content/manage?enter_from=publish', articleId: null, mode: 'publish', api: 'v4' };
}

// probe:打开 creator 首页,未登录会被踢到 sso.douyin.com(quickCheck 二段验证用)
async function probe(page, log) {
  await page.goto('https://creator.douyin.com/creator-micro/home', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(3000);
  const url = page.url();
  const body = await page.evaluate(() => (document.body && document.body.innerText || '').slice(0, 1500)).catch(() => '');
  const onSite = /creator\.douyin\.com/.test(url) && !/sso\.douyin\.com|\/login/i.test(url);
  // 0909 晚：未登录不跳转（原地登录面板），必须看正文实检
  const loggedIn = onSite && !/扫码登录|验证码登录|密码登录|登录即代表/.test(body);
  log('抖音 v4 checkAuth: ' + (loggedIn ? '已登录' : '未登录(' + url.slice(0, 50) + ')'));
  return { loggedIn };
}

module.exports = {
  name: 'douyin',
  meta: { label: '抖音图文', icon: '/icons/douyin.png', capabilities: ['image_upload'] },
  publish, probe,
  // 离线冒烟用（同 bilibili _internals / shunqi __test 先例）：发布前硬线与实读阈值
  _internals: { DOUYIN_LIMITS, prepareContent }
};
