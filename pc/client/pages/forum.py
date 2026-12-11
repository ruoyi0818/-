# -*- coding: utf-8 -*-
"""论坛：帖子列表 + 详情 + 发帖 + 回复。

接口与网页端一致：
  GET  /api/platform/forum/posts?category&keyword
  GET  /api/platform/forum/posts/:id      → 含 replies
  POST /api/platform/forum/posts          { category, title, content, contact }
  POST /api/platform/forum/posts/:id/replies { content }
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


CATEGORIES = ["团纳新", "团找盟", "盟找团", "提问", "杂谈"]


class PostDialog(tk.Toplevel):
    def __init__(self, parent, page):
        tk.Toplevel.__init__(self, parent)
        self.page = page
        self.ok = False
        self.title("发帖 · ALLIANCE OPS")
        self.configure(bg="#ffffff")
        self.resizable(False, False)
        self.transient(parent.winfo_toplevel())
        self.grab_set()

        pad = tk.Frame(self, bg="#ffffff")
        pad.pack(fill="both", expand=True, padx=22, pady=18)

        tk.Label(pad, text="发布新帖", bg="#ffffff", fg=T.INK,
                 font=(T.FONT, 12, "bold")).pack(anchor="w")
        tk.Label(pad, text="标题与内容为必填项，联系方式会显示在帖子末尾",
                 bg="#ffffff", fg=T.INK2, font=T.F_SMALL).pack(anchor="w", pady=(3, 12))

        row = tk.Frame(pad, bg="#ffffff")
        row.pack(fill="x", pady=(0, 8))
        tk.Label(row, text="分类", bg="#ffffff", fg=T.INK2,
                 font=T.F_TINY).pack(side="left", padx=(0, 6))
        self.v_cat = tk.StringVar(value=CATEGORIES[0])
        ttk.Combobox(row, values=CATEGORIES, width=10, state="readonly",
                     textvariable=self.v_cat, font=T.F_BODY).pack(side="left")
        tk.Label(row, text="联系方式", bg="#ffffff", fg=T.INK2,
                 font=T.F_TINY).pack(side="left", padx=(14, 6))
        self.e_contact = ttk.Entry(row, font=T.F_BODY)
        self.e_contact.pack(side="left", fill="x", expand=True)

        tk.Label(pad, text="标题", bg="#ffffff", fg=T.INK2,
                 font=T.F_TINY, anchor="w").pack(fill="x")
        self.e_title = ttk.Entry(pad, font=T.F_BODY)
        self.e_title.pack(fill="x", pady=(2, 8))

        tk.Label(pad, text="内容", bg="#ffffff", fg=T.INK2,
                 font=T.F_TINY, anchor="w").pack(fill="x")
        self.t_content = tk.Text(pad, height=9, wrap="word", font=T.F_BODY,
                                 bd=1, relief="solid", bg=T.CARD,
                                 highlightthickness=0)
        self.t_content.pack(fill="both", expand=True, pady=(2, 8))

        self.lbl_err = tk.Label(pad, text="", bg="#ffffff", fg=T.WARN,
                                font=T.F_SMALL, anchor="w")
        self.lbl_err.pack(fill="x", pady=(0, 6))

        ops = tk.Frame(pad, bg="#ffffff")
        ops.pack(fill="x")
        ttk.Button(ops, text="取消", command=self.destroy).pack(side="right")
        self.btn = W.primary_button(ops, "发布", self._submit)
        self.btn.pack(side="right", padx=(0, 8))

        self.e_title.focus_set()
        self.update_idletasks()
        w, h = self.winfo_width(), self.winfo_height()
        p = parent.winfo_toplevel()
        self.geometry("+%d+%d" % (max(0, p.winfo_rootx() + (p.winfo_width() - w) // 2),
                                  max(0, p.winfo_rooty() + (p.winfo_height() - h) // 3)))

    def _submit(self):
        title = self.e_title.get().strip()
        content = self.t_content.get("1.0", "end").strip()
        if not title or not content:
            self.lbl_err.configure(text="请填写标题与内容")
            return
        self.btn.configure(state="disabled", text="发布中…")
        self.lbl_err.configure(text="")

        def done(_):
            self.ok = True
            self.destroy()

        def fail(e):
            self.btn.configure(state="normal", text="发布")
            self.lbl_err.configure(text=getattr(e, "message", str(e)))

        self.page._send_post(self.v_cat.get(), title, content,
                             self.e_contact.get().strip(), done, fail)


class ForumPage(W.Page):
    title = "论坛"
    subtitle = "团纳新 · 团找盟 · 盟找团 · 提问 · 杂谈"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        # ---------- 顶部筛选条 ----------
        bar = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="分类", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left", padx=(0, 6))
        self.v_cat = tk.StringVar(value="全部")
        cb = ttk.Combobox(inner, values=["全部"] + CATEGORIES, width=9,
                          state="readonly", textvariable=self.v_cat,
                          font=T.F_BODY)
        cb.pack(side="left")
        cb.bind("<<ComboboxSelected>>", lambda e: self.refresh())

        self.e_kw = ttk.Entry(inner, font=T.F_BODY, width=22)
        self.e_kw.pack(side="left", padx=(10, 6))
        self.e_kw.bind("<Return>", lambda e: self.refresh())
        W.btn(inner, "搜索", self.refresh).pack(side="left")

        W.primary_button(inner, "发帖", self._new_post).pack(side="right")
        self.lbl_count = tk.Label(inner, text="", bg=T.CARD, fg=T.INK3,
                                  font=T.F_TINY)
        self.lbl_count.pack(side="right", padx=(0, 12))

        # ---------- 主体：列表 + 详情 ----------
        body = tk.Frame(wrap, bg=T.BG)
        body.pack(fill="both", expand=True, pady=(12, 0))

        left = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)

        W.section(left, "帖子列表", "双击打开详情")
        self.tbl = W.DataTable(left, [
            ("title", "标题", 300, "w"),
            ("category", "分类", 76, "w"),
            ("nickname", "作者", 110, "w"),
            ("replyCount", "回复", 56, "center"),
            ("created_at", "时间", 140, "w"),
        ], height=18, on_select=lambda r: self._open(r))
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        right = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE, width=360)
        right.pack(side="left", fill="both", padx=(12, 0))
        right.pack_propagate(False)

        W.section(right, "帖子详情", "")
        self.detail = tk.Text(right, wrap="word", bd=0, relief="flat",
                              bg=T.CARD, fg=T.INK, font=T.F_BODY,
                              padx=14, pady=0, height=14,
                              highlightthickness=0, cursor="arrow")
        self.detail.pack(fill="both", expand=True, padx=0, pady=(0, 6))
        self.detail.tag_configure("h", font=(T.FONT, 11, "bold"),
                                  foreground=T.INK, spacing1=2, spacing3=6)
        self.detail.tag_configure("meta", font=T.F_TINY, foreground=T.INK3,
                                  spacing3=8)
        self.detail.tag_configure("body", font=T.F_BODY, foreground=T.INK,
                                  spacing2=3, lmargin1=0)
        self.detail.tag_configure("re", font=T.F_SMALL, foreground=T.INK,
                                  lmargin1=8, lmargin2=8, spacing1=4)
        self.detail.tag_configure("remeta", font=T.F_TINY, foreground=T.BRAND_D,
                                  lmargin1=8, spacing3=4)
        self.detail.tag_configure("hint", font=T.F_SMALL, foreground=T.INK3)
        self.detail.configure(state="disabled")

        foot = tk.Frame(right, bg=T.CARD)
        foot.pack(fill="x", padx=14, pady=(0, 12))
        self.e_reply = ttk.Entry(foot, font=T.F_BODY)
        self.e_reply.pack(side="left", fill="x", expand=True)
        self.e_reply.bind("<Return>", lambda e: self._reply())
        self.btn_reply = W.primary_button(foot, "回复", self._reply)
        self.btn_reply.pack(side="left", padx=(6, 0))

        self._posts = {}
        self._cur = None

    # ---------------- 数据 ----------------
    def on_show(self):
        if not self.loaded:
            self.refresh()

    def refresh(self):
        self.busy(True)
        api = self.api
        cat = self.v_cat.get()
        cat = "" if cat == "全部" else cat
        kw = self.e_kw.get().strip()

        def work():
            return api.forum_list(cat, kw)

        def done(rows):
            self.busy(False)
            self.loaded = True
            rows = rows or []
            self._posts = {}
            view = []
            for r in rows:
                self._posts[r.get("id")] = r
                view.append({
                    "id": r.get("id"),
                    "title": r.get("title") or "",
                    "category": r.get("category") or "杂谈",
                    "nickname": r.get("nickname") or "访客",
                    "replyCount": r.get("replyCount") or 0,
                    "created_at": r.get("created_at") or "",
                })
            self.tbl.set_rows(view)
            self.lbl_count.configure(text="共 %d 帖" % len(view))
            if view:
                self._open(view[0])
            else:
                self._fill_detail(None)

        def fail(e):
            self.busy(False)
            self.tbl.clear()
            self.lbl_count.configure(text="")
            self.toast("加载失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _open(self, row):
        pid = row.get("id")
        if not pid:
            return
        api = self.api

        def work():
            return api.forum_detail(pid)

        def done(d):
            if d:
                self._fill_detail(d)

        W.run_async(self, work, done, lambda e: None)

    def _fill_detail(self, d):
        self._cur = d
        box = self.detail
        box.configure(state="normal")
        box.delete("1.0", "end")
        if not d:
            box.insert("end", "\n\n     左侧还没有帖子，点右上角「发帖」发布第一条。",
                       "hint")
            box.configure(state="disabled")
            return
        box.insert("end", (d.get("title") or "无标题") + "\n", "h")
        meta = "　".join([x for x in [
            d.get("category") or "杂谈",
            d.get("nickname") or "访客",
            d.get("created_at") or "",
        ] if x])
        box.insert("end", meta + "\n", "meta")
        box.insert("end", (d.get("content") or "") + "\n", "body")
        if d.get("contact"):
            box.insert("end", "\n联系方式：%s\n" % d["contact"], "meta")

        replies = d.get("replies") or []
        box.insert("end", "\n──────── 回复 %d ────────\n\n" % len(replies), "meta")
        if not replies:
            box.insert("end", "还没有回复\n", "hint")
        for r in replies:
            box.insert("end", "%s　%s\n" % (r.get("nickname") or "访客",
                                            r.get("created_at") or ""), "remeta")
            box.insert("end", (r.get("content") or "") + "\n\n", "re")
        box.configure(state="disabled")
        box.see("1.0")

    # ---------------- 操作 ----------------
    def _send_post(self, category, title, content, contact, done, fail):
        api = self.api

        def work():
            return api.forum_post(category, title, content, contact)

        W.run_async(self, work, done, fail)

    def _new_post(self):
        dlg = PostDialog(self.winfo_toplevel(), self)
        dlg.wait_window()
        if dlg.ok:
            self.toast("已发布", "ok")
            self.refresh()

    def _reply(self):
        if not self._cur:
            self.toast("请先选中一个帖子", "err")
            return
        text = self.e_reply.get().strip()
        if not text:
            self.toast("请填写回复内容", "err")
            return
        pid = self._cur.get("id")
        api = self.api
        self.btn_reply.configure(state="disabled", text="…")

        def work():
            return api.forum_reply(pid, text)

        def done(_):
            self.btn_reply.configure(state="normal", text="回复")
            self.e_reply.delete(0, "end")
            self._open({"id": pid})

        def fail(e):
            self.btn_reply.configure(state="normal", text="回复")
            self.toast(getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)
