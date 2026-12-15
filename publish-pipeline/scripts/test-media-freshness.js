'use strict';
// 1112 regression for lib/media-freshness.js. Both directions must be provable:
// a green case, a red case, and every fail-closed branch. Plus a mutation proof
// that a permanently-green judgement would be caught (an empty gate is theexact
// failure mode this module exists to prevent).
const assert = require('assert');
const F = require('../lib/media-freshness.js');

let n = 0;
const t = (name, fn) => { try { fn(); n++; } catch (e) { console.error('FAIL ' + name + ': ' + e.message); process.exitCode = 1; } };

const good = {
  configReadOk: true, mediaPresent: true,
  localHead: '289281b35e8fe543be0333be2d3976d1fa1fe65d',
  mediaHead: '1bc934b0d687c14e0414f448cabc35fe73786d82',
  revListOk: true, ahead: 0,
};

t('aligned medium -> ok', () => {
  const v = F.compute(good);
  assert.strictEqual(v.status, 'ok');
  assert.strictEqual(v.ahead, 0);
  assert.strictEqual(v.reason, null);
});

t('medium behind -> behind with count', () => {
  const v = F.compute(Object.assign({}, good, { ahead: 156 }));
  assert.strictEqual(v.status, 'behind');
  assert.strictEqual(v.ahead, 156);
});

t('config unreadable -> unknown (never clean)', () => {
  assert.strictEqual(F.compute(Object.assign({}, good, { configReadOk: false })).status, 'unknown');
});
t('medium absent -> unknown', () => {
  assert.strictEqual(F.compute(Object.assign({}, good, { mediaPresent: false })).status, 'unknown');
});
t('bare repo main unreadable -> unknown', () => {
  assert.strictEqual(F.compute(Object.assign({}, good, { mediaHead: null })).status, 'unknown');
});
t('local HEAD unreadable -> unknown', () => {
  assert.strictEqual(F.compute(Object.assign({}, good, { localHead: null })).status, 'unknown');
});
t('rev-list failed -> unknown', () => {
  assert.strictEqual(F.compute(Object.assign({}, good, { revListOk: false, ahead: null })).status, 'unknown');
});
t('ahead not a non-negative integer -> unknown', () => {
  for (const bad of ['abc', -1, 1.5, NaN, Infinity]) {
    assert.strictEqual(F.compute(Object.assign({}, good, { ahead: bad })).status, 'unknown', String(bad));
  }
});
t('no input at all -> unknown', () => {
  assert.strictEqual(F.compute().status, 'unknown');
});

// Mutation proof: swap in a judgement that always says ok. If the assertions
// above still pass, the gate is decorative and this must fail.
t('MUTATION: a never-red judgement is detected', () => {
  const fake = { compute: () => ({ status: 'ok', ahead: 0, reason: null }) };
  let caught = false;
  try {
    const v = fake.compute(Object.assign({}, good, { ahead: 156 }));
    assert.strictEqual(v.status, 'behind', 'mutant wrongly reported ok');
    assert.strictEqual(v.ahead, 156);
  } catch (_) { caught = true; }
  assert.strictEqual(caught, true, 'the assertions did not catch a permanently-green gate');
});

if (!process.exitCode) console.log('media-freshness: ' + n + '/' + n + ' OK');
