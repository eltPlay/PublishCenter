#!/usr/bin/env node
// scripts/test-auth-selfheal.js —— 「判未授权先自愈」的两级阶梯与护栏（1130）
//
// 事故背景：1130 示例企业E搜狐 sessionExpiresAt 过期 → 排期脚本判未授权 → 当日配额 6 砍到 4，
// 而登录态其实活着（点一次授权、未扫码即恢复）。修法＝判未授权先自愈：静默检测 → 不成才开窗。
//
// 本测试不启 9876、不开浏览器：用本地假 HTTP 服务扮演授权中心，把每个分支逼出来。
// 重点不是「能治好」，而是**几种绝不该做的事**：
//   · 检测被跳过（发布进行中）时绝不升级开窗——runAuth 是 forceRestart，会杀掉在跑的发布；
//   · 客户机承接的平台一律不碰；
//   · 30 分钟内不重复试（创作班/发布班会各调一次排期脚本）；
//   · 授权中心没起来时不抛异常、不写脏数据。
//
// ⚠ 每个用例用**独立的冷却台账**：共用一份会让「上一例刚试过」把下一例按冷却挡掉，
//   于是测试看起来红一片，其实是串味（1130 第一版就这么红过 10 条）。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-auth-selfheal.js
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT, 'publish-pipeline', 'out');
const { selfHeal, summarize, cardHealthy } = require(path.join(ROOT, 'publish-pipeline', 'lib', 'auth-selfheal.js'));
const { shouldSelfHeal } = require(path.join(__dirname, 'example_e_selfmedia_plan.js'));

const ENT = '自愈测试企业';
let caseN = 0;
const stateFiles = [];
function tmpState() {
  const p = path.join(OUT_DIR, `_test_auth_selfheal_${process.pid}_${++caseN}.json`);
  stateFiles.push(p);
  return p;
}
function cleanupState() {
  for (const p of stateFiles) { try { fs.rmSync(p, { force: true }); } catch (_) {} }
}

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass++; console.log('  ✅ ' + msg); }
  else { fail++; console.log('  ❌ ' + msg + (extra ? '  → ' + JSON.stringify(extra) : '')); }
}

const T = Date.now();
const healthy = (extra = {}) => ({ status: 'authorized', expiry: { kind: 'cookie', at: T + 7 * 86400000 }, err: null, ...extra });
const expired = (extra = {}) => ({ status: 'authorized', expiry: { kind: 'no-credential', at: null }, err: '未读到登录凭证 Cookie（尚未登录）', ...extra });

/**
 * 假授权中心。handlers.check / handlers.auth 可以就地改 cards，模拟「治好了/没治好」。
 * handlers.status(state) 在每次读状态前调用，用来模拟「后台过几轮才出结果」。
 * auth 若为 'hang' 就不回包，用于验证受理超时。
 */
function fakeCenter(cards0, handlers = {}) {
  const state = { cards: JSON.parse(JSON.stringify(cards0)), calls: [], cancelled: [], statusReads: 0 };
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    state.calls.push(req.method + ' ' + p);
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (p === '/api/status') {
      state.statusReads++;
      if (handlers.status) handlers.status(state);
      return send(200, { enterprise: ENT, cards: state.cards });
    }
    let m = /^\/api\/check\/([a-z]+)$/.exec(p);
    if (m) {
      const r = handlers.check ? handlers.check(m[1], state) : {};
      return send(200, r || { ok: false });
    }
    m = /^\/api\/auth\/([a-z]+)\/cancel$/.exec(p);
    if (m) {
      state.cancelled.push(m[1]);
      return send(200, { ok: true, cancelled: true, platform: m[1] });
    }
    m = /^\/api\/auth\/([a-z]+)$/.exec(p);
    if (m) {
      if (handlers.auth === 'hang') return;                  // 不回包：等客户端超时
      const r = handlers.auth ? handlers.auth(m[1], state) : { ok: true };
      if (r === 'hang') return;                              // 按次不回包（窗口起了但响应丢了）
      if (r && r.__code) return send(r.__code, r.body || {});
      return send(200, r || { ok: true });
    }
    return send(404, { error: 'not found' });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      state.port = server.address().port;
      state.close = () => new Promise((done) => {
        if (server.closeAllConnections) server.closeAllConnections();
        server.close(() => done());
      });
      resolve(state);
    });
  });
}

const quiet = () => {};
const fast = {
  checkTimeoutMs: 1500,
  windowStartTimeoutMs: 400,     // 只等「窗起来」的回包
  windowTimeoutMs: 900,          // 开窗后的总预算
  pollMs: 40,
  verifyTimeoutMs: 1500,
  cooldownMs: 30 * 60000,
};

(async () => {
  console.log('== 一、shouldSelfHeal 纯判据（回溯查询护栏）==');
  const base = { phase: 'A', skipped: false, remaining: 900, unauthorized: ['sohu'] };
  ok(shouldSelfHeal({ ...base, date: '2026-11-30', today: '2026-11-30' }) === true, '今天 + 有未授权 → 自愈');
  ok(shouldSelfHeal({ ...base, date: '2026-12-01', today: '2026-11-30' }) === true, '将来日期 → 自愈');
  ok(shouldSelfHeal({ ...base, date: '2026-11-29', today: '2026-11-30' }) === false, '目标日早于今天（回溯对账）→ 绝不自愈');
  ok(shouldSelfHeal({ ...base, date: '2026-11-30', today: '2026-11-30', skipped: true }) === false, '跳过日（周末/节假日）→ 不自愈');
  ok(shouldSelfHeal({ ...base, date: '2026-11-30', today: '2026-11-30', phase: 'outside' }) === false, '合同期外 → 不自愈');
  ok(shouldSelfHeal({ ...base, date: '2026-11-30', today: '2026-11-30', remaining: 0 }) === false, '额度已满 → 不自愈');
  ok(shouldSelfHeal({ ...base, date: '2026-11-30', today: '2026-11-30', unauthorized: [] }) === false, '全授权 → 不自愈');
  ok(shouldSelfHeal({ ...base, date: '乱写', today: '2026-11-30' }) === false, '非法日期 → 不自愈且不抛');
  ok(shouldSelfHeal({ ...base, date: new Date(2026, 10, 30), today: new Date(2026, 10, 30) }) === true, 'Date 对象与字符串等价');

  console.log('\n== 二、A 级静默检测就治好（不开窗）==');
  {
    const c = await fakeCenter({ sohu: expired() }, {
      check: (pf, st) => { st.cards[pf] = healthy(); return { ok: true }; },
    });
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.healed.length === 1 && r.healed[0].rung === 'check', 'healed rung=check', r);
    ok(!c.calls.some((x) => x === 'POST /api/auth/sohu'), '窗口接口一次都没调', c.calls);
    ok(r.failed.length === 0, '无失败');
    await c.close();
  }

  console.log('\n== 三、A 不成 → B 开窗治好 ==');
  {
    const c = await fakeCenter({ sohu: expired() }, {
      check: () => ({ ok: false }),                                  // 检测判未授权
      auth: (pf, st) => { st.cards[pf] = healthy(); return { ok: true, started: true }; },
    });
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.healed.length === 1 && r.healed[0].rung === 'window', 'healed rung=window', r);
    ok(c.calls.filter((x) => x === 'POST /api/auth/sohu').length === 1, '授权窗只开一次', c.calls);
    ok(c.cancelled.length === 0, '没发多余的 cancel');
    await c.close();
  }

  console.log('\n== 四、受理没回包（窗口没起来）→ 轮询到预算 → cancel 收尾 ==');
  {
    const c = await fakeCenter({ sohu: expired() }, {
      check: () => ({ ok: false }),
      auth: (pf, st) => { st.cards[pf] = { status: 'authorizing', expiry: {}, err: null }; return 'hang'; },
    });
    const t0 = Date.now();
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    const dt = Date.now() - t0;
    ok(r.failed.length === 1 && /内未完成/.test(r.failed[0].reason), 'failed 原因为预算内未完成', r.failed);
    ok(c.cancelled.includes('sohu'), '超时后发了 cancel', c.cancelled);
    ok(dt >= 700 && dt < 6000, `总耗时受预算约束（${dt}ms）`);
    await c.close();
  }

  console.log('\n== 四之二、★今晚事故形状：POST 秒回 200，但状态卡一直停在 authorizing ==');
  {
    // 1130 实况：/api/auth 立刻 200（started() 就把 Promise 解决了），runAuth 在后台长跑。
    // 旧实现按「返回即结束」读一次状态就判失败 → 10 个平台各开一窗、全留 authorizing。
    // 新实现必须：轮询到预算 → 判未完成 → 发 cancel，并且**只开这一次窗**。
    const c = await fakeCenter({ sohu: expired() }, {
      check: () => ({ ok: false }),
      auth: (pf, st) => { st.cards[pf] = { status: 'authorizing', expiry: {}, err: null }; return { ok: true, started: true }; },
    });
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.failed.length === 1 && /未完成/.test(r.failed[0].reason), '判「预算内未完成」而不是「返回即失败」', r.failed);
    ok(c.calls.filter((x) => x === 'POST /api/auth/sohu').length === 1, '窗只开一次', c.calls);
    ok(c.cancelled.includes('sohu'), '预算到点后 cancel 收窗（不留 authorizing 僵尸）', c.cancelled);
    ok(c.statusReads >= 4, `确实轮询了状态（${c.statusReads} 次）`);
    await c.close();
  }

  console.log('\n== 四之三、异步：轮询若干轮后后台自己成功 → 判恢复 ==');
  {
    const c = await fakeCenter({ sohu: expired() }, {
      check: () => ({ ok: false }),
      auth: (pf, st) => { st.cards[pf] = { status: 'authorizing', expiry: {}, err: null }; return { ok: true, started: true }; },
      // 第 6 次读状态起变成已授权（模拟 runAuth 后台检测成功）
      status: (st) => {
        if (st.statusReads >= 6 && st.cards.sohu.status === 'authorizing') st.cards.sohu = healthy();
      },
    });
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.healed.length === 1 && r.healed[0].rung === 'window', '轮询等到后台成功 → healed window', r);
    ok(c.cancelled.length === 0, '成功了就不发 cancel', c.cancelled);
    await c.close();
  }

  console.log('\n== 四之四、平台数超上限 → 整单拒绝，一个都不治 ==');
  {
    const c = await fakeCenter({ sohu: expired(), baijiahao: expired(), zhihu: expired() }, {});
    const r = await selfHeal({
      enterprise: ENT, platforms: ['sohu', 'baijiahao', 'zhihu'], port: c.port,
      statePath: tmpState(), log: quiet, maxPlatforms: 2, ...fast,
    });
    ok(!!r.reason && /超单次上限/.test(r.reason), 'reason 记拒绝原因', r.reason);
    ok(!c.calls.some((x) => x.startsWith('POST')), '零写动作（不做静默裁剪）', c.calls);
    await c.close();
  }

  console.log('\n== 五、安全线：检测被跳过（发布进行中）→ 绝不升级开窗 ==');
  {
    const c = await fakeCenter({ sohu: expired() }, {
      check: () => ({ ok: false, skipped: true, msg: '发布进行中，跳过检测' }),
      auth: (pf, st) => { st.cards[pf] = healthy(); return { ok: true }; },
    });
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.failed.length === 1 && r.failed[0].terminal === true, 'failed 标记 terminal', r.failed);
    ok(!c.calls.some((x) => x === 'POST /api/auth/sohu'), '没有开窗（否则会杀掉在跑的发布实例）', c.calls);
    await c.close();
  }

  console.log('\n== 六、客户机承接的平台一律不碰 ==');
  {
    const c = await fakeCenter({ sohu: expired({ client: { machine: '客户机B' } }) }, {});
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.skipped.length === 1 && /客户机/.test(r.skipped[0].reason), 'skipped 记客户机承接', r.skipped);
    ok(!c.calls.some((x) => x.startsWith('POST')), '没有任何写动作', c.calls);
    await c.close();
  }

  console.log('\n== 七、403（9876 侧跨机互斥）→ 记跳过，不反复重试 ==');
  {
    const c = await fakeCenter({ sohu: expired() }, {
      check: () => ({ ok: false }),
      auth: () => ({ __code: 403, body: { error: '已交给客户机承接，公司机不得再授权' } }),
    });
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.skipped.length === 1 && /客户机/.test(r.skipped[0].reason), '403 → skipped', r.skipped);
    await c.close();
  }

  console.log('\n== 八、冷却：30 分钟内第二次调用直接跳过 ==');
  {
    const sp = tmpState();
    const c = await fakeCenter({ sohu: expired() }, { check: () => ({ ok: false }), auth: 'hang' });
    const first = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: sp, log: quiet, ...fast });
    const before = c.calls.length;
    const second = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: sp, log: quiet, ...fast });
    ok(first.failed.length === 1, '第一次真试了', first.failed);
    ok(second.skipped.length === 1 && /冷却/.test(second.skipped[0].reason), '第二次被冷却挡住', second.skipped);
    ok(c.calls.length === before + 1, '第二次只读了状态、没再开窗', c.calls.slice(before));
    const third = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: sp, log: quiet, force: true, ...fast });
    ok(third.failed.length === 1, 'force 绕过冷却', third.failed);
    await c.close();
  }

  console.log('\n== 八之二、state=trying：5 分钟内拦住（并发防重），过期放行（上次崩了）==');
  {
    const sp = tmpState();
    const mk = (at) => { fs.mkdirSync(path.dirname(sp), { recursive: true }); fs.writeFileSync(sp, JSON.stringify({ [`${ENT}|sohu`]: { at, state: 'trying', rung: '', result: '' } }), 'utf8'); };

    mk(Date.now() - 60000);                       // 1 分钟前：另一个进程正在跑
    const c1 = await fakeCenter({ sohu: healthy() }, {});
    const r1 = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c1.port, statePath: sp, log: quiet, ...fast });
    // 注意：healthy 卡会先被「状态卡已授权」挡住，所以这里用 expired 卡才能走到 trying 判据
    await c1.close();

    mk(Date.now() - 60000);
    const c2 = await fakeCenter({ sohu: expired() }, { check: () => ({ ok: false }), auth: 'hang' });
    const r2 = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c2.port, statePath: sp, log: quiet, ...fast });
    ok(r2.skipped.length === 1 && /另一进程正在处理/.test(r2.skipped[0].reason), '1 分钟前的 trying → 拦住', r2.skipped);
    ok(!c2.calls.some((x) => x.startsWith('POST')), '零写动作', c2.calls);
    await c2.close();

    mk(Date.now() - 20 * 60000);                  // 20 分钟前的 trying：当上次崩了
    const c3 = await fakeCenter({ sohu: expired() }, { check: () => ({ ok: false }), auth: 'hang' });
    const r3 = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c3.port, statePath: sp, log: quiet, ...fast });
    ok(r3.failed.length === 1 || r3.healed.length === 1, '20 分钟前的 trying → 放行重试（不永久卡死）', r3);
    ok(c3.calls.some((x) => x.startsWith('POST')), '确实动手了', c3.calls);
    await c3.close();
  }

  console.log('\n== 九、allowWindow=false：只做静默检测 ==');
  {
    const c = await fakeCenter({ sohu: expired() }, { check: () => ({ ok: false }), auth: (pf, st) => { st.cards[pf] = healthy(); return { ok: true }; } });
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, allowWindow: false, ...fast });
    ok(r.failed.length === 1, '未恢复记失败', r.failed);
    ok(!c.calls.some((x) => x === 'POST /api/auth/sohu'), '一次窗口都没开', c.calls);
    await c.close();
  }

  console.log('\n== 十、授权中心没起来：不抛、不写脏数据 ==');
  {
    const sp = tmpState();
    let r, err = null;
    try {
      r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: 1, statePath: sp, log: quiet, ...fast });
    } catch (e) { err = e; }
    ok(!err, '没有抛异常', err && err.message);
    ok(r && !!r.unreachable, 'unreachable 有原因', r);
    ok(!fs.existsSync(sp), '没留下冷却台账（下次还能立刻重试）');
  }

  console.log('\n== 十一、状态卡已授权 → 不动它 ==');
  {
    const c = await fakeCenter({ sohu: healthy() }, {});
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.skipped.length === 1 && /已授权/.test(r.skipped[0].reason), 'skipped 已授权', r.skipped);
    ok(!c.calls.some((x) => x.startsWith('POST')), '零写动作', c.calls);
    ok(cardHealthy(healthy(), T) && !cardHealthy(expired(), T), 'cardHealthy 判据正反都对');
    ok(typeof summarize(r) === 'string' && summarize(null) === '自愈未执行', 'summarize 不抛');
    await c.close();
  }

  console.log('\n== 十二、多平台：治好一个、另一个真死了 ==');
  {
    const c = await fakeCenter({ sohu: expired(), baijiahao: expired() }, {
      check: (pf, st) => { if (pf === 'sohu') st.cards[pf] = healthy(); return { ok: true }; },
      auth: () => ({ ok: true }),                                    // 开窗也不管用（模拟要扫码）
    });
    const r = await selfHeal({ enterprise: ENT, platforms: ['sohu', 'baijiahao'], port: c.port, statePath: tmpState(), log: quiet, ...fast });
    ok(r.healed.length === 1 && r.healed[0].platform === 'sohu', 'sohu 恢复', r.healed);
    ok(r.failed.length === 1 && r.failed[0].platform === 'baijiahao', 'baijiahao 记未恢复', r.failed);
    ok(r.ok === false, '有失败时 ok=false（调用方据此报「需人工扫码」）', { ok: r.ok });
    await c.close();
  }

  cleanupState();
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  cleanupState();
  console.error('测试自身崩了：' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
