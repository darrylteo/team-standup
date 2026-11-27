@echo off
rem Double-click to run Team Standup on this laptop at http://localhost:5173. Close this window to stop it.
rem Needs Node.js, a .dev.vars file (see docs/MAINTAINING.md, "Run it locally") and `npx wrangler login` once (Workers AI runs on Cloudflare).
title Team Standup (local)
cd /d "%~dp0"

if not exist .dev.vars (
  echo Missing .dev.vars. Create it as "Run it locally" in docs/MAINTAINING.md describes, then run this again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing packages, first run only...
  call npm install || goto :failed
)
if not exist .wrangler\state (
  echo Creating the local database with demo data, first run only...
  call npm run db:reset:local || goto :failed
)

rem Open the browser once the server answers (up to 2 minutes), while the server runs in this window.
start "" /b powershell -NoProfile -Command "for ($i = 0; $i -lt 60; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://localhost:5173/api/health | Out-Null; Start-Process 'http://localhost:5173'; break } catch { Start-Sleep 2 } }"

call npm run dev -- --port 5173 --strictPort
if errorlevel 1 goto :failed
exit /b 0

:failed
echo.
echo Something went wrong (see above). If port 5173 is busy, the app may already be running: open http://localhost:5173
pause
exit /b 1
