'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { waitForChange } = require('../lib/inbox-wait');
const { WS_ROOT } = require('../lib/wsroot');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-wait-'));
let pass = 0;
function check(name, fn) { fn(); pass++; console.log('PASS ' + name); }
async function checkAsync(name, fn) { await fn(); pass++; console.log('PASS ' + name); }
function wait(options) { return new Promise((resolve) => { waitForChange(options, resolve); }); }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Teardown 不是测试本身：Windows 上 git maintenance / AV 扫描会短暂占用夹具文件，
// rmSync 直接删会 EPERM 并把一套全绿的断言判红。退避重试，仍失败只告警、不改退出码；
// 断言失败走上一层的 catch（process.exitCode = 1），照样判红。
function makeWritable(dir) {
  // git 松散对象落盘是只读的（0444）；Windows 上 rmSync 不会替你改权限，直接删必 EPERM。
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const en of ents) {
    const p = path.join(dir, en.name);
    try { fs.chmodSync(p, en.isDirectory() ? 0o777 : 0o666); } catch (_) {}
    if (en.isDirectory()) makeWritable(p);
  }
}
function removeWithRetry(dir, { attempts = 12, baseDelayMs = 120 } = {}) {
  return new Promise((resolve) => {
    let tried = 0;
    const once = () => {
      tried++;
      try {
        makeWritable(dir);
        try { fs.chmodSync(dir, 0o777); } catch (_) {}
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        resolve(true);
      } catch (e) {
        if (tried >= attempts) {
          console.warn(`WARN teardown 清理失败（已重试 ${tried} 次，断言结果不受影响）：${e.code || e.message} ${dir}`);
          resolve(false);
          return;
        }
        setTimeout(once, Math.min(2000, baseDelayMs * tried));
      }
    };
    once();
  });
}
(async () => {
  const file = path.join(temp, 'manifest.txt');
  fs.writeFileSync(file, 'cmd-a\n');
  const base = fs.statSync(file);
  const baseMs = Math.floor(base.mtimeMs);

  await checkAsync('a manifest newer than since resolves immediately', async () => {
    const started = Date.now();
    const result = await wait({ file, sinceMs: baseMs - 1000, seenLen: -1, waitMs: 500 });
    assert.equal(result.changed, true);
    assert(Date.now() - started < 300);
  });

  await checkAsync('an unchanged manifest ends idle at the bound', async () => {
    const started = Date.now();
    const result = await wait({ file, sinceMs: baseMs, seenLen: base.size, waitMs: 150 });
    const elapsed = Date.now() - started;
    assert.equal(result.changed, false);
    assert.equal(result.idle, true);
    assert(elapsed >= 100, 'returned before the bound: ' + elapsed);
  });

  await checkAsync('an append during the wait wakes the holder', async () => {
    const current = fs.statSync(file);
    const started = Date.now();
    const pending = wait({ file, sinceMs: Math.floor(current.mtimeMs), seenLen: current.size, waitMs: 1500 });
    setTimeout(() => fs.appendFileSync(file, 'cmd-b\n'), 80);
    const result = await pending;
    assert.equal(result.changed, true);
    assert(Date.now() - started < 1400);
  });

  await checkAsync('a length change wins even when the mtime is unchanged', async () => {
    const current = fs.statSync(file);
    const frozen = new Date(Math.floor(current.mtimeMs));
    fs.appendFileSync(file, 'X');
    fs.utimesSync(file, frozen, frozen);
    const after = fs.statSync(file);
    const result = await wait({ file, sinceMs: Math.floor(after.mtimeMs), seenLen: current.size, waitMs: 300 });
    assert.equal(result.changed, true);
    assert.notEqual(after.size, current.size);
  });

  await checkAsync('a missing manifest reports missing without waiting', async () => {
    const started = Date.now();
    const result = await wait({ file: path.join(temp, 'absent.txt'), sinceMs: 0, seenLen: 0, waitMs: 1000 });
    assert.equal(result.missing, true);
    assert.equal(result.changed, false);
    assert(Date.now() - started < 300);
  });

  await checkAsync('cancel stops the timer and the callback', async () => {
    let called = false;
    const ticket = waitForChange({ file, sinceMs: Math.floor(fs.statSync(file).mtimeMs), seenLen: fs.statSync(file).size, waitMs: 300 }, () => { called = true; });
    ticket.cancel();
    await sleep(400);
    assert.equal(called, false);
  });

  // End-to-end against the real shelf on a loopback port with fixture roots. Production 8443
  // is never touched; the server writes its log under the temp ops root.
  const http = require('http');
  const { spawn, spawnSync } = require('child_process');
  const opsRoot = path.join(temp, 'ops');
  const shareRoot = path.join(temp, 'share');
  const tokenFile = path.join(temp, 'channel-token.txt');
  const machineDir = path.join(opsRoot, 'inbox');
  fs.mkdirSync(machineDir, { recursive: true });
  fs.mkdirSync(path.join(shareRoot, 'inbox', 'fixture'), { recursive: true });
  fs.writeFileSync(tokenFile, 'fixture-token');
  const manifest = path.join(shareRoot, 'inbox', 'fixture', 'manifest.txt');
  fs.writeFileSync(manifest, 'cmd-one\n');
  // Ask the OS for a free loopback port instead of deriving one from the PID. With a derived
  // port a concurrent suite (or a leftover fixture) can own the same port, the spawned shelf
  // exits on EADDRINUSE, and the health probe silently hits the other listener -- an innocent
  // run then fails with a status/diff that says nothing about this test. Bind-test, release,
  // and hand the port to the shelf immediately.
  const port = await new Promise((resolve, reject) => {
    const probe = require('net').createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const assigned = probe.address().port;
      probe.close(() => resolve(assigned));
    });
  });
  const server = spawn(process.execPath, [
    path.join(WS_ROOT, 'publish-pipeline/scripts/deploy_http_server.js'),
    '--port', String(port), '--listen', '127.0.0.1', '--ops-root', opsRoot,
    '--share-root', shareRoot, '--token-file', tokenFile, '--machine-token-dir', path.join(opsRoot, 'tokens'),
    '--no-require-machine-tokens',
  ], { env: { ...process.env, WB_REQUIRE_MACHINE_TOKENS: '0' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  function request(pathname, headers) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: pathname, headers }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.setTimeout(15000, () => req.destroy(new Error('fixture request timeout')));
    });
  }
  try {
    let healthy = false;
    for (let i = 0; i < 80 && !healthy; i++) {
      try { healthy = (await request('/health')).status === 200; } catch (_e) { await sleep(100); }
    }
    assert.equal(healthy, true, 'fixture shelf did not start on port ' + port);
    const auth = { 'x-wb-token': 'fixture-token' };
    await checkAsync('the shelf rejects a missing token', async () => {
      const r = await request('/dl/inbox/fixture/manifest.txt');
      assert.equal(r.status, 401);
    });
    let stamp = 0, size = 0;
    await checkAsync('a manifest response carries the freshness header', async () => {
      const r = await request('/dl/inbox/fixture/manifest.txt', auth);
      assert.equal(r.status, 200);
      assert.equal(r.body, 'cmd-one\n');
      stamp = Number(r.headers['x-wb-manifest-ms']);
      size = Buffer.byteLength(r.body);
      assert(stamp > 0, 'missing x-wb-manifest-ms');
    });
    await checkAsync('an idle long poll ends with 204 and the idle marker', async () => {
      const started = Date.now();
      const r = await request(`/dl/inbox/fixture/manifest.txt?wait=1&since=${stamp}&len=${size}`, auth);
      assert.equal(r.status, 204);
      assert.equal(r.headers['x-wb-poll'], 'idle');
      assert(Date.now() - started >= 700);
    });
    await checkAsync('a long poll returns the manifest as soon as it changes', async () => {
      const started = Date.now();
      const pending = request(`/dl/inbox/fixture/manifest.txt?wait=5&since=${stamp}&len=${size}`, auth);
      setTimeout(() => fs.appendFileSync(manifest, 'cmd-two\n'), 150);
      const r = await pending;
      assert.equal(r.status, 200);
      assert.match(r.body, /cmd-two/);
      assert(Date.now() - started < 4000);
    });

    function putFile(pathname, buffer) {
      return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'PUT', headers: Object.assign({ 'content-length': buffer.length }, auth) }, (res) => {
          let body = '';
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.setTimeout(15000, () => req.destroy(new Error('fixture PUT timeout')));
        req.end(buffer);
      });
    }
    const git = fs.existsSync(path.join(WS_ROOT, 'runtime/git/cmd/git.exe')) ? path.join(WS_ROOT, 'runtime/git/cmd/git.exe') : 'git';
    // `git commit <pathspec>` exports GIT_INDEX_FILE pointing at the real repo's temporary
    // next-index (that is how the pre-commit gate itself is invoked). If the fixture git
    // commands inherit it, `git add` writes into the real index and the fixture commit then
    // references objects only the real repo has -- git exits 1 and an innocent suite goes red.
    // Fixture repos must see a clean git environment, not the outer commit's.
    const gitEnv = Object.assign({}, process.env);
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE']) delete gitEnv[key];
    const source = path.join(temp, 'bundle-source');
    const bare = path.join(opsRoot, 'fixture', 'WorkbuddyWorkSpace-Fixture.git');
    fs.mkdirSync(source, { recursive: true });
    const g = (args, cwd) => {
      const r = spawnSync(git, args, { cwd: cwd || source, encoding: 'utf8', windowsHide: true, env: gitEnv });
      assert.equal(r.status, 0, args.join(' ') + ': ' + String(r.stderr || ''));
      return String(r.stdout || '').trim();
    };
    g(['init', '-q', '-b', 'main']);
    g(['config', 'user.email', 'user@example.com']);
    g(['config', 'user.name', 'fixture']);
    // Windows: `git commit` can auto-trigger `git maintenance run`, whose background worker
    // leaves HEAD.lock/packed-refs.lock/objects/maintenance.lock behind for a moment. rmSync in
    // the teardown then races it and fails with EPERM, which used to fail an otherwise green
    // suite. The fixture never needs housekeeping, so switch it off at the source.
    g(['config', 'gc.auto', '0']);
    g(['config', 'maintenance.auto', 'false']);
    fs.writeFileSync(path.join(source, 'a.txt'), 'one\n');
    g(['add', 'a.txt']); g(['commit', '-q', '-m', 'one']);
    const firstSha = g(['rev-parse', 'HEAD']);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    assert.equal(spawnSync(git, ['init', '--bare', '-q', bare], { encoding: 'utf8', windowsHide: true, env: gitEnv }).status, 0);
    g(['--git-dir', bare, 'config', 'gc.auto', '0'], temp);
    g(['--git-dir', bare, 'config', 'maintenance.auto', 'false'], temp);
    g(['push', '-q', bare, 'main:main']);
    await checkAsync('the shelf advertises the bare repo HEAD', async () => {
      const r = await request('/bundle/fixture/head', auth);
      assert.equal(r.status, 200);
      assert.equal(r.body.trim(), firstSha);
    });
    await checkAsync('an incremental bundle built with --not advances the bare HEAD', async () => {
      fs.appendFileSync(path.join(source, 'a.txt'), 'two\n');
      g(['add', 'a.txt']); g(['commit', '-q', '-m', 'two']);
      const secondSha = g(['rev-parse', 'HEAD']);
      const bundleFile = path.join(temp, 'incremental.bundle');
      g(['bundle', 'create', bundleFile, 'main', '--not', firstSha]);
      const put = await putFile('/bundle/fixture', fs.readFileSync(bundleFile));
      assert.equal(put.status, 200, put.body);
      assert.match(put.body, /fetched/);
      assert.equal(g(['--git-dir', bare, 'rev-parse', 'main'], temp), secondSha);
    });
  } finally {
    try { server.kill(); } catch (_e) {}
    // 等子进程真的退出再让外层删目录：kill() 只是发信号，句柄未释放时删除必 EPERM。
    await new Promise((resolve) => {
      if (server.exitCode !== null) { resolve(); return; }
      const timer = setTimeout(resolve, 3000);
      server.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }

  check('the shelf wires the bounded waiter and the freshness header', () => {
    const source = fs.readFileSync(path.join(WS_ROOT, 'publish-pipeline/scripts/deploy_http_server.js'), 'utf8');
    assert.match(source, /require\('\.\.\/lib\/inbox-wait'\)/);
    assert.match(source, /MAX_MANIFEST_WAITERS = 16/);
    assert.match(source, /waitForChange\(\{ file: real, sinceMs, seenLen, waitMs:/);
    assert.match(source, /'x-wb-manifest-ms'/);
    assert.match(source, /manifestWaiters < MAX_MANIFEST_WAITERS/);
    assert.match(source, /handleRequest\(req, res, url, query\)/);
    assert.match(source, /new URLSearchParams/);
  });
  check('the poller opts in only after the shelf proves the header', () => {
    const source = fs.readFileSync(path.join(WS_ROOT, 'publish-pipeline/scripts/wb_poll_inbox.ps1'), 'utf8');
    assert.match(source, /\[ValidateRange\(0,30\)\] \[int\] \$LongPollSec/);
    assert.match(source, /function Get-ManifestUrl/);
    assert.match(source, /x-wb-manifest-ms/);
    assert.match(source, /httpCode -eq '204'/);
    assert.match(source, /if \(\$script:pollWaited\) \{ continue \}/);
    // The park bound lives twice: ValidateRange in the poller, Math.min in the shelf. A bigger
    // poller bound would be clamped silently, so the deployed task would park less than its own
    // command line claims -- pin the pair instead of trusting a comment to keep them aligned.
    const shelf = fs.readFileSync(path.join(WS_ROOT, 'publish-pipeline/scripts/deploy_http_server.js'), 'utf8');
    const shelfMax = /Math\.max\(0, Math\.min\((\d+), Number\(query\.get\('wait'\)\)/.exec(shelf);
    const pollerMax = /\[ValidateRange\(0,(\d+)\)\] \[int\] \$LongPollSec/.exec(source);
    assert.ok(shelfMax && pollerMax, 'park bound no longer parseable in shelf clamp or poller ValidateRange');
    assert.ok(Number(pollerMax[1]) <= Number(shelfMax[1]) && Number(pollerMax[1]) >= 20,
      `poller parks ${pollerMax[1]}s but shelf clamps at ${shelfMax[1]}s`);
    const curlCap = /--max-time (\d+) --noproxy '\*'[^|]*\$manifestUrl/.exec(source);
    assert.ok(curlCap && Number(curlCap[1]) > Number(pollerMax[1]),
      `curl --max-time ${curlCap ? curlCap[1] : 'unreadable'} must outlive the ${pollerMax[1]}s park`);
  });
  check('the uploader asks for the base and falls back to full history', () => {
    const source = fs.readFileSync(path.join(WS_ROOT, 'publish-pipeline/scripts/wb_up.ps1'), 'utf8');
    assert.match(source, /\$BaseUrl\/bundle\/\$Machine\/head/);
    assert.match(source, /bundleArgs \+= @\('--not',\$base\)/);
    assert.match(source, /incremental bundle failed - retrying with full history/);
  });
  check('the uploader skips the transport when the shelf already holds this commit', () => {
    // 1106 on example_d: the shelf advertised b725d95, the local main WAS b725d95, `--not` then
    // excluded every commit, git refused the empty bundle and the full-history fallback sent
    // 9,407,510 bytes for a branch that had not moved. Lift the decision out of the script and
    // run it, so a re-written condition that no longer skips is caught here, not in the pack size.
    const upPath = path.join(WS_ROOT, 'publish-pipeline/scripts/wb_up.ps1');
    const script = [
      "$ErrorActionPreference='Stop'",
      "$src=[IO.File]::ReadAllText('" + upPath + "')",
      // PS 5.1 reports Conditions.Count=0 on every IfStatementAst, so lift the real condition
      // text out of the source instead of the AST -- the assertion still runs the shipped code.
      "$m=[regex]::Match($src,'if\\s*\\((\\$base[^\\r\\n]*\\$headFull[^\\r\\n]*?)\\)')",
      "if(-not $m.Success){ throw 'skip condition not found in wb_up.ps1' }",
      "$cond=[scriptblock]::Create($m.Groups[1].Value)",
      "function Decide($base,$headFull){ return (& $cond) }",
      "'same=' + (Decide 'aaaa' 'aaaa')",
      "'moved=' + (Decide 'aaaa' 'bbbb')",
      "'noBase=' + (Decide '' 'bbbb')",
      "'noHead=' + (Decide 'aaaa' '')",
    ].join('\r\n');
    const probe = path.join(temp, 'skip-decide.ps1');
    fs.writeFileSync(probe, '\ufeff' + script, 'utf8');
    const r = spawnSync('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', probe],
      { encoding: 'utf8', timeout: 60000, windowsHide: true });
    const out = String(r.stdout || '').replace(/\r/g, '');
    assert.equal(r.status, 0, out + '\n' + String(r.stderr || ''));
    assert.match(out, /same=True/, out);
    assert.match(out, /moved=False/, out);
    assert.match(out, /noBase=False/, out);
    assert.match(out, /noHead=False/, out);
  });
  console.log(`inbox-wait: ${pass}/${pass} passed; temp files and a loopback shelf; no production access`);
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await removeWithRetry(temp);
});
