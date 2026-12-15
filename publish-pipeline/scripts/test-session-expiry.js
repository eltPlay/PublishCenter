// test-session-expiry.js —— 9876「预计到期」数据层的回归测试
// 跑法: node scripts/test-session-expiry.js
//
// 为什么要有这个测试：「预计到期」原来算的是「上次检测时间 + 预估天数」——每点一次检测就往后滑，
// 与会话无关（0914 用户反馈数字有误的根因）。改成读 Cookie 真实 expires_utc 后，错一处就会给出
// 一个**看着很合理但完全错误**的日期（比如取到别的站点上同名 Cookie 的短日期），肉眼查不出来。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
// python 子进程锁 UTF-8（管道下 Python 退回 ANSI 代码页 cp936，脚本一打 ✅/⚠ 就 UnicodeEncodeError）；
// 本文件那几个 execFileSync 都捕获 stdout，属同一坑的覆盖面。门禁＝selfcheck「python 调用点锁 UTF-8」节。
const PY_UTF8_ENV = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });

const am = path.join(__dirname, '..', 'auth-manager');
const se = require(path.join(am, 'session-expiry.js'));
const platforms = require(path.join(am, 'platforms.js'));
const cfg = JSON.parse(fs.readFileSync(path.join(am, 'auth-cookies.json'), 'utf8'));

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
function pyExe() {
  const ws = path.resolve(__dirname, '..', '..');
  for (const pyCand of [path.join(ws, 'runtime', 'python', 'python.exe'), 'python']) {
    try { execFileSync(pyCand, ['-c', 'pass'], { stdio: 'ignore', env: PY_UTF8_ENV }); return pyCand; } catch (_) {}
  }
  return null;
}
const DAY = 86400000;
const now = Date.now();

// ---------- A. pickBinding：域名过滤 + 取最早到期 ----------
console.log('\nA. pickBinding 选 Cookie（取最早失守的那个，且必须限定平台自己的域）');
const toutiaoPicks = se.pickBinding('toutiao', [
  { name: 'sessionid', domain: '.toutiao.com', expires: now + 60 * DAY, created: now },
  { name: 'sid_guard', domain: '.toutiao.com', expires: now + 360 * DAY, created: now },
  { name: 'uid_tt', domain: '.toutiao.com', expires: now + 60 * DAY, created: now },
  // 反例：同名 Cookie 挂在别的站点且更短——不过滤域就会取到这个 1 天的假日期
  { name: 'sessionid', domain: '.evil.com', expires: now + 1 * DAY, created: now },
  // 反例：不在名单里的短命设备 Cookie
  { name: 'ttwid', domain: '.toutiao.com', expires: now + 1 * DAY, created: now },
]);
assert('取到 60 天的 sessionid（不是别的域上 1 天的同名 Cookie）',
  toutiaoPicks.kind === 'cookie' && toutiaoPicks.cookie === 'sessionid'
  && Math.abs(toutiaoPicks.expiresAt - (now + 60 * DAY)) < 60000, toutiaoPicks);
assert('ttlDays 反推正确（60 天）', toutiaoPicks.ttlDays === 60, toutiaoPicks.ttlDays);

const weiboPicks = se.pickBinding('weibo', [
  { name: 'SUB', domain: '.weibo.com', expires: now + 365 * DAY, created: now },
  { name: 'ALF', domain: '.weibo.com', expires: now + 30 * DAY, created: now },
  { name: 'SUBP', domain: '.sina.com.cn', expires: now + 7 * DAY, created: now },
]);
assert('微博取 ALF（30 天），.sina.com.cn 的 7 天 SUBP 被域过滤掉',
  weiboPicks.cookie === 'ALF' && Math.abs(weiboPicks.expiresAt - (now + 30 * DAY)) < 60000, weiboPicks);

// ---------- B. 全是会话级 Cookie → session ----------
console.log('\nB. pickBinding 会话级判定');
const ses = se.pickBinding('netease', [
  // 0916 起网易号绑定清单收成 P_INFO 一条（实测 NTES_SESS/NTES_YWPT_UID 在该账号里根本不存在，
  // 而 NTESwebSI 是匿名访问就生成的指纹）——所以这里用「会话级的 P_INFO」造「全是会话级」的场景。
  { name: 'P_INFO', domain: '.163.com', expires: 0, created: now },
  { name: 'NTESwebSI', domain: 'mp.163.com', expires: 0, created: now },
]);
assert('全是会话级 Cookie → kind=session', ses.kind === 'session', ses);
const mixed = se.pickBinding('netease', [
  { name: 'P_INFO', domain: 'mp.163.com', expires: 0, created: now },
  { name: 'P_INFO', domain: '.163.com', expires: now + 30 * DAY, created: now },
]);
assert('会话级与有期混存 → 取有期的那个（30 天）', mixed.kind === 'cookie' && mixed.cookie === 'P_INFO', mixed);

// ---------- C. 一个都没命中 → none ----------
console.log('\nC. pickBinding 缺失判定');
assert('名单里的 Cookie 一个都不在 → kind=none',
  se.pickBinding('zhihu', [{ name: 'd_c0', domain: '.zhihu.com', expires: now + DAY, created: now }]).kind === 'none');
assert('平台未配置名单（一点号）→ kind=none + reason',
  se.pickBinding('yidian', [{ name: 'DID', domain: '.yidianzixun.com', expires: 0, created: now }]).reason === 'no-cookie-list');

// ---------- D. 清单一致性 ----------
console.log('\nD. auth-cookies.json ↔ platforms.js 清单一致性');
const cfgKeys = Object.keys(cfg).filter((k) => !k.startsWith('_'));
const pfKeys = Object.keys(platforms);
assert('平台清单双向一致（两边都不多不少）',
  cfgKeys.length === pfKeys.length && pfKeys.every((k) => cfgKeys.includes(k)),
  { 'only-platforms.js': pfKeys.filter((k) => !cfgKeys.includes(k)), 'only-auth-cookies.json': cfgKeys.filter((k) => !pfKeys.includes(k)) });
assert('除一点号外每个平台都配了 domains（否则同名 Cookie 会取到别的站）',
  cfgKeys.every((k) => (cfg[k].domains || []).length > 0 || k === 'yidian'),
  cfgKeys.filter((k) => !(cfg[k].domains || []).length));
assert('每个平台都有 cookies 数组字段', cfgKeys.every((k) => Array.isArray(cfg[k].cookies)));
// 0914 联网调研后加的规矩：每个平台必须把「这个天数凭什么」写成 evidence，
// 没有依据就写 level 低/无 并说明未找到——防止后人随手改数字（与 0908 元规则一致：规则要可机器校验）
assert('每个平台都写了调研依据 evidence（level + source）',
  cfgKeys.every((k) => cfg[k].evidence && cfg[k].evidence.level && cfg[k].evidence.source),
  cfgKeys.filter((k) => !(cfg[k].evidence && cfg[k].evidence.level && cfg[k].evidence.source)));
assert('HORIZON_DAYS 可信窗常量存在且为 90 天',
  se.HORIZON_DAYS === 90, se.HORIZON_DAYS);

// ---------- E. python 端到端（合成 profile：cookie/session/缺失 三态） ----------
console.log('\nE. python 端到端（合成 Cookies 库）');
const py = pyExe();
if (!py) {
  assert('runtime python 可用（读 Cookies 库的那一半靠它）', false, '找不到 python');
} else {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'se-fixture-'));
  const fixture = path.join(tmpRoot, 'mk.py');
  fs.writeFileSync(fixture, [
    'import sqlite3, os, sys, time',
    'root = sys.argv[1]',
    'def us(u): return int((u + 11644473600) * 1000000)',
    'def mk(ent, plat, rows):',
    '    d = os.path.join(root, ent, plat, "Default", "Network")',
    '    os.makedirs(d, exist_ok=True)',
    '    con = sqlite3.connect(os.path.join(d, "Cookies"))',
    '    con.execute("CREATE TABLE cookies (creation_utc INTEGER, host_key TEXT, name TEXT, value TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, last_access_utc INTEGER, has_expires INTEGER, is_persistent INTEGER, priority INTEGER, encrypted_value BLOB)")',
    '    con.executemany("INSERT INTO cookies (creation_utc,host_key,name,value,path,expires_utc,is_secure,is_httponly,last_access_utc,has_expires,is_persistent,priority,encrypted_value) VALUES (?,?,?,?,\'/\',?,1,1,0,1,1,1,X\'\')", rows)',
    '    con.commit(); con.close()',
    'now = time.time()',
    'mk("合成企业", "toutiao", [',
    '    (us(now), ".toutiao.com", "sessionid", "v", us(now + 60*86400)),',
    '    (us(now), ".toutiao.com", "sid_guard", "v", us(now + 360*86400)),',
    '    (us(now), ".evil.com", "sessionid", "v", us(now + 86400)),',
    '])',
    // 网易号：0916 起绑定清单只有 P_INFO（NTES_SESS 已不在清单里），故用「会话级的 P_INFO」
    'mk("合成企业", "netease", [(us(now), ".163.com", "P_INFO", "v", 0)])',
    // 1012 客户机头条实况：jar 里只剩身份 Cookie uid_tt、没有任何会话凭证 → 必须判「零凭证」而不是「读不到」
    'mk("合成企业二", "toutiao", [(us(now), ".toutiao.com", "uid_tt", "v", us(now + 60*86400))])',
    // channels 的 cookieGate=false（登录态在 localStorage）：库里一个清单内 Cookie 都没有也不该判零凭证
    'mk("合成企业二", "channels", [(us(now), ".weixin.qq.com", "not_a_listed_cookie", "v", us(now + 5*86400))])',
    '', // yidian 与 zhihu 故意不建：前者名单为空、后者应判 missing
  ].join('\n'), 'utf8');
  execFileSync(py, [fixture, tmpRoot], { stdio: 'ignore', env: PY_UTF8_ENV });

  const out = execFileSync(py, [path.join(__dirname, 'session-expiry.py'),
    '--enterprise', '合成企业', '--profiles-root', tmpRoot], { encoding: 'utf8', env: PY_UTF8_ENV });
  const j = JSON.parse(out);
  const p = j.platforms || {};
  assert('输出是合法 JSON 且含全部 15 个平台', Object.keys(p).length === 15, Object.keys(p).length);
  assert('toutiao：合成库里 cookie 60 天、别的域同名 1 天 → 取 60 天那个',
    p.toutiao.kind === 'cookie' && p.toutiao.cookie === 'sessionid'
    && Math.abs(p.toutiao.expiresAt - Date.now() - 60 * DAY) < 120000, p.toutiao);
  assert('netease：只有会话级 Cookie → kind=session', p.netease.kind === 'session', p.netease);
  assert('zhihu：没有 profile 目录 → status=missing', p.zhihu.status === 'missing', p.zhihu);
  assert('yidian：名单为空 → kind=none + no-cookie-list',
    p.yidian.kind === 'none' && p.yidian.reason === 'no-cookie-list', p.yidian);
  const p2 = JSON.parse(execFileSync(py, [path.join(__dirname, 'session-expiry.py'),
    '--enterprise', '合成企业二', '--profiles-root', tmpRoot], { encoding: 'utf8', env: PY_UTF8_ENV })).platforms || {};
  assert('头条只剩 uid_tt（无 sessionid/sid_tt）→ kind=none + reason=none-of-listed（真·零凭证）',
    p2.toutiao.kind === 'none' && p2.toutiao.reason === 'none-of-listed', p2.toutiao);
  assert('channels（cookieGate:false＝登录态不落 Cookie）→ reason=cookie-gate-off，不得被误判零凭证',
    p2.channels.kind === 'none' && p2.channels.reason === 'cookie-gate-off', p2.channels);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

// ---------- F. 真实 profile 冒烟（本机有数据才跑，不判定失败） ----------
console.log('\nF. 真实 profile 冒烟');
try {
  const out = execFileSync(py || 'python', [path.join(__dirname, 'session-expiry.py'),
    '--enterprise', '示例企业A'], { encoding: 'utf8', timeout: 30000, env: PY_UTF8_ENV });
  const p = JSON.parse(out).platforms || {};
  const dated = Object.entries(p).filter(([, r]) => r.kind === 'cookie');
  console.log('  ℹ 示例企业A：读到到期日 ' + dated.length + ' 个 → '
    + dated.map(([k, r]) => k + '=' + new Date(r.expiresAt).toISOString().slice(0, 10)).join(' '));
  assert('真实 profile 探针不崩、能给出结果', Object.keys(p).length === 15);
} catch (e) {
  console.log('  ℹ 跳过（本机没有该企业 profile 或 python 不可用）：' + String(e.message).slice(0, 80));
}

// ---------- G. view()：auth-state → 卡片 expiry 对象（UI 直接吃这个） ----------
// 这一段是唯一可能"编造日期"的地方（estimate/上限收敛/可信窗），单独钉住
console.log('\nG. view() 状态映射（auth-state → 卡片 expiry）');
const stDir = path.join(am, 'auth-state');
const stFile = path.join(stDir, '__test_session_expiry__.json');
try {
  const seeded = {
    toutiao: { status: 'authorized', sessionKind: 'cookie', sessionExpiresAt: now + 60 * DAY, sessionCookie: 'sessionid', sessionTtlDays: 60, sessionSource: 'file', sessionProbedAt: now, authAt: now },
    weixin: { status: 'authorized', sessionKind: 'session', sessionExpiresAt: null, sessionProbedAt: now },
    csdn: { status: 'authorized', sessionKind: 'none', sessionProbedAt: now, authAt: now - 5 * DAY },   // 读不到 Cookie → 按「会话建立+平台上限」估算（CSDN 180 天）
    // 读不到 Cookie 且会话已建立 200 天：Cookie 侧没有数据，但按「建立+上限」已过期 → 不能因为读不到就不提示
    zhihu: { status: 'authorized', sessionKind: 'none', sessionProbedAt: now, authAt: now - 200 * DAY },
    // 有授权时间但平台上限未实测（抖音 expectedDays=null）→ 不编日期
    douyin: { status: 'authorized', authAt: now },
    // 上限收敛：Cookie 声明还有 300 天，但会话已建立 20 天、快手上限 7 天 → 应取「建立+7 天」（已过期）
    kuaishou: { status: 'authorized', sessionKind: 'cookie', sessionExpiresAt: now + 300 * DAY, sessionCookie: 'kuaishou.server.webday7_st', sessionTtlDays: 300, sessionProbedAt: now, authAt: now - 20 * DAY },
    // 1012：探测确认零凭证（refresh 会同时清掉 sessionExpiresAt/sessionCookie 并打这个标记）
    sohu: { status: 'authorized', sessionKind: 'none', noCredential: true, sessionExpiresAt: null, sessionCookie: null, sessionProbedAt: now, lastCheck: now, authAt: now },
  };
  fs.mkdirSync(stDir, { recursive: true });
  fs.writeFileSync(stFile, JSON.stringify(seeded), 'utf8');
  const vNo = se.view('__test_session_expiry__', 'sohu');
  assert('noCredential=true → kind=no-credential 且不给任何日期（客户机头条当时是 authorized+估算到期，卡片说谎）',
    vNo.kind === 'no-credential' && vNo.at === null, vNo);
  assert('零凭证时也不吃「检测回满 7 天」（lastCheck 再新也不给日期，否则又变成凭空有效期）',
    vNo.resetByCheck !== true && vNo.at === null, vNo);
  const v1 = se.view('__test_session_expiry__', 'toutiao');
  assert('cookie 态：带上到期日/Cookie 名/TTL/依据来源',
    v1.kind === 'cookie' && v1.at === now + 60 * DAY && v1.cookie === 'sessionid' && v1.ttlDays === 60 && v1.source === 'file', v1);
  assert('可信窗：剩余 60 天 ≤ 90 → farFuture=false（卡片给具体日期）', v1.farFuture === false, v1.farFuture);
  const v2 = se.view('__test_session_expiry__', 'weixin');
  assert('session 态：无日期、kind=session（UI 显示「会话级登录态」）',
    v2.kind === 'session' && v2.at === null, v2);
  const v3 = se.view('__test_session_expiry__', 'csdn');
  assert('读不到 Cookie 但知道会话建立时间 → estimate（建立时间+上限，UI 标「估算」）；若算出来仍在 90 天外则同样收进 14 天口径',
    v3.kind === 'estimate' && v3.longTerm === true && v3.at === now - 5 * DAY + 14 * DAY, v3);
  const v4 = se.view('__test_session_expiry__', 'zhihu');
  assert('估算结果已过期（建立 200 天 > 上限 180 天）→ 如实给过去日期、不当「长效」处理',
    v4.kind === 'estimate' && v4.longTerm === false && v4.at === now - 200 * DAY + 180 * DAY && v4.at < now, v4);
  const v5 = se.view('__test_session_expiry__', 'douyin');
  assert('有会话建立时间但平台上限未实测（expectedDays=null）→ 不编日期',
    v5.kind === 'unknown' && v5.at === null, v5);
  const v6 = se.view('__test_session_expiry__', 'kuaishou');
  assert('上限收敛：Cookie 声明 300 天但「建立 20 天 + 快手上限 7 天」更短 → 取后者（已过期）并标记 cappedByDays',
    v6.at === now - 20 * DAY + 7 * DAY && v6.cappedByDays === 7 && v6.at < now, v6);
  assert('可信窗：收敛后已过期 → farFuture=false（卡片显示「已到期」，不是「长效」）', v6.farFuture === false, v6.farFuture);
  const v7 = se.view('__test_session_expiry__', 'bilibili');
  assert('无需 Cookie 也无 authAt 时不至于崩（真实 profile 有值时另测）',
    v7.kind === 'cookie' ? typeof v7.longTerm === 'boolean' : true, v7);
  // 用户 0914 定：长效平台不报远期日期，统一按「会话建立 + 14 天」评估。
  // 这里重写状态文件，后面几条断言都基于这份种子。
  const longSeed = { status: 'authorized', sessionKind: 'cookie', sessionExpiresAt: now + 400 * DAY, sessionCookie: 'BDUSS', sessionTtlDays: 400, sessionProbedAt: now, authAt: now - 3 * DAY };
  const biliSeed = { status: 'authorized', sessionKind: 'cookie', sessionExpiresAt: now + 180 * DAY, sessionCookie: 'SESSDATA', sessionTtlDays: 180, sessionProbedAt: now, authAt: now - 7 * DAY };
  const csdnSeed = { status: 'authorized', sessionKind: 'none', sessionProbedAt: now, authAt: now - 5 * DAY - 3600e3 };
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: longSeed, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  const v8 = se.view('__test_session_expiry__', 'baijiahao');
  assert('长效（声明 400 天）：不给远期日期，at = 会话建立 + 14 天，并保留 declaredAt 供提示说明',
    v8.longTerm === true && v8.at === now - 3 * DAY + 14 * DAY && v8.declaredAt === now - 3 * DAY + 400 * DAY, v8);
  // 「检测回满窗」：0914 定 3 天确认窗 → 0918 给长效平台加 7 天滚动窗 → **0921 用户定「统一回满 7 天，
  // 3 天那条作废」**：任何平台检测通过 → 到期 = min(Cookie 真实到期, 检测时刻 + 7 天)。
  const oldSeed = Object.assign({}, longSeed, { authAt: now - 30 * DAY });   // 会话建立 30 天 → 基线（+14 天）已过
  const poked = Object.assign({}, oldSeed, { lastCheck: now });
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: poked, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  const v9 = se.view('__test_session_expiry__', 'baijiahao');
  assert('检测通过 → 到期日回满「检测时刻 + 7 天」（0921 统一口径）',
    v9.at === now + 7 * DAY && v9.resetByCheck === true && v9.at === v9.verifiedAt + 7 * DAY,
    { at: v9.at, want: now + 7 * DAY, verifiedAt: v9.verifiedAt, resetByCheck: v9.resetByCheck });
  assert('回满窗常量：RESET_DAYS=7', se.RESET_DAYS === 7, se.RESET_DAYS);
  assert('旧的 3 天确认窗与「长效/短命」分档门槛已作废（常量不再导出）',
    se.VERIFY_DAYS === undefined && se.LONG_LIFE_MIN_DAYS === undefined,
    { VERIFY_DAYS: se.VERIFY_DAYS, LONG_LIFE_MIN_DAYS: se.LONG_LIFE_MIN_DAYS });
  const laterCheck = Object.assign({}, oldSeed, { lastCheck: now + 5 * DAY });
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: laterCheck, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  assert('检测时刻更晚 → 7 天窗口跟着那次检测走（不是叠加，也不是固定的某个日期）',
    se.view('__test_session_expiry__', 'baijiahao').at === now + 12 * DAY,
    se.view('__test_session_expiry__', 'baijiahao').at);
  // 会话刚建立 3 天：基线（建立+14 天 = 11 天后）比 7 天更远 → 检测后**收回到 7 天**
  // （口径=回满 7 天不是取大：每次检测都重新计时，数字才有倒扣意义）。
  const fresh = Object.assign({}, longSeed, { lastCheck: now });
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: fresh, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  const vFresh = se.view('__test_session_expiry__', 'baijiahao');
  assert('基线还剩 11 天时检测通过 → 也收回到 7 天（回满窗口，不是取大）',
    vFresh.at === now + 7 * DAY && vFresh.resetByCheck === true, vFresh);
  const nearBase = Object.assign({}, longSeed, { authAt: now - 12 * DAY, lastCheck: now });   // 基线 = 2 天后
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: nearBase, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  const vNear = se.view('__test_session_expiry__', 'baijiahao');
  assert('基线只剩 2 天、但真实 Cookie 还远 → 检测后同样回到 7 天（真实到期不会被 14 天评估窗压死）',
    vNear.at === now + 7 * DAY && vNear.resetByCheck === true, vNear);
  const base5 = Object.assign({}, longSeed, { authAt: now - 9 * DAY, lastCheck: now });       // 基线 = 5 天后
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: base5, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  assert('基线 5 天 → 检测后回到 7 天（每次检测重新计时）',
    se.view('__test_session_expiry__', 'baijiahao').at === now + 7 * DAY
    && se.view('__test_session_expiry__', 'baijiahao').resetByCheck === true,
    se.view('__test_session_expiry__', 'baijiahao'));
  // ⚠ 不越过 Cookie 真实到期：Cookie 只剩 2 天（比 7 天窗口更近）→ 保留 2 天，绝不往后编
  const near2 = Object.assign({}, longSeed, { authAt: now - 10 * DAY, sessionExpiresAt: now + 2 * DAY, lastCheck: now });
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: near2, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  // 0921 定「回满但不越过 Cookie 真实到期」：这里没有 3 天确认窗来兜底了（旧断言是 +3 天），
  // 检测通过只把日期给到 Cookie 自己声明的那一天。
  const vNear2 = se.view('__test_session_expiry__', 'baijiahao');
  assert('真实 Cookie 只剩 2 天 → 检测后仍是 2 天（不越过 Cookie 真实到期；3 天确认窗已作废）',
    vNear2.at === now + 2 * DAY && vNear2.resetByCheck === false && vNear2.verifiedAt === now, vNear2);
  // 未授权（最近一次检测确认「不在」）→ 不回满：没有「确认还在」的证据
  const notAuth = Object.assign({}, longSeed, { status: 'unauthorized', lastCheck: now });
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: notAuth, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  const vNotAuth = se.view('__test_session_expiry__', 'baijiahao');
  assert('状态未授权 → 不回满（没确认还在就不动日期，仍是「会话建立+14 天」评估窗）',
    vNotAuth.resetByCheck === false && vNotAuth.at === now - 3 * DAY + 14 * DAY, vNotAuth);
  // 短命平台走同一口径（0921 统一，不再有"进不进滚动窗"的分档）：Cookie 真实到期 5 天 < 7 天 → 保持 5 天
  const ksSeed = { status: 'authorized', sessionKind: 'cookie', sessionExpiresAt: now + 5 * DAY,
                   sessionCookie: 'kuaishou.server.webday7_st', sessionTtlDays: 7,
                   sessionProbedAt: now, authAt: now - 2 * DAY, lastCheck: now };
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: longSeed, bilibili: biliSeed, csdn: csdnSeed, kuaishou: ksSeed }), 'utf8');
  const vKs = se.view('__test_session_expiry__', 'kuaishou');
  assert('短命平台（Cookie 剩 5 天）→ 同一口径下仍不越过真实到期，日期保持 5 天后',
    vKs.resetByCheck === false && vKs.at === now + 5 * DAY, vKs);
  // 短命平台的「会话建立 + 平台上限」估算窗已过期，但 Cookie 本身还远 → 检测通过照样回满 7 天
  // （上限是风控投影、不是硬事实；拿它当闸会让刚检测通过的卡永远回不了满）
  const ksOverdueEst = Object.assign({}, ksSeed, { sessionExpiresAt: now + 300 * DAY,
                                                   sessionTtlDays: 300, authAt: now - 20 * DAY });
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: longSeed, bilibili: biliSeed, csdn: csdnSeed, kuaishou: ksOverdueEst }), 'utf8');
  const vKsEst = se.view('__test_session_expiry__', 'kuaishou');
  assert('估算窗已过（建立 20 天 > 上限 7 天）但 Cookie 还远 → 检测通过回满 7 天',
    vKsEst.at === now + 7 * DAY && vKsEst.resetByCheck === true, vKsEst);
  // 读不到 Cookie 的短命平台（一点号名单为空、实测 ≤3 天）→ 没有硬到期可挡，检测通过即回满 7 天
  // （旧口径此处是 +3 天；0921 用户选"统一回满 7 天"，卡片含义=此刻确认可用、不是保证 7 天）
  const ydSeed = { status: 'authorized', sessionKind: 'none', sessionProbedAt: now,
                   authAt: now - 1 * DAY, lastCheck: now };
  fs.writeFileSync(stFile, JSON.stringify({ yidian: ydSeed }), 'utf8');
  const vYd = se.view('__test_session_expiry__', 'yidian');
  assert('读不到 Cookie 的平台（一点号）检测通过 → 回满 7 天（不再停在旧的 3 天）',
    vYd.kind === 'estimate' && vYd.at === now + 7 * DAY && vYd.resetByCheck === true, vYd);
  // 只是「读取/探测」时间变化（sessionProbedAt 是 60s 缓存轮询写的，不是验证证据）→ 日期必须不动
  const justProbed = Object.assign({}, longSeed, { sessionProbedAt: now + 3600e3 });
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: justProbed, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  assert('仅探测/读取时间变化（sessionProbedAt）→ 到期日不变（探测不算验证证据）',
    se.view('__test_session_expiry__', 'baijiahao').at === v8.at,
    { before: v8.at, after: se.view('__test_session_expiry__', 'baijiahao').at });
  const reAuth = Object.assign({}, longSeed, { authAt: now });
  fs.writeFileSync(stFile, JSON.stringify({ baijiahao: reAuth, bilibili: biliSeed, csdn: csdnSeed }), 'utf8');
  assert('真的重新登录/续期（authAt 前移）→ 日期按新的会话建立时间重算',
    se.view('__test_session_expiry__', 'baijiahao').at === now + 14 * DAY,
    se.view('__test_session_expiry__', 'baijiahao').at);
  const v10 = se.view('__test_session_expiry__', 'bilibili');
  assert('B站（SESSDATA 声明 180 天，权威文档确证）→ 长效评估 14 天，不再报 2027 的精确日期',
    v10.longTerm === true && v10.at === now - 7 * DAY + 14 * DAY,
    v10);
  assert('note 来自 auth-cookies.json（悬浮提示用）', typeof v1.note === 'string' && v1.note.length > 0, v1.note);
  assert('evidence 带进 expiry（悬浮提示显示调研依据与可靠度）',
    v1.evidence && v1.evidence.level && v1.evidence.source, v1.evidence);
  const vBiliReal = se.view('示例企业A', 'bilibili');
  // 0921 口径：检测确认可用 ⇒ 到期回到「检测时刻 + 7 天」。真实 profile 可能刚检测过，
  // 这时卡片给的是 7 天内的近期日期（resetByCheck=true），仍满足「不报 2027 远期日期」的本意。
  assert('B站（SESSDATA 180 天，权威文档确证）→ 卡片不给 90 天外的远期日期（长效按 14 天评估；刚检测过则回满 7 天）',
    vBiliReal.farFuture === false && (vBiliReal.at === null || vBiliReal.at - Date.now() <= 90 * 86400000),
    vBiliReal);
  assert('stableDays = 会话已稳定使用天数（给用户实际撑了多久的参照）',
    se.view('__test_session_expiry__', 'csdn').stableDays === 5, se.view('__test_session_expiry__', 'csdn').stableDays);
} finally {
  if (fs.existsSync(stFile)) fs.unlinkSync(stFile);
}

// ---------- H. 卡片凭证名单 ⊆ 发布器判据（1012：两处名单分叉＝授权中心绿、发布器拒发） ----------
console.log('\nH. auth-cookies 名单与头条发布器判据不得分叉');
{
  const { hasSessionCookie } = require(path.join(__dirname, '..', 'platforms', 'toutiao.v4.js'))._internals;
  const names = (cfg.toutiao && cfg.toutiao.cookies) || [];
  const bad = names.filter((n) => !hasSessionCookie([{ name: n }]));
  assert('头条：名单里每个名字发布器都认（名单 ⊆ hasSessionCookie），且 uid_tt 不得回到名单',
    names.length > 0 && bad.length === 0 && !names.includes('uid_tt'), { names, rejected: bad });
}

// ---------- I. 1102 J1：探测失败退避 + 卡片「读数 N 分钟未更新」 ----------
(async () => {
  console.log('\nI. 探测失败退避与陈旧度（J1）');
  const ENT = '_j1fixture';
  const stFile = path.join(am, 'auth-state', ENT + '.json');
  const T0 = Date.now();
  let calls = 0;
  const failProbe = async () => { calls++; return null; };
  try {
    await se.refresh(ENT, { probe: failProbe, now: () => T0 });
    assert('I1 第一次失败：探测 1 次并退避', calls === 1, calls);
    const st1 = JSON.parse(fs.readFileSync(stFile, 'utf8'));
    assert('I1 失败落盘：_sessionProbe 记首次失败时刻 + 次数',
      st1._sessionProbe && st1._sessionProbe.failedAt === T0 && st1._sessionProbe.attempts === 1, st1._sessionProbe);

    await se.refresh(ENT, { probe: failProbe, now: () => T0 + 10e3 });
    assert('I2 10 秒后再轮询：不 spawn（1 分钟退避内）', calls === 1, calls);

    await se.refresh(ENT, { probe: failProbe, now: () => T0 + 61e3 });
    assert('I3 过了 61 秒：允许重试（第 2 次）', calls === 2, calls);

    await se.refresh(ENT, { probe: failProbe, now: () => T0 + 61e3 + 100e3 });
    assert('I4 第 2 次失败后要退避 2 分钟（100 秒内不重试）', calls === 2, calls);

    await se.refresh(ENT, { probe: failProbe, now: () => T0 + 61e3 + 125e3 });
    assert('I5 过 2 分钟后第 3 次；之后退避 5 分钟', calls === 3, calls);

    await se.refresh(ENT, { probe: failProbe, now: () => T0 + 61e3 + 125e3 + 4.9 * 60e3 });
    assert('I6 第 3 次失败后 5 分钟内不再 spawn', calls === 3, calls);

    await se.refresh(ENT, { probe: failProbe, now: () => T0 + 61e3 + 125e3 + 5.1 * 60e3 });
    assert('I7 过 5 分钟才重试（不是每 5 秒一次）', calls === 4, calls);

    const st2 = JSON.parse(fs.readFileSync(stFile, 'utf8'));
    assert('I7 failedAt 始终是第一次（N 分钟未更新不随重试归零）',
      st2._sessionProbe.failedAt === T0 && st2._sessionProbe.attempts === 4 && st2._sessionProbe.lastFailedAt > T0,
      st2._sessionProbe);
  } finally {
    if (fs.existsSync(stFile)) fs.unlinkSync(stFile);
  }

  // 陈旧度：view() 要把企业级 _sessionProbe 变成页面能用的数字
  const probeNow = Date.now();
  const vStale = se.view('__test_session_expiry__', 'csdn', {
    status: 'authorized', sessionKind: 'cookie', sessionExpiresAt: probeNow + 3 * DAY, sessionCookie: 'x', lastCheck: probeNow,
  }, { failedAt: probeNow - 17 * 60e3, attempts: 3 });
  assert('I8 探测失败 17 分钟 ⇒ probeStaleMin=17、probeAttempts=3',
    vStale.probeStaleMin === 17 && vStale.probeAttempts === 3, { min: vStale.probeStaleMin, n: vStale.probeAttempts });
  const vFresh = se.view('__test_session_expiry__', 'csdn', {
    status: 'authorized', sessionKind: 'cookie', sessionExpiresAt: probeNow + 3 * DAY, sessionCookie: 'x', lastCheck: probeNow,
  }, null);
  assert('I9 没有失败记录 ⇒ probeStaleMin=null（不许凭空说读数过期）', vFresh.probeStaleMin === null, vFresh.probeStaleMin);

  // 接线：页面要真的用这个字段、服务端要真的把它传进来（否则字段算了没人看）
  const html = fs.readFileSync(path.join(am, 'public', 'index-unified.html'), 'utf8');
  const srv = fs.readFileSync(path.join(am, 'server.js'), 'utf8');
  assert('I10 卡片渲染「读数 N 分钟未更新」', /读数 \$\{staleMin\} 分钟未更新/.test(html), null);
  assert('I11 服务端把 st._sessionProbe 传给 view', /view\(ent, k, s, st\._sessionProbe\)/.test(srv), null);

  console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
