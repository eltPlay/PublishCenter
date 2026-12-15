#!/usr/bin/env node
// test_wsroot.js —— 根解析器与路径回落的回归测试（0922 M0）
//
// 为什么要有：M0 的全部价值都压在一条判据上——「配置/代码里写着**别的**工作空间的绝对路径时，
//   必须落回**本**工作空间的同名项，而不是因为那边真的存在就照用」。这条判据错了不会报错，
//   只会让副本静默读写老空间（`media_publish.js` 可真金白银发媒体）。
//   所以它不能只靠一次人工验证，得钉成能反复跑的测试。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test_wsroot.js
// 退出码：0=全过 / 1=有失败
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const HERE = __dirname;
const WS = path.resolve(HERE, '..', '..');
const WSROOT_JS = path.join(HERE, '..', 'lib', 'wsroot.js');
const NODE_EXE = path.join(WS, 'runtime', 'node', 'node.exe');
const PY_EXE = path.join(WS, 'runtime', 'python', 'python.exe');

let pass = 0, fail = 0;
// ⚠ 子进程的 stdout 里**先**会出现回落提示（resolveWsPath 打的 ⚠ 行），JSON 只在最后一行。
//   不能对整段 stdout 做 JSON.parse（第一版就这么栽的：全部子进程断言都拿到 null）。
const parseLastJson = (s) => {
  const lines = String(s || '').trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith('{')) continue;
    try { return JSON.parse(l); } catch (_) { /* 继续往前找 */ }
  }
  return null;
};
const eq = (desc, got, want) => {
  if (got === want) { pass++; console.log(`  ✅ ${desc}`); }
  else { fail++; console.log(`  ❌ ${desc}\n       期望: ${want}\n       实得: ${got}`); }
};

const w = require(WSROOT_JS);

console.log('=== 1. 根反推：不同深浅的调用方必须拿到同一个根 ===');
eq('lib/ 深度（wsroot.js 自己）', w.WS_ROOT, WS);

// skill 脚本在 .workbuddy/skills/<x>/scripts/（比 publish-pipeline/lib/ 深两级）。
// 这条是"为什么不用写死 ../.."的判据：固定层级对其中一个深度必然错。
const probeDir = path.join(WS, '.workbuddy', 'skills', 'geo-article-publish', 'scripts');
fs.mkdirSync(probeDir, { recursive: true });
const probeFile = path.join(probeDir, '_probe_wsroot_test.tmp.js');
fs.writeFileSync(probeFile, `console.log(require('../../../../publish-pipeline/lib/wsroot').WS_ROOT);\n`, 'utf8');
const skillOut = spawnSync(NODE_EXE, [probeFile], { encoding: 'utf8' });
eq('skill/scripts 深度（../../../../ 相对 require）', (skillOut.stdout || '').trim(), WS);
fs.rmSync(probeFile, { force: true });

console.log('\n=== 2. 路径判定（本空间内 / 相对 / 外空间）===');
eq('相对值 → 拼工作空间根', w.resolveWsPath('chrome-win64/chrome.exe', 't'), path.join(WS, 'chrome-win64', 'chrome.exe'));
eq('绝对且在本空间下 → 原样', w.resolveWsPath(WS.replace(/\\/g, '/') + '/chrome-win64/chrome.exe', 't'),
  WS.replace(/\\/g, '/') + '/chrome-win64/chrome.exe');
eq('外部系统路径且本空间没有同名项 → **不劫持**，原样返回',
  w.resolveWsPath('C:/Program Files/Google/Chrome/Application/chrome.exe', 't'),
  'C:/Program Files/Google/Chrome/Application/chrome.exe');
eq('外空间路径且本空间无同名项 → 原样返回（不猜，交给上层报缺文件）',
  w.resolveWsPath('D:/NoSuchWorkspace/definitely/not/here.exe', 't'),
  'D:/NoSuchWorkspace/definitely/not/here.exe');

console.log('\n=== 3. 核心判据：模拟副本（把根指到别处，配置仍写着原空间的绝对路径）===');
// 造一个"假副本根"：只放 publish-pipeline/config.json 与两个可执行文件的同名占位。
// 然后把 WS_ROOT 指到它，喂给它**原工作空间**的绝对路径 —— 必须回落到假副本里那一份。
const sandbox = path.join(WS, '临时文件', 'test_wsroot_sandbox');
const fakeRoot = path.join(sandbox, 'FakeCopyHub');
fs.rmSync(sandbox, { recursive: true, force: true });
for (const rel of ['publish-pipeline/config.json', 'chrome-win64/chrome.exe', 'runtime/node/node.exe']) {
  const p = path.join(fakeRoot, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, rel.endsWith('.json') ? '{}' : 'placeholder', 'utf8');
}

const realOld = WS.replace(/\\/g, '/');
const childCode = `
const w = require(${JSON.stringify(WSROOT_JS)});
console.log(JSON.stringify({
  root: w.WS_ROOT,
  oldChrome: w.resolveWsPath(${JSON.stringify(realOld + '/chrome-win64/chrome.exe')}, 'test'),
  oldNode: w.resolveWsPath(${JSON.stringify(realOld + '/runtime/node/node.exe')}, 'test'),
  sysChrome: w.resolveWsPath('C:/Program Files/Google/Chrome/Application/chrome.exe', 'test')
}));
`;
const child = spawnSync(NODE_EXE, ['-e', childCode], {
  encoding: 'utf8',
  env: Object.assign({}, process.env, { WS_ROOT: fakeRoot }),
});
let got = parseLastJson(child.stdout);
eq('WS_ROOT 覆盖生效（副本根）', got && got.root, fakeRoot);
eq('副本里 chromePath 指向原空间 → 回落到副本自己的 chrome', got && got.oldChrome, path.join(fakeRoot, 'chrome-win64', 'chrome.exe'));
eq('副本里 nodePath 指向原空间 → 回落到副本自己的 node', got && got.oldNode, path.join(fakeRoot, 'runtime', 'node', 'node.exe'));
eq('系统 Chrome（副本里没有同名项）→ 不受影响', got && got.sysChrome, 'C:/Program Files/Google/Chrome/Application/chrome.exe');

console.log('\n=== 4. loadConfig：三个路径键必须被解析（且不劫持系统路径）===');
const cfg = w.loadConfig();
eq('真实 config.json 的 chromePath 已是绝对且落在本空间内',
  cfg.chromePath && path.relative(WS, cfg.chromePath) === path.join('chrome-win64', 'chrome.exe'), true);
eq('真实 config.json 的 nodePath 有效', fs.existsSync(cfg.nodePath), true);

const bogusCfg = path.join(sandbox, 'bogus-config.json');
fs.writeFileSync(bogusCfg, JSON.stringify({
  chromePath: realOld + '/chrome-win64/chrome.exe',
  nodePath: realOld + '/runtime/node/node.exe',
  browser: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
}, null, 2), 'utf8');
const child2 = spawnSync(NODE_EXE, ['-e', `
const w = require(${JSON.stringify(WSROOT_JS)});
const c = w.loadConfig(${JSON.stringify(bogusCfg)});
console.log(JSON.stringify(c));
`], { encoding: 'utf8', env: Object.assign({}, process.env, { WS_ROOT: fakeRoot }) });
let got2 = parseLastJson(child2.stdout);
eq('loadConfig 把外空间 chromePath 落到副本', got2 && got2.chromePath, path.join(fakeRoot, 'chrome-win64', 'chrome.exe'));
eq('loadConfig 把外空间 nodePath 落到副本', got2 && got2.nodePath, path.join(fakeRoot, 'runtime', 'node', 'node.exe'));
eq('loadConfig 不动系统 Chrome 路径', got2 && got2.browser, 'C:/Program Files/Google/Chrome/Application/chrome.exe');

console.log('\n=== 5. requirePlaywright 可用（skill 脚本那 4 处绝对 require 的替代）===');
let pwOk = false;
try { pwOk = !!w.requirePlaywright().chromium; } catch (_) { pwOk = false; }
eq('requirePlaywright().chromium 存在', pwOk, true);

console.log('\n=== 6. Python 侧同语义（wsroot.py 与 js 版必须同判据）===');
const pyCode = `
import sys, os, json
sys.path.insert(0, os.path.join(${JSON.stringify(WS)}, 'publish-pipeline', 'scripts'))
from wsroot import WS_ROOT, ws, resolve_ws_path
print(json.dumps({
  'root': str(WS_ROOT),
  'rel': resolve_ws_path('chrome-win64/chrome.exe', 't'),
  'old': resolve_ws_path(${JSON.stringify(realOld + '/chrome-win64/chrome.exe')}, 't'),
  'sys': resolve_ws_path('C:/Program Files/Google/Chrome/Application/chrome.exe', 't'),
}))
`;
const py = spawnSync(PY_EXE, ['-c', pyCode], {
  encoding: 'utf8',
  env: Object.assign({}, process.env, { WS_ROOT: fakeRoot, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
});
let gotPy = parseLastJson(py.stdout);
eq('python WS_ROOT 覆盖生效', gotPy && gotPy.root, fakeRoot);
eq('python 相对值 → 拼根', gotPy && gotPy.rel, path.join(fakeRoot, 'chrome-win64', 'chrome.exe'));
eq('python 外空间路径 → 回落', gotPy && gotPy.old, path.join(fakeRoot, 'chrome-win64', 'chrome.exe'));
eq('python 不劫持系统 Chrome 路径', gotPy && gotPy.sys, 'C:/Program Files/Google/Chrome/Application/chrome.exe');

fs.rmSync(sandbox, { recursive: true, force: true });
console.log(`\n结果：${pass}/${pass + fail} ${fail ? '❌ 有失败' : '✅ 全过'}`);
process.exit(fail ? 1 : 0);
