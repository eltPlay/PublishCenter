#!/usr/bin/env node
// toutiao-article-status.js —— 头条号「这篇到底对外公开了没有」的批量体检。
//
// 为什么需要它（0917 用户实测 + 观察）：
//   头条后台「作品管理」对**公开**与**未公开**的稿子**一律显示「已发布」**——光看后台看不出来。
//   0917 实测判别字段（后台接口 /api/feed/mp_provider/v1/）：
//     未公开： articleBase.visibilityLevel = 15，且带 reviewInfo{status:3, isLiveFull:1}，**展现个位数（0/1）**
//     已公开： visibilityLevel = 45，无 reviewInfo，展现几百起
//   用户 0917 的观察「凡是展现量个位数的都是 404」与实测完全吻合 → 本脚本把这条做成机器判定。
//   ⚠ 0924 补第三档（示例企业B头条号首发 2 篇实测）：**visibilityLevel = 0（reviewInfo.status=1）＝审核未出**。
//     此刻访客打开同样是「内容不存在」，但**约 20 分钟后两篇同时自翻 40、show_share 转 true**——
//     与 15（限流：改内容重发无效、只能删稿重发）处置方向完全相反。旧判据把 ≤15 一律报「未公开」，
//     会把"再等一会儿就好"的稿子读成"被平台限流"，进而诱发错误的删稿/补发。
//     现 verdict 三档：pending（≤1）/ unpublic（≤15）/ public（>15），判据函数在文件顶部、带 --selftest。
//   guest 侧表现：未公开的 https://www.toutiao.com/article/<gid>/ 返回「抱歉，你访问的内容不存在」。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\toutiao-article-status.js 示例企业A [--pages 6] [--json] [--unpublic-only]
//   实例不在线时**本脚本自己拉起**（1013 加兜底：走 lib/driver.js 的 ensureChrome，与发布链路同一套
//     端口/profile/无头策略；根因见下面 connectOrLaunch 的注释）。要手工预拉也行：
//     node publish-pipeline\scripts\open-platform.js <企业> toutiao —— 但那条是「给人看页面」的路径
//     （会把无头实例重开成有头、落结果核查页、写 watch 心跳），兜底不走它。
//
// 0917 追加：**顺带报账号级处罚**（用户定）。头条的「账号处罚」与「单篇不公开」是两个独立机制
//   （前者记在激励计划/分成/首发功能上，后者是单篇 visibilityLevel），后台只在发布页用一段
//   弹窗提示暴露，不刷新页面根本看不到。实测取证（0917）：
//     发布页每次进入都会请求 mp/agw/diversity/publish/strategy/v1/check，响应里
//       · claim_exclusive_permission.ope_card.url 内嵌（URL 编码的）平台原文，如
//         「暂无法声明首发：近期由于频繁发布平台不鼓励的首发内容，已取消加入"首发激励计划"，
//           并冻结"声明首发"功能使用权限为期 14 天，将于 9 月 19 日后恢复。若再次发布类似内容，
//           将永久关闭"头条首发"功能」
//       · exclusive.exclusive_project_data = { status, claim_vv_rate, claim_vv_rate_limit,
//           punish_cnt, punish_cnt_limit, limit_date_time, update_date }
//       · suppression = { block_publish, first_enter_max, daily_max, ... }（**不是发文额度**：
//           block_publish=false 即发文未被拦；daily_max=1 是弹窗展示频率，别读成「每天 1 篇」）
//     ⚠ 头条后台**没有发文篇数额度计数器**（编辑器页与 strategy 接口都没有「已发/剩余」字段），
//       额度只能按官方规则推算：单日发布总量 ≤50 条。
//
// 退出码：0 正常；1 = 存在「未公开」篇目（可当发布收尾门禁用）；2 = 连不上实例；3 = 拿不到数据接口模板；
//        ⚠ 0924：「审核未出」（pending）**不计入退出码 1**——它不是终态判定，等一会儿复跑即可；
//          但会在汇总行单列篇数并在明细里给 🔶 标记，别把它读成"都公开了"。
//        自测：node toutiao-article-status.js --selftest（判据三档 + 正反两向 + 第二重判据的轴；1013 起再加 9 条「实例兜底」分支用例，含「在线时不许自拉」这条反向断言）。
//        加 --strict 时，账号处罚在生效（status 非 0）或发文被拦（block_publish）也计入退出码 1。

const path = require('path');
const ROOT = path.dirname(path.dirname(__dirname));
const pw = require(path.join(ROOT, 'publish-pipeline', 'node_modules', 'playwright'));
const { portFor } = require(path.join(ROOT, 'publish-pipeline', 'auth-manager', 'ports.js'));
const { closeWorkPages } = require(path.join(ROOT, 'publish-pipeline', 'lib', 'helpers'));
const fs = require('fs');
const driver = require(path.join(ROOT, 'publish-pipeline', 'lib', 'driver.js'));
driver.enableExitCleanup();   // 1208：异常/退出也要关掉本进程自己拉起的实例（复用的不动）
const store = require(path.join(ROOT, 'publish-pipeline', 'auth-manager', 'store.js'));

const ent = process.argv[2] || '示例企业A';
const argOf = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const pages = parseInt(argOf('--pages', '6'), 10);
const asJson = process.argv.includes('--json');
const onlyBad = process.argv.includes('--unpublic-only');
const strict = process.argv.includes('--strict');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 官方口径（规范/各平台写法规范.md 3.6）：单日发布总量 ≤50 条。用于把「今天已发几篇」换算成剩余额度。
const DAILY_PUBLISH_CAP = 50;

// ---------- 实例兜底（1013 新增，依赖注入版好让分支能被测到）----------
// 为什么需要：0922 起「平台级跑完即关」默认开（config.recycleDefault），头条发完最后一篇就回收实例，
//   而本脚本原来只 connect 一次、连不上就退 2 ⇒ index.js 收尾那道自动核验连续两天（10-12、10-13）都报
//   `backend-list-unreadable`，`visLevel` 数字永远取不到（republish 那条 open-platform + 固定 6 秒的
//   二线兜底也不够——实测端口要 ~30 秒才绑上）。
// 为什么走 lib/driver.js 而不是 spawn open-platform.js：后者是「给人看页面」的路径（把无头实例重开成
//   有头、落结果核查页、写 watch 心跳），本脚本要的是与**发布链路同一套**端口/profile/无头策略的机器实例；
//   两套拉起逻辑并存必然漂。
const firstLine = (e) => String((e && e.message) || e || '').split('\n')[0].slice(0, 140);

/** 与 index.js 的 headlessFor 同判据：平台级 headless 优先，缺省回全局 cfg.headless。 */
function headlessForPlatform(cfg, pname) {
  const pf = (cfg && cfg.platforms && cfg.platforms[pname]) || {};
  return pf.headless !== undefined ? !!pf.headless : !!(cfg && cfg.headless);
}

/** 头条实例的端口/profile/chromePath 配置（与 index.js 构造 pcfg 的字段同源）。 */
function buildToutiaoPcfg(cfg, ent, port) {
  const pf = (cfg.platforms && cfg.platforms.toutiao) || {};
  const pcfg = Object.assign({ name: 'toutiao' }, pf, {
    chromePath: cfg.chromePath,
    browser: pf.browser || cfg.browser,
    enterprise: ent,
    profileDir: store.profileDir(ent, 'toutiao'),
    port,
  });
  return pcfg;
}

/**
 * connect 失败 → ensure 自拉 → 轮询等端口就绪（上限 20×1.5s）→ 再连一次。
 * 返回 { browser, launched }；任何一步彻底失败都 throw（由调用方映射成退出码 2）。
 * 纯依赖注入：connect/ensure/probe/sleep/log 全部可换夹具，回归测试据此逐分支逼红。
 */
async function connectOrLaunch(deps) {
  const { connect, ensure, probe, sleep, log } = deps;
  try { return { browser: await connect(), launched: false }; }
  catch (e1) {
    log('  实例不在（' + firstLine(e1) + '）→ 兜底自拉头条实例');
    try { ensure(); }
    catch (e2) { throw new Error('自拉失败：' + firstLine(e2) + '｜原始：' + firstLine(e1)); }
    let up = false;
    for (let i = 0; i < 20; i++) { if (probe()) { up = true; break; } await sleep(1500); }
    if (!up) throw new Error('自拉后端口 30 秒内未就绪｜原始：' + firstLine(e1));
    try { return { browser: await connect(), launched: true }; }
    catch (e3) { throw new Error('自拉后仍连不上：' + firstLine(e3)); }
  }
}

// 把 ope_card 里那段 URL 编码的平台原文解出来（它是「账号到底被罚了什么」的唯一出处）
function decodePenaltyNotice(perm) {
  const url = perm && perm.ope_card && perm.ope_card.url;
  if (!url) return null;
  const m = /data=([^&]+)/.exec(url);
  if (!m) return null;
  try {
    const d = JSON.parse(decodeURIComponent(m[1]));
    return { title: d.title || '', text: d.subTitle || d.subtitle || '' };
  } catch (e) { return null; }
}

// ---------- 判据（0924 提到顶层，好让 --selftest 直接测；主流程与 toutiao-republish.js 都吃这一份）----------
// 三档：pending＝审核未出（0924 实测约 20 分钟自翻 40）｜unpublic＝限流不公开（0917 的 15）｜public＝对外可访问。
// ⚠ visibilityLevel 字段缺失时**有意沿用旧口径按 public 处理**（0917 语料里只有公开稿带全字段；
//   改成"未知"会把存量公开稿一起误伤，且第二重判据 show_share 仍会报警）——别当 bug 顺手改。
const PENDING_MAX = 1;      // 0924 实测：0 与 1 都属审核未出
const UNPUBLIC_MAX = 15;    // 0917 实测：15 ＝ 平台主动限制分享与收录（访客 404）
function verdictOf(r) {
  const v = r.visibilityLevel === undefined ? 99 : Number(r.visibilityLevel);
  if (v <= PENDING_MAX) return 'pending';
  return v <= UNPUBLIC_MAX ? 'unpublic' : 'public';
}
// 第二重判据（show_share）只在「公开 / 非公开」这条轴上与主判据比对——
// 直接拿字符串等值比会把每一篇审核中的稿都报成"两重判据不一致"（pending 同样 show_share=false）。
const publicAxis = (v) => v === 'public';
function splitVerdicts(rows) {
  const s = { pub: 0, unpub: 0, pending: 0 };
  for (const r of rows) {
    if (r.verdict === 'public') s.pub++;
    else if (r.verdict === 'pending') s.pending++;
    else s.unpub++;
  }
  return s;
}

// --selftest 的两段：①判据三档（verdictOf/publicAxis/splitVerdicts）②实例兜底分支（connectOrLaunch 等）。
// 第二段是 1013 加的——`selfcheck` 已经在跑 `--selftest` 并卡退码（见 runtime/selfcheck.js 的头条判据那条），
// 所以把兜底分支并进这个入口就自动接线，不另开扫描面。
const FALLBACK_CASES = 9;

/** 用假夹具把 connectOrLaunch 的每条分支逼出来（含"它必须不自拉"这条反向断言）。 */
async function fallbackSelftest() {
  const noop = () => {};
  const noSleep = async () => {};
  const out = [];
  const push = (name, ok, want, got) => out.push([name, ok, want, got]);

  // 抛异常也算**具名红**——不兜住的话一个用例炸会连带吞掉后面所有结论（1013 变异测试实测到）
  const guard = async (fn) => { try { return { r: await fn() }; } catch (e) { return { err: firstLine(e) }; } };

  // ① 反向：实例在线时**绝不允许**自拉（否则每次体检都会多拉一个浏览器）
  {
    let ensureCalls = 0;
    const g = await guard(() => connectOrLaunch({ connect: async () => 'B', ensure: () => { ensureCalls++; }, probe: () => true, sleep: noSleep, log: noop }));
    const r = g.r || {};
    push('反向：实例在线时不自拉', !g.err && r.launched === false && ensureCalls === 0, 'launched=false 且 ensure 调用 0 次', g.err ? '抛异常：' + g.err : 'launched=' + r.launched + ', ensure=' + ensureCalls);
  }
  // ② 正向：连不上 → 自拉一次 → 轮询到端口就绪 → 第二次连上
  {
    let n = 0, ensureCalls = 0, probes = 0;
    const g = await guard(() => connectOrLaunch({
      connect: async () => { n++; if (n === 1) throw new Error('ECONNREFUSED'); return 'B'; },
      ensure: () => { ensureCalls++; }, probe: () => { probes++; return probes >= 3; }, sleep: noSleep, log: noop,
    }));
    const r = g.r || {};
    push('兜底：连不上→自拉→等端口→再连', !g.err && r.launched === true && ensureCalls === 1 && probes === 3, 'launched=true, ensure=1, probe=3', g.err ? '抛异常：' + g.err : 'launched=' + r.launched + ', ensure=' + ensureCalls + ', probe=' + probes);
  }
  // ③ 自拉本身失败：错误里必须同时留下「自拉失败」和**原始原因**（吞根因＝下次排障又从零开始）
  {
    let msg = '';
    try { await connectOrLaunch({ connect: async () => { throw new Error('连不上CDP'); }, ensure: () => { throw new Error('未找到 Chrome'); }, probe: () => true, sleep: noSleep, log: noop }); } catch (e) { msg = e.message; }
    push('自拉失败：同时报「自拉失败」与原始原因', /自拉失败：未找到 Chrome/.test(msg) && /原始：连不上CDP/.test(msg), '含「自拉失败：未找到 Chrome」+「原始：连不上CDP」', msg.slice(0, 90));
  }
  // ④ 端口等不到就绪：必须报「未就绪」，且轮询上限真的是 20（被改成 1 就会静默放行＝这道门形同虚设）
  {
    let sleeps = 0, msg = '';
    try { await connectOrLaunch({ connect: async () => { throw new Error('x'); }, ensure: noop, probe: () => false, sleep: async () => { sleeps++; }, log: noop }); } catch (e) { msg = e.message; }
    push('端口始终不起：报未就绪且轮询上限=20', /30 秒内未就绪/.test(msg) && sleeps === 20, '含「30 秒内未就绪」且 sleep 调用 20 次', 'sleeps=' + sleeps + ', msg=' + msg.slice(0, 40));
  }
  // ⑤ 自拉后第二次仍连不上：单独报因，别和「自拉失败」混成一条
  {
    let msg = '';
    try { await connectOrLaunch({ connect: async () => { throw new Error('还是连不上'); }, ensure: noop, probe: () => true, sleep: noSleep, log: noop }); } catch (e) { msg = e.message; }
    push('自拉后仍连不上：报「自拉后仍连不上」', /自拉后仍连不上/.test(msg) && !/自拉失败/.test(msg), '只含「自拉后仍连不上」', msg.slice(0, 90));
  }
  // ⑥⑦⑧ 无头策略：必须与 index.js 的 headlessFor 同判据（平台级覆盖全局 → 回全局 → 空配置不炸）
  push('无头策略：平台级 headless 覆盖全局', headlessForPlatform({ headless: true, platforms: { toutiao: { headless: false } } }, 'toutiao') === false, 'false（跟随平台级）', String(headlessForPlatform({ headless: true, platforms: { toutiao: { headless: false } } }, 'toutiao')));
  push('无头策略：平台级缺省回全局', headlessForPlatform({ headless: true, platforms: {} }, 'toutiao') === true, 'true（跟随全局）', String(headlessForPlatform({ headless: true, platforms: {} }, 'toutiao')));
  push('无头策略：cfg 缺失不抛', headlessForPlatform(null, 'toutiao') === false, 'false 而非异常', String(headlessForPlatform(null, 'toutiao')));
  // ⑨ pcfg 与发布链路同源：profileDir=profiles/<企业>/toutiao、端口按企业×平台、chromePath 取 config
  {
    const c = buildToutiaoPcfg({ chromePath: 'chrome-win64/chrome.exe', headless: true, platforms: { toutiao: { loginUrl: 'X' } } }, '示例企业A', 9231);
    const okc = /[\\/]示例企业A[\\/]toutiao$/.test(c.profileDir) && c.port === 9231 && c.chromePath === 'chrome-win64/chrome.exe' && c.loginUrl === 'X' && c.enterprise === '示例企业A';
    push('pcfg 与发布链路同源（profile/port/chromePath/平台字段）', okc, 'profileDir 结尾=示例企业A/toutiao 且 port=9231 且带平台字段', c.profileDir + ' | ' + c.port + ' | ' + c.loginUrl);
  }
  return out;
}

if (process.argv.includes('--selftest')) {
  (async () => {
  const cases = [
    ['visLevel 0 → 审核未出', verdictOf({ visibilityLevel: 0 }), 'pending'],
    ['visLevel 1 → 审核未出', verdictOf({ visibilityLevel: 1 }), 'pending'],
    ['visLevel 15 → 限流不公开', verdictOf({ visibilityLevel: 15 }), 'unpublic'],
    ['visLevel 20 → 公开', verdictOf({ visibilityLevel: 20 }), 'public'],
    ['visLevel 40 → 公开', verdictOf({ visibilityLevel: 40 }), 'public'],
    ['visLevel 45 → 公开', verdictOf({ visibilityLevel: 45 }), 'public'],
    ['字段缺失 → 公开（有意保留的旧口径）', verdictOf({}), 'public'],
    ['反向：0 不得再被报成「未公开」（0924 的错判）', verdictOf({ visibilityLevel: 0 }) === 'unpublic', false],
    ['反向：15 不得被报成公开', verdictOf({ visibilityLevel: 15 }) === 'public', false],
    ['反向：40 不得被报成未公开', verdictOf({ visibilityLevel: 40 }) === 'unpublic', false],
    ['pending 与 unpublic 同属「非公开」轴（不算判据冲突）', publicAxis('pending') === publicAxis('unpublic'), true],
    ['pending 与 public 分属两轴', publicAxis('pending') === publicAxis('public'), false],
    ['计数分桶', JSON.stringify(splitVerdicts([{ verdict: 'pending' }, { verdict: 'unpublic' }, { verdict: 'public' }, { verdict: 'public' }])), '{"pub":2,"unpub":1,"pending":1}'],
  ];
  let fail = 0;
  for (const [name, got, want] of cases) {
    if (got !== want) { fail++; console.log('  ✗ ' + name + ' —— 期望 ' + JSON.stringify(want) + '，实得 ' + JSON.stringify(got)); }
    else console.log('  ✓ ' + name);
  }
  for (const [name, ok, want, got] of await fallbackSelftest()) {
    if (!ok) { fail++; console.log('  ✗ ' + name + ' —— 期望 ' + want + '，实得 ' + got); }
    else console.log('  ✓ ' + name);
  }
  const total = cases.length + FALLBACK_CASES;
  console.log(fail ? '\nFAIL：' + fail + '/' + total + ' 条不符——判据退回会把「审核未出」读成「被限流」；兜底分支退回会让收尾核验又变回「实例不在就直接放弃」'
    : '\nPASS：' + total + '/' + total + ' 全绿（判据 ' + cases.length + ' 条 + 实例兜底 ' + FALLBACK_CASES + ' 条）');
  process.exit(fail ? 1 : 0);
  })();
  return;   // CommonJS 顶层 return：阻止下面的主流程 IIFE 启动（否则自测会顺带真连一次实例）
}

(async () => {
  const port = portFor(ent, 'toutiao');
  let browser;
  {
    const appCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'publish-pipeline', 'config.json'), 'utf8'));
    const pcfg = buildToutiaoPcfg(appCfg, ent, port);
    const hl = headlessForPlatform(appCfg, 'toutiao');
    const ensure = () => driver.ensureChrome(pcfg, { headless: hl, startMinimized: true });
    let res;
    try {
      res = await connectOrLaunch({
        connect: () => pw.chromium.connectOverCDP('http://127.0.0.1:' + port),
        ensure, probe: () => !!driver.probe(port), sleep,
        log: (m) => (asJson ? console.error : console.log)(m),   // --json 时 stdout 必须留给纯 JSON（0918 实测）
      });
    } catch (e) {
      console.error('连不上也拉不起 CDP ' + port + '：' + firstLine(e) + '；可手工跑 `node publish-pipeline\\scripts\\open-platform.js ' + ent + ' toutiao`');
      process.exit(2);
    }
    if (res.launched) (asJson ? console.error : console.log)('  ✅ 兜底实例已拉起（:' + port + '，无头=' + hl + '），继续体检');
    browser = res.browser;
  }
  const ctx = browser.contexts()[0];
  // 复用已开的落地页（省一次导航）；**收尾一律走下面的 cleanup()**，不再「复用就不关」——
  // 0918 实测：那样会把 graphic/articles 这类后台页长期留在实例里，空闲回收器的判据④
  // （页面上有活内容不关）就无限期挡住它，正是当晚「实例挂 5 小时没被回收」的同一类失效。
  // cleanup 关完全部工作页后会补一张空白页，所以既不留活页面、也不会让 headless Chrome 退出。
  // ⚠ 收尾日志在 --json 模式下必须走 stderr：stdout 是给调用方解析的纯 JSON
  //   （toutiao-republish.js 会 JSON.parse 本脚本的输出，混一行文字就整段解析失败——0918 实测）
  const cleanup = async () => {
    try { await closeWorkPages(ctx, (m) => (asJson ? console.error : console.log)(m)); } catch (e) {}
    // 1208：兜底自拉的实例由本进程负责关；复用别人已开的实例不记也不关
    try { await driver.recycleLaunched((m) => (asJson ? console.error : console.log)(m)); } catch (e) {}
  };
  let created = false;
  let page = ctx.pages().find((p) => p.url().includes('mp.toutiao.com'));
  if (!page) { page = await ctx.newPage(); created = true; }
  if (!page.url().includes('mp.toutiao.com')) {
    await page.goto('https://mp.toutiao.com/profile_v4/graphic/articles', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(6000);
  }

  // ⚠ 别手拼接口 URL（少了 visited_uid 等参数会返回空列表，0917 实测）——
  //   先让页面自己发一次，把那条真实请求 URL 当模板，只改 offset。
  let tpl = null;
  page.on('request', (r) => { if (!tpl && /mp_provider\/v1/.test(r.url())) tpl = r.url(); });
  if (!tpl) {
    await page.goto('https://mp.toutiao.com/profile_v4/graphic/articles', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(9000);
  }
  if (!tpl) { console.error('拿不到列表接口模板（页面没发 mp_provider/v1 请求）'); await cleanup(); process.exit(3); }

  // 账号处罚：进一次发布页，抓它自己发的 strategy 请求（成功/失败都不影响主结果）
  let strategy = null;
  const onResp = async (res) => {
    if (strategy || !/publish\/strategy\/v1\/check/.test(res.url())) return;
    try { strategy = JSON.parse(await res.text()); } catch (e) { /* 非 JSON，忽略 */ }
  };
  page.on('response', onResp);
  try {
    await page.goto('https://mp.toutiao.com/profile_v4/graphic/publish', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(8000);
  } catch (e) { /* 处罚查询失败不阻断体检 */ }
  page.off('response', onResp);

  const rows = await page.evaluate(async ({ pages, tpl }) => {
    const out = [];
    for (let i = 0; i < pages; i++) {
      const u = tpl.replace(/([?&]offset=)\d+/, '$1' + (i * 10));
      let j = null;
      try {
        const res = await fetch(u, { credentials: 'include', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
        j = await res.json();
      } catch (e) { break; }
      const list = ((j && j.data) || []).map((d) => (d.assembleCell && d.assembleCell.itemCell)).filter(Boolean);
      if (!list.length) break;
      for (const c of list) {
        const b = c.articleBase || {};
        const cnt = c.itemCounter || {};
        // 0917：平台自己给的「限制原因」——实测**未公开（15）的稿 show_share=false 且带
        // forbid_share_reason「该内容不支持分享」+ forbid_add_collection_reason「文章不适合被收录进合集」**，
        // 公开的稿 show_share=true 且两条都为空。这是除 visibilityLevel 之外的第二重（且带平台原文的）判据。
        let cc = null;
        try { cc = JSON.parse((c.extra && c.extra.creator_center_custom) || 'null'); } catch (e) { /* 个别条目无该字段 */ }
        const menu = (cc && cc.menu_list) || {};
        out.push({
          id: b.gidStr || String(b.groupID || ''),
          title: b.title || (c.richContentInfo && c.richContentInfo.titleRichSpan) || '',
          showCount: cnt.showCount === undefined ? null : cnt.showCount,
          visibilityLevel: b.visibilityLevel,
          reviewStatus: c.reviewInfo ? c.reviewInfo.status : null,
          publishTime: b.publishTime || b.createTime || 0,
          showShare: menu.show_share === undefined ? null : menu.show_share,
          forbidShareReason: menu.forbid_share_reason || '',
          forbidCollectionReason: menu.forbid_add_collection_reason || '',
        });
      }
      if (list.length < 10) break;
      await new Promise((r) => setTimeout(r, 1200));
    }
    return out;
  }, { pages, tpl });

  await cleanup();   // 0918：关掉全部工作页 + 补空白保活（原来只关「自己新建的」，复用路径会漏）

  // 判定见文件顶部的 verdictOf（0924 提到顶层以便 --selftest 直接测）：pending / unpublic / public 三档。
  rows.forEach((r) => {
    r.verdict = verdictOf(r);
    r.publicUrl = 'https://www.toutiao.com/article/' + r.id + '/';
    // 第二重判据是否与主判据一致（用于自检：不一致会在下面报警）
    r.shareFlagSays = r.showShare === null ? '未知' : (r.showShare ? 'public' : 'unpublic');
  });

  // ---- 账号处罚与额度 ----
  const perms = (strategy && strategy.permissions) || {};
  const notice = decodePenaltyNotice(perms.claim_exclusive_permission);
  const excl = (strategy && strategy.exclusive && strategy.exclusive.exclusive_project_data) || null;
  const supp = (strategy && strategy.suppression) || null;
  const today = new Date().toLocaleDateString('sv-SE');
  const todayCount = rows.filter((r) => r.publishTime && new Date(r.publishTime * 1000).toLocaleDateString('sv-SE') === today).length;
  const penalty = {
    available: !!strategy,
    notice,
    exclusive: excl,
    suppress: supp,
    blocked: !!(supp && supp.block_publish),
    active: !!(excl && Number(excl.status) !== 0),
    todayPublished: todayCount,
    dailyCap: DAILY_PUBLISH_CAP,
    remain: Math.max(0, DAILY_PUBLISH_CAP - todayCount),
    limitUntil: excl && excl.limit_date_time ? new Date(Number(excl.limit_date_time)).toLocaleString('sv-SE') : null,
  };

  if (asJson) { console.log(JSON.stringify({ articles: rows, accountPenalty: penalty }, null, 1)); }
  else {
    const bad = rows.filter((r) => r.verdict === 'unpublic');
    const pend = rows.filter((r) => r.verdict === 'pending');
    console.log('头条号「' + ent + '」最近 ' + rows.length + ' 篇（翻 ' + pages + ' 页）：未公开 ' + bad.length + ' 篇'
      + (pend.length ? '｜审核未出 ' + pend.length + ' 篇（新发稿属正常，稍后复跑即可）' : '') + '\n');
    console.log('日期       展现   visLevel  review  判定     标题');
    for (const r of rows) {
      if (onlyBad && r.verdict === 'public') continue;
      const d = r.publishTime ? new Date(r.publishTime * 1000).toLocaleDateString('sv-SE') : '?';
      console.log([d.padEnd(11),
        String(r.showCount === null ? '?' : r.showCount).padStart(5),
        String(r.visibilityLevel === undefined ? '?' : r.visibilityLevel).padStart(8),
        String(r.reviewStatus === null ? '-' : r.reviewStatus).padStart(7),
        (r.verdict === 'public' ? '✅公开  ' : (r.verdict === 'pending' ? '🔶审核中' : '❌未公开')).padEnd(8),
        r.title.slice(0, 32)].join(' '));
    }
    if (bad.length) console.log('\n⚠ 未公开的稿子：后台仍显示「已发布」，但访客打开公开链接是「内容不存在」。');
    if (pend.length) console.log('🔶 审核未出（visLevel≤' + PENDING_MAX + '）：访客此刻同样打不开，但**这不是限流**——'
      + '0924 实测约 20 分钟后自翻 40。别删稿、别补发，稍后复跑本脚本再定性。');
    // 平台给的限制原因（0917 实测：这是除 visibilityLevel 外第二重判据，且带平台原文）
    const conflict = rows.filter((r) => r.shareFlagSays !== '未知' && publicAxis(r.shareFlagSays) !== publicAxis(r.verdict));
    const withReason = rows.filter((r) => r.forbidShareReason);
    if (withReason.length) {
      const reasons = Array.from(new Set(withReason.map((r) => r.forbidShareReason + '｜' + r.forbidCollectionReason)));
      console.log('📌 平台标注的限制原因（' + withReason.length + ' 篇）：' + reasons.join(' ； '));
    }
    if (conflict.length) {
      console.log('⚠ 第二重判据（show_share）与 visibilityLevel 不一致 ' + conflict.length + ' 篇——两个判据任一为「未公开」时都应当按未公开处理，请人工看一眼。');
    } else if (rows.length) {
      console.log('✅ 第二重判据一致：show_share=false ⟺ 非公开（未公开＋审核未出，' + rows.filter((r) => r.shareFlagSays === 'unpublic').length + ' 篇）/ =true ⟺ 公开（' + rows.filter((r) => r.shareFlagSays === 'public').length + ' 篇）。');
    }

    console.log('\n===== 账号处罚与额度（后台只在发布页暴露，无额度计数器）=====');
    if (!penalty.available) {
      console.log('⚠ 没抓到发布策略接口（页面没发 strategy 请求），本轮账号处罚未查——不据此断言「账号没问题」。');
    } else {
      if (penalty.active || (notice && notice.text)) {
        console.log('❌ 账号处罚在生效' + (penalty.limitUntil ? '（解禁 ' + penalty.limitUntil + '）' : ''));
        if (notice && notice.text) console.log('   【平台原文·' + (notice.title || '提示') + '】' + notice.text);
        if (excl) {
          console.log('   字段：status=' + excl.status + '｜首发阅读占比 ' + excl.claim_vv_rate + ' / 门槛 ' + excl.claim_vv_rate_limit +
            '｜处罚计数 ' + excl.punish_cnt + '/' + excl.punish_cnt_limit +
            '｜落库 ' + (excl.update_date || '?') + '｜解禁 ' + (penalty.limitUntil || '?'));
        } else if (notice && notice.text) {
          console.log('   字段：exclusive_project_data 未返回（只有弹窗文案）');
        }
      } else {
        console.log('✅ 未发现账号级处罚（首发激励计划状态 status=' + (excl ? excl.status : '未返回') + '）');
      }
      console.log('发文是否被拦：' + (penalty.blocked ? '❌ block_publish=true（发文被拦，先查账号）' : '✅ 未被拦（block_publish=false）') +
        '⚠ suppression 的 first_enter_max/daily_max 是弹窗展示频率，**不是发文额度**');
      console.log('今日已发 ' + penalty.todayPublished + ' 篇（近 ' + rows.length + ' 篇里按发布日期统计）／官方单日上限 ' + penalty.dailyCap +
        ' ⇒ 约剩 ' + penalty.remain + ' 篇（**推算值**：后台没有额度计数器）');
    }
  }
  // 退出码只认「未公开」（限流）。「审核未出」不是终态、不计失败（0924：否则每次刚发完的批次都必红一次）
  const bad = rows.filter((r) => r.verdict === 'unpublic');
  const penalized = strict && penalty.available && (penalty.active || penalty.blocked);
  if (penalized && !asJson) console.log('\n⚠ --strict：账号处罚在生效，计入失败。');
  await cleanup();   // 幂等：末尾再来一次，确保任何分支都不留活页面
  process.exit(bad.length || penalized ? 1 : 0);
})();
