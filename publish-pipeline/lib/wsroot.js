// wsroot.js —— 工作空间根路径的唯一解析器（0922 M0，平行副本/改名的前置）
//
// 为什么要有这个文件：在此之前 51 个在用代码文件把 `D:/path/to/workspace` 写死。
//   把工作空间**复制**一份或**改名**之后，这些脚本不会报错，而是静默地去读写**老工作空间**
//   ——`md2batch.py` 把批次 JSON 写回老空间的 input/、`media_publish.js` 读老空间的文章与台账
//   （它可真金白银发媒体）、`config.json` 的 chromePath 让副本启动老空间的 chrome.exe。
//   属 AGENTS.md 反复点名的「静默降级」failure mode。
//
// 做法：从本文件的位置**向上**找第一个含 `publish-pipeline/config.json` 的祖先目录，它就是根。
//   ⚠ 不要改成写死 `path.resolve(__dirname,'..','..')`：那对本文件成立（lib→publish-pipeline→根），
//   但 skill 脚本在 `.workbuddy/skills/<x>/scripts/`（深度不同）就没法共用同一份。
//   向上探测与自身深度无关，任何层级的调用方 require 到本文件都能拿到正确的根。
//
// 用法：
//   const { WS_ROOT, ws, TMP, resolveWsPath, loadConfig } = require('./lib/wsroot');
//   const out = ws('临时文件', 'shot.png');
const fs = require('fs');
const path = require('path');

// 判据文件：用它而不是「目录里有没有 publish-pipeline」——后者在 publish-pipeline/ 内部也会命中，
//   会把根判成 publish-pipeline/ 自己。
const MARKER = path.join('publish-pipeline', 'config.json');

function findRoot(start) {
  // 显式覆盖（测试与特殊部署用；正常路径不设它）
  if (process.env.WS_ROOT) return path.resolve(process.env.WS_ROOT);
  let d = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(d, MARKER))) return d;
    const up = path.dirname(d);
    if (up === d) {
      throw new Error(`wsroot: 从 ${start} 逐级向上都没找到工作空间根（判据＝存在 ${MARKER}）`);
    }
    d = up;
  }
}

const WS_ROOT = findRoot(__dirname);

/** 拼绝对路径：ws('临时文件','a.png') → <根>/临时文件/a.png */
function ws(...seg) { return path.join(WS_ROOT, ...seg); }

const TMP = ws('临时文件');

// 每个「值」只提示一次，避免同一批里刷屏
const _warned = new Set();

/**
 * 把配置里存的路径落到**本工作空间**。
 *
 *   · 相对路径            → 按本空间解析（`chrome-win64/chrome.exe` → <根>/chrome-win64/chrome.exe）
 *   · 绝对且在本空间下    → 原样返回
 *   · 绝对且**不在**本空间下 → 按「尾部逐段试探」在本空间找同名项，找到就用并打印一行提示
 *
 * 第三条是本函数的核心：`config.json` 的 `chromePath` 里写着**另一台机/上一个目录**的绝对路径时，
 *   老实现 `fs.existsSync(cfg.chromePath)` 会因为那个路径真的存在而判为可用，
 *   于是副本静默启动老工作空间的 chrome.exe。这里改成「只要不在本空间下就不认」。
 *
 * ⚠ 找不到同名项时**原样返回**，不猜、不静默吞——交给上层报「缺文件」，让失败可见。
 *   宁可不改，也不要悄悄指到一个存在的错文件上。
 */
function resolveWsPath(p, label) {
  if (!p || typeof p !== 'string') return p;

  if (path.isAbsolute(p)) {
    const rel = path.relative(WS_ROOT, p);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return p;   // 本空间下，可用
    const segs = p.split(/[\\/]+/).filter(Boolean);
    for (let k = 1; k <= segs.length; k++) {
      const cand = path.join(WS_ROOT, ...segs.slice(-k));
      if (fs.existsSync(cand)) {
        const key = label || p;
        if (!_warned.has(key)) {
          _warned.add(key);
          console.log(`⚠ ${label || '路径'}：${p} 不在本工作空间（${WS_ROOT}）下，已回落到本空间同名项 ${cand}`);
        }
        return cand;
      }
    }
    return p;
  }

  return path.join(WS_ROOT, p);
}

// config.json 里会被当路径用的三个键（§1.2 坎 1 表格逐行核对过；其余键不是路径）
const CONFIG_PATH_KEYS = ['chromePath', 'nodePath', 'browser'];

/**
 * 读 publish-pipeline/config.json，并把三个路径键过一遍 resolveWsPath。
 * 唯一加载入口——不要再在别处 `JSON.parse(fs.readFileSync('config.json'))` 然后直接用
 *   `cfg.chromePath`：那会绕过校正，副本里又会启动老空间的浏览器。
 */
function loadConfig(configPath) {
  const file = configPath || ws('publish-pipeline', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const k of CONFIG_PATH_KEYS) {
    if (typeof cfg[k] === 'string') cfg[k] = resolveWsPath(cfg[k], `config.json 的 ${k}`);
  }
  return cfg;
}

/**
 * 解析 playwright（skill 脚本用）。
 *
 * 为什么要有：`.workbuddy/skills/**` 里有 4 处写死
 *   `require('D:/path/to/workspace/publish-pipeline/node_modules/playwright')`
 * ——副本里会去加载**老工作空间**那份 playwright，正是 AGENTS.md 防的「两份 node_modules 各自漂移」，
 * 而且其中 media_publish.js 是**真金白银发媒体**的那个脚本。
 *
 * 顺序：裸名向上解析（副本里命中自己的 node_modules）→ 本空间 publish-pipeline/node_modules
 *   → 本空间根 node_modules。都不中时抛原始错误（不静默返回 undefined）。
 */
function requirePlaywright() {
  const cands = [
    'playwright',
    ws('publish-pipeline', 'node_modules', 'playwright'),
    ws('node_modules', 'playwright')
  ];
  let last = null;
  for (const c of cands) { try { return require(c); } catch (e) { last = e; } }
  throw last;
}

module.exports = { WS_ROOT, ws, TMP, resolveWsPath, loadConfig, requirePlaywright, findRoot, CONFIG_PATH_KEYS, _warned };
