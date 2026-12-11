# -*- coding: utf-8 -*-
"""会员分发（仅站长，对齐安卓端 memberDistribute）。

接口：
  GET  /api/platform/client/features            → siteAdmin 判定
  GET  /api/platform/admin/member-distribute/recent
  GET  /api/platform/admin/member-distribute/lookup?sid=5位订阅ID
  POST /api/platform/admin/member-distribute/grant
       { sid, level, days, permanent, stack, note }
"""

import tkinter as tk
from tkinter import ttk

from .. import theme as T
from .. import widgets as W

# 与安卓端 DIST_LEVELS_M 同一份
_LEVELS = [
    (0, "观局·免费"), (2, "掌幕·订阅"), (3, "执世·专属"),
    (4, "掌幕·测试"), (5, "执世·站长签发"), (6, "掌幕·站长签发"),
]


class MemberDistributePage(W.Page):
    title = "会员分发"
    subtitle = "按付款备注的 5 位订阅ID查人 · 选等级和天数直接开通"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        bar = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        row = tk.Frame(bar, bg=T.CARD)
        row.pack(fill="x", padx=14, pady=(12, 6))
        tk.Label(row, text="订阅ID", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left")
        self.v_sid = tk.StringVar()
        ent = tk.Entry(row, textvariable=self.v_sid, width=10,
                       font=(T.FONT, 13, "bold"), bd=1, relief="solid")
        ent.pack(side="left", padx=(8, 8), ipady=3)
        ent.bind("<Return>", lambda e: self._lookup())
        W.primary_button(row, "查询", self._lookup).pack(side="left")
        self.lbl_tip = tk.Label(row, text="", bg=T.CARD, fg=T.INK3,
                                font=T.F_TINY, anchor="w")
        self.lbl_tip.pack(side="left", padx=(12, 0), fill="x", expand=True)

        row2 = tk.Frame(bar, bg=T.CARD)
        row2.pack(fill="x", padx=14, pady=(0, 12))
        self.lbl_acc = tk.Label(row2, text="—", bg=T.CARD, fg=T.INK2,
                                font=T.F_BODY, anchor="w", justify="left")
        self.lbl_acc.pack(fill="x")

        ops = tk.Frame(bar, bg=T.CARD)
        ops.pack(fill="x", padx=14, pady=(0, 12))
        tk.Label(ops, text="等级", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left")
        self.v_level = tk.IntVar(value=3)
        self.cb_level = ttk.Combobox(ops, textvariable=self.v_level,
                                     state="readonly", width=20)
        self.cb_level["values"] = ["%d｜%s" % (v, n) for v, n in _LEVELS]
        self.cb_level.current(2)
        self.cb_level.pack(side="left", padx=(6, 12))
        tk.Label(ops, text="天数", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left")
        self.v_days = tk.StringVar(value="")
        tk.Entry(ops, textvariable=self.v_days, width=8, font=T.F_BODY,
                 bd=1, relief="solid").pack(side="left", padx=(6, 10))
        self.v_perm = tk.BooleanVar(value=False)
        tk.Checkbutton(ops, text="永久", variable=self.v_perm, bg=T.CARD,
                       fg=T.INK, font=T.F_BODY, activebackground=T.CARD,
                       selectcolor="#ffffff", bd=0).pack(side="left")
        self.v_stack = tk.BooleanVar(value=False)
        tk.Checkbutton(ops, text="叠加时长", variable=self.v_stack, bg=T.CARD,
                       fg=T.INK, font=T.F_BODY, activebackground=T.CARD,
                       selectcolor="#ffffff", bd=0).pack(side="left", padx=(8, 0))
        tk.Label(ops, text="备注", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left", padx=(12, 0))
        self.v_note = tk.StringVar(value="")
        tk.Entry(ops, textvariable=self.v_note, width=18, font=T.F_BODY,
                 bd=1, relief="solid").pack(side="left", padx=(6, 10))
        self.btn_grant = W.primary_button(ops, "确认分发，立即生效", self._grant)
        self.btn_grant.pack(side="left")
        self.btn_grant.configure(state="disabled")

        # 最近分发
        body = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        body.pack(fill="both", expand=True, pady=(10, 0))
        W.section(body, "最近分发", "站长操作记录")
        self.tbl = W.DataTable(body, [
            ("created_at", "时间", 145, "w"),
            ("sid", "订阅ID", 80, "center"),
            ("nickname", "账号", 120, "w"),
            ("level", "等级", 130, "w"),
            ("days", "天数", 70, "center"),
            ("operator", "操作人", 100, "w"),
            ("note", "备注", 220, "w"),
        ], height=14)
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        self._is_admin = False
        self._sid = ""

    # ---------------- 数据 ----------------
    def on_show(self):
        self.refresh()

    def refresh(self):
        if not self.api.logged_in:
            self.lbl_tip.configure(text="未登录：请先登录站长账号。", fg=T.WARN)
            return
        api = self.api

        def work():
            f = api.get_platform("/client/features") or {}
            admin = bool(f.get("siteAdmin")) or \
                str(((f.get("user") or {}).get("platform_role") or "")) == "站长"
            rows = api.get_platform("/admin/member-distribute/recent") or {}
            return {"admin": admin, "rows": (rows.get("rows") or [])}

        def done(out):
            self._is_admin = out["admin"]
            if not self._is_admin:
                self.lbl_tip.configure(text="仅站长可使用会员分发。", fg=T.WARN)
                self.tbl.clear()
                self.btn_grant.configure(state="disabled")
                return
            self.lbl_tip.configure(text="站长权限已确认", fg=T.BRAND_D)
            self.tbl.set_rows(out["rows"] or [])

        def fail(e):
            self.lbl_tip.configure(
                text="加载失败：%s" % getattr(e, "message", str(e)), fg=T.WARN)

        W.run_async(self, work, done, fail)

    def _lookup(self):
        if not self._is_admin:
            self.toast("仅站长可使用", "err")
            return
        sid = "".join(ch for ch in self.v_sid.get() if ch.isdigit())[:5]
        if len(sid) != 5:
            self.toast("请输入 5 位订阅ID", "err")
            return
        api = self.api
        self.lbl_tip.configure(text="查询中…", fg=T.INK3)

        def work():
            return api.get_platform("/admin/member-distribute/lookup", sid=sid) or {}

        def done(d):
            recent = d.get("recent") or []
            if recent:
                self.tbl.set_rows(recent)
            if not d.get("ok"):
                self.lbl_acc.configure(text="没有查到账号：" +
                                       str(d.get("error") or "请核对订阅ID"),
                                       fg=T.WARN)
                self.btn_grant.configure(state="disabled")
                return
            u = d.get("user") or {}
            self._sid = str(d.get("subId") or sid)
            text = ("昵称：%s    登录账号：%s    游戏名/ID：%s / %s    "
                    "同盟：%s    当前会员：%s    有效期：%s" % (
                        u.get("nickname") or "-", u.get("username") or "-",
                        u.get("gameName") or "-", u.get("gameId") or "-",
                        u.get("allianceName") or "未绑定",
                        u.get("memberLabel") or "-",
                        u.get("memberExpireAt") or "永久 / 无到期"))
            self.lbl_acc.configure(text=text, fg=T.INK)
            self.lbl_tip.configure(text="已查到账号，可确认分发", fg=T.BRAND_D)
            self.btn_grant.configure(state="normal")

        def fail(e):
            self.lbl_tip.configure(
                text="查询失败：%s" % getattr(e, "message", str(e)), fg=T.WARN)

        W.run_async(self, work, done, fail)

    def _grant(self):
        if not self._sid:
            self.toast("请先查询到账号", "err")
            return
        idx = self.cb_level.current()
        level = _LEVELS[idx][0] if 0 <= idx < len(_LEVELS) else 0
        payload = {
            "sid": self._sid,
            "level": int(level),
            "days": self.v_days.get().strip(),
            "permanent": bool(self.v_perm.get()),
            "stack": bool(self.v_stack.get()),
            "note": self.v_note.get().strip(),
        }
        api = self.api
        self.btn_grant.configure(state="disabled", text="分发中…")

        def work():
            return api.post("/admin/member-distribute/grant", payload) or {}

        def done(d):
            self.btn_grant.configure(state="normal", text="确认分发，立即生效")
            if not d.get("ok"):
                self.toast("分发失败：" + str(d.get("error") or "未知错误"), "err")
                return
            self.toast("分发成功，会员已生效")
            self.refresh()
            self._lookup()

        def fail(e):
            self.btn_grant.configure(state="normal", text="确认分发，立即生效")
            self.toast("分发失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)
