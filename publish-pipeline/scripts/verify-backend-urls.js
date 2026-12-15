#!/usr/bin/env node
// verify-backend-urls.js —— 批量实测「后台核查页」地址（把 BACKEND_URL 表逐条验一遍）
//
// 为什么要有：这张表是「发完稿去哪里看结果」的唯一入口，地址错了**不报错、只是把人带到 404 或首页**
// （0915 实测就抓到两条：小红书 /new/note-manage/note → 404，视频号 /platform/post/list 不存在）。
// 而 SPA 的深链没法靠推理确认——只能打开发一遍，看标题与正文里有没有「内容管理/作品/笔记」列表。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\verify-backend-urls.js <企业> --all             # 验该企业全部平台（用表内地址）
//   runtime\node\node.exe publish-pipeline\scripts\verify-backend-urls.js <企业> <平台>:<URL> ...  # 验指定候选地址
//   选项：--nav   额外打印页面里「管理/草稿/作品/笔记/文章」类链接（SPA 真路由靠它或"点菜单看地址"拿）
//
// 判定：最终 URL、标题、正文前 220 字、是否出现登录字样；正文里**有没有内容列表**才是关键判据（200 不算数）。
// 注意：自己开新标签页导航——复用实例里的旧标签会读到上一个页面（0915 踩过，把网易号误判成"深链被归一"）。

const { spawnSync } = require('child_process');
const path = require('path');

const WS = path.resolve(__dirname, '..', '..');
const NODE = path.join(WS, 'runtime', 'node', 'node.exe');
const ports = require(path.join(WS, 'publish-pipeline', 'auth-manager', 'ports.js'));
const { BACKEND_URL } = require(path.join(__dirname, 'backend-urls.js'));
const { withBrowserCleanup } = require('../lib/browser-cleanup');

const argv = process.argv.slice(2);
const wantNav = argv.includes('--nav');
const rest = argv.filter((a) => !a.startsWith('--'));
const enterprise = rest[0];
const all = argv.includes('--all');

if (!enterprise) {
  console.log('用法: runtime\\node\\node.exe publish-pipeline\\scripts\\verify-backend-urls.js <企业> --all  或  <企业> <平台>:<URL> ...');
  process.exit(2);
}
const targets = all
  ? Object.entries(BACKEND_URL).map(([platform, v]) => ({ platform, url: v.url }))
  : rest.slice(1).map((a) => { const i = a.indexOf(':'); return { platform: a.slice(0, i), url: a.slice(i + 1) }; });

withBrowserCleanup(async (_x, api) => {
  const { chromium } = require(path.join(WS, 'node_modules', 'playwright'));
  const rows = [];
  for (const { platform, url } of targets) {
    let port;
    try { port = ports.portFor(enterprise, platform); } catch (e) { rows.push([platform, url, '—', '端口解析失败: ' + e.message.slice(0, 40)]); continue; }
    // ① 确保实例在（open-platform 负责 WMI 常驻/窗口策略/清杂标签）
    const r0 = spawnSync(NODE, [path.join(WS, 'publish-pipeline', 'scripts', 'open-platform.js'), enterprise, platform],
      { encoding: 'utf8', timeout: 180000, cwd: WS });
    const inst = ((r0.stdout || '').split('\n').filter((l) => /拉起|复用|就绪/.test(l)).slice(-1)[0] || '').trim();
    // ② 自己开页导航 + 读页面
    let verdict = '❌ 未完成', detail = '';
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 30000 });
      api.adopt(browser, port);
      const ctx = browser.contexts()[0];
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await new Promise((s) => setTimeout(s, 5000));   // SPA 渲染（B站深链 0915 实测 15s 都出不来，故这类要看"是否只渲染导航"）
      const info = await page.evaluate(() => {
        const t = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').trim();
        return { title: document.title, url: location.href, text: t.slice(0, 220), len: t.length };
      });
      // 判据：只认**明确的** 404/登录标记，别用"正文长度"当替身——
      // 0915 实测踩到：视频号作品列表页只有一行导航（列表为空/懒加载），被"正文 <60 字"误判成 404。
      // 空列表页的正确长这样：标题对、导航里有「内容管理」，正文出现「没有找到相关笔记 / 暂无数据」。
      const notFound = /页面不见了|404|not found|该页面不存在|无法访问/i.test(info.text.slice(0, 60));
      const loginish = /登录|扫码|立即注册|sign in/i.test(info.text.slice(0, 100));
      const shell = /内容管理|作品管理|笔记管理|会员中心|创作中心|创作服务平台|视频号/i.test(info.text);
      verdict = notFound ? '❌ 404/空页' : loginish ? '⚠ 疑似未登录' : (shell ? '✅ 是后台页' : '⚠ 打开但不像后台页（人工看一眼）');
      detail = `「${info.title}」 ${info.url === url ? '' : '→ ' + info.url + ' '}（正文 ${info.len} 字）${info.text.slice(0, 90)}`;
      if (wantNav) {
        const links = await page.evaluate(() => [...document.querySelectorAll('a[href]')]
          .map((a) => `${(a.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 14)} → ${a.getAttribute('href')}`)
          .filter((s) => /管理|草稿|作品|笔记|文章|内容/.test(s)));
        if (links.length) detail += ' ｜ 导航: ' + [...new Set(links)].slice(0, 6).join(' ; ');
      }
      await page.close();
    } catch (e) {
      detail = String(e.message).slice(0, 160);
    }
    rows.push([platform, url, verdict, detail]);
    console.log(`\n【${platform}】${verdict}  (端口 ${port}${inst ? '，' + inst : ''})`);
    console.log('   地址: ' + url);
    console.log('   详情: ' + detail);
  }
  console.log('\n===== 汇总 =====');
  rows.forEach(([p, u, v]) => console.log(`  ${v}  ${p.padEnd(12)} ${u}`));
  const bad = rows.filter(([, , v]) => v.startsWith('❌')).length;
  console.log(`\n结果：${rows.length} 条，失败 ${bad} 条${bad ? '（把正确地址改回 scripts/backend-urls.js 的 BACKEND_URL 并标 verified:true）' : ''}`);
  process.exit(bad ? 1 : 0);
}, { port: 0 });
