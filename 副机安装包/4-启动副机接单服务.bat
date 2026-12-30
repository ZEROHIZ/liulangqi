@echo off
:: Pure ASCII launcher for scripts\start-daemon.ps1 (avoids cmd.exe CP936/UTF-8 crash).
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-daemon.ps1"
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%

