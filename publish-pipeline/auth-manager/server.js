// server.js —— 授权管理器本地服务（原生 http，零依赖，绑 127.0.0.1:9876）
// 用法: node auth-manager/server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync, execFileSync, spawn } = require('child_process');

// python 子进程一律锁 UTF-8：这些调用都用管道收 stdout，此时 Python 退回系统 ANSI 代码页（本机 cp936），
// 而 make_full_package.py 成功路径就要打印 ✅(U+2705)——GBK 编不出会 UnicodeEncodeError 崩在非零退出。
// 0920 实测（同一坑先让 selfcheck 的 4 个回归测试假报黄）。详见 规范/发布管线运维.md「发布中心起不来」节。
const PY_UTF8_ENV = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });

const platforms = require('./platforms');
const ports = require('./ports');   // 0915: CDP 端口唯一来源（企业 × 平台）
const store = require('./store');
const sessionExpiry = require('./session-expiry');   // 0914：卡片「预计到期」= 读登录态 Cookie 的真实到期时间
const clientScope = require('../lib/client-scope');   // 1012：已交给客户机的企业×平台，公司机连「授权」也不给点（正本＝auth-manager/client-scope.json）
const { resolveBrowserPath } = require('./lib/browser-path');
// 0916：登录判据改为「页面层 + 凭证 Cookie 层」两层（见 lib/detect-login.js 顶部说明）
const { judgeLoggedIn } = require('./lib/detect-login');
const authCancel = require('./lib/auth-cancel');   // 1028：中止授权时还原「点授权前」的状态
const authServiceAdapter = require('./lib/auth-service-adapter');   // 1202：auth-service 三态接线（默认 legacy）

// ===== 发布链路依赖 =====
const driver = require('../lib/driver');
const publock = require('../lib/publock');
const state = require('../lib/state');
const feed = require('../lib/publish-feed');
const { spawnDetached } = require('../lib/background-spawn');   // 1102 J2：等 'spawn' 再回执   // 0917: 发布事件流（页面「发布进度」看板的数据源，见其头注）
const { createReader } = require('../lib/delivery-reader');
const deliveryReader = createReader();
const { createStreamer } = require('../lib/feed-stream');   // 1106: 看板 SSE 推送（数据源与 /api/publish/feed 同一份事件流）
const feedStreamer = createStreamer({ file: feed.FEED_FILE });
const delivery = require('../lib/delivery-ledger');   // 1023 第二轮：交付底账（只读聚合证据，页面「交付追踪」区的数据源）
const remoteInstances = require('../lib/remote-instances');   // 1112：外部机＝OpenChamber 远程实例（策略 + relay 探活）
const { restoreWindowOnScreen } = require('../lib/helpers');
const { writeJsonAtomic } = require('../lib/atomic-write');   // 1119：平台状态缓存落盘（同卷 tmp+rename）
const { normalizeInstanceWindows } = require('../lib/win-window');   // 0915: OS 层窗口归位（CDP 够不到的停靠窗）
// 适配器注册中心(自动扫描 platforms/*.v3|v4.js,新增平台零改动)。
// ⚠ 0917 起本服务**不再用它发布**——只用于「二段验证」时调平台 probe 确认会话有效性（见 checkOne）。
const PUB_ADAPTERS = require('../lib/registry').adapters;
// ⚠ 0917 用户定：本服务（9876）**只做授权与发布进度**，不再承载任何发文动作。
//   随之删除：POST /api/publish/<平台> · /api/publish/batch · /api/publish/<平台>/cancel ·
//   GET /api/publish/status(/:jobId) · POST /api/generate · runPublish() · runBatch() ·
//   内存台账 publishJobs 与落盘台账 auth-state/publish-state.json。
//   删因（0910《发布中心-工作空间模块连接审计》）：H2 双发布入口状态分裂——9876 那套与 CLI 各自
//   写自己的台账，同一篇经 9876 发过后 progress.json 看不到 done，CLI 重跑会**真实重复发布**；
//   H5 只有「9876 一句话生成直发」这条链会踩知乎 md/html 口径（会出排版事故）。
//   **唯一发布入口 = publish-pipeline/index.js（CLI）**，页面负责登录态与进度可视化。
// 发布进度的事件流落 auth-state/（运行状态，不进包、不被瘦身删）；长期口径仍读 progress.json（唯一断点）
const PROGRESS_FILE = path.join(__dirname, '..', 'progress.json');
// 2026-08-28 约定：临时文件统一输出到工作区 临时文件/ 目录，不再散落 out/ 与根目录
// 0920：工作空间根改由 __dirname 反推。原来这里写死 'D:/path/to/workspace/临时文件'，
//   而 apply_update_package.py 的路径自适应只改写 config.json 与 .bat、**改不到 js 源码**
//   → 换机/搬到别的盘之后，9876 的运行日志与核验报告会静默落到一个不存在（或更糟：别人）的目录。
const WS_ROOT = path.resolve(__dirname, '..', '..');       // 工作空间根（auth-manager → publish-pipeline → 根）
const OUT_DIR = path.join(WS_ROOT, '临时文件');
fs.mkdirSync(OUT_DIR, { recursive: true });

let playwright;
try { playwright = require('playwright'); }
catch (e1) {
  // 0907: fallback 改指工作空间根 node_modules；0920 再把最后一级从 C 盘 binaries（本机不存在、
  // 且抛的是 MODULE_NOT_FOUND 而不是「装依赖」的提示）改指管线自己那份
  try { playwright = require(path.join(WS_ROOT, 'node_modules', 'playwright')); }
  catch (e2) { playwright = require(path.join(__dirname, '..', 'node_modules', 'playwright')); }
}
const { chromium } = playwright;

const ROOT = path.resolve(__dirname, '..');                 // publish-pipeline/
// 0922 M0：经 wsroot.loadConfig() 读——chromePath/nodePath/browser 三个绝对键会落回本工作空间
//   （配置里写着别的机器/别的目录时，9876 不再静默驱动那边的 chrome）。机制见 lib/wsroot.js 头注。
const CFG = require('../lib/wsroot').loadConfig(path.join(ROOT, 'config.json'));

// 浏览器探测：优先 cfg.browser（兼容老配置），再 Edge / Chrome 多路径 / PATH 上可执行文件
const BROWSER_INFO = resolveBrowserPath({ browser: CFG.browser, chromePath: CFG.chromePath });
const CHROME = BROWSER_INFO && BROWSER_INFO.path || null;
// 0922 M1：端口取自 auth-manager/ports.js（唯一来源，portBand 生效）——副本里它是 10876。
//   若继续写死 9876，副本的发布中心会与老空间的**抢同一个端口**，且症状是「9876 被占用但不是发布中心页面」
//   这种要人工判断的假警报，而不是明确报错。
const PORT = require('./ports').publishCenterPort();
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
const SELF_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`, `http://[::1]:${PORT}`]);
const AUTH_TIMEOUT_MS = 600 * 1000;                          // 授权等待最长 10 分钟（0910 自 300s 放宽：扫码+短信验证+弹窗流程实测常超 5 分钟）

const inflight = {};   // `${ent}\0${platform}` → {status, since, enterprise, left, cancel?}
const inflightKey = (ent, platform) => `${ent}\u0000${platform}`;
const cancelled = new Set();   // 已被用户取消但 runAuth 还在跑的 platform（防止 inflight 被删后 while 不知道退）
const lastJudgeWhy = {};       // platform → 上一条已打印的「判未登录」原因（同一个原因不刷屏）
const exportState = { running: false, last: null };  // 导出任务状态（异步执行，不阻塞主线程）
const portOwner = {};  // port → {enterprise, platform}
const deletingEnterprises = new Set();

// 0916：控制台时间戳改**本机时间**。原写法 `new Date().toISOString().slice(11,19)` 取的是 **UTC**，
// 比墙上的钟慢 8 小时——用户 0916 看控制台时「时间对不上」，做排障时也容易误读（07:00 那批的日志
// 在窗口里显示成 23:0x，看着像半夜跑的）。只改控制台前缀，**不动任何落盘时间戳**（那些是 ISO/毫秒数，
// 由各自的写入方决定，改了会破坏解析）。
const stamp = () => { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()); };
const log = (...a) => console.log(`[${stamp()}]`, ...a);

// ---------- auth-service 适配层（默认 legacy；见 lib/auth-service-adapter.js） ----------
// 开关：AUTH_SERVICE_MODE=legacy|shadow|primary（默认 legacy），AUTH_SERVICE_BASE=回环地址。
// shadow 只读状态、不复制写动作；primary 在连接拒绝/5xx 时回退旧路径，4xx 不回退。
let AUTH_ADAPTER_INSTANCE = null;
function getAuthAdapter() {
  if (AUTH_ADAPTER_INSTANCE) return AUTH_ADAPTER_INSTANCE;
  AUTH_ADAPTER_INSTANCE = authServiceAdapter.createFromEnv({ log });
  if (AUTH_ADAPTER_INSTANCE && !AUTH_ADAPTER_INSTANCE.isLegacy) {
    log(`[auth-adapter] mode=${AUTH_ADAPTER_INSTANCE.mode} base=${AUTH_ADAPTER_INSTANCE.baseUrl}`);
  }
  return AUTH_ADAPTER_INSTANCE;
}

function serviceErrorResponse(error, fallbackCode) {
  return {
    error: error && error.code ? error.code : (fallbackCode || 'AUTH_SERVICE_FAILED'),
    message: error && error.message ? error.message : String(error || 'auth-service 调用失败'),
  };
}

async function startViaAuthService(ent, platform) {
  const adapter = getAuthAdapter();
  if (!adapter || adapter.isLegacy) return null;
  if (adapter.isShadow) {
    adapter.shadowStatus(ent, platform, 'start');
    return null;
  }
  try {
    const result = await adapter.start(ent, platform);
    log(`[auth-adapter] primary start via=auth-service request=${(result && result.request_id) || '-'}`);
    return result;
  } catch (error) {
    if (!adapter.shouldFallback('start', error)) throw error;
    log(`[auth-adapter] primary start 回退 legacy：${error.code || 'ERROR'} ${String(error.message || error).slice(0, 120)}`);
    return null;
  }
}

async function checkPlatform(ent, platform) {
  const adapter = getAuthAdapter();
  if (!adapter || adapter.isLegacy) return quickCheck(ent, platform);
  if (adapter.isShadow) {
    adapter.shadowStatus(ent, platform, 'check');
    return quickCheck(ent, platform);
  }
  try {
    return await adapter.check(ent, platform);
  } catch (error) {
    if (!adapter.shouldFallback('check', error)) {
      return { ok: false, skipped: false, err: error.code || 'AUTH_SERVICE_FAILED', msg: error.message || String(error) };
    }
    log(`[auth-adapter] primary check 回退 legacy：${error.code || 'ERROR'} ${String(error.message || error).slice(0, 120)}`);
    return quickCheck(ent, platform);
  }
}

async function revokeViaAuthService(ent, platform) {
  const adapter = getAuthAdapter();
  if (!adapter || adapter.isLegacy) return null;
  if (adapter.isShadow) {
    adapter.shadowStatus(ent, platform, 'revoke');
    return null;
  }
  try {
    const result = await adapter.revoke(ent, platform);
    log(`[auth-adapter] primary revoke via=auth-service profileDeleted=${result && result.profileDeleted === true}`);
    return result;
  } catch (error) {
    if (!adapter.shouldFallback('revoke', error)) throw error;
    log(`[auth-adapter] primary revoke 回退 legacy：${error.code || 'ERROR'} ${String(error.message || error).slice(0, 120)}`);
    return null;
  }
}

async function cancelViaAuthService(ent, platform) {
  const adapter = getAuthAdapter();
  if (!adapter || adapter.isLegacy) return null;
  if (adapter.isShadow) {
    adapter.shadowStatus(ent, platform, 'cancel');
    return null;
  }
  try {
    const result = await adapter.cancel(ent, platform);
    log(`[auth-adapter] primary cancel via=auth-service cancelled=${result && result.cancelled === true}`);
    return result;
  } catch (error) {
    if (!adapter.shouldFallback('cancel', error)) throw error;
    log(`[auth-adapter] primary cancel 回退 legacy：${error.code || 'ERROR'} ${String(error.message || error).slice(0, 120)}`);
    return null;
  }
}

// 1028：客户机承接范围只在启动时读一次。clientScope.load() 会做机器角色判定（含 schtasks 探测），
// 放进 /api/status 等于每 5 秒 spawn 一次命令。承接方变更按既有约定「改 client-scope.json 后重启 9876」。
const CLIENT_SCOPE_MAP = {};
try {
  const sc = clientScope.load({});
  for (const r of (sc.rows || [])) {
    CLIENT_SCOPE_MAP[r.enterprise] = CLIENT_SCOPE_MAP[r.enterprise] || {};
    for (const cp of r.platforms) {
      CLIENT_SCOPE_MAP[r.enterprise][cp] = { machine: r.machine, taskbook: r.taskbook || null };
    }
  }
  if (sc.err) log('[客户机承接] ⚠ ' + sc.err);
} catch (e) { log('[客户机承接] ⚠ 读取失败（本机按无承接显示）: ' + String(e.message).slice(0, 80)); }

// ---------- Chrome 生命周期 ----------
function probe(port) {
  try { execSync(`curl -fsSL --max-time 3 http://127.0.0.1:${port}/json/version`, { encoding: 'utf8', stdio: ['pipe','pipe','ignore'] }); return true; }
  catch (e) { return false; }
}

async function killChromeOnPort(port, expectedProfile) {
  if (!probe(port)) return;
  if (expectedProfile && !driver.portOwnerMatches(port, expectedProfile)) throw new Error('浏览器归属无法确认，未关闭端口 ' + port);
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    // ⚠ playwright 1.62 实测：connectOverCDP 的 browser.close() 只断开 CDP 连接，不杀 Chrome。
    // 真正终止实例要走 CDP Browser.close 命令（0903 修正，原依赖 close 杀进程 + taskkill 兜底）
    try {
      const session = await browser.newBrowserCDPSession();
      await session.send('Browser.close');
    } catch (e) { log(`端口 ${port} CDP Browser.close 异常（${e.message.slice(0, 50)}），taskkill 兜底`); }
    await browser.close().catch(() => {});
    log(`已关闭端口 ${port} 上的 Chrome`);
  } catch (e) { log(`连接 ${port} 失败，taskkill 兜底:`, e.message.slice(0, 60)); }
  // 兜底：短轮询 3s 还占着就 taskkill，避免授权弹窗前 10s+ 的空窗
  for (let i = 0; i < 6; i++) { if (!probe(port)) return; await sleep(500); }
  try {
    if (expectedProfile && !driver.portOwnerMatches(port, expectedProfile)) throw new Error('浏览器归属已变化，未强制关闭端口 ' + port);
    const out = execSync(`netstat -ano | findstr "LISTENING" | findstr ":${port} "`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    const pid = (out.trim().split(/\r?\n/)[0] || '').trim().split(/\s+/).pop();
    if (pid && /^\d+$/.test(pid)) { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' }); log(`端口 ${port} CDP 关闭超时，已 taskkill ${pid}`); }
  } catch (_) {}
  for (let i = 0; i < 10; i++) { if (!probe(port)) break; await sleep(500); }
}

function ownerFile(pdir) { return path.join(pdir, '.owner'); }

function readOwner(pdir) {
  try { return JSON.parse(fs.readFileSync(ownerFile(pdir), 'utf8')); }
  catch (e) { return null; }
}

function writeOwner(pdir, ent, platform) {
  try { fs.mkdirSync(pdir, { recursive: true }); fs.writeFileSync(ownerFile(pdir), JSON.stringify({ enterprise: ent, platform, ts: Date.now() })); }
  catch (e) { log('写 .owner 失败:', e.message.slice(0, 50)); }
}

// 归属校验：端口空闲→直接启动；占用→校验 .owner 是否当前企业+平台，不匹配则杀掉重启
async function ensurePlatformChrome(ent, platform, opts = {}) {
  const pf = platforms[platform];
  const port = ports.portFor(ent, platform);   // 0915: 企业 × 平台端口
  const pdir = store.profileDir(ent, platform);
  const owner = readOwner(pdir);
  const expect = { enterprise: ent, platform };
  const matches = owner && owner.enterprise === ent && owner.platform === platform;

  if (probe(port)) {
    // 端口被占：校验内存映射与磁盘 .owner
    const mem = portOwner[port];
    if (!opts.forceRestart && ((mem && mem.enterprise === ent && mem.platform === platform) || matches)) {
      return;  // 复用
    }
    // forceRestart：授权流程必须弹出可见窗口——存量实例可能是发布管线拉起的无头浏览器
    // （.owner 只记企业/平台，无法区分有头/无头），一律杀掉重启有头实例
    log(`端口 ${port} 已有实例（${opts.forceRestart ? '授权需可见窗口，强制重启' : `非 ${ent}/${platform} 占用`}），关闭重启…`);
    await killChromeOnPort(port);
    await sleep(1500);
  }

  fs.mkdirSync(pdir, { recursive: true });
  // 1029 A10：同一 profile 若还挂在旧端口，Chrome 单例会把新进程转给旧实例，新端口永远起不来。
  // 发布侧 driver.ensureChrome 已有这段逃生；9876 自己拉实例这条路径以前没有，只能干等 20 秒报“启动失败”。
  try {
    const orphan = typeof driver.findInstanceByProfile === 'function' ? driver.findInstanceByProfile(pdir) : null;
    if (orphan && String(orphan.port) !== String(port)) {
      log(`[${ent}/${platform}] profile 的实例挂在旧端口 ${orphan.port}（现应为 ${port}）→ 关掉它再按映射端口重拉`);
      try { process.kill(Number(orphan.pid)); } catch (_) {}
      await sleep(2000);
      if (probe(orphan.port)) driver.killProcessOnPort(Number(orphan.port));
      await sleep(1000);
    }
  } catch (_) {}
  if (!CHROME) throw new Error('未找到 Chrome（系统 PATH 上的 chromium 也算）——本管线 0905 起**不用 Edge**，'
    + '请装 chrome-win64 便携版或在 config.json 里指 chromePath');
  // 0905:平台级 browser 覆盖优先(weixin/toutiao 试点 chrome-win64 统一内核),否则用全局探测结果
  const browser = (pf.browser && fs.existsSync(pf.browser)) ? pf.browser : CHROME;
  // 判断是否 Edge：Edge 不需要 --no-sandbox（且会报"不受支持的命令行标志"警告）
  const isEdge = /msedge/i.test(browser);
  // startUrl：授权场景直接以登录页启动，窗口弹出即是登录页，避免先开 about:blank 的空窗观感
  const startUrl = opts.startUrl || 'about:blank';
  const args = [
    '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-features=TranslateUI', '--disable-session-crashed-bubble',
    `--remote-debugging-port=${port}`, '--remote-allow-origins=*',
    `--user-data-dir=${pdir}`,
    // 0915：位置必须**显式**给（Chrome 会把上次窗口位置持久化进 profile 的 browser.window_placement，
    // 发布管线平时停靠在 -32000,-32000，不给位置就会把那个屏外坐标恢复回来 → 授权窗整块在屏外看不见）。
    // 尺寸 1280x960：实测工作区 1920x1040，80+960=1040 刚好贴底（原来的 1280x1800 比屏还高，
    // 窗口下边缘跑到屏幕外、连拖边框改大小都够不着）。
    '--window-position=80,80', '--window-size=1280,960',
    startUrl
  ];
  if (!isEdge) args.unshift('--no-sandbox');   // Chrome for Testing 才需要
  log(`[${ent}/${platform}] 启动浏览器: ${browser}（端口 ${port}）`);
  // Windows 下 detached spawn + WindowsHide=false 才能弹出 GUI 窗口
  const child = spawn(browser, args, { detached: true, stdio: 'ignore', windowsHide: false });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
  for (let i = 0; i < 20; i++) {
    if (probe(port)) break;
    if (child.exitCode !== null) throw new Error('Chrome 提前退出（exit ' + child.exitCode + '，端口 ' + port + '）');
    await sleep(1000);
  }
  if (!probe(port)) throw new Error(`Chrome 启动失败（端口 ${port}）`);
  writeOwner(pdir, ent, platform);
  portOwner[port] = expect;
  log(`Chrome 已启动: ${ent}/${platform} → :${port}`);
}

// ---------- 登录检测已抽到 lib/detect-login.js（0916：页面层 + 凭证 Cookie 层两层判据） ----------

// ---------- 授权流程（后台异步） ----------
async function runAuth(ent, platform, started = () => {}) {
  const pf = platforms[platform];
  let browser = null;
  try {
    const port = ports.portFor(ent, platform);
    inflight[inflightKey(ent, platform)] = { status: 'authorizing', since: Date.now(), enterprise: ent };
    // 0910：清掉上一轮残留的 err/url——否则卡片渲染成「授权中…，请重新授权」（旧 err 拼在新状态后）
    // 1028：重授权会换掉整份 profile，旧的 noCredential 结论文档必须同时作废；
    // 否则新卡在「授权中…」期间仍被前端按 no-credential 判成红色「登录态失效」。
    store.setPlatformState(ent, platform, { status: 'authorizing', err: null, url: null, noCredential: false });

    // forceRestart：杀掉可能在跑的无头实例（发布管线拉起），保证弹出可见登录窗口；
    // startUrl：窗口直接以登录页启动，弹出即是登录页（无 about:blank 空窗）
    if (driver.isPublishing(store.profileDir(ent, platform))) {
      log(`⚠ [${ent}/${platform}] 检测到 .publishing 心跳，授权强制重启可能打断正在进行的发布`);
    }
    // 0915：端口已按「企业 × 平台」隔离，授权只会重启本企业本平台的实例，不再需要跨企业告警
    // （旧逻辑：端口按平台共用，授权 forceRestart 会强杀别家企业的在用实例）
    await ensurePlatformChrome(ent, platform, { forceRestart: true, startUrl: pf.loginUrl });
    browser = await driver.connect(port, { retries: 2, log });
    const ctx = browser.contexts()[0] || await browser.newContext();
    // 复用第一个 page（若有关掉多余的，保留首个），避免关掉正在用的 page
    let page = ctx.pages()[0];
    for (const p of ctx.pages().slice(1)) { try { await p.close(); } catch (_) {} }
    if (!page) page = await ctx.newPage();
    // 0912 用户反馈"重授权不弹窗口"：存量最小化/屏外实例可能被 Chrome 单例静默接管，新窗口不弹。
    // 授权窗口必须可见（0905 铁律）——这里两层归位，缺一不可，且**顺序不能反**（0915 实测）：
    //   ① OS 层（Win32 枚举该实例全部有标题窗口）：CDP 只能归位"有页面的那个窗口"，Chrome 恢复出来的
    //      旧停靠窗（-32000 或屏幕左外侧、往往还最小化）CDP 够不到——那正是用户报的「只在任务栏出现图标」。
    //   ② CDP 层：Chrome 认 CDP 设的几何，而会对 Win32 SetWindowPos 的**尺寸**回写它记住的尺寸
    //      （实测设 960 高、读回来 1100 高），所以最终几何必须由 CDP 收口。
    await normalizeInstanceWindows(port, log).catch(() => {});
    await restoreWindowOnScreen(page, log).catch(() => {});
    started();

    log(`[${ent}/${platform}] 打开登录页: ${pf.loginUrl}`);
    // 窗口已由 startUrl 直接打开登录页；此处仅在页面不在平台域名上时补导航，
    // 不要对已在登录页的页面重复 goto——会打断已登录会话的自动跳转
    const navDeadline = Date.now() + 30000;
    let lastNavErr = '';
    while (Date.now() < navDeadline) {
      if (cancelled.has(inflightKey(ent, platform)) || inflight[inflightKey(ent, platform)]?.cancel) break;
      let onDomain = false;
      try {
        const u = new URL(page.url());
        const homeHost = new URL(pf.homeUrl).hostname.replace(/^www\./, '');
        onDomain = u.hostname === homeHost || u.hostname.endsWith('.' + homeHost);
      } catch (_) {}
      if (onDomain) break;
      try {
        await page.goto(pf.loginUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
        if (!/^about:blank$/i.test(page.url())) break;
      } catch (e) { lastNavErr = e.message.slice(0, 80); }
      try { if (page.isClosed && page.isClosed()) page = await ctx.newPage(); } catch (_) { try { page = await ctx.newPage(); } catch (_) {} }
      await sleep(4000);
    }
    log(`  页面就绪: ${page.url()}${lastNavErr ? '（最后错误: ' + lastNavErr + '）' : ''}`);
    await sleep(2000);

    const deadline = Date.now() + AUTH_TIMEOUT_MS;
    let detectCycles = 0;
    while (Date.now() < deadline) {
      // 取消检测（inflight 已被前端 cancel API 清空，所以查独立 cancelled Set）
      if (cancelled.has(inflightKey(ent, platform)) || inflight[inflightKey(ent, platform)]?.cancel) {
        const back = authCancel.restore(ent, platform);
        log(`⏹ [${ent}/${platform}] 用户取消，关闭授权窗口；按中止前状态显示：${back.status}`);
        await page.close().catch(() => {});
        await browser.close().catch(() => {});
        cancelled.delete(inflightKey(ent, platform));
        return;
      }
      await sleep(4000);
      // 每 ~60s 仍停在登录页未跳转 → reload 一次，触发已登录会话的重定向。
      // ⚠ 0904 修复：reload 前先检测用户是否正在填表（焦点在输入框或已有输入内容），
      //   正在输入时绝不刷新——否则会清掉用户已输入的账号/密码（0904 用户实测踩坑）
      // ⚠ 0911 修复：扫码登录页（二维码在屏）一律不刷新。公众号实测——页面每 60s 被 reload，
      //   二维码随之作废、扫码流程被打断，客户始终登不进来（Quark 手动开同一页面则正常）。
      //   现在 reload 只服务于「已登录会话需重定向」这一原意：页面既无输入、也无二维码时才刷。
      detectCycles++;
      if (detectCycles % 15 === 0) {
        try {
          const u = page.url();
          if (pf.unauthUrlRegex && pf.unauthUrlRegex.test(u)) {
            const hold = await page.evaluate(() => {
              try {
                const ae = document.activeElement;
                if (ae && /^(input|textarea|select)$/i.test(ae.tagName)) return 'input';
                const els = document.querySelectorAll('input[type="text"],input[type="password"],input[type="tel"],input:not([type])');
                for (const el of els) { if ((el.value || '').trim()) return 'input'; }
                // 扫码登录判定：二维码图（微信为 scanloginqrcode / 通用 qrcode 命名）或页面正文出现扫码字样
                const qr = document.querySelector('img[src*="qrcode" i], img[src*="scanlogin" i], img[src*="erweima" i], [class*="qrcode" i] img, [class*="qrcode" i] canvas');
                if (qr) return 'scan';
                const t = (document.body && document.body.innerText || '').slice(0, 1500);
                if (/扫码登录|扫一扫|扫描二维码|微信扫码/.test(t)) return 'scan';
              } catch (_) {}
              return '';
            }).catch(() => '');
            if (hold === 'input') {
              log(`  停留登录页较久，但检测到正在输入，跳过本次 reload`);
            } else if (hold === 'scan') {
              log(`  停留登录页较久，但二维码在屏（扫码登录中），跳过本次 reload——避免打断扫码`);
            } else {
              log(`  停留登录页超 60s 且无输入，reload 触发会话跳转…`);
              await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
            }
          }
        } catch (_) {}
      }
      // ⚠ 0912 视频号实测：平台登录成功后会把控制台开在新标签/顶替原页并自关旧登录页，
      //   runAuth 手里的 page 引用变成死页 → 之后每轮 detectLogin 都对死页 url() 抛错，
      //   永远判未登录，窗口干等到超时（用户明明已登录）。每轮检测前重新抓活页兜底。
      try {
        const pagesAlive = ctx.pages().filter(p => { try { return !p.isClosed(); } catch (_) { return false; } });
        let pageDead = false;
        try { pageDead = !pagesAlive.includes(page) || page.isClosed(); } catch (_) { pageDead = true; }
        if (pageDead && pagesAlive.length) {
          page = pagesAlive[pagesAlive.length - 1];
          log(`  [${ent}/${platform}] 授权页被平台新开/顶替，切换到活动页: ${(() => { try { return page.url().slice(0, 70); } catch (_) { return '(未知)'; } })()}`);
        }
      } catch (_) {}
      const r = await judgeLoggedIn(page, platform, pf).catch(e => ({ ok: false, url: 'err:' + e.message.slice(0, 40) }));
      // 0916：页面判据过了、凭证层没过（本次事故那种情形）——把原因写进日志，别静默地干等
      if (!r.ok && r.cookie && r.cookie.checked && !r.cookie.ok) {
        if (lastJudgeWhy[platform] !== r.why) {
          lastJudgeWhy[platform] = r.why;
          log(`  [${ent}/${platform}] 页面判据通过但零凭证 Cookie（应有: ${r.cookie.wanted.join('/')}）→ 仍判未登录，继续等待`);
        }
      } else if (r.ok) {
        lastJudgeWhy[platform] = '';
      }
      if (r.ok) {
        // 0905 用户实测：百家号/搜狐/头条 登录成功后平台还会要求手机号验证——
        // 不能立即落库关窗：等页面脱离验证态（正文含 验证码/短信/身份验证 等）再收尾；
        // 若掉回未登录态则交回外层循环继续等；验证 2 分钟未完成则窗口保留、状态照记（请人工完成）
        let settled = false, backToWait = false, noted = false;
        for (let i = 0; i < 24; i++) {
          if (cancelled.has(inflightKey(ent, platform)) || (inflight[inflightKey(ent, platform)] && inflight[inflightKey(ent, platform)].cancel)) break;
          await sleep(5000);
          const st = await page.evaluate(() => {
            const t = (document.body && document.body.innerText || '').slice(0, 2500);
            return { verify: /手机号?验证|短信验证|验证码|身份验证|安全验证/.test(t) };
          }).catch(() => ({ verify: false }));
          const still = await judgeLoggedIn(page, platform, pf).catch(() => ({ ok: false }));
          if (!still.ok) { backToWait = true; break; }
          if (!st.verify) { settled = true; break; }
          if (!noted) { noted = true; log(`  [${ent}/${platform}] 检测到手机号/安全验证待完成，窗口保留等待（最多 2 分钟）…`); }
        }
        if (backToWait) continue;
        if (cancelled.has(inflightKey(ent, platform)) || (inflight[inflightKey(ent, platform)] && inflight[inflightKey(ent, platform)].cancel)) {
          authCancel.restore(ent, platform);
          cancelled.delete(inflightKey(ent, platform));
          await page.close().catch(() => {});
          return;
        }
        if (!settled) log(`  [${ent}/${platform}] ⚠ 验证等待超时，窗口保留，请完成手机验证后再使用`);
        // 0914：记下授权时刻——它 + 平台 TTL 是「预计到期」读不到 Cookie 时的兜底估算基准
        store.setPlatformState(ent, platform, {
          status: 'authorized', lastCheck: Date.now(), url: r.url, err: null,
          authAt: Date.now(), authAtApprox: false
        });
        sessionExpiry.refresh(ent, { force: true });   // 刚登录完的 Cookie 才是最新的
        // keepAuthWindow:授权成功后**故意保留窗口**的钩子（历史理由是网易号「登录 Cookie 会话级、关窗即失效」）。
        // ⚠ 0915/0916 实测该结论证伪（网易号凭证是约 365 天的 P_INFO，关掉 Chrome 再重拉仍是登录态），
        //   网易号已把该字段摘掉 → 现无平台使用；机制保留，新平台确有「关窗即掉线」的会话态时再挂。
        if (pf.keepAuthWindow) {
          log(`✅ [${ent}/${platform}] 授权成功(keepAuthWindow:窗口保留,请勿手动关闭)`);
        } else if (!settled) {
          log(`✅ [${ent}/${platform}] 授权成功(验证未完成,窗口保留,请完成手机验证)`);
        } else {
          log(`✅ [${ent}/${platform}] 授权成功，稍后自动关闭授权窗口`);
          await sleep(2500);
          await page.close().catch(() => {});
        }
        break;
      }
      const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      // 只更新 left + status，避免重建对象丢 since，且对 cancel API 的 delete 鲁棒
      if (inflight[inflightKey(ent, platform)]) {
        inflight[inflightKey(ent, platform)].left = left;
        inflight[inflightKey(ent, platform)].status = 'authorizing';
      } else {
        // inflight 已被 cancel API 清掉，把 left 写回 cancelled Set 之外的临时变量，让超时判定还能感知
        // 这里什么都不做，cancel 已经把 state 写为 cancelled，line 186 会跳过
      }
    }
    if (store.loadState(ent)[platform]?.status !== 'authorized') {
      store.setPlatformState(ent, platform, { status: 'failed', err: '超时未完成登录' });
      log(`❌ [${ent}/${platform}] 授权超时，关闭授权窗口`);
      await page.close().catch(() => {});
    }
    await browser.close().catch(() => {});   // 断开 CDP，Chrome 保留运行
  } catch (e) {
    store.setPlatformState(ent, platform, { status: 'failed', err: e.message.slice(0, 100) });
    log(`❌ [${ent}/${platform}] 授权异常:`, e.message.slice(0, 80));
    started(e);
    if (browser) await browser.close().catch(() => {});
  } finally {
    delete inflight[inflightKey(ent, platform)];
  }
}

// 静默检测用浏览器：不弹窗。
//   Edge 已在跑 → 先校验实例归属(多企业隔离:port 上跑的必须是本企业本平台的 profile)，
//   属实才 CDP 复用只读检测；不属实(如别的企业登录留下的窗口)→ 杀掉重开 headless 同 profile 检测
//   Edge 没跑 → headless 加载同 profile 检测（不弹窗），检测完关闭
async function ensureSilentPage(ent, platform) {
  const pf = platforms[platform];
  const port = ports.portFor(ent, platform);   // 0915: 企业 × 平台端口
  const pdir = store.profileDir(ent, platform);

  if (probe(port)) {
    // 多企业隔离校验：复用 driver 的 user-data-dir 归属校验，防止把别家企业的登录态当成自家的（0831 实测）
    const owned = driver.portOwnerMatches(port, pdir);
    if (owned) {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const ctx = browser.contexts()[0] || await browser.newContext();
      // ⚠ 独立开临时页检测（0903 修复）：pages()[0] 可能正被发布管线使用，
      // 借用导航会直接打断在跑的发布（9237 交错失败成因之一）
      const page = await ctx.newPage();
      return { page, kind: 'cdp', close: async () => { try { await page.close(); } catch (_) {} await browser.close().catch(() => {}); } };
    }
    log(`端口 ${port} 实例非 ${ent}/${platform} 的 profile，kill 后 headless 重检`);
    driver.killProcessOnPort(port);
    await sleep(2000);
  }

  const ctx = await chromium.launchPersistentContext(pdir, {
    headless: true,
    executablePath: CHROME || undefined,
    args: ['--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-features=TranslateUI']
  });
  const page = ctx.pages()[0] || await ctx.newPage();
  return { page, kind: 'headless', close: async () => { await ctx.close().catch(() => {}); } };
}

// 同步快测（静默，不弹窗）
async function quickCheck(ent, platform) {
  const pf = platforms[platform];
  const port = ports.portFor(ent, platform);   // 0915: 企业 × 平台端口
  // 防重入：已在授权/检测中则跳过，避免覆盖 inflight 或抢同一 Chrome
  if (inflight[inflightKey(ent, platform)]) return { ok: false, skipped: true, msg: '已在检测/授权中' };
  // 发布避让（0903）：该企业/平台正在发布（含篇间休息）时跳过检测——
  // 心跳由发布端 driver.markPublishing 写入，巡检此时 kill/借用实例会直接打断发布
  if (driver.isPublishing(store.profileDir(ent, platform))) {
    log(`[${ent}/${platform}] 检测跳过：发布进行中（.publishing 心跳）`);
    return { ok: false, skipped: true, msg: '发布进行中，跳过检测' };
  }
  // 0915：端口已按「企业 × 平台」隔离（auth-manager/ports.js）——本企业本平台的端口上不可能有
  // 别家企业的在跑实例，故「跨企业避让」与「实例属于别家就跳过」两条补丁已删除；
  // 端口上若残留了旧实例（迁移前拉起的），ensureSilentPage 会按 profile 归属 kill 后重开。
  let handle = null;
  try {
    inflight[inflightKey(ent, platform)] = { status: 'checking', since: Date.now(), enterprise: ent };
    handle = await ensureSilentPage(ent, platform);
    const page = handle.page;
    // 快测是主动触发，先导航到 homeUrl 再只读检测
    await page.goto(pf.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(5000);
    // 0916：两层判据（页面层 + 凭证 Cookie 层）——没有登录凭证 Cookie 的 profile 不再可能被判已授权
    // 1020：静默快测允许 warm-up 两读（首读 0 命中→重导航→隔 6 秒再读）。
    //   runAuth 那两处（窗口里可能正有人输密码/扫码）**不传**，保持页面层「绝不 goto/reload」的不变量。
    let r = await judgeLoggedIn(page, platform, pf, { warmRetry: true });
    // 1023：凭证 Cookie 名单是「必要条件」不是「充分条件」——搜狐 ppinf/pprdig 是访问时重签的短效派生凭证，
    //   旧值过期后罐里会短暂空缺，而长寿命刷新凭证仍有效（10-23 实测：卡片红了一晚，点一次重新授权、未扫码即恢复，
    //   ppinf 在页面加载后当场重签）。这类「页面层过、凭证层没过」不能只凭 Cookie 名字判死：
    //   **凡有 verifyProbe 的平台，一律用真实 API 实调做终审**（用户 1023 定：所有这种卡都要解决，不止搜狐）。
    if (!r.ok && r.cookie && pf.verifyProbe) {
      const adapter = PUB_ADAPTERS[platform];
      if (adapter && typeof adapter.probe === 'function') {
        try {
          const pr = await adapter.probe(page, (...a) => log('  [' + platform + '/probe]', ...a));
          if (pf.verifyProbe(pr)) {
            log(`  [${ent}/${platform}] 凭证 Cookie 名称缺失，但 API probe 实调通过 → 判已登录（cookie=absent, probe=ok）`);
            r = { ok: true, url: r.url, why: r.why + '+probe-ok', cookie: r.cookie, probeRescued: true };
          }
        } catch (pe) {
          log(`  [${ent}/${platform}] probe 复审异常: ${pe.message.slice(0, 60)}`);
        }
      }
    }
    // 二段验证：配置了 verifyProbe 的平台（如公众号），用适配器 probe 带 Cookie 实调 API 确认会话有效性
    // ——服务端 session 过期时页面 URL 看不出来，只有实调接口才能发现（0831 公众号误判已授权的修复）
    if (r.ok && pf.verifyProbe && !r.probeRescued) {
      const adapter = PUB_ADAPTERS[platform];
      if (adapter && typeof adapter.probe === 'function') {
        try {
          const pr = await adapter.probe(page, (...a) => log('  [' + platform + '/probe]', ...a));
          if (!pf.verifyProbe(pr)) r = { ok: false, url: r.url };
        } catch (pe) {
          log(`  [${ent}/${platform}] probe 验证异常: ${pe.message.slice(0, 60)}`);
          r = { ok: false, url: r.url };
        }
      }
    }
    store.setPlatformState(ent, platform, {
      status: r.ok ? 'authorized' : 'unauthorized',
      lastCheck: Date.now(),
      url: r.url,
      // 0916：把「为什么判未授权」写进卡片，别再让用户对着「请重新授权」猜
      // 1020 分流：`cookie-jar-empty`＝罐子整个空（实例/profile 没挂上，先重跑检测，**不是**扫码问题）；
      //            `no-credential-cookie`＝有别的 Cookie 就是没凭证（才是真·请重新授权）。两者处置动作不同。
      // 1028：文案不再写「页面像已登录」——页面层可能只是游客态（CSDN/搜狐首页的通用头像选择器就会误命中）。
      //       没有凭证 Cookie 就是没有凭证，别让用户以为登录还在。
      err: r.ok ? null : (r.why === 'cookie-jar-empty'
        ? '重导航复测两次后 Cookie 罐仍为空（疑 profile 未挂载/起的是新实例）——先重跑一次检测，仍如此再重新授权'
        : r.why === 'no-credential-cookie'
          ? '未读到登录凭证 Cookie，请重新授权'
          : r.why === 'login-timeout-words'
            ? '平台页面提示登录超时，请重新授权'
            : '请重新授权')
    });
    if (r.cookie && r.cookie.reissuedAfterWarmup) {
      log(`  [${ent}/${platform}] ℹ 凭证 Cookie 是 warm-up 重导航后才出现的（首读 0 命中，罐内 ${r.cookie.firstTotal} 条）`
        + '——会话级 Cookie 由平台在页面加载时重签，这类首读为空不作掉登录结论');
    }
    // 检测=真访问了一次该平台，Cookie 可能已被续期 → 顺手刷新「预计到期」（0914）
    if (r.ok) sessionExpiry.refresh(ent, { force: true });
    log(`[${ent}/${platform}] 检测(${handle.kind}): ${r.ok ? '✅ 有效' : '❌ 无效'}${r.ok ? '' : '（' + (r.why || '') + '）'}`);
    return r;
  } catch (e) {
    store.setPlatformState(ent, platform, { status: 'failed', err: e.message.slice(0, 100) });
    return { ok: false, err: e.message };
  } finally {
    delete inflight[inflightKey(ent, platform)];
    if (handle) await handle.close().catch(() => {});
  }
}

// 并发检测全部平台（页面「检查全部」按钮 → POST /api/check-all；0912 起后台定时巡检已移除，检测全部手动触发）
// 0903 改：9 平台全并发 → 每批 3 个。全并发会同时拉起 9 个 headless 实例（数 GB 内存尖峰），
// 在 15.7GB 内存机器上挤压在跑批次的浏览器，是 Edge 实例异常/崩溃的诱因之一
const CHECK_CONCURRENCY = 3;
// 0918：「检查全部」实时进度账本（ent → 快照），前端等 POST /api/check-all 期间轮询
// GET /api/check-all/progress 刷「已检 N/M · 剩约 X」。为什么要有：15 平台按每批 3 个
// 串行跑，0918 实测全程约 82 秒（16:23:07→16:24:42，每批 13~20 秒），页面写死的
// 「约10~20秒」严重失真——预估必须随平台数走，跑起来后按实测批耗时刷新剩余时间。
const checkAllProgress = {};
async function checkAllPlatforms(ent) {
  // 0911 曾有 skipAutoCheck 标记把风控敏感平台（一点号）摘出批量检测；0912 用户定「一点号不用摘出」
  // （自动巡检已删、检查全部本就是手动触发），机制已删——批量检测一律覆盖全部平台。
  // 1028：两个标签页/两个会话同时点「批量检测」会各拉 3 个 Chrome、互相抢同一份 profile；
  // 这里用与进度快照同一把进程内锁，第二个请求直接告知已在跑（不排队）。
  const running = checkAllProgress[ent];
  if (running && running.running) {
    return { ok: false, error: '该企业正在批量检测中，请等本轮结束', running: true, total: running.total, done: running.done };
  }
  const pnames = Object.keys(platforms);
  const prog = { total: pnames.length, done: 0, startedAt: Date.now(), finishedAt: null,
                 batchTimes: [], lastBatchEnd: null, running: true };
  checkAllProgress[ent] = prog;
  const checkOne = async (platform) => {
    // 正在授权的平台跳过，避免和 runAuth 抢同一 Chrome
    if (inflight[inflightKey(ent, platform)] && inflight[inflightKey(ent, platform)].status === 'authorizing') {
      return { platform, skipped: true, msg: '授权进行中，跳过' };
    }
    const r = await checkPlatform(ent, platform);
    return { platform, ok: r.ok, url: r.url, skipped: r.skipped || false };
  };
  const results = [];
  for (let i = 0; i < pnames.length; i += CHECK_CONCURRENCY) {
    const t0 = Date.now();
    const part = await Promise.allSettled(pnames.slice(i, i + CHECK_CONCURRENCY).map(checkOne));
    results.push(...part);
    prog.batchTimes.push(Date.now() - t0);
    prog.lastBatchEnd = Date.now();
    prog.done = Math.min(i + CHECK_CONCURRENCY, pnames.length);
  }
  prog.running = false;
  prog.finishedAt = Date.now();
  const out = {};
  pnames.forEach((platform, i) => {
    const res = results[i];
    out[platform] = res.status === 'fulfilled'
      ? res.value
      : { platform, ok: false, err: (res.reason && res.reason.message) || String(res.reason) };
  });
  const okCount = Object.values(out).filter(v => v && v.ok === true).length;
  return { ok: true, total: pnames.length, okCount, results: out };
}

// 0918：进度快照推导——剩余时间 = 剩余批数 × 最近两批的均时 ×（扣掉当前批已流逝的时间），下限 0。
// 均值只取最近两批：0918 实测前两批冷启动 32~33 秒、后面转热 13~18 秒，全量均值会长期高估；
// 没有任何批完成时按 20 秒兜底。首批期间「当前批已流逝」用开始至今的时间（否则 done=0 时预估冻结不动）。
function checkAllProgressView(pr) {
  if (!pr) return { running: false };
  const tail = pr.batchTimes.slice(-2);
  const avgBatch = tail.length ? tail.reduce((a, b) => a + b, 0) / tail.length : 20000;
  const view = {
    running: pr.running, total: pr.total, done: pr.done,
    startedAt: pr.startedAt, finishedAt: pr.finishedAt,
    elapsedMs: (pr.running ? Date.now() : pr.finishedAt) - pr.startedAt,
    lastTotalMs: pr.running ? null : pr.finishedAt - pr.startedAt
  };
  if (pr.running) {
    const batchesLeft = Math.ceil((pr.total - pr.done) / CHECK_CONCURRENCY);
    const curBatchElapsed = pr.lastBatchEnd ? Date.now() - pr.lastBatchEnd : Date.now() - pr.startedAt;
    view.estRemainMs = Math.max(0, Math.round(batchesLeft * avgBatch - curBatchElapsed));
  }
  return view;
}

async function deleteEnterprise(name, clean) {
  if (!store.loadEnterprises().list.includes(name)) throw new Error('企业不存在: ' + name);
  if (deletingEnterprises.has(name)) throw new Error('该企业正在删除，请稍候');
  const locks = [];
  deletingEnterprises.add(name);
  try {
    if (Object.values(inflight).some(x => x.enterprise === name) || checkAllProgress[name]?.running) {
      throw new Error('该企业正在授权或检测，请先取消或等它结束');
    }
    for (const platform of Object.keys(platforms)) {
      if (driver.isPublishing(store.profileDir(name, platform))) throw new Error('该企业有发布或人工查看心跳，请等任务结束');
      const lock = await publock.acquire(name, platform, { source: 'delete-enterprise' }, { waitMs: 0, log });
      if (!lock) throw new Error('该企业有发布锁占用，请等任务结束');
      locks.push(lock);
    }
    const tmp = path.join(OUT_DIR, 'delete-enterprise-' + require('crypto').randomUUID() + '.json');
    let rows;
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(ROOT, 'scripts', 'list-chrome-instances.ps1'), '-OutFile', tmp], { stdio: 'ignore', timeout: 20000 });
      rows = JSON.parse(fs.readFileSync(tmp, 'utf8').replace(/^\uFEFF/, ''));
      if (!Array.isArray(rows)) throw new Error('浏览器进程清单格式错误');
    } finally { fs.rmSync(tmp, { force: true }); }
    const profileRoot = path.join(store.PROFILES_ROOT, name);
    for (const row of rows) {
      if (!row.udd) continue;
      const rel = path.relative(profileRoot, path.resolve(row.udd));
      if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      const port = Number(row.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('浏览器端口无法确认，企业仍保留');
      await killChromeOnPort(port, row.udd);
      if (probe(port)) throw new Error('浏览器尚未退出，企业仍保留，请稍后重试（端口 ' + port + '）');
    }
    const result = store.removeEnterprise(name, clean);
    ports.reload();
    for (const [port, owner] of Object.entries(portOwner)) if (owner.enterprise === name) delete portOwner[port];
    delete checkAllProgress[name];
    return result;
  } finally {
    for (const lock of locks.reverse()) lock.release();
    deletingEnterprises.delete(name);
  }
}

// ---------- HTTP 服务 ----------
function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

// 1117（/api/window 用）：跑 Node 子脚本并等退出码，与 runPython 同构。open-platform.js 落窗后自行退出；
// 实例已在跑时几秒内置前返回，新实例冷启动按视频号先例 20-60s ⇒ 上限给 180s。
function runNode(args, timeoutMs = 180000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd: WS_ROOT, windowsHide: true });
    } catch (e) {
      return resolve({ status: -1, stdout: '', stderr: e.message });
    }
    const out = [], err = [];
    let settled = false;
    const done = (status, extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') + (extra || '') });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      done(-1, '（执行超时 ' + Math.round(timeoutMs / 1000) + 's）');
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => done(-1, e.message));
    child.on('close', (code) => done(code === null ? -1 : code));
  });
}

// ---------- 1119：平台后台状态（页面「查状态」按钮的后端）----------
// 缓存文件＝auth-manager/auth-state/platform-status-cache.json，键 `企业|平台` → probe 结果（含 fetchedAt/error）。
// 为什么缓存落盘而不是只放内存：9876 会被计划任务重启，用户重开页面不该把 15 个平台全部重查一遍
//   （每次查询要连/拉实例、导航后台列表，一个平台 10-40 秒）。缓存只做「上次查到什么」，不是实时口径。
const STATUS_CACHE_FILE = path.join(__dirname, 'auth-state', 'platform-status-cache.json');
const statusInflight = new Map();                    // `企业|平台` → Promise（同查询后来者共享，别重复开浏览器）
const STATUS_KEY = (e, p) => e + '|' + p;
const STATUS_PLATFORMS = Object.keys(platforms);     // 15 个平台（唯一来源 auth-manager/platforms.js）

function readStatusCache() {
  try {
    const j = JSON.parse(fs.readFileSync(STATUS_CACHE_FILE, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch (e) { return {}; }                          // 首次运行/坏文件都按空缓存，别让查询入口起不来
}

function writeStatusCache(all) {
  try { writeJsonAtomic(STATUS_CACHE_FILE, all); }
  catch (e) { log('[platform-status] 缓存写盘失败: ' + String(e.message).slice(0, 120)); }
}

function supportedStatusPlatforms() {
  try { return Object.keys(require('../lib/platform-status').ADAPTERS); } catch (e) { return []; }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // 0917：加上限——「人工补发」允许上传文件（base64 传 .docx），没有上限时一个超大 body
    // 会把整个 9876 进程拖死（本服务还兼着授权卡片，不能因为一次上传就不可用）。
    // 1028：三处修正（都是实测出来的静默失败）：
    //   ① 逐块 `d += c` 会在 TCP 块边界把 UTF-8 中文字符劈开（跳过 391 字节 → 480 KB 中文实测 12 个 U+FFFD）；
    //      改为收 Buffer、最后一次性解码。
    //   ② 超限时早先直接 `req.destroy()`，浏览器只看到 ECONNRESET，服务端那句「请求体过大」永远到不了页面；
    //      改为继续把流读空（不落内存）再回 413，保证文案能显示。
    //   ③ 非法 JSON 不再静默当成 `{}`（会变成「没读到正文」这种误导错误），回 400 说清楚。
    const LIMIT = 24 * 1024 * 1024;
    const chunks = [];
    let n = 0;
    let tooBig = false;
    let settled = false;
    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      const err = new Error(message);
      err.status = status;
      reject(err);
    };
    req.on('data', (c) => {
      if (tooBig) return;                 // 已经判超限：只把流读空，不再累积
      n += c.length;
      if (n > LIMIT) { tooBig = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return fail(413, '请求体过大（上限 24 MB）——请压缩配图，或改传 .md/.txt');
      if (settled) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { settled = true; return resolve({}); }
      try {
        const parsed = JSON.parse(text);
        settled = true;
        resolve(parsed);
      } catch (e) {
        // ⚠ 不能先 settled=true 再 parse：parse 失败后 fail() 会因为 settled 已置位直接返回，
        // Promise 永远不 settle，浏览器那侧就是挂住/超时（1028 实测 malformed JSON 复现）。
        fail(400, '请求体不是合法 JSON：' + e.message.slice(0, 80));
      }
    });
    req.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
  });
}

/** 异步跑 Python（docx 抽取 / 配图压缩）：spawnSync 会卡住整个 9876 事件循环，连 5s 状态轮询一起停。 */
function runPython(args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    let child;
    try {
      const exe = args[0], rest = args.slice(1);
      child = spawn(exe, rest, { stdio: ['ignore', 'pipe', 'pipe'], env: PY_UTF8_ENV, windowsHide: true });
    } catch (e) {
      return resolve({ status: -1, stdout: '', stderr: e.message });
    }
    const out = [], err = [];
    let settled = false;
    const done = (status, extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8') + (extra || '')
      });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      done(-1, '（执行超时 ' + Math.round(timeoutMs / 1000) + 's）');
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => done(-1, e.message));
    child.on('close', (code) => done(code === null ? -1 : code));
  });
}

/** 极简 HTML 去标签：人工补发里 .html 的 content 兜底（排版仍以 item.html 为准） */
function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 人工补发 .html 的 item.html 只保留排版：脚本/样式/内嵌对象与 on* 事件一律剥掉。
 *  1029 A6：旧实现是几条正则黑名单，`<img src=x/onerror=...>`、`<svg/onload=...>`、
 *  `java&#115;cript:` 都能原样留下。改为「先解数字实体 → 去危险元素 → 属性白名单」。
 *  ⚠ 不引第三方库（9876 零依赖），所以白名单必须保守：只留排版/链接需要的属性。 */
function sanitizeHtml(html) {
  let s = String(html || '');
  // 1) 解数字实体：否则 `java&#115;cript:` 绕过后面的协议检查
  s = s.replace(/&#(x[0-9a-f]+|\d+);/gi, (m, n) => {
    const cp = n[0].toLowerCase() === 'x' ? parseInt(n.slice(1), 16) : parseInt(n, 10);
    try { return String.fromCodePoint(cp); } catch (_) { return ''; }
  });
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  // 2) 危险元素（成对与自闭合都去；循环到稳定，防嵌套）
  const BLOCK = 'script|style|noscript|iframe|object|embed|link|meta|form|input|button|textarea|select|option|base';
  const paired = new RegExp(`<(${BLOCK})\\b[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
  const single = new RegExp(`<(${BLOCK})\\b[^>]*\\/?>`, 'gi');
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(paired, '').replace(single, '');
    if (s === before) break;
  }
  s = s.replace(/(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/gi, '');
  // 3) 属性白名单
  const SAFE_ATTR = new Set(['href', 'src', 'alt', 'title', 'width', 'height', 'colspan', 'rowspan', 'class', 'id', 'style']);
  const esc = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  s = s.replace(/<([a-z][a-z0-9-]*)((?:[\s/]+[^<>]*?)?)\s*\/?>/gi, (m, tag, attrs) => {
    const kept = [];
    const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let a;
    while ((a = re.exec(attrs || ''))) {
      const name = a[1].toLowerCase();
      const val = a[2] !== undefined ? a[2] : (a[3] !== undefined ? a[3] : a[4]);
      if (!SAFE_ATTR.has(name)) continue;
      if (name === 'href' || name === 'src') {
        const v = String(val).trim();
        if (!/^(?:https?:|mailto:|data:image\/(?:png|jpe?g|gif|webp);base64,)/i.test(v)) continue;
      }
      if (name === 'style' && /url\s*\(|expression\s*\(|javascript:|@import/i.test(String(val))) continue;
      kept.push(`${name}="${esc(val)}"`);
    }
    return `<${tag}${kept.length ? ' ' + kept.join(' ') : ''}>`;
  });
  return s;
}

/** HTML 文档的标题优先取 h1，其次 <title>；都没有再走 Markdown/首行兜底 */
function guessHtmlTitle(html) {
  const src = String(html || '');
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(src);
  const ti = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  const raw = h1 ? h1[1] : (ti ? ti[1] : '');
  return raw ? htmlToText(raw).slice(0, 60) : '';
}

/** 从正文里挑一个标题：优先第一个 Markdown 一级标题，其次第一行非空文本（截 60 字） */
function guessTitle(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const l of lines) {
    const m = l.match(/^#{1,3}\s+(.+)$/);
    if (m) return m[1].trim().slice(0, 60);
  }
  return lines.length ? lines[0].replace(/^#+\s*/, '').slice(0, 60) : '';
}

const server = http.createServer(async (req, res) => {
  // 1029 P0：同源闸。9876 只绑 127.0.0.1，但 DNS rebinding 能让任意域名解析到本机并保留
  // `Host: evil.example.com`；跨源 `text/plain` POST 又是「简单请求」、不进预检，body 仍被当 JSON。
  // 不加这道闸，任意网页可跨源触发 revoke（删登录态）/ manual-submit（真发稿）/ export（打包）。
  // 单测会直接调 handler 并传一个没有 headers 的假 req：那不是 HTTP 请求，按内部调用放行。
  const headers = req.headers;
  const host = String((headers && headers.host) || '').toLowerCase();
  if (headers && !ALLOWED_HOSTS.has(host)) return json(res, 421, { error: 'Host 不被允许（只接受本机地址）: ' + host.slice(0, 80) });
  const origin = String((headers && headers.origin) || '').trim().toLowerCase();
  if (headers && origin && !SELF_ORIGINS.has(origin)) return json(res, 403, { error: '跨源请求被拒绝: ' + origin.slice(0, 80) });
  if (headers && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const ct = String(headers['content-type'] || '').toLowerCase();
    const hasBody = Number(headers['content-length'] || 0) > 0 || !!headers['transfer-encoding'];
    if (hasBody && !ct.startsWith('application/json')) {
      return json(res, 415, { error: '写接口只接受 application/json（拒绝跨源简单请求）' });
    }
  }
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = u.pathname;
  try {
    const ent = u.searchParams.get('enterprise') || store.loadEnterprises().active;
    // 静态首页
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
      res.end(fs.readFileSync(path.join(__dirname, 'public', 'index-unified.html')));
      return;
    }

    // 静态平台图标(/icons/*.ico|.png|.svg)
    if (req.method === 'GET' && p.startsWith('/icons/')) {
      const fname = path.basename(p);   // 防路径穿越
      const fpath = path.join(__dirname, 'public', 'icons', fname);
      if (fs.existsSync(fpath)) {
        const ext = path.extname(fname).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : ext === '.svg' ? 'image/svg+xml' : 'image/x-icon';
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400' });
        res.end(fs.readFileSync(fpath));
      } else {
        res.writeHead(404); res.end('icon not found');
      }
      return;
    }

    // 企业 API
    if (p === '/api/enterprises' && req.method === 'GET') return json(res, 200, store.loadEnterprises());
    if (p === '/api/enterprises' && req.method === 'POST') {
      const b = await readBody(req);
      try { return json(res, 200, store.addEnterprise(String(b.name || '').trim())); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/enterprises/active' && req.method === 'PUT') {
      const b = await readBody(req);
      try { return json(res, 200, store.setActive(String(b.name || '').trim())); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p.startsWith('/api/enterprises/') && req.method === 'DELETE') {
      const name = decodeURIComponent(p.slice('/api/enterprises/'.length));
      const clean = u.searchParams.get('clean') === '1';
      try { return json(res, 200, await deleteEnterprise(name, clean)); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }

    if (deletingEnterprises.has(ent) && (p === '/api/status' || req.method !== 'GET')) {
      return json(res, 409, { error: '该企业正在删除，请稍候' });
    }
    if (/^\/api\/(auth\/|check(?:\/|-all$)|publish\/)/.test(p) && req.method === 'POST'
        && !store.loadEnterprises().list.includes(ent)) return json(res, 400, { error: '请先选择已登记的企业' });

    // 状态汇总
    if (p === '/api/status' && req.method === 'GET') {
      if (!ent) return json(res, 200, { enterprise: null, cards: {} });
      if (!store.loadEnterprises().list.includes(ent)) return json(res, 404, { error: '企业不存在: ' + ent });
      // 0914：「预计到期」不再用 lastCheck + expectedDays 凑（那个日期每点一次检测就往后滑），
      // 改成读登录态 Cookie 的真实到期时间——探测结果落 auth-state，这里只读缓存值，
      // 同时后台刷一次（60s 缓存；UI 每 5s 轮询，第一屏可能还是上一轮的值，下一屏就位）。
      sessionExpiry.refresh(ent);
      const st = store.loadState(ent);
      // 1028：客户机承接的平台在公司机上不该报「登录态失效」——本机根本没有那份会话，
      // 点重新授权还会被跨机互斥挡回（403）。承接表启动时已读好（见 CLIENT_SCOPE_MAP）。
      const clientMap = CLIENT_SCOPE_MAP[ent] || {};
      const cards = {};
      for (const [k, pf] of Object.entries(platforms)) {
        const raw = st[k] || { status: 'unauthorized' };
        const ageDays = raw.lastCheck ? (Date.now() - raw.lastCheck) / 86400000 : null;
        // 1028：「已取消/用户取消」不是授权状态，只是中止了一次授权动作。旧数据里它会把
        // 「本来还登录着」的卡永久钉成灰卡（百家号实测）。这里按 profile 里真实读到的凭证恢复：
        // 有凭证＝已授权，没凭证＝未授权；下一次检测会用活体结论覆盖它。
        // ⚠ 必须先归一 status 再算 expiry：view() 的「检测回满 7 天」只在 status=authorized 时生效，
        //   拿 cancelled 去算会绕过回满窗、显示几个月前的旧日期（百家号 1028 实测）。
        let status = raw.status, err = raw.err || null;
        let s = raw;
        if (status === 'cancelled') {
          const hasCred = raw.noCredential !== true
            && (raw.sessionKind === 'cookie' || raw.sessionKind === 'session');
          status = hasCred ? 'authorized' : 'unauthorized';
          err = null;
          s = { ...raw, status };
        }
        // 1028：状态只读一次、expiry 复用这份快照（原来 view() 内部又 loadState 一遍，15 张卡＝15 次读盘）
        // 1102 J1：把企业级的 _sessionProbe 一并传进去，卡片才能说「读数 N 分钟未更新」
        const exp = sessionExpiry.view(ent, k, s, st._sessionProbe);
        // 1028：零凭证卡统一新文案；旧 state 里存的「页面像已登录…」不再下发给页面/CLI。
        if (exp.kind === 'no-credential' && status !== 'authorized') err = '未读到登录凭证 Cookie（尚未登录）';
        cards[k] = {
          label: pf.label, port: ports.portFor(ent, k), status, lastCheck: raw.lastCheck || null,
          ageDays, expectedDays: pf.expectedDays ?? null, expiry: exp,
          // inflight 的键只是平台名（runAuth 一次只跑一个平台）；别的企业正在授权时不能把
          // 它的倒计时挂到这家企业的卡上，否则切企业就会看到「未授权 + 剩余 120s」这种自相矛盾态。
          err,
          client: clientMap[k] || null,
          inflight: (inflight[inflightKey(ent, k)] && inflight[inflightKey(ent, k)].enterprise === ent) ? inflight[inflightKey(ent, k)] : null
        };
      }
      return json(res, 200, { enterprise: ent, cards });
    }

    // 启动授权（异步）
    // ⚠ 下面 `await new Promise(...runAuth(ent, platform, err => err ? reject(err) : resolve()))` 里
    //   第三个形参是 runAuth 的 **started() 回调**（窗口归位后被无条件调用一次，无参）——
    //   无参 ⇒ err=undefined ⇒ **resolve()**。所以本端点的 200 意思是「窗口起来了、授权已开始」，
    //   **不是**「授权已完成」；真结果要轮询 GET /api/status 看 status 是否离开 authorizing。
    //   前端一直是「点了就轮询」所以没问题；但脚本若按「返回即结束」用，会对一个 600s 长跑的流程
    //   立刻读出 authorizing 并判失败（1130 自愈脚本就这么误判过，一次开了 10 个窗）。
    //   本处保持既有行为不动（UI 依赖立即返回），只把语义写清楚。
    const m = p.match(/^\/api\/auth\/([a-z]+)$/);
    if (m && req.method === 'POST') {
      const platform = m[1];
      if (!platforms[platform]) return json(res, 400, { error: '未知平台' });
      if (inflight[inflightKey(ent, platform)]) return json(res, 409, { error: '该平台授权进行中' });
      // 1012 跨机互斥：重新授权＝用这个号登录，会把承接客户机的在线会话挤掉（示例企业D头条 1012 就是这么掉的）。
      // 判定与文案与发布入口同源（lib/client-scope.js 的 refuseForCompany），这里只把「退出」换成 403 响应。
      {
        const clash = clientScope.refuseForCompany([{ ent, platforms: [platform] }], { log, exit: () => {} });
        if (clash) return json(res, 403, {
          error: `${ent} × ${platform} 已交给客户机 ${clash[0].machine} 承接，公司机不得再授权（会挤掉客户机在线会话）。`
            + `正式换承接方＝改 auth-manager/client-scope.json 后重启 9876；临时代授权＝以 WB_ALLOW_COMPANY_SCOPE=1 重启 9876，用完改回。`
        });
      }
      // 1028：拍一张「点授权前」的快照。用户中途取消（关窗口/点取消）时原样还原，
      // 不能把「已授权」写成终态「用户取消」——登录态并没有因为这个动作消失。
      try {
        const viaService = await startViaAuthService(ent, platform);
        if (viaService) {
          return json(res, 200, { ...viaService, ok: true, started: true, platform, enterprise: ent });
        }
      } catch (error) {
        return json(res, error.statusCode || 502, serviceErrorResponse(error, 'AUTH_SERVICE_START_FAILED'));
      }
      authCancel.snapshot(ent, platform);
      await new Promise((resolve, reject) => {
        runAuth(ent, platform, err => err ? reject(err) : resolve()).catch(reject);
      });
      return json(res, 200, { ok: true, started: true, platform, enterprise: ent });
    }

    // 取消授权（按平台）
    const mc = p.match(/^\/api\/auth\/([a-z]+)\/cancel$/);
    if (mc && req.method === 'POST') {
      const platform = mc[1];
      try {
        const viaService = await cancelViaAuthService(ent, platform);
        if (viaService) return json(res, 200, viaService);
      } catch (error) {
        return json(res, error.statusCode || 502, serviceErrorResponse(error, 'AUTH_SERVICE_CANCEL_FAILED'));
      }
      const wasInflight = !!inflight[inflightKey(ent, platform)];
      // 三种取消路径都覆盖：
      //   A) runAuth 还在跑（inflight 存在）→ 走 line 302-307 的逻辑
      //   B) runAuth 异常退出（finally 已删 inflight）但 state 仍残留 'authorizing' → 重置 state
      //   C) 平台压根没在授权（state.status !== 'authorizing'）→ 返回 cancelled:false
      const stateStatus = store.loadState(ent)[platform]?.status;
      const stillAuthoring = stateStatus === 'authorizing' || stateStatus === 'checking';
      // 1029 A4：授权刚成功后的 2.5 秒窗口内点「取消」，旧逻辑会把 authorized 还原成点授权前的
      // 快照（成功被写成 failed/unauthorized）。已完成就忽略取消，由 runAuth 自己收尾。
      const curAuth = store.loadState(ent)[platform];
      if (curAuth && curAuth.status === 'authorized' && curAuth.lastCheck && Date.now() - curAuth.lastCheck < 10000) {
        return json(res, 200, { ok: true, cancelled: false, msg: '授权已完成，取消请求已忽略' });
      }
      if (wasInflight || stillAuthoring) {
        if (wasInflight) {
          inflight[inflightKey(ent, platform)].cancel = true;
        }
        cancelled.add(inflightKey(ent, platform));                 // runAuth 重试时也能感知
        delete inflight[inflightKey(ent, platform)];               // 立即清空，前端能立即看到
        // 1028：中止授权 ≠ 平台掉登录。还原成点授权之前的状态，
        // 否则已授权的卡会永久变成「用户已取消」，而登录态其实还在。
        const back = authCancel.restore(ent, platform);
        // 同步关闭已拉起的 Chrome（如果还在）
        // ⚠ 0903 修正：connectOverCDP 的 browser.close() 在 playwright 1.62 下只断开连接不杀 Chrome，
        // 原写法授权窗口根本关不掉；改走 killChromeOnPort（CDP Browser.close + taskkill 兜底）
        try {
          const sport = ports.portFor(ent, platform);
          const pdir = store.profileDir(ent, platform);
          // 1029 A7：只关「本企业 × 本平台」那个 profile 的实例；旧实现按端口盲杀，
          // 端口被别的企业/正在发布的实例占用时会被一起关掉。
          if (driver.portOwnerMatches(sport, pdir)) await killChromeOnPort(sport);
          else log(`[cancel] 端口 ${sport} 上不是 ${ent}/${platform} 的实例，未动它`);
        } catch (_) {}   // 端口没启 Chrome 时 swallow
        return json(res, 200, { ok: true, cancelled: true, platform, restoredStatus: back.status });
      }
      return json(res, 200, { ok: true, cancelled: false, msg: '该平台未在授权' });
    }

    // 收回授权（按平台，0914 新增）：清授权态 + 删本机登录态目录 + 关掉属于本企业的实例。
    // 与 /cancel 的区别：/cancel 只终止「进行中的授权」；/revoke 收回「已生效的授权」，**不可逆**
    // （profile 一删，登录态就没了，必须重新扫码/登录）。典型场景=收回测试号、切换账号。
    // 前端入口：卡片「取消授权」按钮（带二次确认）。CLI 等价物：scripts/revoke-platform.js。
    const mr = p.match(/^\/api\/auth\/([a-z]+)\/revoke$/);
    if (mr && req.method === 'POST') {
      const platform = mr[1];
      const pf = platforms[platform];
      if (!pf) return json(res, 400, { error: '未知平台' });
      try {
        const viaService = await revokeViaAuthService(ent, platform);
        if (viaService) return json(res, 200, viaService);
      } catch (error) {
        return json(res, error.statusCode || 502, serviceErrorResponse(error, 'AUTH_SERVICE_REVOKE_FAILED'));
      }
      // 护栏：正在授权/检测中、有发布锁/心跳 → 一律拒绝（删 profile 会打断它们）
      // ⚠ 0917：原先这里还有一条「有 publishJobs 在跑」的判据——那只看得到 **9876 自己**发起的任务，
      //   CLI 正在发布时它一律放行（等于漏判）。删掉执行器后改为只认文件层证据（下面的心跳 + 发布锁），
      //   而这恰好覆盖 CLI（CLI 发布同样 markPublishing + 拿同一把锁）。
      if (inflight[inflightKey(ent, platform)]) return json(res, 409, { error: '该平台正在授权/检测中，请先「取消」或等它结束' });
      const pdir = store.profileDir(ent, platform);
      if (driver.isPublishing(pdir)) return json(res, 409, { error: '检测到该平台发布心跳（.publishing），疑似正在发布，请稍后再试' });
      const lock = publock.list().find(l => l.platform === platform && l.ent === ent);
      if (lock) return json(res, 409, { error: '该平台发布锁被占用（来源 ' + lock.source + '），请等发布结束' });

      // 1) 关掉属于**本企业该 profile** 的实例（别的企业的实例不动——它用的是别人的 profile）
      let killed = false;
      try {
        const sport = ports.portFor(ent, platform);
      if (driver.portOwnerMatches(sport, pdir)) { await killChromeOnPort(sport); killed = true; }
      } catch (e) { log('[revoke] 关闭实例失败: ' + e.message.slice(0, 60)); }

      // 2) 授权态写回未授权（前端卡片随即变「未授权」）
      // 1028：revoke 删的是整份 profile，登记簿里所有「曾读到过凭证」的结论必须同批作废。
      // 只清 status/lastCheck 不够：noCredential 与 session* 由 session-expiry 另行维护，
      // 留着会让前端继续按 no-credential 渲染红色「登录态失效」——用户点了 × 还是红的正是这条。
      store.setPlatformState(ent, platform, {
        status: 'unauthorized', err: null, url: null, lastCheck: null,
        noCredential: false, sessionKind: null, sessionExpiresAt: null, sessionCookie: null,
        sessionTtlDays: null, sessionProbedAt: null, sessionSource: null,
        authAt: null, authAtApprox: false
      });

      // 3) 删登录态目录。Chrome 刚被杀时文件句柄未必立刻释放 → 重试几轮
      let deleted = !fs.existsSync(pdir), lastErr = null;
      for (let i = 0; i < 5 && !deleted; i++) {
        try { fs.rmSync(pdir, { recursive: true, force: true }); } catch (e) { lastErr = e.message.slice(0, 120); }
        deleted = !fs.existsSync(pdir);
        if (!deleted) await sleep(1000);
      }
      log(`[${ent}/${platform}] 收回授权: 实例${killed ? '已关闭' : '未在跑'}，登录态目录${deleted ? '已删除' : '删除失败(' + lastErr + ')'}`);
      return json(res, 200, {
        ok: true, platform, enterprise: ent, killed, profileDeleted: deleted,
        err: deleted ? null : (lastErr || '删除失败：可能有进程占用该目录')
      });
    }

    // 版本号（0907 增量更新包机制:VERSION.json 由更新包携带）
    // 0918：支持 ?brief=1 —— 页面徽标改为每 5 分钟重取一次（升号后不必再 F5），那里只要
    //       version/date 两个字段；默认仍返回整个文件（含 changes 变更日志，现已 80+ KB，
    //       别为了显示一行版本号把它整个传回浏览器）。
    if (p === '/api/version' && req.method === 'GET') {
      let v = { version: 'unknown' };
      try { v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'VERSION.json'), 'utf8')); } catch (e) {}
      if (u.searchParams.get('brief') === '1') return json(res, 200, { version: v.version, date: v.date });
      return json(res, 200, v);
    }

    // 刷新全部平台授权（并发检测所有平台登录态）
    // 1117「窗口」端点：桌面用户不经会话即可弹出某企业×平台的专属浏览器（只查看，不授权、不检测、不发文）。
    // 窗口逻辑不在这里重写——spawn scripts/open-platform.js：实例复用/拉起/置前/屏外归位/心跳保活都在它里修好
    // （0915 屏外窗、0925 置前两轮坑），这里再写一份＝第二处必漂。cwd=WS_ROOT 与 CLI 用法一致。
    if (p === '/api/window' && req.method === 'POST') {
      const b = await readBody(req);
      const entName = String(b.enterprise || '').trim();
      const plat = String(b.platform || '').trim();
      if (!(store.loadEnterprises().list || []).includes(entName)) return json(res, 400, { error: '未知企业：' + entName });
      if (!platforms[plat]) return json(res, 400, { error: '未知平台：' + plat });
      // 1117 护栏（承接范围正本＝client-scope.json，与发布入口同一份账）：
      //   公司机：已交给客户机的企业×平台不开窗——同账号两台机登录会互踢（1012 头条实测），本机弹＝空窗或抢登录态；
      //   客户机：本企业一旦进清单，清单外（＝已摘除，如示例企业D头条/微博）一律拒——「不创作不发布不核验」不该从弹窗漏出去。
      const cs = clientScope.load();
      let csRows = [];
      if (cs.role === 'company') csRows = cs.rows || [];
      else {
        try {
          const jraw = JSON.parse(fs.readFileSync(clientScope.FILE, 'utf8'));
          csRows = Object.entries(jraw).filter(([k]) => !k.startsWith('_'))
            .map(([, v]) => ({ machine: v.machine, enterprise: v.enterprise, platforms: v.platforms || [] }));
        } catch (_) { /* 读不到正本＝不拦（发布入口那边自有 fail-closed，这里只是查看） */ }
      }
      const csRow = csRows.find((r) => r.enterprise === entName);
      if (cs.role === 'company' && csRow && csRow.platforms.includes(plat)) {
        return json(res, 403, { error: entName + '×' + plat + ' 已交客户机 ' + csRow.machine + ' 承接，公司机不开该窗（同账号互踢，1012 实测）' });
      }
      if (cs.role !== 'company' && csRow && !csRow.platforms.includes(plat)) {
        return json(res, 403, { error: entName + '×' + plat + ' 不在承接范围清单（摘除平台不弹窗；正本＝auth-manager/client-scope.json）' });
      }
      // 1119：默认落「结果核查页」（scripts/backend-urls.js：内容管理/草稿箱/作品管理），不再落平台首页——
      //   用户点「窗口」要的是看发布结果与审核状态，落首页还得自己再点两层。要回首页传 body.home=true。
      const winArgs = [path.join(ROOT, 'scripts', 'open-platform.js'), entName, plat].concat(b.home ? ['--home'] : []);
      const r = await runNode(winArgs, 180000);
      const tailTxt = ((r.stderr || '') + ' ' + (r.stdout || '')).replace(/\s+/g, ' ').trim();
      if (r.status !== 0) return json(res, 500, { error: '弹窗失败（exit ' + r.status + '）：' + tailTxt.slice(-160) });
      return json(res, 200, { ok: true, note: tailTxt.slice(-160) });
    }

    if (p === '/api/check-all' && req.method === 'POST') {
      const r = await checkAllPlatforms(ent);
      log(`[${ent}] 批量刷新完成: ${r.okCount}/${r.total} 有效`);
      return json(res, 200, r);
    }

    // 0918：「检查全部」进度轮询（POST /api/check-all 要等全批跑完、15 平台实测 80 秒+，
    // 前端等它期间每 2 秒来这里取「已检 N/M · 剩约 X」）。无记录=还没跑过。
    if (p === '/api/check-all/progress' && req.method === 'GET') {
      return json(res, 200, checkAllProgressView(checkAllProgress[ent] || null));
    }

    // 快速检测
    const c = p.match(/^\/api\/check\/([a-z]+)$/);
    if (c && req.method === 'POST') {
      const platform = c[1];
      if (!platforms[platform]) return json(res, 400, { error: '未知平台' });
      const r = await checkPlatform(ent, platform);
      return json(res, 200, r);
    }

    // 导出整体迁移包（0907 起：页面「导出整体包」按钮 → 打 V3 零下载包 → 浏览器直接下载 zip）
    // 复用 scripts/make_full_package.py（runtime 便携 python 跑，纯标准库；无 runtime 的 V2 老机兜底系统 python）
    // 输出到工作空间根 导出整体包/（0908 起 CLI「打整体包」与按钮统一目录）；默认不带 profiles 登录态（跨机 DPAPI 必解不开）
    if (p === '/api/export' && req.method === 'POST') {
      if (exportState.running) return json(res, 200, { ok: true, started: false, running: true, msg: '导出进行中，请稍候' });
      exportState.running = true;
      const exportStartedAt = Date.now();
      exportState.last = { done: false, phase: '打包中', startedAt: exportStartedAt };
      try {
        const { spawn } = require('child_process');
        const wsRoot = WS_ROOT;                                              // 0920：不再从 OUT_DIR 反推（OUT_DIR 已按 __dirname 计算）
        const pkgDir = path.join(wsRoot, '导出整体包');                         // 0908 起：CLI 与按钮统一输出目录
        const pyExe = path.join(wsRoot, 'runtime', 'python', 'python.exe');
        const py = fs.existsSync(pyExe) ? pyExe : 'python';
        const scriptPath = path.join(__dirname, '..', 'scripts', 'make_full_package.py');
        const child = spawn(py, ['-u', scriptPath, '--out', pkgDir], { stdio: ['ignore', 'pipe', 'pipe'], env: PY_UTF8_ENV });
        let out = '';
        let settled = false;
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { out += d; });
        // 1029 P1/A1：spawn 失败是异步 'error' 事件，不挂监听就是未捕获异常，9876 直接退出。
        child.on('error', (e) => {
          if (settled) return;
          settled = true;
          exportState.running = false;
          exportState.last = { done: true, ok: false, error: '无法启动打包进程：' + String(e.message || e).slice(0, 200) };
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          exportState.running = false;
          // 输出目录取本次新产出的整体包 zip；1029/A9：exit 0 但没产出新包时，
          // 不能把目录里 mtime 最新的**旧包**当成本次结果报成功。
          let zipPath = '';
          try {
            const zips = fs.readdirSync(pkgDir)
              .filter(f => /^(?:WorkbuddyWorkSpace|PublishCenter)-V\d+\.zip$/.test(f))
              .map(f => ({ f, m: fs.statSync(path.join(pkgDir, f)).mtimeMs }))
              .filter(z => z.m >= exportStartedAt - 2000)
              .sort((a, b) => b.m - a.m);
            if (zips.length) zipPath = path.join(pkgDir, zips[0].f);
          } catch (_) {}
          if (code === 0 && zipPath && fs.existsSync(zipPath)) {
            const size = fs.statSync(zipPath).size;
            exportState.last = { done: true, ok: true, path: zipPath, file: path.basename(zipPath), sizeMb: (size / 1024 / 1024).toFixed(2), at: Date.now() };
          } else {
            exportState.last = { done: true, ok: false, error: '整体包导出失败（exit ' + code + (zipPath ? '' : '，未产出新 zip') + '）', log: out.slice(-800) };
          }
        });
        return json(res, 200, { ok: true, started: true, msg: '整体包打包已启动（约1-3分钟），完成后浏览器自动下载' });
      } catch (e) {
        exportState.running = false;
        return json(res, 500, { error: '导出失败：' + e.message });
      }
    }

    // 整体包下载：只允许取最近一次成功导出的 zip（不收任意路径，防目录穿越）
    if (p === '/api/export/download' && req.method === 'GET') {
      const f = exportState.last && exportState.last.ok && exportState.last.path;
      if (!f || !fs.existsSync(f)) return json(res, 404, { error: '暂无可下载的整体包，请先点「导出整体包」' });
      const size = fs.statSync(f).size;
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': size,
        'Content-Disposition': 'attachment; filename="' + path.basename(f) + '"'
      });
      const stream = fs.createReadStream(f);
      stream.on('error', () => { try { res.end(); } catch (_) {} });
      res.on('close', () => { try { stream.destroy(); } catch (_) {} });
      stream.pipe(res);
      return;
    }

    // 导出状态轮询（前端按钮轮询，避免阻塞）
    if (p === '/api/export/status' && req.method === 'GET') {
      return json(res, 200, { running: exportState.running, last: exportState.last });
    }

    // ===== 0917：发布看板的两个**只读**接口（页面「发布进度」的数据源）=====
    // 0917 起 9876 已不再承载发文动作，历史那条通配路由 `^/api/publish/([a-z]+)$` 也随之删除；
    //   本段只剩两个只读看板接口。别再照旧注释去「排顺序」，那条路由不存在（1112 清理）。
    if (p === '/api/publish/feed' && req.method === 'GET') {
      const since = Number(u.searchParams.get('since') || 0) || 0;
      const limit = Math.min(Number(u.searchParams.get('limit') || 400) || 400, 2000);
      const entFilter = u.searchParams.get('ent') || null;
      const events = feed.read({ since, ent: entFilter, limit });
      const runs = feed.buildRuns(events);
      // 实时态：与事件流互补——即使某个调用方没上报（老脚本、手工脚本），页面仍能看出
      // 「谁正占着 (企业×平台)」（发布锁）与「哪个平台正在发」（.publishing 心跳）。
      // 0918 修：心跳**不再直接当「正在发布」**——它有两种用途（index.js 发布 / open-platform 窗口保活）
      // 且可能残留（进程被中断）。这里把心跳与事件流对起来判态（feed.classifyLive），
      // 页面按 state 渲染：publishing=正在发布 / residue=疑似残留 / watch=窗口保活。
      // 「有没有活动」的判定（isPublishing 的 15 分钟 TTL）不变——那是给巡检/快检避让用的，别动。
      const locks = publock.list().map((l) => ({
        ent: l.ent, platform: l.platform, source: l.source || null,
        pid: l.pid || null, title: l.title || null, ts: l.ts || null
      }));
      const publishing = [];
      try {
        for (const e of (store.loadEnterprises().list || [])) {
          for (const pf of Object.keys(platforms)) {
            const dir = store.profileDir(e, pf);
            if (!driver.isPublishing(dir)) continue;
            const hb = driver.readPublishing(dir) || {};
            const cls = feed.classifyLive(Object.assign({ ent: e, platform: pf }, hb), events);
            publishing.push({
              ent: e, platform: pf, since: hb.ts || hb.mtimeMs || null, src: hb.src || 'publish',
              ageMs: (typeof hb.ageMs === 'number') ? hb.ageMs : null, state: cls.state, note: cls.note
            });
          }
        }
      } catch (e) { log('[feed] 扫发布心跳失败: ' + e.message.slice(0, 80)); }
      // 0918：把「在途条目过期」也判出来——进程被强杀时 item-end 永远不来，卡片会永远显示
      // 「发布中」（用户 0918 看到的那张 25 分钟的幽灵卡片）。活跃中的平台（心跳 state=publishing）
      // 不算过期；只标记不改计数，文案写「可能已发出，请核对」。
      try {
        const activeNow = publishing.filter((p) => p.state === 'publishing').map((p) => p.ent + '/' + p.platform);
        feed.markStale(runs, { activePlatforms: activeNow });
      } catch (e) { log('[feed] 在途条目过期判定失败: ' + e.message.slice(0, 80)); }
      // 1030（D）：空闲回收「一直收不掉」的清单，以前只在 临时文件/idle-close.log 里，没人翻＝没人知道
      let idleStuck = { updatedAt: null, items: [] };
      try { idleStuck = readIdleStuck(); } catch (e) { log('[feed] 读 idle-stuck 失败: ' + String(e.message).slice(0, 60)); }
      return json(res, 200, { ok: true, now: Date.now(), live: { locks, publishing, idleStuck }, runs });
    }

    // 1106：看板 SSE 推送。游标＝事件流文件的字节偏移；浏览器断线重连会自动带 Last-Event-ID，
    // 服务端从那个偏移补发漏掉的行，再转实时。文件被裁剪变短时发 reset，页面回落整份快照。
    // 连接数有上限，满了直接 503——页面拿不到流就照旧 5 秒轮询，不会因此看不见进度。
    if (p === '/api/publish/feed/stream' && req.method === 'GET') {
      const fromQuery = u.searchParams.get('cursor');
      const fromHeader = Number(req.headers['last-event-id']);
      let cursor = NaN;
      if (fromQuery !== null && fromQuery !== '') cursor = Number(fromQuery);
      else if (Number.isFinite(fromHeader) && fromHeader >= 0) cursor = fromHeader;
      let opened = false;
      try { opened = feedStreamer.add(req, res, Number.isFinite(cursor) ? cursor : undefined); }
      catch (e) {
        log('[feed-stream] 接入失败: ' + String(e && e.message || e).slice(0, 120));
        opened = false;
      }
      if (!opened) return json(res, 503, { error: '实时通道已满（上限 8），页面改用轮询' });
      return;
    }

    // 发布汇总（读 progress.json——**唯一断点**，因此这里统计的是全部发布历史，
    // 包含 CLI 与已退役的 9876 入口；事件流只保留近期，长期口径看这里）
    if (p === '/api/publish/summary' && req.method === 'GET') {
      const days = Math.min(Number(u.searchParams.get('days') || 7) || 7, 90);
      const entFilter = u.searchParams.get('ent') || null;
      let prog = {};
      try { prog = state.load(PROGRESS_FILE) || {}; } catch (e) { log('[summary] 读 progress.json 失败: ' + e.message.slice(0, 80)); }
      const d0 = new Date(); d0.setHours(0, 0, 0, 0);
      const dayStart = d0.getTime();
      const sinceMs = Date.now() - days * 86400000;
      const bucketOf = (s) => (s === 'done' ? 'done'
        : (s === 'blocked' || s === 'needs-login') ? 'blocked'
        : (s === 'retry' || s === 'failed') ? 'failed' : 'other');
      const today = { done: 0, failed: 0, blocked: 0, other: 0 };
      const todayByPlatform = {};
      const windowByPlatform = {};
      let totalDone = 0;
      for (const [k, v] of Object.entries(prog)) {
        if (!v || typeof v !== 'object') continue;
        const parts = String(k).split(':');
        const platform = parts[parts.length - 1];
        const entName = v.enterprise || parts[0];
        if (entFilter && entName !== entFilter) continue;
        const b = bucketOf(v.status);
        if (v.status === 'done') totalDone++;
        const ts = Number(v.ts || 0);
        if (ts >= sinceMs) {
          const w = windowByPlatform[platform] || (windowByPlatform[platform] = { done: 0, failed: 0, blocked: 0, other: 0 });
          w[b]++;
        }
        if (ts >= dayStart) {
          today[b]++;
          const t = todayByPlatform[platform] || (todayByPlatform[platform] = { done: 0, failed: 0, blocked: 0, other: 0 });
          t[b]++;
        }
      }
      // 失败清单**不再只读 progress.json**（0921 用户问「这个最近失败真会记录失败记录吗」查出的盲区）：
      //   断点文件的键是 企业:itemId:平台、后写覆盖前写，所以"失败后按同一 itemId 补发成功"会把那次
      //   失败抹掉（0920 搜狐两篇 blocked → 11:15 补发 done，页面查无此败）。改成事件流 ∪ 断点，
      //   被盖掉的以 recovered 标出。判据与排序都在 lib/publish-feed.js 的 recentFailures()（有自测）。
      // ⚠ 上面的 today/window 计数**仍是断点口径**（=当天最终状态），与清单不是一回事，别互相换算。
      let recentFails = [];
      try {
        recentFails = feed.recentFailures(feed.read({ ent: entFilter }), prog, { ent: entFilter });
      } catch (e) { log('[summary] 失败清单并集失败: ' + e.message.slice(0, 80)); }
      return json(res, 200, {
        ok: true, now: Date.now(), days, dayStart,
        today, todayByPlatform,
        window: windowByPlatform, totalDone,
        recentFails
      });
    }

    // ===== 1119：平台后台状态查询（「查状态」按钮）=====
    // 用途＝只读看一眼「这篇在平台后台是通过了/还在审/未通过」，不做任何写操作。
    // 执行方式＝spawn scripts/platform-status.js（探针要 connectOverCDP、必要时阻塞式拉实例，
    //   放进本进程会把 5 秒轮询与授权卡片一起卡住——与 /api/window 同一种接法）。
    // 门禁三道（任一不过都不开浏览器）：①客户机承接的企业×平台 → 到那台机器的 9876 查；
    //   ②登记簿未授权 → 先授权（或先点「看后台」人工看）；③该平台×企业正在发布/持有发布锁 →
    //   由探针内部拒绝（code 4），避免查询与填表抢同一个实例。
    if (p === '/api/platform-status' && req.method === 'GET') {
      const entName = String(u.searchParams.get('enterprise') || ent || '').trim();
      if (!(store.loadEnterprises().list || []).includes(entName)) return json(res, 400, { error: '未知企业：' + entName });
      const all = readStatusCache();
      const cached = {};
      for (const pf of STATUS_PLATFORMS) if (all[STATUS_KEY(entName, pf)]) cached[pf] = all[STATUS_KEY(entName, pf)];
      const clientMap = CLIENT_SCOPE_MAP[entName] || {};
      const authorized = {};
      try {
        const st = store.loadState(entName);
        for (const pf of STATUS_PLATFORMS) authorized[pf] = !!(st[pf] && st[pf].status === 'authorized');
      } catch (e) { /* 登记簿读不到＝全 false，页面按钮会给出明确文案 */ }
      return json(res, 200, {
        ok: true, ent: entName, now: Date.now(),
        supported: supportedStatusPlatforms(),
        clientScope: clientMap,        // 页面据此直接显示「去客户机 X 查」，不发查询
        authorized,                    // 未授权的平台页面禁用「查状态」
        cache: cached
      });
    }

    if (p === '/api/platform-status' && req.method === 'POST') {
      let b = {};
      try { b = await readBody(req); } catch (e) { return json(res, 400, { error: String(e.message || e).slice(0, 200) }); }
      const entName = String(b.enterprise || ent || '').trim();
      const plat = String(b.platform || '').trim();
      if (!(store.loadEnterprises().list || []).includes(entName)) return json(res, 400, { error: '未知企业：' + entName });
      if (!STATUS_PLATFORMS.includes(plat)) return json(res, 400, { error: '未知平台：' + plat + '（可选：' + STATUS_PLATFORMS.join('/') + '）' });
      const cs = (CLIENT_SCOPE_MAP[entName] || {})[plat];
      if (cs) return json(res, 403, { error: entName + '×' + plat + ' 由客户机 ' + cs.machine + ' 承接，请到该机器的 9876（同一地址的发布中心）查状态；公司机这边查不到它的后台' });
      if (!supportedStatusPlatforms().includes(plat)) {
        return json(res, 403, { error: '该平台（' + plat + '）的后台状态还没接入自动查询，先点「看后台」人工查看' });
      }
      const stAuth = store.loadState(entName)[plat];
      if (!stAuth || stAuth.status !== 'authorized') {
        return json(res, 403, { error: entName + '×' + plat + ' 未授权（登记簿不是 authorized），先点平台卡片「授权」；急用就先点「看后台」人工看' });
      }

      const key = STATUS_KEY(entName, plat);
      let promise = statusInflight.get(key);
      if (!promise) {
        promise = (async () => {
          const t0 = Date.now();
          const r = await runNode([path.join(ROOT, 'scripts', 'platform-status.js'), entName, plat, '--json'], 150000);
          let result = null;
          try { result = JSON.parse((r.stdout || '').trim()); } catch (e) {}
          if (!result) {
            result = { ok: false, ent: entName, platform: plat, fetchedAt: Date.now(), rows: [], error: '探针没有返回可解析结果（exit ' + r.status + '）：' + ((r.stderr || '').replace(/\s+/g, ' ').trim().slice(-180) || '无输出'), code: 3 };
          }
          log('[platform-status] ' + entName + '×' + plat + ' ' + (result.ok ? 'OK ' + (result.rows || []).length + ' 条' : 'FAIL ' + String(result.error).slice(0, 80)) + '（' + Math.round((Date.now() - t0) / 1000) + 's）');
          const all = readStatusCache();
          all[key] = result;
          writeStatusCache(all);
          return result;
        })().finally(() => { statusInflight.delete(key); });
        statusInflight.set(key, promise);
      }
      const result = await promise;
      return json(res, 200, { ok: !!result.ok, ent: entName, platform: plat, result, cached: false, now: Date.now() });
    }

    // ===== 1023 交付底账 / 1112 交付追踪：一入口查「客户当天执行/核验/交付」 =====
    // 只读聚合，不改任何业务文件；读不到就 500 说清原因——**绝不把「读不到」渲染成「今天没活干」**。
    // ⚠ 不进 5 秒轮询：底账会读裸仓（git show）与产物目录，只在进视野/点刷新/换日期时拉。
    // ⚠ 1112：外部机不再回传发布批次状态，名单内客户的回传类告警在 lib/delivery-ledger.js 里按
    //   lib/remote-instances.js 的策略抑制；策略读不到＝fail-closed 不抑制。
    if (p === '/api/delivery' && req.method === 'GET') {
      const date = u.searchParams.get('date') || delivery.todayLocal();
      const entFilter = u.searchParams.get('ent') || null;   // 1112：别遮蔽外层「当前企业」的 ent
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json(res, 400, { error: 'date 必须是 YYYY-MM-DD，收到 ' + date });
      try {
        return json(res, 200, await deliveryReader.read({ date, ent: entFilter }));
      } catch (e) {
        log('[delivery] 底账聚合失败: ' + String(e && e.message || e).slice(0, 200));
        return json(res, 500, { error: '交付底账读不到：' + String(e && e.message || e).slice(0, 300), date });
      }
    }

    // ===== 1112 远程实例：策略/实例状态（GET 只读）与 relay 探活（POST 只刷新运行态快照）=====
    // 外部机上装的 OpenChamber 经服务器 relay 中转，作为公司机 OpenChamber 的远程实例被控制；
    // 这里只暴露「策略 + 实例在线位」，不代替 OpenChamber 做实例控制，也不改任何业务文件。
    if (p === '/api/remote-instances' && req.method === 'GET') {
      return json(res, 200, remoteInstances.summarize());
    }
    if (p === '/api/remote-instances/probe' && req.method === 'POST') {
      try {
        const probe = await remoteInstances.probeRelay();
        return json(res, 200, { ...probe, summary: remoteInstances.summarize() });
      } catch (e) {
        return json(res, 500, { error: '远程实例探活失败：' + String(e && e.message || e).slice(0, 300) });
      }
    }

    // ===== 0917：人工补发（用户定：上传文档 → 选平台 → 点发布）=====
    // 设计铁律：**页面不建第二套发布执行器**。这里只做两件事：
    //   ①把上传的正文落成一个 items JSON（`input/manual-<时间戳>.json`）
    //   ②spawn **唯一发布引擎** `index.js` 去发（与 CLI 完全同一条链）
    // 于是配图越界校验/发布锁/篇间防风控休息/progress 断点/发布事件流/失败分类全部复用既有机制，
    // 页面侧零重复——这正是上一轮把 9876 自带的 runPublish/runBatch 删掉的初衷，**别再把它长回来**。
    if (p === '/api/manual/submit' && req.method === 'POST') {
      const b = await readBody(req);
      const entName = String(b.enterprise || ent || '').trim();
      if (!(store.loadEnterprises().list || []).includes(entName)) return json(res, 400, { error: '未知企业：' + entName });
      const plats = (Array.isArray(b.platforms) ? b.platforms : []).filter((x) => platforms[x]);
      if (!plats.length) return json(res, 400, { error: '请至少选一个平台' });
      const draft = b.draft !== false;

      // 正文来源：文本类可以直接给 text；.docx 浏览器读不了，只能传 base64 交 Python 侧抽取
      const fname = path.basename(String(b.filename || 'manual.md'));
      const ext = (path.extname(fname) || '.md').toLowerCase();
      // 1028：以前只认 .docx，其它任何扩展名（.doc/.pdf/甚至二进制）都被当 UTF-8 文本塞进正文，
      // 页面还写着“支持 .md/.txt/.html/.docx”。这里把白名单落在服务端，拖拽进来的 PDF 直接拒。
      const ALLOWED_DOC = /^\.(md|markdown|txt|html|htm|docx)$/i;
      if (!ALLOWED_DOC.test(ext)) {
        return json(res, 400, { error: '正文只支持 .md / .txt / .html / .docx（收到「' + (ext || '无扩展名') + '」）' });
      }
      const isHtml = ext === '.html' || ext === '.htm';
      let text = String(b.text || '').trim();
      const ts = Date.now();
      if (!text && b.fileBase64) {
        const upDir = path.join(OUT_DIR, 'manual_uploads');
        try { fs.mkdirSync(upDir, { recursive: true }); } catch (_) {}
        const saved = path.join(upDir, 'upload_' + ts + ext);
        try { fs.writeFileSync(saved, Buffer.from(String(b.fileBase64), 'base64')); }
        catch (e) { return json(res, 500, { error: '上传文件写入失败：' + String(e.message).slice(0, 120) }); }
        if (ext === '.docx') {
          const py = path.join(ROOT, '..', 'runtime', 'python', 'python.exe');
          const script = path.join(ROOT, 'scripts', 'docx_to_text.py');
          const r = await runPython([py, script, saved], 120000);
          const body = (r.stdout || '').trim();
          if (r.status !== 0 || !body) {
            const why = ((r.stderr || '').trim().split(/\r?\n/)[0]) || ('退出码 ' + r.status);
            return json(res, 400, { error: 'docx 正文抽取失败：' + why + '（可先在 Word 里另存为 .md/.txt 再上传）' });
          }
          text = body;
        } else {
          try { text = fs.readFileSync(saved, 'utf8').trim(); }
          catch (e) { return json(res, 400, { error: '文件不是文本编码（只支持 .md/.txt/.html/.docx）：' + String(e.message).slice(0, 80) }); }
        }
      }
      if (!text) return json(res, 400, { error: '没读到正文——请上传 .md / .txt / .docx 文件，或确认文件不是空的' });

      // 配图（可选）：第 1 张作封面，其余按段落穿插进正文。两种落点（用户 0918 定，页面单选）：
      //   library ＝ **加入企业配图库**：写进 `企业配图/<企业>/配图<N>.<ext>`（承接现有最大号）
      //             ⇒ 从此成为该企业**随机配图池**的一员（以后各批都可能随机挑中它）
      //   once    ＝ **仅本次使用**：写进 `企业配图/<企业>/_一次性/`。为什么放企业库的子目录：
      //             ①"配图越界"护栏的判据是路径前缀（`store.foreignImages` 注释明写"允许企业库子目录"），
      //               放别处会被当成跨企业借图直接拦下；
      //             ②`store.listImages()` **跳过 `_` 开头的目录**（1029 G6 起对其它子目录递归）⇒
      //               它不会进随机池 ⇒ 用户为某篇特定稿件传的图不会污染后续批次的自动挑图。
      const imgMode = b.imgMode === 'library' ? 'library' : 'once';
      const inImgs = Array.isArray(b.images) ? b.images.slice(0, 4) : [];
      const IMG_EXT = /^\.(png|jpe?g|webp)$/i;
      const savedImgs = [];
      if (inImgs.length) {
        const entImgDir = store.imageLibraryDir(entName);
        const onceDir = store.onceImageDir(entName);
        if (!entImgDir || !onceDir) return json(res, 400, { error: '企业名不合法，无法定位配图库：' + entName });
        try {
          fs.mkdirSync(entImgDir, { recursive: true });
          if (imgMode === 'once') fs.mkdirSync(onceDir, { recursive: true });
        } catch (e) { return json(res, 500, { error: '配图目录创建失败：' + String(e.message).slice(0, 120) }); }
        const upDir = path.join(OUT_DIR, 'manual_uploads');
        const shrunkDir = path.join(upDir, 'shrunk_' + ts);
        try { fs.mkdirSync(upDir, { recursive: true }); } catch (_) {}
        const PY_EXE = path.join(ROOT, '..', 'runtime', 'python', 'python.exe');
        const SHRINK = path.join(ROOT, 'scripts', 'shrink_image.py');
        const imgPrefix = store.shortNameOf(entName);
        let total = 0;
        // 1029 A11：先完成全部校验与压缩，再统一 rename 入库。
        // 旧实现边校验边入库，后面一张超 4MB/合计超 12MB 时前面已入库的图留在随机配图池（400 孤儿）。
        const pendingImgs = [];
        for (let i = 0; i < inImgs.length; i++) {
          const im = inImgs[i];
          const raw = String((im && im.dataBase64) || '');
          if (!raw) continue;
          const inExt = ((String((im && im.name) || '').match(/\.[^.]+$/) || [''])[0] || '').toLowerCase();
          if (!IMG_EXT.test(inExt)) return json(res, 400, { error: '配图只支持 .png / .jpg / .webp（收到「' + (inExt || '无扩展名') + '」）' });
          const buf = Buffer.from(raw, 'base64');
          if (!buf.length) return json(res, 400, { error: '配图内容为空：' + (im.name || '') });
          const tmpIn = path.join(upDir, 'in_' + ts + '_' + i + inExt);
          try { fs.writeFileSync(tmpIn, buf); }
          catch (e) { return json(res, 500, { error: '配图暂存失败：' + String(e.message).slice(0, 120) }); }

          // 自动压缩（用户 0918 定）：长边 ≤1920、质量 88；失败**回退用原图**，绝不因压缩失败丢稿
          let useFile = tmpIn, ext = inExt, note = '原图';
          try {
            const r = await runPython([PY_EXE, SHRINK, tmpIn, shrunkDir], 120000);
            const outLines = (r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
            const produced = outLines.length ? outLines[outLines.length - 1].trim() : '';
            if (r.status === 0 && produced && fs.existsSync(produced)) {
              useFile = produced; ext = (path.extname(produced) || inExt).toLowerCase(); note = '已压缩';
            } else {
              log('[manual] 配图压缩失败，改用原图：' + (((r.stderr || '').trim().split(/\r?\n/)[0]) || ('exit ' + r.status)));
            }
          } catch (e) { log('[manual] 配图压缩异常，改用原图：' + String(e.message).slice(0, 80)); }

          const bytes = fs.statSync(useFile).size;
          // 压缩后仍超限才拒绝（前端会提示"先压缩"，但压缩是我们做的，所以这里给的是"压完还超"的话）
          if (bytes > 4 * 1024 * 1024) return json(res, 400, { error: '配图压缩后仍超过 4 MB（' + (im.name || ext) + '）——请换一张或先裁剪' });
          total += bytes;
          if (total > 12 * 1024 * 1024) return json(res, 400, { error: '配图合计超过 12 MB——请减少张数' });
          const baseName = String((im && im.name) || ('img' + ext)).replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
          pendingImgs.push({ im, tmpIn, useFile, ext, bytes, note, baseName });
        }
        // 全部校验通过，再落盘；rename 中途失败则把已入库的删掉（不污染图库）。
        try {
          for (const p of pendingImgs) {
            // 入库名带原文件名后缀（用户 0918 定）：这样同一主题传几张时名字能区分。
            // ⚠ 但**垃圾默认名不接**——`Snipaste_*`/`微信图片_*`/`IMG_*`/`2026-xx` 这类接上去只是噪音
            //   （`工具脚本/rename_screenshots.py` 的 SUSPECT 名单就是要把它们换掉），故只在"名字有意义"时接。
            const JUNK_NAME = /^(Snipaste|Screenshot|截图|屏幕|未命名|新建|下载|微信图片|QQ图片|IMG_|DSC_|bandicam|202\d[-_])/i;
            const nameSuffix = p.baseName && !JUNK_NAME.test(p.baseName) ? '-' + p.baseName.slice(0, 30) : '';
            const target = imgMode === 'library'
              ? path.join(entImgDir, store.nextImageName(entImgDir, p.ext, imgPrefix, nameSuffix))
              : path.join(onceDir, ts + '_' + p.baseName + p.ext);
            fs.renameSync(p.useFile, target);
            if (p.useFile !== p.tmpIn) { try { fs.unlinkSync(p.tmpIn); } catch (_) {} }
            savedImgs.push({ name: path.basename(target), path: target, mode: imgMode, bytes: p.bytes, shrunk: p.note === '已压缩' });
          }
        } catch (e) {
          for (const s of savedImgs) { try { fs.unlinkSync(s.path); } catch (_) {} }
          savedImgs.length = 0;
          return json(res, 500, { error: '配图写入失败：' + String(e.message).slice(0, 120) });
        }
        try { fs.rmdirSync(shrunkDir); } catch (_) {}
      }

      const title = String(b.title || '').trim()
        || (isHtml ? guessHtmlTitle(text) : '')
        || guessTitle(isHtml ? htmlToText(text) : text)
        || path.basename(fname, ext);
      const item = {
        id: 'manual-' + ts,
        title,
        summary: String(b.summary || '').trim(),
        content: isHtml ? htmlToText(text) : text,
        platforms: plats,
        enterprise: entName
      };
      // .html 保留结构给支持 item.html 的适配器（头条/搜狐/顺企等）；其余平台吃 content 的纯文本。
      if (isHtml) item.html = sanitizeHtml(text);
      // 显式给图时：第 1 张当封面、其余当正文图；**只给封面时正文图仍由图库自动挑 3 张**（index.js 既有行为）
      if (savedImgs.length) {
        item.cover = savedImgs[0].path;
        if (savedImgs.length > 1) item.images = savedImgs.slice(1).map((s) => s.path);
      }
      const batchFile = 'manual-' + ts + '.json';
      try {
        fs.mkdirSync(path.join(ROOT, 'input'), { recursive: true });
        fs.writeFileSync(path.join(ROOT, 'input', batchFile), JSON.stringify([item], null, 2), 'utf8');
      } catch (e) { return json(res, 500, { error: '批次文件写入失败：' + String(e.message).slice(0, 120) }); }

      // spawn 唯一引擎：node index.js [--publish] input/<批次> --enterprise <企业>
      // stdio 落日志文件，失败原因留痕（不 detached 也能跑，但 detached+unref 才不会随请求结束被回收）
      const args = [path.join(ROOT, 'index.js'), ...(draft ? [] : ['--publish']), path.join('input', batchFile), '--enterprise', entName];
      const logFile = path.join(OUT_DIR, 'manual_publish_' + ts + '.log');
      // 1102 J2：spawn 是异步的——旧实现不看 'spawn' 就回 200，execPath 坏了/被杀软拦住时
      // 页面显示「已提交（pid undefined）」、看板永远等不到这批，error 只在控制台留一行。
      const sp = await spawnDetached({
        exe: process.execPath, args, cwd: ROOT, logFile,
        onExit: (code, signal, err) => {
          // 起来之后再挂掉的（退出码非 0 / 运行期错误）写进发布事件流：看板能看见这批失败了，
          // 而不是「提交成功、然后什么都没发生」。
          try {
            feed.emit({
              phase: 'run-end', runId: 'manual-' + ts, ent: entName, batch: batchFile,
              mode: draft ? 'draft' : 'publish', failed: 1,
              err: err ? String(err.message || err).slice(0, 160)
                : `manual 发布进程退出 code=${code}${signal ? ' signal=' + signal : ''}（日志 ${path.basename(logFile)}）`
            });
          } catch (_) { /* 事件流写不进去不影响发布本身 */ }
          try { log(`[manual] ${batchFile} 结束：${err ? 'error ' + String(err.message || err).slice(0, 120) : 'code=' + code}`); } catch (_) {}
        }
      });
      if (!sp.ok) return json(res, 500, { error: '拉起发布进程失败：' + sp.error });

      const st = store.loadState(entName);
      const imgDir = store.imageLibraryDir(entName);
      let imgCount = 0;
      try { imgCount = store.listImages(imgDir).length; } catch (_) {}
      return json(res, 200, {
        ok: true, batch: batchFile, pid: sp.pid, log: logFile,
        chars: item.content.length, title, draft, platforms: plats,
        unauthorized: plats.filter((x) => !(st[x] && st[x].status === 'authorized')),
        imgCount,
        savedImages: savedImgs.map((s) => ({ name: s.name, mode: s.mode })),   // 回给页面：入库了哪些名字 / 只本次用了几张
        imgMode: savedImgs.length ? imgMode : null,
        cover: item.cover || null,
        images: item.images || []
      });
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    // readBody 用 status 区分 413/400；其余仍是 500。别把「上传太大」报成服务端崩了。
    json(res, Number(e && e.status) || 500, { error: e.message });
  }
});

server.on('close', () => { void deliveryReader.close(); feedStreamer.close(); });

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 后台定时巡检已整体移除（0912 用户定）：检测一律手动——页面卡片按钮 → POST /api/check/<platform>、
// 「检查全部」→ POST /api/check-all。移除原因=历史副作用多于收益（跑批期误标状态 0909、跨企业轮巡杀
// 在用实例丢会话 0909b、拉起无头 Chrome 致任务栏闪 0910、把风控敏感账号顶到验证码墙 0911）；
// 且发布链路每篇开始都会校验登录态，卡片状态陈旧不会导致发错。历史开关 config.autoCheckIntervalMin 已删。

// 0910：启动时清理孤儿授权状态——runAuth 进行中进程被杀/重启时无人收尾，
// authorizing/checking 会永久残留（卡片卡在「授权中…」，且无法重新发起授权）。
// 重启后一律视为未登录，重新授权即可。
try {
  for (const ent of (store.loadEnterprises().list || [])) {
    const st = store.loadState(ent);
    let fixed = false;
    for (const [pf, v] of Object.entries(st)) {
      if (v && (v.status === 'authorizing' || v.status === 'checking')) {
        st[pf] = { ...v, status: 'unauthorized', err: '请重新授权' };
        fixed = true;
      }
      // 1028：旧版本把「中止授权」写成终态 cancelled —— 它不是授权状态，按凭证归一：
      // 有凭证=已授权，没凭证=未授权。只跑一次，之后 /cancel 会直接还原快照、不再写 cancelled。
      if (v && v.status === 'cancelled') {
        const hasCred = v.noCredential !== true && (v.sessionKind === 'cookie' || v.sessionKind === 'session');
        st[pf] = { ...v, status: hasCred ? 'authorized' : 'unauthorized', err: null };
        fixed = true;
      }
    }
    if (fixed) { store.saveState(ent, st); log(`[启动清理] ${ent} 授权状态已归一（authorizing/checking → 未授权；cancelled → 按凭证恢复）`); }
  }
} catch (e) { log('[启动清理] 孤儿授权状态清理失败: ' + e.message.slice(0, 80)); }

// 0910：启动时清扫孤儿 headless 检测实例——巡检的临时 headless Chrome（设计寿命=一次检测几十秒）
// 在 server 被杀/重启时无人收尾、或 ctx.close() 静默失败后会永久泄漏：不弹窗但占内存，且占着
// profiles/<企业>/<平台> 的 Chrome 单例锁（之后同 profile 拉新实例会被静默转发给僵尸，表现为
// 「实例莫名拉不起」，0909 实测过同类坑）。
// 判据（0916 修正）：命令行含 `--headless` + 不含 `remote-debugging-port` + **不含 `--type=`**。
//   ⚠ 0916 实测取证：原判据少了最后一条，而「子进程不继承 --remote-debugging-port」——GEO 官网那个
//   headless 实例（9222，chrome-profile-geo）的主进程带端口、**它的 gpu 子进程不带**
//   （实测 `--type=gpu-process --headless=new --user-data-dir=…chrome-profile-geo`，无端口），
//   于是每 30 分钟必有一个「孤儿」被误杀，而 Chrome 会立刻把 gpu 进程重新拉起来 → 下一个周期又是它，
//   控制台就永远每 30 分钟报一次「清理 1 个」（用户 0916 截图里那几行）。`--type=` 是 Chromium 的
//   子进程开关，加它即只命中**浏览器主进程**，不会碰任何实例的 renderer/gpu/utility/crashpad。
try {
  const cleanOrphanHeadless = (minAgeMin) => {
    // minAgeMin：只杀存活超过该分钟数的 headless 主进程——正常检测几十秒~2 分钟完成，
    // 年轻实例可能是进行中的检测，不能碰（age 由 CreationDate 判定）
    const ageFilter = minAgeMin ? ` -and $_.CreationDate -lt (Get-Date).AddMinutes(-${minAgeMin})` : '';
    try {
      const out = execSync(
        'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq \'chrome.exe\' -and $_.CommandLine -match \'headless\' -and $_.CommandLine -notmatch \'remote-debugging-port\' -and $_.CommandLine -notmatch \'--type=\'' + ageFilter + ' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Output $_.ProcessId }"',
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      return out.split(/\r?\n/).map(s => s.trim()).filter(s => /^\d+$/.test(s));
    } catch (e) { log('[清理] ⚠ 回收检测用残留实例失败: ' + e.message.slice(0, 60)); return []; }
  };
  const pids0 = cleanOrphanHeadless(0);
  log(pids0.length
    ? `[清理] 回收 ${pids0.length} 个上次没关干净的检测用浏览器（后台进程，不影响发布）：pid ${pids0.join(',')}`
    : '[清理] 无残留的检测用浏览器');
  // 周期清扫（0910）：巡检批期间 server 一直活着时，泄漏只会在下次重启才被发现——
  // 每 30 分钟扫一次存活超 10 分钟的 headless 主进程，自愈不过夜
  setInterval(() => {
    const pids = cleanOrphanHeadless(10);
    if (pids.length) log(`[清理] 回收 ${pids.length} 个闲置超 10 分钟的检测用浏览器（后台进程，不影响发布）：pid ${pids.join(',')}`);
  }, 30 * 60 * 1000);
} catch (e) { log('[启动清理] 检测用残留实例清扫失败: ' + e.message.slice(0, 60)); }

// ===== 0914：空闲实例自动回收（用户定「空闲一段时间自动关吧」）=====
// 为什么要有：0912 的窗口策略把实例停到屏幕外待命（-32000,-32000）且保持存活复用，副作用是任务栏
// 一直留着一个「点不开」的 Chrome 按钮（用户当天反馈的那个快手实例就是这样）。批间/批后实例不必常驻，
// 空闲够久就回收，下次任务 ensureChrome 重拉（几秒）。
// 判据全在 lib/idle-close.js（纯函数 + 回归测试），这里只负责喂信号与执行关闭：
//   需现场判定的平台（顺企：读实例 Cookie 判登录态是否由持久 Cookie 承载，判真即放行）/keepAuthWindow 不关 ·
//   有发布锁不关 ·
//   有 .publishing 心跳不关 · 页面上有活内容不关 ·
//   必须连续空闲满 idleCloseMin 分钟（默认 30，config.json 可改，0=关闭该功能）。
try {
  const idleClose = require('../lib/idle-close');
  const cdp = require('../lib/cdp');
  // 0915：保守名单（顺企）不靠硬编码结论——现场读实例 Cookie 判定登录态是否依赖实例存活
  const sessionState = require('../lib/session-state');
  let IDLE_CLOSE_MIN = 30;
  let IDLE_CHECK_MIN = 10;
  let IDLE_NOTE_EVERY_MIN = 60;     // 0918：状态明细写文件的节流间隔（明细只落文件、不进控制台）
  let IDLE_STUCK_MIN = 180;         // 0918：连续被挡超过这么久就报一次「卡住」告警（<=0 关闭）
  let IDLE_BLANK_AFTER_MIN = 180;   // 1030：判据⑦——自动化留痕的活页面连续被挡够久就「收页面不收实例」（0=关闭）
  let IDLE_CDP_WARN_ROUNDS = 3;     // 1102 E3：连续这么多轮连不上 CDP 就进控制台（0=只留文件明细）
  let EXTERNAL_INSTANCES = [];      // 0921：profile 不在 profiles 根下的托管实例（GEO 后台 9222），见 config.json _externalInstancesNote
  try {
    // 0922 M0：与本文件顶部同源，统一走 wsroot.loadConfig()（配置只有一处加载口径）
    const cfg = require('../lib/wsroot').loadConfig(path.join(__dirname, '..', 'config.json'));
    if (typeof cfg.idleCloseMin === 'number') IDLE_CLOSE_MIN = cfg.idleCloseMin;
    if (typeof cfg.idleCheckMin === 'number') IDLE_CHECK_MIN = cfg.idleCheckMin;
    if (typeof cfg.idleNoteEveryMin === 'number') IDLE_NOTE_EVERY_MIN = cfg.idleNoteEveryMin;
    if (typeof cfg.idleStuckNotifyMin === 'number') IDLE_STUCK_MIN = cfg.idleStuckNotifyMin;
    if (typeof cfg.idleBlankAfterMin === 'number') IDLE_BLANK_AFTER_MIN = cfg.idleBlankAfterMin;
    if (typeof cfg.idleCdpWarnRounds === 'number') IDLE_CDP_WARN_ROUNDS = cfg.idleCdpWarnRounds;
    // ⚠ 不许静默降级（0908 元规则）：写了 externalInstances 但形状不对，必须报出来，
    //   不能当成「没有外部实例」——那正是 9222 挂 5 天没人发现的同类毛病。
    if (cfg.externalInstances !== undefined) {
      if (!Array.isArray(cfg.externalInstances)) {
        log('⚠ [空闲回收] config.externalInstances 不是数组，外部实例托管未生效');
      } else {
        // 0922 M1：externalInstances 的 port 是**基号**，读进来要加 band。副本里这一条会变成 10222，
        //   而认账判据是「端口 + uddIncludes 特征串」双条件 ⇒ 副本的回收器匹配不到老空间那个真在 9222 的
        //   GEO 实例，两个空间的回收器不会互相收掉对方的浏览器（否则就是 §1.2 坎 2 的互杀）。
        const _band = require('./ports').band();
        EXTERNAL_INSTANCES = cfg.externalInstances.filter((x) => {
          const ok = x && Number(x.port) > 0 && x.uddIncludes && Number(x.maxAgeMin) > 0;
          if (!ok) log(`⚠ [空闲回收] externalInstances 有条目缺 port/uddIncludes/maxAgeMin，已跳过: ${JSON.stringify(x)}`);
          return ok;
        }).map((x) => ({
          ...x,
          port: Number(x.port) + _band,
          // 1102 E2：heartbeatFile 允许 %USERPROFILE% 这类环境变量（写死用户名换机即失效）
          heartbeatFile: x.heartbeatFile
            ? String(x.heartbeatFile).replace(/%([^%]+)%/g, (m, n) => process.env[n] || m)
            : null,
        }));
      }
    }
  } catch (_) {}
  const idleSinceMap = {};          // platform -> 连续空闲起点（进程内计时；重启后重新起算，天然保守）
  const lastAction = {};            // platform -> 上一轮 action（只在状态变化时记日志，避免刷屏）
  const skipSinceMap = {};          // instKey -> 本轮「被挡」起点（0918：用来算「已被挡多久」）
  // 1102 E1：计时必须记得「属于哪个进程」。上一代 Chrome 被挡 37 小时的账不能算到这一代头上
  // （10-31 17:19 → 11-02 06:25 被印成 2226 分钟就是这么来的）——pid/创建时间变即归零。
  const skipMetaMap = {};           // instKey -> { pid, createdAtMs }
  const cdpFailMap = {};            // 1102 E3：instKey -> { rounds, since, lastLogAt, lastError }
  const lastNoteAtMap = {};         // instKey -> 上次写状态明细的时间（节流用）
  const stuckReportedMap = {};      // instKey -> 本轮卡住是否已报（只报一次）
  const PROFILES_ROOT = path.join(__dirname, '..', 'profiles');
  // 动作日志：只记「开始计时 / 真的关了 / 忙转闲」三件事，落 临时文件/idle-close.log（UTF-8，随每晚瘦身清）
  const IDLE_LOG = path.join(__dirname, '..', '..', '临时文件', 'idle-close.log');
  // ⚠ 0918 修：原用 new Date().toISOString() 是 **UTC**，比本地时间早 8 小时，而同目录的
  //   auth-manager.log 是本地时间——排查时把 22:19(UTC) 读成"昨晚"其实已是今天 06:19，误导过一轮。
  //   现统一本地时间，并让时间戳自解释（带 +08:00 偏移）。
  function localStamp(d) {
    const p = (n) => String(n).padStart(2, '0');
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const oh = p(Math.floor(Math.abs(off) / 60)), om = p(Math.abs(off) % 60);
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${sign}${oh}:${om}`;
  }
  function idleWrite(msg, toConsole) {
    if (toConsole) log(msg);
    try {
      fs.mkdirSync(path.dirname(IDLE_LOG), { recursive: true });
      fs.appendFileSync(IDLE_LOG, `[${localStamp(new Date())}] ${msg}\n`, 'utf8');
    } catch (_) {}
  }
  // 转折点（开始计时/关闭/忙转闲）：控制台 + 文件，口径不变
  function idleLog(msg) { idleWrite(msg, true); }
  // 0918 新增：状态明细与卡住告警 —— 只落文件，控制台保持安静（用户 0914 明确要求过别吵）
  function idleFile(msg, toConsole) { idleWrite(msg, !!toConsole); }
  // 1030（D）：「连续被挡」不能只落在没人翻的 idle-close.log 里——1030 五个核查窗挂 4 小时、
  // 回收器每轮都写了原因、也报了 180 分钟卡住告警，但**没有任何人看得见的出口**，最后靠用户手动关。
  // 这里每轮把「当前仍被挡」的清单落 auth-state/idle-stuck.json，并由 /api/publish/feed 带出（看板直接显示）。
  const IDLE_STUCK_FILE = path.join(__dirname, '..', 'auth-state', 'idle-stuck.json');
  function writeIdleStuck(list) {
    try {
      fs.mkdirSync(path.dirname(IDLE_STUCK_FILE), { recursive: true });
      // 1102 E1：落盘的是「带归属的计时」，不是裸时间戳（回填时才判得出换没换实例）。
      const timing = {};
      for (const k of Object.keys(skipSinceMap)) {
        const m = skipMetaMap[k] || {};
        timing[k] = { since: skipSinceMap[k], pid: m.pid || null, createdAtMs: m.createdAtMs || null };
      }
      const cdp = Object.keys(cdpFailMap).map((k) => ({ instKey: k, ...cdpFailMap[k] }));   // 1102 E3：看不见的实例也要有出口
      const tmp = IDLE_STUCK_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), items: list, skipSince: timing, cdp }, null, 1), 'utf8');
      fs.renameSync(tmp, IDLE_STUCK_FILE);   // 原子替换，读侧不会看到半截 JSON
      return true;
    } catch (e) { idleWrite('[空闲回收] ⚠ 写 idle-stuck.json 失败: ' + String(e.message).slice(0, 60)); return false; }
  }
  function readIdleStuck() {
    try {
      const j = JSON.parse(fs.readFileSync(IDLE_STUCK_FILE, 'utf8'));
      if (!j || !Array.isArray(j.items)) return { updatedAt: null, items: [], skipSince: {} };
      // 只报 24 小时内的：9876 长跑时若某轮崩在写之前，不把上一代的僵尸清单继续挂在看板上
      const items = j.items.filter((x) => !x || !x.at || Date.now() - Number(x.at) <= 24 * 3600 * 1000);
      return {
        updatedAt: j.updatedAt || null, items,
        skipSince: (j.skipSince && typeof j.skipSince === 'object') ? j.skipSince : {},
        cdp: Array.isArray(j.cdp) ? j.cdp : [],
      };
    } catch (_) { return { updatedAt: null, items: [], skipSince: {}, cdp: [] }; }
  }

  // 列「我们自己 profile 的 Chrome 主进程」：认账标准 = user-data-dir 落在 publish-pipeline/profiles/ 下。
  // 取进程清单走 scripts/list-chrome-instances.ps1（ASCII 源码 + UTF-8 JSON 落盘回传——内联 PowerShell
  // 字符串转义过深且 GBK 管道会把中文路径搞成乱码，0914 踩过）
  // ⚠ 0915 端口改造后**不再按"端口等于配置端口"过滤**：改造前拉起的实例仍待在老端口上（如示例企业B的公众号
  //   实例在 9237，而它现在应在 9437），按端口过滤会让这些实例**永远收不掉**（空闲回收够不着，9876 也不认）。
  //   现在一律收进来并标 legacyPort，回收时用**它实际监听的端口**做 I/O。
  let lastEnumError = '';   // 1014：枚举失败原因（给告警行用，排查不必再去猜是哪个环节）
  function chromeRows() {
    const tmp = path.join(require('os').tmpdir(), 'wb_instances.json');
    const ps1 = path.join(__dirname, '..', 'scripts', 'list-chrome-instances.ps1');
    try {
      execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}" -OutFile "${tmp}"`,
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      const raw = fs.readFileSync(tmp, 'utf8').replace(/^﻿/, '').trim();
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [arr];
      // 1014：枚举失败返回 **null**，不再是 []。原实现把异常吞成 []，调用方 `if (!insts.length) return;`
      //   于是「脚本没交出 JSON」与「现场真的没有实例」长得一模一样。实测 10-12 那次 list-chrome-instances.ps1
      //   被补了三行前导语句、param() 不再是首句 ⇒ JSON 永不落盘 ⇒ 空闲回收静默停摆两天，实例只增不减、日志零行。
    } catch (e) { lastEnumError = (e && e.message || String(e)).slice(0, 120) + ' @ ' + tmp; return null; }
  }
  function listOurInstances(rows) {
    return (rows || []).map((x) => {
      const udd = String(x.udd || '');
      const rel = path.relative(PROFILES_ROOT, udd);
      const parts = rel.split(/[\\/]/).filter(Boolean);
      const ent = parts[0] || null, platform = parts[1] || null;
      let want = null;
      try { want = (ent && platform && platforms[platform]) ? String(ports.portFor(ent, platform)) : null; } catch (_) {}
      return {
        pid: x.pid, port: String(x.port || ''), udd, ent, platform, headless: !!x.headless,
        createdAtMs: Number(x.createdAtMs) || null, maxAgeMin: 0,
        // legacyPort：这个实例停在「该企业该平台现在的端口」之外（端口映射改过之后的老实例）
        legacyPort: !!(want && want !== String(x.port || '')),
      };
    }).filter((x) => x.ent && x.platform && !x.udd.startsWith('..') && platforms[x.platform]);
  }
  // 0921：外部托管实例（GEO 后台 9222）。上面那道认账标准「profiles 根下 + 解析得出企业/平台」够不着它，
  // 于是它既不被回收、消费者也没收尾——实测连挂 5 天。这里按「端口 + udd 特征串」双条件收进来，
  // 后续判据、日志、关闭动作与平台实例共用同一套（不另起第二份实现）。
  function listExternalInstances(rows) {
    if (!EXTERNAL_INSTANCES.length) return [];
    const out = [];
    for (const spec of EXTERNAL_INSTANCES) {
      const hit = (rows || []).find((x) => String(x.port || '') === String(spec.port)
        && String(x.udd || '').includes(spec.uddIncludes));
      if (!hit) continue;                       // 没在跑，没什么可收
      out.push({
        pid: hit.pid, port: String(spec.port), udd: String(hit.udd || ''), headless: !!hit.headless,
        external: true, ent: spec.label || ('外部/' + spec.port), platform: '__external__',
        createdAtMs: Number(hit.createdAtMs) || null, maxAgeMin: Number(spec.maxAgeMin) || 0,
        // 1102 E2：锁键与外部心跳跟着实例一起传下去（判据⑥的「有锁就不关」才有数据源）
        lockKeys: Array.isArray(spec.lockKeys) ? spec.lockKeys : [], heartbeatFile: spec.heartbeatFile || null,
      });
    }
    return out;
  }


  let lastEnumFailAt = 0;   // 1014：枚举失败告警的节流时戳
  let heartbeatTick = 0;    // 1014：巡检轮次计数（进程重启即从 1 重数）
  async function reapIdleInstances() {
    if (!(IDLE_CLOSE_MIN > 0)) return;
    const rows = chromeRows();
    // 1014：枚举失败必须说出来（每 IDLE_NOTE_EVERY_MIN 分钟最多一行）——失效的唯一症状就是「日志不再动」
    if (rows === null) {
      const nowFail = Date.now();
      if (nowFail - lastEnumFailAt > IDLE_NOTE_EVERY_MIN * 60 * 1000) {
        lastEnumFailAt = nowFail;
        idleWrite('⚠ [空闲回收] 进程枚举失败：scripts/list-chrome-instances.ps1 没交出 JSON'
          + '（先查它的 param() 是否仍是首句、powershell 是否可用）——本轮不判，实例不会被回收。原因: '
          + (lastEnumError || '未知'), true);
      }
      return;
    }
    // 1014：每轮巡检落一行心跳，门禁据此判「在扫 / 停摆」，不必再靠人翻日志
    heartbeatTick++;
    idleWrite('[空闲回收] 心跳 tick=' + heartbeatTick + ' 枚举 ' + rows.length + ' 个 chrome 主进程');
    // 0921：一次进程清单喂两份名单——「profiles 根下的平台实例」+「config 登记的外部托管实例」。
    // 分开两个函数是为了让两道认账条件各自可测，不是两套回收逻辑（判据/日志/关闭动作全程共用）。
    const insts = listOurInstances(rows).concat(listExternalInstances(rows));
    if (!insts.length) { writeIdleStuck([]); return; }
    let lockSet = new Set();
    // 0915：锁集合按「企业/平台」为键——端口隔离后，别家企业在同平台发布的锁不该挡住本企业实例的空闲回收
    try { lockSet = new Set(publock.list().filter((l) => !publock.isStale(l)).map((l) => l.ent + '/' + l.platform)); } catch (_) {}
    // 1102 E2：inflight 的键是 `ent\0platform`，原实现只查一个键；这里建成集合交给 hasLockFor
    const inflightSet = new Set(Object.keys(inflight).filter((k) => inflight[k]));
    const stuckList = [];
    for (const inst of insts) {
      const platform = inst.platform;
      const pf = platforms[platform];
      // 外部实例没有「企业/平台」二元组，计时与日志都用它自己的名字（如 GEO后台/9222）
      const instKey = inst.external ? inst.ent : inst.ent + '/' + platform;
      // 1102 E1：先确认这段「被挡计时」还属于当前这个进程。pid/创建时间变了就归零——
      // 宁可从 0 再数一遍（最多晚几分钟回收），也不要把上一代实例的分钟数算到它头上。
      if (skipSinceMap[instKey]) {
        const m = skipMetaMap[instKey] || {};
        const keep = idleClose.sinceFor({ since: skipSinceMap[instKey], pid: m.pid, createdAtMs: m.createdAtMs },
          { pid: inst.pid, createdAtMs: inst.createdAtMs }, Date.now());
        if (!keep.since) {
          idleFile(`[空闲回收] ${instKey} 被挡计时归零：${keep.reason}（旧值 ${Math.round((Date.now() - skipSinceMap[instKey]) / 60000)} 分钟）`);
          delete skipSinceMap[instKey]; delete skipMetaMap[instKey];
          delete lastNoteAtMap[instKey]; delete stuckReportedMap[instKey];
        }
      }
      // I/O 一律用它**实际监听的端口**：老实例可能停在改造前的端口上（见 listOurInstances 的 legacyPort 注释），
      // 用推算端口去连会连不上、于是 continue 跳过 → 那些实例永远收不掉。
      const iport = Number(inst.port) || ports.portFor(inst.ent, platform);
      let livePages = 0, liveSample = '';
      try {
        const pgList = await cdp.listPages(iport, { httpMs: 1200 });
        livePages = idleClose.countLivePages(pgList);
        // 0918：把第一个活页面的 URL 带进日志——只报「N 个活页面」时事后查不出是谁挡着
        const firstLive = (pgList || []).find((p) => p && p.url && !/^(about:blank|file:|chrome:|devtools:)/i.test(p.url));
        if (firstLive) liveSample = String(firstLive.url);
      } catch (e) {
        // 1102 E3：连不上就 continue 是对的（宁可留着，也不误关正在干活的实例），但不许**无声**——
        // 08:05–10:35 连续三轮「枚举 0 个」，事后分不清是没页面还是连不上。按实例记轮次：
        // 每小时落一行，恰好到阈值那一轮进控制台，恢复时再说一句。
        const n = idleClose.cdpNote({
          now: Date.now(), prev: cdpFailMap[instKey], error: e && e.message,
          noteEveryMin: IDLE_NOTE_EVERY_MIN, warnRounds: IDLE_CDP_WARN_ROUNDS,
        });
        cdpFailMap[instKey] = n.next;
        if (n.warn) {
          idleFile(`⚠ [空闲回收] ${instKey}（pid ${inst.pid}，端口 ${iport}）已连续 ${n.rounds} 轮连不上 CDP——`
            + `回收器从 ${new Date(n.next.since).toLocaleString('sv-SE')} 起看不见它，不会误关，但也收不掉；`
            + `先查端口是否在听、实例是否卡死。最近错误: ${n.next.lastError}`, true);
        } else if (n.log) {
          idleFile(`[空闲回收] ${instKey} 本轮 CDP 不可达（连续 ${n.rounds} 轮；最近错误: ${n.next.lastError}）——跳过判定`);
        }
        continue;
      }
      if (cdpFailMap[instKey]) {
        idleFile(`[空闲回收] ${instKey} CDP 已恢复（此前连续 ${cdpFailMap[instKey].rounds} 轮不可达）`);
        delete cdpFailMap[instKey];
      }
      let heartbeatAgeMs = null, heartbeatSrc = null;
      // 1030（判据⑦的数据源）：不能只算年龄——心跳里的 src 才是「谁写的」。open-platform 一次性核查写
      // `watch-auto`、人工 --hold 写 `watch`、发布管线写 `publish`。只读 mtime 的话这三者在回收器里长得一样。
      try {
        const hb = driver.readPublishing(inst.udd);
        if (hb) { heartbeatAgeMs = hb.ageMs; heartbeatSrc = hb.src || null; }
      } catch (_) {}
      // 1102 E2：外部实例的 instKey 是 `GEO后台/9222`，锁集合的键是 `企业/平台` ⇒ 旧写法对它恒 false，
      // 判据⑥永远看不到「这条 GEO 链路正在跑」。现在认 config 的 lockKeys + 实例自己的键 + inflight。
      const hasLock = !!idleClose.hasLockFor(inst, lockSet, inflightSet);
      // 1102 E2：外部实例可另声明 heartbeatFile（标记文件新鲜＝在用）；没声明就沿用 profile 下的 .publishing
      let hbAgeMs = heartbeatAgeMs, hbSrc = heartbeatSrc;
      if (inst.heartbeatFile) {
        try { hbAgeMs = Math.max(0, Date.now() - fs.statSync(inst.heartbeatFile).mtimeMs); hbSrc = hbSrc || 'publish'; } catch (_) {}
      }
      // 0915：保守名单里的平台（顺企）不靠硬编码结论，**现场读一次实例的 Cookie** 再决定
      // （登录态由持久 Cookie 承载 → 按普通平台回收；读不到/缺 cookie/会话级 → 保守不关）。
      // 只在名单内探，别的平台不付这次 CDP 读取的成本；判不出来时 probe 返回 ok=null → decide 走保守。
      let persistentOk;
      if (sessionState.GATED.includes(platform)) {
        persistentOk = (await sessionState.probe(iport, platform, { httpMs: 1500 })).ok;
      }
      // 已被挡多久（判据⑦与卡住告警共用这一个计时；本轮还没被挡过就是 0）
      const stuckMinNow = skipSinceMap[instKey] ? (Date.now() - skipSinceMap[instKey]) / 60000 : 0;
      const d = idleClose.decide({
        platform, pf, now: Date.now(), idleSince: idleSinceMap[instKey] || null,
        minAgeMin: IDLE_CLOSE_MIN, hasLock, heartbeatAgeMs: hbAgeMs, livePages, liveSample, running: true, persistentOk,
        // 判据⑥：只有 config 登记了 maxAgeMin 的实例才带年龄来判（平台实例恒为 0 → 走原路）
        procAgeMs: inst.createdAtMs ? Date.now() - inst.createdAtMs : null, maxAgeMin: inst.maxAgeMin || 0,
        // 判据⑦：心跳 src（自动化留痕？）＋ 已连续被挡分钟数 ＋ 本闸阈值
        heartbeatSrc: hbSrc, stuckMin: stuckMinNow, blankAfterMin: IDLE_BLANK_AFTER_MIN,
      });
      if (d.action === 'close') {
        idleLog(`[空闲回收] 关闭 ${instKey} 实例（pid ${inst.pid}）：${d.reason}`);
        try { await cdp.closeBrowser(iport); } catch (_) {}
        delete idleSinceMap[instKey];
        delete skipSinceMap[instKey]; delete skipMetaMap[instKey]; delete lastNoteAtMap[instKey]; delete stuckReportedMap[instKey];
        setTimeout(() => { try { if (driver.probe(iport)) driver.killProcessOnPort(iport); } catch (_) {} }, 3000);
      } else if (d.action === 'blank') {
        // 1030 判据⑦：收页面、不收实例（登录态与窗口都在，只是把自动化留下的活页面收成一张空白）；
        // 下一轮 livePages=0 ⇒ 判据④放行 ⇒ 按⑤正常计时回收。被挡计时归零，所以两次 blank 天然间隔 blankAfterMin。
        let sw = null;
        try { sw = await require(path.join(__dirname, '..', 'lib', 'browser-cleanup.js')).sweepPages(iport, (m) => idleFile('[空闲回收] ' + m)); } catch (e) { sw = { error: String(e.message).slice(0, 60) }; }
        // sweepPages 的返回形状＝{closed, skipped}（kept/created 是 closeWorkPages 那套，别混）
        const swNote = !sw ? '无返回' : (sw.skipped ? ('跳过·' + sw.skipped) : ('关工作页 ' + (sw.closed || 0) + ' 个'));
        idleLog(`[空闲回收] ${instKey} 收页面（判据⑦，实例与登录态不动）：${d.reason} → ${swNote}`);
        delete skipSinceMap[instKey]; delete skipMetaMap[instKey]; delete lastNoteAtMap[instKey]; delete stuckReportedMap[instKey]; delete idleSinceMap[instKey];
      } else if (d.action === 'skip') {
        if (d.idleSince === null) delete idleSinceMap[instKey];
        if (lastAction[instKey] && lastAction[instKey] !== 'skip') idleLog(`[空闲回收] ${instKey} 转为忙：${d.reason}（计时归零）`);
        // 0918：被挡状态也要有痕迹 —— 「没有日志」原本既可能是「没实例」也可能是「一直被挡」，
        // 两者无法区分（排查 0918 那两晚就卡在这里）。明细只落文件；只有卡住首次越过阈值才进控制台。
        const now = Date.now();
        if (!skipSinceMap[instKey]) {
          skipSinceMap[instKey] = now; stuckReportedMap[instKey] = false;
          // 1102 E1：连「这段计时属于哪个进程」一起记（写盘与复检都靠它）
          skipMetaMap[instKey] = { pid: inst.pid, createdAtMs: inst.createdAtMs || null };
        }
        const note = idleClose.statusNote({
          now, skipSince: skipSinceMap[instKey], lastNoteAt: lastNoteAtMap[instKey] || null,
          stuckReported: !!stuckReportedMap[instKey], noteEveryMin: IDLE_NOTE_EVERY_MIN, stuckMin: IDLE_STUCK_MIN,
        });
        if (note.note) {
          const mins = Math.round(note.sinceMin);
          const head = `[空闲回收] ${instKey} 保持不关（已持续 ${mins} 分钟）：${d.reason}`;
          if (note.stuckFirst) {
            stuckReportedMap[instKey] = true;
            const warn = `⚠ ${head} —— 已连续 ${mins} 分钟无法回收（阈值 ${IDLE_STUCK_MIN} 分钟）：`
              + `若是忘了关的后台页，请到该实例窗口处理；回收器不会强关（判据④：页面上有活内容不关）。`;
            idleFile(warn, true);
          } else {
            idleFile(head);
          }
          lastNoteAtMap[instKey] = now;
        }
      } else {
        idleSinceMap[instKey] = d.idleSince;
        delete skipSinceMap[instKey]; delete skipMetaMap[instKey]; delete lastNoteAtMap[instKey]; delete stuckReportedMap[instKey];
        if (d.action === 'arm' && lastAction[instKey] !== 'arm') idleLog(`[空闲回收] ${instKey} 开始空闲计时（${IDLE_CLOSE_MIN} 分钟后若无占用则关闭）`);
      }
      lastAction[instKey] = d.action;
      // 1030（D）：本轮结束时把「仍被挡 ≥ 卡住阈值」的实例写出来给看板/CLI 查
      if (d.action === 'skip' && skipSinceMap[instKey]) {
        const mins = Math.round((Date.now() - skipSinceMap[instKey]) / 60000);
        // 满一个巡检轮次就登记（重启后也能立刻看见「现在谁收不掉」）；满 idleStuckNotifyMin 才算 stuck=true
        if (mins >= Math.max(1, IDLE_CHECK_MIN)) {
          stuckList.push({
            instKey, pid: inst.pid, port: iport, sinceMin: mins, stuck: !(IDLE_STUCK_MIN > 0) || mins >= IDLE_STUCK_MIN,
            blankable: IDLE_BLANK_AFTER_MIN > 0 && heartbeatSrc === 'watch-auto', reason: d.reason, at: Date.now(),
          });
        }
      }
    }
    writeIdleStuck(stuckList);
  }
  // 1030：被挡计时跨重启恢复。不恢复的话，看门狗每 30 分钟一轮、改配置也要重启，
  // 判据⑦（连续被挡满 idleBlankAfterMin 才放行）与 180 分钟卡住告警**可能永远数不满**——
  // 「重启后重新起算，天然保守」这句原注释对『关实例』成立，对『被挡计时』是反的。
  try {
    const seeded = readIdleStuck().skipSince || {};
    let n = 0, dropped = 0;
    for (const k of Object.keys(seeded)) {
      const raw = seeded[k];
      // 1102 E1：只接带 pid 归属的新形状。旧格式（裸数字）**一律不接**——它可能属于上一代实例，
      // 接了就正好复现「新实例首轮被挡 2226 分钟」那条 bug。丢掉的账最多重数一遍，不会误关。
      const obj = raw && typeof raw === 'object' ? raw : null;
      const t = obj ? Number(obj.since) : 0;
      const pid = obj ? Number(obj.pid) || 0 : 0;
      if (obj && t > 0 && pid > 0 && Date.now() - t <= 24 * 3600 * 1000) {
        skipSinceMap[k] = t;
        skipMetaMap[k] = { pid, createdAtMs: Number(obj.createdAtMs) || null };
        n++;
      } else if (raw !== undefined) {
        dropped++;
      }
    }
    if (n) idleWrite('[空闲回收] 被挡计时已从 auth-state/idle-stuck.json 恢复 ' + n + ' 个实例（跨重启继续计数，带 pid 归属）');
    if (dropped) idleWrite('[空闲回收] 被挡计时丢弃 ' + dropped + ' 条：旧格式没有 pid 归属或已超 24 小时（换过实例的账不继承）');
  } catch (e) { idleWrite('[空闲回收] ⚠ 恢复被挡计时失败（不影响本轮巡检）: ' + String(e.message).slice(0, 60)); }
  // 1014：启动后先扫一轮（5 秒后）——原实现要等满一个巡检周期才有第一行痕迹，
  //   排查「回收器到底在不在扫」的人因此只能干等 10 分钟，或者误判成没坏。
  setTimeout(() => { reapIdleInstances().catch((e) => log('[空闲回收] 首扫异常: ' + e.message.slice(0, 80))); }, 5000);
  // 每 IDLE_CHECK_MIN 分钟看一次（默认 10；关闭时机落在 IDLE_CLOSE_MIN ~ +IDLE_CHECK_MIN 之间）
  const idleTimer = setInterval(() => { reapIdleInstances().catch((e) => log('[空闲回收] 异常: ' + e.message.slice(0, 80))); }, Math.max(1, IDLE_CHECK_MIN) * 60 * 1000);
  if (idleTimer.unref) idleTimer.unref();
  // 启动横幅只报「开着没开、多久收」，配置项说明留在 AGENTS.md 与代码注释里（0914 用户反馈别在控制台占地方）
  log(IDLE_CLOSE_MIN > 0
    ? `[空闲回收] 已启用：每 ${IDLE_CHECK_MIN} 分钟巡检，连续空闲 ${IDLE_CLOSE_MIN} 分钟即关闭实例`
      + `（状态明细每 ${IDLE_NOTE_EVERY_MIN} 分钟落文件；连续被挡 ${IDLE_STUCK_MIN} 分钟报一次卡住告警`
      + (IDLE_BLANK_AFTER_MIN > 0 ? `；自动化留痕的活页面被挡满 ${IDLE_BLANK_AFTER_MIN} 分钟则先收页面不收实例〔判据⑦〕` : '；判据⑦未启用') + '）'
    : '[空闲回收] 未启用（config.json idleCloseMin=0）');
  // 一次性标记：本行之前的时间戳是 UTC（早 8 小时），之后是本地时间——排查旧记录时别被这 8 小时骗了
  idleFile('[空闲回收] 时间戳口径切换：本行起为本地时间（含时区偏移）；此前记录为 UTC，实际需 +8 小时');
} catch (e) { log('[空闲回收] 初始化失败（不影响发布）: ' + e.message.slice(0, 80)); }

server.listen(PORT, '127.0.0.1', () => {
  log(`授权管理器已启动: http://127.0.0.1:${PORT}`);
  log(`当前企业: ${store.loadEnterprises().active}`);
  // 0914：启动即探一次「预计到期」，免得首屏卡片显示「到期时间未知」（探测不阻塞启动）
  sessionExpiry.refresh(store.loadEnterprises().active);
});
