// lib/share-scope.js —— 「发往外部机的东西按企业裁剪」的唯一判定器（1111 用户定）
//
// 为什么要单独成模块：分发面原有三条车道（规则快车道 / specs / geo-1008），过去三条都是**一份名单发给所有机器**——
//   示例企业A机因此每天收示例企业D的任务书与示例企业D知识库正文，示例企业D机收示例企业A顺企矩阵任务书，所有机器收示例企业B口径册。
//   用户 1111 定：「以后发往外部机的不要发跟对应企业无关的东西」。「按企业裁」这件事一旦散在三个脚本里各写一份，
//   必然出现「车道 A 裁了、车道 B 没裁」的半裁剪状态（本仓治过的那类静默漂移），所以判定集中在这里，
//   三条车道都调同一个 `allowsFor(machine, rel)`。
//
// 判据数据：publish-pipeline/share-scope.json（rel/glob → "all" | 企业名数组）
// 机器↔企业：publish-pipeline/auth-manager/client-scope.json（不在这里抄第二遍）
//
// fail-closed：未打标 ⇒ 抛 SCOPE_UNTAGGED；未知机器 ⇒ 抛 UNKNOWN_MACHINE。
//   **不退回「全发」**——那个默认就是本次要治的毛病；调用方要放宽必须显式传 opts.allowUntagged。
//
// CLI：
//   node lib/share-scope.js --audit                       全表体检（漏标/未知企业⇒退 3），打印每条车道每台的机该拿几件
//   node lib/share-scope.js --machine yunyi --rel <rel>    单条判定，打印 ALLOW/REFUSE（退 0/3）
//   node lib/share-scope.js --machine yunyi --plan-rules   按 rules-bundle.json 出该机清单（JSON，供 publish_rules.ps1）
//   node lib/share-scope.js --machine yunyi --plan-specs   按 specs 车道（规范册+AGENTS+内容层）出清单（供 publish_specs.ps1）
//   node lib/share-scope.js --selftest                     夹具自证（正反两向都会红）
const fs = require('fs');
const path = require('path');
const { ws } = require('./wsroot');

const SCOPE_REL = ['publish-pipeline', 'share-scope.json'];
const CLIENT_SCOPE_REL = ['publish-pipeline', 'auth-manager', 'client-scope.json'];
const RULES_BUNDLE_REL = ['publish-pipeline', 'rules-bundle.json'];

function scopeError(code, msg, extra) {
  const e = new Error(msg);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

function readJson(relParts) {
  const p = path.join(ws(), ...relParts);
  if (!fs.existsSync(p)) throw scopeError('SCOPE_FILE_MISSING', '分发裁剪判据文件不存在：' + relParts.join('/'));
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
  catch (e) { throw scopeError('SCOPE_FILE_INVALID', relParts.join('/') + ' 不是合法 JSON：' + e.message); }
}

function owners(root) {
  const cfg = root || readJson(SCOPE_REL);
  if (!cfg || typeof cfg.owners !== 'object' || cfg.owners === null) {
    throw scopeError('SCOPE_FILE_INVALID', 'share-scope.json 缺 owners 段');
  }
  return cfg.owners;
}

// 精确键优先，其次按声明顺序取第一个命中的 glob（声明顺序可核、不靠猜）
function globToRe(g) {
  const esc = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp('^' + esc + '$');
}

function matchOwner(rel, map) {
  // 归一：反斜杠→正斜杠、剥 BOM（公司机 specs/manifest.txt 是 PS5 Set-Content 写的 UTF-8 **带 BOM**，
  // 首行 key 前面就多一个 \uFEFF——不剥的话第一条分发件永远判「未打标」，整条车道拒发）
  const k = String(rel).replace(/^\uFEFF/, '').replace(/\\/g, '/');
  if (Object.prototype.hasOwnProperty.call(map, k)) return { key: k, val: map[k], kind: 'exact' };
  for (const key of Object.keys(map)) {
    if (key.indexOf('*') < 0) continue;
    if (globToRe(key).test(k)) return { key, val: map[key], kind: 'glob' };
  }
  return null;
}

function ownerOf(rel, opts) {
  const o = opts || {};
  const map = ownersMapOf(o);
  const hit = matchOwner(rel, map);
  if (!hit) {
    if (o.allowUntagged) return { key: null, val: 'all', kind: 'untagged-allowed' };
    throw scopeError('SCOPE_UNTAGGED', '分发件没打企业标：' + rel, { rel });
  }
  return hit;
}

// opts.owners 显式给了就用（给了 null/非对象＝判坏，不回落正本——回落会把「名单被清空」读成「都放行」）
function ownersMapOf(o) {
  if (o && Object.prototype.hasOwnProperty.call(o, 'owners')) {
    const v = o.owners;
    if (!v || typeof v !== 'object') {
      throw scopeError('SCOPE_FILE_INVALID', 'owners 段缺失或不是对象（空名单不算「都放行」）');
    }
    return v;
  }
  return owners();
}

function machineEnterprises(opts) {
  const o = opts || {};
  const cs = o.clientScope || readJson(CLIENT_SCOPE_REL);
  const m = {};
  for (const k of Object.keys(cs)) {
    const v = cs[k];
    if (!v || typeof v !== 'object' || !v.machine || !v.enterprise) continue;
    (m[String(v.machine).toLowerCase()] = m[String(v.machine).toLowerCase()] || []).push(String(v.enterprise));
  }
  return m;
}

function enterprisesForMachine(machine, opts) {
  const o = opts || {};
  const map = o.machineEnterprises || machineEnterprises(o);
  const key = String(machine || '').toLowerCase();
  if (!key) throw scopeError('UNKNOWN_MACHINE', '机器名空，无法判定企业归属');
  if (!map[key]) throw scopeError('UNKNOWN_MACHINE', 'client-scope.json 里没有这台机：' + key, { machine: key });
  return map[key];
}

// 主判据：这台机能不能拿这件
function allowsFor(machine, rel, opts) {
  const o = opts || {};
  const hit = ownerOf(rel, o);
  if (hit.val === 'all') {
    return { ok: true, why: hit.kind === 'untagged-allowed' ? 'untagged-allowed' : 'all', key: hit.key, kind: hit.kind };
  }
  if (!Array.isArray(hit.val)) {
    throw scopeError('SCOPE_TAG_INVALID', rel + ' 的标既不是 "all" 也不是企业数组：' + JSON.stringify(hit.val));
  }
  const mine = enterprisesForMachine(machine, o);
  const ok = hit.val.some((e) => mine.indexOf(e) >= 0);
  return { ok, why: ok ? 'ent-match' : 'ent-mismatch', key: hit.key, kind: hit.kind, need: hit.val, mine };
}

function planFor(machine, rels, opts) {
  const o = opts || {};
  const keep = [], skip = [];
  for (const rel of rels) {
    const r = allowsFor(machine, rel, o);
    (r.ok ? keep : skip).push(rel);
  }
  return { machine, keep, skip };
}

// ---- 三条车道的分发件清单（都从正本现读，不抄第二份） ----
function rulesRels(opts) {
  const cfg = (opts && opts.rulesBundle) || readJson(RULES_BUNDLE_REL);
  return (Array.isArray(cfg.files) ? cfg.files : []).map((r) => String(r).replace(/\\/g, '/'));
}

// specs 车道＝规范/*.md ＋ AGENTS.md ＋ specs-bundle.json 的 contentPatterns 内容层
function specsRels(root) {
  const out = ['AGENTS.md'];
  const dir = path.join(ws(), '规范');
  try {
    for (const e of fs.readdirSync(dir)) if (e.endsWith('.md')) out.push('规范/' + e);
  } catch (e) { /* 目录读不到由调用方报错，这里不静默补 */ }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ws(), 'publish-pipeline', 'specs-bundle.json'), 'utf8'));
    for (const q of (Array.isArray(cfg.contentPatterns) ? cfg.contentPatterns : [])) {
      const raw = String(q).replace(/\\/g, '/').trim();
      if (raw) out.push(raw);
    }
  } catch (e) { /* specs-bundle 缺失由 publish_specs.ps1 报错，这里不补第二份名单 */ }
  return out;
}

// 企业名必须认得：出现在客户配置或 client-scope 里，纯内部名（无外部机）也算认得但提示
function knownEnterprises(opts) {
  const o = opts || {};
  const set = new Set();
  const cs = o.clientScope || readJson(CLIENT_SCOPE_REL);
  for (const k of Object.keys(cs)) if (cs[k] && cs[k].enterprise) set.add(String(cs[k].enterprise));
  const cdir = path.join(ws(), 'publish-pipeline', 'customers');
  try {
    for (const f of fs.readdirSync(cdir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(cdir, f), 'utf8'));
        if (j && j.enterprise) set.add(String(j.enterprise));
      } catch (e) { /* 单个客户文件坏由 customer-onboarding 报，这里不双写 */ }
    }
  } catch (e) { /* 目录缺失 ⇒ 只按 client-scope 判 */ }
  return set;
}

function audit(opts) {
  const o = opts || {};
  const map = ownersMapOf(o);
  const known = o.known || knownEnterprises(o);
  const machines = Object.keys(o.machineEnterprises || machineEnterprises(o));
  const rels = [].concat(rulesRels(o), specsRels(o));
  const problems = [];
  for (const rel of rels) {
    const hit = matchOwner(rel, map);
    if (!hit) { problems.push('未打标：' + rel); continue; }
    if (hit.val === 'all') continue;
    if (!Array.isArray(hit.val)) { problems.push('标格式非法：' + rel + ' = ' + JSON.stringify(hit.val)); continue; }
    for (const e of hit.val) if (!known.has(e)) problems.push('企业名谁都不认得：' + rel + ' ← ' + e);
  }
  // 打了标却没有任何分发件命中＝僵尸条目（裁剪名单漂旧的信号）
  for (const key of Object.keys(map)) {
    if (key.indexOf('*') >= 0) continue;
    if (rels.indexOf(key) < 0 && !rulesRels(o).some((r) => globToRe(key).test(r)) && !specsRels(o).some((r) => globToRe(key).test(r))) {
      // 允许：给尚未进车道但已声明归属的文件预留（只提示不判负）
    }
  }
  const perMachine = machines.map((m) => {
    const p = planFor(m, rels, { owners: map });
    return { machine: m, allow: p.keep.length, refuse: p.skip.length, skip: p.skip };
  });
  return { rels: rels.length, problems, perMachine };
}

// ---------------- 夹具自证 ----------------
function selftest() {
  const lines = [];
  const push = (name, ok, detail) => lines.push((ok ? '✅ ' : '❌ ') + name + (ok ? '' : '  ← ' + detail));
  const ownersFix = {
    'AGENTS.md': 'all',
    '规范/各平台写法规范.md': 'all',
    '规范/示例企业B-口径与官媒任务.md': ['示例企业B'],
    'publish-pipeline/cron/example_a-shunqi-matrix.prompt.txt': ['示例企业A'],
    'publish-pipeline/cron/ld-shunqi-daily.taskbook.md': ['示例企业D'],
    '知识库/示例企业D知识库/*': ['示例企业D'],
    '产物库/文档/示例企业D-*': ['示例企业D'],
  };
  const csFix = {
    longding: { machine: 'longding', enterprise: '示例企业D' },
    'yunyi-net': { machine: 'yunyi', enterprise: '示例企业A' },
  };
  const O = { owners: ownersFix, clientScope: csFix };
  push('通用件谁都能拿（AGENTS.md ⇒ 示例企业A机/示例企业D机都 ALLOW）',
    allowsFor('yunyi', 'AGENTS.md', O).ok && allowsFor('longding', 'AGENTS.md', O).ok);
  push('示例企业A专属件不给示例企业D机（矩阵任务书 ⇒ 示例企业D机 REFUSE）',
    allowsFor('yunyi', 'publish-pipeline/cron/example_a-shunqi-matrix.prompt.txt', O).ok
    && !allowsFor('longding', 'publish-pipeline/cron/example_a-shunqi-matrix.prompt.txt', O).ok);
  push('示例企业D专属件不给示例企业A机（任务书 ⇒ 示例企业A机 REFUSE）',
    allowsFor('longding', 'publish-pipeline/cron/ld-shunqi-daily.taskbook.md', O).ok
    && !allowsFor('yunyi', 'publish-pipeline/cron/ld-shunqi-daily.taskbook.md', O).ok);
  push('示例企业B口径册谁都不给（本机没有承接示例企业B的外部机 ⇒ 两台都 REFUSE）',
    !allowsFor('yunyi', '规范/示例企业B-口径与官媒任务.md', O).ok
    && !allowsFor('longding', '规范/示例企业B-口径与官媒任务.md', O).ok);
  push('glob 命中内容层（知识库/示例企业D… ⇒ 只给示例企业D机）',
    allowsFor('longding', '知识库/示例企业D知识库/02-企业AI知识库.md', O).ok
    && !allowsFor('yunyi', '知识库/示例企业D知识库/02-企业AI知识库.md', O).ok);
  let threw = '';
  try { allowsFor('yunyi', 'publish-pipeline/scripts/new-random.js', O); }
  catch (e) { threw = e.code || ''; }
  push('未打标＝抛 SCOPE_UNTAGGED（不静默放行）', threw === 'SCOPE_UNTAGGED', '实得 ' + (threw || '没抛错'));
  push('显式放宽才放行未打标（opts.allowUntagged ⇒ 且理由标 untagged-allowed）',
    allowsFor('yunyi', 'publish-pipeline/scripts/new-random.js', { ...O, allowUntagged: true }).why === 'untagged-allowed');
  let um = '';
  try { allowsFor('unknown-box', 'publish-pipeline/cron/example_a-shunqi-matrix.prompt.txt', O); }
  catch (e) { um = e.code || ''; }
  push('未知机器名碰到企业专属件＝抛 UNKNOWN_MACHINE（不猜归属）', um === 'UNKNOWN_MACHINE', '实得 ' + (um || '没抛错'));
  let bad = '';
  try { allowsFor('yunyi', '规范/各平台写法规范.md', { ...O, owners: { ...ownersFix, '规范/各平台写法规范.md': 'allx' } }); }
  catch (e) { bad = e.code || ''; }
  push('标既不是 all 也不是数组＝抛 SCOPE_TAG_INVALID', bad === 'SCOPE_TAG_INVALID', '实得 ' + (bad || '没抛错'));
  // BOM 归一：公司机 specs/manifest.txt 带 BOM，首行 key 前面多一个 \uFEFF——不剥就永远判「未打标」
  push('带 BOM 的 key 照样认（首条分发件不会因为 BOM 被拒发）',
    allowsFor('yunyi', '﻿规范/各平台写法规范.md', O).ok
    && !allowsFor('longding', '﻿publish-pipeline/cron/example_a-shunqi-matrix.prompt.txt', O).ok);
  const inv = (() => { try { ownerOf('x', { owners: null }); return ''; } catch (e) { return e.code || ''; } })();
  push('owners 段缺失＝抛 SCOPE_FILE_INVALID（空名单不算「都放行」）', inv === 'SCOPE_FILE_INVALID', '实得 ' + (inv || '没抛错'));
  return lines;
}

function main() {
  const argv = process.argv.slice(2);
  const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
  if (argv.includes('--selftest')) {
    const lines = selftest();
    const fails = lines.filter((l) => l.startsWith('❌'));
    process.stdout.write('\n' + lines.join('\n') + '\n合计 ' + (lines.length - fails.length) + ' 通过 / ' + fails.length + ' 失败\n');
    process.exit(fails.length ? 1 : 0);
  }
  if (argv.includes('--audit')) {
    const r = audit();
    const lines = [];
    lines.push('分发件 ' + r.rels + ' 条（规则快车道 ' + rulesRels().length + ' ＋ specs/内容层现算）');
    for (const p of r.perMachine) {
      lines.push('  机器 ' + p.machine + '：该拿 ' + p.allow + ' 件、按企业裁掉 ' + p.refuse + ' 件'
        + (p.skip.length ? '｜裁掉的：' + p.skip.join(' , ') : ''));
    }
    if (r.problems.length) {
      lines.push('❌ 判据问题 ' + r.problems.length + ' 条：');
      for (const p of r.problems) lines.push('   - ' + p);
    } else {
      lines.push('✅ 每条分发件都有企业标，且标里的企业名都认得');
    }
    process.stdout.write('\n' + lines.join('\n') + '\n');
    process.exit(r.problems.length ? 3 : 0);
  }
  const machine = arg('machine', '');
  if (argv.includes('--plan-rules')) {
    process.stdout.write(JSON.stringify(planFor(machine, rulesRels())) + '\n');
    return;
  }
  if (argv.includes('--plan-specs')) {
    process.stdout.write(JSON.stringify(planFor(machine, specsRels())) + '\n');
    return;
  }
  const rel = arg('rel', '');
  if (!machine || !rel) { process.stdout.write('用法见文件头注释\n'); process.exit(1); }
  const r = allowsFor(machine, rel);
  process.stdout.write((r.ok ? 'ALLOW ' : 'REFUSE ') + machine + ' ' + rel + ' [' + r.why + ' key=' + r.key + ']\n');
  process.exit(r.ok ? 0 : 3);
}

if (require.main === module) main();
module.exports = { allowsFor, ownerOf, owners, planFor, rulesRels, specsRels, audit, selftest, machineEnterprises, enterprisesForMachine, knownEnterprises };
