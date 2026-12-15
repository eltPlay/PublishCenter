// session-expiry.js —— 9876 卡片「预计到期」的数据层：读登录态 Cookie 的**真实**到期时间。
//
// 两条读法（互补，两条都经过实测）：
//   ① python ../scripts/session-expiry.py 直读 profiles/<企业>/<平台>/Default/Network/Cookies
//      （Chromium 的 expires_utc 是明文列 → 不解密也能拿到到期时间）
//   ② 库被**活动实例独占锁住**时（发布中/实例常驻都会锁），用 CDP Storage.getCookies 问实例
//      —— 只读、不建页面、不影响发布；profile 被锁本身就说明该平台端口上的实例正是本企业这份 profile
//      （CDP 端口按平台固定分配，见 AGENTS.md「并发隔离」）。
//
// 结果写回 auth-state 的 session* 字段（不碰 lastCheck！卡片「最后检测」必须还是真检测时间），
// /api/status 只读这些字段拼 expiry 对象 → UI 只管显示。
// 缓存 60s：UI 每 5s 轮询 /api/status，不缓存就会每 5 秒 spawn 一次 python。
// 任何失败都不抛异常（读不到就不显示日期，绝不用编造的数字填空）。
//
// ===== 计算规则（2026-09-14 联网调研 + 本机实测后定）=====
//   预计到期 = min(① Cookie 声明到期, ② 会话建立/续期时间 + platforms.js 的 expectedDays)
//   ① 硬数据：auth-cookies.json 名单+domains 过滤后最小的 expires_utc（python 读库 / 库被锁时走 CDP）
//   ② 兜底上限：只在「有依据」时写（本机实测或可引用文档），无依据一律 null——宁缺勿造
//   ③ 可信窗 HORIZON_DAYS：剩余超过它就不给远期日期，改按「长效评估窗」LONGTERM_DAYS 评估
//     （用户 0914 定：声明到 2027 的这类只写「会话建立 + 14 天」，不写远期日期）。
//   ④ 检测回满窗 RESET_DAYS（用户 0921 定：「进度条快到期时检测一下，登录态还在就回满 7 天，
//     统一按这个口径」）：**任何平台**只要最近一次检测确认登录态还在（status=authorized 且有 lastCheck），
//     到期日就取 `min(Cookie 真实到期, 检测时刻 + 7 天)`——回满到 7 天窗口，之后真实倒扣，下次检测再回满。
//     上限只认**读到的 Cookie expires_utc**（平台自己声明的硬到期，读不到就不设上限）；
//     不认「会话建立 + expectedDays」那道估算窗——它是风控投影、不是硬事实，搜狐/公众号随访问续期时
//     会把刚检测通过的卡永远钉在「已到期」。
//     为什么统一：0918 那版只让「声明寿命 ≥14 天」的长效平台回满、其余走 3 天窗，结果是多数卡片检测
//     通过后进度条只回到 43%（3/7），跟「确认可用」这件事对不上。
//     ⚠ 旧口径已作废（0921 用户定）：「检测确认窗 VERIFY_DAYS=3」整条删除，不再有任何平台走 3 天；
//       0918 的「仅长效平台的 7 天滚动窗」并入本条，LONG_LIFE_MIN_DAYS / longLife 这档区分一并取消。
//     ⚠ 已知残留：读不到 Cookie 的平台（一点号/视频号/抖音）没有硬到期可挡，检测通过即显示 7 天，
//       而一点号实测 ≤3 天就掉——卡片是「此刻确认可用」不是「保证 7 天」，发布链路每篇开头仍会实测登录态。
//     ⚠ 没检测过（无 lastCheck）就不回满——没有「确认还在」的证据就不动日期。
//     ⚠ 会话建立时间 authAt 仍只能由 ①runAuth 登录成功 ②平台重新下发绑定 Cookie ③首次探测无条件
//       补一个 来更新，**不允许用检测时间改写**（那是把「验证过了」偷换成「刚登录」）。
//  为什么要有 ③：调研结论=平台声明的长寿命（百家号 BDUSS 400 天、知乎 z_c0 180 天、小红书 365 天）
//  只是 Cookie 的 Max-Age，**不等于**登录态一定活到那天——风控（异地/多设备/高频/新设备）会强制下线
//  （B站是唯一取到权威依据的：cookie_refresh.md 真实 Set-Cookie 证实 180 天且不自动滑动续期）。
//  反过来「几天就失效」的社区说法多出自高频抓取场景（MediaCrawler 给小红书配的 ttl 2h 是刷新调度
//  间隔、不是寿命）。本机实测：百家号已连续 23 天、CSDN 24 天、搜狐 22.8 天、头条 16.8 天、
//  公众号 13.9 天正常发布未掉线 → 给一个 90 天内的具体日期是有意义的，更远则没有。
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
// python 子进程锁 UTF-8（管道下 Python 会退回 ANSI 代码页 cp936，脚本打 ✅/⚠ 即 UnicodeEncodeError）
// —— 本文件更脆：runPython 靠「stdout 为空」判失败并往下个候选重试，编码崩掉＝静默拿不到到期时间。
const PY_UTF8_ENV = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
const store = require('./store');
const PLATFORMS = require('./platforms');
const ports = require('./ports');   // 0915: CDP 兜底要连「企业 × 平台」自己的端口
const cdp = require('../lib/cdp');   // 共享 CDP 直连（同 idle-close.js 用的一份）

const CFG_FILE = path.join(__dirname, 'auth-cookies.json');
const SCRIPT = path.join(__dirname, '..', 'scripts', 'session-expiry.py');
const CACHE_MS = 60000;
// 1102 J1：探测失败要退避。旧实现失败后把 lastProbe 归零 ⇒ UI 每 5 秒轮询就 spawn 一次 python，
// 而失败往往正是「python 缺了 / Cookie 库锁死」，越失败越 spawn，日志被刷满还拖慢 9876。
// 1→2→5 分钟（之后恒定 5 分钟）：第一次失败很快重试（多半是瞬时锁库），
// 连败就说明是环境问题，别再把机器拖垮。
const PROBE_BACKOFF_MIN = [1, 2, 5];
const backoffMs = (attempts) => PROBE_BACKOFF_MIN[Math.min(Math.max(attempts, 1) - 1, PROBE_BACKOFF_MIN.length - 1)] * 60000;

let cfgCache = null;
function loadCfg() {
  if (cfgCache) return cfgCache;
  try {
    const raw = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    cfgCache = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.startsWith('_')));
  } catch (e) {
    logLine('[登录态] ⚠ auth-cookies.json 读不到，预计到期不显示：' + e.message.slice(0, 80));
    cfgCache = {};
  }
  return cfgCache;
}

function domainOk(host, domains) {
  const h = String(host || '').toLowerCase().replace(/^\./, '');
  return domains.some((d) => h === d || h.endsWith('.' + d));
}

// 纯函数：从 Cookie 列表里挑出「最先失守」的那个（= 该平台登录态的瓶颈）
// cookies: [{name, domain, expires(ms,0=会话级), created(ms)}]
function pickBinding(platform, cookies) {
  const spec = loadCfg()[platform] || {};
  const listed = spec.cookies || [];
  const domains = (spec.domains || []).map((d) => String(d).toLowerCase());
  if (!listed.length) return { kind: 'none', reason: 'no-cookie-list' };
  const hit = (cookies || []).filter((c) => listed.includes(c.name) && domainOk(c.domain, domains));
  if (!hit.length) return { kind: 'none', reason: 'none-of-listed' };
  const dated = hit.filter((c) => c.expires > 0)
    .sort((a, b) => (a.expires - b.expires) || (listed.indexOf(a.name) - listed.indexOf(b.name)));
  if (!dated.length) {
    return { kind: 'session', createdAt: Math.max(...hit.map((c) => c.created || 0)) || null };
  }
  const b = dated[0];
  return {
    kind: 'cookie', cookie: b.name, cookieDomain: b.domain,
    createdAt: b.created || null, expiresAt: b.expires,
    ttlDays: b.created ? Math.round(((b.expires - b.created) / 86400000) * 10) / 10 : null,
  };
}

// ===== 读法① python 直读 Cookies 库 =====
function pythonCandidates() {
  const ws = path.resolve(__dirname, '..', '..');
  return [
    path.join(ws, 'runtime', 'python', 'python.exe'),
    path.join(ws, 'runtime', 'python', 'python'),
    'python',
  ];
}

function runPython(ent) {
  return new Promise((resolve) => {
    const pyCands = pythonCandidates().filter((p) => !path.isAbsolute(p) || fs.existsSync(p));
    const tryNext = (i) => {
      if (i >= pyCands.length) return resolve(null);
      execFile(pyCands[i], [SCRIPT, '--enterprise', ent],
        { encoding: 'utf8', timeout: 20000, maxBuffer: 8 << 20, windowsHide: true, env: PY_UTF8_ENV },
        (err, stdout) => {
          if (!stdout) return tryNext(i + 1);
          try { resolve(JSON.parse(stdout)); } catch (_) { tryNext(i + 1); }
        });
    };
    tryNext(0);
  });
}

// ===== 读法② CDP Storage.getCookies（走共享 lib/cdp.js，Node 内置 WebSocket、不依赖 playwright） =====
async function cdpCookieList(port) {
  const c = await cdp.open(port).catch(() => null);
  if (!c) return null;
  try {
    const r = await c.send('Storage.getCookies', {});
    // ⚠ 实测（Chrome 152）：CDP 的 Cookie 对象里**没有 creationTime**（只有 name/value/domain/path/
    // expires/size/httpOnly/secure/session/sameSite/priority/sourceScheme/sourcePort）→ 走 CDP 时
    // ttlDays 与 authAt 补不上，卡片工具提示里少一句「有效期 N 天」，到期日本身不受影响。
    return (r.cookies || []).map((ck) => ({
      name: ck.name, domain: ck.domain,
      expires: ck.expires > 0 ? Math.round(ck.expires * 1000) : 0,
      created: ck.creationTime ? Math.round(ck.creationTime * 1000) : 0,
    }));
  } catch (_) {
    return null;
  } finally { c.close(); }
}

// ===== 编排：探 + 回写 auth-state =====
const lastProbe = {};
const probing = {};
const probeFail = {};      // 1029 A5：连续失败计数；旧实现静默 return，卡片一直显示上次到期日
const probeFailFirst = {}; // 1102 J1：第一次失败的时刻（「读数 N 分钟未更新」的 N 从这算，不随后续重试刷新）
const nextProbeAt = {};    // 1102 J1：退避闸——下一次允许探测的时刻
// 0916：本条日志的去重改成**按最终打印的这句话**判。原来按 `平台=kind:expiresAt` 拼指纹，实际上：
//   ① 走 CDP 读到的 `expires` 是秒级浮点（`Math.round(ck.expires*1000)`），与直读 Cookies 库
//      （`expires_utc` 微秒 → 整数毫秒）可能差 1ms；② 平台的库会在「被活动实例独占 / 没被独占」
//      之间横跳（Chrome 只在读写时才攥着 Cookies 文件）。两条叠加 → 指纹每次都变，**同一句话每分钟
//      打一遍**（用户 0916 截图反馈「控制台很多重复、意义不明的几行文字」）。
// 现在只要与上次那行一字不差就不打；真变化（读到到期日的平台数变了）才打。顺手统一加时间戳——
// 本文件是独立模块，原来用裸 console.log，出来的行没有 [HH:MM:SS]、看着像外来噪音。
// ⚠ 时间戳取**本机时间**（server.js 的 log() 0916 已同步改成同一口径；原 `toISOString` 是 UTC，慢 8 小时）。
const lastLine = {};
function logLine(msg) {
  if (lastLine.msg === msg) return;
  lastLine.msg = msg;
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  console.log(`[${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}] ${msg}`);
}

// opts.probe / opts.now 只给夹具用（真实调用不传）：探测是外部进程，失败路径没法用真 python 稳定造。
async function refresh(ent, opts) {
  const force = !!(opts && opts.force);
  const nowFn = (opts && opts.now) || Date.now;
  const probe = (opts && opts.probe) || runPython;
  if (!ent || probing[ent]) return;
  if (!force && nextProbeAt[ent] && nowFn() < nextProbeAt[ent]) return;   // 1102 J1：失败退避
  if (!force && lastProbe[ent] && nowFn() - lastProbe[ent] < CACHE_MS) return;
  probing[ent] = true;
  lastProbe[ent] = nowFn();
  try {
    const res = await probe(ent);
    if (!res || !res.platforms) {
      const n = (probeFail[ent] || 0) + 1;
      probeFail[ent] = n;
      if (!probeFailFirst[ent]) probeFailFirst[ent] = nowFn();
      nextProbeAt[ent] = nowFn() + backoffMs(n);
      if (n === 1 || n % 10 === 0) {
        logLine(`[登录态] ${ent}：到期日探测连续失败 ${n} 次（python 缺失/输出非 JSON/Cookie 库不可读）——卡片显示的是上次结果，不是当前值；${Math.round(backoffMs(n) / 60000)} 分钟后重试`);
      }
      // 每次失败都落盘（退避后最多 1 次/分钟）：卡片靠 failedAt 说「读数 N 分钟未更新」，
      // 只记第 1 次与第 10 次会让页面上的 N 停在第 1 次、与实际重试进度对不上。
      try {
        const st = store.loadState(ent);
        st._sessionProbe = { failedAt: probeFailFirst[ent], lastFailedAt: nowFn(), attempts: n };
        store.saveState(ent, st);
      } catch (_) { /* 探测失败不能把 9876 弄挂 */ }
      return;
    }
    probeFail[ent] = 0;
    delete probeFailFirst[ent];
    delete nextProbeAt[ent];
    const plats = res.platforms;
    // 库被活动实例锁住的平台 → CDP 兜底
    const locked = Object.entries(plats).filter(([, r]) => r.status === 'locked');
    await Promise.all(locked.map(async ([k, r]) => {
      const pf = PLATFORMS[k];
      if (!pf || !pf.portBase) { r.source = 'locked'; return; }
      // 0915：CDP 兜底要连「该企业 × 该平台」自己的端口（端口唯一来源 auth-manager/ports.js）
      let sport = null;
      try { sport = ports.portFor(ent, k); } catch (_) { r.source = 'locked'; return; }
      const ck = await cdpCookieList(sport).catch(() => null);
      if (!ck) { r.source = 'locked'; return; }
      Object.assign(r, pickBinding(k, ck), { status: 'ok', source: 'cdp' });
    }));
    if (!store.loadEnterprises().list.includes(ent)) return;
    const prev = store.loadState(ent);
    if (prev._sessionProbe) {
      // 探测恢复：清掉失败标记，卡片不必再提示「N 分钟未更新」
      delete prev._sessionProbe;
      try { store.saveState(ent, prev); } catch (_) {}
    }
    let ok = 0, cdp = 0, sess = 0;
    for (const [k, r] of Object.entries(plats)) {
      const cur = prev[k] || {};
      const patch = {
        sessionKind: r.kind === 'cookie' ? 'cookie'
          : r.kind === 'session' ? 'session'
            : (r.status === 'locked' ? 'locked' : 'none'),
        sessionProbedAt: Date.now(),
        sessionSource: r.source || 'file',
      };
      if (r.kind === 'cookie') {
        patch.sessionExpiresAt = r.expiresAt;
        patch.sessionCookie = r.cookie || null;
        patch.sessionTtlDays = r.ttlDays || null;
        ok++;
      } else if (r.kind === 'session') {
        sess++;
        patch.sessionExpiresAt = null;
        patch.sessionCookie = null;
        patch.sessionTtlDays = null;
      }
      // 1012（客户机头条踩坑）：库读到了、但清单里一个凭证都没有＝这台 profile 确实没有登录态。
      // 以前这种情况只把 sessionKind 写成 none，上一次的 sessionCookie/到期日却留在登记簿里，
      // 于是 view() 继续报「已授权 + 预计到期 X」、任务书预检③也照过，直到发布器实测才崩。
      // 所以：读到凭证就清标记；确认零凭证就把到期字段一并清空并打 noCredential。
      // reason='no-cookie-list'/'missing'/locked 不打标记（没清单或读不到 ≠ 没登录态，宁缺勿造）。
      if (r.kind === 'cookie' || r.kind === 'session') {
        patch.noCredential = false;
      } else if (r.reason === 'none-of-listed') {
        patch.noCredential = true;
        patch.sessionExpiresAt = null;
        patch.sessionCookie = null;
        patch.sessionTtlDays = null;
      } else if (r.reason === 'cookie-gate-off' || r.reason === 'no-cookie-list') {
        // 这家本来就不靠 Cookie 作证（视频号/一点号）⇒ 无从判零凭证，更要清掉误打的标记
        patch.noCredential = false;
      }
      // 会话建立/续期时间：runAuth 落的是精确值；这里只补更晚的 Cookie 写入时间（近似）
      if (r.createdAt && r.createdAt > (cur.authAt || 0)) {
        patch.authAt = r.createdAt;
        patch.authAtApprox = true;
      } else if (!cur.authAt && r.status === 'ok' && r.kind === 'cookie') {
        // 读不到 Cookie 写入时间（走 CDP 的实例没有 creationTime）→ 以首次探测时刻为锚，落库一次后不再变动。
        // ⚠ 只在「还没有值」时补：若每次探测都更新它，「预计到期」就会随每次「检测」往后滑
        //   （0914 用户明确否掉的行为，等同退回旧口径）。
        patch.authAt = Date.now();
        patch.authAtApprox = true;
      }
      if (r.source === 'cdp') cdp++;
      store.setPlatformState(ent, k, patch);
    }
    // 只在**这句话与上次不同**时打一行（探测每 60 秒跑一次；去重口径见文件上方 lastLine 注释）
    const total = Object.keys(plats).length;
    const bits = [`${ok}/${total} 个平台读到 Cookie 到期日`];
    if (sess) bits.push(`${sess} 个只有会话级登录态`);
    if (cdp) bits.push(`${cdp} 个经运行中的实例读取`);
    logLine(`[登录态] ${ent}：` + bits.join('，'));
  } catch (e) {
    lastProbe[ent] = 0;
    logLine('[登录态] ⚠ 探测异常（不影响发布）：' + String(e && e.message).slice(0, 100));
  } finally {
    probing[ent] = false;
  }
}

// ===== /api/status 用：拼卡片要的 expiry 对象（只读缓存，不触发探测） =====
const HORIZON_DAYS = 90;    // 可信窗：超过它不给远期日期（理由见文件头「计算规则」）
const LONGTERM_DAYS = 14;   // 长效登录态的统一评估窗（用户 0914 定：只写 14 天，不写 2027）
// 检测回满窗（用户 0921 定，规则见文件头 ④）：任何平台检测通过 → 到期回到「检测时刻 + 7 天」，
// 与显示层的 7 天封顶同一口径。⚠ 旧的两个常量已随该轮改动删除：VERIFY_DAYS(3，0914 定的确认窗，
// 0921 作废) 与 LONG_LIFE_MIN_DAYS(14，0918 用它把平台分成"长效/短命"两档，0921 统一后不再分档)。
const RESET_DAYS = 7;

// 1028：可选传入已读好的 state（/api/status 一屏 15 张卡，别再每张都 loadState 读盘一次）
// 1102 J1：第 4 个参数是**企业级**的 _sessionProbe（探测失败记录）。它必须进来，否则卡片在最需要
//   提示「这个日期是旧的」的时候恰好什么都不说——旧实现就是拿上次读数判「已到期」。
function view(ent, platform, sOverride, probeOverride) {
  const s = (sOverride && typeof sOverride === 'object')
    ? sOverride
    : (store.loadState(ent)[platform] || {});
  const spec = loadCfg()[platform] || {};
  const pf = PLATFORMS[platform] || {};
  const now = Date.now();
  const out = {
    kind: 'unknown', at: null, cookie: null, ttlDays: null, source: null,
    note: spec.note || null, evidence: spec.evidence || null,
    authAt: s.authAt || null, authApprox: !!s.authAtApprox, probedAt: s.sessionProbedAt || null,
    horizonDays: HORIZON_DAYS, longTermDays: LONGTERM_DAYS,
    farFuture: false, longTerm: false, declaredAt: null,   // declaredAt=平台声明的真实到期（只在提示里说）
    verifiedAt: null,                                      // 最近一次「检测确认可用」的时刻
    resetDays: RESET_DAYS, resetAt: null, resetByCheck: false,  // 检测回满窗：本次到期是否由「检测」给出
    // 本机已稳定使用天数（会话建立至今）——给用户一个「实际撑了多久」的参照，也是判断依据
    stableDays: s.authAt ? Math.floor((now - s.authAt) / 86400000) : null,
    // 1102 J1：探测失败时给页面一个「读数已过期 N 分钟」的硬信号（含首次失败时刻与连败次数）。
    probeStaleMin: probeOverride && Number(probeOverride.failedAt) ? Math.max(0, Math.floor((now - Number(probeOverride.failedAt)) / 60000)) : null,
    probeFailedAt: probeOverride && Number(probeOverride.failedAt) ? Number(probeOverride.failedAt) : null,
    probeAttempts: probeOverride && Number(probeOverride.attempts) ? Number(probeOverride.attempts) : null,
    cappedByDays: null,     // 若被「会话建立+上限天数」压短，记下用了哪个上限
    practicalDays: pf.expectedDays ?? null,
  };
  // 零凭证优先于一切估算：不给日期、也不吃「检测回满窗」（1012 定，理由见 refresh 里的注释）。
  // 下一次探测读到凭证会把 noCredential 翻回 false，重新授权/检测后自动恢复。
  if (s.noCredential === true) return Object.assign(out, { kind: 'no-credential', at: null });
  const cookieAt = (s.sessionKind === 'cookie' && s.sessionExpiresAt) ? s.sessionExpiresAt : null;
  const cappedAt = (s.authAt && pf.expectedDays) ? s.authAt + pf.expectedDays * 86400000 : null;
  if (cookieAt) {
    out.kind = 'cookie';
    out.cookie = s.sessionCookie || null;
    out.ttlDays = s.sessionTtlDays || null;
    out.source = s.sessionSource || null;
    out.at = cappedAt ? Math.min(cookieAt, cappedAt) : cookieAt;
    // 只在「上限真的比 Cookie 明显更短（差 >1 天）」时提一句，否则两个数字一样、提了反成噪声
    if (cappedAt && cookieAt - cappedAt > 86400000) out.cappedByDays = pf.expectedDays;
  } else if (s.sessionKind === 'session') {
    out.kind = 'session';
  } else if (cappedAt) {                     // 读不到 Cookie，但有会话建立时间 + 有依据的平台上限 → 估算
    out.kind = 'estimate';
    out.at = cappedAt;
  }
  if (out.at) out.farFuture = (out.at - now) > HORIZON_DAYS * 86400000;
  if (out.farFuture) {
    // 长效平台（声明还在几个月/一年外）：不给远期日期，按「会话建立 + 14 天」评估。
    // 无 authAt 时宁可只说「长效、到期未知」，也不用 now 当锚（那就成了随检测后滑的数字）。
    out.longTerm = true;
    out.declaredAt = out.at;
    out.at = out.authAt ? out.authAt + LONGTERM_DAYS * 86400000 : null;
  }
  // ④ 检测回满窗（用户 0921 定，规则见文件头 ④）：最近一次检测确认登录态还在 → 到期回到「检测时刻 + 7 天」。
  //    所有平台同一口径（0918 的「仅长效平台滚动窗」与 0914 的「3 天确认窗」都已作废、并入这一条）。
  //    ⚠ 上限只认 cookieAt（平台自己声明的 Cookie 硬到期）：它比 7 天更近时（搜狐只剩 3 天这种）保留更近的，
  //      不越过它往后编；读不到 Cookie 时没有硬到期可挡，直接给「检测时刻 + 7 天」。
  //    ⚠ 不拿 cappedAt（会话建立 + platforms.js 的 expectedDays）当上限——那是风控投影、不是硬事实，
  //      搜狐/公众号随访问续期时用它会把刚检测通过的卡永远钉在「已到期」、进度条回不了满。
  //    ⚠ lastCheck 只在手动「检测」/「检查全部」/重新授权时更新（0912 起已无自动巡检），
  //      所以它=「最近一次确认可用」的时刻，不会自己往前跑。
  if (s.status === 'authorized' && s.lastCheck) {
    out.verifiedAt = s.lastCheck;
    if (out.kind !== 'session') {
      const checkAt = s.lastCheck + RESET_DAYS * 86400000;
      const target = cookieAt ? Math.min(cookieAt, checkAt) : checkAt;
      if (out.at !== target) { out.at = target; out.resetByCheck = true; }
      out.resetAt = s.lastCheck;
      out.farFuture = (out.at - now) > HORIZON_DAYS * 86400000;   // 回满后必然 ≤7 天，兜底重算
    }
  }
  return out;
}

module.exports = { refresh, view, pickBinding, loadCfg, cdpCookieList, CACHE_MS, PROBE_BACKOFF_MIN, backoffMs, HORIZON_DAYS, LONGTERM_DAYS, RESET_DAYS };
