@echo off
title The Intune Switcher 3000
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed. Install the LTS version from https://nodejs.org
  echo then double-click this file again.
  echo.
  pause
  exit /b 1
)

if not exist node_modules (
  echo First run - installing dependencies, this takes a minute...
  call npm install --no-audit --no-fund
  if errorlevel 1 ( echo. & echo npm install failed. & pause & exit /b 1 )
)

rem Open the browser a couple of seconds after the app starts
start "" cmd /c "timeout /t 3 >nul & start http://localhost:3000"
call npm start
pause
