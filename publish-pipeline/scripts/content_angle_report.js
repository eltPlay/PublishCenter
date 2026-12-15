#!/usr/bin/env node
// content_angle_report.js —— 示例企业B「按角度」日更计数与告警（1202 起，只报告不硬拦）。
//
// 背景：1201 起示例企业B 40 篇/日，但 12-02 实测这 40 篇全部来自 12 个「原题」（改写稿里
// `原题：…` 行；可理解为 12 个角度）。没有角度库存看板时，扩量只会把同一角度反复改写。
// 本脚本读当天载荷 + 改写稿，按原题分组计数；超过 `references/content-angle-limits.json`
// 的 maxPerDay 只打印告警并给 JSON，不阻断发布（用户 1202 定：先告警/报告）。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\content_angle_report.js
//   ... --batch 临时文件\_backend_batch_示例企业B\batch1202.json --rewrite-md 产物库\文档\...\示例企业B-媒体改写-20261202.md
//   ... --json
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DEF_BATCH_DIR = path.join(ROOT, '临时文件', '_backend_batch_示例企业B');
const CONFIG = path.join(ROOT, 'publish-pipeline', 'references', 'content-angle-limits.json');

function argOf(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const has = (name) => process.argv.includes(name);
function todayLocal() {
  const d = new Date();
  return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}
function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/'); }

function newestBatch() {
  if (!fs.existsSync(DEF_BATCH_DIR)) return null;
  const files = fs.readdirSync(DEF_BATCH_DIR)
    .filter((f) => /^batch\d+\.json$/.test(f))
    .map((f) => path.join(DEF_BATCH_DIR, f))
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return files[0] || null;
}
function defaultRewrite(date) {
  const d = date || todayLocal();
  const month = d.slice(0, 4) + '-' + d.slice(4, 6);
  const cands = [
    path.join(ROOT, '产物库', '文档', '示例企业B', month, `示例企业B-媒体改写-${d}.md`),
    path.join(ROOT, '产物库', '文档', `示例企业B-媒体改写-${d}.md`),
  ];
  return cands.find((p) => fs.existsSync(p)) || null;
}
function parseRewriteAngles(md) {
  const text = fs.readFileSync(md, 'utf8');
  const map = new Map();
  const re = /^##\s+(\d+)\.\s+.*$/gm;
  const hits = [];
  let m;
  while ((m = re.exec(text))) hits.push({ idx: Number(m[1]), start: m.index, end: m.index + m[0].length });
  for (let i = 0; i < hits.length; i++) {
    const body = text.slice(hits[i].end, i + 1 < hits.length ? hits[i + 1].start : text.length);
    const om = /^原题：(.+)$/m.exec(body);
    if (om) map.set(hits[i].idx, om[1].trim());
  }
  return map;
}
function loadConfig() {
  const j = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  return j;
}

const date = argOf('--date', todayLocal());
const batch = argOf('--batch', '') || newestBatch();
const rewrite = argOf('--rewrite-md', '') || defaultRewrite(date);
if (!batch || !fs.existsSync(batch)) {
  console.error('[angle] 找不到载荷：' + (batch || '(空)'));
  process.exit(2);
}
const cfg = loadConfig();
const enterprise = argOf('--enterprise', '示例企业B');
const entCfg = (cfg.enterprises || {})[enterprise] || {};
const enabled = (entCfg.enabled !== undefined ? entCfg.enabled : cfg.enabled) !== false;
const max = Number(entCfg.maxPerDay || cfg.defaultMaxPerDay || 4);
const rewriteMap = rewrite && fs.existsSync(rewrite) ? parseRewriteAngles(rewrite) : new Map();

let items;
try { items = JSON.parse(fs.readFileSync(batch, 'utf8')); } catch (e) {
  console.error('[angle] 载荷不是 JSON：' + e.message);
  process.exit(2);
}
if (!Array.isArray(items)) {
  console.error('[angle] 载荷不是数组');
  process.exit(2);
}

const rows = [];
const counts = new Map();
let unmapped = 0;
for (let i = 0; i < items.length; i++) {
  const it = items[i] || {};
  const idx = Number(it.index || i + 1);
  let angle = rewriteMap.get(idx) || it.angle || it.angleId || '';
  if (!angle) { angle = '(未映射)'; unmapped++; }
  rows.push({ index: idx, angle, title: String(it.title || '') });
  counts.set(angle, (counts.get(angle) || 0) + 1);
}
const over = [...counts.entries()].filter(([, n]) => n > max).map(([angle, n]) => ({ angle, count: n, max }));
const result = {
  date, enterprise, batch: rel(batch), rewrite_md: rewrite ? rel(rewrite) : null,
  enabled, max_per_angle: max, total: items.length,
  angles: counts.size, unmapped, counts: [...counts.entries()].map(([angle, count]) => ({ angle, count })).sort((a, b) => b.count - a.count),
  over,
};
if (has('--json')) {
  console.log(JSON.stringify(result, null, 1));
} else {
  console.log(`[angle] ${date} ${enterprise}：${items.length} 篇 / ${counts.size} 个角度 / 未映射 ${unmapped} / 上限 ${max} 篇/角度`);
  for (const [angle, n] of [...counts.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${n > max ? '⚠' : '·'} ${n} 篇  ${angle}`);
  }
  if (over.length) {
    console.log(`\n⚠ ${over.length} 个角度超过 ${max} 篇：` + over.map((x) => `${x.angle}=${x.count}`).join(' / '));
    console.log('  只告警不硬拦（1202 用户定）；请人工决定换角度、换库存或维持。');
  } else {
    console.log('\n✅ 没有角度超过配置上限。');
  }
  if (unmapped) console.log('  ⚠ 有篇目无法从改写稿/字段映射到角度；检查 --rewrite-md 或载荷 angle 字段。');
}
process.exit(0);