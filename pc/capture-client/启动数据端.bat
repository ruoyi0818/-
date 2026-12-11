@echo off
chcp 936 >nul
cd /d "%~dp0"
title 联合指挥系统 - 数据端
echo ==================================================
echo   联合指挥系统 - 数据端
echo   界面与 Windows 客户端一致，双击即可打开
echo   关闭窗口即退出程序；已在运行时再双击会把窗口提到前面
echo ==================================================
echo.
where py >nul 2>nul
if not errorlevel 1 (
  py -3 client_app.py
) else (
  python client_app.py
)
pause
