#!/usr/bin/env node
// auth_registry_fix.js -- set one enterprise x platform entry in the auth registry to authorized.
//
// WHY: see auth_cookie_probe.js. Use this ONLY after the probe proves the live instance is
//   logged in (cookies present / page shows the account). It records the correction with a
//   fresh authAt/sessionProbedAt and clears `err`, so the engine stops skipping the platform
//   as `needs-login`. It is a state correction from evidence, never a substitute for a real
//   login: if the probe says MISSING, log in (or re-scan the QR) instead.
//
// USAGE
//   node publish-pipeline/scripts/auth_registry_fix.js --ent <enterprise> --platform weixin [--expiry <epochMs|iso>]
//   node publish-pipeline/scripts/auth_registry_fix.js --ent <enterprise> --platform sohu --print
//
// OUTPUT
//   BEFORE <platform> status=<old>
//   AFTER  <platform> status=authorized exp=<value|kept> authAt=<iso>
// --print only shows the current entry (no write).
// ASCII-only source (PS 5.1 / GBK trap on the customer box).
const path = require('path');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) return process.argv[i + 1];
  return dflt;
}

// Boolean flags need their own helper: arg(name, false) cannot tell a bare `--flag` from an
// absent flag (1026: `--print` was silently ignored and the entry got rewritten).
function flag(name) { return process.argv.indexOf('--' + name) >= 0; }

const ROOT = path.resolve(__dirname, '..', '..');
const store = require(path.join(ROOT, 'publish-pipeline', 'auth-manager', 'store.js'));

const ent = arg('ent');
const platform = arg('platform');
const printOnly = flag('print');
if (!ent || !platform) {
  console.error('usage: auth_registry_fix.js --ent <enterprise> --platform <key> [--expiry <epochMs|iso>] [--print]');
  process.exit(2);
}

const state = store.loadState(ent) || {};
const before = state[platform] || {};
const iso = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
console.log('BEFORE ' + platform + ' status=' + before.status +
  (before.sessionExpiresAt ? ' exp=' + iso(before.sessionExpiresAt) : ''));

if (printOnly) process.exit(0);

let expiry = before.sessionExpiresAt || null;
const rawExpiry = arg('expiry');
if (rawExpiry) {
  const asNum = Number(rawExpiry);
  expiry = Number.isFinite(asNum) ? asNum : Date.parse(rawExpiry);
  if (!Number.isFinite(expiry)) { console.error('bad --expiry: ' + rawExpiry); process.exit(2); }
}

const now = Date.now();
state[platform] = Object.assign({}, before, {
  status: 'authorized',
  authAt: now,
  sessionProbedAt: now,
  err: null,
  sessionExpiresAt: expiry,
});
store.saveState(ent, state);

const after = (store.loadState(ent) || {})[platform] || {};
console.log('AFTER  ' + platform + ' status=' + after.status +
  (after.sessionExpiresAt ? ' exp=' + iso(after.sessionExpiresAt) : ' exp=null') +
  ' authAt=' + iso(after.authAt));
