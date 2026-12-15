#!/usr/bin/env node
// test-sq-model-failover.js —— failover 各分支的钉子：造假日志 + 假状态，逐分支断言。
//
// 分支清单（每条都是 1103/1105 真实事故的形状）：
//   1. 上一轮 exit=0 → keep，streak 归 0；
//   2. 免费档 provider.free-limit → 立刻切下一格 + 该模型进冷却（1105 用户提醒的形态）；
//   3. 同一轮失败被下一哨重复读（同 key）→ 不重复累计、不重复切换；
//   4. 当前模型仍在冷却（上一轮刚被限）→ 开局就跳过，不发一轮空转；
//   5. rate-limit 同样算限流：切走并挂 30min 冷却；
//   6. 非限流的 provider 错误（invalid-request）→ 要连错 2 次才切；
//   7. 非 provider 失败连续 3 次（新 key 各一）→ 第 3 次 alarm=true；
//   8. 全链都在冷却 → 取最早到期那格，reason 说明 all cooling；
//   9. 成功一轮 → 立刻清掉自己的冷却（窗口恢复了）；
//  10. 日志无 finished 行 → 不动作；
//  11. 状态文件不存在 → 用 defaultModel 起，首轮限流照样切；
//  12. 链定义变了（state.chainKey 是旧的）→ 回到链头，旧 streak 不带过来。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-sq-model-failover.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { decide, PAIRS, CHAIN_KEY, cooldownFor } = require('../lib/sq-model-failover');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sqfo-'));
const LOG = path.join(TMP, 'opencode.log');
const STATE = path.join(TMP, 'state.json');
const ALARM = path.join(TMP, 'alarm.json');
const A = PAIRS[0];
const B = PAIRS[1] || PAIRS[0];
const LAST = PAIRS[PAIRS.length - 1];
const FREE = PAIRS.find((m) => /-free$/.test(m)) || LAST;
const nextOf = (m) => PAIRS[(Math.max(0, PAIRS.indexOf(m)) + 1) % PAIRS.length];
// 代码的 pickModel 语义：从链头找第一个不在冷却里的；全冷却取最早到期。
function pickAvailable(cool) {
  const now = Date.now();
  for (const m of PAIRS) if (!(cool[m] > now)) return m;
  let best = PAIRS[0], bestTs = Infinity;
  for (const m of PAIRS) {
    const ts = cool[m] || 0;
    if (ts < bestTs) { best = m; bestTs = ts; }
  }
  return best;
}

let seq = 0;
function writeLog(exit, providerErr, key) {
  const lines = [];
  if (providerErr) lines.push('{"type":"error","timestamp":1,"error":{"type":"' + providerErr + '","message":"x"}}');
  seq++;
  const ts = key || ('2026-11-05 10:' + String(seq).padStart(2, '0') + ':00');
  lines.push('[' + ts + '] == finished | exit=' + exit + ' ==');
  fs.writeFileSync(LOG, lines.join('\n') + '\n', 'utf8');
  return ts;
}
function reset(state) {
  for (const f of [STATE, ALARM]) { try { fs.unlinkSync(f); } catch (e) {} }
  if (state) fs.writeFileSync(STATE, JSON.stringify(state), 'utf8');
}
function base(over) {
  return Object.assign({ current: A, failStreak: 0, lastFinishedKey: null, chainKey: CHAIN_KEY, cool: {} }, over || {});
}
function run() {
  return decide({ defaultModel: A, logFile: LOG, stateFile: STATE, alarmFile: ALARM });
}
let passed = 0, skipped = 0;
function ok(name, cond) {
  assert(cond, 'FAIL: ' + name);
  passed++;
  console.log('  ok   ' + name);
}

// 1. 上一轮 exit=0 → keep
reset(base());
writeLog(0);
let d = run();
ok('1 last ok -> keep A', d.model === A && !d.switched && !d.alarm && d.failStreak === 0);

// 2. free-limit → 立刻切 B + A 冷却 6h
reset(base({ current: FREE }));
writeLog(1, 'provider.free-limit');
d = run();
const afterLimit = d.model;
ok('2 free-limit -> next available + FREE cooled 6h',
  d.model === pickAvailable(d.cool) && d.switched &&
  Math.abs(d.cool[FREE] - (Date.now() + 6 * 3600e3)) < 5000 &&
  /cooldown/.test(d.reason));

// 3. 同一轮重复读 → 不再切换
d = run();
ok('3 same key -> keep next, still cooling FREE', d.model === afterLimit && !d.switched && !!d.cool[FREE]);

// 4. 当前模型在冷却里 → 开局跳过
const k4 = '2026-11-05 10:59:00';
writeLog(0, null, k4);                          // 上一轮已记录过（同 key ⇒ 不重复处理）
reset(base({ current: FREE, lastFinishedKey: k4, cool: { [FREE]: Date.now() + 3 * 3600e3 } }));
d = run();
ok('4 cooling current -> skip to next', d.model === pickAvailable(d.cool) && d.switched && /cooling/.test(d.reason));

// 5. rate-limit → 切走 + 30min 冷却
reset(base({ current: B }));
writeLog(1, 'provider.rate-limit');
d = run();
ok('5 rate-limit -> next available + B cooled 15min',
  d.model === pickAvailable(d.cool) && Math.abs(d.cool[B] - (Date.now() + 15 * 60e3)) < 5000);

// 6. 非限流 provider 错：1 次不切，2 次才切（需 3 档链；2 档会被“回链头”掩盖）
if (PAIRS.length >= 3) {
  reset(base({ current: LAST, cool: { [A]: Date.now() + 3600e3 } }));
  writeLog(1, 'provider.invalid-request');
  d = run();
  ok('6a invalid-request x1 -> keep last, streak=1', d.model === LAST && !d.switched && d.failStreak === 1 && !d.cool[LAST]);
  writeLog(1, 'provider.invalid-request');
  d = run();
  ok('6b invalid-request x2 -> next available', d.model === pickAvailable(d.cool) && d.switched && !d.cool[LAST]);
} else {
  skipped++;
  console.log('  skip 6 non-limit 2x -> next（本机链 ' + PAIRS.length + ' 档，需 3 档）');
}

// 7. 非 provider 失败 3 连 → alarm
reset(base({ current: A }));
writeLog(1, null); d = run();
ok('7a streak=1 no alarm', !d.alarm && d.failStreak === 1);
writeLog(1, null); d = run();
ok('7b streak=2 no alarm', !d.alarm && d.failStreak === 2);
writeLog(1, null); d = run();
ok('7c streak=3 alarm + file', d.alarm === true && fs.existsSync(ALARM));

// 8. 全链冷却 → 取最早到期
const now = Date.now();
const k8 = '2026-11-05 10:58:00';
const coolAll = {};
PAIRS.forEach((m, i) => { coolAll[m] = now + (i === 1 ? 1 : i + 2) * 3600e3; }); // PAIRS[1] 最早
writeLog(0, null, k8);
reset(base({ current: A, lastFinishedKey: k8, cool: coolAll }));
d = run();
ok('8 all cooling -> earliest', d.model === PAIRS[1] && d.switched);

// 9. 成功一轮清冷却
reset(base({ current: A, lastFinishedKey: '2026-11-05 09:00:00', cool: { [A]: Date.now() + 4 * 3600e3 } }));
writeLog(0);
d = run();
ok('9 success clears cooldown', d.model === A && !d.cool[A] && !d.switched);

// 10. 无 finished → 不动作
reset(base());
fs.writeFileSync(LOG, '{"type":"error","timestamp":1,"error":{"type":"provider.free-limit"}}\n', 'utf8');
d = run();
ok('10 no finished -> keep, streak=0', d.model === A && d.failStreak === 0 && !d.alarm);

// 11. 无 state + 首轮 free-limit → 切 B（不因缺状态而留在原地）
reset(null);
writeLog(1, 'provider.free-limit');
d = run();
ok('11 fresh state free-limit -> next', d.model === nextOf(A) && d.switched && !!d.cool[A]);

// 12. 链定义变了 → 回链头
reset({ current: LAST, failStreak: 2, lastFinishedKey: '2026-11-05 09:53:17', chainKey: 'old|chain', cool: {} });
writeLog(1);
d = run();
ok('12 chain changed -> head A', d.model === A && d.switched && /chain changed/.test(d.reason));

console.log('test-sq-model-failover：' + passed + ' 个断言通过' + (skipped ? '，' + skipped + ' 个分支跳过（本机 ' + PAIRS.length + ' 档链）' : '') + '；共 12 个分支');
fs.rmSync(TMP, { recursive: true, force: true });
