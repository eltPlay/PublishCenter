#!/usr/bin/env node
// check_dirty_age.js — 列出「改了很久还没提交」的代码/规则文件（只报，不提交）。
//
// 为什么要有它（1029 立）：
//   提交是会话自己的收尾动作（wrapup 明确不自动提交：多会话共用一棵工作树，自动 add 会把
//   别人的半成品带走）。会话被切走 / 上下文压缩 / 任务改派时，这一步就会静默消失——
//   1028 的 enterprises.json 悬空 44 分钟，直接把 9876 所有接口打成 500。
//   本脚本把「脏了多久」变成可读的数字：selfcheck 1c、wrapup [1] 与 00:00 整理任务据此报黄/报红。
//
// 判据与 gen_release.CODE_PATHSPEC 同源（那边改了记得同步这里）：
//   代码/规则 = publish-pipeline/**（除运行态数据）、runtime/**、工具脚本/**、规范/**、
//   .workbuddy/skills/**、.workbuddy/zcode-backup/automations/**、AGENTS.md
//   其余（产物库/知识库/企业配图/临时文件/progress 台账等）算数据，不参与判龄。
//
//   1031 补 `--include-products`：数据类此前整类沉默，结果是「产物库 2166 个文件在库里，却从没人
//   知道哪个产物三天没提交」。该开关只**加一段流水账**（默认 24h 阈值），不进 --strict 判负——
//   生成物天天变，判红只会逼人忽略红灯。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\check_dirty_age.js            # 人读，阈值 2h
//   ... --json                                                                   # 机器读
//   ... --hours 6 --strict                                                       # 超 6h 退出码 2
//   ... --include-products [--product-hours 24]                                  # 连产物/数据一起按年龄列出（只报不判负）
//   ... --all                                                                    # 只加一句「另有 N 个数据改动不计」
//   ... --root <另一个仓库>                                                       # 测试/夹具用

'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CODE_PREFIXES = [
  'publish-pipeline/',
  'runtime/',
  '工具脚本/',
  '规范/',
  '.workbuddy/skills/',
  '.workbuddy/zcode-backup/automations/',
];
const CODE_FILES = new Set(['AGENTS.md']);
const DATA_PREFIXES = [
  '产物库/',
  '知识库/',
  '企业配图/',
  '临时文件/',
  '_archive/',
  'publish-pipeline/out/',
  'publish-pipeline/input/',
  'publish-pipeline/profiles/',
  'publish-pipeline/auth-state/',
];
const DATA_FILES = new Set([
  'website_progress.json',
  'publish-pipeline/progress.json',
  'publish-pipeline/daily-run-log.json',
  'publish-pipeline/example_b-batch-ledger.json',
]);

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = (name) => process.argv.includes(name);

function gitBin() {
  return process.env.WB_GIT || 'git';
}

function repoRoot() {
  const explicit = arg('--root', '');
  if (explicit) return path.resolve(explicit);
  return path.resolve(__dirname, '..', '..');
}

function parseStatus(root) {
  const out = execFileSync(gitBin(), ['-C', root, 'status', '--porcelain=v1', '-z'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const tokens = out.split('\0').filter((x) => x.length);
  const rows = [];
  for (let i = 0; i < tokens.length; i++) {
    const it = tokens[i];
    const st = it.slice(0, 2);
    const rel = it.slice(3).replace(/\\/g, '/');
    if (st[0] === 'R' || st[0] === 'C') i++; // 下一段是改名源路径，没有状态前缀
    rows.push({ status: st.trim() || st, path: rel });
  }
  return rows;
}

function isCode(rel) {
  if (CODE_FILES.has(rel)) return true;
  for (const d of DATA_PREFIXES) if (rel.startsWith(d)) return false;
  if (DATA_FILES.has(rel)) return false;
  for (const d of CODE_PREFIXES) if (rel.startsWith(d)) return true;
  return false;
}

function ageHours(root, rel) {
  try {
    const st = fs.statSync(path.join(root, rel));
    return (Date.now() - st.mtimeMs) / 3600000;
  } catch (_) {
    return null; // 已删除/无法 stat：年龄未知
  }
}

function main() {
  const root = repoRoot();
  const hours = Number(arg('--hours', '2'));
  const strict = has('--strict');
  const json = has('--json');
  const all = has('--all');
  const includeProducts = has('--include-products');
  const productHours = Number(arg('--product-hours', '24'));

  let rows;
  try {
    rows = parseStatus(root);
  } catch (e) {
    console.error('无法读取 git status（工作空间不是 git 仓库？）: ' + (e.message || e));
    process.exit(3);
  }

  const code = [];
  const products = [];
  let dataCount = 0;
  for (const r of rows) {
    if (!isCode(r.path)) {
      dataCount++;
      if (includeProducts) products.push({ path: r.path, status: r.status, ageHours: ageHours(root, r.path) });
      continue;
    }
    code.push({ path: r.path, status: r.status, ageHours: ageHours(root, r.path) });
  }
  code.sort((a, b) => (b.ageHours == null ? -1 : b.ageHours) - (a.ageHours == null ? -1 : a.ageHours));
  products.sort((a, b) => (b.ageHours == null ? -1 : b.ageHours) - (a.ageHours == null ? -1 : a.ageHours));
  const known = code.filter((c) => c.ageHours != null);
  const oldestHours = known.length ? known[0].ageHours : 0;
  const over = known.filter((c) => c.ageHours >= hours);
  const productsOver = products.filter((p) => p.ageHours != null && p.ageHours >= productHours);

  const result = {
    root, thresholdHours: hours, code, dataCount,
    codeCount: code.length, oldestHours, overCount: over.length, over,
  };
  if (includeProducts) {
    result.productThresholdHours = productHours;
    result.products = products;
    result.productOverCount = productsOver.length;
  }

  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    if (!code.length) {
      console.log('✅ 没有未提交的代码/规则文件' + (dataCount ? `（另有 ${dataCount} 个数据/文档改动${includeProducts ? '' : '，不计'}）` : ''));
    } else {
      console.log(`未提交的代码/规则文件 ${code.length} 个（阈值 ${hours.toFixed(1)}h）：`);
      for (const c of code) {
        const age = c.ageHours == null ? '  ?  ' : c.ageHours.toFixed(1).padStart(5) + 'h';
        console.log(`  [${age}] ${c.status.padEnd(2)} ${c.path}`);
      }
      console.log(`最老 ${oldestHours.toFixed(1)}h；超阈值 ${over.length} 个` + (dataCount && !includeProducts ? `；另有 ${dataCount} 个数据/文档改动不计` : ''));
    }
    if (includeProducts) {
      if (!products.length) {
        console.log('✅ 没有未提交的产物/数据改动');
      } else {
        const shown = productsOver.length ? productsOver : products.slice(0, 5);
        console.log(`未提交的产物/数据 ${products.length} 个（超 ${productHours}h 的 ${productsOver.length} 个；只报不判负，别为清零去提别人的活）：`);
        for (const p of shown.slice(0, 15)) {
          const age = p.ageHours == null ? '  ?  ' : p.ageHours.toFixed(1).padStart(5) + 'h';
          console.log(`  [${age}] ${p.status.padEnd(2)} ${p.path}`);
        }
        if (shown.length > 15) console.log(`  …另有 ${shown.length - 15} 个`);
        const oldestP = products.find((p) => p.ageHours != null);
        if (oldestP) console.log(`产物最老 ${oldestP.ageHours.toFixed(1)}h`);
      }
    } else if (all && dataCount) {
      console.log(`（--all：数据/文档 ${dataCount} 个未列明细；要看明细加 --include-products）`);
    }
  }

  if (strict && over.length) process.exit(2);
  process.exit(0);
}

if (require.main === module) main();
module.exports = { isCode, parseStatus, ageHours, DATA_FILES, CODE_FILES };
