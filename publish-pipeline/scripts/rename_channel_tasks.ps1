# rename_channel_tasks.ps1 -- 1103 cutover for 8443 loop task names.
#
# WHAT
#   Registers the PublishCenter-* replacement for each selected legacy WorkBuddy-* task,
#   disables the old task, then enables the new one. The old task is KEPT (disabled) for
#   rollback until the next cleanup pass.
#
# SAFETY
#   - New task is cloned from the old task XML, with <Enabled> forced false first.
#   - Old task is disabled only after the new task exists.
#   - Any failure between disable-old and enable-new re-enables the old task and disables
#     the new task before the error is thrown.
#   - -Rollback reverses the cutover (disable new / enable old).
#
# USAGE (customer machine, elevated)
#   powershell -NoProfile -ExecutionPolicy Bypass -File rename_channel_tasks.ps1 `
#     -TaskSuffix ExampleD -IncludeUserLane -IncludeShareSync -IncludeRulesPull
#   Password-logon tasks (e.g. ShareSync running as <machine>\Administrator): add
#     -User "WORKSTATION-A\Administrator" -Password "***" -- the password is stripped
#     when the task XML is exported, so re-registering them needs it back (1103).
#   powershell -NoProfile -ExecutionPolicy Bypass -File rename_channel_tasks.ps1 `
#     -TaskSuffix ExampleD -IncludeUserLane -IncludeShareSync -IncludeRulesPull -Rollback
param(
  [string]$TaskSuffix = '',
  [switch]$IncludeUserLane,
  [switch]$IncludeShareSync,
  [switch]$IncludeRulesPull,
  [switch]$Rollback,
  [switch]$WhatIf,
  # 1103: tasks running as a password-logon user fail to re-register from exported XML
  # (the password is stripped at export); supply the principal explicitly for those.
  [string]$User = '',
  [string]$Password = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Get-Task([string]$name) {
  return Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
}
function Say([string]$m) { Write-Output $m }

$maps = @()
if ($TaskSuffix) {
  $maps += @{ old = "WorkBuddy-InboxPoll-$TaskSuffix"; new = "PublishCenter-InboxPoll-$TaskSuffix" }
  if ($IncludeUserLane) {
    $maps += @{ old = "WorkBuddy-InboxPollUser-$TaskSuffix"; new = "PublishCenter-InboxPollUser-$TaskSuffix" }
  }
}
if ($IncludeShareSync) {
  $maps += @{ old = 'WorkBuddy-ShareSync-Daily'; new = 'PublishCenter-ShareSync-Daily' }
  $maps += @{ old = 'WorkBuddy-ShareSync-ApplyDaily'; new = 'PublishCenter-ShareSync-ApplyDaily' }
}
if ($IncludeRulesPull) {
  $maps += @{ old = 'WorkBuddy-RulesPull-Daily'; new = 'PublishCenter-RulesPull-Daily' }
}
if (-not $maps.Count) { throw 'No task mapping selected. Pass -TaskSuffix and/or -IncludeShareSync/-IncludeRulesPull.' }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $env:TEMP ("task-rename-$stamp")
if (-not $WhatIf) { New-Item -ItemType Directory -Force -Path $backupDir | Out-Null }

foreach ($map in $maps) {
  $oldTask = Get-Task $map.old
  $newTask = Get-Task $map.new

  if ($Rollback) {
    if ($newTask -and $oldTask) { Disable-ScheduledTask -TaskName $map.new -ErrorAction SilentlyContinue | Out-Null; Say ("ROLLBACK-DISABLED " + $map.new) }
    if ($oldTask) { Enable-ScheduledTask -TaskName $map.old -ErrorAction SilentlyContinue | Out-Null; Say ("ROLLBACK-ENABLED  " + $map.old) }
    elseif ($newTask) { Enable-ScheduledTask -TaskName $map.new -ErrorAction SilentlyContinue | Out-Null; Say ("ROLLBACK-KEPT-NEW " + $map.new) }
    continue
  }

  if (-not $oldTask -and -not $newTask) {
    Say ("SKIP-NOT-FOUND " + $map.old)
    continue
  }
  if (-not $newTask -and $oldTask) {
    $backup = Join-Path $backupDir ($map.old + '.xml')
    $xml = Export-ScheduledTask -TaskName $map.old
    $xml | Set-Content -Path $backup -Encoding UTF8
    $xml = $xml.Replace($map.old, $map.new)
    if ($xml -match '<Enabled>true</Enabled>') { $xml = $xml.Replace('<Enabled>true</Enabled>', '<Enabled>false</Enabled>') }
    if ($WhatIf) { Say ("WOULD-REGISTER " + $map.new + " FROM " + $map.old); continue }
    if ($User) {
      Register-ScheduledTask -TaskName $map.new -Xml $xml -Force -User $User -Password $Password | Out-Null
    } else {
      Register-ScheduledTask -TaskName $map.new -Xml $xml -Force | Out-Null
    }
    # The XML was pre-disabled; keep this as a second, immediate guard for pollers whose
    # repetition trigger can otherwise fire in the same minute while the old task is live.
    Disable-ScheduledTask -TaskName $map.new -ErrorAction SilentlyContinue | Out-Null
    Say ("REGISTERED " + $map.new)
  } elseif ($WhatIf) {
    Say ("WOULD-USE-EXISTING " + $map.new)
  }

  $newTask = Get-Task $map.new
  if (-not $newTask) { throw ("New task missing after register: " + $map.new) }
  if ($WhatIf) { continue }
  if (-not $oldTask) { Enable-ScheduledTask -TaskName $map.new -ErrorAction Stop | Out-Null; Say ("ENABLED-ONLY-NEW " + $map.new); continue }

  try {
    Disable-ScheduledTask -TaskName $map.old -ErrorAction Stop | Out-Null
    Enable-ScheduledTask -TaskName $map.new -ErrorAction Stop | Out-Null
    Say ("OK " + $map.old + " -> " + $map.new)
  } catch {
    try { Enable-ScheduledTask -TaskName $map.old -ErrorAction Stop | Out-Null } catch {}
    try { Disable-ScheduledTask -TaskName $map.new -ErrorAction Stop | Out-Null } catch {}
    throw
  }
}

Say 'RENAME-CHANNEL-TASKS-DONE'
