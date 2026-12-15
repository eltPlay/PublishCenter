#!/usr/bin/env node
// test-git-closeout.js —— git_closeout.js 的回归（1207）。
//
// 覆盖用户点名的六类场景：
//   ① 多组各一笔提交（且每组只含自己的文件）
//   ② 无改动：0 笔、不跑门禁、不推送
//   ③ 门禁失败：不提交，本次新暂存的路径全部还原，运行前已暂存的路径保持原样
//   ④ 干跑：不暂存、不跑门禁、不提交、不推送，只打印计划
//   ⑤ --no-push 不推；默认推一次
//   ⑥ 提交信息推导正确（type/scope/区域正文 + --message 覆盖）
// 另加：
//   ⑦ 钩子失败：退 4、git 原文里失败项可见、暂存区还原
//   ⑧ --from-status 自动按顶层区域分组
// 全程只动 os.tmpdir() 下的临时 git 仓，不碰真实工作空间的索引/产物。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const core = require('./git_closeout.js');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  → ' + detail : '')); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-closeout-test-'));

function gitOf(ws) {
  const local = path.join(ws, 'runtime', 'git', 'cmd', 'git.exe');
  return fs.existsSync(local) ? local : 'git';
}
function gitRun(ws, args) {
  const env = Object.assign({}, process.env);
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR',
    'GIT_NAMESPACE', 'GIT_CONFIG_PARAMETERS']) delete env[k];
  return spawnSync(gitOf(ws), ['-C', ws].concat(args), { encoding: 'utf8', env });
}
function write(ws, rel, text) {
  const p = path.join(ws, rel.replace(/\//g, path.sep));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text, 'utf8');
}
function initRepo(ws) {
  fs.mkdirSync(ws, { recursive: true });
  gitRun(ws, ['init']);
  gitRun(ws, ['config', 'user.name', 'Closeout Test']);
  gitRun(ws, ['config', 'user.email', 'user@example.com']);
  gitRun(ws, ['config', 'commit.gpgsign', 'false']);
  gitRun(ws, ['config', 'core.autocrlf', 'false']);
  write(ws, 'keep.txt', 'base\n');
  gitRun(ws, ['add', 'keep.txt']);
  gitRun(ws, ['commit', '-m', 'base']);
  return Number(gitRun(ws, ['rev-list', '--count', 'HEAD']).stdout.trim());
}
function countCommits(ws) {
  return Number(gitRun(ws, ['rev-list', '--count', 'HEAD']).stdout.trim());
}
function statusOf(ws) {
  // -uall + quotepath=false：既展开未跟踪目录，也把中文路径按字面打印（实现用的是 -z，不受影响）
  return gitRun(ws, ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'])
    .stdout.replace(/\r/g, '');
}
function subjectOf(ws, sha) {
  return gitRun(ws, ['show', '-s', '--format=%s', sha]).stdout.trim();
}
function namesOf(ws, sha) {
  return gitRun(ws, ['-c', 'core.quotepath=false', 'show', '--name-only', '--pretty=format:', sha]).stdout;
}

const okGates = () => ({ ok: true, results: [{ name: 'secrets', label: 'check_tracked_secrets', ok: true, ms: 1 }], ms: 1 });
const noPush = () => { throw new Error('不应推送'); };
const noCommit = () => { throw new Error('不应提交'); };
const noGates = () => { throw new Error('不应跑门禁'); };

try {
  // ---- ⑥ 纯函数：glob / scope / 提交信息推导 ----
  check('glob * 不跨 /', core.matchGlob('.workbuddy/memory/*', '.workbuddy/memory/a.md') === true &&
    core.matchGlob('.workbuddy/memory/*', '.workbuddy/memory/sub/a.md') === false);
  check('glob ** 跨目录', core.matchGlob('产物库/文档/**', '产物库/文档/企业/2026-12/a.md') === true);
  check('glob **/ 匹配零层', core.matchGlob('a/**/b.md', 'a/b.md') === true &&
    core.matchGlob('a/**/b.md', 'a/x/y/b.md') === true);
  check('scope：记忆=memory', core.scopeOf('.workbuddy/memory/2026-12-07.md') === 'memory');
  check('scope：产物库文档=ledger', core.scopeOf('产物库/文档/企业/2026-12/a.md') === 'ledger');
  check('scope：规范=rules', core.scopeOf('规范/发布打包与迁移.md') === 'rules');
  check('region：产物库文档', core.regionOf('产物库/文档/企业/2026-12/a.md') === '产物库/文档');

  const memMsg = core.deriveCommitMessage({
    name: 'memory',
    files: ['.workbuddy/memory/a.md', '.workbuddy/memory/b.md'],
  }, new Map([['.workbuddy/memory/a.md', 'A'], ['.workbuddy/memory/b.md', 'A']]));
  check('推导：记忆→docs(memory)', memMsg.subject === 'docs(memory): 收口记忆与日志 2 个文件', memMsg.subject);
  check('推导：正文含区域与文件', /区域：/.test(memMsg.body) && /\.workbuddy\/memory/.test(memMsg.body) && /a\.md/.test(memMsg.body), memMsg.body);

  const pipeMsg = core.deriveCommitMessage({
    name: 'pipeline',
    files: ['publish-pipeline/scripts/foo.js'],
  }, new Map([['publish-pipeline/scripts/foo.js', 'A']]));
  check('推导：新增代码→feat(pipeline)', pipeMsg.subject === 'feat(pipeline): 收口发布管线 1 个文件', pipeMsg.subject);

  const ledgerMsg = core.deriveCommitMessage({
    name: 'ledger',
    files: ['产物库/文档/企业/2026-12/a.md'],
  }, new Map([['产物库/文档/企业/2026-12/a.md', 'M']]));
  check('推导：台账→chore(ledger)', ledgerMsg.subject === 'chore(ledger): 收口运营台账 1 个文件', ledgerMsg.subject);

  const testMsg = core.deriveCommitMessage({
    name: 'test',
    files: ['publish-pipeline/scripts/test-foo.js'],
  }, new Map([['publish-pipeline/scripts/test-foo.js', 'A']]));
  check('推导：测试→test(pipeline)', testMsg.subject === 'test(pipeline): 收口发布管线 1 个文件', testMsg.subject);

  const mixedMsg = core.deriveCommitMessage({
    name: 'mixed',
    files: ['.workbuddy/memory/a.md', '产物库/文档/企业/2026-12/a.md'],
  }, new Map());
  check('推导：跨区域→scope 相加', /^docs\(memory\+ledger\):/.test(mixedMsg.subject), mixedMsg.subject);

  const defs = core.gateDefs(path.resolve(__dirname, '..', '..'));
  const sel = core.selectGates(defs, ['.workbuddy/memory/a.md'], ['products']);
  check('--gate 追加：自动 memory＋显式 products＋常驻 secrets', sel.errors.length === 0 &&
    sel.gates.some((g) => g.name === 'memory') &&
    sel.gates.some((g) => g.name === 'products') &&
    sel.gates.some((g) => g.name === 'secrets'), JSON.stringify(sel.gates.map((g) => g.name)));
  check('--gate all 跑全部', core.selectGates(defs, [], ['all']).gates.length === defs.length);
  check('--gate 未知名字报错', core.selectGates(defs, ['.workbuddy/memory/a.md'], ['nope']).errors.length === 1);

  // ---- ① 多组各一笔提交 ----
  {
    const ws = path.join(tmp, 'multi');
    const base = initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'memory a\n');
    write(ws, '.workbuddy/memory/b.md', 'memory b\n');
    write(ws, '产物库/文档/企业/2026-12/a.md', 'ledger a\n');
    write(ws, 'publish-pipeline/scripts/foo.js', 'module.exports = 1;\n');

    let pushCalls = 0;
    const r = core.runCloseout({
      wsRoot: ws,
      groups: [
        { name: 'memory', patterns: ['.workbuddy/memory/*'] },
        { name: 'ledger', patterns: ['产物库/文档/**'] },
        { name: 'pipeline', patterns: ['publish-pipeline/scripts/*'] },
      ],
      gates: [],
      noPush: true,
    }, {
      runGates: okGates,
      push: () => { pushCalls++; return { ok: true, upstream: 'origin/main' }; },
      log: () => {},
    });

    check('① exit=0', r.code === core.EXIT.OK, JSON.stringify({ code: r.code, summary: r.summary }));
    check('① 提交 3 笔', r.commits.length === 3, JSON.stringify(r.commits.map((c) => c.group)));
    check('① git 历史 +3', countCommits(ws) === base + 3, `${base} -> ${countCommits(ws)}`);
    check('① --no-push 不推', pushCalls === 0);
    const shas = r.commits.map((c) => c.sha);
    check('① 三笔提交号各不相同', new Set(shas).size === 3, shas.join(','));
    check('① memory 提交只含记忆文件', /\.workbuddy\/memory\/a\.md/.test(namesOf(ws, shas[0])) &&
      !/产物库/.test(namesOf(ws, shas[0])));
    check('① ledger 提交只含台账文件', /产物库\/文档\/企业\/2026-12\/a\.md/.test(namesOf(ws, shas[1])) &&
      !/\.workbuddy/.test(namesOf(ws, shas[1])));
    check('① pipeline 提交只含脚本', /publish-pipeline\/scripts\/foo\.js/.test(namesOf(ws, shas[2])));
    check('① 提交信息按组推导', /^docs\(memory\):/.test(subjectOf(ws, shas[0])) &&
      /^chore\(ledger\):/.test(subjectOf(ws, shas[1])) &&
      /^feat\(pipeline\):/.test(subjectOf(ws, shas[2])),
      [subjectOf(ws, shas[0]), subjectOf(ws, shas[1]), subjectOf(ws, shas[2])].join(' | '));
  }

  // ---- ② 无改动 ----
  {
    const ws = path.join(tmp, 'clean');
    initRepo(ws);
    const before = countCommits(ws);
    const r = core.runCloseout({
      wsRoot: ws,
      groups: [{ name: 'memory', patterns: ['.workbuddy/memory/*'] }],
      noPush: true,
    }, { runGates: noGates, push: noPush, commit: noCommit, log: () => {} });
    check('② 无改动 exit=0', r.code === core.EXIT.OK, r.summary);
    check('② 0 笔', r.commits.length === 0 && countCommits(ws) === before);
    check('② 不跑门禁/不推送', r.gates === null && r.push === null);
    check('② 汇总标无改动', /无改动/.test(r.summary), r.summary);
  }

  // ---- ③ 门禁失败不提交，暂存区还原 ----
  {
    const ws = path.join(tmp, 'gatefail');
    initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'new memory\n');
    write(ws, '产物库/文档/企业/2026-12/a.md', 'new ledger\n');
    // 运行前已暂存的路径：必须原样保留
    write(ws, 'keep.txt', 'pre-staged change\n');
    gitRun(ws, ['add', 'keep.txt']);
    const before = countCommits(ws);

    const r = core.runCloseout({
      wsRoot: ws,
      groups: [
        { name: 'memory', patterns: ['.workbuddy/memory/*'] },
        { name: 'ledger', patterns: ['产物库/文档/**'] },
      ],
      noPush: true,
    }, {
      runGates: () => ({
        ok: false,
        failed: { name: 'docrefs', label: 'check_doc_refs', output: 'boom: broken ref' },
        results: [{ name: 'docrefs', label: 'check_doc_refs', ok: false, status: 1, ms: 1, output: 'boom: broken ref' }],
        ms: 1,
      }),
      commit: noCommit,
      push: noPush,
      log: () => {},
    });

    check('③ 门禁失败 exit=3', r.code === core.EXIT.GATE, r.summary);
    check('③ 不产生提交', countCommits(ws) === before && r.commits.length === 0);
    const st = statusOf(ws);
    check('③ 本次新暂存的文件已还原为未跟踪', /^\?\? \.workbuddy\/memory\/a\.md$/m.test(st) &&
      /^\?\? 产物库\/文档\/企业\/2026-12\/a\.md$/m.test(st), st);
    check('③ 运行前已暂存的 keep.txt 仍在暂存区', /^M  keep\.txt$/m.test(st), st);
    check('③ 汇总点名失败门禁', /门禁 FAIL check_doc_refs/.test(r.summary) && /已还原/.test(r.summary), r.summary);
  }

  // ---- ④ 干跑不落盘 ----
  {
    const ws = path.join(tmp, 'dry');
    initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'new memory\n');
    write(ws, '产物库/文档/企业/2026-12/a.md', 'new ledger\n');
    const beforeStatus = statusOf(ws);
    const beforeCount = countCommits(ws);
    const logs = [];
    const r = core.runCloseout({
      wsRoot: ws,
      fromStatus: true,
      dryRun: true,
      noPush: true,
    }, {
      stage: () => { throw new Error('干跑不应暂存'); },
      runGates: noGates,
      commit: noCommit,
      push: noPush,
      log: (m) => logs.push(m),
    });
    check('④ 干跑 exit=0', r.code === core.EXIT.OK, r.summary);
    check('④ 不提交', countCommits(ws) === beforeCount && r.commits.length === 0);
    check('④ 不改变工作区状态', statusOf(ws) === beforeStatus);
    check('④ 汇总标干跑', /干跑/.test(r.summary), r.summary);
    const text = logs.join('\n');
    check('④ 打印了分组与提交信息', /分组 memory/.test(text) && /docs\(memory\):/.test(text) &&
      /分组 ledger/.test(text) && /chore\(ledger\):/.test(text), text);
    check('④ 打印了将要提交的文件', /\.workbuddy\/memory\/a\.md/.test(text) && /产物库\/文档\/企业\/2026-12\/a\.md/.test(text));
  }

  // ---- ⑤ 默认推送一次 / --no-push 不推 ----
  {
    const ws = path.join(tmp, 'push');
    initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'new memory\n');
    let pushCalls = 0;
    const r = core.runCloseout({
      wsRoot: ws,
      groups: [{ name: 'memory', patterns: ['.workbuddy/memory/*'] }],
    }, {
      runGates: okGates,
      push: () => { pushCalls++; return { ok: true, upstream: 'origin/main', output: '' }; },
      log: () => {},
    });
    check('⑤ 默认推送 1 次', r.code === core.EXIT.OK && pushCalls === 1 && r.push && r.push.ok, r.summary);
    check('⑤ 汇总带推送结果', /推送 OK origin\/main/.test(r.summary), r.summary);
  }

  // ---- ⑥b --message 覆盖 ----
  {
    const ws = path.join(tmp, 'message');
    initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'new memory\n');
    const r = core.runCloseout({
      wsRoot: ws,
      groups: [{ name: 'memory', patterns: ['.workbuddy/memory/*'] }],
      message: 'custom: 覆盖所有组',
      noPush: true,
    }, { runGates: okGates, push: noPush, log: () => {} });
    check('⑥b --message 覆盖生效', r.code === core.EXIT.OK &&
      subjectOf(ws, r.commits[0].sha) === 'custom: 覆盖所有组',
      subjectOf(ws, r.commits[0].sha));
  }
  {
    const ws = path.join(tmp, 'message-group');
    initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'new memory\n');
    write(ws, '产物库/文档/企业/2026-12/a.md', 'new ledger\n');
    const r = core.runCloseout({
      wsRoot: ws,
      groups: [
        { name: 'memory', patterns: ['.workbuddy/memory/*'] },
        { name: 'ledger', patterns: ['产物库/文档/**'] },
      ],
      groupMessages: new Map([['ledger', 'custom(ledger): 只覆盖这组']]),
      noPush: true,
    }, { runGates: okGates, push: noPush, log: () => {} });
    const mem = r.commits.find((c) => c.group === 'memory');
    const led = r.commits.find((c) => c.group === 'ledger');
    check('⑥b --message <组名>= 只覆盖该组', r.code === core.EXIT.OK &&
      /^docs\(memory\):/.test(subjectOf(ws, mem.sha)) &&
      subjectOf(ws, led.sha) === 'custom(ledger): 只覆盖这组',
      [subjectOf(ws, mem.sha), subjectOf(ws, led.sha)].join(' | '));
  }

  // ---- ⑦ 钩子失败：退 4、原文可见、暂存区还原 ----
  {
    const ws = path.join(tmp, 'hookfail');
    initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'new memory\n');
    const hookDir = path.join(ws, '.git', 'hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, 'pre-commit');
    fs.writeFileSync(hook,
      '#!/bin/sh\n' +
      'if [ "${SKIP_PUBLISH_CENTER_GATE:-0}" = "1" ]; then echo "[gate] bypassed by env"; exit 0; fi\n' +
      'echo "[gate] fake FAILED: injected by test"\n' +
      'exit 1\n', 'utf8');
    try { fs.chmodSync(hook, 0o755); } catch (e) { /* Windows 上无意义，git 仍会执行 */ }
    const before = countCommits(ws);
    const logs = [];
    // 故意设置旁路环境变量：命令必须把它清掉，钩子必须真跑
    const prevSkip = process.env.SKIP_PUBLISH_CENTER_GATE;
    process.env.SKIP_PUBLISH_CENTER_GATE = '1';
    const r = core.runCloseout({
      wsRoot: ws,
      groups: [{ name: 'memory', patterns: ['.workbuddy/memory/*'] }],
      noPush: true,
    }, {
      runGates: okGates,
      push: noPush,
      log: (m) => logs.push(m),
    });
    if (prevSkip === undefined) delete process.env.SKIP_PUBLISH_CENTER_GATE;
    else process.env.SKIP_PUBLISH_CENTER_GATE = prevSkip;
    const text = logs.join('\n');
    check('⑦ 钩子失败 exit=4', r.code === core.EXIT.COMMIT, r.summary);
    check('⑦ 没有新提交', countCommits(ws) === before && r.commits.length === 0);
    check('⑦ 钩子原文打到 stderr', /\[gate\] fake FAILED: injected by test/.test(text), text);
    check('⑦ 环境变量旁路也被清掉', !/bypassed by env/.test(text), text);
    check('⑦ 暂存区还原为未跟踪', /^\?\? \.workbuddy\/memory\/a\.md$/m.test(statusOf(ws)), statusOf(ws));
    check('⑦ 汇总点名提交失败', /提交失败于分组 memory/.test(r.summary), r.summary);
  }

  // ---- ⑧ --from-status 自动按区域分组 ----
  {
    const ws = path.join(tmp, 'fromstatus');
    initRepo(ws);
    write(ws, 'AGENTS.md', '# rules\n');
    write(ws, '.workbuddy/memory/a.md', 'memory\n');
    write(ws, '产物库/文档/企业/2026-12/a.md', 'ledger\n');
    const r = core.runCloseout({
      wsRoot: ws,
      fromStatus: true,
      noPush: true,
    }, { runGates: okGates, push: noPush, log: () => {} });
    check('⑧ 自动 3 组', r.code === core.EXIT.OK && r.commits.length === 3,
      JSON.stringify(r.commits.map((c) => c.group)));
    check('⑧ 顺序按区域优先级：rules→memory→ledger',
      r.commits.map((c) => c.group).join(',') === 'rules,memory,ledger',
      r.commits.map((c) => c.group).join(','));
    check('⑧ 每组一笔且文件隔离', r.commits.every((c) => c.files.length === 1));
  }

  // ---- ⑨ --gate 显式追加 / 未知门禁 ----
  {
    const ws = path.join(tmp, 'gate-extra');
    initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'new memory\n');
    let seen = null;
    const r = core.runCloseout({
      wsRoot: ws,
      groups: [{ name: 'memory', patterns: ['.workbuddy/memory/*'] }],
      gates: ['products'],
      noPush: true,
    }, {
      runGates: (gates) => { seen = gates.map((g) => g.name); return { ok: true, results: [], ms: 1 }; },
      push: noPush,
      log: () => {},
    });
    check('⑨ --gate 显式追加生效', r.code === core.EXIT.OK && seen &&
      seen.includes('memory') && seen.includes('products') && seen.includes('secrets'), JSON.stringify(seen));
  }
  {
    const ws = path.join(tmp, 'gate-unknown');
    initRepo(ws);
    write(ws, '.workbuddy/memory/a.md', 'new memory\n');
    let called = false;
    const r = core.runCloseout({
      wsRoot: ws,
      groups: [{ name: 'memory', patterns: ['.workbuddy/memory/*'] }],
      gates: ['nope'],
      noPush: true,
    }, {
      runGates: () => { called = true; return { ok: true, results: [], ms: 1 }; },
      push: noPush,
      log: () => {},
    });
    check('⑨ 未知门禁 exit=2 且不跑门禁', r.code === core.EXIT.USAGE && called === false, r.summary);
    check('⑨ 未知门禁已还原暂存', /^\?\? \.workbuddy\/memory\/a\.md$/m.test(statusOf(ws)), statusOf(ws));
  }
  {
    // 1208：已暂存删除的路径（工作树和索引里都不存在）不能让整组 git add 失败。
    const ws = path.join(tmp, 'staged-delete');
    initRepo(ws);
    write(ws, 'old.txt', 'x\n');
    gitRun(ws, ['add', 'old.txt']);
    gitRun(ws, ['commit', '-m', 'add old']);
    gitRun(ws, ['rm', '-q', 'old.txt']);
    const r = core.stageFiles(ws, ['old.txt']);
    check('⑩ 已暂存删除的路径不让 git add 整组失败', r.ok === true, JSON.stringify(r));
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* 清理失败不影响断言 */ }
}

console.log(`\n自测：${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
