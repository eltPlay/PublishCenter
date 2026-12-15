# test_wb_channel.ps1 -- isolated E2E fixture for the reverse ops channel.
# Only TEMP roots, fake token, localhost ephemeral ports and harmless counter commands.
# Own node processes/PIDs only; no production interfaces, tasks, browsers or restarts.
# ASCII-only Windows PowerShell 5.1 source; generated fixtures use explicit UTF-8.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = Join-Path $repoRoot 'runtime\node\node.exe'
$server = Join-Path $PSScriptRoot 'deploy_http_server.js'
# Since 1026 the strict-mode default comes from the company machine's config.json
# (deployHttp.requireMachineTokens). Pin the fixture to lenient explicitly, otherwise
# this suite passes on a fresh box and fails on the production company machine.
$env:WB_REQUIRE_MACHINE_TOKENS = '0'
$poller = Join-Path $PSScriptRoot 'wb_poll_inbox.ps1'
$wbcmd = Join-Path $PSScriptRoot 'wb_cmd.ps1'
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$parseErrors = $null
$pollerAst = [Management.Automation.Language.Parser]::ParseFile($poller, [ref]$null, [ref]$parseErrors)
if ($parseErrors.Count -or @($pollerAst.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'Once' }).Count -ne 1) {
  throw 'Unsafe poller fixture: explicit Once mode unavailable; no child started'
}
$script:pass = 0; $script:fail = 0
$owned = [Collections.Generic.List[Diagnostics.Process]]::new()
function Check([string]$name, [bool]$cond, [string]$detail = '') {
  if ($cond) { $script:pass++; Write-Host ("  ok   {0}" -f $name) }
  else { $script:fail++; Write-Host ("  FAIL {0}  {1}" -f $name, (($detail -replace '\s+', ' ').Trim())) }
}
function ParseCheck([string]$file) {
  $errs = $null
  [void][Management.Automation.Language.Parser]::ParseFile($file, [ref]$null, [ref]$errs)
  Check ('parse ' + (Split-Path $file -Leaf)) ($null -eq $errs -or $errs.Count -eq 0) (($errs | ForEach-Object { $_.Message }) -join '; ')
}
function Write-Text([string]$file, [string]$text) { [IO.File]::WriteAllText($file, $text, [Text.UTF8Encoding]::new($false)) }
function Read-Receipt([string]$dir, [string]$id) {
  $f = Join-Path $dir ($id + '.json')
  if (-not (Test-Path -LiteralPath $f)) { return $null }
  return ([IO.File]::ReadAllText($f, [Text.Encoding]::UTF8) | ConvertFrom-Json)
}
function Write-CmdFile([string]$dir, [string]$id, [string]$cmd, [string]$note, [int]$timeout = 60) {
  Write-Text (Join-Path $dir ($id + '.json')) ([ordered]@{ id = $id; cmd = $cmd; note = $note; timeoutSec = $timeout } | ConvertTo-Json)
}
function Set-Manifest([string]$lane, [string[]]$ids) {
  $dir = if ($lane -eq 'user') { $usrIn } else { $sysIn }
  $text = if ($ids.Count) { ($ids -join "`r`n") + "`r`n" } else { '' }
  Write-Text (Join-Path $dir 'manifest.txt') $text
}
function Counter-Cmd([string]$name, [string]$suffix = '') {
  # Append-only counter makes duplicate execution visible, not hidden by overwrites.
  # Record the fixture child PID before the counter, for exact-handle teardown of waits.
  return ("[IO.File]::WriteAllText('$T\$name.pid', [string]`$PID); [IO.File]::AppendAllText('$T\$name.count', '1'); " + $suffix)
}
function Track-CommandProcess([string]$name) {
  $childId = [int][IO.File]::ReadAllText("$T\$name.pid")
  $child = [Diagnostics.Process]::GetProcessById($childId)
  $null = $child.Handle
  $owned.Add($child)
}
function Count-Runs([string]$name) {
  $f = "$T\$name.count"
  if (-not [IO.File]::Exists($f)) { return 0 }
  return [IO.File]::ReadAllText($f).Length
}
function Done-Has([string]$id, [string]$lane = 'system') {
  $f = if ($lane -eq 'user') { "$T\wbops\inbox-user-done.txt" } else { "$T\wbops\inbox-done.txt" }
  return ((Test-Path $f) -and (@(Get-Content $f) -contains $id))
}
function Start-Owned([string]$exe, [string[]]$arguments) {
  $key = [guid]::NewGuid().ToString('N')
  $p = Start-Process -FilePath $exe -WindowStyle Hidden -PassThru -ArgumentList $arguments -RedirectStandardOutput "$T\$key.stdout" -RedirectStandardError "$T\$key.stderr"
  $null = $p.Handle  # Retain the native handle so .NET can retrieve ExitCode after exit.
  $p | Add-Member -NotePropertyName FixtureStdout -NotePropertyValue "$T\$key.stdout"
  $p | Add-Member -NotePropertyName FixtureStderr -NotePropertyValue "$T\$key.stderr"
  $owned.Add($p)
  return $p
}
function Await-Process($p, [int]$ms = 90000) {
  if (-not $p.WaitForExit($ms)) { throw "Own fixture process timeout pid=$($p.Id)" }
  $p.WaitForExit()
  $rc = $p.ExitCode
  if ($null -eq $rc -or $rc -ne 0) {
    Write-Host ("own process pid={0} rc={1}" -f $p.Id, $rc)
    foreach ($file in @($p.FixtureStdout, $p.FixtureStderr)) {
      try { Write-Host ([IO.File]::ReadAllText($file)) } catch {}
    }
  }
  return $rc
}
function Wait-Condition([scriptblock]$condition, $process, [int]$ms = 15000) {
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($clock.ElapsedMilliseconds -lt $ms) {
    if (& $condition) { return $true }
    # A bounded wait on OUR process handle, not blind Start-Sleep/polling production.
    if ($process.WaitForExit(50)) { return (& $condition) }
  }
  return $false
}
function Start-Poller([string[]]$extraArgs = @()) {
  return (Start-Owned $psExe (@('-NoProfile','-ExecutionPolicy','Bypass','-File', "`"$poller`"", '-Once', '-BaseUrl', $baseUrl,
    '-TokenFile', "`"$T\token.txt`"", '-MachineTokenFile', "`"$T\wbops\machine-token.txt`"",
    '-MachineFile', "`"$T\wbops\machine.txt`"", '-WbopsDir', "`"$T\wbops`"") + $extraArgs))
}
function Run-Poller([string[]]$extraArgs = @()) { return (Await-Process (Start-Poller $extraArgs)) }
function Invoke-WbCmd([string[]]$arguments) {
  $prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try {
    $output = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $wbcmd @arguments 2>&1) -join "`n"
    return @{ rc = $LASTEXITCODE; output = $output }
  } finally { $ErrorActionPreference = $prev }
}
function Proxy-Mode([string]$mode) { Write-Text "$T\mode.txt" $mode }
function Save-FixtureRecord([string]$id, [string]$state, [string]$cmd) {
  $raw = [ordered]@{ id = $id; cmd = $cmd; note = 'seeded claim'; timeoutSec = 60 } | ConvertTo-Json
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $hash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($raw)))).Replace('-','').ToLowerInvariant() }
  finally { $sha.Dispose() }
  $r = [ordered]@{ schema = 1; id = $id; machine = 'testmach'; lane = 'system'; commandJson = $raw; commandHash = $hash
    state = $state; delivery = 'none'; started = '2000-01-01T00:00:00Z'; receipt = $null }
  Write-Text "$T\wbops\inbox-outbox\$id.json" ($r | ConvertTo-Json -Depth 10)
}

Write-Host '== [1] parse checks'
foreach ($f in @($poller, $wbcmd, (Join-Path $PSScriptRoot 'install_inbox_user_task.ps1'),
  (Join-Path $PSScriptRoot 'pull_geo_hotfix.ps1'), (Join-Path $PSScriptRoot 'sync_deploy_share.ps1'),
  (Join-Path $PSScriptRoot 'issue_machine_token.ps1'), $PSCommandPath)) {
  if (Test-Path $f) { ParseCheck $f } else { Check ('exists ' + (Split-Path $f -Leaf)) $false 'file missing' }
}
foreach ($f in @($poller, (Join-Path $PSScriptRoot 'issue_machine_token.ps1'), $PSCommandPath)) {
  $bytes = [IO.File]::ReadAllBytes($f)
  $offset = if ($bytes.Length -ge 3 -and $bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191) { 3 } else { 0 }
  Check ('ASCII body (optional UTF-8 BOM) ' + (Split-Path $f -Leaf)) (@($bytes | Select-Object -Skip $offset | Where-Object { $_ -gt 127 }).Count -eq 0)
}

$T = Join-Path $env:TEMP ('wb-channel-test-' + [guid]::NewGuid().ToString('N'))
$srv = $null; $proxy = $null
try {
  New-Item -ItemType Directory -Force $T, "$T\ops\testmach", "$T\ops\tokens", "$T\share\inbox\testmach", "$T\share\inbox-user\testmach", "$T\wbops" | Out-Null
  Write-Text "$T\token.txt" ('fixture-' + [guid]::NewGuid().ToString('N'))
  $machToken = 'mach-' + [guid]::NewGuid().ToString('N')
  Write-Text "$T\ops\tokens\testmach.txt" $machToken
  Write-Text "$T\wbops\machine.txt" 'testmach'
  $sysIn = "$T\share\inbox\testmach"; $usrIn = "$T\share\inbox-user\testmach"
  $sysOut = "$T\ops\return\testmach\inbox-out"; $usrOut = "$T\ops\return\testmach\inbox-user-out"
  # OS allocates a currently free ephemeral port; never use production's default port.
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start(); $port = $listener.LocalEndpoint.Port; $listener.Stop()
  $srv = Start-Owned $node @("`"$server`"", '--listen', '127.0.0.1', '--port', "$port", '--ops-root', "`"$T\ops`"", '--share-root', "`"$T\share`"", '--token-file', "`"$T\token.txt`"", '--machine-token-dir', "`"$T\ops\tokens`"")
  $up = Wait-Condition {
    try { return ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 -Uri "http://127.0.0.1:$port/health").StatusCode -eq 200) } catch { return $false }
  } $srv
  Check 'server /health up' $up "port=$port"
  if (-not $up) { throw 'Fixture server unavailable' }

  # TEMP-only fault proxy forwards to the REAL channel implementation on localhost.
  # Modes affect receipt PUT only, preserving heartbeat and manifest behavior.
  $proxySource = @'
'use strict';
const http = require('http'), fs = require('fs'), path = require('path');
const root = process.argv[2], upstream = Number(process.argv[3]);
const s = http.createServer((req, res) => {
  const isReceipt = req.method === 'PUT' && /\/inbox(?:-user)?-out\//.test(req.url);
  const isHeartbeat = req.method === 'PUT' && /\/heartbeat(?:-user)?\.json$/.test(req.url);
  const mode = fs.readFileSync(path.join(root, 'mode.txt'), 'utf8').trim();
  fs.appendFileSync(path.join(root, 'requests.jsonl'), JSON.stringify({method:req.method,url:req.url,mode})+'\n');
  if (isHeartbeat && /^heartbeat-(401|403|500|302)$/.test(mode)) {
    req.resume(); res.writeHead(Number(mode.split('-')[1])); res.end('heartbeat rejected'); return;
  }
  if (isReceipt && mode === 'disconnect') { req.socket.destroy(); return; }
  if (isReceipt && /^(500|403|302)$/.test(mode)) { req.resume(); res.writeHead(Number(mode)); res.end('fixture rejection'); return; }
  if (isReceipt && mode === 'partial200') {
    req.resume(); res.writeHead(200, {'content-length':'100',connection:'close'}); res.end('short'); return;
  }
  const out = http.request({host:'127.0.0.1',port:upstream,method:req.method,path:req.url,headers:req.headers}, reply => {
    res.writeHead(reply.statusCode,reply.headers); reply.pipe(res);
  });
  out.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  req.on('error', () => out.destroy()); req.pipe(out);
});
s.listen(0,'127.0.0.1', () => fs.writeFileSync(path.join(root,'proxy-port.txt'), String(s.address().port)));
s.on('error', () => process.exit(1));
'@
  Write-Text "$T\proxy.js" $proxySource; Proxy-Mode 'ok'
  # 1029 B4: the user lane now only accepts commands that START with a whitelisted
  # executable. The old fixture used raw PowerShell (`[IO.File]::AppendAllText...`) which
  # the new gate correctly rejects, so exercise the real allowed shape: node <index.js> --publish.
  Write-Text "$T\index.js" "require('fs').appendFileSync(process.argv[process.argv.length - 1], '1'); console.log('index.js --probe userlane-ok');"
  $proxy = Start-Owned $node @("`"$T\proxy.js`"", "`"$T`"", "$port")
  $proxyUp = Wait-Condition { Test-Path "$T\proxy-port.txt" } $proxy
  Check 'fault proxy bound ephemeral localhost port' $proxyUp
  if (-not $proxyUp) { throw 'Fault proxy unavailable' }
  $proxyPort = [int][IO.File]::ReadAllText("$T\proxy-port.txt")
  $baseUrl = "http://127.0.0.1:$proxyPort"

  Write-Host '== [2b] idle lanes: manifest 404 + heartbeat'
  $rc = Run-Poller
  Check 'idle system lane exit 0' ($rc -eq 0) "rc=$rc"
  Check 'idle system heartbeat landed' (Test-Path "$T\ops\return\testmach\heartbeat.json")
  $rc = Run-Poller @('-Lane','user')
  Check 'idle user lane exit 0' ($rc -eq 0) "rc=$rc"
  Check 'idle user heartbeat landed' (Test-Path "$T\ops\return\testmach\heartbeat-user.json")

  Write-Host '== [2c] heartbeat HTTP errors are failures, not successful transport'
  foreach ($code in @('401','403','500','302')) {
    Proxy-Mode ('heartbeat-' + $code)
    $hp = Start-Poller; $rc = Await-Process $hp
    Check ('heartbeat HTTP ' + $code + ' returns failure') ($rc -eq 1)
    Check ('heartbeat HTTP ' + $code + ' logged') ([IO.File]::ReadAllText($hp.FixtureStdout) -match ('heartbeat PUT failed rc=0 http=' + $code))
  }
  Proxy-Mode 'ok'
  Check 'heartbeat recovers after rejection' ((Run-Poller) -eq 0)

  Write-Host '== [3-4] lane guards and heartbeat'
  Write-CmdFile $sysIn 'cmd-sysok' (Counter-Cmd 'sysok' "Write-Output 'system-ok'") 't-sysok'
  Write-CmdFile $sysIn 'cmd-sysbad' 'node publish-pipeline\index.js --publish fakebatch' 't-sysbrowser'
  # 1102: --draft joined the user whitelist AND the SYSTEM blacklist (same pair as --publish).
  Write-CmdFile $sysIn 'cmd-sysdraft' 'node publish-pipeline\index.js --draft fakebatch' 't-sysdraft'
  Set-Manifest 'system' @('cmd-sysok','cmd-sysbad','cmd-sysdraft')
  Write-CmdFile $usrIn 'cmd-usrok' ("node `"$T\index.js`" --publish `"$T\usrok.count`"") 't-usrok'
  Write-CmdFile $usrIn 'cmd-usrdraft' ("node `"$T\index.js`" --draft `"$T\usrdraft.count`"") 't-usrdraft'
  # 1102: wb_open_browser.ps1 emits exactly this shape (unquoted node + open-platform.js + args).
  # The enterprise arg is CJK in production; build it from code points so this file stays ASCII-only.
  $entCn = -join @(0x9F99,0x9F0E,0x5EFA,0x8BBE | ForEach-Object { [char]$_ })
  Write-Text "$T\open-platform.js" "require('fs').appendFileSync(require('path').join(__dirname,'usropen.count'), '1'); console.log('open-platform ok');"
  Write-CmdFile $usrIn 'cmd-usropen' ("node `"$T\open-platform.js`" $entCn weixin") 't-usropen'
  Write-CmdFile $usrIn 'cmd-usrbad' "Write-Output 'not-allowed'" 't-usrnonwhite'
  Set-Manifest 'user' @('cmd-usrok','cmd-usrdraft','cmd-usropen','cmd-usrbad')
  Check 'seed files' ((Test-Path "$sysIn\cmd-sysok.json") -and (Test-Path "$usrIn\cmd-usrok.json"))
  $rc = Run-Poller
  Check 'poller exit 0' ($rc -eq 0) "rc=$rc"
  $r1 = Read-Receipt $sysOut 'cmd-sysok'; $r2 = Read-Receipt $sysOut 'cmd-sysbad'
  $r2d = Read-Receipt $sysOut 'cmd-sysdraft'
  Check 'sysok executed' ($null -ne $r1 -and $r1.exit -eq 0 -and $r1.stdout -match '\S' -and (Count-Runs 'sysok') -eq 1)
  Check 'sysbad REFUSED-SYSTEM-BROWSER' ($null -ne $r2 -and $r2.exit -eq 3 -and $r2.stderr -match 'REFUSED-SYSTEM-BROWSER')
  Check 'sysdraft (--draft) REFUSED-SYSTEM-BROWSER' ($null -ne $r2d -and $r2d.exit -eq 3 -and $r2d.stderr -match 'REFUSED-SYSTEM-BROWSER')
  $hb = "$T\ops\return\testmach\heartbeat.json"
  Check 'heartbeat.json landed' (Test-Path $hb)
  $j = [IO.File]::ReadAllText($hb) | ConvertFrom-Json
  Check 'heartbeat facts' ($j.machine -eq 'testmach' -and $j.lane -eq 'system' -and $j.runAs -and $j.pollerSha8.Length -eq 8 -and $null -ne $j.svc9876)
  Check 'all original heartbeat fields retained' (@('machine','lane','ts','runAs','pollerSha8','wsVer','svc9876','diskFreeGb','pendingLeft','lastCmd' | Where-Object { $j.PSObject.Properties.Name -notcontains $_ }).Count -eq 0)
  Check 'done ledger has both sys ids' ((Done-Has 'cmd-sysok') -and (Done-Has 'cmd-sysbad'))
  Write-Host '== [5] idempotency'
  $before = [IO.File]::ReadAllBytes("$sysOut\cmd-sysok.json"); $beforeTime = (Get-Item "$sysOut\cmd-sysok.json").LastWriteTimeUtc
  $rc = Run-Poller
  Check 'second poll exit 0' ($rc -eq 0)
  Check 'no re-run (receipt mtime stable)' ($beforeTime -eq (Get-Item "$sysOut\cmd-sysok.json").LastWriteTimeUtc)
  Check 'no re-run (counter and receipt stable)' ((Count-Runs 'sysok') -eq 1 -and [Convert]::ToBase64String($before) -eq [Convert]::ToBase64String([IO.File]::ReadAllBytes("$sysOut\cmd-sysok.json")))

  Write-Host '== [6] user lane'
  $rc = Run-Poller @('-Lane','user')
  Check 'user poller exit 0' ($rc -eq 0)
  $r3 = Read-Receipt $usrOut 'cmd-usrok'; $r4 = Read-Receipt $usrOut 'cmd-usrbad'
  $r3d = Read-Receipt $usrOut 'cmd-usrdraft'
  $r3o = Read-Receipt $usrOut 'cmd-usropen'
  Check 'usrok (whitelisted) executed' ($null -ne $r3 -and $r3.exit -eq 0 -and (Count-Runs 'usrok') -eq 1)
  Check 'usrdraft (--draft now whitelisted) executed' ($null -ne $r3d -and $r3d.exit -eq 0 -and (Count-Runs 'usrdraft') -eq 1)
  Check 'usropen (wb_open_browser shape) executed' ($null -ne $r3o -and $r3o.exit -eq 0 -and (Count-Runs 'usropen') -eq 1) "exit=$($r3o.exit)"
  Check 'usrbad REFUSED-NOT-WHITELISTED' ($null -ne $r4 -and $r4.exit -eq 3 -and $r4.stderr -match 'REFUSED-NOT-WHITELISTED' -and (Count-Runs 'usrbad') -eq 0)
  $hbu = "$T\ops\return\testmach\heartbeat-user.json"
  Check 'heartbeat-user.json landed' (Test-Path $hbu)
  $j = [IO.File]::ReadAllText($hbu) | ConvertFrom-Json
  Check 'user heartbeat lane=user' ($j.lane -eq 'user')
  Check 'separate done ledger' (Test-Path "$T\wbops\inbox-user-done.txt")
  Check 'lanes did not cross' (-not (Test-Path "$sysOut\cmd-usrok.json"))
  $rc = Run-Poller @('-Lane','user')
  Check 'user idempotency' ($rc -eq 0 -and (Count-Runs 'usrok') -eq 1)

  Write-Host '== [7] wb_cmd original contract (queue only; NEVER execute task commands)'
  $wbBase = @('-Machine','testmach','-ShareRoot',"$T\share",'-ReturnRoot',"$T\ops\return")
  $call = Invoke-WbCmd (@('-Action','new','-Cmd','whoami','-Tag','t1') + $wbBase)
  Check 'new exit 0' ($call.rc -eq 0) $call.output
  $tagged = @(Get-ChildItem $sysIn -Filter 'cmd-*-t1.json')
  Check 'tagged id landed in system inbox' ($tagged.Count -eq 1)
  $call = Invoke-WbCmd (@('-Action','new','-Lane','user','-Cmd','whoami','-Tag','t2') + $wbBase)
  Check 'user lane inbox separate' (@(Get-ChildItem $usrIn -Filter 'cmd-*-t2.json').Count -eq 1)
  $call = Invoke-WbCmd (@('-Action','syncnow') + $wbBase)
  $sn = Get-ChildItem $sysIn -Filter 'cmd-*.json' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  $sj = [IO.File]::ReadAllText($sn.FullName) | ConvertFrom-Json
  Check 'syncnow -> ShareSync-Daily' ($sj.cmd -match 'Start-ScheduledTask' -and $sj.cmd -match 'PublishCenter-ShareSync-Daily' -and $sj.cmd -match 'WorkBuddy-ShareSync-Daily')
  $call = Invoke-WbCmd (@('-Action','syncnow','-Apply') + $wbBase)
  $sn = Get-ChildItem $sysIn -Filter 'cmd-*.json' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  $sj = [IO.File]::ReadAllText($sn.FullName) | ConvertFrom-Json
  Check 'syncnow -Apply -> ApplyDaily fallback chain' ($sj.cmd -match 'PublishCenter-ShareSync-ApplyDaily' -and $sj.cmd -match 'WorkBuddy-ShareSync-ApplyDaily' -and $sj.cmd -match 'ShareSync-MondayApply')
  $call = Invoke-WbCmd (@('-Action','status') + $wbBase)
  Check 'status both heartbeats ONLINE' ($call.output -match 'heartbeat\.json: ONLINE' -and $call.output -match 'heartbeat-user\.json: ONLINE') $call.output
  $call = Invoke-WbCmd (@('-Action','clean','-Done') + $wbBase)
  Check 'clean -Done removed executed cmds' (-not (Test-Path "$sysIn\cmd-sysok.json") -and -not (Test-Path "$sysIn\cmd-sysbad.json"))
  $manLeft = @(Get-Content "$sysIn\manifest.txt")
  Check 'clean kept un-executed ids in manifest' ($manLeft -notcontains 'cmd-sysok' -and $manLeft -notcontains 'cmd-sysbad' -and $manLeft -contains $tagged[0].BaseName)
  # Remove task-containing manifests from the executable test path, not the actual files.
  Set-Manifest 'system' @(); Set-Manifest 'user' @()

  Write-Host '== [8] transport disconnect: persist full receipt, restore, retry ONLY delivery'
  Write-CmdFile $sysIn 'cmd-disconnect' (Counter-Cmd 'disconnect' "Write-Output ('x' * 65001); [Console]::Error.Write('e' * 21001)") 'disconnect'
  Set-Manifest 'system' @('cmd-disconnect'); Proxy-Mode 'disconnect'
  $rc = Run-Poller
  $record = Read-Receipt "$T\wbops\inbox-outbox" 'cmd-disconnect'
  Check 'disconnect first poll executes once' ($rc -eq 0 -and (Count-Runs 'disconnect') -eq 1)
  # -EncodedCommand may include PS 5.1 CLIXML/progress framing in stderr. Require the
  # entire payload, then EXACT equality between durable capture and delivered receipt.
  Check 'disconnect receipt durable, complete, not done' ($record.state -eq 'pending' -and $record.receipt.stdout.Contains(('x' * 65001)) -and $record.receipt.stderr.Contains(('e' * 21001)) -and -not (Done-Has 'cmd-disconnect')) "state=$($record.state) stdout=$($record.receipt.stdout.Length) stderr=$($record.receipt.stderr.Length)"
  Proxy-Mode 'ok'; $rc = Run-Poller
  $r = Read-Receipt $sysOut 'cmd-disconnect'
  Check 'disconnect restored second poll delivers without executing' ($rc -eq 0 -and (Count-Runs 'disconnect') -eq 1 -and $r.stdout -ceq $record.receipt.stdout -and $r.stderr -ceq $record.receipt.stderr -and (Done-Has 'cmd-disconnect')) "rc=$rc stdout=$($r.stdout.Length) stderr=$($r.stderr.Length)"

  Write-Host '== [9] HTTP rejection / incomplete 200 + manifest removed/404/empty'
  foreach ($mode in @('500','403','302','partial200')) {
    $id = 'cmd-http' + $mode
    Write-CmdFile $sysIn $id (Counter-Cmd $mode) $mode
    Set-Manifest 'system' @($id); Proxy-Mode $mode
    $rc = Run-Poller
    $record = Read-Receipt "$T\wbops\inbox-outbox" $id
    Check ("HTTP $mode must NOT mark done") ($rc -eq 0 -and (Count-Runs $mode) -eq 1 -and $record.delivery -eq 'pending' -and -not (Done-Has $id) -and -not (Test-Path "$sysOut\$id.json"))
    $j = [IO.File]::ReadAllText($hb) | ConvertFrom-Json
    Check ("HTTP $mode heartbeat pending delivery") ($j.pendingDelivery -eq 1)
    if ($mode -eq '500') { Remove-Item "$sysIn\manifest.txt"; $recovery = '404' }
    elseif ($mode -eq '403') { Set-Manifest 'system' @('cmd-disconnect'); $recovery = 'id removed' }
    else { Set-Manifest 'system' @(); $recovery = 'empty' }
    Proxy-Mode 'ok'; $rc = Run-Poller
    Check ("$recovery still retransmits HTTP $mode receipt") ($rc -eq 0 -and (Count-Runs $mode) -eq 1 -and (Done-Has $id) -and $null -ne (Read-Receipt $sysOut $id))
    $requests = @(Get-Content "$T\requests.jsonl" | ForEach-Object { $_ | ConvertFrom-Json })
    $putAt = -1; $manifestAt = -1
    for ($i = $requests.Count - 1; $i -ge 0; $i--) {
      if ($manifestAt -eq -1 -and $requests[$i].url -eq '/dl/inbox/testmach/manifest.txt') { $manifestAt = $i }
      if ($requests[$i].url -eq "/ul/testmach/inbox-out/$id.json" -and $requests[$i].mode -eq 'ok') { $putAt = $i; break }
    }
    Check ("HTTP $mode retry precedes manifest GET") ($putAt -ge 0 -and $manifestAt -gt $putAt)
  }

  Write-Host '== [10] same id: lane-isolated outboxes + changed contents'
  $id = 'cmd-shared'
  Write-CmdFile $sysIn $id (Counter-Cmd 'shared-sys') 'system'
  Write-CmdFile $usrIn $id ("node `"$T\index.js`" --probe `"$T\shared-user.count`"") 'user'
  Set-Manifest 'system' @($id); Set-Manifest 'user' @($id); Proxy-Mode '500'
  $rcS = Run-Poller; $rcU = Run-Poller @('-Lane','user')
  Check 'both lane pending records isolated' ($rcS -eq 0 -and $rcU -eq 0 -and (Count-Runs 'shared-sys') -eq 1 -and (Count-Runs 'shared-user') -eq 1 -and (Test-Path "$T\wbops\inbox-outbox\$id.json") -and (Test-Path "$T\wbops\inbox-user-outbox\$id.json"))
  $originalHash = (Read-Receipt "$T\wbops\inbox-outbox" $id).commandHash
  Write-CmdFile $sysIn $id (Counter-Cmd 'changed-pending') 'changed'
  $rc = Run-Poller
  Check 'same pending id changed: never re-execute, hash retained' ($rc -eq 0 -and (Count-Runs 'changed-pending') -eq 0 -and (Read-Receipt "$T\wbops\inbox-outbox" $id).commandHash -eq $originalHash)
  Proxy-Mode 'ok'; Remove-Item "$sysIn\manifest.txt", "$usrIn\manifest.txt"
  $rc = Run-Poller
  Check 'system flush never drains user outbox' ($rc -eq 0 -and (Done-Has $id) -and -not (Done-Has $id 'user') -and -not (Test-Path "$usrOut\$id.json"))
  $rc = Run-Poller @('-Lane','user')
  Check 'user flush delivers original receipt on 404' ($rc -eq 0 -and (Done-Has $id 'user') -and (Read-Receipt $usrOut $id).stdout -match 'index.js --probe')
  Write-CmdFile $sysIn $id (Counter-Cmd 'changed-done') 'changed done'; Set-Manifest 'system' @($id)
  $rc = Run-Poller
  Check 'same delivered id changed: never re-execute' ($rc -eq 0 -and (Count-Runs 'changed-done') -eq 0)

  Write-Host '== [11] competing pollers: exclusive lane lifetime lock'
  $waitCmd = "`$w=[IO.FileSystemWatcher]::new('$T'); try { `$end=[DateTime]::UtcNow.AddSeconds(40); while(-not [IO.File]::Exists('$T\release.txt') -and [DateTime]::UtcNow -lt `$end) { `$null=`$w.WaitForChanged([IO.WatcherChangeTypes]::All,100) } } finally { `$w.Dispose() }"
  Write-CmdFile $sysIn 'cmd-race' (Counter-Cmd 'race' $waitCmd) 'race'
  Set-Manifest 'system' @('cmd-race')
  $p1 = Start-Poller
  $entered = Wait-Condition { (Count-Runs 'race') -eq 1 } $p1
  Check 'first concurrent poll has entered command' $entered
  if (-not $entered) { throw 'Race fixture failed to enter command' }
  Track-CommandProcess 'race'
  $p2 = Start-Poller; $rc2 = Await-Process $p2 20000
  Check 'second concurrent poll exits without executing' ($rc2 -eq 0 -and (Count-Runs 'race') -eq 1 -and -not $p1.HasExited)
  Write-Text "$T\release.txt" 'release'; $rc1 = Await-Process $p1
  Check 'competing pollers execute exactly once and deliver' ($rc1 -eq 0 -and (Count-Runs 'race') -eq 1 -and (Done-Has 'cmd-race'))

  Write-Host '== [12] failure/timeout/refusal receipts do not auto re-execute'
  Write-CmdFile $sysIn 'cmd-failure' (Counter-Cmd 'failure' 'exit 7') 'failure'
  $timeoutCmd = "`$w=[IO.FileSystemWatcher]::new('$T'); `$null=`$w.WaitForChanged([IO.WatcherChangeTypes]::All,10000); `$w.Dispose()"
  Write-CmdFile $sysIn 'cmd-timeout' (Counter-Cmd 'timeout' $timeoutCmd) 'timeout' 1
  Write-CmdFile $sysIn 'cmd-refused' (Counter-Cmd 'refused' "Write-Output 'open-platform.js'") 'refused'
  Write-Text "$sysIn\cmd-malformed.json" '{bad-json'
  Set-Manifest 'system' @('cmd-failure','cmd-timeout','cmd-refused','cmd-malformed'); Proxy-Mode '500'
  $rc = Run-Poller
  $failure = Read-Receipt "$T\wbops\inbox-outbox" 'cmd-failure'; $timeout = Read-Receipt "$T\wbops\inbox-outbox" 'cmd-timeout'
  $refused = Read-Receipt "$T\wbops\inbox-outbox" 'cmd-refused'; $malformed = Read-Receipt "$T\wbops\inbox-outbox" 'cmd-malformed'
  Check 'execution failure receipt persisted' ($rc -eq 0 -and $failure.receipt.exit -eq 7 -and $failure.delivery -eq 'pending')
  Check 'timeout receipt persisted' ($timeout.receipt.timedOut -eq $true -and $timeout.delivery -eq 'pending')
  Check 'refusal and malformed command receipts persisted' ($refused.receipt.exit -eq 3 -and (Count-Runs 'refused') -eq 0 -and $malformed.receipt.stderr -match 'REFUSED-BAD-COMMAND')
  Proxy-Mode 'ok'; $rc = Run-Poller
  Check 'failure/timeout/refusal retry ONLY delivery' ($rc -eq 0 -and (Count-Runs 'failure') -eq 1 -and (Count-Runs 'timeout') -eq 1 -and (Count-Runs 'refused') -eq 0 -and (Done-Has 'cmd-failure') -and (Done-Has 'cmd-timeout') -and (Done-Has 'cmd-refused') -and (Done-Has 'cmd-malformed'))

  Write-Host '== [13] abandoned running claims, corrupt records and bad ledger fail closed'
  Write-CmdFile $sysIn 'cmd-running' (Counter-Cmd 'running') 'running'
  Save-FixtureRecord 'cmd-running' 'running' (Counter-Cmd 'running')
  Set-Manifest 'system' @('cmd-running'); Proxy-Mode '500'
  $rc = Run-Poller; $running = Read-Receipt "$T\wbops\inbox-outbox" 'cmd-running'
  Check 'old running claim becomes explicit uncertain, never executed' ($rc -eq 0 -and (Count-Runs 'running') -eq 0 -and $running.state -eq 'uncertain' -and $running.receipt.uncertain -eq $true -and $running.receipt.stderr -match 'UNCERTAIN' -and -not (Done-Has 'cmd-running'))
  Proxy-Mode 'ok'; $rc = Run-Poller
  $running = Read-Receipt "$T\wbops\inbox-outbox" 'cmd-running'; $j = [IO.File]::ReadAllText($hb) | ConvertFrom-Json
  Check 'uncertain receipt delivered, uncertainty retained in heartbeat' ($rc -eq 0 -and (Count-Runs 'running') -eq 0 -and $running.state -eq 'uncertain' -and $running.delivery -eq 'delivered' -and $j.uncertain -eq 1 -and (Read-Receipt $sysOut 'cmd-running').uncertain)
  # A fresh running claim is ALSO uncertain: age must never authorize re-execution.
  Write-CmdFile $sysIn 'cmd-fresh' (Counter-Cmd 'fresh') 'fresh'
  Save-FixtureRecord 'cmd-fresh' 'running' (Counter-Cmd 'fresh')
  $f = "$T\wbops\inbox-outbox\cmd-fresh.json"; $r = [IO.File]::ReadAllText($f) | ConvertFrom-Json
  $r.started = (Get-Date).ToString('o'); Write-Text $f ($r | ConvertTo-Json -Depth 10)
  Set-Manifest 'system' @('cmd-fresh'); $rc = Run-Poller
  Check 'fresh running claim also refuses execution' ($rc -eq 0 -and (Count-Runs 'fresh') -eq 0 -and (Read-Receipt $sysOut 'cmd-fresh').uncertain)

  Write-CmdFile $sysIn 'cmd-afterbad' (Counter-Cmd 'afterbad') 'must not execute'
  foreach ($kind in @('json','hash','receipt')) {
    $badId = 'cmd-corrupt-' + $kind
    $goodId = 'cmd-survivor-' + $kind
    Write-CmdFile $sysIn $goodId (Counter-Cmd ('survivor-' + $kind)) 'healthy command'
    Set-Manifest 'system' @($goodId)
    if ($kind -eq 'json') { Write-Text "$T\wbops\inbox-outbox\$badId.json" '{broken' }
    else {
      Save-FixtureRecord $badId $(if ($kind -eq 'hash') { 'running' } else { 'pending' }) (Counter-Cmd 'corrupt')
      if ($kind -eq 'hash') {
        $f = "$T\wbops\inbox-outbox\$badId.json"; $r = [IO.File]::ReadAllText($f) | ConvertFrom-Json
        $r.commandHash = 'bad'; Write-Text $f ($r | ConvertTo-Json -Depth 10)
      }
    }
    $rc = Run-Poller
    $bad = Read-Receipt $sysOut $badId
    Check ('corrupt ' + $kind + ' isolated as uncertain') ($rc -eq 0 -and $bad.uncertain -eq $true -and $bad.stderr -match 'QUARANTINED' -and (Count-Runs 'corrupt') -eq 0)
    Check ('healthy command survives corrupt ' + $kind) ((Count-Runs ('survivor-' + $kind)) -eq 1 -and (Done-Has $goodId))
  }
  Set-Manifest 'system' @('cmd-afterbad')
  $donePath = "$T\wbops\inbox-done.txt"; $doneText = [IO.File]::ReadAllText($donePath)
  Write-Text $donePath ($doneText + "../bad`r`n")
  $rc = Run-Poller
  Check 'bad done ledger refuses execution' ($rc -ne 0 -and (Count-Runs 'afterbad') -eq 0)
  Write-Text $donePath $doneText
  Write-Text $donePath ($doneText + "cmd-sysok`r`n")
  Set-Manifest 'system' @()
  $rc = Run-Poller
  Check 'duplicate done ids are benign' ($rc -eq 0)
  Write-Text $donePath $doneText
  # Hold done file read-only sharing: atomic replacement must fail, no later command executes.
  $hold = [IO.File]::Open($donePath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    # Simulate crash after successful delivery but before done was updated.
    $saved = $doneText -replace '(?m)^cmd-race\r?\n',''; Write-Text "$T\saved-ledger.txt" $saved
  } finally { $hold.Dispose() }
  Write-Text $donePath $saved
  $hold = [IO.File]::Open($donePath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try { $rc = Run-Poller; Check 'locked done ledger uses marker fallback without execution' ($rc -eq 0 -and (Count-Runs 'afterbad') -eq 0 -and (Test-Path "$T\wbops\inbox-done.txt.d\cmd-race.done")) }
  finally { $hold.Dispose() }
  Set-Manifest 'system' @(); $rc = Run-Poller
  Check 'delivered record repairs via marker without execution' ($rc -eq 0 -and (Test-Path "$T\wbops\inbox-done.txt.d\cmd-race.done") -and (Count-Runs 'race') -eq 1)

  Write-Host '== [13b] persistence failures BEFORE execution / AFTER side effect'
  Set-Manifest 'system' @('cmd-afterbad')
  New-Item -ItemType Directory "$T\wbops-blocked" | Out-Null
  Write-Text "$T\wbops-blocked\inbox-outbox" 'file instead of writable directory'
  $blocked = Start-Owned $psExe @('-NoProfile','-ExecutionPolicy','Bypass','-File', "`"$poller`"", '-Once', '-BaseUrl', $baseUrl,
    '-TokenFile', "`"$T\token.txt`"", '-MachineTokenFile', "`"$T\wbops\machine-token.txt`"",
    '-MachineFile', "`"$T\wbops\machine.txt`"", '-WbopsDir', "`"$T\wbops-blocked`"")
  $rc = Await-Process $blocked
  Check 'cannot initialize durable outbox: no command execution' ($rc -ne 0 -and (Count-Runs 'afterbad') -eq 0)
  $receiptWait = $waitCmd.Replace('release.txt','receipt-release.txt')
  Write-CmdFile $sysIn 'cmd-receiptblocked' (Counter-Cmd 'receiptblocked' $receiptWait) 'receipt blocked'
  Set-Manifest 'system' @('cmd-receiptblocked')
  $active = Start-Poller
  $entered = Wait-Condition { (Count-Runs 'receiptblocked') -eq 1 } $active
  Check 'receipt-failure fixture entered command once' $entered
  if (-not $entered) { throw 'Receipt persistence fixture failed to enter' }
  Track-CommandProcess 'receiptblocked'
  $claimPath = "$T\wbops\inbox-outbox\cmd-receiptblocked.json"
  $hold = [IO.File]::Open($claimPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    Write-Text "$T\receipt-release.txt" 'release'; $rc = Await-Process $active
    $diskRecord = Read-Receipt "$T\wbops\inbox-outbox" 'cmd-receiptblocked'
    Check 'receipt cannot persist: stop, keep running claim, do NOT mark done' ($rc -ne 0 -and $diskRecord.state -eq 'running' -and -not (Done-Has 'cmd-receiptblocked') -and -not (Test-Path "$sysOut\cmd-receiptblocked.json"))
  } finally { $hold.Dispose() }
  $rc = Run-Poller
  $r = Read-Receipt $sysOut 'cmd-receiptblocked'
  Check 'next poll reports uncertain, never repeats completed side effect' ($rc -eq 0 -and (Count-Runs 'receiptblocked') -eq 1 -and $r.uncertain -eq $true -and $r.stderr -match 'UNCERTAIN')
  Check 'no durable staging files left after normal polls' (@(Get-ChildItem "$T\wbops\inbox-outbox", "$T\wbops\inbox-user-outbox" -Filter '*.tmp').Count -eq 0)

  Write-Host '== [14] per-machine token selection'
  # Hide the shared token file: only the machine token can authorize this poll.
  Write-Text "$T\wbops\machine-token.txt" $machToken
  Move-Item -LiteralPath "$T\token.txt" -Destination "$T\token.txt.off" -Force
  Write-CmdFile $sysIn 'cmd-machtoken' (Counter-Cmd 'machtoken') 'machine-token'
  Set-Manifest 'system' @('cmd-machtoken')
  $rc = Run-Poller
  Check 'machine token poll succeeds without shared token file' ($rc -eq 0) "rc=$rc"
  Check 'machine token command executed and delivered' ((Count-Runs 'machtoken') -eq 1 -and (Done-Has 'cmd-machtoken') -and $null -ne (Read-Receipt $sysOut 'cmd-machtoken'))
  $j = [IO.File]::ReadAllText($hb) | ConvertFrom-Json
  Check 'machine token heartbeat landed' ($j.machine -eq 'testmach' -and $null -ne $j.pendingLeft)
  # Empty machine token must fail closed even though a working shared token is back.
  Move-Item -LiteralPath "$T\token.txt.off" -Destination "$T\token.txt" -Force
  Write-Text "$T\wbops\machine-token.txt" ''
  Write-CmdFile $sysIn 'cmd-emptytoken' (Counter-Cmd 'emptytoken') 'empty machine token'
  Set-Manifest 'system' @('cmd-emptytoken')
  $rc = Run-Poller
  Check 'empty machine token exits 2' ($rc -eq 2) "rc=$rc"
  Check 'empty machine token does not fall back or execute' ((Count-Runs 'emptytoken') -eq 0 -and -not (Done-Has 'cmd-emptytoken'))
  Remove-Item -LiteralPath "$T\wbops\machine-token.txt" -Force -ErrorAction SilentlyContinue
} catch {
  Check 'fixture completed without unexpected exception' $false $_.Exception.Message
  # Print OUR captured errors before deleting the fixture, never inspect production logs.
  if (Test-Path $T) {
    foreach ($p in $owned) {
      if ($p.HasExited) {
        foreach ($file in @($p.FixtureStdout, $p.FixtureStderr)) {
          try { $text = [IO.File]::ReadAllText($file); if ($text.Trim()) { Write-Host $text.Trim() } } catch {}
        }
      }
    }
  }
} finally {
  Write-Host '== teardown (owned PID handles only)'
  foreach ($p in $owned) {
    try { if (-not $p.HasExited) { $p.Kill(); $p.WaitForExit(10000) | Out-Null } }
    catch { Check ('cleanup own PID ' + $p.Id) $false $_.Exception.Message }
  }
  $live = @($owned | Where-Object { -not $_.HasExited })
  Check 'all own fixture processes exited' ($live.Count -eq 0)
  foreach ($p in $owned) { $p.Dispose() }
  try { if (Test-Path $T) { Remove-Item -LiteralPath $T -Recurse -Force } }
  catch { Check 'remove TEMP fixture' $false $_.Exception.Message }
  Check 'TEMP fixture directory removed' (-not (Test-Path $T)) $T
}
Write-Host ("RESULT assertions={0} pass={1} fail={2}; ownProcessesClean={3}; tempRemoved={4}" -f ($pass+$fail), $pass, $fail, ($live.Count -eq 0), (-not (Test-Path $T)))
if ($fail -gt 0) { exit 1 }
exit 0
