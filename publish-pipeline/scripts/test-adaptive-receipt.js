#!/usr/bin/env node
// test-adaptive-receipt.js —— `wb_publish_adaptive.ps1 -Wait` 必须按回执判成败（1102 D5）。
//
// 事故：补发窗口按回执等到了结果，却只 `Write-Host "exit=..."` 然后走完正文隐式退 0。
// 客户机 index.js 退 4（有篇目失败）、或客户侧超时（timedOut=true）时，公司侧的计划任务
// 与 agent 都看到「成功」——于是没人补发，剩下的篇目躺在那里一整天。
//
// 做法：从脚本里**原样抠出** ADAPTIVE-WAIT 标记块，在子 PowerShell 里用桩 Wait-Receipt
// 喂四种回执（成功 / 失败非零 / 客户侧超时 / 回执根本不来），断言退出码。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-adaptive-receipt.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = path.join(__dirname, 'wb_publish_adaptive.ps1');
const text = fs.readFileSync(SRC, 'utf8');
const BEGIN = '# === ADAPTIVE-WAIT-BEGIN ===';
const END = '# === ADAPTIVE-WAIT-END ===';
const bi = text.indexOf(BEGIN);
const ei = text.indexOf(END);
if (bi < 0 || ei < 0 || ei < bi) {
  console.log('  FAIL 找不到 ADAPTIVE-WAIT 标记块（脚本结构变了，先更新夹具）');
  process.exit(1);
}
const block = text.slice(bi + BEGIN.length, ei);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'adaptive-receipt-'));
let fail = 0;
let total = 0;
const ck = (ok, name, extra) => {
  total++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !extra ? '' : ' —— ' + extra));
  if (!ok) fail++;
};

/** stub: 返回的 PS 代码，负责定义 function Wait-Receipt。 */
function run(stub, label) {
  const harness = path.join(TMP, 'h-' + label + '.ps1');
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    "$pubId = 'cmd-20261102-120000-abcd-user'",
    '$timeoutSec = 60',
    stub,
    block,
    "Write-Host 'AFTER-WAIT'",
    'exit 0',
    ''
  ].join('\r\n');
  fs.writeFileSync(harness, '\ufeff' + ps, 'utf8');
  const env = { ...process.env };
  delete env.PSModulePath;   // 继承 pwsh 的 PSModulePath 会让 5.1 找不到自己的模块
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], {
    encoding: 'utf8', timeout: 60000, env,
  });
  return { code: r.status, out: String(r.stdout || '') + String(r.stderr || '') };
}

const receipt = (exit, timedOut, stdout) =>
  `function Wait-Receipt { return [pscustomobject]@{ exit = ${exit}; timedOut = $${timedOut ? 'true' : 'false'}; stdout = ${JSON.stringify(stdout || '')}; stderr = '' } }`;

// ---- 1) 回执 exit=0 ⇒ 退 0，且把输出尾巴打出来（人能看见跑了什么） ----
{
  const r = run(receipt(0, false, 'line-a\nline-b'), 'ok');
  ck(r.code === 0, `回执 exit=0 ⇒ 退 0（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(/AFTER-WAIT/.test(r.out), '成功路径走完块（没有早退）');
  ck(/receipt exit=0 timedOut=False/.test(r.out), '打印回执摘要');
  ck(/line-b/.test(r.out), '回执 stdout 尾巴被打印（失败时才有线索）');
}

// ---- 2) 回执 exit=4 ⇒ 脚本也退 4（不是 0） ----
{
  const r = run(receipt(4, false, 'partial: 3 failed'), 'exit4');
  ck(r.code === 4, `回执 exit=4 ⇒ 脚本退 4（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(/publish failed with exit 4/.test(r.out), '打印「publish failed with exit 4」');
  ck(/partial: 3 failed/.test(r.out), '失败回执的 stdout 照样打印（排障靠它）');
  ck(!/AFTER-WAIT/.test(r.out), '失败后不再往下走（不假成功）');
}

// ---- 3) 客户侧超时（timedOut=true，exit 可能是 0）⇒ 退 7 ----
{
  const r = run(receipt(0, true, 'still running'), 'timedout');
  ck(r.code === 7, `回执 timedOut=true ⇒ 退 7（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(/hit its timeout on the customer side/.test(r.out), '说明是客户侧超时、剩余篇目仍待发');
  ck(!/AFTER-WAIT/.test(r.out), '超时后不再往下走');
}

// ---- 4) 回执根本不来（Wait-Receipt 抛错）⇒ 退 7，并说明结果未知 ----
{
  const r = run("function Wait-Receipt { throw 'receipt timeout after 360s: cmd-x' }", 'noreceipt');
  ck(r.code === 7, `回执超时 ⇒ 退 7（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(/receipt never arrived/.test(r.out), '打印 receipt never arrived');
  ck(/result UNKNOWN/.test(r.out), '明确说结果未知、重跑前先核对（不猜成功/失败）');
  ck(!/AFTER-WAIT/.test(r.out), '回执超时后不再往下走');
}

// ---- 5) 防回退：-Wait 分支里不许再出现「只打印不判退码」 ----
{
  ck(/exit \$rc/.test(block), '块里按回执退码（exit $rc）');
  ck(/exit 7/.test(block), '块里超时用 7');
  ck(/\$prec\.timedOut/.test(block), '块里检查 timedOut（客户侧超时不能当成功）');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\ntest-adaptive-receipt：${total - fail}/${total} 通过`);
process.exit(fail ? 1 : 0);
