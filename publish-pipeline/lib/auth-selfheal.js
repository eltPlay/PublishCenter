// lib/auth-selfheal.js —— 「判未授权」时先自愈一次，别直接把当日配额砍掉（1130）
//
// 为什么要有：1130 示例企业E搜狐 `sessionExpiresAt=11-28 18:13` 过期 → `example_e_selfmedia_plan.js`
// 判未授权 → 当日目标从 6 条砍到 4 条（每家每平台每天 ≤2 的天花板下，搜狐 lane 直接消失）。
// 实际登录态好好活着：点一次重新授权、**全程没扫码**，18:55:50 自动判成功、ppinf 重签到 12-07。
// 同一个坑 1023 示例企业A搜狐也踩过，`规范/发布管线-9876与实例.md` 早有定论——只是没人把它落进自动流程，
// 所以每过一段时间就要人肉发现一次。本模块就是那条定论的自动化版本。
//
// 两级阶梯（从便宜到贵，能停就停）：
//   A「静默检测」POST /api/check/<pf>：无头、不开窗、几十秒。走的是 server.js::quickCheck，
//     带 warm-up 二次读（首读 0 命中 → 重导航 → 再读）和 API probe 复审，**正是让 ppinf 当场重签
//     的那条路径**。到期日过了但会话还活着的，绝大多数在这一级就恢复了。
//   B「授权窗」POST /api/auth/<pf>：A 不成才开窗（用户 1130 明确要的动作）。注意这个接口
//     **只受理、不等结果**（见下方 rung B 处的注释，server.js 的 started 回调把它变成立即 200），
//     所以 B 级自己轮询 /api/status 等它出终态；预算到点还没完就 POST /api/auth/<pf>/cancel 收窗——
//     不能让一个没人扫码的窗在桌面上杵满 10 分钟（server.js 的 AUTH_TIMEOUT_MS=600s），
//     那会把早班后续步骤一起拖住。
//
// 铁律（都是踩过的）：
//   · 只治调用方点名的平台：platforms 列表说了算，本模块不自己扩大范围（少治＝干净，多治＝事故）。
//   · 客户机承接的平台一律不碰：重新授权会把客户机在线会话挤掉（1012 示例企业D头条），9876 也会 403。
//   · 同企业×平台 30 分钟内只试一次：创作班/发布班两个进程会各调一次排期脚本，不打群架。
//     第一次尝试**先记账再动手**，进程崩了也不会变成无冷却。
//   · 检测被跳过（发布进行中/已在检测授权中）→ 到此为止，**绝不升级到开窗**：runAuth 是
//     forceRestart，会把正在跑的发布实例直接杀掉。
//   · 任何失败都不抛异常：自愈是尽力而为，不能把排期脚本的退出码搞脏（它要判「配置坏了」）。

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const { writeJsonAtomic } = require('./atomic-write');
const ports = require('../auth-manager/ports');

const ROOT = path.resolve(__dirname, '..', '..');
const STATE_PATH = path.join(ROOT, 'publish-pipeline', 'out', 'auth-selfheal-state.json');

const DEFAULTS = {
  checkTimeoutMs: 150000,     // 静默检测：单平台实测几十秒；15 平台全量串行约 82s
  windowStartTimeoutMs: 90000,// 只等「窗口起来」的回包：POST /api/auth 是受理制，不是等结果（见 rung B）
  windowTimeoutMs: 240000,    // 开窗后的总预算：会话活着通常几轮轮询内成功；真死了等到 10 分钟也没人扫
  pollMs: 3000,               // 轮询 /api/status 的间隔
  verifyTimeoutMs: 20000,     // 读状态接口的超时
  cooldownMs: 30 * 60000,
  busyMs: 5 * 60000,          // state='trying' 的有效期：超过就算上次进程崩了，放行重试
  maxPlatforms: 5,            // 单次最多治几个平台（1130 事故：CLI 自动探测一次点了 10 个）
  allowWindow: true,
  force: false,
};

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** 单次 HTTP 调用。超时抛 code=ETIMEDOUT，连接失败抛原错误（调用方按 unreachable 处理）。 */
function httpJson({ port, method = 'GET', path: p, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const req = http.request(
      { host: '127.0.0.1', port, path: p, method, timeout: timeoutMs, headers: { 'content-length': 0 } },
      (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { buf += d; });
        res.on('end', () => {
          let body = null;
          try { body = JSON.parse(buf); } catch (_) { /* 非 JSON 由调用方按不可解析处理 */ }
          resolve({ status: res.statusCode, body, raw: buf });
        });
      }
    );
    req.on('timeout', () => {
      timedOut = true;
      req.destroy(new Error(`超时 ${timeoutMs}ms`));
    });
    req.on('error', (e) => {
      if (timedOut) { const err = new Error(`超时 ${timeoutMs}ms`); err.code = 'ETIMEDOUT'; return reject(err); }
      reject(e);
    });
    req.end();
  });
}

/** 状态卡是否「够健康」——够健康就不再动它。 */
function cardHealthy(card, now) {
  if (!card || card.status !== 'authorized') return false;
  const exp = card.expiry || {};
  if (exp.kind === 'no-credential') return false;
  if (typeof exp.at === 'number' && exp.at > 0 && exp.at < now) return false;
  return true;
}

/** 卡片上「为什么不健康」的人话（写日志/回报用，别让人对着灰卡猜）。 */
function cardWhy(card) {
  if (!card) return '状态卡缺失';
  if (card.status !== 'authorized') return card.err || `status=${card.status}`;
  const exp = card.expiry || {};
  if (exp.kind === 'no-credential') return card.err || '未读到登录凭证 Cookie';
  if (typeof exp.at === 'number' && exp.at > 0) return `到期日已过（${new Date(exp.at).toISOString().slice(0, 10)}）`;
  return '未授权';
}

function readState(p) {
  try {
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    return (d && typeof d === 'object') ? d : {};
  } catch (_) { return {}; }
}

function markAttempt(statePath, key, rec) {
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const s = readState(statePath);
    s[key] = rec;
    writeJsonAtomic(statePath, s);
  } catch (_) { /* 台账写不进去不该阻断自愈本身 */ }
}

function attemptOf(statePath, key) {
  const rec = readState(statePath)[key];
  return (rec && typeof rec === 'object') ? rec : null;
}

/**
 * 自愈主入口。永不 reject——结果全在返回值里。
 *
 * @param {object} opts
 * @param {string} opts.enterprise  企业全名（与 auth-state/<企业>.json 同名）
 * @param {string[]} opts.platforms 判定「未授权」的平台键（调用方的判据说了算，本模块不复议）
 * @param {function} [opts.log]     日志回调（排期脚本传 stderr/文件写入器，别污染 --json 的 stdout）
 * @param {boolean} [opts.allowWindow] 允许升级到开窗（false＝只做静默检测）
 * @param {boolean} [opts.force]    忽略冷却，强制再试
 * @param {function} [opts.request] 注入式 HTTP（测试用假服务）
 * @param {function} [opts.now]     注入式时钟
 * @param {string} [opts.statePath] 冷却台账路径
 * @param {number} [opts.port]      9876（默认从 auth-manager/ports.js 取，副本空间自动换 10876）
 *
 * @returns {Promise<{ok:boolean, port:number, enterprise:string, unreachable:string|null,
 *   healed:Array, failed:Array, skipped:Array}>}
 */
async function selfHeal(opts = {}) {
  const o = Object.assign({}, DEFAULTS, opts);
  const log = typeof o.log === 'function' ? o.log : () => {};
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const request = typeof o.request === 'function' ? o.request : httpJson;
  const port = Number(o.port) || ports.publishCenterPort();
  const statePath = o.statePath || STATE_PATH;
  const enterprise = String(o.enterprise || '').trim();
  const targets = Array.from(new Set((o.platforms || []).filter(Boolean)));

  const out = { ok: false, port, enterprise, unreachable: null, healed: [], failed: [], skipped: [] };
  if (!enterprise || !targets.length) {
    out.reason = '没有要治的平台';
    return out;
  }
  // 批量护栏（1130 事故直接产物）：一次只治「真正在用」的三两个平台。给一长串就整单拒绝，
  // 不做「截前 N 个」的静默裁剪——裁剪会让调用方以为全治了，比拒绝更糟。
  if (targets.length > o.maxPlatforms) {
    out.reason = `平台数 ${targets.length} 超单次上限 ${o.maxPlatforms}，拒绝批量自愈（只治真正在用的平台，别拿 auth-state 全量扫）`;
    log('   ✗ ' + out.reason);
    return out;
  }

  const statusPath = '/api/status?enterprise=' + encodeURIComponent(enterprise);
  const readCards = async () => {
    const r = await request({ port, method: 'GET', path: statusPath, timeoutMs: o.verifyTimeoutMs });
    const cards = r && r.body && r.body.cards;
    return (cards && typeof cards === 'object') ? cards : null;
  };
  /** 读单张卡；读不到就返回 null（调用方保留手上的旧卡，别给假结论）。 */
  const readOne = async (pf) => {
    const m = await readCards();
    return m ? (m[pf] || null) : null;
  };

  let cards;
  try {
    cards = await readCards();
  } catch (e) {
    out.unreachable = e.message;
    log(`   ⚠ 授权中心 ${port} 读不到状态（${e.message}）——自愈跳过，先确认发布中心在跑`);
    return out;
  }
  if (!cards) {
    out.unreachable = '状态接口返回不可解析';
    log(`   ⚠ 授权中心 ${port} 状态接口返回不可解析——自愈跳过`);
    return out;
  }

  for (const pf of targets) {
    const key = enterprise + '|' + pf;
    let card = cards[pf];
    const t = now();

    // 已经健康：别多此一举（调用方判据与状态卡不一致时这里会先兜住一次）
    if (cardHealthy(card, t)) {
      out.skipped.push({ platform: pf, reason: '状态卡已授权' });
      log(`   · ${pf} 状态卡已授权，无需自愈`);
      continue;
    }
    // 客户机承接：重新授权会挤掉客户机在线会话
    if (card && card.client) {
      out.skipped.push({ platform: pf, reason: `客户机 ${card.client.machine || ''} 承接，公司机不授权` });
      log(`   · ${pf} 由客户机承接（${card.client.machine || '未知机'}），不碰`);
      continue;
    }
    // 冷却 / 正在处理
    //   · 普通成功/失败记录：30 分钟内不再试（创作班与发布班会各调一次排期脚本）。
    //   · state='trying'（上一次正在跑就退出了）：5 分钟内视为**别的进程还在处理**，拦住；
    //     超过 5 分钟按「上次崩了」放行——一次自愈最长也就 check 150s + 窗 240s。
    //     ⚠ 别把 trying 一律无视：那等于两个进程并行时各开一个窗（1130 事故的并发版本）。
    const prev = attemptOf(statePath, key);
    if (!o.force && prev && typeof prev.at === 'number') {
      const age = t - prev.at;
      const busy = prev.state === 'trying';
      const limit = busy ? o.busyMs : o.cooldownMs;
      if (age < limit) {
        const min = Math.max(1, Math.ceil((limit - age) / 60000));
        const reason = busy ? `另一进程正在处理（${min} 分钟后仍未更新视为已崩）` : `冷却中（${min} 分钟后可再试）`;
        out.skipped.push({ platform: pf, reason });
        log(`   · ${pf} ${reason}——跳过`);
        continue;
      }
    }

    const before = cardWhy(card);
    log(`   ▸ ${pf} 判未授权（${before}），开始自愈`);

    // 先记账再动手：两进程并行时第二个直接看到冷却，不会重复开窗
    markAttempt(statePath, key, { at: t, state: 'trying', rung: '', result: '' });

    // ── A. 静默检测（无头，不开窗）
    let rung = 'check';
    let aRes = null;
    try {
      aRes = await request({
        port, method: 'POST', path: `/api/check/${pf}?enterprise=` + encodeURIComponent(enterprise),
        timeoutMs: o.checkTimeoutMs,
      });
    } catch (e) {
      log(`     A 静默检测失败：${e.message}`);
    }
    const aBody = (aRes && aRes.body) || {};
    // 检测被跳过（发布进行中 / 已在检测或授权中）：学到的东西为零，且**绝不能**升级到开窗
    // ——runAuth 是 forceRestart，会把正在跑的发布实例连根拔起。
    if (aBody.skipped === true) {
      const why = aBody.msg || '检测被跳过';
      out.failed.push({ platform: pf, rung, reason: why, terminal: true });
      markAttempt(statePath, key, { at: now(), state: 'done', rung, result: 'skipped:' + why });
      log(`     A 跳过（${why}）——不升级开窗，避免打断在跑的任务`);
      continue;
    }
    try { card = (await readOne(pf)) || card; } catch (_) { /* 读不到就按旧卡判，不给假结论 */ }
    const afterCheck = card;
    cards[pf] = afterCheck;
    if (cardHealthy(afterCheck, now())) {
      out.healed.push({ platform: pf, rung, before, after: '已授权' });
      markAttempt(statePath, key, { at: now(), state: 'done', rung, result: 'healed' });
      log(`     ✅ A 静默检测即恢复（未开窗）`);
      continue;
    }

    // ── B. 开一次授权窗
    if (!o.allowWindow) {
      out.failed.push({ platform: pf, rung: 'check', reason: cardWhy(afterCheck) });
      markAttempt(statePath, key, { at: now(), state: 'done', rung: 'check', result: 'still-unauthorized' });
      log(`     ✗ A 未恢复（${cardWhy(afterCheck)}），且本次不允许开窗`);
      continue;
    }
    rung = 'window';
    const tB = now();
    const budgetS = Math.round(o.windowTimeoutMs / 1000);
    log(`     → 静默检测未恢复，开一次授权窗（预算 ${budgetS}s）`);

    // ⚠ 关键：`POST /api/auth/<pf>` **不是阻塞的**。server.js 里
    //   `runAuth(ent, platform, err => err ? reject(err) : resolve())` 的第三个形参是 `started()`，
    //   而 `started()` 在窗口归位后就被无条件调用一次 → 无参调用 ⇒ err=undefined ⇒ **resolve()**。
    //   所以它 200 只代表「窗起来了」，runAuth 还在后台轮询检测（最长 600s）。
    //   1130 我按「返回即结束」用，10 个平台各开一窗、全判成失败（状态卡还停在 authorizing）——
    //   自愈脚本差点变成开窗机器。正确用法＝发完 POST 后**轮询 /api/status**，等 status 离开 authorizing/checking。
    let bRes = null;
    let bErr = null;
    try {
      bRes = await request({
        port, method: 'POST', path: `/api/auth/${pf}?enterprise=` + encodeURIComponent(enterprise),
        timeoutMs: o.windowStartTimeoutMs,
      });
    } catch (e) { bErr = e; }

    const bBody = (bRes && bRes.body) || {};
    if (bRes && bRes.status === 403) {
      out.skipped.push({ platform: pf, reason: bBody.error || '客户机承接，公司机不得授权' });
      markAttempt(statePath, key, { at: now(), state: 'done', rung, result: 'client-scope' });
      log(`     · B 被拒（客户机承接）：${bBody.error || ''}`);
      continue;
    }
    if (bRes && bRes.status === 409) {
      out.failed.push({ platform: pf, rung, reason: bBody.error || '该平台授权进行中' });
      markAttempt(statePath, key, { at: now(), state: 'done', rung, result: 'inflight' });
      log(`     · B 受理失败：${bBody.error || '授权进行中'}`);
      continue;
    }
    // 连接类错误（9876 挂了/被拒）：别傻等满预算，立刻收手
    if (bErr && bErr.code !== 'ETIMEDOUT') {
      out.failed.push({ platform: pf, rung, reason: '授权请求失败：' + bErr.message });
      markAttempt(statePath, key, { at: now(), state: 'done', rung, result: 'request-failed' });
      log(`     ✗ B 请求失败：${bErr.message}`);
      continue;
    }

    // 轮询等它自己出结果（窗口响应丢了也照轮——runAuth 可能已经在跑）
    let last = null;
    let cancelNeeded = false;
    const deadline = tB + o.windowTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(Math.min(o.pollMs, Math.max(0, deadline - Date.now())));
      try { last = (await readOne(pf)) || last; } catch (_) { /* 单次读失败不结束轮询 */ }
      if (last && last.status !== 'authorizing' && last.status !== 'checking') break;
      cancelNeeded = true;                       // 一直在授权中＝最后大概率要收窗
    }
    if (last) card = last;

    if (cardHealthy(card, now())) {
      out.healed.push({ platform: pf, rung, before, after: '已授权' });
      markAttempt(statePath, key, { at: now(), state: 'done', rung, result: 'healed' });
      log(`     ✅ B 授权窗恢复（${Math.round((now() - tB) / 1000)}s）`);
      continue;
    }

    // 没治好：还在授权中就 cancel（别留僵尸窗），已落终态就只记账
    const stillRunning = !card || card.status === 'authorizing' || card.status === 'checking';
    if (stillRunning || cancelNeeded) {
      log(`     ✗ B ${budgetS}s 内未出结果，发 cancel 收尾`);
      try {
        await request({
          port, method: 'POST',
          path: `/api/auth/${pf}/cancel?enterprise=` + encodeURIComponent(enterprise),
          timeoutMs: 15000,
        });
      } catch (e) { log(`       cancel 也没成功：${e.message}（窗口可能还开着，需人工看一眼）`); }
      try { card = (await readOne(pf)) || card; } catch (_) {}
    }
    const why = stillRunning ? `授权窗 ${budgetS}s 内未完成（${cardWhy(card)}）` : cardWhy(card);
    out.failed.push({ platform: pf, rung, reason: why });
    markAttempt(statePath, key, { at: now(), state: 'done', rung, result: 'still-unauthorized' });
    log(`     ✗ B 未恢复（${why}）——需人工扫码/换号`);
  }

  out.ok = out.failed.length === 0 && out.skipped.length === 0 && out.healed.length > 0;
  return out;
}

/** 一行摘要（日志用）。 */
function summarize(r) {
  if (!r) return '自愈未执行';
  if (r.unreachable) return `自愈跳过：授权中心不可用（${r.unreachable}）`;
  const parts = [];
  if (r.healed.length) parts.push('恢复 ' + r.healed.map((x) => `${x.platform}(${x.rung === 'check' ? '静默检测' : '授权窗'})`).join('/'));
  if (r.failed.length) parts.push('未恢复 ' + r.failed.map((x) => `${x.platform}(${x.reason})`).join('/'));
  if (r.skipped.length) parts.push('跳过 ' + r.skipped.map((x) => `${x.platform}(${x.reason})`).join('/'));
  return parts.length ? parts.join('；') : '无事可做';
}

module.exports = { selfHeal, summarize, cardHealthy, cardWhy, httpJson, STATE_PATH, DEFAULTS };
