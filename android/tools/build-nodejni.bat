@echo off
chcp 936 >nul
rem ============================================================
rem  重新编译内置 Node 的 JNI 桥 libnodejni.so
rem  只有在改了 app\src\main\cpp\node_jni.cpp 时才需要跑；
rem  平时改前端 / server 代码不用碰这里。
rem
rem  为什么要单独编：工程路径含中文，AGP 的 externalNativeBuild
rem  会把 clang 的 -I / -c 绝对路径编成乱码（E:/????），
rem  所以这里先复制到纯英文临时目录再编，产物直接放进 jniLibs。
rem ============================================================
setlocal
set NDK=E:\android-build\sdk\ndk\25.1.8937393
set SYS=%NDK%\toolchains\llvm\prebuilt\windows-x86_64\sysroot
set CLANG=%NDK%\toolchains\llvm\prebuilt\windows-x86_64\bin\clang++.exe
set STRIP=%NDK%\toolchains\llvm\prebuilt\windows-x86_64\bin\llvm-strip.exe
set SRC=%~dp0..\app\src\main
set W=%TEMP%\stzb-nodejni

if not exist "%SRC%\jniLibs\arm64-v8a\libnode.so" (
  echo [x] 缺少 libnode.so：请先从 nodejs-mobile release 解压 bin\arm64-v8a\libnode.so
  exit /b 1
)

echo [1/3] 准备纯英文编译目录 %W%
if exist "%W%" rmdir /s /q "%W%"
mkdir "%W%"
copy /y "%SRC%\cpp\node_jni.cpp" "%W%\" >nul
copy /y "%SRC%\jniLibs\arm64-v8a\libnode.so" "%W%\" >nul

echo [2/3] 编译
cd /d "%W%"
"%CLANG%" --target=aarch64-linux-android24 --sysroot="%SYS%" ^
  -shared -fPIC -O2 -frtti -fexceptions -std=c++17 ^
  node_jni.cpp ^
  -L"%W%" -lnode ^
  -L"%SYS%\usr\lib\aarch64-linux-android" -lc++_shared -llog -landroid ^
  -o libnodejni.so
if errorlevel 1 (
  echo [x] 编译失败
  exit /b 1
)

echo [3/3] strip + 安装
"%STRIP%" libnodejni.so
copy /y libnodejni.so "%SRC%\jniLibs\arm64-v8a\libnodejni.so" >nul
echo [√] 已更新 %SRC%\jniLibs\arm64-v8a\libnodejni.so
endlocal
