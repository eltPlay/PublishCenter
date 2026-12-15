'use strict';
// shunqi-target.js —— 顺企「当日目标表」的唯一读取口（paused 与 planned 都从这里出）。
//
// 为什么要有（1102 I4）：这张表原来被三处各读各的——
//   · shunqi_round_ledger.js 读 product/news（并跳过 paused），
//   · preflight.js 根本不读它（只看账号清单），
//   · run-shunqi-account.js 完全不读，
// 于是「示例企业A2 暂停」这个开关只在记账时生效：preflight 照旧报 accounts=5（任务书的继续条件
// 正是 accounts=5），单账号工具也能直接给技术测试号发稿——两处都不会报错。
// 现在开关只有一份读法，两个入口都从这里取。
const fs = require('fs');
const path = require('path');

function fileOf(root) {
  return path.join(root, 'publish-pipeline', 'cron', 'example_a-shunqi-daily-target.json');
}

function load(root) {
  const file = fileOf(root);
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const accounts = j && j.accounts && typeof j.accounts === 'object' ? j.accounts : {};
    return { accounts, file, error: null };
  } catch (e) {
    // 读不到 ≠ 全暂停：上层按「没暂停」继续跑，但要能看见 error（别把坏文件当成停班理由）。
    return { accounts: {}, file, error: e.code === 'ENOENT' ? '目标表不存在' : String(e.message) };
  }
}

function pausedSet(root) {
  const { accounts } = load(root);
  return new Set(Object.keys(accounts).filter((k) => accounts[k] && accounts[k].paused));
}

function isPaused(root, ent) {
  const { accounts, error } = load(root);
  const row = accounts[ent];
  return {
    paused: !!(row && row.paused),
    reason: row && row.pausedReason ? String(row.pausedReason) : null,
    error
  };
}

// 参与账号的当日目标合计（paused 不计）。读不到返回 null——上层要能区分「目标 0 篇」与「读不到」。
function plannedTotal(root) {
  const { accounts, error } = load(root);
  if (error) return null;
  let n = 0;
  for (const k of Object.keys(accounts)) {
    const a = accounts[k] || {};
    if (a.paused) continue;
    n += Number(a.product || 0) + Number(a.news || 0);
  }
  return n;
}

module.exports = { fileOf, load, pausedSet, isPaused, plannedTotal };
