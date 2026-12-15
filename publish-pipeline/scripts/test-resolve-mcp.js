// test-resolve-mcp.js —— resolve_mcp 判据的正反夹具（1111）
//
// 为什么必须有它：这条门禁要治的是「配置里有 MCP 但起不来」。只测绿分支等于什么都没验——
//   所以这里把 1111 外部机的真实坏形态（裸 npx、绝对 npx.cmd、缺凭据、company-only 铺到外部机）
//   逐个逼成红，再验绿分支与「只改 mcp 段、其余字节不动」。
//
// 全程临时夹具：不读也不写真实配置、不碰真的 runtime/mcp。
// 跑：runtime\node\node.exe publish-pipeline\scripts\test-resolve-mcp.js
// 退出码：0 全过 ｜ 1 有失败

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const R = require('./resolve_mcp');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); } catch (e) { fail++; console.error('  ✗ ' + name + ' — ' + e.message); }
}
function ok(c, msg) { if (!c) throw new Error(msg || '断言不成立'); }
function eq(a, b, msg) {
  const A = JSON.stringify(a); const B = JSON.stringify(b);
  if (A !== B) throw new Error((msg ? msg + '：' : '') + '期望 ' + B + ' 实际 ' + A);
}
function has(arr, sub, msg) {
  if (!arr.some((s) => String(s).includes(sub))) throw new Error((msg ? msg + '：' : '') + '未命中「' + sub + '」；实际=' + JSON.stringify(arr));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-resolve-test-'));
const vend = path.join(tmp, 'mcp');
const FAKE_NODE = path.join(tmp, 'node.exe');
const PLAT = process.platform + '-' + process.arch;
const ENV_KEY = 'MCP_RESOLVE_TEST_KEY';

function put(rel, body) {
  const p = path.join(vend, 'node_modules', rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body || 'x');
  return p;
}

const exePath = path.join(tmp, 'tool.exe');
fs.writeFileSync(exePath, 'x');
fs.writeFileSync(FAKE_NODE, 'x');
const pwEntry = put('@fake/mcp/cli.js');
const natEntry = put('@fake/nat/dist/tool.exe');
put('@fake/keyed/index.js');
const secretFile = path.join(tmp, 'dashscope_key.txt');
fs.writeFileSync(secretFile, 'sk-test');

const catalog = {
  schema: 1,
  vendoredDir: vend,
  servers: {
    pw: { roles: ['company', 'client'], type: 'local', pkg: '@fake/mcp', version: '1.0.0', entry: 'cli.js', argsByRole: { company: [], client: ['--browser', 'msedge'] } },
    remote1: { roles: ['client'], type: 'remote', url: 'https://example.invalid/mcp' },
    exe1: { roles: ['company'], type: 'local', exe: exePath, args: ['serve'] },
    keyed: { roles: ['company', 'client'], type: 'local', pkg: '@fake/keyed', version: '1.0.0', entry: 'index.js', requiresEnv: [ENV_KEY] },
    remoteHdr: { roles: ['company'], type: 'remote', url: 'https://keyed.invalid/mcp', headers: { Authorization: 'Bearer {file:' + secretFile + '}' }, requiresFile: [secretFile] },
    native1: { roles: ['company'], type: 'local', pkg: '@fake/nat', version: '1.0.0', entry: 'dist/launcher.js', nativeEntry: { [PLAT]: 'dist/tool.exe' } },
    parked: { roles: [], type: 'remote', url: 'https://parked.invalid/mcp' },
    gone: { roles: ['company'], type: 'local', pkg: '@fake/absent', version: '1.0.0', entry: 'cli.js' }
  }
};
const caps = { catalog, nodeExe: FAKE_NODE };
const build = (name, role) => R.buildServer(name, catalog.servers[name], role || 'company', caps);

console.log('== 能力门：不满足就不生成（宁缺勿红）==');
t('roles 不含本角色 → 跳过', () => has([build('remote1', 'company').skip], 'roles 不含 company'));
t('roles 为空＝停放 → 跳过', () => has([build('parked').skip], 'roles 不含'));
t('exe 不存在 → 跳过', () => {
  const spec = Object.assign({}, catalog.servers.exe1, { exe: path.join(tmp, 'nope.exe') });
  has([R.buildServer('x', spec, 'company', caps).skip], '可执行文件不存在');
});
t('预置入口不存在 → 跳过并提示 --install', () => has([build('gone').skip], '预置入口不存在'));
t('缺凭据环境变量 → 跳过', () => {
  delete process.env[ENV_KEY];
  has([build('keyed').skip], ENV_KEY);
});
t('凭据齐了 → 生成', () => {
  process.env[ENV_KEY] = 'v';
  const r = build('keyed');
  delete process.env[ENV_KEY];
  ok(r.server && r.server.command[1].endsWith('index.js'), '应生成 keyed');
});
t('找不到 node.exe → 跳过（不退回裸 npx）', () => {
  const r = R.buildServer('pw', catalog.servers.pw, 'company', { catalog, nodeExe: null });
  has([r.skip], '找不到 node.exe');
});
t('requiresFile 缺凭据文件 → 跳过（1201：dashscope 系入目录配的门）', () => {
  const spec = Object.assign({}, catalog.servers.remoteHdr, { requiresFile: [path.join(tmp, 'nope.txt')] });
  has([R.buildServer('remoteHdr', spec, 'company', caps).skip], '凭据文件不存在');
});

console.log('== 生成形态：绝对入口，不经 shim ==');
t('exe 型 → 绝对 exe ＋ args', () => eq(build('exe1').server, { type: 'local', command: [exePath, 'serve'] }));
t('nativeEntry 命中 → 直接指原生 exe，连 node 都不用', () => eq(build('native1').server, { type: 'local', command: [natEntry] }));
t('pkg 型 → 绝对 node.exe ＋ 绝对入口 js', () => eq(build('pw').server, { type: 'local', command: [FAKE_NODE, pwEntry] }));
t('remote 型 → 只带 url', () => eq(build('remote1', 'client').server, { type: 'remote', url: 'https://example.invalid/mcp' }));
t('remote＋headers → headers 原样透传，Authorization 不掉（1201）', () => eq(build('remoteHdr').server, { type: 'remote', url: 'https://keyed.invalid/mcp', headers: { Authorization: 'Bearer {file:' + secretFile + '}' } }));
t('client 角色带 msedge，company 不带', () => {
  const c = R.generate(catalog, 'client', caps).mcp.servers;
  eq(c.pw.command.slice(2), ['--browser', 'msedge']);
  eq(R.generate(catalog, 'company', caps).mcp.servers.pw.command.slice(2), []);
});
t('client 面不含 company-only 与停放项', () => {
  const names = Object.keys(R.generate(catalog, 'client', caps).mcp.servers);
  eq(names.sort(), ['pw', 'remote1']);
});
t('UI 关掉的（enabled:false）保持关闭', () => {
  const existing = { servers: { pw: { enabled: false } } };
  eq(R.generate(catalog, 'company', caps, existing).mcp.servers.pw.enabled, false);
});

console.log('== 判据能红：1111 外部机的真实坏形态 ==');
const wantClient = R.generate(catalog, 'client', caps).mcp;
t('裸 npx → 红，且点名 shim 依赖 PATH', () => {
  const bad = { servers: { pw: { type: 'local', command: ['npx', '-y', '@fake/mcp'] }, remote1: wantClient.servers.remote1 } };
  const p = R.diagnose(bad, wantClient);
  has(p, 'npx 壳');
  has(p, 'pw 不是本机可跑形态');
});
t('绝对 npx.cmd（示例企业A机手修形态）→ 仍然红', () => {
  const bad = { servers: { pw: { type: 'local', command: ['D:\\path\\to\\Tools\\node\\npx.cmd', '-y', '@fake/mcp'] }, remote1: wantClient.servers.remote1 } };
  has(R.diagnose(bad, wantClient), 'npx 壳');
});
t('company-only 出现在 client 配置 → 红', () => {
  const bad = { servers: Object.assign({}, wantClient.servers, { exe1: { type: 'local', command: [exePath, 'serve'] } }) };
  has(R.diagnose(bad, wantClient), '多 exe1');
});
t('该有的没有 → 红', () => has(R.diagnose({ servers: {} }, wantClient), '缺 pw'));
t('缺凭据却留着 → 红', () => {
  const bad = { servers: Object.assign({}, wantClient.servers, { keyed: { type: 'local', command: [FAKE_NODE, 'x'] } }) };
  has(R.diagnose(bad, wantClient), '多 keyed');
});
t('完全一致 → 绿（零问题）', () => eq(R.diagnose(wantClient, wantClient), []));
t('纯键序差不算漂移', () => {
  const reordered = { servers: { remote1: { url: 'https://example.invalid/mcp', type: 'remote' }, pw: { command: [FAKE_NODE, pwEntry, '--browser', 'msedge'], type: 'local' } } };
  eq(R.diagnose(reordered, wantClient), []);
});
t('命令数组顺序不同算漂移', () => ok(!R.sameMcp({ command: ['a', 'b'] }, { command: ['b', 'a'] })));
t('enabled:true 等于不写（否则报「现与应相同」的假阳性）', () => {
  const withDefault = { servers: Object.assign({}, wantClient.servers, { pw: Object.assign({}, wantClient.servers.pw, { enabled: true }) }) };
  eq(R.diagnose(withDefault, wantClient), []);
});
t('enabled:false 不等于不写（真关闭要判出来）', () => {
  const off = { servers: Object.assign({}, wantClient.servers, { pw: Object.assign({}, wantClient.servers.pw, { enabled: false }) }) };
  has(R.diagnose(off, wantClient), 'pw 不是本机可跑形态');
});

console.log('== 外科式写入：其余字节与注释逐字不动 ==');
const jsonc = '{\r\n  // 顶部注释\r\n  "$schema": "x",\r\n  "mcp": { "servers": {} },\r\n  // 尾部注释\r\n  "providers": { "a": { "b": 1 } }\r\n}\r\n';
t('注释与其他键原样保留，只有 mcp 值区间变', () => {
  const next = R.spliceMcp(jsonc, wantClient);
  ok(next.includes('// 顶部注释') && next.includes('// 尾部注释'), '注释被吃掉了');
  eq(R.parseJsonc(next).providers, { a: { b: 1 } });
  eq(R.parseJsonc(next).$schema, 'x');
  const s1 = R.findMcpSpan(jsonc); const s2 = R.findMcpSpan(next);
  eq(jsonc.slice(0, s1.valueStart), next.slice(0, s2.valueStart), 'mcp 之前的字节');
  eq(jsonc.slice(s1.valueEnd + 1), next.slice(s2.valueEnd + 1), 'mcp 之后的字节');
});
t('CRLF 保持', () => {
  const next = R.spliceMcp(jsonc, wantClient);
  ok(next.includes('\r\n') && !/[^\r]\n/.test(next), '行尾被混成 LF');
});
t('幂等：再写一次结果逐字节相同', () => {
  const once = R.spliceMcp(jsonc, wantClient);
  eq(R.spliceMcp(once, wantClient), once);
});
t('没有 mcp 键 → 插入后可解析', () => {
  const next = R.spliceMcp('{\n  "a": 1\n}\n', wantClient);
  eq(R.parseJsonc(next).a, 1);
  eq(R.parseJsonc(next).mcp, wantClient);
});
t('空根对象 → 插入不留尾逗号', () => {
  const next = R.spliceMcp('{}', wantClient);
  ok(!/,(\s*[}\]])/.test(next), '留了尾逗号');
  eq(R.parseJsonc(next).mcp, wantClient);
});
t('值里出现 "mcp" 字样不误导定位', () => {
  const tricky = '{"providers":{"x":{"note":"\\"mcp\\": { 假的"}},"mcp":{"servers":{"real":1}}}';
  const next = R.spliceMcp(tricky, wantClient);
  eq(R.parseJsonc(next).providers.x.note, '"mcp": { 假的');
  eq(R.parseJsonc(next).mcp, wantClient);
});
t('嵌套的 mcp 键不被当成顶层', () => {
  const nested = '{"providers":{"mcp":{"servers":{"fake":1}}},"mcp":{"servers":{"real":1}}}';
  const next = R.spliceMcp(nested, wantClient);
  eq(R.parseJsonc(next).providers.mcp.servers, { fake: 1 });
  eq(R.parseJsonc(next).mcp, wantClient);
});
t('JSONC 行注释/块注释/尾逗号都吃得下', () => {
  const j = R.parseJsonc('{ // 行\n "a": 1, /* 块 */ "b": [1,2,], }');
  eq(j, { a: 1, b: [1, 2] });
});

console.log('== 同步不搬 MCP：目标机的 mcp 段不被正本冲掉 ==');
t('正本无 mcp、目标机有 → 保留目标机那份', () => {
  const src = path.join(tmp, 'master.json');
  const dst = path.join(tmp, 'deploy.json');
  fs.writeFileSync(src, '{\n  "$schema": "new",\n  "providers": { "p": 1 }\n}\n');
  fs.writeFileSync(dst, JSON.stringify({ $schema: 'old', mcp: wantClient }, null, 2));
  eq(R.preserveMcpInto(src, dst), 'kept-mcp');
  const j = JSON.parse(fs.readFileSync(dst, 'utf8'));
  eq(j.mcp, wantClient, '目标机 mcp 被冲掉了');
  eq(j.$schema, 'new', '正本其余内容没落地');
  eq(j.providers, { p: 1 });
});
t('两边都无 mcp → 普通覆盖', () => {
  const src = path.join(tmp, 'm2.json');
  const dst = path.join(tmp, 'd2.json');
  fs.writeFileSync(src, '{"a":2}');
  fs.writeFileSync(dst, '{"a":1}');
  eq(R.preserveMcpInto(src, dst), 'copied');
  eq(JSON.parse(fs.readFileSync(dst, 'utf8')), { a: 2 });
});
t('正本写死了 mcp 而目标机没有 → 判负，不静默铺过去', () => {
  const src = path.join(tmp, 'm3.json');
  const dst = path.join(tmp, 'd3.json');
  fs.writeFileSync(src, JSON.stringify({ a: 1, mcp: wantClient }));
  fs.writeFileSync(dst, '{"a":0}');
  let threw = false;
  try { R.preserveMcpInto(src, dst); } catch (_) { threw = true; }
  ok(threw, '应当拒绝：正本不该写死 mcp');
});
t('目标机不存在 → 直接创建', () => {
  const src = path.join(tmp, 'm4.json');
  const dst = path.join(tmp, 'd4-new.json');
  fs.writeFileSync(src, '{"a":3}');
  eq(R.preserveMcpInto(src, dst), 'created');
  eq(JSON.parse(fs.readFileSync(dst, 'utf8')), { a: 3 });
});

console.log('== 正本自身 ==');
t('仓内目录正本可加载且 schema=1', () => {
  const c = R.loadCatalog();
  eq(c.schema, 1);
  ok(Object.keys(c.servers).length >= 5, '目录条目数异常');
});
t('windows-mcp 不进通用包（1111 用户定；1126 起公司机也停放 roles=[]）', () => {
  const c = R.loadCatalog();
  const roles = c.servers['windows-mcp'].roles;
  ok(Array.isArray(roles) && !roles.includes('client'),
    'windows-mcp 不得进通用包（roles 不许含 client；公司机停放或恢复 company 都随用户）');
});
t('playwright 全停放（1201 用户定删，roles 必须为 []）', () => { const c = R.loadCatalog(); eq(c.servers.playwright.roles, []); });
t('remote 条目 headers 只准 {file:}/{env:} 引用，引用文件必须登记在 requiresFile（真 key 永不进目录）', () => {
  const c = R.loadCatalog();
  for (const [n, s] of Object.entries(c.servers)) {
    if (s.type !== 'remote' || !s.headers) continue;
    for (const [hk, hv] of Object.entries(s.headers)) {
      ok(/\{(file|env):[^}]+\}/.test(String(hv)), n + '.' + hk + ' 必须是 {file:…}/{env:…} 引用，不得内联密钥');
      const m = String(hv).match(/\{file:([^}]+)\}/);
      if (m) ok((s.requiresFile || []).some((f) => String(f).replace(/\\/g, '/').toLowerCase() === m[1].replace(/\\/g, '/').toLowerCase()), n + '：headers 引用的文件没登记进 requiresFile');
    }
  }
});
t('目录里的本地条目都不写裸 npx', () => {
  const c = R.loadCatalog();
  for (const [n, s] of Object.entries(c.servers)) {
    ok(!s.command, n + ' 不该在目录里写死 command（命令由解析器生成）');
  }
});

fs.rmSync(tmp, { recursive: true, force: true });

console.log('');
console.log(`通过 ${pass} / 失败 ${fail}`);
if (pass < 25) { console.error('⛔ 命中数下限没过：断言数 ' + pass + ' < 25（判据可能被静默跳过）'); process.exit(1); }
if (fail) { console.error('⛔ 有失败断言'); process.exit(1); }
console.log('✅ resolve_mcp 正反夹具全过');
process.exit(0);