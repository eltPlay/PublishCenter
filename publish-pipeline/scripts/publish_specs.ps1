# publish_specs.ps1 -- COMPANY side of the "specs lane" (1208: one writer for release + daily).
#
# WHY THIS EXISTS
#   AGENTS.md + 规范/*.md are the general rule books. They used to be published only by the
#   daily publish_deploy_share.ps1 run from the WORKING TREE, so a release could ship a new
#   package while the share's specs/manifest.txt stayed at last week's content -- two customer
#   machines (示例企业D r9, 示例企业A) then reported 12 rule files that matched the package but not the
#   share. release_pipeline.py now exports the same tag for specs and calls this script with
#   -SourceRoot <tag snapshot> -Version <release version>.
#
# ONE FILE, ONE LANE
#   Anything already in publish-pipeline/rules-bundle.json belongs to the rules lane (04:20)
#   and is skipped here. Reversed, the 05:40 specs hash would revert a 04:20 rule fix.
#
# MANIFEST FORMAT (txt stays txt: old customer pullers already parse it line by line)
#   line 1 : # specs-manifest version=<YYYY.MM.DD-rN | YYYY.MM.DD.NNNN> builtAt=<iso> sourceRef=<ref> files=<n>
#   then   : <rel>|<sha256>|<bytes>          (same shape as the 1102 specs manifest)
#   Old parsers split on '|' and try to download a file named after the header; it 404s and
#   nothing is written. The new customer side reads the header first and gates on version.
#
# USAGE (company machine)
#   powershell -NoProfile -ExecutionPolicy Bypass -File publish_specs.ps1
#   ... -ShareRoot D:/path/to/ops-share\deploy
#   ... -SourceRoot <tag export> -Version <release version> -SourceRef <tag>   (release path)
#   ... -IncludeContent                                                       (daily path)
#
# EXIT CODES: 0 ok / 1 refused (bad config, missing file, leaf collision, rules-lane clash)
param(
  [string]$ShareRoot  = 'D:/path/to/ops-share\deploy',
  [string]$SourceRoot = '',
  [string]$Version    = '',
  [string]$SourceRef  = '',
  [switch]$IncludeContent
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

$root    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$srcRoot = if ($SourceRoot) { (Resolve-Path -LiteralPath $SourceRoot).Path } else { $root }
$cfgPath = Join-Path $srcRoot 'publish-pipeline\specs-bundle.json'
$outDir  = Join-Path $ShareRoot 'specs'

if (-not (Test-Path -LiteralPath $cfgPath)) { Write-Host "[x] specs-bundle.json missing: $cfgPath"; exit 1 }
try { $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json }
catch { Write-Host ("[x] specs-bundle.json unreadable: {0}" -f $cfgPath); exit 1 }

$includes = @($cfg.include | ForEach-Object { [string]$_ })
if ($includes.Count -eq 0) { Write-Host '[x] REFUSED: specs-bundle.json lists no include patterns'; exit 1 }
$minFiles = [int]$cfg.minFiles
if (-not $minFiles) { $minFiles = 1 }

# 1102 D3 one-file-one-lane: the rules roster wins; specs must skip its entries explicitly.
$rulesRels = @()
$rulesRelCfg = [string]$cfg.excludeRoster
if ($rulesRelCfg) {
  $rulesCfgPath = Join-Path $srcRoot ($rulesRelCfg -replace '/', '\')
  if (-not (Test-Path -LiteralPath $rulesCfgPath)) {
    Write-Host ("[x] REFUSED: rules roster missing, cannot decide which files belong to the rules lane: {0}" -f $rulesCfgPath)
    exit 1
  }
  try { $rulesCfg = Get-Content -LiteralPath $rulesCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json }
  catch { Write-Host ("[x] REFUSED: rules roster unreadable: {0}" -f $rulesCfgPath); exit 1 }
  $rulesRels = @($rulesCfg.files | ForEach-Object { ([string]$_ -replace '\\', '/') })
  if ($rulesRels.Count -eq 0) {
    Write-Host ("[x] REFUSED: rules roster lists 0 files (refusing to guess): {0}" -f $rulesCfgPath)
    exit 1
  }
}

$rootFull = [IO.Path]::GetFullPath($srcRoot).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
function RelOf([string]$full) {
  $f = [IO.Path]::GetFullPath($full)
  if ($f.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) {
    return ($f.Substring($rootFull.Length) -replace '\\', '/')
  }
  return $null
}

$selected = [ordered]@{}   # rel -> full path
$skipped  = @()
foreach ($pat in $includes) {
  $hits = @(Get-ChildItem -Path (Join-Path $srcRoot $pat) -File -ErrorAction SilentlyContinue)
  foreach ($h in $hits) {
    $rel = RelOf $h.FullName
    if (-not $rel) { continue }
    if ($rulesRels -contains $rel) { if ($skipped -notcontains $rel) { $skipped += $rel }; continue }
    $selected[$rel] = $h.FullName
  }
}

# Content layer is a daily-only concern: it is 示例企业D-specific and must not enter a release
# snapshot (the tag has the rule books, not every customer's knowledge base).
if ($IncludeContent) {
  $patterns = @($cfg.contentPatterns | ForEach-Object { [string]$_ })
  $missing = @()
  foreach ($pat in $patterns) {
    $hits = @(Get-ChildItem -Path (Join-Path $srcRoot $pat) -File -ErrorAction SilentlyContinue) |
            Sort-Object LastWriteTime
    if ($hits.Count -eq 0) { $missing += $pat; continue }
    $f = $hits[-1]
    $rel = RelOf $f.FullName
    if (-not $rel) { continue }
    if ($rulesRels -contains $rel) {
      Write-Host ("[x] REFUSED: rules roster also lists content-layer file (one file, one lane): {0}" -f $rel)
      exit 1
    }
    $selected[$rel] = $f.FullName
  }
  if ($missing.Count -gt 0) {
    Write-Host '[x] REFUSED: content layer missing (not skipped):'
    foreach ($m in $missing) { Write-Host ("      - {0}" -f $m) }
    exit 1
  }
}

if ($selected.Count -eq 0) { Write-Host '[x] REFUSED: specs file set is empty'; exit 1 }
if ($selected.Count -lt $minFiles) {
  Write-Host ("[x] REFUSED: specs roster has {0} file(s) < minFiles={1} -- refusing to publish a shrunken rule set" -f $selected.Count, $minFiles)
  foreach ($k in $selected.Keys) { Write-Host ("      - {0}" -f $k) }
  exit 1
}

# Flat share layout (one file per leaf) is what /dl/specs/<leaf> serves. Two rels with the
# same leaf would overwrite each other silently; refuse instead.
$leafOwner = @{}
foreach ($rel in $selected.Keys) {
  $leaf = Split-Path $rel -Leaf
  $lk = $leaf.ToLowerInvariant()
  if ($leafOwner.ContainsKey($lk) -and $leafOwner[$lk] -ne $rel) {
    Write-Host ("[x] REFUSED: two specs files share leaf '{0}': {1} vs {2}" -f $leaf, $leafOwner[$lk], $rel)
    exit 1
  }
  $leafOwner[$lk] = $rel
}

$ver = $Version.Trim()
if (-not $ver) {
  $verJson = Join-Path $srcRoot 'publish-pipeline\VERSION.json'
  if (Test-Path -LiteralPath $verJson) {
    $m = (Get-Content $verJson -Raw -Encoding UTF8 | Select-String -Pattern '"version"\s*:\s*"([^"]+)"')
    if ($m) { $ver = $m.Matches[0].Groups[1].Value }
  }
}
if ($ver -notmatch '^\d{4}\.\d{2}\.\d{2}(-r\d+|\.\d{4,})$') {
  Write-Host ("[x] REFUSED: cannot determine a release version (got '{0}'; pass -Version)" -f $ver)
  exit 1
}

New-Item -ItemType Directory -Force $outDir | Out-Null
$entries = @()
foreach ($rel in $selected.Keys) {
  $src = $selected[$rel]
  $leaf = Split-Path $rel -Leaf
  $dst = Join-Path $outDir $leaf
  Copy-Item -LiteralPath $src -Destination $dst -Force
  $h = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLower()
  $entries += ('{0}|{1}|{2}' -f $rel, $h, (Get-Item -LiteralPath $dst).Length)
}

$builtAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
$header = '# specs-manifest version={0} builtAt={1} sourceRef={2} files={3}' -f `
  $ver, $builtAt, $(if ($SourceRef) { $SourceRef } else { $srcRoot }), $entries.Count
$manifest = @($header) + $entries
$tmp = Join-Path $outDir 'manifest.txt.tmp'
[IO.File]::WriteAllText($tmp, (($manifest -join "`r`n") + "`r`n"), [Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $tmp -Destination (Join-Path $outDir 'manifest.txt') -Force

Write-Host ("[specs] {0} files -> {1} (version={2}{3})" -f `
  $entries.Count, $outDir, $ver, $(if ($IncludeContent) { '，含内容层' } else { '' }))
foreach ($e in $entries) { Write-Host ("      {0}" -f ($e -split '\|')[0]) }
if ($skipped.Count -gt 0) {
  Write-Host ("[specs] rules 车道跳过 {0} 件：{1}" -f $skipped.Count, ($skipped -join '、'))
}
exit 0
