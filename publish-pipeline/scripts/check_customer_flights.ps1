# check_customer_flights.ps1 -- company-side daily missing-flight patrol (1008).
# WHY: the 0930 client flight stalled and nobody on the company side noticed for 8 days
# (uplink only moves when the client finishes). This runs at 12:30 (client flight window
# ends 12:00) and flags every machine whose alerts copy has no completion evidence today.
# Output: return\_flight_watch\status.json (underscore dir = not treated as a machine by
# the dashboard scan) + one line in return\flight_watch.log + exit 1 when anything missing.
# 1110: 示例企业D/示例企业A每日发布改本机留存、不再回传结果（用户定）。名单正本＝
#   publish-pipeline\cron\flight-watch-no-return.json（本脚本默认读它）：名单上的机器
#   今日无证据不判 MISSING，status.json 记 policy=no-return；回流证据真出现仍照常判
#   COMPLETE——政策执行与任务书旧第 9 步还在跑，两个方向都有账，不静默。
#   口径正文＝规范/发布打包与迁移.md「内网客户机双向更新通道」1110 条。
param(
  [string]$Date = (Get-Date -Format 'yyyy-MM-dd'),
  [string]$ReturnRoot = 'D:/path/to/ops-share\wbops\return',
  [string]$NoReturnFile = (Join-Path $PSScriptRoot '..\cron\flight-watch-no-return.json')
)
$ErrorActionPreference = 'Continue'
$ProgressPreference   = 'SilentlyContinue'

# 不回流名单（1110）。读不到/坏掉＝空名单：该灰的机器变 MISSING 红——红会响，
# 静默失效才不会，所以这里 fail-loud 是故意的，别加兜底放行。
$noReturn = @{}
if (Test-Path $NoReturnFile) {
  $nrObj = $null
  try { $nrObj = Get-Content $NoReturnFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $nrObj = $null }
  if ($nrObj -and $nrObj.machines) {
    foreach ($p in $nrObj.machines.PSObject.Properties) { $noReturn[$p.Name] = ($p.Value.reason -as [string]) }
  } else {
    Write-Host ('WARN 不回流名单读不成，按空名单跑: ' + $NoReturnFile)
  }
} else {
  Write-Host ('INFO 不回流名单不在，按空名单跑: ' + $NoReturnFile)
}

# Dual evidence (1008b): alerts-line OR bare-repo ledger commit. The 1008 flight wrote a
# COMPLETE line WITHOUT the date prefix (taskbook template gap), so date-prefixed line
# matching alone false-flags good flights. The bare repo's daily commit message
# ("... <MMDD> done <n>/<total>") is fixed by the taskbook and needs no timestamp parsing.
$wbops = Split-Path $ReturnRoot -Parent
$gitExe = (Resolve-Path (Join-Path $PSScriptRoot '..\..\runtime\git\cmd\git.exe')).Path

$out = [ordered]@{ date = $Date; checked_at = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'); machines = [ordered]@{}; missing = @(); no_return = @() }
foreach ($mdir in (Get-ChildItem $ReturnRoot -Directory | Where-Object { $_.Name -notlike '_*' })) {
  $m = $mdir.Name
  $logPath = Join-Path $mdir.FullName 'opencode_channel_alerts.log'
  $st = 'NO-EVIDENCE'; $last = ''
  $done = $null; $abort = $null; $zom = 0
  if (Test-Path $logPath) {
    $todays = @(Get-Content $logPath -Encoding UTF8 | Where-Object { $_ -like "$Date*" })
    # anchor to line START ("date time VERB ...") - the 1008 abort lines mention COMPLETE/
    # done in their prose and were false-hit by substring matching (same bug as the poll loop).
    $done  = $todays  | Where-Object { $_ -match '^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} COMPLETE batch=' } | Select-Object -Last 1
    $abort = $todays  | Where-Object { $_ -match '^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} (NEEDS-AUTH|ABORT|FAILED)' } | Select-Object -Last 1
    $zom   = @($todays | Where-Object { $_ -match 'ZOMBIE-KILLED' }).Count
  }
  # git ledger fallback: today's flight commit in this machine's bare repo(s)
  $gitDone = $null
  foreach ($bare in (Get-ChildItem (Join-Path $wbops $m) -Directory -Filter '*.git' -ErrorAction SilentlyContinue)) {
    $l2 = @(& $gitExe --git-dir $bare.FullName log --since "$Date 00:00:00" --format='%ci %s' main 2>$null)
    $hit = $l2 | Where-Object { $_ -match 'done\s+\d+/\d+' } | Select-Object -Last 1
    if ($hit) { $gitDone = $hit }
  }
  if ($done -or $gitDone) { $st = 'COMPLETE'; $last = $(if ($done) { $done } else { $gitDone }) }
  elseif ($abort)         { $st = 'ABORTED';  $last = $abort }
  elseif ($zom -gt 0)     { $st = 'ONLY-ZOMBIE-KILLS' }
  else                    { $st = 'MISSING' }
  $excluded = $noReturn.ContainsKey($m)
  if ($excluded) {
    $out.machines[$m] = [ordered]@{ status = $st; evidence = ($last -replace '\s+', ' ').Trim(); policy = 'no-return'; reason = $noReturn[$m] }
  } else {
    $out.machines[$m] = [ordered]@{ status = $st; evidence = ($last -replace '\s+', ' ').Trim() }
  }
  if ($st -ne 'COMPLETE') {
    # 名单上的机器 MISSING 灰化记 no_return；COMPLETE 不进任何红/灰列表（证据在＝照完班）。
    if ($excluded) { $out.no_return += $m } else { $out.missing += $m }
  }
}

$wdir = Join-Path $ReturnRoot '_flight_watch'
New-Item -ItemType Directory -Force $wdir | Out-Null
$json = ConvertTo-Json $out -Depth 5
Set-Content -Path (Join-Path $wdir 'status.json') -Value $json -Encoding UTF8
$line = '{0} flight-watch date={1} not-complete=[{2}] no-return=[{3}]' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Date, ($out.missing -join ','), ($out.no_return -join ',')
Add-Content -Path (Join-Path $ReturnRoot 'flight_watch.log') -Value $line -Encoding UTF8
Write-Host $json
Write-Host $line
if ($out.missing.Count -gt 0) { exit 1 } else { exit 0 }
