# install_daily_dashboard_task.ps1 -- register the 08:40 daily dashboard + push task (2026-12-11)
#
# WHY: daily_dashboard_cron.js already ingests the remote snapshots, reconciles three sources
#      (delivery / ledger / dashboard), runs the integrity gate, writes the unified publish
#      ledger, deploys the board and pushes the WeCom morning brief. Until now nothing called
#      it on a schedule, so the "08:40 board" existed only as a manual command.
#
# USAGE:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_daily_dashboard_task.ps1 -Install
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_daily_dashboard_task.ps1 -Query
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_daily_dashboard_task.ps1 -Test
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_daily_dashboard_task.ps1 -Uninstall
#
# NOTES:
#   - Runs as the current Windows user in Interactive logon mode: the WeCom CLI token is per-user.
#   - ASCII-only source: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
#   - -Test runs the full pipeline with --dry-run (no send, no deploy). It still regenerates the
#     local HTML and the unified ledger for today, which is what a manual re-run does.
#   - A failed reconciliation or a stale remote snapshot sends the "data incomplete" alert only;
#     the board is not deployed and the normal brief is not pushed.
param(
  [switch]$Install,
  [switch]$Uninstall,
  [switch]$Query,
  [switch]$Test,
  [string]$TaskName = 'PublishCenter-DailyDashboard',
  [string]$At = '08:40'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = Join-Path $root 'runtime\node\node.exe'
$cron = Join-Path $PSScriptRoot 'daily_dashboard_cron.js'
$actionArgs = '"' + $cron + '"'

function Show-Status {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Host ("TASK {0}: NOT FOUND" -f $TaskName)
    return $false
  }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Host ("TASK {0}: state={1}" -f $TaskName, $task.State)
  Write-Host ("  lastRun={0} lastResult={1} nextRun={2}" -f $info.LastRunTime, $info.LastTaskResult, $info.NextRunTime)
  foreach ($t in $task.Triggers) {
    Write-Host ("  trigger={0} at={1}" -f $t.CimClass.CimClassName, $t.StartBoundary)
  }
  return $true
}

if ($Uninstall) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host ("TASK {0}: NOT FOUND (nothing to remove)" -f $TaskName); exit 0 }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host ("TASK {0}: unregistered" -f $TaskName)
  exit 0
}

if ($Query) {
  if (Show-Status) { exit 0 } else { exit 1 }
}

if ($Test) {
  if (-not (Test-Path -LiteralPath $node)) { Write-Host ("ERROR: node not found: {0}" -f $node); exit 2 }
  if (-not (Test-Path -LiteralPath $cron)) { Write-Host ("ERROR: cron not found: {0}" -f $cron); exit 2 }
  & $node $cron --dry-run
  exit $LASTEXITCODE
}

if (-not $Install) {
  Write-Host 'USAGE: -Install | -Query | -Test | -Uninstall [-TaskName name] [-At 08:40]'
  exit 2
}

if (-not (Test-Path -LiteralPath $node)) { Write-Host ("ERROR: node not found: {0}" -f $node); exit 2 }
if (-not (Test-Path -LiteralPath $cron)) { Write-Host ("ERROR: cron not found: {0}" -f $cron); exit 2 }

$action = New-ScheduledTaskAction -Execute $node -Argument $actionArgs -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

try {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
} catch {
  Write-Host ("ERROR: register failed: {0}" -f $_.Exception.Message)
  Write-Host 'HINT: run this from an elevated PowerShell if the policy requires it.'
  exit 1
}
Write-Host ("TASK {0}: registered (daily {1})" -f $TaskName, $At)
Show-Status | Out-Null
exit 0
