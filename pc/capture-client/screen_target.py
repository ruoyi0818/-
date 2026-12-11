# -*- coding: utf-8 -*-
"""屏幕识别的取景目标
==================
支持三种取景方式，优先级从高到低：

    指定窗口   只截窗口客户区，窗口移动 / 缩放后自动跟着变
    框选区域   config.json 里的 screen_region = 左,上,宽,高
    整屏       两者都为空

窗口用标题持久化（HWND 每次启动都会变），解析时按标题重新查找；
窗口关掉或最小化时返回错误，识别循环会暂停并在日志里提示，不会拿整屏顶替。
"""

from __future__ import annotations

import ctypes
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

BASE_DIR = Path(__file__).resolve().parent
IS_WINDOWS = os.name == "nt"
PICK_TIMEOUT = 120

# 系统壳层窗口，选进去也没法识别，直接隐藏
_NOISE_TITLES = {
    "Program Manager", "Windows Input Experience", "Windows 输入体验",
    "NxDock", "MSCTFIME UI", "Default IME",
}


if IS_WINDOWS:
    _user32 = ctypes.windll.user32

    class _RECT(ctypes.Structure):
        _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                    ("right", ctypes.c_long), ("bottom", ctypes.c_long)]

    class _POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    _ENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

    _user32.EnumWindows.argtypes = [_ENUMPROC, ctypes.c_void_p]
    _user32.EnumWindows.restype = ctypes.c_bool
    _user32.IsWindowVisible.argtypes = [ctypes.c_void_p]
    _user32.IsWindowVisible.restype = ctypes.c_bool
    _user32.IsIconic.argtypes = [ctypes.c_void_p]
    _user32.IsIconic.restype = ctypes.c_bool
    _user32.GetWindowTextLengthW.argtypes = [ctypes.c_void_p]
    _user32.GetWindowTextLengthW.restype = ctypes.c_int
    _user32.GetWindowTextW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_int]
    _user32.GetWindowTextW.restype = ctypes.c_int
    _user32.GetClientRect.argtypes = [ctypes.c_void_p, ctypes.POINTER(_RECT)]
    _user32.GetClientRect.restype = ctypes.c_bool
    _user32.GetWindowRect.argtypes = [ctypes.c_void_p, ctypes.POINTER(_RECT)]
    _user32.GetWindowRect.restype = ctypes.c_bool
    _user32.ClientToScreen.argtypes = [ctypes.c_void_p, ctypes.POINTER(_POINT)]
    _user32.ClientToScreen.restype = ctypes.c_bool
    _user32.GetWindowThreadProcessId.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
    _user32.GetWindowThreadProcessId.restype = ctypes.c_ulong

    def _set_dpi_aware() -> None:
        """框选坐标、窗口客户区和 ImageGrab 都用物理像素，避免 125%/150% 缩放错位。"""
        try:
            _user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
            return
        except Exception:
            pass
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
            return
        except Exception:
            pass
        try:
            _user32.SetProcessDPIAware()
        except Exception:
            pass

    _set_dpi_aware()

    def _title_of(hwnd: int) -> str:
        size = _user32.GetWindowTextLengthW(hwnd)
        if size <= 0:
            return ""
        buf = ctypes.create_unicode_buffer(size + 1)
        _user32.GetWindowTextW(hwnd, buf, size + 1)
        return buf.value.strip()

    def _rect_of(hwnd: int) -> Optional[Tuple[int, int, int, int]]:
        rect = _RECT()
        point = _POINT(0, 0)
        if _user32.GetClientRect(hwnd, ctypes.byref(rect)) and \
                _user32.ClientToScreen(hwnd, ctypes.byref(point)):
            width = int(rect.right - rect.left)
            height = int(rect.bottom - rect.top)
            if width > 0 and height > 0:
                return (int(point.x), int(point.y), width, height)
        rect = _RECT()
        if _user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            return (int(rect.left), int(rect.top),
                    int(rect.right - rect.left), int(rect.bottom - rect.top))
        return None

    def _pid_of(hwnd: int) -> int:
        pid = ctypes.c_ulong(0)
        _user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        return int(pid.value)

    def _process_of(pid: int) -> str:
        try:
            import psutil
            return psutil.Process(pid).name()
        except Exception:
            return ""


def _enumerate(include_process: bool) -> List[Dict[str, Any]]:
    if not IS_WINDOWS:
        return []
    found: List[Dict[str, Any]] = []
    own_pid = os.getpid()

    def callback(hwnd, _lparam):
        try:
            if not _user32.IsWindowVisible(hwnd):
                return True
            title = _title_of(int(hwnd))
            if not title:
                return True
            if title in _NOISE_TITLES:
                return True
            pid = _pid_of(int(hwnd))
            if pid == own_pid:
                return True
            rect = _rect_of(int(hwnd))
            if not rect:
                return True
            x, y, width, height = rect
            if width < 120 or height < 80:
                return True
            found.append({
                "hwnd": int(hwnd),
                "title": title,
                "pid": pid,
                "process": _process_of(pid) if include_process else "",
                "x": x, "y": y, "w": width, "h": height,
                "minimized": bool(_user32.IsIconic(int(hwnd))),
            })
        except Exception:
            pass
        return True

    _user32.EnumWindows(_ENUMPROC(callback), 0)
    return found


def list_windows() -> List[Dict[str, Any]]:
    """给界面列窗口：面积大的排前面，最小化的排最后。"""
    windows = _enumerate(include_process=True)
    windows.sort(key=lambda it: (bool(it.get("minimized")), -(int(it["w"]) * int(it["h"]))))
    return windows


def _find_window(target: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    title = str(target.get("title") or "").strip()
    if not title:
        return None
    process = str(target.get("process") or "").strip().lower()
    windows = _enumerate(include_process=False)
    exact = [w for w in windows if w["title"] == title and
             (not process or _process_of(w["pid"]).lower() == process)]
    if exact:
        return exact[0]
    low = title.lower()
    fuzzy = [w for w in windows
             if (low in w["title"].lower() or w["title"].lower() in low)]
    if fuzzy:
        fuzzy.sort(key=lambda w: (bool(w.get("minimized")), abs(len(w["title"]) - len(title))))
        return fuzzy[0]
    return None


def parse_region(text: Any) -> Optional[Tuple[int, int, int, int]]:
    raw = str(text or "").strip()
    if not raw:
        return None
    parts = [p for p in raw.replace("，", ",").split(",") if p.strip() != ""]
    if len(parts) < 4:
        return None
    try:
        left, top, width, height = (int(float(parts[i])) for i in range(4))
    except ValueError:
        return None
    if width <= 0 or height <= 0:
        return None
    return (left, top, width, height)


def resolve(cfg: Dict[str, Any]) -> Dict[str, Any]:
    """返回本轮要截的区域、目标名称和错误；错误时 region 为 None。"""
    target = cfg.get("screen_window") or {}
    if isinstance(target, dict) and str(target.get("title") or "").strip():
        title = str(target.get("title") or "").strip()
        label = "窗口「%s」" % title
        found = _find_window(target)
        if not found:
            return {"mode": "window", "label": label, "window": target,
                    "region": None, "error": "窗口未找到，请重新选择"}
        if found.get("minimized"):
            return {"mode": "window", "label": label, "window": found,
                    "region": None, "error": "窗口已最小化，恢复后自动继续"}
        region = (int(found["x"]), int(found["y"]), int(found["w"]), int(found["h"]))
        return {"mode": "window", "label": "窗口「%s」" % found["title"],
                "window": found, "region": region, "error": None}

    raw = str(cfg.get("screen_region") or "").strip()
    if raw:
        region = parse_region(raw)
        if not region:
            return {"mode": "region", "label": "区域（格式无效）", "window": None,
                    "region": None, "error": "区域格式应为 左,上,宽,高"}
        return {"mode": "region", "label": "区域 %d,%d,%d,%d" % region,
                "window": None, "region": region, "error": None}

    return {"mode": "full", "label": "整屏", "window": None, "region": None, "error": None}


def describe(cfg: Dict[str, Any]) -> Dict[str, Any]:
    """给界面 / 接口用的 JSON 版目标描述。"""
    info = resolve(cfg)
    region = info.get("region")
    return {
        "mode": info.get("mode"),
        "label": info.get("label"),
        "region": list(region) if region else None,
        "window": info.get("window"),
        "error": info.get("error"),
    }


def pick_region(timeout: int = PICK_TIMEOUT) -> Dict[str, Any]:
    """拉起全屏框选工具，等用户拖完返回 {ok, region}。"""
    if not IS_WINDOWS:
        return {"ok": False, "cancel": True, "error": "框选仅支持 Windows"}
    fd, out_path = tempfile.mkstemp(prefix="allianceops_region_", suffix=".json")
    os.close(fd)
    try:
        os.unlink(out_path)
    except OSError:
        pass
    cmd = [sys.executable, str(BASE_DIR / "region_picker.py"),
           "--out", out_path, "--timeout", str(int(timeout))]
    if sys.executable.lower().endswith("python.exe"):
        gui_python = sys.executable[:-len("python.exe")] + "pythonw.exe"
        if os.path.exists(gui_python):
            cmd[0] = gui_python
    try:
        proc = subprocess.Popen(cmd, creationflags=0x08000000)
    except Exception as exc:
        return {"ok": False, "cancel": True, "error": "无法启动框选工具：%s" % exc}

    try:
        proc.wait(timeout=int(timeout) + 10)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
        except Exception:
            pass
    data: Dict[str, Any]
    try:
        data = json.loads(Path(out_path).read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise ValueError("bad result")
    except Exception:
        data = {"ok": False, "cancel": True, "error": "未取到框选结果"}
    try:
        os.unlink(out_path)
    except OSError:
        pass
    return data
