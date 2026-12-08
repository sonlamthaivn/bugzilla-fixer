@echo off
rem Bugzilla Fixer: kiem tra may Windows (Node.js, Python, git, agent CLI). Tuy chon: -Autostart, -NoAutostart
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" %*
set "code=%errorlevel%"
pause
exit /b %code%
