#!/usr/bin/env node
// test-stale-instance-reaper.js —— 陈旧 Chrome 实例回收判据回归（auto 桶，纯函数，不启浏览器）
//
// 覆盖用户 1207 点名的四类：陈旧 / 在跑 / 无主 / 心跳失效；另加宽限期归属、顺企现场判定、
// 外部托管年龄闸、窗口边界与「只报告不动」的几个不确定分支。
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-stale-instance-reaper.js
'use strict';

const fs = require('fs');
const path = require('path');
const reaper = require('../lib/stale-instance-reaper');

let fail = 0;
function check(name, cond, extra) {
  if (cond) { console.log('  ✓ ' + name); return; }
  fail++;
  console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
}
const at = (h, m) => new Date(2026, 11, 7, h, m || 0, 0).getTime();
const NOW = at(23, 30);

console.log('\nA. 归属解析（与 9876 回收器同一套认账）');
const PROFILES = path.join('D:', 'PublishCenter', 'publish-pipeline', 'profiles');
const PLATFORMS = { shunqi: { label: '顺企网' }, bilibili: { label: 'B站' } };
const p1 = reaper.resolveOwnership({
  udd: path.join(PROFILES, '示例企业A2', 'shunqi'), port: 9649, profilesRoot: PROFILES,
  externalInstances: [], platforms: PLATFORMS,
});
check('profiles/<企业>/<平台> → platform', p1.kind === 'platform' && p1.ent === '示例企业A2' && p1.platform === 'shunqi' && p1.key === '示例企业A2/shunqi', p1);
const p2 = reaper.resolveOwnership({
  udd: 'C:\\Users\\user\\.workbuddy\\chrome-profile-geo', port: 9222, profilesRoot: PROFILES,
  externalInstances: [{ label: 'GEO后台/9222', port: 9222, uddIncludes: 'chrome-profile-geo', maxAgeMin: 240 }], platforms: PLATFORMS,
});
check('externalInstances 端口+udd 双条件 → external', p2.kind === 'external' && p2.key === 'GEO后台/9222', p2);
const p3 = reaper.resolveOwnership({
  udd: 'C:\\Windows\\Temp\\unknown-profile', port: 9999, profilesRoot: PROFILES,
  externalInstances: [], platforms: PLATFORMS,
});
check('根外且未登记 → orphan（无主）', p3.kind === 'orphan' && p3.key === '无主:9999', p3);
const p4 = reaper.resolveOwnership({
  udd: path.join(PROFILES, '示例企业A2', 'shunqi'), port: 9222, profilesRoot: PROFILES,
  externalInstances: [{ port: 9222, uddIncludes: 'chrome-profile-geo' }], platforms: PLATFORMS,
});
check('只端口相同不算外部实例（防误收平台实例）', p4.kind === 'platform', p4);

console.log('\nA2. 登录页识别（用户点名的陈旧特征：停在登录页）');
check('顺企后台登录页 → true', reaper.isLoginPage('https://cp.11467.com/home/login/index', PLATFORMS.shunqi) === true);
check('B站 passport → true', reaper.isLoginPage('https://passport.bilibili.com/login', PLATFORMS.bilibili) === true);
check('B站已登录后台 → false', reaper.isLoginPage('https://member.bilibili.com/platform/home', PLATFORMS.bilibili) === false);
check('about:blank / chrome-error 不算登录页', reaper.isLoginPage('about:blank') === false && reaper.isLoginPage('chrome-error://chromewebdata/') === false);
check('全部页面是登录页 → loginPageOnly=true', reaper.loginPageOnly(['https://cp.11467.com/home/login/index', 'https://passport.bilibili.com/login'], PLATFORMS.shunqi) === true);
check('有一个非登录页 → loginPageOnly=false', reaper.loginPageOnly(['https://cp.11467.com/home/login/index', 'https://member.bilibili.com/platform/home'], PLATFORMS.bilibili) === false);

console.log('\nB. 发布窗口');
check('05:00 起 14 小时：12:00 在窗内', reaper.inPublishWindow({ now: at(12), startHour: 5, hours: 14 }) === true);
check('05:00 起 14 小时：19:00 已出窗（终点开区间）', reaper.inPublishWindow({ now: at(19), startHour: 5, hours: 14 }) === false);
check('05:00 起 14 小时：04:59 在窗外', reaper.inPublishWindow({ now: at(4, 59), startHour: 5, hours: 14 }) === false);
check('跨午夜窗口：22:00 起 6 小时 → 23:00 在窗内', reaper.inPublishWindow({ now: at(23), startHour: 22, hours: 6 }) === true);
check('跨午夜窗口：03:00 在窗内', reaper.inPublishWindow({ now: at(3), startHour: 22, hours: 6 }) === true);
check('跨午夜窗口：12:00 在窗外', reaper.inPublishWindow({ now: at(12), startHour: 22, hours: 6 }) === false);
check('hours<=0（配置坏）→ 保守视为始终在窗内', reaper.inPublishWindow({ now: at(23), startHour: 5, hours: 0 }) === true);

console.log('\nC. 心跳失效判据');
check('没有心跳 → 超时', reaper.heartbeatStale(null) === true);
check('14m59s → 未超时', reaper.heartbeatStale({ ageMs: 14 * 60000 + 59000 }) === false);
check('正好 15 分钟 → 超时（age < TTL 才算新鲜）', reaper.heartbeatStale({ ageMs: 15 * 60000 }) === true);
check('age 非数 → 按超时（读不到≠新鲜）', reaper.heartbeatStale({ ageMs: 'x' }) === true);
check('自定义 TTL 生效', reaper.heartbeatStale({ ageMs: 5 * 60000 }, 5 * 60000) === true);

console.log('\nD. 宽限期归属（pid 复用不算同一实例）');
const g0 = reaper.graceFor(null, { pid: 100, createdAtMs: 1000 }, NOW);
check('首见 → 从 now 计时', g0.since === NOW && g0.reset === true, g0);
const g1 = reaper.graceFor({ since: NOW - 3600000, pid: 100, createdAtMs: 1000 }, { pid: 100, createdAtMs: 1000 }, NOW);
check('同 pid + 同创建时间 → 继承原计时', g1.since === NOW - 3600000 && g1.reset === false, g1);
const g2 = reaper.graceFor({ since: NOW - 3600000, pid: 100, createdAtMs: 1000 }, { pid: 101, createdAtMs: 1000 }, NOW);
check('pid 变了 → 重新计时', g2.since === NOW && g2.reset === true, g2);
const g3 = reaper.graceFor({ since: NOW - 3600000, pid: 100, createdAtMs: 1000 }, { pid: 100, createdAtMs: 999999 }, NOW);
check('pid 被复用（创建时间差 >2s）→ 重新计时', g3.since === NOW && g3.reset === true, g3);

console.log('\nE. 主判据：只回收三档同时成立且宽限已满的实例');
const staleBase = {
  now: NOW, running: true,
  ownership: { kind: 'orphan', key: '无主:9649', platformDef: null },
  heartbeat: null, hasLock: false, livePages: 0, cdpError: null,
  sessionState: null, gated: false, procAgeMs: 3 * 86400000, maxAgeMin: 0,
  inWindow: false, graceSince: NOW - 61 * 60000, graceMin: 60, heartbeatTtlMs: 15 * 60000,
};
const r1 = reaper.classify(staleBase);
check('陈旧 + 无主 + 心跳超时 + 窗外 + 宽限已满 → reclaim', r1.verdict === 'reclaim', r1);
check('判定依据三档齐全', r1.levels.includes('无主') && r1.levels.includes('心跳超时') && r1.levels.includes('不在发布窗口内'), r1.levels);

const r2 = reaper.classify({ ...staleBase, heartbeat: { ageMs: 2 * 60000, src: 'publish' } });
check('在跑（心跳新鲜）→ keep', r2.verdict === 'keep' && /心跳/.test(r2.reason), r2);

const r3 = reaper.classify({ ...staleBase, hasLock: true });
check('有发布锁 → keep', r3.verdict === 'keep' && /发布锁/.test(r3.reason), r3);

const r4 = reaper.classify({ ...staleBase, livePages: 2, cdpError: null });
check('无主但有活页面 → 只报告不动', r4.verdict === 'report' && /活页面/.test(r4.reason), r4);
const r4b = reaper.classify({ ...staleBase, livePages: 2, loginPageOnly: true });
check('活页面全是登录页 → 可回收（正是遗留实例的典型脸）', r4b.verdict === 'reclaim' && /全是登录页/.test(r4b.reason), r4b);
const r4c = reaper.classify({ ...staleBase, livePages: 2, loginPageOnly: false });
check('登录页 + 正常页混合 → 只报告', r4c.verdict === 'report', r4c);

const r5 = reaper.classify({ ...staleBase, inWindow: true });
check('心跳已超时但仍在发布窗口内 → 只报告', r5.verdict === 'report' && /发布窗口内/.test(r5.reason), r5);

const r6 = reaper.classify({ ...staleBase, graceSince: null });
check('三档成立但首见 → 报告，考宽限', r6.verdict === 'report' && /首见/.test(r6.reason), r6);

const r7 = reaper.classify({ ...staleBase, graceSince: NOW - 10 * 60000 });
check('宽限中（10/60 分钟）→ 报告', r7.verdict === 'report' && /宽限中/.test(r7.reason), r7);

const gated = { ...staleBase, ownership: { kind: 'platform', key: '示例企业A2/shunqi', platformDef: PLATFORMS.shunqi }, gated: true };
const r8 = reaper.classify({ ...gated, sessionState: null });
check('顺企登录态判不了 → 只报告（保守不动）', r8.verdict === 'report' && /判不了/.test(r8.reason), r8);
const r9 = reaper.classify({ ...gated, sessionState: false });
check('顺企确无 uid/user_token → 可回收（用户点名的陈旧特征）', r9.verdict === 'reclaim', r9);
const r10 = reaper.classify({ ...gated, sessionState: true });
check('顺企登录态是持久 Cookie → 页面空白时也可安全回收', r10.verdict === 'reclaim', r10);

const ext = {
  ...staleBase,
  ownership: { kind: 'external', key: 'GEO后台/9222', platformDef: null },
  procAgeMs: 60 * 60000, maxAgeMin: 240,
};
const r11 = reaper.classify(ext);
check('外部托管未到 maxAgeMin → 只报告', r11.verdict === 'report' && /未到登记的/.test(r11.reason), r11);
const r12 = reaper.classify({ ...ext, procAgeMs: 241 * 60000 });
check('外部托管超过 maxAgeMin → 可回收', r12.verdict === 'reclaim', r12);

const r13 = reaper.classify({ ...staleBase, cdpError: 'connect ECONNREFUSED' });
check('CDP 连不上 → 只报告（看不到页面不判）', r13.verdict === 'report' && /CDP 连不上/.test(r13.reason), r13);

const keepAuth = { ...staleBase, ownership: { kind: 'platform', key: 'x/y', platformDef: { keepAuthWindow: true } } };
const r14 = reaper.classify(keepAuth);
check('平台标了 keepAuthWindow → 只报告', r14.verdict === 'report' && /keepAuthWindow/.test(r14.reason), r14);

console.log('\nE2. 通道 B：无发布锁 +（无可见窗口/长期无操作）+ 已运行 ≥24 小时');
const H = 3600000, DAY = 86400000;
const owned = {
  kind: 'platform', ent: '示例企业A', platform: 'bilibili',
  key: '示例企业A/bilibili', platformDef: PLATFORMS.bilibili,
};
const bBase = {
  ...staleBase,
  ownership: owned,
  heartbeat: { ageMs: 30 * DAY, src: 'watch' },   // 长期无操作
  hasLock: false, livePages: 4, loginPageOnly: false, cdpError: null,
  procAgeMs: 30 * DAY, visibleWindow: false, reclaimAfterHours: 24,
  inWindow: true, graceSince: null,               // 通道 B 不依赖窗口与 60 分钟宽限
};
const b1 = reaper.classify(bBase);
check('无锁 + 无可见窗口 + 30 天 + 4 个非登录活页 → 回收（9241/9249 形状）',
  b1.verdict === 'reclaim' && b1.channel === 'visibility', b1);
const b2 = reaper.classify({ ...bBase, hasLock: true });
check('有发布锁 → keep（锁优先于通道 B）', b2.verdict === 'keep' && /发布锁/.test(b2.reason), b2);
const b3 = reaper.classify({ ...bBase, heartbeat: { ageMs: 2 * 60000, src: 'publish' } });
check('心跳 <15 分钟 → keep（正在跑）', b3.verdict === 'keep' && /心跳/.test(b3.reason), b3);
const b4 = reaper.classify({ ...bBase, visibleWindow: true, heartbeat: { ageMs: 60 * 60000, src: 'watch' } });
check('有可见窗口且 1 小时前有操作 → 不走通道 B（非登录页 → 只报告）', b4.verdict === 'report', b4);
const b5 = reaper.classify({ ...bBase, visibleWindow: true, heartbeat: { ageMs: 30 * DAY, src: 'watch' } });
check('有可见窗口但长期无操作（30 天）→ 回收', b5.verdict === 'reclaim' && /长期无操作/.test(b5.reason), b5);
const b6 = reaper.classify({ ...bBase, procAgeMs: 24 * H - 60000 });
check('临界：23 小时 59 分 → 不到 24 小时，不回收', b6.verdict !== 'reclaim', b6);
const b7 = reaper.classify({ ...bBase, procAgeMs: 24 * H });
check('临界：恰好 24 小时 → 回收（≥ 阈值）', b7.verdict === 'reclaim', b7);
const b8 = reaper.classify({ ...bBase, procAgeMs: 23 * H, visibleWindow: false });
check('无可见窗口但只运行 23 小时 → 不回收', b8.verdict !== 'reclaim', b8);
const b9 = reaper.classify({ ...bBase, visibleWindow: true, heartbeat: null, procAgeMs: 25 * H });
check('有窗口但无心跳 + 25 小时 → 长期无操作，回收', b9.verdict === 'reclaim', b9);
const b10 = reaper.classify({ ...bBase, visibleWindow: true, heartbeat: null, procAgeMs: 23 * H });
check('有窗口无心跳但只 23 小时 → 不回收', b10.verdict !== 'reclaim', b10);

console.log('\nF. 接线与登记（源码/配置断言）');
const root = path.join(__dirname, '..', '..');
const cfg = JSON.parse(fs.readFileSync(path.join(root, 'publish-pipeline', 'config.json'), 'utf8'));
check('config.staleReaper 已登记且默认启用', cfg.staleReaper && cfg.staleReaper.enabled !== false, cfg.staleReaper);
check('宽限分钟 > 0', Number(cfg.staleReaper && cfg.staleReaper.graceMin) > 0, cfg.staleReaper && cfg.staleReaper.graceMin);
check('心跳 TTL 与 lib/heartbeat.js 同源（15 分钟）', Number(cfg.staleReaper && cfg.staleReaper.heartbeatTtlMin) === 15, cfg.staleReaper && cfg.staleReaper.heartbeatTtlMin);
check('发布窗口小时数复用 behavior.publishWindowHours（不另抄一份）', Number(cfg.behavior && cfg.behavior.publishWindowHours) > 0);
check('通道 B 阈值已登记（reclaimAfterHours=24）', Number(cfg.staleReaper && cfg.staleReaper.reclaimAfterHours) === 24);
const cliSrc = fs.readFileSync(path.join(__dirname, 'stale_instance_reaper.js'), 'utf8');
check('CLI 把可见窗口/24h 阈值传入判据', /visibleWindow, reclaimAfterHours/.test(cliSrc));
check('枚举脚本输出 visibleWindow（通道 B 的证据面）', /visibleWindow/.test(fs.readFileSync(path.join(__dirname, 'list-chrome-instances.ps1'), 'utf8')));
check('CLI 走 CDP 优雅关闭', /cdp\.closeBrowser\(/.test(cliSrc));
check('CLI 不执行 taskkill（注释里提到不算）', !/taskkill\s+\//i.test(cliSrc) && !/['"]taskkill['"]/i.test(cliSrc));
check('CLI 默认干跑（只有 --apply 才真关）', /const APPLY = MODE !== 'pre' && \(ARGS\.apply/.test(cliSrc));
check('CLI 每次运行写一行日志', /appendLog\(logLine\)/.test(cliSrc));
check('干跑不把「可回收」重复算进「报告」', /APPLY && x\.verdict === 'reclaim'/.test(cliSrc));
check('CLI 落实例登记快照（归属/用途/启动/最近活动）', /stale-reaper-inventory\.json/.test(cliSrc));
check('安装器存在', fs.existsSync(path.join(__dirname, 'install_stale_instance_reaper.ps1')));
const selfcheckSrc = fs.readFileSync(path.join(root, 'runtime', 'selfcheck.js'), 'utf8');
check('selfcheck 已挂 1bi 门禁节', /section\('1bi\./.test(selfcheckSrc));
const laneSrc = fs.readFileSync(path.join(root, 'publish-pipeline', 'lib', 'test-lane.js'), 'utf8');
check('test-lane auto 桶已登记本测试', /test-stale-instance-reaper\.js/.test(laneSrc));

console.log('\n' + (fail === 0 ? '全部通过（0 失败）' : `${fail} 项失败`));
process.exit(fail === 0 ? 0 : 1);
