# -*- coding: utf-8 -*-
"""铺路管理：上报铺路（格数 / 起点 / 终点 / 截图）+ 最近上报列表。

服务端接口：
  GET  /api/platform/road/reports   本同盟最近 200 条铺路上报
  POST /api/platform/road/reports   新建一条上报（截图走 base64 data URL）
截图由服务端转发保存，不长期留存在客户端。
"""

import base64
import os
import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


def _read_image_data_url(path):
    """读图片并转成 data URL（服务端 saveDataUrl 认这个格式）。"""
    import mimetypes
    try:
        with open(path, "rb") as f:
            raw = f.read()
    except Exception as e:
        raise RuntimeError("读取图片失败：%s" % e)
    if len(raw) > 8 * 1024 * 1024:
        raise RuntimeError("图片过大，请控制在 8MB 以内")
    mime = mimetypes.guess_type(path)[0] or "image/png"
    if mime not in ("image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"):
        raise RuntimeError("截图格式不支持，请使用 png / jpg / webp 图片")
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))


class RoadPage(W.Page):
    title = "铺路管理"
    subtitle = "上报铺路进度 · 同步给同盟"

    def build(self):
        sc = W.ScrollFrame(self, bg=T.BG)
        sc.pack(fill="both", expand=True)
        body = sc.body

        pad = tk.Frame(body, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=16, pady=(12, 16))

        # ---- 上报表单 ----
        form = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        form.pack(fill="x")
        W.section(form, "上报铺路", "截图经服务器转发，不长期保存云端")

        grid = tk.Frame(form, bg=T.CARD)
        grid.pack(fill="x", padx=14, pady=(0, 8))
        grid.grid_columnconfigure(1, weight=1)

        tk.Label(grid, text="铺路格数", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=0, column=0, sticky="w", pady=4)
        self.var_grids = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_grids, width=14, font=T.F_BODY).grid(
            row=0, column=1, sticky="w", pady=4)

        tk.Label(grid, text="起点", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=1, column=0, sticky="w", pady=4)
        self.var_from = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_from, width=32, font=T.F_BODY).grid(
            row=1, column=1, sticky="w", pady=4)

        tk.Label(grid, text="终点", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=2, column=0, sticky="w", pady=4)
        self.var_to = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_to, width=32, font=T.F_BODY).grid(
            row=2, column=1, sticky="w", pady=4)

        tk.Label(grid, text="铺路截图", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=3, column=0, sticky="w", pady=4)
        shot_row = tk.Frame(grid, bg=T.CARD)
        shot_row.grid(row=3, column=1, sticky="w", pady=4)
        self.lbl_shot = tk.Label(shot_row, text="未选择图片", bg=T.CARD,
                                 fg=T.INK3, font=T.F_SMALL, anchor="w")
        self.lbl_shot.pack(side="left")
        W.flat_button(shot_row, "选择图片", self._pick).pack(side="left", padx=(10, 0))
        self.btn_clear_shot = W.flat_button(shot_row, "清除", self._clear_shot)
        self.btn_clear_shot.pack(side="left", padx=(6, 0))
        self._shot_path = ""

        act = tk.Frame(form, bg=T.CARD)
        act.pack(fill="x", padx=14, pady=(4, 12))
        self.btn_submit = W.primary_button(act, "提交铺路", self._submit)
        self.btn_submit.pack(side="left")
        self.lbl_state = tk.Label(act, text="", bg=T.CARD, fg=T.INK3,
                                  font=T.F_SMALL)
        self.lbl_state.pack(side="left", padx=(12, 0))

        # ---- 最近上报 ----
        list_card = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                             highlightbackground=T.LINE)
        list_card.pack(fill="both", expand=True, pady=(12, 0))
        W.section(list_card, "最近上报", "")
        self.tbl = W.DataTable(list_card, [
            ("createdAt", "时间", 150, "w"),
            ("memberName", "上报人", 110, "w"),
            ("gridsText", "格数", 70, "e"),
            ("fromPlace", "起点", 130, "w"),
            ("toPlace", "终点", 130, "w"),
            ("shotText", "截图", 90, "center"),
        ], height=16, on_double=self._dbl, export_name="铺路上报")
        self.tbl.pack(fill="both", expand=True, padx=10, pady=(0, 10))
        self._shot_paths = {}

    # ---------------- 生命周期 ----------------
    def on_show(self):
        if not self.loaded:
            self._load()
        else:
            self._load()

    def refresh(self):
        self._load()

    # ---------------- 列表 ----------------
    def _load(self):
        api = self.api
        self.lbl_state.configure(text="加载中…")

        def work():
            return api.road_reports()

        def done(rows):
            self.loaded = True
            out = []
            self._shot_paths = {}
            for r in rows or []:
                x = dict(r)
                x["gridsText"] = "{:,}".format(int(r.get("grids") or 0))
                path = r.get("screenshotPath") or ""
                x["shotText"] = "查看" if path else "无"
                x["_shot"] = path
                if path:
                    self._shot_paths[str(r.get("id"))] = path
                out.append(x)
            self.tbl.set_rows(out)
            self.lbl_state.configure(text="共 %d 条上报" % len(out))
            if not out:
                self.lbl_state.configure(text="暂无上报记录")

        def fail(e):
            self.lbl_state.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _open_shot(self, row):
        path = (row or {}).get("_shot")
        if not path:
            self.toast("这条上报没有截图", "info")
            return
        import webbrowser
        url = path if str(path).startswith("http") else (self.api.base + str(path))
        try:
            webbrowser.open(url)
        except Exception:
            self.toast("无法打开截图：%s" % url, "err")

    # ---------------- 截图 ----------------
    def _pick(self):
        from tkinter import filedialog
        path = filedialog.askopenfilename(
            parent=self.winfo_toplevel(),
            title="选择铺路截图",
            filetypes=[("图片", "*.png *.jpg *.jpeg *.webp *.gif"), ("所有文件", "*.*")])
        if not path:
            return
        self._shot_path = path
        self.lbl_shot.configure(text=os.path.basename(path), fg=T.INK)

    def _clear_shot(self):
        self._shot_path = ""
        self.lbl_shot.configure(text="未选择图片", fg=T.INK3)

    # ---------------- 提交 ----------------
    def _submit(self):
        if not self.api.logged_in:
            self.toast("请先登录后再上报铺路", "err")
            return
        try:
            grids = int(float(self.var_grids.get().strip() or 0))
        except ValueError:
            grids = 0
        if grids <= 0:
            self.toast("请填写铺路格数", "err")
            return
        from_place = self.var_from.get().strip()
        to_place = self.var_to.get().strip()
        if not self._shot_path:
            self.toast("请先选择铺路截图", "err")
            return
        shot_path = self._shot_path
        api = self.api
        self.btn_submit.configure(state="disabled", text="提交中…")

        def work():
            data_url = _read_image_data_url(shot_path)
            return api.road_report_add(grids, from_place, to_place, data_url)

        def done(r):
            self.btn_submit.configure(state="normal", text="提交铺路")
            self.lbl_state.configure(text="已上报", fg=T.BRAND_D)
            self.toast("铺路已上报", "ok")
            self._clear_shot()
            self.var_grids.set("")
            self.var_from.set("")
            self.var_to.set("")
            self._load()

        def fail(e):
            self.btn_submit.configure(state="normal", text="提交铺路")
            self.lbl_state.configure(text="提交失败")
            self.toast("提交失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # 双击行：打开截图
    def _dbl(self, row):
        self._open_shot(row)
