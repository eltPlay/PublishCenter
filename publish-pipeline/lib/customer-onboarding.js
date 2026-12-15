'use strict';
// lib/customer-onboarding.js —— 客户接入清单：每家客户「谁在发、发哪些平台、任务书在哪、媒体配额在哪」的正本。
//
// 为什么还要一份文件（client-scope.json 不是已经写了企业×平台吗）：
//   client-scope.json 只登记**已交给客户机**的那部分，公司机自留的客户在里面根本没有行；
//   而底账／排障需要的是「这家客户一共怎么跑」——公司机自跑还是客户机跑、任务书与媒体配额在哪。
//   本文件**只放推导不出来的那几项**（承接方、任务书、媒体配额指针、备注），
//   企业名／平台清单／机器一律与既有正本对账，漂了就 fail-closed，绝不让它长成第二本账。
//
// 判据：
//   socialRunBy=client ⇒ 必须有 machine + 非空 platforms + 存在的 taskbook，
//     且 (machine, enterprise, platforms 集合) 与 client-scope.json 的行**逐字相等**；
//   socialRunBy=company ⇒ 不得填 machine/platforms/taskbook，且 client-scope.json 里不得有这家；
//   mediaPlan 指向的文件必须存在，JSON 形态时该企业的 total 必须可数。
const fs = require('fs');
const path = require('path');

const platforms = require('../auth-manager/platforms');
const clientScope = require('./client-scope');
const { WS_ROOT } = require('./wsroot');

const SCHEMA = 1;
// 1102 H2：platformRunBy＝按平台覆盖承接方（社交线一部分在公司机、一部分在客户机时用）。
// 不写就沿用 socialRunBy（旧清单行为不变）。
const ALLOWED_KEYS = ['schema', 'enterprise', 'socialRunBy', 'machine', 'platforms', 'platformRunBy', 'taskbook', 'mediaPlan', 'machineTokenIssuedAt', 'notes'];
const RUN_BY = new Set(['company', 'client']);
const DEFAULT_OPS_ROOT = process.env.WB_OPS_ROOT || 'D:\\path\\to\\ops-share\\wbops';
// 1026 起：交客户机承接＝必须先领按机令牌（config.json 的 deployHttp.requireMachineTokens 为 true 时，
// 没令牌的机器整条通道直接 401）。登记与令牌文件的存在性一起判，防「清单写了客户机、令牌其实没发」
// 这种要等到第二天日批失败才发现的洞。

function isStr(v) { return typeof v === 'string' && v.trim().length > 0; }

function readJson(file) {
  try { return { data: JSON.parse(fs.readFileSync(file, 'utf8')), error: null }; }
  catch (e) { return { data: null, error: `${file}: ${e.code === 'ENOENT' ? '不存在' : e.message}` }; }
}

function normPath(p) { return String(p).split('\\').join('/'); }

function sameSet(a, b) {
  const x = [...new Set(a)].sort(), y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function validate(opts = {}) {
  const o = opts || {};
  const root = o.root ? path.resolve(o.root) : WS_ROOT;
  const pp = path.join(root, 'publish-pipeline');
  const dir = o.customersDir ? path.resolve(o.customersDir) : path.join(pp, 'customers');
  const entFile = o.enterprisesFile ? path.resolve(o.enterprisesFile) : path.join(pp, 'auth-manager', 'enterprises.json');
  const scopeFile = o.scopeFile ? path.resolve(o.scopeFile) : path.join(pp, 'auth-manager', 'client-scope.json');
  const errors = [];
  const warnings = [];
  const rows = [];

  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); }
  catch (e) { return { ok: false, rows, errors: [`接入清单目录不可用：${dir}（${e.code === 'ENOENT' ? '整个目录缺失——新客户接入必须在这里登记' : e.message}）`], warnings, dir }; }
  if (!names.length) return { ok: false, rows, errors: [`接入清单为空：${dir}（至少应有一家客户）`], warnings, dir };

  const ent = readJson(entFile);
  if (ent.error) return { ok: false, rows, errors: [`企业清单读不到，无法对账：${ent.error}`], warnings, dir };
  const knownEnterprises = new Set((ent.data && Array.isArray(ent.data.list)) ? ent.data.list : []);
  if (!knownEnterprises.size) return { ok: false, rows, errors: [`企业清单是空的：${entFile}`], warnings, dir };

  const scope = clientScope.load({ role: 'company', scopeFile });
  if (scope.err) return { ok: false, rows, errors: [`承接范围正本不可用，接入清单无法对账：${scope.err}`], warnings, dir };

  const seenEnt = new Set();
  const seenMachine = new Set();
  for (const name of names) {
    const file = path.join(dir, name);
    const { data, error } = readJson(file);
    if (error) { errors.push(`${name} 读不了：${error}`); continue; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { errors.push(`${name}: 顶层必须是对象`); continue; }
    const extra = Object.keys(data).filter((k) => !ALLOWED_KEYS.includes(k));
    if (extra.length) { errors.push(`${name}: 有未登记的字段 ${extra.join(',')}（加字段要先改 lib/customer-onboarding.js 的 ALLOWED_KEYS）`); continue; }
    if (data.schema !== SCHEMA) { errors.push(`${name}: schema 必须是 ${SCHEMA}，收到 ${JSON.stringify(data.schema)}`); continue; }
    if (!isStr(data.enterprise)) { errors.push(`${name}: enterprise 必填`); continue; }
    const e = data.enterprise;
    if (seenEnt.has(e)) { errors.push(`${name}: 企业 ${e} 在接入清单里重复登记`); continue; }
    seenEnt.add(e);
    if (!knownEnterprises.has(e)) { errors.push(`${name}: 企业 ${e} 不在 auth-manager/enterprises.json 里（先在 9876 建企业，再来登记）`); continue; }
    if (!RUN_BY.has(data.socialRunBy)) { errors.push(`${name}: socialRunBy 只能是 company 或 client，收到 ${JSON.stringify(data.socialRunBy)}`); continue; }

    const scopeRow = scope.rows.find((r) => r.enterprise === e) || null;
    const row = {
      file: name, path: file, enterprise: e, socialRunBy: data.socialRunBy,
      machine: data.machine || null, platforms: Array.isArray(data.platforms) ? data.platforms : [],
      taskbook: data.taskbook || null, mediaPlan: data.mediaPlan || null, notes: data.notes || '',
      platformRunBy: (data.platformRunBy && typeof data.platformRunBy === 'object' && !Array.isArray(data.platformRunBy)) ? data.platformRunBy : null
    };

    if (data.socialRunBy === 'client') {
      if (!isStr(data.machine)) errors.push(`${name}: client 承接却没写 machine`);
      else if (seenMachine.has(data.machine)) errors.push(`${name}: machine ${data.machine} 已被别的客户占用`);
      else {
        seenMachine.add(data.machine);
        if (!scopeRow) errors.push(`${name}: ${e} 写成客户机承接，但 client-scope.json 里没有这家（两处必须同批）`);
        else if (scopeRow.machine !== data.machine) errors.push(`${name}: machine=${data.machine} 与 client-scope 的 ${scopeRow.machine} 不一致`);
      }
      if (!Array.isArray(data.platforms) || !data.platforms.length) errors.push(`${name}: client 承接必须写 platforms（发哪些平台）`);
      else {
        const bad = data.platforms.filter((p) => !platforms[p]);
        if (bad.length) errors.push(`${name}: 这些平台名不在 platforms.js：${bad.join(',')}`);
        if (scopeRow && !sameSet(scopeRow.platforms, data.platforms)) {
          errors.push(`${name}: platforms 与 client-scope 不等（清单 ${[...data.platforms].sort().join(',')} ↔ 正本 ${[...scopeRow.platforms].sort().join(',')}）——摘除/恢复平台要两处同批`);
        }
      }
      if (!isStr(data.machineTokenIssuedAt) || !/^\d{4}-\d{2}-\d{2}$/.test(data.machineTokenIssuedAt)) {
        errors.push(`${name}: 客户机承接必须先发按机令牌并登记 machineTokenIssuedAt（YYYY-MM-DD）；发放＝publish-pipeline/scripts/issue_machine_token.ps1 -Machine ${data.machine || '<机器名>'}`);
      } else if (isStr(data.machine)) {
        const tokensDir = o.tokensDir ? path.resolve(o.tokensDir) : path.join(DEFAULT_OPS_ROOT, 'tokens');
        const tokenFile = path.join(tokensDir, `${data.machine}.txt`);
        if (!fs.existsSync(tokensDir)) warnings.push(`${name}: 令牌目录不可达（${tokensDir}），本轮没能核实 ${data.machine}.txt 是否真在位`);
        else if (!fs.existsSync(tokenFile)) errors.push(`${name}: 登记说已发令牌（${data.machineTokenIssuedAt}），但 ${tokenFile} 不存在——令牌没发或机器名写错`);
      }
      if (!isStr(data.taskbook)) errors.push(`${name}: client 承接必须写 taskbook`);
      else if (!fs.existsSync(path.join(pp, normPath(data.taskbook)))) errors.push(`${name}: 任务书不存在：publish-pipeline/${normPath(data.taskbook)}`);
    } else {
      if (data.machine) errors.push(`${name}: company 承接不得写 machine（交给客户机就改 socialRunBy=client，两处同批）`);
      if (Array.isArray(data.platforms) && data.platforms.length) errors.push(`${name}: company 承接不得写 platforms（这份清单不是第二本承接账）`);
      if (data.taskbook) errors.push(`${name}: company 承接不得写 taskbook`);
      if (scopeRow) errors.push(`${name}: 写成公司机自跑，但 client-scope.json 已把 ${e} × ${scopeRow.platforms.join(',')} 交给 ${scopeRow.machine}`);
    }
    // 1102 H2：platformRunBy 的机器校验——它是「按平台覆盖承接方」，最容易写成与 client-scope
    // 相反（清单说公司机、承接正本说客户机），那种漂移只会在日报上表现成「数字对不上」。
    if (data.platformRunBy !== undefined) {
      const map = data.platformRunBy;
      if (!map || typeof map !== 'object' || Array.isArray(map)) {
        errors.push(`${name}: platformRunBy 必须是对象（{平台: company|client}）`);
      } else {
        for (const [p, who] of Object.entries(map)) {
          if (!platforms[p]) errors.push(`${name}: platformRunBy 里的 ${p} 不在 platforms.js`);
          if (!RUN_BY.has(who)) errors.push(`${name}: platformRunBy.${p} 只能是 company 或 client，收到 ${JSON.stringify(who)}`);
          if (who === 'client') {
            if (!Array.isArray(data.platforms) || !data.platforms.includes(p)) {
              errors.push(`${name}: platformRunBy.${p}=client，但 platforms 里没列它（交给客户机的平台必须同批写进 platforms）`);
            }
            if (scopeRow && !(scopeRow.platforms || []).includes(p)) {
              errors.push(`${name}: platformRunBy.${p}=client，但 client-scope.json 没把 ${p} 交给 ${scopeRow.machine}`);
            }
          }
          if (who === 'company') {
            if (data.socialRunBy === 'client' && scopeRow && (scopeRow.platforms || []).includes(p)) {
              errors.push(`${name}: platformRunBy.${p}=company，但 client-scope.json 已把 ${p} 交给 ${scopeRow.machine}（两处相反）`);
            }
            if (data.socialRunBy === 'company') {
              errors.push(`${name}: socialRunBy 已是 company，platformRunBy 不必再写 ${p}=company（只写例外）`);
            }
          }
        }
      }
    }
    if (scopeRow && data.socialRunBy === 'client' && isStr(data.taskbook) && normPath(scopeRow.taskbook || '') !== normPath(data.taskbook)) {
      errors.push(`${name}: taskbook 与 client-scope 写的不是同一份（${normPath(data.taskbook)} ↔ ${normPath(scopeRow.taskbook || '(未填)')}）`);
    }

    if (!isStr(data.mediaPlan)) errors.push(`${name}: mediaPlan 必填（GEO 媒体配额正本指针）`);
    else {
      const mp = path.join(root, normPath(data.mediaPlan));
      if (!fs.existsSync(mp)) errors.push(`${name}: mediaPlan 指向的文件不存在：${normPath(data.mediaPlan)}`);
      else if (mp.endsWith('.json')) {
        const { data: mj, error: me } = readJson(mp);
        if (me) errors.push(`${name}: mediaPlan 读不了：${me}`);
        else if (!mj || !mj[e] || !Number.isSafeInteger(mj[e].total)) errors.push(`${name}: mediaPlan 里没有 ${e}.total（配额正本与接入清单对不上）`);
      }
    }
    if (data.notes !== undefined && typeof data.notes !== 'string') errors.push(`${name}: notes 必须是字符串`);
    rows.push(row);
  }

  for (const s of scope.rows) {
    if (!seenEnt.has(s.enterprise)) warnings.push(`client-scope 里的 ${s.enterprise}（${s.machine}）没有接入清单条目——新客户机承接完记得补登记`);
  }
  return { ok: errors.length === 0, rows, errors, warnings, dir };
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const result = validate(argv.includes('--json') ? {} : {});
  if (argv.includes('--json')) { console.log(JSON.stringify(result, null, 2)); }
  else {
    for (const r of result.rows) {
      console.log(`${r.enterprise} ← ${r.socialRunBy === 'client' ? `客户机 ${r.machine} × [${r.platforms.join(',')}]（任务书 ${r.taskbook}）` : '公司机自跑'}`);
      console.log(`   媒体配额＝${r.mediaPlan}${r.notes ? ' · ' + r.notes : ''}`);
    }
    for (const w of result.warnings) console.log('⚠ ' + w);
    for (const e of result.errors) console.log('⛔ ' + e);
    console.log(result.ok ? `✅ 客户接入清单通过：${result.rows.length} 家（企业与平台一律与 enterprises.json / client-scope.json / 任务书现算对账）`
      : `⛔ 客户接入清单不通过：${result.errors.length} 条`);
  }
  process.exit(result.ok ? 0 : 2);
}

module.exports = { validate, ALLOWED_KEYS, SCHEMA };