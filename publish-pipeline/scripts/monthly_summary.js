#!/usr/bin/env node
'use strict';
/*
 * monthly_summary.js —— 把「这个月每家客户/每个平台交付了多少」的一条命令固化（1210 立）。
 *
 * 为什么要有：月底（和客户对账时）每次都手工干同一件事——翻 `publish-pipeline/daily-run-log*.json`
 *   数天数、翻 `产物库/文档/_运营/映射台账/<月份>/每日链接汇总-*.md` 数链接、再拿周报的 7 天窗口凑月度。
 *   周报（weekly_report.js）的窗口上限就是 30 天里的 7 天口径，硬拉到一个月会把「日均」当成「月度合计」念给客户。
 *   本脚本只做**月度聚合**，且数全部从既有正本派生：
 *     执行/核验/交付四段口径 ＝ `lib/delivery-ledger.js` 的 `collect({date})`（逐日调，不新建第二本账）
 *     当天跑没跑、note 写了什么 ＝ `publish-pipeline/daily-run-log*.json`（全局行 + 客户行都读）
 *     链接数 ＝ 当日交付物文档（链接汇总表 / 每日发布结果内联表）里表格「链接」列的真实 URL
 *
 * 三条口径（改任何一条同步改 test-monthly-summary.js，AGENTS.md「规则必须可机器校验」）：
 *   1) **待补＝计划−完成，按段取正**：不把「已受理未出稿的媒体单」当完成，也不把草稿群发前的
 *      公众号稿当已交付（`social.draft` 单独列一列「待人工」）。
 *   2) **链接数只数表格里链接列的裸 URL**，按 (客户, 平台) 去重：`(草稿)`、`—`、后台管理页占位不算一条对外链接；
 *      同一篇在结果文档与链接汇总表里出现两次只数一次。拿不到表格就报缺口，绝不拿篇数冒充链接数。
 *   3) **未来日与无证据日分开**：过完的日子没底账＝数据缺口（计入 dataGaps）；还没到的日子只算「未到」，
 *      不进分母——否则月底前一天跑月报会得出「完成率 3%」这种谎数。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\monthly_summary.js                      # 本自然月
 *   ... monthly_summary.js --month 2026-11
 *   ... monthly_summary.js --month 2026-12 --client 示例企业F
 *   ... monthly_summary.js --month 2026-12 --json|--no-md|--check|--client <企业>
 *   通用：--root <dir> --out <dir> --logs <file>（可重复，追加日台账文件） --max-days N
 * 退出码：0=本月无阻塞日且无数据缺口 / 1=有阻塞日或有待补（业务）
 *         2=用法或参数错 / 3=数据源不可读（一天底账都采不到、日台账全读不到）
 * 说明文档：规范/发布管线运维.md「链接巡检与月度汇总（1210 立）」节
 */

const fs = require('fs');
const path = require('path');

const ledger = require('../lib/delivery-ledger');
const alias = require('../lib/enterprise-alias');
const dl = require('../lib/doc-links');
const { WS_ROOT } = require('../lib/wsroot');

const EXIT = { OK: 0, RED: 1, USAGE: 2, DATA: 3 };
const OUT_DIR_REL = '临时文件/月度汇总';
const RUN_LOGS = [
  'publish-pipeline/daily-run-log.json',
  'publish-pipeline/daily-run-log-night.json',
  'publish-pipeline/daily-run-log-example_b-standalone.json',
  'publish-pipeline/daily-run-log-example_e-selfmedia.json'
];
const TRACKS = ['social', 'geo', 'website', 'media'];

/* ------------------------------ 参数 ------------------------------ */

function parseArgs(argv) {
  const o = { month: null, client: null, root: WS_ROOT, out: null, logs: [], json: false, noMd: false, check: false, maxDays: 31, help: false };
  const need = (v, flag) => { if (v === undefined) throw new Error(`${flag} 缺值`); return v; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--month') o.month = need(argv[++i], a);
    else if (a === '--client') o.client = need(argv[++i], a);
    else if (a === '--root') o.root = path.resolve(need(argv[++i], a));
    else if (a === '--out') o.out = need(argv[++i], a);
    else if (a === '--logs') o.logs.push(need(argv[++i], a));
    else if (a === '--json') o.json = true;
    else if (a === '--no-md') o.noMd = true;
    else if (a === '--check') o.check = true;
    else if (a === '--max-days') o.maxDays = Number(need(argv[++i], a));
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('未知参数：' + a);
  }
  if (o.month && !/^\d{4}-\d{2}$/.test(o.month)) throw new Error('--month 要 YYYY-MM');
  if (!Number.isFinite(o.maxDays) || o.maxDays < 1 || o.maxDays > 31) throw new Error('--max-days 要在 1..31');
  return o;
}

/** 客户名解析：先走账号位别名（示例企业A1→示例企业A），再按 enterprises.json 名册做唯一前缀/包含匹配。
 *  `canonicalOf` 只认账号位，「示例企业A」「示例企业F」这种日常短名它原样返回 ⇒ 不在这里补一层，`--client 示例企业A` 就会静默筛出 0 家。
 *  匹配不到或匹配到多家都**报错**（不猜），让调用方按用法错处理。 */
function resolveClient(root, input) {
  if (!input) return null;
  const canon = alias.canonicalOf(String(input).trim());
  let list = [];
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, 'publish-pipeline', 'auth-manager', 'enterprises.json'), 'utf8'));
    list = (Array.isArray(j.list) ? j.list : []).map(String);
  } catch (e) { list = []; }
  if (list.includes(canon)) return canon;
  // 名册里同时躺着主企业与账号位（示例企业A + 示例企业A1..4）：先各自归位再去重，否则「示例企业A」会匹配到 5 行而误报歧义。
  const canonList = [...new Set(list.map((x) => alias.canonicalOf(x)))];
  const hits = canonList.filter((x) => x === canon || x.startsWith(canon) || canon.startsWith(x) || x.includes(canon) || canon.includes(x));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`「${input}」在名册里匹配到多家：${hits.join('、')}——请写全名`);
  throw new Error(`名册里没有「${input}」（现册：${canonList.join('、') || '读不到 enterprises.json'}）`);
}

function currentMonth() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function monthDays(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(y, m, 0).getDate();
  const out = [];
  for (let d = 1; d <= last; d++) out.push(`${month}-${String(d).padStart(2, '0')}`);
  return out;
}

/* ------------------------------ 数据源 ------------------------------ */

/** 读日台账（四份一起读）。返回按日期分组的行，并带来源文件名——客户行与全局行都不丢。 */
function loadRunLogs(root, files, warnings) {
  const byDate = new Map();
  let found = 0;
  for (const rel of files) {
    const abs = path.isAbsolute(rel) ? rel : path.join(root, rel);
    let j;
    try { j = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (e) {
      if (warnings) warnings.push(`日台账读不到（${rel}）：${e.message}`);
      continue;
    }
    const runs = Array.isArray(j.runs) ? j.runs : [];
    found += runs.length;
    for (const r of runs) {
      if (!r || !r.date) continue;
      if (!byDate.has(r.date)) byDate.set(r.date, []);
      byDate.get(r.date).push({ file: path.basename(rel), customer: r.customer || 'all', status: r.status || '', note: r.note || '', at: r.at || '' });
    }
  }
  return { byDate, rows: found };
}

/** 客户级交付物文档里能数出来的链接行。docs＝dayDocs() 给的 [{path, kind}]。返回 [{platform, url, doc}]。 */
function linksFromDocs(root, docs) {
  const out = [];
  const seenFiles = new Set();
  for (const d of docs) {
    const rel = typeof d === 'string' ? d : d.path;
    const kind = typeof d === 'string' ? '' : d.kind;
    if (!rel || seenFiles.has(rel)) continue;
    seenFiles.add(rel);
    const abs = path.isAbsolute(rel) ? rel : path.join(root, rel);
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }      // 文档缺位由底账的 NO_* 异常负责，这里不重复报
    // 媒体映射表的「媒体」列是第三方站点名（33健康网/妆造网…），不是我们的平台列 ⇒ 那一件的链接统一归 geo-media。
    const force = kind === 'mediaMap' ? 'geo-media' : undefined;
    for (const row of dl.linksFromDoc(text, { defaultPlatform: force, prosePlatform: force || '(正文/未标平台)' })) {
      // 「媒体」列表头下填的是第三方站点名（33健康网/妆造网…），不是我们的 15 平台 ⇒ 归 geo-media，
      // 否则平台表会长出一屏一次性站点名，真正的平台行（shunqi/weixin）反而被挤下去。
      const plat = force || (row.via === '媒体' ? 'geo-media' : row.platform);
      out.push({ platform: plat, url: row.url, doc: rel });
    }
  }
  return out;
}

/** 客户级交付物文档（结果/链接表/内联链接/媒体映射），带类别——媒体映射表里的「媒体」列是第三方站点名，
 *  不能当我们的平台列用，所以那一份的链接一律归 `geo-media`（GEO 媒体出稿）。 */
function dayDocs(c) {
  const d = (c.summary && c.summary.docs) || {};
  return [
    ...(d.links || []).map((p) => ({ path: p, kind: 'links' })),
    ...(d.linksInline ? [{ path: d.linksInline, kind: 'links' }] : []),
    ...(d.result || []).map((p) => ({ path: p, kind: 'result' })),
    ...(d.mediaMap || []).map((p) => ({ path: p, kind: 'mediaMap' }))
  ].filter((x) => x.path);
}

/** 跨客户的当日链接台账（`每日链接汇总` / `GEO出稿链接`）：按 `## <企业>` 段归位到本家。 */
function digestDocsFor(root, date) {
  const ym = date.slice(0, 7);
  const compact = date.split('-').join('');
  return [
    `产物库/文档/_运营/映射台账/${ym}/每日链接汇总-${compact}.md`,
    `产物库/文档/_运营/发布结果/${ym}/GEO出稿链接-${compact}.md`
  ].map((rel) => ({ rel, abs: path.join(root, rel) }));
}

function linksFromDigests(root, date, enterprise) {
  const out = [];
  for (const { rel, abs } of digestDocsFor(root, date)) {
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }
    for (const sec of dl.splitSections(text)) {
      const who = alias.canonicalOf(sec.title.replace(/[（(].*$/, '').trim());
      if (who !== enterprise) continue;
      const fallback = /GEO出稿链接/.test(rel) ? 'geo-media' : '(未标平台)';
      for (const row of dl.linksFromDoc(sec.text, { defaultPlatform: fallback, prosePlatform: fallback })) {
        const plat = row.via === '媒体' ? 'geo-media' : (row.platform === '(未标平台)' ? fallback : row.platform);
        out.push({ platform: plat, url: row.url, doc: rel });
      }
    }
  }
  return out;
}

/* ------------------------------ 聚合 ------------------------------ */

const add = (a, k, v) => { a[k] = (a[k] || 0) + (Number(v) || 0); };
// ⚠ `Number(null)===0` 是这里最阴的坑：底账的「计划没留痕」是 null，用 `Number.isFinite(Number(v))` 判会把 null 收成 0，
//   于是「完成 317 / 计划 34」会被印成 932% 达成率（1210 首跑实测）。null/''/NaN 一律算「不知道」，不算 0。
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function emptyCustomer(c) {
  return {
    enterprise: c.enterprise, socialRunBy: c.socialRunBy || 'company', machine: c.machine || null,
    days: 0, complete: 0, partial: 0, blocked: 0, notStarted: 0, skipped: 0, remote: 0,
    tracks: {
      social: { planned: 0, done: 0, pending: 0, unknownDays: 0 }, geo: { planned: 0, done: 0, pending: 0, unknownDays: 0 },
      website: { planned: 0, done: 0, pending: 0, unknownDays: 0 }, media: { planned: 0, done: 0, pending: 0, unknownDays: 0 }
    },
    planned: 0, done: 0, pending: 0, plannedUnknownDays: 0, failed: 0, drafts: 0, uncertain: 0, rejected: 0,
    platforms: new Map(), linkUrls: new Map(), linkDocs: new Set(), anomalies: new Map(), runLog: { rows: 0, complete: 0, partial: 0 }
  };
}

function mergePlatform(map, name, row) {
  const rec = map.get(name) || { platform: name, planned: 0, done: 0, failed: 0, missing: 0, links: 0, customers: new Set() };
  add(rec, 'planned', row.planned); add(rec, 'done', row.done);
  add(rec, 'failed', row.failed); add(rec, 'missing', row.missing);
  rec.customers.add(row.enterprise);
  map.set(name, rec);
  return rec;
}

function aggregate(opts) {
  const o = opts || {};
  const month = o.month || currentMonth();
  const root = o.root || WS_ROOT;
  let client = null;
  if (o.client) {
    try { client = resolveClient(o.root || WS_ROOT, o.client); }
    catch (e) {
      // 夹具根没有 enterprises.json ⇒ 名册读不到，这时退回别名解析的原样值（真仓库里名册一定在，报错照抛）。
      if (/读不到/.test(e.message)) client = alias.canonicalOf(String(o.client).trim());
      else throw e;
    }
  }
  const today = o.today || ledger.todayLocal();
  const warnings = [];
  const collectDay = o.collectDay || ((date) => ledger.collect({ date, root }));
  const logs = o.loadRunLogs !== undefined ? o.loadRunLogs : loadRunLogs(root, RUN_LOGS.concat(o.logs || []), warnings);
  const logByDate = (logs && logs.byDate) || new Map();
  const linkSource = o.linksFromDocs || linksFromDocs;
  const days = monthDays(month);
  const useDays = days.slice(0, Math.min(days.length, o.maxDays || 31));

  const customers = new Map();
  const platforms = new Map();
  const dayRows = [];
  let collected = 0, sourceErrors = 0;

  for (const date of useDays) {
    const future = date > today;
    let rep = null, err = null;
    if (!future) {
      try { rep = collectDay(date); } catch (e) { err = e; }
      if (!rep) err = err || new Error('collect 返回空');
    }
    const logRows = (logByDate.get(date) || []).filter((r) => client ? (r.customer === 'all' || r.customer === client) : true);
    if (future) { dayRows.push({ date, future: true, customers: 0, links: 0, logRows: logRows.length }); continue; }
    if (err) {
      warnings.push(`${date} 底账读不到：${String(err.message).slice(0, 140)}`);
      dayRows.push({ date, future: false, failed: true, customers: 0, links: 0, logRows: logRows.length });
      continue;
    }
    collected++;
    sourceErrors += (rep.sourceErrors || []).length;
    const per = {};
    let dayLinks = 0;
    for (const c of rep.customers || []) {
      if (client && c.enterprise !== client) continue;
      const rec = customers.get(c.enterprise) || emptyCustomer(c);
      const s = c.summary || {};
      const trackVal = {
        social: { planned: (s.social || {}).planned, done: (s.social || {}).done },
        geo: { planned: (s.geo || {}).planned, done: (s.geo || {}).backfilled },
        website: { planned: (s.website || {}).planned, done: (s.website || {}).published },
        media: { planned: (s.media || {}).planned, done: (s.media || {}).accepted }
      };
      rec.days++;
      rec[c.status] = (rec[c.status] || 0) + 1;
      // 计划可能**没留痕**（底账里是 null）：null 不当 0——当天计划不知道就不计缺口、也不进分母，
      // 但要把「计划未留痕天数」印出来，否则「完成 317 / 计划 34」这种数会被念成「完成率 932%」。
      for (const t of TRACKS) {
        const p = num(trackVal[t].planned), dn = num(trackVal[t].done) || 0;
        add(rec.tracks[t], 'done', dn); rec.done += dn;
        if (p == null) { rec.tracks[t].unknownDays++; rec.plannedUnknownDays++; continue; }
        add(rec.tracks[t], 'planned', p); rec.planned += p;
        const gap = Math.max(0, p - dn);
        add(rec.tracks[t], 'pending', gap); rec.pending += gap;
      }
      add(rec, 'failed', (s.social || {}).failed); add(rec, 'drafts', (s.social || {}).draft);
      rec.pending += num((s.social || {}).failed) || 0;
      add(rec, 'uncertain', (s.media || {}).uncertain); add(rec, 'rejected', (s.media || {}).rejected);
      for (const [p, row] of Object.entries((s.social || {}).byPlatform || {})) {
        mergePlatform(rec.platforms, p, Object.assign({ enterprise: c.enterprise }, row));
        mergePlatform(platforms, p, Object.assign({ enterprise: c.enterprise }, row));   // 全局平台表也要收计划/完成，不只收链接
      }
      // 链接数：当日交付物表格「链接」列 + 正文裸 URL + 跨客户当日链接台账（按 `## 企业` 段归位），按 (企业, url) 去重。
      const docs = dayDocs(c);
      const cLinkRows = linkSource(root, docs).concat(o.digests === false ? [] : linksFromDigests(root, date, c.enterprise));
      for (const lr of cLinkRows) {
        const key = dl.urlKey(lr.url);
        const bucket = rec.linkUrls.get(key);
        if (bucket) { bucket.count++; continue; }
        rec.linkUrls.set(key, { url: lr.url, platform: lr.platform, doc: lr.doc, count: 1 });
        const pr = platforms.get(lr.platform) || { platform: lr.platform, planned: 0, done: 0, failed: 0, missing: 0, links: 0, customers: new Set() };
        pr.links++; pr.customers.add(c.enterprise); platforms.set(lr.platform, pr);
        const own = rec.platforms.get(lr.platform);
        if (own) own.links++;
        else rec.platforms.set(lr.platform, { platform: lr.platform, planned: 0, done: 0, failed: 0, missing: 0, links: 1, customers: new Set([c.enterprise]) });
        dayLinks++;
      }
      docs.forEach((d) => rec.linkDocs.add(d.path));
      for (const a of c.anomalies || []) {
        if (a.severity === 'info') continue;
        const k = `${a.severity}|${a.code}`;
        const cur = rec.anomalies.get(k) || { severity: a.severity, code: a.code, n: 0, last: null, sample: String(a.message || '').slice(0, 160) };
        cur.n++; cur.last = date; rec.anomalies.set(k, cur);
      }
      rec.runLog.rows += logRows.filter((r) => r.customer === c.enterprise).length;
      rec.runLog.complete += logRows.filter((r) => r.customer === c.enterprise && r.status === 'complete').length;
      rec.runLog.partial += logRows.filter((r) => r.customer === c.enterprise && r.status === 'partial').length;
      customers.set(c.enterprise, rec);
      per[c.enterprise] = { status: c.status, tracks: trackVal, blocking: c.blocking || 0, partials: c.partials || 0 };
    }
    dayRows.push({
      date, future: false, customers: Object.keys(per).length, links: dayLinks, logRows: logRows.length,
      sourceErrors: (rep.sourceErrors || []).length, per: per,
      totals: rep.totals ? { complete: rep.totals.complete, partial: rep.totals.partial, blocked: rep.totals.blocked } : null,
      notes: logRows.filter((r) => r.customer === 'all').map((r) => `${r.file} ${r.status}：${String(r.note || '').slice(0, 120)}`)
    });
  }

  const custList = [...customers.values()].map((c) => ({
    enterprise: c.enterprise, socialRunBy: c.socialRunBy, machine: c.machine,
    days: c.days, complete: c.complete, partial: c.partial, blocked: c.blocked,
    notStarted: c.notStarted, skipped: c.skipped, remote: c.remote,
    tracks: c.tracks, planned: c.planned, done: c.done, pending: c.pending,
    plannedUnknownDays: c.plannedUnknownDays,
    failed: c.failed, drafts: c.drafts, uncertain: c.uncertain, rejected: c.rejected,
      links: c.linkUrls.size, linkDocs: c.linkDocs.size,
      platforms: [...c.platforms.values()].map((p) => ({ ...p, customers: [...p.customers] })).sort((a, b) => (b.done - a.done) || (b.planned - a.planned)),
      linkByPlatform: [...c.linkUrls.values()].reduce((a, r) => { add(a, r.platform, 1); return a; }, {}),
      anomalies: [...c.anomalies.values()].sort((a, b) => b.n - a.n),
      runLog: c.runLog
  })).sort((a, b) => (b.planned - a.planned) || a.enterprise.localeCompare(b.enterprise));

  const totals = {
    customers: custList.length,
    planned: custList.reduce((a, c) => a + c.planned, 0),
    done: custList.reduce((a, c) => a + c.done, 0),
    pending: custList.reduce((a, c) => a + c.pending, 0),
    links: custList.reduce((a, c) => a + c.links, 0),
    drafts: custList.reduce((a, c) => a + c.drafts, 0),
    mediaAccepted: custList.reduce((a, c) => a + c.tracks.media.done, 0),
    plannedUnknownDays: custList.reduce((a, c) => a + c.plannedUnknownDays, 0),
    blockedDays: dayRows.filter((d) => d.totals && d.totals.blocked).length,
    partialDays: dayRows.filter((d) => d.totals && d.totals.partial).length,
    workedDays: dayRows.filter((d) => !d.future && !d.failed && d.customers).length,
    futureDays: dayRows.filter((d) => d.future).length,
    failedDays: dayRows.filter((d) => d.failed).length
  };

  const dataGaps = warnings.slice();
  for (const d of dayRows) if (d.failed) dataGaps.push(`${d.date} 底账采不到（该日不计入分母，别当成「没干活」）`);
  else if (!d.future && !d.customers) dataGaps.push(`${d.date} 没有任何客户行（底账当天无计划也无证据）`);
  const noLinkCusts = custList.filter((c) => c.planned > 0 && !c.links);
  for (const c of noLinkCusts) dataGaps.push(`${c.enterprise} 全月计划 ${c.planned} 却数不到一条对外链接（交付物表格里没有链接列，或文档缺位）`);

  return {
    schema: 1, month, generatedAt: new Date().toISOString(), root,
    client: client || null, today, daysInMonth: days.length,
    collected, sourceErrors,
    customers: custList,
    platforms: [...platforms.values()].map((p) => ({ ...p, customers: [...p.customers] })).sort((a, b) => (b.done - a.done) || (b.links - a.links)),
    days: dayRows, totals, dataGaps, runLogRows: (logs && logs.rows) || 0,
    runLogFiles: RUN_LOGS.concat(o.logs || [])
  };
}

/* ------------------------------ 呈现 ------------------------------ */

const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
const cell = (done, planned) => `${done}/${planned}${pct(done, planned) == null ? '' : `（${pct(done, planned)}%）`}`;
// 带星号＝这家有「计划未留痕」的天（底账当天 planned 为 null）：那几天的缺口算不出来，别把带星号的比率当全月达成率念。
// 带 †N＝这家有 N 天底账里「计划」没留痕（`planned=null`，见 num() 那条注释）：那几天不计缺口也不进分母
// ⇒ 只印「完成/计划」，**不印百分比**——`317/34（932%）` 念给客户就是说谎（1210 首跑实测踩过）。
function trackCell(c, t, withPct) {
  const x = c.tracks[t] || { planned: 0, done: 0, unknownDays: 0 };
  if (x.unknownDays) return `${x.done}/${x.planned}†${x.unknownDays}`;
  return withPct === false ? `${x.done}/${x.planned}` : cell(x.done, x.planned);
}

function renderText(r) {
  const L = [];
  L.push(`月度汇总 · ${r.month}（客户 ${r.totals.customers} 家 · 采集 ${r.collected}/${r.daysInMonth} 天 · 未到 ${r.totals.futureDays} 天）${r.client ? ' · 过滤 ' + r.client : ''}`);
  L.push(`计划 ${r.totals.planned} · 完成 ${r.totals.done} · 待补 ${r.totals.pending} · 链接 ${r.totals.links} · 阻塞日 ${r.totals.blockedDays} · 待补日 ${r.totals.partialDays}${r.totals.plannedUnknownDays ? ` · 计划未留痕 ${r.totals.plannedUnknownDays} 客户日` : ''}`);
  L.push('');
  L.push(ledger.padDisp('客户', 18) + ledger.padDisp('平台发布', 14) + ledger.padDisp('GEO回填', 12) + ledger.padDisp('官网', 12) + ledger.padDisp('媒体单', 12) + ledger.padDisp('链接', 8) + '完成/待补/阻塞');
  for (const c of r.customers) {
    L.push([
      ledger.padDisp(c.enterprise, 18),
      ledger.padDisp(trackCell(c, 'social', false), 14),
      ledger.padDisp(trackCell(c, 'geo', false), 12),
      ledger.padDisp(trackCell(c, 'website', false), 12),
      ledger.padDisp(trackCell(c, 'media', false), 12),
      ledger.padDisp(String(c.links), 8),
      `${c.complete}/${c.partial}/${c.blocked}`
    ].join(''));
  }
  if (r.platforms.length) {
    L.push('');
    L.push('平台（计划/完成/链接）：');
    for (const p of r.platforms.slice(0, 16)) L.push(`  ${ledger.padDisp(p.platform, 14)} ${ledger.padDisp(`${p.planned}/${p.done}`, 10)} 链接 ${p.links}`);
  }
  if (r.dataGaps.length) { L.push(''); L.push(`数据缺口 ${r.dataGaps.length} 条（前 8）：`); for (const g of r.dataGaps.slice(0, 8)) L.push('  ! ' + g); }
  return L.join('\n');
}

function renderMarkdown(r) {
  const L = [];
  L.push(`# 月度交付汇总 · ${r.month}${r.client ? ' · ' + r.client : ''}`);
  L.push('');
  L.push(`> 生成＝\`publish-pipeline/scripts/monthly_summary.js\`（只读聚合，不写任何业务文件）· 时刻 ${new Date(r.generatedAt).toLocaleString('zh-CN')}（本地）`);
  L.push(`> 数全部派生自日底账 \`lib/delivery-ledger.js\`（采集 ${r.collected}/${r.daysInMonth} 天）+ 日台账 \`daily-run-log*.json\`（读到 ${r.runLogRows} 行）+ 交付物文档表格的链接列。`);
  L.push('');
  L.push('## 一、本月结论');
  L.push('');
  L.push(`- 在册客户 ${r.totals.customers} 家：计划 **${r.totals.planned}**、完成 **${r.totals.done}**${r.totals.planned ? `（${pct(r.totals.done, r.totals.planned)}%，其中 ${r.totals.plannedUnknownDays} 个客户日计划未留痕、不进分母）` : ''}、待补 **${r.totals.pending}**、对外链接 **${r.totals.links}** 条。`);
  L.push(`- 有交付动作的天数 ${r.totals.workedDays} 天；阻塞日 ${r.totals.blockedDays}、待补日 ${r.totals.partialDays}；未到 ${r.totals.futureDays} 天（不进分母）。`);
  L.push(`- 待人工：公众号草稿 ${r.totals.drafts} 篇次（群发是有次数限制的人工动作，不算已交付）；媒体不确定 ${r.customers.reduce((a, c) => a + c.uncertain, 0)} 单、被拒 ${r.customers.reduce((a, c) => a + c.rejected, 0)} 单。`);
  if (r.dataGaps.length) L.push(`- ⚠ 数据缺口 ${r.dataGaps.length} 条 —— 上面的量是**下界**，不是全量（见最后一节）。`);
  L.push('');
  L.push('## 二、客户一览');
  L.push('');
  L.push('| 客户 | 承接 | 平台发布 | GEO回填 | 官网 | 媒体单 | 计划 | 完成 | 待补 | 链接数 | 完成/待补/阻塞日 | 日台账 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const c of r.customers) {
    L.push(`| ${c.enterprise} | ${c.socialRunBy === 'client' ? `客户机 ${c.machine || '?'}` : '公司机'} | ${trackCell(c, 'social')} | ${trackCell(c, 'geo')} | ${trackCell(c, 'website')} | ${trackCell(c, 'media')} | ${c.planned} | ${c.done} | ${c.pending} | ${c.links} | ${c.complete}/${c.partial}/${c.blocked} | ${c.runLog.rows ? c.runLog.complete + '完成/' + c.runLog.partial + '待补' : '—'} |`);
  }
  L.push('');
  L.push('## 三、平台一览');
  L.push('');
  L.push('| 平台 | 客户数 | 计划 | 完成 | 失败 | 缺项 | 链接数 |');
  L.push('|---|---|---|---|---|---|---|');
  for (const p of r.platforms) L.push(`| ${p.platform} | ${p.customers.length} | ${p.planned} | ${p.done} | ${p.failed} | ${p.missing} | ${p.links} |`);
  if (!r.platforms.length) L.push('| —（本月没有平台级计划） | | | | | | |');
  L.push('');
  L.push('> 「链接数」列来自交付物表格里真实出现的裸 URL，按 (客户, 平台) 去重；`(草稿)`/`—`/后台管理页占位不计。');
  L.push('> 段后带 `†N`＝这家有 N 天底账里「计划」没留痕（当天 `planned=null`）：那几天不计缺口、也不进分母，所以**带 † 的段没有百分比**——只覆盖有计划的日。');
  L.push('');
  L.push('## 四、每天一览');
  L.push('');
  L.push('| 日期 | 客户行 | 链接 | 完成/待补/阻塞 | 底账数据源问题 | 日台账 |');
  L.push('|---|---|---|---|---|---|');
  for (const d of r.days) {
    if (d.future) { L.push(`| ${d.date} | 未到 | — | — | — | — |`); continue; }
    if (d.failed) { L.push(`| ${d.date} | 采不到 | — | — | — | ${d.logRows} 行 |`); continue; }
    L.push(`| ${d.date} | ${d.customers} | ${d.links} | ${(d.totals || {}).complete || 0}/${(d.totals || {}).partial || 0}/${(d.totals || {}).blocked || 0} | ${d.sourceErrors || 0} | ${d.logRows || '—'} |`);
  }
  const anom = r.customers.map((c) => ({ c, list: c.anomalies.filter((a) => a.severity === 'block' || a.severity === 'partial') })).filter((x) => x.list.length);
  if (anom.length) {
    L.push('');
    L.push('## 五、阻塞与缺口（按出现天数）');
    L.push('');
    for (const { c, list } of anom) {
      L.push(`- **${c.enterprise}**：` + list.slice(0, 6).map((a) => `${a.severity === 'block' ? '⛔' : '⚠'} \`${a.code}\` ×${a.n}（最近 ${a.last}）`).join('、')
        + (list.length > 6 ? ` —— 另 ${list.length - 6} 类见 JSON` : ''));
    }
  }
  if (r.dataGaps.length) {
    L.push('');
    L.push('## 六、数据缺口');
    L.push('');
    for (const g of r.dataGaps) L.push(`- ! ${g}`);
    L.push('');
    L.push('> 缺口不掩盖：这些日子/来源没数，上面的量与完成率就是下界。');
  }
  L.push('');
  L.push('## 口径');
  L.push('');
  L.push('- 计划/完成四段（平台发布/GEO回填/官网/媒体单）＝逐日 \`delivery-ledger.collect()\` 的 \`summary\`，与 9876 看板同源；**待补＝逐日各段 max(0, 计划−完成) 之和 + 当日发布失败数**（按月先加后减会把「这天欠 3、那天多发 3」抹平成 0，所以按天累加）。');
  L.push('- 链接数只数交付物表格里链接列的裸 URL（去重后）；结果文档与链接汇总表重复出现只计一次。');
  L.push('- 未到日不进分母；采不到的日子计入数据缺口，不当成「没干活」。');
  return L.join('\n') + '\n';
}

function writeOutputs(root, r, o) {
  const dir = path.resolve(o.out || path.join(root, OUT_DIR_REL, r.month));
  fs.mkdirSync(dir, { recursive: true });
  const suffix = r.client ? '-' + r.client.replace(/[\\/:*?"<>|\s]+/g, '_') : '';
  const json = path.join(dir, `月度汇总-${r.month}${suffix}.json`);
  const md = path.join(dir, `月度汇总-${r.month}${suffix}.md`);
  const tmpJson = `${json}.tmp-${process.pid}`;
  fs.writeFileSync(tmpJson, JSON.stringify(r, null, 2), 'utf8');
  fs.renameSync(tmpJson, json);
  const files = { json };
  if (!o.noMd) {
    const tmpMd = `${md}.tmp-${process.pid}`;
    fs.writeFileSync(tmpMd, renderMarkdown(r), 'utf8');
    fs.renameSync(tmpMd, md);
    files.md = md;
  }
  return { dir, files };
}

function main(argv) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error('参数错：' + e.message); return EXIT.USAGE; }
  if (o.help) {
    console.log('用法：monthly_summary.js [--month YYYY-MM] [--client 企业名] [--json|--no-md|--check] [--out 目录] [--logs <file>] [--max-days N]');
    console.log('退码 0＝无阻塞日且无数据缺口；1＝有阻塞日或待补（业务）；2＝用法；3＝数据源不可读。');
    return EXIT.OK;
  }
  if (o.client) {
    try { o.client = resolveClient(o.root, o.client); } catch (e) { console.error('客户名解析失败：' + e.message); return EXIT.USAGE; }
  }
  let rep;
  try { rep = aggregate(o); } catch (e) { console.error('月度聚合失败：' + e.message); return EXIT.DATA; }
  if (!o.check) {
    if (o.json) console.log(JSON.stringify(rep, null, 2));
    else console.log(renderText(rep));
  }
  if (!o.json && !o.noMd) {
    const { dir, files } = writeOutputs(o.root, rep, o);
    console.log('\n月度汇总已落盘：' + Object.values(files).map((f) => path.relative(o.root, f).split(path.sep).join('/')).join('、') + `（目录 ${dir}）`);
  }
  if (o.check) {
    console.log(rep.totals.blockedDays || rep.dataGaps.length
      ? `MONTHLY-BAD ${rep.month} blocked=${rep.totals.blockedDays} pending=${rep.totals.pending} links=${rep.totals.links} gaps=${rep.dataGaps.length}`
      : `MONTHLY-OK ${rep.month} 计划 ${rep.totals.planned} 完成 ${rep.totals.done} 链接 ${rep.totals.links}，无阻塞日/无数据缺口`);
  }
  if (!rep.collected) return EXIT.DATA;
  return rep.totals.blockedDays || rep.totals.pending ? EXIT.RED : EXIT.OK;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = {
  main, parseArgs, aggregate, renderText, renderMarkdown, writeOutputs, loadRunLogs, linksFromDocs,
  linksFromDigests, digestDocsFor, dayDocs, resolveClient, trackCell, num,
  monthDays, currentMonth, EXIT, RUN_LOGS, OUT_DIR_REL
};
