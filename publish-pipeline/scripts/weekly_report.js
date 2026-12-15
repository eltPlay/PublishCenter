'use strict';
// scripts/weekly_report.js —— 经营周报 + 容量观测（1026 第三轮收尾）。
//
// 为什么两个放一支脚本：它们要的是同一批数——「这周交付得怎么样」和「再加几家客户扛不扛得住」
// 都只能从**同一份**日底账里长出来。分两套统计必然各自漂（AGENTS.md「同一事实只允许一处正文」）。
//
// 数据源全部是派生读取，不写任何业务文件：
//   日底账  publish-pipeline/lib/delivery-ledger.js（逐日 collect，四段口径与异常码都从它取）
//   耗时    auth-state/publish-feed.jsonl 的 item-end.ms（公司机侧；保留 30 天，本脚本默认只看 7 天）
//   窗口    同一天首条 item-begin → 末条 item-end 的跨度（含篇间防风控休息，这才是真正占用的时间）
//   花费    产物库/文档/<企业>-媒体发布映射-<日期>.md 的「单价」列（订单记录本身不含单价，
//           media-plan.json 里的 ¥ 只出现在备注文字里 ⇒ 唯一可数的来源就是这份台账文档）
//   客户机  心跳里的 diskFreeGb / wsVer / 待传回执（由日底账带上来，不另开一条读通道）
//
// ⚠ 拿不到分母就不估算：样本天数不足、或窗口分母没给，就明说「不给结论」，
//   绝不把「没数据」印成「有余量」——那正是这条链路最容易骗人的一种绿。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\weekly_report.js                     # 近 7 天
//   ... weekly_report.js --days 14 --end 2026-10-26 --no-md
//   ... weekly_report.js --window-hours 14          # 每天可用发布窗口（默认读 config.json）
//   ... weekly_report.js --json
const fs = require('fs');
const path = require('path');

const ledger = require('../lib/delivery-ledger');
const feed = require('../lib/publish-feed');
const { WS_ROOT, loadConfig } = require('../lib/wsroot');

const DEFAULT_DAYS = 7;
const MIN_DAYS_FOR_ESTIMATE = 3;      // 少于三天不给扩客估算：一天的偶然值推不出趋势
const DEFAULT_WINDOW_HOURS = 14;      // 兜底值；优先读 config.json 的 behavior.publishWindowHours

function parseArgs(argv) {
  const o = { days: DEFAULT_DAYS, end: null, json: false, noMd: false, md: null, windowHours: null, check: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--days') o.days = Number(argv[++i]);
    else if (a === '--end') o.end = argv[++i];
    else if (a === '--json') o.json = true;
    else if (a === '--no-md') o.noMd = true;
    else if (a === '--check') o.check = true;
    else if (a === '--window-hours') o.windowHours = Number(argv[++i]);
    else if (a === '--md') { if (argv[i + 1] && !argv[i + 1].startsWith('--')) o.md = argv[++i]; else o.noMd = true; }
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('未知参数：' + a);
  }
  if (!Number.isFinite(o.days) || o.days < 1 || o.days > feed.KEEP_DAYS) throw new Error(`--days 要在 1..${feed.KEEP_DAYS}（发布事件流只留 ${feed.KEEP_DAYS} 天，超窗口的天数只能给出交付量、给不出耗时）`);
  return o;
}

function shiftDate(date, deltaDays) {
  const b = ledger.dayBounds(date);
  return ledger.dayBounds(new Date(b.start + deltaDays * 86400000).getFullYear() + '-'
    + String(new Date(b.start + deltaDays * 86400000).getMonth() + 1).padStart(2, '0') + '-'
    + String(new Date(b.start + deltaDays * 86400000).getDate()).padStart(2, '0'));
}

// 分位数用「最近秩」：ceil(p·n) 那个位置的值。样本小的时候它比插值更不容易骗人。
function percentile(values, p) {
  const arr = (values || []).filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!arr.length) return null;
  const idx = Math.min(arr.length, Math.max(1, Math.ceil(p * arr.length)));
  return arr[idx - 1];
}

function stat(values) {
  const arr = (values || []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const sum = arr.reduce((a, b) => a + b, 0);
  return {
    n: arr.length, total: sum, mean: arr.length ? sum / arr.length : null,
    p50: percentile(arr, 0.5), p90: percentile(arr, 0.9), max: arr.length ? Math.max(...arr) : null
  };
}

const MIN = 60000;

/** 事件流按**本机日期**分桶（toISOString 是 UTC，本机 07:00 会算到前一天头上）。 */
function bucketEventsByDay(events) {
  const by = {};
  for (const e of events || []) {
    const d = new Date(e.ts || 0);
    const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    (by[key] || (by[key] = [])).push(e);
  }
  return by;
}

function windowSpan(bounds, events) {
  let first = null, last = null, busy = 0;
  for (const e of events || []) {
    if (!(e.ts >= bounds.start && e.ts < bounds.end)) continue;
    if (e.phase === 'item-begin' && (first === null || e.ts < first)) first = e.ts;
    if ((e.phase === 'item-end' || e.phase === 'item-skip') && (last === null || e.ts > last)) last = e.ts;
    if (e.phase === 'item-end' && typeof e.ms === 'number') busy += e.ms;
  }
  if (first === null || last === null || last <= first) return { wallMin: 0, busyMin: 0, from: null, to: null };
  return { wallMin: Math.round((last - first) / MIN), busyMin: Math.round(busy / MIN), from: first, to: last };
}

function platformStats(events, bounds) {
  const by = new Map();
  for (const e of events || []) {
    if (e.phase !== 'item-end' && e.phase !== 'item-skip') continue;
    if (!(e.ts >= bounds.start && e.ts < bounds.end)) continue;
    const p = e.platform || '(未知平台)';
    if (!by.has(p)) by.set(p, { platform: p, ms: [], done: 0, failed: 0, other: 0 });
    const row = by.get(p);
    if (typeof e.ms === 'number') row.ms.push(e.ms);
    if (e.status === 'done' || e.status === 'dryrun-ok' || String(e.status).startsWith('skipped')) row.done++;
    else if (ledger.FAIL_STATUS.has(e.status)) row.failed++;
    else row.other++;
  }
  return [...by.values()].map((r) => ({
    platform: r.platform, n: r.ms.length, done: r.done, failed: r.failed, other: r.other,
    p50Min: r.ms.length ? +(percentile(r.ms, 0.5) / MIN).toFixed(1) : null,
    p90Min: r.ms.length ? +(percentile(r.ms, 0.9) / MIN).toFixed(1) : null,
    maxMin: r.ms.length ? +(Math.max(...r.ms) / MIN).toFixed(1) : null
  })).sort((a, b) => b.n - a.n);
}

// 媒体花费：只认映射台账表格行里的 ￥数字（订单记录本身没有单价）。
function spendFromMappingDoc(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  let total = 0, priced = 0, unpriced = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*\|/.test(line) || /^\s*\|[-\s|:]+\|\s*$/.test(line)) continue;
    if (/篇序|---/.test(line)) continue;
    if (!/taskId|已发布|已受理|待处理|发布中|已拒稿|未知/.test(line)) continue;
    const hit = /￥\s*([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (hit) { total += Number(hit[1]); priced++; } else { unpriced++; }
  }
  if (!priced && !unpriced) return null;
  return { file: path.basename(file), priced, unpriced, total: +total.toFixed(2) };
}

function aggregate(opts) {
  const o = opts || {};
  const days = o.days || DEFAULT_DAYS;
  const endDate = o.end || ledger.todayLocal();
  const collectDay = o.collectDay || ((date) => ledger.collect({ date }));
  const windowHours = o.windowHours || DEFAULT_WINDOW_HOURS;
  const firstBounds = shiftDate(endDate, -(days - 1));
  let eventsByDay = o.eventsByDay;
  let eventsError = null;
  if (!eventsByDay) {
    try { eventsByDay = bucketEventsByDay(feed.read({ since: firstBounds.start, limit: 20000 })); }
    catch (e) { eventsByDay = {}; eventsError = '事件流读不到（耗时与窗口只能空着）：' + e.message; }
  }
  const out = {
    schema: 1, endDate, days, generatedAt: new Date().toISOString(),
    windowHours, windowSource: o.windowSource || '参数/兜底值',
    dates: [], daysData: [], customers: new Map(), platforms: new Map(),
    machines: new Map(), anomalies: new Map(), spend: { total: 0, priced: 0, unpriced: 0, docs: 0, rows: 0, missingDocs: [] },
    dataGaps: []
  };
  if (eventsError) out.dataGaps.push(eventsError);

  for (let i = days - 1; i >= 0; i--) {
    const b = shiftDate(endDate, -i);
    let report;
    try { report = collectDay(b.date); }
    catch (e) { out.dataGaps.push(`${b.date} 底账读不到：${String(e.message).slice(0, 120)}`); continue; }
    out.dates.push(b.date);
    const feedEvents = eventsByDay[b.date] || [];
    const span = windowSpan(b, feedEvents);
    const perCustomer = {};
    for (const c of report.customers || []) {
      const s = c.summary;
      const rec = out.customers.get(c.enterprise) || {
        enterprise: c.enterprise, socialRunBy: c.socialRunBy, machine: c.machine,
        days: 0, complete: 0, partial: 0, blocked: 0, notStarted: 0, skipped: 0,
        planned: { social: 0, geo: 0, website: 0, media: 0 },
        done: { social: 0, geo: 0, website: 0, media: 0 },
        mediaBad: { uncertain: 0, rejected: 0 }, drafts: 0, worst: [], spend: 0, spendDocs: 0
      };
      rec.days++;
      rec[c.status] = (rec[c.status] || 0) + 1;
      rec.planned.social += s.social.planned || 0; rec.done.social += s.social.done || 0;
      rec.planned.geo += s.geo.planned || 0; rec.done.geo += s.geo.backfilled || 0;
      rec.planned.website += s.website.planned || 0; rec.done.website += s.website.published || 0;
      rec.planned.media += s.media.planned || 0; rec.done.media += s.media.accepted || 0;
      rec.mediaBad.uncertain += s.media.uncertain || 0; rec.mediaBad.rejected += s.media.rejected || 0;
      rec.drafts += s.social.draft || 0;
      // info 是留痕级（如客户机规则差异属正常），不参与周报的「最差异常」统计。
      for (const a of (c.anomalies || []).filter((x) => x.severity !== 'warn' && x.severity !== 'skipped' && x.severity !== 'info')) {
        rec.worst.push({ date: b.date, code: a.code, message: a.message });
        const key = `${c.enterprise}|${a.code}`;
        const an = out.anomalies.get(key) || { enterprise: c.enterprise, code: a.code, severity: a.severity, n: 0, last: null, sample: a.message };
        an.n++; an.last = b.date; out.anomalies.set(key, an);
      }
      for (const doc of (s.docs.mediaMap || [])) {
        const sp = spendFromMappingDoc(path.join(o.root || WS_ROOT, doc));
        if (sp) { rec.spend += sp.total; rec.spendDocs++; out.spend.total += sp.total; out.spend.priced += sp.priced; out.spend.unpriced += sp.unpriced; out.spend.docs++; out.spend.rows += sp.priced + sp.unpriced; }
      }
      out.customers.set(c.enterprise, rec);
      perCustomer[c.enterprise] = { status: c.status, social: [s.social.done, s.social.planned], website: [s.website.published || 0, s.website.planned || 0], blocking: c.blocking, partials: c.partials };
    }
    for (const p of platformStats(feedEvents, b)) {
      const rec = out.platforms.get(p.platform) || { platform: p.platform, ms: [], done: 0, failed: 0, days: 0 };
      rec.days++; rec.done += p.done; rec.failed += p.failed;
      if (p.p50Min != null) rec.ms.push({ p50: p.p50Min, p90: p.p90Min, max: p.maxMin });
      out.platforms.set(p.platform, rec);
    }
    for (const c of report.customers || []) {
      for (const h of ((c.summary.client && c.summary.client.heartbeats) || [])) {
        const rec = out.machines.get(h.machine) || { machine: h.machine, ages: [], disk: [], wsVers: new Set(), pending: 0 };
        rec.ages.push(h.ageMin); rec.pending += h.pendingDelivery || 0;
        if (h.wsVer) rec.wsVers.add(h.wsVer);
        if (typeof h.diskFreeGb === 'number') rec.disk.push(h.diskFreeGb);
        out.machines.set(h.machine, rec);
      }
    }
    out.daysData.push({
      date: b.date, totals: report.totals, window: span,
      sourceErrors: (report.sourceErrors || []).length, perCustomer
    });
    if ((report.sourceErrors || []).length) out.dataGaps.push(`${b.date} 有 ${report.sourceErrors.length} 条数据源问题（详见当日索引）`);
  }

  const platforms = [...out.platforms.values()].map((r) => ({
    platform: r.platform, days: r.days, done: r.done, failed: r.failed,
    p50Min: percentile(r.ms.map((x) => x.p50), 0.5), p90Min: percentile(r.ms.map((x) => x.p90), 0.5),
    maxMin: r.ms.length ? Math.max(...r.ms.map((x) => x.max)) : null
  })).sort((a, b) => b.done - a.done);

  // 单篇成本＝窗口 ÷ 篇数，**分子分母必须来自同一批工作日**：跳过日窗口是 0，
  // 若窗口按非零日取均值、篇数按全部日均值，算出来的单篇成本会被摊薄（1026 自测抓到过一次）。
  const working = out.daysData.filter((d) => d.window.wallMin > 0);
  const wall = working.map((d) => d.window.wallMin);
  const busy = working.map((d) => d.window.busyMin);
  const companyDays = working.length;
  const avgWindow = stat(wall).mean;
  // 窗口分母是**公司机**的一天，分子也只能数公司机侧的篇数：把客户机（示例企业D 30 篇/天）并进来
  // 会把单篇成本摊薄，扩客结论就虚高——那正是这条链最贵的一种错。
  const companyEnts = new Set([...out.customers.values()].filter((c) => c.socialRunBy === 'company').map((c) => c.enterprise));
  const companyUnitsPerDay = working.map((d) => Object.entries(d.perCustomer)
    .filter(([ent]) => companyEnts.has(ent)).reduce((a, [, y]) => a + (y.social[0] || 0) + (y.website[0] || 0), 0));
  const avgUnits = stat(companyUnitsPerDay).mean || 0;
  const companyDayCount = companyEnts.size || 1;
  const minutesPerUnit = avgUnits > 0 && avgWindow ? avgWindow / avgUnits : null;
  const capacity = (() => {
    if (companyDays < MIN_DAYS_FOR_ESTIMATE) return { ok: false, reason: `公司机侧只有 ${companyDays} 天有可用窗口数据（少于 ${MIN_DAYS_FOR_ESTIMATE} 天），不给扩客估算` };
    if (!minutesPerUnit) return { ok: false, reason: '窗口内没有可计数的篇目，算不出单篇成本，不给估算' };
    const windowMinutes = windowHours * 60;
    const used = avgWindow;
    const headroom = windowMinutes - used;
    if (headroom <= 0) return { ok: true, usedMin: Math.round(used), windowMinutes, minutesPerUnit: +minutesPerUnit.toFixed(1), extraCustomers: 0, note: '当前日均窗口已占满，再加客户就要么加机器要么把发布窗口拉长' };
    const perCustomerNeed = Math.max(1, Math.round(minutesPerUnit * (avgUnits / companyDayCount)));
    return {
      ok: true, usedMin: Math.round(used), windowMinutes, minutesPerUnit: +minutesPerUnit.toFixed(1),
      perCustomerNeedMin: perCustomerNeed, extraCustomers: Math.floor(headroom / perCustomerNeed),
      note: '口径＝公司机侧「窗口跨度 ÷ 公司机篇数（社交＋官网）」估单篇成本，再按现公司机客户平均篇数估每家增量；不含创作、人工群发与客户机侧的班'
    };
  })();

  const customers = [...out.customers.values()].map((c) => ({
    ...c, worst: c.worst.slice(0, 12), spend: +c.spend.toFixed(2), machine: c.machine || null
  }));
  const machines = [...out.machines.values()].map((m) => ({
    machine: m.machine, lastAgeMin: m.ages.length ? m.ages[m.ages.length - 1] : null,
    maxAgeMin: m.ages.length ? Math.max(...m.ages) : null,
    diskFreeGbMin: m.disk.length ? Math.min(...m.disk) : null,
    wsVers: [...m.wsVers], pendingDelivery: m.pending
  }));
  const totals = {
    daysRequested: days, daysCollected: out.daysData.length,
    complete: customers.filter((c) => (c.days - (c.skipped || 0)) > 0 && c.complete === c.days - (c.skipped || 0)).length,
    skippedDays: customers.reduce((a, c) => a + (c.skipped || 0), 0),
    blockedDays: out.daysData.reduce((a, d) => a + Object.values(d.perCustomer).filter((x) => x.status === 'blocked').length, 0),
    partialDays: out.daysData.reduce((a, d) => a + Object.values(d.perCustomer).filter((x) => x.status === 'partial').length, 0),
    mediaAccepted: customers.reduce((a, c) => a + c.done.media, 0),
    spend: +out.spend.total.toFixed(2), spendDocs: out.spend.docs, spendUnpriced: out.spend.unpriced
  };
  return {
    schema: 1, endDate, days, generatedAt: out.generatedAt, windowHours, windowSource: out.windowSource,
    dates: out.dates, customers, platforms, machines, capacity, totals,
    window: { wall: stat(wall), busy: stat(busy), companyDays },
    anomalies: [...out.anomalies.values()].sort((a, b) => (a.severity === b.severity ? b.n - a.n : a.severity === 'block' ? -1 : 1)),
    dataGaps: out.dataGaps,
    daily: out.daysData.map((d) => ({ date: d.date, totals: d.totals, window: d.window, sourceErrors: d.sourceErrors }))
  };
}

function fmt(v, suffix) { return v == null ? '—' : `${v}${suffix || ''}`; }

function renderText(r) {
  const L = [];
  L.push(`经营周报 · ${r.dates[0] || r.endDate} → ${r.endDate}（采集 ${r.dates.length}/${r.days} 天，窗口分母 ${r.windowHours}h＝${r.windowSource}）`);
  L.push(`客户 ${r.customers.length} · 全周每天完成 ${r.totals.complete} · 阻塞日 ${r.totals.blockedDays} · 待补日 ${r.totals.partialDays} · 跳过日 ${r.totals.skippedDays} · 媒体受理 ${r.totals.mediaAccepted} 单`);
  L.push('');
  L.push('客户              平台发布      GEO回填     官网        媒体单       完成/待补/阻塞   花费');
  for (const c of r.customers) {
    L.push([
      ledger.padDisp(c.enterprise, 18),
      ledger.padDisp(`${c.done.social}/${c.planned.social}`, 13),
      ledger.padDisp(`${c.done.geo}/${c.planned.geo}`, 11),
      ledger.padDisp(`${c.done.website}/${c.planned.website}`, 11),
      ledger.padDisp(`${c.done.media}/${c.planned.media}`, 12),
      ledger.padDisp(`${c.complete}/${c.partial}/${c.blocked}`, 16),
      c.spend ? '￥' + c.spend : '—'
    ].join(' '));
  }
  L.push('注：花费＝各家「媒体发布映射」台账单价列合计（订单记录本身不含单价；台账含当天补发的单，故与「媒体单」列受理数不必相等）');
  L.push('');
  L.push(`窗口占用（公司机）：日均跨度 ${fmt(r.window.wall.mean && Math.round(r.window.wall.mean), ' 分钟')}（p90 ${fmt(r.window.wall.p90, ' 分钟')}、峰值 ${fmt(r.window.wall.max, ' 分钟')}）；纯发布时间日均 ${fmt(r.window.busy.mean && Math.round(r.window.busy.mean), ' 分钟')}`);
  L.push(`容量结论：${r.capacity.ok ? `还能再加 ${r.capacity.extraCustomers} 家（单篇约 ${r.capacity.minutesPerUnit} 分钟、每家约 ${r.capacity.perCustomerNeedMin} 分钟/天；${r.capacity.usedMin}/${r.capacity.windowMinutes} 分钟已用）` : `不给估算 —— ${r.capacity.reason}`}`);
  if (r.platforms.length) {
    L.push('');
    L.push('平台耗时（公司机侧，分钟）：');
    for (const p of r.platforms.slice(0, 10)) L.push(`  ${ledger.padDisp(p.platform, 14)} 成 ${String(p.done).padStart(3)} 败 ${p.failed}  p50 ${fmt(p.p50Min)}  p90 ${fmt(p.p90Min)}  max ${fmt(p.maxMin)}`);
  }
  if (r.machines.length) {
    L.push('');
    L.push('客户机实况：');
    for (const m of r.machines) L.push(`  ${m.machine} 版本 ${m.wsVers.join('/') || '—'} · 最久心跳间隔 ${fmt(m.maxAgeMin, ' 分钟')} · 磁盘最低 ${fmt(m.diskFreeGbMin, ' GB')} · 待传回执 ${m.pendingDelivery}`);
  }
  if (r.anomalies.length) {
    L.push('');
    L.push('本周异常（按出现次数）：');
    for (const a of r.anomalies.slice(0, 10)) L.push(`  ${a.severity === 'block' ? '⛔' : '⚠'} ${a.enterprise} ${ledger.padDisp(a.code, 24)} ×${a.n}（最近 ${a.last}）`);
  }
  if (r.dataGaps.length) { L.push(''); L.push('数据缺口：'); for (const g of r.dataGaps) L.push('  ! ' + g); }
  return L.join('\n');
}

function renderMarkdown(r) {
  const L = [];
  L.push(`# 经营周报 · ${r.dates[0] || r.endDate} → ${r.endDate}`);
  L.push('');
  L.push(`> 生成＝\`publish-pipeline/scripts/weekly_report.js\`（只读聚合）· 时刻 ${ledger.localStamp(Date.parse(r.generatedAt))}（本地）· 采集 ${r.dates.length}/${r.days} 天`);
  L.push(`> 数全部从**日交付底账**（\`lib/delivery-ledger.js\`）逐日派生，耗时与窗口取发布事件流，花费取各家「媒体发布映射」台账的单价列。本脚本不写任何业务文件。`);
  L.push('');
  L.push(`## 一、本周结论`);
  L.push('');
  L.push(`- 在册客户 ${r.customers.length} 家：全周每天完成 ${r.totals.complete} 家；阻塞日 ${r.totals.blockedDays} 个、待补日 ${r.totals.partialDays} 个、跳过日 ${r.totals.skippedDays} 个（一天一家算一个；跳过日＝skip-days.json 命中且当天零证据，属「计划就是不做」，不算缺口）。`);
  L.push(`- 交付量：平台发布 ${r.customers.reduce((a, c) => a + c.done.social, 0)} 篇、GEO 回填 ${r.customers.reduce((a, c) => a + c.done.geo, 0)} 篇、官网 ${r.customers.reduce((a, c) => a + c.done.website, 0)} 篇、媒体单 ${r.totals.mediaAccepted} 单。`);
  L.push(`- 媒体花费：${r.totals.spend ? `￥${r.totals.spend}（${r.totals.spendDocs} 份台账、${r.totals.spendUnpriced} 行无单价）` : '未采集 —— 本周没有任何一份「媒体发布映射」台账可数（订单记录本身不含单价，别拿估算当实付）'}。`);
  L.push(`- 待人工：草稿箱未群发 ${r.customers.reduce((a, c) => a + c.drafts, 0)} 篇次（群发是有次数限制的人工动作，不算已交付）。`);
  L.push('');
  L.push('| 客户 | 承接 | 平台发布 | GEO回填 | 官网 | 媒体单 | 完成/待补/阻塞 | 花费 |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const c of r.customers) {
    L.push(`| ${c.enterprise} | ${c.socialRunBy === 'client' ? `客户机 ${c.machine || '?'}` : '公司机'} | ${c.done.social}/${c.planned.social} | ${c.done.geo}/${c.planned.geo} | ${c.done.website}/${c.planned.website} | ${c.done.media}/${c.planned.media} | ${c.complete}/${c.partial}/${c.blocked} | ${c.spend ? '￥' + c.spend : '—'} |`);
  }
  L.push('');
  L.push('## 二、容量观测');
  L.push('');
  L.push(`- 公司机每天**实际占用**（首篇开始→末篇结束，含篇间防风控休息）：日均 ${fmt(r.window.wall.mean && Math.round(r.window.wall.mean))} 分钟、p90 ${fmt(r.window.wall.p90)}、峰值 ${fmt(r.window.wall.max)}；纯发布动作合计日均 ${fmt(r.window.busy.mean && Math.round(r.window.busy.mean))} 分钟。可用窗口分母 ${r.windowHours} 小时（来源：${r.windowSource}）。`);
  L.push(`- **扩客户结论**：${r.capacity.ok ? `按单篇 ${r.capacity.minutesPerUnit} 分钟、每家约 ${r.capacity.perCustomerNeedMin} 分钟/天估，当前 ${r.capacity.usedMin}/${r.capacity.windowMinutes} 分钟，**还能再加约 ${r.capacity.extraCustomers} 家**（${r.capacity.note}）` : `**不给估算** —— ${r.capacity.reason}（拿不到分母就不印「有余量」）`}。`);
  if (r.platforms.length) {
    L.push('');
    L.push('动作耗时＝事件流 `item-end.ms`，**只含单篇动作**、不含篇间防风控休息；真正吃掉一天的是上面的「窗口占用」。两个数别混着推容量。');
    L.push('');
    L.push('| 平台 | 有数据天数 | 成功篇 | 失败篇 | p50 分钟 | p90 分钟 | 单次最长 |');
    L.push('|---|---|---|---|---|---|---|');
    for (const p of r.platforms) L.push(`| ${p.platform} | ${p.days} | ${p.done} | ${p.failed} | ${fmt(p.p50Min)} | ${fmt(p.p90Min)} | ${fmt(p.maxMin)} |`);
  }
  if (r.machines.length) {
    L.push('');
    L.push('| 客户机 | 本周版本 | 最久心跳间隔 | 磁盘最低 | 待传回执 |');
    L.push('|---|---|---|---|---|');
    for (const m of r.machines) L.push(`| ${m.machine} | ${m.wsVers.join(' / ') || '—'} | ${fmt(m.maxAgeMin, ' 分钟')} | ${fmt(m.diskFreeGbMin, ' GB')} | ${m.pendingDelivery} |`);
  }
  L.push('');
  L.push('## 三、每天一览');
  L.push('');
  L.push('| 日期 | 完成 | 待补 | 阻塞 | 跳过 | 窗口占用 | 数据源问题 |');
  L.push('|---|---|---|---|---|---|---|');
  for (const d of r.daily) L.push(`| ${d.date} | ${d.totals.complete} | ${d.totals.partial} | ${d.totals.blocked} | ${d.totals.skipped || 0} | ${d.window.wallMin} 分钟 | ${d.sourceErrors || 0} |`);
  if (r.anomalies.length) {
    L.push('');
    L.push('## 四、本周异常（按次数）');
    L.push('');
    for (const a of r.anomalies) L.push(`- ${a.severity === 'block' ? '⛔' : '⚠'} **${a.enterprise} · ${a.code}** ×${a.n}（最近 ${a.last}）—— ${a.sample}`);
    L.push('');
    L.push(`> 另有 ${r.totals.skippedDays} 个「跳过日」（skip-days.json 命中且当天零证据）不计入异常，也不计入「每天完成」的分母。`);
  }
  if (r.dataGaps.length) {
    L.push('');
    L.push('## 数据缺口');
    L.push('');
    for (const g of r.dataGaps) L.push(`- ! ${g}`);
    L.push('');
    L.push('> 缺口不掩盖：这些日子/来源没数，上面的量与结论就是**下界**，不是全量。');
  }
  return L.join('\n') + '\n';
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  try { fs.writeFileSync(tmp, text, 'utf8'); fs.renameSync(tmp, file); }
  catch (e) { try { fs.rmSync(tmp, { force: true }); } catch (_) {} throw e; }
}

function main(argv) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error('参数错：' + e.message); return 3; }
  if (o.help) {
    console.log('用法：weekly_report.js [--days 1..30] [--end YYYY-MM-DD] [--window-hours N] [--json|--no-md|--check] [--md 路径]');
    console.log('退码 0＝本周无阻塞/待补日；2＝有（业务）；3＝数据源/参数问题或样本不足。');
    return 0;
  }
  let windowHours = o.windowHours, windowSource = '命令行 --window-hours';
  if (!windowHours) {
    try {
      const cfg = loadConfig();
      const fromCfg = cfg && cfg.behavior && cfg.behavior.publishWindowHours;
      if (Number.isFinite(fromCfg) && fromCfg > 0) { windowHours = fromCfg; windowSource = 'config.json 的 behavior.publishWindowHours'; }
      else { windowHours = DEFAULT_WINDOW_HOURS; windowSource = `兜底常量 DEFAULT_WINDOW_HOURS（config.json 未配 publishWindowHours）`; }
    } catch (e) { windowHours = DEFAULT_WINDOW_HOURS; windowSource = '兜底常量（config.json 读不到：' + e.message + '）'; }
  }
  let rep;
  try { rep = aggregate({ days: o.days, end: o.end, windowHours, windowSource }); }
  catch (e) { console.error('周报聚合失败：' + e.message); return 3; }

  if (o.json) console.log(JSON.stringify(rep, null, 2));
  else if (!o.check) console.log(renderText(rep));

  if (!o.json && !o.noMd && !o.check) {
    const compact = rep.endDate.split('-').join('');
    const file = o.md ? path.resolve(o.md) : path.join(WS_ROOT, '产物库', '文档', `经营周报-${compact}.md`);
    try { writeAtomic(file, renderMarkdown(rep)); }
    catch (e) { console.error('⚠ 周报写盘失败（内容已算出）：' + e.message); return 3; }
    console.log('\n周报已落盘：' + file);
  }
  if (o.check) {
    console.log(rep.totals.blockedDays || rep.totals.partialDays
      ? `WEEKLY-BAD blockedDays=${rep.totals.blockedDays} partialDays=${rep.totals.partialDays} gaps=${rep.dataGaps.length}`
      : `WEEKLY-OK ${rep.dates.length} 天无阻塞/待补；容量：${rep.capacity.ok ? '可加 ' + rep.capacity.extraCustomers + ' 家' : rep.capacity.reason}`);
  }
  if (!rep.dates.length) return 3;
  return rep.totals.blockedDays || rep.totals.partialDays ? 2 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main, parseArgs, aggregate, renderText, renderMarkdown, percentile, stat, windowSpan, platformStats, spendFromMappingDoc, bucketEventsByDay, shiftDate, DEFAULT_DAYS, MIN_DAYS_FOR_ESTIMATE, DEFAULT_WINDOW_HOURS };