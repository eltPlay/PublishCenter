// session-state.js —— 「这个平台的登录态是否依赖 Chrome 实例存活」的**现场判据**
//
// 为什么要它（0915 用户定「让代码自己判断吧」）：
//   顺企此前被硬编码进「保守不关 / 不抢占」名单（lib/idle-close.js 与 scripts/open-platform.js 的
//   MEMORY_SESSION），理由写的是「内存会话、杀了实例要重新扫码」。0915 实测把这个理由证伪了——
//   它其实靠 **uid + user_token 两个 7 天持久 Cookie**，实例没在运行时重新拉起照样是登录态。
//   但当时还有一处没验证：**我方自动授权流程（9876 里那次扫码/滑块登录）会不会也写入这两个 token**
//   （0904 那次授权后 profile 只剩匿名 PHPSESSID）。于是名单没敢摘，只留了一句「下次授权后复查」的人工备忘。
//   与其留备忘（人一定会忘），不如让代码在**做决定的那一刻**现场读一次实例的 Cookie：
//     · 该平台在 auth-cookies.json 里声明的**绑定 Cookie** 都在，且**都是持久 Cookie**（非 session、有到期时间）
//       → 登录态不随实例消失 → 可以回收/重启（按普通 cookie 型平台处理）；
//     · 读不到 / 缺 cookie / 是会话级 → **保守照旧**（宁可不关，也不要关掉一个关了就要人工重授权的会话）。
//
// ⚠ 绑定 Cookie 清单只从 auth-cookies.json 读（与 9876 卡片同源，改一处两边都变），别在这里另写一份名单。
// ⚠ 本模块的 GATED 与 idle-close 的 MEMORY_SESSION 必须一致——回归测试 `scripts/test-session-state.js`
//   会断言两者集合相等（防止「名单在这边摘了、那边忘了摘」这类漂移）。
const fs = require('fs');
const path = require('path');
const cdp = require('./cdp');

// 需要现场判定的平台（＝此前被硬编码保守对待的那些）
const GATED = ['shunqi'];

const CFG_FILE = path.join(__dirname, '..', 'auth-manager', 'auth-cookies.json');
let cfgCache = null;

function loadCfg(force) {
  if (cfgCache && !force) return cfgCache;
  try { cfgCache = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); }
  catch (_) { cfgCache = {}; }
  return cfgCache;
}
function reload() { cfgCache = null; return loadCfg(true); }

// 该平台的绑定 Cookie 清单（auth-cookies.json：{domains:[], cookies:[], ...}）
function bindingFor(platform) {
  const e = loadCfg()[platform];
  if (!e) return null;
  return { names: e.cookies || [], domains: (e.domains || []).map((d) => String(d).toLowerCase()) };
}

function domainOk(host, domains) {
  const h = String(host || '').toLowerCase().replace(/^\./, '');
  return domains.some((d) => h === d || h.endsWith('.' + d));
}

// 纯函数：给一份 Cookie 列表 + 绑定清单，判断「登录态是否由持久 Cookie 承载」
//   返回 { ok: true|false|null, reason, hit }
//   ok=null 表示**判不了**（读不到 / 没清单）→ 调用方必须按保守处理
function judge(cookies, binding, now) {
  const t = now || Date.now();
  if (!Array.isArray(cookies)) return { ok: null, reason: '读不到实例的 Cookie（连不上 CDP 或调用失败）', hit: [] };
  if (!binding || !binding.names.length) return { ok: null, reason: '该平台在 auth-cookies.json 里没有绑定 Cookie 清单', hit: [] };
  const hit = cookies.filter((c) => binding.names.includes(c.name) && domainOk(c.domain, binding.domains));
  const missing = binding.names.filter((n) => !hit.some((c) => c.name === n));
  if (missing.length) return { ok: false, reason: '实例里没有这些绑定 Cookie：' + missing.join('/'), hit };
  // 全是持久 Cookie（带到期时间且未过期）才算「不依赖实例存活」；会话级（session=true 或 expires=0）不算
  const sess = hit.filter((c) => c.session || !(c.expires > t));
  if (sess.length) return { ok: false, reason: '绑定 Cookie 是会话级/已过期：' + sess.map((c) => c.name).join('/'), hit };
  return { ok: true, reason: '绑定 Cookie 均为持久 Cookie（' + hit.map((c) => c.name).join('/') + '）→ 登录态不依赖实例存活', hit };
}

// 现场读一次实例 Cookie 再判定；任何异常都落回 ok=null（保守）
async function probe(port, platform, opts) {
  let cookies = null;
  try { cookies = await cdp.getCookies(port, opts); }
  catch (e) { return { ok: null, reason: '读实例 Cookie 失败：' + String(e.message).slice(0, 60), hit: [] }; }
  return judge(cookies, bindingFor(platform));
}

module.exports = { GATED, judge, bindingFor, probe, loadCfg, reload, domainOk };
