@echo off
rem Stvision STT service on 127.0.0.1:9095.
rem  - First run (or after a failed install) creates/updates stt\.venv; .venv\.installed is written
rem    only after pip and the CUDA check succeed, so a failed install is retried on the next start.
rem  - Set STT_SECRET in the environment (same value as the Node server's STT_SECRET): every request
rem    must then send header X-STT-Key. Requests with an Origin header are always refused.
rem  - FFMPEG_PATH (optional) points at ffmpeg.exe; default: ffmpeg on PATH.
setlocal
cd /d "%~dp0"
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
:nocuda
echo [stt] torch has no CUDA - reinstall torch from the cu128 index (see requirements.txt), then start again
exit /b 1
:fail
echo [stt] setup failed - it will be retried on the next start
exit /b 1
