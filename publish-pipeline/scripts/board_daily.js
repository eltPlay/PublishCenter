'use strict';
/**
 * board_daily.js —— 每日发布看板最小闭环（本机 + 示例企业D机 + 示例企业A机），1211 立。
 *
 * 一条命令做完四步，可由外部定时会话或 Windows 计划任务调用（1211 起公司机用
 * `PublishCenter-BoardPull` 每日 08:30 拉取；本脚本本身不注册计划任务）：
 *   ① 取数：用现成 `fetch_remote_files.js`（8443 ＋ InboxPoll）从 example_d / example_a 拉
 *      `publish-pipeline/progress.json`、`publish-pipeline/daily-run-log.json`、
 *      `publish-pipeline/cron/<企业>-shunqi-daily-target.json`，并顺手拉当日链接汇总表 md。
 *      落点＝`临时文件/board-fetch/<YYYYMMDD>/fetch/<机器>/`，**绝不写本仓同路径**——
 *      `remote-fetch.js` 的默认行为是「写工作空间同路径」，不加 `--workspace` 直接把客户机
 *      progress.json 盖到本机，等于毁掉本机发布断点（这是本脚本存在的头号理由）。
 *      取不到就回落 `D:/path/to/ops-share\view\<机器>` 只读镜像，并在产物里标 `verified:false` ＋「未核实」。
 *   ② 生成 `publish-pipeline/out/remote-status-<YYYYMMDD>-<machine>.json`，字段兼容 12-10
 *      那份 TRAE 手工件（machine/date/generatedAt/source/clients/totals/notes），
 *      新增 producer/collectedVia/verified/dataAsOf 与 per-client planned/pending/links/aiDeclaration。
 *   ③ `day_dashboard.js --date <d> --verify` 三方对账：**FAIL 只出告警、不出图**。
 *   ④ PASS → 单文件 HTML 落 `产物库/文档/_运营/看板/<YYYY-MM>/每日看板-<date>.html` ＋ 5 行摘要。
 *
 * 不做：TRAE 站点部署、企业微信推送、任何计划任务注册、任何发布链路改动。
 *
 * 口径（写死在这里，别在文档里再抄一份）：
 *   - 完成 done＝当日窗口内 status=done 的记录（含只进草稿箱的，draft 单列）；
 *   - 未成 failed＝status ∈ retry/failed/blocked/needs-login（沿用 lib/delivery-ledger.js 的 FAIL_STATUS）；
 *   - 待补 pending＝planned − done − failed（未开工/未跑），floor 0；
 *   - 缺链 missingLinks＝done 但没有单篇对外链接（公众号草稿编辑页、快手后台页算无对外链）；
 *   - AI 声明分母＝**已发（done）**记录；顺企网按 rules/platform-rules.json 豁免。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\board_daily.js
 *   ... --date 2026-12-11        # 补跑指定日期（默认今天）
 *   ... --no-fetch               # 不碰 8443，只读 view 镜像（离线/排障）
 *   ... --fetch-timeout 180      # 每台机取回超时（秒，默认 180）
 *   ... --machines example_d      # 只跑其中一台（逗号分隔）
 *   ... --skip-verify            # 跳过对账（只要数/图）
 *   ... --force-html             # 对账 FAIL 也出图（带告警，仅排障）
 *   ... --json                   # 末尾再打一段机器可读 JSON
 *   ... --out <路径.html>         # 覆盖 HTML 落点
 *
 * 退码：0 已出图（或对账通过）；1 对账未过（只出告警）；2 参数错；3 看板取数失败。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const NODE = process.execPath;
const DASH = path.join(ROOT, 'publish-pipeline', 'scripts', 'day_dashboard.js');
const FETCH = path.join(ROOT, 'publish-pipeline', 'scripts', 'fetch_remote_files.js');
const OUT_DIR = path.join(ROOT, 'publish-pipeline', 'out');
const SCRATCH_ROOT = path.join(ROOT, '临时文件', 'board-fetch');
const VIEW_ROOT = process.env.WB_VIEW_ROOT || 'D:\\path\\to\\ops-share\\view';
const RETURN_ROOT = process.env.WB_RETURN_ROOT || 'D:\\path\\to\\ops-share\\wbops\\return';

// 与 lib/delivery-ledger.js 同口径，别在这儿漂：那两个集合就是本机底账用的。
const FAIL_STATUS = new Set(['retry', 'failed', 'blocked', 'needs-login']);
const DONE_STATUS = new Set(['done']);
const NO_PUBLIC_URL = new Set(['kuaishou']);
const DRAFT_LINK_RE = /mp\.weixin\.qq\.com\/cgi-bin|appmsg_edit|appmsgid/i;

const MACHINES = [
  {
    key: 'longding', label: '示例企业D机', machineId: 'WORKSTATION-A',
    files: [
      'publish-pipeline/progress.json',
      'publish-pipeline/daily-run-log.json',
      'publish-pipeline/cron/example_d-shunqi-daily-target.json',
    ],
    // 链接汇总表是「顺手取」：路径按日期拼，客户机没有就整批失败，所以单独一趟、失败不致命。
    tables: (c) => [
      `产物库/文档/示例企业D-顺企网链接汇总表-${c}.md`,
      `产物库/文档/示例企业D-社交链接汇总表-${c}.md`,
    ],
    targetFile: 'publish-pipeline/cron/example_d-shunqi-daily-target.json',
    targetPlatform: 'shunqi',
  },
  {
    key: 'yunyi', label: '示例企业A机', machineId: 'WORKSTATION-A',
    files: [
      'publish-pipeline/progress.json',
      'publish-pipeline/daily-run-log.json',
      'publish-pipeline/cron/example_a-shunqi-daily-target.json',
    ],
    tables: (c) => [`产物库/文档/示例企业A顺企网-链接汇总-${c}.md`],
    targetFile: 'publish-pipeline/cron/example_a-shunqi-daily-target.json',
    targetPlatform: 'shunqi',
  },
];

function pad(n) { return String(n).padStart(2, '0'); }
function ymd(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function compact(s) { return String(s).replace(/-/g, ''); }

function dayWindow(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const start = new Date(y, m - 1, d).getTime();
  return { start, end: start + 86400000 };
}

function fmtClock(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function readJsonSafe(file) {
  if (!file || !fs.existsSync(file)) return { ok: false, error: '文件不存在' };
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), mtime: fs.statSync(file).mtimeMs };
  } catch (e) { return { ok: false, error: `解析失败：${e.message.slice(0, 120)}`, mtime: fs.statSync(file).mtimeMs }; }
}

function parseArgs(argv) {
  const o = { fetch: true, verify: true, machines: MACHINES.map((m) => m.key) };
  const take = (i, n) => { if (i + 1 >= argv.length) throw new Error(`${n} 缺少值`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--date') { o.date = take(i, a); i++; }
    else if (a === '--no-fetch') o.fetch = false;
    else if (a === '--fetch-timeout') { o.fetchTimeout = Number(take(i, a)); i++; }
    else if (a === '--machines') { o.machines = take(i, a).split(',').map((s) => s.trim()).filter(Boolean); i++; }
    else if (a === '--skip-verify') o.verify = false;
    else if (a === '--force-html') o.forceHtml = true;
    else if (a === '--json') o.json = true;
    else if (a === '--out') { o.out = take(i, a); i++; }
    else throw new Error(`未知参数：${a}`);
  }
  return o;
}

// ── ① 取数 ──────────────────────────────────────────────
/**
 * 跑一次 fetch_remote_files.js。
 * 退码 0＝取回＋校验＋门禁都过；退码 5＝**文件已落盘但门禁在临时根不适用**——
 * 本脚本刻意把 `--workspace` 指到 `临时文件/`，门禁（check_doc_refs 等）找的是本仓脚本，
 * 在临时根必然找不到，所以 5 在这里是预期结果，判成功的依据是「文件真在且能解析」。
 */
function fetchOnce(machine, files, scratchWs, opts) {
  if (!files.length) return { ok: false, skipped: true, error: '无文件可取' };
  if (!fs.existsSync(FETCH)) return { ok: false, error: `fetch_remote_files.js 不存在：${FETCH}` };
  // fetch_remote_files 的 queueAndWait 用 `spawnSync(..., {cwd: wsRoot})`；临时根没建就
  // spawn 会报 `spawnSync powershell.exe ENOENT`——**看着像 PowerShell 不在 PATH，其实是 cwd 不存在**。
  fs.mkdirSync(scratchWs, { recursive: true });
  const t = Number.isInteger(opts.fetchTimeout) && opts.fetchTimeout > 0 ? opts.fetchTimeout : 180;
  const wait = Math.min(1800, t + 60);
  const args = [
    FETCH, '--machine', machine, '--files', files.join(','),
    '--workspace', scratchWs, '--timeout', String(t), '--wait', String(wait),
  ];
  const res = spawnSync(NODE, args, {
    cwd: ROOT, encoding: 'utf8', timeout: (wait + 180) * 1000,
    maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  if (res.error) return { ok: false, error: `fetch 启动失败：${res.error.message}`, out };
  const code = res.status;
  const lastLine = out.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
  return { ok: code === 0 || code === 5, code, summary: lastLine, out };
}

/** 同一份文件，8443 落点与 view 镜像谁的时点更新用谁的（客户机当天可能只推了一次）。 */
function pickFresher(machine, rel, scratchWs) {
  const fetched = readJsonSafe(path.join(scratchWs, rel));
  const mirrored = readJsonSafe(path.join(VIEW_ROOT, machine, rel));
  const cand = [['fetch', fetched], ['mirror', mirrored]].filter(([, c]) => c.ok);
  if (!cand.length) {
    const err = [fetched, mirrored].map((c) => c.error).filter(Boolean)[0] || '两处都读不到';
    return { ok: false, error: err };
  }
  cand.sort((a, b) => (b[1].mtime || 0) - (a[1].mtime || 0));
  return { ok: true, data: cand[0][1].data, mtime: cand[0][1].mtime, via: cand[0][0] };
}

function readTables(machine, rels, scratchWs) {
  const got = [];
  for (const rel of rels) {
    for (const base of [scratchWs, path.join(VIEW_ROOT, machine)]) {
      const f = path.join(base, rel);
      if (fs.existsSync(f)) { got.push({ rel, file: f, mtime: fs.statSync(f).mtimeMs }); break; }
    }
  }
  return got;
}

// ── 计划口径 ────────────────────────────────────────────
/** 客户机任务书第 9 步回传的告警拷件里有批次账：`COMPLETE batch=ld-1211-sq ent=示例企业D done=30/30`。 */
function plannedFromAlerts(machineKey, dateStr) {
  const file = path.join(RETURN_ROOT, machineKey, 'opencode_channel_alerts.log');
  const res = { byEnt: {}, lines: [], raw: [], file, exists: fs.existsSync(file) };
  if (!res.exists) return res;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch (_) { return res; }
  // 同一批次会先来 PARTIAL 5/8、后来 COMPLETE 8/8；按批次取最大 done/total，别把两行相加。
  // 1211 实测：旧写法把 30 + 8 + 8 加成 planned 46，示例企业D远程卡片于是显示 38/46、待补 7。
  const byBatch = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith(dateStr)) continue;
    res.raw.push(line.trim());
    const m = /batch=(\S+)(?:\s+ent=(\S+))?.*?done=(\d+)\/(\d+)/.exec(line);
    if (!m) continue;
    const state = (/\b(COMPLETE-EXTRA|COMPLETE|PARTIAL|FAILED|SKIP)\b/.exec(line) || [, ''])[1];
    const ent = m[2] || '未署名';
    const cur = byBatch.get(m[1]) || { batch: m[1], ent, done: 0, total: 0, state: '', line: line.trim() };
    cur.ent = ent;
    cur.done = Math.max(cur.done, Number(m[3]));
    cur.total = Math.max(cur.total, Number(m[4]));
    if (state) cur.state = state;
    cur.line = line.trim();
    byBatch.set(m[1], cur);
    if (!/^\s*$/.test(state)) res.lines.push(line.trim());
  }
  for (const b of byBatch.values()) {
    const e = res.byEnt[b.ent] || (res.byEnt[b.ent] = { planned: 0, done: 0, batches: [] });
    e.planned += b.total;
    e.done += b.done;
    e.batches.push({ batch: b.batch, done: b.done, total: b.total, state: b.state, line: b.line });
  }
  return res;
}

/** 无批次账时回落每日目标表（示例企业A机就是这条：accounts 里 paused 的号不进计划）。 */
function plannedFromTarget(target, platform) {
  const out = { byName: {}, paused: [], source: 'target-json' };
  const acc = target && target.accounts;
  if (!acc || typeof acc !== 'object') return out;
  for (const [name, a] of Object.entries(acc)) {
    const product = Number(a && a.product) || 0;
    const news = Number(a && a.news) || 0;
    if (a && a.paused === true) { out.paused.push({ name, planned: product + news, reason: String(a.pausedReason || '').slice(0, 120) }); continue; }
    if (product + news <= 0) continue;
    out.byName[name] = { planned: product + news, platforms: { [platform]: product + news }, product, news };
  }
  return out;
}

// ── ② 单机 remote-status ─────────────────────────────────
function aiRequiredMap() {
  const rules = readJsonSafe(path.join(ROOT, 'publish-pipeline', 'rules', 'platform-rules.json'));
  const map = {};
  const ps = (rules.data && rules.data.platforms) || {};
  for (const [p, v] of Object.entries(ps)) map[p] = v && v.aiDeclarationRequired !== false;
  return { map, fallback: true };
}

function buildMachineStatus(cfg, dateStr, scratchWs, aiReq, gaps) {
  const c = compact(dateStr);
  const progFileRel = 'publish-pipeline/progress.json';
  const prog = pickFresher(cfg.key, progFileRel, scratchWs);
  const runLog = pickFresher(cfg.key, 'publish-pipeline/daily-run-log.json', scratchWs);
  const target = pickFresher(cfg.key, cfg.targetFile, scratchWs);
  const tables = readTables(cfg.key, cfg.tables(c), scratchWs);
  const alerts = plannedFromAlerts(cfg.key, dateStr);

  if (!prog.ok) {
    gaps.push(`${cfg.label}：progress.json 8443 与 view 镜像都读不到（${prog.error}）——该机本日出图缺席`);
    return null;
  }
  const verified = prog.via === 'fetch';
  if (!verified) gaps.push(`${cfg.label}：未走 8443 现取，数据来自 view 只读镜像＝**未核实**（镜像时点 ${fmtClock(prog.mtime)}）`);

  const win = dayWindow(dateStr);
  const recs = [];
  for (const [k, v] of Object.entries(prog.data || {})) {
    if (!v || typeof v !== 'object') continue;
    const ts = Number(v.ts || 0);
    if (!(win.start <= ts && ts < win.end)) continue;
    const parts = String(k).split(':');
    recs.push({
      key: k, platform: parts[parts.length - 1],
      ent: v.enterprise || parts[0] || '未署名',
      status: v.status || '', mode: v.mode || '', url: v.url || '',
      aiDeclaration: v.aiDeclaration || null, ts,
    });
  }
  const maxTs = recs.reduce((a, r) => Math.max(a, r.ts || 0), 0);

  const byEnt = new Map();
  for (const r of recs) {
    if (!byEnt.has(r.ent)) byEnt.set(r.ent, []);
    byEnt.get(r.ent).push(r);
  }

  const alertPlan = alerts.byEnt;
  const targetPlan = plannedFromTarget(target.ok ? target.data : null, cfg.targetPlatform);
  const names = new Set([...byEnt.keys(), ...Object.keys(alertPlan), ...Object.keys(targetPlan.byName)]);

  const clients = [];
  const blockers = [];
  for (const name of [...names].sort()) {
    const rs = byEnt.get(name) || [];
    const done = rs.filter((r) => DONE_STATUS.has(r.status));
    const failed = rs.filter((r) => FAIL_STATUS.has(r.status));
    const draft = done.filter((r) => r.mode === 'draft');
    const noLink = done.filter((r) => !publicLink(r));
    const platforms = {};
    for (const r of done) platforms[r.platform] = (platforms[r.platform] || 0) + 1;

    const fromAlert = alertPlan[name];
    const fromTarget = targetPlan.byName[name];
    const planned = fromAlert ? fromAlert.planned : (fromTarget ? fromTarget.planned : null);
    const plannedSource = fromAlert ? '客户机批次回执（alerts done=x/y）'
      : (fromTarget ? '每日目标表 accounts（paused 号除外）' : '无计划口径');

    const declared = {};
    const missingBy = {};
    let declaredTotal = 0; let aiMissing = 0;
    for (const r of done) {
      const need = aiReq.map[r.platform] === undefined ? aiReq.fallback : aiReq.map[r.platform];
      if (!need) continue;
      if (r.aiDeclaration === 'ai_creation' || r.aiDeclaration === 'AI_CREATION') declared[r.platform] = (declared[r.platform] || 0) + 1;
    }
    for (const [p, n] of Object.entries(platforms)) {
      const need = aiReq.map[p] === undefined ? aiReq.fallback : aiReq.map[p];
      if (!need) continue;
      const miss = Math.max(0, n - (declared[p] || 0));
      if (miss) { missingBy[p] = miss; aiMissing += miss; }
      declaredTotal += declared[p] || 0;
    }

    const pending = planned == null ? null : Math.max(0, planned - done.length - failed.length);
    const planFailed = planned == null ? 0 : Math.min(failed.length, Math.max(0, planned - done.length));
    const extraFailed = failed.length - planFailed;
    clients.push({
      name,
      done: done.length, failed: failed.length, planFailed, extraFailed, draft: draft.length, missingLinks: noLink.length,
      pending, links: done.length - noLink.length, planned, plannedSource,
      platforms,
      unrecorded: rs.filter((r) => !DONE_STATUS.has(r.status) && !FAIL_STATUS.has(r.status)).length,
      unresolvedByStatus: rs.filter((r) => FAIL_STATUS.has(r.status)).reduce((a, r) => { a[r.status] = (a[r.status] || 0) + 1; return a; }, {}),
      aiDeclaration: { requiredPlatforms: Object.keys(missingBy), declared: declaredTotal, missing: aiMissing, byPlatform: missingBy },
      blockers: [],
    });

    // 未成明细直接进该机卡点（这是「需人工」的来源，不靠模型回忆）。
    for (const [st, n] of Object.entries(clients[clients.length - 1].unresolvedByStatus)) {
      const plats = [...new Set(rs.filter((r) => r.status === st).map((r) => r.platform))].join('/');
      clients[clients.length - 1].blockers.push(`${name} ${n} 条 ${st}（平台：${plats}）`);
    }
    if (pending != null && pending > 0) clients[clients.length - 1].blockers.push(`${name} 计划 ${planned}，已发 ${done.length}、未成 ${failed.length}，待补 ${pending}`);
    if (noLink.length) clients[clients.length - 1].blockers.push(`${name} ${noLink.length} 条已发但无单篇对外链接（公众号草稿，按完成计；群发后补公开链接）`);
    if (aiMissing > 0) clients[clients.length - 1].blockers.push(`${name} 已发 ${done.length} 条中 ${aiMissing} 条未回报 AI 创作声明（${Object.keys(missingBy).join('/')}；顺企网按规则豁免）`);
    blockers.push(...clients[clients.length - 1].blockers);
  }

  const sum = (k) => clients.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  const plannedTotal = clients.every((x) => x.planned == null) ? null : sum('planned');
  const pendingTotal = plannedTotal == null ? null : sum('pending');

  const notes = [];
  notes.push(`统计口径：progress.json 按 ts 落 ${dateStr} 当日窗口（本地日界 Asia/Shanghai）；done＝已发（含只进草稿箱的，draft 单列），failed＝status ∈ retry/failed/blocked/needs-login，待补＝planned−done−failed。`);
  notes.push(`数据来源＝${verified ? '8443 fetch_remote_files 现取（已核实）' : 'D:\\path\\to\\ops-share\\view 只读镜像（未核实，未走客户机现取）'}；文件时点 ${fmtClock(prog.mtime)}；该机当日最后一条记录 ${fmtClock(maxTs)}；本文件生成 ${new Date().toISOString()}。`);
  notes.push(`计划口径：${clients.map((x) => `${x.name} ${x.planned == null ? '无' : x.planned}（${x.plannedSource}）`).join('；') || '无'}`);
  if (targetPlan.paused.length) notes.push(`暂停号不进计划分母：${targetPlan.paused.map((p) => `${p.name}（原配额 ${p.planned}）`).join('、')}`);
  if (!target.ok) notes.push(`每日目标表读不到（${target.error}），暂停号判定不可用。`);
  notes.push('顺企网(shunqi) 按 publish-pipeline/rules/platform-rules.json 豁免 AI 创作声明，不计入缺失。');
  for (const cl of clients) {
    for (const [p, miss] of Object.entries(cl.aiDeclaration.byPlatform)) {
      const tot = cl.platforms[p] || 0;
      const dec = Math.max(0, tot - miss);
      if (dec > 0) notes.push(`${cl.name} ${p} 共 ${tot} 条，仅 ${dec} 条 ${p} 为 ai_creation，缺 ${miss} 条。`);
      else notes.push(`${cl.name} ${p} 共 ${tot} 条中 ${tot} 条 aiDeclaration=MISSING。`);
    }
  }
  notes.push(`待补（pending）＝planned−done−failed，代表未开工；已发但只进草稿箱的条目仍计 done，群发属人工动作、由「缺公开链接」列单列提醒。`);
  notes.push(`链接汇总表：${tables.length ? tables.map((t) => `${t.rel}（${fmtClock(t.mtime)}）`).join('；') : '本机未取到当日链接汇总表'}`);
  if (runLog.ok) {
    const row = ((runLog.data && runLog.data.runs) || []).filter((r) => String(r.date) === dateStr);
    notes.push(`该机 daily-run-log ${dateStr} 行：${row.length ? row.map((r) => `${r.customer || '?'}=${r.status || '?'}`).join('，') + `（末次 ${row[row.length - 1].at || '—'}）` : '无当日记录（客户机台账未 mark，完成态只认 progress）'}`);
  } else {
    notes.push(`该机 daily-run-log 读不到（${runLog.error}）。`);
  }
  const dated = alerts.raw.filter((l) => /NEEDS-AUTH|PARTIAL|FAILED|AUTH-EXPIRING|SKIP/.test(l));
  if (dated.length) notes.push(`客户机告警当日行（末 6 条）：${dated.slice(-6).map((l) => l.slice(0, 160)).join(' ⏎ ')}`);

  for (const l of dated) {
    if (!/NEEDS-AUTH|PARTIAL|FAILED/.test(l)) continue;
    const brief = l.replace(/^\S+\s\S+\s/, '').slice(0, 180);
    if (!blockers.some((b) => b.includes(brief.slice(0, 40)))) blockers.push(brief);
  }

  return {
    machine: cfg.machineId, machineKey: cfg.key, label: cfg.label,
    date: dateStr,
    generatedAt: isoLocal(),
    producer: 'board_daily.js',
    collectedVia: verified ? 'http-8443' : 'view-mirror',
    verified,
    dataAsOf: maxTs ? new Date(maxTs).toISOString() : null,
    fileMtime: prog.mtime ? new Date(prog.mtime).toISOString() : null,
    source: [
      `publish-pipeline/progress.json (${verified ? '8443 现取' : 'view 镜像'})`,
      runLog.ok ? `publish-pipeline/daily-run-log.json (${runLog.via})` : 'publish-pipeline/daily-run-log.json (读不到)',
      target.ok ? cfg.targetFile : `${cfg.targetFile} (读不到)`,
      alerts.exists && alerts.raw.length ? 'wbops/return/<machine>/opencode_channel_alerts.log' : 'alerts (当日无行)',
      ...tables.map((t) => t.rel),
    ],
    clients,
    totals: {
      done: sum('done'), failed: sum('failed'), planFailed: sum('planFailed'), extraFailed: sum('extraFailed'), draft: sum('draft'), missingLinks: sum('missingLinks'),
      planned: plannedTotal, pending: pendingTotal, links: sum('links'),
      aiMissing: clients.reduce((a, x) => a + x.aiDeclaration.missing, 0),
    },
    blockers: blockers.slice(0, 12),
    notes,
  };
}

function publicLink(r) {
  if (NO_PUBLIC_URL.has(r.platform)) return false;
  if (!r.url) return false;
  return !DRAFT_LINK_RE.test(r.url);
}

function tzOffset() {
  const off = -new Date().getTimezoneOffset();
  const s = off >= 0 ? '+' : '-';
  const h = pad(Math.floor(Math.abs(off) / 60)); const m = pad(Math.abs(off) % 60);
  return `${s}${h}:${m}`;
}

/** 出 `2026-12-10T16:52:42+08:00` 这种带本地时区的串——12-10 手工件就是这个形状。 */
function isoLocal(d) {
  const x = d || new Date();
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}T${pad(x.getHours())}:${pad(x.getMinutes())}:${pad(x.getSeconds())}${tzOffset()}`;
}

/** 旧文件留底再覆盖：12-10 那两份是 TRAE 手工采的、唯一的格式参照件，不能一句话没了。 */
function preservePrev(dest, c) {
  if (!fs.existsSync(dest)) return null;
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(dest, 'utf8')); } catch (_) { /* 读不动也照样留底 */ }
  if (prev && prev.producer === 'board_daily.js') return null;
  const dir = path.join(SCRATCH_ROOT, c, 'prev');
  fs.mkdirSync(dir, { recursive: true });
  const keep = path.join(dir, path.basename(dest).replace(/\.json$/, '.prev.json'));
  fs.copyFileSync(dest, keep);
  return keep;
}

// ── ③④ 看板 ─────────────────────────────────────────────
function runDash(args, timeoutMs) {
  const res = spawnSync(NODE, [DASH].concat(args), {
    cwd: ROOT, encoding: 'utf8', timeout: timeoutMs || 240000,
    maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '', spawnError: res.error };
}

function alertLinesFromVerify(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const s = raw.trim();
    if (!s) continue;
    if (s.includes('不一致') || s.startsWith('- ') || s.startsWith('缺数项') || s.startsWith('数据完整性检查')) out.push(s);
  }
  return out;
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error('参数错：' + e.message); return 2; }
  if (opts.help) { console.log('用法：node board_daily.js [--date YYYY-MM-DD] [--no-fetch] [--fetch-timeout N] [--machines a,b] [--skip-verify] [--force-html] [--json] [--out x.html]'); return 0; }
  const date = opts.date || ymd(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { console.error('日期格式应为 YYYY-MM-DD'); return 2; }
  const c = compact(date);
  const picked = MACHINES.filter((m) => opts.machines.includes(m.key));
  if (!picked.length) { console.error(`--machines 里没有已知机器（可用：${MACHINES.map((m) => m.key).join(', ')}）`); return 2; }

  const scratch = path.join(SCRATCH_ROOT, c);
  fs.mkdirSync(scratch, { recursive: true });
  const gaps = [];
  const fetchLog = [];

  // ① 取数（8443，best-effort）
  for (const cfg of picked) {
    const ws = path.join(scratch, 'fetch', cfg.key);
    if (!opts.fetch) { gaps.push(`${cfg.label}：--no-fetch，直接用 view 镜像＝未核实`); continue; }
    const r1 = fetchOnce(cfg.key, cfg.files, ws, opts);
    fetchLog.push(`${cfg.key}:主件 ${r1.ok ? 'OK' : 'FAIL'}${r1.code != null ? '(退码 ' + r1.code + ')' : ''} ${r1.summary || r1.error || ''}`);
    if (!r1.ok) gaps.push(`${cfg.label}：8443 取回失败（${(r1.error || r1.summary || '未知').slice(0, 160)}）→ 回落 view 镜像＝未核实`);
    const r2 = fetchOnce(cfg.key, cfg.tables(c), ws, opts);
    fetchLog.push(`${cfg.key}:链接表 ${r2.ok ? 'OK' : 'FAIL'}`);
    if (!r2.ok) gaps.push(`${cfg.label}：当日链接汇总表未取到（${(r2.error || r2.summary || '客户机无该路径').toString().slice(0, 100)}）——链接列改由 progress.json 的 url 判`);
  }

  // ② remote-status
  const aiReq = aiRequiredMap();
  const written = [];
  const machines = [];
  for (const cfg of picked) {
    const st = buildMachineStatus(cfg, date, path.join(scratch, 'fetch', cfg.key), aiReq, gaps);
    if (!st) continue;
    const dest = path.join(OUT_DIR, `remote-status-${c}-${cfg.key}.json`);
    const prev = preservePrev(dest, c);
    if (prev) gaps.push(`${cfg.label}：已把原有 ${path.basename(dest)} 留底到 ${path.relative(ROOT, prev)}（非本脚本产出的旧件不覆盖）`);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2), 'utf8');
    fs.renameSync(tmp, dest);
    written.push(dest);
    machines.push(st);
  }

  // ③ 取数 + 对账
  const jsonRun = runDash(['--date', date, '--json']);
  let model = null;
  try { model = JSON.parse(jsonRun.stdout); } catch (e) {
    console.log(`# ⚠ 看板取数失败 · ${date}`);
    console.log(`day_dashboard.js --json 输出不可解析（退码 ${jsonRun.code}）`);
    if (jsonRun.stderr) console.log(jsonRun.stderr.trim().split(/\r?\n/).slice(-4).join('\n'));
    return 3;
  }

  let verify = { code: 0, stdout: '', skipped: true };
  if (opts.verify) {
    verify = runDash(['--date', date, '--verify']);
    if (verify.spawnError) { verify = { code: 9, stdout: '', stderr: String(verify.spawnError.message), skipped: false }; }
  }
  const pass = opts.verify ? verify.code === 0 : true;

  // ④ 出图
  let htmlFile = null;
  if (pass || opts.forceHtml) {
    const out = opts.out || path.join(ROOT, '产物库', '文档', '_运营', '看板', date.slice(0, 7), `每日看板-${c}.html`);
    const htmlRun = runDash(['--date', date, '--out', out]);
    if (htmlRun.code === 0) htmlFile = out;
    else gaps.push(`看板 HTML 生成失败（退码 ${htmlRun.code}）：${(htmlRun.stderr || '').trim().split(/\r?\n/).slice(-2).join(' ')}`);
  }

  // 摘要（5 行上下，给人看的）
  const k = model.kpi || {}; const core = model.core || {};
  console.log(`BOARD ${date} | 总体 ${model.overall ? model.overall.label : '缺数'} | 对账 ${opts.verify ? (pass ? 'PASS' : 'FAIL(退码 ' + verify.code + ')') : '跳过'} | 出图 ${htmlFile ? '已生成' : '未生成'}`);
  console.log(`  本机 计划 ${core.planned} · 计划内 ${core.inPlan} · 补发 ${core.extra} · 完成 ${core.done} · 未成 ${core.failed} · 待补 ${core.missing} · 草稿 ${core.draft} · 缺链 ${core.noLink} · 缺AI声明 ${k.aiMissingLocal}`);
  for (const m of machines) {
    const t = m.totals;
    const unres = Object.entries(m.clients.reduce((a, x) => { for (const [s, n] of Object.entries(x.unresolvedByStatus)) a[s] = (a[s] || 0) + n; return a; }, {})).map(([s, n]) => `${s} ${n}`).join('/') || '无';
    console.log(`  ${m.label} 计划 ${t.planned == null ? '—' : t.planned} · 完成 ${t.done} · 未成 ${t.failed}（${unres}）· 待补 ${t.pending == null ? '—' : t.pending} · 草稿 ${t.draft} · 缺链 ${t.missingLinks} · 缺AI声明 ${t.aiMissing} [${m.verified ? '8443 已核实' : '未核实·镜像'} @ ${fmtClock(m.fileMtime)}]`);
  }
  const needHuman = [];
  for (const m of machines) for (const b of (m.blockers || []).slice(0, 3)) needHuman.push(`${m.label}：${b}`);
  const bl = (model.blockers || []).slice(0, 2).map((b) => b.title || b.client || String(b));
  if (bl.length) needHuman.push(`本机：${bl.join('；')}`);
  console.log(`  需人工：${needHuman.length ? needHuman.join(' ｜ ') : '无'}`);
  console.log(`  输出：${htmlFile ? path.relative(ROOT, htmlFile) : '—'} ｜ ${written.map((w) => path.relative(ROOT, w)).join(' ｜ ') || '（本机侧无 remote-status 产出）'}`);
  console.log(`  取数缺口：${gaps.length ? gaps.length + ' 项' : '无'}`);
  for (const g of gaps) console.log(`    - ${g}`);
  if (!pass) {
    console.log(`  对账未过明细：`);
    for (const l of alertLinesFromVerify(verify.stdout).slice(0, 12)) console.log(`    ${l}`);
    console.log(`  对账报告：publish-pipeline/out/reconcile-${c}.txt`);
  }
  if (opts.json) {
    console.log(JSON.stringify({
      date, verifiedAt: new Date().toISOString(), pass, htmlFile,
      verifyCode: verify.code, verifySkipped: !!verify.skipped,
      remoteStatusFiles: written,
      machines: machines.map((m) => ({ key: m.machineKey, label: m.label, verified: m.verified, via: m.collectedVia, dataAsOf: m.dataAsOf, totals: m.totals, clients: m.clients.map((x) => ({ name: x.name, planned: x.planned, done: x.done, failed: x.failed, pending: x.pending, draft: x.draft, missingLinks: x.missingLinks, links: x.links, platforms: x.platforms, aiMissing: x.aiDeclaration.missing })) })),
      core, kpi: { published: k.published, companyPublished: k.companyPublished }, gaps, fetchLog,
    }, null, 2));
  }
  if (!pass) return 1;
  return htmlFile ? 0 : 3;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main, buildMachineStatus, plannedFromAlerts, plannedFromTarget, publicLink };
