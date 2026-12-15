// lib/browser-path.js —— 跨电脑浏览器路径探测
// ⚠ 0905 用户定：**彻底排除 Edge**——工作空间自带 chrome-win64（版本钉死），Edge 后备曾导致
//    不带 browser/chromePath 的调用落到 Edge 弹窗（0904-0905 多轮「弹出 Edge」问题的总根）。
//    探测优先级：
//   1) chromePath（工作空间自带 Chrome for Testing，最高优先）
//   2) 配置 cfg.browser 显式指定（非 Edge；Edge 显式配置同样被忽略）
//   3) 系统 Chrome / Chrome for Testing 常见位置
//   4) 系统 PATH 上的 chromium/chrome/google-chrome 命令（不含 msedge）
//   全部落空 → 返回 null（调用方抛清晰错误，绝不静默用 Edge）
const fs = require('fs');
const { execSync } = require('child_process');
// 0922 M0：把配置里的路径落回本工作空间（详见本文件 resolveBrowserPath 里的注释）
const { resolveWsPath } = require('../../lib/wsroot');

const CHROME_PATHS = [
  // Chrome
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  // Chrome for Testing（用户/系统目录都可能）
  'C:/chrome-win64/chrome.exe',
  'C:/Program Files/chrome-win64/chrome.exe',
  'C:/Program Files (x86)/chrome-win64/chrome.exe',
  // 常见自定义安装位置
  process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}/Google/Chrome/Application/chrome.exe`,
  process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}/Chromium/Application/chrome.exe`
].filter(Boolean);

function which(cmd) {
  try {
    return execSync(`where ${cmd}`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] })
      .split(/\r?\n/).filter(Boolean)[0];
  } catch (e) { return null; }
}

function detectOnPath() {
  for (const cmd of ['chrome', 'chromium', 'google-chrome']) {
    const p = which(cmd);
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function resolveBrowserPath(cfg) {
  cfg = cfg || {};
  // 0922 M0：这两个键先过 resolveWsPath 落回本工作空间。为什么在读取端补这一道（而不是只靠加载端）：
  //   index.js / server.js 已改用 wsroot.loadConfig()，但还有一批脚本自己 JSON.parse config.json 后
  //   直接把 cfg.chromePath 传进来（open-platform.js、各 test-*.js、toutiao.v4.js 等）。
  //   老实现判 fs.existsSync(cfg.chromePath) —— 配置里写着**老工作空间**的路径时它真的存在，
  //   于是副本静默启动那边（另一棵树）的 chrome.exe：不报错，只是跑错了地方。
  const chromePath = resolveWsPath(cfg.chromePath, 'config.json 的 chromePath');
  const browserCfg = resolveWsPath(cfg.browser, 'config.json 的 browser');
  // 1) chromePath（工作空间自带 Chrome for Testing）最高优先
  if (chromePath && fs.existsSync(chromePath)) return { path: chromePath, kind: 'chrome' };
  // 2) 配置显式指定（Edge 路径一律拒绝——0905 用户定彻底排除）
  if (browserCfg && fs.existsSync(browserCfg) && !/msedge/i.test(browserCfg)) return { path: browserCfg, kind: 'chrome' };
  // 3) 系统 Chrome / Chrome for Testing
  for (const p of CHROME_PATHS) if (p && fs.existsSync(p)) return { path: p, kind: 'chrome' };
  // 4) PATH 上的可执行文件（不含 msedge）
  const onPath = detectOnPath();
  if (onPath) return { path: onPath, kind: 'chrome' };
  return null;
}

module.exports = { resolveBrowserPath, CHROME_PATHS };
