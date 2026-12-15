#!/usr/bin/env node
'use strict';
/*
 * check_links.js —— 「站内链接巡检」＋「台账旧链接对账」的一条命令（1210 立）。
 *
 * 为什么要有：这两件事 1210 之前都是手工做的，而且都在**改栏目之后**必然要做一遍——
 *   ① 示例企业F 1210 把 39 篇从「行业动态」迁到「选购知识」，旧 `/industry-trends/<id>.html` 39/39 变 404
 *      （PbootCMS 的详情 URL 目录段就是栏目目录，改栏目必然改 URL，无自动跳转）；
 *   ② 站内正文里还按旧地址互链（盘点当天实测 35 条内链、分布在 25 个页面），台账文档里也还留着旧链接；
 *   ③ 复查只能逐条点开浏览器看状态码。这种活每迁一次栏、每扩写一批稿就要来一遍，靠人记＝必然漏。
 *   本工具把它固化成**只读巡检**：抓页面 → 收站内链 → 逐个判状态码 → 落 JSON/CSV，
 *   并把「台账里指向已迁文章的旧链接」与「该换成哪个新地址」一起点名到行。
 *
 * 四条硬线（改代码前先读）：
 *   1) **只读**：本脚本不写站点、不改任何台账/文章文件，唯一落点是 `临时文件/链接巡检/<YYYYMMDD>/`。
 *      另一个会话正在回写文章时也可以放心跑——它只读那些 .md，不会碰它们一根手指。
 *   2) **限流写死上限**：并发 ≤3、单请求 15s 超时、相邻请求最小间隔 ≥ `fetch.delayMs`（全局闸门）。
 *      配置里写 50 也会被 `HARD_CAP` 收回到 3（自有站的巡检不是压测；判据由 test-check-links.js 钉住）。
 *   3) **映射不抄第二份**：旧→新地址的唯一正本＝盘点文档第六节的表格，运行时解析（见 lib/doc-links.js）。
 *      解析出 0 行＝数据源问题判 3，**绝不静默当成「没有旧链」**（那正是最骗人的一种绿）。
 *   4) **抓不到页面要说出口**：一个栏目页都没抓到 ⇒ 退 3（网络/域名/UA 被拦），不印「0 断链」。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\check_links.js --scope ledger
 *   runtime\node\node.exe publish-pipeline\scripts\check_links.js --scope site --column industry-trends
 *   runtime\node\node.exe publish-pipeline\scripts\check_links.js --scope all --verify --verify-limit 20
 *   通用：--site example_f --base <url> --max-pages N --limit N --no-detail --concurrency N --timeout N
 *         --out <dir> --date YYYYMMDD --mapping <file> --root <dir> --config <file> --json --quiet --dry-run
 * 配置：publish-pipeline/config/link-inspection.json（栏目、限流、扫描面、映射位都在这里）
 * 退出码：0=无红 / 1=发现红（站内 404·5xx·超时，或台账里存在指向已迁文章的旧链接）
 *         2=用法或前置校验拒绝（没跑成）/ 3=数据源不可读（栏目页全抓不到、映射表解析 0 行、扫描根读不到）
 * 说明文档：规范/发布管线运维.md「链接巡检与月度汇总（1210 立）」节
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const dl = require('../lib/doc-links');
const { ws, WS_ROOT } = require('../lib/wsroot');

const EXIT = { OK: 0, RED: 1, USAGE: 2, DATA: 3 };
const HARD_CAP = { concurrency: 3, timeoutMs: 15000, delayMs: 50 };
const CONFIG_REL = 'publish-pipeline/config/link-inspection.json';
const BODY_CAP = 400 * 1024;            // 只读前 400KB 就够解析链接，详情页再大也不往内存里灌
const SOURCE_PAGE_CAP = 5;              // 每条断链最多记几个来源页（再多只是把行撑肥）

/* ------------------------------ 参数 ------------------------------ */

function parseArgs(argv) {
  const o = { scope: null, site: null, base: null, columns: [], maxPages: null, limit: 0, detail: null,
    concurrency: null, timeout: null, delay: null, verify: false, verifyLimit: 20, out: null, date: null,
    mapping: null, root: WS_ROOT, config: null, json: false, quiet: false, dryRun: false, help: false };
  const need = (v, flag) => { if (v === undefined) throw new Error(`${flag} 缺值`); return v; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--scope') o.scope = need(argv[++i], a);
    else if (a === '--site') o.site = need(argv[++i], a);
    else if (a === '--base') o.base = need(argv[++i], a);
    else if (a === '--column') o.columns.push(need(argv[++i], a));
    else if (a === '--max-pages') o.maxPages = Number(need(a, a));
    else if (a === '--limit') o.limit = Number(need(argv[++i], a));
    else if (a === '--no-detail') o.detail = false;
    else if (a === '--detail') o.detail = true;
    else if (a === '--concurrency') o.concurrency = Number(need(argv[++i], a));
    else if (a === '--timeout') o.timeout = Number(need(argv[++i], a));
    else if (a === '--delay') o.delay = Number(need(argv[++i], a));
    else if (a === '--verify') o.verify = true;
    else if (a === '--verify-limit') o.verifyLimit = Number(need(argv[++i], a));
    else if (a === '--out') o.out = need(argv[++i], a);
    else if (a === '--date') o.date = need(argv[++i], a);
    else if (a === '--mapping') o.mapping = need(argv[++i], a);
    else if (a === '--scan') { o.roots = o.roots || []; o.roots.push(need(argv[++i], a)); }
    else if (a === '--root') o.root = path.resolve(need(argv[++i], a));
    else if (a === '--config') o.config = need(argv[++i], a);
    else if (a === '--json') o.json = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('未知参数：' + a);
  }
  if (o.help) return o;
  if (!['site', 'ledger', 'all'].includes(o.scope)) throw new Error('--scope 只能是 site / ledger / all');
  if (Number.isFinite(o.concurrency) && o.concurrency < 1) throw new Error('--concurrency 要 ≥1');
  if (Number.isFinite(o.maxPages) && o.maxPages < 1) throw new Error('--max-pages 要 ≥1');
  return o;
}

function loadConfig(root, file) {
  const p = file ? (path.isAbsolute(file) ? file : path.join(root, file)) : path.join(root, CONFIG_REL);
  const raw = fs.readFileSync(p, 'utf8');
  const cfg = JSON.parse(raw);
  if (!cfg || typeof cfg !== 'object' || !cfg.sites) throw new Error(`${p} 里没有 sites 段`);
  cfg.__file = p;
  return cfg;
}

/** 限流参数收口：配置/命令行给多大都不许超过 HARD_CAP（硬线 2）。 */
function fetchOpts(cfg, o) {
  const f = cfg.fetch || {};
  const conc = Math.min(HARD_CAP.concurrency, Math.max(1, o.concurrency || f.concurrency || 3));
  const timeout = Math.min(HARD_CAP.timeoutMs, Math.max(1000, o.timeout || f.timeoutMs || 15000));
  const delay = Math.max(HARD_CAP.delayMs, o.delay == null ? (f.delayMs == null ? 120 : f.delayMs) : o.delay);
  return { concurrency: conc, timeoutMs: timeout, delayMs: delay, maxRedirects: f.maxRedirects || 3, userAgent: f.userAgent || 'Mozilla/5.0 (compatible; PublishCenterLinkCheck/1.0)' };
}

/* ------------------------------ 抓取（带全局限速闸门） ------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rawRequest(url, fo) {
  return new Promise((resolve) => {
    const u = dl.parseUrl(url);
    if (!u || !/^https?$/.test(u.scheme)) return resolve({ status: 0, error: 'BAD_SCHEME' });
    const mod = u.scheme === 'https' ? https : http;
    let settled = false, timedOut = false;
    // 超时后 Node 会同时抛 res 的 error/aborted 与 req 的 error，**谁先到不确定**（夹具实测两种都出现过）。
    // 所以统一在这里把 timedOut 折进结果：一旦超时，verdict 必是 timeout，不会被抢跑的 res 事件记成「200 + 其它错」。
    const done = (r) => { if (settled) return; settled = true; resolve(Object.assign({}, r, { error: timedOut ? 'TIMEOUT' : (r.error || null) })); };
    let req;
    try {
      req = mod.request(url, {
        method: 'GET',
        headers: { 'user-agent': fo.userAgent, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
      }, (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          bytes += c.length;
          if (bytes <= BODY_CAP) chunks.push(c);
          if (bytes > 4 * BODY_CAP) { try { res.destroy(); } catch (e) { } }
        });
        res.on('end', () => done({ status: res.statusCode, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8'), bytes }));
        res.on('error', (e) => done({ status: res.statusCode || 0, headers: res.headers || {}, body: '', error: e.code || e.message || 'STREAM-ERROR' }));
        res.resume();
      });
    } catch (e) { return done({ status: 0, error: e.code || e.message }); }
    req.setTimeout(fo.timeoutMs, () => { timedOut = true; try { req.destroy(new Error('TIMEOUT')); } catch (e) { } });
    req.on('error', (e) => done({ status: 0, error: (e && (e.code === 'ETIMEDOUT' ? 'TIMEOUT' : (e.code || e.message))) || 'REQ-ERROR' }));
    try { req.end(); } catch (e) { done({ status: 0, error: e.code || e.message }); }
  });
}

/** 跟随重定向（最多 maxRedirects 跳），把链路记下来——3xx 本身不算断链，但 3xx 指到 404 要能看出来。 */
async function fetchUrl(url, fo) {
  const chain = [];
  let cur = url, last = { status: 0, error: 'NO-ATTEMPT' };
  for (let hop = 0; hop <= fo.maxRedirects; hop++) {
    const t0 = Date.now();
    last = await rawRequest(cur, fo);
    last.ms = Date.now() - t0;
    last.at = url;
    chain.push(`${last.status || 'ERR'} ${cur}`);
    const loc = last.headers && last.headers.location;
    if ([301, 302, 303, 307, 308].includes(last.status) && loc) {
      cur = dl.resolveHref(loc, cur);
      continue;
    }
    break;
  }
  return { status: last.status || 0, ms: last.ms, error: last.error || null, finalUrl: cur, chain, body: last.body || '' };
}

/** 并发池 + 全局最小间隔闸门。返回 stats 让测试能断言「并发真的没超、间隔真的没塌」。 */
function createRunner(fo) {
  let nextAt = 0, active = 0;
  const stats = { maxActive: 0, requests: 0, starts: [], minGapMs: null };
  // 闸门串行排队：按「真实启动时刻」推进 nextAt。只调度不排队时，两个 lane 可能因调度抖动
  // 交换启动顺序，实测最小间隔会抖到 39–44ms（低于 50ms 下限）。
  let gateChain = Promise.resolve();
  const gate = () => {
    const run = gateChain.then(async () => {
      const now = Date.now();
      const at = Math.max(now, nextAt);
      if (at > now) {
        await sleep(at - now);
        while (Date.now() < at) await sleep(1);
      }
      const startedAt = Date.now();
      nextAt = startedAt + fo.delayMs;
      stats.starts.push(startedAt);
      if (stats.starts.length > 1) {
        const gap = stats.starts[stats.starts.length - 1] - stats.starts[stats.starts.length - 2];
        stats.minGapMs = stats.minGapMs == null ? gap : Math.min(stats.minGapMs, gap);
      }
      if (stats.starts.length > 200) stats.starts.splice(0, stats.starts.length - 200);
    });
    gateChain = run.catch(() => {});
    return run;
  };
  const statsWithoutClock = () => ({ maxActive: stats.maxActive, requests: stats.requests, minGapMs: stats.minGapMs });
  return {
    stats: statsWithoutClock,
    async run(items, worker) {
      let i = 0;
      const lanes = Math.max(1, Math.min(fo.concurrency, items.length));
      const loops = [];
      for (let k = 0; k < lanes; k++) {
        loops.push((async () => {
          active++; stats.maxActive = Math.max(stats.maxActive, active);
          for (;;) {
            const idx = i++;
            if (idx >= items.length) { active--; return; }
            await gate();
            stats.requests++;
            await worker(items[idx], idx);
          }
        })());
      }
      await Promise.all(loops);
    }
  };
}

/* ------------------------------ scope=site ------------------------------ */

function columnPageUrl(site, slug, page) {
  const base = String(site.base).replace(/\/+$/, '');
  if (page <= 1) return base + (site.firstPagePattern || '/{column}/').replace('{column}', slug);
  return base + (site.pagePattern || '/{column}_{page}/').replace('{column}', slug).replace('{page}', String(page));
}

function internalHrefs(html, pageUrl, host) {
  const out = new Map();                   // key -> 原始绝对地址（键只用于去重，抓的时候一律用原地址）
  for (const h of dl.parseHrefs(html)) {
    const abs = dl.resolveHref(h, pageUrl);
    const p = dl.parseUrl(abs);
    if (!p || p.host !== String(host).toLowerCase()) continue;
    if (/\.(css|js|png|jpe?g|webp|gif|ico|svg|woff2?|ttf|map)(\?|$)/i.test(p.path)) continue;   // 资源不是「站内链接」
    const key = dl.urlKey(abs);
    if (!out.has(key)) out.set(key, abs);
  }
  return out;
}

const DETAIL_RE = /\/[a-z0-9-]+\/(\d+)\.html?$/i;

async function crawlSite(site, cfg, o, fo, mapping) {
  const host = String(site.host || dl.parseUrl(site.base).host).toLowerCase();
  const rows = new Map();                 // key -> row
  const urlOf = new Map();                // key -> 原始地址
  const refs = new Map();                 // key -> Set(sourceKey)
  const maxPages = o.maxPages || site.maxPages || 12;
  const wantDetail = o.detail == null ? site.detail !== false : o.detail;
  const columns = (o.columns && o.columns.length) ? o.columns.filter((c) => site.columns.includes(c)) : site.columns.slice();
  if (!columns.length) return { error: `--column 与配置里的栏目没有交集（配置栏目：${site.columns.join(', ')}）`, rows: [], red: [], stats: null, pages: 0, links: 0 };

  const remember = (url, r, kind) => {
    const key = dl.urlKey(url);
    if (!urlOf.has(key)) urlOf.set(key, url);
    if (!rows.has(key)) rows.set(key, { url, key, kind, status: r.status, ms: r.ms, error: r.error, finalUrl: r.finalUrl, chain: (r.chain || []).length > 1 ? r.chain.join(' -> ') : '', inbound: 0 });
    return key;
  };
  const addRef = (targetKey, sourceKey) => {
    if (!refs.has(targetKey)) refs.set(targetKey, new Set());
    refs.get(targetKey).add(sourceKey);
  };
  const collectHrefs = (html, pageUrl) => {
    const map = internalHrefs(html, pageUrl, host);
    for (const [k, u] of map) if (!urlOf.has(k)) urlOf.set(k, u);
    return map;
  };

  const runner = createRunner(fo);
  const pageKeys = new Set();             // 读过正文的页面
  const seenDetail = new Set();

  // 第一段：栏目分页（顺序抓——分页停判依赖上一页结果，不并发）。
  for (const slug of columns) {
    const colSeen = new Set();
    for (let page = 1; page <= maxPages; page++) {
      const url = columnPageUrl(site, slug, page);
      const r = await fetchUrl(url, fo);
      const key = remember(url, r, page === 1 ? 'column' : 'column-page');
      if (r.status !== 200) break;
      pageKeys.add(key);
      const hrefs = collectHrefs(r.body, url);
      const detail = [...hrefs.keys()].filter((h) => DETAIL_RE.test(h));
      const before = colSeen.size;
      for (const d of detail) { colSeen.add(d); seenDetail.add(d); }
      for (const h of hrefs.keys()) addRef(h, key);
      if (colSeen.size === before) break; // 这一页没有新详情条目＝到底了（PbootCMS 忽略分页参数时会重复给同一页）
    }
  }

  // 第二段：详情页正文里的内链（1210 那 35 条断链就藏在详情页正文，只扫栏目页永远看不见）。
  const detailUrls = [...seenDetail];
  if (wantDetail && detailUrls.length) {
    const list = o.limit > 0 ? detailUrls.slice(0, o.limit) : detailUrls;
    await runner.run(list, async (key) => {
      const url = urlOf.get(key) || key;
      const r = await fetchUrl(url, fo);
      const k = remember(url, r, 'detail');
      if (r.status === 200) {
        pageKeys.add(k);
        const hrefs = collectHrefs(r.body, url);
        for (const h of hrefs.keys()) addRef(h, k);
      }
    });
  }

  // 第三段：把「被引用但没抓过」的站内链补齐。
  const todo = [...refs.keys()].filter((k) => !rows.has(k));
  const capped = o.limit > 0 ? todo.slice(0, o.limit) : todo;
  if (capped.length) {
    await runner.run(capped, async (key) => {
      const url = urlOf.get(key) || key;
      const r = await fetchUrl(url, fo);
      remember(url, r, 'link');
    });
  }

  // 汇总：入链数与来源页写回、按判据分档、与迁移映射对账。
  for (const [k, set] of refs) if (rows.has(k)) rows.get(k).inbound = set.size;
  const srcIndex = new Map();
  for (const [target, sources] of refs) {
    const arr = [...sources].slice(0, SOURCE_PAGE_CAP).map((sk) => urlOf.get(sk) || sk);
    srcIndex.set(target, arr);
  }
  const list = [...rows.values()].map((r) => {
    const p = dl.parseUrl(r.url) || {};
    r.host = p.host; r.path = p.path;
    r.sourcePages = (srcIndex.get(r.key) || []).join(' ');
    if (mapping && mapping.byId) {
      const m = new RegExp('^/' + mapping.oldDir + '/(\\d+)\\.html$', 'i').exec(r.path || '');
      if (m && mapping.byId.get(m[1])) { r.migrated = true; r.id = m[1]; r.suggest = mapping.byId.get(m[1]).newUrl; }
    }
    r.verdict = r.error === 'TIMEOUT' ? 'timeout' : r.error ? 'error' : r.status >= 500 ? 'server' : r.status === 404 ? 'not-found' : r.status >= 400 ? 'client' : r.status >= 300 ? 'redirect' : 'ok';
    return r;
  });
  const red = list.filter((r) => ['timeout', 'error', 'server', 'not-found', 'client'].includes(r.verdict));
  // ⚠ 只把**抓成功**（200）的页面算进 pages：连接被拒/超时的栏目页也进了 rows，
  //   拿 rows 数量判「有没有抓到」会把整站打不开误报成业务红（退 1）而不是数据源红（退 3）。
  const fetchedPages = list.filter((r) => ['column', 'column-page', 'detail'].includes(r.kind) && r.status === 200);
  return {
    error: fetchedPages.length ? null : '一个栏目页都没抓到（网络/域名/UA 被拦？），本次不给「无断链」结论',
    host, columns, pages: fetchedPages.length, links: list.length, rows: list, red,
    oldLinks: list.filter((r) => r.migrated),
    stats: runner.stats()
  };
}

/* ------------------------------ scope=ledger ------------------------------ */

function auditLedger(cfg, o) {
  const L = cfg.ledger || {};
  const siteKey = L.site || 'ouyasi';
  const site = (cfg.sites || {})[siteKey] || {};
  const mapping = dl.readMigrationMapping({
    root: o.root, file: o.mapping || L.mappingDoc,
    oldDir: o.oldDir || L.oldDir || 'industry-trends',
    newDir: o.newDir || L.newDir || 'purchase-knowledge',
    expectCount: Number.isFinite(L.expectCount) ? L.expectCount : undefined
  });
  const findings = new Map();              // 键＝文件|URL：一个文件里同一旧链出现多次只列一行，hits 记次数（改起来才知道要改几处）
  const urls = new Map();                  // key -> {url, kind, hits, files:Set, hosts}
  let filesScanned = 0, filesSkipped = 0, readErrors = 0;
  const roots = [];
  for (const rel of (o.roots || L.roots || ['产物库/文档'])) {
    const abs = path.isAbsolute(rel) ? rel : path.join(o.root, rel);
    const w = dl.walkTextFiles(abs, {
      exts: L.exts, skipDirs: L.skipDirs, archiveHints: L.archiveHints,
      maxFileBytes: L.maxFileBytes, maxFiles: L.maxFiles
    });
    if (w.error) roots.push({ rel, files: 0, skipped: 0, error: w.error });
    else roots.push({ rel, files: w.files.length, skipped: w.skipped, error: null });
    filesSkipped += w.skipped;
    for (const f of w.files) {
      let text = '';
      try { text = fs.readFileSync(f.path, 'utf8'); } catch (e) { readErrors++; continue; }
      filesScanned++;
      for (const { url, line } of dl.extractUrls(text)) {
        const cls = dl.classifySiteUrl(url, mapping, site.host);
        const key = dl.urlKey(url);
        if (!urls.has(key)) urls.set(key, { url, key, kind: cls.kind, host: cls.host, hits: 0, files: new Set(), id: cls.id || '', suggest: cls.suggest || '', title: cls.title || '' });
        const rec = urls.get(key);
        rec.hits++; rec.files.add(f.rel);
        if (cls.kind === 'migrated-old') {
          // 映射正本自己那份表也含旧 URL（第四节全量清单/第六节迁移记录）——那是**留痕**不是待修引用，
          // 混在红里会让巡检天天判红、也就没人看了。单列 zone='source'，头条数字与退码只数可动的。
          // ⚠ 比对用绝对路径：walkTextFiles 给的 rel 是**相对扫描根**（产物库/文档），与相对工作空间根的映射文档路径不同基。
          const zone = path.resolve(f.path) === path.resolve(mapping.doc) ? 'source' : f.zone;
          const fk = `${f.rel}|${key}`;
          const cur = findings.get(fk);
          if (cur) cur.hits++;
          else findings.set(fk, { file: f.rel, line, url, id: cls.id, suggest: cls.suggest, title: cls.title, zone, kind: cls.kind, hits: 1 });
        }
      }
    }
  }
  const byKind = {};
  for (const r of urls.values()) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  const hitIds = new Set([...findings.values()].map((f) => f.id));
  const list = [...findings.values()];
  const actionable = list.filter((f) => f.zone !== 'source');
  return {
    roots, mapping, filesScanned, filesSkipped, readErrors,
    uniqueUrls: urls.size, byKind, findings: list,
    actionable: actionable.length, recordOnly: list.length - actionable.length,
    affectedFiles: new Set(actionable.map((f) => f.file)).size,
    unmovedOldLinks: [...urls.values()].filter((u) => u.kind === 'old-dir-other').map((u) => u.url),
    notReferenced: [...mapping.byId.keys()].filter((id) => !hitIds.has(id))
  };
}

/** 台账旧链的线上确认（可选，`--verify`）：旧址该 404、新址该 200。只数唯一 URL，且受 --verify-limit 夹住。 */
async function verifyLedger(audit, cfg, o, fo) {
  const uniq = new Map();
  // 映射正本自己那份留痕不上线验（39 条白跑，且旧址在文档里是「历史记录」而不是待修引用）。
  for (const f of (audit.findings || [])) if (f.zone !== 'source' && !uniq.has(f.url)) uniq.set(f.url, f);
  const pairs = [...uniq.values()].slice(0, Math.max(0, o.verifyLimit | 0)).flatMap((f) => [
    { url: f.url, expect: 'dead', role: 'old' }, { url: f.suggest, expect: 'live', role: 'new' }
  ]);
  const runner = createRunner(fo);
  const rows = [];
  await runner.run(pairs, async (it) => {
    const r = await fetchUrl(it.url, fo);
    const ok = it.expect === 'dead' ? (r.status === 404 || r.status >= 400) : r.status === 200;
    rows.push({ url: it.url, role: it.role, expect: it.expect, status: r.status, ms: r.ms, error: r.error, ok, verdict: r.error === 'TIMEOUT' ? 'timeout' : String(r.status) });
  });
  return { checked: rows.length, rows, bad: rows.filter((r) => !r.ok), timeout: rows.filter((r) => r.verdict === 'timeout'), stats: runner.stats() };
}

/* ------------------------------ 落盘与呈现 ------------------------------ */

function stamp(o) {
  if (o.date) {
    if (!/^\d{8}$/.test(o.date)) throw new Error('--date 要 YYYYMMDD');
    return o.date;
  }
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function siteCsvRows(siteRes) {
  return (siteRes.rows || []).map((r) => ({
    url: r.url, kind: r.kind, status: r.status, verdict: r.verdict, ms: r.ms, error: r.error || '',
    chain: r.chain, inbound: r.inbound, sourcePages: r.sourcePages, host: r.host, path: r.path,
    migrated: r.migrated ? 'yes' : '', id: r.id || '', suggest: r.suggest || ''
  }));
}
const SITE_COLS = ['url', 'kind', 'status', 'verdict', 'ms', 'error', 'chain', 'inbound', 'sourcePages', 'migrated', 'id', 'suggest', 'host', 'path'];
const LEDGER_COLS = ['file', 'line', 'url', 'id', 'suggest', 'title', 'zone', 'kind'];

function writeOutputs(dir, day, payload) {
  const files = {};
  fs.mkdirSync(dir, { recursive: true });
  // 每份 JSON 都自带信封（schema/时刻/配置/限流），单独拎一份出来也读得懂它是什么时候、按哪套限流跑的。
  const env = { schema: payload.schema, generatedAt: payload.generatedAt, scope: payload.scope, config: payload.config, fetch: payload.fetch, day };
  if (payload.site) {
    files.siteJson = path.join(dir, `链接巡检-site-${day}.json`);
    fs.writeFileSync(files.siteJson, JSON.stringify({ ...env, site: payload.site }, null, 2), 'utf8');
    files.siteCsv = path.join(dir, `链接巡检-site-${day}.csv`);
    dl.writeCsv(files.siteCsv, SITE_COLS, siteCsvRows(payload.site));
  }
  if (payload.ledger) {
    files.ledgerJson = path.join(dir, `链接巡检-ledger-${day}.json`);
    fs.writeFileSync(files.ledgerJson, JSON.stringify({ ...env, ledger: payload.ledger }, null, 2), 'utf8');
    files.ledgerCsv = path.join(dir, `链接巡检-ledger-${day}.csv`);
    dl.writeCsv(files.ledgerCsv, LEDGER_COLS, payload.ledger.findings);
    if (payload.ledger.verify) {
      files.verifyCsv = path.join(dir, `链接巡检-verify-${day}.csv`);
      dl.writeCsv(files.verifyCsv, ['url', 'role', 'expect', 'status', 'verdict', 'ms', 'error', 'ok'], payload.ledger.verify.rows);
    }
  }
  return files;
}

function summarizeSite(s) {
  if (!s) return '';
  const by = s.verdicts || {};
  return `SITE ${s.siteLabel}｜栏目 ${(s.columns || []).length} 个·抓到页面 ${s.pages}｜站内链去重 ${s.links}｜`
    + `2xx ${by.ok || 0}·3xx ${by.redirect || 0}·404 ${by['not-found'] || 0}·4xx其他 ${by.client || 0}·5xx ${by.server || 0}·超时 ${by.timeout || 0}·错 ${by.error || 0}`
    + `｜并发峰值 ${s.stats ? s.stats.maxActive : '?'}·最小间隔 ${s.stats ? s.stats.minGapMs : '?'}ms`
    + (s.error ? `｜⚠ ${s.error}` : '');
}

function summarizeLedger(l) {
  if (!l) return '';
  const v = l.verify ? `｜已验 ${l.verify.checked} 条（旧址未死 ${l.verify.bad.length ? l.verify.bad.length : 0}·超时 ${l.verify.timeout.length}）` : '';
  return `LEDGER ${(l.roots || []).map((r) => r.rel).join(',')}｜文件 ${l.filesScanned}（跳过 ${l.filesSkipped}）｜URL 去重 ${l.uniqueUrls}`
    + `｜旧链 ${l.actionable} 条待修 / ${l.affectedFiles} 个文件 / ${new Set(l.findings.filter((f) => f.zone !== 'source').map((f) => f.id)).size} 篇已迁文章（映射 ${l.mapping.count} 篇）`
    + (l.recordOnly ? `｜另有 ${l.recordOnly} 条在映射正本里属留痕，不判红` : '') + v
    + (l.mapping.errors.length ? `｜⚠ 映射：${l.mapping.errors.join('；')}` : '');
}

/* ------------------------------ 主流程 ------------------------------ */

async function run(argv) {
  let o;
  try { o = parseArgs(argv); } catch (e) { console.error('参数错：' + e.message); return EXIT.USAGE; }
  if (o.help) {
    console.log('用法：check_links.js --scope site|ledger|all [--site example_f] [--column <slug>]... [--max-pages N] [--limit N] [--detail|--no-detail]');
    console.log('      [--verify [--verify-limit N]] [--concurrency ≤3] [--timeout ≤15000] [--out 目录] [--date YYYYMMDD] [--json|--quiet|--dry-run]');
    console.log('退码 0＝无红；1＝有断链/超时或台账存在旧链接（业务）；2＝用法；3＝数据源不可读（映射表解析不出、栏目页全抓不到）。');
    return EXIT.OK;
  }
  let cfg;
  try { cfg = loadConfig(o.root, o.config); } catch (e) { console.error(`配置读不到（${CONFIG_REL}）：${e.message}`); return EXIT.DATA; }
  const fo = fetchOpts(cfg, o);

  const siteKey = o.site || cfg.ledger.site || 'ouyasi';
  const site = (cfg.sites || {})[siteKey];
  if ((o.scope === 'site' || o.scope === 'all') && !site) { console.error(`配置里没有站点「${siteKey}」`); return EXIT.USAGE; }
  if (o.scope === 'site' || o.scope === 'all') {
    if (!/^https?:\/\//i.test(o.base || site.base || '')) { console.error('站点 base 不是 http(s) 地址'); return EXIT.USAGE; }
    if (o.base) site.base = o.base;
    if (!site.host) site.host = (dl.parseUrl(site.base) || {}).host;
    if (o.columns && o.columns.length && !o.columns.every((c) => site.columns.includes(c))) {
      console.error(`--column 里有配置未登记的栏目：${o.columns.filter((c) => !site.columns.includes(c)).join(', ')}`); return EXIT.USAGE;
    }
  }

  const outDir = path.resolve(o.out || path.join(o.root, cfg.outDir || '临时文件/链接巡检'), stamp(o));
  const payload = { schema: 1, generatedAt: new Date().toISOString(), scope: o.scope, config: cfg.__file, fetch: fo };

  const lines = [];
  let code = EXIT.OK;

  if (o.scope === 'site' || o.scope === 'all') {
    if (o.dryRun) {
      lines.push(`SITE ${site.label}｜dry-run：将抓 ${o.columns.length ? o.columns.length : site.columns.length} 个栏目的分页与详情页，并发 ${fo.concurrency}·超时 ${fo.timeoutMs}ms·间隔 ${fo.delayMs}ms`);
    } else {
      // 迁移映射对站点侧也要用：站内正文里仍指向旧地址的链接，只有对上映射才知道「这是迁走的 39 篇之一」。
      let mapping = null;
      try { mapping = dl.readMigrationMapping({ root: o.root, file: o.mapping || cfg.ledger.mappingDoc, oldDir: cfg.ledger.oldDir, newDir: cfg.ledger.newDir }); } catch (e) { mapping = null; }
      const s = await crawlSite(site, cfg, o, fo, mapping && mapping.count ? mapping : null);
      const verdicts = {};
      for (const r of s.rows) verdicts[r.verdict] = (verdicts[r.verdict] || 0) + 1;
      s.siteLabel = site.label; s.site = siteKey; s.verdicts = verdicts;
      s.broken = s.red.filter((r) => ['not-found', 'server', 'client'].includes(r.verdict));
      payload.site = s;
      lines.push(summarizeSite(s) + (s.oldLinks && s.oldLinks.length ? `｜站内仍指向已迁篇目的旧链 ${s.oldLinks.length} 条` : ''));
      if (s.error) code = Math.max(code, EXIT.DATA);
      else if (s.red.length || (s.oldLinks && s.oldLinks.length)) code = Math.max(code, EXIT.RED);
      if (!o.quiet) {
        for (const r of s.red.slice(0, 15)) console.log(`  ✗ ${r.verdict} ${r.url}${r.inbound ? `（被 ${r.inbound} 页引用）` : ''}${r.error ? ' ' + r.error : ''}`);
        if (s.red.length > 15) console.log(`  … 其余 ${s.red.length - 15} 条见 CSV`);
      }
    }
  }

  if (o.scope === 'ledger' || o.scope === 'all') {
    if (o.dryRun) {
      lines.push(`LEDGER dry-run：扫描根 ${(o.roots || cfg.ledger.roots).join(', ')}，映射正本 ${o.mapping || cfg.ledger.mappingDoc}`);
    } else {
      const l = auditLedger(cfg, o);
      if (o.verify) l.verify = await verifyLedger(l, cfg, o, fo);
      payload.ledger = l;
      lines.push(summarizeLedger(l));
      if (!l.filesScanned || l.mapping.count === 0) code = Math.max(code, EXIT.DATA);
      else if (l.actionable || (l.verify && (l.verify.bad.length || l.verify.timeout.length))) code = Math.max(code, EXIT.RED);
      if (!o.quiet) {
        const perFile = new Map();
        for (const f of l.findings) {
          if (f.zone === 'source') continue;                       // 映射正本那一份是留痕，不占红位
          perFile.set(f.file, (perFile.get(f.file) || 0) + 1);
        }
        for (const [file, n] of [...perFile.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ✗ ${file}｜旧链 ${n} 条`);
        if (perFile.size > 12) console.log(`  … 其余 ${perFile.size - 12} 个文件见 CSV`);
        if (l.verify && l.verify.bad.length) for (const b of l.verify.bad.slice(0, 10)) console.log(`  ! 验链不符预期 ${b.role} ${b.url} → ${b.verdict}`);
      }
    }
  }

  if (!o.quiet) lines.forEach((l) => console.log(l));
  if (o.json) console.log(JSON.stringify(payload, null, 2));
  if (!o.dryRun) {
    const files = writeOutputs(outDir, stamp(o), payload);
    payload.outputs = files;
    console.log(`LINK-CHECK ${code === EXIT.OK ? 'OK' : code === EXIT.DATA ? '数据源问题' : '判红'}｜落盘 ${Object.values(files).map((f) => path.relative(o.root, f).split(path.sep).join('/')).join('、') || '（无输出文件）'}`);
  } else {
    console.log(`LINK-CHECK dry-run｜退码 ${code}`);
  }
  return code;
}

if (require.main === module) {
  run(process.argv.slice(2)).then((c) => process.exit(c)).catch((e) => { console.error('巡检异常终止：' + (e && e.stack || e)); process.exit(EXIT.DATA); });
}

module.exports = { run, parseArgs, loadConfig, fetchOpts, rawRequest, fetchUrl, createRunner, crawlSite, auditLedger, verifyLedger, summarizeSite, summarizeLedger, columnPageUrl, internalHrefs, writeOutputs, stamp, EXIT, HARD_CAP, CONFIG_REL, SITE_COLS, LEDGER_COLS };
