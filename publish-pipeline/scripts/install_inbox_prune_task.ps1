# install_inbox_prune_task.ps1 -- COMPANY side: register the daily queue-ledger prune task.
#
# WHY an installer instead of a one-off Register-ScheduledTask: the task shape (principal, cadence,
# time limit, the exact --apply argument) is a fact other machines and future sessions need, and a
# command that only ever lived in one transcript is how "how was this registered?" becomes
# unanswerable. Same shape as install_inbox_user_task.ps1 / install_git_uplink_task.ps1.
#
# WHAT IT REGISTERS: runtime\node\node.exe prune_inbox_ledger.js --apply, daily, as SYSTEM.
#   SYSTEM is right here (unlike the git uplink task): the pruner only moves files under
#   D:/path/to/ops-share and rewrites manifest.txt -- no git, no DPAPI, no browser, and it must still run
#   when nobody is signed in.
#   Cadence 04:05 sits after the 03:20 customer uplink and before the 04:30/06:00 batches; the
#   pruner never touches a command without a receipt, so racing a batch is safe by design.
#
# USAGE (company machine)
#   .\install_inbox_prune_task.ps1 -Install            # register / re-register (idempotent)
#   .\install_inbox_prune_task.ps1 -Query              # read-only
#   .\install_inbox_prune_task.ps1 -Remove
#   .\install_inbox_prune_task.ps1 -Install -AtHour 4 -AtMinute 5 -FreshHours 48
# Exit: 0 ok / 1 dependency missing / 2 not the company machine.
# ASCII-ONLY source (PS 5.1 reads a BOM-less .ps1 as ANSI on zh-CN boxes).
param(
  [string]$TaskName   = 'PublishCenter-InboxPrune',
  [ValidateRange(0,23)] [int]$AtHour   = 4,
  [ValidateRange(0,59)] [int]$AtMinute = 5,
  [ValidateRange(0,720)] [int]$FreshHours = 24,
  [switch]$Install,
  [switch]$Query,
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# M0: derive the workspace root from this script's own location (two levels up from scripts\),
# never from a literal -- same idiom as wb_up.ps1. The first version used ONE level up and the
# dependency guard below caught it (exit 1, "node not found"), which is exactly why the guard exists.
$root   = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node   = Join-Path $root 'runtime\node\node.exe'
$pruner = Join-Path $PSScriptRoot 'prune_inbox_ledger.js'

# Inverse of the customer-side installers: this one belongs on the machine that HOSTS the shelf.
$isCompany = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' }).Count -ge 1

if ($Query) {
  $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $t) { Write-Host ("task       : {0}  NOT REGISTERED" -f $TaskName) }
  else {
    $i = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Host ("task       : {0}  state={1}" -f $TaskName, $t.State)
    Write-Host ("principal  : {0}  logonType={1}  runLevel={2}" -f $t.Principal.UserId, $t.Principal.LogonType, $t.Principal.RunLevel)
    Write-Host ("action     : {0} {1}" -f $t.Actions[0].Execute, $t.Actions[0].Arguments)
    Write-Host ("trigger    : {0}" -f (($t.Triggers | ForEach-Object { $_.StartBoundary }) -join ' ; '))
    Write-Host ("lastRun    : {0}  result=0x{1:X}  next={2}" -f $i.LastRunTime, $i.LastTaskResult, $i.NextRunTime)
  }
  Write-Host ("company    : {0}" -f $isCompany)
  exit 0
}

if ($Remove) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host ("removed task {0}" -f $TaskName)
  } else { Write-Host ("task {0} is not registered - nothing to remove" -f $TaskName) }
  exit 0
}

if (-not $Install) { Write-Host 'nothing to do: pass -Install, -Query or -Remove'; exit 0 }
if (-not $isCompany) {
  Write-Host '[x] no DeployHttp task here: this is NOT the company machine (the queue ledger lives where the shelf lives). Aborting.'
  exit 2
}
if (-not (Test-Path -LiteralPath $node)) { Write-Host ("[x] node not found: {0}" -f $node); exit 1 }
if (-not (Test-Path -LiteralPath $pruner)) { Write-Host ("[x] pruner not found next to this script: {0}" -f $pruner); exit 1 }

$at = (Get-Date).Date.AddHours($AtHour).AddMinutes($AtMinute)
$arguments = ('"{0}" --apply --fresh-hours {1}' -f $pruner, [int]$FreshHours)
$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Daily -At $at
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -Hidden `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 20) `
  -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force | Out-Null

$t = Get-ScheduledTask -TaskName $TaskName
$i = Get-ScheduledTaskInfo -TaskName $TaskName
Write-Host ("registered {0}: daily {1:D2}:{2:D2} as {3} -> {4}" -f $TaskName, $AtHour, $AtMinute, $t.Principal.UserId, $t.Actions[0].Arguments)
Write-Host ("readback   : state={0} next={1}" -f $t.State, $i.NextRunTime)
# Task Scheduler normalizes -UserId 'SYSTEM' to 'NT AUTHORITY\SYSTEM' on readback, so compare the
# suffix -- the first version demanded the literal 'SYSTEM' and cried mismatch on a correct install.
if ($t.Principal.UserId -notmatch 'SYSTEM$' -or $t.Actions[0].Arguments -notmatch '--apply') {
  Write-Host '[x] READBACK MISMATCH: principal or --apply argument is not what we registered'
  exit 1
}
exit 0
