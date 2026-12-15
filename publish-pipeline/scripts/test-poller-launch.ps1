$ErrorActionPreference = 'Stop'
$path = Join-Path $PSScriptRoot 'wb_poll_inbox.ps1'
$errs = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$errs)
if ($errs.Count) { throw ($errs | Out-String) }
foreach ($name in @('Text-Hash','Get-LoopCommand','Get-LoopMutexName','Get-ManifestUrl')) {
  $fn = @($ast.FindAll({ param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq $name }, $true))
  if ($fn.Count -ne 1) { throw "Missing unique function: $name" }
  . ([scriptblock]::Create($fn[0].Extent.Text))
}
$dir = Join-Path $env:TEMP ('poll-launch-' + [guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($dir) | Out-Null
try {
  $fake = Join-Path $dir "fixture ' spaced.ps1"
  [IO.File]::WriteAllText($fake, @'
param($BaseUrl,$TokenFile,$MachineTokenFile,$MachineFile,$WbopsDir,$Lane,$MaxPerRun,$DefaultTimeoutSec,$LoopSec,$LongPollSec,[switch]$Loop)
$global:captured = $PSBoundParameters
'@)
  $values = @{BaseUrl='http://127.0.0.1:12345';TokenFile="C:\fixture ' space\token.txt";MachineTokenFile='C:\fake\machine-token.txt'
    MachineFile='C:\fake\machine.txt';WbopsDir='C:\fake\data\';Lane='user';MaxPerRun=3;DefaultTimeoutSec=17;LoopSec=2;LongPollSec=20}
  $body = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String((Get-LoopCommand $fake $values)))
  . ([scriptblock]::Create($body))
  foreach ($key in $values.Keys) {
    if ($captured[$key] -cne $values[$key]) { throw "Argument drift: $key" }
  }
  if (-not $captured.Loop) { throw 'Loop missing' }
  $a = Get-LoopMutexName $dir 'fixture' 'system'
  if ($a -eq (Get-LoopMutexName ($dir + '-other') 'fixture' 'system')) { throw 'Root collision' }
  if ($a -eq (Get-LoopMutexName $dir 'other' 'system')) { throw 'Machine collision' }
  if ($a -eq (Get-LoopMutexName $dir 'fixture' 'user')) { throw 'Lane collision' }
  if ($a -cne (Get-LoopMutexName ($dir.ToUpperInvariant() + '\') 'FIXTURE' 'system')) { throw 'Path not normalized' }
  if (@($ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'Once' }).Count -ne 1) { throw 'Once missing' }
  $plain = Get-ManifestUrl 'http://127.0.0.1:8443' 'inbox/fixture' 20 -1 -1
  if ($plain -cne 'http://127.0.0.1:8443/dl/inbox/fixture/manifest.txt') { throw ('Unexpected plain URL: ' + $plain) }
  $waited = Get-ManifestUrl 'http://127.0.0.1:8443' 'inbox/fixture' 20 123 45
  if ($waited -cne 'http://127.0.0.1:8443/dl/inbox/fixture/manifest.txt?wait=20&since=123&len=45') { throw ('Unexpected wait URL: ' + $waited) }
  $off = Get-ManifestUrl 'http://127.0.0.1:8443' 'inbox/fixture' 0 123 45
  if ($off -cne 'http://127.0.0.1:8443/dl/inbox/fixture/manifest.txt') { throw ('Long poll off still added a query: ' + $off) }
  Write-Host 'poller-launch: 19/19 passed; pure extracted functions; no production access'
} finally { [IO.Directory]::Delete($dir, $true) }
