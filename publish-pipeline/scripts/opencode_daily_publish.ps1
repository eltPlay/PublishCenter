# opencode_daily_publish.ps1 -- drive the daily all-network publish task through OpenCode.
# Registered as a Windows scheduled task by install_opencode_daily_task.ps1.
#
# WHY THIS EXISTS
#   The daily publish task used to be driven only by client-side schedulers (WorkBuddy app
#   automations / Qoder local automations). Those fire only while the client happens to be
#   running, and they go silent -- with no error -- when the signed-in account changes.
#   A Windows scheduled task has neither constraint, and `opencode run` is OpenCode's
#   documented non-interactive entry point, so this wrapper glues the two together.
#   It replaces NOTHING: the task body stays where it already lives (see CONTRACT below).
#
# CONTRACT
#   - Two workspace gates run FIRST and short-circuit the whole run:
#       skip_days.js check        -> exit 1 means "today is a declared skip day"
#       daily_run_guard.js check  -> exit 1 means "this batch already ran today"
#     A gate hit exits 0 on purpose: nothing is broken, there is just nothing to do.
#     It saves a whole model session that the task prompt would otherwise burn only to
#     discover the same thing at its own step zero.
#   - The task body lives in exactly ONE place and is never copied here:
#       .workbuddy\zcode-backup\automations\app-automation-9796c9b8.prompt.txt
#     We pass only a one-line pointer to it, because a 36 KB prompt cannot survive the
#     ~32 K Windows command-line limit. Keep the pointer short and single-line.
#   - Nothing is hardcoded to a workspace path: the root is derived from $PSScriptRoot,
#     so a copy of the workspace drives its own task from its own scripts dir.
#
# USAGE
#   powershell -NoProfile -ExecutionPolicy Bypass -File opencode_daily_publish.ps1
#   ... -Date 2026-09-26     # pretend it is another day
#   ... -DryRun              # print the gates + the exact command, run nothing
#   ... -Force               # ignore gate hits (manual re-run of today)
#   ... -OpenCode <path>     # pin the opencode CLI (default: whatever is on PATH)
#   ... -Ledger <path>       # separate daily_run_guard ledger (multi-task machines;
#                            #   e.g. publish-pipeline\daily-run-log-social.json)
#   ... -Model provider/model#variant
#
# Saved as UTF-8 WITH BOM on purpose: PowerShell 5.1 decodes a BOM-less .ps1 as GBK and
# would corrupt the Chinese path literal below (see 规范\Windows脚本与编码规范.md).

param(
  [string]$Date = (Get-Date -Format 'yyyy-MM-dd'),
  [switch]$DryRun,
  [switch]$Force,
  [string]$OpenCode = '',
  [string]$Agent = 'build',
  [string]$Model = '',
  [string]$PromptTemplate = '',
  # 1114: 跳过日只看指定 scope（客户机多企业任务共用一张 skip-days 台账时，
  #   别家企业的跳过日不该把本任务也停掉；空＝旧行为，任何记录都停）。
  [string]$SkipScope = '',
  # 1114: 只跑工作日（周六/周日直接退出 0，不启动模型）。计划任务本身是 daily 触发，
  #   周末靠这道闸停；空＝旧行为（每天都跑）。
  [switch]$WeekdaysOnly,
  # 1207: 单跑锁的 scope（企业名或 all）。空＝沿用 -SkipScope，再空＝all。
  #   同一企业同一天同一班次只允许一个入口真跑；不同企业互不误伤。
  [string]$RunScope = '',
  # 1207: 班次维度（默认 daily；示例企业B独立任务可传 example_b）。
  [string]$Shift = 'daily',
  # 1207: 租约长度（分钟）。run 子命令持有锁期间每 60 秒续租；进程被杀后由下一个入口按 pid 死亡回收。
  [int]$LockTtlMin = 360,
  # 0929: point daily_run_guard at a SEPARATE ledger file. Needed when one machine runs
  # several daily tasks: the shunqi taskbook marks customer=all on the default ledger and
  # would block every other task's same-day check. Empty = default ledger (old behaviour).
  [string]$Ledger = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# opencode --format json writes UTF-8 bytes, but PS 5.1 decodes native-command stdout
# with the console codepage (936 on this machine) -> Chinese in the captured log arrives
# mojibake'd (observed 0928 pilot). Re-decode the child's stdout as UTF-8 before capture.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = Join-Path $root 'runtime\node\node.exe'
$tmp  = Join-Path $root '临时文件'
if (-not (Test-Path $tmp)) { New-Item -ItemType Directory -Path $tmp | Out-Null }
$log  = Join-Path $tmp ("opencode_daily_publish_{0}.log" -f $Date)

# Write-Host (not Write-Output) on purpose: a function that both logs and returns a value
# would otherwise leak every log line into its return value (a trap already hit in
# install_auth_autostart.ps1, where it made -Query silent and always exit 0).
function Write-Log([string]$Message) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  Add-Content -Path $log -Value $line -Encoding utf8
}

function Invoke-Gate([string]$Script, [string[]]$GateArgs) {
  $path = Join-Path $root ("publish-pipeline\scripts\{0}" -f $Script)
  $out  = & $node $path @GateArgs 2>&1
  $code = $LASTEXITCODE
  foreach ($line in @($out)) { Write-Log ("    {0}" -f $line) }
  return [int]$code
}

Write-Log ("== opencode daily publish | date={0} dryRun={1} force={2} ==" -f $Date, [bool]$DryRun, [bool]$Force)
Write-Log ("root={0}" -f $root)
if ($SkipScope) { Write-Log ("skipScope : {0}" -f $SkipScope) }
if ($WeekdaysOnly) {
  $dow = ([datetime]::ParseExact($Date, 'yyyy-MM-dd', $null)).DayOfWeek
  if ($dow -eq [DayOfWeek]::Saturday -or $dow -eq [DayOfWeek]::Sunday) {
    Write-Log 'GATE: weekend (WeekdaysOnly) -> nothing to do'
    exit 0
  }
}

if (-not (Test-Path $node)) { Write-Log ("ERROR: node not found: {0}" -f $node); exit 3 }

# ---- gates -------------------------------------------------------------------
if ($Force) {
  Write-Log 'GATE: -Force supplied, both gates skipped'
} elseif ($DryRun) {
  Write-Log 'GATE: -DryRun supplied, evaluating gates read-only'
}

if (-not $Force) {
  $skipArgs = @('check', $Date)
  if ($SkipScope) { $skipArgs += @('--scope', $SkipScope) }
  $gateSkip  = Invoke-Gate 'skip_days.js' $skipArgs
  if ($gateSkip -eq 1)  { Write-Log ("GATE: skip_days hit (exit 1) -> nothing to do today"); exit 0 }
  if ($gateSkip -ne 0)  { Write-Log ("GATE ERROR: skip_days exit {0} (not a skip) -> aborting instead of silently doing nothing" -f $gateSkip); exit 3 }
  $guardArgs = @('check', $Date, '--customer', 'all')

  if ($Ledger) {

    # Anchor a relative ledger to the workspace root: the gates run before Push-Location,

    # and a cwd difference would silently point at a stray ledger elsewhere -- guard reads a

    # missing file as NOT_DONE, so the day's finish would never block and the batch re-runs.

    $lp = if ($Ledger -match '^([A-Za-z]:|[\\/])') { $Ledger } else { Join-Path $root $Ledger }

    $guardArgs += @('--ledger', $lp)

  }
  $gateDone = Invoke-Gate 'daily_run_guard.js' $guardArgs
  if ($gateDone -eq 1)  { Write-Log ("GATE: daily_run_guard hit (exit 1) -> already ran today"); exit 0 }
  if ($gateDone -ne 0)  { Write-Log ("GATE ERROR: daily_run_guard exit {0} (not 'already ran') -> aborting" -f $gateDone); exit 3 }
  Write-Log 'GATE: both gates passed'
}

# ---- resolve the CLI + build the one-line pointer ----------------------------
if (-not $OpenCode) {
  $found = Get-Command opencode -ErrorAction SilentlyContinue
  if ($found) { $OpenCode = $found.Source }
}
if (-not $OpenCode -or -not (Test-Path $OpenCode)) {
  Write-Log 'ERROR: opencode CLI not found on PATH; pass -OpenCode <path>'
  exit 3
}

if (-not $PromptTemplate) { $PromptTemplate = Join-Path $root 'publish-pipeline\cron\opencode-daily-publish.prompt.txt' }
if (-not (Test-Path $PromptTemplate)) { Write-Log ("ERROR: prompt template not found: {0}" -f $PromptTemplate); exit 3 }

$tpl = Get-Content -Path $PromptTemplate -Raw -Encoding UTF8
$msg = $tpl.Replace('{{ROOT}}', $root).Replace('{{DATE}}', $Date)
# Collapse to a single line: the message travels through a .cmd shim, and embedded
# newlines there are a silent corruption source.
$msg = ($msg -replace '\r?\n', ' ').Trim()

$argv = @('run', '--agent', $Agent, '--auto', '--format', 'json', '--title', ("daily-publish {0}" -f $Date))
if ($Model) { $argv += @('--model', $Model) }
$argv += $msg

Write-Log ("opencode : {0}" -f $OpenCode)
Write-Log ("agent    : {0}{1}" -f $Agent, $(if ($Model) { "  model: $Model" } else { '' }))
Write-Log ("pointer  : {0}" -f $msg)

# ---- 1207: 每日发布班单跑锁 ------------------------------------------------
# 判据正本＝publish-pipeline\lib\daily-shift-lock.js，CLI＝daily_shift_lock.js。
# 锁由 run 子命令的 supervisor 进程持有（owner pid = supervisor）并每 60 秒续租：
#   - 同一企业/日期/班次已有活实例 ⇒ 本入口打印 DENIED+持有者并退 3，不启动模型；
#   - supervisor 被杀 ⇒ pid 死亡，下一个入口立刻接管（无需人工清锁）；
#   - 不同企业（scope 不同）互不冲突；scope=all 与任何具名企业互斥。
# 锁在两道 workspace gate 之后才取：今天已跑完/跳过日不该占锁。
$lockScript = Join-Path $root 'publish-pipeline\scripts\daily_shift_lock.js'
$lockScope = if ($RunScope) { $RunScope } elseif ($SkipScope) { $SkipScope } else { 'all' }
$lockEntry = ('windows-task-{0}-{1}' -f $lockScope, $Shift)
$lockCommon = @('--scope', $lockScope, '--date', $Date, '--shift', $Shift, '--entry', $lockEntry)
Write-Log ("lock     : scope={0} shift={1} entry={2} ttl={3}min" -f $lockScope, $Shift, $lockEntry, $LockTtlMin)
if (-not (Test-Path $lockScript)) {
  Write-Log ("ERROR: lock script not found: {0}" -f $lockScript)
  exit 3
}
$acqArgs = @('acquire') + $lockCommon + @('--owner-pid', [string]$PID, '--ttl-min', [string]$LockTtlMin)
$lockPreview = ($acqArgs | ForEach-Object { if ($_ -match '\s') { '"{0}"' -f $_ } else { $_ } }) -join ' '
Write-Log ("lock cmd : node {0}" -f $lockPreview)

if ($DryRun) {
  Write-Log 'DRY-RUN: not invoking opencode (lock not acquired)'
  exit 0
}

# 锁的 owner pid ＝本 wrapper（不是 acquire 子进程）：wrapper 存活期间锁有效；wrapper 被杀
# 后下一个入口探到 pid 死亡立即回收。租约 360min 只是 pid 探活失败时的兜底。
$eapLock = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
$acq = & $node $lockScript @acqArgs 2>&1
$acqCode = $LASTEXITCODE
$ErrorActionPreference = $eapLock
foreach ($l in $acq) { Write-Log ("lock| {0}" -f $l) }
if ($acqCode -eq 3) {
  Write-Log 'LOCK DENIED: 同一企业/日期/班次已有入口在跑；持有者与时间见 临时文件\run-locks\daily-shift\rejections.jsonl'
  exit 3
}
if ($acqCode -ne 0) {
  Write-Log ("LOCK ERROR: acquire exit {0} -> 不启动模型（fail-closed）" -f $acqCode)
  exit 3
}

# ---- run ---------------------------------------------------------------------
# ⚠ The OpenCode desktop app injects an environment variable PWD pointing at ITS OWN
# project directory, and opencode-cli picks the project directory from PWD rather than
# from the real process cwd -- silently: the tools work, they just operate on the wrong
# files and AGENTS.md is not loaded.
# SCOPE (measured 0926 -- do not over-generalize): PWD is PROCESS-INJECTED by the desktop
# app, not a persistent variable (HKCU\Environment and Machine both lack it), and a
# scheduled task's own environment was measured to contain none of these variables. So
# this cleanup is a NO-OP for the scheduled task; it matters only when a human runs the
# wrapper from a desktop terminal. Kept as a harmless guard so both paths behave alike.
Remove-Item Env:\PWD -ErrorAction SilentlyContinue

Push-Location $root
$eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
try {
  $oc = & $OpenCode @argv 2>&1
  $code = $LASTEXITCODE
} finally {
  $relArgs = @('release') + $lockCommon
  $rel = & $node $lockScript @relArgs 2>&1
  foreach ($l in $rel) { Write-Log ("lock| {0}" -f $l) }
  $ErrorActionPreference = $eap
  Pop-Location
}
# 1110: tee the CLI stream to the log AND stdout. Provider errors used to live only in the log
# file, so mcode_daily_publish.ps1's fallback classifier never saw them and misjudged
# provider.no-route as a non-provider cause -> the chain stopped at kimi (1110: 8 sentinels lost).
$oc | Out-File -FilePath $log -Append -Encoding utf8
$oc | ForEach-Object { Write-Host $_ }

Write-Log ("== finished | exit={0} ==" -f $code)
exit $code
