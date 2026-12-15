#!/usr/bin/env pwsh
# wb_publish_adaptive.ps1 -- company-side adaptive publish window for a customer batch.
#
# Why: a manual补发 used a fixed -TimeoutSec 3600 and no --max-items; 18 of 30 items
# took the full 60 min, the poller killed the run at the window edge. This script reads
# the customer's progress/feed, estimates the per-item cost from recent item-end.ms,
# then computes --max-items and -TimeoutSec from the actual remaining work.
#
# Usage (company machine):
#   & .\wb_publish_adaptive.ps1 -Batch ld-1031-sq.json -Enterprise "示例企业D" -WindowMin 60
#   & .\wb_publish_adaptive.ps1 -Batch ld-1031-sq.json -Enterprise "示例企业D" -WindowMin 60 -Apply
#   & .\wb_publish_adaptive.ps1 ... -Apply -Wait
#   -RemoteWs <path>   override the customer workspace root (default: this script's workspace)
#
# Dry-run by default. -Apply queues ONE user-lane index.js --publish run with the
# computed --max-items; -Wait then waits for its receipt (bounded by timeout+5min).
# Progress is durable: the next call resumes the rest.
#
# EXIT CODES: 0 ok / N = the receipt's own exit code (the publish failed) /
#             7 = receipt never arrived or the customer-side run timed out.
#             Before 1102 the -Wait path printed the receipt and returned 0 regardless.

param(
  [Parameter(Mandatory = $true)][string]$Batch,
  [Parameter(Mandatory = $true)][string]$Enterprise,
  [string]$Platform = 'shunqi',
  [string]$Machine = 'longding',
  [int]$WindowMin = 60,
  [switch]$Apply,
  [switch]$Wait,
  [string]$Tag = 'pub',
  [string]$RemoteWs = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$here = $PSScriptRoot
$wb = Join-Path $here 'wb_cmd.ps1'
if (-not (Test-Path $wb)) { throw "wb_cmd.ps1 not found next to this script: $wb" }
$outDir = Join-Path 'D:/path/to/ops-share\wbops\return' (Join-Path $Machine 'inbox-out')

function Queue-Command([string]$cmd, [string]$note, [string]$lane, [int]$timeoutSec) {
  $raw = & $wb -Action new -Cmd $cmd -Note $note -Machine $Machine -Lane $lane -TimeoutSec $timeoutSec -Tag $Tag *>&1 | Out-String
  $m = [regex]::Match($raw, 'cmd-\d{8}-\d{6}-[a-z0-9]{4}-[a-z]+')
  if (-not $m.Success) { throw "queue failed: $raw" }
  return $m.Value
}

function Wait-Receipt([string]$id, [int]$maxSec) {
  $p = Join-Path $outDir ($id + '.json')
  $deadline = (Get-Date).AddSeconds($maxSec)
  while ((Get-Date) -lt $deadline) {
    if (Test-Path -LiteralPath $p) {
      return (Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json)
    }
    Start-Sleep -Seconds 3
  }
  throw "receipt timeout after ${maxSec}s: $id"
}

# The probe runs on the customer. Single-quoted here-string keeps $ variables literal;
# only the three placeholders are substituted with caller values.
$probe = @'
$ErrorActionPreference='Continue'
$r='__WS__'
$Enterprise='__ENT__'
$Platform='__PF__'
$Batch='__BATCH__'
$batchPath=Join-Path $r ('publish-pipeline\input\' + $Batch)
if(-not (Test-Path $batchPath)){ 'PLAN={"error":"NO_BATCH"}'; exit }
$items=Get-Content -LiteralPath $batchPath -Raw -Encoding UTF8 | ConvertFrom-Json
$ids=@{}
foreach($it in $items){ $ids[[string]$it.id]=$true }
$progPath=Join-Path $r 'publish-pipeline\progress.json'
$done=0;$blocked=0
if(Test-Path $progPath){
  $prog=Get-Content -LiteralPath $progPath -Raw -Encoding UTF8 | ConvertFrom-Json
  foreach($p in $prog.PSObject.Properties){
    $parts=$p.Name -split ':'
    if($parts.Count -lt 3){ continue }
    if($parts[0] -ne $Enterprise){ continue }
    if(-not $ids.ContainsKey($parts[1])){ continue }
    if($parts[2] -ne $Platform){ continue }
    if($p.Value.status -eq 'done'){ $done++ }
    elseif($p.Value.status -eq 'blocked'){ $blocked++ }
  }
}
$feed=Join-Path $r 'publish-pipeline\auth-state\publish-feed.jsonl'
$msList = New-Object 'System.Collections.Generic.List[double]'
if(Test-Path $feed){
  foreach($line in (Get-Content -LiteralPath $feed -Encoding UTF8 -Tail 3000)){
    try { $x=$line | ConvertFrom-Json; if($x.phase -eq 'item-end' -and $x.batch -eq $Batch -and $x.ms){ $msList.Add([double]$x.ms) } } catch {}
  }
}
$per=200
if($msList.Count -ge 3){ $s=@($msList | Sort-Object); $per=[math]::Round($s[[int][math]::Floor($s.Count/2)]/1000) }
$total=@($items).Count
$rem=$total-$done-$blocked
if($rem -lt 0){ $rem=0 }
$fe = if (Test-Path $feed) { 1 } else { 0 }
'PLAN={"total":'+$total+',"done":'+$done+',"blocked":'+$blocked+',"remaining":'+$rem+',"perItemSec":'+$per+',"samples":'+$msList.Count+',"batch":"'+$Batch+'","fe":'+$fe+'}'
'@
$probe = $probe.Replace('__WS__', $RemoteWs).Replace('__ENT__', $Enterprise).Replace('__PF__', $Platform).Replace('__BATCH__', $Batch)

Write-Host ("[1] probe {0} on {1} ..." -f $Batch, $Machine)
$probeId = Queue-Command $probe 'adaptive-window-probe' 'system' 180
$rec = Wait-Receipt $probeId 240
$text = [string]$rec.stdout
$m = [regex]::Match($text, 'PLAN=(\{.*?\})')
if (-not $m.Success) { throw ("probe parse failed; raw=" + $text) }
$plan = $m.Groups[1].Value | ConvertFrom-Json
if ($plan.error) { throw ("probe error: " + $plan.error) }

$per = [double]$plan.perItemSec
if ($per -lt 60) { $per = 60 }
if ($per -gt 600) { $per = 600 }
$budget = [math]::Max(600, ($WindowMin * 60) - 300)   # 5 min startup margin
$maxItems = [math]::Max(1, [math]::Floor($budget / $per))
if ($maxItems -gt $plan.remaining) { $maxItems = $plan.remaining }
$timeoutSec = [math]::Min($WindowMin * 60, [math]::Ceiling($plan.remaining * $per) + 600)
if ($timeoutSec -lt 600) { $timeoutSec = 600 }

Write-Host ("[2] total={0} done={1} blocked={2} remaining={3} perItemSec={4} samples={5} batch={6} feed={7}" -f `
    $plan.total, $plan.done, $plan.blocked, $plan.remaining, $per, $plan.samples, $plan.batch, $plan.fe)
Write-Host ("[3] window={0}min => maxItems={1} timeoutSec={2}" -f $WindowMin, $maxItems, $timeoutSec)
if ($plan.remaining -le 0) { Write-Host '[4] nothing left to publish'; exit 0 }

$nodeExe    = Join-Path $RemoteWs 'runtime\node\node.exe'
$indexJs    = Join-Path $RemoteWs 'publish-pipeline\index.js'
$batchPath  = Join-Path (Join-Path $RemoteWs 'publish-pipeline\input') $Batch
$publishCmd = ('"{0}" "{1}" --publish "{2}" --enterprise "{3}" --max-items {4}' -f $nodeExe, $indexJs, $batchPath, $Enterprise, $maxItems)
Write-Host ("[4] command: " + $publishCmd)
if (-not $Apply) {
  Write-Host '[5] DRY-RUN: add -Apply to queue it (and -Wait to wait for the receipt)'
  exit 0
}
$pubId = Queue-Command $publishCmd 'adaptive-publish' 'user' $timeoutSec
Write-Host ("[5] queued {0} lane=user timeout={1}s" -f $pubId, $timeoutSec)
if ($Wait) {
  # === ADAPTIVE-WAIT-BEGIN ===
  # 1102 D5: the receipt IS the result. The old code only printed exit/timedOut and then
  # returned 0, so a failed or timed-out publish looked like success to the scheduler/agent.
  # Exit codes: receipt exit != 0 -> that code; timedOut (either side) -> 7.
  # The marked block is extracted verbatim by test-adaptive-receipt.js.
  try { $prec = Wait-Receipt $pubId ($timeoutSec + 300) }
  catch {
    Write-Host ("[6] receipt never arrived: " + $_.Exception.Message)
    Write-Host '[x] publish result UNKNOWN (receipt timeout) -- check the customer inbox before re-running'
    exit 7
  }
  Write-Host ("[6] receipt exit={0} timedOut={1}" -f $prec.exit, $prec.timedOut)
  ([string]$prec.stdout) -split "`n" | Select-Object -Last 20 | ForEach-Object { Write-Host ("    " + $_) }
  if ($prec.timedOut) {
    Write-Host '[x] publish hit its timeout on the customer side -- remaining items are still pending'
    exit 7
  }
  $rc = 0
  if ($null -ne $prec.exit) { $rc = [int]$prec.exit }
  if ($rc -ne 0) {
    Write-Host ("[x] publish failed with exit {0}" -f $rc)
    exit $rc
  }
  # === ADAPTIVE-WAIT-END ===
}
