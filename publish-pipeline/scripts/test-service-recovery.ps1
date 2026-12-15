$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'service_recovery.ps1')
# The "is a publish batch running" verdict is one Node call (check_publish_busy.js). This
# fixture pins its answer so what stays under test is the plumbing around it: busy blocks,
# unreadable blocks, idle allows. The gate's own logic lives in lib/publock.js and
# lib/heartbeat.js and is exercised live by the deployment probe, not by a fake tree here.
$script:busyTags = @()
function Get-PublishBusyTags([string]$root) { return @($script:busyTags) }
$T = Join-Path $env:TEMP ('service-recovery-' + [guid]::NewGuid().ToString('N'))
$script:passes = 0
function Check([string]$name, [bool]$ok) {
  if (-not $ok) { throw $name }
  $script:passes++; Write-Host ('PASS ' + $name)
}
function Extract([string]$path, [string]$name) {
  $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$errors)
  if ($errors.Count) { throw ($errors | Out-String) }
  $fn = @($ast.FindAll({param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq $name}, $true))
  if ($fn.Count -ne 1) { throw ('Missing unique function: ' + $name) }
  return [scriptblock]::Create($fn[0].Extent.Text)
}
try {
  [IO.Directory]::CreateDirectory((Join-Path $T 'publish-pipeline\out')) | Out-Null
  $auth = Join-Path $T 'publish-pipeline\auth-manager\auth-state'
  [IO.Directory]::CreateDirectory($auth) | Out-Null
  $script:node = Join-Path $T 'runtime\node\node.exe'
  $script:entry = Join-Path $T 'publish-pipeline\auth-manager\server.js'
  $script:mockCommand = '"' + $script:node + '" "' + $script:entry + '"'
  $script:extraProcesses = @()
  $script:fakePid = 42
  $script:born = (Get-Date).AddHours(-2)
  function Get-NetTCPConnection { param($LocalPort,$State,$ErrorAction) return [pscustomobject]@{OwningProcess=$script:fakePid} }
  function Get-CimInstance { param($ClassName,$ErrorAction)
    return @([pscustomobject]@{ProcessId=$script:fakePid;Name='node.exe';ExecutablePath=$script:node;CommandLine=$script:mockCommand;CreationDate=$script:born}) + $script:extraProcesses
  }
  $spec = @{Port=32123;Kind='publishCenter'}
  $snapshot = Get-ServiceRecoverySnapshot $T $spec
  Check 'absolute owned service recognized' $snapshot.owned
  $script:mockCommand = 'node auth-manager\server.js'
  Check 'relative legacy command cannot authorize a kill' (-not (Get-ServiceRecoverySnapshot $T $spec).owned)
  $script:mockCommand = '"' + $script:node + '" "' + $script:entry + '"'
  # 1106: the predicate is no longer "a browser exists" -- 28 personal chrome/msedge processes
  # from the operator's session used to make recovery permanently unreachable. It is now "a
  # browser THIS workspace launched", proven by exe path under the root or a root path in the
  # command line. Both arms plus the negative case are pinned here.
  $wsChrome = (Join-Path $T 'chrome-win64\chrome.exe')
  $script:extraProcesses = @([pscustomobject]@{ProcessId=99;Name='chrome.exe';ExecutablePath=$wsChrome;CommandLine='"' + $wsChrome + '" --remote-debugging-port=32999'})
  Check 'workspace-bundled browser blocks recovery' ((Get-ServiceRecoverySnapshot $T $spec).busy -contains 'browser-present')
  $script:extraProcesses = @([pscustomobject]@{ProcessId=100;Name='chrome.exe';ExecutablePath='C:\Program Files\Google\Chrome\Application\chrome.exe';CommandLine='"C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="' + (Join-Path $T 'publish-pipeline\profiles\fixture') + '"'})
  Check 'system browser on a workspace profile blocks recovery' ((Get-ServiceRecoverySnapshot $T $spec).busy -contains 'browser-present')
  $script:extraProcesses = @(
    [pscustomobject]@{ProcessId=101;Name='msedge.exe';ExecutablePath='C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe';CommandLine='"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"'},
    [pscustomobject]@{ProcessId=102;Name='chrome.exe';ExecutablePath='C:\Program Files\Google\Chrome\Application\chrome.exe';CommandLine='"C:\Program Files\Google\Chrome\Application\chrome.exe" --user-data-dir="C:\Users\fixture\AppData\Local\Google\Chrome\User Data"'})
  Check 'personal browsers do not block recovery' ((Get-ServiceRecoverySnapshot $T $spec).busy -notcontains 'browser-present')
  $script:extraProcesses = @()
  [IO.File]::WriteAllText((Join-Path $auth 'fixture.json'), '{"sohu":{"status":"authorizing"}}')
  Check 'authorization blocks recovery' ((Get-ServiceRecoverySnapshot $T $spec).busy -contains 'authorization-active')
  [IO.File]::WriteAllText((Join-Path $auth 'fixture.json'), '{bad')
  $rejected = $false
  try { Get-ServiceRecoverySnapshot $T $spec | Out-Null } catch { $rejected = $true }
  Check 'corrupt auth evidence fails closed' $rejected
  [IO.File]::WriteAllText((Join-Path $auth 'fixture.json'), '{}')
  $script:busyTags = @('publish-lock-present')
  Check 'publish lock blocks recovery even without readable PID' ((Get-ServiceRecoverySnapshot $T $spec).busy -contains 'publish-lock-present')
  $script:busyTags = @('publish-heartbeat-present')
  Check 'fresh publish heartbeat blocks recovery' ((Get-ServiceRecoverySnapshot $T $spec).busy -contains 'publish-heartbeat-present')
  $script:busyTags = @('busy-gate-unreadable')
  Check 'unreadable busy gate fails closed' ((Get-ServiceRecoverySnapshot $T $spec).busy -contains 'busy-gate-unreadable')
  $script:busyTags = @()
  Check 'idle busy-gate clears the way' ((Get-ServiceRecoverySnapshot $T $spec).busy -notcontains 'publish-lock-present')
  # 1106: the gate used to be "does the FILE exist", which nine leftover src='watch'
  # .publishing markers (0924-1029 runs, never cleaned by open-platform.js) turned into a
  # permanent refusal -- auto-recovery could never fire on a real machine. Assert the raw
  # scans are gone, so re-adding one goes red here instead of silently blocking in prod.
  $recoverySrc = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'service_recovery.ps1'))
  Check 'recovery asks check_publish_busy.js for the verdict' ($recoverySrc -match 'check_publish_busy\.js')
  Check 'recovery no longer counts .publishing files by existence' (-not ($recoverySrc -match "Filter '\.publishing'"))
  Check 'recovery no longer counts lock files by existence' (-not ($recoverySrc -match "auth-state\\locks'"))
  $now = Get-Date
  Check 'idle decision allows recovery' ((Get-ServiceRecoveryRefusal $snapshot $null $now) -eq '')
  Check 'unowned decision refuses' ((Get-ServiceRecoveryRefusal @{owned=$false;busy=@()} $null $now) -eq 'foreign-or-unverified-listener')
  Check 'busy decision refuses' ((Get-ServiceRecoveryRefusal @{owned=$true;busy=@('publishing')} $null $now) -like 'busy:*')
  Check 'ten-minute cooldown enforced' ((Get-ServiceRecoveryRefusal $snapshot @{lastAttempt=$now.AddMinutes(-2);windowStart=$now.AddMinutes(-5);attempts=1} $now) -eq 'cooldown')
  Check 'hourly attempt cap enforced' ((Get-ServiceRecoveryRefusal $snapshot @{lastAttempt=$now.AddMinutes(-11);windowStart=$now.AddMinutes(-50);attempts=3} $now) -eq 'hourly-limit')
  Check 'expired window allows recovery' ((Get-ServiceRecoveryRefusal $snapshot @{lastAttempt=$now.AddHours(-2);windowStart=$now.AddHours(-2);attempts=3} $now) -eq '')
  $script:stops = 0
  function Stop-OwnedService($snapshot) { $script:stops++ }
  function Test-Health($port,$kind) { return $false }
  Check 'default mode never stops a process' ((Invoke-ServiceRecovery $T $spec $false) -eq 'approval-required' -and $script:stops -eq 0)
  Check 'upload service not killed without transfer-idle proof' ((Invoke-ServiceRecovery $T @{Port=32124;Kind='deployHttp'} $true) -eq 'upload-service-requires-manual-recovery')
  Check 'approved idle recovery records attempt before stopping' ((Invoke-ServiceRecovery $T $spec $true) -eq 'stopped-owned-idle-service' -and $script:stops -eq 1)
  Check 'second recovery blocked by durable cooldown' ((Invoke-ServiceRecovery $T $spec $true) -eq 'cooldown' -and $script:stops -eq 1)
  $ledger = Join-Path $T 'publish-pipeline\out\service-recovery.json'
  [IO.File]::WriteAllText($ledger, (@{lastAttempt=$now.AddHours(-2).ToString('o');windowStart=$now.AddHours(-2).ToString('o');attempts=3} | ConvertTo-Json))
  Check 'existing ledger atomically replaced on later recovery' ((Invoke-ServiceRecovery $T $spec $true) -eq 'stopped-owned-idle-service' -and $script:stops -eq 2)
  [IO.File]::WriteAllText($ledger, '{bad')
  Check 'corrupt recovery ledger prevents stop' ((Invoke-ServiceRecovery $T $spec $true) -like 'recovery-refused:*' -and $script:stops -eq 2)
  . (Extract (Join-Path $PSScriptRoot 'svc_watchdog.ps1') 'Test-Health')
  . (Extract (Join-Path $PSScriptRoot 'start_auth_manager_hidden.ps1') 'Test-AuthHealth')
  $script:response = '{"version":"fixture"}'
  $script:uri = ''
  function Invoke-WebRequest { param($Uri,[switch]$UseBasicParsing,$TimeoutSec,$MaximumRedirection)
    $script:uri = $Uri
    return @{StatusCode=200;Content=$script:response}
  }
  Check 'banded watchdog probes configured port' ((Test-Health 32123 'publishCenter') -and $script:uri -eq 'http://127.0.0.1:32123/api/version?brief=1')
  Check 'starter requires valid version JSON' (Test-AuthHealth 32123)
  $script:response = 'not JSON with "version"'
  Check 'TCP/keyword success does not fake watchdog health' (-not (Test-Health 32123 'publishCenter'))
  Check 'TCP/keyword success does not fake startup health' (-not (Test-AuthHealth 32123))
  $script:response = 'ok'
  Check 'banded deploy health uses HTTP body' ((Test-Health 32124 'deployHttp') -and $script:uri -eq 'http://127.0.0.1:32124/health')
  Write-Host ("service-recovery: {0}/{0} passed; isolated evidence; no real process stopped" -f $script:passes)
} finally { if ([IO.Directory]::Exists($T)) { [IO.Directory]::Delete($T,$true) } }
