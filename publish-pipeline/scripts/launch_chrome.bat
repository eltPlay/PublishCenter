@echo off
REM 启动带独立 profile 的 Chrome（端口参考 auth-manager/platforms.js：如 9232=百家号、9241=掘金），默认有头（便于人工过验证码）
REM 用法: launch_chrome.bat <port> <profileDir> [--headless]
setlocal
REM 0922 M0: paths derived from this file's own location (%~dp0 = publish-pipeline\scripts\)
REM   Was hardcoded to D:/path/to/workspace, so a copy would have driven the OLD workspace's chrome/profile.
set CHROME=%~dp0..\..\chrome-win64\chrome.exe
set PORT=%1
set PROFILE=%2
if "%PORT%"=="" set PORT=9232
if "%PROFILE%"=="" set PROFILE=%~dp0..\profiles\示例企业A\baijiahao
set HEADLESS=
if "%3"=="--headless" set HEADLESS=--headless=new

"%CHROME%" %HEADLESS% --no-sandbox --disable-gpu --no-first-run --no-default-browser-check ^
  --remote-debugging-port=%PORT% --remote-allow-origins=* ^
  --user-data-dir="%PROFILE%" ^
  --window-size=1440,2400
endlocal
