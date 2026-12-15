'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { withLock } = require('./file-lock');

function pidState(pid, probe = execFileSync) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  try {
    if (process.platform !== 'win32') {
      process.kill(pid, 0);
      return 'alive';
    }
    const output = probe('tasklist', ['/FO', 'CSV', '/NH'], {
      encoding: 'utf8', timeout: 3000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pids = [...output.matchAll(/^"[^"]+","(\d+)"/gm)].map(m => Number(m[1]));
    if (!pids.length) return 'unknown';
    return pids.includes(pid) ? 'alive' : 'dead';
  } catch (error) {
    return error.code === 'ESRCH' ? 'dead' : 'unknown';
  }
}

function read(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const record = JSON.parse(raw);
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0) {
    throw new Error('Invalid run lock; retained for reconciliation');
  }
  return record;
}

function acquire(file, probe = pidState) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const owner = crypto.randomUUID();
  return withLock(file, () => {
    const held = read(file);
    if (held) {
      const state = probe(held.pid);
      if (state === 'alive') return null;
      if (state !== 'dead') throw new Error('Run lock owner state unknown; refusing takeover');
      fs.unlinkSync(file);
    }
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now(), owner }), 'utf8');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    let released = false;
    return () => {
      if (released) return false;
      return withLock(file, () => {
        const current = read(file);
        released = true;
        if (!current || current.owner !== owner) return false;
        fs.unlinkSync(file);
        return true;
      });
    };
  });
}

module.exports = { acquire, pidState };
