#!/usr/bin/env node
// scripts/probe-anon-cookies.js —— 「匿名访问会不会生成绑定 Cookie」取证工具（0915 新增）
//
// 为什么需要它：auth-cookies.json 的 _rule 第①条写明「设备指纹/统计/CSRF 一律不入列」，但清单里
// 混进一个匿名访问就生成的 Cookie 时，**表现是静默的**——9876 会给「从没登录过」的平台判出
// 「登录态失效」+「取消授权」（0915 网易号就是这么假阳性的：绑定列表里有 NTESwebSI）。
// 本工具用一个**全新临时 profile**（无任何登录态）访问该平台登录页，看绑定清单里哪些 Cookie
// 会凭空出现——出现的那些就不能作为「已登录」的判据，应从清单里移除。
//
// 用法：
//   node scripts/probe-anon-cookies.js netease        # 只探一个平台（推荐）
//   node scripts/probe-anon-cookies.js --all          # 逐个探（串行 + 间隔，遵守「勿连发探接口」）
// 说明：只做一次登录页 GET，绝不在页面填任何东西、不登录；跑完删临时 profile。
//       判定靠「出现=匿名即有」，是必要证据不是充分证据——真登录时该 Cookie 可能也在，
//       所以结论只用于**剔除**（移除该绑定项），不用于新增。
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CFG_FILE = path.join(ROOT, 'auth-manager', 'auth-cookies.json');
const PLATFORMS = require(path.join(ROOT, 'auth-manager', 'platforms.js'));
// 0922 M0：config.json 的 chromePath 现在是**相对工作空间根**的路径（见该文件 _note），必须经 wsroot 解析。
//   直读会把相对路径当绝对路径喂给 executablePath，playwright 静默退回自带 chromium ⇒ 探针结论失真。
const CHROME = (() => { try { return require('../lib/wsroot').loadConfig(path.join(ROOT, 'config.json')).chromePath; } catch (e) { return null; } })();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probeOne(platform) {
  const cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
  const spec = cfg[platform];
  const pf = PLATFORMS[platform];
  if (!spec || !pf) { console.log(`❌ ${platform}: 平台或 auth-cookies 配置缺失`); return false; }
  const url = pf.loginUrl || pf.homeUrl;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anon-' + platform + '-'));
  const { chromium } = require(path.join(ROOT, 'node_modules', 'playwright'));
  const ctx = await chromium.launchPersistentContext(dir, {
    headless: true, executablePath: CHROME || undefined,
    args: ['--disable-gpu', '--no-first-run', '--no-default-browser-check'],
  });
  try {
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(8000);   // 等风控/统计脚本把 Cookie 种完
    const names = (await ctx.cookies()).map((c) => c.name);
    const anon = spec.cookies.filter((n) => names.includes(n));
    console.log(`== ${platform}（${pf.label || platform}）访问 ${url}`);
    console.log(`   本次匿名访问共拿到 ${names.length} 个 Cookie`);
    if (anon.length) {
      console.log(`   ⚠ 绑定清单里这些是**匿名即有**的：${anon.join('、')}  ← 不能作为「已登录」判据，建议从 auth-cookies.json 移除`);
    } else {
      console.log(`   ✅ 绑定清单 ${spec.cookies.join('、')} 匿名访问都不出现 → 清单没问题`);
    }
    return anon.length === 0;
  } finally {
    await ctx.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

(async () => {
  const arg = process.argv[2];
  if (!arg) { console.log('用法: node scripts/probe-anon-cookies.js <平台id> | --all'); process.exit(1); }
  if (!CHROME || !fs.existsSync(CHROME)) { console.log('⚠ 找不到 chrome（' + CHROME + '），无法探测'); process.exit(1); }
  const list = arg === '--all' ? Object.keys(PLATFORMS) : [arg];
  console.log('== 匿名访问 Cookie 取证（全新临时 profile，不登录）==');
  let clean = 0;
  for (const p of list) {
    try { if (await probeOne(p)) clean++; } catch (e) { console.log(`   ❌ ${p} 探测异常: ` + String(e.message).slice(0, 80)); }
    if (list.length > 1) await sleep(3000);   // 串行 + 间隔：勿连发探接口
  }
  console.log(`\n结果：${clean}/${list.length} 个平台的绑定清单经得起匿名访问检验`);
})();
