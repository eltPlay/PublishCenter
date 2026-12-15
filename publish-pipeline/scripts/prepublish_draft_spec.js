#!/usr/bin/env node
// prepublish_draft_spec.js —— 公司机发布前的成稿规格统一预检（2026-12-02）。
//
// 背景：`工具脚本/check_draft_spec.py` 是字数区间/配图/禁用图/零带名/联系方式等散落规则的
// 机器门；此前只在示例企业A 06:00 的 `--ai-note-only` 路径被点名，示例企业D机则因 `工具脚本/` 不在
// 增量包里根本跑不到。本包装器把「公司机承接的企业」逐家跑一遍普通规格门（不是
// `--ai-note-only`），供 daily-plan 的 `sys.draft_spec` 在发布前统一调用。
//
// 边界：
//   - 只覆盖 `publish-pipeline/customers/*.json` 里 socialRunBy=company 或 platformRunBy
//     含 company 的企业；socialRunBy=client 且无 company 平台的客户（如示例企业D）不在本机跑，
//     其部署步骤见 产物库/文档/_运营/运维与方案/2026-12/示例企业D机check_draft_spec部署说明-20261202.md。
//   - 不写任何业务文件；只调用 Python 门禁并汇总退出码。`--date` 默认本机今天。
//   - 退出码：0=全绿或（未加 --enforce 时的）仅报告；1=有不合规且加了 --enforce；2=脚本/环境不可用。
//   - 首轮默认 report-only（不阻断现有生产）；存量短稿修完、用户确认后再在 daily-plan 加 --enforce。
//
// 用法：
//   runtime\node\node.exe publish-pipeline/scripts/prepublish_draft_spec.js --date 20261202
//   ... --enterprises 示例企业A,示例企业E --strict-img
//   ... --enforce   # 有不合规时退 1（默认只报告退 0）
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PY = path.join(ROOT, 'runtime', 'python', 'python.exe');
const GATE = path.join(ROOT, '工具脚本', 'check_draft_spec.py');

function argOf(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const has = (name) => process.argv.includes(name);
function todayLocal() {
  const d = new Date();
  return '' + d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
}
function normDate(s) {
  const raw = String(s || '').trim();
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(raw);
  return m ? m[1] + m[2] + m[3] : null;
}
function companyEnterprises() {
  const dir = path.join(ROOT, 'publish-pipeline', 'customers');
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /\.json$/i.test(f) && !/^_/.test(f)); } catch (_) { return out; }
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (_) { continue; }
    const ent = String(j.enterprise || '');
    if (!ent) continue;
    const company = j.socialRunBy === 'company'
      || Object.values(j.platformRunBy || {}).some((v) => v === 'company');
    if (company) out.push(ent);
  }
  return [...new Set(out)];
}

const date = normDate(argOf('--date', todayLocal()));
if (!date) {
  console.error('[draft-spec] --date 必须是 YYYYMMDD 或 YYYY-MM-DD');
  process.exit(2);
}
const explicit = String(argOf('--enterprises', '') || argOf('--enterprise', '')).trim();
const enterprises = explicit
  ? explicit.split(',').map((s) => s.trim()).filter(Boolean)
  : companyEnterprises();
if (!enterprises.length) {
  console.error('[draft-spec] 没有公司机承接企业可检（customers/*.json 的 socialRunBy/platformRunBy）');
  process.exit(2);
}
if (!fs.existsSync(PY)) {
  console.error('[draft-spec] 找不到 runtime/python/python.exe：' + PY);
  process.exit(2);
}
if (!fs.existsSync(GATE)) {
  console.error('[draft-spec] 找不到 工具脚本/check_draft_spec.py：' + GATE);
  process.exit(2);
}

const rows = [];
for (const ent of enterprises) {
  const args = [GATE, date, '--enterprise', ent];
  if (has('--strict-img')) args.push('--strict-img');
  const r = spawnSync(PY, ['-B', '-X', 'utf8', ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000,
  });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  rows.push({ enterprise: ent, code: r.status, tail: out.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ') });
  if (!has('--json')) {
    console.log(`\n===== ${ent}（exit ${r.status == null ? 'null' : r.status}）=====`);
    if (out) console.log(out);
  }
}

const bad = rows.filter((r) => r.code === 1);
const broken = rows.filter((r) => r.code !== 0 && r.code !== 1);
const enforce = has('--enforce');
if (has('--json')) console.log(JSON.stringify({ date, enforce, rows }, null, 1));
else {
  console.log(`\n[draft-spec] ${date}：检查 ${rows.length} 家；不合规 ${bad.length} 家；执行错误 ${broken.length} 家（${enforce ? 'enforce' : 'report-only'}）`);
  for (const r of bad) console.log(`  ❌ ${r.enterprise}：${r.tail}`);
  for (const r of broken) console.log(`  ⛔ ${r.enterprise}：${r.tail}`);
  if (bad.length && !enforce) console.log('ℹ report-only：不阻断；确认存量修完后再加 --enforce。');
}
if (broken.length) process.exit(2);
process.exit(bad.length && enforce ? 1 : 0);