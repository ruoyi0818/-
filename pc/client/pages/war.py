# -*- coding: utf-8 -*-
"""攻城战报 / 土地战报：按城市统计攻城输出、拆迁与参战数量，
以及「成员每日攻城统计」（坐标可填范围 / 单点，留空 = 全部战报）。

对应网页端「攻城战报/土地战报」栏目：
  GET    /game/battleReport/city            城市 / 关卡页签
  GET    /game/battleReport?name=xxx        该目标下的攻城明细
  GET    /api/platform/alliances/:id/siege-daily
  POST   /api/platform/alliances/:id/siege-daily/save   每日一存
  DELETE /api/platform/alliances/:id/siege-daily         删除分组存档
"""

import tkinter as tk

from tkinter import ttk, messagebox

from .. import theme as T
from .. import widgets as W
from .. import grouping as G


def _today():
    import datetime
    return datetime.date.today().isoformat()


class WarPage(W.Page):
    title = "攻城战报"
    subtitle = "攻城输出 · 拆迁统计 · 每日存档"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))
        self.outer = outer

        # ================= 战报统计 =================
        c1 = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                      highlightbackground=T.LINE)
        c1.pack(fill="both", expand=True)

        def _ops(row):
            W.primary_button(row, "查询", self._load_war).pack(side="right")
            tk.Label(row, text="最大总数量", bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY).pack(side="right", padx=(10, 4))
            self.e_max = ttk.Entry(row, width=8, font=T.F_BODY)
            self.e_max.pack(side="right")
            tk.Label(row, text="最小总数量", bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY).pack(side="right", padx=(10, 4))
            self.e_min = ttk.Entry(row, width=8, font=T.F_BODY)
            self.e_min.pack(side="right")
            tk.Label(row, text="分组", bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY).pack(side="right", padx=(10, 4))
            self.var_wgroup = tk.StringVar(value="")
            self.cb_wgroup = W.combo(row, [""], width=12, textvariable=self.var_wgroup)
            self.cb_wgroup.pack(side="right")

        W.section(c1, "战报统计", "按城市与分组统计攻城输出、拆迁与参战数量",
                  right=_ops)

        # 城市页签（可点击切换）
        self.tabs = tk.Frame(c1, bg=T.CARD)
        self.tabs.pack(fill="x", padx=14, pady=(0, 8))
        self.lbl_tabs = tk.Label(self.tabs, text="加载城市列表…", bg=T.CARD,
                                  fg=T.INK3, font=T.F_TINY, anchor="w")
        self.lbl_tabs.pack(side="left")
        self._cities = []
        self._city_btns = []

        self.tbl_war = W.DataTable(c1, [
            ("idx", "#", 46, "center"),
            ("group", "分组", 96, "w"),
            ("attackName", "名称", 160, "w"),
            ("slz", "势力值", 90, "e"),
            ("sumNum", "总数量", 90, "e"),
            ("gjnum", "输出数量", 90, "e"),
            ("cqNum", "拆迁数量", 90, "e"),
        ], height=9)
        self.tbl_war.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        # ================= 成员每日攻城统计 =================
        c2 = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                      highlightbackground=T.LINE)
        c2.pack(fill="both", expand=True, pady=(12, 0))

        W.section(c2, "成员每日攻城统计", "打到「守城精兵」的战报记为拆迁；每日一存会写入存档表")

        r1 = tk.Frame(c2, bg=T.CARD)
        r1.pack(fill="x", padx=14, pady=(0, 6))
        tk.Label(r1, text="日期", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.e_date = ttk.Entry(r1, width=12, font=T.F_BODY)
        self.e_date.insert(0, _today())
        self.e_date.pack(side="left", padx=(6, 14))
        tk.Label(r1, text="坐标", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_cmode = tk.StringVar(value="全部战报")
        cb_mode = W.combo(r1, ["全部战报", "坐标范围", "单个坐标"],
                           width=10, textvariable=self.var_cmode)
        cb_mode.pack(side="left", padx=(6, 8))
        cb_mode.bind("<<ComboboxSelected>>", lambda e: self._sync_coord())

        # 坐标输入单独放一个容器，切换模式时只动它内部，不打乱整行顺序
        self.coord_box = tk.Frame(r1, bg=T.CARD)
        self.coord_box.pack(side="left", padx=(0, 12))
        self.e_x1 = ttk.Entry(self.coord_box, width=7, font=T.F_BODY)
        self.e_y1 = ttk.Entry(self.coord_box, width=7, font=T.F_BODY)
        self.e_x2 = ttk.Entry(self.coord_box, width=7, font=T.F_BODY)
        self.e_y2 = ttk.Entry(self.coord_box, width=7, font=T.F_BODY)

        acts = tk.Frame(r1, bg=T.CARD)
        acts.pack(side="left")
        W.primary_button(acts, "统计", self._load_daily).pack(side="left")
        W.btn(acts, "每日一存", self._save_daily).pack(side="left", padx=(8, 0))
        W.btn(acts, "删除分组存档", self._del_daily, danger=True).pack(side="left", padx=(8, 0))

        # 分组多选
        grow = tk.Frame(c2, bg=T.CARD)
        grow.pack(fill="x", padx=14, pady=(0, 8))
        self.gf = W.GroupFilter(grow, height=3, width=24)
        self.gf.pack(side="left", fill="both", expand=True)
        self.lbl_groups = tk.Label(grow, text="", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, anchor="w", width=30)
        self.lbl_groups.pack(side="left", padx=(10, 0))

        self.lbl_daily = tk.Label(c2, text="", bg=T.CARD, fg=T.INK2,
                                  font=T.F_SMALL, anchor="w")
        self.lbl_daily.pack(fill="x", padx=14, pady=(0, 4))
        self.tbl_daily = W.DataTable(c2, [
            ("name", "成员", 130, "w"),
            ("group", "分组", 130, "w"),
            ("attacks", "当天进攻次数", 100, "center"),
            ("reports", "战报数量", 90, "center"),
            ("demolish", "拆迁", 70, "center"),
            ("main", "主力", 70, "center"),
            ("cities", "涉及目标", 280, "w"),
        ], height=10)
        self.tbl_daily.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        self._city_name = ""
        self._daily_rows = []
        self._sync_coord()

    # ---------------- 坐标输入 ----------------
    def _sync_coord(self):
        mode = self.var_cmode.get()
        is_range = mode == "坐标范围"
        is_point = mode == "单个坐标"
        for w in (self.e_x1, self.e_y1, self.e_x2, self.e_y2):
            w.pack_forget()
        if is_range or is_point:
            self.e_x1.pack(side="left", padx=(0, 6))
            self.e_y1.pack(side="left", padx=(0, 10))
        if is_range:
            self.e_x2.pack(side="left", padx=(0, 6))
            self.e_y2.pack(side="left", padx=(0, 12))

    def _coord_value(self):
        mode = self.var_cmode.get()
        try:
            if mode == "坐标范围":
                x1 = float(self.e_x1.get())
                y1 = float(self.e_y1.get())
                x2 = float(self.e_x2.get())
                y2 = float(self.e_y2.get())
                return "%g,%g~%g,%g" % (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))
            if mode == "单个坐标":
                return "%g,%g" % (float(self.e_x1.get()), float(self.e_y1.get()))
        except Exception:
            return ""
        return ""

    # ---------------- 生命周期 ----------------
    def on_show(self):
        if not self.loaded:
            self._load_cities()

    def refresh(self):
        self._load_cities()

    def _render_city_tabs(self, names):
        """把城市列表摆成一排可点击的小按钮。"""
        for b in self._city_btns:
            try:
                b.destroy()
            except Exception:
                pass
        self._city_btns = []
        for nm in names:
            active = nm == self._city_name
            b = tk.Button(self.tabs, text=nm, relief="flat", bd=0,
                          bg=(T.BRAND_L if active else T.CARD),
                          fg=(T.BRAND_D if active else T.INK2),
                          activebackground=T.BRAND_L, activeforeground=T.BRAND_D,
                          font=T.F_SMALL, cursor="hand2", padx=10, pady=3)
            b.pack(side="left", padx=(0, 6))
            b.bind("<Button-1>", lambda e, n=nm: self._pick_city(n))
            self._city_btns.append(b)

    def _pick_city(self, name):
        if name == self._city_name:
            return
        self._city_name = name
        self._render_city_tabs([t.get("name") for t in self._cities if t.get("name")])
        self._load_war()

    # ---------------- 城市与战报 ----------------
    def _load_cities(self):
        api = self.api

        def work():
            return api.get("/game/battleReport/city") or []

        def done(tabs):
            self.busy(False)
            self.loaded = True
            self._cities = tabs
            names = [t.get("name") for t in tabs if t.get("name")]
            if not names:
                self.lbl_tabs.configure(text="暂无城市数据")
                return
            if not self._city_name or self._city_name not in names:
                self._city_name = names[0]
            self._render_city_tabs(names)
            self._load_war()

        def fail(e):
            self.busy(False)
            self.toast("城市列表加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _load_war(self):
        if not self._city_name:
            return
        self.busy(True)
        api = self.api
        name = self._city_name

        def work():
            return api.get("/game/battleReport", name=name) or []

        def done(rows):
            self.busy(False)
            groups = []
            seen = set()
            for r in rows:
                g = r.get("group") or ""
                if g and g not in seen:
                    seen.add(g)
                    groups.append(g)
            groups.sort()
            cur = self.var_wgroup.get()
            self.cb_wgroup.configure(values=[""] + groups)
            if cur in groups:
                self.var_wgroup.set(cur)
            self._render_war(rows)

        def fail(e):
            self.busy(False)
            self.toast("战报加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_war(self, rows):
        g = self.var_wgroup.get()
        try:
            mn = int(self.e_min.get().strip() or 0)
        except Exception:
            mn = 0
        try:
            mx = int(self.e_max.get().strip() or 9999999)
        except Exception:
            mx = 9999999
        out = []
        for i, r in enumerate(rows):
            if g and (r.get("group") or "") != g:
                continue
            try:
                s = int(r.get("sumNum") or 0)
            except Exception:
                s = 0
            if s < mn or s > mx:
                continue
            out.append({
                "idx": len(out) + 1,
                "group": r.get("group") or "",
                "attackName": r.get("attackName") or "",
                "slz": r.get("slz") or "",
                "sumNum": r.get("sumNum") or "",
                "gjnum": r.get("gjnum") or "",
                "cqNum": r.get("cqNum") or "",
            })
        self.tbl_war.set_rows(out)

    # ---------------- 每日统计 ----------------
    def _aid(self):
        return G.current_aid(self.api)

    def _load_daily(self):
        aid = self._aid()
        if not aid:
            self.toast("当前账号未加入同盟，无法统计", "err")
            return
        self.busy(True)
        api = self.api
        date = self.e_date.get().strip() or _today()
        coord = self._coord_value()
        groups = self.gf.value()

        def work():
            opts = G.load(api, aid, force=True)
            data = api.siege_daily(aid, date=date, groups=groups)
            return opts, data

        def done(out):
            self.busy(False)
            opts, data = out
            self.gf.set_options(opts)
            self.lbl_groups.configure(
                text="游戏分组 %d 个 · 网页分组 %d 个"
                     % (len(opts.get("game") or []), len(opts.get("web") or [])))
            rows = data.get("rows") or []
            self._daily_rows = rows
            view = []
            for r in rows:
                web = r.get("webGroups") or []
                view.append({
                    "name": r.get("name") or "",
                    "group": (r.get("group") or "") + (("[" + "、".join(web) + "]") if web else ""),
                    "attacks": r.get("attacks") or 0,
                    "reports": r.get("reports") or 0,
                    "demolish": r.get("demolish") or 0,
                    "main": r.get("main") or 0,
                    "cities": "、".join(r.get("cities") or []),
                })
            self.tbl_daily.set_rows(view)
            self.lbl_daily.configure(text="%s · %s · %d 名成员"
                                     % (data.get("date") or date,
                                        coord or "全部坐标", len(view)))

        def fail(e):
            self.busy(False)
            self.toast("统计失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _save_daily(self):
        aid = self._aid()
        if not aid:
            self.toast("当前账号未加入同盟", "err")
            return
        if not self._daily_rows:
            self.toast("请先点「统计」拉取当天数据", "err")
            return
        api = self.api
        date = self.e_date.get().strip() or _today()
        coord = self._coord_value()
        payload = {"date": date, "coord": coord, "rows": self._daily_rows}

        def work():
            return api.post("/alliances/%d/siege-daily/save" % aid, payload) or {}

        def done(r):
            self.toast("已存档 %s 条（%s）" % (r.get("saved") or 0, date), "ok")

        def fail(e):
            self.toast("存档失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _del_daily(self):
        aid = self._aid()
        if not aid:
            return
        date = self.e_date.get().strip() or _today()
        coord = self._coord_value()
        if not messagebox.askyesno(
                "删除分组存档",
                "删除 %s%s 的每日存档？\n同一天同一坐标的记录会被一并清掉。"
                % (date, ("（%s）" % coord) if coord else ""),
                parent=self.winfo_toplevel()):
            return
        api = self.api

        def work():
            p = {"date": date}
            if coord:
                p["coord"] = coord
            return api.delete("/alliances/%d/siege-daily" % aid, **p) or {}

        def done(_):
            self.toast("已删除存档", "ok")

        def fail(e):
            self.toast("删除失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)
