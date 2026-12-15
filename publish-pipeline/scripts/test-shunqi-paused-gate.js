'use strict';
// test-shunqi-paused-gate.js —— 1102 I4 回归测试：暂停账号必须有机器硬闸
//
// 为什么要有：示例企业A2（user@example.com）是老板 1102 点名留给技术测试的号。目标表里
// paused:true，但 product/news 数字还留着 16/9（只叫停发布、没人保证顺手清零）。
// 1102 之前「暂停」只写在任务书里：
//   · preflight --profile yunyi 照旧报 accounts=5，而任务书的继续条件正是 accounts=5；
//   · run-shunqi-account --ent a2 没有任何阻拦。
// 两处都不报错 ⇒ 模型漏读一节就会给技术测试号发稿，所以判据必须落到机器上。
//
// 本夹具：① 目标表解析（含「数字没清零但 paused」这个真实形态）；
//        ② 两个入口确实接上了这份实现（静态接线 + --ent a2 真跑一次退 2）；
//        ③ 现场 preflight 的 paused= 与解析结果对账（跑不到 accounts 步时明说原因，不假装验过）。
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-shunqi-paused-gate.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const target = require('../lib/shunqi-target');

const WS = path.join(__dirname, '..', '..');
const NODE = path.join(WS, 'runtime', 'node', 'node.exe');
const SCRIPTS = __dirname;

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'shunqi-paused-'));
function rootWith(accounts) {
  const r = fs.mkdtempSync(path.join(TMP, 'r-'));
  fs.mkdirSync(path.join(r, 'publish-pipeline', 'cron'), { recursive: true });
  fs.writeFileSync(target.fileOf(r), JSON.stringify({ schema: 1, accounts }, null, 1), 'utf8');
  return r;
}

try {
  // ① 真实形态：paused 但数字还在（判据必须看开关，不看数字为 0）
  {
    const r = rootWith({
      '示例企业A': { product: 16, news: 9 },
      '示例企业A1': { product: 76, news: 39 },
      '示例企业A2': { product: 16, news: 9, paused: true, pausedReason: '留给技术测试' },
      '示例企业A3': { product: 2, news: 1 },
    });
    const paused = target.pausedSet(r);
    assert('① pausedSet 只认 paused:true（示例企业A2）', paused.size === 1 && paused.has('示例企业A2'), [...paused]);
    assert('① plannedTotal 不计暂停账号（25+115+3=143，不是 168）', target.plannedTotal(r) === 143, target.plannedTotal(r));
    const p = target.isPaused(r, '示例企业A2');
    assert('① isPaused 带原因（换人时能看到为什么停）', p.paused === true && /技术测试/.test(p.reason || ''), p);
    assert('① 未暂停账号 isPaused=false', target.isPaused(r, '示例企业A1').paused === false, null);
  }

  // ② 读不到/坏文件：不许当成「全暂停」把整班挡死，但必须留下 error
  {
    const r = fs.mkdtempSync(path.join(TMP, 'missing-'));
    assert('② 目标表不存在 ⇒ plannedTotal=null（区分「0 篇」与「读不到」）', target.plannedTotal(r) === null, target.plannedTotal(r));
    assert('② 目标表不存在 ⇒ pausedSet 为空、error 点名', target.pausedSet(r).size === 0 && /不存在/.test(target.load(r).error || ''), target.load(r).error);
    const bad = rootWith({});
    fs.writeFileSync(target.fileOf(bad), '{ 这不是 JSON', 'utf8');
    assert('② 坏 JSON ⇒ plannedTotal=null 且 error 非空', target.plannedTotal(bad) === null && !!target.load(bad).error, target.load(bad).error);
  }

  // ③ 两个入口都得真的接上这份实现（删掉调用＝闸没了，静态断言会红）
  const pre = fs.readFileSync(path.join(SCRIPTS, 'preflight.js'), 'utf8');
  const runAcct = fs.readFileSync(path.join(SCRIPTS, 'run-shunqi-account.js'), 'utf8');
  assert('③ preflight 用 shunqiTarget.pausedSet 过滤', /shunqiTarget\.pausedSet\(WS\)/.test(pre), null);
  assert('③ preflight 的 RUN 行带 paused=', /kv\.paused\s*=/.test(pre), null);
  assert('③ run-shunqi-account 用 shunqiTarget.isPaused 挡', /shunqiTarget\.isPaused\(ROOT,\s*ent\)/.test(runAcct), null);
  assert('③ run-shunqi-account 挡下后退 2', /pause\.paused[\s\S]{0,400}?process\.exit\(2\)/.test(runAcct), null);

  // ④ 真跑一次暂停账号：必须在做任何事之前退 2（这条不会发布任何东西）
  {
    const live = target.pausedSet(WS);
    const pausedAcct = [...live][0];
    if (!pausedAcct) {
      console.log('  ⚠ 现场目标表里没有 paused 账号，跳过 --ent 实跑（那条用例要有一个真暂停号）');
    } else {
      const alias = { 示例企业A: 'net' };
      const code = Object.keys(alias).find((k) => alias[k] === pausedAcct) || null;
      let short = null;
      // 别名表里名字→aN 的映射（示例企业A1→a1 …）：从 enterprise-aliases.json 的插入顺序推
      const al = JSON.parse(fs.readFileSync(path.join(WS, 'publish-pipeline', 'auth-manager', 'enterprise-aliases.json'), 'utf8')).accounts || {};
      const names = Object.keys(al).filter((k) => (al[k] || {}).of === '示例企业A');
      const idx = names.indexOf(pausedAcct);
      if (idx >= 0) short = 'a' + (idx + 1);
      if (!short && code) short = code;
      if (!short) {
        console.log('  ⚠ 认不出 ' + pausedAcct + ' 对应的 --ent 代号，跳过实跑');
      } else {
        const d = new Date();
        const ymd = String(d.getFullYear()) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
        const r = spawnSync(NODE, [path.join(SCRIPTS, 'run-shunqi-account.js'), '--ent', short, '--date', ymd], { encoding: 'utf8', timeout: 60000 });
        const out = ((r.stdout || '') + (r.stderr || '')).trim();
        assert('④ --ent ' + short + '（' + pausedAcct + '）⇒ 退 2 并说 PAUSED', r.status === 2 && /PAUSED/.test(out), { code: r.status, out: out.slice(0, 200) });
      }
    }
  }

  // ⑤ 现场 preflight：accounts= 与解析结果对账（paused 必须单独计数，不能藏在 accounts 里）
  {
    const live = target.pausedSet(WS);
    const aliases = JSON.parse(fs.readFileSync(path.join(WS, 'publish-pipeline', 'auth-manager', 'enterprise-aliases.json'), 'utf8')).accounts || {};
    const aliasNames = Object.keys(aliases).filter((k) => (aliases[k] || {}).of === '示例企业A' && ((aliases[k] || {}).platforms || []).includes('shunqi'));
    const total = 1 + aliasNames.length;                      // 主企业 + 别名
    const skipped = [...live].length ? 0 : 0;                 // 跳过账号由 skip 文件决定，下面按实际文件算
    const skipDir = path.join(WS, '临时文件');
    let skipCount = 0;
    for (const n of ['示例企业A', ...aliasNames]) if (fs.existsSync(path.join(skipDir, 'skip-' + n + '.txt'))) skipCount++;
    const r = spawnSync(NODE, [path.join(SCRIPTS, 'preflight.js'), '--profile', 'yunyi'], {
      encoding: 'utf8', timeout: 180000,
      env: Object.assign({}, process.env, { WB_MACHINE_ROLE: 'client' }),
    });
    const out = ((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/).pop() || '';
    const m = /RUN accounts=(\d+) skipped=(\d+) paused=(\d+)/.exec(out);
    if (!m) {
      console.log('  ⚠ preflight 这次没走到 accounts 步（' + out.slice(0, 120) + '）——现场对账跳过，不当作验过');
    } else {
      assert('⑤ preflight paused= 与目标表一致（' + live.size + '）', Number(m[3]) === live.size, { line: out, live: [...live] });
      assert('⑤ accounts + skipped + paused = 全部账号数（' + total + '）',
        Number(m[1]) + Number(m[2]) + Number(m[3]) === total,
        { line: out, total, skipCount });
      assert('⑤ accounts 不含暂停账号', Number(m[1]) === total - live.size - Number(m[2]), { line: out });
    }
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}

console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
