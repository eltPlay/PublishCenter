// stale-instance-reaper.js —— 「陈旧 Chrome 实例」的三档判据与宽限期（纯函数，I/O 在 scripts/stale_instance_reaper.js）
//
// 为什么要有（1207 用户点名）：发布用的独立端口 Chrome（9249/9649/9749/9849/9949/9241 ……）会遗留
//   停在登录页、没有 uid/user_token、心跳停在某天、也没有发布锁的实例。它们不属于「空闲 30 分钟」那种
//   正常回收（9876 的 idle-close 只管它在扫到的实例），而是跨天挂着的尸体。这里给一份**独立、可判死**
//   的判据：宁可只报告不动，也不误关正在发布/有人正在看的窗口。
//
// 三档判据（用户 1207 定：「无主、心跳超时、不在发布窗口内」）：
//   ① 无主（ownerless）——user-data-dir 既不在 profiles/<企业>/<平台> 下，也不匹配 config.externalInstances。
//   ② 心跳超时（heartbeatStale）——没有 .publishing，或 age ≥ 15 分钟 TTL。
//   ③ 不在发布窗口内（outsideWindow）——按 config.behavior.publishWindowHours + staleReaper.publishWindowStartHour
//      算出的当天窗口之外（窗口默认 05:00–19:00）。
//   只有三档**同时**成立、且活页面为 0（或全是登录页——正是遗留实例的典型脸）、且连续陈旧满 graceMin，才判 reclaim（回收）。
//
// 通道 B（1207 第二批用户定，补「有归属但已废弃」这一面）：
//   无发布锁 +（无可见窗口 或 长期无操作）+ 进程已运行 > reclaimAfterHours（默认 24 小时）⇒ 直接回收。
//   这条允许实例里有非登录页活页面（用户已确认桌面看不到窗口的 headless 实例就是废弃件），
//   所以它排在「有活页面就只报告」之前；但**有锁 / 心跳 <15 分钟**仍然先挡住，避免误关正在跑的批次。
//
// 不确定的一律只报告（report），绝不 reclaim：
//   · CDP 连不上（看不到页面）        · 有未过期发布锁
//   · .publishing 心跳新鲜             · 有**非登录页**的活页面
//   · 在发布窗口内                     · keepAuthWindow / 顺企登录态现场判定为「判不了」
//   · 外部托管实例未到登记的 maxAgeMin
//
// 宽限期归属：状态按「端口 + pid + 进程创建时间」记账（Windows 会复用 pid，只认端口会把上一代的账
//   算到新实例头上——idle-close 的 E1 事故同款）。换实例就从 0 重新数，保守最多晚一轮回收。
'use strict';

const { HEARTBEAT_TTL_MS } = require('./heartbeat');
const { parseProfileDir } = require('./instance-naming');

const LEVEL = {
  OWNERLESS: '无主',
  HEARTBEAT: '心跳超时',
  WINDOW: '不在发布窗口内',
};

// 通道 B（1207 用户第二批定）：无发布锁 +（无可见窗口 或 长期无操作）+ 进程已运行 > 24 小时。
//   这条专治「有归属、有活页面、但不是无主」的废弃实例——例如用户确认桌面上看不到窗口的 headless 实例。
//   它不要求「无主」「不在窗口内」，但**仍然**要求没有未过期发布锁、心跳已超时（≥15 分钟）；
//   24 小时本身就是宽限期，不再叠加 60 分钟。
const LEVEL_B = {
  VISIBLE: '无可见窗口',
  LONG_IDLE: '长期无操作',
};

const BLANK_RE = /^(about:blank|file:\/\/|chrome:\/\/|devtools:\/\/|chrome-error:\/\/)/i;

// 「活页面里全是登录页」——用户点名的陈旧特征（停在登录页、没有 uid/user_token）。
// 有这种页面不等于「有人正在操作」，所以不能被「有活页面就只报告」那条挡死；但只要有**一个非登录页**，
// 就按不确定处理（可能真有人在后台干活）。
const GENERIC_LOGIN_RE = /(?:\/login|\/signin|passport\.|\/register(?:\/|$|\?)|qrconnect|auth\/login)/i;
function isLoginPage(url, platformDef) {
  const u = String(url || '');
  if (!u || BLANK_RE.test(u)) return false;
  if (platformDef && platformDef.unauthUrlRegex) {
    try { if (platformDef.unauthUrlRegex.test(u)) return true; } catch (_) {}
  }
  return GENERIC_LOGIN_RE.test(u);
}
function loginPageOnly(urls, platformDef) {
  const list = (Array.isArray(urls) ? urls : []).map((x) => String(x || '')).filter((u) => u && !BLANK_RE.test(u));
  return list.length > 0 && list.every((u) => isLoginPage(u, platformDef));
}

// 归属解析：与 9876 回收器 / scripts/chrome-instances.js 同一套认账口径（instance-naming + externalInstances 双条件）
function resolveOwnership({ udd, port, profilesRoot, externalInstances, platforms }) {
  const parsed = parseProfileDir(udd, profilesRoot);
  if (parsed.inside && parsed.ent && parsed.platform && platforms && platforms[parsed.platform]) {
    return {
      kind: 'platform', ent: parsed.ent, platform: parsed.platform,
      key: parsed.ent + '/' + parsed.platform, platformDef: platforms[parsed.platform] || null, external: null,
    };
  }
  const spec = (externalInstances || []).find((x) => x
    && String(x.port) === String(port)
    && x.uddIncludes && String(udd || '').includes(x.uddIncludes));
  if (spec) {
    return {
      kind: 'external', ent: spec.label || ('外部/' + port), platform: null,
      key: spec.label || ('外部/' + port), platformDef: null, external: spec,
    };
  }
  return { kind: 'orphan', ent: null, platform: null, key: '无主:' + port, platformDef: null, external: null };
}

// 当天发布窗口。startHour 允许小数（如 4.5）；窗口跨午夜时按跨越处理。hours<=0 视为「随时都在窗口内」，
// 这是容量观测那条键（publishWindowHours）缺省/坏掉时的保守口径——不因配置坏了把全天判成窗口外。
function inPublishWindow({ now, startHour, hours }) {
  const span = Number(hours);
  if (!(span > 0)) return true;
  const d = new Date(Number(now) || Date.now());
  const h = d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600;
  const start = Number(startHour);
  const s = Number.isFinite(start) ? ((start % 24) + 24) % 24 : 5;
  const end = s + span;
  if (end <= 24) return h >= s && h < end;
  return h >= s || h < (end - 24);
}

// 心跳：调用方传 {ageMs, src, ts} 或 null。age 缺失/非数按「超时」处理（读不到 ≠ 新鲜）。
function heartbeatStale(heartbeat, ttlMs) {
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : HEARTBEAT_TTL_MS;
  if (!heartbeat) return true;
  const age = Number(heartbeat.ageMs);
  if (!Number.isFinite(age)) return true;
  return age >= ttl;
}

// 宽限期记账：prev={since,pid,createdAtMs}|null；inst={pid,createdAtMs}
// 返回 {since, reset, reason}。reset=true 表示「换了实例/旧格式/时钟异常」，从 now 重新数。
function graceFor(prev, inst, now) {
  const t = Number(now) || Date.now();
  const pidNow = Number(inst && inst.pid) || 0;
  const bornNow = Number(inst && inst.createdAtMs) || 0;
  if (!prev || !(Number(prev.since) > 0)) {
    return { since: t, reset: true, reason: '首见陈旧，开始计宽限' };
  }
  const pidWas = Number(prev.pid) || 0;
  const bornWas = Number(prev.createdAtMs) || 0;
  if (!pidWas) return { since: t, reset: true, reason: '旧状态没有 pid 证据，重新计时' };
  if (pidWas !== pidNow) return { since: t, reset: true, reason: `实例换过（pid ${pidWas} → ${pidNow}）` };
  if (bornWas && bornNow && Math.abs(bornWas - bornNow) > 2000) {
    return { since: t, reset: true, reason: `pid ${pidWas} 被复用（进程创建时间变了）` };
  }
  const since = Number(prev.since);
  if (since > t + 60000) return { since: t, reset: true, reason: '计时落在将来（时钟回拨或文件被改）' };
  if (t - since > 7 * 24 * 3600 * 1000) return { since: t, reset: true, reason: '计时已超 7 天（陈旧）' };
  return { since, reset: false, reason: '' };
}

// 主判据。返回 {verdict:'reclaim'|'report'|'keep', level, levels, reason, criteria}
//   running        进程是否在（枚举到的都算 true；保留参数便于测试）
//   ownership      resolveOwnership 的返回值
//   heartbeat      {ageMs, src, ts}|null
//   hasLock        该实例可能持有的发布锁是否命中（企业/平台 或 external.lockKeys）
//   livePages      非空白活页面数（cdp.listPages 过滤 type=page 后按 BLANK_RE 计数）
//   loginPageOnly  livePages>0 时，这些页面是否**全是登录页**（isLoginPage/loginPageOnly 算出）。
//   cdpError       CDP 连不上时的错误文案（null=正常）
//   sessionState   GATED 平台（顺企）现场判定：true=持久 Cookie / false=确无 / null=判不了
//   gated          该平台是否在 session-state.GATED 名单里
//   procAgeMs      进程年龄（毫秒；null=读不到）
//   maxAgeMin      外部托管实例登记的年龄闸（0=不适用）
//   inWindow       是否在发布窗口内
//   visibleWindow  是否有可见窗口（false=无头或 MainWindowHandle=0；undefined=旧调用方，不启用通道 B）
//   reclaimAfterHours  通道 B 的年龄/长期无操作阈值（默认 24 小时）
//   graceSince     本轮之前已连续陈旧的起点（毫秒；null=首见）
//   graceMin       宽限分钟
function classify(opts) {
  const o = opts || {};
  const now = Number(o.now) || Date.now();
  const own = o.ownership || { kind: 'orphan', key: '无主' };
  const criteria = {
    ownerless: own.kind === 'orphan',
    heartbeatStale: heartbeatStale(o.heartbeat, o.heartbeatTtlMs),
    outsideWindow: !o.inWindow,
  };
  const levels = [];
  if (criteria.ownerless) levels.push(LEVEL.OWNERLESS);
  if (criteria.heartbeatStale) levels.push(LEVEL.HEARTBEAT);
  if (criteria.outsideWindow) levels.push(LEVEL.WINDOW);
  const base = { criteria, levels, level: levels.join('+') };

  if (o.running === false) return { ...base, verdict: 'keep', reason: '实例未运行' };
  if (o.cdpError) {
    return { ...base, verdict: 'report', reason: 'CDP 连不上，看不到页面，不判（' + String(o.cdpError).slice(0, 80) + '）' };
  }
  if (o.hasLock) return { ...base, verdict: 'keep', reason: '存在未过期发布锁（正在跑批次/CLI）' };
  if (!criteria.heartbeatStale) {
    return { ...base, verdict: 'keep', reason: '有新鲜的 .publishing 心跳（发布中/篇间休息/人工保活）' };
  }
  // 通道 B：无锁 +（无可见窗口 或 长期无操作）+ 已运行 > N 小时 ⇒ 回收。
  //   允许有非登录页活页面——用户 1207 确认：headless 实例桌面看不到窗口，页面留着也是废弃件。
  //   只在调用方显式给出 visibleWindow 与 reclaimAfterHours 时启用（旧调用方/纯三档测试不受影响）。
  if (o.visibleWindow !== undefined && Number(o.reclaimAfterHours) > 0) {
    const reclaimHours = Number(o.reclaimAfterHours);
    const ageMsB = Number(o.procAgeMs);
    const oldEnough = Number.isFinite(ageMsB) && ageMsB >= reclaimHours * 3600000;
    const hbAgeB = o.heartbeat ? Number(o.heartbeat.ageMs) : NaN;
    const longInactive = !o.heartbeat || !Number.isFinite(hbAgeB) || hbAgeB >= reclaimHours * 3600000;
    const noVisibleWindow = o.visibleWindow === false;
    criteria.noVisibleWindow = noVisibleWindow;
    criteria.longInactive = longInactive;
    criteria.oldEnough = oldEnough;
    if (oldEnough && (noVisibleWindow || longInactive)) {
      return {
        ...base, channel: 'visibility', verdict: 'reclaim',
        reason: `无发布锁 + ${noVisibleWindow ? LEVEL_B.VISIBLE : LEVEL_B.LONG_IDLE}`
          + ` + 已运行 ${Math.round(ageMsB / 3600000)} 小时（≥ ${reclaimHours}h）`,
      };
    }
  }
  const pf = own.platformDef;
  if (pf && pf.keepAuthWindow) {
    return { ...base, verdict: 'report', reason: '平台标记 keepAuthWindow（会话级登录），关窗即掉线' };
  }
  const live = Number(o.livePages) || 0;
  if (live > 0 && !o.loginPageOnly) {
    const src = o.heartbeat && o.heartbeat.src ? '，心跳 src=' + o.heartbeat.src : '，无心跳';
    return { ...base, verdict: 'report', reason: `实例内有 ${live} 个活页面${src}（不确定是人工还是残留，不动）` };
  }
  const loginOnly = live > 0 && !!o.loginPageOnly;
  if (o.gated) {
    if (o.sessionState === true) {
      // 登录态是持久 Cookie，关实例不掉线；但此刻页面已空白，仍按后续判据走。
    } else if (o.sessionState === false) {
      // 确无持久登录（停在登录页/没有 uid/user_token）——这正是用户点名的陈旧特征，放行。
    } else {
      return { ...base, verdict: 'report', reason: '登录态现场判定为「判不了」（CDP/Cookie 读不到），保守不动' };
    }
  }
  const maxAge = Number(o.maxAgeMin) || 0;
  const age = Number(o.procAgeMs);
  if (maxAge > 0 && Number.isFinite(age) && age < maxAge * 60000) {
    return { ...base, verdict: 'report', reason: `外部托管实例年龄 ${Math.round(age / 60000)} 分钟，未到登记的 ${maxAge} 分钟上限` };
  }
  if (!criteria.outsideWindow) {
    return { ...base, verdict: 'report', reason: '在发布窗口内，即使心跳已超时也只报告（可能马上要用）' };
  }
  if (o.graceSince === null || o.graceSince === undefined) {
    return { ...base, verdict: 'report', reason: '首见陈旧，开始计宽限（本轮不动）' };
  }
  const graceMin = Number(o.graceMin) > 0 ? Number(o.graceMin) : 0;
  const elapsedMin = Math.max(0, (now - Number(o.graceSince)) / 60000);
  if (elapsedMin < graceMin) {
    return { ...base, verdict: 'report', reason: `宽限中：已连续陈旧 ${Math.round(elapsedMin)} 分钟（阈值 ${graceMin} 分钟）` };
  }
  return {
    ...base, verdict: 'reclaim',
    reason: `三档同时成立（${levels.join('/')}），已连续陈旧 ${Math.round(elapsedMin)} 分钟（≥ ${graceMin} 分钟）`
      + (loginOnly ? `，活页面 ${live} 个全是登录页` : '，页面全空白'),
  };
}

// 一行日志用：把结构化成短句，避免日志里出现 JSON 花括号（人读）
function stampLocal(ms) {
  const d = new Date(Number(ms) || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const oh = p(Math.floor(Math.abs(off) / 60));
  const om = p(Math.abs(off) % 60);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${sign}${oh}:${om}`;
}

module.exports = {
  LEVEL, BLANK_RE, resolveOwnership, inPublishWindow, heartbeatStale, graceFor, classify, stampLocal,
  isLoginPage, loginPageOnly,
};
