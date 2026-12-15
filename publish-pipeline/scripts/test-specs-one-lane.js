#!/usr/bin/env node
// test-specs-one-lane.js —— specs 车道：一文件一车道 + 清单版本/内容正确（1102 D3 / 1208）。
//
// 事故：`规范/各平台写法规范.md` 同时被两条车道管理——04:20 rules 快车道下发新版，
// 05:40 specs 又按旧哈希覆盖回旧版。1208 起两份清单都由发版点给版本号，specs 由
// publish_specs.ps1 单一写入；本夹具直接跑那个脚本，断言：
//   · rules 名册里的文件绝不出现在 specs 清单；
//   · 名册外的规范册与 AGENTS.md 正常进 specs；
//   · 名册缺失/为空 ⇒ 拒跑（不许按空名单继续，那等于悄悄恢复双车道）；
//   · 真实工作空间跑通，且清单 version 来自 -Version。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-specs-one-lane.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(__dirname, 'publish_specs.ps1');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'specs-lane-'));
let fail = 0;
let total = 0;
const ck = (ok, name, extra) => {
  total++;
  console.log((ok ? '  ok   ' : '  FAIL ') + name + (ok || !extra ? '' : ' —— ' + extra));
  if (!ok) fail++;
};

function put(root, rel, body) {
  const p = path.join(root, rel.replace(/\//g, path.sep));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
}

function run(srcRoot, share, version) {
  const env = { ...process.env };
  delete env.PSModulePath;   // 继承 pwsh 的 PSModulePath 会让 5.1 找不到自己的模块
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT,
    '-ShareRoot', share, '-SourceRoot', srcRoot];
  if (version) args.push('-Version', version);
  const r = spawnSync('powershell.exe', args, { encoding: 'utf8', timeout: 120000, env });
  const out = String(r.stdout || '') + String(r.stderr || '');
  let entries = null;
  let meta = null;
  const mf = path.join(share, 'specs', 'manifest.txt');
  if (fs.existsSync(mf)) {
    const lines = fs.readFileSync(mf, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    meta = {};
    if (lines[0] && lines[0].startsWith('# specs-manifest')) {
      for (const tok of lines[0].slice('# specs-manifest'.length).trim().split(/\s+/)) {
        const i = tok.indexOf('=');
        if (i > 0) meta[tok.slice(0, i)] = tok.slice(i + 1);
      }
    }
    entries = lines.slice(1).filter((l) => !l.startsWith('#') && l.includes('|'))
      .map((l) => l.split('|')[0].replace(/\\/g, '/'));
  }
  return { code: r.status, out, entries, meta };
}

// ---- 1) 真实工作空间：名册里的规范册被跳过，其它规范册与 AGENTS 进 specs ----
{
  const roster = JSON.parse(fs.readFileSync(path.join(WS, 'publish-pipeline', 'rules-bundle.json'), 'utf8'))
    .files.map((x) => x.replace(/\\/g, '/'));
  const share = path.join(TMP, 'real-share');
  const version = JSON.parse(fs.readFileSync(path.join(WS, 'publish-pipeline', 'VERSION.json'), 'utf8')).version;
  const r = run(WS, share, version);
  ck(r.code === 0, `真实树跑通（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(r.meta && r.meta.version === version, '清单 version = 传入发版号', r.meta && r.meta.version);
  ck(r.entries && r.entries.includes('AGENTS.md'), 'AGENTS.md 在 specs 清单里');
  const inter = (r.entries || []).filter((k) => roster.includes(k));
  ck(inter.length === 0, 'specs 与 rules 名册交集为空', '交集=' + inter.join(','));
  const inRoster = roster.includes('规范/各平台写法规范.md');
  const inSpecs = (r.entries || []).includes('规范/各平台写法规范.md');
  // 不写死「应该在哪条车道」：只钉「恰好一条」。哪天决定反过来，改 JSON 即可，夹具仍成立。
  ck(inRoster !== inSpecs, '`各平台写法规范.md` 恰好只属于一条车道', `rules=${inRoster} specs=${inSpecs}`);
  ck((r.entries || []).filter((k) => k.startsWith('规范/')).length > 1,
    '其它规范册没被误伤（跳过是按名册逐件，不是整目录）');
}

// ---- 2) 假树：名册里没列的文件照旧走 specs，列了的逐件跳过 ----
{
  const root = path.join(TMP, 'fake');
  put(root, '规范/a.md', '# a');
  put(root, '规范/b.md', '# b');
  put(root, 'AGENTS.md', '# agents');
  put(root, 'publish-pipeline/rules-bundle.json',
    JSON.stringify({ channel: 'rules', files: ['规范/a.md', 'publish-pipeline/cron/x.md'] }));
  put(root, 'publish-pipeline/specs-bundle.json',
    JSON.stringify({ channel: 'specs', include: ['AGENTS.md', '规范/*.md'],
      excludeRoster: 'publish-pipeline/rules-bundle.json', minFiles: 2 }));
  const r = run(root, path.join(TMP, 'fake-share'), '2026.12.08-r39');
  ck(r.code === 0, `假树跑通（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-3).join(' | '));
  ck(r.entries && !r.entries.includes('规范/a.md'), '名册里的 规范/a.md 没进 specs');
  ck(r.entries && r.entries.includes('规范/b.md'), '名册外的 规范/b.md 照旧下发');
  ck(r.entries && r.entries.includes('AGENTS.md'), 'AGENTS.md 照旧下发');
  ck(r.meta && r.meta.files === '2', '清单头 files 数与条目数一致', r.meta && r.meta.files);
}

// ---- 3) 名册里写 AGENTS.md ⇒ 它也属 rules 车道，specs 必须让路 ----
{
  const root = path.join(TMP, 'agents-roster');
  put(root, '规范/a.md', '# a');
  put(root, 'AGENTS.md', '# agents');
  put(root, 'publish-pipeline/rules-bundle.json', JSON.stringify({ channel: 'rules', files: ['AGENTS.md'] }));
  put(root, 'publish-pipeline/specs-bundle.json',
    JSON.stringify({ channel: 'specs', include: ['AGENTS.md', '规范/*.md'],
      excludeRoster: 'publish-pipeline/rules-bundle.json', minFiles: 1 }));
  const r = run(root, path.join(TMP, 'agents-share'), '2026.12.08-r39');
  ck(r.code === 0, `名册列 AGENTS 仍能发布（实到 ${r.code}）`, r.out.split(/\r?\n/).slice(-2).join(' | '));
  ck(r.entries && !r.entries.includes('AGENTS.md'), '名册列了 AGENTS.md ⇒ specs 跳过它');
  ck(r.entries && r.entries.includes('规范/a.md'), '其它文件不受影响');
}

// ---- 4) 名册缺失 ⇒ 拒跑（不许按空名单继续，那等于悄悄恢复双车道） ----
{
  const root = path.join(TMP, 'no-roster');
  put(root, '规范/a.md', '# a');
  put(root, 'AGENTS.md', '# agents');
  put(root, 'publish-pipeline/specs-bundle.json',
    JSON.stringify({ channel: 'specs', include: ['AGENTS.md', '规范/*.md'],
      excludeRoster: 'publish-pipeline/rules-bundle.json', minFiles: 1 }));
  const r = run(root, path.join(TMP, 'no-roster-share'), '2026.12.08-r39');
  ck(r.code === 1, `名册缺失 ⇒ 退 1（实到 ${r.code}）`);
  ck(/REFUSED/.test(r.out) && /roster missing/.test(r.out), '名册缺失 ⇒ 打印 REFUSED + roster missing');
  ck(!r.entries, '名册缺失 ⇒ 不写出 manifest');
}

// ---- 5) 名册 0 条 ⇒ 同样拒跑（空名单是故障，不是「今天没规则」） ----
{
  const root = path.join(TMP, 'empty-roster');
  put(root, 'AGENTS.md', '# agents');
  put(root, '规范/a.md', '# a');
  put(root, 'publish-pipeline/rules-bundle.json', JSON.stringify({ channel: 'rules', files: [] }));
  put(root, 'publish-pipeline/specs-bundle.json',
    JSON.stringify({ channel: 'specs', include: ['AGENTS.md', '规范/*.md'],
      excludeRoster: 'publish-pipeline/rules-bundle.json', minFiles: 1 }));
  const r = run(root, path.join(TMP, 'empty-roster-share'), '2026.12.08-r39');
  ck(r.code === 1, `空名册 ⇒ 退 1（实到 ${r.code}）`);
  ck(/REFUSED/.test(r.out) && /0 files/.test(r.out), '空名册 ⇒ 打印 REFUSED + 0 files');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\ntest-specs-one-lane：${total - fail}/${total} 通过`);
process.exit(fail ? 1 : 0);
