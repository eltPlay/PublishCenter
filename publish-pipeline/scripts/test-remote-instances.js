'use strict';
// test-remote-instances.js —— 1112「外部机＝OpenChamber 远程实例」策略回归（隔离夹具，不连真 relay）。
//
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-remote-instances.js
// 归类：lib/test-lane.js 的 auto 桶（selfcheck 1ap 每次自动跑）。
// 为什么必须有它：交付底账会按这份策略**抑制**一批 CLIENT_* 告警；策略读错/读不到时若偷偷
//   抑制，就是「看着全绿其实漏报」的静默失效。所以每条断言都要能红，尤其 fail-closed 两条。
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const ri = require('../lib/remote-instances');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-instances-'));
const policyFile = path.join(TMP, 'policy.json');
const snapshotFile = path.join(TMP, 'snapshot.json');
let pass = 0, fail = 0;

function check(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + (e && e.message)); }
}
function writePolicy(obj) { fs.writeFileSync(policyFile, JSON.stringify(obj), 'utf8'); }
function goodPolicy(mode) {
  return {
    control: {
      mode: mode || ri.CONTROL_MODE, decidedAt: '2026-11-12',
      statusSource: 'relay', relay: { url: 'ws://fixture:8788/ws', health: 'http://127.0.0.1:1/health' }
    },
    machines: {
      longding: { label: '示例企业D机', control: ri.CONTROL_MODE, noReturn: true, since: '2026-11-10', reason: 'r1' },
      yunyi: { label: '示例企业A机', control: ri.CONTROL_MODE, noReturn: true, since: '2026-11-10', reason: 'r2' }
    }
  };
}

(async () => {
  writePolicy(goodPolicy());

  check('策略正本读得到 mode / relay / 实例清单', () => {
    const p = ri.loadPolicy({ policyFile });
    assert.strictEqual(p.mode, ri.CONTROL_MODE);
    assert.strictEqual(p.errors.length, 0);
    assert.strictEqual(p.machines.length, 2);
    assert.ok(p.relay.health.includes('/health'));
  });

  check('名单内机器判为远程，名单外判为公司机本地', () => {
    const p = ri.loadPolicy({ policyFile });
    assert.strictEqual(ri.isRemote('longding', p), true);
    assert.strictEqual(ri.isRemote('yunyi', p), true);
    assert.strictEqual(ri.isRemote('fx', p), false);
    assert.strictEqual(ri.modeFor('longding', p), ri.CONTROL_MODE);
    assert.strictEqual(ri.modeFor('fx', p), 'local');
  });

  check('机器名大小写不敏感（8443 全转小写，底账原名匹配）', () => {
    const p = ri.loadPolicy({ policyFile });
    assert.strictEqual(ri.isRemote('LongDing', p), true);
    assert.strictEqual(ri.isRemote(' EXAMPLE_A ', p), true);
  });

  check('control.mode 退回 legacy-return 时不再抑制任何告警', () => {
    writePolicy(goodPolicy('legacy-return'));
    const p = ri.loadPolicy({ policyFile });
    assert.strictEqual(ri.isRemote('longding', p), false);
    assert.strictEqual(ri.modeFor('yunyi', p), 'local');
    writePolicy(goodPolicy());
  });

  check('策略文件缺失＝fail-closed（报错 + 不判远程）', () => {
    const p = ri.loadPolicy({ policyFile: path.join(TMP, 'missing.json') });
    assert.ok(p.errors.length > 0, '读不到必须带出错误');
    assert.strictEqual(ri.isRemote('longding', p), false);
  });

  check('策略 JSON 损坏＝fail-closed（报错 + 不判远程）', () => {
    const bad = path.join(TMP, 'bad.json');
    fs.writeFileSync(bad, '{ not json');
    const p = ri.loadPolicy({ policyFile: bad });
    assert.ok(p.errors.length > 0);
    assert.strictEqual(ri.isRemote('yunyi', p), false);
  });

  check('无实例快照＝relay 与实例都是「未核验」，不假装在线', () => {
    const p = ri.loadPolicy({ policyFile });
    const s = ri.summarize({ policy: p, snapshot: ri.loadSnapshot({ snapshotFile: path.join(TMP, 'none.json') }) });
    assert.strictEqual(s.relay.status, 'unverified');
    assert.strictEqual(s.instances.length, 2);
    assert.ok(s.instances.every((x) => x.status === 'unverified'));
  });

  check('有快照时实例状态与 lastSeen 原样透传', () => {
    const p = ri.loadPolicy({ policyFile });
    const s = ri.summarize({
      policy: p,
      snapshot: {
        checkedAt: '2026-11-12T01:00:00.000Z',
        relay: { status: 'ok', checkedAt: '2026-11-12T01:00:00.000Z', note: 'ok' },
        instances: { longding: { status: 'online', lastSeen: '2026-11-12T00:59:00.000Z', note: '配对可见' } }
      }
    });
    assert.strictEqual(s.relay.status, 'ok');
    assert.strictEqual(s.instances.find((x) => x.machine === 'longding').status, 'online');
    assert.strictEqual(s.instances.find((x) => x.machine === 'yunyi').status, 'unverified');
  });

  // ---- 真 HTTP 回环（只绑 127.0.0.1，不碰生产 relay）
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true,"service":"openchamber-relay"}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // 下面两条是异步回环断言，单独计数（check() 只收同步函数，不能把 async fn 塞进去当通过）
  try {
    const p = ri.loadPolicy({ policyFile });
    const res = await ri.probeRelay({ policy: p, relayHealth: `http://127.0.0.1:${port}/health`, snapshotFile, timeoutMs: 1500 });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.relay.status, 'ok');
    const snap = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    assert.strictEqual(snap.relay.status, 'ok');
    assert.ok(snap.instances.longding);
    pass++; console.log('  ok   relay /health 返回 ok ⇒ 写快照且 relay.status=ok');
  } catch (e) { fail++; console.log('  FAIL relay /health 返回 ok ⇒ 写快照且 relay.status=ok :: ' + e.message); }

  server.close();
  await new Promise((r) => setTimeout(r, 30));

  try {
    const p = ri.loadPolicy({ policyFile });
    const res = await ri.probeRelay({ policy: p, relayHealth: `http://127.0.0.1:${port}/health`, snapshotFile: path.join(TMP, 'down.json'), timeoutMs: 800 });
    assert.strictEqual(res.ok, false, '服务已关，探活必须失败');
    assert.strictEqual(res.relay.status, 'error');
    assert.ok(Object.values(res.instances).every((x) => x.status === 'offline'));
    pass++; console.log('  ok   relay 不可达 ⇒ 判 error + 实例 offline（不假绿）');
  } catch (e) { fail++; console.log('  FAIL relay 不可达 ⇒ 判 error + 实例 offline（不假绿） :: ' + e.message); }

  try {
    const p = ri.loadPolicy({ policyFile });
    const res = await ri.probeRelay({ policy: { ...p, relay: { ...p.relay, health: '' } }, relayHealth: '' , snapshotFile });
    assert.strictEqual(res.ok, false);
    assert.ok(/relay.health/.test(res.error));
    pass++; console.log('  ok   缺 relay.health ⇒ 明确拒绝，不静默跳过');
  } catch (e) { fail++; console.log('  FAIL 缺 relay.health ⇒ 明确拒绝，不静默跳过 :: ' + e.message); }

  check('两台 relay 不一致 ⇒ 显式告警（不静默当成同一台）', () => {
    const p = ri.loadPolicy({ policyFile });
    p.relay.externalUrl = 'ws://other-relay.example:8788/ws';
    const s = ri.summarize({ policy: p, snapshot: { relay: null, instances: {}, checkedAt: null } });
    assert.strictEqual(s.relay.aligned, false);
    assert.ok(/两台 relay 不一致/.test(s.relay.alignmentWarning));
  });

  check('两侧同址 ⇒ 对齐判据为真，不误报警', () => {
    const p = ri.loadPolicy({ policyFile });
    p.relay.externalUrl = p.relay.url;
    assert.strictEqual(ri.relayHost(p.relay.url), ri.relayHost(p.relay.externalUrl));
    assert.strictEqual(ri.relayAlignment(p).aligned, true);
  });

  check('1112 12:00 真机策略：两侧必须同址（统一腾讯云，防地址漂回去）', () => {
    const p = ri.loadPolicy();
    assert.strictEqual(p.mode, ri.CONTROL_MODE, '策略读不到或已被改回 legacy-return');
    assert.strictEqual(p.errors.length, 0, p.errors.join('；'));
    assert.ok(p.relay.url.includes('203.0.113.10'), '公司机 relay 不是腾讯云：' + p.relay.url);
    assert.strictEqual(ri.relayHost(p.relay.url), ri.relayHost(p.relay.externalUrl),
      '公司机 ' + p.relay.url + ' ／ 外部机 ' + p.relay.externalUrl + ' 又连到两台不同 relay');
    assert.strictEqual(ri.relayAlignment(p).aligned, true);
    assert.strictEqual(ri.relayAlignment(p).warning, '');
  });

  check('没有登记外部机 relay ⇒ 不猜对齐（checked=false）', () => {
    const p = ri.loadPolicy({ policyFile });
    p.relay.externalUrl = '';
    assert.strictEqual(ri.relayAlignment(p).checked, false);
    assert.strictEqual(ri.relayAlignment(p).aligned, true);
  });

  console.log(`\n远程实例策略回归：${pass}/${pass + fail} 项通过`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  process.exit(fail ? 1 : 0);
})();
