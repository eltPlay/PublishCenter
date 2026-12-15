'use strict';

// scripts/test-machine-role.js —— machine-role.js 的夹具测试（1023 第二轮 P0）
// 全部用临时目录与注入的任务探测器；**不写生产角色文件**（opts.roleFile / WB_MACHINE_ROLE_FILE 一律指到 tmp）。
// 运行：node publish-pipeline/scripts/test-machine-role.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MODULE_PATH = path.resolve(__dirname, '..', 'lib', 'machine-role.js');
const role = require(MODULE_PATH);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'machine-role-test-'));
const envBackup = {
  WB_MACHINE_ROLE: process.env.WB_MACHINE_ROLE,
  WB_MACHINE_ROLE_FILE: process.env.WB_MACHINE_ROLE_FILE,
  WB_ALLOW_COMPANY_SCOPE: process.env.WB_ALLOW_COMPANY_SCOPE
};
let seq = 0;
let total = 0;
let passed = 0;

function restoreEnv() {
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

function clearRoleEnv() {
  delete process.env.WB_MACHINE_ROLE;
  delete process.env.WB_MACHINE_ROLE_FILE;
  delete process.env.WB_ALLOW_COMPANY_SCOPE;
}

function tmpFile(name) {
  return path.join(tmp, `${++seq}-${name}`);
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
}

function roleFile(value) {
  const file = tmpFile('machine-role.json');
  write(file, value);
  return file;
}

function test(name, body) {
  total++;
  try {
    clearRoleEnv();
    body();
    passed++;
    console.log('PASS ' + name);
  } catch (error) {
    console.error('FAIL ' + name + ': ' + error.stack);
  }
}

function expectCode(fn, code) {
  assert.throws(fn, (e) => e && e.code === code, `应抛 ${code}，实际未抛或 code 不符`);
}

function runCli(args, extraEnv) {
  const env = { ...process.env };
  delete env.WB_MACHINE_ROLE;
  delete env.WB_MACHINE_ROLE_FILE;
  delete env.WB_ALLOW_COMPANY_SCOPE;
  Object.assign(env, extraEnv || {});
  return spawnSync(process.execPath, [MODULE_PATH, ...args], { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', env });
}

try {
  clearRoleEnv();
  const missingFile = path.join(tmp, 'never-created.json');

  test('无 env/无文件/无任务 → 默认 client（source=default）', () => {
    const r = role.resolveMachineRole({ roleFile: missingFile, taskProbe: () => false });
    assert.strictEqual(r.role, 'client');
    assert.strictEqual(r.source, 'default');
    assert.strictEqual(r.taskCompany, false);
    // 1029 B6：默认 client 必须带一条明确告警（公司机漏 init 时会绕过跨机闸）
    assert.strictEqual(r.warnings.length, 1);
    assert.match(r.warnings[0], /按 client 处理/);
  });

  test('legacy 计划任务存在 → company（source=task）', () => {
    const r = role.resolveMachineRole({ roleFile: missingFile, taskProbe: () => true });
    assert.strictEqual(r.role, 'company');
    assert.strictEqual(r.source, 'task');
    assert.strictEqual(r.taskCompany, true);
  });

  test('角色文件 company + 任务存在 → source=file，带 machineId/updatedAt', () => {
    const f = roleFile({ schema: 1, role: 'company', machineId: 'company-pc', updatedAt: '2026-10-23T00:00:00.000Z' });
    const r = role.resolveMachineRole({ roleFile: f, taskProbe: () => true });
    assert.strictEqual(r.role, 'company');
    assert.strictEqual(r.source, 'file');
    assert.strictEqual(r.machineId, 'company-pc');
    assert.strictEqual(r.updatedAt, '2026-10-23T00:00:00.000Z');
    assert.strictEqual(r.file, f);
  });

  test('角色文件 client + 无任务 → source=file', () => {
    const f = roleFile({ schema: 1, role: 'client' });
    const r = role.resolveMachineRole({ roleFile: f, taskProbe: () => false });
    assert.strictEqual(r.role, 'client');
    assert.strictEqual(r.source, 'file');
  });

  test('env company 覆盖角色文件 client，并警告与任务信号不一致', () => {
    const f = roleFile({ schema: 1, role: 'client' });
    process.env.WB_MACHINE_ROLE = 'company';
    const r = role.resolveMachineRole({ roleFile: f, taskProbe: () => false });
    assert.strictEqual(r.role, 'company');
    assert.strictEqual(r.source, 'env');
    assert(r.warnings.some((w) => w.includes('WB_MACHINE_ROLE') && w.includes('不一致')), 'warnings 未标注 env 与任务不一致：' + JSON.stringify(r.warnings));
  });

  test('env client 覆盖公司任务，并警告与任务信号不一致', () => {
    process.env.WB_MACHINE_ROLE = 'client';
    const r = role.resolveMachineRole({ roleFile: missingFile, taskProbe: () => true });
    assert.strictEqual(r.role, 'client');
    assert.strictEqual(r.source, 'env');
    assert(r.warnings.some((w) => w.includes('不一致')));
  });

  test('env 与任务一致时无「不一致」警告', () => {
    process.env.WB_MACHINE_ROLE = 'company';
    const r = role.resolveMachineRole({ roleFile: missingFile, taskProbe: () => true });
    assert.strictEqual(r.role, 'company');
    assert(!r.warnings.some((w) => w.includes('不一致')), JSON.stringify(r.warnings));
  });

  test('opts.role 优先于 env（source=option）', () => {
    process.env.WB_MACHINE_ROLE = 'client';
    const r = role.resolveMachineRole({ role: 'company', roleFile: missingFile, taskProbe: () => true });
    assert.strictEqual(r.role, 'company');
    assert.strictEqual(r.source, 'option');
  });

  test('非法 env 值 → MACHINE_ROLE_INVALID（不回落）', () => {
    process.env.WB_MACHINE_ROLE = 'boss';
    expectCode(() => role.resolveMachineRole({ roleFile: missingFile, taskProbe: () => false }), 'MACHINE_ROLE_INVALID');
  });

  test('非法 opts.role → MACHINE_ROLE_INVALID', () => {
    expectCode(() => role.resolveMachineRole({ role: 'server', roleFile: missingFile, taskProbe: () => false }), 'MACHINE_ROLE_INVALID');
  });

  test('角色文件坏 JSON → MACHINE_ROLE_FILE_INVALID（不回落 task/default）', () => {
    const f = roleFile('{ "schema": 1, ');
    expectCode(() => role.resolveMachineRole({ roleFile: f, taskProbe: () => false }), 'MACHINE_ROLE_FILE_INVALID');
  });

  test('角色文件未知 schema → MACHINE_ROLE_FILE_INVALID', () => {
    const f = roleFile({ schema: 2, role: 'company' });
    expectCode(() => role.resolveMachineRole({ roleFile: f, taskProbe: () => true }), 'MACHINE_ROLE_FILE_INVALID');
  });

  test('角色文件未知 role → MACHINE_ROLE_FILE_INVALID', () => {
    const f = roleFile({ schema: 1, role: 'boss' });
    expectCode(() => role.resolveMachineRole({ roleFile: f, taskProbe: () => false }), 'MACHINE_ROLE_FILE_INVALID');
  });

  test('角色文件夹带未知字段 → MACHINE_ROLE_FILE_INVALID（schema 严格）', () => {
    const f = roleFile({ schema: 1, role: 'client', note: '不该出现' });
    expectCode(() => role.resolveMachineRole({ roleFile: f, taskProbe: () => false }), 'MACHINE_ROLE_FILE_INVALID');
  });

  test('角色文件 machineId 为空 → MACHINE_ROLE_FILE_INVALID', () => {
    const f = roleFile({ schema: 1, role: 'client', machineId: '  ' });
    expectCode(() => role.resolveMachineRole({ roleFile: f, taskProbe: () => false }), 'MACHINE_ROLE_FILE_INVALID');
  });

  test('角色文件 updatedAt 非 ISO → MACHINE_ROLE_FILE_INVALID', () => {
    const f = roleFile({ schema: 1, role: 'client', updatedAt: 'yesterday' });
    expectCode(() => role.resolveMachineRole({ roleFile: f, taskProbe: () => false }), 'MACHINE_ROLE_FILE_INVALID');
  });

  test('file=client 但公司任务存在 → MACHINE_ROLE_CONFLICT', () => {
    const f = roleFile({ schema: 1, role: 'client' });
    expectCode(() => role.resolveMachineRole({ roleFile: f, taskProbe: () => true }), 'MACHINE_ROLE_CONFLICT');
  });

  test('file=company 但探测不到公司任务 → MACHINE_ROLE_CONFLICT', () => {
    const f = roleFile({ schema: 1, role: 'company' });
    expectCode(() => role.resolveMachineRole({ roleFile: f, taskProbe: () => false }), 'MACHINE_ROLE_CONFLICT');
  });

  test('任务探测器抛错时按「无任务」处理并给 warning（不静默）', () => {
    const r = role.resolveMachineRole({ roleFile: missingFile, taskProbe: () => { throw new Error('access denied'); } });
    assert.strictEqual(r.role, 'client');
    assert.strictEqual(r.source, 'default');
    assert(r.warnings.some((w) => w.includes('探测失败')), JSON.stringify(r.warnings));
  });

  test('writeRoleFile 原子写：内容合法、无 tmp 残件、可覆盖重写', () => {
    const file = tmpFile('atomic.json');
    const w = role.writeRoleFile('company', { roleFile: file, machineId: 'pc-1' });
    assert.strictEqual(w.file, file);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(j, w.value);
    assert.strictEqual(j.schema, 1);
    assert.strictEqual(j.role, 'company');
    assert.strictEqual(j.machineId, 'pc-1');
    assert(!Number.isNaN(Date.parse(j.updatedAt)), 'updatedAt 不是 ISO：' + j.updatedAt);
    const leftovers = fs.readdirSync(tmp).filter((n) => n.includes('atomic.json.tmp-'));
    assert.deepStrictEqual(leftovers, [], '原子写留下 tmp 残件：' + JSON.stringify(leftovers));
    role.writeRoleFile('client', { roleFile: file });
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).role, 'client');
  });

  test('writeRoleFile 非法角色 → MACHINE_ROLE_INVALID', () => {
    expectCode(() => role.writeRoleFile('boss', { roleFile: tmpFile('bad-role.json') }), 'MACHINE_ROLE_INVALID');
  });

  test('roleFilePath：opts > env > 默认（默认基于 wsroot，不写死盘符）', () => {
    const opt = tmpFile('opt-role.json');
    process.env.WB_MACHINE_ROLE_FILE = tmpFile('env-role.json');
    assert.strictEqual(role.roleFilePath({ roleFile: opt }), path.resolve(opt));
    assert.strictEqual(role.roleFilePath(), path.resolve(process.env.WB_MACHINE_ROLE_FILE));
    delete process.env.WB_MACHINE_ROLE_FILE;
    const def = role.roleFilePath();
    assert(path.isAbsolute(def), '默认角色文件路径不是绝对路径：' + def);
    assert.strictEqual(path.basename(def), 'machine-role.json');
    assert.strictEqual(path.basename(path.dirname(def)), 'auth-state');
  });

  test('CLI --init：首次写入；已存在且不同拒绝（exit 3）；一致不改写；--force 覆盖', () => {
    const file = tmpFile('init-role.json');
    let r = runCli(['--init', 'client'], { WB_MACHINE_ROLE_FILE: file });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    const first = fs.readFileSync(file, 'utf8');
    assert.strictEqual(JSON.parse(first).role, 'client');

    r = runCli(['--init', 'company'], { WB_MACHINE_ROLE_FILE: file });
    assert.strictEqual(r.status, 3, '已存在且不同应 exit 3：' + r.stdout + r.stderr);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), first, '拒绝时不得改写角色文件');

    r = runCli(['--init', 'client'], { WB_MACHINE_ROLE_FILE: file });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), first, '一致时不应改写（updatedAt 保持）');

    r = runCli(['--init', 'company', '--machine-id', 'pc-9', '--force'], { WB_MACHINE_ROLE_FILE: file });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    const forced = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(forced.role, 'company');
    assert.strictEqual(forced.machineId, 'pc-9');
  });

  test('CLI --init：已存在坏文件时默认拒绝（exit 3），--force 才覆盖', () => {
    const file = tmpFile('init-corrupt.json');
    write(file, '{oops');
    let r = runCli(['--init', 'client'], { WB_MACHINE_ROLE_FILE: file });
    assert.strictEqual(r.status, 3, r.stderr + r.stdout);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{oops');
    r = runCli(['--init', 'client', '--force'], { WB_MACHINE_ROLE_FILE: file });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).role, 'client');
  });

  test('CLI --show 只读：打印 JSON，不创建/改写角色文件', () => {
    const file = path.join(tmp, 'show-missing.json');
    const r = runCli(['--show'], { WB_MACHINE_ROLE_FILE: file, WB_MACHINE_ROLE: 'client' });
    assert.strictEqual(r.status, 0, r.stderr + r.stdout);
    assert(!fs.existsSync(file), '--show 不应写盘');
    const j = JSON.parse(r.stdout.trim());
    assert.strictEqual(j.role, 'client');
    assert.strictEqual(j.source, 'env');
  });

  test('CLI --show：角色文件损坏时非零退出并报 ROLE-ERROR', () => {
    const file = tmpFile('show-corrupt.json');
    write(file, 'not json');
    const r = runCli(['--show'], { WB_MACHINE_ROLE_FILE: file });
    assert.notStrictEqual(r.status, 0);
    assert((r.stderr + r.stdout).includes('ROLE-ERROR'), r.stderr + r.stdout);
    assert((r.stderr + r.stdout).includes('MACHINE_ROLE_FILE_INVALID'), r.stderr + r.stdout);
  });
} finally {
  restoreEnv();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
}

console.log(`\n${passed}/${total} 项通过`);
if (passed !== total) process.exit(1);
