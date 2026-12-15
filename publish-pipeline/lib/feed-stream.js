'use strict';
// feed-stream.js —— 9876 看板的 SSE 推送（1106）。
//
// 数据源与 GET /api/publish/feed 完全相同（publish-feed.jsonl，由 index.js 追加），本模块只做
// 「文件尾部增量 → SSE 帧」，不改事件语义、不新增第二份状态。
//
// 为什么按字节偏移做游标：页面断线重连时浏览器会自动带 `Last-Event-ID`，服务端从那个偏移补发
// 漏掉的行，补完再接实时——这样「推送断了」不会变成「看板少了几条而没人知道」。文件被裁剪变短时
// 偏移失去意义，这时发 `reset`，让页面回落到整份快照。
//
// 边界：连接数有上限（宁少不拖垮 9876，页面拿不到流就照旧 5 秒轮询）；单客户端积压过大直接断开
// 由浏览器重连补发；所有定时器 unref，绝不把进程留住。
const fs = require('fs');

const DEFAULTS = {
  maxClients: 8,
  pollMs: 700,
  keepAliveMs: 20000,
  maxReadBytes: 256 * 1024,
  highWaterBytes: 512 * 1024,
};

function sseFrame(event, data, id) {
  const parts = [];
  if (id !== undefined && id !== null) parts.push('id: ' + id);
  if (event) parts.push('event: ' + event);
  parts.push('data: ' + data);
  return parts.join('\n') + '\n\n';
}

function createStreamer(options = {}) {
  const cfg = Object.assign({}, DEFAULTS, options);
  const clients = new Set();
  let timer = null;
  let sweeper = null;

  const sizeOf = () => { try { return fs.statSync(cfg.file).size; } catch (e) { return -1; } };

  function stopTimers() {
    if (timer) { clearInterval(timer); timer = null; }
    if (sweeper) { clearInterval(sweeper); sweeper = null; }
  }
  function ensureTimers() {
    if (timer) return;
    timer = setInterval(tick, cfg.pollMs);
    if (timer.unref) timer.unref();
    sweeper = setInterval(keepAlive, cfg.keepAliveMs);
    if (sweeper.unref) sweeper.unref();
  }

  function write(client, frame) {
    if (client.closed) return false;
    if (Number(client.res.writableLength || 0) > cfg.highWaterBytes) {
      // 慢客户端不排队：断开后浏览器会带 Last-Event-ID 重连，缺的行按偏移补发。
      client.closed = true;
      clients.delete(client);
      try { client.res.destroy(); } catch (e) { /* already gone */ }
      if (!clients.size) stopTimers();
      return false;
    }
    try { client.res.write(frame); return true; }
    catch (e) { client.closed = true; clients.delete(client); if (!clients.size) stopTimers(); return false; }
  }

  function tail(client) {
    const size = sizeOf();
    if (size < 0) { client.missing = true; return; }
    if (size < client.offset) {
      client.offset = 0;
      write(client, sseFrame('reset', JSON.stringify({ reason: 'truncated', size }), 0));
    }
    if (client.offset >= size) { client.offset = size; return; }
    let end = Math.min(size, client.offset + cfg.maxReadBytes);
    let handle = null;
    try {
      handle = fs.openSync(cfg.file, 'r');
      const length = end - client.offset;
      const buffer = Buffer.alloc(length);
      fs.readSync(handle, buffer, 0, length, client.offset);
      let consumed = 0;
      const lines = buffer.toString('utf8').split('\n');
      // 最后一行可能是写了一半的：只投递以换行结束的完整行，半行留到下一轮。
      const complete = lines.length - 1;
      for (let i = 0; i < complete; i++) {
        const line = lines[i];
        consumed += Buffer.byteLength(line + '\n');
        if (!line.trim()) continue;
        write(client, sseFrame('feed', line, client.offset + consumed));
      }
      client.offset += consumed;
    } catch (e) {
      client.error = e.message;
    } finally {
      if (handle !== null) { try { fs.closeSync(handle); } catch (e) { /* ignore */ } }
    }
  }

  function tick() {
    for (const client of Array.from(clients)) tail(client);
  }
  function keepAlive() {
    for (const client of Array.from(clients)) write(client, ': ping\n\n');
  }

  return {
    get count() { return clients.size; },
    // 返回 false 表示已满/文件读不到以外的拒绝；调用方据此回 503，页面继续用轮询。
    add(req, res, cursor) {
      if (clients.size >= cfg.maxClients) return false;
      const size = sizeOf();
      const start = (typeof cursor === 'number' && Number.isFinite(cursor) && cursor >= 0 && cursor <= size) ? Math.floor(cursor) : size;
      const client = { res, offset: start, closed: false, missing: false, error: null };
      clients.add(client);
      ensureTimers();
      try {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 3000\n\n');
        res.write(sseFrame('hello', JSON.stringify({ cursor: start, size, clients: clients.size, maxClients: cfg.maxClients, pollMs: cfg.pollMs }), start));
      } catch (e) {
        client.closed = true;
        clients.delete(client);
        if (!clients.size) stopTimers();
        return false;
      }
      const drop = () => {
        if (client.closed) return;
        client.closed = true;
        clients.delete(client);
        if (!clients.size) stopTimers();
      };
      req.on('close', drop);
      res.on('error', drop);
      tail(client);
      return true;
    },
    close() {
      for (const client of Array.from(clients)) {
        client.closed = true;
        try { client.res.end(); } catch (e) { /* already gone */ }
      }
      clients.clear();
      stopTimers();
    },
  };
}

module.exports = { createStreamer, sseFrame };
