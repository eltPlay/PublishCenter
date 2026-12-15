'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  summarizeProgress,
  groupBatches,
  listFailures
} = require('../src/parsers/progress');
const { parseLedger, summarizeLedgers } = require('../src/parsers/ledgers');
const { summarizeShadow } = require('../src/parsers/shadow');
const { parseQuota } = require('../src/parsers/quotas');
const { listLogFiles, readLogTail } = require('../src/parsers/logs');
const { scanDashboards, findDashboardByDate } = require('../src/parsers/dashboards');
const { sanitizeUrl } = require('../src/sanitize');
const { runSelfCheck } = require('../src/selfcheck');
const { localDateString } = require('../src/common');

const FIXTURE_ROOT = path.join(__dirname, 'fixtures', 'ws');
const PIPELINE = path.join(FIXTURE_ROOT, 'publish-pipeline');

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_ROOT, rel), 'utf8'));
}

test('progress: 总览计数、今日计数与状态分布', () => {
  const raw = readJson('publish-pipeline/progress.json');
  const summary = summarizeProgress(raw, '2026-12-14');
  assert.equal(summary.total, 5);
  assert.equal(summary.byStatus.done, 2);
  assert.equal(summary.byStatus.failed, 1);
  assert.equal(summary.byStatus.retry, 1);
  assert.equal(summary.byStatus.blocked, 1);
  assert.equal(summary.today.total, 0);

  const withToday = JSON.parse(JSON.stringify(raw));
  withToday['测试企业:task-a:shunqi'].ts = Date.now();
  const todaySummary = summarizeProgress(withToday, localDateString());
  assert.equal(todaySummary.today.total, 1);
  assert.equal(todaySummary.today.byStatus.done, 1);
});

test('progress: 任务组分组、筛选与失败列表', () => {
  const raw = readJson('publish-pipeline/progress.json');
  const groups = groupBatches(raw, { limit: 10 });
  assert.equal(groups.total, 4);
  const taskA = groups.items.find((item) => item.id === '测试企业:task-a');
  assert.ok(taskA);
  assert.equal(taskA.total, 2);
  assert.deepEqual(taskA.platforms, ['shunqi', 'sohu']);
  assert.equal(taskA.statusCounts.done, 1);
  assert.equal(taskA.statusCounts.failed, 1);

  assert.equal(groupBatches(raw, { limit: 10, status: 'failed' }).total, 1);
  assert.equal(groupBatches(raw, { limit: 10, enterprise: '第二企业' }).total, 2);
  assert.equal(groupBatches(raw, { limit: 10, q: 'task-c' }).total, 1);

  const failures = listFailures(raw, { limit: 10 });
  assert.equal(failures.counts.failed, 1);
  assert.equal(failures.counts.retry, 1);
  assert.equal(failures.counts.blocked, 1);
  assert.equal(failures.total, 3);
  assert.equal(failures.items[0].status, 'blocked'); // ts 最大

  const retryOnly = listFailures(raw, { statuses: ['retry'], limit: 10 });
  assert.equal(retryOnly.total, 1);
  assert.ok(!JSON.stringify(retryOnly).includes('SECRETTOKEN'));
});

test('progress/sanitize: 链接里的 token 参数被删除，其余 query 保留', () => {
  const raw = readJson('publish-pipeline/progress.json');
  const failures = listFailures(raw, { limit: 10 });
  const done = summarizeProgress(raw);
  assert.equal(done.total, 5);
  const url = sanitizeUrl(raw['测试企业:task-a:shunqi'].url);
  assert.equal(url, 'https://example.com/news/1.asp?keep=1');
  assert.ok(!JSON.stringify(failures).includes('SECRET'));
});

test('ledgers: 多本台账合并、今日行与备注脱敏', () => {
  const main = readJson('publish-pipeline/daily-run-log.json');
  const night = readJson('publish-pipeline/daily-run-log-night.json');
  const ledgers = [
    parseLedger('daily-main', '主台账', 'daily-run-log.json', { ok: true, exists: true, error: null, data: main }),
    parseLedger('daily-night', '夜班台账', 'daily-run-log-night.json', { ok: true, exists: true, error: null, data: night })
  ];
  const summary = summarizeLedgers(ledgers, '2026-12-14');
  assert.equal(summary.todayRuns.length, 2);
  assert.equal(summary.recent[0].date, '2026-12-14');
  assert.equal(summary.files[0].todayCount, 1);
  const note = summary.recent.find((run) => run.date === '2026-12-13').note;
  assert.ok(!note.includes('SHOULD_NOT_LEAK'));
  assert.ok(note.includes('Cookie: ***'));
});

test('shadow: 最近对账结论与偏差节次', () => {
  const data = readJson('publish-pipeline/out/daily-runner/shadow-ledger.json');
  const shadow = summarizeShadow(data);
  assert.equal(shadow.totalDays, 2);
  assert.equal(shadow.latest.date, '2026-12-14');
  assert.equal(shadow.latest.verdict, 'MISMATCH');
  assert.equal(shadow.latest.gates.failedCount, 1);
  assert.deepEqual(shadow.latest.gates.failed, ['g1']);
  assert.equal(shadow.latest.sectionsTotal, 2);
  assert.equal(shadow.latest.mismatches.length, 1);
  assert.equal(shadow.latest.mismatches[0].id, 'example_a.create');
});

test('quotas: 两种目标结构归一化，且不输出 note/凭据路径', () => {
  const example_a = parseQuota(
    { id: 'quota-example_a-shunqi', label: '示例企业A顺企日目标', file: 'example_a.json' },
    readJson('publish-pipeline/cron/example_a-shunqi-daily-target.json')
  );
  assert.equal(example_a.kind, 'daily-target');
  assert.equal(example_a.accounts.length, 2);
  assert.equal(example_a.totals.product, 40);
  assert.equal(example_a.totals.news, 20);
  assert.equal(example_a.accounts.find((a) => a.account === '账号乙').paused, true);
  const example_aJson = JSON.stringify(example_a);
  assert.ok(!example_aJson.includes('SECRET-NOTE'));
  assert.ok(!example_aJson.includes('13900000000'));

  const example_c = parseQuota(
    { id: 'quota-example_c-shunqi', label: '示例企业C顺企日目标', file: 'example_c.json' },
    readJson('publish-pipeline/cron/example_c-shunqi-daily-target.json')
  );
  assert.equal(example_c.totals.product, 10);
  assert.equal(example_c.totals.news, 5);
  assert.ok(!JSON.stringify(example_c).includes('SECRET-PATH'));

  const plan = parseQuota(
    { id: 'quota-example_e-selfmedia', label: '示例企业E自媒体年度计划', file: 'plan.json' },
    readJson('publish-pipeline/cron/example_e-selfmedia-plan.json')
  );
  assert.equal(plan.kind, 'selfmedia-plan');
  assert.equal(plan.plan.total, 1200);
  assert.equal(plan.plan.platforms.length, 3);
  assert.equal(plan.totals.product, null);
  assert.ok(!JSON.stringify(plan).includes('SECRET-NOTE'));
});

test('logs: 只读尾部、白名单校验与脱敏', () => {
  const outDir = path.join(PIPELINE, 'out');
  const files = listLogFiles(outDir, 10);
  assert.equal(files.length, 2);
  assert.equal(files[0].file, 'pipeline-20261214.log');

  const tail = readLogTail(outDir, 'pipeline-20261214.log', 2);
  assert.equal(tail.ok, true);
  assert.equal(tail.lines.length, 2);
  assert.ok(tail.lines[1].includes('完成'));
  assert.ok(!tail.lines.join('\n').includes('SHOULD_NOT_LEAK'));

  const full = readLogTail(outDir, 'pipeline-20261214.log', 100);
  const text = full.lines.join('\n');
  assert.ok(text.includes('pv_sig=***'));
  assert.ok(text.includes('Cookie: ***'));
  assert.ok(text.includes('Authorization: ***'));

  const bad = readLogTail(outDir, '../progress.json', 10);
  assert.equal(bad.ok, false);
});

test('dashboards: 两种落点扫描、日期去重、缺失日期与看板指标', () => {
  const scan = scanDashboards(FIXTURE_ROOT, { today: '2026-12-14', days: 14 });
  assert.equal(scan.exists, true);
  assert.equal(scan.total, 2);
  assert.equal(scan.latest.date, '2026-12-14');
  assert.equal(scan.latest.generated, true);
  assert.equal(scan.latest.alternates, 1);
  assert.equal(scan.latest.metrics.created, 53);
  assert.equal(scan.latest.metrics.published, 251);
  assert.equal(scan.latest.metrics.failed, 5);
  assert.equal(scan.latest.metrics.overallLabel, '预警');

  const dates = scan.items.map((item) => item.date);
  assert.deepEqual(dates.slice(0, 3), ['2026-12-14', '2026-12-13', '2026-12-12']);
  assert.equal(scan.items[1].generated, false);
  assert.equal(scan.items[2].generated, true);
  assert.equal(scan.missingRecent, 12); // 最近 14 天中只生成了 12-14 / 12-12

  const entry = findDashboardByDate(FIXTURE_ROOT, '20261214');
  assert.ok(entry);
  assert.equal(entry.ymd, '20261214');
  assert.equal(findDashboardByDate(FIXTURE_ROOT, '20261211'), null);
});

test('selfcheck: fixture 根目录必需数据源通过', async () => {
  const report = await runSelfCheck({
    root: FIXTURE_ROOT,
    probeAuth: false
  });
  assert.equal(report.ok, true);
  const progress = report.sources.find((s) => s.id === 'progress');
  assert.equal(progress.jsonOk, true);
  assert.equal(progress.count, 5);
  assert.equal(report.logs.count, 2);
  assert.equal(report.authManager, null);
});
