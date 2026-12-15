'use strict';

const { sanitizeText } = require('../sanitize');

/**
 * shadow-ledger.json：{ schema, days: [{date, verdict, checked_at, gates, sections, ...}] }
 * 只读派生：最近对账结论、门禁失败项、节次偏差。源文件由 daily_runner 维护。
 */

function sectionVerdictClass(verdict) {
  const v = String(verdict || '').toUpperCase();
  if (v === 'OK' || v === 'DONE') return 'ok';
  if (v === 'WARN' || v === 'PARTIAL') return 'warn';
  if (v === 'FAIL' || v === 'ERROR' || v === 'MISSING') return 'bad';
  return 'muted';
}

function summarizeDay(day) {
  const gates = day.gates && typeof day.gates === 'object' ? day.gates : {};
  const failed = Array.isArray(gates.failed) ? gates.failed.map(String) : [];
  const sections = Array.isArray(day.sections) ? day.sections : [];
  const byVerdict = {};
  const mismatches = [];

  for (const section of sections) {
    if (!section || typeof section !== 'object') continue;
    const verdict = String(section.verdict || 'UNKNOWN');
    byVerdict[verdict] = (byVerdict[verdict] || 0) + 1;
    if (sectionVerdictClass(verdict) === 'bad' || sectionVerdictClass(verdict) === 'warn') {
      if (mismatches.length < 12) {
        mismatches.push({
          id: String(section.id || ''),
          client: String(section.client || ''),
          title: sanitizeText(section.title || ''),
          planned: section.planned == null ? null : section.planned,
          actual: section.actual == null ? null : section.actual,
          diff: section.diff == null ? null : section.diff,
          unit: String(section.unit || ''),
          verdict,
          note: sanitizeText(section.note || '')
        });
      }
    }
  }

  return {
    date: String(day.date || ''),
    verdict: String(day.verdict || 'UNKNOWN'),
    checkedAt: String(day.checked_at || ''),
    baseline: Boolean(day.baseline),
    gates: {
      ok: Boolean(gates.ok),
      total: Number(gates.total) || 0,
      failedCount: failed.length,
      failed
    },
    sectionsTotal: sections.length,
    sectionsByVerdict: byVerdict,
    mismatches
  };
}

function summarizeShadow(data, limit = 7) {
  const days = data && Array.isArray(data.days) ? data.days.filter(Boolean) : [];
  const sorted = [...days].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  const normalized = sorted.map(summarizeDay);
  return {
    totalDays: normalized.length,
    updatedAt: data && data.updatedAt ? String(data.updatedAt) : '',
    latest: normalized[0] || null,
    recent: normalized.slice(0, limit)
  };
}

module.exports = {
  summarizeDay,
  summarizeShadow
};
