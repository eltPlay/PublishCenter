'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { acquireClaim, releaseClaim, readClaim, claimPath, DEFAULT_DIR } = require('../lib/task-claim');
const CLI = path.join(__dirname, 'task_claim.js');

function worker() {
  const [, , , mode, dir, encoded] = process.argv;
  const spec = JSON.parse(encoded);
  if (mode === 'race') {
    process.on('message', (message) => {
      if (message === 'claim') {
        try {
          const handle = acquireClaim(spec, { dir });
          process.send({ type: 'result', status: 0, file: handle.file, token: handle.token, pid: process.pid });
        } catch (error) {
          process.send({ type: 'result', status: error.code === 'TASK_BUSY' ? 2 : 3, error: error.message });
        }
      } else if (message === 'exit') {
        process.exit(0);
      }
    });
    process.send({ type: 'ready' });
    return;
  }
  const handle = acquireClaim(spec, { dir });
  if (mode === 'replaced-exit') {
    const record = readClaim(spec, { dir });
    record.token = crypto.randomBytes(32).toString('hex');
    record.ownerPid = Number(process.env.TASK_CLAIM_TEST_PARENT);
    fs.writeFileSync(handle.file, `${JSON.stringify(record)}\n`, 'utf8');
  }
  process.stdout.write(`${JSON.stringify({ file: handle.file, token: handle.token, pid: process.pid })}\n`, () => {
    if (mode !== 'natural-exit') process.exit(0);
  });
}

function deadline(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 10000);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function raceWorker(dir, spec) {
  const child = spawn(process.execPath, [__filename, '--worker', 'race', dir, JSON.stringify(spec)], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr += data; });
  child.stdout.resume();
  const message = (type) => new Promise((resolve, reject) => {
    const onMessage = (value) => { if (value.type === type) { cleanup(); resolve(value); } };
    const onExit = () => { cleanup(); reject(new Error(`Worker exited before ${type}: ${stderr}`)); };
    const cleanup = () => {
      child.removeListener('message', onMessage);
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
    };
    const onError = (error) => { cleanup(); reject(error); };
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
  });
  const ready = message('ready');
  const result = message('result');
  ready.catch(() => {});
  result.catch(() => {});
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  return { child, ready, result, closed, stderr: () => stderr };
}

async function runTests() {
  const parent = os.tmpdir();
  const root = fs.mkdtempSync(path.join(parent, 'task-claim-test-'));
  const opts = { dir: path.join(root, 'claims') };
  const base = { customer: `夹具企业-${path.basename(root)}`, phase: 'fixture-phase', date: '2040-02-29' };
  const spec = (phase) => ({ ...base, phase });
  const handles = [];
  const baselineListeners = process.listenerCount('exit');
  let passed = 0;
  let failed = 0;
  const take = (key, options = opts) => {
    const handle = acquireClaim(key, options);
    handles.push(handle);
    return handle;
  };
  const code = (expected) => (error) => error.code === expected;
  const io = (error) => error.code === 'TASK_IO' && error.code !== 'TASK_BUSY' && /IO error/.test(error.message);
  const cli = (command, key, extra = [], dir = opts.dir) => {
    const args = [CLI, command, '--customer', key.customer, '--phase', key.phase, '--dir', dir];
    if ('date' in key) args.push('--date', key.date);
    return spawnSync(process.execPath, [...args, ...extra], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  };
  const json = (result, status = 0) => {
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (status === 0) {
      assert.equal(result.stderr, '');
      assert.equal(result.stdout.trim().split('\n').length, 1);
      return JSON.parse(result.stdout);
    }
    assert.equal(result.stdout, '');
    return JSON.parse(result.stderr);
  };
  const check = async (name, test) => {
    try {
      await test();
      passed++;
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${name}: ${error.stack}`);
    }
  };

  try {
    await check('module-relative default, SHA256 full tuple and UTF8/LF sources', () => {
      assert.equal(DEFAULT_DIR, path.resolve(__dirname, '..', 'auth-state', 'safety', 'claims'));
      const digest = crypto.createHash('sha256').update(JSON.stringify([base.customer, base.phase, base.date])).digest('hex');
      assert.equal(claimPath(base, opts), path.join(opts.dir, `${digest}.json`));
      assert.equal(claimPath(base), path.join(DEFAULT_DIR, `${digest}.json`));
      const variants = [
        { customer: 'a/b', phase: 'c' }, { customer: 'a', phase: 'b/c' },
        { customer: 'A', phase: 'c' }, { customer: 'a ', phase: 'c' },
        { customer: '\u00e9', phase: 'c' }, { customer: 'e\u0301', phase: 'c' },
        { customer: 'a|b', phase: 'c' }, { customer: 'a', phase: 'b|c' },
      ];
      assert.equal(new Set(variants.map((key) => claimPath(key, opts))).size, variants.length);
      for (const file of [path.join(__dirname, '..', 'lib', 'task-claim.js'), CLI, __filename]) {
        const bytes = fs.readFileSync(file);
        assert.notEqual(bytes.subarray(0, 3).toString('hex'), 'efbbbf');
        assert.equal(bytes.includes(13), false, `CR found in ${file}`);
        assert.deepEqual(Buffer.from(bytes.toString('utf8'), 'utf8'), bytes);
      }
    });

    await check('strict nonempty keys and Gregorian date validation', () => {
      for (const value of [null, [], 'bad', {}, { ...base, customer: '' }, { ...base, phase: ' \t' },
        { ...base, customer: 7 }, { ...base, phase: null }]) {
        assert.throws(() => acquireClaim(value, opts), code('TASK_INVALID'));
      }
      for (const date of [undefined, null, '', '2040-2-29', '2040-02-30', '1900-02-29', '2041-02-29',
        '0000-01-01', '2040-00-01', '2040-13-01', '2040-01-00', '2040-04-31', '2040-02-29T00:00:00Z']) {
        assert.throws(() => acquireClaim({ ...base, date }, opts), code('TASK_INVALID'));
      }
      for (const date of ['0001-01-01', '2000-02-29', '2040-02-29', '9999-12-31']) {
        assert.match(claimPath({ ...base, date }, opts), /[a-f0-9]{64}\.json$/);
      }
      assert.equal(fs.existsSync(opts.dir), false);
    });

    await check('invalid owner PID/options cannot create a lock', () => {
      for (const ownerPid of [0, -1, 1.5, '12', null, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => acquireClaim(base, { ...opts, ownerPid }), code('TASK_INVALID'));
      }
      for (const options of [null, [], { dir: '' }, { dir: ' ' }, { dir: 123 }]) {
        assert.throws(() => acquireClaim(base, options), code('TASK_INVALID'));
      }
      assert.equal(fs.existsSync(opts.dir), false);
    });

    await check('wx only, complete JSON and fsync before handle, exit listener removed', () => {
      const key = spec('durable');
      const file = claimPath(key, opts);
      const originalOpen = fs.openSync;
      const originalSync = fs.fsyncSync;
      const flags = [];
      let synced = false;
      fs.openSync = (name, flag, ...rest) => {
        if (name === file) flags.push(flag);
        return originalOpen(name, flag, ...rest);
      };
      fs.fsyncSync = (fd) => {
        const record = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.deepEqual(Object.keys(record).sort(), ['schema', 'date', 'customer', 'phase', 'ownerPid', 'token', 'createdAt'].sort());
        assert.equal(record.ownerPid, process.pid);
        assert.equal(record.customer, base.customer);
        assert.equal(record.date, base.date);
        assert.match(record.token, /^[a-f0-9]{64}$/);
        originalSync(fd);
        synced = true;
      };
      let handle;
      try {
        handle = take(key);
      } finally {
        fs.openSync = originalOpen;
        fs.fsyncSync = originalSync;
      }
      assert.equal(synced, true);
      assert.deepEqual(flags.filter((flag) => flag !== 'r'), ['wx']);
      assert.equal(readClaim(key, opts).token, handle.token);
      assert.equal(process.listenerCount('exit'), baselineListeners + 1);
      assert.equal(handle.release(), true);
      assert.equal(process.listenerCount('exit'), baselineListeners);
    });

    await check('same-key contention has exactly one winner', () => {
      const key = spec('single-process-race');
      const handle = take(key);
      for (let i = 0; i < 10; i++) assert.throws(() => acquireClaim(key, opts), code('TASK_BUSY'));
      assert.equal(readClaim(key, opts).token, handle.token);
      handle.release();
    });

    await check('customer, phase and explicit date are separate dimensions', () => {
      const keys = [base, { ...base, customer: `${base.customer}-other` }, spec('other-phase'), { ...base, date: '2040-03-01' }];
      const held = keys.map((key) => take(key));
      assert.equal(new Set(held.map((handle) => handle.file)).size, keys.length);
      held.forEach((handle) => handle.release());
      assert.equal(process.listenerCount('exit'), baselineListeners);
    });

    await check('undated resource key survives a simulated day change', () => {
      const key = { customer: base.customer, phase: 'geo-single-session-fixture' };
      const OriginalDate = Date;
      let day = '2040-02-29T23:59:59.000Z';
      global.Date = class extends OriginalDate {
        constructor(...args) { super(...(args.length ? args : [day])); }
        static now() { return OriginalDate.parse(day); }
      };
      let handle;
      try {
        const before = claimPath(key, opts);
        handle = take(key);
        assert.equal(readClaim(key, opts).date, null);
        day = '2040-03-01T00:00:01.000Z';
        assert.equal(claimPath(key, opts), before);
        assert.throws(() => acquireClaim(key, opts), code('TASK_BUSY'));
        assert.notEqual(before, claimPath({ ...key, date: '2040-03-01' }, opts));
      } finally {
        global.Date = OriginalDate;
        if (handle) handle.release();
      }
    });

    await check('two independent processes race: one winner, one TASK_BUSY', async () => {
      const key = spec('two-process-race');
      const workers = [raceWorker(opts.dir, key), raceWorker(opts.dir, key)];
      try {
        await deadline(Promise.all(workers.map((item) => item.ready)), 'workers ready');
        workers.forEach((item) => item.child.send('claim'));
        const results = await deadline(Promise.all(workers.map((item) => item.result)), 'workers claim');
        assert.deepEqual(results.map((item) => item.status).sort(), [0, 2]);
        const winner = results.find((item) => item.status === 0);
        assert.equal(readClaim(key, opts).ownerPid, winner.pid);
        assert.equal(readClaim(key, opts).token, winner.token);
        assert.throws(() => acquireClaim(key, opts), code('TASK_BUSY'));
        workers.forEach((item) => item.child.send('exit'));
        const exits = await deadline(Promise.all(workers.map((item) => item.closed)), 'workers exit');
        assert.ok(exits.every((item) => item.code === 0));
        assert.ok(workers.every((item) => item.stderr() === ''));
        assert.equal(readClaim(key, opts), null);
      } finally {
        for (const item of workers) {
          if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill();
        }
        await deadline(Promise.all(workers.map((item) => item.closed)), 'worker cleanup');
      }
    });

    await check('empty, malformed and wrong-schema locks fail closed', () => {
      const key = spec('corrupt');
      const file = claimPath(key, opts);
      for (const text of ['', '{broken', '{}', 'null', '[]']) {
        fs.writeFileSync(file, text, 'utf8');
        assert.throws(() => acquireClaim(key, opts), code('TASK_BUSY'));
        assert.throws(() => readClaim(key, opts), io);
        assert.throws(() => releaseClaim(key, 'wrong-token', opts), io);
        assert.equal(fs.readFileSync(file, 'utf8'), text);
      }
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      assert.throws(() => acquireClaim(key, opts), code('TASK_BUSY'));
      assert.throws(() => readClaim(key, opts), io);
      fs.rmdirSync(file);
    });

    await check('age never permits deletion or automatic reacquisition', () => {
      const key = spec('old-lock');
      const handle = take(key);
      const record = readClaim(key, opts);
      record.createdAt = '2000-01-01T00:00:00.000Z';
      fs.writeFileSync(handle.file, JSON.stringify(record), 'utf8');
      const before = fs.readFileSync(handle.file, 'utf8');
      assert.throws(() => acquireClaim(key, opts), code('TASK_BUSY'));
      assert.equal(fs.readFileSync(handle.file, 'utf8'), before);
      handle.release();
    });

    await check('wrong token and mismatched key never delete another lock', () => {
      const key = spec('release-owner');
      const other = spec('release-other');
      const handle = take(key);
      const original = fs.readFileSync(handle.file, 'utf8');
      assert.equal(releaseClaim(key, 'wrong-token', opts), false);
      assert.equal(fs.readFileSync(handle.file, 'utf8'), original);
      const otherFile = claimPath(other, opts);
      fs.writeFileSync(otherFile, original, 'utf8');
      assert.throws(() => releaseClaim(other, handle.token, opts), io);
      assert.equal(fs.readFileSync(otherFile, 'utf8'), original);
      fs.unlinkSync(otherFile);
      handle.release();
    });

    await check('release is idempotent and stale handles cannot remove a new owner', () => {
      const key = spec('idempotent');
      const first = take(key);
      assert.equal(first.release(), true);
      assert.equal(first.release(), false);
      const second = take(key);
      assert.notEqual(first.token, second.token);
      assert.equal(first.release(), false);
      assert.equal(readClaim(key, opts).token, second.token);
      assert.equal(releaseClaim(key, second.token, opts), true);
      assert.equal(second.release(), false);
      assert.throws(() => releaseClaim(key, '', opts), code('TASK_INVALID'));
    });

    await check('handle snapshots caller spec/options, not mutable references', () => {
      const key = spec('snapshot');
      const options = { ...opts };
      const handle = take(key, options);
      key.customer = 'changed';
      key.phase = 'changed';
      options.dir = path.join(root, 'never-created');
      assert.equal(handle.release(), true);
      assert.equal(fs.existsSync(handle.file), false);
      assert.equal(fs.existsSync(options.dir), false);
    });

    await check('read/status/release of missing lock create no directories', () => {
      const absent = { dir: path.join(root, 'absent', 'claims') };
      const key = spec('missing');
      assert.equal(readClaim(key, absent), null);
      assert.equal(releaseClaim(key, 'original-token', absent), false);
      const status = json(cli('status', key, [], absent.dir));
      assert.equal(status.claimed, false);
      assert.equal(status.claim, null);
      assert.equal(fs.existsSync(path.join(root, 'absent')), false);
    });

    await check('parent-PID CLI lock survives short CLI exit and supports explicit release', () => {
      const key = spec('python-parent-cli');
      const pidArgs = ['--owner-pid', String(process.pid)];
      const record = json(cli('claim', key, pidArgs));
      assert.equal(record.ownerPid, process.pid);
      assert.equal(record.token, readClaim(key, opts).token);
      const before = fs.readFileSync(record.file, 'utf8');
      const status = json(cli('status', key));
      assert.equal(status.claimed, true);
      assert.equal(status.claim.token, record.token);
      assert.equal(fs.readFileSync(record.file, 'utf8'), before);
      assert.equal(json(cli('claim', key, pidArgs), 2).error, 'TASK_BUSY');
      assert.equal(json(cli('release', key, [...pidArgs, '--token', 'wrong-token'])).released, false);
      assert.equal(readClaim(key, opts).token, record.token);
      assert.equal(json(cli('release', key, [...pidArgs, '--token', record.token])).released, true);
      assert.equal(json(cli('release', key, [...pidArgs, '--token', record.token])).released, false);
      assert.equal(readClaim(key, opts), null);
    });

    await check('undated CLI parent claim is a shared resource lock', () => {
      const key = { customer: base.customer, phase: 'undated-cli' };
      const record = json(cli('claim', key, ['--owner-pid', String(process.pid)]));
      assert.equal(record.date, null);
      assert.equal(record.file, claimPath(key, opts));
      assert.equal(releaseClaim(key, record.token, opts), true);
    });

    await check('natural exit and process.exit clean self-owned locks without finally', () => {
      for (const mode of ['natural-exit', 'explicit-exit']) {
        const key = spec(mode);
        const result = spawnSync(process.execPath, [__filename, '--worker', mode, opts.dir, JSON.stringify(key)], {
          encoding: 'utf8', timeout: 10000, windowsHide: true,
        });
        const record = json(result);
        assert.notEqual(record.pid, process.pid);
        assert.equal(fs.existsSync(record.file), false);
      }
    });

    await check('exit cleanup refuses a replacement token', () => {
      const key = spec('replacement-on-exit');
      const result = spawnSync(process.execPath, [__filename, '--worker', 'replaced-exit', opts.dir, JSON.stringify(key)], {
        encoding: 'utf8', timeout: 10000, windowsHide: true,
        env: { ...process.env, TASK_CLAIM_TEST_PARENT: String(process.pid) },
      });
      const prior = json(result);
      const replacement = readClaim(key, opts);
      assert.notEqual(replacement.token, prior.token);
      assert.equal(replacement.ownerPid, process.pid);
      assert.equal(releaseClaim(key, prior.token, opts), false);
      assert.equal(releaseClaim(key, replacement.token, opts), true);
    });

    await check('foreign owner PID installs no current-process exit listener', () => {
      const key = spec('foreign-owner');
      const handle = take(key, { ...opts, ownerPid: process.pid + 1 });
      assert.equal(process.listenerCount('exit'), baselineListeners);
      assert.equal(readClaim(key, opts).ownerPid, process.pid + 1);
      handle.release();
    });

    await check('CLI rejects unknown command/options, force, invalid PID/date and duplicates', () => {
      const key = spec('cli-invalid');
      const invalidCalls = [
        ['unknown', []], ['claim', []], ['release', []], ['status', ['--force']],
        ['claim', ['--owner-pid', '0']], ['claim', ['--owner-pid', '1.5']],
        ['claim', ['--owner-pid', '9007199254740992']], ['claim', ['--owner-pid', '12x']],
        ['status', ['--bogus', 'x']], ['status', ['--customer', 'duplicate']],
        ['status', ['positional']], ['status', ['--token', 'x']], ['status', ['--owner-pid']],
      ];
      for (const [command, args] of invalidCalls) assert.equal(json(cli(command, key, args), 3).error, 'TASK_INVALID');
      assert.equal(json(cli('claim', { ...key, date: '2040-02-30' }, ['--owner-pid', String(process.pid)]), 3).error, 'TASK_INVALID');
      assert.equal(fs.existsSync(claimPath(key, opts)), false);
    });

    await check('corrupt CLI status is an IO error and does not repair the lock', () => {
      const key = spec('cli-corrupt');
      const file = claimPath(key, opts);
      fs.writeFileSync(file, '', 'utf8');
      assert.equal(json(cli('status', key), 3).error, 'TASK_IO');
      assert.equal(json(cli('claim', key, ['--owner-pid', String(process.pid)]), 2).error, 'TASK_BUSY');
      assert.equal(fs.readFileSync(file, 'utf8'), '');
      fs.unlinkSync(file);
    });

    await check('real non-directory IO failure is not TASK_BUSY (API and CLI)', () => {
      const blocker = path.join(root, 'not-a-directory');
      fs.writeFileSync(blocker, 'fixture', 'utf8');
      const key = spec('blocked-dir');
      assert.throws(() => acquireClaim(key, { dir: blocker }), io);
      assert.throws(() => readClaim(key, { dir: path.join(blocker, 'child') }), io);
      const error = json(cli('claim', key, ['--owner-pid', String(process.pid)], blocker), 3);
      assert.equal(error.error, 'TASK_IO');
      assert.equal(fs.readFileSync(blocker, 'utf8'), 'fixture');
    });

    await check('EACCES on open/read/release is visible IO, not BUSY or absent', () => {
      const key = spec('permission-denied');
      const denied = () => { const error = new Error('fixture access denied'); error.code = 'EACCES'; throw error; };
      const originalOpen = fs.openSync;
      try {
        fs.openSync = denied;
        assert.throws(() => acquireClaim(key, opts), (error) => io(error) && error.cause.code === 'EACCES');
      } finally { fs.openSync = originalOpen; }
      const handle = take(key);
      const originalRead = fs.readFileSync;
      try {
        fs.readFileSync = denied;
        assert.throws(() => readClaim(key, opts), io);
        assert.throws(() => releaseClaim(key, handle.token, opts), io);
      } finally { fs.readFileSync = originalRead; }
      const originalUnlink = fs.unlinkSync;
      try {
        fs.unlinkSync = denied;
        assert.throws(() => handle.release(), io);
      } finally { fs.unlinkSync = originalUnlink; }
      assert.equal(readClaim(key, opts).token, handle.token);
      assert.equal(handle.release(), true);
    });

    await check('failed write/fsync return no handle, retain lock and register no exit cleanup', () => {
      for (const operation of ['writeFileSync', 'fsyncSync', 'closeSync']) {
        const key = spec(`failed-${operation}`);
        const original = fs[operation];
        fs[operation] = (...args) => {
          if (operation === 'closeSync') original(...args);
          const error = new Error(`fixture ${operation} failure`);
          error.code = 'EIO';
          throw error;
        };
        try {
          assert.throws(() => acquireClaim(key, opts), (error) => io(error) && error.cause.code === 'EIO');
        } finally { fs[operation] = original; }
        assert.equal(process.listenerCount('exit'), baselineListeners);
        const file = claimPath(key, opts);
        assert.equal(fs.existsSync(file), true);
        assert.throws(() => acquireClaim(key, opts), code('TASK_BUSY'));
        fs.unlinkSync(file);
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    for (const handle of handles) handle.release();
    if (fs.existsSync(root) || process.listenerCount('exit') !== baselineListeners) {
      failed++;
      console.error('FAIL fixture or exit-listener cleanup');
    } else {
      console.log('Fixtures removed: yes; exit listeners restored: yes; default directory never written');
    }
  }
  console.log(`Tests: ${passed}/${passed + failed} passed`);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[2] === '--worker') worker();
else runTests().catch((error) => { console.error(error.stack); process.exitCode = 1; });
