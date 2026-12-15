'use strict';
// test-sq-unstick-guard.js —— 1102 I3 回归测试：解卡守卫按「活跃证据」判，不按进程年龄判
//
// 为什么要有：1102 的旧实现两层都看年龄——
//   · 锁层看锁文件 mtime（心跳每 60 秒刷，这一层本来是对的）；
//   · 兜底层「任何 index.js --publish 的 node 进程超过 12 分钟都杀掉」——健康的 50 篇批次要跑
//     约 2 小时，第 13 分钟就被 `killed stale publish node` 处决，而且它连平台都不看。
// 判据改成：锁的 beat/mtime、progress.json 的 mtime 任何一处新鲜就算活着；兜底只认顺企进程，
// 且必须「没有新鲜锁 + 进度也停了」才动手。全程用 --dry 跑，不杀任何真进程。
//
// 跑法：runtime\node\node.exe publish-pipeline\scripts\test-sq-unstick-guard.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const WS = path.join(__dirname, '..', '..');
const NODE = path.join(WS, 'runtime', 'node', 'node.exe');
const GUARD = process.env.UNSTICK_JS ? path.resolve(process.env.UNSTICK_JS) : path.join(__dirname, 'sq_unstick_guard.js');

let pass = 0, fail = 0;
function assert(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sq-unstick-'));
const kids = [];
function fakePublish(name) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), 'setTimeout(() => {}, 120000);\n', 'utf8');
  const batch = path.join(dir, 'example_a-1102-a9-sq.json');
  fs.writeFileSync(batch, '{"items":[]}', 'utf8');
  const p = spawn(NODE, [path.join(dir, 'index.js'), '--publish', batch], { stdio: 'ignore' });
  kids.push(p);
  return p.pid;
}
function root(name) {
  const r = path.join(TMP, name);
  fs.mkdirSync(path.join(r, 'publish-pipeline', 'auth-state', 'locks'), { recursive: true });
  return r;
}
function lock(r, file, obj, mtimeMs) {
  const f = path.join(r, 'publish-pipeline', 'auth-state', 'locks', file);
  fs.writeFileSync(f, JSON.stringify(obj, null, 1), 'utf8');
  if (mtimeMs) fs.utimesSync(f, new Date(mtimeMs), new Date(mtimeMs));
  return f;
}
function progress(r, mtimeMs) {
  const f = path.join(r, 'publish-pipeline', 'progress.json');
  fs.writeFileSync(f, '{}', 'utf8');
  if (mtimeMs) fs.utimesSync(f, new Date(mtimeMs), new Date(mtimeMs));
}
function run(r, extra) {
  const res = spawnSync(NODE, [GUARD, '--root', r, '--dry'].concat(extra || []), { encoding: 'utf8', timeout: 60000 });
  return ((res.stdout || '') + (res.stderr || '')).trim();
}
const alive = (pid) => {
  const r = spawnSync('tasklist', ['/FI', 'PID eq ' + pid, '/NH'], { encoding: 'utf8' });
  return String(r.stdout || '').includes(String(pid));
};

try {
  // ① 健康的长批次：锁新鲜（beat 每 60 秒回写）⇒ 即使进程年龄超阈值也不许动
  {
    const pid = fakePublish('healthy');
    const r = root('healthy');
    lock(r, 'example_a-shunqi-a1.lock', { pid, ent: '示例企业A1', platform: 'shunqi', beat: Date.now(), ts: Date.now() }, Date.now());
    progress(r, Date.now());
    const out = run(r, ['--max-age-min', '0.001']);
    assert('① 新鲜锁 + 刚写进度 ⇒ 一个都不杀', !new RegExp('WOULD-KILL[^\\n]*pid=' + pid + '\\b').test(out), out);
    assert('① 明确说「有批次在干活」而不是静默跳过', /刚更新|持有新鲜锁/.test(out), out);
    assert('① dry-run 真的没杀（进程还活着）', alive(pid), pid);
  }

  // ② 真卡住：锁在、beat 停在 30 分钟前、进程还活着 ⇒ 报该杀
  {
    const pid = fakePublish('stale');
    const r = root('stale');
    const old = Date.now() - 30 * 60e3;
    lock(r, 'example_a-shunqi-a2.lock', { pid, ent: '示例企业A2', platform: 'shunqi', beat: old, ts: old }, old);
    progress(r, old);
    const out = run(r);
    assert('② beat 停 30 分钟 ⇒ WOULD-KILL 该 pid', new RegExp('WOULD-KILL pid=' + pid).test(out), out);
    assert('② 同时报 WOULD-UNLINK 该锁', /WOULD-UNLINK example_a-shunqi-a2\.lock/.test(out), out);
    assert('② dry-run 没真杀', alive(pid), pid);
  }

  // ③ 进程已死：只删锁，不谎称杀过谁
  {
    const r = root('dead');
    const old = Date.now() - 30 * 60e3;
    lock(r, 'example_a-shunqi-a3.lock', { pid: 999999, ent: '示例企业A3', platform: 'shunqi' }, old);
    progress(r, old);
    const out = run(r);
    assert('③ 死 pid ⇒ dead pid 并删锁', /dead pid=999999/.test(out) && /WOULD-UNLINK example_a-shunqi-a3\.lock/.test(out), out);
    assert('③ 没有报杀', !/WOULD-KILL/.test(out), out);
  }

  // ④ 白名单：非顺企的旧锁一律不碰（旧实现会按 mtime 删掉任何 *.lock? 保持只碰 shunqi）
  {
    const pid = fakePublish('other');
    const r = root('other');
    const old = Date.now() - 60 * 60e3;
    lock(r, 'example_a-douyin-a1.lock', { pid, ent: '示例企业A1', platform: 'douyin', beat: old }, old);
    progress(r, old);
    const out = run(r);
    assert('④ 非顺企锁不碰', !/WOULD-KILL/.test(out) && !/douyin/.test(out), out);
  }

  // ⑤ 兜底层不再按年龄处决健康进程：顺企发布进程 + 新鲜锁 ⇒ 跳过
  //    （这条就是 1102 的现场：第 13 分钟杀掉正在跑的 50 篇批次）
  {
    const pid = fakePublish('running');
    const r = root('running');
    lock(r, 'example_a-shunqi-a4.lock', { pid, ent: '示例企业A4', platform: 'shunqi', beat: Date.now() }, Date.now());
    // 进度故意做旧：好让兜底扫描真的跑起来，从而验证「持有新鲜锁 ⇒ 跳过」这条分支
    progress(r, Date.now() - 30 * 60e3);
    const out = run(r, ['--max-age-min', '0.001']);
    assert('⑤ 进程年龄超阈值但持有新鲜锁 ⇒ 不杀', !new RegExp('WOULD-KILL[^\\n]*pid=' + pid + '\\b').test(out), out);
    assert('⑤ 点名在跳过它（不是静默放过）', new RegExp('skip pid=' + pid).test(out), out);
  }

  // ⑥ 兜底层该动手时仍动手：顺企进程、无锁、进度停在 30 分钟前
  {
    const pid = fakePublish('orphan');
    const r = root('orphan');
    progress(r, Date.now() - 30 * 60e3);
    const out = run(r, ['--max-age-min', '0.001']);
    assert('⑥ 无锁 + 进度停住 + 顺企进程 ⇒ WOULD-KILL 该 pid', new RegExp('WOULD-KILL stale publish node pid=' + pid).test(out), out);
    assert('⑥ dry-run 没真杀', alive(pid), pid);
  }
} finally {
  for (const k of kids) { try { k.kill(); } catch (_) {} }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
}

console.log('\n' + (fail ? '❌' : '✅') + ' 通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);
