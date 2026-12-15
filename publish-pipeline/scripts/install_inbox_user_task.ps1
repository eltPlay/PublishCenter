# install_inbox_user_task.ps1 -- CUSTOMER-side registrar for the USER-lane inbox poller (1013).
#
# WHY THIS EXISTS
#   The SYSTEM-lane queue (PublishCenter-InboxPoll-<Suffix>, wb_poll_inbox.ps1) must NEVER
#   launch browsers: Chrome's cookie jar is DPAPI-bound to the desktop user, and a
#   SYSTEM-launched Chrome wipes the real login state (1012 toutiao incident; hard gate
#   REFUSED-SYSTEM-BROWSER in the poller). Before 1013 the escape hatch was a hand-made
#   one-shot task (cred_reg.ps1 recipe) or babysitting a MeshCentral console session.
#   This registrar creates the standing replacement: a second poll task running as the
#   signed-in desktop user, fed by wb_cmd.ps1 -Lane user and whitelist-gated inside the
#   poller (browser-family + Start-ScheduledTask + sync_opencode_config.ps1 ONLY).
#
# RUN AS
#   SYSTEM (e.g. via the reverse queue) or any admin. Registering an Interactive-principal
#   task does NOT need the user's password. The task only fires while that user is signed
#   in -- customer machines keep the console session signed in (0928 rule: no RDP, no lock).
#
# NO WINDOW
#   The action is wscript.exe running a generated .vbs launcher (window style 0, WAIT=True)
#   so the desktop user never sees a console flash, while the task engine still tracks real
#   runtime and MultipleInstances=IgnoreNew prevents overlapping polls.
#
# USAGE (customer machine)
#   (no switch)            register/update: -TaskSuffix ExampleD [-IntervalMin 1] [-RunAs DOMAIN\user]
#   -TuneSystemLane        also re-point PublishCenter-InboxPoll-<Suffix> repetition to
#                          -IntervalMin AND rewrite its -LongPollSec (1106).
#                          1013 upgrade 4-1 was 5min -> 1min; 1106 adds park 25s on both lanes.
#                          Repetition stays minute-granular: Task Scheduler rejects PT30S.
#   -LongPollSec N         0..30, bounded by the shelf clamp; 0 keeps the sleep-based poll
#   -Query                 read-only: state, action, principal, repetition, last result, vbs check
#   -Remove                unregister task + delete the vbs launcher
#   -RunNow                start one poll immediately (safe: idle when no command is queued)
#   -Disabled              register in disabled state
# ASCII-ONLY source (PS 5.1 GBK trap). Paths self-derived from $PSScriptRoot (M0).
param(
  [string]$TaskSuffix = 'Longding',
  [string]$TaskPrefix = 'PublishCenter',
  [string]$BaseUrl    = 'http://203.0.113.10:8443',
  [int]$IntervalMin   = 1,
  # 1106: park the manifest GET this many seconds (0 = classic immediate poll). This is the
  # real latency knob -- wb_poll_inbox.ps1 self-spawns a loop, so pickup is bounded by the
  # park/sleep window and NOT by the (1-minute-floor) task repetition. The upper bound is the
  # shelf's own clamp in deploy_http_server.js; test-inbox-wait.js asserts the pair.
  [ValidateRange(0,30)] [int]$LongPollSec = 0,
  [int]$TimeLimitMin  = 120,
  [string]$WbopsDir   = $(if (Test-Path -LiteralPath 'D:\') { 'D:\wbops' } else { Join-Path $env:SystemDrive 'wbops' }),
  [string]$RunAs      = '',
  [switch]$TuneSystemLane,
  [switch]$Query,
  [switch]$Remove,
  [switch]$RunNow,
  [switch]$Disabled
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# 1103 namespace migration: new installs use PublishCenter-*; pass -TaskPrefix WorkBuddy
# only when maintaining a not-yet-migrated machine on purpose.
$Repetition = 'PT' + [int]$IntervalMin + 'M'
$RepetitionSpan = New-TimeSpan -Minutes $IntervalMin
$TaskName = "$TaskPrefix-InboxPollUser-$TaskSuffix"
$SysTaskName = "$TaskPrefix-InboxPoll-$TaskSuffix"
$poller  = Join-Path $PSScriptRoot 'wb_poll_inbox.ps1'
$vbs     = Join-Path $WbopsDir ("run_inbox_user_{0}.vbs" -f $TaskSuffix.ToLower())

# Guard: this is a customer-side script. On the company machine the queue infra does not
# exist and a stray user-lane poller would only create noise (same guard shape as
# sync_deploy_share.ps1 / pull_geo_hotfix.ps1).
if (Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' }) {
  Write-Host '[x] PublishCenter-DeployHttp (legacy WorkBuddy-DeployHttp) task found: this is the COMPANY machine. Aborting.'
  exit 3
}

function Show-Query {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host ("task       : {0}  NOT REGISTERED" -f $TaskName); return 1 }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Host ("task       : {0}  state={1}" -f $TaskName, $task.State)
  Write-Host ("principal  : {0}  logonType={1}  runLevel={2}" -f $task.Principal.UserId, $task.Principal.LogonType, $task.Principal.RunLevel)
  Write-Host ("action     : {0} {1}" -f $task.Actions[0].Execute, $task.Actions[0].Arguments)
  $trigText = ($task.Triggers | ForEach-Object { '{0} repeat={1}/{2}' -f $_.StartBoundary, $_.Repetition.Interval, $_.Repetition.Duration }) -join ' ; '
  Write-Host ("trigger    : {0}" -f $trigText)
  Write-Host ("lastRun    : {0}  result=0x{1:X}" -f $info.LastRunTime, $info.LastTaskResult)
  Write-Host ("nextRun    : {0}" -f $info.NextRunTime)
  if (-not (Test-Path $vbs)) { Write-Host ("WARNING    : vbs launcher missing: {0} -> re-register" -f $vbs); return 1 }
  $vbsText = Get-Content $vbs -Raw
  if ($vbsText -notmatch [regex]::Escape($PSScriptRoot)) {
    Write-Host 'WARNING    : vbs does not point at THIS workspace''s poller -- re-register'
    Write-Host ("             expected to contain: {0}" -f $PSScriptRoot)
    return 1
  }
  return 0
}

if ($Query)  { $q = Show-Query; exit $q }

if ($Remove) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false; Write-Host ("removed task {0}" -f $TaskName) }
  else { Write-Host ("task {0} is not registered - nothing to remove" -f $TaskName) }
  if (Test-Path $vbs) { Remove-Item $vbs -Force; Write-Host ("removed {0}" -f $vbs) }
  exit 0
}

# ---- optional: tune the SYSTEM-lane poll repetition (1013 upgrade 4-1) ------------------
if ($TuneSystemLane) {
  $t = Get-ScheduledTask -TaskName $SysTaskName -ErrorAction SilentlyContinue
  if (-not $t) { Write-Host ("[x] system-lane task not found: {0}" -f $SysTaskName); exit 1 }
  $iv = $Repetition
  foreach ($tr in $t.Triggers) {
    if ($null -eq $tr.Repetition) {
      # PS 5.1: Repetition starts null on a bare Once trigger -- build a valid CIM instance
      # via a throwaway trigger, then attach (setting sub-properties on null just throws).
      $tr.Repetition = (New-ScheduledTaskTrigger -Once -At (Get-Date) `
                          -RepetitionInterval $RepetitionSpan `
                          -RepetitionDuration (New-TimeSpan -Days 3650)).Repetition
    } else {
      $tr.Repetition.Interval = $iv
    }
  }
  # Strip any existing park flag, then append the requested one: re-running with a different
  # number must converge, not stack "-LongPollSec 25 -LongPollSec 5".
  $act = $t.Actions[0]
  $args0 = [string]$act.Arguments
  $argsNew = ($args0 -replace '\s*-LongPollSec\s+\d+', '')
  if ($LongPollSec -gt 0) { $argsNew = $argsNew + ' -LongPollSec ' + [int]$LongPollSec }
  if ($argsNew -ne $args0) {
    $newAction = if ([string]$act.WorkingDirectory) {
      New-ScheduledTaskAction -Execute $act.Execute -Argument $argsNew -WorkingDirectory ([string]$act.WorkingDirectory)
    } else {
      New-ScheduledTaskAction -Execute $act.Execute -Argument $argsNew
    }
    $t.Actions = @($newAction)
  }
  Set-ScheduledTask -InputObject $t | Out-Null
  $after = Get-ScheduledTask -TaskName $SysTaskName
  $readback = $after.Triggers[0].Repetition.Interval
  $argReadback = [string]$after.Actions[0].Arguments
  $argCount = [regex]::Matches($argReadback, '-LongPollSec').Count
  $argOk = if ($LongPollSec -gt 0) { ($argReadback -like ('*-LongPollSec ' + [int]$LongPollSec + '*')) -and $argCount -eq 1 } else { $argCount -eq 0 }
  Write-Host ("tuned {0}: repetition -> {1} (readback {2}) args -> {3}" -f $SysTaskName, $iv, $readback, $argReadback)
  if ($readback -ne $iv) { Write-Host '[x] TUNE FAILED: readback mismatch'; exit 1 }
  if (-not $argOk) { Write-Host '[x] TUNE FAILED: -LongPollSec readback mismatch'; exit 1 }
}

if ($RunNow) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host ("task {0} is not registered - nothing to run" -f $TaskName); exit 1 }
  Start-ScheduledTask -TaskName $TaskName
  Write-Host ("started {0} (idle poll unless a user-lane command is queued)" -f $TaskName)
  exit 0
}

# ---- register / update -------------------------------------------------------------------
if (-not (Test-Path $poller)) { Write-Host ("ERROR: poller not found next to this script: {0}" -f $poller); exit 1 }
if (-not (Test-Path (Split-Path $vbs))) { New-Item -ItemType Directory -Force (Split-Path $vbs) | Out-Null }

if (-not $RunAs) {
  try { $RunAs = (Get-CimInstance Win32_ComputerSystem).UserName } catch {}
}
if (-not $RunAs) {
  Write-Host 'ERROR: no interactive user detected (nobody signed in on the console?).'
  Write-Host '       Pass -RunAs explicitly, e.g. -RunAs WORKSTATION-A\Administrator'
  exit 2
}

# hidden launcher: window style 0 + wait, so the task engine sees the true runtime and
# IgnoreNew actually prevents overlapping polls (async Run would return immediately).
$vbsLines = @(
  "' run_inbox_user_$($TaskSuffix.ToLower()).vbs -- hidden launcher for the USER-lane inbox poller (1013)."
  "' Generated by install_inbox_user_task.ps1; re-register instead of hand-editing."
  'Set sh = CreateObject("WScript.Shell")'
  ('sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""{0}"" -Lane user -BaseUrl ""{1}""{2}", 0, True' -f $poller, $BaseUrl, $(if ($LongPollSec -gt 0) { ' -LongPollSec ' + [int]$LongPollSec } else { '' }))
)
Set-Content -Path $vbs -Value $vbsLines -Encoding ascii
Write-Host ("vbs launcher written: {0}" -f $vbs)

$action = New-ScheduledTaskAction -Execute 'wscript.exe' `
  -Argument ('//B //Nologo "{0}"' -f $vbs) -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval $RepetitionSpan `
  -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal -UserId $RunAs -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -Hidden `
  -ExecutionTimeLimit (New-TimeSpan -Minutes $TimeLimitMin) `
  -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings `
  -Description ("USER-lane inbox poller (every {0} as {1}, hidden vbs, park {2}s). Whitelist-gated browser work only; SYSTEM lane stays the audited default. Registrar: install_inbox_user_task.ps1" -f $Repetition, $RunAs, $LongPollSec) `
  -Force | Out-Null
if ($Disabled) { Disable-ScheduledTask -TaskName $TaskName | Out-Null }

Write-Host ("registered task {0}" -f $TaskName)
Write-Host ("  poller   : {0} -Lane user" -f $poller)
Write-Host ("  runs as  : {0} (Interactive -- fires ONLY while this user is signed in)" -f $RunAs)
Write-Host ("  interval : every {0}, time limit {1} min, park {2}s" -f $Repetition, $TimeLimitMin, $LongPollSec)
Write-Host ("  state    : {0}" -f (Get-ScheduledTask -TaskName $TaskName).State)
Write-Host 'verify with:'
Write-Host ("  powershell -NoProfile -ExecutionPolicy Bypass -File `"{0}`" -Query" -f (Join-Path $PSScriptRoot 'install_inbox_user_task.ps1'))
Write-Host 'company side: queue via  wb_cmd.ps1 -Action new -Lane user ...  ; heartbeat-user.json shows the lane is alive'
exit 0
