'use strict';
/**
 * daily_runner.js —— 每日编排的确定性控制面（Phase 1，2026-12-02）
 *
 * 目的：把「先哪个节、共几篇、哪些是花钱步骤、哪些门禁必须过、交付证据在哪」从
 *   44 KB 的 AI 提示词里搬到机器可读的 cron/daily-plan.json；写作口径与操作细则仍以
 *   source/detailDoc 指向的原书、任务书、references/*.md 为唯一正文，本脚本不复制第二份。
 *
 * 安全边界（Phase 1）：
 *   - 默认只执行 exec=offline 的只读门禁；write/network/browser/live 一律只打印、不执行。
 *   - `run --allow-live` 明确拒绝（PHASE1_LIVE_DISABLED），避免误触真实发布/花钱建单。
 *   - `mark` 只写独立账本 publish-pipeline/out/daily-runner/<date>.json，不写生产台账。
 *
 * 用法：
 *   node daily_runner.js plan   [--date 2026-12-02] [--client 示例企业A] [--json|--handoff]
 *   node daily_runner.js gates  [--date ...] [--client ...] [--no-exec] [--json]
 *   node daily_runner.js verify [--date ...] [--client ...] [--json]
 *   node daily_runner.js retry  --batch <批次.json[,批次2.json]> [--progress progress.json] [--out 文件] [--include-blocked] [--write] [--json]
 *                                 # P0-3：只挑未 done/retry/failed/needs-login 的 item；默认 dry-run，不重启整班
 *   node daily_runner.js report [--date ...] [--json]
 *                                 # P1-3：一份报告，只输出 gates/mismatches；不写影子账本
 *   node daily_runner.js shadow [--date ...] [--baseline] [--ledger <file>] [--json] [--failures-only]
 *                                 # 影子对账：plan + offline 门禁 + 各节 planned/actual/diff，
 *                                 # 按日期 upsert 到 out/daily-runner/shadow-ledger.json
 *   node daily_runner.js adopt-check [--ledger <file>] [--dates a,b] [--min-days N] [--json]
 *                                 # P0-1：只读体检影子日是否齐全且全 OK；默认 N 读 daily-plan.adoption.minDays，不接管
 *   node daily_runner.js run    [--date ...] [--client ...] [--exec-safe]
 *   node daily_runner.js mark --section yunyi.create --status done [--note "…"] [--date ...]
 *   node daily_runner.js selftest
 *
 * 退出码：0=正常/全绿；1=有红项；2=用法或计划文件错误。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { WS_ROOT } = require('../lib/wsroot');
const skipDays = require('./skip_days');
const runGuard = require('./daily_run_guard');
const geoPause = require('../lib/geo-media-pause');

const PLAN_FILE = path.join(WS_ROOT, 'publish-pipeline', 'cron', 'daily-plan.json');
const RUNNER_DIR = path.join(WS_ROOT, 'publish-pipeline', 'out', 'daily-runner');
const PY_EXE = path.join(WS_ROOT, 'runtime', 'python', 'python.exe');
const ROLE_FILE = path.join(WS_ROOT, 'publish-pipeline', 'auth-state', 'machine-role.json');
const PAUSE_FILE = path.join(WS_ROOT, 'publish-pipeline', 'references', 'geo-media-pause.json');

function out(s) { try { console.log(s); } catch (_) { console.log(String(s)); } }
function err(s) { try { console.error(s); } catch (_) { console.error(String(s)); } }

// ── 参数与日期 ──────────────────────────────────────────────
function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const n = argv[i + 1];
      if (n === undefined || n.startsWith('--')) o[k] = true;
      else { o[k] = n; i++; }
    } else o._.push(a);
  }
  return o;
}
function pad(n) { return String(n).padStart(2, '0'); }
function localDate(d) {
  const x = d || new Date();
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
}
function normalizeDate(raw) {
  const s = String(raw || '').trim();
  if (!s) return localDate();
  const t = s.replace(/[-/]/g, '');
  if (!/^\d{8}$/.test(t)) return null;
  const date = `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
  return runGuard.okDate(date) ? date : null;
}
function dateParts(date) {
  const ymd = date.replace(/-/g, '');
  return { date, yyyymmdd: ymd, mmdd: ymd.slice(4), yymmdd: ymd.slice(2), yyyymm: ymd.slice(0, 6), yyyyMM: date.slice(0, 7), weekday: new Date(date + 'T00:00:00').getDay() };
}
function applyPlaceholders(s, ctx) {
  return String(s)
    .replace(/\{date\}/g, ctx.date)
    .replace(/\{yyyymmdd\}/g, ctx.yyyymmdd)
    .replace(/\{mmdd\}/g, ctx.mmdd)
    .replace(/\{yymmdd\}/g, ctx.yymmdd)
    .replace(/\{yyyymm\}/g, ctx.yyyymm)
    .replace(/\{YYYY-MM\}/g, ctx.yyyyMM)
    .replace(/\{client\}/g, ctx.client || '')
    .replace(/\{section\}/g, ctx.sectionId || '')
    .replace(/\{workspace\}/g, WS_ROOT);
}
function abs(p) { return path.isAbsolute(p) ? p : path.join(WS_ROOT, p); }
function readJson(file) {
  return JSON.parse(fs.readFileSync(abs(file), 'utf8'));
}
function getPointer(obj, pointer) {
  if (!pointer) return obj;
  return String(pointer).split('.').reduce((cur, k) => (cur && typeof cur === 'object' ? cur[k] : undefined), obj);
}

// ── 计划与上下文 ────────────────────────────────────────────
function loadPlan(file) {
  const p = file ? abs(file) : PLAN_FILE;
  const plan = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!plan || plan.schema !== 1 || !Array.isArray(plan.sections)) throw new Error('daily-plan.json 格式不对：缺 schema=1/sections');
  if (!plan.profiles || !plan.profiles.daily) throw new Error('daily-plan.json 缺 profiles.daily');
  return plan;
}
function readRole() {
  try {
    const j = JSON.parse(fs.readFileSync(ROLE_FILE, 'utf8'));
    return { role: j.role || null, source: 'file', error: null };
  } catch (e) {
    return { role: null, source: 'missing', error: e.code === 'ENOENT' ? '角色文件不存在' : e.message };
  }
}
function readPause() {
  try {
    const cfg = JSON.parse(fs.readFileSync(PAUSE_FILE, 'utf8'));
    return { active: cfg.active === true, raw: cfg, error: null };
  } catch (e) {
    return { active: null, raw: null, error: e.message };
  }
}
function pauseAllows(section, ctx) {
  if (!section.expense) return { allow: true, reason: '非花钱步骤' };
  if (ctx.pause.error) return { allow: false, reason: '暂停闸配置读不到（fail-closed）：' + ctx.pause.error };
  if (ctx.pause.active === false) return { allow: true, reason: 'active=false（已恢复）' };
  try {
    return geoPause.decide({ enterprise: section.client, date: ctx.date });
  } catch (e) {
    return { allow: false, reason: '暂停闸判定异常（fail-closed）：' + e.message };
  }
}
function skipHitFor(section, ctx) {
  if (ctx.skipError) return { hit: false, unknown: true, reason: ctx.skipError };
  if (section.client === '_system') {
    const all = ctx.skipAll.filter((s) => s.scope === 'all');
    return { hit: all.length > 0, rows: all };
  }
  const rows = ctx.skipAll.filter((s) => s.scope === 'all' || s.scope === section.client || s.scope === 'yunyi' && section.client === '示例企业A' || s.scope === 'chunzi' && section.client === '示例企业B');
  return { hit: rows.length > 0, rows };
}
function loadRunRows(section, ctx) {
  const guard = section.runGuard || ctx.profile.runGuard;
  const ledger = guard.ledger;
  const customer = guard.customer || 'all';
  try {
    // 直接读，不走 daily_run_guard.load()：后者会为老台账打印迁移提示，污染 --json。
    const j = JSON.parse(fs.readFileSync(abs(ledger), 'utf8'));
    if (!Array.isArray(j.runs)) throw new Error('台账缺 runs 数组');
    const rows = j.runs.filter((r) => r.date === ctx.date);
    const matches = rows.filter((r) => r.customer === customer || r.customer === 'all' || r.customer === section.client);
    return {
      ledger,
      customer,
      rows,
      complete: matches.some((r) => r.status === 'complete'),
      partial: matches.some((r) => r.status === 'partial'),
      status: matches.some((r) => r.status === 'complete') ? 'complete' : matches.some((r) => r.status === 'partial') ? 'partial' : null,
      error: null,
    };
  } catch (e) {
    return { ledger, customer, rows: [], complete: false, partial: false, status: null, error: e.message };
  }
}
function authorizedDeviations(plan, date, sectionId) {
  const arr = (plan && Array.isArray(plan.authorizedDeviations)) ? plan.authorizedDeviations : [];
  return arr.filter((d) => d && d.date === date && d.section === sectionId
    && Number.isFinite(Number(d.delta)) && Number(d.delta) !== 0);
}

function applyAuthorizedDeviations(result, section, ctx) {
  const devs = authorizedDeviations(ctx.plan, ctx.date, section.id);
  if (devs.length && typeof result.count === 'number') {
    result.count += devs.reduce((n, d) => n + Number(d.delta), 0);
    result.deviations = devs;
  }
  return result;
}

function gateWaiversFor(plan, date, sectionId) {
  const arr = (plan && Array.isArray(plan.gateWaivers)) ? plan.gateWaivers : [];
  return arr.filter((w) => w && w.date === date && w.section === sectionId);
}

function gateWaiverFor(plan, date, sectionId, cmd) {
  return gateWaiversFor(plan, date, sectionId).filter((w) => !w.cmd || String(cmd || '').includes(String(w.cmd)));
}

function resolveExpect(section, ctx) {
  const ex = section.expect || {};
  const result = { ...ex, count: ex.count, source: ex.count !== undefined ? 'plan' : null, error: null };
  const from = ex.countFrom;
  if (!from) return applyAuthorizedDeviations(result, section, ctx);
  try {
    if (from.json) {
      const data = readJson(applyPlaceholders(from.json, ctx));
      if (Array.isArray(from.sum)) {
        const missing = from.sum.filter((k) => typeof data[k] !== 'number');
        if (missing.length) throw new Error('缺数字字段 ' + missing.join(','));
        result.count = from.sum.reduce((n, k) => n + data[k], 0);
      } else {
        const v = getPointer(data, from.pointer);
        if (typeof v !== 'number') throw new Error('指针 ' + from.pointer + ' 不是数字');
        result.count = v;
      }
      result.source = applyPlaceholders(from.json, ctx) + (from.pointer ? '#' + from.pointer : '');
    } else if (from.script) {
      const args = (from.args || []).map((a) => applyPlaceholders(a, ctx));
      const bin = from.bin === 'python' || /\.py$/i.test(from.script) ? PY_EXE : process.execPath;
      const r = spawnSync(bin, [abs(from.script)].concat(args), {
        cwd: WS_ROOT, encoding: 'utf8', timeout: 30000,
        env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
      });
      if (r.status !== 0) throw new Error((from.script + ' 退出码 ' + r.status + '：' + (r.stderr || '').slice(0, 200)).trim());
      const data = JSON.parse(String(r.stdout || '').trim());
      const v = getPointer(data, from.pointer);
      if (typeof v !== 'number') throw new Error('脚本输出缺数字 ' + from.pointer);
      result.count = v;
      result.source = from.script + '#' + from.pointer;
    }
  } catch (e) {
    result.error = e.message;
  }
  return applyAuthorizedDeviations(result, section, ctx);
}
function expandPattern(pattern, ctx) {
  const p = applyPlaceholders(pattern, ctx);
  const dir = path.dirname(abs(p));
  const base = path.basename(p);
  if (!fs.existsSync(dir)) return [];
  if (!base.includes('*')) return fs.existsSync(abs(p)) ? [abs(p)] : [];
  const re = new RegExp('^' + base.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  try {
    return fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => path.join(dir, f));
  } catch (_) { return []; }
}
function checkEvidence(section, ctx, expected) {
  const patterns = Array.isArray(section.evidence) ? section.evidence : [];
  if (!patterns.length) return { patterns, files: [], count: 0, min: 0, ok: true, error: null };
  const files = new Set();
  for (const pat of patterns) for (const f of expandPattern(pat, ctx)) files.add(f);
  const min = Number(section.evidenceMin !== undefined ? section.evidenceMin : (expected.count || 0));
  return { patterns, files: Array.from(files), count: files.size, min, ok: files.size >= min, error: null };
}
function runnerLedgerPath(date) { return path.join(RUNNER_DIR, date + '.json'); }
function loadRunnerLedger(date) {
  try { return JSON.parse(fs.readFileSync(runnerLedgerPath(date), 'utf8')); }
  catch (_) { return { schema: 1, date, sections: {} }; }
}
function saveRunnerLedger(date, data) {
  fs.mkdirSync(RUNNER_DIR, { recursive: true });
  data.updatedAt = new Date().toISOString();
  const file = runnerLedgerPath(date);
  const tmp = file + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function buildContext(argv) {
  const args = parseArgs(argv);
  const plan = loadPlan(args.plan);
  const profileName = String(args.profile || 'daily');
  const profile = plan.profiles[profileName];
  if (!profile) throw new Error('未知 profile：' + profileName);
  const date = normalizeDate(args.date);
  if (!date) throw new Error('日期非法（要 YYYY-MM-DD 或 YYYYMMDD）：' + args.date);
  const parts = dateParts(date);
  const role = readRole();
  const pause = readPause();
  let skipAll = [];
  let skipError = null;
  try { skipAll = skipDays.hitsFor(null, date); } catch (e) { skipError = e.message; }
  const ctx = {
    plan, profileName, profile, args,
    date: parts.date, yyyymmdd: parts.yyyymmdd, mmdd: parts.mmdd, yymmdd: parts.yymmdd, yyyymm: parts.yyyymm, yyyyMM: parts.yyyyMM, weekday: parts.weekday,
    role, pause, skipAll, skipError,
    runnerLedger: loadRunnerLedger(parts.date),
  };
  ctx.weekend = !profile.weekdays.includes(ctx.weekday);
  ctx.mainRun = loadRunRows({ client: '_system' }, ctx);
  return ctx;
}

function resolveSections(ctx, filter) {
  const f = filter || {};
  const ids = ctx.profile.sections.slice();
  const sections = ids.map((id) => {
    const sec = ctx.plan.sections.find((s) => s.id === id);
    if (!sec) throw new Error('profile 引用了不存在的 section：' + id);
    if (sec.since && ctx.date < sec.since) return null;
    if (sec.until && ctx.date > sec.until) return null;
    if (f.client && sec.client !== f.client && sec.client !== '_system') return null;
    if (f.section && sec.id !== f.section) return null;
    const local = Object.assign({}, ctx, { client: sec.client, sectionId: sec.id });
    const expected = resolveExpect(sec, local);
    const evidence = checkEvidence(sec, local, expected);
    const run = loadRunRows(sec, local);
    const skip = skipHitFor(sec, local);
    const pauseVerdict = pauseAllows(sec, local);
    const ledgerRow = ctx.runnerLedger.sections && ctx.runnerLedger.sections[sec.id];
    let status = 'todo';
    const reasons = [];
    if (ctx.weekend) { status = 'skipped'; reasons.push('weekend'); }
    else if (skip.unknown) { status = 'unknown'; reasons.push(skip.reason); }
    else if (skip.hit) { status = 'skipped'; reasons.push('skip-day:' + skip.rows.map((r) => r.scope).join(',')); }
    else if (sec.enabledWhenFile && !fs.existsSync(abs(applyPlaceholders(sec.enabledWhenFile, local)))) {
      status = 'skipped'; reasons.push('conditional:missing ' + applyPlaceholders(sec.enabledWhenFile, local));
    }
    else if (sec.kind === 'external') { status = 'external'; reasons.push('external:' + (sec.externalTask || '')); }
    else if (ctx.profile.requiresRole && ctx.role.role && ctx.role.role !== ctx.profile.requiresRole) {
      status = 'blocked'; reasons.push('role=' + ctx.role.role);
    } else if (!pauseVerdict.allow) { status = 'paused'; reasons.push(pauseVerdict.reason); }
    else if (ledgerRow && ['done', 'skipped', 'failed', 'paused'].includes(ledgerRow.status)) { status = ledgerRow.status; reasons.push('runner:' + ledgerRow.status); }
    else if (evidence.ok && evidence.patterns.length) { status = 'done'; reasons.push('evidence'); }
    else if (run.complete) { status = 'done'; reasons.push('run-ledger'); }
    else if (run.partial) { status = 'partial'; reasons.push('run-ledger:partial'); }
    return {
      id: sec.id, client: sec.client, title: sec.title, kind: sec.kind, phase: sec.phase,
      expense: !!sec.expense, source: sec.source || '', detailDoc: sec.detailDoc || '',
      reconcileFile: sec.reconcileFile || null,
      expected, evidence, run, skip, pause: pauseVerdict, status, reasons,
      commands: Array.isArray(sec.commands) ? sec.commands : [],
      required: sec.required !== false, watch: sec.watch !== false,
    };
  }).filter(Boolean);
  return sections;
}

// ── 命令执行 ────────────────────────────────────────────────
function commandBin(cmd) {
  if (cmd.bin === 'node') return process.execPath;
  if (cmd.bin === 'python' || cmd.bin === 'py') return fs.existsSync(PY_EXE) ? PY_EXE : 'python';
  return cmd.bin;
}
function runCommand(cmd, ctx) {
  const args = (cmd.args || []).map((a) => applyPlaceholders(a, ctx));
  const bin = commandBin(cmd);
  const started = Date.now();
  const r = spawnSync(bin, args, {
    cwd: WS_ROOT, encoding: 'utf8', timeout: cmd.timeoutMs || 120000,
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
  });
  return {
    bin, args, code: r.status, signal: r.signal, ms: Date.now() - started,
    stdout: String(r.stdout || '').slice(-2000), stderr: String(r.stderr || '').slice(-1000),
    error: r.error ? String(r.error.message || r.error) : null,
  };
}
function expectExits(cmd) {
  const e = cmd.expectExit || cmd.expectExitCodes;
  return Array.isArray(e) ? e : [0];
}
function commandStatus(cmd, result) {
  if (result.error) return false;
  return expectExits(cmd).includes(result.code);
}
function describeCommand(cmd, ctx) {
  const args = (cmd.args || []).map((a) => applyPlaceholders(a, ctx));
  return cmd.bin + ' ' + args.map((a) => (/\s/.test(a) ? '"' + a + '"' : a)).join(' ');
}

// ── 输出 ────────────────────────────────────────────────────
function statusBadge(s) {
  return ({ done: 'DONE', todo: 'TODO', skipped: 'SKIP', external: 'EXTERNAL', paused: 'PAUSED', blocked: 'BLOCK', partial: 'PARTIAL', failed: 'FAIL', unknown: 'UNKNOWN' }[s] || String(s).toUpperCase());
}
function renderTable(ctx, sections) {
  out(`PublishCenter 每日编排 · ${ctx.date} · 星期${ctx.weekday} · profile=${ctx.profileName}`);
  out(`role=${ctx.role.role || 'unknown'}(${ctx.role.source})  run=${ctx.mainRun.error ? 'ERROR' : (ctx.mainRun.status || 'none')}  skip=${ctx.skipError ? 'ERROR' : (skipHitFor({ client: '_system' }, ctx).hit ? 'HIT' : ctx.weekend ? 'WEEKEND' : 'no')}  pause=${ctx.pause.error ? 'ERROR' : ctx.pause.active === null ? 'unknown' : ctx.pause.active ? 'active' : 'off'}`);
  out('');
  out('ID'.padEnd(22) + ' CLIENT'.padEnd(22) + ' KIND'.padEnd(9) + ' EXPECT'.padEnd(10) + ' EVID'.padEnd(7) + ' STATUS'.padEnd(9) + ' SOURCE');
  for (const s of sections) {
    const expect = s.expected.error ? 'ERR' : (s.expected.count !== undefined ? String(s.expected.count) : '-');
    const ev = s.evidence.patterns.length ? `${s.evidence.count}/${s.evidence.min}` : '-';
    out(String(s.id).padEnd(22) + ' ' + String(s.client).padEnd(21) + ' ' + String(s.kind).padEnd(8) + ' ' + expect.padEnd(9) + ' ' + ev.padEnd(6) + ' ' + statusBadge(s.status).padEnd(8) + ' ' + s.source);
    if (s.expected.error) out('  ! expect: ' + s.expected.error);
    if (s.reasons.length && s.status !== 'todo' && s.status !== 'done') out('  - ' + s.reasons.join('; '));
    if ((s.status === 'paused' || s.status === 'blocked') && s.reasons.length) { /* already printed */ }
  }
  const red = sections.filter((s) => s.required && ['todo', 'partial', 'failed', 'unknown', 'blocked'].includes(s.status));
  out('');
  out(`合计 ${sections.length} 节；待做/异常 ${red.length} 节。Phase 1 只执行 offline 只读门禁，write/live/browser/network 只展示。`);
}
function renderHandoff(ctx, sections) {
  const compact = !!ctx.args.compact;
  const byClient = new Map();
  for (const s of sections) {
    const k = s.client;
    if (!byClient.has(k)) byClient.set(k, []);
    byClient.get(k).push(s);
  }
  out(`# 每日执行交接单 · ${ctx.date}`);
  out('');
  out(`> 控制面 = publish-pipeline/cron/daily-plan.json；操作细则仍读每节的 source/detailDoc。Phase 1 只允许离线门禁，写/发布/建单一律人工确认。`);
  out(`> 运行台账：${ctx.mainRun.error ? '读不到（' + ctx.mainRun.error + '）' : (ctx.mainRun.status || '今天尚未记录')}`);
  out('');
  for (const [client, list] of byClient) {
    out('## ' + (client === '_system' ? '系统闸与收尾' : client));
    out('');
    for (const s of list) {
      const mark = s.status === 'done' ? 'x' : ' ';
      const exp = s.expected.count !== undefined ? `${s.expected.count} ${s.expected.unit || ''}` : '（见来源）';
      out(`- [${mark}] **${s.id}** — ${s.title} — 期望 ${exp} — 状态 ${statusBadge(s.status)}`);
      if (s.detailDoc) out(`  - 细则：\`${s.detailDoc}\``);
      if (!compact && s.source) out(`  - 来源：${s.source}`);
      if (s.evidence.patterns.length) out(`  - 交付证据：${s.evidence.patterns.join(' | ')}（已有 ${s.evidence.count}/${s.evidence.min}）`);
      if (s.expense) out(`  - ⚠ 花钱步骤；真建单前先过暂停闸与当天已有单检查`);
      if (!compact) for (const c of s.commands) {
        const at = c.exec || 'offline';
        out(`  - 命令[${at}]：\`${describeCommand(c, Object.assign({}, ctx, { client: s.client, sectionId: s.id }))}\``);
      }
    }
    out('');
  }
}

// ── 子命令 ──────────────────────────────────────────────────
function cmdPlan(ctx) {
  const filter = { client: ctx.args.client, section: ctx.args.section };
  const sections = resolveSections(ctx, filter);
  if (ctx.args.json) {
    out(JSON.stringify({
      schema: 1, date: ctx.date, profile: ctx.profileName, weekend: ctx.weekend,
      role: ctx.role, run: { status: ctx.mainRun.status, error: ctx.mainRun.error, ledger: ctx.mainRun.ledger },
      pause: { active: ctx.pause.active, error: ctx.pause.error },
      skipError: ctx.skipError, sections: sections.map((s) => ({
        id: s.id, client: s.client, title: s.title, kind: s.kind, phase: s.phase, expense: s.expense,
        status: s.status, reasons: s.reasons, expected: s.expected,
        evidence: { count: s.evidence.count, min: s.evidence.min, ok: s.evidence.ok, files: s.evidence.files },
        run: { ledger: s.run.ledger, status: s.run.status, error: s.run.error },
        source: s.source, detailDoc: s.detailDoc,
      })),
    }, null, 2));
    return 0;
  }
  if (ctx.args.handoff) { renderHandoff(ctx, sections); return 0; }
  renderTable(ctx, sections);
  return 0;
}
function runOfflineGates(ctx, sections, noExec) {
  const results = [];
  for (const s of sections) {
    if (s.kind === 'external' || s.status === 'skipped') continue;
    for (const c of s.commands) {
      if ((c.exec || 'offline') !== 'offline') { results.push({ section: s.id, cmd: describeCommand(c, Object.assign({}, ctx, { client: s.client, sectionId: s.id })), exec: c.exec || 'offline', skipped: true }); continue; }
      const local = Object.assign({}, ctx, { client: s.client, sectionId: s.id });
      if (noExec) { results.push({ section: s.id, cmd: describeCommand(c, local), exec: 'offline', printed: true }); continue; }
      const r = runCommand(c, local);
      const ok = commandStatus(c, r);
      results.push({ section: s.id, cmd: describeCommand(c, local), exec: 'offline', ok, code: r.code, ms: r.ms, stdout: r.stdout, stderr: r.stderr, error: r.error });
    }
  }
  return results;
}
function cmdGates(ctx) {
  const sections = resolveSections(ctx, { client: ctx.args.client, section: ctx.args.section });
  const noExec = !!ctx.args['no-exec'] || !!ctx.args.dry;
  const results = runOfflineGates(ctx, sections, noExec);
  if (ctx.args.json) { out(JSON.stringify({ date: ctx.date, results }, null, 2)); }
  else {
    out(`离线门禁 · ${ctx.date}`);
    for (const r of results) {
      if (r.skipped) out(`[SKIP] ${r.section} [${r.exec}] ${r.cmd}`);
      else if (r.printed) out(`[PRINT] ${r.section} ${r.cmd}`);
      else {
        out(`[${r.ok ? 'OK' : 'FAIL'}] ${r.section} (exit ${r.code}, ${r.ms}ms) ${r.cmd}`);
        if (!r.ok) {
          const tail = (r.stdout || r.stderr || r.error || '').trim().split(/\r?\n/).slice(-6).join('\n');
          if (tail) out(tail.split('\n').map((l) => '    ' + l).join('\n'));
        }
      }
    }
    const failed = results.filter((r) => r.ok === false);
    const printed = results.filter((r) => r.printed).length;
    out('');
    if (printed) out(`已列出 ${printed} 条离线门禁（未执行；去掉 --no-exec 才跑）。`);
    out(failed.length ? `红项 ${failed.length} 个。` : (printed ? '' : '全部离线门禁通过。'));
  }
  return results.some((r) => r.ok === false) ? 1 : 0;
}
function cmdVerify(ctx) {
  const sections = resolveSections(ctx, { client: ctx.args.client, section: ctx.args.section });
  const rows = [];
  for (const s of sections) {
    if (s.kind === 'external' || s.required === false) continue;
    if (!s.evidence.patterns.length) continue;
    rows.push({
      id: s.id, client: s.client, status: s.status, expected: s.expected.count,
      min: s.evidence.min, count: s.evidence.count, ok: s.evidence.ok,
      files: s.evidence.files, error: s.evidence.error, expectError: s.expected.error,
    });
  }
  const bad = rows.filter((r) => !r.ok || r.expectError);
  if (ctx.args.json) { out(JSON.stringify({ date: ctx.date, ok: bad.length === 0, rows }, null, 2)); }
  else {
    out(`交付证据核对 · ${ctx.date}`);
    for (const r of rows) {
      out(`[${r.ok && !r.expectError ? 'OK' : 'MISS'}] ${r.id} ${r.client} 证据 ${r.count}/${r.min} 期望 ${r.expected === undefined ? '-' : r.expected}`);
      if (r.expectError) out('  ! expect: ' + r.expectError);
      if (!r.ok && r.files.length) out('  files: ' + r.files.slice(0, 5).map((f) => path.relative(WS_ROOT, f)).join(', '));
    }
    out('');
    out(bad.length ? `缺证据/期望错误的节：${bad.length}` : '必需证据齐全。');
  }
  return bad.length ? 1 : 0;
}
// ── 影子对账（Phase 1：每日 plan vs 实际证据）────────────────
const SHADOW_LEDGER = path.join(RUNNER_DIR, 'shadow-ledger.json');
const RETRY_RE = /(retry|republish|stale|backup|\.bak)/i;

function localDateOfTs(ts) {
  const d = new Date(Number(ts));
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function inputPattern(name, ctx) {
  const root = ctx.inputDir || path.join('publish-pipeline', 'input');
  return path.join(root, name);
}
function collectBatchFiles(patterns, ctx) {
  const files = new Set();
  for (const pat of patterns) for (const f of expandPattern(pat, ctx)) {
    if (RETRY_RE.test(path.basename(f))) continue;
    files.add(f);
  }
  return Array.from(files);
}
function readBatchFile(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { items: Array.isArray(j) ? j : (Array.isArray(j.items) ? j.items : []) };
  } catch (e) {
    return { error: '批次读不出 ' + path.basename(file) + '：' + e.message };
  }
}
function countBatchFiles(files) {
  let count = 0;
  const used = [];
  for (const f of files) {
    const r = readBatchFile(f);
    if (r.error) return { count: null, error: r.error, files: used };
    count += r.items.length;
    used.push(path.basename(f) + ':' + r.items.length);
  }
  return { count, files: used, note: used.join(', ') };
}
function itemKeyOf(item) {
  return item && (item.id || item.itemId || item.key || item.slug)
    || JSON.stringify([item && item.platform, item && item.enterprise, item && item.title]);
}
function countUniqueBatchItems(files) {
  const seen = new Set();
  let count = 0, duplicated = 0;
  const used = [];
  for (const f of files) {
    const r = readBatchFile(f);
    if (r.error) return { count: null, error: r.error, files: used };
    used.push(path.basename(f) + ':' + r.items.length);
    for (const item of r.items) {
      const key = itemKeyOf(item);
      if (seen.has(key)) { duplicated++; continue; }
      seen.add(key); count++;
    }
  }
  return {
    count,
    files: used,
    note: used.join(', ') + (duplicated ? '；跨批次去重 ' + duplicated + ' 条' : ''),
  };
}
function countBatchItems(patterns, ctx) {
  return countBatchFiles(collectBatchFiles(patterns, ctx));
}
// 示例企业A创作证据：优先单份 -all（canonical）；无 -all 时跨 batch 按 itemId 去重。
// 1207 的 rest/weixin/sohu-one/zhihu-last 是同一批的拆分/补发，不能相加成 36。
// 1209 另有 example_a-zhihu2-YYYYMMDD.json / example_a-sohu-YYYYMMDD.json 等别名批次，也一并纳管。
function countYunyiCreate(ctx) {
  for (const pat of [
    inputPattern('example_a-{yyyymmdd}-all.json', ctx),
    inputPattern('example_a-{mmdd}-all.json', ctx),
  ]) {
    const canonical = collectBatchFiles([pat], ctx);
    if (canonical.length) return countBatchFiles(canonical);
  }
  const files = collectBatchFiles([
    inputPattern('example_a-{mmdd}*.json', ctx),
    inputPattern('example_a-*-{yyyymmdd}.json', ctx),
  ], ctx);
  return countUniqueBatchItems(files);
}
// 示例企业E自媒体：1207/1208 用 mmdd（example_e-sm-1207-*），1209 起用 yymmdd（...-261209-*）；
// 1208 还有 example_e-sm-1208-zhihu2.json 这种 sm 前缀形态。
function firstBatchFiles(patterns, ctx) {
  for (const pat of patterns) {
    const files = collectBatchFiles([pat], ctx);
    if (files.length) return files;
  }
  return [];
}
function countMinxuanSelfmedia(ctx) {
  const baijiahao = firstBatchFiles([
    inputPattern('example_e-sm-{mmdd}-baijiahao.json', ctx),
    inputPattern('example_e-sm-{yymmdd}-baijiahao.json', ctx),
  ], ctx);
  const sohu = firstBatchFiles([
    inputPattern('example_e-sm-{mmdd}-sohu.json', ctx),
    inputPattern('example_e-sm-{yymmdd}-sohu.json', ctx),
  ], ctx);
  let zhihu = firstBatchFiles([
    inputPattern('example_e-sm-{mmdd}-zhihu-all.json', ctx),
    inputPattern('example_e-sm-{yymmdd}-zhihu-all.json', ctx),
  ], ctx);
  if (!zhihu.length) {
    zhihu = collectBatchFiles([
      inputPattern('example_e-sm-{mmdd}-zhihu.json', ctx),
      inputPattern('example_e-sm-{yymmdd}-zhihu.json', ctx),
      inputPattern('example_e-sm-{mmdd}-zhihu2.json', ctx),
      inputPattern('example_e-sm-{yymmdd}-zhihu2.json', ctx),
      inputPattern('example_e-{yyyymmdd}-zhihu2.json', ctx),
    ], ctx);
  }
  return countBatchFiles(Array.from(new Set([...baijiahao, ...sohu, ...zhihu])));
}
function countFiles(patterns, ctx) {
  const files = new Set();
  for (const pat of patterns) for (const f of expandPattern(pat, ctx)) {
    if (RETRY_RE.test(path.basename(f))) continue;
    files.add(f);
  }
  return { count: files.size, files: Array.from(files).map((f) => path.basename(f)) };
}
// 示例企业A批次自 1210 起采用 example_a-main-YYYYMMDD.json / example_a-weixin-YYYYMMDD.json；
// 旧式 example_a-MMDD*.json 仍兼容，避免交付证据仅因命名差异误报缺失。
function countYunyiBatch(ctx) {
  return countFiles([
    'publish-pipeline/input/example_a-{mmdd}*.json',
    'publish-pipeline/input/example_a-*-{yyyymmdd}.json',
  ], ctx);
}
function countJsonItems(file, ctx, pointer) {
  const p = applyPlaceholders(file, ctx);
  if (!fs.existsSync(abs(p))) return { count: null, note: '文件不存在：' + path.relative(WS_ROOT, abs(p)) };
  try {
    const j = JSON.parse(fs.readFileSync(abs(p), 'utf8'));
    const v = pointer ? getPointer(j, pointer) : (Array.isArray(j) ? j.length : (Array.isArray(j.items) ? j.items.length : null));
    return { count: typeof v === 'number' ? v : null, note: path.relative(WS_ROOT, abs(p)) };
  } catch (e) {
    return { count: null, error: e.message };
  }
}
function countTableRows(file) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  let i = 0;
  while (i < lines.length && !/^\s*\|/.test(lines[i])) i++;
  if (i >= lines.length) return null;
  i++;                                                          // header
  if (i < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[i].trim())) i++; // separator
  let n = 0;
  for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) n++;
  return n;
}
function countDateRows(file, date) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const re = new RegExp('^\\|\\s*' + date.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\|');
  return lines.filter((l) => re.test(l)).length;
}
// 示例企业E GEO 月台账是「## 日期 + 表格」格式，不是日期列；先找日期节，再数该节表格数据行。
function countSectionRows(file, date) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const head = new RegExp('^##\\s+' + date.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$');
  let i = lines.findIndex((l) => head.test(l.trim()));
  if (i < 0) return null;
  i++;
  while (i < lines.length && !/^\s*\|/.test(lines[i])) i++;
  if (i >= lines.length) return 0;
  i++;                                                          // header
  if (i < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[i].trim())) i++; // separator
  let n = 0;
  for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) n++;
  return n;
}
function countProgressDone(ctx, client) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(WS_ROOT, 'publish-pipeline', 'progress.json'), 'utf8'));
    let done = 0, failed = 0;
    for (const [k, v] of Object.entries(p)) {
      if (!k.startsWith(client + ':')) continue;
      if (localDateOfTs(v && v.ts) !== ctx.date) continue;
      if (v.status === 'done') done++;
      else if (['retry', 'failed', 'blocked', 'needs-login'].includes(v.status)) failed++;
    }
    return { count: done, failed, note: `${client} 当天 progress done=${done}${failed ? ' failed=' + failed : ''}` };
  } catch (e) {
    return { count: null, error: e.message };
  }
}
function firstEvidenceFile(section, ctx) {
  for (const pat of section.evidence.patterns || []) {
    const files = expandPattern(pat, ctx);
    if (files.length) return files[0];
  }
  return null;
}
function specialInfo(ctx) {
  const result = path.join(WS_ROOT, 'publish-pipeline', 'out', `geo-special-${ctx.yyyymmdd}.result.json`);
  const plan = path.join(WS_ROOT, 'publish-pipeline', 'cron', `geo-special-${ctx.yyyymmdd}.json`);
  if (fs.existsSync(result)) {
    try {
      const j = JSON.parse(fs.readFileSync(result, 'utf8'));
      const count = Number.isFinite(Number(j.ok)) ? Number(j.ok) : (Number.isFinite(Number(j.total)) ? Number(j.total) : 0);
      return { count, executed: true, note: `专项 result ok=${j.ok === undefined ? '?' : j.ok}/${j.total === undefined ? '?' : j.total}` };
    } catch (e) {
      return { count: 0, executed: true, note: '专项 result 读不出：' + e.message };
    }
  }
  if (fs.existsSync(plan)) {
    try {
      const j = JSON.parse(fs.readFileSync(plan, 'utf8'));
      return { count: 0, executed: false, note: `专项计划存在但无 result（${(j.items || []).length} 篇未执行）` };
    } catch (e) { return { count: 0, executed: false, note: '专项计划读不出：' + e.message }; }
  }
  return { count: 0, executed: false, note: '无专项计划' };
}
function sectionActual(section, ctx, aux) {
  const file = section.reconcileFile
    ? (expandPattern(section.reconcileFile, ctx)[0] || null)
    : firstEvidenceFile(section, ctx);
  switch (section.id) {
    case 'yunyi.create': return countYunyiCreate(ctx);
    case 'yunyi.batch': return countYunyiBatch(ctx);
    case 'yunyi.publish': return countProgressDone(ctx, '示例企业A');
    case 'yunyi.site': return countJsonItems('产物库/文档/example官网内容批次/example_content_{yyyymmdd}.json', ctx);
    case 'yunyi.geo': {
      if (!file) return { count: null, note: '映射文件不存在' };
      const total = countTableRows(file);
      const sub = aux.special.executed ? aux.special.count : 0;
      return { count: total === null ? null : Math.max(0, total - sub), note: `映射 ${total === null ? '?' : total} 单 - 专项 ${sub} 单` };
    }
    case 'yunyi.geo_special': return { count: aux.special.count, note: aux.special.note };
    case 'chunzi.geo':
    case 'longding.geo':
    case 'ouyasi.geo':
    case 'guanyi.geo': {
      if (!file) return { count: null, note: '映射文件不存在' };
      const n = countTableRows(file);
      return { count: n, note: path.basename(file) + ' 表内 ' + (n === null ? '?' : n) + ' 单' };
    }
    case 'ouyasi.site': {
      if (!file) return { count: null, note: '官网批次文档不存在' };
      const n = countTableRows(file);
      return { count: n, note: path.basename(file) + ' 首表 ' + (n === null ? '?' : n) + ' 行' };
    }
    case 'minxuan.geo': {
      if (!file) return { count: null, note: 'GEO 月台账不存在' };
      const sectionRows = countSectionRows(file, ctx.date);
      if (sectionRows !== null) return { count: sectionRows, note: path.basename(file) + ' 日期节内 ' + sectionRows + ' 行' };
      const n = countDateRows(file, ctx.date);
      return { count: n, note: path.basename(file) + ' 当天 ' + n + ' 行' };
    }
    case 'minxuan.shunqi': return countJsonItems('publish-pipeline/input/example_e-{yyyymmdd}-sq.json', ctx);
    case 'guanyi.shunqi': return countJsonItems('publish-pipeline/input/example_c-{yyyymmdd}-sq.json', ctx);
    case 'minxuan.selfmedia': return countMinxuanSelfmedia(ctx);
    default:
      if (section.evidence.patterns.length) return { count: section.evidence.count, note: '证据文件 ' + section.evidence.count + ' 个' };
      return { count: null, info: true, note: '无计数节' };
  }
}
function loadShadowLedger(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(j.days)) j.days = [];
    return j;
  } catch (_) { return { schema: 1, days: [] }; }
}
function saveShadowLedger(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  data.updatedAt = new Date().toISOString();
  const tmp = file + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
// P0-3：失败按件重试——从已有批次里只挑「未 done / retry / failed / needs-login」的 item，
// 输出一个只含失败项的小批次；默认 dry-run，不写文件。blocked 默认不重投（需要 --include-blocked）。
function cmdRetry(ctx) {
  const batchArgs = ctx.args.batch ? String(ctx.args.batch).split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (!batchArgs.length) {
    err('用法：retry --batch <批次.json[,批次2.json]> [--progress progress.json] [--client 企业] [--out 文件] [--include-blocked] [--write] [--json]');
    return 2;
  }
  const progressFile = ctx.args.progress ? abs(String(ctx.args.progress)) : path.join(WS_ROOT, 'publish-pipeline', 'progress.json');
  let progress;
  try { progress = JSON.parse(fs.readFileSync(progressFile, 'utf8')); } catch (e) { err('ERROR: progress 读不出：' + e.message); return 2; }
  const includeBlocked = !!ctx.args['include-blocked'];
  const stats = { batches: 0, input: 0, retry: 0, skipDone: 0, skipBlocked: 0, skipOther: 0, duplicates: 0 };
  const seen = new Set();
  const retryItems = [];
  for (const bf of batchArgs) {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(abs(bf), 'utf8')); } catch (e) { err('ERROR: 批次读不出 ' + bf + '：' + e.message); return 2; }
    const arr = Array.isArray(raw) ? raw : (Array.isArray(raw.items) ? raw.items : null);
    if (!arr) { err('ERROR: 批次不是数组且无 items：' + bf); return 2; }
    stats.batches++;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const ent = item.enterprise || ctx.args.client || '';
      if (ctx.args.client && ent !== ctx.args.client) continue;
      stats.input++;
      if (!item.id) { stats.skipOther++; continue; }
      const platforms = Array.isArray(item.platforms) ? item.platforms : (item.platform ? [item.platform] : []);
      for (const p of platforms) {
        const key = `${ent}:${item.id}:${p}`;
        const st = progress[key] && progress[key].status;
        if (st === 'done') { stats.skipDone++; continue; }
        if (st === 'blocked' && !includeBlocked) { stats.skipBlocked++; continue; }
        if (st && !['retry', 'failed', 'needs-login', 'blocked'].includes(st)) { stats.skipOther++; continue; }
        if (seen.has(key)) { stats.duplicates++; continue; }
        seen.add(key);
        stats.retry++;
        retryItems.push(Object.assign({}, item, { platforms: [p] }));
      }
    }
  }
  const outFile = ctx.args.out
    ? abs(String(ctx.args.out))
    : path.join(WS_ROOT, 'publish-pipeline', 'input', `retry-${ctx.yyyymmdd}-${ctx.args.client || 'all'}.json`);
  if (ctx.args.write) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const tmp = outFile + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(retryItems, null, 2), 'utf8');
    fs.renameSync(tmp, outFile);
  }
  const report = { date: ctx.date, dryRun: !ctx.args.write, progress: path.relative(WS_ROOT, progressFile), out: path.relative(WS_ROOT, outFile), stats, items: retryItems.map((x) => ({ enterprise: x.enterprise, id: x.id, platforms: x.platforms, title: x.title })) };
  if (ctx.args.json) out(JSON.stringify(report, null, 2));
  else {
    out(`RETRY ${ctx.date} ${ctx.args.write ? '已写' : 'dry-run（未写）'} → ${path.relative(WS_ROOT, outFile)}`);
    out(`  输入 ${stats.input} 项；重试 ${stats.retry}；跳过 done=${stats.skipDone} blocked=${stats.skipBlocked} 其它=${stats.skipOther}；重复 ${stats.duplicates}`);
    for (const x of report.items) out(`  - ${x.enterprise} | ${x.id} | ${x.platforms.join(',')} | ${x.title || ''}`);
  }
  return 0;
}
function cmdShadow(ctx) {
  const ledgerFile = ctx.args.ledger ? abs(String(ctx.args.ledger)) : SHADOW_LEDGER;
  // 影子账本必须是一整天的对账结果；不接受 --client/--section 过滤，避免写进半份 OK。
  const sections = resolveSections(ctx, {});
  const gateResults = ctx.args['no-gates'] ? [] : runOfflineGates(ctx, sections, false);
  const gateMap = new Map();
  for (const r of gateResults) {
    if (r.skipped || r.printed) continue;
    if (!gateMap.has(r.section)) gateMap.set(r.section, []);
    gateMap.get(r.section).push(r);
  }
  const aux = { special: specialInfo(ctx) };
  const rows = sections.map((s) => {
    const planned = (typeof s.expected.count === 'number' && !s.expected.error) ? s.expected.count : null;
    const a = sectionActual(s, ctx, aux);
    const actual = (a && a.count !== undefined) ? a.count : null;
    const diff = (planned !== null && actual !== null) ? actual - planned : null;
    const notes = [];
    let verdict = 'OK';
    if (s.status === 'skipped' || s.status === 'paused') { notes.push('不适用：' + s.reasons.join(';')); }
    else if (s.expected.error) { verdict = 'MISMATCH'; notes.push('期望读取失败：' + s.expected.error); }
    else if (a.info) { notes.push(a.note || '信息节'); }
    else if (planned !== null && actual === null) { verdict = 'MISMATCH'; notes.push(a.note || a.error || '无法计算实际值'); }
    else if (diff !== null && diff !== 0) { verdict = 'MISMATCH'; notes.push(`差 ${diff > 0 ? '+' : ''}${diff} ${s.expected.unit || ''}`); }
    else if (planned === null && s.evidence.patterns.length && !s.evidence.ok) { verdict = 'MISMATCH'; notes.push(`证据 ${s.evidence.count}/${s.evidence.min}`); }
    if (a.note) notes.push(a.note);
    if (a.error) notes.push(a.error);
    if (s.expected.deviations && s.expected.deviations.length) {
      notes.push('授权偏离 ' + s.expected.deviations.map((d) => (Number(d.delta) > 0 ? '+' : '') + d.delta + (d.reason ? '：' + d.reason : '')).join('；'));
    }
    const gateRows = gateMap.get(s.id) || [];
    const failedGates = gateRows.filter((r) => r.ok === false);
    const waivedGates = failedGates.filter((r) => gateWaiverFor(ctx.plan, ctx.date, s.id, r.cmd).length);
    const hardFailed = failedGates.filter((r) => !waivedGates.includes(r));
    if (hardFailed.length) { verdict = 'MISMATCH'; notes.push('离线门禁失败：' + hardFailed.map((r) => r.cmd).join(' | ')); }
    if (waivedGates.length) {
      const reasons = Array.from(new Set(waivedGates.flatMap((r) => gateWaiverFor(ctx.plan, ctx.date, s.id, r.cmd).map((w) => w.reason || '未写原因'))));
      notes.push('门禁豁免（' + waivedGates.length + ' 条，历史质量债）：' + reasons.join('；'));
    }
    return {
      id: s.id, client: s.client, title: s.title,
      planned, actual, diff, unit: s.expected.unit || '',
      verdict, note: Array.from(new Set(notes.filter(Boolean))).join('；'),
      status: s.status, evidence: { count: s.evidence.count, min: s.evidence.min, ok: s.evidence.ok },
    };
  });
  const failedGates = gateResults.filter((r) => r.ok === false);
  const waivedFailed = failedGates.filter((r) => gateWaiverFor(ctx.plan, ctx.date, r.section, r.cmd).length);
  const hardFailed = failedGates.filter((r) => !waivedFailed.includes(r));
  const mismatches = rows.filter((r) => r.verdict !== 'OK').map((r) => ({
    id: r.id, client: r.client, planned: r.planned, actual: r.actual, diff: r.diff, note: r.note,
  }));
  const gates = {
    ok: hardFailed.length === 0,
    total: gateResults.filter((r) => !r.skipped && !r.printed).length,
    skipped: ctx.args['no-gates'] ? 'no-gates' : false,
    failed: hardFailed.map((r) => ({ section: r.section, cmd: r.cmd, code: r.code, tail: (r.stdout || r.stderr || r.error || '').split(/\r?\n/).slice(-3).join(' | ') })),
    waived: waivedFailed.map((r) => ({ section: r.section, cmd: r.cmd, code: r.code, reason: gateWaiverFor(ctx.plan, ctx.date, r.section, r.cmd).map((w) => w.reason || '').join('；') })),
  };
  const verdict = (mismatches.length || !gates.ok) ? 'MISMATCH' : 'OK';
  const ledger = loadShadowLedger(ledgerFile);
  const existing = ledger.days.find((d) => d.date === ctx.date);
  const baseline = !!ctx.args.baseline || (existing && existing.baseline === true);
  const entry = {
    date: ctx.date,
    checked_at: new Date().toISOString(),
    baseline: !!baseline,
    verdict,
    gates,
    sections: rows,
    mismatches,
  };
  if (!ctx.args['no-write']) {
    const idx = ledger.days.findIndex((d) => d.date === ctx.date);
    if (idx >= 0) ledger.days[idx] = entry; else ledger.days.push(entry);
    ledger.days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    saveShadowLedger(ledgerFile, ledger);
  }
  const failuresOnly = !!ctx.args['failures-only'];
  if (ctx.args.json) {
    out(JSON.stringify(failuresOnly ? {
      date: entry.date, checked_at: entry.checked_at, baseline: entry.baseline,
      verdict: entry.verdict, gates: entry.gates, mismatches: entry.mismatches,
    } : entry, null, 2));
  } else {
    out(`${failuresOnly ? 'REPORT' : 'SHADOW'} ${ctx.date} baseline=${entry.baseline} verdict=${verdict}`);
    if (!failuresOnly) {
      out('ID'.padEnd(22) + ' PLANNED'.padEnd(9) + ' ACTUAL'.padEnd(9) + ' DIFF'.padEnd(7) + ' VERDICT'.padEnd(9) + ' NOTE');
      for (const r of rows) {
        out(String(r.id).padEnd(22) + ' ' + String(r.planned === null ? '-' : r.planned).padEnd(8) + ' ' + String(r.actual === null ? '-' : r.actual).padEnd(8) + ' ' + String(r.diff === null ? '-' : (r.diff > 0 ? '+' : '') + r.diff).padEnd(6) + ' ' + r.verdict.padEnd(8) + ' ' + r.note);
      }
    }
    out('');
    out(`离线门禁：${gates.total - gates.failed.length}/${gates.total} 通过${gates.skipped ? '（已跳过）' : ''}`);
    if (mismatches.length) {
      out('MISMATCH：');
      for (const m of mismatches) out(`  - ${m.id}：planned=${m.planned === null ? '-' : m.planned} actual=${m.actual === null ? '-' : m.actual} diff=${m.diff === null ? '-' : (m.diff > 0 ? '+' : '') + m.diff}；${m.note}`);
    } else if (failuresOnly) {
      out('无失败项。');
    }
    out(`ledger：${path.relative(WS_ROOT, ledgerFile)}${ctx.args['no-write'] ? '（未写）' : ''}`);
  }
  return verdict === 'OK' ? 0 : 1;
}
// P1-3：一份报告，agent 只读失败项。不写影子账本，不改变任何生产状态。
function cmdReport(ctx) {
  ctx.args['no-write'] = true;
  ctx.args['failures-only'] = true;
  return cmdShadow(ctx);
}
// P0-1：切换前只读体检——5 个影子日是否齐全且全 OK。不接管、不写任何文件。
function cmdAdoptCheck(ctx) {
  const ledgerFile = ctx.args.ledger ? abs(String(ctx.args.ledger)) : SHADOW_LEDGER;
  const ledger = loadShadowLedger(ledgerFile);
  const expected = ctx.args.dates
    ? String(ctx.args.dates).split(',').map((s) => s.trim()).filter(Boolean)
    : ledger.days.map((d) => d.date).sort();
  const rows = expected.map((date) => {
    const d = ledger.days.find((x) => x.date === date);
    return { date, present: !!d, verdict: d ? d.verdict : null, baseline: d ? !!d.baseline : false };
  });
  const missing = rows.filter((r) => !r.present).map((r) => r.date);
  const bad = rows.filter((r) => r.present && r.verdict !== 'OK').map((r) => r.date);
  const planMin = Number((ctx.plan.adoption && ctx.plan.adoption.minDays) || 5);
  const minDays = ctx.args['min-days'] !== undefined ? Number(ctx.args['min-days']) : planMin;
  if (!Number.isInteger(minDays) || minDays < 1) { err('ERROR: --min-days 必须是正整数'); return 2; }
  const baselineEntry = ledger.days.find((d) => d.baseline === true);
  const baselineOk = !!baselineEntry && baselineEntry.verdict === 'OK';
  const ready = rows.length >= minDays && missing.length === 0 && bad.length === 0 && baselineOk;
  const report = { schema: 1, checkedAt: new Date().toISOString(), ledger: path.relative(WS_ROOT, ledgerFile), expected, minDays, rows, ready, green: ready, missing, bad, baseline: baselineEntry ? { date: baselineEntry.date, verdict: baselineEntry.verdict } : null, baselineOk };
  if (ctx.args.json) out(JSON.stringify(report, null, 2));
  else {
    out(`ADOPT-CHECK ${ready ? 'GREEN' : 'RED'}（要求 ≥${minDays} 个影子日、全部 OK、baseline OK）`);
    for (const r of rows) out(`  ${r.present ? (r.verdict === 'OK' ? '[OK]  ' : '[BAD] ') : '[MISS]'} ${r.date}${r.baseline ? ' (baseline)' : ''}`);
    if (missing.length) out('  缺：' + missing.join(', '));
    if (bad.length) out('  非 OK：' + bad.join(', '));
    out(`  baseline：${baselineEntry ? baselineEntry.date + '=' + baselineEntry.verdict : '缺失'}${baselineOk ? '' : '（必须有一条 baseline=true 且 OK）'}`);
    out(`  ledger：${path.relative(WS_ROOT, ledgerFile)}`);
  }
  return ready ? 0 : 1;
}
function cmdRun(ctx) {
  if (ctx.args['allow-live']) {
    err('PHASE1_LIVE_DISABLED：Phase 1 的 daily_runner 不允许真实发布/建单。请继续用现有任务书执行 live 步骤；runner 只做离线门禁与对账。');
    return 2;
  }
  const execSafe = !!ctx.args['exec-safe'] || !!ctx.args.exec;
  const sections = resolveSections(ctx, { client: ctx.args.client, section: ctx.args.section });
  out(`run · ${ctx.date} · ${execSafe ? '执行 offline 门禁' : 'dry-run（不执行任何命令）'}`);
  if (!execSafe) {
    for (const s of sections) {
      out(`[${statusBadge(s.status)}] ${s.id} ${s.title} — 期望 ${s.expected.count !== undefined ? s.expected.count + ' ' + (s.expected.unit || '') : '见来源'}`);
      for (const c of s.commands) out(`    [${c.exec || 'offline'}] ${describeCommand(c, Object.assign({}, ctx, { client: s.client, sectionId: s.id }))}`);
    }
    return 0;
  }
  return cmdGates(ctx);
}
function cmdMark(ctx) {
  const sec = String(ctx.args.section || '').trim();
  const status = String(ctx.args.status || '').trim();
  if (!sec || !status) { err('用法：mark --section <id> --status done|skipped|failed|paused|external [--note "…"] [--date YYYY-MM-DD]'); return 2; }
  if (!['done', 'skipped', 'failed', 'paused', 'external'].includes(status)) { err('非法 status：' + status); return 2; }
  const data = loadRunnerLedger(ctx.date);
  if (!data.sections) data.sections = {};
  data.sections[sec] = { status, note: ctx.args.note ? String(ctx.args.note) : '', at: new Date().toISOString() };
  saveRunnerLedger(ctx.date, data);
  out(`runner 账本已写入：${path.relative(WS_ROOT, runnerLedgerPath(ctx.date))}#${sec}=${status}`);
  return 0;
}

// ── 自测 ────────────────────────────────────────────────────
function selftest() {
  const cases = [];
  const chk = (name, ok, extra) => { cases.push({ name, ok: !!ok, extra }); };
  chk('日期 20261202 归一化', normalizeDate('20261202') === '2026-12-02');
  chk('非法日期 20260230 拒绝', normalizeDate('20260230') === null);
  const ctx = { date: '2026-12-02', yyyymmdd: '20261202', yyyyMM: '2026-12', client: '示例企业A', sectionId: 'yunyi.create' };
  chk('占位符 date', applyPlaceholders('{date}', ctx) === '2026-12-02');
  chk('占位符 yyyymmdd', applyPlaceholders('{yyyymmdd}', ctx) === '20261202');
  chk('占位符 YYYY-MM', applyPlaceholders('{YYYY-MM}', ctx) === '2026-12');
  chk('占位符 client', applyPlaceholders('{client}', ctx) === '示例企业A');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-runner-'));
  try {
    const sub = path.join(tmp, '2026-12');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, '示例企业A-a-20261202.md'), 'x');
    fs.writeFileSync(path.join(sub, '示例企业A-b-20261202.md'), 'x');
    fs.writeFileSync(path.join(sub, '示例企业A-c-20261201.md'), 'x');
    const files = expandPattern(path.join(tmp, '{YYYY-MM}', '*{yyyymmdd}.md'), Object.assign({}, ctx, { yyyyMM: '2026-12' }));
    chk('证据 glob 只命中当天', files.length === 2, 'got ' + files.length);
    const expect = resolveExpect({ expect: { countFrom: { json: path.join(tmp, 'quota.json'), pointer: 'a.total' } } }, ctx);
    fs.writeFileSync(path.join(tmp, 'quota.json'), JSON.stringify({ a: { total: 7 } }));
    const expect2 = resolveExpect({ expect: { countFrom: { json: path.join(tmp, 'quota.json'), pointer: 'a.total' } } }, ctx);
    chk('countFrom 读 JSON', expect2.count === 7 && !expect2.error, JSON.stringify(expect2));
    chk('缺字段 fail-loud', !!expect.error, JSON.stringify(expect));
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
  let bad = 0;
  for (const c of cases) { out((c.ok ? '[OK]   ' : '[FAIL] ') + c.name + (c.ok ? '' : '  ' + (c.extra || ''))); if (!c.ok) bad++; }
  out(`\n自测：${cases.length - bad}/${cases.length} 通过`);
  return bad ? 1 : 0;
}

// ── 入口 ────────────────────────────────────────────────────
function main(argv) {
  const cmd = argv[0] || 'plan';
  if (cmd === 'selftest' || argv.includes('--selftest')) return selftest();
  let ctx;
  try { ctx = buildContext(argv.slice(1)); }
  catch (e) { err('ERROR: ' + e.message); return 2; }
  try {
    if (cmd === 'plan') return cmdPlan(ctx);
    if (cmd === 'gates') return cmdGates(ctx);
    if (cmd === 'verify') return cmdVerify(ctx);
    if (cmd === 'retry') return cmdRetry(ctx);
    if (cmd === 'report') return cmdReport(ctx);
    if (cmd === 'shadow') return cmdShadow(ctx);
    if (cmd === 'adopt-check') return cmdAdoptCheck(ctx);
    if (cmd === 'run') return cmdRun(ctx);
    if (cmd === 'mark') return cmdMark(ctx);
    err('用法：plan|gates|verify|retry|report|shadow|adopt-check|run|mark|selftest [--date YYYY-MM-DD] [--client 企业] [--json] [--handoff] [--baseline]');
    return 2;
  } catch (e) {
    err('ERROR: ' + (e && e.message ? e.message : e));
    return 2;
  }
}

module.exports = {
  PLAN_FILE, RUNNER_DIR, normalizeDate, dateParts, applyPlaceholders,
  loadPlan, buildContext, resolveExpect, expandPattern, checkEvidence, resolveSections, countSectionRows,
  inputPattern, collectBatchFiles, countBatchFiles, countUniqueBatchItems, countYunyiCreate, countMinxuanSelfmedia,
  loadRunnerLedger, saveRunnerLedger, runCommand, commandStatus, describeCommand,
  cmdShadow, cmdReport, cmdRetry, cmdAdoptCheck, SHADOW_LEDGER, gateWaiverFor, main,
};

if (require.main === module) process.exit(main(process.argv.slice(2)));