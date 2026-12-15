# install_mcode_daily_task.ps1 -- CUSTOMER-side registrar/cleanup tool for the two
# mcode-executor daily tasks.
#
# 1112 RETIRED (Register only): the 1013 OpenCode->mcode cutover is over and the live shape
# has moved on. On the example_d machine (1112 measured) the live task is
# PublishCenter-DailyPublish-ExampleD and its Arguments already point at
# publish-pipeline\scripts\daily_publish.ps1 (1112 rename); the 04:30 create shift became an
# OpenChamber single shot at 00:30 (1111). Registering the old WorkBuddy-*-MCode pair today
# would put a SECOND trigger on the same shift. So -Action Register now only inspects:
#   already migrated (Arguments -> daily_publish.ps1)  -> ALREADY-MIGRATED, exit 0
#   live task exists but still runs the old wrapper    -> exit 2, migrate it first
#   no live task at all                               -> exit 2, follow the taskbook recipe
#
# WHY THE OLD RECIPE CLONED XML (kept here for a fresh-machine rebuild, do not re-invent):
# Register-ScheduledTask without -User registers under the CALLING account; from the SYSTEM
# queue that produced the 1012b incident (opencode config landed in systemprofile while the
# desktop user's copy stayed untouched). The safe recipe exports the live publish task XML,
# patches four spots (trigger boundary, repetition, execution limit, action arguments) and
# registers with the principal preserved (Administrator + InteractiveToken -- no -User, no
# password, no desktop login). New tasks register DISABLED.
#
# USAGE (customer machine):
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_mcode_daily_task.ps1
#   ... -Query                       # state of every known name of the two daily tasks
#   ... -Enable  Publish|Create|Both # flip on the LIVE task(s) (name resolved at run time)
#   ... -Disable Publish|Create|Both
#   ... -Remove  Publish|Create|Both
#   ... -RunNow  Publish|Create      # Start-ScheduledTask (manual trigger)
#   ... -Suffix ExampleD             # default; the two task families are built from it
#
# ASCII-only source (PS 5.1 GBK trap).
param(
  [ValidateSet('Register','Query','Enable','Disable','Remove','RunNow')] [string]$Action = 'Register',
  [ValidateSet('Publish','Create','Both')] [string]$Which = 'Both',
  [string]$Suffix = 'Longding'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# Name families, newest first. PublishCenter-* is the current shape (1103 rename wave, then
# the 1112 daily-task rename); WorkBuddy-*-MCode is the 1013/1026 legacy pair, kept so Query
# and Remove can still clean an old machine.
$pubCandidates = @(
  ('PublishCenter-DailyPublish-' + $Suffix),
  ('WorkBuddy-DailyPublish-' + $Suffix + '-MCode'),
  ('WorkBuddy-DailyPublish-' + $Suffix)
)
$creCandidates = @(
  ('PublishCenter-DailyCreate-' + $Suffix),
  ('WorkBuddy-DailyCreate-' + $Suffix + '-MCode'),
  ('WorkBuddy-DailyCreate-' + $Suffix)
)

function Find-Live([string[]]$names) {
  foreach ($n in $names) {
    $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
    if ($t) { return $t }
  }
  return $null
}
function Get-TaskLine([string]$name) {
  $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if (-not $t) { return ('{0,-42} ABSENT' -f $name) }
  $i = $t | Get-ScheduledTaskInfo
  $a = (($t.Actions | ForEach-Object { $_.Arguments }) -join ' ')
  $ptr = if ($a -match 'ld-shunqi-(create|daily)\.prompt\.txt') { $Matches[1] } else { '?' }
  $w   = if ($a -match '([\w.-]+\.ps1)') { $Matches[1] } else { '?' }
  return ('{0,-42} {1,-8} last={2} next={3} wrapper={4} ptr={5}' -f `
    $name, $t.State, $i.LastTaskResult, $i.NextRunTime, $w, $ptr)
}

if ($Action -eq 'Query') {
  foreach ($n in ($pubCandidates + $creCandidates)) { Write-Host (Get-TaskLine $n) }
  exit 0
}

function Resolve-Live([string]$w) {
  $out = @()
  if (($w -eq 'Publish') -or ($w -eq 'Both')) { $t = Find-Live $pubCandidates; if ($t) { $out += $t.TaskName } }
  if (($w -eq 'Create')  -or ($w -eq 'Both')) { $t = Find-Live $creCandidates; if ($t) { $out += $t.TaskName } }
  if (-not $out.Count) {
    Write-Host ('[x] no live task for ' + $w + ' (looked for: ' + (($pubCandidates + $creCandidates) -join ', ') + ')')
    exit 2
  }
  return $out
}

if ($Action -eq 'Enable')  { Resolve-Live $Which | ForEach-Object { Enable-ScheduledTask  -TaskName $_ | Out-Null; Write-Host ('enabled  ' + $_) }; exit 0 }
if ($Action -eq 'Disable') { Resolve-Live $Which | ForEach-Object { Disable-ScheduledTask -TaskName $_ | Out-Null; Write-Host ('disabled ' + $_) }; exit 0 }
if ($Action -eq 'Remove')  { Resolve-Live $Which | ForEach-Object { Unregister-ScheduledTask -TaskName $_ -Confirm:$false; Write-Host ('removed  ' + $_) }; exit 0 }
if ($Action -eq 'RunNow')  { Resolve-Live $Which | ForEach-Object { Start-ScheduledTask -TaskName $_; Write-Host ('started  ' + $_) }; exit 0 }

# ---- Register (1112: inspect and refuse -- never clone the legacy pair) ----
$live = Find-Live $pubCandidates
if ($live) {
  $a = (($live.Actions | ForEach-Object { $_.Arguments }) -join ' ')
  # Path segment only: 'mcode_daily_publish.ps1' contains 'daily_publish.ps1' as a substring
  # and must NOT count as migrated (fixture 1112 caught exactly that).
  if ($a -match '(^|[\\/])daily_publish\.ps1') {
    Write-Host ('ALREADY-MIGRATED ' + $live.TaskName + ' -> daily_publish.ps1')
    Write-Host '  nothing to register; refusing to add the legacy WorkBuddy-*-MCode pair (double trigger).'
    Write-Host ('  state: ' + (Get-TaskLine $live.TaskName))
    exit 0
  }
  Write-Host ('[!] live publish task ' + $live.TaskName + ' does not point at daily_publish.ps1 yet:')
  Write-Host ('    ' + $a)
  Write-Host '    migrate THAT task first (do not register a second one); this tool will not clone it.'
  exit 2
}
Write-Host ('[x] no live publish task found (looked for: ' + ($pubCandidates -join ', ') + ')')
Write-Host '    This registrar is RETIRED: 1013 cutover is over, 1111 create shift = OpenChamber 00:30 single shot.'
Write-Host '    Fresh machine: follow publish-pipeline\cron\ld-shunqi-daily.taskbook.md, "two-shift split" section.'
exit 2
