#!/usr/bin/env node
// shunqi_leftover_flush.js —— 当天「稿已落盘但还没进批次」的检测与补成批（1118 定，A+B 连续排产的地基）。
//
// 为什么要有（1118 事故）：06:05 那轮子写手 4 路失败，65 篇 md 躺在 产物库\文档 里没人成批，
// worker 从 03:22 起连续约 30 轮 nothing pending 空转到 08:05，直到看门狗接管才清出去。
// 根因不是「没人会跑成批」，而是**判据只在人脑子里**：一轮收尾默认「稿齐了→一次成批」，
// 中途死掉就没有第二个人知道目录里还有稿。把判据做成脚本，任何一轮开工/收工都能问一句
// 「有没有稿比批次新」，有就补一次。
//
// 判据（唯一实现，别在任务书里另写一份）：
//   leftover = 该账号当天 md 的最新 mtime > 该账号当天批次的 mtime（批次不存在也算 leftover）
//   为什么用 mtime 不用标题比对：md2batch 会因为判重/跨业态主动丢稿，按标题比对会天天误报；
//   mtime 只回答一件事——「批次建好之后，又来新稿了吗」。
//
// 用法：
//   node publish-pipeline/scripts/shunqi_leftover_flush.js --date 20261118 [--apply] [--ent net|a1|a3]
//     默认（不带 --apply）只报不写：退出码 0=干净，1=有遗留未成批，2=探测出错
//     --apply   对每个有遗留的账号跑 md2batch.py + shunqi_cat_gate.js --apply（补成批）
//   输出一行式：FLUSH ent=net leftover=3 action=rebatch exit=0
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PY = path.join(ROOT, 'runtime', 'python', 'python.exe');
const NODE = path.join(ROOT, 'runtime', 'node', 'node.exe');
const DOCS = path.join(ROOT, '产物库', '文档');
const INPUT = path.join(ROOT, 'publish-pipeline', 'input');
const TARGET = path.join(ROOT, 'publish-pipeline', 'cron', 'example_a-shunqi-daily-target.json');
// 账号代码正本与 run-shunqi-account.js 同构（命令行只允许 ASCII，中文在脚本内映射）
const ENT = { net: '示例企业A', a1: '示例企业A1', a2: '示例企业A2', a3: '示例企业A3', a4: '示例企业A4' };

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const date = String(arg('date', ''));
const only = String(arg('ent', '')).toLowerCase();
const apply = argv.includes('--apply'); // 默认只报不写：--apply 才动批次（安全侧）
if (!/^\d{8}$/.test(date)) {
  console.log('USAGE: node shunqi_leftover_flush.js --date YYYYMMDD [--apply] [--ent net|a1|a3]');
  process.exit(2);
}
if (only && !ENT[only]) {
  console.log('BAD_ENT ' + only + '（只认 net|a1|a2|a3|a4）');
  process.exit(2);
}
const mmdd = date.slice(4);
const batchOf = (code) => path.join(INPUT, `example_a-${mmdd}-${ENT[code]}-sq.json`);

function mtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

// 参与账号＝目标表里没 paused 的（与 preflight/ledger 同一口径，避免给技术测试号成批）
let target = {};
try {
  target = JSON.parse(fs.readFileSync(TARGET, 'utf8')).accounts || {};
} catch (e) {
  console.log('ERROR: 读不到目标表 ' + TARGET + ' :: ' + e.message);
  process.exit(2);
}

const codes = only ? [only] : Object.keys(ENT).filter((c) => {
  const t = target[ENT[c]];
  return t && !t.paused;
});

let rc = 0;
let pending = 0;
for (const code of codes) {
  const ent = ENT[code];
  const prefix = ent + '-';
  let newest = 0;
  let newestFile = '';
  let count = 0;
  try {
    for (const f of fs.readdirSync(DOCS)) {
      if (!f.startsWith(prefix) || !f.endsWith(date + '.md')) continue;
      const m = mtime(path.join(DOCS, f));
      count += 1;
      if (m > newest) {
        newest = m;
        newestFile = f;
      }
    }
  } catch (e) {
    console.log('ERROR: 扫不到文档目录 ' + DOCS + ' :: ' + e.message);
    process.exit(2);
  }
  if (!count) continue;
  const batch = batchOf(code);
  const bm = mtime(batch);
  const leftover = !bm || newest > bm + 1000; // 1s 容差：同秒写盘不算遗留
  if (!leftover) {
    console.log(`FLUSH ent=${code} docs=${count} action=none exit=0`);
    continue;
  }
  pending += 1;
  if (!apply) {
    console.log(`FLUSH ent=${code} docs=${count} leftover=newer-than-batch action=need-rebatch exit=1 newest=${newestFile}`);
    rc = 1;
    continue;
  }
  const batchName = path.basename(batch);
  const env = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
  const r1 = spawnSync(PY, [path.join(ROOT, 'publish-pipeline', 'scripts', 'md2batch.py'), date,
    '--ent', ent, '--out', batchName], { cwd: ROOT, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, timeout: 1800000 });
  const tail1 = ((r1.stdout || '') + (r1.stderr || '')).trim().split(/\r?\n/).slice(-2).join(' | ');
  if (r1.status !== 0) {
    console.log(`FLUSH ent=${code} leftover=${count} action=md2batch-failed exit=${r1.status} :: ${tail1.slice(0, 240)}`);
    rc = 2;
    continue;
  }
  const r2 = spawnSync(NODE, [path.join(ROOT, 'publish-pipeline', 'scripts', 'shunqi_cat_gate.js'),
    '--batch', batchName, '--apply'], { cwd: ROOT, encoding: 'utf8', env, maxBuffer: 32 * 1024 * 1024, timeout: 300000 });
  const tail2 = ((r2.stdout || '') + (r2.stderr || '')).trim().split(/\r?\n/).slice(-1).join('');
  const ok = r2.status === 0;
  console.log(`FLUSH ent=${code} docs=${count} action=rebatch exit=${ok ? 0 : r2.status} cat_gate=${tail2.slice(0, 120)}`);
  if (!ok) rc = 2;
}
if (!pending && apply) console.log('FLUSH nothing-newer-than-batch');
process.exit(rc);