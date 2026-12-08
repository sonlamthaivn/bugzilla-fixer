@echo off
rem Bugzilla Fixer (Windows): bam dup de chay, trinh duyet tu mo trang cua tro ly. Dong cua so nay de dung.
cd /d "%~dp0"
where node >nul 2>nul || (echo Chua co Node.js 22+: chay setup.cmd de xem cach cai. & pause & exit /b 1)
node server\index.js --open
pause
