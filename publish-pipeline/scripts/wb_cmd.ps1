# wb_cmd.ps1 -- COMPANY-side command-queue tool (plan A reverse ops channel, 20261009;
# 1013 extended: user lane, syncnow, -Tag, heartbeat display; 1106: structured ops, cursors,
# single-call submit+wait).
# The customer machine polls GET /dl/inbox/<machine>/ via its PublishCenter-InboxPoll task
# (legacy name WorkBuddy-InboxPoll; wb_poll_inbox.ps1) and PUTs results back; this tool only
# touches local files under
# D:/path/to/ops-share -- no HTTP from the company side is needed (inbound to the customer VLAN
# is blocked by the datacenter ACL, proven 1009h; polling out is the only direction that works).
#
# LANES (1013)
#   (default)     SYSTEM lane -> inbox\<machine>\ ; receipts return\<machine>\inbox-out\
#                 General + read-only forensics commands, executed as SYSTEM. Browser-family
#                 commands are HARD-REFUSED customer-side (DPAPI login-state wipe, 1012 incident).
#   -Lane user    USER lane -> inbox-user\<machine>\ ; receipts return\<machine>\inbox-user-out\
#                 Executed as the signed-in desktop user (task PublishCenter-InboxPollUser-<M>,
#                 legacy WorkBuddy-InboxPollUser-<M>; registrar: install_inbox_user_task.ps1).
#                 Whitelist-gated customer-side to:
#                 index.js --publish/--login/--probe/--draft, open-platform.js, geo_chrome.js,
#                 Start-ScheduledTask, sync_opencode_config.ps1. This is the canonical remote
#                 proxy-publish / proxy-authorize route (1013+); everything else stays SYSTEM.
#
# USAGE
#   new     : .\wb_cmd.ps1 -Action new -Cmd 'whoami' [-Note 'sanity'] [-TimeoutSec 300] [-Machine example_d] [-Tag ops]
#             Raw PowerShell stays the emergency escape hatch. Long payloads: -CmdFile <path>
#             reads the command from a UTF-8 file (1103). Use it whenever the caller is a PS 5.1
#             parent passing embedded quotes -- 5.1 native-arg passing mangles them (proven 1103:
#             task-rename cutover queueing died with a bogus -Lane validation error).
#   ops     : .\wb_cmd.ps1 -Action ops [-Json]
#             Lists the structured actions and their arguments (no queue write).
#   run     : .\wb_cmd.ps1 -Action run -Op task-state -OpArgs name=PublishCenter-InboxPoll [-Json]
#             Structured action: the script composes a fixed, validated command; callers pass
#             key=value arguments only and never build PowerShell text. Same lane/queue/receipt
#             contract as 'new'; the queue file records op + opArgs for attribution.
#   wait    : add -WaitSec 120 to run/new -> submit, wait locally for that command's terminal
#             receipt, then print ONE summary. No model round trips while waiting; a timeout
#             leaves the command queued (never cancels it) and exits 1.
#   userlane: .\wb_cmd.ps1 -Action new -Lane user -TimeoutSec 3600 -Tag pub -Cmd 'node <ws>\publish-pipeline\index.js --publish <batch>'
#   syncnow : .\wb_cmd.ps1 -Action syncnow [-Apply]
#             Queues Start-ScheduledTask for the newest ShareSync task: PublishCenter-ShareSync-Daily
#             first, legacy WorkBuddy-ShareSync-Daily fallback (pull specs/cli/updates now); -Apply
#             resolves PublishCenter-ShareSync-ApplyDaily, then legacy WorkBuddy-ShareSync-Apply task
#             (user-mode apply -- 1012b canonical: NEVER run -Apply inline on the SYSTEM queue).
#             Receipt proves STARTED only; completion shows up in heartbeat wsVer / board version.
#             1026: the apply script is shelf-gated (20h). -Apply right after a pull therefore
#             no-ops; the daily 04:10 task PublishCenter-ShareSync-ApplyDaily does the real work.
#             Emergency same-hour apply = run the script manually with -MinStageHours 0.
#   status  : .\wb_cmd.ps1 -Action status [-Machine example_d] [-Lane user] [-Since <cursor>]
#             Prints heartbeat age for BOTH lanes first (ONLINE <=15min), then this lane's queue.
#             -Ids cmd-x,cmd-y reads only those results (including receipts after queue cleanup).
#             -Since <cursor> emits only rows whose evidence changed after that cursor; the new
#             cursor is printed for the next poll (cursor is scoped to machine+lane).
#             -Summary / -Json omit full stdout/stderr; -ErrorsOnly projects terminal problems.
#             -WaitSec 120 waits locally for explicit IDs and prints ONCE; it never requeues.
#             Exit: 0=query complete (inspect state), 1=wait expired, 2=unreadable/cursor error.
#   clean   : .\wb_cmd.ps1 -Action clean [-Ids cmd-x,cmd-y] [-Done] [-Machine example_d] [-Lane user]
#             -Done cleans every command of THIS lane whose result file already exists.
#
# NOTES
#   - Trust boundary == channel token == this disk, on both lanes. Only queue what you
#     would run blind; the user lane additionally enforces the whitelist above.
#   - Failed receipt delivery retries ONLY transmission; interrupted running claims remain uncertain.
#   - Parallel sessions share the lanes: pass -Tag so command ids stay attributable.
#   - ASCII-only source (GBK trap on the two 5.1 spots left: poller body + MeshCentral
#     emergency terminal; the 8443 command body defaults to pwsh7 since 1106).
param(
  [ValidateSet('new','status','clean','syncnow','run','ops')] [string]$Action = 'status',
  [string]$Cmd,
  [string]$CmdFile = '',
  [string]$Op = '',
  [string[]]$OpArgs = @(),
  [string]$Note = '',
  [ValidateRange(1,2147483)] [int]$TimeoutSec = 300,
  [string]$Machine = 'longding',
  [ValidateSet('system','user')] [string]$Lane = 'system',
  [string]$Tag = '',
  [switch]$Apply,
  [string[]]$Ids,
  [string]$Since = '',
  [switch]$Done,
  [switch]$Json,
  [switch]$Summary,
  [switch]$ErrorsOnly,
  [ValidateRange(0,1800)] [int]$WaitSec = 0,
  [string]$ShareRoot  = 'D:/path/to/ops-share\deploy',
  [string]$ReturnRoot = 'D:/path/to/ops-share\wbops\return'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ($Machine -cnotmatch '^[a-z0-9][a-z0-9_-]{0,63}$') { throw 'Invalid machine identifier' }
if ($Ids) {
  $Ids = @($Ids | ForEach-Object { $_ -split ',' } | Select-Object -Unique)
  if ($Ids.Count -gt 100) { throw 'At most 100 command IDs per query' }
  foreach ($id in $Ids) { if ($id -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$') { throw 'Invalid command identifier' } }
}

# syncnow = a canned 'new' (1013). Start-ScheduledTask from SYSTEM is fine: the started task
# runs under ITS OWN principal, so the user-mode apply lands on the right profile (1012b).
if ($Action -eq 'syncnow') {
  # 1103 task-name migration: prefer PublishCenter-*, fall back to the legacy WorkBuddy-*
  # task that still exists on a machine until its cutover window has run.
  if ($Apply) {
    $Cmd  = '$t = Get-ScheduledTask -TaskName "PublishCenter-ShareSync-ApplyDaily" -ErrorAction SilentlyContinue; if (-not $t) { $t = Get-ScheduledTask -TaskName "WorkBuddy-ShareSync-ApplyDaily" -ErrorAction SilentlyContinue }; if (-not $t) { $t = Get-ScheduledTask -TaskName "WorkBuddy-ShareSync-MondayApply" -ErrorAction SilentlyContinue }; if (-not $t) { throw "no ShareSync apply task found" }; Start-ScheduledTask -InputObject $t'
    $Note = 'syncnow apply via newest ShareSync apply task (receipt=started only)'
  } else {
    $Cmd  = '$t = Get-ScheduledTask -TaskName "PublishCenter-ShareSync-Daily" -ErrorAction SilentlyContinue; if (-not $t) { $t = Get-ScheduledTask -TaskName "WorkBuddy-ShareSync-Daily" -ErrorAction SilentlyContinue }; if (-not $t) { throw "no ShareSync daily task found" }; Start-ScheduledTask -InputObject $t'
    $Note = 'syncnow pull via newest ShareSync daily task (receipt=started only)'
  }
  $Action = 'new'
  $Lane = 'system'
}

# 1106 action contract: raw text and structured ops never mix; wait is only meaningful where a
# terminal receipt can arrive, and cursors only make sense for status.
if ($Action -eq 'run' -and $OpArgs.Count -gt 0 -and -not $Op) { throw 'OpArgs requires Op' }
if ($Action -eq 'run' -and -not $Op) { throw 'run requires -Op (list them with -Action ops)' }
if ($Action -eq 'run' -and ($Cmd -or $CmdFile)) { throw 'run takes -Op/-OpArgs; use -Action new for raw -Cmd/-CmdFile' }
if ($Action -eq 'new' -and $Op) { throw 'new takes raw -Cmd; use -Action run for structured ops' }
if ($Since -and $Action -ne 'status') { throw 'Since is only supported for status' }
if ($WaitSec -gt 0) {
  if ($Action -eq 'status' -and -not $Ids) { throw 'WaitSec requires status with explicit Ids' }
  if ($Action -notin @('status','new','run')) { throw 'WaitSec is not supported for this action' }
}

$inboxDirName = if ($Lane -eq 'user') { 'inbox-user' } else { 'inbox' }
$outDirName   = if ($Lane -eq 'user') { 'inbox-user-out' } else { 'inbox-out' }
$inbox = Join-Path $ShareRoot ("{0}\{1}" -f $inboxDirName, $Machine)
$manifest = Join-Path $inbox 'manifest.txt'
$outDir = Join-Path $ReturnRoot ("{0}\{1}" -f $Machine, $outDirName)

# Cursor scope: a cursor is only valid for the machine+lane it came from, so a copy-paste
# mistake can never silently hide rows.
$scopeHash = [Security.Cryptography.SHA256]::Create()
try { $scopeBytes = $scopeHash.ComputeHash([Text.Encoding]::UTF8.GetBytes($Machine + '|' + $Lane)) } finally { $scopeHash.Dispose() }
$cursorScope = -join ($scopeBytes[0..3] | ForEach-Object { $_.ToString('x2') })

function Format-Cursor([long]$ticks) { return ('s' + $ticks + '-' + $cursorScope) }

function Parse-Cursor([string]$token) {
  if ($token -cnotmatch '^s([0-9]{1,19})-([0-9a-f]{8})$') { throw 'Invalid cursor format' }
  if ($Matches[2] -cne $cursorScope) { throw 'Cursor belongs to another machine or lane' }
  return [long]$Matches[1]
}

# 1013: heartbeat freshness is the ground truth for "is the machine (and which lane) alive".
# Files are written by the customer poller via PUT /ul/<machine>/heartbeat[-user].json.
function Show-Heartbeats {
  foreach ($hbName in @('heartbeat.json','heartbeat-user.json')) {
    $f = Join-Path $ReturnRoot ("{0}\{1}" -f $Machine, $hbName)
    if (-not (Test-Path $f)) {
      Write-Host ("[hb] {0}: none yet (poller pre-1013, or machine never polled since the update)" -f $hbName)
      continue
    }
    $ageMin = [math]::Round(((Get-Date) - (Get-Item $f).LastWriteTime).TotalMinutes)
    $mark = if ($ageMin -le 15) { 'ONLINE' } else { 'STALE/OFFLINE?' }
    $extra = ''
    try {
      $hb = Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json
      $extra = (' lane={0} wsVer={1} runAs={2} 9876={3} pendingLeft={4} poller={5}' -f `
        $hb.lane, $hb.wsVer, $hb.runAs, $hb.svc9876, $hb.pendingLeft, $hb.pollerSha8)
    } catch { $extra = ' (unparseable)' }
    Write-Host ("[hb] {0}: {1} age={2}min{3}" -f $hbName, $mark, $ageMin, $extra)
  }
}

function Get-CommandChanged([string]$id) {
  $ticks = [long]0
  $receipt = Join-Path $outDir ($id + '.json')
  $command = Join-Path $inbox ($id + '.json')
  if ([IO.File]::Exists($receipt)) { $ticks = [Math]::Max($ticks, [IO.File]::GetLastWriteTimeUtc($receipt).Ticks) }
  if ([IO.File]::Exists($command)) { $ticks = [Math]::Max($ticks, [IO.File]::GetLastWriteTimeUtc($command).Ticks) }
  return $ticks
}

function Read-CommandStatus([string]$id) {
  $receipt = Join-Path $outDir ($id + '.json')
  $command = Join-Path $inbox ($id + '.json')
  $row = [ordered]@{ id=$id; machine=$Machine; lane=$Lane; state='unknown'; terminal=$false; exit=$null; ms=$null; changed=(Get-CommandChanged $id); receipt=$null; detail='' }
  try {
    if ([IO.File]::Exists($receipt)) {
      $r = [IO.File]::ReadAllText($receipt) | ConvertFrom-Json -ErrorAction Stop
      if (-not $r -or $r.id -cne $id -or $null -eq $r.exit -or -not $r.finished) { throw 'Invalid receipt identity or terminal fields' }
      # 1106: receipts written before the lane split (the 1009 batch on example_d, 82 of them) carry
      # no lane field at all. Demanding equality read every one as 'unreadable' -> non-terminal, so
      # status printed "pending=84" on a lane that had been idle for hours and Wait-ForRows kept
      # polling for work that was already finished. Only an EXPLICIT other-lane receipt is foreign.
      if ($r.PSObject.Properties['lane'] -and [string]$r.lane -ne $Lane) { throw 'Receipt declares another lane' }
      $row.state = if ($r.uncertain) { 'uncertain' } elseif ($r.timedOut) { 'timeout' } elseif ($r.exit -eq 0) { 'ok' } else { 'failed' }
      $row.terminal = $true; $row.exit = $r.exit; $row.receipt = $receipt
      if ($r.started) { $row.ms = [math]::Max(0, [math]::Round(([datetime]$r.finished - [datetime]$r.started).TotalMilliseconds)) }
      if ($row.state -ne 'ok') {
        $detail = (([string]$r.stderr) -replace '\s+', ' ').Trim()
        $row.detail = $detail.Substring(0, [Math]::Min(300, $detail.Length))
      }
      if (-not $Summary -and -not $Json) {
        $out = (([string]$r.stdout) -replace '\s+', ' ').Trim()
        $row.output = $out.Substring(0, [Math]::Min(180, $out.Length))
      }
    } elseif ([IO.File]::Exists($command)) {
      $j = [IO.File]::ReadAllText($command) | ConvertFrom-Json -ErrorAction Stop
      if (-not $j -or $j.id -cne $id) { throw 'Invalid queued command identity' }
      $row.state = 'awaiting-result'
    }
  } catch { $row.state = 'unreadable'; $row.terminal = $false; $row.detail = $_.Exception.Message }
  return [pscustomobject]$row
}

# Shared local wait: file notifications plus a bounded poll, no queue writes. Callers decide
# what to print and what exit code the result deserves.
function Wait-ForRows([string[]]$targets, [int]$waitSec) {
  $watcher = $null
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $readError = $false; $expired = $false; $rows = @(); $unfinished = 0
  try {
    if ($waitSec -gt 0 -and [IO.Directory]::Exists($ReturnRoot)) {
      $watcher = [IO.FileSystemWatcher]::new($ReturnRoot, '*.json')
      $watcher.IncludeSubdirectories = $true
    }
    while ($true) {
      $rows = @($targets | ForEach-Object { Read-CommandStatus $_ })
      $readError = @($rows | Where-Object { $_.state -eq 'unreadable' }).Count -gt 0
      $unfinished = @($rows | Where-Object { -not $_.terminal }).Count
      if ($readError -or $unfinished -eq 0 -or $waitSec -eq 0) { break }
      $remaining = [int]($waitSec * 1000 - $clock.ElapsedMilliseconds)
      if ($remaining -le 0) { $expired = $true; break }
      $waitMs = [Math]::Min(1000, $remaining)
      if ($watcher) { $null = $watcher.WaitForChanged([IO.WatcherChangeTypes]::All, $waitMs) }
      else { [Threading.Thread]::Sleep($waitMs) }
    }
  } finally { if ($watcher) { $watcher.Dispose() } }
  return [pscustomobject]@{ rows=@($rows); readError=$readError; expired=$expired; unfinished=$unfinished }
}

# Structured op catalogue. Every snippet is fixed text with validated {{placeholders}}; it must
# stay path-neutral because it executes on the external machine, not here.
function Get-OpSpecs {
  $whoamiCmd = @'
$u = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
[ordered]@{ user = $u; host = $env:COMPUTERNAME; ps = $PSVersionTable.PSVersion.ToString(); now = (Get-Date).ToString('o'); boot = $os.LastBootUpTime.ToString('o'); uptimeMin = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalMinutes) } | ConvertTo-Json -Compress
'@
  $taskStateCmd = @'
$t = Get-ScheduledTask -TaskName '{{name}}' -ErrorAction Stop
$i = Get-ScheduledTaskInfo -TaskName '{{name}}' -ErrorAction Stop
$last = if ($i.LastRunTime.Year -lt 1990) { $null } else { $i.LastRunTime.ToString('o') }
$next = if ($i.NextRunTime.Year -lt 1990) { $null } else { $i.NextRunTime.ToString('o') }
[ordered]@{ name = $t.TaskName; state = $t.State.ToString(); lastRun = $last; lastResult = $i.LastTaskResult; nextRun = $next; missed = $i.NumberOfMissedRuns } | ConvertTo-Json -Compress
'@
  $taskStartCmd = @'
Start-ScheduledTask -TaskName '{{name}}' -ErrorAction Stop
Start-Sleep -Milliseconds 300
$t = Get-ScheduledTask -TaskName '{{name}}' -ErrorAction Stop
'[op] started task=' + $t.TaskName + ' state=' + $t.State.ToString()
'@
  $tasksCmd = @'
$p = '{{prefix}}'
$all = @(Get-ScheduledTask | Where-Object {
  if ($p) { $_.TaskName -like ($p + '*') } else { $_.TaskName -like 'PublishCenter-*' -or $_.TaskName -like 'WorkBuddy-*' }
} | ForEach-Object { [ordered]@{ name = $_.TaskName; state = $_.State.ToString() } })
[ordered]@{ count = $all.Count; tasks = $all } | ConvertTo-Json -Depth 3 -Compress
'@
  $svcHealthCmd = @'
try { $r = Invoke-RestMethod -Uri ('http://127.0.0.1:{{port}}/api/version?brief=1') -TimeoutSec 5 -UseBasicParsing -ErrorAction Stop }
catch { '[op] UNHEALTHY port={{port}} ' + $_.Exception.Message; exit 3 }
'[op] OK port={{port}} ' + ($r | ConvertTo-Json -Compress -Depth 4)
'@
  $diskCmd = @'
$d = Get-PSDrive -Name '{{drive}}' -ErrorAction Stop
[ordered]@{ drive = $d.Name; freeGB = [math]::Round($d.Free / 1GB, 1); usedGB = [math]::Round($d.Used / 1GB, 1); freePct = [math]::Round(100 * $d.Free / ($d.Free + $d.Used), 1) } | ConvertTo-Json -Compress
'@
  return [ordered]@{
    'whoami'     = @{ timeout = 60;  required = @(); defaults = @{}; cmd = $whoamiCmd }
    'task-state' = @{ timeout = 60;  required = @('name'); defaults = @{}; cmd = $taskStateCmd }
    'task-start' = @{ timeout = 120; required = @('name'); defaults = @{}; cmd = $taskStartCmd }
    'tasks'      = @{ timeout = 120; required = @(); defaults = @{ prefix = '' }; cmd = $tasksCmd }
    'svc-health' = @{ timeout = 60;  required = @(); defaults = @{ port = '9876' }; cmd = $svcHealthCmd }
    'disk'       = @{ timeout = 60;  required = @(); defaults = @{ drive = 'D' }; cmd = $diskCmd }
  }
}

$opArgRules = @{
  name   = '^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$'
  port   = '^[0-9]{1,5}$'
  drive  = '^[A-Za-z]$'
  prefix = '^[A-Za-z0-9._-]{0,59}$'
}

function Resolve-Op([string]$name, [string[]]$pairs) {
  if ($name -cnotmatch '^[a-z][a-z0-9-]{0,23}$') { throw ('Invalid op name: ' + $name) }
  $specs = Get-OpSpecs
  if (-not $specs.Contains($name)) { throw ('Unknown op: ' + $name + ' (list them with -Action ops)') }
  $spec = $specs[$name]
  $values = @{}
  foreach ($key in $spec.defaults.Keys) { $values[$key] = [string]$spec.defaults[$key] }
  $seen = @{}
  foreach ($pair in @($pairs)) {
    if (-not $pair) { continue }
    if ($pair -cnotmatch '^([a-z][a-z0-9]{0,23})=(.{0,200})$') { throw ('Invalid op argument (need key=value): ' + $pair) }
    $key = $Matches[1]; $value = $Matches[2]
    if (-not $opArgRules.ContainsKey($key)) { throw ('Unknown op argument: ' + $key) }
    if ($seen.ContainsKey($key)) { throw ('Duplicate op argument: ' + $key) }
    $seen[$key] = $true
    $values[$key] = $value
  }
  foreach ($key in $spec.required) { if (-not $values.ContainsKey($key)) { throw ('Missing required op argument: ' + $key) } }
  foreach ($key in @($values.Keys)) {
    if ($values[$key] -cnotmatch $opArgRules[$key]) { throw ('Invalid value for op argument ' + $key) }
  }
  if ($values.ContainsKey('port')) {
    $portValue = [int]$values['port']
    if ($portValue -lt 1 -or $portValue -gt 65535) { throw 'Port out of range' }
  }
  if ($values.ContainsKey('drive')) { $values['drive'] = $values['drive'].ToUpperInvariant() }
  $command = [string]$spec.cmd
  foreach ($key in @($values.Keys)) { $command = $command.Replace('{{' + $key + '}}', [string]$values[$key]) }
  if ($command -match '\{\{[a-z]') { throw 'Unresolved op placeholder' }
  return [pscustomobject]@{ cmd = $command; args = $values; timeout = [int]$spec.timeout }
}

if ($Action -eq 'ops') {
  $specs = Get-OpSpecs
  $items = @()
  foreach ($name in $specs.Keys) {
    $argsText = @($specs[$name].required) + @($specs[$name].defaults.Keys | ForEach-Object { $_ + '=' + $specs[$name].defaults[$_] })
    $items += [pscustomobject][ordered]@{ name = $name; timeoutSec = [int]$specs[$name].timeout; args = @($argsText) }
  }
  if ($Json) { [ordered]@{ ops = @($items) } | ConvertTo-Json -Depth 4 -Compress }
  else { foreach ($item in $items) { Write-Host ('{0,-11} timeout={1,3}s  args: {2}' -f $item.name, $item.timeoutSec, ($item.args -join ' ')) } }
  exit 0
}

if ($Action -eq 'new' -or $Action -eq 'run') {
  $cmdText = ''
  $opName = ''
  $opArgsUsed = $null
  $timeout = $TimeoutSec
  if ($Action -eq 'run') {
    $resolved = Resolve-Op $Op $OpArgs
    $cmdText = $resolved.cmd
    $opName = $Op
    $opArgsUsed = $resolved.args
    if (-not $PSBoundParameters.ContainsKey('TimeoutSec')) { $timeout = $resolved.timeout }
  } else {
    if ($CmdFile) {
      if (-not (Test-Path -LiteralPath $CmdFile)) { Write-Host "[cmd] FAILED: CmdFile not found: $CmdFile"; exit 2 }
      $Cmd = (Get-Content -LiteralPath $CmdFile -Raw -Encoding UTF8).TrimEnd()
    }
    if (-not $Cmd) { Write-Host '[cmd] -Cmd required'; exit 2 }
    $cmdText = $Cmd
  }
  if (-not (Test-Path $inbox)) { New-Item -ItemType Directory -Force $inbox | Out-Null }
  $tagPart = ''
  if ($Tag) {
    $clean = [regex]::Replace($Tag, '[^A-Za-z0-9-]', '')
    if ($clean) { $tagPart = '-' + $clean.ToLower() }
  }
  # 1029 B3: id used to stop at seconds; two commands in the same second overwrote each
  # other while both printed "queued". Add a 4-char random suffix and assert no collision.
  $rand = -join ((48..57) + (97..122) | Get-Random -Count 4 | ForEach-Object { [char]$_ })
  $id = 'cmd-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + $rand + $tagPart
  $file = Join-Path $inbox "$id.json"
  if (Test-Path -LiteralPath $file) { Write-Host "[cmd] FAILED: id collision, retry ($id)"; exit 4 }
  $record = [ordered]@{ id = $id; lane = $Lane; cmd = $cmdText; note = $Note; timeoutSec = $timeout; created = (Get-Date).ToString('o') }
  if ($opName) { $record.Add('op', $opName); $record.Add('opArgs', $opArgsUsed) }
  $record | ConvertTo-Json -Depth 5 | Set-Content -Path $file -Encoding UTF8
  # manifest may be momentarily held by the HTTP server while a customer poll reads it;
  # retry briefly, and fail LOUDLY (the command file alone would never be picked up)
  $ok = $false
  for ($try = 1; $try -le 10; $try++) {
    try { Add-Content -Path $manifest -Value $id -Encoding ascii; $ok = $true; break }
    catch { Start-Sleep -Milliseconds 500 }
  }
  if (-not $ok) { Write-Host "[cmd] FAILED: manifest locked, command NOT queued (file left at $file for forensics)"; exit 4 }
  if (-not $Json) {
    Write-Host ("[cmd] queued {0} lane={1} (note: {2}) - customer picks it up within its poll interval" -f $id, $Lane, $Note)
  }
  # One-call mode: submit, wait locally, emit a single summary. A timeout never cancels or
  # requeues the command; it just reports that the terminal receipt has not arrived yet.
  $wait = Wait-ForRows @($id) $WaitSec
  $problemCount = @(@($wait.rows) | Where-Object { $_.state -in @('failed','timeout','uncertain','unreadable') }).Count
  $cursor = Format-Cursor (Get-CommandChanged $id)
  if ($Json) {
    [ordered]@{ machine=$Machine; lane=$Lane; id=$id; cursor=$cursor; queried=1; unchanged=0; unfinished=$wait.unfinished; problems=$problemCount; waitExpired=$wait.expired; items=@($wait.rows) } | ConvertTo-Json -Depth 6 -Compress
  } elseif ($WaitSec -gt 0) {
    foreach ($obj in @($wait.rows)) {
      Write-Host ('{0} [{1}] exit={2} ms={3} {4}' -f $obj.id, $obj.state, $obj.exit, $obj.ms, $obj.detail)
      if ($obj.output) { Write-Host $obj.output }
    }
    Write-Host ('[cmd] queried=1 pending={0} problems={1} waitExpired={2} cursor={3}' -f $wait.unfinished, $problemCount, $wait.expired, $cursor)
  }
  if ($wait.readError) { exit 2 }
  if ($wait.expired) { exit 1 }
  exit 0
}

if ($Action -eq 'status') {
  $selected = if ($Ids) { @($Ids) } elseif ([IO.Directory]::Exists($inbox)) {
    @(Get-ChildItem -LiteralPath $inbox -Filter 'cmd-*.json' -File | Sort-Object Name | Select-Object -ExpandProperty BaseName)
  } else { @() }
  $sinceTicks = [long]0; $hasSince = $false
  if ($Since) {
    try { $sinceTicks = Parse-Cursor $Since; $hasSince = $true }
    catch {
      if ($Json) { [ordered]@{ machine=$Machine; lane=$Lane; error=$_.Exception.Message } | ConvertTo-Json -Compress }
      else { Write-Host ('[cmd] FAILED: ' + $_.Exception.Message) }
      exit 2
    }
  }
  $wait = Wait-ForRows $selected $WaitSec
  $rows = @($wait.rows)
  $unfinished = [int]$wait.unfinished
  $problems = @($rows | Where-Object { $_.state -in @('failed','timeout','uncertain','unreadable') })
  # Watermark over the FULL row set so a filtered response still advances the cursor; a cursor
  # never moves backwards even when nothing changed.
  $watermark = [long]0
  foreach ($row in $rows) { if ([long]$row.changed -gt $watermark) { $watermark = [long]$row.changed } }
  $cursorTicks = [Math]::Max($watermark, $sinceTicks)
  $cursor = Format-Cursor $cursorTicks
  $changedRows = @()
  if ($hasSince) { $changedRows = @($rows | Where-Object { [long]$_.changed -gt $sinceTicks }) } else { $changedRows = @($rows) }
  $unchanged = @($rows).Count - @($changedRows).Count
  $visible = if ($ErrorsOnly) { @($changedRows | Where-Object { $_.state -in @('failed','timeout','uncertain','unreadable') }) } else { @($changedRows) }
  if ($Json) {
    $sinceEcho = if ($hasSince) { $Since } else { $null }
    [ordered]@{ machine=$Machine; lane=$Lane; cursor=$cursor; since=$sinceEcho; queried=$rows.Count; unchanged=$unchanged; unfinished=$unfinished; problems=$problems.Count; waitExpired=$wait.expired; items=@($visible) } | ConvertTo-Json -Depth 6 -Compress
  } else {
    if (-not $Summary -and -not $Ids) { Show-Heartbeats }
    foreach ($row in $visible) {
      Write-Host ('{0} [{1}] exit={2} ms={3} {4}' -f $row.id, $row.state, $row.exit, $row.ms, $row.detail)
      if ($row.output) { Write-Host $row.output }
      if ($row.receipt -and $Summary) { Write-Host ('  receipt=' + $row.receipt) }
    }
    Write-Host ('[cmd] queried={0} pending={1} problems={2} waitExpired={3} unchanged={4} cursor={5}' -f $rows.Count, $unfinished, $problems.Count, $wait.expired, $unchanged, $cursor)
  }
  if ($wait.readError) { exit 2 }
  if ($wait.expired) { exit 1 }
  exit 0
}

if ($Action -eq 'clean') {
  if (-not (Test-Path $inbox)) { exit 0 }
  $targets = @()
  if ($Done) {
    Get-ChildItem $inbox -Filter 'cmd-*.json' | ForEach-Object {
      $j = Get-Content $_.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
      if (Test-Path (Join-Path $outDir ($j.id + '.json'))) { $targets += $j.id }
    }
  } elseif ($Ids) { $targets = @($Ids) }
  else { Write-Host '[cmd] clean needs -Ids or -Done'; exit 2 }
  foreach ($t in $targets) {
    $f = Join-Path $inbox ($t + '.json')
    if (Test-Path $f) { Remove-Item $f -Force }
    if (Test-Path $manifest) {
      $keep = @(Get-Content $manifest | Where-Object { $_.Trim() -and $_.Trim() -ne $t })
      $ok = $false
      for ($try = 1; $try -le 10; $try++) {
        try { Set-Content -Path $manifest -Value $keep -Encoding ascii; $ok = $true; break }
        catch { Start-Sleep -Milliseconds 500 }
      }
      if (-not $ok) { Write-Host "[cmd] WARN: manifest rewrite locked for $t"; continue }
    }
    Write-Host ("[cmd] cleaned {0}" -f $t)
  }
  exit 0
}
