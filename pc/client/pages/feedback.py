# -*- coding: utf-8 -*-
"""反馈：提交错误 / 建议，站长可标记为已处理。

接口：
  GET  /api/platform/feedback       → 我提交的（站长看全部）
  POST /api/platform/feedback       { kind: '错误'|'建议', content }
  PUT  /api/platform/feedback/:id   { status }   （仅站长）
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class FeedbackPage(W.Page):
    title = "反馈"
    subtitle = "提交错误与建议 · 站长可标记处理状态"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        body = tk.Frame(wrap, bg=T.BG)
        body.pack(fill="both", expand=True)

        # ---------- 左侧：提交 ----------
        left = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE, width=340)
        left.pack(side="left", fill="y")
        left.pack_propagate(False)

        W.section(left, "提交反馈", "问题描述越具体越好")

        kindrow = tk.Frame(left, bg=T.CARD)
        kindrow.pack(fill="x", padx=14)
        self.v_kind = tk.StringVar(value="建议")
        for k in ("建议", "错误"):
            tk.Radiobutton(kindrow, text=k, value=k, variable=self.v_kind,
                           bg=T.CARD, fg=T.INK, font=T.F_BODY,
                           activebackground=T.CARD, selectcolor="#ffffff",
                           highlightthickness=0, bd=0).pack(side="left",
                                                            padx=(0, 14))

        self.t_content = tk.Text(left, height=10, wrap="word", font=T.F_BODY,
                                 bd=1, relief="solid", bg=T.CARD,
                                 highlightthickness=0, padx=8, pady=6)
        self.t_content.pack(fill="both", expand=True, padx=14, pady=(8, 8))

        self.lbl_tip = tk.Label(
            left, text="提交后会出现在右侧列表里；站长账号可标记处理状态。",
            bg=T.CARD, fg=T.INK3, font=T.F_TINY, wraplength=300,
            justify="left", anchor="w")
        self.lbl_tip.pack(fill="x", padx=14)

        ops = tk.Frame(left, bg=T.CARD)
        ops.pack(fill="x", padx=14, pady=(8, 14))
        self.btn_send = W.primary_button(ops, "提交反馈", self._send)
        self.btn_send.pack(side="left")
        W.btn(ops, "清空", self._clear).pack(side="left", padx=(8, 0))

        # ---------- 右侧：列表 ----------
        right = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        right.pack(side="left", fill="both", expand=True, padx=(12, 0))

        def _ops(row):
            self.btn_done = W.btn(row, "标记已处理", self._mark, danger=False)
            self.btn_done.pack(side="right")

        W.section(right, "反馈记录", "按时间倒序", right=_ops)

        self.tbl = W.DataTable(right, [
            ("created_at", "时间", 140, "w"),
            ("kind", "类型", 60, "center"),
            ("nickname", "提交人", 110, "w"),
            ("content", "内容", 460, "w"),
            ("status", "状态", 80, "center"),
        ], height=16)
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 4))

        self.lbl_foot = tk.Label(right, text="", bg=T.CARD, fg=T.INK3,
                                 font=T.F_TINY, anchor="w")
        self.lbl_foot.pack(fill="x", padx=14, pady=(0, 12))

        self._is_admin = False

    # ---------------- 数据 ----------------
    def on_show(self):
        self.refresh()

    def refresh(self):
        if not self.api.logged_in:
            self.tbl.clear()
            self.lbl_foot.configure(text="未登录：请先登录后查看反馈记录。", fg=T.WARN)
            return
        self.busy(True)
        api = self.api

        def work():
            rows = api.feedback_list() or []
            role = ""
            try:
                d = api.me() or {}
                role = ((d.get("user") or {}).get("platform_role") or "")
            except Exception:
                pass
            return {"rows": rows, "role": role}

        def done(out):
            self.busy(False)
            self.loaded = True
            self._is_admin = (out.get("role") == "站长")
            rows = out.get("rows") or []
            view = []
            for r in rows:
                view.append({
                    "id": r.get("id"),
                    "created_at": r.get("created_at") or "",
                    "kind": r.get("kind") or "建议",
                    "nickname": r.get("nickname") or "—",
                    "content": r.get("content") or "",
                    "status": r.get("status") or "待处理",
                })
            self.tbl.set_rows(view)
            hint = "共 %d 条" % len(view)
            if self._is_admin:
                hint += "　·　站长视角：可标记处理状态"
            self.lbl_foot.configure(text=hint, fg=T.INK3)
            self.btn_done.configure(state="normal" if self._is_admin else "disabled")

        def fail(e):
            self.busy(False)
            self.tbl.clear()
            self.lbl_foot.configure(text="加载失败：%s" % getattr(e, "message", str(e)),
                                    fg=T.WARN)

        W.run_async(self, work, done, fail)

    # ---------------- 操作 ----------------
    def _clear(self):
        self.t_content.delete("1.0", "end")

    def _send(self):
        text = self.t_content.get("1.0", "end").strip()
        if not text:
            self.toast("请填写反馈内容", "err")
            return
        kind = self.v_kind.get()
        api = self.api
        self.btn_send.configure(state="disabled", text="提交中…")

        def work():
            return api.feedback_send(kind, text)

        def done(_):
            self.btn_send.configure(state="normal", text="提交反馈")
            self._clear()
            self.toast("反馈已提交，谢谢", "ok")
            self.refresh()

        def fail(e):
            self.btn_send.configure(state="normal", text="提交反馈")
            self.toast(getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _mark(self):
        r = self.tbl.selected()
        if not r:
            self.toast("请先选中一条反馈", "err")
            return
        if not self._is_admin:
            self.toast("只有站长可以标记处理状态", "err")
            return
        api = self.api
        fid = r.get("id")
        status = "已处理" if (r.get("status") or "") != "已处理" else "待处理"

        def work():
            return api.feedback_mark(fid, status)

        def done(_):
            self.toast("已标记为「%s」" % status, "ok")
            self.refresh()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))
