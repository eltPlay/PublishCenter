'use strict';
// test-manual-submit-spawn.js —— 1102 J2 回归测试：人工补发必须「等进程真起来」再回执
//
// 为什么要有：旧实现 `child = spawn(...)` 之后**立刻**回 200 + child.pid 并 unref。
// spawn 是异步的：exe 不存在/被杀软拦住时，`error` 在下一拍才来，此时 HTTP 已经回了
// 「已提交 manual-…（pid undefined）」，页面转圈等一个永远不来的发布，看板也看不见这批。
// 本夹具用真的子进程验证 background-spawn 的契约（不启 9876、不发布任何东西）：
//   ① 坏 exe ⇒ ok:false（调用方据此回 500）
//   ② 正常进程 ⇒ ok:true + pid
//   ③ 退出码非 0 ⇒ onExit 被调用（调用方据此写事件流）
//   ④ 接线：server.js 真的用了它、回执用 sp.pid、退出码写进 feed
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-manual-submit-spawn.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { spawnDetached } = require('../lib/background-spawn');

const WS = path.join(__dirname, '..', '..');
const NODE = process.execPath;
let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'manual-spawn-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    // ❶ 机理：旧写法为什么骗人——spawn 返回时 pid 还没有
    {
      const c = spawn(path.join(TMP, 'definitely-missing.exe'), [], { stdio: 'ignore' });
      const err = await new Promise((res) => c.once('error', (e) => res(e)));
      assert('❶ 机理：坏 exe 时 spawn 当场给不出 pid（旧实现就是这样回了「已提交」）',
        c.pid === undefined && !!err, { pid: c.pid, err: String(err && err.message).slice(0, 80) });
    }

    // ❷ 坏 exe ⇒ ok:false（不是抛异常，也不是假成功）
    {
      const r = await spawnDetached({
        exe: path.join(TMP, 'definitely-missing.exe'), args: [],
        cwd: TMP, logFile: path.join(TMP, 'a.log'),
      });
      assert('❷ 坏 exe ⇒ ok:false 并带原因（调用方据此回 500）', r.ok === false && /ENOENT|not found|找不到/i.test(r.error || ''), r);
    }

    // ❸ 正常进程 ⇒ ok:true + 数字 pid
    {
      const script = path.join(TMP, 'ok.js');
      fs.writeFileSync(script, 'setTimeout(() => {}, 3000);', 'utf8');
      const r = await spawnDetached({ exe: NODE, args: [script], cwd: TMP, logFile: path.join(TMP, 'b.log') });
      assert('❸ 正常进程 ⇒ ok:true 且 pid 是数字', r.ok === true && Number.isInteger(r.pid), r);
      try { r.child.kill(); } catch (_) {}
    }

    // ❹ 退出码非 0 ⇒ onExit(code) 被调用（看板才有「这批失败」可看）
    {
      const script = path.join(TMP, 'fail.js');
      fs.writeFileSync(script, 'process.exit(3);', 'utf8');
      let exitCode = null;
      const r = await spawnDetached({
        exe: NODE, args: [script], cwd: TMP, logFile: path.join(TMP, 'c.log'),
        onExit: (code) => { exitCode = code; },
      });
      for (let i = 0; i < 60 && exitCode === null; i++) await sleep(50);
      assert('❹ 退出码 3 ⇒ onExit 收到 code=3', r.ok && exitCode === 3, { ok: r.ok, exitCode });
    }

    // ❺ 接线：server.js 用 spawnDetached、回 500、回执给真 pid、退出写事件流
    const srv = fs.readFileSync(process.env.SERVER_JS ? path.resolve(process.env.SERVER_JS)
      : path.join(WS, 'publish-pipeline', 'auth-manager', 'server.js'), 'utf8');
    assert('❺ server.js 用 spawnDetached 拉起发布进程', /const sp = await spawnDetached\(/.test(srv), null);
    assert('❺ 起不来时回 500（不是 200 + pid undefined）', /if \(!sp\.ok\) return json\(res, 500/.test(srv), null);
    assert('❺ 回执里的 pid 来自 sp.pid', /pid: sp\.pid/.test(srv), null);
    assert('❺ 退出码非 0 写进发布事件流', /phase: 'run-end'[\s\S]{0,160}failed: 1/.test(srv), null);
  } finally {
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  }
  console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
