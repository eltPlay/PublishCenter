#!/usr/bin/env node
/**
 * scripts/check_enterprise_registry.js —— 企业注册「子集一致」门禁（1208）。
 *
 * 企业身份在四个地方各存一份，注册表是权威源；其余三处必须**至少包含**注册表里的每一家。
 * 反向不约束：products-layout 允许登记非 auth 企业（同事的客户、示例企业F的主体、GEO 下游媒体等），
 * 它们的归属写在 products-layout.json 的 `_enterpriseAttribution` 字段里，不得当漂移删掉。
 *   ① publish-pipeline/auth-manager/enterprises.json 的 list（权威源）
 *   ② 同文件的 portOffsets 键集
 *   ③ 企业配图/ 下与企业同名的目录（排除 _ 开头留底/隔离目录）
 *   ④ publish-pipeline/references/products-layout.json 的 enterprises 键集
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\check_enterprise_registry.js
 *   ... --json       机器可读
 *   ... --selftest   夹具证明「子集齐判绿 / 缺项或源缺失判红 / 多项仍绿」
 *
 * 退出码：0＝注册表每家都在其余三处；1＝有缺项或读不到。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return { __error: e.message }; }
}

function imageDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
      .map((d) => d.name);
  } catch (e) { return null; }
}

function compareSubsets(sources) {
  const baseKey = 'registry.list';
  const base = sources[baseKey];
  const reds = [];
  const extras = {};
  if (!Array.isArray(base)) {
    reds.push({ key: baseKey, error: '读不到 enterprises.json 的 list' });
    return { reds, extras };
  }
  const baseSet = new Set(base);
  for (const [key, arr] of Object.entries(sources)) {
    if (key === baseKey) continue;
    if (!Array.isArray(arr)) { reds.push({ key, error: '读不到' }); continue; }
    const set = new Set(arr);
    const missing = base.filter((x) => !set.has(x)).sort();
    const extra = [...new Set(arr.filter((x) => !baseSet.has(x)))].sort();
    if (missing.length) reds.push({ key, missing });
    if (extra.length) extras[key] = extra;
  }
  return { reds, extras };
}

function collect() {
  const entFile = path.join(ROOT, 'publish-pipeline', 'auth-manager', 'enterprises.json');
  const plFile = path.join(ROOT, 'publish-pipeline', 'references', 'products-layout.json');
  const ent = readJson(entFile);
  const pl = readJson(plFile);
  return {
    'registry.list': Array.isArray(ent.list) ? ent.list : null,
    portOffsets: ent.portOffsets && typeof ent.portOffsets === 'object' ? Object.keys(ent.portOffsets) : null,
    '企业配图/': imageDirs(path.join(ROOT, '企业配图')),
    'products-layout.enterprises': pl.enterprises && typeof pl.enterprises === 'object' ? Object.keys(pl.enterprises) : null,
  };
}

function selftest() {
  const base = ['A', 'B', 'C'];
  const cases = [
    { name: '四处一致 → 绿', src: { 'registry.list': base, portOffsets: base, '企业配图/': base, 'products-layout.enterprises': base }, red: 0 },
    { name: '配图目录缺一家 → 红', src: { 'registry.list': base, portOffsets: base, '企业配图/': ['A', 'C'], 'products-layout.enterprises': base }, red: 1 },
    { name: 'portOffsets 多一个键 → 绿（反向不约束）', src: { 'registry.list': base, portOffsets: ['A', 'B', 'C', 'D'], '企业配图/': base, 'products-layout.enterprises': base }, red: 0 },
    { name: 'products-layout 多四家 → 绿（反向不约束）', src: { 'registry.list': base, portOffsets: base, '企业配图/': base, 'products-layout.enterprises': ['A', 'B', 'C', 'X', 'Y', 'Z', 'W'] }, red: 0 },
    { name: 'products-layout 缺一家 → 红', src: { 'registry.list': base, portOffsets: base, '企业配图/': base, 'products-layout.enterprises': ['A', 'B'] }, red: 1 },
    { name: 'products-layout 读不到 → 红', src: { 'registry.list': base, portOffsets: base, '企业配图/': base, 'products-layout.enterprises': null }, red: 1 },
  ];
  let bad = 0;
  for (const c of cases) {
    const got = compareSubsets(c.src).reds.length;
    const ok = got === c.red;
    if (!ok) bad++;
    console.log(`  ${ok ? 'PASS' : 'FAIL'} ${c.name}（期望 ${c.red} 处红，实得 ${got}）`);
  }
  console.log(`\n结果：${cases.length} 例，未达期望 ${bad} 例`);
  return bad ? 1 : 0;
}

function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const sources = collect();
  const { reds, extras } = compareSubsets(sources);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ sources, reds, extras, ok: reds.length === 0 }, null, 2));
    return reds.length ? 1 : 0;
  }
  console.log('企业注册子集一致性（注册表 → 其余三处；反向不约束）：' + (reds.length ? `❌ ${reds.length} 处缺项` : '✅ 全含'));
  for (const [k, v] of Object.entries(sources)) {
    console.log(`  ${k}  ${Array.isArray(v) ? v.length + ' 家' : '（读不到）'}`);
  }
  for (const [k, arr] of Object.entries(extras)) {
    console.log(`  ℹ ${k} 另含未注册 ${arr.length} 家（不判红）：${arr.join('、')}`);
  }
  for (const r of reds) {
    if (r.error) { console.log(`  - ${r.key}：${r.error}`); continue; }
    console.log(`  - ${r.key}：缺 ${r.missing.join('、')}`);
  }
  return reds.length ? 1 : 0;
}

process.exit(main());
