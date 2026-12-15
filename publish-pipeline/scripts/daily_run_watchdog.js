'use strict';
/**
 * daily_run_watchdog.js —— 独立于 AI 账号的「每天到底跑没跑」看护（Phase 1，2026-12-02）
 *
 * 为什么要有它：发布编排目前仍由应用侧定时任务（AI 会话）触发；换登录账号、客户端未开、
 *   会话中断时都可能「整班没跑且没人报错」。本脚本由 Windows 计划任务直接调 node，
 *   不依赖 Qoder/OpenChamber 账号，也不执行任何发布动作。
 *
 * 判据只读、可解释：
 *   ① 运行台账 daily-run-log.json 是否有当天 all/客户行（complete/partial）
 *   ② pipeline-<YYYYMMDD>.log 是否出现、progress.json 是否有当天键
 *   ③ daily-plan.json 里 required 节的交付证据（结果文档/批次/映射）是否齐全
 *   ④ 外部机 OpenChamber 远程实例快照是否过旧（只告警，不判红）
 *
 * 用法：
 *   node daily_run_watchdog.js [--date YYYY-MM-DD] [--mode auto|morning|midday|evening]
 *                              [--json] [--dry-run] [--no-alert] [--alert-file <path>]
 * 退出码：0=OK；1=WARN；2=RED。
 */
const fs = require('fs');
const path = require('path');
const { WS_ROOT, TMP } = require('../lib/wsroot');
const runner = require('./daily_runner');

const OUT_DIR = path.join(WS_ROOT, 'publish-pipeline', 'out');
const REMOTE_SNAPSHOT = path.join(WS_ROOT, 'publish-pipeline', 'auth-state', 'remote-instances.json');
const DEFAULT_ALERT = path.join(TMP, 'opencode_channel_alerts.log');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const n = argv[i + 1];
    if (n === undefined || n.startsWith('--')) o[k] = true;
    else { o[k] = n; i++; }
  }
  return o;
}
function out(s) { try { console.log(s); } catch (_) { console.log(String(s)); } }
function readJsonSafe(file) {
  try { return { data: JSON.parse(fs.readFileSync(file, 'utf8')), error: null }; }
  catch (e) { return { data: null, error: e.code === 'ENOENT' ? '不存在' : e.message }; }
}
function modeFromClock() {
  const h = new Date().getHours();
  if (h < 10) return 'morning';
  if (h < 18) return 'midday';
  return 'evening';
}
function localDateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function progressToday(date, yyyymmdd) {
  const r = readJsonSafe(path.join(WS_ROOT, 'publish-pipeline', 'progress.json'));
  if (r.error) return { error: r.error, keys: 0, done: 0, failed: 0 };
  const yy = yyyymmdd.slice(2);
  const keys = Object.keys(r.data).filter((k) => {
    const v = r.data[k];
    const ts = v && Number(v.ts);
    if (Number.isFinite(ts) && ts > 0) return localDateStr(new Date(ts)) === date;
    return k.includes(yyyymmdd) || k.includes(yy + yyyymmdd.slice(4));
  });
  let done = 0, failed = 0;
  for (const k of keys) {
    const st = r.data[k] && r.data[k].status;
    if (st === 'done') done++;
    else if (['retry', 'failed', 'blocked', 'needs-login'].includes(st)) failed++;
  }
  return { error: null, keys: keys.length, done, failed };
}
function pipelineLog(yyyymmdd) {
  const file = path.join(OUT_DIR, `pipeline-${yyyymmdd}.log`);
  try {
    const st = fs.statSync(file);
    return { file: path.relative(WS_ROOT, file), exists: true, bytes: st.size, mtime: st.mtime.toISOString() };
  } catch (_) {
    return { file: path.relative(WS_ROOT, file), exists: false, bytes: 0, mtime: null };
  }
}
function remoteSnapshot() {
  const r = readJsonSafe(REMOTE_SNAPSHOT);
  if (r.error) return { error: r.error, ageHours: null, relay: null };
  const checkedAt = r.data && r.data.checkedAt ? Date.parse(r.data.checkedAt) : NaN;
  const ageHours = Number.isFinite(checkedAt) ? Math.round((Date.now() - checkedAt) / 3600000) : null;
  return { error: null, checkedAt: r.data.checkedAt || null, ageHours, relay: r.data.relay || null, instances: r.data.instances || null };
}

function main(argv) {
  const args = parseArgs(argv);
  const date = runner.normalizeDate(args.date);
  if (!date) { out('ERROR: 日期非法（要 YYYY-MM-DD 或 YYYYMMDD）'); return 2; }
  const mode = args.mode && args.mode !== 'auto' ? String(args.mode) : modeFromClock();
  if (!['morning', 'midday', 'evening'].includes(mode)) { out('ERROR: --mode 只接受 auto|morning|midday|evening'); return 2; }

  let ctx;
  try { ctx = runner.buildContext(['--date', date]); }
  catch (e) { out('ERROR: ' + e.message); return 2; }
  const sections = runner.resolveSections(ctx, {});

  const checks = {};
  const reds = [];
  const warns = [];
  const notes = [];

  // 周末 / 跳过日：不判发布缺失
  if (ctx.weekend) {
    checks.weekend = true;
    notes.push('周末停发（daily-plan weekdays）');
  }
  if (ctx.skipError) {
    checks.skipError = ctx.skipError;
    warns.push('跳过日台账读不到：' + ctx.skipError);
  } else if (ctx.weekend === false) {
    const hit = ctx.skipAll.filter((s) => s.scope === 'all');
    if (hit.length) {
      checks.skipDay = hit.map((s) => s.scope + ':' + (s.reason || '')).join(',');
      notes.push('跳过日登记：' + checks.skipDay);
    }
  }

  // 角色：客户机不该跑公司早班；不判红，只提示
  if (ctx.profile.requiresRole && ctx.role.role && ctx.role.role !== ctx.profile.requiresRole) {
    checks.role = ctx.role.role;
    notes.push(`本机角色=${ctx.role.role}，不是 ${ctx.profile.requiresRole}；看护跳过发布缺失判定`);
  } else {
    checks.role = ctx.role.role || 'unknown';
  }
  const roleBlocks = ctx.profile.requiresRole && ctx.role.role && ctx.role.role !== ctx.profile.requiresRole;
  const workSections = sections.filter((s) => s.client !== '_system');
  const activeWork = workSections.filter((s) => !['skipped', 'paused', 'external'].includes(s.status));
  const frozen = ctx.weekend || roleBlocks || (checks.skipDay && checks.skipDay.includes('all')) || activeWork.length === 0;

  // 1) 运行台账
  const run = ctx.mainRun;
  checks.run = { status: run.status, error: run.error, ledger: path.relative(WS_ROOT, path.join(WS_ROOT, run.ledger)) };
  if (run.error) warns.push('运行台账读不到：' + run.error);

  // 2) 启动信号
  const log = pipelineLog(ctx.yyyymmdd);
  const prog = progressToday(ctx.date, ctx.yyyymmdd);
  checks.pipelineLog = log;
  checks.progress = prog;
  const evidenceSections = sections.filter((s) => s.evidence && s.evidence.patterns.length);
  const doneSections = sections.filter((s) => s.status === 'done' || s.status === 'external');
  const started = log.exists || prog.keys > 0 || evidenceSections.some((s) => s.evidence.count > 0) || !!run.status;
  checks.started = started;

  // 3) 交付证据
  const requiredMissing = [];
  const requiredDone = [];
  const optionalMissing = [];
  for (const s of sections) {
    if (!s.evidence || !s.evidence.patterns.length) continue;
    if (s.status === 'skipped' || s.status === 'paused') continue;
    const isExternal = s.kind === 'external';
    if (s.evidence.ok) { requiredDone.push(s.id); continue; }
    if (isExternal || s.required === false) optionalMissing.push(s.id);
    else requiredMissing.push(s.id);
  }
  checks.evidence = { requiredDone, requiredMissing, optionalMissing };

  // 4) 外部机实例快照（只告警）
  const remote = remoteSnapshot();
  checks.remote = remote;
  if (!frozen) {
    const push = args['strict-remote'] ? (m) => warns.push(m) : (m) => notes.push(m);
    if (remote.error) push('远程实例快照读不到：' + remote.error);
    else if (remote.ageHours === null) push('远程实例快照没有 checkedAt');
    else if (remote.ageHours > 72) push(`远程实例快照已 ${remote.ageHours}h 未刷新（只提示，不代表发布失败；--strict-remote 升级为 WARN）`);
  }

  // 判定
  if (!frozen) {
    if (!started) {
      reds.push('今天没有任何启动信号：无 pipeline 日志、无当天 progress 键、无交付证据、无运行台账');
    } else if (mode === 'morning') {
      if (!run.status) warns.push('已有启动信号，但运行台账还没记（仍在跑/尚未收尾）');
      if (run.status === 'partial') warns.push('运行台账为 partial');
    } else if (mode === 'midday') {
      if (!run.status) warns.push('运行台账仍为空（可能在跑；20:10 复查会判红）');
      if (run.status === 'partial') warns.push('运行台账为 partial（有节失败/跳过，待人工确认）');
    } else {
      if (!run.status) reds.push('20:10 仍无运行台账：整班未收尾或未触发');
      else if (run.status === 'partial') warns.push('运行台账为 partial（有节失败/跳过，待人工确认）');
    }
    if (requiredMissing.length) {
      if (run.status === 'complete' || mode === 'evening') reds.push('必需交付证据缺失：' + requiredMissing.join(','));
      else warns.push('必需交付证据暂缺：' + requiredMissing.join(','));
    }
    if (optionalMissing.length) warns.push('外部/可缺证据未到：' + optionalMissing.join(','));
  }

  const status = reds.length ? 'RED' : warns.length ? 'WARN' : 'OK';
  const report = {
    schema: 1, date, mode, status, checkedAt: new Date().toISOString(),
    frozen: !!frozen, checks, reds, warns, notes,
    sections: sections.map((s) => ({ id: s.id, client: s.client, status: s.status, evidence: s.evidence.count, min: s.evidence.min })),
  };

  // 落盘（JSON）+ 告警行
  try {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, `daily-watch-${ctx.yyyymmdd}.json`);
    const tmp = file + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(report, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    checks.reportFile = path.relative(WS_ROOT, file);
  } catch (e) { warns.push('看护报告落盘失败：' + e.message); }

  const alertFile = args['alert-file'] ? String(args['alert-file']) : DEFAULT_ALERT;
  const wantAlert = !args['no-alert'] && !args['dry-run'] && status !== 'OK';
  if (wantAlert) {
    try {
      fs.mkdirSync(path.dirname(alertFile), { recursive: true });
      const line = `[${new Date().toISOString()}] DAILY-WATCH ${status} date=${date} mode=${mode} reds=${reds.length} warns=${warns.length} :: ${(reds[0] || warns[0] || '').slice(0, 200)}`;
      fs.appendFileSync(alertFile, line + '\n', 'utf8');
      checks.alertFile = alertFile;
    } catch (e) { warns.push('告警写入失败：' + e.message); }
  }

  if (args.json) {
    out(JSON.stringify(report, null, 2));
  } else {
    out(`DAILY-WATCH ${date} mode=${mode} status=${status}${frozen ? ' (frozen)' : ''}`);
    out(`  运行台账=${run.status || (run.error ? 'ERROR' : 'none')}  pipeline日志=${log.exists ? log.bytes + 'B' : '无'}  progress=${prog.error ? 'ERROR' : prog.keys + '键/' + prog.done + 'done'}  started=${started ? 'yes' : 'no'}`);
    out(`  证据：必需 ${requiredDone.length} 节已齐；缺 ${requiredMissing.length}${requiredMissing.length ? '（' + requiredMissing.join(',') + '）' : ''}；外部/可缺 ${optionalMissing.length}`);
    for (const n of notes) out('  · ' + n);
    for (const w of warns) out('  [WARN] ' + w);
    for (const r of reds) out('  [NG] ' + r);
    if (checks.reportFile) out('  报告：' + checks.reportFile);
    if (checks.alertFile) out('  告警：' + checks.alertFile);
  }
  return status === 'RED' ? 2 : status === 'WARN' ? 1 : 0;
}

module.exports = { main, progressToday, pipelineLog, remoteSnapshot, modeFromClock };
if (require.main === module) process.exit(main(process.argv.slice(2)));