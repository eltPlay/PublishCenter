#!/usr/bin/env node
// test-state-concurrent-save.js —— 多进程并发落账不退件、不丢键（1102 P0-2 的钉子）。
//
// 事故形状（1102 夹具）：6 个进程各自 save 自己的 60 个键，共 360 条；
// 旧实现「读盘→合并→rename」没有互斥，Windows 上并发 rename 直接抛 EPERM，
// 实测只剩 85 条、5 个进程崩掉，而崩掉的那个只是少记几篇——不报错、不告警。
//
// 修法两条一起才有用：state.save 的跨进程 .lock + atomic-write 的 rename 退避重试。
// 本测试同时断言「360 条都在」和「没有一个子进程非 0 退出」——只查条数会漏掉「崩了但键已落」。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-state-concurrent-save.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const STATE = path.resolve(__dirname, '..', 'lib', 'state.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'state-race-'));
const FILE = path.join(TMP, 'progress.json');
const WORKER = path.join(TMP, 'worker.js');
const PROCS = 6;
const PER = 60;
const EXPECT = PROCS * PER;

fs.writeFileSync(WORKER, `'use strict';
const state = require(process.argv[2]);
const file = process.argv[3];
const prefix = process.argv[4];
const n = Number(process.argv[5]);
const buf = {};
state.load(file);                 // 与真实批次一致：先 load 建快照，再逐条落账
for (let i = 0; i < n; i++) {
  buf[prefix + ':item' + i + ':sohu'] = { status: 'done', retry: 0, ts: Date.now() };
  state.save(file, buf);
}
`, 'utf8');

const kids = [];
for (let p = 0; p < PROCS; p++) {
  kids.push(new Promise((resolve) => {
    const c = spawn(process.execPath, [WORKER, STATE, FILE, 'ent' + p, String(PER)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('exit', (code, signal) => resolve({ code, signal, err }));
  }));
}

Promise.all(kids).then((res) => {
  const bad = res.filter((r) => r.code !== 0);
  const keys = Object.keys(JSON.parse(fs.readFileSync(FILE, 'utf8')));
  let fail = 0;
  const ck = (ok, msg) => { console.log((ok ? '  ok   ' : '  FAIL ') + msg); if (!ok) fail++; };
  ck(bad.length === 0, `${PROCS} 个子进程全部正常退出（非 0：${bad.length}）`);
  ck(keys.length === EXPECT, `落账 ${keys.length}/${EXPECT} 条，丢失 ${EXPECT - keys.length} 条`);
  const missing = [];
  for (let p = 0; p < PROCS; p++) for (let i = 0; i < PER; i++) {
    if (!keys.includes(`ent${p}:item${i}:sohu`)) missing.push(`ent${p}:item${i}`);
  }
  ck(missing.length === 0, `逐个键核对无缺口${missing.length ? '，例：' + missing.slice(0, 3).join(',') : ''}`);
  ck(fs.readdirSync(TMP).every((n) => !n.endsWith('.lock') && !n.includes('.tmp-')), '不留 .lock / tmp 残件');
  if (bad.length) console.log('  子进程 stderr 摘要：' + String(bad[0].err).split(/\r?\n/).filter(Boolean).slice(0, 3).join(' | '));
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\ntest-state-concurrent-save：${4 - fail}/4 通过`);
  process.exit(fail ? 1 : 0);
});
