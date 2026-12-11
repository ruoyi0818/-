# -*- coding: utf-8 -*-
"""坐标面板（主公簿）：角色列表 + 展开看该角色的队伍。

服务端接口：
  GET /game/profiles            所有看过的角色快照（每人一条最新）
  GET /game/home                最新一条角色快照（主公簿当前视角）
  GET /game/playerTeams?role=   某角色的队伍明细（抓包里没有时服务端返回 404）

对应网页端 web/index.html 里 PageInit.home 的「坐标面板披露」区块。
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class CoordPanelPage(W.Page):
    title = "坐标面板"
    subtitle = "主公簿角色列表 · 展开看队伍"

    def build(self):
        self._home = None
        self._teams_cache = {}

        bar = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", padx=16, pady=(12, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="搜索", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=22, font=T.F_BODY)
        e.pack(side="left", padx=(6, 10))
        e.bind("<Return>", lambda ev: self._load())

        self.lbl_info = tk.Label(inner, text="—", bg=T.CARD, fg=T.INK3,
                                 font=T.F_SMALL)
        self.lbl_info.pack(side="left")

        W.btn(inner, "刷新", self._load).pack(side="right")
        W.primary_button(inner, "展开选中角色队伍", self._expand).pack(
            side="right", padx=(0, 8))

        split = tk.Frame(self, bg=T.BG)
        split.pack(fill="both", expand=True, padx=16, pady=(10, 14))

        left = tk.Frame(split, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE, width=560)
        left.pack(side="left", fill="both")
        left.pack_propagate(False)
        W.section(left, "角色列表", "数据端看过的所有角色")
        self.tbl = W.DataTable(left, [
            ("roleName", "角色", 130, "w"),
            ("allianceName", "同盟", 130, "w"),
            ("indexXy", "坐标", 90, "center"),
            ("power", "战力", 80, "e"),
            ("officeName", "官位", 70, "center"),
            ("updateTime", "更新时间", 130, "w"),
        ], height=22, on_double=self._expand, export_name="坐标面板_角色列表")
        self.tbl.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        right = tk.Frame(split, bg=T.BG)
        right.pack(side="left", fill="both", expand=True, padx=(10, 0))
        self.home_card = tk.Frame(right, bg=T.CARD, highlightthickness=1,
                                  highlightbackground=T.LINE)
        self.home_card.pack(fill="x")
        W.section(self.home_card, "主公簿当前视角", "GET /game/home")
        self.home_box = tk.Frame(self.home_card, bg=T.CARD)
        self.home_box.pack(fill="x", padx=14, pady=(0, 12))

        self.team_card = tk.Frame(right, bg=T.CARD, highlightthickness=1,
                                  highlightbackground=T.LINE)
        self.team_card.pack(fill="both", expand=True, pady=(10, 0))
        W.section(self.team_card, "队伍明细", "GET /game/playerTeams?role=")
        self.team_box = tk.Frame(self.team_card, bg=T.CARD)
        self.team_box.pack(fill="both", expand=True, padx=12, pady=(0, 12))
        W.empty_hint(self.team_box, "在上方选择一个角色",
                     "双击角色行即可展开它的队伍明细")

    # ---------------- 生命周期 ----------------
    def on_show(self):
        if not self.loaded:
            self._load()

    def refresh(self):
        self._load()

    # ---------------- 加载 ----------------
    def _load(self):
        kw = self.var_kw.get().strip().lower()
        api = self.api
        self.lbl_info.configure(text="加载中…")

        def work():
            return api.game_profiles(), api.game_home()

        def done(res):
            profiles, home = res
            self.loaded = True
            self._home = home or {}
            self._render_home(self._home)
            rows = []
            for p in profiles or []:
                if kw:
                    hay = " ".join(str(p.get(k) or "") for k in
                                   ("roleName", "allianceName", "indexXy", "roleId"))
                    if kw not in hay.lower():
                        continue
                x = dict(p)
                x["power"] = "{:,}".format(int(p.get("power") or 0))
                x["_roleKey"] = p.get("roleName") or ""
                rows.append(x)
            self.tbl.set_rows(rows)
            self.lbl_info.configure(text="共 %s 个角色" % "{:,}".format(len(rows)))

        def fail(e):
            self.lbl_info.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_home(self, home):
        for c in self.home_box.winfo_children():
            c.destroy()
        if not home:
            tk.Label(self.home_box, text="暂无角色快照（数据端还没有上报）",
                     bg=T.CARD, fg=T.INK3, font=T.F_SMALL, anchor="w").pack(anchor="w")
            return
        fields = [
            ("角色", home.get("roleName")),
            ("游戏 ID", home.get("roleId")),
            ("同盟", home.get("allianceName") or home.get("unionName")),
            ("坐标", home.get("indexXy")),
            ("分城", home.get("fenName")),
            ("官位", home.get("officeName")),
            ("分组", home.get("groupName")),
            ("区服", home.get("serverName")),
            ("战力", "{:,}".format(int(home.get("power") or 0))),
            ("登录天数", home.get("loginDays")),
            ("最高武勋", "{:,}".format(int(home.get("maxWu") or 0))),
            ("赛季数", home.get("seasonCount")),
            ("标签", home.get("family")),
            ("生日", home.get("birthday")),
            ("称号", home.get("intro")),
            ("更新时间", home.get("updateTime")),
        ]
        grid = tk.Frame(self.home_box, bg=T.CARD)
        grid.pack(fill="x")
        for i, (k, v) in enumerate(fields):
            r = i // 3
            c = i % 3
            cell = tk.Frame(grid, bg=T.CARD)
            cell.grid(row=r, column=c, sticky="w", padx=(0, 16), pady=1)
            tk.Label(cell, text=k, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                     anchor="w").pack(side="left")
            tk.Label(cell, text=str(v if v not in (None, "") else "—"),
                     bg=T.CARD, fg=T.INK, font=T.F_SMALL,
                     anchor="w").pack(side="left", padx=(4, 0))

    # ---------------- 队伍展开 ----------------
    def _expand(self, row=None):
        row = row or self.tbl.selected()
        if not row:
            self.toast("先选一个角色", "info")
            return
        role = row.get("_roleKey") or row.get("roleName")
        if not role:
            self.toast("这条记录没有角色名", "err")
            return
        api = self.api
        for c in self.team_box.winfo_children():
            c.destroy()
        tk.Label(self.team_box, text="正在加载「%s」的队伍…" % role,
                 bg=T.CARD, fg=T.INK3, font=T.F_SMALL).pack(anchor="w")

        def work():
            return api.game_player_teams(role)

        def done(d):
            self._render_teams(role, d or {})

        def fail(e):
            for c in self.team_box.winfo_children():
                c.destroy()
            tk.Label(self.team_box, text="加载失败：%s"
                     % getattr(e, "message", e), bg=T.CARD, fg=T.WARN,
                     font=T.F_SMALL, anchor="w").pack(anchor="w")

        W.run_async(self, work, done, fail)

    def _render_teams(self, role, d):
        for c in self.team_box.winfo_children():
            c.destroy()
        teams = d.get("teams") or []
        head = tk.Frame(self.team_box, bg=T.CARD)
        head.pack(fill="x", pady=(0, 6))
        tk.Label(head, text="%s · %s" % (d.get("roleName") or role,
                                         d.get("allianceName") or "无同盟"),
                 bg=T.CARD, fg=T.INK, font=(T.FONT, 9, "bold"),
                 anchor="w").pack(side="left")
        tk.Label(head, text="共 %d 支队伍" % len(teams), bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(8, 0))

        if not teams:
            tk.Label(self.team_box, text="这个角色还没有队伍记录", bg=T.CARD,
                     fg=T.INK3, font=T.F_SMALL, anchor="w").pack(anchor="w")
            return

        tbl = W.DataTable(self.team_box, [
            ("teamKey", "队伍", 100, "w"),
            ("sideText", "阵营", 60, "center"),
            ("troop", "兵种", 90, "w"),
            ("levelMax", "等级", 50, "e"),
            ("heroesText", "武将", 220, "w"),
            ("skillsText", "战法", 200, "w"),
            ("battleTime", "战报时间", 130, "w"),
        ], height=10, sortable=False, export_name="坐标面板_队伍明细")
        tbl.pack(fill="x", pady=(0, 6))
        rows = []
        for t in teams:
            heros = t.get("heros") or []
            heroes_text = "　".join(
                "%s(%s)" % (h.get("name") or "", h.get("troop") or h.get("troopName") or "")
                for h in heros)
            rows.append({
                "teamKey": t.get("teamKey") or t.get("name") or "—",
                "sideText": {"A": "我方", "B": "敌方"}.get(t.get("side"), t.get("side") or ""),
                "troop": t.get("troop") or "",
                "levelMax": t.get("levelMax") or "",
                "heroesText": heroes_text or "—",
                "skillsText": "、".join(t.get("skillNames") or []) or "—",
                "battleTime": t.get("battleTime") or "",
            })
        tbl.set_rows(rows)
