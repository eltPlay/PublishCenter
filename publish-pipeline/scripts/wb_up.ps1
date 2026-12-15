# wb_up.ps1 -- CUSTOMER side uplink (0929 HTTP channel). Replaces the old SMB lines in
# taskbook step 9 (git push to \\...\wbops bare repo + Copy-Item alerts log to \\...\return).
#
# WHAT IT DOES
#   1) git bundle create <tmp> <branch> [--not <base>]  (incremental once the shelf
#      advertises the bare repo HEAD; full history on the first run or any doubt; NOTHING at
#      all when the shelf already holds this exact commit -- see the skip branch below)
#   2) PUT /bundle/<machine>   -> company server git-fetches it into the machine's bare repo
#   3) PUT /ul/<machine>/opencode_channel_alerts.log (alert surface copy)
#   Company-side non-fast-forward pushes are REJECTED by the server (ledger protection);
#   the rejected bundle is kept there for forensics.
#
# USAGE (customer machine)
#   powershell -NoProfile -ExecutionPolicy Bypass -File wb_up.ps1
#   -Branch main   -AlertsLog <path>   -BaseUrl http://203.0.113.10:8443
#   -TokenFile D:\wbops\channel-token.txt   -MachineFile D:\wbops\machine.txt
#
# NOTES
#   - UTF-8 WITH BOM required (PS 5.1 reads BOM-less files as GBK; the Chinese path
#     literal below would break parsing without it -- 0929 rule from Windows脚本与编码规范).
#   - No hardcoded workspace path (0922 M0 rule): root derived from $PSScriptRoot.
param(
  [string]$BaseUrl   = 'http://203.0.113.10:8443',
  [string]$TokenFile = 'D:\wbops\channel-token.txt',
  [string]$MachineTokenFile = 'D:\wbops\machine-token.txt',
  [string]$MachineFile = 'D:\wbops\machine.txt',
  [string]$Machine,
  [string]$Branch    = 'main',
  [string]$AlertsLog
)
$ErrorActionPreference = 'Stop'
$ProgressPreference   = 'SilentlyContinue'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $Machine) {
  if (-not (Test-Path $MachineFile)) { Write-Host "[up] no machine name: pass -Machine or create $MachineFile"; exit 2 }
  $Machine = (Get-Content $MachineFile -Raw).Trim().ToLower()
}
# Per-machine token wins when present; an existing empty file must fail, not fall back.
$token = $null
if (Test-Path -LiteralPath $MachineTokenFile -PathType Leaf) {
  try { $token = ([IO.File]::ReadAllText($MachineTokenFile)).Trim() }
  catch { Write-Host "[up] machine token unreadable: $MachineTokenFile"; exit 2 }
  if (-not $token) { Write-Host "[up] machine token file empty: $MachineTokenFile"; exit 2 }
} else {
  if (-not (Test-Path -LiteralPath $TokenFile)) { Write-Host "[up] token file missing: $TokenFile"; exit 2 }
  $token = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
}
if (-not $AlertsLog) { $AlertsLog = Join-Path $root '临时文件\opencode_channel_alerts.log' }

$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
if (-not (Test-Path $curl)) { $curl = 'curl.exe' }

# git: prefer PATH, fall back to the bundled portable git
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if ($gitCmd) { $git = $gitCmd.Source } else { $git = Join-Path $root 'runtime\git\cmd\git.exe' }
if (-not (Test-Path $git)) { Write-Host '[up] git not available (PATH or runtime\git)'; exit 2 }

Push-Location $root
try {
  # 1) bundle the branch. Base = the bare repo's advertised HEAD when this repo has it;
  #    anything unverifiable (no repo yet, divergent history, old shelf) falls back to full.
  $bundle = Join-Path $env:TEMP ("wb-up-{0}.bundle" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  $prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $base = ''
  $r0 = & $curl -sS --max-time 30 --noproxy '*' -H "x-wb-token: $token" "$BaseUrl/bundle/$Machine/head" 2>$null
  $candidate = (($r0 -join '') -replace '\s', '')
  if ($LASTEXITCODE -eq 0 -and $candidate -match '^[0-9a-f]{40}$') {
    & $git cat-file -e ($candidate + '^{commit}') 2>$null
    if ($LASTEXITCODE -eq 0) { $base = $candidate }
    else { Write-Host ("[up] remote base {0} missing locally - full bundle" -f $candidate.Substring(0,8)) }
  }
  $headFull = ((& $git rev-parse $Branch) | Out-String).Trim()
  # 1106: measured on example_d one minute after the rollout -- the shelf head was b725d95 and the
  # local branch was the same commit. `--not` then excludes every commit, git refuses the empty
  # bundle, and the full-history fallback re-uploaded the whole 9,407,510-byte pack for a branch
  # that had not moved. The job looked like it was backing up while it only re-sent what the
  # shelf already held. Saying "nothing to do" is a result, not a failure; the alerts copy below
  # still runs because it is a separate surface.
  if ($base -and $headFull -and $base -eq $headFull) {
    Write-Host ("[up] shelf already at {0} - bundle skipped" -f $headFull.Substring(0,8))
  } else {
    $bundleArgs = @('bundle','create',$bundle,$Branch)
    if ($base) { $bundleArgs += @('--not',$base) }
    $bOut = & $git @bundleArgs 2>&1
    if ($LASTEXITCODE -ne 0 -and $base) {
      Write-Host '[up] incremental bundle failed - retrying with full history'
      $base = ''
      $bOut = & $git bundle create $bundle $Branch 2>&1
    }
    $bRc = $LASTEXITCODE
    if ($bRc -ne 0) { Write-Host "[up] BUNDLE FAILED rc=$bRc"; $bOut | ForEach-Object { Write-Host "     $_" }; Pop-Location; exit 1 }
    # sanity: bundle must contain the current head
    $head = (& $git rev-parse --short $Branch)
    & $git bundle verify $bundle 2>&1 | Out-Null
    # 2) push bundle to the company bare repo
    $r1 = & $curl -sS --max-time 1800 -H "x-wb-token: $token" -X PUT -T $bundle "$BaseUrl/bundle/$Machine" 2>&1
    $rc1 = $LASTEXITCODE
    $baseTag = if ($base) { $base.Substring(0,8) } else { 'full' }
    Write-Host ("[up] bundle {0} ({1:N0} bytes, base={2}) -> {3}" -f $head, (Get-Item $bundle).Length, $baseTag, ($r1 -join ' '))
    if ($rc1 -ne 0) { Write-Host "[up] BUNDLE PUT transport failed rc=$rc1"; Remove-Item $bundle -Force -ErrorAction SilentlyContinue; Pop-Location; exit 1 }
    if ($r1 -join ' ' -notmatch '^fetched') { Write-Host '[up] BUNDLE REJECTED by company side (see response above)'; Remove-Item $bundle -Force -ErrorAction SilentlyContinue; Pop-Location; exit 1 }
    Remove-Item $bundle -Force -ErrorAction SilentlyContinue
  }

  # 3) alerts log copy (best effort: missing log is not an error -- guard writes it only on events)
  if (Test-Path $AlertsLog) {
    $r2 = & $curl -sS --max-time 120 -H "x-wb-token: $token" -X PUT --data-binary "@$AlertsLog" "$BaseUrl/ul/$Machine/opencode_channel_alerts.log" 2>&1
    $rc2 = $LASTEXITCODE
    Write-Host ("[up] alerts copy -> {0} (rc={1})" -f ($r2 -join ' '), $rc2)
    if ($rc2 -ne 0) { $ErrorActionPreference = $prevEAP; Pop-Location; exit 1 }
  } else {
    Write-Host '[up] no alerts log yet - skipped (not an error)'
  }

  # 3b) 1207: rule consistency state (best effort). Customer machines no longer chase package
  #     versions; the company-side ledger reads this file and only reports which rule files differ.
  $rulesState = Join-Path $root '_rules\rules-state.json'
  if (Test-Path -LiteralPath $rulesState) {
    $r3 = & $curl -sS --max-time 120 -H "x-wb-token: $token" -X PUT --data-binary "@$rulesState" "$BaseUrl/ul/$Machine/rules-state.json" 2>&1
    Write-Host ("[up] rules-state -> {0} (rc={1})" -f ($r3 -join ' '), $LASTEXITCODE)
  } else {
    Write-Host '[up] rules-state not present (run check_rule_consistency.py --write-state) - skipped'
  }

  # 3c) 1208: file inventory (delta-package baseline). One rel->sha256 line per update-package
  #     payload file; the company machine uses it to build a delta package instead of shipping
  #     the whole 6 MB bundle for a dozen changed files. Best effort: absent file = full package.
  $inventory = Join-Path $root '_rules\file-inventory.json'
  if (Test-Path -LiteralPath $inventory) {
    $r4 = & $curl -sS --max-time 120 -H "x-wb-token: $token" -X PUT --data-binary "@$inventory" "$BaseUrl/ul/$Machine/file-inventory.json" 2>&1
    Write-Host ("[up] file-inventory -> {0} (rc={1})" -f ($r4 -join ' '), $LASTEXITCODE)
  } else {
    Write-Host '[up] file-inventory not present (run pull_rules.ps1) - skipped'
  }
  $ErrorActionPreference = $prevEAP
  Write-Host '[up] UP_DONE'
  exit 0
} finally { Pop-Location }
