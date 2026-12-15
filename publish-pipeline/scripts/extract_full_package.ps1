<#
.SYNOPSIS
  PublishCenter 整体迁移包 —— 防覆盖解压器（目标机用）。

.DESCRIPTION
  与「资源管理器拖拽 / Expand-Archive 直接解压」的唯一区别：
    ★ 受保护路径上，目标机【已存在】的文件一律保留（不覆盖），只补齐目标机缺的文件；
      代码 / 运行时 / 依赖照常覆盖更新。
  为什么需要它（0916 定）：直接解压会把包内同名文件盖到目标机上——本机的新版 知识库/企业配图
  会盖掉目标机自己维护的那一份；包内还带着 cookies*.json 等活配置。目标机不是空白机时，
  「解压」不该等于「回滚对方的内容」。zip 解压本身不删目标机多出来的文件，所以只有同名覆盖这一个风险面。

  受保护（目标机已有就不动）= 数据 / 内容 / 登录态 / 断点 / 凭据：
    知识库/                 企业配图/              产物库/
    .workbuddy/memory/      publish-pipeline/profiles/            publish-pipeline/auth-state/
    publish-pipeline/auth-manager/auth-state/      publish-pipeline/input/   publish-pipeline/out/
    publish-pipeline/progress.json                 publish-pipeline/example_b-batch-ledger.json
    publish-pipeline/auth-manager/enterprises.json  publish-pipeline/auth-manager/client-scope.json
    publish-pipeline/config.json                   publish-pipeline/customers/
      （通用包为空白运行企业配置；升级已有机器保留这些活配置，绝不自动删除旧名单。
        机器角色/身份登记在 auth-state/ 下，已有目录保护同时覆盖它们。）
    publish-pipeline/credentials.json              publish-pipeline/cred1.json  cred2.json
      （0916 起 credentials/cred1/cred2.json 已不进包（凭据不随分发包走），仍留在这里是因为
        已发出去的老包 V≤4 里带着它们、目标机上也可能有自己的那一份——保护规则要能兜住两种情况）
    根目录 cookies*.json / website_config.json / company_config.json / geo-topics.json（旧名 enterprises.json） /
           website_progress.json
    临时文件/ _archive/（本就不进包）            本解压器自身两个文件（防自我覆盖）
  照常覆盖（代码层）= runtime/ chrome-win64/ node_modules/ publish-pipeline 代码 / 规范/ / AGENTS.md /
    *.md / *.bat / .workbuddy/skills/ / VERSION.json

.PARAMETER Zip
  整体包 zip 路径。省略时在 脚本所在目录 → 其下 导出整体包\ → -Root 下 导出整体包\ → -Root 里找最新的
  PublishCenter-V*.zip（兼容旧的 WorkbuddyWorkSpace-V*.zip）。

.PARAMETER Root
  解压目标（工作空间根）。默认 D:/path/to/workspace（约定路径，别改；非约定路径会告警）。

.PARAMETER Force
  覆盖一切（等同旧的手工解压行为）。⚠ 会盖掉目标机已有的知识库/企业配图/登录态/断点。

.PARAMETER SkipContent
  更严格：知识库/ 企业配图/ 产物库/ 三个内容目录【整个不碰】（连缺的文件也不补）。目标机内容自成一套时用。

.PARAMETER DryRun
  只试算不落盘，打印「新建/覆盖/保留」三类数量。

.PARAMETER AllowDowngrade
  允许用旧包覆盖比它新的工作空间。默认拒绝：整体包是迁移/重装用的，拿 V36 盖已升到
  r15 的工作空间会把代码静默回滚。确实要降级时才加这个开关。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File extract_full_package.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File extract_full_package.ps1 -DryRun
  powershell -NoProfile -ExecutionPolicy Bypass -File extract_full_package.ps1 -Zip D:\导出整体包\PublishCenter-V5.zip

.NOTES
  ⚠ 本文件必须以 UTF-8 with BOM 保存：受保护清单里有中文路径字面量，PS 5.1 读无 BOM 的 UTF-8
    会按 ANSI(GBK) 解成乱码、保护规则静默失效（校验见 test_extract_full_package.py 的 BOM 断言）。
  控制台输出一律 ASCII（cmd 里中文会乱码）；中文明细写 UTF-8 报告文件，路径见运行末尾的 report 行。
#>
[CmdletBinding()]
param(
  [string]$Zip,
  [string]$Root = 'D:/path/to/workspace',
  [switch]$Force,
  [switch]$SkipContent,
  [switch]$DryRun,
  [switch]$AllowDowngrade
)

$ErrorActionPreference = 'Stop'

# 被管道/文件捕获时（WorkBuddy、自动化脚本）按 UTF-8 输出，中文才不乱码；
# 人双击运行（非重定向）时保持控制台自身代码页（cp936），中文照常显示。
# 这与 make_full_package.py / tidy_workspace.py 的 stdout reconfig 是同一考量。
try {
  if ([Console]::IsOutputRedirected) { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) }
} catch { }
$script:ts = Get-Date -Format 'yyyyMMdd-HHmmss'

# ---------- 受保护清单（相对路径，/ 分隔） ----------
# 目录级（末尾带 /）
$PROTECT_DIRS = @(
  '知识库/',
  '企业配图/',
  '产物库/',
  '.workbuddy/memory/',
  'publish-pipeline/profiles/',
  'publish-pipeline/auth-state/',
  'publish-pipeline/auth-manager/auth-state/',
  'publish-pipeline/input/',
  'publish-pipeline/out/',
  'publish-pipeline/customers/',
  '临时文件/',
  '_archive/'
)
# 文件级（精确路径）
$PROTECT_FILES = @(
  'publish-pipeline/auth-manager/enterprises.json',
  'publish-pipeline/auth-manager/client-scope.json',
  'publish-pipeline/config.json',
  'publish-pipeline/progress.json',
  'publish-pipeline/daily-run-log.json',
  'publish-pipeline/skip-days.json',
  'publish-pipeline/example_b-batch-ledger.json',
  'publish-pipeline/credentials.json',
  'publish-pipeline/cred1.json',
  'publish-pipeline/cred2.json',
  'website_config.json',
  'website_progress.json',
  'company_config.json',
  'geo-topics.json',
  'enterprises.json',
  'extract_full_package.ps1',
  '解压整体包.bat'
)
# 内容目录（-SkipContent 时整个不碰）
$CONTENT_DIRS = @('知识库/', '企业配图/', '产物库/')

function Test-Unsafe([string]$n) {
  # 路径穿越 / 绝对路径 / 盘符 —— 一律拒绝，防「解压即写系统任意位置」
  if ($n -match '^[A-Za-z]:') { return $true }
  if ($n.StartsWith('/')) { return $true }
  foreach ($seg in $n.Split('/')) { if ($seg -eq '..') { return $true } }
  return $false
}

# 1029 P0：条目名先规范化再判保护/落盘。
# 旧实现按 zip 里的**字面名**比对，`./知识库/x`、`enterprises.json.`、`client-scope.json ` 都不命中
# 受保护清单，Windows 落盘时又会去掉 `.` 段/尾点/尾空格 ⇒ 实际覆盖目标机知识库与企业清单，整体 exit 0。
$RESERVED_SEG = '^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$'
function Convert-EntryName([string]$raw) {
  $s = $raw -replace '\\', '/'
  $isDir = $s.EndsWith('/')
  if ($isDir) { $s = $s.TrimEnd('/') }
  if ([string]::IsNullOrEmpty($s)) { return @{ ok = $false; reason = 'empty name' } }
  if ($s.StartsWith('/') -or $s -match '^[A-Za-z]:') { return @{ ok = $false; reason = 'absolute path/drive' } }
  foreach ($seg in $s.Split('/')) {
    if ($seg -eq '' -or $seg -eq '.' -or $seg -eq '..') { return @{ ok = $false; reason = 'empty/./.. segment' } }
    if ($seg -match '[\x00-\x1f<>:"|?*]') { return @{ ok = $false; reason = 'control/illegal character or ADS' } }
    if ($seg -ne $seg.TrimEnd(' ', '.')) { return @{ ok = $false; reason = 'trailing dot/space (Windows silently strips it)' } }
    if ($seg -match $RESERVED_SEG) { return @{ ok = $false; reason = 'Windows reserved device name' } }
  }
  return @{ ok = $true; rel = $s; isDir = $isDir }
}

function Test-Protected([string]$n) {
  foreach ($p in $PROTECT_DIRS) { if ($n.StartsWith($p, [System.StringComparison]::OrdinalIgnoreCase)) { return $true } }
  foreach ($p in $PROTECT_FILES) { if ($n -eq $p) { return $true } }
  # 根目录 cookies*.json（GEO skills 的活登录态；只认根级，不认子目录同名）
  if ($n -notmatch '/' -and $n -like 'cookies*.json') { return $true }
  return $false
}

function Test-Content([string]$n) {
  foreach ($p in $CONTENT_DIRS) { if ($n.StartsWith($p)) { return $true } }
  return $false
}

function Find-Zip {
  $cands = New-Object System.Collections.ArrayList
  $dirs = New-Object System.Collections.ArrayList
  if ($PSScriptRoot) {
    [void]$dirs.Add($PSScriptRoot)
    [void]$dirs.Add((Join-Path $PSScriptRoot '导出整体包'))
  }
  [void]$dirs.Add((Join-Path $Root '导出整体包'))
  [void]$dirs.Add($Root)
  foreach ($d in $dirs) {
    if (Test-Path -LiteralPath $d -PathType Container) {
      foreach ($f in (Get-ChildItem -LiteralPath $d -File -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -match '^(?:WorkbuddyWorkSpace|PublishCenter)-V\d+\.zip$' })) {
        [void]$cands.Add($f)
      }
    }
  }
  if ($cands.Count -eq 0) { return $null }
  return ($cands | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
}

function Get-ZipJsonVersion([System.IO.Compression.ZipArchive]$arch, [string]$entryName) {
  $e = $arch.GetEntry($entryName)
  if (-not $e) { return $null }
  $sr = $null
  try {
    $sr = New-Object System.IO.StreamReader($e.Open(), [System.Text.Encoding]::UTF8)
    $txt = $sr.ReadToEnd()
    $obj = $txt | ConvertFrom-Json
    if ($obj -and $obj.version) { return [string]$obj.version }
  } catch { return $null } finally {
    if ($sr) { $sr.Dispose() }
  }
  return $null
}

function Get-TargetVersion([string]$rootDir) {
  $p = Join-Path $rootDir 'publish-pipeline\VERSION.json'
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  try {
    $obj = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($obj -and $obj.version) { return [string]$obj.version }
  } catch { }
  return $null
}

function Convert-ToVersionKey([string]$v) {
  if ($v -match '^(\d{4})\.(\d{2})\.(\d{2})-r(\d+)$') {
    try { return [version]('{0}.{1}.{2}.{3}' -f $matches[1], $matches[2], $matches[3], $matches[4]) } catch { return $null }
  }
  return $null
}

# ---------- 定位 zip / 目标 ----------
if (-not $Zip) { $Zip = Find-Zip }
if (-not $Zip -or -not (Test-Path -LiteralPath $Zip -PathType Leaf)) {
  Write-Host '[NG]   package zip not found.'
  Write-Host '      usage: powershell -NoProfile -ExecutionPolicy Bypass -File extract_full_package.ps1 -Zip <PublishCenter-VN.zip> [-Root D:/path/to/workspace]'
  exit 2
}
$zipFull = (Resolve-Path -LiteralPath $Zip).Path
$Root = [System.IO.Path]::GetFullPath($Root)

Write-Host ('[INFO] package : ' + $zipFull)
Write-Host ('[INFO] target  : ' + $Root)
if ($Force)       { Write-Host '[WARN] -Force: protected paths WILL be overwritten (old manual-extract behaviour)' }
if ($SkipContent) { Write-Host '[WARN] -SkipContent: 知识库/企业配图/产物库 will not be touched at all' }
if ($DryRun)      { Write-Host '[INFO] -DryRun : nothing will be written' }
if ($AllowDowngrade) { Write-Host '[WARN] -AllowDowngrade: an older package MAY overwrite a newer workspace' }
if ($Root -ne 'D:/path/to/workspace') {
  Write-Host '[WARN] non-standard workspace path: pipeline has a few hard-coded D:/path/to/workspace assumptions; expect warnings from runtime\selfcheck.js'
}

# 1029 E1：开工前预检——目标根可写、9876 是否在跑。旧实现逐文件覆盖、失败继续，
# 单文件失败就留「新旧混合态」却只报 errors N。
if (-not [System.IO.Directory]::Exists($Root)) {
  if ($DryRun) {
    Write-Host ('[NG]   target root does not exist: ' + $Root + ' (DryRun writes nothing)')
    exit 2
  }
  [void][System.IO.Directory]::CreateDirectory($Root)
}
$probe = Join-Path $Root ('.extract-write-test-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
try {
  [System.IO.File]::WriteAllText($probe, 'x')
  [System.IO.File]::Delete($probe)
} catch {
  Write-Host ('[NG]   target root is not writable: ' + $Root + '  (' + $_.Exception.Message + ')')
  exit 6
}
$svc9876 = Get-NetTCPConnection -LocalPort 9876 -State Listen -ErrorAction SilentlyContinue
if ($svc9876) {
  Write-Host '[WARN] 9876 is LISTENING: extracting replaces code files under a running server. Stop it first (or expect a restart requirement).'
}

# ---------- 解压 ----------
Add-Type -AssemblyName System.IO.Compression.FileSystem
$arch = [System.IO.Compression.ZipFile]::OpenRead($zipFull)
# 1028: an incremental update package must NOT be pulled apart here (it only patches already-deployed code;
# extracting it into a fresh root leaves a half-workspace). Marker lives inside the zip, so this cannot drift.
$isUpdatePkg = $false
foreach ($ze in $arch.Entries) { if ((($ze.FullName -replace '\\', '/') -eq 'package-kind.json')) { $isUpdatePkg = $true; break } }
if ($isUpdatePkg) {
  $arch.Dispose()
  Write-Host '[NG]   this zip is an INCREMENTAL UPDATE package, not a full migration package.'
  Write-Host '      It only patches an already-deployed workspace. Run instead:'
  Write-Host '        python publish-pipeline\scripts\apply_update_package.py <this zip>'
  Write-Host '      (see 更新说明.md inside the zip). For a new PC use PublishCenter-V<N>.zip + this script.'
  exit 3
}

# 1028: refuse to downgrade a newer workspace with an older full package. The package is for
# migration/repair, not a rollback tool; silently replacing r15 code with r1 code is the exact
# "migration looked successful but the machine went backwards" failure this check exists for.
$pkgVer = Get-ZipJsonVersion $arch 'publish-pipeline/VERSION.json'
$targetVer = Get-TargetVersion $Root
if ($pkgVer -or $targetVer) {
  Write-Host ('[INFO] package version: ' + $(if ($pkgVer) { $pkgVer } else { '(none)' }) + ' | target version: ' + $(if ($targetVer) { $targetVer } else { '(none)' }))
}
if ($pkgVer -and $targetVer -and -not $AllowDowngrade) {
  $pk = Convert-ToVersionKey $pkgVer
  $tk = Convert-ToVersionKey $targetVer
  if ($pk -and $tk -and $tk -gt $pk) {
    $arch.Dispose()
    Write-Host '[NG]   target workspace is NEWER than this package - refusing to downgrade.'
    Write-Host ('       package: ' + $pkgVer + '   target: ' + $targetVer)
    Write-Host '       Use -AllowDowngrade only if you really intend to roll the workspace back.'
    exit 4
  }
}
$SEP = [string][System.IO.Path]::DirectorySeparatorChar
$RootFull = [System.IO.Path]::GetFullPath($Root)
$RootPrefix = $RootFull.TrimEnd([char]$SEP) + $SEP

# 1029 P0：整包预检。任何条目名需要「规范化才能落到目标机」或映射到同一目标，直接判负整包——
# 不再边写边报错（那会留下新旧混合态）。
$badEntries = New-Object System.Collections.ArrayList
$seenTargets = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
foreach ($pe in $arch.Entries) {
  $praw = $pe.FullName
  if ([string]::IsNullOrWhiteSpace($praw)) { continue }
  $conv = Convert-EntryName $praw
  if (-not $conv.ok) { [void]$badEntries.Add($praw + '  ->  ' + $conv.reason); continue }
  if (-not $conv.isDir) {
    if (-not $seenTargets.Add($conv.rel)) { [void]$badEntries.Add($praw + '  ->  duplicate target: ' + $conv.rel) }
  }
}
if ($badEntries.Count -gt 0) {
  $arch.Dispose()
  Write-Host ('[NG]   package contains {0} unsafe/ambiguous entry name(s); NOTHING was written.' -f $badEntries.Count)
  Write-Host '      Refusing the whole package: an alias name (./, trailing dot/space, duplicate target)'
  Write-Host '      can silently overwrite protected paths (knowledge base / enterprises.json / config).'
  $show = [Math]::Min(20, $badEntries.Count)
  for ($i = 0; $i -lt $show; $i++) { Write-Host ('       ' + $badEntries[$i]) }
  if ($badEntries.Count -gt $show) { Write-Host ('       ... +' + ($badEntries.Count - $show) + ' more') }
  exit 5
}

# 1029 E1（部分）：开工前逐个试开将被覆盖的文件。旧实现逐文件 overwrite=true、失败只累计后继续，
# 一个只读/被独占的 index.js 就会留下「新旧混合态」。这里先探写权限，有任何一个不可写就整包不动。
$blockedTargets = New-Object System.Collections.ArrayList
foreach ($pe in $arch.Entries) {
  if ([string]::IsNullOrWhiteSpace($pe.FullName)) { continue }
  $conv = Convert-EntryName $pe.FullName
  if (-not $conv.ok -or $conv.isDir) { continue }
  $dst = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($RootFull, ($conv.rel -replace '/', $SEP)))
  if (-not [System.IO.File]::Exists($dst)) { continue }
  try {
    $fs = [System.IO.File]::Open($dst, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    $fs.Dispose()
  } catch {
    [void]$blockedTargets.Add($conv.rel + '  ->  ' + $_.Exception.Message)
  }
}
if ($blockedTargets.Count -gt 0) {
  $arch.Dispose()
  Write-Host ('[NG]   {0} target file(s) are not writable; NOTHING was written (aborting before mixed state).' -f $blockedTargets.Count)
  $show = [Math]::Min(10, $blockedTargets.Count)
  for ($i = 0; $i -lt $show; $i++) { Write-Host ('       ' + $blockedTargets[$i]) }
  Write-Host '      Close the program holding them (9876 / editor) and re-run the same package.'
  exit 7
}

# 1029 E1：事务日志——每个将被覆盖/新建的文件先留底；任一文件失败则按日志回滚，避免混合态。
$txRoot = $null
$journal = New-Object System.Collections.ArrayList
if (-not $DryRun) {
  $txRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('pc-extract-tx-' + $script:ts)
  New-Item -ItemType Directory -Force -Path $txRoot | Out-Null
}
$txSeq = 0

$nNew = 0; $nOver = 0; $nKeep = 0; $nDir = 0; $nSkipContent = 0; $nErr = 0; $nSeen = 0
$nBootstrapKept = 0
$kept = New-Object System.Collections.ArrayList
$errs = New-Object System.Collections.ArrayList
$unsafe = New-Object System.Collections.ArrayList
try {
  $total = $arch.Entries.Count
  Write-Host ('[INFO] entries : ' + $total)
  foreach ($e in $arch.Entries) {
    $n = $e.FullName -replace '\\', '/'
    if ([string]::IsNullOrWhiteSpace($n)) { continue }
    $nSeen++
    if ($nSeen % 5000 -eq 0) { Write-Host ('[INFO] ... ' + $nSeen + '/' + $total) }

    $conv = Convert-EntryName $n
    if (-not $conv.ok -or (Test-Unsafe $conv.rel)) { $nErr++; [void]$unsafe.Add($n); continue }

    $isDir = $conv.isDir
    $rel = $conv.rel
    $dst = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($RootFull, ($rel -replace '/', $SEP)))
    if (-not $dst.StartsWith($RootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
      $nErr++; [void]$unsafe.Add($n + '  ->  escapes target root'); continue
    }

    if ($SkipContent -and (Test-Content $rel)) { $nSkipContent++; continue }

    if ($isDir) {
      if (-not $DryRun) { [void][System.IO.Directory]::CreateDirectory($dst) }
      $nDir++
      continue
    }

    $exists = [System.IO.File]::Exists($dst)
    if ($exists -and -not $Force -and (Test-Protected $n)) {
      $nKeep++
      if ($kept.Count -lt 200) { [void]$kept.Add($n) }
      # 解压器/启动器自身也受保护：一边跑一边被同名改写，在 Windows 上是不必要的风险
      if ($rel -eq 'extract_full_package.ps1' -or $rel -eq '解压整体包.bat') { $nBootstrapKept++ }
      continue
    }
    if ($DryRun) { if ($exists) { $nOver++ } else { $nNew++ }; continue }

    $parent = [System.IO.Path]::GetDirectoryName($dst)
    if ($parent -and -not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
    try {
      # 1029 E1：事务日志——覆盖前先把旧文件留底；失败时统一回滚。
      if (-not $DryRun) {
        $txSeq++
        $txItem = @{ target = $dst; existed = $exists; backup = $null }
        if ($exists) {
          $bp = Join-Path $txRoot ('bak-' + $txSeq)
          Copy-Item -LiteralPath $dst -Destination $bp -Force -ErrorAction Stop
          $txItem.backup = $bp
        }
        [void]$journal.Add($txItem)
      }
      # 1029 E1：先写同目录临时件，再原子替换；任何失败都不会留下半截目标文件。
      $tmpDst = $dst + '.extract-tmp-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $tmpDst, $false)
      if ($exists) {
        # .NET Framework 不接受 backupFileName=null（报 path not legal）；给一个同目录临时备份名，替换后删掉。
        $bakDst = $dst + '.extract-bak-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
        [System.IO.File]::Replace($tmpDst, $dst, $bakDst)
        try { [System.IO.File]::Delete($bakDst) } catch {}
      }
      else { [System.IO.File]::Move($tmpDst, $dst) }
      if ($exists) { $nOver++ } else { $nNew++ }
    } catch {
      try { if ($tmpDst -and [System.IO.File]::Exists($tmpDst)) { [System.IO.File]::Delete($tmpDst) } } catch {}
      $nErr++
      if ($errs.Count -lt 50) { [void]$errs.Add($n + '  ->  ' + $_.Exception.Message) }
    }
  }
} finally {
  $arch.Dispose()
}

# 1029 E1：任一文件失败 -> 按事务日志逆序回滚已替换/新建的文件。
$rolledBack = 0
$rollbackFail = 0
if (-not $DryRun -and $nErr -gt 0 -and $journal.Count -gt 0) {
  for ($i = $journal.Count - 1; $i -ge 0; $i--) {
    $j = $journal[$i]
    try {
      if ($j.existed) {
        if ($j.backup -and [System.IO.File]::Exists($j.backup)) {
          Copy-Item -LiteralPath $j.backup -Destination $j.target -Force -ErrorAction Stop
          $rolledBack++
        } else { $rollbackFail++ }
      } else {
        if ([System.IO.File]::Exists($j.target)) { [System.IO.File]::Delete($j.target) }
        $rolledBack++
      }
    } catch {
      $rollbackFail++
      if ($errs.Count -lt 50) { [void]$errs.Add('rollback ' + $j.target + ' -> ' + $_.Exception.Message) }
    }
  }
}
if ($txRoot -and (Test-Path -LiteralPath $txRoot)) {
  Remove-Item -LiteralPath $txRoot -Recurse -Force -ErrorAction SilentlyContinue
}

# ---------- 报告（中文明细走 UTF-8 文件；控制台保持 ASCII） ----------
# 1029：-DryRun 承诺「一字节不动」——报告也不能写进目标工作空间，改落 %TEMP%。
if ($DryRun) {
  $logDir = Join-Path ([System.IO.Path]::GetTempPath()) ('publishcenter-dryrun-' + $script:ts)
} else {
  $logDir = Join-Path $Root '临时文件'
}
$report = $null
try {
  if (-not (Test-Path -LiteralPath $logDir)) { [void][System.IO.Directory]::CreateDirectory($logDir) }
  $report = Join-Path $logDir ('extract_full_package_' + $script:ts + '.log')
  $L = New-Object System.Collections.ArrayList
  [void]$L.Add('PublishCenter 整体包解压报告  ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
  [void]$L.Add('包      : ' + $zipFull)
  [void]$L.Add('目标    : ' + $Root)
  $mode = '默认（受保护路径保留目标机已有文件）'
  if ($Force) { $mode = $mode + ' + --Force（覆盖一切）' }
  if ($SkipContent) { $mode = $mode + ' + --SkipContent（内容目录整个不碰）' }
  if ($DryRun) { $mode = $mode + ' + --DryRun（试算）' }
  [void]$L.Add('模式    : ' + $mode)
  [void]$L.Add('')
  [void]$L.Add('新建文件        : ' + $nNew)
  [void]$L.Add('覆盖文件        : ' + $nOver + '   （非受保护路径：代码/运行时/依赖，属预期更新）')
  [void]$L.Add('保留目标机已有  : ' + $nKeep + '   （受保护路径，未被本包覆盖）')
  [void]$L.Add('创建目录条目    : ' + $nDir)
  [void]$L.Add('整目录跳过      : ' + $nSkipContent + '   （-SkipContent）')
  [void]$L.Add('错误            : ' + $nErr)
  if ($rolledBack -gt 0 -or $rollbackFail -gt 0) {
    [void]$L.Add('事务回滚        : ' + $rolledBack + ' 个成功, ' + $rollbackFail + ' 个失败')
  }
  if ($nBootstrapKept -gt 0) {
    [void]$L.Add('注: 包内的解压器/启动器也按「目标机已有即保留」处理（避免解压过程中改写正在运行的脚本）;')
    [void]$L.Add('    需要换成包里那版时，把 zip 根目录的 extract_full_package.ps1 与 解压整体包.bat 手工拖出来覆盖即可。')
  }
  [void]$L.Add('')
  if ($kept.Count -gt 0) {
    [void]$L.Add('== 保留（目标机已有，本包未覆盖）前 ' + $kept.Count + ' 条 ==')
    foreach ($k in $kept) { [void]$L.Add('  ' + $k) }
    [void]$L.Add('')
  }
  if ($unsafe.Count -gt 0) {
    [void]$L.Add('== 拒绝的非法条目（路径穿越/绝对路径）==')
    foreach ($u in $unsafe) { [void]$L.Add('  ' + $u) }
    [void]$L.Add('')
  }
  if ($errs.Count -gt 0) {
    [void]$L.Add('== 错误明细 ==')
    foreach ($x in $errs) { [void]$L.Add('  ' + $x) }
    [void]$L.Add('')
  }
  [void]$L.Add('下一步: 双击 ' + (Join-Path $Root '恢复环境.bat') + ' 注册 PATH 并自检；')
  [void]$L.Add('        再双击 publish-pipeline\start-auth-manager.bat 启动 9876，逐平台重新授权（登录态跨机必失效）。')
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllLines($report, $L.ToArray(), $enc)
} catch {
  Write-Host ('[WARN] report not written: ' + $_.Exception.Message)
}

# ---------- 控制台汇总（ASCII） ----------
Write-Host ''
Write-Host ('[OK]   created  : ' + $nNew)
Write-Host ('[OK]   updated  : ' + $nOver + '  (code/runtime/deps - expected)')
Write-Host ('[OK]   kept     : ' + $nKeep + '  (protected paths - target copy preserved)')
Write-Host ('[OK]   dirs     : ' + $nDir)
if ($SkipContent) { Write-Host ('[OK]   untouched: ' + $nSkipContent + '  (-SkipContent)') }
Write-Host ('[INFO] report   : ' + $report)
if ($nKeep -gt 0) {
  Write-Host '[INFO] kept examples:'
  $show = [Math]::Min(8, $kept.Count)
  for ($i = 0; $i -lt $show; $i++) { Write-Host ('       keep ' + $kept[$i]) }
  if ($kept.Count -gt $show) { Write-Host ('       ... +' + ($kept.Count - $show) + ' more, see report') }
}
if ($nErr -gt 0) {
  Write-Host ('[NG]   errors   : ' + $nErr + '  (see report)')
  if ($rolledBack -gt 0 -and $rollbackFail -eq 0) {
    Write-Host ('[NG]   rolled back {0} file(s): target is back to its pre-extract state.' -f $rolledBack)
  } else {
    Write-Host '[NG]   target is a MIXED old/new tree: do NOT start 9876. Fix the failed items or re-run the same package.'
  }
  exit 1
}
Write-Host '[OK]   done. next: run 恢复环境.bat in the workspace root.'
exit 0
