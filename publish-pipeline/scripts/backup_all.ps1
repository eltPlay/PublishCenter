# backup_all.ps1 -- one nightly entry for multi-target backups.
#
# WHY: wrapup used to list two manual steps (push_git_backup.ps1 + mirror_assets_to_usb.ps1).
# A rule that depends on somebody remembering two commands gets skipped. This wrapper runs the
# same commit + the same asset mirror for every configured target, judges each target on its own,
# and never hides one target's result behind another's failure.
#
# TARGETS: publish-pipeline/config.json -> backupTargets (a list). Each entry:
#   { "name": "staging", "kind": "staging", "repoKey": "publishcenter.backupPath" }
#   { "name": "usb",     "kind": "usb",     "repoKey": "publishcenter.usbPath", "optional": true }
# - repoKey is read from repo-local git config, so no machine path enters git.
# - repo may also be a literal path (tests / one-off).
# - optional=true: medium absent is a WARNING (exit 2), not a failure.
# - No backupTargets key -> legacy single target from publishcenter.backupPath / 'backup' remote.
#
# PER-TARGET WORK:
#   1) push_git_backup.ps1 -BackupPath <target repo>   (text layer; GitHub pushed once for the run)
#   2) mirror_assets_to_usb.ps1 -TargetRepo <target repo> (asset layer; same source/config)
#   A target that is present gets both steps even if the other step or target fails.
#   The commit is not recreated per target; only the push target changes. Subsequent targets use
#   -NoGithub so one run contacts GitHub once.
#
# MEDIA STATES / EXIT CODES:
#   0 = every target OK
#   1 = at least one target failed (git push / robocopy / verify / config / mounted-but-missing path)
#   2 = no target failed, but at least one optional target was absent or unconfigured (warning).
#   "drive not mounted" is absent (WARN when optional); "drive mounted but repo path missing" is a
#   real failure, because that is a re-format/move, not an unplugged USB.
#
# DRY RUN: -DryRun calls both children in their report-only -Check mode and writes no log line.
#   Failure/drift still exits 1/2; nothing pretends to succeed.
#
# LOG: one line per target per real run, appended to publish-pipeline\out\backup_all.log
#   <ts> | run=<id> | target=<name> | result=... | text=... | assets=... | time=... | run_total=... | exit=N
#   wrapup.py reads the last line's exit= to decide whether a human needs to look at backups.
#   ASCII path on purpose: a BOM-less .ps1 with a Chinese literal is decoded as ANSI by PS 5.1.
#
# USAGE:
#   powershell -NoProfile -ExecutionPolicy Bypass -File backup_all.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File backup_all.ps1 -DryRun
#   powershell -NoProfile -ExecutionPolicy Bypass -File backup_all.ps1 -NoGithub
#   test overrides: -TargetsJson <json> -ConfigPath <json> -PushScript <path> -MirrorScript <path> -LogPath <path>
#
# ASCII-only source: Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI on zh-CN boxes.
[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$NoGithub,
  [string]$PushScript,
  [string]$MirrorScript,
  [string]$LogPath,
  [string]$TargetsJson,
  [string]$ConfigPath,
  [string]$LegacyBackupPath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $PushScript)   { $PushScript   = Join-Path $PSScriptRoot 'push_git_backup.ps1' }
if (-not $MirrorScript) { $MirrorScript = Join-Path $PSScriptRoot 'mirror_assets_to_usb.ps1' }
if (-not $LogPath)      { $LogPath      = Join-Path $root 'publish-pipeline\out\backup_all.log' }
if (-not $ConfigPath)   { $ConfigPath   = Join-Path $root 'publish-pipeline\config.json' }

function Say($tag, $msg) { Write-Host ("[{0}] {1}" -f $tag, $msg) }
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { Say 'WARN' 'could not set console output encoding' }

function Get-GitValue {
  param([string]$Key)
  if (-not $Key) { return '' }
  Push-Location $root
  try {
    $v = (& git config --get $Key 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $v) { return '' }
    return ([string]$v).Trim()
  } finally { Pop-Location }
}

function Get-LegacyBackupPath {
  $p = Get-GitValue 'publishcenter.backupPath'
  if ($p) { return $p }
  Push-Location $root
  try {
    $p = (& git remote get-url backup 2>$null)
    if ($LASTEXITCODE -ne 0) { return '' }
    return ([string]$p).Trim()
  } finally { Pop-Location }
}

function Normalize-Repo {
  param([string]$Repo)
  if (-not $Repo) { return '' }
  return ([string]$Repo).Trim() -replace '^file:///', '' -replace '^file://', '' -replace '[\\/]+$', ''
}

function Get-TargetState {
  param([string]$Repo)
  if (-not $Repo) { return @{ state = 'unconfigured'; reason = 'no repo path'; mediaRoot = '' } }
  $drive = ''
  if ($Repo -match '^([A-Za-z]:)') { $drive = $Matches[1].ToUpper() }
  if ($drive -and -not (Test-Path -LiteralPath ($drive + '\'))) {
    return @{ state = 'absent'; reason = ($drive + ' not mounted'); mediaRoot = '' }
  }
  if (-not (Test-Path -LiteralPath $Repo)) {
    return @{ state = 'broken'; reason = 'repo path missing under a mounted drive'; mediaRoot = '' }
  }
  $mediaRoot = Split-Path -Parent (Split-Path -Parent $Repo)
  if (-not $mediaRoot -or -not (Test-Path -LiteralPath $mediaRoot)) {
    return @{ state = 'broken'; reason = 'media root missing'; mediaRoot = '' }
  }
  return @{ state = 'present'; reason = ''; mediaRoot = $mediaRoot }
}

function Get-Config {
  if (-not (Test-Path -LiteralPath $ConfigPath)) { return $null }
  try { return (Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json) }
  catch { Say 'WARN' ("could not parse config {0}: {1}" -f $ConfigPath, $_.Exception.Message); return $null }
}

function Get-Targets {
  param($Cfg)
  $raw = $null
  if ($TargetsJson) {
    try { $raw = $TargetsJson | ConvertFrom-Json }
    catch { Say 'FAIL' ("invalid -TargetsJson: {0}" -f $_.Exception.Message); return @() }
  } elseif ($Cfg -and $Cfg.backupTargets) {
    $raw = $Cfg.backupTargets
  } else {
    $legacy = $LegacyBackupPath
    if (-not $legacy) { $legacy = Get-LegacyBackupPath }
    if (-not $legacy) { return @() }
    Say 'INFO' 'config has no backupTargets - using legacy single backupPath target'
    $raw = @([pscustomobject]@{ name = 'default'; kind = 'legacy'; repo = $legacy; optional = $false })
  }

  $out = @()
  $i = 0
  foreach ($e in @($raw)) {
    if ($null -eq $e) { continue }
    $i++
    $name = [string]$e.name
    if (-not $name) { $name = 'target' + $i }
    $repo = [string]$e.repo
    if (-not $repo) { $repo = Get-GitValue ([string]$e.repoKey) }
    $repo = Normalize-Repo $repo
    $optional = $false
    if ($null -ne $e.optional) { $optional = [bool]$e.optional }
    $kind = [string]$e.kind
    if (-not $kind) { $kind = 'other' }
    $st = Get-TargetState -Repo $repo
    $out += [pscustomobject]@{
      name = $name; kind = $kind; optional = $optional; repo = $repo
      state = $st.state; reason = $st.reason; mediaRoot = $st.mediaRoot
      textStatus = 'SKIP'; textSec = 0; head = '?'
      assetStatus = 'SKIP'; assetSec = 0; files = '?'; bytes = '?'
      result = 'SKIP'; textTime = 0; assetTime = 0; totalSec = 0
    }
  }
  return $out
}

function Invoke-Child {
  param([string]$Label, [string]$Path, [hashtable]$Params)
  if (-not (Test-Path -LiteralPath $Path)) {
    Say 'FAIL' ("{0}: script not found: {1}" -f $Label, $Path)
    return [pscustomobject]@{ rc = 127; sec = 0; out = @() }
  }
  $argText = ''
  if ($Params -and $Params.Count -gt 0) {
    $argText = (($Params.Keys | Sort-Object | ForEach-Object {
      if ($_ -eq 'BackupPath' -or $_ -eq 'TargetRepo') { '-{0} {1}' -f $_, $Params[$_] }
      else { '-{0}' -f $_ }
    }) -join ' ')
  }
  Say 'RUN ' ("{0}: {1} {2}" -f $Label, $Path, $argText)
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $Path @Params 2>&1
    $rc = $LASTEXITCODE
  } catch {
    $out = @($_.Exception.Message)
    $rc = 126
  } finally {
    $ErrorActionPreference = $prevEap
    $sw.Stop()
  }
  foreach ($line in $out) { Say $Label ([string]$line) }
  return [pscustomobject]@{ rc = [int]$rc; sec = [math]::Round($sw.Elapsed.TotalSeconds, 1); out = $out }
}

function Get-RepoHead {
  param([string]$Repo)
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($Repo) {
      $h = (& git --git-dir=$Repo rev-parse --short HEAD 2>$null)
      if ($LASTEXITCODE -eq 0 -and $h) { return ([string]$h).Trim() }
    }
    Push-Location $root
    try {
      $h = (& git rev-parse --short HEAD 2>$null)
      if ($LASTEXITCODE -eq 0 -and $h) { return ([string]$h).Trim() }
    } finally { Pop-Location }
    return '?'
  } finally { $ErrorActionPreference = $prevEap }
}

function Get-MirrorTotals {
  param([string]$MediaRoot, [string]$WorkspaceSubdir, [string]$MirrorSubdir)
  if (-not $MediaRoot) { return @{ files = '?'; bytes = '?' } }
  $p = Join-Path (Join-Path (Join-Path $MediaRoot $WorkspaceSubdir) $MirrorSubdir) 'asset_mirror_manifest.json'
  if (-not (Test-Path -LiteralPath $p)) { return @{ files = '?'; bytes = '?' } }
  try {
    $m = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
    $f = 0; $b = [int64]0
    if ($m.dirs) {
      foreach ($d in $m.dirs.PSObject.Properties) {
        $f += [int]$d.Value.files
        $b += [int64]$d.Value.bytes
      }
    }
    return @{ files = $f; bytes = $b }
  } catch { return @{ files = '?'; bytes = '?' } }
}

$cfg = Get-Config
$workspaceSubdir = 'workspace'
$mirrorSubdir = 'asset-mirror'
if ($cfg -and $cfg.usbBackup) {
  if ($cfg.usbBackup.workspaceSubdir) { $workspaceSubdir = [string]$cfg.usbBackup.workspaceSubdir }
  if ($cfg.usbBackup.mirrorSubdir) { $mirrorSubdir = [string]$cfg.usbBackup.mirrorSubdir }
}

$targets = @(Get-Targets -Cfg $cfg)
$wall = [System.Diagnostics.Stopwatch]::StartNew()
$runId = (Get-Date).ToString('yyyyMMdd-HHmmss')
if ($targets.Count -eq 0) {
  Say 'FAIL' 'no backup targets configured (config.backupTargets / publishcenter.backupPath)'
  if (-not $DryRun) {
    try {
      $logDir = Split-Path -Parent $LogPath
      if ($logDir -and -not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
      $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
      Add-Content -LiteralPath $LogPath -Encoding UTF8 -Value ("{0} | run={1} | target=none | result=FAIL(no-targets) | text=SKIP(0s,head=?) | assets=SKIP(0s,?f/?B) | time=0s | run_total=0s | exit=1" -f $stamp, $runId)
    } catch { Say 'WARN' ("could not write log: {0}" -f $_.Exception.Message) }
  }
  exit 1
}

if ($DryRun) { Say 'INFO' 'dry run: children run in -Check mode; no log line is written' }

$githubAttempted = $false
foreach ($t in $targets) {
  Say 'TARGET' ("{0} ({1}, optional={2}) state={3}" -f $t.name, $t.repo, $t.optional, $t.state)
  $textSec = 0; $assetSec = 0

  if ($t.state -eq 'present') {
    $p = @{ BackupPath = $t.repo }
    if ($NoGithub -or $githubAttempted) { $p['NoGithub'] = $true }
    if ($DryRun) { $p['Check'] = $true }
    $r = Invoke-Child -Label ('text:' + $t.name) -Path $PushScript -Params $p
    $textSec = $r.sec
    if (-not $NoGithub -and -not $githubAttempted) { $githubAttempted = $true }
    if ($r.rc -eq 0) { $t.textStatus = 'OK'; $t.head = Get-RepoHead -Repo $t.repo }
    else { $t.textStatus = 'FAIL(rc=' + $r.rc + ')'; $t.head = '?' }

    $m = @{ TargetRepo = $t.repo }
    if ($DryRun) { $m['Check'] = $true }
    $r = Invoke-Child -Label ('assets:' + $t.name) -Path $MirrorScript -Params $m
    $assetSec = $r.sec
    if ($r.rc -eq 0) { $t.assetStatus = 'OK' } else { $t.assetStatus = 'FAIL(rc=' + $r.rc + ')' }
    $tot = Get-MirrorTotals -MediaRoot $t.mediaRoot -WorkspaceSubdir $workspaceSubdir -MirrorSubdir $mirrorSubdir
    $t.files = $tot.files; $t.bytes = $tot.bytes
  } elseif ($t.state -eq 'absent') {
    if (-not $NoGithub -and -not $githubAttempted) {
      # The GitHub leg is independent of local media: run it once even when the first target is out.
      $p = @{ BackupPath = $t.repo; QuietIfAbsent = $true }
      if ($DryRun) { $p['Check'] = $true }
      $r = Invoke-Child -Label ('text:' + $t.name) -Path $PushScript -Params $p
      $textSec = $r.sec
      $githubAttempted = $true
      if ($r.rc -eq 0) { $t.textStatus = 'WARN(media-absent;GitHub-leg-rc=0)' }
      else { $t.textStatus = 'FAIL(rc=' + $r.rc + ')' }
      if (-not $t.optional) {
        if ($t.textStatus -like 'WARN*') { $t.textStatus = 'FAIL(media-absent;GitHub-leg-rc=0)' }
      }
    } else {
      if ($t.optional) { $t.textStatus = 'WARN(media-absent)' } else { $t.textStatus = 'FAIL(media-absent)' }
    }
    if ($t.optional) { $t.assetStatus = 'WARN(media-absent;not-run)' } else { $t.assetStatus = 'FAIL(media-absent;not-run)' }
    Say 'WARN' ("{0}: {1} - asset step not run (explicit, not silent)" -f $t.name, $t.reason)
  } else {
    # unconfigured / broken: a mounted drive with a missing repo is a failure, never "not plugged".
    $why = $t.state + ': ' + $t.reason
    if ($t.optional -and $t.state -eq 'unconfigured') {
      $t.textStatus = 'WARN(unconfigured)'; $t.assetStatus = 'WARN(unconfigured)'
    } else {
      $t.textStatus = 'FAIL(' + $why + ')'; $t.assetStatus = 'FAIL(' + $why + ')'
    }
    Say 'FAIL' ("{0}: {1}" -f $t.name, $why)
  }

  $t.textTime = $textSec
  $t.assetTime = $assetSec
  $t.totalSec = [math]::Round($textSec + $assetSec, 1)
  $bad = ($t.textStatus -like 'FAIL*') -or ($t.assetStatus -like 'FAIL*')
  $warn = ($t.textStatus -like 'WARN*') -or ($t.assetStatus -like 'WARN*')
  if ($bad) { $t.result = 'FAIL' } elseif ($warn) { $t.result = 'WARN' } else { $t.result = 'OK' }
}

$wall.Stop()
$runTotal = [math]::Round($wall.Elapsed.TotalSeconds, 1)
$anyFail = @($targets | Where-Object { $_.result -eq 'FAIL' }).Count -gt 0
$anyWarn = @($targets | Where-Object { $_.result -eq 'WARN' }).Count -gt 0
$exitCode = 0
if ($anyFail) { $exitCode = 1 } elseif ($anyWarn) { $exitCode = 2 }

Say 'SUM ' ("targets={0} ok={1} warn={2} fail={3} total={4}s exit={5}" -f `
  $targets.Count,
  @($targets | Where-Object { $_.result -eq 'OK' }).Count,
  @($targets | Where-Object { $_.result -eq 'WARN' }).Count,
  @($targets | Where-Object { $_.result -eq 'FAIL' }).Count,
  $runTotal, $exitCode)
foreach ($t in $targets) {
  Say 'RESULT' ("{0}: {1} | text={2} assets={3} | {4}s" -f $t.name, $t.result, $t.textStatus, $t.assetStatus, $t.totalSec)
}
if ($exitCode -eq 1) { Say 'FAIL' 'at least one target failed - every target was attempted; see the lines above' }
if ($exitCode -eq 2) { Say 'WARN' 'no target failed, but an optional target is absent/unconfigured (warning, not a failure)' }

if (-not $DryRun) {
  $stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  try {
    $logDir = Split-Path -Parent $LogPath
    if ($logDir -and -not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    foreach ($t in $targets) {
      $line = ("{0} | run={1} | target={2} | result={3} | text={4}({5}s,head={6}) | assets={7}({8}s,{9}f/{10}B) | time={11}s | run_total={12}s | exit={13}" -f `
        $stamp, $runId, $t.name, $t.result, $t.textStatus, $t.textTime, $t.head, $t.assetStatus, $t.assetTime, $t.files, $t.bytes, $t.totalSec, $runTotal, $exitCode)
      Add-Content -LiteralPath $LogPath -Encoding UTF8 -Value $line
    }
    Say 'LOG ' ("{0} ({1} line(s), one per target)" -f $LogPath, $targets.Count)
  } catch {
    Say 'FAIL' ("could not write log {0}: {1}" -f $LogPath, $_.Exception.Message)
    if ($exitCode -eq 0) { $exitCode = 1 }
  }
}

exit $exitCode
