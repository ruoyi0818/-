@echo off
chcp 936 >nul
rem ============================================================
rem  同步 PC 端服务端源码到安卓工程（embedded/）
rem  菜单里改了 server/ 后跑一次这个脚本，再重新打包 APK 即可。
rem  只同步「代码/引擎/图鉴」，不动 node_modules 与 mobile-boot.js。
rem ============================================================
setlocal
cd /d "%~dp0.."
set SRC=..\..\server
set WEBSRC=..\..\web\simulator\js
set DST=embedded

if not exist "%SRC%\server.js" (
  echo [x] 找不到 %SRC%\server.js，脚本位置不对
  exit /b 1
)

echo [1/3] 拷贝 server 源码...
copy /y "%SRC%\*.js" "%DST%\server\" >nul
copy /y "%SRC%\*.json" "%DST%\server\" >nul
copy /y "%SRC%\api\*.js" "%DST%\server\api\" >nul
copy /y "%SRC%\sim\*.js" "%DST%\server\sim\" >nul

echo [2/3] 拷贝推演引擎...
copy /y "%WEBSRC%\data.js" "%DST%\web\simulator\js\" >nul
copy /y "%WEBSRC%\engine.js" "%DST%\web\simulator\js\" >nul
copy /y "%WEBSRC%\compare-metrics.js" "%DST%\web\simulator\js\" >nul

echo [3/3] 检查依赖包...
if not exist "%DST%\server\node_modules\express" (
  echo     首次同步：拷贝 node_modules（约 5MB）...
  xcopy /e /i /q /y "%SRC%\node_modules" "%DST%\server\node_modules" >nul
  del /q "%DST%\server\node_modules\sql.js\dist\sql-asm*.js" 2>nul
  del /q "%DST%\server\node_modules\sql.js\dist\sql-wasm-browser*" 2>nul
  del /q "%DST%\server\node_modules\sql.js\dist\sql-wasm-debug.*" 2>nul
  del /q "%DST%\server\node_modules\sql.js\dist\sqljs-*.zip" 2>nul
  del /q "%DST%\server\node_modules\sql.js\dist\worker.*.js" 2>nul
)

echo.
echo [√] 同步完成：%DST%
endlocal
