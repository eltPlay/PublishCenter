# install_wrapup_task.ps1 - register PublishCenter-Wrapup-ExampleD (1113, ExampleD box only).
# ASCII only per workspace rule.
# Method follows the recipe in cron/ld-shunqi-daily.taskbook.md: clone the proven
# DailyPublish task XML so the principal stays Administrator+InteractiveToken
# (registering from a SYSTEM queue would hang the task under SYSTEM - 1012b lesson).
# Idempotent: re-registers only with -Force.
param([switch]$Force)
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$taskName = 'PublishCenter-Wrapup-ExampleD'
$source   = 'PublishCenter-DailyPublish-ExampleD'
$root     = (Get-Item (Split-Path $PSScriptRoot -Parent)).Parent.FullName

$existing = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($existing -and -not $Force) { Write-Output "SKIP: task $taskName already registered (use -Force to re-register)"; exit 0 }

# 1) clone source XML
$src = Get-ScheduledTask -TaskName $source -TaskPath '\'
if (-not $src) { Write-Output "FAIL: source task $source not found - do not guess a principal, abort"; exit 1 }
$xml = [xml]($src | Export-ScheduledTask)
$ns = $xml.Task.DocumentElement.NamespaceURI

# 2) rewrite trigger: daily 23:30, drop any repetition from the cloned publish task
$trig = $xml.Task.Triggers.CalendarTrigger
$trig.StartBoundary = (Get-Date).Date.AddHours(23.5).ToString('yyyy-MM-ddTHH:mm:ss')
$rep = $trig.SelectSingleNode('*[local-name()="Repetition"]')
if ($rep) { [void]$trig.RemoveChild($rep) }
# 3) settings: short limit, never queue twice
$xml.Task.Settings.ExecutionTimeLimit = 'PT30M'
if ($xml.Task.Settings.MultipleInstancesPolicy) { $xml.Task.Settings.MultipleInstancesPolicy = 'IgnoreNew' }
else { $mi = $xml.CreateElement('MultipleInstancesPolicy', $ns); $mi.InnerText = 'IgnoreNew'; $xml.Task.Settings.AppendChild($mi) | Out-Null }
# 4) action: run the sentinel wrapper
$exec = $xml.Task.Actions.Exec
$exec.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $root 'publish-pipeline\scripts\wrapup_sentinel.ps1') + '"'
$exec.WorkingDirectory = $root
# assertions before registering
if ($exec.Arguments -notmatch 'wrapup_sentinel\.ps1') { Write-Output 'FAIL: arguments not retargeted'; exit 3 }
$principal = $xml.Task.Principals.Principal
if ($principal.UserId -notmatch 'Administrator') { Write-Output ("FAIL: unexpected principal '" + $principal.UserId + "'"); exit 3 }
$xml.Task.RegistrationInfo.Description = 'Daily machine-level wrapup sentinel: commit stale leftovers, guard AGENTS local section (auto_wrapup.js)'

# 5) register (remove old first when -Force)
if ($existing) { Unregister-ScheduledTask -TaskName $taskName -TaskPath '\' -Confirm:$false }
Register-ScheduledTask -TaskName $taskName -Xml $xml.OuterXml -TaskPath '\' | Out-Null

# 6) verify
$t = Get-ScheduledTask -TaskName $taskName -TaskPath '\'
$i = $t | Get-ScheduledTaskInfo
Write-Output ("OK: task=$($t.TaskName) state=$($t.State) next=$($i.NextRunTime) limit=$($t.Settings.ExecutionTimeLimit) user=$($t.Principal.UserID)")
Write-Output ("ARGS: " + $t.Actions[0].Arguments)
