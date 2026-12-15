#!/usr/bin/env node
/**
 * sites/official-site/browser-login.js —— 人工代过验证码的登录方式
 *
 * 为什么存在：站点登录要「手机号+密码+图形验证码」，验证码是 4 位**数字+字母**的扭曲彩图
 * （0914 实测：按纯数字读连错 5 张），且同一会话只认最后取的那张码。所以消费级做法——
 * 弹出可见窗口、脚本代填账号密码，**人只输一次验证码**；登录成功后把浏览器 Cookie（含 HttpOnly）
 * 交给 lib/session.js 落盘，之后发文全走 HTTP（不需要浏览器、不需要验证码）。
 *
 * 用法:
 *   node sites/official-site/browser-login.js [--wait 900] [--export-only]
 * 产物: publish-pipeline/out/official_site/cookies.json（publish.js 直接复用）
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SITE_DIR = __dirname;
const PIPE = path.resolve(SITE_DIR, '..', '..');
const ROOT = path.resolve(PIPE, '..');
const CFG = JSON.parse(fs.readFileSync(path.join(SITE_DIR, 'config.json'), 'utf8'));
const { createSession } = require(path.join(SITE_DIR, 'lib', 'session.js'));
const PW = require(path.join(PIPE, 'node_modules', 'playwright'));

const abs = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[browser-login]', ...a);

const argv = process.argv.slice(2);
const argOf = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const WAIT_S = parseInt(argOf('--wait', '900'), 10);
const EXPORT_ONLY = argv.includes('--export-only');

// 0922 M1：站点 config 里的 port 是**基号**（9255），加 band 才是本空间的真实端口——副本里是 10255。
//   不加 band，副本的官网链路会去连**老空间**那个浏览器实例（连不上，或者更糟：连上别人的）。
const PORT = Number(CFG.port) + require('../../auth-manager/ports').band();
const session = createSession({ cfg: CFG, root: ROOT, log });

function portAlive() {
  return new Promise((resolve) => {
    const http = require('http');
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/json/version', timeout: 1500 }, (res) => { res.resume(); resolve(true); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function launchChrome() {
  const chrome = abs(CFG.chromePath);
  const args = [
    '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + abs(CFG.profileDir),
    '--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble',
    '--disable-features=Translate,OptimizationHints',
    '--window-size=1280,900', '--window-position=80,40',
    CFG.loginUrl,
  ];
  const cmdLine = '"' + chrome + '" ' + args.map((a) => (a.includes(' ') ? '"' + a + '"' : a)).join(' ');
  const ps = "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='" +
    cmdLine.replace(/'/g, "''") + "';CurrentDirectory='" + path.dirname(chrome).replace(/'/g, "''") + "'} | Select-Object -ExpandProperty ReturnValue";
  log('拉起浏览器 rx=' + execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim());
}

const isLoginPage = (u) => /\/login\//i.test(u || '') || /AdminLogin/i.test(u || '');

(async () => {
  if (!(await portAlive())) launchChrome();
  for (let i = 0; i < 30; i++) { await sleep(1000); if (await portAlive()) break; }
  const browser = await PW.chromium.connectOverCDP('http://127.0.0.1:' + PORT);
  const ctx = browser.contexts()[0];
  const pages = ctx.pages().filter((p) => !/^devtools:/.test(p.url()));
  const page = pages.find((p) => /cqstream|example/i.test(p.url())) || pages[0] || (await ctx.newPage());
  await page.bringToFront().catch(() => {});
  log('当前页面: ' + page.url());

  if (!EXPORT_ONLY && isLoginPage(page.url())) {
    await page.fill('#username', CFG.account).catch(() => {});
    await page.fill('#pwd', CFG.password).catch(() => {});
    await page.focus('#checkImgCode').catch(() => {});
    log('已代填账号密码，请在窗口里输入「图形验证码」后点登录（图看不清就点「换一张」）');
  } else if (!EXPORT_ONLY) {
    log('页面看起来不是登录页，若未登录请手动打开: ' + CFG.loginUrl);
  }

  log('等待登录完成，最多 ' + WAIT_S + ' 秒…');
  let ok = false;
  let target = page;
  for (let i = 0; i < WAIT_S; i++) {
    await sleep(1000);
    const cur = ctx.pages().filter((p) => !/^devtools:/.test(p.url()));
    target = cur.find((p) => /ac\.hz\.cqstream/.test(p.url())) || cur[0] || target;
    const url = target ? target.url() : '';
    const cookies = await ctx.cookies().catch(() => []);
    const hasAc = cookies.some((c) => c.name === 'acUser' && c.value);
    if (hasAc && !isLoginPage(url)) { ok = true; log('检测到登录成功：' + url); break; }
    if (i % 15 === 0 && i) log('…仍在等待（' + i + 's）');
  }
  if (!ok) { log('❌ 等待超时，未检测到登录态'); process.exit(3); }

  const all = await ctx.cookies();
  const ua = await target.evaluate(() => navigator.userAgent).catch(() => null);
  const n = session.importCookies(all, ua);
  log('已导出 ' + n + ' 个 Cookie -> ' + session.JAR_FILE);
  log('下一步: node sites/official-site/publish.js check');
  process.exit(0);
})().catch((e) => { console.error('FAIL ' + e.message); process.exit(1); });
