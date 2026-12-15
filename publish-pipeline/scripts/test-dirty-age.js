#!/usr/bin/env node
// test-dirty-age.js — 证明 check_dirty_age.js 真的会红（1029 立）。
//
// 三个用例：
//   1) 代码文件脏了且 mtime 3h 前 ⇒ --hours 2 --strict 退出 2，JSON 里有它
//   2) 同一文件 mtime 刚改过 ⇒ 退出 0（不误报）
//   3) 只有 产物库/ 文档脏 ⇒ 不算代码脏（数据不计龄）
//
// 为什么用临时 git 仓库：判据是「git status + mtime」，直接改本仓会污染真实状态。

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'check_dirty_age.js');
const GIT = process.env.WB_GIT || 'git';
let pass = 0, fail = 0;

function ok(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

function run(dir, args) {
  const r = spawnSync(process.execPath, [SCRIPT, '--root', dir].concat(args), { encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function git(dir, args) {
  const r = spawnSync(GIT, ['-C', dir].concat(args), { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || ''));
  return r.stdout;
}

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dirty-age-'));
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'test@local']);
  git(dir, ['config', 'user.name', 'test']);
  fs.mkdirSync(path.join(dir, 'publish-pipeline', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, '产物库', '文档'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'publish-pipeline', 'lib', 'x.js'), '// v1\n', 'utf8');
  fs.writeFileSync(path.join(dir, '产物库', '文档', 'a.md'), '# v1\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

function touchOld(file, hoursAgo) {
  const t = new Date(Date.now() - hoursAgo * 3600000);
  fs.utimesSync(file, t, t);
}

// 1) code dirty 3h ⇒ red
{
  const dir = tmpRepo();
  const f = path.join(dir, 'publish-pipeline', 'lib', 'x.js');
  fs.writeFileSync(f, '// v2\n', 'utf8');
  touchOld(f, 3);
  const r = run(dir, ['--hours', '2', '--strict', '--json']);
  let j = null; try { j = JSON.parse(r.out); } catch (_) {}
  ok('用例1：脏 3h 的代码文件 --strict 退出 2', r.code === 2, 'exit=' + r.code + ' out=' + r.out.slice(0, 160));
  ok('用例1：JSON 点名该文件且 oldestHours≈3', !!j && j.code.some((c) => c.path.endsWith('publish-pipeline/lib/x.js')) && Math.abs((j.oldestHours || 0) - 3) < 0.5,
    j ? JSON.stringify({ oldest: j.oldestHours, code: j.code }) : 'no json');
  fs.rmSync(dir, { recursive: true, force: true });
}

// 2) code dirty but fresh ⇒ green
{
  const dir = tmpRepo();
  const f = path.join(dir, 'publish-pipeline', 'lib', 'x.js');
  fs.writeFileSync(f, '// v3\n', 'utf8');
  const r = run(dir, ['--hours', '2', '--strict', '--json']);
  let j = null; try { j = JSON.parse(r.out); } catch (_) {}
  ok('用例2：刚改的代码文件不判红', r.code === 0 && !!j && j.codeCount === 1 && j.oldestHours < 0.1,
    'exit=' + r.code + ' ' + (j ? JSON.stringify({ count: j.codeCount, oldest: j.oldestHours }) : 'no json'));
  fs.rmSync(dir, { recursive: true, force: true });
}

// 3) only docs dirty ⇒ not code
{
  const dir = tmpRepo();
  const f = path.join(dir, '产物库', '文档', 'a.md');
  fs.writeFileSync(f, '# v2\n', 'utf8');
  touchOld(f, 8);
  const r = run(dir, ['--hours', '2', '--strict', '--json']);
  let j = null; try { j = JSON.parse(r.out); } catch (_) {}
  ok('用例3：产物库文档脏 8h 不算代码脏', r.code === 0 && !!j && j.codeCount === 0 && j.dataCount >= 1,
    'exit=' + r.code + ' ' + (j ? JSON.stringify({ code: j.codeCount, data: j.dataCount }) : 'no json'));
  fs.rmSync(dir, { recursive: true, force: true });
}

// 4) 产物脏 30h ⇒ 代码仍绿；--include-products 只在流水账里点名（不判负）
{
  const dir = tmpRepo();
  const f = path.join(dir, '产物库', '文档', 'a.md');
  fs.writeFileSync(f, '# v3\n', 'utf8');
  touchOld(f, 30);
  const r = run(dir, ['--hours', '2', '--strict', '--include-products', '--product-hours', '24', '--json']);
  let j = null; try { j = JSON.parse(r.out); } catch (_) {}
  ok('用例4：产物脏 30h 不判负，但 --include-products 点名它', r.code === 0 && !!j && j.codeCount === 0 && (j.productOverCount || 0) === 1 && (j.products || []).some((p) => p.path.endsWith('产物库/文档/a.md')),
    'exit=' + r.code + ' ' + (j ? JSON.stringify({ code: j.codeCount, over: j.productOverCount }) : 'no json'));
  const r2 = run(dir, ['--hours', '2', '--strict', '--include-products', '--product-hours', '24']);
  ok('用例4：人读输出有流水账小节', /未提交的产物\/数据/.test(r2.out) && /只报不判负/.test(r2.out),
    r2.out.slice(0, 200));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\ndirty-age 判据自测：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
