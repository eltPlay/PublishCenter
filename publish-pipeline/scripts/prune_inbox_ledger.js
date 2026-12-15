#!/usr/bin/env node
// prune_inbox_ledger.js -- company side: archive executed queue items so the inbox manifest and
// the status ledger stop growing forever.
//
// WHY (1106, measured): the durable queue never prunes itself. example_a/inbox held 131 command files,
// example_d/inbox 652 and inbox-user 50 -- every one already executed, every one still listed in
// manifest.txt, which the poller downloads on EVERY cycle. Worse, the leftovers poisoned the
// reading of the ledger: 82 receipts from before the lane split read as 'unreadable', so status
// printed pending=84 on a lane that had been idle for hours (fixed separately in wb_cmd.ps1).
//
// WHAT IT NEVER DOES:
//   - it does not touch a command that has no receipt (unfinished work stays queued, forever);
//   - it does not delete anything -- executed command files are MOVED into an archive tree;
//   - it does not rewrite the manifest unless something was archived or a ghost line dropped,
//     and the rewrite keeps every id it did not archive (a concurrent `wb_cmd -Action new`
//     appending between our read and our rename is preserved).
//
// USAGE
//   runtime\node\node.exe publish-pipeline\scripts\prune_inbox_ledger.js            # dry run
//   runtime\node\node.exe publish-pipeline\scripts\prune_inbox_ledger.js --apply    # archive
//   ... --fresh-hours 48 --json
// EXIT  0 ok (dry or applied) / 1 a write failed (fail-closed, nothing half-applied per lane)
//       2 configuration refused (archive inside the served share, missing roots)
'use strict';
const fs = require('fs');
const path = require('path');

// Defaults mirror wb_cmd.ps1's -ShareRoot/-ReturnRoot; test-prune-inbox-ledger.js asserts the two
// stay equal instead of trusting a comment (the same fact living in two files is how they drift).
const DEFAULT_SHARE = 'D:\\path\\to\\ops-share\\deploy';
const DEFAULT_RETURN = 'D:\\path\\to\\ops-share\\wbops\\return';
const DEFAULT_ARCHIVE = 'D:\\path\\to\\ops-share\\wbops\\inbox-archive';
const LANES = [
  { inbox: 'inbox', out: 'inbox-out' },
  { inbox: 'inbox-user', out: 'inbox-user-out' },
];

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const APPLY = process.argv.includes('--apply');
const AS_JSON = process.argv.includes('--json');
const FRESH_HOURS = Number(arg('fresh-hours', 24));
const SHARE = path.resolve(arg('share', DEFAULT_SHARE));
const RETURN = path.resolve(arg('return', DEFAULT_RETURN));
const ARCHIVE = path.resolve(arg('archive', DEFAULT_ARCHIVE));

function fail(code, message) {
  if (AS_JSON) console.log(JSON.stringify({ ok: false, error: message }));
  else console.log('[prune] REFUSED: ' + message);
  process.exit(code);
}

if (!Number.isFinite(FRESH_HOURS) || FRESH_HOURS < 0) fail(2, '--fresh-hours must be a non-negative number');
if (!fs.existsSync(SHARE)) fail(2, 'share root missing: ' + SHARE);
if (!fs.existsSync(RETURN)) fail(2, 'return root missing: ' + RETURN);
// Archived command files carry notes and command text; the share root is served over HTTP to every
// machine token, so the archive must live outside it.
if ((ARCHIVE + path.sep).toLowerCase().startsWith((SHARE + path.sep).toLowerCase())) {
  fail(2, 'archive root must not sit inside the served share: ' + ARCHIVE);
}

// Machines are the directory names UNDER each lane (deploy/inbox/<machine>, deploy/inbox-user/<machine>),
// matching the shelf's own whitelist rule: an underscore prefix is infrastructure, not a machine.
const machineSet = new Set();
for (const lane of LANES) {
  const dir = path.join(SHARE, lane.inbox);
  if (!fs.existsSync(dir)) continue;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (d.isDirectory() && !d.name.startsWith('_')) machineSet.add(d.name);
  }
}
const machines = Array.from(machineSet).sort();

const day = new Date().toISOString().slice(0, 10);
const cutoff = Date.now() - FRESH_HOURS * 3600 * 1000;
const report = [];
let writeFailures = 0;

function readManifest(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean); }
  catch (e) { return null; }
}

for (const machine of machines) {
  for (const lane of LANES) {
    const inboxDir = path.join(SHARE, lane.inbox, machine);
    if (!fs.existsSync(inboxDir)) continue;
    const outDir = path.join(RETURN, machine, lane.out);
    const manifestFile = path.join(inboxDir, 'manifest.txt');
    const manifest = readManifest(manifestFile);
    if (manifest === null) { writeFailures++; report.push({ machine, lane: lane.inbox, error: 'manifest unreadable' }); continue; }

    let files;
    try { files = fs.readdirSync(inboxDir).filter((f) => f.startsWith('cmd-') && f.endsWith('.json')); }
    catch (e) { writeFailures++; report.push({ machine, lane: lane.inbox, error: 'inbox unreadable: ' + e.message }); continue; }

    const listed = new Set(manifest);
    const ids = Array.from(new Set([...manifest, ...files.map((f) => f.slice(0, -5))]));
    const archived = [];
    const ghosts = [];
    const kept = { unfinished: 0, fresh: 0, unlisted: 0 };

    for (const id of ids) {
      const cmdFile = path.join(inboxDir, id + '.json');
      const receipt = path.join(outDir, id + '.json');
      const hasCmd = fs.existsSync(cmdFile);
      const hasReceipt = fs.existsSync(receipt);
      if (!hasCmd && !hasReceipt) { ghosts.push(id); continue; }        // nothing left to preserve
      if (!hasReceipt) { kept.unfinished++; continue; }                 // never touch unexecuted work
      let newest = 0;
      for (const f of [cmdFile, receipt]) {
        try { newest = Math.max(newest, fs.statSync(f).mtimeMs); } catch (e) { /* missing is fine */ }
      }
      if (newest > cutoff) { kept.fresh++; continue; }                  // keep today's evidence handy
      archived.push({ id, hasCmd });
      if (!listed.has(id)) kept.unlisted++;
    }

    const entry = {
      machine, lane: lane.inbox, manifestLines: manifest.length, cmdFiles: files.length,
      archivable: archived.length, ghosts: ghosts.length, kept,
    };

    if (APPLY && (archived.length || ghosts.length)) {
      const destDir = path.join(ARCHIVE, day, machine, lane.inbox);
      try {
        fs.mkdirSync(destDir, { recursive: true });
        for (const item of archived) {
          if (!item.hasCmd) continue;
          const src = path.join(inboxDir, item.id + '.json');
          const dest = path.join(destDir, item.id + '.json');
          fs.renameSync(src, dest);
          if (!fs.existsSync(dest)) throw new Error('archive verify failed for ' + item.id);
        }
        const drop = new Set([...archived.map((a) => a.id), ...ghosts]);
        // Re-read right before writing so an id appended by a concurrent `wb_cmd -Action new`
        // survives; we only ever drop ids we archived ourselves.
        const current = readManifest(manifestFile) || [];
        const keep = current.filter((id) => !drop.has(id));
        if (keep.length !== current.length) {
          const tmp = manifestFile + '.' + process.pid + '.tmp';
          fs.writeFileSync(tmp, (keep.length ? keep.join('\r\n') + '\r\n' : ''), 'ascii');
          fs.renameSync(tmp, manifestFile);
          entry.manifestAfter = keep.length;
        }
        entry.applied = true;
      } catch (e) {
        writeFailures++;
        entry.error = e.message;
      }
    }
    report.push(entry);
  }
}

const totals = report.reduce((acc, r) => {
  acc.archivable += r.archivable || 0;
  acc.ghosts += r.ghosts || 0;
  acc.unfinished += (r.kept ? r.kept.unfinished : 0);
  acc.fresh += (r.kept ? r.kept.fresh : 0);
  acc.manifest += r.manifestLines || 0;
  return acc;
}, { archivable: 0, ghosts: 0, unfinished: 0, fresh: 0, manifest: 0 });

if (AS_JSON) {
  console.log(JSON.stringify({ ok: writeFailures === 0, apply: APPLY, freshHours: FRESH_HOURS, totals, lanes: report }));
} else {
  for (const r of report) {
    console.log(`[prune] ${r.machine}/${r.lane} manifest=${r.manifestLines} cmdFiles=${r.cmdFiles} archivable=${r.archivable} ghosts=${r.ghosts} kept(unfinished=${r.kept ? r.kept.unfinished : 0},fresh=${r.kept ? r.kept.fresh : 0})${r.error ? ' ERROR=' + r.error : ''}${r.applied ? ' applied manifestAfter=' + r.manifestAfter : ''}`);
  }
  console.log(`[prune] totals archivable=${totals.archivable} ghosts=${totals.ghosts} unfinished=${totals.unfinished} fresh=${totals.fresh} manifestLines=${totals.manifest} freshHours=${FRESH_HOURS} mode=${APPLY ? 'apply' : 'dry-run'}`);
  console.log(writeFailures ? '[prune] PRUNE-FAILED' : (APPLY ? '[prune] PRUNE-DONE' : '[prune] PRUNE-DRYRUN'));
}
process.exit(writeFailures ? 1 : 0);
