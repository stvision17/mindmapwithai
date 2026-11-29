@echo off
rem Stvision STT service on 127.0.0.1:9095.
rem  - First run (or after a failed install) creates/updates stt\.venv; .venv\.installed is written
rem    only after pip and the CUDA check succeed, so a failed install is retried on the next start.
rem  - STT_SECRET: every request must then send header X-STT-Key (same value as the Node server's
rem    STT_SECRET). Requests with an Origin header are always refused.
rem  - FFMPEG_PATH (optional) points at ffmpeg.exe; default: ffmpeg on PATH.
rem  - Both are taken from the environment when set there; otherwise from the app's env file next to
rem    this folder (..\.env.prod, or the file named by STT_ENV_FILE), so the web server and this service
rem    share one STT_SECRET. MEETINGS_ENABLED is read the same way: with MEETINGS_ENABLED=1 and no
rem    STT_SECRET the service refuses to start. Values must be plain (letters, digits, - _ . : \ and spaces; no quotes).
setlocal
cd /d "%~dp0"
if not defined STT_ENV_FILE set "STT_ENV_FILE=..\.env.prod"
if exist "%STT_ENV_FILE%" (
  for /f "usebackq eol=# tokens=1,* delims==" %%a in ("%STT_ENV_FILE%") do (
    if /i "%%a"=="STT_SECRET" if not defined STT_SECRET set "STT_SECRET=%%b"
    if /i "%%a"=="FFMPEG_PATH" if not defined FFMPEG_PATH set "FFMPEG_PATH=%%b"
    if /i "%%a"=="MEETINGS_ENABLED" if not defined MEETINGS_ENABLED set "MEETINGS_ENABLED=%%b"
  )
)
rem Meetings on (MEETINGS_ENABLED=1 in the environment or the env file) need STT_SECRET: refuse to start without it.
if "%MEETINGS_ENABLED%"=="1" if not defined STT_SECRET goto :nosecret
if not exist ".venv\Scripts\python.exe" (
  echo [stt] creating .venv ...
  py -3.12 -m venv .venv || python -m venv .venv || goto :fail
)
if not exist ".venv\.installed" (
  echo [stt] installing requirements ...
  ".venv\Scripts\python.exe" -m pip install --upgrade pip || goto :fail
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt || goto :fail
  ".venv\Scripts\python.exe" -c "import torch, sys; ok = torch.cuda.is_available(); print('[stt] torch', torch.__version__, 'cuda', ok); sys.exit(0 if ok else 1)" || goto :nocuda
  echo ok> ".venv\.installed"
)
if not defined STT_SECRET echo [stt] WARNING: STT_SECRET is not set - any local program can use the service
set PYTHONUTF8=1
".venv\Scripts\python.exe" -m uvicorn stt_service.app:app --host 127.0.0.1 --port 9095
goto :eof
:nosecret
echo [stt] ERROR: MEETINGS_ENABLED=1 but STT_SECRET is not set - not starting.
echo [stt] Add STT_SECRET=... to %STT_ENV_FILE% or the environment, the same value as the web server's, then start again.
exit /b 1
:nocuda
echo [stt] torch has no CUDA - reinstall torch from the cu128 index (see requirements.txt), then start again
exit /b 1
:fail
echo [stt] setup failed - it will be retried on the next start
exit /b 1
