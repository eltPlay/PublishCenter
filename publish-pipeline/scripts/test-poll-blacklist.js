#!/usr/bin/env node
// test-poll-blacklist.js —— SYSTEM 车道浏览器黑名单必须"按 token 判"，不能按裸字符串（1102 D6）。
//
// 事故：旧实现 `[regex]::Match($j.cmd, $SYSTEM_BROWSER_BLACKLIST)` 直接在原文上找
// `chrome(\.exe)?\s` / `open-*.js`。写成下列任一形态就绕过去了：
//   1) 带引号的 exe：`"C:\...\msedge.exe" --profile-directory=Default`
//   2) Start-Process：`Start-Process msedge`
//   3) 字符串拼接/require：`node -e "require('./open-platform')"`
//   4) 套在嵌套 PowerShell 里：`powershell -Command "Start-Process 'D:\...\chrome.exe'"`
// SYSTEM 道启动浏览器会毁掉桌面用户的 DPAPI 登录态，所以这里必须 fail-closed。
//
// 做法：从 wb_poll_inbox.ps1 里**原样抠出** SYSTEM-GUARD 标记块，在子 PowerShell 里
// 跑六种绕过写法 + 五种正常命令，再核对回执已写结构化 {exe,args}。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-poll-blacklist.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = path.join(__dirname, 'wb_poll_inbox.ps1');
const text = fs.readFileSync(SRC, 'utf8');
const BEGIN = '# === SYSTEM-GUARD-BEGIN ===';
const END = '# === SYSTEM-GUARD-END ===';
const bi = text.indexOf(BEGIN);
const ei = text.indexOf(END);
if (bi < 0 || ei < 0 || ei < bi) {
  console.log('  FAIL 找不到 SYSTEM-GUARD 标记块（脚本结构变了，先更新夹具）');
  process.exit(1);
}
const block = text.slice(bi + BEGIN.length, ei);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-blacklist-'));
let fail = 0;
let total = 0;
const ck = (ok, name, extra) => {
  total++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !extra ? '' : ' —— ' + extra));
  if (!ok) fail++;
};

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/** 在子 PowerShell 里跑：每个命令一行 VERDICT:<JSON>，含 matched/shape。 */
function run(commands) {
  const harness = path.join(TMP, 'h-' + Math.random().toString(36).slice(2) + '.ps1');
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    block,
    '$cases = @(',
    commands.map((c) => '  ' + psQuote(c)).join(',\r\n'),
    ')',
    'foreach ($c in $cases) {',
    '  $m = Test-SystemBrowser $c',
    '  $s = Get-CommandShape $c',
    '  $o = [ordered]@{ cmd = $c; matched = $m; exe = $s.exe; args = @($s.args) }',
    '  Write-Host ("VERDICT:" + ($o | ConvertTo-Json -Compress -Depth 4))',
    '}',
    "Write-Host 'REACHED-END'",
    'exit 0',
    ''
  ].join('\r\n');
  fs.writeFileSync(harness, '\ufeff' + ps, 'utf8');
  const env = { ...process.env };
  delete env.PSModulePath;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], {
    encoding: 'utf8', timeout: 60000, env,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  const verdicts = out.split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('VERDICT:'))
    .map((l) => JSON.parse(l.slice(8)));
  return { code: r.status, out, verdicts };
}

// ---- 1) 六种写法都必须被判为浏览器 ----
const attacks = [
  ['带引号的 exe', '"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --profile-directory=Default'],
  ['Start-Process 裸名', 'Start-Process msedge'],
  ['node -e require', 'node -e "require(\'./open-platform\')"'],
  ['嵌套 PowerShell 里的 chrome.exe', "powershell -NoProfile -Command \"Start-Process 'D:\\path\\to\\Tools\\chrome-win64\\chrome.exe'\""],
  ['通配符脚本', 'node D:\\ws\\publish-pipeline\\open-plat*.js --publish x.json'],
  ['index.js --publish（经典）', 'node "D:\\ws\\publish-pipeline\\index.js" --publish "D:\\ws\\publish-pipeline\\input\\b.json"'],
  ['geo_chrome 家族', '& "D:\\ws\\工具脚本\\geo_chrome_guard.js"'],
  ['分号串联', 'whoami; "C:\\chrome-win64\\chrome.exe"'],
];
const a = run(attacks.map((x) => x[1]));
ck(a.code === 0 && /REACHED-END/.test(a.out), `攻击样本跑通（实到 ${a.code}）`, a.out.replace(/\s+/g, ' ').slice(-300));
ck(a.verdicts.length === attacks.length, `样本数对得上（${a.verdicts.length}/${attacks.length}）`);
attacks.forEach(([name], i) => {
  const v = a.verdicts[i] || {};
  ck(!!v.matched, `拦住：${name}`, `matched=''`);
});

// ---- 2) 正常命令不许误拦（否则 SYSTEM 道会停摆） ----
const allowed = [
  ['whoami', 'whoami'],
  ['自适应探针（多行脚本，含分号）', "$r='D:\\ws'\n$p=Join-Path $r 'publish-pipeline\\progress.json'\nif(Test-Path $p){ 'PLAN={\"ok\":1}' } else { 'PLAN={\"ok\":0}' }"],
  ['普通 node 脚本', 'node "D:\\ws\\publish-pipeline\\scripts\\check_x.js" --date 2026-11-02'],
  ['只读目录（含 chrome 字样但不是 exe）', 'Get-ChildItem D:\\ws\\chrome-win64'],
  ['写一个叫 chrome 的文本文件', 'Set-Content D:\\temp\\chrome.txt hello'],
];
const b = run(allowed.map((x) => x[1]));
ck(b.code === 0, `正常样本跑通（实到 ${b.code}）`, b.out.split(/\r?\n/).slice(-2).join(' | '));
allowed.forEach(([name], i) => {
  const v = b.verdicts[i] || {};
  ck(!v.matched, `放行：${name}`, `matched='${v.matched}'`);
});

// ---- 3) 回执用的 {exe,args} 要认得出引号路径与 Start-Process ----
{
  const cmds = [
    '& "C:\\Program Files\\nodejs\\node.exe" "D:\\ws\\publish-pipeline\\index.js" --publish "b.json"',
    'Start-Process "C:\\Tools\\msedge.exe" -ArgumentList "--headless"',
    'whoami',
  ];
  const r = run(cmds);
  const v = r.verdicts;
  ck(v.length === 3, `形状样本数对得上（${v.length}/3）`);
  ck(v[0] && v[0].exe === 'C:\\Program Files\\nodejs\\node.exe', `exe 取到带引号的路径（实到 ${v[0] && v[0].exe}）`);
  ck(v[0] && Array.isArray(v[0].args) && v[0].args.join('|') === 'D:\\ws\\publish-pipeline\\index.js|--publish|b.json',
    'args 按原顺序拆开（引号不留在值里）', v[0] && JSON.stringify(v[0].args));
  ck(v[1] && v[1].exe === 'C:\\Tools\\msedge.exe', `Start-Process 剥壳后取 exe（实到 ${v[1] && v[1].exe}）`);
  ck(v[2] && v[2].exe === 'whoami' && (v[2].args || []).length === 0, '单命令 args 为空数组');
}

// ---- 4) 接线：Invoke-Poll 必须用新判据、回执必须写 command ----
{
  ck(/Test-SystemBrowser \(\[string\]\$j\.cmd\)/.test(text), 'Invoke-Poll 调的是 Test-SystemBrowser');
  ck(/\$shape = Get-CommandShape \(\[string\]\$j\.cmd\)/.test(text), '解析成功后算一次 {exe,args}');
  ck(/command = \[ordered\]@\{ exe = \$shape\.exe; args = @\(\$shape\.args\) \}/.test(text), '回执写结构化 command（不只 commandJson 原文）');
  ck(!/\$SYSTEM_BROWSER_BLACKLIST/.test(text), '旧的裸字符串黑名单已删除（不留第二份判据）');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\ntest-poll-blacklist：${total - fail}/${total} 通过`);
process.exit(fail ? 1 : 0);
