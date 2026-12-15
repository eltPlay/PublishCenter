'use strict';
// test-delivery-report-cli.js —— 1102 I1 回归测试：`delivery_report.js --check` 不许再假 OK
//
// 为什么要有：1023 上线的「一处查交付」在 check 模式下只认 blocked/partial，
// 于是三种「什么都没读到」都退 0 打 DELIVERY-OK：
//   ① 客户一行 not-started（当天零动作、零计划、零证据）；
//   ② 接入清单 JSON 坏了（读不到就当没有客户 ⇒ 0 家 ⇒ OK）；
//   ③ 计划 2 篇只发 1 篇（缺篇只进 missing，不改变 status 时也照样 OK）。
// 门禁只回一个退码，假 OK 比不报更贵：看板上「今天没问题」而实际一篇没发。
//
// 本夹具用 --root 在临时树里造三种局面，另加两条「不许把正常日子判红」的对照。
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-delivery-report-cli.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.join(__dirname, '..', '..');
const NODE = path.join(WS, 'runtime', 'node', 'node.exe');
// DELIVERY_TOOL / NO_ROOT 只服务「修前红证」：把 HEAD 版 CLI 拷到临时树里，用同一套断言跑一遍。
//   HEAD 版不认识 --root（会当未知参数退 3，那不是我们要证明的红），所以那一轮改用 WS_ROOT 环境变量
//   指到夹具根。正常跑（不设这两个变量）走真脚本 + --root，与生产调用方式一致。
const TOOL = process.env.DELIVERY_TOOL ? path.resolve(process.env.DELIVERY_TOOL) : path.join(__dirname, 'delivery_report.js');
const NO_ROOT = !!process.env.NO_ROOT;
const D = '2026-01-15';          // 远期日期：杜绝真仓里的 feed/docs 误入
const COMPACT = '20260115';

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-report-'));
const ENT = '夹具企业';

function root(name) {
  const r = path.join(TMP, name);
  fs.mkdirSync(path.join(r, 'publish-pipeline', 'customers'), { recursive: true });
  fs.mkdirSync(path.join(r, 'publish-pipeline', 'input'), { recursive: true });
  fs.mkdirSync(path.join(r, '产物库', '文档'), { recursive: true });
  return r;
}
function customer(r, over) {
  const row = Object.assign({ schema: 1, enterprise: ENT, socialRunBy: 'company' }, over || {});
  fs.writeFileSync(path.join(r, 'publish-pipeline', 'customers', 'fx.json'), JSON.stringify(row, null, 1), 'utf8');
}
function batch(r, items) {
  fs.writeFileSync(path.join(r, 'publish-pipeline', 'input', 'fx-260115-rest.json'),
    JSON.stringify({ enterprise: ENT, items }, null, 1), 'utf8');
}
function progress(r, keys) {
  fs.writeFileSync(path.join(r, 'publish-pipeline', 'progress.json'), JSON.stringify(keys, null, 1), 'utf8');
}
function doc(r, kind, body) {
  const name = kind === 'result' ? `${ENT}-每日发布结果-${COMPACT}.md` : `${ENT}-链接汇总表-${COMPACT}.md`;
  fs.writeFileSync(path.join(r, '产物库', '文档', name), body, 'utf8');
}
function run(r) {
  const ops = path.join(TMP, 'ops-empty');
  fs.mkdirSync(ops, { recursive: true });
  const env = Object.assign({}, process.env, { WB_OPS_ROOT: ops });
  if (NO_ROOT) env.WS_ROOT = r;
  const args = [TOOL].concat(NO_ROOT ? [] : ['--root', r], ['--date', D, '--check']);
  const res = spawnSync(NODE, args, { encoding: 'utf8', timeout: 120000, env });
  const out = ((res.stdout || '') + (res.stderr || '')).trim();
  return { code: res.status, out };
}
const item = (id, platform) => ({ id, title: 'T' + id, enterprise: ENT, platforms: [platform] });
const done = (id, platform) => ({ [`${ENT}:${id}:${platform}`]: { status: 'done', url: 'https://example.com/' + id, mode: 'publish', ts: Date.parse(D + 'T10:00:00') } });

try {
  // ① 零动作：接入清单有这家，但当天没有计划、没有执行、没有交付物 ⇒ not-started
  {
    const r = root('idle');
    customer(r);
    const x = run(r);
    assert('① 零动作 ⇒ 退 2（旧实现退 0 打 DELIVERY-OK）', x.code === 2, x.code);
    assert('① 文案点名 not-started', /DELIVERY-BAD .*not-started/.test(x.out), x.out);
  }

  // ② 接入清单 JSON 损坏 ⇒ 一家都解析不出来，且必须报「数据源坏」
  {
    const r = root('bad-onboarding');
    fs.writeFileSync(path.join(r, 'publish-pipeline', 'customers', 'fx.json'), '{ 这不是 JSON', 'utf8');
    const x = run(r);
    assert('② 坏清单 ⇒ 退 3（旧实现退 0 打 DELIVERY-OK 0 家）', x.code === 3, x.code);
    assert('② check 模式也打印数据源坏（旧实现只在非 check 打印）', /DELIVERY-SOURCE-BAD/.test(x.out), x.out);
  }

  // ③ 计划 2 篇只发 1 篇 ⇒ missing=1 ⇒ partial
  {
    const r = root('short');
    customer(r);
    batch(r, [item('a1', 'sohu'), item('a2', 'csdn')]);
    progress(r, done('a1', 'sohu'));
    doc(r, 'result', '## 链接汇总表\nhttps://example.com/a1\n');
    const x = run(r);
    assert('③ 缺一篇 ⇒ 退 2', x.code === 2, x.code);
    assert('③ 文案点名 partial', /DELIVERY-BAD .*partial/.test(x.out), x.out);
  }

  // ④ 对照：一篇计划、一篇完成、链接齐全 ⇒ 退 0（修完不许把正常日子判红）
  {
    const r = root('ok');
    customer(r);
    batch(r, [item('b1', 'sohu')]);
    progress(r, done('b1', 'sohu'));
    doc(r, 'result', '## 链接汇总表\nhttps://example.com/b1\n');
    const x = run(r);
    assert('④ 正常一天 ⇒ 退 0', x.code === 0, x.out);
    assert('④ 打 DELIVERY-OK', /DELIVERY-OK 1 家/.test(x.out), x.out);
  }

  // ⑤ 目录在但一份清单都没有 ⇒ 不是「0 家无阻塞」，是「什么都没读到」
  {
    const r = root('no-customers');
    const x = run(r);
    assert('⑤ 零客户 ⇒ 退 3（旧实现 DELIVERY-OK 0 家）', x.code === 3, x.code);
    assert('⑤ 文案说清是「一家都没解析出来」', /DELIVERY-NO-CUSTOMERS/.test(x.out), x.out);
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}

console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
