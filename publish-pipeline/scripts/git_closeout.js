#!/usr/bin/env node
// git_closeout.js —— 「分组 → 门禁 → 提交 → 推送」一条命令（1207）。
//
// 背景：过去这一步由模型一轮轮发起（`git status` → 逐组 `git add` → 跑门禁 → `git commit`
// → `git push`），一组要好几轮，任何一步失败都要重新决策。本脚本把整条链路收成一次调用：
// 先按分组暂存全部改动 → 跑一次与改动相关的门禁子集 → 逐组各提交一笔 → 推送到上游。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\git_closeout.js \
//     --group memory=".workbuddy/memory/*" \
//     --group ledger="产物库/文档/_运营/发布结果/2026-12/*"
//   runtime\node\node.exe publish-pipeline\scripts\git_closeout.js --from-status
//   runtime\node\node.exe publish-pipeline\scripts\git_closeout.js --from-status --dry-run
//
// 分组输入：
//   --group <组名>=<glob[,glob2]>  可多次给；按命令行顺序一组一笔。
//   --from-status                  自动把未提交文件按顶层区域分组（一组一笔）；可与 --group 并用，
//                                  显式分组先占文件，剩下的才自动分组。
//   glob 里的 `*` 不跨 `/`，`**` 跨目录；例：`.workbuddy/memory/*`、`产物库/文档/*/2026-12/**`。
//
// 门禁：
//   默认按改动文件匹配注册表子集（见 GATE_DEFS），`--gate <name>` 可追加，`--gate all` 跑全部。
//   任一不过立即停止；本次新暂存的路径全部还原（运行前已暂存的路径保持原样）。
//
// 提交信息：
//   默认按改动顶层目录推导 conventional commit（type + scope + 区域摘要 + 逐区域文件清单）。
//   --message <文本>                 覆盖所有组；
//   --message <组名>=<文本>          只覆盖该组。
//
// 退出码（四类失败分开）：
//   0 成功 / 2 参数 / 3 门禁 / 4 提交（含钩子失败）/ 5 推送（1 留给未捕获内部错误）
//
// 硬约束：
//   · 绝不传 `--no-verify`；commit 前清掉 `SKIP_PUBLISH_CENTER_GATE`，钩子必须真跑。
//   · 钩子/提交失败时把 git 原文原样打到 stderr，汇总行只摘失败项。
//   · 全程不 `git add -A`：只暂存分组匹配到的路径。
//
// 详情走 stderr；stdout 只留最后一行汇总，便于脚本消费。
// 回归：`test-git-closeout.js`（test-lane auto 桶）。

'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');

const EXIT = Object.freeze({
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  GATE: 3,
  COMMIT: 4,
  PUSH: 5,
});

/* ---------------- 纯函数：glob / 路径 / 提交信息 ---------------- */

function stripDotSlash(s) {
  let p = String(s == null ? '' : s).trim().replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  return p;
}

function normalizePattern(raw) {
  const p = stripDotSlash(raw);
  if (!p) return { ok: false, error: '空 glob' };
  if (/^[A-Za-z]:/.test(p) || p.startsWith('/')) return { ok: false, error: '不允许绝对路径' };
  const parts = p.split('/');
  for (const part of parts) {
    if (part === '..' || part === '.') return { ok: false, error: '不允许 .. 或 . 路径段' };
    if (part.toLowerCase() === '.git') return { ok: false, error: '不允许 .git 内部路径' };
  }
  return { ok: true, pattern: parts.join('/') };
}

function globToRegExp(glob) {
  const p = stripDotSlash(glob);
  let re = '^';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '[') {
      const end = p.indexOf(']', i + 1);
      if (end > i + 1) {
        let cls = p.slice(i + 1, end);
        if (cls[0] === '!') cls = '^' + cls.slice(1);
        re += '[' + cls.replace(/\\/g, '\\\\') + ']';
        i = end;
      } else {
        re += '\\[';
      }
    } else {
      re += c.replace(/[.+^${}()|\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re);
}

function matchGlob(pattern, rel) {
  return globToRegExp(pattern).test(rel);
}

function chunks(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function unique(arr) {
  return Array.from(new Set(arr));
}

function baseName(p) {
  return String(p).split('/').pop();
}

// 区域：用于提交信息正文，尽量写到「哪一块」而不是只写顶层目录。
function regionOf(file) {
  const f = stripDotSlash(file);
  if (f === 'AGENTS.md') return 'AGENTS.md';
  if (f.startsWith('.workbuddy/memory/')) return '.workbuddy/memory';
  if (f.startsWith('.workbuddy/skills/')) return '.workbuddy/skills';
  if (f.startsWith('.workbuddy/')) return '.workbuddy';
  if (f.startsWith('产物库/文档/')) return '产物库/文档';
  if (f.startsWith('产物库/图片/')) return '产物库/图片';
  if (f.startsWith('产物库/')) return '产物库';
  if (f.startsWith('规范/')) return '规范';
  if (f.startsWith('publish-pipeline/')) return 'publish-pipeline';
  if (f.startsWith('工具脚本/')) return '工具脚本';
  if (f.startsWith('runtime/')) return 'runtime';
  if (f.startsWith('企业配图/')) return '企业配图';
  if (f.startsWith('知识库/')) return '知识库';
  if (f.startsWith('临时文件/')) return '临时文件';
  if (f.startsWith('_archive/')) return '_archive';
  if (!f.includes('/')) return '(根目录)';
  return f.split('/')[0];
}

// scope：conventional commit 的括号部分，按顶层目录推导（少数量名做细化）。
function scopeOf(file) {
  const f = stripDotSlash(file);
  if (f === 'AGENTS.md') return 'rules';
  if (f.startsWith('规范/')) return 'rules';
  if (f.startsWith('.workbuddy/memory/')) return 'memory';
  if (f.startsWith('.workbuddy/skills/')) return 'skills';
  if (f.startsWith('.workbuddy/')) return 'workbuddy';
  if (f.startsWith('产物库/文档/')) return 'ledger';
  if (f.startsWith('产物库/图片/')) return 'images';
  if (f.startsWith('产物库/')) return 'products';
  if (f.startsWith('publish-pipeline/')) return 'pipeline';
  if (f.startsWith('工具脚本/')) return 'tools';
  if (f.startsWith('runtime/')) return 'runtime';
  if (f.startsWith('企业配图/')) return 'assets';
  if (f.startsWith('知识库/')) return 'knowledge';
  if (f.startsWith('临时文件/')) return 'scratch';
  if (f.startsWith('_archive/')) return 'archive';
  if (f.startsWith('chrome-win64/')) return 'chrome';
  if (!f.includes('/')) return 'root';
  const top = f.split('/')[0];
  return top.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'root';
}

const AREA_LABEL = {
  rules: '规则文档',
  memory: '记忆与日志',
  skills: 'skills',
  workbuddy: '工作空间配置',
  ledger: '运营台账',
  images: '图片资产',
  products: '产物库',
  pipeline: '发布管线',
  tools: '工具脚本',
  runtime: '运行时',
  assets: '企业配图',
  knowledge: '知识库',
  scratch: '临时文件',
  archive: '归档',
  chrome: 'Chrome',
  root: '根目录文件',
};

const AREA_RANK = {
  rules: 0, memory: 1, skills: 2, workbuddy: 3,
  pipeline: 4, tools: 5, runtime: 6,
  ledger: 7, images: 8, products: 9, assets: 10, knowledge: 11,
  scratch: 12, archive: 13, chrome: 14, root: 15,
};

function areaRank(scope) {
  return Object.prototype.hasOwnProperty.call(AREA_RANK, scope) ? AREA_RANK[scope] : 100;
}

function isTestFile(f) {
  return /(^|\/)(test[-_][^/]+)$/.test(f);
}

function isDocFile(f) {
  return f === 'AGENTS.md' || f.startsWith('规范/') || f.startsWith('.workbuddy/memory/') ||
    f.endsWith('.md');
}

function isCodeFile(f) {
  return /\.(js|mjs|cjs|ts|py|ps1|bat|cmd)$/i.test(f);
}

function deriveType(files, statusMap) {
  if (files.length && files.every(isTestFile)) return 'test';
  // 产物库先于「.md 算文档」判断：台账/稿件是运营产物，用 chore 比 docs 更贴近提交语义
  if (files.length && files.every((f) => f.startsWith('产物库/'))) return 'chore';
  if (files.length && files.every(isDocFile)) return 'docs';
  const map = statusMap || new Map();
  const statuses = files.map((f) => map.get(f) || 'M');
  if (files.length && files.every(isCodeFile) && statuses.includes('A') && !statuses.includes('D')) return 'feat';
  return 'chore';
}

function deriveCommitMessage(group, statusMap) {
  const files = group.files.slice().sort();
  const scopes = unique(files.map(scopeOf));
  const scope = scopes.length === 1
    ? scopes[0]
    : (scopes.length <= 3 ? scopes.join('+') : 'multi');
  const type = deriveType(files, statusMap);
  const count = files.length;

  let subject;
  if (scopes.length === 1) {
    const label = AREA_LABEL[scopes[0]] || scopes[0];
    subject = `${type}(${scope}): 收口${label} ${count} 个文件`;
  } else {
    subject = `${type}(${scope}): 收口 ${count} 个文件（${scopes.length} 个区域）`;
  }
  if (subject.length > 100) subject = subject.slice(0, 97) + '...';

  const byRegion = new Map();
  for (const f of files) {
    const r = regionOf(f);
    if (!byRegion.has(r)) byRegion.set(r, []);
    byRegion.get(r).push(f);
  }
  const body = [`分组：${group.name}`, '区域：'];
  for (const [region, fsInRegion] of byRegion) {
    const names = fsInRegion.slice(0, 3).map(baseName);
    body.push(`- ${region}: ${names.join('、')}${fsInRegion.length > 3 ? ` 等 ${fsInRegion.length} 个` : ''}`);
  }
  return { subject, body: body.join('\n') };
}

function messageFor(group, opts) {
  const map = opts.groupMessages || new Map();
  if (map.has(group.name)) return { subject: map.get(group.name), body: '' };
  if (opts.message) return { subject: opts.message, body: '' };
  return deriveCommitMessage(group, opts.statusMap);
}

/* ---------------- 状态列表与分组计划 ---------------- */

function parseStatusZ(out) {
  const files = [];
  const statusMap = new Map();
  const parts = String(out || '').split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec) continue;
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    let rel = rec.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') {
      // -z 的重命名记录：下一条是原路径，消费掉
      i += 1;
    }
    if (!rel) continue;
    rel = rel.replace(/\\/g, '/');
    files.push(rel);
    let st;
    if (xy === '??') st = 'A';
    else if (xy[0] !== ' ') st = xy[0];
    else st = xy[1];
    statusMap.set(rel, st);
  }
  return { files, statusMap };
}

function parseNulList(out) {
  return String(out || '').split('\0').map((s) => s.trim()).filter(Boolean);
}

function planGroups(opts, changeFiles) {
  const errors = [];
  const groups = [];
  const used = new Set();
  const candidates = changeFiles.slice();

  for (const rawGroup of opts.groups || []) {
    const patterns = [];
    for (const raw of rawGroup.patterns) {
      const n = normalizePattern(raw);
      if (!n.ok) { errors.push(`分组 ${rawGroup.name} 的 glob 非法：${raw}（${n.error}）`); continue; }
      patterns.push(n.pattern);
    }
    const files = candidates.filter((f) => !used.has(f) && patterns.some((p) => matchGlob(p, f)));
    for (const f of files) used.add(f);
    groups.push({ name: rawGroup.name, patterns, files });
  }

  if (opts.fromStatus) {
    const leftovers = candidates.filter((f) => !used.has(f));
    const byScope = new Map();
    for (const f of leftovers) {
      const s = scopeOf(f);
      if (!byScope.has(s)) byScope.set(s, []);
      byScope.get(s).push(f);
    }
    const ordered = Array.from(byScope.keys()).sort((a, b) => areaRank(a) - areaRank(b) || a.localeCompare(b));
    for (const s of ordered) {
      const files = byScope.get(s);
      for (const f of files) used.add(f);
      groups.push({ name: s, patterns: [], files });
    }
  }

  if (!groups.length) errors.push('没有分组：至少给一个 --group，或用 --from-status');
  return { groups, errors };
}

/* ---------------- 门禁注册表 ---------------- */

function gateDefs(wsRoot) {
  const nodeLocal = path.join(wsRoot, 'runtime', 'node', 'node.exe');
  const pyLocal = path.join(wsRoot, 'runtime', 'python', 'python.exe');
  const node = fs.existsSync(nodeLocal) ? nodeLocal : process.execPath;
  const py = fs.existsSync(pyLocal) ? pyLocal : 'python';
  const S = (name) => path.join(wsRoot, 'publish-pipeline', 'scripts', name);
  const isRule = (f) => f === 'AGENTS.md' || f === '.workbuddy/memory/MEMORY.md' || f.startsWith('规范/');
  const isDocRefsScope = (f) => isDocFile(f) || f.startsWith('publish-pipeline/scripts/') ||
    f.startsWith('工具脚本/') || f.startsWith('.workbuddy/skills/') ||
    /(^|\/)README\.md$/.test(f);
  const isPipelineCode = (f) => isCodeFile(f) && (
    f.startsWith('publish-pipeline/') || f.startsWith('runtime/') ||
    f.startsWith('工具脚本/') || f.startsWith('.workbuddy/skills/') || !f.includes('/'));

  return [
    {
      name: 'secrets', label: 'check_tracked_secrets',
      exe: node, args: [S('check_tracked_secrets.js')],
      match: () => true,
    },
    {
      name: 'ruleint', label: 'check_rule_integrity',
      exe: node, args: [S('check_rule_integrity.js')],
      match: isRule,
    },
    {
      name: 'docrefs', label: 'check_doc_refs',
      exe: node, args: [S('check_doc_refs.js')],
      match: isDocRefsScope,
    },
    {
      name: 'booktoc', label: 'check_book_toc',
      exe: node, args: [S('check_book_toc.js')],
      match: (f) => f.startsWith('规范/') && f.endsWith('.md'),
    },
    {
      name: 'memory', label: 'check_memory_index',
      exe: node, args: [S('check_memory_index.js')],
      match: (f) => f.startsWith('.workbuddy/memory/') || f.startsWith('产物库/文档/Agent记忆库/'),
    },
    {
      name: 'products', label: 'check_products_layout',
      exe: py, args: ['-B', '-X', 'utf8', S('check_products_layout.py')],
      match: (f) => f.startsWith('产物库/') ||
        f === 'publish-pipeline/references/products-layout.json' ||
        f === 'publish-pipeline/references/images-layout.json',
    },
    {
      name: 'skills', label: 'check_skill_roster',
      exe: node, args: [S('check_skill_roster.js')],
      match: (f) => f.startsWith('.workbuddy/skills/'),
    },
    {
      name: 'deps', label: 'check_dependency_closure',
      exe: node, args: [S('check_dependency_closure.js')],
      match: isCodeFile,
    },
    {
      name: 'hardroot', label: 'check_hardcoded_root',
      exe: node, args: [S('check_hardcoded_root.js')],
      match: isPipelineCode,
    },
    {
      name: 'expcanon', label: 'check_experience_canon',
      exe: node, args: [S('check_experience_canon.js')],
      match: (f) => f.startsWith('规范/经验正本/') ||
        f === 'publish-pipeline/references/experience-canon.json',
    },
    {
      name: 'style', label: 'check_style_sync',
      exe: node, args: [S('check_style_sync.js')],
      match: (f) => f === '规范/各平台写法规范.md' ||
        f === 'publish-pipeline/auth-manager/platforms.js',
    },
  ];
}

function selectGates(defs, files, explicit) {
  const names = new Set();
  for (const d of defs) if (d.match && files.some((f) => d.match(f))) names.add(d.name);
  const errors = [];
  for (const name of explicit || []) {
    if (name === 'all') { for (const d of defs) names.add(d.name); continue; }
    if (!defs.some((d) => d.name === name)) {
      errors.push(`未知门禁：${name}（可用：${defs.map((d) => d.name).join('、')}，或 all）`);
      continue;
    }
    names.add(name);
  }
  return { gates: defs.filter((d) => names.has(d.name)), errors };
}

/* ---------------- git 执行层 ---------------- */

function cleanedEnv() {
  const env = Object.assign({}, process.env);
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_CONFIG_PARAMETERS',
    // 本命令的承诺是「钩子必须真跑」，所以连环境变量旁路一起清掉
    'SKIP_PUBLISH_CENTER_GATE',
  ]) delete env[key];
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

function gitExe(wsRoot) {
  const local = path.join(wsRoot, 'runtime', 'git', 'cmd', 'git.exe');
  return fs.existsSync(local) ? local : 'git';
}

function gitRun(wsRoot, args, opts) {
  const o = opts || {};
  return spawnSync(gitExe(wsRoot), ['-C', wsRoot].concat(args), {
    encoding: 'utf8',
    timeout: o.timeout || 120000,
    maxBuffer: o.maxBuffer || 32 * 1024 * 1024,
    env: cleanedEnv(),
  });
}

function listChanges(wsRoot) {
  const st = gitRun(wsRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (st.error || st.status !== 0) {
    return { ok: false, error: `git status 失败：${st.error ? st.error.message : (st.stderr || '').trim()}`, files: [], statusMap: new Map(), staged: new Set() };
  }
  const parsed = parseStatusZ(st.stdout);
  const di = gitRun(wsRoot, ['diff', '--cached', '--name-only', '-z']);
  const staged = di.error || di.status !== 0 ? new Set() : new Set(parseNulList(di.stdout));
  return { ok: true, files: parsed.files, statusMap: parsed.statusMap, staged };
}

function stageFiles(wsRoot, files) {
  for (const part of chunks(files, 200)) {
    const r = gitRun(wsRoot, ['add', '-A', '--'].concat(part));
    if (!r.error && r.status === 0) continue;
    const msg = r.error ? r.error.message : (r.stderr || '').trim();
    // 1208：路径若在工作树和索引里都不存在（例如别的会话已 `git rm`/已暂存删除），
    // `git add -A -- <path>` 会报 "pathspec ... did not match any files" 让**整组**失败。
    // 这种路径本来就不需要再暂存；逐件重试并放行同一类错误，其余错误照旧上报。
    if (!/did not match any files/.test(msg)) return { ok: false, error: `git add 失败：${msg}` };
    const bad = [];
    for (const f of part) {
      const one = gitRun(wsRoot, ['add', '-A', '--', f]);
      if (one.error || one.status !== 0) {
        const m = one.error ? one.error.message : (one.stderr || '').trim();
        if (!/did not match any files/.test(m)) bad.push(`${f}: ${m}`);
      }
    }
    if (bad.length) return { ok: false, error: `git add 失败：${bad[0]}` };
  }
  return { ok: true };
}

function stagedNames(wsRoot) {
  const r = gitRun(wsRoot, ['diff', '--cached', '--name-only', '-z']);
  if (r.error || r.status !== 0) return new Set();
  return new Set(parseNulList(r.stdout));
}

function unstageFiles(wsRoot, files, preStaged) {
  const toReset = files.filter((f) => !preStaged.has(f));
  const head = gitRun(wsRoot, ['rev-parse', '--verify', '-q', 'HEAD']);
  const hasHead = !head.error && head.status === 0;
  for (const part of chunks(toReset, 200)) {
    const r = hasHead
      ? gitRun(wsRoot, ['reset', '-q', 'HEAD', '--'].concat(part))
      : gitRun(wsRoot, ['rm', '--cached', '-q', '--'].concat(part));
    if (r.error || r.status !== 0) {
      return { ok: false, error: `还原暂存失败：${r.error ? r.error.message : (r.stderr || '').trim()}` };
    }
  }
  return { ok: true };
}

function printOutput(log, output) {
  const text = String(output || '').trim();
  if (text) log(text);
}

function runGatesReal(defs, wsRoot, log) {
  const t0 = Date.now();
  const results = [];
  for (const d of defs) {
    log(`[closeout] 门禁 ${d.label} ...`);
    const g0 = Date.now();
    const r = spawnSync(d.exe, d.args, {
      cwd: wsRoot, encoding: 'utf8', timeout: 600000, maxBuffer: 32 * 1024 * 1024, env: cleanedEnv(),
    });
    const ms = Date.now() - g0;
    const output = `${r.stdout || ''}${r.stderr || ''}`.trim();
    const ok = !r.error && r.status === 0;
    results.push({ name: d.name, label: d.label, ok, status: r.status, ms, output });
    log(`[closeout] 门禁 ${d.label} ${ok ? 'OK' : 'FAIL'}（${ms}ms）`);
    if (!ok) {
      printOutput(log, output.split(/\r?\n/).slice(-30).join('\n'));
      return { ok: false, results, failed: d, ms: Date.now() - t0 };
    }
  }
  return { ok: true, results, ms: Date.now() - t0 };
}

function commitGroup(wsRoot, group, msg) {
  const args = ['commit', '-m', msg.subject];
  if (msg.body) args.push('-m', msg.body);
  args.push('--', ...group.files);
  const r = gitRun(wsRoot, args, { timeout: 600000, maxBuffer: 64 * 1024 * 1024 });
  const output = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (r.error || r.status !== 0) {
    return {
      ok: false,
      output,
      error: r.error ? r.error.message : `exit=${r.status}`,
    };
  }
  const h = gitRun(wsRoot, ['rev-parse', '--short', 'HEAD']);
  return { ok: true, output, sha: h.status === 0 ? String(h.stdout || '').trim() : '', message: msg };
}

function pushReal(wsRoot, log) {
  const up = gitRun(wsRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (up.error || up.status !== 0 || !String(up.stdout || '').trim()) {
    return {
      ok: false, upstream: '', output: '',
      error: '没有上游分支（先设置 upstream，或加 --no-push）',
    };
  }
  const upstream = String(up.stdout || '').trim();
  log(`[closeout] 推送 ${upstream} ...`);
  const r = gitRun(wsRoot, ['push'], { timeout: 600000 });
  const output = `${r.stdout || ''}${r.stderr || ''}`.trim();
  const ok = !r.error && r.status === 0;
  printOutput(log, output);
  log(`[closeout] 推送 ${ok ? 'OK' : 'FAIL'}（${upstream}）`);
  return {
    ok, upstream, output,
    error: ok ? '' : (r.error ? r.error.message : `exit=${r.status}`),
  };
}

/* ---------------- 主流程 ---------------- */

function defaultDeps() {
  return {
    listChanges,
    stage: stageFiles,
    stagedNames,
    unstage: unstageFiles,
    commit: commitGroup,
    push: pushReal,
    runGates: runGatesReal,
    log: (m) => process.stderr.write(m + '\n'),
  };
}

function extractFailLines(output) {
  return String(output || '').split(/\r?\n/)
    .filter((l) => /FAIL|failed|error:|fatal:|\[gate\]/i.test(l))
    .slice(0, 6)
    .join(' ');
}

function fmtSecs(ms) {
  return (Number(ms || 0) / 1000).toFixed(1) + 's';
}

function buildSummary(state) {
  const planned = state.dryRun && state.planned != null ? state.planned : state.commits.length;
  const parts = [`收口 ${planned} 笔${state.dryRun ? '（干跑）' : ''}`];
  if (state.commits.length) {
    parts.push(state.commits.map((c) => `${String(c.group).replace(/\s+/g, '_')}=${c.sha || '?'}`).join(' '));
  } else if (!state.dryRun) {
    parts.push('无改动');
  }
  if (state.gates) {
    if (state.gates.ok) parts.push(`门禁 PASS（${state.gates.results.length} 项，${fmtSecs(state.gates.ms)}）`);
    else parts.push(`门禁 FAIL ${state.gates.failed ? state.gates.failed.label : ''}`.trim());
  } else {
    parts.push(state.dryRun ? '门禁 未跑（干跑）' : '门禁 未跑');
  }
  if (state.push) {
    if (state.push.skipped) parts.push(`推送 跳过（${state.push.reason}）`);
    else if (state.push.ok) parts.push(`推送 OK ${state.push.upstream}`);
    else parts.push(`推送 FAIL ${state.push.upstream || ''}`.trim());
  } else {
    parts.push('推送 未执行');
  }
  if (state.extra) parts.push(state.extra);
  parts.push(`用时 ${fmtSecs(state.totalMs)}`);
  return parts.join(' | ');
}

function finish(state) {
  state.totalMs = Date.now() - state.t0;
  state.summary = buildSummary(state);
  return state;
}

function runCloseout(opts, deps) {
  const d = Object.assign(defaultDeps(), deps || {});
  const log = d.log;
  const wsRoot = path.resolve(opts.wsRoot || WS);
  const t0 = Date.now();
  const state = {
    code: EXIT.OK,
    t0,
    commits: [],
    gates: null,
    push: null,
    dryRun: !!opts.dryRun,
    failure: null,
    extra: '',
    plan: [],
  };

  const changes = d.listChanges(wsRoot);
  if (!changes.ok) {
    state.code = EXIT.USAGE;
    state.failure = { kind: 'usage', detail: changes.error };
    state.extra = changes.error;
    return finish(state);
  }

  const plan = planGroups(opts, changes.files);
  state.plan = plan.groups;
  if (plan.errors.length) {
    state.code = EXIT.USAGE;
    state.failure = { kind: 'usage', detail: plan.errors.join('；') };
    state.extra = plan.errors.join('；');
    return finish(state);
  }

  const nonEmpty = plan.groups.filter((g) => g.files.length);
  if (!nonEmpty.length) {
    state.extra = '无改动';
    return finish(state);
  }

  if (opts.dryRun) {
    state.planned = nonEmpty.length;
    log(`[closeout] 干跑：${nonEmpty.length} 组，共 ${unique(nonEmpty.flatMap((g) => g.files)).length} 个文件`);
    for (let i = 0; i < plan.groups.length; i++) {
      const g = plan.groups[i];
      log(`[closeout] ${i + 1}. 分组 ${g.name}（${g.files.length} 个${g.files.length ? '' : '，跳过'}）`);
      if (!g.files.length) continue;
      const msg = messageFor(g, { statusMap: changes.statusMap, groupMessages: opts.groupMessages, message: opts.message });
      log(`[closeout]    提交信息：${msg.subject}`);
      for (const line of String(msg.body || '').split('\n').filter(Boolean)) log(`[closeout]    ${line}`);
      for (const f of g.files) log(`[closeout]    · ${f}`);
    }
    state.extra = '干跑未落盘';
    return finish(state);
  }

  // 运行前已暂存的路径必须保持原样
  const preStaged = changes.staged;
  const allFiles = unique(plan.groups.flatMap((g) => g.files));

  const st = d.stage(wsRoot, allFiles);
  if (!st.ok) {
    const rb = d.unstage(wsRoot, allFiles, preStaged);
    state.code = EXIT.COMMIT;
    state.failure = { kind: 'commit', detail: st.error };
    state.extra = `git add 失败${rb.ok ? '，已还原本次暂存' : `，还原暂存失败：${rb.error}`}`;
    return finish(state);
  }

  const staged = d.stagedNames(wsRoot);
  for (const g of plan.groups) g.files = g.files.filter((f) => staged.has(f));
  const commitGroups = plan.groups.filter((g) => g.files.length);
  if (!commitGroups.length) {
    state.extra = '无改动（暂存后无差异）';
    return finish(state);
  }

  const defs = gateDefs(wsRoot);
  const sel = selectGates(defs, commitGroups.flatMap((g) => g.files), opts.gates);
  if (sel.errors.length) {
    const rb = d.unstage(wsRoot, allFiles, preStaged);
    state.code = EXIT.USAGE;
    state.failure = { kind: 'usage', detail: sel.errors.join('；') };
    state.extra = `参数错误${rb.ok ? '，已还原本次暂存' : `，还原暂存失败：${rb.error}`}`;
    return finish(state);
  }
  const gres = d.runGates(sel.gates, wsRoot, log);
  state.gates = gres;
  if (!gres.ok) {
    const rb = d.unstage(wsRoot, allFiles, preStaged);
    state.code = EXIT.GATE;
    state.failure = { kind: 'gate', gate: gres.failed ? gres.failed.label : '', detail: gres.failed ? gres.failed.output : '' };
    state.extra = `门禁失败，已还原本次暂存${rb.ok ? '' : `（${rb.error}）`}`;
    return finish(state);
  }

  for (let i = 0; i < commitGroups.length; i++) {
    const g = commitGroups[i];
    const msg = messageFor(g, { statusMap: changes.statusMap, groupMessages: opts.groupMessages, message: opts.message });
    log(`[closeout] 提交 ${g.name}（${g.files.length} 个文件）：${msg.subject}`);
    const cres = d.commit(wsRoot, g, msg);
    if (!cres.ok) {
      printOutput(log, cres.output);
      const remaining = unique(commitGroups.slice(i).flatMap((x) => x.files));
      const rb = d.unstage(wsRoot, remaining, preStaged);
      state.code = EXIT.COMMIT;
      state.failure = { kind: 'commit', group: g.name, detail: extractFailLines(cres.output) || cres.error };
      state.extra = `提交失败于分组 ${g.name}${rb.ok ? '，后续组已还原暂存' : `，还原暂存失败：${rb.error}`}`;
      return finish(state);
    }
    state.commits.push({ group: g.name, sha: cres.sha, files: g.files, message: msg });
    log(`[closeout] 提交 ${g.name} OK ${cres.sha || ''}`.trim());
  }

  if (opts.noPush) {
    state.push = { skipped: true, reason: '--no-push' };
  } else {
    state.push = d.push(wsRoot, log);
    if (!state.push.ok) {
      state.code = EXIT.PUSH;
      state.failure = { kind: 'push', detail: state.push.error };
      state.extra = `推送失败：${state.push.error}`;
      return finish(state);
    }
  }

  return finish(state);
}

/* ---------------- CLI ---------------- */

function parseGroupArg(raw) {
  const idx = String(raw).indexOf('=');
  if (idx <= 0) throw new Error(`--group 需要 <组名>=<glob> 形式：${raw}`);
  const name = String(raw).slice(0, idx).trim();
  const patterns = String(raw).slice(idx + 1).split(',').map((s) => s.trim()).filter(Boolean);
  if (!name) throw new Error(`--group 组名为空：${raw}`);
  if (!patterns.length) throw new Error(`--group 没有 glob：${raw}`);
  return { name, patterns };
}

function parseArgs(argv) {
  const out = {
    groups: [], gates: [], messageRaw: [],
    dryRun: false, noPush: false, fromStatus: false,
  };
  const take = (i, name) => {
    if (i + 1 >= argv.length) throw new Error(`${name} 缺少值`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--dry-run') { out.dryRun = true; continue; }
    if (a === '--no-push') { out.noPush = true; continue; }
    if (a === '--from-status') { out.fromStatus = true; continue; }
    if (a === '--group') { out.groups.push(parseGroupArg(take(i, a))); i++; continue; }
    if (a === '--gate') {
      const v = take(i, a);
      i++;
      out.gates.push(...v.split(',').map((s) => s.trim()).filter(Boolean));
      continue;
    }
    if (a === '--message') { out.messageRaw.push(take(i, a)); i++; continue; }
    if (a === '--workspace') { out.wsRoot = take(i, a); i++; continue; }
    throw new Error(`未知参数：${a}`);
  }
  return out;
}

function resolveMessages(args) {
  const groupMessages = new Map();
  let message = null;
  for (const raw of args.messageRaw) {
    const idx = String(raw).indexOf('=');
    const prefix = idx > 0 ? String(raw).slice(0, idx) : '';
    if (idx > 0 && args.groups.some((g) => g.name === prefix)) {
      groupMessages.set(prefix, String(raw).slice(idx + 1));
    } else {
      message = String(raw);
    }
  }
  args.groupMessages = groupMessages;
  args.message = message;
}

function usage() {
  return `用法：
  runtime\\node\\node.exe publish-pipeline\\scripts\\git_closeout.js [分组] [选项]

分组（至少一种）：
  --group <组名>=<glob[,glob2]>   可多次给；按顺序一组一笔
  --from-status                   自动把未提交文件按顶层区域分组

选项：
  --gate <name[,name]>            追加门禁；name 见 v1 注册表，all＝全部
  --message <文本>                覆盖所有组的提交信息
  --message <组名>=<文本>         只覆盖该组
  --dry-run                       只打印分组与提交信息，不暂存/不跑门禁/不提交/不推送
  --no-push                       提交后不推送
  --workspace <目录>              工作空间根（默认本仓）
  --help                          打印本帮助

退出码：0 成功 / 2 参数 / 3 门禁 / 4 提交（含钩子失败）/ 5 推送。`;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`[closeout] ${e.message}\n`);
    process.stdout.write(`收口 0 笔 | 参数错误 | 门禁 未跑 | 推送 未执行\n`);
    process.exit(EXIT.USAGE);
  }
  if (args.help) {
    process.stdout.write(usage() + '\n');
    process.exit(EXIT.OK);
  }
  resolveMessages(args);
  if (!args.groups.length && !args.fromStatus) {
    process.stderr.write('[closeout] 至少给一个 --group，或用 --from-status\n');
    process.stdout.write('收口 0 笔 | 参数错误 | 门禁 未跑 | 推送 未执行\n');
    process.exit(EXIT.USAGE);
  }

  let state;
  try {
    state = runCloseout(args);
  } catch (e) {
    process.stderr.write(`[closeout] 未捕获异常：${e && e.stack ? e.stack : e}\n`);
    process.stdout.write('收口 0 笔 | 内部错误 | 门禁 未跑 | 推送 未执行\n');
    process.exit(EXIT.INTERNAL);
  }
  process.stdout.write(state.summary + '\n');
  process.exit(state.code);
}

if (require.main === module) main();

module.exports = {
  EXIT,
  parseArgs,
  resolveMessages,
  normalizePattern,
  globToRegExp,
  matchGlob,
  parseStatusZ,
  scopeOf,
  regionOf,
  deriveType,
  deriveCommitMessage,
  planGroups,
  gateDefs,
  selectGates,
  runCloseout,
  listChanges,
  stageFiles,
  stagedNames,
  unstageFiles,
  commitGroup,
  pushReal,
};
