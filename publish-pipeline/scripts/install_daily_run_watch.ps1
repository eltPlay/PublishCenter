# install_daily_run_watch.ps1 -- register the account-independent daily run watchdog (Phase 1, 2026-12-02)
#
# WHY: the publishing day is currently triggered by an AI-app automation owned by a login account.
#      If that account changes or the app is not running, the day can be skipped with no alert.
#      This task calls node directly (runtime\node\node.exe) and only reads ledgers/artifacts.
#
# USAGE:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_daily_run_watch.ps1 -Install
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_daily_run_watch.ps1 -Query
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_daily_run_watch.ps1 -Test
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_daily_run_watch.ps1 -Uninstall
#
# NOTES:
#   - Runs as the current Windows user in Interactive logon mode; no admin required in the normal case.
#   - ASCII-only source: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
#   - The watchdog never publishes; it only reads and appends one alert line when RED/WARN.
#   - 1214: triggers now cover Saturday/Sunday too (was Mon-Fri only). WHY: with no weekend run there is
#     no daily-watch-<date>.json on Sat/Sun, and the 08:40 board pipeline used to read that absence as a
#     data-integrity failure -> it sent only a "data incomplete" alert and the one client that really did
#     publish on the weekend (example_b 03:00 standalone task) never got reported. The board now treats a
#     rest day as a rest day (day_dashboard.js resolveRestDay), and this task gives it a snapshot to say
#     so. On a rest day the watchdog is frozen by design (no reds, no alert line).
param(
  [switch]$Install,
  [switch]$Uninstall,
  [switch]$Query,
  [switch]$Test,
  [string]$TaskName = 'PublishCenter-DailyRunWatch',
  [string[]]$Times = @('08:30', '12:30', '20:10'),
  [string[]]$DaysOfWeek = @('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday')
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = Join-Path $root 'runtime\node\node.exe'
$watchdog = Join-Path $PSScriptRoot 'daily_run_watchdog.js'
$actionArgs = '"' + $watchdog + '" --mode auto'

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
  if (-not (Test-Path -LiteralPath $watchdog)) { Write-Host ("ERROR: watchdog not found: {0}" -f $watchdog); exit 2 }
  & $node $watchdog --mode auto --dry-run
  exit $LASTEXITCODE
}

if (-not $Install) {
  Write-Host 'USAGE: -Install | -Query | -Test | -Uninstall [-TaskName name] [-Times 08:30,12:30,20:10] [-DaysOfWeek Monday,...,Sunday]'
  exit 2
}

if (-not (Test-Path -LiteralPath $node)) { Write-Host ("ERROR: node not found: {0}" -f $node); exit 2 }
if (-not (Test-Path -LiteralPath $watchdog)) { Write-Host ("ERROR: watchdog not found: {0}" -f $watchdog); exit 2 }

$action = New-ScheduledTaskAction -Execute $node -Argument $actionArgs -WorkingDirectory $root
$triggers = @()
foreach ($at in $Times) {
  $triggers += New-ScheduledTaskTrigger -Weekly -DaysOfWeek $DaysOfWeek -At $at
}
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

try {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Settings $settings -Principal $principal -Force | Out-Null
} catch {
  Write-Host ("ERROR: register failed: {0}" -f $_.Exception.Message)
  Write-Host 'HINT: run this from an elevated PowerShell if the policy requires it.'
  exit 1
}
Write-Host ("TASK {0}: registered ({1} | {2})" -f $TaskName, ($DaysOfWeek -join ','), ($Times -join ','))
Show-Status | Out-Null
exit 0