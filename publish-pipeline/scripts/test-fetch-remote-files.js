#!/usr/bin/env node
// test-fetch-remote-files.js —— fetch_remote_files.js 的回归（1207）。
//
// 覆盖用户点名的五个场景：
//   ① 正常取回：清单 sha256+字节一致 → 写工作空间同路径；
//   ② SHA256 不符：立即失败、工作空间不落盘；
//   ③ 门禁失败：文件已落盘但绝不提交；
//   ④ 干跑：不写请求、不入队、不落盘；
//   ⑤ --commit：只提交本次清单内文件，且只有一笔提交（用真临时 git 仓验证）。
// 全程只动 os.tmpdir() 下的夹具，不碰真实客户机、8443、工作空间产物。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const core = require('../lib/remote-fetch');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  → ' + detail : '')); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-remote-test-'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function writeStage(returnRoot, machine, runId, items, override) {
  const sp = core.stagePaths(returnRoot, machine, runId);
  fs.mkdirSync(sp.stageDir, { recursive: true });
  const entries = [];
  for (const it of items) {
    const content = Buffer.isBuffer(it.content) ? it.content : Buffer.from(String(it.content), 'utf8');
    if (it.write !== false) {
      const p = path.join(sp.stageDir, it.rel.replace(/\//g, path.sep));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
    entries.push({ rel: it.rel, sha256: it.sha256 || sha(content), bytes: it.bytes == null ? content.length : it.bytes });
  }
  const manifest = Object.assign({
    schema: 1,
    machine,
    runId,
    generatedAt: new Date().toISOString(),
    requested: { files: items.map((x) => x.rel), dirs: [] },
    files: entries,
    missing: [],
    errors: [],
  }, override || {});
  fs.writeFileSync(sp.manifestFile, JSON.stringify(manifest), 'utf8');
  return sp;
}

function baseDeps(writeStageFn, opts) {
  const o = opts || {};
  return {
    writeRequest: o.writeRequest || (() => {}),
    cleanupRequest: o.cleanupRequest || (() => {}),
    queueAndWait: o.queueAndWait || ((q) => { writeStageFn(q.runId); return { ok: true, cmdId: 'cmd-test' }; }),
    runGates: o.runGates || (() => ({ ok: true, results: [] })),
    commitFiles: o.commitFiles || (() => ({ ok: true, sha: 'testsha', message: 'x' })),
  };
}

function gitOf(ws) {
  const local = path.join(ws, 'runtime', 'git', 'cmd', 'git.exe');
  return fs.existsSync(local) ? local : 'git';
}
function gitRun(ws, args) {
  const env = Object.assign({}, process.env);
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[k];
  return spawnSync(gitOf(ws), ['-C', ws].concat(args), { encoding: 'utf8', env });
}

try {
  // ---- 0) 纯函数：路径拒绝 / 清单解析 / 客户机脚本形状 ----
  for (const bad of ['../x', 'a/../b', 'C:\\x', '/x', 'a/.git/config', '']) {
    check('拒绝非法路径 ' + JSON.stringify(bad), core.normalizeRel(bad).ok === false);
  }
  const parsed = core.parseListText('\uFEFF# 注释\r\n\r\na/一.md\r\na\\二.txt\r\na/一.md\r\n');
  check('清单解析：BOM/注释/空行/反斜杠/去重', parsed.errors.length === 0 && parsed.files.length === 2 &&
    parsed.files[0] === 'a/一.md' && parsed.files[1] === 'a/二.txt', JSON.stringify(parsed));
  const script = core.buildRemoteScript({ machine: 'm1', baseUrl: 'http://127.0.0.1:8443', runId: 'fetch-x' });
  check('客户机脚本包含 SHA256/字节/8443 上行/鉴权', /SHA256/.test(script) && /\.Length/.test(script) &&
    /\/ul\/\$Machine\//.test(script) && /x-wb-token/.test(script) && /fetch-requests/.test(script));
  check('客户机脚本校验请求件机器/runId 归属', /request-machine-mismatch/.test(script) && /request-runid-mismatch/.test(script));
  check('客户机脚本保持小命令体（文件清单走 /dl 请求件）', script.length < 8000, 'len=' + script.length);
  check('客户机清单用 ToArray 规避 List[object] 空表 Argument types do not match',
    /files = \$entries\.ToArray\(\)/.test(script) && !/files = @\(\$entries\)/.test(script));

  // ---- ① 正常取回（文件清单） ----
  {
    const ws = path.join(tmp, 'ok-ws');
    const ret = path.join(tmp, 'return-ok');
    const runId = 'fetch-test-ok';
    fs.mkdirSync(ws, { recursive: true });
    const files = ['docs/a.txt', 'docs/b.txt'];
    let gateCalls = 0, commitCalls = 0;
    const deps = baseDeps((rid) => writeStage(ret, 'm1', rid, [
      { rel: 'docs/a.txt', content: 'AAA' },
      { rel: 'docs/b.txt', content: 'BBBB' },
    ]), {
      runGates: () => { gateCalls++; return { ok: true, results: [] }; },
      commitFiles: () => { commitCalls++; return { ok: true, sha: 'x' }; },
    });
    const r = core.runFetch({ machine: 'm1', files, dirs: [], wsRoot: ws, returnRoot: ret, runId, log: () => {} }, deps);
    check('正常取回 exit=0', r.code === core.EXIT.OK, JSON.stringify(r));
    check('正常取回写入同路径且内容一致', fs.readFileSync(path.join(ws, 'docs', 'a.txt'), 'utf8') === 'AAA' &&
      fs.readFileSync(path.join(ws, 'docs', 'b.txt'), 'utf8') === 'BBBB');
    check('正常取回跑门禁但不提交', gateCalls === 1 && commitCalls === 0);
    check('正常取回汇总含校验/门禁/未提交原因', /取回 2 个/.test(r.summary) && /校验 PASS/.test(r.summary) &&
      /门禁 PASS/.test(r.summary) && /未带 --commit/.test(r.summary), r.summary);
  }

  // ---- ①b 目录模式 ----
  {
    const ws = path.join(tmp, 'dir-ws');
    const ret = path.join(tmp, 'return-dir');
    const runId = 'fetch-test-dir';
    fs.mkdirSync(ws, { recursive: true });
    const deps = baseDeps((rid) => writeStage(ret, 'm1', rid, [
      { rel: 'batch/2026-12/x.md', content: 'X' },
      { rel: 'batch/2026-12/sub/y.md', content: 'YY' },
    ]));
    const r = core.runFetch({ machine: 'm1', files: [], dirs: ['batch/2026-12'], wsRoot: ws, returnRoot: ret, runId, log: () => {} }, deps);
    check('目录模式取回 2 个', r.code === core.EXIT.OK && r.fetched === 2, JSON.stringify(r));
    check('目录模式落盘同路径', fs.existsSync(path.join(ws, 'batch', '2026-12', 'sub', 'y.md')));
  }

  // ---- ② SHA256 不符 ----
  {
    const ws = path.join(tmp, 'badhash-ws');
    const ret = path.join(tmp, 'return-badhash');
    const runId = 'fetch-test-badhash';
    fs.mkdirSync(ws, { recursive: true });
    let gateCalls = 0;
    const deps = baseDeps((rid) => writeStage(ret, 'm1', rid, [
      { rel: 'docs/a.txt', content: 'tampered', sha256: '0'.repeat(64) },
    ]), { runGates: () => { gateCalls++; return { ok: true }; } });
    const r = core.runFetch({ machine: 'm1', files: ['docs/a.txt'], wsRoot: ws, returnRoot: ret, runId, log: () => {} }, deps);
    check('SHA256 不符 exit=4', r.code === core.EXIT.VERIFY, JSON.stringify(r));
    check('SHA256 不符不落盘', !fs.existsSync(path.join(ws, 'docs', 'a.txt')));
    check('SHA256 不符不跑门禁', gateCalls === 0);
    check('SHA256 不符汇总点名校验失败', /校验 FAIL/.test(r.summary) && /SHA256/.test(r.summary), r.summary);
  }

  // ---- ②b 字节数不符 ----
  {
    const ws = path.join(tmp, 'badlen-ws');
    const ret = path.join(tmp, 'return-badlen');
    const runId = 'fetch-test-badlen';
    fs.mkdirSync(ws, { recursive: true });
    const deps = baseDeps((rid) => writeStage(ret, 'm1', rid, [
      { rel: 'docs/a.txt', content: 'abc', bytes: 999 },
    ]));
    const r = core.runFetch({ machine: 'm1', files: ['docs/a.txt'], wsRoot: ws, returnRoot: ret, runId, log: () => {} }, deps);
    check('字节数不符 exit=4 且不落盘', r.code === core.EXIT.VERIFY && !fs.existsSync(path.join(ws, 'docs', 'a.txt')), JSON.stringify(r));
  }

  // ---- ②c 清单夹带未请求文件 ----
  {
    const ws = path.join(tmp, 'extra-ws');
    const ret = path.join(tmp, 'return-extra');
    const runId = 'fetch-test-extra';
    fs.mkdirSync(ws, { recursive: true });
    const deps = baseDeps((rid) => writeStage(ret, 'm1', rid, [
      { rel: 'docs/a.txt', content: 'AAA' },
      { rel: 'docs/extra.txt', content: 'EXTRA' },
    ]));
    const r = core.runFetch({ machine: 'm1', files: ['docs/a.txt'], wsRoot: ws, returnRoot: ret, runId, log: () => {} }, deps);
    check('清单夹带未请求文件 exit=4 且都不落盘', r.code === core.EXIT.VERIFY &&
      !fs.existsSync(path.join(ws, 'docs', 'a.txt')) && !fs.existsSync(path.join(ws, 'docs', 'extra.txt')), JSON.stringify(r));
  }

  // ---- ③ 门禁失败 ----
  {
    const ws = path.join(tmp, 'gate-ws');
    const ret = path.join(tmp, 'return-gate');
    const runId = 'fetch-test-gate';
    fs.mkdirSync(ws, { recursive: true });
    let commitCalls = 0;
    const deps = baseDeps((rid) => writeStage(ret, 'm1', rid, [
      { rel: 'docs/a.txt', content: 'AAA' },
    ]), {
      runGates: () => ({ ok: false, failed: 'check_doc_refs', error: 'check_doc_refs exit=1' }),
      commitFiles: () => { commitCalls++; return { ok: true, sha: 'x' }; },
    });
    const r = core.runFetch({ machine: 'm1', files: ['docs/a.txt'], wsRoot: ws, returnRoot: ret, runId, commit: true, log: () => {} }, deps);
    check('门禁失败 exit=5', r.code === core.EXIT.GATE, JSON.stringify(r));
    check('门禁失败文件已落盘（供排查）', fs.existsSync(path.join(ws, 'docs', 'a.txt')));
    check('门禁失败绝不提交', commitCalls === 0);
    check('门禁失败汇总点名门禁', /门禁 FAIL/.test(r.summary) && /check_doc_refs/.test(r.summary), r.summary);
  }

  // ---- ④ 干跑不落盘 ----
  {
    const ws = path.join(tmp, 'dry-ws');
    const ret = path.join(tmp, 'return-dry');
    fs.mkdirSync(ws, { recursive: true });
    let touched = false;
    const deps = {
      writeRequest: () => { touched = true; throw new Error('dry-run 不应写请求'); },
      cleanupRequest: () => { touched = true; },
      queueAndWait: () => { touched = true; throw new Error('dry-run 不应入队'); },
      runGates: () => { touched = true; throw new Error('dry-run 不应跑门禁'); },
      commitFiles: () => { touched = true; throw new Error('dry-run 不应提交'); },
    };
    const r = core.runFetch({ machine: 'm1', files: ['docs/a.txt'], dirs: [], wsRoot: ws, returnRoot: ret, dryRun: true, runId: 'fetch-test-dry', log: () => {} }, deps);
    check('干跑 exit=0 且不触达任何副作用', r.code === core.EXIT.OK && touched === false, JSON.stringify(r));
    check('干跑不落盘', !fs.existsSync(path.join(ws, 'docs', 'a.txt')));
    check('干跑汇总标注干跑', /干跑/.test(r.summary), r.summary);
  }

  // ---- ⑤ --commit 只提交清单内文件，单笔提交 ----
  {
    const ws = path.join(tmp, 'git-ws');
    const ret = path.join(tmp, 'return-git');
    const runId = 'fetch-test-commit';
    fs.mkdirSync(ws, { recursive: true });
    gitRun(ws, ['init']);
    gitRun(ws, ['config', 'user.name', 'Fetch Test']);
    gitRun(ws, ['config', 'user.email', 'user@example.com']);
    gitRun(ws, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(ws, 'outside.txt'), 'base\n');
    fs.writeFileSync(path.join(ws, 'keep.txt'), 'keep\n');
    gitRun(ws, ['add', '.']);
    gitRun(ws, ['commit', '-m', 'base']);
    const baseCount = Number(gitRun(ws, ['rev-list', '--count', 'HEAD']).stdout.trim());
    // 场景里故意留一个「别人已暂存」的文件：提交时不能把它夹带进去
    fs.writeFileSync(path.join(ws, 'outside.txt'), 'unrelated staged change\n');
    gitRun(ws, ['add', 'outside.txt']);

    const deps = baseDeps((rid) => writeStage(ret, 'm1', rid, [
      { rel: 'docs/fetched.txt', content: 'fetched\n' },
    ]), {
      runGates: () => ({ ok: true, results: [] }),
      commitFiles: (root, rels, msg) => core.commitFetched(root, rels, msg, () => {}),
    });
    const r = core.runFetch({ machine: 'm1', files: ['docs/fetched.txt'], wsRoot: ws, returnRoot: ret, runId, commit: true, log: () => {} }, deps);
    check('--commit exit=0 且有提交号', r.code === core.EXIT.OK && !!r.commitSha, JSON.stringify(r));
    const afterCount = Number(gitRun(ws, ['rev-list', '--count', 'HEAD']).stdout.trim());
    check('--commit 只产生一笔提交', afterCount === baseCount + 1, `${baseCount} -> ${afterCount}`);
    const names = gitRun(ws, ['show', '--name-only', '--pretty=format:', 'HEAD']).stdout;
    check('提交只包含本次取回文件', names.includes('docs/fetched.txt') && !names.includes('outside.txt'), names);
    const status = gitRun(ws, ['status', '--porcelain']).stdout;
    check('清单外已暂存改动仍留在暂存区', /^M  outside\.txt/m.test(status), status);
    check('提交汇总带提交号', /提交 /.test(r.summary) && r.summary.includes(r.commitSha), r.summary);
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清理失败不影响断言 */ }
}

console.log(`\n自测：${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
