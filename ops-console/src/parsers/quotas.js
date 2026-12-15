'use strict';

/**
 * 配额/目标：只读 cron/*.json 的机器目标值。
 * 明确不输出 note / pausedReason / credentialFile / poolIndex 等自由文本与路径，
 * 避免把账号说明、口令文件位置带进看板。
 */

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeAccounts(accounts) {
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) return [];
  return Object.keys(accounts)
    .map((name) => {
      const value = accounts[name];
      if (value && typeof value === 'object') {
        return {
          account: name,
          product: asNumber(value.product),
          news: asNumber(value.news),
          paused: Boolean(value.paused)
        };
      }
      return {
        account: name,
        product: null,
        news: asNumber(value),
        paused: false
      };
    })
    .sort((a, b) => a.account.localeCompare(b.account));
}

function sumField(accounts, field) {
  let sum = 0;
  let any = false;
  for (const account of accounts) {
    const value = account[field];
    if (typeof value === 'number') {
      sum += value;
      any = true;
    }
  }
  return any ? sum : null;
}

function normalizeSelfMediaPlan(data) {
  return {
    total: asNumber(data.total),
    start: data.start ? String(data.start) : '',
    end: data.end ? String(data.end) : '',
    platforms: Array.isArray(data.platforms) ? data.platforms.map(String) : [],
    preZhihuPerDay: asNumber(data.preZhihuPerDay),
    postZhihuPerDay: asNumber(data.postZhihuPerDay),
    taperFrom: data.taperFrom ? String(data.taperFrom) : '',
    taperPerDay: asNumber(data.taperPerDay),
    postZhihuUntil: data.postZhihuUntil ? String(data.postZhihuUntil) : '',
    holidays: Array.isArray(data.holidays) ? data.holidays.map(String) : []
  };
}

function parseQuota(def, data) {
  if (!data || typeof data !== 'object') return null;
  const accounts = normalizeAccounts(data.accounts);
  const kind = def.id.includes('selfmedia') ? 'selfmedia-plan' : 'daily-target';
  const totalProduct =
    asNumber(data.productPerDay) != null ? asNumber(data.productPerDay) : sumField(accounts, 'product');
  const totalNews =
    asNumber(data.newsPerDay) != null ? asNumber(data.newsPerDay) : sumField(accounts, 'news');

  const item = {
    id: def.id,
    label: def.label,
    file: def.file,
    enterprise: data.enterprise ? String(data.enterprise) : '',
    updatedAt: data.updatedAt ? String(data.updatedAt) : '',
    kind,
    accounts,
    totals: {
      accountCount: accounts.length,
      product: totalProduct,
      news: totalNews
    }
  };

  if (kind === 'selfmedia-plan') {
    item.plan = normalizeSelfMediaPlan(data);
    item.totals.product = null;
    item.totals.news = null;
  }

  return item;
}

module.exports = {
  parseQuota,
  normalizeAccounts
};
