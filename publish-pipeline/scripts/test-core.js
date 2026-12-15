#!/usr/bin/env node
'use strict';

/**
 * Portable offline core suite for the public snapshot.
 *
 * These are isolated fixture tests: no platform account, browser, real batch,
 * Python runtime, production config, or actual publishing is required.
 * Run from anywhere with: node publish-pipeline/scripts/test-core.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const SCRIPTS = path.join(ROOT, 'publish-pipeline', 'scripts');

const suites = [
  {
    name: 'ops-console (24 tests)',
    cwd: path.join(ROOT, 'ops-console'),
    args: ['--test', 'test/parsers.test.js', 'test/auth-manager.test.js', 'test/server.test.js'],
  },
  { name: 'batch contract', file: 'test-batch-contract.js' },
  { name: 'state done/mode', file: 'test-state-is-done-mode.js' },
  { name: 'state concurrent save', file: 'test-state-concurrent-save.js' },
  { name: 'state dirty keys fail-closed', file: 'test-state-dirty-keys.js' },
  { name: 'publish-ledger normalization', file: 'test-publish-ledger.js' },
  { name: 'task dedupe', file: 'test-task-dedupe.js' },
  { name: 'remote dashboard and reconciliation', file: 'test-day-dashboard-remote.js' },
  {
    name: 'delivery ledger and fail-closed reconciliation',
    file: 'test-delivery-ledger.js',
    isolatedWsRoot: true,
  },
  { name: 'unified publish task entry', file: 'test-publish-task.js' },
  { name: 'task claim', file: 'test-task-claim.js' },
];

const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-center-core-ws-'));
const results = [];

try {
  for (const suite of suites) {
    const args = suite.args || [path.join(SCRIPTS, suite.file)];
    const cwd = suite.cwd || ROOT;
    const env = { ...process.env };
    if (suite.isolatedWsRoot) env.WS_ROOT = wsRoot;

    console.log(`\n===== ${suite.name} =====`);
    const result = spawnSync(process.execPath, args, {
      cwd,
      env,
      stdio: 'inherit',
      timeout: 300000,
      windowsHide: true,
    });

    const ok = result.status === 0 && !result.error;
    results.push({ name: suite.name, ok, detail: result.error ? result.error.message : `exit ${result.status}` });
    if (!ok) console.error(`CORE SUITE FAILED: ${suite.name} (${results[results.length - 1].detail})`);
  }
} finally {
  try { fs.rmSync(wsRoot, { recursive: true, force: true }); } catch (_) { /* best-effort temp cleanup */ }
}

console.log('\n===== core summary =====');
for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}`);
}
const failed = results.filter((result) => !result.ok).length;
console.log(`${results.length - failed}/${results.length} suites passed`);
if (failed) process.exitCode = 1;
