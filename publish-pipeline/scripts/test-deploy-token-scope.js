'use strict';
// test-deploy-token-scope.js -- isolated fixture for per-machine channel tokens (1023).
//
// Starts real deploy_http_server.js processes on loopback ephemeral ports with TEMP-only
// ops/share roots. It never touches port 8443, production roots, scheduled tasks or real
// tokens; every spawned PID and the TEMP tree are owned by this test.
//
// Covers: missing/wrong token 401; shared token in non-strict mode; strict mode rejects
// shared; machine A may read /secret/A, write /ul/A, read /dl/inbox(-user)/A and reach
// /bundle/A (404 without a bare repo) while B is 403; shared /dl resources remain open;
// invalid/empty token files are ignored without crashing; the log never contains tokens.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SERVER = path.join(__dirname, 'deploy_http_server.js');
const NODE = process.execPath;
let pass = 0;
let fail = 0;
let tempRemoved = false;

function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  ' + String(detail).replace(/\s+/g, ' ').trim() : '')); }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function freePorts(n) {
  return new Promise((resolve, reject) => {
    const servers = [];
    const ports = [];
    let left = n;
    for (let i = 0; i < n; i++) {
      const s = net.createServer();
      s.on('error', reject);
      s.listen(0, '127.0.0.1', () => {
        ports.push(s.address().port);
        servers.push(s);
        if (--left === 0) {
          for (const x of servers) x.close();
          resolve(ports);
        }
      });
    }
  });
}

function request(port, method, urlPath, token, body) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (token !== undefined) headers['x-wb-token'] = token;
    let payload = null;
    if (body !== undefined) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      headers['content-length'] = payload.length;
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(5000, () => req.destroy(new Error('request timeout: ' + method + ' ' + urlPath)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Start a PUT, send only part of the declared body, then abort. Used to prove the upload
// path does not truncate/delete the previous good file (1029 B2).
function abortUpload(port, urlPath, token, partial, declared) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'PUT', path: urlPath,
      headers: { 'x-wb-token': token, 'content-length': declared },
    }, () => { /* response (if any) is irrelevant */ });
    req.on('error', () => resolve());
    setTimeout(() => {
      try { req.write(partial); } catch (_) {}
      setTimeout(() => { try { req.destroy(); } catch (_) {} resolve(); }, 80);
    }, 80);
  });
}

function startServer(label, port, extraArgs, env) {  const child = spawn(NODE, [SERVER, '--listen', '127.0.0.1', '--port', String(port)].concat(extraArgs), {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    // 每个夹具自己钉住宽松/严格：1026 起默认值来自 config.json，不显式覆盖的话，
    // 同一份测试在开了严格模式的公司机上会整片红（在别的机器上却全绿）。
    env: Object.assign({}, process.env, env || { WB_REQUIRE_MACHINE_TOKENS: '0' }),
  });
  child.fixtureLabel = label;
  child.stdoutText = '';
  child.stderrText = '';
  child.stdout.on('data', (d) => { child.stdoutText += d; });
  child.stderr.on('data', (d) => { child.stderrText += d; });
  return child;
}

async function waitHealth(child, port) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (exited(child)) throw new Error(child.fixtureLabel + ' exited early exit=' + child.exitCode + ' signal=' + child.signalCode + ': ' + child.stderrText);
    try {
      const res = await request(port, 'GET', '/health');
      if (res.status === 200) return;
    } catch (_) { /* server not accepting yet */ }
    await sleep(100);
  }
  throw new Error(child.fixtureLabel + ' did not become healthy: ' + child.stderrText);
}

function exited(child) {
  return !child || child.exitCode !== null || child.signalCode !== null;
}

function stopServer(child) {
  return new Promise((resolve) => {
    if (exited(child)) return resolve();
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', finish);
    try { child.kill(); } catch (_) { finish(); }
    const timer = setTimeout(() => {
      try { if (!exited(child)) child.kill('SIGKILL'); } catch (_) {}
      finish();
    }, 3000);
    timer.unref();
  });
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-token-scope-'));
  const ops = path.join(temp, 'ops');
  const share = path.join(temp, 'share');
  const tokenDir = path.join(ops, 'tokens');
  const sharedFile = path.join(temp, 'channel-token.txt');
  const logFile = path.join(temp, 'http-channel.log');
  const dirs = [
    path.join(ops, 'a'), path.join(ops, 'b'),
    path.join(ops, 'secrets', 'a'), path.join(ops, 'secrets', 'b'),
    tokenDir,
    path.join(share, 'inbox', 'a'), path.join(share, 'inbox', 'b'),
    path.join(share, 'inbox-user', 'a'), path.join(share, 'inbox-user', 'b'),
    path.join(share, 'updates'),
  ];
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });

  const sharedTok = 'shared-' + crypto.randomBytes(16).toString('hex');
  const tokA = 'a-' + crypto.randomBytes(16).toString('hex');
  const tokB = 'b-' + crypto.randomBytes(16).toString('hex');
  const badNameTok = 'bad-name-' + crypto.randomBytes(8).toString('hex');
  const upperNameTok = 'upper-name-' + crypto.randomBytes(8).toString('hex');
  // A mistaken copy can be named after the secret itself; warnings must not echo that name.
  const filenameSecret = crypto.randomBytes(16).toString('hex').toUpperCase();

  fs.writeFileSync(sharedFile, sharedTok + '\r\n', 'utf8');
  fs.writeFileSync(path.join(tokenDir, 'a.txt'), tokA + '\r\n', 'utf8');
  fs.writeFileSync(path.join(tokenDir, 'b.txt'), tokB + '\r\n', 'utf8');
  fs.writeFileSync(path.join(tokenDir, 'empty.txt'), '   \r\n', 'utf8');
  fs.writeFileSync(path.join(tokenDir, 'Bad Name.txt'), badNameTok + '\r\n', 'utf8');
  fs.writeFileSync(path.join(tokenDir, 'UPPER.txt'), upperNameTok + '\r\n', 'utf8');
  fs.writeFileSync(path.join(tokenDir, filenameSecret + '.txt'), 'not-the-token\r\n', 'utf8');

  fs.writeFileSync(path.join(share, 'updates', 'LATEST.txt'), 'fixture-v1\n', 'utf8');
  fs.writeFileSync(path.join(share, 'updates', 'payload.txt'), 'shared-updates-ok\n', 'utf8');
  fs.writeFileSync(path.join(share, 'inbox', 'a', 'manifest.txt'), 'cmd-a\n', 'utf8');
  fs.writeFileSync(path.join(share, 'inbox', 'b', 'manifest.txt'), 'cmd-b\n', 'utf8');
  fs.writeFileSync(path.join(share, 'inbox-user', 'a', 'manifest.txt'), 'user-a\n', 'utf8');
  fs.writeFileSync(path.join(share, 'inbox-user', 'b', 'manifest.txt'), 'user-b\n', 'utf8');
  fs.writeFileSync(path.join(ops, 'secrets', 'a', 'auth.txt'), 'secret-a\n', 'utf8');
  fs.writeFileSync(path.join(ops, 'secrets', 'b', 'auth.txt'), 'secret-b\n', 'utf8');

  const children = [];
  try {
    const ports = await freePorts(5);
    check('fixture ports are unique ephemeral and never 8443', new Set(ports).size === 5 && ports.every((p) => p !== 8443), ports.join(','));
    if (ports.includes(8443)) throw new Error('fixture refused to use the production port 8443');

    const common = ['--ops-root', ops, '--share-root', share, '--machine-token-dir', tokenDir];
    children.push(
      startServer('lenient', ports[0], common.concat(['--token-file', sharedFile])),
      startServer('strict', ports[1], common.concat(['--token-file', sharedFile, '--require-machine-tokens'])),
      startServer('no-shared', ports[2], common.concat(['--token-file', path.join(temp, 'missing-token.txt')])),
      startServer('no-token-dir', ports[3], ['--ops-root', ops, '--share-root', share, '--token-file', sharedFile,
        '--machine-token-dir', path.join(temp, 'missing-tokens')]),
      // 环境变量必须压过 config.json（不开命令行 flag 也算严格）——这条就是 1026 那次红的回归位。
      startServer('env-strict', ports[4], common.concat(['--token-file', sharedFile]), { WB_REQUIRE_MACHINE_TOKENS: '1' }));
    for (let i = 0; i < children.length; i++) await waitHealth(children[i], ports[i]);
    const healthAll = await Promise.all(ports.map((p) => request(p, 'GET', '/health')));
    check('all four servers healthy without auth', healthAll.every((x) => x.status === 200), healthAll.map((x) => x.status).join(','));

    let r = await request(ports[0], 'GET', '/health');
    check('/health is open without a token', r.status === 200 && r.body === 'ok', 'status=' + r.status);
    r = await request(ports[1], 'GET', '/health');
    check('strict mode keeps /health open', r.status === 200, 'status=' + r.status);

    r = await request(ports[0], 'GET', '/latest');
    check('no token -> 401', r.status === 401, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/latest', 'wrong-' + sharedTok);
    check('wrong token -> 401', r.status === 401, 'status=' + r.status);

    r = await request(ports[0], 'GET', '/latest', sharedTok);
    check('shared token works in non-strict mode', r.status === 200 && r.body.trim() === 'fixture-v1', 'status=' + r.status);
    r = await request(ports[1], 'GET', '/latest', sharedTok);
    check('strict mode rejects shared token', r.status === 401, 'status=' + r.status);

    r = await request(ports[1], 'GET', '/latest', tokA);
    check('strict mode accepts a machine token', r.status === 200 && r.body.trim() === 'fixture-v1', 'status=' + r.status);
    r = await request(ports[4], 'GET', '/latest', sharedTok);
    check('WB_REQUIRE_MACHINE_TOKENS=1 beats config default (shared token 401)', r.status === 401, 'status=' + r.status);
    r = await request(ports[4], 'GET', '/latest', tokB);
    check('env-strict server still accepts its machine token', r.status === 200 && r.body.trim() === 'fixture-v1', 'status=' + r.status);
    r = await request(ports[1], 'GET', '/secret/a/auth.txt', tokA);
    check('strict machine A reads /secret/a', r.status === 200 && r.body === 'secret-a\n', 'status=' + r.status);
    r = await request(ports[1], 'GET', '/secret/a/auth.txt', tokB);
    check('strict machine B cannot read /secret/a (403)', r.status === 403, 'status=' + r.status);
    r = await request(ports[1], 'GET', '/secret/b/auth.txt', tokB);
    check('strict machine B reads its own /secret/b', r.status === 200 && r.body === 'secret-b\n', 'status=' + r.status);

    r = await request(ports[0], 'GET', '/secret/a/auth.txt', tokA);
    check('machine A reads /secret/a', r.status === 200 && r.body === 'secret-a\n', 'status=' + r.status);
    r = await request(ports[0], 'GET', '/secret/b/auth.txt', tokA);
    check('machine A cannot read /secret/b (403)', r.status === 403, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/secret/b/auth.txt', sharedTok);
    check('legacy shared token still reads /secret/b', r.status === 200 && r.body === 'secret-b\n', 'status=' + r.status);

    r = await request(ports[0], 'PUT', '/ul/a/receipt.json', tokA, '{"ok":true}');
    const ulA = path.join(ops, 'return', 'a', 'receipt.json');
    check('machine A writes /ul/a', r.status === 200 && fs.existsSync(ulA) && fs.readFileSync(ulA, 'utf8') === '{"ok":true}', 'status=' + r.status);

    // 1029 P0：畸形 URL 只回 400，不能打死进程。
    r = await request(ports[0], 'GET', '/%zz', sharedTok);
    check('malformed %-escape -> 400 (not a process kill)', r.status === 400, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/%', sharedTok);
    check('lone % -> 400', r.status === 400, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/health');
    check('server still alive after malformed URLs', r.status === 200 && !exited(children[0]), 'status=' + r.status);

    // 1029 P0：8.3 短名别名必须拒绝（生产共享实测 INBOX-~1 可跨机读 inbox-user）。
    r = await request(ports[0], 'GET', '/dl/INBOX-~1/b/manifest.txt', tokA);
    check('8.3 short-name alias is rejected (403)', r.status === 403, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/dl/inbox-user/A~1/manifest.txt', tokA);
    check('short-name alias inside a lane is rejected (403)', r.status === 403, 'status=' + r.status);

    // 1029 B2：上传中断不得删掉上一份好回执，也不得留下 .tmp。
    fs.writeFileSync(ulA, '{"old":true}', 'utf8');
    await abortUpload(ports[0], '/ul/a/receipt.json', tokA, 'partial', 4096);
    await sleep(300);
    check('aborted upload keeps the previous good file', fs.readFileSync(ulA, 'utf8') === '{"old":true}', fs.readFileSync(ulA, 'utf8'));
    const leftovers = fs.readdirSync(path.join(ops, 'return', 'a')).filter((n) => n.includes('.tmp.'));
    check('aborted upload leaves no temp file', leftovers.length === 0, leftovers.join(','));

    r = await request(ports[0], 'PUT', '/ul/b/receipt.json', tokA, '{"ok":true}');
    check('machine A cannot write /ul/b (403)', r.status === 403 && !fs.existsSync(path.join(ops, 'return', 'b', 'receipt.json')), 'status=' + r.status);
    r = await request(ports[0], 'PUT', '/ul/tokens/probe.txt', sharedTok, 'x');
    check('token directory is not a machine (shared /ul/tokens -> 403)', r.status === 403 && !fs.existsSync(path.join(ops, 'return', 'tokens', 'probe.txt')), 'status=' + r.status);

    r = await request(ports[0], 'GET', '/dl/inbox/a/manifest.txt', tokA);
    check('machine A reads /dl/inbox/a', r.status === 200 && r.body.trim() === 'cmd-a', 'status=' + r.status);
    r = await request(ports[0], 'GET', '/dl/inbox/b/manifest.txt', tokA);
    check('machine A cannot read /dl/inbox/b (403)', r.status === 403, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/dl/inbox-user/a/manifest.txt', tokA);
    check('machine A reads /dl/inbox-user/a', r.status === 200 && r.body.trim() === 'user-a', 'status=' + r.status);
    r = await request(ports[0], 'GET', '/dl/inbox-user/b/manifest.txt', tokA);
    check('machine A cannot read /dl/inbox-user/b (403)', r.status === 403, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/dl/inbox/a/%2e%2e/b/manifest.txt', tokA);
    check('machine A cannot traverse inbox scope with .. (403)', r.status === 403, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/dl/inbox/a/..%5Cb/manifest.txt', tokA);
    check('machine A cannot traverse inbox scope with backslash (403)', r.status === 403, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/dl/updates/%2e%2e/inbox/b/manifest.txt', tokA);
    check('machine A cannot reach B via a non-inbox /dl prefix (403)', r.status === 403, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/dl/updates/payload.txt', tokA);
    check('shared /dl/updates remains open to machine tokens', r.status === 200 && r.body.trim() === 'shared-updates-ok', 'status=' + r.status);
    r = await request(ports[1], 'GET', '/dl/inbox/b/manifest.txt', tokA);
    check('strict mode enforces inbox scope too', r.status === 403, 'status=' + r.status);

    r = await request(ports[0], 'PUT', '/bundle/a', tokA, 'not-a-real-bundle');
    check('machine A reaches /bundle/a (404 no bare repo, not 403)', r.status === 404, 'status=' + r.status);
    r = await request(ports[0], 'PUT', '/bundle/b', tokA, 'not-a-real-bundle');
    check('machine A cannot push /bundle/b (403)', r.status === 403, 'status=' + r.status);

    r = await request(ports[0], 'GET', '/latest', badNameTok);
    check('invalid token file name is ignored (401)', r.status === 401, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/latest', upperNameTok);
    check('uppercase token file name is ignored (401)', r.status === 401, 'status=' + r.status);
    r = await request(ports[0], 'GET', '/latest', '');
    check('empty presented token (empty file ignored) -> 401', r.status === 401, 'status=' + r.status);
    const dupTok = 'dup-' + crypto.randomBytes(8).toString('hex');
    fs.writeFileSync(path.join(tokenDir, 'dup1.txt'), dupTok + '\r\n', 'utf8');
    fs.writeFileSync(path.join(tokenDir, 'dup2.txt'), dupTok + '\r\n', 'utf8');
    r = await request(ports[0], 'GET', '/latest', dupTok);
    check('duplicate token for two machines -> 401 (ambiguous identity)', r.status === 401, 'status=' + r.status);
    fs.unlinkSync(path.join(tokenDir, 'dup1.txt'));
    fs.unlinkSync(path.join(tokenDir, 'dup2.txt'));

    r = await request(ports[2], 'GET', '/latest', sharedTok);
    check('missing shared token fails closed (401)', r.status === 401, 'status=' + r.status);
    r = await request(ports[2], 'GET', '/secret/a/auth.txt', tokA);
    check('non-strict machine token works without shared token file', r.status === 200 && r.body === 'secret-a\n', 'status=' + r.status);

    r = await request(ports[3], 'GET', '/latest', sharedTok);
    check('missing machine-token dir does not break shared mode', r.status === 200, 'status=' + r.status);
    r = await request(ports[3], 'GET', '/secret/a/auth.txt', tokA);
    check('missing machine-token dir means machine token 401', r.status === 401, 'status=' + r.status);

    check('servers survived damaged token files and all requests', children.every((c) => !exited(c)),
      children.map((c) => c.fixtureLabel + '=exit:' + c.exitCode + '/sig:' + c.signalCode).join(','));

    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const leaked = [sharedTok, tokA, tokB, badNameTok, upperNameTok, filenameSecret].filter((t) => log.includes(t));
    check('channel log contains no token values', leaked.length === 0, 'leaked=' + leaked.length);
    check('invalid token file name is not echoed into the log', !log.includes(filenameSecret));
    check('legacy shared use is logged as a warning', log.includes('legacy-token'));
    check('damaged token files produce a one-time warning', log.includes('machine-token file ignored'));
  } finally {
    for (const c of children) await stopServer(c);
    const alive = children.filter((c) => !exited(c));
    if (alive.length) console.log(alive.map((c) => c.fixtureLabel + ': ' + c.stderrText).join('\n'));
    check('all fixture servers exited', alive.length === 0, alive.map((c) => c.fixtureLabel).join(','));

    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); tempRemoved = !fs.existsSync(temp); }
    catch (e) { console.log('cleanup error: ' + e.message); }
    check('TEMP fixture directory removed', tempRemoved, temp);
  }
}

main().then(() => {
  console.log('RESULT assertions=' + (pass + fail) + ' pass=' + pass + ' fail=' + fail + '; tempRemoved=' + tempRemoved);
  process.exitCode = fail ? 1 : 0;
}).catch((e) => {
  console.error('FIXTURE ERROR: ' + (e && e.stack ? e.stack : e));
  console.log('RESULT assertions=' + (pass + fail) + ' pass=' + pass + ' fail=' + (fail + 1));
  process.exitCode = 1;
});
