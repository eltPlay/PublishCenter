'use strict';
/**
 * daily_dashboard_cron.js —— 每日 08:40 看板流水线（计划任务入口，可手动重跑）
 *
 * 流程：
 *   ⓪ 汇入远端采集文件（return\<机器>\ → out\，校验 JSON/date/clients，不合格按缺失）
 *   ① 生成当日看板数据并跑三方对账（day_dashboard.js --json / --verify）
 *   ①b 把同一份看板 JSON 落成统一发布账本（publish_ledger.js --apply →
 *      产物库/文档/_运营/映射台账/<YYYY-MM>/publish-ledger-<YYYYMMDD>.jsonl；失败只记日志，不阻断）
 *   ② 对账不通过或缺数 → 只发「数据不完整 + 缺失项清单」告警，不部署
 *   ③ 对账通过 → 生成 HTML → 部署 TRAE 站点 → 推「发布早报」
 *
 * 停发日（1214 用户定）：周末与跳过日 05:00 班次不排，当日没有创作台账／每日体检属正常，
 *   day_dashboard.js 不把这两件计进完整性门；本脚本据此改推「停发日简版」早报——只列当日
 *   真有动作的客户（现行＝03:00 示例企业B独立任务），其余客户合成一行「当日无班次，不计缺口」，
 *   客户机上报另给一行。看板照常部署（用户 1214 定：站点始终显示当天）。
 *
 * 推送通道：企业微信智能机器人（wecom-cli message aibot send）
 *   收件人 = 授权人本人（wecom-cli identity whoami），无需外部 webhook。
 *
 * 日志：publish-pipeline/out/dashboard-cron-YYYYMMDD.log
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\daily_dashboard_cron.js
 *   ... --date 2026-12-10       # 补跑指定日期
 *   ... --no-deploy             # 只生成 + 对账 + 推送，不部署（排查用）
 *   ... --dry-run               # 只跑流程并打印消息，不发送、不部署
 *   ... --only-message          # 跳过生成/对账，直接用当日数据重发一次早报（排查推送）
 *
 * 退码：0=对账通过且（如需）已推送；1=对账失败/缺数（已发告警）；3=生成失败；4=推送失败。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const NODE = process.execPath;
const DASH = path.join(ROOT, 'publish-pipeline', 'scripts', 'day_dashboard.js');
// 「当日有没有动作」的判据正本在 day_dashboard.js（看板与早报必须同一个口径，别抄第二份）
const { customerHadWorkToday } = require(DASH);
const OUT_DIR = path.join(ROOT, 'publish-pipeline', 'out');

const SITE_ID = '37ove5ocp3ocqy04sg2';
const SITE_URL = 'https://37ove5ocp3ocqy04sg2.traesite.cn';
// TRAE 站点所属 project；trae-deploy.exe 在计划任务/裸终端里不会自动带这个上下文，
// 缺了会报 MISSING_RUNTIME_CONTEXT。值来自 Trae 站点列表的 project_id（1211 取证）。
const TRAE_PROJECT_ID = process.env.TRAE_PROJECT_ID || '6b160e63a662a8bae359c8e5';
// trae-deploy.exe 还要求 TRAE_CHAT_SESSION_ID / TRAE_USER_MESSAGE_ID 等 Trae 会话上下文；
// 计划任务里没有这些 env。值放 gitignored 的 secrets/trae-deploy.json，换机时按该机 Trae 重填。
const TRAE_DEPLOY_CTX = path.join(ROOT, 'publish-pipeline', 'secrets', 'trae-deploy.json');
const DEPLOY_CLI = process.env.TRAE_DEPLOY || path.join(
  process.env.USERPROFILE || 'C:\\Users\\user',
  '.trae-cn', 'plugins', 'trae-remote-official', 'deployment', '0.0.43',
  'skills', 'deployment', 'bin', 'win32-x64', 'trae-deploy.exe'
);
const WECOM_CLI = process.env.WECOM_CLI || path.join(
  ROOT, 'runtime', 'node', 'node_modules', '@wecom', 'cli', 'node_modules',
  '@wecom', 'cli-win32-x64', 'bin', 'wecom-cli.exe'
);
// ⚠ 1211：不能用 'wecom-cli' 这个名字——它是 runtime\node 下的 .ps1/.cmd 包装器，
// Node 的 spawnSync 在 Windows 上不会执行它们（实测 ENOENT）。直接指到平台 exe。
// 凭证由 CLI 自己按用户保存（`wecom-cli auth show` 可查），不再读 secrets\wecom-bot.json。

function pad(n) { return String(n).padStart(2, '0'); }
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function ymd(date) { return date.split('-').join(''); }
function nowText() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function parseArgs(argv) {
  const o = { date: null, deploy: true, dryRun: false, onlyMessage: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') o.date = argv[++i];
    else if (a === '--no-deploy') o.deploy = false;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--only-message') o.onlyMessage = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('未知参数：' + a);
  }
  return o;
}

// ── 日志 ───────────────────────────────────────────────
let LOG_FILE = null;
let CURRENT_DATE = null;
function initLog(date) {
  LOG_FILE = path.join(OUT_DIR, `dashboard-cron-${ymd(date)}.log`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
}
function log(msg) {
  const line = `[${nowText()}] ${msg}`;
  console.log(line);
  if (LOG_FILE) {
    try { fs.appendFileSync(LOG_FILE, line + '\n', 'utf8'); } catch (e) { /* 日志失败不阻断 */ }
  }
}

// ── 子进程 ─────────────────────────────────────────────
function runNodeDash(args, timeoutMs) {
  const r = spawnSync(NODE, [DASH, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: timeoutMs || 300000,
    maxBuffer: 64 * 1024 * 1024, windowsHide: true
  });
  return {
    code: r.status == null ? -1 : r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    error: r.error ? String(r.error.message) : ''
  };
}

// ── 推送（企业微信智能机器人） ─────────────────────────
function findUserId(obj, depth) {
  // 1211：wecom-cli 1.3.x 的 whoami 顶层只有 security_notice / extra_identity_context，
  // 真人身份写在文本里（「授权真人用户身份：名字：… ID：…」）。只在授权真人段之后取 ID，
  // 避免误取前面的机器人 ID；字符串里没有就返回 null，继续按对象递归。
  if (typeof obj === 'string') {
    const m = /授权真人用户身份[\s\S]*?ID[：:]\s*([A-Za-z0-9_-]+)/.exec(obj);
    return m ? m[1] : null;
  }
  if (!obj || typeof obj !== 'object' || (depth || 0) > 5) return null;
  for (const k of ['userid', 'user_id', 'UserId']) {
    if (typeof obj[k] === 'string' && obj[k]) return obj[k];
  }
  for (const v of Object.values(obj)) {
    const hit = findUserId(v, (depth || 0) + 1);
    if (hit) return hit;
  }
  return null;
}
function resolveChatId() {
  if (process.env.WECOM_CHAT_ID) return { id: process.env.WECOM_CHAT_ID, from: 'env' };
  const r = spawnSync(WECOM_CLI, ['identity', 'whoami'], {
    encoding: 'utf8', timeout: 60000, windowsHide: true
  });
  const out = (r.stdout || '').trim();
  if (r.status !== 0) return { id: null, error: out || (r.stderr || '').trim() };
  try {
    const id = findUserId(JSON.parse(out));
    if (!id) return { id: null, error: 'whoami 返回里没有 userid：' + out.slice(0, 200) };
    return { id, from: 'whoami' };
  } catch (e) {
    return { id: null, error: 'whoami 输出无法解析：' + out.slice(0, 200) };
  }
}
function sendWecom(text, chatId) {
  const payload = JSON.stringify({
    chat_id: chatId,
    msg_type: 'markdown',
    markdown: { content: text }
  });
  const r = spawnSync(WECOM_CLI, ['message', 'aibot', 'send', '--json', payload], {
    encoding: 'utf8', timeout: 90000, windowsHide: true
  });
  return {
    ok: r.status === 0,
    code: r.status == null ? -1 : r.status,
    stdout: (r.stdout || '').trim(),
    stderr: (r.stderr || '').trim()
  };
}
function deliver(text, opts) {
  // 无论推送是否成功，先把最终文案落盘，保证可追溯、可人工补发。
  try {
    const brief = path.join(OUT_DIR, 'daily-brief-' + ymd(CURRENT_DATE || today()) + '.md');
    fs.writeFileSync(brief, text + '\n', 'utf8');
    log('文案已落盘：' + brief);
  } catch (e) { log('文案落盘失败：' + e.message); }
  if (opts.dryRun) {
    log('DRY-RUN：跳过发送，消息内容如下');
    log('----- 消息开始 -----');
    text.split('\n').forEach((l) => log(l));
    log('----- 消息结束 -----');
    return { ok: true, dry: true };
  }
  const who = resolveChatId();
  if (!who.id) {
    log('推送失败：无法取得收件人（' + (who.error || '未知') + '）');
    return { ok: false, error: who.error };
  }
  log('推送目标：授权人本人（来源 ' + who.from + '）');
  let res = sendWecom(text, who.id);
  if (res.ok) {
    log('推送成功（企业微信 markdown）');
    return res;
  }
  log('推送失败（第 1 次）：' + (res.stderr || res.stdout || '退码 ' + res.code) + '；3 秒后重试一次');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  res = sendWecom(text, who.id);
  if (res.ok) log('推送成功（企业微信 markdown，第 2 次）');
  else log('推送失败（第 2 次，已放弃）：' + (res.stderr || res.stdout || '退码 ' + res.code));
  return res;
}

// ── 早报文本 ───────────────────────────────────────────
function planText(c) {
  if (c.planLane && c.planLane.planned != null) {
    const done = c.planLane.done == null ? c.done : c.planLane.done;
    return `${done}/${c.planLane.planned}`;
  }
  if (c.planned != null) return `${c.done == null ? '缺数' : c.done}/${c.planned}`;
  return null;
}
function customerLine(c) {
  const merge = c.merge ? ` · ${c.merge.text}` : '';
  if (!c.source || c.source === 'openchamber') {
    if (Array.isArray(c.lanes) && c.lanes.length) {
      const parts = c.lanes
        .filter((l) => l && l.doneText && l.doneText !== '无批次计划')
        .slice(0, 3)
        .map((l) => `${l.label} ${l.doneText}`);
      if (parts.length) return `${c.enterprise}：${parts.join(' · ')}${merge}`;
    }
    if (c.planLane) return `${c.enterprise}：${planText(c)}${merge}`;
    return `${c.enterprise}：无批次计划（来源 OpenChamber）${merge}`;
  }
  if (c.planned == null) return `${c.enterprise}：未排批${merge}`;
  // 与看板同口径：inPlan/extra/gap 由 day_dashboard.js 归一后给出（平台级未跑/失败，剔除条目 ID 噪声）。
  const inPlan = c.inPlan == null ? Math.max(0, c.planned - (c.missing || 0) - (c.failed || 0)) : c.inPlan;
  const extra = c.extra == null ? Math.max(0, (c.done || 0) - inPlan) : c.extra;
  const gap = c.gap == null ? Math.max(0, c.planned - inPlan) : c.gap;
  const tail = extra > 0 ? `（计划外补发 ${extra}）` : '';
  const gapText = gap > 0 ? ` · 缺口 ${gap}` : '';
  return `${c.enterprise}：${inPlan}/${c.planned}${tail}${gapText}${merge}`;
}
function buildMorningMessage(model) {
  const k = model.kpi || {};
  const core = model.core || {};
  const lines = [];
  lines.push(`# 发布早报 · 数据截至 08:40`);
  const reasons = (model.overall && model.overall.reasons) ? model.overall.reasons.filter(Boolean) : [];
  lines.push(`总体：${model.overall ? model.overall.label : '缺数'}${reasons.length ? '（' + reasons.join('；') + '）' : ''}`);
  lines.push(`主指标（有计划的 4 家）：计划 ${core.planned} · 计划内 ${core.inPlan} · 补发 ${core.extra} · 缺口 ${core.gap}`);
  lines.push(`公司机：发布 ${k.companyPublished} · 失败 ${k.failed} · 草稿 ${k.draft} · 缺链 ${k.noLink}`);
  if (k.extraFailed) lines.push(`计划外失败 ${k.extraFailed}（不占计划名额，不计入完成率）`);
  lines.push(`示例企业D机：${k.longdingPublished} · 示例企业A机：${k.yunyiPublished}`);
  for (const c of (model.customers || [])) lines.push(customerLine(c));
  const blockers = Array.isArray(model.blockers) ? model.blockers : [];
  if (blockers.length) {
    const names = blockers.slice(0, 3)
      .map((b) => `${b.title || b.client || String(b)}${b.note ? `（${b.note}）` : ''}`)
      .join('；');
    lines.push(`卡点：${names}${blockers.length > 3 ? ` 等 ${blockers.length} 项` : ''}`);
  } else {
    lines.push('卡点：无（快照卡点已按实时复核销项）');
  }
  lines.push(`看板：${SITE_URL}`);
  lines.push('注：数据截至采集时刻（08:40 生成）；当日发布失败的条目由人工补发，补发成功后不计入缺口。');
  return lines.join('\n');
}
// ── 停发日简版（1214 用户定）───────────────────────────────
// 周末与跳过日 05:00 班次不排，六家里通常只有 03:00 的示例企业B独立任务有产出。全量模板会把
// 「五家 0/0」说成待补、把当日无台账说成缺数（1212/1213 就是只发了告警、示例企业B那 40 单没报出去）。
// 停发日只列当日真有动作的客户，其余合成一行「无班次、不计缺口」；客户机上报保留一行，
// 免得「没写」被读成「没数」。判据（是否停发日、当日有无动作）全部取 day_dashboard.js。
function weekdayCn(model) {
  const rd = model.restDay || {};
  if (typeof rd.weekday === 'number') return ['日', '一', '二', '三', '四', '五', '六'][rd.weekday];
  const d = new Date(String(model.date || today()).replace(/-/g, '/') + ' 00:00:00');
  return ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
}
function buildRestDayMessage(model) {
  const rd = model.restDay || {};
  const k = model.kpi || {};
  const customers = model.customers || [];
  const active = customers.filter(customerHadWorkToday);
  const idle = customers.filter((c) => !customerHadWorkToday(c));
  const lines = [];
  lines.push(`# 发布早报 · 停发日简版（${model.date} 星期${weekdayCn(model)}）`);
  lines.push(`当日停发：${(rd.reasons || []).join('；') || '非排班日'}`);
  lines.push(active.length
    ? `当日有动作的客户 ${active.length} 家：`
    : '当日无任何发布动作');
  for (const c of active) lines.push(`- ${customerLine(c)}`);
  if (idle.length) lines.push(`其余 ${idle.length} 家（${idle.map((c) => c.enterprise).join('、')}）：当日无班次，不计缺口。`);
  lines.push(`公司机：发布 ${k.companyPublished} · 失败 ${k.failed} · 草稿 ${k.draft} · 缺链 ${k.noLink}`);
  const machines = ((model.remote || {}).machines) || [];
  if (machines.length) {
    lines.push('客户机：' + machines.map((m) => {
      if (!m.available) return `${m.label} 未上报`;
      const done = (m.totals && m.totals.done) || 0;
      return `${m.label} ${done}/${m.planned == null ? '缺数' : m.planned}`;
    }).join(' · ') + '（停发日不跑，计划照旧）');
  }
  if ((model.restNotes || []).length) lines.push('当日无件（属正常）：' + model.restNotes.join('；'));
  const blockers = Array.isArray(model.blockers) ? model.blockers : [];
  if (blockers.length) {
    const names = blockers.slice(0, 3)
      .map((b) => `${b.title || b.client || String(b)}${b.note ? `（${b.note}）` : ''}`)
      .join('；');
    lines.push(`卡点：${names}${blockers.length > 3 ? ` 等 ${blockers.length} 项` : ''}`);
  } else {
    lines.push('卡点：无');
  }
  lines.push(`看板：${SITE_URL}`);
  lines.push('注：停发日简版由 08:40 流水线生成，数据截至采集时刻；当日无创作台账／每日体检属排班结果，不计入数据完整性。');
  return lines.join('\n');
}
function buildMorningMessageFor(model) {
  return (model.restDay && model.restDay.active) ? buildRestDayMessage(model) : buildMorningMessage(model);
}
function buildAlertMessage(date, verify, model) {
  const lines = [];
  lines.push(`# ⚠ 数据不完整 · ${date} 08:40 早报未生成`);
  lines.push(`三方对账未通过（退出码 ${verify.code}），本次不推送正常摘要、不部署看板。`);
  if (model && model.restDay && model.restDay.active) {
    // 停发日已经豁免掉「当日无台账／无体检」两类（1214）；走到这里说明是别的真故障，
    // 把停发事实写在告警里，免得下次有人又去查「为什么没有台账」。
    lines.push(`当日为停发日（${model.restDay.reasons.join('；')}）；创作台账／每日体检当日无件不计故障。`);
  }
  const text = verify.stdout || '';
  const detail = [];
  let inRest = false;
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    // 停发日小节只是留痕，不是缺失项，别混进「缺失 / 不一致项」清单
    if (s.startsWith('停发日（')) { inRest = true; continue; }
    if (!s.startsWith('- ')) inRest = false;
    if (inRest) continue;
    if (s.includes('不一致') || s.startsWith('- ') || s.startsWith('缺数项') || s.startsWith('数据完整性检查')) {
      detail.push(s);
    }
  }
  if (detail.length) {
    lines.push('缺失 / 不一致项：');
    for (const d of detail.slice(0, 12)) lines.push(d.startsWith('- ') ? d : `- ${d}`);
  } else {
    lines.push('缺失 / 不一致项：详见 publish-pipeline/out/reconcile-' + ymd(date) + '.txt');
  }
  if (model && Array.isArray(model.integrity) && model.integrity.length) {
    lines.push('数据完整性：');
    for (const m of model.integrity.slice(0, 8)) lines.push(`- ${m}`);
  }
  return lines.join('\n');
}

// ── 部署 ───────────────────────────────────────────────
function deployDashboard(date, htmlFile, opts) {
  if (!opts.deploy || opts.dryRun) { log('跳过部署（' + (opts.dryRun ? 'dry-run' : '--no-deploy') + '）'); return { ok: true, skipped: true }; }
  if (!fs.existsSync(htmlFile)) { log('部署跳过：看板 HTML 不存在 ' + htmlFile); return { ok: false, error: 'html missing' }; }
  if (!fs.existsSync(DEPLOY_CLI)) { log('部署跳过：trae-deploy 不存在 ' + DEPLOY_CLI); return { ok: false, error: 'cli missing' }; }

  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trae-deploy-'));
  const pub = path.join(srcDir, 'public');
  fs.mkdirSync(pub, { recursive: true });
  fs.copyFileSync(htmlFile, path.join(pub, 'index.html'));
  const cfgFile = path.join(srcDir, 'exec.json');
  fs.writeFileSync(cfgFile, '{}', 'utf8');
  let traeCtx = {};
  try { traeCtx = JSON.parse(fs.readFileSync(TRAE_DEPLOY_CTX, 'utf8')); } catch (e) { /* 缺文件时退回 process.env，部署会报 MISSING_RUNTIME_CONTEXT */ }
  const deployEnv = Object.assign({}, process.env, {
    TRAE_PROJECT_ID: traeCtx.projectId || TRAE_PROJECT_ID,
    TRAE_CHAT_SESSION_ID: traeCtx.chatSessionId || process.env.TRAE_CHAT_SESSION_ID,
    TRAE_USER_MESSAGE_ID: traeCtx.userMessageId || process.env.TRAE_USER_MESSAGE_ID,
    TRAE_JWT_TOKEN_PATH: traeCtx.jwtTokenPath || process.env.TRAE_JWT_TOKEN_PATH,
    TRAE_GLOBAL_STORAGE_DIR: traeCtx.globalStorageDir || process.env.TRAE_GLOBAL_STORAGE_DIR,
    TRAE_USER_DATA_DIR: traeCtx.userDataDir || process.env.TRAE_USER_DATA_DIR,
    TRAE_LANE: traeCtx.lane || process.env.TRAE_LANE || 'prod',
    TRAE_REGION: traeCtx.region || process.env.TRAE_REGION || 'cn',
    TRAE_BRAND_NAME: traeCtx.brandName || process.env.TRAE_BRAND_NAME || 'Trae CN',
    TRAE_SANDBOX_NEW_PERMISSION: '1'
  });

  log('部署开始：source=' + srcDir);
  const create = spawnSync(DEPLOY_CLI, [
    'deployments', 'create',
    '--site-id', SITE_ID,
    '--title', `每日创作与发布看板 ${date}`,
    '--description', `PublishCenter 每日创作与发布看板（6 家客户当日创作/发布/缺口/远程快照）；源文件 ${htmlFile}；静态单页，数据内嵌。`,
    '--type', 'static-web',
    '--source-dir', srcDir,
    '--execution-config', cfgFile,
    '--app-tags', '123,134,156'
  ], { encoding: 'utf8', timeout: 600000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: deployEnv });

  const out = create.stdout || '';
  let depId = null;
  try {
    const j = JSON.parse(out);
    depId = (j.data && (j.data.deployment_id || (j.data.deployment && j.data.deployment.deployment_id))) || null;
  } catch (e) { /* 下面统一报错 */ }

  if (create.status !== 0 || !depId) {
    log('部署失败：' + ((create.stderr || out).trim().slice(0, 800) || ('退码 ' + create.status)));
    cleanup(srcDir);
    return { ok: false, error: 'create failed' };
  }
  log('部署已创建：' + depId + '，等待终态');
  const wait = spawnSync(DEPLOY_CLI, ['deployments', 'wait', '--deployment-id', depId], {
    encoding: 'utf8', timeout: 600000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: deployEnv
  });
  let state = null;
  try {
    const j = JSON.parse(wait.stdout || '{}');
    state = j.data && j.data.deployment ? j.data.deployment.status : null;
  } catch (e) { /* ignore */ }
  cleanup(srcDir);
  if (wait.status === 0 && (state === 9 || state === null)) {
    log('部署完成：' + SITE_URL);
    return { ok: true, deploymentId: depId };
  }
  log('部署未确认成功：' + ((wait.stderr || wait.stdout || '').trim().slice(0, 800)));
  return { ok: false, deploymentId: depId };
}
function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

// ── 步骤 0：远端采集文件汇入 ────────────────────────────
// 远端 08:20 采集后 PUT http://203.0.113.10:8443/ul/<machine>/remote-status-YYYYMMDD.json，
// 8443（deploy_http_server.js）落盘到 return\<machine>\；这里校验后搬进 out\ 供看板读取。
// 不合格（解析失败 / date 不是当日 / clients 为空）一律按「缺失」处理，绝不落成本地文件。
// 测试可用 DASH_RETURN_ROOT 指向夹具目录；生产不设该变量。
const RETURN_ROOT = process.env.DASH_RETURN_ROOT || path.join('D:\\path\\to\\ops-share', 'wbops', 'return');
const REMOTE_MACHINES = ['longding', 'yunyi'];

function readRemoteStatus(file, date) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { ok: false, why: '读不到' }; }
  let data;
  try { data = JSON.parse(raw); } catch (e) { return { ok: false, why: 'JSON 解析失败' }; }
  if (!data || typeof data !== 'object') return { ok: false, why: '不是 JSON 对象' };
  if (String(data.date || '') !== date) return { ok: false, why: `date=${data.date || '空'} 不等于 ${date}` };
  if (!Array.isArray(data.clients) || data.clients.length === 0) return { ok: false, why: 'clients 为空' };
  return { ok: true, data };
}

function ingestRemoteStatus(date) {
  const compact = ymd(date);
  log('步骤 0：汇入远端采集文件（8443 上行 → out）');
  for (const m of REMOTE_MACHINES) {
    const src = path.join(RETURN_ROOT, m, `remote-status-${compact}.json`);
    const dst = path.join(OUT_DIR, `remote-status-${compact}-${m}.json`);
    if (fs.existsSync(dst)) {
      const cur = readRemoteStatus(dst, date);
      if (cur.ok) {
        // 1211：远端重新上报过就用新的覆盖（真实上报优先于早先落盘的快照）
        const fresher = fs.existsSync(src) && fs.statSync(src).mtimeMs > fs.statSync(dst).mtimeMs;
        if (!fresher) { log(`  ${m}：out 已有当日合格文件（${cur.data.clients.length} 家客户），跳过搬运`); continue; }
      } else {
        log(`  ${m}：out 里当日文件不合格（${cur.why}），尝试用远端文件覆盖`);
      }
    }
    if (!fs.existsSync(src)) { log(`  ${m}：远端未上报（return\\${m}\\remote-status-${compact}.json 不存在）`); continue; }
    const got = readRemoteStatus(src, date);
    if (!got.ok) { log(`  ${m}：远端文件不合格（${got.why}）→ 按缺失处理，不搬运`); continue; }
    try {
      fs.copyFileSync(src, dst);
      log(`  ${m}：已搬运 ${got.data.clients.length} 家客户 → ${path.basename(dst)}（generatedAt ${got.data.generatedAt || '未填'}）`);
    } catch (e) {
      log(`  ${m}：搬运失败（${e.message}）→ 按缺失处理`);
    }
  }
}

// ── 主流程 ─────────────────────────────────────────────
function main(argv) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (e) { console.error('参数错：' + e.message); return 2; }
  if (opts.help) {
    console.log('用法：node daily_dashboard_cron.js [--date YYYY-MM-DD] [--no-deploy] [--dry-run] [--only-message]');
    return 0;
  }
  const date = opts.date || today();
  CURRENT_DATE = date;
  initLog(date);
  log(`==== 每日看板流水线开始 ${date} ====`);
  log('推送通道：企业微信智能机器人；收件人由 CLI whoami 解析，凭证由 CLI 按用户保存（不打印）');
  ingestRemoteStatus(date);

  // ① 数据
  log('步骤 1/4：生成看板数据（--json）');
  const json = runNodeDash(['--date', date, '--json']);
  let model = null;
  try { model = JSON.parse(json.stdout); }
  catch (e) {
    log('生成失败：--json 输出无法解析（退码 ' + json.code + '）');
    if (json.stderr) log(json.stderr.slice(0, 800));
    deliver(`# ⚠ 数据不完整 · ${date} 08:40 早报未生成\n看板数据生成失败（day_dashboard.js 退码 ${json.code}），本次不推送正常摘要、不部署看板。\n请查看日志：publish-pipeline/out/dashboard-cron-${ymd(date)}.log`, opts);
    return 3;
  }
  log(`已取数：总体 ${model.overall && model.overall.label}，客户 ${model.customers ? model.customers.length : 0} 家`);

  // ①b 统一发布账本（Phase 1，1211）：把看板同一份归一化数据写成 publish-ledger-<date>.jsonl。
  // 写在部署之前：即使对账失败/不部署，账本也保留当日 exec/channel 口径，便于次日查。
  try {
    const dashJson = path.join(OUT_DIR, `dashboard-${ymd(date)}.json`);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(dashJson, JSON.stringify(model, null, 2), 'utf8');
    const ledgerScript = path.join(ROOT, 'publish-pipeline', 'scripts', 'publish_ledger.js');
    const lg = spawnSync(NODE, [ledgerScript, '--date', date, '--json-file', dashJson, '--apply'], {
      cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    });
    if (lg.status === 0) {
      (lg.stdout || '').split(/\r?\n/).filter((l) => /PUBLISH-LEDGER|任务事件|WROTE/.test(l)).forEach((l) => log('  ' + l));
    } else {
      log('发布账本写入失败（退码 ' + (lg.status == null ? -1 : lg.status) + '）：' + String((lg.error && lg.error.message) || lg.stderr || '').slice(0, 400));
    }
  } catch (e) {
    log('发布账本写入异常（不阻断看板）：' + (e && e.message ? e.message : e));
  }

  if (opts.onlyMessage) {
    log('步骤 2-4：--only-message 跳过对账/部署，仅重发早报');
    const text = buildMorningMessageFor(model);
    const r = deliver(text, opts);
    return r.ok ? 0 : 4;
  }

  // ② 对账
  log('步骤 2/4：三方对账（--verify）');
  const verify = runNodeDash(['--date', date, '--verify']);
  log('对账退码 ' + verify.code + (verify.code === 0 ? '（PASS）' : '（FAIL）'));
  if (verify.stdout) verify.stdout.split(/\r?\n/).filter(Boolean).forEach((l) => log('  ' + l));

  if (verify.code !== 0) {
    log('步骤 3/4：对账未通过 → 只发告警，不部署');
    const alert = buildAlertMessage(date, verify, model);
    const r = deliver(alert, opts);
    log('==== 结束（对账失败）====');
    return r.ok ? 1 : 4;
  }

  // ③ 生成 HTML
  log('步骤 3/4：生成看板 HTML');
  const html = runNodeDash(['--date', date]);
  if (html.code !== 0) {
    log('看板 HTML 生成失败：退码 ' + html.code);
    if (html.stderr) log(html.stderr.slice(0, 800));
  } else {
    log(html.stdout.trim());
  }
  const htmlFile = path.join(ROOT, '产物库', '文档', '_运营', '看板', `每日看板-${ymd(date)}.html`);

  // ④ 部署 + 推送
  log('步骤 4/4：部署看板（仅对账通过时）');
  const dep = deployDashboard(date, htmlFile, opts);
  log('部署结果：' + (dep.ok ? '成功' : '失败/跳过'));

  const text = buildMorningMessageFor(model) + (dep.ok ? '' : '\n看板：部署失败，见日志 ' + path.basename(LOG_FILE));
  const warn = (() => { const mm = /远端口径差 (\d+) 项/.exec(verify.stdout || ''); return mm ? Number(mm[1]) : 0; })();
  if (warn) log(`远端口径差 ${warn} 项（详见 out\\reconcile-${ymd(date)}.txt）`);
  const r = deliver(text + (warn ? `\n口径提示：远端快照与本地台账有 ${warn} 处差异，见 reconcile-${ymd(date)}.txt` : ''), opts);
  log('==== 结束（对账通过，推送' + (r.ok ? '成功' : '失败') + '）====');
  return r.ok ? 0 : 4;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main, buildMorningMessage, buildRestDayMessage, buildMorningMessageFor, buildAlertMessage, deployDashboard };
