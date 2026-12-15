#!/usr/bin/env node
/**
 * scripts/who_is_current.js —— 打表：当前生效版本 与 发版单一清单（release-ledger.json）的对应关系。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\who_is_current.js
 *   ... --json      机器可读（不改变退出码语义）
 *
 * 退出码：0＝VERSION.json 与清单最新一条一致且更新包在盘上；1＝不一致/缺件（可直接当门禁）。
 * 清单正本与写入方＝publish-pipeline/scripts/release_ledger.py（发版成功时追加）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..', '..');
const VERSION_FILE = path.join(ROOT, 'publish-pipeline', 'VERSION.json');
const LEDGER_FILE = path.join(ROOT, 'publish-pipeline', 'references', 'release-ledger.json');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function main() {
  const asJson = process.argv.includes('--json');
  let current = null;
  try { current = readJson(VERSION_FILE).version || null; } catch (_) { current = null; }

  let ledger = { entries: [] };
  let ledgerError = null;
  try { ledger = readJson(LEDGER_FILE); } catch (e) { ledgerError = e.message; }
  const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
  const latest = entries.length ? entries[entries.length - 1] : null;
  const matched = latest && latest.version === current ? latest : (entries.find((e) => e.version === current) || null);
  const entry = matched || latest;

  const rows = [];
  const problems = [];
  rows.push(['当前生效版本（VERSION.json）', current || '（读不到）']);
  if (!current) problems.push('VERSION.json 读不到或没有 version 字段');
  if (ledgerError) problems.push('发版清单读不到：' + ledgerError);
  if (!entries.length) problems.push('发版清单为空（没有任何发版记录）');
  if (latest && current && latest.version !== current) {
    problems.push(`VERSION.json=${current} ≠ 清单最新=${latest.version}`);
  }
  if (!entry) {
    rows.push(['对应发版记录', '（无）']);
  } else {
    rows.push(['对应发版记录', entry.version || '?']);
    rows.push(['tag', entry.tag || '?']);
    const pkg = entry.updatePackage;
    if (!pkg) {
      problems.push('记录里没有更新包信息');
      rows.push(['更新包', '（无）']);
    } else {
      const abs = path.isAbsolute(pkg.path) ? pkg.path : path.join(ROOT, pkg.path);
      const exists = fs.existsSync(abs);
      let shaOk = null;
      if (exists && pkg.sha256) {
        try { shaOk = sha256(abs) === pkg.sha256; } catch (_) { shaOk = null; }
      }
      rows.push(['更新包', pkg.name || path.basename(abs)]);
      rows.push(['更新包路径', abs]);
      rows.push(['更新包 sha256', (pkg.sha256 || '?') + (shaOk === false ? '（与盘上不符）' : '')]);
      if (!exists) problems.push('更新包不在盘上：' + abs);
      if (shaOk === false) problems.push('更新包 sha256 与清单不一致：' + abs);
    }
    rows.push(['全量包', entry.fullPackage ? entry.fullPackage.name : '（本次未打）']);
    rows.push(['共享位', entry.shareRoot || '（未发布）']);
    if (entry.sharePackage) {
      rows.push(['共享位包路径', entry.sharePackage]);
      const latestTxt = path.join(entry.shareRoot || '', 'updates', 'LATEST.txt');
      let lat = null;
      try { lat = fs.readFileSync(latestTxt, 'utf8').trim(); } catch (_) {}
      rows.push(['共享位 LATEST', lat || '（读不到）']);
      if (lat && entry.version && lat !== entry.version) {
        problems.push(`共享位 LATEST=${lat} ≠ 记录版本=${entry.version}`);
      }
    }
    rows.push(['记录时间', entry.generatedAt || '?']);
  }

  if (asJson) {
    console.log(JSON.stringify({ current, latest: latest && latest.version, entry, problems }, null, 2));
  } else {
    // 中文按 2 列宽算，否则表头对不齐（打表是给人看的）
    const dispLen = (s) => [...String(s)].reduce((n, ch) => n + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
    const width = Math.max(...rows.map((r) => dispLen(r[0])));
    const pad = (s) => String(s) + ' '.repeat(Math.max(0, width - dispLen(s)));
    console.log('发版现状（当前生效版本 → 包 / tag / 共享位）');
    console.log('-'.repeat(width + 60));
    for (const [k, v] of rows) console.log(pad(k) + '  ' + v);
    if (problems.length) {
      console.log('\n❌ 不一致 ' + problems.length + ' 处：');
      for (const p of problems) console.log('  - ' + p);
    } else {
      console.log('\n✅ VERSION.json、发版清单最新一条、更新包、共享位 LATEST 一致。');
    }
  }
  return problems.length ? 1 : 0;
}

process.exit(main());
