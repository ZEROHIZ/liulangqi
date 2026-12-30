@echo off
:: Pure ASCII launcher for scripts\smoke-test.ps1 (avoids cmd.exe CP936/UTF-8 crash).
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\smoke-test.ps1"
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%
