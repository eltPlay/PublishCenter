// auth-manager/cli-expiry-check.js — CLI 触发一次「会话到期探测」强刷并打印摘要（1008）。
// 为什么要有：任务书第 0 步登录态自动重登（--login）成功后，auth-state 登记簿里的
//   sessionExpiresAt/authAt 仍是旧值——预检读的就是登记簿，不刷新则明天照样判过期缺班。
//   登记簿的正本更新者是 session-expiry.refresh（9876 巡检同款），这里只是命令行入口。
// 用法：node auth-manager/cli-expiry-check.js <企业名> [平台键]   （平台键默认打全部）
const store = require('./store');
const expiry = require('./session-expiry');

(async () => {
  const ent = process.argv[2];
  if (!ent) { console.error('usage: cli-expiry-check.js <企业名> [平台键]'); process.exit(2); }
  await expiry.refresh(ent, { force: true });
  const s = store.loadState(ent) || {};
  const only = process.argv[3];
  const views = {};
  for (const [k, v] of Object.entries(s)) {
    if (only && k !== only) continue;
    if (!v || typeof v !== 'object') continue;
    views[k] = {
      status: v.status || null,
      authAt: v.authAt || null,
      sessionExpiresAt: v.sessionExpiresAt || null,
      expFuture: v.sessionExpiresAt ? v.sessionExpiresAt > Date.now() : null,
      sessionProbedAt: v.sessionProbedAt || null,
    };
  }
  console.log(JSON.stringify(views));
  process.exit(0);
})().catch((e) => { console.error('refresh failed: ' + (e.message || e)); process.exit(1); });
