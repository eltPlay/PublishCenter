'use strict';
/**
 * publish-task.js —— 统一发布任务契约（Phase 2，1211）
 *
 * 目的：给「示例企业F官网」和「GEO 媒体建单」加一个共同的任务入口，输入统一成 JSON，
 *   结果统一成一份可对账的 JSON/JSONL；底层脚本一行不改，仍由它们自己管登录、CMS、
 *   配额、冷却和花钱闸。
 *
 * 支持两种任务：
 *   site.ouyasi  → 工具脚本/example_f_site_publish.js --publish <payload>
 *   media.order  → .workbuddy/skills/geo-article-publish/scripts/media_batch_publish.js
 *                  --mapping <mapping> --enterprise <企业>
 *
 * 安全默认：CLI 默认 dry-run；--apply 才把 --dry-run 去掉。
 *   媒体建单会花钱，所以默认只跑选单/预检。
 *
 * 任务 JSON（schema=1）：
 * {
 *   "schema": 1,
 *   "kind": "site.ouyasi" | "media.order",
 *   "date": "2026-12-11",              // 也接受 20261211
 *   "enterprise": "示例企业F",
 *   "input": "相对工作空间根的路径",
 *   "planned": 4,                       // 可选；缺省从载荷/输出推断
 *   "options": {                        // 可选
 *     "captchaFile": "...",             // site：人工验证码文件
 *     "plan": "...",                    // media：写稿前预选的媒体计划
 *     "media": "A,B",                   // media：显式媒体名单（与 plan 二选一）
 *     "supplement": false,              // media：补发模式
 *     "allowSameArticle": false,        // media：允许同篇同媒体重复
 *     "timeoutMs": 1800000              // 可选，默认 site 30 分钟 / media 20 分钟
 *   }
 * }
 *
 * 结果字段（与 publish-ledger 对齐）：
 *   schema, kind, date, enterprise, executor, channel, target, status, dryRun,
 *   planned, done, published, failed, urls, evidence, note, underlying, generatedAt
 *
 * 落点：publish-pipeline/out/tasks/<date>/<kind>-<企业>.json
 *       publish-pipeline/out/tasks/<date>/<kind>-<企业>.log
 *       publish-pipeline/out/tasks/<date>/events.jsonl   （追加，供后续并账）
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SCHEMA = 1;

const KINDS = {
  'site.ouyasi': {
    label: '示例企业F官网',
    channel: 'site',
    target: 'www.示例企业F.net',
    script: ['工具脚本', 'example_f_site_publish.js'],
    defaultTimeoutMs: 30 * 60 * 1000,
  },
  'media.order': {
    label: 'GEO 媒体建单',
    channel: 'media',
    target: 'GEO 媒体后台',
    script: ['.workbuddy', 'skills', 'geo-article-publish', 'scripts', 'media_batch_publish.js'],
    defaultTimeoutMs: 20 * 60 * 1000,
  },
};

function pad(n) { return String(n).padStart(2, '0'); }
function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function normalizeDate(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return todayLocal();
  const t = s.replace(/[-/]/g, '');
  if (!/^\d{8}$/.test(t)) return null;
  const y = Number(t.slice(0, 4));
  const m = Number(t.slice(4, 6));
  const d = Number(t.slice(6, 8));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
}
function isObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
function resolvePath(root, p) {
  return path.isAbsolute(String(p)) ? String(p) : path.join(root, String(p));
}
function rel(root, p) {
  if (!p) return '';
  const r = path.relative(root, p);
  return (r && !r.startsWith('..') ? r : p).split(path.sep).join('/');
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function sanitize(s) {
  return String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_');
}
function taskError(message) {
  const e = new Error(message);
  e.code = 'TASK';
  return e;
}
function envError(message) {
  const e = new Error(message);
  e.code = 'ENV';
  return e;
}
function kindInfo(kind) {
  const info = KINDS[kind];
  if (!info) throw taskError('未知任务类型：' + kind + '（支持 ' + Object.keys(KINDS).join(' / ') + '）');
  return info;
}
function normalizePlanned(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function normalizeTask(raw, root, expectedKind) {
  if (!isObj(raw)) throw taskError('任务 JSON 必须是对象');
  if (raw.schema !== SCHEMA) throw taskError('任务 schema 必须为 ' + SCHEMA);
  const kind = String(raw.kind || '');
  const info = kindInfo(kind);
  if (expectedKind && kind !== expectedKind) throw taskError(`任务 kind=${kind} 与入口 ${expectedKind} 不一致`);
  const date = normalizeDate(raw.date);
  if (!date) throw taskError('任务 date 格式应为 YYYY-MM-DD 或 YYYYMMDD：' + raw.date);
  const enterprise = String(raw.enterprise || '').trim();
  if (!enterprise) throw taskError('任务缺 enterprise');
  const input = raw.input ? resolvePath(root, raw.input) : '';
  if (!input) throw taskError('任务缺 input');
  if (!fs.existsSync(input)) throw taskError('任务 input 不存在：' + input);
  const options = isObj(raw.options) ? raw.options : {};
  if (kind === 'media.order' && options.plan && options.media) {
    throw taskError('media.order 的 options.plan 与 options.media 只能二选一');
  }
  const task = {
    schema: SCHEMA,
    kind,
    date,
    enterprise,
    input,
    planned: normalizePlanned(raw.planned),
    options,
    taskFile: null,
  };
  if (kind === 'site.ouyasi') {
    // 官网载荷是数组；任务没写 planned 时按数组长度补，避免结果里计划数为空。
    if (task.planned == null) {
      try {
        const payload = readJson(input);
        if (Array.isArray(payload)) task.planned = payload.length;
      } catch (e) { /* 交给底层脚本报错 */ }
    }
  }
  // media 的 planned 优先取任务值；缺省留给底层输出 DONE x/y 推断。
  task._info = info;
  return task;
}

function loadTask(file, root, expectedKind) {
  if (!fs.existsSync(file)) throw taskError('任务文件不存在：' + file);
  let raw;
  try { raw = readJson(file); }
  catch (e) { throw taskError('任务文件不是合法 JSON：' + e.message); }
  const task = normalizeTask(raw, root, expectedKind);
  task.taskFile = file;
  return task;
}

function taskFromArgs(kind, args, root) {
  const raw = {
    schema: SCHEMA,
    kind,
    date: args.date,
    enterprise: args.enterprise,
    input: args.input,
    planned: args.planned,
    options: {
      captchaFile: args['captcha-file'],
      plan: args.plan,
      media: args.media,
      supplement: !!args.supplement,
      allowSameArticle: !!args['allow-same-article'],
      timeoutMs: args['timeout-ms'] ? Number(args['timeout-ms']) : undefined,
    },
  };
  if (!raw.input) throw taskError('缺 --input <任务输入>');
  if (!raw.enterprise) throw taskError('缺 --enterprise <企业名>');
  const task = normalizeTask(raw, root, kind);
  return task;
}

function buildCommand(task, apply, root) {
  const info = kindInfo(task.kind);
  const script = path.join(root, ...info.script);
  if (!fs.existsSync(script)) throw envError('底层脚本不存在：' + script);
  const args = [];
  if (task.kind === 'site.ouyasi') {
    args.push('--publish', task.input);
    if (!apply) args.push('--dry-run');
    if (task.options.captchaFile) args.push('--captcha-file', resolvePath(root, task.options.captchaFile));
  } else {
    args.push('--mapping', task.input, '--enterprise', task.enterprise);
    if (task.options.plan) args.push('--plan', resolvePath(root, task.options.plan));
    else if (task.options.media) args.push('--media', String(task.options.media));
    if (!apply) args.push('--dry-run');
    if (task.options.supplement) args.push('--supplement');
    if (task.options.allowSameArticle) args.push('--allow-same-article');
  }
  return { info, script, args };
}

function jsonLines(stdout) {
  const out = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s[0] !== '{') continue;
    try {
      const v = JSON.parse(s);
      if (isObj(v)) out.push(v);
    } catch (e) { /* 非结果行 */ }
  }
  return out;
}

function tail(s, n) {
  const t = String(s || '');
  return t.length > n ? t.slice(-n) : t;
}
function lastLine(s) {
  const lines = String(s || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : '';
}

function parseSite(task, r, apply) {
  const items = jsonLines(r.stdout).filter((x) => Object.prototype.hasOwnProperty.call(x, 'ok'));
  const ok = items.filter((x) => x.ok === true);
  const bad = items.filter((x) => x.ok !== true);
  const planned = task.planned == null ? items.length : task.planned;
  const done = apply ? ok.length : 0;
  const urls = ok.map((x) => (x.front && x.front.url) || x.url || '').filter(Boolean);
  let status;
  if (!apply) status = r.status === 0 ? 'dry-run' : (r.status === 3 ? 'blocked' : 'failed');
  else if (r.status === 3) status = 'blocked';
  else if (done >= planned && bad.length === 0) status = 'done';
  else if (done > 0) status = 'partial';
  else status = 'failed';
  const why = lastLine(r.stdout) || lastLine(r.stderr);
  const note = status === 'dry-run'
    ? '默认 dry-run，未发布'
    : status === 'blocked'
      ? '需要人工登录（NEED_HUMAN_LOGIN）'
      : status === 'failed' && !apply
        ? `dry-run 预检未过${why ? '：' + why : ''}`
        : `${done}/${planned} 已上线${bad.length ? `，失败/拦截 ${bad.length}` : ''}`;
  return {
    planned,
    done,
    published: done,
    failed: bad.length || (status === 'failed' ? 1 : 0),
    urls,
    status,
    note,
  };
}

function parseMedia(task, r, apply) {
  const ordersFile = path.join(path.dirname(task.input), 'media_orders.json');
  let orders = [];
  if (apply && fs.existsSync(ordersFile)) {
    try {
      const j = readJson(ordersFile);
      orders = Array.isArray(j.orders) ? j.orders : [];
    } catch (e) { /* 交给状态判断 */ }
  }
  const m = /(DONE|PARTIAL)\s+(\d+)\s*\/\s*(\d+)/.exec(String(r.stdout || ''));
  const planned = task.planned != null ? task.planned : (m ? Number(m[3]) : orders.length);
  const done = apply ? orders.length : 0;
  let status;
  if (!apply) status = r.status === 0 ? 'dry-run' : (r.status === 4 ? 'blocked' : 'failed');
  else if (r.status === 4) status = 'blocked';
  else if (r.status === 0) status = 'done';
  else if (done > 0) status = 'partial';
  else status = 'failed';
  const why = lastLine(r.stdout) || lastLine(r.stderr);
  const note = status === 'dry-run'
    ? '默认 dry-run，未建单未扣费'
    : status === 'blocked'
      ? '租户/企业不匹配（退码 4）'
      : status === 'failed' && !apply
        ? `dry-run 预检未过${why ? '：' + why : ''}`
        : `${done}/${planned} 建单${status === 'partial' ? '（部分失败）' : ''}`;
  const failed = status === 'partial'
    ? Math.max(0, planned - done)
    : status === 'failed' ? (apply ? Math.max(0, planned - done) : 1) : 0;
  return {
    planned,
    done,
    published: 0,
    failed,
    urls: [],
    status,
    note,
  };
}

function tail(s, n) {
  const t = String(s || '');
  return t.length > n ? t.slice(-n) : t;
}

function writeResult(root, task, result, stdout, stderr) {
  const dir = path.join(root, 'publish-pipeline', 'out', 'tasks', task.date);
  fs.mkdirSync(dir, { recursive: true });
  const base = `${task.kind.replace(/\./g, '-')}-${sanitize(task.enterprise)}`;
  const jsonFile = path.join(dir, base + '.json');
  const logFile = path.join(dir, base + '.log');
  const eventFile = path.join(dir, 'events.jsonl');
  fs.writeFileSync(logFile, `# ${task.kind} ${task.date} ${task.enterprise}\n\n## stdout\n${String(stdout || '')}\n## stderr\n${String(stderr || '')}\n`, 'utf8');
  result.evidence = [rel(root, task.input)];
  const ordersFile = path.join(path.dirname(task.input), 'media_orders.json');
  if (task.kind === 'media.order' && fs.existsSync(ordersFile)) result.evidence.push(rel(root, ordersFile));
  result.evidence = result.evidence.concat([rel(root, jsonFile), rel(root, logFile)]).filter(Boolean);
  fs.writeFileSync(jsonFile, JSON.stringify(result, null, 2) + '\n', 'utf8');
  fs.appendFileSync(eventFile, JSON.stringify(result) + '\n', 'utf8');
  return { jsonFile, logFile, eventFile };
}

function runTask(task, opts) {
  const o = opts || {};
  const root = o.root || path.resolve(__dirname, '..', '..');
  const apply = !!o.apply;
  const info = kindInfo(task.kind);
  const cmd = buildCommand(task, apply, root);
  const timeoutMs = Number(task.options.timeoutMs) || info.defaultTimeoutMs;
  const started = Date.now();
  const r = spawnSync(process.execPath, [cmd.script, ...cmd.args], {
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
  });
  const parsed = task.kind === 'site.ouyasi' ? parseSite(task, r, apply) : parseMedia(task, r, apply);
  const result = {
    schema: SCHEMA,
    kind: task.kind,
    date: task.date,
    enterprise: task.enterprise,
    executor: 'task',
    channel: info.channel,
    target: info.target,
    status: parsed.status,
    dryRun: !apply,
    planned: parsed.planned,
    done: parsed.done,
    published: parsed.published,
    failed: parsed.failed,
    urls: parsed.urls,
    evidence: [],
    note: parsed.note,
    underlying: {
      script: rel(root, cmd.script),
      args: cmd.args.slice(),
      exitCode: r.status == null ? -1 : r.status,
      signal: r.signal || null,
      error: r.error ? String(r.error.message || r.error) : null,
      ms: Date.now() - started,
      stdoutTail: tail(r.stdout, 4000),
      stderrTail: tail(r.stderr, 2000),
    },
    generatedAt: new Date().toISOString(),
  };
  const files = writeResult(root, task, result, r.stdout, r.stderr);
  const exitCode = result.status === 'done' || result.status === 'dry-run'
    ? 0
    : result.status === 'blocked' ? 3 : 1;
  return { result, exitCode, files };
}

module.exports = {
  SCHEMA,
  KINDS,
  normalizeDate,
  loadTask,
  taskFromArgs,
  buildCommand,
  runTask,
  readJson,
  rel,
};