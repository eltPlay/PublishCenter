# install_stale_instance_reaper.ps1 -- register the stale Chrome instance reaper (1207).
#
# WHY: publishing Chrome instances on dedicated ports can survive across days stuck on a login
#      page with no persistent token and no heartbeat. The 9876 idle reaper only reclaims what
#      it sees inside its own process. This task is the independent, resident cleaner.
#
# THREE TASKS (one action each; pre-shift is report-only by design):
#   PublishCenter-StaleChromeReaper-Pre   04:30  --mode pre            (dry-run, arms grace period)
#   PublishCenter-StaleChromeReaper-Post  19:30  --mode post  --apply  (after the 05:00 shift window)
#   PublishCenter-StaleChromeReaper-Daily 23:30  --mode daily --apply  (once-daily catch-up)
#
# USAGE:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_stale_instance_reaper.ps1 -Install
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_stale_instance_reaper.ps1 -Query
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_stale_instance_reaper.ps1 -Test
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_stale_instance_reaper.ps1 -Uninstall
#
# NOTES:
#   - ASCII-only source: PowerShell 5.1 reads a BOM-less .ps1 as ANSI.
#   - Runs as the current interactive user; no admin required in the normal case.
#   - Grace period and publish window live in publish-pipeline/config.json (staleReaper).
param(
  [switch]$Install,
  [switch]$Uninstall,
  [switch]$Query,
  [switch]$Test,
  [string]$PreTime = '04:30',
  [string]$PostTime = '19:30',
  [string]$DailyTime = '23:30'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = Join-Path $root 'runtime\node\node.exe'
$reaper = Join-Path $PSScriptRoot 'stale_instance_reaper.js'

$tasks = @(
  @{ Name = 'PublishCenter-StaleChromeReaper-Pre';   At = $PreTime;   Args = '"' + $reaper + '" --mode pre' },
  @{ Name = 'PublishCenter-StaleChromeReaper-Post';  At = $PostTime;  Args = '"' + $reaper + '" --mode post --apply' },
  @{ Name = 'PublishCenter-StaleChromeReaper-Daily'; At = $DailyTime; Args = '"' + $reaper + '" --mode daily --apply' }
)

function Show-One($t) {
  $task = Get-ScheduledTask -TaskName $t.Name -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host ("TASK {0}: NOT FOUND" -f $t.Name); return $false }
  $info = Get-ScheduledTaskInfo -TaskName $t.Name
  Write-Host ("TASK {0}: state={1} at={2} lastRun={3} lastResult={4}" -f $t.Name, $task.State, $t.At, $info.LastRunTime, $info.LastTaskResult)
  return $true
}

if ($Uninstall) {
  foreach ($t in $tasks) {
    $task = Get-ScheduledTask -TaskName $t.Name -ErrorAction SilentlyContinue
    if ($task) { Unregister-ScheduledTask -TaskName $t.Name -Confirm:$false; Write-Host ("TASK {0}: unregistered" -f $t.Name) }
    else { Write-Host ("TASK {0}: NOT FOUND (nothing to remove)" -f $t.Name) }
  }
  exit 0
}

if ($Query) {
  $all = $true
  foreach ($t in $tasks) { if (-not (Show-One $t)) { $all = $false } }
  if ($all) { exit 0 } else { exit 1 }
}

if ($Test) {
  if (-not (Test-Path -LiteralPath $node)) { Write-Host ("ERROR: node not found: {0}" -f $node); exit 2 }
  if (-not (Test-Path -LiteralPath $reaper)) { Write-Host ("ERROR: reaper not found: {0}" -f $reaper); exit 2 }
  & $node $reaper --mode pre
  exit $LASTEXITCODE
}

if (-not $Install) {
  Write-Host 'USAGE: -Install | -Query | -Test | -Uninstall [-PreTime 04:30] [-PostTime 19:30] [-DailyTime 23:30]'
  exit 2
}

if (-not (Test-Path -LiteralPath $node)) { Write-Host ("ERROR: node not found: {0}" -f $node); exit 2 }
if (-not (Test-Path -LiteralPath $reaper)) { Write-Host ("ERROR: reaper not found: {0}" -f $reaper); exit 2 }

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

foreach ($t in $tasks) {
  $action = New-ScheduledTaskAction -Execute $node -Argument $t.Args -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -Daily -At $t.At
  try {
    Register-ScheduledTask -TaskName $t.Name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  } catch {
    Write-Host ("ERROR: register {0} failed: {1}" -f $t.Name, $_.Exception.Message)
    Write-Host 'HINT: run this from an elevated PowerShell if the policy requires it.'
    exit 1
  }
  Write-Host ("TASK {0}: registered (daily at {1})" -f $t.Name, $t.At)
}
Write-Host 'OK: pre=report-only, post/daily=apply with grace period from config.json'
exit 0
