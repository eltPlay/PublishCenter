'use strict';
// background-spawn.js —— 「拉起后台子进程，并且**等它真的起来了**再回执」。
//
// 为什么要有（1102 J2）：9876 的「人工补发」原来 spawn 完立刻回 200 并带上 child.pid，
// 而 spawn 是异步的——node 路径坏了 / 被杀软拦住 / 参数非法时，`error` 事件在下一拍才来，
// 页面已经显示「已提交 manual-…（pid undefined）」，看板永远等不到这批，也不会有任何红字。
// 判据必须是「听到 spawn 事件才算起来」，`error` 当场回 500；退出码非 0 交给调用方写事件流。
//
// 用法：
//   const { spawnDetached } = require('./background-spawn');
//   const r = await spawnDetached({ exe, args, cwd, logFile, onExit: (code, signal, err) => {...} });
//   if (!r.ok) return json(res, 500, { error: r.error });
const fs = require('fs');
const { spawn } = require('child_process');

async function spawnDetached(opts) {
  const { exe, args, cwd, logFile, env, waitMs = 5000, onExit } = opts || {};
  if (!exe) return { ok: false, error: '缺少 exe' };
  let fd = null;
  try { fd = fs.openSync(logFile, 'w'); }
  catch (e) { return { ok: false, error: '日志文件打不开：' + String(e.message || e).slice(0, 120) }; }

  let child;
  try {
    child = spawn(exe, args || [], {
      cwd, stdio: ['ignore', fd, fd], detached: true, windowsHide: true,
      env: env || process.env
    });
  } catch (e) {
    try { fs.closeSync(fd); } catch (_) {}
    return { ok: false, error: String(e.message || e).slice(0, 160) };
  }

  const settled = await new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    child.once('spawn', () => finish({ ok: true }));
    child.once('error', (e) => finish({ ok: false, error: String((e && e.message) || e).slice(0, 160) }));
    // 兜底：两个事件都没来（极罕见）时不把 HTTP 请求永远挂着；仍按失败回，别谎报成功。
    const t = setTimeout(() => finish({ ok: false, error: `启动超时（${waitMs}ms 内既没有 spawn 也没有 error）` }), waitMs);
    if (t && t.unref) t.unref();
  });
  try { fs.closeSync(fd); } catch (_) {}          // 子进程已继承同一句柄，父进程不关就每提交漏一个 fd

  if (!settled.ok) return settled;

  // 起来之后的错误与退出码交给调用方（例如写进发布事件流，看板才看得见这批失败了）
  child.on('error', (e) => { try { if (onExit) onExit(null, null, e); } catch (_) {} });
  child.on('exit', (code) => { try { if (code) onExit && onExit(code, null, null); } catch (_) {} });
  child.unref();
  return { ok: true, pid: child.pid, child };
}

module.exports = { spawnDetached };
