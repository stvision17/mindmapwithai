@echo off
cd /d "%~dp0"
set NODE_ENV=production
set ENV_FILE=.env.prod
rem always serve the .next build (a NEXT_DIST_DIR left over from a staging build would point elsewhere; RUNBOOK 8-1)
set NEXT_DIST_DIR=
node --import tsx server.ts
