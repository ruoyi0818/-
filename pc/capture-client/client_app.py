# -*- coding: utf-8 -*-
"""
联合指挥系统 · 数据端
=========================
一个窗口完成过去三个窗口的事情：

* 数据获取（scapy + Npcap，TCP 8001）并上传到站点 WebSocket；
* 需要时在后台启动本地网页服务（Node）和旧版数据获取服务（Java），
  它们的输出统一进“运行日志”，不再弹三个桌面窗口；
* 攻城考勤：主力 / 拆迁 / 灭敌统计；
* 详细战报固定采集：完整战报（武将 / 战法 / 宝物）和攻城考勤同时上报，没有开关。

界面由本地 HTTP 服务（默认 127.0.0.1:3999）提供，样式与网站一致。

用法：
    python client_app.py                 # 打开客户端界面
    python client_app.py --no-browser    # 只开服务，不自动打开浏览器
    python client_app.py --cli           # 退回纯命令行模式（client.py）
"""

from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import http.client
import importlib
import json
import mimetypes
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

try:  # 【#78】指挥指令本地存储（与游戏侧浮窗共享）
    import command_orders as cmd_orders
except Exception:      # 单独运行主程序时降级：指挥指令只进日志，不落文件
    cmd_orders = None

BASE_DIR = (Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent)
ROOT_DIR = BASE_DIR.parent
UI_DIR = BASE_DIR / "ui"
CONFIG_PATH = BASE_DIR / "config.json"

sys.path.insert(0, str(BASE_DIR))

from game_detail_stream import DetailStreamScanner  # noqa: E402
from game_mapper import CMD_PLAYER, GameMapper, to_int  # noqa: E402
from game_nav import GameNavigator, NavError  # noqa: E402
from game_proto import GAME_PORT, GameSniffer  # noqa: E402
from game_probe import ProbeCollector, ProbeReporter  # noqa: E402
from game_rawdump import RawDumper  # noqa: E402
from game_updater import CLIENT_VERSION, make_updater  # noqa: E402
try:  # 热更逐个替换文件，中途断网时该模块可能还没到，主程序必须仍能启动
    import vision_client  # noqa: E402  独立识别服务统一调用层（文字识别 + 图像识别）
except Exception:
    vision_client = None
try:
    import local_store  # noqa: E402  用户本地存储（存储地址/读取源可配置）
except Exception:  # 远程更新逐个替换文件，中途断网时新模块可能还没到，面板必须还能开
    local_store = None

import auth_token  # noqa: E402
import land_push  # noqa: E402  点地队伍：取数 / 排版 / 系统通知
from screen_watcher import ScreenWatcher  # noqa: E402
import screen_target  # noqa: E402

CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0


# ---------------------------------------------------------------------------
# 配置
# ---------------------------------------------------------------------------

# 官方站点：数据端默认连这里。拿到程序的人不用填任何地址，装上登录就能用。
# 想连自己部署的服务器时，在界面「站点地址」里改即可（支持 域名 / IP:端口 / http(s)://域名）。
PUBLIC_SITE = "ws://127.0.0.1:3000"

# 【#85】悬浮窗展示项：可多选；commandOrders 强制开启；交换比支持四档时间范围
OVERLAY_ITEM_IDS = ("teamFloating", "battleMonitor", "commandOrders",
                    "coordPanel", "roadReport", "sandbox", "exchange")
OVERLAY_EXCHANGE_RANGES = ("hour", "day", "week", "season")

DEFAULT_CONFIG: Dict[str, Any] = {
    "ws_url": PUBLIC_SITE,
    # 站点接口 2026-10 起要登录态：留空时自动复用 %LOCALAPPDATA%\StzbAssistant\session.json 的 token；
    # 数据端和站点不在同一台机器时，把网页里拿到的 token 填这里（见 auth_token.py）
    "api_token": "",
    # 界面上「登录站点」成功后记下账号名，纯粹用于显示「已登录：xxx」
    "site_user": "",
    "capture_interface": "auto",
    "detail_mode": True,
    "raw_dump": False,
    # 上行（客户端 -> 服务器）采集。以前 GameSniffer 里一句
    # `if t.sport != port: return` 把上行整条丢掉了，所以点地、视口、
    # 图层这些请求从来没被看到过。默认开：上行量很小（心跳 5~10 秒一个
    # 几十字节的包），对下行解析零影响（独立重组器/队列/解码线程）。
    "capture_upstream": True,
    # 未知命令帧采样上报：解析器不认识的帧会采样原始 payload 发到服务端，
    # 用来反查同盟成员名单的真实命令号（历史 103 已不再出现）。
    # 定位完可以改成 false 关掉。
    "frame_probe": True,
    # 远程自更新：数据端在测试机上，改一次解析逻辑以前要「打包 → 人工拷贝 → 重启」，
    # 一轮半小时，字段口径没法快速试。打开后数据端会自己从站点拉最新的 .py，
    # 只下载变化的文件、替换前备份旧文件。
    # **默认关闭**：自动替换正在运行的代码有风险，要用户明确开这个开关。
    "auto_update": False,
    # 更新检查间隔（秒）
    "update_interval": 300,
    "ui_port": 3999,
    "auto_open": True,
    # 界面窗口方式：auto（默认）/ native / app / browser，一般不用改
    "ui_window": "auto",
    # 界面配色：light（默认）/ dark，界面右上角可切换
    "ui_theme": "light",
    "auto_start_site": True,
    "client_id": "",
    "heartbeat_interval": 30,
    "game_process_names": [],
    "local_ports": [80, 443, 8001, 8080, 8081, 18080],
    "sample_mode": False,
    "sample_data_file": "sample_payloads.json",
    "ocr_port": 8123,
    "auto_start_ocr": True,
    "screen_watch": False,
    "screen_region": "",
    "screen_window": {},
    "screen_poll_ms": 1200,
    "screen_overlay": True,
    # 悬浮窗里展示哪些区块（多选）；权限与网站内功能权限矩阵一致
    "overlay_items": ["teamFloating", "battleMonitor", "commandOrders"],
    "overlay_exchange_range": "day",
    # 【2026-11-18】公开队伍查询用的同盟号；悬浮窗从本机 state 读取，不再逐条打需登录详情接口
    "public_team_code": "",
    # 点地队伍推送：用户点一块地后查该坐标队伍并展示；off/notify/overlay，默认不打扰
    "land_push_mode": "off",
    # 悬浮窗形态：auto=按需弹出（点地才出现，30 秒收起）/ pin=持续显示（常驻卡片，原地更新）
    "land_push_display": "auto",
    # 游戏内地图跳转（ADB）：留空 adb 路径会自动找 MuMu / Android SDK
    "game_nav": {},
    # 用户本地存储：可指定「存到哪里」和「从哪里读」。
    # dir 留空 = %LOCALAPPDATA%/StzbAssistant/data；也能直接填一个 .sqlite 文件路径。
    # read_source: local=读写入库 / file=读指定文件(换机/导入旧库) / cloud=交给网页走云端。
    # read_days=0 表示不限时间；read_tables 只允许 reports_raw/sync_outbox/sync_state。
    "local_store": dict(local_store.DEFAULT_LOCAL_STORE) if local_store else {
        "enabled": False, "dir": "", "file": "capture_local.sqlite",
        "read_source": "local", "read_file": "",
        "read_tables": ["reports_raw", "sync_outbox"],
        "read_days": 0, "raw_retention_days": 0,
        "upload_enabled": True, "upload_interval": 15,
    },
}


class _NullStore:
    """local_store.py 缺失时的空实现：面板照常开，本地库功能提示去更新。"""

    def stats(self) -> Dict[str, Any]:
        return {"enabled": False, "dir": "", "file": "", "writePath": "", "readPath": "",
                "readSource": "local", "readFile": "", "readTables": [], "readDays": 0,
                "rawRetentionDays": 7, "fileExists": False, "fileSize": 0,
                "counts": {}, "pending": 0,
                "uploadEnabled": False, "uploadInterval": 15,
                "hint": "local_store.py 缺失，请点「检查并更新」补齐后再用本地库"}

    def paths(self) -> Dict[str, str]:
        return {"dir": "", "file": "", "writePath": "", "readPath": ""}

    def on_config_changed(self) -> Dict[str, str]:
        return self.paths()

    def read(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        return {"ok": False, "tables": {}, "hint": "local_store.py 缺失，请先点「检查并更新」"}

    def pending(self, *args: Any, **kwargs: Any) -> List[Dict[str, Any]]:
        return []

    def mark_synced(self, *args: Any, **kwargs: Any) -> int:
        return 0

    def mark_failed(self, *args: Any, **kwargs: Any) -> int:
        return 0

    def client_id(self) -> str:
        return "capture-null"

    def export_to(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        return {"ok": False, "message": "local_store.py 缺失，请先点「检查并更新」"}

    def clear_all(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        return {"ok": False, "message": "local_store.py 缺失，请先点「检查并更新」"}


def load_config() -> Dict[str, Any]:
    cfg: Dict[str, Any] = {}
    if CONFIG_PATH.exists():
        try:
            cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        except Exception:
            cfg = {}
    for key, value in DEFAULT_CONFIG.items():
        cfg.setdefault(key, value)
    if not cfg.get("client_id"):
        # 同一台机器始终用同一个 ID，多端上报时服务端能区分来源
        cfg["client_id"] = "%s-%s" % (socket.gethostname(), uuid.getnode() % 100000)
        save_config(cfg)
    return cfg


def save_config(cfg: Dict[str, Any]) -> None:
    # 内存里的 cfg 是启动时读的快照。若之后 site_login 把 token 写进了磁盘文件，
    # 这里拿旧快照整体覆盖就会把登录凭证冲掉（表现为「刚登录又变回未登录」）。
    # 所以保存前先把磁盘上的 api_token 并回来。
    try:
        disk = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        if not str(cfg.get("api_token") or "").strip() and str(disk.get("api_token") or "").strip():
            cfg["api_token"] = disk["api_token"]
    except Exception:
        pass
    try:
        CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def _is_local_host(host: str) -> bool:
    """本机 / 内网地址：这类站点不会有证书，一律走明文 ws。"""
    h = (host or "").strip().lower()
    if h in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
        return True
    # 纯 IPv4 视为内网（192.168.x.x / 10.x.x.x 等）
    return bool(re.match(r"^\d{1,3}(\.\d{1,3}){3}$", h))


def normalize_ws_url(url: str) -> str:
    """补全 ws:// 前缀，并顺手纠正两种情况：

    1. 写 https://xxx 的人多半是照着浏览器地址栏抄的 → 转成 wss://；
    2. 只写域名（127.0.0.1）而没有端口 → 站点跑在公网 443 上，
       默认补 wss:// 而不是 ws://。ws:// 打到 443 握手会直接失败，
       打到 80 又常被反代 301 到 https，同样连不上。

    本机（localhost / 127.0.0.1）和局域网 IP 仍然默认 ws://，
    带显式端口的（内网穿透、非标准端口）也保持 ws://，避免过度猜测。
    """
    url = (url or "").strip().rstrip("/")
    if not url:
        return DEFAULT_CONFIG["ws_url"]
    if url.startswith("https://"):
        return "wss://" + url[len("https://"):]
    if url.startswith("http://"):
        return "ws://" + url[len("http://"):]
    if "://" in url:
        return url

    host = url.split("/")[0]
    # 带端口就不猜了：非标准端口通常是 http 反代
    if ":" in host and not host.startswith("["):
        return "ws://" + url
    if _is_local_host(host):
        return "ws://" + url
    return "wss://" + url


# 【2026-11-18】浏览器 UA / 超时 / 429 退避统一由 site_http 提供，
# 避免每个出站请求各写一份（曾因 UA 缺失撞 Cloudflare 1010、12s 超时被打穿）。
try:
    from site_http import BROWSER_UA, site_request as _site_request
except ImportError:  # 兼容旧包未带 site_http 的情况
    BROWSER_UA = {"User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                                 "AppleWebKit/537.36 (KHTML, like Gecko) "
                                 "Chrome/124.0.0.0 Safari/537.36")}
    _site_request = None


def ws_candidates(url: str) -> List[str]:
    """按「最可能成功」排序给出候选地址。

    公网站点最常见两种连不上：
      1. 只写域名的人拿到的默认方案不对——反代只认 wss，明文 ws 握手被掐；
      2. 中间设备（公司网关、部分免费证书）撑不住 TLS 升级，wss 握手超时。

    所以公网站点两个都试，谁先握上用谁，并把成功的方案记回配置，
    下次直接走它。本机地址不折腾，只有 ws://。
    """
    u = normalize_ws_url(url)
    if "://" not in u:
        return [u]
    scheme, rest = u.split("://", 1)
    host = rest.split("/")[0].split(":")[0]
    if _is_local_host(host):
        return ["ws://" + rest]
    if scheme == "wss":
        return ["wss://" + rest, "ws://" + rest]
    return ["ws://" + rest, "wss://" + rest]


def _ssl_ctx(verify: bool) -> Any:
    import ssl
    ctx = ssl.create_default_context()
    if not verify:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    return ctx


def _ws_header_kwarg() -> str:
    """探测当前 websockets 版本该用哪个请求头参数名。

    websockets 10/11/12/13 的 legacy connect 用 extra_headers；
    14+ 的新 asyncio 实现用 additional_headers。
    注意：legacy 版 Connect 有 **kwargs 兜底，传错名字不会立刻抛 TypeError，
    而是把错名字一路传到 asyncio.create_connection 才炸：
    "create_connection() got an unexpected keyword argument 'additional_headers'"。
    所以必须用签名探测，不能靠 try/except 试错。
    """
    try:
        import inspect
        import websockets
        params = inspect.signature(websockets.connect).parameters
        if "additional_headers" in params:
            return "additional_headers"
        if "extra_headers" in params:
            return "extra_headers"
    except Exception:
        pass
    return "extra_headers"


def ws_connect(url: str, **kwargs):
    """建 WS 连接：带上浏览器 UA，参数名按当前 websockets 版本自动适配。"""
    import websockets
    key = _ws_header_kwarg()
    return websockets.connect(url, **{key: dict(BROWSER_UA)}, **kwargs)


def ws_connect_cm(url: str, verify_tls: bool = True, **kwargs):
    """拿一个可直接 async with 的连接对象，并兼容不同 websockets 版本。

    legacy 版（<=13.x）的 connect 有 **kwargs 兜底，传了它不认的参数
    不会在这里报错，而是拖到 asyncio.create_connection 才炸。
    所以这里按真实签名过滤掉不认的参数，别让版本差异直接连不上。
    """
    kw = dict(kwargs)
    if url.startswith("wss://") and not verify_tls:
        kw["ssl"] = _ssl_ctx(False)
    try:
        import inspect
        import websockets
        params = inspect.signature(websockets.connect).parameters
        has_kwargs = any(p.kind == inspect.Parameter.VAR_KEYWORD
                         for p in params.values())
        if not has_kwargs:
            kw = {k: v for k, v in kw.items() if k in params}
        else:
            # legacy 版代理参数叫 proxy，14+ 新实现也支持，但老版本不支持
            if "proxy" in kw and "proxy" not in params:
                # legacy 13.x 不支持 proxy=None；只能用环境变量关代理
                os.environ["no_proxy"] = "*"
                os.environ["NO_PROXY"] = "*"
                kw.pop("proxy", None)
    except Exception:
        pass
    return ws_connect(url, **kw)


# ---------------------------------------------------------------------------
# 运行日志总线 + SSE
# ---------------------------------------------------------------------------

class LogBus:
    def __init__(self, limit: int = 3000) -> None:
        self._lock = threading.Lock()
        self._lines: List[Dict[str, Any]] = []
        self._subs: List[queue.Queue] = []
        self._seq = 0
        self._limit = limit

    def add(self, level: str, source: str, message: Any) -> None:
        text = str(message).rstrip()
        if not text:
            return
        entry = {
            "seq": self._seq,
            "time": dt.datetime.now().strftime("%H:%M:%S"),
            "level": level,
            "source": source,
            "message": text,
        }
        with self._lock:
            self._seq += 1
            self._lines.append(entry)
            if len(self._lines) > self._limit:
                del self._lines[: len(self._lines) - self._limit]
            subs = list(self._subs)
        for q in subs:
            try:
                q.put_nowait(entry)
            except queue.Full:
                pass

    def info(self, source: str, message: Any) -> None:
        self.add("info", source, message)

    def warn(self, source: str, message: Any) -> None:
        self.add("warn", source, message)

    def error(self, source: str, message: Any) -> None:
        self.add("error", source, message)

    def snapshot(self) -> List[Dict[str, Any]]:
        with self._lock:
            return list(self._lines)

    def clear(self) -> None:
        with self._lock:
            self._lines.clear()

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=500)
        with self._lock:
            self._subs.append(q)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self._lock:
            if q in self._subs:
                self._subs.remove(q)


# ---------------------------------------------------------------------------
# 数据获取 + 上报
# ---------------------------------------------------------------------------

class CaptureRunner:
    def __init__(self, cfg: Dict[str, Any], bus: LogBus) -> None:
        self.cfg = cfg
        self.bus = bus
        self.running = False
        self.connected = False
        # 站点连接和数据获取是两件事：连接一开机就在跑（这样「站点未连接」能立刻看出
        # 是地址 / 登录的问题），数据获取要用户点「启动数据获取」才开。
        self.sniff_on = False
        self.active_url = ""
        self.last_error = ""
        self.retry_in = 0.0
        # 详细战报固定开启，老配置文件里的 detail_mode=false 一律忽略
        self.detail_mode = True
        self.ws_url = normalize_ws_url(cfg.get("ws_url", ""))
        self.iface: Optional[str] = None
        self.stats: Dict[str, Any] = {"packets": 0, "bytes": 0, "frames": 0, "resyncs": 0}
        self.cmds: Dict[str, int] = {}
        self.player: Dict[str, Any] = {"frame": 0, "ok": 0, "skip": {}, "last": {}}
        # 成员名单（cmd 103）诊断：收到几帧、解析几行、最后错在哪
        self.team_user: Dict[str, Any] = {}
        self.acks = {"messages": 0, "rows": 0, "kinds": {}}
        # 【2026-11-27】被服务端闸门拦下的批次：换角色抓别家 / 名单混了别家的人时，
        # 服务端会 ack.rejected 回来。以前这里只看 rows，拦截被当成「抓到了没显示」，
        # 用户会以为数据获取坏了反复重抓 —— 现在计数并把原因打到运行日志。
        self.blocks: Dict[str, Any] = {"count": 0, "lastKind": "", "lastReason": "",
                                       "lastDetail": "", "lastAt": None}
        self.last_ack: Optional[str] = None
        self.attendance: Dict[str, Dict[str, Any]] = {}
        self._att_lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._sniffer: Optional[GameSniffer] = None
        self._mapper: Optional[GameMapper] = None
        self._last_sniff_try = 0.0
        # 侦察用：把没处理的 cmd 原帧写到本机文件（config.json 里 raw_dump 打开）
        self.raw = RawDumper(str(BASE_DIR / "raw-frames")) if cfg.get("raw_dump") else None
        # 未知命令帧采样上报：反查成员名单的真实命令号（config.json 里 frame_probe 关掉）
        self.probe = ProbeCollector() if cfg.get("frame_probe", True) else None
        self.probe_reporter: Optional[ProbeReporter] = None
        # 跨帧战报详情流：结算时下行的正文压缩流横跨多段，靠落单字节拼回来
        self.detail = DetailStreamScanner()
        # 上行统计与落盘（config.json 的 raw_dump 打开时才写文件）
        self.up_frames = 0
        self.up_clicks = 0
        self.up_marchs = 0
        self._last_click: Optional[Tuple[Tuple[int, int], float]] = None
        # 点地队伍推送：上行线程只入队，查站点由独立线程做，绝不阻塞数据获取
        self._land_push_at = 0.0
        self._land_q: "queue.Queue[Tuple[int, int, str]]" = queue.Queue(maxsize=2)
        self._land_worker: Optional[threading.Thread] = None
        self.on_land_push: Any = None   # App 注入：(payload, mode) -> None
        self._last_march: Optional[Tuple[Dict[str, Any], float]] = None
        self._march_log_at = 0.0
        self._up_log_at = 0.0
        self.up_raw = None
        # 游戏内地图跳转（联合指挥的「前往」指令靠它执行）
        self.nav = GameNavigator(cfg.get("game_nav") or {})
        # 待上报队列：数据获取线程负责发，屏幕识别等旁路事件也往这里塞
        self._outbox: "queue.Queue[Dict[str, Any]]" = queue.Queue()

    # -- 生命周期 -----------------------------------------------------------

    def start_link(self) -> None:
        """只启动与站点的长连接（不管数据获取开没开）。

        以前连接是数据获取的附属品：不点「启动数据获取」就永远不会去连站点，界面上
        一直显示「站点未连接」，地址填错或没登录也被这个状态盖住了。现在
        客户端一启动就把连接跑起来，登录 / 地址问题当场就能看见。
        """
        if self.running:
            return
        self._stop.clear()
        self.running = True
        self._thread = threading.Thread(target=self._thread_main, name="capture", daemon=True)
        self._thread.start()
        self.bus.info("上报", "正在连接站点 %s …" % self.ws_url)

    def start(self) -> None:
        """启动数据获取（站点连接已经在跑就复用同一条）。"""
        self.start_link()
        if self.sniff_on:
            return
        self.sniff_on = True
        self.bus.info("数据获取", "正在启动数据获取 …")

    def stop(self) -> None:
        """只停数据获取，站点保持在线。

        停止获取数据不该把站点连接也掐了——重开数据获取还要重新握手、重新登录校验，
        而且界面会短暂显示「站点未连接」，看着像掉线。
        """
        if not self.sniff_on and self._sniffer is None:
            return
        self.sniff_on = False
        if self._sniffer is not None:
            try:
                self._sniffer.stop()
            except Exception:
                pass
            self._sniffer = None
            self.iface = None
        self.bus.info("数据获取", "数据获取已停止（站点仍保持连接）")

    def shutdown(self) -> None:
        """整个客户端退出时才调用：连数据获取带连接一起收掉。"""
        self.sniff_on = False
        if self._sniffer is not None:
            try:
                self._sniffer.stop()
            except Exception:
                pass
            self._sniffer = None
        self._stop.set()
        self.running = False
        self.connected = False

    def reconnect_now(self) -> None:
        """手动触发一次立即重连（改完地址 / 重新登录后不用等退避）。"""
        self.connected = False
        self.retry_in = 0.0
        self._sync_lite()  # 登录成功后同步解除精简解码
        self.bus.info("上报", "已手动触发重连：%s" % self.ws_url)

    def _sync_lite(self) -> None:
        """按当前站点登录态刷新解码器的精简模式：未登录=lite，已登录=完整。"""
        try:
            import auth_token
            has_token = auth_token.is_logged_in()   # 匿名身份（anon-）不算登录
        except Exception:
            has_token = bool(str(self.cfg.get("api_token") or "").strip())
        m = getattr(self, "_mapper", None)
        if m is not None and hasattr(m, "set_lite"):
            m.set_lite(not has_token)

    def _thread_main(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(self._main())
        except Exception as exc:
            self.bus.error("数据获取", "主循环异常退出：%s" % exc)
        finally:
            self.connected = False
            self.running = False
            dumper, self.raw = self.raw, None
            if dumper is not None:
                snap = dumper.snapshot()
                dumper.close()
                self.bus.info("数据获取", "原始帧落盘结束：%s 帧 → %s" % (snap.get("frames"), snap.get("path")))
            try:
                loop.close()
            except Exception:
                pass
            self.bus.info("数据获取", "数据获取线程已退出")

    def emit(self, message: Dict[str, Any]) -> None:
        """屏幕识别等旁路事件走同一条上报队列；连接未就绪时先排队。"""
        box = getattr(self, "_outbox", None)
        if box is None:
            box = queue.Queue()
            self._outbox = box
        if box.qsize() > 800:  # 站点长时间连不上时丢掉最旧的事件，别把内存吃掉
            try:
                box.get_nowait()
            except queue.Empty:
                pass
        box.put(message)

    # -- 数据获取 ---------------------------------------------------------------

    def _on_frame(self, frame: Any) -> None:
        if self.raw is not None:
            try:
                self.raw.feed(frame)
            except Exception as exc:  # 落盘失败不能影响数据获取
                self.bus.warn("数据获取", "原始帧落盘失败：%s" % exc)
                self.raw = None
        mapper = self._mapper
        if mapper is None:
            return
        produced = mapper.handle_frame(frame)
        for message in produced:
            self._outbox.put(message)
        # 解析器一个消息都没产出 → 这帧是「不认识的命令」。
        # 采样它的原始 payload 上报服务端，用来反查成员名单的真实命令号
        # （历史 103 从未出现，名单命令号多半已经改了）。
        if not produced and self.probe is not None:
            try:
                self.probe.offer(frame)
            except Exception:
                pass
        elif produced and self.probe is not None:
            # 名单帧也被采样一份：解析器认出来了，但字段可能还差一点
            # （比如贡献/武勋/分组这几列在新协议里换了位置）。
            # 留着原始 payload，我这边才能对着真实数据把口径校准准。
            try:
                if any(m.get("type") == "teamUser" for m in produced):
                    self.probe.offer(frame)
            except Exception:
                pass
        self._report_player_frame(frame, mapper)

    def _report_player_frame(self, frame: Any, mapper: Any) -> None:
        """主公簿只有在游戏里点开某个人的主页时才下行，一条一条地来。

        「点了却没数据」到底是包没抓到、抓到了解压坏、还是结构不认识，光看网页看不出来，
        所以每一帧的结果都直接落到运行日志里。
        """
        if getattr(frame, "cmd", None) != CMD_PLAYER:
            return
        try:
            summary = mapper.player_summary()
        except Exception:
            return
        last = summary.get("last") or {}
        counts = "帧 %d / 成 %d" % (summary.get("frame", 0), summary.get("ok", 0))
        if last.get("ok"):
            extra = " / ".join(str(x) for x in (last.get("alliance"), last.get("group"), last.get("office")) if x)
            self.bus.info("主公簿", "%s#%s 已解析入库（%s）｜%s"
                          % (last.get("name"), last.get("roleId"), extra or "无同盟", counts))
        else:
            skip = summary.get("skip") or {}
            self.bus.warn("主公簿", "%s｜帧 %s 字节 %s｜%s"
                          % (last.get("label") or "帧没解析出来", last.get("size"),
                             ("（%s）" % last.get("error")) if last.get("error") else "",
                             counts + " 丢弃 " + ",".join("%s×%d" % (k, v) for k, v in skip.items())))

    def _on_up_frame(self, frame: Any) -> None:
        """上行业务帧：统计 + （raw_dump 打开时）落盘 + 点地提示。

        上行帧是「len + 0xB05B + 0x371A + token + 子命令 + XOR 密文」，
        与下行版式不同，解析在 game_proto.decode_up_frame 里做完了，这里只用结果。
        """
        try:
            self.up_frames += 1
            click = getattr(frame, "click", None)
            now = time.time()
            if click:
                prev_click = self._last_click
                self.up_clicks += 1
                self._last_click = (click, now)
                # 快速连点会刷屏，3 秒内只记一条日志
                if now - self._up_log_at >= 3.0:
                    self._up_log_at = now
                    self.bus.info("上行", "点地 (%d,%d)" % click)
                # 点地队伍推送：同一坐标 3 秒内不重复触发；多网卡会收到同一帧，
                # 全局 3 秒节流保证一次点击只查一次。
                # 【跨端】抓点地坐标+查服务端这件事与「本端如何展示」解耦：
                # 无论本机 land_push_mode 是不是 off，都要查一次并写进 /api/state，
                # 否则内置数据端的 Windows 查询端（轮询 landPush.seq）永远收不到事件。
                # off 只表示「数据端自己不弹」，不表示「不产生事件」。
                mode = land_push.normalize_mode(self.cfg.get("land_push_mode"))
                if (now - self._land_push_at >= 3.0
                        and (not prev_click or prev_click[0] != click
                             or now - prev_click[1] >= 3.0)):
                    self._land_push_at = now
                    try:
                        self._land_q.put_nowait((click[0], click[1], mode))
                        self._ensure_land_worker()
                    except queue.Full:
                        pass
            march = getattr(frame, "march", None)
            if march:
                # 出征请求：目标格 + 部队 ID（内含出发城与队伍槽位）。
                # 这是一次真正的「发起行军」，比点地更有信息量，单独记一条。
                self.up_marchs += 1
                self._last_march = (march, now)
                if now - self._march_log_at >= 2.0:
                    self._march_log_at = now
                    if march.get("cx") is None:
                        self.bus.info("出征", "目标 (%d,%d)" % (march["tx"], march["ty"]))
                    else:
                        self.bus.info("出征", "第%d队 (%d,%d) -> (%d,%d)" % (
                            march["slot"], march["cx"], march["cy"],
                            march["tx"], march["ty"]))
            if self.cfg.get("raw_dump"):
                if self.up_raw is None:
                    d = BASE_DIR / "raw-frames"
                    d.mkdir(parents=True, exist_ok=True)
                    self.up_raw = open(
                        d / ("up-%s.jsonl" % time.strftime("%Y%m%d-%H%M%S")),
                        "w", encoding="utf-8", newline="\n")
                self.up_raw.write(json.dumps({
                    "t": time.strftime("%H:%M:%S") + (".%03d" % int((now % 1) * 1000)),
                    "ts": round(now, 3),
                    "cmd": frame.cmd,
                    "len": frame.size,
                    "key": frame.key,
                    "text": frame.text,
                    "click": list(click) if click else None,
                    "march": frame.march,
                    "hex": frame.raw[:1024].hex(),
                }, ensure_ascii=False) + "\n")
                self.up_raw.flush()
        except Exception:
            pass

    def _ensure_land_worker(self) -> None:
        """推送线程懒启动：第一次真点地时才启动，不点地不占线程。"""
        if self._land_worker is not None and self._land_worker.is_alive():
            return
        self._land_worker = threading.Thread(
            target=self._land_worker_main, name="land-push", daemon=True)
        self._land_worker.start()

    def _land_worker_main(self) -> None:
        while True:
            x, y, mode = self._land_q.get()
            try:
                # 这一格属于哪个据点（要塞）：据点表只记中心/锚点，点击往往落在占地
                # 边角格，光报坐标服务端对不上，把据点名一起报过去才能找回驻守队。
                point_name = ""
                try:
                    import game_march
                    hit = game_march.lookup_point_xy(x, y)
                    if isinstance(hit, dict):
                        point_name = str(hit.get("name") or "")
                except Exception:
                    point_name = ""
                payload = land_push.fetch_land_teams(self.ws_url, x, y, point_name=point_name)
                cb = self.on_land_push
                if cb is not None:
                    cb(payload, mode)
            except Exception as exc:
                self.bus.warn("点地推送", "查询失败：%s" % exc)

    def _on_orphan(self, data: bytes, holes: int = 0) -> None:
        """切不出帧头的落单字节：一边落本机文件，一边拿去拼跨帧战报详情流。

        结算时下行的战报详情正文是「一条 57KB 消息的压缩流横跨多段」，帧头只带第一片，
        剩下的全靠这里；拼出来的行数组和 cmd 92 同构，直接走同一个分桶口径上传。
        """
        if self.raw is not None:
            try:
                self.raw.orphan(data, holes)
            except Exception as exc:
                self.bus.warn("数据获取", "落单字节落盘失败：%s" % exc)
                self.raw = None
        mapper = self._mapper
        if mapper is None:
            return
        try:
            rows_list = self.detail.feed(data)
        except Exception as exc:
            self.bus.warn("数据获取", "战报详情拼流失败：%s" % exc)
            self.detail.reset()
            return
        for rows in rows_list:
            ids = [to_int((r[0] or {}).get("battle_id")) for r in rows
                   if isinstance(r, list) and r and isinstance(r[0], dict)]
            self.bus.info("战报详情", "从跨帧字节流补出一页：%d 场（%s…）"
                          % (len(rows), ",".join(str(i) for i in ids[:3])))
            for message in mapper.handle_detail_rows(rows):
                self._outbox.put(message)

    def _ensure_sniffer(self) -> bool:
        if self._sniffer is not None:
            return True
        iface = self._find_interface()
        if not iface:
            self.bus.warn("数据获取", "没有找到可用网卡，稍后自动重试")
            return False
        self.iface = iface
        extra = [x for x in self._candidate_interfaces() if x != iface]
        up_cb = self._on_up_frame if self.cfg.get("capture_upstream", True) else None
        sniffer = GameSniffer(iface=iface, port=GAME_PORT, on_frame=self._on_frame,
                              on_orphan=self._on_orphan, extra_ifaces=extra,
                              on_up_frame=up_cb)
        if not sniffer.start():
            self.bus.error("数据获取", "scapy / Npcap 不可用，请安装 Npcap 后重试")
            return False
        self._sniffer = sniffer
        self.bus.info("数据获取", "开始获取数据：网卡 %s，TCP %d" % (iface, GAME_PORT))
        if extra:
            # 模拟器流量常在虚拟网卡上，多网卡同时监听才不漏帧
            self.bus.info("数据获取", "同时监听其它网卡：%s" % "、".join(extra))
        if self.raw is not None:
            self.bus.warn("数据获取", "原始帧落盘已开启：未处理的 cmd 会写本机 raw-frames 目录（config.json 里 raw_dump 关掉）；落单字节同时用来拼跨帧战报详情流")
        return True

    def _find_interface(self) -> Optional[str]:
        """挑主网卡（保持旧行为：累计流量最大的那块）。

        注意这只决定「主」监听器；模拟器的流量常常在另一块虚拟网卡上，
        所以另外还会把所有候选网卡都加上一起监听（见 _candidate_interfaces）。
        """
        preferred = str(self.cfg.get("capture_interface") or "auto")
        if preferred != "auto":
            return preferred
        try:
            import psutil
        except Exception as exc:
            self.bus.error("数据获取", "psutil 不可用：%s" % exc)
            return None
        try:
            counters = psutil.net_io_counters(pernic=True, nowrap=True)
            addrs = psutil.net_if_addrs()
        except Exception:
            return None
        best = None
        best_traffic = -1
        for name, c in counters.items():
            if name.lower() in ("lo", "loopback", "utun", "tun", "wsl"):
                continue
            if not addrs.get(name):
                continue
            traffic = c.bytes_sent + c.bytes_recv
            if traffic > best_traffic:
                best_traffic = traffic
                best = name
        if best is None:
            for name in addrs:
                if name.lower() not in ("lo", "loopback"):
                    best = name
                    break
        return best

    def _candidate_interfaces(self) -> List[str]:
        """所有值得一起监听的网卡（主网卡之外）。

        同源项目 stzbHelper 是对每块网卡都开监听器。
        模拟器（MuMu 等）的游戏流量走本地虚拟网卡，
        只监听「累计流量最大」的那块物理网卡，就会漏掉同盟成员帧。
        这里把所有非 loopback 的网卡都加上，代价只是多一点 CPU。
        """
        preferred = str(self.cfg.get("capture_interface") or "auto")
        if preferred != "auto":
            # 用户指定了网卡就尊重设置，不擅自扩大监听范围
            return []
        out: List[str] = []
        try:
            import psutil
            addrs = psutil.net_if_addrs()
        except Exception:
            return []
        for name in addrs:
            low = name.lower()
            if low in ("lo", "loopback"):
                continue
            # 这些是隧道/虚拟网卡，本机自用流量为主，抓游戏包意义不大
            if low.startswith(("utun", "tun", "wsl", "vmware", "vethernet")):
                continue
            out.append(name)
        return out[:8]

    # -- 主协程 -------------------------------------------------------------

    # -- 重连节奏 -----------------------------------------------------------

    _BACKOFF = [2, 3, 5, 8, 13, 21, 30]

    def _next_delay(self, delay: float) -> float:
        """退避重连：前几次快点，之后最多 30 秒一次，永远不会彻底放弃。

        断网、站点重启、夜里休眠醒来都会掉线，靠这个循环自己接回去，
        不需要用户来点任何按钮。
        """
        for step in self._BACKOFF:
            if delay < step:
                return float(step)
        return float(self._BACKOFF[-1])

    @staticmethod
    def _err_kind(exc: BaseException) -> str:
        status = getattr(getattr(exc, "response", None), "status_code", None)
        text = ("%s %s" % (type(exc).__name__, exc)).lower()
        if status == 401 or "401" in text or "unauthorized" in text:
            return "401"
        if status == 403 or "403" in text or "1010" in text:
            return "403"
        if "certificate" in text or "ssl" in text or "tls" in text:
            return "tls"
        if "getaddrinfo" in text or "name or service" in text or "nodename" in text or "dns" in text:
            return "dns"
        if "timed out" in text or "timeout" in text:
            return "timeout"
        return "other"

    def _short_err(self, exc: BaseException) -> str:
        return {
            "401": "HTTP 401（没登录或凭证过期）",
            "403": "HTTP 403（被站点防护拦了）",
            "tls": "证书 / TLS 握手失败",
            "dns": "域名解析失败",
            "timeout": "连接超时",
        }.get(self._err_kind(exc), (str(exc) or type(exc).__name__)[:120])

    def _note_401(self) -> None:
        import auth_token
        # 401 最容易被误判成「地址写错了」——站点其实活着，只是拒绝了这个凭证。
        if auth_token.is_logged_in():
            self.bus.error("上报", "站点拒绝连接：HTTP 401，登录凭证无效或已过期")
            self.bus.warn("上报", "在「站点账号 / 密码」那里重新登录一次即可")
        else:
            self.bus.error("上报", "站点拒绝连接：HTTP 401，本机没有登录凭证")
            self.bus.warn("上报", "站点开启登录校验：连公网站点前先填账号密码点「登录站点」")

    def _sync_sniffer(self) -> None:
        """让数据获取开关跟站点连接解耦：连着站点也能随时开 / 关数据获取。

        这个方法必须在收发循环里调用——连接成功后主循环是停在内层循环上的，
        只写在外层的话，「已连接」期间点启动数据获取永远没人处理。
        """
        now = time.monotonic()
        if self.sniff_on and self._sniffer is None:
            if self._last_sniff_try == 0 or now - self._last_sniff_try >= 30:
                self._last_sniff_try = now
                if not self._ensure_sniffer():
                    self.bus.warn("数据获取", "数据获取暂未就绪，30 秒后重试（站点连接不受影响）")
        elif not self.sniff_on and self._sniffer is not None:
            try:
                self._sniffer.stop()
            except Exception:
                pass
            self._sniffer = None
            self.iface = None

    # -- 主协程 -------------------------------------------------------------

    async def _session(self) -> Optional[bool]:
        """一轮连接：依次试候选地址（wss / ws），握上就跑到断线为止。

        返回 True = 正常结束（掉线或主动停止，可以马上重试）；
        False = 地址层面连不上；None = 被 401 拒绝（别再折腾地址了）。
        """
        import auth_token

        tried: List[str] = []
        for url in ws_candidates(self.ws_url):
            if self._stop.is_set():
                return True
            # 一个地址最多三种打法：正常 → 不校验证书 → 绕开系统代理直连。
            # 公司网 / 开了加速器的人常栽在代理上（代理直接回 502），
            # 而 websockets 会默认读系统代理，所以留一个直连的兜底。
            relax_tls = False
            no_proxy = False
            while True:
                extra = {"proxy": None} if no_proxy else {}
                try:
                    async with ws_connect_cm(
                        auth_token.ws_url_with_token(url), verify_tls=not relax_tls,
                        ping_interval=20, ping_timeout=10, open_timeout=12, close_timeout=5,
                        **extra,
                    ) as ws:
                        await self._serve(ws, url, not relax_tls)
                        return True
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    kind = self._err_kind(exc)
                    if kind == "401":
                        self._note_401()
                        return None
                    if kind == "tls" and not relax_tls:
                        relax_tls = True
                        self.bus.warn("上报", "%s 证书校验没过，改用不校验证书重试" % url)
                        continue
                    if "proxy" in str(exc).lower() and not no_proxy:
                        no_proxy = True
                        self.bus.warn("上报", "系统代理拦了这次握手，改成直连重试")
                        continue
                    tried.append("%s → %s" % (url, self._short_err(exc)))
                    break

        self.last_error = "；".join(tried) or "未知原因"
        self.bus.error("上报", "连不上站点（已试 %d 种方式）：%s" % (len(tried), self.last_error))
        self.bus.warn("上报", "会自动一直重试；确认站点在线的话，点「站点地址」右边的「测试连接」看详细结果")
        return False

    def _fetch_me(self) -> Dict[str, Any]:
        """查当前登录账号的同盟信息（失败不阻断连接）。"""
        try:
            from client import http_base
            base = http_base(self.ws_url).rstrip("/")
            return auth_token.fetch_me(base)
        except Exception:
            return {}

    async def _serve(self, ws: Any, url: str, verify_tls: bool) -> None:
        """一条连接上的收发循环：握手 hello、发队列、心跳、统计。"""
        self.connected = True
        self.active_url = url
        self.last_error = ""
        self.retry_in = 0.0
        if url != self.ws_url:
            # 记住这次真正连上的方案（wss 还是 ws），下次不用再猜
            self.ws_url = url
            self.cfg["ws_url"] = url
            try:
                save_config(self.cfg)
            except Exception:
                pass
        self.bus.info("上报", "站点已连接：%s%s" % (url, "" if verify_tls else "（跳过证书校验）"))
        # 报上自己的同盟 ID：服务端据此把「前往坐标」只发给本盟的数据端
        me = self._fetch_me()
        await ws.send(json.dumps({
            "type": "hello",
            "clientId": self.cfg.get("client_id"),
            "platform": sys.platform,
            "version": "2.0",
            "detailMode": self.detail_mode,
            "allianceId": me.get("allianceId") or 0,
            "gameName": me.get("name") or "",
        }, ensure_ascii=False))

        consumer = asyncio.create_task(self._consume(ws))
        # 未知命令帧采样上报器（连上后才建，断线自动重建）
        if self.probe is not None and self.probe_reporter is None:
            self.probe_reporter = ProbeReporter(self.probe, ws.send)
        last_hb = time.monotonic()
        last_stats = time.monotonic()
        try:
            while not self._stop.is_set() and self.connected:
                now = time.monotonic()
                # 数据获取开关：连着站点也要能随时开 / 关
                self._sync_sniffer()
                if self._mapper is not None:
                    self._mapper.set_detail_mode(self.detail_mode)

                while True:
                    try:
                        message = self._outbox.get_nowait()
                    except queue.Empty:
                        break
                    try:
                        await ws.send(json.dumps(message, ensure_ascii=False))
                        self._track(message)
                    except Exception as exc:
                        self.bus.error("上报", "发送失败：%s" % exc)
                        self.connected = False
                        break

                if now - last_hb >= float(self.cfg.get("heartbeat_interval", 30)):
                    try:
                        await ws.send(json.dumps({"type": "heartbeat"}))
                    except Exception:
                        self.connected = False
                    last_hb = now

                if now - last_stats >= 10:
                    await self._send_pcap_stats(ws)
                    # 成员名单是分帧下发、客户端攒一批再报的。用户停止滚动成员列表后
                    # 不会再有新帧，这里定时把没上报的补出去。
                    if self._mapper is not None:
                        try:
                            for msg in self._mapper.tick_flush():
                                await ws.send(json.dumps(msg, ensure_ascii=False))
                                self._track(msg)
                        except Exception:
                            pass
                    # 未知命令帧样本上报（反查成员名单命令号用）
                    if self.probe is not None:
                        try:
                            n = await self.probe_reporter.tick()
                            if n:
                                self.bus.info("数据获取", "已上报 %d 个未知命令帧样本（用于定位成员名单命令号）" % n)
                        except Exception:
                            pass
                    if self._sniffer is not None:
                        try:
                            why = self._sniffer.recover_if_stalled()
                            if why:
                                self.bus.warn("数据获取", "重组失步，已重置 TCP 重组并重新找帧头（%s）" % why)
                        except Exception:
                            pass
                    last_stats = now

                await asyncio.sleep(0.5)
        finally:
            self.connected = False
            # 旧连接的 ws 已经关了，reporter 必须在重连时重建
            self.probe_reporter = None
            consumer.cancel()
            try:
                await consumer
            except BaseException:
                # 被 cancel 的任务 await 时会抛 CancelledError——它是 BaseException，
                # 只写 except Exception 接不住，会一路冒到主循环被当成「整个任务被取消」，
                # 结果就是断一次线线程就退出、再也不重连。这里必须收干净。
                pass

    async def _main(self) -> None:
        import websockets  # noqa: F401
        import auth_token  # noqa: F401

        # 把同一份 cfg 传进去：面板改「本地数据」路径后，mapper 的本地库即时跟着切
        self._mapper = GameMapper(self.cfg)
        self._mapper.set_detail_mode(self.detail_mode)
        # 【2026-11-25】未登录也能启动数据获取：降级为精简解码，只解战报(92/10)
        # 与 5028 行军，供队伍查询/点地推送使用；登录后 reconnect_now 会解除。
        self._sync_lite()
        # 队列可能在数据获取启动前就被屏幕识别事件填上了，不能重建
        if getattr(self, "_outbox", None) is None:
            self._outbox = queue.Queue()

        delay = 0.0
        while not self._stop.is_set():
            # 数据获取独立于连接：想抓才抓，抓不到也不影响站点在线
            self._sync_sniffer()
            if self.connected:
                await asyncio.sleep(0.5)
                continue

            if delay > 0:
                self.retry_in = delay
                waited = 0.0
                while waited < delay and not self._stop.is_set():
                    await asyncio.sleep(0.5)
                    waited += 0.5
                    self.retry_in = max(0.0, delay - waited)
                self.retry_in = 0.0
                if self._stop.is_set():
                    break

            try:
                outcome = await self._session()
            except asyncio.CancelledError:
                # 只有真的要停了才退出；否则就是这条连接被中断，正常重连
                if self._stop.is_set():
                    break
                self.connected = False
                outcome = True
            except Exception as exc:  # 兜底：任何漏网的异常都不要杀死连接循环
                self.connected = False
                outcome = False
                self.bus.error("上报", "连接异常：%s" % exc)
            if self._stop.is_set():
                break
            delay = 0.0 if outcome else self._next_delay(delay)

        self.connected = False

    async def _consume(self, ws: Any) -> None:
        try:
            async for raw in ws:
                try:
                    data = json.loads(raw)
                except Exception:
                    continue
                kind = data.get("type")
                if kind == "ack":
                    what = data.get("kind") or "数据"
                    rows = int(data.get("rows") or 0)
                    # 【2026-11-27】服务端闸门拒收：这批数据不属于当前账号绑定的同盟
                    # （换了角色抓别家，或名单里混了别家的人）。必须让用户看见原因，
                    # 否则会以为是「抓到了但页面没显示」，反复重抓同一批。
                    rej = data.get("rejected")
                    if rej:
                        detail = str(data.get("detail") or "")
                        self.blocks["count"] = int(self.blocks.get("count") or 0) + 1
                        self.blocks["lastKind"] = what
                        self.blocks["lastReason"] = str(rej)
                        self.blocks["lastDetail"] = detail
                        self.blocks["lastAt"] = dt.datetime.now().strftime("%H:%M:%S")
                        self.bus.error(
                            "拦截",
                            "%s 未入库（%s）：%s" % (what, rej, detail or "不属于当前同盟，已拒绝"))
                        continue
                    self.acks["messages"] += 1
                    self.acks["rows"] += rows
                    self.acks["kinds"][what] = self.acks["kinds"].get(what, 0) + rows
                    self.last_ack = dt.datetime.now().strftime("%H:%M:%S")
                    if rows:
                        self.bus.info("入库", "%s +%d 行（累计 %d 行）" % (what, rows, self.acks["rows"]))
                elif kind == "error":
                    self.bus.error("站点", data.get("msg") or "未知错误")
                elif kind == "command.goto":
                    # 联合指挥的「前往坐标」：在设备上打开地图 → 放大镜 → 填 X/Y → 跳转
                    self._handle_goto(data)
                elif kind == "command.order":
                    # 【#78】联合指挥指令接收：集火 / 驻守安排 / 预备进攻（可多块地、逐块设时间）
                    self._handle_order(data)
                elif kind == "command.order.deleted":
                    self._handle_order_deleted(data)
        except Exception:
            pass

    def _handle_goto(self, data: Dict[str, Any]) -> None:
        """处理服务端的「前往坐标」指令。

        这条动作要在设备上执行，不能挡着收发循环（adb 操作要几秒），
        所以丢到后台线程里做，做完把结果写进运行日志。
        """
        x = data.get("x")
        y = data.get("y")
        try:
            xi, yi = int(x), int(y)
        except (TypeError, ValueError):
            self.bus.warn("地图跳转", "指令里没有有效坐标：x=%r y=%r" % (x, y))
            return
        who = data.get("userName") or "成员"
        title = data.get("title") or ""
        self.bus.info("地图跳转", "收到「前往」指令：%s → %d,%d%s"
                      % (who, xi, yi, ("（%s）" % title) if title else ""))

        def run() -> None:
            try:
                result = self.nav.goto(xi, yi)
            except Exception as exc:
                self.bus.error("地图跳转", "执行失败：%s" % exc)
                return
            if result.get("ok"):
                self.bus.info("地图跳转", "已跳到 %d,%d（%s）"
                              % (xi, yi, "、".join(result.get("steps") or [])))
            else:
                self.bus.error("地图跳转", "跳转失败：%s"
                               % (result.get("error") or "未知原因"))

        threading.Thread(target=run, daemon=True).start()

    def _handle_order(self, data: Dict[str, Any]) -> None:
        """收到一条联合指挥指令。

        集火 / 驻守安排 / 预备进攻都走这一条：一条指令可以带多块地，每块地还能
        单独设约定时间（预备进攻要求各设时间）。存到本地文件，游戏侧悬浮窗读
        同一个文件，直接把指令铺在屏幕上。
        """
        order = None
        if cmd_orders is not None:
            try:
                order = cmd_orders.accept_order(data)
            except Exception as exc:
                self.bus.error("指挥", "指令落盘失败：%s" % exc)
        if order is None:
            self.bus.info("指挥", "收到指令：%s" % (data.get("title") or data.get("kind") or ""))
            return
        try:
            summary = cmd_orders.describe(order)
        except Exception:
            summary = order.get("title") or order.get("kind") or ""
        self.bus.info("指挥", "收到新指令：%s" % summary)
        if order.get("urgent"):
            self.bus.warn("指挥", "紧急指令！%s" % summary)
        # 带坐标的指令顺带执行跳转（沿用 command.goto 的设备操作）
        try:
            if data.get("xCoord") is not None and data.get("yCoord") is not None:
                if int(data.get("xCoord") or 0) and int(data.get("yCoord") or 0):
                    self._handle_goto({
                        "x": data.get("xCoord"), "y": data.get("yCoord"),
                        "title": order.get("title") or order.get("kindLabel") or "指挥指令",
                        "userName": order.get("createdByName") or "指挥",
                    })
        except Exception:
            pass

    def _handle_order_deleted(self, data: Dict[str, Any]) -> None:
        """指挥撤下了一条指令，浮窗上要同步消失。"""
        if cmd_orders is None:
            return
        try:
            if cmd_orders.remove_order(data.get("orderId")):
                self.bus.info("指挥", "一条指令已被指挥撤下")
        except Exception as exc:
            self.bus.error("指挥", "撤下指令失败：%s" % exc)

    async def _send_pcap_stats(self, ws: Any) -> None:
        self._update_stats()
        message = {
            "type": "pcap_stats",
            "data": {
                "packetCount": self.stats.get("packets", 0),
                "bytesCount": self.stats.get("bytes", 0),
                "frames": self.stats.get("frames", 0),
                # 丢帧/复位统计：成员大帧（cmd 103 全盟几百人）最容易在 TCP 丢段时被丢掉，
                # 有了这三个数就能一眼判断「没收到名单帧」是没抓到还是抓到了没切出来。
                "dropped": self.stats.get("dropped", 0),
                "staleResyncs": self.stats.get("staleResyncs", 0),
                "flows": self.stats.get("flows", 0),
                # PSH 旁路产出：同源项目靠 PSH 拼消息，不看 seq。
                # pshFrames 远大于 frames 就说明 seq 重组基本没起作用（虚拟网卡 seq 不连续），
                # 全盟大帧全靠这条旁路救回来的。
                "pshFrames": self.stats.get("pshFrames", 0),
                "pshResync": self.stats.get("pshResync", 0),
                "cmds": self.cmds,
                "teamUser": self.team_user,
                "probe": self.probe.stats() if self.probe is not None else None,
                "topFlows": [],
            },
        }
        try:
            await ws.send(json.dumps(message, ensure_ascii=False))
        except Exception:
            self.connected = False

    def _update_stats(self) -> None:
        if self._sniffer is not None:
            try:
                self.stats = self._sniffer.snapshot()
            except Exception:
                pass
        self.stats["upFrames"] = self.up_frames
        self.stats["upClicks"] = self.up_clicks
        self.stats["upMarchs"] = self.up_marchs
        if self._last_click:
            self.stats["lastClick"] = list(self._last_click[0])
        if self._last_march:
            self.stats["lastMarch"] = self._last_march[0]
        self.stats["detailStreams"] = self.detail.stats.get("streams", 0)
        self.stats["detailRows"] = self.detail.stats.get("rows", 0)
        if self._mapper is not None:
            try:
                self.cmds = self._mapper.cmd_summary()
                self.player = self._mapper.player_summary()
                self.stats["playerFrame"] = self.player.get("frame", 0)
                self.stats["playerOk"] = self.player.get("ok", 0)
                self.team_user = self._mapper.team_user_summary()
            except Exception:
                pass

    def _track(self, message: Dict[str, Any]) -> None:
        if message.get("type") != "attendance":
            return
        for event in message.get("data") or []:
            bid = event.get("battleId")
            if bid is None:
                continue
            with self._att_lock:
                self.attendance[str(bid)] = event

    # -- 状态 ---------------------------------------------------------------

    def status(self) -> Dict[str, Any]:
        self._update_stats()
        with self._att_lock:
            events = list(self.attendance.values())
        summary: Dict[str, Dict[str, Any]] = {}
        for e in events:
            name = e.get("attackName") or "未知"
            row = summary.setdefault(name, {
                "name": name, "group": e.get("groupName") or "未分组",
                "main": 0, "demolishRaw": 0, "demolishWins": 0, "kills": 0,
                "places": [],
            })
            if e.get("kind") == "demolish":
                row["demolishRaw"] += 1
                if e.get("win"):
                    row["demolishWins"] += 1
            else:
                row["main"] += 1
                row["kills"] += int(e.get("kills") or 0)
            place = e.get("place")
            if place and place not in row["places"]:
                row["places"].append(place)
        members = []
        for row in summary.values():
            row["demolish"] = max(0, row["demolishRaw"] - row["main"])
            row["total"] = row["main"] + row["demolish"]
            members.append(row)
        members.sort(key=lambda r: (r["main"] + r["demolish"]), reverse=True)
        recent = sorted(events, key=lambda e: e.get("timeStr") or "", reverse=True)[:50]
        return {
            "running": self.running,
            "connected": self.connected,
            "sniffing": bool(self.sniff_on and self._sniffer is not None),
            "wsUrl": self.ws_url,
            "activeUrl": self.active_url or self.ws_url,
            "lastError": self.last_error,
            "retryIn": int(self.retry_in),
            "iface": self.iface,
            "detailMode": self.detail_mode,
            "stats": self.stats,
            "cmds": self.cmds,
            "player": self.player,
            "acks": self.acks,
            "blocks": self.blocks,
            "lastAck": self.last_ack,
            "clientId": self.cfg.get("client_id"),
            "probe": self.probe.stats() if self.probe is not None else None,
            "attendance": {"members": members, "recent": recent, "count": len(events)},
        }


# ---------------------------------------------------------------------------
# 可选后台进程（网页服务 / 旧版数据获取服务）
# ---------------------------------------------------------------------------

class ProcessManager:
    def __init__(self, bus: LogBus, ocr_port: int = 8123, ui_port: int = 3999) -> None:
        self.bus = bus
        self.ocr_port = int(ocr_port) or 8123
        self.ui_port = int(ui_port) or 3999
        self._lock = threading.Lock()
        self._procs: Dict[str, subprocess.Popen] = {}

    def _port_open(self, port: int) -> bool:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.4)
            return s.connect_ex(("127.0.0.1", port)) == 0

    def start_site(self) -> Dict[str, Any]:
        if self._port_open(3000):
            self.bus.info("网页服务", "3000 端口已在监听，直接复用")
            return {"ok": True, "message": "网页服务已在运行"}
        node = shutil.which("node")
        if not node:
            self.bus.error("网页服务", "未找到 Node.js，请先安装 Node.js 18+")
            return {"ok": False, "message": "未找到 Node.js"}
        return self._spawn("网页服务", [node, "server/server.js"], ROOT_DIR)

    def start_legacy(self) -> Dict[str, Any]:
        if self._port_open(8088):
            self.bus.info("旧版数据获取", "8088 端口已在监听，直接复用")
            return {"ok": True, "message": "旧版数据获取服务已在运行"}
        java = ROOT_DIR / "jdk17" / "bin" / ("java.exe" if os.name == "nt" else "java")
        jar = ROOT_DIR / "alliance-ops.jar"
        if not java.exists():
            java = Path(shutil.which("java") or "")
        if not java or not str(java) or not Path(java).exists():
            self.bus.error("旧版数据获取", "未找到 Java 运行环境")
            return {"ok": False, "message": "未找到 Java"}
        if not jar.exists():
            self.bus.error("旧版数据获取", "未找到 alliance-ops.jar")
            return {"ok": False, "message": "未找到 alliance-ops.jar"}
        args = [
            str(java), "-Xms256m", "-Xmx1024m",
            "--add-opens", "java.base/java.net=ALL-UNNAMED",
            "--add-opens", "java.base/sun.net=ALL-UNNAMED",
            "--add-opens", "java.base/java.io=ALL-UNNAMED",
            "--add-opens", "java.base/java.lang=ALL-UNNAMED",
            "-jar", "alliance-ops.jar",
        ]
        return self._spawn("旧版数据获取", args, ROOT_DIR)

    def start_ocr(self) -> Dict[str, Any]:
        """识别服务：优先复用独立服务；已安装但没跑时交给计划任务托管拉起。

        数据端内嵌的 ocr_server.py 只作最后兜底（缺 OCR 依赖时只会返回 503），
        正常路径是面板「一键安装识别服务」装好的独立服务，无黑框、开机自启。
        """
        port = int(self.ocr_port)
        if self._port_open(port):
            self.bus.info("识别服务", "%d 端口已在监听，直接复用" % port)
            return {"ok": True, "message": "识别服务已在运行"}
        try:
            if vision_client is not None and vision_client.is_installed():
                import subprocess
                proc = subprocess.run(
                    ["powershell", "-NoProfile", "-WindowStyle", "Hidden",
                     "-NonInteractive", "-Command",
                     "Start-ScheduledTask -TaskName 'ALLIANCE OPS-OCR'"],
                    capture_output=True, text=True, timeout=20)
                if proc.returncode == 0:
                    return {"ok": True, "message": "已通过计划任务启动独立识别服务"}
        except Exception:
            pass
        script = BASE_DIR / "ocr_server.py"
        if not script.exists():
            self.bus.error("识别服务", "缺少 capture-client/ocr_server.py")
            return {"ok": False, "message": "缺少 ocr_server.py"}
        return self._spawn("识别服务", [sys.executable, "--run-script", str(script), str(port)], BASE_DIR)

    def start_overlay(self) -> Dict[str, Any]:
        """游戏侧边浮窗是独立 tkinter 进程，崩了不影响数据获取；已在运行就复用。"""
        with self._lock:
            proc = self._procs.get("侧边浮窗")
        if proc is not None and proc.poll() is None:
            return {"ok": True, "message": "侧边浮窗已在运行"}
        script = BASE_DIR / "overlay_app.py"
        if not script.exists():
            self.bus.error("侧边浮窗", "缺少 capture-client/overlay_app.py")
            return {"ok": False, "message": "缺少 overlay_app.py"}
        try:
            import tkinter  # noqa: F401
        except Exception:
            self.bus.error("侧边浮窗", "当前 Python 没有 tkinter，无法开启浮窗")
            return {"ok": False, "message": "缺少 tkinter"}
        gui_python = sys.executable.replace("python.exe", "pythonw.exe")
        if not Path(gui_python).exists():
            gui_python = sys.executable
        return self._spawn("侧边浮窗",
                           [sys.executable, "--run-script", str(script), "--ui", "http://127.0.0.1:%d" % self.ui_port],
                           BASE_DIR)

    def _spawn(self, name: str, cmd: List[str], cwd: Path) -> Dict[str, Any]:
        with self._lock:
            if name in self._procs and self._procs[name].poll() is None:
                return {"ok": True, "message": name + "已在运行"}
            try:
                proc = subprocess.Popen(
                    cmd, cwd=str(cwd),
                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    encoding="utf-8", errors="replace", bufsize=1,
                    creationflags=CREATE_NO_WINDOW,
                )
            except Exception as exc:
                self.bus.error(name, "启动失败：%s" % exc)
                return {"ok": False, "message": str(exc)}
            self._procs[name] = proc
        self.bus.info(name, "已启动，日志统一显示在这里（PID %d）" % proc.pid)
        threading.Thread(target=self._pump, args=(name, proc), daemon=True).start()
        return {"ok": True, "message": name + "已启动"}

    def _pump(self, name: str, proc: subprocess.Popen) -> None:
        try:
            if proc.stdout is not None:
                for line in proc.stdout:
                    self.bus.info(name, line.rstrip())
        except Exception:
            pass
        finally:
            code = proc.poll()
            self.bus.info(name, "进程已退出（code=%s）" % code)
            with self._lock:
                if self._procs.get(name) is proc:
                    self._procs.pop(name, None)

    def stop(self, name: str) -> Dict[str, Any]:
        with self._lock:
            proc = self._procs.get(name)
        if proc is None or proc.poll() is not None:
            return {"ok": True, "message": name + "未在运行"}
        try:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            self.bus.info(name, "已停止")
            return {"ok": True, "message": name + "已停止"}
        except Exception as exc:
            self.bus.error(name, "停止失败：%s" % exc)
            return {"ok": False, "message": str(exc)}

    def status(self) -> Dict[str, Any]:
        with self._lock:
            procs = dict(self._procs)
        out = {}
        for name, port in (("网页服务", 3000), ("旧版数据获取", 8088), ("识别服务", int(self.ocr_port))):
            proc = procs.get(name)
            open_now = self._port_open(port)
            out[name] = {
                "running": bool(proc and proc.poll() is None) or open_now,
                "pid": proc.pid if proc else None,
                "port": port,
                "portOpen": open_now,
            }
        proc = procs.get("侧边浮窗")
        out["侧边浮窗"] = {
            "running": bool(proc and proc.poll() is None),
            "pid": proc.pid if proc else None,
            "port": None,
            "portOpen": False,
        }
        return out


# ---------------------------------------------------------------------------
# 应用容器
# ---------------------------------------------------------------------------

def app_hint_for_probe(out: Dict[str, Any]) -> str:
    """把自检结果翻成一条能照做的下一步（别丢原始异常给人猜）。"""
    ws_note = str((out.get("ws") or {}).get("note") or "")
    if "401" in ws_note:
        return "在「站点账号 / 密码」里重新登录一次站点"
    if not out.get("http"):
        return ("先用浏览器打开 %s 看能不能访问；浏览器能开但这里不通，"
                "多半是本机防火墙 / 代理挡了 WebSocket" % out.get("base"))
    if "403" in ws_note or "1010" in ws_note:
        return "站点防护挡了这次握手：换 wss 连接，或在站点后台放行本机出口 IP"
    if "超时" in ws_note or "timeout" in ws_note.lower():
        return "站点没回应握手：确认站点进程在跑、服务器端口已放行"
    if "证书" in ws_note:
        return "服务器证书不受信任：换成 wss 域名（有正式证书）或改连 http://IP:端口"
    return "改完地址点「保存并重连」，或点「立即重连」再试一次"


class OutboxUploader:
    """#33 断点续传：启动时先扫 outbox 补传，之后定期重试。

    本地库是「所有战报存本地」的全量账本，WS 实时通道仍然是主路；
    这里只负责把**当时没传成功**的那部分通过 /api/platform/sync/push 补上。
    成功才标 synced，失败留 outbox 并指数退避，绝不删记录。
    """

    BATCH = 100

    def __init__(self, app: Any) -> None:
        self.app = app
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self.backoff = 5.0
        self.last = {"ok": False, "message": "尚未运行", "uploaded": 0}

    def start(self) -> None:
        part = (self.app.cfg.get("local_store") or {})
        if not part.get("upload_enabled", True):
            self.last = {"ok": True, "message": "自动补传已关闭", "uploaded": 0}
            return
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._loop, daemon=True, name="outbox-uploader")
        self._thread.start()

    def wake(self) -> None:
        self._wake.set()

    def _site_base(self) -> str:
        from client import http_base
        return http_base(str(self.app.cfg.get("ws_url") or PUBLIC_SITE)).rstrip("/")

    def _post(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        # 【2026-11-28 匿名身份】未登录（只有 anon- 随机身份）直接跳过补传，
        # 不发匿名请求给服务端添 401 日志；数据留在本地 outbox，登录后续传。
        if not auth_token.is_logged_in():
            return {"ok": False, "error": "没有站点登录凭证，跳过补传"}
        headers = auth_token.auth_header({"Content-Type": "application/json"})
        if _site_request is None:
            req = urllib.request.Request(
                self._site_base() + "/api/platform/sync/push",
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers=dict(headers, **BROWSER_UA), method="POST")
            with urllib.request.urlopen(req, timeout=45) as resp:
                return json.loads(resp.read().decode("utf-8", "ignore"))
        r = _site_request(self._site_base() + "/api/platform/sync/push",
                          method="POST", body=payload, headers=headers, timeout=45)
        if not r.get("ok"):
            return {"ok": False, "error": r.get("error") or "补传失败",
                    **({"retryAfter": r["retryAfter"]} if r.get("retryAfter") else {})}
        return r.get("data") or {"ok": True}

    def upload_once(self) -> Dict[str, Any]:
        pend = self.app.local_store.pending(self.BATCH)
        if not pend:
            self.last = {"ok": True, "message": "队列为空", "uploaded": 0}
            return self.last
        cid = self.app.local_store.client_id()
        changes: Dict[str, List[Any]] = {}
        keys: List[str] = []
        max_seq = 0
        for item in pend:
            try:
                row = json.loads(item.get("payload") or "{}")
            except Exception:
                continue
            if not isinstance(row, dict):
                continue
            changes.setdefault(str(item.get("table") or "battle_report_other"), []).append(row)
            keys.append(str(item.get("dedupKey") or ""))
            max_seq = max(max_seq, int(item.get("clientSeq") or 0))
        if not changes:
            return {"ok": True, "message": "队列内容不可解析", "uploaded": 0}
        # clientSeq 用「客户端ID + 本批最大序号」：断网重传时服务端命中收据，
        # 直接回第一次的结果，不会重复写入。
        body = {"clientId": cid, "clientSeq": "%s-%d" % (cid, max_seq), "changes": changes}
        # 【2026-11-28 全端审计】补归属声明：服务端 /push 通道对名单/战报之外的表
        # 也按 captureUnionId 硬比对，这里把「这次抓的是哪个游戏同盟」带上。
        try:
            claim = self._mapper._union_claim()
            if claim:
                body.update(claim)
        except Exception:
            pass
        try:
            r = self._post(body)
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "ignore")[:200]
            except Exception:
                pass
            r = {"ok": False, "error": "HTTP %s %s" % (e.code, detail)}
        except Exception as e:
            r = {"ok": False, "error": str(e)}
        if r.get("ok"):
            self.app.local_store.mark_synced([k for k in keys if k])
            self.backoff = 5.0
            self.last = {"ok": True, "message": "补传成功", "uploaded": len(keys),
                         "inserted": r.get("inserted", 0), "merged": r.get("merged", 0),
                         "replayed": bool(r.get("replayed"))}
            self.app.bus.info("本地数据", "补传 %d 条（新增 %s / 合并 %s）" %
                              (len(keys), r.get("inserted", 0), r.get("merged", 0)))
        else:
            self.app.local_store.mark_failed([k for k in keys if k], self.backoff)
            self.backoff = min(900.0, self.backoff * 2)
            self.last = {"ok": False, "message": str(r.get("error") or "补传失败"),
                         "uploaded": 0, "retryIn": int(self.backoff)}
        return self.last

    def _loop(self) -> None:
        # 启动后 3 秒先补一次：这是「启动时扫 outbox」的语义
        self._stop.wait(3)
        while not self._stop.is_set():
            try:
                self.upload_once()
            except Exception as e:
                self.last = {"ok": False, "message": "补传异常：%s" % e, "uploaded": 0}
            interval = 15
            try:
                interval = max(5, int((self.app.cfg.get("local_store") or {}).get("upload_interval") or 15))
            except Exception:
                pass
            self._wake.wait(interval)
            self._wake.clear()


class App:
    # 界面用：双击图标提窗口 / 窗口已关的标记
    ui_show_request = 0
    ui_closed = False

    def __init__(self, cfg: Dict[str, Any]) -> None:
        self.cfg = cfg
        self.version = CLIENT_VERSION
        self.bus = LogBus()
        self.capture = CaptureRunner(cfg, self.bus)
        # 点地队伍推送结果：侧边浮窗进程从 /api/state 轮询 seq，变了就弹置顶窗
        self._land_push_lock = threading.Lock()
        self._land_push: Dict[str, Any] = {"seq": 0, "x": 0, "y": 0, "at": 0.0,
                                           "count": 0, "teams": [], "degraded": True, "error": ""}
        self.capture.on_land_push = self._on_land_push
        self.processes = ProcessManager(self.bus, int(cfg.get("ocr_port") or 8123),
                                        int(cfg.get("ui_port") or 3999))
        self.screen = ScreenWatcher(cfg, self.bus, self.capture.emit)
        # 导航器共用 capture 的那一个：「前往」指令由它执行
        self.nav = self.capture.nav
        # 远程自更新：数据端在测试机上，靠它把新的解析逻辑直接送过去
        self.updater = make_updater(cfg, str(BASE_DIR), self.bus)
        # 面板与数据获取线程共用同一个本地库实例（同一份 cfg dict，改配置即时生效）
        self.local_store = (local_store.get_store(cfg, self.bus) if local_store
                            else _NullStore())
        # 断点续传：启动即扫 outbox 补传（_NullStore.pending() 返回空，缺模块时也不会炸）
        self.outbox_uploader = OutboxUploader(self)
        self.outbox_uploader.start()
        # 【2026-11-28 数据纪元】服务端重置库后比对纪元号，不一致清本机战报缓存与上传队列
        self.check_data_epoch_async()
        save_config(cfg)

    def check_data_epoch_async(self) -> None:
        """服务端把纪元号放在 /api/platform/client/features 的 dataEpoch 字段里。
        与本机 sync_state 记录的不一致 → clear_all 清本机库（战报缓存 + outbox），
        再记下新纪元号；登录态无关，未登录时 account_features 无 dataEpoch，直接跳过。"""

        def worker() -> None:
            time.sleep(8)          # 等网络/令牌就绪
            try:
                feats = self.account_features()
            except Exception:
                return
            ep = str((feats or {}).get("dataEpoch") or "")
            if not ep:
                return
            store = getattr(self, "local_store", None)
            if store is None or not hasattr(store, "clear_all"):
                return
            try:
                old = store.get_meta("data_epoch")
            except Exception:
                old = None
            if old != ep:
                try:
                    store.clear_all(confirm=True)
                    self.bus.warn("数据同步",
                                  "服务端数据已重置，本机战报缓存与上传队列已清空（数据纪元 %s）" % ep)
                except Exception as exc:
                    self.bus.warn("数据同步", "数据纪元清理失败：%s" % exc)
            # 无论刚清理还是本来一致，都幂等登记确认 —— 服务端 WS/同步通道按确认表放行
            try:
                self._post_epoch_ack(ep)
                store.set_meta("data_epoch", ep)
            except Exception as exc:
                self.bus.warn("数据同步", "数据纪元确认登记失败（下次启动重试）：%s" % exc)

        # 【2026-12-10 审计修复】这行原先误缩进到 _post_epoch_ack() 末尾，
        # 导致 check_data_epoch_async() 定义了 worker 却从不启动 —— 数据端
        # 从不清本机库、从不 ack 纪元，服务端 epoch 闸门把所有战报帧挡掉
        # （blocked 上万），表现为「本机有战报、云端计数为 0」。移回正确位置。
        threading.Thread(target=worker, name="data-epoch", daemon=True).start()

    def _post_epoch_ack(self, ep: str) -> None:
        """向站点登记数据纪元确认（POST /api/platform/sync/epoch-ack）。"""
        from client import http_base
        import auth_token
        base = http_base(self.capture.ws_url).rstrip("/")
        url = base + "/api/platform/sync/epoch-ack"
        h = auth_token.auth_header({"Accept": "application/json",
                                    "Content-Type": "application/json"})
        body = json.dumps({"epoch": ep}).encode("utf-8")
        if _site_request is not None:
            rr = _site_request(url, headers=h, body=body, method="POST", timeout=30)
            if not rr.get("ok"):
                raise RuntimeError(str(rr.get("error") or "epoch-ack 失败"))
            return
        req = urllib.request.Request(url, data=body, headers=dict(h, **BROWSER_UA), method="POST")
        with urllib.request.urlopen(req, timeout=30) as r:
            data = json.loads(r.read().decode("utf-8"))
        if not (isinstance(data, dict) and data.get("ok")):
            raise RuntimeError(str((data or {}).get("error") or "epoch-ack 失败"))

    def start_update_thread(self) -> None:
        """后台定期检查更新。

        只在 config.json 里 "auto_update": true 时才真的动手替换文件；
        否则只查一下版本、记个日志，让用户知道自己落后了几个版本。
        """
        if not self.updater.enabled:
            return

        def loop() -> None:
            interval = max(60, int(self.cfg.get("update_interval") or 300))
            # 启动后先等一会儿再查：刚开机时站点可能还没起来
            time.sleep(20)
            while True:
                try:
                    replaced = self.updater.run(restart=False)
                    if replaced:
                        # 替换完必须重启才生效。让看门狗/启动脚本把它拉起来，
                        # 这里直接退出当前进程。
                        self.bus.info("更新", "更新已就位，正在重启数据端以生效…")
                        time.sleep(1)
                        os._exit(0)
                except Exception as exc:
                    self.bus.warn("更新", "检查更新出错：%s" % exc)
                time.sleep(interval)

        t = threading.Thread(target=loop, name="capture-update", daemon=True)
        t.start()

    # -- 远程更新 -----------------------------------------------------------

    def update_check(self) -> Dict[str, Any]:
        """查一下站点上有没有新版本（不改动任何文件）。"""
        try:
            info = self.updater.check()
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        changed = info.get("changed") or []
        return {
            "ok": True,
            "version": info.get("version"),
            "autoUpdate": self.updater.enabled,
            "changed": [c["name"] for c in changed],
            "hint": ("有 %d 个文件可更新" % len(changed)) if changed else "已是最新",
            "updateMode": info.get("updateMode") or "optional",
            "forceUpdate": bool(info.get("forceUpdate")),
            "minClientVersion": info.get("minClientVersion") or "",
            "clientVersion": info.get("clientVersion") or "",
            "buildHash": info.get("buildHash") or "",
            "changelog": info.get("changelog") or [],
            "rolledBack": bool(info.get("rolledBack")),
        }

    def installer_download(self, app: Dict[str, Any], progress: Optional[Any] = None) -> Dict[str, Any]:
        """下载新版安装程序（整包更新）。progress(pct, got, total) 供界面画进度条。"""
        try:
            path = self.updater.download_installer(app, progress=progress)
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        return {"ok": True, "path": path}

    def installer_launch(self, path: str) -> Dict[str, Any]:
        """打开安装程序（Windows）。数据端会被安装向导关闭，这是预期行为。"""
        try:
            if not path or not os.path.exists(path):
                return {"ok": False, "error": "安装包不存在，请重新下载"}
            os.startfile(path)  # noqa: S606 - 只在 Windows 上打开本地安装程序
            return {"ok": True}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def update_apply(self) -> Dict[str, Any]:
        """立刻拉取并替换更新文件，然后重启数据端。

        数据端在测试机上，改一次解析逻辑以前要「打包 → 人工拷贝 → 重启」，
        一轮半小时，字段口径根本没法快速试 —— 这个接口把那条路走通了。
        """
        try:
            replaced = self.updater.apply()
        except Exception as exc:
            return {"ok": False, "error": str(exc)}
        if not replaced:
            return {"ok": True, "replaced": [], "restart": False,
                    "hint": "没有需要更新的文件"}
        self.bus.info("更新", "更新已就位，正在重启数据端以生效…")
        # 重启：退出当前进程，由启动脚本/看门狗拉起新进程。
        threading.Timer(1.0, lambda: os._exit(0)).start()
        return {"ok": True, "replaced": replaced, "restart": True,
                "hint": "已更新 %d 个文件，数据端即将重启" % len(replaced)}

    # -- 【v0.9.1】热更健康 / 手动回滚 ------------------------------------

    def update_health(self, ok: bool, reason: str = "") -> Dict[str, Any]:
        """面板上报本次启动是否成功；连续失败自动回滚到更新前文件。"""
        try:
            r = self.updater.note_boot_ok() if ok else self.updater.note_boot_fail(reason)
            if r.get("rolledBack"):
                self.bus.warn("更新", "热更资源连续加载失败，已自动回退到上一版文件")
            return r
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def update_rollback(self) -> Dict[str, Any]:
        """面板手动回退：把最近一份 .bak-* 覆盖回去。"""
        try:
            ok = self.updater.rollback()
            return {"ok": True, "restored": ok, "hint": "已回退到更新前版本，请重启数据端"}
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    # -- 游戏内地图跳转 ---------------------------------------------------
    def nav_status(self) -> Dict[str, Any]:
        """导航器当前状态：adb 路径、在线设备、游戏是否在跑。"""
        out: Dict[str, Any] = {
            "adb": self.nav.adb,
            "adbFound": bool(self.nav.adb),
            "package": self.nav.package,
        }
        try:
            devices = self.nav.devices()
        except Exception:
            devices = []
        out["devices"] = devices
        out["deviceCount"] = len(devices)
        if not self.nav.adb:
            out["hint"] = ("找不到 adb：请在 config.json 的 game_nav.adb 里填 adb.exe 的完整路径，"
                           "或确认已安装 Android SDK / MuMu 模拟器")
        elif not devices:
            out["hint"] = ("没有连上安卓设备。模拟器请在 MuMu 设置里打开「ADB 调试 / 本地连接」；"
                           "真机请插线并在弹窗里允许 USB 调试")
        else:
            out["hint"] = ""
        try:
            out["gameRunning"] = self.nav.is_game_running()
        except Exception:
            out["gameRunning"] = False
        return out

    def nav_goto(self, x: Any, y: Any) -> Dict[str, Any]:
        """跳到游戏地图上的指定坐标。"""
        try:
            xi, yi = int(x), int(y)
        except (TypeError, ValueError):
            return {"ok": False, "message": "坐标必须是数字"}
        self.bus.info("地图跳转", "准备跳到 %d,%d" % (xi, yi))
        try:
            result = self.nav.goto(xi, yi)
        except NavError as exc:
            self.bus.error("地图跳转", str(exc))
            return {"ok": False, "message": str(exc)}
        except Exception as exc:
            self.bus.error("地图跳转", "异常：%s" % exc)
            return {"ok": False, "message": str(exc)}
        if result.get("ok"):
            self.bus.info("地图跳转", "已跳到 %d,%d（%s）"
                          % (xi, yi, "、".join(result.get("steps") or [])))
        else:
            self.bus.error("地图跳转", "失败：%s" % (result.get("error") or "未知原因"))
        result["message"] = ("已跳到 %d,%d" % (xi, yi) if result.get("ok")
                             else (result.get("error") or "跳转失败"))
        return result

    def autostart_ocr(self) -> None:
        """开机就把 OCR 引擎拉起来：模拟器截图导入和屏幕识别都要用它。"""
        if not self.cfg.get("auto_start_ocr", True):
            return
        self.bus.info("客户端", "正在启动本地 OCR 服务（%s 端口）" % self.cfg.get("ocr_port", 8123))
        self.processes.start_ocr()

    def autostart_screen(self) -> None:
        """上次开着屏幕识别就自动续上，省得每次进游戏都要点一下。"""
        if not self.cfg.get("screen_watch"):
            return
        self.bus.info("客户端", "上次开启了屏幕识别，正在自动恢复")
        result = self.screen.start()
        if not result.get("ok"):
            self.bus.warn("客户端", "屏幕识别未能自动开启：%s" % result.get("message"))
            return
        self.autostart_overlay()

    def autostart_overlay(self) -> None:
        """屏幕识别开着就跟着拉起侧边浮窗，浮窗自己轮询本进程状态。"""
        if not self.cfg.get("screen_overlay", True):
            return
        self.processes.start_overlay()

    def autostart_local_site(self) -> None:
        """站点地址指向本机时，顺手把网页服务拉起来（输出进运行日志）。"""
        url = self.capture.ws_url
        if "127.0.0.1" not in url and "localhost" not in url:
            return
        self.bus.info("客户端", "检测到本地站点地址，正在启动网页服务（后台运行）")
        self.processes.start_site()

    _vision_cache = {"at": 0.0, "data": {}}

    def ocr_service_info(self) -> Dict[str, Any]:
        """面板用：独立识别服务在线状态 / 版本 / 能力 / 随包安装包。5 秒缓存避免拖慢刷新。"""
        now = time.time()
        if now - self._vision_cache["at"] < 5 and self._vision_cache["data"]:
            return self._vision_cache["data"]
        try:
            if vision_client is None:
                raise RuntimeError('识别服务调用层未安装，请检查更新')
            data = vision_client.service_info()
        except Exception as exc:
            data = {"ok": False, "online": False, "error": str(exc)}
        self._vision_cache = {"at": now, "data": data}
        return data

    def install_ocr_service(self) -> Dict[str, Any]:
        """一键安装随数据端分发的独立识别服务（文字识别 + 图像识别）。"""
        try:
            if vision_client is None:
                raise RuntimeError('识别服务调用层未安装，请检查更新')
            result = vision_client.install_service()
        except Exception as exc:
            result = {"ok": False, "message": "安装失败：%s" % exc}
        self._vision_cache = {"at": 0.0, "data": {}}
        self.bus.info("识别服务", result.get("message", ""))
        return result

    def _on_land_push(self, payload: Dict[str, Any], mode: str) -> None:
        """推送线程回调：写本机 state 给浮窗/Windows查询端，或发系统通知；失败只记日志。"""
        mode = land_push.normalize_mode(mode)
        # 【跨端】先无条件写 state：内置数据端的 Windows 查询端靠轮询 seq 取事件，
        # 本机 off 只代表「数据端自己不弹」，不能挡住别的端读取。
        with self._land_push_lock:
            self._land_push["seq"] += 1
            self._land_push.update(payload)
            seq = self._land_push["seq"]
        where = "(%s,%s)" % (payload.get("x"), payload.get("y"))
        if mode == "off":
            return
        empty = not (payload.get("teams") or [])
        if mode == "notify":
            # 通知形态没队伍就不打扰；悬浮窗形态会明确写「无队伍或无数据」
            if empty:
                return
            title, body = land_push.format_notify(payload)
            ok = land_push.windows_notify(title, body)
            self.bus.info("点地推送", "%s 系统通知%s" % (where, "已发送" if ok else "不可用，已静默降级"))
        else:
            self.processes.start_overlay()
            self.bus.info(
                "点地推送", "%s %s，已交由侧边浮窗展示（#%d）" % (
                    where, ("共 %s 队" % payload.get("count")) if not empty else "无队伍或无数据", seq))

    def state(self) -> Dict[str, Any]:
        watch = self.screen
        target = screen_target.describe(self.cfg)
        with self._land_push_lock:
            land_state = dict(self._land_push)
        return {
            "capture": self.capture.status(),
            "processes": self.processes.status(),
            "screen": {
                "running": watch.running,
                "frames": watch.frames,
                "ocrRuns": watch.ocr_runs,
                "events": watch.events,
                "errors": watch.errors,
                "lastError": watch.last_error,
                "lastPage": watch.last_page,
                "target": target,
                "holding": watch.holding,
            },
            "vision": self.ocr_service_info(),
            "config": {
                "wsUrl": self.capture.ws_url,
                "detailMode": self.capture.detail_mode,
                "iface": self.cfg.get("capture_interface", "auto"),
                "screenRegion": self.cfg.get("screen_region", ""),
                "screenWindow": self.cfg.get("screen_window") or {},
                "screenTarget": target.get("label") or "整屏",
                "screenPollMs": int(self.cfg.get("screen_poll_ms") or 1200),
                "screenOverlay": bool(self.cfg.get("screen_overlay", True)),
                "overlayItems": list(self.cfg.get("overlay_items") or []),
                "overlayExchangeRange": str(self.cfg.get("overlay_exchange_range") or "day"),
                "publicTeamCode": str(self.cfg.get("public_team_code") or ""),
                "landPushMode": land_push.normalize_mode(self.cfg.get("land_push_mode")),
                "landPushDisplay": land_push.normalize_display(self.cfg.get("land_push_display")),
                "tokenSet": auth_token.is_logged_in(),
                "siteUser": str(self.cfg.get("site_user") or ""),
                "publicSite": PUBLIC_SITE,
            },
            "siteUrl": self.capture.ws_url.replace("ws://", "http://").replace("wss://", "https://"),
            "landPush": land_state,
            "localStore": self.local_store.stats(),
        }

    # -- 本地数据：用户可指定「存到哪里」以及「从哪里读」 -------------------
    def local_store_mark_synced(self, body: Dict[str, Any]) -> Dict[str, Any]:
        """网页端 pushLocal() 成功后回调，把本地 outbox 对应记录标为已同步。"""
        keys = [str(k) for k in (body.get("keys") or []) if k]
        n = self.local_store.mark_synced(keys)
        return {"ok": True, "marked": n, "stats": self.local_store.stats()}

    def local_store_upload_now(self) -> Dict[str, Any]:
        """面板「立即补传」：不等定时器，马上扫一次 outbox。"""
        try:
            r = self.outbox_uploader.upload_once()
        except Exception as e:
            r = {"ok": False, "message": "补传失败：%s" % e}
        return {**r, "stats": self.local_store.stats()}

    def local_store_pending(self, body: Dict[str, Any]) -> Dict[str, Any]:
        """给网页 ApiCache.pushLocal() 用的**完整**待传队列。

        面板的 /api/local-store/read 是预览接口，会把 payload_json 截到 400 字符，
        拿去 push 会发出半截 JSON；这里直接给解析后的完整对象。
        """
        try:
            limit = max(1, min(500, int(body.get("limit") or 100)))
            items = self.local_store.pending(limit)
            rows = []
            for it in items:
                try:
                    payload = json.loads(it.get("payload") or "{}")
                except Exception:
                    continue
                rows.append({
                    "clientSeq": it.get("clientSeq"),
                    "dedupKey": it.get("dedupKey"),
                    "table": it.get("table") or "battle_report_other",
                    "payload": payload,
                    "state": it.get("state") or "pending",
                })
            return {"ok": True, "rows": rows, "count": len(rows)}
        except Exception as e:
            return {"ok": False, "rows": [], "message": str(e)}

    def local_store_upload_status(self) -> Dict[str, Any]:
        return {"ok": True, "last": getattr(self.outbox_uploader, "last", {}),
                "stats": self.local_store.stats()}

    def local_store_export(self, body: Dict[str, Any]) -> Dict[str, Any]:
        """#36③ 导出本地库到本地路径（本地存全量战报，用户要能自己备份带走）。"""
        dest = os.path.expandvars(str(body.get("path") or "").strip())
        stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
        if not dest:
            dest = (self.local_store.paths() or {}).get("dir") or str(BASE_DIR)
        # 面板传来的常常是「存储目录」，不是完整文件名 —— 补一个带时间戳的名字
        if os.path.isdir(dest) or not dest.lower().endswith((".sqlite", ".sqlite3", ".db")):
            dest = os.path.join(dest, "capture_local_export_%s.sqlite" % stamp)
        r = self.local_store.export_to(os.path.abspath(dest))
        if r.get("ok"):
            self.bus.info("本地数据", "已导出到 %s" % r["path"])
        return r

    def local_store_clear(self, body: Dict[str, Any]) -> Dict[str, Any]:
        """#36③ 一键清空（必须 confirm=true 二次确认）。"""
        r = self.local_store.clear_all(bool(body.get("confirm")))
        if r.get("ok"):
            self.bus.warn("本地数据", "本地战报与队列已清空")
        return {**r, "stats": self.local_store.stats()}

    def local_store_config(self, body: Dict[str, Any]) -> Dict[str, Any]:
        if local_store is None:
            return {"ok": False, "message": "local_store.py 缺失，请先点「检查并更新」补齐",
                    "stats": self.local_store.stats()}
        keys = ("enabled", "dir", "file", "read_source", "read_file",
                "read_tables", "read_days", "raw_retention_days",
                "upload_enabled", "upload_interval")
        part = dict(self.cfg.get("local_store") or {})
        for k in keys:
            if k in body:
                part[k] = body[k]
        part = local_store.normalize(part)
        paths = local_store.resolve_paths(part)
        # 目录要能建、能写；写不进去就别改配置，免得本地库静默失效
        try:
            os.makedirs(paths["dir"], exist_ok=True)
            probe = os.path.join(paths["dir"], ".write_test")
            with open(probe, "w", encoding="utf-8") as fh:
                fh.write("ok")
            os.remove(probe)
        except Exception as e:
            return {"ok": False, "message": "目录不可写：%s" % e,
                    "stats": self.local_store.stats()}
        if part["read_source"] == "file" and part.get("read_file"):
            rp = paths["readPath"]
            if not os.path.isfile(rp):
                return {"ok": False, "message": "指定的读取文件不存在：%s" % rp,
                        "stats": self.local_store.stats()}
        self.cfg["local_store"] = part
        save_config(self.cfg)
        self.local_store.on_config_changed()
        self.bus.info("本地数据", "已保存：存到 %s；读取源 %s" %
                      (paths["writePath"], part["read_source"]))
        return {"ok": True, "message": "已保存，立即生效（无需重启数据端）",
                "stats": self.local_store.stats()}

    def local_store_read(self, body: Dict[str, Any]) -> Dict[str, Any]:
        try:
            return self.local_store.read(
                tables=body.get("tables"), days=body.get("days"),
                limit=int(body.get("limit") or 20))
        except Exception as e:
            return {"ok": False, "hint": "读取失败：%s" % e, "tables": {}}

    def local_store_repair(self) -> Dict[str, Any]:
        """旧版更新器白名单不认识新模块时，面板打开自动补齐一次。

        远程更新是「逐个下载 + 立即替换」：测试机上跑的旧 game_updater.py
        会跳过它不认识的 local_store.py，于是新版 client_app.py 起来了、
        依赖却还没到。这里按更新通道的同一个接口把文件拉下来，
        校验内容后原子替换并热加载，用户不用点两次「检查并更新」。
        """
        global local_store
        if local_store is not None:
            return {"ok": True, "message": "本地库模块已就绪", "stats": self.local_store.stats()}
        ws = str(self.cfg.get("ws_url") or PUBLIC_SITE)
        base = ws.replace("wss://", "https://").replace("ws://", "http://").rstrip("/")
        url = base + "/api/capture/update/file?name=local_store.py"
        try:
            with urllib.request.urlopen(url, timeout=8) as resp:
                data = resp.read()
            if len(data) < 1000 or b"class LocalStore" not in data:
                return {"ok": False, "message": "下载内容不是 local_store.py，已放弃",
                        "stats": self.local_store.stats()}
            target = BASE_DIR / "local_store.py"
            tmp = BASE_DIR / ("local_store.py.tmp-%d" % int(time.time()))
            tmp.write_bytes(data)
            os.replace(str(tmp), str(target))
            sys.modules.pop("local_store", None)
            mod = importlib.import_module("local_store")
            local_store = mod
            self.cfg["local_store"] = dict(mod.DEFAULT_LOCAL_STORE)
            save_config(self.cfg)
            self.local_store = mod.get_store(self.cfg, self.bus)
            self.bus.info("本地数据", "已自动补齐 local_store.py，本地库即时启用")
            return {"ok": True, "message": "已补齐 local_store.py，无需重启",
                    "stats": self.local_store.stats()}
        except Exception as e:
            return {"ok": False, "message": "自动补齐失败，请手动点一次「检查并更新」：%s" % e,
                    "stats": self.local_store.stats()}

    def local_store_pick_dir(self) -> Dict[str, Any]:
        """弹出系统目录选择框；无桌面环境时前端提示手填路径。"""
        try:
            import tkinter as tk
            from tkinter import filedialog
            root = tk.Tk()
            root.withdraw()
            try:
                root.attributes("-topmost", True)
            except Exception:
                pass
            picked = filedialog.askdirectory(title="选择本地数据存储目录")
            root.destroy()
            if picked:
                return {"ok": True, "dir": picked}
            return {"ok": False, "hint": "已取消选择"}
        except Exception as e:
            return {"ok": False, "hint": "无法打开目录选择框，请手动填写路径：%s" % e}

    def local_store_open_dir(self) -> Dict[str, Any]:
        p = self.local_store.paths()["dir"]
        try:
            os.makedirs(p, exist_ok=True)
            if os.name == "nt":
                os.startfile(p)  # noqa: S606
            else:
                subprocess.Popen(["xdg-open", p])
            return {"ok": True, "dir": p}
        except Exception as e:
            return {"ok": False, "hint": "打不开目录：%s" % e, "dir": p}

    # -- 【#85】悬浮窗展示项 -------------------------------------------------
    def overlay_config(self) -> Dict[str, Any]:
        """本机配置 + 站点权限（站点返回各项 allowed / 数据源 / 时间范围）。"""
        local = {
            "items": [x for x in (self.cfg.get("overlay_items") or []) if x in OVERLAY_ITEM_IDS],
            "exchangeRange": str(self.cfg.get("overlay_exchange_range") or "day"),
            "screenOverlay": bool(self.cfg.get("screen_overlay", True)),
            "publicTeamCode": str(self.cfg.get("public_team_code") or ""),
        }
        site = self.overlay_site_config()
        return {"ok": True, "local": local, "site": site, "account": self.account_features()}

    def account_features(self) -> Dict[str, Any]:
        """【v0.9】站点账号类型 / 成员可见入口 / 同盟唯一ID；未登录或断网时返回空对象。"""
        try:
            from client import http_base
            import auth_token
            base = http_base(self.capture.ws_url).rstrip("/")
            url = base + "/api/platform/client/features"
            h = auth_token.auth_header({"Accept": "application/json"})
            if _site_request is None:
                req = urllib.request.Request(url, headers=dict(h, **BROWSER_UA))
                with urllib.request.urlopen(req, timeout=45) as r:
                    data = json.loads(r.read().decode("utf-8"))
            else:
                rr = _site_request(url, headers=h, timeout=45)
                if not rr.get("ok"):
                    return {"error": rr.get("error") or "能力视图获取失败"}
                data = rr.get("data")
            if isinstance(data, dict):
                return data
        except Exception as e:
            return {"error": str(e)}
        return {}

    def site_bridge(self) -> Dict[str, Any]:
        """【v0.9.x 实时指挥】给本机面板提供站点基址与登录 token，用于建立指挥 WS 通道。
        只监听 127.0.0.1，token 本来就在会话文件里，不额外扩大暴露面。"""
        from client import http_base
        return {"ok": True, "base": http_base(self.capture.ws_url).rstrip("/"),
                "token": auth_token.get_token(force=True), "clientType": "capture"}

    def site_proxy(self, path: str, method: str, body: Any) -> Dict[str, Any]:
        """【v0.9.x 实时指挥】本机面板 → 站点指挥接口转发（自动带 Bearer token）。
        严格白名单：只允许 /api/platform/v1/ 与 /api/platform/client/ 下的只读/业务接口。"""
        from client import http_base
        p = str(path or "")
        # 【2026-11-18】公开队伍查询免登录，必须放行 /public/*；org/lookup、org/join 仍走 client 前缀带 token
        if not (p.startswith("/api/platform/v1/") or p.startswith("/api/platform/client/")
                or p.startswith("/api/platform/public/")
                or p.startswith("/api/platform/channel/")):
            return {"ok": False, "status": 400, "error": "不在允许的接口范围内"}
        m = str(method or "GET").upper()
        if m not in ("GET", "POST", "PUT", "DELETE"):
            return {"ok": False, "status": 400, "error": "不支持的请求方法"}
        base = http_base(self.capture.ws_url).rstrip("/")
        data = None
        # 统一请求层：浏览器 UA + 45s 超时 + 429 退避重试 + 降级文案
        headers = auth_token.auth_header({"Accept": "application/json"})
        headers["X-Client-Type"] = "capture"
        headers["X-Client-Version"] = "1.4.0"
        payload_body = None if m == "GET" else (body if isinstance(body, dict) else {})
        if _site_request is None:
            data = None
            if payload_body is not None:
                data = json.dumps(payload_body, ensure_ascii=False).encode("utf-8")
                headers["Content-Type"] = "application/json"
            req = urllib.request.Request(base + p, data=data, method=m,
                                         headers=dict(headers, **BROWSER_UA))
            try:
                with urllib.request.urlopen(req, timeout=45) as r:
                    raw = r.read().decode("utf-8")
                    try: payload = json.loads(raw)
                    except Exception: payload = {"raw": raw[:500]}
                    return {"ok": True, "status": r.status, "data": payload}
            except urllib.error.HTTPError as e:
                try: payload = json.loads(e.read().decode("utf-8"))
                except Exception: payload = {}
                return {"ok": False, "status": e.code,
                        "error": (payload.get("error") if isinstance(payload, dict) else "") or ("HTTP %s" % e.code), "data": payload}
            except Exception as e:
                return {"ok": False, "status": 0, "error": str(e)}
        rr = _site_request(base + p, method=m, body=payload_body, headers=headers, timeout=45)
        out = {"ok": bool(rr.get("ok")), "status": rr.get("status") or 0,
               "data": rr.get("data"), "error": rr.get("error") or ""}
        if rr.get("retryAfter"):
            out["retryAfter"] = rr["retryAfter"]
        return out

    def overlay_site_config(self) -> Dict[str, Any]:
        """向站点取当前账号的悬浮窗权限；失败时降级为「仅本地、指挥命令强制开」。"""
        try:
            from client import http_base
            import auth_token
            base = http_base(self.capture.ws_url).rstrip("/")
            url = base + "/api/platform/overlay/config"
            h = auth_token.auth_header({"Accept": "application/json"})
            if _site_request is None:
                req = urllib.request.Request(url, headers=dict(h, **BROWSER_UA))
                with urllib.request.urlopen(req, timeout=45) as r:
                    data = json.loads(r.read().decode("utf-8"))
            else:
                rr = _site_request(url, headers=h, timeout=45)
                if not rr.get("ok"):
                    return {"error": rr.get("error") or "悬浮窗权限获取失败",
                            "tier": 0, "dataSource": "local", "items": []}
                data = rr.get("data")
            if isinstance(data, dict):
                return data
        except Exception as e:
            return {"error": str(e), "tier": 0, "dataSource": "local", "items": []}
        return {"tier": 0, "dataSource": "local", "items": []}

    def set_overlay_config(self, body: Dict[str, Any]) -> Dict[str, Any]:
        items = body.get("items")
        changed = []
        if isinstance(items, list):
            keep = []
            for x in items:
                if x in OVERLAY_ITEM_IDS and x not in keep:
                    keep.append(x)
            if "commandOrders" not in keep:  # 指挥命令强制开启，不允许取消
                keep.append("commandOrders")
            self.cfg["overlay_items"] = keep
            changed.append("展示项 %d 个" % len(keep))
        rng = str(body.get("exchangeRange") or "").strip()
        if rng in OVERLAY_EXCHANGE_RANGES and rng != self.cfg.get("overlay_exchange_range"):
            self.cfg["overlay_exchange_range"] = rng
            changed.append("交换比范围 %s" % rng)
        # 同盟号格式：区号-四位字母（X6795-LTSC）；容忍小写、全角横线、漏写横线
        code = str(body.get("publicTeamCode") or "").strip().upper()
        for _a in ("\uFF0D", "\u2014", "\u2013", "_"):
            code = code.replace(_a, "-")
        for _a in (" ", "\u00a0", "\t"):
            code = code.replace(_a, "")
        while "--" in code:
            code = code.replace("--", "-")
        code = code.strip("-")
        if code and "-" not in code and 5 <= len(code) <= 12 and code[-4:].isalpha():
            code = code[:-4] + "-" + code[-4:]
        if code != str(self.cfg.get("public_team_code") or ""):
            self.cfg["public_team_code"] = code
            changed.append("公开查询同盟号 " + (code or "已清空"))
        if changed:
            save_config(self.cfg)
            self.bus.info("悬浮窗", "已更新：" + "、".join(changed))
        return {"ok": True, **self.overlay_config(),
                "message": ("已保存：" + "、".join(changed)) if changed else "设置未改动"}

    def set_screen_config(self, body: Dict[str, Any]) -> Dict[str, Any]:
        changed = []
        current_region = str(self.cfg.get("screen_region") or "").strip()
        if body.get("target") == "full":
            self.cfg["screen_region"] = ""
            self.cfg["screen_window"] = {}
            changed.append("整屏")
            self.screen.invalidate()
        elif "region" in body:
            region = str(body.get("region") or "").strip()
            if region != current_region:
                self.cfg["screen_region"] = region
                if region:
                    self.cfg["screen_window"] = {}
                    changed.append("区域 %s" % region)
                else:
                    changed.append("整屏")
                self.screen.invalidate()
        if "pollMs" in body:
            try:
                self.cfg["screen_poll_ms"] = min(max(int(body.get("pollMs")), 400), 20000)
                changed.append("间隔 %sms" % self.cfg["screen_poll_ms"])
            except (TypeError, ValueError):
                pass
        if "overlay" in body:
            want = bool(body.get("overlay"))
            if want != bool(self.cfg.get("screen_overlay", True)):
                self.cfg["screen_overlay"] = want
                changed.append("侧边浮窗 %s" % ("开" if want else "关"))
                if want:
                    self.processes.start_overlay()
                else:
                    self.processes.stop("侧边浮窗")
        if changed:
            save_config(self.cfg)
            self.bus.info("屏幕识别", "已更新：" + "、".join(changed))
        target = screen_target.describe(self.cfg)
        return {"ok": True, "region": self.cfg.get("screen_region", ""),
                "target": target,
                "pollMs": int(self.cfg.get("screen_poll_ms") or 1200),
                "overlay": bool(self.cfg.get("screen_overlay", True)),
                "message": ("已保存：" + "、".join(changed)) if changed else "设置未改动"}

    def set_screen_window(self, body: Dict[str, Any]) -> Dict[str, Any]:
        title = str(body.get("title") or "").strip()
        if not title:
            return {"ok": False, "message": "窗口标题为空"}
        process = str(body.get("process") or "").strip()
        self.cfg["screen_window"] = {"title": title, "process": process}
        self.cfg["screen_region"] = ""
        save_config(self.cfg)
        self.screen.invalidate()
        target = screen_target.describe(self.cfg)
        label = target.get("label") or title
        self.bus.info("屏幕识别", "识别目标：%s" % label)
        return {"ok": True, "target": target,
                "message": ("已切换：" + label) if not target.get("error")
                           else ("已保存，但%s" % target.get("error"))}

    def pick_screen_region(self) -> Dict[str, Any]:
        was_running = self.screen.running
        self.screen.hold()
        try:
            result = screen_target.pick_region()
        finally:
            self.screen.release()
        if not result.get("ok"):
            message = "已取消框选" if result.get("cancel") else (result.get("error") or "框选失败")
            return {"ok": False, "cancel": bool(result.get("cancel")), "message": message}
        region = result.get("region") or []
        if len(region) != 4 or int(region[2]) <= 0 or int(region[3]) <= 0:
            return {"ok": False, "message": "框选区域无效"}
        text = "%d,%d,%d,%d" % tuple(int(v) for v in region)
        self.cfg["screen_region"] = text
        self.cfg["screen_window"] = {}
        save_config(self.cfg)
        self.screen.invalidate()
        self.bus.info("屏幕识别", "识别目标：区域 %s%s" % (text, "" if was_running else "（识别未运行）"))
        return {"ok": True, "region": text, "target": screen_target.describe(self.cfg),
                "message": "已设置识别区域 %s" % text}

    def set_detail(self, enabled: bool = True) -> None:
        """详细战报开关已废弃：现在恒定开启，攻城考勤同时采集。

        保留这个方法是给旧配置 / 旧接口调用兜底，传什么值都不会关掉明细。
        """
        if not self.capture.detail_mode:
            self.bus.info("设置", "详细战报已固定开启：完整战报与攻城考勤同时采集")
        self.capture.detail_mode = True
        if self.cfg.get("detail_mode") is not True:
            self.cfg["detail_mode"] = True
            save_config(self.cfg)

    def set_ws(self, url: str) -> str:
        raw = (url or "").strip()
        if not raw:
            # 清空就回到官方站点，别让人卡在一个连不上的空地址上
            raw = PUBLIC_SITE
        self.capture.ws_url = normalize_ws_url(raw)
        self.capture.active_url = ""
        self.cfg["ws_url"] = self.capture.ws_url
        save_config(self.cfg)
        self.capture.reconnect_now()
        self.bus.info("设置", "站点地址已更新为 %s，正在重连" % self.capture.ws_url)
        return self.capture.ws_url

    # -- 站点登录 / 连通性自检 -------------------------------------------

    def site_login(self, username: str, password: str, mode: str = "id-password") -> Dict[str, Any]:
        """用账号密码登录站点，把拿到的 token 写进 config.json。

        数据端没有登录界面，但也得带上凭证：站点 WS 握手会校验 token，
        没有或者无效一律 401。本机跑时能用 session.json 里网页留下的 token，
        换到线上域名后那个 token 在新库里不存在，所以必须登录一次。
        """
        from client import http_base
        base = http_base(self.capture.ws_url).rstrip("/")
        if not username or not password:
            return {"ok": False, "message": "请填写账号和密码"}
        # 【2026-11-21】三种登录方式：站内ID密码 / 邮箱密码 / 邮箱验证码
        payload = {"mode": mode if mode in ("id-password", "email-password", "email-code") else "id-password"}
        if payload["mode"].startswith("email"):
            payload["email"] = username
        else:
            payload["account"] = username
        if payload["mode"] == "email-code":
            payload["emailCode"] = password
        else:
            payload["password"] = password
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            base + "/api/platform/auth/login", data=body, method="POST",
            headers={"Content-Type": "application/json", **BROWSER_UA})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                data = json.loads(r.read().decode("utf-8", "ignore"))
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "ignore")[:2000]
            except Exception:
                pass
            if e.code == 401:
                # 【2026-11-24】站点现在会区分「没找到账号」和「密码不对」，并把自救办法放在
                # hint 里。原来这里一律显示「账号或密码不对」，用户不知道自己错在哪一环。
                j = {}
                try:
                    j = json.loads(detail)
                except Exception:
                    j = {}
                err = str(j.get("error") or "账号或密码不对")
                hint = str(j.get("hint") or "").strip()
                return {"ok": False, "message": err + ("：" + hint if hint else "")}
            return {"ok": False, "message": "站点返回 HTTP %s %s" % (e.code, detail)}
        except urllib.error.URLError as e:
            return {"ok": False, "message": "连不上站点：%s" % (e.reason or e)}
        except Exception as e:
            return {"ok": False, "message": "登录失败：%s" % e}

        token = str(data.get("token") or "").strip()
        if not token:
            return {"ok": False, "message": "站点没有返回登录凭证，可能账号被禁用"}
        # 【2026-11-28 安全加固】凭证只进用户目录 session.json（auth_token.set_token），
        # 绝不写进文件夹里的 config.json：数据端文件夹会被整份拷贝分发，
        # config 带上 token 就等于把登录凭证一起送出去（11-28 拷贝版顶名上报事故）。
        self.cfg.pop("api_token", None)
        who = ((data.get("user") or {}).get("username") or username)
        self.cfg["site_user"] = who
        save_config(self.cfg)
        auth_token.set_token(token)
        auth_token.reload()
        # 让连接循环马上用新凭证重连，不用等退避
        self.capture.reconnect_now()
        self.bus.info("设置", "已登录站点 %s（账号 %s），凭证保存在本机用户目录，不随文件夹拷贝" % (base, who))
        return {"ok": True, "user": who, "base": base}

    def site_send_code(self, email: str) -> Dict[str, Any]:
        """发「登录验证码」到注册邮箱（数据端登录用）。"""
        from client import http_base
        base = http_base(self.capture.ws_url).rstrip("/")
        email = (email or "").strip()
        if "@" not in email:
            return {"ok": False, "message": "请填写正确的邮箱"}
        body = json.dumps({"email": email, "purpose": "login"}, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            base + "/api/platform/auth/email-code", data=body, method="POST",
            headers={"Content-Type": "application/json", **BROWSER_UA})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                data = json.loads(r.read().decode("utf-8", "ignore"))
            return {"ok": True, "ttl": data.get("ttl") or 600}
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = json.loads(e.read().decode("utf-8", "ignore")).get("error") or ""
            except Exception:
                pass
            return {"ok": False, "message": detail or ("站点返回 HTTP %s" % e.code)}
        except Exception as e:
            return {"ok": False, "message": "发送失败：%s" % e}

    def site_probe(self) -> Dict[str, Any]:
        """自检当前地址能不能连：HTTP 健康检查 + 逐个候选握手，给一句人话结论。

        公网站点 wss / ws 两种都试一遍，界面上直接告诉用户「用哪个连上的」，
        而不是丢一个原始异常让他猜。
        """
        from client import http_base
        base = http_base(self.capture.ws_url).rstrip("/")
        out: Dict[str, Any] = {"base": base, "wsUrl": self.capture.ws_url}

        try:
            req = urllib.request.Request(base + "/api/health", headers=dict(BROWSER_UA))
            with urllib.request.urlopen(req, timeout=12) as r:
                out["http"] = r.status
                out["httpNote"] = "站点在线"
        except urllib.error.HTTPError as e:
            out["http"] = e.code
            out["httpNote"] = "站点返回 HTTP %s" % e.code
        except Exception as e:
            out["http"] = 0
            out["httpNote"] = "连不上：%s" % e

        out["tokenSet"] = auth_token.is_logged_in()
        out["ws"] = self._probe_ws()

        if not out["ws"].get("ok"):
            if not out.get("http"):
                out["conclusion"] = "地址不通：%s（检查域名拼写，或换一个站点地址）" % out["httpNote"]
            elif not out["tokenSet"]:
                out["conclusion"] = "站点能访问，但本机没有登录凭证，请先填账号密码登录站点"
            elif "401" in str(out["ws"].get("note", "")):
                out["conclusion"] = "凭证无效或已过期（站点已开启登录校验），请重新登录站点"
            else:
                out["conclusion"] = "WebSocket 握手失败：%s" % out["ws"].get("note")
            hint = app_hint_for_probe(out)
            if hint:
                out["hint"] = hint
        else:
            out["conclusion"] = "连接正常（%s）：可以开始获取数据" % out["ws"].get("url", self.capture.ws_url)
        return out

    def _probe_ws(self) -> Dict[str, Any]:
        """在后台线程逐个候选握手（HTTP 处理线程里没有 asyncio 循环）。"""
        import auth_token
        cands = ws_candidates(self.capture.ws_url)
        out: Dict[str, Any] = {}
        notes: List[str] = []

        async def go():
            for url in cands:
                try:
                    async with ws_connect_cm(auth_token.ws_url_with_token(url),
                                             open_timeout=12, ping_interval=None) as ws:
                        try:
                            await ws.send(json.dumps({"type": "hello", "clientId": "probe"},
                                                     ensure_ascii=False))
                        except Exception:
                            pass
                        out.update({"ok": True, "note": "握手成功", "url": url})
                        return
                except Exception as e:
                    msg = str(e)
                    if "401" in msg:
                        msg = "站点拒绝：HTTP 401（没登录或凭证过期）"
                    notes.append("%s → %s" % (url, msg[:120]))
            out.update({"ok": False, "note": "；".join(notes) or "没有可用地址"})

        def runner():
            try:
                asyncio.run(go())
            except Exception as e:
                out.update({"ok": False, "note": str(e)})

        t = threading.Thread(target=runner, daemon=True)
        t.start()
        t.join(18)
        if not out:
            return {"ok": False, "note": "握手超时（18 秒）"}
        return out


# ---------------------------------------------------------------------------
# HTTP 服务
# ---------------------------------------------------------------------------

def make_handler(app: App):
    class Handler(BaseHTTPRequestHandler):
        server_version = "AllianceOpsClient/2.0"

        def log_message(self, fmt: str, *args: Any) -> None:
            pass  # 访问日志没有价值，不往运行日志里刷

        # -- 工具 -----------------------------------------------------------

        def _cors(self) -> None:
            """允许网页端跨源调用本机接口。

            联合指挥的「前往坐标」有两条路：
              1) 站点服务端把 command.goto 推给数据端（跨机的主路）
              2) 网页端直接调本机 3999（同一台电脑上的成员，最快最准）
            第 2 条要跨源，浏览器会先发 OPTIONS 预检，所以这里得回 CORS 头。
            """
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            self.send_header("Access-Control-Max-Age", "600")

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def _json(self, data: Any, code: int = 200) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self._cors()
            self.end_headers()
            self.wfile.write(body)

        def _body(self) -> Dict[str, Any]:
            try:
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b"{}"
                data = json.loads(raw.decode("utf-8") or "{}")
                return data if isinstance(data, dict) else {}
            except Exception:
                return {}

        # -- 路由 -----------------------------------------------------------

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            if path in ("/", "/index.html"):
                return self._file(UI_DIR / "index.html")
            if path in ("/favicon.ico", "/app.ico"):
                # 窗口图标：任务栏 / 标题栏都用它，别再显示浏览器的网页图标
                ico = BASE_DIR / "app.ico"
                if ico.exists():
                    return self._file(ico)
                return self._json({"error": "not found"}, 404)
            if path == "/api/state":
                return self._json(app.state())
            if path == "/api/logs":
                return self._json({"lines": app.bus.snapshot()})
            if path == "/api/logs/stream":
                return self._sse()
            if path == "/api/screen":
                return self._json(app.screen.snapshot())
            if path == "/api/overlay/config":
                return self._json(app.overlay_config())
            if path == "/api/site/bridge":
                return self._json(app.site_bridge())
            if path == "/api/overlay/site-config":
                return self._json(app.overlay_site_config())
            if path == "/api/screen/windows":
                return self._json({"ok": True, "windows": screen_target.list_windows()})
            if path == "/api/nav/status":
                return self._json(app.nav_status())
            if path == "/api/local-store/stats":
                return self._json(app.local_store.stats())
            if path == "/api/local-store/upload-status":
                return self._json(app.local_store_upload_status())
            if path.startswith("/ui/"):
                return self._file(UI_DIR / path[4:])
            return self._json({"error": "not found"}, 404)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path
            body = self._body()
            if path == "/api/capture/start":
                app.capture.start()
                return self._json({"ok": True})
            if path == "/api/capture/stop":
                app.capture.stop()
                return self._json({"ok": True})
            if path == "/api/detail":
                app.set_detail(bool(body.get("enabled")))
                return self._json({"ok": True, "detailMode": app.capture.detail_mode})
            if path == "/api/config":
                if body.get("wsUrl"):
                    app.set_ws(str(body["wsUrl"]))
                return self._json({"ok": True, "wsUrl": app.capture.ws_url})
            if path == "/api/site/proxy":
                return self._json(app.site_proxy(
                    str(body.get("path") or ""), str(body.get("method") or "GET"), body.get("body")))
            if path == "/api/site/login":
                return self._json(app.site_login(
                    str(body.get("username") or "").strip(),
                    str(body.get("password") or "")))
            if path == "/api/site/logout":
                app.cfg["api_token"] = ""
                app.cfg["site_user"] = ""
                save_config(app.cfg)
                auth_token.set_token("")   # 【2026-11-28】session.json 里的 token 一并清掉
                auth_token.reload()
                app.capture.reconnect_now()
                app.bus.info("设置", "已清除站点登录凭证")
                return self._json({"ok": True})
            if path == "/api/site/probe":
                return self._json(app.site_probe())
            if path == "/api/update/check":
                return self._json(app.update_check())
            if path == "/api/update/apply":
                return self._json(app.update_apply())
            if path == "/api/update/health":
                return self._json(app.update_health(bool(body.get("ok")),
                                                    str(body.get("reason") or "")))
            if path == "/api/update/rollback":
                return self._json(app.update_rollback())
            if path == "/api/site/reconnect":
                app.capture.reconnect_now()
                return self._json({"ok": True, "wsUrl": app.capture.ws_url})
            if path == "/api/screen/start":
                if not app.capture.connected:
                    app.bus.warn("屏幕识别", "站点还没连上：识别结果会先排队，连上后自动补报")
                result = app.screen.start()
                if result.get("ok"):
                    app.autostart_overlay()
                return self._json(result)
            if path == "/api/screen/stop":
                result = app.screen.stop()
                app.processes.stop("侧边浮窗")
                return self._json(result)
            if path == "/api/local-store/config":
                return self._json(app.local_store_config(body))
            if path == "/api/local-store/read":
                return self._json(app.local_store_read(body))
            if path == "/api/local-store/repair":
                return self._json(app.local_store_repair())
            if path == "/api/local-store/pick-dir":
                return self._json(app.local_store_pick_dir())
            if path == "/api/local-store/open-dir":
                return self._json(app.local_store_open_dir())
            if path == "/api/local-store/mark-synced":
                return self._json(app.local_store_mark_synced(body))
            if path == "/api/local-store/pending":
                return self._json(app.local_store_pending(body))
            if path == "/api/local-store/upload-now":
                return self._json(app.local_store_upload_now())
            if path == "/api/local-store/export":
                return self._json(app.local_store_export(body))
            if path == "/api/local-store/clear":
                return self._json(app.local_store_clear(body))
            if path == "/api/screen/config":
                return self._json(app.set_screen_config(body))
            if path == "/api/overlay/config":
                return self._json(app.set_overlay_config(body))
            if path == "/api/screen/window":
                return self._json(app.set_screen_window(body))
            if path == "/api/screen/pick-region":
                return self._json(app.pick_screen_region())
            if path == "/api/screen/test":
                return self._json(app.screen.capture_once())
            if path == "/api/ocr/service-info":
                return self._json(app.ocr_service_info())
            if path == "/api/ocr/install":
                return self._json(app.install_ocr_service())
            if path == "/api/nav/goto":
                return self._json(app.nav_goto(body.get("x"), body.get("y")))
            if path == "/api/process":
                name = str(body.get("name") or "")
                action = str(body.get("action") or "")
                if name == "site":
                    result = app.processes.start_site() if action == "start" else app.processes.stop("网页服务")
                elif name == "legacy":
                    result = app.processes.start_legacy() if action == "start" else app.processes.stop("旧版数据获取")
                elif name == "ocr":
                    result = app.processes.start_ocr() if action == "start" else app.processes.stop("识别服务")
                elif name == "overlay":
                    result = app.processes.start_overlay() if action == "start" else app.processes.stop("侧边浮窗")
                else:
                    result = {"ok": False, "message": "未知进程"}
                return self._json(result)
            if path == "/api/open-site":
                target = app.capture.ws_url.replace("ws://", "http://").replace("wss://", "https://")
                webbrowser.open(target)
                return self._json({"ok": True, "url": target})
            if path == "/api/logs/clear":
                app.bus.clear()
                return self._json({"ok": True})
            if path == "/api/ui/show":
                # 再双击一次图标：把已经开着的窗口提到前面，不再开第二个
                app.ui_show_request = int(getattr(app, "ui_show_request", 0)) + 1
                return self._json({"ok": True})
            return self._json({"error": "not found"}, 404)

        # -- 文件 / SSE -----------------------------------------------------

        def _file(self, path: Path) -> None:
            try:
                if not path.exists() or not path.is_file():
                    return self._json({"error": "not found"}, 404)
                data = path.read_bytes()
            except Exception as exc:
                return self._json({"error": str(exc)}, 500)
            ctype = mimetypes.guess_type(str(path))[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _sse(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            q = app.bus.subscribe()
            try:
                for entry in app.bus.snapshot()[-400:]:
                    self.wfile.write(("data: " + json.dumps(entry, ensure_ascii=False) + "\n\n").encode("utf-8"))
                self.wfile.flush()
                while True:
                    try:
                        entry = q.get(timeout=15)
                        payload = "data: " + json.dumps(entry, ensure_ascii=False) + "\n\n"
                    except queue.Empty:
                        payload = ": ping\n\n"
                    self.wfile.write(payload.encode("utf-8"))
                    self.wfile.flush()
            except Exception:
                pass
            finally:
                app.bus.unsubscribe(q)

    return Handler


WINDOW_TITLE = "联合指挥系统 · 数据端"
WINDOW_MARK = BASE_DIR / ".ui_window.json"


def _pid_alive(pid: int) -> bool:
    if not pid:
        return False
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "PID eq %d" % int(pid), "/NH"],
            capture_output=True, timeout=6,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return str(pid) in (out.stdout or b"").decode("utf-8", "ignore")
    except Exception:
        return False


def window_already_open() -> bool:
    """同一个界面窗口只开一个：用户双击第二次时把它顶到前面，不再开新窗口。"""
    try:
        data = json.loads(WINDOW_MARK.read_text(encoding="utf-8"))
    except Exception:
        return False
    return _pid_alive(int(data.get("pid") or 0))


def _mark_window(pid: int, kind: str) -> None:
    try:
        WINDOW_MARK.write_text(json.dumps({"pid": pid, "kind": kind, "at": time.time()}),
                               encoding="utf-8")
    except Exception:
        pass


# 常见 Chromium 内核浏览器（都支持 --app= 独立窗口，没有地址栏和标签栏）
_CHROMIUM_HINTS = [
    r"Microsoft\Edge\Application\msedge.exe",
    r"Google\Chrome\Application\chrome.exe",
    r"BraveSoftware\Brave-Browser\Application\brave.exe",
    r"JiSu\Application\JiSu.exe",                       # 360 极速（主入口，chrome_proxy 起不来）
    r"360Chrome\Chrome\Application\360chrome.exe",      # 360 安全浏览器
    r"360se6\Application\360se.exe",
    r"Tencent\QQBrowser\QQBrowser.exe",
    r"Maxthon\Application\Maxthon.exe",
    r"SogouExplorer\SogouExplorer.exe",
    r"Vivaldi\Application\vivaldi.exe",
]
_CHROMIUM_ROOTS = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "APPDATA", "ProgramW6432"]


def chromium_candidates() -> List[str]:
    """找本机可用的 Chromium 内核浏览器。

    2026-11-19：以前只认 Edge / Chrome 的标准安装路径。用户机器上装的是
    「极速浏览器」（360 内核，装在 %LOCALAPPDATA%/JiSu），一个都没命中，
    于是退回 webbrowser.open() —— 界面就开到默认浏览器标签页里去了，
    看着就像「数据端变成了一个网页」。现在把国内常见内核浏览器、
    带版本号的安装目录、注册表里的默认浏览器全都捞一遍。
    """
    found: List[str] = []

    def add(p: Any) -> None:
        try:
            p = str(p or "")
            if p and Path(p).exists() and p not in found:
                found.append(p)
        except Exception:
            pass

    for name in ("msedge", "chrome", "chrome_proxy"):
        add(shutil.which(name))

    for root in _CHROMIUM_ROOTS:
        base = os.environ.get(root)
        if not base:
            continue
        for hint in _CHROMIUM_HINTS:
            add(os.path.join(base, hint))

    # 带版本号的目录（360 极速 / QQ 浏览器 / Edge 便携版都是这种结构）
    for root in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        base = os.environ.get(root)
        if not base:
            continue
        for pattern in ("JiSu/Application/*/chrome-ysk-00*-64.exe",
                        "JiSu/Application/*/JiSu.exe",
                        "360Chrome/Chrome/Application/*/360chrome.exe",
                        "Microsoft/Edge/Application/*/msedge.exe",
                        "Google/Chrome/Application/*/chrome.exe"):
            try:
                for hit in sorted(Path(base).glob(pattern), reverse=True):
                    add(hit)
            except Exception:
                continue

    # 注册表：StartMenuInternet 里登记过的浏览器
    try:
        import winreg  # type: ignore
        keys = [r"SOFTWARE\Clients\StartMenuInternet",
                r"SOFTWARE\WOW6432Node\Clients\StartMenuInternet"]
        for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
            for k in keys:
                try:
                    with winreg.OpenKey(hive, k) as root_key:
                        for i in range(winreg.QueryInfoKey(root_key)[0]):
                            name = winreg.EnumKey(root_key, i)
                            try:
                                with winreg.OpenKey(
                                        root_key, name + r"\shell\open\command") as cmd_key:
                                    cmd = str(winreg.QueryValueEx(cmd_key, "")[0] or "")
                            except Exception:
                                continue
                            m = re.search(r'"([^"]+\.exe)"', cmd) or re.search(r"(\S+\.exe)", cmd)
                            if m:
                                add(m.group(1))
                except Exception:
                    continue
    except Exception:
        pass

    return found


def _native_broken(flag: Optional[int] = None) -> bool:
    """WebView2 这台机器起不来就记一笔，7 天内直接走浏览器应用窗口，不再每次干等。

    2026-11-19：本机 WebView2 初始化会返回 E_ABORT（0x80004004），
    pywebview 又是静默失败，于是「装完打不开」。记下失败机器，后续启动免等待。
    """
    mark = BASE_DIR / ".ui_native_bad"
    if flag is None:
        try:
            return (time.time() - mark.stat().st_mtime) < 7 * 86400
        except Exception:
            return False
    if flag:
        try:
            mark.write_text(str(int(time.time())), encoding="utf-8")
        except Exception:
            pass
    else:
        try:
            mark.unlink()
        except Exception:
            pass
    return bool(flag)


def _spawn_native_window(url: str) -> bool:
    """用 WebView2 原生窗口显示界面（首选）。

    单独开一个进程：pywebview 在 WebView2 起不来时是「静默不动」，
    同进程里试错用户只会看到点了没反应。子进程没把页面加载起来会退 3，
    这里必须等它稳定存活几秒才算成功，否则立刻落到「浏览器应用窗口」。
    """
    if _native_broken():
        return False
    py = Path(sys.executable)
    exe = py.with_name("pythonw.exe")
    if not exe.exists():
        exe = py
    script = BASE_DIR / "ui_window.py"
    if not script.exists():
        return False
    try:
        proc = subprocess.Popen([str(exe), str(script), "--url", url, "--title", WINDOW_TITLE],
                                cwd=str(BASE_DIR), close_fds=True)
    except Exception:
        _native_broken(1)
        return False
    # 失败时子进程 1~10 秒内就会退出（2=环境不支持 / 3=页面没加载出来）；
    # 真开起来的窗口会一直活着，所以「活过 9 秒」就算成功。
    for _ in range(36):
        time.sleep(0.25)
        code = proc.poll()
        if code is None:
            continue
        if code != 0:
            _native_broken(1)
        return False
    _mark_window(proc.pid, "native")
    _native_broken(0)
    return True


def _visible_windows() -> set:
    """当前可见窗口集合（hwnd, 窗口类名），用来判断「应用窗口到底有没有起来」。"""
    out = set()
    try:
        import ctypes
        u = ctypes.windll.user32

        @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
        def _cb(hwnd, _lp):
            try:
                if u.IsWindowVisible(hwnd):
                    title = ctypes.create_unicode_buffer(300)
                    u.GetWindowTextW(hwnd, title, 300)
                    if title.value.strip():
                        cls = ctypes.create_unicode_buffer(128)
                        u.GetClassNameW(hwnd, cls, 128)
                        out.add((int(hwnd), cls.value))
            except Exception:
                pass
            return True

        u.EnumWindows(_cb, None)
    except Exception:
        pass
    return out


def _wait_browser_window(before: set, timeout: float) -> bool:
    """等一个新的 Chromium 窗口出现。只看窗口类，不信 Popen 的返回值——
    chrome_proxy.exe 这类入口会「起个头就退出」，骗过 poll()。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        for _hwnd, cls in _visible_windows() - before:
            if "Chrome_WidgetWin" in cls:
                return True
        time.sleep(0.3)
    return False


def _spawn_chromium_window(url: str) -> bool:
    """用本机 Chromium 内核浏览器开应用窗口（无地址栏、无标签栏，独立任务栏图标）。"""
    before = _visible_windows()
    for exe in chromium_candidates():
        try:
            proc = subprocess.Popen([exe,
                                     "--app=" + url,
                                     "--window-size=1360,900",
                                     "--window-position=120,80",
                                     "--no-first-run",
                                     "--no-default-browser-check",
                                     "--user-data-dir=" + str(BASE_DIR / ".ui_chrome")],
                                    close_fds=True)
        except Exception:
            continue
        if _wait_browser_window(before, 9.0):
            _mark_window(proc.pid, "app")
            return True
        try:
            proc.terminate()
        except Exception:
            pass
    return False


def open_ui(url: str, mode: str = "", force: bool = False) -> str:
    """打开数据端界面，永远是一个独立窗口，不再开浏览器标签页。

    顺序：本机 Chromium 应用窗口 → WebView2 原生窗口 → 默认浏览器（最后兜底）。
    内核浏览器的 --app 窗口是「无地址栏、无标签页」的独立窗口，秒开；
    本机实测 WebView2 会返回 E_ABORT 起不来，所以放在第二位，
    只有一点内核浏览器都没有的机器才用它。
    mode 可用 config.json 的 "ui_window" 指定：app / native / browser / auto。
    """
    mode = str(mode or "auto").lower()
    if not force and window_already_open():
        return "exists"

    if mode in ("auto", "app"):
        if _spawn_chromium_window(url):
            return "app"
    if mode in ("auto", "app", "native"):
        if _spawn_native_window(url):
            return "native"
    # 兜底：没有内核浏览器、WebView2 也起不来的老机器
    webbrowser.open(url)
    return "browser"


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------

def _ask_show(port: int) -> bool:
    """让已在运行的那个实例把窗口带到最前面（再双击图标时用）。"""
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2.0)
        conn.request("POST", "/api/ui/show", body=b"{}",
                     headers={"Content-Type": "application/json"})
        conn.getresponse().read()
        conn.close()
        return True
    except Exception:
        return False


def client_ui_running(port: int) -> bool:
    """端口上已经是本客户端就直接复用，避免重复双击后多个实例抢同一个界面端口。"""
    conn = None
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=0.8)
        conn.request("GET", "/api/state")
        resp = conn.getresponse()
        if resp.status != 200:
            return False
        data = json.loads(resp.read().decode("utf-8", "replace"))
        return isinstance(data, dict) and "capture" in data and "clientId" in (data.get("capture") or {})
    except Exception:
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def main() -> None:
    parser = argparse.ArgumentParser(description="联合指挥系统 · 数据端")
    parser.add_argument("--no-browser", action="store_true", help="不自动打开界面")
    parser.add_argument("--window", default=None,
                        choices=["auto", "native", "app", "browser"],
                        help="界面窗口方式：auto 自动 / native WebView2 原生窗口 / "
                             "app 内核浏览器应用窗口 / browser 默认浏览器")
    parser.add_argument("--cli", action="store_true", help="使用原命令行数据获取模式")
    parser.add_argument("--port", type=int, default=None, help="本地客户端界面端口")
    parser.add_argument("--ws", default=None, help="站点 WebSocket 地址，如 ws://1.2.3.4:3000")
    parser.add_argument("--no-site", action="store_true", help="不自动启动本地网页服务")
    args = parser.parse_args()

    if args.cli:
        import client as cli
        cli.main()
        return

    cfg = load_config()
    if args.ws:
        cfg["ws_url"] = normalize_ws_url(args.ws)
    port = args.port or int(cfg.get("ui_port") or 3999)
    win_mode = args.window or str(cfg.get("ui_window") or "auto")
    if client_ui_running(port):
        print("数据端已在运行，正在把已有窗口带到前面")
        _ask_show(port)
        return
    app = App(cfg)
    app.bus.info("客户端", "联合指挥系统数据端已启动")
    app.bus.info("客户端", "数据获取 ID：%s" % app.capture.cfg.get("client_id"))
    app.bus.info("客户端", "不会上传任何测试 / 示例数据；未开启数据获取前保持空闲")
    app.autostart_ocr()
    if cfg.get("auto_start_site", True) and not args.no_site:
        app.autostart_local_site()
    app.autostart_screen()
    # 远程自更新（config.json 里 "auto_update": true 才生效）
    app.start_update_thread()
    # 一开机就盯着站点：不点「启动数据获取」也保持在线，地址 / 登录问题当场暴露
    app.capture.start_link()

    httpd = ThreadingHTTPServer(("127.0.0.1", port), make_handler(app))
    httpd.daemon_threads = True
    url = "http://127.0.0.1:%d/" % port
    app.bus.info("客户端", "本机接口（供网页端跳转等使用）：%s" % url)
    threading.Thread(target=httpd.serve_forever, name="local-http", daemon=True).start()

    # 【2026-11-19】界面 = 本进程里的 Tkinter 原生窗口，不再借浏览器。
    # 只有 tkinter 起不来（极少数精简系统）才退回浏览器应用窗口，并写进日志。
    ui_ok = False
    if not args.no_browser and str(win_mode).lower() != "browser":
        try:
            import app_ui
            app.bus.info("客户端", "界面窗口：桌面程序（Tkinter 原生窗口）")
            app_ui.open_window(app)
            ui_ok = True
        except Exception as exc:  # pragma: no cover - 环境问题兜底
            app.bus.error("客户端", "原生窗口启动失败：%s" % exc)
            try:
                import traceback
                (BASE_DIR / "ui_error.log").write_text(
                    time.strftime("%Y-%m-%d %H:%M:%S\n") + traceback.format_exc(),
                    encoding="utf-8")
            except Exception:
                pass

    if not ui_ok and not args.no_browser:
        def _open_window() -> None:
            kind = open_ui(url, win_mode)
            app.bus.warn("客户端", {
                "native": "备用窗口：WebView2 原生窗口",
                "app": "备用窗口：内核浏览器应用窗口",
                "browser": "备用窗口：默认浏览器（建议重装系统组件）",
                "exists": "界面窗口已在运行，已复用",
            }.get(kind, "备用窗口：%s" % kind))
        threading.Timer(0.8, _open_window).start()

    try:
        if ui_ok:
            while True:  # 窗口关掉后 Tk 事件循环结束，这里保持后台数据获取服务
                time.sleep(0.6)
                if getattr(app, "ui_closed", False):
                    break
        else:
            httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        try:
            app.screen.stop()
        except Exception:
            pass
        try:
            app.capture.shutdown()
        except Exception:
            pass
        try:
            httpd.server_close()
        except Exception:
            pass


if __name__ == "__main__":
    if len(sys.argv) > 2 and sys.argv[1] == "--run-script":
        import runpy
        _s = sys.argv[2]
        sys.argv = [_s] + sys.argv[3:]
        runpy.run_path(_s, run_name="__main__")
    else:
        main()
