#!/usr/bin/env node
'use strict';
/**
 * check_shunqi_cross_account_titles.js —— 顺企五账号「同日跨账号标题不得撞角度」的机器门。
 *
 * 为什么：示例企业A 1~4 与主企业同属一张营业执照、5 个站点全在东莞，同一天发同题会被平台判重、
 * 也会让客户看到 5 份几乎一样的稿。任务书里原来只有一句散文要求（2-gram >0.55 换角度），
 * 5 个账号并行时人工守不住；这里把它变成可判定的门。
 *
 * 用法：
 *   node scripts/check_shunqi_cross_account_titles.js --date 20261029
 *   node scripts/check_shunqi_cross_account_titles.js --file input/example_a1-1029.json --file input/example_a2-1029.json
 *   node scripts/check_shunqi_cross_account_titles.js --selftest
 * 批次名两种写法都认：完整日期（…20261029…）与 04:30 班正本的 MMDD（example_a-1029-<账号>-sq.json）。
 * 退出码：0=无冲突 / 1=有冲突（点名两个账号与相似度）/ 2=用法或读文件错误 /
 *         3=什么都没扫到（没批次或批次里没顺企标题）—— 1030 前这种情况退 0，属门禁静默失效
 *
 * 判据：标题去标点后取 2-gram，Dice = 2*|交集| / (|A|+|B|)；> 阈值（默认 0.55）判冲突。
 * 只比较**不同账号**的标题；同账号内重复由各平台自己的查重负责。
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_THRESHOLD = 0.55;

function localDateCompact(d = new Date()) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

function normTitle(s) {
  return String(s || '').toLowerCase().replace(/[^\p{Script=Han}a-z0-9]+/gu, '');
}

function bigrams(s) {
  const t = normTitle(s);
  const out = new Set();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
}

function dice(a, b) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const x of A) if (B.has(x)) hit++;
  return (2 * hit) / (A.size + B.size);
}

function readItems(file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  const arr = Array.isArray(j) ? j : (Array.isArray(j.items) ? j.items : [j]);
  return arr
    .filter((it) => it && it.title)
    .filter((it) => !Array.isArray(it.platforms) || it.platforms.includes('shunqi'))
    .map((it) => ({
      account: String(it.enterprise || it.account || it.author || '').trim() || '(未标账号)',
      title: String(it.title).trim(),
      file: path.basename(file),
    }));
}

function findFilesForDate(inputDir, date) {
  const variants = [date, `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`];
  // 批次名有两种写法：完整日期（…20261030…）与 04:30 顺企班正本的 MMDD（example_a-1030-<账号>-sq.json）。
  // 只认前者会让 `--date` 一天都扫不到文件、门禁全程空跑（1030 实测：打印「没有找到」仍退 0）。
  // MMDD 用 [-_]1030[-_] 的整词形态匹配，避免 'example_a-261029-rest.json' 这类日期尾串误命中。
  const mmddToken = new RegExp(`[-_]${date.slice(4)}[-_]`);
  const out = [];
  for (const name of fs.readdirSync(inputDir)) {
    if (!/\.json$/i.test(name)) continue;
    if (!variants.some((v) => name.includes(v)) && !mmddToken.test(name)) continue;
    out.push(path.join(inputDir, name));
  }
  return out.sort();
}

function compare(items, threshold) {
  const conflicts = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (!a.account || !b.account || a.account === b.account) continue;
      const d = dice(a.title, b.title);
      if (d > threshold) conflicts.push({ a, b, score: Number(d.toFixed(3)) });
    }
  }
  return conflicts;
}

function selftest() {
  let pass = 0, total = 0;
  const chk = (name, cond) => { total++; if (cond) pass++; console.log((cond ? '  ok   ' : '  FAIL ') + name); };
  const near = [
    { account: '示例企业A1', title: '东莞厂房装修施工流程五个关键做法' },
    { account: '示例企业A2', title: '东莞厂房装修施工流程的关键做法' },
    { account: '示例企业A3', title: '东莞办公室消防报建怎么办理' },
  ];
  chk('同角度标题判冲突', compare(near, 0.55).length === 1);
  chk('不同角度不误判', compare([near[0], near[2]], 0.55).length === 0);
  chk('同账号不比较（由平台查重负责）',
    compare([{ account: '示例企业A1', title: '同一个标题' }, { account: '示例企业A1', title: '同一个标题' }], 0.55).length === 0);
  chk('Dice 对称且等于 1 对同串', dice('厂房装修流程', '厂房装修流程') === 1);
  chk('短标题不炸（空 2-gram 返回 0）', dice('A', 'B') === 0);
  console.log(`\nselftest ${pass}/${total}`);
  return pass === total ? 0 : 1;
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) return selftest();
  const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
  const threshold = flag('--threshold') ? Number(flag('--threshold')) : DEFAULT_THRESHOLD;
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) throw new Error('--threshold 必须在 (0,1]');
  const files = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--file' && argv[i + 1]) files.push(argv[i + 1]);
  if (!files.length) {
    const date = (flag('--date') || localDateCompact()).replace(/-/g, '');
    const dir = flag('--dir') || path.join(__dirname, '..', 'input');
    if (!fs.existsSync(dir)) throw new Error('找不到批次目录: ' + dir);
    files.push(...findFilesForDate(dir, date));
  }
  if (!files.length) {
    // 退 3 = 什么都没验（1030 前是退 0，属静默失效：门禁全绿但一条标题都没比对）。
    console.log('没有找到可检查的批次 JSON —— 本门什么都没验，判负（退 3）；可用 --file 显式指定');
    return 3;
  }
  const items = [];
  for (const f of files) {
    try { items.push(...readItems(path.resolve(f))); }
    catch (e) { throw new Error('读批次失败 ' + f + ': ' + e.message); }
  }
  const conflicts = compare(items, threshold);
  console.log(`检查 ${items.length} 条（${files.length} 个文件，阈值 ${threshold}）`);
  if (!items.length) {
    // 文件找到了但里面一条 shunqi 标题都没有，同样等于没验。
    console.log('批次里没有任何顺企标题可比对 —— 本门什么都没验，判负（退 3）');
    return 3;
  }
  if (!conflicts.length) { console.log('OK 无跨账号标题冲突'); return 0; }
  for (const c of conflicts) {
    console.log(`CONFLICT ${c.score}  [${c.a.account}] ${c.a.title}  <->  [${c.b.account}] ${c.b.title}`);
  }
  console.log(`共 ${conflicts.length} 对冲突：换角度重写（不要只改几个字），再重跑本门。`);
  return 1;
}

try { process.exit(main()); }
catch (e) { console.error('❌ ' + e.message); process.exit(2); }

module.exports = { dice, compare, normTitle };
