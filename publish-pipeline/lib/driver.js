// lib/driver.js —— Chrome 生命周期管理：探测端口→拉起→connectOverCDP→logger/截图
// 浏览器路径探测：复用 auth-manager/lib/browser-path.js（跨电脑通用：Edge 多路径 / Chrome / Chrome for Testing / PATH 上 chromium）
const { spawn } = require('child_process');
// 0924：execSync 统一走 exec-safe —— 本机进程树里「带管道抓输出」会 EBUSY(‑4082)，
// 原样调 execSync 会让 probe() 恒判「端口未就绪」、portOwnerMatches() 恒判 false
// （后者更危险：杀不掉异己实例却照样放行 ⇒ 本企业稿子可能发到别家账号）。
// exec-safe 先按原样调，仅在 EBUSY 时改用临时文件 fd 兜底，正常机器零行为变化。
const { execSync, execFileSync } = require('./exec-safe');
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('./atomic-write');
// 0922：watch 心跳的年龄闸要用与空闲回收器同一个 TTL。取值单一来源=lib/heartbeat.js（零依赖小文件），
//   别再在本文件里写死分钟数——那正是 0920 收口前的老毛病（同一常量散在三处、互相声称"已对齐"却无校验）。
const { HEARTBEAT_TTL_MS } = require('./heartbeat');

let playwright;
try { playwright = require('playwright'); }
catch (e1) {
  // 0907: fallback 改指工作空间根 node_modules；0920 把最后一级从 C 盘 binaries（本机以外不存在，
  // 抛的是 MODULE_NOT_FOUND 而不是「该装依赖」的提示）改指管线自己那份
  try { playwright = require(path.join(__dirname, '..', '..', 'node_modules', 'playwright')); }
  catch (e2) { playwright = require(path.join(__dirname, '..', 'node_modules', 'playwright')); }
}
const { chromium } = playwright;

// 浏览器路径探测（探测顺序见 auth-manager/lib/browser-path.js）
const browserPathModule = (() => {
  try { return require('../auth-manager/lib/browser-path'); }
  catch (e) {
    // 内联 fallback（万一 auth-manager 没被一起发布）——0905 与主逻辑对齐：彻底排除 Edge
    const CHROME_PATHS = [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/chrome-win64/chrome.exe'
    ];
    const detectOnPath = () => {
      try { return execSync('where chrome', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).split(/\r?\n/)[0]; }
      catch (e) { return null; }
    };
    return {
      resolveBrowserPath: (cfg) => {
        if (cfg.chromePath && fs.existsSync(cfg.chromePath)) return { path: cfg.chromePath, kind: 'chrome' };
        if (cfg.browser && fs.existsSync(cfg.browser) && !/msedge/i.test(cfg.browser)) return { path: cfg.browser, kind: 'chrome' };
        for (const p of CHROME_PATHS) if (fs.existsSync(p)) return { path: p, kind: 'chrome' };
        const onPath = detectOnPath();
        if (onPath && fs.existsSync(onPath)) return { path: onPath, kind: 'chrome' };
        return null;
      }
    };
  }
})();
const { resolveBrowserPath } = browserPathModule;

// ---------- 收尾兜底：只关「本进程自己拉起」的实例（1208 用户定）----------
// 背景：跑批脚本正常结束（工作时段刻意留实例复用）或中途抛异常/process.exit 时，
//   自己拉起的 Chrome 没有任何人负责关；空闲回收器只认「空闲 30 分钟」，而残留活页面
//   会永久挡住判据④ ⇒ 现场见过挂 200+ 小时的窗口。这里只记 ensureChrome **真正 spawn**
//   的那一次（复用已有实例不记），退出时按端口逐个优雅关闭，绝不碰别人/别的进程的实例。
// 三条边界：
//   ① 只认自己 spawn 的端口（LAUNCHED），复用别人的实例不记也不关；
//   ② keepOpenPort() 显式豁免（--keep-open、config 的回收例外）；
//   ③ 新鲜的 watch/watch-auto 心跳＝人正在看页面 → 不关（与 shouldRecycle 同一口径）。
const LAUNCHED = new Map();      // port(str) -> { port, profileDir, pid, ts }
const KEEP_OPEN = new Set();     // port(str)
let exitHooksInstalled = false;

function noteLaunched(port, profileDir, pid) {
  LAUNCHED.set(String(port), { port: String(port), profileDir, pid: pid || null, ts: Date.now() });
}
function keepOpenPort(port) { KEEP_OPEN.add(String(port)); }
function launchedInstances() { return [...LAUNCHED.values()]; }

function hasFreshWatch(profileDir) {
  const hb = readPublishing(profileDir);
  return !!(hb && (hb.src === 'watch' || hb.src === 'watch-auto')
    && typeof hb.ageMs === 'number' && hb.ageMs < PUBLISH_HEARTBEAT_TTL_MS);
}
function launchCleanupSkipReason(x) {
  if (KEEP_OPEN.has(x.port)) return '已显式 keep-open';
  if (hasFreshWatch(x.profileDir)) return 'watch 保活中（有人正在看页面）';
  return null;
}

// 正常/异常路径的异步收尾：逐个优雅关（Browser.close → 超时 taskkill 兜底）。
// 返回明细供日志/夹具断言；只处理仍属于本 profile 的端口。
async function recycleLaunched(log) {
  const out = [];
  for (const x of [...LAUNCHED.values()]) {
    if (!probe(x.port)) { LAUNCHED.delete(x.port); out.push({ port: x.port, skipped: 'gone' }); continue; }
    if (!portOwnerMatches(x.port, x.profileDir)) { LAUNCHED.delete(x.port); out.push({ port: x.port, skipped: 'foreign' }); continue; }
    const skip = launchCleanupSkipReason(x);
    if (skip) { out.push({ port: x.port, skipped: skip }); continue; }
    try {
      const r = await recycleInstance(x.port, log);
      out.push({ port: x.port, ...r });
    } catch (e) {
      out.push({ port: x.port, error: String((e && e.message) || e) });
    }
  }
  return out;
}

// 进程退出兜底：'exit' 监听器里只能同步，所以：先拉一个子进程走 Browser.close（给 Cookie
//   落盘时间），子进程失败/超时就 taskkill /F 兜底。只关 LAUNCHED 里的端口。
function cleanupLaunchedSync() {
  for (const x of [...LAUNCHED.values()]) {
    try {
      if (KEEP_OPEN.has(x.port)) { LAUNCHED.delete(x.port); continue; }
      if (!probe(x.port)) { LAUNCHED.delete(x.port); continue; }
      if (!portOwnerMatches(x.port, x.profileDir)) { LAUNCHED.delete(x.port); continue; }
      if (launchCleanupSkipReason(x)) { LAUNCHED.delete(x.port); continue; }
      let closed = false;
      try {
        execFileSync(process.execPath, [__filename, '--recycle-on-exit', String(x.port), String(x.profileDir)],
          { stdio: 'ignore', timeout: 8000 });
        closed = !probe(x.port);
      } catch (_) { /* 子进程起不来/超时 → 下面强杀 */ }
      if (!closed) killProcessOnPort(Number(x.port));
      clearPublishing(x.profileDir);
    } catch (_) { /* 兜底失败不能再把退出流程带崩 */ }
    LAUNCHED.delete(x.port);
  }
}

// 跑批脚本在启动前调一次：install 退出兜底（正常 return、抛异常、process.exit、Ctrl+C 都覆盖）。
function enableExitCleanup() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  process.on('exit', () => { cleanupLaunchedSync(); });
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    try { process.on(sig, () => { cleanupLaunchedSync(); process.exit(code); }); } catch (_) {}
  }
}

// 校验端口上的浏览器实例是否用本 profileDir 启动（多企业隔离）：
// 发布前必须确认挂在端口上的登录态属于当前企业——否则示例企业A的图文会发到example_client_a的账号上。
// netstat 拿 PID → PowerShell(UTF8) 拿命令行比对 user-data-dir（wmic 会把中文路径变乱码，不能用）
function portOwnerMatches(port, profileDir) {
  try {
    const out = execSync(`netstat -ano | findstr "LISTENING" | findstr ":${port} "`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    const line = out.trim().split(/\r?\n/)[0] || '';
    const pid = line.trim().split(/\s+/).pop();
    if (!pid || !/^\d+$/.test(pid)) return false;
    const cl = execSync(
      `powershell -NoProfile -Command "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine"`,
      { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }
    ).toLowerCase();
    // Chrome 会把 --user-data-dir 里的 / 规范化为 \，两种写法都比对。
    // 0903 修复：匹配后必须是路径边界（串尾/空格/引号），否则 "a/b" 会误匹配 "a/b-foreign" 这类前缀重叠路径
    const dirMatched = (dir) => {
      let i = cl.indexOf(dir);
      while (i !== -1) {
        const next = cl[i + dir.length];
        if (next === undefined || next === ' ' || next === '"') return true;
        i = cl.indexOf(dir, i + 1);
      }
      return false;
    };
    const wantFwd = String(profileDir).toLowerCase();
    const wantBack = wantFwd.replace(/\//g, '\\');
    return dirMatched(wantFwd) || dirMatched(wantBack);
  } catch (e) { return false; }
}

function killProcessOnPort(port) {
  try {
    const out = execSync(`netstat -ano | findstr "LISTENING" | findstr ":${port} "`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    const line = out.trim().split(/\r?\n/)[0] || '';
    const pid = line.trim().split(/\s+/).pop();
    if (pid && /^\d+$/.test(pid)) execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
  } catch (e) {}
  LAUNCHED.delete(String(port));
}

// 0915：按 profile 反查运行中的实例（读进程命令行的 --user-data-dir，走既有的 PS 脚本——
// 内联 PowerShell 转义 + GBK 管道会把中文 profile 路径弄乱，0914 踩过）。失败返回 null（不阻断）。
function findInstanceByProfile(profileDir) {
  try {
    const os = require('os');
    const out = path.join(os.tmpdir(), 'driver-prof-inst-' + process.pid + '.json');
    const ps1 = path.join(__dirname, '..', 'scripts', 'list-chrome-instances.ps1');
    execSync(`powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}" -OutFile "${out}"`, { stdio: ['pipe', 'pipe', 'ignore'] });
    const arr = JSON.parse(require('fs').readFileSync(out, 'utf8').replace(/^\uFEFF/, '').trim() || '[]');
    const want = String(profileDir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const hit = (Array.isArray(arr) ? arr : [arr]).find((x) =>
      String(x.udd || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === want);
    return hit ? { pid: hit.pid, port: String(hit.port) } : null;
  } catch (e) { return null; }
}

function ensureChrome(cfg, opts = {}) {
  const { port, profileDir } = cfg;
  const headless = opts.headless === true ? '--headless=new' : '';
  // 0905 窗口策略:发布/巡检实例启动即最小化(用户反馈别弹前台);授权流程不传此参,窗口必须可见(扫码/滑块)
  const startMinimized = opts.startMinimized === true ? '--start-minimized' : '';
  if (probe(port)) {
    // 多企业隔离校验：端口实例的 user-data-dir 必须是当前企业的 profile，否则杀掉重启
    if (portOwnerMatches(port, profileDir)) {
      return { wsUrl: `http://127.0.0.1:${port}` };
    }
    killProcessOnPort(port);
    sleepSync(1500);
    // 1029 C6：kill 后必须确认端口真的空了。旧实现只睡 1.5s 就继续，若仍被占用
    // （taskkill 被安全软件拦/进程僵死），后续 connect 会连到**别家的实例**，把稿发错账号。
    for (let i = 0; i < 5 && probe(port); i++) sleepSync(1000);
    if (probe(port)) {
      throw new Error(`端口 ${port} 被另一实例占用且无法关闭（profile 不匹配）；拒绝连接以免发到错误账号，请人工处理该进程`);
    }
  }
  // 最多两次：第二次前先清掉「同一 profile 挂在别的端口上的孤儿实例」。
  // 为什么需要（0915 端口改按企业×平台分配时的现场）：Chrome 对同一个 --user-data-dir 是单例，
  // 若这份 profile 还挂在旧端口上，新实例会被吞掉、端口永远起不来 —— 表现为「端口启动失败」但看不出原因。
  for (let attempt = 0; attempt < 2 && !probe(port); attempt++) {
    if (attempt === 1) {
      const orphan = findInstanceByProfile(profileDir);
      if (orphan && orphan.port !== String(port)) {
        // 只有发布/授权这类**必须用映射端口**的路径才会走到这里；它会关掉用户可能正开着的窗口，
        // 所以留一行人话日志（0915 端口改造后，改造前启动的实例就属于这种情况）。
        if (typeof opts.log === 'function') {
          opts.log(`  ⚠ 该 profile 的实例挂在旧端口 ${orphan.port}（现应为 ${port}）→ 关掉它并按映射端口重拉`);
        }
        try { execSync(`taskkill /F /T /PID ${orphan.pid}`, { stdio: 'ignore' }); } catch (e) {}
        sleepSync(1500);
      } else {
        break;   // 没有孤儿 → 重试也没意义，交给下面的报错
      }
    }
    const info = resolveBrowserPath({ browser: cfg.browser, chromePath: cfg.chromePath });
    if (!info) throw new Error('未找到 Edge 或 Chrome（请安装 Edge 或 Chrome for Testing，或把 chromium 加入 PATH）');
    const browser = info.path;
    const isEdge = info.kind === 'edge';
    // 0911：参数表里**不留空串**——旧版把 headless/startMinimized 的 '' 当占位塞进数组，
    // Chrome 对空参数的处理疑似解析成"当前工作目录"（表现为多出一个 file:///.../ 目录索引标签，
    // 用户反馈"弹平台浏览器时总会多开工作空间目录与 blank"）。反正空串无用，改成按需 push。
    // --disable-session-crashed-bubble：实例常被 taskkill，抑制"恢复上次会话"气泡/自动还原标签。
    const args = [
      '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-features=TranslateUI', '--disable-session-crashed-bubble',
      `--remote-debugging-port=${port}`, '--remote-allow-origins=*',
      `--user-data-dir=${profileDir}`, '--window-size=1440,2400',
      'about:blank'
    ];
    if (headless) args.push(headless);
    if (startMinimized) {
      args.push(startMinimized);
      // 0912 用户反馈 UI 平台（快手等）运行中仍会弹前台：--start-minimized 只管启动瞬间，
      // 页面激活（window.focus/文件选择等）即上屏。故启动即放到屏幕外待命（同头条桥接 -32000）；
      // 人机验证墙时由 helpers.restoreWindowOnScreen 拉回屏内（0905 窗口策略：仅验证场景可见）。
      args.push('--window-position=-32000,-32000');
    }
    if (!isEdge) args.unshift('--no-sandbox');   // 仅 Chrome for Testing 需要
    const child = spawn(browser, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
    // 1208 收尾兜底：只有走到 spawn 才算「本次进程自己拉起」，复用已有实例不记
    noteLaunched(port, profileDir, child.pid);
    // 等端口就绪（最多 20s）
    for (let i = 0; i < 20; i++) {
      if (probe(port)) break;
      sleepSync(1000);
    }
  }
  if (!probe(port)) throw new Error(`浏览器端口 ${port} 启动失败`);
  if (!portOwnerMatches(port, profileDir)) {
    throw new Error(`端口 ${port} 上起来的实例 user-data-dir 不是本企业 profile（${profileDir}）；拒绝复用`);
  }
  return { wsUrl: `http://127.0.0.1:${port}` };
}

// Atomics.wait 阻塞等待，不烧 CPU（原忙等在 ensureChrome 里最多空转 20s+，多进程同时拉起时加剧负载抖动）
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch (e) { const end = Date.now() + ms; while (Date.now() < end) {} }
}

function probe(port) {
  try {
    // --noproxy '*'：curl 会吃 http_proxy 环境变量，127.0.0.1 必须直连；stderr 吞掉避免等待期刷屏
    const r = execSync(`curl -fsSL --noproxy "*" --max-time 3 http://127.0.0.1:${port}/json/version`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    return JSON.parse(r).webSocketDebuggerUrl || true;
  } catch (e) { return false; }
}

// connectOverCDP 自愈重试（0903 修复：9237 冷启动/被杀窗口期首连 404 的根治手段）
//   - 404/ECONNREFUSED 都是「probe 与 connect 之间实例被杀或正在启动」的瞬态错误，重试即可吸收
//   - 端口彻底没了时调 ensureFn（由调用方传 ensureChrome 闭包）重新拉起再连
async function connect(port, opts = {}) {
  const { retries = 5, ensureFn = null, log = () => {} } = opts;
  let lastErr = null;
  for (let i = 0; i < retries; i++) {
    if (i > 0) {
      await new Promise(r => setTimeout(r, Math.min(600 * i, 2000)));
      if (!probe(port) && typeof ensureFn === 'function') {
        try { ensureFn(); } catch (e) { log(`  connect 自愈: 重新拉起浏览器失败 ${e.message.slice(0, 80)}`); }
      }
    }
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch (e) {
      lastErr = e;
      log(`  connectOverCDP 第${i + 1}/${retries}次失败（${String(e.message).split('\n')[0].slice(0, 80)}），稍后重试`);
    }
  }
  throw lastErr;
}

// ---------- 发布占用心跳（0903）----------
// 发布期间在 profile 下写 .publishing 心跳，授权中心巡检/快测见到就跳过该平台，
// 防止后台巡检 kill 或借用正在发布（含篇间休息）的 Chrome 实例——9237 交错失败的主因。
// TTL 15 分钟：单篇上限 480s + 篇间休息 2min，超时视为残留自动失效，不会永久挡住巡检。
// 0920 收口：TTL 与文件名都取自 lib/heartbeat.js（原来这里、idle-close.js、open-platform.js
//   各写了一份 15 分钟、注释互称"保持一致"却无校验）
const { HEARTBEAT_TTL_MS: PUBLISH_HEARTBEAT_TTL_MS, publishingFile } = require('./heartbeat');
// src 区分同一份心跳的两种用途（0918 新增）——**看板必须分得开**：
//   'publish' = index.js 真正在发布 → 看板「正在发布」
//   'watch'   = open-platform.js「给用户看页面」时的保活 → 看板「窗口保活」，不是发布
// 为什么必须分：0918 用户看到「明细已结束、上面还显示正在发布 11 分钟」——正是 watch 心跳被当成发布
// （写心跳的用途没变，只是加了标签）。旧文件是纯数字，读取时按 'publish' 兼容，不必迁移。
function markPublishing(profileDir, src = 'publish') {
  try { fs.mkdirSync(profileDir, { recursive: true }); writeJsonAtomic(publishingFile(profileDir), { ts: Date.now(), src }); }
  catch (e) {}
}
// 读心跳明细：{ts, src, mtimeMs, ageMs}；没有/读不动 → null（不抛）
function readPublishing(profileDir) {
  try {
    const st = fs.statSync(publishingFile(profileDir));
    let raw = '';
    try { raw = fs.readFileSync(publishingFile(profileDir), 'utf8').trim(); } catch (_) {}
    let ts = null, src = 'publish';
    if (raw.startsWith('{')) { try { const j = JSON.parse(raw); ts = Number(j.ts) || null; src = j.src || 'publish'; } catch (_) {} }
    else if (/^\d+$/.test(raw)) ts = Number(raw);        // 0918 前的旧格式
    // mtime 的精度可能比 Date.now() 略"未来"（同一毫秒内的写入）→ 夹到 0，别让页面显示「已 -1s」
    return { ts, src, mtimeMs: st.mtimeMs, ageMs: Math.max(0, Date.now() - st.mtimeMs) };
  } catch (e) { return null; }
}
function clearPublishing(profileDir) {
  try { fs.unlinkSync(publishingFile(profileDir)); } catch (e) {}
}
function isPublishing(profileDir) {
  try { return Date.now() - fs.statSync(publishingFile(profileDir)).mtimeMs < PUBLISH_HEARTBEAT_TTL_MS; }
  catch (e) { return false; }
}

// ---------- 失败现场定性（0903）----------
// 发布失败时区分「实例被杀/自崩」与「适配器层错误」，把 404 竞态悬案变成每次失败必有的死因记录：
//   down    = 端口无监听（实例进程消失：被巡检/授权杀掉，或浏览器自崩）
//   foreign = 端口有实例但 profile 不匹配（被别的企业/平台顶替）
//   healthy = 实例健在（错误出在适配器/页面层，与 Chrome 无关）
function instanceState(port, profileDir) {
  if (!probe(port)) return 'down';
  return portOwnerMatches(port, profileDir) ? 'healthy' : 'foreign';
}
function instanceStateLabel(s) {
  if (s === 'down') return '实例已消失（进程被杀或自崩，需查巡检/内存压力）';
  if (s === 'foreign') return '端口被其他实例顶替（profile 不匹配，疑似多角色抢端口）';
  return '实例健在（错误在适配器/页面层，与 Chrome 实例无关）';
}

function makeLogger(tag) {
  // ⚠ 0918 修：原来用 `new Date().toISOString().slice(11,19)` —— 那是 **UTC**，比本地时间早 8 小时，
  // 而 auth-manager.log 是本地时间。两边混读会算错时间线（0918 排查「实例为什么没被回收」时被绕过一次：
  // pipeline 日志写 09:59、事件流与台账写 17:59，看着像隔了 8 小时的两件事）。现统一本地 `[HH:MM:SS]`。
  const t = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  return (...a) => console.log(`[${t()}] [${tag}]`, ...a);
}

async function shot(page, outDir, name) {
  try {
    const p = path.join(outDir, `${name}_${Date.now()}.png`);
    await page.screenshot({ path: p, fullPage: true });
    return p;
  } catch (e) { return null; }
}

// ---------- 0921：平台级「跑完即关」----------
// 背景：实例按「企业×平台」各有一个，批内串行跑完 15 个平台就有 15 个实例常驻等 30 分钟空闲回收
//   （1208 前 index.js 收尾只在夜间可见模式关，工作时间只把窗口停到屏外；1208 已改为进程退出时
//   关掉「本次自己拉起」的全部实例，见本文件 LAUNCHED/enableExitCleanup）。--recycle 让某个平台在本批
//   最后一篇发完时立刻回收，峰值常驻从 N 降到 1。
// 判据为什么要单列成纯函数：关实例是会丢 Cookie、会打断人工操作的动作，判据必须能脱离 I/O 回归测试
//   （配套 scripts/test-recycle.js）。
//   enabled     --recycle 开关（0922 起由 config.json recycleDefault 默认开，见 index.js recycleFor）
//   usedByBatch 本批是否真用过这个端口（没用过就别动别人的实例）
//   watchSrc    open-platform.js 的保活心跳来源（'watch' = 有人正在这个实例上看页面/做授权）→ 绝不关
//   watchTs     心跳时间戳（ms）。0922 新增：watch 护栏原先**只看 src、不看年龄**——
//               open-platform.js 关窗后并不清 .publishing，于是一条残留 watch 心跳能让该平台**永久不可回收**。
//               身份证：0922 现场两家 weixin 的 .publishing 都是 src='watch'、时间戳停在 10:37/10:38，
//               而那两个进程早没了。同族的 lib/idle-close.js 判据③一直带这个年龄闸，此处补齐、且共用
//               lib/heartbeat.js 的同一个 TTL。超龄的心跳视为残留，按「没人在操作」继续走后面的判据。
//               watchTs 缺失（undefined/0）时**保守不关**——宁可不回收，也不关掉人正在看的窗口。
//   isLastUse   该「企业×平台」在本批是否已发完最后一篇（否则下一篇还得重拉一遍）
//   now         当前时刻（ms，测试注入用；缺省 Date.now()）
function shouldRecycle({ enabled, usedByBatch, isLastUse, watchSrc, watchTs, now }) {
  if (!enabled) return { recycle: false, reason: '未开启 --recycle' };
  if (!usedByBatch) return { recycle: false, reason: '本批未用过该实例' };
  let staleWatchMin = null;   // 非 null = watch 心跳已超龄（按残留处理），把这个事实带进下面的 reason
  // 1030：保活 src 现有两种——'watch'＝人工 --hold、'watch-auto'＝open-platform 不带 --hold 的一次性核查。
  // 批末回收对**两者都让路**（TTL 内不关），否则改了 src 就等于把「窗口正被人/脚本看着」的保护面缩了；
  // 区分二者的是空闲回收器的判据⑦（只有 watch-auto/publish 这类自动化留痕才会被自动收页面），不是这里。
  const WATCH_SRCS = ['watch', 'watch-auto'];
  if (WATCH_SRCS.includes(watchSrc)) {
    const who = watchSrc === 'watch-auto' ? '脚本核查窗口（watch-auto 保活' : '有人正在操作该实例（watch 保活';
    const t = now === undefined ? Date.now() : now;
    const ageMs = (typeof watchTs === 'number' && watchTs > 0) ? Math.max(0, t - watchTs) : null;
    if (ageMs === null) return { recycle: false, reason: who + '，无时间戳）→ 不关' };
    if (ageMs < HEARTBEAT_TTL_MS) {
      return { recycle: false, reason: who + `，${Math.round(ageMs / 60000)} 分钟前）→ 不关` };
    }
    staleWatchMin = Math.round(ageMs / 60000);
  }
  const tag = staleWatchMin === null ? '' : `（watch 心跳已超龄 ${staleWatchMin} 分钟，按残留处理）`;
  if (!isLastUse) return { recycle: false, reason: `该平台本批还有其它篇目未发${tag}` };
  return { recycle: true, reason: `该平台本批已发完${tag}` };
}

// 优雅关闭一个实例：CDP Browser.close → 轮询等端口消失（给 Chrome flush Cookie/LevelDB 的时间）→
//   超时才 taskkill /F 兜底。
// 为什么不能像旧收尾那样「close 完立刻 kill」：taskkill /F 是强杀，来不及把发布过程中平台刷新的
//   token/会话 Cookie 落盘；改成平台级回收后一晚要强杀 N 次（原先只在批末 1 次），风险被放大 N 倍。
//   graceMs 默认 8 秒（Chrome 正常退出实测 1~3 秒）。
async function recycleInstance(port, log, opts = {}) {
  const graceMs = opts.graceMs === undefined ? 8000 : opts.graceMs;
  let closed = false;
  try {
    const b = await connect(port, { retries: 1 });
    const c = b.contexts()[0];
    const pg = c.pages()[0] || await c.newPage();
    const session = await c.newCDPSession(pg);
    await session.send('Browser.close').catch(() => {});
    await session.detach().catch(() => {});
    closed = true;
  } catch (e) { /* 实例已死/连不上 → 交给下面的兜底 */ }
  const t0 = Date.now();
  const deadline = t0 + graceMs;
  while (Date.now() < deadline) {
    if (!probe(port)) { LAUNCHED.delete(String(port)); return { closed, killed: false, waitedMs: Date.now() - t0 }; }
    await new Promise(r => setTimeout(r, 300));
  }
  if (probe(port)) {
    killProcessOnPort(port);
    if (typeof log === 'function') log(`  ⚠ :${port} 优雅关闭超时 ${graceMs}ms，已强杀兜底（Cookie 可能未落盘）`);
    LAUNCHED.delete(String(port));
    return { closed, killed: true, waitedMs: Date.now() - t0 };
  }
  LAUNCHED.delete(String(port));
  return { closed, killed: false, waitedMs: Date.now() - t0 };
}

module.exports = { probe, ensureChrome, connect, makeLogger, shot, portOwnerMatches, killProcessOnPort, findInstanceByProfile, markPublishing, readPublishing, clearPublishing, isPublishing, instanceState, instanceStateLabel, shouldRecycle, recycleInstance, enableExitCleanup, keepOpenPort, recycleLaunched, launchedInstances, hasFreshWatch };

// 退出兜底的同步子进程入口：父进程 'exit' 里调起它，走与正常收尾同一条 Browser.close 路径。
// ⚠ 只有本文件被直接执行时才进入；require 本文件不会跑主流程（open-platform.js 的「require 即执行」教训）。
if (require.main === module && process.argv[2] === '--recycle-on-exit') {
  const port = Number(process.argv[3]);
  const profileDir = process.argv[4] || '';
  (async () => {
    if (!(port > 0) || !probe(port)) process.exit(0);
    if (profileDir && !portOwnerMatches(port, profileDir)) process.exit(0);
    await recycleInstance(port, () => {}, { graceMs: 3000 });
    process.exit(0);
  })().catch(() => process.exit(1));
}
