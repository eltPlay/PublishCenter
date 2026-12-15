#!/usr/bin/env node
'use strict';
// check_large_files.js —— 「新增大文件 >5MB」告警（1214 建）
//
// 为什么要有：1214 盘点发现 41 个受控文件 >1MB、共 228MB，其中两个 33MB HubWorker zip
//   已从 git 移出（磁盘留在 _archive/large-artifacts-20261214/）。仓库要保持可 clone、
//   可备份，新增 >5MB 的受控文件必须显式登记理由，而不是静默进库。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check_large_files.js
//       告警模式（默认，退 0）：列受控 >5MB 文件；不在基线里的标「新增」。
//   ... --strict          新增 >5MB 时退 1（发版/巡检用）
//   ... --update-baseline 把当前快照写回基线（新增大文件经确认后跑一次）
//   ... --threshold-mb N  改阈值（默认 5）
//   ... --selftest        纯函数自测（新增/基线失效两路）
//
// 基线正本：publish-pipeline/references/large-files-baseline.json（入 git）。
// 只看 git 跟踪文件；runtime/、chrome-win64/、node_modules/、企业配图/ 等未跟踪件不在扫描面。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const BASELINE = path.join(WS, 'publish-pipeline', 'references', 'large-files-baseline.json');

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
function has(name) { return process.argv.includes(name); }

function trackedFiles() {
  const out = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z'], { cwd: WS, encoding: 'buffer' });
  return out.toString('utf8').split('\0').filter(Boolean);
}

function loadBaseline(file) {
  if (!fs.existsSync(file)) return { files: [] };
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { files: Array.isArray(d.files) ? d.files : [] };
}

function collect(thresholdBytes) {
  const rows = [];
  for (const rel of trackedFiles()) {
    let st;
    try { st = fs.statSync(path.join(WS, rel)); } catch (e) { continue; }
    if (st.size > thresholdBytes) rows.push({ path: rel, size: st.size });
  }
  rows.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
  return rows;
}

function baselinePaths(baseline) {
  const set = new Set();
  for (const x of baseline.files) {
    if (typeof x === 'string') set.add(x);
    else if (x && x.path) set.add(x.path);
  }
  return set;
}

// 纯函数：当前大文件 vs 基线 → { added, stale }
function diffLarge(current, baseline) {
  const base = baselinePaths(baseline);
  const cur = new Set(current.map((x) => x.path));
  const added = current.filter((x) => !base.has(x.path));
  const stale = [...base].filter((p) => !cur.has(p));
  return { added, stale };
}

function writeBaseline(current, thresholdMb) {
  const data = {
    updated: new Date().toISOString().slice(0, 10),
    thresholdMB: thresholdMb,
    note: '受控文件 > 阈值时的显式基线；新增项必须跑 --update-baseline 并在提交信息里写明为什么必须入库。',
    files: current.map((x) => ({ path: x.path, size: x.size })),
  };
  fs.writeFileSync(BASELINE, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function fmt(n) { return (n / 1024 / 1024).toFixed(1) + 'MB'; }

function selftest() {
  let fail = 0;
  const check = (label, cond) => { console.log((cond ? '  [OK] ' : '  [XX] ') + label); if (!cond) fail += 1; };
  const current = [
    { path: 'a/big.bin', size: 10 },
    { path: 'b/new.bin', size: 6 },
  ];
  const baseline = { files: [{ path: 'a/big.bin', size: 10 }, { path: 'c/small.bin', size: 4 }] };
  const d = diffLarge(current, baseline);
  check('新增能红', d.added.length === 1 && d.added[0].path === 'b/new.bin');
  check('基线失效能报', d.stale.length === 1 && d.stale[0] === 'c/small.bin');
  const d2 = diffLarge(current, { files: current.map((x) => ({ path: x.path, size: x.size })) });
  check('基线齐全不报新增', d2.added.length === 0);
  console.log(fail ? `SELFTEST FAIL ${fail}` : 'SELFTEST PASS');
  return fail ? 1 : 0;
}

function main() {
  if (has('--selftest')) return selftest();
  const thresholdMb = Number(arg('--threshold-mb', '5'));
  if (!Number.isFinite(thresholdMb) || thresholdMb <= 0) throw new Error('--threshold-mb 必须是正数');
  const thresholdBytes = thresholdMb * 1024 * 1024;
  const current = collect(thresholdBytes);
  if (has('--update-baseline')) {
    writeBaseline(current, thresholdMb);
    console.log(`基线已更新：${current.length} 个受控 >${thresholdMb}MB 文件 → ${BASELINE}`);
    for (const x of current) console.log(`  ${fmt(x.size)}  ${x.path}`);
    return 0;
  }
  const baseline = loadBaseline(BASELINE);
  const { added, stale } = diffLarge(current, baseline);
  console.log(`大文件检查（阈值 ${thresholdMb}MB）：受控 >${thresholdMb}MB ${current.length} 个；新增 ${added.length}；基线失效 ${stale.length}`);
  for (const x of current) {
    const mark = added.some((a) => a.path === x.path) ? '  [新增]' : '';
    console.log(`  ${fmt(x.size)}  ${x.path}${mark}`);
  }
  for (const p of stale) console.log(`  [基线失效] ${p}（已不在 >${thresholdMb}MB 清单里；可从基线删除）`);
  if (added.length && has('--strict')) {
    console.error(`✗ 新增 ${added.length} 个 >${thresholdMb}MB 受控文件；确认必须入库后跑 --update-baseline 并写明理由。`);
    return 1;
  }
  if (added.length) console.error(`⚠ 新增 ${added.length} 个 >${thresholdMb}MB 受控文件（告警模式，未判负）。`);
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  console.error('check_large_files: ' + (e && e.message ? e.message : e));
  process.exitCode = 2;
}
