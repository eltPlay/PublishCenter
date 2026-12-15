# prune_update_packages.ps1 -- keep only the newest N staged incremental update packages.
#
# WHY THIS EXISTS (2026-10-29)
#   The company share already keeps 3 update zips (publish_deploy_share.ps1), but the CUSTOMER
#   side had NO pruning: ExampleD's package folder had 34 zips back to 2026-09-29 (~110 MB) and every
#   one of them was older than the installed version, so none could ever be applied again.
#   This is the same rule on both ends: newest N survive; everything older is dead weight.
#
# WHAT IS NEVER DELETED
#   1. the newest -Keep packages (a fresh package may still be waiting for the shelf gate)
#   2. any package younger than -MinAgeDays (a same-day burst must not be trimmed before the
#      customer ever saw an apply window -- the 1012 incident was exactly "assumed nobody needs it")
#   3. any package whose version is NEWER than the installed one (pending upgrade, not stale)
#   4. any package whose version cannot be parsed (1029 P0: rename copies / noversion.zip used to be
#      treated as "not newer" and deleted; unknown must mean keep, never delete)
#   5. the newest package older than the installed version = one rollback point (1029 C1)
#   When the installed version cannot be read at all, every package younger than 7 days is kept.
#
# USAGE
#   # dry run (default): prints what WOULD be deleted, deletes nothing
#   runtime\pwsh7\pwsh.exe -NoProfile -ExecutionPolicy Bypass -File prune_update_packages.ps1 -Dir <pkgdir>
#   # real run
#   ... -Apply
#   # regression (temp fixtures only, proves it can stay red and go green)
#   ... -Selftest
#
# Exit codes: 0 ok / 1 selftest failed / 2 bad arguments.

param(
  [string]$Dir = '',
  [int]$Keep = 3,
  [int]$MinAgeDays = 2,
  [string]$InstalledVersion = '',
  [switch]$Apply,
  [switch]$Selftest
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function ConvertTo-WbVersionParts([string]$v) {
  # 1208 两代版本号：现行 '<YYYY.MM.DD>.<N>' / 旧 '<YYYY.MM.DD>-r<N>'。
  # 返回 @{ Key = 5 元组 }（现行 (1,0,0,0,N) > 旧 (0,Y,M,D,N)）；不可解析返回 $null。
  $s = ([string]$v).Trim()
  $m = [regex]::Match($s, '^(\d{4})\.(\d{2})\.(\d{2})\.(\d{4,})$')
  if ($m.Success) {
    return @{ Key = @(1, 0, 0, 0, [int64]$m.Groups[4].Value) }
  }
  $m = [regex]::Match($s, '^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$')
  if ($m.Success) {
    return @{ Key = @(0, [int]$m.Groups[1].Value, [int]$m.Groups[2].Value,
                      [int]$m.Groups[3].Value, [int]$m.Groups[4].Value) }
  }
  return $null
}

function Compare-WbVersion([string]$a, [string]$b) {
  $pa = ConvertTo-WbVersionParts $a
  $pb = ConvertTo-WbVersionParts $b
  if (-not $pa -or -not $pb) { return 0 }
  for ($i = 0; $i -lt 5; $i++) {
    if ($pa.Key[$i] -lt $pb.Key[$i]) { return -1 }
    if ($pa.Key[$i] -gt $pb.Key[$i]) { return 1 }
  }
  return 0
}

function Get-PackageVersion([System.IO.FileInfo]$f) {
  return ($f.Name -replace '^PublishCenter-update-', '' -replace '\.zip$', '')
}

# 1029 P0：版本解析失败时**不得**当成「不是更新」而删掉。
# 之前 Compare-WbVersion 对不可解析输入返回 0，`-gt 0` 恒假：noversion.zip、
# `...-r1 (1).zip` 这类待装包会被静默清理；InstalledVersion 读不到时更危险
# （所有包都被当成「不比已装新」）。
function Get-PrunePlan([string]$folder, [int]$keep, [int]$minAgeDays, [string]$installed,
                       [int]$unknownInstalledMaxAgeDays = 7) {
  $all = @(Get-ChildItem -LiteralPath $folder -Filter 'PublishCenter-update-*.zip' -File -ErrorAction SilentlyContinue |
           Sort-Object LastWriteTime -Descending)
  if (-not $all.Count) { return @{ Keep = @(); Delete = @(); Reasons = @{} } }
  $now = Get-Date
  $installedOk = [bool](ConvertTo-WbVersionParts $installed)
  $keepList = New-Object System.Collections.ArrayList
  $delList  = New-Object System.Collections.ArrayList
  $reasons  = @{}
  for ($i = 0; $i -lt $all.Count; $i++) {
    $f = $all[$i]
    $ver = Get-PackageVersion $f
    $verOk = ConvertTo-WbVersionParts $ver
    $ageDays = ($now - $f.LastWriteTime).TotalDays
    $reason = ''
    if ($i -lt $keep) { $reason = 'newest ' + $keep }
    elseif (-not $verOk) { $reason = 'unparseable version (kept for safety)' }
    elseif ($ageDays -lt $minAgeDays) { $reason = ('younger than {0}d' -f $minAgeDays) }
    elseif (-not $installedOk -and $ageDays -lt $unknownInstalledMaxAgeDays) {
      $reason = ('installed version unknown; younger than {0}d' -f $unknownInstalledMaxAgeDays)
    }
    elseif ($installedOk -and (Compare-WbVersion $ver $installed) -gt 0) { $reason = 'newer than installed' }
    if ($reason) { [void]$keepList.Add($f); $reasons[$f.Name] = $reason }
    else { [void]$delList.Add($f); $reasons[$f.Name] = 'stale (older than installed, beyond keep/age)' }
  }
  # C1（1029）：至少留 1 个「比已装旧」的最近包作回滚点；否则一旦新版有问题只能重下。
  if ($installedOk -and $delList.Count -gt 0) {
    $rb = $delList | Where-Object {
      $v = Get-PackageVersion $_
      (ConvertTo-WbVersionParts $v) -and ((Compare-WbVersion $v $installed) -lt 0)
    } | Select-Object -First 1
    if ($rb) {
      [void]$delList.Remove($rb)
      [void]$keepList.Add($rb)
      $reasons[$rb.Name] = 'rollback point (newest older than installed)'
    }
  }
  return @{ Keep = @($keepList); Delete = @($delList); Reasons = $reasons }
}

function Get-InstalledVersionFromTree([string]$folder) {
  $cur = [System.IO.Path]::GetFullPath($folder)
  for ($i = 0; $i -lt 4; $i++) {
    $vFile = Join-Path $cur 'publish-pipeline\VERSION.json'
    if (Test-Path -LiteralPath $vFile) {
      $m = (Get-Content -LiteralPath $vFile -Raw -Encoding UTF8 | Select-String -Pattern '"version"\s*:\s*"([^"]+)"')
      if ($m) { return $m.Matches[0].Groups[1].Value }
    }
    $parent = Split-Path -Parent $cur
    if (-not $parent -or $parent -eq $cur) { break }
    $cur = $parent
  }
  return ''
}

function Write-PruneReport([string]$folder, [string]$installed, [bool]$doApply, $plan) {
  try {
    $path = Join-Path $folder ('prune-report-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
    $data = [ordered]@{
      schema = 1
      at = (Get-Date).ToString('o')
      folder = $folder
      installedVersion = $installed
      applied = $doApply
      keep = @($plan.Keep | ForEach-Object { [ordered]@{ file = $_.Name; bytes = $_.Length; reason = $plan.Reasons[$_.Name] } })
      delete = @($plan.Delete | ForEach-Object { [ordered]@{ file = $_.Name; bytes = $_.Length; reason = $plan.Reasons[$_.Name] } })
    }
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($path, ($data | ConvertTo-Json -Depth 5), $enc)
    Write-Host ('[prune] report: ' + $path)
  } catch {
    Write-Host ('[prune] WARN report not written: ' + $_.Exception.Message)
  }
}

function Invoke-Prune([string]$folder, [int]$keep, [int]$minAgeDays, [string]$installed, [bool]$doApply) {
  $plan = Get-PrunePlan $folder $keep $minAgeDays $installed
  $total = $plan.Keep.Count + $plan.Delete.Count
  Write-Host ("[prune] {0} package(s) in {1}" -f $total, $folder)
  Write-PruneReport $folder $installed $doApply $plan
  if (-not $plan.Delete.Count) {
    Write-Host '[prune] nothing to remove'
    return 0
  }
  $freed = 0
  foreach ($f in $plan.Delete) {
    $mb = [math]::Round($f.Length / 1MB, 1)
    $freed += $f.Length
    if ($doApply) {
      Remove-Item -LiteralPath $f.FullName -Force
      Write-Host ("[prune] deleted {0} ({1} MB)" -f $f.Name, $mb)
    } else {
      Write-Host ("[prune] would delete {0} ({1} MB)" -f $f.Name, $mb)
    }
  }
  $verb = if ($doApply) { 'removed' } else { 'would remove' }
  Write-Host ("[prune] {0} {1} package(s), {2} MB" -f $verb, $plan.Delete.Count, [math]::Round($freed / 1MB, 1))
  return 0
}

# ------------------------------------------------------------------ selftest
function Invoke-Selftest {
  $script:ok = $true
  function Check($name, $cond) {
    if ($cond) { Write-Host ("  [ok] {0}" -f $name) }
    else { Write-Host ("  [x]  {0}" -f $name); $script:ok = $false }
  }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('prune-selftest-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $now = Get-Date
    $specs = @(
      @{ n = 'PublishCenter-update-2026.10.29-r9.zip';  d = 0 },
      @{ n = 'PublishCenter-update-2026.10.29-r8.zip';  d = 1 },
      @{ n = 'PublishCenter-update-2026.10.28-r48.zip'; d = 3 },
      @{ n = 'PublishCenter-update-2026.10.27-r11.zip'; d = 5 },
      @{ n = 'PublishCenter-update-2026.10.26-r25.zip'; d = 6 },
      @{ n = 'PublishCenter-update-2026.10.23-r17.zip'; d = 10 }
    )
    foreach ($s in $specs) {
      $p = Join-Path $tmp $s.n
      [IO.File]::WriteAllText($p, 'x')
      (Get-Item -LiteralPath $p).LastWriteTime = $now.AddDays(-1 * $s.d)
    }
    $plan = Get-PrunePlan $tmp 3 2 ''
    Check 'unknown installed: newest 3 + last 7 days kept' ($plan.Keep.Count -eq 5 -and $plan.Delete.Count -eq 1)
    Check 'newest 3 are the recent ones' ((($plan.Keep | ForEach-Object { $_.Name }) -join ',') -match 'r9\.zip' )
    Check 'oldest is first to go' ((($plan.Delete | ForEach-Object { $_.Name }) -join ',') -match 'r17\.zip')

    Invoke-Prune $tmp 3 2 '' $false | Out-Null
    Check 'dry run deletes nothing' ((Get-ChildItem -LiteralPath $tmp -Filter *.zip).Count -eq 6)

    $plan2 = Get-PrunePlan $tmp 3 30 ''
    Check 'min-age 30d protects everything' ($plan2.Delete.Count -eq 0)

    $plan3 = Get-PrunePlan $tmp 3 2 '2026.10.26-r25'
    Check 'never deletes a package newer than installed' ($plan3.Keep.Count -ge 4)

    # 1029 P0/E13 回归：版本读不出的包必须保留，不能被当成「不是更新」删掉。
    $tmp2 = Join-Path $tmp 'unknown-ver'
    New-Item -ItemType Directory -Path $tmp2 | Out-Null
    foreach ($n in @('PublishCenter-update-2026.10.29-r9.zip',
                     'PublishCenter-update-2026.10.28-r48.zip',
                     'PublishCenter-update-2026.10.27-r11.zip',
                     'PublishCenter-update-noversion.zip',
                     'PublishCenter-update-2026.10.20-r6 (1).zip')) {
      $p = Join-Path $tmp2 $n
      [IO.File]::WriteAllText($p, 'x')
      (Get-Item -LiteralPath $p).LastWriteTime = $now.AddDays(-10)
    }
    $planU = Get-PrunePlan $tmp2 3 2 '2026.10.29-r9'
    Check 'unparseable version is never deleted' ((($planU.Keep | ForEach-Object { $_.Name }) -join ',') -match 'noversion')
    Check 'renamed copy (1) is never deleted' ((($planU.Keep | ForEach-Object { $_.Name }) -join ',') -match '\(1\)')

    # C1 回归：比已装旧的包里，至少留最近 1 个作回滚点。
    $tmp3 = Join-Path $tmp 'rollback-point'
    New-Item -ItemType Directory -Path $tmp3 | Out-Null
    foreach ($s in @(@{ n = 'PublishCenter-update-2026.10.29-r9.zip'; d = 0 },
                     @{ n = 'PublishCenter-update-2026.10.28-r2.zip'; d = 4 },
                     @{ n = 'PublishCenter-update-2026.10.27-r2.zip'; d = 6 },
                     @{ n = 'PublishCenter-update-2026.10.26-r2.zip'; d = 8 })) {
      $p = Join-Path $tmp3 $s.n
      [IO.File]::WriteAllText($p, 'x')
      (Get-Item -LiteralPath $p).LastWriteTime = $now.AddDays(-1 * $s.d)
    }
    $planR = Get-PrunePlan $tmp3 1 2 '2026.10.29-r9'
    $rbKept = @($planR.Keep | Where-Object { (Compare-WbVersion (Get-PackageVersion $_) '2026.10.29-r9') -lt 0 })
    Check 'keeps exactly one rollback package older than installed' ($rbKept.Count -eq 1)
    Check 'rollback package is the newest older one' ($rbKept[0].Name -eq 'PublishCenter-update-2026.10.28-r2.zip')

    # InstalledVersion 读不到时保守保留 7 天内的一切（8 天前那个仍可清）。
    $planI = Get-PrunePlan $tmp3 1 2 ''
    Check 'unknown installed keeps recent packages' ($planI.Delete.Count -eq 1 -and $planI.Delete[0].Name -eq 'PublishCenter-update-2026.10.26-r2.zip')

    # 用已装版本跑真删：保留最新 3 + 1 个回滚点（10.27-r11），删更旧的 2 个。
    Invoke-Prune $tmp 3 2 '2026.10.29-r9' $true | Out-Null
    Check 'apply keeps 3 newest + 1 rollback point' ((Get-ChildItem -LiteralPath $tmp -Filter *.zip).Count -eq 4)
    $left = (Get-ChildItem -LiteralPath $tmp -Filter *.zip | Sort-Object LastWriteTime -Descending | ForEach-Object { $_.Name }) -join ','
    Check 'survivors are newest three + rollback' ($left -eq 'PublishCenter-update-2026.10.29-r9.zip,PublishCenter-update-2026.10.29-r8.zip,PublishCenter-update-2026.10.28-r48.zip,PublishCenter-update-2026.10.27-r11.zip')
    Write-Host ("selftest {0}" -f $(if ($script:ok) { 'PASS' } else { 'FAIL' }))
    return $(if ($script:ok) { 0 } else { 1 })
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if ($Selftest) { exit (Invoke-Selftest) }
if (-not $Dir) { Write-Host 'usage: prune_update_packages.ps1 -Dir <package dir> [-Keep 3] [-MinAgeDays 2] [-Apply] [-Selftest]'; exit 2 }
if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { Write-Host ("[x] not a folder: {0}" -f $Dir); exit 2 }
if (-not $InstalledVersion) {
  # 1029：不假设 -Dir 的父目录就是工作空间根（客户机包目录可能是 <ws>\发布更新包，
  # 也可能是自定义 -PkgDir）。向上找 4 层里的 publish-pipeline\VERSION.json。
  $InstalledVersion = Get-InstalledVersionFromTree $Dir
  if (-not $InstalledVersion) {
    Write-Host '[prune] WARN installed version not found; keeping every package younger than 7 days and all unparseable versions'
  }
}
exit (Invoke-Prune $Dir $Keep $MinAgeDays $InstalledVersion ([bool]$Apply))
