// test-geo-chrome-guard.js —— geo_chrome.js「退出兜底」的动态正反例测试（0922 新增）
//
// 为什么要有：selfcheck「1m」节验的是**静态**事实（脚本里有没有 require geo_chrome / 装 guard() /
//   建页是否走 geoChrome.newPage），验不了机制本身——「接了线」不等于「退出时真会收页面」。
//   0922 补 del_rejected_tasks.js 接线时，宿主守卫禁止会话内起后台 Chrome（WMI 法被拦），
//   真机端到端测不了 ⇒ 改用一个**假 CDP HTTP 端点**在 9222 上冒充那个 Chrome：
//   geo_chrome 只依赖 /json/version、/json/list、/json/close/<id> 三个 HTTP 端点，
//   所以不开浏览器也能把「建页 → 登记 target → 退出 → close-mine 收掉自己那条」整条链跑通。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-geo-chrome-guard.js
// 判据：① 建过页的进程退出 → 恰好发出 close(FAKE-B)；② 没建页的进程退出 → 一条 close 都不发
//       （登记为空什么都不关，防误伤并发进程）；③ 两条路径都不得 close 到别人的 FAKE-A。
// ⚠ 9222 若被真 Chrome 占用 → SKIP 且退出码 0（不判负）：宁可跳过，也不跟真实 GEO 链路抢端口。
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const WS = path.join(__dirname, '..', '..');
const GEO_CHROME = path.join(WS, '工具脚本', 'geo_chrome.js');
const PORT = 9222;
const NODE = process.execPath;

const T_A = { id: 'FAKE-A', type: 'page', url: 'https://fake.test/a' };
const T_B = { id: 'FAKE-B', type: 'page', url: 'https://fake.test/b' };

let listCalls = 0;
const closeCalls = [];
let versionCalls = 0;

function json(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function startFake() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = req.url || '';
      if (u.startsWith('/json/version')) {
        versionCalls++;
        return json(res, { Browser: 'FakeChrome/1.0', webSocketDebuggerUrl: `ws://127.0.0.1:${PORT}/devtools/browser/fake` });
      }
      if (u.startsWith('/json/list')) {
        listCalls++;
        // 第一次：只有 A（建页前的现场）；之后：A + B（B 就是"本进程刚开的那条"）
        return json(res, listCalls === 1 ? [T_A] : [T_A, T_B]);
      }
      if (u.startsWith('/json/close/')) {
        closeCalls.push(decodeURIComponent(u.slice('/json/close/'.length)));
        return json(res, { ok: true });
      }
      return json(res, {});
    });
    srv.on('error', (e) => resolve({ srv: null, err: e }));
    srv.listen(PORT, '127.0.0.1', () => resolve({ srv }));
  });
}

// ---- 子进程侧：真装 guard、真建页、故意不 close 就 exit（guard 是唯一收尾路径）----
function childMain(mode) {
  const g = require(GEO_CHROME);
  g.guard();
  const ctx = { newPage: async () => ({ __fake: true }) };
  (async () => {
    if (mode === 'page') await g.newPage(ctx);
    process.exit(0);   // ⚠ 故意不 page.close()：走 guard 的 process.on('exit')
  })();
}

if (process.argv[2] === '--child') return childMain(process.argv[3] || 'page');

// ---- 主流程 ----
(async () => {
  const { srv, err } = await startFake();
  if (!srv) {
    const code = (err && err.code) || '';
    if (code === 'EADDRINUSE') {
      console.log('SKIP 9222 已被占用（真 Chrome 在跑）——本条不判负，等实例释放后再跑');
      process.exit(0);
    }
    console.log('FAIL 假 CDP 服务起不来: ' + (err && err.message));
    process.exit(1);
  }

  const results = [];
  // ⚠ 必须用**异步** spawn 等退出，不能用 spawnSync：spawnSync 期间本进程事件循环被冻住，
  //    假 CDP 服务虽在 listen 却处理不了任何请求，子进程只能一路 timeout（0922 实测踩到，
  //    症状是 version/list/close 全 0 次而子进程 exit 0——形似"没接线"，其实是测试自己憋住了）。
  const run = (label, mode) => new Promise((resolve) => {
    const c = spawn(NODE, [__filename, '--child', mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => resolve({ label, mode, status: code, stderr: String(err).trim().slice(0, 150) }));
  });

  // 正例：建了页 → 退出必须收掉自己那条
  const before1 = closeCalls.length;
  results.push(await run('建页后退出', 'page'));
  const got1 = closeCalls.slice(before1);

  // 反例：没建页 → 退出一条都不许收
  const before2 = closeCalls.length;
  results.push(await run('没建页就退出', 'nopage'));
  const got2 = closeCalls.slice(before2);

  srv.close();

  const checks = [
    ['子进程都正常退出（exit 0）', results.every((x) => x.status === 0), results.map((x) => x.label + '=' + x.status).join(' ')],
    ['建页的进程恰好收掉 FAKE-B', got1.length === 1 && got1[0] === 'FAKE-B', '实得 [' + got1.join(', ') + ']'],
    ['没建页的进程一条都不收', got2.length === 0, '实得 [' + got2.join(', ') + ']'],
    ['两条路径都没误伤别人的 FAKE-A', !closeCalls.includes('FAKE-A'), 'close 全量 [' + closeCalls.join(', ') + ']'],
    ['newPage 确实读过 target 清单（差集判据生效）', listCalls >= 3, 'list 调用 ' + listCalls + ' 次'],
  ];

  let bad = 0;
  for (const [name, okv, detail] of checks) {
    if (!okv) bad++;
    console.log((okv ? 'PASS ' : 'FAIL ') + name + '  —— ' + detail);
  }
  console.log('\n汇总: ' + (checks.length - bad) + '/' + checks.length + (bad ? ' 有失败' : ' 全通过') +
    '（假 CDP：version ' + versionCalls + ' 次 / list ' + listCalls + ' 次 / close ' + closeCalls.length + ' 次）');
  process.exit(bad ? 1 : 0);
})();
