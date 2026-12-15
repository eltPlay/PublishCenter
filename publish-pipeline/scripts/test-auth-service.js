#!/usr/bin/env node
'use strict';

// 把 auth-service 与 9876 适配层的单测纳入 test-lane auto 桶；不启动 9876/生产服务、不碰 Chrome。
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..', '..');
const dirs = [
  path.join(root, 'publish-pipeline', 'auth-service', 'test'),
  path.join(root, 'publish-pipeline', 'auth-manager', 'test'),
];
const files = [];
for (const dir of dirs) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.test.js')).sort(); }
  catch (error) {
    console.error('读取测试目录失败：' + dir + '：' + error.message);
    process.exit(1);
  }
  for (const name of names) files.push(path.join(dir, name));
}
if (!files.length) {
  console.error('没有找到 auth-service/auth-manager 测试文件');
  process.exit(1);
}
const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, encoding: 'utf8', timeout: 120000 });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
if (result.error) {
  console.error('test-auth-service 启动失败：' + result.error.message);
  process.exit(1);
}
process.exit(result.status === 0 ? 0 : 1);