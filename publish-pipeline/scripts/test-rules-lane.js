#!/usr/bin/env node
// test-rules-lane.js —— 规则快车道（pull_rules.ps1）的两阶段/受保护路径/回滚回归（1102 D1/D2）。
//
// 事故一（D1）：旧实现边下载边替换，第三件哈希不符时前两件**已经落盘**，日志却打印
//   "abort: nothing else was touched"。半写入的规则与包内旧版混用，次日 04:10 apply 又
//   按旧版覆盖回去，问题被埋一天。
// 事故二（D2）：apply 有 PROTECTED_PREFIXES、extract 有 PROTECT_DIRS，只有 rules 这条
//   车道裸奔——manifest 写一条 `profiles/...` 就真能盖掉运行状态，覆盖后 overlay 还把它
//   当「已下发」保护。
//
// 做法：从脚本里**原样抠出** `=== RULES-APPLY-BEGIN/END ===` 之间的块，在子 PowerShell
// 里用桩 Get-RemoteBytes 跑五类场景（真控制流，不是 grep）。最后断言 PS 侧受保护清单与
// apply_update_package.py 的 PROTECTED_PREFIXES/PROTECTED_FILES 是同一份。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-rules-lane.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');

const SRC = path.join(__dirname, 'pull_rules.ps1');
const PY = path.join(__dirname, 'apply_update_package.py');
const text = fs.readFileSync(SRC, 'utf8');
const BEGIN = '# === RULES-APPLY-BEGIN ===';
const END = '# === RULES-APPLY-END ===';
const bi = text.indexOf(BEGIN);
const ei = text.indexOf(END);
if (bi < 0 || ei < 0 || ei < bi) {
  console.log('  FAIL 找不到 RULES-APPLY 标记块（脚本结构变了，先更新夹具）');
  process.exit(1);
}
const block = text.slice(bi + BEGIN.length, ei);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-lane-'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
let fail = 0;
let total = 0;
const ck = (ok, name, extra) => {
  total++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !extra ? '' : ' —— ' + extra));
  if (!ok) fail++;
};

/**
 * spec: { ws, payload, sha, files, dryRun }
 *   ws / payload = { rel: 内容 }；files 默认＝payload 的键；sha 可逐件覆盖（造坏哈希）。
 */
function runCase(name, spec) {
  const dir = path.join(TMP, name);
  const ws = path.join(dir, 'ws');
  const payload = path.join(dir, 'payload');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(payload, { recursive: true });
  const put = (root, rel, content) => {
    const p = path.join(root, rel.replace(/\//g, path.sep));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  for (const [rel, content] of Object.entries(spec.ws || {})) put(ws, rel, content);
  for (const [rel, content] of Object.entries(spec.payload || {})) put(payload, rel, content);
  // 1207: local known version / previous successful pull / explicit file mtimes
  if (spec.version) put(ws, 'publish-pipeline/VERSION.json', JSON.stringify({ version: spec.version }));
  if (spec.lastPull) put(ws, '_rules/last_pull.json', JSON.stringify(spec.lastPull));
  if (spec.mtimes) {
    for (const [rel, ts] of Object.entries(spec.mtimes)) {
      const p = path.join(ws, rel.replace(/\//g, path.sep));
      if (fs.existsSync(p)) fs.utimesSync(p, new Date(ts), new Date(ts));
    }
  }
  // 1105: optional shared hotfix ledger (anti-downgrade fixture) and bundle manifest.
  if (spec.state) {
    const sp = path.join(ws, '_geo-hotfix', 'state.json');
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify(spec.state), 'utf8');
  }

  const files = (spec.files || Object.keys(spec.payload || {})).map((rel) => ({
    rel,
    sha256: (spec.sha && spec.sha[rel]) || sha(Buffer.from(spec.payload[rel], 'utf8')),
  }));
  const planPath = path.join(dir, 'plan.json');
  fs.writeFileSync(planPath, JSON.stringify({ files, dryRun: !!spec.dryRun }), 'utf8');
  const manifestPath = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(spec.manifest || {
    channel: 'rules', builtAt: '2026-11-05T10:00:00+08:00', priority: 'P1',
  }), 'utf8');

  const harness = path.join(dir, 'harness.ps1');
  const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";   // 反斜杠在单引号里是字面量
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    `$WsRoot = ${psQuote(ws)}`,
    "$BaseUrl = 'http://stub.invalid'",
    `$DryRun = $${spec.dryRun ? 'true' : 'false'}`,
    `$Force = $${spec.force ? 'true' : 'false'}`,
    `$mf = Get-Content -LiteralPath ${psQuote(manifestPath)} -Raw -Encoding UTF8 | ConvertFrom-Json`,
    '$logDir = Join-Path $WsRoot "_rules"',
    'New-Item -ItemType Directory -Force $logDir | Out-Null',
    `$script:PAYLOAD = ${psQuote(payload)}`,
    'function Say([string]$m) { Write-Host $m }',
    'function Get-DlUrl([string]$rel) { return $rel }',
    'function Get-RemoteBytes([string]$url) {',
    "  $i = $url.IndexOf('/files/')",
    '  $rel = [uri]::UnescapeDataString($url.Substring($i + 7))',
    '  $p = Join-Path $script:PAYLOAD ($rel -replace "/", "\\")',
    '  if (-not (Test-Path -LiteralPath $p)) { throw ("404 " + $rel) }',
    '  return [IO.File]::ReadAllBytes($p)',
    '}',
    'function Sha256OfFile([string]$p) { return (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLower() }',
    `$plan = Get-Content -LiteralPath ${psQuote(planPath)} -Raw -Encoding UTF8 | ConvertFrom-Json`,
    '$files = @($plan.files)',
    block,
    "Write-Host 'AFTER-BLOCK'",
    'exit 0',
    ''
  ].join('\r\n');
  fs.writeFileSync(harness, '\ufeff' + ps, 'utf8');   // BOM：PS 5.1 按 UTF-8 解，不按 GBK

  // PS 5.1 子进程若继承 pwsh 的 PSModulePath，会找不到自己的 Microsoft.PowerShell.Utility
  // （Get-FileHash 变成 CommandNotFoundException，全部用例假红）。删掉让 5.1 走默认路径。
  const env = { ...process.env };
  delete env.PSModulePath;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], {
    encoding: 'utf8', timeout: 120000, env,
  });
  return {
    code: r.status,
    out: String(r.stdout || '') + String(r.stderr || ''),
    ws,
    dir,
    read: (rel) => {
      const p = path.join(ws, rel.replace(/\//g, path.sep));
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
    },
    backups: () => {
      const b = path.join(ws, '_rules-backup');
      if (!fs.existsSync(b)) return [];
      return fs.readdirSync(b).map((ts) => path.join(b, ts));
    },
  };
}

// ---- 1) 坏哈希：整批拒收，一件都不落盘（旧实现前两件已经进去了） ----
{
  const r = runCase('bad-hash', {
    ws: { 'a.md': 'old-a', 'b.md': 'old-b' },
    payload: { 'a.md': 'new-a', 'b.md': 'new-b', 'c.md': 'new-c' },
    sha: { 'c.md': sha(Buffer.from('tampered')) },
  });
  ck(r.code === 1, `坏哈希 ⇒ 退 1（实到 ${r.code}）`, (r.out || '').trim().split(/\r?\n/).slice(-2).join(' | '));
  ck(r.read('a.md') === 'old-a' && r.read('b.md') === 'old-b', '坏哈希 ⇒ 前两件也没被替换（零写入）');
  ck(!/AFTER-BLOCK/.test(r.out), '坏哈希 ⇒ 不再往下走（不写 overlay/last_pull）');
  ck(/hash mismatch/.test(r.out), '日志点名是哪一件哈希不符（能修）');
  ck(/nothing was touched/.test(r.out), '文案照实说：什么都没动');
}

// ---- 2) 受保护路径：整批拒收，连合法的另一件也不装（宁可整批等下一轮） ----
{
  const r = runCase('protected', {
    ws: { 'a.md': 'old-a', 'profiles/p1.json': '{"keep":true}', 'publish-pipeline/auth-state/x.json': '{"keep":2}' },
    payload: { 'a.md': 'new-a', 'profiles/p1.json': '{"hacked":true}', 'publish-pipeline/auth-state/x.json': '{"hacked":2}' },
  });
  ck(r.code === 1, `受保护路径 ⇒ 退 1（实到 ${r.code}）`, (r.out || '').trim().split(/\r?\n/).slice(-2).join(' | '));
  ck(r.read('a.md') === 'old-a', '受保护路径 ⇒ 同批合法文件也不落盘（整次拒收）');
  ck(r.read('profiles/p1.json') === '{"keep":true}', 'profiles/ 没被覆盖');
  ck(r.read('publish-pipeline/auth-state/x.json') === '{"keep":2}', 'publish-pipeline/auth-state/ 也没被覆盖（前缀剥离后仍命中）');
  ck(/protected path/.test(r.out), '日志点名 protected path');
}

// ---- 3) 语法失败：暂存区先验，目标一个字节都不动 ----
{
  const r = runCase('bad-json', {
    ws: { 'ok.md': 'old-ok', 'cfg.json': '{"v":1}' },
    payload: { 'ok.md': 'new-ok', 'cfg.json': '{"v":2, broken' },
  });
  ck(r.code === 1, `语法失败 ⇒ 退 1（实到 ${r.code}）`, (r.out || '').trim().split(/\r?\n/).slice(-2).join(' | '));
  ck(r.read('ok.md') === 'old-ok', '语法失败 ⇒ 另一件也没落盘（旧实现是先落盘后验语法）');
  ck(r.read('cfg.json') === '{"v":1}', '语法失败 ⇒ 坏 json 没进目标');
  ck(/json parse/.test(r.out) && /syntax check failed/.test(r.out), '日志点名 json parse 并说明没动文件');
}

// ---- 4) 成功：落盘 + 旧件备份 + 无变更件不重复写 ----
{
  const r = runCase('success', {
    ws: { 'a.md': 'old-a', 'same.md': 'same' },
    payload: { 'a.md': 'new-a', 'same.md': 'same', 'new/b.md': 'new-b' },
  });
  ck(r.code === 0, `成功路径 ⇒ 退 0（实到 ${r.code}）`, (r.out || '').trim().split(/\r?\n/).slice(-2).join(' | '));
  ck(/AFTER-BLOCK/.test(r.out), '成功 ⇒ 继续走 overlay / last_pull');
  ck(r.read('a.md') === 'new-a' && r.read('new/b.md') === 'new-b', '两件新内容都落盘');
  ck(r.read('same.md') === 'same', '哈希相同的件保持不变');
  const bks = r.backups();
  ck(bks.length === 1, `留了一份备份目录（实到 ${bks.length}）`);
  if (bks.length === 1) {
    ck(fs.readFileSync(path.join(bks[0], 'a.md'), 'utf8') === 'old-a', '备份里是替换前的旧内容');
    ck(!fs.existsSync(path.join(bks[0], 'same.md')), '没替换的件不进备份');
  }
  ck(/apply=2 unchanged=1 bad=0/.test(r.out), 'plan 行数字对得上（apply=2 unchanged=1 bad=0）');
}

// ---- 5) 落盘中途失败：已替换的按备份逆序回滚，新建的删掉 ----
{
  const r = runCase('apply-fail', {
    ws: { 'a.md': 'old-a', collide: 'i am a FILE, not a directory' },
    payload: { 'a.md': 'new-a', 'b.md': 'new-b', 'collide/x.md': 'never' },
    files: ['a.md', 'b.md', 'collide/x.md'],
  });
  ck(r.code === 1, `中途失败 ⇒ 退 1（实到 ${r.code}）`, (r.out || '').trim().split(/\r?\n/).slice(-2).join(' | '));
  ck(r.read('a.md') === 'old-a', '已替换的旧件被回滚（不是半新半旧）');
  ck(r.read('b.md') === null, '本次新建的件被删掉（树回到运行前）');
  ck(/apply failed/.test(r.out) && /rolled back 2\/2/.test(r.out), '日志报实际回滚件数（2/2）');
}

// ---- 6) DryRun：只出计划，不写盘（计划阶段仍下载校验，坏哈希照样红） ----
{
  const r = runCase('dry-run', {
    ws: { 'a.md': 'old-a' },
    payload: { 'a.md': 'new-a' },
    dryRun: true,
  });
  ck(r.code === 0, `DryRun ⇒ 退 0（实到 ${r.code}）`);
  ck(r.read('a.md') === 'old-a', 'DryRun ⇒ 目标未动');
  ck(/DRY RUN - nothing written/.test(r.out), 'DryRun ⇒ 明说不写');
  ck(!fs.existsSync(path.join(r.ws, '_rules', 'pull.log')), 'DryRun ⇒ 不写 pull.log');
}

// ---- 6b) DryRun 也要能发现坏包：干跑全绿、真跑才红＝最坏的假绿 ----
{
  const r = runCase('dry-run-bad', {
    ws: { 'a.md': 'old-a' },
    payload: { 'a.md': 'new-a' },
    sha: { 'a.md': sha(Buffer.from('tampered')) },
    dryRun: true,
  });
  ck(r.code === 1, `DryRun + 坏哈希 ⇒ 退 1（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(/hash mismatch/.test(r.out), 'DryRun + 坏哈希 ⇒ 点名坏件');
  ck(r.read('a.md') === 'old-a', 'DryRun + 坏哈希 ⇒ 仍然零写入');
}

// ---- 6c) 1105 防降级：旧包不得盖掉新包刚下发的内容（两车道共享六个文件） ----
{
  const v2 = 'v2-from-geo';
  const r = runCase('anti-downgrade', {
    ws: { 'md.md': v2 },
    payload: { 'md.md': 'v1-from-old-rules' },
    manifest: { channel: 'rules', builtAt: '2026-11-05T10:00:00+08:00', priority: 'P1' },
    state: {
      builtAt: '2026-11-05T15:00:00+08:00',
      files: { 'md.md': { sha256: sha(Buffer.from(v2)), builtAt: '2026-11-05T15:00:00+08:00', bundle: 'geo-1008', priority: 'P1' } },
    },
  });
  ck(r.code === 0, `旧包 ⇒ 退 0（跳过不是故障；实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(r.read('md.md') === v2, '旧包没盖掉新下发的内容');
  ck(/skip-older=1/.test(r.out) && /newer bundle/.test(r.out), '日志点名跳过原因与来源包');
  ck(/AFTER-BLOCK/.test(r.out), '跳过后仍继续写 overlay/last_pull');
}

// ---- 6d) 手工改过的文件不受账本保护：账本 sha 与本地不符 ⇒ 正常安装 ----
{
  const r = runCase('local-edit', {
    ws: { 'md.md': 'hand-edited' },
    payload: { 'md.md': 'v1-from-rules' },
    manifest: { channel: 'rules', builtAt: '2026-11-05T10:00:00+08:00', priority: 'P1' },
    state: {
      builtAt: '2026-11-05T15:00:00+08:00',
      files: { 'md.md': { sha256: sha(Buffer.from('v2-from-geo')), builtAt: '2026-11-05T15:00:00+08:00', bundle: 'geo-1008' } },
    },
  });
  ck(r.code === 0 && r.read('md.md') === 'v1-from-rules', '本地被手改 ⇒ 账本失效，按包内容安装');
}

// ---- 6e) -Force：明确要求降级时才允许旧包覆盖 ----
{
  const v2 = 'v2-from-geo';
  const r = runCase('force', {
    ws: { 'md.md': v2 },
    payload: { 'md.md': 'v1-from-old-rules' },
    force: true,
    manifest: { channel: 'rules', builtAt: '2026-11-05T10:00:00+08:00', priority: 'P1' },
    state: {
      builtAt: '2026-11-05T15:00:00+08:00',
      files: { 'md.md': { sha256: sha(Buffer.from(v2)), builtAt: '2026-11-05T15:00:00+08:00', bundle: 'geo-1008' } },
    },
  });
  ck(r.code === 0 && r.read('md.md') === 'v1-from-old-rules', '-Force ⇒ 允许显式降级');
}

// ---- 6f) 新包正常覆盖旧内容（防降级不能把正常升级也拦了） ----
{
  const v1 = 'v1-old';
  const r = runCase('newer-wins', {
    ws: { 'md.md': v1 },
    payload: { 'md.md': 'v2-new' },
    manifest: { channel: 'rules', builtAt: '2026-11-05T15:00:00+08:00', priority: 'P1' },
    state: {
      builtAt: '2026-11-05T10:00:00+08:00',
      files: { 'md.md': { sha256: sha(Buffer.from(v1)), builtAt: '2026-11-05T10:00:00+08:00', bundle: 'geo-1008' } },
    },
  });
  ck(r.code === 0 && r.read('md.md') === 'v2-new', '新包正常覆盖');
  ck(!/skip-older/.test(r.out), '新包不打印 skip-older');
}

// ---- 6g) 1207 清单级防降级：清单版本低于本机已装版本 ⇒ 整次拒收 ----
{
  const local = 'v38-taskbook';
  const r = runCase('bundle-older', {
    ws: { 'md.md': local },
    payload: { 'md.md': 'v4-old-taskbook' },
    version: '2026.12.07-r38',
    manifest: { channel: 'rules', version: '2026.11.17-r4', builtAt: '2026-11-17T10:00:00+08:00' },
  });
  ck(r.code === 1, `旧清单 ⇒ 退 1（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(r.read('md.md') === local, '旧清单被拒 ⇒ 本机较新的文件没被覆盖');
  ck(/REFUSED/.test(r.out) && /version 2026\.11\.17-r4 < local 2026\.12\.07-r38/.test(r.out),
    '日志说明清单版本低于本机已装版本');
  ck(/would replace\/create/.test(r.out) && /md\.md/.test(r.out), '日志逐件列出会被降级的文件');
  ck(!/AFTER-BLOCK/.test(r.out), '拒收后不写 overlay / last_pull');
}

// ---- 6g2) 干跑也要判红：先看计划再决定，不能只看文件没动 ----
{
  const r = runCase('bundle-older-dry', {
    ws: { 'md.md': 'v38-taskbook' },
    payload: { 'md.md': 'v4-old-taskbook' },
    version: '2026.12.07-r38',
    dryRun: true,
    manifest: { channel: 'rules', version: '2026.11.17-r4', builtAt: '2026-11-17T10:00:00+08:00' },
  });
  ck(r.code === 1, `干跑 + 旧清单 ⇒ 退 1（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(r.read('md.md') === 'v38-taskbook', '干跑 + 旧清单 ⇒ 零写入');
  ck(/DRY RUN - would refuse/.test(r.out), '干跑明确说“会拒收”');
}

// ---- 6h) -Force：明确要求时才允许旧清单覆盖 ----
{
  const r = runCase('bundle-force', {
    ws: { 'md.md': 'v38-taskbook' },
    payload: { 'md.md': 'v4-old-taskbook' },
    version: '2026.12.07-r38',
    force: true,
    manifest: { channel: 'rules', version: '2026.11.17-r4', builtAt: '2026-11-17T10:00:00+08:00' },
  });
  ck(r.code === 0 && r.read('md.md') === 'v4-old-taskbook', '-Force ⇒ 允许显式降级');
  ck(/-Force: applying an older manifest on purpose/.test(r.out), '-Force 明确记录这是一次有意降级');
}

// ---- 6h2) builtAt 更旧同样拒收（版本相同也要看时间线） ----
{
  const r = runCase('bundle-older-builtat', {
    ws: { 'md.md': 'v38-local' },
    payload: { 'md.md': 'v4-old' },
    version: '2026.12.07-r38',
    lastPull: { version: '2026.12.07-r38', builtAt: '2026-12-07T12:00:00+08:00' },
    manifest: { channel: 'rules', version: '2026.12.07-r38', builtAt: '2026-12-07T10:00:00+08:00' },
  });
  ck(r.code === 1, `builtAt 更旧 ⇒ 退 1（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(/builtAt .* < local 2026-12-07T12:00:00/.test(r.out), '日志说明 builtAt 早于本机上次成功拉取');
  ck(r.read('md.md') === 'v38-local', 'builtAt 更旧 ⇒ 零覆盖');
}

// ---- 6i) 逐文件防降级：本机副本比清单新（例如刚被更新包装过）⇒ 跳过该件 ----
{
  const local = 'v38-taskbook-new';
  const r = runCase('file-newer', {
    ws: { 'md.md': local },
    payload: { 'md.md': 'v4-old-taskbook' },
    version: '2026.12.07-r38',
    mtimes: { 'md.md': '2026-12-07T10:00:00Z' },
    manifest: { channel: 'rules', version: '2026.12.07-r38', builtAt: '2026-12-01T10:00:00+08:00' },
  });
  ck(r.code === 0, `本机文件较新 ⇒ 退 0（跳过不是故障；实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(r.read('md.md') === local, '本机文件较新 ⇒ 没被旧清单覆盖');
  ck(/skip-newer=1/.test(r.out) && /newer content/.test(r.out), '日志点名 skip-newer 及原因');
}

// ---- 6j) 正常升级不能被防降级误伤：清单版本更高 ⇒ 正常覆盖 ----
{
  const r = runCase('normal-upgrade', {
    ws: { 'md.md': 'v37-old' },
    payload: { 'md.md': 'v38-new' },
    version: '2026.12.06-r37',
    manifest: { channel: 'rules', version: '2026.12.07-r38', builtAt: '2026-12-07T10:00:00+08:00' },
  });
  ck(r.code === 0 && r.read('md.md') === 'v38-new', '正常升级 ⇒ 退 0 且内容更新');
  ck(!/REFUSED|skip-newer|skip-older/.test(r.out), '正常升级 ⇒ 不误报降级/跳过');
}


// ---- 6k) 1207 自更新：脚本自己也在名单里。真跑一次完整脚本（本地 HTTP 桩），
//          证明覆盖自身后尾部仍跑完、退出码 0；旧实现是 8 件已写盘却退 1。 ----
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function waitFile(file, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    sleepSync(50);
  }
  return null;
}
function snapTree(root) {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, n.name);
      const rel = path.relative(root, p).replace(/\\/g, '/');
      if (n.isDirectory()) walk(p);
      else out[rel] = sha(fs.readFileSync(p));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}
function runSelfUpdateCase(opts = {}) {
  // 每次用独立目录：port.txt 若复用，waitFile 会立刻读到上一轮的旧端口，连到已退出的桩。
  const dir = path.join(TMP, 'self-update' + (opts.dryRun ? '-dry' : ''));
  const ws = path.join(dir, 'ws');
  const srv = path.join(dir, 'srv');
  const relSelf = 'publish-pipeline/scripts/pull_rules.ps1';
  const put = (root, rel, content) => {
    const p = path.join(root, rel.replace(/\//g, path.sep));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  put(ws, relSelf, fs.readFileSync(SRC, 'utf8'));
  put(ws, 'publish-pipeline/VERSION.json', JSON.stringify({ version: '2026.12.07-r38' }));
  put(ws, 'a.md', 'old-a');
  const selfNew = "# fake self from manifest\r\nWrite-Host 'v2'\r\n";
  const aNew = 'new-a';
  const manifest = {
    channel: 'rules',
    version: '2026.12.07-r39',
    builtAt: new Date().toISOString(),
    files: [
      { rel: relSelf, sha256: sha(Buffer.from(selfNew, 'utf8')) },
      { rel: 'a.md', sha256: sha(Buffer.from(aNew, 'utf8')) },
    ],
  };
  put(srv, 'dl/rules/manifest.json', JSON.stringify(manifest));
  put(srv, 'dl/rules/files/' + relSelf, selfNew);
  put(srv, 'dl/rules/files/a.md', aNew);
  const token = path.join(dir, 'channel-token.txt');
  fs.writeFileSync(token, 't');
  const portFile = path.join(dir, 'port.txt');
  const serverJs = path.join(dir, 'server.js');
  fs.writeFileSync(serverJs, [
    "const http=require('http'),fs=require('fs'),path=require('path');",
    'const root=process.argv[2],portFile=process.argv[3];',
    'const s=http.createServer((req,res)=>{',
    "  const u=decodeURIComponent(String(req.url||'/').split('?')[0]);",
    '  const p=path.normalize(path.join(root,u));',
    '  if(!p.startsWith(root)){res.statusCode=403;res.end();return;}',
    '  fs.readFile(p,(e,b)=>{if(e){res.statusCode=404;res.end();}else{res.end(b);}});',
    '});',
    "s.listen(0,'127.0.0.1',()=>fs.writeFileSync(portFile,String(s.address().port)));",
    ''
  ].join('\n'));
  const child = spawn(process.execPath, [serverJs, srv, portFile], { stdio: 'ignore' });
  try {
    const port = waitFile(portFile, 15000);
    if (!port) return { code: null, out: 'stub server did not start', read: () => null };
    const env = { ...process.env };
    env.PULL_RULES_TEST_ALLOW_COMPANY = '1';   // fixture only; company guard stays on by default
    const sysroot = env.SystemRoot || 'C:\\Windows';
    env.PSModulePath = [
      path.win32.join(env.USERPROFILE || '', 'Documents', 'WindowsPowerShell', 'Modules'),
      path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'WindowsPowerShell', 'Modules'),
      path.win32.join(sysroot, 'system32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    ].join(';');
    const script = path.join(ws, relSelf.replace(/\//g, path.sep));
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-BaseUrl', 'http://127.0.0.1:' + port.trim(), '-TokenFile', token,
      '-MachineTokenFile', path.join(dir, 'no-machine-token.txt'), '-WsRoot', ws];
    if (opts.dryRun) args.push('-DryRun');
    const before = snapTree(ws);
    const r = spawnSync('powershell.exe', args, { encoding: 'utf8', timeout: 120000, env });
    return {
      code: r.status,
      out: String(r.stdout || '') + String(r.stderr || ''),
      snapBefore: before,
      snapAfter: snapTree(ws),
      read: (rel) => {
        const p = path.join(ws, rel.replace(/\//g, path.sep));
        return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
      },
    };
  } finally {
    try { child.kill(); } catch { }
    spawnSync('taskkill', ['/pid', String(child.pid), '/f', '/t'], { stdio: 'ignore' });
  }
}
{
  const r = runSelfUpdateCase();
  const tail = (r.out || '').trim().split(/\r?\n/).slice(-3).join(' | ');
  ck(r.code === 0, `自更新 ⇒ 退 0（实到 ${r.code}）`, tail);
  ck(/\[OK\] rules up to date/.test(r.out), '自更新后尾部仍跑完（没有因覆盖自身而中断）');
  ck(r.read('a.md') === 'new-a', '自更新同批文件也落盘');
  ck(r.read('publish-pipeline/scripts/pull_rules.ps1') === "# fake self from manifest\r\nWrite-Host 'v2'\r\n",
    '脚本自身被新清单替换（进程跑的是副本，退出码不受影响）');
}

// ---- 6k2) 1208 干跑参数 bug：-File 传参时 [switch] 曾被摊成字符串 "True"，
//          子进程报 Cannot convert value "System.String" to SwitchParameter 退 1，
//          只能用 PULL_RULES_EXEC_COPY=1 手绕。现在开关只送名字；干跑必须退 0 且零写盘。 ----
{
  const r = runSelfUpdateCase({ dryRun: true });
  const tail = (r.out || '').trim().split(/\r?\n/).slice(-3).join(' | ');
  ck(r.code === 0, `自更新 + -DryRun ⇒ 退 0（实到 ${r.code}）`, tail);
  ck(!/Cannot convert value .*SwitchParameter/.test(r.out),
    '-DryRun 透传到重执行子进程（不再变成字符串参数）', tail);
  ck(/DRY RUN - nothing written/.test(r.out), '干跑明确说：什么都没写');
  const before = JSON.stringify(r.snapBefore);
  const after = JSON.stringify(r.snapAfter);
  ck(before === after, '干跑 ⇒ 整棵工作空间一字节不变（含 _rules/pull.log）',
    after === before ? '' : 'changed: ' + Object.keys(r.snapAfter).filter((k) => r.snapBefore[k] !== r.snapAfter[k]).join(','));
}

// ---- 7) 受保护清单必须与 apply_update_package.py 同一份（两处各写一份必然漂） ----
{
  const py = fs.readFileSync(PY, 'utf8');
  const grab = (re, what, src) => {
    const m = (src || py).match(re);
    if (!m) throw new Error((src ? 'pull_rules.ps1' : 'apply_update_package.py') + ' 里找不到 ' + what);
    return m[1];
  };
  const pyBackup = grab(/^BACKUP_DIR_NAME\s*=\s*'([^']+)'/m, 'BACKUP_DIR_NAME');
  const pyPrefixes = grab(/^PROTECTED_PREFIXES\s*=\s*\(([\s\S]*?)\)/m, 'PROTECTED_PREFIXES');
  const pyFiles = grab(/^PROTECTED_FILES\s*=\s*\(([\s\S]*?)\)/m, 'PROTECTED_FILES');
  const literals = (s) => (s.match(/'([^']*)'/g) || []).map((x) => x.slice(1, -1));
  // Python tuple 里的每一项：'字面量' / BACKUP_DIR_NAME / BACKUP_DIR_NAME + '/'
  const pyTerms = (s) => s.split(',').map((t) => t.trim()).filter(Boolean).map((t) => {
    const m = t.match(/^'([^']*)'$/);
    if (m) return m[1];
    const m2 = t.match(/^BACKUP_DIR_NAME\s*\+\s*'([^']*)'$/);
    if (m2) return pyBackup + m2[1];
    if (/^BACKUP_DIR_NAME$/.test(t)) return pyBackup;
    throw new Error('看不懂的 Python 常量项：' + t);
  });
  const pyPrefixSet = new Set(pyTerms(pyPrefixes));
  const pyFileSet = new Set(pyTerms(pyFiles));

  const psSrc = text.slice(bi, ei);
  const psPrefixes = literals(grab(/\$PROTECTED_PREFIXES\s*=\s*@\(([\s\S]*?)\)/m, 'PROTECTED_PREFIXES', psSrc));
  const psFiles = literals(grab(/\$PROTECTED_FILES\s*=\s*@\(([\s\S]*?)\)/m, 'PROTECTED_FILES', psSrc));
  const same = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

  ck(same(new Set(psPrefixes), pyPrefixSet),
    'PS 与 Python 的受保护前缀同一份', `PS=${psPrefixes.join(',')} PY=${[...pyPrefixSet].join(',')}`);
  ck(same(new Set(psFiles), pyFileSet),
    'PS 与 Python 的受保护文件同一份', `PS=${psFiles.join(',')} PY=${[...pyFileSet].join(',')}`);
}

// ============================================================================
// geo-1008 车道：同一判据的活体回归（从 pull_geo_hotfix.ps1 原样抠 GEO-APPLY 块）
// ============================================================================
const GEO_SRC = path.join(__dirname, 'pull_geo_hotfix.ps1');
const geoText = fs.readFileSync(GEO_SRC, 'utf8');
const GB = '# === GEO-APPLY-BEGIN ===';
const GE = '# === GEO-APPLY-END ===';
const gbi = geoText.indexOf(GB);
const gei = geoText.indexOf(GE);
if (gbi < 0 || gei < 0 || gei < gbi) {
  ck(false, '找不到 GEO-APPLY 标记块（脚本结构变了，先更新夹具）');
} else {
  const geoBlock = geoText.slice(gbi + GB.length, gei);

  function runGeoCase(name, spec) {
    const dir = path.join(TMP, 'geo-' + name);
    const ws = path.join(dir, 'ws');
    const payload = path.join(dir, 'payload');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(payload, { recursive: true });
    const put = (root, rel, content) => {
      const p = path.join(root, rel.replace(/\//g, path.sep));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    };
    for (const [rel, content] of Object.entries(spec.ws || {})) put(ws, rel, content);
    for (const [rel, content] of Object.entries(spec.payload || {})) put(payload, rel, content);
    if (spec.state) {
      const sp = path.join(ws, '_geo-hotfix', 'state.json');
      fs.mkdirSync(path.dirname(sp), { recursive: true });
      fs.writeFileSync(sp, JSON.stringify(spec.state), 'utf8');
    }
    const files = Object.keys(spec.payload || {}).map((rel) => {
      const e = { rel, sha256: sha(Buffer.from(spec.payload[rel], 'utf8')) };
      // 1112: per-machine entries (manifest forMachines)
      if (spec.forMachines && spec.forMachines[rel]) e.forMachines = spec.forMachines[rel];
      return e;
    });
    const planPath = path.join(dir, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify({ files }), 'utf8');
    const manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(spec.manifest), 'utf8');

    const harness = path.join(dir, 'harness.ps1');
    const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      '$ProgressPreference = "SilentlyContinue"',
      `$WsRoot = ${psQuote(ws)}`,
      "$BaseUrl = 'http://stub.invalid'",
      `$DryRun = $${spec.dryRun ? 'true' : 'false'}`,
      `$Force = $${spec.force ? 'true' : 'false'}`,
      `$Machine = ${psQuote(spec.localMachine || '')}`,
      `$script:PAYLOAD = ${psQuote(payload)}`,
      'function Get-DlUrl([string]$rel) { return $rel }',
      'function Get-RemoteBytes([string]$url) {',
      "  $i = $url.IndexOf('/files/')",
      '  $rel = [uri]::UnescapeDataString($url.Substring($i + 7))',
      '  $p = Join-Path $script:PAYLOAD ($rel -replace "/", "\\")',
      '  if (-not (Test-Path -LiteralPath $p)) { throw ("404 " + $rel) }',
      '  return [IO.File]::ReadAllBytes($p)',
      '}',
      `$plan = Get-Content -LiteralPath ${psQuote(planPath)} -Raw -Encoding UTF8 | ConvertFrom-Json`,
      '$files = @($plan.files)',
      `$mf = Get-Content -LiteralPath ${psQuote(manifestPath)} -Raw -Encoding UTF8 | ConvertFrom-Json`,
      geoBlock,
      "Write-Host 'AFTER-BLOCK'",
      'exit 0',
      '',
    ].join('\r\n');
    fs.writeFileSync(harness, '\ufeff' + ps, 'utf8');
    const env = { ...process.env };
    delete env.PSModulePath;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], {
      encoding: 'utf8', timeout: 120000, env,
    });
    return {
      code: r.status,
      out: String(r.stdout || '') + String(r.stderr || ''),
      wsPath: ws,
      read: (rel) => {
        const p = path.join(ws, rel.replace(/\//g, path.sep));
        return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
      },
    };
  }

  {
    const v2 = 'v2-from-rules';
    const r = runGeoCase('anti-downgrade', {
      ws: { 'md.md': v2 },
      payload: { 'md.md': 'v1-from-old-geo' },
      manifest: { channel: 'geo-1008', builtAt: '2026-11-05T10:00:00+08:00', priority: 'P1' },
      state: {
        builtAt: '2026-11-05T15:00:00+08:00',
        files: { 'md.md': { sha256: sha(Buffer.from(v2)), builtAt: '2026-11-05T15:00:00+08:00', bundle: 'rules' } },
      },
    });
    ck(r.code === 0 && r.read('md.md') === v2, 'geo：旧包没盖掉 rules 刚下发的内容');
    ck(/skip-older=1/.test(r.out), 'geo：日志报 skip-older=1');
  }
  {
    const v2 = 'v2-from-rules';
    const r = runGeoCase('force', {
      ws: { 'md.md': v2 },
      payload: { 'md.md': 'v1-from-old-geo' },
      force: true,
      manifest: { channel: 'geo-1008', builtAt: '2026-11-05T10:00:00+08:00', priority: 'P1' },
      state: {
        builtAt: '2026-11-05T15:00:00+08:00',
        files: { 'md.md': { sha256: sha(Buffer.from(v2)), builtAt: '2026-11-05T15:00:00+08:00', bundle: 'rules' } },
      },
    });
    ck(r.code === 0 && r.read('md.md') === 'v1-from-old-geo', 'geo：-Force 允许显式降级');
  }
  {
    const r = runGeoCase('newer-wins', {
      ws: { 'md.md': 'v1-old' },
      payload: { 'md.md': 'v2-new' },
      manifest: { channel: 'geo-1008', builtAt: '2026-11-05T15:00:00+08:00', priority: 'P1' },
      state: {
        builtAt: '2026-11-05T10:00:00+08:00',
        files: { 'md.md': { sha256: sha(Buffer.from('v1-old')), builtAt: '2026-11-05T10:00:00+08:00', bundle: 'rules' } },
      },
    });
    ck(r.code === 0 && r.read('md.md') === 'v2-new', 'geo：新包正常覆盖');
  }
  {
    // 1112: one bundle serves every customer box. Entries tagged for another machine must be
    // skipped BEFORE the exists/same check, stay off disk, and never enter the rollback plan.
    const r = runGeoCase('foreign-skip', {
      ws: { 'refs/shared.md': 'shared-v1' },
      payload: { 'refs/shared.md': 'shared-v2', 'refs/example_a.md': 'example_a-profile', 'refs/example_d.md': 'example_d-profile' },
      forMachines: { 'refs/example_a.md': ['yunyi'], 'refs/example_d.md': ['longding'] },
      localMachine: 'longding',
      manifest: { channel: 'geo-1008', builtAt: '2026-11-12T10:00:00+08:00', priority: 'P1' },
    });
    ck(r.code === 0 && r.read('refs/example_d.md') === 'example_d-profile', 'geo：本机条目照常下发');
    ck(r.read('refs/example_a.md') === null, 'geo：别家 profile 不落盘（不再「先发再删」）');
    ck(/foreign-skip=1/.test(r.out), 'geo：日志报 foreign-skip=1');
    const bdir = path.join(r.wsPath, '_geo-hotfix-backup');
    const subs = fs.existsSync(bdir) ? fs.readdirSync(bdir) : [];
    let plan = null;
    try { plan = JSON.parse(fs.readFileSync(path.join(bdir, subs[0] || '_', 'rollback-plan.json'), 'utf8')); } catch (e) { /* null */ }
    const rels = ((plan && plan.entries) || []).map((e) => e.rel);
    ck(rels.includes('refs/example_d.md') && !rels.includes('refs/example_a.md'),
      'geo：别家条目不进回滚计划（否则回滚会去删从没写过的东西）', rels.join(','));
  }
  {
    // Fail-open: no machine id (missing file / dry fixture) must not stop a delivery.
    const r = runGeoCase('foreign-failopen', {
      payload: { 'refs/example_a.md': 'example_a-profile' },
      forMachines: { 'refs/example_a.md': ['yunyi'] },
      localMachine: '',
      manifest: { channel: 'geo-1008', builtAt: '2026-11-12T10:00:00+08:00', priority: 'P1' },
    });
    ck(r.code === 0 && r.read('refs/example_a.md') === 'example_a-profile', 'geo：机器 id 读不到 → 全量下发（fail-open）');
    ck(!/foreign-skip=/.test(r.out), 'geo：fail-open 时不打印 foreign-skip');
  }
  {
    // 1106 VERIFY-THEN-UNDO: the copy loop must record what it wrote, or a verification
    // failure has nothing to roll back from (and the 16:03 incident shape returns).
    const r = runGeoCase('rollback-plan', {
      ws: { 'old.md': 'v1-old', 'keep.md': 'untouched' },
      payload: { 'old.md': 'v2-new', 'fresh.md': 'brand-new' },
      manifest: { channel: 'geo-1008', builtAt: '2026-11-06T10:00:00+08:00', priority: 'P1' },
    });
    ck(r.code === 0 && r.read('old.md') === 'v2-new' && r.read('fresh.md') === 'brand-new',
      'geo：回滚计划用例正常落盘');
    const bdir = path.join(r.wsPath, '_geo-hotfix-backup');
    const subs = fs.existsSync(bdir) ? fs.readdirSync(bdir) : [];
    ck(subs.length === 1, 'geo：一次拉取只建一个备份目录', subs.join(','));
    let plan = null;
    try { plan = JSON.parse(fs.readFileSync(path.join(bdir, subs[0] || '_', 'rollback-plan.json'), 'utf8')); } catch (e) { /* null */ }
    ck(plan && Array.isArray(plan.entries), 'geo：写盘时记 rollback-plan.json（回滚的依据）');
    const kinds = {};
    for (const e of (plan && plan.entries) || []) kinds[e.rel] = e.kind;
    ck(kinds['old.md'] === 'overwritten' && kinds['fresh.md'] === 'created',
      'geo：计划区分 overwritten / created', JSON.stringify(kinds));
    ck(!Object.prototype.hasOwnProperty.call(kinds, 'keep.md'), 'geo：没写过的文件不进计划');
  }
  // Wiring assertions: the rollback must exist, must fire on verification failure AND on a
  // bad-hash early exit, and must happen BEFORE the overlay ledger is written (otherwise the
  // ledger claims a bundle was delivered that the machine just gave back).
  ck(/rollback-plan\.json/.test(geoBlock), 'geo：回滚计划写在 GEO-APPLY 块内（抠块夹具也跑得到）');
  const failIdx = geoText.indexOf('if ($fail) {');
  const rollIdx = geoText.indexOf('Invoke-HotfixRollback', failIdx);
  const overlayIdx = geoText.indexOf('Write-Host ("overlay: ');
  ck(failIdx > 0 && rollIdx > failIdx && rollIdx < overlayIdx,
    'geo：验证失败必回滚，且回滚发生在写 overlay 之前');
  const badIdx = geoText.indexOf('if ($bad.Count) {');
  ck(badIdx > 0 && /Invoke-HotfixRollback/.test(geoText.slice(badIdx, badIdx + 400)),
    'geo：坏哈希早退也回滚（半包比没有更糟）');
  // 1106 演习抓到的第二层坑：EAP=Stop 下 native 命令的 stderr 会升级成终止性异常，
  // 直接从验证循环里抛出去，把后面的回滚整段跳过（16:03 那次退 2 而不是退 1 就是这个机理）。
  const verIdx = geoText.indexOf('# Verification:');
  const verRegion = verIdx > 0 ? geoText.slice(verIdx, geoText.indexOf('if ($fail) {')) : '';
  ck(/ErrorActionPreference = 'Continue'/.test(verRegion),
    'geo：验证段跑在 EAP=Continue 下（否则坏件的 stderr 会把回滚整段跳过）');
  ck(/catch \{[\s\S]{0,260}?\$fail\+\+/.test(verRegion),
    'geo：验证段抛异常也计入失败（抛出去＝不回滚）');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\ntest-rules-lane：${total - fail}/${total} 通过`);
process.exit(fail ? 1 : 0);
