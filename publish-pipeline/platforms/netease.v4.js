// platforms/netease.v4.js —— 网易号发布适配器 v4
// 双模式:
//   A) OpenAPI 模式(配置了 access_token):调网易号开放平台 API 发文
//      access_token 来源优先级: item.neteaseAccessToken > env NETEASE_ACCESS_TOKEN > credentials.json 的 netease.accessToken
//      发文: POST http://mp.163.com/wemedia/article/status/api/oauth2/publish.do
//   B) UI 模式(未配置 token,用浏览器扫码登录态):mp.163.com 编辑器填表
//      编辑器为 Draft.js(data-contents),标题 textarea + 正文键盘输入 + 存草稿/发布按钮
//      (DOM 流程参考 MultiPost netease.ts,该实现标注 experimental 需线上回归)

const fs = require('fs');
const path = require('path');
const { sleep } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本

const API_BASE = 'https://mp.163.com';
const EDITOR_URLS = [
  'https://mp.163.com/subscribe_v4/index.html#/article-publish',   // 新版后台图文编辑器(2026-08-31 用户实测确认)
  'https://mp.163.com/main.html#/wm/article/editor'                // 老版后台(兼容旧账号)
];

function resolveToken(item, cfg, log) {
  if (item.neteaseAccessToken) return item.neteaseAccessToken;
  if (process.env.NETEASE_ACCESS_TOKEN) return process.env.NETEASE_ACCESS_TOKEN;
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'credentials.json'), 'utf8'));
    if (creds.netease && creds.netease.accessToken) return creds.netease.accessToken;
  } catch (_) {}
  return null;
}

// 获取默认分类(取第一个可用分类)
async function fetchCategory(accessToken, log) {
  try {
    const r = await fetch(API_BASE + '/oauth2/article/category/get?access_token=' + accessToken, { method: 'GET' });
    const j = await r.json();
    const cats = j.data || [];
    if (cats.length) {
      const c = cats[0];
      const name = c.categoryName || c.name || c.category_name;
      const path2 = c.categoryPath || c.path || name;
      log('  网易号分类: ' + name);
      return { user_classify: path2 || name };
    }
  } catch (e) { log('  分类获取失败(默认科技): ' + e.message.slice(0, 40)); }
  return { user_classify: '科技' };
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  const accessToken = resolveToken(item, cfg, log);
  if (accessToken && !draft) return publishByApi(page, item, cfg, log, outDir, opts, accessToken, draft);
  if (accessToken && draft) {
    // 1029 C3：OpenAPI 的 publish.do 请求体没有 draft 字段，调用即真发布；
    // 草稿模式必须强制走 UI 编辑器，不能拿"mode: draft"的返回值骗人。
    log('  ⚠ 草稿模式改走 UI：OpenAPI publish.do 无 draft 语义（传了就是真发布）');
  }
  return publishByUi(page, item, cfg, log, outDir, opts, draft);
}

// ---------- B) UI 模式：扫码登录态，编辑器填表 ----------

// 正文配图 / 封面（0916 新增，之前完全没做——这正是「发布发不出去」的真因）
//   为什么必须做：网易号发布**强校验封面图**（0915 实测：不设封面时点「发布」不报错、内容静默落草稿、
//   「今日已发布 N/6」恒为 0，页面只留一句「请完成封面图设置」）。而封面区（三图/单图/大图/自动）在
//   「自动」模式下由**正文图片**自动生成——点「上传图片」且正文没图时会弹「正文中至少上传一张图片！」。
//   所以正确路径＝先把正文插图，再选「自动」封面。
//   正文插图入口（0916 实测）：工具栏里 `<img src=".../icon_image.svg">` 的那颗按钮 → 弹「本地上传/手机上传/
//   素材库」面板 → 往面板里 accept 含 image 的 file input 直接 setInputFiles → 等「上传中」消失 →
//   点按钮文案为「确定(N)」的确认键（N=已选张数；⚠ 文本不是纯「确定」，写死 `=== '确定'` 会匹配不到）
const IMG_INPUT_SEL = 'input[type=file][accept*="image"]';

function stripHtml(html) {
  return String(html || '')
    .replace(/<!--\s*IMG\d+\s*-->/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n');
}

async function insertBodyImage(page, file, log) {
  // ⚠ 0916 实测坑：冷启动（driver 新拉的 headless 实例）时编辑器 DOM 已可见但 React 未完成水合，
  //   这时点插图按钮**什么都不会发生**（click 事件被吞）→ 面板/文件框永远不出现。
  //   所以点一次没反应就重试（最多 3 次），而不是一次点完干等 15 秒。
  let ready = false;
  for (let attempt = 0; attempt < 3 && !ready; attempt++) {
    const opened = await page.evaluate(() => {
      for (const b of document.querySelectorAll('button.rich-editor-panel-item')) {
        if (b.querySelector('img[src*=icon_image]') && b.offsetParent !== null) { b.click(); return true; }
      }
      return false;
    }).catch(() => false);
    if (!opened) { log('  ⚠ 未找到正文插图按钮，跳过该图'); return false; }
    for (let i = 0; i < 5 && !ready; i++) {
      await sleep(1500);
      ready = (await page.locator(IMG_INPUT_SEL).count().catch(() => 0)) > 0;
    }
    if (!ready && attempt < 2) log('  ↻ 插图面板未出现，重试点击(' + (attempt + 2) + '/3)');
  }
  if (!ready) { log('  ⚠ 插图面板始终未就绪，跳过该图'); return false; }
  try {
    await page.locator(IMG_INPUT_SEL).first().setInputFiles(file);
  } catch (e) { log('  ⚠ 选图失败: ' + e.message.slice(0, 50)); return false; }
  // 等上传完成（面板里出现「确定(N)」且不再显示「上传中」），再确认插入
  for (let i = 0; i < 20; i++) {
    const r = await page.evaluate(() => {
      for (const m of document.querySelectorAll('[class*=ne-modal]')) {
        if (m.offsetParent === null) continue;
        const txt = m.innerText || '';
        if (/上传中/.test(txt)) return 'uploading';
        for (const b of m.querySelectorAll('button, [class*=ne-button]')) {
          const t = (b.innerText || '').trim();
          if (/^确定/.test(t) && b.offsetParent !== null && !b.disabled) { b.click(); return 'ok:' + t; }
        }
      }
      return null;
    }).catch(() => null);
    if (r && r !== 'uploading') { await sleep(2500); return true; }
    await sleep(1500);
  }
  log('  ⚠ 插图上传未在 30 秒内完成，跳过该图');
  return false;
}

// 草稿自动保存的凭证：顶部出现「继续编辑」横幅 + 编辑器被清空（0831 实测的横幅形态）。
// ⚠ 0916 实测三个坑：①自动保存**不是立刻**发生——新编辑器是在内容变动后**由前端定时器触发**，
//   实测要 1~4 分钟才落库（原来输入完 3 秒查一次 = 假失败，草稿其实存进去了）；
//   ②**频繁 CDP 轮询会拖住它**：实测每 15 秒 evaluate 一次、等满 250 秒仍不落库，而跑批结束、
//   页面安静放着不动，一两分钟后草稿就出现了 → 所以这里改成**安静等待 60 秒才查一次**；
//   ③**导航离开编辑器会丢掉未保存的内容**（实测：填完直接跳草稿管理 → 列表里没有它）→
//   确认之前绝不能跳页，只能原地等。
async function waitDraftBanner(page, log) {
  await page.mouse.click(5, 5).catch(() => {});
  const hit = () => page.evaluate(() => {
    const t = document.body.innerText || '';
    // 横幅形态：「… 继续编辑 更多草稿」；或编辑器被清空（标题框空 = 已入库后重置）
    const banner = /继续编辑/.test(t);
    const title = (document.querySelector('textarea[placeholder*="标题"]') || {}).value || '';
    return banner || (title === '' && /共\s*0\s*字/.test(t));
  }).catch(() => false);
  for (let i = 0; i < 5; i++) {
    await sleep(60000);                       // 安静等，别频繁 evaluate（会拖住定时保存）
    if (await hit()) return true;
    if (log && i === 1) log('  …仍在等网易号自动保存（新编辑器定时保存，实测 1~4 分钟）');
  }
  return false;
}

// 草稿自动保存的**硬证据**（0916 抓到网络层，比看横幅靠谱得多）：
//   网易号新编辑器的「自动保存」= `POST /wemedia/article/status/api/publishV2.do`（**新建时 articleId=-1**），
//   返回 `{"code":1,"msg":"操作成功","data":"docId=L6V8PA5G0556PEYG&pkId=null"}`，随后页面把自动保存图标
//   从 icon_auto_save 换成 icon_auto_save_success。草稿模式下我们从不点「发布」，所以这条响应出现即＝草稿已入库。
//   ⚠ 旧写法盯「顶部继续编辑横幅」，实测**既不准也不稳**（有时压根不出、有时要等好几分钟），
//   而且频繁 evaluate 轮询还会拖住它 → 现在改成**先挂响应监听、填完内容后等它**（监听必须在填内容前挂，
//   否则保存快时会漏掉——与顺企图库上传同一个坑）。
function armDraftSaveWatcher(page) {
  const state = { hit: null };
  page.waitForResponse((r) => /\/wemedia\/article\/status\/api\/publishV2\.do/.test(r.url()) && r.request().method() === 'POST', { timeout: 300000 })
    .then(async (r) => {
      let body = '';
      try { body = await r.text(); } catch (_) {}
      const m = body.match(/docId=([A-Za-z0-9]+)/);
      state.hit = { code: r.status(), docId: m ? m[1] : null, body: body.slice(0, 120) };
    })
    .catch(() => { state.hit = null; });
  return state;
}

async function setCoverAuto(page, log) {
  const ok = await page.evaluate(() => {
    for (const l of document.querySelectorAll('label.cover-pic__radio')) {
      if ((l.innerText || '').trim() === '自动') { l.click(); return true; }
    }
    return false;
  }).catch(() => false);
  await sleep(2000);
  if (ok) log('  封面已设为「自动」（取正文图片）'); else log('  ⚠ 未找到封面「自动」选项，需人工确认封面');
  return ok;
}

async function publishByUi(page, item, cfg, log, outDir, opts, draft) {
  log('网易号 v4(UI 模式,' + (draft ? '草稿' : '发布') + ')…');

  // 1. 打开编辑器(两个候选 URL 依次尝试)
  let opened = false;
  for (const url of EDITOR_URLS) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(6000);
    if (/passport\.163\.com|\/login/i.test(page.url())) throw new Error('blocked:网易号登录态失效,请到授权中心重新授权');
    if (await page.locator('textarea[placeholder*="标题"]').count().catch(() => 0)) { opened = true; break; }
  }
  if (!opened) throw new Error('网易号编辑器未打开(未找到标题输入框),请人工确认 mp.163.com 编辑器地址后校准 EDITOR_URLS');

  // 草稿模式：**先挂好自动保存的响应监听**（必须在填内容之前挂，保存快时会漏掉）
  const draftWatcher = draft ? armDraftSaveWatcher(page) : null;

  // 2. 标题(新编辑器 64 字)
  const titleLoc = page.locator('textarea[placeholder*="标题"]').first();
  await titleLoc.fill(String(item.title || '').slice(0, 64));
  log('  标题已填');

  // 3. 正文：优先 item.content（纯文本，md2batch 会带上 <!--IMG0--> 占位符），
  //    没有就从 item.html 剥纯文本。图片在占位符处插入（网易号正文编辑器是 Draft.js，只能键盘输入纯文本）。
  const bodyText = String(item.content || stripHtml(item.html || ''));
  const images = (Array.isArray(item.images) ? item.images : []).filter((p) => p && fs.existsSync(p));
  const segs = bodyText.split(/<!--\s*IMG(\d+)\s*-->/i);   // [文本, 图号, 文本, 图号, …, 文本]
  const editor = page.locator('div[data-contents="true"]').first();
  await editor.click().catch(() => {});
  let typed = 0, inserted = 0;
  for (let i = 0; i < segs.length; i++) {
    if (i % 2 === 0) {
      const paras = segs[i].split(/\n+/).map((s) => s.trim()).filter(Boolean);
      for (const p of paras) {
        await page.keyboard.insertText(p);
        await page.keyboard.press('Enter');
        await sleep(250);
        typed++;
      }
    } else {
      const file = images[Number(segs[i])] || null;
      if (file && (await insertBodyImage(page, file, log))) inserted++;
      else if (!file) log('  ⚠ 占位符 IMG' + segs[i] + ' 没有对应图片文件，跳过');
    }
  }
  log('  正文已输入(' + typed + ' 段)，配图 ' + inserted + '/' + images.length + ' 张');
  await sleep(2000);

  // 3b. 封面：正文有图 → 设「自动」封面（不设封面时「发布」会静默落草稿，见本文件顶部说明）
  if (inserted > 0) await setCoverAuto(page, log);
  else log('  ⚠ 正文无图：网易号发布强校验封面，本次发布预计只会落草稿');

  if (draft) {
    // 存草稿：新编辑器没有「存草稿」按钮，内容由前端定时自动保存。
    // 判据两条，先看硬证据（网络层的 publishV2.do 响应），再退回页面横幅：
    //   ①draftWatcher 命中（含 docId）→ 草稿确实入库；
    //   ②没命中就原地等横幅（不轮询、不跳页，见 waitDraftBanner 注释）。
    for (let i = 0; i < 20 && !(draftWatcher && draftWatcher.hit); i++) await sleep(15000);
    if (draftWatcher && draftWatcher.hit) {
      log('  ✅ 草稿已入库（自动保存响应 code=' + draftWatcher.hit.code + (draftWatcher.hit.docId ? '，docId=' + draftWatcher.hit.docId : '') + '）');
      return { url: 'https://mp.163.com/subscribe_v4/index.html#/draft-manage', articleId: draftWatcher.hit.docId || null, mode: 'draft', api: 'v4-ui' };
    }
    if (await waitDraftBanner(page, log)) {
      log('  ✅ 草稿自动保存确认(顶部出现「继续编辑」横幅/编辑器已清空)');
      return { url: 'https://mp.163.com/subscribe_v4/index.html#/draft-manage', articleId: null, mode: 'draft', api: 'v4-ui' };
    }
    // ⚠ 别把「没等到」说成失败也不说成成功：网易号是**定时**保存，草稿可能稍后才落库
    //   （0916 实测过「报失败但其实已入库」与「跳页丢内容」两种情形），所以如实提示去后台核对。
    throw new Error('网易号草稿未在 5 分钟内确认（没等到自动保存响应，也没看到横幅）——请到「草稿管理」核对是否已入库');
  }

  // 4. 发布:点「发布」→ 有确认弹窗就确认 → 用**内容管理列表**核对（0916 实测：绝不能只看编辑器上的计数器）
  //    ⚠ 0916 实测坑：发布成功后前端会**直接跳到内容管理页**，所以编辑器页上的「今日已发布 N/6」永远看不到变化
  //      （旧写法只盯它 → 每次真发布都报「发布未确认」，把成功的当成失败）。现在改成：
  //        ①点「发布」；②弹确认框就点确认（设了封面时实测不弹，直接过）；③等离开编辑器页；
  //        ④到内容管理按标题找这篇（新发布的排在最前），读到它的状态（审核中/已发布）才算成功。
  const clicked = await page.evaluate(() => {
    for (const btn of document.querySelectorAll('button, [class*=ne-button]')) {
      const t = (btn.innerText || '').trim();
      if (t === '发布' && btn.offsetParent !== null) { btn.click(); return true; }
    }
    return false;
  }).catch(() => false);
  if (!clicked) throw new Error('网易号未找到「发布」按钮');
  log('  已点击「发布」');
  await sleep(2000);

  for (let layer = 0; layer < 3; layer++) {
    const dlg = await page.evaluate(() => {
      for (const btn of document.querySelectorAll('button, [class*=ne-button], [class*=btn]')) {
        const t = (btn.innerText || '').trim();
        if (/^(确认发布|确定|确认|继续发布)$/.test(t) && btn.offsetParent !== null) { btn.click(); return t; }
      }
      return null;
    }).catch(() => null);
    if (!dlg) break;
    log('  确认弹窗点击: ' + dlg);
    await sleep(3000);
  }

  const titleKey = String(item.title || '').slice(0, 18);
  let leftEditor = false;
  let coverHint = false;
  for (let i = 0; i < 10; i++) {
    await sleep(2000);
    const st = await page.evaluate(() => ({
      url: location.href,
      hint: /请完成封面图设置/.test(document.body.innerText || ''),
    })).catch(() => ({ url: '', hint: false }));
    coverHint = coverHint || st.hint;
    if (!/article-publish/.test(st.url)) { leftEditor = true; break; }
  }
  if (outDir) {
    try { await page.screenshot({ path: path.join(outDir, 'netease_pub_' + item.id + '_' + Date.now() + '.png') }); } catch (e) {}
  }
  if (coverHint) {
    throw new Error('网易号发布被拦：编辑器提示「请完成封面图设置」——网易号发布强校验封面图，且封面取正文图片（正文无图/插图失败时会这样）；内容已留存在草稿箱');
  }
  if (!leftEditor) throw new Error('网易号发布未确认(点发布后仍停在编辑器页,既没跳转也没有封面提示),请后台核对内容管理');

  await page.goto('https://mp.163.com/subscribe_v4/index.html#/content-manage', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(8000);
  const found = await page.evaluate((key) => {
    const t = (document.body.innerText || '').replace(/\s+/g, ' ');
    const i = t.indexOf(key);
    if (i < 0) return { found: false, count: (t.match(/(\d+)\s*条内容/) || [])[1] || null };
    return { found: true, around: t.slice(i, i + 70) };
  }, titleKey).catch(() => ({ found: false }));
  if (!found.found) {
    throw new Error('网易号发布未确认：内容管理里没找到《' + titleKey + '…》（列表 ' + (found.count || '?') + ' 条）——可能仍在审核队列或落进了草稿，请后台核对');
  }
  log('  ✅ 发布确认(内容管理已出现该篇): ' + String(found.around).slice(0, 60));
  return {
    url: 'https://mp.163.com/subscribe_v4/index.html#/content-manage',
    articleId: null, mode: 'publish', api: 'v4-ui',
    note: String(found.around || '').slice(0, 60),
  };
}

// ---------- A) OpenAPI 模式 ----------

async function publishByApi(page, item, cfg, log, outDir, opts, accessToken, draft) {
  const draftMode = draft;
  log('网易号 v4(OpenAPI 模式,' + (draftMode ? '草稿' : '发布') + ')…');

  const { user_classify } = await fetchCategory(accessToken, log);

  // 正文 HTML(网易号接口要求 html 标签)
  const html = item.html || ('<p>' + (item.content || '').replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>') + '</p>');

  const body = {
    access_token: accessToken,
    title: item.title,
    content: html,
    original: 'true',
    user_classify,
    cover: 'auto'
  };
  log('调用 publish.do…');
  const pubRes = await fetch(API_BASE + '/wemedia/article/status/api/oauth2/publish.do', {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams(body).toString()
  });
  const pubJson = await pubRes.json();
  log('publish.do → ' + JSON.stringify(pubJson).slice(0, 200));
  if (pubJson.code === 1 || pubJson.code === 200) {
    const docId = pubJson.data && (pubJson.data.docId || pubJson.data.id || pubJson.data.article_id);
    return {
      url: docId ? ('https://mp.163.com/main.html#/content/article/edit/' + docId) : 'https://mp.163.com/',
      articleId: docId ? String(docId) : null,
      mode: draft ? 'draft' : 'publish',
      api: 'v4'
    };
  }
  throw new Error('网易号发布失败: ' + (pubJson.msg || JSON.stringify(pubJson).slice(0, 200)));
}

async function probe(page, log) {
  const accessToken = resolveToken({}, {}, log);
  // UI 模式会话检查：mp.163.com 首页若无登录/注册字样则视为浏览器会话有效
  let uiLoggedIn = false;
  try {
    await page.goto('https://mp.163.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(3000);
    const url = page.url();
    const loginHint = await page.evaluate(() => {
      const t = (document.body && document.body.innerText || '').slice(0, 800);
      return /登录|注册/.test(t) || /passport\.163\.com/.test(location.href);
    }).catch(() => true);
    uiLoggedIn = /mp\.163\.com/.test(url) && !loginHint;
  } catch (e) {}
  log('网易号 v4: access_token ' + (accessToken ? '已配置' : '未配置') + ' | 浏览器会话 ' + (uiLoggedIn ? '有效' : '无效/未知'));
  return { hasToken: !!accessToken, uiLoggedIn };
}

module.exports = { publish, probe, name: 'netease' };
