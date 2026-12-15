// lib/client-scope.js —— 「哪些企业×平台已交给客户机」的唯一正本 + 公司机侧的互斥闸（1012 示例企业D头条事故后立）
//
// 为什么要闸：同一账号在两台机登录，后登录的一方会把先在线的一方挤掉（头条/顺企这类单会话平台尤甚）。
//   1012 之前这条只写在任务书与运维册的「顺企」条款里，头条没人管 ⇒ 公司机 10-09 顺手发了示例企业D头条两篇，
//   客户机 10-12 整个班卡在「头条未登录」。文字规则在批量作业里默认会被漏掉，所以落成代码（AGENTS.md 元规则）。
// 正本＝auth-manager/client-scope.json；客户机侧不需要读本文件（它正是该发的那台）。
//
// 1023 第二轮 P0：机器角色改由 lib/machine-role.js 判定（角色文件 > legacy 计划任务 > 默认 client），
//   本文件不再自己跑 schtasks。公司机侧改为 **fail-closed**：正本缺失/坏 JSON/结构错误/行字段非法/
//   同企业×平台分给两台机，一律 CLIENT_SCOPE_UNAVAILABLE → 入口打印原因并 exit 2，绝不「读失败＝没冲突」放行。
//   WB_ALLOW_COMPANY_SCOPE=1 只在正本**成功加载**后生效；文件坏了不能拿它绕过。
//
// 测试可注入：{ role:'company'|'client', scopeFile:'<临时文件>', roleFile, taskProbe }。
// 生产不传，走 machine-role 的角色文件/任务探测与正本路径。
const fs = require('fs');
const path = require('path');
const machineRole = require('./machine-role');

const FILE = path.join(__dirname, '..', 'auth-manager', 'client-scope.json');
const CLIENT_SCOPE_UNAVAILABLE = 'CLIENT_SCOPE_UNAVAILABLE';

function scopeError(message, extra) {
  const e = new Error(message);
  e.code = CLIENT_SCOPE_UNAVAILABLE;
  if (extra) Object.assign(e, extra);
  return e;
}

function scopeFilePath(opts) {
  const o = opts || {};
  return o.scopeFile ? path.resolve(String(o.scopeFile)) : FILE;
}

// 机器角色判定失败（角色文件损坏、file/task 矛盾……）同样让闸 fail-closed，不回落成「客户机放行」
function resolveRole(opts) {
  const o = opts || {};
  try {
    return machineRole.resolveMachineRole({ role: o.role, roleFile: o.roleFile, taskProbe: o.taskProbe });
  } catch (e) {
    throw scopeError(`机器角色判定失败：${e.code ? e.code + ' ' : ''}${e.message}`, { reasonCode: e.code || 'MACHINE_ROLE_ERROR', cause: e });
  }
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * 读正本并做结构校验。返回 { rows, err, code, path, empty }（客户机不调用它）。
 * code: ENOENT | EREAD | EBADJSON | ESTRUCTURE | EINVALID_ROW
 * 空对象 {} 合法＝「暂无任何客户机承接范围」。
 */
function readScope(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      return { rows: [], err: `承接范围正本不存在：${file}`, code: 'ENOENT', path: file, empty: false };
    }
    return { rows: [], err: `承接范围正本不可读（${e.code || e.message}）：${file}`, code: 'EREAD', path: file, empty: false };
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch (e) {
    return { rows: [], err: `承接范围正本不是合法 JSON（${e.message}）：${file}`, code: 'EBADJSON', path: file, empty: false };
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    return { rows: [], err: `承接范围正本顶层必须是对象：${file}`, code: 'ESTRUCTURE', path: file, empty: false };
  }

  const rows = [];
  const seen = new Map();   // 企业\x00平台 → { machine, key }
  const keys = Object.keys(j).filter((k) => !k.startsWith('_'));
  for (const key of keys) {
    const v = j[key];
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return { rows: [], err: `条目 ${key} 必须是对象（实际 ${Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v}）：${file}`, code: 'EINVALID_ROW', path: file, empty: false };
    }
    if (!isNonEmptyString(v.machine)) {
      return { rows: [], err: `条目 ${key} 的 machine 必须是非空字符串：${file}`, code: 'EINVALID_ROW', path: file, empty: false };
    }
    if (!isNonEmptyString(v.enterprise)) {
      return { rows: [], err: `条目 ${key}（${v.machine}）的 enterprise 必须是非空字符串：${file}`, code: 'EINVALID_ROW', path: file, empty: false };
    }
    if (!Array.isArray(v.platforms) || v.platforms.length === 0 || !v.platforms.every(isNonEmptyString)) {
      return { rows: [], err: `条目 ${key}（${v.machine}）的 platforms 必须是非空字符串数组：${file}`, code: 'EINVALID_ROW', path: file, empty: false };
    }
    if (v.taskbook !== undefined && v.taskbook !== null && !isNonEmptyString(v.taskbook)) {
      return { rows: [], err: `条目 ${key}（${v.machine}）的 taskbook 必须是非空字符串或 null：${file}`, code: 'EINVALID_ROW', path: file, empty: false };
    }
    for (const p of v.platforms) {
      const dedupeKey = `${v.enterprise}\u0000${p}`;
      const prior = seen.get(dedupeKey);
      if (prior) {
        return {
          rows: [],
          err: `同一企业×平台被重复分配：「${v.enterprise} × ${p}」同时出现在 ${prior.machine}（${prior.key}）与 ${v.machine}（${key}）：${file}`,
          code: 'EINVALID_ROW',
          path: file,
          empty: false
        };
      }
      seen.set(dedupeKey, { machine: v.machine, key });
    }
    rows.push({
      machine: v.machine,
      enterprise: v.enterprise,
      platforms: v.platforms,
      taskbook: v.taskbook || null
    });
  }
  return { rows, err: null, code: null, path: file, empty: rows.length === 0 };
}

// 兼容旧 API：客户机侧直接返回空（不读正本）；公司机侧把读失败作为 err 带回，便于 CLI/自测展示。
function load(opts) {
  const o = opts || {};
  const role = resolveRole(o);
  const file = scopeFilePath(o);
  if (role.role !== 'company') {
    return { rows: [], err: null, code: null, path: file, file: role.file, empty: true, skipped: true, role: role.role, source: role.source, warnings: role.warnings };
  }
  const s = readScope(file);
  return { ...s, file: role.file, skipped: false, role: role.role, source: role.source, warnings: role.warnings };
}

function computeClash(items, role, file) {
  if (role.role !== 'company') return [];
  const s = readScope(file);
  if (s.err) {
    throw scopeError(`公司机承接范围闸不可用，按 fail-closed 拦截（${s.code}）：${s.err}`, { reasonCode: s.code, scopeFile: s.path });
  }
  const out = [];
  for (const row of s.rows) {
    for (const it of items || []) {
      if ((it.ent || null) !== row.enterprise) continue;
      for (const p of (it.platforms || [])) {
        if (row.platforms.includes(p)) out.push({ ent: row.enterprise, platform: p, machine: row.machine, taskbook: row.taskbook });
      }
    }
  }
  return out;
}

// items: [{ ent, platforms:[...] }] → 返回本批里已交给客户机的 (企业,平台) 行；非公司机一律空数组。
// 公司机上正本缺失/损坏/字段非法 → 抛 CLIENT_SCOPE_UNAVAILABLE（调用方务必按失败处理，别当空数组）。
function clashFor(items, opts) {
  const o = opts || {};
  const role = resolveRole(o);
  return computeClash(items, role, scopeFilePath(o));
}

function failClosed(err, opts) {
  const o = opts || {};
  const log = o.log || console.log;
  const exit = o.exit || ((c) => process.exit(c));
  log('⛔ 公司机承接范围校验失败，已按 fail-closed 拦截本批（无法证明这些企业×平台不属于客户机）：');
  log('   原因：' + err.message);
  log('   处理：修复 auth-manager/client-scope.json（缺失/损坏就从整体包或备份恢复）；角色文件与计划任务矛盾时先修 publish-pipeline/auth-state/machine-role.json 或计划任务。');
  log('   ⚠ WB_ALLOW_COMPANY_SCOPE=1 不能绕过加载校验：它只在正本成功加载后才放行。');
  exit(2);
  const first = (o.items && o.items[0]) || {};
  return [{
    ent: first.ent || '(未知企业)',
    platform: (first.platforms && first.platforms[0]) || '(未知平台)',
    machine: '未知（client-scope.json 不可用，闸 fail-closed）',
    taskbook: null,
    unavailable: true,
    error: err.message
  }];
}

// 发布/授权入口用：命中「已交给客户机」的范围就逐行说明并退出。判定与文案都放在这里，
// 调用方只留一行 ⇒ 自测能真正覆盖到入口行为（不是只测 clashFor）。
// 返回值约定：放行 → null；命中 → 非空数组；正本不可用 → 非空数组（unavailable:true，且已调用 exit(2)）。
function refuseForCompany(items, opts) {
  const o = opts || {};
  const log = o.log || console.log;
  const exit = o.exit || ((c) => process.exit(c));

  let role;
  try {
    role = resolveRole(o);
  } catch (e) {
    return failClosed(e, { log, exit, items });
  }
  if (role.role !== 'company') return null;

  let clash;
  try {
    clash = computeClash(items, role, scopeFilePath(o));
  } catch (e) {
    return failClosed(e, { log, exit, items });
  }
  if (!clash.length) return null;

  // 逃生阀只在正本成功加载、确实算出冲突后才生效（上面的 readScope 已经把坏文件拦掉了）
  if (process.env.WB_ALLOW_COMPANY_SCOPE === '1') {
    log('⚠ WB_ALLOW_COMPANY_SCOPE=1：正本已加载，临时跳过公司机承接闸；收尾记录里写明原因，用完立刻取消');
    return null;
  }

  log('⛔ 本批含已交给客户机的企业×平台，公司机不得再碰（同账号双机并用会把客户机的在线会话挤掉）：');
  for (const c of clash) log(`   ${c.ent} × ${c.platform} → 归客户机 ${c.machine}（任务书 ${c.taskbook || '见 client-scope.json'}）`);
  log('   确需公司机代发：先把该客户从 auth-manager/client-scope.json 摘除（正式换承接方＝同步改任务书），或临时 WB_ALLOW_COMPANY_SCOPE=1 并在收尾记录里写明原因');
  exit(2);
  return clash;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) {
    const assert = require('assert');
    const os = require('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'client-scope-selftest-'));
    const envBackup = {
      WB_MACHINE_ROLE: process.env.WB_MACHINE_ROLE,
      WB_MACHINE_ROLE_FILE: process.env.WB_MACHINE_ROLE_FILE,
      WB_ALLOW_COMPANY_SCOPE: process.env.WB_ALLOW_COMPANY_SCOPE
    };
    const restoreEnv = () => {
      for (const [k, v] of Object.entries(envBackup)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    };
    let seq = 0;
    const writeScope = (value) => {
      const file = path.join(tmp, `scope-${++seq}.json`);
      fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
      return file;
    };
    const expectUnavailable = (file, item, label, expectedCode) => {
      const loaded = load({ role: 'company', scopeFile: file });
      assert(loaded.err && loaded.code === expectedCode, `${label}：load 应返回 ${expectedCode}，实际 ${loaded.err ? loaded.code : '无错'}`);
      let thrown = null;
      try { clashFor([item], { role: 'company', scopeFile: file }); } catch (e) { thrown = e; }
      assert(thrown && thrown.code === CLIENT_SCOPE_UNAVAILABLE, `${label}：clashFor 应抛 CLIENT_SCOPE_UNAVAILABLE，实际 ${thrown ? thrown.code || thrown.message : '未抛'}`);
      const lines = [];
      let code = null;
      const ret = refuseForCompany([item], { role: 'company', scopeFile: file, log: (s) => lines.push(s), exit: (c) => { code = c; } });
      assert(code === 2, `${label}：refuseForCompany 应 exit(2)，实际 ${code}`);
      assert(ret && ret[0] && ret[0].unavailable, `${label}：refuseForCompany 应返回 unavailable 标记（server 侧据此 403），实际 ${JSON.stringify(ret)}`);
      assert(lines.some((l) => l.includes('fail-closed')), `${label}：没有打印 fail-closed 原因`);
    };

    try {
      delete process.env.WB_MACHINE_ROLE;
      delete process.env.WB_MACHINE_ROLE_FILE;
      delete process.env.WB_ALLOW_COMPANY_SCOPE;

      // 1) 真实正本结构 + 任务书双向对账（沿用 1012/1013 的断言）
      const real = load({ role: 'company', scopeFile: FILE });
      assert(!real.err, 'client-scope.json 读不到或结构非法：' + real.err);
      assert(real.rows.length > 0, 'client-scope.json 为空（至少应有一台客户机的承接范围）');
      const plats = Object.keys(require(path.join(__dirname, '..', 'auth-manager', 'platforms.js')));
      for (const r of real.rows) {
        assert(r.enterprise && r.platforms.length && r.machine, '条目缺字段：' + JSON.stringify(r));
        for (const p of r.platforms) assert(plats.includes(p), `承接范围里的平台名不在 platforms.js：${r.machine} ${p}`);
        if (r.taskbook) {
          const tb = path.join(__dirname, '..', r.taskbook);
          assert(fs.existsSync(tb), '任务书路径不存在：' + r.taskbook);
          const body = fs.readFileSync(tb, 'utf8');
          const missing = r.platforms.filter((p) => !body.includes(p));
          assert(missing.length === 0, `${r.machine} 的任务书没提到这些承接平台（两处会漂）：${missing.join(',')}`);
          // 反向对账（1013 加）：任务书「- 只发 …」行声明的平台必须与正本一致，两个方向都咬。
          const bLine = body.split(/\r?\n/).find((l) => l.trimStart().startsWith('- 只发 '));
          assert(bLine, `${r.machine} 的任务书里找不到「- 只发 …」承接范围声明行：${r.taskbook}`);
          const declared = plats.filter((p) => bLine.includes(p)).sort();
          const extra = declared.filter((p) => !r.platforms.includes(p));
          assert(extra.length === 0,
            `${r.machine} 的任务书「只发」行声明了正本之外的平台：${extra.join(',')}（摘除平台＝client-scope.json 与任务书两处同批）`);
          const notDeclared = r.platforms.filter((p) => !declared.includes(p));
          assert(notDeclared.length === 0,
            `${r.machine} 的正本里有平台没进任务书「只发」行：${notDeclared.join(',')}（两处同批）`);
        }
      }

      // 2) 公司机正常命中 / 别家不误咬
      const hitItem = { ent: real.rows[0].enterprise, platforms: [real.rows[0].platforms[0], 'csdn'] };
      const hit = clashFor([hitItem], { role: 'company', scopeFile: FILE });
      assert(hit.length === 1 && hit[0].platform === real.rows[0].platforms[0], '公司机侧闸没有咬住已承接的企业×平台：' + JSON.stringify(hit));
      const miss = clashFor([{ ent: real.rows[0].enterprise + '不存在', platforms: real.rows[0].platforms }], { role: 'company', scopeFile: FILE });
      assert(miss.length === 0, '别家企业被误咬：' + JSON.stringify(miss));

      // 3) 客户机放行，且不去读正本（故意给不存在的路径）
      const clientMissing = path.join(tmp, 'never-read-by-client.json');
      assert(clashFor([hitItem], { role: 'client', scopeFile: clientMissing }).length === 0, '客户机侧不该被闸挡住（它就是该发的那台）');
      assert(load({ role: 'client', scopeFile: clientMissing }).skipped === true, '客户机角色不应读承接范围文件');

      // 4) 空对象 {} 是合法的「无承接范围」
      const emptyFile = writeScope({});
      const emptyLoaded = load({ role: 'company', scopeFile: emptyFile });
      assert(!emptyLoaded.err && emptyLoaded.rows.length === 0 && emptyLoaded.empty === true, '空对象应合法且 rows 为空：' + JSON.stringify(emptyLoaded));
      assert(clashFor([hitItem], { role: 'company', scopeFile: emptyFile }).length === 0, '空对象不应咬住任何批次');
      let emptyCode = null;
      const emptyRet = refuseForCompany([hitItem], { role: 'company', scopeFile: emptyFile, log: () => {}, exit: (c) => { emptyCode = c; } });
      assert(emptyRet === null && emptyCode === null, '空对象应放行且不退出');

      // 5) 公司机 fail-closed：缺失 / 不可读 / 坏 JSON / 结构错误 / 字段非法 / 重复分配 都必须抛 + exit 2
      expectUnavailable(path.join(tmp, 'missing.json'), hitItem, '正本缺失', 'ENOENT');
      expectUnavailable(tmp, hitItem, '正本不可读（目录）', 'EREAD');
      expectUnavailable(writeScope('{"longding": '), hitItem, '坏 JSON', 'EBADJSON');
      expectUnavailable(writeScope([]), hitItem, '顶层是数组', 'ESTRUCTURE');
      expectUnavailable(writeScope({ a: null }), hitItem, '条目是 null', 'EINVALID_ROW');
      expectUnavailable(writeScope({ a: { machine: '', enterprise: 'E', platforms: ['shunqi'] } }), hitItem, 'machine 为空', 'EINVALID_ROW');
      expectUnavailable(writeScope({ a: { machine: 'a', enterprise: '', platforms: ['shunqi'] } }), hitItem, 'enterprise 为空', 'EINVALID_ROW');
      expectUnavailable(writeScope({ a: { machine: 'a', enterprise: 'E', platforms: [] } }), hitItem, 'platforms 为空数组', 'EINVALID_ROW');
      expectUnavailable(writeScope({ a: { machine: 'a', enterprise: 'E', platforms: 'shunqi' } }), hitItem, 'platforms 不是数组', 'EINVALID_ROW');
      expectUnavailable(writeScope({ a: { machine: 'a', enterprise: 'E', platforms: [1] } }), hitItem, 'platforms 含非字符串', 'EINVALID_ROW');
      expectUnavailable(writeScope({
        a: { machine: 'a', enterprise: 'E', platforms: ['shunqi'] },
        b: { machine: 'b', enterprise: 'E', platforms: ['shunqi'] }
      }), { ent: 'E', platforms: ['shunqi'] }, '同企业×平台分给两台机', 'EINVALID_ROW');

      // 6) WB_ALLOW 只在正本有效时放行；文件坏了不能用它绕过
      process.env.WB_ALLOW_COMPANY_SCOPE = '1';
      let allowCode = null;
      const allowRet = refuseForCompany([hitItem], { role: 'company', scopeFile: FILE, log: () => {}, exit: (c) => { allowCode = c; } });
      assert(allowRet === null && allowCode === null, 'WB_ALLOW_COMPANY_SCOPE=1 在正本有效时应放行且不退出');
      expectUnavailable(path.join(tmp, 'missing-with-allow.json'), hitItem, 'WB_ALLOW 不能绕过缺失正本', 'ENOENT');
      expectUnavailable(writeScope('{bad'), hitItem, 'WB_ALLOW 不能绕过坏 JSON', 'EBADJSON');
      delete process.env.WB_ALLOW_COMPANY_SCOPE;

      // 7) 角色文件 client 与本机公司任务冲突 → 角色判定抛 MACHINE_ROLE_CONFLICT，闸也按 fail-closed 拦
      const roleClient = path.join(tmp, 'machine-role-client.json');
      fs.writeFileSync(roleClient, JSON.stringify({ schema: 1, role: 'client', updatedAt: new Date().toISOString() }), 'utf8');
      assert.throws(() => machineRole.resolveMachineRole({ roleFile: roleClient, taskProbe: () => true }),
        (e) => e.code === 'MACHINE_ROLE_CONFLICT', '角色文件 client + 公司任务存在时应抛 MACHINE_ROLE_CONFLICT');
      let conflictErr = null;
      try { clashFor([hitItem], { roleFile: roleClient, taskProbe: () => true, scopeFile: FILE }); } catch (e) { conflictErr = e; }
      assert(conflictErr && conflictErr.code === CLIENT_SCOPE_UNAVAILABLE && conflictErr.cause && conflictErr.cause.code === 'MACHINE_ROLE_CONFLICT',
        '角色冲突应让闸 fail-closed（CLIENT_SCOPE_UNAVAILABLE，cause=MACHINE_ROLE_CONFLICT）');
      let conflictCode = null;
      const conflictRet = refuseForCompany([hitItem], {
        roleFile: roleClient, taskProbe: () => true, scopeFile: FILE,
        log: () => {}, exit: (c) => { conflictCode = c; }
      });
      assert(conflictCode === 2 && conflictRet && conflictRet[0].unavailable, '角色冲突时入口应 exit 2 并返回 unavailable');

      // 8) env 显式覆盖（排障/测试）：client 放行、company 咬住
      process.env.WB_MACHINE_ROLE = 'client';
      assert(clashFor([hitItem], { scopeFile: FILE }).length === 0, 'WB_MACHINE_ROLE=client 应覆盖角色文件/任务信号');
      process.env.WB_MACHINE_ROLE = 'company';
      assert(clashFor([hitItem], { scopeFile: FILE }).length === 1, 'WB_MACHINE_ROLE=company 应启用闸');
      delete process.env.WB_MACHINE_ROLE;

      // 9) 入口闸文案（真实正本、公司机）：逐行说明并 exit 2
      const lines = [];
      let code = null;
      const ret = refuseForCompany([{ ent: real.rows[0].enterprise, platforms: [real.rows[0].platforms[0]] }],
        { role: 'company', scopeFile: FILE, log: (s) => lines.push(s), exit: (c) => { code = c; } });
      assert(ret && code === 2 && lines.some((l) => l.includes(real.rows[0].platforms[0]) && l.includes(real.rows[0].machine)),
        '入口闸没有咬住已承接的企业×平台：' + JSON.stringify({ code, lines }));
    } finally {
      restoreEnv();
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    }
    console.log(`✅ client-scope 自检通过：${load({ role: 'company', scopeFile: FILE }).rows.length} 台客户机；公司机正常命中、缺文件/坏JSON/字段非法/重复分配均 exit 2，客户机与空对象放行，WB_ALLOW 只在正本有效时生效`);
    process.exit(0);
  }

  try {
    const result = load();
    if (result.err) { console.log(`READ-FAIL [${result.code}] ${result.err}`); process.exit(1); }
    console.log(`机器角色=${result.role}（source=${result.source}, 角色文件=${result.file}）`);
    if (result.skipped) {
      console.log('  客户机不读承接范围：本机就是该发的那台');
    } else {
      console.log(`  承接范围=${result.path}（${result.empty ? '空，暂无客户机承接' : result.rows.length + ' 台客户机'}）`);
      for (const r of result.rows) console.log(`  ${r.machine} ← ${r.enterprise} × [${r.platforms.join(',')}]  任务书=${r.taskbook || '(未填)'}`);
    }
    for (const warn of result.warnings || []) console.log('  ⚠ ' + warn);
  } catch (e) {
    console.log(`ROLE-ERROR [${e.code || 'CLIENT_SCOPE_UNAVAILABLE'}] ${e.message}`);
    process.exit(1);
  }
}

module.exports = { isCompanyMachine: (opts) => machineRole.isCompanyMachine({ role: (opts || {}).role, roleFile: (opts || {}).roleFile, taskProbe: (opts || {}).taskProbe }), load, clashFor, refuseForCompany, FILE, CLIENT_SCOPE_UNAVAILABLE };
