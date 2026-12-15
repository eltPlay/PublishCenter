// test-instruction-must.js —— 1102 F2 回归测试：`must:true` 的指令文件缺失必须判负
//
// 为什么要有这个夹具：`check_instruction_load.js` 是「AGENTS.md 30 KB 预算」的唯一机器门（selfcheck
// 与 rule_guard 钩子都从它取）。旧实现里 `targets` 那条明明标了 `must: true`，缺件分支却只打
// 「（不存在，跳过）」然后 `continue` —— 于是**临时树里没有 AGENTS.md**、或者文件名被改掉、
// 或者脚本在错误目录下跑，都会得到「超预算 0 个」+ exit 0：门禁全绿，而它其实一件都没量。
//
// 这类「没验＝通过」是 0908 元规则点名的第一类静默失效（门禁自己说谎），所以判据必须能红。
// 夹具用 `--root` 造临时树，不碰真工作空间：
//   ① 空树（没有 AGENTS.md）      ⇒ exit 1，且文案点名 must:true
//   ② 有最小 AGENTS.md（在预算内）+ 别名表 JSON ⇒ exit 0（证明修完没有把正常情形判红；
//     1103 别名表正本外置后，缺 JSON 同样红——本夹具把它一并造出来）
//   ③ 有 AGENTS.md 但超预算        ⇒ exit 1（预算那条判据本身还活着）
//   ④ 真工作空间                   ⇒ 「1/1 个指令文件在位」（防止 --root 改写路径后找错文件）
//
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-instruction-must.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'check_instruction_load.js');
const NODE = process.execPath;
const REAL_ROOT = path.join(__dirname, '..', '..');

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
function run(root) {
  const r = spawnSync(NODE, [SCRIPT, '--root', root], { encoding: 'utf8', timeout: 120000 });
  const out = (r.stdout || '') + (r.stderr || '');
  return { status: r.status, out };
}
const has = (out, s) => out.indexOf(s) >= 0;

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'instruction-must-'));
try {
  // 最小 AGENTS.md（非空即可被 measure() 量）。1103 别名表正本外置后，「别名表体检」改认
  //   publish-pipeline/rules/section-aliases.json（夹具要同造，见 ②）；AGENTS 本体不再需要嵌表。
  const MIN_AGENTS = '# 夹具 AGENTS\n';

  const emptyRoot = path.join(TMP, 'empty');
  fs.mkdirSync(emptyRoot, { recursive: true });
  const r1 = run(emptyRoot);
  assert('① 没有 AGENTS.md 的树 ⇒ exit 1（旧实现退 0）', r1.status === 1, r1.status);
  assert('① 文案点名 must:true，不是含糊的「跳过」',
    has(r1.out, '必须存在的指令文件不在（must:true）') || has(r1.out, 'must:true'),
    r1.out.split(/\r?\n/).filter((l) => l.trim()).slice(-3));
  assert('① 结果行说清「在位 0/1」而不是「超预算 0 个」', has(r1.out, '0/1 个指令文件在位'), null);

  const okRoot = path.join(TMP, 'ok');
  fs.mkdirSync(okRoot, { recursive: true });
  fs.writeFileSync(path.join(okRoot, 'AGENTS.md'), MIN_AGENTS, 'utf8');
  // 别名表正本（1103 外置为 JSON）：造一行指向夹具册，证明「--root 也管到了别名表这一节」
  fs.mkdirSync(path.join(okRoot, 'publish-pipeline', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(okRoot, 'publish-pipeline', 'rules', 'section-aliases.json'),
    JSON.stringify({ rows: [{ left: '「旧节名甲」', right: '见 `规范/夹具册.md`' }] }), 'utf8');
  fs.mkdirSync(path.join(okRoot, '规范'), { recursive: true });
  fs.writeFileSync(path.join(okRoot, '规范', '夹具册.md'), '# 夹具册\n', 'utf8');
  const r2 = run(okRoot);
  assert('② 有 AGENTS.md 且在预算内 ⇒ exit 0（修完不许把正常情形判红）', r2.status === 0, r2.status);
  assert('② 别名字段照旧做体检（说明 --root 也管到了别名表这一节）', has(r2.out, '别名表体检'), null);

  const bigRoot = path.join(TMP, 'big');
  fs.mkdirSync(bigRoot, { recursive: true });
  // 31 KB：刚好越过 30 KB 预算线（阈值正本在 rule-checks.js，夹具只依赖「比它大」）
  const pad = '# 正文\n' + '预'.repeat(11 * 1024) + '\n';
  fs.writeFileSync(path.join(bigRoot, 'AGENTS.md'), MIN_AGENTS + pad, 'utf8');
  const r3 = run(bigRoot);
  assert('③ 超预算 ⇒ 仍 exit 1（预算判据没被 must 分支抢掉）', r3.status === 1, r3.status);
  assert('③ 文案仍是「超出预算」', has(r3.out, '超出预算'), null);

  const r4 = run(REAL_ROOT);
  assert('④ 真工作空间：1/1 个指令文件在位（--root 没把路径带错）',
    has(r4.out, '1/1 个指令文件在位'), r4.out.split(/\r?\n/).filter((l) => l.includes('个指令文件在位')));
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}

console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
