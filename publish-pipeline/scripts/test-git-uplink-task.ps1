# test-git-uplink-task.ps1 -- installer for the daily git-bundle uplink task.
# Read-only on purpose: nothing here registers, starts or removes a scheduled task. The two
# behavioural checks run the installer itself and rely on it refusing (company-machine guard)
# or only reading (-Query).
$ErrorActionPreference = 'Stop'
$script:passes = 0
function Check([string]$name, [bool]$ok, [string]$extra = '') {
  if (-not $ok) { throw ($name + $(if ($extra) { ' :: ' + $extra } else { '' })) }
  $script:passes++
  Write-Host ('PASS ' + $name)
}
$installer = Join-Path $PSScriptRoot 'install_git_uplink_task.ps1'

$src = [IO.File]::ReadAllText($installer)
# Prose in the header comment says "no git add, no git commit" on purpose, so assert on code
# lines only -- otherwise the comment itself satisfies the check and the boundary is unproven.
$code = ((($src -split "`r?`n") | Where-Object { $_.TrimStart() -notmatch '^#' }) -join "`n")
$errs = $null
$null = [Management.Automation.Language.Parser]::ParseFile($installer, [ref]$null, [ref]$errs)
Check 'installer parses without errors' (@($errs).Count -eq 0) (@($errs) | ForEach-Object { $_.Message }) -join '; '

Check 'the action uploads committed state only (no git add, no git commit)' `
  (($code -notmatch 'git\s+add') -and ($code -notmatch 'git\s+commit'))
Check 'registers under the interactive user and refuses SYSTEM' `
  (($code -match '-LogonType Interactive') -and ($code -match 'dubious-ownership'))
Check 'company-machine guard exits 3' ($code -match 'exit 3')
Check 'machine id is validated before use' ($code -match '\^\[a-z0-9\]\[a-z0-9_-\]\{0,63\}\$')
Check 'proof is the bare repo HEAD, not a local log' ($src -match '/bundle/\{0\}/head')

# Behavioural: on the COMPANY machine this installer must refuse to register anything, because
# the authoritative repo lives here. -Query stays read-only and must answer NOT REGISTERED.
# Both PublishCenter-DeployHttp and the disabled legacy WorkBuddy-DeployHttp can be present on the
# company machine (1103 namespace migration leaves the old one registered but disabled), so the
# count is >= 1, not == 1 -- with == 1 these behavioural checks were silently unreachable.
$deployTask = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq 'PublishCenter-DeployHttp' -or $_.TaskName -eq 'WorkBuddy-DeployHttp' }).Count
if ($deployTask -ge 1) {
  $out = Join-Path $env:TEMP ('gu-reg-' + [guid]::NewGuid().ToString('N') + '.txt')
  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installer, '-TaskSuffix', 'fixturetest') -NoNewWindow -Wait -PassThru -RedirectStandardOutput $out
  $body = [IO.File]::ReadAllText($out)
  Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue
  Check 'register attempt on the company machine is refused (exit 3)' ($p.ExitCode -eq 3) $body
  Check 'refusal names the reason' ($body -match 'COMPANY machine') $body
  $out2 = Join-Path $env:TEMP ('gu-q-' + [guid]::NewGuid().ToString('N') + '.txt')
  $p2 = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installer, '-TaskSuffix', 'fixturetest', '-Query') -NoNewWindow -Wait -PassThru -RedirectStandardOutput $out2
  $body2 = [IO.File]::ReadAllText($out2)
  Remove-Item -LiteralPath $out2 -Force -ErrorAction SilentlyContinue
  Check '-Query is read-only and reports an unregistered task' (($p2.ExitCode -eq 0) -and ($body2 -match 'NOT REGISTERED')) $body2
  Check '-Query does not register anything' (-not (Get-ScheduledTask -TaskName 'PublishCenter-GitUplink-fixturetest' -ErrorAction SilentlyContinue))
} else {
  Write-Host 'SKIP company-machine guard checks (no DeployHttp task here)'
}

Write-Host ("git-uplink-task: {0}/{0} passed; read-only; no task registered" -f $script:passes)
