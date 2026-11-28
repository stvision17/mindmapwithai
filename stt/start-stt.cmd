@echo off
rem Stvision STT service: creates stt\.venv on first run, then serves on 127.0.0.1:9095.
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo [stt] creating .venv ...
  py -3.12 -m venv .venv || python -m venv .venv || goto :fail
  ".venv\Scripts\python.exe" -m pip install --upgrade pip || goto :fail
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt || goto :fail
  ".venv\Scripts\python.exe" -c "import torch, sys; ok = torch.cuda.is_available(); print('[stt] torch', torch.__version__, 'cuda', ok); sys.exit(0 if ok else 1)" || echo [stt] WARNING: torch has no CUDA - reinstall torch from the cu128 index
)
set PYTHONUTF8=1
".venv\Scripts\python.exe" -m uvicorn stt_service.app:app --host 127.0.0.1 --port 9095
goto :eof
:fail
echo [stt] setup failed
exit /b 1
