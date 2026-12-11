#!/usr/bin/env bash
# 一键构建安卓抓包端 debug APK（依赖全在 C:/android-build 下，无需另行安装）。
# 用法（在 Git Bash 中执行）：
#   cd 到 android-client 目录后运行：  bash build_apk.sh
# 产物：app/build/outputs/apk/debug/app-debug.apk
set -e

# 当前脚本所在目录即为项目根（android-client），用 -p 传给 gradle，避免 cmd 处理中文路径
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 构建工具链（已下载到 E 盘）
export JAVA_HOME='C:/android-build/jdk'
export ANDROID_HOME='C:/android-build/sdk'
export PATH="$JAVA_HOME/bin:$PATH"

GRADLE='C:/android-build/gradle/gradle-8.5/bin/gradle.bat'

echo "==> 项目目录: $SCRIPT_DIR"
echo "==> JAVA_HOME: $JAVA_HOME"
echo "==> 开始 assembleDebug ..."
"$GRADLE" -p "$SCRIPT_DIR" assembleDebug "$@"
echo "==> 完成。APK: $SCRIPT_DIR/app/build/outputs/apk/debug/app-debug.apk"
