#!/usr/bin/env node
// test-specs-pull.js —— 客户机 specs 拉取（1208）：正常升级 / 旧清单拒收 / 本机更新不覆盖。
//
// 背景：两台客户机（示例企业D r9、示例企业A）报了 12 处差异，全部落在 specs 通道（AGENTS.md + 11 册
// 规范），根因是共享位 specs 清单没随发版刷新。修复后 specs 由发版点同号发布，客户机
// pull_rules.ps1 必须：
//   · 正常拉取 AGENTS.md / 规范/** 并落盘（04:20 班前生效）；
//   · 清单版本比本机旧 ⇒ specs 整条拒收、规则照常，退出 1；
//   · 本机文件比清单新 ⇒ 逐件跳过，不覆盖。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-specs-pull.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, spawn } = require('child_process');

const SRC = path.join(__dirname, 'pull_rules.ps1');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'specs-pull-'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
let fail = 0;
let total = 0;
const ck = (ok, name, extra) => {
  total++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !extra ? '' : ' —— ' + extra));
  if (!ok) fail++;
};
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitFile(file, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
    sleep(50);
  }
  return null;
}
function put(root, rel, body) {
  const p = path.join(root, rel.replace(/\//g, path.sep));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

function runCase(name, spec) {
  const dir = path.join(TMP, name);
  const ws = path.join(dir, 'ws');
  const srv = path.join(dir, 'srv');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(srv, { recursive: true });

  put(ws, 'publish-pipeline/VERSION.json', JSON.stringify({ version: spec.version }));
  put(ws, 'publish-pipeline/scripts/pull_rules.ps1', fs.readFileSync(SRC, 'utf8'));
  for (const [rel, body] of Object.entries(spec.ws || {})) put(ws, rel, body);
  if (spec.mtimes) {
    for (const [rel, ts] of Object.entries(spec.mtimes)) {
      const p = path.join(ws, rel.replace(/\//g, path.sep));
      if (fs.existsSync(p)) fs.utimesSync(p, new Date(ts), new Date(ts));
    }
  }

  // rules manifest (must stay valid; it is the other channel)
  const ruleRel = 'rules.md';
  const ruleBody = spec.ruleBody || 'rules-new';
  put(srv, 'dl/rules/manifest.json', JSON.stringify({
    channel: 'rules', version: spec.ruleVersion || spec.specsVersion,
    builtAt: spec.specsBuiltAt, files: [{ rel: ruleRel, sha256: sha(Buffer.from(ruleBody, 'utf8')), bytes: ruleBody.length }],
  }));
  put(srv, 'dl/rules/files/' + ruleRel, ruleBody);

  // specs manifest: header + rel|sha|bytes, files served flat by leaf
  const sf = spec.specs;
  const lines = ['# specs-manifest version=' + spec.specsVersion +
    ' builtAt=' + spec.specsBuiltAt + ' sourceRef=tag:test files=' + Object.keys(sf).length];
  for (const [rel, body] of Object.entries(sf)) {
    lines.push(rel + '|' + sha(Buffer.from(body, 'utf8')) + '|' + Buffer.byteLength(body));
    put(srv, 'dl/specs/' + rel.split('/').pop(), body);
  }
  put(srv, 'dl/specs/manifest.txt', lines.join('\r\n') + '\r\n');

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
    env.PULL_RULES_TEST_ALLOW_COMPANY = '1';
    const sysroot = env.SystemRoot || 'C:\\Windows';
    env.PSModulePath = [
      path.win32.join(env.USERPROFILE || '', 'Documents', 'WindowsPowerShell', 'Modules'),
      path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'WindowsPowerShell', 'Modules'),
      path.win32.join(sysroot, 'system32', 'WindowsPowerShell', 'v1.0', 'Modules'),
    ].join(';');
    const script = path.join(ws, 'publish-pipeline', 'scripts', 'pull_rules.ps1');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-BaseUrl', 'http://127.0.0.1:' + port.trim(), '-TokenFile', token,
      '-MachineTokenFile', path.join(dir, 'no-machine-token.txt'), '-WsRoot', ws],
      { encoding: 'utf8', timeout: 120000, env });
    return {
      code: r.status,
      out: String(r.stdout || '') + String(r.stderr || ''),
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

// ---- 1) 正常升级：AGENTS + 规范册一次拉齐 ----
{
  const r = runCase('upgrade', {
    version: '2026.12.08-r38',
    specsVersion: '2026.12.08-r39',
    specsBuiltAt: '2026-12-08T12:00:00+08:00',
    ws: { 'AGENTS.md': 'old-agents', '规范/a.md': 'old-a' },
    specs: { 'AGENTS.md': 'new-agents', '规范/a.md': 'new-a', '规范/b.md': 'new-b' },
  });
  ck(r.code === 0, `正常升级 ⇒ 退 0（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(r.read('AGENTS.md') === 'new-agents', 'AGENTS.md 已升级');
  ck(r.read('规范/a.md') === 'new-a', '规范/a.md 已升级');
  ck(r.read('规范/b.md') === 'new-b', '规范/b.md 新建落盘');
  ck(/specs manifest: version=2026\.12\.08-r39/.test(r.out), '日志打印 specs 清单版本');
}

// ---- 2) 清单比本机旧：specs 整条拒收，rules 照常，退出 1 ----
{
  const r = runCase('older', {
    version: '2026.12.08-r39',
    specsVersion: '2026.12.08-r37',
    specsBuiltAt: '2026-12-07T12:00:00+08:00',
    ruleVersion: '2026.12.08-r39',
    ruleBody: 'rules-newer',
    ws: { 'AGENTS.md': 'v39-agents', '规范/a.md': 'v39-a' },
    specs: { 'AGENTS.md': 'v37-agents', '规范/a.md': 'v37-a' },
  });
  ck(r.code === 1, `旧 specs 清单 ⇒ 退 1（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(r.read('AGENTS.md') === 'v39-agents', '旧 specs 清单被拒 ⇒ 本机文件没被覆盖');
  ck(/REFUSED: specs manifest is OLDER/.test(r.out), '日志点名 specs 清单比本机旧');
  ck(/rules channel completed/.test(r.out), 'rules 通道不受 specs 拒收影响');
}

// ---- 3) 本机文件比清单新：逐件跳过，不覆盖 ----
{
  const r = runCase('file-newer', {
    version: '2026.12.08-r39',
    specsVersion: '2026.12.08-r39',
    specsBuiltAt: '2026-12-01T12:00:00+08:00',
    ws: { 'AGENTS.md': 'local-newer', '规范/a.md': 'v38-a' },
    mtimes: { 'AGENTS.md': '2026-12-07T10:00:00Z', '规范/a.md': '2026-11-01T10:00:00Z' },
    specs: { 'AGENTS.md': 'old-from-share', '规范/a.md': 'new-a' },
  });
  ck(r.code === 0, `本机文件较新 ⇒ 退 0（跳过不是故障；实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(r.read('AGENTS.md') === 'local-newer', '本机较新的 AGENTS.md 没被覆盖');
  ck(/skip-newer=1/.test(r.out) && /newer content/.test(r.out), '日志点名 skip-newer 及原因');
  ck(r.read('规范/a.md') === 'new-a', '其它 specs 文件照常升级');
}

// ---- 4) 新版本号形态（日期.全局序号）：specs 正常升级 ----
{
  const r = runCase('new-format', {
    version: '2026.12.08.0007',
    specsVersion: '2026.12.08.0008',
    specsBuiltAt: '2026-12-08T13:00:00+08:00',
    ws: { 'AGENTS.md': 'v7-agents', '规范/a.md': 'v7-a' },
    specs: { 'AGENTS.md': 'v8-agents', '规范/a.md': 'v8-a' },
  });
  ck(r.code === 0, `新号形态升级 ⇒ 退 0（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(r.read('AGENTS.md') === 'v8-agents', '新号形态 AGENTS.md 已升级');
  ck(/specs manifest: version=2026\.12\.08\.0008/.test(r.out), '新号形态日志打印 specs 版本');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\ntest-specs-pull：${total - fail}/${total} 通过`);
process.exit(fail ? 1 : 0);
