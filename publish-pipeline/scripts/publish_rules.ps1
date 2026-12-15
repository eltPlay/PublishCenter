# publish_rules.ps1 -- COMPANY side of the "rules fast lane" (1102).
#
# WHY THIS EXISTS
#   A rule change made here reaches a customer machine through the update package only
#   after TWO windows: the 05:40 pull, then the 04:10 apply on the NEXT day. A taskbook
#   or gate edited at 18:00 therefore misses tomorrow's 04:30 class. This lane publishes
#   ONLY rule/authority files to <ShareRoot>\rules\, and the customer's
#   PublishCenter-RulesPull-Daily task (legacy: WorkBuddy-RulesPull-Daily) pulls them at
#   04:20 -- before the class.
#
# WHAT IT DELIBERATELY DOES NOT CARRY
#   Platform adapters, publishers, apply/sync scripts. Those are exactly the files whose
#   breakage stops a whole batch; they keep riding the update package. This lane is
#   "text and gates", nothing else.
#   1208: geo-1008 retired (配图三类不再发到客户机). This is now the only hotfix-style
#   downlink; the old shared-file drift check against geo-1008 has been removed.
#
# The roster lives in publish-pipeline/rules-bundle.json (data, not code) so the file
# list has exactly one home and selfcheck can assert every rel exists on disk.
#
# USAGE (company machine only)
#   powershell -NoProfile -ExecutionPolicy Bypass -File publish_rules.ps1
#   -ShareRoot D:/path/to/ops-share\deploy    same share as publish_deploy_share.ps1
#   -SourceRoot <dir>                 build from a snapshot tree (release_pipeline.py exports
#                                     the tag here) instead of the working tree
#   -Version <YYYY.MM.DD-rN>          manifest version; defaults to VERSION.json under SourceRoot
#   -SourceRef <tag>                  provenance label written into the manifest
#
# 1207: release_pipeline.py calls this with -SourceRoot <tag export> -Version <release version>
# so the package and the rules manifest can never disagree about which release they belong to.
#
# Called as step [6] of publish_deploy_share.ps1, so every share publish refreshes it.
param(
  [string]$ShareRoot  = 'D:/path/to/ops-share\deploy',
  [string]$SourceRoot = '',
  [string]$Version    = '',
  [string]$SourceRef  = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

$root     = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$srcRoot  = if ($SourceRoot) { (Resolve-Path -LiteralPath $SourceRoot).Path } else { $root }
$cfgPath  = Join-Path $srcRoot 'publish-pipeline\rules-bundle.json'
$outDir   = Join-Path $ShareRoot 'rules'
$filesDir = Join-Path $outDir 'files'

if (-not (Test-Path -LiteralPath $cfgPath)) { Write-Host "[x] rules-bundle.json missing: $cfgPath"; exit 2 }
$cfg  = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$rels = @($cfg.files)
if ($rels.Count -eq 0) { Write-Host '[x] rules-bundle.json lists no files'; exit 2 }
# 名单本身被并发改动删掉一条时，下面照样"全绿发布"——这一句是防它静默缩水。
if ($cfg.minFiles -and $rels.Count -lt [int]$cfg.minFiles) {
  Write-Host ("[x] REFUSED: roster has {0} file(s) < minFiles={1} -- refusing to publish a shrunken rule set" -f $rels.Count, $cfg.minFiles)
  exit 1
}

# 1) assert EVERY rel exists BEFORE touching the share. A half-published bundle is worse
#    than none: the customer would pull a mix of fresh and stale rules and look green.
$missing = @()
foreach ($rel in $rels) {
  $src = Join-Path $srcRoot ($rel -replace '/', '\')
  if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { $missing += $rel }
}
if ($missing.Count -gt 0) {
  Write-Host '[x] REFUSED: rule file(s) listed but missing on disk:'
  foreach ($m in $missing) { Write-Host ("      - {0}" -f $m) }
  exit 1
}

# 2) marker assertions: a stale copy that lost today's gate is exactly the silent failure
#    this lane exists to prevent (e.g. a taskbook without "正文首段必须点名企业").
#    Rewording a rule on purpose? Update mustContain in rules-bundle.json in the same commit.
$badMark = @()
if ($cfg.mustContain) {
  foreach ($p in $cfg.mustContain.PSObject.Properties) {
    $rel = [string]$p.Name
    if ($rels -notcontains $rel) { $badMark += ("{0} <- listed in mustContain but missing from files" -f $rel); continue }
    $src = Join-Path $srcRoot ($rel -replace '/', '\')
    if (-not (Test-Path -LiteralPath $src)) { continue }   # already reported above
    $text = [IO.File]::ReadAllText($src, [Text.Encoding]::UTF8)
    foreach ($mark in @($p.Value)) {
      if ($text.IndexOf([string]$mark) -lt 0) { $badMark += ("{0} <- missing marker: {1}" -f $rel, $mark) }
    }
  }
}
if ($badMark.Count -gt 0) {
  Write-Host '[x] REFUSED: rule marker missing (rule reworded? update mustContain in rules-bundle.json):'
  foreach ($b in $badMark) { Write-Host ("      - {0}" -f $b) }
  exit 1
}

# 3) workspace version (same regex as publish_deploy_share.ps1). The release path passes
#    -Version explicitly: the manifest must carry the SAME number as the package tag.
$wsVer  = if ($Version) { $Version.Trim() } else { $null }
if (-not $wsVer) {
  $verJson = Join-Path $srcRoot 'publish-pipeline\VERSION.json'
  if (Test-Path $verJson) {
    $m = (Get-Content $verJson -Raw -Encoding UTF8 | Select-String -Pattern '"version"\s*:\s*"([^"]+)"')
    if ($m) { $wsVer = $m.Matches[0].Groups[1].Value }
  }
}
if (-not $wsVer) { Write-Host '[x] REFUSED: cannot determine version (pass -Version or provide VERSION.json)'; exit 1 }

# 4) copy + hash (hash is taken from the COPY, so what the manifest promises is what
#    actually sits on the share -- not what we hoped the source looked like)
$entries = @()
$keep = @{}
foreach ($rel in $rels) {
  $src = Join-Path $srcRoot ($rel -replace '/', '\')
  $dst = Join-Path $filesDir ($rel -replace '/', '\')
  New-Item -ItemType Directory -Force (Split-Path -LiteralPath $dst) | Out-Null
  Copy-Item -LiteralPath $src -Destination $dst -Force
  $h   = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash.ToLower()
  $len = (Get-Item -LiteralPath $dst).Length
  $entries += [ordered]@{ rel = $rel; sha256 = $h; bytes = $len }
  $keep[$dst.ToLower()] = $true
}

# 5) prune files no longer in the roster (only inside rules\files\). Without this the share
#    keeps yesterday's dropped rule and a human reading the folder cannot tell current.
if (Test-Path -LiteralPath $filesDir) {
  Get-ChildItem -LiteralPath $filesDir -File -Recurse | ForEach-Object {
    if (-not $keep.ContainsKey($_.FullName.ToLower())) { Remove-Item -LiteralPath $_.FullName -Force }
  }
}

# 6) manifest -- UTF-8 WITHOUT BOM: the customer side reads it with python-friendly
#    json semantics in places, and a BOM turns that into "unexpected UTF-8 BOM".
$manifest = [ordered]@{
  channel   = 'rules'
  version   = $wsVer
  builtAt   = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
  source    = if ($SourceRef) { $SourceRef } else { $srcRoot }
  authority = '本目录只是分发件；规则正本永远在工作空间仓内，名单正本＝publish-pipeline/rules-bundle.json。'
  files     = $entries
}
if ($SourceRef) { $manifest['sourceRef'] = $SourceRef }
$tmp = Join-Path $outDir 'manifest.json.tmp'
[IO.File]::WriteAllText($tmp, ($manifest | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $tmp -Destination (Join-Path $outDir 'manifest.json') -Force
Write-Host ("[6] rules lane: {0} files -> {1} (version={2})" -f $entries.Count, $outDir, $wsVer)
foreach ($e in $entries) { Write-Host ("      {0,9}  {1}" -f $e.bytes, $e.rel) }
exit 0
