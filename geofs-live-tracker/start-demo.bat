@echo off
title GeoFS Sky Tracker (demo)
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed yet.
  echo Download the LTS version from https://nodejs.org , install it, then double-click this file again.
  pause
  exit /b 1
)
echo.
echo GeoFS Sky Tracker is starting. Open http://localhost:3000 in your browser.
echo Keep this window open while you fly. Close it to stop the server.
echo.
node server.js --demo
pause
