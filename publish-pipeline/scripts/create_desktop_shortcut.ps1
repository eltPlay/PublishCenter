# create_desktop_shortcut.ps1 -- make (or refresh) the "publish center" desktop shortcut.
#
# 1028: the shortcut is GENERATED here, never shipped as a .lnk inside the migration package.
#   A .lnk is an absolute target path + workdir + icon index frozen on the machine that made it,
#   and the desktop itself is per-user (OneDrive redirection, multiple accounts, GPO). Shipping
#   one means "extract, then drag this file to your desktop and hope the folder name matches".
#   This script re-derives the workspace root from its own location ($PSScriptRoot) and asks
#   Windows for the real desktop folder, so it works on any machine, any path, any user.
#
# Idempotent: an existing shortcut is overwritten with the current paths.
# Console output is ASCII only (cmd runs cp936); Chinese lives in the shortcut name only.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File publish-pipeline\scripts\create_desktop_shortcut.ps1
#   ... -Name "PublishCenter"     # different shortcut label
#   ... -IconPath "C:\x\app.ico,0" # override the icon
[CmdletBinding()]
param(
  [string]$Name = '发布中心',
  [string]$IconPath,
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'

function Say([string]$m) { if (-not $Quiet) { Write-Host $m } }

# workspace root: <root>\publish-pipeline\scripts\this-file -> two levels up
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$target = Join-Path $root 'publish-pipeline\start-auth-manager.bat'
$workdir = Join-Path $root 'publish-pipeline'

if (-not (Test-Path -LiteralPath $target)) {
  Write-Host "[NG] launcher not found: $target"
  Write-Host '     run this from the workspace copy of publish-pipeline\scripts (not from a zip or a temp dir).'
  exit 1
}

$desktop = [Environment]::GetFolderPath('Desktop')
if ([string]::IsNullOrWhiteSpace($desktop) -or -not (Test-Path -LiteralPath $desktop)) {
  Write-Host '[NG] this user has no desktop folder (service account / no profile?)'
  exit 1
}

$lnk = Join-Path $desktop ($Name + '.lnk')

if ([string]::IsNullOrWhiteSpace($IconPath)) {
  $chrome = Join-Path $root 'chrome-win64\chrome.exe'
  if (Test-Path -LiteralPath $chrome) { $IconPath = $chrome + ',0' }
}

try {
  $wsh = New-Object -ComObject WScript.Shell
  $sc = $wsh.CreateShortcut($lnk)
  $sc.TargetPath = $target
  $sc.WorkingDirectory = $workdir
  # 7 = minimized: the .bat itself only starts node hidden and opens the dashboard in the browser.
  $sc.WindowStyle = 7
  $sc.Description = '发布中心 9876 -- start the auth service and open the dashboard'
  if (-not [string]::IsNullOrWhiteSpace($IconPath)) { $sc.IconLocation = $IconPath }
  $sc.Save()
} catch {
  Write-Host "[NG] could not write the shortcut: $($_.Exception.Message)"
  exit 1
}

# Read it back: a shortcut that saved but points elsewhere is worse than no shortcut.
$chk = $wsh.CreateShortcut($lnk)
if (-not (Test-Path -LiteralPath $lnk)) { Write-Host '[NG] shortcut file was not created'; exit 1 }
if ($chk.TargetPath -ne $target) {
  Write-Host "[NG] shortcut target mismatch: $($chk.TargetPath)"
  exit 1
}

Say ("[OK]   shortcut : " + $lnk)
Say ("       target   : " + $chk.TargetPath)
Say ("       start in : " + $chk.WorkingDirectory)
exit 0
