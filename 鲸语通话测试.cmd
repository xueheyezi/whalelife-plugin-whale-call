@echo off
setlocal
pushd "%~dp0" || exit /b 1
pwsh.exe -NoLogo -NoProfile -File ".\scripts\voice-start.ps1"
set "result=%errorlevel%"
if not "%result%"=="0" pause
popd
exit /b %result%
