'use strict';
const { Worker, isMainThread, parentPort } = require('worker_threads');
const crypto = require('crypto');

if (!isMainThread) {
  const ledger = require('./delivery-ledger');
  parentPort.on('message', ({ id, options }) => {
    try { parentPort.postMessage({ id, report: ledger.collect(options) }); }
    catch (error) { parentPort.postMessage({ id, error: error.message }); }
  });
}

function createReader({ workerFile = __filename, timeoutMs = 90000, cacheMs = 5000, maxEntries = 16 } = {}) {
  const pending = new Map();
  const cache = new Map();
  let worker = null, sequence = 0, closed = false;
  function fail(error, target) {
    if (worker !== target) return;
    worker = null;
    for (const job of pending.values()) { clearTimeout(job.timer); job.reject(error); }
    pending.clear();
    void target.terminate();
  }
  function ensureWorker() {
    if (worker) return worker;
    const target = new Worker(workerFile);
    worker = target;
    target.on('message', message => {
      if (worker !== target) return;
      const job = [...pending.values()].find(row => row.id === message.id);
      if (!job) return;
      pending.delete(job.key); clearTimeout(job.timer);
      if (message.error) job.reject(new Error(message.error));
      else if (!message.report || typeof message.report.generatedAt !== 'string') job.reject(new Error('Invalid delivery snapshot'));
      else {
        const { generatedAt, ...content } = message.report;
        const revision = crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
        const entry = { report: message.report, at: Date.now(), revision };
        cache.delete(job.key); cache.set(job.key, entry);
        while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
        job.resolve(view(entry, false));
      }
      if (!pending.size) target.unref();
    });
    target.on('error', error => fail(error, target));
    target.on('exit', code => fail(new Error('Delivery worker exited: ' + code), target));
    target.unref();
    return target;
  }
  function view(entry, cached) {
    return { ...entry.report, snapshot: { cached, ageMs: Date.now() - entry.at, revision: entry.revision } };
  }
  function read(options) {
    if (closed) return Promise.reject(new Error('Delivery reader closed'));
    const key = JSON.stringify(options);
    const cached = cache.get(key);
    if (cached && Date.now() - cached.at < cacheMs) return Promise.resolve(view(cached, true));
    if (pending.has(key)) return pending.get(key).promise;
    if (pending.size >= maxEntries) return Promise.reject(new Error('Delivery query queue full'));
    let target;
    try { target = ensureWorker(); }
    catch (error) { return Promise.reject(error); }
    const id = ++sequence;
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    const timer = setTimeout(() => fail(new Error('Delivery aggregation timed out'), target), timeoutMs);
    pending.set(key, { key, id, promise, resolve, reject, timer });
    target.ref();
    try { target.postMessage({ id, options }); }
    catch (error) { fail(error, target); }
    return promise;
  }
  async function close() {
    closed = true; cache.clear();
    const target = worker;
    if (target) { fail(new Error('Delivery reader closed'), target); await target.terminate(); }
  }
  return { read, close };
}

module.exports = { createReader };
