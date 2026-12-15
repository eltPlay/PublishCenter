# pull_rules.ps1 -- CUSTOMER side of the "rules fast lane" (1102).
#
# WHAT IT DOES
#   GET <BaseUrl>/dl/rules/manifest.json, then install every rule file whose local SHA256
#   differs. Runs as SYSTEM from task PublishCenter-RulesPull-Daily at 04:20 -- after the
#   04:10 apply window and before the 04:30 class. (Legacy task name WorkBuddy-RulesPull-Daily
#   remains a fallback for machines awaiting the 1103 cutover window.)
#   04:10 apply window and before the 04:30 creation class -- so a rule edited on the
#   company machine yesterday afternoon is in force THIS morning instead of the day after.
#
# SAFETY RAILS
#   - company-machine guard (same shape as the other customer-side pullers)
#   - two phases: EVERY file is downloaded + hash-checked + syntax-checked in a staging
#     dir first; targets are touched only after the whole bundle passed (1102 D1 -- the
#     old loop replaced files as it went, so a bad third file left the first two applied
#     while the log said "nothing else was touched")
#   - apply failures roll the already-replaced files back from their backups, newest
#     first; a file that did not exist before is removed again
#   - protected paths (profiles/auth-state/input/out/node_modules + the official-site
#     config) are refused for the WHOLE bundle, reusing apply_update_package.py's list
#     (1102 D2 -- this lane used to be the only one without a protected-path gate)
#   - the previous copy is kept under _rules-backup\<ts>\<rel>
#   - writes are tmp + atomic replace, never a truncated target
#   - the file that lands is syntax-checked (.json parses, .py compiles) before it counts
#   - _geo-hotfix\state.json is MERGED, not replaced: apply_update_package.py keeps the
#     files named there instead of restoring the package copy. Without the overlay the
#     next apply silently reverts everything this lane delivered (1031 lesson).
#   - 1105 CROSS-LANE ANTI-DOWNGRADE (historical; geo-1008 retired 1208): _geo-hotfix\state.json
#     also records WHICH bundle delivered each file (builtAt/bundle/version). The rules lane and
#     geo-1008 used to share six files; whichever task ran last used to win. A file is still
#     SKIPPED when the local copy matches the ledger sha AND that bundle is NEWER than this
#     manifest. This also protects historical geo deliveries from a stale rules bundle.
#     -Force downgrades on purpose. Hand-edited files (sha != ledger) are never protected.
#   - 1207 BUNDLE-LEVEL ANTI-DOWNGRADE: a manifest whose version or builtAt is older than
#     what this machine already knows (installed VERSION.json / _rules\last_pull.json) is
#     REFUSED unless -Force, and the log lists every file that would be downgraded.
#     Per file, a local copy written after the manifest was built is skipped the same way.
#     (Real incident: the r38 package installed a 14,365 B taskbook, then a stale 11-17
#      rules manifest silently put the 57,743 B old one back. Dry-run showed it; the
#      scheduled task did not.)
#   - 1207 SELF-UPDATE: the roster contains this very file. The script re-execs from a temp
#     copy before doing anything, so the running process never replaces its own source.
#     ⚠ This file MUST stay UTF-8 with BOM: PS 5.1 reads a no-BOM file as GBK, and a Chinese
#     comment near EOF can then produce a stray backtick that swallows the next line
#     (`$consistencyChecker = ...`), leaving the tail with an unset variable and exit 1
#     after all 9 files were already written. That was the observed customer-machine bug.
#
# EXIT CODES: 0 ok (installed/unchanged/skipped) / 1 bad hash, syntax, or REFUSED downgrade
#             / 2 setup problem / 3 company machine guard
#
# USAGE (customer machine)
#   powershell -NoProfile -ExecutionPolicy Bypass -File pull_rules.ps1
#   -DryRun     show the plan, write nothing (an older manifest still exits 1: it would refuse)
#   -Force      explicitly allow an older manifest or older per-file content
#   -WsRoot D:/path/to/workspace
param(
  [string]$BaseUrl   = 'http://203.0.113.10:8443',
  [string]$TokenFile = 'D:\wbops\channel-token.txt',
  [string]$MachineTokenFile = 'D:\wbops\machine-token.txt',
  [string]$WsRoot    = 'D:/path/to/workspace',
  [switch]$Force,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# 1207: run from a temp copy. The rules roster ships pull_rules.ps1 itself; replacing the
# file that the host is currently executing used to leave the tail with an unset variable
# and exit 1 after the files were already written. The copy is the process, the workspace
# file is just another target, and the exit code propagates unchanged.
if ($env:PULL_RULES_EXEC_COPY -ne '1' -and $PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {
  $selfCopy = Join-Path ([IO.Path]::GetTempPath()) ('pull_rules-' + [guid]::NewGuid().ToString('N') + '.ps1')
  try {
    Copy-Item -LiteralPath $PSCommandPath -Destination $selfCopy -Force
    $env:PULL_RULES_EXEC_COPY = '1'
    $psExe = 'powershell.exe'
    try { $psExe = (Get-Process -Id $PID).Path } catch { }
    if (-not $psExe) { $psExe = 'powershell.exe' }
    # 1208 修复干跑 bug：直接把 @PSBoundParameters 摊给 native exe（-File）时，[switch] 会被
    # 转成字符串 "True" 一起送过去（-DryRun True），子进程报
    # `Cannot convert value "System.String" to SwitchParameter` 退 1——只能靠
    # PULL_RULES_EXEC_COPY=1 手绕。这里显式拼参数：开关只送名字、带值参数逐个原样送。
    $reArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $selfCopy)
    foreach ($k in $PSBoundParameters.Keys) {
      $v = $PSBoundParameters[$k]
      if ($v -is [System.Management.Automation.SwitchParameter]) {
        if ($v.IsPresent) { $reArgs += ('-' + $k) }
      } elseif ($null -ne $v -and [string]$v -ne '') {
        $reArgs += @(('-' + $k), [string]$v)
      }
    }
    & $psExe @reArgs
    $rc = $LASTEXITCODE
    if ($null -eq $rc) { $rc = 1 }
    exit $rc
  } finally {
    Remove-Item Env:\PULL_RULES_EXEC_COPY -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $selfCopy -Force -ErrorAction SilentlyContinue
  }
}

# Company machine is the authority; never let it "pull from itself" (it would also
# overwrite the working tree with stale share copies).
# PULL_RULES_TEST_ALLOW_COMPANY is set only by automated fixtures (test-rules-lane.js).
if ($env:PULL_RULES_TEST_ALLOW_COMPANY -ne '1' -and (Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' })) {
  Write-Host '[x] PublishCenter-DeployHttp (legacy WorkBuddy-DeployHttp) task found: this is the COMPANY machine. Aborting.'
  exit 3
}
if (-not (Test-Path $WsRoot)) { Write-Host "[x] workspace not found: $WsRoot (pass -WsRoot)"; exit 2 }

# Per-machine token wins when present; an existing empty file must fail, not fall back.
$token = $null
if (Test-Path -LiteralPath $MachineTokenFile -PathType Leaf) {
  try { $token = ([IO.File]::ReadAllText($MachineTokenFile)).Trim() }
  catch { Write-Host "[x] machine token unreadable: $MachineTokenFile"; exit 2 }
  if (-not $token) { Write-Host "[x] machine token file empty: $MachineTokenFile"; exit 2 }
} else {
  if (-not (Test-Path -LiteralPath $TokenFile)) { Write-Host "[x] token file missing: $TokenFile"; exit 2 }
  $token = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
}
$hdr = @{ 'x-wb-token' = $token }

$logDir = Join-Path $WsRoot '_rules'
# 1208：干跑＝零写盘（整棵工作空间一字节不变，回归断言按快照比）。连 _rules 目录也不建。
if (-not $DryRun) { New-Item -ItemType Directory -Force $logDir | Out-Null }
$logPath = Join-Path $logDir 'pull.log'
function Say([string]$m) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m
  Write-Host $line
  if (-not $DryRun) { Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8 }
}

function Get-RemoteBytes([string]$url) {
  $r = Invoke-WebRequest -Uri $url -Headers $hdr -UseBasicParsing -TimeoutSec 60
  # RawContentStream bytes are exact; .Content on text would re-encode.
  $ms = New-Object IO.MemoryStream
  $r.RawContentStream.Position = 0
  $r.RawContentStream.CopyTo($ms)
  return $ms.ToArray()
}
function Get-DlUrl([string]$rel) {
  # PS 5.1 has no Join-String -- build the escaped path with [string]::Join.
  $parts = @($rel -split '/') | ForEach-Object { [uri]::EscapeDataString($_) }
  return [string]::Join('/', $parts)
}
function Sha256OfFile([string]$p) { return (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLower() }

# 1) wait (briefly) while the 04:10 apply is still writing the same tree. Atomic writes
#    mean nothing gets torn, but a pull finishing BEFORE apply would just be reverted.
# 1103 task-name migration: new PublishCenter-* name first, legacy WorkBuddy-* fallback.
$applyTaskNames = @('PublishCenter-ShareSync-ApplyDaily', 'WorkBuddy-ShareSync-ApplyDaily', 'WorkBuddy-ShareSync-MondayApply')
$applyTask = $null
$applyTaskName = $null
foreach ($n in $applyTaskNames) {
  $applyTask = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
  if ($applyTask) { $applyTaskName = $n; break }
}
if ($applyTask -and -not $DryRun) {
  for ($i = 0; $i -lt 12; $i++) {
    $t = Get-ScheduledTask -TaskName $applyTaskName -ErrorAction SilentlyContinue
    if (-not $t -or $t.State -ne 'Running') { break }
    Say ('waiting: ' + $applyTaskName + ' still running (' + ($i + 1) + '/12)')
    Start-Sleep -Seconds 30
  }
}

# 2) manifest
$manifestUrl = $BaseUrl + '/dl/rules/' + [uri]::EscapeDataString('manifest.json')
try { $raw = Get-RemoteBytes $manifestUrl }
catch { Say ('[x] manifest fetch failed: ' + $_.Exception.Message); exit 2 }
$mf = ([Text.Encoding]::UTF8.GetString($raw)) | ConvertFrom-Json
$rulesFiles = @($mf.files)
$files = @($rulesFiles)
$rulesTotal = $files.Count
if ($files.Count -eq 0) { Say '[x] manifest lists no files -- refusing to run on an empty bundle'; exit 2 }
Say ('manifest: channel=' + $mf.channel + ' version=' + $mf.version + ' files=' + $files.Count + ' built=' + $mf.builtAt)

# 1208: specs 通道（AGENTS.md + 规范/*.md）。与 rules 用同一套清单级/逐文件防降级闸：
# 清单版本比本机已知版本旧就整条 specs 拒收（rules 照常），本机文件比清单新就逐件跳过。
# 清单头：# specs-manifest version=<v> builtAt=<iso> sourceRef=<ref> files=<n>
$specsFiles = @()
$specsVer = $null
$specsBuiltRaw = $null
$specsBuilt = $null
$specsRefused = $false
$specsLegacy = $false
$specsManifestUrl = $BaseUrl + '/dl/specs/' + [uri]::EscapeDataString('manifest.txt')
try {
  $sraw = Get-RemoteBytes $specsManifestUrl
  $slines = @(([Text.Encoding]::UTF8.GetString($sraw)) -split "`r?`n" | Where-Object { $_ -and $_.Trim() })
  if ($slines.Count -gt 0) {
    $head = $slines[0].Trim()
    $start = 0
    if ($head -match '^#\s*specs-manifest\b') {
      $start = 1
      $tokens = ($head -replace '^#\s*specs-manifest\s*', '') -split '\s+'
      foreach ($tok in $tokens) {
        if ($tok -match '^([^=]+)=(.*)$') {
          switch ($matches[1]) {
            'version'   { $specsVer = $matches[2] }
            'builtAt'   { $specsBuiltRaw = $matches[2] }
            default     { }
          }
        }
      }
    } else {
      $specsLegacy = $true
    }
    for ($i = $start; $i -lt $slines.Count; $i++) {
      $ln = $slines[$i].Trim()
      if (-not $ln -or $ln.StartsWith('#')) { continue }
      $parts = $ln -split '\|'
      if ($parts.Count -lt 2) { continue }
      $rel = $parts[0].Trim() -replace '\\', '/'
      if (-not $rel) { continue }
      $specsFiles += [pscustomobject]@{
        rel = $rel; sha256 = $parts[1].Trim().ToLower(); channel = 'specs'
        builtAt = $specsBuiltRaw; newerManifest = $false
        fetchRel = (Split-Path $rel -Leaf)
      }
    }
    Say ('specs manifest: version=' + $(if ($specsVer) { $specsVer } else { '(无，旧格式)' }) +
         ' files=' + $specsFiles.Count + ' built=' + $specsBuiltRaw)
    if ($specsLegacy) { Say '[!] specs manifest 没有 version 头（旧格式）：本轮不做 specs 清单级防降级，仍按哈希安装' }
  }
} catch {
  Say ('[!] specs manifest fetch failed (rules continue): ' + $_.Exception.Message)
}

# 3) plan + staging: NOTHING under the workspace is touched until every file passed.
#    1102 D1: the old loop applied while planning; a later bad hash left a half bundle
#    while the log claimed "nothing else was touched".
#    1102 D2: protected paths refuse the whole bundle (same list as apply_update_package.py).
#    The marked block is extracted verbatim by test-rules-lane.js -- keep it self-contained.
# === RULES-APPLY-BEGIN ===
$PROTECTED_PREFIXES = @('profiles/', 'auth-state/', 'input/', 'out/', 'node_modules/', '_update-backup/')
$PROTECTED_FILES    = @('sites/official-site/config.json')
function Test-ProtectedRel([string]$rel) {
  $n = ($rel -replace '\\', '/').Trim().ToLowerInvariant()
  if (-not $n) { return '' }
  $candidates = @($n)
  $pipe = 'publish-pipeline/'
  if ($n.StartsWith($pipe)) { $candidates += $n.Substring($pipe.Length) }
  foreach ($c in $candidates) {
    foreach ($f in $PROTECTED_FILES) { if ($c -eq $f) { return $f } }
    foreach ($p in $PROTECTED_PREFIXES) {
      $base = $p.TrimEnd('/')
      if ($c -eq $base -or $c.StartsWith($p)) { return $p }
    }
  }
  return ''
}

$ts     = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = Join-Path $WsRoot ('_rules-backup\' + $ts)
$staged = @(); $applied = @(); $unchanged = @(); $bad = @(); $badSyn = @(); $skippedOlder = @(); $skippedNewer = @()

# 1105 CROSS-LANE ANTI-DOWNGRADE. Read the shared hotfix ledger before planning: it records,
# per file, the sha this machine last received from ANY hotfix bundle plus that bundle's
# builtAt/channel. Historically the rules lane and geo-1008 shared six files and the last task
# to run used to win (04:20 rules reverted a 04:10 geo delivery, and the next morning's geo
# reverted rules). geo-1008 retired 1208; the same skip rule now protects historical geo
# deliveries from a stale rules bundle.
# Skip rule: the local copy still equals the ledger sha (nobody edited it by hand) AND the
# ledger's bundle is newer than this manifest. -Force downgrades on purpose.
$statePath = Join-Path $WsRoot '_geo-hotfix\state.json'
$prevFiles = @{}
if (Test-Path -LiteralPath $statePath) {
  try {
    $prev = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($p in $prev.files.PSObject.Properties) {
      $prevFiles[$p.Name] = @{
        sha256   = [string]$p.Value.sha256
        builtAt  = [string]$p.Value.builtAt
        bundle   = [string]$p.Value.bundle
        version  = [string]$p.Value.version
      }
    }
  } catch { }
}
function ConvertTo-HotfixUtc([string]$s) {
  if (-not $s) { return $null }
  try { return ([datetimeoffset]::Parse($s, [Globalization.CultureInfo]::InvariantCulture)).UtcDateTime } catch { return $null }
}
$bundleTs = ConvertTo-HotfixUtc ([string]$mf.builtAt)
$specsBuilt = ConvertTo-HotfixUtc $specsBuiltRaw

# 1207 BUNDLE-LEVEL ANTI-DOWNGRADE. The package and the rules manifest are two channels;
# before this gate a stale rules manifest could silently unwind a newer update package
# (r38 installed a 14,365 B taskbook, the 11-17 manifest put the 57,743 B old one back).
# "Local known" = installed VERSION.json + the previous successful pull (_rules\last_pull.json).
# 1208: two version generations. Current `<YYYY.MM.DD>.<N>` is always newer than legacy
# `<YYYY.MM.DD>-r<N>`; compare within a generation by (date, N) / (global N).
function Get-RuleVerKey([string]$v) {
  $s = ([string]$v).Trim()
  $m = [regex]::Match($s, '^\d{4}\.\d{2}\.\d{2}\.(\d{4,})$')
  if ($m.Success) { return ,@(1, 0, 0, 0, [long]$m.Groups[1].Value) }
  $m = [regex]::Match($s, '^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$')
  if ($m.Success) {
    return ,@(0, [int]$m.Groups[1].Value, [int]$m.Groups[2].Value,
               [int]$m.Groups[3].Value, [int]$m.Groups[4].Value)
  }
  return $null
}
function Compare-RuleVer([string]$a, [string]$b) {
  $ka = Get-RuleVerKey $a
  $kb = Get-RuleVerKey $b
  if ($null -eq $ka -or $null -eq $kb) { return $null }
  for ($i = 0; $i -lt 5; $i++) {
    if ($ka[$i] -lt $kb[$i]) { return -1 }
    if ($ka[$i] -gt $kb[$i]) { return 1 }
  }
  return 0
}
$localVer = $null
$verJson = Join-Path $WsRoot 'publish-pipeline\VERSION.json'
if (Test-Path -LiteralPath $verJson) {
  try { $localVer = [string]((Get-Content -LiteralPath $verJson -Raw -Encoding UTF8 | ConvertFrom-Json).version) } catch { }
}
$lastVer = $null; $lastBuilt = $null; $lastBuiltRaw = $null
$specsLastVer = $null; $specsLastBuilt = $null
$lastPullPath = Join-Path $WsRoot '_rules\last_pull.json'
if (Test-Path -LiteralPath $lastPullPath) {
  try {
    $lp = Get-Content -LiteralPath $lastPullPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $lastVer = [string]$lp.version
    $lastBuiltRaw = [string]$lp.builtAt
    $lastBuilt = ConvertTo-HotfixUtc $lastBuiltRaw
    $specsLastVer = [string]$lp.specsVersion
    $specsLastBuilt = ConvertTo-HotfixUtc ([string]$lp.specsBuiltAt)
  } catch { }
}
$mfVer = [string]$mf.version
$knownVer = $null
foreach ($v in @($localVer, $lastVer, $specsLastVer)) {
  if (-not $v) { continue }
  if (-not $knownVer) { $knownVer = $v; continue }
  $c = Compare-RuleVer $v $knownVer
  if ($null -ne $c -and $c -gt 0) { $knownVer = $v }
}
$knownBuilt = $lastBuilt
if ($specsLastBuilt -and (-not $knownBuilt -or $specsLastBuilt -gt $knownBuilt)) { $knownBuilt = $specsLastBuilt }
$olderWhy = @()
if ($knownVer -and $mfVer) {
  $c = Compare-RuleVer $mfVer $knownVer
  if ($null -ne $c -and $c -lt 0) { $olderWhy += ('version ' + $mfVer + ' < local ' + $knownVer) }
}
if ($knownBuilt -and $bundleTs -and $bundleTs -lt $knownBuilt) {
  $olderWhy += ('builtAt ' + [string]$mf.builtAt + ' < local ' + $lastBuiltRaw)
}
$manifestIsNewer = $false
if ($knownVer -and $mfVer) {
  $cv = Compare-RuleVer $mfVer $knownVer
  if ($null -ne $cv -and $cv -gt 0) { $manifestIsNewer = $true }
}
if ($olderWhy.Count -gt 0) {
  $would = @()
  foreach ($f in $files) {
    $rel = [string]$f.rel
    if (-not $rel) { continue }
    $target = Join-Path $WsRoot ($rel -replace '/', '\')
    if (Test-Path -LiteralPath $target) {
      if ((Sha256OfFile $target) -ne ([string]$f.sha256).ToLower()) { $would += $rel }
    } else {
      $would += ($rel + ' (new)')
    }
  }
  if (-not $Force) {
    Say '[x] REFUSED: rule manifest is OLDER than this machine already has -- nothing was written'
    foreach ($w in $olderWhy) { Say ('      ' + $w) }
    Say ('      would replace/create ' + $would.Count + ' file(s):')
    foreach ($w in $would) { Say ('      - ' + $w) }
    Say '      re-run with -Force only if you really mean to downgrade'
    if ($DryRun) { Say 'DRY RUN - would refuse; nothing written' }
    exit 1
  }
  Say '[!] -Force: applying an older manifest on purpose:'
  foreach ($w in $olderWhy) { Say ('      ' + $w) }
}

# 1208 specs 清单级防降级：specs 旧只拒 specs，不拖累已经通过闸的 rules。
if ($specsFiles.Count -gt 0) {
  $specsOlder = @()
  if ($knownVer -and $specsVer) {
    $cs = Compare-RuleVer $specsVer $knownVer
    if ($null -ne $cs -and $cs -lt 0) { $specsOlder += ('version ' + $specsVer + ' < local ' + $knownVer) }
  }
  if ($knownBuilt -and $specsBuilt -and $specsBuilt -lt $knownBuilt) {
    $specsOlder += ('builtAt ' + $specsBuiltRaw + ' < local ' + $lastBuiltRaw)
  }
  $specsIsNewer = $false
  if ($knownVer -and $specsVer) {
    $cs = Compare-RuleVer $specsVer $knownVer
    if ($null -ne $cs -and $cs -gt 0) { $specsIsNewer = $true }
  }
  if ($specsOlder.Count -gt 0) {
    if (-not $Force) {
      Say '[x] REFUSED: specs manifest is OLDER than this machine already has -- specs channel skipped (rules still apply)'
      foreach ($w in $specsOlder) { Say ('      ' + $w) }
      $specsRefused = $true
    } else {
      Say '[!] -Force: applying an older specs manifest on purpose:'
      foreach ($w in $specsOlder) { Say ('      ' + $w) }
    }
  }
  if (-not $specsRefused) {
    foreach ($sf in $specsFiles) { $sf.newerManifest = $specsIsNewer }
    # 一文件一车道：同一 rel 出现在两份清单且哈希不同＝名单漂了，整条 specs 拒收
    $ruleShas = @{}
    foreach ($rf in $files) { $ruleShas[[string]$rf.rel] = ([string]$rf.sha256).ToLower() }
    foreach ($sf in $specsFiles) {
      if ($ruleShas.ContainsKey($sf.rel) -and $ruleShas[$sf.rel] -ne $sf.sha256) {
        Say ('[x] specs/rules 清单冲突（同一文件两种哈希）：' + $sf.rel)
        $specsRefused = $true
      }
    }
    if ($specsRefused) {
      Say '[x] REFUSED: specs channel skipped (roster conflict); rules still apply'
    } else {
      foreach ($sf in $specsFiles) { $files += $sf }
    }
  }
}

foreach ($f in $files) {
  $rel = [string]$f.rel
  # manifest comes over the wire: never let it name a path outside the workspace
  if (-not $rel -or $rel -match '^[/\\]' -or $rel -match '\.\.' -or $rel -match ':' -or $rel -match '^[A-Za-z]:') {
    $bad += ('unsafe rel in manifest: ' + $rel); continue
  }
  $guard = Test-ProtectedRel $rel
  if ($guard) {
    $bad += ('protected path in manifest: ' + $rel + ' (matched ' + $guard + ')'); continue
  }
  $target = Join-Path $WsRoot ($rel -replace '/', '\')
  $want   = ([string]$f.sha256).ToLower()
  # specs entries carry their own builtAt/version/provenance; rules entries fall back to $mf.
  $entryTs = if ($f.builtAt) { ConvertTo-HotfixUtc ([string]$f.builtAt) } else { $bundleTs }
  $entryNewer = if ($null -ne $f.newerManifest) { [bool]$f.newerManifest } else { $manifestIsNewer }
  $entryVer = if ($f.channel -eq 'specs') { $specsVer } else { $mfVer }
  $exists = Test-Path -LiteralPath $target
  $localSha = ''
  if ($exists) {
    $localSha = Sha256OfFile $target
    if ($localSha -eq $want) { $unchanged += $rel; continue }
    if (-not $Force) {
      $rec = $prevFiles[$rel]
      $ledgerNewer = $false
      if ($rec -and ([string]$rec.sha256).ToLower() -eq $localSha) {
        $recTs = ConvertTo-HotfixUtc ([string]$rec.builtAt)
        if ($recTs -and $entryTs -and $recTs -gt $entryTs) { $ledgerNewer = $true }
        if (-not $ledgerNewer -and $rec.version -and $entryVer) {
          $cv = Compare-RuleVer ([string]$rec.version) $entryVer
          if ($null -ne $cv -and $cv -gt 0) { $ledgerNewer = $true }
        }
      }
      if ($ledgerNewer) {
        $skippedOlder += [pscustomobject]@{ rel = $rel; bundle = [string]$rec.bundle; builtAt = [string]$rec.builtAt }
        continue
      }
      # 1207 per-file: the local copy was written AFTER this manifest was built, so it is
      # newer content. This is how a file installed by the update package (which the hotfix
      # ledger never saw) is protected from a stale rules manifest. Only checked when this
      # machine has a known local version/last pull (otherwise it is a plain fixture/install)
      # and the manifest is not a clear version upgrade, so clock skew cannot block a real upgrade.
      if (-not $entryNewer -and $entryTs -and ($knownVer -or $knownBuilt)) {
        $localTs = (Get-Item -LiteralPath $target).LastWriteTimeUtc
        if ($localTs -gt $entryTs) {
          $skippedNewer += [pscustomobject]@{ rel = $rel
            localAt = $localTs.ToString('yyyy-MM-ddTHH:mm:ssZ')
            builtAt = $(if ($f.builtAt) { [string]$f.builtAt } else { [string]$mf.builtAt }) }
          continue
        }
      }
    }
  }
  $url = if ($f.channel -eq 'specs') {
    $BaseUrl + '/dl/specs/' + [uri]::EscapeDataString([string]$f.fetchRel)
  } else {
    $BaseUrl + '/dl/rules/files/' + (Get-DlUrl $rel)
  }
  try { $bytes = Get-RemoteBytes $url }
  catch { $bad += ('download failed: ' + $rel + ' (' + $_.Exception.Message + ')'); continue }
  $got = (Get-FileHash -InputStream ([IO.MemoryStream]::new($bytes)) -Algorithm SHA256).Hash.ToLower()
  if ($got -ne $want) { $bad += ('hash mismatch: ' + $rel); continue }
  $staged += [pscustomobject]@{ rel = $rel; target = $target; bytes = $bytes }
  Say ('  plan   ' + $rel + ' (' + $bytes.Length + ' bytes)')
}
Say ('plan: apply=' + $staged.Count + ' unchanged=' + $unchanged.Count + ' bad=' + $bad.Count + $(if ($skippedOlder.Count) { ' skip-older=' + $skippedOlder.Count } else { '' }) + $(if ($skippedNewer.Count) { ' skip-newer=' + $skippedNewer.Count } else { '' }))
foreach ($s in $skippedOlder) {
  Say ('  skip  ' + $s.rel + ' -- local copy came from ' + $s.bundle + ' ' + $s.builtAt + ' (newer bundle; -Force to downgrade)')
}
foreach ($s in $skippedNewer) {
  Say ('  skip  ' + $s.rel + ' -- local copy written ' + $s.localAt + ' after manifest builtAt ' + $s.builtAt + ' (newer content; -Force to overwrite)')
}
if ($bad.Count -gt 0) {
  foreach ($b in $bad) { Say ('  [x] ' + $b) }
  Say '[x] abort: nothing was touched, fix the share/manifest first'
  exit 1
}
if ($DryRun) { Say 'DRY RUN - nothing written'; exit 0 }

# 4) staging + syntax proof BEFORE any target is replaced: a rule file that does not
#    parse is worse than an old one, and a syntax failure must not leave a half bundle.
$stageDir = Join-Path $logDir ('.staging-' + $ts)
try {
  foreach ($s in $staged) {
    $sp = Join-Path $stageDir ($s.rel -replace '/', '\')
    New-Item -ItemType Directory -Force (Split-Path -LiteralPath $sp) | Out-Null
    [IO.File]::WriteAllBytes($sp, $s.bytes)
  }
  $py = Join-Path $WsRoot 'runtime\python\python.exe'
  $env:PYTHONIOENCODING = 'utf-8'
  foreach ($s in $staged) {
    $sp = Join-Path $stageDir ($s.rel -replace '/', '\')
    if ($s.rel -like '*.json') {
      try { $null = [IO.File]::ReadAllText($sp, [Text.Encoding]::UTF8) | ConvertFrom-Json }
      catch { $badSyn += ('json parse: ' + $s.rel) }
    } elseif ($s.rel -like '*.py') {
      if (Test-Path -LiteralPath $py) {
        & $py -m py_compile $sp 2>&1 | Out-Null
        if ($LASTEXITCODE) { $badSyn += ('py_compile: ' + $s.rel) }
      } else {
        # A missing interpreter is not "nothing to check": fail loudly.
        $badSyn += ('python runtime missing, cannot verify: ' + $s.rel + ' (' + $py + ')')
      }
    }
  }
  if ($badSyn.Count -gt 0) {
    foreach ($b in $badSyn) { Say ('  [x] ' + $b) }
    Say '[x] abort: syntax check failed, nothing was touched'
    exit 1
  }

  # 5) commit: replace each target; on an IO failure restore what this run already
  #    replaced (newest first) so the tree never stays half-new / half-old.
  foreach ($s in $staged) {
    try {
      if (Test-Path -LiteralPath $s.target) {
        $bk = Join-Path $backup ($s.rel -replace '/', '\')
        New-Item -ItemType Directory -Force (Split-Path -LiteralPath $bk) | Out-Null
        Copy-Item -LiteralPath $s.target -Destination $bk -Force
      }
      New-Item -ItemType Directory -Force (Split-Path -LiteralPath $s.target) | Out-Null
      $tmp = $s.target + '.tmp.' + $PID
      [IO.File]::WriteAllBytes($tmp, $s.bytes)
      # [NullString]::Value, not $null: PS 5.1 turns $null into '' for a [string] parameter,
      # and File.Replace(..., '') throws "The path is not of a legal form" (seen 1102).
      if (Test-Path -LiteralPath $s.target) { [IO.File]::Replace($tmp, $s.target, [NullString]::Value) } else { [IO.File]::Move($tmp, $s.target) }
      $applied += $s.rel
    } catch {
      Say ('  [x] apply failed: ' + $s.rel + ' - ' + $_.Exception.Message)
      $rolled = 0
      for ($i = $applied.Count - 1; $i -ge 0; $i--) {
        $r  = [string]$applied[$i]
        $t  = Join-Path $WsRoot ($r -replace '/', '\')
        $bk = Join-Path $backup ($r -replace '/', '\')
        try {
          if (Test-Path -LiteralPath $bk) { [IO.File]::Copy($bk, $t, $true) }
          else { Remove-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue }
          $rolled++
        } catch { Say ('  [x] rollback failed: ' + $r + ' - ' + $_.Exception.Message) }
      }
      Say ('[x] abort: rolled back ' + $rolled + '/' + $applied.Count + ' applied file(s)')
      exit 1
    }
  }
} finally {
  if (Test-Path -LiteralPath $stageDir) { Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($applied.Count -gt 0) { Say ('previous copies kept under: ' + $backup) }
# === RULES-APPLY-END ===

# 5) overlay ledger for the rules lane -- MERGE with the previous state, never replace:
#    keep historical geo-1008 entries so the retained rollbacker can still restore them.
#    (1208: geo-1008 retired; apply_update_package.py no longer consumes this file, but the
#    ledger is still the anti-downgrade source for this lane.)
# 1105: the ledger was READ inside the apply block (it drove anti-downgrade); reuse it here.
$stateDir  = Join-Path $WsRoot '_geo-hotfix'
New-Item -ItemType Directory -Force $stateDir | Out-Null
$statePath = Join-Path $stateDir 'state.json'
$skippedSet = @{}
foreach ($s in $skippedOlder) { $skippedSet[[string]$s.rel] = $true }
foreach ($s in $skippedNewer) { $skippedSet[[string]$s.rel] = $true }
foreach ($f in $files) {
  $rel = [string]$f.rel
  if ($f.channel -eq 'specs') { continue }   # specs 不进 geo-hotfix 账本（包内本来也不带）
  if ($skippedSet.ContainsKey($rel)) { continue }   # keep the newer provenance
  $prevFiles[$rel] = @{
    sha256   = ([string]$f.sha256).ToLower()
    builtAt  = [string]$mf.builtAt
    bundle   = [string]$mf.channel
    version  = [string]$mf.version
  }
}
# Top-level builtAt = newest per-file delivery, NOT "now": apply_update_package.py compares
# it with the package pack time; pull time would wrongly outrank a package built in between.
$built = $null
foreach ($v in $prevFiles.Values) {
  $t = ConvertTo-HotfixUtc ([string]$v.builtAt)
  if ($t -and (-not $built -or $t -gt $built)) { $built = $t }
}
if (-not $built) { $built = (Get-Date).ToUniversalTime() }
$builtIso = ([datetimeoffset]$built).ToString('yyyy-MM-ddTHH:mm:sszzz')
$state = @{ builtAt = $builtIso; files = $prevFiles }
$stateTmp = $statePath + '.tmp.' + $PID
[IO.File]::WriteAllText($stateTmp, ($state | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
if (Test-Path -LiteralPath $statePath) { [IO.File]::Replace($stateTmp, $statePath, [NullString]::Value) } else { [IO.File]::Move($stateTmp, $statePath) }
Say ('overlay: ' + $statePath + ' (' + $prevFiles.Count + ' files, built=' + $builtIso + ')')

# 6) last_pull.json -- what the next morning's forensics reads without opening the log
$last = [ordered]@{
  at        = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
  channel   = [string]$mf.channel
  version   = [string]$mf.version
  builtAt   = [string]$mf.builtAt
  applied   = $applied
  unchanged = $unchanged.Count
  skippedOlder = $skippedOlder.Count
  skippedNewer = $skippedNewer.Count
  total     = $rulesTotal
  specsVersion = $specsVer
  specsBuiltAt = $specsBuiltRaw
  specsTotal   = $specsFiles.Count
  specsRefused = $specsRefused
}
[IO.File]::WriteAllText((Join-Path $logDir 'last_pull.json'),
  ($last | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))

# keep the log bounded: this task runs every day for years
if (Test-Path -LiteralPath $logPath) {
  $li = Get-Item -LiteralPath $logPath
  if ($li.Length -gt 512KB) {
    $keep = @(Get-Content -LiteralPath $logPath -Encoding UTF8 | Select-Object -Last 400)
    Set-Content -LiteralPath $logPath -Value $keep -Encoding UTF8
  }
}
# 6b) 1207：客户机不看版本号，只看通用规则是否一致。拉取成功后写一份规则一致性状态
#     （rules + specs 两份清单都算），由 wb_up.ps1 随心跳回传，公司机追溯只列差异、不列版本落后。
$consistencyChecker = [IO.Path]::Combine($WsRoot, 'publish-pipeline', 'scripts', 'check_rule_consistency.py')
if ((Test-Path -LiteralPath $consistencyChecker) -and (Test-Path -LiteralPath $py)) {
  $stateOut = Join-Path $logDir 'rules-state.json'
  # 1208：同一次调用顺带写 file-inventory.json（更新包白名单的完整 rel→sha256 清单）。
  # 公司机做差异包时拿它当基线；wb_up.ps1 随心跳上传成 return/<机器>/file-inventory.json。
  $inventoryOut = Join-Path $logDir 'file-inventory.json'
  # check_rule_consistency.py 不在规则清单里，可能比本脚本旧一版；老版本不认识
  # --write-inventory 会直接 argparse 退 2、连 rules-state 也不写。先探一下再传。
  $invArgs = @()
  if (Select-String -LiteralPath $consistencyChecker -SimpleMatch '--write-inventory' -Quiet) {
    $invArgs = @('--write-inventory', $inventoryOut)
  } else {
    Say '  [i] 本机 check_rule_consistency.py 还没有 --write-inventory（差异包基线暂缺，公司机自动退全量）'
  }
  try {
    & $py -X utf8 $consistencyChecker --workspace $WsRoot --url $BaseUrl --token-file $TokenFile --machine-token-file $MachineTokenFile --write-state $stateOut @invArgs 2>&1 |
      ForEach-Object { Say ('  ' + $_) }
  } catch {
    Say ('  [!] rule consistency check skipped: ' + $_.Exception.Message)
  }
} else {
  Say '  [!] rule consistency checker missing (skipped; 客户机仍可手动跑 check_rule_consistency.py)'
}

if ($specsRefused) {
  Say '[x] specs channel refused (older or conflicting manifest); rules channel completed -- nothing else was written'
  exit 1
}
Say ('[OK] rules up to date (version=' + $mf.version +
     $(if ($specsVer) { '，specs=' + $specsVer } else { '' }) + ')')
exit 0
