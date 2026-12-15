// auth-manager/extract_saved_logins.js —— 1008b：把本机 Chrome profile 里「保存的密码」提取进 credentials.json。
// 由来：临期自动重登（auto-refresh.js / 任务书预检）要有凭据才能跑；历次人工授权（0929 代填等）浏览器往往
//   已保存账密，但没人把它落到 credentials.json——1008 先给示例企业D顺企手动做一次（extract_cred.js），这里泛化成
//   全 profile 扫描，公司机/客户机同一份。
// 键位：写 `"企业:平台"`（同平台跨企业账密不同，baijiahao 三企三号）；lib/login.js 读取时企业键优先、兼容旧平铺键。
// 安全：DPAPI 绑 CurrentUser ⇒ 必须在桌面用户会话里跑；明文密码只进 credentials.json（gitignored），
//   stdout 只打掩码（账号前缀+***、pwd 长度），绝不回显密码。
// 用法：node auth-manager/extract_saved_logins.js --list                 # 只盘点（不解密，可反复跑）
//       node auth-manager/extract_saved_logins.js --apply [--ent 示例企业A] [--platform shunqi] [--overwrite]
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');           // publish-pipeline/
const PROF_ROOT = path.join(ROOT, 'profiles');

function arg(name) { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; }
const hasFlag = (n) => process.argv.includes(n);
const LIST = hasFlag('--list');
const APPLY = hasFlag('--apply');
const onlyEnt = arg('--ent');
const onlyPlat = arg('--platform');
const OVERWRITE = hasFlag('--overwrite');

if (!LIST && !APPLY) { console.error('必须 --list 或 --apply'); process.exit(2); }

// auth-cookies.json 的 domains 用来在同一 profile 的多行密码里挑「平台自己站点」那行
let spec = {};
try {
  spec = JSON.parse(fs.readFileSync(path.join(__dirname, 'auth-cookies.json'), 'utf8'));
} catch (_) {}

// DPAPI 解 os_crypt AES key（与 1008 示例企业D版 extract_cred.js 同款配方，Local State 每个 user-data-dir 一份）
function dpapiAesKey(localStatePath) {
  const raw = Buffer.from(JSON.parse(fs.readFileSync(localStatePath, 'utf8')).os_crypt.encrypted_key, 'base64');
  const blob = raw.slice(5).toString('base64');        // 去掉 'DPAPI' 前缀
  const psCmd = "Add-Type -AssemblyName System.Security;" +
    "$b=[Convert]::FromBase64String('" + blob + "');" +
    "$k=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);" +
    "[BitConverter]::ToString($k).Replace('-','')";
  const ps = cp.execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd],
    { encoding: 'utf8', timeout: 60000, windowsHide: true });
  const keyHex = (ps.match(/[0-9a-fA-F]{64}/) || [])[0];
  return keyHex ? Buffer.from(keyHex, 'hex') : null;   // null＝不在桌面用户会话里
}

function decryptPwd(key, pwv) {
  const buf = Buffer.from(pwv);
  const ver = buf.slice(0, 3).toString();
  if (ver !== 'v10' && ver !== 'v11') return { err: 'ver=' + ver };  // v20=app-bound，os_crypt 密钥解不动
  const nonce = buf.subarray(3, 15);
  const ct = buf.subarray(15);
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  return { pwd: Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]).toString('utf8') };
}

const mask = (u) => { const s = String(u || ''); return s ? s.slice(0, Math.min(4, Math.max(1, s.length - 3))) + '***' : 'NONE'; };

// 收集候选：每个 (企业,平台) 的 Login Data 里带密码的行
const found = [];
for (const ent of fs.readdirSync(PROF_ROOT)) {
  if (onlyEnt && ent !== onlyEnt) continue;
  const entDir = path.join(PROF_ROOT, ent);
  if (!fs.statSync(entDir).isDirectory()) continue;
  for (const plat of fs.readdirSync(entDir)) {
    if (onlyPlat && plat !== onlyPlat) continue;
    const base = path.join(entDir, plat);
    const ld = [path.join(base, 'Default', 'Login Data'), path.join(base, 'Login Data')].find((p) => fs.existsSync(p));
    if (!ld) continue;
    let rows;
    try {
      const db = new DatabaseSync(ld, { readOnly: true });
      rows = db.prepare('select origin_url, username_value, password_value from logins').all();
      db.close();
    } catch (e) {
      // 实例活跃时 Chrome 独占库锁；--apply 前先把该平台实例回收（9876 或 idle-close 会收）
      console.log(`SKIP-LOCKED ${ent}/${plat} (${String(e.message).slice(0, 50)})`);
      continue;
    }
    for (const r of rows) {
      if (!r.password_value || r.password_value.length < 20 || !r.username_value) continue;
      found.push({ ent, plat, ld, base, origin: String(r.origin_url || ''), user: r.username_value, pwv: r.password_value });
    }
  }
}

if (LIST) {
  for (const f of found) console.log(`ROW ${f.ent}/${f.plat} origin=${f.origin.slice(0, 60)} user=${mask(f.user)} ver=${Buffer.from(f.pwv).slice(0, 3).toString()}`);
  console.log(`TOTAL=${found.length}`);
  process.exit(0);
}

// --apply：每个 profile 一次 DPAPI；同 (ent,plat) 多行时优先 auth-cookies domains 命中的
const credsPath = path.join(ROOT, 'credentials.json');
let creds = {};
try { creds = JSON.parse(fs.readFileSync(credsPath, 'utf8')); } catch (_) {}
const byPf = {};
for (const f of found) (byPf[f.ent + '/' + f.plat] = byPf[f.ent + '/' + f.plat] || []).push(f);
let wrote = 0, exists = 0, failed = 0;
for (const [pf, rows] of Object.entries(byPf)) {
  const { ent, plat } = rows[0];
  const keyName = ent + ':' + plat;
  if (creds[keyName] && !OVERWRITE) { console.log(`EXISTS ${keyName}（--overwrite 才覆盖）`); exists++; continue; }
  const doms = (spec[plat] && spec[plat].domains) || [];
  const pick = rows.find((r) => doms.some((d) => r.origin.includes(d))) || rows[0];
  const lsPath = [path.join(pick.base, 'Local State'), path.join(path.dirname(pick.ld), 'Local State')].find((p) => fs.existsSync(p));
  if (!lsPath) { console.log(`FAIL ${keyName} 找不到 Local State`); failed++; continue; }
  let key = null;
  try { key = dpapiAesKey(lsPath); } catch (e) { console.log(`FAIL ${keyName} DPAPI: ${String(e.message).slice(0, 60)}`); failed++; continue; }
  if (!key) { console.log(`FAIL ${keyName} DPAPI 无输出（不在桌面用户会话？)`); failed++; continue; }
  const d = decryptPwd(key, pick.pwv);
  if (d.err) { console.log(`FAIL ${keyName} ${d.err}（v20 app-bound 解不了）`); failed++; continue; }
  creds[keyName] = { account: pick.user, password: d.pwd };
  console.log(`WROTE ${keyName} account=${mask(pick.user)} pwd_len=${d.pwd.length} origin=${pick.origin.slice(0, 50)}`);
  wrote++;
}
if (wrote) {
  creds._说明_credentials = '平台账密：extract_saved_logins.js 从本机浏览器密码库提取，供登录态临期自动重登；键位「企业:平台」优先、平铺平台键兼容；gitignored，勿入库勿外传';
  fs.writeFileSync(credsPath, JSON.stringify(creds, null, 1), 'utf8');
}
console.log(`SUMMARY wrote=${wrote} exists=${exists} failed=${failed} total_found=${found.length}`);
process.exit(failed && !wrote ? 1 : 0);
