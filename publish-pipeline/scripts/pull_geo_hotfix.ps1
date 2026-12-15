# pull_geo_hotfix.ps1 -- CUSTOMER side one-shot puller for the GEO skill hotfix bundle (10-08).
# Copies of .workbuddy/skills/geo-article-publish and two tool scripts that the incremental
# update packages structurally cannot deliver (INCLUDE_DIRS only covers publish-pipeline/).
# Run on the customer machine, e.g.:
#   powershell -NoProfile -ExecutionPolicy Bypass -File pull_geo_hotfix.ps1
#   powershell ... -File pull_geo_hotfix.ps1 -DryRun     # show plan, write nothing
# Transport: HTTP channel (deploy_http_server.js, port 8443), header x-wb-token.
# Company repo stays the authority; never hand-edit these files on the customer machine.
#
# 1106 VERIFY-THEN-UNDO: files are written first (the verification runs the INSTALLED skill's
# own suites, so it cannot run on a staging copy the way pull_rules.ps1 does). Every written
# file is recorded in <backup>\rollback-plan.json while copying; if the post-write verification
# fails -- or a single write throws -- restore_hotfix_backup.ps1 puts the machine back to its
# pre-push state (old copies restored, brand-new files removed, failed copies kept under
# <backup>\_rejected-new\ for forensics) and this script exits 1 WITHOUT writing the overlay
# ledger, so the next pull retries the bundle instead of believing it was delivered.
# Before 1106 a half-written script in a bundle stayed on the machine: the receipt showed
# bad=0 + overwrite=N and only the exit code told the truth (1106 16:03 incident).
#
# EXIT CODES: 0 ok / 1 bad hash, verification failure or write failure (all rolled back) /
#             2 setup problem / 3 company machine
param(
  [string]$BaseUrl   = 'http://203.0.113.10:8443',
  [string]$TokenFile = 'D:\wbops\channel-token.txt',
  [string]$MachineTokenFile = 'D:\wbops\machine-token.txt',
  [string]$WsRoot    = 'D:/path/to/workspace',
  # 1013: optional regex over manifest rels -- pull ONLY matching items (e.g. -Only 'wb_poll_inbox'
  # to hot-swap the poller without touching GEO skill files mid-run). Empty = full bundle.
  [string]$Only = '',
  # 1112: machine id used for per-machine entries (manifest forMachines). Empty = read
  # D:\wbops\machine.txt; still empty = apply everything (fail-open).
  [string]$Machine = '',
  # 1105: install an OLDER bundle over a newer delivery on purpose (downgrade/rollback).
  [switch]$Force,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# Guard (copied from sync_deploy_share.ps1): company machine is the spec authority.
if (Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' }) {
  Write-Host '[x] PublishCenter-DeployHttp (legacy WorkBuddy-DeployHttp) task found: this is the COMPANY machine. Aborting.'
  exit 3
}
if (-not (Test-Path $WsRoot)) { Write-Host "[x] workspace not found: $WsRoot (pass -WsRoot)"; exit 2 }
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
$hdr   = @{ 'x-wb-token' = $token }

function Get-RemoteBytes([string]$url) {
  $r = Invoke-WebRequest -Uri $url -Headers $hdr -UseBasicParsing -TimeoutSec 60
  # RawContentStream bytes are exact; .Content on text would re-encode.
  $ms = New-Object IO.MemoryStream
  $r.RawContentStream.Position = 0
  $r.RawContentStream.CopyTo($ms)
  return $ms.ToArray()
}
function Get-DlUrl([string]$rel) {
  # PS 5.1 has no Join-String (that is a PS7 cmdlet) -- build the escaped path with [string]::Join.
  $parts = @($rel -split '/') | ForEach-Object { [uri]::EscapeDataString($_) }
  return [string]::Join('/', $parts)
}

$manifestUrl = $BaseUrl + '/dl/geo-1008/' + [uri]::EscapeDataString('manifest.json')
$raw = Get-RemoteBytes $manifestUrl
$text = ([Text.Encoding]::UTF8.GetString($raw))
$mf = $text | ConvertFrom-Json
Write-Host ("manifest: channel=" + $mf.channel + " files=" + $mf.files.Count + " built=" + $mf.builtAt)

$files = @($mf.files)
if ($Only) {
  $files = @($files | Where-Object { $_.rel -match $Only })
  Write-Host ("filter -Only '{0}': {1} of {2} file(s)" -f $Only, $files.Count, $mf.files.Count)
  if ($files.Count -eq 0) { Write-Host '[x] -Only matched nothing in the manifest'; exit 2 }
}

# 1112: per-machine entries. ONE bundle serves every customer machine, so enterprise-specific
# profiles carry forMachines in the manifest and are skipped here. Identity comes from
# D:\wbops\machine.txt (the same id the channel token and the return folder use). No id =
# apply all: a missing id must never stop a delivery.
if (-not $Machine) {
  $mfFile = 'D:\wbops\machine.txt'
  if (Test-Path -LiteralPath $mfFile) {
    try { $Machine = ([IO.File]::ReadAllText($mfFile)).Trim().ToLower() } catch { }
  }
}
if ($Machine) { Write-Host ('machine: ' + $Machine + ' (entries tagged for other machines are skipped)') }

# === GEO-APPLY-BEGIN ===
$ts      = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup  = Join-Path $WsRoot ('_geo-hotfix-backup\' + $ts)
$new = 0; $over = 0; $same = 0; $bad = @(); $skippedOlder = @()
$planEntries = @()

# 1106 VERIFY-THEN-UNDO bookkeeping (kept INSIDE the marked block: test-rules-lane.js extracts
# this block verbatim, so everything the copy loop calls must live here). The plan is rewritten
# after every successful write, so a crash mid-loop still leaves a truthful list of what THIS
# run touched.
function Write-RollbackPlan {
  if (-not $planEntries.Count) { return }
  New-Item -ItemType Directory -Force $backup | Out-Null
  $p   = Join-Path $backup 'rollback-plan.json'
  $tmp = $p + '.tmp.' + $PID
  [IO.File]::WriteAllText($tmp, (@{ entries = @($planEntries) } | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
  if (Test-Path -LiteralPath $p) { [IO.File]::Replace($tmp, $p, [NullString]::Value) } else { [IO.File]::Move($tmp, $p) }
}
function Invoke-HotfixRollback {
  $rs = Join-Path $PSScriptRoot 'restore_hotfix_backup.ps1'
  if (-not (Test-Path -LiteralPath $rs)) {
    Write-Host '[x] restore_hotfix_backup.ps1 missing next to this script; NOT rolling back automatically'
    Write-Host ('[x] restore by hand from: ' + $backup)
    return 1
  }
  & $rs -WsRoot $WsRoot -PlanFile (Join-Path $backup 'rollback-plan.json')
  return $LASTEXITCODE
}

# 1105 CROSS-LANE ANTI-DOWNGRADE (same rule as pull_rules.ps1): the ledger records which
# bundle delivered each local file. An older bundle must not revert a newer delivery -- the
# next morning's 04:10 geo pull used to undo a 04:20 rules delivery (six shared files).
$statePath = Join-Path $WsRoot '_geo-hotfix\state.json'
$prevFiles = @{}
if (Test-Path -LiteralPath $statePath) {
  try {
    $prev = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($p in $prev.files.PSObject.Properties) {
      $prevFiles[$p.Name] = @{
        sha256   = [string]$p.Value.sha256
        builtAt  = [string]$p.Value.builtAt
        bundle   = [string]$p.Value.bundle
      }
    }
  } catch { }
}
function ConvertTo-HotfixUtc([string]$s) {
  if (-not $s) { return $null }
  try { return ([datetimeoffset]::Parse($s, [Globalization.CultureInfo]::InvariantCulture)).UtcDateTime } catch { return $null }
}
$bundleTs = ConvertTo-HotfixUtc ([string]$mf.builtAt)

# 1112: skip entries tagged for other machines before the exists/same check -- a foreign file
# that is already on disk stays untouched (no churn, no delete), and it never enters the ledger.
# $Machine is defined OUTSIDE the marked block; the test-rules-lane fixture sets it too.
$foreign = @{}
foreach ($f in $files) {
  $rel    = $f.rel
  $forM   = @($f.forMachines | Where-Object { $_ })
  if ($Machine -and $forM.Count -and ($forM -notcontains $Machine)) {
    $foreign[[string]$rel] = ($forM -join ',')
    continue
  }
  $target = Join-Path $WsRoot ($rel -replace '/', '\')
  $want   = ([string]$f.sha256).ToLower()
  $exists = Test-Path -LiteralPath $target
  if ($exists) {
    $oldHash = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash.ToLower()
    if ($oldHash -eq $want) { $same++; Write-Host ("  same  " + $rel); continue }
    $rec = $prevFiles[$rel]
    if (-not $Force -and $rec -and ([string]$rec.sha256).ToLower() -eq $oldHash) {
      $recTs = ConvertTo-HotfixUtc ([string]$rec.builtAt)
      if ($recTs -and $bundleTs -and $recTs -gt $bundleTs) {
        $skippedOlder += [pscustomobject]@{ rel = $rel; bundle = [string]$rec.bundle; builtAt = [string]$rec.builtAt }
        Write-Host ("  skip  " + $rel + " (kept " + $rec.bundle + " " + $rec.builtAt + ")")
        continue
      }
    }
  }
  $url    = $BaseUrl + '/dl/geo-1008/files/' + (Get-DlUrl $rel)
  $bytes  = Get-RemoteBytes $url
  $hash   = (Get-FileHash -InputStream ([IO.MemoryStream]::new($bytes)) -Algorithm SHA256).Hash.ToLower()
  if ($hash -ne $want) { $bad += ("hash mismatch: " + $rel); continue }
  Write-Host ("  " + ($(if ($exists) { 'overwrite' } else { 'new      ' })) + "  " + $rel)
  if (-not $DryRun) {
    $kind = $(if ($exists) { 'overwritten' } else { 'created' })
    try {
      if ($exists) {
        $bk = Join-Path $backup ($rel -replace '/', '\')
        New-Item -ItemType Directory -Force (Split-Path -LiteralPath $bk) | Out-Null
        Move-Item -LiteralPath $target -Destination $bk -Force
      }
      New-Item -ItemType Directory -Force (Split-Path -LiteralPath $target) | Out-Null
      [IO.File]::WriteAllBytes($target, $bytes)
    } catch {
      # A torn write must not leave a half-new tree either: undo what this run already wrote.
      Write-Host ("  [x] write failed: " + $rel + " - " + $_.Exception.Message)
      Write-RollbackPlan
      $rrc = Invoke-HotfixRollback
      Write-Host ('[x] abort: write failure, rolled back (rc=' + $rrc + '); machine is in pre-push state')
      exit 1
    }
    $planEntries += [pscustomobject]@{ rel = $rel; kind = $kind }
    Write-RollbackPlan
  }
  if ($exists) { $over++ } else { $new++ }
}
Write-Host ("plan: new=" + $new + " overwrite=" + $over + " unchanged=" + $same + " bad=" + $bad.Count + $(if ($skippedOlder.Count) { " skip-older=" + $skippedOlder.Count } else { "" }) + $(if ($foreign.Count) { " foreign-skip=" + $foreign.Count } else { "" }))
if ($foreign.Count) {
  Write-Host ("  ['" + $Machine + "'] skipping " + $foreign.Count + " entr(ies) tagged for other machines:")
  foreach ($rel in ($foreign.Keys | Sort-Object)) { Write-Host ("  skip  " + $rel + " (for " + $foreign[$rel] + ")") }
}
foreach ($s in $skippedOlder) {
  Write-Host ("  skip  " + $s.rel + " -- local copy came from " + $s.bundle + " " + $s.builtAt + " (newer bundle; -Force to downgrade)")
}
# === GEO-APPLY-END ===
if ($DryRun)  { Write-Host 'DRY RUN - nothing written'; exit 0 }
if ($bad.Count) {
  $bad | ForEach-Object { Write-Host ("  [x] " + $_) }
  # Files written before the bad one must not stay: a half bundle is worse than none.
  $rrc = Invoke-HotfixRollback
  Write-Host ('[x] abort: bad hash, rolled back (rc=' + $rrc + '); machine is in pre-push state')
  exit 1
}
if ($over + $new -gt 0) { Write-Host ("old copies kept under: " + $backup) }

# Verification: syntax-check every delivered script, then run the two LOCAL fixture suites.
# 1106 drill caught the trap that made the 16:03 incident exit 2 instead of 1: under
# $ErrorActionPreference='Stop' a NATIVE command's stderr becomes a TERMINATING error, so
# `& $py -m py_compile ... 2>&1 | Out-Null` threw out of the loop and skipped everything after
# it -- including the rollback. Run the whole verification under EAP=Continue and catch throws
# as verification failures, so "verification failed" always reaches the rollback below.
if ($over + $new -eq 0) {
  Write-Host 'nothing installed - verification skipped (no new content to verify)'
} else {
$node   = Join-Path $WsRoot 'runtime\node\node.exe'
$py     = Join-Path $WsRoot 'runtime\python\python.exe'
# 1017b: lock the child's stdout to UTF-8 once, before the python calls below. Under a pipe Python falls
# back to the console code page (cp936 here), so a script printing Chinese/emoji raises UnicodeEncodeError
# and the exit code lies - the same shape sync_deploy_share.ps1 guards at its own call site.
$env:PYTHONIOENCODING = 'utf-8'
$skDir  = Join-Path $WsRoot '.workbuddy\skills\geo-article-publish\scripts'
$fail = 0
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
  foreach ($f in Get-ChildItem $skDir -Filter '*.js')  { & $node --check $f.FullName 2>&1 | Out-Null; if ($LASTEXITCODE) { Write-Host "  [x] node --check " $f.Name; $fail++ } }
  foreach ($f in Get-ChildItem $skDir -Filter '*.py')  { & $py -m py_compile $f.FullName 2>&1 | Out-Null; if ($LASTEXITCODE) { Write-Host "  [x] py_compile " $f.Name; $fail++ } }
  & $node (Join-Path $skDir 'check_media_plan.js') --selftest 2>&1 | Select-Object -Last 1
  if ($LASTEXITCODE) { Write-Host '  [x] check_media_plan --selftest'; $fail++ }
  & $node (Join-Path $skDir 'test_liejv_channel.js') 2>&1 | Select-Object -Last 1
  if ($LASTEXITCODE) { Write-Host '  [x] test_liejv_channel'; $fail++ }
  # 1009: this channel now also carries the draft-spec gate + image tag table + diagram cards.
  # Path is taken from the manifest (NOT hardcoded): this file must stay pure ASCII, PS 5.1 reads
  # BOM-less .ps1 as ANSI and a Chinese path literal turns into a fake "file not found".
  $specRel = @($mf.files | Where-Object { $_.rel -like '*check_draft_spec.py' } | Select-Object -First 1).rel
  if (-not $specRel) {
    Write-Host '  [x] check_draft_spec.py missing from manifest (gate would silently not exist here)'
    $fail++
  } else {
    $specPath = Join-Path $WsRoot ($specRel -replace '/', '\')
    & $py $specPath --selfcheck-pull 2>&1 | Select-Object -Last 3
    if ($LASTEXITCODE) { Write-Host '  [x] check_draft_spec --selfcheck-pull'; $fail++ }
  }
} catch {
  # A throw here used to skip the rollback entirely (1106 drill). Count it as a failure instead.
  $fail++
  Write-Host ('  [x] verification threw: ' + $_.Exception.Message)
} finally {
  $ErrorActionPreference = $prevEap
}
if ($fail) {
  Write-Host ("[x] verification failed " + $fail + " item(s); rolling back to the pre-push state")
  $rrc = Invoke-HotfixRollback
  if ($rrc) { Write-Host ('[x] rollback reported problems (rc=' + $rrc + '); inspect ' + $backup) }
  # Deliberately exit BEFORE the overlay write: the ledger must not claim this bundle was
  # delivered, or the next pull would skip it and the machine would stay on the old content
  # forever while looking up to date.
  Write-Host '[x] machine left in PRE-PUSH state; overlay ledger NOT updated; fix the bundle and republish'
  exit 1
}
}   # 1105: end "something changed" guard
# 1031: write _geo-hotfix/state.json (overlay) for apply_update_package.py keep-overlay.
# 1105: the ledger was READ inside the apply block (it drove anti-downgrade). Merge, never
# replace -- a partial -Only pull must not drop other files or the rules-lane entries.
$stateDir = Join-Path $WsRoot '_geo-hotfix'
New-Item -ItemType Directory -Force $stateDir | Out-Null
$statePath = Join-Path $stateDir 'state.json'
$skippedSet = @{}
foreach ($s in $skippedOlder) { $skippedSet[[string]$s.rel] = $true }
foreach ($f in $files) {
  $rel = [string]$f.rel
  if ($skippedSet.ContainsKey($rel)) { continue }   # keep the newer provenance
  if ($foreign.ContainsKey($rel)) { continue }      # 1112: not delivered to this machine
  $prevFiles[$rel] = @{
    sha256   = ([string]$f.sha256).ToLower()
    builtAt  = [string]$mf.builtAt
    bundle   = [string]$mf.channel
  }
}
$built = $null
foreach ($v in $prevFiles.Values) {
  $t = ConvertTo-HotfixUtc ([string]$v.builtAt)
  if ($t -and (-not $built -or $t -gt $built)) { $built = $t }
}
if (-not $built) { $built = (Get-Date).ToUniversalTime() }
$builtIso = ([datetimeoffset]$built).ToString('yyyy-MM-ddTHH:mm:sszzz')
$state = @{ builtAt = $builtIso; files = $prevFiles }
$stateTmp = $statePath + '.tmp.' + $PID
[IO.File]::WriteAllText($stateTmp, ($state | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
if (Test-Path -LiteralPath $statePath) { [IO.File]::Replace($stateTmp, $statePath, [NullString]::Value) } else { [IO.File]::Move($stateTmp, $statePath) }
Write-Host ("overlay: " + $statePath + " (" + $prevFiles.Count + " files, built=" + $builtIso + ")")
Write-Host '[OK] hotfix pulled and verified. Next manual steps: see usage doc in geo-1008 (credentials + clock).'
exit 0
