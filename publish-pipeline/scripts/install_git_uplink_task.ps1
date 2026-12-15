# install_git_uplink_task.ps1 -- customer side: register a DAILY git-bundle uplink (wb_up.ps1).
#
# WHY this exists (1106): on example_d the uplink is step 9 of the daily publish taskbook (commit,
#   then wb_up). ExampleA commits nothing of its own, so its code state had no daily copy on company
#   media at all -- /bundle/example_a/head answered `none` and its bare repo was still empty while the
#   machine ran a full workspace. The operator asked for "one copy a day on company media".
# WHAT IT DOES NOT DO: no `git add`, no `git commit`, ever. the packaging-and-migration rule book (CJK filename; see README.md channel row) is explicit that a
#   customer working tree also holds update-package apply residue (1013 measured 106 dirty entries,
#   only 45 of which belonged to that day's batch), so an automatic `git add -A` would bake other
#   people's package contents into history. This task uploads COMMITTED state only; wb_up.ps1 skips
#   the transport entirely when the shelf already holds the same commit.
# PRINCIPAL: the interactive desktop user, NOT SYSTEM. SYSTEM git inside a user-owned repo fails
#   with "detected dubious ownership" and nobody reads the exit code -- that exact combination made
#   ops_status_board report green while the mirror sat a month behind (1023 fix).
#
# USAGE (customer machine)
#   .\install_git_uplink_task.ps1 -TaskSuffix example_a            # register, daily 03:20
#   .\install_git_uplink_task.ps1 -TaskSuffix example_a -RunNow    # register and fire once
#   .\install_git_uplink_task.ps1 -TaskSuffix example_a -Query     # read-only
#   .\install_git_uplink_task.ps1 -TaskSuffix example_a -Remove
# Exit: 0 ok / 1 dependency missing / 2 identity unresolvable / 3 ran on the company machine.
# ASCII-ONLY source (PS 5.1 reads a BOM-less .ps1 as ANSI on zh-CN boxes).
param(
  [string]$TaskSuffix = 'yunyi',
  [string]$TaskPrefix = 'PublishCenter',
  [string]$Machine    = '',
  [ValidateRange(0,23)]  [int]$AtHour   = 3,
  [ValidateRange(0,59)]  [int]$AtMinute = 20,
  [string]$RunAs = '',
  [switch]$Query,
  [switch]$Remove,
  [switch]$RunNow
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

$TaskName = "$TaskPrefix-GitUplink-$TaskSuffix"
$up       = Join-Path $PSScriptRoot 'wb_up.ps1'

function Resolve-MachineId {
  if ($Machine) { return $Machine }
  $mf = 'D:\wbops\machine.txt'
  if (Test-Path -LiteralPath $mf) { return ((Get-Content -LiteralPath $mf -Raw) -replace '\s', '') }
  return ''
}

if ($Query) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $t) { Write-Host ("task       : {0}  NOT REGISTERED" -f $TaskName) }
  else {
    $i = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Host ("task       : {0}  state={1}" -f $TaskName, $t.State)
    Write-Host ("principal  : {0}  logonType={1}  runLevel={2}" -f $t.Principal.UserId, $t.Principal.LogonType, $t.Principal.RunLevel)
    Write-Host ("action     : {0} {1}" -f $t.Actions[0].Execute, $t.Actions[0].Arguments)
    Write-Host ("trigger    : {0}  next={1}" -f (($t.Triggers | ForEach-Object { $_.StartBoundary }) -join ' ; '), $i.NextRunTime)
    Write-Host ("lastRun    : {0}  result=0x{1:X}" -f $i.LastRunTime, $i.LastTaskResult)
  }
  Write-Host ("machine    : {0}" -f $(Resolve-MachineId))
  Write-Host ("uplink     : {0}  present={1}" -f $up, (Test-Path -LiteralPath $up))
  exit 0
}

if ($Remove) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host ("removed task {0}" -f $TaskName)
  } else { Write-Host ("task {0} is not registered - nothing to remove" -f $TaskName) }
  exit 0
}

# Same guard shape as install_inbox_user_task.ps1 / sync_deploy_share.ps1, but it guards the
# REGISTER path only: the company machine hosts the shelf, so a stray uplink task there would
# bundle the authoritative repo into a customer-shaped bare repo. -Query and -Remove stay usable
# here (they only read, or remove a task that should not exist). The 1106 fixture caught the first
# version refusing -Query with exit 3 -- that would have made the read-only view unreachable on
# exactly the machine used to inspect it.
if (Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' }) {
  Write-Host '[x] DeployHttp task found: this is the COMPANY machine. Aborting.'
  exit 3
}
if (-not (Test-Path -LiteralPath $up)) { Write-Host ("[x] wb_up.ps1 not found next to this script: {0}" -f $up); exit 1 }
$machineId = Resolve-MachineId
if ($machineId -cnotmatch '^[a-z0-9][a-z0-9_-]{0,63}$') {
  Write-Host '[x] cannot resolve the machine id (pass -Machine, or check D:\wbops\machine.txt)'
  exit 2
}
if (-not $RunAs) { try { $RunAs = (Get-CimInstance Win32_ComputerSystem).UserName } catch {} }
if (-not $RunAs) {
  Write-Host 'ERROR: no interactive user detected (nobody signed in on the console?).'
  Write-Host '       Pass -RunAs explicitly, e.g. -RunAs WORKSTATION-A\Administrator'
  exit 2
}

$at = (Get-Date).Date.AddHours($AtHour).AddMinutes($AtMinute)
$trigger = New-ScheduledTaskTrigger -Daily -At $at
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Machine {1}' -f $up, $machineId) `
  -WorkingDirectory (Split-Path -Parent $up)
$principal = New-ScheduledTaskPrincipal -UserId $RunAs -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -Hidden `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 60) `
  -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force | Out-Null
Write-Host ("registered {0}: daily {1:D2}:{2:D2} as {3} -> wb_up.ps1 -Machine {4}" -f $TaskName, $AtHour, $AtMinute, $RunAs, $machineId)
$t = Get-ScheduledTask -TaskName $TaskName
$i = Get-ScheduledTaskInfo -TaskName $TaskName
Write-Host ("readback   : state={0} next={1}" -f $t.State, $i.NextRunTime)
Write-Host ("readback   : principal={0}/{1} action={2}" -f $t.Principal.UserId, $t.Principal.LogonType, $t.Actions[0].Arguments)
if ($t.Principal.LogonType -ne 'Interactive' -or $t.Principal.UserId -eq 'SYSTEM') {
  Write-Host '[x] REGISTERED WITH THE WRONG PRINCIPAL - git will hit dubious-ownership under SYSTEM'
  exit 1
}
# Proof is server-side, not in a local log: the rule book says the uplink's terminal state is the bare repo
# HEAD. After a run, GET /bundle/<machine>/head must answer a 40-hex sha instead of `none`.
Write-Host ("proof      : GET /bundle/{0}/head must turn into a sha (see the packaging-and-migration rule book (CJK filename; see README.md channel row))" -f $machineId)
if ($RunNow) { Start-ScheduledTask -TaskName $TaskName; Write-Host ("started {0} once" -f $TaskName) }
exit 0
