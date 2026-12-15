#!/usr/bin/env node
// test-preflight.js —— 把 preflight.js 的每个出口都逼出来跑一遍（1101 立）。
//
// 为什么必须写：仓里 0920 起就有一条定论——「只输出提示、永不判负」的校验脚本等于没验，
// 而预检脚本bug的后果是**整个班静默不跑**，直到有人问「今天怎么没发」。所以每个出口
// （RUN / STOP:xxx / ERROR:xxx）都要有一份能证明它会红的夹具。
// 做法同 .workbuddy/skills/prove-check-branches-with-fake-home：造假工作空间 + 跑真脚本 + 断言首段与退出码。
//
// 用法：runtime\node\node.exe publish-pipeline\scripts\test-preflight.js
// 退出码：0 全过｜1 有失败
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HERE = __dirname;
const PREFLIGHT = path.join(__dirname, 'preflight.js');
const NODE = process.execPath;

let pass = 0;
let fail = 0;
const failures = [];
function chk(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; failures.push(name); console.log('  ❌ ' + name + (extra ? '  :: ' + extra : '')); }
}

function localToday(d) {
  const x = d || new Date();
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
}
const TODAY = localToday();
const MMDD = TODAY.slice(5, 7) + TODAY.slice(8, 10);

// ── 假工作空间 ────────────────────────────────────────────────
function mkws(o) {
  const opt = o || {};
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
  const PP = path.join(root, 'publish-pipeline');
  for (const d of ['auth-state/locks', 'auth-manager/auth-state', 'input', 'cron']) fs.mkdirSync(path.join(PP, d), { recursive: true });
  fs.mkdirSync(path.join(root, '临时文件'), { recursive: true });
  if (opt.profiles !== false) fs.mkdirSync(path.join(PP, 'profiles'), { recursive: true });
  if (opt.entList) fs.writeFileSync(path.join(PP, 'auth-manager', 'enterprises.json'), JSON.stringify({ list: opt.entList }), 'utf8');
  if (opt.aliases) fs.writeFileSync(path.join(PP, 'auth-manager', 'enterprise-aliases.json'), JSON.stringify({ accounts: opt.aliases }), 'utf8');
  if (opt.registry) for (const [k, v] of Object.entries(opt.registry)) {
    fs.writeFileSync(path.join(PP, 'auth-manager', 'auth-state', k + '.json'), JSON.stringify(v), 'utf8');
  }
  if (opt.skipDay) fs.writeFileSync(path.join(PP, 'skip-days.json'), JSON.stringify({ skips: [{ date: TODAY, scope: opt.skipDay, ...(opt.skipTask ? { task: opt.skipTask } : {}), reason: '夹具' }] }), 'utf8');
  if (opt.done) fs.writeFileSync(path.join(PP, 'daily-run-log.json'), JSON.stringify({ runs: [{ date: TODAY, customer: opt.done, status: 'complete', at: 'x', note: '夹具' }] }), 'utf8');
  if (opt.batches) for (const [name, n] of Object.entries(opt.batches)) {
    fs.writeFileSync(path.join(PP, 'input', name + '.json'), JSON.stringify(Array.from({ length: n }, (_, i) => ({ id: i }))), 'utf8');
  }
  if (opt.lock) fs.writeFileSync(
    path.join(PP, 'auth-state', 'locks', opt.lock + '.lock'),
    JSON.stringify({ ent: opt.lock.split('__')[0], platform: opt.lock.split('__')[1], pid: process.pid, at: Date.now(), beat: Date.now() }),
    'utf8'
  );
  if (opt.staleLock) fs.writeFileSync(
    path.join(PP, 'auth-state', 'locks', opt.staleLock + '.lock'),
    JSON.stringify({ ent: opt.staleLock.split('__')[0], platform: opt.staleLock.split('__')[1], pid: 999999, at: Date.now() - 3600e3, beat: Date.now() - 3600e3 }),
    'utf8'
  );
  if (opt.target) fs.writeFileSync(path.join(PP, 'cron', 'example_a-shunqi-daily-target.json'), JSON.stringify({ schema: 1, accounts: opt.target }, null, 1), 'utf8');
  if (opt.skipAccounts) for (const a of opt.skipAccounts) fs.writeFileSync(path.join(root, '临时文件', 'skip-' + a + '.txt'), 'x', 'utf8');
  return root;
}

const FUTURE = Date.now() + 10 * 3600e3;
const PAST = Date.now() - 3600e3;
const OK4 = { status: 'authorized', sessionExpiresAt: FUTURE };

function run(profile, extra) {
  const e = extra || {};
  const args = [PREFLIGHT, '--profile', profile, '--date', e.date || TODAY, '--root', e.root, '--dry'];
  for (const a of e.args || []) args.push(a);
  const r = spawnSync(NODE, args, {
    encoding: 'utf8',
    timeout: 60000,
    env: Object.assign({}, process.env, { WB_MACHINE_ROLE: e.role || 'client' }),
  });
  const out = String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  return { code: r.status, out, err: String(r.stderr || '').trim(), all: r.stdout };
}
function expect(name, r, prefix, code) {
  chk(name, r.out.startsWith(prefix) && r.code === code,
    `期望 ${prefix} exit=${code}，实得 "${r.out}" exit=${r.code}${r.err ? ' stderr=' + r.err.slice(0, 120) : ''}`);
}

function cleanup(roots) { for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }); } catch (e) {} } }

const roots = [];
try {
  console.log('preflight 分支夹具：');

  // 1 role
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    expect('STOP:role-company（公司机不得跑客户班）', run('ld-publish', { root, role: 'company' }), 'STOP:role-company', 1);
  }
  // 2 坏日期
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    expect('ERROR:bad-date（2026-02-30 这种日历上不存在的日期）', run('ld-publish', { root, date: '2026-02-30' }), 'ERROR:bad-date', 2);
  }
  // 3 跳过日
  {
    const root = mkws({ profiles: true, skipDay: '示例企业D' });
    roots.push(root);
    expect('STOP:skip-day', run('ld-publish', { root }), 'STOP:skip-day', 1);
    expect('STOP:skip-day（旧格式无 task 也停创作班）', run('ld-create', { root }), 'STOP:skip-day', 1);
  }
  // 3b task=publish：只停发布班，创作班照跑（1120）
  {
    const root = mkws({ profiles: true, skipDay: '示例企业D', skipTask: 'publish' });
    roots.push(root);
    expect('STOP:skip-day（task=publish 停发布班）', run('ld-publish', { root }), 'STOP:skip-day', 1);
    expect('RUN ready=sq:missing,sh:missing（task=publish 不停创作班）', run('ld-create', { root }), 'RUN ready=sq:missing,sh:missing', 0);
  }
  // 3c task=create：只停创作班
  {
    const root = mkws({ profiles: true, skipDay: '示例企业D', skipTask: 'create' });
    roots.push(root);
    expect('STOP:skip-day（task=create 停创作班）', run('ld-create', { root }), 'STOP:skip-day', 1);
    expect('RUN sq=create sh=create（task=create 不停发布班）', run('ld-publish', { root, args: ['--task-state', 'idle'] }), 'RUN sq=create sh=create', 0);
  }
  // 4 已完成
  {
    const root = mkws({ profiles: true, done: '示例企业D' });
    roots.push(root);
    expect('STOP:already-complete', run('ld-publish', { root }), 'STOP:already-complete', 1);
  }
  // 5 创作班幂等
  {
    const root = mkws({ profiles: true, batches: { ['ld-' + MMDD + '-sq']: 30, ['ld-' + MMDD + '-sh']: 8 } });
    roots.push(root);
    expect('STOP:batch-exists（创作班：两批都齐就不要再写）', run('ld-create', { root }), 'STOP:batch-exists', 1);
  }
  // 6 创作班要写
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    expect('RUN ready=sq:missing,sh:missing（创作班：两批都缺，都要写）', run('ld-create', { root }), 'RUN ready=sq:missing,sh:missing', 0);
  }
  // 7 创作班还在跑
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    expect('STOP:create-inprogress（发布班让路给还没收工的创作班）',
      run('ld-publish', { root, args: ['--task-state', 'running'] }), 'STOP:create-inprogress', 1);
  }
  // 8 创作班状态读不出
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    expect('ERROR:create-task-unreadable（探测返回不认识的值，不许当 idle）',
      run('ld-publish', { root, args: ['--task-state', 'bogus'] }), 'ERROR:create-task-unreadable', 2);
  }
  // 9 有班在发
  {
    const root = mkws({ profiles: true, batches: { ['ld-' + MMDD + '-sq']: 30, ['ld-' + MMDD + '-sh']: 8 }, lock: '示例企业D__shunqi' });
    roots.push(root);
    expect('STOP:busy（活锁在场就让路）', run('ld-publish', { root, args: ['--task-state', 'idle'] }), 'STOP:busy', 1);
  }
  // 10 profiles 目录缺失 = 判据读不到（fail-closed）
  {
    const root = mkws({ profiles: false, batches: { ['ld-' + MMDD + '-sq']: 30, ['ld-' + MMDD + '-sh']: 8 } });
    roots.push(root);
    expect('ERROR:profiles-dir-missing（读不到心跳面就 fail-closed，不当成空闲）',
      run('ld-publish', { root, args: ['--task-state', 'idle'] }), 'ERROR:profiles-dir-missing', 2);
  }
  // 11 正常开跑
  {
    const root = mkws({
      profiles: true,
      batches: { ['ld-' + MMDD + '-sq']: 30, ['ld-' + MMDD + '-sh']: 8 },
      registry: { 示例企业D: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE }, baijiahao: OK4, sohu: OK4, zhihu: OK4, weixin: OK4 } },
    });
    roots.push(root);
    expect('RUN sq=publish sh=publish（全绿）', run('ld-publish', { root, args: ['--task-state', 'idle'] }), 'RUN sq=publish sh=publish', 0);
  }
  // 12 顺企登录态不足 = 只停该线
  {
    const root = mkws({
      profiles: true,
      batches: { ['ld-' + MMDD + '-sq']: 30, ['ld-' + MMDD + '-sh']: 8 },
      registry: { 示例企业D: { shunqi: { status: 'authorized', sessionExpiresAt: PAST }, baijiahao: OK4, sohu: OK4, zhihu: OK4, weixin: OK4 } },
    });
    roots.push(root);
    expect('RUN sq=stop:auth sh=publish（一线死不影响另一线）',
      run('ld-publish', { root, args: ['--task-state', 'idle'] }), 'RUN sq=stop:auth sh=publish', 0);
  }
  // 13 两线都停
  {
    const dead = { status: 'authorized', noCredential: true };
    const root = mkws({
      profiles: true,
      batches: { ['ld-' + MMDD + '-sq']: 30, ['ld-' + MMDD + '-sh']: 8 },
      registry: { 示例企业D: { shunqi: { status: 'authorized', sessionExpiresAt: PAST }, baijiahao: dead, sohu: dead, zhihu: dead, weixin: dead } },
    });
    roots.push(root);
    expect('STOP:all-lines-stopped（两线都没登录态才是整班停）',
      run('ld-publish', { root, args: ['--task-state', 'idle'] }), 'STOP:all-lines-stopped', 1);
  }
  // 13b 1117 搜狐试跑窗当日作废：门回＝8 后 sh 批长度＝7 不再放行、回补创作（7 与 6 同判）
  {
    const root = mkws({
      profiles: true,
      batches: { ['ld-' + MMDD + '-sq']: 30, ['ld-' + MMDD + '-sh']: 7 },
      registry: { 示例企业D: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE }, baijiahao: OK4, sohu: OK4, zhihu: OK4, weixin: OK4 } },
    });
    roots.push(root);
    expect('RUN sq=publish sh=create（1117 订正后 sh=7 不放行）', run('ld-publish', { root, args: ['--task-state', 'idle'] }), 'RUN sq=publish sh=create', 0);
    const root6 = mkws({
      profiles: true,
      batches: { ['ld-' + MMDD + '-sq']: 30, ['ld-' + MMDD + '-sh']: 6 },
      registry: { 示例企业D: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE }, baijiahao: OK4, sohu: OK4, zhihu: OK4, weixin: OK4 } },
    });
    roots.push(root6);
    expect('RUN sq=publish sh=create（长度 6 不放行，回补创作）', run('ld-publish', { root: root6, args: ['--task-state', 'idle'] }), 'RUN sq=publish sh=create', 0);
  }
  // 14 示例企业A正常（1102 I4：示例企业A2 在目标表里 paused:true ⇒ 不算可跑账号，但要单独计数）
  {
    const root = mkws({
      profiles: true,
      entList: ['示例企业A', '示例企业A1', '示例企业A2', '示例企业A3', '示例企业A4'],
      aliases: {
        示例企业A1: { of: '示例企业A', platforms: ['shunqi'] }, 示例企业A2: { of: '示例企业A', platforms: ['shunqi'] },
        示例企业A3: { of: '示例企业A', platforms: ['shunqi'] }, 示例企业A4: { of: '示例企业A', platforms: ['shunqi'] },
      },
      target: {
        示例企业A: { product: 16, news: 9 }, 示例企业A1: { product: 76, news: 39 },
        示例企业A2: { product: 16, news: 9, paused: true }, 示例企业A3: { product: 2, news: 1 }, 示例企业A4: { product: 76, news: 39 },
      },
      registry: {
        示例企业A: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
        示例企业A1: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
        示例企业A2: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
        示例企业A3: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
        示例企业A4: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
      },
    });
    roots.push(root);
    const r = run('yunyi', { root });
    expect('RUN accounts=4 skipped=0 paused=1 authorized=4（示例企业A2 暂停 ⇒ 不进可跑数）', r, 'RUN accounts=4 skipped=0 paused=1 authorized=4', 0);
    chk('示例企业A行里不出现「0 篇」这类会被误读的键', !/quota=0/.test(r.out), r.out);
  }
  // 14b 目标表缺失（换机/搬家）：暂停开关无从判断 ⇒ 按全部可跑走，别把整班挡死
  {
    const root = mkws({
      profiles: true,
      entList: ['示例企业A', '示例企业A1', '示例企业A2', '示例企业A3', '示例企业A4'],
      aliases: {
        示例企业A1: { of: '示例企业A', platforms: ['shunqi'] }, 示例企业A2: { of: '示例企业A', platforms: ['shunqi'] },
        示例企业A3: { of: '示例企业A', platforms: ['shunqi'] }, 示例企业A4: { of: '示例企业A', platforms: ['shunqi'] },
      },
      registry: {
        示例企业A: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
        示例企业A1: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
        示例企业A2: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
        示例企业A3: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
        示例企业A4: { shunqi: { status: 'authorized', sessionExpiresAt: FUTURE } },
      },
    });
    roots.push(root);
    expect('RUN accounts=5 skipped=0 paused=0 authorized=5（目标表缺失＝按没暂停走）',
      run('yunyi', { root }), 'RUN accounts=5 skipped=0 paused=0 authorized=5', 0);
  }
  // 15 示例企业A全被点名停
  {
    const root = mkws({
      profiles: true,
      entList: ['示例企业A', '示例企业A1', '示例企业A2', '示例企业A3', '示例企业A4'],
      aliases: { 示例企业A1: { of: '示例企业A', platforms: ['shunqi'] } },
      skipAccounts: ['示例企业A', '示例企业A1', '示例企业A2', '示例企业A3', '示例企业A4'],
    });
    roots.push(root);
    expect('STOP:all-accounts-skipped（所有账号位都被点名停）', run('yunyi', { root }), 'STOP:all-accounts-skipped', 1);
  }
  // 16 台账读不出 = ERROR 而不是放行
  {
    const root = mkws({ profiles: true });
    fs.writeFileSync(path.join(root, 'publish-pipeline', 'daily-run-log.json'), '{坏的 json', 'utf8');
    roots.push(root);
    expect('ERROR:guard-ledger-unreadable（台账坏了不许当没跑过）', run('ld-publish', { root }), 'ERROR:guard-ledger-unreadable', 2);
  }

  // ── 06:00 主发布班（--profile daily）──────────────────────────────
  // 这一档案取代正文【第零步】+【第零·五步】⓪①②③，所以每条出口都要能证明它会红：
  // 「判据读不到」必须 exit 2（否则整班静默不跑或带着坏登录态硬发），「正常业务态」必须 exit 1。
  const B7 = ['weixin', 'csdn', 'sohu', 'baijiahao', 'toutiao', 'zhihu', 'kuaishou'];
  const FAR = Date.now() + 60 * 86400e3;   // 基础卡用「60 天后到期」，免得都落进 ≤3 天预警带
  const snapOf = (over) => {
    const cards = {};
    for (const p of B7) cards[p] = { status: 'authorized', expiry: { at: FAR } };
    Object.assign(cards, over || {});
    return { 示例企业A: { cards } };
  };
  const boardFile = (root, obj) => {
    const f = path.join(root, '临时文件', 'board.json');
    fs.writeFileSync(f, JSON.stringify(obj), 'utf8');
    return f;
  };

  // 17 角色：06:00 只跑公司机
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    const f = boardFile(root, snapOf());
    expect('STOP:role-client（06:00 三家只在公司机跑，客户机不得接）',
      run('daily', { root, role: 'client', args: ['--board-file', f] }), 'STOP:role-client', 1);
  }
  // 18 发布中心没在听
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    expect('STOP:9876-down（发布中心没在听 ⇒ 整班不发，不硬来）',
      run('daily', { root, role: 'company', args: ['--board', 'http://127.0.0.1:9'] }), 'STOP:9876-down', 1);
  }
  // 19 全绿
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    const f = boardFile(root, snapOf());
    expect('RUN parked=0 board=up auth=示例企业A+ok（七平台登录态齐）',
      run('daily', { root, role: 'company', args: ['--board-file', f] }), 'RUN parked=0 board=up auth=示例企业A+ok', 0);
  }
  // 20 掉一张卡（不许整班停：正文按平台调篇数）
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    const f = boardFile(root, snapOf({ baijiahao: { status: 'unauthorized', expiry: { at: null } } }));
    expect('RUN … auth=示例企业A+baijiahao(unauthorized)（单平台掉不改退出码）',
      run('daily', { root, role: 'company', args: ['--board-file', f] }), 'RUN parked=0 board=up auth=示例企业A+baijiahao(unauthorized)', 0);
  }
  // 21 卡片说有登录态但 expiry 已过（1028：longTerm 例外）
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    const f = boardFile(root, snapOf({
      weixin: { status: 'authorized', expiry: { at: PAST } },
      csdn: { status: 'authorized', expiry: { at: PAST, longTerm: true } },
    }));
    const r = run('daily', { root, role: 'company', args: ['--board-file', f] });
    chk('expiry 已过且 longTerm≠true ⇒ 判 expired', /weixin\(expired\)/.test(r.out), r.out);
    chk('longTerm=true 时 expiry.at 只是评估窗 ⇒ 不判 expired', !/csdn\(expired\)/.test(r.out), r.out);
  }
  // 22 客户机承接的平台不算本机待授权
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    const f = boardFile(root, snapOf({ weixin: { status: 'unauthorized', client: { machine: 'WORKSTATION-A' } } }));
    expect('RUN auth=示例企业A+ok（client 承接的卡在公司机只读）',
      run('daily', { root, role: 'company', args: ['--board-file', f] }), 'RUN parked=0 board=up auth=示例企业A+ok', 0);
  }
  // 23 三天内到期要预警
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    const f = boardFile(root, snapOf({ toutiao: { status: 'authorized', expiry: { at: Date.now() + 2 * 86400e3 } } }));
    const r = run('daily', { root, role: 'company', args: ['--board-file', f] });
    chk('距到期 ≤3 天进 exp=（正文据此写预警行）', /exp=示例企业A:toutiao\(\dd\)/.test(r.out), r.out);
  }
  // 24 快照坏了 = 判据读不到（不许当成「全绿」）
  {
    const root = mkws({ profiles: true });
    roots.push(root);
    const f = path.join(root, '临时文件', 'bad-board.json');
    fs.writeFileSync(f, '{坏的', 'utf8');
    expect('ERROR:board-snapshot-unreadable（读不到卡就 fail-closed）',
      run('daily', { root, role: 'company', args: ['--board-file', f] }), 'ERROR:board-snapshot-unreadable', 2);
  }
  // 25 整份跳日 / 今天已跑完
  {
    const root = mkws({ profiles: true, skipDay: 'all' });
    roots.push(root);
    const f = boardFile(root, snapOf());
    expect('STOP:skip-day（scope=all）', run('daily', { root, role: 'company', args: ['--board-file', f] }), 'STOP:skip-day', 1);
  }
  {
    const root = mkws({ profiles: true, done: 'all' });
    roots.push(root);
    const f = boardFile(root, snapOf());
    expect('STOP:already-complete（今天已成功跑完，别再烧一遍稿源与媒体单）',
      run('daily', { root, role: 'company', args: ['--board-file', f] }), 'STOP:already-complete', 1);
  }
  // 26 残锁：预检不改盘（--dry），真让路交给 park-stale-locks.js --lock-dir
  {
    const root = mkws({ profiles: true, staleLock: '示例企业A__weixin' });
    roots.push(root);
    const f = boardFile(root, snapOf());
    const r = run('daily', { root, role: 'company', args: ['--board-file', f] });
    chk('--dry 下 parked=0（预检本身不写盘）', /RUN parked=0 /.test(r.out), r.out);
    const lockDir = path.join(root, 'publish-pipeline', 'auth-state', 'locks');
    const pr = spawnSync(NODE, [path.join(HERE, 'park-stale-locks.js'), '--apply', '--lock-dir', lockDir], { encoding: 'utf8', timeout: 30000 });
    const parked = fs.readdirSync(lockDir).filter((x) => /\.stale-parked-/.test(x));
    chk('park-stale-locks.js --lock-dir 能把残锁改名让路（rename 不走删除守卫）', pr.status === 0 && parked.length === 1,
      'rc=' + pr.status + ' parked=' + JSON.stringify(parked) + ' out=' + String(pr.stdout || '').trim().slice(0, 120));
  }
} finally {
  cleanup(roots);
}

// ── 计划任务探针的判据（lib/task-state.js）：这里不用碰真任务库，
//    直接把探针「可能吐出来的每一行」喂给解析与判定，证明它不会把「在跑」读成「没跑」。
{
  const ts = require('../lib/task-state');
  console.log('\n计划任务探针判据：');
  chk('四代创作班任务名都在表里（只探一个＝换执行器/改名那天门禁静默失效；1110 补 -OpenCode 与 PublishCenter 名）',
    ts.CREATE_TASK_NAMES.includes('PublishCenter-DailyCreate-ExampleD')
    && ts.CREATE_TASK_NAMES.includes('WorkBuddy-DailyCreate-ExampleD-OpenCode')
    && ts.CREATE_TASK_NAMES.includes('WorkBuddy-DailyCreate-ExampleD-MCode')
    && ts.CREATE_TASK_NAMES.includes('WorkBuddy-DailyCreate-ExampleD'),
    ts.CREATE_TASK_NAMES.join('|'));
  chk('改名后的新名在跑 ⇒ running（1110 PublishCenter 命名，让路门必须认得）',
    ts.decide(ts.parseStates('PublishCenter-DailyCreate-ExampleD=Running\nWorkBuddy-DailyCreate-ExampleD-OpenCode=Missing\nWorkBuddy-DailyCreate-ExampleD-MCode=Disabled\nWorkBuddy-DailyCreate-ExampleD=Missing')) === 'running');
  chk('老名缺席、新名在跑 ⇒ running（换执行器后仍拦得住）',
    ts.decide(ts.parseStates('WorkBuddy-DailyCreate-ExampleD-MCode=Running\nWorkBuddy-DailyCreate-ExampleD=Missing')) === 'running');
  chk('新名 Ready、老名在跑 ⇒ running（两代并存时任一在跑都算）',
    ts.decide(ts.parseStates('WorkBuddy-DailyCreate-ExampleD-MCode=Ready\nWorkBuddy-DailyCreate-ExampleD=Running')) === 'running');
  chk('两个都 Ready ⇒ idle（可以放手发布）',
    ts.decide(ts.parseStates('WorkBuddy-DailyCreate-ExampleD-MCode=Ready\nWorkBuddy-DailyCreate-ExampleD=Missing')) === 'idle');
  chk('两个都 Missing ⇒ absent（本机没装创作班，照发）',
    ts.decide(ts.parseStates('WorkBuddy-DailyCreate-ExampleD-MCode=Missing\nWorkBuddy-DailyCreate-ExampleD=Missing')) === 'absent');
  chk('探针没有输出 ⇒ unknown（PowerShell 不在/超时，绝不当 idle）', ts.decide(ts.parseStates('')) === 'unknown');
  chk('探针吐了不认识的值 ⇒ unknown（故障不许读成空闲）',
    ts.decide(ts.parseStates('WorkBuddy-DailyCreate-ExampleD-MCode=<错误>')) === 'unknown');
}

console.log(`\npreflight 夹具：${pass}/${pass + fail} 通过`);
if (fail) { console.log('失败：' + failures.join('；')); process.exit(1); }
process.exit(0);
