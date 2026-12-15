# wb_poll_inbox.ps1 -- CUSTOMER-side inbox poller (0929 HTTP channel).
# Commands and routes are unchanged. Each lane now owns a durable outbox under WbopsDir:
# claim (running) -> complete receipt (pending) -> successful HTTP delivery -> done.
# A recovered running claim is UNCERTAIN, never automatically executed again.
# The lane file lock is held for the entire poll; it is never deleted or age-expired.
# SYSTEM refuses browser launches; USER retains the narrow browser-family whitelist.
# ASCII-only source for Windows PowerShell 5.1. All durable JSON uses UTF-8 without BOM.
# 1106: -LongPollSec N (0=off) asks the shelf to hold the manifest GET for up to N seconds;
# the shelf answers 204 when idle and 200 the moment the file changes. It only engages after
# a response carried x-wb-manifest-ms, so an older shelf silently keeps the sleep-based poll.
# The upper bound below is the shelf's own clamp (deploy_http_server.js: Math.min(30, wait)).
# Asking for more would be parked shorter than the task line says, silently -- test-inbox-wait
# asserts the two numbers so they cannot drift apart.
param(
  [string]$BaseUrl    = 'http://203.0.113.10:8443',
  [string]$TokenFile  = 'D:\wbops\channel-token.txt',
  [string]$MachineTokenFile = 'D:\wbops\machine-token.txt',
  [string]$MachineFile = 'D:\wbops\machine.txt',
  [string]$WbopsDir   = 'D:\wbops',
  [ValidateSet('system','user')] [string]$Lane = 'system',
  [int]   $MaxPerRun  = 5,
  [int]   $DefaultTimeoutSec = 300,
  [ValidateRange(1,3600)] [int] $LoopSec = 15,
  [ValidateRange(0,30)] [int] $LongPollSec = 0,
  [switch]$Loop,
  [switch]$Once
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($Loop -and $Once) { throw 'Loop and Once are mutually exclusive' }
$TokenFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($TokenFile)
$MachineTokenFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($MachineTokenFile)
$MachineFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($MachineFile)
$WbopsDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($WbopsDir)

# Keep the original lane names and external routes.
if ($Lane -eq 'user') {
  $lp = '[inbox-user] '; $outRel = 'inbox-user-out'
  $hbRel = 'heartbeat-user.json'; $doneName = 'inbox-user-done.txt'
  $outboxName = 'inbox-user-outbox'
} else {
  $lp = '[inbox] '; $outRel = 'inbox-out'
  $hbRel = 'heartbeat.json'; $doneName = 'inbox-done.txt'
  $outboxName = 'inbox-outbox'
}
function Log($m) {
  Write-Host ($script:lp + $m)
  try { Add-Content -Path (Join-Path $WbopsDir 'inbox-poll.log') -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $script:lp + $m) -Encoding UTF8 } catch {}
}
# Per-machine token wins when the file is present. An existing but empty file is a hard
# error: silently falling back to the shared token would defeat the machine binding.
$token = $null
if (Test-Path -LiteralPath $MachineTokenFile -PathType Leaf) {
  try { $token = ([IO.File]::ReadAllText($MachineTokenFile)).Trim() }
  catch { Write-Host ($lp + "machine token unreadable: $MachineTokenFile"); exit 2 }
  if (-not $token) { Write-Host ($lp + "machine token file empty: $MachineTokenFile"); exit 2 }
} else {
  if (-not (Test-Path -LiteralPath $TokenFile)) { Write-Host ($lp + "token missing: $TokenFile"); exit 2 }
  $token = (Get-Content -LiteralPath $TokenFile -Raw).Trim()
}
if (-not (Test-Path -LiteralPath $MachineFile)) { Write-Host ($lp + "machine file missing: $MachineFile"); exit 2 }
$machine = (Get-Content -LiteralPath $MachineFile -Raw).Trim().ToLower()
$inboxRel = if ($Lane -eq 'user') { "inbox-user/$machine" } else { "inbox/$machine" }
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
if (-not (Test-Path $curl)) { $curl = 'curl.exe' }
$doneFile = Join-Path $WbopsDir $doneName
$doneMarkDir = Join-Path $WbopsDir ($doneName + '.d')
$outboxDir = Join-Path $WbopsDir $outboxName
$doneIds = @{}; $records = @{}; $lastCmdInfo = $null
# 1106: long-poll state. seenMs/seenLen come from the shelf header x-wb-manifest-ms plus the
# downloaded manifest length; pollWaited skips the local sleep only when the shelf really held.
$script:manifestSeenMs = -1
$script:manifestSeenLen = -1
$script:pollWaited = $false

function Valid-Id([string]$id) { return ($id -cmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$') }
function Get-ManifestUrl([string]$baseUrl, [string]$inboxRel, [int]$longPollSec, [long]$seenMs, [long]$seenLen) {
  $url = "$baseUrl/dl/$inboxRel/manifest.txt"
  if ($longPollSec -gt 0 -and $seenMs -ge 0) { $url += '?wait=' + $longPollSec + '&since=' + $seenMs + '&len=' + $seenLen }
  return $url
}
function Text-Hash([string]$text) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text)))).Replace('-','').ToLowerInvariant() }
  finally { $sha.Dispose() }
}
function Write-AtomicText([string]$path, [string]$text) {
  # Same-volume unique staging file. No delete-then-move fallback: failure is fatal.
  $tmp = $path + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
  $backup = $tmp + '.previous.tmp'
  $stream = $null
  try {
    $bytes = [Text.UTF8Encoding]::new($false).GetBytes($text)
    $stream = [IO.FileStream]::new($tmp, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough)
    $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true)
    $stream.Dispose(); $stream = $null
    # PS 5.1 binds $null string arguments as empty paths; use a unique backup path.
    if ([IO.File]::Exists($path)) { [IO.File]::Replace($tmp, $path, $backup) }
    else { [IO.File]::Move($tmp, $path) }
  } finally {
    if ($stream) { $stream.Dispose() }
    if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) }
    if ([IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
  }
}
function Save-Record($record) {
  Write-AtomicText (Join-Path $outboxDir ($record.id + '.json')) ($record | ConvertTo-Json -Depth 12)
}
function Mark-Done([string]$id) {
  if ($doneIds.ContainsKey($id)) { return }
  $marked = $false
  # Append-only: a full-file Replace needs DELETE access and fails while any reader holds
  # the ledger (observed on the customer machine after a package upload). If even append is
  # blocked by a long-lived reader, fall back to a per-id marker directory that Initialize
  # also reads; both paths are durable and idempotent.
  try {
    $fs = [IO.File]::Open($doneFile, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
    try {
      $bytes = [Text.Encoding]::ASCII.GetBytes($id + "`r`n")
      $fs.Write($bytes, 0, $bytes.Length)
      $fs.Flush($true)
    } finally { $fs.Dispose() }
    $marked = $true
  } catch {
    try {
      [IO.Directory]::CreateDirectory($doneMarkDir) | Out-Null
      Write-AtomicText (Join-Path $doneMarkDir ($id + '.done')) ((Get-Date).ToString('o'))
      Log "$id : done ledger append blocked; marker written"
      $marked = $true
    } catch {
      throw ('Cannot persist done (append and marker failed): ' + $_.Exception.Message)
    }
  }
  if (-not $marked) { throw 'Cannot persist done' }
  $doneIds[$id] = $true
}
function Validate-Record($r, [string]$fileId) {
  if (-not $r -or $r.schema -ne 1 -or $r.id -cne $fileId -or -not (Valid-Id $fileId) -or
      $r.lane -cne $Lane -or $r.machine -cne $machine -or
      $r.commandJson -isnot [string] -or $r.commandHash -cne (Text-Hash $r.commandJson) -or
      $r.state -cnotin @('running','pending','delivered','uncertain') -or -not $r.started) {
    throw "Bad outbox record: $fileId (identity/hash/state)"
  }
  # Raw malformed command JSON is still an immutable claim with a reliable refusal receipt.
  # Validate its stored content hash, not the command parser's ability to accept it.
  if ($r.state -eq 'running') {
    if ($null -ne $r.receipt -or $r.delivery -ne 'none' -or $doneIds.ContainsKey($fileId)) { throw "Bad running claim: $fileId" }
  } else {
    $receipt = $r.receipt
    if (-not $receipt -or $receipt.id -cne $fileId -or $receipt.lane -cne $Lane -or
        $receipt.stdout -isnot [string] -or $receipt.stderr -isnot [string] -or
        $null -eq $receipt.exit -or $receipt.timedOut -isnot [bool] -or -not $receipt.started -or -not $receipt.finished -or
        $r.delivery -cnotin @('pending','delivered') -or
        ($r.state -eq 'pending' -and $r.delivery -ne 'pending') -or
        ($r.state -eq 'delivered' -and $r.delivery -ne 'delivered') -or
        ($r.state -eq 'uncertain' -and $receipt.uncertain -ne $true) -or
        ($r.delivery -eq 'pending' -and $doneIds.ContainsKey($fileId))) { throw "Bad outbox receipt: $fileId" }
  }
}
function Initialize-Outbox {
  # 1105 Q4: under the resident loop this function runs every $LoopSec, and both ledgers are
  # script-scoped -- WITHOUT clearing, the second pass sees its own first-pass entries and
  # throws 'Duplicate outbox identity' on the very first record (observed on example_a 23:07,
  # lane fail-closed and wedged). Both maps are rebuilt from disk below, so clearing is safe.
  $records.Clear()
  $doneIds.Clear()
  if (-not [IO.File]::Exists($doneFile)) { Write-AtomicText $doneFile '' }
  [IO.Directory]::CreateDirectory($doneMarkDir) | Out-Null
  foreach ($mf in Get-ChildItem -LiteralPath $doneMarkDir -Filter '*.done' -File) {
    $mid = $mf.BaseName
    if (-not (Valid-Id $mid)) { throw ('Bad done marker: ' + $mf.Name) }
    $doneIds[$mid] = $true
  }
  $doneDuplicates = 0
  foreach ($line in [IO.File]::ReadAllLines($doneFile)) {
    $id = $line.Trim()
    if ($id) {
      if (-not (Valid-Id $id)) { throw 'Bad done ledger; refusing execution' }
      if ($doneIds.ContainsKey($id)) { $doneDuplicates++; continue }
      $doneIds[$id] = $true
    }
  }
  if ($doneDuplicates -gt 0) { Log "$doneDuplicates duplicate done id(s) ignored (benign, no execution)" }
  # Validate the ENTIRE lane before any delivery or command execution.
  # 1106: one bad file must NOT fail-close the whole lane (1105 observed: a single
  # 'Duplicate outbox identity' wedged the example_a lane for 40 min). Quarantine the bad
  # file as an uncertain receipt -- Flush-Outbox delivers the explanation once, the
  # lane stays open for everyone else.
  foreach ($f in Get-ChildItem -LiteralPath $outboxDir -Filter '*.json') {
    if ($f.PSIsContainer) { Log ('QUARANTINED unexpected directory: ' + $f.Name); continue }
    try {
      $r = [IO.File]::ReadAllText($f.FullName, [Text.Encoding]::UTF8) | ConvertFrom-Json
      Validate-Record $r $f.BaseName
      if ($records.ContainsKey($r.id)) { throw 'Duplicate outbox identity' }
      $records[$r.id] = $r
    } catch {
      $qid = $f.BaseName
      if (-not $records.ContainsKey($qid)) {
        $nowIso = (Get-Date).ToString('o')
        $records[$qid] = [pscustomobject][ordered]@{
          schema = 1; id = $qid; machine = $machine; lane = $Lane
          commandJson = ''; commandHash = (Text-Hash '')
          state = 'uncertain'; delivery = 'pending'; started = $nowIso; receipt = $null
        }
        $records[$qid].receipt = [ordered]@{
          id = $qid; lane = $Lane; note = ''; exit = 4; timedOut = $false
          started = $nowIso; finished = $nowIso; stdout = ''
          stderr = ('QUARANTINED -- bad outbox file isolated, lane stays open: ' + $_.Exception.Message)
          uncertain = $true
        }
        Save-Record $records[$qid]
        Log ($qid + ' : QUARANTINED (single-file isolation)')
      }
    }
  }
  # Prove both creation and replacement work before creating any running claim.
  $probe = Join-Path $outboxDir ([guid]::NewGuid().ToString('N') + '.tmp')
  try { Write-AtomicText $probe 'create'; Write-AtomicText $probe 'replace' }
  finally { if ([IO.File]::Exists($probe)) { [IO.File]::Delete($probe) } }
  foreach ($r in @($records.Values)) {
    if ($r.state -eq 'running') {
      $r.state = 'uncertain'; $r.delivery = 'pending'
      $r.receipt = [ordered]@{
        id = $r.id; lane = $Lane; note = 'Recovered interrupted claim'; exit = 4; timedOut = $false
        started = $r.started; finished = (Get-Date).ToString('o'); stdout = ''
        stderr = 'UNCERTAIN -- interrupted running claim; execution may have completed. Manual reconciliation required; automatic re-execution refused.'
        uncertain = $true; commandHash = $r.commandHash
      }
      Save-Record $r
      Log "$($r.id) : UNCERTAIN (never age-retry)"
    }
    if ($r.delivery -eq 'delivered') { Mark-Done $r.id }
  }
}
function Flush-Outbox {
  # Runs BEFORE manifest GET, including when the manifest is 404/empty/id removed.
  foreach ($r in @($records.Values)) {
    if ($r.delivery -ne 'pending') { continue }
    $upload = Join-Path $outboxDir ([guid]::NewGuid().ToString('N') + '.upload.tmp')
    $errF = $upload + '.err.tmp'
    try {
      Write-AtomicText $upload ($r.receipt | ConvertTo-Json -Depth 10)
      $prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      try {
        $httpCode = ((& $curl -sS --max-time 60 --noproxy '*' -H "x-wb-token: $token" -X PUT --data-binary "@$upload" -o NUL -w '%{http_code}' "$BaseUrl/ul/$machine/$outRel/$($r.id).json" 2>$errF) | Out-String).Trim()
        $rc = $LASTEXITCODE
      } finally { $ErrorActionPreference = $prevEAP }
      if ($rc -eq 0 -and $httpCode -match '^2[0-9][0-9]$') {
        $r.delivery = 'delivered'
        if ($r.state -ne 'uncertain') { $r.state = 'delivered' }
        Save-Record $r
        Mark-Done $r.id
        Log "$($r.id) : exit=$($r.receipt.exit) delivered"
      } else { Log "$($r.id) : RESULT PUT failed rc=$rc http=$httpCode (receipt retained; retry delivery only)" }
    } finally {
      Remove-Item -LiteralPath $upload, $errF -Force -ErrorAction SilentlyContinue
    }
  }
}

# Original heartbeat fields and best-effort behavior retained; add delivery/uncertain counts.
function Send-Heartbeat([int]$pendingLeft, $lastCmd) {
  $f = $null
  try {
    $runAs = '?'; try { $runAs = [Security.Principal.WindowsIdentity]::GetCurrent().Name } catch {}
    # 1026: compute the self-hash with .NET instead of the Get-FileHash cmdlet.
    # Get-FileHash lives in the Microsoft.PowerShell.Utility module; when this poller is
    # started via Start-Process the PS 5.1 child inherits the parent's PSModulePath, where
    # the PS 7 module dirs shadow the PS 5.1 ones -> the cmdlet is not resolvable there.
    # The old try/catch swallowed that, pollerSha8 came out EMPTY, and the channel fixture's
    # 'heartbeat facts' assertion went red (a false red; the customer heartbeat was fine).
    # A plain .NET hash needs no module resolution -> identical value, any environment.
    $sha8 = ''
    try {
      $bytes = [IO.File]::ReadAllBytes($PSCommandPath)
      $sha = [Security.Cryptography.SHA256]::Create()
      try { $sha8 = ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','').Substring(0,8) }
      finally { $sha.Dispose() }
    } catch {}
    $wsVer = $null; $diskGb = $null; $svc = $false
    try {
      $ws = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
      if (Test-Path (Join-Path $ws 'publish-pipeline\config.json')) {
        $vf = Join-Path $ws 'publish-pipeline\VERSION.json'
        if (Test-Path $vf) {
          $mm = Select-String -Path $vf -Pattern '"version"\s*:\s*"([^"]+)"' | Select-Object -First 1
          if ($mm) { $wsVer = $mm.Matches[0].Groups[1].Value }
        }
      }
    } catch {}
    try { $svc = [bool](Get-NetTCPConnection -LocalPort 9876 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1) } catch {}
    try { $dr = Get-PSDrive -Name $PSScriptRoot.Substring(0,1) -ErrorAction SilentlyContinue; if ($dr) { $diskGb = [math]::Round($dr.Free/1GB,1) } } catch {}
    $hb = [ordered]@{
      machine = $machine; lane = $Lane; ts = (Get-Date).ToString('o'); runAs = $runAs
      pollerSha8 = $sha8; wsVer = $wsVer; svc9876 = $svc; diskFreeGb = $diskGb
      pendingLeft = $pendingLeft; lastCmd = $lastCmd
      pendingDelivery = @($records.Values | Where-Object { $_.delivery -eq 'pending' }).Count
      uncertain = @($records.Values | Where-Object { $_.state -eq 'uncertain' }).Count
    }
    $f = Join-Path $env:TEMP ([guid]::NewGuid().ToString('N') + '.wb-hb.tmp')
    [IO.File]::WriteAllText($f, ($hb | ConvertTo-Json -Depth 3 -Compress), [Text.UTF8Encoding]::new($false))
    $prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
      $hbHttp = ((& $curl -sS --max-time 30 --noproxy '*' -H "x-wb-token: $token" -X PUT --data-binary "@$f" -o NUL -w '%{http_code}' "$BaseUrl/ul/$machine/$hbRel" 2>$null) | Out-String).Trim()
      $hbRc = $LASTEXITCODE
    } finally { $ErrorActionPreference = $prevEAP }
    if ($hbRc -ne 0 -or $hbHttp -notmatch '^2[0-9][0-9]$') {
      $script:heartbeatFailed = $true
      Log "heartbeat PUT failed rc=$hbRc http=$hbHttp"
    }
  } catch { $script:heartbeatFailed = $true; Log ("heartbeat error: " + $_.Exception.Message) }
  finally { if ($f) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }
}
function Run-WithTimeout([string]$commandText, [int]$timeoutSec) {
  $full = '[Console]::OutputEncoding=[Text.UTF8Encoding]::new(); ' + $commandText
  $b64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($full))
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  # pwsh7-lane: prefer workspace portable pwsh7 for command bodies; 5.1 fallback stays until
  # every box is provisioned AND switched (ops book: PowerShell 7 portable). ASCII-ONLY.
  $exe7 = Join-Path (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'runtime') 'pwsh7\pwsh.exe'
  if (Test-Path -LiteralPath $exe7) { $psi.FileName = $exe7 } else { $psi.FileName = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
  $psi.Arguments = "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $b64"
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8; $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
  $p = [Diagnostics.Process]::Start($psi)
  try {
    $stdout = $p.StandardOutput.ReadToEndAsync(); $stderr = $p.StandardError.ReadToEndAsync()
    $timedOut = $false
    # 1029 B5: refresh the heartbeat every 5 minutes while a long command runs.
    $startedAt = Get-Date
    $lastBeat = Get-Date
    while ($true) {
      if ($p.WaitForExit(10000)) { break }
      if (((Get-Date) - $startedAt).TotalSeconds -ge $timeoutSec) { $timedOut = $true; break }
      if (((Get-Date) - $lastBeat).TotalMinutes -ge 5) {
        try { Send-Heartbeat ([int]$script:pendingLeft) $lastCmdInfo } catch {}
        $lastBeat = Get-Date
      }
    }
    if ($timedOut) {
      try { $p.Kill($true) } catch { try { $p.Kill() } catch {} }
      $p.WaitForExit(5000) | Out-Null
    }
    # 1023: never block on the async readers. A publish/test command spawns Chrome via WMI so the
    # browser is NOT a child of the command process; after the timeout kill it still holds the
    # inherited stdout/stderr pipe, so ReadToEndAsync completes only when that detached browser
    # exits. Waiting on .Result wedged the whole poll lane (heartbeat frozen, later commands never
    # dequeued) three times on 1023. Bounded wait + placeholder text keeps the receipt honest.
    $outText = ''; $errText = ''
    if ($stdout.Wait(5000)) { try { $outText = $stdout.Result } catch { $outText = '' } }
    else { $outText = '[output truncated: a detached child process still holds the stdout pipe]' }
    if ($stderr.Wait(5000)) { try { $errText = $stderr.Result } catch { $errText = '' } }
    else { $errText = '[stderr truncated: a detached child process still holds the stderr pipe]' }
    return @{ exit = $p.ExitCode; stdout = $outText; stderr = $errText; timedOut = $timedOut; spawn = $psi.FileName }
  } finally { $p.Dispose() }
}

# Safety expressions MUST remain unchanged (user lane).
# 1029 B4: anchor the user-lane whitelist at the START of the command and reject shell
# metacharacters. The old unanchored substring match let `Remove-Item ... # open-platform.js`
# through. The SYSTEM lane stopped using a raw-string blacklist in 1102 D6; see
# Test-SystemBrowser below (token-based, fail-closed).
# ASCII-ONLY: this file is parsed by PS 5.1 as ANSI on zh-CN boxes -- keep comments English.
$SHELL_META = '[;&|`]|\$\(|\b(iex|Invoke-Expression)\b|[\r\n]'
$WB_PATH = '(?:"[^"]*[\\/]|[^\s"]*[\\/])?'
$USER_WHITELIST = ('^\s*' + $WB_PATH + 'node(?:\.exe)?"?\s+' + $WB_PATH + 'index\.js"?\s+--(publish|login|probe|draft)(\s|$)' + '|^\s*' + $WB_PATH + 'node(?:\.exe)?"?\s+' + $WB_PATH + '(?:open-platform|geo[_-]?chrome)[A-Za-z0-9_.-]*\.js"?(\s|$)' + '|^\s*' + $WB_PATH + '(?:open-platform|geo[_-]?chrome)[A-Za-z0-9_.-]*\.js"?(\s|$)' + '|^\s*Start-ScheduledTask\s+' + '|^\s*' + $WB_PATH + 'sync_opencode_config\.ps1"?\s*$')

# === SYSTEM-GUARD-BEGIN ===
# 1102 D6: the SYSTEM lane used one regex over the raw string. That misses every shape
# where the executable is not written literally: quoted exe, Start-Process, a wildcard
# (`open-plat*.js`), `require('./open-platform')`, or a browser started from a nested
# PowerShell command. The lane runs as SYSTEM, so launching a browser there destroys the
# interactive user's DPAPI-bound login state -- a fail-closed scan is the right trade.
# Deviation from the plan: SHELL_META is NOT applied to SYSTEM. The adaptive window probe
# is itself a multi-line script queued to this lane; SHELL_META would refuse it and stop
# the whole publish window. Chaining is not a privilege boundary for an already-SYSTEM
# queue; the browser family is. That deviation is recorded in the fix plan (section 12).
# ASCII-ONLY: parsed by PS 5.1 as ANSI on zh-CN boxes.
# The marked block is extracted verbatim by test-poll-blacklist.js.
$SYSTEM_BROWSER_EXES = @('chrome.exe', 'chrome', 'msedge.exe', 'msedge', 'chromium.exe', 'chromium', 'firefox.exe', 'firefox')

function Split-CommandLine([string]$text) {
  # Quote-aware tokenizer. Commas/equals are NOT separators (paths and --flags stay whole).
  $out = New-Object System.Collections.Generic.List[string]
  $cur = New-Object System.Text.StringBuilder
  $quote = [char]0
  $has = $false
  foreach ($ch in $text.ToCharArray()) {
    if ($quote -ne [char]0) {
      if ($ch -eq $quote) { $quote = [char]0 } else { [void]$cur.Append($ch) }
    } elseif ($ch -eq '"' -or $ch -eq "'") { $quote = $ch; $has = $true }
    elseif ([char]::IsWhiteSpace($ch)) {
      if ($has) { $out.Add($cur.ToString()); [void]$cur.Clear(); $has = $false }
    } else { [void]$cur.Append($ch); $has = $true }
  }
  if ($has) { $out.Add($cur.ToString()) }
  return $out.ToArray()
}

function Get-CommandShape([string]$cmd) {
  # {exe,args} for the receipt: humans and the next script read WHAT ran, not a blob.
  $t = @(Split-CommandLine $cmd)
  if ($t.Count -eq 0) { return @{ exe = ''; args = @() } }
  $i = 0
  while ($i -lt $t.Count -and @('&', 'Start-Process', 'start') -contains [string]$t[$i]) { $i++ }
  if ($i -ge $t.Count) { $i = 0 }
  $exe = [string]$t[$i]
  $rest = @()
  if ($i + 1 -lt $t.Count) { $rest = @($t[($i + 1)..($t.Count - 1)]) }
  return @{ exe = $exe; args = $rest }
}

function Test-SystemBrowser([string]$cmd) {
  # Returns the offending fragment, or '' when nothing in the command can start a browser.
  # Scan a NORMALISED copy: quotes removed (so nested `'...\chrome.exe'` stops hiding),
  # backslashes -> slashes, lower-case. Command separators break tokens too, so
  # `require('./open-platform')` and `open-plat*.js` both become visible pieces.
  $norm = ($cmd -replace '["'']', ' ' -replace '\\', '/').ToLowerInvariant()
  $t = @($norm -split '[\s;|&(),=]+' | Where-Object { $_ })
  for ($i = 0; $i -lt $t.Count; $i++) {
    $tok = [string]$t[$i]
    $base = ($tok -split '/')[-1]
    if ($SYSTEM_BROWSER_EXES -contains $base) { return $tok }
    if ([regex]::IsMatch($base, '^open-[a-z0-9_.?*-]*\.js$')) { return $tok }
    if ([regex]::IsMatch($base, '^open-platform[a-z0-9_.?*-]*\.js$')) { return $tok }
    if ([regex]::IsMatch($base, '^geo[_-]?chrome[a-z0-9_.?*-]*\.js$')) { return $tok }
    if ([regex]::IsMatch($tok, 'open[-_]?platform|geo[_-]?chrome')) { return $tok }
    if ($base -eq 'index.js' -and ($i + 1) -lt $t.Count -and [regex]::IsMatch([string]$t[$i + 1], '^--(publish|login|probe|draft)')) { return ($tok + ' ' + [string]$t[$i + 1]) }
  }
  return ''
}
# === SYSTEM-GUARD-END ===

function Invoke-Poll {
  Initialize-Outbox
  Flush-Outbox
  $tmp = Join-Path $env:TEMP ([guid]::NewGuid().ToString('N') + '.wb-manifest.tmp')
  $hdrF = $tmp + '.hdr.tmp'
  $errF = $tmp + '.err.tmp'
  try {
    $usedWait = ($LongPollSec -gt 0 -and $script:manifestSeenMs -ge 0)
    $manifestUrl = Get-ManifestUrl $BaseUrl $inboxRel $LongPollSec $script:manifestSeenMs $script:manifestSeenLen
    $prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try {
      $httpCode = ((& $curl -sS --max-time 45 --noproxy '*' -D $hdrF -H "x-wb-token: $token" -o $tmp -w '%{http_code}' $manifestUrl 2>$errF) | Out-String).Trim()
      $rc = $LASTEXITCODE
    } finally { $ErrorActionPreference = $prevEAP }
    if ($rc -ne 0 -or ($httpCode -ne '200' -and $httpCode -ne '404' -and $httpCode -ne '204')) {
      Log "manifest GET rc=$rc http=$httpCode"; $script:pendingLeft = -1; return 1
    }
    if ($usedWait -and ($httpCode -eq '200' -or $httpCode -eq '204')) { $script:pollWaited = $true }
    if ($httpCode -eq '204') { return 0 }
    if ($httpCode -eq '404') { return 0 }
    # x-wb-manifest-ms binds the next wait to this exact version; a shelf without the header
    # (older build) leaves seenMs at -1, which keeps the classic sleep-based polling.
    if (Test-Path -LiteralPath $hdrF) {
      foreach ($line in @(Get-Content -LiteralPath $hdrF -Encoding ASCII -ErrorAction SilentlyContinue)) {
        if ($line -imatch '^x-wb-manifest-ms:\s*([0-9]+)') {
          $script:manifestSeenMs = [long]$Matches[1]
          $script:manifestSeenLen = (Get-Item -LiteralPath $tmp).Length
          break
        }
      }
    }
    $ids = @(Get-Content -LiteralPath $tmp | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -Unique)
    foreach ($id in $ids) { if (-not (Valid-Id $id)) { throw 'Bad manifest id; refusing execution' } }
    $ids = @($ids | Where-Object { -not $doneIds.ContainsKey($_) })
  } finally { Remove-Item -LiteralPath $tmp, $hdrF, $errF -Force -ErrorAction SilentlyContinue }
  $script:pendingLeft = $ids.Count
  $attempted = 0
  foreach ($id in $ids) {
    # An immutable id is never executed twice, even if the company replaces its contents.
    if ($records.ContainsKey($id)) { Log "$id : existing $($records[$id].state) claim; automatic execution refused"; continue }
    if ($attempted -ge $MaxPerRun) { break }
    $cmdFile = Join-Path $env:TEMP ([guid]::NewGuid().ToString('N') + '.wb-command.tmp')
    try {
      $prevEAP = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      try {
        & $curl -sS -f --max-time 30 --noproxy '*' -H "x-wb-token: $token" "$BaseUrl/dl/$inboxRel/$id.json" -o $cmdFile 2>$null | Out-Null
        $fetchRc = $LASTEXITCODE
      } finally { $ErrorActionPreference = $prevEAP }
      if ($fetchRc -ne 0 -or -not (Test-Path -LiteralPath $cmdFile)) { Log "$id : fetch failed, skip (retry next run)"; continue }
      $raw = [IO.File]::ReadAllText($cmdFile, [Text.Encoding]::UTF8)
    } finally { Remove-Item -LiteralPath $cmdFile -Force -ErrorAction SilentlyContinue }
    # Claim is flushed/renamed BEFORE parsing, policy checks or spawning a child.
    $started = (Get-Date).ToString('o')
    $record = [pscustomobject][ordered]@{
      schema = 1; id = $id; machine = $machine; lane = $Lane
      commandJson = $raw; commandHash = (Text-Hash $raw)
      state = 'running'; delivery = 'none'; started = $started; receipt = $null
    }
    Save-Record $record
    $records[$id] = $record; $attempted++
    $j = $null; $refuse = $null; $to = $DefaultTimeoutSec
    $shape = @{ exe = ''; args = @() }
    try {
      $j = $raw | ConvertFrom-Json
      if (-not $j -or $j.cmd -isnot [string] -or -not $j.cmd.Trim() -or ($j.id -and $j.id -cne $id)) { throw 'Missing cmd or mismatched id' }
      if ($j.timeoutSec) { $to = [int]$j.timeoutSec }
      if ($to -lt 1 -or $to -gt 2147483) { throw 'Invalid timeoutSec' }
      $shape = Get-CommandShape ([string]$j.cmd)
    } catch { $refuse = 'REFUSED-BAD-COMMAND -- ' + $_.Exception.Message }
    if (-not $refuse) {
      if ($Lane -eq 'user') {
        $cmdText = [string]$j.cmd
        if ([regex]::IsMatch($cmdText, $SHELL_META)) {
          $refuse = 'REFUSED-SHELL-META -- command chaining / subshell / newline is not allowed on the user lane; issue one command per queue item.'
        } elseif (-not [regex]::IsMatch($cmdText, $USER_WHITELIST)) {
          $refuse = ('REFUSED-NOT-WHITELISTED -- the user lane only runs browser-family commands (node ... index.js --publish/--login/--probe/--draft), Start-ScheduledTask and sync_opencode_config.ps1, and the command must START with that executable (a comment/mention later in the line does not qualify). Route general/read-only commands to the SYSTEM lane (wb_cmd without -Lane user).')
        }
      } else {
        $bad = Test-SystemBrowser ([string]$j.cmd)
        if ($bad) {
          $refuse = ('REFUSED-SYSTEM-BROWSER matched=' + $bad + ' -- this queue runs as SYSTEM; launching Chrome from here destroys the interactive user DPAPI-bound login state under publish-pipeline\profiles. Route it to the user lane instead: wb_cmd.ps1 -Lane user (whitelist-gated, runs as the desktop user). Legacy: one-shot task with -User <machine>\Administrator (cred_reg.ps1) or the MeshCentral console session.')
        }
      }
    }
    if ($refuse) {
      Log "$id : $($refuse.Split(' ')[0])"
      $r = @{ exit = 3; timedOut = $false; stdout = ''; stderr = $refuse }
    } else {
      Log "$id : running ($($j.note))"
      try { $r = Run-WithTimeout ([string]$j.cmd) $to }
      catch {
        # Process-start/capture errors cannot prove that no side effect occurred.
        $record.state = 'uncertain'
        $r = @{ exit = 4; timedOut = $false; stdout = ''; stderr = ('UNCERTAIN -- runner error; manual reconciliation required: ' + $_.Exception.Message) }
      }
    }
    $script:lastCmdInfo = [ordered]@{ id = $id; exit = $r.exit }
    $record.receipt = [ordered]@{
      id = $id; lane = $Lane; note = $j.note; exit = $r.exit; timedOut = $r.timedOut
      started = $started; finished = (Get-Date).ToString('o')
      stdout = $r.stdout; stderr = $r.stderr
      commandHash = $record.commandHash; uncertain = ($record.state -eq 'uncertain')
      # 1102 D6: structured terminal state. `commandJson` keeps the raw text; this says
      # what actually ran, so a refused/failed item is readable without reparsing quotes.
      command = [ordered]@{ exe = $shape.exe; args = @($shape.args) }
      spawnExe = $r.spawn
    }
    if ($record.state -ne 'uncertain') { $record.state = 'pending' }
    $record.delivery = 'pending'
    Save-Record $record  # FULL receipt, no truncation; disk failure stops further execution.
  }
  Flush-Outbox
  $script:pendingLeft = @($ids | Where-Object { -not $doneIds.ContainsKey($_) }).Count
  return 0
}

# 1105 Q4: resident loop. The scheduled task stays MINUTELY (it is the watchdog): every
# minute a -Loop-less instance checks the loop mutex -- a live loop exits it; a dead loop
# spawns a hidden -Loop replacement. The loop polls every $LoopSec (task scheduler cannot
# repeat faster than 60s, which is what made turn-based remote ops feel slow) and exits
# after 24h so the watchdog respawns a fresh process (memory hygiene). ASCII-ONLY (5.1 ANSI).
function Get-LoopCommand([string]$scriptPath, [hashtable]$parameters) {
  $json = $parameters | ConvertTo-Json -Compress
  $data = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($json))
  $quotedPath = $scriptPath.Replace("'", "''")
  $body = '$p=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String("{0}")) | ConvertFrom-Json; $a=@{{}}; $p.PSObject.Properties | ForEach-Object {{ $a[$_.Name]=$_.Value }}; & ''{1}'' @a -Loop' -f $data, $quotedPath
  return [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($body))
}
function Get-LoopMutexName([string]$dir, [string]$machineId, [string]$laneName) {
  $scope = [IO.Path]::GetFullPath($dir).TrimEnd('\','/').ToLowerInvariant() + '|' + $machineId.ToLowerInvariant() + '|' + $laneName
  return 'Global\WB-InboxPollLoop-' + (Text-Hash $scope)
}
$mutexName = Get-LoopMutexName $WbopsDir $machine $Lane
if (-not $Loop -and -not $Once) {
  $mtx = New-Object System.Threading.Mutex($false, $mutexName)
  $free = $false
  try {
    try { $free = $mtx.WaitOne(0) } catch [Threading.AbandonedMutexException] { $free = $true }
    if ($free) {
      $mtx.ReleaseMutex()
      $parameters = @{ BaseUrl=$BaseUrl; TokenFile=$TokenFile; MachineTokenFile=$MachineTokenFile; MachineFile=$MachineFile
        WbopsDir=$WbopsDir; Lane=$Lane; MaxPerRun=$MaxPerRun; DefaultTimeoutSec=$DefaultTimeoutSec; LoopSec=$LoopSec; LongPollSec=$LongPollSec }
      $encoded = Get-LoopCommand $PSCommandPath $parameters
      Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded" -WindowStyle Hidden
      Log 'loop instance spawned'
    }
  } catch { Log ('loop spawn failed: ' + $_.Exception.Message); exit 2 }
  finally { $mtx.Dispose() }
  exit 0
}
$loopMtx = $null; $ownsLoop = $false
try {
if ($Loop) {
  $loopMtx = New-Object System.Threading.Mutex($false, $mutexName)
  try { $ownsLoop = $loopMtx.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsLoop = $true }
  if (-not $ownsLoop) { Log 'loop already active'; exit 0 }
}
$loopBorn = Get-Date
while ($true) {
  if (((Get-Date) - $loopBorn).TotalHours -ge 24) { Log 'loop 24h self-exit (watchdog will respawn)'; exit 0 }

$laneLock = $null; $exitCode = 2; $pendingLeft = 0; $script:heartbeatFailed = $false; $script:pollWaited = $false
try {
  if (-not $token -or -not (Valid-Id $machine) -or $MaxPerRun -lt 1) { throw 'Bad identity/token/MaxPerRun' }
  [IO.Directory]::CreateDirectory($WbopsDir) | Out-Null
  try { $laneLock = [IO.File]::Open((Join-Path $WbopsDir ($doneName + '.lock')), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
  catch [IO.IOException] {
    if (($_.Exception.HResult -band 0xffff) -in @(32,33)) { Log 'lane busy; no execution or ledger access'; exit 0 }
    throw
  }
  [IO.Directory]::CreateDirectory($outboxDir) | Out-Null
  # 1029 B5: heartbeat immediately after taking the lane lock; long commands refresh it.
  if ($laneLock) { try { Send-Heartbeat 0 $lastCmdInfo } catch {} }
  $exitCode = Invoke-Poll
} catch { Log ('FAIL-CLOSED -- ' + $_.Exception.Message); $pendingLeft = -1; $exitCode = 2 }
finally {
  if ($laneLock) { Send-Heartbeat $pendingLeft $lastCmdInfo; $laneLock.Dispose() }
}
  if ($script:heartbeatFailed -and $exitCode -eq 0) { $exitCode = 1 }
  if ($Once) { break }
  # The shelf already held the request for LongPollSec when idle, so skipping the local
  # sleep is what turns a 15 s poll into ~immediate pickup. Old shelves never set the header,
  # so usedWait stays false and the classic sleep still applies.
  if ($script:pollWaited) { continue }
  Start-Sleep -Seconds $LoopSec
}
} finally {
  if ($ownsLoop) { $loopMtx.ReleaseMutex() }
  if ($loopMtx) { $loopMtx.Dispose() }
}
exit $exitCode
