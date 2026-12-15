# svc_watchdog.ps1 -- port watchdog for the publish center (1026).
#
# WHY: PublishCenter-9876-Svc (legacy WorkBuddy-PublishCenter-9876) and PublishCenter-DeployHttp
#      (legacy WorkBuddy-DeployHttp) are registered with a starter that
#      starts node and exits. The task instance ends right after that, so RestartCount cannot help:
#      if the node process dies later, nothing brings it back until the next logon. Observed 1026:
#      both machines had no restart path for 9876 (auth / board / delivery ledger all go dark).
#
# WHAT: one small task every 30 min. Probe HTTP; if closed, Start-ScheduledTask
#       its owner task, re-check up to 20s, and append ONE timestamped line to the alerts log
#       (same file the customer/company watchers already upload). Exit 1 only if a port is still
#       down after the restart attempt.
#
# USAGE (customer machine and company machine use the SAME file):
#   powershell -NoProfile -ExecutionPolicy Bypass -File svc_watchdog.ps1            # check once
#   powershell -NoProfile -ExecutionPolicy Bypass -File svc_watchdog.ps1 -Install    # register/update task
#   powershell -NoProfile -ExecutionPolicy Bypass -File svc_watchdog.ps1 -Query      # task + port status
#
# ASCII-only source on purpose: PowerShell 5.1 reads a BOM-less .ps1 as ANSI, so Chinese comments
# would come out garbled. The Chinese temp directory is resolved structurally (a 4-character CJK
# directory without run_ps1_utf8.py inside), the same trick zombie_watchdog.ps1 uses.
param(
  [switch]$Install,
  [switch]$Query,
  [switch]$RecoverUnresponsive,
  [string]$TaskName = 'PublishCenter-SvcWatchdog',
  [int]$IntervalMin = 30
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$self = $PSCommandPath
. (Join-Path $PSScriptRoot 'service_recovery.ps1')

function Get-AlertsPath {
  $dir = Get-ChildItem -Path $root -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name.Length -eq 4 -and $_.Name -match '\p{IsCJKUnifiedIdeographs}' } |
    Where-Object { -not (Test-Path (Join-Path $_.FullName 'run_ps1_utf8.py')) } |
    Select-Object -First 1
  if ($dir) { return (Join-Path $dir.FullName 'opencode_channel_alerts.log') }
  return $null
}

function Write-Alert([string]$msg) {
  $file = Get-AlertsPath
  if (-not $file) { Write-Host '[warn] alerts directory not found; alert not written'; return }
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $msg
  try { [IO.File]::AppendAllText($file, $line + "`r`n", [Text.UTF8Encoding]::new($false)) } catch { Write-Host ('[warn] alert append failed: ' + $_.Exception.Message) }
}

function Test-Port([int]$port) {
  $client = $null
  try {
    $client = New-Object Net.Sockets.TcpClient
    $ok = $client.ConnectAsync('127.0.0.1', $port).Wait(1200)
    return ($ok -and $client.Connected)
  } catch { return $false }
  finally { if ($client) { $client.Close() } }
}

# 1029 B10：只看端口会把「事件循环卡死但端口仍 listening」判成健康，看门狗永远不重启。
# 9876 探 /api/version?brief=1 且必须是 JSON；8443 探 /health 且正文必须是 ok。
function Test-Health([int]$port, [string]$kind) {
  try {
    if ($kind -eq 'publishCenter') {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/version?brief=1" -UseBasicParsing -TimeoutSec 4 -MaximumRedirection 0
      $body = $r.Content | ConvertFrom-Json -ErrorAction Stop
      return ($r.StatusCode -eq 200 -and $body.version -is [string] -and $body.version.Length -gt 0)
    }
    if ($kind -eq 'deployHttp') {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -UseBasicParsing -TimeoutSec 4 -MaximumRedirection 0
      return ($r.StatusCode -eq 200 -and ([string]$r.Content).Trim() -eq 'ok')
    }
  } catch { return $false }
  return $false
}

# 9876 always; 8443 only on machines that actually run the channel server (company side).
# 1103 rename: resolve the owner task by its new name first, falling back to the legacy
# WorkBuddy-* name, so the watchdog keeps working both before and after the local cutover.
function Resolve-WbTask([string]$new, [string]$legacy) {
  if (Get-ScheduledTask -TaskName $new -ErrorAction SilentlyContinue) { return $new }
  return $legacy
}

function Get-Specs {
  $node = Join-Path $root 'runtime\node\node.exe'
  $helper = Join-Path $PSScriptRoot 'print-port.js'
  $authPort = & $node $helper publishCenter
  if ($LASTEXITCODE -ne 0 -or "$authPort" -notmatch '^\d+$') { throw 'Cannot resolve publish-center port' }
  $specs = @(@{ Port = [int]"$authPort"; Kind='publishCenter'; Task = (Resolve-WbTask 'PublishCenter-9876-Svc' 'WorkBuddy-PublishCenter-9876') })
  $deploy = Resolve-WbTask 'PublishCenter-DeployHttp' 'WorkBuddy-DeployHttp'
  if (Get-ScheduledTask -TaskName $deploy -ErrorAction SilentlyContinue) {
    $deployPort = & $node $helper deployHttp
    if ($LASTEXITCODE -ne 0 -or "$deployPort" -notmatch '^\d+$') { throw 'Cannot resolve deploy port' }
    $specs += @{ Port = [int]"$deployPort"; Kind='deployHttp'; Task = $deploy }
  }
  return $specs
}

if ($Install) {
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) `
    -RepetitionInterval (New-TimeSpan -Minutes $IntervalMin) -RepetitionDuration (New-TimeSpan -Days 3650)
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument (('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $self) + $(if ($RecoverUnresponsive) { ' -RecoverUnresponsive' } else { '' }))
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Write-Host ('[install] ' + $TaskName + ' every ' + $IntervalMin + ' min -> ' + $self)
  exit 0
}

if ($Query) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task -and $TaskName -eq 'PublishCenter-SvcWatchdog') {
    $TaskName = 'WorkBuddy-SvcWatchdog'
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  }
  if ($task) {
    $info = Get-ScheduledTaskInfo -TaskName $TaskName
    Write-Host ('[task] {0} state={1} last={2} rc={3} next={4}' -f $TaskName, $task.State, $info.LastRunTime, $info.LastTaskResult, $info.NextRunTime)
  } else { Write-Host ('[task] ' + $TaskName + ' MISSING') }
  foreach ($s in Get-Specs) { Write-Host ('[port] {0} healthy={1} owner={2}' -f $s.Port, (Test-Health $s.Port $s.Kind), $s.Task) }
  exit 0
}

$down = 0
$stillDown = 0
foreach ($s in Get-Specs) {
  if (Test-Health $s.Port $s.Kind) { Write-Host ('[ok] ' + $s.Port + ' healthy'); continue }
  $down++
  $owner = Get-ScheduledTask -TaskName $s.Task -ErrorAction SilentlyContinue
  if (-not $owner) {
    Write-Host ('[down] {0} closed and owner task {1} is MISSING' -f $s.Port, $s.Task)
    Write-Alert ('SVC-DOWN port=' + $s.Port + ' task=' + $s.Task + ' restarted=no-owner-task')
    $stillDown++
    continue
  }
  if (Test-Port $s.Port) {
    $recovery = Invoke-ServiceRecovery $root $s ([bool]$RecoverUnresponsive)
    if ($recovery -eq 'healthy-again') { continue }
    if ($recovery -ne 'stopped-owned-idle-service') {
      Write-Alert ('SVC-UNRESPONSIVE port=' + $s.Port + ' recovery=' + $recovery)
      Write-Host ('[unresponsive] ' + $s.Port + ' recovery=' + $recovery)
      $stillDown++
      continue
    }
  }
  Write-Host ('[down] {0} closed -> Start-ScheduledTask {1}' -f $s.Port, $s.Task)
  try { Start-ScheduledTask -TaskName $s.Task } catch { Write-Host ('[warn] start failed: ' + $_.Exception.Message) }
  $up = $false
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 1000; if (Test-Health $s.Port $s.Kind) { $up = $true; break } }
  $verdict = if ($up) { 'ok' } else { 'still-down' }
  if (-not $up) { $stillDown++ }
  Write-Host ('[restart] {0} -> {1}' -f $s.Port, $verdict)
  Write-Alert ('SVC-DOWN port=' + $s.Port + ' task=' + $s.Task + ' restarted=' + $verdict)
}
if ($down -eq 0) { Write-Host '[ok] all watched ports listening' }
if ($stillDown -gt 0) { exit 1 }
exit 0
