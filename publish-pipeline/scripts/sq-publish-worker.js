#!/usr/bin/env node
// sq-publish-worker.js —— 示例企业A顺企「发布清道夫」：每 10 分钟扫一次待发批次，跨账号最多 3 路并行清空。
//
// 为什么（1103 优化②）：实测发布端大部分时间只跑到单路（相邻发布间隔 >90s 占 8 成），
// 因为创作和发布串在同一个 agent 回合里——agent 写稿 1 小时多，发布期间创作空闲、
// 创作期间发布空闲（14 点一小时只发 5 篇就是空等）。把发布拆成独立常驻进程后：
//   - agent 只管写稿+门禁+成批（run-shunqi-account --draft-only），不再等发布；
//   - worker 专职清空 input 里"有未 done 且账号无活锁"的批次，3 路并行（publock 同账号仍串行）；
//   - progress.json 断点 + publock 双保险：worker 与 agent 永不重复发同一篇。
//
// 用法（计划任务每 10 分钟跑一次，或手动）：
//   node publish-pipeline/scripts/sq-publish-worker.js [--max-parallel 3] [--max-issue 30] [--deadline-min 25]
// 退出码：0 = 无事可做（含跳过日命中）或全部清完；1 = 有子进程失败、或有批次被质量门拦下（1123）；2 = 判据读不到。
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { collectPending } = require('../lib/sq-pub-dispatch');

const ROOT = path.resolve(__dirname, '..', '..');
const NODE = path.join(ROOT, 'runtime', 'node', 'node.exe');
const INDEX = path.join(ROOT, 'publish-pipeline', 'index.js');
const PROGRESS = path.join(ROOT, 'publish-pipeline', 'progress.json');
const LOCK = path.join(ROOT, '临时文件', 'sq-pub-worker.lock');
const IMG_CHECK = path.join(ROOT, 'publish-pipeline', 'scripts', 'check_shunqi_batch_images.js');
const WENI_CHECK = path.join(ROOT, 'publish-pipeline', 'scripts', 'check_shunqi_we_ni.js');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
}
const MAX_PARALLEL = Number(arg('--max-parallel', 3));
const MAX_ISSUE = Number(arg('--max-issue', 30));
const DEADLINE_MIN = Number(arg('--deadline-min', 25));

const LOGFILE = path.join(ROOT, '临时文件', 'sq-pub-worker.log');
const log = (...a) => {
  const line = '[' + new Date().toTimeString().slice(0, 8) + '][pub-worker] ' + a.join(' ');
  console.log(line);
  try { fs.appendFileSync(LOGFILE, line + '\n', 'utf8'); } catch (_) { /* 写不了日志也不能影响清批次 */ }
};

// 本机自然日（顺企额度按 Asia/Shanghai 自然日重置；--today 仅供排障/自测）
function todayIso() {
  const raw = String(arg('--today', '')).trim();
  if (raw) {
    const s = raw.replace(/\//g, '-');
    if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    return s;
  }
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function mmdd() {
  const iso = todayIso();
  return iso.slice(5, 7) + iso.slice(8, 10);
}

// —— 跳过日台账：发布端也停（1120 加）——
// 周末「只停发布、不停创作」时，创作班仍按预排日期产稿；停发不能只靠「当天没有批次」
// （残留/手工批次会漏出去）。台账命中 all 或本企业 ⇒ 本轮不发，下一天自然恢复。
const skipDays = require('./skip_days');
try {
  const hits = skipDays.hitsFor(skipDays.DEFAULT_LEDGER, todayIso(), '示例企业A');
  if (hits.length) {
    log('SKIP_DAY ' + hits.map((h) => `${h.scope}:${h.reason || '(未写原因)'}`).join(' ') + ' — 跳过日台账命中，发布端停发（exit 0）');
    process.exit(0);
  }
} catch (e) {
  // 台账读不到不改变发布判据：进度断点仍防重，别把台账故障当停发（也记一行让人看见）
  log('SKIP_LEDGER_UNREADABLE ' + String(e.message || e).slice(0, 80) + ' — 按「不跳过」继续');
}

// —— 单实例锁（与 sq_daily_run 同款判据：pid 存活 + 锁龄）——
function alive(pid) {
  if (!pid) return false;
  try {
    const { execSync } = require('child_process');
    return execSync('tasklist /FI "PID eq ' + pid + '" /NH', { encoding: 'utf8' }).includes(String(pid));
  } catch (_) { return false; }
}
let held = null;
try { held = JSON.parse(fs.readFileSync(LOCK, 'utf8')); } catch (_) {}
if (held && alive(held.pid) && (Date.now() - Number(held.ts || 0)) / 60000 < 35) {
  log('another worker active (pid=' + held.pid + ') — exit 0');
  process.exit(0);
}
fs.mkdirSync(path.dirname(LOCK), { recursive: true });
fs.writeFileSync(LOCK, JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
process.on('exit', () => { try { fs.unlinkSync(LOCK); } catch (_) {} });

// —— 判据正本在 lib/sq-pub-dispatch.js（collectPending），此处不再复制 ——

function loadProgress() {
  try { return JSON.parse(fs.readFileSync(PROGRESS, 'utf8')); }
  catch (e) { log('PROGRESS_UNREADABLE ' + e.message.slice(0, 80)); return null; }
}

function listBatches() {
  const dir = path.join(ROOT, 'publish-pipeline', 'input');
  try {
    return fs.readdirSync(dir)
      .filter(n => new RegExp('^example_a-' + mmdd() + '-.*\\.json$').test(n))
      .map(n => path.join(dir, n));
  } catch (e) { return []; }
}

function isLockedFn() {
  try {
    const publock = require('../lib/publock');
    return (ent, plat) => {
      const lk = publock.peek(ent, plat);
      return !!(lk && !publock.isStale(lk));
    };
  } catch (e) {
    log('PUBLOCK_UNREADABLE ' + e.message.slice(0, 60) + ' — 锁判断按「无锁」处理（progress 断点仍防重）');
    return () => false;
  }
}

function main() {
  const progress = loadProgress();
  if (!progress) process.exit(2);
  const batches = listBatches();
  if (!batches.length) { log('no batches today — exit 0'); process.exit(0); }

  const tasks = collectPending(batches, progress, isLockedFn());
  if (!tasks.length) { log('nothing pending — exit 0'); process.exit(0); }

  log('pending: ' + tasks.map(t => t.ent + '(' + t.remaining + ')').join(' '));
  let issued = 0, failed = 0, gated = 0;

  // 1123 质量门：批次在发布前过配图/人称检查；不过就跳过，点名原因，绝不让带病批次发出去。
  // 门禁脚本正本＝check_shunqi_batch_images.js / check_shunqi_we_ni.js（与 runner 同一套判据）。
  function qualityGate(t) {
    for (const [name, script] of [['img', IMG_CHECK], ['weni', WENI_CHECK]]) {
      const r = spawnSync(NODE, [script, '--file', t.file], { encoding: 'utf8', timeout: 120000 });
      if (r.status !== 0) {
        const tail = ((r.stdout || '') + (r.stderr || '')).trim().split(/\r?\n/).filter(Boolean).pop() || ('exit=' + r.status);
        return name + ' exit=' + r.status + ' :: ' + tail.slice(0, 180);
      }
    }
    return '';
  }
  const deadline = Date.now() + DEADLINE_MIN * 60000;
  const queue = tasks.slice();
  const running = new Map();   // ent -> ChildProcess

  function launch(t) {
    const gate = qualityGate(t);
    if (gate) {
      gated++;
      log('QUALITY-GATE-SKIP ' + t.ent + ' batch=' + path.basename(t.file) + ' :: ' + gate);
      return;
    }
    issued++;
    log('PUBLISH ' + t.ent + ' batch=' + path.basename(t.file) + ' remaining=' + t.remaining);
    const child = spawn(NODE, [INDEX, '--publish', t.file], {
      cwd: ROOT,
      stdio: 'inherit',
      env: Object.assign({}, process.env),
    });
    running.set(t.ent, child);
    child.on('exit', (code) => {
      running.delete(t.ent);
      log('DONE ' + t.ent + ' exit=' + code);
      if (code !== 0) failed++;
      pump();
    });
    child.on('error', (e) => {
      running.delete(t.ent);
      log('SPAWN_ERR ' + t.ent + ' ' + e.message.slice(0, 80));
      failed++;
      pump();
    });
  }

  function pump() {
    while (running.size < MAX_PARALLEL && queue.length && issued < MAX_ISSUE && Date.now() < deadline) {
      launch(queue.shift());
    }
    if (running.size === 0 && (queue.length === 0 || issued >= MAX_ISSUE || Date.now() >= deadline)) {
      log('round over: issued=' + issued + ' failed=' + failed + (gated ? ' gated=' + gated : ''));
      process.exit(failed || gated ? 1 : 0);
    }
  }

  pump();
}

main();
