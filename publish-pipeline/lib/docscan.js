'use strict';
// docscan.js —— Node 侧的「按日期找稿」统一入口（对应 Python `scripts/docscan.py`）。
//
// 1101 起 `产物库/文档/` 按 `企业/YYYY-MM/` 分层（规则表 =
// `publish-pipeline/references/products-layout.json`）。按日期/全量扫稿的 Node 脚本
// 若仍 `readdirSync(产物库/文档)` 只看第一层，归档后的稿会静默扫不到——2026-12-02
// `check_toutiao_dup.js` 就因此在示例企业A当天 17 篇里只看到第一层；`sq-pool-index.js` /
// `example_b_pool_index.js` 同型。本模块只做一件事：返回第一层 + 企业/月份 + 企业/批次
// 三层里符合 pattern 的文件绝对路径，排除系统目录与非企业目录。
//
// 用法：
//   const { iterDocMd } = require('../lib/docscan');
//   const files = iterDocMd('*.md');
//   const files2 = iterDocMd('*.md', '/tmp/fixture-doc', { layoutFile: '/tmp/layout.json' });
//
// 设计约束：
//   - 只匹配文件名（pattern 支持 `*` 与精确后缀；当前调用方只用 `*.md`）。
//   - 企业白名单读 `products-layout.json` 的 `enterprises`；不递归 `Agent记忆库/` 等系统目录。
//   - 可按 `includeOps` 纳入 `_运营/<子类>/<月份>/`（报告类脚本用）。
//   - 排序去重，保证同一天多次跑的顺序稳定。

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_DOC = path.join(ROOT, '产物库', '文档');
const DEFAULT_LAYOUT = path.join(ROOT, 'publish-pipeline', 'references', 'products-layout.json');

function readEnterprises(layoutFile) {
  try {
    const j = JSON.parse(fs.readFileSync(layoutFile || DEFAULT_LAYOUT, 'utf8'));
    return Object.keys(j.enterprises || {}).filter((x) => x && !x.startsWith('_'));
  } catch (_) {
    return [];
  }
}

function matches(name, pattern) {
  if (!pattern || pattern === '*') return true;
  if (pattern === '*.md') return /\.md$/i.test(name);
  const re = new RegExp('^' + String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*') + '$', 'i');
  return re.test(name);
}

function listDir(dir, pattern) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
  return entries
    .filter((e) => e.isFile() && matches(e.name, pattern))
    .map((e) => path.join(dir, e.name));
}

function iterDocMd(pattern = '*.md', docDir, opts = {}) {
  const base = path.resolve(docDir || opts.docDir || DEFAULT_DOC);
  if (!fs.existsSync(base)) return [];
  const enterprises = opts.enterprises || readEnterprises(opts.layoutFile);
  const found = new Set(listDir(base, pattern));

  for (const ent of enterprises) {
    const entDir = path.join(base, ent);
    if (!fs.existsSync(entDir)) continue;
    for (const p of listDir(entDir, pattern)) found.add(p);
    let months = [];
    try { months = fs.readdirSync(entDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (_) { months = []; }
    for (const m of months) {
      const mDir = path.join(entDir, m.name);
      for (const p of listDir(mDir, pattern)) found.add(p);
      // 第三层：`<企业>/<月份>/<批次目录>/` 或 `<企业>/_批次/<批次名>/`
      let subs = [];
      try { subs = fs.readdirSync(mDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (_) { subs = []; }
      for (const s of subs) for (const p of listDir(path.join(mDir, s.name), pattern)) found.add(p);
    }
  }

  if (opts.includeOps) {
    const ops = path.join(base, '_运营');
    for (const p of listDir(ops, pattern)) found.add(p);
    let subs = [];
    try { subs = fs.readdirSync(ops, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (_) { subs = []; }
    for (const s of subs) {
      const sDir = path.join(ops, s.name);
      for (const p of listDir(sDir, pattern)) found.add(p);
      let months = [];
      try { months = fs.readdirSync(sDir, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch (_) { months = []; }
      for (const m of months) for (const p of listDir(path.join(sDir, m.name), pattern)) found.add(p);
    }
  }

  return [...found].sort();
}

module.exports = { iterDocMd, readEnterprises, matches, DEFAULT_DOC, DEFAULT_LAYOUT, ROOT };