#!/usr/bin/env node
// fetch-baijiahao-stats.js — read-only: pull per-article metrics (阅读/推荐/分享/赞/评论) from the
// BBJ creator backend for one enterprise, and print a distribution summary.
//
// Why this exists: BBJ is 示例企业B's largest non-weixin channel, and until now the repo had NO metric
// reader for it (the only two probed readers are toutiao-article-status.js showCount and
// fetch-sohu-published-links.js pv — platforms 示例企业B is not authorized on).
//
// Source of truth for the request: we do NOT hand-build the URL. The list page fires
//   https://baijiahao.baidu.com/pcui/article/lists?currentPage=1&pageSize=10&...
// We capture that real request as a template and only rewrite currentPage/pageSize
// (same method as scripts/toutiao-article-status.js — wrong params return an empty list).
//
// Metric fields (verified live 0923 on 示例企业B):
//   read_amount 阅读 · rec_amount/rec_count 推荐 · share_amount 分享 · like_amount 赞
//   comment_amount 评论 · collection_amount 收藏 · feed_push_amount 粉丝推送
//
// Usage:
//   runtime\node\node.exe 工具脚本\fetch-baijiahao-stats.js 示例企业B
//   ... 示例企业A --pages 5 --json 临时文件\bbj_stats_example_a.json
//   ... --since 2026-09-01          (only rows published on/after this date)
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..', '..');
// 0922 M0：走 wsroot 反推，别绝对 require node_modules（副本会加载老工作空间那份 playwright）
const { chromium } = require('../lib/wsroot').requirePlaywright();
const ports = require('../auth-manager/ports');
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const argv = process.argv.slice(2);
const ENT = argv.find((a) => !a.startsWith('--'));
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const PAGES = Number(opt('pages', 10));
const SINCE = opt('since', null);
const JSONOUT = opt('json', null);
const PAGE_SIZE = 20;
const LIST_PAGE = 'https://baijiahao.baidu.com/builder/rc/content?type=news';

if (!ENT) { console.error('用法：node 工具脚本\\fetch-baijiahao-stats.js <企业> [--pages N] [--since YYYY-MM-DD] [--json 文件]'); process.exit(2); }

const num = (v) => (v === undefined || v === null || v === '' ? 0 : Number(v) || 0);
const median = (a) => (!a.length ? 0 : (() => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; })());

withBrowserCleanup(async (_x, api) => {
  const port = ports.portFor(ENT, 'baijiahao');
  if (!port) { console.error(`${ENT}: 取不到 baijiahao 端口`); process.exit(2); }
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  api.adopt(b, port);
  const ctx = b.contexts()[0];
  const page = await ctx.newPage();

  let tpl = null;
  page.on('request', (r) => { if (!tpl && /pcui\/article\/lists/.test(r.url())) tpl = r.url(); });
  await page.goto(LIST_PAGE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(6000);
  if (!tpl) { console.error('没捕获到 article/lists 请求（登录态掉了？先跑 open-platform.js ' + ENT + ' baijiahao）'); await page.close(); process.exit(3); }

  const rows = [];
  let emptyStreak = 0;
  for (let p = 1; p <= PAGES; p++) {
    const url = tpl.replace(/currentPage=\d+/, 'currentPage=' + p).replace(/pageSize=\d+/, 'pageSize=' + PAGE_SIZE);
    const j = await page.evaluate((u) => fetch(u, { credentials: 'include' }).then((r) => r.json()), url).catch(() => null);
    const list = (j && j.data && j.data.list) || [];
    if (!list.length) { emptyStreak++; if (emptyStreak >= 2) break; continue; }
    emptyStreak = 0;
    for (const it of list) {
      if (it.status !== 'publish') continue; // drafts carry no traffic
      const d = (it.publish_time || '').slice(0, 10);
      if (SINCE && d && d < SINCE) continue;
      rows.push({
        date: d, title: it.title || '', articleId: it.article_id || '',
        read: num(it.read_amount), rec: num(it.rec_amount || it.rec_count), push: num(it.feed_push_amount),
        share: num(it.share_amount), like: num(it.like_amount), comment: num(it.comment_amount),
      });
    }
    await page.waitForTimeout(500);
  }
  await page.close();

  rows.sort((a, c) => (a.date < c.date ? 1 : -1));
  console.log(`${ENT} · 百家号已发布 ${rows.length} 篇（端口 ${port}）\n`);
  console.log('日期          阅读   推荐   推送   分享  赞  评   标题');
  for (const r of rows) {
    console.log(`${(r.date || '?').padEnd(12)} ${String(r.read).padStart(5)} ${String(r.rec).padStart(6)} ${String(r.push).padStart(6)} ${String(r.share).padStart(5)} ${String(r.like).padStart(3)} ${String(r.comment).padStart(3)}   ${r.title.slice(0, 34)}`);
  }

  const reads = rows.map((r) => r.read);
  const zero = reads.filter((x) => x === 0).length;
  const recs = rows.map((r) => r.rec);
  console.log('\n== 分布 ==');
  console.log(`阅读：中位数 ${median(reads)} ｜ 均值 ${reads.length ? (reads.reduce((a, x) => a + x, 0) / reads.length).toFixed(1) : 0} ｜ 最高 ${reads.length ? Math.max(...reads) : 0} ｜ **零阅读 ${zero}/${reads.length}（${reads.length ? ((zero / reads.length) * 100).toFixed(0) : 0}%）**`);
  console.log(`推荐量：中位数 ${median(recs)} ｜ 最高 ${recs.length ? Math.max(...recs) : 0} ｜ 零推荐 ${recs.filter((x) => x === 0).length}/${recs.length}`);
  const interact = rows.filter((r) => r.share + r.like + r.comment > 0).length;
  console.log(`有任意互动（分享/赞/评）：${interact}/${rows.length}`);

  if (JSONOUT) { fs.writeFileSync(path.resolve(ROOT, JSONOUT), JSON.stringify(rows, null, 1), 'utf8'); console.log(`\n明细已存：${JSONOUT}`); }
  process.exit(0);
}, { port: 0 });
