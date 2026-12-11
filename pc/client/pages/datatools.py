# -*- coding: utf-8 -*-
"""数据工具：同盟数据管理器的 6 个子页合并到一个 Notebook 里。

  1) 开荒检测     GET /game/teamUser/kai
  2) 分组武勋     GET /game/teamUser/data + GET /game/teamUser/groupWu?date=
  3) 开荒上榜     GET /game/24hLeaderboard + /photo + /photo/2
  4) 玩家胜率     GET /api/platform/win-rate  → players
  5) 队伍胜率     GET /api/platform/win-rate  → teams
  6) 阵容对位     GET /game/lineups/facets + /summary + /detail + /recommendations

另外「本盟口径」的三个栏目（开荒检测 / 分组武勋 / 开荒上榜）也能走
GET /api/platform/alliances/:id/sidebar-stats?kind=…，需要登录且已绑定同盟。
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class DataToolsPage(W.Page):
    title = "数据工具"
    subtitle = "开荒 · 武勋 · 胜率 · 阵容对位"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        nb = ttk.Notebook(outer)
        nb.pack(fill="both", expand=True)
        self.nb = nb

        self.tab_kai = tk.Frame(nb, bg=T.BG)
        self.tab_group = tk.Frame(nb, bg=T.BG)
        self.tab_lb = tk.Frame(nb, bg=T.BG)
        self.tab_pwin = tk.Frame(nb, bg=T.BG)
        self.tab_twin = tk.Frame(nb, bg=T.BG)
        self.tab_lineup = tk.Frame(nb, bg=T.BG)
        for frame, name in ((self.tab_kai, "开荒检测"),
                            (self.tab_group, "分组武勋"),
                            (self.tab_lb, "开荒上榜"),
                            (self.tab_pwin, "玩家胜率"),
                            (self.tab_twin, "队伍胜率"),
                            (self.tab_lineup, "阵容对位")):
            nb.add(frame, text=name)

        self._build_kai()
        self._build_group()
        self._build_lb()
        self._build_pwin()
        self._build_twin()
        self._build_lineup()

    # ---------------- 通用小工具 ----------------
    def _toolbar(self, parent, right=None):
        row = tk.Frame(parent, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        row.pack(fill="x", pady=(0, 8))
        inner = tk.Frame(row, bg=T.CARD)
        inner.pack(fill="x", padx=12, pady=7)
        lbl = tk.Label(inner, text="", bg=T.CARD, fg=T.INK3, font=T.F_SMALL)
        lbl.pack(side="left")
        if right:
            right(inner, lbl)
        return lbl

    # ---------------- 1) 开荒检测 ----------------
    def _build_kai(self):
        pad = tk.Frame(self.tab_kai, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            self.var_kai_scope = tk.StringVar(value="全站")
            W.combo(inner, ["全站", "本盟"], width=6,
                    textvariable=self.var_kai_scope).pack(side="right")
            W.btn(inner, "刷新", self._load_kai).pack(side="right", padx=(0, 6))

        self.lbl_kai = self._toolbar(pad, right)
        self.tbl_kai = W.DataTable(pad, [
            ("name", "成员", 130, "w"),
            ("group", "分组", 90, "w"),
            ("joinTimeStr", "入盟时间", 140, "w"),
            ("power", "当前战力", 100, "e"),
            ("cha1", "较上期", 90, "e"),
            ("joinTimeStr1", "上期时间", 120, "w"),
            ("cha2", "较上上期", 90, "e"),
            ("cha3", "较上三期", 90, "e"),
        ], height=16, export_name="开荒检测")
        self.tbl_kai.pack(fill="both", expand=True)

    def _load_kai(self):
        api = self.api
        scope = self.var_kai_scope.get()
        self.lbl_kai.configure(text="加载中…")

        def work():
            if scope == "本盟":
                aid = (api.current_alliance() or {}).get("id")
                if not aid:
                    raise RuntimeError("当前账号未绑定同盟，无法按本盟口径查询")
                d = api.sidebar_stats(aid, "kai")
                return (d or {}).get("rows") or []
            return api.team_user_kai()

        def done(rows):
            out = []
            for r in rows or []:
                x = dict(r)
                x["power"] = "{:,}".format(int(r.get("power") or 0))
                for k in ("cha1", "cha2", "cha3"):
                    x[k] = "{:,}".format(int(r.get(k) or 0))
                out.append(x)
            self.tbl_kai.set_rows(out)
            self.lbl_kai.configure(text="共 %d 行（%s口径）" % (len(out), scope))

        def fail(e):
            self.lbl_kai.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 2) 分组武勋 ----------------
    def _build_group(self):
        pad = tk.Frame(self.tab_group, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            self.var_gw_date = tk.StringVar(value="")
            self.var_gw_scope = tk.StringVar(value="全站")
            W.combo(inner, ["全站", "本盟"], width=6,
                    textvariable=self.var_gw_scope).pack(side="right")
            self.cb_gw_date = W.combo(inner, [], width=16,
                                       textvariable=self.var_gw_date)
            self.cb_gw_date.pack(side="right", padx=(0, 6))
            W.btn(inner, "刷新", self._load_group).pack(side="right", padx=(0, 6))

        self.lbl_group = self._toolbar(pad, right)
        self.tbl_group = W.DataTable(pad, [
            ("groupName", "分组", 120, "w"),
            ("totalWuText", "总武勋", 120, "e"),
            ("aveTotalWuText", "人均武勋", 120, "e"),
            ("memberCount", "人数", 80, "e"),
        ], height=16, export_name="分组武勋")
        self.tbl_group.pack(fill="both", expand=True)

    def _load_group_dates(self):
        api = self.api

        def work():
            return api.team_user_dates()

        def done(dates):
            values = [x.get("data") for x in (dates or []) if x.get("data")]
            try:
                self.cb_gw_date.configure(values=values)
                if values and not self.var_gw_date.get():
                    self.var_gw_date.set(values[0])
            except Exception:
                pass
            self._load_group()

        W.run_async(self, work, done, None)

    def _load_group(self):
        api = self.api
        date = self.var_gw_date.get().strip()
        scope = self.var_gw_scope.get()
        self.lbl_group.configure(text="加载中…")

        def work():
            if scope == "本盟":
                aid = (api.current_alliance() or {}).get("id")
                if not aid:
                    raise RuntimeError("当前账号未绑定同盟，无法按本盟口径查询")
                return api.sidebar_stats(aid, "groupWu", date=date) or {}
            if not date:
                return {"rows": [], "date": ""}
            return {"rows": api.team_user_group_wu(date), "date": date}

        def done(d):
            rows = (d or {}).get("rows") or []
            out = []
            for r in rows:
                x = dict(r)
                x["totalWuText"] = "{:,}".format(int(r.get("totalWu") or 0))
                x["aveTotalWuText"] = "{:,}".format(int(r.get("aveTotalWu") or 0))
                out.append(x)
            self.tbl_group.set_rows(out)
            self.lbl_group.configure(
                text="日期 %s · 共 %d 个分组（%s口径）"
                     % ((d or {}).get("date") or date or "—", len(out), scope))

        def fail(e):
            self.lbl_group.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 3) 开荒上榜 ----------------
    def _build_lb(self):
        pad = tk.Frame(self.tab_lb, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            self.var_lb_cat = tk.StringVar(value="all")
            W.combo(inner, ["all", "photo1", "photo2"], width=8,
                    textvariable=self.var_lb_cat).pack(side="right")
            W.btn(inner, "刷新", self._load_lb).pack(side="right", padx=(0, 6))

        self.lbl_lb = self._toolbar(pad, right)
        self.tbl_lb = W.DataTable(pad, [
            ("number", "名次", 60, "e"),
            ("name", "玩家", 140, "w"),
            ("group", "分组", 100, "w"),
            ("regionName", "州", 80, "center"),
            ("power", "战力", 100, "e"),
            ("category", "榜单", 80, "center"),
        ], height=18, export_name="开荒上榜")
        self.tbl_lb.pack(fill="both", expand=True)

    def _load_lb(self):
        api = self.api
        cat = self.var_lb_cat.get()
        self.lbl_lb.configure(text="加载中…")

        def work():
            return api.leaderboard(cat)

        def done(rows):
            out = []
            for r in rows or []:
                x = dict(r)
                x["power"] = "{:,}".format(int(r.get("power") or 0))
                out.append(x)
            self.tbl_lb.set_rows(out)
            self.lbl_lb.configure(text="共 %d 行（%s）" % (len(out), cat))

        def fail(e):
            self.lbl_lb.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 4) 玩家胜率 ----------------
    def _build_pwin(self):
        pad = tk.Frame(self.tab_pwin, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            self.var_pw_kw = tk.StringVar()
            e = ttk.Entry(inner, textvariable=self.var_pw_kw, width=16, font=T.F_BODY)
            e.pack(side="right")
            e.bind("<Return>", lambda ev: self._load_pwin())
            W.btn(inner, "筛选", self._load_pwin).pack(side="right", padx=(0, 6))

        self.lbl_pwin = self._toolbar(pad, right)
        self.tbl_pwin = W.DataTable(pad, [
            ("player", "玩家", 130, "w"),
            ("battles", "场次", 70, "e"),
            ("win", "胜", 60, "e"),
            ("draw", "平", 60, "e"),
            ("lose", "负", 60, "e"),
            ("winRateText", "胜率", 70, "e"),
            ("drawRateText", "平率", 70, "e"),
            ("loseRateText", "负率", 70, "e"),
            ("avgTroopsText", "均兵力", 90, "e"),
            ("avgLevel", "均等级", 70, "e"),
            ("lastTime", "最近", 130, "w"),
        ], height=18, export_name="玩家胜率")
        self.tbl_pwin.pack(fill="both", expand=True)

    def _load_pwin(self):
        api = self.api
        kw = self.var_pw_kw.get().strip().lower()
        self.lbl_pwin.configure(text="加载中…")

        def work():
            return api.win_rate()

        def done(d):
            rows = (d or {}).get("players") or []
            out = []
            for r in rows:
                if kw and kw not in str(r.get("player") or "").lower():
                    continue
                x = dict(r)
                x["winRateText"] = "%.1f%%" % (r.get("winRate") or 0)
                x["drawRateText"] = "%.1f%%" % (r.get("drawRate") or 0)
                x["loseRateText"] = "%.1f%%" % (r.get("loseRate") or 0)
                x["avgTroopsText"] = "{:,}".format(int(r.get("avgTroops") or 0))
                out.append(x)
            self.tbl_pwin.set_rows(out)
            self.lbl_pwin.configure(text="共 %d 行（共 %d 名玩家）"
                                    % (len(out), len(rows)))

        def fail(e):
            self.lbl_pwin.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 5) 队伍胜率 ----------------
    def _build_twin(self):
        pad = tk.Frame(self.tab_twin, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            self.var_tw_kw = tk.StringVar()
            e = ttk.Entry(inner, textvariable=self.var_tw_kw, width=16, font=T.F_BODY)
            e.pack(side="right")
            e.bind("<Return>", lambda ev: self._load_twin())
            W.btn(inner, "筛选", self._load_twin).pack(side="right", padx=(0, 6))

        self.lbl_twin = self._toolbar(pad, right)
        self.tbl_twin = W.DataTable(pad, [
            ("team", "队伍", 260, "w"),
            ("battles", "场次", 70, "e"),
            ("win", "胜", 60, "e"),
            ("draw", "平", 60, "e"),
            ("lose", "负", 60, "e"),
            ("winRateText", "胜率", 70, "e"),
            ("drawRateText", "平率", 70, "e"),
            ("loseRateText", "负率", 70, "e"),
            ("avgTroopsText", "均兵力", 90, "e"),
            ("avgLevel", "均等级", 70, "e"),
            ("lastTime", "最近", 130, "w"),
        ], height=18, export_name="队伍胜率")
        self.tbl_twin.pack(fill="both", expand=True)

    def _load_twin(self):
        api = self.api
        kw = self.var_tw_kw.get().strip().lower()
        self.lbl_twin.configure(text="加载中…")

        def work():
            return api.win_rate()

        def done(d):
            rows = (d or {}).get("teams") or []
            out = []
            for r in rows:
                team = str(r.get("team") or "")
                if kw and kw not in team.lower():
                    continue
                x = dict(r)
                x["winRateText"] = "%.1f%%" % (r.get("winRate") or 0)
                x["drawRateText"] = "%.1f%%" % (r.get("drawRate") or 0)
                x["loseRateText"] = "%.1f%%" % (r.get("loseRate") or 0)
                x["avgTroopsText"] = "{:,}".format(int(r.get("avgTroops") or 0))
                out.append(x)
            self.tbl_twin.set_rows(out)
            self.lbl_twin.configure(text="共 %d 行（共 %d 支队伍）"
                                    % (len(out), len(rows)))

        def fail(e):
            self.lbl_twin.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 6) 阵容对位 ----------------
    def _build_lineup(self):
        pad = tk.Frame(self.tab_lineup, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            self.var_lu_enemy = tk.StringVar(value="")
            self.var_lu_our = tk.StringVar(value="")
            self.var_lu_min = tk.StringVar(value="1")
            W.combo(inner, ["1", "2", "5", "10"], width=5,
                    textvariable=self.var_lu_min).pack(side="right")
            tk.Label(inner, text="最少样本", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="right", padx=(6, 2))
            # 服务端 pickFilters 只认 ourAlliance / enemyAlliance 两个参数，
            # 传 alliance 会被忽略，所以这里与网页端 luOur / luEnemy 对齐。
            self.cb_lu_enemy = W.combo(inner, [], width=14,
                                        textvariable=self.var_lu_enemy)
            self.cb_lu_enemy.pack(side="right", padx=(0, 6))
            tk.Label(inner, text="敌方同盟", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="right", padx=(0, 2))
            self.cb_lu_our = W.combo(inner, [], width=14,
                                      textvariable=self.var_lu_our)
            self.cb_lu_our.pack(side="right", padx=(0, 6))
            tk.Label(inner, text="我方同盟", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="right", padx=(0, 2))
            W.btn(inner, "刷新", self._load_lineup).pack(side="right", padx=(0, 6))

        self.lbl_lineup = self._toolbar(pad, right)
        split = tk.Frame(pad, bg=T.BG)
        split.pack(fill="both", expand=True)
        left = tk.Frame(split, bg=T.BG)
        left.pack(side="left", fill="both", expand=True)
        rightb = tk.Frame(split, bg=T.BG, width=360)
        rightb.pack(side="left", fill="both", padx=(8, 0))
        rightb.pack_propagate(False)

        self.tbl_lu = W.DataTable(left, [
            ("heroesText", "敌方阵容", 250, "w"),
            ("battles", "场次", 60, "e"),
            ("winRateText", "我方胜率", 80, "e"),
            ("drawRateText", "平率", 60, "e"),
            ("loseRateText", "负率", 60, "e"),
            ("scoreText", "评分", 60, "e"),
            ("avgTroopsText", "均兵力", 90, "e"),
            ("avgLevel", "均等级", 70, "e"),
            ("playersText", "出现玩家", 160, "w"),
        ], height=16, on_double=self._lu_detail, export_name="阵容对位")
        self.tbl_lu.pack(fill="both", expand=True)

        dcard = tk.Frame(rightb, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        dcard.pack(fill="both", expand=True)
        W.section(dcard, "对位详情", "双击左侧阵容查看")
        self.lu_detail_box = tk.Frame(dcard, bg=T.CARD)
        self.lu_detail_box.pack(fill="both", expand=True, padx=12, pady=(0, 12))
        W.empty_hint(self.lu_detail_box, "选择一个敌方阵容",
                     "双击查看我方常用阵容与对位统计")

        rcard = tk.Frame(rightb, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        rcard.pack(fill="both", expand=True, pady=(8, 0))
        W.section(rcard, "既有推荐", "GET /game/lineups/recommendations")
        self.lu_rec_box = tk.Frame(rcard, bg=T.CARD)
        self.lu_rec_box.pack(fill="both", expand=True, padx=12, pady=(0, 12))
        W.empty_hint(self.lu_rec_box, "暂无推荐记录")

    def _load_lineup(self):
        api = self.api
        self.lbl_lineup.configure(text="加载中…")
        # work 跑在后台线程，不能读 Tk 变量（会抛 main thread is not in main loop），
        # 所以先在主线程把筛选值取出来。
        our = self.var_lu_our.get().strip()
        enemy = self.var_lu_enemy.get().strip()
        min_sample = self.var_lu_min.get().strip() or "1"

        def work():
            facets = api.lineups_facets()
            summary = api.lineups_summary(
                ourAlliance=our,
                enemyAlliance=enemy,
                minSample=min_sample)
            recs = api.lineups_recommendations()
            return facets, summary, recs

        def done(res):
            facets, summary, recs = res
            try:
                values = [a.get("name") for a in (facets or {}).get("alliances") or []]
                self.cb_lu_our.configure(values=values)
                self.cb_lu_enemy.configure(values=values)
            except Exception:
                pass
            lineups = (summary or {}).get("lineups") or []
            out = []
            for l in lineups:
                heroes = l.get("heroes") or []
                x = dict(l)
                x["heroesText"] = " / ".join(
                    "%s(%s)" % (h.get("heroName") or h.get("name") or "",
                                h.get("posName") or "") for h in heroes)
                x["winRateText"] = "%.1f%%" % (l.get("winRate") or 0)
                x["drawRateText"] = "%.1f%%" % (l.get("drawRate") or 0)
                x["loseRateText"] = "%.1f%%" % (l.get("loseRate") or 0)
                x["scoreText"] = "%.1f%%" % (l.get("score") or 0)
                x["avgTroopsText"] = "{:,}".format(int(l.get("avgTroops") or 0))
                x["playersText"] = "、".join(l.get("players") or [])[:40]
                out.append(x)
            self.tbl_lu.set_rows(out)
            stats = (summary or {}).get("stats") or {}
            self.lbl_lineup.configure(
                text="共 %d 个阵容 · 样本 %s 场%s"
                     % (len(out), stats.get("battles", "—"),
                        (" · %s" % stats.get("dateFrom")) if stats.get("dateFrom") else ""))
            self._render_recs(recs)

        def fail(e):
            self.lbl_lineup.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _lu_detail(self, row):
        key = row.get("key")
        if not key:
            return
        api = self.api
        # work 跑在后台线程，不能读 Tk 变量
        our = self.var_lu_our.get().strip()
        enemy = self.var_lu_enemy.get().strip()

        def work():
            return api.lineups_detail(
                key=key,
                ourAlliance=our,
                enemyAlliance=enemy)

        def done(d):
            self._render_lu_detail(d or {})

        def fail(e):
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_lu_detail(self, d):
        for c in self.lu_detail_box.winfo_children():
            c.destroy()
        lineups = d.get("lineups") or []
        if not lineups:
            tk.Label(self.lu_detail_box, text="没有明细数据", bg=T.CARD,
                     fg=T.INK3, font=T.F_SMALL, anchor="w").pack(anchor="w")
            return
        for l in lineups[:8]:
            heroes = l.get("heroes") or []
            box = tk.Frame(self.lu_detail_box, bg=T.CARD)
            box.pack(fill="x", pady=(0, 8))
            tk.Label(box, text="敌方：%s" % " / ".join(
                "%s(%s)" % (h.get("heroName") or "", h.get("posName") or "")
                for h in heroes), bg=T.CARD, fg=T.INK, font=T.F_SMALL,
                anchor="w", wraplength=320, justify="left").pack(fill="x")
            ours = l.get("ourLineups") or l.get("ours") or []
            for o in ours[:4]:
                oh = o.get("heroes") or []
                tk.Label(box, text="我方：%s · %d 场" % (
                    " / ".join("%s(%s)" % (h.get("heroName") or "",
                                           h.get("posName") or "") for h in oh),
                    o.get("battles") or 0), bg=T.CARD, fg=T.INK2, font=T.F_TINY,
                    anchor="w", wraplength=320, justify="left").pack(fill="x")

    def _render_recs(self, recs):
        for c in self.lu_rec_box.winfo_children():
            c.destroy()
        items = (recs or {}).get("items") or []
        stats = (recs or {}).get("stats") or {}
        if not items:
            tk.Label(self.lu_rec_box, text="暂无推荐记录", bg=T.CARD, fg=T.INK3,
                     font=T.F_SMALL, anchor="w").pack(anchor="w")
        else:
            for it in items[:12]:
                row = tk.Frame(self.lu_rec_box, bg=T.CARD)
                row.pack(fill="x", pady=(0, 6))
                tk.Label(row, text="%s VS %s" % (it.get("ourName") or "我方",
                                                it.get("enemyName") or "敌方"),
                         bg=T.CARD, fg=T.INK, font=T.F_TINY,
                         anchor="w", wraplength=320, justify="left").pack(fill="x")
                tk.Label(row, text="模拟胜率 %.1f%% · %d 局 · %s"
                         % (it.get("simWinRate") or 0, it.get("runs") or 0,
                            it.get("status") or ""),
                         bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                         anchor="w").pack(fill="x")
        if stats:
            tk.Label(self.lu_rec_box,
                     text="推荐 %s 条 · 已验证 %s · 命中率 %s%%"
                          % (stats.get("total", 0), stats.get("verified", 0),
                             stats.get("hitRate", 0)),
                     bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                     anchor="w").pack(anchor="w", pady=(6, 0))

    # ---------------- 生命周期 ----------------
    def on_show(self):
        if not self.loaded:
            self.loaded = True
            self._load_kai()
            self._load_group_dates()
            self._load_lb()
            self._load_pwin()
            self._load_twin()
            self._load_lineup()

    def refresh(self):
        self._load_kai()
        self._load_group()
        self._load_lb()
        self._load_pwin()
        self._load_twin()
        self._load_lineup()
