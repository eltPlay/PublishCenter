# issue_machine_token.ps1 -- COMPANY side: issue one per-machine channel token (1023).
#
# Writes <TokenDir>\<machine>.txt as UTF-8 without BOM, one trimmed line, 64 hex chars.
# The value is NEVER printed: copy the file securely to the customer machine as
# D:\wbops\machine-token.txt, then restart deploy_http_server.js with
# --require-machine-tokens to reject the legacy shared token.
#
# USAGE (company machine)
#   powershell -NoProfile -ExecutionPolicy Bypass -File issue_machine_token.ps1 -Machine testmach
#   ... -TokenDir D:/path/to/ops-share\wbops\tokens -Force
#
# PARAMS
#   -Machine        lowercase-safe name matching ^[a-z0-9][a-z0-9_-]{0,63}$ (normalized)
#   -TokenDir       default D:/path/to/ops-share\wbops\tokens (same default as the server)
#   -Force          rotate an existing token file; without it an existing file is refused
#
# EXIT CODES
#   0 success; 2 bad input or existing file without -Force; 3 directory/file write failure.
#
# ASCII-only source: Windows PowerShell 5.1 reads BOM-less files as the ANSI code page.
param(
  [string]$Machine,
  [string]$TokenDir = 'D:/path/to/ops-share\wbops\tokens',
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Fail([string]$Message, [int]$Code) {
  Write-Host ('[x] ' + $Message)
  exit $Code
}

if (-not $Machine -or -not $Machine.Trim()) { Fail 'missing -Machine' 2 }
if (-not $TokenDir -or -not $TokenDir.Trim()) { Fail 'missing -TokenDir' 2 }
$Machine = $Machine.Trim().ToLowerInvariant()
if ($Machine -notmatch '^[a-z0-9][a-z0-9_-]{0,63}$') {
  Fail ("invalid machine name: '" + $Machine + "' (expected ^[a-z0-9][a-z0-9_-]{0,63}$)") 2
}

try { [IO.Directory]::CreateDirectory($TokenDir) | Out-Null }
catch { Fail ('cannot create token dir: ' + $_.Exception.Message) 3 }

$file = Join-Path $TokenDir ($Machine + '.txt')
if ([IO.File]::Exists($file) -and -not $Force) {
  Fail ('token file already exists (use -Force to rotate): ' + $file) 2
}

try {
  $bytes = New-Object 'byte[]' 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  $token = ([BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
  if ($token.Length -ne 64) { throw 'unexpected token length' }

  # Same-volume atomic write: a failed rotation must not truncate the existing token.
  $tmp = $file + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
  $bak = $tmp + '.previous.tmp'
  try {
    [IO.File]::WriteAllText($tmp, ($token + "`r`n"), [Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($file)) { [IO.File]::Replace($tmp, $file, $bak) }
    else { [IO.File]::Move($tmp, $file) }
  } finally {
    if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) }
    if ([IO.File]::Exists($bak)) { [IO.File]::Delete($bak) }
  }
} catch {
  Fail ('cannot write token file: ' + $_.Exception.Message) 3
}

Write-Host ('[ok] machine token written: ' + $file)
Write-Host '     token value is intentionally not printed.'
Write-Host '     Copy this file securely to the customer machine as D:\wbops\machine-token.txt,'
Write-Host '     then restart the channel service with --require-machine-tokens.'
Write-Host ('     machine=' + $Machine)
exit 0
