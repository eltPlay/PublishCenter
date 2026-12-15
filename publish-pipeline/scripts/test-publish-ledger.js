'use strict';
// publish-ledger 的回归夹具：六家归一化字段 + JSONL 落盘。
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-publish-ledger.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { normalizeCustomer, sourceKindOf, toEvents, mergeTaskEvents, readTaskEvents, writeLedger, writeLedgerEvents, ledgerFile } = require(path.join(__dirname, '..', 'lib', 'publish-ledger'));
const { parseArgs } = require(path.join(__dirname, 'publish_ledger'));

const customers = [
  {
    enterprise: '示例企业E', socialRunBy: 'company', statusLabel: '已交付',
    planned: 15, done: 21, inPlan: 15, extra: 6, gap: 0, failed: 0,
    platforms: [{ name: 'shunqi' }], sourceFiles: ['publish-pipeline/input/example_e-20261211-sq.json'],
  },
  {
    enterprise: '示例企业A', socialRunBy: 'mixed', statusLabel: '已交付',
    planned: 17, done: 17, inPlan: 17, extra: 0, gap: 0, failed: 0,
    platforms: [{ name: 'toutiao' }, { name: 'weixin' }], sourceFiles: ['publish-pipeline/input/example_a-main-20261211.json'],
    merge: { kind: 'sum', localDone: 17, remoteDone: 210, total: 227 },
  },
  {
    enterprise: '示例企业C', socialRunBy: 'company', statusLabel: '已交付',
    planned: 15, done: 15, inPlan: 15, extra: 0, gap: 0, failed: 0,
    platforms: [{ name: 'shunqi' }], sourceFiles: ['publish-pipeline/input/example_c-20261211-sq.json'],
  },
  {
    enterprise: '示例企业F', socialRunBy: 'company', statusLabel: '已交付',
    planned: 4, done: 4, inPlan: 4, extra: 0, gap: 0, failed: 0,
    platforms: [], sourceFiles: ['产物库/文档/示例企业F/2026-12/示例企业F-官网文章-20261211批次.md'],
    lanes: [
      { key: 'website', label: '官网（篇）', channel: 'site', planned: 4, compactDone: 4, doneText: '4/4 已上线', source: '官网批次件' },
      { key: 'media', label: 'GEO 媒体（单）', channel: 'media', planned: 5, compactDone: 5, counts: { published: 1 }, doneText: '1 已发布 · 4 发布中', source: '媒体映射' },
      { key: 'social', label: '平台自媒体（条）', channel: 'social', planned: null, compactDone: null, doneText: '无批次计划', source: '—' },
    ],
  },
  {
    enterprise: '示例企业B', socialRunBy: 'company', statusLabel: '已交付',
    planned: null, done: null, inPlan: null, extra: null, gap: null, failed: 0,
    platforms: [], sourceFiles: ['产物库/文档/示例企业B/2026-12/示例企业B-媒体发布映射-20261211.md'],
    lanes: [
      { key: 'media', label: 'GEO 媒体（条）', channel: 'media', planned: 40, compactDone: 40, counts: { published: 5 }, doneText: '建单 40/40', source: '独立台账' },
      { key: 'social', label: '平台自媒体（条）', channel: 'social', planned: null, compactDone: null, doneText: '无批次计划', source: '—' },
    ],
  },
  {
    enterprise: '示例企业D', socialRunBy: 'mixed', statusLabel: '已交付',
    planned: 38, done: 38, inPlan: 38, extra: 0, gap: 0, failed: 0,
    platforms: [{ name: 'toutiao' }], sourceFiles: ['publish-pipeline/input/example_d-20261211.json'],
  },
];

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' → ' + (e.message || e)); }
}

ok('六家 executor/channel 归一化', () => {
  const m = Object.fromEntries(customers.map((c) => [c.enterprise, normalizeCustomer(c)]));
  assert.strictEqual(m['示例企业E'].executor, 'openchamber-0500');
  assert.deepStrictEqual(m['示例企业E'].channels, ['social']);
  assert.strictEqual(m['示例企业A'].executor, 'openchamber-0500+client');
  assert.strictEqual(m['示例企业C'].executor, 'openchamber-0500');
  assert.deepStrictEqual(m['示例企业F'].channels, ['site', 'media']);
  assert.strictEqual(m['示例企业B'].executor, 'openchamber-0300');
  assert.deepStrictEqual(m['示例企业B'].channels, ['media']);
  assert.strictEqual(m['示例企业D'].executor, 'openchamber-0500+client');
});

ok('来源徽标三分支：openchamber / mixed / pipeline', () => {
  assert.strictEqual(sourceKindOf('示例企业F'), 'openchamber');
  assert.strictEqual(sourceKindOf('示例企业B'), 'openchamber');
  assert.strictEqual(sourceKindOf('示例企业A'), 'mixed');
  assert.strictEqual(sourceKindOf('示例企业D'), 'mixed');
  assert.strictEqual(sourceKindOf('示例企业E'), 'pipeline');
  assert.strictEqual(sourceKindOf('示例企业C'), 'pipeline');
});

ok('CLI 日期兼容 YYYYMMDD', () => {
  assert.strictEqual(parseArgs(['--date', '20261211']).date, '2026-12-11');
  assert.strictEqual(parseArgs(['--date', '2026-12-11']).date, '2026-12-11');
  assert.throws(() => parseArgs(['--date', '2026-13-99x']), /日期格式/);
});

ok('事件数 7（示例企业F 2 条，其余 5 家各 1 条）', () => {
  const events = customers.flatMap((c) => toEvents(c, '2026-12-11', '2026-12-11T12:00:00+08:00'));
  assert.strictEqual(events.length, 7);
  assert.deepStrictEqual(events.filter((e) => e.enterprise === '示例企业F').map((e) => e.channel).sort(), ['media', 'site']);
});

ok('官网/媒体/社交的 planned-done 取对', () => {
  const events = customers.flatMap((c) => toEvents(c, '2026-12-11', '2026-12-11T12:00:00+08:00'));
  const oyySite = events.find((e) => e.enterprise === '示例企业F' && e.channel === 'site');
  const oyyMedia = events.find((e) => e.enterprise === '示例企业F' && e.channel === 'media');
  const chunziMedia = events.find((e) => e.enterprise === '示例企业B');
  const yunyiSocial = events.find((e) => e.enterprise === '示例企业A');
  assert.strictEqual(oyySite.planned, 4);
  assert.strictEqual(oyySite.done, 4);
  assert.strictEqual(oyyMedia.planned, 5);
  assert.strictEqual(oyyMedia.done, 5);
  assert.strictEqual(oyyMedia.published, 1);
  assert.strictEqual(oyySite.published, 4);
  assert.strictEqual(chunziMedia.planned, 40);
  assert.strictEqual(chunziMedia.done, 40);
  assert.strictEqual(chunziMedia.published, 5);
  // 示例企业A：公司机 17 + 客户机 210 是两段不相交的工作，账本必须与看板一致取 227。
  assert.strictEqual(yunyiSocial.planned, 17);
  assert.strictEqual(yunyiSocial.done, 227);
  assert.strictEqual(yunyiSocial.extra, 210);
});

ok('任务事件并账：dry-run 跳过、published 取 max、证据并集、新通道新增', () => {
  const base = customers.flatMap((c) => toEvents(c, '2026-12-11', '2026-12-11T12:00:00+08:00'));
  const taskEvents = [
    {
      schema: 1, date: '2026-12-11', enterprise: '示例企业F', channel: 'site',
      kind: 'site.ouyasi', status: 'done', dryRun: false, planned: 4, done: 4, published: 4, failed: 0,
      urls: ['https://www.示例企业F.net/purchase-knowledge/1.html'],
      evidence: ['publish-pipeline/out/tasks/2026-12-11/site-ouyasi-示例企业F.json'],
      generatedAt: '2026-12-11T10:00:00+08:00',
    },
    {
      schema: 1, date: '2026-12-11', enterprise: '示例企业F', channel: 'media',
      kind: 'media.order', status: 'done', dryRun: false, planned: 5, done: 5, published: 0, failed: 0,
      urls: [], evidence: ['publish-pipeline/out/tasks/2026-12-11/media-order-示例企业F.json'],
      generatedAt: '2026-12-11T09:00:00+08:00',
    },
    {
      schema: 1, date: '2026-12-11', enterprise: '示例企业F', channel: 'site',
      kind: 'site.ouyasi', status: 'dry-run', dryRun: true, planned: 4, done: 0, published: 0, failed: 0,
      urls: [], evidence: [], generatedAt: '2026-12-11T08:00:00+08:00',
    },
    {
      schema: 1, date: '2026-12-11', enterprise: '示例企业B', channel: 'site',
      kind: 'site.ouyasi', status: 'partial', dryRun: false, planned: 1, done: 1, published: 1, failed: 0,
      urls: [], evidence: ['publish-pipeline/out/tasks/2026-12-11/site-ouyasi-示例企业B.json'],
      generatedAt: '2026-12-11T11:00:00+08:00',
    },
  ];
  const { events, stats } = mergeTaskEvents(base, taskEvents);
  assert.strictEqual(stats.input, 4);
  assert.strictEqual(stats.skippedDryRun, 1);
  assert.strictEqual(stats.merged, 2);
  assert.strictEqual(stats.added, 1);
  const site = events.find((e) => e.enterprise === '示例企业F' && e.channel === 'site');
  const media = events.find((e) => e.enterprise === '示例企业F' && e.channel === 'media');
  const newRow = events.find((e) => e.enterprise === '示例企业B' && e.channel === 'site');
  assert.strictEqual(site.done, 4);
  assert.strictEqual(site.published, 4);
  assert.strictEqual(site.extra, 0, 'site/media 行不套 social 的 extra 公式');
  assert.strictEqual(site.task.kind, 'site.ouyasi');
  assert.ok(site.task.result.includes('site-ouyasi-'));
  assert.ok(site.evidence.includes('publish-pipeline/out/tasks/2026-12-11/site-ouyasi-示例企业F.json'));
  assert.strictEqual(media.done, 5);
  assert.strictEqual(media.published, 1, '任务 published=0，不能把看板的已发 1 冲掉');
  assert.strictEqual(media.task.published, 0);
  assert.strictEqual(newRow.executor, 'task');
  assert.strictEqual(newRow.status, '待补');
  assert.strictEqual(newRow.task.status, 'partial');
});

ok('任务事件：坏行跳过、dry-run 事件保留给 merge 判', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-events-'));
  try {
    const file = path.join(dir, 'events.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ schema: 1, enterprise: 'X', channel: 'site', status: 'done', done: 1 }),
      '{bad json',
      JSON.stringify({ schema: 1, enterprise: 'X', channel: 'site', status: 'dry-run', dryRun: true, done: 0 }),
    ].join('\n'), 'utf8');
    const r = readTaskEvents(dir, '2026-12-11', file);
    assert.strictEqual(r.events.length, 2);
    assert.strictEqual(r.errors.length, 1);
    assert.match(r.errors[0].error, /JSON/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

ok('CLI 并账：--tasks 夹具写盘后 task 元数据在，extra 回填', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-cli-'));
  try {
    const dash = path.join(root, 'dash.json');
    fs.writeFileSync(dash, JSON.stringify({ date: '2026-12-11', customers: [customers[0]] }, null, 1), 'utf8');
    const taskFile = path.join(root, 'events.jsonl');
    fs.writeFileSync(taskFile, JSON.stringify({
      schema: 1, date: '2026-12-11', enterprise: '示例企业E', channel: 'social', kind: 'social.task',
      status: 'done', dryRun: false, planned: 15, done: 30, published: 30, failed: 0,
      urls: [], evidence: ['publish-pipeline/out/tasks/2026-12-11/social-task-示例企业E.json'],
      generatedAt: '2026-12-11T12:00:00+08:00',
    }) + '\n', 'utf8');
    const cli = path.join(__dirname, 'publish_ledger.js');
    const r = spawnSync(process.execPath, [cli, '--date', '2026-12-11', '--root', root, '--json-file', dash, '--tasks', taskFile, '--apply'], { encoding: 'utf8', timeout: 30000 });
    assert.strictEqual(r.status, 0, r.stderr);
    const file = ledgerFile(root, '2026-12-11');
    const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
    assert.strictEqual(row.done, 30);
    assert.strictEqual(row.published, 30);
    assert.strictEqual(row.extra, 15);
    assert.strictEqual(row.task.kind, 'social.task');
    assert.ok(row.task.result.includes('social-task-'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

ok('每条事件都有统一字段', () => {
  const events = customers.flatMap((c) => toEvents(c, '2026-12-11', '2026-12-11T12:00:00+08:00'));
  for (const e of events) {
    for (const k of ['schema', 'date', 'enterprise', 'executor', 'executorLabel', 'channel', 'channelLabel', 'target', 'status', 'planned', 'done', 'published', 'evidence', 'generatedAt']) {
      assert.ok(Object.prototype.hasOwnProperty.call(e, k), `${e.enterprise}/${e.channel} 缺字段 ${k}`);
    }
    assert.strictEqual(e.schema, 1);
    assert.strictEqual(e.date, '2026-12-11');
    assert.ok(e.target);
    assert.ok(Array.isArray(e.evidence));
  }
});

ok('JSONL 落盘可回读', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-ledger-'));
  try {
    const r = writeLedger(root, '2026-12-11', customers, '2026-12-11T12:00:00+08:00');
    assert.ok(fs.existsSync(r.file));
    assert.strictEqual(path.basename(r.file), 'publish-ledger-20261211.jsonl');
    const lines = fs.readFileSync(r.file, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.strictEqual(lines.length, 7);
    const first = JSON.parse(lines[0]);
    assert.ok(first.executor);
    assert.ok(first.channel);
    assert.ok(first.target);
    assert.deepStrictEqual(ledgerFile(root, '2026-12-11'), r.file);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

console.log(`\n${fail ? 'FAIL' : 'PASS'}  publish-ledger 夹具：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);