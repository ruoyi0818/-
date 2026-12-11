# -*- coding: utf-8 -*-
"""战报推演：挑一条战报，复刻阵容跑多局推演并给出归因结论。"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W
from ..analysis import AnalysisPanel


class ReportAnalysisPage(W.Page):
    title = "战报推演"
    subtitle = "用真实战报复刻阵容，推演胜率并分析原因"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="搜索", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=22, font=T.F_BODY)
        e.pack(side="left", padx=(6, 10))
        e.bind("<Return>", lambda ev: self._load())

        tk.Label(inner, text="局数", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_runs = tk.StringVar(value="500")
        W.combo(inner, ["200", "500", "1000", "2000"], width=6,
                textvariable=self.var_runs).pack(side="left", padx=(6, 10))

        self.lbl_info = tk.Label(inner, text="—", bg=T.CARD, fg=T.INK3,
                                 font=T.F_SMALL)
        self.lbl_info.pack(side="left")

        W.btn(inner, "刷新", self._load).pack(side="right")
        W.primary_button(inner, "推演选中", self._analyze_selected).pack(
            side="right", padx=(0, 8))

        split = tk.Frame(outer, bg=T.BG)
        split.pack(fill="both", expand=True, pady=(10, 0))

        left = tk.Frame(split, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE, width=520)
        left.pack(side="left", fill="both")
        left.pack_propagate(False)
        W.section(left, "可选战报", "只有双方武将明细齐全的才能复刻")
        self.tbl = W.DataTable(left, [
            ("timeStr", "时间", 128, "w"),
            ("attackName", "攻方", 96, "w"),
            ("defendName", "守方", 96, "w"),
            ("resultStr", "结果", 62, "center"),
        ], height=20, on_double=self._analyze)
        self.tbl.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        self.right = tk.Frame(split, bg=T.BG)
        self.right.pack(side="left", fill="both", expand=True, padx=(10, 0))

        W.empty_hint(self.right, "选择左侧任意一条战报",
                     "双击即开始复刻阵容并推演")

        self._page_no = 0

    def on_show(self):
        if not self.loaded:
            self._load()

    def refresh(self):
        self._load()

    def _load(self):
        kw = self.var_kw.get().strip()
        api = self.api
        self.lbl_info.configure(text="加载中…")

        def work():
            return api.battles(keyword=kw, page=0, size=100, ready=True)

        def done(d):
            self.loaded = True
            rows = []
            for r in (d or {}).get("content") or []:
                x = dict(r)
                x["resultStr"] = r.get("resultStr") or r.get("result") or ""
                rows.append(x)
            self.tbl.set_rows(rows)
            total = (d or {}).get("totalElements") or len(rows)
            self.lbl_info.configure(text="共 %s 条可推演" % "{:,}".format(total))

        def fail(e):
            self.lbl_info.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _analyze_selected(self):
        row = self.tbl.selected()
        if not row:
            self.toast("先在左侧选一条战报", "info")
            return
        self._analyze(row)

    def _analyze(self, row):
        if not row:
            return
        for c in self.right.winfo_children():
            c.destroy()
        try:
            runs = int(self.var_runs.get() or 500)
        except Exception:
            runs = 500
        info = {
            "attackName": row.get("attackName"),
            "defendName": row.get("defendName"),
            "timeStr": row.get("timeStr"),
            "widName": row.get("widName"),
            "resultStr": row.get("resultStr"),
        }
        panel = AnalysisPanel(self.right, self.api, row.get("id"), info=info, runs=runs)
        panel.pack(fill="both", expand=True)
