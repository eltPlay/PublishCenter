#!/usr/bin/env node
'use strict';
/*
 * pc-maintenance.js —— 工作空间「扫描 → 计划 → 受控搬除 → 门禁复验」的可复用维护工具（1210 立）。
 *
 * 为什么要有：1210 那轮体检＋清理全程是手工的（find 数空目录、md5 比 onnx、grep 找引用、
 *   schtasks 查计划任务、删完再跑三支门）。这种活每几个月就来一次，靠人记着做＝必然漂：
 *   报告自己就把 `__pycache__` 数成 12（实测 13）、`_state_test_*` 数成 19（实测 17）。
 *   本工具把那套判据固化：**默认不删**，safe/review/keep 三档带证据落盘，删的动作只在
 *   `apply --apply --plan` 这一步发生，且默认是搬进 `_trash/` 而不是真删。
 *
 * 四条硬线（改代码前先读）：
 *   1) **判定顺序＝硬保命 > keep > review > delete**。只有命中 delete 规则**且证据闸全过**才进 safe；
 *      空目录、重复件、junction 一律 review；keep 在任何 scope 下都不会被删（--include 也不行）。
 *   2) **不跟随 junction/symlink**：lstat 见链接就记录、不下钻（1210 实测 Node 的 lstat/readlink
 *      对 junction 与 symlink 都可见；公司机根目录 .agents/.workbuddy/.trae 等实测 attrs=Directory 不是链接）。
 *      否则一次下钻能把整个盘外目录吸进扫描面，甚至把 `_trash` 套娃搬进自己。
 *   3) **只动 root 内的路径**：resolve 后必须以 root + 分隔符开头，且 root 必须有 `publish-pipeline/` 标记，
 *      防「拿错目录就清空盘」。
 *   4) **逐项复验 + JSONL 日志**：搬前记 files/bytes/mtime，搬后回读断言「源没了、目标在、件数对得上」，
 *      对不上就在日志里写 fail 并让退出码判 1，绝不"看起来成功了事"。
 *
 * 用法：
 *   runtime\node\node.exe publish-pipeline\scripts\pc-maintenance.js scan
 *   runtime\node\node.exe publish-pipeline\scripts\pc-maintenance.js plan --scope safe [--include a,b] [--exclude c]
 *   runtime\node\node.exe publish-pipeline\scripts\pc-maintenance.js apply --apply --plan <plan.json> [--purge] [--force] [--allow-tracked]
 *   runtime\node\node.exe publish-pipeline\scripts\pc-maintenance.js restore --log <apply.jsonl> [--apply]
 *   runtime\node\node.exe publish-pipeline\scripts\pc-maintenance.js verify [--with-ledger]
 *   通用：--root <dir>  --policy <file>  --out <dir>  --max-depth N  --no-refs  --no-tasks  --quiet  --json
 * 策略：publish-pipeline/config/maintenance-policy.json（keep/review/delete/重复件/引用面都在这里，别往代码里抄规则）
 * 退出码：0=通过 / 1=执行有失败项 / 2=用法或前置校验拒绝（没跑成）/ 3=verify 有红
 * 说明文档：规范/维护工具-pc-maintenance.md
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const WS_DEFAULT = path.resolve(__dirname, '..', '..');
const POLICY_DEFAULT = path.join(WS_DEFAULT, 'publish-pipeline', 'config', 'maintenance-policy.json');
const EXIT = { OK: 0, RUN: 1, USAGE: 2, VERIFY: 3 };

// 硬保命＝写死在代码里、改 JSON 也删不掉的那几条（用户 1210 点名的清单 + 本工具自己的落点）。
// 判据：删了会静默坏事（无报错的失败），或删了本工具/门禁自己就没了。
const HARD_KEEP = [
  '.git',
  '.agents',
  '_trash',
  // 本工具自己的留痕位：apply 正在往这里写 JSONL/MD，让它把自己判成可删＝自断审计（1210 写代码时想到就钉死了）
  '临时文件/maintenance',
  '企业配图/示例企业A1',
  '企业配图/示例企业A2',
  '企业配图/示例企业A3',
  '企业配图/示例企业A4',
  'publish-pipeline/auth-state/safety/claims',
  '临时文件/run-locks',
  '临时文件/auto-gate/_archive',
];

/* ------------------------------ 小工具 ------------------------------ */

const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '');
const lower = (p) => norm(p).toLowerCase();
const isTs = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const iso = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 19) : '');
const human = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MiB' : b >= 1024 ? (b / 1024).toFixed(1) + ' KiB' : b + ' B');

// glob：只支持 ** / * / ?（本仓规则用不到字符类）；大小写不敏感（Windows）。
function globToRe(glob) {
  const g = lower(glob);
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') { i++; re += '(?:[^/]+/)*'; } }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}
function compile(items) {
  return (items || []).map((it) => {
    const o = typeof it === 'string' ? { pattern: it } : Object.assign({}, it);
    o.re = globToRe(o.pattern);
    return o;
  });
}
// keep/review/skip 规则写 `foo/**` 的意图是「foo 这一支都算」，所以**目录自身也要命中**：
// 除了 rel 本身，再拿 rel + '/' 试一次（`live/**` 的正则吃 'live/' 但不吃 'live'，1210 实测漏保）。
function hit(relL, list) {
  return list.find((r) => r.re.test(relL) || r.re.test(relL + '/')) || null;
}
function isHardKeep(rel) {
  const r = lower(rel);
  return HARD_KEEP.some((k) => r === lower(k) || r.startsWith(lower(k) + '/'));
}

function readPolicy(file) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return { error: `读不到/解析不了策略文件 ${file}：${e.code || e.message}` }; }
  const p = Object.assign({
    version: 0, walk: { maxDepth: 8, skip: [] }, freshHours: 24, emptyPlaceholders: [],
    keep: [], review: [], delete: [], duplicates: {}, refs: {}, tasks: {}, links: {},
    outputs: { dir: '临时文件/maintenance' }, apply: { trashDir: '_trash', allowTracked: false, requireWorkspaceMarkers: ['publish-pipeline'] },
    verify: { checks: [], optional: {} },
  }, raw);
  p._compiled = {
    skip: compile(p.walk.skip),
    keep: compile(p.keep),
    review: compile(p.review),
    del: compile(p.delete),
    dupInclude: compile(p.duplicates.include),
    dupExclude: compile(p.duplicates.exclude),
  };
  p._file = file;
  return p;
}

function assertRoot(root, policy, allowAny) {
  if (!path.isAbsolute(root)) return { error: `root 必须是绝对路径：${root}` };
  const markers = (policy.apply && policy.apply.requireWorkspaceMarkers) || [];
  if (!allowAny && markers.length && !markers.every((m) => fs.existsSync(path.join(root, m)))) {
    return { error: `${root} 里没有 ${markers.join(' + ')} ——不像 PublishCenter 工作空间，拒绝执行（确认是你要的目录再加 --allow-any-root）` };
  }
  return { ok: true };
}
// ⚠ 比较前一律走 norm（反斜杠→正斜杠）：`lower()` 已经把路径归一成 '/'，再拼 path.sep('\\')
//   就会得到 'c:/root\sub' 这种混合串，insideRoot 恒假 → 所有条目都被判 OUTSIDE-ROOT（1210 实测踩过）。
function insideRoot(root, abs) {
  const r = lower(path.resolve(root)) + '/';
  return lower(path.resolve(abs)).startsWith(r);
}

/** 链接判定：lstat 是 symlink，或 readlink 成功（junction 在 libuv 里就是 symlink，1210 实测）。
 *  ⚠ Node 分不出 junction 与 symlink（reparse tag 要 DeviceIoControl），所以只报「reparse 位 + 指向」。 */
function linkInfo(abs) {
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return { kind: 'reparse', target: safeReadlink(abs) };
    const t = safeReadlink(abs);
    if (t) return { kind: 'reparse', target: t };
  } catch (e) { /* 读不到就不算链接 */ }
  return null;
}
const safeReadlink = (abs) => { try { return fs.readlinkSync(abs); } catch (e) { return null; } };
function resolvesTo(rel, root) {
  try {
    const abs = path.join(root, rel);
    const r = fs.realpathSync(abs);
    const st = fs.statSync(r);
    return (st.isDirectory() ? 'dir:' : 'file:') + r;
  } catch (e) { return 'missing'; }
}

/* ------------------------------ 目录树扫描 ------------------------------ */

function scanTree(root, policy) {
  const dirs = [];           // 每个可下钻目录一条
  const links = [];          // 链接位（不进目录面）
  const skipped = [];        // 因 skip/keep 没进去的
  const errors = [];
  const maxDepth = policy.walk.maxDepth;
  const stack = [['', 0]];
  while (stack.length) {
    const [rel, depth] = stack.pop();
    const abs = rel ? path.join(root, rel) : root;
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { errors.push({ rel, err: e.code }); continue; }
    if (rel) {
      const li = linkInfo(abs);
      if (li) { links.push({ rel, category: 'link', kind: li.kind, target: li.target, depth, resolvesTo: resolvesTo(rel, root) }); continue; }
    }
    if (!st.isDirectory()) continue;
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch (e) { errors.push({ rel, err: e.code }); continue; }
    const subDirs = [], files = [], others = [], linkKids = [];
    for (const e of ents) {
      // 1210 探针：Node readdir 的 Dirent 对 junction 与 symlink 一律报 isSymbolicLink()=true（既不是 dir 也不是 file）
      if (e.isSymbolicLink()) linkKids.push(e.name);
      else if (e.isDirectory()) subDirs.push(e.name);
      else if (e.isFile()) files.push(e.name);
      else others.push(e.name);
    }
    for (const nm of linkKids) {
      const childRel = rel ? rel + '/' + nm : nm;
      const li = linkInfo(path.join(abs, nm));
      links.push({ rel: childRel, category: 'link', kind: li ? li.kind : 'reparse', target: li ? li.target : null, depth, resolvesTo: resolvesTo(childRel, root) });
    }
    const rec = { rel, depth, subDirs, files, others, mtimeMs: st.mtimeMs, skippedChildren: 0 };
    dirs.push(rec);
    if (depth >= maxDepth) { rec.truncated = true; continue; }
    for (const d of subDirs) {
      const childRel = rel ? rel + '/' + d : d;
      // ⚠ Windows readdir 的 Dirent 对 junction 也可能只报「是目录」，所以**每个子目录都单独判链接位**；
      //   判定一次到位，不然 junction 会被当成普通目录钻进去（1210 探针实测）。
      const li = linkInfo(path.join(abs, d));
      if (li) { links.push({ rel: childRel, category: 'link', kind: li.kind, target: li.target, depth: depth + 1 }); continue; }
      const cl = lower(childRel);
      const sk = hit(cl, policy._compiled.skip);
      const kp = hit(cl, policy._compiled.keep);
      const hk = isHardKeep(childRel);
      if (sk || kp || hk) { skipped.push({ rel: childRel, by: sk ? 'walkSkip' : (kp ? 'keep:' + kp.pattern : 'hardKeep') }); rec.skippedChildren++; continue; }
      stack.push([childRel, depth + 1]);
    }
  }
  // 自底向上算「整棵子树零业务文件」（check022 这种「只有空子目录」也算空）。
  // ⚠ 只有**没被 skip/keep 挡掉子目录**的才算真空——挡掉的那支里可能有文件，判空就是骗人。
  const byRel = new Map(dirs.map((d) => [d.rel, d]));
  const childIndex = new Map();
  for (const d of dirs) {
    if (!d.rel) continue;
    const par = d.rel.includes('/') ? d.rel.slice(0, d.rel.lastIndexOf('/')) : '';
    if (!childIndex.has(par)) childIndex.set(par, []);
    childIndex.get(par).push(d);
  }
  const order = dirs.slice().sort((a, b) => b.depth - a.depth);
  for (const d of order) {
    const kids = childIndex.get(d.rel) || [];
    d.treeFiles = d.files.length + kids.reduce((s, k) => s + (k.treeFiles || 0), 0);
    d.treeDirs = d.subDirs.length + kids.reduce((s, k) => s + (k.treeDirs || 0), 0);
    d.treeBlind = d.skippedChildren > 0 || !!d.truncated || kids.some((k) => k.treeBlind);
  }
  return { dirs: dirs.filter((d) => d.rel), byRel, links, skipped, errors };
}

/** 深看一个候选目录：件数/字节/最新 mtime/文件扩展名集合，用于证据闸。 */
function inspectTree(abs, cap) {
  const out = { files: 0, dirs: 0, bytes: 0, newest: 0, exts: {}, dotFiles: 0, nonCache: 0, capped: false };
  const limit = cap || 5000;
  const walkOne = (d, depth) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        out.dirs++;
        if (!linkInfo(p) && depth < 6) walkOne(p, depth + 1);   // 链接位只计数、绝不下钻
        continue;
      }
      if (e.isFile()) {
        if (out.files >= limit) { out.capped = true; continue; }
        let st; try { st = fs.statSync(p); } catch (err) { continue; }
        out.files++; out.bytes += st.size; if (st.mtimeMs > out.newest) out.newest = st.mtimeMs;
        const ext = path.extname(e.name).toLowerCase() || '(none)';
        out.exts[ext] = (out.exts[ext] || 0) + 1;
        if (e.name.startsWith('.')) out.dotFiles++;
      }
    }
  };
  walkOne(abs, 0);
  return out;
}

/* ------------------------------ 引用面（谁指向这个路径） ------------------------------ */

function buildRefIndex(root, policy, needles) {
  const cfg = Object.assign({ enabled: true, roots: ['规范', 'publish-pipeline/scripts', 'publish-pipeline/lib'], extensions: ['.md', '.js', '.py'], maxFiles: 12000, maxBytesPerFile: 2097152, maxTotalBytes: 94371840 }, policy.refs || {});
  if (cfg.enabled === false) return { disabled: true, count: (n) => null, where: () => [] };
  const list = [...new Set(needles.map(lower).filter((s) => s && s.length > 1))].sort((a, b) => b.length - a.length);
  const map = new Map(list.map((s) => [s, { count: 0, files: [] }]));
  const re = new RegExp(list.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  const exts = new Set(cfg.extensions.map(lower));
  const queue = [];
  for (const r of cfg.roots) {
    const abs = path.join(root, r);
    let st; try { st = fs.statSync(abs); } catch (e) { continue; }
    if (st.isFile()) queue.push([abs, 0]);
    else queue.push([abs, -1]);
  }
  let files = 0, bytes = 0, capped = false;
  while (queue.length) {
    let [p, depth] = queue.pop();
    if (isHardKeep(lower(path.relative(root, p))) || lower(path.relative(root, p)).startsWith('_trash')) continue;
    let st; try { st = fs.statSync(p); } catch (e) { continue; }
    if (st.isDirectory()) {
      if (depth >= 6) { capped = true; continue; }
      let ents; try { ents = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { continue; }
      for (const e of ents) {
        const c = path.join(p, e.name);
        if (safeReadlink(c)) continue;
        queue.push([c, depth + 1]);
      }
      continue;
    }
    if (!st.isFile()) continue;
    if (!exts.has(lower(path.extname(p)))) continue;
    if (files >= cfg.maxFiles || bytes + st.size > cfg.maxTotalBytes) { capped = true; continue; }
    if (st.size > cfg.maxBytesPerFile) continue;
    let text; try { text = fs.readFileSync(p, 'utf8'); } catch (e) { continue; }
    files++; bytes += st.size;
    const rel = lower(path.relative(root, p).replace(/\\/g, '/'));
    if (rel.includes('/maintenance/') || rel.includes('pc-maintenance')) continue; // 工具自己的文档/夹具不算证据
    let m; re.lastIndex = 0;
    while ((m = re.exec(text))) {
      const e = map.get(m[0]);
      if (e) { e.count++; if (e.files.length < 4 && !e.files.includes(rel)) e.files.push(rel); }
    }
  }
  return {
    scannedFiles: files, scannedBytes: bytes, partial: capped,
    count: (n) => { const e = map.get(lower(n)); return e ? e.count : null; },
    where: (n) => { const e = map.get(lower(n)); return e ? e.files.slice() : []; },
  };
}

function taskIndex(root, policy, needles) {
  if ((policy.tasks || {}).enabled === false) return { disabled: true, count: () => null };
  let csv;
  try {
    csv = cp.execFileSync('powershell.exe', ['-NoProfile', '-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-ScheduledTask | ForEach-Object { $_.TaskName + "|" + (($_.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join " ; ") }'],
      { encoding: 'utf8', timeout: 90000, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) { return { error: e.code || (e.message || '').slice(0, 60), count: () => null }; }
  const lines = (csv || '').split(/\r?\n/).filter(Boolean);
  return {
    tasks: lines.length,
    count: (needle) => {
      const n = lower(path.win32.join(root, needle)) ;
      return lines.filter((l) => lower(l).includes(n) || lower(l).includes(lower(needle))).length;
    },
  };
}

/* ------------------------------ git 事实 ------------------------------ */

function gitFacts(root, rels) {
  const out = { tracked: new Set(), ignored: new Set(), ok: false };
  // ⚠ stdio 必须显式 pipe：默认 execSync 会把 stderr 透到父进程，非 git 目录会满屏 "fatal: not a git repository"
  const opt = { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] };
  try {
    const ls = cp.execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z'], opt);
    for (const p of ls.split('\0')) if (p) out.tracked.add(lower(p));
    out.ok = true;
  } catch (e) { return { ok: false, reason: e.code || (e.message || '').slice(0, 60), tracked: new Set(), ignored: new Set() }; }
  if (!rels.length) return out;
  try {
    const ci = cp.execFileSync('git', ['-c', 'core.quotePath=false', 'check-ignore', '--stdin', '-z'], Object.assign({}, opt, { input: rels.join('\0') }));
    for (const p of ci.split('\0')) if (p) out.ignored.add(lower(p));
  } catch (e) { /* 全都没被 ignore 时 git 退 1，属正常 */ }
  return out;
}
const gitOf = (git, rel) => {
  if (!git.ok) return 'unknown';
  const r = lower(rel);
  const tracked = [...git.tracked].some((t) => t === r || t.startsWith(r + '/'));
  if (tracked) return 'tracked';
  const anyIgnored = [...git.ignored].some((i) => i === r || i.startsWith(r + '/') || lower(i) === r);
  return anyIgnored ? 'ignored' : 'untracked';
};

/* ------------------------------ 判定 ------------------------------ */

function evidenceGates(rule, info, rel, policy) {
  const fails = [];
  const now = Date.now();
  if (rule.requireEmpty && !(info.files === 0 && info.dirs >= 0 && (info.bytes || 0) === 0)) fails.push('NOT-EMPTY');
  if (rule.onlyDotFiles && info.files > 0 && info.dotFiles !== info.files) fails.push('NOT-ONLY-DOTFILES');
  if (rule.onlyExtensions) {
    const allow = new Set(rule.onlyExtensions.map(lower));
    for (const ext of Object.keys(info.exts)) if (!allow.has(ext)) { fails.push('NOT-ONLY-' + String(ext).replace(/^\./, '').toUpperCase()); break; }
    // 空的缓存壳（__pycache__ 里一个文件都没有）＝最没争议的那类：解释器自己会重建，别拿「没内容当没证据」挡掉。
    // 但**非缓存类**规则（如 testState 要求里面有 json）空着就是判据不成立，仍要交人。
    if (info.files === 0 && rule.kind !== 'cache') fails.push('EMPTY-NO-EVIDENCE');
  }
  const maxAge = rule.maxAgeHours || policy.freshHours;
  if (info.newest && now - info.newest < maxAge * 3600 * 1000) fails.push(`FRESH(${Math.round((now - info.newest) / 60000)}min<${maxAge}h)`);
  return fails;
}

function classify(item, policy, refs, tasks, git) {
  const relL = lower(item.rel);
  const ev = [];
  const refCount = refs.count ? refs.count(item.rel) : null;
  const refName = refs.count ? refs.count(path.basename(item.rel)) : null;
  const taskHits = tasks && tasks.count ? tasks.count(item.rel) : null;
  item.refs = { path: refCount, name: refName, task: taskHits, sample: refs.where ? refs.where(item.rel).slice(0, 3) : [] };

  if (isHardKeep(item.rel)) { ev.push('硬保命名单（代码里写死，改 JSON 也删不掉）'); return { decision: 'keep', rule: 'hardKeep', reason: 'HARD-KEEP', evidence: ev }; }
  const kp = hit(relL, policy._compiled.keep);
  if (kp) { ev.push(`policy.keep 「${kp.pattern}」` + (kp.why ? `＝${kp.why}` : '')); return { decision: 'keep', rule: kp.pattern, reason: 'KEEP', evidence: ev }; }
  if (item.category === 'link') { ev.push(`链接位（${item.kind} → ${item.target || '?'}）：不跟随、不自动删`); return { decision: 'review', rule: 'link', reason: 'LINK', evidence: ev }; }

  const rev = hit(relL, policy._compiled.review);
  const dl = hit(relL, policy._compiled.del);
  if (dl) {
    ev.push(`delete 规则 「${dl.pattern}」 kind=${dl.kind}` + (dl.reason ? `＝${dl.reason}` : ''));
    if (rev && (rev.beatsDelete || dl.kind !== 'cache')) {
      ev.push(`但被 review 根「${rev.pattern}」压住（beatsDelete=${!!rev.beatsDelete}，非缓存规则一律交人）：${rev.why || ''}`);
      return { decision: 'review', rule: rev.pattern, reason: 'REVIEW-ROOT', evidence: ev };
    }
    const fails = evidenceGates(dl, item.info || {}, item.rel, policy);
    const g = gitOf(git, item.rel);
    if (g === 'tracked') fails.push('GIT-TRACKED');
    if (fails.length) { ev.push('证据闸没过：' + fails.join(' / ')); return { decision: 'review', rule: dl.pattern, reason: fails[0].split('(')[0], evidence: ev, gates: fails }; }
    ev.push('证据闸全过（内容形态＋新鲜度＋git 状态）');
    return { decision: 'safe', rule: dl.pattern, reason: 'SAFE', evidence: ev };
  }
  if (item.category === 'duplicate') {
    ev.push('重复件＝只报不删：哪份是正本要人判（保留被代码引用的那份），比对已做 md5');
    if (rev) ev.push(`在 review 根「${rev.pattern}」内`);
    return { decision: 'review', rule: 'duplicate', reason: 'DUP', evidence: ev };
  }
  if (rev) { ev.push(`review 根「${rev.pattern}」：${rev.why || '交人判'}`); return { decision: 'review', rule: rev.pattern, reason: 'REVIEW-ROOT', evidence: ev }; }
  ev.push('没命中任何 delete 规则（空目录本身不证明可删；引用命中=' + (refCount == null ? '?' : refCount) + '）');
  return { decision: 'review', rule: '', reason: 'NO-RULE', evidence: ev };
}

/* ------------------------------ scan ------------------------------ */

/** 重复件「哪份像正本」的提示：引用命中多的那份优先（1210 案例＝打码脚本只读 runtime 那份）。 */
function survivorHint(g, refs) {
  if (!refs || !refs.count) return null;
  let best = null;
  for (const f of g.files) {                       // g.files 是**相对路径字符串**数组（不是对象）
    const c = refs.count(path.basename(f)) || 0;
    if (!best || c > best.refs) best = { rel: f, refs: c };
  }
  return best;
}

function cmdScan(root, policy, opts) {
  const t0 = Date.now();
  const tree = scanTree(root, policy);
  const dupCfg = Object.assign({ minBytes: 65536, maxFileBytes: 67108864, maxHashBytes: 314572800 }, policy.duplicates || {});
  const dupFiles = [];
  const empties = [];
  const ruleHits = [];

  for (const d of tree.dirs) {
    const relL = lower(d.rel);
    if (isHardKeep(d.rel) || hit(relL, policy._compiled.keep)) continue;
    const dl = hit(relL, policy._compiled.del);
    const blind = !!d.treeBlind || !!d.truncated;   // 子树里有没进去的分支 ⇒ 「看着空」不算证据
    const isEmpty = d.treeFiles === 0 && !blind;
    const placeholderOnly = !blind && d.files.length > 0 && d.files.every((f) => policy.emptyPlaceholders.includes(lower(f)));
    if (isEmpty || placeholderOnly) empties.push({ rel: d.rel, depth: d.depth, files: d.files, subDirs: d.subDirs, others: d.others, placeholderOnly: !isEmpty && placeholderOnly, mtimeMs: d.mtimeMs, blind, truncated: !!d.truncated });
    if (dl) ruleHits.push({ rel: d.rel, rule: dl.pattern, kind: dl.kind === 'cache' ? 'cache' : dl.kind });
  }

  // 命中删除规则的目录深看（件数/字节/扩展名/最新 mtime ＝证据闸的输入）
  const caches = ruleHits.map((c) => {
    const info = inspectTree(path.join(root, c.rel), 8000);
    const self = tree.byRel.get(c.rel) || {};
    return { rel: c.rel, category: c.kind, rule: c.rule, info, mtimeMs: info.newest || self.mtimeMs || 0 };
  });

  // 重复件：尺寸分组 → 同尺寸才 md5
  const dupErrors = [];
  if (opts.dup !== false) {
    let walked;
    try { walked = listFilesForDup(root, policy, dupCfg, dupErrors); } catch (e) { dupErrors.push({ err: String(e.message).slice(0, 80) }); walked = []; }
    for (const f of walked) if (f.size >= dupCfg.minBytes && f.size <= dupCfg.maxFileBytes) dupFiles.push(f);
  }
  const bySize = new Map();
  for (const f of dupFiles) { if (!bySize.has(f.size)) bySize.set(f.size, []); bySize.get(f.size).push(f); }
  const groups = [];
  let hashed = 0, hashBytes = 0, skippedOverCap = 0;
  const sizeGroups = [...bySize.entries()].filter(([, v]) => v.length > 1).sort((a, b) => b[0] - a[0]);
  for (const [size, list] of sizeGroups) {
    if (hashed + size * list.length > dupCfg.maxHashBytes) { skippedOverCap += list.length; continue; }
    const byMd5 = new Map();
    for (const f of list) {
      let md5;
      try { const buf = fs.readFileSync(path.join(root, f.rel)); md5 = crypto.createHash('md5').update(buf).digest('hex'); hashed += size; hashBytes += size; }
      catch (e) { dupErrors.push({ rel: f.rel, err: e.code }); continue; }
      f.md5 = md5;
      if (!byMd5.has(md5)) byMd5.set(md5, []);
      byMd5.get(md5).push(f);
    }
    for (const [md5, g] of byMd5) if (g.length > 1) groups.push({ md5, size, files: g.map((x) => ({ rel: x.rel, mtimeMs: x.mtimeMs })) });
  }

  // 引用面 + 计划任务 + git
  const needles = [...empties.map((e) => e.rel), ...caches.map((c) => c.rel), ...tree.links.map((l) => l.rel),
  ...groups.flatMap((g) => g.files.map((f) => f.rel)), ...HARD_KEEP, ...policy.keep.map((k) => k.pattern.replace(/\/\*\*$/, ''))]
    .flatMap((r) => [r, path.basename(norm(r))]);
  const refs = opts.refs === false ? { disabled: true, count: () => null, where: () => [] } : buildRefIndex(root, policy, needles);
  const tasks = opts.tasks === false ? { disabled: true, count: () => null } : taskIndex(root, policy, needles);
  const itemRels = [...empties.map((e) => e.rel), ...caches.map((c) => c.rel), ...tree.links.map((l) => l.rel), ...groups.flatMap((g) => g.files.map((f) => f.rel))];
  const git = gitFacts(root, itemRels);

  const items = [];
  const push = (it) => { Object.assign(it, classify(it, policy, refs, tasks, git)); it.gitState = gitOf(git, it.rel); items.push(it); };
  for (const c of caches) {
    push({ rel: c.rel, category: c.category, files: c.info.files, dirs: c.info.dirs, bytes: c.info.bytes, newest: c.info.newest, exts: Object.keys(c.info.exts), info: c.info, mtime: iso(c.info.newest) });
  }
  for (const e of empties) {
    const info = { files: e.files.length, dirs: e.subDirs.length, bytes: 0, newest: e.mtimeMs, exts: {}, dotFiles: e.files.filter((f) => f.startsWith('.')).length };
    push({ rel: e.rel, category: e.placeholderOnly ? 'placeholderDir' : 'emptyDir', files: info.files, dirs: info.dirs, bytes: 0, newest: e.mtimeMs, mtime: iso(e.mtimeMs), placeholderOnly: e.placeholderOnly, blind: e.blind, childFiles: e.files.slice(0, 8), childDirs: e.subDirs.slice(0, 8), info });
  }
  for (const l of tree.links) {
    push({ rel: l.rel, category: 'link', kind: l.kind, target: l.target, files: null, bytes: 0, newest: 0, info: { files: 0, dirs: 0, bytes: 0, newest: 0, exts: {} } });
  }
  for (const g of groups) {
    for (const f of g.files) {
      push({ rel: f.rel, category: 'duplicate', bytes: g.size, md5: g.md5, group: g.files.map((x) => x.rel), files: 1, newest: f.mtimeMs, mtime: iso(f.mtimeMs), info: { files: 1, dirs: 0, bytes: g.size, newest: f.mtimeMs, exts: {} } });
    }
  }
  const dupGroupSeen = new Set();
  const dupPairs = [];
  for (const g of groups) {
    if (dupGroupSeen.has(g.md5)) continue;
    dupGroupSeen.add(g.md5);
    const rels = g.files.map((x) => x.rel);
    const recs = items.filter((i) => i.category === 'duplicate' && i.md5 === g.md5);
    for (const r of recs) r.siblings = rels.filter((x) => x !== r.rel);
    dupPairs.push({ md5: g.md5, bytes: g.size, files: rels, survivorHint: survivorHint({ files: rels }, refs) });
  }

  const keepReport = [...new Set([...HARD_KEEP, ...policy.keep.map((k) => k.pattern.replace(/\/\*\*$/, ''))])].map((rel) => {
    const abs = path.join(root, rel);
    let present = false, st = null;
    try { st = fs.lstatSync(abs); present = true; } catch (e) { }
    const li = present ? linkInfo(abs) : null;
    const cnt = st && st.isDirectory() ? (() => { try { return fs.readdirSync(abs).length; } catch (e) { return null; } })() : (st && st.isFile() ? 1 : null);
    return {
      rel, present, isLink: !!li, linkKind: li ? li.kind : null, entries: cnt,
      refs: refs.count ? refs.count(rel) : null, refsName: refs.count ? refs.count(path.basename(norm(rel))) : null, task: tasks.count ? tasks.count(rel) : null,
      note: isHardKeep(rel) ? '硬保命（代码）' : 'policy.keep',
    };
  });

  // 同一个 rel 既像「空/占位目录」又命中删除规则时只留一条，保**带规则证据**的那条（别报两遍）。
  const dedup = new Map();
  for (const it of items) {
    const k = lower(it.rel);
    const prev = dedup.get(k);
    if (!prev) { dedup.set(k, it); continue; }
    if (prev.category === 'emptyDir' || prev.category === 'placeholderDir') dedup.set(k, it);
  }
  const uniqItems = [...dedup.values()].sort((a, b) => (lower(a.rel) < lower(b.rel) ? -1 : 1));

  const tally = { safe: 0, review: 0, keep: 0 };
  for (const it of uniqItems) tally[it.decision] = (tally[it.decision] || 0) + 1;
  const safeBytes = uniqItems.filter((i) => i.decision === 'safe').reduce((s, i) => s + (i.bytes || 0), 0);

  const report = {
    kind: 'pc-maintenance-scan',
    version: 1,
    root: path.resolve(root),
    generatedAt: new Date().toISOString(),
    tookMs: Date.now() - t0,
    policyFile: path.relative(root, policy._file).replace(/\\/g, '/'),
    policyVersion: policy.version,
    opts,
    stats: { dirsWalked: tree.dirs.length, skippedDescend: tree.skipped.length, links: tree.links.length, scanErrors: tree.errors.length, refFiles: refs.scannedFiles || 0, refPartial: !!refs.partial, tasksQueried: tasks.tasks || 0, dupGroups: dupPairs.length, dupHashedBytes: hashBytes, dupOverCapSkipped: skippedOverCap },
    totals: Object.assign({ items: items.length, safeBytes }, tally),
    items: uniqItems,
    duplicates: dupPairs,
    keepReport,
    treeErrors: tree.errors.slice(0, 20),
    dupErrors: dupErrors.slice(0, 20),
    skippedDescend: tree.skipped.slice(0, 60),
    notes: [
      '本命令**只读**，没有删除任何东西。删除只在 `apply --apply --plan` 那一步发生，且默认是搬进 _trash/。',
      'walk.skip 与 keep 命中的目录**没有下钻**，所以它们的空子目录不在报告里（见 skippedDescend）。',
      'refs.partial=true 表示引用面被条数/字节上限截断过，0 命中要人工再确认一次。',
    ],
  };

  const outDir = opts.out || path.join(root, policy.outputs.dir, isTs(new Date()));
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = isTs(new Date());
  const jsonPath = path.join(outDir, `scan-${stamp}.json`);
  const mdPath = path.join(outDir, `scan-${stamp}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  fs.writeFileSync(mdPath, renderScanMd(report), 'utf8');
  try { fs.writeFileSync(path.join(root, policy.outputs.dir, 'latest-scan.json'), JSON.stringify({ file: jsonPath, generatedAt: report.generatedAt }), 'utf8'); } catch (e) { }
  if (!opts.quiet) {
    console.log(`[scan] root=${report.root}`);
    console.log(`[scan] 目录 ${report.stats.dirsWalked} 个 · 链接 ${report.stats.links} 个 · 重复件组 ${report.stats.dupGroups} · 引用面 ${report.stats.refFiles} 个文件${report.stats.refPartial ? '（已截断）' : ''} · 耗时 ${(report.tookMs / 1000).toFixed(1)}s`);
    console.log(`[scan] 条目 ${report.totals.items}：safe ${report.totals.safe} / review ${report.totals.review} / keep ${report.totals.keep}；safe 合计 ${human(report.totals.safeBytes)}`);
    console.log('[scan] JSON ' + jsonPath);
    console.log('[scan] MD  ' + mdPath);
  }
  if (opts.json) console.log(jsonPath);
  return { code: EXIT.OK, report, jsonPath, mdPath };
}

/** 重复件取件面：只按 walk.skip + .git/node_modules/_trash 挡下钻（**不按 keep 挡**——
 *  1210 那对 onnx 的「正本」就在 keep 里的 runtime/models，挡掉就永远配不成组）。 */
function listFilesForDup(root, policy, dupCfg, errors) {
  const out = [];
  const hardSkip = new Set(['.git', 'node_modules', '_trash']);
  const stack = [root];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { errors.push({ rel: path.relative(root, d), err: e.code }); continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (hardSkip.has(e.name.toLowerCase())) continue;
      if (e.isDirectory() || (!e.isFile() && !linkInfo(p))) {
        const r = lower(path.relative(root, p).replace(/\\/g, '/'));
        if (r && (hit(r, policy._compiled.skip) || isHardKeep(r))) continue;
        if (linkInfo(p)) continue;            // 链接位不进重复件面（跟随＝可能跑出 root）
        stack.push(p);
        continue;
      }
      if (!e.isFile()) continue;
      const r = lower(path.relative(root, p).replace(/\\/g, '/'));
      if (hit(r, policy._compiled.dupExclude) || !hit(r, policy._compiled.dupInclude)) continue;
      let s; try { s = fs.statSync(p); } catch (err) { continue; }
      out.push({ rel: path.relative(root, p).replace(/\\/g, '/'), size: s.size, mtimeMs: s.mtimeMs });
    }
  }
  return out;
}

/* ------------------------------ Markdown 渲染 ------------------------------ */

function mdTable(rows, cols) {
  if (!rows.length) return '_（无）_\n';
  const head = '| ' + cols.map((c) => c.t).join(' | ') + ' |\n|' + cols.map(() => '---|').join('') + '\n';
  return head + rows.map((r) => '| ' + cols.map((c) => String(c.v(r) ?? '')).join(' | ') + ' |').join('\n') + '\n';
}
function renderScanMd(rep) {
  const by = (d) => rep.items.filter((i) => i.decision === d);
  const L = [];
  L.push(`# 工作空间维护扫描 ${rep.generatedAt}`);
  L.push('');
  L.push(`- root：\`${rep.root}\`｜策略：\`${rep.policyFile}\` v${rep.policyVersion}｜耗时 ${(rep.tookMs / 1000).toFixed(1)}s`);
  L.push(`- 目录 ${rep.stats.dirsWalked}｜链接位 ${rep.stats.links}｜引用面文件 ${rep.stats.refFiles}${rep.stats.refPartial ? '（截断）' : ''}｜重复件哈希 ${human(rep.stats.dupHashedBytes)}${rep.stats.dupOverCapSkipped ? `（超限跳过 ${rep.stats.dupOverCapSkipped} 件）` : ''}`);
  L.push(`- **本扫描只读，没有删任何东西。**`);
  L.push('');
  L.push(`## 汇总：safe ${rep.totals.safe} / review ${rep.totals.review} / keep ${rep.totals.keep}（safe 合计 ${human(rep.totals.safeBytes)}）`);
  L.push('');
  L.push('## A safe——命中删除规则且证据闸全过');
  L.push(mdTable(by('safe').slice(0, 80), [
    { t: '路径', v: (r) => '`' + r.rel + '`' }, { t: '类', v: (r) => r.category }, { t: '件数', v: (r) => r.files },
    { t: '大小', v: (r) => human(r.bytes || 0) }, { t: '最新修改', v: (r) => r.mtime || iso(r.newest) }, { t: '规则', v: (r) => r.rule }, { t: 'git', v: (r) => r.gitState },
  ]));
  if (by('safe').length > 80) L.push(`_…另有 ${by('safe').length - 80} 项见 JSON_`);
  L.push('');
  L.push('## B review——扫到但交人判');
  L.push(mdTable(by('review').slice(0, 80), [
    { t: '路径', v: (r) => '`' + r.rel + '`' }, { t: '类', v: (r) => r.category }, { t: '件数', v: (r) => r.files }, { t: '大小', v: (r) => human(r.bytes || 0) },
    { t: '判因', v: (r) => r.reason }, { t: '引用', v: (r) => (r.refs && r.refs.path != null ? r.refs.path : '?') },
  ]));
  if (by('review').length > 80) L.push(`_…另有 ${by('review').length - 80} 项见 JSON（MD 只列前 80，JSON 是全量）_`);
  L.push('');
  L.push('## C 重复件（同尺寸才比 md5；只报不删）');
  if (!(rep.duplicates || []).length) L.push('_（无）_');
  else {
    for (const g of rep.duplicates) {
      L.push(`- \`${g.md5}\`（${human(g.bytes)}）：` + g.files.map((f) => '`' + f + '`').join(' ↔ ')
        + (g.survivorHint ? `｜像正本的那份＝\`${g.survivorHint.rel}\`（按名引用 ${g.survivorHint.refs} 次）` : ''));
    }
  }
  L.push('');
  L.push('## D 链接位（不跟随、不下钻）');
  L.push(mdTable(rep.items.filter((i) => i.category === 'link'), [{ t: '路径', v: (r) => '`' + r.rel + '`' }, { t: '类型', v: (r) => r.kind }, { t: '指向', v: (r) => '`' + (r.target || '?') + '`' }, { t: '实际落到', v: (r) => '`' + (r.resolvesTo || '?') + '`' }]));
  L.push('## E 保命名单现态');
  L.push(mdTable(rep.keepReport, [
    { t: '路径', v: (r) => '`' + r.rel + '`' }, { t: '存在', v: (r) => (r.present ? 'yes' : '**MISSING**') },
    { t: '形态', v: (r) => (r.isLink ? r.linkKind : 'dir/file') }, { t: '条目数', v: (r) => r.entries }, { t: '文档/代码引用', v: (r) => r.refsName }, { t: '计划任务', v: (r) => r.task }, { t: '来源', v: (r) => r.note },
  ]));
  L.push('## F 未下钻（walk.skip / keep）');
  L.push('_' + rep.skippedDescend.map((s) => s.rel + '(' + s.by + ')').join('、') + '_');
  L.push('');
  L.push('## G 说明');
  for (const n of rep.notes) L.push('- ' + n);
  L.push('');
  L.push('下一步：`plan --scope safe` 出删除计划（仍是 dry-run），确认后才 `apply --apply --plan <file>`。');
  return L.join('\n');
}

/* ------------------------------ plan ------------------------------ */

function findLatestScan(root, policy, opts) {
  if (opts.scan) return path.resolve(root, opts.scan);
  const ptr = path.join(root, policy.outputs.dir, 'latest-scan.json');
  try { const j = JSON.parse(fs.readFileSync(ptr, 'utf8')); if (j.file && fs.existsSync(j.file)) return j.file; } catch (e) { }
  return null;
}

function cmdPlan(root, policy, opts) {
  const scanFile = findLatestScan(root, policy, opts);
  if (!scanFile) { console.error('[plan] 没有可复用的扫描结果——先跑 `scan`，或 --scan <file> 指定。'); return { code: EXIT.USAGE }; }
  let rep;
  try { rep = JSON.parse(fs.readFileSync(scanFile, 'utf8')); } catch (e) { console.error('[plan] 扫描结果读不了：' + e.message); return { code: EXIT.USAGE }; }
  if (rep.kind !== 'pc-maintenance-scan') { console.error('[plan] 那份不是 pc-maintenance 的扫描产物。'); return { code: EXIT.USAGE }; }
  if (lower(rep.root) !== lower(path.resolve(root))) { console.error(`[plan] 扫描结果的 root（${rep.root}）与本次 root（${path.resolve(root)}）不一致，拒绝。`); return { code: EXIT.USAGE }; }
  const ageH = (Date.now() - new Date(rep.generatedAt).getTime()) / 3600000;
  if (ageH > 24 && !opts.allowStale) { console.error(`[plan] 那份扫描已 ${ageH.toFixed(1)} 小时没更新（磁盘可能早变了），拒绝。要强行用加 --allow-stale。`); return { code: EXIT.USAGE }; }

  const scope = opts.scope || 'safe';
  const include = compile((opts.include || '').split(',').map((s) => s.trim()).filter(Boolean));
  const exclude = compile((opts.exclude || '').split(',').map((s) => s.trim()).filter(Boolean));
  const entries = rep.items.map((it) => {
    let action = 'none';
    let why = [];
    if (it.decision === 'keep') why.push('keep（' + it.reason + '）永不可删');
    else if (it.category === 'link' || it.category === 'duplicate') { action = 'none'; why.push((it.category === 'link' ? '链接位' : '重复件') + '＝只报不删（要删请人工指路）'); }
    else if (it.decision === 'safe') action = 'delete';
    else if (scope === 'all') action = 'delete';
    else why.push('review：' + it.reason);
    if (action === 'delete') {
      if (include.length && !hit(lower(it.rel), include)) { action = 'none'; why.push('不在 --include 里'); }
      else if (exclude.length && hit(lower(it.rel), exclude)) { action = 'none'; why.push('被 --exclude 挡掉'); }
      if (isHardKeep(it.rel)) { action = 'none'; why.push('硬保命兜底'); }
    }
    return {
      rel: it.rel, category: it.category, decision: it.decision, action, bytes: it.bytes || 0, files: it.files == null ? null : it.files,
      mtime: it.mtime || iso(it.newest), mtimeMs: it.newest || null, md5: it.md5 || null, rule: it.rule, reason: it.reason,
      refs: it.refs || null, note: why.join('；'),
    };
  });
  const del = entries.filter((e) => e.action === 'delete');
  const plan = {
    kind: 'pc-maintenance-plan', version: 1, root: path.resolve(root), createdAt: new Date().toISOString(),
    fromScan: path.relative(root, scanFile).replace(/\\/g, '/'), scope, include: opts.include || null, exclude: opts.exclude || null,
    totals: { delete: del.length, deleteBytes: del.reduce((s, e) => s + (e.bytes || 0), 0), review: entries.filter((e) => e.decision === 'review').length, keep: entries.filter((e) => e.decision === 'keep').length },
    entries,
  };
  const outDir = opts.out || path.join(root, policy.outputs.dir, isTs(new Date()));
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `plan-${isTs(new Date())}.json`);
  fs.writeFileSync(file, JSON.stringify(plan, null, 2), 'utf8');
  if (!opts.quiet) {
    console.log(`[plan] scope=${scope} 待删 ${plan.totals.delete} 项 / ${human(plan.totals.deleteBytes)}｜review ${plan.totals.review}｜keep ${plan.totals.keep}`);
    for (const e of del.slice(0, 30)) console.log(`  - ${e.rel}  (${e.category}, ${human(e.bytes)})`);
    if (del.length > 30) console.log(`  … 其余 ${del.length - 30} 项见文件`);
    console.log('[plan] **dry-run，没有动任何文件**。执行：`apply --apply --plan "' + file + '"`');
  }
  if (opts.json) console.log(file);
  return { code: EXIT.OK, plan, file };
}

/* ------------------------------ apply ------------------------------ */

/** 单条执行：把判定与动作都写进 rec，任何分支都 return（调用方负责落 JSONL）。 */
function applyOne(root, policy, e, rec, ctx) {
  const { purge, trashRoot, git, opts } = ctx;
  if (typeof e.rel !== 'string' || !e.rel || e.rel.startsWith('..') || path.isAbsolute(e.rel)) { rec.result = 'refused'; rec.reason = 'OUTSIDE-ROOT(计划里就有越界/空路径)'; return; }
  const abs = path.resolve(root, e.rel);
  if (!insideRoot(root, abs) || lower(abs) === lower(path.resolve(root))) { rec.result = 'refused'; rec.reason = 'OUTSIDE-ROOT'; return; }
  if (isHardKeep(e.rel)) { rec.result = 'refused'; rec.reason = 'HARD-KEEP'; return; }
  const kp = hit(lower(e.rel), policy._compiled.keep);
  if (kp) { rec.result = 'refused'; rec.reason = 'KEEP:' + kp.pattern; return; }
  if (!fs.existsSync(abs)) { rec.result = 'skip'; rec.reason = 'GONE'; return; }
  if (linkInfo(abs)) { rec.result = 'refused'; rec.reason = 'LINK-reparse(不跟随链接删除)'; return; }
  const info = inspectTree(abs, 8000);
  rec.files = info.files; rec.bytes = info.bytes; rec.newest = info.newest;
  // 复验＝**件数与字节**跟计划一致（mtime 对空目录＝目录自身、对缓存＝内部文件，口径不同不能当判据）。
  const drift = (e.files != null && e.files !== info.files) || (e.bytes && e.bytes !== info.bytes);
  if (drift && opts.force !== true) { rec.result = 'skip'; rec.reason = `STALE(计划里 ${e.files} 件/${e.bytes} B → 现 ${info.files} 件/${info.bytes} B；确认无碍再 --force)`; return; }
  if (drift) rec.note = '带 --force 执行了内容已变的条目';
  const gs = gitOf(git, e.rel);
  rec.git = gs;
  if (gs === 'tracked' && opts.allowTracked !== true) { rec.result = 'skip'; rec.reason = 'GIT-TRACKED(删它＝动版本库；要动加 --allow-tracked)'; return; }
  if (purge) {
    fs.rmSync(abs, { recursive: true, force: true });
    rec.result = fs.existsSync(abs) ? 'fail' : 'ok';
    rec.reason = rec.result === 'fail' ? 'PURGE 后源仍在' : '';
    return;
  }
  const dest = path.join(trashRoot, e.rel);
  if (!insideRoot(trashRoot, dest)) { rec.result = 'refused'; rec.reason = 'TRASH-DEST-OUTSIDE'; return; }
  let finalDest = dest, n = 0;
  while (fs.existsSync(finalDest)) { n++; finalDest = dest + '~dup' + n; }
  fs.mkdirSync(path.dirname(finalDest), { recursive: true });
  fs.renameSync(abs, finalDest);
  const srcGone = !fs.existsSync(abs);
  const dstInfo = fs.existsSync(finalDest) ? inspectTree(finalDest, 8000) : { files: -1, bytes: -1 };
  rec.dest = path.relative(root, finalDest).replace(/\\/g, '/');
  rec.destFiles = dstInfo.files; rec.destBytes = dstInfo.bytes;
  rec.result = (srcGone && dstInfo.files === info.files && dstInfo.bytes === info.bytes) ? 'ok' : 'fail';
  rec.reason = rec.result === 'fail' ? `复验不符（源${srcGone ? '已消失' : '仍在'}／目标 ${dstInfo.files} 件 ${dstInfo.bytes} B vs 计划 ${info.files} 件 ${info.bytes} B）` : '';
}

function cmdApply(root, policy, opts) {
  if (opts.apply !== true) { console.error('[apply] 拒绝执行：必须显式带 --apply（这是「真的动文件」的那一步）。'); return { code: EXIT.USAGE }; }
  if (!opts.plan) { console.error('[apply] 拒绝执行：必须带 --plan <plan.json>（不接受凭记忆删）。'); return { code: EXIT.USAGE }; }
  let pl;
  try { pl = JSON.parse(fs.readFileSync(path.resolve(root, opts.plan), 'utf8')); } catch (e) { console.error('[apply] 计划文件读不了：' + e.message); return { code: EXIT.USAGE }; }
  if (pl.kind !== 'pc-maintenance-plan') { console.error('[apply] 那份不是 pc-maintenance 的删除计划，拒绝。'); return { code: EXIT.USAGE }; }
  if (lower(pl.root) !== lower(path.resolve(root))) { console.error(`[apply] 计划里的 root（${pl.root}）与当前 root（${path.resolve(root)}）不一致，拒绝。`); return { code: EXIT.USAGE }; }
  const purge = opts.purge === true;
  const stamp = isTs(new Date());
  const trashRoot = path.resolve(root, (policy.apply && policy.apply.trashDir) || '_trash', stamp);
  const outDir = opts.out || path.join(root, policy.outputs.dir, stamp);
  fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, `apply-${stamp}.jsonl`);
  const mdFile = path.join(outDir, `apply-${stamp}.md`);
  fs.writeFileSync(logFile, '', 'utf8');
  const targets = pl.entries.filter((e) => e.action === 'delete');
  const git = gitFacts(root, targets.map((t) => t.rel));   // 一次取全量 tracked/ignored，别每项跑一遍 git
  const results = [];
  console.log(`[apply] root=${path.resolve(root)}  mode=${purge ? 'PURGE(真删)' : 'trash→' + path.relative(root, trashRoot).replace(/\\/g, '/')}  目标 ${targets.length} 项`);

  for (const e of targets) {
    const rec = { ts: new Date().toISOString(), rel: e.rel, category: e.category, plannedBytes: e.bytes, plannedFiles: e.files, mode: purge ? 'purge' : 'trash' };
    // ⚠ 早退一律用 return（不能 continue）：**每条都必须落 JSONL**，否则「refused 5」却日志空着＝
    //   审计面看不见自己拦下了什么（1210 写测试时实测就是这个形状）。
    try { applyOne(root, policy, e, rec, { purge, trashRoot, git, opts }); }
    catch (err) { rec.result = 'fail'; rec.reason = (err.code || '') + ' ' + String(err.message).slice(0, 120); }
    results.push(rec);
    fs.appendFileSync(logFile, JSON.stringify(rec) + '\n', 'utf8');
    const tag = rec.result === 'ok' ? '✓' : rec.result === 'skip' ? '·' : rec.result === 'refused' ? '✋' : '✗';
    console.log(`  ${tag} ${rec.rel}  ${rec.result}${rec.reason ? '  ← ' + rec.reason : ''}${rec.dest ? '  → ' + rec.dest : ''}`);
  }

  const sum = { ok: 0, skip: 0, refused: 0, fail: 0 };
  let freed = 0;
  for (const r of results) { sum[r.result] = (sum[r.result] || 0) + 1; if (r.result === 'ok') freed += r.bytes || 0; }
  const md = [
    `# 维护执行记录 ${stamp}`, '',
    `- root：\`${path.resolve(root)}\`｜计划：\`${path.relative(root, path.resolve(root, opts.plan)).replace(/\\/g, '/')}\`｜模式：${purge ? 'purge（永久删）' : 'trash → `' + path.relative(root, trashRoot) + '`'}`,
    `- 结果：ok ${sum.ok}｜skip ${sum.skip}｜refused ${sum.refused}｜fail ${sum.fail}｜释放/搬移 ${human(freed)}`,
    `- 日志：\`${path.relative(root, logFile).replace(/\\/g, '/')}\`（逐条复验结论都在这里）`,
    purge ? '- ⚠ 本次是 `--purge`，**没有回收站兜底**；回滚只能靠别处备份。' : `- 回滚：` + '`restore --log "' + path.relative(root, logFile) + '" --apply`' + ' 原路搬回',
    '', '## 逐条', '', '| 路径 | 结果 | 原因 | 目标 | 件数 | 字节 |', '|---|---|---|---|---|---|',
    ...results.map((r) => `| \`${r.rel}\` | ${r.result} | ${r.reason || ''} | ${r.dest || ''} | ${r.files == null ? '' : r.files} | ${human(r.bytes || 0)} |`),
    '', '## 复验', '', '执行后请跑 `verify`（企业注册 / 配图标签 / skill 名册，可选交付底账单测）。',
  ].join('\n');
  fs.writeFileSync(mdFile, md, 'utf8');
  console.log(`[apply] ok ${sum.ok}｜skip ${sum.skip}｜refused ${sum.refused}｜fail ${sum.fail}｜${human(freed)}`);
  console.log('[apply] 记录 ' + mdFile);
  return { code: sum.fail ? EXIT.RUN : EXIT.OK, results, logFile, mdFile, trashRoot, sum };
}

/* ------------------------------ restore ------------------------------ */

function cmdRestore(root, policy, opts) {
  if (!opts.log) { console.error('[restore] 需要 --log <apply.jsonl>'); return { code: EXIT.USAGE }; }
  const file = path.resolve(root, opts.log);
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { console.error('[restore] 日志读不了：' + e.message); return { code: EXIT.USAGE }; }
  const movable = lines.filter((r) => r.result === 'ok' && r.dest && (r.mode !== 'purge'));
  const only = opts.only ? lower(opts.only) : null;
  const act = movable.filter((r) => !only || lower(r.rel) === only || lower(r.rel).startsWith(only + '/'));
  console.log(`[restore] 日志 ${path.relative(root, file)}：可回搬 ${movable.length} 项，本次涉及 ${act.length} 项｜模式＝${opts.apply === true ? '执行' : 'dry-run'}`);
  let ok = 0, fail = 0;
  for (const r of act) {
    const dest = path.resolve(root, r.dest);
    const src = path.resolve(root, r.rel);
    if (!insideRoot(root, dest) || !insideRoot(root, src)) { console.log(`  ✋ ${r.rel} ← 越界，拒绝`); fail++; continue; }
    if (!fs.existsSync(dest)) { console.log(`  · ${r.rel} ← 回收位已不在：${r.dest}`); fail++; continue; }
    if (fs.existsSync(src)) { console.log(`  · ${r.rel} ← 原位已有同名件，不动`); fail++; continue; }
    if (opts.apply !== true) { console.log(`  → ${r.dest} ⇒ ${r.rel}（dry-run）`); ok++; continue; }
    try {
      fs.mkdirSync(path.dirname(src), { recursive: true });
      fs.renameSync(dest, src);
      console.log(fs.existsSync(src) && !fs.existsSync(dest) ? `  ✓ ${r.rel} 已回原位` : `  ✗ ${r.rel} 回搬复验失败`);
      if (fs.existsSync(src) && !fs.existsSync(dest)) ok++; else fail++;
    } catch (e) { console.log(`  ✗ ${r.rel} ${e.code || ''} ${String(e.message).slice(0, 80)}`); fail++; }
  }
  return { code: fail ? EXIT.RUN : EXIT.OK, ok, fail };
}

/* ------------------------------ verify ------------------------------ */

function cmdVerify(root, policy, opts) {
  const checks = (opts.checks ? opts.checks.split(',').map((s) => s.trim()).filter(Boolean) : (policy.verify.checks || []).slice());
  if (opts.withLedger && policy.verify.optional && policy.verify.optional.withLedger) checks.push(policy.verify.optional.withLedger);
  const node = process.execPath;
  const rows = [];
  let bad = 0;
  for (const c of checks) {
    const abs = path.join(root, c);
    let r;
    if (!fs.existsSync(abs)) { r = { name: path.basename(c), code: 2, out: '（脚本不存在）', warn: 0 }; }
    else {
      let out = '';
      try {
        out = cp.execFileSync(node, [abs], { cwd: root, encoding: 'utf8', timeout: 300000, maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) });
        r = { name: path.basename(c), code: 0 };
      } catch (e) { out = (e.stdout || '') + (e.stderr || ''); r = { name: path.basename(c), code: typeof e.status === 'number' ? e.status : 1 }; }
      const lines = out.split(/\r?\n/);
      r.tail = lines.filter((l) => l.trim()).slice(-2).join(' ⏎ ').slice(0, 200);
      r.warn = lines.filter((l) => /⚠|✗/.test(l)).length;
      r.yellow = r.code === 0 && r.warn > 0;
    }
    if (r.code !== 0) bad++;
    rows.push(r);
    const tag = r.code === 0 ? (r.yellow ? '⚠ 0' : '✓ 0') : '✗ ' + r.code;
    console.log(`  ${tag}  ${r.name}${r.tail ? '  ｜ ' + r.tail : ''}`);
  }
  const outDir = opts.out || path.join(root, policy.outputs.dir, isTs(new Date()));
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `verify-${isTs(new Date())}.json`);
  fs.writeFileSync(file, JSON.stringify({ kind: 'pc-maintenance-verify', at: new Date().toISOString(), root: path.resolve(root), rows }, null, 2), 'utf8');
  console.log(`[verify] ${rows.length - bad}/${rows.length} 退码为 0｜明细 ${file}`);
  return { code: bad ? EXIT.VERIFY : EXIT.OK, rows, file };
}

/* ------------------------------ CLI ------------------------------ */

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--purge') opts.purge = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--allow-tracked') opts.allowTracked = true;
    else if (a === '--allow-stale') opts.allowStale = true;
    else if (a === '--allow-any-root') opts.allowAnyRoot = true;
    else if (a === '--with-ledger') opts.withLedger = true;
    else if (a === '--no-refs') opts.refs = false;
    else if (a === '--no-tasks') opts.tasks = false;
    else if (a === '--no-dup') opts.dup = false;
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--json') opts.json = true;
    else if (a.startsWith('--')) {
      const key = a.slice(2);
      opts[key] = argv[i + 1]; i++;
      // 连字符选项同时存一份驼峰：`--max-depth` 只落 'max-depth' 的话，代码里读 opts.maxDepth 就是**静默失效**（1210 实测踩过）
      const camel = key.replace(/-([a-z])/g, (s, c) => c.toUpperCase());
      if (camel !== key && opts[camel] === undefined) opts[camel] = opts[key];
    }
    else opts._.push(a);
  }
  return opts;
}

const USAGE = [
  'pc-maintenance —— 扫描/计划/受控搬除/门禁复验（默认不删）',
  '',
  '  scan   [--root D] [--out D] [--max-depth N] [--no-refs] [--no-tasks] [--no-dup] [--json]',
  '  plan   [--scan file] [--scope safe|all] [--include g,g] [--exclude g,g] [--allow-stale] [--json]',
  '  apply  --apply --plan <plan.json> [--purge] [--force] [--allow-tracked]',
  '  restore --log <apply.jsonl> [--only <rel>] [--apply]',
  '  verify [--with-ledger] [--checks a.js,b.js]',
  '',
  '策略：publish-pipeline/config/maintenance-policy.json（keep/review/delete 规则都在这里）',
  '输出：临时文件/maintenance/<时间戳>/（scan 双份 JSON+MD、plan JSON、apply JSONL+MD、verify JSON）',
  '硬保命（改 JSON 也删不掉）：' + HARD_KEEP.join('、'),
  '退出码：0 通过 / 1 执行有失败 / 2 用法或前置拒绝 / 3 verify 有红',
].join('\n');

function main(argv) {
  const opts = parseArgs(argv);
  const cmd = opts._[0];
  if (!cmd || cmd === 'help' || opts.help) { console.log(USAGE); return { code: EXIT.OK }; }
  const root = path.resolve(opts.root || WS_DEFAULT);
  const policyFile = path.resolve(opts.policy || POLICY_DEFAULT);
  const policy = readPolicy(policyFile);
  if (policy.error) { console.error('[pc-maintenance] ' + policy.error); return { code: EXIT.USAGE }; }
  if (opts.out) opts.out = path.resolve(root, opts.out);
  const ar = assertRoot(root, policy, opts.allowAnyRoot || !['scan', 'plan', 'apply'].includes(cmd));
  if (ar.error) { console.error('[pc-maintenance] ' + ar.error); return { code: EXIT.USAGE }; }
  if (opts.maxDepth) policy.walk.maxDepth = Number(opts.maxDepth) || policy.walk.maxDepth;
  try {
    if (cmd === 'scan') return cmdScan(root, policy, opts);
    if (cmd === 'plan') return cmdPlan(root, policy, opts);
    if (cmd === 'apply') return cmdApply(root, policy, opts);
    if (cmd === 'restore') return cmdRestore(root, policy, opts);
    if (cmd === 'verify') return cmdVerify(root, policy, opts);
  } catch (e) {
    console.error('[pc-maintenance] 崩了：' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join(' ⏎ ') : e));
    return { code: EXIT.RUN };
  }
  console.error('[pc-maintenance] 未知子命令：' + cmd + '\n\n' + USAGE);
  return { code: EXIT.USAGE };
}

if (require.main === module) process.exit(main(process.argv.slice(2)).code);
module.exports = { main, parseArgs, readPolicy, globToRe, hit, isHardKeep, HARD_KEEP, classify, inspectTree, scanTree, gitFacts, gitOf, linkInfo, EXIT, WS_DEFAULT, POLICY_DEFAULT };
