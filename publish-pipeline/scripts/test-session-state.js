// test-session-state.js —— 「登录态是否依赖 Chrome 实例存活」现场判据的回归测试（0915）
//
// 为什么要有：顺企此前被硬编码成「保守不关/不抢占」，理由是「内存会话」，0915 实测被推翻。
// 现在改成**现场读实例 Cookie 再决定**——这条判据一旦判错，后果是「把只能靠实例活着的会话关掉，逼人工重授权」，
// 所以正负例都要钉死（宁可不关也不能关错）。
//
// 用法： runtime\node\node.exe scripts\test-session-state.js   → 全绿退出码 0
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const ss = require(path.join(ROOT, 'lib', 'session-state'));
const idle = require(path.join(ROOT, 'lib', 'idle-close'));
const platforms = require(path.join(ROOT, 'auth-manager', 'platforms'));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? '✅ PASS' : '❌ FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const NOW = Date.parse('2026-09-15T16:00:00+08:00');
const DAY = 86400000;
const ck = (name, domain, days, session) => ({ name, domain, expires: session ? 0 : NOW + days * DAY, session: !!session });
const BIND = { names: ['uid', 'user_token'], domains: ['11467.com'] };

// ---------- 1. judge：纯函数正负例 ----------
let r = ss.judge([ck('uid', '.11467.com', 7), ck('user_token', '.11467.com', 7), ck('PHPSESSID', '.11467.com', 1)], BIND, NOW);
check('两个持久绑定 Cookie 都在 → ok=true（可安全回收实例）', r.ok === true, r.reason);
check('  ↳ 命中项是 uid/user_token（不含 1 天的滚动会话）', r.hit.map((c) => c.name).sort().join('/') === 'uid/user_token');

r = ss.judge([ck('uid', '.11467.com', 7)], BIND, NOW);
check('缺 user_token → ok=false（保守）', r.ok === false && /user_token/.test(r.reason), r.reason);

r = ss.judge([ck('uid', '.11467.com', 7), ck('user_token', '.11467.com', 0, true)], BIND, NOW);
check('绑定 Cookie 是会话级（session=true）→ ok=false', r.ok === false && /会话级/.test(r.reason), r.reason);

r = ss.judge([ck('uid', '.11467.com', 7), ck('user_token', '.11467.com', -1)], BIND, NOW);
check('绑定 Cookie 已过期（expires 在过去）→ ok=false', r.ok === false, r.reason);

r = ss.judge([ck('uid', '.evil.com', 7), ck('user_token', '.evil.com', 7)], BIND, NOW);
check('同名 Cookie 挂在别的域 → 不算命中（ok=false）', r.ok === false && /没有这些绑定 Cookie/.test(r.reason), r.reason);

r = ss.judge([ck('uid', 'cp.11467.com', 7), ck('user_token', 'cp.11467.com', 7)], BIND, NOW);
check('子域也算命中（cp.11467.com ⊂ 11467.com）', r.ok === true, r.reason);

r = ss.judge(null, BIND, NOW);
check('读不到 Cookie 列表 → ok=null（判不了 → 调用方保守）', r.ok === null, r.reason);

r = ss.judge([ck('uid', '.11467.com', 7)], { names: [], domains: [] }, NOW);
check('该平台没有绑定清单 → ok=null（判不了）', r.ok === null, r.reason);

r = ss.judge([ck('PHPSESSID', '.11467.com', 1)], BIND, NOW);
check('只有滚动会话、没有持久 token（0904 那次的形态）→ ok=false', r.ok === false, r.reason);

// ---------- 2. 清单来源 = auth-cookies.json（与 9876 卡片同源，不许在这里另写一份） ----------
const b = ss.bindingFor('shunqi');
check('顺企绑定清单读自 auth-cookies.json', !!b && b.names.join(',') === 'uid,user_token' && b.domains.includes('11467.com'),
  b ? b.names.join('/') + ' @ ' + b.domains.join('/') : '(null)');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'auth-manager', 'auth-cookies.json'), 'utf8'));
check('清单与卡片口径一致（不再盯 PHPSESSID）', !cfg.shunqi.cookies.includes('PHPSESSID'),
  'cookies=' + cfg.shunqi.cookies.join('/'));
check('未登记平台的 bindingFor 返回 null', ss.bindingFor('toutiao') !== null ? !!cfg.toutiao : true);

// ---------- 3. GATED ↔ idle-close.MEMORY_SESSION 不许漂移 ----------
check('GATED 与 idle-close 的 MEMORY_SESSION 集合一致（防「这边摘了那边忘了摘」）',
  ss.GATED.slice().sort().join(',') === idle.MEMORY_SESSION.slice().sort().join(','),
  'GATED=' + ss.GATED.join('/') + '  MEMORY_SESSION=' + idle.MEMORY_SESSION.join('/'));

// ---------- 4. 判定结果真的接到 decide 上（接线存在性 + 三态行为） ----------
const base = { platform: 'shunqi', pf: {}, now: NOW, idleSince: NOW - 600 * 60000, minAgeMin: 30, hasLock: false, heartbeatAgeMs: null, livePages: 0, running: true };
check('顺企 + ok=true → 不再拦（走到 close）', idle.decide(Object.assign({}, base, { persistentOk: true })).action === 'close',
  idle.decide(Object.assign({}, base, { persistentOk: true })).reason);
check('顺企 + ok=false → 保守 skip', idle.decide(Object.assign({}, base, { persistentOk: false })).action === 'skip',
  idle.decide(Object.assign({}, base, { persistentOk: false })).reason);
check('顺企 + ok=null（读不到）→ 保守 skip', idle.decide(Object.assign({}, base, { persistentOk: null })).action === 'skip',
  idle.decide(Object.assign({}, base, { persistentOk: null })).reason);
check('顺企 + 不传 persistentOk（旧调用方）→ 保守 skip（默认安全）', idle.decide(base).action === 'skip', idle.decide(base).reason);
check('keepAuthWindow 平台（会话态登录）仍 skip —— 合成平台，机制保留',
  idle.decide(Object.assign({}, base, { platform: 'fake-keepauth', pf: { keepAuthWindow: true }, persistentOk: true })).action === 'skip');
check('网易号已摘掉 keepAuthWindow（0916 用户定）→ 不再被保活拦截', platforms.netease.keepAuthWindow === undefined);

const srv = fs.readFileSync(path.join(ROOT, 'auth-manager', 'server.js'), 'utf8');
check('server.js 空闲回收会现场探测（只对 GATED 名单）',
  /sessionState\.GATED\.includes\(platform\)/.test(srv) && /persistentOk = \(await sessionState\.probe/.test(srv));
const op = fs.readFileSync(path.join(ROOT, 'scripts', 'open-platform.js'), 'utf8');
check('open-platform.js 重启前也会现场探测（ok=true 才按普通平台重启）',
  /sessionState\.probe\(usePort, pname/.test(op) && /if \(st\.ok === true\) \{ conservative = false/.test(op));
const cdpm = fs.readFileSync(path.join(ROOT, 'lib', 'cdp.js'), 'utf8');
check('lib/cdp.js 提供共享的 getCookies（session-state 用它读实例 Cookie）', /async function getCookies/.test(cdpm));

const failed = results.filter((x) => !x.ok);
console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
