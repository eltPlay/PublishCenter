'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fork } = require('child_process');
const { acquire, pidState } = require('../lib/sq-run-lock');

if (process.argv[2] === '--child') {
  let release;
  process.on('message', message => {
    if (message === 'go') {
      try { release = acquire(process.argv[3]); process.send({ acquired: !!release }); }
      catch (error) { process.send({ error: error.message }); }
    } else if (message === 'release') {
      if (release) release();
      process.disconnect();
    }
  });
  process.send({ ready: true });
} else {
  (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-run-lock-'));
    const file = path.join(dir, 'round.lock');
    const children = [];
    let passed = 0;
    const test = (name, fn) => { fn(); passed++; console.log('PASS ' + name); };
    try {
      test('normal release and idempotency', () => {
        const release = acquire(file); assert.equal(typeof release, 'function');
        assert.equal(acquire(file), null); assert.equal(release(), true); assert.equal(release(), false);
      });
      test('live owner never expires by age', () => {
        fs.writeFileSync(file, JSON.stringify({pid:process.pid,ts:0}));
        assert.equal(acquire(file, () => 'alive'), null);
      });
      test('probe failure retains lock', () => {
        const raw = fs.readFileSync(file, 'utf8');
        assert.throws(() => acquire(file, () => 'unknown'), /unknown/);
        assert.equal(fs.readFileSync(file, 'utf8'), raw);
      });
      test('dead owner reclaimed, late release preserves successor', () => {
        const release = acquire(file, () => 'dead');
        fs.writeFileSync(file, JSON.stringify({pid:process.pid,owner:'successor'}));
        assert.equal(release(), false);
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).owner, 'successor');
      });
      test('corrupt lock fails closed', () => {
        fs.writeFileSync(file, '{broken'); assert.throws(() => acquire(file));
        assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
      });
      test('invalid owner fails closed', () => {
        fs.writeFileSync(file, '{"pid":0}'); assert.throws(() => acquire(file), /Invalid/);
      });
      if (process.platform === 'win32') {
        test('tasklist errors, empty and unparseable output are unknown', () => {
          assert.equal(pidState(42, () => { throw new Error('probe failed'); }), 'unknown');
          assert.equal(pidState(42, () => ''), 'unknown');
          assert.equal(pidState(42, () => 'access denied'), 'unknown');
        });
        test('tasklist matches exact numeric PID', () => {
          const rows = '"node.exe","142","Console","1","1 K"\r\n';
          assert.equal(pidState(142, () => rows), 'alive');
          assert.equal(pidState(42, () => rows), 'dead');
        });
      }
      fs.unlinkSync(file);
      const ready = [];
      const results = [];
      for (let i = 0; i < 6; i++) {
        const child = fork(__filename, ['--child', file], {stdio:['ignore','ignore','inherit','ipc']});
        children.push(child);
        ready.push(new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('message', message => message.ready ? resolve() : reject(new Error('not ready')));
        }));
        results.push(new Promise(resolve => child.on('message', message => {
          if ('acquired' in message || message.error) resolve(message);
        })));
      }
      const deadline = setTimeout(() => { for (const child of children) child.kill(); }, 20000);
      try {
        await Promise.all(ready);
        children.forEach(child => child.send('go'));
        const outcomes = await Promise.all(results);
        test('six concurrent launchers admit exactly one', () => {
          assert.equal(outcomes.filter(row => row.acquired).length, 1);
          assert.ok(outcomes.every(row => !row.error), JSON.stringify(outcomes));
        });
        const exits = children.map(child => new Promise(resolve => child.once('exit', resolve)));
        children.forEach(child => child.send('release'));
        await Promise.all(exits);
      } finally { clearTimeout(deadline); }
      test('concurrent owner released lock', () => assert.equal(fs.existsSync(file), false));
      console.log(`sq-run-lock: ${passed}/${passed} passed; isolated only`);
    } finally {
      for (const child of children) { if (child.exitCode === null) child.kill(); }
      fs.rmSync(dir, {recursive:true,force:true});
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
