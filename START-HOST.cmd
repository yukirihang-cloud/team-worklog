@echo off
setlocal
chcp 65001 > nul
cd /d "%~dp0"
if exist "%~dp0node.exe" (
  "%~dp0node.exe" dist-server\index.cjs
) else (
  node dist-server\index.cjs
)
pause
