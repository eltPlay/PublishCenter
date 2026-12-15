# zombie_watchdog.ps1 -- customer-side anti-zombie guard (1008).
# WHY: 0930 flight left an opencode-cli ORPHAN that sat 8 days (scheduler TimeLimit only
# kills the running task instance; an orphan whose wrapper already exited escapes it).
# 0929 first flight froze 65min after its engine exited (db-wal idle, engine gone, session
# waiting on nothing). This watchdog runs every 30min as SYSTEM and kills such sessions,
# then PUTs the alerts log so the company sees it within minutes, not at next wb_up.
#
# KILL RULES (per opencode-cli process):
#   A1) age > AbsoluteCapHours (default 9h)               -> kill unconditionally
#   A2) age > HardCapHours (6h) AND session NOT active
#       (wal idle > ActiveGraceMin AND no engine heartbeat) -> kill (over-limit, not working)
#   A3) age > HardCapHours AND session active             -> DEFER: alert line only, no kill
#   B)  age > MinAgeMin AND db-wal idle > IdleWalMin AND
#       no fresh .publishing heartbeat (15min TTL)        -> kill (0929 freeze signature)
# db-wal idle is measured from max(wal mtime, process start) so a stale wal from a
# previous session cannot false-trigger at flight start.
# WHY A3 (1013 incident): daily flight wrote its COMPLETE alerts at 11:58 and was
# mid step-9 (git commit + wb_up) when the old unconditional A-kill fired at 12:01
# with wal_idle=1min -- i.e. it killed an ACTIVE session, losing the whole uplink.
# 10-12's kill (wal_idle=66min) was a true freeze. Activity separates the two:
# active-at-hardcap now defers (visible via ZOMBIE-DEFER alert line) until it goes
# idle (A2/B) or hits the absolute cap (A1).
#
# ASCII-only source on purpose: PS 5.1 reads BOM-less files as GBK; the Chinese temp dir
# is resolved structurally (4-char CJK dir without run_ps1_utf8.py) instead of a literal.
param(
  [string]$BaseUrl     = 'http://203.0.113.10:8443',
  [string]$TokenFile   = 'D:\wbops\channel-token.txt',
  [string]$MachineTokenFile = 'D:\wbops\machine-token.txt',
  [string]$MachineFile = 'D:\wbops\machine.txt',
  [double]$HardCapHours = 6,
  [double]$IdleWalMin   = 40,
  [double]$MinAgeMin    = 45,
  # 1013: active-at-hardcap sessions (writing step-9) are deferred, not killed;
  # absolute cap still kills unconditionally so true orphans cannot escape.
  [double]$ActiveGraceMin  = 15,
  [double]$AbsoluteCapHours = 9
)
$ErrorActionPreference = 'Continue'
$ProgressPreference   = 'SilentlyContinue'

# Resolve the uplink credential before killing anything. Per-machine token wins when present;
# an existing empty file is a hard error (silent shared-token fallback would defeat binding).
$token = $null
if (Test-Path -LiteralPath $MachineTokenFile -PathType Leaf) {
  try { $token = ([IO.File]::ReadAllText($MachineTokenFile)).Trim() }
  catch { Write-Host ("[x] machine token unreadable: " + $MachineTokenFile); exit 2 }
  if (-not $token) { Write-Host ("[x] machine token file empty: " + $MachineTokenFile); exit 2 }
} elseif (Test-Path -LiteralPath $TokenFile -PathType Leaf) {
  try { $token = (Get-Content -LiteralPath $TokenFile -Raw).Trim() } catch { $token = $null }
}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$now = Get-Date

# --- resolve temp dir (holds alerts + wrapper logs) without Chinese literals ---
$tmpDir = $null
foreach ($d in (Get-ChildItem $root -Directory | Where-Object { $_.Name.Length -eq 4 -and $_.Name -match '\p{IsCJKUnifiedIdeographs}' })) {
  if (Test-Path (Join-Path $d.FullName 'run_ps1_utf8.py')) { continue }  # that is the tools dir
  $tmpDir = $d.FullName; break
}
if (-not $tmpDir) { $tmpDir = $env:TEMP }
$alertsLog = Join-Path $tmpDir 'opencode_channel_alerts.log'
$wdLog     = Join-Path $tmpDir 'zombie_watchdog.log'

# --- engine activity: fresh .publishing heartbeat under profiles\ (TTL 15min, lib/heartbeat.js) ---
$engineActive = $false
foreach ($h in (Get-ChildItem (Join-Path $root 'publish-pipeline\profiles') -Recurse -Force -Filter '.publishing' -ErrorAction SilentlyContinue)) {
  try {
    $j = Get-Content $h.FullName -Raw | ConvertFrom-Json
    $hbAgeMin = ($now - [DateTimeOffset]::FromUnixTimeMilliseconds([long]$j.ts).LocalDateTime).TotalMinutes
    if ($hbAgeMin -ge 0 -and $hbAgeMin -lt 15) { $engineActive = $true; break }
  } catch {}
}

# --- session activity: newest opencode db-wal across user profiles ---
$wal = Get-ChildItem 'C:\Users\*\.local\share\opencode\opencode.db-wal' -ErrorAction SilentlyContinue |
       Sort-Object LastWriteTime -Descending | Select-Object -First 1

$killed = @()
$deferred = @()
foreach ($p in (Get-Process -Name 'opencode-cli' -ErrorAction SilentlyContinue)) {
  try { $ageMin = ($now - $p.StartTime).TotalMinutes } catch { continue }
  $idleMin = -1
  if ($wal) {
    $base = [Math]::Max($wal.LastWriteTime.Ticks, $p.StartTime.Ticks)
    $idleMin = ($now - [DateTime]$base).TotalMinutes
  }
  # session counts as active if the engine heartbeat is fresh OR the db-wal was
  # touched within ActiveGraceMin (no wal found = cannot prove activity).
  $active = $engineActive -or ($idleMin -ge 0 -and $idleMin -le $ActiveGraceMin)
  $reason = $null
  if ($ageMin -gt ($AbsoluteCapHours * 60)) { $reason = 'age>abs-cap' }
  elseif ($ageMin -gt ($HardCapHours * 60)) {
    if ($active) {
      $dline = '{0} ZOMBIE-DEFER pid={1} age={2:N1}h wal_idle={3:N0}min engine={4} reason=active-at-hardcap' -f `
        (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $p.Id, ($ageMin / 60), $idleMin, `
        $(if ($engineActive) { 'on' } else { 'off' })
      Add-Content -Path $alertsLog -Value $dline -Encoding UTF8
      $deferred += $dline
      continue
    }
    $reason = 'age>hardcap+idle'
  }
  elseif ($ageMin -gt $MinAgeMin -and $idleMin -gt $IdleWalMin -and -not $engineActive) { $reason = 'wal-idle+engine-off' }
  if ($reason) {
    & taskkill /F /T /PID $p.Id 2>&1 | Out-Null
    $line = '{0} ZOMBIE-KILLED pid={1} age={2:N1}h wal_idle={3:N0}min engine={4} reason={5}' -f `
      (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $p.Id, ($ageMin / 60), $idleMin, `
      $(if ($engineActive) { 'on' } else { 'off' }), $reason
    Add-Content -Path $alertsLog -Value $line -Encoding UTF8
    $killed += $line
  }
}

# --- per-run line (small: 1 line per 30min) ---
$procsN = (Get-Process -Name 'opencode-cli' -ErrorAction SilentlyContinue | Measure-Object).Count
$summary = '{0} wd-run procs_after={1} engine={2} wal_idle_now={3} killed={4} deferred={5}' -f `
  (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $procsN, $(if ($engineActive) { 'on' } else { 'off' }), `
  $(if ($wal) { [math]::Round(($now - $wal.LastWriteTime).TotalMinutes) } else { 'no-wal' }), $killed.Count, $deferred.Count
Add-Content -Path $wdLog -Value $summary -Encoding UTF8
Write-Host $summary
$killed  | ForEach-Object { Write-Host $_ }
$deferred | ForEach-Object { Write-Host $_ }

# --- uplink: PUT alerts so the company sees kills/defers without waiting for the next wb_up ---
if (($killed.Count -gt 0 -or $deferred.Count -gt 0) -and $token -and (Test-Path $MachineFile) -and (Test-Path $alertsLog)) {
  $machine = (Get-Content $MachineFile -Raw).Trim().ToLower()
  $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
  if (-not (Test-Path $curl)) { $curl = 'curl.exe' }
  $r = & $curl -sS --max-time 60 -H "x-wb-token: $token" -X PUT --data-binary "@$alertsLog" "$BaseUrl/ul/$machine/opencode_channel_alerts.log" 2>&1
  Write-Host ("alerts uplink: {0}" -f ($r -join ' '))
}
exit 0
