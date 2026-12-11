# -*- coding: utf-8 -*-
"""后台管理（站长精简版）：概览 · 用户等级签发 · 公告编辑 · 支付收款与核销。

服务端接口（全部需要站长权限，非站长一律 403）：
  GET  /api/platform/admin/overview          系统概览
  GET  /api/platform/admin/users?search=      账号列表
  PUT  /api/platform/admin/users/:id          改角色 / 会员等级 / 有效期 / 状态
  GET  /api/platform/admin/content            公告 + 下载位
  POST /api/platform/admin/announcement       发布公告
  GET  /api/platform/admin/pay-settings       收款设置
  PUT  /api/platform/admin/pay-settings       改收款方式 / 说明
  POST /api/platform/admin/pay-qr             上传收款码
  GET  /api/platform/admin/pay-orders         订单流水
  POST /api/platform/admin/pay-orders/:no/confirm  核销（确认收款）
  POST /api/platform/admin/pay-orders/:no/reject   关闭订单

只做站长日常要用的四块；数据浏览、审计、周报、错误日志、危险操作、实报校正暂不做。
"""

import base64
import os
import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


MEMBER_LEVELS = [(0, "无会员"), (1, "观局"), (2, "筹策"), (3, "掌幕"),
                 (4, "掌幕（站长签发）"), (5, "执世（站长签发）")]
PLATFORM_ROLES = ["站长", "同盟管理", "同盟成员"]


class AdminPage(W.Page):
    title = "后台管理"
    subtitle = "概览 · 等级签发 · 公告 · 收款核销"

    def build(self):
        self._users = []
        self._orders = []

        nb = ttk.Notebook(self)
        nb.pack(fill="both", expand=True, padx=16, pady=(12, 14))
        self.nb = nb

        self.tab_over = tk.Frame(nb, bg=T.BG)
        self.tab_user = tk.Frame(nb, bg=T.BG)
        self.tab_ann = tk.Frame(nb, bg=T.BG)
        self.tab_pay = tk.Frame(nb, bg=T.BG)
        nb.add(self.tab_over, text="概览")
        nb.add(self.tab_user, text="用户等级签发")
        nb.add(self.tab_ann, text="公告编辑")
        nb.add(self.tab_pay, text="收款与核销")

        self._build_over()
        self._build_user()
        self._build_ann()
        self._build_pay()

    # ---------------- 通用 ----------------
    def _bar(self, parent, right=None):
        row = tk.Frame(parent, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        row.pack(fill="x", pady=(0, 8))
        inner = tk.Frame(row, bg=T.CARD)
        inner.pack(fill="x", padx=12, pady=7)
        lbl = tk.Label(inner, text="", bg=T.CARD, fg=T.INK3, font=T.F_SMALL)
        lbl.pack(side="left")
        if right:
            right(inner, lbl)
        return lbl

    # ---------------- 概览 ----------------
    def _build_over(self):
        pad = tk.Frame(self.tab_over, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            W.btn(inner, "刷新", self._load_over).pack(side="right")

        self.lbl_over = self._bar(pad, right)
        self.cards = tk.Frame(pad, bg=T.BG)
        self.cards.pack(fill="x", pady=(0, 8))
        self.tbl_over = W.DataTable(pad, [
            ("table", "数据表", 200, "w"),
            ("rowsText", "行数", 110, "e"),
        ], height=16, export_name="后台概览_数据表")
        self.tbl_over.pack(fill="both", expand=True)

    def _load_over(self):
        api = self.api
        self.lbl_over.configure(text="加载中…")

        def work():
            return api.admin_overview()

        def done(d):
            d = d or {}
            svc = d.get("service") or {}
            db = d.get("database") or {}
            for c in self.cards.winfo_children():
                c.destroy()
            W.StatCard(self.cards, "服务版本", svc.get("node") or "—",
                       "PID %s" % svc.get("pid", "—")).pack(
                side="left", fill="both", expand=True, padx=(0, 8))
            W.StatCard(self.cards, "运行时长", "%d 秒" % (svc.get("uptimeSeconds") or 0),
                       "内存 %s MB" % (svc.get("memoryMb") or "—")).pack(
                side="left", fill="both", expand=True, padx=(0, 8))
            W.StatCard(self.cards, "数据表", "%s 张" % (db.get("tableCount") or 0),
                       "共 %s 行" % "{:,}".format(db.get("totalRows") or 0)).pack(
                side="left", fill="both", expand=True, padx=(0, 8))
            # platform 是一组计数字典（users / members / tasks…），取主要几项展示
            pf = d.get("platform") or {}
            W.StatCard(self.cards, "平台账号", "%s 个" % (pf.get("users") or 0),
                       "可用 %s · 站长 %s · 同盟 %s"
                       % (pf.get("activeUsers") or 0, pf.get("siteAdmins") or 0,
                          pf.get("alliances") or 0)).pack(
                side="left", fill="both", expand=True)

            counts = d.get("counts") or {}
            rows = [{"table": k, "rowsText": "{:,}".format(int(v or 0))}
                    for k, v in sorted(counts.items(),
                                       key=lambda kv: -(kv[1] or 0))]
            self.tbl_over.set_rows(rows)
            self.lbl_over.configure(
                text="数据库 %s · %s" % (db.get("path") or "—",
                                     db.get("modifiedAt") or ""))

        def fail(e):
            self.lbl_over.configure(text="加载失败：%s" % getattr(e, "message", e))

        W.run_async(self, work, done, fail)

    # ---------------- 用户等级签发 ----------------
    def _build_user(self):
        pad = tk.Frame(self.tab_user, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            self.var_u_kw = tk.StringVar()
            e = ttk.Entry(inner, textvariable=self.var_u_kw, width=18, font=T.F_BODY)
            e.pack(side="right")
            e.bind("<Return>", lambda ev: self._load_users())
            W.btn(inner, "查询", self._load_users).pack(side="right", padx=(0, 6))

        self.lbl_user = self._bar(pad, right)
        split = tk.Frame(pad, bg=T.BG)
        split.pack(fill="both", expand=True)
        left = tk.Frame(split, bg=T.BG)
        left.pack(side="left", fill="both", expand=True)
        rightb = tk.Frame(split, bg=T.BG, width=340)
        rightb.pack(side="left", fill="both", padx=(8, 0))
        rightb.pack_propagate(False)

        self.tbl_users = W.DataTable(left, [
            ("id", "ID", 50, "e"),
            ("username", "账号", 100, "w"),
            ("nickname", "昵称", 100, "w"),
            ("gameName", "游戏名", 110, "w"),
            ("gameId", "游戏ID", 90, "center"),
            ("server", "区服", 80, "center"),
            ("platformRole", "角色", 80, "center"),
            ("memberLevelText", "会员等级", 100, "center"),
            ("memberExpireAt", "到期", 130, "w"),
            ("status", "状态", 70, "center"),
        ], height=18, on_select=self._fill_user, export_name="后台_账号列表")
        self.tbl_users.pack(fill="both", expand=True)

        edit = tk.Frame(rightb, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        edit.pack(fill="both", expand=True)
        W.section(edit, "签发 / 修改", "选一个账号后在这里改")
        box = tk.Frame(edit, bg=T.CARD)
        box.pack(fill="x", padx=12, pady=(0, 10))

        tk.Label(box, text="站点角色", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(anchor="w")
        self.var_u_role = tk.StringVar(value="同盟成员")
        W.combo(box, PLATFORM_ROLES, width=14,
                textvariable=self.var_u_role).pack(anchor="w", pady=(2, 8))

        tk.Label(box, text="会员等级", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(anchor="w")
        self.var_u_level = tk.StringVar(value="0")
        W.combo(box, [str(l) for l, _ in MEMBER_LEVELS], width=14,
                textvariable=self.var_u_level).pack(anchor="w", pady=(2, 2))
        tk.Label(box, text="　".join("%d=%s" % (l, n) for l, n in MEMBER_LEVELS),
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w",
                 wraplength=300, justify="left").pack(anchor="w", pady=(0, 8))

        tk.Label(box, text="有效天数（只改到期）", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL, anchor="w").pack(anchor="w")
        self.var_u_days = tk.StringVar()
        ttk.Entry(box, textvariable=self.var_u_days, width=14, font=T.F_BODY).pack(
            anchor="w", pady=(2, 8))

        tk.Label(box, text="账号状态", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(anchor="w")
        self.var_u_status = tk.StringVar(value="active")
        W.combo(box, ["active", "disabled"], width=14,
                textvariable=self.var_u_status).pack(anchor="w", pady=(2, 10))

        W.primary_button(box, "保存修改", self._save_user).pack(anchor="w")
        self.lbl_uedit = tk.Label(box, text="", bg=T.CARD, fg=T.INK3,
                                  font=T.F_TINY, anchor="w", wraplength=300,
                                  justify="left")
        self.lbl_uedit.pack(anchor="w", pady=(8, 0))

    def _load_users(self):
        api = self.api
        kw = self.var_u_kw.get().strip()
        self.lbl_user.configure(text="加载中…")

        def work():
            return api.admin_users(kw)

        def done(rows):
            self._users = rows or []
            out = []
            for u in self._users:
                x = dict(u)
                lv = int(u.get("memberLevel") or 0)
                x["memberLevelText"] = "%d %s" % (lv, _level_name(lv))
                out.append(x)
            self.tbl_users.set_rows(out)
            self.lbl_user.configure(text="共 %d 个账号" % len(out))

        def fail(e):
            self.lbl_user.configure(text="加载失败：%s" % getattr(e, "message", e))
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _fill_user(self, row):
        if not row:
            return
        self.var_u_role.set(row.get("platformRole") or "同盟成员")
        self.var_u_level.set(str(int(row.get("memberLevel") or 0)))
        self.var_u_status.set(row.get("status") or "active")
        self.var_u_days.set("")
        self.lbl_uedit.configure(
            text="正在编辑：%s（%s）" % (row.get("username"), row.get("gameName")))

    def _save_user(self):
        row = self.tbl_users.selected()
        if not row:
            self.toast("先选一个账号", "info")
            return
        uid = row.get("id")
        payload = {
            "platformRole": self.var_u_role.get(),
            "memberLevel": int(self.var_u_level.get() or 0),
            "status": self.var_u_status.get(),
        }
        days = self.var_u_days.get().strip()
        if days:
            payload["memberDays"] = int(days)
        api = self.api

        def work():
            return api.admin_user_update(uid, payload)

        def done(_r):
            self.toast("已保存", "ok")
            self._load_users()

        def fail(e):
            self.toast("保存失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 公告 ----------------
    def _build_ann(self):
        pad = tk.Frame(self.tab_ann, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            W.btn(inner, "读取当前公告", self._load_ann).pack(side="right")

        self.lbl_ann = self._bar(pad, right)
        card = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True)
        W.section(card, "站点公告", "发布后全站首页可见")
        box = tk.Frame(card, bg=T.CARD)
        box.pack(fill="both", expand=True, padx=12, pady=(0, 10))
        self.var_ann = tk.StringVar()
        ta = tk.Text(box, height=8, font=T.F_BODY, bg="#ffffff", fg=T.INK,
                     relief="flat", highlightthickness=1,
                     highlightbackground=T.LINE, wrap="char")
        ta.pack(fill="both", expand=True, pady=(0, 8))
        ta.bind("<<Modified>>", lambda e: self._on_ann_modified(ta))
        self._ann_text = ta
        row = tk.Frame(box, bg=T.CARD)
        row.pack(fill="x")
        W.primary_button(row, "发布公告", self._publish_ann).pack(side="left")
        self.lbl_ann_state = tk.Label(row, text="", bg=T.CARD, fg=T.INK3,
                                      font=T.F_SMALL)
        self.lbl_ann_state.pack(side="left", padx=(12, 0))

    def _on_ann_modified(self, ta):
        if getattr(self, "_ann_dirty", False):
            return
        self._ann_dirty = True
        try:
            ta.edit_modified(False)
        except Exception:
            pass

    def _load_ann(self):
        api = self.api

        def work():
            return api.admin_content()

        def done(d):
            d = d or {}
            ann = d.get("announcement") or {}
            txt = ann.get("content") or ""
            self._ann_text.delete("1.0", "end")
            self._ann_text.insert("1.0", txt)
            self._ann_dirty = False
            self.lbl_ann_state.configure(
                text="当前公告更新时间 %s" % (ann.get("updatedAt") or "—"))

        def fail(e):
            self.lbl_ann_state.configure(text="读取失败：%s"
                                          % getattr(e, "message", e))

        W.run_async(self, work, done, fail)

    def _publish_ann(self):
        content = self._ann_text.get("1.0", "end").strip()
        api = self.api

        def work():
            return api.admin_announcement(content)

        def done(_r):
            self.lbl_ann_state.configure(text="已发布", fg=T.BRAND_D)
            self.toast("公告已发布", "ok")

        def fail(e):
            self.lbl_ann_state.configure(text="发布失败")
            self.toast("发布失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 收款与核销 ----------------
    def _build_pay(self):
        pad = tk.Frame(self.tab_pay, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=8, pady=8)

        def right(inner, lbl):
            W.btn(inner, "刷新", self._load_pay).pack(side="right")

        self.lbl_pay = self._bar(pad, right)
        split = tk.Frame(pad, bg=T.BG)
        split.pack(fill="both", expand=True)
        left = tk.Frame(split, bg=T.BG)
        left.pack(side="left", fill="both", expand=True)
        rightb = tk.Frame(split, bg=T.BG, width=320)
        rightb.pack(side="left", fill="both", padx=(8, 0))
        rightb.pack_propagate(False)

        self.tbl_orders = W.DataTable(left, [
            ("orderNo", "订单号", 190, "w"),
            ("username", "账号", 90, "w"),
            ("nickname", "昵称", 90, "w"),
            ("tierText", "档位", 70, "center"),
            ("amountText", "金额", 80, "e"),
            ("statusText", "状态", 90, "center"),
            ("createdAt", "下单时间", 140, "w"),
            ("submittedAt", "申报时间", 140, "w"),
        ], height=18, on_select=self._fill_order, export_name="后台_支付订单")
        self.tbl_orders.pack(fill="both", expand=True)

        setc = tk.Frame(rightb, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        setc.pack(fill="x")
        W.section(setc, "收款设置", "切换收款方式 / 说明")
        sbox = tk.Frame(setc, bg=T.CARD)
        sbox.pack(fill="x", padx=12, pady=(0, 10))
        tk.Label(sbox, text="收款方式", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(anchor="w")
        self.var_pay_mode = tk.StringVar(value="manual")
        self.cb_mode = W.combo(sbox, ["manual", "aggregator", "mock"], width=14,
                               textvariable=self.var_pay_mode)
        self.cb_mode.pack(anchor="w", pady=(2, 8))
        tk.Label(sbox, text="收款说明", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(anchor="w")
        self.var_pay_note = tk.StringVar()
        ttk.Entry(sbox, textvariable=self.var_pay_note, width=26,
                  font=T.F_BODY).pack(anchor="w", pady=(2, 8))
        W.primary_button(sbox, "保存设置", self._save_pay).pack(anchor="w")
        self.lbl_pay_state = tk.Label(sbox, text="", bg=T.CARD, fg=T.INK3,
                                      font=T.F_TINY, anchor="w", wraplength=280,
                                      justify="left")
        self.lbl_pay_state.pack(anchor="w", pady=(8, 0))

        actc = tk.Frame(rightb, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        actc.pack(fill="x", pady=(8, 0))
        W.section(actc, "订单核销", "确认收款即自动开通会员")
        abox = tk.Frame(actc, bg=T.CARD)
        abox.pack(fill="x", padx=12, pady=(0, 10))
        self.lbl_order_sel = tk.Label(abox, text="未选择订单", bg=T.CARD,
                                      fg=T.INK3, font=T.F_TINY, anchor="w",
                                      wraplength=280, justify="left")
        self.lbl_order_sel.pack(anchor="w", pady=(0, 8))
        W.primary_button(abox, "确认收款并开通", self._confirm_order).pack(anchor="w")
        W.btn(abox, "关闭订单", self._reject_order).pack(anchor="w", pady=(6, 0))

    def _load_pay(self):
        api = self.api
        self.lbl_pay.configure(text="加载中…")

        def work():
            return api.admin_pay_settings(), api.admin_pay_orders()

        def done(res):
            cfg, orders = res
            cfg = cfg or {}
            self.var_pay_mode.set(cfg.get("mode") or "manual")
            self.var_pay_note.set(cfg.get("qrNote") or "")
            # counts 是数组 [{status, n}]（服务端 countPayOrdersByStatus 的形态），
            # 不是 dict，这里按数组渲染。
            counts = cfg.get("counts") or []
            ctext = "　".join("%s %s" % (c.get("status"), c.get("n"))
                              for c in counts) or "无"
            self.lbl_pay.configure(
                text="收款方式 %s · 订单 %s"
                     % (cfg.get("modeLabel") or cfg.get("mode") or "—", ctext))

            rows = (orders or {}).get("orders") or []
            out = []
            for o in rows:
                x = dict(o)
                x["tierText"] = "L%s" % o.get("tier")
                x["amountText"] = "¥%s" % o.get("amount")
                x["statusText"] = {"pending": "待付款", "submitted": "已申报",
                                   "paid": "已支付", "closed": "已关闭"}.get(
                                       o.get("status"), o.get("status") or "")
                out.append(x)
            self.tbl_orders.set_rows(out)

        def fail(e):
            self.lbl_pay.configure(text="加载失败：%s" % getattr(e, "message", e))
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _save_pay(self):
        api = self.api
        payload = {"mode": self.var_pay_mode.get(),
                   "qrNote": self.var_pay_note.get()}

        def work():
            return api.admin_pay_settings_save(payload)

        def done(_r):
            self.lbl_pay_state.configure(text="已保存", fg=T.BRAND_D)
            self.toast("收款设置已保存", "ok")
            self._load_pay()

        def fail(e):
            self.lbl_pay_state.configure(text="保存失败：%s"
                                         % getattr(e, "message", e))
            self.toast("保存失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _fill_order(self, row):
        if not row:
            return
        self.lbl_order_sel.configure(
            text="订单 %s · ¥%s · %s" % (row.get("orderNo"), row.get("amount"),
                                       row.get("statusText") or row.get("status")))

    def _confirm_order(self):
        row = self.tbl_orders.selected()
        if not row:
            self.toast("先选一个订单", "info")
            return
        if not W.confirm(self, "确认已收到「%s」的 ¥%s 款项？确认后会自动开通会员。"
                         % (row.get("orderNo"), row.get("amount")),
                         title="核销订单"):
            return
        api = self.api
        order_no = row.get("orderNo")

        def work():
            return api.admin_pay_order_confirm(order_no, "站长后台确认收款")

        def done(_r):
            self.toast("已核销", "ok")
            self._load_pay()

        def fail(e):
            self.toast("核销失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _reject_order(self):
        row = self.tbl_orders.selected()
        if not row:
            self.toast("先选一个订单", "info")
            return
        if not W.confirm(self, "关闭订单「%s」？" % row.get("orderNo"),
                         title="关闭订单", danger=True):
            return
        api = self.api
        order_no = row.get("orderNo")

        def work():
            return api.admin_pay_order_reject(order_no, "站长后台关闭：未收到款")

        def done(_r):
            self.toast("订单已关闭", "ok")
            self._load_pay()

        def fail(e):
            self.toast("关闭失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 生命周期 ----------------
    def on_show(self):
        self._load_over()
        self._load_users()
        self._load_ann()
        self._load_pay()

    def refresh(self):
        self._load_over()
        self._load_users()
        self._load_ann()
        self._load_pay()


def _level_name(lv):
    for k, n in MEMBER_LEVELS:
        if k == lv:
            return n
    return "无会员"
