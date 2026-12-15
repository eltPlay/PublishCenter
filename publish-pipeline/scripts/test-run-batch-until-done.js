#!/usr/bin/env node
// test-run-batch-until-done.js —— 把 run_batch_until_done.js 的每个出口都逼出来（1101 立）。
//
// 为什么必须写：这个循环替 agent 做「再跑一轮」的决定，而它的 bug 形态是**重复发布**（撤不回）
// 或**假完成**（写 DONE 其实没发）。两类都不能靠人读日志发现。
// 做法：假工作空间 + 假引擎（由本夹具生成，按 FAKE_MODE 改 progress.json）+ 断言最后一行与退出码。
// 真引擎一行都不跑，所以本夹具不会发布任何东西。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-run-batch-until-done.js
// 退出码：0 全过｜1 有失败
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'run_batch_until_done.js');
const NODE = process.execPath;
const BATCH = 'ld-test-sq';

let pass = 0;
let fail = 0;
const failures = [];
function chk(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? '  :: ' + extra : '')); }
}

// ── 假引擎：按 FAKE_MODE 改 progress.json。它自己算待投件用的也是「item.platforms × progress」，
//    与真引擎同形（但不复制 state.js，免得夹具跟着正本一起错）。
const FAKE_ENGINE = `
'use strict';
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const file = argv.find((a) => a.endsWith('.json') && !a.startsWith('--'));
const mode = process.env.FAKE_MODE || 'one-per-round';
if (mode === 'fail-fast') { console.error('fake engine FATAL'); process.exit(1); }
const root = path.dirname(path.dirname(path.dirname(file)));
const pp = path.join(root, 'publish-pipeline');
const pf = path.join(pp, 'progress.json');
let prog = {};
try { prog = JSON.parse(fs.readFileSync(pf, 'utf8')); } catch (e) { prog = {}; }
const items = JSON.parse(fs.readFileSync(file, 'utf8'));
const maxIdx = argv.indexOf('--max-items');
const maxItems = maxIdx >= 0 ? Number(argv[maxIdx + 1]) : 0;
let acted = 0;
for (const it of items) {
  const plats = Array.isArray(it.platforms) ? it.platforms : [it.platform];
  for (const p of plats) {
    if (mode !== 'nothing' && maxItems > 0 && acted >= maxItems) break;
    const k = it.enterprise + ':' + it.id + ':' + p;
    const cur = (prog[k] && prog[k].status) || 'new';
    if (cur === 'done' || cur === 'blocked') continue;
    if (mode === 'needs-login') prog[k] = { status: 'needs-login', err: '未授权' };
    else if (mode !== 'nothing') prog[k] = { status: 'done', url: 'https://example.invalid/' + it.id };
    acted++;
  }
}
fs.mkdirSync(pp, { recursive: true });
fs.writeFileSync(pf, JSON.stringify(prog, null, 1), 'utf8');
process.exit(0);
`;

const ENGINE = path.join(os.tmpdir(), 'fake-batch-engine-1101.js');
fs.writeFileSync(ENGINE, FAKE_ENGINE, 'utf8');

// ── 假工作空间
const roots = [];
function mkws(o) {
  const opt = o || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbu-'));
  roots.push(root);
  const pp = path.join(root, 'publish-pipeline');
  fs.mkdirSync(path.join(pp, 'input'), { recursive: true });
  fs.mkdirSync(path.join(root, '临时文件'), { recursive: true });
  fs.writeFileSync(path.join(pp, 'config.json'), JSON.stringify(opt.cfg || { platforms: {} }), 'utf8');
  if (opt.items) fs.writeFileSync(path.join(pp, 'input', BATCH + '.json'), JSON.stringify(opt.items), 'utf8');
  if (opt.batches) for (const [n, v] of Object.entries(opt.batches)) {
    fs.writeFileSync(path.join(pp, 'input', n + '.json'), typeof v === 'string' ? v : JSON.stringify(v), 'utf8');
  }
  if (opt.progress) fs.writeFileSync(path.join(pp, 'progress.json'), typeof opt.progress === 'string' ? opt.progress : JSON.stringify(opt.progress), 'utf8');
  return root;
}

function run(root, extra, mode) {
  const e = extra || {};
  const args = [SCRIPT, '--root', root, '--engine', ENGINE];
  for (const a of e.args || []) args.push(a);
  const r = spawnSync(NODE, args, {
    encoding: 'utf8',
    timeout: 120000,
    env: Object.assign({}, process.env, { FAKE_MODE: mode || 'one-per-round' }),
  });
  const lines = String(r.stdout || '').split(/\r?\n/).filter(Boolean);
  return { code: r.status, out: lines[lines.length - 1] || '', lines, err: String(r.stderr || '').trim() };
}
function expect(name, r, prefix, code) {
  const ok = r.out.startsWith(prefix) && r.code === code;
  chk(name, ok, `期望 ${prefix} exit=${code}，实得 "${r.out}" exit=${r.code}${r.err ? ' stderr=' + r.err.slice(0, 120) : ''}`);
}

// 一个 item = 一个「企业×平台」投件单元；多平台 item 会展开成多件（与引擎同形）
const ITEM = (id, plats) => ({ id, title: 't-' + id, enterprise: '示例企业D', platforms: plats || ['shunqi'] });

try {
  console.log('run_batch_until_done 分支夹具：');

  // 1 本来就没活（全部 done）
  {
    const root = mkws({
      items: [ITEM('a'), ITEM('b')],
      progress: { '示例企业D:a:shunqi': { status: 'done' }, '示例企业D:b:shunqi': { status: 'done' } },
    });
    expect('DONE nothing-left（全 done ⇒ 不进循环、不白跑一轮）', run(root, { args: ['--batch', BATCH] }), 'DONE nothing-left done=2/2 SKIPPED-BLOCKED=0 NEEDS-CHECK=0 rounds=0', 0);
  }

  // 2 两轮跑完；多平台 item 展开成两个单元
  {
    const root = mkws({ items: [ITEM('a'), ITEM('b', ['sohu', 'zhihu'])] });
    const r = run(root, { args: ['--batch', BATCH, '--max-items', '1'] });
    expect('DONE done=3/3 rounds=3（多平台 item 展开成多件）', r, 'DONE done=3/3 SKIPPED-BLOCKED=0 NEEDS-CHECK=0 rounds=3', 0);
    chk('真跑了两轮以上（有逐轮进度行，不是直接喊 DONE）',
      r.lines.filter((l) => /^\[round \d+\] pending \d+->\d+/.test(l)).length >= 2, r.lines.join(' | ').slice(0, 200));
  }

  // 3 零进度 ⇒ 收工，不许"再试一次看看"
  {
    const root = mkws({ items: [ITEM('a')] });
    const r = run(root, { args: ['--batch', BATCH] }, 'nothing');
    expect('STOP:stalled pending=1 rounds=2（连续 --max-stalls 轮零进度就停）', r, 'STOP:stalled pending=1 rounds=2', 1);
    chk('stalled 行点名列出了卡住的件与状态', /stuck=.*a@shunqi:(new|needs-login)/.test(r.out), r.out);
  }

  // 4 轮数封顶：还剩活也要停，交下一哨
  {
    const root = mkws({ items: [ITEM('a'), ITEM('b'), ITEM('c'), ITEM('d'), ITEM('e')] });
    expect('STOP:rounds-exhausted pending=3 rounds=2（到上限就收工留断点）',
      run(root, { args: ['--batch', BATCH, '--max-items', '1', '--max-rounds', '2'] }), 'STOP:rounds-exhausted pending=3 rounds=2', 1);
  }

  // 5 引擎崩了 ⇒ ERROR，不是"今天没活"
  {
    const root = mkws({ items: [ITEM('a')] });
    expect('ERROR:engine-exit=1（引擎 FATAL 不许当完成）',
      run(root, { args: ['--batch', BATCH] }, 'fail-fast'), 'ERROR:engine-exit=1', 2);
  }

  // 6 批次缺失
  {
    const root = mkws({});
    expect('ERROR:batch-missing', run(root, { args: ['--batch', BATCH] }), 'ERROR:batch-missing', 2);
  }

  // 7 批次不是数组
  {
    const root = mkws({ batches: { [BATCH]: '{"foo":1}' } });
    expect('ERROR:batch-not-array（顶层既不是数组也没有 items 数组）',
      run(root, { args: ['--batch', BATCH] }), 'ERROR:batch-not-array', 2);
  }

  // 8 blocked 是终态还是待投，取决于 config 的 noRepublishBlocked（判据正本＝pace）
  {
    const prog = { '示例企业D:a:shunqi': { status: 'blocked', err: '验证码' } };
    const rootA = mkws({ items: [ITEM('a')], progress: prog, cfg: { platforms: { shunqi: { noRepublishBlocked: true } } } });
    expect('DONE nothing-left + SKIPPED-BLOCKED=1（平台打了 noRepublishBlocked ⇒ blocked 不重投，但要计数）',
      run(rootA, { args: ['--batch', BATCH] }), 'DONE nothing-left done=0/1 SKIPPED-BLOCKED=1 NEEDS-CHECK=0 rounds=0', 0);
    const rootB = mkws({ items: [ITEM('a')], progress: prog, cfg: { platforms: { shunqi: {} } } });
    expect('STOP:stalled status=blocked:1（没打标记的平台，blocked 仍算待投、会进循环）',
      run(rootB, { args: ['--batch', BATCH] }, 'nothing'), 'STOP:stalled pending=1 rounds=2 status=blocked:1', 1);
  }

  // 8b 1102 A3：单篇硬超时（可能已提交）⇒ NEEDS-CHECK，不自动重投、也不许静默消失
  {
    const prog = { '示例企业D:a:shunqi': { status: 'blocked', err: 'ITEM_TIMEOUT', timeout: true } };
    const root = mkws({ items: [ITEM('a')], progress: prog, cfg: { platforms: { shunqi: { noRepublishBlocked: true } } } });
    expect('DONE + NEEDS-CHECK=1（超时类不静默跳过，交人工核对）',
      run(root, { args: ['--batch', BATCH] }), 'DONE nothing-left done=0/1 SKIPPED-BLOCKED=0 NEEDS-CHECK=1 rounds=0', 0);
  }

  // 8c 1102 A3：排队超时（根本没提交）⇒ 留在待投里重试，不许被 blocked 规则吃掉
  {
    const prog = { '示例企业D:a:shunqi': { status: 'blocked', err: '排队超时', noSubmit: true } };
    const root = mkws({ items: [ITEM('a')], progress: prog, cfg: { platforms: { shunqi: { noRepublishBlocked: true } } } });
    expect('STOP:stalled pending=1 status=blocked:1（noSubmit 可安全重投）',
      run(root, { args: ['--batch', BATCH] }, 'nothing'), 'STOP:stalled pending=1 rounds=2 status=blocked:1', 1);
  }

  // 8d 1102 A1：草稿 done 不挡正式发布（本脚本固定调 --publish）
  {
    const prog = { '示例企业D:a:shunqi': { status: 'done', mode: 'draft' } };
    const root = mkws({ items: [ITEM('a')], progress: prog, cfg: { platforms: { shunqi: {} } } });
    expect('STOP:stalled status=draft-done:1（草稿不算完成，必须留在待投里）',
      run(root, { args: ['--batch', BATCH] }, 'nothing'), 'STOP:stalled pending=1 rounds=2 status=draft-done:1', 1);
    const root2 = mkws({ items: [ITEM('a')], progress: prog, cfg: { platforms: { shunqi: { noRepublishBlocked: true } } } });
    expect('草稿 done 也不受 noRepublishBlocked 影响（它不是 blocked）',
      run(root2, { args: ['--batch', BATCH] }, 'nothing'), 'STOP:stalled pending=1 rounds=2 status=draft-done:1', 1);
  }

  // 9 progress 坏了 ⇒ ERROR（当空账本＝整批重复对外发布）
  {
    const root = mkws({ items: [ITEM('a')], progress: '{坏的 json' });
    expect('ERROR:progress-unreadable（坏账本绝不当没发过）',
      run(root, { args: ['--batch', BATCH] }), 'ERROR:progress-unreadable', 2);
  }

  // 10 --dry 只报不跑
  {
    const root = mkws({ items: [ITEM('a')] });
    expect('DRY would-run（不调用引擎）', run(root, { args: ['--batch', BATCH, '--dry'] }, 'fail-fast'), 'DRY would-run rounds=1 pending=1', 0);
  }

  // 11 参数缺失
  {
    const root = mkws({});
    expect('ERROR:bad-args（没给 --batch）', run(root, {}), 'ERROR:bad-args', 2);
  }

  // 12 截止时间到 ⇒ STOP:deadline（0 分钟＝只算一次待投件就收工）
  {
    const root = mkws({ items: [ITEM('a')] });
    expect('STOP:deadline pending=1 rounds=0（到点收工，留断点给下一哨）',
      run(root, { args: ['--batch', BATCH, '--deadline-min', '0'] }), 'STOP:deadline pending=1 rounds=0', 1);
  }

  // 13 needs-login 不是零进度禅位：一轮把 new 变 needs-login 会"减少"待投吗？不会（仍待投），
  //    所以它必须落进 stalled 并把原因写出来 —— 否则人会以为在发。
  {
    const root = mkws({ items: [ITEM('a'), ITEM('b')] });
    const r = run(root, { args: ['--batch', BATCH] }, 'needs-login');
    expect('STOP:stalled status=needs-login:2（登录态失效要点名，不许静默空转）', r, 'STOP:stalled pending=2 rounds=2 status=needs-login:2', 1);
  }
} finally {
  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }); } catch (e) {} }
  try { fs.unlinkSync(ENGINE); } catch (e) {}
}

console.log(`\nrun_batch_until_done 夹具：${pass}/${pass + fail} 通过`);
if (fail) { console.log('失败：' + failures.join('；')); process.exit(1); }
process.exit(0);
