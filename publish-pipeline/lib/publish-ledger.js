'use strict';
/**
 * publish-ledger.js —— 发布账本统一字段（Phase 1，1211 定）
 *
 * 目的：把「谁在跑（executor）」和「走哪条发布通道（channel）」拆开。
 * 看板与账本共用这一份归一化，不要求在跑的脚本先改。
 * Phase 3（1211）：`mergeTaskEvents` 把 publish_task.js 的 events.jsonl 并进日账本；
 *   规则见该函数上方注释（dry-run 跳过、done 取最大、published 取 max、证据并集）。
 *
 * 字段（schema=1）：
 *   date, enterprise, executor, executorLabel,
 *   channel, channelLabel, target, status,
 *   planned, done, published, failed, url, urls, evidence, note, generatedAt
 *
 * planned/done 的口径按 channel 固定：
 *   social = 计划发布 / 已发布；site = 计划上线 / 已上线；media = 计划建单 / 已建单。
 *   media 的「已发稿」单列 published，避免把「建单 40」和「已发 5」混成同一个 done。
 *
 * channel 枚举：
 *   social = publish-pipeline 的 15 平台适配器（index.js + platforms/*.v4.js）
 *   site   = 公司官网 CMS（example official-site / 示例企业F PbootCMS）
 *   media  = GEO 媒体后台建单（media_batch_publish.js）
 *
 * executor 枚举：
 *   openchamber-0500 / openchamber-0300 / openchamber-0500+client / client / company / task / unknown
 *   注意：executor 是「谁在跑」，不是「数据从哪读」；后者仍看 sourceFiles/evidence。
 *   task = 经由 publish_task.js 统一任务入口执行（人工或班次显式调用），任务结果自带这个标识。
 */
const fs = require('fs');
const path = require('path');

const SCHEMA = 1;

const EXECUTOR_LABEL = {
  'openchamber-0500': 'OpenChamber 05:00 班次',
  'openchamber-0300': 'OpenChamber 03:00 独立任务',
  'openchamber-0500+client': 'OpenChamber 05:00 + 客户机',
  'client': '客户机',
  'company': '公司机',
  'task': '任务入口（人工/班次调用）',
  'unknown': '未识别',
};

const CHANNEL_LABEL = {
  social: 'publish-pipeline（社交平台）',
  site: '官网 CMS',
  media: 'GEO 媒体建单',
};

const OC_SITE = ['示例企业F'];
const OC_INDEPENDENT = ['示例企业B'];
const MIXED = ['示例企业A', '示例企业D'];
// 官网通道的对外主机名（账本 target 用）；新站点在这里加一行，别在 channelStats 里写死。
const SITE_TARGET = { '示例企业F': 'www.示例企业F.net' };

function executorOf(c) {
  const ent = c && c.enterprise;
  if (OC_INDEPENDENT.includes(ent)) return 'openchamber-0300';
  if (OC_SITE.includes(ent)) return 'openchamber-0500';
  if (MIXED.includes(ent) || (c && c.socialRunBy === 'mixed')) return 'openchamber-0500+client';
  if (c && c.socialRunBy === 'client') return 'client';
  if (c && c.socialRunBy === 'company') return 'openchamber-0500';
  return 'openchamber-0500';
}

function channelsOf(c) {
  const ent = c && c.enterprise;
  if (OC_SITE.includes(ent)) return ['site', 'media'];
  if (OC_INDEPENDENT.includes(ent)) return ['media'];
  return ['social'];
}

// 「数据从哪读」：非社交通道的客户读产物库（OpenChamber 承接）；社交客户里两家是
// 公司机＋客户机双源，其余是纯 publish-pipeline 批次。
function sourceKindOf(ent, channels) {
  const ch = channels || channelsOf({ enterprise: ent });
  if (ch.some((x) => x !== 'social')) return 'openchamber';
  if (MIXED.includes(ent)) return 'mixed';
  return 'pipeline';
}

function normalizeCustomer(c) {
  const executor = executorOf(c || {});
  const channels = channelsOf(c || {});
  return {
    executor,
    executorLabel: EXECUTOR_LABEL[executor] || executor,
    channels,
    channelLabel: channels.map((ch) => CHANNEL_LABEL[ch] || ch).join(' + '),
  };
}

function laneOf(c, ch) {
  const key = ch === 'site' ? 'website' : ch;
  return ((c && c.lanes) || []).find((l) => l.key === key) || null;
}

function firstUrl(c) {
  const items = (c && c.items) || [];
  for (const it of items) {
    if (it && it.url) return String(it.url);
  }
  return '';
}

function channelStats(c, ch) {
  if (ch === 'social') {
    const platforms = ((c && c.platforms) || []).map((p) => p.name).filter(Boolean);
    // 示例企业A这类「公司机自媒体 + 客户机顺企」是两段不相交的工作，看板已按 merge.total 展示；
    // 账本必须用同一个总数，否则 301 条在账上只剩 91 条。示例企业D是同一工作流的两种测量，不加。
    const sumMerge = c && c.merge && c.merge.kind === 'sum';
    const socialDone = sumMerge ? (Number(c.merge.total) || 0) : (c && c.done != null ? c.done : null);
    return {
      planned: c && c.planned != null ? c.planned : null,
      done: socialDone,
      published: socialDone,
      failed: (c && c.failed) || 0,
      target: platforms.length ? platforms.join('、') : '社交平台',
      url: firstUrl(c),
      urls: ((c && c.items) || []).map((i) => i && i.url).filter(Boolean),
      note: '',
    };
  }
  const lane = laneOf(c, ch);
  const fallbackDone = ch === 'site'
    ? (c && c.website && c.website.published) || null
    : (c && c.media && c.media.accepted) || null;
  const done = lane && lane.compactDone != null ? lane.compactDone : fallbackDone;
  const published = lane && lane.counts && lane.counts.published != null
    ? lane.counts.published
    : (ch === 'site' ? done : null);
  return {
    planned: lane ? lane.planned : null,
    done,
    published,
    failed: 0,
    target: ch === 'site' ? (SITE_TARGET[(c && c.enterprise) || ''] || (c && c.enterprise) || '官网') : 'GEO 媒体后台',
    url: '',
    urls: [],
    note: lane ? [lane.doneText, lane.detail].filter(Boolean).join('；') : '',
  };
}

function toEvents(c, date, now) {
  const norm = normalizeCustomer(c);
  return norm.channels.map((ch) => {
    const st = channelStats(c, ch);
    const mergeSum = !!(c && c.merge && c.merge.kind === 'sum' && ch === 'social');
    const extraBase = c && c.extra != null ? c.extra : null;
    const extra = mergeSum ? (Number(extraBase) || 0) + (Number(c.merge.remoteDone) || 0) : extraBase;
    const evidence = Array.from(new Set((c && c.sourceFiles) || [])).filter(Boolean);
    return {
      schema: SCHEMA,
      date,
      enterprise: (c && c.enterprise) || '',
      executor: norm.executor,
      executorLabel: norm.executorLabel,
      channel: ch,
      channelLabel: CHANNEL_LABEL[ch] || ch,
      target: st.target,
      status: (c && (c.statusLabel || c.status)) || '',
      planned: st.planned,
      done: st.done,
      published: st.published,
      inPlan: c && c.inPlan != null ? c.inPlan : null,
      extra,
      gap: c && c.gap != null ? c.gap : null,
      failed: st.failed,
      url: st.url,
      urls: st.urls,
      evidence,
      note: st.note,
      generatedAt: now || new Date().toISOString(),
    };
  });
}

function ymd(date) {
  return String(date).replace(/-/g, '');
}

// ── Phase 3：任务结果并账（1211） ─────────────────────────────
// 规则（写死在这里，CLI/测试不再各写一份）：
//   ① dry-run 事件不并（不把「没发」写成「发了」；failed/blocked 留 task 元数据，不改计数）；
//   ② 同一 enterprise+channel 取 done 最大的一次任务；done 相同时取较新的 generatedAt；
//   ③ published 取 max(任务, 看板)——媒体出稿异步，任务建单时 published 恒为 0；
//   ④ evidence / urls 取并集；executor 仍用看板值（任务只是执行方式，不改变承接方）。
function n(v) {
  if (v == null || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}
function uniq(a, b) {
  return Array.from(new Set([].concat(a || [], b || []).filter(Boolean)));
}
function taskMeta(t) {
  const evidence = Array.isArray(t.evidence) ? t.evidence : [];
  const result = evidence.find((x) => /publish-pipeline\/out\/tasks\/.*\.json$/.test(String(x))) || '';
  return {
    kind: t.kind || '',
    status: t.status || '',
    dryRun: t.dryRun === true,
    planned: n(t.planned),
    done: n(t.done),
    published: n(t.published),
    failed: n(t.failed),
    result,
    generatedAt: t.generatedAt || '',
    note: t.note || '',
  };
}
const TASK_STATUS_LABEL = { done: '完成', partial: '待补', failed: '失败', blocked: '阻塞' };
function taskToEvent(t) {
  return {
    schema: SCHEMA,
    date: t.date || '',
    enterprise: t.enterprise || '',
    executor: 'task',
    executorLabel: EXECUTOR_LABEL.task || '任务入口',
    channel: t.channel || '',
    channelLabel: CHANNEL_LABEL[t.channel] || t.channel || '',
    target: t.target || '',
    status: TASK_STATUS_LABEL[t.status] || t.status || '',
    planned: n(t.planned),
    done: n(t.done),
    published: n(t.published),
    inPlan: null,
    extra: null,
    gap: null,
    failed: n(t.failed) || 0,
    url: (Array.isArray(t.urls) && t.urls[0]) || '',
    urls: Array.isArray(t.urls) ? t.urls : [],
    evidence: Array.isArray(t.evidence) ? t.evidence : [],
    note: t.note || '',
    task: taskMeta(t),
    generatedAt: new Date().toISOString(),
  };
}
function mergeOne(e, t) {
  const ed = n(e.done);
  const td = n(t.done);
  const ep = n(e.planned);
  const tp = n(t.planned);
  const epb = n(e.published);
  const tpb = n(t.published);
  const done = ed == null && td == null ? null : Math.max(ed || 0, td || 0);
  const planned = ep == null ? tp : (tp == null ? ep : Math.max(ep, tp));
  const published = epb == null && tpb == null ? null : Math.max(epb || 0, tpb || 0);
  const useTask = td != null && td >= (ed || 0);
  const urls = uniq(e.urls, t.urls);
  // planned 已存在的客户，任务补出来的 done 要回填到 extra，保持 inPlan+extra+gap=done。
  // 只对 social 行做：site/media 的 inPlan 是 0（来自客户级字段），套这个公式会把 4 篇全算成计划外。
  const inPlan = n(e.inPlan);
  const gap = n(e.gap);
  const extra = e.channel !== 'social' || inPlan == null
    ? e.extra
    : Math.max(n(e.extra) || 0, (done || 0) - inPlan - (gap || 0));
  return Object.assign({}, e, {
    planned,
    done,
    published,
    extra,
    failed: useTask ? (n(t.failed) || 0) : e.failed,
    url: e.url || urls[0] || '',
    urls,
    evidence: uniq(e.evidence, t.evidence),
    task: taskMeta(t),
  });
}
function mergeTaskEvents(events, taskEvents) {
  const out = (events || []).slice();
  const list = Array.isArray(taskEvents) ? taskEvents : [];
  const stats = { input: list.length, merged: 0, added: 0, skippedDryRun: 0, skippedInvalid: 0 };
  const best = new Map();
  for (const t of list) {
    if (!t || t.schema !== SCHEMA || !t.enterprise || !t.channel) { stats.skippedInvalid++; continue; }
    if (t.dryRun === true || t.status === 'dry-run') { stats.skippedDryRun++; continue; }
    const key = `${t.enterprise}\u0000${t.channel}`;
    const cur = best.get(key);
    const td = n(t.done);
    const cd = cur ? n(cur.done) : null;
    const newer = !cur || (td != null && (cd == null || td > cd))
      || (td === cd && String(t.generatedAt || '') > String(cur.generatedAt || ''));
    if (newer) best.set(key, t);
  }
  const byKey = new Map();
  out.forEach((e, i) => byKey.set(`${e.enterprise}\u0000${e.channel}`, i));
  for (const [key, t] of best) {
    const idx = byKey.get(key);
    if (idx == null) { out.push(taskToEvent(t)); stats.added++; }
    else { out[idx] = mergeOne(out[idx], t); stats.merged++; }
  }
  return { events: out, stats };
}
function readTaskEvents(root, date, file) {
  const f = file || path.join(root, 'publish-pipeline', 'out', 'tasks', String(date).slice(0, 10), 'events.jsonl');
  if (!fs.existsSync(f)) return { file: f, events: [], errors: [] };
  const events = [];
  const errors = [];
  String(fs.readFileSync(f, 'utf8')).split(/\r?\n/).forEach((line, i) => {
    const s = line.trim();
    if (!s) return;
    try {
      const e = JSON.parse(s);
      if (e && e.schema === SCHEMA && e.enterprise && e.channel) events.push(e);
      else errors.push({ line: i + 1, error: '缺 schema/enterprise/channel' });
    } catch (err) {
      errors.push({ line: i + 1, error: err.message });
    }
  });
  return { file: f, events, errors };
}

function ledgerFile(root, date) {
  return path.join(root, '产物库', '文档', '_运营', '映射台账', String(date).slice(0, 7), `publish-ledger-${ymd(date)}.jsonl`);
}

function writeLedgerEvents(root, date, events) {
  const file = ledgerFile(root, date);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, (events || []).map((e) => JSON.stringify(e)).join('\n') + (events && events.length ? '\n' : ''), 'utf8');
  return { file, events: events || [] };
}

function writeLedger(root, date, customers, now, taskEvents) {
  let events = (customers || []).flatMap((c) => toEvents(c, date, now));
  if (taskEvents && taskEvents.length) events = mergeTaskEvents(events, taskEvents).events;
  return writeLedgerEvents(root, date, events);
}

module.exports = {
  SCHEMA,
  EXECUTOR_LABEL,
  CHANNEL_LABEL,
  executorOf,
  channelsOf,
  sourceKindOf,
  normalizeCustomer,
  toEvents,
  mergeTaskEvents,
  readTaskEvents,
  taskMeta,
  writeLedger,
  writeLedgerEvents,
  ledgerFile,
};