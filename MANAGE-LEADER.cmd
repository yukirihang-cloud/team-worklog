@echo off
setlocal
chcp 65001 > nul
"%~dp0node.exe" "%~dp0manage-leader.cjs" "%~dp0."
set "WORKLOG_LEADER_CODE=%ERRORLEVEL%"
pause
exit /b %WORKLOG_LEADER_CODE%
