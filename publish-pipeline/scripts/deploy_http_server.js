// deploy_http_server.js -- company-side HTTP channel for customer machines (0929).
//
// WHY: the inter-segment ACL between customer VLAN (10.5.9.x) and this machine
// blocks SMB 445 (and ICMP); high TCP ports pass (measured: 4450 TCP open, but
// SMB-over-portproxy to self fails with error 58/59 -- loopback restriction).
// So both directions of the update channel move to plain HTTP on one port.
// Authority for the design: 规范/发布打包与迁移.md「内网客户机双向更新通道」.
//
// ROUTES (all except /health require header  x-wb-token: <token>):
//   GET  /health                     -> "ok" (no auth, for task liveness probe)
//   GET  /latest                     -> content of <ShareRoot>\updates\LATEST.txt
//   GET  /dl/<rel>                   -> stream file under <ShareRoot> (read-only downlink)
//   GET  /secret/<machine>/<file>    -> stream ONE file under <OpsRoot>\secrets\<machine>\ (per-machine
//                                       key rotation downlink, 0929; 404 "not configured" is normal when
//                                       no secret staged -- client sync treats it as skip, not error)
//   PUT  /ul/<machine>/<rel>         -> write file under <OpsRoot>\return\<machine>\ (uplink logs etc.)
//   PUT  /bundle/<machine>           -> store git bundle, then `git --git-dir=<bare> fetch <file> main:main`
//
// AUTH (1023, per-machine tokens):
//   - <machine-token-dir>\<machine>.txt (trimmed, non-empty) binds a caller to that machine.
//     All valid files are compared in constant time; a hit returns identity machine=<name>.
//   - /secret/<m>/..., /ul/<m>/..., /bundle/<m> and /dl/inbox(-user)/<m>/... are scoped to
//     the authenticated machine; a mismatch is 403. /latest and the other /dl/ resources
//     (updates/specs/cli/...) are readable by every authenticated identity.
//   - The shared --token-file is still accepted in non-strict mode (legacy) and is logged
//     once as a legacy-token warning. --require-machine-tokens rejects it with 401.
//   - Bad token entries (invalid file name, empty token, unreadable file) are ignored
//     with a one-time warning and never crash the channel. Missing shared token still
//     fails closed. Tokens are never written to the log.
//
// MACHINE WHITELIST = subdirs of <OpsRoot> except "return", "secrets", the machine-token
// directory and names starting with "_".
// Bare repo for a machine = first match of <OpsRoot>\<machine>\WorkbuddyWorkSpace-*.git
//
// SECURITY: internal LAN only; per-machine or shared token (constant-time compare); path
// traversal blocked by resolved-prefix check; upload size capped. No TLS by design
// (token crosses a trusted internal segment; revisit if that changes).
//
// RUN (company machine, scheduled task PublishCenter-DeployHttp, legacy name WorkBuddy-DeployHttp, desktop user):
//   runtime\node\node.exe publish-pipeline\scripts\deploy_http_server.js
// Options: --listen 0.0.0.0 --port <default ports.js svcPort('deployHttp')>
//          --ops-root D:/path/to/ops-share\wbops --share-root D:/path/to/ops-share\deploy
//          --token-file D:/path/to/ops-share\channel-token.txt
//          --machine-token-dir D:/path/to/ops-share\wbops\tokens   (default <ops-root>\tokens)
//          --require-machine-tokens                        (strict: shared token is 401)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const { WS_ROOT } = require('../lib/wsroot');
const ports = require('../auth-manager/ports');
const { waitForChange } = require('../lib/inbox-wait');

// 1106: manifests may be long-polled. Bounded so an idle fleet cannot pin an unbounded set
// of sockets on the shelf; over the cap the caller gets an immediate idle answer.
const MAX_MANIFEST_WAITERS = 16;
let manifestWaiters = 0;

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

const PORT = Number(arg('port', ports.svcPort('deployHttp')));
const LISTEN = arg('listen', '0.0.0.0');
const OPS_ROOT = path.resolve(arg('ops-root', 'D:\\path\\to\\ops-share\\wbops'));
const SHARE_ROOT = path.resolve(arg('share-root', 'D:\\path\\to\\ops-share\\deploy'));
const TOKEN_FILE = path.resolve(arg('token-file', path.join(path.dirname(OPS_ROOT), 'channel-token.txt')));
// Per-machine tokens live outside the repo on the company side; default sits inside OpsRoot
// so the existing share layout carries it, and machines() explicitly excludes this directory.
const MACHINE_TOKEN_DIR = path.resolve(arg('machine-token-dir', path.join(OPS_ROOT, 'tokens')));
// 严格模式的**正本＝config.json 的 deployHttp.requireMachineTokens**：常驻服务由计划任务
// WorkBuddy-DeployHttp（1103 起新名 PublishCenter-DeployHttp）起、由 svc_watchdog.ps1 用 Start-ScheduledTask 拉回来，两条路都不带命令行
// 参数——开关只写进任务动作＝仓外状态，换机或重建任务后会静默退回宽松模式（没人看得见）。
// 命令行留覆盖：--require-machine-tokens 强开；--no-require-machine-tokens 强关（排障用，用完撤）。
let CONFIG_ERROR = null;
const REQUIRE_MACHINE_TOKENS = (() => {
  if (process.argv.includes('--require-machine-tokens')) return true;
  if (process.argv.includes('--no-require-machine-tokens')) return false;
  // 环境变量给测试与临时排障用：夹具必须自己钉住宽松/严格，不能跟着公司机的 config 走
  // （1026 踩过——默认值搬进 config.json 后，「不带 flag＝宽松」这条假设在开了严格模式的
  //  公司机上直接把两套安全夹具跑成红）。
  const envv = String(process.env.WB_REQUIRE_MACHINE_TOKENS || '').trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(envv)) return true;
  if (['0', 'false', 'no', 'off'].includes(envv)) return false;
  try {
    const c = JSON.parse(fs.readFileSync(path.join(WS_ROOT, 'publish-pipeline', 'config.json'), 'utf8'));
    return !!(c.deployHttp && c.deployHttp.requireMachineTokens);
  } catch (e) {
    // 1029 P0/B1：config 读不到时**不能**静默退回宽松模式——旧共享令牌可写任意机器车道。
    // 这里 fail-closed 按严格模式起；确实要临时放宽用 --no-require-machine-tokens（有日志）。
    CONFIG_ERROR = e.message;
    log(`config.json 读不到（${e.message}）⇒ fail-closed：按严格模式起（只认按机令牌）`);
    return true;
  }
})();
const MACHINE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;     // token file names: one lowercase-safe path segment
const RETURN_ROOT = path.join(OPS_ROOT, 'return');
const LOG_FILE = path.join(path.dirname(OPS_ROOT), 'http-channel.log');
const MAX_UPLOAD = Number(arg('max-upload-mb', 4096)) * 1024 * 1024;  // first full bundle can be GB-scale
const GIT_EXE = (() => {
  const local = path.join(WS_ROOT, 'runtime', 'git', 'cmd', 'git.exe');
  return fs.existsSync(local) ? local : 'git';
})();

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch (_) { /* log must never kill the channel */ }
  process.stdout.write(line);
}

function readToken() {
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch (e) { return null; }
}

function digest(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest();
}

function digestEqual(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// One warning per distinct problem; token values are deliberately not part of the message.
const warnedTokenIssues = new Set();
function warnTokenOnce(key, msg) {
  if (warnedTokenIssues.has(key)) return;
  warnedTokenIssues.add(key);
  log('WARN ' + msg);
}

// Read every valid <machine>.txt. Invalid names, empty files and unreadable entries are
// skipped (one warning each) so a damaged token directory degrades to 401 for that machine
// instead of killing the channel. No cache: tests and rotations see the current files.
function readMachineTokens() {
  let entries;
  try {
    entries = fs.readdirSync(MACHINE_TOKEN_DIR, { withFileTypes: true });
  } catch (e) {
    if (e && e.code !== 'ENOENT') warnTokenOnce('dir:' + (e.code || e.message), `machine-token dir unreadable (${MACHINE_TOKEN_DIR}): ${e.code || e.message}`);
    return [];
  }
  const out = [];
  for (const d of entries) {
    if (!d.isFile() || !/\.txt$/i.test(d.name)) continue;
    const machine = d.name.slice(0, -4);
    if (machine !== machine.toLowerCase() || !MACHINE_RE.test(machine)) {
      // Never echo the file name here: a mistaken copy could be named after the token itself.
      warnTokenOnce('name:' + d.name, 'machine-token file ignored (invalid machine name; expected ^[a-z0-9][a-z0-9_-]{0,63}\\.txt$)');
      continue;
    }
    let raw;
    try { raw = fs.readFileSync(path.join(MACHINE_TOKEN_DIR, d.name), 'utf8').trim(); }
    catch (e) {
      warnTokenOnce('read:' + d.name, `machine-token file unreadable: ${d.name} (${e.code || e.message})`);
      continue;
    }
    if (!raw) {
      warnTokenOnce('empty:' + d.name, `machine-token file ignored (empty token): ${d.name}`);
      continue;
    }
    out.push({ machine, tokenDigest: digest(raw) });
  }
  // Deterministic order keeps duplicate-token resolution stable across requests.
  out.sort((a, b) => a.machine.localeCompare(b.machine));
  // 1029 B11：同一 token 绑到两台机器时身份不确定（旧实现字典序靠后者静默赢，真机会被 403）。
  // 整组作废并告警一次——宁可 401，也不要把 A 机的写操作记到 B 机。
  const byDigest = new Map();
  for (const entry of out) {
    const h = entry.tokenDigest.toString('hex');
    if (!byDigest.has(h)) byDigest.set(h, []);
    byDigest.get(h).push(entry.machine);
  }
  const dupGroups = [...byDigest.values()].filter((ms) => ms.length > 1);
  if (dupGroups.length) {
    const bad = new Set(dupGroups.flat());
    for (const ms of dupGroups) warnTokenOnce('dup:' + ms.slice().sort().join(','), `duplicate token for machines ignored (ambiguous identity): ${ms.join(', ')}`);
    return out.filter((e) => !bad.has(e.machine));
  }
  return out;
}

// Returns {mode:'machine', machine} | {mode:'shared'} | null. All token comparisons are
// constant-time; the machine loop does not early-exit so timing does not reveal which file hit.
let legacyWarned = false;
function authenticate(req) {
  const got = String(req.headers['x-wb-token'] || '');
  if (!got) return null;
  const gotDigest = digest(got);
  let hit = null;
  for (const entry of readMachineTokens()) {
    if (digestEqual(gotDigest, entry.tokenDigest)) hit = entry.machine;
  }
  if (hit) return { mode: 'machine', machine: hit };
  if (REQUIRE_MACHINE_TOKENS) return null;
  const want = readToken();
  if (!want) return null;                        // fail closed: no shared token file
  return digestEqual(gotDigest, digest(want)) ? { mode: 'shared' } : null;
}

function machineAllowed(auth, machine) {
  if (auth.mode === 'shared') return true;       // legacy behavior, warned in the request handler
  return auth.machine === machine;
}

function pathKey(p) {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  return pathKey(a) === pathKey(b);
}

// 1029 P0：作用域判定必须按**真实路径**。Windows 的 8.3 短名 `INBOX-~1` 指向
// `inbox-user`，字面目录名既不命中 URL 正则也不命中 dlLane ⇒ 任意客户机令牌可读
// 所有客户机的 inbox-user 车道（生产共享实测 200）。
const SHARE_ROOT_REAL = (() => { try { return fs.realpathSync.native(SHARE_ROOT); } catch (_e) { return path.resolve(SHARE_ROOT); } })();

function realPathOf(p) {
  try { return fs.realpathSync.native(p); } catch (_e) { return path.resolve(p); }
}

function underRoot(real, root) {
  const rel = path.relative(root, real);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

// 8.3 短名（`INBOX-~1`）与任何 `~<digits>` 结尾的段都拒绝：它们是同一目录的别名，
// 只会在作用域判定上制造第二套写法。
function hasShortNameSegment(rel) {
  return rel.split(/[\\/]+/).some((seg) => /~\d+$/.test(seg));
}

// If a resolved /dl/ file lands in a per-machine lane, return {lane, machine}.
// This is checked AFTER path resolution, so "updates/../inbox/b/..." cannot cross lanes.
function dlLane(file) {
  const rel = path.relative(SHARE_ROOT_REAL, file);
  if (!rel || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return null;
  const parts = rel.split(path.sep);
  if (parts.length < 2) return null;
  const lane = parts[0].toLowerCase();
  if (lane !== 'inbox' && lane !== 'inbox-user') return null;
  return { lane, machine: parts[1].toLowerCase() };
}

function machines() {
  try {
    return fs.readdirSync(OPS_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== 'return' && d.name !== 'secrets' && !d.name.startsWith('_')
        && !samePath(path.join(OPS_ROOT, d.name), MACHINE_TOKEN_DIR))
      .map((d) => d.name.toLowerCase());
  } catch (e) { return []; }
}

function bareRepo(machine) {
  const dir = path.join(OPS_ROOT, machine);
  try {
    const hit = fs.readdirSync(dir).find((n) => /^WorkbuddyWorkSpace-.*\.git$/i.test(n));
    if (!hit) return null;
    const p = path.join(dir, hit);
    // must actually be a git dir (protects against a misnamed plain folder)
    if (!fs.existsSync(path.join(p, 'HEAD'))) return null;
    return p;
  } catch (e) { return null; }
}

// resolved child of root, or null if it escapes
function safeJoin(root, rel) {
  const p = path.resolve(root, rel.replace(/^[/\\]+/, ''));
  const norm = path.resolve(root);
  return (p === norm || p.startsWith(norm + path.sep)) ? p : null;
}

function send(res, code, text, headers) {
  const body = Buffer.from(text == null ? '' : String(text));
  res.writeHead(code, Object.assign({ 'content-type': 'text/plain; charset=utf-8', 'content-length': body.length }, headers || {}));
  res.end(body);
}

function streamFile(res, file, extraHeaders) {
  const st = fs.statSync(file);
  res.writeHead(200, Object.assign({ 'content-type': 'application/octet-stream', 'content-length': st.size, 'last-modified': st.mtime.toUTCString() }, extraHeaders || {}));
  const rs = fs.createReadStream(file);
  // 1009 fix: with a bare .pipe(res), a client that aborts early left the read stream
  // open FOREVER (fd leak). The inbox poller GETs manifest.txt every 5 min, so handles
  // piled up until the file was locked and wb_cmd could no longer append. Always
  // release the fd when the response closes, normally or not.
  rs.on('error', () => { try { res.destroy(); } catch (e) {} });
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

// pipe request body to a temp file, then rename over the target; cb(err, size)
// 1029 B2：旧实现直接 createWriteStream(file) 截断旧文件；客户端中途断开还会 unlink，
// 把上一份好心跳/回执删掉，慢传期间别的进程也会读到半截 JSON。现在只写 <file>.tmp.*，
// 完整收完后原子 rename；失败只删 tmp。
function bodyToFile(req, file, cb) {
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  const out = fs.createWriteStream(tmp, { flags: 'wx' });
  let size = 0, settled = false;
  const finish = (err, n) => {
    if (settled) return;
    settled = true;
    if (err) {
      try { out.destroy(); } catch (_e) {}
      fs.unlink(tmp, () => {});
      cb(err);
      return;
    }
    fs.rename(tmp, file, (e) => {
      if (e) { fs.unlink(tmp, () => {}); cb(e); return; }
      cb(null, n);
    });
  };
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_UPLOAD && !settled) { req.destroy(); finish(new Error('upload exceeds cap')); }
  });
  req.on('error', () => finish(new Error('client aborted')));
  out.on('error', (e) => finish(new Error('write failed: ' + (e.code || e.message))));
  out.on('finish', () => finish(null, size));
  req.pipe(out);   // streams body to disk and ends the write stream on req end (finish -> cb)
}

function gitFetchBundle(bare, bundleFile, cb) {
  execFile(GIT_EXE, ['--git-dir', bare, 'fetch', '--no-tags', bundleFile, 'refs/heads/main:refs/heads/main'],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
    (err, stdout, stderr) => cb(err, String(stdout || '') + String(stderr || '')));
}

// ---- 1111 分发按企业裁剪（判据正本＝publish-pipeline/lib/share-scope.js，企业标＝share-scope.json，
//      机器↔企业＝auth-manager/client-scope.json；这里只调用，不抄第二份） ----
const SHARE_SCOPE_JSON = path.join(WS_ROOT, 'publish-pipeline', 'share-scope.json');
const RULES_MANIFEST_URL = /^\/dl\/rules\/manifest\.json$/;
const SPECS_MANIFEST_URL = /^\/dl\/specs\/manifest\.txt$/;
let scopeCache = { mtime: -1, cfg: null, lib: null, warned: '' };

function scopeCfg() {
  let st;
  try { st = fs.statSync(SHARE_SCOPE_JSON); } catch (e) { return null; }
  if (scopeCache.lib && scopeCache.mtime === st.mtimeMs) return scopeCache.cfg;
  let cfg = null;
  try {
    cfg = { json: JSON.parse(fs.readFileSync(SHARE_SCOPE_JSON, 'utf8')), lib: require('../lib/share-scope.js') };
    scopeCache = { mtime: st.mtimeMs, cfg, lib: cfg.lib, warned: '' };
  } catch (e) {
    if (scopeCache.warned !== e.message) {
      scopeCache.warned = e.message;
      log(`WARN share-scope unreadable (裁剪整层不生效，按旧行为整份发): ${e.message}`);
    }
    return null;
  }
  return cfg;
}

// 返回 null＝不接管（照旧流文件）；{refuse,code}＝拒发；{body}＝发按这台机裁过的清单
function scopeManifest(url, machine) {
  const cfg = scopeCfg();
  if (!cfg || cfg.json.enforce !== true) return null;      // 开关现读：开法见 规范/发布打包与迁移.md「裁剪现状」
  let f = null;
  if (RULES_MANIFEST_URL.test(url)) f = path.join(SHARE_ROOT, 'rules', 'manifest.json');
  else if (SPECS_MANIFEST_URL.test(url)) f = path.join(SHARE_ROOT, 'specs', 'manifest.txt');
  else return null;
  let raw;
  try { raw = fs.readFileSync(f, 'utf8'); } catch (e) { return null; }
  try {
    const keep = (rel) => cfg.lib.allowsFor(machine, String(rel).replace(/\\/g, '/')).ok;
    if (RULES_MANIFEST_URL.test(url)) {
      const j = JSON.parse(raw);
      const all = Array.isArray(j.files) ? j.files : [];
      j.files = all.filter((e) => keep(e.rel));
      j.scope = { machine, total: all.length, kept: j.files.length, enforce: true };
      log(`scope rules manifest machine=${machine} kept=${j.files.length}/${all.length}`);
      return { body: JSON.stringify(j) };
    }
    const lines = raw.split(/\r?\n/).filter((l) => l.trim());
    const kept = lines.filter((l) => keep(l.split('|')[0]));
    log(`scope specs manifest machine=${machine} kept=${kept.length}/${lines.length}`);
    return { body: kept.join('\n') + '\n' };
  } catch (e) {
    const code = (e && e.code) || '';
    if (['SCOPE_UNTAGGED', 'SCOPE_FILE_INVALID', 'SCOPE_TAG_INVALID', 'UNKNOWN_MACHINE',
         'SCOPE_FILE_MISSING'].indexOf(code) >= 0) {
      log(`ERROR scope refused ${code} machine=${machine} url=${url}: ${e && e.message}`);
      return { refuse: 'scope: ' + code, code: 503 };
    }
    log(`ERROR scope parse failed url=${url}: ${e && e.message}`);
    return { refuse: 'scope parse failed', code: 503 };
  }
}

function handleRequest(req, res, url, query) {
  if (!query) query = new URLSearchParams();
  const ip = (req.socket.remoteAddress || '?').replace('::ffff:', '');
  const done = (code, msg) => {
    log(`${code} ${req.method} ${url} from=${ip} ${msg || ''}`);
    try { return send(res, code, msg); } catch (e) { log(`send failed ${code} ${req.method} ${url}: ${e && e.message}`); }
  };

  if (req.method === 'GET' && url === '/health') return done(200, 'ok');
  const auth = authenticate(req);
  if (!auth) return done(401, 'bad token');
  if (auth.mode === 'shared' && !legacyWarned) {
    legacyWarned = true;
    log(`WARN legacy-token shared token accepted for ${req.method} ${url} from=${ip} (non-strict mode)`);
  }

  if (req.method === 'GET' && url === '/latest') {
    const f = path.join(SHARE_ROOT, 'updates', 'LATEST.txt');
    try { return done(200, fs.readFileSync(f, 'utf8').trim()); } catch (e) { return done(404, 'no LATEST.txt'); }
  }

  if (req.method === 'GET' && url.startsWith('/dl/')) {
    // Per-machine inbox lanes are the only scoped part of /dl/. Everything else
    // (updates/specs/cli/geo-*) stays a shared, authenticated read-only resource.
    const rel = url.slice(4);
    if (hasShortNameSegment(rel)) return done(403, 'short-name alias rejected');
    const inMachine = url.match(/^\/dl\/(?:inbox|inbox-user)\/([^/]+)(?:\/|$)/);
    if (inMachine && !machineAllowed(auth, inMachine[1].toLowerCase())) return done(403, 'machine scope');
    const file = safeJoin(SHARE_ROOT, rel);
    if (!file) return done(400, 'traversal');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return done(404, 'not found');
    // 1029 P0：按真实路径判作用域（8.3 短名、junction、符号链接都折算到同一目标）。
    const real = realPathOf(file);
    if (!underRoot(real, SHARE_ROOT_REAL)) return done(403, 'outside share');
    if (auth.mode === 'machine') {
      const lane = dlLane(real);
      if (lane && lane.machine !== auth.machine) return done(403, 'machine scope');
      // 1111 用户定「发往外部机的不要发跟对应企业无关的东西」：规则快车道与 specs 车道的清单
      //   过去是一份名单发给所有机器（示例企业A机每天收示例企业D任务书与示例企业D知识库正文，示例企业D机收示例企业A矩阵任务书）。
      //   现在按请求方的机器身份现裁——判据在 lib/share-scope.js（企业标＝share-scope.json，
      //   机器↔企业＝client-scope.json，都不在这里抄第二遍）。
      //   ⚠ 共享清单本身仍是同一份磁盘文件，任何一台机直接猜文件名照样能拿到原始文件；
      //     这一层只保证**清单不广告、正常同步不取**，服务端逐文件拦截属待办（见册内「裁剪现状」）。
      const scoped = scopeManifest(url, auth.machine);
      if (scoped) {
        if (scoped.refuse) return done(scoped.code, scoped.refuse);
        return done(200, scoped.body);
      }
    }
    // 1106: bounded long-poll for inbox manifests. Requests without wait/since keep the old
    // immediate semantics; only the poller opts in, and the answer is the same manifest.
    const isManifest = /\/(?:inbox|inbox-user)\/[^/]+\/manifest\.txt$/.test(url);
    if (isManifest) {
      const st = fs.statSync(real);
      const freshness = { 'x-wb-manifest-ms': String(Math.floor(st.mtimeMs)) };
      const waitSec = Math.max(0, Math.min(30, Number(query.get('wait')) || 0));
      const sinceMs = Number(query.get('since'));
      const seenLen = query.get('len') === null ? NaN : Number(query.get('len'));
      if (waitSec > 0 && Number.isFinite(sinceMs) && manifestWaiters < MAX_MANIFEST_WAITERS) {
        manifestWaiters++;
        let settled = false;
        const release = () => {
          if (settled) return;
          settled = true;
          manifestWaiters = Math.max(0, manifestWaiters - 1);
        };
        const ticket = waitForChange({ file: real, sinceMs, seenLen, waitMs: waitSec * 1000 }, (result) => {
          if (settled) return;
          if (result.changed) {
            try { streamFile(res, real, freshness); log(`200 GET ${url} wait=hit from=${ip}`); }
            catch (_e) { try { res.destroy(); } catch (_e2) {} }
            return release();
          }
          if (result.missing) {
            try { send(res, 404, 'not found'); } catch (_e) {}
            return release();
          }
          try { send(res, 204, 'idle', Object.assign({ 'x-wb-poll': 'idle' }, freshness)); } catch (_e) {}
          log(`204 GET ${url} wait=idle from=${ip}`);
          release();
        });
        res.on('close', () => { try { ticket.cancel(); } catch (_e) {} release(); });
        return;
      }
      log(`200 GET ${url} from=${ip} size=${st.size} wait=${waitSec}`);
      return streamFile(res, real, freshness);
    }
    log(`200 GET ${url} from=${ip} size=${fs.statSync(real).size}`);
    return streamFile(res, real);
  }

  if (req.method === 'GET' && url.startsWith('/secret/')) {
    // per-machine key downlink (0929): wbops\secrets\<machine>\<single-file-name>
    const rest = url.slice(8);
    const m2 = rest.match(/^([^/]+)\/([^/]+)$/);
    if (!m2) return done(400, 'usage /secret/<machine>/<file>');
    const machine = m2[1].toLowerCase();
    if (!machineAllowed(auth, machine)) return done(403, 'machine scope');
    if (!machines().includes(machine)) return done(404, 'no such machine');   // 404, not 403: don't confirm valid machine names here
    const dir = path.join(OPS_ROOT, 'secrets', machine);
    const file = safeJoin(dir, m2[2]);
    if (!file) return done(400, 'traversal');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return done(404, 'not configured');
    const real = realPathOf(file);
    if (!underRoot(real, realPathOf(dir))) return done(403, 'outside secret dir');
    log(`200 GET ${url} from=${ip} size=${fs.statSync(real).size}`);
    return streamFile(res, real);
  }

  if (req.method === 'PUT' && url.startsWith('/ul/')) {
    const rest = url.slice(4);                       // <machine>/<rel>
    const m = rest.match(/^([^/]+)\/(.+)$/);
    if (!m) return done(400, 'usage /ul/<machine>/<rel>');
    const machine = m[1].toLowerCase();
    if (!machineAllowed(auth, machine)) return done(403, 'machine scope');
    if (!machines().includes(machine)) return done(403, 'unknown machine');
    const file = safeJoin(path.join(RETURN_ROOT, machine), m[2]);
    if (!file) return done(400, 'traversal');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return bodyToFile(req, file, (err, size) => err ? done(500, err.message) : done(200, `stored ${size}`));
  }

  if (req.method === 'GET' && /^\/bundle\/[^/]+\/head$/.test(url)) {
    // 1106: advertise the bare repo's current main so the uploader can send an incremental
    // bundle (`git bundle create ... --not <sha>`). "none" means only a full bundle can work.
    const machine = url.split('/')[2].toLowerCase();
    if (!machineAllowed(auth, machine)) return done(403, 'machine scope');
    if (!machines().includes(machine)) return done(403, 'unknown machine');
    const bare = bareRepo(machine);
    if (!bare) return done(404, 'no bare repo for machine');
    return execFile(GIT_EXE, ['--git-dir', bare, 'rev-parse', '--verify', 'refs/heads/main'], { windowsHide: true }, (err, stdout) => {
      if (err) return done(200, 'none');
      return done(200, String(stdout || '').trim());
    });
  }

  if (req.method === 'PUT' && url.startsWith('/bundle/')) {
    const machine = url.slice(8).toLowerCase();
    if (!machineAllowed(auth, machine)) return done(403, 'machine scope');
    if (!machines().includes(machine)) return done(403, 'unknown machine');
    const bare = bareRepo(machine);
    if (!bare) return done(404, 'no bare repo for machine');
    const incDir = path.join(RETURN_ROOT, machine);
    fs.mkdirSync(incDir, { recursive: true });
    const bundleFile = path.join(incDir, `_incoming.${process.pid}.${Date.now()}.bundle`);
    return bodyToFile(req, bundleFile, (err, size) => {
      if (err) return done(500, err.message);
      gitFetchBundle(bare, bundleFile, (ferr, out) => {
        if (ferr) {
          fs.rename(bundleFile, path.join(incDir, 'rejected-' + Date.now() + '.bundle'), () => {
            // 1029 B7：rejected bundle 以前只增不减；保留最近 5 个取证，其余清理。
            try {
              const old = fs.readdirSync(incDir).filter((n) => /^rejected-.*\.bundle$/.test(n)).sort();
              for (const n of old.slice(0, Math.max(0, old.length - 5))) fs.unlinkSync(path.join(incDir, n));
            } catch (_e) {}
          });
          return done(500, 'git fetch failed: ' + out.slice(0, 500));
        }
        fs.rename(bundleFile, path.join(incDir, 'last.bundle'), () => {});
        log(`bundle ok machine=${machine} size=${size}`);
        return done(200, 'fetched ' + out.trim().slice(-200));
      });
    });
  }

  return done(404, 'no route');
}

const server = http.createServer((req, res) => {
  // 1029 P0：decodeURIComponent 单独 try——一个 `/%zz` 曾让整个 8443 进程 exit 1，
  // 所有客户机的轮询/回执同时中断。整个路由再包一层，任何同步异常只影响当前请求。
  let url;
  let query;
  try {
    const rawUrl = req.url || '/';
    url = decodeURIComponent(rawUrl.split('?')[0]);
    query = new URLSearchParams(rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '');
  } catch (e) {
    log(`400 malformed-url ${req.method} ${req.url}`);
    return send(res, 400, 'malformed url');
  }
  try {
    return handleRequest(req, res, url, query);
  } catch (e) {
    log(`500 ${req.method} ${url} ${e && e.message}`);
    try { send(res, 500, 'internal error'); } catch (_e) { /* client already gone */ }
  }
});

// HTTP 解析层错误（畸形请求行/头）也只回 400，不让 socket 错误冒成进程级异常。
server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch (_e) {}
});

readMachineTokens();   // surface damaged token files once at boot; never fatal
server.listen(PORT, LISTEN, () => log(`listening ${LISTEN}:${PORT} ops=${OPS_ROOT} share=${SHARE_ROOT} band=${ports.band()} machineTokens=${MACHINE_TOKEN_DIR} requireMachineTokens=${REQUIRE_MACHINE_TOKENS} (source=${process.argv.includes('--require-machine-tokens') ? 'cli' : (process.argv.includes('--no-require-machine-tokens') ? 'cli-off' : (process.env.WB_REQUIRE_MACHINE_TOKENS ? 'env' : (CONFIG_ERROR ? 'config-unreadable(fail-closed)' : 'config.json')))})`));
server.on('error', (e) => { log(`server error: ${e.message}`); process.exit(1); });
