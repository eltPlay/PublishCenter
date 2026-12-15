// auth-manager/auto-refresh.js —— 1008b：全平台「临期自动重登」通用 CLI（公司机/客户机同一份）。
// 由来：1007 示例企业D顺企网断班根因＝登录态 7 天 TTL 到期等人工。客户机侧已把自动重登嵌进任务书第 0 步（顺企条款）；
//   本文件把同一能力通用化：扫全部「企业×平台」登记簿，临期的（含已过期）能自动刷就刷，刷不动才报 NEEDS-AUTH。
//   公司机由计划任务 PublishCenter-AuthAutoRefresh（旧名 WorkBuddy-AuthAutoRefresh）每日 03:20 跑（1111 起，随发布班 06:00→05:00 前移；旧 04:40 作废，与起班之间留 100 分钟）。时刻正本＝`scripts/auth-autorefresh-task.json`。
// 判据：先 session-expiry.refresh 强刷登记簿，再用 view()（Cookie 到期 ∩ 检测回满 7d ∩ 估算窗）算剩余，
//   剩余 < --within 小时（默认 48，含负数＝已过期）即候选；无到期值（session/unknown）不动——宁缺勿造。
// --always 白名单（1030 加，起因＝公众号那档 48h 门结构性够不着）：`slave_sid`/`data_ticket` 这类**会话级 Cookie**
//   在实例被回收时就没了，而登记簿按 Cookie 到期日算出的「预计到期」还剩 3 天 ⇒ 阈值永远轮不到它，等 06:00 班
//   实测才发现（1030 实测：卡片 11-02 到期、04:40 不在候选、06:21 发草稿时已红）。列进 --always 的平台
//   **不看阈值，先做一次只读实测**（POST /api/check/<平台>，headless、不拉窗口、单平台单次）：
//   绿＝一行 `ALWAYS-OK` 就走、**绝不对还绿着的会话跑 --login**（那会把可用会话挤掉——活服务上别拿改状态的接口当对照组）；
//   红＝按原候选路径处理（有凭据则试自动重登、无凭据或超时写 NEEDS-AUTH）。
// 凭据：**只认 `企业:平台` 企业键**，绝不回退平铺键——1301 实测平铺 baijiahao(示例企业A号) 被示例企业B:baijiahao 命中，
//   自动重登会把错账号写进别家 profile。--login/任务书路径仍按 lib/login 键序（企业键→平铺，向后兼容）。
//   无凭据＝扫码/短信类，只告警不硬试（密码类平台若弹滑块/验证码，passwordLogin 有界超时后自然失败）。
// 动作：spawn `node index.js --login <平台> --enterprise <企业>`（默认 headless；--visible 透传有头窗口）。
//   成功后 setPlatformState(status=authorized, lastCheck)＋再 refresh＋复看，到期没变新也判 NEEDS-AUTH。
// 告警：向工作空间根 临时文件/opencode_channel_alerts.log 追加**行首带时间戳**的行（OK-AUTH / NEEDS-AUTH /
//   DEFERRED），与 12:30 巡检 check_customer_flights.ps1 的行首锚定同一口径（1008 无时间戳误判的教训）。
// 止损：单平台 --per-timeout 秒（默认 240；超时 CDP Browser.close 收掉该平台实例，不把半登录状态带进 06:00 班）；
//   全程 --deadline-minutes（默认 70）到点不再起新登录，剩余候选记 DEFERRED 下轮再刷。
// ⚠ 企业范围必须限定「本机负责的企业」：--ents 显式传（计划任务里写死）。公司机存着客户机 profile 的
//   0929 代授权拷贝，不加限制会从错误 IP 重登、把客户机在线会话挤掉（单会话平台）。
// 用法：node auth-manager/auto-refresh.js --ents 示例企业A,示例企业B [--within 48] [--platforms k1,k2] [--always weixin]
//       [--dry-run] [--visible] [--per-timeout 240] [--deadline-minutes 70]
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const store = require('./store');
const expiry = require('./session-expiry');
const ports = require('./ports');
const cdp = require('../lib/cdp');
const login = require('../lib/login');

const ROOT = path.resolve(__dirname, '..');                       // publish-pipeline/
const WS = path.resolve(ROOT, '..');                              // 工作空间根（由自身位置反推，不写死盘符）
const ALERTS = path.join(WS, '临时文件', 'opencode_channel_alerts.log');

function arg(name, dflt) { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt; }
const hasFlag = (n) => process.argv.includes(n);
const withinH = Number(arg('--within', 48));
const perTimeoutMs = Number(arg('--per-timeout', 240)) * 1000;
const deadlineMs = Number(arg('--deadline-minutes', 70)) * 60000;
const DRY = hasFlag('--dry-run');
const VISIBLE = hasFlag('--visible');
const onlyEnts = String(arg('--ents', '')).split(',').map((s) => s.trim()).filter(Boolean);
const onlyPlats = String(arg('--platforms', '')).split(',').map((s) => s.trim()).filter(Boolean);
const alwaysPlats = String(arg('--always', '')).split(',').map((s) => s.trim()).filter(Boolean);
// --probe-port：只给回归测试用（夹具起一个临时 HTTP 口，验「绿→不动会话」与「红→进候选」两条分支都能到）。
// 生产一律不传，缺省＝9876 自己的端口。
const probePortOverride = Number(arg('--probe-port', 0)) || 0;
// ⚠ 同上，只给回归夹具用：把「还剩多久到期」钉成夹具指定的小时数（不设＝完全按真实登记簿，生产不设）。
//   来历＝1104 实测 `test_auto_refresh_probe.js` 6/6 红：夹具不控到期日，而真实 示例企业A/toutiao
//   当时只剩 42.4h，已落进 withinH=48 的阈值窗 ⇒ 第 125 行 `!byThreshold && alwaysPlats` 那条
//   **只读实测分支按构造进不去** ⇒ 「绿→打 ALWAYS-OK」「恰好一次 POST」「实测红」全落空。
//   判据测的是分支，分支的入口条件必须由夹具自己钉住，不能借盘上真实状态（同 0922 那条
//   「默认值搬进本机 config 会打断夹具 ⇒ 加 env 覆盖＋夹具自己钉模式」）。
const FAKE_REMAINING_H = Number(process.env.PUBLISH_AUTOREFRESH_FAKE_REMAINING_H || 0) || null;
const START = Date.now();

const p2 = (n) => String(n).padStart(2, '0');
function stamp() { const d = new Date(); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`; }
const TODAY = stamp().slice(0, 10);
let todayRaw = '';
try { todayRaw = fs.readFileSync(ALERTS, 'utf8'); } catch (_) {}
function alert(msg) {
  // 同类告警当日只记一次（示例企业Bnetease 这类长期欠账平台，别每日 04:40 都刷一条同文案）
  const key = String(msg).split(' ').slice(0, 3).join(' ');   // VERB 企业 平台
  if (todayRaw.includes(`${TODAY} ${key}`)) { console.log(`${stamp()} （当日已记，去重跳过）${msg}`); return; }
  const line = `${stamp()} ${msg}`;
  console.log(line);
  try { fs.appendFileSync(ALERTS, line + '\n', 'utf8'); todayRaw += line + '\n'; } catch (e) { console.error('告警落盘失败(不影响执行): ' + String(e.message).slice(0, 60)); }
}
const tail = (s) => (String(s || '').split(/\r?\n/).filter((x) => x.trim()).slice(-3).join(' | ').replace(/\s+/g, ' ').slice(0, 160));

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const creds = login.loadCredentials(cfg);
const credsFor = (ent, plat) => {
  const c = creds[`${ent}:${plat}`] || null;   // 企业键 only，平铺键不回退（防跨企业拿错号）
  return c && c.account && c.password ? c : null;
};

function probeCheck(ent, plat, timeoutMs = 200000) {
  // 只读实测＝9876 的 POST /api/check/<平台>?enterprise=<企业>（headless、不拉窗口、单平台单次，1023 定论的用法）。
  // 拿不到答案一律按「红」处理并带上原因——宁可在告警里多一行，不把没验成当成验过了。
  const port = probePortOverride || ports.publishCenterPort();
  const reqPath = `/api/check/${encodeURIComponent(plat)}?enterprise=${encodeURIComponent(ent)}`;
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'POST', timeout: timeoutMs }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; });
      res.on('end', () => {
        try { const j = JSON.parse(buf); done({ ok: j.ok === true, why: j.ok === true ? '' : (j.why || 'check-false') }); }
        catch (_) { done({ ok: false, why: 'bad-json-http' + res.statusCode }); }
      });
    });
    req.on('error', (e) => done({ ok: false, why: 'http-error:' + String(e.message).slice(0, 40) }));
    req.on('timeout', () => { req.destroy(); done({ ok: false, why: 'probe-timeout' }); });
    req.end();
  });
}

async function closeInstancePort(port) {
  try {
    const c = await cdp.open(port);
    if (c) { await c.send('Browser.close', {}).catch(() => {}); c.close(); }
  } catch (_) {}
}

// require 进来只为拿 probeCheck（回归夹具），别让读一遍文件就把整轮扫描跑起来。
if (require.main === module) (async () => {
  // 企业范围：--ents 显式限定（缺省＝登记簿全部，仅适合单企业机器；多企业机必须传，见文件头 ⚠）
  const ents = (onlyEnts.length ? onlyEnts : store.loadEnterprises().list)
    .filter((e) => Object.keys(store.loadState(e)).length);
  let ok = 0, needs = 0, deferred = 0, cands = 0;
  for (const ent of ents) {
    await expiry.refresh(ent, { force: true });                   // 登记簿先强刷到最新，再谈临期
    const s = store.loadState(ent);
    for (const [k, v0] of Object.entries(s)) {
      if (!v0 || typeof v0 !== 'object') continue;
      if (onlyPlats.length && !onlyPlats.includes(k)) continue;
      // 授权过才有「临期」可言：authorized，或已判 unauthorized 但曾建过会话（authAt>0，属可用凭据抢救的对象）
      if (v0.status !== 'authorized' && !(v0.authAt > 0)) continue;
      const view = expiry.view(ent, k);
      const rem = FAKE_REMAINING_H !== null ? FAKE_REMAINING_H * 3600000 : (view.at ? view.at - Date.now() : null);
      const byThreshold = rem !== null && rem < withinH * 3600000;
      let whyTxt = byThreshold ? `剩余${(rem / 3600000).toFixed(1)}h` : null;
      if (!byThreshold && alwaysPlats.includes(k)) {
        // 只读实测：红才算候选，绿会话一律不动（见文件头 --always 那条）。
        //   DRY 也照测——这一步只读、不改任何状态，所以夹具能用 --dry-run 跑真判据，
        //   不必拿真告警日志当草稿纸（1030 回归 test_auto_refresh_probe.js 就靠这条）。
        const probe = await probeCheck(ent, k);
        if (probe && probe.ok === true) { console.log(`${stamp()} ALWAYS-OK ${ent} ${k} 实测仍绿，不动会话`); continue; }
        whyTxt = `实测红:${(probe && probe.why) || 'unknown'}`;
      }
      if (!whyTxt) continue;
      cands++;
      const c = credsFor(ent, k);
      if (DRY) { console.log(`${stamp()} DRY ${ent} ${k} ${whyTxt} 凭据=${c ? '有' : '无'}`); continue; }
      if (!c) {
        alert(`NEEDS-AUTH ${ent} ${k} 临期(${whyTxt})但本机无账号密码凭据——扫码/短信类平台，需人工重授权`);
        needs++;
        continue;
      }
      if (Date.now() - START > deadlineMs - perTimeoutMs) {
        alert(`DEFERRED ${ent} ${k} ${whyTxt} 超出本轮时间预算，下轮再刷`);
        deferred++;
        continue;
      }
      const spawnArgs = [path.join(ROOT, 'index.js'), '--login', k, '--enterprise', ent];
      if (VISIBLE) spawnArgs.push('--no-headless', '--visible');
      let r = spawnSync(process.execPath, spawnArgs, { encoding: 'utf8', timeout: perTimeoutMs, maxBuffer: 16 << 20, windowsHide: true, cwd: ROOT });
      if (r.error && r.error.code === 'ETIMEDOUT') {
        let port = null; try { port = ports.portFor(ent, k); } catch (_) {}
        if (port) await closeInstancePort(port);
        alert(`NEEDS-AUTH ${ent} ${k} 自动重登超时(${perTimeoutMs / 1000}s)已回收实例，转人工 tail=${tail((r.stdout || '') + (r.stderr || ''))}`);
        needs++;
        continue;
      }
      const out = (r.stdout || '') + (r.stderr || '');
      await expiry.refresh(ent, { force: true });
      const v2 = expiry.view(ent, k);
      if (v2.at && v2.at > Date.now() + 3600000) {
        store.setPlatformState(ent, k, { status: 'authorized', lastCheck: Date.now() });
        alert(`OK-AUTH ${ent} ${k} 自动重登成功，到期刷新至 ${new Date(v2.at).toLocaleString('zh-CN')}（剩余${((v2.at - Date.now()) / 3600000).toFixed(0)}h）`);
        ok++;
      } else {
        alert(`NEEDS-AUTH ${ent} ${k} 自动重登后到期未刷新(exit=${r.status}) tail=${tail(out)}`);
        needs++;
      }
    }
  }
  console.log(`${stamp()} SUMMARY 候选=${cands} 成功=${ok} 需人工=${needs} 顺延=${deferred} 用时=${((Date.now() - START) / 1000).toFixed(0)}s${DRY ? '（dry-run 未执行）' : ''}`);
  // 1026：需人工（NEEDS-AUTH）与顺延（DEFERRED）不是脚本故障——已经写了告警行，退出码留 0，
  // 免得任务计划器天天红、真异常淹在同一种噪声里。只有未捕获异常走下面的 exit 1。
  process.exit(0);
})().catch((e) => { console.error('auto-refresh 异常: ' + (e.stack || e.message)); process.exit(1); });

module.exports = { probeCheck };
