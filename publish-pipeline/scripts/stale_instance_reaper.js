#!/usr/bin/env node
// scripts/stale_instance_reaper.js —— 陈旧 Chrome 实例回收常驻件（1207 用户点名）
//
// 与 9876 的空闲回收器（auth-manager/server.js + lib/idle-close.js）不是一回事：
//   空闲回收器只在 9876 进程里、按「连续空闲 30 分钟」回收它认账的实例；
//   本件是**独立计划任务**，按「无主 + 心跳超时 + 不在发布窗口内」三档判死跨天遗留的实例。
//   判据正本＝lib/stale-instance-reaper.js（纯函数，回归＝scripts/test-stale-instance-reaper.js）。
//
// 用法（从工作空间根）：
//   runtime\node\node.exe publish-pipeline\scripts\stale_instance_reaper.js                 # 默认干跑，只输出清单
//   runtime\node\node.exe publish-pipeline\scripts\stale_instance_reaper.js --apply         # 真回收
//   runtime\node\node.exe publish-pipeline\scripts\stale_instance_reaper.js --mode pre      # 班前：强制干跑
//   runtime\node\node.exe publish-pipeline\scripts\stale_instance_reaper.js --mode post --apply
//   runtime\node\node.exe publish-pipeline\scripts\stale_instance_reaper.js --json
// 退出码：0=正常（含干跑/无需回收）；1=--apply 时有实例没关成；2=枚举或配置失败。
//
// 铁律：关闭一律走 lib/cdp.js 的 closeBrowser（CDP Browser.close），**不用 taskkill**；
//   不确定的只报告不动（CDP 连不上 / 有活页面 / 在发布窗口内 / 有锁 / 心跳新鲜 / 登录态判不了）。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { execFileSync } = require('child_process');

const { WS_ROOT, ws, TMP } = require('../lib/wsroot');
const cdp = require('../lib/cdp');
const publock = require('../lib/publock');
const idleClose = require('../lib/idle-close');
const reaper = require('../lib/stale-instance-reaper');
const sessionState = require('../lib/session-state');

const PP = path.join(WS_ROOT, 'publish-pipeline');
const PROFILES_ROOT = path.join(PP, 'profiles');
const CFG_FILE = path.join(PP, 'config.json');
const DEFAULT_STATE = path.join(PP, 'auth-state', 'stale-reaper-state.json');
const DEFAULT_INVENTORY = path.join(PP, 'auth-state', 'stale-reaper-inventory.json');
const DEFAULT_LOG = path.join(TMP, 'stale-instance-reaper.log');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n === undefined || n.startsWith('--')) o[k] = true;
    else { o[k] = n; i++; }
  }
  return o;
}
const ARGS = parseArgs(process.argv.slice(2));
const MODE = ['pre', 'post', 'daily'].includes(String(ARGS.mode)) ? String(ARGS.mode) : 'manual';
// 班前只报告，永不真关；其余模式也必须显式 --apply 才动手
const APPLY = MODE !== 'pre' && (ARGS.apply === true || ARGS.apply === 'true');
const AS_JSON = ARGS.json === true || ARGS.json === 'true';
const STATE_FILE = ARGS.state ? path.resolve(String(ARGS.state)) : DEFAULT_STATE;
const LOG_FILE = ARGS.log ? path.resolve(String(ARGS.log)) : DEFAULT_LOG;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}
function readCfg() { return readJson(CFG_FILE, {}); }
function readPlatforms() { try { return require('../auth-manager/platforms.js'); } catch (_) { return {}; } }

function chromeRows() {
  const tmp = path.join(os.tmpdir(), 'wb_stale_reaper_instances.json');
  const ps1 = path.join(__dirname, 'list-chrome-instances.ps1');
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-OutFile', tmp],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const raw = fs.readFileSync(tmp, 'utf8').replace(/^﻿/, '').trim();
  if (!raw) throw new Error('list-chrome-instances.ps1 没交出 JSON（先确认 param() 仍是首句、powershell 可用）');
  const rows = JSON.parse(raw);
  return Array.isArray(rows) ? rows : [rows];
}

function expandEnv(p) {
  return String(p || '').replace(/%([^%]+)%/g, (_, k) => process.env[k] || '');
}

function readHeartbeat(udd, spec) {
  const file = spec && spec.heartbeatFile ? expandEnv(spec.heartbeatFile) : path.join(String(udd || ''), '.publishing');
  try {
    const st = fs.statSync(file);
    let ts = null, src = 'publish';
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw.startsWith('{')) { const j = JSON.parse(raw); ts = Number(j.ts) || null; src = j.src || 'publish'; }
      else if (/^\d+$/.test(raw)) ts = Number(raw);
    } catch (_) {}
    return { ageMs: Math.max(0, Date.now() - st.mtimeMs), ts, src, file };
  } catch (_) { return null; }
}

function portOpen(port, ms) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (r) => { try { s.destroy(); } catch (_) {} resolve(r); };
    s.setTimeout(ms || 800);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });
}

function loadState() {
  const j = readJson(STATE_FILE, null);
  if (!j || j.schema !== 1 || typeof j.ports !== 'object' || !j.ports) return { schema: 1, ports: {} };
  return j;
}
function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = STATE_FILE + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    throw new Error('状态文件写入失败：' + e.message);
  }
}

function short(s, n) { return String(s || '').replace(/\s+/g, ' ').slice(0, n || 110); }

// 用途登记：平台实例由「企业 + 平台中文名」推出，外部实例优先用配置里的 purpose，无主实例如实标未认账。
//   不另抄一张端口清单——端口由 enterprises.json 的 portOffsets 推导，写死必漂。
function purposeFor(own) {
  if (own.kind === 'platform') {
    const label = (own.platformDef && (own.platformDef.label || own.platformDef.name)) || own.platform;
    return `${label} 发布（${own.ent}）`;
  }
  if (own.kind === 'external') {
    const spec = own.external || {};
    return spec.purpose || `${own.key} 外部托管实例`;
  }
  return '未认账（无归属，未声明用途）';
}

function appendLog(line) {
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (e) {
    console.error('⚠ 日志写入失败：' + e.message);
  }
}

async function main() {
  const cfg = readCfg();
  const platforms = readPlatforms();
  const rc = cfg.staleReaper || {};
  if (rc.enabled === false) {
    console.log('陈旧实例回收：config.staleReaper.enabled=false ⇒ 未启用，本次退出');
    appendLog(`[${reaper.stampLocal(Date.now())}] mode=${MODE} apply=${APPLY ? 1 : 0} enabled=0 | 未启用`);
    return 0;
  }
  const graceMin = Number(rc.graceMin) > 0 ? Number(rc.graceMin) : 60;
  const reclaimAfterHours = Number(rc.reclaimAfterHours) > 0 ? Number(rc.reclaimAfterHours) : 24;
  const heartbeatTtlMs = Number(rc.heartbeatTtlMin) > 0 ? Number(rc.heartbeatTtlMin) * 60000 : idleClose.HEARTBEAT_TTL_MS;
  const windowStart = rc.publishWindowStartHour !== undefined ? Number(rc.publishWindowStartHour)
    : (cfg.behavior && cfg.behavior.publishWindowStartHour !== undefined ? Number(cfg.behavior.publishWindowStartHour) : 5);
  const windowHours = cfg.behavior && Number(cfg.behavior.publishWindowHours) > 0 ? Number(cfg.behavior.publishWindowHours) : 14;
  const externalInstances = Array.isArray(cfg.externalInstances) ? cfg.externalInstances : [];
  const now = Date.now();

  let rows;
  try { rows = chromeRows(); } catch (e) {
    const msg = '枚举 Chrome 实例失败：' + e.message;
    console.error('❌ ' + msg);
    appendLog(`[${reaper.stampLocal(now)}] mode=${MODE} apply=${APPLY ? 1 : 0} ERROR ${short(msg, 160)}`);
    return 2;
  }

  const lockSet = new Set(publock.list().filter((l) => !publock.isStale(l)).map((l) => l.ent + '/' + l.platform));
  const state = loadState();
  const seen = new Set();
  const items = [];

  for (const row of rows) {
    const port = Number(row.port);
    if (!port) continue;
    const udd = String(row.udd || '');
    const own = reaper.resolveOwnership({ udd, port, profilesRoot: PROFILES_ROOT, externalInstances, platforms });
    const key = own.key;
    seen.add(String(port));
    const heartbeat = readHeartbeat(udd, own.external);
    const lockKeys = own.kind === 'external'
      ? [own.key].concat(Array.isArray(own.external && own.external.lockKeys) ? own.external.lockKeys : [])
      : [own.key];
    const hasLock = lockKeys.some((k) => lockSet.has(k));
    const procAgeMs = row.createdAtMs ? now - Number(row.createdAtMs) : null;
    const visibleWindow = row.visibleWindow !== undefined ? !!row.visibleWindow
      : (row.headless ? false : null);

    let livePages = 0;
    let liveUrls = [];
    let loginOnly = false;
    let cdpError = null;
    try {
      const pages = await cdp.listPages(port, { httpMs: 1200 });
      livePages = idleClose.countLivePages(pages);
      liveUrls = (pages || []).map((p) => String(p && p.url || ''))
        .filter((u) => u && !reaper.BLANK_RE.test(u));
      loginOnly = reaper.loginPageOnly(liveUrls, own.platformDef);
    } catch (e) {
      cdpError = e.message;
      livePages = null;
    }

    const gated = own.kind === 'platform' && sessionState.GATED.includes(own.platform);
    let sessionProbe = null;
    if (gated && !cdpError && !hasLock && reaper.heartbeatStale(heartbeat, heartbeatTtlMs)
      && ((livePages || 0) === 0 || loginOnly)) {
      sessionProbe = await sessionState.probe(port, own.platform, { httpMs: 1500 });
    }

    const prev = state.ports[String(port)];
    const same = prev && String(prev.pid) === String(row.pid)
      && (!prev.createdAtMs || !row.createdAtMs || Math.abs(Number(prev.createdAtMs) - Number(row.createdAtMs)) <= 2000);
    const graceSince = same && Number(prev.since) > 0 ? Number(prev.since) : null;

    const verdict = reaper.classify({
      now, running: true, ownership: own, heartbeat, hasLock, livePages, cdpError,
      loginPageOnly: loginOnly,
      sessionState: sessionProbe ? sessionProbe.ok : null, gated,
      procAgeMs, maxAgeMin: Number(own.external && own.external.maxAgeMin) || 0,
      visibleWindow, reclaimAfterHours,
      inWindow: reaper.inPublishWindow({ now, startHour: windowStart, hours: windowHours }),
      graceSince, graceMin, heartbeatTtlMs,
    });

    const allThree = verdict.criteria.ownerless && verdict.criteria.heartbeatStale && verdict.criteria.outsideWindow;
    const definite = allThree && !hasLock && !cdpError && ((livePages || 0) === 0 || loginOnly);

    if (definite) {
      const g = reaper.graceFor(same ? prev : null, row, now);
      state.ports[String(port)] = { pid: row.pid, createdAtMs: row.createdAtMs || null, since: g.since, key };
    } else {
      delete state.ports[String(port)];
    }

    items.push({
      port, key, owner: own.kind === 'platform' ? key : (own.kind === 'external' ? '外部托管 ' + key : key),
      kind: own.kind, pid: row.pid, headless: !!row.headless,
      visibleWindow, mainWindowHandle: row.mainWindowHandle === undefined ? null : row.mainWindowHandle,
      mainWindowTitle: row.mainWindowTitle || '',
      purpose: purposeFor(own),
      startedAt: row.createdAtMs ? new Date(Number(row.createdAtMs)).toISOString() : null,
      heartbeatAt: heartbeat ? new Date(now - heartbeat.ageMs).toISOString() : null,
      ageMin: procAgeMs === null ? null : Math.round(procAgeMs / 60000),
      heartbeatAgeMin: heartbeat ? Math.round(heartbeat.ageMs / 60000) : null,
      heartbeatSrc: heartbeat ? heartbeat.src : null,
      hasLock, livePages, liveUrls: liveUrls.slice(0, 3), loginPageOnly: loginOnly, cdpError,
      levels: verdict.levels, criteria: verdict.criteria,
      verdict: verdict.verdict, reason: verdict.reason,
      sessionState: sessionProbe ? sessionProbe.ok : null,
      close: null,
    });
  }

  // 清掉本轮没再见到的端口（实例已自行退出）
  for (const p of Object.keys(state.ports)) if (!seen.has(String(p))) delete state.ports[p];

  const toReclaim = items.filter((x) => x.verdict === 'reclaim');
  if (APPLY) {
    for (const it of toReclaim) {
      try {
        await cdp.closeBrowser(it.port);
        let gone = false;
        const t0 = Date.now();
        while (Date.now() - t0 < 15000) {
          if (!(await portOpen(it.port, 600))) { gone = true; break; }
          await new Promise((r) => setTimeout(r, 700));
        }
        it.close = gone ? 'closed' : 'close-timeout';
        if (gone) delete state.ports[String(it.port)];
      } catch (e) {
        it.close = 'close-failed:' + short(e.message, 60);
      }
    }
  }

  try { saveState(state); } catch (e) {
    console.error('❌ ' + e.message);
    appendLog(`[${reaper.stampLocal(Date.now())}] mode=${MODE} apply=${APPLY ? 1 : 0} ERROR ${short(e.message, 160)}`);
    return 2;
  }

  // 实例登记快照（归属/用途/启动时间/最近活动/判定）——「登记」不是一张手抄表，而是每轮现算后落盘，
  //   端口随 enterprises.json 的 portOffsets 变化自动跟着变。读它比翻进程表快，也留了事后取证的账。
  try {
    const inv = {
      schema: 1, generatedAt: new Date(now).toISOString(), mode: MODE, apply: APPLY,
      instances: items.map((x) => ({
        port: x.port, owner: x.owner, kind: x.kind, purpose: x.purpose,
        pid: x.pid, startedAt: x.startedAt, heartbeatAt: x.heartbeatAt, heartbeatSrc: x.heartbeatSrc,
        visibleWindow: x.visibleWindow, mainWindowHandle: x.mainWindowHandle, mainWindowTitle: x.mainWindowTitle,
        hasLock: x.hasLock, livePages: x.livePages, loginPageOnly: x.loginPageOnly,
        verdict: x.verdict, levels: x.levels, reason: x.reason,
      })),
    };
    const tmp = DEFAULT_INVENTORY + '.tmp.' + process.pid;
    fs.mkdirSync(path.dirname(DEFAULT_INVENTORY), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(inv, null, 2), 'utf8');
    fs.renameSync(tmp, DEFAULT_INVENTORY);
  } catch (e) {
    console.error('⚠ 实例登记快照写入失败：' + e.message);
  }

  const reclaimed = items.filter((x) => x.verdict === 'reclaim' && x.close === 'closed');
  const kept = items.filter((x) => x.verdict === 'keep');
  const reported = items.filter((x) => x.verdict === 'report'
    || (APPLY && x.verdict === 'reclaim' && x.close !== 'closed'));
  const failed = items.filter((x) => x.verdict === 'reclaim' && x.close && x.close !== 'closed');

  const fmt = (x) => `${x.port}(${x.owner}) ${x.levels.length ? x.levels.join('/') : '—'}: ${short(x.reason, 120)}`;
  const parts = [
    `reclaim=${APPLY ? reclaimed.length : toReclaim.length}${APPLY ? '' : '(dry)'} keep=${kept.length} report=${reported.length}`,
  ];
  if (APPLY && reclaimed.length) parts.push('回收: ' + reclaimed.map(fmt).join('；'));
  else if (!APPLY && toReclaim.length) parts.push('可回收: ' + toReclaim.map(fmt).join('；'));
  if (kept.length) parts.push('保留: ' + kept.map(fmt).join('；'));
  if (reported.length) parts.push('报告/跳过: ' + reported.map(fmt).join('；'));
  if (failed.length) parts.push('⚠ 未关成: ' + failed.map((x) => `${x.port}:${x.close}`).join('；'));
  const logLine = `[${reaper.stampLocal(now)}] mode=${MODE} apply=${APPLY ? 1 : 0} ${parts.join(' | ')}`;
  appendLog(logLine);

  if (AS_JSON) {
    console.log(JSON.stringify({
      schema: 1, at: new Date(now).toISOString(), mode: MODE, apply: APPLY,
      graceMin, heartbeatTtlMin: Math.round(heartbeatTtlMs / 60000),
      publishWindow: { startHour: windowStart, hours: windowHours },
      counts: { reclaim: APPLY ? reclaimed.length : toReclaim.length, dry: !APPLY, keep: kept.length, report: reported.length, failed: failed.length },
      items,
    }, null, 2));
  } else {
    console.log(`陈旧 Chrome 实例回收  ${reaper.stampLocal(now)}  mode=${MODE}  apply=${APPLY ? '是' : '否（干跑）'}`);
    console.log(`判据：无主 ＋ 心跳超时（>${Math.round(heartbeatTtlMs / 60000)} 分钟）＋ 不在发布窗口（${windowStart}:00 起 ${windowHours} 小时）；宽限 ${graceMin} 分钟`);
    console.log(`通道 B：无发布锁 ＋（无可见窗口/长期无操作）＋ 已运行 ≥ ${reclaimAfterHours} 小时`);
    console.log('');
    if (!items.length) console.log('当前没有任何带 CDP 端口的 Chrome 实例。');
    else {
      console.log(['端口', '归属', 'pid', '无头', '可见窗', '年龄', '心跳', '锁', '活页', '结论', '依据'].join('\t'));
      for (const x of items.slice().sort((a, b) => a.port - b.port)) {
        const v = x.verdict === 'reclaim' ? (x.close === 'closed' ? '已回收' : (APPLY ? '应回收·未关成' : '可回收（干跑）')) : (x.verdict === 'keep' ? '保留' : '报告');
        console.log([
          x.port, x.owner, x.pid, x.headless ? '是' : '否',
          x.visibleWindow === null ? '?' : (x.visibleWindow ? '有' : '无'),
          x.ageMin === null ? '?' : x.ageMin + 'm',
          x.heartbeatAgeMin === null ? '无' : x.heartbeatAgeMin + 'm' + (x.heartbeatSrc ? '/' + x.heartbeatSrc : ''),
          x.hasLock ? '有' : '无', x.livePages === null ? '?' : (x.livePages + (x.loginPageOnly ? '(登录页)' : '')), v, short(x.reason, 90),
        ].join('\t'));
      }
    }
    console.log('');
    console.log(`日志：${LOG_FILE}`);
    if (!APPLY && toReclaim.length) console.log(`（干跑：${toReclaim.length} 个被判可回收；加 --apply 才真关）`);
  }

  return failed.length ? 1 : 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error('❌ ' + (e && e.stack || e));
  try { appendLog(`[${reaper.stampLocal(Date.now())}] mode=${MODE} ERROR ${short(e && e.message, 200)}`); } catch (_) {}
  process.exit(2);
});
