// lib/auth-cancel.js —— 中止授权时，把卡片还原成「点授权之前」的样子
//
// 为什么（1028 用户实测）：
//   百家号本来是已授权的：点「重新授权」→ 关掉窗口 → 点「取消」，
//   卡片永久变成「用户已取消」，可 profile 里的登录态明明还在（点一次检测就能恢复）。
//   根因＝/cancel 把 status 写成了终态 cancelled。**cancelled 不是一种授权状态**，
//   它只表示「这次授权动作被中止了」——平台该显示什么，取决于它自己有没有登录态。
//
// 做法：点「授权/重新授权」那一刻给登记簿拍一张快照，中止时原样写回。
//   - 快照只保留展示相关字段；session* 授权流程本身不动，但一并还原以防万一。
//   - 旧版本写下的 cancelled 快照不可信（原状态已经丢了）→ 退回「未授权」，由下一次检测定论。
//   - 快照 30 分钟内有效：超过就当过期，避免隔天取消时还原到很久以前的状态。
const store = require('../store');

const KEEP = ['status', 'err', 'url', 'lastCheck', 'noCredential', 'sessionKind', 'sessionExpiresAt',
  'sessionCookie', 'sessionTtlDays', 'sessionProbedAt', 'sessionSource', 'authAt', 'authAtApprox'];
const TTL_MS = 30 * 60 * 1000;
const snapshots = new Map();
const keyOf = (ent, platform) => ent + '\u0000' + platform;

function snapshot(ent, platform) {
  const s = store.loadState(ent)[platform] || {};
  const snap = { at: Date.now() };
  for (const f of KEEP) if (f in s) snap[f] = s[f];
  snapshots.set(keyOf(ent, platform), snap);
  return snap;
}

function restore(ent, platform) {
  const key = keyOf(ent, platform);
  const snap = snapshots.get(key);
  if (snap && Date.now() - snap.at < TTL_MS
      && snap.status && snap.status !== 'cancelled' && snap.status !== 'authorizing') {
    const { at, ...patch } = snap;
    store.setPlatformState(ent, platform, patch);
    return { status: snap.status, restored: true };
  }
  snapshots.delete(key);
  store.setPlatformState(ent, platform, { status: 'unauthorized', err: null, url: null, lastCheck: null });
  return { status: 'unauthorized', restored: false };
}

module.exports = { snapshot, restore, KEEP, TTL_MS, _snapshots: snapshots };
