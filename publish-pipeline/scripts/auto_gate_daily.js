#!/usr/bin/env node
'use strict';
// auto_gate_daily.js —— 本机每日自动门禁（不依赖 GitHub）
//
// 跑两件事，各自完整落日志：
//   1) publish-pipeline/lib/test-lane.js --run   （auto 桶全量——每日兜底，不按改动裁剪）
//   2) runtime/selfcheck.js                     （全量环境自检，约 6.5min）
//
// 日志目录：临时文件/auto-gate/（已被 .gitignore 忽略）
// 保留策略：超过 30 天的日志移动到 临时文件/auto-gate/_archive/，不删除。
//
// 用法：
//   runtime\node\node.exe publish-pipeline\scripts\auto_gate_daily.js
//   runtime\node\node.exe publish-pipeline\scripts\auto_gate_daily.js --keep-days 60
// 退出码：0=两段全绿；1=至少一段红。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const NODE = process.execPath;
const LOG_ROOT = path.join(WS, '临时文件', 'auto-gate');
const ARCHIVE = path.join(LOG_ROOT, '_archive');
const argv = process.argv.slice(2);
const keepIdx = argv.indexOf('--keep-days');
const KEEP_DAYS = keepIdx > -1 ? Number(argv[keepIdx + 1]) : 30;

function pad(n) { return String(n).padStart(2, '0'); }
function stamp(d) {
  const x = d || new Date();
  return `${x.getFullYear()}${pad(x.getMonth() + 1)}${pad(x.getDate())}-${pad(x.getHours())}${pad(x.getMinutes())}${pad(x.getSeconds())}`;
}

function runOne(name, relScript, args, timeoutMs) {
  const script = path.join(WS, relScript);
  const t0 = Date.now();
  const env = Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' });
  // 与 selfcheck 同口径：测试收尾删的是自己的临时夹具，不该被宿主的批量删除守卫误判。
  env.CODEBUDDY_SAFE_DELETE_ENABLED = '0';
  const res = spawnSync(NODE, [script].concat(args || []), {
    cwd: WS, encoding: 'utf8', timeout: timeoutMs || 20 * 60 * 1000, env,
  });
  const ms = Date.now() - t0;
  const out = String(res.stdout || '') + String(res.stderr || '');
  const logFile = path.join(LOG_ROOT, `${name}-${stamp()}.log`);
  fs.writeFileSync(logFile, `# ${name} ${new Date().toISOString()}\n# cmd: ${NODE} ${script} ${(args || []).join(' ')}\n# exit: ${res.status} / ${ms}ms\n\n${out}\n`, 'utf8');
  const reds = out.split(/\r?\n/).filter((l) => /\[NG\]|\[FAIL\]|^\s*FAIL |❌/.test(l));
  return {
    name, script: relScript, status: res.status, ok: res.status === 0, ms,
    log: path.relative(WS, logFile), lines: out.split(/\r?\n/).length,
    reds: reds.slice(0, 20),
    error: res.error ? String(res.error.message || res.error) : null,
  };
}

function rotateOldLogs() {
  if (!fs.existsSync(LOG_ROOT)) return [];
  fs.mkdirSync(ARCHIVE, { recursive: true });
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  const moved = [];
  for (const ent of fs.readdirSync(LOG_ROOT, { withFileTypes: true })) {
    if (!ent.isFile() || ent.name === 'latest.json') continue;
    const src = path.join(LOG_ROOT, ent.name);
    let st;
    try { st = fs.statSync(src); } catch (e) { continue; }
    if (st.mtimeMs >= cutoff) continue;
    let dst = path.join(ARCHIVE, ent.name);
    if (fs.existsSync(dst)) dst = path.join(ARCHIVE, ent.name.replace(/(\.[^.]+)$/, `-${st.mtimeMs}$1`));
    try { fs.renameSync(src, dst); moved.push(path.relative(WS, dst)); } catch (e) { /* 移动失败不阻断门禁 */ }
  }
  return moved;
}

function main() {
  fs.mkdirSync(LOG_ROOT, { recursive: true });
  console.log(`[auto-gate] workspace=${WS}`);
  const results = [
    runOne('test-lane', path.join('publish-pipeline', 'lib', 'test-lane.js'), ['--run'], 10 * 60 * 1000),
    runOne('selfcheck', path.join('runtime', 'selfcheck.js'), [], 20 * 60 * 1000),
  ];
  for (const r of results) {
    console.log(`[auto-gate] ${r.name}: ${r.ok ? 'PASS' : 'FAIL'} ${r.ms}ms -> ${r.log}`);
    if (!r.ok) for (const line of r.reds) console.log(`  ${line}`);
  }
  const moved = rotateOldLogs();
  if (moved.length) console.log(`[auto-gate] 归档 ${moved.length} 个超过 ${KEEP_DAYS} 天的日志到 ${path.relative(WS, ARCHIVE)}`);
  const summary = {
    at: new Date().toISOString(),
    keepDays: KEEP_DAYS,
    results: results.map((r) => ({ name: r.name, ok: r.ok, status: r.status, ms: r.ms, log: r.log, reds: r.reds, error: r.error })),
    archived: moved,
  };
  const stampNow = stamp();
  fs.writeFileSync(path.join(LOG_ROOT, `summary-${stampNow}.json`), JSON.stringify(summary, null, 2), 'utf8');
  fs.writeFileSync(path.join(LOG_ROOT, 'latest.json'), JSON.stringify(summary, null, 2), 'utf8');
  const ok = results.every((r) => r.ok);
  console.log(`[auto-gate] ${ok ? '全绿' : '有红项'}；摘要=${path.relative(WS, path.join(LOG_ROOT, 'latest.json'))}`);
  process.exit(ok ? 0 : 1);
}

main();