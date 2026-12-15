# install_auth_autostart.ps1 -- register / inspect / remove the logon autostart of the publish
# center (9876) and its idle Chrome instance reaper.
#
# WHY THIS EXISTS (read before changing it)
#   The reaper lives in the 9876 process: it is the only thing that closes idle Chrome
#   instances. "9876 not resident" has NO immediate symptom -- it only means instances pile up
#   for days until the machine is short on memory (config.json _idleCloseNote: "9876 not up =
#   instances only grow"; measured single instance ~646 MB / ~14 chrome.exe processes).
#   A reboot without this task therefore silently disables reclamation.
#
#   The task registration itself lives OUTSIDE the workspace (Windows task store): not in git,
#   not in the full package, and invisible to an in-repo grep. That is why the gate
#   publish-pipeline/scripts/check_hardcoded_root.js additionally scans the OS registrations
#   and turns red when a registered action path no longer exists.
#
# PATHS ARE SELF-DERIVED from $PSScriptRoot -- no workspace root hardcoded anywhere.
#   this file lives in <root>\publish-pipeline\scripts\  ->  $PSScriptRoot\..\.. = <root>
#   So a COPY of the workspace gets its own task pointing at its own starter, with no code edit:
#     powershell -File <copy>\publish-pipeline\scripts\install_auth_autostart.ps1 `
#                -TaskName PublishHub-dev-10876 -Port 10876
#   (plan: a copy should NOT stay registered -- register, test, then -Remove, to avoid two
#    reapers and two indistinguishable publish-center pages running side by side.)
#
# USAGE
#   -Query     read-only: task state + is the port listening (this is the M5 acceptance check)
#   -Restart   stop whatever listens on the port and start it again (NEEDED after editing
#              config.json -- thresholds are read into memory at startup, a port band change
#              does not take effect until the process restarts)
#   -Remove    unregister the task (the process, if running, is left alone)
#   (no switch) register/update the task for the CURRENT user, triggered at logon
#
# ASCII-only on purpose (PowerShell 5.1 reads BOM-less .ps1 as ANSI; non-ASCII would garble).

param(
  [string]$TaskName = 'PublishCenter-9876-Svc',
  [int]$Port = 9876,
  [switch]$Remove,
  [switch]$Query,
  [switch]$Restart
)

$ErrorActionPreference = 'Stop'

$starter = Join-Path $PSScriptRoot 'start_auth_manager_hidden.ps1'
$root    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

function Test-PortListening([int]$Port) {
  try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $Port); $c.Close(); return $true }
  catch { return $false }
}

function Get-ListenerPid([int]$Port) {
  # netstat instead of Get-NetTCPConnection: works for any process without elevation
  foreach ($line in (netstat -ano)) {
    if ($line -match "^\s*TCP\s+\S+:$Port\s+\S+\s+LISTENING\s+(\d+)\s*$") { return [int]$Matches[1] }
  }
  return $null
}

function Get-Status([string]$TaskName, [int]$Port) {
  # Returns data only -- it must NOT Write-Output anything, because the caller assigns the
  # result: `$st = Get-Status ...` would capture every Write-Output line into $st and print
  # nothing while the array itself stays truthy (that exact bug made -Query silent + always
  # exit 0 on the first attempt). Printing happens in the caller.
  $lines = @()
  $hasTask = $false
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($task) {
    $hasTask = $true
    $action = ($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ; '
    $lines += "task       : $TaskName  state=$($task.State)"
    $lines += "action     : $action"
    # The action must point at THIS workspace's starter; a stale path is exactly the silent
    # failure mode this whole file exists to prevent.
    $expectedDir = $PSScriptRoot
    if ($action -notmatch [regex]::Escape($expectedDir)) {
      $lines += "WARNING    : the registered action does not point at THIS workspace's scripts dir"
      $lines += "             expected to contain: $expectedDir"
      $lines += "             -> re-register with: install_auth_autostart.ps1 -TaskName $TaskName -Port $Port"
    }
  } else {
    $lines += "task       : $TaskName  NOT REGISTERED"
  }

  if (Test-PortListening $Port) {
    $lp = Get-ListenerPid $Port
    $lines += (("port $Port").PadRight(11) + ": LISTENING (pid $lp) - idle reaper is resident")
    $listening = $true
  } else {
    $lines += (("port $Port").PadRight(11) + ": not listening - no idle reaper running, instances only grow")
    $listening = $false
  }
  return [pscustomobject]@{ Lines = $lines; Ok = ($hasTask -and $listening) }
}

if ($Query) {
  # 1103 rename: with the default new name, fall back to the legacy task name once.
  if ($TaskName -eq 'PublishCenter-9876-Svc' -and -not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
    $TaskName = 'WorkBuddy-PublishCenter-9876'
  }
  $st = Get-Status $TaskName $Port
  foreach ($l in $st.Lines) { Write-Output $l }
  if ($st.Ok) { exit 0 } else { exit 1 }
}

if ($Remove) {
  if ($TaskName -eq 'PublishCenter-9876-Svc' -and -not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) {
    $TaskName = 'WorkBuddy-PublishCenter-9876'
  }
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Output "task $TaskName is not registered - nothing to remove"
    exit 0
  }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Output "removed task $TaskName (the running process, if any, was left alone)"
  exit 0
}

if ($Restart) {
  $lp = Get-ListenerPid $Port
  if ($lp) {
    Write-Output "stopping pid $lp on port $Port ..."
    Stop-Process -Id $lp -Force
    for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if (-not (Test-PortListening $Port)) { break } }
  } else {
    Write-Output "nothing listening on $Port"
  }
  & $starter
  exit $LASTEXITCODE
}

# ---- default: register / update the logon task -------------------------------
if (-not (Test-Path $starter)) {
  Write-Output "ERROR: starter not found: $starter"
  exit 1
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$starter`""

# At logon of the CURRENT user: the publish center owns Chrome profiles under this user's
# profile dir, and DPAPI-bound cookies cannot be decrypted by another account anyway.
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"

# StartWhenAvailable: a missed logon (e.g. task store busy at boot) still runs soon after.
# ExecutionTimeLimit zero = no limit (the default 3 days would kill a long-lived server).
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Description "PublishCenter on port $Port (hosts the idle Chrome instance reaper)" `
  -Force | Out-Null

Write-Output "registered task $TaskName"
Write-Output "  starter : $starter"
Write-Output "  workspace: $root"
Write-Output "  trigger : At logon of $env:USERDOMAIN\$env:USERNAME"
Write-Output ""
Write-Output "verify with:"
Write-Output "  powershell -NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\install_auth_autostart.ps1`" -Query"
Write-Output "  (expect: state=Ready and 'port $Port : LISTENING ... idle reaper is resident')"
Write-Output ""
Write-Output "NOTE: registering does not start it now. Use -Restart to (re)start immediately,"
Write-Output "      or simply log off / on. Editing config.json also requires a restart."
exit 0
