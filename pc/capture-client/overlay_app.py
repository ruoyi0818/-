#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""overlay_app.py — 游戏侧边浮窗（识别事件 + 指挥指令 + 可选展示项）

独立进程，只跟本机数据端 UI(:3999) 和站点(:3000) 要数据，不碰游戏进程也不写库。
    pythonw capture-client\\overlay_app.py [--ui http://127.0.0.1:3999]

【#85】展示项由数据端「悬浮窗展示项」面板多选；站点 /api/platform/overlay/config
按当前账号的会员等级与功能权限矩阵二次过滤（与网站内权限一致）。
数据源：同盟会员及以上 = 本地 + 云端；个人会员 / 免费版 = 仅本地。
指挥命令强制开启，不允许关闭。
"""
from __future__ import annotations

import argparse
import json
import os
import threading
import time
import tkinter as tk
import urllib.parse
import urllib.request


def _land_geo_file() -> str:
    """点地卡片的位置/尺寸记忆文件：放本机用户目录，不污染数据端配置、不写库。"""
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "AllianceOps", "land_overlay_geo.json")


def _norm_display(raw) -> str:
    """悬浮窗形态：auto（按需弹出，默认）/ pin（持续显示）。"""
    v = str(raw or "").strip().lower()
    return v if v in ("auto", "pin") else "auto"


def _norm_team_code(raw):
    """同盟号格式：区号-四位字母（X6795-LTSC）；容忍小写、全角横线、漏写横线。"""
    code = str(raw or "").strip().upper()
    for a in ("\uFF0D", "\u2014", "\u2013", "_"):
        code = code.replace(a, "-")
    for a in (" ", "\u00a0", "\t"):
        code = code.replace(a, "")
    while "--" in code:
        code = code.replace("--", "-")
    code = code.strip("-")
    if code and "-" not in code and 5 <= len(code) <= 12 and code[-4:].isalpha():
        code = code[:-4] + "-" + code[-4:]
    return code
from typing import Any, Dict, List, Optional

try:  # 【#78】指挥指令本地存储（数据端写入，这里读取）
    import command_orders as cmd_orders
except Exception:      # 单独拷本文件运行时降级（只是不显示指挥指令）
    cmd_orders = None

POLL_MS = 2000
CACHE_TTL = 300.0
SITE_CFG_TTL = 30.0        # 站点权限不必每 2 秒拉一次
CLOUD_DATA_TTL = 15.0      # 云端聚合数据节流

# 展示项 id（与 server/extras.js 的 OVERLAY_ITEMS 一一对应）
ITEM_IDS = ("teamFloating", "battleMonitor", "commandOrders",
            "coordPanel", "roadReport", "sandbox", "exchange")
RANGES = {"hour": "一小时", "day": "一天", "week": "一星期", "season": "一赛季"}

try:  # 站点接口需要登录态，复用同机的 session.json
    from auth_token import auth_header as _auth_header
except Exception:
    def _auth_header(extra=None):
        return dict(extra or {})

try:  # 点地队伍推送：与数据端共用同一套文案排版
    import land_push as _land_push
except Exception:
    _land_push = None


def http_json(url: str, timeout: float = 6.0) -> Optional[Any]:
    try:
        req = urllib.request.Request(url, headers=_auth_header({"Accept": "application/json"}))
        with urllib.request.urlopen(req, timeout=timeout) as res:
            if res.status != 200:
                return None
            return json.loads(res.read().decode("utf-8"))
    except Exception:
        return None


class TeamCache:
    """【2026-11-18】玩家名 → 队伍简介。

    数据源改为公开快照 /api/platform/public/teams（免登录、只读缓存），
    整包按同盟号缓存 5 分钟；只有用户在面板点「拉取最新」才真正查库刷新。
    """

    def __init__(self) -> None:
        self._data: Dict[str, tuple] = {}
        self._pending: set = set()
        self._lock = threading.Lock()
        self._snap: Dict[str, Any] = {"code": "", "at": 0.0, "players": {}}

    def get(self, name: str) -> Optional[List[Dict[str, Any]]]:
        with self._lock:
            hit = self._data.get(name)
        if hit and (time_now() - hit[0]) < CACHE_TTL:
            return hit[1]
        return None

    def request(self, name: str, site: str, code: str) -> None:
        if not code:
            return
        if self.get(name) is not None:
            return
        with self._lock:
            if name in self._pending:
                return
            self._pending.add(name)
        threading.Thread(target=self._fetch, args=(name, site, code), daemon=True).start()

    def _snapshot(self, site: str, code: str) -> Dict[str, List[Dict[str, Any]]]:
        now = time_now()
        with self._lock:
            old = self._snap
            if old.get("code") == code and (now - float(old.get("at") or 0)) < CACHE_TTL:
                return dict(old.get("players") or {})
        try:
            url = site + "/api/platform/public/teams?code=" + urllib.parse.quote(code)
            data = http_json(url, timeout=8.0) or {}
        except Exception:
            data = {}
        players: Dict[str, List[Dict[str, Any]]] = {}
        for p in (data.get("players") or []):
            key = str(p.get("roleName") or "").strip()
            if not key:
                continue
            teams: List[Dict[str, Any]] = []
            for t in (p.get("teams") or []):
                teams.append({
                    "line": t.get("teamKey") or "",
                    "troop": t.get("troop") or "",
                    "level": t.get("levelMax") or 0,
                    "side": t.get("side") or "",
                    "time": t.get("battleTime") or "",
                    "heros": [
                        {
                            "name": h.get("name"),
                            "troop": h.get("troop"),
                            "skills": ["%s·%s" % (s.get("name"), s.get("level"))
                                       for s in (h.get("skills") or [])],
                            "gear": h.get("gear"),
                        } for h in (t.get("heros") or [])
                    ],
                })
            players[key] = teams
        with self._lock:
            self._snap = {"code": code, "at": now, "players": players}
        return players

    def _fetch(self, name: str, site: str, code: str) -> None:
        try:
            players = self._snapshot(site, code)
            teams = players.get(name) or players.get(name.strip()) or []
        except Exception:
            teams = []
        with self._lock:
            self._pending.discard(name)
            self._data[name] = (time_now(), teams)


def time_now() -> float:
    return time.time()


class Overlay:
    FONT = ("Microsoft YaHei", 10)
    SMALL = ("Microsoft YaHei", 9)
    TITLE = ("Microsoft YaHei", 10, "bold")

    def __init__(self, ui: str) -> None:
        self.ui = ui.rstrip("/")
        self.client_id = ""
        self.site = ""
        self.cache = TeamCache()
        self.rows: List[Dict[str, Any]] = []
        self.orders: List[Dict[str, Any]] = []
        self._collapsed = False
        self._full_geom = ""
        self._ox = self._oy = 0
        # 点地队伍置顶窗：数据端把结果写进 /api/state，seq 变了才重新弹
        self._land_seen = "0"
        self._land_win = None
        self.land_display = "auto"      # auto=按需弹出 / pin=持续显示（来自数据端面板）

        # 【#85】展示项状态
        self.selected: set = {"teamFloating", "battleMonitor", "commandOrders"}
        self.allowed: Dict[str, bool] = {}
        self.site_cfg: Dict[str, Any] = {}
        self.cloud: Dict[str, Any] = {}
        self.data_source = "local"
        self.exchange_range = "day"
        self.public_team_code = ""
        self.alliance_name = ""
        self.site_note = ""
        self._last_site_cfg = 0.0
        self._last_cloud = 0.0

        self.root = tk.Tk()
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        try:
            self.root.attributes("-alpha", 0.93)
        except tk.TclError:
            pass
        self.root.configure(bg="#0c1512")
        w, h = 360, 520
        sw = self.root.winfo_screenwidth()
        self.root.geometry("%dx%d+%d+%d" % (w, h, sw - w - 18, 96))

        bar = tk.Frame(self.root, bg="#16b978", height=26)
        bar.pack(fill="x")
        bar.pack_propagate(False)
        self.title_lbl = tk.Label(bar, text="战场识别 · 侧边浮窗", bg="#16b978",
                                  fg="#04150e", font=self.TITLE)
        self.title_lbl.pack(side="left", padx=8)
        min_btn = tk.Label(bar, text="－", bg="#16b978", fg="#04150e", font=self.TITLE,
                           cursor="hand2")
        min_btn.pack(side="right", padx=6)
        min_btn.bind("<Button-1>", self._collapse)
        close = tk.Label(bar, text="×", bg="#16b978", fg="#04150e",
                         font=("Microsoft YaHei", 12, "bold"), cursor="hand2")
        close.pack(side="right", padx=6)
        close.bind("<Button-1>", lambda e: self.root.destroy())
        for widget in (bar, self.title_lbl):
            widget.bind("<Button-1>", self._drag_start)
            widget.bind("<B1-Motion>", self._drag_move)

        self.text = tk.Text(self.root, bg="#0c1512", fg="#d9f5e7", insertbackground="#d9f5e7",
                            relief="flat", padx=10, pady=8, wrap="word", font=self.FONT,
                            highlightthickness=1, highlightbackground="#1c3128")
        self.text.pack(fill="both", expand=True)
        self.text.tag_configure("head", foreground="#4ade80", font=self.TITLE)
        self.text.tag_configure("dim", foreground="#7fa392", font=self.SMALL)
        self.text.tag_configure("warn", foreground="#fca5a5")
        self.text.tag_configure("line", foreground="#e6f5ee", font=self.SMALL)
        self.text.tag_configure("sec", foreground="#7dd3fc", font=self.TITLE)
        self.text.tag_configure("ord", foreground="#ffd166", font=self.TITLE)
        self.text.tag_configure("ordU", foreground="#ff8b8b", font=self.TITLE)
        self.text.tag_configure("ordp", foreground="#cfe9dd", font=self.SMALL)

        self.root.after(300, self._tick)

    # -- 拖动 ---------------------------------------------------------------
    def _drag_start(self, event) -> None:
        self._ox = event.x_root - self.root.winfo_x()
        self._oy = event.y_root - self.root.winfo_y()

    def _drag_move(self, event) -> None:
        self.root.geometry("+%d+%d" % (event.x_root - self._ox, event.y_root - self._oy))

    def _collapse(self, _event=None) -> None:
        if self._collapsed:
            self._collapsed = False
            self.text.pack(fill="both", expand=True)
            self.root.geometry(self._full_geom)
        else:
            self._full_geom = self.root.geometry()
            self.text.pack_forget()
            self._collapsed = True
            self.root.geometry("360x26+%d+%d" % (self.root.winfo_x(), self.root.winfo_y()))

    # -- 点地队伍置顶窗 -----------------------------------------------------
    def _close_land_push(self) -> None:
        win, self._land_win = self._land_win, None
        if win is not None:
            self._save_land_geo(win)
            try:
                win.destroy()
            except tk.TclError:
                pass

    def _land_geo(self):
        """读回卡片几何：宽、高、x、y（x/y = -1 表示没记过，用默认右下角）。"""
        try:
            with open(_land_geo_file(), encoding="utf-8") as f:
                g = json.load(f)
            return (int(g.get("w") or 430), int(g.get("h") or 300),
                    int(g.get("x") if g.get("x") is not None else -1),
                    int(g.get("y") if g.get("y") is not None else -1))
        except Exception:
            return 430, 300, -1, -1

    def _save_land_geo(self, win=None) -> None:
        win = win or self._land_win
        if win is None:
            return
        try:
            if not win.winfo_exists():
                return
            g = {"w": win.winfo_width(), "h": win.winfo_height(),
                 "x": win.winfo_x(), "y": win.winfo_y()}
            p = _land_geo_file()
            d = os.path.dirname(p)
            if d:
                os.makedirs(d, exist_ok=True)
            with open(p, "w", encoding="utf-8") as f:
                json.dump(g, f)
        except Exception:
            pass

    def _show_land_push(self, data: Dict[str, Any]) -> None:
        """坐标 + 队伍 + 战法（小字号）的轻量置顶窗。

        形态（数据端面板「悬浮窗形态」）：
          auto = 按需弹出，30 秒自动收起；
          pin  = 持续显示，常驻卡片，点地后原地更新，不自动收起。
        两种形态都可按住标题拖动、按住右下角 ◢ 拉大小，几何位置记在本机。
        """
        pin = (self.land_display == "pin")
        win = self._land_win
        reuse = bool(pin and win is not None and win.winfo_exists())
        if not reuse:
            self._close_land_push()
            win = tk.Toplevel(self.root)
            self._land_win = win
            win.overrideredirect(True)
            win.attributes("-topmost", True)
            try:
                win.attributes("-alpha", 0.96)
            except tk.TclError:
                pass
            win.configure(bg="#0c1512")
            w, h, gx, gy = self._land_geo()
            sw, sh = win.winfo_screenwidth(), win.winfo_screenheight()
            if gx < 0 or gy < 0:
                gx, gy = max(8, sw - w - 390), 110
            gx = min(max(0, gx), max(0, sw - 120))
            gy = min(max(0, gy), max(0, sh - 80))
            win.geometry("%dx%d+%d+%d" % (w, h, gx, gy))
        else:
            # 复用：只清掉内容，窗口本身（位置/尺寸/层级）保持不动，避免每次点地闪一下
            for child in list(win.winfo_children()):
                try:
                    child.destroy()
                except tk.TclError:
                    pass

        bar = tk.Frame(win, bg="#2563eb", height=26)
        bar.pack(fill="x")
        bar.pack_propagate(False)
        head_tx = "点地队伍 · 等待点地" if data.get("placeholder") else \
            "点地队伍 · (%s,%s)" % (data.get("x"), data.get("y"))
        title = tk.Label(bar, text=head_tx, bg="#2563eb", fg="#ffffff", font=self.TITLE)
        title.pack(side="left", padx=8)
        if pin:
            tk.Label(bar, text="常驻", bg="#2563eb", fg="#bfdbfe", font=self.SMALL).pack(
                side="left", padx=(0, 6))
        close = tk.Label(bar, text="×", bg="#2563eb", fg="#ffffff",
                         font=("Microsoft YaHei", 12, "bold"), cursor="hand2")
        close.pack(side="right", padx=6)
        close.bind("<Button-1>", lambda _e: self._close_land_push())
        drag = {"x": 0, "y": 0}

        def _down(e):
            drag["x"] = e.x_root - win.winfo_x()
            drag["y"] = e.y_root - win.winfo_y()

        def _move(e):
            win.geometry("+%d+%d" % (e.x_root - drag["x"], e.y_root - drag["y"]))

        def _drag_done(_e):
            self._save_land_geo()

        for widget in (bar, title):
            widget.bind("<Button-1>", _down)
            widget.bind("<B1-Motion>", _move)
            widget.bind("<ButtonRelease-1>", _drag_done)

        text = tk.Text(win, bg="#0c1512", fg="#d9f5e7", relief="flat", padx=10, pady=8,
                       wrap="word", font=self.FONT, highlightthickness=1,
                       highlightbackground="#1c3128")
        text.pack(fill="both", expand=True)
        text.tag_configure("head", foreground="#4ade80", font=self.TITLE)
        text.tag_configure("line", foreground="#e6f5ee", font=self.FONT)
        text.tag_configure("dim", foreground="#7fa392", font=self.SMALL)
        text.tag_configure("skill", foreground="#9ec5ff", font=self.SMALL)
        text.tag_configure("warn", foreground="#fca5a5", font=self.SMALL)
        if data.get("placeholder"):
            lines = [("head", "常驻中\n"),
                     ("dim", "在游戏里点一块地，这里会显示该格的队伍、武将与战法。\n")]
        elif _land_push is not None:
            lines = _land_push.format_overlay_lines(data)
        else:
            lines = [("head", "点地队伍 (%s,%s)\n" % (data.get("x"), data.get("y"))),
                     ("dim", "缺少共用排版模块，仅显示坐标\n")]
        for tag, chunk in lines:
            text.insert("end", chunk, tag)
        text.configure(state="disabled")

        # 右下角缩放手柄（overrideredirect 窗口没有系统边框，只能自己给一个）
        grip = tk.Label(win, text="◢", bg="#0c1512", fg="#4b6b5c",
                        font=("Microsoft YaHei", 9, "bold"), cursor="bottom_right_corner")
        grip.place(relx=1.0, rely=1.0, anchor="se")
        rs = {"x": 0, "y": 0, "w": 0, "h": 0}

        def _rdown(e):
            rs["x"], rs["y"] = e.x_root, e.y_root
            rs["w"], rs["h"] = win.winfo_width(), win.winfo_height()

        def _rmove(e):
            w = max(280, rs["w"] + (e.x_root - rs["x"]))
            h = max(160, rs["h"] + (e.y_root - rs["y"]))
            win.geometry("%dx%d" % (w, h))

        grip.bind("<Button-1>", _rdown)
        grip.bind("<B1-Motion>", _rmove)
        grip.bind("<ButtonRelease-1>", _drag_done)
        grip.lift()

        if not pin:
            def _auto_close() -> None:
                if self._land_win is win:
                    self._close_land_push()

            win.after(30000, _auto_close)

    # -- 开关 ---------------------------------------------------------------
    def on(self, item: str) -> bool:
        if item == "commandOrders":
            return True                       # 强制开启
        return item in self.selected and self.allowed.get(item, False) is True

    def active_count(self) -> int:
        return sum(1 for i in ITEM_IDS if self.on(i))

    # -- 数据 ---------------------------------------------------------------
    def _tick(self) -> None:
        threading.Thread(target=self._poll, daemon=True).start()
        self.root.after(POLL_MS, self._tick)

    def _poll(self) -> None:
        state = http_json(self.ui + "/api/state") or {}
        cap = state.get("capture") or {}
        self.client_id = cap.get("clientId") or ""
        site = state.get("siteUrl") or ""
        if site:
            self.site = site.replace("ws://", "http://").replace("wss://", "https://")
        cfg = state.get("config") or {}
        picked = cfg.get("overlayItems")
        if isinstance(picked, list):
            self.selected = set(x for x in picked if x in ITEM_IDS)
            self.selected.add("commandOrders")
        rng = str(cfg.get("overlayExchangeRange") or "day")
        self.exchange_range = rng if rng in RANGES else "day"
        # 点地卡片形态：auto=按需弹出（30 秒收起）/ pin=持续显示（常驻、原地更新）
        self.land_display = _norm_display(cfg.get("landPushDisplay"))
        self.public_team_code = _norm_team_code(cfg.get("publicTeamCode"))

        scr = http_json(self.ui + "/api/screen") or {}
        self.rows = (scr.get("recent") or [])[:8]
        if cmd_orders is not None:
            try:
                self.orders = cmd_orders.read_orders()[:6]
            except Exception:
                self.orders = []

        # 站点权限（30 秒一次）：与网站内功能权限矩阵一致
        if self.site and (time_now() - self._last_site_cfg) > SITE_CFG_TTL:
            self._last_site_cfg = time_now()
            got = http_json(self.site + "/api/platform/overlay/config", timeout=8.0)
            if isinstance(got, dict) and not got.get("error"):
                self.site_cfg = got
                self.allowed = {str(i.get("id")): bool(i.get("allowed"))
                                for i in (got.get("items") or [])}
                self.data_source = str(got.get("dataSource") or "local")
                self.alliance_name = str(got.get("allianceName") or "")
                self.site_note = "本地 + 云端" if self.data_source == "local+cloud" else "仅本地（个人会员）"
        if not self.site_cfg:
            # 拿不到站点权限时默认收紧：只放开纯本地可用的区块，云端区块一律不显示
            local_ok = ("teamFloating", "battleMonitor", "commandOrders", "coordPanel")
            self.allowed = {i: (i in local_ok) for i in ITEM_IDS}
            self.data_source = "local"
            self.site_note = "仅本地（未登录站点）"

        # 云端聚合数据（15 秒一次）：个人会员仅本地，不下发云端业务数据
        if self.site and self.data_source == "local+cloud" and (time_now() - self._last_cloud) > CLOUD_DATA_TTL:
            self._last_cloud = time_now()
            url = self.site + "/api/platform/overlay/data?" + urllib.parse.urlencode({"range": self.exchange_range})
            got = http_json(url, timeout=8.0)
            if isinstance(got, dict):
                self.cloud = got
        elif self.data_source != "local+cloud":
            self.cloud = {}

        if self.on("teamFloating") and self.client_id and self.site and self.public_team_code:
            for row in self.rows:
                if row.get("kind") != "enemySighting":
                    continue
                name = ((row.get("data") or {}).get("playerName") or "").strip()
                if name and self.cache.get(name) is None:
                    self.cache.request(name, self.site, self.public_team_code)

        # 点地队伍：数据端查询线程写 state，这里发现新 seq 就弹一个置顶窗
        lp = state.get("landPush") or {}
        seq = str(lp.get("seq") or "0")
        if seq != self._land_seen and seq != "0":
            self._land_seen = seq
            self.root.after(0, lambda d=dict(lp): self._show_land_push(d))
        self.root.after(0, self._render)

    # -- 渲染 ---------------------------------------------------------------
    def _render(self) -> None:
        try:
            if not self.root.winfo_exists():
                return
        except tk.TclError:
            return
        buf: List[tuple] = []
        buf.append(("dim", "数据源 %s · 展示 %d 项 · 交换比 %s\n" % (
            self.site_note, self.active_count(), RANGES.get(self.exchange_range, "一天"))))
        buf.append(("dim", "—\n"))

        # ===== 指挥命令（强制开启）=====
        if self.orders:
            buf.append(("ord", "【指挥指令】%d 条\n" % len(self.orders)))
            for o in self.orders:
                head = "%s%s%s" % (o.get("kindLabel") or o.get("kind") or "指令",
                                    " · " + str(o.get("title")) if o.get("title") else "",
                                    "（紧急）" if o.get("urgent") else "")
                buf.append(("ordU" if o.get("urgent") else "ord", "● " + head + "\n"))
                if o.get("content"):
                    buf.append(("ordp", "  " + str(o["content"]) + "\n"))
                points = o.get("points") or []
                for p in points:
                    when = p.get("meetAtSec") or p.get("meetAt") or ""
                    coord = p.get("coord") or (("%s,%s" % (p.get("x"), p.get("y")))
                                               if p.get("x") is not None else "")
                    buf.append(("ordp", "  ▸ #%s %s %s %s\n" % (
                        p.get("seq"), coord, ("约定 " + when) if when else "",
                        p.get("note") or "")))
                if not points and o.get("coord"):
                    when = o.get("meetAtSec") or o.get("meetAt") or ""
                    buf.append(("ordp", "  ▸ %s %s\n" % (o["coord"], ("约定 " + when) if when else "")))
                buf.append(("dim", "  %s · %s\n" % (o.get("createdByName") or "指挥",
                                                    o.get("createdAt") or "")))
            buf.append(("dim", "—\n"))

        # ===== 队伍查询悬浮版（本地识别 + 云端队伍库）=====
        if self.on("teamFloating"):
            buf.append(("sec", "【队伍查询悬浮版】\n"))
            if not self.public_team_code:
                buf.append(("warn", "请先在数据端面板填入同盟号并保存，悬浮窗才能查敌方队伍。\n"))
            seen = False
            for row in self.rows:
                data = row.get("data") or {}
                if row.get("kind") != "enemySighting":
                    continue
                seen = True
                name = (data.get("playerName") or "").strip() or "未知玩家"
                head = "%s  敌方 %s" % (row.get("time", ""), name)
                if data.get("allianceName"):
                    head += "（%s）" % data["allianceName"]
                buf.append(("head", head + "\n"))
                if data.get("troop"):
                    buf.append(("dim", "识别兵种 %s\n" % data["troop"]))
                teams = self.cache.get(name)
                if teams is None:
                    buf.append(("dim", "正在查询队伍库 …\n\n"))
                    continue
                if not teams:
                    buf.append(("warn", "队伍库里没有这个人的战报记录\n\n"))
                    continue
                seen_troop = _troop_key(data.get("troop"))
                if seen_troop:
                    teams = sorted(teams, key=lambda t: _troop_key(t.get("troop")) != seen_troop)
                for team in teams[:2]:
                    match = " ◀ 兵种吻合" if seen_troop and _troop_key(team.get("troop")) == seen_troop else ""
                    buf.append(("line", "▸ %s（%s · %s级）%s\n" % (
                        team.get("line") or "?", team.get("troop") or "?", team.get("level") or 0, match)))
                    for hero in team.get("heros") or []:
                        buf.append(("dim", "   %s %s ｜ %s ｜ 宝物 %s\n" % (
                            hero.get("name") or "?", hero.get("troop") or "",
                            "、".join(hero.get("skills") or []), hero.get("gear") or "无")))
                    buf.append(("dim", "   最近交战 %s\n\n" % (team.get("time") or "?")))
            if not seen:
                buf.append(("dim", "暂无识别到的敌方队伍。\n"))
            for t in (self.cloud.get("team") or [])[:2]:
                buf.append(("dim", "  云端队伍 %s · %s · %s级\n" % (t.get("name") or "?", t.get("team") or "?", t.get("level") or 0)))
            buf.append(("dim", "—\n"))

        # ===== 战场监控（不显示本盟）=====
        if self.on("battleMonitor"):
            buf.append(("sec", "【战场监控 · 不显示本盟】\n"))
            march = 0
            for row in self.rows:
                data = row.get("data") or {}
                if row.get("kind") != "marchAction":
                    continue
                march += 1
                target = "%s (%s,%s)" % (data.get("landName") or "地块",
                                         data.get("x", "?"), data.get("y", "?"))
                buf.append(("head", "%s  %s\n" % (row.get("time", ""), data.get("action", "指令"))))
                buf.append(("line", "%s %s级 · 守军 %s\n" % (
                    target, data.get("landLevel", "?"),
                    data.get("garrisonTroops") if data.get("garrisonTroops") is not None
                    else data.get("landKind") or "未知")))
                heros = data.get("heros") or []
                buf.append(("line", "队伍 %s\n" % " / ".join(
                    "%s%s" % (h.get("name") or "?",
                              (" " + h["pos"]) if h.get("pos") else "") for h in heros)))
                buf.append(("dim", "· %s人 · 到达 %s · 行军 %s\n\n" % (
                    data.get("totalTroops") if data.get("totalTroops") is not None else "?",
                    data.get("arriveClock") or "?", _dur(data.get("marchSeconds")))))
            for m in (self.cloud.get("monitor") or [])[:4]:
                own = self.alliance_name
                if own and (m.get("union") == own):
                    continue
                buf.append(("dim", "  %s %s vs %s（%s）\n" % (
                    m.get("at") or "", m.get("attack") or "?", m.get("defend") or "?", m.get("union") or "")))
            if not march and not (self.cloud.get("monitor") or []):
                buf.append(("dim", "暂无盟外战场动态。\n"))
            buf.append(("dim", "—\n"))

        # ===== 坐标面板披露（只显示坐标和武勋以及队伍）=====
        if self.on("coordPanel"):
            buf.append(("sec", "【坐标面板披露】坐标 / 武勋 / 队伍\n"))
            for c in (self.cloud.get("coord") or [])[:4]:
                buf.append(("line", "  (%s)  武勋 %s  %s\n" % (
                    c.get("coord") or "?", c.get("merit") or "—", c.get("team") or "—")))
            for row in self.rows[:4]:
                d = row.get("data") or {}
                if d.get("x") is None and not d.get("coord"):
                    continue
                coord = d.get("coord") or "%s,%s" % (d.get("x", "?"), d.get("y", "?"))
                merit = d.get("merit") or d.get("wuXun") or d.get("exploit") or "—"
                team = " / ".join(str(h.get("name") or "?") for h in (d.get("heros") or [])) or "—"
                buf.append(("line", "  (%s)  武勋 %s  %s\n" % (coord, merit, team)))
            if not (self.cloud.get("coord") or []) and not self.rows:
                buf.append(("dim", "暂无坐标数据（个人会员仅本地）。\n"))
            buf.append(("dim", "—\n"))

        # ===== 铺路上报 =====
        if self.on("roadReport"):
            buf.append(("sec", "【铺路上报】\n"))
            roads = self.cloud.get("road") or []
            for r in roads[:4]:
                buf.append(("dim", "  %s %s → %s · %s格\n" % (
                    r.get("at") or "", r.get("from") or "?", r.get("to") or "?",
                    r.get("grids") or 0)))
            if not roads:
                buf.append(("dim", "  暂无云端铺路记录%s。\n" % (
                    "（个人会员仅本地）" if self.data_source != "local+cloud" else "")))
            buf.append(("dim", "—\n"))

        # ===== 战场沙盘（仅管理）=====
        if self.on("sandbox"):
            buf.append(("sec", "【战场沙盘 · 仅管理】\n"))
            sb = self.cloud.get("sandbox") or {}
            buf.append(("dim", "  地块标注 %s · 友盟标记 %s\n" % (
                sb.get("tiles", 0), sb.get("allies", 0))))
            buf.append(("dim", "—\n"))

        # ===== 当前同盟交换比（胜率 + 兵力）=====
        if self.on("exchange"):
            buf.append(("sec", "【当前同盟交换比 · %s】\n" % RANGES.get(self.exchange_range, "一天")))
            ex = self.cloud.get("exchange") or {}
            if ex:
                buf.append(("line", "  胜率 %s%% · 兵力交换比 %s\n" % (
                    ex.get("winRate", 0), "∞ · 无损" if ex.get("exchange") is None else ex.get("exchange"))))
                buf.append(("dim", "  %s 战 %s 胜 %s 负 · 我损 %s / 敌损 %s\n" % (
                    ex.get("battles", 0), ex.get("win", 0), ex.get("lose", 0),
                    ex.get("ourLost", 0), ex.get("enemyLost", 0))))
            else:
                buf.append(("dim", "  云端交换比不可用（个人会员仅本地 / 未登录站点）。\n"))
            buf.append(("dim", "—\n"))

        if self.data_source != "local+cloud":
            buf.append(("warn", "个人会员仅本地：云端铺路 / 沙盘 / 交换比不显示。\n"))
        if not self.rows and not self.orders:
            buf.append(("dim", "还没有识别事件。在数据端启动「屏幕识别」后会实时显示。\n"))

        self.text.configure(state="normal")
        self.text.delete("1.0", "end")
        for tag, chunk in buf:
            self.text.insert("end", chunk, tag)
        self.text.configure(state="disabled")
        self.title_lbl.configure(text="识别 %d · 指令 %d · 展示 %d"
                                 % (len(self.rows), len(self.orders), self.active_count()))


def _troop_key(value: Any) -> str:
    text = str(value or "")
    for char in "骑弓步器水":
        if char in text:
            return char
    return ""


def _dur(seconds: Any) -> str:
    if seconds is None:
        return "?"
    try:
        s = int(seconds)
    except (TypeError, ValueError):
        return "?"
    if s < 60:
        return "%d 秒" % s
    if s < 3600:
        return "%d 分 %d 秒" % (s // 60, s % 60)
    return "%d 时 %d 分" % (s // 3600, s % 3600 // 60)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--ui", default="http://127.0.0.1:3999", help="数据端界面地址")
    args = parser.parse_args()
    Overlay(args.ui).root.mainloop()


if __name__ == "__main__":
    main()
