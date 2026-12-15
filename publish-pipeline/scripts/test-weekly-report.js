'use strict';
// test-weekly-report.js —— 经营周报＋容量观测的自测（1026 第三轮收尾）。
// 重点不是"跑通了"，而是每条判据都能红：单篇成本算错、把客户机篇数混进公司机分母、
// 跳过日当缺口、拿不到样本还硬给扩客结论、花费把表头当单价数——都得被抓住。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const wr = require('./weekly_report');

let passed = 0, total = 0;
function check(name, fn) {
  total++;
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-report-'));

function day(date, over) {
  const o = over || {};
  const cust = (ent, runBy, status, s) => ({
    enterprise: ent, socialRunBy: runBy, machine: s.machine || null, status,
    blocking: status === 'blocked' ? 1 : 0, partials: status === 'partial' ? 1 : 0, warnings: 0,
    summary: {
      social: Object.assign({ done: 0, planned: 0, draft: 0, failed: 0, missing: 0 }, s.social),
      geo: Object.assign({ backfilled: 0, planned: 0 }, s.geo),
      website: Object.assign({ published: 0, planned: 0 }, s.website),
      media: Object.assign({ accepted: 0, planned: 0, uncertain: 0, rejected: 0 }, s.media),
      docs: Object.assign({ result: [], links: [], linksInline: null, mediaMap: [] }, s.docs),
      client: Object.assign({ heartbeats: [], batches: [] }, s.client)
    },
    anomalies: s.anomalies || []
  });
  const customers = o.customers || [];
  return {
    date, schema: 1, sourceErrors: o.sourceErrors || [],
    totals: {
      customers: customers.length,
      complete: customers.filter((c) => c.status === 'complete').length,
      partial: customers.filter((c) => c.status === 'partial').length,
      blocked: customers.filter((c) => c.status === 'blocked').length,
      skipped: customers.filter((c) => c.status === 'skipped').length
    },
    customers
  };
}
const C = (ent, runBy, status, s) => Object.assign({ enterprise: ent, socialRunBy: runBy, machine: null, status, blocking: 0, partials: 0, warnings: 0, summary: { social: { done: 0, planned: 0, draft: 0 }, geo: { backfilled: 0, planned: 0 }, website: { published: 0, planned: 0 }, media: { accepted: 0, planned: 0, uncertain: 0, rejected: 0 }, docs: { result: [], links: [], linksInline: null, mediaMap: [] }, client: { heartbeats: [], batches: [] } }, anomalies: [] },
  { summary: Object.assign({ social: { done: 0, planned: 0, draft: 0 }, geo: { backfilled: 0, planned: 0 }, website: { published: 0, planned: 0 }, media: { accepted: 0, planned: 0, uncertain: 0, rejected: 0 }, docs: { result: [], links: [], linksInline: null, mediaMap: [] }, client: { heartbeats: [], batches: [] } }, (s && s.summary) || {}), anomalies: (s && s.anomalies) || [], machine: (s && s.machine) || null });

function ev(dateStr, hour, phase, platform, status, ms) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setHours(hour, 0, 0, 0);
  return { ts: d.getTime(), phase, platform, status, ms, ent: '甲企业', itemId: 'i' + platform };
}

check('percentile 用最近秩：ceil(p·n)，空集给 null 不给 0', () => {
  const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  assert.strictEqual(wr.percentile(ten, 0.5), 5);
  assert.strictEqual(wr.percentile(ten, 0.9), 9);
  assert.strictEqual(wr.percentile([7], 0.9), 7);
  assert.strictEqual(wr.percentile([], 0.5), null);
  assert.strictEqual(wr.percentile([null, 3, undefined, 1], 0.5), 1);
});

check('stat 的 mean/max 与 NaN 免疫', () => {
  const s = wr.stat([10, 20, 30]);
  assert.deepStrictEqual([s.n, s.total, s.mean, s.max], [3, 60, 20, 30]);
  assert.strictEqual(wr.stat([]).mean, null);
});

check('windowSpan 只算当天首末事件，且 busy 只加 item-end.ms', () => {
  const b = { start: new Date('2026-10-20T00:00:00').getTime(), end: new Date('2026-10-21T00:00:00').getTime() };
  const events = [ev('2026-10-20', 6, 'item-begin', 'sohu', null), ev('2026-10-20', 9, 'item-end', 'sohu', 'done', 5 * 60000),
    ev('2026-10-19', 23, 'item-end', 'sohu', 'done', 1000)];
  const w = wr.windowSpan(b, events);
  assert.strictEqual(w.wallMin, 180);
  assert.strictEqual(w.busyMin, 5);
  assert.deepStrictEqual(wr.windowSpan(b, []), { wallMin: 0, busyMin: 0, from: null, to: null });
});

check('事件分桶按本机日期（UTC 午夜前后不串日）', () => {
  const d = new Date('2026-10-26T00:30:00');
  const e1 = { ts: d.getTime(), phase: 'item-end' };
  const late = new Date('2026-10-26T23:30:00');
  const e2 = { ts: late.getTime(), phase: 'item-end' };
  const by = wr.bucketEventsByDay([e1, e2]);
  assert.deepStrictEqual(Object.keys(by), ['2026-10-26']);
  assert.strictEqual(by['2026-10-26'].length, 2);
});

check('平台统计：done/failed 分桶与 p50/p90/max', () => {
  const b = { start: new Date('2026-10-20T00:00:00').getTime(), end: new Date('2026-10-21T00:00:00').getTime() };
  const events = [ev('2026-10-20', 6, 'item-end', 'sohu', 'done', 60000), ev('2026-10-20', 7, 'item-end', 'sohu', 'done', 120000),
    ev('2026-10-20', 8, 'item-end', 'sohu', 'blocked', 30000), ev('2026-10-20', 9, 'item-end', 'zhihu', 'done', 45000)];
  const rows = wr.platformStats(events, b);
  const sohu = rows.find((r) => r.platform === 'sohu');
  assert.strictEqual(sohu.done, 2);
  assert.strictEqual(sohu.failed, 1);
  assert.strictEqual(sohu.p50Min, 1);
  assert.strictEqual(sohu.maxMin, 2);
});

check('花费只数表格行里的单价，表头与合计行不算钱', () => {
  const f = path.join(TMP, '甲企业-媒体发布映射-20261020.md');
  fs.writeFileSync(f, [
    '# 映射', '', '| 篇序 | backendId | 标题 | 媒体 | 单价 | 状态 | taskId |', '|---|---|---|---|---|---|---|',
    '| 1 | 10 | A | 列举网 | ￥2.00 | 已发布 | 101 |',
    '| 2 | 11 | B | 商业新知 | ￥3.00 | 已受理 | 102 |',
    '| 3 | 12 | C | 光明社会 |  | 结果未知 | 103 |',
    '', '合计 3 单；已发布 1 / 已受理 1 / 结果未知 1；本周共花 ￥99 预算'
  ].join('\n'), 'utf8');
  const sp = wr.spendFromMappingDoc(f);
  assert.deepStrictEqual([sp.priced, sp.unpriced, sp.total], [2, 1, 5], JSON.stringify(sp));
  assert.strictEqual(sp.priced + sp.unpriced, 3, '三行订单都要被数到，只是单价行才计钱');
  assert.strictEqual(wr.spendFromMappingDoc(path.join(TMP, 'nope.md')), null);
});

check('三天聚合：完成/跳过/阻塞分开计，容量按公司机侧算', () => {
  const days = {
    '2026-10-20': day('2026-10-20', { customers: [
      C('甲企业', 'company', 'complete', { summary: { social: { done: 10, planned: 10 }, website: { published: 10, planned: 10 } } }),
      C('乙企业', 'client', 'blocked', { machine: 'm1', summary: { social: { done: 6, planned: 38 } }, anomalies: [{ severity: 'block', code: 'CLIENT_BATCH_SHORT', message: '客户机只完成 6/38' }] })] }),
    '2026-10-21': day('2026-10-21', { customers: [
      C('甲企业', 'company', 'skipped', { anomalies: [{ severity: 'skipped', code: 'DAY_SKIPPED', message: '周末停班' }] }),
      C('乙企业', 'client', 'skipped', { anomalies: [{ severity: 'skipped', code: 'DAY_SKIPPED', message: '周末停班' }] })] }),
    '2026-10-22': day('2026-10-22', { customers: [
      C('甲企业', 'company', 'complete', { summary: { social: { done: 10, planned: 10 }, website: { published: 10, planned: 10 }, media: { accepted: 5, planned: 5 } } }),
      C('乙企业', 'client', 'complete', { machine: 'm1', summary: { social: { done: 38, planned: 38 } } })] })
  };
  const eventsByDay = {
    '2026-10-20': [ev('2026-10-20', 6, 'item-begin', 'sohu', null), ev('2026-10-20', 8, 'item-end', 'sohu', 'done', 600000)],
    '2026-10-22': [ev('2026-10-22', 6, 'item-begin', 'sohu', null), ev('2026-10-22', 9, 'item-end', 'sohu', 'done', 600000)]
  };
  days['2026-10-19'] = day('2026-10-19', { customers: [
    C('甲企业', 'company', 'complete', { summary: { social: { done: 10, planned: 10 }, website: { published: 10, planned: 10 } } }),
    C('乙企业', 'client', 'complete', { machine: 'm1', summary: { social: { done: 38, planned: 38 } } })] });
  eventsByDay['2026-10-19'] = [ev('2026-10-19', 6, 'item-begin', 'sohu', null), ev('2026-10-19', 9, 'item-end', 'sohu', 'done', 600000)];
  const r = wr.aggregate({
    days: 4, end: '2026-10-22', windowHours: 14, eventsByDay,
    collectDay: (d) => days[d]
  });
  assert.strictEqual(r.dates.length, 4);
  assert.strictEqual(r.totals.blockedDays, 1);
  assert.strictEqual(r.totals.skippedDays, 2, '跳过日两天各一家＝2，不能算进待补');
  assert.strictEqual(r.totals.complete, 1, '甲企业 10-21 是跳过日，分母要扣掉；10-20 乙企业阻塞 ⇒ 只有 10-22 那天两家都完成');
  assert.strictEqual(r.anomalies.filter((a) => a.code === 'DAY_SKIPPED').length, 0, '跳过日不是异常');
  assert.strictEqual(r.anomalies.filter((a) => a.code === 'CLIENT_BATCH_SHORT').length, 1);
  // 公司机侧窗口 120/180/180 分钟 ⇒ 日均 160；篇数 20/20/20 ⇒ 日均 20 ⇒ 单篇 8 分钟；一家公司机客户 ⇒ 每家 160 分钟
  assert.ok(r.capacity.ok, '样本够就要给估算：' + JSON.stringify(r.capacity));
  assert.strictEqual(r.capacity.usedMin, 160);
  assert.strictEqual(r.capacity.minutesPerUnit, 8);
  assert.strictEqual(r.capacity.perCustomerNeedMin, 160);
  assert.strictEqual(r.capacity.extraCustomers, Math.floor((840 - 160) / 160));
});

check('客户机篇数不得混进公司机分母（否则扩客结论虚高）', () => {
  const mk = (clientUnits) => {
    const dates = ['2026-10-20', '2026-10-21', '2026-10-22'];
    const eventsByDay = {};
    for (const d of dates) eventsByDay[d] = [ev(d, 6, 'item-begin', 'sohu', null), ev(d, 8, 'item-end', 'sohu', 'done', 60000)];
    return wr.aggregate({
      days: 3, end: '2026-10-22', windowHours: 14, eventsByDay,
      collectDay: (d) => day(d, { customers: [
        C('甲企业', 'company', 'complete', { summary: { social: { done: 10, planned: 10 } } }),
        C('乙企业', 'client', 'complete', { machine: 'm1', summary: { social: { done: clientUnits, planned: clientUnits } } })] })
    });
  };
  const few = mk(10), many = mk(400);
  assert.ok(few.capacity.ok && many.capacity.ok, JSON.stringify([few.capacity, many.capacity]));
  assert.strictEqual(few.capacity.minutesPerUnit, many.capacity.minutesPerUnit, '单篇成本只该看公司机侧篇数，客户机 400 篇也不许摊薄');
  assert.strictEqual(few.capacity.minutesPerUnit, 12);
});

check('样本不足或窗口占满 ⇒ 不给估算 / 给 0 家', () => {
  const oneDay = wr.aggregate({
    days: 2, end: '2026-10-22', windowHours: 14, eventsByDay: {},
    collectDay: (d) => day(d, { customers: [C('甲企业', 'company', 'complete', { summary: { social: { done: 5, planned: 5 } } })] })
  });
  assert.strictEqual(oneDay.capacity.ok, false);
  assert(/少于/.test(oneDay.capacity.reason), oneDay.capacity.reason);
  const full = wr.aggregate({
    days: 3, end: '2026-10-22', windowHours: 2,
    eventsByDay: {
      '2026-10-20': [ev('2026-10-20', 0, 'item-begin', 'sohu', null), ev('2026-10-20', 2, 'item-end', 'sohu', 'done', 60000)],
      '2026-10-21': [ev('2026-10-21', 0, 'item-begin', 'sohu', null), ev('2026-10-21', 2, 'item-end', 'sohu', 'done', 60000)],
      '2026-10-22': [ev('2026-10-22', 0, 'item-begin', 'sohu', null), ev('2026-10-22', 2, 'item-end', 'sohu', 'done', 60000)]
    },
    collectDay: (d) => day(d, { customers: [C('甲企业', 'company', 'complete', { summary: { social: { done: 5, planned: 5 } } })] })
  });
  assert.strictEqual(full.capacity.extraCustomers, 0, '窗口已占满时不能说"还能加"');
  assert(/占满/.test(full.capacity.note), full.capacity.note);
});

check('底账读不到的那天进数据缺口，不静默少一天', () => {
  const r = wr.aggregate({
    days: 2, end: '2026-10-22', eventsByDay: {},
    collectDay: (d) => { if (d === '2026-10-21') throw new Error('progress.json 不可读'); return day(d, { customers: [] }); }
  });
  assert.strictEqual(r.dates.length, 1);
  assert.strictEqual(r.dataGaps.length, 1, JSON.stringify(r.dataGaps));
  assert(/progress\.json 不可读/.test(r.dataGaps[0]));
});

check('渲染：文本与 Markdown 都有结论行，且不出现 undefined', () => {
  const r = wr.aggregate({
    days: 1, end: '2026-10-22', windowHours: 14, eventsByDay: {},
    collectDay: () => day('2026-10-22', { customers: [C('甲企业', 'company', 'complete', { summary: { social: { done: 5, planned: 5 }, media: { accepted: 5, planned: 5 } } })] })
  });
  const t = wr.renderText(r), m = wr.renderMarkdown(r);
  assert(t.includes('经营周报') && m.includes('## 二、容量观测'));
  assert(!t.includes('undefined') && !m.includes('undefined'), '渲染里漏了 undefined：' + (t.match(/.{0,40}undefined.{0,40}/) || m.match(/.{0,40}undefined.{0,40}/)));
  assert(m.includes('不给估算') || m.includes('还能再加'), '容量结论必须二选一');
});

check('参数护栏：days 越界、未知参数、--md 不给值', () => {
  assert.throws(() => wr.parseArgs(['--days', '0']), /--days/);
  assert.throws(() => wr.parseArgs(['--days', '99']), /--days/);
  assert.throws(() => wr.parseArgs(['--nope']), /未知参数/);
  assert.strictEqual(wr.parseArgs(['--md']).noMd, true);
  assert.strictEqual(wr.parseArgs(['--days', '14']).days, 14);
});

check('main：日期非法退 3（数据源问题），--help 退 0', () => {
  assert.strictEqual(wr.main(['--end', '2026-13-45']), 3);
  assert.strictEqual(wr.main(['--help']), 0);
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log(`\n${passed}/${total} 项通过`);
if (passed !== total) process.exit(1);
