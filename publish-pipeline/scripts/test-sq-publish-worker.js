#!/usr/bin/env node
// test-sq-publish-worker.js —— 发布清道夫 collectPending 的分支夹具（1103 优化②）。
//
// 分支清单：
//   1. 批次文件损坏 / 非数组 → 跳过不崩；
//   2. 全部 items done/blocked → 不产出任务；
//   3. 有未 done 且账号无锁 → 产出任务，remaining 计数正确；
//   4. 账号有活锁 → 跳过（agent 正在发，不抢）；
//   5. 同账号出现在两个批次 → 只产出一次（publock 串行，并行无意义）；
//   6. 混合：一个文件里两个账号 → 按账号各产出一条。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-sq-publish-worker.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { collectPending } = require('../lib/sq-pub-dispatch');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sqpw-'));
let passed = 0;
function ok(name, cond) {
  assert(cond, 'FAIL: ' + name);
  passed++;
  console.log('  ok   ' + name);
}
function batch(name, items) {
  const f = path.join(TMP, name);
  fs.writeFileSync(f, typeof items === 'string' ? items : JSON.stringify(items), 'utf8');
  return f;
}
const noLock = () => false;
const allLock = () => true;

// 1. 损坏 + 非数组 → 跳过
{
  const bad = batch('bad.json', '{not json');
  const notArr = batch('notarr.json', { a: 1 });
  const t = collectPending([bad, notArr], {}, noLock);
  ok('1 bad files skipped', t.length === 0);
}

// 2. 全部 done/blocked → 无任务
{
  const f = batch('b2.json', [
    { id: 'i1', enterprise: '示例企业A1' },
    { id: 'i2', enterprise: '示例企业A1' },
  ]);
  const prog = {
    '示例企业A1:i1:shunqi': { status: 'done' },
    '示例企业A1:i2:shunqi': { status: 'blocked' },
  };
  ok('2 all done/blocked -> none', collectPending([f], prog, noLock).length === 0);
}

// 3. 有未 done → 产出，remaining 正确
{
  const f = batch('b3.json', [
    { id: 'i1', enterprise: '示例企业A3' },
    { id: 'i2', enterprise: '示例企业A3' },
    { id: 'i3', enterprise: '示例企业A3' },
  ]);
  const prog = { '示例企业A3:i2:shunqi': { status: 'done' } };
  const t = collectPending([f], prog, noLock);
  ok('3 pending counted', t.length === 1 && t[0].ent === '示例企业A3' && t[0].remaining === 2);
}

// 4. 活锁 → 跳过
{
  const f = batch('b4.json', [{ id: 'i1', enterprise: '示例企业A4' }]);
  const t = collectPending([f], {}, allLock);
  ok('4 locked -> skipped', t.length === 0);
}

// 5. 同账号两个批次 → 只产出一次
{
  const f1 = batch('b5a.json', [{ id: 'i1', enterprise: '示例企业A1' }]);
  const f2 = batch('b5b.json', [{ id: 'i2', enterprise: '示例企业A1' }]);
  const t = collectPending([f1, f2], {}, noLock);
  ok('5 same ent dedup', t.length === 1 && t[0].file === f1);
}

// 6. 一个文件两个账号 → 各一条
{
  const f = batch('b6.json', [
    { id: 'i1', enterprise: '示例企业A' },
    { id: 'i2', enterprise: '示例企业A1' },
  ]);
  const t = collectPending([f], {}, noLock);
  ok('6 two ents split', t.length === 2);
}

console.log('test-sq-publish-worker：' + passed + '/6 通过');
