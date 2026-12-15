'use strict';
// Execute real ports/platforms/atomic-write in independent VMs against disposable files.
// Fixture names deliberately differ from installed customers; never overwrite live config/registry.
const assert = require('assert/strict');
const { withFixture, readSource, plain, suite } = require('./test-enterprise-fixture');
const tests = suite('ports (isolated)');
const A = '端口夹具甲', B = '端口夹具乙', C = '端口夹具丙';
const registry = () => ({ list: [A, B, C], active: A, portOffsets: { [A]: 0, [B]: 100, [C]: 200 } });
const fixture = fn => withFixture(f => {
  const proc = f.newProcess();
  return fn(f, proc.load('auth-manager/ports.js'), proc.load('auth-manager/platforms.js'), proc);
}, registry(), { portBand: 1000, platforms: {} });
const flattened = ports => Object.values(ports.allPorts()).flatMap(m => Object.values(m));
const portSet = ports => new Set([...flattened(ports), ...Object.keys(ports.reservedPorts()).map(Number)]);

tests.test('deterministic, unique enterprise/platform allocation; stride; reserved ports', () => fixture((f, ports, platforms) => {
  const all = flattened(ports);
  assert.equal(all.length, registry().list.length * Object.keys(platforms).length);
  assert.equal(new Set(all).size, all.length);
  assert.deepEqual(plain(ports.validate()), []);
  for (const ent of registry().list) {
    assert.equal(ports.offsetOf(ent) % ports.STRIDE, 0);
    assert.equal(new Set(Object.values(ports.portsOf(ent))).size, Object.keys(platforms).length);
    for (const key of Object.keys(platforms)) {
      assert.equal(ports.portFor(ent, key), ports.portFor(ent, key));
      assert.equal(ports.reservedLabel(ports.portFor(ent, key)), undefined);
    }
  }
  for (const key of Object.keys(platforms)) assert.notEqual(ports.portFor(A, key), ports.portFor(B, key));
}));

tests.test('zero-offset fixture retains legacy platform base numbers plus its own band', () => fixture((f, ports) => {
  const legacy = { toutiao: 9231, baijiahao: 9232, zhihu: 9233, csdn: 9234, sohu: 9236, weixin: 9237,
    bilibili: 9241, netease: 9245, xiaohongshu: 9248, shunqi: 9249, weibo: 9250, kuaishou: 9251,
    douyin: 9252, yidian: 9253, channels: 9254 };
  for (const [key, base] of Object.entries(legacy)) assert.equal(ports.portFor(A, key), base + 1000);
}));

tests.test('platform portBase is the single source; shipped config has no duplicate platform ports', () => fixture((f, ports, platforms) => {
  assert.ok(Object.keys(platforms).length > 0);
  for (const pf of Object.values(platforms)) {
    assert.equal(pf.port, undefined);
    assert.ok(Number.isInteger(pf.portBase));
  }
  // Read-only structural contract, not the runtime CFG_FILE (which is always the fixture).
  const shipped = JSON.parse(readSource('config.json'));
  for (const pf of Object.values(shipped.platforms || {})) assert.equal(pf && pf.port, undefined);
}));

tests.test('missing offset self-heals on disk and does not collide with warmed allocations', () => fixture((f, ports) => {
  const before = flattened(ports);
  const e = f.readRegistry();
  e.list.push('新增端口夹具');
  f.writeRegistry(e);
  const p = ports.portFor('新增端口夹具', 'weixin');
  assert.equal(f.readRegistry().portOffsets['新增端口夹具'], ports.offsetOf('新增端口夹具'));
  assert.ok(!before.includes(p));
  assert.deepEqual(plain(ports.validate()), []);
}));

for (const [label, offsets, error] of [
  ['duplicate', { [A]: 0, [B]: 0, [C]: 200 }, /撞车/],
  ['non-stride', { [A]: 7, [B]: 100, [C]: 200 }, /非法/],
  ['negative', { [A]: -100, [B]: 100, [C]: 200 }, /非法/]
]) tests.test(label + ' offsets fail after cache warm-up without reload', () => fixture((f, ports) => {
  ports.allPorts();
  const e = f.readRegistry(); e.portOffsets = offsets; f.writeRegistry(e);
  assert.throws(() => ports.portFor(A, 'weixin'), error);
}));

tests.test('empty registry stays empty; stale offset cannot authorize an unlisted enterprise', () => fixture((f, ports) => {
  ports.allPorts();
  f.writeRegistry({ list: [], active: null, portOffsets: { [A]: 0 } });
  assert.deepEqual(plain(ports.allPorts()), {});
  assert.throws(() => ports.offsetOf(A), /未知企业/);
  assert.throws(() => ports.portFor(A, 'weixin'), /未知企业/);
  assert.throws(() => ports.portFor(A, 'unknown'), /未知平台/);
  assert.deepEqual(f.readRegistry().list, []);
}));

tests.test('band config/env precedence, service ports, zero intersection and reset are isolated', () => fixture((f, ports, platforms, proc) => {
  const beforeEnv = process.env.WS_PORT_BAND;
  const first = portSet(ports);
  assert.equal(ports.band(), 1000);
  proc.env.WS_PORT_BAND = '2000'; ports.reload();
  assert.equal(ports.band(), 2000);
  for (const [name, base] of Object.entries(ports.SVC_BASE)) assert.equal(ports.svcPort(name), base + 2000);
  assert.equal(ports.portFor(A, 'weixin'), 11237);
  assert.equal(ports.publishCenterPort(), ports.svcPort('publishCenter'));
  const second = portSet(ports);
  assert.deepEqual([...first].filter(p => second.has(p)), []);
  assert.deepEqual(plain(ports.validate()), []);
  proc.env.WS_PORT_BAND = '655'; ports.reload();
  assert.ok(ports.validate().some(s => /band 太小/.test(s)));
  delete proc.env.WS_PORT_BAND; ports.reload();
  assert.equal(ports.band(), 1000);
  assert.deepEqual([...portSet(ports)], [...first]);
  assert.equal(process.env.WS_PORT_BAND, beforeEnv, 'host environment is untouched');
}));

tests.test('invalid bands and unknown service are not silently accepted', () => fixture((f, ports, platforms, proc) => {
  proc.env.WS_PORT_BAND = '-1';
  assert.throws(() => ports.reload(), /非法/);
  delete proc.env.WS_PORT_BAND;
  f.fs.writeFileSync(f.configFile, JSON.stringify({ portBand: 'invalid' }));
  assert.throws(() => ports.reload(), /非法/);
  assert.throws(() => ports.svcPort('unknown'), /未知服务/);
}));

for (const [file, minimum] of [
  ['index.js', 3], ['auth-manager/server.js', 5], ['auth-manager/session-expiry.js', 1], ['scripts/open-platform.js', 2]
]) tests.test(file + ' consumes ports.portFor and not old pf.port', () => {
  const source = readSource(file);
  assert.ok((source.match(/ports\.portFor/g) || []).length >= minimum);
  assert.doesNotMatch(source, /pf\.port\b|platforms\[[^\]]+\]\.port\b/);
});

tests.test('legacy instances are recognized by profile and operated on at their actual port', () => {
  const server = readSource('auth-manager/server.js');
  assert.match(server, /legacyPort:/);
  assert.doesNotMatch(server, /String\(ports\.portFor\(x\.ent, x\.platform\)\) === x\.port/);
  assert.match(server, /const iport = Number\(inst\.port\)/);
  const opener = readSource('scripts/open-platform.js');
  assert.match(opener, /const legacy = instances && instances\.find/);
  assert.match(opener, /const usePort = legacy \? Number\(legacy\.port\) : port/);
  assert.match(readSource('lib/driver.js'), /挂在旧端口/);
});

tests.run().catch(err => { console.error(err); process.exitCode = 1; });
