# opencode_batch_guard.ps1 -- self-healing guard for an OpenCode batch session run.
#
# WHY THIS EXISTS
#   A one-shot scheduled task is consumed when it fires: if the session aborts at
#   precheck (e.g. 0928 stage-2 was blocked by an orphan chrome instance), NOTHING
#   re-kicks it -- silent "never runs again". This guard turns the flow level-triggered:
#   it is registered with a REPEATING trigger and on each tick decides, deterministically
#   and WITHOUT burning a model session, whether work remains:
#     gate A  watched task instance still Running            -> no-op (another run active)
#     gate B  CDP port listening with FRESH .publishing hb    -> no-op (engine active)
#             listening with STALE heartbeat                  -> reclaim orphan, continue
#     gate C  check_batch_complete.js says all items done     -> COMPLETE sentinel, no-op
#     retry cap: MAXRUNS guard starts already reached         -> ALERT, stop (token safety)
#     otherwise: start one session via the existing daily wrapper (-Force), then re-gate.
#   Every decision is appended to a per-day log; human-visible alerts go to
#   临时文件\opencode_channel_alerts.log.
#
# TRANSFER TO THE REAL 06:00 CHANNEL
#   daily_run_guard marks ONLY on successful completion (verified 0928 from its source),
#   so repeated same-day triggers are safe there too: register WorkBuddy-DailyPublish-OpenCode
#   with a repetition window (06:00 + every 30 min until ~12:00) instead of a single daily
#   tick, or run this guard with -Batch pointed at the daily completion artifact. Keep one
#   rule: only one task on the machine may hold the daily pointer (-WatchTask names the run).
#
# Saved UTF-8 WITH BOM (PS 5.1 decodes BOM-less .ps1 as GBK -> Chinese literals corrupt).

param(
  [string]$WatchTask = 'WorkBuddy-OpenCode-ShunqiTest-0928',
  [string]$Batch = 'ld-280928-sq-full.json',
  [string]$Enterprise = '示例企业D',
  [string]$Platform = 'shunqi',
  [int]$Port = 9549,
  [string]$ProfileDir = 'publish-pipeline\profiles\示例企业D\shunqi',
  [int]$HeartbeatTtlMin = 15,
  [string]$PromptTemplate = '',
  [int]$MaxStarts = 4,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Last-resort trace (0928: the 17:25 tick died between header and first gate line, zero
# evidence). Anything unhandled gets one alert line + one log line before exit 1.
trap {
  try { Add-Content -Path $alerts -Value ("[{0}] GUARD-ERROR (trap) :: {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $_.Exception.Message) -Encoding utf8 } catch {}
  try { Write-Log ("GUARD-ERROR: {0}" -f $_.Exception.Message) } catch {}
  exit 1
}
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $PromptTemplate) { $PromptTemplate = Join-Path $root 'publish-pipeline\cron\ld-shunqi-20260928.prompt.txt' }
$date = Get-Date -Format 'yyyy-MM-dd'
$tmp  = Join-Path $root '临时文件'
if (-not (Test-Path $tmp)) { New-Item -ItemType Directory -Path $tmp | Out-Null }
$log     = Join-Path $tmp ("opencode_batch_guard_{0}.log" -f $date)
$alerts  = Join-Path $tmp  'opencode_channel_alerts.log'
$node    = Join-Path $root 'runtime\node\node.exe'
$wrapper = Join-Path $PSScriptRoot 'opencode_daily_publish.ps1'
$gate    = Join-Path $PSScriptRoot 'check_batch_complete.js'

function Write-Log([string]$m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  Write-Host $line
  Add-Content -Path $log -Value $line -Encoding utf8
}
function Write-Alert([string]$m) {
  Add-Content -Path $alerts -Value ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) -Encoding utf8
}

Write-Log ("== guard tick | batch={0} ent={1} port={2} dry={3} ==" -f $Batch, $Enterprise, $Port, [bool]$DryRun)

# ---- gate A: watched task instance running -------------------------------------
if ($WatchTask) {
  $wt = Get-ScheduledTask -TaskName $WatchTask -ErrorAction SilentlyContinue
  if ($wt -and $wt.State -eq 'Running') {
    Write-Log 'GATE A: watched task is Running (another run active) -> no-op'
    exit 0
  }
}

# ---- gate B: port + publishing heartbeat ----------------------------------------
$listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
if ($listeners.Count -gt 0) {
  $hbPath = Join-Path (Join-Path $root $ProfileDir) '.publishing'
  $fresh = $true
  if (Test-Path $hbPath) {
    try {
      $ageMin = ((Get-Date) - (Get-Item $hbPath).LastWriteTime).TotalMinutes
      $fresh = $ageMin -lt $HeartbeatTtlMin
      Write-Log ("GATE B: port {0} LISTENING (pids {1}), heartbeat age {2:N1} min (ttl {3})" -f $Port, ($listeners -join ','), $ageMin, $HeartbeatTtlMin)
    } catch {
      Write-Log ("GATE B: heartbeat read failed -> defer this tick ({0})" -f $_.Exception.Message)
      exit 0
    }
  } else {
    Write-Log ("GATE B: port {0} LISTENING (pids {1}), no heartbeat file" -f $Port, ($listeners -join ','))
  }
  if ($fresh) { Write-Log 'GATE B: engine active -> no-op'; exit 0 }
  if ($DryRun) { Write-Log 'GATE B: would reclaim stale instance (dry-run)'; }
  else {
    foreach ($procId in $listeners) {
      Write-Log ("GATE B: reclaiming stale instance pid {0}" -f $procId)
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 3
  }
}

# ---- gate C: completion sentinel (publish-all AND wrap marker) -------------------
$gateOut = & $node $gate '--batch' $Batch '--enterprise' $Enterprise '--platform' $Platform 2>&1
$gateCode = [int]$LASTEXITCODE
Write-Log ("GATE C: exit={0} {1}" -f $gateCode, ($gateOut -join ' '))
$wrapOut = ''
$wrapCode = 2
if ($gateCode -eq 0) {
  $wrapOut = & $node $gate '--batch' $Batch '--enterprise' $Enterprise '--platform' $Platform '--check-wrap' 2>&1
  $wrapCode = [int]$LASTEXITCODE
  Write-Log ("GATE C2 (wrap): exit={0} {1}" -f $wrapCode, ($wrapOut -join ' '))
  if ($wrapCode -eq 0) {
    Write-Log 'COMPLETE sentinel: all items done + wrap marked -> no-op'
    $seen = (Test-Path $alerts) -and (Select-String -Path $alerts -Pattern ("COMPLETE batch={0}" -f $Batch) -SimpleMatch -Quiet)
    if (-not $seen) {
      Write-Alert ("COMPLETE batch={0} ent={1} first completion observed by guard" -f $Batch, $Enterprise)
    }
    exit 0
  }
  # Published everything but nobody did steps 6/7 (link table + record + step-8 mark).
  # Fall through: the resume branch at taskbook header skips steps 1-5 and only wraps up.
  Write-Log 'GATE C2: published all, wrap missing -> launching session for steps 6-8 only'
}

# ---- retry cap (token safety) ----------------------------------------------------
$starts = @(Select-String -Path $log -Pattern 'GUARD START' -SimpleMatch -ErrorAction SilentlyContinue).Count
if ($starts -ge $MaxStarts) {
  Write-Log ("RETRY CAP: already {0} guard starts today and batch still incomplete -> ALERT, manual intervention" -f $starts)
  Write-Alert ("NEEDS-HUMAN batch={0} ent={1} starts={2} lastgate={3} (guard stopped firing sessions; check channel log)" -f $Batch, $Enterprise, $starts, ($gateOut -join ' '))
  exit 0
}

# ---- start one session through the existing daily wrapper ------------------------
if ($DryRun) { Write-Log 'DRY-RUN: would launch session via wrapper'; exit 0 }
Write-Log ("GUARD START #{0}: launching session via wrapper (prompt={1})" -f ($starts + 1), $PromptTemplate)
& $wrapper -PromptTemplate $PromptTemplate -Force
$code = $LASTEXITCODE
Write-Log ("GUARD START finished | wrapper exit={0}" -f $code)

# ---- re-gate + alert -------------------------------------------------------------
$gateOut2 = & $node $gate '--batch' $Batch '--enterprise' $Enterprise '--platform' $Platform 2>&1
$gateCode2 = [int]$LASTEXITCODE
Write-Log ("POST-GATE: exit={0} {1}" -f $gateCode2, ($gateOut2 -join ' '))
if ($gateCode2 -eq 0) {
  $wrapOut2 = & $node $gate '--batch' $Batch '--enterprise' $Enterprise '--platform' $Platform '--check-wrap' 2>&1
  $wrapCode2 = [int]$LASTEXITCODE
  Write-Log ("POST-GATE2 (wrap): exit={0} {1}" -f $wrapCode2, ($wrapOut2 -join ' '))
  if ($wrapCode2 -eq 0) {
    Write-Alert ("COMPLETE batch={0} ent={1} reached all-done + wrap after start #{2}" -f $Batch, $Enterprise, ($starts + 1))
    exit 0
  }
  Write-Alert ("INCOMPLETE batch={0} ent={1} after start #{2}: published but wrap missing (next tick fires wrap-only session)" -f $Batch, $Enterprise, ($starts + 1))
  exit 1
}
Write-Alert ("INCOMPLETE batch={0} ent={1} after start #{2}: {3} (next tick will retry until cap {4})" -f $Batch, $Enterprise, ($starts + 1), ($gateOut2 -join ' '), $MaxStarts)
exit 1
