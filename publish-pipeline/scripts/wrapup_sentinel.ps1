# wrapup_sentinel.ps1 - machine-level wrapup wrapper for the ExampleD box (1113).
# ASCII only per workspace rule (.ps1/.bat must not contain non-ASCII).
# Registered by install_wrapup_task.ps1 as PublishCenter-Wrapup-ExampleD (daily 23:30).
$ProgressPreference = 'SilentlyContinue'
$scriptDir = $PSScriptRoot
$root = (Get-Item (Split-Path $scriptDir -Parent)).Parent.FullName   # <root>\publish-pipeline\scripts -> <root>
$node = Join-Path $root 'runtime\node\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
& $node (Join-Path $scriptDir 'auto_wrapup.js') --hours 6 --product-hours 24
exit $LASTEXITCODE
