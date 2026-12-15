'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { WS_ROOT } = require('../lib/wsroot');
const NODE = path.join(WS_ROOT, 'runtime', 'node', 'node.exe');
const PYTHON = path.join(WS_ROOT, 'runtime', 'python', 'python.exe');
const GEO = '.workbuddy/skills/geo-article-publish/scripts/';
const CHECKS = [
  { file: 'publish-pipeline/scripts/test-delivery-reader.js', kind: 'reader', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-service-recovery.ps1', kind: 'recovery', program: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] },
  { file: 'publish-pipeline/scripts/test-wb-status.js', kind: 'status', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-sq-run-lock.js', kind: 'runlock', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-poller-launch.ps1', kind: 'launch', program: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] },
  { file: 'publish-pipeline/scripts/test-dashboard-ui.js', kind: 'dashboard', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-taskbook.js', kind: 'taskbook', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-inbox-wait.js', kind: 'inboxwait', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-feed-stream.js', kind: 'stream', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-batch-contract.js', kind: 'batch', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-task-claim.js', kind: 'claim', program: NODE, args: [] },
  { file: GEO + 'test_geo_batch_safety.js', kind: 'geo', program: NODE, args: [] },
  { file: GEO + 'test_media_order_safety.js', kind: 'order', program: NODE, args: [] },
  { file: GEO + 'test_media_entry_safety.js', kind: 'entry', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test_example_b_take_safety.py', kind: 'python', program: PYTHON, args: ['-X', 'utf8'] },
  { file: 'publish-pipeline/scripts/test_wb_channel.ps1', kind: 'channel', program: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] },
  { file: '\u5de5\u5177\u811a\u672c/test-meshc-judge.js', kind: 'meshc', program: NODE, args: [] },
  { file: 'publish-pipeline/scripts/test-git-uplink-task.ps1', kind: 'uplink', program: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] },
  { file: 'publish-pipeline/scripts/test-prune-inbox-ledger.js', kind: 'prune', program: NODE, args: [] },
];
const SUMMARIES = {
  reader: /delivery-reader:\s*(\d+)\/(\d+) passed; isolated workers and HTTP/,
  recovery: /service-recovery:\s*(\d+)\/(\d+) passed; isolated evidence; no real process stopped/,
  status: /wb-status:\s*(\d+)\/(\d+) passed; TEMP only; no command executed/,
  runlock: /sq-run-lock:\s*(\d+)\/(\d+) passed; isolated only/,
  launch: /poller-launch:\s*(\d+)\/(\d+) passed; pure extracted functions; no production access/,
  dashboard: /dashboard-ui:\s*(\d+)\/(\d+) passed; real browser; fixture routes only/,
  taskbook: /taskbook:\s*(\d+)\/(\d+) passed; fixture only/,
  inboxwait: /inbox-wait:\s*(\d+)\/(\d+) passed; temp files and a loopback shelf; no production access/,
  stream: /feed-stream:\s*(\d+)\/(\d+) passed; temp event file and fake sockets/,
  batch: /batch-contract:\s*(\d+)\/(\d+) passed/,
  claim: /Tests:\s*(\d+)\/(\d+) passed/,
  geo: /GEO safety:\s*(\d+) groups PASS/,
  order: /Tests:\s*(\d+)\/(\d+) passed/,
  entry: /Media entry:\s*(\d+)\/(\d+) passed/,
  python: /Ran\s+(\d+) tests?\b/,
  channel: /RESULT assertions=(\d+) pass=(\d+) fail=(\d+); ownProcessesClean=True; tempRemoved=True/,
  meshc: /meshc-judge:\s*(\d+)\/(\d+) passed; fake meshctrl in TEMP only; no MeshCentral contact/,
  uplink: /git-uplink-task:\s*(\d+)\/(\d+) passed; read-only; no task registered/,
  prune: /prune-inbox-ledger:\s*(\d+)\/(\d+) passed; temp tree only; no production access/,
};

function verdict(result, kind) {
  const output = String(result.stdout || '') + '\n' + String(result.stderr || '');
  const match = output.match(SUMMARIES[kind]);
  if (result.error || result.status !== 0 || !match || Number(match[1]) < 1) return false;
  if (kind === 'channel') return Number(match[1]) === Number(match[2]) && Number(match[3]) === 0;
  if (kind === 'python') return /^OK\s*$/m.test(output) && /Production defaults guarded;.*cleaned: True/.test(output);
  return kind === 'geo' || Number(match[1]) === Number(match[2]);
}

function selftest() {
  const sample = { reader: 'delivery-reader: 1/1 passed; isolated workers and HTTP', recovery: 'service-recovery: 1/1 passed; isolated evidence; no real process stopped', status: 'wb-status: 1/1 passed; TEMP only; no command executed', runlock: 'sq-run-lock: 1/1 passed; isolated only', launch: 'poller-launch: 1/1 passed; pure extracted functions; no production access', dashboard: 'dashboard-ui: 1/1 passed; real browser; fixture routes only', taskbook: 'taskbook: 1/1 passed; fixture only', inboxwait: 'inbox-wait: 1/1 passed; temp files and a loopback shelf; no production access', stream: 'feed-stream: 1/1 passed; temp event file and fake sockets', batch: 'batch-contract: 1/1 passed', claim: 'Tests: 1/1 passed', geo: 'GEO safety: 1 groups PASS',
    order: 'Tests: 1/1 passed', entry: 'Media entry: 1/1 passed', python: 'Ran 1 test\nOK\nProduction defaults guarded; cleaned: True',
    channel: 'RESULT assertions=1 pass=1 fail=0; ownProcessesClean=True; tempRemoved=True',
    meshc: 'meshc-judge: 1/1 passed; fake meshctrl in TEMP only; no MeshCentral contact',
    uplink: 'git-uplink-task: 1/1 passed; read-only; no task registered',
    prune: 'prune-inbox-ledger: 1/1 passed; temp tree only; no production access' };
  let count = 0;
  for (const check of CHECKS) {
    const good = { status: 0, stdout: sample[check.kind], stderr: '' };
    assert.strictEqual(verdict(good, check.kind), true);
    assert.strictEqual(verdict({ ...good, status: 1 }, check.kind), false);
    assert.strictEqual(verdict({ ...good, status: null }, check.kind), false);
    assert.strictEqual(verdict({ ...good, error: new Error('fixture failure') }, check.kind), false);
    assert.strictEqual(verdict({ ...good, stdout: '' }, check.kind), false);
    assert.strictEqual(verdict({ ...good, stdout: sample[check.kind].replace(/1/g, '0') }, check.kind), false);
    count += 6;
  }
  assert.strictEqual(verdict({ status: 0, stdout: sample.channel.replace('tempRemoved=True', 'tempRemoved=False') }, 'channel'), false);
  assert.strictEqual(verdict({ status: 0, stdout: sample.order.replace('1/1', '1/2') }, 'order'), false);
  count += 2;
  console.log(`Safety runner selftest: ${count}/${count} passed; no child commands executed`);
}

function main() {
  if (process.argv.includes('--selftest')) { selftest(); return 0; }
  if (process.argv.length > 2) throw new Error('Only --selftest is supported');
  let failed = 0;
  for (const check of CHECKS) {
    const file = path.join(WS_ROOT, check.file);
    if (!fs.existsSync(file)) {
      console.log('FAIL missing safety test: ' + check.file); failed++; continue;
    }
    const result = spawnSync(check.program, [...check.args, file], { cwd: WS_ROOT, encoding: 'utf8', timeout: 300000,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' } });
    const output = String(result.stdout || '') + '\n' + String(result.stderr || '');
    const ok = verdict(result, check.kind);
    if (!ok) failed++;
    const summary = output.match(SUMMARIES[check.kind]);
    console.log((ok ? 'PASS ' : 'FAIL ') + check.file + ' exit=' + result.status + ' ' + (summary ? summary[0] : 'No executed-test summary'));
    if (!ok) console.log(output.trim().split(/\r?\n/).slice(-8).join('\n'));
  }
  console.log(`First-round safety: ${CHECKS.length - failed}/${CHECKS.length} suites passed; failures=${failed}; isolated fixtures only`);
  return failed ? 1 : 0;
}

module.exports = { verdict, CHECKS };
if (require.main === module) {
  try { process.exitCode = main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
