'use strict';
// lib/enterprise-alias.js —— 「账号位 → 客户（主企业）」别名的唯一读取入口。
//
// 为什么要这一层：同一营业执照下可能开多个顺企账号，每个账号必须占一个独立「企业位」
// （profile / 端口 / 发布锁 / 授权 / 断点都按企业隔离）。但内容门禁（用词/尾段/标题）、
// 配图库、交付底账不能跟着裂成多份——它们属于「客户」，不属于「账号」。
//
// 正本＝auth-manager/enterprise-aliases.json：
//   { "accounts": { "<账号位>": { "of": "<主企业>", "imageLibOf": "<主企业>", "platforms": ["shunqi"], "label": "..." } } }
// 约束（validate() 会逐条判）：
//   · 账号位与 of 都必须已在 enterprises.json 注册
//   · 只允许一层：of 不能再是别名（否则 canonicalOf 会静默只跳一步）
//   · 别名不得出现在 customers/ 接入清单（底账只认主企业一行）
//   · platforms 必须是 platforms.js 已知平台
// ⚠ 代码里不许写死任何企业名；新增账号位只改 JSON。
const fs = require('fs');
const path = require('path');

const PP = path.resolve(__dirname, '..');
const FILE = path.join(PP, 'auth-manager', 'enterprise-aliases.json');
const ENT_FILE = path.join(PP, 'auth-manager', 'enterprises.json');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function raw() {
  const j = readJson(FILE, null);
  if (!j || typeof j !== 'object') return { schema: 1, accounts: {} };
  const accounts = (j.accounts && typeof j.accounts === 'object' && !Array.isArray(j.accounts)) ? j.accounts : {};
  return { schema: j.schema || 1, accounts };
}

function aliases() { return raw().accounts; }

function isAlias(ent) { return Object.hasOwn(aliases(), String(ent)); }

/** 主企业名：别名 → of；非别名原样返回 */
function canonicalOf(ent) {
  const a = aliases()[String(ent)];
  return a && a.of ? String(a.of) : String(ent);
}

/** 配图库归属：imageLibOf 优先，其次 of，最后自己 */
function imageLibOf(ent) {
  const a = aliases()[String(ent)];
  return (a && (a.imageLibOf || a.of)) ? String(a.imageLibOf || a.of) : String(ent);
}

/** 某主企业下的账号位列表（稳定排序，按 alias 名字） */
function membersOf(ent) {
  const canon = canonicalOf(ent);
  return Object.keys(aliases()).filter((k) => canonicalOf(k) === canon).sort();
}

/** 主企业 + 其账号位（含自己，用于底账聚合） */
function familyOf(ent) {
  const canon = canonicalOf(ent);
  return [canon].concat(membersOf(canon));
}

function loadEnterprises() {
  const j = readJson(ENT_FILE, null);
  return (j && Array.isArray(j.list)) ? j.list : [];
}

/**
 * 结构校验（selfcheck 用）。返回 { errors:[], warnings:[], accounts, members }。
 * 只做「能机器判定」的那半：存在性、层级、客户清单、平台名。
 */
function validate(opts = {}) {
  const o = opts || {};
  const file = o.file ? path.resolve(o.file) : FILE;
  const entFile = o.enterprisesFile ? path.resolve(o.enterprisesFile) : ENT_FILE;
  const customersDir = o.customersDir ? path.resolve(o.customersDir) : path.join(PP, 'customers');
  const errors = [];
  const warnings = [];

  const j = readJson(file, null);
  if (!j || typeof j !== 'object' || Array.isArray(j)) {
    return { errors: [`别名表读不到或不是对象：${file}`], warnings, accounts: {}, members: {} };
  }
  const accounts = (j.accounts && typeof j.accounts === 'object' && !Array.isArray(j.accounts)) ? j.accounts : {};
  const ents = (readJson(entFile, {}) || {}).list;
  const entList = Array.isArray(ents) ? ents : [];
  let platforms = {};
  try { platforms = require('../auth-manager/platforms'); } catch (_) { /* 只读校验场景 */ }

  const members = {};
  for (const [name, a] of Object.entries(accounts)) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) { errors.push(`${name}: 必须是对象`); continue; }
    if (!entList.includes(name)) errors.push(`${name}: 不在 enterprises.json 的 list 里（先在 9876 建企业）`);
    const of = a.of;
    if (typeof of !== 'string' || !of.trim()) errors.push(`${name}: 缺 of（要归到哪个主企业）`);
    else {
      if (!entList.includes(of)) errors.push(`${name}: of=${of} 不在 enterprises.json 的 list 里`);
      if (Object.hasOwn(accounts, of)) errors.push(`${name}: of=${of} 本身也是别名——只允许一层，主企业不能再挂别名`);
      members[of] = (members[of] || []).concat(name);
    }
    const lib = a.imageLibOf || of;
    if (lib && typeof lib === 'string') {
      if (!entList.includes(lib)) errors.push(`${name}: imageLibOf=${lib} 不在 enterprises.json 的 list 里`);
      if (Object.hasOwn(accounts, lib)) errors.push(`${name}: imageLibOf=${lib} 本身也是别名——配图库只能指向主企业`);
    }
    if (a.platforms !== undefined) {
      if (!Array.isArray(a.platforms) || !a.platforms.length) errors.push(`${name}: platforms 必须是非空数组（或省略）`);
      else for (const p of a.platforms) {
        if (Object.keys(platforms).length && !platforms[p]) errors.push(`${name}: platforms 含未知平台 ${p}`);
      }
    } else {
      warnings.push(`${name}: 没写 platforms（只做内容/底账归并，不限制平台位）`);
    }
  }
  // 别名不得出现在客户接入清单（底账只认主企业一行）
  try {
    for (const f of fs.readdirSync(customersDir).filter((n) => n.endsWith('.json'))) {
      const row = readJson(path.join(customersDir, f), null);
      if (row && typeof row.enterprise === 'string' && Object.hasOwn(accounts, row.enterprise)) {
        errors.push(`${f}: 接入清单里出现了别名 ${row.enterprise}——别名只做账号位，客户清单只登记主企业`);
      }
    }
  } catch (_) { /* 目录不存在＝还没客户清单，不判负 */ }

  return { errors, warnings, accounts, members, file, entList };
}

module.exports = {
  FILE, raw, aliases, isAlias, canonicalOf, imageLibOf, membersOf, familyOf, validate,
};
