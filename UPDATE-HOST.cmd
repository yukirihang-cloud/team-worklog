@echo off
setlocal
chcp 65001 > nul
"%~dp0node.exe" "%~dp0upgrade-host.cjs" %*
set "WORKLOG_UPDATE_CODE=%ERRORLEVEL%"
pause
exit /b %WORKLOG_UPDATE_CODE%
