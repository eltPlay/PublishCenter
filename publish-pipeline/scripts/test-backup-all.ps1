# test-backup-all.ps1 -- fixture for multi-target backup_all.ps1 (manual test lane).
#
# WHAT IT PROVES:
#   1) two present targets both succeed, and GitHub is pushed only once
#   2) an absent optional target is WARN + exit 2 while the other target still succeeds
#   3) one target failing does not stop the other; each target is logged separately
#   4) -DryRun passes -Check to both children and writes no log / no target file
#   5) no backupTargets key falls back to the legacy single publishcenter.backupPath target
#
# Fake children live in %TEMP%; no real repo, GitHub, USB or backup target is touched.
# ASCII-only source (PS 5.1 reads a BOM-less .ps1 as ANSI on zh-CN boxes).
$ErrorActionPreference = 'Stop'

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }
$entry = Join-Path $PSScriptRoot 'backup_all.ps1'
if (-not (Test-Path -LiteralPath $entry)) { Write-Host ("FAIL: entry not found: {0}" -f $entry); exit 1 }

$tmp = Join-Path $env:TEMP ('backup-all-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$marker = Join-Path $tmp 'calls.txt'
$env:BACKUP_ALL_TEST_MARKER = $marker

$script:pass = 0
$script:fail = 0
function Check($name, $ok, $detail) {
  if ($ok) { $script:pass++; Write-Host ("PASS {0}" -f $name) }
  else { $script:fail++; Write-Host ("FAIL {0} :: {1}" -f $name, $detail) }
}
function Reset-Marker {
  if (Test-Path -LiteralPath $marker) { Remove-Item -LiteralPath $marker -Force }
}
function Marker-Text {
  if (Test-Path -LiteralPath $marker) { return (Get-Content -LiteralPath $marker -Raw) }
  return ''
}
function Lines($path) {
  if (-not (Test-Path -LiteralPath $path)) { return @() }
  return ,@(Get-Content -LiteralPath $path -Encoding UTF8)
}
function New-Dir($p) { New-Item -ItemType Directory -Path $p -Force | Out-Null }
function New-Target($name, $repo, $optional) {
  return [ordered]@{ name = $name; kind = 'test'; repo = $repo; optional = $optional }
}
function Write-Cfg($path, $targets) {
  $cfg = [ordered]@{
    usbBackup = [ordered]@{
      workspaceSubdir = 'workspace'; mirrorSubdir = 'asset-mirror'; manifestName = 'asset_mirror_manifest.json'
    }
    backupTargets = @($targets)
  }
  ($cfg | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $path -Encoding UTF8
}
function Run-Entry([string[]]$extra) {
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $entry @extra | Out-Null
  return $LASTEXITCODE
}

function New-FakePush($path, $tag) {
  $body = @"
param([switch]`$Check,[switch]`$QuietIfAbsent,[switch]`$NoGithub,[string]`$BackupPath)
Add-Content -LiteralPath `$env:BACKUP_ALL_TEST_MARKER -Value ("push tag=$tag target=`$BackupPath check=`$Check quiet=`$QuietIfAbsent noGithub=`$NoGithub")
if (`$env:BACKUP_ALL_FAIL_PUSH -and `$BackupPath -like `$env:BACKUP_ALL_FAIL_PUSH) { exit 1 }
exit 0
"@
  Set-Content -LiteralPath $path -Value $body -Encoding ASCII
}
function New-FakeMirror($path, $tag) {
  $body = @"
param([switch]`$Check,[switch]`$Force,[string]`$TargetRepo)
Add-Content -LiteralPath `$env:BACKUP_ALL_TEST_MARKER -Value ("mirror tag=$tag target=`$TargetRepo check=`$Check")
if (`$env:BACKUP_ALL_FAIL_MIRROR -and `$TargetRepo -like `$env:BACKUP_ALL_FAIL_MIRROR) { exit 1 }
if (-not `$Check) {
  `$media = Split-Path -Parent (Split-Path -Parent `$TargetRepo)
  if (`$media.StartsWith(`$env:TEMP, [StringComparison]::OrdinalIgnoreCase)) {
    `$root = Join-Path (Join-Path `$media 'workspace') 'asset-mirror'
    New-Item -ItemType Directory -Path `$root -Force | Out-Null
    '{"dirs":{"fake":{"files":2,"bytes":100}}}' | Set-Content -LiteralPath (Join-Path `$root 'asset_mirror_manifest.json') -Encoding UTF8
  }
}
exit 0
"@
  Set-Content -LiteralPath $path -Value $body -Encoding ASCII
}

$fakePush = Join-Path $tmp 'push-fake.ps1'; New-FakePush $fakePush 'push'
$fakeMirror = Join-Path $tmp 'mirror-fake.ps1'; New-FakeMirror $fakeMirror 'mirror'

$mediaA = Join-Path $tmp 'target-a'
$repoA = Join-Path $mediaA 'git\A.git'
$mediaB = Join-Path $tmp 'target-b'
$repoB = Join-Path $mediaB 'git\B.git'
New-Dir $repoA
New-Dir $repoB

$absentDrive = $null
foreach ($d in @('Q', 'Z', 'Y', 'X', 'W', 'V')) {
  if (-not (Test-Path -LiteralPath ($d + ':\'))) { $absentDrive = $d; break }
}
if (-not $absentDrive) { Write-Host 'FAIL: no free drive letter to simulate an unplugged target'; exit 1 }
$absentRepo = $absentDrive + ':\no-such-media\git\B.git'

# 1) two present targets both succeed; GitHub is attempted once
Reset-Marker
$cfg1 = Join-Path $tmp 'cfg-dual.json'
Write-Cfg $cfg1 @((New-Target 'staging' $repoA $false), (New-Target 'usb' $repoB $false))
$log1 = Join-Path $tmp 'run1.log'
$rc = Run-Entry @('-ConfigPath', $cfg1, '-PushScript', $fakePush, '-MirrorScript', $fakeMirror, '-LogPath', $log1)
$txt = Marker-Text
$log1Lines = Lines $log1
Check 'dual: exit 0' ($rc -eq 0) ("rc=$rc")
Check 'dual: two text pushes' ((@([regex]::Matches($txt, '(?m)^push ')).Count) -eq 2) $txt
Check 'dual: two asset mirrors' ((@([regex]::Matches($txt, '(?m)^mirror ')).Count) -eq 2) $txt
Check 'dual: GitHub once (first noGithub=False, second True)' (($txt -match 'push .*noGithub=False') -and ($txt -match 'push .*noGithub=True')) $txt
Check 'dual: one log line per target' ($log1Lines.Count -eq 2) ($log1Lines -join "`n")
Check 'dual: both log lines result=OK exit=0' (($log1Lines -match 'target=staging').Count -eq 1 -and ($log1Lines -match 'target=usb').Count -eq 1 -and ($log1Lines -match 'result=OK').Count -eq 2 -and ($log1Lines -match 'exit=0').Count -eq 2) ($log1Lines -join "`n")
Check 'dual: log carries head and asset counts' (($log1Lines -match 'head=[0-9a-f]').Count -eq 2 -and ($log1Lines -match '2f/100B').Count -eq 2) ($log1Lines -join "`n")

# 2) optional target absent: WARN + exit 2, the present target still succeeds
Reset-Marker
$cfg2 = Join-Path $tmp 'cfg-usb-absent.json'
Write-Cfg $cfg2 @((New-Target 'staging' $repoA $false), (New-Target 'usb' $absentRepo $true))
$log2 = Join-Path $tmp 'run2.log'
$rc = Run-Entry @('-ConfigPath', $cfg2, '-PushScript', $fakePush, '-MirrorScript', $fakeMirror, '-LogPath', $log2)
$txt = Marker-Text
$log2Lines = Lines $log2
Check 'usb absent: exit 2 (warning, not failure)' ($rc -eq 2) ("rc=$rc")
Check 'usb absent: staging still pushed and mirrored' ((($txt -match 'push .*target=.*target-a') -and ($txt -match 'mirror .*target=.*target-a'))) $txt
Check 'usb absent: absent target not touched' (-not ($txt -match 'no-such-media')) $txt
Check 'usb absent: log has staging OK + usb WARN' (($log2Lines -match 'target=staging').Count -eq 1 -and ($log2Lines -match 'result=WARN').Count -eq 1 -and ($log2Lines -match 'WARN\(media-absent\)').Count -ge 1 -and ($log2Lines -match 'exit=2').Count -eq 2) ($log2Lines -join "`n")

# 3a) text step of staging fails: usb still runs, both logged
Reset-Marker
$env:BACKUP_ALL_FAIL_PUSH = $repoA
$cfg3 = Join-Path $tmp 'cfg-fail-text.json'
Write-Cfg $cfg3 @((New-Target 'staging' $repoA $false), (New-Target 'usb' $repoB $false))
$log3 = Join-Path $tmp 'run3.log'
$rc = Run-Entry @('-ConfigPath', $cfg3, '-PushScript', $fakePush, '-MirrorScript', $fakeMirror, '-LogPath', $log3)
Remove-Item Env:\BACKUP_ALL_FAIL_PUSH -ErrorAction SilentlyContinue
$txt = Marker-Text
$log3Lines = Lines $log3
Check 'target fail: exit 1' ($rc -eq 1) ("rc=$rc")
Check 'target fail: both targets attempted' (($txt -match 'target=.*target-a') -and ($txt -match 'target=.*target-b')) $txt
Check 'target fail: both asset mirrors ran' ((@([regex]::Matches($txt, '(?m)^mirror ')).Count) -eq 2) $txt
Check 'target fail: log has FAIL + OK' (($log3Lines -match 'target=staging').Count -eq 1 -and ($log3Lines -match 'target=usb').Count -eq 1 -and ($log3Lines -match 'result=FAIL').Count -eq 1 -and ($log3Lines -match 'result=OK').Count -eq 1 -and ($log3Lines -match 'exit=1').Count -eq 2) ($log3Lines -join "`n")

# 3b) asset step of staging fails: usb still succeeds
Reset-Marker
$env:BACKUP_ALL_FAIL_MIRROR = $repoA
$log4 = Join-Path $tmp 'run4.log'
$rc = Run-Entry @('-ConfigPath', $cfg3, '-PushScript', $fakePush, '-MirrorScript', $fakeMirror, '-LogPath', $log4)
Remove-Item Env:\BACKUP_ALL_FAIL_MIRROR -ErrorAction SilentlyContinue
$txt = Marker-Text
$log4Lines = Lines $log4
Check 'asset fail: exit 1' ($rc -eq 1) ("rc=$rc")
Check 'asset fail: both targets pushed' ((@([regex]::Matches($txt, '(?m)^push ')).Count) -eq 2) $txt
Check 'asset fail: usb still OK, staging FAIL' (($log4Lines -match 'target=usb.*result=OK|result=OK.*target=usb').Count -ge 1 -and ($log4Lines -match 'target=staging.*result=FAIL|result=FAIL.*target=staging').Count -ge 1) ($log4Lines -join "`n")

# 4) dry run: children get -Check, no log, no target tree changes
Reset-Marker
$beforeA = @(Get-ChildItem -LiteralPath $mediaA -Recurse -File -Force -ErrorAction SilentlyContinue).Count
$beforeB = @(Get-ChildItem -LiteralPath $mediaB -Recurse -File -Force -ErrorAction SilentlyContinue).Count
$log5 = Join-Path $tmp 'run5.log'
$rc = Run-Entry @('-DryRun', '-ConfigPath', $cfg1, '-PushScript', $fakePush, '-MirrorScript', $fakeMirror, '-LogPath', $log5)
$txt = Marker-Text
$afterA = @(Get-ChildItem -LiteralPath $mediaA -Recurse -File -Force -ErrorAction SilentlyContinue).Count
$afterB = @(Get-ChildItem -LiteralPath $mediaB -Recurse -File -Force -ErrorAction SilentlyContinue).Count
Check 'dry run: exit 0' ($rc -eq 0) ("rc=$rc")
Check 'dry run: every child call used -Check' ((@([regex]::Matches($txt, '(?m)^(push|mirror) .*check=True')).Count) -eq 4) $txt
Check 'dry run: no log file' (-not (Test-Path -LiteralPath $log5)) 'log exists'
Check 'dry run: target trees unchanged' (($beforeA -eq $afterA) -and ($beforeB -eq $afterB)) ("A $beforeA->$afterA B $beforeB->$afterB")

# 5) legacy compatibility: no backupTargets -> publishcenter.backupPath single target
Reset-Marker
$legacyCfg = Join-Path $tmp 'cfg-legacy.json'
$legacyObj = [ordered]@{
  usbBackup = [ordered]@{ workspaceSubdir = 'workspace'; mirrorSubdir = 'asset-mirror'; manifestName = 'asset_mirror_manifest.json' }
}
($legacyObj | ConvertTo-Json -Depth 5) | Set-Content -LiteralPath $legacyCfg -Encoding UTF8
$log6 = Join-Path $tmp 'run6.log'
$rc = Run-Entry @('-ConfigPath', $legacyCfg, '-LegacyBackupPath', $repoA, '-PushScript', $fakePush, '-MirrorScript', $fakeMirror, '-LogPath', $log6)
$log6Lines = Lines $log6
Check 'legacy: exit 0' ($rc -eq 0) ("rc=$rc")
Check 'legacy: exactly one target logged' ($log6Lines.Count -eq 1 -and $log6Lines[0] -match 'target=default') ($log6Lines -join "`n")

Write-Host ("RESULT {0} passed, {1} failed" -f $script:pass, $script:fail)
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
if ($script:fail -gt 0) { exit 1 } else { exit 0 }
