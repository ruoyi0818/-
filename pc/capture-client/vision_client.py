# -*- coding: utf-8 -*-
"""
ALLIANCE OPS 识别服务 · 统一调用层
==================================
所有客户端（数据端 / 队伍查询端 / 网页 / 安卓）都按这一套契约对接
独立识别服务（默认 127.0.0.1:8123），不再各自内嵌一套识别引擎。

接口（与 ocr-service/src/ocr_server.py 一一对应）：
    GET  /api                      接口索引
    GET  /api/ocr/health           服务健康（旧契约）
    GET  /api/vision/health        图像识别能力
    POST /api/ocr                  文字识别 → boxes
    POST /api/vision/ocr           文字识别（可带 quality）
    POST /api/vision/analyze       图像识别 → boxes + page 结构化结论

请求体两种形式都支持：图片原始字节，或 JSON {"image": "data:...,base64"}。
本模块统一走「图片原始字节」，并把系统代理显式关掉（ProxyHandler({})），
否则环境里的 HTTP_PROXY 会把 127.0.0.1 转发出去变成 502。

对外：
    health() / capabilities() / ocr(png) / analyze(png) / service_info()
    find_installer() / install_service(wait_sec) / is_installed()
"""
from __future__ import annotations

import ctypes
import glob
import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_BASE = "http://127.0.0.1:8123"
INSTALLER_GLOB = "ALLIANCE OPS-OCR服务_安装程序_*.exe"
INSTALLER_FALLBACK = "识别服务安装包.exe"

# 本机回环强制直连，绕开系统代理
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def base_url(env: Optional[Dict[str, str]] = None) -> str:
    env = env if env is not None else os.environ
    return str(env.get("ALLIANCE_OPS_VISION_URL") or DEFAULT_BASE).rstrip("/")


def _get(path: str, timeout: int = 5, base: str = "") -> Dict[str, Any]:
    url = (base or base_url()) + path
    try:
        with _OPENER.open(url, timeout=timeout) as res:
            return json.loads(res.read().decode("utf-8", "replace"))
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def _post(path: str, png: bytes, timeout: int = 180, quality: str = "",
          base: str = "") -> Dict[str, Any]:
    url = (base or base_url()) + path
    if quality:
        url += ("&" if "?" in url else "?") + "quality=" + quality
    req = urllib.request.Request(url, data=png, method="POST",
                                 headers={"Content-Type": "image/png"})
    try:
        with _OPENER.open(req, timeout=timeout) as res:
            return json.loads(res.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        try:
            return json.loads(exc.read().decode("utf-8", "replace"))
        except Exception:
            return {"ok": False, "error": "HTTP %s" % exc.code}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def health(timeout: int = 5, base: str = "") -> Dict[str, Any]:
    """服务是否在线。返回体含 ok/available/ready/version/quality。"""
    return _get("/api/ocr/health", timeout, base)


def capabilities(timeout: int = 5, base: str = "") -> Dict[str, Any]:
    return _get("/api/vision/health", timeout, base)


def api_index(timeout: int = 5, base: str = "") -> Dict[str, Any]:
    return _get("/api", timeout, base)


def ocr(png: bytes, timeout: int = 180, quality: str = "", base: str = "") -> Dict[str, Any]:
    """文字识别，返回 {ok, width, height, boxes[{text,score,x,y,w,h}], elapsed}。"""
    return _post("/api/vision/ocr", png, timeout, quality, base)


def analyze(png: bytes, timeout: int = 240, quality: str = "", base: str = "") -> Dict[str, Any]:
    """图像识别：一次拿到 boxes（带 color）+ page 结构化结论 + lines。

    page 字段与 game_ocr.parse_page() 完全一致，调用方无需再本地解析。
    """
    return _post("/api/vision/analyze", png, timeout, quality, base)


def service_info(timeout: int = 5, base: str = "") -> Dict[str, Any]:
    """给界面用的汇总：在线状态、版本、质量、图像识别能力、安装包是否随包携带。"""
    h = health(timeout, base)
    caps = capabilities(timeout, base) if h.get("ok") else {}
    installer = find_installer()
    return {
        "ok": bool(h.get("ok")),
        "online": bool(h.get("ok")),
        "available": bool(h.get("available")),
        "ready": bool(h.get("ready")),
        "version": h.get("version", ""),
        "quality": h.get("quality", ""),
        "engine": h.get("engine", ""),
        "capabilities": caps.get("capabilities") or [],
        "templates": caps.get("templates") or {},
        "base": base or base_url(),
        "installer": str(installer) if installer else "",
        "installer_name": installer.name if installer else "",
        "error": "" if h.get("ok") else (h.get("error") or "识别服务未启动"),
    }


# ---------------------------------------------------------------------------
# 一键安装独立识别服务
# ---------------------------------------------------------------------------

def installer_dirs():
    """随数据端安装包分发的位置 + 开发目录里的最新构建产物。"""
    root = BASE_DIR.parent
    return [
        BASE_DIR / "tools",
        BASE_DIR / "installers",
        root / "ocr-service" / "dist",
    ]


def find_installer() -> Optional[Path]:
    candidates = []
    for folder in installer_dirs():
        try:
            candidates.extend(Path(p) for p in glob.glob(str(folder / INSTALLER_GLOB)))
            candidates.extend(Path(p) for p in glob.glob(str(folder / INSTALLER_FALLBACK)))
        except Exception:
            continue
    existing = [p for p in candidates if p.is_file()]
    if not existing:
        return None
    return max(existing, key=lambda p: p.stat().st_mtime)


def is_installed() -> bool:
    """检查默认安装目录里是否已有完整服务（不依赖服务是否正在跑）。"""
    root = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
    target = root / "ALLIANCE OPS" / "OCR服务"
    return (target / "runtime" / "pythonw.exe").is_file() and (target / "src" / "service.py").is_file()


def install_service(wait_sec: int = 150) -> Dict[str, Any]:
    """静默安装随包分发的识别服务，并等待 8123 变为可用。

    Inno Setup 安装包需要管理员权限，用 ShellExecuteW(runas) 触发一次 UAC；
    用户在 UAC 点「是」后安装程序自行注册开机自启并拉起服务。
    """
    exe = find_installer()
    if not exe:
        return {"ok": False, "message": "未找到随包分发的识别服务安装包，请重新安装数据端"}
    params = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /TASKS=autostart"
    try:
        # SW_HIDE=0；返回值 >32 表示成功拉起（含 UAC 提权）
        rc = ctypes.windll.shell32.ShellExecuteW(
            None, "runas", str(exe), params, str(exe.parent), 0)
        if rc <= 32:
            return {"ok": False, "message": "安装程序未能启动（错误码 %s），可能是取消了权限确认" % rc}
    except Exception as exc:
        return {"ok": False, "message": "启动安装程序失败：%s" % exc}

    deadline = time.time() + max(20, wait_sec)
    last = ""
    while time.time() < deadline:
        h = health(3)
        if h.get("ok") and h.get("available"):
            return {
                "ok": True,
                "message": "识别服务安装完成并已启动（v%s，%s）" % (h.get("version", "?"), h.get("quality", "")),
                "installer": exe.name,
                "health": h,
            }
        last = str(h.get("error") or "")
        time.sleep(2)
    return {
        "ok": False,
        "message": "安装程序已启动，但 %ds 内服务未就绪。请在 UAC 提示中确认，或手动运行 tools 下的安装包。%s"
                   % (max(20, wait_sec), ("（" + last[:80] + "）") if last else ""),
        "installer": exe.name,
    }


if __name__ == "__main__":
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == "install":
        print(json.dumps(install_service(), ensure_ascii=False, indent=2))
    else:
        print(json.dumps(service_info(), ensure_ascii=False, indent=2))
