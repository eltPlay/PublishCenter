# install_opencode_daily_task.ps1 -- register / inspect / enable / disable / remove / run-now the
# Windows scheduled task that drives the daily publish batch through OpenCode
# (opencode_daily_publish.ps1).
#
# WHY THIS EXISTS
#   Client-side schedulers (WorkBuddy app automations / Qoder local automations) fire only
#   while the client is running, and they stop firing silently when the signed-in account
#   changes. A Windows scheduled task removes both constraints. It is NOT a second task
#   definition: it only wakes the wrapper, which in turn wakes the one real task body.
#
#   The registration itself lives OUTSIDE the workspace (Windows task store): not in git,
#   not in the full package, invisible to an in-repo grep. So this file is the single
#   auditable place that knows how to (re)create it.
#
#   A fresh registration lands DISABLED on purpose: the first 06:00 tick would otherwise
#   run a real batch within hours of setup, before anyone has watched one dry run.
#
# MISSED-TRIGGER TROUBLESHOOTING (read this before "the task did not run")
#   1. Is the machine logged in as the user that owns the task? A daily task registered for
#      a specific user does not run while that user is signed out.
#   2. -Query prints state + LastTaskResult. 0x41301 = still running, 0x0 = success,
#      0x1 = the wrapper exited 1 (opencode failed), anything else is a task-start failure.
#   3. The two workspace gates are NOT errors: a skip day or an already-done day makes the
#      wrapper exit 0 without touching the model. Check 临时文件\opencode_daily_publish_<date>.log
#      to tell "gated" from "never started".
#
# PATHS ARE SELF-DERIVED from $PSScriptRoot -- a copy of the workspace registers its own
# wrapper with no code edit. A copy should NOT stay registered (two tasks firing the same
# batch is exactly the duplicate-publish accident the gates exist to prevent).
#
# USAGE
#   (no switch)          register / update the task for the CURRENT user at the given -Time
#   -Query               read-only: task state, action, last run result, next run time
#   -Enable              enable an existing registration (no re-register needed)
#   -Disable             disable an existing registration
#   -Remove              unregister the task
#   -RunNow              start the registered task immediately (THIS RUNS A REAL BATCH)
#   -Disabled            register the task in a disabled state
#   -Time 06:00          daily trigger time (default 06:00)
#   -RepeatIntervalMin 30 / -RepeatUntil 12:00
#                       SELF-HEALING REPEAT WINDOW (0928 design): the trigger fires every
#   30 min from -Time until -RepeatUntil. A finished day is blocked cheaply by the wrapper's
#   daily_run_guard gate (mark complete happens ONLY at taskbook step 9), so extra ticks cost
#   zero model tokens; a day whose session died mid-run is NOT marked -> the next tick resumes
#   via the taskbook's 断点续跑 branch. Set -RepeatIntervalMin 0 for the old single-tick form.
#   -Hidden              no visible console window (removes the accidental-close surface; the
#                        task's own window is the process tree -- closing it kills the run).
#   -PromptFile <path>   register THIS machine's channel pointer (customer-dedicated machines
#                        point at e.g. cron\ld-shunqi-daily.prompt.txt instead of the default
#                        all-network daily prompt).
#   -Ledger <path>       separate daily_run_guard ledger for a second daily task on the SAME
#                        machine (the shunqi taskbook's all-row blocks the default ledger).
#                        Must match the ledger the taskbook's step marks -- keep the two in sync.
#   -Model provider/model pin the opencode model (1104: 示例企业D mcode->OpenCode cutover uses
#                        kimi-code-plan-cn/kimi-for-coding). Passed to the wrapper ->
#                        `opencode run --model`; REQUIRED when the config default model is
#                        a free/unwanted one (mimo-v2.6-flash-free on the ExampleD box).
#
# Saved as UTF-8 WITH BOM on purpose: PowerShell 5.1 decodes a BOM-less .ps1 as GBK and
# would corrupt the Chinese path literals below (see 规范\Windows脚本与编码规范.md).

param(
  [string]$TaskName = 'WorkBuddy-DailyPublish-OpenCode',
  [string]$Time = '06:00',
  [int]$TimeLimitHours = 5,
  [int]$RepeatIntervalMin = 30,
  [string]$RepeatUntil = '12:00',
  [string]$PromptFile = '',
  # 0929 客户机坑：任务计划程序理论上从注册表读 PATH，但实测有会话拿不到 OpenCodeCli\bin
  # ⇒ 允许把 CLI 绝对路径钉进 wrapper 参数，PATH 不再是单点依赖。
  [string]$OpenCode  = '',
  # 0929 社交日批：一条客户机跑多条每日任务时，顺企任务书 mark 的是默认台账 customer=all，
  # 会把同日第二条任务的 guard check 拦死 ⇒ 每条任务用独立台账文件（透传给 wrapper -Ledger）。
  [string]$Ledger    = '',
  [string]$Model     = '',
  # 1114: 只对这家企业查跳过日（多企业共用一张 skip-days 台账时用）；空＝旧行为。
  [string]$SkipScope = '',
  # 1207: 单跑锁的 scope（企业名或 all）。空＝wrapper 沿用 -SkipScope，再空＝all。
  [string]$RunScope = '',
  # 1207: 班次维度（默认 daily；示例企业B独立任务可传 example_b）。
  [string]$Shift = 'daily',
  [int]$LockTtlMin = 360,
  # 1114: 周六/周日不启动模型（daily 触发的任务靠它停周末）。
  [switch]$WeekdaysOnly,
  [switch]$Hidden,
  [switch]$Query,
  [switch]$Remove,
  [switch]$RunNow,
  [switch]$Disabled,
  [switch]$Enable,
  [switch]$Disable
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$wrapper = Join-Path $PSScriptRoot 'opencode_daily_publish.ps1'
$root    = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

if ($Query) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) {
    Write-Host ("task       : {0}  NOT REGISTERED" -f $TaskName)
    exit 1
  }
  $info = Get-ScheduledTaskInfo -TaskName $TaskName
  Write-Host ("task       : {0}  state={1}" -f $TaskName, $task.State)
  Write-Host ("action     : {0}" -f (($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join ' ; '))
  $trigText = ($task.Triggers | ForEach-Object { '{0} repeat={1}/{2}' -f $_.StartBoundary, $_.Repetition.Interval, $_.Repetition.Duration }) -join ' ; '
  Write-Host ("trigger    : {0}" -f $trigText)
  Write-Host ("lastRun    : {0}  result=0x{1:X}" -f $info.LastRunTime, $info.LastTaskResult)
  Write-Host ("nextRun    : {0}" -f $info.NextRunTime)
  if ($task.Actions.Arguments -notmatch [regex]::Escape($PSScriptRoot)) {
    Write-Host 'WARNING    : the registered action does not point at THIS workspace''s scripts dir'
    Write-Host ("             expected to contain: {0}" -f $PSScriptRoot)
    Write-Host ("             -> re-register: install_opencode_daily_task.ps1 -TaskName {0}" -f $TaskName)
    exit 1
  }
  exit 0
}

if ($Enable -or $Disable) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host ("task {0} is not registered - register it first" -f $TaskName); exit 1 }
  if ($Enable)  { Enable-ScheduledTask  -TaskName $TaskName | Out-Null }
  if ($Disable) { Disable-ScheduledTask -TaskName $TaskName | Out-Null }
  Write-Host ("task {0} state={1}" -f $TaskName, (Get-ScheduledTask -TaskName $TaskName).State)
  exit 0
}

if ($Remove) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host ("task {0} is not registered - nothing to remove" -f $TaskName); exit 0 }
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host ("removed task {0}" -f $TaskName)
  exit 0
}

if ($RunNow) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { Write-Host ("task {0} is not registered - nothing to run" -f $TaskName); exit 1 }
  Write-Host 'NOTE: this starts a REAL batch (both workspace gates still apply).'
  Start-ScheduledTask -TaskName $TaskName
  Write-Host ("started task {0} - watch 临时文件\opencode_daily_publish_*.log" -f $TaskName)
  exit 0
}

# ---- default: register / update ----------------------------------------------
if (-not (Test-Path $wrapper)) {
  Write-Host ("ERROR: wrapper not found: {0}" -f $wrapper)
  exit 1
}

if ($PromptFile -and -not (Test-Path $PromptFile)) {
  Write-Host ("ERROR: prompt file not found: {0}" -f $PromptFile); exit 1
}
$argLine = "-NoProfile -ExecutionPolicy Bypass -File `"{0}`"" -f $wrapper
if ($PromptFile) { $argLine += (" -PromptTemplate `"{0}`"" -f $PromptFile) }
if ($OpenCode) { $argLine += (" -OpenCode `"{0}`"" -f $OpenCode) }
if ($Ledger)    { $argLine += (" -Ledger `"{0}`"" -f $Ledger) }
if ($SkipScope) { $argLine += (" -SkipScope `"{0}`"" -f $SkipScope) }
if ($RunScope)  { $argLine += (" -RunScope `"{0}`"" -f $RunScope) }
if ($Shift -and $Shift -ne 'daily') { $argLine += (" -Shift `"{0}`"" -f $Shift) }
if ($LockTtlMin -ne 360) { $argLine += (" -LockTtlMin {0}" -f $LockTtlMin) }
if ($WeekdaysOnly) { $argLine += ' -WeekdaysOnly' }
if ($Model)     { $argLine += (" -Model `"{0}`"" -f $Model) }
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argLine -WorkingDirectory $root

$trigger = New-ScheduledTaskTrigger -Daily -At $Time
if ($RepeatIntervalMin -gt 0) {
  $t0 = [datetime]::ParseExact($Time, 'HH:mm', $null)
  $t1 = [datetime]::ParseExact($RepeatUntil, 'HH:mm', $null)
  $durH = [math]::Floor((((($t1 - $t0).TotalHours) + 24) % 24))
  if ($durH -lt 1) { $durH = 1 }
  # PS 5.1: a Daily trigger's Repetition starts null -- build a valid CIM instance via a
  # throwaway Once trigger, then attach it (setting sub-properties on null just throws).
  $rep = (New-ScheduledTaskTrigger -Once -At (Get-Date) `
            -RepetitionInterval (New-TimeSpan -Minutes $RepeatIntervalMin) `
            -RepetitionDuration (New-TimeSpan -Hours $durH)).Repetition
  $trigger.Repetition = $rep
}

# StartWhenAvailable: a trigger missed while the machine was off still runs soon after.
# IgnoreNew: a still-running batch is never started twice (the gates are the second line
# of defence, not the first).
$setParams = @{
  AllowStartIfOnBatteries = $true
  DontStopIfGoingOnBatteries = $true
  StartWhenAvailable = $true
  MultipleInstances = 'IgnoreNew'
  ExecutionTimeLimit = (New-TimeSpan -Hours $TimeLimitHours)
}
if ($Hidden) { $setParams['Hidden'] = $true }
$settings = New-ScheduledTaskSettingsSet @setParams

$task = Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Description ("Daily publish batch via OpenCode (repeat window {0}..{1} every {2}min, self-heal via daily_run_guard); wrapper: {3}" -f $Time, $RepeatUntil, $RepeatIntervalMin, $wrapper) `
  -Force
if ($Disabled) { Disable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null }

Write-Host ("registered task {0}" -f $TaskName)
Write-Host ("  wrapper  : {0}" -f $wrapper)
Write-Host ("  workspace: {0}" -f $root)
Write-Host ("  trigger  : daily at {0}, repeat every {1}min until {2} (current user, runs only while this user is signed in)" -f $Time, $RepeatIntervalMin, $RepeatUntil)
if ($PromptFile) { Write-Host ("  pointer  : {0}" -f $PromptFile) }
if ($SkipScope) { Write-Host ("  skipScope: {0}" -f $SkipScope) }
if ($RunScope)  { Write-Host ("  runScope : {0}" -f $RunScope) }
if ($Shift -ne 'daily') { Write-Host ("  shift    : {0}" -f $Shift) }
if ($WeekdaysOnly) { Write-Host '  weekdays : yes (Sat/Sun exit 0, no model run)' }
if ($Hidden)     { Write-Host '  hidden   : yes (no console window to watch -- tail the wrapper log instead)' }
Write-Host ("  state    : {0}" -f (Get-ScheduledTask -TaskName $TaskName).State)
Write-Host ''
Write-Host 'verify with:'
Write-Host ("  powershell -NoProfile -ExecutionPolicy Bypass -File `"{0}\install_opencode_daily_task.ps1`" -Query" -f $PSScriptRoot)
Write-Host '  (expect: state=Ready and an action pointing at THIS workspace scripts dir)'
Write-Host ''
Write-Host 'a fresh registration is DISABLED; turn it on only after a dry run looks right:'
Write-Host ("  ... -Query     # look first")
Write-Host ("  ... -DryRun via the wrapper, then  ... -Enable")
exit 0
