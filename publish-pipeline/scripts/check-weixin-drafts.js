#!/usr/bin/env node
// check-weixin-drafts.js —— 第 6B 步「服务号草稿箱」核验（1119 固化）
//
// 为什么要有：任务书原来只写「草稿箱列表出现当日 2 篇即核验通过」，没有命令。
// 1119 班是临时写 CDP 脚本查的；固化成一条命令，避免每天现写、口径漂移。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check-weixin-drafts.js --batch ld-1119-sh --enterprise 示例企业D
//   （--date YYYYMMDD 可替代 --batch；--port 可覆盖 9537）
//
// 判据：连 `--keep-open` 留下的 weixin 实例，打开草稿箱列表 `appmsg_list`，
//   按批次里 weixin 项标题的前 14 字匹配；命中数＝weixin 项数 ⇒ 退 0。
//   `DRAFTS hit=2/2` 即通过；有 MISS 退 1；批次/登录态/token 读不到退 2。
//
// ⚠ 边界：只关**自己开的列表页**，不调 closeWorkPages——`--keep-open` 留下的
//   草稿编辑页是人工群发现场（1106 用户定），收尾口径会把它一起关掉。
//   因此本脚本在 check-script-browser-cleanup.js 的 WHITELIST 里登记「不扫页面」的理由。
'use strict';
const fs = require('fs');
const path = require('path');
const WS = path.resolve(__dirname, '..', '..');
const ports = require(path.join(WS, 'publish-pipeline', 'auth-manager', 'ports.js'));

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
function fail(msg, code) { console.log('DRAFTS error=' + msg); process.exit(code || 2); }

const now = new Date();
const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
const date = String(arg('date', ymd)).replace(/-/g, '');
const ent = arg('enterprise', '示例企业D');
const batchName = arg('batch', `ld-${date.slice(4)}-sh`);
const batchPath = path.join(WS, 'publish-pipeline', 'input', `${batchName}.json`);

let batch;
try { batch = JSON.parse(fs.readFileSync(batchPath, 'utf8')); }
catch (e) { fail('batch-missing ' + batchPath); }
if (!Array.isArray(batch)) fail('batch-not-array ' + batchPath);
const items = batch.filter((i) => (i.platforms || []).includes('weixin'));
if (!items.length) fail('no-weixin-items ' + batchName);

let prog;
try { prog = JSON.parse(fs.readFileSync(path.join(WS, 'publish-pipeline', 'progress.json'), 'utf8')); }
catch (e) { fail('progress-unreadable'); }

let token = '';
const recs = items.map((it) => {
  const rec = prog[`${ent}:${it.id}:weixin`] || {};
  const u = String(rec.url || '');
  const tm = u.match(/[?&]token=([^&]+)/);
  if (tm && !token) token = tm[1];
  const am = u.match(/[?&]appmsgid=(\d+)/);
  return { title: String(it.title || ''), appmsgid: am ? am[1] : '', status: rec.status || '' };
});
if (!token) fail('no-token（progress 里没有 weixin 编辑页 URL；先跑第 5B 步 --draft）');

const port = Number(arg('port', ports.portFor(ent, 'weixin'))) || 9537;
const listUrl = `https://mp.weixin.qq.com/cgi-bin/appmsg?begin=0&count=20&t=media/appmsg_list&type=77&action=list&token=${encodeURIComponent(token)}&lang=zh_CN`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { chromium } = require(path.join(WS, 'node_modules', 'playwright'));
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 30000 });
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  try {
    await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(6000);
    const finalUrl = page.url();
    const body = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
    if (/loginpage|cgi-bin\/login|请使用微信扫描|请登录/.test(finalUrl + ' ' + body.slice(0, 400))) {
      fail('auth（实例登录态过期；先跑 --login weixin 或换人工扫码）');
    }
    let hit = 0;
    for (const r of recs) {
      const probe = r.title.slice(0, 14);
      const ok = probe && body.includes(probe);
      if (ok) hit++;
      console.log(`${ok ? 'HIT ' : 'MISS'} ${probe}${r.appmsgid ? ' appmsgid=' + r.appmsgid : ''}`);
    }
    console.log(`DRAFTS hit=${hit}/${recs.length} batch=${batchName}`);
    process.exitCode = hit === recs.length ? 0 : 1;
  } finally {
    await page.close().catch(() => {});
    await browser.close().catch(() => {});   // connectOverCDP 下只断连接，不杀实例
  }
})().catch((e) => fail(String(e && e.message || e).split('\n')[0]));