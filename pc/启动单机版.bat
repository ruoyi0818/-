@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   薪火相传，生生不息
echo   单机版 - 本机存储 / 无需账号 / 无需联网
echo ============================================
echo.
where python >nul 2>nul && set PY=python || set PY=py
%PY% stzb_assistant.py
pause
