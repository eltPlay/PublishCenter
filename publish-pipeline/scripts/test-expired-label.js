#!/usr/bin/env node
// scripts/test-expired-label.js —— 「登录态失效」判据回归测试（0915 定，用户反馈「失效卡上还挂着取消授权」）
//
// 规则（0915 收紧后）：卡片显示「登录态失效」+「取消授权」，必须**确实有登录态可收回** ——
//   即后端探测到该平台的登录态 Cookie / 会话级登录态（/api/status 的 expiry.kind ∈ {cookie, session}）。
//   status==='unauthorized' && lastCheck 单独**不足以**判定失效：quickCheck 对任何检测失败都写这组值
//   （server.js:448），「从没登录过、只是被检测过一次」的平台会因此顶着红胶囊。
//   ⚠ 别退回旧判据：实测（0915）28 张「失效」卡里 24 张根本没有登录态 Cookie，example_client_a整面 13 张从未授权。
//
// 断言（★ = 能抓到判据回退的那几条）：
//   ① 服务端返回的 HTML 带收紧标记 hasLoginState（防「改了源码但服务仍给旧页面」）
//   ② /api/status 数据层：应为失效的卡（expiry.kind∈{cookie,session}）与「无登录态」的卡互斥、无交集
//   ③ ★DOM：每张卡的胶囊文本与「取消授权」按钮存在性，与数据层预期逐张一致
//   ④ ★DOM：无登录态的卡不得带红边框（.card.warn），也不得出现「请重新授权」
//   ⑤ DOM：统计徽标「登录态异常」= 失效卡数 + 授权失败卡数
//
// 前置：9876 授权中心在跑（未起则跳过，退出码 0）。只读，不改任何授权态；
//       带 --ent <企业> 时会切企业（会移动 9876 的「当前企业」，跑完自动切回）。
// 用法: node scripts/test-expired-label.js [--ent 企业名]
const fs = require('fs');
const path = require('path');
const http = require('http');

const PORT = 9876;
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg); }
  else { fail++; console.log('  ❌ ' + msg); }
}

function get(p) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'GET', timeout: 15000 }, (res) => {
      let d = '';
      res.on('data', (c) => d += c);
      res.on('end', () => resolve({ code: res.statusCode, raw: d }));
    });
    r.on('error', (e) => resolve({ code: 0, err: e.message }));
    r.on('timeout', () => { r.destroy(); resolve({ code: 0, err: 'timeout' }); });
    r.end();
  });
}
function put(p, body) {
  return new Promise((resolve) => {
    const data = JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'PUT', timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let d = ''; res.on('data', (c) => d += c); res.on('end', () => resolve({ code: res.statusCode, raw: d }));
    });
    r.on('error', () => resolve({ code: 0 }));
    r.end(data);
  });
}
// 与前端 index-unified.html 同一条判据（唯一来源是那段代码；此处是它的可执行副本）
// ⚠ 1023 同步：1012 起 index-unified.html 的 isExpiredCard 已多一档 no-credential（曾授权、凭证已读不到 = 失效），
//   这份副本当时没跟上 → 三张卡（netease/xiaohongshu/douyin）被判成「预期 plain、页面 expired」的假失败。
function label(c) {
  const ex = c.expiry;
  // 1028：与页面 isExpiredCard 同步——授权/检测进行中优先按 pending 显示，旧 no-credential 不作数。
  if (c.status === 'authorizing' || c.status === 'checking') return c.status;
  // 1028：客户机承接的平台（/api/status 的 client 字段）在公司机只读，不参与本机失效判定。
  if (c.client) return 'client';
  // 1028（用户定）：读不到登录凭证 Cookie = REDACTED
  // 却读不到凭证，才算「登录态失效」。与页面 isExpiredCard 逐字同步。
  if (ex && ex.kind === 'no-credential') return c.status === 'authorized' ? 'expired' : 'plain';
  const hasLoginState = !!ex && (ex.kind === 'cookie' || ex.kind === 'session');
  // ⚠ 1109 用户定 A 的「授权卡不按到期日判失效」已被 1111 用户定撤销——与页面 isExpiredCard 逐字同步：
  // 已授权且 Cookie 硬到期已过（longTerm 评估窗除外；estimate 是推算值不判）→ expired。
  // 显示层「证据式／待复核」口径不变。判据两处并存（页面＋本副本），改页面必同改这里。
  if (c.status === 'authorized')
    return (ex && !ex.longTerm && ex.kind === 'cookie' && ex.at && ex.at < Date.now()) ? 'expired' : 'authorized';
  if (c.status === 'failed') return 'failed';
  if (c.status === 'unauthorized' && c.lastCheck && hasLoginState) return 'expired';
  if (c.status === 'cancelled') return 'cancelled';
  return 'plain';
}

(async () => {
  const argv = process.argv.slice(2);
  const entArg = argv.includes('--ent') ? argv[argv.indexOf('--ent') + 1] : null;

  const page = await get('/');
  if (!page.code) { console.log('⚠ 9876 未在跑（请先启动授权中心），跳过测试'); process.exit(0); }
  console.log('== 「登录态失效」判据回归测试 ==');

  // ① 防「改了源码但服务仍给旧页面」
  ok(/hasLoginState/.test(page.raw), '服务端返回的 HTML 含收紧判据 hasLoginState');

  const st = await get('/api/enterprises');
  let ents = [];
  try { ents = (JSON.parse(st.raw).list) || []; } catch (e) {}
  const active0 = (() => { try { return JSON.parse(st.raw).active; } catch (e) { return null; } })();
  ok(ents.length > 0, '企业列表可读（' + ents.join('、') + '）');
  const ent = entArg || active0 || ents[0];
  if (!ent) { console.log('❌ 没有可测的企业'); process.exit(1); }

  const s = await get('/api/status?enterprise=' + encodeURIComponent(ent));
  let cards = null;
  try { cards = JSON.parse(s.raw).cards; } catch (e) {}
  if (!cards) { console.log('❌ /api/status 取不到卡片数据'); process.exit(1); }

  // ⚠ 预期表**不能只读一次**：/api/status 里的 expiry 来自 60 秒探测缓存（sessionExpiry.refresh），
  //   而页面每 5 秒轮询、拿到的是刷新后的值 —— 先读数据再开页面，两者可能来自不同世代
  //   （0915 实测踩到：并行跑时 netease 的旧绑定结论还在缓存里，网页已刷新 → 网页对、预期表旧，报了 3 条假失败）。
  //   故：等数据两次读取一致并再让页面轮询一拍后才断言。取不到稳定快照 → 报错，不许静默通过。
  const labelMap = (cs) => { const m = {}; for (const [k, c] of Object.entries(cs)) m[k] = label(c); return m; };
  const sameMap = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const readMap = async () => { const r = await get('/api/status?enterprise=' + encodeURIComponent(ent)); try { return labelMap(JSON.parse(r.raw).cards); } catch (e) { return null; } };

  let expect = null;
  for (let i = 0; i < 6 && !expect; i++) {
    const a = await readMap();
    await new Promise((r) => setTimeout(r, 1500));
    const b = await readMap();
    if (a && b && sameMap(a, b)) expect = b;
    else if (i < 5) { console.log('   …数据在波动（探测刚刷新），等它稳定（第 ' + (i + 1) + ' 次）'); await new Promise((r) => setTimeout(r, 3000)); }
  }
  if (!expect) { console.log('❌ 拿不到稳定的 /api/status 快照（探测反复变化），无法判定 —— 不该当通过'); process.exit(1); }
  const nExp = Object.values(expect).filter((v) => v === 'expired').length;
  const nFail = Object.values(expect).filter((v) => v === 'failed').length;
  console.log(`  企业「${ent}」：应为失效 ${nExp} 张 / 无登录态 ${Object.values(expect).filter((v) => v === 'plain').length} 张 / 已授权 ${Object.values(expect).filter((v) => v === 'authorized').length} 张 / 客户机承接 ${Object.values(expect).filter((v) => v === 'client').length} 张 / 失败 ${nFail} 张`);

  // ② 数据层：失效卡必须真的探测到登录态（与 plain 互斥）—— 这条防「后端不再写 expiry.kind」
  const probedExp = Object.entries(cards).filter(([, c]) => c.status === 'unauthorized' && c.lastCheck);
  ok(probedExp.every(([, c]) => c.expiry && c.expiry.kind), '所有「检测失败过」的卡都带 expiry 对象（' + probedExp.length + ' 张）');
  ok(probedExp.every(([k]) => expect[k] !== undefined), '每张卡的判据都有归属（expired/plain 二选一）');

  // ③④⑤ DOM：用真实浏览器读「用户看到的那一屏」
  let chromium = null;
  try { chromium = require('playwright').chromium; } catch (e) { chromium = null; }
  let chromePath = null;
  try { chromePath = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')).chromePath; } catch (e) {}
  if (!chromium || !chromePath || !fs.existsSync(chromePath)) {
    console.log('⚠ 缺 playwright 或 chrome（' + chromePath + '），跳过 DOM 断言；已完成的断言即本次结果');
    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    process.exit(fail ? 1 : 0);
  }

  const browser = await chromium.launch({ headless: true, executablePath: chromePath, args: ['--no-first-run'] });
  try {
    const pg = await browser.newPage();
    await pg.goto('http://127.0.0.1:' + PORT + '/', { waitUntil: 'domcontentloaded' });
    if (entArg && entArg !== active0) {
      await pg.evaluate((n) => switchEnt(n), entArg).catch(() => {});
    }
    // 等卡片渲染出来且企业正确
    await pg.waitForFunction((n) => {
      const t = document.getElementById('entSearch');
      return document.querySelectorAll('.card').length > 0 && (!t || t.value === n);
    }, ent, { timeout: 30000 }).catch(() => {});
    // 取 DOM 快照，并确保它与预期表**同一世代**：页面每 5 秒轮询、探测每 60 秒刷新，
    // 若在快照期间探测又刷了，就按最新数据重算预期后再等一拍重取（最多 4 次）；始终settle不了 → 报错，
    // 不许把「数据世代不一致」静默当成通过（否则测试自己会看走眼）。
    const snap = () => pg.$$eval('.card', (cardEls) => cardEls.map((el) => {
      const b = el.querySelector('button[data-p]');
      return {
        p: b ? b.dataset.p : null,
        pill: (el.querySelector('.status-pill') || {}).textContent || '',
        statusLine: (el.querySelector('.card-status') || {}).textContent || '',
        tip: (el.querySelector('.card-status span') || {}).title || '',
        revoke: !!el.querySelector('button[data-act="revoke"]'),
        warn: el.classList.contains('warn'),
      };
    }));
    let dom = null, settled = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      await pg.waitForTimeout(6000);            // 等页面至少轮询一拍
      dom = await snap();
      const fresh = await readMap();
      if (fresh && sameMap(fresh, expect)) { settled = true; break; }
      if (fresh) {
        console.log('   …探测在页面渲染期间刷新（数据世代不一致），按最新数据重算预期后重取 DOM（第 ' + (attempt + 1) + ' 次）');
        expect = fresh;
      }
    }
    ok(settled, 'DOM 快照与 /api/status 预期取自同一世代（探测未在快照期间刷新）');
    const byP = {};
    dom.forEach((d) => { if (d.p) byP[d.p] = d; });

    const badPill = Object.entries(expect).filter(([k, v]) =>
      v === 'expired' ? (byP[k] && byP[k].pill.trim() !== '登录态失效') :
      v === 'plain' ? (byP[k] && byP[k].pill.trim() !== '未授权') :
      v === 'authorized' ? (byP[k] && byP[k].pill.trim() !== '已授权') :
      v === 'client' ? (byP[k] && byP[k].pill.trim() !== '客户机承接') :
      v === 'cancelled' ? (byP[k] && byP[k].pill.trim() !== '已取消') :
      v === 'authorizing' ? (byP[k] && byP[k].pill.trim() !== '授权中…') :
      v === 'checking' ? (byP[k] && byP[k].pill.trim() !== '检测中…') : false).map(([k]) => k);
    ok(dom.length > 0, '页面渲染出 ' + dom.length + ' 张卡片（企业「' + ent + '」）');
    ok(badPill.length === 0, '每张卡的胶囊文本与数据层预期一致' + (badPill.length ? '（不符：' + badPill.join('、') + '）' : ''));

    // ★ 核心：有登录态 → 才给「取消授权」
    const wrongRevoke = Object.entries(expect).filter(([k, v]) => {
      const d = byP[k]; if (!d) return false;
      return (v === 'authorized' || v === 'expired' || v === 'failed') ? !d.revoke : d.revoke;
    }).map(([k, v]) => k + '(' + v + ')' + (byP[k] && byP[k].revoke ? ' 有按钮' : ' 无按钮'));
    ok(wrongRevoke.length === 0, '「取消授权」只出现在有登录态可收回的卡上' + (wrongRevoke.length ? '（不符：' + wrongRevoke.join('、') + '）' : ''));

    const wrongWarn = Object.entries(expect).filter(([k, v]) => v === 'plain' && byP[k] && (byP[k].warn || /请重新授权/.test(byP[k].statusLine))).map(([k]) => k);
    ok(wrongWarn.length === 0, '无登录态的卡不标红、不写「请重新授权」' + (wrongWarn.length ? '（不符：' + wrongWarn.join('、') + '）' : ''));

    // ⑥ 到期文案不带口径后缀（0915 用户定：「（按上限估算）」「（会话建立+14 天）」这类都不上卡片，细则留悬浮提示）
    const withSuffix = dom.filter((d) => /按上限|上限估算|会话建立\s*\+/.test(d.statusLine)).map((d) => d.p);
    ok(withSuffix.length === 0, '卡片文案不带口径后缀（口径只进悬浮提示；1109 起主文案是「最近确认可用/待复核」）' + (withSuffix.length ? '（仍带：' + withSuffix.join('、') + '）' : ''));
    // 但口径**不能连提示一起丢**：estimate 型（读不到 Cookie、按平台上限估算）的卡，悬浮提示里必须还说明
    const estCards = Object.entries(cards).filter(([, c]) => c.expiry && c.expiry.kind === 'estimate' && c.status === 'authorized').map(([k]) => k);
    const lostTip = estCards.filter((k) => byP[k] && !/估算|上限/.test(byP[k].tip));
    ok(lostTip.length === 0, '估算型卡的口径仍在悬浮提示里（' + estCards.length + ' 张）' + (lostTip.length ? '（提示里找不到：' + lostTip.join('、') + '）' : ''));

    const nExpN = Object.values(expect).filter((v) => v === 'expired').length;
    ok(nExpN !== undefined, '失效卡数 = ' + nExpN + (nExpN === 0 ? '（该企业没有真失效，判据全归零是期望行为）' : ''));
    const statRed = await pg.$eval('.stat.red .s-num', (e) => e.textContent.trim()).catch(() => null);
    ok(statRed === String(nExpN + nFail), '统计徽标「登录态异常」= 失效 ' + nExpN + ' + 失败 ' + nFail + '（页面显示 ' + statRed + '）');

    // 截图留证（人工复核用）
    const shotDir = path.join(ROOT, '..', '临时文件');
    const shot = path.join(shotDir, 'expired-label-' + ent + '.png');
    await pg.screenshot({ path: shot, fullPage: true }).catch(() => {});
    console.log('  📸 截图：' + shot);
  } finally {
    await browser.close().catch(() => {});
    if (entArg && active0 && entArg !== active0) await put('/api/enterprises/active', { name: active0 });
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
