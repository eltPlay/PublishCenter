#!/usr/bin/env node
// scripts/test-instance-exit-guard.js —— 收尾兜底的**真浏览器**夹具（1208 立）
//
// 为什么要有：check-script-browser-cleanup.js 只证明「脚本里写了收尾调用」，test-browser-cleanup.js
//   证明的是「页面会被收」。两者都不回答用户 1208 点名的那件事：
//   **跑批脚本中途抛错 / process.exit 时，它自己拉起的 Chrome 实例到底关没关。**
//
// 本夹具用真 Chrome + 临时 profile 走三条退出路径，每条都断言：
//   ① 端口不再监听（实例真的没了，不是只断开 CDP）
//   ② 进程命令行里不再有该 --user-data-dir（无残留 chrome.exe）
//   ③ profile 可写、Chrome 的锁文件可删（没有锁残留）
//   ④ 没有 .publishing / 发布锁残留
// 三条路径＝正常 return（自然退出）、process.exit(0)、中途 throw。
//
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-instance-exit-guard.js
// ⚠ 需要本机有 Chrome（config.chromePath）。找不到浏览器 ⇒ SKIP 且退出码 0（与 test-browser-cleanup 同口径）。
'use strict';
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PP = path.join(__dirname, '..');
const NODE = process.execPath;
const PROFILE = path.join(PP, 'profiles', '__fixture-exit-guard-' + process.pid);

const driver = require('../lib/driver');
const wsroot = require('../lib/wsroot');

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (r) => { try { s.destroy(); } catch (_) {} resolve(r); };
    s.setTimeout(700);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}
async function waitClosed(port, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!(await portOpen(port))) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return !(await portOpen(port));
}
function norm(p) { return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(); }

// 用与回收器同一份实例清单脚本判定「命令行里还有没有这个 profile」。
function processWithProfile(profileDir) {
  const { execFileSync } = require('../lib/exec-safe');
  const out = path.join(os.tmpdir(), 'exit-guard-inst-' + process.pid + '.json');
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      path.join(PP, 'scripts', 'list-chrome-instances.ps1'), '-OutFile', out], { encoding: 'utf8', timeout: 30000 });
    const arr = JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '').trim() || '[]');
    const want = norm(profileDir);
    return (Array.isArray(arr) ? arr : [arr]).filter((x) => norm(x.udd) === want);
  } catch (_) { return []; }
}

// 子进程入口：真起 Chrome，然后按 mode 退出
if (process.argv[2] === '--child') {
  const mode = process.argv[3];
  const port = Number(process.argv[4]);
  const profileDir = process.argv[5];
  (async () => {
    driver.enableExitCleanup();
    const cfg = Object.assign({}, wsroot.loadConfig(), { port, profileDir });
    driver.ensureChrome(cfg, { headless: true });
    for (let i = 0; i < 20 && !driver.probe(port); i++) await new Promise((r) => setTimeout(r, 500));
    process.stdout.write('READY ' + port + '\n');
    if (mode === 'throw') throw new Error('fixture-boom');
    if (mode === 'exit') process.exit(0);
    // normal：不调 process.exit，让进程自然退出
  })().catch((e) => { console.error('CHILD_ERR ' + e.message); process.exit(9); });
  return;
}

(async () => {
  const cfg = wsroot.loadConfig();
  const browser = require('../auth-manager/lib/browser-path').resolveBrowserPath({ browser: cfg.browser, chromePath: cfg.chromePath });
  if (!browser) {
    console.log('SKIP 未找到 Chrome/Edge（config.chromePath 与常见路径都没有）——本夹具需要真浏览器');
    process.exit(0);
  }
  fs.rmSync(PROFILE, { recursive: true, force: true });
  fs.mkdirSync(PROFILE, { recursive: true });

  const runCase = async (mode, label, expectCode) => {
    console.log('\n== ' + label + ' ==');
    const port = await freePort();
    const child = spawn(NODE, [__filename, '--child', mode, String(port), PROFILE], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const code = await new Promise((resolve) => child.on('exit', (c, sig) => resolve(c === null ? 'sig:' + sig : c)));

    assert(label + '：子进程已就绪并真拉起实例', /READY/.test(out), out.slice(-300) + err.slice(-300));
    assert(label + '：退出码符合预期（' + expectCode + '）',
      expectCode === 'nonzero' ? (typeof code === 'number' && code !== 0) : code === 0, { code, err: err.slice(-200) });
    assert(label + '：端口实例已关闭，不是只断 CDP', await waitClosed(port, 10000), { port });
    assert(label + '：没有残留 chrome.exe 拿着该 profile', processWithProfile(PROFILE).length === 0, processWithProfile(PROFILE));
    assert(label + '：profile 可写（锁已释放）', (() => {
      const f = path.join(PROFILE, 'writable-probe.txt');
      try { fs.writeFileSync(f, 'ok'); fs.rmSync(f, { force: true }); return true; } catch (_) { return false; }
    })());
    const lockNames = ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'lockfile'];
    assert(label + '：Chrome 锁文件可删（无锁残留）', lockNames.every((n) => {
      const p = path.join(PROFILE, n);
      try { if (fs.existsSync(p)) fs.rmSync(p, { force: true }); return true; } catch (_) { return false; }
    }));
    assert(label + '：无 .publishing 心跳残留', !fs.existsSync(path.join(PROFILE, '.publishing')));
  };

  try {
    await runCase('normal', '① 正常 return（自然退出）', 0);
    await runCase('exit', '② process.exit(0)', 0);
    await runCase('throw', '③ 中途 throw（异常路径）', 'nonzero');
  } finally {
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('❌ 夹具异常:', e); process.exit(1); });
