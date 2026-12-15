'use strict';
// test-daily-runner.js -- Phase 1 回归：确定性编排与看护的“能红/能绿”夹具。
// 不读写业务账本；只调用 selftest/plan/verify/run 与看护的只读模式。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { WS_ROOT } = require('../lib/wsroot');

const NODE = process.execPath;
const SCRIPT_DIR = path.join(WS_ROOT, 'publish-pipeline', 'scripts');
const RUNNER = path.join(SCRIPT_DIR, 'daily_runner.js');
const WATCH = path.join(SCRIPT_DIR, 'daily_run_watchdog.js');

function run(script, args) {
  const r = spawnSync(NODE, [script].concat(args), {
    cwd: WS_ROOT, encoding: 'utf8', timeout: 120000,
    env: Object.assign({}, process.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }),
  });
  return { code: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}
function jsonOf(r) {
  const s = r.stdout.trim();
  const i = s.indexOf('{');
  if (i < 0) throw new Error('no JSON in stdout: ' + s.slice(0, 200));
  return JSON.parse(s.slice(i));
}

const cases = [];
function chk(name, ok, extra) { cases.push({ name, ok: !!ok, extra }); }

// 1) 纯函数自测
const self = run(RUNNER, ['selftest']);
chk('daily_runner selftest 9/9', self.code === 0 && /9\/9/.test(self.stdout), self.stdout + self.stderr);

// 2) 计划完整性：引用的脚本/细则文件必须真实存在
let planObj = null;
try { planObj = require('./daily_runner').loadPlan(); } catch (e) { /* 下面会判红 */ }
chk('daily-plan.json 可加载', !!planObj, 'loadPlan failed');
if (planObj) {
  const missing = [];
  for (const s of planObj.sections) {
    if (s.detailDoc && fs.existsSync(path.join(WS_ROOT, s.detailDoc)) === false) missing.push(s.id + ':detailDoc=' + s.detailDoc);
    for (const c of s.commands || []) {
      const first = (c.args || [])[0];
      if (!first || first.includes('<')) continue;
      if (!/\.(js|py)$/.test(first)) continue;
      if (!fs.existsSync(path.join(WS_ROOT, first))) missing.push(s.id + ':cmd=' + first);
    }
  }
  chk('计划引用的脚本/细则文件都存在', missing.length === 0, missing.join('; '));
}

// 3) 计划可解析、节数稳定、篇数来自机器正本
const plan = run(RUNNER, ['plan', '--date', '2026-12-02', '--json']);
const pj = (() => { try { return jsonOf(plan); } catch (e) { return null; } })();
chk('plan --json 退出 0', plan.code === 0, plan.stderr);
chk('plan 有 20 节', pj && pj.sections && pj.sections.length === 20, pj && pj.sections && pj.sections.length);
const draftSpec = pj && pj.sections.find((s) => s.id === 'sys.draft_spec');
chk('1202 成稿规格统一预检已入计划（公司机承接企业）',
  draftSpec && draftSpec.kind === 'gate' && /prepublish_draft_spec\.js/.test(String(draftSpec.detailDoc || '')),
  JSON.stringify(draftSpec && { kind: draftSpec.kind, detailDoc: draftSpec.detailDoc }));
const create = pj && pj.sections.find((s) => s.id === 'yunyi.create');
chk('示例企业A创作期望 17 篇', create && create.expected.count === 17, create && create.expected);
const geo = pj && pj.sections.find((s) => s.id === 'yunyi.geo');
chk('示例企业A GEO 期望来自 media-plan（5）', geo && geo.expected.count === 5 && /media-plan/.test(String(geo.expected.source)), geo && geo.expected);
const special = pj && pj.sections.find((s) => s.id === 'yunyi.geo_special');
chk('专项节存在且当天计划可解析（10）', special && special.expected.count === 10, special && special.expected);
const chunzi = pj && pj.sections.find((s) => s.id === 'chunzi.geo');
chk('示例企业B为 external 且期望来自 media-plan', chunzi && chunzi.kind === 'external' && chunzi.expected.count === 40, chunzi && chunzi.status);

// 3) 周末冻结：不判发布缺失
const weekend = run(WATCH, ['--date', '2099-01-03', '--mode', 'morning', '--dry-run', '--json']);
const wj = (() => { try { return jsonOf(weekend); } catch (e) { return null; } })();
chk('周末看护 OK（frozen）', weekend.code === 0 && wj && wj.status === 'OK' && wj.frozen === true, weekend.stdout + weekend.stderr);

// 4) 无数据工作日：必须判红，且指出没有启动信号
const red = run(WATCH, ['--date', '2099-01-01', '--mode', 'evening', '--dry-run', '--json']);
const rj = (() => { try { return jsonOf(red); } catch (e) { return null; } })();
chk('无数据工作日看护 RED', red.code === 2 && rj && rj.status === 'RED', red.stdout.slice(0, 300) + red.stderr);
chk('RED 明确“没有启动信号”', rj && rj.reds && rj.reds.some((x) => x.includes('没有任何启动信号')), rj && rj.reds);

// 5) Phase 1 拒绝 live
const live = run(RUNNER, ['run', '--date', '2026-12-02', '--allow-live']);
chk('run --allow-live 必须拒绝', live.code === 2 && /PHASE1_LIVE_DISABLED/.test(live.stderr), live.stderr);

// 6) shadow：按日期 upsert（同一天两次只留一条），MISMATCH 要说清差在哪节
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-ledger-'));
const tmpLedger = path.join(tmpDir, 'shadow-ledger.json');
try {
  const s1 = run(RUNNER, ['shadow', '--date', '2099-01-02', '--no-gates', '--ledger', tmpLedger, '--baseline', '--json']);
  const s2 = run(RUNNER, ['shadow', '--date', '2099-01-02', '--no-gates', '--ledger', tmpLedger, '--json']);
  const lj = JSON.parse(fs.readFileSync(tmpLedger, 'utf8'));
  const sj = (() => { try { return jsonOf(s1); } catch (e) { return null; } })();
  chk('shadow 首次写账本', s1.code === 1 && fs.existsSync(tmpLedger), s1.stdout.slice(0, 200) + s1.stderr);
  chk('shadow 同日 upsert 不重复追加', lj.days.length === 1, 'days=' + lj.days.length);
  chk('shadow baseline 保留', lj.days[0].baseline === true, JSON.stringify(lj.days[0].baseline));
  chk('shadow MISMATCH 带节与差值', sj && sj.verdict === 'MISMATCH' && sj.mismatches.length > 0 && sj.mismatches[0].id, sj && sj.mismatches && sj.mismatches[0]);
  chk('shadow 第二次运行仍退出 1', s2.code === 1, 'code=' + s2.code);
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
}

// 6b) 示例企业E GEO 月台账「## 日期 + 表格」计数
const mdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-md-'));
try {
  const md = path.join(mdDir, 'ledger.md');
  fs.writeFileSync(md, '## 2026-12-03\n\n| # | 标题 | 单号 |\n|---|---|---|\n| 1 | A | NM1 |\n\n后台 article_id=1\n', 'utf8');
  const n = require('./daily_runner').countSectionRows(md, '2026-12-03');
  chk('月台账日期节表格计数=1', n === 1, 'got ' + n);
} finally {
  try { fs.rmSync(mdDir, { recursive: true, force: true }); } catch (_) {}
}

// 6c) 授权偏离：只调整对账期望，不改变其他日期
{
  const { resolveExpect } = require('./daily_runner');
  const devSection = { id: 'dev.section', expect: { count: 5, unit: '单' } };
  const devPlan = { authorizedDeviations: [{ date: '2026-12-04', section: 'dev.section', delta: 1, reason: 'R' }] };
  const hit = resolveExpect(devSection, { date: '2026-12-04', plan: devPlan });
  const miss = resolveExpect(devSection, { date: '2026-12-05', plan: devPlan });
  chk('授权偏离 +1 调整期望并带原因', hit.count === 6 && hit.deviations && hit.deviations[0].reason === 'R', JSON.stringify(hit));
  chk('非当日不应用授权偏离', miss.count === 5 && !miss.deviations, JSON.stringify(miss));
}

// 6d) 门禁豁免：按 date+section(+cmd) 匹配，不跨日期、不误伤其他门禁
{
  const { gateWaiverFor } = require('./daily_runner');
  const wp = { gateWaivers: [{ date: '2026-12-04', section: 'sys.draft_spec', cmd: 'prepublish_draft_spec', reason: 'R' }] };
  chk('门禁豁免匹配同节同日', gateWaiverFor(wp, '2026-12-04', 'sys.draft_spec', 'node prepublish_draft_spec.js --enforce').length === 1);
  chk('门禁豁免不跨日期', gateWaiverFor(wp, '2026-12-05', 'sys.draft_spec', 'prepublish_draft_spec').length === 0);
  chk('门禁豁免 cmd 不匹配不生效', gateWaiverFor(wp, '2026-12-04', 'sys.draft_spec', 'other').length === 0);
}

// 6e) 批次计数：canonical -all、跨批次 itemId 去重、mmdd/yymmdd 路径兼容
{
  const { countYunyiCreate, countMinxuanSelfmedia, countUniqueBatchItems } = require('./daily_runner');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-count-'));
  const write = (name, items) => fs.writeFileSync(path.join(dir, name), JSON.stringify(items), 'utf8');
  const ids = (prefix, n) => Array.from({ length: n }, (_, i) => ({ id: prefix + (i + 1), title: prefix + (i + 1) }));
  const ctxOf = (date) => ({
    date,
    yyyymmdd: date.replace(/-/g, ''),
    mmdd: date.slice(5, 7) + date.slice(8, 10),
    yymmdd: date.slice(2, 4) + date.slice(5, 7) + date.slice(8, 10),
    inputDir: dir,
  });
  try {
    // 1207：-all 是正本，拆分批次（rest/weixin/zhihu-last）不得相加成 36
    write('example_a-20261207-all.json', ids('y1207-', 17));
    write('example_a-1207-rest.json', ids('y1207-', 12));
    write('example_a-1207-weixin.json', ids('y1207-', 5));
    write('example_a-1207-zhihu-last.json', ids('y1207-', 1));
    const y1207 = countYunyiCreate(ctxOf('2026-12-07'));
    chk('yunyi.create 1207 优先 -all 且为 17', y1207.count === 17, JSON.stringify(y1207));

    // 1209：无 -all，main+weixin+zhihu2 按 itemId 去重合并为 17
    write('example_a-1209-main.json', ids('y1209-', 11));
    write('example_a-1209-weixin.json', ids('y1209-', 5).map((x, i) => Object.assign({}, x, { id: 'y1209-' + (i + 12) })));
    write('example_a-zhihu2-20261209.json', [{ id: 'y1209-17', title: 'y1209-17' }]);
    const y1209 = countYunyiCreate(ctxOf('2026-12-09'));
    chk('yunyi.create 1209 合并别名批次去重为 17', y1209.count === 17, JSON.stringify(y1209));

    const dupA = path.join(dir, 'dup-a.json');
    const dupB = path.join(dir, 'dup-b.json');
    fs.writeFileSync(dupA, JSON.stringify([{ id: 'a' }, { id: 'b' }]), 'utf8');
    fs.writeFileSync(dupB, JSON.stringify([{ id: 'b' }, { id: 'c' }]), 'utf8');
    const dup = countUniqueBatchItems([dupA, dupB]);
    chk('跨批次 itemId 去重（a/b/c -> 3）', dup.count === 3, JSON.stringify(dup));

    // 1207：mmdd 路径
    write('example_e-sm-1207-baijiahao.json', ids('m1207-b-', 2));
    write('example_e-sm-1207-sohu.json', ids('m1207-s-', 2));
    write('example_e-sm-1207-zhihu.json', ids('m1207-z-', 2));
    chk('minxuan.selfmedia 1207 mmdd 路径 = 6', countMinxuanSelfmedia(ctxOf('2026-12-07')).count === 6);

    // 1208：zhihu + sm 前缀 zhihu2
    write('example_e-sm-1208-baijiahao.json', ids('m1208-b-', 2));
    write('example_e-sm-1208-sohu.json', ids('m1208-s-', 2));
    write('example_e-sm-1208-zhihu.json', ids('m1208-z-', 1));
    write('example_e-sm-1208-zhihu2.json', ids('m1208-z2-', 1));
    chk('minxuan.selfmedia 1208 zhihu+zhihu2 = 6', countMinxuanSelfmedia(ctxOf('2026-12-08')).count === 6);

    // 1209：yymmdd + zhihu-all
    write('example_e-sm-261209-baijiahao.json', ids('m1209-b-', 2));
    write('example_e-sm-261209-sohu.json', ids('m1209-s-', 2));
    write('example_e-sm-261209-zhihu-all.json', ids('m1209-z-', 2));
    chk('minxuan.selfmedia 1209 yymmdd + zhihu-all = 6', countMinxuanSelfmedia(ctxOf('2026-12-09')).count === 6);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

// 7) retry：只挑未 done/retry/failed/needs-login，默认 dry-run，--write 才落盘
const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-retry-'));
try {
  const batchFile = path.join(retryDir, 'batch.json');
  const progFile = path.join(retryDir, 'progress.json');
  const outFile = path.join(retryDir, 'out.json');
  fs.writeFileSync(batchFile, JSON.stringify([
    { id: 'a', enterprise: 'E', platforms: ['p1', 'p2'], title: 'A' },
    { id: 'b', enterprise: 'E', platforms: ['p1'], title: 'B' },
    { id: 'c', enterprise: 'E', platforms: ['p1'], title: 'C' },
    { id: 'd', enterprise: 'E', platforms: ['p1'], title: 'D' },
  ]), 'utf8');
  fs.writeFileSync(progFile, JSON.stringify({
    'E:a:p1': { status: 'done' }, 'E:a:p2': { status: 'retry' },
    'E:b:p1': { status: 'blocked' }, 'E:c:p1': { status: 'failed' },
  }), 'utf8');
  const dry = run(RUNNER, ['retry', '--date', '2026-12-02', '--batch', batchFile, '--progress', progFile, '--out', outFile, '--json']);
  const dj = (() => { try { return jsonOf(dry); } catch (e) { return null; } })();
  chk('retry 默认 dry-run 不写文件', dry.code === 0 && !fs.existsSync(outFile) && dj && dj.dryRun === true, dry.stdout.slice(0, 200) + dry.stderr);
  chk('retry 只挑未 done/blocked（未尝试也纳入）', dj && dj.stats.retry === 3 && dj.stats.skipDone === 1 && dj.stats.skipBlocked === 1, dj && dj.stats);
  const wr = run(RUNNER, ['retry', '--date', '2026-12-02', '--batch', batchFile, '--progress', progFile, '--out', outFile, '--write', '--json']);
  const wj = (() => { try { return jsonOf(wr); } catch (e) { return null; } })();
  const outItems = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : null;
  chk('retry --write 写出小批次', wr.code === 0 && Array.isArray(outItems) && outItems.length === 3, wr.stdout.slice(0, 200) + wr.stderr);
  chk('retry 输出按 item×platform 去重', outItems && outItems[0].id === 'a' && outItems[0].platforms.length === 1, outItems && outItems[0]);
  const wr2 = run(RUNNER, ['retry', '--date', '2026-12-02', '--batch', batchFile, '--progress', progFile, '--out', outFile, '--write', '--json']);
  const out2 = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  chk('retry 重跑仍只 3 条（幂等）', wr2.code === 0 && out2.length === 3, 'len=' + out2.length);
} finally {
  try { fs.rmSync(retryDir, { recursive: true, force: true }); } catch (_) {}
}

// 8) report：一份报告只输出 failures，不写影子账本
const shadowFile = path.join(WS_ROOT, 'publish-pipeline', 'out', 'daily-runner', 'shadow-ledger.json');
const beforeMtime = fs.existsSync(shadowFile) ? fs.statSync(shadowFile).mtimeMs : 0;
const rep = run(RUNNER, ['report', '--date', '2026-12-02', '--no-gates', '--json']);
const rj2 = (() => { try { return jsonOf(rep); } catch (e) { return null; } })();
chk('report 输出 verdict/mismatches', rep.code === 0 && rj2 && rj2.verdict === 'OK' && Array.isArray(rj2.mismatches), rep.stdout.slice(0, 200) + rep.stderr);
chk('report 不写影子账本', fs.existsSync(shadowFile) ? fs.statSync(shadowFile).mtimeMs === beforeMtime : true, 'shadow mtime changed');

// 9) adopt-check：5 个全 OK 才 READY；有 MISMATCH 就 NOT-READY
const adoptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-adopt-'));
try {
  const dates = ['2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09'];
  const ledgerFile = path.join(adoptDir, 'shadow-ledger.json');
  const mk = (bad) => ({ schema: 1, days: [{ date: '2026-12-02', verdict: 'OK', baseline: true }].concat(dates.map((d, i) => ({ date: d, verdict: bad && i === 2 ? 'MISMATCH' : 'OK', baseline: false }))) });
  fs.writeFileSync(ledgerFile, JSON.stringify(mk(false)), 'utf8');
  const a1 = run(RUNNER, ['adopt-check', '--ledger', ledgerFile, '--dates', dates.join(','), '--min-days', '5', '--json']);
  const a1j = (() => { try { return jsonOf(a1); } catch (e) { return null; } })();
  chk('adopt-check 5 日全 OK + baseline -> READY', a1.code === 0 && a1j && a1j.ready === true && a1j.baselineOk === true, a1.stdout + a1.stderr);
  const a1b = run(RUNNER, ['adopt-check', '--ledger', ledgerFile, '--dates', '2026-12-03,2026-12-04', '--min-days', '2', '--json']);
  const a1bj = (() => { try { return jsonOf(a1b); } catch (e) { return null; } })();
  chk('adopt-check --min-days 2 两日 GREEN', a1b.code === 0 && a1bj && a1bj.green === true && a1bj.rows.length === 2, a1b.stdout + a1b.stderr);
  fs.writeFileSync(ledgerFile, JSON.stringify(mk(true)), 'utf8');
  const a2 = run(RUNNER, ['adopt-check', '--ledger', ledgerFile, '--dates', dates.join(','), '--json']);
  const a2j = (() => { try { return jsonOf(a2); } catch (e) { return null; } })();
  chk('adopt-check 有 MISMATCH -> NOT-READY', a2.code === 1 && a2j && a2j.ready === false, a2.stdout + a2.stderr);
} finally {
  try { fs.rmSync(adoptDir, { recursive: true, force: true }); } catch (_) {}
}

// 10) 薄 handoff 开关的只读检查
const sw = run(SCRIPT_DIR + '/switch_daily_prompt.js', ['--check']);
const swj = (() => { try { return jsonOf(sw); } catch (e) { return null; } })();
chk('switch_daily_prompt --check 通过', sw.code === 0 && swj && swj.ok === true && swj.dbIdenticalTarget === true, sw.stdout + sw.stderr);
chk('薄 handoff < 8192B', swj && swj.rows && swj.rows[0].bytes < 8192, swj && swj.rows && swj.rows[0]);
const compact = run(RUNNER, ['plan', '--date', '2026-12-03', '--handoff', '--compact']);
chk('运行时 compact handoff < 8192B', compact.code === 0 && Buffer.byteLength(compact.stdout, 'utf8') < 8192, 'bytes=' + Buffer.byteLength(compact.stdout, 'utf8'));

// 10b) switch 在 DB 副本上演练：apply -> check(allIdentical) -> rollback(old)
const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-db-'));
try {
  const dbPath = path.join(dbDir, 'workbuddy.db');
  const target = path.join(dbDir, 'export.txt');
  const backupDir = path.join(dbDir, 'backup');
  const thinPath = path.join(WS_ROOT, 'publish-pipeline', 'cron', 'daily-handoff.prompt.txt');
  const thin = fs.readFileSync(thinPath, 'utf8');
  const old = 'OLD ACTIVE PROMPT\n';
  fs.writeFileSync(target, old, 'utf8');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE automations (id TEXT PRIMARY KEY, prompt TEXT, updated_at TEXT)');
  db.prepare('INSERT INTO automations (id,prompt,updated_at) VALUES (?,?,?)').run('9796c9b8-eec1-4c5b-bcb9-a4122daf716e', old, '2026-12-03T00:00:00Z');
  db.close();
  const apply = run(SCRIPT_DIR + '/switch_daily_prompt.js', ['--apply', '--source', thinPath, '--target', target, '--db', dbPath, '--backup-dir', backupDir]);
  const readDb = () => { const d = new DatabaseSync(dbPath, { readOnly: true }); const r = d.prepare('SELECT prompt FROM automations WHERE id=?').get('9796c9b8-eec1-4c5b-bcb9-a4122daf716e'); d.close(); return r.prompt; };
  chk('switch apply 写 DB+导出件', apply.code === 0 && readDb() === thin && fs.readFileSync(target, 'utf8') === thin, apply.stdout + apply.stderr);
  const chk2 = run(SCRIPT_DIR + '/switch_daily_prompt.js', ['--check', '--source', thinPath, '--target', target, '--db', dbPath, '--backup-dir', backupDir]);
  const chk2j = (() => { try { return jsonOf(chk2); } catch (e) { return null; } })();
  chk('switch check 三者 IDENTICAL', chk2.code === 0 && chk2j && chk2j.applied === true && chk2j.allIdentical === true, chk2.stdout + chk2.stderr);
  const rb = run(SCRIPT_DIR + '/switch_daily_prompt.js', ['--rollback', '--source', thinPath, '--target', target, '--db', dbPath, '--backup-dir', backupDir]);
  chk('switch rollback 恢复旧 prompt', rb.code === 0 && readDb() === old && fs.readFileSync(target, 'utf8') === old, rb.stdout + rb.stderr);
} finally {
  try { fs.rmSync(dbDir, { recursive: true, force: true }); } catch (_) {}
}

// 11) gates --no-exec 只打印、不执行
const gates = run(RUNNER, ['gates', '--date', '2026-12-02', '--no-exec', '--json']);
const gj = (() => { try { return jsonOf(gates); } catch (e) { return null; } })();
chk('gates --no-exec 退出 0', gates.code === 0, gates.stderr);
chk('gates --no-exec 全部是 printed', gj && gj.results && gj.results.every((r) => r.printed || r.skipped), gj && gj.results && gj.results.length);

let bad = 0;
for (const c of cases) {
  console.log((c.ok ? '[OK]   ' : '[FAIL] ') + c.name + (c.ok ? '' : '  ' + (c.extra || '')));
  if (!c.ok) bad++;
}
console.log(`\ntest-daily-runner: ${cases.length - bad}/${cases.length} 通过`);
process.exit(bad ? 1 : 0);