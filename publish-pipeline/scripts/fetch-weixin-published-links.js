#!/usr/bin/env node
// fetch-weixin-published-links.js —— 取公众号【已群发】文章的对外链接（mp.weixin.qq.com/s/...）
//
// 为什么需要独立脚本：公众号草稿**没有公开链接**（草稿阶段只有后台编辑页），
// 群发之后才产生 `https://mp.weixin.qq.com/s/<sn>`。这个链接我方落盘不了
// （成果由人工在后台点群发），所以要在群发后回后台取一次。见 AGENTS.md「发布收尾＝链接汇总表」。
//
// 接口：GET https://mp.weixin.qq.com/cgi-bin/appmsgpublish?sub=list&…&f=json&ajax=1
//   ⚠ 返回是**两层字符串套 JSON**：外层 publish_page 是字符串 → 解析得 publish_list；
//     每项的 publish_info 又是字符串 → 再解析才拿到 appmsg_info[]（含 content_url / title / appmsgid）。
//     0916 实测：少解析一层就是「一条都取不到」，别猜字段，先打印结构。
//
// 用法：
//   node scripts/fetch-weixin-published-links.js 示例企业B
//   node scripts/fetch-weixin-published-links.js 示例企业B --count 30 --json > 临时文件/wx_pub.json
//   # 生成的 JSON 形如 {"<appmsgid>": "<content_url>"}，喂给 collect_links.py --wx-links 即可填进链接表
//
// 前置：该企业的 weixin 实例在跑（没有就先 `node scripts/open-platform.js <企业> weixin`）。
const path = require('path');
// 0922 M0：绝对 require 会在副本里加载**老工作空间**那份 playwright（本脚本是发布收尾回填公开链接用的）
const { chromium } = require('../lib/wsroot').requirePlaywright();
const ports = require(path.join(__dirname, '..', 'auth-manager', 'ports'));
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const ent = process.argv[2];
if (!ent || ent.startsWith('--')) { console.error('用法：node fetch-weixin-published-links.js <企业> [--count N] [--json]'); process.exit(2); }
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d; };
const asJson = process.argv.includes('--json');
const count = Number(arg('count', 20));
const port = ports.portFor(ent, 'weixin') || ports.portFor(ent, 'weixin');
if (!port) { console.error('取不到该企业的 weixin 端口（auth-manager/ports.js）'); process.exit(2); }

withBrowserCleanup(async (_x, api) => {
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  api.adopt(browser, port);
  const ctx = browser.contexts()[0];
  const page = ctx.pages().find((p) => /mp\.weixin\.qq\.com/.test(p.url())) || ctx.pages()[0];
  if (!page) { console.error('实例里没有可用标签页'); await browser.close(); process.exit(1); }

  const out = await page.evaluate(async ({ cnt }) => {
    const get = async (token) => {
      const u = `https://mp.weixin.qq.com/cgi-bin/appmsgpublish?sub=list&search_field=null&begin=0&count=${cnt}&token=${token}&lang=zh_CN&f=json&ajax=1`;
      const t = await (await fetch(u, { credentials: 'include' })).text();
      try { return JSON.parse(t); } catch (e) { return { base_resp: { err_msg: 'not json: ' + t.slice(0, 120) } }; }
    };
    // token 只从当前会话取：当前页 URL → 首页 HTML。progress.json 自 1214 起不再保存 token。
    let guess = (location.href.match(/token=(\d+)/) || [])[1];
    if (!guess) {
      const home = await (await fetch('https://mp.weixin.qq.com/', { credentials: 'include' })).text();
      guess = (home.match(/data:\s*\{[\s\S]*?t:\s*["']([^"']+)["']/) || [])[1];
    }
    if (!guess) return { err: '当前页与公众号首页都取不到 token：先在实例里打开 mp.weixin.qq.com 再重试' };
    let j = await get(guess);
    if (j.base_resp && j.base_resp.ret && j.base_resp.ret !== 0) return { err: 'token 可能失效：' + JSON.stringify(j.base_resp) };
    let page1 = j.publish_page;
    if (typeof page1 === 'string') { try { page1 = JSON.parse(page1); } catch (e) { return { err: 'publish_page 解析失败' }; } }
    const rows = [];
    for (const it of (page1 && page1.publish_list) || []) {
      let info = it.publish_info;
      if (typeof info === 'string') { try { info = JSON.parse(info); } catch (e) { continue; } }
      for (const a of (info && info.appmsg_info) || []) {
        if (a.content_url) {
          rows.push({ title: a.title || '', url: String(a.content_url).replace(/\\\//g, '/'), appmsgid: a.appmsgid, ts: (info.sent_info && info.sent_info.time) || 0, sentSucc: info.sent_status && info.sent_status.succ });
        }
      }
    }
    return { total: page1 && page1.total_count, rows };
  }, { cnt: count });

  if (out.err) { console.error(out.err); await browser.close(); process.exit(1); }
  if (asJson) {
    // ⚠ 输出按**标题**索引，不按 appmsgid：草稿阶段的 appmsgid（如 100002368）与群发后
    //    发表记录里的 appmsgid（如 2247486036）不是同一个编号空间，按 id 喂给 collect_links.py 必然失配。
    const m = {};
    out.rows.forEach((r) => { if (r.title) m[r.title] = r.url; });
    process.stdout.write(JSON.stringify(m, null, 2) + '\n');
  } else {
    console.log(`共 ${out.rows.length} 篇已群发（后台 total_count=${out.total}）\n`);
    out.rows.forEach((r, i) => {
      const d = r.ts ? new Date(r.ts * 1000).toLocaleString('zh-CN') : '';
      console.log(`${i + 1}. ${r.title}   [appmsgid=${r.appmsgid}${d ? ' ' + d : ''}${r.sentSucc ? ' 送达' + r.sentSucc : ''}]`);
      console.log(`   ${r.url}`);
    });
  }
  await browser.close();
}, { port: port });
