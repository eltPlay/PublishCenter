'use strict';

const { sortByDateThenAtDesc, parseAtToMs, localDateString } = require('../common');
const { sanitizeText } = require('../sanitize');

/**
 * daily-run-log*.json：{ _note, updatedAt?, runs: [{date,customer,status,note,at}] }
 * 多本台账合并展示；不修改文件，也不推断缺失的客户行。
 */

function normalizeRuns(data) {
  if (!data || typeof data !== 'object') return [];
  const runs = Array.isArray(data.runs) ? data.runs : [];
  return runs
    .filter((run) => run && typeof run === 'object')
    .map((run) => ({
      date: String(run.date || ''),
      customer: String(run.customer || 'all'),
      status: String(run.status || 'unknown'),
      note: sanitizeText(run.note || ''),
      at: String(run.at || ''),
      atMs: parseAtToMs(run.at)
    }))
    .filter((run) => run.date || run.at);
}

function parseLedger(id, label, file, result) {
  const data = result && result.ok ? result.data : null;
  const runs = normalizeRuns(data);
  runs.sort(sortByDateThenAtDesc);
  return {
    id,
    label,
    file,
    exists: Boolean(result && result.exists),
    ok: Boolean(result && result.ok),
    error: result ? result.error : '未读取',
    updatedAt: data && data.updatedAt ? String(data.updatedAt) : '',
    runCount: runs.length,
    note: data && data._note ? sanitizeText(data._note) : '',
    runs
  };
}

function summarizeLedgers(ledgers, today = localDateString(), recentLimit = 30) {
  const files = ledgers.map((ledger) => {
    const todayRuns = ledger.runs.filter((run) => run.date === today);
    return {
      id: ledger.id,
      label: ledger.label,
      file: ledger.file,
      exists: ledger.exists,
      ok: ledger.ok,
      error: ledger.error,
      updatedAt: ledger.updatedAt,
      runCount: ledger.runCount,
      todayCount: todayRuns.length,
      latest: ledger.runs[0] || null,
      todayRuns
    };
  });

  const todayRuns = [];
  const recent = [];
  for (const ledger of ledgers) {
    for (const run of ledger.runs) {
      const entry = {
        ledgerId: ledger.id,
        ledgerLabel: ledger.label,
        file: ledger.file,
        ...run
      };
      if (run.date === today) todayRuns.push(entry);
      recent.push(entry);
    }
  }

  todayRuns.sort(sortByDateThenAtDesc);
  recent.sort(sortByDateThenAtDesc);

  return {
    files,
    today,
    todayRuns,
    recent: recent.slice(0, recentLimit)
  };
}

module.exports = {
  normalizeRuns,
  parseLedger,
  summarizeLedgers
};
