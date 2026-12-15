#!/usr/bin/env node
// scripts/test-auth-cancel.js —— 「中止授权」必须还原成点授权之前的状态（1028）
//
// 事故：百家号本来已授权，点「重新授权」→ 关窗口 → 点「取消」，卡片永久变成「用户已取消」，
// 可 profile 里的登录态还在。根因＝/cancel 把 status 写成终态 cancelled，而它只是一种动作结果。
// 修法＝auth 启动时快照、cancel 时还原（auth-manager/lib/auth-cancel.js）。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-auth-cancel.js
// 不启 9876、不开浏览器；自建临时企业，跑完清理。
const fs = require('fs');
const path = require('path');
const store = require(path.join(__dirname, '..', 'auth-manager', 'store.js'));
const authCancel = require(path.join(__dirname, '..', 'auth-manager', 'lib', 'auth-cancel.js'));

const ENT = '取消还原测试';
const PLAT = 'csdn';
let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg); }
  else { fail++; console.log('  ❌ ' + msg); }
}

function resetState(v) { store.saveState(ENT, v || {}); }
function startAuth() {
  // 与 server.js 的 /api/auth 启动动作一致
  store.setPlatformState(ENT, PLAT, { status: 'authorizing', err: null, url: null, noCredential: false });
}

try {
  // 不往 enterprises.json 注册：loadState/setPlatformState 只按名字读写 auth-state，
  // 注册了反而会在 selfcheck 期间让别的会话看到「幽灵企业」。跑完只删状态文件。
  console.log('== 中止授权还原测试（临时状态「' + ENT + '」）==');

  // A. 已授权 → 重新授权 → 取消：原样回到已授权（含到期与会话字段）
  const at = Date.now() - 86400000;
  const exp = Date.now() + 10 * 86400000;
  resetState({
    [PLAT]: { status: 'authorized', lastCheck: at, url: 'https://www.csdn.net/', err: null,
      noCredential: false, sessionKind: 'cookie', sessionExpiresAt: exp, sessionCookie: 'UserToken',
      sessionTtlDays: 180, sessionProbedAt: at, sessionSource: 'file', authAt: at, authAtApprox: false },
  });
  authCancel.snapshot(ENT, PLAT);
  startAuth();
  const a = authCancel.restore(ENT, PLAT);
  const sa = store.loadState(ENT)[PLAT] || {};
  ok(a.restored === true && a.status === 'authorized', 'A 已授权 → 取消 → 还原为 authorized');
  ok(sa.lastCheck === at && sa.url === 'https://www.csdn.net/', 'A lastCheck / url 原样保留');
  ok(sa.sessionKind === 'cookie' && sa.sessionCookie === 'UserToken' && sa.sessionExpiresAt === exp, 'A 到期与会话字段原样保留');
  ok(sa.authAt === at && sa.authAtApprox === false, 'A 会话建立时间未被改写（不把「取消」当重新登录）');
  ok(!('at' in sa), 'A 快照时间戳未写进 auth-state');

  // B. 从未授权 → 取消：未授权，不伪造 lastCheck
  resetState({});
  authCancel.snapshot(ENT, PLAT);
  startAuth();
  const b = authCancel.restore(ENT, PLAT);
  const sb = store.loadState(ENT)[PLAT] || {};
  ok(b.restored === false && sb.status === 'unauthorized' && !sb.lastCheck, 'B 无历史状态 → 取消 → 未授权（lastCheck 为空）');

  // C. 旧数据里的 cancelled → 取消：不可信，按未授权处理（不再把「已取消」传下去）
  resetState({ [PLAT]: { status: 'cancelled', err: '用户取消', lastCheck: at } });
  authCancel.snapshot(ENT, PLAT);
  startAuth();
  const c = authCancel.restore(ENT, PLAT);
  const sc = store.loadState(ENT)[PLAT] || {};
  ok(c.restored === false && sc.status === 'unauthorized' && sc.err === null, 'C 旧 cancelled 快照 → 未授权、清掉「用户取消」');

  // D. 快照过期（>30 分钟）：不还原旧状态
  resetState({ [PLAT]: { status: 'authorized', lastCheck: at, url: 'https://x' } });
  authCancel.snapshot(ENT, PLAT);
  const key = ENT + '\u0000' + PLAT;
  authCancel._snapshots.get(key).at = Date.now() - authCancel.TTL_MS - 1000;
  startAuth();
  const d = authCancel.restore(ENT, PLAT);
  const sd = store.loadState(ENT)[PLAT] || {};
  ok(d.restored === false && sd.status === 'unauthorized', 'D 超过 30 分钟的快照不还原（防隔天取消还原到旧状态）');
} finally {
  try { fs.rmSync(path.join(store.STATE_DIR, ENT + '.json'), { force: true }); } catch (e) {}
  console.log('  测试状态已清理');
}

console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
