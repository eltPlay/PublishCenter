#!/usr/bin/env node
// 第 6 步·平台侧核验（判据＝平台列表状态，不看本地退出码）
// 打开顺企后台「产品管理」「新闻管理」列表页，翻页收集所有行，与批次 28 篇逐篇比对。
// 用法: node verify_shunqi_batch.js <批次json>
const fs = require('fs');
const path = require('path');
const WS = path.resolve(__dirname, '..', '..');
const ports = require(path.join(WS, 'publish-pipeline', 'auth-manager', 'ports.js'));
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const batchPath = process.argv[2];
if (!batchPath) { console.log('用法: node verify_shunqi_batch.js <批次json>'); process.exit(2); }
const batch = JSON.parse(fs.readFileSync(batchPath, 'utf8'));
const titles = batch.map(i => i.title);
const outPath = path.join(WS, '临时文件', 'ld-verify-shunqi-20260928.json');

const PAGES = [
  { key: 'product', url: 'https://cp.11467.com/home/product/index', label: '产品管理' },
  { key: 'news', url: 'https://cp.11467.com/home/personal/news', label: '新闻管理' },
];

withBrowserCleanup(async (_x, api) => {
  const { chromium } = require(path.join(WS, 'node_modules', 'playwright'));
  const port = ports.portFor('示例企业D', 'shunqi');
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 30000 });
  api.adopt(browser, port);
  const ctx = browser.contexts()[0];

  const found = {};   // title -> {status, url, page}
  const raw = {};

  for (const t of PAGES) {
    const page = await ctx.newPage();
    await page.goto(t.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await new Promise(s => setTimeout(s, 4000));

    let guard = 0;
    const seen = new Set();
    while (guard++ < 12) {
      const rows = await page.evaluate(() => {
        // 后台表格：抓每行的文本与状态徽标（宽容解析，不绑死 class）
        const out = [];
        document.querySelectorAll('tr').forEach(tr => {
          const txt = (tr.innerText || '').replace(/\s+/g, ' ').trim();
          if (!txt) return;
          out.push(txt.slice(0, 300));
        });
        return { rows: out, url: location.href, title: document.title };
      });
      raw[t.key + '#' + guard] = rows;
      rows.rows.forEach(r => {
        titles.forEach(ti => {
          if (r.includes(ti.slice(0, 14)) || (ti.length > 20 && r.includes(ti.slice(0, 20)))) {
            let st = '未知';
            if (/审核中/.test(r)) st = '审核中';
            else if (/已通过|已发布|正常|出售中/.test(r)) st = '已通过/已发布';
            else if (/未通过|驳回|拒绝/.test(r)) st = '未通过';
            else if (/草稿/.test(r)) st = '草稿';
            found[ti] = { status: st, page: t.key, row: r.slice(0, 200) };
          }
        });
      });
      // 翻页
      const nxt = await page.evaluate(() => {
        const cand = [...document.querySelectorAll('a,button,li')].find(el => {
          const s = (el.innerText || '').trim();
          return /^(下一页|>)|next/i.test(s) && !/disabled|is-disabled|none/.test(el.className + ' ' + (el.getAttribute('aria-disabled') || ''));
        });
        if (!cand) return false;
        const r = cand.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        cand.click();
        return true;
      });
      await new Promise(s => setTimeout(s, 3000));
      if (!nxt) break;
      const k = await page.evaluate(() => location.href + '|' + document.body.innerText.slice(0, 120));
      if (seen.has(k)) break;
      seen.add(k);
    }
    await page.close();
  }

  const miss = titles.filter(t => !found[t]);
  const summary = {
    total: titles.length,
    verified: titles.length - miss.length,
    miss: miss,
    statusCount: Object.values(found).reduce((a, v) => { a[v.status] = (a[v.status] || 0) + 1; return a; }, {}),
    found: found,
  };
  fs.writeFileSync(outPath, JSON.stringify({ summary, raw }, null, 1), 'utf8');
  console.log(`核验 ${titles.length} 篇：列表命中 ${summary.verified}，未在列表找到 ${miss.length}`);
  console.log('状态分布:', JSON.stringify(summary.statusCount));
  if (miss.length) { console.log('未命中:'); miss.forEach(m => console.log('  - ' + m)); }
  await browser.close();
}, { port: 0 }).catch(e => { console.error('ERR', e.message); process.exit(1); });
