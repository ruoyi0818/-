# -*- coding: utf-8 -*-
"""全站搜索（对齐安卓端 search / 网页端 /search）。

安卓端搜的是抓取端本机消息缓存；Windows 端不集成抓包，改为走服务端
  GET /api/platform/search?q=&types=&limit=
返回的是同一套全盟索引（战报 / 成员 / 队伍 / 城池 / 战法…），覆盖范围更大。
点击结果可跳转到对应页面，并把关键字填入目标页（通过 app 的页面参数）。
"""

import tkinter as tk
from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class SearchPage(W.Page):
    title = "搜索"
    subtitle = "战报 / 成员 / 队伍 / 城池 / 战法 · 服务端全盟索引"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        bar = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        row = tk.Frame(bar, bg=T.CARD)
        row.pack(fill="x", padx=14, pady=(12, 6))
        self.v_q = tk.StringVar()
        ent = tk.Entry(row, textvariable=self.v_q, font=(T.FONT, 11),
                       bd=1, relief="solid")
        ent.pack(side="left", fill="x", expand=True, ipady=4)
        ent.bind("<Return>", lambda e: self.refresh())
        W.primary_button(row, "搜索", self.refresh).pack(side="left", padx=(8, 0))
        W.btn(row, "清空", self._clear).pack(side="left", padx=(8, 0))

        row2 = tk.Frame(bar, bg=T.CARD)
        row2.pack(fill="x", padx=14, pady=(0, 12))
        tk.Label(row2, text="范围", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left")
        self.v_type = tk.StringVar(value="")
        self.cb_type = ttk.Combobox(row2, textvariable=self.v_type,
                                    state="readonly", width=20)
        self.cb_type["values"] = ["全部", "战报", "成员", "队伍", "城池", "战法"]
        self.cb_type.current(0)
        self.cb_type.pack(side="left", padx=(6, 12))
        self.lbl_foot = tk.Label(row2, text="输入关键词后回车", bg=T.CARD,
                                 fg=T.INK3, font=T.F_TINY, anchor="w")
        self.lbl_foot.pack(side="left", fill="x", expand=True)

        body = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        body.pack(fill="both", expand=True, pady=(10, 0))
        W.section(body, "搜索结果", "按类型分组，点击条目跳到对应功能页")
        self.tbl = W.DataTable(body, [
            ("type", "类型", 90, "center"),
            ("title", "标题", 260, "w"),
            ("subtitle", "摘要", 460, "w"),
            ("page", "跳转", 110, "center"),
        ], height=18)
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))
        self._rows = []

    def on_show(self):
        pass

    def refresh(self):
        q = self.v_q.get().strip()
        if not q:
            self.tbl.clear()
            self.lbl_foot.configure(text="请输入关键词", fg=T.WARN)
            return
        if not self.api.logged_in:
            self.lbl_foot.configure(text="未登录：请先登录后再搜索。", fg=T.WARN)
            return
        typ = self.v_type.get().strip()
        want = {"战报": "battle", "成员": "member", "队伍": "team",
                "城池": "city", "战法": "tactic"}.get(typ, "")

        self.busy(True)
        api = self.api

        def work():
            params = {"q": q, "limit": 20}
            if want:
                params["types"] = want
            return api.get_platform("/search", **params) or {}

        def done(d):
            self.busy(False)
            groups = d.get("groups") or []
            rows = []
            for g in groups:
                label = g.get("label") or g.get("type") or "—"
                for it in (g.get("items") or []):
                    rows.append({
                        "type": label,
                        "title": it.get("title") or "—",
                        "subtitle": it.get("subtitle") or "",
                        "page": it.get("page") or "",
                        "_id": it.get("id"),
                    })
            self._rows = rows
            self.tbl.set_rows(rows)
            self.lbl_foot.configure(
                text="命中 %s 条 · 关键词「%s」" % (d.get("total", len(rows)), q),
                fg=T.INK3)

        def fail(e):
            self.busy(False)
            self.tbl.clear()
            self.lbl_foot.configure(
                text="搜索失败：%s" % getattr(e, "message", str(e)), fg=T.WARN)

        W.run_async(self, work, done, fail)

    def _clear(self):
        self.v_q.set("")
        self.tbl.clear()
        self.lbl_foot.configure(text="输入关键词后回车", fg=T.INK3)
