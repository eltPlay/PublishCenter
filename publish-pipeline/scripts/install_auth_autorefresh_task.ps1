# install_auth_autorefresh_task.ps1 -- register/update the daily "auto re-login before the 06:00 run" task.
# ASCII ONLY on purpose: the Windows console reads .ps1 as GBK, so any Chinese here gets mangled.
# The task command line contains Chinese enterprise names, so it lives in auth-autorefresh-task.json
# (UTF-8) and is read in at runtime -- change the command line there, never here.
#
#   (no switch)  print what is registered now; change nothing
#   -Apply       register or overwrite the task from the JSON
#   -Remove      unregister the task
#
# NOTE: do NOT run this through the run_ps1_utf8 wrapper. That wrapper prepends a prologue to the file
#   it runs, and a prologue ahead of `param(...)` silently kills the parameter block -- seen on 1030:
#   it also rewrote this file on disk, `param` became CommandNotFoundException and -Apply stopped
#   working. Call it directly:
#     powershell -NoProfile -ExecutionPolicy Bypass -File publish-pipeline\scripts\install_auth_autorefresh_task.ps1 -Apply

param(
  [switch]$Apply,
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$wsRoot = Split-Path -Parent (Split-Path -Parent $scriptDir)
$cfgPath = Join-Path $scriptDir 'auth-autorefresh-task.json'

if (-not (Test-Path -LiteralPath $cfgPath)) {
  Write-Host "[FAIL] missing config: $cfgPath"
  exit 2
}
$cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$name = $cfg.taskName

function Get-ActionLine($t) {
  # CIM property is `Arguments` (plural). Reading `.Argument` returns nothing, which would make the
  # post-register self-check fail against a task that had actually been written correctly.
  ($t.Actions | ForEach-Object { ('{0} {1}' -f $_.Execute, $_.Arguments) }) -join ' ;; '
}

function Show-Current {
  $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if (-not $t) { Write-Host "state=NOT REGISTERED  task=$name"; return }
  $i = $t | Get-ScheduledTaskInfo
  Write-Host "state=$($t.State)  task=$name"
  Write-Host "next=$($i.NextRunTime)  last=$($i.LastRunTime)  lastResult=$($i.LastTaskResult)"
  Write-Host ("action=" + (Get-ActionLine $t))
  Write-Host "principal=$($t.Principal.UserId) / $($t.Principal.LogonType)"
}

Show-Current

if ($Remove) {
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
  Write-Host "[OK ] unregistered $name"
  exit 0
}

if (-not $Apply) {
  Write-Host ''
  Write-Host '(read-only pass; nothing changed. add -Apply to register/update.)'
  exit 0
}

$nodeExe = Join-Path $wsRoot ($cfg.nodeExe -replace '\\', [IO.Path]::DirectorySeparatorChar)
$scriptJs = Join-Path $wsRoot ($cfg.script -replace '\\', [IO.Path]::DirectorySeparatorChar)
foreach ($p in @($nodeExe, $scriptJs)) {
  if (-not (Test-Path -LiteralPath $p)) { Write-Host "[FAIL] path not found: $p"; exit 2 }
}

# Keep the script path quoted so a workspace folder containing a space still works.
$argLine = '"' + $scriptJs + '" ' + $cfg.argument

$action = New-ScheduledTaskAction -Execute $nodeExe -Argument $argLine -WorkingDirectory $wsRoot
$trigger = New-ScheduledTaskTrigger -Daily -At $cfg.time
# Interactive + the desktop user: auto re-login drives a real browser profile, and Chrome cookies are
# DPAPI-bound to the CurrentUser, so a SYSTEM-run task would silently fail to read them.
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::FromHours(2)) -MultipleInstances IgnoreNew

# -Force is not optional: the task already exists on machines that were set up by hand, and
# Register-ScheduledTask without it dies with 0x800700b7 "already exists" (seen on 1030).
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal `
  -Settings $settings -Force `
  -Description 'Daily auto re-login of near-expiry platform sessions before the 06:00 publish run (publish-pipeline/auth-manager/auto-refresh.js).' | Out-Null

Write-Host ''
Write-Host '[OK ] registered. re-reading:'
Show-Current

$check = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
if (-not $check) { Write-Host '[FAIL] task vanished after register'; exit 1 }
$got = (Get-ActionLine $check)
if ($got -notlike ('*' + $cfg.argument + '*')) {
  Write-Host "[FAIL] argument did not land as expected`n  want~ $($cfg.argument)`n  got    $got"
  exit 1
}
Write-Host '[OK ] argument verified'
exit 0
