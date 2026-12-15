'use strict';
// remote-fetch.js —— 「从客户机取回文件 → 逐文件校验 → 门禁子集 → 单笔提交」的核心实现（1207）。
//
// 传输正本＝8443 共享 HTTP（deploy_http_server.js）：
//   1) 公司机把本次文件清单写成 <ShareRoot>/fetch-requests/<runId>.json；
//   2) 命令队列让客户机先 GET /dl/fetch-requests/<runId>.json（命令体保持很小，避免
//      -EncodedCommand 撞 Windows 命令行长度上限），再逐文件 PUT /ul/<机器>/_fetch/<runId>/<rel>；
//   3) 客户机最后上传 <runId>.manifest.json（逐文件 sha256 + 字节数）；
//   4) 公司机从 return/<机器>/_fetch/<runId>/ 读回，先全量校验，再写工作空间同路径。
// 传输只走 8443：下行请求与上行文件都在同一条通道里，不需要 SMB / WinRM / ssh。
//
// 硬边界：
//   - 清单里的每个文件都必须同时通过 SHA256 与字节数；任一不一致立即失败，且不写工作空间。
//   - 先校验后写盘；写盘先复制到同目录临时件，全部成功后才 rename，避免半份文件。
//   - 门禁任一不过就停，绝不提交；--commit 只 add/commit 本次清单内的文件，且只有一笔提交。
//   - 任何失败都有明确退出码；不吞异常（CLI 会把原始错误打到 stderr）。

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const EXIT = Object.freeze({
  OK: 0,
  LOCAL_IO: 1,       // 本机读写失败（不是远端/校验/门禁问题）
  USAGE: 2,          // 参数或清单格式错误
  TRANSPORT: 3,      // 队列/回执/8443 传输失败或超时
  VERIFY: 4,         // SHA256/字节数/清单覆盖不一致
  GATE: 5,           // 门禁子集未通过
  COMMIT: 6,         // git add/commit 失败
});

const MACHINE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function normalizeRel(raw) {
  let rel = String(raw == null ? '' : raw).trim().replace(/\\/g, '/');
  while (rel.startsWith('./')) rel = rel.slice(2);
  if (!rel) return { ok: false, error: '空路径' };
  if (/^[A-Za-z]:/.test(rel) || rel.startsWith('/')) return { ok: false, error: '不允许绝对路径' };
  if (rel.includes('\0')) return { ok: false, error: '路径含 NUL' };
  const parts = rel.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return { ok: false, error: '路径含空段/./..' };
    if (part.toLowerCase() === '.git') return { ok: false, error: '不允许 .git 内部路径' };
  }
  return { ok: true, rel: parts.join('/') };
}

function parseListText(text) {
  const files = [];
  const errors = [];
  const seen = new Set();
  const lines = String(text == null ? '' : text).replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const n = normalizeRel(line);
    if (!n.ok) { errors.push(`第 ${i + 1} 行：${n.error}（${line}）`); continue; }
    if (seen.has(n.rel)) continue;
    seen.add(n.rel);
    files.push(n.rel);
  }
  return { files, errors };
}

function makeRunId(now) {
  const d = now instanceof Date ? now : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `fetch-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

function stagePaths(returnRoot, machine, runId) {
  const base = path.join(returnRoot, machine, '_fetch');
  return {
    stageDir: path.join(base, runId),
    manifestFile: path.join(base, `${runId}.manifest.json`),
  };
}

function psQuote(value) {
  return `'${String(value == null ? '' : value).replace(/'/g, "''")}'`;
}

// 生成客户机侧上传脚本。脚本本身保持 ASCII（路径清单走 /dl 请求文件），
// 这样经 wb_poll_inbox 的 -EncodedCommand 传递时不会被中文/引号放大。
function buildRemoteScript(opts) {
  const machine = String(opts.machine);
  const baseUrl = String(opts.baseUrl);
  const runId = String(opts.runId);
  const remoteRoot = String(opts.remoteRoot || 'D:\\path\\to\\workspace');
  const tokenFile = String(opts.remoteTokenFile || 'D:\\wbops\\machine-token.txt');
  const sharedTokenFile = String(opts.remoteSharedTokenFile || 'D:\\wbops\\channel-token.txt');
  return `$ErrorActionPreference = 'Continue'
$Machine = ${psQuote(machine)}
$BaseUrl = ${psQuote(baseUrl)}
$RunId = ${psQuote(runId)}
$Root = ${psQuote(remoteRoot)}
$TokenFile = ${psQuote(tokenFile)}
$SharedTokenFile = ${psQuote(sharedTokenFile)}
$ReqUrl = "$BaseUrl/dl/fetch-requests/$RunId.json"
$StageRel = "_fetch/$RunId"
$ManifestRel = "_fetch/$RunId.manifest.json"
$Curl = Join-Path $env:SystemRoot 'System32\\curl.exe'
if (-not (Test-Path -LiteralPath $Curl)) { $Curl = 'curl.exe' }

$token = $null
if (Test-Path -LiteralPath $TokenFile -PathType Leaf) {
  try { $token = ([IO.File]::ReadAllText($TokenFile)).Trim() } catch { Write-Output 'FETCH_REMOTE_ERROR token-unreadable'; exit 3 }
  if (-not $token) { Write-Output 'FETCH_REMOTE_ERROR token-empty'; exit 3 }
} elseif (Test-Path -LiteralPath $SharedTokenFile -PathType Leaf) {
  try { $token = ([IO.File]::ReadAllText($SharedTokenFile)).Trim() } catch { Write-Output 'FETCH_REMOTE_ERROR shared-token-unreadable'; exit 3 }
  if (-not $token) { Write-Output 'FETCH_REMOTE_ERROR shared-token-empty'; exit 3 }
} else { Write-Output 'FETCH_REMOTE_ERROR token-missing'; exit 3 }

function EncRel([string]$rel) {
  return (($rel -split '/') | ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/'
}
function PutFile([string]$local, [string]$remoteRel) {
  $url = "$BaseUrl/ul/$Machine/" + (EncRel $remoteRel)
  $out = & $Curl -sS --fail --noproxy '*' --max-time 600 -H "x-wb-token: $token" -T $local $url 2>&1
  if ($LASTEXITCODE -ne 0) { return (($out | Out-String).Trim()) }
  return $null
}
function SafeRel([string]$rel) {
  $r = ($rel -replace '\\\\','/').Trim()
  while ($r.StartsWith('./')) { $r = $r.Substring(2) }
  if (-not $r) { return $null }
  if ($r -match '^[A-Za-z]:' -or $r.StartsWith('/')) { return $null }
  $parts = $r -split '/'
  foreach ($p in $parts) { if (-not $p -or $p -eq '.' -or $p -eq '..') { return $null } }
  foreach ($p in $parts) { if ($p -ieq '.git') { return $null } }
  return ($parts -join '/')
}
function FullPath([string]$rel) {
  $p = Join-Path $Root ($rel -replace '/','\\')
  $full = [IO.Path]::GetFullPath($p)
  $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\\')
  if (-not ($full -eq $rootFull -or $full.StartsWith($rootFull + '\\'))) { return $null }
  return $full
}
function HashFile([string]$path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $fs = [IO.File]::OpenRead($path)
    try { return ([BitConverter]::ToString($sha.ComputeHash($fs))).Replace('-','').ToLowerInvariant() }
    finally { $fs.Dispose() }
  } finally { $sha.Dispose() }
}

$raw = & $Curl -sS --fail --noproxy '*' --max-time 120 -H "x-wb-token: $token" $ReqUrl 2>&1
if ($LASTEXITCODE -ne 0) { Write-Output ("FETCH_REMOTE_ERROR request-unreadable: " + (($raw | Out-String).Trim())); exit 3 }
try { $req = (($raw | Out-String) | ConvertFrom-Json) } catch { Write-Output 'FETCH_REMOTE_ERROR request-json'; exit 3 }
if ([string]$req.machine -ne $Machine) { Write-Output 'FETCH_REMOTE_ERROR request-machine-mismatch'; exit 3 }
if ([string]$req.runId -ne $RunId) { Write-Output 'FETCH_REMOTE_ERROR request-runid-mismatch'; exit 3 }

$wanted = New-Object System.Collections.Generic.List[string]
$missing = New-Object System.Collections.Generic.List[string]
$errors = New-Object System.Collections.Generic.List[string]
$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
function AddRel([string]$rel) {
  $safe = SafeRel $rel
  if (-not $safe) { $script:errors.Add("invalid-path: $rel"); return }
  if ($script:seen.Add($safe)) { $script:wanted.Add($safe) }
}
$reqFiles = @()
if ($null -ne $req.files) { $reqFiles = @($req.files) }
foreach ($f in $reqFiles) { AddRel ([string]$f) }
$reqDirs = @()
if ($null -ne $req.dirs) { $reqDirs = @($req.dirs) }
foreach ($d in $reqDirs) {
  $dsafe = SafeRel ([string]$d)
  if (-not $dsafe) { $errors.Add("invalid-dir: $d"); continue }
  $dpath = FullPath $dsafe
  if (-not $dpath -or -not (Test-Path -LiteralPath $dpath -PathType Container)) { $missing.Add("dir: $dsafe"); continue }
  $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\\')
  Get-ChildItem -LiteralPath $dpath -File -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
    $full = $_.FullName
    if ($full.StartsWith($rootFull + '\\')) {
      $rel = $full.Substring($rootFull.Length + 1) -replace '\\\\','/'
      if ($rel -notmatch '(^|/)\\.git(/|$)') { AddRel $rel }
    }
  }
}

$entries = New-Object System.Collections.Generic.List[object]
foreach ($rel in $wanted) {
  $full = FullPath $rel
  if (-not $full -or -not (Test-Path -LiteralPath $full -PathType Leaf)) { $missing.Add("file: $rel"); continue }
  try {
    $len = (Get-Item -LiteralPath $full).Length
    $hash = HashFile $full
  } catch { $errors.Add("hash-failed: $rel"); continue }
  $err = PutFile $full ($StageRel + '/' + $rel)
  if ($err) { $errors.Add("upload-failed: $rel :: $err"); continue }
  $entries.Add([ordered]@{ rel = $rel; sha256 = $hash; bytes = [long]$len })
}

$manifest = [ordered]@{
  schema = 1
  machine = $Machine
  runId = $RunId
  generatedAt = (Get-Date).ToString('o')
  requested = [ordered]@{ files = @($reqFiles); dirs = @($reqDirs) }
  files = $entries.ToArray()
  missing = $missing.ToArray()
  errors = $errors.ToArray()
}
$tmp = Join-Path $env:TEMP ('fetch-remote-' + $RunId + '.json')
[IO.File]::WriteAllText($tmp, ($manifest | ConvertTo-Json -Depth 8), [Text.UTF8Encoding]::new($false))
$merr = PutFile $tmp $ManifestRel
Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
if ($merr) { Write-Output ("FETCH_REMOTE_ERROR manifest-upload: " + $merr); exit 3 }
if ($missing.Count -gt 0 -or $errors.Count -gt 0) {
  Write-Output ("FETCH_REMOTE_INCOMPLETE files={0} missing={1} errors={2}" -f $entries.Count, $missing.Count, $errors.Count)
  exit 3
}
Write-Output ("FETCH_REMOTE_OK files={0}" -f $entries.Count)
exit 0
`;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function underRoot(root, child) {
  const r = path.resolve(root);
  const c = path.resolve(child);
  const a = process.platform === 'win32' ? r.toLowerCase() : r;
  const b = process.platform === 'win32' ? c.toLowerCase() : c;
  return b === a || b.startsWith(a + path.sep);
}

function safeJoin(root, rel) {
  const p = path.resolve(root, String(rel).replace(/\//g, path.sep));
  return underRoot(root, p) ? p : null;
}

function arrayOf(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

function verifyStaging(opts) {
  const { stageDir, manifestFile, plan } = opts;
  const errors = [];
  const files = [];
  if (!fs.existsSync(manifestFile)) {
    return { ok: false, files, errors: [`客户机清单缺失：${manifestFile}`] };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    return { ok: false, files, errors: [`客户机清单不是合法 JSON：${e.message}`] };
  }
  if (!manifest || manifest.schema !== 1) errors.push('清单 schema 不是 1');
  if (String(manifest && manifest.machine || '').toLowerCase() !== plan.machine) {
    errors.push(`清单 machine=${manifest && manifest.machine} 与请求 ${plan.machine} 不一致`);
  }
  if (String(manifest && manifest.runId || '') !== plan.runId) {
    errors.push(`清单 runId=${manifest && manifest.runId} 与请求 ${plan.runId} 不一致`);
  }
  const missing = arrayOf(manifest && manifest.missing);
  const remoteErrors = arrayOf(manifest && manifest.errors);
  for (const m of missing) errors.push(`客户机缺件：${m}`);
  for (const e of remoteErrors) errors.push(`客户机上传错误：${e}`);

  const seen = new Set();
  const entries = [];
  for (const raw of arrayOf(manifest && manifest.files)) {
    if (!raw || typeof raw !== 'object') { errors.push('清单 files 里有非对象条目'); continue; }
    const n = normalizeRel(raw.rel);
    if (!n.ok) { errors.push(`清单路径非法：${raw.rel}（${n.error}）`); continue; }
    if (seen.has(n.rel)) { errors.push(`清单重复文件：${n.rel}`); continue; }
    seen.add(n.rel);
    const sha = String(raw.sha256 || '').toLowerCase();
    if (!SHA256_RE.test(sha)) { errors.push(`清单 sha256 非法：${n.rel}`); continue; }
    const bytes = Number(raw.bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 0) { errors.push(`清单 bytes 非法：${n.rel}`); continue; }
    entries.push({ rel: n.rel, sha256: sha, bytes });
  }

  // 请求的文件必须全部出现在清单里；清单也不得夹带未请求的文件
  for (const rel of plan.files) {
    if (!seen.has(rel)) errors.push(`清单缺少请求文件：${rel}`);
  }
  const allowed = (rel) => plan.files.includes(rel) ||
    plan.dirs.some((d) => rel === d || rel.startsWith(d + '/'));
  for (const e of entries) {
    if (!allowed(e.rel)) errors.push(`清单文件不在请求范围：${e.rel}`);
  }
  if (plan.dirs.length && !entries.length) errors.push('请求目录下没有取回任何文件');
  if (!plan.files.length && !plan.dirs.length) errors.push('没有请求任何文件或目录');
  if (!entries.length && !errors.length) errors.push('没有取回任何文件');

  // 只有清单结构无误时才逐文件读盘校验，避免拿坏清单去碰路径
  if (!errors.length) {
    for (const e of entries) {
      const p = safeJoin(stageDir, e.rel);
      if (!p || !underRoot(stageDir, p)) { errors.push(`落点越界：${e.rel}`); continue; }
      let st;
      try { st = fs.statSync(p); } catch (err) { errors.push(`暂存文件缺失：${e.rel}`); continue; }
      if (!st.isFile()) { errors.push(`暂存路径不是文件：${e.rel}`); continue; }
      if (st.size !== e.bytes) { errors.push(`字节数不一致：${e.rel}（期望 ${e.bytes}，实际 ${st.size}）`); continue; }
      let got;
      try { got = sha256File(p); } catch (err) { errors.push(`读暂存文件失败：${e.rel}（${err.message}）`); continue; }
      if (got !== e.sha256) { errors.push(`SHA256 不一致：${e.rel}（期望 ${e.sha256}，实际 ${got}）`); continue; }
      files.push({ rel: e.rel, stagePath: p, sha256: got, bytes: st.size });
    }
  }
  return { ok: errors.length === 0, files, errors };
}

function copyVerifiedToWorkspace(wsRoot, files) {
  const temps = [];
  try {
    for (const f of files) {
      const dest = safeJoin(wsRoot, f.rel);
      if (!dest) throw new Error(`落点越界：${f.rel}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.fetch-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.copyFileSync(f.stagePath, tmp);
      temps.push({ tmp, dest });
    }
    for (const t of temps) fs.renameSync(t.tmp, t.dest);
    return { ok: true };
  } catch (e) {
    for (const t of temps) { try { fs.unlinkSync(t.tmp); } catch (_) { /* 清理失败不掩盖主错误 */ } }
    return { ok: false, error: e.message };
  }
}

function gateCommands(wsRoot) {
  const node = path.join(wsRoot, 'runtime', 'node', 'node.exe');
  const python = path.join(wsRoot, 'runtime', 'python', 'python.exe');
  return [
    { label: 'check_cron_prompt_contracts', exe: fs.existsSync(python) ? python : 'python', args: ['-B', '-X', 'utf8', path.join(wsRoot, '工具脚本', 'check_cron_prompt_contracts.py')] },
    { label: 'check_rule_integrity', exe: fs.existsSync(node) ? node : process.execPath, args: [path.join(wsRoot, 'publish-pipeline', 'scripts', 'check_rule_integrity.js')] },
    { label: 'check_doc_refs', exe: fs.existsSync(node) ? node : process.execPath, args: [path.join(wsRoot, 'publish-pipeline', 'scripts', 'check_doc_refs.js')] },
  ];
}

function cleanedEnv() {
  const env = Object.assign({}, process.env);
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR',
    'GIT_NAMESPACE', 'GIT_CONFIG_PARAMETERS']) delete env[key];
  return env;
}

function runGates(wsRoot, log) {
  const results = [];
  for (const g of gateCommands(wsRoot)) {
    if (log) log(`[fetch] gate ${g.label} ...`);
    const t0 = Date.now();
    const res = spawnSync(g.exe, g.args, {
      cwd: wsRoot, encoding: 'utf8', timeout: 300000, maxBuffer: 16 * 1024 * 1024, env: cleanedEnv(),
    });
    const ms = Date.now() - t0;
    const output = `${res.stdout || ''}${res.stderr || ''}`.trim();
    const ok = !res.error && res.status === 0;
    results.push({ label: g.label, ok, status: res.status, ms, output });
    if (log) log(`[fetch] gate ${g.label} ${ok ? 'OK' : 'FAIL'}（${ms}ms）`);
    if (!ok) {
      const reason = res.error ? res.error.message : `exit=${res.status}`;
      const tail = output.split(/\r?\n/).filter(Boolean).slice(-6).join('\n');
      return { ok: false, results, failed: g.label, error: `${g.label} ${reason}${tail ? '\n' + tail : ''}` };
    }
  }
  return { ok: true, results };
}

function gitExe(wsRoot) {
  const local = path.join(wsRoot, 'runtime', 'git', 'cmd', 'git.exe');
  return fs.existsSync(local) ? local : 'git';
}

function gitRun(wsRoot, args) {
  return spawnSync(gitExe(wsRoot), ['-C', wsRoot].concat(args), {
    encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024, env: cleanedEnv(),
  });
}

function commitFetched(wsRoot, rels, message, log) {
  if (!rels.length) return { ok: true, skipped: true, reason: '没有可提交的文件' };
  const add = gitRun(wsRoot, ['add', '--'].concat(rels));
  if (add.error || add.status !== 0) {
    return { ok: false, error: `git add 失败：${add.error ? add.error.message : (add.stderr || '').trim()}` };
  }
  const diff = gitRun(wsRoot, ['diff', '--cached', '--name-only', '--'].concat(rels));
  if (diff.error || diff.status !== 0) {
    return { ok: false, error: `git diff --cached 失败：${diff.error ? diff.error.message : (diff.stderr || '').trim()}` };
  }
  if (!String(diff.stdout || '').trim()) {
    return { ok: true, skipped: true, reason: '文件内容无变化，未产生提交' };
  }
  const commit = gitRun(wsRoot, ['commit', '-m', message, '--'].concat(rels));
  if (commit.error || commit.status !== 0) {
    const out = `${commit.stdout || ''}${commit.stderr || ''}`.trim();
    return { ok: false, error: `git commit 失败：${commit.error ? commit.error.message : out}` };
  }
  const head = gitRun(wsRoot, ['rev-parse', '--short', 'HEAD']);
  const sha = head.status === 0 ? String(head.stdout || '').trim() : '';
  if (log) log(`[fetch] commit ${sha || '(unknown sha)'}`);
  return { ok: true, sha, message };
}

function buildPlan(opts) {
  const errors = [];
  const machine = String(opts.machine || '').toLowerCase();
  if (!MACHINE_RE.test(machine)) errors.push(`--machine 非法：${opts.machine}`);
  const runId = String(opts.runId || makeRunId()).trim();
  if (!RUN_ID_RE.test(runId)) errors.push(`--run-id 非法：${runId}`);
  const files = [];
  const seen = new Set();
  for (const raw of arrayOf(opts.files)) {
    const n = normalizeRel(raw);
    if (!n.ok) { errors.push(`--files 非法：${raw}（${n.error}）`); continue; }
    if (!seen.has(n.rel)) { seen.add(n.rel); files.push(n.rel); }
  }
  const dirs = [];
  const dirSeen = new Set();
  for (const raw of arrayOf(opts.dirs)) {
    const n = normalizeRel(raw);
    if (!n.ok) { errors.push(`--dir 非法：${raw}（${n.error}）`); continue; }
    if (!dirSeen.has(n.rel)) { dirSeen.add(n.rel); dirs.push(n.rel); }
  }
  if (!files.length && !dirs.length) errors.push('必须给 --files、--list 或 --dir 至少一项');
  return { ok: errors.length === 0, errors, machine, runId, files, dirs };
}

function oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

function summarize(r) {
  const n = r.fetched || 0;
  const verify = r.verifyText || (r.verifyOk ? `PASS（${n}/${n} SHA256+字节）` : 'FAIL');
  const gate = r.gateText || (r.gateOk ? 'PASS（3/3）' : '未跑');
  const commit = r.commitText || (r.commitSha ? `提交 ${r.commitSha}` : (r.commitReason ? `未提交（${r.commitReason}）` : '未提交'));
  return oneLine(`取回 ${n} 个 | 校验 ${verify} | 门禁 ${gate} | ${commit}`);
}

function runFetch(opts, deps) {
  const log = opts.log || (() => {});
  const started = Date.now();
  const plan = buildPlan(opts);
  if (!plan.ok) {
    const result = { code: EXIT.USAGE, ok: false, fetched: 0, errors: plan.errors,
      summary: '取回 0 个 | 校验 未执行 | 门禁 未跑 | 未提交（参数错误）' };
    result.summaryDetail = plan.errors.join('；');
    return result;
  }
  const wsRoot = path.resolve(opts.wsRoot || path.join(__dirname, '..', '..'));
  const returnRoot = path.resolve(opts.returnRoot || 'D:\\path\\to\\ops-share\\wbops\\return');
  const shareRoot = path.resolve(opts.shareRoot || 'D:\\path\\to\\ops-share\\deploy');
  const sp = stagePaths(returnRoot, plan.machine, plan.runId);
  const request = {
    schema: 1,
    machine: plan.machine,
    runId: plan.runId,
    createdAt: new Date().toISOString(),
    files: plan.files,
    dirs: plan.dirs,
  };

  log(`[fetch] run=${plan.runId} machine=${plan.machine} files=${plan.files.length} dirs=${plan.dirs.length}`);

  if (opts.dryRun) {
    const target = [
      plan.files.length ? `${plan.files.length} 个文件` : '',
      plan.dirs.length ? `${plan.dirs.length} 个目录` : '',
    ].filter(Boolean).join(' + ');
    const result = {
      code: EXIT.OK, ok: true, fetched: plan.files.length, dryRun: true,
      plan, request, stageDir: sp.stageDir,
      summary: `干跑 | 将取回 ${target}（${plan.machine}） | 未校验/未跑门禁/未提交`,
    };
    log(`[fetch] dry-run：不写请求文件、不入队、不落盘；stage 将是 ${sp.stageDir}`);
    return result;
  }

  try {
    deps.writeRequest({ shareRoot, runId: plan.runId, request });
  } catch (e) {
    return { code: EXIT.LOCAL_IO, ok: false, fetched: 0, errors: [e.message],
      summary: '取回 0 个 | 校验 未执行 | 门禁 未跑 | 未提交（请求文件写入失败）' };
  }

  const script = buildRemoteScript({
    machine: plan.machine,
    baseUrl: opts.baseUrl || 'http://203.0.113.10:8443',
    runId: plan.runId,
    remoteRoot: opts.remoteRoot || 'D:\\path\\to\\workspace',
    remoteTokenFile: opts.remoteTokenFile,
    remoteSharedTokenFile: opts.remoteSharedTokenFile,
  });

  let queued;
  try {
    queued = deps.queueAndWait({
      machine: plan.machine,
      script,
      runId: plan.runId,
      timeoutSec: opts.timeoutSec || 900,
      waitSec: opts.waitSec || Math.min(1800, (opts.timeoutSec || 900) + 180),
      stageDir: sp.stageDir,
      manifestFile: sp.manifestFile,
      wsRoot,
      returnRoot,
    });
  } catch (e) {
    return { code: EXIT.TRANSPORT, ok: false, fetched: 0, errors: [e.message],
      summary: '取回 0 个 | 校验 未执行 | 门禁 未跑 | 未提交（传输异常）' };
  }
  if (!queued || !queued.ok) {
    const msg = queued && queued.error ? queued.error : '排队/等待回执失败';
    return { code: EXIT.TRANSPORT, ok: false, fetched: 0, errors: [msg], cmdId: queued && queued.cmdId,
      summary: `取回 0 个 | 校验 未执行 | 门禁 未跑 | 未提交（传输失败：${oneLine(msg.split(/\r?\n/)[0])}）` };
  }
  log(`[fetch] queued ${queued.cmdId}；回执已到，开始读客户机清单`);

  const verified = verifyStaging({ stageDir: sp.stageDir, manifestFile: sp.manifestFile, plan });
  if (!verified.ok) {
    log(`[fetch] 校验失败：${verified.errors.length} 项`);
    if (queued.receiptFailed) {
      const tail = queued.receipt && (queued.receipt.stderr || queued.receipt.stdout) || '';
      const lines = String(tail).trim().split(/\r?\n/).filter(Boolean).slice(-6);
      if (lines.length) log(`[fetch] 客户机回执：\n${lines.join('\n')}`);
    }
    const first = verified.errors[0] || '校验失败';
    return {
      code: EXIT.VERIFY, ok: false, fetched: 0, errors: verified.errors, cmdId: queued.cmdId,
      summary: `取回 0 个 | 校验 FAIL（${oneLine(first)}） | 门禁 未跑 | 未提交（校验失败）`,
    };
  }
  log(`[fetch] 校验 PASS：${verified.files.length} 个文件 SHA256+字节一致`);

  const copied = copyVerifiedToWorkspace(wsRoot, verified.files);
  if (!copied.ok) {
    return { code: EXIT.LOCAL_IO, ok: false, fetched: 0, errors: [copied.error], cmdId: queued.cmdId,
      summary: `取回 0 个 | 校验 PASS | 门禁 未跑 | 未提交（写工作空间失败：${oneLine(copied.error)}）` };
  }
  log(`[fetch] 已写入工作空间：${verified.files.length} 个`);

  try { deps.cleanupRequest({ shareRoot, runId: plan.runId }); } catch (_) { /* 清请求文件失败不影响已完成的取回 */ }

  const gates = deps.runGates ? deps.runGates(wsRoot) : runGates(wsRoot, log);
  if (!gates.ok) {
    return {
      code: EXIT.GATE, ok: false, fetched: verified.files.length, errors: [gates.error],
      cmdId: queued.cmdId, gateOk: false, gateText: `FAIL（${gates.failed}）`,
      summary: `取回 ${verified.files.length} 个 | 校验 PASS（${verified.files.length}/${verified.files.length}） | 门禁 FAIL（${gates.failed}） | 未提交（门禁失败）`,
    };
  }
  log(`[fetch] 门禁 PASS：3/3`);

  let commit = { ok: true, skipped: true, reason: '未带 --commit' };
  if (opts.commit) {
    const msg = opts.commitMessage || `取回 ${plan.machine} 文件（8443）：${verified.files.length} 个`;
    commit = deps.commitFiles ? deps.commitFiles(wsRoot, verified.files.map((f) => f.rel), msg) : commitFetched(wsRoot, verified.files.map((f) => f.rel), msg, log);
    if (!commit.ok) {
      return {
        code: EXIT.COMMIT, ok: false, fetched: verified.files.length, errors: [commit.error],
        cmdId: queued.cmdId, gateOk: true, commitOk: false,
        summary: `取回 ${verified.files.length} 个 | 校验 PASS（${verified.files.length}/${verified.files.length}） | 门禁 PASS（3/3） | 提交失败（${oneLine(commit.error)}）`,
      };
    }
  }

  const result = {
    code: EXIT.OK,
    ok: true,
    fetched: verified.files.length,
    files: verified.files.map((f) => f.rel),
    cmdId: queued.cmdId,
    verifyOk: true,
    gateOk: true,
    commitOk: commit.ok,
    commitSha: commit.sha || '',
    commitSkipped: !!commit.skipped,
    commitReason: commit.skipped ? commit.reason : '',
    elapsedMs: Date.now() - started,
  };
  result.summary = summarize(result);
  if (result.commitSkipped && opts.commit) {
    result.summary = `取回 ${verified.files.length} 个 | 校验 PASS（${verified.files.length}/${verified.files.length}） | 门禁 PASS（3/3） | 未提交（${commit.reason}）`;
  }
  log(`[fetch] 完成，耗时 ${result.elapsedMs}ms`);
  return result;
}

module.exports = {
  EXIT,
  normalizeRel,
  parseListText,
  makeRunId,
  stagePaths,
  buildRemoteScript,
  verifyStaging,
  copyVerifiedToWorkspace,
  runGates,
  commitFetched,
  buildPlan,
  summarize,
  runFetch,
  sha256File,
  safeJoin,
  underRoot,
};
