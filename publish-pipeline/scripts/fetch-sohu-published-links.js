#!/usr/bin/env node
// fetch-sohu-published-links.js —— 从搜狐号后台内容列表接口取「公开文章页」链接。
//
// 为什么需要它：搜狐适配器（platforms/sohu.v4.js）发布后落盘的 url 是**后台管理页**
//   （mp.sohu.com/mpfe/v4/contentManagement/first/page），而搜狐的**对外文章页**是
//   https://www.sohu.com/a/<newsId>_<accountId>  —— 新闻 id 与账号 id 只在后台列表接口里。
//   0917 用户指出「搜狐有访问页面的哦」时，链接表里这两行还写着「后台页（无单篇对外链接形态）」。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\fetch-sohu-published-links.js 示例企业A
//   … --json > 临时文件/sohu_pub.json        # {"<标题>": "<公开链接>"}（可直接喂 collect_links --sohu-links）
//   … --pages 3                              # 多翻几页（每页 10 条，默认 3）
//   … --status all|published|pending         # 默认 published（statusType=1 已发布）
//
// ⚠ 映射按**标题**（与 fetch-weixin-published-links.js 同一口径）：后台 id 空间与批次里的 id 无关。
// ⚠ 需要该企业/平台的 Chrome 实例在线（CDP 端口来自 auth-manager/ports.js，唯一来源）：
//   node publish-pipeline\scripts\open-platform.js <企业> sohu

const path = require('path');
const ROOT = path.dirname(path.dirname(__dirname));
const pw = require(path.join(ROOT, 'publish-pipeline', 'node_modules', 'playwright'));
const { portFor } = require(path.join(ROOT, 'publish-pipeline', 'auth-manager', 'ports.js'));
const { closeWorkPages } = require(path.join(ROOT, 'publish-pipeline', 'lib', 'helpers'));

const ent = process.argv[2] || '示例企业A';
const asJson = process.argv.includes('--json');
const argOf = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const pages = parseInt(argOf('--pages', '3'), 10);
const statusMap = { published: 1, pending: 0, all: '' };
const statusType = statusMap[argOf('--status', 'published')] !== undefined ? statusMap[argOf('--status', 'published')] : 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const port = portFor(ent, 'sohu');
  let browser;
  try {
    browser = await pw.chromium.connectOverCDP('http://127.0.0.1:' + port);
  } catch (e) {
    console.error('连不上 CDP ' + port + '：先跑 `node publish-pipeline\\scripts\\open-platform.js ' + ent + ' sohu`');
    process.exit(2);
  }
  const ctx = browser.contexts()[0];
  // 0918：收尾统一走 closeWorkPages（关掉**所有**非空白工作页 + 补一张空白页保活）——
  //   旧的「只关自己新建的页签、复用的一律不关」会让 mp.sohu.com 后台页长期留在实例里，
  //   空闲回收器的判据④（页面上有活内容不关）就无限期挡住实例（同 0918 示例企业A头条/百家号那类失效）。
  //   关完补空白页，所以「关掉最后一个页签 Chrome 会退出」这个顾虑由保活页解决。
  // ⚠ 收尾日志在 --json 模式下必须走 stderr：stdout 是给调用方解析的纯 JSON
  //   （toutiao-republish.js 会 JSON.parse 本脚本的输出，混一行文字就整段解析失败——0918 实测）
  const cleanup = async () => { try { await closeWorkPages(ctx, (m) => (asJson ? console.error : console.log)(m)); } catch (e) {} };
  let created = false;
  let page = ctx.pages().find((p) => p.url().includes('mp.sohu.com'));
  if (!page) { page = await ctx.newPage(); created = true; }
  if (!page.url().includes('mp.sohu.com')) {
    await page.goto('https://mp.sohu.com/mpfe/v4/contentManagement/first/page', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(5000);
  }

  const out = await page.evaluate(async ({ pages, statusType }) => {
    // ⚠ 列表接口也要带客户端设备头，否则返回空列表（0917 实测：不带 dv-id/sp-cm 时 data.news=[]）
    const dv = [localStorage.getItem('dv-id'), localStorage.getItem('preview-dv-id'), sessionStorage.getItem('dv-id')]
      .filter((v) => v && /^[0-9a-f]{32}$/i.test(v))[0] || '';
    const mpcv = (document.cookie.match(/mp-cv=([^;]+)/) || [])[1] || '';
    const H = { 'X-Requested-With': 'XMLHttpRequest', 'dv-id': dv, 'sp-cm': mpcv };
    const acc = await (await fetch('https://mp.sohu.com/mpbp/bp/account/list?_=' + Date.now(), { headers: H, credentials: 'include' })).json();
    let accountId = null;
    try { for (const g of acc.data.data) { if (g.accounts && g.accounts.length) { accountId = g.accounts[0].id; break; } } } catch (e) {}
    if (!accountId) return { ok: false, note: '拿不到 accountId（未登录？）', raw: JSON.stringify(acc).slice(0, 200) };
    const rows = [];
    for (let pno = 1; pno <= pages; pno++) {
      const u = 'https://mp.sohu.com/mpbp/bp/news/v4/users/news?psize=10&newsType=0&statusType=' + statusType
        + '&columnId=&pno=' + pno + '&streamId=&accountId=' + accountId + '&_=' + Date.now();
      const j = await (await fetch(u, { headers: H, credentials: 'include' })).json();
      const list = (j.data && j.data.news) || [];
      for (const n of list) rows.push({ title: n.title, id: n.id, userId: n.userId, status: n.status, pv: n.pv });
      if (list.length < 10) break;
      await new Promise((r) => setTimeout(r, 1200));
    }
    return { ok: true, accountId, rows };
  }, { pages, statusType });

  await cleanup();   // 0918：关掉全部工作页 + 补空白保活
  if (!out.ok) { console.error('取数失败：' + out.note + ' ' + (out.raw || '')); process.exit(3); }

  const map = {};
  for (const r of out.rows) map[r.title] = 'https://www.sohu.com/a/' + r.id + '_' + r.userId;
  if (asJson) { console.log(JSON.stringify(map, null, 1)); }
  else {
    console.log('账号 accountId=' + out.accountId + '，取到 ' + out.rows.length + ' 条（statusType=' + statusType + '）');
    for (const r of out.rows) console.log('  [' + r.status + '] pv=' + r.pv + '  ' + r.title.slice(0, 34) + '\n      https://www.sohu.com/a/' + r.id + '_' + r.userId);
  }
  process.exit(0);
})();
