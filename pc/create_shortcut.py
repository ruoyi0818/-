# -*- coding: utf-8 -*-
"""在 Windows 桌面创建「ALLIANCE OPS」快捷方式。

独立脚本，不依赖打包后的 exe（构建.bat 走 GBK + chcp 936，
脚本本身是 UTF-8，两者混用容易在中文路径上出问题，所以单独一个 py）。

用法：
    python create_shortcut.py [exe路径]
不带参数时自动找 release\\ALLIANCE OPS.exe。
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
APP_NAME = "ALLIANCE OPS"
CREATE_NO_WINDOW = 0x08000000


def find_exe():
    """按优先级找可执行文件。"""
    cands = []
    if len(sys.argv) > 1:
        cands.append(sys.argv[1])
    cands.append(os.path.join(HERE, "release", APP_NAME + ".exe"))
    cands.append(os.path.join(HERE, "release", APP_NAME + "-32位.exe"))
    # 上级目录（有些部署把 release 放在别处）
    cands.append(os.path.join(os.path.dirname(HERE), "release", APP_NAME + ".exe"))
    for c in cands:
        if c and os.path.isfile(c):
            return os.path.abspath(c)
    return ""


def create(exe):
    """用 WScript.Shell COM 建 .lnk。"""
    ico = os.path.join(os.path.dirname(exe), "icon.ico")
    if not os.path.isfile(ico):
        ico = exe
    ps = (
        "$s=(New-Object -ComObject WScript.Shell).CreateShortcut("
        "[Environment]::GetFolderPath('Desktop')+'\\%s.lnk');"
        "$s.TargetPath='%s';$s.WorkingDirectory='%s';$s.IconLocation='%s';"
        "$s.Description='%s';$s.Save()"
    ) % (APP_NAME, exe, os.path.dirname(exe), ico, APP_NAME)
    r = subprocess.run(["powershell", "-NoProfile", "-Command", ps],
                       creationflags=CREATE_NO_WINDOW, timeout=30,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    return r.returncode, (r.stdout or b"").decode("utf-8", "replace")


def main():
    exe = find_exe()
    if not exe:
        print("[错误] 找不到 exe，请先构建：%s" %
              os.path.join(HERE, "构建.bat"))
        return 1
    print("目标程序：%s" % exe)
    try:
        code, out = create(exe)
    except Exception as exc:
        print("[错误] 创建失败：%s" % exc)
        return 1
    if code == 0:
        desk = os.path.join(os.path.expanduser("~"), "Desktop")
        print("[完成] 桌面快捷方式已创建：%s\\%s.lnk" % (desk, APP_NAME))
        return 0
    print("[错误] PowerShell 返回 %s：%s" % (code, out))
    return 1


if __name__ == "__main__":
    sys.exit(main())
