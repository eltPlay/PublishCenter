#!/usr/bin/env node
// open-platform.js —— 弹出「指定企业 / 指定平台」的后台浏览器窗口（人工核查发布结果用）
//
// 设计要点（为什么不是简单拼一条 chrome 命令）：
//   1) 端口与 profile 必须与发布管线同源（profiles/<企业>/<平台>），否则弹出来的是别的账号的登录态；
//   2) 用【WMI 创建进程】而不是直接 spawn：由 AI/短生命周期父进程直接拉起的 Chrome 会在父进程结束时
//      被一并回收（实测：同一条命令内 netstat 可见该端口、命令结束立刻消失），
//      而 WMI 创建的进程父级是 WMI 宿主，脱离调用方的任务对象 → 实测可跨命令长期存活。
//      这也是为什么授权中心（9876，常驻进程）拉起的实例能一直挂着。
//      —— 如果你在 cmd/PowerShell 里自己跑本脚本，两条路径都能存活；由 AI 跑则只有 WMI 这条路稳。
//   3) 中文 profile 路径经 WMI/PowerShell 传递实测无损（无乱码目录产生）。
//
// 用法:
//   node scripts/open-platform.js <企业> <平台> [<平台2> ...] [选项]
//   node scripts/open-platform.js --list [<企业>]          # 列平台/端口/授权状态/核查页
//   node scripts/open-platform.js <企业> --all            # 该企业全部平台（窗口很多，慎用）
//
// 选项:
//   --url <地址>     自定义落地页（仅单平台时有效）
//   --home           用平台首页，默认用「结果核查页」（内容管理/草稿箱）
//   --no-heartbeat   不写 .publishing 心跳（默认会写，防止 9876 巡检把页面导航掉）
//   --hold           常驻刷新心跳（每 5 分钟续期），Ctrl+C 退出；长时段人工核查用
//   --force          端口被别的实例占用时抢占（kill 后重启）
//                    默认不抢占：直接把标签页开在现有实例里，不杀实例、不丢对方会话
//                    （kill 会丢对方登录态：顺企等平台会话强绑定实例存活，见 AGENTS.md 防互杀）
//   --minimized      窗口最小化启动（默认正常显示）
//   --keep-foreign   端口上是别的企业的实例时，不抢占（默认会抢占重启成目标企业的，因为
//                    「打开别家实例里的页面」＝看到别家账号的文章，比开不出窗口更误导）
//
// 0915 增强（用户要「在工作空间的 Chrome 里查看各平台已发布文章」）：
//   ① 归属判定改用**进程命令行里的 --user-data-dir**（scripts/list-chrome-instances.ps1）——比
//      driver.portOwnerMatches 可靠：后者探测受限时会误报「未能确认」，实测把示例企业B的微博实例
//      当成示例企业A的复用了（uid 6811292122 是示例企业B，不是示例企业A）。
//   ② 实例是**无头启动**（--headless）时，默认**自动重启成有头**——否则复用后你看不到窗口
//      （config.json 全局 headless:true，公众号/CSDN/搜狐/百家号/头条等默认就是无头的）。
//   ③ 公众号落地后**自动跳草稿箱**（token 从页面取，别沿用旧 token）。
//   ④ 微博落地后**自动跳本账号主页**（uid 走页面内 /ajax/statuses/config?type=uid）。
//   ⚠ 抢占/重启前先看发布锁与 .publishing 心跳：正在发布中的实例一律不动（只开标签并告警）。
//
// 示例:
//   node scripts/open-platform.js 示例企业A weixin sohu toutiao
//   node scripts/open-platform.js 示例企业B kuaishou --url https://cp.kuaishou.com/article/manage/video
//   node scripts/open-platform.js --list
//
// 注意: 脚本不关闭窗口（只断开 CDP 连接），实例保持存活，后续发布管线可直接复用。
const path = require('path');
const fs = require('fs');
const os = require('os');
// 0924 修：本沙箱里「带管道的进程派生」一律 EBUSY（同 execSync 那次事故），
//   而本脚本两处 execFileSync('powershell') 恰好是「取实例清单」与「WMI 拉起」——
//   失败后退回管线方式，Chrome 会被短生命周期父进程回收（人工看不到窗口）。
//   ⇒ 改走 lib/exec-safe.js（原生优先、EBUSY 时切文件 fd 承接输出，语义不变）。
const { execFileSync } = require(path.join(__dirname, '..', 'lib', 'exec-safe'));
const driver = require(path.join(__dirname, '..', 'lib', 'driver'));
const publock = require(path.join(__dirname, '..', 'lib', 'publock'));
const store = require(path.join(__dirname, '..', 'auth-manager', 'store'));
const platforms = require(path.join(__dirname, '..', 'auth-manager', 'platforms'));
const ports = require(path.join(__dirname, '..', 'auth-manager', 'ports'));   // 0915: 端口唯一来源
const sessionState = require(path.join(__dirname, '..', 'lib', 'session-state'));   // 0915: 现场判定登录态是否依赖实例
// 0922 M0：经 wsroot.loadConfig() 读——本文件会拿 CFG.chromePath 去拉浏览器（见下方 launchDetached），
//   校正后副本拉的是自己的 chrome，而不是老工作空间那份。
const CFG = require(path.join(__dirname, '..', 'lib', 'wsroot')).loadConfig();
const { normalizeInstanceWindows, getWorkArea } = require(path.join(__dirname, '..', 'lib', 'win-window'));   // 0915: Win32 级归位兜底

// ---------- 结果核查页（发布后看内容/草稿/审核状态的页面）：数据表在 scripts/backend-urls.js ----------
// 为什么抽出去：那张表有两个消费者（本 CLI 与 scripts/verify-backend-urls.js）；留在本文件里会导致
// require 它时**顺带执行 CLI 主流程**（0915 实测：verify 脚本一跑就打印 open-platform 的用法错误）。
const { BACKEND_URL } = require(require('path').join(__dirname, 'backend-urls.js'));


// 「先现场判定再决定是否抢占/重启」的平台。顺企（0915 实测订正）：登录态其实是**持久 Cookie**
// （uid + user_token 各 7 天），实例没在运行时重新拉起也直接是登录态——「杀实例=掉线」是旧误记。
// 0915 用户定「让代码自己判断吧」：不再靠人工复查，名单里的平台在动手前用 lib/session-state.js
// **读一次该实例的 Cookie**（判为持久 Cookie 就照常杀旧实例重启；判不了/缺 token 才只开标签）。
const MEMORY_SESSION = new Set(['shunqi']);

// 落地后再跳一步的解析器（拿现取参数，别硬编码 token/uid）
const POST_OPEN = {
  // 公众号：草稿箱（也是人工群发前要看的页）。token 每会话不同，从当前页取。
  // 0921：home 页的页面 session 过期时会停在「请重新登录」页（Cookie 登录态其实还在），
  // 人工流程就是点一下「重新登录」→ 微信用保留的 Cookie 免扫码登回后台。这里把这一步自动化：
  // 检测到该页就跳登录页并轮询等自动续登（Cookie 有效时微信会自己跳回后台带上 token）。
  weixin: async (page, log) => {
    const grabToken = () => page.evaluate(() => {
      const u = location.href.match(/[?&]token=(\d+)/);
      if (u) return u[1];
      const m = (document.documentElement.innerHTML.match(/token["'\s:=]+(\d{6,})/) || [])[1];
      return m || (window.wx && wx.commonData && wx.commonData.data && wx.commonData.data.t) || '';
    });
    let token = await grabToken().catch(() => '');
    if (!token) {
      const txt = await page.evaluate(() => (document.body && document.body.innerText) || '').catch(() => '');
      if (txt.includes('请重新登录')) {
        log('  → 检测到「请重新登录」页（页面 session 过期、Cookie 登录态还在）→ 自动跳登录页续登…');
        await page.goto('https://mp.weixin.qq.com/', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        for (let i = 0; i < 10 && !token; i++) {   // Cookie 有效时微信自动登录并跳回后台；最多等 20s
          await sleep(2000);
          token = await grabToken().catch(() => '');
        }
        if (token) log('  → 已自动续登（免扫码）；若这里没续上，窗口已停在登录页，扫一下码即可');
      }
    }
    if (!token) { log('  ⚠ 没取到 token（页面可能还在 Loading 或需扫码），草稿箱需手动点左侧「草稿箱」'); return; }
    const url = 'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_list&type=77&action=list_card&token=' + token + '&lang=zh_CN';
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(5000);
    log('  → 已跳到草稿箱（发表记录：把 list_card 换成 appmsgpublish?sub=list）');
  },
  // 微博：没有后台列表，看自己的已发布＝本账号主页；uid 用站点自己的接口取
  weibo: async (page, log) => {
    const uid = await page.evaluate(async () => {
      try { const r = await fetch('/ajax/statuses/config?type=uid', { credentials: 'include' }); const j = await r.json(); return (j && j.data) || ''; }
      catch (e) { return ''; }
    }).catch(() => '');
    if (!uid) { log('  ⚠ 没取到 uid（未登录？），留在首页自己点「我的主页」'); return; }
    await page.goto('https://weibo.com/u/' + uid, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(5000);
    log('  → 已跳到本账号主页 uid=' + uid);
  },
};

// 0920：取自 lib/heartbeat.js（原来这里手抄一份 15，与 driver/idle-close 三处各写各的）
const { HEARTBEAT_TTL_MIN } = require('../lib/heartbeat');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 参数解析 ----------
const argv = process.argv.slice(2);
const opt = {
  list: argv.includes('--list'),
  all: argv.includes('--all'),
  home: argv.includes('--home'),
  noHeartbeat: argv.includes('--no-heartbeat'),
  hold: argv.includes('--hold'),
  force: argv.includes('--force'),
  minimized: argv.includes('--minimized'),
  keepForeign: argv.includes('--keep-foreign'),
  url: argv.includes('--url') ? argv[argv.indexOf('--url') + 1] : null,
};
const positional = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--url');

const entFile = store.loadEnterprises();
const knownEnts = entFile.list || [];
const knownPlats = Object.keys(platforms);

// 企业解析：位置参数第一个若是企业名 → 取之；否则回退 active 企业（并提示）
let ent = null;
if (positional.length && knownEnts.includes(positional[0])) {
  ent = positional.shift();
} else if (positional.length && knownPlats.includes(positional[0])) {
  ent = entFile.active;   // 第一个参数是平台名 → 按 active 企业处理
  console.log(`⚠ 未指定企业，使用当前 active 企业「${ent}」`);
} else {
  ent = entFile.active;
}
if (!ent) { console.error('✗ 没有可用企业，请先在 9876 添加企业'); process.exit(1); }
if (!knownEnts.includes(ent)) {
  console.error(`✗ 企业「${ent}」不存在。可选：${knownEnts.join(' / ')}`);
  process.exit(1);
}

// 平台解析
let targets = positional;
if (opt.all) targets = knownPlats.slice();
if (!opt.list && !targets.length) {
  console.error('✗ 未指定平台。用法: node scripts/open-platform.js <企业> <平台...>');
  console.error(`  可选平台: ${knownPlats.join(' / ')}`);
  process.exit(1);
}
const unknown = targets.filter((t) => !platforms[t]);
if (unknown.length) {
  console.error(`✗ 未知平台: ${unknown.join(', ')}（可选：${knownPlats.join(' / ')}）`);
  process.exit(1);
}
if (opt.url && targets.length > 1) {
  console.error('✗ --url 只能用于单个平台，请一次只指定一个平台');
  process.exit(1);
}

const st = store.loadState(ent);
const statusOf = (p) => (st[p] && st[p].status) || 'unauthorized';
// 返回 { url, note(含未实测标注), warn(是否需要提醒 404 兜底) }
const targetUrl = (p, pf) => {
  if (opt.url) return { url: opt.url, note: '自定义地址', warn: false };
  if (opt.home) return { url: pf.homeUrl, note: '平台首页', warn: false };
  const b = BACKEND_URL[p];
  if (b) return { url: b.url, note: b.note + (b.verified ? '' : ''), warn: !b.verified };
  return { url: pf.homeUrl, note: '平台首页（核查页未收录·未实测）', warn: true };
};

// ---------- 实例归属 / 无头判定 ----------
// 为什么不用 driver.portOwnerMatches：它探测受限时会返回 false 并提示「未能确认」，实测把示例企业B的微博实例
// 当成示例企业A的复用了（页面里 /ajax/statuses/config?type=uid 返回 6811292122=示例企业B）。进程命令行里的
// --user-data-dir 是权威答案，所以走 scripts/list-chrome-instances.ps1（ASCII 源码 + UTF-8 JSON 落盘，
// 内联 PowerShell 转义 + GBK 管道会把中文 profile 路径弄乱并静默返回空——0914 踩过）。
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
function listChromeInstances() {
  const out = path.join(os.tmpdir(), 'open-platform-inst-' + process.pid + '.json');
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(__dirname, 'list-chrome-instances.ps1'), '-OutFile', out], { encoding: 'utf8', timeout: 30000 });
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  } catch (e) {
    console.log('  ⚠ 取实例清单失败（' + String(e.message).split('\n')[0].slice(0, 60) + '）→ 归属/无头判定跳过');
    return null;
  }
}

// ---------- WMI 脱离进程树启动 ----------
// 参数与 lib/driver.js 的 ensureChrome 保持一致（同样的端口/profile/窗口尺寸），
// 这样拉起来的实例对发布管线来说与它自己拉起的完全等价，后续可直接复用。
function launchDetached(port, profileDir, minimized) {
  const chrome = String(CFG.chromePath || '').replace(/\//g, '\\');
  const cl = [
    `"${chrome}"`,
    '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-features=TranslateUI', '--disable-session-crashed-bubble',
    minimized ? '--start-minimized' : '',
    `--remote-debugging-port=${port}`, '--remote-allow-origins=*',
    `--user-data-dir="${profileDir}"`, '--window-size=1440,2400',
    'about:blank',
  ].filter(Boolean).join(' ');
  // 单引号字符串里反斜杠为字面量，适合 Windows 路径；中文经 Node→PowerShell 的 UTF-16 参数传递无损
  const ps = `$r=([wmiclass]'Win32_Process').Create('${cl.replace(/'/g, "''")}'); `
    + `if($r.ReturnValue -ne 0){ Write-Error ('Win32_Process.Create failed, ReturnValue=' + $r.ReturnValue); exit 1 }`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 25000 });
}

// ---------- --list ----------
if (opt.list) {
  console.log(`\n企业「${ent}」平台一览（active 企业=${entFile.active}）\n`);
  console.log('平台标识'.padEnd(14) + '名称'.padEnd(12) + '端口'.padEnd(7) + '授权'.padEnd(14) + '结果核查页');
  console.log('-'.repeat(100));
  for (const [k, pf] of Object.entries(platforms)) {
    const s = statusOf(k);
    const b = targetUrl(k, pf);
    const ok = BACKEND_URL[k] && BACKEND_URL[k].verified ? '✓' : '⚠';
    console.log(
      k.padEnd(14) + String(pf.label || '').padEnd(12) + String(ports.portFor(ent, k) || '-').padEnd(7)
      + s.padEnd(14) + ok + ' ' + b.note
    );
  }
  console.log('\n✓ = 后台管理地址已实测；⚠ = 未实测（打开后 404/跳首页就用 --url 指定并把它改成 verified:true）');
  console.log(`\n用法: node scripts/open-platform.js ${ent} <平台标识...>`);
  process.exit(0);
}

// ---------- 窗口拉回屏内 ----------
// 用户要的是「打开就能看」：复用到的实例可能是最小化（--start-minimized）或屏外待命（-32000,-32000），
// 光 bringToFront 不会解除最小化。CDP setWindowBounds 必须**两步**（先恢复 normal 再设位置）、
// 参数必须**嵌套 bounds:{}**（扁平传法直接 Invalid parameters）——0912 实测两个坑。
// 0915 补第三种「看不见」：位置没毛病但**窗口比屏还大**（启动参数写的是 --window-size=1440,2400，
// Chrome 夹到 ~1100 高仍高过 1080 的屏，下边缘连同边框一起在屏幕外、拖不动也看不全）。判据用
// 主屏工作区实测值，只对"装不下"的窗口缩到 1280x960（装得下的窗口一律不动，免得踩掉用户自己调的大小）。
async function ensureWindowOnScreen(page) {
  try {
    const cdp = await page.context().newCDPSession(page);
    let { windowId, bounds } = await cdp.send('Browser.getWindowForTarget');
    const wa = await getWorkArea();
    const off = bounds.left < -1000 || bounds.top < -1000;
    const tooBig = !!wa && (bounds.width > wa.w || bounds.height > wa.h + 40);
    if (bounds.windowState === 'minimized' || off || tooBig) {
      if (bounds.windowState !== 'normal') {
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      }
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: 80, top: 80, width: 1280, height: 960, windowState: 'normal' } });
      ({ bounds } = await cdp.send('Browser.getWindowForTarget'));
      console.log(`  → 窗口原为最小化/屏外/装不下${tooBig && !off ? '（比工作区还大）' : ''}，已归位 ` + JSON.stringify(bounds));
    }
    return bounds;
  } catch (e) { return null; }
}

// ---------- 主流程 ----------
(async () => {
  const done = [];
  const instances = listChromeInstances();   // 归属/无头判定用（一次取全，循环内查表）
  for (const pname of targets) {
    const pf = platforms[pname];
    // 0915：端口 = 平台基址 + 企业偏移（auth-manager/ports.js 是唯一来源）——
    // 端口现在唯一标识 (企业, 平台)，所以「端口上有实例」＝就是本企业本平台的实例。
    const port = ports.portFor(ent, pname);
    const profileDir = store.profileDir(ent, pname);
    // 0915 端口改造的迁移遗留：本企业本平台可能有个实例还停在**老端口**上（映射改过之后没重启它）。
    // 这时若按新端口去拉起，会撞 Chrome 的「同一 user-data-dir 单例」——第二个进程的调试端口不生效，
    // 而 driver 的兜底是**杀掉那个老实例**，等于把用户正开着的窗口（如公众号草稿箱）关掉。
    // 故这里先按 profile 找同企业同平台的老实例，找到就**就地复用它实际监听的端口**，不重启、不换端口。
    const legacy = instances && instances.find((i) => normPath(i.udd) === normPath(profileDir) && String(i.port) !== String(port));
    const usePort = legacy ? Number(legacy.port) : port;
    console.log(`\n=== [${pf.label}] :${usePort} ===`);
    if (legacy) console.log(`  ⚠ 该企业该平台的老实例停在 :${usePort}（现映射为 :${port}，0915 端口改造前启动的）→ 本次就地复用它（换端口重启会关掉你正在看的窗口）`);
    console.log(`  profile : ${profileDir}`);
    const tgt = targetUrl(pname, pf);
    console.log(`  落地页  : ${tgt.url}`);
    console.log(`  说明    : ${tgt.note}${tgt.warn ? ' ⚠ 若 404/跳首页，用 --url 指定正确地址' : ''}`);
    console.log(`  授权状态: ${statusOf(pname)}`);

    // 0910：发布锁感知——该平台正被发布任务占用时不弹核查页（会在在跑的适配器页面里开标签
    // + goto 核查页 + bringToFront，干扰正在进行的发布）。--force 视为「确认无发布在跑」，仍放行。
    const lk = publock.peek(ent, pname);
    if (lk.locked && !opt.force) {
      const h = lk.holder || {};
      console.log(`  ⏳ ${ent}/${pname} 正被发布任务占用（${h.source || '?'} pid=${h.pid || '?'}${h.title ? ' 「' + h.title + '」' : ''}），跳过以免干扰发布；确认无发布在跑可加 --force 强开`);
      done.push({ pname, port, result: 'skipped: 发布锁占用中' });
      continue;
    }

    // 0915：重启判定**必须在写心跳之前**做（否则 isPublishing 恒为真、永远不重启——0915 首次实现就
    // 踩了这个自伤 bug）。忙碌信号以**发布锁**为权威（全链路共用，见 AGENTS.md 并发隔离节）；心跳只
    // 用来提示「本平台近 15 分钟内有过活动」，不作为拦重启的硬条件（我们自己就看这个页时也会写它）。
    const preHeartbeat = driver.isPublishing(profileDir);
    if (instances) {
      const inst = instances.find((i) => String(i.port) === String(port));
      if (inst) {
        const ours = normPath(inst.udd) === normPath(profileDir);
        let why = null;
        // 0915 起端口唯一标识 (企业, 平台)：端口上出现别的 profile 只可能是迁移前拉起的残留实例
        if (!ours) why = '端口上是别的 profile 的实例（' + String(inst.udd).split(/[\\/]/).slice(-2).join('/') + '，迁移前的残留）';
        else if (inst.headless && !opt.minimized) why = '现有实例是无头启动（--headless，没有 OS 窗口）';
        if (why) {
          // 0915：保守名单平台（顺企）**现场读一次实例 Cookie** 再决定能不能重启——
          // 登录态由持久 Cookie 承载（uid/user_token）时重启不掉线，就该按普通平台处理；
          // 读不到/缺 cookie/会话级则保守（只开标签，要重启得 --force）。
          let conservative = MEMORY_SESSION.has(pname);
          let whyConservative = '现场判定未通过（不是持久 Cookie）';
          if (conservative) {
            const st = await sessionState.probe(usePort, pname, { httpMs: 2000 }).catch(() => ({ ok: null, reason: '探测异常' }));
            if (st.ok === true) { conservative = false; console.log('  → 现场判定：' + st.reason + '（可安全重启）'); }
            else whyConservative = st.reason;
          }
          if (!ours && opt.keepForeign) {
            console.log('  ⚠ ' + why + '；--keep-foreign 已指定保留 → 只开标签页，请自行核对账号');
          } else if (conservative && !opt.force) {
            console.log('  ⚠ ' + why + '；' + pname + ' 保守不重启（' + whyConservative + '）→ 默认只开标签，加 --force 才重启');
          } else {
            console.log('  → ' + why + ' → 杀掉重启成目标企业的有头实例' + (preHeartbeat ? '（提示：本平台近 15 分钟有活动记录，若非发布中可忽略）' : ''));
            driver.killProcessOnPort(usePort);
            await sleep(2000);
          }
        } else if (inst.headless && opt.minimized) {
          console.log('  → 现有实例无头（--minimized 已指定，不重启；要看窗口就去掉 --minimized）');
        }
      }
    }

    // 心跳：让 9876 空闲回收/巡检避让本平台（别把我们正在看的窗口关掉/导航走）。TTL 15 分钟自动失效。
    if (!opt.noHeartbeat) {
      // 0918：这是**保活**不是发布——看板据此显示「窗口保活」。
      // 1030 再分一层：不带 --hold＝**脚本一次性核查**（用完就该被回收器收掉），写 'watch-auto'，
      // 空闲回收器的判据⑦ 只认这一类（活页面被挡满 idleBlankAfterMin 分钟 ⇒ 收页面不收实例）；
      // 带 --hold＝人明确要求长时段挂着，写 'watch'，判据⑦ 永不 blank 它。
      const hbSrc = opt.hold ? 'watch' : 'watch-auto';
      driver.markPublishing(profileDir, hbSrc);
      console.log(`  → 已写 .publishing 心跳（保活标记 ${hbSrc}，防空闲回收顶掉页面，${HEARTBEAT_TTL_MIN} 分钟自动失效`
        + (opt.hold ? '' : '；不带 --hold ⇒ 被挡满 config.idleBlankAfterMin 分钟后回收器会自动收页面'));
    }

    // 存活判断直接用 CDP 连接试一次：比 curl/端口探测更准（shell 探测在受限环境/系统代理下会误报）
    const launch = () => driver.ensureChrome({ port: usePort, profileDir }, { headless: false, startMinimized: opt.minimized });
    let browser = null;
    try { browser = await driver.connect(usePort, { retries: 1 }); } catch (_) { browser = null; }

    let mode = 'opened';
    if (browser) {
      mode = 'reused';
      if (driver.portOwnerMatches(usePort, profileDir)) {
        console.log('  → 端口已有本企业本平台的实例，直接复用（不重启、不新开 Chrome）');
      } else if (opt.force) {
        console.log('  → 端口被其他实例占用，--force 抢占（kill 后重启）');
        driver.killProcessOnPort(usePort);
        await sleep(2000);
        browser = null;
        mode = 'opened';
      } else {
        console.log('  ⚠ 未能确认该实例属于本企业（可能归属探测受限，也可能是别的企业/平台的实例）');
        console.log('    → 不杀实例，直接把标签页开在这个浏览器里。请核对窗口右上角账号名是否为目标企业；');
        console.log('      若不是，关掉窗口后加 --force 重新拉（--force 会 kill 占用者，对方需重新登录）。');
      }
    }

    if (!browser) {
      try {
        launchDetached(usePort, profileDir, opt.minimized);
        console.log('  → 已拉起新实例（WMI 脱离进程树，窗口不会被回收）');
      } catch (e) {
        console.log('  ⚠ WMI 拉起失败（' + String(e.message).split('\n')[0].slice(0, 60) + '），退回管线方式');
        launch();
      }
    }

    try {
      if (!browser) {
        // 等 WMI 刚拉起的实例就绪（最多 20s）。这里必须用 retries:1 且不传 ensureFn ——
        // driver.connect 的自愈重试在探测失败时会调 ensureFn，那会把实例再拉一份（多一个窗口）。
        for (let i = 0; i < 20 && !browser; i++) {
          await sleep(1000);
          try { browser = await driver.connect(usePort, { retries: 1 }); } catch (_) { browser = null; }
        }
        if (!browser) browser = await driver.connect(usePort, { ensureFn: launch, log: (m) => console.log('  ' + m) });
      }
      const ctx = browser.contexts()[0];
      const pages = ctx.pages();
      // 已有同地址页 → 直接前置，不重复开标签；否则优先复用空白标签
      const same = pages.find((p) => p.url().split('#')[0] === tgt.url.split('#')[0]);
      const page = same || pages.find((p) => p.url().startsWith('about:blank')) || (await ctx.newPage());
      if (same) {
        console.log('  → 该地址已打开，前置窗口');
      } else {
        await page.goto(tgt.url, { waitUntil: 'domcontentloaded', timeout: 60000 })
          .catch((e) => console.log('  goto 警告: ' + String(e.message).split('\n')[0].slice(0, 90)));
      }
      if (!opt.minimized) {
        // 顺序有讲究（0915 实测）：**先 OS 层再 CDP 层**。
        // OS 层（Win32）负责"让窗口从看不见变成看得见"——它管得到 CDP 够不到的那些窗口（实例里被
        // profile 记成屏外/最小化的旧停靠窗，实测微博授权窗落在 -1410 就是这类）。
        // 但 Win32 SetWindowPos 设的**尺寸**会被 Chrome 用它记住的窗口尺寸覆盖回去（实测：设 960 高，
        // 读回来还是 1100 高）；而 CDP 设的几何 Chrome 认。所以最后一步必须是 CDP，保证最终几何正确。
        await normalizeInstanceWindows(usePort, (m) => console.log('  ' + m)).catch(() => {});
        await ensureWindowOnScreen(page);
      }
      await page.bringToFront().catch(() => {});
      // 0911（用户反馈"每次弹平台浏览器都会多开工作空间目录 + blank 标签"）：
      // 已核验启动命令行里只有一个 about:blank、且全仓无 file:// 相关代码 —— 这些杂标签是
      // **Chrome 从该 profile 上次会话恢复出来的**（实例常被 taskkill，Chrome 记为待恢复会话）。
      // 修法：开完目标页后，把这些空白页/本地目录页关掉（绝不动目标页与其它真实平台页）。
      try {
        const junk = ctx.pages().filter((q) => q !== page && (q.url() === 'about:blank' || q.url().startsWith('file://')));
        for (const j of junk) { await j.close().catch(() => {}); }
        if (junk.length) console.log(`  → 已清掉 ${junk.length} 个会话恢复带出的杂标签（blank / file:// 目录）`);
      } catch (_) {}
      let title = '';
      try { title = await page.title(); } catch (_) {}
      // 0915：落地后再跳一步（公众号→草稿箱、微博→本账号主页；参数现取，别硬编码）
      const post = POST_OPEN[pname];
      if (post && !opt.url) {
        try { await post(page, (m) => console.log(m)); } catch (e) { console.log('  ⚠ 二次跳转失败：' + String(e.message).slice(0, 80)); }
        try { title = await page.title(); } catch (_) {}
      }
      console.log(`  ✅ ${mode === 'reused' ? '已复用' : '已打开'}: ${page.url()}`);
      console.log(`     页面标题: ${String(title).slice(0, 60)}`);
      done.push({ pname, port: usePort, result: mode, url: page.url(), title });
    } catch (e) {
      console.log('  ✗ 失败: ' + String(e.message).split('\n')[0].slice(0, 140));
      done.push({ pname, port: usePort, result: 'failed: ' + String(e.message).split('\n')[0].slice(0, 80) });
    }
    // 不调 browser.close()：connectOverCDP 的 browser.close() 会关掉 Chrome 进程。
    // 脚本结束时 CDP 连接随进程断开，Chrome 实例继续存活。
  }

  const okList = done.filter((d) => d.result === 'opened' || d.result === 'reused');
  console.log(`\n完成：${okList.length}/${targets.length} 个窗口就绪（窗口保持打开，未关闭）。`);
  for (const d of done) {
    console.log(`  ${d.result === 'opened' || d.result === 'reused' ? '✅' : '✗'} ${d.pname} :${d.port}  ${d.result}`);
  }

  if (opt.hold) {
    const mins = 5;
    console.log(`\n--hold 已启用：每 ${mins} 分钟刷新一次心跳，Ctrl+C 退出（窗口不受影响）。`);
    setInterval(() => {
      for (const pname of targets) {
        try { driver.markPublishing(store.profileDir(ent, pname), 'watch'); } catch (_) {}
      }
      console.log(`[${new Date().toISOString().slice(11, 19)}] 心跳已续期（${targets.length} 个平台）`);
    }, mins * 60 * 1000);
    return;   // 不退出进程
  }
  process.exit(0);
})();

// ⚠ 本文件是 CLI：require 它会**直接执行主流程**（没带平台参数就打印用法并退出）。
// 想复用「结果核查页地址表」请 require scripts/backend-urls.js（表已抽到那里，正是为了避开这个坑）。
