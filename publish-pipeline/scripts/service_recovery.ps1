# The ONE authoritative "is a publish batch running right now" gate. PowerShell must not
# re-derive it: lib/publock.js owns residual-lock logic, lib/heartbeat.js owns the 15-minute
# heartbeat TTL, and check_publish_busy.js is the only place that reads both (the same gate
# usb_full_refresh.ps1 stands down for). Anything unreadable counts as BUSY -- recovery may
# be skipped, it may never fire on a guess.
function Get-PublishBusyTags([string]$root) {
  $node = Join-Path $root 'runtime\node\node.exe'
  $gate = Join-Path $root 'publish-pipeline\scripts\check_publish_busy.js'
  if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $gate)) { return @('busy-gate-unavailable') }
  $json = ''
  try { $json = ((& $node $gate --json 2>$null) | Out-String).Trim() } catch { return @('busy-gate-unavailable') }
  $parsed = $null
  try { $parsed = $json | ConvertFrom-Json -ErrorAction Stop } catch { return @('busy-gate-unreadable') }
  if (-not $parsed -or "$($parsed.state)" -eq 'unknown') { return @('busy-gate-unreadable') }
  $tags = @()
  if (@($parsed.publishing).Count) { $tags += 'publish-lock-present' }
  if (@($parsed.beating).Count) { $tags += 'publish-heartbeat-present' }
  return $tags
}

function Get-ServiceRecoverySnapshot([string]$root, $spec) {
  $pipe = Join-Path $root 'publish-pipeline'
  $node = Join-Path $root 'runtime\node\node.exe'
  $entry = Join-Path $pipe 'auth-manager\server.js'
  $owners = @(Get-NetTCPConnection -LocalPort $spec.Port -State Listen -ErrorAction Stop | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($owners.Count -ne 1) { throw 'Ambiguous listener ownership' }
  $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $owner = @($processes | Where-Object { $_.ProcessId -eq $owners[0] })
  if ($owner.Count -ne 1) { throw 'Listener process unavailable' }
  $pattern = '^\s*"?' + [regex]::Escape($node) + '"?\s+"' + [regex]::Escape($entry) + '"\s*$'
  $owned = $owner[0].ExecutablePath -ieq $node -and $owner[0].CommandLine -imatch $pattern
  $busy = @()
  # 1106: "any browser on the box" made auto-recovery unreachable in practice -- measured on the
  # company machine: 28 chrome/msedge processes from the operator's own session, none of them
  # related to this repo, sitting there since 11-04. What must not be killed is a browser THIS
  # workspace launched, and that is identifiable two ways: its executable lives under the
  # workspace root (repo-bundled chrome-win64), or its command line names the root (9876 instance
  # profiles live in <root>\publish-pipeline\profiles). Personal browsers are not that signal; the
  # real in-flight gates are the authorization status, publish locks and heartbeats below.
  # Accepted residual risk, deliberately: a workspace-launched browser whose exe is a system
  # install AND whose profile sits outside the root would not match -- those flows are covered by
  # the authorization-state and lock checks, not by this line.
  $rootPrefix = ([string]$root).TrimEnd('\', '/') + '\'
  foreach ($b in @($processes | Where-Object { $_.Name -match '^(chrome|msedge|chromium|firefox)\.exe$' })) {
    $exe = [string]$b.ExecutablePath
    $cmd = [string]$b.CommandLine
    $ours = ($exe -and $exe.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) -or $cmd.Contains($rootPrefix)
    if ($ours) { $busy += 'browser-present'; break }
  }
  if (@($processes | Where-Object { $_.ProcessId -ne $owners[0] -and $_.CommandLine -match '(?:publish-pipeline[\\/](?:index\.js|scripts[\\/](?:sq_daily_run|preflight)\.js))' }).Count) { $busy += 'pipeline-process-present' }
  # 1106 FIX: the old rule was "the FILE exists", which made this gate dead on arrival.
  # Nine .publishing markers left over from 0924-1029 runs (src='watch'; open-platform.js
  # never cleans them) sat under profiles/, so every attempt refused with
  # publish-heartbeat-present and auto-recovery could never fire on a real machine.
  # lib/driver.js:304 records the identical trap for idle recycling ("one stale watch
  # heartbeat makes that platform uncollectable forever") -- same root cause, third face.
  # Now delegated to Get-PublishBusyTags, which knows residual vs live and ignores watch.
  $busy += @(Get-PublishBusyTags $root)
  $auth = Join-Path $pipe 'auth-manager\auth-state'
  if (-not [IO.Directory]::Exists($auth)) { throw 'Authorization state directory unavailable' }
  foreach ($file in Get-ChildItem -LiteralPath $auth -Filter '*.json' -File -ErrorAction Stop) {
    $state = [IO.File]::ReadAllText($file.FullName) | ConvertFrom-Json -ErrorAction Stop
    if ($state -isnot [pscustomobject]) { throw 'Authorization state unreadable' }
    foreach ($prop in $state.PSObject.Properties) {
      if ($prop.Value.status -in @('authorizing','checking')) { $busy += 'authorization-active' }
    }
  }
  return @{ owned=$owned; busy=@($busy); pid=[int]$owners[0]; started=$owner[0].CreationDate }
}

function Get-ServiceRecoveryRefusal($snapshot, $record, [datetime]$now) {
  if (-not $snapshot.owned) { return 'foreign-or-unverified-listener' }
  if (@($snapshot.busy).Count) { return ('busy:' + ($snapshot.busy -join ',')) }
  if ($record) {
    if (-not $record.lastAttempt -or -not $record.windowStart -or $record.attempts -isnot [int] -or $record.attempts -lt 1) { throw 'Recovery ledger invalid' }
    if (($now - [datetime]$record.lastAttempt).TotalMinutes -lt 10) { return 'cooldown' }
    if (($now - [datetime]$record.windowStart).TotalHours -lt 1 -and [int]$record.attempts -ge 3) { return 'hourly-limit' }
  }
  return ''
}

function Stop-OwnedService($snapshot) {
  $target = [Diagnostics.Process]::GetProcessById($snapshot.pid)
  try {
    $null = $target.Handle
    if ($target.HasExited -or [math]::Abs(($target.StartTime.ToUniversalTime() - ([datetime]$snapshot.started).ToUniversalTime()).TotalMilliseconds) -gt 1) {
      throw 'Listener process identity changed'
    }
    $target.Kill()
    if (-not $target.WaitForExit(5000)) { throw 'Owned service did not exit' }
  } finally { $target.Dispose() }
}

function Invoke-ServiceRecovery([string]$root, $spec, [bool]$approved) {
  if (-not $approved) { return 'approval-required' }
  if ($spec.Kind -ne 'publishCenter') { return 'upload-service-requires-manual-recovery' }
  $dir = Join-Path $root 'publish-pipeline\out'
  $file = Join-Path $dir 'service-recovery.json'
  $guard = $null; $tmp = $null
  try {
    $guard = [IO.File]::Open(($file + '.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $record = if ([IO.File]::Exists($file)) { [IO.File]::ReadAllText($file) | ConvertFrom-Json -ErrorAction Stop } else { $null }
    $snapshot = Get-ServiceRecoverySnapshot $root $spec
    $now = Get-Date
    $refusal = Get-ServiceRecoveryRefusal $snapshot $record $now
    if ($refusal) { return $refusal }
    if (Test-Health $spec.Port $spec.Kind) { return 'healthy-again' }
    $latest = Get-ServiceRecoverySnapshot $root $spec
    $refusal = Get-ServiceRecoveryRefusal $latest $record $now
    if ($refusal) { return $refusal }
    if ($latest.pid -ne $snapshot.pid -or $latest.started -ne $snapshot.started) { return 'owner-changed' }
    $attempts = 1; $windowStart = $now.ToString('o')
    if ($record -and ($now - [datetime]$record.windowStart).TotalHours -lt 1) {
      $attempts = [int]$record.attempts + 1; $windowStart = $record.windowStart
    }
    $next = @{ lastAttempt=$now.ToString('o'); windowStart=$windowStart; attempts=$attempts; pid=$snapshot.pid }
    $tmp = $file + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    [IO.File]::WriteAllText($tmp, ($next | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($file)) {
      $backup = $tmp + '.previous'
      try { [IO.File]::Replace($tmp, $file, $backup) }
      finally { if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) } }
    } else { [IO.File]::Move($tmp, $file) }
    Stop-OwnedService $snapshot
    return 'stopped-owned-idle-service'
  } catch { return ('recovery-refused:' + $_.Exception.Message) }
  finally {
    if ($tmp -and [IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) }
    if ($guard) { $guard.Dispose() }
  }
}
