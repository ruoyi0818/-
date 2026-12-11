# -*- coding: utf-8 -*-
"""队伍查询：按角色名检索阵容，展示武将、战法与宝物。"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W
from .. import grouping as G


class TeamsPage(W.Page):
    title = "队伍查询"
    subtitle = "抓包采集到的阵容档案 · 武将 / 战法 / 宝物"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        # ---- 公开查询（免登录 · 同盟号 · 敌方快照） ----
        pub = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        pub.pack(fill="x", pady=(0, 8))
        pub_in = tk.Frame(pub, bg=T.CARD)
        pub_in.pack(fill="x", padx=14, pady=10)
        self.var_public_mode = tk.BooleanVar(value=True)
        ttk.Checkbutton(pub_in, text="同盟号公开查询",
                        variable=self.var_public_mode,
                        command=self._toggle_public_mode).pack(side="left")
        tk.Label(pub_in, text="同盟号", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left", padx=(12, 4))
        self.var_public_code = tk.StringVar()
        e_pub = ttk.Entry(pub_in, textvariable=self.var_public_code,
                          width=20, font=T.F_BODY)
        e_pub.pack(side="left")
        e_pub.bind("<Return>", lambda ev: self.refresh())
        W.primary_button(pub_in, text="查敌方队伍",
                         command=self.refresh).pack(side="left", padx=(8, 0))
        ttk.Button(pub_in, text="拉取最新",
                   command=self.pull_public).pack(side="left", padx=(6, 0))
        ttk.Button(pub_in, text="用此号入盟",
                   command=self.join_by_code).pack(side="left", padx=(6, 0))
        self.lbl_public = tk.Label(
            pub_in, text="免登录 · 只显示敌方队伍 · 数据为快照",
            bg=T.CARD, fg=T.INK3, font=T.F_TINY)
        self.lbl_public.pack(side="right")

        # ---- 本盟高级查询（登录后可展开使用） ----
        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)

        tk.Label(inner, text="搜索角色", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=26, font=T.F_BODY)
        e.pack(side="left", padx=(6, 12))
        e.bind("<Return>", lambda ev: self.refresh())

        self.var_mine = tk.BooleanVar(value=False)
        ttk.Checkbutton(inner, text="只看本盟", variable=self.var_mine,
                        command=self.refresh).pack(side="left")

        W.primary_button(inner, text="查询",
                   command=self.refresh).pack(side="right")
        self.lbl_info = tk.Label(inner, text="", bg=T.CARD, fg=T.INK3,
                                 font=T.F_TINY)
        self.lbl_info.pack(side="right", padx=(0, 12))

        # ---- 等级筛选 ----
        lv = tk.Frame(bar, bg=T.CARD)
        lv.pack(fill="x", padx=14, pady=(0, 10))
        tk.Label(lv, text="等级", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        tk.Label(lv, text="最低", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(10, 3))
        self.var_min_lv = tk.StringVar()
        e_min = ttk.Entry(lv, textvariable=self.var_min_lv, width=6, font=T.F_BODY)
        e_min.pack(side="left")
        tk.Label(lv, text="最高", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(10, 3))
        self.var_max_lv = tk.StringVar()
        e_max = ttk.Entry(lv, textvariable=self.var_max_lv, width=6, font=T.F_BODY)
        e_max.pack(side="left")
        e_min.bind("<Return>", lambda ev: self.refresh())
        e_max.bind("<Return>", lambda ev: self.refresh())
        tk.Label(lv, text="留空表示不限", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(8, 0))

        # ---- 分组筛选（游戏分组 + 网页自定义分组） ----
        grow = tk.Frame(bar, bg=T.CARD)
        grow.pack(fill="x", padx=14, pady=(0, 10))
        self.gf = W.GroupFilter(grow, height=3, width=26)
        self.gf.pack(side="left", fill="both", expand=True)
        self.lbl_groups = tk.Label(grow, text="", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, anchor="w", width=32)
        self.lbl_groups.pack(side="left", padx=(10, 0))

        # ---- 左右分栏 ----
        panes = tk.Frame(outer, bg=T.BG)
        panes.pack(fill="both", expand=True, pady=(10, 0))

        left = tk.Frame(panes, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE, width=300)
        left.pack(side="left", fill="both")
        left.pack_propagate(False)
        W.section(left, "角色列表", "")
        self.lst = tk.Listbox(left, bd=0, relief="flat", bg="#ffffff",
                              fg=T.INK, font=T.F_BODY, selectmode="browse",
                              activestyle="none", highlightthickness=0,
                              selectbackground=T.BRAND_L,
                              selectforeground=T.BRAND_D)
        self.lst.pack(fill="both", expand=True, padx=12, pady=(0, 12))
        self.lst.bind("<<ListboxSelect>>", self._on_pick)

        right = tk.Frame(panes, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        right.pack(side="left", fill="both", expand=True, padx=(12, 0))
        self.detail_head = W.section(right, "阵容详情", "选择左侧角色查看")
        self.scroll = W.ScrollFrame(right, bg=T.CARD)
        self.scroll.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        self._roles = []
        self._current = None
        self._public_snapshot = False

    # ---------------- 数据 ----------------
    def on_show(self):
        if not self.loaded:
            if self.var_public_mode.get():
                self.lbl_groups.configure(text="公开模式：分组筛选不可用")
                self.gf.set_enabled(False)
            else:
                self._load_groups()
            self.refresh()

    def _toggle_public_mode(self):
        """公开查询 / 本盟高级查询 互斥，避免两套数据源混在一起。"""
        self.loaded = False
        if self.var_public_mode.get():
            self.lbl_public.configure(text="已切到同盟号公开查询 · 无需登录 · 只查敌方",
                                      fg=T.INK3)
            self.lbl_groups.configure(text="公开模式：分组筛选不可用")
            self.gf.set_enabled(False)
        else:
            self.lbl_public.configure(text="本盟高级查询 · 需要登录并加入同盟", fg=T.WARN)
            self._load_groups()
        self.refresh()

    def pull_public(self):
        """按需拉取该同盟号的最新快照；服务端有 60 秒限频。"""
        code = self.var_public_code.get().strip()
        if not code:
            self.toast("请输入同盟号", "err")
            return
        self.busy(True)

        def work():
            return self.api.public_teams_pull(code) or {}

        def done(d):
            self.busy(False)
            self.toast("已拉取：%s 人 / %s 队" % (
                d.get("players", 0), d.get("totalTeams", 0)), "ok")
            self.loaded = False
            self.refresh()

        def fail(e):
            self.busy(False)
            self.toast("拉取失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def join_by_code(self):
        """用公开查询里的同盟号申请入盟（需登录，免会员等级，由建立者审核）。"""
        if not self.api.logged_in:
            self.toast("请先登录后再加入同盟", "err")
            return
        code = self.var_public_code.get().strip()
        if not code:
            self.toast("请输入要加入的同盟号", "err")
            return

        def work():
            self.api.org_lookup(code)
            return self.api.org_join(code) or {}

        def done(d):
            if d.get("pending"):
                self.toast("已提交申请，等待建盟者审核", "ok")
            elif d.get("already"):
                self.toast("你已经在该同盟中", "ok")
            else:
                self.toast("已加入 " + str(d.get("allianceName") or "同盟"), "ok")

        def fail(e):
            self.toast("入盟失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def refresh(self):
        public_mode = bool(self.var_public_mode.get())
        code = self.var_public_code.get().strip()
        if public_mode and not code:
            self.lst.delete(0, "end")
            self._clear_detail()
            W.empty_hint(self.scroll.body, "请输入同盟号，例如 STZB-ARCHV2")
            self.lbl_info.configure(text="")
            self.lbl_public.configure(
                text="免登录 · 只显示敌方队伍 · 数据为快照", fg=T.INK3)
            return
        self.busy(True)
        kw = self.var_kw.get().strip()
        only_mine = self.var_mine.get()
        groups = self.gf.value()
        aid = getattr(self, "_aid", 0)
        min_lv = self.var_min_lv.get().strip()
        max_lv = self.var_max_lv.get().strip()
        api = self.api

        def work():
            if public_mode:
                return api.public_teams(code) or {}
            return api.teams(keyword=kw, groups=groups, aid=aid, only_ours=only_mine,
                             min_level=min_lv, max_level=max_lv)

        def done(d):
            self.busy(False)
            self.loaded = True
            self._public_snapshot = public_mode
            if public_mode:
                items = d.get("players") if isinstance(d, dict) else []
            else:
                items = d.get("content") if isinstance(d, dict) else d
            items = items or []
            self._roles = items
            self.lst.delete(0, "end")
            for r in items:
                mark = "◆ " if r.get("our") else "· "
                self.lst.insert("end", "%s%s  (%d队)" % (mark, r.get("roleName") or "?",
                                                        r.get("teamCount") or 0))
            if public_mode:
                meta = []
                if d.get("allianceName"):
                    meta.append(str(d["allianceName"]))
                if d.get("publicId"):
                    meta.append("号 " + str(d["publicId"]))
                meta.append("敌方 %d 人" % len(items))
                meta.append("队伍 %d" % int(d.get("totalTeams") or 0))
                if d.get("updatedAt"):
                    meta.append("同步于 " + str(d["updatedAt"])[:16])
                self.lbl_public.configure(text=" · ".join(meta), fg=T.INK3)
                self.lbl_info.configure(text="共 %d 名敌方角色" % len(items))
            else:
                self.lbl_info.configure(text="共 %d 名角色" % len(items))
            if items:
                self.lst.selection_set(0)
                self._show(items[0])
            else:
                self._clear_detail()
                W.empty_hint(self.scroll.body, "没有匹配的角色")

        def fail(e):
            self.busy(False)
            self.toast("查询失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _load_groups(self):
        """拉分组选项填进筛选控件。"""
        aid = G.current_aid(self.api)
        if not aid:
            self.lbl_groups.configure(text="当前账号未加入同盟，分组筛选不可用")
            self.gf.set_enabled(False)
            return
        self.gf.set_enabled(True)
        try:
            opts = G.load(self.api, aid)
        except Exception:
            opts = {"game": [], "web": []}
        self.gf.set_options(opts)
        self._aid = aid
        self.lbl_groups.configure(text="游戏分组 %d 个 · 网页分组 %d 个"
                                  % (len(opts.get("game") or []),
                                     len(opts.get("web") or [])))

    def _on_pick(self, e):
        sel = self.lst.curselection()
        if not sel:
            return
        i = sel[0]
        if 0 <= i < len(self._roles):
            self._show(self._roles[i])

    def _clear_detail(self):
        for c in self.scroll.body.winfo_children():
            c.destroy()

    def _show(self, role):
        self._current = role
        self._clear_detail()
        body = self.scroll.body

        head = tk.Frame(body, bg=T.CARD)
        head.pack(fill="x", pady=(2, 10))
        tk.Label(head, text=role.get("roleName") or "?", bg=T.CARD, fg=T.INK,
                 font=(T.FONT, 13, "bold")).pack(anchor="w")
        sub = "　".join([x for x in [
            role.get("allianceName") or "",
            "%d 支队伍" % (role.get("teamCount") or 0),
            ("最近出战 " + role.get("lastBattle")) if role.get("lastBattle") else "",
        ] if x])
        tk.Label(head, text=sub, bg=T.CARD, fg=T.INK2, font=T.F_SMALL).pack(anchor="w",
                                                                           pady=(3, 0))

        # 公开快照是按同盟号整包拉取的，没有当前登录账号的交换比视角；
        # 只有本盟高级查询（登录态）才请求 /teams/exchange，避免免登录模式吃 401。
        if not getattr(self, "_public_snapshot", False):
            self._show_exchange(body, role)

        for t in role.get("teams") or []:
            self._team_card(body, t)

    def _show_exchange(self, body, role):
        key = role.get("roleKey") or role.get("roleName") or ""
        if not key:
            return
        card = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="x", pady=(0, 10))
        pad = tk.Frame(card, bg=T.CARD)
        pad.pack(fill="x", padx=12, pady=10)
        W.section(pad, "交换比（按本盟参战视角）",
                  "胜率交换比 = 胜场/负场 · 兵力交换比 = 敌损/我损")
        grid = tk.Frame(pad, bg=T.CARD)
        grid.pack(fill="x", pady=(6, 0))
        cols = [("day", "今日"), ("week", "本周"), ("season", "赛季")]
        labels = ["", "胜率交换比", "兵力交换比", "战绩 (胜/负/平)"]
        for c, lab in enumerate(labels):
            tk.Label(grid, text=lab, bg=T.CARD, fg=(T.INK if c == 0 else T.INK3),
                     font=(T.FONT, 10, "bold") if c == 0 else T.F_TINY).grid(
                row=0, column=c, padx=10, sticky="w")
        cells = {}
        for c, (k, title) in enumerate(cols, start=1):
            tk.Label(grid, text=title, bg=T.CARD, fg=T.INK,
                     font=(T.FONT, 10, "bold")).grid(row=0, column=c, padx=10, sticky="w")
            cells[k] = {
                "win": tk.Label(grid, text="…", bg=T.CARD, fg=T.INK, font=T.F_BODY),
                "troop": tk.Label(grid, text="…", bg=T.CARD, fg=T.INK, font=T.F_BODY),
                "rec": tk.Label(grid, text="", bg=T.CARD, fg=T.INK3, font=T.F_TINY),
            }
            cells[k]["win"].grid(row=1, column=c, padx=10, sticky="w")
            cells[k]["troop"].grid(row=2, column=c, padx=10, sticky="w")
            cells[k]["rec"].grid(row=3, column=c, padx=10, sticky="w")

        def work():
            return self.api.role_exchange(key)

        def fill(ex):
            wins = (ex or {}).get("windows") or {}
            for k in cells:
                w = wins.get(k, {}).get("all", {})
                we = w.get("winExchange")
                te = w.get("troopExchange")
                nb = w.get("battles") or 0
                cells[k]["win"].configure(text=self._fmt_ex(we, "win") if nb else "—",
                                         fg=T.POS if (we or 0) >= 1 else T.WARN)
                cells[k]["troop"].configure(text=self._fmt_ex(te, "troop") if nb else "—",
                                           fg=T.POS if (te or 0) >= 1 else T.WARN)
                cells[k]["rec"].configure(text="%d / %d / %d" % (
                    w.get("win", 0), w.get("lose", 0), w.get("draw", 0)))

        def fail(e):
            for k in cells:
                cells[k]["win"].configure(text="获取失败")

        W.run_async(self, work, fill, fail)

    @staticmethod
    def _fmt_ex(v, kind="win"):
        if v is None:
            return "∞·无损" if kind == "troop" else "∞"
        return "%.2f" % v

    def _team_card(self, parent, t):
        card = tk.Frame(parent, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="x", pady=(0, 10))
        pad = tk.Frame(card, bg=T.CARD)
        pad.pack(fill="x", padx=12, pady=10)

        line = tk.Frame(pad, bg=T.CARD)
        line.pack(fill="x")
        tk.Label(line, text=t.get("teamKey") or "未知阵容", bg=T.CARD, fg=T.INK,
                 font=(T.FONT, 10, "bold")).pack(side="left")
        side = {"attack": "进攻", "defend": "防守"}.get(t.get("side"), "")
        if side:
            tk.Label(line, text=side, bg=T.BRAND_L, fg=T.BRAND_D, font=T.F_TINY,
                     padx=6).pack(side="left", padx=(8, 0))
        if t.get("demolish"):
            tk.Label(line, text="拆迁队", bg=T.GOLD_L, fg=T.GOLD, font=T.F_TINY,
                     padx=6).pack(side="left", padx=(6, 0))
        tk.Label(line, text="Lv.%s · %s" % (t.get("levelMax") or "—",
                                           t.get("troop") or ""),
                 bg=T.CARD, fg=T.INK2, font=T.F_TINY).pack(side="right")

        # 武将
        heroes = t.get("heros") or []
        if heroes:
            grid = tk.Frame(pad, bg=T.CARD)
            grid.pack(fill="x", pady=(8, 0))
            for i, h in enumerate(heroes[:3]):
                cell = tk.Frame(grid, bg="#ffffff", highlightthickness=1,
                                highlightbackground=T.LINE)
                cell.pack(side="left", fill="both", expand=True,
                          padx=(0, 6) if i < 2 else 0)

                cp = tk.Frame(cell, bg="#ffffff")
                cp.pack(fill="both", expand=True, padx=8, pady=7)

                top = tk.Frame(cp, bg="#ffffff")
                top.pack(fill="x")
                nm = (h.get("name") or "?").split("|")[0]
                tk.Label(top, text=nm, bg="#ffffff", fg=T.INK,
                         font=(T.FONT, 9, "bold")).pack(side="left")
                tk.Label(top, text="Lv.%s" % (h.get("level") or "—"), bg="#ffffff",
                         fg=T.INK2, font=T.F_TINY).pack(side="right")

                pos = (h.get("pos") or "").replace("|", "")
                nat = (h.get("nation") or "")
                troop = (h.get("troopSystem") or "")
                meta = "　".join([x for x in [pos, nat, troop] if x])
                if meta:
                    tk.Label(cp, text=meta, bg="#ffffff", fg=T.INK3,
                             font=T.F_TINY, anchor="w").pack(fill="x", pady=(2, 4))

                for s in (h.get("skills") or [])[:3]:
                    sn = (s.get("name") or "").split("|")[0] if isinstance(s, dict) else str(s)
                    sl = s.get("level") if isinstance(s, dict) else ""
                    row = tk.Frame(cp, bg="#ffffff")
                    row.pack(fill="x")
                    tk.Label(row, text="· " + sn, bg="#ffffff", fg=T.INK2,
                             font=T.F_TINY, anchor="w").pack(side="left")
                    if sl:
                        tk.Label(row, text=str(sl), bg="#ffffff", fg=T.INK3,
                                 font=T.F_TINY).pack(side="right")

        # 战法汇总
        skills = t.get("skillNames") or []
        if skills:
            srow = tk.Frame(pad, bg=T.CARD)
            srow.pack(fill="x", pady=(6, 0))
            tk.Label(srow, text="战法", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="left", padx=(0, 6))
            tk.Label(srow, text=" / ".join([str(s).split("|")[0] for s in skills[:9]]),
                     bg=T.CARD, fg=T.INK2, font=T.F_TINY,
                     anchor="w", justify="left", wraplength=520).pack(side="left", fill="x")

        gears = t.get("gearNames") or []
        if gears:
            grow = tk.Frame(pad, bg=T.CARD)
            grow.pack(fill="x", pady=(3, 0))
            tk.Label(grow, text="宝物", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="left", padx=(0, 6))
            tk.Label(grow, text=" / ".join([str(g).split("|")[0] for g in gears]),
                     bg=T.CARD, fg=T.GOLD, font=T.F_TINY, anchor="w").pack(side="left")
