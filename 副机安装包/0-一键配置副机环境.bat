@echo off
:: Pure ASCII launcher for scripts\setup-env.ps1 (avoids cmd.exe CP936/UTF-8 crash).
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup-env.ps1"
set "RC=%ERRORLEVEL%"
echo.
pause
exit /b %RC%

