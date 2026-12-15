#!/usr/bin/env node
// check_shunqi_we_ni.js —— 顺企批次「我们/你」与内部口径句门（1123 定）
//
// 为什么：1123 全量 210 篇有 84 篇「我们」「你」不足 5 处（示例企业A1 46、示例企业A3 32、示例企业A 6），
//   另有 2 篇「特别说明」写成「本篇为存量内容改写…」这种内部口径，读者可见。
//   外壳口径早就写在任务书里（各 ≥5 处），但门禁不拦＝生成侧默认会漏；这里做成成批前机器门。
//
// 用法：
//   node publish-pipeline/scripts/check_shunqi_we_ni.js --date 20261123
//   node ... --date 20261123 --ent a1 --json
//   node ... --file publish-pipeline/input/example_a-1123-示例企业A1-sq.json
//   --min 5   每个词的至少出现次数（默认 5）
// 判据：正文（content/html/markdown 去 HTML 标签）里「我们」「你」各 >= min；
//   「特别说明」整段命中 存量内容改写/本篇为存量/正文事实与数字未作改动/内部口径/本文为改写 => 违规。
// 退出码：0=全过 / 1=有违规 / 2=参数或读文件错误 / 3=没扫到批次
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const INPUT = path.join(ROOT, 'publish-pipeline', 'input');
const ENT = { net: '示例企业A', a1: '示例企业A1', a2: '示例企业A2', a3: '示例企业A3', a4: '示例企业A4' };

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : def;
}
const dateRaw = String(arg('date', '')).trim();
const date = dateRaw.replace(/-/g, '');
const entArg = String(arg('ent', 'all')).toLowerCase();
const min = Number(arg('min', '5'));
const asJson = process.argv.includes('--json');
const fileArg = arg('file', '');
const outArg = String(arg('out', '')).trim();

if ((!date || !/^\d{8}$/.test(date)) && !fileArg) {
  console.error('USAGE: node check_shunqi_we_ni.js --date YYYYMMDD [--ent net|a1|a3|all] [--min 5] [--json [--out <file>]]');
  process.exit(2);
}
if (!Number.isFinite(min) || min < 0) {
  console.error('--min 必须是非负整数');
  process.exit(2);
}
const wantEnts = entArg === 'all' ? Object.values(ENT) : [ENT[entArg] || entArg];
const mmdd = date.slice(4);

let files = [];
if (fileArg) files = [path.resolve(fileArg)];
else {
  if (!fs.existsSync(INPUT)) { console.error('input 目录不存在: ' + INPUT); process.exit(2); }
  files = fs.readdirSync(INPUT)
    .filter((n) => new RegExp('^example_a-' + mmdd + '-.+-sq\\.json$').test(n))
    .map((n) => path.join(INPUT, n));
}
if (!files.length) { console.log('NO-BATCH date=' + (date || fileArg)); process.exit(3); }

function entOfFile(file) {
  const m = path.basename(file).match(/^example_a-\d{4}-(.+)-sq\.json$/);
  return m ? m[1] : '';
}
function plainOf(it) {
  const raw = String(it.content || it.html || it.markdown || '');
  return raw
    .replace(/<!--[^>]*-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function countOf(text, word) {
  if (!text) return 0;
  let n = 0, i = 0;
  while ((i = text.indexOf(word, i)) >= 0) { n++; i += word.length; }
  return n;
}
const BAD_NOTE = [
  ['存量内容改写', /存量内容改写/],
  ['本篇为存量', /本篇为存量/],
  ['正文事实与数字未作改动', /正文事实与数字未作改动/],
  ['内部口径', /内部口径/],
  ['本文为改写', /本文为改写/],
];

const accounts = [];
for (const file of files) {
  const ent = entOfFile(file);
  if (wantEnts.length && !wantEnts.includes(ent)) continue;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const items = Array.isArray(raw) ? raw : (raw.items || []);
  if (!items.length) continue;
  const fails = [];
  let weOk = 0, niOk = 0;
  items.forEach((it, idx) => {
    const text = plainOf(it);
    const we = countOf(text, '我们');
    const ni = countOf(text, '你');
    if (we >= min) weOk++;
    if (ni >= min) niOk++;
    // 只扫「特别说明」那一段：正文里正常讨论「内部口径/改写」不算泄漏（1123 误报修正）
    const noteMatch = text.match(/特别说明[\s\S]{0,800}/);
    const note = noteMatch ? noteMatch[0] : '';
    const notes = BAD_NOTE.filter(([, re]) => re.test(note)).map(([label]) => label);
    if (we < min || ni < min || notes.length) {
      fails.push({
        id: it.id || ('#' + (idx + 1)),
        title: String(it.title || '').slice(0, 48),
        we, ni, notes,
      });
    }
  });
  accounts.push({ ent, file: path.basename(file), items: items.length, weOk, niOk, fails });
}

if (!accounts.length) { console.log('NO-BATCH 匹配到文件但没有目标账号的条目'); process.exit(3); }
const failCount = accounts.reduce((n, a) => n + a.fails.length, 0);
if (asJson) {
  const text = JSON.stringify({ date, min, accounts, failCount }, null, 1);
  if (outArg) fs.writeFileSync(outArg, text, 'utf8');
  console.log(text);
} else {
  for (const a of accounts) {
    console.log(`WENI ${a.ent} items=${a.items} 我们>=${min}=${a.weOk}/${a.items} 你>=${min}=${a.niOk}/${a.items} fail=${a.fails.length}${a.fails.length ? ' [FAIL]' : ' [OK]'}`);
    for (const f of a.fails.slice(0, 6)) {
      console.log(`  FAIL ${f.id} 我们=${f.we} 你=${f.ni}${f.notes.length ? ' 内部句=' + f.notes.join(',') : ''} ${f.title}`);
    }
    if (a.fails.length > 6) console.log(`  ... 另有 ${a.fails.length - 6} 篇`);
  }
  if (failCount) {
    const ids = accounts.flatMap((a) => a.fails.slice(0, 4).map((f) => f.id)).slice(0, 8);
    console.log(`RESULT FAIL ${failCount} 篇（退回重写：我们/你各 >=${min}，特别说明删内部口径句）first=${ids.join(',')}`);
  }
  else console.log('RESULT PASS');
}
process.exit(failCount ? 1 : 0);