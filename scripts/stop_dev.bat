@echo off
REM Stop the dev sandbox gateway launched by run_dev.bat (default sandbox %USERPROFILE%\.modeldock-dev, default port 8890).
REM Usage: scripts\stop_dev.bat [port]
REM   scripts\stop_dev.bat          stop the default sandbox instance (port 8890)
REM   scripts\stop_dev.bat 18990    stop by port (sandbox stays default)
REM   set MODELRDOCK_FAKE_HOME=C:\tmp\modeldock-test && scripts\stop_dev.bat 18990
REM ASCII-only literals are deliberate: cmd parses this file with the active codepage (GBK on zh-CN
REM Windows), so UTF-8 Chinese or emoji garbles both the echo output and the parsing itself.
REM Also, the tree-kill rule on Windows: taskkill /T /F is the only reliable process-tree kill.
setlocal enabledelayedexpansion
REM This script lives in scripts\; repo root is its parent - probe script and src\cli.ts anchor there
cd /d "%~dp0.."

REM Dev sandbox: the whole home is redirected to %USERPROFILE%\.modeldock-dev (isolated from production)
if not defined MODELRDOCK_FAKE_HOME set "MODELRDOCK_FAKE_HOME=%USERPROFILE%\.modeldock-dev"
set "GATEWAY_JSON=%MODELRDOCK_FAKE_HOME%\.modeldock\gateway.json"

REM Red line: 8687 is the production instance port - this script must never touch it
if "%~1"=="8687" (
  echo [dev] Port 8687 is the production instance - never stop it with this script.
  echo [dev] If production really must be stopped ^(owner's job^): npx tsx src\cli.ts gateway stop
  exit /b 1
)
set "PORT=%~1"
if not defined PORT set "PORT=8890"
echo [dev] Sandbox: %MODELRDOCK_FAKE_HOME%
echo [dev] Port: %PORT%

if not exist "%MODELRDOCK_FAKE_HOME%" (
  echo [dev] Sandbox dir not found: %MODELRDOCK_FAKE_HOME% ^(never started a dev instance, or MODELRDOCK_FAKE_HOME is wrong^)
  exit /b 0
)
if not exist "%GATEWAY_JSON%" (
  echo [dev] No gateway.json in sandbox: %GATEWAY_JSON% ^(dev instance never started, or file deleted^)
  exit /b 0
)

REM Live probe, same source as run_dev.bat: pid alive + health 200 + started_at match; silent when not alive
set "OLD_PORT="
set "OLD_PID="
for /f "usebackq tokens=1-4" %%A in (`node scripts\dev-instance-probe.mjs "%GATEWAY_JSON%" 2^>nul`) do (
  set "OLD_PORT=%%A"
  set "OLD_PID=%%B"
)
if defined OLD_PORT goto probe_ok
echo [dev] No live gateway instance in this sandbox.
REM Probe failed but the state file still holds pid/port - say why it counts as not alive
set "STATE="
for /f "usebackq delims=" %%S in (`node -e "const s=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log(s.pid+' '+s.port)" "%GATEWAY_JSON%" 2^>nul`) do set "STATE=%%S"
if not defined STATE exit /b 0
for /f "tokens=1,2" %%S in ("!STATE!") do (
  echo [dev]   State file records pid=%%S port=%%T, but the probe did not pass: process exited ^(stale file^), or health check failing.
  echo [dev]   If it is stuck: taskkill /F /T /PID %%S    If the port differs: scripts\stop_dev.bat %%T
)
exit /b 0

:probe_ok
if "!OLD_PORT!"=="%PORT%" goto port_ok
echo [dev] Port mismatch: asked to stop %PORT%, but the sandbox instance runs on !OLD_PORT! ^(pid !OLD_PID!^).
echo [dev] To stop it: scripts\stop_dev.bat !OLD_PORT!
exit /b 1

:port_ok
echo [dev] Stopping gateway pid !OLD_PID! on port !OLD_PORT!: CLI graceful stop first, then force.
REM MODELRDOCK_FAKE_HOME is already set in this session, so the child CLI inherits it
npx tsx src\cli.ts gateway stop --port !OLD_PORT!
if errorlevel 1 echo [dev]   CLI stop failed, falling back to force kill.

REM Wait up to ~5s for the pid to disappear, then hard-kill the tree (Windows: no signal semantics)
set /a TRIES=0
:waitgone
tasklist /FI "PID eq !OLD_PID!" 2>NUL | find /I "!OLD_PID!" >NUL
if errorlevel 1 goto killed
ping -n 2 127.0.0.1 >nul
set /a TRIES+=1
if %TRIES% lss 10 goto waitgone
taskkill /F /T /PID !OLD_PID! >nul 2>&1
ping -n 2 127.0.0.1 >nul

:killed
tasklist /FI "PID eq !OLD_PID!" 2>NUL | find /I "!OLD_PID!" >NUL
if errorlevel 1 goto swept
echo [dev] ERROR: could not stop pid !OLD_PID! - inspect it manually: tasklist /FI "PID eq !OLD_PID!"
exit /b 1

:swept
REM The tsx watch parent outlives the gateway child (and relaunches on the next src edit). The sweep
REM must anchor on the port - multi-instance is the norm here, never touch other instances. Exclude
REM the sweeper itself via $PID: its own command line contains the match pattern.
for /f "usebackq delims=" %%P in (`powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'gateway start --port !OLD_PORT!( |$)' -and $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId; taskkill /F /T /PID $_.ProcessId >$null 2>&1 }" 2^>nul`) do (
  echo [dev]   Killed leftover process tree of pid %%P
)

echo [dev] Checking port release...
node -e "const n=require('net');const s=n.connect(Number(process.argv[1]),'127.0.0.1');s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),1500)" !OLD_PORT!
if not errorlevel 1 (
  echo [dev]   WARNING: port !OLD_PORT! is still occupied by another process. Inspect with:
  echo [dev]     netstat -ano ^| findstr ":!OLD_PORT!"
) else (
  echo [dev]   Port !OLD_PORT! released.
)

echo [dev] Dev instance stopped ^(sandbox %MODELRDOCK_FAKE_HOME%, pid !OLD_PID!, port !OLD_PORT!^).
echo [dev] Restart with: scripts\run_dev.bat
exit /b 0
