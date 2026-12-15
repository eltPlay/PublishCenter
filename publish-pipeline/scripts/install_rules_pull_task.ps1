# install_rules_pull_task.ps1 -- register the daily "rules fast lane" pull (1102).
#
# WHAT
#   Creates task PublishCenter-RulesPull-Daily on the CUSTOMER machine: every day at 04:20,
#   as SYSTEM, run publish-pipeline\scripts\pull_rules.ps1. 04:20 sits after the 04:10
#   apply window and before the 04:30 creation class, so a rule edited on the company
#   machine yesterday afternoon is in force this morning instead of the day after.
#   (1103 namespace migration; legacy name WorkBuddy-RulesPull-Daily is still accepted by
#   the pull script while a machine awaits its cutover window.)
#
# WHY SYSTEM
#   The pull touches only workspace files (no user profile, no DPAPI state), so it must
#   not depend on anyone being signed in at 04:20.
#
# IDEMPOTENT: re-running replaces the task definition in place (same name, same id).
#
# USAGE (customer machine, elevated shell)
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_rules_pull_task.ps1
#   -WsRoot D:/path/to/workspace -Time 04:20
param(
  [string]$WsRoot = 'D:/path/to/workspace',
  [string]$TaskName = 'PublishCenter-RulesPull-Daily',
  [string]$Time = '04:20'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

if (Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' }) {
  Write-Host '[x] PublishCenter-DeployHttp (legacy WorkBuddy-DeployHttp) task found: this is the COMPANY machine. Aborting.'
  exit 3
}
$script = Join-Path $WsRoot 'publish-pipeline\scripts\pull_rules.ps1'
if (-not (Test-Path -LiteralPath $script)) {
  Write-Host "[x] pull_rules.ps1 not found: $script (pull the channel first, or apply a package that carries it)"
  exit 2
}

$arg = '-NoProfile -ExecutionPolicy Bypass -File "' + $script + '" -WsRoot "' + $WsRoot + '"'
$action    = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
$trigger   = New-ScheduledTaskTrigger -Daily -At $Time
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings  = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
             -ExecutionTimeLimit (New-TimeSpan -Minutes 20) `
             -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal `
  -Settings $settings -Description 'Pull the company-side rules fast lane (04:20, before the 04:30 class).' -Force | Out-Null
Write-Host ("[OK] task registered: {0} daily {1} SYSTEM -> {2}" -f $TaskName, $Time, $script)
$t = Get-ScheduledTask -TaskName $TaskName
Write-Host ("     state={0} next={1}" -f $t.State, (Get-ScheduledTaskInfo -TaskName $TaskName).NextRunTime)
exit 0
