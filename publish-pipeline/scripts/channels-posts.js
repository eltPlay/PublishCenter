// channels-posts.js —— 视频号图文列表核验（走站点接口，不依赖页面渲染）
//
// 为什么要有：视频号助手的「图文管理」子应用在本机**渲染不出来**（0916 实测：直链、SPA 内点菜单、
// 刷新重开都不出内容，永远只有外壳；创作页却能正常渲染）。发布成功与否若只能靠肉眼看后台，
// 就会变成「管线说失败、实际发了」或反之的糊涂账。本脚本直调图文列表接口拿真数据：
//   POST /micro/content/cgi-bin/mmfinderassistant-bin/post/post_list  {pageSize,currentPage,timestamp}
// 提交接口同族：同前缀的 post/post_create（发布/存草稿都走它，0916 抓包实证）。
//
// 用法：
//   node scripts/channels-posts.js                  # 默认企业=ent 配置里的 active
//   node scripts/channels-posts.js 示例企业A          # 指定企业
//   node scripts/channels-posts.js 示例企业A --json   # 输出原始 JSON（喂别的脚本用）
//   node scripts/channels-posts.js 示例企业A --page 2
//
// 退出码：0 正常；1 连不上实例/接口报错（便于当门禁用）。
const path = require('path');
const ports = require('../auth-manager/ports');
const store = require('../auth-manager/store');
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const pageNo = (() => { const i = args.indexOf('--page'); return i >= 0 ? Number(args[i + 1]) || 1 : 1; })();
const ent = args.find((a) => !a.startsWith('--') && isNaN(Number(a))) || store.loadEnterprises().active;
const PLATFORM = 'channels';
const EP = '/micro/content/cgi-bin/mmfinderassistant-bin/post/post_list';
const LIST_URL = 'https://channels.weixin.qq.com/platform/post/finderNewLifePostList';

function ts(t) { return new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 19); }

withBrowserCleanup(async (_x, api) => {
  const port = ports.portFor(ent, PLATFORM);
  const playwright = require('playwright');
  let browser;
  try {
    browser = await playwright.chromium.connectOverCDP('http://127.0.0.1:' + port);
    api.adopt(browser, port);
  } catch (e) {
    console.error('❌ 连不上 ' + ent + '/' + PLATFORM + ' 的实例(:' + port + ')：' + e.message.slice(0, 80));
    console.error('   先跑：node scripts/open-platform.js ' + ent + ' ' + PLATFORM);
    process.exit(1);
  }
  const ctx = browser.contexts()[0];
  const page = (ctx.pages()[ctx.pages().length - 1]) || await ctx.newPage();
  const raw = await page.evaluate(async ([ep, listUrl, pn]) => {
    const url = ep + '?_rid=' + Math.random().toString(36).slice(2) + '&_pageUrl=' + encodeURIComponent(listUrl);
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageSize: 20, currentPage: pn, timestamp: String(Date.now()) }),
      credentials: 'include',
    });
    return await r.text();
  }, [EP, LIST_URL, pageNo]).catch((e) => 'ERR ' + e.message);

  await browser.close().catch(() => {});

  if (String(raw).startsWith('ERR ')) { console.error('❌ 接口调用失败：' + raw); process.exit(1); }
  let j;
  try { j = JSON.parse(raw); } catch (e) { console.error('❌ 返回不是 JSON：' + String(raw).slice(0, 200)); process.exit(1); }
  if (j.errCode !== 0) { console.error('❌ 接口报错：' + JSON.stringify(j).slice(0, 300)); process.exit(1); }

  if (asJson) { console.log(JSON.stringify(j, null, 2)); return; }

  const d = j.data || {};
  const list = d.list || [];
  console.log('企业 ' + ent + ' 视频号图文（第 ' + pageNo + ' 页，本页 ' + list.length + ' 篇，累计总数 ' + (d.totalCount ?? '?') + '）');
  console.log('核验页：' + LIST_URL + '（本机该页渲染不出来，故走接口）\n');
  list.forEach((p, i) => {
    const desc = p.desc || {};
    const text = String(desc.description || '').replace(/\s+/g, ' ');
    const [title, ...rest] = text.split(/[\s，。]/);
    console.log(String(i + 1).padStart(2) + '. ' + ts(p.createTime) + '  图 ' + (desc.media || []).length + '  ' +
      'status=' + p.status + ' visible=' + p.visibleType + '  标题/首段: ' + (title || '(空)').slice(0, 24) + ' …');
    console.log('    objectId: ' + p.objectId + ' | 正文 ' + rest.join(' ').length + ' 字符');
  });
}, { port: 0 }).catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
