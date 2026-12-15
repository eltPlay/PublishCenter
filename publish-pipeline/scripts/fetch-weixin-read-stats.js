#!/usr/bin/env node
// fetch-weixin-read-stats.js — read-only: per-article 阅读/点赞/分享/评论/转载 for one enterprise's
// WeChat official account, pulled from the 发表记录 (群发) list the backend already returns.
//
// Why this exists (0923): 阅读量长期显示 0，但仓里没有任何公众号指标取数口。实测发现后台
//   GET /cgi-bin/appmsgpublish?sub=list
// 的 appmsg_info[] 每项**自带** read_num / like_num / share_num / comment_num / reprint_num，
// 无需逆向 /mp/getappmsgext（那条路要 appmsg_token+pass_ticket，实测文章页 window 上取不到）。
// ⚠ 现存的 scripts/fetch-weixin-published-links.js 解析同一接口时只取 title/content_url/appmsgid，
//   把指标字段整段丢了 —— 本脚本补齐这一处。
//
// 结构提醒（与那个脚本同源）：返回是**三层套 JSON 字符串** ——
//   外层 j.publish_page(字符串) → publish_list[]（每项 publish_info 又是字符串）→ appmsg_info[]。
//   少解析一层就是「一条都取不到」。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\fetch-weixin-read-stats.js 示例企业B
//   ... 示例企业A --count 60 --json 临时文件\wx_read_stats.json
//   ... --since 2026-09-01
// 前置：该企业 weixin 实例在跑且页面里带 token（没有先 open-platform.js <企业> weixin）。
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..', '..');
const { chromium } = require('../lib/wsroot').requirePlaywright();
const ports = require('../auth-manager/ports');
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const argv = process.argv.slice(2);
const ENT = argv.find((a) => !a.startsWith('--'));
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const MAX = Number(opt('count', 200));
const SINCE = opt('since', null);
const JSONOUT = opt('json', null);
if (!ENT) { console.error('用法：node fetch-weixin-read-stats.js <企业> [--count N] [--since YYYY-MM-DD] [--json 文件]'); process.exit(2); }

const num = (v) => (v === undefined || v === null || v === '' ? 0 : Number(v) || 0);
const median = (a) => (!a.length ? 0 : (() => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; })());

withBrowserCleanup(async (_x, api) => {
  const port = ports.portFor(ENT, 'weixin');
  if (!port) { console.error(`${ENT}: 取不到 weixin 端口（auth-manager/ports.js）`); process.exit(2); }
  const b = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  api.adopt(b, port);
  const ctx = b.contexts()[0];
  const mp = ctx.pages().find((p) => /mp\.weixin\.qq\.com/.test(p.url()));
  const token = mp && (mp.url().match(/token=(\d+)/) || [])[1];
  if (!token) { console.error(`没拿到 token：先跑 runtime\\node\\node.exe publish-pipeline\\scripts\\open-platform.js ${ENT} weixin`); process.exit(3); }

  const page = await ctx.newPage();
  await page.goto(`https://mp.weixin.qq.com/cgi-bin/home?t=home/index&lang=zh_CN&token=${token}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForTimeout(1500);

  const rows = [];
  let total = null;
  for (let begin = 0; begin < MAX; begin += 20) {
    const j = await page.evaluate(async (u) => (await fetch(u, { credentials: 'include' })).json(),
      `/cgi-bin/appmsgpublish?sub=list&begin=${begin}&count=20&token=${token}&lang=zh_CN&f=json&ajax=1`).catch(() => null);
    if (!j || !j.publish_page) break;
    let pl; try { pl = JSON.parse(j.publish_page); } catch (e) { break; }
    total = total === null ? num(pl.total_count) : total;
    const list = pl.publish_list || [];
    if (!list.length) break;
    for (const rec of list) {
      let info; try { info = JSON.parse(rec.publish_info || '{}'); } catch (e) { continue; }
      // 群发时间＝sent_info.time（unix 秒）。⚠ 0923 实测：这里猜过 sent_time / actual_publish_time
      // 两个不存在的名字，结果日期整列变成 '?'，台账没有时间轴就没法做前后对比。
      const sent = (info.sent_info && info.sent_info.time) || info.publish_time || '';
      for (const a of (info.appmsg_info || [])) {
        if (a.is_deleted) continue;
        const d = sent ? new Date(Number(sent) * 1000).toISOString().slice(0, 10) : '';
        if (SINCE && d && d < SINCE) continue;
        rows.push({
          date: d, idx: num(a.itemidx), appmsgid: a.appmsgid, title: a.title || '',
          read: num(a.read_num), like: num(a.like_num || a.old_like_num), share: num(a.share_num),
          comment: num(a.comment_num), reprint: num(a.reprint_num),
          url: a.content_url || '', copyright: num(a.copyright_status),
        });
      }
    }
    await page.waitForTimeout(400);
  }
  await page.close();

  rows.sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : x.idx - y.idx));
  console.log(`${ENT} · 已群发文章 ${rows.length} 篇（后台 total_count=${total}，端口 ${port}）\n`);
  console.log('日期          位次  阅读   赞  分享  评论  转载   标题');
  for (const r of rows) {
    console.log(`${(r.date || '?').padEnd(12)} ${String(r.idx).padStart(3)} ${String(r.read).padStart(6)} ${String(r.like).padStart(4)} ${String(r.share).padStart(5)} ${String(r.comment).padStart(5)} ${String(r.reprint).padStart(5)}   ${r.title.slice(0, 32)}`);
  }

  const rd = rows.map((r) => r.read);
  const zero = rd.filter((x) => x === 0).length;
  const head = rows.filter((r) => r.idx <= 1).map((r) => r.read);
  const sub = rows.filter((r) => r.idx > 1).map((r) => r.read);
  console.log('\n== 分布 ==');
  console.log(`阅读：中位数 ${median(rd)} ｜ 均值 ${rd.length ? (rd.reduce((a, x) => a + x, 0) / rd.length).toFixed(1) : 0} ｜ 最高 ${rd.length ? Math.max(...rd) : 0} ｜ **零阅读 ${zero}/${rd.length}（${rd.length ? (zero / rd.length * 100).toFixed(0) : 0}%）**`);
  if (head.length && sub.length) {
    console.log(`头条位（idx=1）${head.length} 篇：均值 ${(head.reduce((a, x) => a + x, 0) / head.length).toFixed(1)}、中位 ${median(head)}、零阅读 ${head.filter((x) => !x).length}`);
    console.log(`次条及以后（idx>1）${sub.length} 篇：均值 ${(sub.reduce((a, x) => a + x, 0) / sub.length).toFixed(1)}、中位 ${median(sub)}、零阅读 ${sub.filter((x) => !x).length}  ← 位次效应用这里对比`);
  }
  if (JSONOUT) { fs.writeFileSync(path.resolve(ROOT, JSONOUT), JSON.stringify(rows, null, 1), 'utf8'); console.log(`\n明细已存：${JSONOUT}`); }
  process.exit(0);
}, { port: 0 });
