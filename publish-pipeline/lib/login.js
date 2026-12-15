// lib/login.js —— 账号密码登录（首选）+ 扫码登录（fallback）+ 登录态检测（.login.json 7 天过期）
const fs = require('fs');
const path = require('path');
const { writeJsonAtomic } = require('./atomic-write');
const { credentialCookies } = require('../auth-manager/lib/detect-login');   // 登录判据唯一正本（页面层＋凭证 Cookie 层）

const LOGIN_STATE_FILE = '.login.json';       // 存于平台 profileDir
const LOGIN_VALID_DAYS = 7;
const CAPTCHA_HINTS = ['滑块', '安全验证', '图形验证', '拖动滑块', '请拖动', 'captcha', 'geetest', '请输入短信验证码', '请输入验证码', '获取验证码', '收不到验证码', '请完成验证', '异常登录', '异地登录', '账号或密码错误', '密码错误'];

function statePath(cfg) { return path.join(cfg.profileDir, LOGIN_STATE_FILE); }

function loadCredentials(cfg) {
  // 从 cfg.credentialsFile 读（相对 pipeline 根目录，用 __dirname 绝对定位，避免 CWD 差异）
  try {
    const f = cfg.credentialsFile || 'credentials.json';
    const root = path.resolve(__dirname, '..');
    const abs = path.isAbsolute(f) ? f : path.join(root, f);
    return JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) { return {}; }
}

function isLoggedInState(cfg) {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(cfg), 'utf8'));
    const ageDays = (Date.now() - s.ts) / 86400000;
    return s.ok === true && ageDays <= LOGIN_VALID_DAYS;
  } catch (e) { return false; }
}

async function checkLogin(page, cfg, log) {
  await page.goto(cfg.homeUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(6000);
  const url = page.url();
  // 严格判定：URL 跳到登录相关路径 → 未登录（百家号 builder/theme/bjh/login、passport 等）
  const isLoginUrl = /login|passport|register|auth\//i.test(url);
  if (isLoginUrl) { log('URL 仍在登录页，未登录:', url); return false; }
  // 页面特征：有用户元素 或 无"登录/注册"字样
  const sel = cfg.loginCheckSelector;
  const found = await page.locator(sel).first().count().catch(() => 0);
  const hasLoginWord = await page.evaluate(() => {
    const t = document.body.innerText.slice(0, 800);
    return /登录\/注册|立即加入|注册百家号|立即注册|验证码登录|扫码登录/.test(t);
  }).catch(() => true);
  const ok = found > 0 || !hasLoginWord;
  if (!ok) { log('页面显示未登录特征（登录/注册字样仍在），未登录'); return false; }
  // 凭证 Cookie 层硬门（0916 定论；正本＝auth-manager/lib/detect-login.js）。缺这一层的后果＝顺企网 1009 04:40 的
  // 假阳性：/home/personal/index 未登录时正文为空 ⇒「没有登录/注册字样」成立 ⇒ 页面层判成功，而实例里 uid/user_token 一个都没有。
  // ck.checked=false（平台无名单／显式 cookieGate:false／读 Cookie 失败）不阻断，防把真登录态判死。
  const ck = await credentialCookies(page, cfg.name, cfg);
  if (ck.checked && !ck.ok) {
    log('❌ 页面判据通过，但凭证 Cookie 层没有该平台声明的认证 Cookie（' + (ck.wanted || []).join('/') + '）→ 判未登录');
    return false;
  }
  log('凭证 Cookie 层：' + (ck.checked ? 'ok（' + ck.found.join(', ') + '）' : '跳过（' + ck.reason + '）'));
  writeJsonAtomic(statePath(cfg), { ok: true, ts: Date.now(), url });
  return true;
}

async function hasCaptcha(page) {
  try {
    const r = await page.evaluate((words) => {
      const t = document.body.innerText.slice(0, 8000).toLowerCase();
      const hit = words.find(w => t.includes(w.toLowerCase()));
      const el = document.querySelector('[class*=captcha], [class*=geetest], [class*=slider], [class*=verify]');
      return { textHit: hit || null, elFound: !!el };
    }, CAPTCHA_HINTS);
    return r.textHit || r.elFound;
  } catch (e) { return false; }
}

async function passwordLogin(page, cfg, creds, log, outDir) {
  const { account, password } = creds || {};
  if (!account || !password) { log('⚠ 无账号密码凭据，跳过密码登录'); return false; }

  log('打开登录页，走账号密码登录…');
  await page.goto(cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(6000);

  // 1. 尝试点「密码登录」Tab（用 Playwright 原生 click，SPA 需要真实 mouse 事件）
  const pwdTab = page.getByText('密码登录', { exact: true }).first();
  if (await pwdTab.count() > 0) {
    await pwdTab.click({ timeout: 8000 }).catch(() => {});
    log('点「密码登录」Tab: ok');
  } else {
    log('未找到「密码登录」Tab（可能已默认密码登录），继续');
  }
  // 等密码输入框渲染出来（最长 12s）
  let pwdReady = false;
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(2000);
    if (await page.locator('input[type=password]').count().catch(() => 0) > 0) { pwdReady = true; break; }
  }
  if (!pwdReady) log('⚠ 密码输入框 12s 内未出现（继续尝试填表）');

  // 2. 填账号
  const accSel = [
    'input[name=phone]', 'input[name=account]', 'input[name=username]', 'input[type=tel]',
    'input[placeholder*="手机号"]', 'input[placeholder*="账号"]', 'input[placeholder*="手机"]',
    'input[placeholder*="邮箱"]', 'input[name=userName]', 'input[name=passport]'
  ].join(', ');
  const acc = page.locator(accSel).first();
  if (await acc.count() === 0) { log('❌ 找不到账号输入框'); return false; }
  await acc.fill(account).catch(async () => { await acc.pressSequentially(account, { delay: 80 }); });
  await page.waitForTimeout(1500);

  // 3. 填密码
  const pwd = page.locator('input[type=password]').first();
  if (await pwd.count() === 0) { log('❌ 找不到密码输入框'); return false; }
  await pwd.fill(password).catch(async () => { await pwd.pressSequentially(password, { delay: 80 }); });
  await page.waitForTimeout(1500);

  // 4. 勾选协议（用 Playwright 原生 check，SPA 需要真实事件）
  try {
    const cbs = page.locator('input[type=checkbox]');
    const cnt = await cbs.count();
    for (let i = 0; i < cnt; i++) {
      const cb = cbs.nth(i);
      const vis = await cb.isVisible().catch(() => false);
      const chk = await cb.isChecked().catch(() => false);
      if (vis && !chk) { await cb.check({ force: true }).catch(() => {}); }
    }
    const checkedNow = await page.evaluate(() => Array.from(document.querySelectorAll('input[type=checkbox]')).filter(c => c.offsetParent).every(c => c.checked)).catch(() => false);
    log('协议勾选:', checkedNow ? '✅ 已勾' : '⚠ 未勾（继续尝试）');
  } catch (e) { log('协议勾选异常:', e.message.slice(0, 50)); }

  // 5. 点登录（排除"注册"链接）+ 兜底 Enter 提交
  // 1008b 实测：顺企按钮文字是「登 录」（中间带空格），:has-text("登录") 不匹配、五个选择器全落空 →
  //   补 regex /登\s*录|login/i 宽扫 + 找不到时密码框 Enter 原生提交兜底（表单类站点通用）。
  let sub = page.locator('button[type=submit], input[type=submit], button:has-text("登录"), .btn.login, [class*=submit], [class*=loginBtn]')
    .filter({ hasNotText: '注册' }).first();
  if (await sub.count() === 0) {
    sub = page.locator('button, [role=button], a').filter({ hasText: /登\s*录|log\s*in/i }).filter({ hasNotText: '注册' }).first();
  }
  if (await sub.count() === 0) {
    log('⚠ 找不到登录按钮，回退：密码框按 Enter 提交…');
    await page.locator('input[type=password]').first().press('Enter').catch(() => {});
    await page.waitForTimeout(5000);
    const dl0 = Date.now() + Math.min(cfg.loginTimeoutSec, 60) * 1000;
    while (Date.now() < dl0) {
      await page.waitForTimeout(3000);
      if (await checkLogin(page, cfg, log)) { log('✅ 登录成功（Enter 提交）'); return true; }
    }
    log('❌ Enter 提交后仍未登录（请核对账号密码）');
    return false;
  }
  await sub.scrollIntoViewIfNeeded().catch(() => {});
  log('点击登录…');
  // 优先 click（带 force 绕过遮挡），失败则 Enter 提交
  let clicked = await sub.click({ timeout: 8000, force: true })
    .then(() => true)
    .catch(e => { log('  click 失败，回退 Enter:', e.message.split('\n')[0].slice(0, 50)); return false; });
  if (!clicked) {
    await page.locator('input[type=password]').first().press('Enter').catch(() => {});
    clicked = true;
  }
  await page.waitForTimeout(5000);

  // 6. 检测验证码 → 暂停等人工
  if (await hasCaptcha(page)) {
    const shotPath = path.join(outDir, `captcha_${path.basename(cfg.profileDir)}.png`);
    await page.screenshot({ path: shotPath }).catch(() => {});
    log(`⚠ 检测到验证码（滑块/安全验证），截图已存: ${shotPath}`);
    log('请在弹出的浏览器窗口中手动完成验证（拖滑块/输验证码），完成后脚本自动继续…');
    const deadline = Date.now() + cfg.loginTimeoutSec * 1000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(4000);
      // 1201：等人工滑块时改用「不导航的 Cookie 检测」——原 checkLogin 每轮 goto 首页，未登录会弹回
      //   登录页把滑块反复刷掉，人根本拖不完（1201 实测窗开 10 分钟拖不成）。credentialCookies 经 CDP
      //   读当前域 Cookie，滑块拖完 uid/user_token 一出现即判成功，页面不被刷新。
      const ckWait = await credentialCookies(page, cfg.name, cfg).catch(() => ({ ok: false }));
      if (ckWait.ok) {
        writeJsonAtomic(statePath(cfg), { ok: true, ts: Date.now(), url: page.url() });
        log('✅ 人工验证完成，登录成功');
        return true;
      }
    }
    log('❌ 等待人工验证超时');
    return false;
  }

  // 7. 无验证码：轮询等登录
  const deadline = Date.now() + Math.min(cfg.loginTimeoutSec, 60) * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(3000);
    if (await checkLogin(page, cfg, log)) {
      log('✅ 登录成功，登录态已持久化到 profile');
      return true;
    }
  }
  log('❌ 登录失败/超时（请核对账号密码）');
  return false;
}

async function qrLogin(page, cfg, log, outDir) {
  log('打开登录页并等待二维码…');
  await page.goto(cfg.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(5000);
  const qrPath = path.join(outDir, `qr_${path.basename(cfg.profileDir)}.png`);
  await page.screenshot({ path: qrPath, fullPage: false }).catch(() => {});
  log(`请在手机扫码登录，二维码已存: ${qrPath}（或直接看弹出的浏览器窗口）`);
  log('轮询登录状态（最长 ' + cfg.loginTimeoutSec + 's）…');
  const deadline = Date.now() + cfg.loginTimeoutSec * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(3000);
    if (await checkLogin(page, cfg, log)) {
      writeJsonAtomic(statePath(cfg), { ok: true, ts: Date.now(), url: page.url() });
      log('✅ 登录成功，登录态已持久化到 profile');
      return true;
    }
  }
  log('❌ 扫码超时（' + cfg.loginTimeoutSec + 's），未检测到登录');
  return false;
}

async function ensureLogin(page, cfg, log, outDir) {
  if (isLoggedInState(cfg)) {
    const ok = await checkLogin(page, cfg, log);
    if (ok) { log('登录态有效（缓存 + 页面检测通过）'); return true; }
    log('缓存登录态过期或页面检测未通过，重新登录…');
  }
  const creds = loadCredentials(cfg);
  // 1008: 企业级键优先（同平台跨企业账密不同——baijiahao 三企三号），兼容旧平铺键
  const mine = (cfg.enterprise && creds[cfg.enterprise + ':' + cfg.name]) || creds[cfg.name] || creds[path.basename(cfg.profileDir)] || null;
  if (mine && mine.account && mine.password) {
    const ok = await passwordLogin(page, cfg, mine, log, outDir);
    if (ok) return true;
    log('密码登录未成功，尝试扫码 fallback…');
  }
  return qrLogin(page, cfg, log, outDir);
}

module.exports = { ensureLogin, checkLogin, isLoggedInState, passwordLogin, loadCredentials, statePath, LOGIN_VALID_DAYS };
