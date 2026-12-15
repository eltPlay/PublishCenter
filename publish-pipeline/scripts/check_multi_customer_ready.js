#!/usr/bin/env node
/**
 * scripts/check_multi_customer_ready.js —— 多客户上架就绪门禁（1201 立，只读）
 *
 * 为什么：一机多客户（WorkBuddy 式）的隔离底座是「企业×平台」端口（auth-manager/ports.js）＋
 *   按企业 profile（auth-manager/store.js profiles/<企业>/<平台>）＋publock(企业,平台)。
 *   一台机要接多个客户，前置是：每个客户进 enterprises.json 且有唯一 portOffset、profile/登录态就位。
 *   本门只读断言这些前置，缺项判红；登录态缺失报「待登录」不判红（重登是后续授权动作）。
 * 用法：node publish-pipeline/scripts/check_multi_customer_ready.js [--root <ws>] [--enterprise <名>] [--platforms a,b,c] [--selftest]
 * 真实模式另调 ports.validate() 复核端口分配（唯一/不撞保留），不重复实现端口数学。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const argv = process.argv.slice(2);
const argOf = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const WS = path.resolve(argOf('--root') || path.join(__dirname, '..', '..'));
const FOCUS = argOf('--enterprise') || '';
const PLATFORMS = (argOf('--platforms') || 'shunqi,sohu,toutiao').split(',').map((s) => s.trim()).filter(Boolean);

function readEnt(root) {
  const f = path.join(root, 'publish-pipeline', 'auth-manager', 'enterprises.json');
  if (!fs.existsSync(f)) return { problems: ['读不到 enterprises.json：' + f], list: [], off: {} };
  try {
    const e = JSON.parse(fs.readFileSync(f, 'utf8'));
    return { problems: [], list: Array.isArray(e.list) ? e.list : [], off: e.portOffsets || {} };
  } catch (err) { return { problems: ['enterprises.json 解析失败：' + err.message], list: [], off: {} }; }
}

function profileExists(root, ent, platform) {
  return fs.existsSync(path.join(root, 'publish-pipeline', 'profiles', ent, platform));
}

// 上架前置断言（selftest 与真实模式共用）：list 非空、每企业有偏移、偏移唯一且为 100 倍数。
function onboardProblems(list, off) {
  const problems = [];
  if (!list.length) problems.push('enterprises.json list 为空（没有任何客户上架）');
  const seen = new Map();
  for (const ent of list) {
    const v = off[ent];
    if (v === undefined || v === null) { problems.push('客户未分配 portOffset：' + ent); continue; }
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n % 100 !== 0) problems.push('portOffset 非法（须 100 的非负倍数）：' + ent + '=' + v);
    if (seen.has(n)) problems.push('portOffset 撞车：' + ent + ' 与 ' + seen.get(n) + ' 都是 ' + n);
    else seen.set(n, ent);
  }
  return problems;
}

function assess(root) {
  const { problems, list, off } = readEnt(root);
  problems.push(...onboardProblems(list, off));
  const rows = [];
  for (const ent of list) {
    if (FOCUS && ent !== FOCUS) continue;
    const present = PLATFORMS.filter((p) => profileExists(root, ent, p));
    rows.push({ ent, offset: off[ent], profiles: present.length + '/' + PLATFORMS.length, login: present.length ? '部分就位' : '待登录' });
  }
  if (FOCUS && !list.includes(FOCUS)) problems.push('聚焦客户不在 enterprises.json：' + FOCUS);
  return { problems, rows };
}

if (argv.includes('--selftest')) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-ready-'));
  const mk = (name, list, off, profiles) => {
    const root = path.join(tmp, name);
    fs.mkdirSync(path.join(root, 'publish-pipeline', 'auth-manager'), { recursive: true });
    fs.writeFileSync(path.join(root, 'publish-pipeline', 'auth-manager', 'enterprises.json'), JSON.stringify({ list, portOffsets: off }));
    for (const [ent, p] of profiles) fs.mkdirSync(path.join(root, 'publish-pipeline', 'profiles', ent, p), { recursive: true });
    return root;
  };
  const good = mk('good', ['A', 'B'], { A: 0, B: 100 }, [['A', 'shunqi'], ['B', 'shunqi']]);
  const badMissing = mk('bad-missing', ['A', 'B'], { A: 0 }, []);
  const badDup = mk('bad-dup', ['A', 'B'], { A: 0, B: 0 }, []);
  const g = assess(good), m = assess(badMissing), d = assess(badDup);
  const pass = g.problems.length === 0 && m.problems.length > 0 && d.problems.length > 0;
  console.log('结果：' + (pass ? 'PASS' : 'FAIL') + '（正例绿=' + (g.problems.length === 0) + '，缺偏移红=' + (m.problems.length > 0) + '，撞车红=' + (d.problems.length > 0) + '）');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(pass ? 0 : 1);
}

const { problems, rows } = assess(WS);
// 真实模式：端口分配唯一/不撞保留 交给 ports.validate()（单一正本），不在此重复实现。
try {
  const ports = require(path.join(WS, 'publish-pipeline', 'auth-manager', 'ports.js'));
  const vp = ports.validate();
  for (const p of vp) problems.push('ports.validate：' + p);
} catch (err) { problems.push('ports.js 加载/校验失败：' + err.message); }

for (const r of rows) console.log('  ' + r.ent + '  offset=' + r.offset + '  profiles=' + r.profiles + '  ' + r.login);
if (problems.length) {
  for (const p of problems) console.log('⚠ ' + p);
  console.log('多客户上架就绪：不齐（' + problems.length + ' 处）');
  process.exit(1);
}
console.log('多客户上架就绪：' + rows.length + ' 个客户前置齐备（登录态缺失仅提示，不判红）');
process.exit(0);