# install_bare_uplink_guard.ps1 -- install the WBOPS-UPLINK-GUARD update hook into
# every customer uplink bare repo under the wbops root (1103).
#
# WHY: after the 1103 incident (company repo force-pushed into the example_d bare
# repo and hand-reverted), each uplink bare repo carries an update hook that
# refuses main updates whose tip is not authored by the owning machine
# (*@<machine>.client). This installer is the one place that knows the layout:
#   <WbOpsRoot>\<machine>\<any>.git   (machine dirs: same rule as the 8443
#   server's machine whitelist -- skip "return" and underscore-prefixed dirs).
#
# Idempotent: re-running overwrites the hook only when the marker is missing or
# the content differs. Run once per company box, and after ANY new machine's
# bare repo is created (new-machine onboarding step).
#
# USAGE
#   powershell -NoProfile -ExecutionPolicy Bypass -File install_bare_uplink_guard.ps1
#   -WbOpsRoot D:/path/to/ops-share\wbops    (default)   -DryRun   (print plan, write nothing)
param(
  [string]$WbOpsRoot = 'D:/path/to/ops-share\wbops',
  [string]$HookTemplate = '',
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

if (-not $HookTemplate) { $HookTemplate = Join-Path $PSScriptRoot 'bare-uplink-update-hook.sh' }
if (-not (Test-Path -LiteralPath $HookTemplate)) { Write-Host "[x] hook template missing: $HookTemplate"; exit 2 }
$tpl = Get-Content -LiteralPath $HookTemplate -Raw -Encoding UTF8
if ($tpl -notmatch 'WBOPS-UPLINK-GUARD') { Write-Host '[x] hook template lacks the WBOPS-UPLINK-GUARD marker'; exit 2 }

if (-not (Test-Path -LiteralPath $WbOpsRoot)) { Write-Host "[x] wbops root not found: $WbOpsRoot (company box only)"; exit 2 }

$repos = @()
Get-ChildItem -LiteralPath $WbOpsRoot -Directory | ForEach-Object {
  $m = $_.Name
  if ($m -eq 'return' -or $m.StartsWith('_')) { return }
  Get-ChildItem -LiteralPath $_.FullName -Directory -Filter '*.git' | ForEach-Object {
    $repos += [pscustomobject]@{ Machine = $m; Path = $_.FullName }
  }
}
if ($repos.Count -eq 0) { Write-Host "[x] no bare repos under $WbOpsRoot"; exit 2 }

$installed = 0; $skipped = 0; $bad = 0
foreach ($r in $repos) {
  $hookPath = Join-Path $r.Path 'hooks\update'
  $exists = Test-Path -LiteralPath $hookPath
  $same = $false
  if ($exists) {
    try { $same = ((Get-Content -LiteralPath $hookPath -Raw -Encoding UTF8) -eq $tpl) } catch { $same = $false }
  }
  if ($exists -and $same) {
    Write-Host ("[skip] {0} <- {1} (already current)" -f $r.Machine, $hookPath)
    $skipped++
    continue
  }
  if ($DryRun) {
    Write-Host ("[plan] {0} <- {1} (exists={2})" -f $r.Machine, $hookPath, $exists)
    $installed++
    continue
  }
  try {
    # ASCII write + CRLF->LF: git hooks on Windows (Git Bash sh) want LF lines;
    # a stray CRLF can break the shebang line parsing.
    [IO.File]::WriteAllText($hookPath, ($tpl -replace "`r`n", "`n"), [Text.UTF8Encoding]::new($false))
    $check = Get-Content -LiteralPath $hookPath -Raw -Encoding UTF8
    if ($check -match 'WBOPS-UPLINK-GUARD') {
      Write-Host ("[ok]   {0} hooked" -f $r.Machine)
      $installed++
    } else {
      Write-Host ("[x]    {0} hook written but marker unreadable" -f $r.Machine)
      $bad++
    }
  } catch {
    Write-Host ("[x]    {0} {1}" -f $r.Machine, $_.Exception.Message)
    $bad++
  }
}
Write-Host ("done: installed={0} skipped={1} bad={2} (dryRun={3})" -f $installed, $skipped, $bad, $DryRun)
exit $(if ($bad) { 1 } else { 0 })
