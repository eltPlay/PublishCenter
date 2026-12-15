'use strict';

const { localDateString, toIso } = require('../common');
const { sanitizeUrl } = require('../sanitize');

/**
 * progress.json：{ "企业:任务ID:平台": { status, url, mode, ts, ... } }
 * 只读派生：总览、批次分组、失败/重试列表。原始对象不改。
 */

const FAILURE_STATUSES = ['failed', 'retry', 'blocked'];

function splitKey(key) {
  const parts = String(key).split(':');
  return {
    enterprise: parts[0] || '(未知企业)',
    task: parts[1] || '(未知任务)',
    platform: parts[2] || '(未知平台)'
  };
}

function parseItems(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  return Object.keys(raw).map((key) => {
    const value = raw[key] && typeof raw[key] === 'object' ? raw[key] : {};
    const parts = splitKey(key);
    const ts = Number(value.ts) || 0;
    return {
      key,
      ...parts,
      status: String(value.status || 'unknown'),
      url: sanitizeUrl(value.url),
      mode: value.mode ? String(value.mode) : '',
      ts,
      tsIso: toIso(ts)
    };
  });
}

function countBy(items, field) {
  const map = new Map();
  for (const item of items) {
    const name = item[field] || '(未知)';
    map.set(name, (map.get(name) || 0) + 1);
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function summarizeProgress(raw, today = localDateString()) {
  const items = parseItems(raw);
  const byStatus = {};
  let latestTs = 0;
  for (const item of items) {
    byStatus[item.status] = (byStatus[item.status] || 0) + 1;
    if (item.ts > latestTs) latestTs = item.ts;
  }

  const todayItems = items.filter((item) => item.ts && localDateString(item.ts) === today);
  const todayByStatus = {};
  for (const item of todayItems) {
    todayByStatus[item.status] = (todayByStatus[item.status] || 0) + 1;
  }

  return {
    total: items.length,
    byStatus,
    byEnterprise: countBy(items, 'enterprise'),
    byPlatform: countBy(items, 'platform'),
    latestTs,
    latestIso: toIso(latestTs),
    today: {
      date: today,
      total: todayItems.length,
      byStatus: todayByStatus
    }
  };
}

function groupBatches(raw, options = {}) {
  const {
    limit = 100,
    enterprise = '',
    q = '',
    status = ''
  } = options;

  const groups = new Map();
  for (const item of parseItems(raw)) {
    const id = `${item.enterprise}:${item.task}`;
    let group = groups.get(id);
    if (!group) {
      group = {
        id,
        enterprise: item.enterprise,
        task: item.task,
        platforms: [],
        total: 0,
        statusCounts: {},
        firstTs: 0,
        lastTs: 0,
        lastUrl: ''
      };
      groups.set(id, group);
    }
    group.total += 1;
    group.statusCounts[item.status] = (group.statusCounts[item.status] || 0) + 1;
    if (!group.platforms.includes(item.platform)) group.platforms.push(item.platform);
    if (item.ts && (!group.firstTs || item.ts < group.firstTs)) group.firstTs = item.ts;
    if (item.ts >= group.lastTs) {
      group.lastTs = item.ts;
      if (item.url) group.lastUrl = item.url;
    }
  }

  let list = [...groups.values()];
  if (enterprise) list = list.filter((g) => g.enterprise === enterprise);
  if (q) {
    const needle = String(q).toLowerCase();
    list = list.filter(
      (g) => g.id.toLowerCase().includes(needle) || g.task.toLowerCase().includes(needle)
    );
  }
  if (status) list = list.filter((g) => (g.statusCounts[status] || 0) > 0);
  list.sort((a, b) => b.lastTs - a.lastTs || a.id.localeCompare(b.id));

  const total = list.length;
  list = list.slice(0, limit).map((g) => ({
    ...g,
    platforms: g.platforms.sort(),
    firstIso: toIso(g.firstTs),
    lastIso: toIso(g.lastTs)
  }));

  return { total, limit, items: list };
}

function listFailures(raw, options = {}) {
  const {
    statuses = FAILURE_STATUSES,
    enterprise = '',
    limit = 200
  } = options;

  const allowed = new Set(
    String(statuses || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
  const wanted = allowed.size ? allowed : new Set(FAILURE_STATUSES);

  const counts = { failed: 0, retry: 0, blocked: 0 };
  const all = parseItems(raw);
  for (const item of all) {
    if (item.status in counts) counts[item.status] += 1;
  }

  let items = all.filter((item) => wanted.has(item.status));
  if (enterprise) items = items.filter((item) => item.enterprise === enterprise);
  items.sort((a, b) => b.ts - a.ts || a.key.localeCompare(b.key));

  return {
    counts,
    total: items.length,
    limit,
    items: items.slice(0, limit)
  };
}

function countBatches(raw) {
  const ids = new Set();
  for (const item of parseItems(raw)) ids.add(`${item.enterprise}:${item.task}`);
  return ids.size;
}

module.exports = {
  FAILURE_STATUSES,
  parseItems,
  summarizeProgress,
  groupBatches,
  listFailures,
  countBatches
};
