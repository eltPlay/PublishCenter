/**
 * sites/official-site/lib/session.js —— 云速成建站（ac.hz.cqstream.com）会话层
 *
 * 只干"登录态"这件事：自管 Cookie jar（按域隔离）、HTTP 客户端、门户/站点后台会话建立、
 * 图形验证码登录流程。站点业务（传图/建稿/整站发布）在 ../publish.js，人工过验证码在 ../browser-login.js。
 *
 * ⚠ 三条踩过的硬约束（改这里之前先读）：
 *   1) **必须先门户、后站点域**：站点后台在未登录时会 302 到门户登录页，那个响应会下发一个
 *      已过期的 acUser，等于把门户登录态清掉。所以任何碰站点域的动作都要排在 followAdminEntry() 之后。
 *   2) **Cookie jar 必须按域隔离**：门户与站点后台会发同名 Cookie（SiteStamp/SCD.AUTH/LoggedInToken/
 *      Scd.customer），站点域给未登录请求回 NoCookie 清空值，扁平 {名字:值} 的 jar 会覆盖门户令牌。
 *   3) **拼 headers 不能用 Object.assign({headers}, opts)**：opts.headers 会把拼好的 Cookie 整段顶掉，
 *      现象是"登录了却一直说未登录"。
 */
const fs = require('fs');
const path = require('path');

const UA_DEFAULT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/203.0.113.10 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createSession(opts) {
  const cfg = opts.cfg;
  const root = opts.root;
  const log = opts.log || (() => {});
  const abs = (p) => (path.isAbsolute(p) ? p : path.join(root, p));

  const LOGIN_HOST = cfg.loginBase || ('http://' + cfg.siteHost);
  const SITE_HOST = 'http://' + cfg.siteHost;
  const JAR_FILE = path.join(abs(cfg.outDir), 'cookies.json');
  const UA_FILE = path.join(abs(cfg.outDir), 'user-agent.txt');

  let jar = [];   // [{name, value, domain, path, expires}]
  let ua = UA_DEFAULT;

  function loadJar() {
    try {
      const raw = JSON.parse(fs.readFileSync(JAR_FILE, 'utf8'));
      jar = Array.isArray(raw) ? raw : (Array.isArray(raw.cookies) ? raw.cookies : []);
    } catch (e) { jar = []; }
    try { const t = fs.readFileSync(UA_FILE, 'utf8').trim(); if (t) ua = t; } catch (e) {}
  }
  function saveJar() {
    fs.mkdirSync(path.dirname(JAR_FILE), { recursive: true });
    fs.writeFileSync(JAR_FILE, JSON.stringify(jar, null, 2), 'utf8');
    fs.writeFileSync(UA_FILE, ua, 'utf8');
  }
  /** browser-login.js 导出浏览器 Cookie 后调它写盘（保证两处格式一致） */
  function importCookies(cookies, userAgent) {
    jar = (cookies || [])
      .filter((c) => /cqstream|weizhan|clouddream/i.test(c.domain || ''))
      .map((c) => ({
        name: c.name, value: c.value, domain: c.domain, path: c.path || '/',
        expires: c.expires && c.expires > 0 ? c.expires : 0,
      }));
    if (userAgent) ua = userAgent;
    saveJar();
    return jar.length;
  }

  function domainMatch(host, domain) {
    if (!domain) return false;
    const h = host.toLowerCase(), d = domain.toLowerCase();
    return d.startsWith('.') ? (h === d.slice(1) || h.endsWith(d)) : h === d;
  }
  function cookieHeader(host) {
    const now = Date.now() / 1000;
    return jar.filter((c) => domainMatch(host, c.domain) && (!c.expires || c.expires > now))
      .map((c) => c.name + '=' + c.value).join('; ');
  }
  function absorb(res, host) {
    const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const line of raw) {
      const parts = line.split(';');
      const kv = parts.shift() || '';
      const i = kv.indexOf('=');
      if (i <= 0) continue;
      const name = kv.slice(0, i).trim();
      const value = kv.slice(i + 1).trim();
      let domain = host, expires = 0;
      for (const p of parts) {
        const s = p.trim();
        const eq = s.indexOf('=');
        const k = (eq < 0 ? s : s.slice(0, eq)).trim().toLowerCase();
        const v = eq < 0 ? '' : s.slice(eq + 1).trim();
        if (k === 'domain' && v) domain = v.replace(/^\.?/, '.');
        else if (k === 'max-age' && v === '0') expires = 1;
        else if (k === 'expires' && v) { const t = Date.parse(v); if (!isNaN(t)) expires = t / 1000; }
      }
      jar = jar.filter((c) => !(c.name === name && c.domain === domain));
      if (expires && expires <= Date.now() / 1000 + 1) continue;   // 已过期/被清空 → 不存
      if (/^NoCookie$/i.test(value)) continue;
      jar.push({ name, value, domain, path: '/', expires });
    }
  }

  async function http(url, o = {}) {
    const host = new URL(url).hostname;
    const headers = Object.assign({ 'User-Agent': ua, 'Accept-Language': 'zh-CN,zh;q=0.9' }, o.headers || {});
    const ck = cookieHeader(host);
    if (ck) headers.Cookie = ck;
    const init = Object.assign({}, o, { redirect: 'manual', headers });
    const res = await fetch(url, init);
    absorb(res, host);
    return res;
  }
  async function httpFollow(url, o = {}) {
    let res = await http(url, o);
    for (let i = 0; i < 5 && res.status >= 300 && res.status < 400; i++) {
      const loc = res.headers.get('location');
      if (!loc) break;
      res = await http(new URL(loc, url).href, o);
    }
    return res;
  }

  const isLoginPage = (u) => /\/login\//i.test(u || '') || /AdminLogin/i.test(u || '');

  /** 站点后台是否可访问（只看落地 URL 与标题：后台页面自带隐藏登录弹窗，按正文关键词判会误判） */
  async function checkAdmin() {
    const res = await httpFollow(SITE_HOST + cfg.newsListPath);
    const body = await res.text();
    const title = (body.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
    const wall = /AdminLogin|\/login\/index|\/Login\//i.test(res.url) || /登录\s*[-－]|会员中心 - 登录/.test(title);
    return { ok: !wall, url: res.url, status: res.status, title, hint: wall ? '被重定向到后台登录页' : '已在后台' };
  }

  /** 门户侧：POST /home/GetProductOrders 拿会员中心状态与站点列表 */
  async function portalState() {
    const res = await http(LOGIN_HOST + '/home/GetProductOrders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
      body: '',
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch (e) { return { loggedIn: false, raw: text.slice(0, 160), count: 0, site: null }; }
    const list = (json.Data && json.Data.WeZhanProducts) || [];
    return { loggedIn: !!json.IsLogin, count: list.length, site: list.find((x) => x && x.Url) || null, raw: text.slice(0, 160) };
  }

  /** 门户 →「管理站点」(tokened auto-login) → 站点后台会话 */
  async function followAdminEntry() {
    const p = await portalState();
    if (!p.loggedIn) return { ok: false, note: '门户会话无效（未登录）', raw: p.raw, cookies: jar.length };
    const site = p.site;
    if (!site) return { ok: false, note: '门户未返回可进入的站点（' + p.count + ' 条）' };
    log('站点：' + (site.ProductName || '') + '｜入口 ' + site.Url.slice(0, 100) + '…');
    const r2 = await httpFollow(site.Url);
    log('入口落地 ' + r2.url + ' (' + r2.status + ')');
    saveJar();
    return { ok: true, entry: site.Url, landing: r2.url, product: site.ProductName || '' };
  }

  /** 会话总检：门户优先（避免先碰站点域把门户登录态清掉），再站点后台 */
  async function ensureSession() {
    const p = await portalState();
    let entry = null;
    if (p.loggedIn) entry = await followAdminEntry();
    const admin = await checkAdmin();
    return { ok: admin.ok, portal: p.loggedIn, portalSites: p.count, entry, admin };
  }

  /**
   * 解图形验证码（agent 读图交接）。
   * ⚠ 服务端只认**最后取的那张**码；图是 4 位「数字+字母」扭曲彩图，读不准就让 agent 写 RETRY 换一张。
   * 验证码错不会锁号（锁号只由密码错触发）。
   */
  async function solveCaptcha() {
    const ansFile = abs(cfg.captchaAnswerFile);
    const capFile = abs(cfg.captchaFile);
    const maxRound = cfg.captchaRounds || 6;
    for (let round = 1; round <= maxRound; round++) {
      const vtime = String(Date.now() + round * 137);
      const r = await http(LOGIN_HOST + '/ResetPsw/GetGenerateValidCode?newVTime=' + vtime, { headers: { Accept: 'image/*,*/*;q=0.8' } });
      fs.writeFileSync(capFile, Buffer.from(await r.arrayBuffer()));
      if (fs.existsSync(ansFile)) fs.unlinkSync(ansFile);
      log('CAPTCHA_FILE ' + capFile + '（第 ' + round + '/' + maxRound + ' 轮，vtime=' + vtime + '）');
      log('把验证码写进 ' + ansFile + '（可多个候选，空格分隔）；看不清就写 RETRY 换一张');

      let raw = '';
      for (let i = 0; i < 300; i++) {
        await sleep(1000);
        if (fs.existsSync(ansFile)) { raw = fs.readFileSync(ansFile, 'utf8').trim(); if (raw) break; }
      }
      if (!raw) throw new Error('等待验证码答案超时（' + ansFile + '）');
      if (/^(RETRY|retry|换|重取|再来)$/i.test(raw)) { log('收到 RETRY，换一张'); continue; }

      const cands = raw.split(/[\s,，、]+/).filter(Boolean);
      log('候选 = ' + cands.join(' '));
      for (const c of cands) {
        const vr = await http(LOGIN_HOST + '/ResetPsw/CheckVerificationImgCode', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
          body: 'code=' + encodeURIComponent(c) + '&vtime=' + encodeURIComponent(vtime),
        });
        const t = (await vr.text()).replace(/\s+/g, ' ');
        const ok = /"IsSuccess"\s*:\s*true/i.test(t);
        log((ok ? '✅' : '❌') + ' 码=' + c + ' => ' + t.slice(0, 70));
        if (ok) return { code: c, vtime };
      }
      log('本轮候选全不过，自动换一张重来');
    }
    throw new Error('验证码连续 ' + maxRound + ' 轮未通过');
  }

  async function login() {
    if (!cfg.password) throw new Error('配置里 password 为空：请填 sites/official-site/config.json 的 password（账号 ' + cfg.account + '）');
    loadJar();
    jar = [];
    const cap = await solveCaptcha();
    const pwdB64 = Buffer.from(cfg.password, 'utf8').toString('base64');
    const body = new URLSearchParams({
      returnUrl: '', secondDomain: cfg.siteHost, username: cfg.account,
      isWezhanLogin: '1', pwd: pwdB64, code: cap.code, vtime: cap.vtime, check: pwdB64,
    }).toString();
    const lRes = await http(LOGIN_HOST + '/login/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
      body,
    });
    const text = await lRes.text();
    let json = {};
    try { json = JSON.parse(text); } catch (e) { throw new Error('登录响应非 JSON：' + text.slice(0, 200)); }
    const ok = json.IsSuccess && json.Data && (json.Data.isSuccess !== false);
    log('登录响应 IsSuccess=' + json.IsSuccess + ' msg=' + (json.Message || ''));
    if (!ok) throw new Error('登录失败：' + (json.Message || JSON.stringify(json).slice(0, 200)));
    // 必须再打开一次门户首页：ASP.NET_SessionId 是那次页面加载才下发的，少了它门户接口回 IsLogin:false
    const home = (json.Data && json.Data.href) || (LOGIN_HOST + '/home/index');
    const homeRes = await httpFollow(home);
    log('门户首页 ' + homeRes.url + ' (' + homeRes.status + ') 会话已建立');
    saveJar();
    const entry = await followAdminEntry();
    const st = await checkAdmin();
    saveJar();
    if (!st.ok) throw new Error('登录成功但站点后台仍不可访问（入口 ' + JSON.stringify(entry) + '）：' + JSON.stringify(st));
    log('LOGIN_OK ' + st.url);
    return Object.assign(st, { entry: entry.landing, product: entry.product });
  }

  return {
    LOGIN_HOST, SITE_HOST, JAR_FILE, abs,
    loadJar, saveJar, importCookies, cookieHeader,
    http, httpFollow, isLoginPage,
    checkAdmin, portalState, followAdminEntry, ensureSession,
    solveCaptcha, login,
    get jar() { return jar; }, get ua() { return ua; },
  };
}

module.exports = { createSession, UA_DEFAULT };
