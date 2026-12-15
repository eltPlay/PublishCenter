'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_DIR = path.resolve(__dirname, '..', 'auth-state', 'safety', 'claims');
const ownedClaims = new Map();

function invalid(message) {
  const error = new TypeError(message);
  error.code = 'TASK_INVALID';
  return error;
}

function ioError(operation, file, cause) {
  const error = new Error(`Task claim IO error during ${operation} at ${file}: ${cause.code || cause.name}: ${cause.message}`);
  error.code = 'TASK_IO';
  error.file = file;
  error.cause = cause;
  return error;
}

function nonempty(value, name) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalid(`${name} must be a nonempty string`);
  }
  return value;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

function resolveClaim(spec, opts = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw invalid('spec must be an object');
  }
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw invalid('opts must be an object');
  }
  const customer = nonempty(spec.customer, 'customer');
  const phase = nonempty(spec.phase, 'phase');
  let date = null;
  if ('date' in spec) {
    if (!validDate(spec.date)) throw invalid('date must be a valid YYYY-MM-DD calendar date');
    date = spec.date;
  }
  const dir = opts.dir === undefined ? DEFAULT_DIR : path.resolve(nonempty(opts.dir, 'dir'));
  const key = { customer, phase };
  if (date !== null) key.date = date;
  const digest = crypto.createHash('sha256').update(JSON.stringify([customer, phase, date]), 'utf8').digest('hex');
  return { key, customer, phase, date, dir, file: path.join(dir, `${digest}.json`) };
}

function claimPath(spec, opts) {
  return resolveClaim(spec, opts).file;
}

function confirmMissing(file, cause) {
  let candidate = file;
  while (true) {
    let info;
    try {
      info = fs.lstatSync(candidate);
    } catch (error) {
      if (error.code !== 'ENOENT') throw ioError('inspect', candidate, error);
      const parent = path.dirname(candidate);
      if (parent === candidate) throw ioError('read', file, cause);
      candidate = parent;
      continue;
    }
    if (candidate === file) throw ioError('read', file, cause);
    try {
      if (info.isSymbolicLink()) info = fs.statSync(candidate);
      if (!info.isDirectory()) throw new Error('Claim parent is not a directory');
    } catch (error) {
      throw ioError('inspect', candidate, error);
    }
    return null;
  }
}

function loadClaim(target) {
  let text;
  try {
    text = fs.readFileSync(target.file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return confirmMissing(target.file, error);
    throw ioError('read', target.file, error);
  }
  try {
    const record = JSON.parse(text);
    if (!record || typeof record !== 'object' || Array.isArray(record) || record.schema !== 1 ||
        record.customer !== target.customer || record.phase !== target.phase || record.date !== target.date ||
        !Number.isSafeInteger(record.ownerPid) || record.ownerPid <= 0 ||
        typeof record.token !== 'string' || !/^[a-f0-9]{64}$/.test(record.token) ||
        typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt)) ||
        new Date(record.createdAt).toISOString() !== record.createdAt) {
      throw new Error('Invalid claim record or mismatched claim key; lock retained');
    }
    return record;
  } catch (error) {
    throw ioError('decode', target.file, error);
  }
}

function readClaim(spec, opts) {
  return loadClaim(resolveClaim(spec, opts));
}

function forgetOwned(file, token) {
  const entry = ownedClaims.get(file);
  if (entry && entry.token === token) ownedClaims.delete(file);
  if (ownedClaims.size === 0) process.removeListener('exit', cleanupOwned);
}

function cleanupOwned() {
  for (const entry of Array.from(ownedClaims.values())) {
    try {
      releaseClaim(entry.key, entry.token, { dir: entry.dir });
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
    }
  }
}

function releaseClaim(spec, token, opts) {
  nonempty(token, 'token');
  const target = resolveClaim(spec, opts);
  const record = loadClaim(target);
  if (!record || record.token !== token) {
    forgetOwned(target.file, token);
    return false;
  }
  try {
    fs.unlinkSync(target.file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw ioError('release', target.file, error);
    forgetOwned(target.file, token);
    return false;
  }
  forgetOwned(target.file, token);
  return true;
}

function acquireClaim(spec, opts = {}) {
  const target = resolveClaim(spec, opts);
  const ownerPid = opts.ownerPid === undefined ? process.pid : opts.ownerPid;
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
    throw invalid('ownerPid must be a positive safe integer');
  }
  const token = crypto.randomBytes(32).toString('hex');
  const record = {
    schema: 1,
    date: target.date,
    customer: target.customer,
    phase: target.phase,
    ownerPid,
    token,
    createdAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(target.dir, { recursive: true });
  } catch (error) {
    throw ioError('mkdir', target.dir, error);
  }
  let fd;
  try {
    fd = fs.openSync(target.file, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw ioError('open', target.file, error);
    const busy = new Error(`Task already claimed at ${target.file}; verify the outcome and release with the original token`);
    busy.code = 'TASK_BUSY';
    busy.file = target.file;
    throw busy;
  }
  let failure;
  try {
    fs.writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8');
    fs.fsyncSync(fd);
  } catch (error) {
    failure = ioError('write/fsync', target.file, error);
  }
  try {
    fs.closeSync(fd);
  } catch (error) {
    if (!failure) failure = ioError('close', target.file, error);
    else failure.closeError = error;
  }
  // An incomplete lock remains fail-closed; no handle or exit cleanup is installed.
  if (failure) throw failure;
  if (ownerPid === process.pid) {
    if (ownedClaims.size === 0) process.on('exit', cleanupOwned);
    ownedClaims.set(target.file, { key: target.key, dir: target.dir, token });
  }
  return Object.freeze({
    file: target.file,
    token,
    release() {
      return releaseClaim(target.key, token, { dir: target.dir });
    },
  });
}

module.exports = { acquireClaim, releaseClaim, readClaim, claimPath, DEFAULT_DIR };
