// lib/browser-cleanup.js —— 独立浏览器脚本的统一收尾（0928 立，#3 根因闸）
//
// 为什么要有（0927 实测取证）：一次性修复脚本 工具脚本\repair-example_d-0927.js 跑完后留下一个停在
// 顺企网产品表单页的窗口——它只 page.close() 自己那张页、末尾直接 process.exit，既不调 closeWorkPages
// 也不回收实例。空闲回收器的判据④「实例里有活页面就不关」从此每晚都放过它，瘦身 A 段四晚每晚白让路
// 55.3 MB。全仓只有 publish-pipeline\index.js 的 finally 调 closeWorkPages，同样裸奔的独立脚本有 40 个。
//
// 本文件不重写收尾口径：真正关页面的是 lib/helpers.js 的 closeWorkPages()（关所有非空白工作页 +
// 确保恰好剩一张空白页保活）。这里只加两层它单独覆盖不到的东西：
//   ① **异常也要收尾**：独立脚本的主 IIFE 有 6 个压根没挂 .catch，抛出时连自己那句 page.close() 都跑不到；
//   ② **process.exit 也要收尾**：process.exit() 不跑 finally（只跑 'exit' 监听器），而 'exit' 里只能同步
//      ⇒ 兜底动作交给一个子进程用 CDP HTTP 收（同 工具脚本\geo_chrome.js 的 guard() 思路，
//      但口径沿用 helpers 的 CLOSE_WORK_BLANK_RE，不再抄第五份空白页正则）。
//
// 用法（脚本侧只改一处，把主流程塞进回调）：
//   const { withBrowserCleanup } = require('../publish-pipeline/lib/browser-cleanup');
//   await withBrowserCleanup(async (ctx) => { ...原来的主流程... }, { browser, port: PORT, log });
// 已连好上下文就传 { ctx, port }；只有端口就传 { port }（内部用 lib/driver.js 的 connect 连上再传给你）。
//
// ⚠ 本文件**只管页面**，从不调 browser.close()、也不动实例生命周期（边界：不杀进程）。
//   要整机回收的脚本显式传 { recycle: true }，那时才走 driver.recycleInstance(port)。
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { closeWorkPages, CLOSE_WORK_BLANK_RE } = require('./helpers');

// 兜底子进程的动作：连不上 Playwright（父进程正在退出、CDP 可能已断），所以走裸 CDP HTTP。
// ⚠ 本机 node 连 127.0.0.1 会被系统代理拐走（geo_chrome.js 同一坑）——host 写死 + agent:false。
function cdpHttp(port, pathname, method, ms) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: method || 'GET',
      headers: { Host: `127.0.0.1:${port}` }, agent: false, timeout: ms || 2000 }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode} ${pathname}`));
        try { resolve(JSON.parse(buf)); } catch (_) { resolve(buf); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.end();
  });
}

// 收掉实例里所有非空白工作页，并保证**至少留一张空白页**。
// 为什么要先补空白页再关：Chrome 零页会整体退出进程（顺企这类「页面即会话」的站点会被打断），
// 而兜底路径没有 ctx.newPage() 可用。补不上（老 Chrome 不认 PUT /json/new）就**整轮放弃**——
// 宁可这次没收成、维持今天「留着页面」的现状，也不能让兜底反而把实例关掉。
async function sweepPages(port, log) {
  let list = [];
  try {
    const raw = await cdpHttp(port, '/json/list');
    list = (Array.isArray(raw) ? raw : []).filter((t) => t && t.type === 'page');
  } catch (e) {
    if (log) log(`   收尾兜底：port ${port} 取不到页面清单（${e.message}），跳过`);
    return { closed: 0, skipped: 'nolist' };
  }
  const work = list.filter((t) => !CLOSE_WORK_BLANK_RE.test(String(t.url || '')));
  if (!work.length) return { closed: 0, skipped: 'noworkpage' };
  const hasBlank = list.length > work.length;
  if (!hasBlank) {
    try { await cdpHttp(port, '/json/new?about:blank', 'PUT', 2000); } catch (_) {}
    let after = null;
    try { after = await cdpHttp(port, '/json/list'); } catch (_) {}
    const blanks = (Array.isArray(after) ? after : [])
      .filter((t) => t && t.type === 'page' && CLOSE_WORK_BLANK_RE.test(String(t.url || '')));
    if (!blanks.length) {
      if (log) log(`   收尾兜底：port ${port} 补不出空白保活页，放弃本轮（避免把实例关空）`);
      return { closed: 0, skipped: 'noblanepage' };
    }
  }
  let closed = 0;
  for (const t of work) {
    try { await cdpHttp(port, '/json/close/' + encodeURIComponent(t.id), 'GET', 1500); closed++; } catch (_) {}
  }
  if (log) log(`   收尾兜底：port ${port} 关工作页 ${closed} 个`);
  return { closed, skipped: null };
}

// 兜底钩子：父进程走到 process.exit（finally 被跳过）时，同步拉一个子进程把页面收掉。
// 为什么只能同步：'exit' 监听器里任何异步 I/O 都不会执行（geo_chrome.js:84-86 同一结论）。
// 返回「解除武装」的函数；port<=0 时返回空操作。
function installExitSweep(port, opts) {
  if (!(Number(port) > 0)) return () => {};      // 没有端口 = 兜底无从下手
  let done = false;
  const handler = () => {
    if (done) return;
    done = true;
    try {
      execFileSync(process.execPath, [__filename, '--sweep', String(port)],
        { stdio: 'ignore', timeout: opts.sweepTimeoutMs || 15000 });
    } catch (_) { /* 兜底失败不该把主流程带崩，交给空闲回收器 */ }
  };
  process.on('exit', handler);
  return () => { done = true; };
}

// 统一收尾包装。fn 的返回值原样透出；fn 抛出时先收尾再把异常扔回调用方。
// opts:
//   ctx      已拿到的 BrowserContext（脚本自己连过的用这个）
//   browser  Playwright Browser（内部取 browser.contexts()[0]）
//   port     实例端口：① 退出兜底用它；② 没有 ctx/browser 时收尾改走裸 CDP HTTP 扫这个端口
//   connect=false  只有端口、想让包装替你连好再传 ctx 给 fn 时置真（内部用 lib/driver.js 的 connect）
//   log      日志函数（缺省静默；--json 类脚本请传走 stderr 的，别污染 stdout 的纯 JSON）
//   passes=2 / settleMs=1500
//     ⚠ 这里默认 **2 轮**，与 helpers 的默认 1 轮不同，理由是实测：站点会在我们关完之后再自开一页
//     （头条后台把 mp-sw.js 开成标签页、顺企网提交后跳转都有先例），一轮收不干净就继续挡住回收器
//     判据④。独立脚本是「跑完就走」的场景，多等 settleMs 毫秒换一次干净现场，成本可接受；
//     发布主链路 index.js 每篇都要收尾，所以那边维持单轮（见 test-close-work-pages.js 的 D3 断言）。
//   recycle=false  为真时收尾后再回收整个实例（driver.recycleInstance(port)）
//   retries / ensureFn  仅 connect=true 时透传给 driver.connect
// fn(ctx, api)：ctx 可能为 null（只给了 port 的接法）；api.adopt(browserOrCtx[, port]) 把脚本自己
// 连到的那个对象交给包装——这样收尾走**首选口径**（helpers.closeWorkPages，含 passes/settleMs 与补空白页），
// 而不是裸 HTTP 兜底。port 只能在函数体里算出来的脚本（端口由 ports.portFor 现推）把 port 一起交给
// adopt，退出兜底钩子会在那一刻补装。一行 adopt 换更准的收尾，接脚本时优先用它。
async function withBrowserCleanup(fn, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : null;
  const passes = Math.max(1, Number(opts.passes) || 2);
  const settleMs = Math.max(0, opts.settleMs === undefined ? 1500 : Number(opts.settleMs));
  let port = Number(opts.port) || 0;
  let disarm = null;
  const arm = (p) => {
    const n = Number(p) || 0;
    if (n > 0 && !disarm) { if (!(port > 0)) port = n; disarm = installExitSweep(port, opts); }
  };
  if (port > 0) arm(port);
  let target = opts.ctx || null;
  if (!target && opts.browser) {
    try { target = opts.browser.contexts()[0] || null; } catch (_) { target = null; }
  }
  const api = {
    get port() { return port; },
    adopt(x, latePort) {
      arm(latePort);
      if (!x) return;
      const next = typeof x.contexts === 'function' ? (x.contexts()[0] || null) : x;   // 传 Browser 也吃
      if (next) target = next;
    },
  };
  try {
    if (!target && port > 0 && opts.connect) {
      // 惰性 require：driver.js 会拉起 playwright，不该让「只需要收尾」的脚本背这份开销
      const driver = require('./driver');
      const b = await driver.connect(port, { retries: opts.retries || 3, ensureFn: opts.ensureFn, log: log || (() => {}) });
      target = b.contexts()[0] || null;
      api.browser = b;
    }
    return await fn(target, api);
  } finally {
    let cleaned = false;
    let cleanupResult = null;
    try {
      if (target) {
        // ⚠ 这一句保持「单独一行、不接在 const 上」：test-browser-cleanup.js 的 ⑥ 变异体靠把整行
        //   注释掉来证明断言真能红；写成 `const r = await ...` 时注释掉会让下一句引用未初始化的 r（TDZ）。
        cleanupResult = await closeWorkPages(target, log, { passes, settleMs });
        // ⚠ 「收成过」才算数：这些脚本多数在收尾之前就 browser.close() 断开了连接，那时
        //   ctx.pages() 直接抛、closeWorkPages 安静返回 {closed:0,kept:0}——此时**不能**解除
        //   退出兜底，否则等于什么都没收（0927 那个实例就是这么连挂四晚的）。
        cleaned = !!(cleanupResult && (cleanupResult.closed > 0 || cleanupResult.kept > 0));
      } else if (port > 0) {
        cleanupResult = await sweepPages(port, log);   // 脚本没交回 ctx ⇒ 裸 HTTP 同一口径扫一遍
        cleaned = !!(cleanupResult && cleanupResult.closed > 0);
      }
      if (opts.recycle && port > 0) {
        const driver = require('./driver');
        const r = await driver.recycleInstance(port, log);
        if (log) log(`   收尾：实例 :${port} 已回收 ${JSON.stringify(r)}`);
        cleaned = true;   // 整机都回收了，退出兜底自然不必再动
      }
    } finally {
      if (cleaned && disarm) disarm();   // 只有真收成过才解除武装，否则留给退出兜底
    }
  }
}

// CLI：兜底子进程入口。⚠ 必须留在 require.main 闸门里——独立脚本 require 本文件时不能执行主流程
// （open-platform.js:463 那条「require 即执行」的教训同样适用）。
if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv[0] === '--sweep') {
    const port = Number(argv[1]);
    (async () => {
      const r = await sweepPages(port, (m) => process.stderr.write(String(m) + '\n'));
      process.stdout.write(JSON.stringify(r) + '\n');
      process.exit(0);
    })().catch((e) => { process.stderr.write('SWEEP_ERR ' + (e && e.message) + '\n'); process.exit(1); });
  } else {
    process.stdout.write('用法: node browser-cleanup.js --sweep <port>\n');
    process.exit(2);
  }
}

module.exports = { withBrowserCleanup, sweepPages, CLOSE_WORK_BLANK_RE };
