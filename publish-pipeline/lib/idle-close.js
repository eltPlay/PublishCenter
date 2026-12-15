// idle-close.js —— 空闲 Chrome 实例自动回收的**判据**（纯函数，便于回归测试；I/O 在 server.js）
//
// 为什么要有：0912 的窗口策略把实例停到屏幕外待命（-32000,-32000）并保持存活复用，
// 副作用是任务栏一直留着一个「点不开」的 Chrome 按钮（用户 0914 反馈）。批间/批后实例
// 本就不必常驻，空闲够久就回收，下次任务 ensureChrome 会重拉（几秒）。
//
// 铁律（写死在代码里，别靠人记——命中任一条即不关）：
//   ① 需**现场判定**的平台：顺企（判据见 persistentOk）；以及任何标了 platform.keepAuthWindow 的平台
//      （该字段表示「关窗即掉线」的会话态登录；⚠ 网易号 0915/0916 实测证伪后已摘掉该字段，现无平台使用）。
//      ⚠ 顺企的真实机制（0915 实测订正）：登录态是**持久 Cookie**（uid + user_token 各 7 天，PHPSESSID 只是 1 天滚动会话）
//        —— 实例没在运行、用同 profile 重新拉起，会员中心**直接就是登录态**（实测见 临时文件/probe_shunqi_state_0915.js）。
//        所以「关了要重新扫码」是错的。0915 用户定「让代码自己判断吧」：不再留人工复查项，而是由
//        lib/session-state.js 在决策时刻读一次实例 Cookie（persistentOk）——判为持久 Cookie 就放行（按普通平台回收），
//        判不了/缺 token 才保守不关。调用方把 persistentOk 传进 keepAliveReason/decide。
//   ② 该平台存在**非残锁**的发布锁 → 正在跑批次/CLI，不能关
//   ③ profile 下有 15 分钟内的 .publishing 心跳 → 发布中/篇间休息期（这段时间不拿锁），不能关
//   ④ 实例里有非 about:blank/file:// 的活页面 → 有人在页面上做事（人工授权、核查、半途任务），不能关
//   ⑤ 必须**连续**空闲满 minAgeMin 分钟才关：命中 ②③④ 时计时清零，重新从头计
//   ⑥ 0921 新增：config.json 登记了 maxAgeMin 的**外部托管实例**（GEO 后台 9222 那一类 headless、
//      profile 不在 publish-pipeline/profiles/ 下、由 skill 的 WMI 法拉起）——判据④对它**不成立**：
//      headless 上没有人在操作，残留页面正是泄漏的症状本身（同一判据曾把 toutiao 挡了 2120 分钟，
//      而 9222 干脆从没进过回收器的视野，0921 实测挂了 7355 分钟≈5.1 天、13 个页面）。
//      对它改用年龄闸：②③任一命中仍不关（保护正在跑的一刻），否则**进程年龄超 maxAgeMin 即整机回收**，
//      不看有没有残留页面。未登记 maxAgeMin 的实例（全部 headful 平台实例）走 ①~⑤。
//   ⑦ 1030 新增（**温和**超龄闸，只收页面不收实例）：判据④ 对 headful 实例原本**没有任何上限**——
//      实测同一条判据挡过 toutiao 2120 分钟（0921 注）、头条两实例 5 小时（0918）、1030 顺企五账号
//      核查窗挂 240~253 分钟无人收，最后是用户手动关的。0921 当时明确「判据④ 对 headful 照旧生效，
//      不误关人工窗口」，这个取舍本身没错，错的是**没有区分「人工在看」与「脚本用完忘了」**。
//      现在用心跳里的 src 字段区分：`watch-auto`＝open-platform 不带 --hold（脚本一次性核查）、
//      `publish`＝发布管线留痕（站点自己开的残留页，如头条 mp-sw.js）。这两类**是自动化留痕**，
//      连续被④挡住 ≥ `blankAfterMin` 分钟（锁与心跳都已清）⇒ action='blank'：把页面收成一张空白、
//      **实例与登录态都不动**，下一轮判据④ 放行后按⑤正常回收。
//      `watch`（open-platform --hold，人明确要求长时段挂着）**永远不 blank**；没有 .publishing
//      或 src 不认识也不 blank（保守，宁可继续挂并告警）。blankAfterMin=0 ⇒ 本闸关闭。
// 保守名单：名单里的平台**先现场判定再决定**（persistentOk，见 keepAliveReason），不是"永不关"。
// ⚠ 顺企的**理由 0915 已两次订正**：它并不是内存会话（实测 uid/user_token 是 7 天持久 Cookie、
// 重启实例不掉线）；团队一度担心的是「我方自动授权流程会不会写入这两个 Cookie」，那件事**已不再靠
// 人工复查**，改由 lib/session-state.js 在决策时刻读实例 Cookie 现场判定。
const MEMORY_SESSION = ['shunqi'];
// 判据⑦的适用面：**自动化**留下的活页面指纹（心跳 src）。`watch`＝人工 --hold，不在名单内。
// 判据正本见本文件头⑦条；接线在 auth-manager/server.js 的空闲回收段与 scripts/open-platform.js。
const AUTO_BLANK_SRCS = ['watch-auto', 'publish'];
// 0920：TTL 取自 lib/heartbeat.js（本模块只依赖这个零依赖小文件，纯函数性质不变、test-idle-close.js 仍可裸跑）
const { HEARTBEAT_TTL_MS } = require('./heartbeat');

const BLANK = /^(about:blank|file:\/\/|chrome:\/\/|devtools:\/\/)/i;
function countLivePages(pages) {
  return (pages || []).filter((p) => !BLANK.test(String(p && p.url || ''))).length;
}

// persistentOk：由调用方（server.js 空闲回收）用 lib/session-state.js **现场读实例 Cookie** 得到：
//   true  = 该平台登录态由持久 Cookie 承载（实例关了/重启也不掉线）→ 不拦，按普通平台走空闲回收
//   false = 绑定 Cookie 缺失或会话级 → 保守不关
//   null/undefined = 判不了（读不到/没清单）→ 同样保守不关（宁可不关，也不要关掉一个要人工重授权的会话）
function keepAliveReason(platform, pf, persistentOk) {
  if (MEMORY_SESSION.includes(platform)) {
    if (persistentOk === true) return null;
    return '顺企：登录态未确认为持久 Cookie（' + (persistentOk === false ? '绑定 Cookie 缺失/会话级' : '判不了') + '）→ 保守不关';
  }
  if (pf && pf.keepAuthWindow) return '登录态是会话级（keepAuthWindow，关窗即失效）';
  return null;
}

// 返回 { action: 'skip'|'arm'|'wait'|'close', reason, idleSince }
//   skip  = 这轮不关（busy/不需要），同时把空闲计时归零
//   arm   = 第一次观察到空闲，开始计时，这轮不关
//   wait  = 空闲中但还没到 minAgeMin
//   close = 可以关了
// liveSample：第一个活页面的 URL（可选）。只给个数量时，事后完全看不出是哪个页面挡着——
// 0918 排查「实例挂 5 小时」时就是这个信息缺失，只能靠排除法猜。
function decide({ platform, pf, now, idleSince, minAgeMin, hasLock, heartbeatAgeMs, livePages, liveSample, running, persistentOk, procAgeMs, maxAgeMin, heartbeatSrc, stuckMin, blankAfterMin }) {
  if (!running) return { action: 'skip', reason: '实例未运行', idleSince: null };
  if (!(minAgeMin > 0)) return { action: 'skip', reason: '空闲回收已关闭（idleCloseMin=0）', idleSince: null };
  const ka = keepAliveReason(platform, pf, persistentOk);
  if (ka) return { action: 'skip', reason: ka, idleSince: null };
  if (hasLock) return { action: 'skip', reason: '存在发布锁（正在跑批次/CLI）', idleSince: null };
  if (heartbeatAgeMs !== null && heartbeatAgeMs !== undefined && heartbeatAgeMs < HEARTBEAT_TTL_MS) {
    return { action: 'skip', reason: '有 .publishing 心跳（发布中或篇间休息）', idleSince: null };
  }
  // 判据⑥：外部托管实例的年龄闸（排在锁与心跳之后——批次不被拦腰；排在判据④之前——
  // 正因判据④会把 headless 的泄漏页面误读成"有人在用"，才需要这道闸）。拿不到进程年龄就不猜，退回原判据。
  if (maxAgeMin > 0 && procAgeMs !== null && procAgeMs !== undefined && procAgeMs >= maxAgeMin * 60000) {
    return { action: 'close', idleSince,
      reason: `超龄：进程已连续存活 ${Math.round(procAgeMs / 60000)} 分钟（上限 ${maxAgeMin} 分钟），页面上还挂着 ${livePages} 个残留页面` };
  }
  if (livePages > 0) {
    const sample = liveSample ? `：${String(liveSample).slice(0, 120)}` : '';
    // 判据⑦：只对**自动化留痕**的页面生效，且必须连续被挡够久（人工 --hold 的窗口 heartbeatSrc='watch' 不进来）
    const st = Number(stuckMin) || 0;
    if (blankAfterMin > 0 && st >= blankAfterMin && AUTO_BLANK_SRCS.includes(String(heartbeatSrc || ''))) {
      return {
        action: 'blank', idleSince: null,
        reason: `实例内有 ${livePages} 个活页面${sample}，已连续被挡 ${Math.round(st)} 分钟（≥ ${blankAfterMin} 分钟）`
          + `，且心跳 src=${heartbeatSrc} 属自动化留痕 ⇒ 收页面不收实例（判据⑦）`,
      };
    }
    return { action: 'skip', reason: `实例内有 ${livePages} 个活页面（可能有人正在操作）${sample}`, idleSince: null };
  }
  if (!idleSince) return { action: 'arm', reason: '首次观察到空闲，开始计时', idleSince: now };
  const idleMin = (now - idleSince) / 60000;
  if (idleMin >= minAgeMin) return { action: 'close', reason: `已连续空闲 ${Math.round(idleMin)} 分钟（阈值 ${minAgeMin} 分钟）`, idleSince };
  return { action: 'wait', reason: `空闲 ${idleMin.toFixed(1)} 分钟，未到 ${minAgeMin} 分钟`, idleSince };
}

// statusNote —— 决定「这一轮要不要写状态明细 / 要不要报一次卡住告警」（纯函数，可回归测试）
//
// 为什么要有（0918 实测教训）：回收器原先只在 arm/close/忙转闲三个转折点写日志，
// 于是「某实例从服务器启动起就一直忙」会让日志**完全空白**——而「没有日志」既可能是
// 「本来就没实例可收」、也可能是「一直被某条判据挡着」，两者无法区分。0918 排查
// 「示例企业A百家号/头条两个实例挂了 5 小时没被回收」时只能靠排除法猜，猜不出到底是
// 「页面上有活内容（判据④）」还是「CDP 连不上（静默 continue）」，因为两者都静默。
//
// 设计：**明细只落文件、不进控制台**（控制台安静原则见 规范/发布管线运维.md）；只有「卡住」
// 首次跨过阈值那一次，才允许调用方走 console——异常值得被人看见。
//   now/skipSince/lastNoteAt 毫秒时间戳；skipSince 为 null = 不在被挡状态（明细无意义）
//   noteEveryMin  明细节流间隔（分钟，默认 60）
//   stuckMin      「卡住」阈值（分钟，默认 180；<=0 关闭该告警）
//   stuckReported 该实例本轮是否已报过卡住（只报一次）
// 返回 { note, stuckFirst, sinceMin }
function statusNote({ now, skipSince, lastNoteAt, stuckReported, noteEveryMin, stuckMin }) {
  if (!skipSince) return { note: false, stuckFirst: false, sinceMin: null };
  const sinceMin = (now - skipSince) / 60000;
  const stuck = stuckMin > 0 && sinceMin >= stuckMin;
  const stuckFirst = stuck && !stuckReported;
  const every = Math.max(1, Number(noteEveryMin) || 60);
  const note = stuckFirst || !lastNoteAt || (now - lastNoteAt) >= every * 60000;
  return { note, stuckFirst, sinceMin };
}

// ================= 1102（E1–E3）：回收器「看不见」的三处 =================
//
// 共同形状：**没有报错，但日志里的数字/结论不是当前这个实例的**。三处都不影响「正常时
// 能不能关」，只影响「异常时人能不能看懂」，所以只在事后翻日志时才暴露——正是最贵的一类。

// ---------- E1：被挡计时的「归属」 ----------
// 事故（10-31 17:19 → 11-02 06:25 被印成 2226 分钟）：skipSince 只存一个裸时间戳，
// 既跨进程从 idle-stuck.json 回填、也跨 Chrome 实例复用。于是「上一代实例被挡了 30 小时」
// 读出来就是「这一代刚起来就被挡了 30 小时」——新实例首轮就可能越过 blankAfterMin 被判 blank，
// 告警上的分钟数也不再代表任何人。修法＝计时带归属（pid + 进程创建时间），归属变了就归零：
// 宁可从头再数一遍（保守，最多晚几分钟回收），也不要把别人的账算到它头上。
//
//   prev = { since, pid, createdAtMs } | null     （skipSinceMap + skipMetaMap 拼出来）
//   inst = { pid, createdAtMs }                   （本轮枚举到的真实进程）
// 返回 { since: number|null, reset: boolean, reason: string }
// 只有 reset=true 才值得写一行日志（「这次为什么归零」），正常继承不吵。
function sinceFor(prev, inst, now) {
  const t = Number(now) || Date.now();
  const since = Number(prev && prev.since);
  if (!since || !Number.isFinite(since) || since <= 0) return { since: null, reset: false, reason: '' };
  const pidWas = Number(prev && prev.pid) || 0;
  const bornWas = Number(prev && prev.createdAtMs) || 0;
  const pidNow = Number(inst && inst.pid) || 0;
  const bornNow = Number(inst && inst.createdAtMs) || 0;
  // 先认归属、再看时间窗：2226 分钟那条既是"换了实例"也是"超 24 小时"，日志要说最有用的那句
  // 旧格式只有时间戳：没有 pid 证据就不能继承（这正是 2226 分钟那条的来源）
  if (!pidWas) return { since: null, reset: true, reason: '旧格式只有时间戳、没有 pid 证据' };
  if (!pidNow) return { since: null, reset: true, reason: '本轮拿不到 pid（无法证明是同一实例）' };
  if (pidWas !== pidNow) return { since: null, reset: true, reason: `实例换过（pid ${pidWas} → ${pidNow}）` };
  // Windows 会复用 pid：创建时间对不上同样是「另一个进程」。2 秒容差是给秒级精度/取整留的。
  if (bornWas && bornNow && Math.abs(bornWas - bornNow) > 2000) {
    return { since: null, reset: true, reason: `pid ${pidWas} 被复用（进程创建时间变了）` };
  }
  if (since > t + 60000) return { since: null, reset: true, reason: '计时落在将来（时钟回拨或文件被改）' };
  if (t - since > 24 * 3600 * 1000) return { since: null, reset: true, reason: '计时已超 24 小时（陈旧）' };
  return { since, reset: false, reason: '' };
}

// ---------- E2：外部实例的锁键 ----------
// 事故：外部实例（GEO 后台/9222）的 instKey 是 `GEO后台/9222`，而 publock 的键恒为
// `企业/平台`，inflight 的键是 `企业\0平台` ⇒ hasLock 对外部实例**恒 false**，判据⑥的
// 「有锁就不关」对它永远不成立。10-08 就是这么把一条正在回填的 GEO 链路切在 1/15 的。
// 修法：config 条目可声明 lockKeys（这条实例可能持有的锁键），加上它自己的 instKey；
// 平台实例保持原样（只认 企业/平台），一字不改。
function lockKeysFor(inst) {
  if (!inst) return [];
  const out = [];
  const push = (k) => {
    const s = String(k == null ? '' : k);
    if (s && !out.includes(s)) out.push(s);
  };
  // 平台实例：企业/平台（沿用 0915 端口隔离后的口径）
  // 外部实例：它自己的名字（GEO后台/9222）——历史上锁集合里真出现过这种键
  push(inst.external ? inst.ent : String(inst.ent || '') + '/' + String(inst.platform || ''));
  for (const k of (Array.isArray(inst.lockKeys) ? inst.lockKeys : [])) push(k);
  return out;
}

// lockSet     = Set<`企业/平台`>（publock 里剔掉残锁后的活锁）
// inflightSet = Set<`企业\0平台`>（本进程内在途的发布）
// 命中返回命中的键（写日志用），没命中返回 ''。
function hasLockFor(inst, lockSet, inflightSet) {
  for (const k of lockKeysFor(inst)) if (lockSet && lockSet.has(k)) return k;
  if (inflightSet && inst) {
    const k = String(inst.ent || '') + '\u0000' + String(inst.platform || '');
    if (inflightSet.has(k)) return k;
  }
  return '';
}

// ---------- E3：CDP 不可达要留痕 ----------
// 事故（08:05–10:35 连续三轮「枚举 0 个」、10:45 直接按「空闲 210 分钟」关闭）：listPages
// 抛错就 `continue`，既不判也不记，事后只剩一行「枚举 0 个」，分不清是没页面还是连不上。
// 连不上时**不动实例**是对的（宁可留着也不误关），错的是把它变成无声。
// 记轮次与最近错误：每 noteEveryMin 落一行文件，恰好到 warnRounds 那一轮进控制台（只报一次）。
function cdpNote({ now, prev, error, noteEveryMin, warnRounds }) {
  const t = Number(now) || Date.now();
  const p = prev && Number(prev.rounds) > 0 ? prev : null;
  const next = {
    rounds: (p ? Number(p.rounds) : 0) + 1,
    since: p && Number(p.since) > 0 ? Number(p.since) : t,
    lastLogAt: p && Number(p.lastLogAt) > 0 ? Number(p.lastLogAt) : null,
    lastError: String(error || '').slice(0, 160),
  };
  const warn = Number(warnRounds) > 0 && next.rounds === Math.max(1, Number(warnRounds));
  const every = Math.max(1, Number(noteEveryMin) || 60);
  const log = warn || !next.lastLogAt || (t - next.lastLogAt) >= every * 60000;
  if (log) next.lastLogAt = t;
  return { next, log, warn, rounds: next.rounds };
}

module.exports = {
  decide, keepAliveReason, countLivePages, statusNote, sinceFor, lockKeysFor, hasLockFor, cdpNote,
  MEMORY_SESSION, HEARTBEAT_TTL_MS, AUTO_BLANK_SRCS,
};
