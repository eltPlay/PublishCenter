// index.js —— 全自动发布管线编排入口（平台走 registry 注册中心，现 15 个；清单唯一来源=registry 扫描 platforms/，勿手写数字）
// 用法:
//   node index.js --probe toutiao         # dump 头条发布页元素（校准 selector）
//   node index.js --probe baijiahao        # dump 百家号发布页元素
//   node index.js --probe zhihu            # dump 知乎写文章页元素
//   node index.js --probe csdn             # dump CSDN 创作中心元素
//   node index.js --probe weixin           # dump 公众号图文编辑页元素
//   node index.js --probe netease         # dump 网易号编辑页元素
//   node index.js --probe xiaohongshu     # dump 小红书发布页元素
//   node index.js --dry-run input/a.json   # 填表不提交（验证字段）
//   node index.js input/items.json         # 批量执行（默认草稿模式）
//   node index.js --draft input/a.json     # 显式草稿模式（默认，安全）
//   node index.js --publish input/a.json   # 正式发布模式（头条/百家号/知乎/CSDN/搜狐/小红书/网易号 真实对外发布；weixin 仅存草稿）
//   node index.js --enterprise 示例企业A input/items.json   # 显式企业兜底（item.enterprise 优先；批次不使用 active）
//   node index.js --publish b.json --max-items 10          # 单轮最多真发 10 篇就退出（1013：让每次调用落在调用方 1 小时窗口内，其余靠断点续跑）
//   node index.js --publish b.json --retry-blocked         # 强行重投已判 blocked 的件（默认：打了 noRepublishBlocked 标记的平台不重投）
//   node index.js --draft b.json --keep-open               # 1106：weixin 补完草稿保留实例与草稿页不关（人工群发后再关）
//   node index.js --publish b.json --print-progress        # 1209：收尾把完整 progress 打到 stdout（默认只打计数摘要）
const fs = require('fs');
const path = require('path');
// 0922 M0：配置统一经 wsroot.loadConfig() 读——它会把 chromePath/nodePath/browser 三个绝对键
//   落回**本工作空间**（配置里写着别的机器/别的目录时，不再静默启动那边的 chrome.exe）。
const { loadConfig, ws, TMP, WS_ROOT } = require('./lib/wsroot');
const cfg = loadConfig();
const driver = require('./lib/driver');
// 1208：跑批进程无论正常结束还是抛异常，都要关掉**本次自己拉起**的实例（复用别人的不动）。
// 这条不是可选项：工作时段过去刻意留实例复用，一旦残留活页面就会永久挡住空闲回收器的判据④
// （现场见过挂 200+ 小时的窗口）。config 里的回收例外与 --keep-open 仍用 keepOpenPort() 豁免。
driver.enableExitCleanup();
const publock = require('./lib/publock');
const login = require('./lib/login');
const { writeJsonAtomic } = require('./lib/atomic-write');
const state = require('./lib/state');
const { validateBatch } = require('./lib/batch-contract');
const feed = require('./lib/publish-feed');   // 0917: 发布事件流（9876 页面「发布进度」看板的数据源，见其头注）
const store = require('./auth-manager/store');   // 多企业状态
const imageMatch = require('./lib/image-match');   // 1028: 配图按标签匹配（替代 Math.random）
const ports = require('./auth-manager/ports');   // 0915: CDP 端口唯一来源（企业 × 平台）
const clientScope = require('./lib/client-scope');   // 1012: 已交给客户机的企业×平台，公司机不得再碰（正本＝auth-manager/client-scope.json）
const { restoreWindowOnScreen, parkWindowOffScreen, closeWorkPages } = require('./lib/helpers');
const pace = require('./lib/pace');   // 1013: 篇间间隔 / blocked 终态 / 单轮篇数上限三条节奏判据的唯一来源（回归＝scripts/test-pace.js）
// 2026-08-22 修复：原先硬编码 6 个 v2 适配器，导致部分平台发布直接崩、
// 全部 v4 适配器在 CLI 路径未生效。改为统一走 registry（自动扫描 platforms/*.v3|v4.js，v4 优先），
// 与 auth-manager/server.js 的发布入口保持同源。新增平台零改动。
const platforms = require('./lib/registry').adapters;

// 0922：运行日志落盘（只加不改，stdout 行为一字未动）。原因＝`makeLogger` 只 console.log，
//   定时批/后台批起完没人接 stdout，事后查不到「某平台到底回收了没有、为什么没回收」——
//   0922 核查 --recycle 首晚试跑时全盘搜不到 ♻ 行，只能靠 profile mtime 旁证、还证明不了。
//   落盘位置沿 auth-manager.log 的口径：out/pipeline-YYYYMMDD.log（按天切、追加、UTF-8）；
//   写失败一律吞掉，绝不影响发布。
const log = (() => {
  const base = driver.makeLogger('pipeline');
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const runLog = path.join(__dirname, 'out', `pipeline-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}.log`);
  try { fs.mkdirSync(path.dirname(runLog), { recursive: true }); } catch (_) {}
  const stamp = () => new Date().toTimeString().slice(0, 8);
  return (...a) => {
    base(...a);
    try {
      const line = `[${stamp()}] [pipeline] ${a.map((x) => (typeof x === 'string' ? x : String(x))).join(' ')}`;
      // 0922：收尾那行 `进度: <整个 progress.json>` 有几十万字符，原样落盘会让日志每次翻倍。
      //   超长行只落个哨兵——完整内容本来就在 progress.json 里。1209 起默认只打计数摘要，
      //   只有显式 --print-progress 才会再产生这条超长行。
      fs.appendFileSync(runLog, (line.length > 2000 ? `${line.slice(0, 400)} …（超长行已省略 ${line.length} 字符，完整内容见 progress.json / report.json）` : line) + '\n');
    } catch (_) {}
  };
})();
const OUT = path.join(__dirname, 'out');
const PROG = path.join(__dirname, 'progress.json');
const REPORT = path.join(__dirname, 'out', 'report.json');
// 0920 定：报告按企业分文件，消除跨企业并发时「整份覆盖、后写者赢」的最后共享写点
//   （progress.json 那处在 0917 已由 state.js 脏键写回根治，见 规范/发布管线运维.md「并发隔离」）。
//   每次运行只写自己企业那一份 out/report/<企业>.json，别家的文件不受影响；
//   out/report.json 仍保留为**汇总视图**（由各企业分文件合并而成，丢了下次运行会重建）。
const REPORT_DIR = path.join(__dirname, 'out', 'report');
function reportFileFor(ent) {
  return path.join(REPORT_DIR, `${String(ent || '未知企业').replace(/[\\/:*?"<>|]/g, '_')}.json`);
}
// 1209：收尾计数摘要（替代把整份 progress.json 打进 stdout）。口径＝本批 items × platforms
//   在 progress.json 的 status：done/failed/blocked/needs-login/pending，另按平台给 done/total。
//   全量仍是唯一断点 progress.json；要 stdout 全量走 --print-progress。
function progressSummary(prog, items, total) {
  const c = { done: 0, failed: 0, blocked: 0, login: 0, pending: 0, other: 0 };
  const byPlat = new Map();
  for (const item of items) {
    const ent = item.enterprise;
    for (const p of (item.platforms || [])) {
      const k = state.key(`${ent}:${item.id}`, p);
      const st = (prog[k] && prog[k].status) || 'pending';
      const slot = byPlat.get(p) || { done: 0, total: 0 };
      slot.total++;
      if (st === 'done') { c.done++; slot.done++; }
      else if (st === 'failed') c.failed++;
      else if (st === 'blocked') c.blocked++;
      else if (st === 'needs-login') c.login++;
      else if (st === 'pending' || st === 'dryrun-ok') c.pending++;
      else c.other++;
      byPlat.set(p, slot);
    }
  }
  const plat = [...byPlat.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([p, v]) => `${p} ${v.done}/${v.total}`).join('，');
  return `进度摘要: 完成 ${c.done}/${total}，失败 ${c.failed}，blocked ${c.blocked}，待授权 ${c.login}，待发 ${c.pending}`
    + (c.other ? `，其它 ${c.other}` : '') + (plat ? `；按平台: ${plat}` : '');
}
// 2026-08-28 约定：所有临时文件统一输出到工作区 临时文件/ 目录，不再散落 out/ 与根目录
// 0922 M0：改用根解析器给的 TMP（原来写死 D:/path/to/workspace/临时文件 —— 副本里截图落老空间）
const SHOT_DIR = TMP;
fs.mkdirSync(SHOT_DIR, { recursive: true });

const args = process.argv.slice(2);
const MODE_PROBE = args.includes('--probe');
const MODE_DRYRUN = args.includes('--dry-run');
const MODE_LOGIN = args.includes('--login');
// 双模式：--draft 显式草稿 / --publish 正式发布；都不传 → 默认草稿（安全默认）。
// 注意：--publish 是否真实对外发布由各适配器实现决定 —— 头条/百家号/知乎/CSDN/搜狐/小红书/网易号
// 的 v4 适配器已实现真实发布；weixin 仅存草稿（跑前确认目标平台适配器支持度）。
const DRAFT = args.includes('--draft') || !args.includes('--publish');
if (args.includes('--publish')) log('⚠ 正式发布模式：目标平台适配器将真实对外发布（weixin 仅存草稿）');
// 1106 用户定：weixin 补完草稿后实例与草稿页保留不关，等人工群发完再关。
//   只影响 weixin（其它平台照旧关工作页/回收）；批末跳过该实例的关闭与回收。
const KEEP_OPEN = args.includes('--keep-open');
const keepOpenPorts = new Set();
// 1208：config 明确排除回收的「企业×平台」也保留——批末与退出兜底都不能关（会话级登录）。
const configKeepOpenPorts = new Set();
// 1029 C10：这些平台在适配器里会静默 slice 标题；提前拦成 blocked，别让用户以为发的是完整标题。
// 只列已从代码确认的上限（适配器里的 slice 值），未确认的平台不猜。
const TITLE_LIMITS = {
  xiaohongshu: 20, douyin: 20, toutiao: 30, channels: 22, netease: 64, weixin: 64,
};
const probeTarget = args[args.indexOf('--probe') + 1];
const loginTarget = args[args.indexOf('--login') + 1];
const cliEnterprise = args.includes('--enterprise') ? args[args.indexOf('--enterprise') + 1] : null;
// --no-headless 覆盖 config 默认值（默认 headless，发布时不弹窗）
const HEADLESS = args.includes('--no-headless') ? false : cfg.headless;
if (args.includes('--no-headless')) log('⚠ 调试模式: 启用有头浏览器（会弹窗）');
// 0922 用户定：**语义反转——默认开、当例外排除**（原 config.json 白名单 recycleEnterprises 作废）。
//   定时任务/9876 发起的发布不会带命令行参数，靠这里的默认值才能常态化生效；
//   --recycle 仍可用于临时对例外名单里的企业开一次（优先级最高，不落盘）。
//   为什么不静默忽略旧键：配置类静默降级是明确禁止的——名字对不上必须报，不许当成"没这项设置"。
const RECYCLE = args.includes('--recycle');
const RECYCLE_DEFAULT = cfg.recycleDefault !== false;   // 缺省即视为 true（键缺失也不退回旧的白名单语义）
const RECYCLE_OFF = Array.isArray(cfg.recycleDisabledEnterprises) ? cfg.recycleDisabledEnterprises : [];
// 1020 加一层「企业×平台」粒度（用户批准）：整企业退出回收＝15 个平台一起常驻（0918/0921 那条泄漏路径就是
//   「跑完不关、等 30 分钟空闲回收」），所以只给需要留会话 Cookie 的那一格开例外。写法＝"企业/平台"。
const RECYCLE_OFF_PAIRS = Array.isArray(cfg.recycleDisabledPairs) ? cfg.recycleDisabledPairs : [];
const RECYCLE_ENTS_LEGACY = Array.isArray(cfg.recycleEnterprises) ? cfg.recycleEnterprises : [];
const recycleFor = (ent, platform) => {
  if (RECYCLE) return true;                                    // ① 命令行临时全开，压过例外名单（含平台级）
  if (platform && RECYCLE_OFF_PAIRS.includes(`${ent}/${platform}`)) return false; // ② 企业×平台 例外
  if (RECYCLE_OFF.includes(ent)) return false;                 // ③ 整企业例外
  return RECYCLE_DEFAULT || RECYCLE_ENTS_LEGACY.includes(ent); // ④ 默认开（0922 起）
};
if (RECYCLE) log('♻ 已开启平台级实例回收（--recycle）：每个平台在本批发完最后一篇后即回收实例');
else if (RECYCLE_OFF.length) log(`♻ 平台级实例回收：默认开，例外排除 ${RECYCLE_OFF.join(' / ')}（其余企业每个平台发完最后一篇即回收实例）`);
else if (RECYCLE_OFF_PAIRS.length) log(`♻ 平台级实例回收：默认开，例外排除「企业×平台」${RECYCLE_OFF_PAIRS.join(' / ')}`
  + '（要排除整企业用 recycleDisabledEnterprises；--recycle 可临时压过这两张名单）');
else log('♻ 平台级实例回收：默认开（所有企业每个平台发完最后一篇即回收实例；要排除某企业就把它加进 config.json 的 recycleDisabledEnterprises）');
if (RECYCLE_ENTS_LEGACY.length) log(`⚠ config.json 的 recycleEnterprises 已作废（0922 起改为「默认开 + recycleDisabledEnterprises 例外排除」），当前值 ${RECYCLE_ENTS_LEGACY.join(' / ')} 不再产生任何效果，请从 config.json 删掉（配置漂移提示，非错误）`);

// 0912 用户定（时间分段窗口策略）：工作时间(09:00–18:30)发布屏外待命尽量不打扰（验证墙仍回屏）；
// 其余时段/定时任务发布窗口正常可见——规避「提交发布时页面不可见」的风控信号（抖音 uc-ui-verify 复盘），
// 且该时段批次收尾直接关闭实例（不留窗口）。--visible / --hidden 可显式覆盖默认时钟判断。
function isWorkHours() {
  const now = new Date();
  const m = now.getHours() * 60 + now.getMinutes();
  return m >= 9 * 60 && m < 18 * 60 + 30;
}
const FORCE_VISIBLE = args.includes('--visible');
const FORCE_HIDDEN = args.includes('--hidden');
const wantVisible = () => (FORCE_VISIBLE ? true : FORCE_HIDDEN ? false : !isWorkHours());
const startMinimizedFor = () => !wantVisible();
// 0910：平台级 headless 覆盖——抖音/快手/小红书在 config.json 平台字段显式 "headless": false。
// headless 会被反自动化识别（douyin.v4.js 头注定论，SAU issue #224），UI 类平台发布/探活
// 一律有头（配 start-minimized 仍不弹前台，符合浏览器窗口策略）。
const headlessFor = (pname) => {
  const pf = cfg.platforms[pname] || {};
  return pf.headless !== undefined ? pf.headless : HEADLESS;
};
// 1013 定（客户机提速）：--max-items N 限制**单轮真发篇数**；--retry-blocked 打开 blocked 重投。
// 为什么要有上限：1013 客户机两次实测＝引擎进程起跑整 1 小时被调用方杀掉（07:08:37 起→08:08 后静默消失、
// 08:35:35 起→09:35 前后同样消失，两轮都没有 run-end 事件），30 篇被切成 4 轮、每轮重拉实例＋重扫断点。
// 与其指望调用方的超时配置，不如把单轮篇数写进任务书：顺企网每篇浏览器工作 p50=196 秒＋间隔 30-60 秒，
// 一轮 10 篇≈42 分钟，稳稳落在一小时窗口内。
const MAX_ITEMS = (() => {
  const m = pace.maxItemsFrom(args);
  if (m.badRaw) log(`\u26a0 --max-items 的值非法（${m.badRaw}），本轮不设篇数上限`);
  return m.n;
})();
const RETRY_BLOCKED = args.includes('--retry-blocked');
// 1209：收尾默认只打计数摘要（完成/失败/待发/按平台）。完整 progress 单次约 650 KB，
//   原样打到 stdout 会整段进调用方上下文；全量仍落 progress.json，要 stdout 全量才加这个开关。
const PRINT_PROGRESS = args.includes('--print-progress');
if (MAX_ITEMS) log(`\u23f1 单轮篇数上限 --max-items ${MAX_ITEMS}（发满就退出，其余由 progress 断点续跑接）`);
// 1031: 时间预算（秒）。调用方窗口之外的第二道闸：每篇开始前估算「再做一篇会不会超预算」，
//   超了就主动收工并保留 progress，避免被调用方硬杀（硬杀会留下未释放的锁/半篇状态）。
//   --per-item-sec 可覆盖单篇估算（默认 200 秒，顺企 p50≈184-196 秒）。
const TIME_BUDGET_SEC = (() => {
  const i = args.indexOf('--time-budget');
  if (i < 0) return 0;
  const v = Number(args[i + 1]);
  return Number.isFinite(v) && v > 0 ? v : 0;
})();
const PER_ITEM_SEC = (() => {
  const i = args.indexOf('--per-item-sec');
  const v = i >= 0 ? Number(args[i + 1]) : NaN;
  return Number.isFinite(v) && v > 0 ? v : 200;
})();
const RUN_STARTED_AT = Date.now();
if (TIME_BUDGET_SEC) log(`\u23f1 时间预算 --time-budget ${TIME_BUDGET_SEC}s（每篇估算 ${PER_ITEM_SEC}s；到点前主动收工，progress 断点续跑）`);
const inputFile = args.find(a => a.endsWith('.json') && !a.startsWith('--')) || path.join(__dirname, 'input', 'items.json');
// 1028: 近 14 天用图次数——同一张图反复出现会被平台判重复，选图时降权（判据正本 lib/image-match.js）
const imageUsage = (() => {
  try {
    const dir = path.join(__dirname, 'input');
    return imageMatch.buildUsage(fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => path.join(dir, f)), 14);
  } catch (_) { return {}; }
})();

function activeEnterprise() { return cliEnterprise || store.loadEnterprises().active; }

async function loginOne(pname) {
  const ent = activeEnterprise();
  // 1012 跨机互斥闸：重新授权也算「用这个号登录」——公司机一登录就把客户机的在线会话挤掉，
  // 所以 --login 与 --publish 同闸（理由见 lib/client-scope.js 头注）。
  clientScope.refuseForCompany([{ ent, platforms: [pname] }], { log });
  const pcfg = { name: pname, ...cfg.platforms[pname], chromePath: cfg.chromePath, credentialsFile: cfg.credentialsFile };
  pcfg.enterprise = ent;                       // 1008: 凭据按「企业:平台」键位取（多企业同名平台）
  pcfg.profileDir = store.profileDir(ent, pname);   // 与发布路径同源，登录态必须落在 profiles/<企业>/<平台>
  pcfg.port = ports.portFor(ent, pname);            // 0915: 端口 = 平台基址 + 企业偏移（auth-manager/ports.js）
  driver.ensureChrome(pcfg, { headless: headlessFor(pname), startMinimized: true });
  const browser = await driver.connect(pcfg.port, { ensureFn: () => driver.ensureChrome(pcfg, { headless: headlessFor(pname), startMinimized: true }), log });
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  const ok = await login.ensureLogin(page, pcfg, log, SHOT_DIR);
  log(ok ? '✅ 登录成功' : '❌ 登录失败/超时');
  await browser.close();
  return ok;
}

async function probeOne(pname) {
  const p = platforms[pname];
  if (!p) throw new Error('未知平台: ' + pname);
  const ent = activeEnterprise();
  const pcfg = { name: pname, ...cfg.platforms[pname], chromePath: cfg.chromePath, browser: cfg.platforms[pname].browser || cfg.browser };
  pcfg.profileDir = store.profileDir(ent, pname);
  pcfg.port = ports.portFor(ent, pname);   // 0915: 端口 = 平台基址 + 企业偏移
  driver.ensureChrome(pcfg, { headless: headlessFor(pname), startMinimized: true });
  const browser = await driver.connect(pcfg.port, { ensureFn: () => driver.ensureChrome(pcfg, { headless: headlessFor(pname), startMinimized: true }), log });
  const ctx = browser.contexts()[0];
  const page = await ctx.newPage();
  await p.probe(page, log, { verbose: true });
  await browser.close();
}

async function run() {
  if (MODE_LOGIN && loginTarget) { await loginOne(loginTarget); return; }
  if (MODE_PROBE && probeTarget) { await probeOne(probeTarget); return; }

  const rawItems = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
  let enterpriseRegistry;
  try {
    enterpriseRegistry = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-manager', 'enterprises.json'), 'utf8'));
  } catch (e) {
    throw new Error('企业注册表读取失败：auth-manager/enterprises.json —— ' + e.message + '（整批拒绝）');
  }
  const items = validateBatch(rawItems, {
    cliEnterprise, enterpriseRegistry, adapters: platforms, configuredPlatforms: cfg.platforms,
    requireBody: !MODE_DRYRUN
  });
  const batchEnterprises = [...new Set(items.map((item) => item.enterprise))];
  const batchEnterprise = items[0].enterprise;
  const prog = state.load(PROG);
  const report = [];
  let stopped = false;
  let processedThisRun = 0;   // 1013: 本会话**真发过**的篇数（跳过已完成的不计），供 --max-items 判定
  let failedThisRun = 0;      // 1029 C16: report 只收成功篇，run-end 的失败数不能从 report 推（今日实测 counts.failed=1 而 runFailed=0）
  const imgWarnedEnt = new Set();   // 1029 G6: 缺标签表的提醒每家企业只打一次，别每篇刷屏
  const usedPorts = new Set();   // 0912：本批拉起/用过的平台实例端口，收尾统一停回屏外最小化
  const portProfile = new Map(); // 1208：port -> profileDir（批末判断 watch 保活用）

  // 0921：--recycle 预计算 —— 每个「企业×平台」在本批**最后一次**出现的序号。
  //   序号 = item 下标 × 1000 + 平台下标，与下面双层循环的推进顺序一致（平台数远小于 1000，不会撞）。
  //   只有走到最后一次使用才回收，否则同一平台的下一篇还得把实例重拉一遍。
  const lastUse = new Map();
  items.forEach((it, i) => {
    const ent0 = it.enterprise;
    it.platforms.forEach((p, j) => lastUse.set(`${ent0}:${p}`, i * 1000 + j));
  });

  // 0917 用户定：「每次发今日头条的时候如果遇到访客不可见的情况记得反馈并尝试补发」。
  // 0924 修：核验体从"批末"提成闭包，并**改在回收头条实例之前调用**（见下面 finally 里那一处）。
  //   原因＝0921 加了平台级"跑完即关"之后，回收发生在 item 循环内、核验发生在循环外，
  //   核验连不上刚被关掉的 CDP 端口，每次头条发布都白跑一遍（0924 日志实锤：
  //   `♻ 回收实例 :9431` → `🔎 开始核验` → 「读不到头条后台列表（实例没起或接口异常）」、退出码 2）。
  //   ttChecked 保证每企业一批只核验一次：回收路径先跑；没触发回收（企业关了回收 / 被 watch 心跳挡住）
  //   则由循环后的兜底调用补上。非致命——这段失败不影响本批已完成的发布。
  const ttChecked = new Set();
  const checkToutiaoVisibility = async (at) => {
    if (MODE_DRYRUN || MODE_PROBE || MODE_LOGIN || DRAFT || process.env.TT_NO_VISIBILITY_CHECK) return;
    // ⚠ report 行的字段是 { key, status, url, mode }，**没有 platform**——平台从 key 后缀取
    // （key 形如 `<企业>:<item.id>:<平台>`，见上面 state.key）。
    const ttDone = report.filter((r) => /:toutiao$/.test(r.key) && r.status === 'done' && r.mode !== 'draft');
    if (!ttDone.length) return;
    // 1020：本路径永远只读核验——补发已是「config=true + 显式 --republish + 改写稿」的人工双钥匙，
    //   子进程不会再 spawn index.js（旧版「父进程握锁、子进程等锁」的自锁前提不存在了），
    //   所以「回收前先核验」可以无条件执行，0924 那条「实例先被回收、核验读不到」的弱点就此消失。
    for (const enterprise of batchEnterprises) {
      const enterpriseDone = ttDone.filter((row) => row.key.startsWith(`${enterprise}:`));
      if (ttChecked.has(enterprise) || !enterpriseDone.length) continue;
      ttChecked.add(enterprise);
      log(`🔎 ${enterprise}：本批头条成功 ${enterpriseDone.length} 篇，开始核验访客可见性（只反馈，不自动补发）…`);
      try {
        // 1020：自动路径固定只读（--report-only）。补发必须人工显式 `--republish` + `--rewrite`
        //   且 config.json 的 toutiaoRepublish=true；index.js 永远不替人做这个决定（10-20 事故的修法）。
        const extra = ['--report-only'];
        const rp = require('child_process').spawnSync(process.execPath,
          [path.join(__dirname, 'scripts', 'toutiao-republish.js'), enterprise, '--batch', inputFile, ...extra],
          { cwd: __dirname, encoding: 'utf8', timeout: 1800000, env: { ...process.env, TT_NO_VISIBILITY_CHECK: '1' } });
        const out = ((rp.stdout || '') + (rp.stderr || '')).trim();
        if (out) out.split(/\r?\n/).forEach((l) => log('   ' + l));
        log(rp.status === 0 ? '🔎 头条可见性核验完成（无需补发或补发后已可见）'
          : '⚠ 头条可见性核验：仍有不可见的篇目或核验未完成（退出码 ' + rp.status + '）——**需在报告里如实反馈给用户**');
      } catch (e) {
        log('⚠ 头条可见性核验脚本调用失败：' + e.message + '（不影响本批发布）');
      }
    }
  };

  // 0922：开头就把「本批涉及的企业各自回收开没开」记一行。此前名单外的企业完全静默，
  //   事后从日志里分不出「是回收没触发，还是这家压根没开」——0922 核查首晚试跑时正卡在这。
  for (const e of batchEnterprises) {
    log(`♻ ${e}：平台级实例回收 ${recycleFor(e) ? '开（某平台发完最后一篇即回收其实例）' : '关（在 config.json 的 recycleDisabledEnterprises 例外名单里；要临时开可加 --recycle）'}`);
  }

  // 1012 跨机互斥闸：已交给客户机的「企业×平台」公司机不得再发（正本＝auth-manager/client-scope.json）。
  // 起因＝示例企业D头条：任务书 1009 起由客户机发，公司机 10-09 又顺手发了两篇，同账号双机并用把客户机
  // 在线会话挤掉，10-12 整个社交班卡在「头条未登录」。旧条款只管顺企，头条没人拦 ⇒ 落成代码闸。
  clientScope.refuseForCompany(
    items.map((it) => ({ ent: it.enterprise, platforms: it.platforms })),
    { log });

  // ===== 0917：本批上报口径（9876 页面「发布进度」看板的数据源，字段契约见 lib/publish-feed.js 头注）=====
  // 为什么由 CLI 上报：看板原先只看得见 9876 自己发的任务（进程内存 publishJobs），CLI 跑批在页面上
  // 完全不可见——而 CLI 是**唯一发布入口**，所以「正在发第几篇/卡在哪一步/耗时」只能由它自己说。
  // 硬约束：所有上报都是「尽力而为」——feed.emit 内部吞掉一切异常并返回 false，**看板坏了发布照跑**。
  const runId = feed.newRunId();
  const batchName = path.basename(inputFile);
  // 篇次总数 = item × 平台，与看板「一行=一篇×一个平台」的行数口径一致
  const taskTotal = items.reduce((n, it) => n + it.platforms.length, 0);
  let taskSeq = 0;
  let cur = null;   // 当前篇目上下文（setProg 上报时取企业/平台/标题/序号）
  feed.emit({ runId, phase: 'run-begin', batch: batchName, ent: batchEnterprise,
    mode: DRAFT ? 'draft' : 'publish', total: taskTotal });

  // 收敛 progress.json 的写入：原先 6 处 `prog[k] = {...}; state.save(PROG, prog);` 各写各的，
  // 现在统一走这里 —— 一处写断点、一处上报事件（以后再加状态也不会漏上报）。
  // progress.json 的语义**一字未变**（仍是唯一断点，键与结构照旧）。
  // 1112（1127 自示例企业A机回传件合入）：额度延后用的本地日期串——顺企网额度按 Asia/Shanghai 自然日重置，
  //   不能用 toISOString 的 UTC 日（凌晨 0-8 点会差一天，延后就多跳一天）。
  const localDate = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
  const setProg = (k, obj, patch) => {
    prog[k] = obj;
    state.save(PROG, prog);
    const c = cur || {};
    feed.emit({
      runId, phase: 'item-end', batch: batchName, total: taskTotal,
      ent: obj.enterprise || c.ent, platform: c.platform, itemId: c.itemId, title: c.title,
      seq: c.seq, mode: c.mode,
      status: (patch && patch.status) || obj.status, url: obj.url, err: obj.err,
      // 耗时从「轮到这一篇」算起（含排队等锁的时间）——比只算适配器调用更能解释「怎么这么慢」
      ms: c.startedAt ? Date.now() - c.startedAt : null
    });
  };

  // 0907:给每个 item 注入批次内序号(_batchIdx),供平台适配器错开封面等差异化处理
  // 1210（示例企业A公众号同批 4 篇撞同一封面）：本批已用封面集，键=企业:平台。
  //   自动封面每篇独立打分、批内不去重＝同主题批次必撞。这里把「本批已用」喂给
  //   imageMatch.pick 的 used（未用优先），显式给过 cover 的篇目也登记进来。
  const usedCovers = new Map();
  const usedCoversFor = (ent, pname) => usedCovers.get(ent + ':' + pname) || new Set();
  const markCoverUsed = (ent, pname, cover) => {
    if (!cover) return;
    const key = ent + ':' + pname;
    if (!usedCovers.has(key)) usedCovers.set(key, new Set());
    usedCovers.get(key).add(path.basename(String(cover)));
  };
  for (const [bidx, item] of items.entries()) {
    item._batchIdx = bidx;
    if (stopped) break;
    for (const [pidx, pname] of item.platforms.entries()) {
      if (MAX_ITEMS > 0 && processedThisRun >= MAX_ITEMS) {
        stopped = true;
        log(`\u23f9 本轮已达 --max-items ${MAX_ITEMS} 篇上限，就此退出；剩余篇目由下一轮按 progress 断点续跑（这是设计，不是失败）`);
        break;
      }
      const ent = item.enterprise;
      const k = state.key(`${ent}:${item.id}`, pname);
      const wantMode = DRAFT ? 'draft' : 'publish';
      const prevDone = prog[k] && prog[k].status === 'done' ? prog[k] : null;
      // 1102 A1：上一轮只存了草稿不算「已发布」。放行重发，并把原因写进日志（否则看起来像重复投）。
      if (prevDone && !DRAFT && (prevDone.mode || 'publish') === 'draft') {
        log(`↻ ${k} 上轮只存草稿（mode=draft），本次请求正式发布 → 不跳过，重新投递`);
      }
      if (state.isDone(prog, k, wantMode)) {
        log('跳过已完成:', k);
        feed.emit({ runId, phase: 'item-skip', batch: batchName, total: taskTotal, seq: ++taskSeq,
          ent, platform: pname, itemId: item.id, title: item.title,
          status: 'skipped-done', mode: DRAFT ? 'draft' : 'publish' });
        continue;
      }
      // 1013：顺企网这类「提交后平台静默丢弃」的 blocked 不再重投。证据＝1009 三篇＋1013 五篇、
      //   1013 当天光重投就试了 16 次（每次约 228 秒）零命中，最终全部靠改词出新 id 才过；
      //   判据只对 config.json 里打了 noRepublishBlocked 的平台生效，回归＝scripts/test-pace.js。
      //   确实要重投（例如已核实是审核时滞造成的假阴性）就显式带 --retry-blocked 重跑该批。
      if (!RETRY_BLOCKED && pace.skipBlockedOnRerun(cfg, pname, prog[k])) {
        log(`\u23ed ${k} 上一轮已判 blocked（${pname} 同标题重投无益），本轮不重投，交任务书第 6 步改词出新 id`);
        feed.emit({ runId, phase: 'item-skip', batch: batchName, total: taskTotal, seq: ++taskSeq,
          ent, platform: pname, itemId: item.id, title: item.title,
          status: 'skipped-blocked', err: String((prog[k] && prog[k].err) || '').slice(0, 120) });
        continue;
      }
      // 1031: 时间预算第二道闸（放在拿锁/开浏览器之前，避免起了半篇又被杀）
      if (TIME_BUDGET_SEC) {
        const elapsedSec = (Date.now() - RUN_STARTED_AT) / 1000;
        if (elapsedSec + PER_ITEM_SEC > TIME_BUDGET_SEC) {
          stopped = true;
          log(`\u23f3 时间预算 ${TIME_BUDGET_SEC}s 将尽（已用 ${Math.round(elapsedSec)}s + 单篇估算 ${PER_ITEM_SEC}s），本轮收工；剩余篇目按 progress 断点续跑`);
          break;
        }
      }
      // 当前篇目上下文（setProg 上报用）。startedAt 取「轮到这一篇」的时刻，故耗时含排队等锁
      cur = { ent, platform: pname, itemId: item.id, title: item.title, seq: ++taskSeq,
              startedAt: Date.now(), mode: DRAFT ? 'draft' : 'publish' };

      const pcfg = { name: pname, ...cfg.platforms[pname], chromePath: cfg.chromePath, browser: cfg.platforms[pname].browser || cfg.browser, credentialsFile: cfg.credentialsFile };
      pcfg.profileDir = store.profileDir(ent, pname);   // 覆盖为 profiles/<企业>/<平台>
      pcfg.port = ports.portFor(ent, pname);            // 0915: 端口 = 平台基址 + 企业偏移（跨企业不再抢同一实例）
      let browser = null, page = null, pubLock = null;
      try {
        // 授权检查：读 auth-state，未授权则 needs-login 跳过（提示去授权中心）
        const authState = store.loadState(ent)[pname];
        const authorized = authState && authState.status === 'authorized';
        if (!authorized) {
          log(`⛔ ${k} 未授权（${ent}/${pname}），请先在授权中心 http://127.0.0.1:9876 授权`);
          setProg(k, { status: 'needs-login', err: '未授权', enterprise: ent });
          continue;
        }
        // 配图归属校验（0905 用户定：禁跨企业借图）——显式给的封面/正文图必须在该企业配图库内，
        // 越界按必须人工处理记 blocked，不拉浏览器快速失败，不中断整批
        const foreignImgs = store.foreignImages(ent, item.cover, item.images);
        if (foreignImgs.length) {
          const msg = `配图越界(禁跨企业借图): ${foreignImgs.join(' , ')} 不在 企业配图/${ent}/ 内；请改用该企业配图，或删掉 item.cover/images 走自动配图`;
          log(`⛔ ${k} ${msg}`);
          setProg(k, { status: 'blocked', err: msg, enterprise: ent });
          continue;
        }
        // 发布锁（0909）：同「企业×平台」串行排队。端口按平台固定，同平台并发必然抢同一个 Chrome
        // 实例（跨企业还会被 ensureChrome 判定 profile 不匹配而 taskkill 互杀），这里与 9876 共用一个文件锁。
        let lastWaitMin = -1;
        pubLock = await publock.acquire(ent, pname, { source: 'cli', title: item.title }, {
          log,
          onWait: ({ holder, waitedMs }) => {
            const m = Math.floor(waitedMs / 60000);
            if (m !== lastWaitMin) {
              lastWaitMin = m;
              log(`⏳ ${k} 排队中（已等 ${m} 分钟）：${ent}/${pname} 正被 ${holder ? holder.source + ' pid=' + holder.pid : '其它任务'} 占用，拿到锁后自动继续`);
            }
          }
        });
        if (!pubLock) {
          log(`⛔ ${k} 排队超时（2 小时）未拿到 ${ent}/${pname} 发布锁，跳过`);
          // 1102 A3：排队超时＝根本没提交，重投安全；打 noSubmit 让下一轮把它留在待投里，
          // 而不是被 blocked 终态规则永远跳过（报告里看起来像已经处理过）。
          setProg(k, { status: 'blocked', err: '排队超时：该平台被其它发布任务长期占用', enterprise: ent, noSubmit: true, ts: Date.now() });
          continue;
        }
        // ⚠ 0918：拿到锁后**重新读一次 progress.json** 复查完成状态。上面那次 isDone 是在
        //   「排进队列之前」查的，而排队可能等上几分钟——这段时间别的进程完全可能把同一件发完，
        //   不复查就会**重复发布**。0918 实测踩到：同一个测试稿在头条上被发了两次（两条都公开），
        //   原因就是两个 index.js 进程一前一后排队等同一把锁，后到的那个拿着过期的判断继续发。
        //   why 以文件为准而不是内存：内存里的 prog 是本进程启动时读的，别的进程的写入不在里面。
        {
          // 1102 P0：这里必须用 peek（只读，不重置脏键快照）。旧实现用 load()，会把快照
          // 重置成磁盘现状，内存里的旧值随即变成「脏键」，save() 时把别家刚写的 done 盖回 retry。
          const fresh = state.peek(PROG);
          const freshPrev = fresh[k];
          if (freshPrev && freshPrev.status === 'done' && !DRAFT && (freshPrev.mode || 'publish') === 'draft') {
            log(`↻ ${k} 排队期间别家只存了草稿（mode=draft），本次要正式发布 → 继续投递`);
          }
          if (state.isDone(fresh, k, wantMode)) {
            log(`跳过已完成（排队期间已被其它进程发完）: ${k}`);
            feed.emit({ runId, phase: 'item-skip', batch: batchName, total: taskTotal, seq: ++taskSeq,
              ent, platform: pname, itemId: item.id, title: item.title,
              status: 'skipped-done', mode: DRAFT ? 'draft' : 'publish' });
            continue;   // finally 会释放刚拿到的锁
          }
        }
        // 篇目真正开始（锁已拿到）：上报 item-begin。放在这里而不是循环开头——看板上的
        // 「正在发 X」就等于实际动作；排队等待期由发布锁在实时条上体现（谁占着、占了多久）
        feed.emit({ runId, phase: 'item-begin', batch: batchName, total: taskTotal,
          ent: cur.ent, platform: cur.platform, itemId: cur.itemId, title: cur.title,
          seq: cur.seq, mode: cur.mode });
        // 发布占用心跳：授权中心后台巡检/快测见到 .publishing 会跳过本平台，防止巡检杀掉/借用正在发布的实例
        driver.markPublishing(pcfg.profileDir);
        driver.ensureChrome(pcfg, { headless: headlessFor(pname), startMinimized: startMinimizedFor() });
        // 冷启动/实例被杀窗口期的首连 404 由 connect 内部重试+自愈吸收（0903 9237 竞态修复）
        browser = await driver.connect(pcfg.port, { ensureFn: () => driver.ensureChrome(pcfg, { headless: headlessFor(pname), startMinimized: startMinimizedFor() }), log });
        const ctx = browser.contexts()[0];
        page = await ctx.newPage();
        usedPorts.add(pcfg.port);
        portProfile.set(pcfg.port, pcfg.profileDir);
        // 0912 用户反馈：平台专属浏览器里残留 about:blank 空标签页（driver 启动 stub）。
        // 发布开页后把 stub 清掉，工作窗口只留工作页；只关 about:blank/file:// 两类页，
        // 绝不动真实平台页（同 open-platform.js 0911 清理口径）
        try {
          for (const p of ctx.pages()) {
            if (p !== page && /^(about:blank|file:)/.test(p.url())) await p.close();
          }
        } catch (e) {}
        // 0912 时间分段：可见模式（夜间/定时任务）把窗口拉回屏内置前——规避「提交发布时页面不可见」
        // 的风控信号，同时覆盖复用到屏上/屏外残留实例的两种情况；工作时间模式确保屏外待命
        if (wantVisible()) await restoreWindowOnScreen(page).catch(() => {});
        else await parkWindowOffScreen(page).catch(() => {});

        if (MODE_DRYRUN) {
          log(`[DRY-RUN] ${k} 填表不发布`);
          await platforms[pname].probe(page, log);
          setProg(k, { status: 'dryrun-ok', ts: Date.now() }, { status: 'dryrun-ok' });
          await browser.close();
          continue;
        }

        // 配图自动（0902 起）：封面/正文只从 企业配图/<企业>/ 取，无全局兜底
        // 1028：从「随机抽」改成「按标签匹配」——判据正本 lib/image-match.js。
        //   没有 配图标签.json 的企业回退旧随机行为，但日志点名，提示补标签表。
        const entImgs = store.listImages(store.imageLibraryDir(ent));
        // 1125：知乎回答项（noAutoImages）只发文本——不要自动配图，也不要自动封面
        const noAuto = !!item.noAutoImages;
        const needCover = !item.cover && !noAuto;
        const needBody = !noAuto && (!Array.isArray(item.images) || !item.images.length);
        if (!needCover && !noAuto && item.cover) markCoverUsed(ent, pname, item.cover);   // 显式封面也登记，供后续篇目避让
        if (needCover || needBody) {
          const slots = needCover && needBody ? ['cover', 'body0', 'body1', 'body2']
            : needCover ? ['cover'] : ['body0', 'body1', 'body2'];
          const matched = imageMatch.pick({
            enterprise: ent,
            platform: pname,
            media: item.mediaName || item.media || '',
            articleType: item.articleType || item.topic || '',
            title: item.title,
            keywords: item.keywords || [],
            outline: String(item.content || '').slice(0, 800),
            body: item.content || '',
            slots,
            count: slots.length,
            usage: imageUsage,
            used: [...usedCoversFor(ent, pname)],   // 1210：本批已用封面不再自动选中
          });
          if (matched.ok && matched.picks.length) {
            const picks = matched.picks;
            if (needCover) {
              const cover = picks.find((p) => p.slot === 'cover') || picks[0];
              item.cover = cover.path;
              markCoverUsed(ent, pname, cover.path);
              log('  自动封面(标签+审核):', cover.name, '分=' + cover.score, '审核=' + (cover.review && cover.review.status));
            }
            if (needBody) {
              const rest = picks.filter((p) => p.slot !== 'cover' && p.path !== item.cover).slice(0, 3);
              if (rest.length) {
                item.images = rest.map((p) => p.path);
                log('  正文自动配图 x' + rest.length + '（段落匹配+审核；逐段命中 '
                  + rest.filter((p) => p.paragraphMatched).length + '/' + rest.length + '）');
              }
            }
          } else if (matched.ok && matched.fallback) {
            // 无已审候选或无主题命中都不拿其他图兜底；两种原因分开打，避免把“待审”误报成“无相关图”。
            log(matched.reason === 'NO_ELIGIBLE_IMAGE'
              ? '  ⚠ 没有「已审核且适用于当前平台」的配图：本篇不自动放图；先用 image_review.py 审核或补图'
              : '  ⚠ 已审图库无主题命中：本篇不自动放图（可补 tags/专属图或 AI 生成后再发）');
          } else if (entImgs.length) {
            // 无标签表：回退旧随机行为，但把「为什么还是随机」说清楚
            if (needCover) {
              // 1210：随机兜底同样避开本批已用封面（全部用尽才允许重复，并点名）
              const usedNow = usedCoversFor(ent, pname);
              let pool = entImgs.filter((p) => !usedNow.has(path.basename(String(p))));
              if (!pool.length) { pool = entImgs; log('  ⚠ 本批封面候选已用尽（图库小于篇数），此篇起允许重复'); }
              item.cover = pool[Math.floor(Math.random() * pool.length)];
              markCoverUsed(ent, pname, item.cover);
              log('  自动封面(无标签表·随机):', path.basename(item.cover));
            }
            if (needBody) {
              const picks = store.pickImages(entImgs, 3, item.cover ? [item.cover] : null);
              if (picks.length) { item.images = picks; log('  正文自动配图 x' + picks.length + '（无标签表·随机）'); }
            }
            if (!imgWarnedEnt.has(ent)) {
              imgWarnedEnt.add(ent);
              log('  ⚠️ 企业「' + ent + '」没有 配图标签.json，配图仍是随机分配（无法判断图与题是否相关）；建议按 企业配图/使用说明.md 补标签表');
            }
          }
        }
        if (!entImgs.length && (!item.cover || !Array.isArray(item.images) || !item.images.length) && !imgWarnedEnt.has(ent)) {
          imgWarnedEnt.add(ent);
          log(`  ⚠️ 配图提醒: 企业「${ent}」的配图库为空或不存在（${store.imageLibraryDir(ent) || '企业名非法'}），本次将无自动封面/正文图（小红书等强制配图平台会失败）。请先往该文件夹放图，规则见 企业配图/使用说明.md`);
        }

        const tmax = TITLE_LIMITS[pname];
        if (tmax && String(item.title || '').length > tmax) {
          throw new Error(`blocked: 标题超长（${String(item.title || '').length} > ${tmax} 字，平台 ${pname}），未发布；请改标题后重跑（不要依赖适配器静默截断）`);
        }
        const itemTimeoutMs = Number(cfg.behavior.itemTimeoutMs) || 15 * 60 * 1000;
        let itemTimer = null;
        const itemStartedAt = Date.now();
        const r = await Promise.race([
          platforms[pname].publish(page, item, cfg.behavior, log, SHOT_DIR, { draft: DRAFT }),
          new Promise((_, reject) => {
            // 1029 C7：单篇硬超时。对端半挂时 undici 默认 300s+，一篇就能吃满 06:00 窗口。
            // 1031 修：超时以前会落进 state.classify 的 failed 分支 → 记 retry（最多重投 maxRetries
            //   次），而这一篇很可能已经提交成功，重投就是重复发布。现在打 code=ITEM_TIMEOUT，
            //   catch 里直接记 blocked，并把「哪一篇、卡了多久」写进 reason 供人后台核对。
            itemTimer = setTimeout(() => {
              const waited = Math.round((Date.now() - itemStartedAt) / 1000);
              const te = new Error(`timeout: 单篇硬超时 ${Math.round(itemTimeoutMs / 1000)}s（平台 ${pname}，item=${item.id}，标题《${item.title}》，实际已等 ${waited}s）——可能已提交，去后台核对，不要盲重投`);
              te.code = 'ITEM_TIMEOUT';
              reject(te);
            }, itemTimeoutMs);
            if (itemTimer.unref) itemTimer.unref();
          }),
        ]).finally(() => { if (itemTimer) clearTimeout(itemTimer); });
        const mode = r.mode || (DRAFT ? 'draft' : 'publish');
        // 1029 C1：请求正式发布却只拿到草稿，不得记 done（旧行为把草稿当已发布，报告全绿）。
        if (!DRAFT && mode === 'draft') {
          throw new Error('平台只返回草稿（mode=draft），但本次请求正式发布；不记为 done（草稿可人工发布）');
        }
        // aiDeclaration：知乎 1013 起由适配器回报「这篇有没有带 AI 创作声明」（回退旧端点＝MISSING-fallback-legacy）。
        //   不落进 progress/report 就没人能在收尾报告里逐篇如实写「未携带」——日志行会被当成「发布成功」盖过去。
        // 1029 C13：适配器没回报的（百家号/抖音/搜狐等）统一记 MISSING，报告逐篇可见；是否强制声明由用户定。
        const aiDecl = r.aiDeclaration || 'MISSING';
        if (aiDecl === 'MISSING') log(`  ⚠ ${k} 未回报 AI 创作声明（aiDeclaration=MISSING）——报告已标注，是否补声明待用户定`);
        // 1102 B2：平台把「发布成功」和「本篇的公开链接」分开发时（小红书），取不到链接要标
        // link-unavailable 落进 progress/report——交付底账据此报「缺公开链接」，而不是拿假链接充数。
        const linkUnavailable = r.linkUnavailable ? true : undefined;
        // 1111：顺企发后回读结果落账——「日志说插了 3 张」与「线上真有 3 张」是两件事，
        //   不落进 progress/report 就没人能在收尾报告里逐篇如实写（示例企业A机产品 0 图连绿 7 天即此因）。
        const publicImgs = r.publicImgs || undefined;
        if (publicImgs && publicImgs.verdict !== 'ok') {
          log(`  ⚠ ${k} 发后公开页配图回读[${publicImgs.verdict}]：${publicImgs.reason}（${publicImgs.url || r.url}）`);
        }
        setProg(k, { status: 'done', url: r.url, shot: r.shot, mode, aiDeclaration: aiDecl, linkUnavailable, publicImgs, ts: Date.now() });
        report.push({ key: k, status: 'done', url: r.url, mode, aiDeclaration: aiDecl, linkUnavailable, publicImgs });
        log(`✅ ${k} ${mode}成功 ${r.url || (linkUnavailable ? '(平台未给公开链接 link-unavailable)' : '(未取到URL，见截图)')}`);
        // browser 关闭放到 finally

        // 篇间隔（防风控）：1013 起按平台解析（顺企网 30-60 秒、其余平台仍 1-2 分钟），判据唯一来源 lib/pace.js
        const gapB = pace.gapBounds(cfg, pname);
        const gapMs = pace.gapMs(cfg, pname);
        processedThisRun++;
        // 本轮配额已满就不要再睡这一觉：下一篇由下一轮的断点续跑接，省下的正好是一整个篇间隔
        if (MAX_ITEMS > 0 && processedThisRun >= MAX_ITEMS) {
          log(`本轮 ${MAX_ITEMS} 篇已满（${pname}），跳过篇间休息直接收尾`);
        } else {
          log(`休息 ${Math.round(gapMs / 1000)} 秒（防限流；${pname} 区间 ${gapB.min / 1000}-${gapB.max / 1000} 秒，来源 ${gapB.source}）…`);
          // 篇间自愈（0903）：休息窗口开头探活实例，掉了立即重拉——利用死时间，
          // 同平台下一篇开场即健康实例（connect 自愈只救连接，这里救实例）
          const ist0 = driver.instanceState(pcfg.port, pcfg.profileDir);
          if (ist0 !== 'healthy') {
            try {
              driver.ensureChrome(pcfg, { headless: headlessFor(pname), startMinimized: startMinimizedFor() });
              log(`  ⚠ 篇间发现实例异常（${driver.instanceStateLabel(ist0)}），休息期已重新拉起`);
            } catch (e) { log(`  ⚠ 休息期重拉实例失败: ${e.message.slice(0, 80)}（下一篇 connect 自愈会再试）`); }
          }
          await new Promise(r => setTimeout(r, gapMs));
        }

      } catch (e) {
        const msg = e.message;
        // 1031：单篇硬超时＝按 blocked 收口，不进 retry（重投可能造成重复发布）。
        //   锁由 finally 释放，循环继续下一篇——一篇卡住不再拖死整班。
        const timedOut = !!(e && e.code === 'ITEM_TIMEOUT');
        // 1112：当日额度用尽 → 延后（只对 config 开了 quotaDeferrable 的平台生效，本次只开顺企）。
        //   为什么不是 blocked：额度是自然日重置的，交人工没用、且 noRepublishBlocked 会让它**永远不发**；
        //   为什么不是当天 retry：顺企网每篇浏览器工作 p50=196 秒，撞一次上限再撞九次＝纯烧一小时。
        //   落法＝status 记 retry + quotaDefer 写**当天日期**，collectPending 见同日即跳过 ⇒ 次日自动回待投面。
        //   两条来源——适配器现场打的 e.quotaLike（能在「列表未命中→blocked」之前定性），或文案命中 quotaLike 兜底。
        const quotaDefer = !timedOut && !!(cfg.platforms[pname] && cfg.platforms[pname].quotaDeferrable) && (!!(e && e.quotaLike) || state.quotaLike(msg));
        const cls = timedOut ? 'blocked' : (quotaDefer ? 'defer' : state.classify(e, msg));
        if (timedOut) log(`⏱ ${k} 单篇硬超时 → 记 blocked（锁照常释放、继续下一篇；去后台核对，不要盲重投）`);
        if (quotaDefer) log(`⏳ ${k} 判为「当日额度用尽」→ 记 defer（当天不再撞、不进 blocked 终态），额度重置后自动回到待发面：${msg.slice(0, 120)}`);
        const reachedMax = quotaDefer ? false : state.nextRetry(prog, k, cfg.behavior.maxRetries);
        const retryCnt = quotaDefer ? ((prog[k] && prog[k].retry) || 0) : ((prog[k] && prog[k].retry || 0) + 1);
        setProg(k, {
          status: cls === 'blocked' ? 'blocked' : (reachedMax ? 'failed' : 'retry'),
          err: msg,
          retry: retryCnt,
          quotaDefer: quotaDefer ? localDate() : undefined,
          // 1102 A3：单篇硬超时可能「其实已经提交了」，不能当普通 blocked 静默跳过；
          // 留给 run_batch_until_done 单列 NEEDS-CHECK 交人工核对，不自动重投。
          timeout: timedOut || undefined,
          ts: Date.now()
        });
        log(`❌ ${k} ${cls}: ${msg.slice(0, 200)}`);
        processedThisRun++;   // 1013: 失败也算「本会话真投过一篇」，否则全 blocked 的一轮既发不出量也到不了 --max-items
        failedThisRun++;
        // 失败现场定性（0903）：实例消失=被杀/自崩；被顶替=多角色抢端口；健在=适配器层错误
        try {
          const ist = driver.instanceState(pcfg.port, pcfg.profileDir);
          log(`   失败现场: ${driver.instanceStateLabel(ist)}（port=${pcfg.port}）`);
        } catch (_) {}
        // 不再因为单篇 blocked 中断整轮 — 继续试下一篇（用户期望尽量自动）
      } finally {
        // ⚠️ 0918 收尾口径统一（成功 / 失败 / needs-login / 其它中止，一律一致）：
        //    关掉实例内**所有工作页**（适配器/站点自己开的标签页也算），再补一张空白页保活。
        //    原口径只关 page 一个变量，站点自开的标签页会残留成「活页面」，把空闲回收器的
        //    判据④（页面上有活内容不关）无限期挡住——0918 示例企业A百家号/头条两实例挂了 5 小时、
        //    连累两晚瘦身 A 段，根因就是这个。收尾后实例回到「只余空白页」的空闲态，
        //    回收器空闲满 30 分钟即可正常收（下次 ensureChrome 几秒重拉）。
        //    浏览器本身保持运行供后续复用（playwright 1.62 的 browser.close() 只断 CDP 连接，
        //    为兼容后续版本语义仍不动浏览器进程）。
        // --keep-open（1106，仅 weixin）：草稿页就是人工群发的操作台，关了用户还得重开后台。
        //   保留实例与工作页，批末也不回收/不关闭；用户群发完自行关（9876 实例管理或任务管理器）。
        if (KEEP_OPEN && pname === 'weixin') {
          keepOpenPorts.add(pcfg.port);
          driver.keepOpenPort(pcfg.port);   // 退出兜底同样豁免（人工群发完再关）
          log('  保留 weixin 实例与草稿页（--keep-open）：人工群发后请自行关闭');
        } else {
          try { await closeWorkPages(browser && browser.contexts()[0], log); } catch (e) {}
        }
        // 1208：config 明确排除回收的「企业×平台」（如示例企业A/weixin 的会话级登录）也不能被退出兜底误关。
        if (!recycleFor(ent, pname)) { driver.keepOpenPort(pcfg.port); configKeepOpenPorts.add(pcfg.port); }
        // 0921：平台级「跑完即关」。放在 clearPublishing/release **之前**——心跳与锁都还握在手里，
        //   此刻回收不会被别的进程抢端口，也不会让 9876 误判成「发布中途实例没了」。
        if (recycleFor(ent, pname) && !keepOpenPorts.has(pcfg.port)) {
          const hb = driver.readPublishing(pcfg.profileDir);   // ⚠ 必须在 clearPublishing 之前读
          const verdict = driver.shouldRecycle({
            enabled: recycleFor(ent, pname),   // 与外层 if 双重把关：将来有人摘了外层，这里仍能拦住
            usedByBatch: usedPorts.has(pcfg.port),
            watchSrc: hb && hb.src,
            watchTs: hb && hb.ts,       // 0922：watch 心跳的年龄闸（超龄=残留，不再永久挡回收）
            isLastUse: lastUse.get(`${ent}:${pname}`) === bidx * 1000 + pidx
          });
          if (verdict.recycle) {
            // 0924：回收之前先做头条可见性核验——核验要用这个实例（回收后 CDP 端口就没了）
            await checkToutiaoVisibility('before-recycle');
            const rr = await driver.recycleInstance(pcfg.port, log);
            usedPorts.delete(pcfg.port);            // 已回收：批末收尾循环别再对它白跑一次 connect
            log(`♻ ${k} 回收实例 :${pcfg.port}（${verdict.reason}；优雅关闭 ${rr.waitedMs}ms${rr.killed ? '，超时强杀' : ''}）`);
          } else if (lastUse.get(`${ent}:${pname}`) === bidx * 1000 + pidx) {
            // 0922：没触发也要留痕。此前"没触发"是全静的——日志里既没有回收行、也没有"为什么没回收"，
            //   0922 核查首晚试跑时因此完全判不了（只能拿 profile mtime 旁证，且证明不了）。
            //   只在「本批最后一次用」这一刻记，避免每篇都刷一行。
            log(`♻ ${k} 本批已发完、但未回收 :${pcfg.port}（${verdict.reason}）`);
          }
        }
        driver.clearPublishing(pcfg.profileDir);   // 释放发布占用心跳，巡检恢复该平台检测
        if (pubLock) pubLock.release();            // 释放「企业×平台」发布锁，排队中的任务接上
      }
    }
  }

  // 0924：核验体已挪进 checkToutiaoVisibility()（定义在 lastUse 预计算之后，回收头条实例之前会先调它）。
  //   这里只剩**兜底**：本批没触发平台级回收、或回收被 watch 心跳挡住时，实例还活着，照样核验一次；
  //   核验过的企业直接跳过（ttChecked），每企业一批最多核验一次。
  await checkToutiaoVisibility('batch-end');

  // 0912 收尾策略（时间分段，用户定）：
  //   可见模式（夜间/定时任务，--visible 强制同）→ 发布完**关闭**本批用过的实例（不留窗口，CDP Browser.close + taskkill 兜底；
  //     已知代价：页面即会话的站点（顺企：登录态虽为持久 Cookie，但短命会话态下重启需重授权）——夜批现不含顺企）；
  //   1208 用户定：跑批脚本自己拉起的实例一律关，不再「工作时间停屏外等复用」——
  //     残留活页面会永久挡住空闲回收器，现场见过 200+ 小时僵尸窗口。--keep-open / config 回收例外仍豁免。
  for (const port of usedPorts) {
    if (keepOpenPorts.has(port)) {
      log(`🪟 保留实例 :${port} 未关（--keep-open，人工处理完再关）`);
      continue;
    }
    if (configKeepOpenPorts.has(port)) {
      log(`🪟 保留实例 :${port} 未关（config 回收例外，保持登录态）`);
      continue;
    }
    // 有人正在这个实例上看页面（open-platform 的 watch/watch-auto 保活）→ 批末也不关，
    //   否则会把用户正在核查的窗口收掉（与平台级回收的 watch 护栏同口径）。
    if (portProfile.get(port) && driver.hasFreshWatch(portProfile.get(port))) {
      log(`🪟 保留实例 :${port} 未关（watch 保活中，有人正在看页面）`);
      continue;
    }
    // 0921：与平台级回收共用同一条优雅关闭路径（等 Chrome 自己退出，超时才强杀），
    //   不再「close 完立刻 taskkill /F」——强杀来不及把 Cookie/LevelDB 落盘。
    try {
      const rr = await driver.recycleInstance(port, log);
      log(`🪟 已关闭实例 :${port}（批末收尾，等待 ${rr.waitedMs}ms${rr.killed ? '，超时强杀' : ''}）`);
    } catch (e) {
      try { driver.killProcessOnPort(port); } catch (_) {}
    }
  }

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  // ① 按企业分文件：row.key 形如 `<企业>:<itemId>:<平台>`（见 state.key），企业名取第一段
  const byEnt = new Map();
  for (const r of report) {
    const ent = String(r.key || '').split(':')[0] || batchEnterprise || '未知企业';
    if (!byEnt.has(ent)) byEnt.set(ent, []);
    byEnt.get(ent).push(r);
  }
  const perFiles = [];
  for (const [ent, rows] of byEnt) {
    const f = reportFileFor(ent);
    // 重跑已完成的批次时 report 为空（已完成篇目在开浏览器前就 continue，不进 report），
    // 此时不能拿 [] 覆盖上一轮的真实报告 —— 会被误读成「这家今天一篇没发」。
    if (!rows.length && fs.existsSync(f)) {
      log(`ℹ ${ent} 本轮 0 行（多为「跳过已完成」），保留上一轮报告: ${f}`);
      perFiles.push(f + '（未更新）');
      continue;
    }
    // 1029 G7：同一企业同日多批会把分文件覆盖成最后一批；先留一份归档（汇总不扫这个目录）。
    if (fs.existsSync(f)) {
      try {
        const archDir = path.join(__dirname, 'out', 'report-archive');
        fs.mkdirSync(archDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        fs.copyFileSync(f, path.join(archDir, String(ent).replace(/[\\/:*?"<>|]/g, '_') + '-' + stamp + '.json'));
      } catch (e) { log('ℹ 报告归档失败（不影响主报告）: ' + String(e.message).slice(0, 60)); }
    }
    writeJsonAtomic(f, rows);
    perFiles.push(f);
  }
  // ② 汇总视图 out/report.json = 目录内所有企业分文件的并集。
  //    数据源只认分文件、不读旧的 report.json —— 旧那份可能被并发写坏，读它反而把坏数据固化下来。
  //    并发下汇总仍可能只反映一家的写入，但下一次任何一次运行都会重建，不会永久丢失。
  const merged = [];
  let dirReadable = true;
  const skippedBad = [];
  try {
    for (const fn of fs.readdirSync(REPORT_DIR).sort()) {
      if (!fn.endsWith('.json')) continue;
      try {
        const rows = JSON.parse(fs.readFileSync(path.join(REPORT_DIR, fn), 'utf8'));
        if (Array.isArray(rows)) merged.push(...rows); else skippedBad.push(fn + '(非数组)');
      } catch (e) { skippedBad.push(fn + '(读不出)'); }
    }
  } catch (e) { dirReadable = false; log(`ℹ 汇总视图跳过重建：读 ${REPORT_DIR} 失败（${e.message.slice(0, 60)}），保留上一轮 report.json`); }
  // 1014：坏分文件要点名——原实现静默跳过，汇总里少一家企业与「这家今天没发」长得一模一样
  if (skippedBad.length) log(`ℹ 汇总跳过 ${skippedBad.length} 个分文件: ${skippedBad.join(' , ')}`);
  if (dirReadable) writeJsonAtomic(REPORT, merged);
  log(`完成。成功 ${report.filter(r => r.status === 'done').length} 篇，报告: ${perFiles.join(' , ')}（汇总: ${REPORT}）`);
  // 批次收尾上报：看板据此把这一轮标成「已结束」并显示最终成功/失败数（失败不抛，见 feed 头注）
  feed.emit({ runId, phase: 'run-end', batch: batchName, ent: batchEnterprise,
    mode: DRAFT ? 'draft' : 'publish', total: taskTotal,
    done: report.filter((r) => r.status === 'done').length,
    failed: failedThisRun });
  log(progressSummary(prog, items, taskTotal));
  if (PRINT_PROGRESS) log('进度: ' + JSON.stringify(prog, null, 2));
  // 1208：批末循环只关 usedPorts 里的；ensureChrome 拉起后连接失败/中途抛错的那类端口
  //   可能没进 usedPorts，这里按「本进程自己拉起的」再兜一遍，避免漏网。
  try { await driver.recycleLaunched(log); } catch (_) {}
  // CDP 连接（connectOverCDP）会钉住事件循环；实例已在上面按“自己拉起的必关”收尾，
  // 不显式退出进程会永远挂起（batch-publish spawn 场景会累积僵尸进程）
  process.exit(0);
}

run().catch(async (e) => {
  console.error('FATAL', e);
  // 异常路径同样收尾：只关本进程自己拉起的实例，复用别人的不动；失败不掩盖原始异常。
  try { await driver.recycleLaunched(log); } catch (_) {}
  process.exit(1);
});
