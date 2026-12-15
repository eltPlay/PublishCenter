#!/usr/bin/env node
'use strict';
/*
 * test-pc-maintenance.js —— pc-maintenance.js 的回归测试（1210，纯临时夹具，不碰真工作空间）。
 *
 * 守的是这些判据（都是 1210 那轮手工清理里真踩过的形状）：
 *   ① 判定顺序＝硬保命 > keep > review > delete；`--scope all` 也删不掉 keep；
 *   ② 证据闸能红：缓存目录当天还在被写（FRESH）、里面混了非 .pyc（NOT-ONLY-*）、
 *      空目录没命中规则（NO-RULE）都不许进 safe；
 *   ③ junction/symlink 位＝只报不跟随（下钻会把盘外目录吸进扫描面）；
 *   ④ 重复件要 md5 相同才成组，且只报不删；归档/夹具树里的缓存被 review 根压住；
 *   ⑤ apply 必须 --apply + --plan；越界路径、硬保命、链接位一律 refused；
 *      计划后内容变了要 STALE 跳过；已跟踪文件默认不动；默认搬 _trash/ 且逐项复验，--purge 才真删；
 *   ⑥ restore 能从 _trash 原路搬回；verify 汇总退码能红。
 *   ⑦ 发货配置自检：策略文件解析得过、`runtime/tmp/check*` 这条规则**可达**（keep 里不能再写
 *      `runtime/**` 把它挡在门外）、duplicates.exclude 不能写 `runtime/**`（否则 1210 那对 onnx 配不成组）。
 * 用法：runtime\node\node.exe publish-pipeline\scripts\test-pc-maintenance.js
 * 退出码：0=全过 / 1=有 FAIL
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const TOOL = path.join(__dirname, 'pc-maintenance.js');
const SHIPPED_POLICY = path.join(__dirname, '..', 'config', 'maintenance-policy.json');

let pass = 0, fail = 0, skip = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  → ' + String(detail).slice(0, 300) : '')); }
}
function note(name) { skip++; console.log('  ··   ' + name); }

function run(args, cwdRoot) {
  const r = cp.spawnSync(process.execPath, [TOOL].concat(args), { encoding: 'utf8', cwd: cwdRoot || path.resolve(__dirname, '..', '..'), timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), stdout: r.stdout || '' };
}
function backdate(abs, hours) {
  const t = new Date(Date.now() - hours * 3600 * 1000);
  try { fs.utimesSync(abs, t, t); } catch (e) { }
}
function backdateTree(rel, root, hours) {
  const abs = path.join(root, rel);
  const walk = (d) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else backdate(p, hours); } };
  walk(abs); backdate(abs, hours);
}
const W = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, 'utf8'); return p; };
const WB = (p, buf) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); return p; };

const FIX_POLICY = {
  version: 1,
  walk: { maxDepth: 8, skip: ['node_modules', 'skipme'] },
  freshHours: 24,
  emptyPlaceholders: ['.gitkeep'],
  keep: [{ pattern: 'live/**', why: '夹具里的活位' }],
  review: [
    { pattern: 'archive_tree/_归档/**', beatsDelete: true, why: '归档留底' },
    { pattern: 'fixture_like/**', beatsDelete: true, why: '打包夹具' },
    { pattern: 'images/**', beatsDelete: false, why: '配图位' },
  ],
  delete: [
    { pattern: '**/__pycache__', kind: 'cache', reason: 'pyc 缓存', onlyExtensions: ['.pyc', '.pyo'], maxAgeHours: 24 },
    { pattern: '临时文件/_state_test_*', kind: 'testState', reason: '进度残位', onlyExtensions: ['.json'], maxAgeHours: 24 },
    { pattern: 'runtime/tmp/check*', kind: 'selfcheckFixture', reason: '自检夹具', requireEmpty: true },
  ],
  duplicates: { include: ['**/*.onnx', '**/*.zip'], exclude: [], minBytes: 1024, maxFileBytes: 10485760, maxHashBytes: 104857600, autoDelete: false },
  refs: { enabled: true, roots: ['docs'], extensions: ['.md'], maxFiles: 500, maxBytesPerFile: 1048576, maxTotalBytes: 8388608 },
  tasks: { enabled: false },
  outputs: { dir: '临时文件/maintenance' },
  apply: { trashDir: '_trash', allowTracked: false, requireWorkspaceMarkers: ['publish-pipeline'] },
  verify: { checks: [], optional: {} },
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-test-'));
let OUTSIDE = null;
try {
  /* ---------- 造夹具 ---------- */
  const R = tmp;
  W(path.join(R, 'publish-pipeline/README.md'), 'marker\n');
  W(path.join(R, '.agents/skills/x.md'), 'keep me\n');
  W(path.join(R, 'live/important.bin'), 'x');
  W(path.join(R, 'old_cache/__pycache__/a.pyc'), 'pyc');
  W(path.join(R, 'fresh_cache/__pycache__/b.pyc'), 'pyc');            // 现在写的 → FRESH
  W(path.join(R, 'dirty_cache/__pycache__/c.pyc'), 'pyc');
  W(path.join(R, 'dirty_cache/__pycache__/source.py'), 'print(1)');   // 混了 .py → NOT-ONLY
  for (const p of ['old_cache/__pycache__', 'dirty_cache/__pycache__']) backdateTree(p, R, 72);
  W(path.join(R, '临时文件/_state_test_9/progress.json'), '{}'); backdateTree('临时文件/_state_test_9', R, 72);
  fs.mkdirSync(path.join(R, 'empty_shell'), { recursive: true });
  fs.mkdirSync(path.join(R, 'images/自由鸟'), { recursive: true });    // 空 + review 根（不 beatsDelete，但没规则）→ review
  W(path.join(R, 'archive_tree/_归档/old/__pycache__/z.pyc'), 'pyc');
  W(path.join(R, 'fixture_like/repo/__pycache__/y.pyc'), 'pyc');
  for (const p of ['archive_tree/_归档/old/__pycache__', 'fixture_like/repo/__pycache__']) backdateTree(p, R, 72);
  fs.mkdirSync(path.join(R, 'runtime/tmp/check022/产物库'), { recursive: true });   // 只有空子目录 → 也算空 → safe
  fs.mkdirSync(path.join(R, 'empty_cache/__pycache__'), { recursive: true });       // 空缓存壳 → safe（1210 实测示例企业C那条就是这个形状）
  fs.mkdirSync(path.join(R, 'deepnest/l1/l2/l3/l4/__pycache__'), { recursive: true });   // 深位缓存：默认深度可见、--max-depth 4 看不见
  W(path.join(R, 'deepnest/l1/l2/l3/l4/__pycache__/d.pyc'), 'pyc');
  backdateTree('deepnest/l1/l2/l3/l4/__pycache__', R, 72);
  // 重复件：同尺寸同内容
  const blob = Buffer.alloc(2048, 7);
  WB(path.join(R, 'dup/models/face.onnx'), blob);
  WB(path.join(R, 'dup2/models/face_2023.onnx'), Buffer.alloc(2048, 7));
  backdateTree('dup', R, 72); backdateTree('dup2', R, 72);
  // 不同内容的同尺寸文件（不该成组）
  WB(path.join(R, 'noise/a.onnx'), Buffer.alloc(4096, 1));
  WB(path.join(R, 'noise/b.onnx'), Buffer.alloc(4096, 2));
  // junction：指向**夹具根之外**的目录（放根内就等于它本来就该被扫），内容里有个 __pycache__，验证「不跟随」
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pcm-out-'));
  OUTSIDE = outside;
  W(path.join(outside, 'inner/__pycache__/hidden.pyc'), 'pyc');
  backdateTree('inner/__pycache__', outside, 72);
  fs.symlinkSync(outside, path.join(R, 'linked_root'), 'junction');
  W(path.join(R, 'docs/note.md'), '本夹具引用 empty_shell 与 old_cache 两个名字\n');

  const base = ['--root', R, '--policy', path.join(tmp, 'policy.json')];
  fs.writeFileSync(path.join(tmp, 'policy.json'), JSON.stringify(FIX_POLICY, null, 2), 'utf8');

  /* ---------- ① scan ---------- */
  const s1 = run(base.concat(['scan', '--out', path.join(R, '临时文件/maintenance/run1'), '--quiet']));
  check('scan 退码 0', s1.code === 0, s1.out);
  if (s1.code !== 0) { console.log('[abort] scan 都没跑成，后面的断言没有意义：' + s1.out.slice(0, 500)); try { fs.rmSync(tmp, { recursive: true, force: true }); fs.rmSync(OUTSIDE, { recursive: true, force: true }); } catch (e) { } process.exit(1); }
  const scanFile = path.join(R, '临时文件/maintenance/run1', fs.readdirSync(path.join(R, '临时文件/maintenance/run1')).find((f) => f.endsWith('.json')));
  const rep = JSON.parse(fs.readFileSync(scanFile, 'utf8'));
  const mdFile = scanFile.replace(/\.json$/, '.md');
  check('scan 同时落 JSON 与 MD', fs.existsSync(scanFile) && fs.existsSync(mdFile), mdFile);
  const byRel = new Map(rep.items.map((i) => [i.rel, i]));
  check('旧缓存 → safe', (byRel.get('old_cache/__pycache__') || {}).decision === 'safe', JSON.stringify(byRel.get('old_cache/__pycache__') || {}));
  check('当天在写的缓存 → review(FRESH)', (byRel.get('fresh_cache/__pycache__') || {}).decision === 'review' && /FRESH/.test(((byRel.get('fresh_cache/__pycache__') || {}).gates || []).join(',')), JSON.stringify(byRel.get('fresh_cache/__pycache__') || {}));
  check('混了 .py 的缓存 → review(NOT-ONLY-PY)', (byRel.get('dirty_cache/__pycache__') || {}).decision === 'review' && ((byRel.get('dirty_cache/__pycache__') || {}).gates || []).some((g) => g.startsWith('NOT-ONLY')), JSON.stringify(byRel.get('dirty_cache/__pycache__') || {}));
  check('空目录无规则 → review(NO-RULE)', (byRel.get('empty_shell') || {}).decision === 'review' && byRel.get('empty_shell').reason === 'NO-RULE', JSON.stringify(byRel.get('empty_shell') || {}));
  check('旧 _state_test 残位 → safe', (byRel.get('临时文件/_state_test_9') || {}).decision === 'safe', JSON.stringify(byRel.get('临时文件/_state_test_9') || {}));
  check('只有空子目录的 check022 → safe（requireEmpty 认「整棵子树零文件」）', (byRel.get('runtime/tmp/check022') || {}).decision === 'safe', JSON.stringify(byRel.get('runtime/tmp/check022') || {}));
  check('空的 __pycache__ 壳（零文件）→ safe：没内容不等于没证据', (byRel.get('empty_cache/__pycache__') || {}).decision === 'safe', JSON.stringify(byRel.get('empty_cache/__pycache__') || {}));
  check('归档树里的缓存 → review（beatsDelete 压住规则）', (byRel.get('archive_tree/_归档/old/__pycache__') || {}).decision === 'review' && byRel.get('archive_tree/_归档/old/__pycache__').reason === 'REVIEW-ROOT', JSON.stringify(byRel.get('archive_tree/_归档/old/__pycache__') || {}));
  check('打包夹具树里的缓存 → review', (byRel.get('fixture_like/repo/__pycache__') || {}).decision === 'review', JSON.stringify(byRel.get('fixture_like/repo/__pycache__') || {}));
  check('keep 目录不进判定面（live/* 一条都没有）', !rep.items.some((i) => i.rel.startsWith('live')), rep.items.filter((i) => i.rel.startsWith('live')).length);
  check('硬保命 .agents 报 keep', (byRel.get('.agents') || {}).decision === 'keep' || rep.keepReport.some((k) => k.rel === '.agents' && k.present), JSON.stringify(byRel.get('.agents') || {}));
  const dup = rep.duplicates || [];
  check('重复件按 md5 成组（2048B 那对）', dup.length === 1 && dup[0].files.length === 2 && dup[0].md5.length === 32, JSON.stringify(dup));
  check('同尺寸不同内容不成组', !dup.some((g) => g.files.some((f) => f.startsWith('noise/'))), JSON.stringify(dup));
  const dupItems = rep.items.filter((i) => i.category === 'duplicate');
  check('重复件一律 review（只报不删）', dupItems.length === 2 && dupItems.every((i) => i.decision === 'review'), JSON.stringify(dupItems.map((i) => [i.rel, i.decision])));
  const lk = rep.items.find((i) => i.category === 'link');
  check('junction 位被记录为 link', !!lk && lk.rel === 'linked_root', JSON.stringify(lk || {}));
  check('不跟随 junction：目标里的 __pycache__ 不在条目里', !rep.items.some((i) => i.rel.startsWith('linked_root/')), rep.items.filter((i) => i.rel.startsWith('linked_root')).map((i) => i.rel));

  /* ---------- ② plan ---------- */
  const sDeep = run(base.concat(['scan', '--max-depth', '4', '--no-dup', '--out', path.join(R, '临时文件/maintenance/runShallow'), '--quiet']));
  const shallowJson = path.join(R, '临时文件/maintenance/runShallow', fs.readdirSync(path.join(R, '临时文件/maintenance/runShallow')).find((f) => f.endsWith('.json')));
  const shallowRep = JSON.parse(fs.readFileSync(shallowJson, 'utf8'));
  check('--max-depth 真的生效（浅扫看不到 deepnest 的缓存、默认深度能看到）',
    !shallowRep.items.some((i) => i.rel.startsWith('deepnest/')) && rep.items.some((i) => i.rel === 'deepnest/l1/l2/l3/l4/__pycache__'),
    '浅扫=' + shallowRep.items.filter((i) => i.rel.startsWith('deepnest/')).length + ' 条 / 默认=' + rep.items.filter((i) => i.rel.startsWith('deepnest/')).length + ' 条');
  check('深位缓存（默认深度内）判 safe', (byRel.get('deepnest/l1/l2/l3/l4/__pycache__') || {}).decision === 'safe', JSON.stringify(byRel.get('deepnest/l1/l2/l3/l4/__pycache__') || {}));
  const p1 = run(base.concat(['plan', '--scope', 'safe', '--scan', scanFile, '--out', path.join(R, '临时文件/maintenance/run1'), '--quiet']));
  check('plan(safe) 退码 0', p1.code === 0, p1.out);
  const planSafe = JSON.parse(fs.readFileSync(path.join(R, '临时文件/maintenance/run1', fs.readdirSync(path.join(R, '临时文件/maintenance/run1')).filter((f) => f.startsWith('plan-')).pop()), 'utf8'));
  const delSet = new Set(planSafe.entries.filter((e) => e.action === 'delete').map((e) => e.rel));
  check('plan(safe) 只把 safe 列入待删', delSet.has('old_cache/__pycache__') && !delSet.has('fresh_cache/__pycache__') && !delSet.has('empty_shell'), [...delSet]);
  check('plan 是 dry-run：没动磁盘', fs.existsSync(path.join(R, 'old_cache/__pycache__')) && !fs.existsSync(path.join(R, '_trash')), '');
  const p2 = run(base.concat(['plan', '--scope', 'all', '--scan', scanFile, '--out', path.join(R, '临时文件/maintenance/run2'), '--quiet']));
  const planAll = JSON.parse(fs.readFileSync(path.join(R, '临时文件/maintenance/run2', fs.readdirSync(path.join(R, '临时文件/maintenance/run2')).find((f) => f.startsWith('plan-'))), 'utf8'));
  const delAll = new Set(planAll.entries.filter((e) => e.action === 'delete').map((e) => e.rel));
  check('plan(all) 把 review 也列入（keep 仍不列）', delAll.has('fresh_cache/__pycache__') && delAll.has('empty_shell') && !delAll.has('linked_root') && ![...delAll].some((r) => r.startsWith('live') || r.startsWith('.agents')), [...delAll]);
  const p3 = run(base.concat(['plan', '--scope', 'safe', '--include', 'old_cache/**', '--scan', scanFile, '--out', path.join(R, '临时文件/maintenance/run3'), '--quiet']));
  const planInc = JSON.parse(fs.readFileSync(path.join(R, '临时文件/maintenance/run3', fs.readdirSync(path.join(R, '临时文件/maintenance/run3')).find((f) => f.startsWith('plan-'))), 'utf8'));
  check('--include 收窄到指定子树', planInc.entries.filter((e) => e.action === 'delete').every((e) => e.rel.startsWith('old_cache/')) && planInc.entries.some((e) => e.action === 'delete'), JSON.stringify(planInc.entries.filter((e) => e.action === 'delete').map((e) => e.rel)));
  const p4 = run(base.concat(['plan', '--scope', 'safe', '--exclude', 'runtime/**', '--scan', scanFile, '--out', path.join(R, '临时文件/maintenance/run4'), '--quiet']));
  const planExc = JSON.parse(fs.readFileSync(path.join(R, '临时文件/maintenance/run4', fs.readdirSync(path.join(R, '临时文件/maintenance/run4')).find((f) => f.startsWith('plan-'))), 'utf8'));
  check('--exclude 挡掉指定子树', !planExc.entries.some((e) => e.action === 'delete' && e.rel.startsWith('runtime/')), '');
  fs.writeFileSync(path.join(tmp, 'old-scan.json'), JSON.stringify(Object.assign({}, rep, { generatedAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString() })), 'utf8');
  const p5 = run(base.concat(['plan', '--scan', path.join(tmp, 'old-scan.json'), '--quiet']));
  check('48 小时前的扫描结果默认拒绝（要 --allow-stale）', p5.code === 2 && /拒绝/.test(p5.out), p5.out.slice(0, 200));

  /* ---------- ③ apply 前置与执行 ---------- */
  const a0 = run(base.concat(['plan', '--scope', 'safe', '--scan', scanFile, '--out', path.join(R, '临时文件/maintenance/runA'), '--quiet']));
  const planFile = path.join(R, '临时文件/maintenance/runA', fs.readdirSync(path.join(R, '临时文件/maintenance/runA')).find((f) => f.startsWith('plan-')));
  const a1 = run(base.concat(['apply', '--plan', planFile]));
  check('缺 --apply 一律不执行（退码 2）', a1.code === 2 && /--apply/.test(a1.out), a1.out.slice(0, 160));
  const a2 = run(base.concat(['apply', '--apply']));
  check('缺 --plan 一律不执行（退码 2）', a2.code === 2 && /--plan/.test(a2.out), a2.out.slice(0, 160));
  fs.writeFileSync(path.join(tmp, 'not-a-plan.json'), JSON.stringify({ kind: 'whatever', root: R }), 'utf8');
  const a3 = run(base.concat(['apply', '--apply', '--plan', path.join(tmp, 'not-a-plan.json')]));
  check('不是本工具的计划文件＝拒绝', a3.code === 2 && /拒绝/.test(a3.out), a3.out.slice(0, 160));
  fs.writeFileSync(path.join(tmp, 'other-root-plan.json'), JSON.stringify({ kind: 'pc-maintenance-plan', version: 1, root: 'C:\\SomeOther', entries: [] }), 'utf8');
  const a4 = run(base.concat(['apply', '--apply', '--plan', path.join(tmp, 'other-root-plan.json')]));
  check('计划里的 root 与当前 root 不符＝拒绝', a4.code === 2 && /root/.test(a4.out), a4.out.slice(0, 160));

  // 先做「内容变了 → STALE 跳过」的实测：在 safe 目录里塞一个文件
  W(path.join(R, 'dirty_by_hand/__pycache__/old.pyc'), 'pyc');
  backdateTree('dirty_by_hand/__pycache__', R, 72);
  const s2 = run(base.concat(['scan', '--out', path.join(R, '临时文件/maintenance/runS2'), '--quiet']));
  const scan2 = path.join(R, '临时文件/maintenance/runS2', fs.readdirSync(path.join(R, '临时文件/maintenance/runS2')).find((f) => f.endsWith('.json')));
  const pB = run(base.concat(['plan', '--scope', 'safe', '--scan', scan2, '--out', path.join(R, '临时文件/maintenance/runB'), '--quiet']));
  const planB = path.join(R, '临时文件/maintenance/runB', fs.readdirSync(path.join(R, '临时文件/maintenance/runB')).find((f) => f.startsWith('plan-')));
  W(path.join(R, 'dirty_by_hand/__pycache__/NEW.pyc'), 'grown');   // 计划之后又变了
  const a5 = run(base.concat(['apply', '--apply', '--plan', planB, '--out', path.join(R, '临时文件/maintenance/runB2')]));
  check('apply 退码 0（没有 fail）', a5.code === 0, a5.out);
  const trashRoot = path.join(R, '_trash');
  const listSafe = (d) => { try { return fs.readdirSync(d); } catch (e) { return []; } };
  const stampDir = listSafe(trashRoot)[0];
  const movedInto = stampDir ? listSafe(path.join(trashRoot, stampDir)).map(String) : [];
  check('默认搬进 _trash/<时间戳>/…（不是真删）', !!stampDir && movedInto.includes('old_cache'), JSON.stringify(movedInto.slice(0, 8)));
  check('搬移保留了相对路径（含中间层目录）', fs.existsSync(path.join(trashRoot, stampDir, 'old_cache', '__pycache__', 'a.pyc')), movedInto.slice(0, 10));
  check('源目录已不在', !fs.existsSync(path.join(R, 'old_cache/__pycache__')), '');
  check('fresh 缓存没被动（review 不在 safe 计划里）', fs.existsSync(path.join(R, 'fresh_cache/__pycache__/b.pyc')), '');
  check('junction 位与目标内容都没动', fs.existsSync(path.join(outside, 'inner/__pycache__/hidden.pyc')), '');
  check('硬保命与 keep 目录都没动', fs.existsSync(path.join(R, '.agents/skills/x.md')) && fs.existsSync(path.join(R, 'live/important.bin')), '');
  const logDir = path.join(R, '临时文件/maintenance/runB2');
  const logFile = path.join(logDir, fs.readdirSync(logDir).find((f) => f.endsWith('.jsonl')));
  const logs = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  check('JSONL 逐条留痕且有 dest 复验字段', logs.length > 0 && logs.every((l) => l.result && l.rel) && logs.filter((l) => l.result === 'ok').every((l) => l.dest && l.destFiles === l.files), JSON.stringify(logs.slice(0, 3)));
  const stale = logs.find((l) => l.rel === 'dirty_by_hand/__pycache__');
  check('计划后内容变过 → STALE 跳过（没删）', !!stale && stale.result === 'skip' && /STALE/.test(stale.reason) && fs.existsSync(path.join(R, 'dirty_by_hand/__pycache__/NEW.pyc')), JSON.stringify(stale));
  check('apply 同时写了 md 记录', fs.existsSync(path.join(logDir, fs.readdirSync(logDir).find((f) => f.endsWith('.md')))), '');

  // --force 让同一条执行掉
  const a6 = run(base.concat(['apply', '--apply', '--plan', planB, '--out', path.join(R, '临时文件/maintenance/runB3'), '--force']));
  check('--force 后 STALE 项被执行（搬进回收位）', fs.existsSync(path.join(R, 'dirty_by_hand/__pycache__')) === false && a6.code === 0, a6.out.slice(-300));

  /* ---------- ④ 越界/硬保命的伪造计划 ---------- */
  const forged = {
    kind: 'pc-maintenance-plan', version: 1, root: R, createdAt: new Date().toISOString(),
    entries: [
      { rel: '../../escape_me/x', action: 'delete', bytes: 1, files: 1 },
      { rel: '.agents/skills', action: 'delete', bytes: 8, files: 1 },
      { rel: 'live', action: 'delete', bytes: 1, files: 1 },
      { rel: 'linked_root', action: 'delete', bytes: 0, files: null },
      { rel: '临时文件/maintenance/run1', action: 'delete', bytes: 0, files: 1 },
      { rel: 'empty_shell', action: 'delete', bytes: 0, files: 0 },
    ],
  };
  W(path.join(R, '..', 'escape_me', 'x'), 'do not delete me');
  W(path.join(R, '_abs', 'y'), 'z');
  forged.entries.push({ rel: path.join(R, '_abs', 'y').replace(/\\/g, '/'), action: 'delete', bytes: 1, files: 1 });
  const forgedFile = path.join(tmp, 'forged-plan.json');
  fs.writeFileSync(forgedFile, JSON.stringify(forged), 'utf8');
  const a7 = run(base.concat(['apply', '--apply', '--plan', forgedFile, '--out', path.join(R, '临时文件/maintenance/runF')]));
  const flogs = fs.readFileSync(path.join(R, '临时文件/maintenance/runF', fs.readdirSync(path.join(R, '临时文件/maintenance/runF')).find((f) => f.endsWith('.jsonl'))), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const fBy = new Map(flogs.map((l) => [l.rel, l]));
  check('越界相对路径 refused（OUTSIDE-ROOT）', fBy.get('../../escape_me/x') && fBy.get('../../escape_me/x').result === 'refused' && fs.existsSync(path.join(R, '..', 'escape_me', 'x')), JSON.stringify(fBy.get('../../escape_me/x')));
  check('绝对路径条目 refused', String(fBy.get(path.join(R, '_abs', 'y').replace(/\\/g, '/')) && fBy.get(path.join(R, '_abs', 'y').replace(/\\/g, '/')).result) === 'refused' && fs.existsSync(path.join(R, '_abs', 'y')), JSON.stringify(fBy.get(path.join(R, '_abs', 'y'))));
  check('硬保命条目 refused（HARD-KEEP）', (fBy.get('.agents/skills') || {}).result === 'refused' && fs.existsSync(path.join(R, '.agents/skills/x.md')), JSON.stringify(fBy.get('.agents/skills')));
  check('keep 条目 refused', (fBy.get('live') || {}).result === 'refused' && fs.existsSync(path.join(R, 'live/important.bin')), JSON.stringify(fBy.get('live')));
  check('junction 条目 refused（不跟随链接删）', (fBy.get('linked_root') || {}).result === 'refused' && fs.existsSync(outside), JSON.stringify(fBy.get('linked_root')));
  check('本工具留痕位 refused（apply 不自搬审计）', (fBy.get('临时文件/maintenance/run1') || {}).result === 'refused' && fs.existsSync(path.join(R, '临时文件/maintenance/run1')), JSON.stringify(fBy.get('临时文件/maintenance/run1')));
  check('普通空目录仍被搬走', (fBy.get('empty_shell') || {}).result === 'ok' && !fs.existsSync(path.join(R, 'empty_shell')), JSON.stringify(fBy.get('empty_shell')));

  /* ---------- ⑤ restore 原路搬回 ---------- */
  const r1 = run(base.concat(['restore', '--log', logFile]));
  check('restore 默认 dry-run（只列不动）', r1.code === 0 && /dry-run/.test(r1.out) && !fs.existsSync(path.join(R, 'old_cache/__pycache__')), r1.out.slice(0, 200));
  const r2 = run(base.concat(['restore', '--log', logFile, '--apply']));
  check('restore --apply 把 _trash 里的件原路搬回', fs.existsSync(path.join(R, 'old_cache/__pycache__/a.pyc')) && r2.code === 0, r2.out.slice(-300));

  /* ---------- ⑥ --purge 真删 ---------- */
  W(path.join(R, 'purge_me/__pycache__/p.pyc'), 'pyc');
  backdateTree('purge_me/__pycache__', R, 72);
  run(base.concat(['scan', '--out', path.join(R, '临时文件/maintenance/runP'), '--quiet']));
  const scanP = path.join(R, '临时文件/maintenance/runP', fs.readdirSync(path.join(R, '临时文件/maintenance/runP')).find((f) => f.endsWith('.json')));
  run(base.concat(['plan', '--scope', 'safe', '--include', 'purge_me/**', '--scan', scanP, '--out', path.join(R, '临时文件/maintenance/runP2'), '--quiet']));
  const planP = path.join(R, '临时文件/maintenance/runP2', fs.readdirSync(path.join(R, '临时文件/maintenance/runP2')).find((f) => f.startsWith('plan-')));
  const before = fs.readdirSync(trashRoot).length;
  const a8 = run(base.concat(['apply', '--apply', '--plan', planP, '--purge', '--out', path.join(R, '临时文件/maintenance/runP3')]));
  check('--purge 真删且不再产生回收位', !fs.existsSync(path.join(R, 'purge_me/__pycache__')) && fs.readdirSync(trashRoot).length === before && a8.code === 0, a8.out.slice(-260));

  /* ---------- ⑦ verify 汇总能红 ---------- */
  const okCheck = W(path.join(R, 'chk-ok.js'), 'console.log("一切正常");\nprocess.exit(0);\n');
  const badCheck = W(path.join(R, 'chk-bad.js'), 'console.log("发现问题 ✗");\nprocess.exit(1);\n');
  const v1 = run(base.concat(['verify', '--checks', 'chk-ok.js']));
  check('verify 全过退码 0', v1.code === 0 && /1\/1/.test(v1.out), v1.out.slice(-200));
  const v2 = run(base.concat(['verify', '--checks', 'chk-ok.js,chk-bad.js']));
  check('verify 有红退码 3', v2.code === 3 && /1\/2/.test(v2.out), v2.out.slice(-260));

  /* ---------- ⑧ git 事实（有 git 才测，没 git 只提示不判负） ---------- */
  const gitBin = ['git', path.join(WS(), 'runtime', 'git', 'cmd', 'git.exe')].find((g) => cp.spawnSync(g, ['--version'], { encoding: 'utf8' }).status === 0);
  if (!gitBin) note('本机 PATH 里没有可用的 git，跳过 GIT-TRACKED 两条断言');
  else {
    const G = path.join(tmp, 'gitws');
    W(path.join(G, 'publish-pipeline/README.md'), 'm\n');
    W(path.join(G, 'app/__pycache__/tracked_me.pyc'), 'pyc');
    W(path.join(G, '.gitignore'), 'nothing\n');
    cp.spawnSync(gitBin, ['init', '-q'], { cwd: G });
    cp.spawnSync(gitBin, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '-f', 'app/__pycache__/tracked_me.pyc'], { cwd: G });
    cp.spawnSync(gitBin, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'fixture'], { cwd: G });
    const gp = path.join(tmp, 'gitpolicy.json');
    fs.writeFileSync(gp, JSON.stringify(Object.assign({}, FIX_POLICY, { duplicates: { include: [], exclude: [], minBytes: 1 << 30, maxFileBytes: 1 << 30, maxHashBytes: 0 }, refs: { enabled: false } })), 'utf8');
    const gb = ['--root', G, '--policy', gp];
    const gs = run(gb.concat(['scan', '--no-dup', '--out', path.join(G, '临时文件/maintenance/g1'), '--quiet']));
    const gscan = path.join(G, '临时文件/maintenance/g1', fs.readdirSync(path.join(G, '临时文件/maintenance/g1')).find((f) => f.endsWith('.json')));
    const grep = JSON.parse(fs.readFileSync(gscan, 'utf8'));
    const gItem = grep.items.find((i) => i.rel === 'app/__pycache__');
    check('已跟踪的缓存目录 → review(GIT-TRACKED)（不自动删版本库里的东西）', !!gItem && gItem.decision === 'review' && /GIT-TRACKED/.test((gItem.gates || []).join(',')), JSON.stringify(gItem));
    run(gb.concat(['plan', '--scope', 'all', '--scan', gscan, '--out', path.join(G, '临时文件/maintenance/g2'), '--quiet']));
    const gplan = path.join(G, '临时文件/maintenance/g2', fs.readdirSync(path.join(G, '临时文件/maintenance/g2')).find((f) => f.startsWith('plan-')));
    const ga = run(gb.concat(['apply', '--apply', '--plan', gplan, '--out', path.join(G, '临时文件/maintenance/g3')]));
    check('apply 默认不动已跟踪文件（GIT-TRACKED skip）', fs.existsSync(path.join(G, 'app/__pycache__/tracked_me.pyc')) && /GIT-TRACKED/.test(ga.out), ga.out.slice(-300));
    const ga2 = run(gb.concat(['apply', '--apply', '--plan', gplan, '--allow-tracked', '--out', path.join(G, '临时文件/maintenance/g4')]));
    check('--allow-tracked 才动（搬进回收位、原目录消失）', !fs.existsSync(path.join(G, 'app/__pycache__')) && ga2.code === 0, ga2.out.slice(-300));
  }

  /* ---------- ⑨ 发货配置自检 ---------- */
  const shipped = JSON.parse(fs.readFileSync(SHIPPED_POLICY, 'utf8'));
  const m = require('./pc-maintenance.js');
  const pol = m.readPolicy(SHIPPED_POLICY);
  check('随仓策略解析得过且规则齐（delete 规则 ≥5 条）', !pol.error && pol.delete.length >= 5, pol.error || pol.delete.length);
  const probes = ['runtime/tmp', 'runtime/tmp/check022', 'runtime/tmp/x/y'];
  const blocked = pol._compiled.keep.filter((k) => probes.some((p) => k.re.test(p)));
  check('`runtime/tmp/check*` 规则可达：keep 里没有 `runtime/**` 之类把它挡死', blocked.length === 0, JSON.stringify(blocked.map((b) => b.pattern)));
  check('duplicates.exclude 不含 `runtime/**`（否则 onnx 那对配不成组）', !(shipped.duplicates.exclude || []).includes('runtime/**'), JSON.stringify(shipped.duplicates.exclude));
  check('硬保命名单含用户 1210 点名的六类＋留痕位', ['.git', '.agents', '企业配图/示例企业A1', '企业配图/示例企业A4', 'publish-pipeline/auth-state/safety/claims', '临时文件/run-locks', '临时文件/auto-gate/_archive', '临时文件/maintenance', '_trash'].every((k) => m.HARD_KEEP.includes(k)), JSON.stringify(m.HARD_KEEP));
  check('glob 转换：`**/__pycache__` 命中多层、不误命中同名文件', m.globToRe('**/__pycache__').test('a/b/__pycache__') && m.globToRe('**/__pycache__').test('__pycache__') && !m.globToRe('**/__pycache__').test('a/__pycache__/b.pyc'), '');
  check('isHardKeep 认子路径', m.isHardKeep('.agents/skills/x') && m.isHardKeep('临时文件/run-locks/a/b') && !m.isHardKeep('临时文件/run-lockz'), '');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
  if (OUTSIDE) { try { fs.rmSync(OUTSIDE, { recursive: true, force: true }); } catch (e) { } }   // junction 目标单独清（在夹具根外）
}
function WS() { return path.resolve(__dirname, '..', '..'); }

console.log(`\n自测：${pass}/${pass + fail} 通过${skip ? `（${skip} 条因本机条件跳过）` : ''}`);
process.exit(fail ? 1 : 0);
