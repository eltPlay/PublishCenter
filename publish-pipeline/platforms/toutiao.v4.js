// platforms/toutiao.v4.js —— 头条发布适配器 v4.2（协议桥接：全新有头 Chrome + 页面内 fetch）
// 双模式：opts.draft !== false 存草稿(save=0)；opts.draft===false 正式发布(save=1+entrance=main)
// （publish 参数与 research/xc-toutiao_protocol.py build_payload(mode="publish") 一致）
//
// 开源参考（research/ 目录留有全文）：
//   - xc-2000/toutiao-auto-publisher「ChromeProtocolBridge」：全新临时 profile + 有头 Chrome
//     (窗口移出屏幕) + 裸 CDP 注入 Cookie → 打开发布页等 secsdk 初始化(security_wait) →
//     页面上下文 fetch 提交 /mp/agw/article/publish (save=0 草稿)。payload 字段、
//     /mp/agw/article/new 会话校验、/spice/image 封面上传均照搬该实现。
//   - wechatsync 老版 toutiao 驱动：/mp/agw/article/publish save=0、正文图片
//     upload_picture 上传后以 web_uri 重写 <img>、外链 <a> 解包。
//
// 2026-08-22 失败复盘（platforms\_disabled 已归档，见 _archive\202609\arch-fix-20260916\platforms-retired\toutiao.v4.js）：当时在全局 headless Chrome +
//   持久化 profile 里做页面 fetch，返回 code=7050。开源方案证明页面 fetch 本身可行，
//   差异在于 secsdk 指纹识别 headless 浏览器 —— 故本版强制有头（窗口移出屏幕外），
//   并用「全新临时 profile + Cookie 注入」隔离执行，不复用持久化自动化 profile。
//
// 风控应答码（来自 xc-2000 CHALLENGE_MESSAGES）：
//   2222 需可信浏览器校验 / 3001 文本验证码 / 3002 滑块验证码 / 3022 未完成创作者注册 / 7050 风控拦截
//   —— 出现时抛 blocked 错误，提示人工登录头条后台过一次验证后重试。

const fs = require('fs');
const path = require('path');
const os = require('os');
const { interleaveImages } = require('../lib/helpers');
const imgHealth = require('../lib/img-health');   // 1111：缺图判负 + 当日 0 成功即熔断（账与判据住这个 lib）
const { sleep } = require('../lib/adapter-kit');   // 0917 收编：同构工具唯一正本
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');

const TOUTIAO_BASE = 'https://mp.toutiao.com';
const EDITOR_URL = TOUTIAO_BASE + '/profile_v4/graphic/publish';
const AID = 1231;
const SECURITY_WAIT_MS = Number(process.env.TOUTIAO_SECURITY_WAIT_MS || 15000); // 等 secsdk 初始化
const PAGE_LOAD_TIMEOUT_MS = 45000;
const REQUEST_TIMEOUT_MS = 60000;

// 「这条 Cookie 算不算已登录」的唯一判据（1012：与 auth-manager/auth-cookies.json 的头条名单必须
//  保持「名单 ⊆ 本判据」，否则授权中心会绿、发布器会拒——scripts/test-session-expiry.js 断言这一条）
function hasSessionCookie(cookies) {
  return cookies.some((c) => /sessionid|sid_tt|sso|tt_webid/i.test(c.name));
}

const CHALLENGE_MESSAGES = {
  2222: 'blocked:头条要求可信浏览器校验(2222)，请人工打开头条后台过一次验证后重试',
  3001: 'blocked:头条要求文本验证码(3001)，请人工登录头条后台完成验证后重试',
  3002: 'blocked:头条要求滑块验证码(3002)，请人工登录头条后台完成验证后重试',
  3022: 'blocked:该头条号尚未完成创作者注册(3022)',
  7050: 'blocked:头条风控拦截(7050)，请人工登录头条后台完成一次验证后重试'
};

// ---------------- CDP 最小客户端（Node 22 内置 WebSocket，零依赖） ----------------

class Cdp {
  constructor(wsUrl, timeoutMs = 30000) {
    this.ws = new WebSocket(wsUrl);
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), this.timeoutMs);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')); }, { once: true });
      this.ws.addEventListener('message', (ev) => {
        let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (!msg.id || !this.pending.has(msg.id)) return;
        const { resolve: res, reject: rej, timer: t } = this.pending.get(msg.id);
        clearTimeout(t);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error('CDP ' + msg.error.message));
        else res(msg.result || {});
      });
    });
  }

  call(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP 调用超时: ' + method));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  async evaluate(expression) {
    const r = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text || '页面脚本执行失败');
    }
    const v = r.result;
    if (v && v.subtype === 'error') throw new Error(v.description || '页面脚本执行失败');
    return (v && 'value' in v) ? v.value : undefined;
  }

  close() { try { this.ws.close(); } catch (e) {} }
}

// ---------------- DevTools HTTP 端点辅助 ----------------

function httpJson(url, method = 'GET', timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, timeout: timeoutMs }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error('HTTP ' + res.statusCode + ': ' + buf.slice(0, 120)));
        try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('非 JSON 响应: ' + buf.slice(0, 120))); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('HTTP 超时: ' + url)));
    req.on('error', reject);
    req.end();
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

// sleep —— 0917 起由 lib/adapter-kit 提供（文件头部 require；原本地定义在此处）

function resolveBridgeBrowser() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); } catch (e) {}
  const candidates = [
    process.env.TOUTIAO_BRIDGE_BROWSER,
    cfg.chromePath,   // 0907:工作空间 CFT 优先（0905 全量统一；系统 Chrome 曾因排前被误用）
    cfg.browser,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter(Boolean);
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return null;
}

async function launchBridgeChrome(log) {
  const exe = resolveBridgeBrowser();
  if (!exe) throw new Error('协议桥接未找到 Chrome/Edge（可用环境变量 TOUTIAO_BRIDGE_BROWSER 指定）');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-toutiao-bridge-'));
  const port = await freePort();
  const args = [
    '--remote-debugging-port=' + port,
    '--user-data-dir=' + profileDir,
    '--window-position=-32000,-32000',   // 有头但移出屏幕外（secsdk 识别 headless，不能加 --headless）
    '--window-size=1280,900',
    '--no-first-run', '--no-default-browser-check', '--no-sandbox',
    '--disable-gpu', '--remote-allow-origins=*',
    'about:blank'
  ];
  const child = spawn(exe, args, { stdio: 'ignore' });
  const debugUrl = 'http://127.0.0.1:' + port;
  // 等调试端点就绪（最多 20s）
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    if (child.exitCode !== null) break;
    try { await httpJson(debugUrl + '/json/version', 'GET', 1500); ready = true; } catch (e) { await sleep(500); }
  }
  if (!ready) {
    try { child.kill(); } catch (e) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
    throw new Error('协议桥接 Chrome 启动失败（调试端口未就绪）');
  }
  // 新建 target（新版本要求 PUT，旧版 GET 兜底）
  let target;
  const newUrl = debugUrl + '/json/new?' + encodeURIComponent('about:blank');
  try { target = await httpJson(newUrl, 'PUT', 10000); }
  catch (e) { target = await httpJson(newUrl, 'GET', 10000); }
  const wsUrl = target && target.webSocketDebuggerUrl;
  if (!wsUrl) throw new Error('协议桥接创建调试页面失败');
  log('  桥接浏览器已启动:', path.basename(exe), 'port=' + port);
  return { child, profileDir, debugUrl, targetId: target.id, wsUrl };
}

async function closeBridgeChrome(bridge) {
  const { child, profileDir, debugUrl, targetId } = bridge;
  try { await httpJson(debugUrl + '/json/close/' + targetId, 'GET', 2000); } catch (e) {}
  try {
    const version = await httpJson(debugUrl + '/json/version', 'GET', 2000);
    if (version.webSocketDebuggerUrl) {
      const browserCdp = new Cdp(version.webSocketDebuggerUrl, 5000);
      await browserCdp.connect();
      await browserCdp.call('Browser.close').catch(() => {});
      browserCdp.close();
    }
  } catch (e) {}
  try { if (child.exitCode === null) child.kill(); } catch (e) {}
  // 临时 profile 清理（Windows 下句柄释放有延迟，重试几次）
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(profileDir, { recursive: true, force: true }); return; } catch (e) { await sleep(300); }
  }
}

// ---------------- 页面脚本（在发布页上下文执行，secsdk 自动附加安全头） ----------------

// 大字符串分块喂进页面（封面/配图 base64）
// ⚠ 0907 修复：末尾必须加 ";0" —— Runtime.evaluate 的 completion value 是
//   整条 += 语句的结果（累计的整个大字符串），returnByValue 会把累计几 MB 字符串
//   逐块序列化回传，超过 WebSocket 阈值后挂死（实测 3.9MB 图 27 块 90s 超时；
//   加 ";0" 后完成值恒为 0，27 块仅 78ms）。
async function feedString(cdp, varName, s) {
  await cdp.evaluate("window['" + varName + "']='';0");
  const CHUNK = 200000;
  for (let i = 0; i < s.length; i += CHUNK) {
    await cdp.evaluate("window['" + varName + "']+=" + JSON.stringify(s.slice(i, i + CHUNK)) + ";0");
  }
}

const SCRIPT_SESSION = `(async () => {
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 30000);
  try {
    const r = await fetch('/mp/agw/article/new?article_type=0&format=json&compat=1&column_no=', {
      credentials: 'include', headers: { 'Accept': 'application/json, text/plain, */*' }, signal: ctrl.signal
    });
    const j = await r.json().catch(() => null);
    if (!j) return { err: '会话校验响应非 JSON' };
    const d = (j.data && typeof j.data === 'object') ? j.data : {};
    return {
      status: r.status, code: j.code, message: j.message || j.reason || '',
      mediaId: String(d.media_id || ''), articleAdType: d.article_ad_type
    };
  } catch (e) { return { err: String(e) }; }
  finally { clearTimeout(tid); }
})()`;

const SCRIPT_UPLOAD_COVER = `(async () => {
  try {
    const bytes = Uint8Array.from(atob(window.__wbCoverB64), c => c.charCodeAt(0));
    const file = new File([bytes], window.__wbCoverName, { type: window.__wbCoverMime });
    const fd = new FormData();
    fd.append('image', file, window.__wbCoverName);
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 60000);
    const r = await fetch('/spice/image?upload_source=20020003&aid=${AID}&device_platform=web', {
      method: 'POST', credentials: 'include', body: fd, signal: ctrl.signal
    });
    clearTimeout(tid);
    const j = await r.json().catch(() => null);
    if (!j) return { err: '封面上传响应非 JSON' };
    const d = (j.data && typeof j.data === 'object') ? j.data : {};
    return {
      code: j.code, message: j.message || j.reason || '',
      url: d.origin_image_url || d.image_url || '', uri: d.origin_image_uri || d.image_uri || '',
      width: d.image_width || 0, height: d.image_height || 0
    };
  } catch (e) { return { err: String(e) }; }
})()`;

const SCRIPT_UPLOAD_BODY_IMG = `(async () => {
  try {
    const bytes = Uint8Array.from(atob(window.__wbImgB64), c => c.charCodeAt(0));
    const file = new File([bytes], window.__wbImgName, { type: window.__wbImgMime });
    const fd = new FormData();
    fd.append('upfile', file, window.__wbImgName);
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 60000);
    const r = await fetch('/mp/agw/article_material/photo/upload_picture?type=ueditor&pgc_watermark=1&action=uploadimage&encode=utf-8', {
      method: 'POST', credentials: 'include', body: fd, signal: ctrl.signal
    });
    clearTimeout(tid);
    const j = await r.json().catch(() => null);
    if (!j) return { err: '配图上传响应非 JSON' };
    return { state: j.state, code: j.code, original: j.original || '', url: j.url || '', message: j.message || '' };
  } catch (e) { return { err: String(e) }; }
})()`;

// ---- 正文配图上传的退避重试（1026 用户批准；1028 把默认预算从 1 次重试提到 2 次）----
// 为什么加：头条 `mp/agw/.../upload_picture` 会**间歇**回「图片上传失败」——同一篇三张图里
// 几秒之间「先拒后成 / 连拒两次 / 一次就成」混着出，返回体 `state` 是空串（连错误码都不给），
// 不是「图不合规」那种带 reason 的拒绝。三次实测取证：1026 06:32 三张拒两张；
// 1028 06:43 同一张三张里第 2 张连拒两次（同图 06:25 传公众号成功两次 ⇒ 排除文件原因）。
// 1026 那版只给 1 次重试（每张 2 次机会），1028 证明**扛不住连拒两次** ⇒ 默认 retries=2（每张最多 3 次）。
// ⚠ 1111 就地作废：下面这段「降级成无图、文章照发、不判该篇失败」不再是现行口径。
// 取证＝11-10/11-11 两天 15 张正文图 0 成功、同期封面通道 5 发 5 成（探针 #1/#2：连 11-09 成功过的
// 旧图库文件现在也回 code 1050）⇒ 前提「间歇抽风」不成立，旧取舍只把平台故障洗成一排 ✅。
// 现行＝缺图不提交 + 当日 0 成功即熔断（判据与账本＝lib/img-health.js，回归＝lib/test-img-health.js）。
// 且把平台原始返回整条打进日志（日志自己能自证原因）。成功判据不变＝state==='SUCCESS' 且有 url。
const UPLOAD_BACKOFF_MS = [2000, 3000];
function describeUpload(up) {
  if (!up || typeof up !== 'object') return '无响应';
  const head = up.err || up.message || up.state || '未知';
  return String(head).slice(0, 60) + ' | 原始=' + JSON.stringify(up).slice(0, 220);
}
async function uploadBodyImageWithRetry(opts = {}) {
  const upload = opts.upload;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const backoff = (Array.isArray(opts.backoff) && opts.backoff.length) ? opts.backoff : UPLOAD_BACKOFF_MS;
  const retries = Number.isInteger(opts.retries) ? opts.retries : 2;
  if (typeof upload !== 'function') return { ok: false, attempts: 0, why: '缺 upload 回调' };
  const tries = retries + 1;
  let last = null;
  for (let n = 0; n < tries; n++) {
    let up = null;
    try { up = await upload(n); } catch (e) { up = { err: String((e && e.message) || e) }; }
    last = up;
    if (up && up.state === 'SUCCESS' && up.url) {
      return { ok: true, img: { url: up.url, uri: up.original || '' }, attempts: n + 1 };
    }
    if (n < tries - 1) {
      const wait = backoff[Math.min(n, backoff.length - 1)];
      log('  ⚠ 正文配图上传被拒（' + describeUpload(up) + '），' + wait + 'ms 后重试 ' + (n + 1) + '/' + retries);
      await sleep(wait);
    }
  }
  return { ok: false, attempts: tries, raw: last, why: describeUpload(last) };
}

// 作品声明：发文页「作品声明」组件的 source_type 枚举（正本＝前端 bundle，1109 实测读出）：
//   none=0 / refer=1(引用站内) / self=2(自行拍摄) / AI=3(引用AI) / from_net=4(取材网络)
//   self_idea=5 / fictional_story=6 / FINANCIAL_RISKS=7 / HEALTH_RISKS=8
// 前端只在**正式发布**（PUBLISH）时把它并进 extra；草稿（save=0）不带，这里保持一致。
const AI_SOURCE_TYPE = 3;

function buildExtra(draft, contentLen) {
  const extra = {
    content_source: 100000000402,
    content_word_cnt: contentLen,
    is_multi_title: 0,
    sub_titles: [],
    gd_ext: { entrance: '', from_page: 'publisher_mp', enter_from: 'PC', device_platform: 'mp', is_message: 0 },
    tuwen_wtt_transfer_switch: '1'
  };
  if (!draft) extra.info_source = { source_type: AI_SOURCE_TYPE, source_author_uid: '', time_format: '', position: {} };
  return extra;
}

function scriptPublish(bodyStr) {
  return `(async () => {
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), ${REQUEST_TIMEOUT_MS});
  try {
    const r = await fetch('/mp/agw/article/publish?source=mp&type=article&aid=${AID}&mp_publish_ab_val=0', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
      },
      body: ${JSON.stringify(bodyStr)},
      signal: ctrl.signal
    });
    return { status: r.status, body: await r.text() };
  } catch (e) { return { status: 0, err: String(e) }; }
  finally { clearTimeout(tid); }
})()`;
}

// ---------------- 正文构造（wechatsync 约定：data-track 段落 + web_uri 图片 + 解包外链） ----------------

function buildContentHtml(item, imgs) {
  let html = item.html || '';
  if (!html || !/<[a-z]/i.test(html)) {
    const paras = String(item.content || '').split(/\n+/).map((s) => s.trim()).filter(Boolean);
    html = paras.map((p) => '<p>' + p + '</p>').join('');
  }
  const ttImgTag = (im) => '<p data-track="1"><img src="' + im.url + '" web_uri="' + im.uri + '" image_type="1"></p>';
  // 管线配图占位符 <!--IMGN--> → 上传后的头条图
  let hadPlaceholder = false;
  html = html.replace(/<!--\s*IMG(\d+)\s*-->/gi, (m, n) => {
    hadPlaceholder = true;
    const im = imgs[Number(n)];
    return im ? ttImgTag(im) : '';
  });
  // 0902 修复：无占位符时按段落均分穿插（原来图片上传了却不插入正文）
  if (!hadPlaceholder) {
    const tags = (Array.isArray(imgs) ? imgs : []).filter(Boolean).map(ttImgTag);
    if (tags.length) html = interleaveImages(html, tags);
  }
  html = html.replace(/<!--[\s\S]*?-->/g, '');               // 剩余注释清掉
  html = html.replace(/<a\b[^>]*>([\s\S]*?)<\/a>/gi, '$1');  // 外链解包（wechatsync 做法）
  html = html.replace(/<(iframe|script|video|audio|style)\b[\s\S]*?<\/\1>/gi, '');
  html = html.replace(/<p((?:\s[^>]*)?)>/gi, (m, attrs) => {
    if (/data-track=/.test(attrs)) return m;
    return '<p data-track="1"' + attrs + '>';
  });
  return html;
}

function plainLength(html) {
  return html.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim().length;
}

function mimeOf(p) {
  if (/\.jpe?g$/i.test(p)) return 'image/jpeg';
  if (/\.gif$/i.test(p)) return 'image/gif';
  if (/\.webp$/i.test(p)) return 'image/webp';
  return 'image/png';
}

// ---------------- 主流程 ----------------

async function publish(page, item, cfg, log, outDir, opts = {}) {
  const draft = opts.draft !== false;
  log('头条 v4.2(协议桥接:全新有头 Chrome+页面 fetch,' + (draft ? '草稿' : '发布') + ')…');

  // 1. 从已授权的持久化浏览器提取登录 Cookie
  const cookies = await page.context().cookies([TOUTIAO_BASE + '/']);
  const hasSession = hasSessionCookie(cookies);
  if (!cookies.length || !hasSession) {
    throw new Error('blocked:头条未登录或授权已失效（Cookie 不足），请在授权中心 http://127.0.0.1:9876 重新授权');
  }
  log('  取到头条 Cookie ' + cookies.length + ' 条');
  // 熔断闸（1111 定）：当日该企业正文配图一次都没成过 ⇒ 不拉实例、不再提交无图稿。
  // 放在 Cookie 检查之后：登录态问题仍先报「去授权」，熔断只负责「图的事别再往下走」。
  const imgEnt = String(item.enterprise || '未知企业');
  if (imgHealth.isBroken({ ent: imgEnt })) {
    const stBrk = imgHealth.stateOf({ ent: imgEnt });
    throw new Error('blocked:头条正文配图已熔断（当日 0 成功、累计被拒 ' + stBrk.rejected + ' 张，原始 code='
      + Object.keys(stBrk.codes).join('/') + '）——缺图稿不照发，待人工在头条后台核对上传提示');
  }
  const cdpCookies = cookies.map((c) => {
    const o = { name: c.name, value: c.value, path: c.path || '/', secure: c.secure !== false };
    if (c.domain) o.domain = c.domain; else o.url = TOUTIAO_BASE + '/';
    if (c.expires && c.expires > 0) o.expires = c.expires;
    return o;
  });

  const bridge = await launchBridgeChrome(log);
  let cdp = null;
  try {
    cdp = new Cdp(bridge.wsUrl, 90000);
    await cdp.connect();
    await cdp.call('Network.enable');
    await cdp.call('Page.enable');
    await cdp.call('Network.setCookies', { cookies: cdpCookies });

    // 2. 打开发布页，等加载完成 + secsdk 初始化（security_wait）
    const nav = await cdp.call('Page.navigate', { url: EDITOR_URL });
    if (nav.errorText) throw new Error('打开头条发布页失败: ' + nav.errorText);
    const pageState = await waitEditorReady(cdp);
    log('  发布页已加载:', pageState.url);
    await sleep(SECURITY_WAIT_MS);

    // 3. 会话校验 + 拿 media_id / article_ad_type（xc-2000 check_session 同款）
    const session = await cdp.evaluate(SCRIPT_SESSION);
    if (session.err) throw new Error('头条会话校验失败: ' + session.err);
    if (session.code !== 0) {
      const msg = session.message || '';
      if (/login|登录|未登录/i.test(msg)) throw new Error('blocked:头条登录态已失效（' + (msg || session.code) + '），请到授权中心重新授权');
      throw challengeOrError(session.code, msg);
    }
    if (!session.mediaId) log('  ⚠ 未取到 media_id（title_id 将退化为纯时间戳）');
    log('  会话有效 media_id=' + (session.mediaId || '(空)'));

    // 4. 封面上传（/spice/image，multipart 字段 image）
    let cover = null;
    if (item.cover && fs.existsSync(item.cover)) {
      try {
        const b64 = fs.readFileSync(item.cover).toString('base64');
        await feedString(cdp, '__wbCoverB64', b64);
        await cdp.evaluate("window.__wbCoverName=" + JSON.stringify(path.basename(item.cover)));
        await cdp.evaluate("window.__wbCoverMime=" + JSON.stringify(mimeOf(item.cover)));
        const up = await cdp.evaluate(SCRIPT_UPLOAD_COVER);
        if (up.err || !up.uri) throw new Error(up.err || (up.code + ' ' + (up.message || '')));
        cover = { url: up.url, uri: up.uri, width: up.width, height: up.height };
        log('  ✅ 封面已上传 uri=' + cover.uri.slice(0, 40));
      } catch (e) {
        log('  ⚠ 封面上传失败（继续无封面存草稿）:', e.message.slice(0, 80));
        cover = null;
      }
    }

    // 5. 正文配图（<!--IMGN--> 占位 → upload_picture 上传 → web_uri 重写）
    const imgs = [];
    const imgList = (Array.isArray(item.images) ? item.images : []).filter(Boolean);
    const placeholderIdx = (item.html || '').match(/<!--\s*IMG(\d+)\s*-->/g) || [];
    const needImgs = Math.max(imgList.length, placeholderIdx.length
      ? Math.max(...placeholderIdx.map((s) => Number(s.replace(/\D/g, '')))) + 1 : 0);
    for (let i = 0; i < needImgs && i < imgList.length; i++) {
      const p = imgList[i];
      if (!fs.existsSync(p)) { log('  ⚠ 正文配图[' + i + ']文件不存在，跳过: ' + path.basename(p)); continue; }
      try {
        const b64 = fs.readFileSync(p).toString('base64');
        await feedString(cdp, '__wbImgB64', b64);
        await cdp.evaluate("window.__wbImgName=" + JSON.stringify('img' + i + (path.extname(p) || '.png')));
        await cdp.evaluate("window.__wbImgMime=" + JSON.stringify(mimeOf(p)));
        const r = await uploadBodyImageWithRetry({ upload: () => cdp.evaluate(SCRIPT_UPLOAD_BODY_IMG), log });
        if (r.ok) {
          imgs[i] = r.img;
          imgHealth.record({ ent: imgEnt, ok: true });
          log('  ✅ 正文配图[' + i + ']已上传' + (r.attempts > 1 ? '（重试 ' + (r.attempts - 1) + ' 次后成功）' : ''));
        } else {
          imgHealth.record({ ent: imgEnt, ok: false, code: (r.raw && r.raw.code) || '' });
          log('  ⚠ 正文配图[' + i + ']上传失败:', String(r.why || '').slice(0, 160));
        }
      } catch (e) { log('  ⚠ 正文配图[' + i + ']异常:', e.message.slice(0, 60)); }
    }

    // 5.5 缺图判负（1111 用户定，取代 1026「宁可少一张图也不掉当天篇数」）：
    //     打算插几张就得传上几张，否则本篇不提交——断点落 blocked，通道修好后可重投，不会重复发。
    const wantImgs = imgList.filter((p) => fs.existsSync(p)).length;
    const gotImgs = imgs.filter(Boolean).length;
    const vImg = imgHealth.decide({ wantImgs, gotImgs });
    if (vImg.level === 'fail') {
      const stImg = imgHealth.stateOf({ ent: imgEnt });
      throw new Error('blocked:' + vImg.why + '｜平台原始 code=' + Object.keys(stImg.codes).join('/') +
        '（本篇未提交，无 pgc_id）');
    }

    // 6. 构造 payload（xc-2000 build_payload 同款字段）
    const content = buildContentHtml(item, imgs);
    const title = String(item.title || '').slice(0, 30);
    const titleId = session.mediaId ? Date.now() + '_' + session.mediaId : String(Date.now()) + '_0';
    const extra = buildExtra(draft, plainLength(content));
    const payload = {
      source: 29,
      extra: JSON.stringify(extra),
      title,
      content,
      title_id: titleId,
      search_creation_info: JSON.stringify({ searchTopOne: 0, abstract: String(item.summary || '').slice(0, 200), clue_id: '' }),
      mp_editor_stat: '{}',
      is_refute_rumor: 0,
      save: draft ? 0 : 1,
      entrance: draft ? '' : 'main',
      timer_status: 0,
      timer_time: '',
      article_type: 0,
      pgc_id: '',
      educluecard: '',
      draft_form_data: JSON.stringify({ coverType: 2 }),
      pgc_feed_covers: JSON.stringify(cover ? [{ url: cover.url, uri: cover.uri, width: cover.width, height: cover.height }] : []),
      article_ad_type: session.articleAdType || 3,
      is_fans_article: 0,
      govern_forward: 0,
      praise: 0,
      disable_praise: 0,
      tree_plan_article: 0,
      star_order_id: '',
      star_order_name: '',
      customer_nick_name: '',
      activity_tag: 0,
      trends_writing_tag: '',
      claim_exclusive: 0
    };
    if (cover) payload.ic_uri_list = [cover.uri];
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) form.append(k, Array.isArray(v) ? v.join(',') : String(v));

    // 7. 页面内 fetch 提交（save=0 存草稿 / save=1+entrance=main 正式发布，xc-2000 同款）
    log(draft ? '  提交存草稿请求…' : '  提交正式发布请求…');
    const res = await cdp.evaluate(scriptPublish(form.toString()));
    if (res.err) throw new Error('头条发布请求异常: ' + res.err);
    let j;
    try { j = JSON.parse(res.body); } catch (e) { throw new Error('头条响应非 JSON(HTTP ' + res.status + '): ' + String(res.body).slice(0, 150)); }
    if (j.code !== 0) throw challengeOrError(j.code, j.message || j.reason || '');
    const pgcId = String((j.data && (j.data.pgcId || j.data.pgc_id)) || '');
    if (!pgcId || pgcId === '0') throw new Error('头条返回成功但缺 pgc_id: ' + String(res.body).slice(0, 150));

    // 8. 自校验 + 截图留档（失败不阻断，应答 code=0 + pgc_id 已是权威凭证）
    //    草稿：打开 ?pgc_id= 编辑页确认草稿落库；发布：打开头条文章页确认已对外可见
    const verifyUrl = draft
      ? EDITOR_URL + '?pgc_id=' + pgcId
      : 'https://www.toutiao.com/article/' + pgcId + '/';
    let shotPath = null;
    try {
      await cdp.call('Page.navigate', { url: verifyUrl });
      let pageTitle = '';
      for (let i = 0; i < 20 && !pageTitle; i++) {
        await sleep(1000);
        pageTitle = await cdp.evaluate(draft
          ? `(() => {
              const t = document.querySelector('textarea[placeholder*="标题"], [class*=title] textarea, textarea');
              return t ? t.value : '';
            })()`
          : `(() => {
              const h1 = document.querySelector('article h1, h1, [class*=title]');
              const t = h1 ? h1.textContent.trim().slice(0, 60) : '';
              // 桥接浏览器无 www.toutiao.com 登录态，文章页会显示登录/下载引导文案，不算有效标题
              return /登录后内容更精彩|扫码下载今日头条/.test(t) ? '' : t;
            })()`).catch(() => '');
      }
      // 前台正文图回读（1111）：上传全成功但页面没渲染出图，也只能记档——已对外生效不回滚重发。
      try {
        const domImgs = await cdp.evaluate(`(() => {
          const a = document.querySelector('article') || document.querySelector('[class*="article-content"]');
          return a ? a.querySelectorAll('img').length : null;
        })()`);
        const rb = imgHealth.decide({ wantImgs, gotImgs, domImgs, titleSeen: !!pageTitle });
        if (rb.level !== 'ok') log('  ⚠ 前台正文图回读：' + rb.why);
        else if (wantImgs > 0) log('  ✅ 前台正文图回读：' + domImgs + '/' + wantImgs + ' 张');
      } catch (e) { log('  ⚠ 前台正文图回读跳过:', String(e.message || e).slice(0, 60)); }
      if (pageTitle) {
        log(draft ? '  ✅ 草稿箱自校验通过，标题: ' + pageTitle : '  ✅ 文章页自校验通过，标题: ' + pageTitle);
      } else {
        log(draft
          ? '  ⚠ 草稿页未取到标题（草稿以 pgc_id 为准，可人工到草稿箱确认）'
          : '  ⚠ 文章页暂未取到标题（新发文章可能有审核延迟，以 pgc_id 为准，可稍后在头条后台确认）');
      }
      if (outDir) {
        const shot = await cdp.call('Page.captureScreenshot', { format: 'png' });
        shotPath = path.join(outDir, 'toutiao_' + (draft ? 'draft_' : 'publish_') + item.id + '_' + Date.now() + '.png');
        fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
      }
      // 作品声明回读（1109）：正式发布后打开发文页编辑视图，确认「引用AI」真的落库。
      // 前端只在 PUBLISH 分支把 info_source 并进 extra，草稿不落 ⇒ 只对正式发布回读。
      if (!draft) {
        try {
          await cdp.call('Page.navigate', { url: EDITOR_URL + '?pgc_id=' + pgcId });
          let decl = null;
          for (let i = 0; i < 15 && !decl; i++) {
            await sleep(1000);
            decl = await cdp.evaluate(`(() => {
              const wrap = document.querySelector('.source-info-wrap');
              if (!wrap || !wrap.querySelector('label')) return null;
              const on = Array.from(wrap.querySelectorAll('label')).find((x) => /checkbox-checked/.test(x.className || ''));
              return { declared: on ? (on.textContent || '').trim() : '' };
            })()`).catch(() => null);
          }
          if (decl && /引用AI|AI生成/.test(decl.declared)) log('  ✅ 作品声明回读=「' + decl.declared + '」');
          else log('  ⚠ 作品声明回读=「' + ((decl && decl.declared) || '未勾选/未读到') + '」——请人工到发文页核对');
        } catch (e) {
          log('  ⚠ 作品声明回读跳过:', e.message.slice(0, 60));
        }
      }
    } catch (e) {
      log('  ⚠ 自校验/截图跳过:', e.message.slice(0, 80));
    }

    if (draft) {
      log('✅ 头条草稿成功 pgc_id=' + pgcId);
      return { url: verifyUrl, articleId: pgcId, shot: shotPath, mode: 'draft', api: 'v4' };
    }
    log('✅ 头条正式发布成功 pgc_id=' + pgcId);
    return { url: verifyUrl, articleId: pgcId, shot: shotPath, mode: 'publish', api: 'v4' };
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    await closeBridgeChrome(bridge).catch(() => {});
  }
}

// 等发布页加载完成（readyState=complete 且域名为 mp.toutiao.com）
async function waitEditorReady(cdp) {
  const deadline = Date.now() + PAGE_LOAD_TIMEOUT_MS;
  let state = {};
  while (Date.now() < deadline) {
    try { state = (await cdp.evaluate('({ready: document.readyState, url: location.href, host: location.host})')) || {}; } catch (e) {}
    if (state.ready === 'complete' && state.host === 'mp.toutiao.com') {
      const url = String(state.url || '');
      if (/auth\/page\/login|passport|\/login/i.test(url)) throw new Error('blocked:头条登录态已失效，请到授权中心重新授权');
      return state;
    }
    await sleep(400);
  }
  throw new Error('头条发布页加载超时: ' + JSON.stringify(state).slice(0, 120));
}

function challengeOrError(code, message) {
  if (CHALLENGE_MESSAGES[code]) {
    const base = CHALLENGE_MESSAGES[code];
    return new Error(message && message !== 'error' && message !== 'fail' ? base + '（' + message + '）' : base);
  }
  return new Error('头条协议错误 ' + code + ': ' + (message || '未知'));
}

// ---------------- probe：登录态体检（授权中心「探测」/ --probe 用） ----------------

async function probe(page, log) {
  const cookies = await page.context().cookies([TOUTIAO_BASE + '/']);
  log('头条持久化 Cookie 条数:', cookies.length);
  if (!hasSessionCookie(cookies)) {
    log('⚠ 未发现会话 Cookie，请先到授权中心授权');
    return { authorized: false };
  }
  const bridge = await launchBridgeChrome(log);
  let cdp = null;
  try {
    cdp = new Cdp(bridge.wsUrl, 60000);
    await cdp.connect();
    await cdp.call('Network.enable');
    await cdp.call('Page.enable');
    await cdp.call('Network.setCookies', {
      cookies: cookies.map((c) => {
        const o = { name: c.name, value: c.value, path: c.path || '/', secure: c.secure !== false };
        if (c.domain) o.domain = c.domain; else o.url = TOUTIAO_BASE + '/';
        if (c.expires && c.expires > 0) o.expires = c.expires;
        return o;
      })
    });
    await cdp.call('Page.navigate', { url: EDITOR_URL });
    await waitEditorReady(cdp);
    await sleep(SECURITY_WAIT_MS);
    const session = await cdp.evaluate(SCRIPT_SESSION);
    log('头条 v4.2 会话校验:', JSON.stringify(session));
    return { authorized: session.code === 0, session };
  } finally {
    try { if (cdp) cdp.close(); } catch (e) {}
    await closeBridgeChrome(bridge).catch(() => {});
  }
}

module.exports = { publish, probe, name: 'toutiao' };
// 内部工具导出（scripts/verify-toutiao-draft.js 等复用）
module.exports._internals = { Cdp, launchBridgeChrome, closeBridgeChrome, waitEditorReady, SCRIPT_SESSION, TOUTIAO_BASE, EDITOR_URL, SECURITY_WAIT_MS, hasSessionCookie, uploadBodyImageWithRetry, describeUpload, UPLOAD_BACKOFF_MS, buildExtra, AI_SOURCE_TYPE };
