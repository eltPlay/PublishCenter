// test-close-work-pages.js —— 发布收尾「关工作页 + 补空白页」的回归测试
// 跑法: node scripts/test-close-work-pages.js
//
// 为什么要有：0918 根因——index.js 的收尾原来只关 page 一个变量，站点/适配器自己开的
// 标签页残留成「活页面」，把空闲回收器的判据④无限期挡住（示例企业A百家号/头条挂了 5 小时、
// 连累两晚瘦身 A 段）。修复=收尾统一走 lib/helpers.js 的 closeWorkPages()：
// 关掉所有非空白工作页、确保恰好剩一张空白页。本测试用**假 ctx**（无需真浏览器）
// 把这些行为钉死。接线断言（index.js 的 finally 必须调用它）也在里面。

const fs = require('fs');
const path = require('path');
const { closeWorkPages } = require(path.join(__dirname, '..', 'lib', 'helpers'));

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

// 假 page：url 可给字符串或抛错；close 可抛错；close 后会从 ctx 数组里移除（同真 Playwright 语义）
function fakeCtx(pageDefs, opts = {}) {
  const ctx = { __newPages: 0, __pages: [], __all: [] };
  ctx.pages = () => {
    if (opts.pagesThrows) throw new Error('browser disconnected');
    return ctx.__pages.slice();
  };
  ctx.newPage = async () => {
    ctx.__newPages++;
    const p = { __url: 'about:blank', __closed: false, url: () => p.__url,
                close: async () => {} };
    ctx.__pages.push(p); ctx.__all.push(p);
    return p;
  };
  for (const d of pageDefs) {
    const p = {
      __url: d.url, __closed: false,
      url() { if (d.urlThrows) throw new Error('target closed'); return this.__url; },
      async close() {
        if (d.closeThrows) throw new Error('close failed');
        this.__closed = true;
        const i = ctx.__pages.indexOf(this);
        if (i >= 0) ctx.__pages.splice(i, 1);
      },
    };
    ctx.__pages.push(p); ctx.__all.push(p);
  }
  return ctx;
}

(async () => {
  console.log('\nA. 成功路径（工作页 + 空白保活页都在）');
  const work = fakePageDefs => null; // 占位说明：页对象在下面逐个建，便于断言 __closed
  const ctxA = fakeCtx([
    { url: 'https://mp.toutiao.com/profile_v4/index' },
    { url: 'about:blank' },
  ]);
  const rA = await closeWorkPages(ctxA);
  const workPage = ctxA.__all.find((p) => p.__url.includes('toutiao'));
  assert('工作页被关', rA.closed === 1 && workPage.__closed === true, rA);
  assert('空白保活页保留、不重复补', rA.kept === 1 && rA.created === 0 && ctxA.__pages.length === 1, rA);

  console.log('\nB. 失败路径（只剩工作页——needs-login/中止后没有空白页）');
  const ctxB = fakeCtx([{ url: 'https://baijiahao.baidu.com/ui/登录页' }]);
  const rB = await closeWorkPages(ctxB);
  assert('登录页被关（与成功路径口径一致）', rB.closed === 1, rB);
  assert('关完零页 → 补一张空白保活页（Chrome 零页会整体退出）',
    rB.created === 1 && rB.kept === 1 && ctxB.__pages[0].__url === 'about:blank', rB);

  console.log('\nC. 中止路径（多开的标签页一个不漏）');
  const ctxC = fakeCtx([{ url: 'https://x.com/a' }, { url: 'https://x.com/b' }, { url: 'https://x.com/c' }]);
  const rC = await closeWorkPages(ctxC);
  assert('三个工作页全关、补一张空白页', rC.closed === 3 && rC.created === 1 && ctxC.__pages.length === 1, rC);

  console.log('\nD. 边界');
  const ctxD1 = fakeCtx([{ url: 'about:blank' }]);
  const rD1 = await closeWorkPages(ctxD1);
  assert('只有空白页 → 什么都不关', rD1.closed === 0 && rD1.created === 0, rD1);
  const ctxD2 = fakeCtx([]);
  const rD2 = await closeWorkPages(ctxD2);
  assert('零页实例 → 补空白页', rD2.created === 1, rD2);
  const ctxD3 = fakeCtx([{ url: 'chrome://version' }, { url: 'devtools://x' }, { url: 'file:///tmp/a.html' }]);
  const rD3 = await closeWorkPages(ctxD3);
  assert('chrome:// / devtools:// / file: 都算空白口径，不关', rD3.closed === 0 && rD3.kept === 3, rD3);
  const ctxD4 = fakeCtx([{ url: 'https://x.com/a', closeThrows: true }, { url: 'about:blank' }]);
  const rD4 = await closeWorkPages(ctxD4);
  assert('单个页面 close 抛错 → 不阻塞收尾，空白页照常保留', rD4.closed === 0 && ctxD4.__pages.length === 2, rD4);

  console.log('\nD2. 多轮收尾（治「迟开的页面」：头条后台会在关完之后才开出 mp-sw.js）');
  {
    const ctxL = fakeCtx([{ url: 'https://x.com/first' }]);
    const orig = ctxL.pages;
    let calls = 0;
    const late = {
      __url: 'https://mp.toutiao.com/profile_v4/mp-sw.js', __closed: false,
      url() { return this.__url; },
      async close() { this.__closed = true; const i = ctxL.__pages.indexOf(this); if (i >= 0) ctxL.__pages.splice(i, 1); },
    };
    ctxL.pages = () => { calls++; if (calls === 2) { ctxL.__pages.push(late); ctxL.__all.push(late); } return orig(); };
    const rL = await closeWorkPages(ctxL, null, { passes: 2, settleMs: 5 });
    assert('第一轮关掉首个工作页', rL.closed >= 1, rL);
    assert('第二轮把「迟开的页」也关掉（一轮收不干净就是它挡住回收器）', late.__closed === true, rL);
    assert('最终只剩空白保活页', ctxL.__pages.length === 1 && ctxL.__pages[0].__url === 'about:blank', rL);
    assert('回报轮数（日志文案用）', rL.passes === 2, rL);
    const rL1 = await closeWorkPages(fakeCtx([{ url: 'about:blank' }]), null);
    assert('默认仍是 1 轮（不改变旧行为）', rL1.passes === 1, rL1);
  }

  console.log('\nD3. 接线：多轮收尾是「备用能力」，默认单轮（0918 结论：实测那点残留是 service worker，不是页面）');
  const idxSrc = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert('index.js 用默认单轮（不引入每篇多 1 秒的开销）',
    /closeWorkPages\(browser && browser\.contexts\(\)\[0\], log\)/.test(idxSrc));
  const helpersSrc2 = fs.readFileSync(path.join(__dirname, '..', 'lib', 'helpers.js'), 'utf8');
  assert('helpers 保留 passes/settleMs 选项（需要时可多轮）',
    /opts\.passes/.test(helpersSrc2) && /opts\.settleMs/.test(helpersSrc2));
  assert('⚠ 诊断脚本别忘按 type 过滤：service worker 不是页面（我的临时检查脚本就栽在这）',
    /t\.type === 'page'/.test(fs.readFileSync(path.join(__dirname, '..', 'lib', 'cdp.js'), 'utf8')));
  const rD5 = await closeWorkPages(fakeCtx([], { pagesThrows: true }));
  assert('browser 已断开（pages 抛错）→ 安静返回', rD5.closed === 0 && rD5.created === 0, rD5);
  const rD6 = await closeWorkPages(null);
  assert('ctx 为 null（early-continue 路径没开浏览器）→ 安静返回', rD6.closed === 0 && rD6.created === 0, rD6);

  console.log('\nE. 接线存在性（index.js 的 finally 必须真的调用它——0911 接线教训）');
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert('index.js 引入了 closeWorkPages', /closeWorkPages/.test(src) && /require\('\.\/lib\/helpers'\)/.test(src));
  assert('finally 里调用了 closeWorkPages',
    /await closeWorkPages\(browser && browser\.contexts\(\)\[0\], log/.test(src));
  assert('旧的「只关 page」口径已移除', !/if \(page\) await page\.close\(\)/.test(src));
  const helpersSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'helpers.js'), 'utf8');
  assert('空白口径与 idle-close.js 一致（含 chrome:/devtools:）',
    /chrome:/.test(helpersSrc) && /devtools:/.test(helpersSrc));

  // 0918 实测抓到的另外两处同类泄漏：脚本「复用已开页面就不关」，把 mp.toutiao.com /
  //   mp.sohu.com 后台页长期留在实例里（实测跑完后实例里 4 个活页面）——同样改为统一收尾。
  for (const [f, label] of [['toutiao-article-status.js', '头条状态体检'],
                            ['fetch-sohu-published-links.js', '搜狐链接汇总']]) {
    const s = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert(label + '：引入了 closeWorkPages', /closeWorkPages/.test(s));
    assert(label + '：收尾调用了 closeWorkPages', /await closeWorkPages\(ctx/.test(s));
    assert(label + '：旧的「只关自己新建的页」已移除', !/if \(created\) await page\.close\(\)/.test(s));
    assert(label + '：--json 模式下收尾日志走 stderr（别污染 stdout 的纯 JSON）',
      /asJson \? console\.error : console\.log/.test(s));
  }

  // 0918：重复发布的根因——isDone 只在「排进队列之前」查，排队期间别人发完了也不复查。
  //   实测：同一测试稿在头条被发两次（两条都公开）。修法=拿到锁后重读 progress.json 复查。
  assert('index.js 拿到锁后重读 progress.json 复查完成状态',
    /state\.peek\(PROG\)/.test(src) && /state\.isDone\(fresh, k, wantMode\)/.test(src));
  assert('复查命中时跳过并注明原因（finally 会释放锁）',
    /排队期间已被其它进程发完/.test(src));

  console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('❌ 测试框架异常:', e); process.exit(1); });
