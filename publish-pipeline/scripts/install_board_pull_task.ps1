# install_board_pull_task.ps1 -- register the 08:30 remote board pull task (2026-12-11)
#
# WHY: the 08:40 dashboard reads remote-status files for ExampleD and ExampleA. Those files are
#      produced by board_daily.js pulling progress/daily-run-log/link tables over 8443. Until
#      now the pull was manual, so a missed pull left yesterday's snapshot in place. This task
#      runs the pull every morning before the dashboard pipeline.
#
# USAGE:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_board_pull_task.ps1 -Install
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_board_pull_task.ps1 -Query
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_board_pull_task.ps1 -Test
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_board_pull_task.ps1 -Uninstall
#
# NOTES:
#   - Runs as the current Windows user in Interactive logon mode, like the dashboard task.
#   - Pulls only: no TRAE deploy, no WeCom push, no publishing.
#   - ASCII-only source: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
#   - A failed or stale pull is caught by day_dashboard's generatedAt age gate at 08:40.
param(
  [switch]$Install,
  [switch]$Uninstall,
  [switch]$Query,
  [switch]$Test,
  [string]$TaskName = 'PublishCenter-BoardPull',
  [string]$At = '08:30'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = Join-Path $root 'runtime\node\node.exe'
$board = Join-Path $PSScriptRoot 'board_daily.js'
$actionArgs = '"' + $board + '" --machines example_d,example_a --skip-verify'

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
  if (-not (Test-Path -LiteralPath $board)) { Write-Host ("ERROR: board_daily not found: {0}" -f $board); exit 2 }
  & $node $board --machines longding,yunyi --skip-verify
  exit $LASTEXITCODE
}

if (-not $Install) {
  Write-Host 'USAGE: -Install | -Query | -Test | -Uninstall [-TaskName name] [-At 08:30]'
  exit 2
}

if (-not (Test-Path -LiteralPath $node)) { Write-Host ("ERROR: node not found: {0}" -f $node); exit 2 }
if (-not (Test-Path -LiteralPath $board)) { Write-Host ("ERROR: board_daily not found: {0}" -f $board); exit 2 }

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