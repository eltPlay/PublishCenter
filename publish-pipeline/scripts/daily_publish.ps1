# daily_publish.ps1 -- CUSTOMER-side daily-shift wrapper (renamed from mcode_daily_publish.ps1, 1112; mcode is the optional executor)
# (executor cutover 1013: OpenCode CLI -> mcode exec, model MiniMax-M3.1-Flash).
# 1110 user decision: minimax/kimi/token-rhythnm(BYOK) retired -- primary was alibaba-token-plan-cn/qwen3.8-flash.
# 1117 user decision: publish class aligned with create class on qianfan-token-plan/deepseek-v4.1-flash-1017.
#   SUPERSEDED 1130 user decision: Baidu Qianfan retired and REMOVED from providers (global
#   ~/.config/opencode/opencode.json: provider + providers entries deleted; the opencode.db credential row
#   stays as the documented re-port path). Both classes back on alibaba-token-plan-cn/qwen3.8-flash;
#   fallback opencode/deepseek-v4.1-flash-free unchanged.
# mcode only knows minimax BYOK: a non-minimax primary model runs on the opencode executor, mcode exec skipped.
# 1105: Preview 已下线（官方由 M3.1-Flash 承接），模型名统一改为正式名。
# Mirrors opencode_daily_publish.ps1 shape: two gates first, single-line pointer message,
# UTF-8 re-decode of child stdout (PS 5.1 GBK trap), log under 临时文件\.
#
# IDENTITY NOTE (cutover plan F): production runs ONLY as the signed-in desktop user
# (scheduled-task principal Administrator + InteractiveToken). NEVER queue this wrapper or
# a bare `mcode exec` on the SYSTEM command lane: it would write D:\mcode-client-data as
# SYSTEM and mix identities with production runs. Manual smoke/rehearsal runs therefore
# pass -DataDir D:\mcode-client-smoke-data (separate tree, zero mixing).
#
# USAGE (customer machine, desktop-user context):
#   powershell -NoProfile -ExecutionPolicy Bypass -File daily_publish.ps1
#   ... -Date 2026-10-14 -DryRun     # print gate results + exact command line, run nothing
#   ... -Force                       # bypass gate short-circuit (manual re-run)
#   ... -PromptTemplate publish-pipeline\cron\ld-shunqi-create.prompt.txt -Timeout 1h50m
#
# Gates semantics mirror the opencode wrapper: exit 1 from skip_days.js / daily_run_guard.js
# means "hit" (declared skip day / batch already ran today) -> wrapper exits 0 on purpose.
# ASCII-only source (PS 5.1 GBK trap). Paths self-derived from $PSScriptRoot (M0).
param(
  [string]$Date = (Get-Date -Format 'yyyy-MM-dd'),
  [switch]$DryRun,
  [switch]$Force,
  # 1101: preflight.js replaces [two gates + session gate + taskbook step-0's eight checks]
  # with one command. It exits 2 when a criterion is unreadable (this wrapper turns that into
  # exit 3) and writes a snapshot to the tmp\preflight-*.json.
  # -NoPreflight falls back to the old path (two gates + ld_gate) -- troubleshooting only.
  [switch]$NoPreflight,
  [string]$PromptTemplate = 'publish-pipeline\cron\ld-shunqi-daily.prompt.txt',
  [string]$Ledger = '',
  [string]$Model = 'alibaba-token-plan-cn/qwen3.8-flash',
  # 1110 用户定：minimax/kimi/基元律动（token-rhythnm BYOK）退役；1117 对齐千帆；1130 用户定：百度千帆
  # 退役并从供应商删除，两班（00:30 创作班＋06:00 发布班）执行模型回到 alibaba-token-plan-cn/qwen3.8-flash。
  # 链＝qwen3.8-flash 主 + deepseek-v4.1-flash-free 兜底；cron/sq-free-pool.json 那份只管示例企业A创作侧模型池。
  # mcode 只认 minimax BYOK ⇒ 非 minimax 主模型直接走 opencode 执行器。opencode 侧凭据由
  # opencode-kimi-setup.py 写入 Administrator 的 ~/.config/opencode/opencode.json。
  [string]$FallbackModels = 'opencode/deepseek-v4.1-flash-free',
  [string]$OpenCodeCli = 'D:\OpenCodeCli\bin\opencode.cmd',
  [string]$Effort = '',
  [string]$Config = 'D:\mcode-client\config.yaml',
  # mcode exec only accepts single-unit durations (500ms/30s/2m); compound forms like
  # 5h30m are rejected with exit 2 (1014 first-run). 5h30m -> 330m, 1h50m -> 110m.
  [string]$Timeout = '330m',
  [string]$McodeCli = 'D:\mcode-client\code\cli.js',
  # 1013 ABI note: the mcode bundle ships better-sqlite3 built for NODE_MODULE_VERSION 137
  # (Node 24); the workspace runtime node is 22 (127) -> exec dies on sqlite open. A portable
  # Node 24 rides along in the deploy zip at D:\mcode-client\node24\node.exe; prefer it,
  # fall back to an explicit -NodeExe, then to the workspace runtime node.
  [string]$NodeExe = '',
  [string]$DataDir = 'D:\mcode-client-data',
  [string]$OutputFormat = 'text',
  # 1207: 每日发布班单跑锁（企业×日期×班次）。空＝按 prompt 模板推导：
  #   ld-shunqi-* -> 示例企业D；ld-shunqi-create -> shift=create，其余 -> daily。
  [string]$RunScope = '',
  [string]$Shift = '',
  [int]$LockTtlMin = 360
)
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$node = Join-Path $root 'runtime\node\node.exe'
$nodeExe = if ($NodeExe) { $NodeExe } elseif (Test-Path 'D:\mcode-client\node24\node.exe') { 'D:\mcode-client\node24\node.exe' } else { $node }
$lockScript = Join-Path $root 'publish-pipeline\scripts\daily_shift_lock.js'
$lockScope = if ($RunScope) { $RunScope } elseif ($PromptTemplate -match 'ld-shunqi') { '示例企业D' } else { 'all' }
$lockShift = if ($Shift) { $Shift } elseif ($PromptTemplate -match 'ld-shunqi-create') { 'create' } else { 'daily' }
$lockEntry = ('windows-task-{0}-{1}' -f $lockScope, $lockShift)
$lockCommon = @('--scope', $lockScope, '--date', $Date, '--shift', $lockShift, '--entry', $lockEntry)
$tmp  = Join-Path $root '临时文件'
if (-not (Test-Path $tmp)) { New-Item -ItemType Directory -Path $tmp | Out-Null }
$log  = Join-Path $tmp ("daily_publish_{0}.log" -f $Date)

function Write-Log([string]$m) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  Add-Content -Path $log -Value $line -Encoding UTF8
  Write-Host $line
}

function Invoke-Gate([string]$rel, [string[]]$gargs) {
  # PS 5.1 trap: with EAP=Stop a native command writing stderr under 2>&1 raises a
  # terminating NativeCommandError -> relax around native calls, restore after.
  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out  = & $node (Join-Path $root $rel) @gargs 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $eap
  foreach ($l in $out) { Write-Log ("gate| {0}" -f $l) }
  return [int]$code
}

# 1207: 单跑锁（minimax 路径由本 wrapper 用 run supervisor 持有；其它路径透传给
# opencode_daily_publish.ps1，避免同一 (企业,日期,班次) 被两个入口同时真跑）。
Write-Log ("LOCK: scope={0} shift={1} entry={2} ttl={3}min" -f $lockScope, $lockShift, $lockEntry, $LockTtlMin)
if (-not (Test-Path $lockScript)) { Write-Log ("ERROR: lock script not found: {0}" -f $lockScript); exit 3 }

Write-Log ("== daily wrapper | date={0} dryRun={1} force={2} model={3} ==" -f $Date, [bool]$DryRun, [bool]$Force, $Model)
Write-Log ("root={0}" -f $root)

if (-not (Test-Path $node))     { Write-Log ("ERROR: node not found: {0}" -f $node); exit 3 }
if (-not (Test-Path $nodeExe))  { Write-Log ("ERROR: exec node not found: {0} (node24 deploy missing?)" -f $nodeExe); exit 3 }
if ($Model -match '^minimax' -and -not (Test-Path $McodeCli)) { Write-Log ("ERROR: mcode cli not found: {0} (deploy zip missing?)" -f $McodeCli); exit 3 }
if (-not (Test-Path $Config))   { Write-Log ("ERROR: runtime config not found: {0} (secret downlink missing?)" -f $Config); exit 3 }

# ---- 1101: preflight.js replaces "two gates + session gate" in one command. The criteria are
#      still the three scripts -- it requires them and never copies an arithmetic. Exit codes:
#      0=RUN / 1=STOP (normal business state: exit this sentinel, zero tokens) / 2=ERROR
#      (criterion unreadable -> exit 3 so the log shouts; never treat it as "nothing to do").
#      Why: step-0's eight checks cost ~20 agent rounds, and every round resends the 48 KB taskbook.
$pfProfile = ''
if ($PromptTemplate -match 'ld-shunqi-daily') { $pfProfile = 'ld-publish' }
elseif ($PromptTemplate -match 'ld-shunqi-create') { $pfProfile = 'ld-create' }
elseif ($PromptTemplate -match 'example_a-shunqi') { $pfProfile = 'yunyi' }

$usedPreflight = $false
if (-not $Force -and -not $NoPreflight -and $pfProfile) {
  $pfArgs = @('--profile', $pfProfile, '--date', $Date)
  if ($Ledger) {
    # Anchor a relative ledger to the workspace root: the gates run before Push-Location, and a
    # cwd difference would silently point at a stray ledger elsewhere.
    $lp = if ($Ledger -match '^([A-Za-z]:|[\\/])') { $Ledger } else { Join-Path $root $Ledger }
    $pfArgs += @('--ledger', $lp)
  }
  $pf = Invoke-Gate 'publish-pipeline\scripts\preflight.js' $pfArgs
  if ($pf -eq 1) { Write-Log 'PREFLIGHT: STOP -> nothing to do this sentinel'; exit 0 }
  if ($pf -ne 0) { Write-Log ("PREFLIGHT ERROR: exit {0} (not a stop) -> aborting instead of silently doing nothing" -f $pf); exit 3 }
  Write-Log 'PREFLIGHT: RUN'
  $usedPreflight = $true
} elseif (-not $Force) {
  Write-Log 'PREFLIGHT: skipped (-NoPreflight) -> falling back to the two gates'
}

# ---- two gates (same short-circuit semantics as the opencode wrapper) ----
if (-not $Force -and -not $usedPreflight) {
  # 1120: a publish-only skip day must not stop the create class in the -NoPreflight fallback.
  $skipTask = if ($pfProfile -eq 'ld-create') { 'create' } else { 'publish' }
  $gateSkip = Invoke-Gate 'publish-pipeline\scripts\skip_days.js' @('check', $Date, '--task', $skipTask)
  if ($gateSkip -eq 1) { Write-Log ("GATE: skip_days hit (exit 1) -> nothing to do today"); exit 0 }
  if ($gateSkip -ne 0) { Write-Log ("GATE ERROR: skip_days exit {0} (not a skip) -> aborting instead of silently doing nothing" -f $gateSkip); exit 3 }
  $guardArgs = @('check', $Date, '--customer', 'all')
  if ($Ledger) { $guardArgs += @('--ledger', $Ledger) }
  $gateDone = Invoke-Gate 'publish-pipeline\scripts\daily_run_guard.js' $guardArgs
  if ($gateDone -eq 1) { Write-Log ("GATE: daily_run_guard hit (exit 1) -> already ran today"); exit 0 }
  if ($gateDone -ne 0) { Write-Log ("GATE ERROR: daily_run_guard exit {0} (not 'already ran') -> aborting" -f $gateDone); exit 3 }
  Write-Log 'GATE: both gates passed'
} elseif ($Force) {
  Write-Log 'GATE: bypassed (-Force)'
}

# ---- 1015 mechanical session-expiry gate (publish class only; create class shares this wrapper) ----
# preflight already runs the same evaluate (same arithmetic), so the caller path runs it only
# when preflight is disabled.
if (-not $Force -and -not $usedPreflight -and $PromptTemplate -match 'ld-shunqi-daily') {
  $gateSess = Invoke-Gate 'publish-pipeline\scripts\ld_gate.js' @('--date', $Date)
  if ($gateSess -eq 3) { Write-Log 'SESSGATE: blocked even after auto-relogin attempt -> skip exec, next sentinel retries'; exit 0 }
}

# ---- single-line pointer (32K command-line ceiling countermeasure, same as opencode wrapper) ----
$tplPath = if ([IO.Path]::IsPathRooted($PromptTemplate)) { $PromptTemplate } else { Join-Path $root $PromptTemplate }
if (-not (Test-Path $tplPath)) { Write-Log ("ERROR: prompt template not found: {0}" -f $tplPath); exit 3 }

# ---- 1105 supply gate (create class only) -------------------------------------
# 存量够当日目标就只改写、不新写（判据正本 lib/supply-gate.js，目标正本 cron/example_d-shunqi-daily-target.json）。
# 门禁行由 Node 桥写进 prompt 副本（UTF-8），PS 只认它返回的路径——中文不经 stdout 回传，避免 GBK 变「????」。
if ($PromptTemplate -match 'ld-shunqi-create') {
  $gateJs = Join-Path $root 'publish-pipeline\scripts\supply_gate_cli.js'
  $gateTarget = Join-Path $root 'publish-pipeline\cron\example_d-shunqi-daily-target.json'
  if ((Test-Path $gateJs) -and (Test-Path $gateTarget)) {
    $gateOut = Join-Path $tmp ("supply-effective-{0}.txt" -f $Date)
    $gateMsg = & $nodeExe $gateJs --target $gateTarget --prompt $tplPath --out $gateOut --index-args '--days-back 120' 2>&1
    Write-Log ('SUPPLY: ' + (($gateMsg | Out-String).Trim()))
    if (Test-Path $gateOut) { $tplPath = $gateOut }
  } else {
    Write-Log 'SUPPLY: gate files missing -> no gate line'
  }
}

$tpl = Get-Content -Path $tplPath -Raw -Encoding UTF8
$msg = $tpl.Replace('{{ROOT}}', $root).Replace('{{DATE}}', $Date)
$msg = ($msg -replace '\r?\n', ' ').Trim()
# 1016 hardening: ASCII double quotes inside the single positional prompt arg break PS 5.1
# native-arg quoting -> commander sees extra positionals ("too many arguments ... got 3") and
# the WHOLE class dies at launch (1016: first run of the 1015-edited daily prompt, 06:00/07:30
# sentinels exit=1, 30/30 unpublished). Substitute full-width U+FF02 (parse-safe, reads the
# same) and WARN so the prompt file gets fixed at source. Source stays pure ASCII (GBK trap).
$q = [string][char]0x22
if ($msg.Contains($q)) {
  $qn = ([regex]::Matches($msg, [regex]::Escape($q))).Count
  Write-Log ("WARN: {0} ASCII double-quote(s) in prompt message -> replaced with U+FF02 (fix the prompt file!)" -f $qn)
  $msg = $msg.Replace($q, [string][char]0xFF02)
}

$lastmsg = Join-Path $tmp ("mcode_lastmsg_{0}.txt" -f $Date)
# mcode refuses a non-empty --diagnostics-dir (1014: retries died "must be empty") -> unique dir per attempt
$diagdir = Join-Path $tmp ("mcode-diag-{0}-{1}" -f $Date, (Get-Date -Format 'HHmmss'))

$execArgs = @('exec', '--cwd', $root, '--config', $Config, '--model', $Model)
if ($Effort) { $execArgs += @('--effort', $Effort) }
$execArgs += @('--permission', 'full', '--prompt-mode', 'work', '--timeout', $Timeout,
               '--output-format', $OutputFormat, '-o', $lastmsg, '--diagnostics-dir', $diagdir, $msg)

if ($DryRun) {
  if ($Model -match '^minimax') { Write-Log ("DRY-RUN: node {0} {1} {2}" -f $nodeExe, $McodeCli, ($execArgs -join ' ')) }
  else { Write-Log ("DRY-RUN: opencode primary={0} fallback=[{1}]" -f $Model, $FallbackModels) }
  exit 0
}

if ($Model -match '^minimax') {
  Write-Log ("exec start | timeout={0} datadir={1} node={2}" -f $Timeout, $DataDir, $nodeExe)
  $env:MINIMAX_DATA_DIR = $DataDir
  # PS 5.1: mcode exec writes stderr on startup; EAP=Stop would turn the first line into a
  # terminating error and kill the wrapper mid-run (1014 first-run exit=1, no exec| lines).
  $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $acqArgs = @('acquire') + $lockCommon + @('--owner-pid', [string]$PID, '--ttl-min', [string]$LockTtlMin)
  $acq = & $node $lockScript @acqArgs 2>&1
  $acqCode = $LASTEXITCODE
  foreach ($l in $acq) { Write-Log ("lock| {0}" -f $l) }
  if ($acqCode -eq 3) {
    $ErrorActionPreference = $eap
    Write-Log 'LOCK DENIED: 同一企业/日期/班次已有入口在跑；持有者与时间见 临时文件\run-locks\daily-shift\rejections.jsonl'
    exit 3
  }
  if ($acqCode -ne 0) {
    $ErrorActionPreference = $eap
    Write-Log ("LOCK ERROR: acquire exit {0} -> 不启动模型（fail-closed）" -f $acqCode)
    exit 3
  }
  try {
    $out = & $nodeExe $McodeCli @execArgs 2>&1
    $code = $LASTEXITCODE
  } finally {
    $relArgs = @('release') + $lockCommon
    $rel = & $node $lockScript @relArgs 2>&1
    foreach ($l in $rel) { Write-Log ("lock| {0}" -f $l) }
    $ErrorActionPreference = $eap
  }
  foreach ($l in $out) { Write-Log ("exec| {0}" -f $l) }
  Write-Log ("exec exit={0} | lastmsg={1} | diag={2}" -f $code, $lastmsg, $diagdir)
} else {
  # 1110: non-minimax primary model -> run it on the opencode executor (mcode only knows minimax BYOK).
  Write-Log ("exec start | opencode primary model={0}" -f $Model)
  $eap0 = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out = & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'opencode_daily_publish.ps1') -Date $Date -Force -OpenCode $OpenCodeCli -Model $Model -PromptTemplate $tplPath -RunScope $lockScope -Shift $lockShift -LockTtlMin $LockTtlMin 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $eap0
  foreach ($l in $out) { Write-Log ("primary| {0}" -f $l) }
  if ((($out | Out-String) -match 'LOCK DENIED')) { Write-Log 'LOCK DENIED: 同一企业/日期/班次已有入口在跑；见 临时文件\run-locks\daily-shift\rejections.jsonl'; exit 3 }
  Write-Log ("primary exit={0}" -f $code)
}

# ---- 1105/1110 provider fallback -> opencode chain (1110: kimi/rhythm retired, deepseek free) ----
# Why: 1102 and 1105 both lost a whole morning to MiniMax 5-hour windows. The taskbook is
# idempotent (batch JSON + progress.json), so re-running the same prompt under another vendor
# continues where the batch stopped; it never re-creates finished articles.
# Only provider-class failures switch vendors. A logic/content failure stays on MiniMax --
# retrying it elsewhere would just burn the same tokens on a different provider.
$outText = ($out | Out-String)
$providerFail = $outText -match '(?i)upstream error|token plan|\b429\b|rate.?limit|quota|no available|overloaded|no-route|model unavailable|provider\.(quota|rate-limit|free-limit|no-route)'
if ($code -ne 0 -and $providerFail) {
  $ocWrapper = Join-Path $PSScriptRoot 'opencode_daily_publish.ps1'
  Write-Log ("FALLBACK: mcode provider failure (exit={0}) -> opencode chain [{1}]" -f $code, $FallbackModels)
  if ((Test-Path $ocWrapper) -and (Test-Path $OpenCodeCli)) {
    $last = $code
    foreach ($fm in ($FallbackModels -split ',')) {
      $mm = $fm.Trim()
      if (-not $mm) { continue }
      Write-Log ("FALLBACK: try {0}" -f $mm)
      $eap2 = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      $fo = & powershell -NoProfile -ExecutionPolicy Bypass -File $ocWrapper -Date $Date -Force -OpenCode $OpenCodeCli -Model $mm -PromptTemplate $tplPath -RunScope $lockScope -Shift $lockShift -LockTtlMin $LockTtlMin 2>&1
      $fcode = $LASTEXITCODE
      $ErrorActionPreference = $eap2
      foreach ($l in $fo) { Write-Log ("fallback| {0}" -f $l) }
      $last = $fcode
      if ($fcode -eq 0) { Write-Log ("FALLBACK: {0} succeeded -> exit 0" -f $mm); exit 0 }
      $ftext = ($fo | Out-String)
      if ($ftext -notmatch '(?i)quota|rate.?limit|\b429\b|upstream error|provider\.|no available|overloaded|no-route|model unavailable') {
        Write-Log ("FALLBACK: {0} failed with non-provider cause -> stop" -f $mm)
        exit $fcode
      }
    }
    Write-Log ("FALLBACK: all models failed -> exit {0}" -f $last)
    exit $last
  }
  Write-Log 'FALLBACK: opencode wrapper or CLI missing -> no fallback'
}
exit $code
