// check_bare_uplink_guard.js -- WBOPS-UPLINK-GUARD presence check + live fixture selftest (1103).
//
// WHY: the 1103 incident showed a customer uplink bare repo's main being
// clobbered by the company repo (force-pushed, then hand-reverted). The guard
// is an `update` hook inside each wbops\<machine>\<*.git> that refuses main
// updates whose tip author is not *@<machine>.client. A hook that is only
// "probably installed" is worthless -- so this checker verifies presence
// (default mode, wired into selfcheck section 1am) and PROVES the hook can
// red with real pushes (--selftest): a wrong-author push and a deletion must
// both be refused, a right-author push must land.
//
// USAGE
//   node publish-pipeline\scripts\check_bare_uplink_guard.js            # verify all repos under wbops
//   node publish-pipeline\scripts\check_bare_uplink_guard.js --selftest # fixture: prove the hook reds
// Exit: 0 ok / 1 problem.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const GIT = path.join(WS, 'runtime', 'git', 'cmd', 'git.exe');
const WBOPS = process.env.WBOPS_ROOT || 'D:\\path\\to\\ops-share\\wbops';
const MARKER = 'WBOPS-UPLINK-GUARD';

function git(args, cwd) {
  return spawnSync(GIT, args, { cwd: cwd || WS, encoding: 'utf8', timeout: 120000 });
}

// ---- machine repo discovery (same rule as the 8443 server's machine whitelist) ----
function machineRepos(root) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name === 'return' || e.name.startsWith('_')) continue;
    const mdir = path.join(root, e.name);
    let subs;
    try { subs = fs.readdirSync(mdir, { withFileTypes: true }); } catch (_) { continue; }
    for (const s of subs) {
      if (s.isDirectory() && s.name.endsWith('.git')) out.push({ machine: e.name, repo: path.join(mdir, s.name) });
    }
  }
  return out;
}

// ---- default mode: presence check ----
function verify() {
  if (!fs.existsSync(WBOPS)) { console.log('SKIP wbops root not found: ' + WBOPS + ' (not the company box)'); return 0; }
  const repos = machineRepos(WBOPS);
  if (repos.length === 0) { console.log('WARN no bare repos under ' + WBOPS); return 0; }
  let bad = 0;
  for (const r of repos) {
    const hook = path.join(r.repo, 'hooks', 'update');
    let ok = fs.existsSync(hook);
    if (ok) {
      try { ok = fs.readFileSync(hook, 'utf8').includes(MARKER); } catch (_) { ok = false; }
    }
    if (ok) console.log('  [OK]   ' + r.machine + ' hook in place');
    else {
      console.log('  [NG]   ' + r.machine + ' missing guard hook: ' + hook);
      console.log('         fix: powershell -NoProfile -ExecutionPolicy Bypass -File publish-pipeline\\scripts\\install_bare_uplink_guard.ps1');
      bad++;
    }
  }
  console.log('bare-uplink-guard: repos=' + repos.length + ' bad=' + bad);
  return bad ? 1 : 0;
}

// ---- selftest: real pushes against a fixture bare repo ----
function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wbops-guard-'));
  const pass = [];
  const fail = [];
  const expect = (name, cond, detail) => (cond ? pass : fail).push(name + (detail ? ' -- ' + detail : ''));

  const machineDir = path.join(tmp, 'longding');
  fs.mkdirSync(machineDir, { recursive: true });
  const bare = path.join(machineDir, 'Fixture.git');
  const work = path.join(tmp, 'work');

  const run = (label, args, cwd) => {
    const r = git(args, cwd);
    return { rc: r.status, out: ((r.stdout || '') + (r.stderr || '')) };
  };

  // fixture: bare repo + hook + one commit with the RIGHT author
  let r = run('init-bare', ['init', '--bare', '-b', 'main', bare]);
  expect('init bare', r.rc === 0, r.out.trim().slice(0, 120));
  fs.mkdirSync(path.join(bare, 'hooks'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'bare-uplink-update-hook.sh'), path.join(bare, 'hooks', 'update'));

  r = run('init-work', ['init', '-b', 'main', work]);
  expect('init work', r.rc === 0, r.out.trim().slice(0, 120));
  const commit = (email, msg, cwd) => {
    fs.writeFileSync(path.join(cwd, 'f.txt'), msg + '\n');
    run('add', ['add', '-f', 'f.txt'], cwd);
    return run('commit', ['-c', 'user.name=T', '-c', 'user.email=' + email, 'commit', '-m', msg], cwd);
  };
  r = commit('user@example.com', 'good-A', work);
  expect('commit A (right author)', r.rc === 0, r.out.trim().slice(0, 160));

  r = run('push-A', ['push', bare, 'main'], work);
  expect('PUSH right-author tip lands', r.rc === 0, r.out.trim().slice(0, 160));

  // wrong author: orphan root so the push would need force; the hook must refuse it
  run('orphan', ['checkout', '--orphan', 'bad'], work);
  r = commit('user@example.com', 'bad-B', work);
  expect('commit B (company author)', r.rc === 0, r.out.trim().slice(0, 160));
  r = run('push-B-force', ['push', '-f', bare, 'bad:main'], work);
  expect('PUSH company-author tip REFUSED', r.rc !== 0 && r.out.includes(MARKER),
    'rc=' + r.rc + ' tail=' + r.out.trim().split('\n').slice(-3).join(' | ').slice(0, 200));
  r = run('main-unchanged', ['log', '-1', '--format=%s', 'main'], bare);
  expect('main still good-A after refused push', (r.out || '').trim() === 'good-A', (r.out || '').trim());

  // deletion must be refused -- git's own receive.denyDeleteCurrent fires first for
  // the HEAD branch in a bare repo; the hook's zero-sha branch is defense-in-depth
  // for update-ref transports. Either refusal is the correct outcome.
  r = run('delete-main', ['push', bare, ':main'], work);
  expect('DELETE main REFUSED', r.rc !== 0 && (r.out.includes(MARKER) || r.out.includes('deletion of the current branch')),
    'rc=' + r.rc + ' tail=' + r.out.trim().split('\n').slice(-2).join(' | ').slice(0, 160));

  // right author on another root: force push allowed (the hook is identity, not ancestry)
  run('orphan2', ['checkout', '--orphan', 'good2'], work);
  r = commit('user@example.com', 'good-C', work);
  expect('commit C (right author, new root)', r.rc === 0, r.out.trim().slice(0, 160));
  r = run('push-C-force', ['push', '-f', bare, 'good2:main'], work);
  expect('FORCE push right-author tip lands', r.rc === 0, r.out.trim().slice(0, 160));

  // control: without the hook the wrong-author force push WOULD land
  const bare2 = path.join(machineDir, 'NoHook.git');
  r = run('init-bare2', ['init', '--bare', '-b', 'main', bare2]);
  expect('init bare2', r.rc === 0, '');
  r = run('push-A2', ['push', bare2, 'main'], work);   // work main is currently good-C (right author) -> lands
  run('orphan3', ['checkout', '--orphan', 'bad2'], work);
  commit('user@example.com', 'bad-D', work);
  r = run('push-D-nohook-force', ['push', '-f', bare2, 'bad2:main'], work);
  expect('CONTROL: without hook the company tip lands', r.rc === 0 && (run('log2', ['log', '-1', '--format=%s', 'main'], bare2).out || '').trim() === 'bad-D',
    'rc=' + r.rc);

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  console.log('\nselftest: PASS=' + pass.length + ' FAIL=' + fail.length);
  fail.forEach((f) => console.log('  FAIL ' + f));
  pass.forEach((p) => console.log('  ok   ' + p));
  return fail.length ? 1 : 0;
}

if (process.argv.includes('--selftest')) process.exit(selftest());
process.exit(verify());
