'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { createStreamer } = require('../lib/feed-stream');
const { WS_ROOT } = require('../lib/wsroot');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-stream-'));
const file = path.join(temp, 'publish-feed.jsonl');
let pass = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function checkAsync(name, fn) { await fn(); pass++; console.log('PASS ' + name); }
function check(name, fn) { fn(); pass++; console.log('PASS ' + name); }

function makePair() {
  const req = new EventEmitter();
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = null;
  res.frames = '';
  res.destroyed = false;
  res.ended = false;
  res.writableLength = 0;
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers; };
  res.write = (chunk) => { res.frames += String(chunk); return true; };
  res.end = () => { res.ended = true; };
  res.destroy = () => { res.destroyed = true; res.ended = true; };
  return { req, res };
}
function writeLine(text) { fs.appendFileSync(file, text + '\n', 'utf8'); }
function events(res, kind) {
  return res.frames.split('\n\n').filter((block) => block.includes('event: ' + kind));
}

(async () => {
  fs.writeFileSync(file, '');
  const streamer = createStreamer({ file, pollMs: 40, keepAliveMs: 150, maxClients: 2, highWaterBytes: 64 });

  await checkAsync('hello reports the cursor at the current end of file', async () => {
    writeLine(JSON.stringify({ phase: 'run-start', ts: 1 }));
    const { req, res } = makePair();
    assert.equal(streamer.add(req, res), true);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['Content-Type'], /^text\/event-stream/);
    assert.equal(res.headers['Cache-Control'], 'no-cache, no-store, must-revalidate');
    const hello = events(res, 'hello');
    assert.equal(hello.length, 1);
    const payload = JSON.parse(hello[0].split('data: ')[1]);
    assert.equal(payload.cursor, fs.statSync(file).size);
    assert.equal(payload.maxClients, 2);
    streamer.close();
    req.emit('close');
  });

  await checkAsync('a line appended after connect is pushed with its byte offset', async () => {
    streamer.close();
    const { req, res } = makePair();
    streamer.add(req, res);
    const before = fs.statSync(file).size;
    const evt = { phase: 'item-end', status: 'ok' };
    writeLine(JSON.stringify(evt));
    await sleep(150);
    const pushed = events(res, 'feed');
    assert.equal(pushed.length, 1, res.frames);
    assert.deepEqual(JSON.parse(pushed[0].split('data: ')[1]), evt);
    const id = Number(pushed[0].match(/id: (\d+)/)[1]);
    assert.equal(id, before + Buffer.byteLength(JSON.stringify(evt) + '\n'));
    req.emit('close');
    streamer.close();
  });

  await checkAsync('a cursor from zero replays what the client missed', async () => {
    streamer.close();
    writeLine(JSON.stringify({ phase: 'run-end' }));
    const size = fs.statSync(file).size;
    const { req, res } = makePair();
    streamer.add(req, res, 0);
    await sleep(150);
    const pushed = events(res, 'feed');
    assert.equal(pushed.length, 3, res.frames);
    assert.equal(events(res, 'hello')[0].split('data: ')[1].includes('"cursor":0'), true);
    const id = Number(pushed[pushed.length - 1].match(/id: (\d+)/)[1]);
    assert.equal(id, size);
    req.emit('close');
    streamer.close();
  });

  await checkAsync('a truncated file resets the client to a full snapshot', async () => {
    streamer.close();
    const { req, res } = makePair();
    streamer.add(req, res, 0);
    await sleep(120);
    fs.writeFileSync(file, JSON.stringify({ phase: 'after-prune' }) + '\n');
    await sleep(150);
    const resets = events(res, 'reset');
    assert.equal(resets.length, 1, res.frames);
    assert.equal(JSON.parse(resets[0].split('data: ')[1]).reason, 'truncated');
    const pushed = events(res, 'feed');
    assert.equal(JSON.parse(pushed[pushed.length - 1].split('data: ')[1]).phase, 'after-prune');
    req.emit('close');
    streamer.close();
  });

  await checkAsync('an idle client keeps the connection warm with comments', async () => {
    streamer.close();
    const { req, res } = makePair();
    streamer.add(req, res);
    await sleep(400);
    assert.match(res.frames, /: ping\n\n/);
    req.emit('close');
    streamer.close();
  });

  await checkAsync('the client cap refuses extra streams instead of piling up', async () => {
    streamer.close();
    const a = makePair(), b = makePair(), c = makePair();
    assert.equal(streamer.add(a.req, a.res), true);
    assert.equal(streamer.add(b.req, b.res), true);
    assert.equal(streamer.add(c.req, c.res), false);
    assert.equal(streamer.count, 2);
    a.req.emit('close');
    assert.equal(streamer.add(c.req, c.res), true);
    b.req.emit('close');
    c.req.emit('close');
    streamer.close();
  });

  await checkAsync('a slow client is dropped rather than queued without bound', async () => {
    streamer.close();
    const { req, res } = makePair();
    streamer.add(req, res, 0);
    res.writableLength = 10 * 1024;   // 高于夹具的 64 B 高水位
    const before = streamer.count;
    writeLine(JSON.stringify({ phase: 'burst' }));
    await sleep(150);
    assert.equal(res.destroyed, true);
    assert.equal(streamer.count, before - 1);
    req.emit('close');
    streamer.close();
  });

  await checkAsync('close ends every client and stops the timers', async () => {
    const a = makePair(), b = makePair();
    streamer.add(a.req, a.res);
    streamer.add(b.req, b.res);
    streamer.close();
    assert.equal(streamer.count, 0);
    assert.equal(a.res.ended && b.res.ended, true);
    const before = a.res.frames.length;
    writeLine(JSON.stringify({ phase: 'after-close' }));
    await sleep(150);
    assert.equal(a.res.frames.length, before);
  });

  check('9876 wires the stream route and releases it on shutdown', () => {
    const source = fs.readFileSync(path.join(WS_ROOT, 'publish-pipeline/auth-manager/server.js'), 'utf8');
    assert.match(source, /require\('\.\.\/lib\/feed-stream'\)/);
    assert.match(source, /createStreamer\(\{ file: feed\.FEED_FILE \}\)/);
    assert.match(source, /p === '\/api\/publish\/feed\/stream' && req\.method === 'GET'/);
    assert.match(source, /req\.headers\['last-event-id'\]/);
    assert.match(source, /实时通道已满/);
    assert.match(source, /deliveryReader\.close\(\); feedStreamer\.close\(\)/);
  });
  check('the page consumes the stream and slows its fallback poll', () => {
    const page = fs.readFileSync(path.join(WS_ROOT, 'publish-pipeline/auth-manager/public/index-unified.html'), 'utf8');
    assert.match(page, /new EventSource\('\/api\/publish\/feed\/stream'\)/);
    assert.match(page, /addEventListener\('feed'/);
    assert.match(page, /feedStreamOk \? 60000 : 15000/);
    assert.match(page, /startFeedStream\(\)/);
  });

  console.log(`feed-stream: ${pass}/${pass} passed; temp event file and fake sockets`);
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});
