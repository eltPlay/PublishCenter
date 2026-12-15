# restore_hotfix_backup.ps1 -- CUSTOMER side: undo a hotfix pull that failed verification (1106).
#
# WHY
#   pull_geo_hotfix.ps1 writes files FIRST and verifies afterwards (the verification runs the
#   installed skill's own suites, so it cannot run on a staging copy). Before 1106 a bundle
#   containing a half-written script therefore LEFT the broken file on the machine: the receipt
#   showed bad=0 + overwrite=N and only the exit code (2) told the truth. This script is the
#   second half of the fix: verification failure => the machine goes back to its pre-push state.
#
# HOW
#   The puller records every file it wrote into <backup>\rollback-plan.json while copying
#   (kind=overwritten means an old copy sits in the backup, kind=created means the file did not
#   exist before). This script reads that plan and, per entry:
#     overwritten -> the failed new copy is moved aside to <backup>\_rejected-new\<rel> and the
#                    backup copy is put back (byte-identical to pre-push);
#     created     -> the failed new copy is moved aside to <backup>\_rejected-new\<rel> (removed).
#   Failed new copies are KEPT (forensics), never deleted. The overlay ledger
#   (_geo-hotfix/state.json) is not touched here: the puller exits before writing it, so the
#   next pull retries the same bundle instead of believing it was delivered.
#
# USAGE (customer machine; normally called by pull_geo_hotfix.ps1, not by hand)
#   powershell -NoProfile -ExecutionPolicy Bypass -File restore_hotfix_backup.ps1 `
#     -PlanFile D:/path/to/workspace\_geo-hotfix-backup\<ts>\rollback-plan.json
#   ... -WsRoot D:/path/to/workspace   override when the plan file was moved elsewhere
#   ... -DryRun   show what would be restored/removed, write nothing
#
# 1112: -WsRoot is OPTIONAL now. It used to default to a literal D:/path/to/workspace,
# but machines were renamed to D:/path/to/workspace, so a manual rollback silently targeted a
# directory that no longer exists. The automatic caller always passed -WsRoot explicitly,
# which is why the stale default went unnoticed. We now derive the root from -PlanFile
# (it lives at <WsRoot>\_geo-hotfix-backup\<ts>\rollback-plan.json) and fall back to
# probing the two known roots. $PSScriptRoot is deliberately NOT used: this script may be
# run from any directory, so its own location is not proof of the workspace (1107 lesson).
#
# EXIT CODES: 0 rolled back (or nothing to do) / 1 some entry could not be rolled back / 2 setup
# Pure ASCII on purpose: PS 5.1 reads a BOM-less .ps1 as ANSI and Chinese literals turn into
# fake "file not found" (1009 lesson).
param(
  [string]$WsRoot = '',
  [string]$PlanFile = '',
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

function Test-Ws([string]$p) {
  return ($p -and (Test-Path -LiteralPath (Join-Path $p 'publish-pipeline\scripts\pull_geo_hotfix.ps1')))
}
if (-not $WsRoot) {
  # -PlanFile -> <ts> -> _geo-hotfix-backup -> <WsRoot> (two levels up from its dir)
  $probe = ''
  if ($PlanFile) {
    $d = [IO.Path]::GetDirectoryName($PlanFile)
    if ($d) { $probe = [IO.Path]::GetDirectoryName([IO.Path]::GetDirectoryName($d)) }
  }
  if (Test-Ws $probe) { $WsRoot = $probe }
  if (-not $WsRoot) {
    foreach ($c in @('D:/path/to/workspace', 'D:/path/to/workspace')) {
      if (Test-Ws $c) { $WsRoot = $c; break }
    }
  }
  if (-not $WsRoot) {
    Write-Host '[x] workspace not found from -PlanFile or known roots; pass -WsRoot explicitly'
    exit 2
  }
}
if (-not (Test-Path -LiteralPath $WsRoot)) { Write-Host "[x] workspace not found: $WsRoot"; exit 2 }
if (-not $PlanFile) { Write-Host '[x] -PlanFile required'; exit 2 }
if (-not (Test-Path -LiteralPath $PlanFile)) {
  Write-Host '[rollback] no plan file: this run wrote nothing, nothing to roll back'
  exit 0
}
$plan = Get-Content -LiteralPath $PlanFile -Raw -Encoding UTF8 | ConvertFrom-Json
$entries = @($plan.entries)
if ($entries.Count -eq 0) {
  Write-Host '[rollback] plan is empty: nothing was written, nothing to roll back'
  exit 0
}
# PS 5.1: Split-Path -LiteralPath and -Parent are in DIFFERENT parameter sets (AmbiguousParameterSet),
# so take the directory with .NET instead.
$backupDir = [IO.Path]::GetDirectoryName($PlanFile)
$rejected  = Join-Path $backupDir '_rejected-new'

$restored = 0; $removed = 0; $failed = @()
foreach ($e in $entries) {
  $rel    = [string]$e.rel
  $target = Join-Path $WsRoot ($rel -replace '/', '\')
  $bk     = Join-Path $backupDir ($rel -replace '/', '\')
  $rj     = Join-Path $rejected ($rel -replace '/', '\')
  try {
    if ([string]$e.kind -eq 'created') {
      if (Test-Path -LiteralPath $target) {
        if (-not $DryRun) {
          New-Item -ItemType Directory -Force (Split-Path -LiteralPath $rj) | Out-Null
          Move-Item -LiteralPath $target -Destination $rj -Force
        }
        $removed++
        Write-Host ('  rollback  removed  ' + $rel)
      }
    } else {
      if (-not (Test-Path -LiteralPath $bk)) { $failed += ('backup missing: ' + $rel); continue }
      if (-not $DryRun) {
        if (Test-Path -LiteralPath $target) {
          New-Item -ItemType Directory -Force (Split-Path -LiteralPath $rj) | Out-Null
          Move-Item -LiteralPath $target -Destination $rj -Force
        }
        New-Item -ItemType Directory -Force (Split-Path -LiteralPath $target) | Out-Null
        Copy-Item -LiteralPath $bk -Destination $target -Force
      }
      $restored++
      Write-Host ('  rollback  restored ' + $rel)
    }
  } catch {
    $failed += ($rel + ': ' + $_.Exception.Message)
  }
}
Write-Host ('[rollback] restored=' + $restored + ' removed=' + $removed + ' failed=' + $failed.Count + $(if ($DryRun) { ' (DRY RUN - nothing written)' } else { '' }))
foreach ($x in $failed) { Write-Host ('  [x] ' + $x) }
if (-not $DryRun -and ($restored + $removed) -gt 0) {
  Write-Host ('[rollback] failed new copies kept under: ' + $rejected)
}
if ($failed.Count) { exit 1 }
exit 0
