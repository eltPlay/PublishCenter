#!/usr/bin/env node
// test-state-is-done-mode.js —— 「草稿 done 不能挡正式发布」（1102 A1）。
//
// 事故形状：上一轮用 `--draft` 跑过，progress 里是 {status:'done', mode:'draft'}；
// 今天 `--publish` 只按 status 判完成 ⇒ 整篇跳过，报告里像「已经发过」，实际从未公开。
// 修法＝isDone(state,k,mode) 比对记录里的 mode；本夹具把四种组合一次钉住。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-state-is-done-mode.js
'use strict';
const assert = require('assert');
const { isDone } = require('../lib/state');

const s = {
  '甲:i1:sohu': { status: 'done', mode: 'publish' },
  '甲:i2:sohu': { status: 'done', mode: 'draft' },
  '甲:i3:sohu': { status: 'done' },                 // 老条目：那时没有 draft 模式
  '甲:i4:sohu': { status: 'retry', retry: 1 },
  '甲:i5:sohu': { status: 'blocked', err: '验证码' },
};
let pass = 0;
const total = 8;
const t = (name, fn) => { fn(); pass++; console.log('  ok   ' + name); };

t('正式 done 挡 publish、也挡 draft（已公开的再存草稿只会重复）', () => {
  assert.strictEqual(isDone(s, '甲:i1:sohu', 'publish'), true);
  assert.strictEqual(isDone(s, '甲:i1:sohu', 'draft'), true);
});
t('草稿 done 不挡 publish（本次修复的主断言）', () => {
  assert.strictEqual(isDone(s, '甲:i2:sohu', 'publish'), false);
});
t('草稿 done 挡 draft（不要重复存同一份草稿）', () => {
  assert.strictEqual(isDone(s, '甲:i2:sohu', 'draft'), true);
});
t('老条目没 mode：按 publish 认（历史上只有正式发布）', () => {
  assert.strictEqual(isDone(s, '甲:i3:sohu', 'publish'), true);
});
t('retry / blocked 都不算完成', () => {
  assert.strictEqual(isDone(s, '甲:i4:sohu', 'publish'), false);
  assert.strictEqual(isDone(s, '甲:i5:sohu', 'publish'), false);
});
t('不传 mode 时行为不变（旧调用方只看 status）', () => {
  assert.strictEqual(isDone(s, '甲:i2:sohu'), true);
  assert.strictEqual(isDone(s, '甲:i4:sohu'), false);
});
t('不存在的键返回 false（不许把 undefined 当 done）', () => {
  assert.strictEqual(isDone(s, '甲:nope:sohu', 'publish'), false);
});
t('未发布状态即便 mode=publish 也不算 done', () => {
  assert.strictEqual(isDone({ k: { status: 'failed', mode: 'publish' } }, 'k', 'publish'), false);
});

console.log(`\ntest-state-is-done-mode：${pass}/${total} 通过`);
process.exit(pass === total ? 0 : 1);
