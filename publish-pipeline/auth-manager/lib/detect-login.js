// lib/detect-login.js —— 登录态判据（0916 从 server.js 提取 + 收紧为「两层都过才算已登录」）
//
// 为什么改（0916 用户报「明明卡在登录界面，抖音却显示已授权」）：
//   抖音/快手这类平台**未登录不跳转**，原地渲染扫码面板（0909 实测），于是判据退化成
//   「页面正文里有没有登录字样」这一条负向判据：没找到禁词 = 已登录。
//   实测（250ms 粒度采样，0916）：抖音登录页开窗头 ~1.1 秒正文只有营销外壳
//   （0–442 字，readyState 已是 complete，禁词一个都没有）→ 旧写法把这一瞬判成已授权，
//   而 profile 里一条登录凭证 Cookie 都没有（示例企业B/抖音 0916 实测：只有 ttwid /
//   passport_csrf_token / s_v_web_id / bd_ticket_guard_* 等匿名 Cookie）。
//   用户看到的就是：扫码页明晃晃摆在窗口里，卡片却显示「已授权」。
//
// 现在的判据分两层，**两层都过才算已登录**：
//   ① 页面层 detectLogin：URL 判据照旧；「正文无禁词」这条路改为**失败即未登录**——
//      正文太短 / 文档没渲染完 / evaluate 抛错（旧写法 `.catch(() => false)` 把抛错读成
//      「没有禁词」，等价于把「读不到」当「已登录」）一律不作已登录结论。
//      0916b 再加一道「半渲染/营销外壳」守卫（按平台配置 `consoleMarkers` + `shellBodyChars`，现只有抖音/快手）：
//      这两个平台未登录时**原地渲染**登录/营销页（实测抖音 511 字、快手 456 字），而真后台页正文上万字且带导航词
//      （快手实测 10915 字、特征词 6/6）⇒ **正文很短 + 一个后台特征词都没有 = 外壳，判未登录**；
//      特征词同时是逃生门：刚开通、零作品的控制台正文也短，但导航词在，照样放行。
//   ② 凭证层 credentialCookies：auth-cookies.json 里该平台的**认证态关键 Cookie** 至少存在一个
//      （读实时 Cookie，走 CDP，比 Cookies 库文件权威且无写入延迟）。这是 0915 审计立的规矩
//      ——判据要有「验证过的登录凭证」支撑（见 auth-cookies.json 的 _rule ④）。
//      平台若「登录态本就不落在 Cookie 里」（一点号；视频号实测也在 localStorage）→ 本层跳过。
//
// ⚠ 为什么两层缺一不可：抖音那 428 字的营销外壳 readyState=complete、长度也过阈值，
//   只靠页面层堵不住（所以必须有凭证层）；而只靠 Cookie 层又会在「平台不落 Cookie / Cookie 读不到」
//   时误伤真登录态（所以页面层照旧，且 Cookie 读失败一律**不阻断**）。
//
// 用法：const { detectLogin, judgeLoggedIn } = require('./lib/detect-login');
//   detectLogin(page, pf)                 —— 只看页面（runAuth 的过程中检查也用得上）
//   judgeLoggedIn(page, platform, pf)     —— 页面 + 凭证，落库/翻卡片一律用这个
const fs = require('fs');
const path = require('path');

const COOKIE_CFG = path.join(__dirname, '..', 'auth-cookies.json');
// 正文少于此长度就不作已登录结论：页面刚起的「营销外壳」态（实测抖音 0–442 字）会被这条挡掉一部分，
// 但它不是万能药（428 字也过阈值）——真正的兜底是凭证层。
const MIN_BODY_CHARS = 200;

let _cfgCache = null;
function loadCookieCfg() {
  if (_cfgCache) return _cfgCache;
  try {
    const raw = JSON.parse(fs.readFileSync(COOKIE_CFG, 'utf8'));
    _cfgCache = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')));
  } catch (e) {
    _cfgCache = {};
  }
  return _cfgCache;
}
function reloadCookieCfg() { _cfgCache = null; return loadCookieCfg(); }

// ---------- 页面层（纯只读：绝不 goto/reload，避免打断用户正在输入的密码） ----------
async function detectLogin(page, pf) {
  let url = '';
  try { url = page.url(); } catch (_) { return { ok: false, url: 'page-closed', why: 'page-closed' }; }

  // 0) 域名守卫：页面不在平台域名上（about:blank / 空页 / 别的站点）一律视为未登录，
  //    防止「空页面无登录字样」被下面的禁词兜底误判成已授权
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || u.hostname === 'blank') return { ok: false, url, why: 'off-platform' };
    const home = new URL(pf.homeUrl);
    const homeHost = home.hostname.replace(/^www\./, '');
    if (!u.hostname.endsWith(homeHost)) return { ok: false, url, why: 'off-platform' };
  } catch (_) { return { ok: false, url, why: 'bad-url' }; }

  // 1a) 强登出文案优先于一切 URL/选择器判据（1028）：
  //     公众号被踢回 cgi-bin/home 时 URL 仍是「已登录」页面，正文却写着
  //     「登录超时，请重新登录」——只看 URL 会判已登录（实测 2026-10-28）。
  //     只认明确的失会话短语，不把帮助文档里的「重新登录」当掉线。
  let logoutWords = false;
  try {
    logoutWords = await page.evaluate(() => {
      // 只看页首：正文里的帮助文章/公告也可能出现这些词，别把真登录态误判成掉线。
      const t = ((document.body && document.body.innerText) || '').slice(0, 1500);
      return /登录超时|登录已过期|会话已过期|登录状态已失效|登录失效[，,]?\s*请重新登录/.test(t);
    });
  } catch (_) {}
  if (logoutWords) return { ok: false, url, why: 'login-timeout-words' };

  // 1) URL 命中「已登录」特征 → 成功
  if (pf.authUrlRegex && pf.authUrlRegex.test(url)) return { ok: true, url, why: 'auth-url' };

  // 2) URL 命中「仍在登录页」特征 → 未登录（继续等待）
  if (pf.unauthUrlRegex && pf.unauthUrlRegex.test(url)) return { ok: false, url, why: 'auth-page-url' };

  // 3) 页面元素检测成功选择器（1028：必须**可见**才算；选择器查不动/不可见就往下走，不当作已登录）
  //    实测：搜狐未登录首页的 .icon-user 是 0×0 隐藏图标，旧写法 count>0 就把游客态判成「页面已登录」，
  //    再被凭证层拦下后卡片显示「页面像已登录但读不到凭证」——根因就在这一步。
  try {
    const loc = page.locator(pf.successSelector).first();
    const found = await loc.count().catch(() => 0);
    if (found > 0 && await loc.isVisible().catch(() => false)) return { ok: true, url, why: 'success-selector' };
  } catch (_) {}

  // 4) 平台域名下 + 正文**确认已渲染完**且无登录禁词 → 视为已登录
  //    ⚠ 0916 收紧：旧写法三条失败路径全都放行（正文空 / 抛错 / 没配禁词），等于「读不到 = 已登录」。
  let probe = null;
  try {
    probe = await page.evaluate((opt) => {
      const b = document.body;
      const full = (b && b.innerText) || '';
      const head = full.slice(0, 1000);
      return {
        len: head.length,
        totalLen: full.length,
        ready: document.readyState,
        hit: (opt.words || []).some((w) => head.includes(w)),
        marked: (opt.markers || []).some((w) => full.includes(w)),
      };
    }, { words: pf.forbiddenWords, markers: pf.consoleMarkers || [] });
  } catch (e) {
    // 执行上下文被导航销毁 / 页面正在关闭……读不到正文就没有证据，按未登录处理（继续等下一轮）
    return { ok: false, url, why: 'body-unreadable' };
  }
  if (!probe || probe.ready !== 'complete') return { ok: false, url, why: 'body-not-rendered' };
  if (!(pf.forbiddenWords && pf.forbiddenWords.length)) return { ok: false, url, why: 'no-forbidden-words-config' };
  if (probe.len < MIN_BODY_CHARS) return { ok: false, url, why: 'body-too-short:' + probe.len };
  if (probe.hit) return { ok: false, url, why: 'login-words-found' };

  // 4b) 0916b「半渲染/营销外壳」守卫（按平台配置，现只有抖音/快手）：
  //   未登录时这两个平台**不跳转**、原地渲染登录/营销页，于是「没有登录字样」几乎等同于「已登录」——
  //   实测正文特征：抖音外壳 511 字、快手营销页 456 字；而真后台页（同一批 后台结果核查页）正文上万字
  //   且带导航词（快手实测 10915 字、命中 6/6 特征词）。所以：**正文很短 + 一个后台特征词都没有 → 判未登录**。
  //   逃生门 = 特征词：刚开通、零作品的控制台正文也短，但导航词在，照样放行（不会被误伤）。
  const markers = pf.consoleMarkers || [];
  const shellLimit = Number(pf.shellBodyChars || 0);
  if (shellLimit > 0 && markers.length && !probe.marked && probe.totalLen < shellLimit) {
    return { ok: false, url, why: 'console-shell:' + probe.totalLen };
  }
  return { ok: true, url, why: 'no-login-words' };
}

// ---------- 凭证层（读实时 Cookie，走 CDP） ----------
// 返回值 checked=false 表示**本层无法作证**（平台不落 Cookie / 没配名单 / 读失败）→ 不阻断，
// checked=true 时 ok 才是硬结论。
// 1020 立（用户批准）：凭证层改「两读」——首读 0 命中时先重新导航 warm-up、隔几秒再读一次。
//   起因＝1020 06:31/06:35 两次快测对 示例企业A×weixin 报 `no-credential-cookie`（7 项凭证 Cookie 全空），
//   而 09:40 同一道预检复跑＝7/7 `ok:true`、当天并没有人重新扫码 ⇒ **首读为空不等于没登录**。
//   机制：`slave_sid / slave_user / data_ticket` 这类是**会话级 Cookie**（只活在实例内存里，实例被
//   `recycleDefault` 回收即失），冷启动后要靠平台在页面加载时用持久 Cookie 重新签发；读得太早就什么都没有。
// ⚠ warm-up 会重新导航，所以**只允许静默快测路径开**（调用方显式传 warmRetry:true）；
//   runAuth 那条路窗口里可能正有人输密码/扫码，页面层「纯只读、绝不 goto/reload」的不变量照样适用。
// ⚠ 分流判据：两次都空时，用「罐子总量」区分两种病——
//   jarEmpty=true（罐子整个是空的）＝实例/profile 没挂上或起的是新实例，**不是**要人扫码；
//   jarEmpty=false（有别的 Cookie、就是没凭证）＝才真是「请重新授权」。
//   这条分流的意义＝别再让"读不到"和"真掉了"共用一句「请重新授权」，两者处置动作完全不同。
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function _pickCredentials(cookies, names, domains) {
  const domainOk = (h) => {
    const host = String(h || '').toLowerCase().replace(/^\./, '');
    return domains.some((d) => host === d || host.endsWith('.' + d));
  };
  return cookies.filter((c) => names.includes(c.name) && domainOk(c.domain));
}

// ---------- 凭证层（读实时 Cookie，走 CDP） ----------
// 返回值 checked=false 表示**本层无法作证**（平台不落 Cookie / 没配名单 / 读失败）→ 不阻断，
// checked=true 时 ok 才是硬结论。
// opts: { warmRetry:boolean, warmupMs:number }  —— warmRetry 才允许重新导航（默认关，保 runAuth 只读不变量）
async function credentialCookies(page, platform, pf, opts) {
  const o = opts || {};
  const spec = loadCookieCfg()[platform] || {};
  const names = Array.isArray(spec.cookies) ? spec.cookies : [];
  const domains = (Array.isArray(spec.domains) ? spec.domains : []).map((d) => String(d).toLowerCase());
  if (spec.cookieGate === false) return { checked: false, reason: 'platform-not-cookie-based' };
  if (!names.length || !domains.length) return { checked: false, reason: 'no-cookie-list' };

  // 读一次实时 Cookie：undefined=读失败（不阻断）、null=返回的不是数组（不阻断）、数组=正常
  const readOnce = async () => {
    try {
      const ctx = page.context();
      const c = await ctx.cookies();          // 现场实例的实时 Cookie（含会话级），无落盘延迟
      return Array.isArray(c) ? c : null;
    } catch (e) {
      return undefined;                        // 读失败 ≠ 没有凭证：绝不因为读不到就把真登录态判死
    }
  };

  const first = await readOnce();
  if (first === undefined) return { checked: false, reason: 'read-failed' };
  if (first === null) return { checked: false, reason: 'read-empty' };

  let hit = _pickCredentials(first, names, domains);
  if (hit.length) {
    return { checked: true, ok: true, found: hit.map((c) => c.name + '@' + c.domain), wanted: names, attempts: 1 };
  }

  // 首读 0 命中：不开 warmRetry 就照旧一次定论（runAuth 走这条，绝不重导航）
  if (!o.warmRetry) {
    return { checked: true, ok: false, found: [], wanted: names, attempts: 1, jarEmpty: first.length === 0 };
  }

  try { await page.goto(pf.warmupUrl || pf.homeUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }); } catch (_) {}
  await sleep(typeof o.warmupMs === 'number' ? o.warmupMs : (typeof pf.warmupMs === 'number' ? pf.warmupMs : 6000));
  const second = await readOnce();
  if (second === undefined || second === null) {
    // warm-up 后读不动了（实例被回收等）→ 本层不作证，交回页面层结论，不判死真登录态
    return { checked: false, reason: 'read-failed-after-warmup', attempts: 2, firstTotal: first.length };
  }
  const hit2 = _pickCredentials(second, names, domains);
  if (hit2.length) {
    return {
      checked: true, ok: true, wanted: names, attempts: 2,
      found: hit2.map((c) => c.name + '@' + c.domain),
      reissuedAfterWarmup: true, firstTotal: first.length,
    };
  }
  return {
    checked: true, ok: false, found: [], wanted: names, attempts: 2,
    jarEmpty: second.length === 0, firstTotal: first.length, secondTotal: second.length,
  };
}

// ---------- 组合判据：落库/翻卡片一律用它 ----------
// opts 透传给凭证层（静默快测传 { warmRetry: true }；runAuth 不传＝保持只读）
async function judgeLoggedIn(page, platform, pf, opts) {
  const pageR = await detectLogin(page, pf);
  if (!pageR.ok) return { ...pageR, cookie: null };
  const ck = await credentialCookies(page, platform, pf, opts);
  if (ck.checked && !ck.ok) {
    // 1020 分流：罐子整个空 ≠ 凭证缺失，两句文案与处置动作完全不同
    return { ok: false, url: pageR.url, why: ck.jarEmpty ? 'cookie-jar-empty' : 'no-credential-cookie', cookie: ck };
  }
  const tail = ck.reissuedAfterWarmup ? ':reissued-after-warmup' : '';
  return { ok: true, url: pageR.url, why: pageR.why + '+cookie:' + (ck.checked ? 'ok' : 'skipped') + tail, cookie: ck };
}

module.exports = { detectLogin, credentialCookies, judgeLoggedIn, loadCookieCfg, reloadCookieCfg, MIN_BODY_CHARS };
