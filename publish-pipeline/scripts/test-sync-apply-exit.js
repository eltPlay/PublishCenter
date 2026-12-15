#!/usr/bin/env node
// test-sync-apply-exit.js —— `sync_deploy_share.ps1 -Apply` 失败必须退出非 0（1102 D6）。
//
// 事故：旧写法 `if ($Apply) { $null = Invoke-ApplyStaged }` 把 apply 的退码丢掉，
// 即使更新包应用失败（9876 停在停机状态、版本还是旧的），脚本仍打 DONE、仍退 0，
// 计划任务 LastTaskResult=0，没有任何人或告警被叫醒。
//
// 做法：从脚本里**原样抠出** `if ($Apply) {...}` 这一块，在子 PowerShell 里
// 用桩函数 Invoke-ApplyStaged 返回 1 / 0 各跑一次。这样验的是真控制流，不是 grep。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-sync-apply-exit.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = path.join(__dirname, 'sync_deploy_share.ps1');
const text = fs.readFileSync(SRC, 'utf8');
const m = text.match(/^if \(\$Apply\) \{[\s\S]*?^\}\s*$/m);
if (!m) { console.log('  FAIL 找不到 `if ($Apply) {...}` 块（脚本结构变了，先更新夹具）'); process.exit(1); }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-apply-'));
function run(stubRc) {
  const file = path.join(TMP, `harness-${stubRc}.ps1`);
  const body = [
    "$ErrorActionPreference = 'Stop'",
    '$Apply = $true',
    "$localVer = 'test-ver'",
    `function Invoke-ApplyStaged { return ${stubRc} }`,
    m[0],
    "Write-Host 'REACHED-END'",
    'exit 0',
    ''
  ].join('\r\n');
  fs.writeFileSync(file, '\ufeff' + body, 'utf8');   // BOM：块里有中文，PS 5.1 才不按 GBK 解
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

let fail = 0;
const ck = (ok, name) => { console.log((ok ? '  ok   ' : '  FAIL ') + name); if (!ok) fail++; };

const bad = run(1);
ck(bad.code === 1, `apply 失败时脚本退 1（实到 ${bad.code}）`);
ck(/APPLY FAILED/.test(bad.out), 'apply 失败时打印 APPLY FAILED（人能看见）');
ck(!/REACHED-END/.test(bad.out), 'apply 失败时不再往下走、不再打 DONE 假成功');

const ok = run(0);
ck(ok.code === 0, `apply 成功时脚本退 0（实到 ${ok.code}）`);
ck(/REACHED-END/.test(ok.out), 'apply 成功时继续走完正文');
ck(!/APPLY FAILED/.test(ok.out), '成功路径不误报 APPLY FAILED');

// 防回退：把退码丢回 $null 的旧写法不许再出现（注释里提到旧写法不算）
const codeOnly = text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
ck(!/\$null\s*=\s*Invoke-ApplyStaged/.test(codeOnly), '脚本里没有 `$null = Invoke-ApplyStaged`（退码不许被丢弃）');

fs.rmSync(TMP, { recursive: true, force: true });
if (fail) console.log('  输出摘要：' + bad.out.split(/\r?\n/).filter(Boolean).slice(-3).join(' | '));
console.log(`\ntest-sync-apply-exit：${7 - fail}/7 通过`);
process.exit(fail ? 1 : 0);
