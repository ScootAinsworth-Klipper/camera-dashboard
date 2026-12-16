@echo off
title Nest and onn. Camera Dashboard Server
cd /d C:\Gemini\Camera-Dashboard
echo Starting Camera Dashboard Server on http://localhost:8090 (LAN: http://192.168.1.46:8090)...
node server.js
pause
