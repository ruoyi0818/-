@echo off
chcp 936 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"
title ALLIANCE OPS - 构建

echo ==================================================
echo   ALLIANCE OPS - 原生桌面客户端打包
echo   64 位 + 32 位（Python 3.8，兼容 Win7）
echo ==================================================
echo.

set PY64=C:\Users\Administrator\AppData\Local\Programs\Python\Python38\python.exe
set PY32=C:\Users\Administrator\AppData\Local\Programs\Python\Python38-32\python.exe

if not exist "%PY64%" (
  echo [错误] 找不到 64 位 Python 3.8：%PY64%
  echo        需要 Python 3.8 才能打出兼容 Win7 的 exe
  exit /b 1
)
if not exist "%PY32%" (
  echo [提示] 找不到 32 位 Python 3.8：%PY32%
  echo        只打 64 位版本
  set SKIP32=1
) else (
  set SKIP32=0
)

echo [1/3] 检查构建环境
"%PY64%" -c "import PyInstaller, pystray, PIL" >nul 2>nul
if errorlevel 1 (
  echo       正在安装依赖（64 位）...
  "%PY64%" -m pip install --disable-pip-version-check pyinstaller==5.13.2 pystray pillow
)
if "%SKIP32%"=="0" (
  "%PY32%" -c "import PyInstaller, pystray, PIL" >nul 2>nul
  if errorlevel 1 (
    echo       正在安装依赖（32 位）...
    "%PY32%" -m pip install --disable-pip-version-check pyinstaller==5.13.2 pystray pillow
  )
)

set COMMON=--noconfirm --onefile --windowed --icon "%~dp0icon.ico"
set COMMON=%COMMON% --add-data "%~dp0icon.ico;."
set COMMON=%COMMON% --add-data "%~dp0client;client"
set COMMON=%COMMON% --add-data "%~dp0home-bg.jpg;."
set COMMON=%COMMON% --hidden-import pystray._win32 --hidden-import PIL.Image
set COMMON=%COMMON% --hidden-import client.shell --hidden-import client.api
set COMMON=%COMMON% --hidden-import client.site
set COMMON=%COMMON% --hidden-import client.theme --hidden-import client.widgets
set COMMON=%COMMON% --hidden-import client.mint --hidden-import client.pages.landing
set COMMON=%COMMON% --hidden-import client.pages.home --hidden-import client.pages.members
set COMMON=%COMMON% --hidden-import client.pages.attendance --hidden-import client.pages.battles
set COMMON=%COMMON% --hidden-import client.pages.teams --hidden-import client.pages.dashboard
set COMMON=%COMMON% --hidden-import client.pages.data
set COMMON=%COMMON% --hidden-import client.pages.service --hidden-import client.pages.settings
set COMMON=%COMMON% --hidden-import client.pages.simulator --hidden-import client.pages.codex
set COMMON=%COMMON% --hidden-import client.pages.compare --hidden-import client.pages.analysis
set COMMON=%COMMON% --hidden-import client.pages.sandbox --hidden-import client.pages.tasks
set COMMON=%COMMON% --hidden-import client.pages.alliance --hidden-import client.pages.forum
set COMMON=%COMMON% --hidden-import client.pages.feedback --hidden-import client.pages.subscribe
set COMMON=%COMMON% --hidden-import client.simwidgets --hidden-import client.replay
set COMMON=%COMMON% --hidden-import client.analysis
set COMMON=%COMMON% --hidden-import client.grouping --hidden-import client.pages.war
set COMMON=%COMMON% --hidden-import client.pages.battlefield
set COMMON=%COMMON% --hidden-import client.pages.battlefield_exec
set COMMON=%COMMON% --hidden-import client.poster --hidden-import client.poster_ui
set COMMON=%COMMON% --hidden-import PIL.ImageTk --hidden-import client.qrcode_mini
set COMMON=%COMMON% --hidden-import client.pages.report_compare --hidden-import client.pages.road
set COMMON=%COMMON% --hidden-import client.pages.monitor --hidden-import client.pages.profile
set COMMON=%COMMON% --hidden-import client.pages.coordpanel --hidden-import client.pages.datatools
set COMMON=%COMMON% --hidden-import client.pages.rolesettings --hidden-import client.pages.baowu
set COMMON=%COMMON% --hidden-import client.pages.admin
set COMMON=%COMMON% --hidden-import client.pages.command --hidden-import client.pages.logiceditor
set COMMON=%COMMON% --hidden-import client.pages.mystats
set COMMON=%COMMON% --hidden-import client.pages.professional
set COMMON=%COMMON% --hidden-import client.proskin --hidden-import client.prostyle
set COMMON=%COMMON% --hidden-import client.xlsxlite
set COMMON=%COMMON% --hidden-import client.pages.channel
set COMMON=%COMMON% --hidden-import client.pages.war_daily --hidden-import client.pages.landwatch
set COMMON=%COMMON% --hidden-import client.pages.search --hidden-import client.pages.value_added
set COMMON=%COMMON% --hidden-import client.pages.member_distribute

echo [2/3] 构建 64 位...
del /q "release\ALLIANCE OPS*.exe" >nul 2>nul
"%PY64%" -m PyInstaller %COMMON% ^
  --name "ALLIANCE OPS" --distpath release --workpath "build\work64" --specpath "build" ^
  stzb_assistant.py
if errorlevel 1 (
  echo [失败] 64 位构建失败
  exit /b 1
)
if exist "release\ALLIANCE OPS.exe" echo [64 位] release\ALLIANCE OPS.exe

if "%SKIP32%"=="0" (
  echo [3/3] 构建 32 位...
  del /q "release\ALLIANCE OPS-32位.exe" >nul 2>nul
  "%PY32%" -m PyInstaller %COMMON% ^
    --name "ALLIANCE OPS-32位" --distpath release --workpath "build\work32" --specpath "build" ^
    stzb_assistant.py
  if errorlevel 1 (
    echo [失败] 32 位构建失败
    exit /b 1
  )
  if exist "release\ALLIANCE OPS-32位.exe" echo [32 位] release\ALLIANCE OPS-32位.exe
)

echo.
echo 构建完成：
dir /b "release\ALLIANCE OPS*.exe"
echo.
pause
