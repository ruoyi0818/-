# -*- coding: utf-8 -*-
"""点地显示 / 悬浮窗数据（对齐安卓端 landwatch）。

安卓端这一页包含「悬浮窗权限 + 推送模式 + 显示过滤 + 重点战法」；
Windows 端没有 Android 悬浮窗，保留其余全部能力：
  - 显示过滤：隐藏我方 / 守军 / 拆迁队 / 斯巴达，包含撤军、NPC、邻近格
  - 点地查询：POST /api/platform/land/teams（scope 由服务端按登录态解析）
  - 过滤配置保存在本机，下次打开自动带出

判据全部由服务端 matchAt 统一给出，本页只传 bool 开关，不再自行判敌我。
"""

import json
import os
import tkinter as tk
from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class LandWatchPage(W.Page):
    title = "点地显示"
    subtitle = "点地队伍过滤 · 隐藏我方 / 守军 / 拆迁 / 斯巴达 · 与悬浮窗同一套判据"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        bar = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        row = tk.Frame(bar, bg=T.CARD)
        row.pack(fill="x", padx=14, pady=(11, 5))
        tk.Label(row, text="坐标", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left")
        self.v_xy = tk.StringVar(value="")
        tk.Entry(row, textvariable=self.v_xy, width=22, font=T.F_BODY,
                 bd=1, relief="solid").pack(side="left", padx=(6, 10))
        tk.Label(row, text="x,y（如 513,677）", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left")
        W.primary_button(row, "查询", self.refresh).pack(side="right")

        row2 = tk.Frame(bar, bg=T.CARD)
        row2.pack(fill="x", padx=14, pady=(2, 11))
        self.opts = {}
        flags = [
            ("excludeOurs", "隐藏我方", False),
            ("excludeGarrison", "剔除守军", True),
            ("excludeDemolish", "剔除拆迁队", True),
            ("excludeSparta", "剔除斯巴达", True),
            ("includeNpc", "包含 NPC", False),
            ("near", "邻近格", False),
            ("includeRetreat", "包含撤军", False),
        ]
        for k, label, default in flags:
            v = tk.BooleanVar(value=default)
            self.opts[k] = v
            tk.Checkbutton(row2, text=label, variable=v, bg=T.CARD,
                           fg=T.INK, font=T.F_BODY, activebackground=T.CARD,
                           selectcolor="#ffffff", bd=0,
                           command=self._save_opts).pack(side="left", padx=(0, 10))

        body = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        body.pack(fill="both", expand=True, pady=(10, 0))
        W.section(body, "点地队伍", "敌我判定由服务端按本盟名单给出，本机只传开关")
        self.tbl = W.DataTable(body, [
            ("side", "阵营", 70, "center"),
            ("playerName", "玩家", 130, "w"),
            ("unionName", "同盟", 150, "w"),
            ("armyName", "队伍", 210, "w"),
            ("troops", "兵力", 90, "center"),
            ("pointName", "地块", 160, "w"),
            ("demolish", "拆迁", 60, "center"),
            ("spartan", "斯巴达", 70, "center"),
        ], height=16)
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))
        self.lbl_foot = tk.Label(body, text="输入坐标后查询", bg=T.CARD,
                                 fg=T.INK3, font=T.F_TINY, anchor="w")
        self.lbl_foot.pack(fill="x", padx=14, pady=(0, 10))
        self._restore_opts()

    def _cfg_path(self):
        base = getattr(self.host, "appdata_dir", None)
        if callable(base):
            d = base()
        else:
            d = os.path.join(os.environ.get("LOCALAPPDATA", "."), "ALLIANCE OPS")
        try:
            os.makedirs(d, exist_ok=True)
        except Exception:
            pass
        return os.path.join(d, "landwatch_opts.json")

    def _restore_opts(self):
        try:
            with open(self._cfg_path(), "r", encoding="utf-8") as f:
                d = json.load(f) or {}
            for k, v in self.opts.items():
                if k in d:
                    v.set(bool(d[k]))
        except Exception:
            pass

    def _save_opts(self):
        try:
            with open(self._cfg_path(), "w", encoding="utf-8") as f:
                json.dump({k: bool(v.get()) for k, v in self.opts.items()},
                          f, ensure_ascii=False, indent=2)
        except Exception:
            pass

    def on_show(self):
        pass

    def refresh(self):
        raw = self.v_xy.get().strip().replace("，", ",")
        parts = raw.split(",")
        if len(parts) < 2:
            self.toast("请输入坐标，如 513,677", "err")
            return
        try:
            x = int(float(parts[0].strip()))
            y = int(float(parts[1].strip()))
        except Exception:
            self.toast("坐标格式不对", "err")
            return
        if not self.api.logged_in:
            self.toast("未登录：请先登录", "err")
            return

        payload = {"x": x, "y": y, "limit": 100}
        for k, v in self.opts.items():
            payload[k] = bool(v.get())
        api = self.api
        self.busy(True)
        self.lbl_foot.configure(text="查询中…", fg=T.INK3)

        def work():
            return api.post("/land/teams", payload) or {}

        def done(d):
            self.busy(False)
            rows = d.get("teams") or d.get("rows") or []
            if isinstance(rows, dict):
                rows = list(rows.values())
            view = []
            for r in rows:
                if not isinstance(r, dict):
                    continue
                seats = r.get("troopSeats") or []
                troops = r.get("troops") or r.get("soldiers") or ""
                if troops == "" and seats:
                    try:
                        troops = sum(int(s.get("troop") or 0) for s in seats
                                     if isinstance(s, dict))
                    except Exception:
                        troops = ""
                view.append({
                    "side": r.get("side") or "",
                    "playerName": r.get("playerName") or r.get("name") or "",
                    "unionName": r.get("unionName") or "",
                    "armyName": r.get("armyName") or r.get("teamName") or "",
                    "troops": troops,
                    "pointName": r.get("pointName") or r.get("target") or "",
                    "demolish": "是" if r.get("demolish") else "",
                    "spartan": "是" if r.get("spartan") else "",
                })
            self.tbl.set_rows(view)
            self.lbl_foot.configure(
                text="(%d,%d) 命中 %d 支队伍" % (x, y, len(view)), fg=T.INK3)

        def fail(e):
            self.busy(False)
            self.tbl.clear()
            self.lbl_foot.configure(
                text="查询失败：%s" % getattr(e, "message", str(e)), fg=T.WARN)

        W.run_async(self, work, done, fail)
