// cdp.js —— 极轻量 CDP 直连（Node 内置 WebSocket，不依赖 playwright、不建页面、不改窗口）
//
// 用途：只需要「问一句 / 关一下」的场景——查 Cookie 到期（session-expiry.js）、
// 看实例里有没有活页面、空闲回收时优雅关闭实例（idle-close.js）。
// 走浏览器级 endpoint（/json/version 的 webSocketDebuggerUrl），全程只读 + 一条 close，
// 不会像 connectOverCDP 那样给实例添上下文/页面（0912 教训：别惊动正在干活的实例）。
const DEFAULT_HTTP_MS = 1500;
const DEFAULT_CMD_MS = 5000;

function httpJson(url, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('http timeout')), ms || DEFAULT_HTTP_MS);
    fetch(url).then((r) => r.json()).then((j) => { clearTimeout(t); resolve(j); },
      (e) => { clearTimeout(t); reject(e); });
  });
}

// 连实例：返回 { send, close }；连不上就抛（调用方自己 catch）
async function open(port, opts) {
  const o = opts || {};
  if (typeof WebSocket !== 'function') throw new Error('本机 Node 无内置 WebSocket（需 Node ≥ 22）');
  const ver = await httpJson(`http://127.0.0.1:${port}/json/version`, o.httpMs);
  if (!ver || !ver.webSocketDebuggerUrl) throw new Error('该端口不是可调试的 Chrome 实例');
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ws open timeout')), o.httpMs || DEFAULT_HTTP_MS);
    ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
    ws.addEventListener('error', () => { clearTimeout(t); reject(new Error('ws error')); });
  });
  let id = 0;
  const send = (method, params, ms) => new Promise((resolve, reject) => {
    const myId = ++id;
    const onMsg = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (_) { return; }
      if (m.id !== myId) return;
      ws.removeEventListener('message', onMsg);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id: myId, method, params: params || {} }));
    setTimeout(() => { ws.removeEventListener('message', onMsg); reject(new Error('cdp timeout ' + method)); }, ms || DEFAULT_CMD_MS);
  });
  const close = () => { try { ws.close(); } catch (_) {} };
  return { send, close, browser: ver.Browser };
}

// 实例里的页面列表（含 url/title）；用于「有没有人在页面上干活」的判断
async function listPages(port, opts) {
  const c = await open(port, opts);
  try {
    const r = await c.send('Target.getTargets');
    return (r.targetInfos || []).filter((t) => t.type === 'page')
      .map((t) => ({ url: t.url || '', title: t.title || '' }));
  } finally { c.close(); }
}

// 优雅关实例（AGENTS.md 定论：playwright 的 browser.close() 只断连接不杀 Chrome，必须走 CDP Browser.close）
async function closeBrowser(port, opts) {
  const c = await open(port, opts);
  try { await c.send('Browser.close', {}, 3000); } catch (_) { /* 进程可能已退出，忽略 */ }
  finally { c.close(); }
}

// 实例里的 Cookie 列表（只读）。用于「这个实例的登录态到底是什么形态」的现场判定——
// 例如 lib/session-state.js 判断某平台的登录态是否依赖实例存活（有持久 token 就能安全回收实例）。
async function getCookies(port, opts) {
  const c = await open(port, opts);
  try {
    const r = await c.send('Storage.getCookies', {});
    // ⚠ 实测（Chrome 152）：CDP 的 Cookie 对象里没有 creationTime；session=true 表示会话级（关窗即丢）
    return (r.cookies || []).map((k) => ({
      name: k.name, domain: k.domain,
      expires: k.expires > 0 ? Math.round(k.expires * 1000) : 0,
      session: !!k.session, httpOnly: !!k.httpOnly, secure: !!k.secure,
    }));
  } finally { c.close(); }
}

module.exports = { open, listPages, closeBrowser, getCookies, httpJson };
