#!/usr/bin/env node
// test-guard-concurrent-mark.js —— 同日多客户并发记账不许丢行（1102 P0-4 顺带）。
//
// 事故形状：12 个 `daily_run_guard mark` 同时跑，旧实现「各自读整份台账 → 改一行 →
// rename 回去」⇒ 后写者把先写者的行整段盖掉。实测只剩 4 行，**12 个进程全退 0**：
// 台账看起来正常，实际少了 8 家客户的完成记录，次日会重复跑。
//
// 修法＝把「读-改-写」放进 lib/file-lock.js 的跨进程锁。本测试同时断言行数与退出码。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-guard-concurrent-mark.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const NODE = path.join(ROOT, 'runtime', 'node', 'node.exe');
const GUARD = path.join(__dirname, 'daily_run_guard.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-race-'));
const LEDGER = path.join(TMP, 'ledger.json');
const DATE = '2026-11-02';
const N = 12;

const kids = [];
for (let i = 0; i < N; i++) {
  kids.push(new Promise((resolve) => {
    const c = spawn(NODE, [GUARD, 'mark', DATE, '--status', 'partial', '--customer', '客户' + i, '--ledger', LEDGER], { cwd: ROOT });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code) => resolve({ code, err }));
  }));
}

Promise.all(kids).then((rs) => {
  let fail = 0;
  const ck = (ok, msg) => { console.log((ok ? '  ok   ' : '  FAIL ') + msg); if (!ok) fail++; };
  const bad = rs.filter((r) => r.code !== 0);
  const j = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  const rows = j.runs || [];
  ck(bad.length === 0, `${N} 个 mark 全退 0（非 0：${bad.length}）`);
  ck(rows.length === N, `台账 ${rows.length}/${N} 行，丢失 ${N - rows.length} 行`);
  const missing = [];
  for (let i = 0; i < N; i++) if (!rows.some((r) => r.customer === '客户' + i)) missing.push('客户' + i);
  ck(missing.length === 0, `逐客户核对无缺口${missing.length ? '，例：' + missing.slice(0, 3).join(',') : ''}`);
  ck(rows.every((r) => r.date === DATE), '每行日期都写对（不串到别的日子）');
  if (bad.length) console.log('  子进程 stderr 摘要：' + String(bad[0].err).split(/\r?\n/).filter(Boolean).slice(0, 3).join(' | '));
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\ntest-guard-concurrent-mark：${4 - fail}/4 通过`);
  process.exit(fail ? 1 : 0);
});
