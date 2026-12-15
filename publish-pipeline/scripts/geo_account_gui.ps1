param([string]$Enterprise = '示例企业C')

# 本机 GEO 后台口令「掩码输入框」录入器：不经过任何 AI 会话、不进命令行、不写日志。
# 落点仍是被 git 忽略的 .workbuddy/skills/geo-article-publish/references/geo_accounts.json。
# 用法：双击 publish-pipeline\geo-account-gui.bat（本脚本同目录），或：
#   powershell -NoProfile -ExecutionPolicy Bypass -File publish-pipeline\scripts\geo_account_gui.ps1 -Enterprise 示例企业C

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms

$scriptDir = $PSScriptRoot
$ws = Split-Path -Parent (Split-Path -Parent $scriptDir)   # publish-pipeline/scripts -> workspace root
$relAccounts = '.workbuddy/skills/geo-article-publish/references/geo_accounts.json'
$accounts = Join-Path $ws ($relAccounts -replace '/', '\')
$loginJs = Join-Path $ws '.workbuddy\skills\geo-article-publish\scripts\geo_login.js'
$node = Join-Path $ws 'runtime\node\node.exe'

# 硬闸：文件必须确实被 git 忽略，否则拒绝写入
$git = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $git) { [System.Windows.Forms.MessageBox]::Show('找不到 git，无法确认凭据文件被忽略；拒绝写入。', '拒绝', 'OK', 'Stop'); exit 4 }
& $git.Source -C $ws check-ignore -q -- $relAccounts 2>$null
if ($LASTEXITCODE -ne 0) { [System.Windows.Forms.MessageBox]::Show("git 报告 $relAccounts 未被忽略；先修 .gitignore，拒绝写入。", '拒绝', 'OK', 'Stop'); exit 4 }
if (-not (Test-Path -LiteralPath $accounts)) { [System.Windows.Forms.MessageBox]::Show("凭据文件不存在：$accounts`n请先从备份恢复或手工建立空 JSON。", '拒绝', 'OK', 'Stop'); exit 2 }

$raw = [IO.File]::ReadAllText($accounts)
$obj = if ($raw.Trim()) { $raw | ConvertFrom-Json } else { [pscustomobject]@{} }
$keys = @($obj.PSObject.Properties | Where-Object { $_.Name -notlike '_*' } | Select-Object -ExpandProperty Name)
$before = @{}
foreach ($k in $keys) { $before[$k] = [string]$obj.$k.pass }
$curPhone = if ($keys -contains $Enterprise) { [string]$obj.$Enterprise.phone } else { '' }

function Mask-Phone([string]$p) {
    if ([string]::IsNullOrWhiteSpace($p)) { return '(空)' }
    $p = "$p"
    if ($p.Length -lt 7) { return ('长度' + $p.Length) }
    return $p.Substring(0, 3) + '****' + $p.Substring($p.Length - 4)
}

# ---- WinForms 掩码输入窗 ----
$form = New-Object System.Windows.Forms.Form
$form.Text = "$Enterprise GEO 后台口令本机录入（不进会话 / 不进 git）"
$form.Size = New-Object System.Drawing.Size(480, 300)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false

$lblHint = New-Object System.Windows.Forms.Label
$lblHint.Text = '口令只在当前进程内使用；屏幕不回显，写完立即清空输入框。'
$lblHint.SetBounds(20, 14, 430, 22)
$form.Controls.Add($lblHint)

$lblPhone = New-Object System.Windows.Forms.Label
$lblPhone.Text = '登录手机号'
$lblPhone.SetBounds(20, 50, 100, 22)
$form.Controls.Add($lblPhone)
$tbPhone = New-Object System.Windows.Forms.TextBox
$tbPhone.Text = $curPhone
$tbPhone.SetBounds(130, 47, 310, 26)
$form.Controls.Add($tbPhone)

$lblPass = New-Object System.Windows.Forms.Label
$lblPass.Text = '后台口令'
$lblPass.SetBounds(20, 88, 100, 22)
$form.Controls.Add($lblPass)
$tbPass = New-Object System.Windows.Forms.TextBox
$tbPass.UseSystemPasswordChar = $true
$tbPass.SetBounds(130, 85, 310, 26)
$form.Controls.Add($tbPass)

$lblConfirm = New-Object System.Windows.Forms.Label
$lblConfirm.Text = '确认口令'
$lblConfirm.SetBounds(20, 126, 100, 22)
$form.Controls.Add($lblConfirm)
$tbConfirm = New-Object System.Windows.Forms.TextBox
$tbConfirm.UseSystemPasswordChar = $true
$tbConfirm.SetBounds(130, 123, 310, 26)
$form.Controls.Add($tbConfirm)

$chkLogin = New-Object System.Windows.Forms.CheckBox
$chkLogin.Text = '写入后立即验证登录（会占用 9222 会话位）'
$chkLogin.Checked = $false
$chkLogin.SetBounds(20, 165, 430, 26)
$form.Controls.Add($chkLogin)

$btnSave = New-Object System.Windows.Forms.Button
$btnSave.Text = '写入本机凭据'
$btnSave.SetBounds(130, 210, 150, 34)
$form.Controls.Add($btnSave)
$btnCancel = New-Object System.Windows.Forms.Button
$btnCancel.Text = '取消'
$btnCancel.SetBounds(295, 210, 90, 34)
$form.Controls.Add($btnCancel)

$btnCancel.Add_Click({ $form.Close() })

$btnSave.Add_Click({
    $phone = $tbPhone.Text.Trim()
    if ($phone -notmatch '^1\d{10}$') { [System.Windows.Forms.MessageBox]::Show('手机号必须是 11 位、1 开头；未写入。', '参数错误', 'OK', 'Stop'); return }
    $p1 = $tbPass.Text
    $p2 = $tbConfirm.Text
    if ([string]::IsNullOrEmpty($p1)) { [System.Windows.Forms.MessageBox]::Show('口令为空；未写入。', '参数错误', 'OK', 'Stop'); return }
    if ($p1.Length -lt 6 -or $p1.Length -gt 64) { [System.Windows.Forms.MessageBox]::Show("口令长度 $($p1.Length) 不像正常口令（6~64）；未写入。", '参数错误', 'OK', 'Stop'); return }
    if ($p1 -match '^\s|\s$') { [System.Windows.Forms.MessageBox]::Show('口令首尾有空白（多半是复制带进来的）；未写入。', '参数错误', 'OK', 'Stop'); return }
    if ($p1 -cne $p2) { [System.Windows.Forms.MessageBox]::Show('两次输入不一致；未写入（连错会锁号）。', '参数错误', 'OK', 'Stop'); return }

    $entry = [pscustomobject][ordered]@{ phone = $phone; pass = $p1 }
    if ($keys -contains $Enterprise) { $obj.$Enterprise = $entry }
    else { $obj | Add-Member -NotePropertyName $Enterprise -NotePropertyValue $entry }

    $json = ($obj | ConvertTo-Json -Depth 8)
    $tmp = Join-Path (Split-Path -Parent $accounts) ('.geo_accounts.' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.tmp')
    try {
        [IO.File]::WriteAllText($tmp, $json + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $accounts -Force
    } finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
    }

    # 回读校验：其它企业口令一个字节都不许变
    $after = [IO.File]::ReadAllText($accounts) | ConvertFrom-Json
    $bad = @()
    if (($after.PSObject.Properties.Name -contains '_rule') -and -not ($obj.PSObject.Properties.Name -contains '_rule')) { $bad += '_rule 丢了' }
    if ("$($after.$Enterprise.pass)".Length -ne $p1.Length) { $bad += '回读口令长度不一致' }
    if ("$($after.$Enterprise.phone)" -ne $phone) { $bad += '回读手机号不一致' }
    foreach ($k in $keys) {
        if ($k -eq $Enterprise) { continue }
        if ("$($after.$k.pass)" -cne "$($before[$k])") { $bad += "其它企业 $k 的口令被改动了" }
    }
    if ($bad.Count) { [System.Windows.Forms.MessageBox]::Show("写入后回读不一致：$($bad -join '；')", '失败', 'OK', 'Stop'); return }

    # 立即清空屏幕上的口令
    $tbPass.Clear(); $tbConfirm.Clear(); $p1 = $null; $p2 = $null
    $msg = "已写入「$Enterprise」：phone=$(Mask-Phone $phone)，pass=长度$($after.$Enterprise.pass.Length)`n文件：$accounts（git 已忽略）"
    if ($chkLogin.Checked -and (Test-Path -LiteralPath $node) -and (Test-Path -LiteralPath $loginJs)) {
        $env:NO_PROXY = '127.0.0.1,localhost'
        & $node $loginJs $Enterprise
        $msg += "`n登录验证退出码=$LASTEXITCODE（0 成功 / 1 9222-CDP没起（弹窗时没勾就算正常，需先拉起GEO浏览器）/ 5 取不到口令 / 4 租户不符）"
    } else {
        $msg += "`n下一步：geo_login.js $Enterprise --probe 实测 customer_id"
    }
    [System.Windows.Forms.MessageBox]::Show($msg, '完成', 'OK', 'Information')
    $form.Close()
})

[System.Windows.Forms.Application]::Run($form)
