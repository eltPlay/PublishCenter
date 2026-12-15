#!/usr/bin/env node
// test-meshc-binding.js —— `工具脚本\meshc.ps1` 的参数绑定回归（1102 D5）。
//
// 事故：PS 5.1 在 param 块带 Mandatory 参数时，会在 $PSScriptRoot 尚未赋值前求值
// 参数默认值，旧写法 `[string]$NodeExe = (Join-Path (Split-Path -Parent $PSScriptRoot) ...)`
// 于是在**绑定阶段**就抛 "Cannot bind argument to parameter 'Path' because it is an empty
// string"，每个 -Action 都在脚本正文之前死掉。
//
// 判据：用假 token 文件跑一次，脚本应当走到正文的依赖检查（"missing dependency"），
// 而不是停在 Split-Path/Cannot bind。只验绑定，不连 MeshCentral、不碰真 token。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-meshc-binding.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PS = path.join(__dirname, '..', '..', '工具脚本', 'meshc.ps1');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'meshc-bind-'));
const r = spawnSync('powershell.exe', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS,
  '-Action', 'devices',
  '-TokenFile', path.join(TMP, 'no-such-token.txt')
], { encoding: 'utf8', timeout: 60000 });
const out = String(r.stdout || '') + String(r.stderr || '');
let fail = 0;
const ck = (ok, name) => { console.log((ok ? '  ok   ' : '  FAIL ') + name); if (!ok) fail++; };
ck(!/Split-Path|Cannot bind argument/i.test(out), '参数绑定不再抛 Split-Path / Cannot bind');
ck(/missing dependency/.test(out), '已走到正文依赖检查（说明 NodeExe 默认值已算出）');
ck(r.status !== 0, '假 token 场景按预期非 0 退出（不是静默成功）');
fs.rmSync(TMP, { recursive: true, force: true });
if (fail) console.log('  输出摘要：' + out.split(/\r?\n/).filter(Boolean).slice(0, 3).join(' | '));
console.log(`\ntest-meshc-binding：${3 - fail}/3 通过`);
process.exit(fail ? 1 : 0);
