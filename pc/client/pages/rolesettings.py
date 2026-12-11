# -*- coding: utf-8 -*-
"""角色设置：新建角色、设为主角色、改角色绑定的数据库名。

服务端接口（api/role.js）：
  GET  /role/page?roleName=&page=&size=   角色列表（分页）
  POST /role/save                          新建角色 {roleName, description, dbName}
  PUT  /role/set-main/:id                  设为主角色
  PUT  /role/db/:id                        改数据库名 {dbName}
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class RoleSettingsPage(W.Page):
    title = "角色设置"
    subtitle = "新建角色 · 设为主角色 · 绑定数据库"

    def build(self):
        self._page = 0
        self._size = 50
        self._total = 0

        bar = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", padx=16, pady=(12, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="角色名", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=20, font=T.F_BODY)
        e.pack(side="left", padx=(6, 10))
        e.bind("<Return>", lambda ev: self._load(0))

        self.lbl_info = tk.Label(inner, text="—", bg=T.CARD, fg=T.INK3,
                                 font=T.F_SMALL)
        self.lbl_info.pack(side="left")

        W.btn(inner, "查询", lambda: self._load(0)).pack(side="right")
        W.primary_button(inner, "新建角色", self._create).pack(side="right", padx=(0, 8))

        # 新建表单
        form = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        form.pack(fill="x", padx=16, pady=(10, 0))
        grid = tk.Frame(form, bg=T.CARD)
        grid.pack(fill="x", padx=14, pady=10)

        tk.Label(grid, text="角色名称", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=9, anchor="w").grid(row=0, column=0, sticky="w", pady=3)
        self.var_new_name = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_new_name, width=22,
                  font=T.F_BODY).grid(row=0, column=1, sticky="w", pady=3)

        tk.Label(grid, text="说明", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=9, anchor="w").grid(row=0, column=2, sticky="w", padx=(16, 6), pady=3)
        self.var_new_desc = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_new_desc, width=26,
                  font=T.F_BODY).grid(row=0, column=3, sticky="w", pady=3)

        tk.Label(grid, text="数据库名", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=9, anchor="w").grid(row=1, column=0, sticky="w", pady=3)
        self.var_new_db = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_new_db, width=22,
                  font=T.F_BODY).grid(row=1, column=1, sticky="w", pady=3)
        tk.Label(grid, text="留空则用「角色名 + 数据库」",
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                 anchor="w").grid(row=1, column=2, sticky="w", padx=(16, 0), pady=3)

        # 列表
        card = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, padx=16, pady=(10, 14))
        W.section(card, "角色列表", "双击行设为主角色")
        self.tbl = W.DataTable(card, [
            ("id", "ID", 50, "e"),
            ("roleName", "角色名", 140, "w"),
            ("description", "说明", 200, "w"),
            ("dbName", "数据库", 160, "w"),
            ("mainText", "主角色", 70, "center"),
            ("createTime", "创建时间", 140, "w"),
        ], height=16, on_double=self._set_main, export_name="角色设置")
        self.tbl.pack(fill="both", expand=True, padx=10, pady=(0, 8))

        ops = tk.Frame(card, bg=T.CARD)
        ops.pack(fill="x", padx=14, pady=(0, 10))
        W.flat_button(ops, "设为主角色", self._set_main).pack(side="left")
        W.flat_button(ops, "改数据库名", self._change_db).pack(side="left", padx=(10, 0))
        W.btn(ops, "上一页", lambda: self._load(self._page - 1)).pack(side="right")
        W.btn(ops, "下一页", lambda: self._load(self._page + 1)).pack(side="right", padx=(0, 6))
        self.lbl_page = tk.Label(ops, text="第 1 页", bg=T.CARD, fg=T.INK3,
                                 font=T.F_TINY)
        self.lbl_page.pack(side="right", padx=(0, 10))

    # ---------------- 生命周期 ----------------
    def on_show(self):
        if not self.loaded:
            self._load(0)

    def refresh(self):
        self._load(self._page)

    # ---------------- 列表 ----------------
    def _load(self, page=0):
        page = max(0, int(page or 0))
        kw = self.var_kw.get().strip()
        api = self.api
        self.lbl_info.configure(text="加载中…")

        def work():
            return api.role_page(kw, page, self._size)

        def done(d):
            self.loaded = True
            d = d or {}
            rows = []
            for r in d.get("content") or []:
                x = dict(r)
                x["mainText"] = "是" if r.get("main") else ""
                rows.append(x)
            self.tbl.set_rows(rows)
            self._page = int(d.get("number") or 0)
            self._total = int(d.get("totalElements") or len(rows))
            pages = int(d.get("totalPages") or 1)
            self.lbl_info.configure(text="共 %s 个角色"
                                    % "{:,}".format(self._total))
            self.lbl_page.configure(text="第 %d / %d 页" % (self._page + 1, max(1, pages)))

        def fail(e):
            self.lbl_info.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 操作 ----------------
    def _create(self):
        name = self.var_new_name.get().strip()
        if not name:
            self.toast("请填写角色名称", "err")
            return
        desc = self.var_new_desc.get().strip()
        db_name = self.var_new_db.get().strip()
        api = self.api

        def work():
            return api.role_save(name, desc, db_name)

        def done(r):
            self.toast("角色已保存（ID %s）" % (r or {}).get("id"), "ok")
            self.var_new_name.set("")
            self.var_new_desc.set("")
            self.var_new_db.set("")
            self._load(self._page)

        def fail(e):
            self.toast("保存失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _set_main(self, row=None):
        row = row or self.tbl.selected()
        if not row:
            self.toast("先选一个角色", "info")
            return
        rid = row.get("id")
        api = self.api

        def work():
            return api.role_set_main(rid)

        def done(_r):
            self.toast("已设为主角色", "ok")
            self._load(self._page)

        def fail(e):
            self.toast("设置失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _change_db(self):
        row = self.tbl.selected()
        if not row:
            self.toast("先选一个角色", "info")
            return
        rid = row.get("id")
        current = row.get("dbName") or ""
        from tkinter import simpledialog
        new_name = simpledialog.askstring(
            "改数据库名", "角色「%s」的新数据库名：" % row.get("roleName"),
            initialvalue=current, parent=self.winfo_toplevel())
        if not new_name:
            return
        api = self.api

        def work():
            return api.role_db_set(rid, new_name.strip())

        def done(_r):
            self.toast("数据库名已更新", "ok")
            self._load(self._page)

        def fail(e):
            self.toast("更新失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)
