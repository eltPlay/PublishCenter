#!/usr/bin/env node
// test-batch-exit.js —— 班次外壳退出码的夹具（1102 P0-3 / P0-4）。
//
// 两个事故都属「静默报成功」，没有异常、没有红字，只体现在第二天的数字上：
//   · run-shunqi-account：spawnSync 超时 → status=null → 旧写法 `status || 0` 当成功；
//   · sq_daily_run：台账自查失败只写日志 → preflight 读到误记 complete 就 STOP → 退 0，
//     每个哨都「成功」，当天永远不再排产（1102 卡在 117/310）。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-batch-exit.js
'use strict';
const assert = require('assert');
const { childExitCode, sentinelDecision } = require('../lib/batch-exit');

let pass = 0;
const total = 9;
const t = (name, fn) => { fn(); pass++; console.log('  ok   ' + name); };

// ── P0-3：子进程结果 → 退出码 ─────────────────────────────────────────────
t('正常退出照抄退出码（0/3）', () => {
  assert.strictEqual(childExitCode({ status: 0 }), 0);
  assert.strictEqual(childExitCode({ status: 3 }), 3);
});
t('超时被杀（status=null, error=ETIMEDOUT）⇒ 4，绝不能当成功', () => {
  assert.strictEqual(childExitCode({ status: null, error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) }), 4);
});
t('exe 起不来（status=null, error=ENOENT）⇒ 4', () => {
  assert.strictEqual(childExitCode({ status: null, error: Object.assign(new Error('nope'), { code: 'ENOENT' }) }), 4);
});
t('status=null 且无 error（异常形状）⇒ 1，仍不是成功', () => {
  assert.strictEqual(childExitCode({ status: null }), 1);
  assert.strictEqual(childExitCode(null), 1);
});

// ── P0-4：哨的决策 ──────────────────────────────────────────────────────
t('台账自查失败 + preflight 因误记 complete 而 STOP ⇒ abort(3)，不是「今天没活」', () => {
  const d = sentinelDecision(2, 1);
  assert.deepStrictEqual(d, { action: 'abort', reason: 'ledger-selfcheck', exit: 3 });
});
t('台账自查通过 + preflight STOP ⇒ stop(0)（真的没活，可以安静结束）', () => {
  assert.deepStrictEqual(sentinelDecision(0, 1), { action: 'stop', reason: 'preflight-stop', exit: 0 });
});
t('台账脚本不存在（rlStatus=null）+ preflight STOP ⇒ stop(0)（老工作空间降级路径）', () => {
  assert.strictEqual(sentinelDecision(null, 1).action, 'stop');
});
t('preflight 判据读不到（退 2 / 超时 null）⇒ abort(3)，不许当没活', () => {
  assert.strictEqual(sentinelDecision(0, 2).action, 'abort');
  assert.strictEqual(sentinelDecision(0, null).action, 'abort');
  assert.strictEqual(sentinelDecision(null, null).action, 'abort');
});
t('全绿 ⇒ run（交给发布子进程）', () => {
  assert.deepStrictEqual(sentinelDecision(0, 0), { action: 'run', reason: 'ok', exit: null });
  assert.strictEqual(sentinelDecision(null, 0).action, 'run');
});

console.log(`\ntest-batch-exit：${pass}/${total} 通过`);
process.exit(pass === total ? 0 : 1);
