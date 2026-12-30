@echo off
:: Pure ASCII launcher for scripts\playground.ps1 (avoids cmd.exe CP936/UTF-8 crash).
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\playground.ps1"
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%
