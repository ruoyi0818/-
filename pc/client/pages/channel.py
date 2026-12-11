# -*- coding: utf-8 -*-
"""频道模式（channel）—— Tkinter 完整移植网页频道协同。

设计要点：
  · 端点全部走 /api/platform/channel，与网页端同源、同一套后端。
  · 非网页端按规范走「轮询」而非 WebSocket：当前频道每 8 秒拉一次 /:id/state。
  · 管理动作（置顶/标红/标注/撤回、成员审核/踢人/改角色/强制静音、看板、分享、
    导出 ZIP、截图拉取）全部对应后端 channel.js 的接口，权限由后端 assertManage 把关。
"""

import tkinter as tk
from tkinter import ttk, simpledialog
import os
import webbrowser

from .. import theme as T
from .. import widgets as W
from ..api import ApiError

TYPE_LABEL = {"main": "主频道", "sub": "子频道", "pri": "私有", "tmp": "临时"}
GROUP_LABEL = {"routine": "常驻", "tmp": "临时", "private": "私有"}
MSG_LABEL = {"text": "文字", "command": "指令", "point": "点位", "report": "战报", "notice": "通知"}
ROLE_LABEL = {"owner": "建立者", "manager": "指挥长", "member": "成员", "observer": "观察员", "blocked": "已屏蔽"}
MSG_COLOR = {"text": T.INK2, "command": T.BRAND_D, "point": T.CYAN,
             "report": T.MAGENTA, "notice": T.GOLD}
MSG_ORDER = {"text": 0, "command": 1, "point": 2, "report": 3, "notice": 4}
ROLE_ORDER = {"owner": 0, "manager": 1, "member": 2, "observer": 3, "blocked": 4}


class ChannelPage(W.Page):
    title = "频道"
    subtitle = "跨同盟协同 · 消息流 / 看板 / 在场名单"

    def build(self):
        self.channels = []          # bootstrap 直出的频道列表
        self.groups = []            # [{"group":..,"channels":[..]}]
        self.me = None              # {id,name,tier,gameName,gameId}
        self.types = {}             # 类型字典（bootstrap.types）
        self.cur = None             # 当前频道 id
        self.state = {}             # 当前频道 state
        self.pending = []           # 待审成员（仅管理可见）
        self.cb_type_map = {"文字": "text", "指令": "command", "点位": "point",
                            "战报": "report", "通知": "notice"}
        self.can_manage = False
        self.role = None
        self._poll = None
        self._destroyed = False

        # ---- 左栏：频道列表 + 加入/创建 ----
        left = tk.Frame(self, bg=T.BG, width=232)
        left.pack(side="left", fill="y")
        left.pack_propagate(False)

        bar = tk.Frame(left, bg=T.BRAND_L)
        bar.pack(fill="x", padx=8, pady=8)
        W.primary_button(bar, "＋ 创建频道", self.open_create, width=104).pack(side="left")
        W.flat_button(bar, "刷新", self.load_bootstrap, fg=T.BRAND_D, bg=T.BRAND_L,
                      hover=T.BRAND, font=T.F_SMALL).pack(side="right")

        jf = tk.Frame(left, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
        jf.pack(fill="x", padx=8, pady=(0, 8))
        tk.Label(jf, text="加入频道", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(fill="x", padx=10, pady=(8, 2))
        self.ent_no = W.entry(jf, width=18, placeholder="频道号")
        self.ent_no.pack(fill="x", padx=10, pady=2)
        self.ent_pwd = W.entry(jf, width=18, placeholder="密码（无则留空）")
        self.ent_pwd.pack(fill="x", padx=10, pady=2)
        W.btn(jf, "申请加入", self.do_join, width=92).pack(anchor="e", padx=10, pady=(4, 8))

        self.list_box = W.ScrollFrame(left, bg=T.BG)
        self.list_box.pack(fill="both", expand=True, padx=4, pady=(0, 8))
        self._list_body = self.list_box.body

        # ---- 右栏：频道详情 ----
        right = tk.Frame(self, bg=T.BG)
        right.pack(side="left", fill="both", expand=True)

        # 头部
        self.head = tk.Frame(right, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
        self.head.pack(fill="x", padx=8, pady=8)
        self.lbl_title = tk.Label(self.head, text="未选择频道", bg=T.CARD, fg=T.INK,
                                  font=(T.FONT, 13, "bold"), anchor="w")
        self.lbl_title.pack(side="left", padx=12, pady=8)
        self.lbl_meta = tk.Label(self.head, text="", bg=T.CARD, fg=T.INK3, font=T.F_SMALL,
                                 anchor="w")
        self.lbl_meta.pack(side="left", padx=6, pady=8)
        self.head_tools = tk.Frame(self.head, bg=T.CARD)
        self.head_tools.pack(side="right", padx=10, pady=8)
        W.flat_button(self.head_tools, "分享到同盟", self.do_share, fg=T.BRAND_D, bg=T.CARD,
                      hover=T.BRAND_L, font=T.F_SMALL).pack(side="left", padx=3)
        W.flat_button(self.head_tools, "导出ZIP", self.do_export, fg=T.BRAND_D, bg=T.CARD,
                      hover=T.BRAND_L, font=T.F_SMALL).pack(side="left", padx=3)
        W.flat_button(self.head_tools, "浏览器打开", self.open_in_browser, fg=T.CYAN, bg=T.CARD,
                      hover=T.BRAND_L, font=T.F_SMALL).pack(side="left", padx=3)

        # 中部：消息 + 右信息面板
        mid = tk.Frame(right, bg=T.BG)
        mid.pack(fill="both", expand=True, padx=8, pady=(0, 4))

        self.msg_box = W.ScrollFrame(mid, bg=T.CARD)
        self.msg_box.pack(side="left", fill="both", expand=True)
        self._msg_body = self.msg_box.body

        info = tk.Frame(mid, bg=T.BG, width=260)
        info.pack(side="left", fill="y", padx=(6, 0))
        info.pack_propagate(False)
        self.info_tabs = tk.Frame(info, bg=T.BG)
        self.info_tabs.pack(fill="x")
        self._tab = tk.StringVar(value="members")
        for txt, val in (("在场/成员", "members"), ("看板", "board")):
            tk.Radiobutton(self.info_tabs, text=txt, variable=self._tab, value=val,
                           bg=T.BG, fg=T.INK2, font=T.F_SMALL,
                           command=self.render_info).pack(side="left", padx=6)
        self.info_body = W.ScrollFrame(info, bg=T.CARD)
        self.info_body.pack(fill="both", expand=True, pady=4)
        self._info_body = self.info_body.body

        # 底部：发送条
        send = tk.Frame(right, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
        send.pack(fill="x", padx=8, pady=(0, 8))
        top = tk.Frame(send, bg=T.CARD)
        top.pack(fill="x", padx=10, pady=(6, 2))
        tk.Label(top, text="类型", bg=T.CARD, fg=T.INK2, font=T.F_SMALL).pack(side="left")
        self.cb_type = W.combo(top, ["文字", "指令", "点位", "战报", "通知"], width=10)
        self.cb_type.pack(side="left", padx=4)
        self.cb_type.set("文字")
        self.var_mention = tk.BooleanVar()
        self.cb_mention = tk.Checkbutton(top, text="@全体", variable=self.var_mention,
                                         bg=T.CARD, fg=T.WARN, font=T.F_SMALL,
                                         activebackground=T.CARD, cursor="hand2")
        self.cb_mention.pack(side="left", padx=6)
        self.var_hl = tk.BooleanVar()
        self.cb_hl = tk.Checkbutton(top, text="标红指令", variable=self.var_hl,
                                    bg=T.CARD, fg=T.WARN, font=T.F_SMALL,
                                    activebackground=T.CARD, cursor="hand2")
        self.cb_hl.pack(side="left", padx=6)
        self.cb_type.bind("<<ComboboxSelected>>", self._sync_send_opts)
        self.lbl_send_state = tk.Label(top, text="", bg=T.CARD, fg=T.INK3, font=T.F_TINY)
        self.lbl_send_state.pack(side="right")
        bot = tk.Frame(send, bg=T.CARD)
        bot.pack(fill="x", padx=10, pady=(0, 6))
        self.txt_msg = tk.Text(bot, height=3, font=T.F_BODY, bd=1, bg=T.CARD, fg=T.INK,
                               insertbackground=T.INK, relief="flat",
                               highlightbackground=T.LINE, wrap="word")
        self.txt_msg.pack(side="left", fill="both", expand=True)
        W.primary_button(bot, "发送", self.do_send, width=72).pack(side="right", padx=(6, 0))

        # 提示
        self.lbl_hint = tk.Label(right, text="", bg=T.BG, fg=T.INK3, font=T.F_SMALL)
        self.lbl_hint.pack(fill="x", padx=10, pady=(0, 4))

    # ===================== 首屏 =====================
    def on_show(self):
        if not self.loaded:
            self.load_bootstrap()
        else:
            self.refresh_current()

    def load_bootstrap(self):
        self.busy(True)

        def work():
            return self.api.channel_bootstrap()

        def done(d):
            self.busy(False)
            self.loaded = True
            if not d or not d.get("ok"):
                self._show_hint("加载失败：请先在设置中登录，或确认账号已加入同盟。")
                return
            self.me = d.get("me")
            self.types = d.get("types") or {}
            self.groups = d.get("groups") or []
            self.channels = []
            for g in self.groups:
                self.channels.extend(g.get("channels") or [])
            self._render_list()
            # 默认选中第一个频道
            if self.channels:
                self.select_channel(self.channels[0].get("id"))
            else:
                self._show_hint("你还没有任何频道。用上方「频道号」加入，或点「＋ 创建频道」。")

        def fail(e):
            self.busy(False)
            self._show_hint("加载失败：%s" % e)

        W.run_async(self, work, done, fail)

    def _render_list(self):
        for w in self._list_body.winfo_children():
            w.destroy()
        if not self.channels:
            W.empty_hint(self._list_body, "暂无频道", "加入或创建后显示在此").pack(padx=10, pady=20)
            return
        for g in self.groups:
            gname = GROUP_LABEL.get(g.get("group"), g.get("group", ""))
            gh = tk.Label(self._list_body, text=gname, bg=T.BG, fg=T.INK3,
                          font=(T.FONT, 9, "bold"), anchor="w")
            gh.pack(fill="x", padx=10, pady=(8, 2))
            for ch in g.get("channels") or []:
                self._channel_item(ch)

    def _channel_item(self, ch):
        cid = ch.get("id")
        row = tk.Frame(self._list_body, bg=T.CARD if cid == self.cur else T.BG,
                       cursor="hand2", highlightthickness=1,
                       highlightbackground=(T.LINE if cid == self.cur else T.BG))
        row.pack(fill="x", padx=6, pady=2)
        nm = tk.Label(row, text=ch.get("name", "?"), bg=row.cget("bg"), fg=T.INK,
                      font=(T.FONT, 10, "bold"), anchor="w")
        nm.pack(side="left", padx=8, pady=5)
        no = tk.Label(row, text="#" + str(ch.get("channelNo", "")), bg=row.cget("bg"),
                      fg=T.BRAND_D, font=T.F_TINY, anchor="e")
        no.pack(side="right", padx=8)
        row.bind("<Button-1>", lambda e, c=cid: self.select_channel(c))
        for c in (nm, no):
            c.bind("<Button-1>", lambda e, cc=cid: self.select_channel(cc))

    # ===================== 加入 / 创建 =====================
    def do_join(self):
        no = self.ent_no.get().strip().upper()
        pwd = self.ent_pwd.get().strip()
        if not no:
            self.toast("请输入频道号", "warn")
            return

        def work():
            return self.api.channel_join(no, pwd, confirm=False)

        def done(d):
            if not d:
                self.toast("加入失败", "err")
                return
            if d.get("needConfirm"):
                if W.confirm(self, d.get("notice", "确认加入该频道？"), "跨同盟确认"):
                    self._join_confirm(no, pwd)
                return
            if d.get("pending"):
                self.toast(d.get("message", "已提交申请，等待管理审核"), "info")
                self.load_bootstrap()
                return
            if d.get("approved"):
                self.toast("已加入频道", "ok")
                self.load_bootstrap()
                return
            self.toast(d.get("message", "已处理"), "info")

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def _join_confirm(self, no, pwd):
        def work():
            return self.api.channel_join(no, pwd, confirm=True)

        def done(d):
            self.toast(d.get("message", "已加入频道"), "ok")
            self.load_bootstrap()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def open_create(self):
        win = tk.Toplevel(self.winfo_toplevel())
        win.title("创建频道")
        win.configure(bg=T.CARD)
        win.transient(self.winfo_toplevel())
        win.resizable(False, False)
        pad = tk.Frame(win, bg=T.CARD)
        pad.pack(padx=16, pady=14)
        tk.Label(pad, text="频道名称", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=0, column=0, sticky="w", pady=4)
        ent_name = W.entry(pad, width=22)
        ent_name.grid(row=0, column=1, pady=4, padx=(6, 0))
        tk.Label(pad, text="类型", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=1, column=0, sticky="w", pady=4)
        cb_type = W.combo(pad, ["主频道", "子频道", "私有", "临时"], width=16)
        cb_type.set("子频道")
        cb_type.grid(row=1, column=1, pady=4, padx=(6, 0))
        tk.Label(pad, text="可见范围", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=2, column=0, sticky="w", pady=4)
        cb_vis = W.combo(pad, ["同盟成员可见", "私有（需密码）"], width=16)
        cb_vis.set("同盟成员可见")
        cb_vis.grid(row=2, column=1, pady=4, padx=(6, 0))
        tk.Label(pad, text="密码（私有时）", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=3, column=0, sticky="w", pady=4)
        ent_pwd = W.entry(pad, width=22)
        ent_pwd.grid(row=3, column=1, pady=4, padx=(6, 0))
        tk.Label(pad, text="有效期天（临时）", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=4, column=0, sticky="w", pady=4)
        ent_exp = W.entry(pad, width=22)
        ent_exp.insert(0, "7")
        ent_exp.grid(row=4, column=1, pady=4, padx=(6, 0))

        def submit():
            tmap = {"主频道": "main", "子频道": "sub", "私有": "pri", "临时": "tmp"}
            vmap = {"同盟成员可见": "members", "私有（需密码）": "private"}
            payload = {
                "type": tmap.get(cb_type.get(), "sub"),
                "name": ent_name.get().strip(),
                "visibility": vmap.get(cb_vis.get(), "members"),
                "password": ent_pwd.get().strip() or None,
            }
            exp = ent_exp.get().strip()
            if payload["type"] == "tmp" and exp.isdigit():
                payload["expireDays"] = int(exp)

            def work():
                return self.api.channel_create(payload)

            def done(d):
                if not d or not d.get("ok"):
                    self.toast("创建失败", "err")
                    return
                self.toast("已创建频道 #%s" % d.get("channelNo", ""), "ok")
                win.destroy()
                self.load_bootstrap()

            W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

        row = tk.Frame(pad, bg=T.CARD)
        row.grid(row=5, column=0, columnspan=2, pady=(10, 0))
        W.primary_button(row, "创建", submit, width=90).pack(side="left", padx=4)
        W.flat_button(row, "取消", win.destroy, fg=T.INK2, bg=T.CARD, hover=T.BRAND_L,
                      font=T.F_SMALL).pack(side="left", padx=4)

    # ===================== 频道详情 =====================
    def select_channel(self, cid):
        if cid == self.cur:
            return
        self.cur = cid
        self._render_list()
        self.load_state()

    def refresh_current(self):
        if self.cur:
            self.load_state()

    def load_state(self):
        if not self.cur:
            return
        self.busy(True)

        def work():
            d = self.api.channel_state(self.cur)
            if d and d.get("ok"):
                try:
                    apps = self.api.channel_applications(self.cur)
                    d["__apps"] = (apps or {}).get("items") or []
                except Exception:
                    d["__apps"] = []
            return d

        def done(d):
            self.busy(False)
            if not d or not d.get("ok"):
                self._show_hint("频道加载失败：频道可能已删除或无权限。")
                return
            self.state = d
            self.role = d.get("role")
            self.can_manage = bool(d.get("canManage"))
            self.pending = d.get("__apps") or []
            self._render_head(d)
            self._render_messages(d)
            self.render_info()
            self.start_poll()

        W.run_async(self, work, done, lambda e: self._show_hint("频道加载失败：%s" % e))

    def _render_head(self, d):
        ch = d.get("channel") or {}
        self.lbl_title.config(text=ch.get("name", "频道"))
        meta = []
        meta.append("#" + str(ch.get("channelNo", "")))
        meta.append(TYPE_LABEL.get(ch.get("channelType"), ch.get("channelType", "")))
        if d.get("online") is not None:
            meta.append("在场 %d" % len(d.get("online") or []))
        if d.get("announcement"):
            meta.append("📌" + (d.get("announcement") or "")[:24])
        self.lbl_meta.config(text="  ·  ".join(meta))
        # 管理工具可见性
        for w in self.head_tools.winfo_children():
            w.pack_forget()
        W.flat_button(self.head_tools, "分享到同盟", self.do_share, fg=T.BRAND_D, bg=T.CARD,
                      hover=T.BRAND_L, font=T.F_SMALL).pack(side="left", padx=3)
        W.flat_button(self.head_tools, "导出ZIP", self.do_export, fg=T.BRAND_D, bg=T.CARD,
                      hover=T.BRAND_L, font=T.F_SMALL).pack(side="left", padx=3)
        W.flat_button(self.head_tools, "浏览器打开", self.open_in_browser, fg=T.CYAN, bg=T.CARD,
                      hover=T.BRAND_L, font=T.F_SMALL).pack(side="left", padx=3)
        if self.can_manage:
            W.flat_button(self.head_tools, "管理", self.open_manage, fg=T.WARN, bg=T.CARD,
                          hover=T.WARN_L, font=T.F_SMALL).pack(side="left", padx=3)

    def _render_messages(self, d):
        for w in self._msg_body.winfo_children():
            w.destroy()
        msgs = d.get("messages") or []
        msgs.sort(key=lambda m: (not m.get("pinned"), MSG_ORDER.get(m.get("msgType"), 9),
                                 m.get("createdSec", 0)))
        if not msgs:
            W.empty_hint(self._msg_body, "还没有消息", "在下方输入框发送第一条").pack(padx=10, pady=20)
        for m in msgs:
            self._msg_row(m)
        self._sync_send_opts()

    def _msg_row(self, m):
        bg = T.BRAND_L if m.get("pinned") else T.CARD
        row = tk.Frame(self._msg_body, bg=bg, highlightthickness=1,
                       highlightbackground=(T.BRAND if m.get("pinned") else T.LINE_SOFT))
        row.pack(fill="x", padx=6, pady=2)
        # 头部：发送者 + 类型 + 时间
        h = tk.Frame(row, bg=row.cget("bg"))
        h.pack(fill="x", padx=8, pady=(5, 0))
        who = m.get("senderName") or "匿名"
        tk.Label(h, text=who, bg=h.cget("bg"), fg=T.INK, font=(T.FONT, 10, "bold"),
                 anchor="w").pack(side="left")
        mt = m.get("msgType", "text")
        tag = tk.Label(h, text=MSG_LABEL.get(mt, mt), bg=h.cget("bg"),
                       fg=MSG_COLOR.get(mt, T.INK2), font=T.F_TINY, anchor="w")
        tag.pack(side="left", padx=6)
        if m.get("tag"):
            tk.Label(h, text="【%s】" % m.get("tag"), bg=h.cget("bg"), fg=T.WARN,
                     font=T.F_TINY).pack(side="left")
        if m.get("extra", {}).get("mentionAll"):
            tk.Label(h, text="@全体", bg=h.cget("bg"), fg=T.WARN, font=T.F_TINY).pack(
                side="left", padx=2)
        tk.Label(h, text=m.get("createdAt", ""), bg=h.cget("bg"), fg=T.INK3,
                 font=T.F_TINY, anchor="e").pack(side="right")
        # 正文
        body = m.get("content") or ""
        tk.Label(row, text=body, bg=row.cget("bg"), fg=(T.WARN if m.get("highlight") else T.INK),
                 font=T.F_BODY, anchor="w", justify="left", wraplength=520).pack(
            fill="x", padx=8, pady=(1, 4))
        # 管理操作
        if self.can_manage:
            act = tk.Frame(row, bg=row.cget("bg"))
            act.pack(fill="x", padx=8, pady=(0, 5))
            mid = m.get("id")
            W.flat_button(act, "置顶", lambda mm=mid: self.mark_msg(mm, pinned=True),
                          fg=T.BRAND_D, bg=row.cget("bg"), hover=T.BRAND_L, font=T.F_TINY).pack(side="left", padx=2)
            W.flat_button(act, "取消置顶", lambda mm=mid: self.mark_msg(mm, pinned=False),
                          fg=T.INK2, bg=row.cget("bg"), hover=T.BRAND_L, font=T.F_TINY).pack(side="left", padx=2)
            W.flat_button(act, "标红", lambda mm=mid: self.mark_msg(mm, highlight=True),
                          fg=T.WARN, bg=row.cget("bg"), hover=T.WARN_L, font=T.F_TINY).pack(side="left", padx=2)
            W.flat_button(act, "标注", lambda mm=mid: self.mark_tag(mm),
                          fg=T.INK2, bg=row.cget("bg"), hover=T.BRAND_L, font=T.F_TINY).pack(side="left", padx=2)
            W.flat_button(act, "撤回", lambda mm=mid: self.mark_msg(mm, revoke=True),
                          fg=T.WARN, bg=row.cget("bg"), hover=T.WARN_L, font=T.F_TINY).pack(side="left", padx=2)

    def render_info(self):
        for w in self._info_body.winfo_children():
            w.destroy()
        if self._tab.get() == "members":
            self._render_members()
        else:
            self._render_board()

    def _render_members(self):
        members = self.state.get("members") or []
        online = set((self.state.get("online") or []))
        # 待审（仅管理可见）
        if self.can_manage:
            for a in self.pending:
                r = tk.Frame(self._info_body, bg=T.WARN_L, highlightthickness=1,
                             highlightbackground=T.WARN)
                r.pack(fill="x", padx=4, pady=2)
                tk.Label(r, text="待审：%s" % a.get("gameName") or a.get("userName"),
                         bg=r.cget("bg"), fg=T.WARN, font=T.F_SMALL, anchor="w").pack(
                    side="left", padx=6, pady=4)
                W.flat_button(r, "通过", lambda uid=a.get("userId"): self.approve(uid, False),
                              fg=T.POS, bg=r.cget("bg"), hover=T.POS_L, font=T.F_TINY).pack(side="right", padx=2)
                W.flat_button(r, "驳回", lambda uid=a.get("userId"): self.approve(uid, True),
                              fg=T.WARN, bg=r.cget("bg"), hover=T.WARN_L, font=T.F_TINY).pack(side="right", padx=2)
        if not members:
            W.empty_hint(self._info_body, "暂无成员").pack(padx=8, pady=16)
        for m in sorted(members, key=lambda x: ROLE_ORDER.get(x.get("role"), 9)):
            r = tk.Frame(self._info_body, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
            r.pack(fill="x", padx=4, pady=2)
            dot = tk.Label(r, text="●", bg=T.CARD,
                           fg=(T.POS if int(m.get("userId", 0)) in online else T.INK3),
                           font=T.F_TINY)
            dot.pack(side="left", padx=(6, 2))
            name = m.get("gameName") or m.get("userName") or "?"
            tk.Label(r, text=name, bg=T.CARD, fg=T.INK, font=T.F_SMALL, anchor="w").pack(
                side="left", padx=2)
            tk.Label(r, text=ROLE_LABEL.get(m.get("role"), m.get("role", "")),
                     bg=T.CARD, fg=T.BRAND_D, font=T.F_TINY).pack(side="right", padx=6)
            if self.can_manage and int(m.get("userId", 0)) != (self.me or {}).get("id"):
                W.flat_button(r, "踢", lambda uid=m.get("userId"): self.kick(uid),
                              fg=T.WARN, bg=T.CARD, hover=T.WARN_L, font=T.F_TINY).pack(side="right", padx=2)

    def _render_board(self):
        board = self.state.get("board") or []
        if not board:
            W.empty_hint(self._info_body, "看板为空",
                         "管理可在频道内添加集结/点位/公告").pack(padx=8, pady=16)
        for b in board:
            r = tk.Frame(self._info_body, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
            r.pack(fill="x", padx=4, pady=2)
            kind = {"rally": "集结", "point": "点位", "announcement": "公告"}.get(b.get("kind"), b.get("kind", ""))
            tk.Label(r, text="[%s] %s" % (kind, b.get("title", "")), bg=T.CARD, fg=T.INK,
                     font=(T.FONT, 10, "bold"), anchor="w").pack(fill="x", padx=8, pady=(5, 0))
            if b.get("content"):
                tk.Label(r, text=b.get("content"), bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                         anchor="w", wraplength=230, justify="left").pack(fill="x", padx=8, pady=(1, 4))
            if self.can_manage:
                st = b.get("status", "todo")
                W.flat_button(r, "状态:%s" % st, lambda bid=b.get("id"): self.board_cycle(bid, st),
                              fg=T.BRAND_D, bg=T.CARD, hover=T.BRAND_L, font=T.F_TINY).pack(
                    side="left", padx=6, pady=(0, 5))
                W.flat_button(r, "删", lambda bid=b.get("id"): self.board_delete(bid),
                              fg=T.WARN, bg=T.CARD, hover=T.WARN_L, font=T.F_TINY).pack(
                    side="left", padx=2, pady=(0, 5))

    # ===================== 发送 =====================
    def _sync_send_opts(self, e=None):
        mt = self.cb_type.get()
        self.cb_type_map = {"文字": "text", "指令": "command", "点位": "point",
                            "战报": "report", "通知": "notice"}
        self.cb_hl.config(state=("normal" if mt == "指令" else "disabled"))
        if mt != "指令":
            self.var_hl.set(False)
        adv = (self.me or {}).get("tier", 0) >= 3
        self.cb_mention.config(state=("normal" if adv else "disabled"))
        if not adv:
            self.var_mention.set(False)

    def do_send(self):
        if not self.cur:
            self.toast("请先选择一个频道", "warn")
            return
        content = self.txt_msg.get("1.0", "end").strip()
        mt = self.cb_type_map.get(self.cb_type.get(), "text")
        if not content and mt == "text":
            self.toast("消息不能为空", "warn")
            return
        mention = self.var_mention.get()
        hl = self.var_hl.get()

        def work():
            return self.api.channel_send(self.cur, mt, content, mention_all=mention, highlight=hl)

        def done(d):
            if not d or not d.get("ok"):
                self.toast("发送失败", "err")
                return
            self.txt_msg.delete("1.0", "end")
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    # ===================== 消息标注 =====================
    def mark_msg(self, mid, **fields):
        def work():
            return self.api.channel_mark(self.cur, mid, **fields)

        def done(d):
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def mark_tag(self, mid):
        tag = simpledialog.askstring("自定义标注", "输入标注文字（≤30字）：", parent=self)
        if tag is None:
            return
        self.mark_msg(mid, tag=tag.strip())

    # ===================== 成员管理 =====================
    def approve(self, uid, reject):
        def work():
            return self.api.channel_approve(self.cur, uid, reject)

        def done(d):
            self.toast("已处理", "ok")
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def kick(self, uid):
        if not W.confirm(self, "确认将该成员踢出频道？", "踢出成员", danger=True):
            return

        def work():
            return self.api.channel_kick(self.cur, uid)

        def done(d):
            self.toast("已踢出", "ok")
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    # ===================== 看板 =====================
    def board_cycle(self, bid, cur):
        nxt = {"todo": "doing", "doing": "done", "done": "todo"}.get(cur, "todo")

        def work():
            return self.api.channel_board_upsert(self.cur, {"id": bid, "status": nxt})

        def done(d):
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def board_delete(self, bid):
        def work():
            return self.api.channel_board_delete(self.cur, bid)

        def done(d):
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    # ===================== 分享 / 导出 / 浏览器 =====================
    def do_share(self):
        if not self.cur:
            return

        def work():
            return self.api.channel_share(self.cur)

        def done(d):
            self.toast(d.get("text", "已分享到同盟"), "ok")

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def do_export(self):
        if not self.cur:
            return

        def work():
            t = self.api.channel_export_ticket(self.cur)
            if not t or not t.get("ok"):
                raise ApiError("获取导出票据失败")
            path = os.path.join(os.path.expanduser("~"), "Downloads",
                                "channel-%s.zip" % self.cur)
            n = self.api.channel_export_save(self.cur, t.get("ticket"), path)
            return path, n

        def done(res):
            path, n = res
            self.toast("已导出 %d 字节 → %s" % (n, path), "ok")

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def open_in_browser(self):
        if not self.cur:
            return
        url = self.api.base + "/channel?cid=" + str(self.cur)
        try:
            webbrowser.open(url)
        except Exception:
            self.toast("无法启动浏览器", "err")

    # ===================== 管理弹窗 =====================
    def open_manage(self):
        win = tk.Toplevel(self.winfo_toplevel())
        win.title("频道管理")
        win.configure(bg=T.CARD)
        win.transient(self.winfo_toplevel())
        win.resizable(False, False)
        pad = tk.Frame(win, bg=T.CARD)
        pad.pack(padx=16, pady=14)
        ch = (self.state or {}).get("channel") or {}

        def _act(label, fn, danger=False):
            W.btn(pad, label, fn, width=180).pack(fill="x", pady=3)

        _act("强制全员静音", self.mute_all)
        _act("重置频道号", self.regenerate)
        _act("归档频道", lambda: self.update_channel(status="archived"))
        _act("编辑公告", self.edit_announcement)
        _act("拉取成员内政截图", self.pull_screenshot)
        _act("删除频道（仅建立者）", self.delete_channel, danger=True)

    def mute_all(self):
        if not W.confirm(self, "确认强制全员静音（不含建立者）？", "强制静音", danger=True):
            return

        def work():
            return self.api.channel_mute(self.cur, all_=True)

        def done(d):
            self.toast("已强制全员静音", "ok")
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def regenerate(self):
        def work():
            return self.api.channel_regenerate(self.cur)

        def done(d):
            self.toast("已重置频道号：%s" % (d or {}).get("channelNo", ""), "ok")
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def update_channel(self, **payload):
        def work():
            return self.api.channel_update(self.cur, payload)

        def done(d):
            self.toast("已更新", "ok")
            self.load_state()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def edit_announcement(self):
        cur = (self.state or {}).get("channel") or {}
        cfg = cur.get("config") or {}
        txt = simpledialog.askstring("频道公告", "输入公告（≤500字）：",
                                     initialvalue=cfg.get("announcement", ""), parent=self)
        if txt is None:
            return
        self.update_channel(announcement=txt.strip())

    def pull_screenshot(self):
        uid = simpledialog.askinteger("拉取内政截图", "输入成员用户 ID：", parent=self)
        if not uid:
            return

        def work():
            return self.api.channel_screenshot(self.cur, uid)

        def done(d):
            if not d or not d.get("ok"):
                self.toast("拉取失败", "err")
                return
            msg = d.get("hint", "")
            if d.get("url"):
                msg += "  " + d.get("url")
            self.toast(msg, "ok")

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    def delete_channel(self):
        if not W.confirm(self, "确认删除该频道？此操作不可恢复。", "删除频道", danger=True):
            return

        def work():
            return self.api.channel_delete(self.cur)

        def done(d):
            self.toast("已删除频道", "ok")
            self.cur = None
            self.load_bootstrap()

        W.run_async(self, work, done, lambda e: self.toast(str(e), "err"))

    # ===================== 轮询 =====================
    def start_poll(self):
        self.stop_poll()
        if not self.cur:
            return
        self._poll = self.after(8000, self._poll_tick)

    def _poll_tick(self):
        if self._destroyed or not self.cur:
            return
        # 轻量刷新，不打 busy
        def work():
            return self.api.channel_state(self.cur)

        def done(d):
            if d and d.get("ok"):
                self.state = d
                self._render_messages(d)
                self.render_info()

        W.run_async(self, work, done, None)
        self._poll = self.after(8000, self._poll_tick)

    def stop_poll(self):
        if self._poll:
            try:
                self.after_cancel(self._poll)
            except Exception:
                pass
            self._poll = None

    def _show_hint(self, text):
        try:
            self.lbl_hint.config(text=text)
        except Exception:
            pass

    def destroy(self):
        self._destroyed = True
        self.stop_poll()
        try:
            super().destroy()
        except Exception:
            pass
