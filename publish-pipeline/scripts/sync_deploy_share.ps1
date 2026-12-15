# sync_deploy_share.ps1 -- CUSTOMER side of the daily downlink channel (0928 design;
# 0929 transport switched SMB -> HTTP: the customer VLAN ACL blocks 445, high TCP ports pass).
#
# WHAT IT DOES
#   Pulls from the company HTTP channel (deploy_http_server.js on port 8443) into THIS machine:
#     updates\PublishCenter-update-<ver>.zip -> workspace\发布更新包\
#     cli\<ver>\opencode-cli.exe            -> D:\OpenCodeCli\<ver>\ + launcher
#     specs (规范册 + AGENTS.md)            -> overwritten when SHA256 differs (backup kept)
#   Modes:
#     default          PULL ONLY (stage). Safe to run every day via scheduler.
#     -Apply           pull, then apply the newest staged package that has been on
#                      this disk >= -MinStageHours (default 20h): stop 9876 -> run
#                      apply_update_package.py -> restart 9876. The shelf gate is
#                      what keeps "the customer is not the test mouse": the company
#                      machine sees a change about a day before the customer does.
#     -ApplyOnly       skip pull/CLI/specs and run ONLY the apply gate above. The
#                      daily 04:00 task PublishCenter-ShareSync-ApplyDaily（旧名 WorkBuddy-ShareSync-ApplyDaily） uses this;
#                      together with the 05:40 pull it gives a rolling ~1-day lag
#                      instead of waiting for the next Monday.
#     -Query           read-only: print which staged package would be applied (or why
#                      not), then exit 0. Never stops 9876, never applies. Also the
#                      only mode allowed to run on the COMPANY machine (fixtures).
#   -MinStageHours 0 = emergency same-hour apply (manual use only).
#
# USAGE (customer machine; token file must exist, see deploy manual phase 1)
#   powershell -NoProfile -ExecutionPolicy Bypass -File sync_deploy_share.ps1
#   powershell ... -File sync_deploy_share.ps1 -Apply
#
# RULE AUTHORITY (why there is no "push customer changes up" here)
#   Every rule/spec copy on this machine is OVERWRITTEN by downlink packages;
#   the customer machine never hand-edits specs. Facts flow up via wb_up.ps1
#   (git bundle + alert log, step 9 of the taskbook). One subject, one body of text.
param(
  [string]$BaseUrl      = 'http://203.0.113.10:8443',
  [string]$TokenFile    = 'D:\wbops\channel-token.txt',
  [string]$MachineTokenFile = 'D:\wbops\machine-token.txt',
  [string]$CliLocalRoot = 'D:\OpenCodeCli',
  [switch]$Apply,
  [switch]$ApplyOnly,
  [switch]$Query,
  [int]$MinStageHours = 20,
  [string]$PkgDir   = ''
)
# 1026: run the real work under the portable PowerShell 7 when it is installed.
# The task stays registered with powershell.exe (5.1) ON PURPOSE: changing any field of a
# password-logon task forces the scheduler to ask for the plaintext admin password, which
# must never travel the queue channel. This stub re-execs once; the child (major >= 7)
# skips it. No pwsh7 on disk -> the whole script keeps running on 5.1 exactly as before.
if ($PSVersionTable.PSVersion.Major -lt 7) {
  $pwsh7 = Join-Path $PSScriptRoot '..\..\runtime\pwsh7\pwsh.exe'
  if (Test-Path -LiteralPath $pwsh7) {
    Write-Host '[engine] PS 5.1 launcher - re-exec under portable pwsh7'
    # 1026 field trap: $args only carries UNBOUND arguments -- every declared parameter
    # (-Apply / -ApplyOnly / -Query / ...) is bound by param() and NEVER reached the child,
    # so the Monday apply silently degraded to pull-only (task result 0, wsVer frozen).
    # Forward exactly what the caller passed.
    $fwd = @{}
    foreach ($k in $PSBoundParameters.Keys) { $fwd[$k] = $PSBoundParameters[$k] }
    & $pwsh7 -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath @fwd
    $rc = $LASTEXITCODE
    if ($null -eq $rc) { $rc = 4 }
    exit $rc
  }
  Write-Host '[engine] portable pwsh7 not found - continuing on PS 5.1'
} else {
  Write-Host ('[engine] running under PowerShell ' + $PSVersionTable.PSVersion.ToString())
}
$ErrorActionPreference = 'Stop'
$ProgressPreference   = 'SilentlyContinue'

# 0929 guard (self-inflicted on company machine during HTTP rewrite -- old share copy
# overwrote the authoritative 规范 entry, recovered from specs-backup): this script is
# CUSTOMER-side only. The company machine IS the spec authority; running sync here would
# silently replace masters with whatever stale copy is on the share.
# 1026: -ApplyOnly -Query is read-only (no HTTP, no 9876, no writes) -> it may run on the
# company machine against a temp -PkgDir for gate fixtures. Every other mode still refuses.
if (-not ($ApplyOnly -and $Query) -and (Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' })) {
  Write-Host '[x] PublishCenter-DeployHttp (legacy WorkBuddy-DeployHttp) task found: this is the COMPANY machine (spec authority).'
  Write-Host '    sync_deploy_share.ps1 is customer-side only -- refusing (would pull stale specs over masters).'
  exit 3
}

$root   = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$pkgDir = if ($PkgDir) { $PkgDir } else { Join-Path $root '发布更新包' }
if (-not (Test-Path $pkgDir)) { New-Item -ItemType Directory -Force $pkgDir | Out-Null }

# ---- 1026: shelf-gated apply -------------------------------------------------------------
# WHY: before this, the customer applied whatever the channel had pushed minutes earlier (the
# Monday 05:45 apply ran 5 minutes after the 05:40 pull), so "the company proves a change for a
# day" held only by luck; and a package published after Monday 05:45 waited a full week.
# Now the apply window is every day 04:00 (PublishCenter-ShareSync-ApplyDaily（旧名 WorkBuddy-ShareSync-ApplyDaily）, user-mode task) and it
# only takes a zip that has sat HERE for >= MinStageHours -- the shelf itself is the proof window.
function Compare-WbVersion([string]$a, [string]$b) {
  # 1208 两代版本号：现行 '<YYYY.MM.DD>.<N>' / 旧 '<YYYY.MM.DD>-r<N>'。
  # -1/0/1，或 $null（任一侧不可解析：调用方保持旧的等式判断，交给 apply 自己的闸）。
  function KeyOf([string]$v) {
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
  $ka = KeyOf $a; $kb = KeyOf $b
  if ($null -eq $ka -or $null -eq $kb) { return $null }
  for ($i = 0; $i -lt 5; $i++) {
    if ($ka[$i] -lt $kb[$i]) { return -1 }
    if ($ka[$i] -gt $kb[$i]) { return 1 }
  }
  return 0
}

function Invoke-ApplyStaged {
  $all = @(Get-ChildItem $pkgDir -Filter 'PublishCenter-update-*.zip' -ErrorAction SilentlyContinue |
           Sort-Object LastWriteTime -Descending)
  if (-not $all.Count) { Write-Host '[5] nothing staged to apply'; return 0 }
  $eligible = @($all | Where-Object { ((Get-Date) - $_.LastWriteTime).TotalHours -ge $MinStageHours })
  if (-not $eligible.Count) {
    $ageH = [math]::Round(((Get-Date) - $all[0].LastWriteTime).TotalHours, 1)
    Write-Host ("[5] gate: newest staged {0} is {1}h old (< {2}h) - waiting for a later window" -f $all[0].Name, $ageH, $MinStageHours)
    return 0
  }
  $staged = $eligible[0]
  $stagedVer = ($staged.Name -replace '^PublishCenter-update-' -replace '\.zip$')
  $wsVer = $null
  $wsVerFile = Join-Path $root 'publish-pipeline\VERSION.json'
  if (Test-Path $wsVerFile) {
    $m = (Get-Content $wsVerFile -Raw -Encoding UTF8 | Select-String -Pattern '"version"\s*:\s*"([^"]+)"')
    if ($m) { $wsVer = $m.Matches[0].Groups[1].Value }
  }
  if ($wsVer -and ($wsVer -eq $stagedVer)) {
    Write-Host ("[5] workspace already at {0} - no apply needed" -f $wsVer)
    return 0
  }
  $cmp = Compare-WbVersion $stagedVer $wsVer
  if ($null -ne $cmp -and $cmp -lt 0) {
    Write-Host ("[5] gate: staged {0} is OLDER than installed {1} - refusing to roll back" -f $stagedVer, $wsVer)
    return 0
  }
  $ageUsed = [math]::Round(((Get-Date) - $staged.LastWriteTime).TotalHours, 1)
  if ($Query) {
    Write-Host ("[5] QUERY would apply {0} (staged {1:yyyy-MM-dd HH:mm}, {2}h old); installed={3}; dir={4}" -f `
      $stagedVer, $staged.LastWriteTime, $ageUsed, $(if ($wsVer) { $wsVer } else { '?' }), $pkgDir)
    return 0
  }
  Write-Host ("[5] applying {0} (staged {1:yyyy-MM-dd HH:mm}, {2}h old; installed {3})" -f `
    $stagedVer, $staged.LastWriteTime, $ageUsed, $(if ($wsVer) { $wsVer } else { '?' }))
  # stop 9876 (task first so autostart does not resurrect it, then the listener)
  # 1103 rename: new name PublishCenter-9876-Svc, legacy WorkBuddy-PublishCenter-9876.
  $t = Get-ScheduledTask -TaskName 'PublishCenter-9876-Svc' -ErrorAction SilentlyContinue
  if (-not $t) { $t = Get-ScheduledTask -TaskName 'WorkBuddy-PublishCenter-9876' -ErrorAction SilentlyContinue }
  $tName = if ($t) { $t.TaskName } else { $null }
  if ($t) { Stop-ScheduledTask -TaskName $tName -ErrorAction SilentlyContinue }
  $conn = Get-NetTCPConnection -LocalPort 9876 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) { Stop-Process -Id $conn.OwningProcess -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2 }
  # 1012: apply 脚本自带 UTF-8 stdout 兜底，但**旧版会先落地再崩在成功提示**（GBK 控制台打 ✅ → 退码 1 →
  # fail-safe 把 9876 留着停）。这里再叠一层 PYTHONIOENCODING，保证即使跑的是没修的旧脚本也不会假失败。
  $env:PYTHONIOENCODING = 'utf-8'
  & (Join-Path $root 'runtime\python\python.exe') (Join-Path $root 'publish-pipeline\scripts\apply_update_package.py') $staged.FullName | Out-Host
  # 1012b: 先把 apply 退码存下来再走配置同步，别让后者的退码覆盖它。
  $applyExit = $LASTEXITCODE
  if ($applyExit -ne 0) { Write-Host ("[5] APPLY FAILED exit={0} - leaving 9876 stopped, alert written" -f $applyExit) }
  if ($applyExit -eq 0) {
    if ($env:USERPROFILE -match 'systemprofile') {
      Write-Host '[5] running as SYSTEM - sync_opencode_config SKIPPED (would install into systemprofile, not the desktop user)'
    } else {
      powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'publish-pipeline\scripts\sync_opencode_config.ps1') -Apply | Out-Host
      Write-Host ("[5] sync_opencode_config exit={0}" -f $LASTEXITCODE)
    }
  }
  if ($applyExit -eq 0 -and $t) { Start-ScheduledTask -TaskName $tName -ErrorAction SilentlyContinue }
  # 1208: geo-1008 retired (配图三类不再发到客户机) -- the post-apply geo hotfix re-pull
  #   (原 [5b]) is gone. The rules lane is re-pulled by the 04:20 task on the next run;
  #   apply_update_package.py no longer treats _geo-hotfix/state.json as an overlay.
  if ($applyExit -eq 0) {
    $prune = Join-Path $PSScriptRoot 'prune_update_packages.ps1'
    if (Test-Path $prune) {
      Write-Host '[6] pruning old staged packages (keep newest 3)'
      & $prune -Dir $pkgDir -Keep 3 -MinAgeDays 2 -Apply | Out-Host
    }
  }
  Write-Host ("[5] apply pass done (exit={0}); check 9876 page version badge" -f $applyExit)
  return $applyExit
}

if ($ApplyOnly) {
  $rc = Invoke-ApplyStaged
  Write-Host ("DONE sync_deploy_share mode=apply-only rc={0} pkgdir={1}" -f $rc, $pkgDir)
  exit $rc
}

$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
if (-not (Test-Path $curl)) { $curl = 'curl.exe' }
# Per-machine token wins when present; an existing empty file must fail, not fall back.
$token = $null
if (Test-Path -LiteralPath $MachineTokenFile -PathType Leaf) {
  try { $token = ([IO.File]::ReadAllText($MachineTokenFile)).Trim() }
  catch { Write-Host "[x] machine token unreadable: $MachineTokenFile"; exit 2 }
  if (-not $token) { Write-Host "[x] machine token file empty: $MachineTokenFile"; exit 2 }
} else {
  if (-not (Test-Path -LiteralPath $TokenFile)) { Write-Host "[x] token file missing: $TokenFile"; exit 2 }
  $token = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
}

# GET a channel file to disk. Returns $true on HTTP 200. -HeadOnly: try /latest-style small files.
function CurlGet([string]$path, [string]$outFile, [int]$maxTime = 600) {
  $prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  & $curl -sS -f --max-time $maxTime -H "x-wb-token: $token" -o $outFile "$BaseUrl$path" 2>&1 | Out-Null
  $rc = $LASTEXITCODE; $ErrorActionPreference = $prevEAP
  return ($rc -eq 0)
}
function CurlGetText([string]$path) {
  $prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out = & $curl -sS -f --max-time 30 -H "x-wb-token: $token" "$BaseUrl$path" 2>$null
  $rc = $LASTEXITCODE; $ErrorActionPreference = $prevEAP
  if ($rc -ne 0) { return $null }
  return ($out -join '').Trim()
}

# ---- 1) OpenCode CLI: newest share build (cli\LATEST.txt), keep version dirs, refresh launcher
$cliVer = CurlGetText '/dl/cli/LATEST.txt'
if (-not $cliVer) {
  Write-Host '[1] no cli LATEST.txt on channel - skipped'
} else {
  $local = Join-Path $CliLocalRoot $cliVer
  if (Test-Path (Join-Path $local 'opencode-cli.exe')) {
    Write-Host ("[1] cli {0} already local" -f $cliVer)
  } else {
    New-Item -ItemType Directory -Force $local | Out-Null
    if (CurlGet ("/dl/cli/{0}/opencode-cli.exe" -f $cliVer) (Join-Path $local 'opencode-cli.exe')) {
      Write-Host ("[1] cli {0} pulled to {1}" -f $cliVer, $local)
    } else {
      Write-Host ("[1] WARNING: cli {0} download failed" -f $cliVer); $cliVer = $null
    }
  }
  if ($cliVer) {
    # launcher mirrors the company design: pick highest zero-padded numeric version.
    # ASCII-only content, so it never depends on file-encoding behavior.
    $binDir = Join-Path $CliLocalRoot 'bin'
    New-Item -ItemType Directory -Force $binDir | Out-Null
    $cmd = Join-Path $binDir 'opencode.cmd'
    if (-not (Test-Path $cmd)) {
      $tplTmp = Join-Path $env:TEMP 'opencode.cmd.template'
      if (CurlGet '/dl/cli/opencode.cmd.template' $tplTmp 60) {
        $tpl = Get-Content $tplTmp -Raw
        # retarget ROOT to this machine's local cli root only
        $tpl = $tpl -replace 'set\s+"ROOT=.*?"', ('set "ROOT={0}"' -f $CliLocalRoot)
        Set-Content -Path $cmd -Value $tpl -Encoding ascii
        Write-Host ("[1] launcher written: {0}" -f $cmd)
      } else { Write-Host '[1] WARNING: no opencode.cmd.template on channel, launcher NOT written' }
    }
  }
}

# ---- 2) update package: stage the newest zip whose version is not local yet
$shareVer = CurlGetText '/latest'
$localVer = $null
if (Test-Path $pkgDir) {
  $loc = Get-ChildItem $pkgDir -Filter 'PublishCenter-update-*.zip' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($loc) { $localVer = $loc.Name -replace '^PublishCenter-update-' -replace '\.zip$' }
}
if ($shareVer) {
  if ($shareVer -ne $localVer) {
    $staged = Join-Path $pkgDir ("PublishCenter-update-{0}.zip" -f $shareVer)
    if (CurlGet ("/dl/updates/PublishCenter-update-{0}.zip" -f $shareVer) $staged) {
      Write-Host ("[2] staged update {0} (local was {1})" -f $shareVer, $localVer)
    } else {
      Write-Host ("[2] WARNING: update {0} download failed" -f $shareVer); $shareVer = $null
    }
  } else {
    Write-Host ("[2] no newer update (channel={0} local={1})" -f $shareVer, $localVer)
  }
} else { Write-Host '[2] /latest unreachable - skipped' }
# 1029: same prune rule right after staging, so a machine that rarely applies still trims
$prunePull = Join-Path $PSScriptRoot 'prune_update_packages.ps1'
if (Test-Path $prunePull) { & $prunePull -Dir $pkgDir -Keep 3 -MinAgeDays 2 -Apply | Out-Host }

# ---- 3) key rotation (0929 secrets downlink): machine-local auth.json from GET /secret/<machine>/auth.json
# MUST run as the desktop user (writes $env:USERPROFILE); a SYSTEM session would install into the
# wrong profile, so skip loudly there.
$machineFile = 'D:\wbops\machine.txt'
if (Test-Path $machineFile) {
  $machine = (Get-Content $machineFile -Raw).Trim().ToLower()
  if ($env:USERPROFILE -match 'systemprofile') {
    Write-Host '[3] running as SYSTEM - auth.json rotation SKIPPED (runs under the desktop user via scheduler)'
  } else {
    $tmp = Join-Path $env:TEMP 'wb-auth-rot.json'
    if (CurlGet "/secret/$machine/auth.json" $tmp 30) {
      $destDir = Join-Path $env:USERPROFILE '.local\share\opencode'
      $dest    = Join-Path $destDir 'auth.json'
      $newH = (Get-FileHash $tmp -Algorithm SHA256).Hash
      $oldH = if (Test-Path $dest) { (Get-FileHash $dest -Algorithm SHA256).Hash } else { '' }
      if ($newH -ne $oldH) {
        New-Item -ItemType Directory -Force $destDir | Out-Null
        if (Test-Path $dest) { Copy-Item $dest (Join-Path $destDir ("auth.json.bak-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))) }
        Copy-Item $tmp $dest -Force
        Write-Host '[3] auth.json ROTATED (old copy kept as auth.json.bak-*)'
      } else { Write-Host '[3] auth.json already current' }
    } else { Write-Host '[3] no auth.json staged on channel - skip (not an error)' }
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
  }
} else { Write-Host "[3] no $machineFile - machine unknown, key rotation skipped" }

# ---- 4) specs layer: 规范册 + AGENTS.md overwrite-when-hash-differs (with backup)
$mfile = Join-Path $env:TEMP 'wb-specs-manifest.txt'
$rootFull = [IO.Path]::GetFullPath($root).TrimEnd([char][IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
if (CurlGet '/dl/specs/manifest.txt' $mfile 60) {
  $changed = 0
  foreach ($line in (Get-Content $mfile -Encoding UTF8)) {
    if (-not $line) { continue }
    $key, $h, $size = $line -split '\|'
    # 1029 B8：manifest 的 key 来自共享位，不能直接 Join-Path——`..\..\` 会写出工作空间，
    # 旧实现还用 leaf 当落点，两个不同目录的同名文件会互相覆盖。
    if (-not $key -or $key -match '^[\\/]' -or $key -match '^[A-Za-z]:' -or (($key -split '[\\/]') -contains '..')) {
      Write-Host ("[4] REFUSED unsafe manifest key: {0}" -f $key); continue
    }
    $rel = if ($key -eq 'AGENTS.md') { 'AGENTS.md' } else { $key -replace '/', [IO.Path]::DirectorySeparatorChar }
    $localPath = [IO.Path]::GetFullPath((Join-Path $root $rel))
    if (-not $localPath.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
      Write-Host ("[4] REFUSED key outside workspace: {0}" -f $key); continue
    }
    $leaf = Split-Path $key -Leaf
    $localHash = if (Test-Path $localPath) { (Get-FileHash $localPath -Algorithm SHA256).Hash } else { '' }
    if ($localHash -ne $h) {
      if (Test-Path $localPath) {
        $bak = Join-Path $root ("临时文件\specs-backup\{0}" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
        New-Item -ItemType Directory -Force $bak | Out-Null
        Copy-Item $localPath (Join-Path $bak (Split-Path $localPath -Leaf))
      }
      New-Item -ItemType Directory -Force (Split-Path $localPath) | Out-Null
      if (CurlGet ("/dl/specs/{0}" -f [uri]::EscapeDataString($leaf)) $localPath 60) {
        if ((Get-FileHash $localPath -Algorithm SHA256).Hash -ne $h) {
          Write-Host ("[4] HASH MISMATCH after download: {0}" -f $key)
        } else { $changed++ }
      }
    }
  }
  Write-Host ("[4] specs synced, {0} file(s) updated (backups in 临时文件\specs-backup\)" -f $changed)
} else { Write-Host '[4] no specs manifest on channel - skipped' }

# ---- 5) optional apply (daily window + shelf gate; logic in Invoke-ApplyStaged)
if ($Apply) {
  # 1102: 旧写法 `$null = Invoke-ApplyStaged` 把退码丢掉，apply 失败仍打 DONE、仍退 0，
  # 计划任务 LastTaskResult=0，没人被叫醒（9876 停机、版本停在旧版也看不出来）。
  $applyRc = Invoke-ApplyStaged
  if ($applyRc -ne 0) {
    Write-Host ("[5] APPLY FAILED rc={0} — 9876 可能仍停机，版本仍是 {1}" -f $applyRc, $localVer)
    exit $applyRc
  }
}

# machine-readable marker for ops collection
Write-Host ("DONE sync_deploy_share cli={0} update_channel={1} update_local={2} apply={3}" -f `
  $(if ($cliVer) { $cliVer } else { 'none' }), $shareVer, $localVer, [bool]$Apply)
