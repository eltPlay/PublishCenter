// platforms/channels.v4.js —— 微信视频号图文发布适配器 v4(视频号助手 UI 自动化)
// 2026-09-12 接入。入口 https://channels.weixin.qq.com/platform/post/finderNewLifeCreate
// (「finderNewLifeCreate」是微信自己的图文创作页路由名,直达免切换;未登录会被踢到 login.html)。
// 页面结构(0912 真机 dump 校准,dump 在 临时文件/channels_dom_*):
//   - 表单整体在 wujie 子应用 iframe 里(src=empty.html,frame 按「内容/结构」认,URL 正则认不到);
//   - 上传框 = antd Upload,真身 <input type="file" accept="image/*" multiple style="display:none">
//     (永远隐藏,勿用可见过滤,直接 setInputFiles 即触发);上传框文案「最多18张图片,单张不超过20MB」;
//   - 标题 = input placeholder「填写标题, 22个字符内」(上限 22 字,官方页口径);
//   - 描述 = textarea placeholder「添加描述, 1000个字符内」;按钮 = 「保存草稿」「手机预览」「发表」;
//   - 位置默认自动定位(东莞账号默认东莞市)、定时发表默认「不定时」;弹窗按钮体系 weui-desktop-btn。
// ⚠ /platform 页 DOM 永久残留隐藏 img[src*="qrcode"],登录判定必须只认「可见」二维码。
// ⚠ 描述含 '#' 会触发话题联想下拉吞键盘输入,适配器自动剥离并计数。
// ⚠ 首次发布可能弹「实名验证」/安全验证 → 拉窗口回屏内等人工(最长 3 分钟),不自动打码。
// ⚠ 无头会被识别——config.json 平台字段 headless:false,管线走 CDP 真实 chrome-win64 实例。
// 官方格式要求: https://findeross.weixin.qq.com/cgi-bin/mmfindernodelivecrmwebbroker-bin/helper-center/pages/Yhdpjlq2RIkcmnQu
// 接口契约: publish(page, item, cfg, log, outDir, opts)

const fs = require('fs');
const path = require('path');
const { restoreWindowOnScreen } = require('../lib/helpers');
const { sleep, stripMarkdown, firstVisible: firstVisibleInFrame } = require('../lib/adapter-kit');   // 同构工具唯一正本（0917 收编）
const winWindow = require('../lib/win-window');

// OS 层窗口归位(0916 新增):CDP 的 visibilityState=visible / getWindowBounds 都只反映 CDP 的记账值,
// 窗口在 OS 层被最小化时它们照样「看起来正常」,而图文创作页的 wujie 子应用在窗口最小化时**根本不渲染**
// (实测:index.js 工作时段把实例 park 到屏外后,创作页连开三次、等满 120s 都是空壳;手工把窗口拉回屏内
// 后同页 35-45s 出表单)。故这里用 Win32 把该实例的窗口 SW_RESTORE 回屏内——判据落在 OS 层,
// 与 0915 定论一致(src/scripts/open-platform.js 用同一函数)。
function osNormalizeWindows(item, log) {
  try {
    const ports = require('../auth-manager/ports');
    const port = ports.portFor((item && item.enterprise) || '示例企业A', 'channels');
    winWindow.normalizeInstanceWindows(port, (m) => log('  ' + m));
  } catch (e) {
    log('  ⚠ OS 层窗口归位跳过: ' + String(e.message).slice(0, 80));
  }
}

const HOME_URL = 'https://channels.weixin.qq.com/platform';
const PUBLISH_URL = 'https://channels.weixin.qq.com/platform/post/finderNewLifeCreate';
const MANAGE_URL = 'https://channels.weixin.qq.com/platform/post/finderNewLifePostList';   // 图文管理列表(内容管理→图文)
const TITLE_MAX = 22;   // 官方页面口径「填写标题, 22个字符内」(finderNewLife 写 ≤16 已过时)

// 表单帧:wujie 子应用 iframe 的 src 是 empty.html,URL 正则认不出,必须按内容认。
// 顺序:URL 正则 → 含表单特征的帧 → 带图片 file input 的帧 → 主页面
const FRAME_URL_RE = /finderNewLifeCreate|micro\/content\/post\/create|platform\/post\/create/;
const FRAME_TEXT_RE = /图文标题|图文描述|发布图片动态|添加到合集|定时发表/;
// 描述框真身(0912 dump 实证): <div contenteditable="" data-placeholder="添加描述, 1000个字符内"
// class="input-editor"> —— 属性是 data-placeholder、contenteditable 是空值,常规 [placeholder]/
// [contenteditable="true"] 选择器都会漏,首选 .post-desc-box .input-editor
const DESC_SELECTORS = [
  '.post-desc-box .input-editor',
  '[data-placeholder*="添加描述"]',
  '.post-desc-box [contenteditable]',
  '.input-editor',
  '[placeholder*="添加描述"]'
];
async function pickFormFrame(page) {
  for (const fr of page.frames()) {
    if (FRAME_URL_RE.test(fr.url())) return fr;
  }
  for (const fr of page.frames()) {
    try {
      const ok = await fr.evaluate(() => {
        const t = document.body && document.body.innerText || '';
        if (FRAME_TEXT_RE.test(t)) return true;
        return !!document.querySelector('input[type="file"][accept*="image"], .ant-upload, .weui-desktop-form__input');
      });
      if (ok) return fr;
    } catch (e) { /* 销毁中的帧忽略 */ }
  }
  return page.mainFrame();
}

// 图片上传入口:antd 的 file input 恒为 display:none,按「attached」找而非 visible。
// 全帧扫描,优先 accept 含 image 的;返回 { frame, loc }
async function findImageInput(page) {
  for (const fr of page.frames()) {
    const loc = fr.locator('input[type="file"][accept*="image"]').first();
    if (await loc.count().catch(() => 0)) return { frame: fr, loc };
  }
  for (const fr of page.frames()) {
    const loc = fr.locator('input[type="file"]').first();
    if (await loc.count().catch(() => 0)) return { frame: fr, loc };
  }
  return null;
}

// 等上传入口出现:图文创作页的 wujie 子应用是冷启动渲染,新起实例实测 ~40s 才挂出表单
// (5s 时帧里只有 noscript 外壳)——一次就判失败会稳定误报「未找到图片上传入口」。
// 热缓存时首轮即命中,故不引入额外耗时。中途点一次可见上传区兜底(有的版本要交互后才挂 input)。
async function waitForImageInput(page, log, timeoutMs = 120000) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let zoneTried = false, announced = false;
  while (Date.now() < deadline) {
    const hit = await findImageInput(page);
    if (hit) {
      const waited = Math.round((Date.now() - started) / 1000);
      if (waited > 8) log('  创作页子应用渲染完成(等待 ' + waited + 's)');
      return hit;
    }
    if (!announced) { log('  等图文创作页渲染(子应用冷启动可能需 30-60s)…'); announced = true; }
    if (!zoneTried) {
      const fr0 = await pickFormFrame(page);
      const zone = fr0.locator('.ant-upload-btn, .ant-upload-drag').filter({ visible: true }).first();
      if (await zone.count().catch(() => 0)) { await zone.click().catch(() => {}); zoneTried = true; await sleep(1500); continue; }
    }
    await sleep(2000);
  }
  return null;
}

// 登录态检查:未登录访问 /platform 会被踢到 login.html。
// ⚠ 只认「可见」二维码:/platform 页 DOM 永久残留一个隐藏 img[src*="qrcode"](0912 实测),
//   按存在判定会把已登录误判成未登录
async function assertLoggedIn(page) {
  const url = page.url();
  if (/\/login|qrconnect/i.test(url)) {
    throw new Error('blocked:视频号登录态失效(被重定向到 ' + url.slice(0, 70) + '),请到授权中心重新授权');
  }
  const qr = await visibleQr(page);
  if (qr) throw new Error('blocked:视频号登录态失效(页面出现可见扫码二维码),请到授权中心重新授权');
}

async function visibleQr(page) {
  return page.evaluate(() => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && el.offsetParent !== null;
    };
    for (const el of document.querySelectorAll('iframe[src*="qrconnect"], img[src*="qrcode"]')) {
      if (vis(el)) return true;
    }
    return false;
  }).catch(() => false);
}

// 帧内多选择器找第一个可见元素(超时返回 null)——0917 起由 adapter-kit 的 firstVisible 提供(顶部已 require 为 firstVisibleInFrame)

// 「实名验证」二维码/安全验证墙 → 拉窗口回屏内,等人工完成(最长 3 分钟)
async function waitOutHumanWall(page, log, kind) {
  await restoreWindowOnScreen(page, log).catch(() => {});
  log('  ⏸ 检测到「' + kind + '」，窗口已拉回屏内，请在窗口中完成人工操作（最长等 3 分钟）…');
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await sleep(3000);
    const still = await page.evaluate(() => /实名验证|安全验证|验证码/.test(document.body.innerText || '')).catch(() => true);
    if (!still) { log('  ✅ 人工操作已完成，继续'); return true; }
  }
  return false;
}

// 提交前等页面真的可见:窗口还在屏外/最小化时(visibilityState=hidden)Vue 收不到这次点击,
// 表现是「已点发表」却永不跳转、零提示(0916 实测:同一份稿窗口可见时 5s 跳列表,
// 被 index.js park 到屏外时静默失败;restoreWindowOnScreen 之后可见态并非立刻生效)。
async function waitPageVisible(page, log, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await page.evaluate(() => document.visibilityState).catch(() => 'unknown');
    if (v === 'visible') return true;
    await sleep(500);
  }
  log('  ⚠ 页面仍非可见态(visibilityState≠visible),提交可能被静默吞掉');
  return false;
}

// 点提交按钮:首选 playwright 原生点击(getByRole,自动滚动+真点击),失败走 JS 兜底。
// ⚠ 按钮栏是 position:fixed 底栏(0912 实测):offsetParent 对 fixed 元素恒为 null,
//   自写 isVisible 会把真实按钮误判成不可见——JS 兜底的可见性只看 boundingRect 尺寸 + visibility。
// 返回点到的按钮文本(成功)或 null(没找到按钮)。
async function clickSubmit(fr, btnText, log) {
  try {
    const btn = fr.getByRole('button', { name: btnText, exact: true }).first();
    if (await btn.count().catch(() => 0)) {
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ timeout: 8000 });
      return btnText;
    }
  } catch (e) {
    if (log) log('  getByRole 点击失败(' + e.message.slice(0, 50) + '),走 JS 兜底');
  }
  return await fr.evaluate((want) => {
    const vis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none';
    };
    for (const btn of document.querySelectorAll('button, [role="button"]')) {
      const t = (btn.innerText || btn.textContent || '').trim();
      if (t === want && vis(btn) && !btn.disabled && !/disabled/i.test(btn.className)) {
        btn.scrollIntoView({ block: 'center' });
        btn.click(); return t;
      }
    }
    return null;
  }, btnText).catch(() => null);
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  if (opts.cancel) throw new Error('用户取消');
  const draftMode = opts.draft !== false;
  log('视频号 v4(UI 模式,' + (draftMode ? '存草稿' : '直发') + ')…');

  const imgs = (Array.isArray(item.images) ? item.images : []).filter((p) => p && fs.existsSync(p));
  if (!imgs.length) throw new Error('blocked:视频号图文必须至少 1 张配图(item.images),请检查企业配图库');
  if (imgs.length > 18) imgs.length = 18;   // 助手页面口径:最多 18 张、单张 ≤20MB
  const title = String(item.title || '').trim().slice(0, TITLE_MAX);
  if (!title) throw new Error('blocked:视频号图文标题为空');
  let body = stripMarkdown(item.content || item.html || '');
  if (!body) throw new Error('blocked:视频号图文描述为空');
  // '#' 会触发话题联想下拉吞键盘输入——一律剥离(话题词并入正文自然表述)
  const hashCount = (body.match(/#/g) || []).length;
  if (hashCount) { body = body.replace(/#/g, ''); log('  已剥离描述中 ' + hashCount + ' 个 # 字符(会触发话题下拉吞输入)'); }
  if (body.length > 1000) throw new Error('blocked:视频号图文描述 ' + body.length + ' 字超 1000 上限,请创作侧出短版后再发');

  // 0. 打开页面前先让窗口可见、且把本页提到前台。为什么两步都要:
  //    ①图文创作页的 wujie 子应用**在页面隐藏时不会渲染**——index.js park 到屏外后,
  //      创作页等 120s 也只有空壳(0916 实测两次连续失败即此因);窗口可见时同页 20-40s 出表单。
  //    ②index.js 是 ctx.newPage() 开的新标签(Playwright 默认后台开),不 bringToFront 时
  //      本页是后台标签,子应用渲染不全、点「发表」也会被静默吞掉(日志只有「已点发表」)。
  await restoreWindowOnScreen(page, log).catch(() => {});
  await page.bringToFront().catch(() => {});
  osNormalizeWindows(item, log);
  await waitPageVisible(page, log);

  // 1. 打开图文创作页(直达路由,免切换模式)
  await page.goto(PUBLISH_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(5000);
  await assertLoggedIn(page);

  // 2. 传图:antd 隐藏 input 直接 setInputFiles(点击 zone 的旧路径留作兜底)。
  // ⚠ 子应用加载偶发失败:同一份稿/同一实例,一次 15s 出表单、一次等 120s 只有空壳
  //   (0916 实测三轮),故这里「重开页面重试」而不是一次判死——重试是安全的,
  //   此时表单还没填、不可能产生重复提交。
  let hit = null;
  for (let attempt = 1; attempt <= 3 && !hit; attempt++) {
    if (attempt > 1) {
      log('  创作页未渲染,重新打开一次(第 ' + attempt + '/3 次)…');
      await restoreWindowOnScreen(page, log).catch(() => {});
      await page.bringToFront().catch(() => {});
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    }
    hit = await waitForImageInput(page, log, attempt === 1 ? 120000 : 90000);
  }
  if (!hit) {
    await dumpDom(page, outDir, item.id, 'nofileinput');
    throw new Error('视频号未找到图片上传入口(等待 120s 仍无,选择器可能过时),已 dump DOM 到 out/');
  }
  await hit.loc.setInputFiles(imgs);
  log('  已提交 ' + imgs.length + ' 张图片,等待处理…');
  // 0916:传图后给缩略图处理留出稳定窗口(手工取证跑的同一套点击在 6s 后成功、
  //      在「表单就绪即点」的时序下连续三次失败),故此处先固定等 6s 再走就绪轮询。
  await sleep(6000);

  // 3. 等表单可用且无「上传中」(最长 3 分钟)。
  // ⚠ wujie 子应用会把 DOM 渲染进主文档 shadow DOM,原生 querySelector 穿不透,
  //   必须用 playwright locator(自动穿透)找表单元素——0912 实测原生检测恒 false 白等 3 分钟
  let fr = page.mainFrame();
  let ready = false;
  for (let i = 0; i < 90 && !ready; i++) {
    for (const cand of page.frames()) {
      try {
        const titleOk = await cand.locator('[placeholder*="填写标题"]').count();
        const descOk = await cand.locator('.post-desc-box .input-editor, [data-placeholder*="添加描述"]').count();
        if (!titleOk || !descOk) continue;
        const uploading = await cand.evaluate(() =>
          !!document.querySelector('.ant-upload-list-item-uploading, [class*="uploading"]')
          || /上传中|正在上传/.test(document.body && document.body.innerText || '')
        ).catch(() => true);
        if (uploading && i < 88) { fr = cand; break; }   // 表单在但还在传图,继续等
        fr = cand; ready = true; break;
      } catch (e) { /* 帧销毁中 */ }
    }
    if (!ready) await sleep(2000);
  }
  log('  表单' + (ready ? '就绪' : '等待超时,继续尝试填表'));

  // 4. 标题(22 字内) + 描述(contenteditable div)
  const titleLoc = fr.locator('[placeholder*="填写标题"]').filter({ visible: true }).first();
  if (await titleLoc.count().catch(() => 0)) {
    await titleLoc.fill(title).catch(() => {});
    log('  已填标题(' + title.length + ' 字)');
  } else {
    await dumpDom(page, outDir, item.id, 'notitle');
    throw new Error('视频号未找到标题输入框(选择器可能过时),已 dump DOM 到 out/');
  }
  const descLoc = await firstVisibleInFrame(fr, DESC_SELECTORS, 15000);
  if (descLoc) {
    await descLoc.click().catch(() => {});
    await descLoc.fill(body).catch(async () => { await descLoc.type(body); });
    await page.keyboard.press('Escape').catch(() => {});
    log('  已填描述(' + body.length + ' 字)');
  } else {
    await dumpDom(page, outDir, item.id, 'nodesc');
    throw new Error('视频号未找到描述输入框(选择器可能过时),已 dump DOM 到 out/');
  }
  // 0916:填完到提交之间留出 Vue 模型同步窗口(手工取证跑的时序为 1.5s+,原来只留 0.8s)
  await sleep(2500);

  // 5. 提交(精确「发表」/「保存草稿」)。
  // ⚠ 0912 实测：index.js 工作时段会把实例窗口 park 到屏外+最小化(页面 visibilityState=hidden),
  //   此时点「发表」会被静默吞掉(点击派发了但 Vue 处理链不走下去,等两分钟也不跳转)——
  //   窗口可见时同流程 6 秒即跳列表。提交前必须把窗口拉回屏内(工作时段仅短暂可见几秒)。
  await restoreWindowOnScreen(page, log).catch(() => {});
  await waitPageVisible(page, log);
  // ⚠ 按钮栏是 position:fixed 底栏(0912 实测):offsetParent 对 fixed 元素恒为 null,
  //   自写 isVisible 会把真实按钮误判成不可见——首选 playwright 原生定位(自动滚动+真点击),
  //   JS 兜底的可见性只看 boundingRect 尺寸 + visibility,不看 offsetParent
  const btnText = draftMode ? '保存草稿' : '发表';
  // 平台异常响应留痕(始终开,零副作用):**微信风控拦截时会回非标准码 572 + 空 body**,
  // 表现是「页面卡顿 / 子应用不渲染 / 点提交没反应」——不把它抓下来就分不清「点击丢了」
  // 还是「平台拦了」,会白改一圈选择器(0916 实测踩过)。同时记录 post_create 是否真的发出过,
  // 供下面的「只在没提交过时重试一次」判断用。
  const badResponses = [];
  let submitSeen = false;
  page.on('response', (r) => {
    if (r.status() >= 400) badResponses.push(r.status() + ' ' + r.url().replace('https://channels.weixin.qq.com', '').split('?')[0].slice(0, 60));
  });
  page.on('request', (r) => { if (/post_create/.test(r.url())) submitSeen = true; });
  // 提交点不动时的取证开关(排查用,平时关)。两种打开方式:
  //   ①环境变量 CHANNELS_DIAG=1  ②新建开关文件 临时文件\channels_diag_on
  // 为什么加②:本机 cmd 里 `set VAR=1 && node …` 传不进去(0916 实测两次都没生效),文件开关更省事。
  const diag = process.env.CHANNELS_DIAG === '1'
    || fs.existsSync(path.join(__dirname, '..', '..', '临时文件', 'channels_diag_on'));
  if (diag) {
    page.on('request', (r) => { if (/\/post\//.test(r.url())) log('  [diag] 请求 ' + r.method() + ' ' + r.url().slice(-70)); });
    page.on('response', async (r) => {
      if (/post_create|post_list/.test(r.url())) {
        let b = ''; try { b = (await r.text()).slice(0, 300); } catch (e) { b = '(读不到)'; }
        log('  [diag] 响应 ' + r.status() + ' ' + r.url().slice(-50) + ' ' + b);
      }
    });
    page.on('pageerror', (e) => log('  [diag] 页面异常: ' + String(e.message).slice(0, 160)));
    page.on('requestfailed', (r) => log('  [diag] 请求失败: ' + r.url().slice(-60) + ' :: ' + (r.failure() && r.failure().errorText)));
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) log('  [diag] 主帧导航 → ' + f.url().slice(-60)); });
    page.on('console', (m) => { if (m.type() === 'error') log('  [diag] console 错误: ' + m.text().slice(0, 160)); });
    // 渲染进程健康状况:软件渲染(--disable-gpu)+大盘应用时,evaluate 往返会明显变慢,
    // 这是判定「页面卡到点不动」与「窗口/选择器问题」的分水岭(0916 用户反馈浏览器卡顿后补)。
    (async () => {
      for (let i = 0; i < 3; i++) {
        const t0 = Date.now();
        const v = await page.evaluate(() => Date.now()).catch(() => null);
        log('  [diag] JS 往返 ' + (v === null ? '失败' : (Date.now() - t0) + 'ms'));
        await sleep(400);
      }
      const perf = await page.evaluate(() => {
        const rs = performance.getEntriesByType('resource');
        const slow = rs.map((r) => ({ n: r.name.split('/').pop().slice(0, 40), d: Math.round(r.duration) })).sort((a, b) => b.d - a.d).slice(0, 3);
        return { n: rs.length, slow };
      }).catch(() => null);
      if (perf) log('  [diag] 已加载资源 ' + perf.n + ' 个，最慢三条: ' + JSON.stringify(perf.slow));
    })();
    // 窗口可见性:每 5s 采一次,判定「点击被吞」是否与页面隐藏/最小化同步
    const timer = setInterval(async () => {
      const v = await page.evaluate(() => document.visibilityState).catch(() => '?');
      const urls = page.frames().map((f) => f.url().split('/').pop()).join(',');
      log('  [diag] 心跳 visibility=' + v + ' 帧=' + urls.slice(0, 80));
    }, 5000);
    timer.unref && timer.unref();
  }
  let clicked = await clickSubmit(fr, btnText, log);
  if (!clicked) {
    await dumpDom(page, outDir, item.id, 'nobtn_' + btnText);
    throw new Error('视频号未找到「' + btnText + '」按钮(可能表单校验未过/选择器过时),已 dump DOM 到 out/');
  }
  log('  已点「' + clicked + '」');

  // 6. 等结果(最长 2 分钟)。
  // ⚠ 0912 实测两定论:
  //   ① 点「发表」后约 4-6s 才跳转图文管理列表(finderNewLifeCreate → finderNewLifePostList),
  //     过早关页会掐死在途提交;
  //   ② 图文页路由是 post/finderNewLifeCreate、列表是 post/finderNewLifePostList——
  //     「离开编辑页」判据若写 /post\/create/ 两边都不命中,首轮就把编辑页误判成已跳转,
  //     假成功真失败(曾两连踩)。判据必须含 finderNewLifeCreate。
  //   直发成功 = URL 离开编辑页(主判据,实测 4-6s);
  //   存草稿成功 = toast「已保存」/「保存成功」(已实测落草稿箱)。
  const ON_EDITOR_RE = /finderNewLifeCreate|post\/create/i;
  let success = false;
  let tick = 0;
  let retried = false;
  const clickAt = Date.now();
  const resultDeadline = Date.now() + 150000;
  while (Date.now() < resultDeadline) {
    await sleep(2000);
    tick++;
    const url = page.url();
    // 1029 C8：被踢到登录/风控/错误页也满足「离开编辑页」，旧判据会记成功。
    if (!ON_EDITOR_RE.test(url) && /login|passport|verify|captcha|error|404/i.test(url)) {
      throw new Error('提交后被踢到登录/验证/错误页，判失败: ' + url.slice(0, 160));
    }
    if (!ON_EDITOR_RE.test(url)) { success = true; break; }   // 主页面跳走=提交完成
    const cur = await pickFormFrame(page);
    // 提交后迟迟不跳时把编辑页文本打出来——平台校验失败(如描述未同步)会在这里露出来,
    // 否则日志只有一句「未能确认」,现场全丢(0916 排查时就吃过这个亏)。
    if (tick === 5 || (diag && tick % 10 === 0)) {
      const t = await cur.evaluate(() => (document.body && document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 200)).catch(() => '');
      log('  [等待中 ' + tick * 2 + 's] 编辑页文本: ' + (t || '(空)'));
    }
    // 首次点击可能整下落空(0916 实测:第一次点击应用毫无反应,30 秒后同按钮重试才被受理),
    // 所以这里补一次重试——**但只在「确定没提交过」时做**:submitSeen 为真说明 post_create 已在途,
    // 再点就是把同一篇提交两遍。25 秒是实测「首次点击无反应」的判定窗。
    if (!retried && !submitSeen && Date.now() - clickAt > 25000) {
      retried = true;
      const bad = [...new Set(badResponses)].slice(0, 3).join(' / ');
      log('  提交后 ' + Math.round((Date.now() - clickAt) / 1000) + 's 未见任何提交请求,再点一次「' + btnText + '」' + (bad ? '（期间异常响应: ' + bad + '）' : '') + '…' +
        (draftMode ? '〔⚠ 草稿模式下若上一次其实已存稿，这里会多出一条草稿——收尾请核对草稿箱〕' : ''));
      await restoreWindowOnScreen(page, log).catch(() => {});
      const again = await clickSubmit(fr, btnText, log).catch(() => null);
      log(again ? '  已再次点击「' + again + '」' : '  ⚠ 重试时已找不到「' + btnText + '」按钮（子应用可能已被卸载）');
    }
    // 诊断专用:每 20s 打一次可见性心跳（判定是否与页面隐藏同步）
    if (diag && tick === 15) {
      const b = [...new Set(badResponses)];
      log('  [diag] 30s 时异常响应累计 ' + badResponses.length + ' 条: ' + (b.slice(0, 4).join(' | ') || '无'));
    }
    const st = await cur.evaluate((dm) => {
      const t = document.body && document.body.innerText || '';
      return {
        wall: /实名验证/.test(t) ? '实名验证' : (/安全验证|短信验证|身份验证/.test(t) ? '安全验证' : ''),
        ok: dm
          ? /已保存|保存成功|草稿保存成功/.test(t.replace(/保存草稿|定时发表/g, ''))
          : /发表成功|发布成功|已发表|提交成功|审核中/.test(t)
      };
    }, draftMode).catch(() => null);
    if (!st) continue;
    if (st.wall) {
      if (outDir) { try { await page.screenshot({ path: path.join(outDir, 'channels_wall_' + item.id + '_' + Date.now() + '.png') }); } catch (e) {} }
      const cleared = await waitOutHumanWall(page, log, st.wall);
      if (!cleared) throw new Error('blocked:视频号「' + st.wall + '」等待人工完成超时(3分钟),请人工处理后重跑批次');
      continue;
    }
    if (st.ok) { success = true; break; }
  }
  if (outDir) { try { await page.screenshot({ path: path.join(outDir, 'channels_pub_' + item.id + '_' + Date.now() + '.png') }); } catch (e) {} }
  if (!success) {
    // 把平台异常响应写进错误里:572 这类非标准码=微信风控拦截(空 body),遇到它应当**停手冷却**,
    // 而不是改选择器、更不是反复重试——反复重试只会让拦截持续更久(0916 实测)。
    const b = [...new Set(badResponses)];
    const hit572 = b.some((x) => /^5\d\d /.test(x) && !/^5(00|01|02|03|04) /.test(x));
    const tips = b.length
      ? '；期间捕获平台异常响应 ' + badResponses.length + ' 条（' + b.slice(0, 3).join(' / ') + '）' +
        (hit572 ? '——572 是非标准码、微信风控拦截的典型形态，**请停手冷却几分钟到几小时再试，别改选择器**' : '')
      : '；期间无异常响应（点击未进应用处理链）';
    // ⚠ 草稿模式的判据天然不可靠(0916 用户核对后台后订正):**草稿可以在页面完全不跳转的情况下
    //   保存成功**——当日 5 条测试草稿里，有 3 条对应的那几次运行我们判的是「失败」。所以草稿模式
    //   报失败时必须在错误里说清「先查草稿箱」，否则会被当成没发出去而反复重跑(每次重跑都多一条草稿)。
    const draftTip = draftMode
      ? '；⚠ 草稿模式判据不可靠(0916 实测：草稿可在**页面不跳转**时保存成功)，**先到草稿箱核对再决定要不要重跑**'
      : '';
    throw new Error('视频号' + (draftMode ? '存草稿' : '发布') + '未能确认(URL: ' + page.url().slice(0, 80) + ')' + tips + draftTip + '；请人工核对内容管理列表，避免重复提交');
  }
  log('  ✅ 视频号图文已' + (draftMode ? '存草稿' : '提交发布'));
  return { url: MANAGE_URL, articleId: null, mode: draftMode ? 'draft' : 'publish', api: 'v4' };
}

// DOM dump(选择器失配时留现场供校准;dump 主页面 + 全部帧的 outerHTML)
async function dumpDom(page, outDir, itemId, tag) {
  if (!outDir) return;
  try {
    const stamp = new Date().toISOString().replace(/[:T]/g, '').slice(0, 14);
    const base = path.join(outDir, 'channels_dom_' + itemId + '_' + tag + '_' + stamp);
    for (let i = 0; i < page.frames().length; i++) {
      const fr = page.frames()[i];
      const html = await fr.evaluate(() => document.documentElement.outerHTML).catch(() => null);
      if (html) fs.writeFileSync(base + '_frame' + i + '.html', html);
    }
    await page.screenshot({ path: base + '.png', fullPage: true }).catch(() => {});
  } catch (e) { /* dump 失败不影响主流程 */ }
}

// probe:打开助手后台,未登录会被踢到 login.html(quickCheck 二段验证用)
async function probe(page, log) {
  await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(3000);
  const url = page.url();
  const body = await page.evaluate(() => (document.body && document.body.innerText || '').slice(0, 1500)).catch(() => '');
  const hasQr = await visibleQr(page);
  const loggedIn = /channels\.weixin\.qq\.com\/platform/.test(url)
    && !/\/login|qrconnect/i.test(url)
    && !hasQr
    && !/扫码登录|扫描二维码|使用微信扫一扫/.test(body);
  log('视频号 v4 checkAuth: ' + (loggedIn ? '已登录' : '未登录(' + url.slice(0, 50) + (hasQr ? ',二维码在屏' : '') + ')'));
  return { loggedIn };
}

module.exports = {
  name: 'channels',
  meta: { label: '视频号图文', icon: '/icons/channels.png', capabilities: ['image_upload', 'draft'] },
  publish, probe
};
