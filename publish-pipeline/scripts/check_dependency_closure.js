#!/usr/bin/env node
/* check_dependency_closure.js —— 「已入库文件依赖未入库文件」门禁（1106 立，selfcheck「1aq」）
 *
 * 起因：HEAD 的 publish-pipeline/scripts/sq_daily_run.js require('../lib/sq-run-lock')，而该 lib
 * 未入库 ⇒ 新机部署／从 git 取件必 MODULE_NOT_FOUND 退 1；外层 wrapper 把 node stderr 丢进 nul，
 * 三哨静默空跑约 1.5 小时才靠人工排查发现（1106 示例企业A机事故）。这类断链的共性是「本机一切正常、
 * git 视角才看得到」——所以必须交给机器每次盯，人不能记得。
 *
 * 覆盖四层（均以「已跟踪文件引用的目标必须也在已跟踪集」为唯一判据）：
 *   A. 已跟踪 .js 的相对 require()（含无扩展名按 .js/.json/index.js 解析）
 *   B. 已跟踪 .ps1/.bat/.cmd 的可执行引用（dot-source / & / -File / node 调用 / call）
 *   C. 已跟踪 .py 的同目录 import（from X import / import X，X 为本目录模块）
 *   D. 门禁清单类：check_first_round_safety.js 的 CHECKS 条目（{ file: '...' }）必须已跟踪
 * 「解析不到目标」不报红（注释与夹具字符串里满是示例 require，1106 实测 16 处全是这类），
 * 只进 INFO 计数；盘上存在但未跟踪＝唯一判红形态。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\check_dependency_closure.js          # 实跑，退 0/1
 *   runtime\node\node.exe publish-pipeline\scripts\check_dependency_closure.js --selftest # 正反夹具
 * 退出码：0=闭合；1=有断链（打印逐条清单）；2=git 不可用或工作区读不出（fail-closed）。
 */
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const WS = path.resolve(__dirname, '..', '..');

/* ---------- 解析核心（纯函数，selftest 直接注入夹具） ---------- */

// 同一份「可执行引用」语法规则，A/B/C/D 四处共用解析结果判定
const SHELL_REF_RULES = [
  { kind: 'dot-source', re: /^\s*\.\s+\(Join-Path\s+\$PSScriptRoot\s+['"]([^'"]+)['"]\)/ },
  { kind: 'dot-source', re: /^\s*\.\s+['"]\$PSScriptRoot[\\/]([^'"]+)['"]/ },
  { kind: 'call-&', re: /&\s+\(Join-Path\s+\$PSScriptRoot\s+['"]([^'"]+)['"]\)/ },
  { kind: 'call-&', re: /&\s+['"]?\$PSScriptRoot[\\/]([^'"]+)['"]?/ },
  { kind: '-File', re: /-File\s+['"]?([^'"\s]+\.(?:ps1|bat|cmd|js))/i },
  { kind: 'node', re: /\bnode(?:\.exe)?\s+['"]?([^'"\s]+\.js)/i },
  { kind: 'shell', re: /^\s*(?:call\s+)?['"]?([^'"\s]+\.(?:bat|cmd|ps1))['"]?/ },
];

function candidatesForRequire(dir, spec) {
  const base = posixJoin(dir, spec);
  return [base, base + '.js', base + '.json', base + '/index.js'];
}
function candidatesForShellRef(dir, spec) {
  let s = spec.replace(/\\/g, '/');
  // 1106：%~dp0 / $PSScriptRoot ＝「本脚本所在目录」，先展开再解析，否则带前缀的路径永远查不到
  //（实测漏网：恢复环境.bat -File "%~dp0runtime\setup-env.ps1" —— setup-env.ps1 未入库却没被报出）
  const here = s.match(/^%~dp0/i) || s.match(/^\$psscriptroot(?=[\/]|$)/i);
  if (here) s = s.slice(here[0].length).replace(/^\//, '');
  const base = posixJoin(dir, s);
  return [s,                       // 引用本身已是仓库相对路径（如 node publish-pipeline\scripts\x.js）
    base, base + '.ps1', base + '.bat', base + '.cmd', base + '.js',
    // 历史脚本常把目标放在 scripts 目录而引用写裸名
    posixJoin('publish-pipeline/scripts', s)];
}
function candidatesForPyImport(dir, name) {
  return [posixJoin(dir, name + '.py'), posixJoin(dir, name, '__init__.py')];
}
function posixJoin(a, b) { return path.posix.join(a, b).replace(/\\/g, '/').replace(/\/+/g, '/'); }

/** 扫一遍给定文件集。files: {rel: content}；sets: {tracked:Set, untracked:Set}（均小写、正斜杠）。 */
function scan(files, sets) {
  const broken = [];
  const info = { requireTotal: 0, shellTotal: 0, pyTotal: 0, gateListTotal: 0, unresolved: 0 };
  const isTracked = (c) => sets.tracked.has(c.toLowerCase());
  const isUntracked = (c) => sets.untracked.has(c.toLowerCase());

  function judge(rel, line, kind, cands, spec) {
    for (const c of cands) if (isTracked(c)) return;
    const unt = cands.find((c) => isUntracked(c));
    if (unt) broken.push({ rel, line, kind, spec, target: unt });
    else info.unresolved++;
  }

  for (const [rel, src] of Object.entries(files)) {
    const dir = path.posix.dirname(rel);
    const lines = src.split(/\r?\n/);

    if (rel.endsWith('.js')) {
      lines.forEach((ln, i) => {
        const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
        let m;
        while ((m = re.exec(ln)) !== null) {
          const spec = m[1];
          if (!/^\.{1,2}\//.test(spec)) continue;   // 裸模块名＝node_modules，不归本门禁
          info.requireTotal++;
          judge(rel, i + 1, 'require', candidatesForRequire(dir, spec), spec);
        }
      });
    }

    if (/\.(ps1|bat|cmd)$/i.test(rel)) {
      lines.forEach((ln, i) => {
        for (const { kind, re } of SHELL_REF_RULES) {
          const m = ln.match(re);
          if (!m) continue;
          info.shellTotal++;
          judge(rel, i + 1, kind, candidatesForShellRef(dir, m[1]), m[1]);
          break;
        }
      });
    }

    if (rel.endsWith('.py')) {
      const seenPy = new Set();
      lines.forEach((ln, i) => {
        const m = ln.match(/^\s*(?:from\s+([A-Za-z_][\w.]*)\s+import|import\s+([A-Za-z_][\w.]*))/);
        if (!m) return;
        const name = (m[1] || m[2]).split('.')[0];
        if (['os', 'sys', 're', 'json', 'pathlib', 'subprocess', 'argparse', 'shutil',
          'tempfile', 'datetime', 'time', 'math', 'random', 'hashlib', 'base64',
          'collections', 'itertools', 'functools', 'typing', 'dataclasses'].includes(name)) return;
        if (seenPy.has(name)) return;   // import X 与 from X import … 同文件重复只算一条
        seenPy.add(name);
        info.pyTotal++;
        judge(rel, i + 1, 'py-import', candidatesForPyImport(dir, name), name);
      });
    }

    if (path.posix.basename(rel) === 'check_first_round_safety.js') {
      const re = /\{\s*file:\s*'([^']+)'/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        const f = m[1].replace(/\\/g, '/');
        info.gateListTotal++;
        if (!isTracked(f)) {
          if (isUntracked(f)) broken.push({ rel, line: 0, kind: 'gate-list', spec: f, target: f });
          else info.unresolved++;
        }
      }
    }
  }
  return { broken, info };
}

/* ---------- 真实运行 ---------- */

function gitList(args) {
  const out = execFileSync('git', ['-C', WS, ...args, '-z'], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
  return out.split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/'));
}

function readTrackedSources(tracked) {
  const files = {};
  for (const rel of tracked) {
    if (!/\.(js|ps1|bat|cmd|py)$/i.test(rel)) continue;
    // 1106 修正：曾限定四个子目录前缀，把**根目录**的已入库脚本（恢复环境.bat、解压整体包.bat）
    // 整批排除在扫描面外——恢复环境.bat 引用的 runtime\setup-env.ps1 未入库就这样漏掉的。
    // 全仓库扫：python 知识点里的工具脚本也在面内，引用本地模块同样适用「已入库→已入库」判据。
    try { files[rel] = fs.readFileSync(path.join(WS, rel), 'utf8'); } catch { /* 读不到的在位由其它门禁管 */ }
  }
  return files;
}

function main() {
  let tracked, untracked;
  try {
    tracked = gitList(['ls-files']);
    // 1106 修正：不能带 --exclude-standard——被 .gitignore 整体忽略的文件（runtime\setup-env.ps1，
    // 被 runtime/* 连带忽略）会从此名单消失，而「已入库文件引用被忽略文件」恰恰是本门禁要抓的形状
    //（恢复环境.bat → runtime\setup-env.ps1 实测漏网）。--others 不带排除＝未跟踪＋被忽略全进名单。
    untracked = gitList(['ls-files', '--others']);
  } catch (e) {
    console.error('[NG] git 不可用或工作区读不出：' + String(e.message).slice(0, 120));
    process.exit(2);
  }
  const sets = {
    tracked: new Set(tracked.map((p) => p.toLowerCase())),
    untracked: new Set(untracked.map((p) => p.toLowerCase())),
  };
  const files = readTrackedSources(tracked);
  const { broken, info } = scan(files, sets);

  console.log(`依赖闭包：require ${info.requireTotal} 处｜shell 引用 ${info.shellTotal} 处｜py import ${info.pyTotal} 条｜门禁清单 ${info.gateListTotal} 项｜解析不到目标 ${info.unresolved} 处（注释/夹具，不计）`);
  if (!broken.length) {
    console.log('[OK] 已入库文件的依赖全部闭合（没有任何可执行引用指向未入库文件）');
    process.exit(0);
  }
  console.log('[NG] 发现 ' + broken.length + ' 处「已入库 → 未入库」断链（新机从 git 取件必炸）：');
  for (const b of broken) {
    console.log(`  ✗ ${b.rel}${b.line ? ':' + b.line : ''} [${b.kind}] ${b.spec}`);
    console.log(`      → ${b.target}（盘上存在但未入库 —— 与 1106 示例企业A sq-run-lock 事故同型）`);
  }
  console.log('修复＝把目标文件同批 git add 提交；提交前可用本脚本复查。');
  process.exit(1);
}

/* ---------- 正反自测：把「能红」的分支逐条逼出来 ---------- */

function selftest() {
  const sets = (tracked, untracked) => ({
    tracked: new Set(tracked.map((p) => p.toLowerCase())),
    untracked: new Set(untracked.map((p) => p.toLowerCase())),
  });
  const cases = [];
  const t = (name, fn) => cases.push([name, fn]);

  t('require 指向未入库文件 → 判红', () => {
    const r = scan({ 'a/b.js': "require('./c')" }, sets(['a/b.js'], ['a/c.js']));
    if (r.broken.length !== 1 || r.broken[0].kind !== 'require') throw new Error(JSON.stringify(r.broken));
  });
  t('require 目标已入库 → 闭合', () => {
    const r = scan({ 'a/b.js': "require('./c')" }, sets(['a/b.js', 'a/c.js'], []));
    if (r.broken.length !== 0) throw new Error('误判');
  });
  t('require 无扩展名按 .js 解析', () => {
    const r = scan({ 'a/b.js': "require('./c')" }, sets(['a/b.js'], ['a/c.js']));
    if (!r.broken.length || r.broken[0].target !== 'a/c.js') throw new Error('未按 .js 解析');
  });
  t('require 解析不到目标 → 只计 INFO 不判红（注释里的示例）', () => {
    const r = scan({ 'a/b.js': "// 用法：require('./ghost')" }, sets(['a/b.js'], []));
    if (r.broken.length !== 0 || r.info.unresolved !== 1) throw new Error(JSON.stringify(r.info));
  });
  t('裸模块名（node_modules）不扫', () => {
    const r = scan({ 'a/b.js': "require('express')" }, sets(['a/b.js'], []));
    if (r.broken.length !== 0 || r.info.requireTotal !== 0) throw new Error('误扫裸模块');
  });
  t('dot-source 指向未入库 ps1 → 判红', () => {
    const r = scan({ 's/w.ps1': ". (Join-Path $PSScriptRoot 'r.ps1')" }, sets(['s/w.ps1'], ['s/r.ps1']));
    if (r.broken.length !== 1 || r.broken[0].kind !== 'dot-source') throw new Error(JSON.stringify(r.broken));
  });
  t('dot-source 目标已入库 → 闭合', () => {
    const r = scan({ 's/w.ps1': ". (Join-Path $PSScriptRoot 'r.ps1')" }, sets(['s/w.ps1', 's/r.ps1'], []));
    if (r.broken.length !== 0) throw new Error('误判');
  });
  t('node 调用指向未入库 js → 判红', () => {
    const r = scan({ 's/w.ps1': 'node publish-pipeline\\scripts\\x.js' }, sets(['s/w.ps1'], ['publish-pipeline/scripts/x.js']));
    if (r.broken.length !== 1) throw new Error(JSON.stringify(r.broken));
  });
  t('py 同目录 import 指向未入库模块 → 判红', () => {
    const r = scan({ 'p/m.py': 'import localmod\nfrom localmod import f' }, sets(['p/m.py'], ['p/localmod.py']));
    if (r.broken.length !== 1) throw new Error(JSON.stringify(r.broken));
  });
  t('py import 目标已入库 → 闭合', () => {
    const r = scan({ 'p/m.py': 'import localmod' }, sets(['p/m.py', 'p/localmod.py'], []));
    if (r.broken.length !== 0) throw new Error('误判');
  });
  t('标准库 import 不扫', () => {
    const r = scan({ 'p/m.py': 'import os\nimport json' }, sets(['p/m.py'], []));
    if (r.broken.length !== 0 || r.info.pyTotal !== 0) throw new Error('误扫标准库');
  });
  t('门禁清单条目未入库 → 判红', () => {
    const src = "const CHECKS = [\n  { file: 'publish-pipeline/scripts/test-x.js', kind: 'x', program: NODE, args: [] },\n];";
    const r = scan({ 'publish-pipeline/scripts/check_first_round_safety.js': src }, sets(['publish-pipeline/scripts/check_first_round_safety.js'], ['publish-pipeline/scripts/test-x.js']));
    if (r.broken.length !== 1 || r.broken[0].kind !== 'gate-list') throw new Error(JSON.stringify(r.broken));
  });
  t('门禁清单条目已入库 → 闭合', () => {
    const src = "const CHECKS = [{ file: 'publish-pipeline/scripts/test-x.js', kind: 'x' }];";
    const r = scan({ 'publish-pipeline/scripts/check_first_round_safety.js': src },
      sets(['publish-pipeline/scripts/check_first_round_safety.js', 'publish-pipeline/scripts/test-x.js'], []));
    if (r.broken.length !== 0) throw new Error('误判');
  });
  t('跨目录相对 require（../lib）解析正确', () => {
    const r = scan({ 'publish-pipeline/scripts/run.js': "require('../lib/lock')" },
      sets(['publish-pipeline/scripts/run.js'], ['publish-pipeline/lib/lock.js']));
    if (r.broken.length !== 1 || r.broken[0].target !== 'publish-pipeline/lib/lock.js') throw new Error(JSON.stringify(r.broken));
  });
  t('%~dp0 展开＝本脚本目录：-File "%~dp0runtime\\x.ps1" 从根目录文件引用 → 命中根下 runtime', () => {
    const r = scan({ 'restore.bat': 'powershell -File "%~dp0runtime\\setup-env.ps1"' },
      sets(['restore.bat'], ['runtime/setup-env.ps1']));
    if (r.broken.length !== 1 || r.broken[0].target !== 'runtime/setup-env.ps1') throw new Error(JSON.stringify(r.broken));
  });
  t('call "%~dp0tools\\deploy.bat"（shell 规则）→ 命中根下 tools 目标', () => {
    const r = scan({ 'go.bat': 'call "%~dp0tools\\deploy.bat"' },
      sets(['go.bat'], ['tools/deploy.bat']));
    if (r.broken.length !== 1 || r.broken[0].target !== 'tools/deploy.bat') throw new Error(JSON.stringify(r.broken));
  });

  let passed = 0;
  const fails = [];
  for (const [name, fn] of cases) {
    try { fn(); passed++; console.log('PASS ' + name); }
    catch (e) { fails.push(name); console.log('FAIL ' + name + ' —— ' + e.message); }
  }
  console.log(`dependency-closure selftest: ${passed}/${cases.length} passed; fixtures only, no git`);
  process.exit(fails.length ? 1 : 0);
}

if (process.argv.includes('--selftest')) selftest();
else main();
