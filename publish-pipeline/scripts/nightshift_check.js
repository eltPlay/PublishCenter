#!/usr/bin/env node
/**
 * nightshift_check.js —— 两段式的「夜班交班」闸：早班开跑前唯一要读的东西。
 *
 * 为什么需要：
 *   改成「夜班 00:05 只写 / 早班 05:00 只发」之后，早班没有自己的稿可写，
 *   它全部的进料都来自夜班交接清单 `publish-pipeline\out\nightshift-<YYYYMMDD>.json`。
 *   清单不在、日期不是今天、或某项标着 READY 但文件其实不存在 ⇒ 早班就该停，
 *   而不是「看着空目录凭记忆写一版」——那就是伪造成功的开始。
 *
 * 用法：
 *   node publish-pipeline\scripts\nightshift_check.js [YYYYMMDD] [--json]
 *   node publish-pipeline\scripts\nightshift_check.js --selftest
 *
 * 退出码（早班书按这三档处置）：
 *   0 = 清单齐、可发（至少一项 READY，且所有 READY 项路径存在）
 *   1 = 清单缺失 / 不可解析 / targetDate 不是给定日期 / 一项 READY 都没有 ⇒ 早班整份不做
 *   2 = 可发但有 MISSING 项（或 READY 项路径不存在）⇒ 早班照跑，缺的节跳过并在报告点名
 *
 * 注意：本脚本**只核「在不在」**，不核篇数与内容；篇数由早班按清单的 expect 自己核。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const OUT_DIR = path.join(ROOT, 'publish-pipeline', 'out');

const out = (s) => { try { console.log(s); } catch { console.log(String(s)); } };
function localToday(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// 20261119 / 2026-11-19 都收，统一成 2026-11-19
function normDate(s) {
  const t = String(s || '').trim().replace(/[-/]/g, '');
  if (!/^\d{8}$/.test(t)) return null;
  return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
}
const fileOf = (date, outDir = OUT_DIR) => path.join(outDir, `nightshift-${date.replace(/-/g, '')}.json`);
const resolve = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));

function check(dateArg, asJson, outDir = OUT_DIR) {
  const date = normDate(dateArg) || localToday();
  const file = fileOf(date, outDir);
  if (!fs.existsSync(file)) {
    out(`NIGHTSHIFT MISSING 清单不存在：${path.relative(ROOT, file)}（早班不做）`);
    return 1;
  }
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    out(`NIGHTSHIFT BAD 清单解析失败：${e.message}（早班不做）`);
    return 1;
  }
  if (normDate(data.targetDate) !== date) {
    out(`NIGHTSHIFT BAD targetDate=${data.targetDate || '(空)'}，期望 ${date}（早班不做）`);
    return 1;
  }
  const items = Array.isArray(data.items) ? data.items : [];
  if (!items.length) {
    out('NIGHTSHIFT BAD 清单里没有任何 items（早班不做）');
    return 1;
  }
  const ready = [], missing = [], broken = [];
  for (const it of items) {
    const key = it && it.key ? it.key : '(无 key)';
    if (!it || it.status !== 'READY') { missing.push(it); continue; }
    if (!it.path) { broken.push({ key, why: 'READY 但没有 path' }); continue; }
    if (!fs.existsSync(resolve(it.path))) { broken.push({ key, why: `READY 但文件不存在：${it.path}` }); continue; }
    ready.push(it);
  }
  if (asJson) {
    out(JSON.stringify({ date, file: path.relative(ROOT, file), ready: ready.map((i) => i.key), missing: missing.map((i) => i && i.key), broken }, null, 2));
  } else {
    out(`NIGHTSHIFT date=${date} READY=${ready.length} MISSING=${missing.length} BROKEN=${broken.length}`);
    for (const it of ready) out(`  ✅ ${it.key}  expect=${it.expect == null ? '?' : it.expect}  ${it.path}`);
    for (const it of missing) out(`  ⏭ ${it && it.key ? it.key : '(无 key)'}  ${(it && it.why) || '未产出'}`);
    for (const b of broken) out(`  ❌ ${b.key}  ${b.why}`);
  }
  if (!ready.length) {
    out('NIGHTSHIFT BAD 一项 READY 都没有（早班不做）');
    return 1;
  }
  return missing.length || broken.length ? 2 : 0;
}

function selftest() {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nsc-'));
  const date = '2026-11-19';
  const f = path.join(root, 'nightshift-20261119.json');
  const ok = path.join(root, 'ok.json');
  fs.writeFileSync(ok, '{}');
  const write = (o) => fs.writeFileSync(f, JSON.stringify(o));
  const run = (arg) => check(arg, true, root);     // 静音：--json 只吐一行 JSON
  const cases = [];
  cases.push(['清单不存在', run('20261119') === 1]);
  write({ targetDate: '2026-11-18', items: [{ key: 'a', path: ok, expect: 1, status: 'READY' }] });
  cases.push(['targetDate 不符', run('20261119') === 1]);
  write({ targetDate: date, items: [] });
  cases.push(['items 空', run('20261119') === 1]);
  write({ targetDate: date, items: [{ key: 'a', path: ok, expect: 1, status: 'READY' }] });
  cases.push(['全 READY', run('20261119') === 0]);
  write({ targetDate: date, items: [{ key: 'a', path: ok, expect: 1, status: 'READY' }, { key: 'b', status: 'MISSING', why: 'x' }] });
  cases.push(['有 MISSING', run('20261119') === 2]);
  write({ targetDate: date, items: [{ key: 'a', path: path.join(root, 'nope.json'), expect: 1, status: 'READY' }] });
  cases.push(['唯一的 READY 文件缺失＝无可发项', run('20261119') === 1]);
  write({ targetDate: date, items: [{ key: 'a', path: ok, expect: 1, status: 'READY' }, { key: 'b', path: path.join(root, 'nope.json'), expect: 1, status: 'READY' }] });
  cases.push(['一项好一项坏＝可发但缺项', run('20261119') === 2]);
  write({ targetDate: date, items: [{ key: 'a', status: 'MISSING' }] });
  cases.push(['全 MISSING', run('20261119') === 1]);
  write({ targetDate: date, items: [{ key: 'a', status: 'READY' }, { key: 'b', path: ok, status: 'READY' }] });
  cases.push(['一项 READY 无 path + 一项好', run('20261119') === 2]);
  fs.rmSync(root, { recursive: true, force: true });
  let bad = 0;
  for (const [name, okv] of cases) { out(`${okv ? 'PASS' : 'FAIL'}  ${name}`); if (!okv) bad++; }
  out(`selftest ${cases.length - bad}/${cases.length}`);
  return bad ? 1 : 0;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) process.exit(selftest());
  const asJson = argv.includes('--json');
  const pos = argv.filter((a) => !a.startsWith('--'));
  process.exit(check(pos[0], asJson));
}
module.exports = { check, normDate, fileOf };