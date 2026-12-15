// platforms/yidian.v4.js —— 一点号图文发布适配器 v4(页面内调官方接口)
// 2026-09-11 接入。接口全部取自站点自有前端 bundle 实读(static.yidianzixun.com/.../login-*.js),
// 不是猜的选择器 —— 旧 _disabled\yidian.v3.js（0917 归档到 _archive\202609\arch-fix-20260916\platforms-retired\） 是填表版且「找不到按钮也报成功」,已废弃勿启用。
//
// 调用链(与站点自己的 store action 一一对应):
//   存草稿:  POST /model/Article                       → body.id(站点 save() 同款; 已有 id 时 POST /model/Article/<id>)
//   真发布:  POST /model/Article 之后再 GET /api/post/publish?post_id=<id>
//            (站点 publishShortContent() 同款, 两步缺一不可 —— 只 POST 等于只存草稿)
//   图片:    POST /upload?action=base64image&picType=wemedia_cnt  { img: 'data:image/jpeg;base64,...' }
//            → data.url(站点 uploadBase64Image() 同款)。本地文件直接 base64 直传, 无需图床。
//   正文尾部: 站点会补 '<div class="post-end"></div>', 本适配器同款补齐
//   状态码表(bundle articleStatusLabel/Code): 0=草稿 1=待审核 2=已发布 6/7=已发布 9=删除
//
// 登录判据(0911 在真实授权实例上双向标定, 不是推测):
//   已登录: URL 落到控制台 hash 路由(mp.yidianzixun.com/#/Home) 且 /api/refact-get-main-data2 → 200 + result 对象
//   未登录: URL 停在站点根 / 或 /register(无 hash), 同接口 → 204 空
//   ⚠ window.mpuser / #__val_ 只在落地页存在且始终为 undefined —— 不可作判据(已实测证伪)
//   ⚠ 站点有频率限制: 短时间连发十余个请求即回 errorCode 298「访问过于频繁,请填写图片验证码」。
//     故本适配器:**probe 只发 1 个请求**、文章链路各步之间加间隔; 298 一律判 blocked(需人工过验证码),
//     绝不当成「未登录」(否则会误导用户反复重授权, 越点越凶)。
//
// ⚠ 待实测校准: ① 分类取值(该新号 /model/DefaultCate 返回 null) ② 图片 base64 体积上限
//   ③ 一次批量多少篇会触发 298 ④ 日发文额度
// 接口契约: publish(page, item, cfg, log, outDir, opts)

const fs = require('fs');
const path = require('path');
const { sleep } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本

const HOME = 'https://mp.yidianzixun.com/';
const PIC_TYPE = 'wemedia_cnt';
const STAT_API = '/api/refact-get-main-data2';   // 控制台登录态探针(未登录 204)

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp' };

// ---------- 频率风控闸门 ----------
// 站点风控打在账号+IP 上：触发后所有接口与落地页全被挡，须人工填图片验证码（0911 实测）。
// 批量跑时若不闸门，后面每篇都会再撞一次、越撞越死 —— 故首次 298 即落哨兵文件，
// 同批后续篇目在发请求之前就直接 blocked 退出（TTL 内不再打扰站点）。
const BREAKER = path.join(__dirname, '..', 'auth-state', 'yidian-throttled.json');
const BREAKER_TTL_MS = 30 * 60 * 1000;

function breakerActive() {
  try {
    const s = JSON.parse(fs.readFileSync(BREAKER, 'utf8'));
    return (Date.now() - (s.ts || 0)) < BREAKER_TTL_MS ? s : null;
  } catch (e) { return null; }
}
function tripBreaker(reason) {
  try { fs.writeFileSync(BREAKER, JSON.stringify({ ts: Date.now(), reason: String(reason).slice(0, 200) }), 'utf8'); } catch (e) {}
}

// 站点业务错误 → 统一定性。298=频率验证码, 299=会话/账号异常, 其余按原文透出。
function classify(msg) {
  const s = String(msg || '');
  if (/298|访问过于频繁|验证码/.test(s)) {
    return 'blocked:一点号触发频率限制(errorCode 298,要人工填图片验证码): ' + s.slice(0, 160) +
      ' —— 已置风控闸门(30分钟内不再打扰该站); 请到授权中心打开一点号实例、手动刷新页面过验证码后再发';
  }
  if (/299|自媒体信息异常/.test(s)) return 'blocked:一点号会话异常(errorCode 299),请到授权中心重新授权';
  return null;
}

async function apiGet(page, url) {
  return page.evaluate(async (u) => {
    try {
      const res = await fetch(u, { credentials: 'include', headers: { accept: 'application/json' } });
      const t = await res.text();
      let j = null;
      try { j = t ? JSON.parse(t) : null; } catch (e) {}
      return { httpStatus: res.status, len: t.length, json: j, raw: t.slice(0, 300) };
    } catch (e) { return { err: String(e).slice(0, 150) }; }
  }, url).catch((e) => ({ err: String(e).slice(0, 150) }));
}

// ---------- 页面获取（省请求的关键） ----------
// ⚠ 0911 实测教训：index.js 每次都 ctx.newPage() 给一个空白页；若在空白页上 goto 站点根，
//   一次 SPA 加载会连带几十个 XHR，把本就很小的频率额度瞬间吃光（紧接着的接口调用必回 298）。
//   故：优先复用实例里**已经打开的控制台页**（0 额外加载）；实在没有才回落到导航，且只导航一次。
function urlOf(p) { try { return p.url(); } catch (e) { return ''; } }

async function acquirePage(page, log) {
  let ctx = null;
  try { ctx = page.context(); } catch (e) {}
  if (ctx) {
    const ready = ctx.pages().find((p) => /mp\.yidianzixun\.com\/#\/[A-Za-z]/.test(urlOf(p)));
    if (ready) { if (log) log('  复用实例里已打开的控制台页(省掉一次页面加载)'); return ready; }
  }
  return page;
}

// ---------- 登录态 ----------
// 单请求判据: GET /api/refact-get-main-data2 → 200 + result 对象即已登录(未登录 204 空)
async function checkSession(page, log) {
  let url = urlOf(page);
  // 只在「页面压根不在该站域名下」时才导航；已在域名内(哪怕没到控制台 hash)一律不重载
  if (!/^https?:\/\/mp\.yidianzixun\.com/i.test(url)) {
    await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(4000);
    url = urlOf(page);
  } else if (log) {
    log('  页面已在一点号域名内, 不重载(省请求)');
  }
  const r = await apiGet(page, STAT_API);
  const j = r && r.json;
  const fail = classify((j && (j.reason || j.msg)) || '');
  const apiOk = !!(r && r.httpStatus === 200 && j && j.result && typeof j.result === 'object');
  const loggedIn = apiOk || (!fail && /\/#\/[A-Za-z]/.test(url));
  if (fail) tripBreaker(fail);
  if (log) log('  一点号会话: url=' + String(url).slice(0, 60) + ' api=' + (r ? r.httpStatus : 'err') + ' → ' + (loggedIn ? '已登录' : '未登录'));
  return { loggedIn, url, apiOk, fail, raw: r };
}

async function ensureLoggedIn(page, log) {
  const s = await checkSession(page, log);
  if (s.loggedIn) return s;
  if (s.fail) throw new Error(s.fail);           // 298/299 这类要人工介入, 不能报「未登录」误导重授权
  throw new Error('blocked:一点号未登录(控制台接口返回空, 页面停在 ' + String(s.url).slice(0, 50) + '),请到授权中心授权');
}

// ---------- 分类 ----------
// /model/DefaultCate 是该号的默认分类配置; 新号可能返回 result:null —— 此时留空交给平台兜底
async function fetchDefaultCate(page, log) {
  const r = await apiGet(page, '/model/DefaultCate');
  const j = r && r.json;
  const fail = classify((j && (j.reason || j.msg)) || '');
  if (fail) { log('  ⚠ 取默认分类被拦: ' + fail.slice(0, 120)); return { cate: '', cateB: '', fail }; }
  const d = (j && (j.result || j.data || j.body)) || {};
  const cate = d.cate || d.cate_id || d.cateId || '';
  const cateB = d.cateB || d.cate_b || d.cate_b_id || d.cateBId || '';
  log('  默认分类 /model/DefaultCate: cate=' + (cate || '(空)') + ' cateB=' + (cateB || '(空)') + (d && Object.keys(d).length === 0 ? ' [该号未配置默认分类]' : ''));
  return { cate, cateB, fail: null };
}

// ---------- 图片 ----------
// 0912：超过 4.5MB 的原图先压缩（base64 会再涨 ~33%，大图直传有被拒风险且虚耗额度）。
// 阈值 4.5MB 是保守值——该站真实上限未实测；共享实现见 lib/helpers.js 的 shrinkImageIfNeeded。
const SAFE_MAX_BYTES = 4718592;   // 4.5MB
async function uploadImage(page, filePath, log) {
  const { shrinkImageIfNeeded } = require('../lib/helpers');
  const shrunk = shrinkImageIfNeeded(filePath, { maxBytes: SAFE_MAX_BYTES });
  if (shrunk.note) log('  ⚠ ' + path.basename(filePath) + ': ' + shrunk.note);
  filePath = shrunk.path;
  let buf;
  try { buf = fs.readFileSync(filePath); } catch (e) { log('  图片读取失败: ' + e.message.slice(0, 60)); return null; }
  const ext = (path.extname(filePath).slice(1).toLowerCase() || 'jpg');
  const mime = MIME[ext] || 'image/jpeg';
  const dataUrl = 'data:' + mime + ';base64,' + buf.toString('base64');
  const r = await page.evaluate(async (p) => {
    try {
      const res = await fetch('/upload?action=base64image&picType=' + p.picType, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ img: p.dataUrl })
      });
      const t = await res.text();
      let j = null;
      try { j = t ? JSON.parse(t) : null; } catch (e) {}
      return { httpStatus: res.status, json: j, raw: t.slice(0, 300) };
    } catch (e) { return { err: String(e).slice(0, 150) }; }
  }, { dataUrl, picType: PIC_TYPE }).catch((e) => ({ err: String(e).slice(0, 150) }));

  const j = r && r.json;
  const d = (j && (j.data || j.result || j.body)) || {};
  const url = (typeof d === 'string' ? d : (d.url || (j && j.url))) || '';
  if (url) { log('  图片已上传(' + Math.round(buf.length / 1024) + 'KB): ' + path.basename(filePath) + ' → ' + String(url).slice(0, 80)); return url; }
  const fail = classify((j && (j.reason || j.msg)) || (r && r.raw) || '');
  if (fail) { tripBreaker(fail); throw new Error(fail); }
  log('  ⚠ 图片上传失败(' + path.basename(filePath) + '): ' + JSON.stringify(r).slice(0, 180));
  return null;
}

// ---------- 正文 ----------
// md → HTML: 复用仓库共享转换器(B站排版事故后下沉的 markdownToBlocksHtml), 图片走 md 图片语法
// 让转换器输出 <figure>, 再统一成 <p><img></p> 交给一点号编辑器(避免与 md2batch 的内联样式方言混用)
function buildHtml(md, imgUrls, log) {
  const { interleaveImages, markdownToBlocksHtml } = require('../lib/helpers');
  const tags = imgUrls.map((u) => (u ? '![](' + u + ')' : ''));
  let src = interleaveImages(String(md || ''), tags);
  if (!/<!--\s*IMG\d+\s*-->/.test(String(md || '')) && tags.filter(Boolean).length) {
    log('  ⚠ 正文无 IMG 占位符, 已按段落均分穿插 ' + tags.filter(Boolean).length + ' 张图');
  }
  return markdownToBlocksHtml(src)
    .replace(/<figure class="img-box" contenteditable="false">/g, '<p>')
    .replace(/<\/figure>/g, '</p>');
}

// ---------- 存 / 发 ----------
async function postJson(page, url, body) {
  return page.evaluate(async (p) => {
    try {
      const res = await fetch(p.url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(p.body)
      });
      const t = await res.text();
      let j = null;
      try { j = t ? JSON.parse(t) : null; } catch (e) {}
      return { httpStatus: res.status, json: j, raw: t.slice(0, 400) };
    } catch (e) { return { err: String(e).slice(0, 150) }; }
  }, { url, body }).catch((e) => ({ err: String(e).slice(0, 150) }));
}

async function saveArticle(page, url, payload, log) {
  const r = await postJson(page, url, payload);
  const j = r && r.json;
  // ⚠ 0911 实测：成功响应是**裸的 {"id":1123871700530336}**（id 为数字），HTTP 200 —— 没有 status 字段。
  //   站点自己的代码读的是 superagent 风格的 t.status(HTTP) + t.body.id，等价于本判据。
  const id = j && (j.id || (j.body && j.body.id) || (j.data && (j.data.id || j.data.post_id)) || (typeof j.result === 'number' ? j.result : ''));
  if (r && r.httpStatus === 200 && id) { log('  稿件已保存 id=' + id); return String(id); }
  const fail = classify((j && (j.reason || j.msg || j.message)) || (r && (r.raw || r.err)) || '');
  if (fail) { tripBreaker(fail); throw new Error(fail); }
  const reason = (j && (j.reason || j.msg || j.message || j.errorCode)) || (r && (r.raw || r.err)) || '无返回';
  throw new Error('一点号保存失败: ' + String(reason).slice(0, 200));
}

async function publishArticle(page, id, log) {
  const r = await apiGet(page, '/api/post/publish?post_id=' + encodeURIComponent(id));
  const j = r && r.json;
  const ok = !!(j && (j.status === 200 || j.status === 'success' || j.errno === 0 || j.code === 200 || j.success === true));
  if (ok) { log('  发布接口已受理'); return j; }
  const fail = classify((j && (j.reason || j.msg || j.message)) || (r && (r.raw || r.err)) || '');
  if (fail) { tripBreaker(fail); throw new Error(fail); }
  const reason = (j && (j.reason || j.msg || j.message || j.errorCode)) || (r && (r.raw || r.err)) || '无返回';
  const s = String(reason);
  if (/审核|权限|禁止|登录|异常|频繁|次数|分类|标题|封面|内容/.test(s)) throw new Error('blocked:一点号发布被拒: ' + s.slice(0, 200));
  throw new Error('一点号发布失败: ' + s.slice(0, 200));
}

// 产物核验: 读回该稿件状态(0=草稿 1=待审核 2=已发布)。核验取不到不阻断; 状态明确是草稿则判失败(防假成功)
async function verifyStatus(page, id, log) {
  const r = await apiGet(page, '/model/GetArticle?id=' + encodeURIComponent(id));
  const j = r && r.json;
  const d = (j && (j.result || j.data || j.body)) || j || {};
  const st = (d && d.status !== undefined) ? d.status : (d.article && d.article.status);
  if (st === undefined || st === null || st === '') { log('  (产物状态核验未取到, 以接口受理为准)'); return null; }
  const label = { 0: '草稿', 1: '待审核', 2: '已发布', 6: '已发布', 7: '已发布', 9: '已删除' }[Number(st)] || ('status=' + st);
  log('  产物核验: status=' + st + '(' + label + ')' + (d.title ? ' 标题=' + String(d.title).slice(0, 30) : ''));
  return { status: Number(st), title: d.title || '' };
}

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  if (opts.cancel) throw new Error('用户取消');

  // 风控闸门优先于一切: 上一个篇目撞了 298 时, 本篇不再发任何请求(避免越撞越死)
  const br = breakerActive();
  if (br) {
    throw new Error('blocked:一点号风控闸门生效中(' + new Date(br.ts).toLocaleString() + ' 触发 298),本篇未发任何请求;' +
      '请在一点号窗口刷新页面过掉图片验证码, 再删除 publish-pipeline/auth-state/yidian-throttled.json 或等 30 分钟后重试');
  }

  page = await acquirePage(page, log);
  log('一点号 v4(页面内 API, ' + (draft ? '存草稿' : '直发') + ')…');

  const imgs = (Array.isArray(item.images) ? item.images : []).filter((p) => p && fs.existsSync(p));
  const md = item.content || '';
  if (!String(item.title || '').trim()) throw new Error('blocked:一点号标题为空');
  if (!String(md).trim() && !item.html) throw new Error('blocked:一点号正文为空');

  // 1. 登录态
  await ensureLoggedIn(page, log);

  // 2. 图片(逐张传, 张间留间隔防风控)
  const imgUrls = [];
  for (let i = 0; i < imgs.length; i++) {
    if (opts.cancel) throw new Error('用户取消');
    if (i) await sleep(1500);
    const u = await uploadImage(page, imgs[i], log);
    if (u) imgUrls.push(u); else log('  ⚠ 该图跳过: ' + path.basename(imgs[i]));
  }
  if (imgs.length && !imgUrls.length) throw new Error('blocked:一点号配图全部上传失败,中止(检查图片格式/体积)');

  // 3. 正文
  const html = md ? buildHtml(md, imgUrls, log) : String(item.html || '');
  if (!html.replace(/<[^>]*>/g, '').trim()) throw new Error('blocked:一点号正文为空(转换后无文字)');

  // 4. 分类：0911 实测——存草稿**不需要分类**（该号 /model/DefaultCate 为 null，cate 留空照样落库）。
  //    故默认**不查**（少发一个请求，额度宝贵）；显式给了 item.cate 就用；
  //    若要恢复"读默认分类"行为，给 cfg.yidianFetchCate = true（真发布若报「请选择分类」再打开）。
  let cate = item.cate || cfg.cate || '';
  let cateB = item.cateB || cfg.cateB || '';
  if (!cate && cfg.yidianFetchCate) {
    await sleep(1200);
    const dc = await fetchDefaultCate(page, log);
    cate = dc.cate; cateB = dc.cateB;
  }

  const payload = {
    title: String(item.title).trim(),
    cate: cate, cateB: cateB,
    coverType: 'default',                        // 系统自动从正文图里选最优封面
    covers: [],
    content: html + '<div class="post-end"></div>',   // 站点 publishShortContent 同款收尾
    hasSubTitle: 0, subTitle: '',
    original: 0, reward: 0,
    videos: [], audios: [],
    votes: { vote_id: '', vote_options: [], vote_end_time: '', vote_title: '', vote_type: 1, isAdded: false },
    // ⚠ 0912 实测教训：`images` 填非空会被平台判成**图集(album)**——用户反馈"文章列表看不到、图集列表里有"。
    // 站点自己的映射：activityToEditor = { article:'articleEditor', video:'videoEditor', album:'album' }，
    // 即 文章/视频/图集 是三个 editorType。故这里必须：①images 留空（正文图走 content 里的 <img>）②显式声明 editorType。
    images: [],
    editorType: 'articleEditor',
    goods: [], is_mobile: 0,
    status: 0,                                   // 0=草稿; 真发布由 /api/post/publish 完成
    import_url: '', import_hash: '', image_urls: {},
    minTimingHour: 3, maxTimingDay: 7,
    tags: Array.isArray(item.tags) ? item.tags : [],
    isPubed: false, lastSaveTime: '', dirty: false,
    activity_id: 0, join_activity: 0,
    wm_globallink: '', wm_globaltime: '', outsideImages: [], wm_content_source: { type: '' }
  };

  // 5. 保存(改稿: 已有 id 时走 /model/Article/<id>)
  await sleep(1500);
  const existId = item.yidianId || item.articleId || '';
  const id = await saveArticle(page, existId ? ('/model/Article/' + existId) : '/model/Article', payload, log);

  // 6. 直发
  if (!draft) { await sleep(2000); await publishArticle(page, id, log); }

  // 7. 产物核验
  let st = null;
  if (!draft) { await sleep(3000); st = await verifyStatus(page, id, log); }

  if (outDir) { try { await page.screenshot({ path: path.join(outDir, 'yidian_' + (item.id || 'x') + '_' + Date.now() + '.png') }); } catch (e) {} }

  const link = 'https://mp.yidianzixun.com/#/Writing/' + id;
  if (!draft && st && st.status === 0) throw new Error('blocked:一点号发布未生效(核验仍为草稿 status=0): ' + link);
  log('  ✅ 一点号' + (draft ? '已存草稿' : '已发布') + ' id=' + id + ' → ' + link);
  return { url: link, articleId: String(id), mode: draft ? 'draft' : 'publish', api: 'v4' };
}

// probe: 单请求(站点有频率风控, 见文件头) —— 打开控制台 + 调一次 stats 接口
async function probe(page, log) {
  const s = await checkSession(page, log);
  if (log) log('一点号 v4 checkAuth: ' + (s.loggedIn ? '已登录' : '未登录') + (s.fail ? ' [被风控: ' + s.fail.slice(0, 60) + ']' : ''));
  return { loggedIn: s.loggedIn, apiOk: s.apiOk, url: s.url, throttled: !!s.fail };
}

module.exports = {
  name: 'yidian',
  meta: { label: '一点号', icon: '/icons/yidian.ico', capabilities: ['image_upload'] },
  publish, probe
};
