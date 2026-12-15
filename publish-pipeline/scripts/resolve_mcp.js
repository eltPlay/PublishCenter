// resolve_mcp.js —— 按本机能力生成 opencode 配置的 mcp 段（1111 立）
//
// 为什么要它：MCP 清单原来是「按公司机写死的命令」逐字节铺到外部机，于是每次传完都要人手修。
//   1111 实测真因＝子进程 PATH 里没有 node（示例企业A机 opencode.log：playwright exited with code 1:
//   '"node" 不是内部或外部命令'）；钉绝对 npx.cmd 也治不了，因为 .cmd 壳内部还要调 node。
//   所以本脚本生成的命令一律是「绝对 node.exe ＋ 绝对入口 js」或「绝对原生 exe」，不经 shim。
//
// 判据正本＝publish-pipeline/opencode-client-config/mcp-catalog.json（roles / requiresEnv / 入口）。
// 角色判定复用 lib/machine-role.js（company | client），不另造一套角色名。
//
// 用法：
//   node publish-pipeline/scripts/resolve_mcp.js                 # 解析并写入本机现役配置（留底后写）
//   node publish-pipeline/scripts/resolve_mcp.js --check          # 只判不写：配置与本机能力不符即判负
//   node publish-pipeline/scripts/resolve_mcp.js --dry-run        # 打印将生成的 mcp 段与跳过原因
//   node publish-pipeline/scripts/resolve_mcp.js --install        # 把在范围内的 MCP 包预置到 runtime/mcp
//   node publish-pipeline/scripts/resolve_mcp.js --preserve-mcp-into <dst> --from <src>
//                                                              # 配置同步用：落 src 内容但保留 dst 的 mcp 段
//   可选：--role company|client（默认现判）、--config <path>（默认按加载顺序取现役那份）
//
// 退出码：0 一致/写入成功 ｜ 1 有漂移或写入失败 ｜ 2 读不到配置/目录/解析失败
//
// ⚠ 只改 mcp 段：其余字节（含 JSONC 注释、providers、agents）逐字不动——外部机那份配置正被发布管线吃。
// ⚠ 凭据现探 process.env：要判桌面用户的 key，就以桌面用户身份跑（SYSTEM 身份看不到用户级环境变量）。
//   remote 型的鉴权头走 spec.headers 透传（1201 加），配 requiresFile 现探密钥文件是否存在；
//   headers 值里只准出现 {file:…}/{env:…} 引用，真 key 永不进目录（夹具 test-resolve-mcp.js 有断言）。

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { ws } = require('../lib/wsroot');
const { resolveMachineRole } = require('../lib/machine-role');

const CATALOG_PATH = ws('publish-pipeline', 'opencode-client-config', 'mcp-catalog.json');

// opencode 的配置加载顺序＝[opencode.json, opencode.jsonc] 取最后存在者（1031 实测）。
// 写错那一份＝改了个不生效的影子配置，所以这里按同一条规则选靶。
const CONFIG_NAMES = ['opencode.json', 'opencode.jsonc'];

function argv(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function activeConfigPath() {
  const dir = path.join(os.homedir(), '.config', 'opencode');
  let picked = path.join(dir, CONFIG_NAMES[0]);
  for (const n of CONFIG_NAMES) {
    const p = path.join(dir, n);
    if (fs.existsSync(p)) picked = p;
  }
  return picked;
}

// ---- JSONC 读取：字符串感知地去注释与尾逗号 ----
function parseJsonc(text) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

// ---- 外科式定位：只找根对象下 "mcp" 的值区间，不重排整个文件 ----
function skipWs(text, i) {
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

function readString(text, i) {
  let out = '';
  i++;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') { out += c + text[i + 1]; i += 2; continue; }
    if (c === '"') return { raw: out, value: JSON.parse('"' + out + '"'), end: i + 1 };
    out += c;
    i++;
  }
  throw new Error('JSONC 字符串未闭合');
}

function matchClose(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') { i = readString(text, i).end; continue; }
    if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) { i = skipWs(text, i); continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return i; }
    i++;
  }
  throw new Error('JSONC 括号未闭合');
}

function skipValue(text, i) {
  const c = text[i];
  if (c === '{' || c === '[') return matchClose(text, i) + 1;
  if (c === '"') return readString(text, i).end;
  let j = i;
  while (j < text.length && !',}]'.includes(text[j])) j++;
  return j;
}

// 返回 { valueStart, valueEnd }（valueEnd＝闭合 '}' 的下标）；没有 mcp 键返回 null。
function findMcpSpan(text) {
  let i = skipWs(text, 0);
  if (text[i] !== '{') return null;
  i = skipWs(text, i + 1);
  while (i < text.length && text[i] !== '}') {
    if (text[i] === ',') { i = skipWs(text, i + 1); continue; }
    if (text[i] !== '"') throw new Error('根对象里出现非键 token，配置可能已损坏');
    const key = readString(text, i);
    const colon = skipWs(text, key.end);
    if (text[colon] !== ':') throw new Error('键后缺少冒号，配置可能已损坏');
    const vStart = skipWs(text, colon + 1);
    if (key.value === 'mcp') {
      if (text[vStart] !== '{') throw new Error('mcp 的值不是对象');
      return { valueStart: vStart, valueEnd: matchClose(text, vStart) };
    }
    i = skipWs(text, skipValue(text, vStart));
  }
  return null;
}

// ---- 本机能力探测 ----
function resolveNodeExe() {
  const cands = [ws('runtime', 'node', 'node.exe'), process.execPath];
  for (const p of (process.env.PATH || '').split(path.delimiter)) {
    if (p.trim()) cands.push(path.join(p.trim().replace(/^"|"$/g, ''), 'node.exe'));
  }
  for (const c of cands) {
    try { if (c && fs.statSync(c).isFile()) return c; } catch (_) { /* 候选不存在就往下找 */ }
  }
  return null;
}

function expandEnv(s) {
  return s.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => (process.env[k] !== undefined ? process.env[k] : m));
}

function loadCatalog(file) {
  const p = file || CATALOG_PATH;
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (j.schema !== 1) throw new Error('mcp-catalog schema 必须是 1');
  if (!j.servers || typeof j.servers !== 'object') throw new Error('mcp-catalog 缺少 servers');
  return j;
}

// vendoredDir 允许绝对路径：夹具测试要指到临时目录，不能碰真的 runtime/mcp。
function vendoredBase(catalog) {
  const d = String(catalog.vendoredDir || 'runtime/mcp');
  return path.isAbsolute(d) ? d : ws(...d.split('/'));
}

function vendoredRoot(catalog) {
  return path.join(vendoredBase(catalog), 'node_modules');
}

// 生成一个 server 条目；能力不足返回 { skip: 原因 }——宁可不生成，也不生成必然红的条目。
function buildServer(name, spec, role, caps) {
  if (!Array.isArray(spec.roles) || !spec.roles.includes(role)) return { skip: 'roles 不含 ' + role + '（停放或本机不适用）' };
  for (const k of spec.requiresEnv || []) {
    if (!process.env[k]) return { skip: '缺环境变量 ' + k };
  }
  for (const f of spec.requiresFile || []) {
    const p = expandEnv(f);
    if (!fs.existsSync(p)) return { skip: '凭据文件不存在：' + p };
  }
  if (spec.type === 'remote') {
    if (!spec.url) return { skip: 'remote 型缺少 url' };
    const server = { type: 'remote', url: spec.url };
    // 1201 加：headers 只允许 {file:…}/{env:…} 引用（目录正本断言钉着），原样透传供端点鉴权。
    if (spec.headers && Object.keys(spec.headers).length) server.headers = JSON.parse(JSON.stringify(spec.headers));
    return { server };
  }
  const args = (spec.argsByRole && spec.argsByRole[role]) || spec.args || [];
  if (spec.exe) {
    const exe = expandEnv(spec.exe);
    if (!fs.existsSync(exe)) return { skip: '可执行文件不存在：' + exe };
    return { server: { type: 'local', command: [exe, ...args] } };
  }
  const platKey = process.platform + '-' + process.arch;
  const nativeRel = spec.nativeEntry && spec.nativeEntry[platKey];
  if (nativeRel) {
    const exe = path.join(vendoredRoot(caps.catalog), spec.pkg, ...nativeRel.split('/'));
    if (!fs.existsSync(exe)) return { skip: '预置原生入口不存在：' + exe + '（跑 --install）' };
    return { server: { type: 'local', command: [exe, ...args] } };
  }
  if (!spec.pkg || !spec.entry) return { skip: 'local 型缺少 pkg/entry 或 exe' };
  const entry = path.join(vendoredRoot(caps.catalog), spec.pkg, ...spec.entry.split('/'));
  if (!fs.existsSync(entry)) return { skip: '预置入口不存在：' + entry + '（跑 --install）' };
  if (!caps.nodeExe) return { skip: '本机找不到 node.exe' };
  return { server: { type: 'local', command: [caps.nodeExe, entry, ...args] } };
}

function generate(catalog, role, caps, existing) {
  const c = { catalog, nodeExe: caps && caps.nodeExe !== undefined ? caps.nodeExe : resolveNodeExe() };
  const servers = {};
  const skipped = [];
  const prev = (existing && existing.servers) || {};
  for (const [name, spec] of Object.entries(catalog.servers)) {
    const r = buildServer(name, spec, role, c);
    if (r.server) {
      // 人在 UI 里关掉的（enabled:false）保持关闭：否则解析器会把用户的开关拨回去。
      if (prev[name] && prev[name].enabled === false) r.server.enabled = false;
      servers[name] = r.server;
    } else skipped.push({ name, reason: r.skip });
  }
  return { mcp: { servers }, skipped, caps: c };
}

// ---- 渲染与落盘：只替换 mcp 值区间，其余字节原样保留 ----
function renderBlock(mcp, eol) {
  const json = JSON.stringify(mcp, null, 2);
  const indented = json.split('\n').map((l, i) => (i === 0 ? l : '  ' + l)).join(eol);
  return indented;
}

function spliceMcp(text, mcp) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const block = renderBlock(mcp, eol);
  const span = findMcpSpan(text);
  if (span) return text.slice(0, span.valueStart) + block + text.slice(span.valueEnd + 1);
  const root = skipWs(text, 0);
  if (text[root] !== '{') throw new Error('配置根不是对象，拒绝写入');
  const after = skipWs(text, root + 1);
  const tail = text[after] === '}' ? '' : ',';
  return text.slice(0, root + 1) + eol + '  "mcp": ' + block + tail + text.slice(root + 1);
}

// 键序无关：OpenChamber 会按自己的顺序重写配置，按 JSON.stringify 直比会把纯键序差报成漂移。
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = canonical(v[k]);
    return o;
  }
  return v;
}

function sameMcp(a, b) {
  return JSON.stringify(canonical(a === undefined ? null : a)) === JSON.stringify(canonical(b === undefined ? null : b));
}

function writeConfig(file, next) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const bak = file + '.bak-mcp-' + stamp;
  fs.copyFileSync(file, bak);
  fs.writeFileSync(file, next, 'utf8');
  return { bak };
}

// enabled:true 就是默认值：把它算成差异会报出「现与应一模一样」的假阳性，还会为了删一个默认值白写一次盘。
function stripDefaultEnabled(s) {
  if (!s || typeof s !== 'object' || s.enabled !== true) return s;
  const o = Object.assign({}, s);
  delete o.enabled;
  return o;
}

function normalizeMcp(m) {
  if (!m || typeof m !== 'object' || !m.servers) return m;
  const servers = {};
  for (const [k, v] of Object.entries(m.servers)) servers[k] = stripDefaultEnabled(v);
  return { servers };
}

// ---- 判据：配置里的 mcp 段必须等于「本机能力能跑起来的那一份」 ----
function diagnose(existing, want) {
  const problems = [];
  const have = normalizeMcp(existing || { servers: {} }).servers || {};
  const wantS = normalizeMcp(want).servers || {};
  for (const name of Object.keys(wantS)) {
    if (!have[name]) problems.push(`缺 ${name}：本机能力允许，配置里却没有`);
    else if (!sameMcp(have[name], wantS[name])) {
      problems.push(`${name} 不是本机可跑形态：现=${JSON.stringify(have[name])} 应=${JSON.stringify(wantS[name])}`);
    }
  }
  for (const name of Object.keys(have)) {
    if (!wantS[name]) problems.push(`多 ${name}：本机跑不起来或不该有（roles/凭据/依赖不满足），配置里却留着`);
  }
  for (const [name, s] of Object.entries(have)) {
    const head = Array.isArray(s.command) ? String(s.command[0] || '') : '';
    if (/(^|[\\/])npx(\.cmd|\.ps1)?$/i.test(head) || head.toLowerCase() === 'npx') {
      problems.push(`${name} 仍经 npx 壳启动：.cmd 内部要调 node，子进程 PATH 没有 node 就退 1（1111 示例企业A机实测）`);
    }
  }
  return problems;
}

function installPkgs(catalog, role) {
  const pkgs = Object.entries(catalog.servers)
    .filter(([, s]) => Array.isArray(s.roles) && s.roles.includes(role) && s.pkg && s.version)
    .map(([, s]) => `${s.pkg}@${s.version}`);
  if (!pkgs.length) { console.log('ℹ 本角色没有需要预置的 MCP 包'); return 0; }
  const dir = vendoredBase(catalog);
  fs.mkdirSync(dir, { recursive: true });
  const nodeExe = resolveNodeExe();
  if (!nodeExe) { console.error('⛔ 找不到 node.exe，无法预置'); return 2; }
  const npmCli = [ws('runtime', 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(nodeExe), 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((p) => fs.existsSync(p));
  if (!npmCli) { console.error('⛔ 找不到 npm-cli.js，无法预置'); return 2; }
  console.log('预置到: ' + dir);
  console.log('包    : ' + pkgs.join(' '));
  const r = spawnSync(nodeExe, [npmCli, 'install', '--no-audit', '--no-fund', '--prefix', dir, ...pkgs],
    { cwd: dir, stdio: 'inherit' });
  if (r.status !== 0) { console.error('⛔ npm install 退 ' + r.status); return 1; }
  console.log('✅ 预置完成');
  return 0;
}

// 配置同步用：把 src 内容落到 dst，但**保留 dst 现有的 mcp 段**。
// MCP 是机器本地的（依赖/凭据/角色各不相同），正本里不带它——否则每次 -Apply 都把目标机的手修冲掉，
// 这正是 1111「传过去又要修来修去」的回归通道。留底由调用方（sync_opencode_config.ps1）负责。
function preserveMcpInto(src, dst) {
  const srcText = fs.readFileSync(src, 'utf8');
  const srcCfg = parseJsonc(srcText);
  const dstExists = fs.existsSync(dst);
  const dstText = dstExists ? fs.readFileSync(dst, 'utf8') : null;
  const dstCfg = dstExists ? parseJsonc(dstText) : null;
  if (!dstCfg || !dstCfg.mcp) {
    if (srcCfg.mcp) throw new Error('正本带了 mcp 段：MCP 由 resolve_mcp.js 按机器生成，正本不该写死它');
    if (dstExists && srcText === dstText) return 'same';
    fs.writeFileSync(dst, srcText, 'utf8');
    return dstExists ? 'copied' : 'created';
  }
  const next = spliceMcp(srcText, dstCfg.mcp);
  parseJsonc(next);
  if (next === dstText) return 'same';
  fs.writeFileSync(dst, next, 'utf8');
  return 'kept-mcp';
}

function main() {
  const preserveDst = argv('--preserve-mcp-into');
  if (preserveDst) {
    const src = argv('--from');
    if (!src) { console.error('⛔ --preserve-mcp-into 需要配 --from <src>'); return 2; }
    try {
      const r = preserveMcpInto(path.resolve(src), path.resolve(preserveDst));
      console.log(`MCP 保留合并: ${r} → ${preserveDst}`);
      return 0;
    } catch (e) { console.error('⛔ MCP 保留合并失败: ' + e.message); return 1; }
  }
  const check = process.argv.includes('--check');
  const dryRun = process.argv.includes('--dry-run');
  const doInstall = process.argv.includes('--install');
  let catalog;
  try { catalog = loadCatalog(); } catch (e) {
    console.error('⛔ 读不到 MCP 目录正本: ' + e.message);
    return 2;
  }
  let role, roleSource;
  try {
    const r = resolveMachineRole(argv('--role') ? { role: argv('--role') } : {});
    role = r.role; roleSource = r.source;
  } catch (e) { console.error('⛔ 机器角色判不了: ' + (e.code || '') + ' ' + e.message); return 2; }

  if (doInstall) return installPkgs(catalog, role);

  const cfgPath = path.resolve(argv('--config') || activeConfigPath());
  // SYSTEM 身份下 homedir 指向 systemprofile：写进去的是影子配置，桌面客户端根本读不到（不报错的失败）。
  if (/systemprofile/i.test(cfgPath) && !argv('--config')) {
    console.error('⛔ 当前身份的配置位落在 systemprofile（SYSTEM 身份）：请以桌面用户身份跑，或用 --config 显式指定目标文件');
    return 2;
  }
  let text, cfg;
  try { text = fs.readFileSync(cfgPath, 'utf8'); cfg = parseJsonc(text); } catch (e) {
    console.error('⛔ 读不到/解析不了配置: ' + cfgPath + ' — ' + e.message);
    return 2;
  }
  const gen = generate(catalog, role, null, cfg.mcp);
  console.log(`角色  : ${role}（来源 ${roleSource}）`);
  console.log(`配置  : ${cfgPath}`);
  console.log(`node  : ${gen.caps.nodeExe || '(未找到)'}`);
  console.log('生成  : ' + (Object.keys(gen.mcp.servers).join(', ') || '(空)'));
  for (const s of gen.skipped) console.log(`跳过  : ${s.name} — ${s.reason}`);

  if (dryRun) { console.log('--- 将生成的 mcp 段 ---'); console.log(JSON.stringify(gen.mcp, null, 2)); return 0; }

  const problems = diagnose(cfg.mcp, gen.mcp);
  if (check) {
    if (!problems.length) { console.log('✅ MCP 段与本机能力一致'); return 0; }
    console.error('⛔ MCP 段与本机能力不符:');
    for (const p of problems) console.error('  ✗ ' + p);
    console.error('  修法＝runtime\\node\\node.exe publish-pipeline\\scripts\\resolve_mcp.js（缺依赖先 --install）');
    return 1;
  }
  if (sameMcp(normalizeMcp(cfg.mcp), normalizeMcp(gen.mcp))) { console.log('✅ 已一致，未写盘'); return 0; }
  const next = spliceMcp(text, gen.mcp);
  try {
    parseJsonc(next);
  } catch (e) { console.error('⛔ 生成结果解析不过，拒绝写入: ' + e.message); return 1; }
  const w = writeConfig(cfgPath, next);
  console.log('留底  : ' + w.bak);
  console.log('✅ 已写入 mcp 段（其余字节未动）');
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = {
  parseJsonc, findMcpSpan, spliceMcp, renderBlock, sameMcp, canonical,
  generate, buildServer, diagnose, loadCatalog, resolveNodeExe, activeConfigPath,
  normalizeMcp, stripDefaultEnabled, preserveMcpInto,
  vendoredBase, vendoredRoot, expandEnv, CATALOG_PATH, CONFIG_NAMES
};