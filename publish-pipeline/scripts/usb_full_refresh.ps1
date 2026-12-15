# usb_full_refresh.ps1 -- ONE-SHOT full refresh of the USB handoff stick (2026-10-15, user-requested).
#
# WHAT IT DOES, in four phases:
#   0  gates      - stick present + healthy + free space, and no publish batch running (check_publish_busy.js),
#                   and the full-package number this run would issue is not already on the stick.
#   1  stage      - refresh the LOCAL staging mirror from this machine: workspace layer (git backup + image
#                   pool mirror + a new --store full package), VSCode, OpenCodePackage (sanitized), MeshCentral
#                   handoff files. MiniMaxCode package is passed through, not rebuilt (no builder in the repo).
#   2  direction  - diff staging vs stick BEFORE writing: anything the stick has NEWER is skipped + reported.
#                   E: is a live target - the portable machine writes to it too (1013 measurement).
#   3  push       - `git push <usb repo path> <branch>`, then copy the file delta one file at a time in batches with a
#                   presence re-check; every transferred file is read back and md5-compared, >bigFileMb twice.
#   4  report     - run_stats.json here, then rendered to UTF-8 markdown by render_usb_refresh_report.js.
#
# WHY IT LOOKS LIKE THIS (each item is a measurement on this box, not taste):
#  - ASCII-ONLY source. PS 5.1 reads .ps1 with the console codepage (936/GBK), so a Chinese literal here either
#    arrives mangled or eats a quote and kills the whole file (selfcheck 9b enforces it; 0923 bit twice).
#    Every Chinese string is in publish-pipeline/config.json -> usbFullRefresh (read as UTF-8) or in the JS
#    renderer. That is also why the report is not written here.
#  - No hardcoded workspace root (0922 M0): derived from $PSScriptRoot.
#  - Both media roots come from repo-local git config `publishcenter.backupPath` / `... usbPath`
#    (2026-11-02; legacy remotes are still honoured). A drive-letter change is one `git config` away
#    and this script follows automatically - same rule mirror_assets_to_usb.ps1 uses. The paths are
#    config keys rather than remotes because OpenChamber's source-control binding rejects local remotes.
#  - Per-file Copy-Item, not robocopy /MIR: /MIR deletes extras on a media that other sessions are writing, and
#    per-file gives an exact read-back list for free. 1013: writes to this stick are unconfirmed until read back
#    (one 534 KB file returned three different md5s the same day).
#  - Batched with a presence re-check: 1013 measured a full-tree single pass dropping the device mid-run, while
#    700-file batches + a breakpoint survived 7,311 files with zero read errors.
#  - Phase 2 does NOT md5 every same-size pair on both sides. That was dropped deliberately: it doubles the load
#    on a device that fails under light load, for pairs whose size AND mtime already match. Size+mtime is the same
#    bar robocopy uses; what we actually copy gets a real md5 read-back in phase 3, which is where it matters.
#  - Never ejects, never robocopies E:\...\git-remote (a live bare repo on the stick).
#  - Every child step must prove its ARTIFACT landed where we asked, not just its exit code: the
#    20:00 run trusted `make_full_package rc=0` while the zip went to the default directory because
#    that script only recognises `--out <dir>` as two separate argv tokens (the `--out=<dir>` form is
#    silently ignored). rc=0 + wrong place == nothing pushed, and the plan total (1.16 GB) was the
#    only honest clue - a 2.46 GB package cannot fit in it.
#  - Generic Lists go to the JSON payload as .ToArray(), never as @($list): on PS 5.1 the array-cast
#    of a List[object] throws ArgumentException (mangled here as the bare message
#    'Parameter argument type mismatch') from PSToObjectArrayBinder - measured 1015, see the four probes.
#
# USAGE
#   powershell -NoProfile -ExecutionPolicy Bypass -File usb_full_refresh.ps1 -DryRun    # gates + plan, no writes
#   powershell -NoProfile -ExecutionPolicy Bypass -File usb_full_refresh.ps1              # the full run
#   powershell -NoProfile -ExecutionPolicy Bypass -File usb_full_refresh.ps1 -NoPush      # phase 1 only
#   powershell -NoProfile -ExecutionPolicy Bypass -File usb_full_refresh.ps1 -Restart     # ignore the checkpoint
#   powershell ... -PackageMode full   # force a fresh full package (default auto decides by base fingerprint)
#   powershell ... -PackageMode skip   # do not build anything; reuse the newest full package in staging
# EXIT  0 ok | 1 aborted or verification failure | 2 config/preconditions unusable
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$NoPush,
  [switch]$Restart,
  [switch]$SkipPackage,
  [ValidateSet('auto', 'full', 'skip')]
  [string]$PackageMode = 'auto',
  [switch]$NoGithub
)

$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)      # .../publish-pipeline/scripts -> workspace root
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Log($tag, $msg) {
  $line = '[{0}] {1,-9} {2}' -f (Get-Date -Format 'HH:mm:ss'), $tag, $msg
  Write-Host $line
  if ($script:logFile -and (Test-Path -LiteralPath (Split-Path -Parent $script:logFile))) {
    Add-Content -LiteralPath $script:logFile -Value $line -Encoding UTF8
  }
}

# ---------------------------------------------------------------- config + derived media roots -------------------
$cfgFile = Join-Path (Join-Path $root 'publish-pipeline') 'config.json'
if (-not (Test-Path -LiteralPath $cfgFile)) { Write-Host '[FAIL] config.json missing'; exit 2 }
$cfgAll = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
$cfg = $cfgAll.usbFullRefresh
if (-not $cfg -or -not $cfg.folders -or -not $cfg.paths) { Write-Host '[FAIL] config.json usbFullRefresh.{folders,paths} missing'; exit 2 }
# 1016 layout: media root = two levels above <media>\git\X.git; deliverables = <media>\<workspaceSubdir>.
# The subdir name has exactly one home (config usbBackup.workspaceSubdir) - mirror_assets and the tidy D
# segment read the same key, so a medium can not be half-migrated without someone noticing.
$wsSub = [string]$cfgAll.usbBackup.workspaceSubdir
if (-not $wsSub) { Write-Host '[FAIL] config.json has no usbBackup.workspaceSubdir'; exit 2 }
$updatePkgName = [string]$cfg.paths.updatePkgSubdir
if (-not $updatePkgName) { Write-Host '[FAIL] config.json has no usbFullRefresh.paths.updatePkgSubdir'; exit 2 }

$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if (-not $gitCmd) { Log 'FAIL' 'git not on PATH - run the restore-env bat or runtime\setup-env.ps1 first'; exit 2 }

# Join-Path resolves providers: on PS 5.1 it THROWS DriveNotFoundException when the drive is
# simply not mounted - which is exactly the case this script is supposed to report politely as
# exit 2 (1016, caught by the fixture's P4). Concatenate text instead; Test-Path copes fine with
# paths whose drive is gone.
function Join-PathText($base, $leaf) { return $base.TrimEnd('\') + '\' + $leaf }

function Get-MediaPath($name) {
  # 2026-11-02: local media paths moved from remotes to repo-local git config, because
  # OpenChamber's source-control binding rejects any local-path remote. Legacy remotes still work.
  $key = if ($name -eq 'backup') { 'publishcenter.backupPath' } elseif ($name -eq 'usb') { 'publishcenter.usbPath' } else { return $null }
  $u = (& git -C $root config --get $key 2>$null)
  if ($LASTEXITCODE -ne 0 -or -not $u) {
    $u = (& git -C $root remote get-url $name 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $u) { return $null }
    Log 'WARN' ("legacy '{0}' remote in use; migrate with: git config {1} <path>; git remote remove {0}" -f $name, $key)
  }
  (([string]$u).Trim() -replace '^file:///', '' -replace '^file://', '' -replace '[\\/]+$', '')
}

$backupRepo = Get-MediaPath 'backup'
$usbRepo    = Get-MediaPath 'usb'
if (-not $backupRepo -or -not $usbRepo) {
  Log 'FAIL' ("both media paths are required: backup='{0}' usb='{1}'" -f $backupRepo, $usbRepo); exit 2
}
# ONE rule for both media (1016): the bare repo lives at <media>\git\PublishCenter.git, so the
# media root is two levels up and the workspace deliverables one level inside it. Pre-1016 the bare
# repo shared a directory with the packages, which forced mirror_assets (two up) and this script
# (three up) to disagree - that off-by-one is what wrote a test into D:\AA on 1015.
$stageRoot = Split-Path -Parent (Split-Path -Parent $backupRepo)
$migStage  = Join-PathText $stageRoot $wsSub
$usbRoot   = Split-Path -Parent (Split-Path -Parent $usbRepo)
$migUsb    = Join-PathText $usbRoot $wsSub
$usbLetter = if ($usbRoot -match '^([A-Za-z]):') { $matches[1] } else { $null }

if (-not (Test-Path -LiteralPath $migStage)) {
  Log "FAIL" ("delivery root '{0}' missing - this medium is still on the pre-1016 layout." -f $migStage)
  Log "HINT" "run migrate_handoff_layout.py (workspace tool-scripts dir) with --apply, then re-run this"
  exit 2
}
if (-not (Test-Path -LiteralPath $stageRoot)) {
  Log 'FAIL' ("staging root unreachable: '{0}' (publishcenter.backupPath = {1})" -f $stageRoot, $backupRepo); exit 2
}
$runDir = Join-Path (Join-Path $root $cfg.paths.runSubdir) ('usb_full_refresh_{0}' -f (Get-Date -Format 'yyyyMMdd'))
if (-not (Test-Path -LiteralPath $runDir)) { New-Item -ItemType Directory -Path $runDir -Force | Out-Null }
$script:logFile = Join-Path $runDir ('run_{0}.log' -f (Get-Date -Format 'HHmmss'))
$ckptFile = Join-Path $runDir 'push_checkpoint.tsv'
$statsFile = Join-Path $runDir 'run_stats.json'

Log 'INFO' ("workspace  = {0}" -f $root)
Log 'INFO' ("staging    = {0}" -f $stageRoot)
Log 'INFO' ("usb target = {0}" -f $usbRoot)

# ---------------------------------------------------------------- helpers --------------------------------------------------
function Test-StickPresent { Test-Path -LiteralPath $usbRoot }   # $usbRoot already carries the trailing separator

function Get-Manifest($dir) {
  $h = [ordered]@{}
  if (-not (Test-Path -LiteralPath $dir)) { return $h }
  $baseLen = $dir.Length
  Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue | ForEach-Object {
    $rel = $_.FullName.Substring($baseLen).TrimStart('\')
    $h[$rel.ToLower()] = [pscustomobject]@{ rel = $rel; size = [int64]$_.Length; mt = $_.LastWriteTimeUtc }
  }
  return $h
}

function Md5Of($path) { (Get-FileHash -LiteralPath $path -Algorithm MD5).Hash.ToLower() }

# 1105: two classes of content stay off the media. Runtime caches churn on every editor start; login
# state (agent-host connectionToken, vscode.github-authentication in state.vscdb, the os_crypt key in
# Local State, cookie jars) is a credential riding on a stick that leaves the building.
# size+mtime comparison is noisy forever - and noise is exactly what hides this stick's known
# failure mode (silent corruption at identical size, two caught on 1105). So they are excluded
# twice: from staging (robocopy /XD /XF) and from the push plan (Test-ExcludedRel).
function Get-RoboExcludeArgs($srcBase, $f) {
  # Two lists, one mechanism: excludeDirs/excludeFiles = runtime cache churn,
  # secretDirs/secretFiles = login state. Both must stay off the media; the 1y gate names the class.
  $a = @()
  $dirs = @(); $files = @()
  foreach ($x in @($f.excludeDirs) + @($f.secretDirs)) { if ($x) { $dirs += ([string]$x).ToLower() } }
  foreach ($x in @($f.excludeFiles) + @($f.secretFiles)) { if ($x) { $files += ([string]$x).ToLower() } }
  if ($dirs.Count -gt 0) { $a += '/XD'; $a += @($dirs | ForEach-Object { (Join-Path $srcBase $_) }) }
  if ($files.Count -gt 0) { $a += '/XF'; $a += $files }
  return $a
}

function Test-ExcludedRel($relLower, $exclDirs, $exclFiles) {
  # $relLower: lowercase backslash-relative path. A dir entry matches when its segments are a
  # prefix of the path, so both a top-level name ('git') and a deep path
  # ('data\user-data\cache') work; a file entry matches on the leaf name.
  $segs = @($relLower -split '\\')
  foreach ($e in $exclDirs) {
    $ep = @($e -split '\\')
    if ($ep.Count -gt $segs.Count) { continue }
    $ok = $true
    for ($i = 0; $i -lt $ep.Count; $i++) { if ($segs[$i] -ne $ep[$i]) { $ok = $false; break } }
    if ($ok) { return $true }
  }
  foreach ($e in $exclFiles) { if ($segs[-1] -eq $e) { return $true } }
  return $false
}

function Invoke-Robo($src, $dst, $extra) {
  if (-not (Test-Path -LiteralPath $src)) { Log 'SKIP' ("robocopy source absent: {0}" -f $src); return -1 }
  if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
  $rc = & robocopy $src $dst @extra '/E' '/XO' '/NFL' '/NDL' '/NP' '/NJH' '/NJS' '/R:1' '/W:1' '/XJ' '/COPY:DAT'
  $code = $LASTEXITCODE
  if ($code -ge 8) { Log 'FAIL' ("robocopy {0} -> {1} exited {2} (only >=8 is a real error)" -f $src, $dst, $code) }
  return $code
}

function Invoke-ChildScript($psPath, $label, [string[]]$childArgs = @()) {
  if (-not (Test-Path -LiteralPath $psPath)) { Log 'FAIL' ("missing child script: {0}" -f $psPath); return 1 }
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $psPath @childArgs 2>&1
  $rc = $LASTEXITCODE
  ($out | ForEach-Object { [string]$_ }) | Select-Object -Last 12 | ForEach-Object { Log 'child' ('{0}: {1}' -f $label, $_) }
  if ($rc -ne 0) { Log 'FAIL' ("{0} exited {1}" -f $label, $rc) } else { Log 'OK' ("{0} exited 0" -f $label) }
  return $rc
}

# 1028: package decisions and handoff manifest live in Python (same code the target machine runs).
# PowerShell only calls it and branches on the JSON - no second copy of the base-fingerprint rules here.
function Invoke-PyJson($scriptName, [string[]]$pyArgs) {
  $py = Join-Path $root 'runtime\python\python.exe'
  $script = Join-Path $PSScriptRoot $scriptName
  if (-not (Test-Path -LiteralPath $script)) { throw ("missing python helper: {0}" -f $script) }
  $out = & $py '-X' 'utf8' $script @pyArgs 2>&1
  $rc = $LASTEXITCODE
  $lines = @($out | ForEach-Object { [string]$_ } | Where-Object { $_ -and $_.Trim() })
  $lines | Select-Object -Last 8 | ForEach-Object { Log 'plan' $_ }
  if ($rc -ne 0) { throw ("{0} exited {1}" -f $scriptName, $rc) }
  $jsonLine = @($lines | Where-Object { $_.TrimStart().StartsWith('{') } | Select-Object -Last 1)
  if ($jsonLine.Count -lt 1) { throw ("{0} produced no JSON" -f $scriptName) }
  return ($jsonLine[0] | ConvertFrom-Json)
}

function Get-SourcePackagePlan {
  $mp = Join-Path $PSScriptRoot 'migration_plan.py'
  return Invoke-PyJson 'migration_plan.py' @('--source-status', '--json',
    '--full-dir', $migStage,
    '--export-dir', (Join-Path $root $cfg.paths.exportPkgDir),
    '--update-dir', (Join-Path $migStage $updatePkgName))
}

function Stage-UpdatePackage {
  $py = Join-Path $root 'runtime\python\python.exe'
  $mk = Join-Path $root 'publish-pipeline\scripts\make_update_package.py'
  # 1112: update 包默认被客户机基线漂移门拦（示例企业D/示例企业A外部机有自己的日批提交，属于正常漂移）。
  # 刷新 U 盘/便携机时只发便携机，外部机漂移不影响；加 --allow-baseline-drift 跳过该门。
  $out = & $py '-X' 'utf8' $mk '--committed-only' '--allow-baseline-drift' 2>&1
  $rc = $LASTEXITCODE
  ($out | ForEach-Object { [string]$_ }) | Select-Object -Last 12 | ForEach-Object { Log 'update' $_ }
  # 1106 出包口闸（B1）退 4＝「在库号落后 HEAD 派生号，拒绝发同号包」。这不是故障，是叫人先收尾：
  # 号就是文件名，硬打会把已发过的同号包就地覆盖（前一份连字节都不剩）。所以这里**响亮跳过出包这一步**，
  # 文件层与历史层照铺（别的会话还要用这块盘），但把「先跑 wrapup.py」写进日志和表格那格。
  if ($rc -eq 4) {
    Log 'FAIL' 'make_update_package exited 4 = the outlet gate refused a same-number package (in-repo number trails the derived one). Run wrapup.py first; this run SKIPS packaging and still lays files + git.'
    return $null
  }
  if ($rc -ne 0) { throw ("make_update_package exited {0}" -f $rc) }
  $srcDir = Join-Path $root $updatePkgName
  $src = @(Get-ChildItem -LiteralPath $srcDir -File -Filter 'PublishCenter-update-*.zip' -ErrorAction SilentlyContinue |
           Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1)
  if ($src.Count -lt 1) { throw ("make_update_package claimed rc=0 but no package exists in {0}" -f $srcDir) }
  if ($src[0].LastWriteTimeUtc -lt (Get-Date).ToUniversalTime().AddMinutes(-10)) {
    throw ("newest update package is older than 10 minutes - build did not land: {0}" -f $src[0].FullName)
  }
  $dstDir = Join-Path $migStage $updatePkgName
  if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
  Copy-Item -LiteralPath $src[0].FullName -Destination $dstDir -Force
  return $src[0].FullName
}

function Write-HandoffManifest {
  $mp = Join-Path $PSScriptRoot 'migration_plan.py'
  $out = & (Join-Path $root 'runtime\python\python.exe') '-X' 'utf8' $mp '--write-handoff' $migStage `
    '--full-dir' $migStage '--export-dir' (Join-Path $root $cfg.paths.exportPkgDir) `
    '--update-dir' (Join-Path $migStage $updatePkgName) `
    '--asset-mirror' (Join-Path $migStage ([string]$cfgAll.usbBackup.mirrorSubdir)) 2>&1
  $rc = $LASTEXITCODE
  ($out | ForEach-Object { [string]$_ }) | Select-Object -Last 8 | ForEach-Object { Log 'handoff' $_ }
  if ($rc -ne 0) { throw ("migration_plan --write-handoff exited {0}" -f $rc) }
}

# ---------------------------------------------------------------- phase 0: gates -------------------------------------------
$gates = [ordered]@{ stickPresent = $false; health = 'n/a'; freeGb = 0; publishIdle = $false }
$blockers = New-Object System.Collections.Generic.List[string]

if (-not (Test-StickPresent)) {
  $blockers.Add(("USB '{0}' is not present (remote usb = {1})" -f $usbRoot, $usbRepo))
} else {
  $gates.stickPresent = $true
  $vol = $null
  if ($usbLetter) { $vol = Get-Volume -DriveLetter $usbLetter -ErrorAction SilentlyContinue }
  if ($vol) {
    $gates.freeGb = [math]::Round($vol.SizeRemaining / 1GB, 1)
    $gates.health = ('{0}/{1}' -f $vol.HealthStatus, $vol.OperationalStatus)
    Log 'INFO' ("USB volume: health={0} fs={1} free={2} GB" -f $gates.health, $vol.FileSystem, $gates.freeGb)
    if ($vol.HealthStatus -ne 'Healthy') { $blockers.Add(('USB HealthStatus = {0}' -f $gates.health)) }
    # 1112: the medium is LOCKED to this stick. A re-lettered or foreign volume must
    # refuse to run. The label lives in config.json (Chinese stays out of this .ps1).
    # We lock the volume identity, not the drive letter -- letters drift (1106).
    $wantLabel = [string]$cfg.expectedVolumeLabel
    if ($wantLabel) {
      $gotLabel = [string]$vol.FileSystemLabel
      if ($gotLabel -ne $wantLabel) {
        $blockers.Add(('media identity mismatch: label "{0}" != locked "{1}"' -f $gotLabel, $wantLabel))
      } else {
        Log 'INFO' ("media identity locked: label={0} letter={1}" -f $gotLabel, $usbLetter)
      }
    }
    if ($gates.freeGb -lt [int]$cfg.minFreeGb) { $blockers.Add(('free space {0} GB below the {1} GB floor' -f $gates.freeGb, [int]$cfg.minFreeGb)) }
  }
}

$busyOut = & (Join-Path $root 'runtime\node\node.exe') (Join-Path $PSScriptRoot 'check_publish_busy.js') 2>&1
$busyRc = $LASTEXITCODE
($busyOut | ForEach-Object { [string]$_ }) | ForEach-Object { Log 'gate' $_ }
if ($busyRc -eq 0) { $gates.publishIdle = $true }
elseif ($busyRc -eq 1) { $blockers.Add('a publish batch is running - stand down, do not force') }
else { $blockers.Add('cannot read publish locks/heartbeats - failing closed') }

# package number: this box only ever looks at itself when taking a number (1013 collision), so probe the stick too
$stickMax = 0; $localMax = 0
if (Test-StickPresent) {
  # Measure-Object -Maximum on an empty pipe is $null, and $null silently prints as empty in the log line
  # below (the 0946 run printed 'stick max=' while the stick plainly had V25) - loop instead.
  foreach ($n in @(Get-ChildItem -LiteralPath $migUsb -File -Filter ([string]$cfg.versionProbe) -ErrorAction SilentlyContinue |
                   ForEach-Object { if ($_.Name -match 'V(\d+)') { [int]$matches[1] } })) { if ($n -gt $stickMax) { $stickMax = $n } }
}
$localDirs = @($migStage, (Join-Path $root $cfg.paths.exportPkgDir))
foreach ($d in $localDirs) {
  foreach ($n in @(Get-ChildItem -LiteralPath $d -File -Filter ([string]$cfg.versionProbe) -ErrorAction SilentlyContinue |
                   ForEach-Object { if ($_.Name -match 'V(\d+)') { [int]$matches[1] } })) {
    if ($n -gt $localMax) { $localMax = $n }
  }
}
$ledger = 0
$ledPath = Join-Path (Join-Path $root 'publish-pipeline') 'full-package-versions.json'
if (Test-Path -LiteralPath $ledPath) { $ledger = [int](Get-Content -LiteralPath $ledPath -Raw -Encoding UTF8 | ConvertFrom-Json).last_issued }
$script:nextV = ([Math]::Max($localMax, $ledger)) + 1
Log 'INFO' ("package numbering: local max={0} ledger={1} stick max={2} -> would issue V{3}" -f $localMax, $ledger, $stickMax, $script:nextV)
if ($stickMax -ge $script:nextV) {
  $blockers.Add(('the stick already carries V{0}; taking V{1} again would put two different packages under one name' -f $stickMax, $script:nextV))
}

if ($blockers.Count -gt 0) {
  foreach ($b in $blockers) { Log 'STOP' $b }
  if (-not $DryRun) { Log 'FAIL' 'preconditions not met - nothing was written'; exit 2 }
  Log 'WARN' 'DryRun continues so the plan is still inspectable (a real run would have stopped above)'
}

# ---------------------------------------------------------------- phase 1: refresh the staging mirror ------------------
$stageResults = New-Object System.Collections.Generic.List[object]

function Stage-Workspace([object]$f) {
  $notes = New-Object System.Collections.Generic.List[string]
  # DryRun must not call the child scripts at all: push_git_backup really pushes and mirror_assets really
  # writes the staging mirror. A "plan only" mode that mutates state is how you learn nothing from a dry run.
  if ($DryRun) {
    $notes.Add('would run push_git_backup.ps1 (text layer -> the bare repo inside staging)')
    $notes.Add('would run mirror_assets_to_usb.ps1 (image pool, not in git)')
    try {
      $sp = Get-SourcePackagePlan
      $notes.Add(('package decision: {0} (fullNeeded={1}, updateNeeded={2})' -f $sp.recommended, $sp.fullNeeded, $sp.updateNeeded))
    } catch {
      $notes.Add(('package decision: unavailable ({0})' -f $_.Exception.Message))
    }
    return $notes
  }
  # Both child scripts used to feed their exit code straight into the note string, so a broken history
  # layer showed up as nothing but 'git backup rc=1' inside one table cell while the run still exited 0.
  # 1106 实测正是这样：一条并行提交把 push_git_backup 判成 FAIL，全照跑完、报告里没人点名。
  # 现在 rc!=0 同时打一条 FAIL 并把「FAIL」写进表格那格（升红留给 --strict 的那天；判据本体在子脚本里）。
  # 1112: a restricted session cannot read ~/.ssh/config, and push_git_backup.ps1's
  # GitHub leg then emits a NativeCommandError that aborts the whole refresh here.
  # This refresh only needs the LOCAL bare repo; -NoGithub makes that explicit.
  $gbChildArgs = @()
  if ($NoGithub) {
    $gbChildArgs = @('-NoGithub')
    Log 'INFO' 'GitHub leg skipped (-NoGithub); run push_git_backup.ps1 separately for the offsite copy'
  }
  $gbRc = Invoke-ChildScript (Join-Path $PSScriptRoot 'push_git_backup.ps1') 'push_git_backup' $gbChildArgs
  if ($gbRc -ne 0) {
    Log 'FAIL' ('git backup exited {0} - 暂存位裸仓没跟上 HEAD：历史层只有 U 盘那一半可信，这轮交接别按「两头都新」用' -f $gbRc)
    $notes.Add(('git backup rc={0} FAIL' -f $gbRc))
  } else {
    $notes.Add('git backup rc=0')
  }
  $maRc = Invoke-ChildScript (Join-Path $PSScriptRoot 'mirror_assets_to_usb.ps1') 'mirror_assets'
  if ($maRc -ne 0) {
    Log 'FAIL' ('image mirror exited {0} - 配图镜像没跑完：asset-mirror 那一半可能是旧的，新机解包后配图要靠它' -f $maRc)
    $notes.Add(('image mirror rc={0} FAIL' -f $maRc))
  } else {
    $notes.Add('image mirror rc=0')
  }

  if ($SkipPackage -or $PackageMode -eq 'skip') {
    # "skip the build" means reuse the NEWEST package already in staging - not the number this run
    # would have issued: that file cannot exist yet, so the first draft of this switch could never pass.
    $pk = @(Get-ChildItem -LiteralPath $migStage -File -Filter ([string]$cfg.versionProbe) -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1)
    if ($pk.Count -lt 1) { throw ('-SkipPackage but no package exists in {0}' -f $migStage) }
    if ($pk[0].Length -lt 100000000) { throw ('-SkipPackage but {0} is only {1} bytes' -f $pk[0].Name, $pk[0].Length) }
    $notes.Add(('package build skipped, reusing {0} ({1} bytes)' -f $pk[0].Name, $pk[0].Length))
    Write-HandoffManifest
    return $notes
  }

  if ($PackageMode -eq 'auto') {
    $sp = Get-SourcePackagePlan
    $notes.Add(('package decision: {0} (fullNeeded={1}, updateNeeded={2})' -f $sp.recommended, $sp.fullNeeded, $sp.updateNeeded))
    if ($sp.recommended -eq 'none') {
      $notes.Add('full package reused; update package is already current')
      Write-HandoffManifest
      return $notes
    }
    if ($sp.recommended -eq 'update') {
      if ($sp.reusableFull -and (Split-Path -Parent ([string]$sp.reusableFull.path)) -ne $migStage) {
        Copy-Item -LiteralPath ([string]$sp.reusableFull.path) -Destination $migStage -Force
        $notes.Add(('reused full package copied into staging: {0}' -f $sp.reusableFull.file))
      }
      $u = Stage-UpdatePackage
      if ($null -eq $u) { $notes.Add('update package SKIPPED by the outlet gate (rc=4) - run wrapup.py, then re-run') }
      else { $notes.Add(('update package refreshed: {0}' -f $u)) }
      $notes.Add(('update package refreshed: {0}' -f $u))
      Write-HandoffManifest
      return $notes
    }
    $notes.Add('base layer drifted or no reusable full package: full package will be rebuilt')
  }

  $pkgPath = Join-Path $migStage ('PublishCenter-V{0}.zip' -f $script:nextV)
  $py = Join-Path $root 'runtime\python\python.exe'
  $pkgScript = Join-Path $root $cfg.paths.packageScript
  # SEPARATE argv tokens, never '--out=<dir>': make_full_package.py matches `if '--out' in sys.argv`
  # and silently ignores the = form, which is how the 20:00 run emitted V26 into the DEFAULT export dir and left
  # the staging mirror on V25 - the push then had nothing new to carry. rc=0 lied by omission.
  # 1017: '-X utf8' here is load-bearing, not cosmetics. The packer's post-pack step resolves the delivery
  # medium via `publishcenter.backupPath` (legacy remote fallback), and that value became non-ASCII on 1017 when the media root moved
  # into a Chinese-named folder under D:. Under the console code page (cp936) that decode kills the subprocess
  # reader thread - it prints "Exception in thread Thread-3 (_readerthread)" on stderr, the child still finishes
  # the zip, and PowerShell turns that stderr into a terminating error: stage 1 aborts, rc=1, the stick gets
  # nothing. Keep this file ASCII-only (selfcheck 9b fails a non-ASCII .ps1 with no BOM) - the Chinese lives in
  # git's config value and in config.json, never in this source.
  # 1112: pack HEAD bytes only. Without --clean-base the full package swept up
  # 11 uncommitted parallel-session files (V43) and shipped a mixed state.
  $out = & $py '-X' 'utf8' $pkgScript '--store' '--version' ([string]$script:nextV) '--out' $migStage '--clean-base' 2>&1
  $rc = $LASTEXITCODE
  ($out | ForEach-Object { [string]$_ }) | Select-Object -Last 20 | ForEach-Object { Log 'pkg' $_ }
  if ($rc -ne 0) { throw ('make_full_package exited {0}' -f $rc) }
  # the assertion that would have caught 1015: prove the artifact is where we asked for it
  if (-not (Test-Path -LiteralPath $pkgPath)) { throw ('package claimed rc=0 but {0} does not exist - check the argument form' -f $pkgPath) }
  $sz = (Get-Item -LiteralPath $pkgPath).Length
  if ($sz -lt 100000000) { throw ('package {0} is only {1} bytes - that is not a full package' -f $pkgPath, $sz) }
  $notes.Add(('full package rc={0} V{1} landed {2} bytes at {3}' -f $rc, $script:nextV, $sz, $pkgPath))

  # A fresh full package is the new-machine base; still refresh the incremental package so already-deployed
  # machines do not need to pull 1-2 GB for a text/code change.
  $u = Stage-UpdatePackage
  if ($null -eq $u) { $notes.Add('update package SKIPPED by the outlet gate (rc=4) - run wrapup.py, then re-run') }
  else { $notes.Add(('update package refreshed: {0}' -f $u)) }
  $notes.Add(('update package refreshed: {0}' -f $u))
  Write-HandoffManifest
  return $notes
}

function Stage-FromSource([object]$f) {
  $notes = New-Object System.Collections.Generic.List[string]
  $dstBase = Join-Path $stageRoot ([string]$f.name)
  $srcBase = [string]$f.src
  if ($f.destPrefix) { $dstBase = Join-Path $dstBase ([string]$f.destPrefix) }

  if ($DryRun) {
    $wanted = @()
    if ($f.mode -eq 'robocopy') {
      $ex = @(Get-RoboExcludeArgs $srcBase $f)
      $notes.Add(('would robocopy /E /XO the whole tree {0} -> {1} [exclude args: {2}]' -f $srcBase, $dstBase, $(if ($ex.Count) { $ex -join ' ' } else { 'none' })))
      return $notes
    }
    else {
      foreach ($d in @($f.includeDirs)) { if ($d) { $wanted += ('dir:' + [string]$d) } }
      foreach ($fi in @($f.includeFiles)) { if ($fi) { $wanted += ('file:' + [string]$fi) } }
    }
    $present = @($wanted | Where-Object { $_ -like 'dir:*' -or $_ -like 'file:*' } |
                 Where-Object { Test-Path -LiteralPath (Join-Path $srcBase (($_ -split ':')[1])) })
    $notes.Add(('would robocopy /E /XO {0} -> {1} [{2} of {3} whitelisted entries present{4}]' -f `
        $srcBase, $dstBase, $present.Count, $wanted.Count, $(if ($f.sanitizeConfig) { ', then sanitize the package config' } else { '' })))
    foreach ($dp in @($f.docPairs)) { if ($dp) { $notes.Add(('would restage repo doc {0} -> {1}' -f $dp.fromRepo, $dp.toStaging)) } }
    return $notes
  }

  if ($f.mode -eq 'robocopy') {
    $notes.Add(('robocopy /E /XO rc={0}' -f (Invoke-Robo $srcBase $dstBase @(Get-RoboExcludeArgs $srcBase $f))))
  } else {
    foreach ($d in @($f.includeDirs)) {
      if (-not $d) { continue }
      $notes.Add(('dir {0} rc={1}' -f $d, (Invoke-Robo (Join-Path $srcBase ([string]$d)) (Join-Path $dstBase ([string]$d)) @(Get-RoboExcludeArgs $srcBase $f))))
    }
    foreach ($fi in @($f.includeFiles)) {
      if (-not $fi) { continue }
      $s = Join-Path $srcBase ([string]$fi); $t = Join-Path $dstBase ([string]$fi)
      if (-not (Test-Path -LiteralPath $s)) { $notes.Add(('not in source: {0}' -f $fi)); continue }
      if (-not (Test-Path -LiteralPath $dstBase)) { New-Item -ItemType Directory -Path $dstBase -Force | Out-Null }
      $ts = (Get-Item -LiteralPath $s).LastWriteTimeUtc
      if ((Test-Path -LiteralPath $t) -and (Get-Item -LiteralPath $t).LastWriteTimeUtc -gt $ts) {
        $notes.Add(('kept newer staging copy: {0}' -f $fi))
      } else {
        Copy-Item -LiteralPath $s -Destination $t -Force
        $notes.Add(('file refreshed: {0}' -f $fi))
      }
    }
  }

  foreach ($dp in @($f.docPairs)) {                     # docs whose canonical copy is in the repo, restaged under their stick-side name
    if (-not $dp) { continue }
    $rp = Join-Path $root (([string]$dp.fromRepo).Replace('/', '\'))
    $tp = Join-Path $dstBase ([string]$dp.toStaging)
    if (-not (Test-Path -LiteralPath $rp)) { $notes.Add(('repo master missing: {0}' -f $dp.fromRepo)); continue }
    if (-not (Test-Path -LiteralPath $dstBase)) { New-Item -ItemType Directory -Path $dstBase -Force | Out-Null }
    Copy-Item -LiteralPath $rp -Destination $tp -Force
    $notes.Add(('doc restaged: {0}' -f $dp.toStaging))
  }

  if ($f.sanitizeConfig) {
    $pkgCfg = Join-Path $dstBase ([string]$f.sanitizeConfig)
    $guard = [string]$f.liveConfigGuard
    $before = $null
    if (Test-Path -LiteralPath $guard) { $before = Md5Of $guard }
    if ($DryRun) {
      $notes.Add(('sanitize would run on the package copy of {0}' -f ([string]$f.sanitizeConfig)))
    } elseif ((Test-Path -LiteralPath $pkgCfg) -and $before) {
      $pwsh = [string]$cfg.paths.sanitizePwsh
      $san = Join-Path $root $cfg.paths.sanitizeScript      # lives next to its own README, not in publish-pipeline
      if (-not (Test-Path -LiteralPath $pwsh)) { throw ('pwsh for sanitize missing: {0}' -f $pwsh) }
      $out = & $pwsh -NoProfile -ExecutionPolicy Bypass -File $san -ConfigPath $pkgCfg 2>&1
      ($out | ForEach-Object { [string]$_ }) | Select-Object -Last 10 | ForEach-Object { Log 'san' $_ }
      $notes.Add(('sanitize rc={0}' -f $LASTEXITCODE))
      $after = Md5Of $guard
      if ($after -ne $before) { throw ('LIVE opencode.jsonc changed ({0} -> {1}) - sanitize must never touch it' -f $before, $after) }
      $notes.Add(('live config untouched md5={0}' -f $after))
    } else { $notes.Add('sanitize skipped (package or live config missing)') }
  }
  return $notes
}

$phase1Start = Get-Date
$srcMissing = @()
foreach ($f in @($cfg.folders)) {
  if ($f.mode -eq 'skip' -or $f.mode -eq 'passthrough') { Log 'INFO' ("stage: {0} -> {1} (no local refresh)" -f $f.name, $f.mode); continue }
  $srcChk = [string]$f.src
  if ($srcChk -and -not (Test-Path -LiteralPath $srcChk)) {
    Log 'FAIL' ("{0}: configured to refresh from '{1}', but that source is absent" -f $f.name, $srcChk)
    $srcMissing += ([string]$f.name)
    continue
  }
  Log 'INFO' ("stage: {0} ({1})" -f $f.name, $f.mode)
  try {
    if ($f.mode -eq 'workspace') { $notes = Stage-Workspace $f } else { $notes = Stage-FromSource $f }
    foreach ($n in $notes) { Log '..' ('{0}: {1}' -f $f.name, $n) }
    $stageResults.Add([pscustomobject]@{ folder = [string]$f.name; mode = [string]$f.mode; notes = ($notes -join ' ; ') })
  } catch {
    Log 'FAIL' ("stage {0} threw: {1}" -f $f.name, $_.Exception.Message)
    $stageResults.Add([pscustomobject]@{ folder = [string]$f.name; mode = [string]$f.mode; notes = ('EXCEPTION: ' + $_.Exception.Message) })
    if (-not $DryRun) { throw }
  }
}
if ($srcMissing.Count -gt 0) {
  Log 'FAIL' ('refusing to report these as synced - their source is absent: {0}. Restore the source, or set that folder to mode skip/passthrough on purpose: a whitelist that refreshes nothing while still being listed is exactly the silent no-op this gate exists to catch.' -f ($srcMissing -join ', '))
  exit 2
}

# 1y exclusion lists prove themselves: anything config declares excluded must be absent from
#    the staging cell now. Without this the rule degrades silently - an edited-away list or a
#    robocopy that ignored /XD just refills both media with cache churn, and that churn is what
#    hides this stick's real failure mode (corruption at identical size, two caught on 1105).
foreach ($f in @($cfg.folders)) {
  if ($f.mode -ne 'robocopy') { continue }
  $ed = @($f.excludeDirs | ForEach-Object { if ($_) { ([string]$_).ToLower() } })
  $ef = @($f.excludeFiles | ForEach-Object { if ($_) { ([string]$_).ToLower() } })
  $sd = @($f.secretDirs | ForEach-Object { if ($_) { ([string]$_).ToLower() } })
  $sf = @($f.secretFiles | ForEach-Object { if ($_) { ([string]$_).ToLower() } })
  if ($ed.Count + $ef.Count + $sd.Count + $sf.Count -eq 0) { continue }
  $cell = Join-Path $stageRoot ([string]$f.name)
  if (-not (Test-Path -LiteralPath $cell)) { Log 'WARN' ('{0}: staging cell absent, nothing to verify' -f $f.name); continue }
  # one walk, two labelled classes: a leaked cache is noise, a leaked login state is a credential
  # on a stick that leaves the building - both are named so the operator knows which red line broke.
  $classes = @([pscustomobject]@{ label = 'runtime cache'; dirs = $ed; files = $ef },
               [pscustomobject]@{ label = 'login state';   dirs = $sd; files = $sf })
  $bad = New-Object System.Collections.Generic.List[object]
  foreach ($it in @(Get-ChildItem -LiteralPath $cell -Recurse -Force -ErrorAction SilentlyContinue)) {
    $rel = $it.FullName.Substring($cell.Length).TrimStart('\').ToLower()
    foreach ($cl in $classes) {
      if ($cl.dirs.Count + $cl.files.Count -eq 0) { continue }
      if ($it.PSIsContainer) { if (Test-ExcludedRel $rel $cl.dirs @()) { $bad.Add($cl.label + ':' + $rel) } }
      elseif (Test-ExcludedRel $rel @() $cl.files) { $bad.Add($cl.label + ':' + $rel) }
    }
  }
  if ($bad.Count -gt 0) {
    Log 'FAIL' ('{0}: excluded content present in staging [{1}] - runtime cache / login state must never sit on the media; the list was edited away or robocopy ignored it, delete those paths and re-run' -f $f.name, (($bad.ToArray() | Select-Object -First 8) -join ', '))
    exit 2
  }
  Log 'OK' ('{0}: exclusion lists verified in staging (cache {1}d+{2}f, login state {3}d+{4}f, none present)' -f $f.name, $ed.Count, $ef.Count, $sd.Count, $sf.Count)
}

# 1z the media-root entry README is laid from its repo master copy every run. A hand-placed copy on the
#    media would drift the moment the master copy changes - same class of bug as putting a version number
#    in a filename that outlives that version.
foreach ($rd in @($cfg.rootDocs)) {
  if (-not $rd) { continue }
  $rp = Join-Path $root (([string]$rd.fromRepo).Replace('/', '\'))
  $tp = Join-Path $stageRoot ([string]$rd.toMediaName)
  if (-not (Test-Path -LiteralPath $rp)) { Log 'FAIL' ('rootDocs master copy missing: {0}' -f $rd.fromRepo); continue }
  if ($DryRun) { Log 'INFO' ('rootDoc would be laid: {0} -> {1}' -f $rd.fromRepo, $tp); continue }
  Copy-Item -LiteralPath $rp -Destination $tp -Force
  Log 'OK' ('rootDoc laid into staging: {0}' -f $tp)
}

# 1z2 workspace-root docs (1102): same drift class, but these land INSIDE the workspace folder, which
#     phase 2 already plans and phase 3 md5-verifies - so laying them here is enough. 0923 measured the
#     cost of not doing this: the agent-prompt copy on the stick drifted 19 lines ahead of its master.
foreach ($wd in @($cfg.workspaceDocs)) {
  if (-not $wd) { continue }
  $rp = Join-Path $root (([string]$wd.fromRepo).Replace('/', '\'))
  $tp = Join-Path (Join-Path $stageRoot 'workspace') ([string]$wd.toName)
  if (-not (Test-Path -LiteralPath $rp)) { Log 'FAIL' ('workspaceDocs master copy missing: {0}' -f $wd.fromRepo); continue }
  if ($DryRun) { Log 'INFO' ('workspaceDoc would be laid: {0} -> {1}' -f $wd.fromRepo, $tp); continue }
  Copy-Item -LiteralPath $rp -Destination $tp -Force
  Log 'OK' ('workspaceDoc laid into staging: {0}' -f $tp)
}
if ($NoPush) { Log 'OK' ('-NoPush: staging refreshed in {0:N0} min, stick untouched' -f ((Get-Date) - $phase1Start).TotalMinutes); exit 0 }

# ---------------------------------------------------------------- phase 2: judge direction before writing ----------
$tol = [TimeSpan]::FromSeconds(2)          # exFAT timestamps are 2 s granular
$plans = New-Object System.Collections.Generic.List[object]
$skipNewerAll = New-Object System.Collections.Generic.List[object]
$stampSyncedAll = New-Object System.Collections.Generic.List[object]
$totalCopyBytes = [int64]0; $totalCopyFiles = 0

foreach ($f in @($cfg.folders)) {
  if ($f.mode -eq 'skip') { continue }
  $name = [string]$f.name
  $sDir = Join-Path $stageRoot $name
  $uDir = Join-PathText $usbRoot $name
  if (-not (Test-Path -LiteralPath $sDir)) { Log 'WARN' ("push plan: staging folder absent, skipped: {0}" -f $sDir); continue }
  $sm = Get-Manifest $sDir
  $um = Get-Manifest $uDir
  $exclDirs = @(); $exclFiles = @()
  foreach ($x in @($f.pushExcludeDirs)) { if ($x) { $exclDirs += (([string]$x).ToLower()) } }
  foreach ($x in @($f.excludeDirs))  { if ($x) { $exclDirs += (([string]$x).ToLower()) } }
  foreach ($x in @($f.excludeFiles)) { if ($x) { $exclFiles += (([string]$x).ToLower()) } }
  foreach ($x in @($f.secretDirs))   { if ($x) { $exclDirs += (([string]$x).ToLower()) } }
  foreach ($x in @($f.secretFiles))  { if ($x) { $exclFiles += (([string]$x).ToLower()) } }

  $copy = New-Object System.Collections.Generic.List[object]
  $skipNewer = New-Object System.Collections.Generic.List[object]
  $syncedStamp = 0; $onlyOnStick = 0
  foreach ($k in $sm.Keys) {
    if (Test-ExcludedRel $k $exclDirs $exclFiles) { continue }
    $s = $sm[$k]
    if (-not $um.Contains($k)) { $copy.Add([pscustomobject]@{ rel = $s.rel; size = $s.size; reason = 'new' }); continue }
    $u = $um[$k]
    if ($u.mt -gt ($s.mt + $tol)) {
      $skipNewer.Add([pscustomobject]@{ folder = $name; rel = $s.rel; stageSize = $s.size; stickSize = $u.size; stickMt = $u.mt.ToString('yyyy-MM-dd HH:mm:ss') })
      continue
    }
    if ($u.size -ne $s.size) { $copy.Add([pscustomobject]@{ rel = $s.rel; size = $s.size; reason = 'size' }); continue }
    if ([Math]::Abs(($s.mt - $u.mt).TotalSeconds) -le $tol.TotalSeconds) { $syncedStamp++; continue }
    $copy.Add([pscustomobject]@{ rel = $s.rel; size = $s.size; reason = 'mtime' })
  }
  foreach ($k in $um.Keys) {
    if (Test-ExcludedRel $k $exclDirs $exclFiles) { continue }   # the bare repo is not a mirrored tree
    if (-not $sm.Contains($k)) { $onlyOnStick++ }
  }

  $bytes = 0
  if ($copy.Count -gt 0) { $bytes = [int64]($copy | Measure-Object -Property size -Sum).Sum }
  Log 'INFO' ('plan {0}: push {1} files / {2:N2} GB | newer-on-stick SKIP {3} | same size+stamp {4} | stick-only {5}' -f `
      $name, $copy.Count, ($bytes / 1GB), $skipNewer.Count, $syncedStamp, $onlyOnStick)
  foreach ($x in $skipNewer) { $skipNewerAll.Add($x) }
  $totalCopyBytes += $bytes; $totalCopyFiles += $copy.Count
  $stampSyncedAll.Add([pscustomobject]@{ folder = $name; n = $syncedStamp; onlyOnStick = $onlyOnStick })
  $plans.Add([pscustomobject]@{ folder = $name; copy = $copy })
}

Log 'INFO' ('TOTAL to push: {0} files / {1:N2} GB; newer-on-stick left alone: {2}' -f $totalCopyFiles, ($totalCopyBytes / 1GB), $skipNewerAll.Count)

if ($DryRun) {
  $payload = @{
    mode = 'dryrun'; at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    root = $root; stageRoot = $stageRoot; usbRoot = $usbRoot; nextVersion = ('V{0}' -f $script:nextV)
    gates = $gates; blockers = $blockers.ToArray(); stage = $stageResults.ToArray()
    totals = @{ files = $totalCopyFiles; bytes = $totalCopyBytes }
    plans = @($plans | ForEach-Object { @{ folder = $_.folder; files = $_.copy.Count; bytes = [int64](($_.copy | Measure-Object -Property size -Sum).Sum) } })
    newerOnStick = $skipNewerAll.ToArray(); stampSynced = $stampSyncedAll.ToArray()
    paths = @{ checkpoint = $ckptFile; log = $script:logFile; reportDir = (Join-Path $root ([string]$cfg.paths.reportDir).Replace('/', '\')); reportPrefix = [string]$cfg.paths.reportPrefix }
  }
  $payload | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $statsFile -Encoding UTF8
  Log 'OK' ("DryRun: gates + plan written to {0}; the stick was not touched" -f $statsFile)
  exit 0
}

# ---------------------------------------------------------------- phase 3: push ------------------------------------------
$done = [System.Collections.Generic.HashSet[string]]::new()
if ((Test-Path -LiteralPath $ckptFile) -and -not $Restart) {
  foreach ($ln in @(Get-Content -LiteralPath $ckptFile -Encoding UTF8)) {
    $p = $ln -split "`t"; if ($p.Count -ge 3 -and $p[0] -eq 'OK') { [void]$done.Add($p[1] + '|' + $p[2].ToLower()) }
  }
  Log 'INFO' ('checkpoint resume: {0} files already confirmed in this batch' -f $done.Count)
}

# 3a git history -> the bare repo on the stick (that directory is never robocopied)
$pushLine = 'not attempted'
$prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
$safe = (& git config --global --get-all safe.directory 2>$null)
if ($safe -notcontains $usbRepo) { & git config --global --add safe.directory $usbRepo | Out-Null; Log 'FIX' 'added safe.directory for the stick repo (exFAT has no ownership)' }
if ((& git --git-dir $usbRepo config --get gc.writeCommitGraph 2>$null) -ne 'false') {
  & git --git-dir $usbRepo config gc.writeCommitGraph false | Out-Null
  Log 'FIX' 'gc.writeCommitGraph=false on the stick repo (1008: exFAT cannot rename the commit-graph chain)'
}
$ErrorActionPreference = $prevEAP
$branch = (& git -C $root rev-parse --abbrev-ref HEAD)
$headSha = [string](& git -C $root rev-parse HEAD)
$prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
$po = & git -C $root push $usbRepo $branch --follow-tags 2>&1
$prc = $LASTEXITCODE
$ErrorActionPreference = $prevEAP
($po | ForEach-Object { [string]$_ }) | Select-Object -Last 10 | ForEach-Object { Log 'push' $_ }
$remoteSha = (([string](& git -C $root ls-remote $usbRepo ("refs/heads/{0}" -f $branch) 2>$null)) -split "`t")[0]
if ($prc -ne 0 -or -not $remoteSha) { Log 'FAIL' ("git push <usb path> exited {0}" -f $prc); $pushLine = ('FAILED rc={0}' -f $prc) }
elseif ($remoteSha -ne $headSha) { Log 'FAIL' ("usb/{0} {1} != HEAD {2}" -f $branch, $remoteSha, $headSha); $pushLine = ('MISMATCH local={0} usb={1}' -f $headSha, $remoteSha) }
else { Log 'OK' ("usb {0} = {1} == local HEAD" -f $branch, $remoteSha.Substring(0, 7)); $pushLine = ('OK {0}' -f $remoteSha) }

# 3b files, batched, presence re-checked, md5 read back on every one we touch
$bigBytes = [int64]$cfg.bigFileMb * 1MB
$batchMax = [int]$cfg.batchFiles
$copied = 0; $batchNo = 0; $aborted = $false
$hashFail = New-Object System.Collections.Generic.List[string]
$readErr = New-Object System.Collections.Generic.List[string]

foreach ($pl in $plans) {
  if ($aborted) { break }
  $uDir = Join-PathText $usbRoot $pl.folder
  foreach ($item in $pl.copy) {
    if ($done.Contains($pl.folder + '|' + $item.rel.ToLower())) { continue }
    if ($copied % $batchMax -eq 0) {
      $batchNo++
      if (-not (Test-StickPresent)) {
        Log 'STOP' ("USB gone before batch {0} - aborted, checkpoint kept: {1}" -f $batchNo, $ckptFile)
        $aborted = $true; break
      }
      Log 'INFO' ("batch {0}: {1} | {2}  (confirmed {3})" -f $batchNo, $pl.folder, $item.rel, $copied)
    }
    $srcP = Join-Path (Join-Path $stageRoot $pl.folder) $item.rel
    $dstP = Join-Path $uDir $item.rel
    $dstDir = Split-Path -Parent $dstP
    if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    try { Copy-Item -LiteralPath $srcP -Destination $dstP -Force }
    catch { $readErr.Add(('{0}|{1}: copy threw {2}' -f $pl.folder, $item.rel, $_.Exception.Message)); continue }
    try { $sm2 = Md5Of $srcP }
    catch { $readErr.Add(('{0}|{1}: source unreadable {2}' -f $pl.folder, $item.rel, $_.Exception.Message)); continue }
    try {
      $di = Get-Item -LiteralPath $dstP -ErrorAction Stop
      if ($di.Length -ne $item.size) { $hashFail.Add(('{0}|{1}: dest size {2} != source {3}' -f $pl.folder, $item.rel, $di.Length, $item.size)); continue }
      $d1 = Md5Of $dstP
      $d2 = ''
      if ($item.size -gt $bigBytes) { $d2 = Md5Of $dstP; if ($d2 -ne $d1) { $hashFail.Add(('{0}|{1}: big file read twice, two different hashes ({2} / {3})' -f $pl.folder, $item.rel, $d1, $d2)); continue } }
      if ($d1 -ne $sm2) { $hashFail.Add(('{0}|{1}: md5 read-back mismatch src={2} dst={3}' -f $pl.folder, $item.rel, $sm2, $d1)); continue }
    }
    catch { $readErr.Add(('{0}|{1}: read-back failed {2}' -f $pl.folder, $item.rel, $_.Exception.Message)); continue }
    Add-Content -LiteralPath $ckptFile -Value ('OK`t{0}`t{1}`t{2}`t{3}' -f $pl.folder, $item.rel, $item.size, $sm2) -Encoding UTF8
    $copied++
  }
}

# 3c root docs onto the stick too - same never-clobber-newer rule, same md5 read-back
foreach ($rd in @($cfg.rootDocs)) {
  if (-not $rd) { continue }
  $nm = [string]$rd.toMediaName
  $sp = Join-Path $stageRoot $nm
  $dp = Join-PathText $usbRoot $nm
  if (-not (Test-Path -LiteralPath $sp)) { $readErr.Add(('rootDoc absent in staging: {0}' -f $sp)); continue }
  if ((Test-Path -LiteralPath $dp) -and (Get-Item -LiteralPath $dp).LastWriteTimeUtc -gt (Get-Item -LiteralPath $sp).LastWriteTimeUtc) {
    Log 'KEEP' ('rootDoc newer on the stick, left alone: {0}' -f $dp); continue
  }
  try { Copy-Item -LiteralPath $sp -Destination $dp -Force }
  catch { $readErr.Add(('rootDoc copy failed: {0}' -f $_.Exception.Message)); continue }
  $ra = Md5Of $sp; $rb = Md5Of $dp
  if ($ra -ne $rb) { $hashFail.Add(('rootDoc md5 mismatch {0}: {1} vs {2}' -f $nm, $ra, $rb)) }
  else { $copied++; Log 'OK' ('rootDoc pushed and md5-verified: {0}' -f $dp) }
}

Log 'INFO' ('pushed {0} files | md5 read-back mismatch {1} | copy/read errors {2} | batches {3}' -f $copied, $hashFail.Count, $readErr.Count, $batchNo)
foreach ($x in $hashFail) { Log 'HASHFAIL' $x }
foreach ($x in $readErr) { Log 'READERR' $x }

# ---------------------------------------------------------------- phase 4: hand the numbers to the renderer ----------
$payload = @{
  mode = if ($aborted) { 'aborted' } else { 'run' }; at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  root = $root; stageRoot = $stageRoot; usbRoot = $usbRoot; nextVersion = ('V{0}' -f $script:nextV)
  gates = $gates; blockers = $blockers.ToArray(); stage = $stageResults.ToArray()
  totals = @{ files = $totalCopyFiles; bytes = $totalCopyBytes }
  plans = @($plans | ForEach-Object { @{ folder = $_.folder; files = $_.copy.Count; bytes = [int64](($_.copy | Measure-Object -Property size -Sum).Sum) } })
  newerOnStick = $skipNewerAll.ToArray(); stampSynced = $stampSyncedAll.ToArray()
  gitPush = @{ line = $pushLine; branch = $branch; head = $headSha }
  push = @{ copied = $copied; batches = $batchNo; batchMax = $batchMax; aborted = $aborted }
  failures = @{ hashMismatch = $hashFail.ToArray(); ioErrors = $readErr.ToArray() }
  paths = @{ checkpoint = $ckptFile; log = $script:logFile; reportDir = (Join-Path $root ([string]$cfg.paths.reportDir).Replace('/', '\')); reportPrefix = [string]$cfg.paths.reportPrefix }
  limits = @{ bigFileMb = [int]$cfg.bigFileMb; contentCheckMaxMb = [int]$cfg.contentCheckMaxMb }
}
$payload | ConvertTo-Json -Depth 7 | Set-Content -LiteralPath $statsFile -Encoding UTF8
$rend = Join-Path $PSScriptRoot 'render_usb_refresh_report.js'
$repOut = & (Join-Path $root 'runtime\node\node.exe') $rend $statsFile 2>&1
($repOut | ForEach-Object { [string]$_ }) | ForEach-Object { Log 'rep' $_ }
if ($LASTEXITCODE -ne 0) { Log 'FAIL' 'report renderer exited non-zero'; exit 1 }

if ($aborted) { Log 'FAIL' 'aborted mid-batch (device dropped) - re-run the same command to resume'; exit 1 }
if ($hashFail.Count -gt 0 -or $readErr.Count -gt 0 -or $pushLine -notlike 'OK*') { Log 'FAIL' 'finished WITH problems - see the report'; exit 1 }
Log 'OK' 'USB full refresh complete'
exit 0
