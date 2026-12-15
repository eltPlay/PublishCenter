#!/usr/bin/env node
// scripts/test-revoke-guards.js —— 收回授权（/api/auth/<平台>/revoke）护栏回归测试
//
// 前置：9876 授权中心在跑（本脚本只发 HTTP 请求，不碰真实企业的授权）。
// 做法：自建一个临时测试企业「撤销测试」，用假 profile 造出「已授权」状态，逐条断言：
//   ② 该平台发布锁被占用     → 409，不许删            （默认跑：确定性，不开浏览器）
//   ③ 无占用时               → 200，授权态转 unauthorized、profile 目录被删（同上）
//   ① 授权进行中(有 inflight) → 409，不许删            （仅 --with-auth：要真起一个授权窗口）
// 跑完自动清理（删测试企业 + profile）。全程不触碰真实企业。
//
// 1014 为什么要拆（改这里前先读）：
//   本测试自 0914 写下后**从没被自动跑过**，而它在 9876 没起时 `print 跳过 + exit 0`——
//   「跑了、其实一条都没验」被记成通过，攒出 3 条真失败没人看见（补进 selfcheck「1ac」当天就暴露）。
//   ① 那条还有一层：它假设「发起授权后睡 1500ms，inflight 还在」——假企业的授权流程几百毫秒就
//   自己结束了，睡完再收回当然放行，于是 ① 常年测的是「没有授权中」这种假场景。真要在授权中窗口里
//   验护栏，得盯着 /api/status 看到 authorizing 再当场收回，而那必然弹一个真浏览器——
//   不适合放进每次自检（自检在 00:00 瘦身任务里也跑）。故 ① 移到显式 --with-auth，人工在场时跑。
//
// 用法: node scripts/test-revoke-guards.js [--with-auth]
//   退出码：0=跑过的断言全过（① 未跑时在末行标 UNVERIFIED=1）；1=有断言失败；2=9876 没起（什么都没验）
const fs = require('fs');
const path = require('path');
const http = require('http');
const store = require(path.join(__dirname, '..', 'auth-manager', 'store.js'));
const publock = require(path.join(__dirname, '..', 'lib', 'publock.js'));

const ENT = '撤销测试';
const PLAT = 'channels';
const PORT = 9876;
const WITH_AUTH = process.argv.includes('--with-auth');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0, unverified = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg); }
  else { fail++; console.log('  ❌ ' + msg); }
}

function req(method, p) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, timeout: 15000 }, (res) => {
      let d = '';
      res.on('data', (c) => d += c);
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (e) {} resolve({ code: res.statusCode, body: j, raw: d.slice(0, 200) }); });
    });
    r.on('error', (e) => resolve({ code: 0, err: e.message }));
    r.on('timeout', () => { r.destroy(); resolve({ code: 0, err: 'timeout' }); });
    r.end();
  });
}

// 每个用例前重造 profile：上一条用例把目录删掉后，下一条的「不许删」断言才有意义（否则失败会级联掩盖）
function setup() {
  const es = store.loadEnterprises();
  if (!es.list.includes(ENT)) store.addEnterprise(ENT);
  store.setPlatformState(ENT, PLAT, { status: 'authorized', lastCheck: Date.now(), url: 'https://x', err: null });
  const pdir = store.profileDir(ENT, PLAT);
  fs.mkdirSync(path.join(pdir, 'Default', 'Network'), { recursive: true });
  fs.writeFileSync(path.join(pdir, 'Default', 'Network', 'Cookies'), 'FAKE');
  return pdir;
}
function cleanup() {
  try { store.removeEnterprise(ENT, true); } catch (e) {}
}

async function cardStatus() {
  const s = await req('GET', '/api/status?enterprise=' + encodeURIComponent(ENT));
  return (s.body && s.body.cards && s.body.cards[PLAT] && s.body.cards[PLAT].status) || null;
}

(async () => {
  const up = await req('GET', '/api/version');
  // 1014：跳过**不能退 0**。旧行为在 9876 没起时打一行「跳过」就 exit(0)，看退出码的调用方（含门禁）
  //   会把「这次什么都没验」记成「护栏测试通过」——12 条断言一条都没跑。
  if (!up || up.code !== 200) { console.log('⚠ 9876 未在跑（请先启动授权中心），本轮什么都没验'); process.exit(2); }
  console.log('== 收回授权护栏测试（临时企业「' + ENT + '」，不碰真实授权）==');

  try {
    // ② 发布锁被占用 → 409 且不许删（CLI 与企业自己都在用这把锁，误删＝登录态没了）
    console.log('[2] 发布锁被占用时收回');
    let pdir = setup();
    const lock = await publock.acquire(ENT, PLAT, { source: 'test-revoke-guards' }, { waitMs: 5000 });
    ok(!!lock, '已拿到发布锁（模拟发布中）');
    const r2 = await req('POST', '/api/auth/' + PLAT + '/revoke?enterprise=' + encodeURIComponent(ENT));
    ok(r2.code === 409, '有锁时 revoke 被拒（409，实际 ' + r2.code + '：' + (r2.body && r2.body.error) + '）');
    ok(fs.existsSync(pdir), '有锁时 profile 未被删');
    if (lock) lock.release();
    await sleep(800);

    // ③ 无占用 → 200 且真删（正常路径 + 幂等）
    console.log('[3] 无占用时收回（正常路径）');
    if (!fs.existsSync(pdir)) pdir = setup();
    const r3 = await req('POST', '/api/auth/' + PLAT + '/revoke?enterprise=' + encodeURIComponent(ENT));
    ok(r3.code === 200 && r3.body && r3.body.ok === true, 'revoke 成功（200）');
    ok(r3.body && r3.body.profileDeleted === true, 'profileDeleted=true');
    ok((store.loadState(ENT)[PLAT] || {}).status === 'unauthorized', '授权态 = unauthorized');
    ok(!fs.existsSync(pdir), 'profile 目录已删除');
    const r4 = await req('POST', '/api/auth/' + PLAT + '/revoke?enterprise=' + encodeURIComponent(ENT));
    ok(r4.code === 200, '重复收回幂等（200，profileDeleted=' + (r4.body && r4.body.profileDeleted) + '）');

    // ④ 1028：中止授权不再把状态落成终态 cancelled（否则卡片永久「用户已取消」）
    console.log('[4] 中止授权不落终态 cancelled');
    store.setPlatformState(ENT, PLAT, { status: 'authorizing', err: null, url: null });
    const r5 = await req('POST', '/api/auth/' + PLAT + '/cancel?enterprise=' + encodeURIComponent(ENT));
    const st5 = (store.loadState(ENT)[PLAT] || {}).status;
    ok(r5.code === 200 && r5.body && r5.body.cancelled === true, 'cancel 返回 cancelled=true（200）');
    ok(st5 !== 'cancelled', '状态不再是 cancelled（实际 ' + st5 + '）');

    // ① 授权进行中 → 409。需要真的停在 authorizing 窗口里，所以默认不跑（会弹浏览器）
    console.log('[1] 授权进行中时收回' + (WITH_AUTH ? '' : '（默认跳过：要弹真授权窗口，加 --with-auth）'));
    if (WITH_AUTH) {
      pdir = setup();
      const a = await req('POST', '/api/auth/' + PLAT + '?enterprise=' + encodeURIComponent(ENT));
      ok(a.code === 200 && a.body && a.body.started === true, '已发起授权（started）');
      let saw = null;
      for (let i = 0; i < 40; i++) {                    // 最多等 8 秒，看见 authorizing 就当场收回
        saw = await cardStatus();
        if (saw === 'authorizing') break;
        await sleep(200);
      }
      if (saw !== 'authorizing') {
        unverified++;
        console.log('  ⚠ 本轮没造出「授权中」窗口（状态=' + saw + '）→ ① 未验，别当通过');
      } else {
        const r1 = await req('POST', '/api/auth/' + PLAT + '/revoke?enterprise=' + encodeURIComponent(ENT));
        ok(r1.code === 409, '授权中 revoke 被拒（409，实际 ' + r1.code + '：' + (r1.body && r1.body.error) + '）');
        ok(fs.existsSync(pdir), '授权中 profile 未被删');
      }
      await req('POST', '/api/auth/' + PLAT + '/cancel?enterprise=' + encodeURIComponent(ENT));
      await sleep(2500);
      // 1028：中止授权后不得留终态 cancelled；setup() 造的授权前状态是 authorized → 应原样还原
      const stAfterCancel = await cardStatus();
      ok(stAfterCancel === 'authorized', '中止授权后回到授权前状态（不再是 cancelled，实际 ' + stAfterCancel + '）');
    } else {
      unverified++;
    }
  } finally {
    cleanup();
    console.log('  测试企业已清理');
  }

  console.log('\n结果: ' + pass + ' 通过 / ' + fail + ' 失败');
  if (unverified) console.log('UNVERIFIED=' + unverified + '（① 授权中窗口未验——需要时加 --with-auth 人工跑）');
  process.exit(fail ? 1 : 0);
})();
