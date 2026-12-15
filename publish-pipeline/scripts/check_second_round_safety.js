'use strict';

// check_second_round_safety.js —— 第二轮 P0 隔离验收汇总（1023）。
// 只跑夹具：机器角色/承接闸、按机令牌、更新包预检回滚、恢复演练自测。不启生产服务、不写工作空间。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { WS_ROOT } = require('../lib/wsroot');
const NODE = path.join(WS_ROOT, 'runtime', 'node', 'node.exe');
const PYTHON = path.join(WS_ROOT, 'runtime', 'python', 'python.exe');

const CHECKS = [
  { name: 'machine-role', file: 'publish-pipeline/scripts/test-machine-role.js', program: NODE, before: [], after: [] },
  { name: 'client-scope', file: 'publish-pipeline/lib/client-scope.js', program: NODE, before: [], after: ['--selftest'] },
  { name: 'machine-token', file: 'publish-pipeline/scripts/test-deploy-token-scope.js', program: NODE, before: [], after: [] },
  { name: 'apply-update', file: 'publish-pipeline/scripts/test_apply_update_package.py', program: PYTHON, before: ['-X', 'utf8'], after: [] },
  { name: 'migration-plan', file: 'publish-pipeline/scripts/test_migration_plan.py', program: PYTHON, before: ['-X', 'utf8'], after: [] },
  { name: 'restore-drill', file: 'publish-pipeline/scripts/restore_drill.py', program: PYTHON, before: ['-X', 'utf8'], after: ['--selftest'] },
];

function verdict(output, name, status) {
  const text = String(output || '');
  if (status !== 0) return false;
  if (name === 'machine-role') {
    const m = text.match(/(\d+)\/(\d+) 项通过/);
    return !!m && Number(m[1]) > 0 && m[1] === m[2];
  }
  if (name === 'client-scope') return /client-scope 自检通过/.test(text);
  if (name === 'machine-token') {
    const m = text.match(/RESULT assertions=(\d+) pass=(\d+) fail=(\d+); tempRemoved=true/);
    return !!m && Number(m[1]) > 0 && m[1] === m[2] && m[3] === '0';
  }
  if (name === 'apply-update' || name === 'migration-plan') {
    const m = text.match(/Ran (\d+) tests?\b/);
    return !!m && Number(m[1]) > 0 && /^OK\s*$/m.test(text);
  }
  if (name === 'restore-drill') {
    const m = text.match(/restore-drill selftest: (\d+)\/(\d+) ok/);
    return !!m && Number(m[1]) > 0 && m[1] === m[2];
  }
  return false;
}

function selftest() {
  const fixtures = {
    'machine-role': '26/26 项通过',
    'client-scope': 'client-scope 自检通过',
    'machine-token': 'RESULT assertions=43 pass=43 fail=0; tempRemoved=true',
    'apply-update': 'Ran 26 tests\nOK',
    'migration-plan': 'Ran 6 tests\nOK',
    'restore-drill': 'restore-drill selftest: 4/4 ok',
  };
  const broken = {
    'machine-role': ['0/26 项通过', '25/26 项通过'],
    'client-scope': ['自检失败'],
    'machine-token': ['RESULT assertions=43 pass=42 fail=1; tempRemoved=true', 'RESULT assertions=43 pass=43 fail=0; tempRemoved=false'],
    'apply-update': ['Ran 0 tests\nOK', 'Ran 26 tests\nFAILED'],
    'migration-plan': ['Ran 0 tests\nOK', 'Ran 6 tests\nFAILED'],
    'restore-drill': ['restore-drill selftest: 3/4 ok', 'restore-drill selftest: 0/0 ok'],
  };
  let n = 0;
  for (const check of CHECKS) {
    const good = fixtures[check.name];
    assert.strictEqual(verdict(good, check.name, 0), true); n++;
    assert.strictEqual(verdict(good, check.name, 1), false); n++;
    assert.strictEqual(verdict('', check.name, 0), false); n++;
    for (const bad of broken[check.name]) { assert.strictEqual(verdict(bad, check.name, 0), false); n++; }
  }
  console.log(`Second-round runner selftest: ${n}/${n} passed; no child commands executed`);
}

function main() {
  if (process.argv.includes('--selftest')) { selftest(); return 0; }
  if (process.argv.length > 2) throw new Error('Only --selftest is supported');
  let failed = 0;
  for (const check of CHECKS) {
    const file = path.join(WS_ROOT, check.file);
    if (!fs.existsSync(file)) { console.log('FAIL missing: ' + check.file); failed++; continue; }
    const r = spawnSync(check.program, [...check.before, file, ...check.after], {
      cwd: WS_ROOT, encoding: 'utf8', timeout: 300000,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    });
    const output = String(r.stdout || '') + '\n' + String(r.stderr || '');
    const ok = verdict(output, check.name, r.status);
    if (!ok) failed++;
    console.log((ok ? 'PASS ' : 'FAIL ') + check.file + ' exit=' + r.status);
    if (!ok) console.log(output.trim().split(/\r?\n/).slice(-8).join('\n'));
  }
  console.log(`Second-round safety: ${CHECKS.length - failed}/${CHECKS.length} suites passed; failures=${failed}; isolated fixtures only`);
  return failed ? 1 : 0;
}

module.exports = { verdict, CHECKS };
if (require.main === module) {
  try { process.exitCode = main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
