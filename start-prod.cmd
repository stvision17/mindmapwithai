@echo off
cd /d "%~dp0"
set NODE_ENV=production
set ENV_FILE=.env.prod
node --import tsx server.ts
