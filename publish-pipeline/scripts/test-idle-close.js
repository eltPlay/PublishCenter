// test-idle-close.js —— 空闲 Chrome 实例自动回收的回归测试
// 跑法: node scripts/test-idle-close.js
//
// 为什么要有这个测试：这条逻辑会**真的关掉浏览器实例**（关错了要么打断正在跑的批次，
// 要么把顺企/网易号那种"关了要重授权"的登录态一起关掉、逼人工重新授权）。顺企的理由 0915 已两次订正：
// ①不是内存会话（实测 uid/user_token 是到 2026-09-22 的持久 Cookie）；②「我方自动授权流程会不会写这两个
// Cookie」这件事**不再靠人工复查**，改由 lib/session-state.js 在决策时刻**现场读实例 Cookie**判定
// （persistentOk）：判为真 → 按普通平台可关，判为假/判不了 → 保守不关。所以判据全部写成
// 纯函数 + 断言，且把"危险平台永不自动关"钉死在测试里。
const fs = require('fs');
const path = require('path');
const idle = require(path.join(__dirname, '..', 'lib', 'idle-close.js'));
const platforms = require(path.join(__dirname, '..', 'auth-manager', 'platforms.js'));

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
const NOW = Date.now();
const MIN = 60000;
const base = { now: NOW, minAgeMin: 30, hasLock: false, heartbeatAgeMs: null, livePages: 0, running: true, idleSince: null };
const D = (o) => idle.decide(Object.assign({}, base, o));

// ---------- A. 危险平台永不自动关 ----------
console.log('\nA. 保守不关的平台（顺企=现场判定未确认为持久 Cookie；keepAuthWindow=会话态登录，关窗即失效）');
assert('顺企网：没给判定（persistentOk 缺失）→ 保守不关',
  D({ platform: 'shunqi', pf: platforms.shunqi }).action === 'skip'
  && /顺企/.test(D({ platform: 'shunqi', pf: platforms.shunqi }).reason),
  D({ platform: 'shunqi', pf: platforms.shunqi }));
assert('顺企网：现场判为「绑定 Cookie 是会话级/缺失」（persistentOk=false）→ 保守不关',
  D({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: false }).action === 'skip'
  && /会话级|缺失/.test(D({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: false }).reason));
assert('顺企网：现场判为持久 Cookie（persistentOk=true）→ 不再受保活约束（连不上/存活都不拦）',
  idle.keepAliveReason('shunqi', platforms.shunqi, true) === null
  && D({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, livePages: 0, idleSince: NOW - 600 * MIN }).action === 'close');
assert('标了 keepAuthWindow 的平台（会话态登录）→ skip（用合成平台测机制；现网无平台使用该字段）',
  D({ platform: 'fake-keepauth', pf: { keepAuthWindow: true } }).action === 'skip'
  && /keepAuthWindow|会话级/.test(D({ platform: 'fake-keepauth', pf: { keepAuthWindow: true } }).reason),
  D({ platform: 'fake-keepauth', pf: { keepAuthWindow: true } }));
// 0916：网易号摘掉 keepAuthWindow 后必须变成**可回收**（用户定：发布/存草稿都不需要窗口在）
assert('网易号已摘掉 keepAuthWindow → 空闲够久即可回收（不再保活）',
  idle.keepAliveReason('netease', platforms.netease) === null
  && D({ platform: 'netease', pf: platforms.netease, livePages: 0, idleSince: NOW - 600 * MIN }).action === 'close',
  idle.keepAliveReason('netease', platforms.netease));
assert('即使空闲 10 小时也不会关顺企',
  D({ platform: 'shunqi', pf: platforms.shunqi, idleSince: NOW - 600 * MIN }).action === 'skip');
assert('keepAuthWindow 之外没有别的保活来源（普通平台返回 null）',
  idle.keepAliveReason('toutiao', platforms.toutiao) === null
  && idle.keepAliveReason('weixin', platforms.weixin) === null);

// ---------- B. 忙时不许关 ----------
console.log('\nB. 正在干活的信号（命中即不关，且空闲计时清零）');
assert('有发布锁 → skip 且 idleSince 归零',
  (function () { const d = D({ platform: 'kuaishou', pf: platforms.kuaishou, hasLock: true, idleSince: NOW - 600 * MIN }); return d.action === 'skip' && d.idleSince === null; })());
assert('有 .publishing 心跳（5 分钟前）→ skip',
  D({ platform: 'kuaishou', pf: platforms.kuaishou, heartbeatAgeMs: 5 * MIN }).action === 'skip');
assert('心跳过期（16 分钟前）→ 不算忙，可继续计时',
  D({ platform: 'kuaishou', pf: platforms.kuaishou, heartbeatAgeMs: 16 * MIN }).action === 'arm');
assert('实例里有活页面（非 about:blank）→ skip',
  D({ platform: 'kuaishou', pf: platforms.kuaishou, livePages: 2 }).action === 'skip');
assert('about:blank / file:// / devtools:// 都算空白页（保活页不该被当成"有人在用"）',
  idle.countLivePages([{ url: 'about:blank' }, { url: 'file:///C:/x.html' }, { url: 'devtools://x' }]) === 0);
assert('URL 为空/未知的页面算「活」——不确定就不敢关（保守）',
  idle.countLivePages([{ url: '' }, { url: null }]) === 2);
assert('真实站点页面算「活」', idle.countLivePages([{ url: 'https://cp.kuaishou.com/article/manage/video' }]) === 1);
assert('实例未运行 → skip', D({ platform: 'kuaishou', pf: platforms.kuaishou, running: false }).action === 'skip');
assert('idleCloseMin=0（用户关掉该功能）→ skip',
  D({ platform: 'kuaishou', pf: platforms.kuaishou, minAgeMin: 0, idleSince: NOW - 600 * MIN }).action === 'skip');

// ---------- C. 连续空闲才关 ----------
console.log('\nC. 必须「连续」空闲满阈值（防止刚停就被关）');
assert('首次观察到空闲 → arm（只计时，不关）',
  (function () { const d = D({ platform: 'kuaishou', pf: platforms.kuaishou }); return d.action === 'arm' && d.idleSince === NOW; })());
assert('空闲 29 分钟 → wait（还没到 30）',
  D({ platform: 'kuaishou', pf: platforms.kuaishou, idleSince: NOW - 29 * MIN }).action === 'wait');
assert('空闲 30 分钟 → close',
  D({ platform: 'kuaishou', pf: platforms.kuaishou, idleSince: NOW - 30 * MIN }).action === 'close');
assert('活页面挡住时，理由里带上第一个活页面 URL（0918：只给个数事后查不出是谁）',
  /实例内有 1 个活页面[^]*https:\/\/mp\.toutiao\.com\//.test(
    D({ platform: 'kuaishou', pf: platforms.kuaishou, livePages: 1,
        liveSample: 'https://mp.toutiao.com/profile_v4/graphic/articles' }).reason));
assert('没给 URL 时不硬拼冒号（保持旧文案）',
  /实例内有 2 个活页面（可能有人正在操作）$/.test(
    D({ platform: 'kuaishou', pf: platforms.kuaishou, livePages: 2 }).reason));
assert('中途被占用过（idleSince 归零后重新 arm）→ 不会按旧计时关掉',
  (function () {
    const busy = D({ platform: 'kuaishou', pf: platforms.kuaishou, hasLock: true, idleSince: NOW - 120 * MIN });
    const after = D({ platform: 'kuaishou', pf: platforms.kuaishou, idleSince: busy.idleSince });
    return busy.idleSince === null && after.action === 'arm';
  })());
assert('close 的理由里带上空闲分钟数（日志可追溯）',
  /连续空闲/.test(D({ platform: 'kuaishou', pf: platforms.kuaishou, idleSince: NOW - 45 * MIN }).reason));

// ---------- D. 接线存在性（别删了都不知道） ----------
console.log('\nD. server.js 接线存在性（0911 五处接线教训：逻辑写了但没接上等于没写）');
const srv = fs.readFileSync(path.join(__dirname, '..', 'auth-manager', 'server.js'), 'utf8');
assert('server.js 引入了 lib/idle-close', /require\('\.\.\/lib\/idle-close'\)/.test(srv));
assert('server.js 用 CDP 优雅关实例（Browser.close，不是只断连接）', /cdp\.closeBrowser\(/.test(srv));
assert('server.js 有周期巡检（setInterval 调 reapIdleInstances）', /setInterval\(\(\) => \{ reapIdleInstances/.test(srv));
assert('关闭前读发布锁并剔除残锁（publock.isStale）', /publock\.list\(\)\.filter\(\(l\) => !publock\.isStale\(l\)\)/.test(srv));
assert('阈值可配（config.json idleCloseMin）', /idleCloseMin/.test(srv));
assert('session-expiry.js 与 idle-close.js 共用同一份 CDP 实现（lib/cdp.js）',
  /require\('\.\.\/lib\/cdp'\)/.test(fs.readFileSync(path.join(__dirname, '..', 'auth-manager', 'session-expiry.js'), 'utf8')));

// ---------- E. 状态明细与卡住告警（0918 加：治「没有日志 ≠ 没事」的歧义） ----------
console.log('\nE. statusNote：被挡时要有痕迹、明细只落文件、卡住只报一次');
const SN = (o) => idle.statusNote(Object.assign(
  { now: NOW, skipSince: null, lastNoteAt: null, stuckReported: false, noteEveryMin: 60, stuckMin: 180 }, o));
assert('不在被挡状态（skipSince=null）→ 不写明细',
  SN({}).note === false && SN({}).sinceMin === null);
assert('首次进入被挡 → 立刻写一条明细（这样「没日志」就不再可能是「一直被挡」）',
  SN({ skipSince: NOW - 1 * MIN }).note === true);
assert('节流：距上次明细不足 60 分钟 → 不重复写（用例需在被挡 <180 分钟内，否则是卡住告警的路径）',
  SN({ skipSince: NOW - 100 * MIN, lastNoteAt: NOW - 30 * MIN }).note === false);
assert('节流：距上次明细满 60 分钟 → 再写一条',
  SN({ skipSince: NOW - 100 * MIN, lastNoteAt: NOW - 61 * MIN }).note === true);
assert('卡住阈值：被挡 179 分钟不报、180 分钟报',
  SN({ skipSince: NOW - 179 * MIN }).stuckFirst === false
  && SN({ skipSince: NOW - 180 * MIN }).stuckFirst === true);
assert('卡住只报一次（已报过就不再报，即使还没到下一次明细节流）',
  SN({ skipSince: NOW - 400 * MIN, lastNoteAt: NOW - 5 * MIN, stuckReported: true }).stuckFirst === false
  && SN({ skipSince: NOW - 400 * MIN, lastNoteAt: NOW - 5 * MIN, stuckReported: true }).note === false);
assert('stuckMin=0 → 关闭卡住告警（只留明细）',
  SN({ skipSince: NOW - 999 * MIN, stuckMin: 0 }).stuckFirst === false);
assert('sinceMin 回报被挡了多久（日志文案要用它）',
  Math.round(SN({ skipSince: NOW - 95 * MIN }).sinceMin) === 95);

console.log('\nF. 接线存在性（明细与卡住告警必须真的接上，且不能把控制台吵起来）');
assert('server.js 用了 statusNote', /idleClose\.statusNote\(/.test(srv));
assert('明细只落文件、默认不上控制台（idleFile 的第二参为 falsy）',
  /function idleFile\(msg, toConsole\) \{ idleWrite\(msg, !!toConsole\); \}/.test(srv));
assert('卡住告警走控制台（idleFile(warn, true)，普通明细走 idleFile(head) 只落文件）',
  /idleFile\(warn, true\)/.test(srv) && /idleFile\(head\);/.test(srv));
assert('卡住告警文案点明「无法回收 + 判据④」，别只给个数字',
  /无法回收/.test(srv) && /判据④/.test(srv));
assert('时间戳改本地（不再用 toISOString 写 idle-close.log）',
  /function localStamp\(/.test(srv) && !/toISOString\(\)\.slice\(0, 19\)/.test(srv));
assert('新增两个阈值可配（idleNoteEveryMin / idleStuckNotifyMin）',
  /idleNoteEveryMin/.test(srv) && /idleStuckNotifyMin/.test(srv));

// ---- 心跳 TTL 单一来源（0920：原来 driver/idle-close/open-platform 各写一份 15 分钟，无校验） ----
const hb = require(path.join(__dirname, '..', 'lib', 'heartbeat.js'));
assert('idle-close 导出的 TTL 就是 heartbeat.js 那一份（不是又抄的数）',
  idle.HEARTBEAT_TTL_MS === hb.HEARTBEAT_TTL_MS, idle.HEARTBEAT_TTL_MS + 'ms');
assert('TTL 仍为 15 分钟（AGENTS.md「isPublishing 的 15 分钟 TTL 别动」口径）',
  hb.HEARTBEAT_TTL_MS === 15 * 60 * 1000 && hb.HEARTBEAT_TTL_MIN === 15);
for (const [rel, label] of [['../lib/driver.js', 'driver'], ['../scripts/open-platform.js', 'open-platform']]) {
  const srcTxt = fs.readFileSync(path.join(__dirname, rel), 'utf8');
  assert(label + ' 不再自带 TTL 字面量，改为 require lib/heartbeat',
    !/(HEARTBEAT_TTL_\w+)\s*=\s*1?5(\s*\*\s*60)?/.test(srcTxt) && /require\(.*heartbeat.\)/.test(srcTxt));
}
assert('driver 与 open-platform 用的是同一个 .publishing 文件名规则',
  /publishingFile/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', 'driver.js'), 'utf8'))
  && hb.publishingFile('P') === path.join('P', '.publishing'));

// ---------- G. headless 外部实例的年龄闸（0921：GEO 后台 9222 挂了 5 天） ----------
// 0921 实测取证：pid 18240 / --headless=new / 端口 9222 / profile=C:/Users/user/.workbuddy/chrome-profile-geo，
// 启动于 09-16 07:12，处置时已连续跑 7355 分钟（≈5.1 天）、攒了 13 个页面（6 个 official_sites + 4 个 brand_articles
// + 1 个 wsy_pub 登录页——正好等于 09-16 起每天的 GEO 官网批次各漏一个，天数对得上）。它躲过回收有两个原因，都要钉住：
//   ① server.js 的认账判据是「profile 落在 publish-pipeline/profiles/ 且能解析出企业+平台」，这个 profile 根本不在范围内；
//   ② 判据④「有活页面就不关」对 headless 是错的——headless 没有人在操作，残留页面正是**泄漏的症状**本身
//     （同一判据曾把 toutiao 挡了 2120 分钟）。
// 所以：外部实例在 config 里登记后，按「进程年龄超上限 = 整机回收」处理；headful 平台实例的判据一个字都不改。
console.log('\nG. 外部托管实例（GEO 后台 9222）：残留页面不算"有人在用"，超龄即整机回收');
const EXT = (o) => D(Object.assign({ platform: 'geo-9222', pf: {}, maxAgeMin: 90, procAgeMs: 95 * MIN, livePages: 13 }, o));
assert('超龄（95 分 > 上限 90）+ 有残留页面 → close（这正是判据④过去会挡死的情形）',
  EXT({}).action === 'close', EXT({}));
assert('未超龄（89 分）+ 有残留页面 → 仍 skip（正在干活的一刻不误关）',
  EXT({ procAgeMs: 89 * MIN }).action === 'skip', EXT({ procAgeMs: 89 * MIN }));
assert('超龄关闭的理由要能诊断：带「超龄」与残留页面数（沿用 0918「别只给个数」的口径）',
  /超龄/.test(EXT({}).reason) && /13 个残留页面/.test(EXT({}).reason), EXT({}).reason);
assert('超龄但**有发布锁** → 不关（年龄闸排在锁之后，批次不被拦腰）',
  EXT({ hasLock: true }).action === 'skip' && /发布锁/.test(EXT({ hasLock: true }).reason), EXT({ hasLock: true }));
assert('超龄但**心跳新鲜**（5 分钟前）→ 不关',
  EXT({ heartbeatAgeMs: 5 * MIN }).action === 'skip', EXT({ heartbeatAgeMs: 5 * MIN }));
assert('超龄但拿不到进程年龄（procAgeMs 缺失）→ 保守退回原判据 skip，不猜',
  EXT({ procAgeMs: null }).action === 'skip', EXT({ procAgeMs: null }));
assert('外部实例页面清干净后，原有「连续空闲满阈值即关」照样生效（年龄闸不是唯一出路）',
  EXT({ livePages: 0, procAgeMs: 5 * MIN, idleSince: NOW - 60 * MIN }).action === 'close');
assert('idleCloseMin=0（用户明确关掉自动回收）→ 超龄也不关',
  EXT({ minAgeMin: 0 }).action === 'skip', EXT({ minAgeMs: 0 }));
// 不伤害现网：没登记 maxAgeMin 的 headful 平台实例，判据必须与改造前逐字一致
assert('普通 headful 平台实例（未声明 maxAgeMin）即使进程挂了 10 天也不因年龄被关',
  D({ platform: 'toutiao', pf: platforms.toutiao, livePages: 1, procAgeMs: 10 * 24 * 60 * MIN }).action === 'skip',
  D({ platform: 'toutiao', pf: platforms.toutiao, livePages: 1, procAgeMs: 10 * 24 * 60 * MIN }));
assert('未声明 maxAgeMin 时，年龄参数完全不起作用（无残留页面仍按连续空闲走）',
  D({ platform: 'kuaishou', pf: platforms.kuaishou, livePages: 0, procAgeMs: 10 * 24 * 60 * MIN, idleSince: NOW - 29 * MIN }).action === 'wait');

console.log('\nG2. 接线存在性（登记与数据源都得上钩，否则年龄闸是空转）');
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
assert('config.json 声明了 externalInstances，且 9222 用「端口+profile 特征串」双条件认账',
  Array.isArray(cfg.externalInstances) && cfg.externalInstances.some((x) =>
    Number(x.port) === 9222 && x.uddIncludes && /chrome-profile-geo/.test(x.uddIncludes) && x.maxAgeMin > 0),
  cfg.externalInstances);
assert('server.js 把外部实例一并枚举进巡检（一次进程清单喂两份名单，不是另起一套回收逻辑）',
  /listOurInstances\(rows\)\.concat\(listExternalInstances\(rows\)\)/.test(srv), 'server.js 缺外部实例接线');
assert('外部实例认账＝端口 + udd 特征串**双条件**（只认端口会误收恰好漂到该端口的平台实例）',
  /=== String\(spec\.port\)/.test(srv) && /includes\(spec\.uddIncludes\)/.test(srv));
assert('decide 真的收到 procAgeMs 与 maxAgeMin（年龄闸的数据源接上了）',
  /procAgeMs:/.test(srv) && /maxAgeMin: inst\.maxAgeMin/.test(srv));
assert('平台实例恒不带年龄闸（listOurInstances 里写死 maxAgeMin: 0）',
  /maxAgeMin: 0/.test(srv));
assert('0908 元规则：登记形状不对不许静默当成「没有外部实例」，必须报 ⚠',
  /缺 port\/uddIncludes\/maxAgeMin/.test(srv));
assert('list-chrome-instances.ps1 输出进程创建时间（年龄闸的数据源）',
  /createdAt/i.test(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'list-chrome-instances.ps1'), 'utf8')));


// ===== G3. 1030 判据⑦：自动化留痕的活页面被挡够久 ⇒ 收页面不收实例 =====
console.log('\nG3. 判据⑦（自动化留痕的温和超龄闸：blank）');
const SRV2 = srv;   // 下面接线断言复用同一份 server.js 源码
const BLK = { livePages: 1, liveSample: 'https://cp.11467.com/home/personal/index', blankAfterMin: 180 };
assert('被挡 100 分钟（未到 180）→ 仍 skip，不 blank',
  D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'watch-auto', stuckMin: 100 }, BLK)).action === 'skip');
assert('被挡 200 分钟 + src=watch-auto（open-platform 不带 --hold）→ blank',
  D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'watch-auto', stuckMin: 200 }, BLK)).action === 'blank');
assert('被挡 200 分钟 + src=publish（发布管线/站点自开残留页）→ blank',
  D(Object.assign({ platform: 'toutiao', pf: platforms.toutiao, heartbeatSrc: 'publish', stuckMin: 200 }, BLK)).action === 'blank');
assert('⚠ 人工 --hold（src=watch）被挡 3 天也**绝不** blank',
  D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'watch', stuckMin: 4320 }, BLK)).action === 'skip');
assert('没有心跳或 src 不认识 → 保守 skip（宁可继续挂着并告警）',
  D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: null, stuckMin: 600 }, BLK)).action === 'skip'
  && D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'manual', stuckMin: 600 }, BLK)).action === 'skip');
assert('blankAfterMin=0 ⇒ 本闸关闭（与改判据前行为一字不差）',
  // ⚠ BLK 必须放前面：它自带 blankAfterMin:180，放后面会把这里的 0 覆盖掉（第一次跑就是被这条骗红的）
  D(Object.assign({}, BLK, { platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'watch-auto', stuckMin: 600, blankAfterMin: 0 })).action === 'skip');
assert('②③优先：有发布锁时即使被挡 600 分钟也不 blank',
  D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'watch-auto', stuckMin: 600, hasLock: true }, BLK)).action === 'skip');
assert('②③优先：15 分钟内的心跳（正在发/篇间休息）不 blank',
  D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'publish', stuckMin: 600, heartbeatAgeMs: 5 * MIN }, BLK)).action === 'skip');
assert('顺企网 persistentOk 判不了时也不 blank（①优先于⑦）',
  D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: null, heartbeatSrc: 'watch-auto', stuckMin: 600 }, BLK)).action === 'skip');
assert('blank 不顺手关实例（action 必须是 blank 而不是 close，且计时归零）',
  (function () { const d = D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'watch-auto', stuckMin: 600, idleSince: NOW - 600 * MIN }, BLK)); return d.action === 'blank' && d.idleSince === null; })());
assert('reason 里带得上「连续被挡多少分钟/阈值/src」，事后看得出是哪条闸放的行',
  (function () { const d = D(Object.assign({ platform: 'shunqi', pf: platforms.shunqi, persistentOk: true, heartbeatSrc: 'watch-auto', stuckMin: 200 }, BLK)); return /200 分钟/.test(d.reason) && /180 分钟/.test(d.reason) && /watch-auto/.test(d.reason); })());

console.log('\nG3b. 判据⑦的接线（数据源与动作都得落地，否则又是一条只写在注释里的闸）');
assert('server.js 把 heartbeatSrc 从心跳里读出来（原来只算 mtime，src 无从判定）',
  /driver\.readPublishing\(inst\.udd\)/.test(SRV2) && /heartbeatSrc = hb\.src/.test(SRV2));
assert('server.js 把 stuckMin 与 blankAfterMin 传进 decide',
  /stuckMin: stuckMinNow/.test(SRV2) && /blankAfterMin: IDLE_BLANK_AFTER_MIN/.test(SRV2));
assert("server.js 真有 'blank' 分支，并调 lib/browser-cleanup 的 sweepPages（收页面不收实例）",
  /else if \(d\.action === 'blank'\)/.test(SRV2) && /sweepPages\(iport/.test(SRV2));
assert('阈值取自 config.idleBlankAfterMin（缺省 180），且允许 0 关闭',
  /idleBlankAfterMin === 'number'\) IDLE_BLANK_AFTER_MIN = cfg\.idleBlankAfterMin/.test(SRV2) && cfg.idleBlankAfterMin === 180);
assert('open-platform.js：不带 --hold 写 watch-auto、带 --hold 仍写 watch',
  /opt\.hold \? 'watch' : 'watch-auto'/.test(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'open-platform.js'), 'utf8')));
assert('driver.shouldRecycle 同时认 watch 与 watch-auto（批末回收的人类/脚本保护面没被这次改动缩小）',
  /WATCH_SRCS = \['watch', 'watch-auto'\]/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', 'driver.js'), 'utf8')));
assert('idle-stuck 清单落 auth-state/idle-stuck.json 并由 /api/publish/feed 带出（告警要有出口）',
  /auth-state', 'idle-stuck\.json|idle-stuck\.json/.test(SRV2) && /live: \{ locks, publishing, idleStuck \}/.test(SRV2));
assert('卡住清单读取带 24 小时陈旧过滤（9876 崩在写之前不会把僵尸清单挂在看板上一整天）',
  /24 \* 3600 \* 1000/.test(SRV2));
assert('被挡计时随 idle-stuck.json 落盘并在启动时回填（否则每次重启都从 0 再数，⑦与卡住告警永远触发不了）',
  // 正则必须带上下文：`skipSince: skipSinceMap` 这种裸写法会被 statusNote 调用处的
  // `skipSince: skipSinceMap[instKey]` 蒙混过关（变异自检实测：抹掉落盘行仍然命中＝永真摆设）
  /items: list, skipSince: timing, cdp \}/.test(SRV2)
    && /readIdleStuck\(\)\.skipSince \|\| \{\}/.test(SRV2)
    && /被挡计时已从 auth-state\/idle-stuck\.json 恢复/.test(SRV2));
assert('登记门槛＝满一个巡检轮次（重启后立刻能看见谁收不掉），stuck 与否单独按 idleStuckNotifyMin 标',
  /mins >= Math\.max\(1, IDLE_CHECK_MIN\)/.test(SRV2) && /stuck: !\(IDLE_STUCK_MIN > 0\) \|\| mins >= IDLE_STUCK_MIN/.test(SRV2));

console.log('\nH. E1 被挡计时的归属（换过实例就不许继承 2226 分钟）');
const SF = (o, i, n) => idle.sinceFor(o, i, n || NOW);
assert('没有旧计时 → 什么都不继承（也不报 reset）',
  SF(null, { pid: 100, createdAtMs: NOW - 1000 }).since === null
  && SF(null, { pid: 100, createdAtMs: NOW - 1000 }).reset === false);
assert('同一 pid + 同一创建时间 → 继承（这就是 1030 要的跨重启续计）',
  SF({ since: NOW - 90 * MIN, pid: 100, createdAtMs: NOW - 3600 * MIN },
    { pid: 100, createdAtMs: NOW - 3600 * MIN }).since === NOW - 90 * MIN);
assert('pid 变了 → 归零，理由点名换了实例（10-31→11-02 那条 2226 分钟的根因）',
  (function () {
    const r = SF({ since: NOW - 2226 * MIN, pid: 100, createdAtMs: NOW - 3000 * MIN },
      { pid: 200, createdAtMs: NOW - 2 * MIN });
    return r.since === null && r.reset === true && /pid 100 → 200/.test(r.reason);
  })());
assert('pid 相同但创建时间差 >2 秒（Windows 复用 pid）→ 也归零',
  SF({ since: NOW - 90 * MIN, pid: 100, createdAtMs: NOW - 3600 * MIN },
    { pid: 100, createdAtMs: NOW - 10 * MIN }).reset === true);
assert('创建时间只有秒级/取整差（<2 秒）→ 仍算同一个进程',
  SF({ since: NOW - 90 * MIN, pid: 100, createdAtMs: NOW - 3600 * MIN + 800 },
    { pid: 100, createdAtMs: NOW - 3600 * MIN }).since === NOW - 90 * MIN);
assert('旧格式（裸时间戳、没有 pid）→ 归零并说明原因（宁可多数一遍）',
  (function () { const r = SF({ since: NOW - 2226 * MIN }, { pid: 100, createdAtMs: NOW - 60 * MIN }); return r.reset && /旧格式/.test(r.reason); })());
assert('计时超 24 小时 → 归零（陈旧账不继承）',
  SF({ since: NOW - 25 * 3600 * 1000, pid: 100, createdAtMs: NOW - 25 * 3600 * 1000 },
    { pid: 100, createdAtMs: NOW - 25 * 3600 * 1000 }).reset === true);
assert('计时落在将来（时钟回拨）→ 归零，不拿负数当"刚被挡"',
  SF({ since: NOW + 10 * MIN, pid: 100, createdAtMs: NOW - MIN }, { pid: 100, createdAtMs: NOW - MIN }).reset === true);
assert('本轮拿不到 pid → 归零（没有证据就不继承）',
  SF({ since: NOW - 30 * MIN, pid: 100, createdAtMs: NOW - MIN }, { pid: null, createdAtMs: null }).reset === true);

console.log('\nI. E2 外部实例的锁键（GEO后台/9222 与 企业/平台 对不上）');
const EXT_INST = { external: true, ent: 'GEO后台/9222', platform: '__external__', pid: 7, port: '9222' };
const PLAT_INST = { ent: '示例企业D', platform: 'toutiao', pid: 8 };
assert('平台实例只认 企业/平台（0915 口径不变）',
  JSON.stringify(idle.lockKeysFor(PLAT_INST)) === JSON.stringify(['示例企业D/toutiao']), idle.lockKeysFor(PLAT_INST));
assert('外部实例认它自己的 instKey（GEO后台/9222）',
  idle.lockKeysFor(EXT_INST).includes('GEO后台/9222'), idle.lockKeysFor(EXT_INST));
assert('config 声明的 lockKeys 一并认，且去重',
  (function () {
    const k = idle.lockKeysFor(Object.assign({}, EXT_INST, { lockKeys: ['示例企业A/geo', 'GEO后台/9222', ''] }));
    return k.length === 2 && k.includes('示例企业A/geo') && k.includes('GEO后台/9222');
  })());
assert('锁集合里有 GEO后台/9222 ⇒ hasLock 命中（旧实现这里恒 false）',
  idle.hasLockFor(EXT_INST, new Set(['GEO后台/9222']), new Set()) === 'GEO后台/9222');
assert('锁集合里有 config 声明的键 ⇒ 也算持锁',
  idle.hasLockFor(Object.assign({}, EXT_INST, { lockKeys: ['示例企业A/geo'] }), new Set(['示例企业A/geo']), new Set()) === '示例企业A/geo');
assert('进程内在途（ent\\0platform）⇒ 也算持锁',
  idle.hasLockFor(PLAT_INST, new Set(), new Set(['示例企业D\u0000toutiao'])) === '示例企业D\u0000toutiao');
assert('都没有 ⇒ 不算持锁（不能把空集合当命中）',
  idle.hasLockFor(EXT_INST, new Set(), new Set()) === ''
  && idle.hasLockFor(PLAT_INST, null, null) === '');
assert('接线后的效果：9222 在跑且持锁 ⇒ decide 返回 skip（判据⑥不再砍正在跑的链路）',
  (function () {
    const hasLock = idle.hasLockFor(EXT_INST, new Set(['GEO后台/9222']), new Set()) !== '';
    const d = D({ platform: 'geo-9222', pf: {}, maxAgeMin: 240, procAgeMs: 300 * MIN, livePages: 13, hasLock });
    return d.action === 'skip' && /发布锁/.test(d.reason);
  })());

console.log('\nJ. E3 CDP 不可达要留痕（连不上就不动实例，但必须说得出"几轮了、为什么"）');
const CN = (o) => idle.cdpNote(Object.assign({ now: NOW, prev: null, error: 'ECONNREFUSED', noteEveryMin: 60, warnRounds: 3 }, o));
assert('第一轮就落一行（"看不到"这件事第一次发生就要有痕迹）',
  CN({}).rounds === 1 && CN({}).log === true && CN({}).warn === false);
assert('一小时内第二轮 → 计数 +1，但不重复刷日志',
  (function () { const r = CN({ prev: { rounds: 1, since: NOW - 10 * MIN, lastLogAt: NOW - 10 * MIN } }); return r.rounds === 2 && r.log === false; })());
assert('满一小时 → 再落一行（节流与状态明细同一口径）',
  CN({ prev: { rounds: 5, since: NOW - 5 * 3600 * 1000, lastLogAt: NOW - 61 * MIN } }).log === true);
assert('恰好到告警阈值那轮 → 进控制台（只此一次，不在每轮重复喊）',
  (function () { const r = CN({ prev: { rounds: 2, since: NOW - 40 * MIN, lastLogAt: NOW - 1 * MIN } }); return r.warn === true && r.log === true && r.rounds === 3; })()
  && CN({ prev: { rounds: 3, since: NOW - 50 * MIN, lastLogAt: NOW - 1 * MIN } }).warn === false);
assert('错误原文带进状态（事后不必再猜是拒连还是超时）',
  CN({ error: 'ECONNREFUSED 127.0.0.1:9222' }).next.lastError === 'ECONNREFUSED 127.0.0.1:9222');
assert('warnRounds=0 ⇒ 关闭控制台告警（只留文件明细）',
  CN({ prev: { rounds: 2, since: NOW - 40 * MIN, lastLogAt: NOW - 1 * MIN }, warnRounds: 0 }).warn === false);

console.log('\nK. E1–E3 的接线（判据写了但 server.js 没接上＝又一条只写在注释里的闸）');
assert('server.js 用 sinceFor 复检计时归属', /idleClose\.sinceFor\(/.test(SRV2));
assert('server.js 维护 skipMetaMap（计时属于哪个 pid）', /skipMetaMap/.test(SRV2));
assert('idle-stuck.json 写的是带归属的对象（不是裸时间戳）',
  /skipSince: timing/.test(SRV2) && /pid: m\.pid \|\| null/.test(SRV2));
assert('启动回填只接带 pid 的条目，旧格式明确丢弃并说明',
  /旧格式没有 pid 归属/.test(SRV2));
assert('hasLock 走 hasLockFor（外部实例的锁键不再恒 false）', /idleClose\.hasLockFor\(/.test(SRV2));
assert('inflight 建成集合再查（不再只查一个 ent\\0platform 键）', /filter\(\(k\) => inflight\[k\]\)/.test(SRV2));
assert('外部实例可声明 heartbeatFile（标记文件新鲜＝在用）', /inst\.heartbeatFile/.test(SRV2));
assert('CDP 失败走 cdpNote 并按实例记账', /idleClose\.cdpNote\(/.test(SRV2) && /cdpFailMap\[instKey\]/.test(SRV2));
assert('CDP 恢复时清账并说明此前几轮不可达', /CDP 已恢复/.test(SRV2));
assert('告警轮次可配（idleCdpWarnRounds），不是写死的魔法数', /IDLE_CDP_WARN_ROUNDS/.test(SRV2));
const geoChromeSrc = fs.readFileSync(path.join(__dirname, '..', '..', '工具脚本', 'geo_chrome.js'), 'utf8');
assert('GEO 侧写 src=publish 心跳（外部实例的「正在用」信号就靠它）',
  /publishingFile\(/.test(geoChromeSrc) && /src: 'publish'/.test(geoChromeSrc));
assert('心跳有写入上限（脚本挂死不会让实例永远活着，判据⑥仍能接管）',
  /GEO_HB_MAX_MS/.test(geoChromeSrc));

console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
