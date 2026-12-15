'use strict';
// Bounded wait for an inbox manifest change (1106). The external poller asks the shelf to
// hold the request until the manifest is newer than `since` (or has a different length);
// the shelf answers as soon as it changes, otherwise 204 after the bound. Timing primitives
// are injectable so tests do not depend on wall-clock behavior.
const fs = require('fs');

function waitForChange(options, callback) {
  const file = options.file;
  const sinceMs = Number(options.sinceMs);
  const seenLen = options.seenLen === undefined ? NaN : Number(options.seenLen);
  const waitMs = Math.max(1, Number(options.waitMs) || 0);
  const stat = options.stat || ((p) => fs.statSync(p));
  const now = options.now || (() => Date.now());
  const setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer || ((t) => clearTimeout(t));
  const intervalMs = Math.max(25, Math.min(400, Number(options.intervalMs) || 400));
  const deadline = now() + waitMs;
  let done = false;
  let timer = null;
  const stop = () => {
    if (done) return;
    done = true;
    if (timer) clearTimer(timer);
    timer = null;
  };
  const finish = (result) => {
    if (done) return;
    stop();
    callback(result);
  };
  const check = () => {
    let info;
    try { info = stat(file); } catch (error) { return finish({ changed: false, missing: true, error }); }
    const mtimeMs = Math.floor(info.mtimeMs);
    const size = info.size;
    if (mtimeMs > sinceMs || (Number.isFinite(seenLen) && size !== seenLen)) {
      return finish({ changed: true, missing: false, mtimeMs, size });
    }
    if (now() >= deadline) {
      return finish({ changed: false, missing: false, idle: true, mtimeMs, size, waitedMs: waitMs });
    }
    timer = setTimer(check, Math.min(intervalMs, Math.max(1, deadline - now())));
  };
  // Always async: the caller can attach its response cleanup after receiving the ticket.
  timer = setTimer(check, 0);
  return { cancel: stop };
}

module.exports = { waitForChange };
