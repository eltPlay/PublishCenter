// scripts/chrome-instances.js —— 存活 Chrome 实例与内存盘点（**只读**，不动任何实例）
//
// 为什么要有：「每个实例 646 MB」这个数决定云电脑买几核几 G，但它 0921 是**手测一次**得到的。
//   回收阈值（config.json idleCloseMin/idleCheckMin）改完到底有没有效，也得有个可复算的入口——
//   否则「开了回收」只是一句说法。混合部署方案 R10 要求把「实例数」当一级监控项
//   （9876 不在＝实例只增不减），所以这份盘点顺带报 9876 在不在。
//
// 认账判据与 9876 的空闲回收器**同一处实现**（lib/instance-naming.js + config.externalInstances
//   的「端口 + udd 特征串」双条件）——0921 GEO 9222 连挂 5 天，根因就是「谁算实例」两处对不上。
//
// 跑法：runtime\node\node.exe publish-pipeline\scripts\chrome-instances.js [--json] [--no-pages]
//   --json       机器消费（看板/门禁）
//   --no-pages   跳过 CDP 数活页面（实例很多时更快，诊断列显示「未取」）
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');

const PP = path.join(__dirname, '..');                     // publish-pipeline
const PROFILES_ROOT = path.join(PP, 'profiles');
const instanceNaming = require('../lib/instance-naming');
const heartbeat = require('../lib/heartbeat');
const idleClose = require('../lib/idle-close');

const argv = process.argv.slice(2);
const AS_JSON = argv.includes('--json');
const SKIP_PAGES = argv.includes('--no-pages');

function readCfg() {
  try { return JSON.parse(fs.readFileSync(path.join(PP, 'config.json'), 'utf8')); } catch (_) { return {}; }
}
function readPlatforms() {
  try { return require('../auth-manager/platforms.js'); } catch (_) { return {}; }
}

// 进程清单（含子进程与工作集）走 list-chrome-processes.ps1：与回收器用的 list-chrome-instances.ps1
// 刻意分成两份，这里多出来的子进程行永远不会混进回收判据。ps1 一律 ASCII 源码 + UTF-8 JSON 落盘回传
// （内联 PowerShell 转义过深、且 GBK 管道会把中文 profile 路径搞坏，0914 踩过）。
function chromeRows() {
  const tmp = path.join(os.tmpdir(), 'wb_processes_report.json');
  const ps1 = path.join(__dirname, 'list-chrome-processes.ps1');
  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-OutFile', tmp],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const raw = fs.readFileSync(tmp, 'utf8').replace(/^﻿/, '').trim();
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    console.error('取进程清单失败（powershell / Win32_Process）：' + e.message.slice(0, 100));
    return [];
  }
}

// 工作集按「主进程 + 其全部后代」汇总：1 个实例 = 14 个 chrome.exe 进程（主 + 渲染 + GPU + 工具进程），
// 只加主进程会把内存少算一个数量级。
function makeSubtree(rows) {
  const byParent = new Map();
  for (const r of rows) {
    const k = String(r.ppid);
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(r);
  }
  const known = new Set(rows.map((r) => String(r.pid)));
  return function (pid) {
    const out = [];
    const stack = [String(pid)];
    let guard = 0;
    while (stack.length && guard++ < 5000) {
      for (const child of (byParent.get(stack.pop()) || [])) {
        if (!known.has(String(child.pid)) || out.includes(child)) continue;
        out.push(child);
        stack.push(String(child.pid));
      }
    }
    return out;
  };
}

const mb = (bytes) => Math.round((Number(bytes) || 0) / 1048576);

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (r) => { try { s.destroy(); } catch (_) {} resolve(r); };
    s.setTimeout(600);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

function fmtAge(min) { return min === null ? '?' : (min >= 60 ? (min / 60).toFixed(1) + 'h' : min + 'm'); }

async function main() {
  const cfg = readCfg();
  const platforms = readPlatforms();
  const idleCloseMin = typeof cfg.idleCloseMin === 'number' ? cfg.idleCloseMin : 30;
  const idleCheckMin = typeof cfg.idleCheckMin === 'number' ? cfg.idleCheckMin : 10;
  const externals = Array.isArray(cfg.externalInstances) ? cfg.externalInstances : [];
  const now = Date.now();

  const rows = chromeRows();
  const mains = rows.filter((r) => r.isMain);
  const subtree = makeSubtree(rows);

  let lockSet = new Set();
  try {
    const publock = require('../lib/publock');
    lockSet = new Set(publock.list().filter((l) => !publock.isStale(l)).map((l) => l.ent + '/' + l.platform));
  } catch (_) {}

  const items = [];
  for (const m of mains) {
    const kids = subtree(String(m.pid));
    const wsTotal = (Number(m.wsBytes) || 0) + kids.reduce((s, x) => s + (Number(x.wsBytes) || 0), 0);
    const { ent, platform } = instanceNaming.parseProfileDir(m.udd, PROFILES_ROOT);
    let key, kind = '平台实例', maxAgeMin = 0;
    const spec = externals.find((x) => String(x.port) === String(m.port || '')
      && x.uddIncludes && String(m.udd || '').includes(x.uddIncludes));
    if (ent && platform && platforms[platform]) key = ent + '/' + platform;
    else if (spec) { key = spec.label || ('外部/' + spec.port); kind = '外部托管'; maxAgeMin = Number(spec.maxAgeMin) || 0; }
    else { key = '未认账:' + (m.port || m.pid); kind = '⚠ 回收器看不见'; }

    let hbAgeMs = null, hbSrc = null;
    try {
      const f = heartbeat.publishingFile(String(m.udd || ''));
      hbAgeMs = now - fs.statSync(f).mtimeMs;
      try { hbSrc = JSON.parse(fs.readFileSync(f, 'utf8')).src || null; } catch (_) {}
    } catch (_) {}

    items.push({
      key, kind, ent, platform, pid: m.pid, port: String(m.port || ''), headless: !!m.headless,
      procs: kids.length + 1, wsMb: mb(wsTotal),
      ageMin: m.createdAtMs ? Math.round((now - Number(m.createdAtMs)) / 60000) : null,
      hasLock: lockSet.has(key), hbAgeMs, hbSrc, maxAgeMin, udd: String(m.udd || ''),
      livePages: SKIP_PAGES ? '未取' : null, liveSample: null,
    });
  }

  if (!SKIP_PAGES) {
    const cdp = require('../lib/cdp');
    for (const it of items) {
      const p = Number(it.port);
      if (!p) { it.livePages = '无端口'; continue; }
      try {
        const pgList = await cdp.listPages(p, { httpMs: 1200 });
        it.livePages = idleClose.countLivePages(pgList);
        const first = (pgList || []).find((x) => x && x.url && !/^(about:blank|file:|chrome:|devtools:)/i.test(String(x.url)));
        if (first) it.liveSample = String(first.url).slice(0, 90);
      } catch (_) { it.livePages = '连不上'; }
    }
  }

  // 「按回收器自己的判据现算一遍」——注意：**近似**。真实回收器计的是「它连续观察到空闲多久」，
  // 这里没有那份进程内计时（idleSinceMap 在 9876 内存里），只能拿进程年龄当空闲起点，
  // 所以 wait 的分钟数会偏大；close/不关的**结论方向**仍然可用。
  for (const it of items) {
    const d = idleClose.decide({
      platform: it.platform, pf: it.platform ? platforms[it.platform] : null,
      now, idleSince: it.ageMin === null ? null : now - it.ageMin * 60000,
      minAgeMin: idleCloseMin, hasLock: it.hasLock, heartbeatAgeMs: it.hbAgeMs,
      livePages: typeof it.livePages === 'number' ? it.livePages : 0, liveSample: it.liveSample,
      running: true, procAgeMs: it.ageMin === null ? null : it.ageMin * 60000, maxAgeMin: it.maxAgeMin,
    });
    it.verdict = d.action === 'close' ? '应收·未收（查 9876 是否在跑、判据④的活页面）'
      : d.action === 'wait' ? '空闲计时中（近似）'
      : d.action === 'arm' ? '刚转空闲，开始计时'
      : '不关：' + d.reason;
  }

  const groupedProcs = items.reduce((s, x) => s + x.procs, 0);
  const totals = {
    instances: items.length,
    procs: groupedProcs,
    wsMb: items.reduce((s, x) => s + x.wsMb, 0),
    orphanProcs: Math.max(0, rows.length - groupedProcs),
    avgPerInstanceMb: items.length ? Math.round(items.reduce((s, x) => s + x.wsMb, 0) / items.length) : 0,
  };
  const amUp = await portOpen(9876);

  if (AS_JSON) {
    console.log(JSON.stringify({ thresholds: { idleCloseMin, idleCheckMin }, authManagerUp: amUp, totals, items }, null, 2));
    return;
  }

  console.log(`存活 Chrome 实例 ${totals.instances} 个 ｜ chrome.exe 进程 ${totals.procs} 个（含子进程）｜ 工作集合计 ${(totals.wsMb / 1024).toFixed(1)} GB`);
  console.log(`平均每实例 ${totals.avgPerInstanceMb} MB —— 0921 手测基准 646 MB，机型测算拿这两个数复算`);
  if (totals.orphanProcs > 0) console.log(`⚠ 另有 ${totals.orphanProcs} 个 chrome 进程挂不到任何带 CDP 端口的主进程上（回收器按实例认账，够不着它们）`);
  console.log(`回收阈值：连续空闲 ${idleCloseMin} 分钟即关、每 ${idleCheckMin} 分钟巡检 ⇒ 实际关闭窗口 ${idleCloseMin}~${idleCloseMin + idleCheckMin} 分钟`);
  console.log(amUp
    ? '9876 授权中心：在跑（空闲回收器就住在它里面）'
    : '⚠ 9876 授权中心：**没在跑** —— 回收器跟着它一起不在，此刻实例只增不减\n'
      + '   临时起：publish-pipeline\\start-auth-manager.bat\n'
      + '   装成登录自启：powershell -NoProfile -ExecutionPolicy Bypass -File publish-pipeline\\scripts\\install_auth_autostart.ps1');
  if (items.length) {
    console.log('');
    console.log(['实例', '类型', 'pid', '端口', '无头', '进程', '工作集MB', '存活', '判据现算'].join('\t'));
    for (const it of items.slice().sort((a, b) => b.wsMb - a.wsMb)) {
      console.log([it.key, it.kind, it.pid, it.port, it.headless ? '是' : '否', it.procs, it.wsMb,
        fmtAge(it.ageMin), it.verdict].join('\t'));
    }
  }
}

main().catch((e) => { console.error('盘点失败: ' + e.message); process.exit(1); });
