# -*- coding: utf-8 -*-
"""联合指挥：指挥发布指令，成员接收响应 + 上报战况。

服务端接口（全部需要 Bearer token）：
  GET    /api/platform/command/init                  初始化（同盟 / 角色 / 类型字典）
  GET    /api/platform/command/orders                指令列表
  POST   /api/platform/command/orders                发指令（仅指挥）
  DELETE /api/platform/command/orders/:id            删指令（仅指挥）
  POST   /api/platform/command/orders/:id/read       标记已读
  POST   /api/platform/command/orders/:id/respond    响应（respond / goto）
  GET    /api/platform/command/orders/:id/responses  响应明细
  GET    /api/platform/command/reports               上报列表
  POST   /api/platform/command/reports               提交上报
  POST   /api/platform/command/reports/:id/reply     指挥回复

实时性：桌面端没有 WebSocket 通道（client/ 下无 WS 客户端），
所以用 3 秒轮询拉取指令 / 上报，页面开着就自动刷新。

会员闸门：高级同盟会员（tier 3/4/5）独占。
低等级账号调用上述接口服务端返回 403 + {needTier, tier, tierLabel}，
页面识别后展示升级引导，不再发请求。
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W

# 轮询间隔（秒）——桌面端无 WS 通道，用轮询代替实时推送
POLL_SECONDS = 3

# 指令类型 / 上报类型的本地兜底字典（init 接口拿不到时用）
_ORDER_KINDS = [("focus", "集火"), ("garrison", "驻守"), ("notice", "通知")]
_REPORT_TYPES = [("enemy", "敌情"), ("fallen", "被沦陷"), ("assembled", "集结完成"),
                 ("arrived", "部队到达"), ("other", "其他")]

# 指令类型配色（卡片左侧色条）
_KIND_COLOR = {"focus": T.WARN, "garrison": T.BRAND, "notice": T.CYAN}


def _fmt_coord(order):
    """指令坐标的可读文本：有结构化坐标优先显示 X/Y。"""
    x, y = order.get("xCoord"), order.get("yCoord")
    if x is not None and y is not None:
        return "%s（X %s / Y %s）" % (order.get("coord") or "", x, y)
    return order.get("coord") or ""


def _clip(parent, text):
    """把文本放进系统剪贴板（失败不致命）。"""
    try:
        parent.clipboard_clear()
        parent.clipboard_append(text)
    except Exception:
        pass


# 本机数据端的本地服务（默认 3999）——它在本机的模拟器上执行跳转
_LOCAL_BRIDGE = "http://127.0.0.1:3999"


def _local_goto(x, y):
    """让本机数据端执行跳转。成功返回 True，失败/没开数据端返回 False。

    数据端没开时连接会直接被拒（Connection refused），所以这里
    不用超时太长 —— 1.5 秒足够本机回环。
    """
    import json
    import urllib.request
    try:
        data = json.dumps({"x": x, "y": y}).encode("utf-8")
        req = urllib.request.Request(
            _LOCAL_BRIDGE + "/api/nav/goto",
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=1.5) as r:
            body = json.loads(r.read().decode("utf-8", "ignore") or "{}")
            return bool(body.get("ok"))
    except Exception:
        return False


class CommandPage(W.Page):
    title = "联合指挥"
    subtitle = "指挥发布指令 · 成员响应与战况上报"

    def build(self):
        sc = W.ScrollFrame(self, bg=T.BG)
        sc.pack(fill="both", expand=True)
        body = sc.body

        pad = tk.Frame(body, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=16, pady=(12, 16))

        # ---- 顶部角色条 ----
        head = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        head.pack(fill="x")
        W.section(head, "我的角色", "")

        hrow = tk.Frame(head, bg=T.CARD)
        hrow.pack(fill="x", padx=14, pady=(0, 10))
        self.lbl_alliance = tk.Label(hrow, text="同盟 —", bg=T.CARD, fg=T.INK,
                                     font=(T.FONT, 10, "bold"), anchor="w")
        self.lbl_alliance.pack(side="left")
        self.lbl_role = tk.Label(hrow, text="身份 —", bg=T.BRAND_L, fg=T.BRAND_D,
                                 font=T.F_SMALL, padx=10, pady=3)
        self.lbl_role.pack(side="left", padx=(12, 0))
        self.lbl_poll = tk.Label(hrow, text="每 3 秒自动刷新", bg=T.CARD,
                                 fg=T.INK3, font=T.F_TINY)
        self.lbl_poll.pack(side="right")

        # ---- 闸门容器（等级不足时显示升级引导，正常时隐藏）----
        self.gate_box = tk.Frame(pad, bg=T.BG)
        self.gate_box.pack(fill="x", pady=(12, 0))
        self._gate_built = False

        # ---- 内容容器 ----
        self.body_box = tk.Frame(pad, bg=T.BG)
        self.body_box.pack(fill="both", expand=True, pady=(12, 0))

        # 指挥端：发布指令表单
        self.cmd_box = tk.Frame(self.body_box, bg=T.BG)
        self.cmd_box.pack(fill="x")
        self._build_publish()

        # 成员端：上报表单
        self.mem_box = tk.Frame(self.body_box, bg=T.BG)
        self.mem_box.pack(fill="x", pady=(12, 0))
        self._build_report_form()

        # 指令列表
        self.orders_card = tk.Frame(self.body_box, bg=T.CARD, highlightthickness=1,
                                    highlightbackground=T.LINE)
        self.orders_card.pack(fill="both", expand=True, pady=(12, 0))
        self._build_orders()

        # 上报列表（指挥端看全部，成员端只看自己的 —— 服务端按角色过滤）
        self.reports_card = tk.Frame(self.body_box, bg=T.CARD, highlightthickness=1,
                                     highlightbackground=T.LINE)
        self.reports_card.pack(fill="both", expand=True, pady=(12, 0))
        self._build_reports()

        self._init = {}
        self._can_cmd = False
        self._orders = []
        self._reports = []
        self._timer = None
        self._loading = False

    # ==================== 指挥端：发布指令 ====================
    def _build_publish(self):
        card = tk.Frame(self.cmd_box, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="x")
        W.section(card, "发布指挥指令", "推送给本同盟全体成员")

        grid = tk.Frame(card, bg=T.CARD)
        grid.pack(fill="x", padx=14, pady=(0, 6))
        grid.grid_columnconfigure(1, weight=1)

        tk.Label(grid, text="指令类型", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=0, column=0, sticky="w", pady=4)
        self.var_kind = tk.StringVar(value="集火")
        self.cb_kind = W.combo(grid, ["集火", "驻守", "通知"], width=12,
                                textvariable=self.var_kind)
        self.cb_kind.grid(row=0, column=1, sticky="w", pady=4)

        tk.Label(grid, text="标题", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=1, column=0, sticky="w", pady=4)
        self.var_title = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_title, width=42,
                  font=T.F_BODY).grid(row=1, column=1, sticky="w", pady=4)

        tk.Label(grid, text="内容", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=2, column=0, sticky="nw", pady=4)
        self.txt_content = tk.Text(grid, height=3, font=T.F_BODY, bd=1,
                                   bg=T.CARD, fg=T.INK,
                                   insertbackground=T.INK,
                                   highlightthickness=1,
                                   highlightbackground=T.LINE, wrap="word")
        self.txt_content.grid(row=2, column=1, sticky="ew", pady=4)

        tk.Label(grid, text="坐标", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=3, column=0, sticky="w", pady=4)
        self.var_coord = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_coord, width=24,
                  font=T.F_BODY).grid(row=3, column=1, sticky="w", pady=4)

        tk.Label(grid, text="集合时间", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=4, column=0, sticky="w", pady=4)
        self.var_meet = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_meet, width=24,
                  font=T.F_BODY).grid(row=4, column=1, sticky="w", pady=4)

        row = tk.Frame(card, bg=T.CARD)
        row.pack(fill="x", padx=14, pady=(2, 12))
        self.var_urgent = tk.IntVar(value=0)
        tk.Checkbutton(row, text="紧急提醒", variable=self.var_urgent,
                       bg=T.CARD, fg=T.WARN, activebackground=T.CARD,
                       selectcolor=T.CARD, activeforeground=T.WARN,
                       font=T.F_SMALL, cursor="hand2",
                       highlightthickness=0, bd=0).pack(side="left")
        self.btn_pub = W.primary_button(row, "发布指令", self._publish)
        self.btn_pub.pack(side="left", padx=(14, 0))
        self.lbl_pub_state = tk.Label(row, text="", bg=T.CARD, fg=T.INK3,
                                      font=T.F_TINY)
        self.lbl_pub_state.pack(side="left", padx=(12, 0))

    # ==================== 成员端：上报表单 ====================
    def _build_report_form(self):
        card = tk.Frame(self.mem_box, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="x")
        W.section(card, "上报战况", "敌情 / 被沦陷 / 集结完成 / 部队到达")

        grid = tk.Frame(card, bg=T.CARD)
        grid.pack(fill="x", padx=14, pady=(0, 6))
        grid.grid_columnconfigure(1, weight=1)

        tk.Label(grid, text="上报类型", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=0, column=0, sticky="w", pady=4)
        self.var_rtype = tk.StringVar(value="敌情")
        self.cb_rtype = W.combo(grid, ["敌情", "被沦陷", "集结完成", "部队到达",
                                        "其他"], width=12, textvariable=self.var_rtype)
        self.cb_rtype.grid(row=0, column=1, sticky="w", pady=4)

        tk.Label(grid, text="坐标", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=1, column=0, sticky="w", pady=4)
        self.var_rcoord = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_rcoord, width=24,
                  font=T.F_BODY).grid(row=1, column=1, sticky="w", pady=4)

        tk.Label(grid, text="文字说明", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=2, column=0, sticky="nw", pady=4)
        self.txt_rcontent = tk.Text(grid, height=3, font=T.F_BODY, bd=1,
                                    bg=T.CARD, fg=T.INK,
                                    insertbackground=T.INK,
                                    highlightthickness=1,
                                    highlightbackground=T.LINE, wrap="word")
        self.txt_rcontent.grid(row=2, column=1, sticky="ew", pady=4)

        row = tk.Frame(card, bg=T.CARD)
        row.pack(fill="x", padx=14, pady=(2, 12))
        self.btn_report = W.primary_button(row, "提交上报", self._submit_report)
        self.btn_report.pack(side="left")
        self.lbl_rep_state = tk.Label(row, text="", bg=T.CARD, fg=T.INK3,
                                      font=T.F_TINY)
        self.lbl_rep_state.pack(side="left", padx=(12, 0))

    # ==================== 指令列表 ====================
    def _build_orders(self):
        bar = tk.Frame(self.orders_card, bg=T.CARD)
        bar.pack(fill="x", padx=14, pady=(10, 6))
        tk.Label(bar, text="指令列表", bg=T.CARD, fg=T.INK,
                 font=(T.FONT, 10, "bold")).pack(side="left")
        self.lbl_orders = tk.Label(bar, text="共 0 条", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY)
        self.lbl_orders.pack(side="left", padx=(10, 0))
        W.flat_button(bar, "刷新", self._load_orders).pack(side="right")

        # 选中行的操作按钮条
        ops = tk.Frame(self.orders_card, bg=T.CARD)
        ops.pack(fill="x", padx=14, pady=(0, 6))
        self.btn_read = W.btn(ops, "标记已读", self._mark_read)
        self.btn_read.pack(side="left")
        self.btn_respond = W.btn(ops, "响应", self._respond)
        self.btn_respond.pack(side="left", padx=(6, 0))
        self.btn_goto = W.btn(ops, "前往", self._goto)
        self.btn_goto.pack(side="left", padx=(6, 0))
        self.btn_responses = W.btn(ops, "响应明细", self._show_responses)
        self.btn_responses.pack(side="left", padx=(6, 0))
        self.btn_del = W.btn(ops, "删除指令", self._delete_order, danger=True)
        self.btn_del.pack(side="left", padx=(6, 0))
        self.lbl_sel = tk.Label(ops, text="未选中指令", bg=T.CARD, fg=T.INK3,
                                font=T.F_TINY)
        self.lbl_sel.pack(side="left", padx=(12, 0))

        self.tbl_orders = W.DataTable(self.orders_card, [
            ("kindText", "类型", 70, "center"),
            ("title", "标题", 150, "w"),
            ("content", "内容", 220, "w"),
            ("coordText", "坐标", 140, "w"),
            ("meetAt", "集合时间", 130, "w"),
            ("urgentText", "紧急", 50, "center"),
            ("readText", "状态", 60, "center"),
            ("respText", "响应", 60, "center"),
            ("createdByName", "发布人", 90, "w"),
            ("createdAt", "时间", 140, "w"),
        ], height=10, on_select=self._on_select_order,
            export_name="联合指挥_指令列表")
        self.tbl_orders.pack(fill="both", expand=True, padx=10, pady=(0, 10))

    # ==================== 上报列表 ====================
    def _build_reports(self):
        bar = tk.Frame(self.reports_card, bg=T.CARD)
        bar.pack(fill="x", padx=14, pady=(10, 6))
        tk.Label(bar, text="上报列表", bg=T.CARD, fg=T.INK,
                 font=(T.FONT, 10, "bold")).pack(side="left")
        self.lbl_reports = tk.Label(bar, text="共 0 条", bg=T.CARD, fg=T.INK3,
                                    font=T.F_TINY)
        self.lbl_reports.pack(side="left", padx=(10, 0))

        # 筛选条
        filt = tk.Frame(self.reports_card, bg=T.CARD)
        filt.pack(fill="x", padx=14, pady=(0, 6))
        tk.Label(filt, text="类型", bg=T.CARD, fg=T.INK2, font=T.F_TINY).pack(
            side="left")
        self.var_filter = tk.StringVar(value="全部")
        self.cb_filter = W.combo(filt, ["全部", "敌情", "被沦陷", "集结完成",
                                         "部队到达", "其他"], width=11,
                                 textvariable=self.var_filter)
        self.cb_filter.pack(side="left", padx=(6, 0))
        self.cb_filter.bind("<<ComboboxSelected>>", lambda e: self._load_reports())
        self.var_unreplied = tk.IntVar(value=0)
        tk.Checkbutton(filt, text="只看未回复", variable=self.var_unreplied,
                       bg=T.CARD, fg=T.INK2, activebackground=T.CARD,
                       selectcolor=T.CARD, activeforeground=T.BRAND_D,
                       font=T.F_TINY, cursor="hand2",
                       highlightthickness=0, bd=0,
                       command=self._load_reports).pack(side="left", padx=(10, 0))
        W.flat_button(filt, "刷新", self._load_reports).pack(side="right")

        # 指挥端回复区
        self.reply_row = tk.Frame(self.reports_card, bg=T.CARD)
        self.reply_row.pack(fill="x", padx=14, pady=(0, 6))
        tk.Label(self.reply_row, text="回复选中上报", bg=T.CARD, fg=T.INK2,
                 font=T.F_TINY).pack(side="left")
        self.var_reply = tk.StringVar()
        ttk.Entry(self.reply_row, textvariable=self.var_reply, width=36,
                  font=T.F_BODY).pack(side="left", padx=(6, 0))
        self.btn_reply = W.btn(self.reply_row, "回复", self._reply_report)
        self.btn_reply.pack(side="left", padx=(6, 0))
        self.lbl_rsel = tk.Label(self.reply_row, text="未选中上报", bg=T.CARD,
                                 fg=T.INK3, font=T.F_TINY)
        self.lbl_rsel.pack(side="left", padx=(10, 0))

        self.tbl_reports = W.DataTable(self.reports_card, [
            ("typeText", "类型", 80, "center"),
            ("createdByName", "上报人", 90, "w"),
            ("coordText", "坐标", 130, "w"),
            ("content", "说明", 220, "w"),
            ("createdAt", "时间", 140, "w"),
            ("replyText", "指挥回复", 200, "w"),
        ], height=9, on_select=self._on_select_report,
            export_name="联合指挥_上报表")
        self.tbl_reports.pack(fill="both", expand=True, padx=10, pady=(0, 10))

    # ==================== 生命周期 ====================
    def on_show(self):
        self._load_init()

    def refresh(self):
        self._load_init()

    def _load_init(self):
        """拉初始化：拿到角色（指挥/成员）与类型字典，并顺带加载两张表。"""
        if not self.api.logged_in:
            self._show_gate(0, "无会员", 3, "联合指挥", "请先登录后再使用联合指挥。")
            return
        api = self.api

        def work():
            return api.command_init()

        def done(d):
            self._init = d or {}
            # 服务端对「还没绑定同盟」返回 200 + noAlliance，属可引导状态
            if self._init.get("noAlliance"):
                self._stop_poll()
                self.body_box.pack_forget()
                self.lbl_alliance.configure(text="同盟 —")
                self.lbl_role.configure(text="未绑定同盟")
                self.gate_box.pack(fill="x")
                for c in self.gate_box.winfo_children():
                    c.destroy()
                box = tk.Frame(self.gate_box, bg=T.CARD, highlightthickness=1,
                               highlightbackground=T.GOLD)
                box.pack(fill="x")
                pad = tk.Frame(box, bg=T.CARD)
                pad.pack(fill="both", expand=True, padx=18, pady=16)
                tk.Label(pad, text="// 需要先绑定同盟", bg=T.CARD, fg=T.GOLD,
                         font=(T.FONT, 10, "bold")).pack(anchor="w")
                tk.Label(pad, text="联合指挥按同盟隔离指令与上报。\n"
                                   "请先到「个人资料」里绑定同盟，绑定后本页自动可用。",
                         bg=T.CARD, fg=T.INK2, font=T.F_SMALL, anchor="w",
                         justify="left").pack(anchor="w", pady=(8, 0))
                W.primary_button(pad, "前往个人资料",
                                 lambda: self.app.goto("profile")).pack(
                    anchor="w", pady=(12, 0))
                return
            self._can_cmd = bool(self._init.get("canCommand"))
            alliance = self._init.get("alliance") or {}
            name = alliance.get("name") or self._init.get("allianceName") or "—"
            self.lbl_alliance.configure(text="同盟 %s" % name)
            self.lbl_role.configure(
                text="指挥 · 可发布指令" if self._can_cmd else "成员 · 接收指令与上报")
            # 闸门已过（可能是升级后重新进入），恢复正文
            self.body_box.pack(fill="both", expand=True, pady=(12, 0))
            self._apply_role()
            self._load_orders()
            self._load_reports()
            self._start_poll()

        def fail(e):
            status = getattr(e, "status", 0)
            data = getattr(e, "data", None) or {}
            if status == 403:
                # 会员闸门：给出升级引导，不再请求后续接口
                self._show_gate(data.get("tier", 0), data.get("tierLabel", ""),
                                data.get("needTier", 3), "联合指挥",
                                getattr(e, "message", ""))
            else:
                self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _apply_role(self):
        """按角色切换界面：指挥才显示发布表单，成员才显示上报表单。"""
        if self._can_cmd:
            self.cmd_box.pack(fill="x")
            self.mem_box.pack_forget()
            self.reply_row.pack(fill="x", padx=14, pady=(0, 6))
            self.btn_del.pack(side="left", padx=(6, 0))
            self.btn_reply.pack(side="left", padx=(6, 0))
        else:
            self.cmd_box.pack_forget()
            self.mem_box.pack(fill="x", pady=(12, 0))
            self.reply_row.pack_forget()
            self.btn_del.pack_forget()
            self.btn_reply.pack_forget()
        self.lbl_poll.configure(text="每 %d 秒自动刷新" % POLL_SECONDS)

    def _show_gate(self, tier, tier_label, need_tier, feature, sub=""):
        """显示升级引导，隐藏正文并停掉轮询。"""
        self._stop_poll()
        self.body_box.pack_forget()
        for c in self.gate_box.winfo_children():
            c.destroy()
        W.member_gate(self.gate_box, tier=tier, tier_label=tier_label,
                      need_tier=need_tier, feature=feature,
                      sub=sub or "联合指挥为高级同盟会员专属功能，"
                                 "升级后即可发布指令、响应与查看战况。",
                      on_upgrade=self._go_subscribe)
        self._gate_built = True

    def _go_subscribe(self):
        """跳到订阅页升级会员。"""
        try:
            self.app.goto("subscribe")
        except Exception:
            self.toast("请在左侧「个人 · 会员订阅」中升级", "info")

    # ==================== 轮询 ====================
    def _start_poll(self):
        if self._timer is not None:
            return
        self._timer = self.after(POLL_SECONDS * 1000, self._poll_tick)

    def _stop_poll(self):
        if self._timer is not None:
            try:
                self.after_cancel(self._timer)
            except Exception:
                pass
            self._timer = None

    def _poll_tick(self):
        """每 3 秒拉一次指令 + 上报。页面不可见时跳过请求，只续期定时器。"""
        self._timer = None
        try:
            if self.winfo_ismapped():
                self._load_orders(quiet=True)
                self._load_reports(quiet=True)
        finally:
            if self._timer is None:
                try:
                    self._timer = self.after(POLL_SECONDS * 1000, self._poll_tick)
                except Exception:
                    self._timer = None

    def destroy(self):
        self._stop_poll()
        try:
            tk.Frame.destroy(self)
        except Exception:
            pass

    # ==================== 指令列表 ====================
    def _load_orders(self, quiet=False):
        if self._loading:
            return
        api = self.api

        def work():
            return api.command_orders()

        def done(d):
            self._loading = False
            rows = (d or {}).get("orders") or []
            self._orders = rows
            out = []
            for r in rows:
                x = dict(r)
                x["coordText"] = _fmt_coord(r)
                x["urgentText"] = "是" if r.get("urgent") else ""
                x["readText"] = "已读" if r.get("read") else "未读"
                x["respText"] = "%d 人" % int(r.get("responseCount") or 0)
                out.append(x)
            self.tbl_orders.set_rows(out)
            self.lbl_orders.configure(text="共 %d 条" % len(out))

        def fail(e):
            self._loading = False
            if not quiet:
                self.toast("指令加载失败：%s" % getattr(e, "message", e), "err")

        self._loading = True
        W.run_async(self, work, done, fail)

    def _on_select_order(self, row):
        """选中指令后刷新操作按钮的可用状态。"""
        if not row:
            self.lbl_sel.configure(text="未选中指令")
            self.btn_goto.configure(state="disabled")
            return
        self._sel_order = row
        can_goto = (row.get("kind") in ("focus", "garrison")) and row.get("hasCoord")
        self.btn_goto.configure(state="normal" if can_goto else "disabled")
        self.lbl_sel.configure(
            text="已选 #%s %s" % (row.get("id"), row.get("title") or ""))

    def _current_order(self):
        row = self.tbl_orders.selected()
        if not row:
            self.toast("请先在列表里选中一条指令", "info")
            return None
        return row

    def _mark_read(self):
        row = self._current_order()
        if not row:
            return
        oid = row.get("id")
        api = self.api

        def work():
            return api.command_order_read(oid)

        def done(_r):
            self.toast("已标记为已读", "ok")
            self._load_orders(quiet=True)

        def fail(e):
            self.toast("操作失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _respond(self):
        row = self._current_order()
        if not row:
            return
        oid = row.get("id")
        api = self.api

        def work():
            return api.command_order_respond(oid, "respond", "收到")

        def done(_r):
            self.toast("已响应指令", "ok")
            self._load_orders(quiet=True)

        def fail(e):
            self.toast("响应失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _goto(self):
        """前往：让本机模拟器跳到该坐标。

        两条通道：
          1) 本机数据端（127.0.0.1:3999）—— 数据端用 adb + uiautomator
             执行「打开地图 → 点放大镜 → 填 X/Y → 点跳转」，这是真正的一键跳转。
          2) 服务端广播 command.goto —— 跨机场景（数据端在别的电脑上）。

        两条都没有时退化成「坐标已复制」，成员自己粘到游戏里。
        """
        row = self._current_order()
        if not row:
            return
        x, y = row.get("xCoord"), row.get("yCoord")
        if x is None or y is None:
            self.toast("这条指令没有坐标", "info")
            return
        coord_txt = "X %s Y %s" % (x, y)
        _clip(self.winfo_toplevel(), coord_txt)
        oid = row.get("id")
        api = self.api

        def work():
            # 先问本机数据端：能跳就当场跳
            local = _local_goto(int(x), int(y))
            # 同时记一次响应（服务端据此广播给跨机的数据端）
            api.command_order_respond(oid, "goto", coord_txt)
            return local

        def done(local_ok):
            if local_ok:
                self.toast("已在本机模拟器上跳转到 X %s / Y %s（坐标也已复制）" % (x, y), "ok")
            else:
                self.toast("坐标 %s 已复制。"
                           "若你本机开着数据端会自动跳转，否则请在游戏地图放大镜里粘贴"
                           % coord_txt, "info")
            self._load_orders(quiet=True)

        def fail(e):
            # 记录失败也要让成员知道坐标已经拿到了
            _clip(self.winfo_toplevel(), coord_txt)
            self.toast("坐标 %s 已复制（响应记录失败：%s）"
                       % (coord_txt, getattr(e, "message", e)), "err")

        W.run_async(self, work, done, fail)

    def _show_responses(self):
        """查看这条指令谁响应了。"""
        row = self._current_order()
        if not row:
            return
        oid = row.get("id")
        api = self.api

        def work():
            return api.command_order_responses(oid)

        def done(d):
            rows = (d or {}).get("responses") or []
            if not rows:
                self.toast("还没有人响应这条指令", "info")
                return
            lines = []
            for r in rows:
                act = "前往" if r.get("action") == "goto" else "响应"
                lines.append("%s · %s%s" % (r.get("userName") or "-", act,
                                            ("：" + r["note"]) if r.get("note") else ""))
            self._popup("响应明细", "\n".join(lines))

        def fail(e):
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _delete_order(self):
        row = self._current_order()
        if not row:
            return
        if not W.confirm(self, "确定删除指令「%s」？" % (row.get("title") or "无标题"),
                         title="删除指令", danger=True):
            return
        oid = row.get("id")
        api = self.api

        def work():
            return api.command_order_delete(oid)

        def done(_r):
            self.toast("指令已删除", "ok")
            self._load_orders(quiet=True)

        def fail(e):
            self.toast("删除失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ==================== 发布指令 ====================
    def _publish(self):
        """发布指令（仅指挥）。"""
        kind_text = self.var_kind.get()
        kind = "notice"
        for k, t in _ORDER_KINDS:
            if t == kind_text:
                kind = k
                break
        title = self.var_title.get().strip()
        content = self.txt_content.get("1.0", "end").strip()
        coord = self.var_coord.get().strip()
        meet = self.var_meet.get().strip()
        urgent = int(self.var_urgent.get() or 0)
        if not title and not content:
            self.toast("请填写标题或内容", "err")
            return
        if kind == "focus" and not meet:
            self.toast("集火指令请指定集合时间", "err")
            return
        api = self.api
        self.btn_pub.configure(state="disabled", text="发布中…")

        def work():
            return api.command_order_add(kind, title, content, coord, meet, urgent)

        def done(_r):
            self.btn_pub.configure(state="normal", text="发布指令")
            self.lbl_pub_state.configure(text="已发布", fg=T.BRAND_D)
            self.toast("指令已发布", "ok")
            self.var_title.set("")
            self.txt_content.delete("1.0", "end")
            self.var_coord.set("")
            self.var_meet.set("")
            self.var_urgent.set(0)
            self._load_orders(quiet=True)

        def fail(e):
            self.btn_pub.configure(state="normal", text="发布指令")
            self.lbl_pub_state.configure(text="发布失败", fg=T.WARN)
            self.toast("发布失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ==================== 上报表单 ====================
    def _submit_report(self):
        type_text = self.var_rtype.get()
        rtype = "other"
        for k, t in _REPORT_TYPES:
            if t == type_text:
                rtype = k
                break
        coord = self.var_rcoord.get().strip()
        content = self.txt_rcontent.get("1.0", "end").strip()
        if not coord and not content:
            self.toast("请填写坐标或文字说明", "err")
            return
        api = self.api
        self.btn_report.configure(state="disabled", text="提交中…")

        def work():
            return api.command_report_add(rtype, coord, content)

        def done(_r):
            self.btn_report.configure(state="normal", text="提交上报")
            self.lbl_rep_state.configure(text="已上报", fg=T.BRAND_D)
            self.toast("上报已提交", "ok")
            self.var_rcoord.set("")
            self.txt_rcontent.delete("1.0", "end")
            self._load_reports(quiet=True)

        def fail(e):
            self.btn_report.configure(state="normal", text="提交上报")
            self.lbl_rep_state.configure(text="提交失败", fg=T.WARN)
            self.toast("提交失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ==================== 上报列表 ====================
    def _load_reports(self, quiet=False):
        api = self.api
        type_text = self.var_filter.get()
        rtype = ""
        for k, t in _REPORT_TYPES:
            if t == type_text:
                rtype = k
                break
        unreplied = int(self.var_unreplied.get() or 0)

        def work():
            return api.command_reports(type=rtype, unreplied=bool(unreplied))

        def done(d):
            d = d or {}
            rows = d.get("reports") or []
            self._reports = rows
            out = []
            for r in rows:
                x = dict(r)
                x["coordText"] = _fmt_coord(r)
                reply = r.get("replyContent") or ""
                if reply:
                    who = r.get("replyByName") or "指挥"
                    x["replyText"] = "%s：%s" % (who, reply)
                else:
                    x["replyText"] = ""
                out.append(x)
            self.tbl_reports.set_rows(out)
            stats = d.get("stats") or {}
            total = d.get("total")
            if total is None:
                total = len(out)
            self.lbl_reports.configure(
                text="共 %d 条 · 待回复 %s" % (len(out), d.get("unreplied", 0)))
            self._stat_text = stats

        def fail(e):
            if not quiet:
                self.toast("上报加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _on_select_report(self, row):
        if not row:
            self.lbl_rsel.configure(text="未选中上报")
            return
        self.lbl_rsel.configure(
            text="已选 #%s %s" % (row.get("id"), row.get("typeText") or ""))

    def _reply_report(self):
        """指挥回复某条上报。"""
        row = self.tbl_reports.selected()
        if not row:
            self.toast("请先在列表里选中一条上报", "info")
            return
        reply = self.var_reply.get().strip()
        if not reply:
            self.toast("请填写回复内容", "err")
            return
        rid = row.get("id")
        api = self.api

        def work():
            return api.command_report_reply(rid, reply)

        def done(_r):
            self.var_reply.set("")
            self.toast("回复已发送", "ok")
            self._load_reports(quiet=True)

        def fail(e):
            self.toast("回复失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ==================== 小工具 ====================
    def _popup(self, title, text):
        """简易文本弹窗（响应明细等）。"""
        top = self.winfo_toplevel()
        win = tk.Toplevel(top)
        win.title(title)
        win.configure(bg=T.CARD)
        win.transient(top)
        tk.Label(win, text=text, bg=T.CARD, fg=T.INK, font=T.F_BODY,
                 justify="left", anchor="w", padx=18, pady=16).pack(fill="both",
                                                                   expand=True)
        W.primary_button(win, "关闭", win.destroy).pack(anchor="e", padx=18,
                                                        pady=(0, 16))
        try:
            win.resizable(False, False)
        except Exception:
            pass
        return win
