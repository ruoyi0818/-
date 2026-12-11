@echo off
chcp 936 >nul
title 上行抓包（客户端 -> 服务器）
cd /d "%~dp0"
set "PY="
for /d %%d in ("..\_build_capture_*") do (
  if exist "%%d\app\runtime\python.exe" set "PY=%%d\app\runtime\python.exe"
)
if not exist "%PY%" (
  echo 没找到打包环境自带的 python.exe，请先运行一次数据端。
  pause
  exit /b 1
)
echo 正在监听上行（端口 8001）：点地块会显示  ^<== 点地 (x,y)
echo 心跳默认折叠成计数，加 --all 可以看全部；Ctrl+C 结束。
echo.
"%PY%" -u up_sniffer.py %*
echo.
pause
