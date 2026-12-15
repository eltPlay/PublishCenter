#!/usr/bin/env node
// test-prune-inbox-ledger.js -- the queue pruner must archive, never delete, and never touch a
// command that has not run yet. Temp tree only: no D:/path/to/ops-share, no scheduled task, no HTTP.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WS_ROOT = path.resolve(__dirname, '../..');
const NODE = path.join(WS_ROOT, 'runtime', 'node', 'node.exe');
const SCRIPT = path.join(WS_ROOT, 'publish-pipeline/scripts/prune_inbox_ledger.js');
const WB_CMD = path.join(WS_ROOT, 'publish-pipeline/scripts/wb_cmd.ps1');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-inbox-'));
let pass = 0;

function check(name, fn) { fn(); pass++; console.log('PASS ' + name); }

// ---- fixture tree -------------------------------------------------------------
const share = path.join(temp, 'deploy');
const ret = path.join(temp, 'wbops', 'return');
const archive = path.join(temp, 'wbops', 'inbox-archive');
const M = 'fixture';
const inbox = path.join(share, 'inbox', M);
const outDir = path.join(ret, M, 'inbox-out');
fs.mkdirSync(inbox, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

const OLD = new Date(Date.now() - 72 * 3600 * 1000);
function put(id, { receipt = true, cmd = true, age = OLD, lane = 'inbox' } = {}) {
  const dir = path.join(share, lane, M);
  const od = path.join(ret, M, lane === 'inbox' ? 'inbox-out' : 'inbox-user-out');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(od, { recursive: true });
  if (cmd) {
    const f = path.join(dir, id + '.json');
    fs.writeFileSync(f, JSON.stringify({ id, lane, cmd: 'whoami', note: 'fixture' }));
    fs.utimesSync(f, age, age);
  }
  if (receipt) {
    const r = path.join(od, id + '.json');
    fs.writeFileSync(r, JSON.stringify({ id, lane, exit: 0, finished: age.toISOString(), stdout: 'x' }));
    fs.utimesSync(r, age, age);
  }
  return { dir, od };
}
function writeManifest(ids, lane = 'inbox') {
  const f = path.join(share, lane, M, 'manifest.txt');
  fs.writeFileSync(f, ids.join('\r\n') + '\r\n', 'ascii');
  return f;
}
function runPrune(extra = []) {
  const r = spawnSync(NODE, [SCRIPT, '--share', share, '--return', ret, '--archive', archive, ...extra],
    { encoding: 'utf8', timeout: 60000, windowsHide: true });
  return { code: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
}
function runJson(extra = []) {
  const r = runPrune(['--json', ...extra]);
  return { code: r.code, data: JSON.parse(r.out.slice(r.out.indexOf('{'))), out: r.out };
}

// executed long ago -> archivable; executed an hour ago -> fresh; never executed -> keep;
// manifest line with nothing behind it -> ghost.
put('cmd-2026-1001-old');
put('cmd-2026-1002-old');
put('cmd-2026-1003-fresh', { age: new Date(Date.now() - 3600 * 1000) });
put('cmd-2026-1004-noreceipt', { receipt: false });
const manifestFile = writeManifest(['cmd-2026-1001-old', 'cmd-2026-1002-old', 'cmd-2026-1003-fresh',
  'cmd-2026-1004-noreceipt', 'cmd-2026-1005-ghost']);

check('dry run counts and changes nothing', () => {
  const before = fs.readFileSync(manifestFile, 'utf8');
  const filesBefore = fs.readdirSync(inbox).slice().sort();
  const r = runJson([]);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.apply, false);
  assert.equal(r.data.totals.archivable, 2, JSON.stringify(r.data.totals) + ' raw=' + r.out + ' lanes=' + JSON.stringify(r.data.lanes));
  assert.equal(r.data.totals.ghosts, 1);
  assert.equal(r.data.totals.unfinished, 1);
  assert.equal(r.data.totals.fresh, 1);
  assert.equal(fs.readFileSync(manifestFile, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(inbox).slice().sort(), filesBefore);
  assert(!fs.existsSync(archive), 'dry run must not create the archive tree');
  const text = runPrune([]).out;
  assert.match(text, /PRUNE-DRYRUN/);
});

check('apply archives executed items instead of deleting them', () => {
  const r = runJson(['--apply']);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.data.totals.archivable, 2);
  const dest = path.join(archive, new Date().toISOString().slice(0, 10), M, 'inbox');
  assert(fs.existsSync(dest), 'archive day dir missing: ' + dest);
  const moved = fs.readdirSync(dest).sort();
  assert.deepEqual(moved, ['cmd-2026-1001-old.json', 'cmd-2026-1002-old.json']);
  const body = JSON.parse(fs.readFileSync(path.join(dest, moved[0]), 'utf8'));
  assert.equal(body.cmd, 'whoami', 'archived file must keep its content byte-for-byte readable');
  assert(!fs.existsSync(path.join(inbox, 'cmd-2026-1001-old.json')));
});

check('unfinished and fresh commands survive the prune', () => {
  assert(fs.existsSync(path.join(inbox, 'cmd-2026-1004-noreceipt.json')), 'a command without a receipt must stay queued');
  assert(fs.existsSync(path.join(inbox, 'cmd-2026-1003-fresh.json')), 'today\'s evidence must stay handy');
  const lines = fs.readFileSync(manifestFile, 'utf8').split(/\r?\n/).filter(Boolean);
  assert.deepEqual(lines, ['cmd-2026-1003-fresh', 'cmd-2026-1004-noreceipt'],
    'manifest must keep unfinished+fresh and drop archived+ghost: ' + JSON.stringify(lines));
});

check('a second apply is a no-op', () => {
  const before = fs.readFileSync(manifestFile, 'utf8');
  const r = runJson(['--apply']);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.data.totals.archivable, 0);
  assert.equal(r.data.totals.ghosts, 0);
  assert.equal(fs.readFileSync(manifestFile, 'utf8'), before);
});

check('the archive may not live inside the served share', () => {
  // runPrune() already pins a good --archive, and the script reads the FIRST occurrence, so these
  // two refusal cases have to pass their own full argument list.
  const r = spawnSync(NODE, [SCRIPT, '--share', share, '--return', ret,
    '--archive', path.join(share, 'inbox-archive')], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /must not sit inside the served share/);
});

check('a missing share root is refused, not silently green', () => {
  const r = spawnSync(NODE, [SCRIPT, '--share', path.join(temp, 'does-not-exist'), '--return', ret,
    '--archive', archive], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /share root missing/);
});

check('the pruner re-reads the manifest before rewriting it', () => {
  // A concurrent `wb_cmd -Action new` can append between our read and our rename; the rewrite must
  // therefore be computed from a fresh read and may only drop ids it archived itself.
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const applyBlock = src.slice(src.indexOf('if (APPLY &&'));
  const reReadAt = applyBlock.indexOf('const current = readManifest(manifestFile)');
  const writeAt = applyBlock.indexOf('fs.renameSync(tmp, manifestFile)');
  assert(reReadAt > 0 && writeAt > reReadAt, 'manifest must be re-read after archiving and before the rename');
  assert.match(src, /const drop = new Set\(\[\.\.\.archived\.map\(\(a\) => a\.id\), \.\.\.ghosts\]\)/);
});

check('the pruner defaults match the queue tool defaults', () => {
  // Same fact, two files (Node pruner + wb_cmd.ps1 param block). Parse both instead of trusting prose.
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const ps = fs.readFileSync(WB_CMD, 'utf8');
  const shareDefault = /DEFAULT_SHARE = '([^']+)'/.exec(src);
  const returnDefault = /DEFAULT_RETURN = '([^']+)'/.exec(src);
  assert(shareDefault && returnDefault, 'pruner defaults not parseable');
  const psShare = /\[string\]\$ShareRoot\s*=\s*'([^']+)'/.exec(ps);
  const psReturn = /\[string\]\$ReturnRoot\s*=\s*'([^']+)'/.exec(ps);
  assert(psShare && psReturn, 'wb_cmd.ps1 defaults not parseable');
  // The JS literal escapes backslashes, the PowerShell literal does not -- compare unescaped.
  const unesc = (s) => s.replace(/\\\\/g, '\\');
  assert.equal(unesc(shareDefault[1]), psShare[1], 'share root drifted between pruner and wb_cmd');
  assert.equal(unesc(returnDefault[1]), psReturn[1], 'return root drifted between pruner and wb_cmd');
});

fs.rmSync(temp, { recursive: true, force: true });
console.log(`prune-inbox-ledger: ${pass}/${pass} passed; temp tree only; no production access`);
