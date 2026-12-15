#!/usr/bin/env node
// sohu_index_probe.js —— 搜狐号「收录」探针：把「发出去有没有被搜索引擎吃掉」变成可复测的数字。
//
// 为什么需要它（1123 用户定：搜狐按收录导向做）：
//   这条线一直只看「阅读量」，而阅读量受账号权重/推荐影响，跟收录是两件事。11-17 之后单篇阅读掉到
//   个位数，但文章页本身是好的（HTTP 200、无 noindex、canonical 自指、正文服务端渲染）——也就是说
//   推荐被压不等于抓取被挡，**收录得单独量**。没有台账时，标题/首段怎么改都只是猜。
//
// 判定口径（1123 实测过，不是抄文档）：
//   · 页面层：抓 https://www.sohu.com/a/<id>_<acc> 一次，记 HTTP、robots(noindex)、canonical、<title>、description、正文长度。
//   · Bing：查 site:sohu.com/a/<id>_<acc>，结果 HTML 里出现完整 URL ⇒ 收录（Bing 结果直链，可原样匹配）。
//   · Baidu：**site: 不支持路径**——查 site:sohu.com/a/<id> 永远「未找到相关结果」（1123 实测，别再用）。
//     正确做法是两条：① 带引号查完整 URL，结果里出现「访问 www.sohu.com/a/...」即收录；
//     ② 退一步查 site:sohu.com "<标题片段>"，结果标题命中即收录（搜狐会把标题里的：，改成 :,，匹配前先归一化）。
//     百度对裸请求反爬（返回 227/2649 字节验证页），所以百度检查**必须走真实浏览器**（--baidu，连 9536 实例）。
//   · Sogou/360 暂不纳入：结果链接是跳转壳，URL 不可见，判定会假阴性。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\sohu_index_probe.js 示例企业D
//   … --limit 10                     # 只看最近 10 篇
//   … --since 2026-11-01             # 按发布日筛
//   … --baidu                        # 加查百度（需要该企业 sohu 实例在线：open-platform.js <企业> sohu）
//   … --no-bing                      # 只查页面层
//   … --url https://www.sohu.com/a/1105247066_123016130   # 单篇复测（不看 progress.json）
//   … --json                         # stdout 只输出机器可读摘要（明细永远进 out/sohu-index.jsonl）
//
// 数据来源：publish-pipeline/progress.json 的 done 记录（键 企业:itemId:platform，值是发布时落的对外链接）。
//   好处是不用碰后台、不用开浏览器也不影响正在发布/人工查看的实例。
//
// 输出：publish-pipeline/out/sohu-index.jsonl（追加写，一行一次检查；摘要取每个 URL 的最新一条）。
//   ⚠ 这是运行状态目录，随本机走、不进包，瘦身不会动 out/ 以外的证据文件。
//
// ⚠ 本脚本只读：查页面用 HTTP，查百度时只开**自己那张**搜索页、读完即关，绝不碰实例里别人的页签
//   （所以没接 closeWorkPages —— 那会把用户正开着的后台页一起收掉，1113 用户定「窗口别关」）。
//   门禁白名单登记见 scripts/check-script-browser-cleanup.js 的同名条目。

const path = require('path');
const fs = require('fs');
const ROOT = path.dirname(path.dirname(__dirname));
const OUT_DIR = path.join(ROOT, 'publish-pipeline', 'out');
const PROGRESS = path.join(ROOT, 'publish-pipeline', 'progress.json');
const JSONL = path.join(OUT_DIR, 'sohu-index.jsonl');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/203.0.113.10 Safari/537.36';

const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const VALUE_FLAGS = new Set(['--limit', '--since', '--url', '--baidu-delay']);
const ENT = argv.find((a, i) => i > 0 && !a.startsWith('--') && !VALUE_FLAGS.has(argv[i - 1])) || '';
const LIMIT = parseInt(argOf('--limit', '0'), 10) || 0;
const SINCE = argOf('--since', '');
const SINGLE = argOf('--url', '');
const WANT_BAIDU = hasFlag('--baidu');
const WANT_BING = !hasFlag('--no-bing');
const AS_JSON = hasFlag('--json');
const BAIDU_DELAY = parseInt(argOf('--baidu-delay', '3500'), 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(msg) { (AS_JSON ? console.error : console.log)(msg); }

function parseUrl(url) {
  const m = String(url || '').match(/sohu\.com\/a\/(\d+)_(\d+)/);
  return m ? { id: m[1], acc: m[2] } : null;
}

// 归一化：搜狐/百度会把 ：，｜ 换成 :,| —— 匹配标题前两边都归一，别用原文硬比
function norm(s) {
  return String(s || '').toLowerCase().replace(/[\s，,：:｜|、；;·\-—_()（）【】\[\]「」"'“”]/g, '');
}

function pick(re, html) { const m = String(html || '').match(re); return m ? m[0] : ''; }
function pickTitle(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

// 搜狐会自动把 3 个正文标签拼到标题后面（"原标题_施工方_采样_风量"），取标题主体时要剥掉
function coreTitle(t) { return String(t || '').replace(/(_[^_]{1,12}){2,}$/, '').trim(); }
function titleFragment(t) {
  const core = coreTitle(t);
  const noBrand = core.replace(/^示例企业D[｜|:：]\s*/, '');
  return (noBrand || core).slice(0, 14);
}

async function fetchPage(url) {
  const t0 = Date.now();
  const rec = { url, http: 0, ms: 0, title: '', robots: '', noindex: null, canonical: '', canonicalOk: null, desc: '', textLen: 0, err: '' };
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(25000) });
    const html = await r.text();
    rec.http = r.status;
    rec.title = pickTitle(html);
    // 搜狐删稿不是 404 状态码，而是 200 + 一张「404,您访问的页面已经不存在!」页（软 404）——1123 实测 5 篇
    rec.gone = /404,您访问的页面已经不存在|页面已经不存在/i.test(rec.title) || /页面已经不存在/.test(html.slice(0, 30000));
    rec.robots = pick(/<meta[^>]+name=["']robots["'][^>]*>/i, html).slice(0, 200);
    rec.noindex = /noindex/i.test(rec.robots);
    const can = pick(/<link[^>]+rel=["']canonical["'][^>]*>/i, html);
    rec.canonical = (can.match(/href=["']([^"']+)["']/i) || [])[1] || '';
    rec.canonicalOk = rec.canonical ? norm(rec.canonical).includes(norm(url.replace(/^https?:\/\//, ''))) : null;
    rec.desc = pick(/<meta[^>]+name=["']description["'][^>]*>/i, html).slice(0, 400);
    const txt = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
    rec.textLen = txt.replace(/\s+/g, ' ').trim().length;
  } catch (e) {
    rec.err = e.name === 'TimeoutError' ? 'timeout' : (e.message || String(e));
  }
  rec.ms = Date.now() - t0;
  return rec;
}

function stripTags(s) { return String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(); }

async function checkBing(id, acc, pageTitle) {
  const q = 'site:sohu.com/a/' + id + '_' + acc;
  const u = 'https://www.bing.com/search?q=' + encodeURIComponent(q) + '&setlang=zh-CN&count=10';
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(u, { headers: { 'user-agent': UA, 'accept-language': 'zh-CN,zh;q=0.9' }, signal: AbortSignal.timeout(25000) });
      const html = await r.text();
      // ⚠ 绝不能用 html.includes(query) 判定：Bing 会把查询串回显在搜索框里，那是恒真的假阳性
      //   （1123 实测：68/68 全"收录"，结果块全是腾讯视频之类的无关结果）。只认结果块的 href/cite/标题。
      const blocks = html.split('class="b_algo"').slice(1);
      const items = blocks.map((b) => {
        const seg = b.slice(0, 6000);
        const href = (seg.match(/<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"/i) || [])[1] || '';
        const cite = stripTags((seg.match(/<cite[^>]*>([\s\S]*?)<\/cite>/i) || [])[1] || '');
        const title = stripTags((seg.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i) || [])[1] || '');
        return { href, cite, title };
      });
      const target = 'sohu.com/a/' + id + '_' + acc;
      const tn = norm(coreTitle(pageTitle || '')).slice(0, 12);
      const hit = items.some((it) => it.href.includes(target) || it.cite.includes(target)
        || (tn && it.cite.includes('sohu.com') && norm(it.title).includes(tn)));
      return { engine: 'bing', found: hit, http: r.status, results: items.length };
    } catch (e) {
      last = e.name === 'TimeoutError' ? 'timeout' : (e.message || String(e));
      if (attempt === 0) await sleep(2500);
    }
  }
  return { engine: 'bing', found: null, err: last };
}

// 百度：真实浏览器（裸请求被反爬）。只开自己一张页，读完关掉。
async function openBaidu(ent) {
  let pw;
  try { pw = require(path.join(ROOT, 'publish-pipeline', 'node_modules', 'playwright')); } catch (e) { return { err: 'playwright 不可用' }; }
  const { portFor } = require(path.join(ROOT, 'publish-pipeline', 'auth-manager', 'ports.js'));
  const port = portFor(ent || '示例企业D', 'sohu');
  let browser;
  try { browser = await pw.chromium.connectOverCDP('http://127.0.0.1:' + port); } catch (e) { return { err: '连不上 CDP ' + port + '（先跑 open-platform.js ' + (ent || '示例企业D') + ' sohu）' }; }
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  return { browser, ctx, page, port };
}

async function baiduSearch(page, query) {
  const u = 'https://www.baidu.com/s?wd=' + encodeURIComponent(query);
  await page.goto(u, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(1500);
  return page.evaluate(() => {
    const body = (document.body && document.body.innerText) || '';
    const titles = Array.from(document.querySelectorAll('#content_left .result h3, #content_left .c-container h3'))
      .map((h) => (h.innerText || '').replace(/\s+/g, ' ').trim());
    return { noResults: body.includes('未找到相关结果'), captcha: /安全验证|请输入验证码/.test(body), titles, body: body.slice(0, 4000) };
  }).catch(() => ({ noResults: false, captcha: false, titles: [], body: '' }));
}

async function checkBaidu(page, id, acc, pageTitle) {
  const url = 'https://www.sohu.com/a/' + id + '_' + acc;
  // ① 完整 URL（带引号）——百度收录时会给出「访问 www.sohu.com/a/...」这一条（标题在 h3 里）
  const r1 = await baiduSearch(page, '"' + url + '"');
  if (r1.captcha) return { engine: 'baidu', found: null, err: 'captcha' };
  const urlHit = !r1.noResults && r1.titles.some((t) => t.includes('sohu.com/a/' + id));
  if (urlHit) return { engine: 'baidu', found: true, via: 'url' };
  await sleep(BAIDU_DELAY);
  // ② 退回站内标题搜索（site: 只到域名层；百度 site: 不支持路径，已实测）
  const frag = titleFragment(pageTitle);
  if (!frag) return { engine: 'baidu', found: false, via: 'none' };
  const r2 = await baiduSearch(page, 'site:sohu.com "' + frag + '"');
  if (r2.captcha) return { engine: 'baidu', found: null, err: 'captcha' };
  const nf = norm(frag);
  const hit = !r2.noResults && r2.titles.some((t) => norm(t).includes(nf));
  return { engine: 'baidu', found: hit, via: hit ? 'title' : 'none', frag };
}

function readTargets() {
  if (SINGLE) {
    const p = parseUrl(SINGLE);
    if (!p) { console.error('URL 不像搜狐文章页：' + SINGLE); process.exit(2); }
    return [{ ent: ENT || '未知', itemId: '(single)', url: SINGLE, id: p.id, acc: p.acc, ts: 0 }];
  }
  let prog;
  try { prog = JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); } catch (e) { console.error('读 progress.json 失败：' + e.message); process.exit(2); }
  const out = [];
  for (const [k, v] of Object.entries(prog || {})) {
    const parts = k.split(':');
    if (parts[2] !== 'sohu') continue;
    if (ENT && parts[0] !== ENT) continue;
    if (!v || v.status !== 'done' || !v.url) continue;
    const p = parseUrl(v.url);
    if (!p) continue;
    if (SINCE && new Date(v.ts || 0) < new Date(SINCE + 'T00:00:00')) continue;
    out.push({ ent: parts[0], itemId: parts[1], url: v.url, id: p.id, acc: p.acc, ts: v.ts || 0 });
  }
  out.sort((a, b) => (hasFlag('--oldest') ? a.ts - b.ts : b.ts - a.ts));
  let known = new Map();
  if (hasFlag('--skip-known')) {
    try {
      const lines = fs.readFileSync(JSONL, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      for (const l of lines) {
        try { const r = JSON.parse(l); known.set(r.url, r); } catch (e) {}
      }
    } catch (e) {}
  }
  const targets = out.filter((t) => {
    if (!known.size) return true;
    const r = known.get(t.url);
    if (!r || !r.engines) return true;
    if (WANT_BAIDU && (!r.engines.baidu || r.engines.baidu.found === null || r.engines.baidu.found === undefined)) return true;
    if (WANT_BING && (!r.engines.bing || r.engines.bing.found === null || r.engines.bing.found === undefined)) return true;
    return false;
  });
  return LIMIT > 0 ? targets.slice(0, LIMIT) : targets;
}

function appendRecords(rows) {
  try { fs.mkdirSync(OUT_DIR, { recursive: true }); fs.appendFileSync(JSONL, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8'); }
  catch (e) { console.error('写 ' + JSONL + ' 失败：' + e.message); }
}

function printSummary(rows, targets) {
  const gone = rows.filter((r) => r.page && r.page.gone);
  const ok = rows.filter((r) => r.page && r.page.http === 200 && !r.page.noindex && !r.page.gone);
  const noindex = rows.filter((r) => r.page && r.page.noindex);
  const bad = rows.filter((r) => !r.page || r.page.http !== 200);
  const validUrls = new Set(ok.map((r) => r.url));
  const bing = rows.filter((r) => validUrls.has(r.url) && r.engines && r.engines.bing && r.engines.bing.found === true);
  const bingUnknown = rows.filter((r) => validUrls.has(r.url) && r.engines && r.engines.bing && r.engines.bing.found === null);
  const bd = rows.filter((r) => validUrls.has(r.url) && r.engines && r.engines.baidu && r.engines.baidu.found === true);
  const bdUnknown = rows.filter((r) => validUrls.has(r.url) && r.engines && r.engines.baidu && r.engines.baidu.found === null).length;
  const bdJudged = rows.filter((r) => validUrls.has(r.url) && r.engines && r.engines.baidu && r.engines.baidu.found !== null && r.engines.baidu.found !== undefined).length;
  const valid = ok.length;
  const pct = (a, b) => (b ? (a / b * 100).toFixed(1) + '%' : '-');
  const tsList = targets.map((t) => t.ts).filter((x) => x > 0);
  const oldest = tsList.length ? new Date(Math.min(...tsList)) : null;
  const newest = tsList.length ? new Date(Math.max(...tsList)) : null;
  const d = (x) => (x ? x.toISOString().slice(0, 10) : '-');

  log('');
  log('=== 搜狐收录探针 · ' + (ENT || (targets[0] && targets[0].ent) || '全部') + ' ===');
  log('样本 ' + targets.length + ' 篇' + (oldest ? '（' + d(oldest) + ' ~ ' + d(newest) + '）' : ''));
  log('页面可抓 ' + ok.length + '/' + targets.length + '   noindex ' + noindex.length + '   抓取失败 ' + bad.length + '   已失效(软404) ' + gone.length);
  if (WANT_BING) log('Bing 收录 ' + bing.length + '/' + valid + '（' + pct(bing.length, valid) + '）' + (bingUnknown.length ? '   未判定 ' + bingUnknown.length : ''));
  if (WANT_BAIDU) log('Baidu 收录 ' + bd.length + '/' + bdJudged + '（已判定 ' + pct(bd.length, bdJudged) + '）' + (bdUnknown ? '   未判定 ' + bdUnknown + '（触发百度验证，用 --skip-known 续跑）' : ''));

  if (gone.length) {
    log('');
    log('⚠ 页面已失效（平台删稿，点开是 404，不计入收录率；要么重发、要么把链接从台账里撤掉）：');
    gone.forEach((r) => {
      const t = targets.find((x) => x.url === r.url) || {};
      log('  ' + (t.ts ? d(new Date(t.ts)) : '(单篇复测)') + '  ' + r.url);
    });
  }

  const missing = targets.filter((t) => {
    if (!validUrls.has(t.url)) return false;
    const r = rows.find((x) => x.url === t.url);
    if (!r) return false;
    if (WANT_BAIDU && r.engines && r.engines.baidu) return r.engines.baidu.found === false;
    if (WANT_BING && r.engines && r.engines.bing) return r.engines.bing.found === false;
    return false;
  });
  if (missing.length) {
    log('');
    log('未收录 ' + missing.length + ' 篇（按发布时间倒序）：');
    missing.slice(0, 30).forEach((t) => {
      const r = rows.find((x) => x.url === t.url) || {};
      const title = (r.page && r.page.title) || '(标题未取到)';
      log('  ' + (t.ts ? d(new Date(t.ts)) : '(单篇复测)') + '  ' + title.replace(/\s+/g, ' ').slice(0, 42));
      log('       ' + t.url);
    });
    if (missing.length > 30) log('  … 其余 ' + (missing.length - 30) + ' 篇见 ' + JSONL);
  }
  log('');
  log('明细已追加到 ' + JSONL + '（本次 ' + rows.length + ' 条）');
}

(async () => {
  const targets = readTargets();
  if (!targets.length) { console.error('没有可查的 sohu 记录（progress.json 里 done 且带对外链接）'); process.exit(3); }
  let bd = null;
  if (WANT_BAIDU) {
    bd = await openBaidu(ENT || (targets[0] && targets[0].ent));
    if (bd.err) { console.error('百度检查不可用：' + bd.err); process.exit(4); }
    log('百度检查：走真实浏览器（CDP ' + bd.port + '）');
  }
  const runAt = new Date().toISOString();
  const rows = [];
  try {
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const page = await fetchPage(t.url);
      const rec = { checkedAt: runAt, ent: t.ent, itemId: t.itemId, url: t.url, id: t.id, acc: t.acc, publishedAt: t.ts ? new Date(t.ts).toISOString() : null, page, engines: {} };
      if (WANT_BING) { rec.engines.bing = await checkBing(t.id, t.acc, page.title); await sleep(1200); }
      if (bd && !bd.baiduBlocked) {
        rec.engines.baidu = await checkBaidu(bd.page, t.id, t.acc, page.title);
        if (rec.engines.baidu && rec.engines.baidu.err === 'captcha') {
          log('  ⚠ 百度触发「安全验证」，本次后续篇目跳过百度检查（已查到的结果仍有效）');
          bd.baiduBlocked = true;
        }
        await sleep(BAIDU_DELAY);
      } else if (bd) {
        rec.engines.baidu = { engine: 'baidu', found: null, err: 'skipped-captcha' };
      }
      rows.push(rec);
      const marks = [];
      if (rec.engines.bing) marks.push('bing=' + (rec.engines.bing.found === true ? 'Y' : rec.engines.bing.found === null ? '?' : 'N'));
      if (rec.engines.baidu) marks.push('baidu=' + (rec.engines.baidu.found === true ? 'Y' : rec.engines.baidu.found === null ? '?' : 'N'));
      log('  [' + (i + 1) + '/' + targets.length + '] ' + (page.http || 'ERR') + ' ' + (marks.join(' ') || '-') + '  ' + (page.title || '').replace(/\s+/g, ' ').slice(0, 36));
    }
  } finally {
    if (bd) { try { await bd.page.close(); } catch (e) {} try { await bd.browser.close(); } catch (e) {} }
  }
  appendRecords(rows);
  printSummary(rows, targets);
  if (AS_JSON) {
    const gone = rows.filter((r) => r.page && r.page.gone);
    const valid = rows.filter((r) => r.page.http === 200 && !r.page.noindex && !r.page.gone);
    const vset = new Set(valid.map((r) => r.url));
    const summary = {
      ent: ENT || (targets[0] && targets[0].ent), sample: targets.length, valid: valid.length, gone: gone.length,
      pageOk: valid.length,
      bing: WANT_BING ? rows.filter((r) => vset.has(r.url) && r.engines.bing && r.engines.bing.found === true).length : null,
      baidu: WANT_BAIDU ? rows.filter((r) => vset.has(r.url) && r.engines.baidu && r.engines.baidu.found === true).length : null,
      records: rows.map((r) => ({ url: r.url, title: r.page.title, http: r.page.http, gone: !!r.page.gone, bing: r.engines.bing ? r.engines.bing.found : null, baidu: r.engines.baidu ? r.engines.baidu.found : null })),
    };
    console.log(JSON.stringify(summary, null, 1));
  }
  process.exit(0);
})();