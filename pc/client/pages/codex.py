# -*- coding: utf-8 -*-
"""武将图鉴：武将 / 战法 / 宝物 三张表 + 详情面板，数据与网站图鉴同源。"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W
from .. import simwidgets as S


TAB_DEFS = [
    ("hero", "武将", "394 名武将的四维成长与自带战法"),
    ("tactic", "战法", "642 个战法的类型、发动率与效果"),
    ("treasure", "宝物", "114 件宝物的词条与数值"),
]


class CodexPage(W.Page):
    title = "武将图鉴"
    subtitle = "武将 / 战法 / 宝物全库检索"

    def build(self):
        self.cache = S.MetaCache(self.api)
        self.tab = "hero"
        self._hero_rows = []
        self._tactic_rows = []
        self._treasure_rows = []

        # 页签
        bar = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", padx=16, pady=(12, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=8)

        self.tab_btns = {}
        for key, label, _ in TAB_DEFS:
            b = tk.Label(inner, text=label, bg=T.CARD, fg=T.INK2,
                         font=T.F_BODY, padx=14, pady=4, cursor="hand2")
            b.pack(side="left", padx=(0, 4))
            b.bind("<Button-1>", lambda e, k=key: self.switch(k))
            self.tab_btns[key] = b

        self.lbl_count = tk.Label(inner, text="", bg=T.CARD, fg=T.INK3,
                                  font=T.F_TINY)
        self.lbl_count.pack(side="right")

        # 筛选条
        filt = tk.Frame(self, bg=T.BG)
        filt.pack(fill="x", padx=16, pady=(8, 0))
        self.filt = filt

        self.var_kw = tk.StringVar()
        self.e_kw = ttk.Entry(filt, textvariable=self.var_kw, width=22, font=T.F_BODY)
        self.e_kw.pack(side="left")
        self.e_kw.bind("<KeyRelease>", lambda e: self._apply_filter())
        tk.Label(filt, text="搜索名称 / 战法 / 效果", bg=T.BG, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(8, 14))

        self.var_c1 = tk.StringVar(value="全部")
        self.var_c2 = tk.StringVar(value="全部")
        self.var_sort = tk.StringVar(value="品质")
        self.cb1 = W.combo(filt, ["全部"], width=9, textvariable=self.var_c1)
        self.cb1.pack(side="left", padx=(0, 6))
        self.cb2 = W.combo(filt, ["全部"], width=9, textvariable=self.var_c2)
        self.cb2.pack(side="left", padx=(0, 10))
        for cb in (self.cb1, self.cb2):
            cb.bind("<<ComboboxSelected>>", lambda e: self._apply_filter())

        tk.Label(filt, text="排序", bg=T.BG, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(0, 4))
        self.cb_sort = W.combo(filt, ["品质", "Cost", "攻击", "防御", "谋略", "速度"],
                               width=8, textvariable=self.var_sort)
        self.cb_sort.pack(side="left")
        self.cb_sort.bind("<<ComboboxSelected>>", lambda e: self._apply_filter())

        # 主体
        body = tk.Frame(self, bg=T.BG)
        body.pack(fill="both", expand=True, padx=16, pady=(8, 14))

        left = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)

        self.tbl = W.DataTable(left, [
            ("name", "名称", 120, "w"),
            ("c1", "", 62, "center"),
            ("c2", "", 62, "center"),
            ("c3", "", 70, "center"),
            ("c4", "", 130, "center"),
            ("c5", "", 200, "w"),
        ], height=20, on_select=self._on_select)
        self.tbl.pack(fill="both", expand=True, padx=10, pady=10)

        right = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE, width=360)
        right.pack(side="left", fill="both", padx=(10, 0))
        right.pack_propagate(False)

        W.section(right, "详情", "")
        box = tk.Frame(right, bg=T.CARD)
        box.pack(fill="both", expand=True, padx=10, pady=(0, 10))
        self.detail = tk.Text(box, wrap="word", bd=0, relief="flat", bg=T.CARD,
                              fg=T.INK2, font=T.F_SMALL, padx=10, pady=8,
                              spacing1=2, spacing3=2, state="disabled")
        sb = ttk.Scrollbar(box, orient="vertical", command=self.detail.yview)
        self.detail.configure(yscrollcommand=sb.set)
        self.detail.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.detail.tag_configure("h", foreground=T.INK, font=(T.FONT, 10, "bold"),
                                  spacing1=8, spacing3=4)
        self.detail.tag_configure("k", foreground=T.INK3, font=T.F_TINY)
        self.detail.tag_configure("v", foreground=T.INK)
        self.detail.tag_configure("brand", foreground=T.BRAND_D,
                                  font=(T.FONT, 9, "bold"), spacing1=6)
        self.detail.tag_configure("dim", foreground=T.INK3)

        self.switch("hero")

    # ---------------- 页签 ----------------
    def on_show(self):
        if not self.loaded:
            self._load()

    def _load(self):
        def ready(cache):
            self.loaded = True
            self._prepare_rows()
            self.switch(self.tab)

        def fail(e):
            self._set_detail("加载失败", [("加载失败：%s" % getattr(e, "message", e), "v")])

        self.cache.ensure(ready, fail)

    def switch(self, key):
        self.tab = key
        for k, b in self.tab_btns.items():
            if k == key:
                b.configure(bg=T.BRAND_L, fg=T.BRAND_D, font=(T.FONT, 9, "bold"))
            else:
                b.configure(bg=T.CARD, fg=T.INK2, font=T.F_BODY)

        if key == "hero":
            self._set_filter_options(
                ("势力", ["魏", "蜀", "吴", "群", "汉", "晋"]),
                ("兵种", ["步", "骑", "弓", "器"]))
        elif key == "tactic":
            self._set_filter_options(
                ("类型", ["主动", "追击", "指挥", "被动"]),
                ("品质", ["S", "A", "B", "C"]))
        else:
            self._set_filter_options(
                ("类型", ["武器", "防具", "坐骑", "其他"]),
                ("品质", ["稀世", "珍品", "精品"]))

        if self.loaded:
            self._apply_filter()

    def _set_filter_options(self, one, two):
        self.cb1.configure(values=["全部"] + one[1])
        self.cb2.configure(values=["全部"] + two[1])
        self.var_c1.set("全部")
        self.var_c2.set("全部")
        # 表头随页签变化
        cols = {
            "hero": [("name", "武将", 120, "w"),
                     ("c1", "势力", 62, "center"),
                     ("c2", "兵种", 62, "center"),
                     ("c3", "品质", 70, "center"),
                     ("c4", "四维（攻/防/谋/速）", 150, "center"),
                     ("c5", "自带战法", 200, "w")],
            "tactic": [("name", "战法", 130, "w"),
                       ("c1", "类型", 62, "center"),
                       ("c2", "品质", 62, "center"),
                       ("c3", "发动率", 70, "center"),
                       ("c4", "目标", 190, "w"),
                       ("c5", "效果", 240, "w")],
            "treasure": [("name", "宝物", 120, "w"),
                         ("c1", "类型", 62, "center"),
                         ("c2", "品质", 62, "center"),
                         ("c3", "", 10, "center"),
                         ("c4", "词条", 200, "w"),
                         ("c5", "效果", 240, "w")],
        }[self.tab]
        self.tbl.columns = cols
        keys = [c[0] for c in cols]
        self.tbl.tree.configure(columns=keys)
        for i, (key, title, width, anchor) in enumerate(cols):
            self.tbl.tree.heading(key, text=title, anchor="w",
                                  command=lambda k=key: self.tbl._sort_by(k))
            self.tbl.tree.column(key, width=width, anchor=anchor, stretch=False,
                                 minwidth=40)

    # ---------------- 数据 ----------------
    def _prepare_rows(self):
        self._hero_rows = []
        for h in self.cache.heroes:
            self._hero_rows.append({
                "id": h["id"],
                "name": h.get("name") or "",
                "c1": h.get("country") or "",
                "c2": h.get("system") or "",
                "c3": S.quality_stars(h.get("quality")),
                "c4": "%s / %s / %s / %s" % (h.get("attack"), h.get("def"),
                                             h.get("ruse"), h.get("speed")),
                "c5": (h.get("tacticName") or "")[:14],
                "_blob": "%s %s %s" % (h.get("name"), h.get("tacticName"),
                                       h.get("tacticDesc") or ""),
                "_h": h,
            })
        self._tactic_rows = []
        for t in self.cache.tactics:
            self._tactic_rows.append({
                "id": t["id"],
                "name": t.get("name") or "",
                "c1": S.KIND_NAME.get(t.get("kind"), t.get("kind") or ""),
                "c2": S.quality_stars(t.get("quality")),
                "c3": t.get("probability") or "",
                "c4": (t.get("targetType") or "")[:20],
                "c5": (t.get("desc") or "")[:40],
                "_blob": "%s %s" % (t.get("name"), t.get("desc") or ""),
                "_t": t,
            })
        self._treasure_rows = []
        for x in self.cache.treasures:
            self._treasure_rows.append({
                "id": x["id"],
                "name": x.get("name") or "",
                "c1": x.get("type") or "",
                "c2": x.get("quality") or "",
                "c3": "",
                "c4": "、".join(x.get("skills") or [])[:22],
                "c5": (x.get("desc") or "")[:40],
                "_blob": "%s %s" % (x.get("name"), x.get("desc") or ""),
                "_x": x,
            })

    def _rows(self):
        return {"hero": self._hero_rows, "tactic": self._tactic_rows,
                "treasure": self._treasure_rows}[self.tab]

    def _apply_filter(self):
        rows = self._rows()
        kw = self.var_kw.get().strip().lower()
        c1 = self.var_c1.get()
        c2 = self.var_c2.get()
        out = []
        for r in rows:
            if c1 and c1 != "全部" and r["c1"] != c1:
                continue
            if c2 and c2 != "全部" and r["c2"] != c2:
                continue
            if kw and kw not in (r["_blob"] or "").lower():
                continue
            out.append(r)

        sort_key = self.var_sort.get()
        if self.tab == "hero":
            if sort_key == "品质":
                out.sort(key=lambda r: (r["c3"], r["name"]), reverse=True)
            elif sort_key == "Cost":
                out.sort(key=lambda r: -(r["_h"].get("cost") or 0))
            else:
                field = {"攻击": "attack", "防御": "def", "谋略": "ruse",
                         "速度": "speed"}.get(sort_key)
                if field:
                    out.sort(key=lambda r: -(r["_h"].get(field) or 0))
        elif self.tab == "tactic":
            order = {"S": 5, "A": 4, "B": 3, "C": 2}
            out.sort(key=lambda r: (-order.get(r["c2"], 0), r["name"]))
        else:
            order = {"稀世": 5, "珍品": 4, "精品": 3}
            out.sort(key=lambda r: (-order.get(r["c2"], 0), r["name"]))

        self.tbl.set_rows(out)
        self.lbl_count.configure(text="共 %d 条" % len(out))
        if out:
            first = out[0]
            self.tbl.tree.selection_set(first["_iid"])
            self._show_detail(first)
        else:
            self._set_detail("没有匹配结果", [("换个关键词或清空筛选试试", "dim")])

    # ---------------- 详情 ----------------
    def _on_select(self, row):
        self._show_detail(row)

    def _set_detail(self, title, lines):
        d = self.detail
        d.configure(state="normal")
        d.delete("1.0", "end")
        if title:
            d.insert("end", title + "\n", "h")
        for text, tag in lines:
            d.insert("end", text + "\n", tag)
        d.configure(state="disabled")

    def _show_detail(self, row):
        if self.tab == "hero":
            h = row.get("_h") or {}
            stats = S.hero_stats(h, 50)
            lines = [
                ("%s · %s" % (h.get("uniqueName") or "", h.get("quality") or ""), "dim"),
                ("", "v"),
                ("50 级四维", "brand"),
                ("攻击 %s（成长 %.2f）" % (stats.get("攻击"), h.get("attGrow") or 0), "v"),
                ("防御 %s（成长 %.2f）" % (stats.get("防御"), h.get("defGrow") or 0), "v"),
                ("谋略 %s（成长 %.2f）" % (stats.get("谋略"), h.get("ruseGrow") or 0), "v"),
                ("速度 %s（成长 %.2f）" % (stats.get("速度"), h.get("speedGrow") or 0), "v"),
                ("攻城 %s（成长 %.2f）　Cost %s　距离 %s" % (
                    h.get("siege"), h.get("siegeGrow") or 0, h.get("cost"),
                    h.get("distance")), "v"),
                ("", "v"),
                ("自带战法", "brand"),
                ("【%s】" % (h.get("tacticName") or "—"), "v"),
                (h.get("tacticDesc") or "", "v"),
                ("", "v"),
                ("可带兵种", "brand"),
                ("、".join(h.get("availTroops") or []) or "—", "v"),
                ("", "v"),
                ("列传", "brand"),
                (h.get("desc") or "—", "v"),
            ]
            self._set_detail(h.get("name") or "", lines)

        elif self.tab == "tactic":
            t = row.get("_t") or {}
            kind = S.KIND_NAME.get(t.get("kind"), t.get("kind") or "")
            lines = [
                ("%s战法 · 品质 %s" % (kind, t.get("quality") or "—"), "dim"),
                ("", "v"),
                ("发动率", "brand"),
                (t.get("probability") or "—", "v"),
                ("", "v"),
                ("目标", "brand"),
                (t.get("targetType") or "—", "v"),
                ("", "v"),
                ("兵种限制", "brand"),
                (t.get("soldierType") or "无", "v"),
                ("", "v"),
                ("效果", "brand"),
                (t.get("desc") or "—", "v"),
            ]
            self._set_detail(t.get("name") or "", lines)

        else:
            x = row.get("_x") or {}
            lines = [
                ("%s · %s" % (x.get("type") or "", x.get("quality") or ""), "dim"),
                ("", "v"),
                ("词条", "brand"),
                ("、".join(x.get("skills") or []) or "—", "v"),
                ("", "v"),
                ("效果", "brand"),
                (x.get("desc") or "—", "v"),
            ]
            self._set_detail(x.get("name") or "", lines)
