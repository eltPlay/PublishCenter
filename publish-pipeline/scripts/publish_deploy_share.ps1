# publish_deploy_share.ps1 -- COMPANY side of the daily downlink channel (0928 design).
#
# WHAT IT DOES
#   Publishes the current incremental update package and the newest OpenCode CLI
#   build into the SMB share that customer machines pull from:
#     <ShareRoot>\updates\PublishCenter-update-<ver>.zip   (+ LATEST.txt marker)
#     <ShareRoot>\cli\<ver>\opencode-cli.exe               (version dirs, launcher
#                                                           picks the highest one)
#   Idempotent: same-name files already on the share are skipped. Keeps the last
#   3 update zips on the share and prunes older ones.
#
# WHY THIS EXISTS
#   Customer machines are unattended. Code/rules/experience learned on the company
#   machine must reach them WITHOUT anyone dragging zips by hand, and the client
#   must never invent its own rules -- the authoritative copy of every rule lives
#   here, flows down as an update package, and flows back as FACTS only (git
#   backup + alert copies). See the deployment plan doc (0928) section 9.
#
# USAGE (from anywhere)
#   powershell -NoProfile -ExecutionPolicy Bypass -File publish_deploy_share.ps1
#   -ShareRoot D:/path/to/ops-share\deploy         default; the shared folder on THIS machine
#   -CliRoot   D:\OpenCode\electron-userdata\cli   where the desktop app drops new CLI builds
#              NOTE 2026-10-17: OpenCode was uninstalled from THIS box (see 规范/发布管线运维.md
#              "1017 本机形态变更"). The default root no longer exists, so step [2] prints "skipped".
#              OpenChamber ships its own bundled CLI at D:\OpenChamber\App\resources\opencode-cli\
#              (OpenCode 2.0.29) - passing -CliRoot there changes what customer machines receive,
#              so it is a deliberate release decision, not a path fix; ask before doing it.
#
# NOTES
#   - Run it at the end of any round that bumped VERSION.json (after
#     make_update_package.py produced the new zip in 发布更新包/).
#   - The share root is machine-level infrastructure (like the E: migration
#     folder), NOT a workspace path, so the default here is fine and overridable.
param(
  [string]$ShareRoot = 'D:/path/to/ops-share\deploy',
  [string]$CliRoot   = 'D:\OpenCode\electron-userdata\cli',
  [int]$KeepUpdates  = 3,
  # 1207：release_pipeline.py 用显式包＋版本发布，并在 -PackageOnly 时只做「出包发布+LATEST」，
  # 不碰 CLI/specs/rules 三条旁路（旁路失败不应把已完成的发版整体回退）。
  [string]$PackagePath = '',
  [string]$Version = '',
  [switch]$PackageOnly,
  [switch]$SkipWorkspaceVersionGate
)
$ErrorActionPreference = 'Stop'
$ProgressPreference   = 'SilentlyContinue'

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$pkgDir   = Join-Path $root '发布更新包'
# 1026: VERSION.json lives under publish-pipeline/ (the root copy never existed here, so the
# stale-package gate below silently ran with $wsVer = $null and never refused anything).
$verJson  = Join-Path $root 'publish-pipeline\VERSION.json'
$updShare = Join-Path $ShareRoot 'updates'
$cliShare = Join-Path $ShareRoot 'cli'
foreach ($d in $updShare, $cliShare) { if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force $d | Out-Null } }

# workspace version (used by the stale-package gate below and by section [5])
$wsVer = $null
if (Test-Path $verJson) {
  $m = (Get-Content $verJson -Raw -Encoding UTF8 | Select-String -Pattern '"version"\s*:\s*"([^"]+)"')
  if ($m) { $wsVer = $m.Matches[0].Groups[1].Value }
}
function Get-PkgVerKey([string]$v) {
  # 1208 两代版本号：现行 '<YYYY.MM.DD>.<N>' / 旧 '<YYYY.MM.DD>-r<N>'。
  # 返回 5 元组 key：现行 (1,0,0,0,N)，旧 (0,Y,M,D,N)。现行恒大于旧；无法解析返回 $null。
  $s = ([string]$v).Trim()
  $m = [regex]::Match($s, '^(\d{4})\.(\d{2})\.(\d{2})\.(\d{4,})$')
  if ($m.Success) { return @(1, 0, 0, 0, [int64]$m.Groups[4].Value) }
  $m = [regex]::Match($s, '^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$')
  if ($m.Success) {
    return @(0, [int]$m.Groups[1].Value, [int]$m.Groups[2].Value,
             [int]$m.Groups[3].Value, [int]$m.Groups[4].Value)
  }
  return $null
}
function Compare-PkgVer([string]$a, [string]$b) {
  # -1/0/1，或 $null（任一侧不可解析 → 调用方跳过该闸）。
  $ka = Get-PkgVerKey $a
  $kb = Get-PkgVerKey $b
  if ($null -eq $ka -or $null -eq $kb) { return $null }
  for ($i = 0; $i -lt 5; $i++) {
    if ($ka[$i] -lt $kb[$i]) { return -1 }
    if ($ka[$i] -gt $kb[$i]) { return 1 }
  }
  return 0
}

# 1) update packages: publish the requested package (release path) or the newest zip (legacy path).
$latestPath = Join-Path $updShare 'LATEST.txt'
$oldLatestExists = Test-Path -LiteralPath $latestPath
$oldLatest = if ($oldLatestExists) { (Get-Content -LiteralPath $latestPath -Raw).Trim() } else { $null }
$explicitPkg = ($PackagePath -ne '')
$zips = @()
if ($explicitPkg) {
  if (-not (Test-Path -LiteralPath $PackagePath)) {
    Write-Host ("[1] REFUSED: package not found: {0}" -f $PackagePath); exit 1
  }
  $zips = @(Get-Item -LiteralPath $PackagePath)
} else {
  $zips = @(Get-ChildItem $pkgDir -Filter 'PublishCenter-update-*.zip' -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending)
}
if ($zips.Count -eq 0) {
  Write-Host '[1] no update zip in 发布更新包/ -- run make_update_package.py first'
  if ($PackageOnly) { exit 1 }
} else {
  $newest = $zips[0]
  # GATE (0928): refuse to publish a zip OLDER than the workspace version. The last
  # zip in 发布更新包/ was 2026.09.07 while VERSION.json was already 09.28-r19 --
  # pushing that stale package down would DOWNGRADE every customer machine on its
  # next pull, silently reverting platform adapters and taskbooks.
  $ver = if ($Version) { $Version.Trim() } else { $newest.Name -replace '^PublishCenter-update-' -replace '\.zip$' }
  if ($ver -notmatch '^\d{4}\.\d{2}\.\d{2}(?:\.\d{4,}|-r\d+)$') {
    Write-Host ("[1] REFUSED: version {0} is not <YYYY.MM.DD>.<N> or <YYYY.MM.DD>-r<N>" -f $ver); exit 1
  }
  $dest = Join-Path $updShare ("PublishCenter-update-{0}.zip" -f $ver)
  if ($explicitPkg -and (Test-Path -LiteralPath $dest)) {
    Write-Host ("[1] REFUSED: version {0} already exists on share: {1} (same version = same content, never overwrite)" -f $ver, $dest)
    exit 1
  }
  # Anti-downgrade against what customers actually read: LATEST.txt on the share.
  if ($oldLatest) {
    $cmpLatest = Compare-PkgVer $ver $oldLatest
    if ($null -ne $cmpLatest -and $cmpLatest -lt 0) {
      Write-Host ("[1] REFUSED: {0} is older than share LATEST {1} -- refusing to downgrade" -f $ver, $oldLatest)
      exit 1
    }
  }
  $skipPublish = $false
  if ((-not $explicitPkg) -or (-not $SkipWorkspaceVersionGate)) {
    $gt = if ($wsVer) { Compare-PkgVer $ver $wsVer } else { $null }
    if ($null -ne $gt -and $gt -lt 0) {
      Write-Host ("[1] REFUSED: local zip {0} is older than workspace VERSION.json {1} -- run make_update_package.py first" -f $ver, $wsVer)
      if ($explicitPkg) { exit 1 }
      $skipPublish = $true
    }
  }
  if (-not $skipPublish) {
    # 1207 atomic publish: copy to temp -> move -> write LATEST atomically -> verify.
    # Any failure restores the previous LATEST and removes the newly copied zip.
    $tmp = $dest + '.tmp-' + $PID
    $destBackup = $null
    $moved = $false
    try {
      Copy-Item -LiteralPath $newest.FullName -Destination $tmp -Force
      if (Test-Path -LiteralPath $dest) {
        $destBackup = $dest + '.bak-' + $PID
        Copy-Item -LiteralPath $dest -Destination $destBackup -Force
      }
      Move-Item -LiteralPath $tmp -Destination $dest -Force
      $moved = $true
      $ltmp = $latestPath + '.tmp-' + $PID
      Set-Content -Path $ltmp -Value $ver -Encoding ascii
      Move-Item -LiteralPath $ltmp -Destination $latestPath -Force
      $check = (Get-Content -LiteralPath $latestPath -Raw).Trim()
      if ($check -ne $ver) { throw ("LATEST verification failed: {0} != {1}" -f $check, $ver) }
    } catch {
      Write-Host ("[1] FAILED: {0} -- rolling back" -f $_.Exception.Message)
      if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
      if ($moved -and $destBackup -and (Test-Path -LiteralPath $destBackup)) {
        Move-Item -LiteralPath $destBackup -Destination $dest -Force
      } elseif ($moved -and (Test-Path -LiteralPath $dest)) {
        Remove-Item -LiteralPath $dest -Force
      }
      if ($oldLatestExists) {
        Set-Content -Path $latestPath -Value $oldLatest -Encoding ascii
      } elseif (Test-Path -LiteralPath $latestPath) {
        Remove-Item -LiteralPath $latestPath -Force
      }
      if ($destBackup -and (Test-Path -LiteralPath $destBackup)) { Remove-Item -LiteralPath $destBackup -Force }
      exit 1
    }
    if ($destBackup -and (Test-Path -LiteralPath $destBackup)) { Remove-Item -LiteralPath $destBackup -Force }
    # prune to the newest K on the share
    $onShare = @(Get-ChildItem $updShare -Filter 'PublishCenter-update-*.zip' |
                 Sort-Object LastWriteTime -Descending)
    $onShare | Select-Object -Skip $KeepUpdates | Remove-Item -Force
    Write-Host ("[1] update {0} published (share keeps {1} newest; LATEST verified)" -f $ver, [math]::Min($KeepUpdates, $onShare.Count))
  }
}
if ($PackageOnly) { Write-Host 'DONE publish_deploy_share (package-only)'; exit 0 }

# 2) OpenCode CLI: highest version dir wins, new dir per version (never
#    overwrite a running exe -- customers hold the old one until they relaunch)
if (Test-Path $CliRoot) {
  $cliVer = Get-ChildItem $CliRoot -Directory |
            Where-Object { Test-Path (Join-Path $_.FullName 'opencode-cli.exe') } |
            Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
  if ($cliVer) {
    $dstDir = Join-Path $cliShare $cliVer.Name
    $dst    = Join-Path $dstDir 'opencode-cli.exe'
    if (Test-Path $dst) {
      Write-Host ("[2] cli {0} already on share" -f $cliVer.Name)
    } else {
      New-Item -ItemType Directory -Force $dstDir | Out-Null
      Copy-Item (Join-Path $cliVer.FullName 'opencode-cli.exe') $dst -Force
      Write-Host ("[2] cli {0} published to share (196 MB copy)" -f $cliVer.Name)
    }
    # 0929 HTTP channel: customers discover the newest cli via this marker instead of
    # directory listing (the HTTP server serves files, it does not list dirs).
    Set-Content -Path (Join-Path $cliShare 'LATEST.txt') -Value $cliVer.Name -Encoding ascii
  }
} else { Write-Host "[2] cli root not found: $CliRoot (skipped)" }

# 3) specs layer: AGENTS.md + 规范/*.md (+ daily content layer).
#    ONE writer for both paths: publish_specs.ps1. The daily run publishes the WORKING TREE
#    with -IncludeContent; release_pipeline.py calls the same script with -SourceRoot <tag>
#    -Version <release version> (no content layer), so the share's specs manifest can never
#    stay on last week's content while the package moves on.
# === SPECS-LANE-BEGIN ===
# 1102 D3: one file, ONE lane. publish_specs.ps1 reads rules-bundle.json and skips every
# entry already owned by the 04:20 rules lane; an unreadable roster is REFUSED, not treated
# as empty. The actual skip/collision logic lives in that script (single home).
$specsScript = Join-Path $PSScriptRoot 'publish_specs.ps1'
if (-not (Test-Path -LiteralPath $specsScript)) {
  Write-Host ("[REFUSED] specs publisher missing: {0}" -f $specsScript)
  exit 1
}
& powershell -NoProfile -ExecutionPolicy Bypass -File $specsScript -ShareRoot $ShareRoot -IncludeContent
$specsRc = $LASTEXITCODE
if ($specsRc) {
  Write-Host ("[4] REFUSED: specs lane exit={0} -- fix publish_specs.ps1/specs-bundle.json" -f $specsRc)
  exit $specsRc
}
# === SPECS-LANE-END ===

# 5) current workspace version marker for quick human checks
if ($wsVer) { Write-Host ("[5] workspace VERSION: {0}" -f $wsVer) }

# 6) rules fast lane (1102): <ShareRoot>\rules\manifest.json + files\, pulled by the
#    customer's PublishCenter-RulesPull-Daily task (legacy WorkBuddy-RulesPull-Daily) at
#    04:20 -- before the 04:30 class. The roster lives in publish-pipeline/rules-bundle.json.
#    1208: geo-1008 retired (配图三类不再发到客户机) -- this step refreshes ONLY the rules
#    lane. hotfix_publish.ps1 is now a manual push wrapper over the same lane and is not
#    called here; the retired geo bundle is never rebuilt.
$rulesScript  = Join-Path $PSScriptRoot 'publish_rules.ps1'
if (Test-Path $rulesScript) {
  # PS 5.1: with $ErrorActionPreference='Stop' (set at the top of this script) ANY line the
  # child writes to stderr becomes a terminating error once redirected with 2>&1 -- a
  # warning would be misread as "the lane crashed". Drop to Continue for the call.
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    # -NoPush does not exist here: this is the share rebuild; customers pull at 04:20.
    $rOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $rulesScript -ShareRoot $ShareRoot 2>&1
    $rRc = $LASTEXITCODE
    $rOut | ForEach-Object { Write-Host ("     " + $_) }
  } catch {
    $rRc = 1
    Write-Host ('     unexpected: ' + $_.Exception.Message)
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($rRc) { Write-Host ("[6] REFUSED: rules lane exit={0} -- fix the roster and re-run" -f $rRc); exit 1 }
} else { Write-Host "[6] rules publisher missing (skipped)" }
Write-Host 'DONE publish_deploy_share'
