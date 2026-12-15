# install_backup_all_task.ps1 -- register the nightly unified backup task (1207).
#
# WHY an installer: the task shape (time, principal, action, time limit) is a fact future sessions
# and other machines need. A command that only lived in one transcript makes "how was this
# registered?" unanswerable. Same shape as install_inbox_prune_task.ps1 /
# install_stale_instance_reaper.ps1.
#
# WHAT IT REGISTERS: PublishCenter-BackupAll, daily at 01:00, running backup_all.ps1 as the
# current interactive user.
# TASK RESULT: LastTaskResult 0x2 is backup_all.ps1 exit 2 = the main target succeeded but an
# optional target (USB) is absent or unconfigured. That is the expected warning state on a box
# with no external medium, NOT a failure. 0x0 requires every target present (USB plugged in).
#   - Interactive user, NOT SYSTEM: git needs the user's ~/.ssh config and reads a user-owned repo;
#     SYSTEM also hits "detected dubious ownership" on user worktrees.
#   - 01:00 sits after the 23:30 wrapup/reaper slot and before the 02:00 Hub database backup;
#     it also avoids 03:40 log rotation, 04:05 inbox prune, 04:20 ExampleB supply line and the
#     05:00/06:00 publish shift.
#   - Execution limit 90 minutes: the asset mirror copies the image tree (hundreds of MB).
#
# USAGE:
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_backup_all_task.ps1 -Install
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_backup_all_task.ps1 -Query
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_backup_all_task.ps1 -Remove
#   ... -AtHour 1 -AtMinute 0
# Exit: 0 ok / 1 dependency missing or readback mismatch / 2 bad usage.
# ASCII-only source (PS 5.1 reads a BOM-less .ps1 as ANSI on zh-CN boxes).
param(
  [switch]$Install,
  [switch]$Query,
  [switch]$Remove,
  [ValidateRange(0,23)] [int]$AtHour = 1,
  [ValidateRange(0,59)] [int]$AtMinute = 0
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$taskName = 'PublishCenter-BackupAll'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$entry = Join-Path $PSScriptRoot 'backup_all.ps1'
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

if ($Query) {
  $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if (-not $t) { Write-Host ("task       : {0}  NOT REGISTERED" -f $taskName) }
  else {
    $i = Get-ScheduledTaskInfo -TaskName $taskName
    Write-Host ("task       : {0}  state={1}" -f $taskName, $t.State)
    Write-Host ("principal  : {0}  logonType={1}  runLevel={2}" -f $t.Principal.UserId, $t.Principal.LogonType, $t.Principal.RunLevel)
    Write-Host ("action     : {0} {1}" -f $t.Actions[0].Execute, $t.Actions[0].Arguments)
    Write-Host ("trigger    : {0}" -f (($t.Triggers | ForEach-Object { $_.StartBoundary }) -join ' ; '))
    Write-Host ("lastRun    : {0}  result=0x{1:X}  next={2}" -f $i.LastRunTime, $i.LastTaskResult, $i.NextRunTime)
  }
  exit 0
}

if ($Remove) {
  if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host ("removed task {0}" -f $taskName)
  } else { Write-Host ("task {0} is not registered - nothing to remove" -f $taskName) }
  exit 0
}

if (-not $Install) { Write-Host 'nothing to do: pass -Install, -Query or -Remove'; exit 2 }
if (-not (Test-Path -LiteralPath $entry)) { Write-Host ("[x] backup_all.ps1 not found: {0}" -f $entry); exit 1 }
if (-not (Test-Path -LiteralPath $psExe)) { Write-Host ("[x] powershell.exe not found: {0}" -f $psExe); exit 1 }

$arguments = ('-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f $entry)
$action = New-ScheduledTaskAction -Execute $psExe -Argument $arguments -WorkingDirectory $root
$at = (Get-Date).Date.AddHours($AtHour).AddMinutes($AtMinute)
$trigger = New-ScheduledTaskTrigger -Daily -At $at
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -Hidden `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 90) `
  -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

try {
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
    -Principal $principal -Settings $settings -Force | Out-Null
} catch {
  Write-Host ("[x] register {0} failed: {1}" -f $taskName, $_.Exception.Message)
  Write-Host 'HINT: run from an elevated PowerShell if policy requires it.'
  exit 1
}

$t = Get-ScheduledTask -TaskName $taskName
$i = Get-ScheduledTaskInfo -TaskName $taskName
Write-Host ("registered {0}: daily {1:D2}:{2:D2} as {3} -> {4}" -f `
  $taskName, $AtHour, $AtMinute, $t.Principal.UserId, $t.Actions[0].Arguments)
Write-Host ("readback   : state={0} next={1}" -f $t.State, $i.NextRunTime)

if ($t.Actions[0].Arguments -notmatch 'backup_all\.ps1') {
  Write-Host '[x] READBACK MISMATCH: action does not point at backup_all.ps1'
  exit 1
}
if (-not ($t.Triggers | Where-Object { $_.StartBoundary -and ([datetime]$_.StartBoundary).Hour -eq $AtHour -and ([datetime]$_.StartBoundary).Minute -eq $AtMinute })) {
  Write-Host '[x] READBACK MISMATCH: daily trigger time is not what we registered'
  exit 1
}
exit 0
