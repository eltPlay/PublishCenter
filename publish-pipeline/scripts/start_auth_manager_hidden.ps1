# start_auth_manager_hidden.ps1 -- start the publish center (9876) with NO console window.
#
# Why a .ps1 in addition to start-auth-manager.bat: the Windows scheduled task registered by
# install_auth_autostart.ps1 needs a starter it can point at and whose path it can verify at
# logon. The .bat is for humans (it also opens the browser); this one only starts the hidden
# node process, which is exactly what a logon trigger needs.
#
# Paths are derived from this file's own location -- never hardcode the workspace root.
#   this file lives in <root>\publish-pipeline\scripts\  ->  $PSScriptRoot\..\.. = <root>
# Rule: AGENTS.md "workspace root must be self-derivable"; gate:
#   runtime\node\node.exe publish-pipeline\scripts\check_hardcoded_root.js
#
# ASCII-only on purpose: Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI, so non-ASCII
# comments would come out garbled. Same convention as this workspace's .bat files.
#
# Exit codes: 0 = HTTP healthy, 1 = failed/unresponsive. This starter never kills listeners.

$ErrorActionPreference = 'Stop'

$root     = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path      # workspace root
$pipeDir  = Join-Path $root 'publish-pipeline'
$nodeExe  = Join-Path $root 'runtime\node\node.exe'
$outDir   = Join-Path $pipeDir 'out'
$logFile  = Join-Path $outDir 'auth-manager.log'
$prevLog  = Join-Path $outDir 'auth-manager.prev.log'

function Test-PortListening([int]$Port) {
  try {
    $c = New-Object Net.Sockets.TcpClient
    return ($c.ConnectAsync('127.0.0.1', $Port).Wait(1200) -and $c.Connected)
  } catch { return $false }
  finally { if ($c) { $c.Dispose() } }
}
function Test-AuthHealth([int]$Port) {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/version?brief=1" -UseBasicParsing -TimeoutSec 4 -MaximumRedirection 0
    $body = $r.Content | ConvertFrom-Json -ErrorAction Stop
    return ($r.StatusCode -eq 200 -and $body.version -is [string] -and $body.version.Length -gt 0)
  } catch { return $false }
}

if (-not (Test-Path $nodeExe)) {
  Write-Output "ERROR: node runtime not found: $nodeExe"
  Write-Output "       (the workspace ships runtime\node; if this is a copy, check it was fully extracted)"
  exit 1
}

# 0922 M1: the port comes from auth-manager/ports.js (portBand aware) -- a copy must start and probe
# ITS OWN publish center, not another workspace's service. Failure to resolve the port is fatal.
$printPort = Join-Path $PSScriptRoot 'print-port.js'
$out = & $nodeExe $printPort
if ($LASTEXITCODE -ne 0 -or "$out" -notmatch '^\d+$') { throw 'Cannot resolve workspace port' }
$port = [int]"$out"

if (Test-PortListening $port) {
  if (Test-AuthHealth $port) { Write-Output "auth-manager healthy on $port"; exit 0 }
  Write-Output "ERROR: $port is listening but HTTP is unhealthy; guarded recovery required"
  exit 1
}

if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }

# Start-Process cannot append, so rotate the previous run's log first -- that rotated file is
# exactly the log you want when 9876 dies (the 0916 douyin incident was unreconstructable
# because the log only lived in a console window).
if (Test-Path $logFile) {
  Move-Item -Force $logFile $prevLog
}

Start-Process -FilePath $nodeExe `
  -ArgumentList ('"' + (Join-Path $pipeDir 'auth-manager\server.js') + '"') `
  -WorkingDirectory $pipeDir `
  -WindowStyle Hidden `
  -RedirectStandardOutput $logFile `
  -RedirectStandardError (Join-Path $outDir 'auth-manager.err.log')

# Probe HTTP readiness, not just the listening socket; each request is bounded.
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-AuthHealth $port) {
    Write-Output "auth-manager started: http://127.0.0.1:$port"
    Write-Output "log: $logFile  (previous run: $prevLog)"
    exit 0
  }
}

Write-Output "ERROR: node was launched but HTTP readiness probes failed on $port - see $logFile"
exit 1
