'use strict';

/** 本地日期（服务器时区，公司机即 Asia/Shanghai）→ YYYY-MM-DD */
function localDateString(input = Date.now()) {
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 解析台账里的 "2026/9/16 18:46:06" 与 ISO 时间；失败返回 0 */
function parseAtToMs(value) {
  if (!value || typeof value !== 'string') return 0;
  const s = value.trim();
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (m) {
    return new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6] || 0)
    ).getTime();
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function toIso(ms) {
  if (!ms) return null;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function sortByDateThenAtDesc(a, b) {
  const da = String(a.date || '');
  const db = String(b.date || '');
  if (da !== db) return db.localeCompare(da);
  return parseAtToMs(b.at) - parseAtToMs(a.at);
}

module.exports = {
  localDateString,
  parseAtToMs,
  clampInt,
  toIso,
  sortByDateThenAtDesc
};
