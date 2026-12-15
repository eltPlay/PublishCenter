'use strict';

const fs = require('fs');
const path = require('path');
const { sourceAbsPath } = require('../source-defs');
const { loadJson } = require('../sources');
const { localDateString } = require('../common');

/**
 * 每日看板输出扫描（只读）。
 *
 * 正本输出（1214 盘点）：
 *   - day_dashboard.js 默认 → 产物库/文档/_运营/看板/每日看板-<YYYYMMDD>.html
 *   - board_daily.js      → 产物库/文档/_运营/看板/<YYYY-MM>/每日看板-<YYYYMMDD>.html
 *   - 单文件、数据内嵌、零外部依赖；这里兼容两种落点并按日期去重。
 *
 * 不生成、不修复、不执行计划任务；缺失日期只返回生成命令提示。
 */

const DASHBOARD_DIR = '产物库/文档/_运营/看板';
const DASHBOARD_FILE_RE = /^每日看板-(\d{8})\.html$/;
const MONTH_DIR_RE = /^\d{4}-\d{2}$/;
const ASSET_EXT_RE = /\.(css|js|mjs|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|json|map)$/i;

function ymdToDate(ymd) {
  if (!/^\d{8}$/.test(ymd)) return '';
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(4, 6));
  const d = Number(ymd.slice(6, 8));
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function dateToYmd(date) {
  return String(date).replace(/-/g, '');
}

function shiftDate(date, offsetDays) {
  const [y, m, d] = String(date).split('-').map(Number);
  const dt = new Date(y, m - 1, d + offsetDays);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function dashboardMetrics(root, ymd) {
  const result = loadJson(root, `publish-pipeline/out/dashboard-${ymd}.json`);
  if (!result.ok || !result.data || typeof result.data !== 'object') return null;
  const data = result.data;
  const overall = data.overall && typeof data.overall === 'object' ? data.overall : {};
  const kpi = data.kpi && typeof data.kpi === 'object' ? data.kpi : {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    overallLevel: overall.level ? String(overall.level) : '',
    overallLabel: overall.label ? String(overall.label) : '',
    created: num(kpi.created),
    published: num(kpi.published),
    failed: num(kpi.failed),
    missing: num(kpi.missing),
    draft: num(kpi.draft)
  };
}

function scanDashboards(root, options = {}) {
  const today = options.today || localDateString();
  const days = Math.min(60, Math.max(1, Number(options.days) || 14));
  const base = sourceAbsPath(root, DASHBOARD_DIR);

  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return {
      exists: false,
      dir: DASHBOARD_DIR,
      total: 0,
      missingRecent: 0,
      latest: null,
      items: []
    };
  }

  const candidates = [];
  for (const entry of dirEntries) {
    if (entry.isFile()) {
      const match = DASHBOARD_FILE_RE.exec(entry.name);
      if (!match) continue;
      const date = ymdToDate(match[1]);
      if (!date) continue;
      const abs = path.join(base, entry.name);
      try {
        const st = fs.statSync(abs);
        candidates.push({
          ymd: match[1],
          date,
          fileName: entry.name,
          relPath: entry.name,
          layout: 'flat',
          abs,
          size: st.size,
          mtimeMs: st.mtimeMs
        });
      } catch {
        // 并发删除时跳过
      }
      continue;
    }

    if (entry.isDirectory() && MONTH_DIR_RE.test(entry.name)) {
      let sub = [];
      try {
        sub = fs.readdirSync(path.join(base, entry.name), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of sub) {
        if (!file.isFile()) continue;
        const match = DASHBOARD_FILE_RE.exec(file.name);
        if (!match) continue;
        const date = ymdToDate(match[1]);
        if (!date) continue;
        const abs = path.join(base, entry.name, file.name);
        try {
          const st = fs.statSync(abs);
          candidates.push({
            ymd: match[1],
            date,
            fileName: file.name,
            relPath: `${entry.name}/${file.name}`,
            layout: 'month',
            abs,
            size: st.size,
            mtimeMs: st.mtimeMs
          });
        } catch {
          // 跳过
        }
      }
    }
  }

  // 同日期多份：最新 mtime 优先；mtime 相同（git checkout 常见）时月目录优先，稳定可复现。
  const byDate = new Map();
  for (const candidate of candidates) {
    const current = byDate.get(candidate.date);
    if (!current) {
      byDate.set(candidate.date, candidate);
      continue;
    }
    const newer = candidate.mtimeMs > current.mtimeMs;
    const sameTime = candidate.mtimeMs === current.mtimeMs;
    if (newer || (sameTime && candidate.layout === 'month' && current.layout !== 'month')) {
      byDate.set(candidate.date, candidate);
    }
  }

  const duplicates = new Map();
  for (const candidate of candidates) {
    duplicates.set(candidate.date, (duplicates.get(candidate.date) || 0) + 1);
  }

  const generated = [...byDate.values()]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((item) => ({
      date: item.date,
      ymd: item.ymd,
      generated: true,
      fileName: item.fileName,
      relPath: item.relPath,
      layout: item.layout,
      size: item.size,
      mtimeMs: item.mtimeMs,
      mtime: new Date(item.mtimeMs).toISOString(),
      alternates: Math.max(0, (duplicates.get(item.date) || 1) - 1),
      previewUrl: `/daily-dashboard/${item.ymd}/`,
      downloadUrl: `/api/dashboards/download?date=${item.ymd}`,
      metrics: dashboardMetrics(root, item.ymd)
    }));

  const missing = [];
  for (let i = 0; i < days; i += 1) {
    const date = shiftDate(today, -i);
    if (!byDate.has(date)) {
      missing.push({
        date,
        ymd: dateToYmd(date),
        generated: false
      });
    }
  }

  const items = [...generated, ...missing]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 120);

  return {
    exists: true,
    dir: DASHBOARD_DIR,
    today,
    rangeDays: days,
    total: generated.length,
    missingRecent: missing.length,
    latest: generated[0] || null,
    items
  };
}

function findDashboardByDate(root, ymd) {
  if (!/^\d{8}$/.test(String(ymd || ''))) return null;
  const scan = scanDashboards(root, { days: 1 });
  return scan.items.find((item) => item.generated && item.ymd === ymd) || null;
}

/** 解析预览目录内的相对资源；返回 null 表示越界/类型不允许 */
function resolveDashboardAsset(root, ymd, relAsset) {
  const entry = findDashboardByDate(root, ymd);
  if (!entry) return null;

  const base = sourceAbsPath(root, DASHBOARD_DIR);
  const entryDir = path.dirname(path.join(base, entry.relPath));

  const clean = String(relAsset || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');

  if (!clean) {
    return { abs: path.join(base, entry.relPath), isHtml: true, fileName: entry.fileName };
  }
  if (clean.split('/').some((segment) => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    return null;
  }

  const abs = path.resolve(entryDir, clean);
  const relCheck = path.relative(entryDir, abs);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
  if (!ASSET_EXT_RE.test(abs) && !/\.html?$/i.test(abs)) return null;

  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return null;
    return {
      abs,
      isHtml: /\.html?$/i.test(abs),
      fileName: path.basename(abs),
      size: st.size
    };
  } catch {
    return null;
  }
}

module.exports = {
  DASHBOARD_DIR,
  DASHBOARD_FILE_RE,
  ASSET_EXT_RE,
  scanDashboards,
  findDashboardByDate,
  resolveDashboardAsset,
  dashboardMetrics
};
