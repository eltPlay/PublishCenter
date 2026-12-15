# rename_channel_tasks_cutover.ps1 -- COMPANY-side orchestrator for the 1103 task rename.
#
# WHAT
#   Stages the customer-side scripts on the 8443 share, queues one SYSTEM-lane command per
#   selected external machine, waits for the command receipt, then waits for both heartbeats
#   to prove the renamed pollers are alive. On failure it queues a rollback command.
#
# RUN WINDOW
#   Intended for the ExampleA quiet window after the 20:30 MeshCentral fallback push and before
#   00:05: 21:00-22:30. It does not touch company-machine service tasks.
param(
  [string[]]$Machines = @('longding', 'yunyi'),
  [int]$ReceiptTimeoutSec = 420,
  [int]$HeartbeatTimeoutSec = 240,
  [string]$LogPath = 'D:/path/to/ops-share\ops\task_rename_cutover_20261103.log'
)
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

function Log([string]$m) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $m
  Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
  Write-Host $line
}
function Get-NewestCommandId([string]$inbox, [string[]]$before, [string]$tag) {
  $hit = @(Get-ChildItem -LiteralPath $inbox -Filter ("cmd-*-" + $tag + ".json") -ErrorAction SilentlyContinue |
           Where-Object { $before -notcontains $_.Name } |
           Sort-Object LastWriteTime -Descending)
  if ($hit.Count) { return $hit[0].BaseName }
  return $null
}
function Wait-Receipt([string]$machine, [string]$id, [int]$timeoutSec) {
  $f = Join-Path "D:/path/to/ops-share\wbops\return\$machine\inbox-out" ($id + '.json')
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    if (Test-Path -LiteralPath $f) {
      try { return (Get-Content -LiteralPath $f -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { Start-Sleep -Seconds 5; continue }
    }
    Start-Sleep -Seconds 5
  }
  return $null
}
function Wait-Heartbeat([string]$machine, [int]$timeoutSec) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  $files = @('heartbeat.json', 'heartbeat-user.json') | ForEach-Object { Join-Path "D:/path/to/ops-share\wbops\return\$machine" $_ }
  while ((Get-Date) -lt $deadline) {
    $ok = $true
    foreach ($f in $files) {
      if (-not (Test-Path -LiteralPath $f)) { $ok = $false; break }
      $age = ((Get-Date) - (Get-Item -LiteralPath $f).LastWriteTime).TotalMinutes
      if ($age -gt 3) { $ok = $false; break }
    }
    if ($ok) { return $true }
    Start-Sleep -Seconds 5
  }
  return $false
}

New-Item -ItemType Directory -Force -Path (Split-Path $LogPath) | Out-Null
$staging = 'D:/path/to/ops-share\deploy\hotfix-1103-task-rename'
New-Item -ItemType Directory -Force -Path $staging | Out-Null
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Copy-Item -LiteralPath (Join-Path $repo 'publish-pipeline\scripts\rename_channel_tasks.ps1') -Destination $staging -Force
Copy-Item -LiteralPath (Join-Path $repo 'publish-pipeline\scripts\pull_rules.ps1') -Destination $staging -Force
Copy-Item -LiteralPath (Join-Path $repo 'publish-pipeline\scripts\install_inbox_user_task.ps1') -Destination $staging -Force
Copy-Item -LiteralPath (Join-Path $repo 'publish-pipeline\scripts\install_rules_pull_task.ps1') -Destination $staging -Force
Log ('STAGED ' + $staging)

$wsRoot = @{ longding = 'D:/path/to/workspace'; yunyi = 'D:/path/to/workspace' }
$suffix = @{ longding = 'Longding'; yunyi = 'yunyi' }
$wbCmd = Join-Path $repo 'publish-pipeline\scripts\wb_cmd.ps1'
$fail = 0

foreach ($m in $Machines) {
  $root = $wsRoot[$m]
  if (-not $root) { Log ("FAIL unknown machine mapping: " + $m); $fail++; continue }
  $inbox = Join-Path 'D:/path/to/ops-share\deploy\inbox' $m
  New-Item -ItemType Directory -Force -Path $inbox | Out-Null
  $before = @(Get-ChildItem -LiteralPath $inbox -Filter 'cmd-*.json' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
  $cmd = '$T=(Get-Content D:\wbops\machine-token.txt -Raw).Trim(); $b="http://203.0.113.10:8443/dl/hotfix-1103-task-rename"; function D([string]$u,[string]$o){ curl.exe -f -s -H "x-wb-token: $T" -o $o $u; if ($LASTEXITCODE -ne 0) { throw "download failed: $u" } }; D "$b/rename_channel_tasks.ps1" D:\wbops\rename_channel_tasks.ps1; D "$b/pull_rules.ps1" ' + $root + '\publish-pipeline\scripts\pull_rules.ps1; D "$b/install_inbox_user_task.ps1" ' + $root + '\publish-pipeline\scripts\install_inbox_user_task.ps1; D "$b/install_rules_pull_task.ps1" ' + $root + '\publish-pipeline\scripts\install_rules_pull_task.ps1; powershell -NoProfile -ExecutionPolicy Bypass -File D:\wbops\rename_channel_tasks.ps1 -TaskSuffix ' + $suffix[$m] + ' -IncludeUserLane -IncludeShareSync -IncludeRulesPull; echo TASK-RENAME-DONE-' + $m
  $cmdFile = Join-Path $env:TEMP ('wbcmd-cutover-' + $m + '.txt')
  Set-Content -LiteralPath $cmdFile -Value $cmd -Encoding ascii
  Log ('QUEUE-CUTOVER ' + $m)
  # 1103: pass the payload via -CmdFile, not -Cmd; a PS 5.1 parent mangles embedded quotes
  # in native args (proven 1103: cutover queueing died with a bogus -Lane validation error).
  $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $wbCmd -Action new -Machine $m -Tag taskrename -TimeoutSec 600 -CmdFile $cmdFile 2>&1
  $rc = $LASTEXITCODE
  Remove-Item -LiteralPath $cmdFile -Force -ErrorAction SilentlyContinue
  Log ('QUEUE-RESULT ' + $m + ' exit=' + $rc + ' :: ' + (($out | Out-String) -replace '\s+', ' ').Trim())
  $id = Get-NewestCommandId $inbox $before 'taskrename'
  if (-not $id) { Log ('FAIL no queued command id for ' + $m); $fail++; continue }
  $receipt = Wait-Receipt $m $id $ReceiptTimeoutSec
  if (-not $receipt) {
    Log ('FAIL receipt timeout ' + $m + ' ' + $id)
    $fail++
    continue
  }
  if ($receipt.exit -ne 0) {
    Log ('FAIL receipt nonzero ' + $m + ' exit=' + $receipt.exit + ' stdout=' + ([string]$receipt.stdout).Trim() + ' stderr=' + ([string]$receipt.stderr).Trim())
    $fail++
    continue
  }
  Log ('CUTOVER-RECEIPT-OK ' + $m + ' ' + $id)
  if (-not (Wait-Heartbeat $m $HeartbeatTimeoutSec)) {
    Log ('HEARTBEAT-NOT-ONLINE after cutover; queueing rollback for ' + $m)
    $before = @(Get-ChildItem -LiteralPath $inbox -Filter 'cmd-*.json' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
    $rb = 'powershell -NoProfile -ExecutionPolicy Bypass -File D:\wbops\rename_channel_tasks.ps1 -TaskSuffix ' + $suffix[$m] + ' -IncludeUserLane -IncludeShareSync -IncludeRulesPull -Rollback'
    $rbFile = Join-Path $env:TEMP ('wbcmd-cutover-rb-' + $m + '.txt')
    Set-Content -LiteralPath $rbFile -Value $rb -Encoding ascii
    $rbOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $wbCmd -Action new -Machine $m -Tag taskrename-rb -TimeoutSec 300 -CmdFile $rbFile 2>&1
    $rbRc = $LASTEXITCODE
    Remove-Item -LiteralPath $rbFile -Force -ErrorAction SilentlyContinue
    Log ('QUEUE-RESULT ' + $m + ' rollback exit=' + $rbRc + ' :: ' + (($rbOut | Out-String) -replace '\s+', ' ').Trim())
    $rid = Get-NewestCommandId $inbox $before 'taskrename-rb'
    if ($rid) { $null = Wait-Receipt $m $rid $ReceiptTimeoutSec }
    $fail++
    continue
  }
  Log ('HEARTBEAT-ONLINE ' + $m)
}

if ($fail) { Log ('SUMMARY FAIL count=' + $fail); exit 1 }
Log 'SUMMARY OK'
exit 0
