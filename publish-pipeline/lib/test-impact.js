'use strict';
// test-impact.js —— 「改了哪些文件 → 该跑哪几支 auto 测试」的唯一判据（1207）。
//
// 为什么要有：test-lane --run 原来每次把 auto 桶 39 支全跑一遍（实测约 50–100s），
//   而绝大多数提交只碰一支测试覆盖的一两个脚本。本模块把「文件 → 测试」乘成一张表，
//   提交钩子只跑受影响的测试；拿不准或落在公共面时**一律回落全量**，宁可慢不许漏。
//
// 三层证据：
//   1) 自动推导：从 auto 测试正文里的 require / path.join(resolve) / Python import /
//      路径字面量反推它真正依赖哪些文件（deriveEntries）。
//   2) 显式登记：反推不到的（例如 test-auth-service.js 动态 readdir 整个目录）写在
//      EXPLICIT 里，每条必须写 why。
//   3) 回落全量：共享 lib／门禁脚本／规则册／cron prompt／test-lane.js／package.json
//      以及任何未登记的文件，都由 isShared()/未知面判定直接全量，不做猜测。
//
// 映射表落盘：publish-pipeline/references/test-impact-map.json（由
//   scripts/gen_test_impact_map.js 生成；本模块同时提供 --check 用的新鲜度判据）。
// 用法（经 test-lane 调用）：plan(wsRoot, changedFiles, MANIFEST)。

const fs = require('fs');
const path = require('path');

const MAP_REL = 'publish-pipeline/references/test-impact-map.json';
const EXT = ['.js', '.mjs', '.py', '.ps1', '.json', '.md', '.txt'];
const ROOT_VARS = /^(WS|WS_ROOT|ROOT|ROOT_DIR|PROJECT_ROOT|PIPELINE)$/;
const CUR_VARS = /^(HERE|CUR_DIR|CURDIR|__CURDIR__|SD|SCRIPTS)$/;

// 显式登记：反推不到、必须人工说明的依赖。pattern 支持 ** 与 *。
const EXPLICIT = [
  {
    pattern: 'publish-pipeline/auth-service/**',
    tests: ['test-auth-service.js'],
    why: 'test-auth-service.js 动态 readdir auth-service/test/*.test.js 后整体 --test 跑，静态 require 反推不到目录内文件',
  },
  {
    pattern: 'publish-pipeline/auth-manager/**',
    tests: ['test-auth-service.js', 'test-sanitize-html.js'],
    why: 'auth-service 的测试目录读 auth-manager 实现；sanitize 从 auth-manager/server.js 抽函数跑',
  },
  {
    pattern: 'publish-pipeline/scripts/example_b_publish_flow.js',
    tests: ['test_example_b_publish_flow.js'],
    why: 'test_example_b_publish_flow.js 用 spawnSync 起这个包装器（--skill-dir 指向临时假脚本），静态 require 反推不到',
  },
  {
    pattern: 'publish-pipeline/scripts/pc-maintenance.js',
    tests: ['test-pc-maintenance.js'],
    why: 'test-pc-maintenance.js 走 CLI 契约（spawnSync 起子进程跑 scan/plan/apply/restore/verify），require 只拿纯函数判据，静态反推会漏掉整条命令面',
  },
  {
    pattern: 'publish-pipeline/config/maintenance-policy.json',
    tests: ['test-pc-maintenance.js'],
    why: '随仓策略是判定的真值源：测试里有「规则可达」断言（keep 不能把 runtime/tmp/check* 挡成死规则、duplicates.exclude 不能排掉 runtime/**），改策略必须跑它',
  },
];

// 无自动测试依赖：证明方式＝这些目录只被 auto 测试当临时夹具使用（生成器另做字面量核对）。
const NO_IMPACT = [
  { re: /^产物库\//, why: '内容产物；auto 测试只写临时夹具，不读真实产物库' },
  { re: /^临时文件\//, why: '临时/缓存目录（gitignored）' },
  { re: /^_archive\//, why: '归档目录' },
  { re: /^\.trae\//, why: 'IDE/插件配置' },
  { re: /^\.workbuddy\/memory\//, why: '应用侧记忆与日志' },
  { re: /^\.workbuddy\/zcode-backup\//, why: '任务 prompt 导出备份（非执行面）' },
  { re: /^CHANGELOG\.md$/, why: '变更日志' },
  { re: /^publish-pipeline\/scripts\/README\.md$/, why: '脚本登记说明' },
];

// 公共面：改动一律回落全量（用户 1207 点名：共享 lib／门禁脚本／规则册／cron prompt/
// test-lane.js/package.json；另外把管线入口与共享配置也算进来，避免猜）。
const SHARED = [
  { re: /^publish-pipeline\/lib\//, why: '共享 lib（含 test-lane.js 与选择逻辑本身）' },
  { re: /^publish-pipeline\/references\//, why: '共享登记表/映射表' },
  { re: /^publish-pipeline\/rules\//, why: '共享规则数据' },
  { re: /^publish-pipeline\/cron\//, why: 'cron 任务书/提示词' },
  { re: /^runtime\//, why: '运行时与 selfcheck' },
  { re: /^规范\//, why: '规则册' },
  { re: /^AGENTS\.md$/, why: '规则册（AGENTS.md）' },
  { re: /^package(-lock)?\.json$/, why: '根依赖清单' },
  {
    re: /^publish-pipeline\/(config\.json|index\.js|manifest\.txt|VERSION\.json|progress\.json|skip-days\.json)$/,
    why: '管线共享配置/入口',
  },
  { re: /^publish-pipeline\/scripts\/check[_-][^/]*$/, why: '门禁脚本' },
  { re: /^publish-pipeline\/scripts\/(auto_gate_daily|install_auto_gate|rule_guard|hook_doctor)\.js$/, why: '门禁/钩子脚本' },
  { re: /^\.workbuddy\/skills\/.+\.(md|json|txt)$/, why: 'skill 说明/数据（规则面）' },
];

// 允许按测试映射的面：只有这些前缀里的「非公共面」才可能走子集。
const PER_TEST = /^(publish-pipeline\/(scripts|platforms|gateway|auth-service|auth-manager)\/|\.workbuddy\/skills\/|工具脚本\/)/;

function norm(p) { return String(p || '').replace(/\\/g, '/').replace(/^\.\//, ''); }
function readText(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; } }
function isFile(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }

function globToRe(g) {
  let s = norm(g).replace(/[.+^${}()|[\]\\]/g, '\\$&');
  s = s.replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp('^' + s + '$');
}

function splitArgs(s) {
  const out = []; let cur = ''; let q = null; let depth = 0;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function unquote(s) {
  const t = String(s).trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')) || (t.startsWith('`') && t.endsWith('`'))) {
    return t.slice(1, -1);
  }
  return null;
}

function fileVariants(p) {
  const out = [];
  if (isFile(p)) out.push(p);
  for (const e of EXT) if (isFile(p + e)) out.push(p + e);
  return out;
}

// 递归求值：字符串字面量 / __dirname / 已知变量 / path.join(resolve) / os.path.join
function evalExpr(expr, ctx, seen) {
  const t = String(expr || '').trim();
  if (!t) return null;
  const lit = unquote(t);
  if (lit !== null) return lit;
  if (t === '__dirname' || t === '__CURDIR__') return ctx.scriptDir;
  if (t === '__FILE__') return ctx.testFile;
  if (/^[A-Za-z_$][\w$]*$/.test(t)) {
    if (ROOT_VARS.test(t)) return ctx.wsRoot;
    if (CUR_VARS.test(t)) return ctx.scriptDir;
    if (ctx.vars[t] && !seen.has(t)) return evalExpr(ctx.vars[t], ctx, new Set([...seen, t]));
    return null;
  }
  const call = /^(?:(?:path|os\.path)\.(?:join|resolve))\(([\s\S]*)\)$/.exec(t);
  if (call) {
    const args = splitArgs(call[1]).map((a) => evalExpr(a, ctx, seen));
    if (args.some((a) => a === null)) return null;
    return path.join(...args);
  }
  return null;
}

function collectVarDefs(txt) {
  const vars = {};
  const re = /(?:const|let|var|\b)([A-Za-z_$][\w$]*)\s*=\s*((?:path|os\.path)\.(?:join|resolve)\([^;]*?\)|(?:path\.dirname|os\.path\.dirname)\([\s\S]*?\)|os\.path\.abspath\(__file__\))/g;
  let m;
  while ((m = re.exec(txt))) {
    let v = m[2].trim();
    if (/os\.path\.abspath\(__file__\)/.test(v)) vars[m[1]] = '__FILE__';
    else if (/^(?:path|os\.path)\.dirname\((?:os\.path\.abspath\()?__file__\)?\)$/.test(v)) vars[m[1]] = '__CURDIR__';
    else vars[m[1]] = v;
  }
  return vars;
}

// 从一支 auto 测试反推依赖文件。返回 [{file, basis}]。
function deriveTestRefs(wsRoot, testName) {
  const scriptDir = path.join(wsRoot, 'publish-pipeline', 'scripts');
  const testFile = path.join(scriptDir, testName);
  let txt = readText(testFile);
  if (!txt) return [];
  // Python 的 __file__ 惯用法先归一，避免嵌套括号打断调用解析。
  txt = txt.replace(/os\.path\.dirname\(\s*os\.path\.abspath\(__file__\)\s*\)/g, '__CURDIR__')
    .replace(/os\.path\.dirname\(__file__\)/g, '__CURDIR__')
    .replace(/os\.path\.abspath\(__file__\)/g, '__FILE__')
    .replace(/path\.resolve\(__dirname,\s*['"]\.\.['"]\)/g, '__CURDIR__');
  const ctx = { wsRoot, scriptDir, testFile, vars: collectVarDefs(txt) };
  const hits = new Map(); // abs -> basis
  const add = (abs, basis) => {
    if (!abs) return;
    const rel = norm(path.relative(wsRoot, abs));
    if (!rel || rel.startsWith('..') || rel === norm(testName)) return;
    if (!/\.(js|mjs|py|ps1|json|md|txt)$/i.test(rel)) return;
    if (!hits.has(rel)) hits.set(rel, basis);
  };

  // ① require('相对路径')
  const reqRe = /require\(\s*(['"])([^'"]+)\1\s*\)/g;
  let m;
  while ((m = reqRe.exec(txt))) {
    const spec = m[2];
    if (!spec.startsWith('.')) continue;
    for (const p of fileVariants(path.resolve(scriptDir, spec))) add(p, `require(${JSON.stringify(spec)})`);
  }

  // ② path.join / path.resolve / os.path.join 调用
  const callRe = /(?:path|os\.path)\.(?:join|resolve)\(([^)]*)\)/g;
  while ((m = callRe.exec(txt))) {
    const args = splitArgs(m[1]).map((a) => evalExpr(a, ctx, new Set()));
    if (!args.length || args.some((a) => a === null)) continue;
    let abs = path.join(...args);
    if (!path.isAbsolute(abs)) abs = path.resolve(wsRoot, abs);
    for (const p of fileVariants(abs)) add(p, `${m[0].replace(/\s+/g, ' ').slice(0, 70)}`);
  }

  // ③ Python import（同目录模块）
  const pyRe = /^[ \t]*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm;
  while ((m = pyRe.exec(txt))) {
    const mod = (m[1] || m[2] || '').split('.')[0];
    if (!mod) continue;
    for (const p of fileVariants(path.join(scriptDir, mod + '.py'))) add(p, `import ${mod}`);
  }

  // ④ 带分隔符/扩展名的路径字面量（覆盖 py/ps1 里以字符串形式调用的目标）
  const litRe = /(['"])([^'"\r\n]+)\1/g;
  while ((m = litRe.exec(txt))) {
    const s = m[2];
    if (/^https?:/i.test(s) || s.includes('${') || s.includes('<') || s.includes('>')) continue;
    // 裸脚本名（如 run('archive_products.py', ...)）只在测试同目录解析，避免误认数据文件名。
    const bareScript = !/[\\/]/.test(s) && /\.(js|mjs|py|ps1)$/i.test(s);
    if (!bareScript && (!/[\\/]/.test(s) || !/\.(js|mjs|py|ps1|json|md|txt)$/i.test(s))) continue;
    const cands = path.isAbsolute(s)
      ? [s]
      : bareScript
        ? [path.resolve(scriptDir, s)]
        : [path.resolve(wsRoot, s), path.resolve(scriptDir, s), path.resolve(wsRoot, 'publish-pipeline', s)];
    for (const c of cands) for (const p of fileVariants(c)) add(p, `字面量 ${JSON.stringify(s)}`);
  }

  return [...hits.entries()].map(([file, basis]) => ({ file, basis }));
}

// 生成完整映射（自动推导 + 显式登记）。
function buildMap(wsRoot, manifest) {
  const auto = (manifest && manifest.auto) || [];
  const byFile = new Map();
  const unmapped = [];
  for (const name of auto) {
    const refs = deriveTestRefs(wsRoot, name);
    if (!refs.length) unmapped.push(name);
    for (const { file, basis } of refs) {
      if (!byFile.has(file)) byFile.set(file, { tests: new Set(), bases: new Map() });
      const e = byFile.get(file);
      e.tests.add(name);
      if (!e.bases.has(name)) e.bases.set(name, basis);
    }
  }
  const entries = [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([file, e]) => ({
    pattern: file,
    glob: false,
    source: 'inferred',
    tests: [...e.tests].sort(),
    basis: [...e.bases.entries()].map(([t, b]) => `${t}: ${b}`).sort(),
  }));
  const explicit = EXPLICIT.map((x) => ({
    pattern: x.pattern,
    glob: true,
    source: 'explicit',
    tests: [...x.tests].sort(),
    basis: [x.why],
  }));
  const covered = new Set([...entries.flatMap((e) => e.tests), ...explicit.flatMap((e) => e.tests)]);
  return {
    _comment: '文件→auto 测试映射；由 publish-pipeline/scripts/gen_test_impact_map.js 生成，勿手改。',
    autoTests: [...auto].sort(),
    entries: [...entries, ...explicit].sort((a, b) => (a.glob === b.glob ? a.pattern.localeCompare(b.pattern) : (a.glob ? 1 : -1))),
    unmappedTests: auto.filter((n) => !covered.has(n)).sort(),
  };
}

function loadMap(wsRoot) {
  const p = path.join(wsRoot, MAP_REL);
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function mapSignature(map) {
  return JSON.stringify({
    autoTests: map.autoTests,
    entries: map.entries.map((e) => ({ pattern: e.pattern, glob: !!e.glob, source: e.source, tests: e.tests, basis: e.basis })),
  });
}

function checkFresh(wsRoot, manifest) {
  const onDisk = loadMap(wsRoot);
  if (!onDisk) return { ok: false, reason: `映射表缺失：${MAP_REL}（跑 gen_test_impact_map.js 生成）` };
  const built = buildMap(wsRoot, manifest);
  if (mapSignature(onDisk) !== mapSignature(built)) {
    return { ok: false, reason: `映射表已过期（测试依赖变了）：跑 runtime\\node\\node.exe publish-pipeline\\scripts\\gen_test_impact_map.js 重生成` };
  }
  return { ok: true };
}

function isTestScript(p) { return /^publish-pipeline\/scripts\/test[-_].*\.(js|mjs|py|ps1|bat)$/i.test(p); }

// 选出本次该跑的测试。返回 { mode, selected, skipped, changed, notes, fallback }。
// mode: full=回落全量；subset=按映射子集；none=改动全与自动测试无关。
function plan(wsRoot, changedRaw, manifest, mapOverride) {
  const man = manifest || { auto: [], helper: [] };
  const auto = (man.auto || []).slice();
  const map = mapOverride || loadMap(wsRoot);
  const changed = [...new Set((changedRaw || []).map(norm).filter(Boolean))];
  const full = (reason) => ({
    mode: 'full', selected: auto.slice(), skipped: [], changed,
    notes: [], fallback: reason,
  });
  if (!changed.length) return full({ file: '', why: '没有改动文件（无法判定，安全回落）' });
  if (!map || !Array.isArray(map.entries)) return full({ file: '', why: '映射表缺失或损坏（安全回落）' });
  if (!mapOverride) {
    // 映射表过期（测试依赖变了却没重生成）＝选择结果不可信，直接回落全量。
    const built = buildMap(wsRoot, man);
    if (mapSignature(map) !== mapSignature(built)) return full({ file: '', why: '映射表已过期（回落全量，先跑 gen_test_impact_map.js 重生成）' });
  }

  const exact = new Map();
  const globs = [];
  for (const e of map.entries) {
    if (e.glob) globs.push({ re: globToRe(e.pattern), tests: e.tests || [], pattern: e.pattern, basis: e.basis });
    else exact.set(e.pattern, e);
  }
  const helpers = new Map((man.helper || []).map((h) => [h.name, h.usedBy || []]));
  const autoSet = new Set(auto);

  const notes = [];
  const noImpact = [];
  const picked = new Map(); // test -> reason
  for (const file of changed) {
    // ① 文档/产物等已证明无测试依赖的面
    const ni = NO_IMPACT.find((x) => x.re.test(file));
    if (ni) { noImpact.push({ file, why: ni.why }); continue; }
    // ② 公共面：一律全量
    const sh = SHARED.find((x) => x.re.test(file));
    if (sh) return full({ file, why: sh.why });
    // ③ 改动的是 auto 测试自身 ⇒ 必须跑它
    if (autoSet.has(file.replace(/^publish-pipeline\/scripts\//, ''))) {
      const name = file.replace(/^publish-pipeline\/scripts\//, '');
      picked.set(name, '改动的是该测试自身');
      continue;
    }
    // ④ 改动的是 helper ⇒ 跑 require 它的测试
    const base = file.replace(/^publish-pipeline\/scripts\//, '');
    if (helpers.has(base)) {
      const users = helpers.get(base).filter((n) => autoSet.has(n));
      if (!users.length) return full({ file, why: '共享测试夹具改了，但它的使用方不在 auto 桶（无法判定）' });
      for (const u of users) picked.set(u, `${base} 被它 require`);
      continue;
    }
    // ⑤ 其它 test 脚本（manual/via/selfcheck 桶）不归 --run 跑
    if (isTestScript(file)) { noImpact.push({ file, why: '非 auto 桶测试，--run 不跑它' }); continue; }

    // ⑥ 映射命中
    const hit = new Map();
    if (exact.has(file)) for (const t of exact.get(file).tests) hit.set(t, file);
    for (const g of globs) if (g.re.test(file)) for (const t of g.tests) hit.set(t, g.pattern);
    if (hit.size) {
      for (const [t, via] of hit) if (!picked.has(t)) picked.set(t, `${file} ⇒ ${via}`);
      continue;
    }
    // ⑦ 允许面但未登记 / 未知面：拿不准就全量
    if (PER_TEST.test(file)) return full({ file, why: '该文件在受影响映射里没有登记（拿不准就全量）' });
    return full({ file, why: '未知/公共面（未登记，拿不准就全量）' });
  }

  const selected = auto.filter((n) => picked.has(n));
  const skipped = auto.filter((n) => !picked.has(n));
  const mode = selected.length ? 'subset' : 'none';
  for (const n of selected) notes.push({ test: n, why: picked.get(n) });
  return { mode, selected, skipped, changed, notes, fallback: null, noImpact };
}

function writeMap(wsRoot, manifest) {
  const map = buildMap(wsRoot, manifest);
  const p = path.join(wsRoot, MAP_REL);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
  return map;
}

module.exports = {
  MAP_REL, EXPLICIT, NO_IMPACT, SHARED, PER_TEST,
  buildMap, loadMap, checkFresh, plan, writeMap, deriveTestRefs, globToRe,
};
