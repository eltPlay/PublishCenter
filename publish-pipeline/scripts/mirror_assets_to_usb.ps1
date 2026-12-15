# mirror_assets_to_usb.ps1 -- mirror the workspace's asset dirs (企业配图 etc.) to the USB.
#
# Why this exists: 企业配图/ is excluded by .gitignore, so the git bare remote on the USB
# cannot restore it. The image pool is the only source for the 配图 gate, so losing it is not
# recoverable by "git checkout". This script mirrors it with robocopy /MIR and then VERIFIES
# file count + byte total on both sides before declaring success.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File mirror_assets_to_usb.ps1            # mirror + verify
#   powershell -NoProfile -ExecutionPolicy Bypass -File mirror_assets_to_usb.ps1 -Check     # report drift only
#   powershell -NoProfile -ExecutionPolicy Bypass -File mirror_assets_to_usb.ps1 -Force     # allow mirroring into a dir we did not create
#   powershell -NoProfile -ExecutionPolicy Bypass -File mirror_assets_to_usb.ps1 -TargetRepo <bare repo>
#       # explicit target used by multi-target backup_all.ps1; standalone runs still derive from git config
#
# Design notes (do not "simplify" these away):
#  - ASCII-only source. PS 5.1 reads .ps1 with the console codepage (this box: 936/GBK), so a
#    non-ASCII literal here would arrive mangled. The Chinese dir names live in
#    publish-pipeline/config.json -> usbBackup.assetDirs and are read as UTF-8 instead.
#  - No absolute workspace path is hardcoded (0922 M0 rule): root is derived from $PSScriptRoot.
#  - The media root is derived from the local backup path (parent of the parent of the bare repo:
#    1016 layout puts it at <media>\git\X.git). The path comes from repo-local git config
#    publishcenter.backupPath (2026-11-02; a legacy 'backup' remote is still honoured), because
#    OpenChamber's source-control binding rejects local-path remotes. The mirror itself lives one
#    level deeper, under config usbBackup.workspaceSubdir - so moving the path still moves
#    everything, and the delivery tree is not the same directory as the bare repo.
#  - robocopy exit codes are bit flags: 0-7 = success, >=8 = real failure. Do not treat 1 as error.

[CmdletBinding()]
param(
  [switch]$Check,
  [switch]$Force,
  [string]$TargetRepo
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)   # .../publish-pipeline/scripts -> workspace root

function Say($tag, $msg) { Write-Host ("[{0}] {1}" -f $tag, $msg) }
function Stat($dir) {
  if (-not (Test-Path -LiteralPath $dir)) { return @{ files = 0; bytes = 0 } }
  $m = Get-ChildItem -LiteralPath $dir -Recurse -File -Force -ErrorAction SilentlyContinue |
       Measure-Object -Property Length -Sum
  $b = 0; if ($m.Sum) { $b = [int64]$m.Sum }
  return @{ files = [int]$m.Count; bytes = $b }
}

try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { Say "WARN" "console encoding not set" }

# 1) config (UTF-8 JSON holds the non-ASCII dir names)
$cfgPath = Join-Path (Join-Path $root 'publish-pipeline') 'config.json'
if (-not (Test-Path -LiteralPath $cfgPath)) { Say "FAIL" "config.json not found: $cfgPath"; exit 2 }
$cfg = (Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json).usbBackup
if (-not $cfg -or -not $cfg.assetDirs -or -not $cfg.mirrorSubdir -or -not $cfg.workspaceSubdir) {
  Say "FAIL" "config.json has no usbBackup.{assetDirs,mirrorSubdir} - see _usbBackupNote"; exit 2
}

# 2) where is the target? explicit -TargetRepo first (multi-target backup_all.ps1), else git config.
Push-Location $root
try {
  if ($TargetRepo) {
    $repoPath = ([string]$TargetRepo).Trim() -replace '^file:///', '' -replace '^file://', '' -replace '[\\/]+$', ''
    Say "INFO" "target repo (override) = $repoPath"
  } else {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if (-not $gitCmd) { Say "FAIL" "git not on PATH - run 恢复环境.bat / runtime\setup-env.ps1"; exit 2 }
    $url = (& git config --get publishcenter.backupPath 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $url) {
      $url = (& git remote get-url backup 2>$null)
      if ($LASTEXITCODE -ne 0 -or -not $url) {
        Say "FAIL" "no backup path configured - mirror has nowhere to go. Set: git config publishcenter.backupPath D:/<media>/git/PublishCenter.git"; exit 2
      }
      Say "WARN" "legacy 'backup' remote in use; migrate with: git config publishcenter.backupPath <path> ; git remote remove backup"
    }
    $repoPath = ([string]$url).Trim() -replace '^file:///', '' -replace '^file://', '' -replace '[\\/]+$', ''
  }
  $mediaRoot = Split-Path -Parent (Split-Path -Parent $repoPath)    # <media>\git\X.git -> <media>
  if (-not (Test-Path -LiteralPath $mediaRoot)) {
    Say "FAIL" "media not present: '$mediaRoot' unreachable (backup path = $repoPath). Plug in the medium."
    Say "HINT" "drive letter changed? git config publishcenter.backupPath <new>\...\PublishCenter.git"
    exit 1
  }
  Say "INFO" "media root = $mediaRoot"
  $migRoot = Join-Path $mediaRoot ([string]$cfg.workspaceSubdir)   # deliverables live in <media>\workspace
  if (-not (Test-Path -LiteralPath $migRoot)) {
    Say "FAIL" "delivery root missing: '$migRoot' - this medium is still on the pre-1016 layout."
    Say "HINT" "run: runtime\python\python.exe 工具脚本\migrate_handoff_layout.py --apply"
    exit 1
  }

  $mirrorRoot = Join-Path $migRoot ([string]$cfg.mirrorSubdir)
  $manifestPath = Join-Path $mirrorRoot ([string]$cfg.manifestName)
  $report = @{}
  $anyFail = $false

  foreach ($name in $cfg.assetDirs) {
    $src = Join-Path $root ([string]$name)
    $dst = Join-Path $mirrorRoot ([string]$name)
    if (-not (Test-Path -LiteralPath $src)) { Say "FAIL" "source missing: $src"; $anyFail = $true; continue }
    $s = Stat $src

    if ($Check) {
      $d = Stat $dst
      $stale = ($d.files -ne $s.files -or $d.bytes -ne $s.bytes)
      if ($stale) { $anyFail = $true }
      Say $(if ($stale) { 'DRIFT' } else { 'OK  ' }) ("{0}: source {1} files / {2} bytes, mirror {3} / {4}" -f `
          $name, $s.files, $s.bytes, $d.files, $d.bytes)
      $report[[string]$name] = @{ files = $s.files; bytes = $s.bytes; dest = $dst }
      continue
    }

    # 3) /MIR deletes extras at the destination -> refuse to run into a directory we did not create.
    if ((Test-Path -LiteralPath $dst) -and -not (Test-Path -LiteralPath $manifestPath) -and -not $Force) {
      Say "FAIL" "$dst exists but there is no $([string]$cfg.manifestName) there - refusing to /MIR into an unknown tree."
      Say "HINT" "if you are sure it is the right place, re-run with -Force."
      $anyFail = $true; continue
    }

    # 4) mirror
    $rc = & robocopy $src $dst '/MIR' '/NFL' '/NDL' '/NP' '/NJH' '/NJS' '/R:1' '/W:1' '/XJ' '/COPY:DAT' '/XO'
    $robocopyRc = $LASTEXITCODE
    if ($robocopyRc -ge 8) {
      Say "FAIL" "robocopy exited $robocopyRc for $name (>=8 is a real error; 0-7 are success flags)"
      $anyFail = $true; continue
    }

    # 5) verify by counting both sides - a robocopy "success" with a half-written tree is the failure
    #    mode worth guarding (removable media + prior ejection).
    $d = Stat $dst
    if ($d.files -ne $s.files -or $d.bytes -ne $s.bytes) {
      Say "FAIL" ("{0}: mirror mismatch - source {1}/{2} bytes, mirror {3}/{4} bytes (rc={5})" -f `
          $name, $s.files, $s.bytes, $d.files, $d.bytes, $robocopyRc)
      $anyFail = $true
    } else {
      Say "OK  " ("{0}: {1} files / {2} bytes mirrored (robocopy rc={3})" -f $name, $d.files, $d.bytes, $robocopyRc)
    }
    $report[[string]$name] = @{ files = $d.files; bytes = $d.bytes; rc = $robocopyRc; dest = $dst }
  }

  if ($anyFail) { Say "FAIL" "mirror not verified - see the lines above"; exit 1 }

  if ($Check) { Say "OK  " "no drift"; exit 0 }

  # 6) manifest is what selfcheck section 9 reads to tell "backed up" from "never mirrored"
  if (-not (Test-Path -LiteralPath $mirrorRoot)) { New-Item -ItemType Directory -Path $mirrorRoot -Force | Out-Null }
  $meta = [ordered]@{
    note      = 'Written by publish-pipeline/scripts/mirror_assets_to_usb.ps1. Read by runtime/selfcheck.js section 9. Do not hand-edit.'
    at        = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    workspace = $root
    dirs      = $report
  }
  (ConvertTo-Json $meta -Depth 5) | Set-Content -LiteralPath $manifestPath -Encoding UTF8
  Say "OK  " "manifest written: $manifestPath"
  exit 0
}
finally { Pop-Location }
