// test-browser-cleanup.js —— lib/browser-cleanup.js「统一收尾」的动态正反例测试（0928 新增）
//
// 为什么要有：check-script-browser-cleanup.js 只验**静态**事实（脚本里有没有 withBrowserCleanup/
//   closeWorkPages 的调用形态），而「接了线」≠「退出时真把页面收了」——0922 补 geo_chrome 接线时就是靠
//   test-geo-chrome-guard.js 那种假 CDP 夹具才把机制本身钉住的，本文件是它在独立脚本侧的对应物。
//
// 覆盖的判据（全部不需要真浏览器）：
//   ① 正常返回会收尾          —— 假 ctx（helpers.closeWorkPages 只吃 ctx.pages()/newPage()，无需 CDP）
//   ② 抛异常也要收尾          —— 异常仍原样抛回调用方
//   ③ process.exit 前收尾已发生 —— 真子进程 + 假 CDP HTTP（'exit' 监听器只能同步，所以必须开子进程）
//   ④ passes=2 能收掉第二轮迟开的页（并把「只跑一轮收不掉」做成反向对照，钉住 passes=2 这个默认值）
//   ⑤ 兜底扫描：只关非空白页；补不出空白保活页时整轮放弃（宁可没收成，也不能让收尾反过来把 Chrome 关空）
//   ⑥ 反向证明：把 closeWorkPages 那一行注释掉做成变异体，① 必须失效 ⇒ 证明本测试真的能红（0918 定论）
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-browser-cleanup.js
// ⚠ 假 CDP 端口被占用 ⇒ ③⑤ SKIP 且退出码 0（不判负），与 test-geo-chrome-guard.js 同一口径。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const WS = path.join(__dirname, '..', '..');
const LIB = path.join(WS, 'publish-pipeline', 'lib', 'browser-cleanup.js');
const NODE = process.execPath;
const PORT = 39222;                       // 假 CDP 端口，避让 9xxx（发布中心与企业实例段）

const T_WORK = { id: 'FAKE-W', type: 'page', url: 'https://dongguan.11467.com/info/post.htm' };
const T_BLANK = { id: 'FAKE-BLANK', type: 'page', url: 'about:blank' };

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

// ---------- 假 ctx（与 test-close-work-pages.js 同一语义：close 后从 pages() 里消失）----------
function fakeCtx(defs, opts = {}) {
  const ctx = { __pages: [], __all: [], __newPages: 0, __calls: 0 };
  const mkPage = (d) => {
    const p = {
      __url: d.url, __closed: false,
      url() { return this.__url; },
      async close() { this.__closed = true; const i = ctx.__pages.indexOf(this); if (i >= 0) ctx.__pages.splice(i, 1); },
    };
    ctx.__pages.push(p); ctx.__all.push(p);
    return p;
  };
  for (const d of defs) mkPage(d);
  ctx.newPage = async () => { ctx.__newPages++; return mkPage({ url: 'about:blank' }); };
  ctx.pages = () => {
    ctx.__calls++;
    if (opts.lateOnCall && ctx.__calls === opts.lateOnCall) ctx.__pages.push(mkPage(opts.late));
    return ctx.__pages.slice();
  };
  return ctx;
}

// ---------- 假 CDP HTTP（/json/list、/json/close/<id>、/json/new）----------
// 现场放在 holder.current 里，每条用例换一个对象，处理函数始终读它。
const holder = { current: null };
function mkState(pages, extra) {
  return Object.assign({ pages, closeCalls: [], listCalls: 0, newCalls: 0, newFails: false }, extra || {});
}
function startFakeCdp() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = req.url || '';
      const st = holder.current;
      const send = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (u.startsWith('/json/close/')) {
        const id = decodeURIComponent(u.slice('/json/close/'.length));
        if (st) { st.closeCalls.push(id); st.pages = st.pages.filter((p) => p.id !== id); }
        return send({ ok: true });
      }
      if (u.startsWith('/json/new')) {
        if (st) {
          st.newCalls++;
          if (st.newFails) return res.end('PUT /json/new is not supported');   // 老版本 Chrome 的形态
          st.pages.push({ id: 'FAKE-NEW', type: 'page', url: 'about:blank' });
        }
        return send({ id: 'FAKE-NEW', type: 'page', url: 'about:blank' });
      }
      if (u.startsWith('/json/version')) return send({ Browser: 'FakeChrome/1.0', webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/browser/fake` });
      if (u.startsWith('/json/list') || u === '/json') {
        if (st) st.listCalls++;
        return send((st ? st.pages : []).map((p) => ({ id: p.id, type: 'page', url: p.url })));
      }
      return send({});
    });
    srv.on('error', (e) => resolve({ srv: null, err: e }));
    srv.listen(PORT, '127.0.0.1', () => resolve({ srv }));
  });
}

const runChild = (args) => new Promise((resolve) => {
  // ⚠ 异步 spawn 等退出：spawnSync 会冻住本进程事件循环，假 CDP 处理不了任何请求（0922 实测踩到）
  const c = spawn(NODE, [__filename].concat(args), { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { err += d; });
  c.on('exit', (code) => resolve({ code, out, err }));
});

// ---------- 变异体：把 closeWorkPages 那一行注释掉，证明测试真的会红（⑥）----------
function makeMutant() {
  const src = fs.readFileSync(LIB, 'utf8');
  const line = src.split(/\r?\n/).find((l) => /await closeWorkPages\(target/.test(l));
  if (!line) throw new Error('找不到 closeWorkPages 调用行——lib 结构变了，先更新本测试的变异锚点');
  const mutated = src.replace(line, line.replace(/^(\s*)/, '$1// MUTATED-OFF '));   // 整行注释，不截半句（半句注释会让下一句踩 TDZ）
  if (mutated === src) throw new Error('变异未生效（锚点没命中）');
  const abs = (m) => 'require(' + JSON.stringify(path.join(WS, 'publish-pipeline', 'lib', m)) + ')';
  const fixed = mutated.replace("require('./helpers')", () => abs('helpers.js'))
    .replace("require('./driver')", () => abs('driver.js'));
  if (fixed === mutated && /require\('\.\//.test(mutated)) throw new Error('变异体里的相对 require 没改干净');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcl-mutant-'));
  const file = path.join(tmp, 'browser-cleanup-mutant.js');
  fs.writeFileSync(file, fixed, 'utf8');
  return { file, tmp };
}

// ---------- 子进程入口（③ 真退出路径）----------
if (process.argv[2] === '--child-exit') {
  (async () => {
    const { withBrowserCleanup } = require(LIB);
    const port = Number(process.argv[3]);
    await withBrowserCleanup(async (ctx) => {
      if (ctx) throw new Error('不该有 ctx：本例只交端口');
      process.exit(0);          // ⚠ 故意走 process.exit：finally 被跳过，收尾只剩退出兜底这一条路
    }, { port });
  })().catch(() => process.exit(9));
  return;
}
if (process.argv[2] === '--child-adopted') {
  (async () => {
    const { withBrowserCleanup } = require(LIB);
    const port = Number(process.argv[3]);
    const ctx = { pages: () => [], newPage: async () => ({ url: () => 'about:blank', close: async () => {} }) };
    await withBrowserCleanup(async (c, api) => { api.adopt(c); }, { ctx, port, settleMs: 5 });
    process.exit(0);            // 正常收尾完成后才退出 ⇒ 兜底不该再发一条 close
  })().catch(() => process.exit(9));
  return;
}

(async () => {
  const { withBrowserCleanup, sweepPages } = require(LIB);
  const { srv, err } = await startFakeCdp();
  const hasCdp = !!srv;
  if (!hasCdp) {
    const code = (err && err.code) || '';
    console.log('SKIP 假 CDP 端口 ' + PORT + ' 起不来' + (code === 'EADDRINUSE' ? '（已被占用）' : '（' + (err && err.message) + '）')
      + '——③⑤ 两类需要 CDP 的用例跳过，其余照常判');
  }

  console.log('\n① 正常返回会收尾');
  {
    const ctx = fakeCtx([{ url: 'https://mp.toutiao.com/profile_v4/graphic/publish' }, { url: 'about:blank' }]);
    const got = await withBrowserCleanup(async (c, api) => { api.adopt(c); return 'RETURNED'; }, { ctx, port: 0 });
    const work = ctx.__all.find((p) => p.__url.includes('toutiao'));
    assert('fn 返回值原样透出', got === 'RETURNED', got);
    assert('工作页被关掉', work.__closed === true, ctx.__pages.map((p) => p.__url));
    assert('空白保活页还在（不制造零页）', ctx.__pages.length === 1 && ctx.__pages[0].__url === 'about:blank');
  }

  console.log('\n② 抛异常也要收尾');
  {
    const ctx = fakeCtx([{ url: 'https://baijiahao.baidu.com/ui/list' }]);
    let caught = null, ret = null;
    try {
      ret = await withBrowserCleanup(async (c, api) => { api.adopt(c); throw new Error('boom'); }, { ctx });
    } catch (e) { caught = e; }
    assert('异常原样抛回调用方', !!(caught && caught.message === 'boom') && ret === null, caught && caught.message);
    assert('异常路径同样收掉了工作页', ctx.__all[0].__closed === true, ctx.__all[0].__closed);
    assert('零页 → 补了一张空白页', ctx.__pages.length === 1 && ctx.__pages[0].__url === 'about:blank', ctx.__pages.length);
  }

  console.log('\n④ passes=2 收掉第二轮迟开的页（默认口径）');
  {
    const ctx = fakeCtx([{ url: 'https://x.com/first' }], { lateOnCall: 2, late: { url: 'https://mp.toutiao.com/profile_v4/mp-sw.js' } });
    await withBrowserCleanup(async (c, api) => { api.adopt(c); }, { ctx, port: 0, settleMs: 5 });
    const latePage = ctx.__all.find((p) => p.__url.includes('mp-sw.js'));
    assert('第二轮把迟开的页也关掉了（一轮收不干净就继续挡住回收器判据④）',
      !!latePage && latePage.__closed === true, ctx.__pages.map((p) => p.__url));
    assert('默认就是 2 轮（脚本侧不必各自传参）', ctx.__calls >= 3, ctx.__calls);
    const ctx1 = fakeCtx([{ url: 'https://x.com/first' }], { lateOnCall: 2, late: { url: 'https://mp.toutiao.com/profile_v4/mp-sw.js' } });
    await withBrowserCleanup(async (c, api) => { api.adopt(c); }, { ctx: ctx1, port: 0, passes: 1, settleMs: 5 });
    const latePage2 = ctx1.__all.find((p) => p.__url.includes('mp-sw.js'));
    assert('反向对照：passes=1 收不到迟开的页（所以默认必须是 2）', latePage2.__closed === false, latePage2.__closed);
  }

  console.log('\n⑤ 兜底扫描（裸 CDP HTTP，同一空白页口径）');
  if (hasCdp) {
    holder.current = mkState([T_WORK, T_BLANK]);
    const r = await sweepPages(PORT, () => {});
    assert('只关非空白工作页', r.closed === 1 && holder.current.closeCalls.join() === T_WORK.id, holder.current.closeCalls);
    assert('空白页不动（实例不会因为收尾而零页退出）',
      holder.current.pages.length === 1 && holder.current.pages[0].id === T_BLANK.id, holder.current.pages);

    holder.current = mkState([{ id: 'ONLY-W', type: 'page', url: 'https://x.com/a' }], { newFails: true });
    const r2 = await sweepPages(PORT, () => {});
    assert('补不出空白保活页 ⇒ 整轮放弃、一条 close 都不发（宁可没收成也不把实例关空）',
      r2.closed === 0 && r2.skipped === 'noblanepage' && holder.current.closeCalls.length === 0, r2);

    holder.current = mkState([{ id: 'ONLY-W2', type: 'page', url: 'https://x.com/b' }]);
    const r3 = await sweepPages(PORT, () => {});
    assert('零空白现场但 /json/new 可用 ⇒ 先补空白页再关工作页',
      r3.closed === 1 && holder.current.newCalls === 1 && holder.current.closeCalls.join() === 'ONLY-W2',
      { r3, closes: holder.current.closeCalls, news: holder.current.newCalls });

    holder.current = mkState([]);
    const r4 = await sweepPages(PORT, () => {});
    assert('实例在但一张页都没有 ⇒ 不动手', r4.closed === 0 && r4.skipped === 'noworkpage', r4);
    const r5 = await sweepPages(PORT + 1, () => {});
    assert('端口上没有实例（连不上）⇒ 安静跳过，不把主流程带崩', r5.closed === 0 && r5.skipped === 'nolist', r5);
  } else console.log('  （跳过）');

  console.log('\n⑥ 反向证明：注释掉 closeWorkPages 后，① 必须失效');
  {
    let m = null;
    try {
      m = makeMutant();
      const mut = require(m.file);
      const ctx = fakeCtx([{ url: 'https://mp.toutiao.com/profile_v4/graphic/publish' }, { url: 'about:blank' }]);
      await mut.withBrowserCleanup(async (c, api) => { api.adopt(c); }, { ctx, port: 0 });
      const work = ctx.__all.find((p) => p.__url.includes('toutiao'));
      assert('变异体（收尾调用被注释掉）确实**没有**关页面 ⇒ 上面那批断言是真能红的',
        work.__closed === false, work.__closed);
    } catch (e) {
      assert('变异体构造成功', false, e.message);
    } finally {
      if (m) { try { fs.rmSync(m.tmp, { recursive: true, force: true }); } catch (e) {} }
    }
  }

  console.log('\n③ process.exit 路径：退出兜底真的发了 close');
  if (hasCdp) {
    holder.current = mkState([{ id: 'EXIT-W', type: 'page', url: 'https://dongguan.11467.com/info/exit.htm' }, T_BLANK]);
    const c1 = await runChild(['--child-exit', String(PORT)]);
    assert('子进程走 process.exit 退出码 0', c1.code === 0, { code: c1.code, err: c1.err.slice(0, 200) });
    assert('finally 被 process.exit 跳过后，退出兜底仍把那条工作页收了',
      holder.current.closeCalls.includes('EXIT-W'), holder.current.closeCalls);

    holder.current = mkState([{ id: 'ADOPT-W', type: 'page', url: 'https://x.com/adopt' }, T_BLANK]);
    const c2 = await runChild(['--child-adopted', String(PORT)]);
    assert('已交回 ctx 的脚本正常收尾后才 exit ⇒ 兜底不重复动手（不干扰同时在用该实例的别的进程）',
      c2.code === 0 && holder.current.closeCalls.length === 0, { code: c2.code, closes: holder.current.closeCalls });
    srv.close();
  } else console.log('  （跳过）');

  console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('❌ 测试框架异常:', e); process.exit(1); });
