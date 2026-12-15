'use strict';
// secrets.js —— 本机凭据统一读取（1202）
//
// 读取顺序（每层命中即返回，绝不把值写日志）：
//   1) 环境变量 PUBLISHCENTER_SECRET_<KEY>（KEY 中的非字母数字转下划线、转大写）
//   2) publish-pipeline/secrets/credentials.dpapi（Windows DPAPI CurrentUser 加密的 JSON）
//   3) 旧明文文件回退（只给已登记的低风险键，见 LEGACY；新代码优先走 1/2）
//
// 说明：
//   - DPAPI 用 工具脚本/dpapi.ps1 解密；secrets/ 目录 ACL 仅 Administrator+SYSTEM，且已 gitignore。
//   - 换机/重装后 DPAPI 密文不可解，必须在目标机重新录入；浏览器 profiles 同理。
//   - 该模块只返回值，不打印值；调用方需要日志时只记录「是否取到」。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const WS = path.resolve(__dirname, '..', '..');
const SECRETS_DIR = path.join(WS, 'publish-pipeline', 'secrets');
const STORE = path.join(SECRETS_DIR, 'credentials.dpapi');
const DPAPI = path.join(WS, '工具脚本', 'dpapi.ps1');
let storeCache;

// 1202 首批迁移的两个低风险键；旧明文文件保留，作为回退。
const LEGACY = {
  'sites.official-site.password': { file: 'publish-pipeline/sites/official-site/config.json', path: 'password' },
  'geo.ouyasi_site.pass': { file: '.workbuddy/skills/geo-article-publish/references/example_f_site_account.json', path: 'pass' },
};

function envName(name) {
  return 'PUBLISHCENTER_SECRET_' + String(name).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
}

function fromEnv(name) {
  const key = envName(name);
  return Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null;
}

function readStore() {
  if (storeCache !== undefined) return storeCache;
  if (!fs.existsSync(STORE)) { storeCache = null; return null; }
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', DPAPI,
    '-Action', 'unprotect', '-InPath', STORE, '-ToStdout',
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error('DPAPI 解密失败：' + String((r.stderr || r.stdout || '')).trim().slice(0, 160));
  }
  let obj;
  try {
    obj = JSON.parse(Buffer.from(String(r.stdout || '').trim(), 'base64').toString('utf8'));
  } catch (e) {
    throw new Error('DPAPI 内容不是合法 JSON');
  }
  storeCache = obj;
  return obj;
}

function fromDpapi(name) {
  const obj = readStore();
  if (!obj) return null;
  return Object.prototype.hasOwnProperty.call(obj, name) ? obj[name] : null;
}

function fromLegacy(spec) {
  if (!spec || !spec.file) return null;
  const p = path.isAbsolute(spec.file) ? spec.file : path.join(WS, spec.file);
  try {
    const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
    let cur = obj;
    for (const k of String(spec.path || '').split('.').filter(Boolean)) {
      if (cur === null || cur === undefined || !Object.prototype.hasOwnProperty.call(cur, k)) return null;
      cur = cur[k];
    }
    return cur === undefined ? null : cur;
  } catch (e) {
    return null;
  }
}

/**
 * 取一个凭据。返回字符串或 null；不打印、不缓存到磁盘。
 * @param {string} name 例如 sites.official-site.password
 * @param {{envName?:string, legacy?:{file:string,path:string}}} [opts]
 */
function getSecret(name, opts) {
  const o = opts || {};
  const e = fromEnv(o.envName || name);
  if (e !== null) return e;
  const d = fromDpapi(name);
  if (d !== null) return d;
  const legacy = o.legacy || LEGACY[name];
  if (legacy) {
    const l = fromLegacy(legacy);
    if (l !== null) return l;
  }
  return null;
}

function hasSecret(name, opts) {
  return getSecret(name, opts) !== null;
}

module.exports = { getSecret, hasSecret, readStore, envName, STORE, SECRETS_DIR, LEGACY };