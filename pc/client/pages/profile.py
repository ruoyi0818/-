# -*- coding: utf-8 -*-
"""个人资料：登录 / 注册 / 改名 / 改密码 / 头像 / 同盟团绑定 / 会员中心 / 申请入盟。

对应网页端的「个人资料」页（web/platform.js 的 renderProfile + renderAuthPage）。
服务端接口：
  POST   /api/platform/auth/register    注册（不含同盟时可免截图）
  GET    /api/platform/auth/me          当前账号
  PUT    /api/platform/auth/profile     改昵称（改名免截图；改 ID 需内政截图 OCR）
  POST   /api/platform/auth/password    改密码
  POST   /api/platform/auth/avatar      传头像（base64 data URL）
  DELETE /api/platform/auth/avatar      删头像
  GET/POST/DELETE /api/platform/binds   同盟 / 团绑定
  GET    /api/platform/alliances/public 公开同盟列表
  POST   /api/platform/alliances/apply  申请入盟
  GET    /api/platform/alliances/my-application 我的申请状态
  GET    /api/platform/pay/config       会员档位
  POST   /api/platform/pay/create       下单
  POST   /api/platform/pay/submit       申报「我已付款」
  GET    /api/platform/pay/status/:no   订单状态

⚠️ 桌面端没有 OCR 通道，内政截图无法自动识别（改名不需要截图，随时可改）：
  · 改游戏名 / 游戏 ID 在桌面端**做不了**（服务端强制要求截图识别），UI 里明确提示
  · 申请入盟仍可提交，截图会随申请一起送服务端，转入人工审核队列
"""

import base64
import os
import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


TIER_LABEL = {0: "普通成员", 1: "观局", 2: "筹策", 3: "掌幕", 4: "掌幕（站长签发）",
              5: "执世"}
BIND_KIND = {"main": "主盟", "sub": "分盟", "cross": "跨区同盟", "legion": "团"}
OCR_NOTE = "入盟可以不传截图：有截图时提交原始图片，由同盟管理人工核对；" \
           "没有截图同样能提交申请，审核通过即可使用同盟工具。"


def _image_data_url(path):
    """读图片转 data URL。"""
    import mimetypes
    with open(path, "rb") as f:
        raw = f.read()
    if len(raw) > 8 * 1024 * 1024:
        raise RuntimeError("图片过大，请控制在 8MB 以内")
    mime = mimetypes.guess_type(path)[0] or "image/png"
    return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))


class ProfilePage(W.Page):
    title = "个人资料"
    subtitle = "账号 · 会员 · 同盟 · 绑定"

    def build(self):
        self._me = None
        self._qr_photo = None
        self._avatar_photo = None
        self._order = None
        self._last_member_cache = ({}, {})

        sc = W.ScrollFrame(self, bg=T.BG)
        sc.pack(fill="both", expand=True)
        body = sc.body

        pad = tk.Frame(body, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=16, pady=(12, 16))

        # ---- 账号卡 ----
        self.acc_card = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                                 highlightbackground=T.LINE)
        self.acc_card.pack(fill="x")
        W.section(self.acc_card, "账号", "账号与网页端通用")
        self.acc_box = tk.Frame(self.acc_card, bg=T.CARD)
        self.acc_box.pack(fill="x", padx=14, pady=(0, 12))

        # ---- 会员中心 ----
        self.mem_card = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                                 highlightbackground=T.LINE)
        self.mem_card.pack(fill="x", pady=(12, 0))
        W.section(self.mem_card, "会员中心", "当前等级与可购买档位")
        self.mem_box = tk.Frame(self.mem_card, bg=T.CARD)
        self.mem_box.pack(fill="x", padx=14, pady=(0, 12))

        # ---- 同盟 ----
        self.ally_card = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                                  highlightbackground=T.LINE)
        self.ally_card.pack(fill="x", pady=(12, 0))
        W.section(self.ally_card, "同盟", "申请加入或查看申请状态")
        self.ally_box = tk.Frame(self.ally_card, bg=T.CARD)
        self.ally_box.pack(fill="x", padx=14, pady=(0, 12))

        # ---- 绑定 ----
        self.bind_card = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                                  highlightbackground=T.LINE)
        self.bind_card.pack(fill="x", pady=(12, 0))
        W.section(self.bind_card, "同盟 / 团绑定", "数量受会员等级容量限制")
        self.bind_box = tk.Frame(self.bind_card, bg=T.CARD)
        self.bind_box.pack(fill="x", padx=14, pady=(0, 12))

        self._render_logged_out()

    # ---------------- 生命周期 ----------------
    def on_show(self):
        self.refresh()

    def refresh(self):
        if not self.api.logged_in:
            self._render_logged_out()
            return
        self._load_me()

    # ---------------- 未登录：登录 / 注册 ----------------
    def _render_logged_out(self):
        for c in self.acc_box.winfo_children():
            c.destroy()

        tk.Label(self.acc_box, text="当前未登录", bg=T.CARD, fg=T.WARN,
                 font=T.F_BODY).pack(anchor="w")
        tk.Label(self.acc_box, text=OCR_NOTE, bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY, anchor="w", justify="left",
                 wraplength=760).pack(anchor="w", pady=(4, 8))

        grid = tk.Frame(self.acc_box, bg=T.CARD)
        grid.pack(fill="x", pady=(4, 0))
        grid.grid_columnconfigure(1, weight=1)
        grid.grid_columnconfigure(3, weight=1)

        def lab(row, col, text):
            tk.Label(grid, text=text, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                     anchor="w").grid(row=row, column=col, sticky="w", padx=(0, 6),
                                      pady=3)

        def ent(row, col, var, width=20, show=""):
            e = ttk.Entry(grid, textvariable=var, width=width, font=T.F_BODY,
                          show=show)
            e.grid(row=row, column=col, sticky="w", pady=3)
            return e

        self.var_login_user = tk.StringVar()
        self.var_login_pwd = tk.StringVar()
        lab(0, 0, "登录账号")
        ent(0, 1, self.var_login_user, 22)
        lab(0, 2, "密码")
        ent(0, 3, self.var_login_pwd, 22, show="●")
        row = tk.Frame(self.acc_box, bg=T.CARD)
        row.pack(fill="x", pady=(8, 4))
        W.primary_button(row, "登录", self._do_login).pack(side="left")

        tk.Label(self.acc_box, text="· 注册新账号 ·", bg=T.CARD, fg=T.INK2,
                 font=(T.FONT, 8, "bold"), anchor="w").pack(anchor="w", pady=(14, 4))

        g2 = tk.Frame(self.acc_box, bg=T.CARD)
        g2.pack(fill="x")
        g2.grid_columnconfigure(1, weight=1)
        g2.grid_columnconfigure(3, weight=1)
        self.var_reg_user = tk.StringVar()
        self.var_reg_pwd = tk.StringVar()
        self.var_reg_name = tk.StringVar()
        self.var_reg_gid = tk.StringVar()
        self.var_reg_server = tk.StringVar(value="备战区")
        self.var_reg_email = tk.StringVar()
        self.var_reg_code = tk.StringVar()

        def lab2(row, col, text):
            tk.Label(g2, text=text, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                     anchor="w").grid(row=row, column=col, sticky="w", padx=(0, 6),
                                      pady=3)

        def ent2(row, col, var, width=20, show=""):
            e = ttk.Entry(g2, textvariable=var, width=width, font=T.F_BODY,
                          show=show)
            e.grid(row=row, column=col, sticky="w", pady=3)
            return e

        lab2(0, 0, "账号")
        ent2(0, 1, self.var_reg_user, 20)
        lab2(0, 2, "密码（≥6 位）")
        ent2(0, 3, self.var_reg_pwd, 20, show="●")
        lab2(1, 0, "游戏名称")
        ent2(1, 1, self.var_reg_name, 20)
        lab2(1, 2, "游戏 ID")
        ent2(1, 3, self.var_reg_gid, 20)
        lab2(2, 0, "区服")
        ent2(2, 1, self.var_reg_server, 20)
        lab2(2, 2, "邮箱（必填）")
        ent2(2, 3, self.var_reg_email, 20)
        # 【2026-11-21】注册不再要求内政截图；想直接进盟就填同盟号（可不填）。
        self.var_reg_ally = tk.StringVar()
        lab2(3, 0, "同盟号（可不填）")
        ent2(3, 1, self.var_reg_ally, 20)
        tk.Label(g2, text="注册后可用数据端绑定同盟：游戏里带官职的成员首次绑定会自动建立同名同盟。",
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w",
                 justify="left", wraplength=420).grid(row=3, column=2, columnspan=2,
                                                     sticky="w", padx=(14, 0), pady=3)

        row2 = tk.Frame(self.acc_box, bg=T.CARD)
        row2.pack(fill="x", pady=(8, 4))
        self.lbl_reg = tk.Label(row2, text="", bg=T.CARD, fg=T.INK3,
                                font=T.F_TINY, anchor="w")
        self.lbl_reg.pack(side="left")
        W.primary_button(row2, "注册", self._do_register).pack(side="right")
        W.btn(row2, "获取邮箱验证码", self._do_email_code).pack(side="right", padx=(0, 8))

        row3 = tk.Frame(self.acc_box, bg=T.CARD)
        row2.pack(fill="x")
        tk.Label(row2, text="邮箱验证码", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(side="left", padx=(0, 6))
        ttk.Entry(row2, textvariable=self.var_reg_code, width=20,
                  font=T.F_BODY).pack(side="left")

        tk.Label(self.acc_box,
                 text="注册需要：账号、密码、游戏名称 / ID / 区服、邮箱（必填，用于收验证码、找回密码与验证码登录）；同盟号可留空。"
                      "入盟与建盟都在「绑定同盟」里完成：游戏内带官职的成员首次绑定会自动建立同名同盟。"
                      "点击「注册」即表示同意《用户协议》与《隐私政策》（站内 agreement.html）。",
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w",
                 justify="left", wraplength=760).pack(anchor="w", pady=(8, 0))

    def _do_login(self):
        user = self.var_login_user.get().strip()
        pwd = self.var_login_pwd.get()
        if not user or not pwd:
            self.toast("请填写站内ID 和密码", "err")
            return
        api = self.api

        def work():
            return api.login(user, pwd)

        def done(_u):
            self.toast("登录成功", "ok")
            try:
                self.app.refresh_status()
            except Exception:
                pass
            self.refresh()

        def fail(e):
            self.toast("登录失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _do_email_code(self):
        email = self.var_reg_email.get().strip()
        if not email:
            self.toast("请先填写邮箱", "err")
            return
        api = self.api

        def work():
            return api.auth_email_code(email)

        def done(r):
            self.toast("验证码已发送，请查收邮箱", "ok")

        def fail(e):
            self.toast("发送失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _do_register(self):
        payload = {
            "username": self.var_reg_user.get().strip(),
            "password": self.var_reg_pwd.get(),
            "gameName": self.var_reg_name.get().strip(),
            "gameId": self.var_reg_gid.get().strip(),
            "server": self.var_reg_server.get().strip(),
            "email": self.var_reg_email.get().strip(),
            "emailCode": self.var_reg_code.get().strip(),
            "allianceCode": (self.var_reg_ally.get().strip() if hasattr(self, "var_reg_ally") else ""),
            # 服务端要求显式同意协议；客户端在注册按钮上方已提示「注册即表示同意」
            "agree": True,
        }
        if not payload["username"] or not payload["password"]:
            self.toast("请填写账号和密码", "err")
            return
        if not payload["gameName"] or not payload["gameId"] or not payload["server"]:
            self.toast("请填写游戏名称、游戏 ID 与区服", "err")
            return
        api = self.api

        def work():
            return api.auth_register(payload)

        def done(r):
            token = (r or {}).get("token")
            if token:
                api.token = token
                api.user = (r or {}).get("user")
                api._save_token()
            self.toast("注册成功，已自动登录", "ok")
            try:
                self.app.refresh_status()
            except Exception:
                pass
            self.refresh()

        def fail(e):
            self.toast("注册失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 账号信息 ----------------
    def _load_me(self):
        api = self.api

        def work():
            return api.me()

        def done(d):
            self._me = d or {}
            self.loaded = True
            self._render_account()
            self._load_member()
            self._load_alliance()
            self._load_binds()

        def fail(e):
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_account(self):
        for c in self.acc_box.winfo_children():
            c.destroy()
        d = self._me or {}
        u = d.get("user") or {}

        top = tk.Frame(self.acc_box, bg=T.CARD)
        top.pack(fill="x", pady=(2, 8))
        self.avatar_lbl = tk.Label(top, text="头像", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, width=8, height=4, anchor="w")
        self.avatar_lbl.pack(side="left")
        self._avatar_path = u.get("avatarPath") or ""
        self._load_avatar(self._avatar_path)
        btns = tk.Frame(top, bg=T.CARD)
        btns.pack(side="left", padx=(12, 0))
        W.flat_button(btns, "上传头像", self._upload_avatar).pack(side="left")
        if self._avatar_path:
            W.flat_button(btns, "移除头像", self._remove_avatar).pack(side="left", padx=(8, 0))

        def line(k, v, color=None):
            r = tk.Frame(self.acc_box, bg=T.CARD)
            r.pack(fill="x", pady=2)
            tk.Label(r, text=k, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                     width=10, anchor="w").pack(side="left")
            tk.Label(r, text=str(v or "—"), bg=T.CARD, fg=color or T.INK,
                     font=T.F_BODY, anchor="w").pack(side="left")

        line("昵称", u.get("nickname"))
        line("账号", u.get("username"))
        line("游戏名", u.get("gameName"))
        line("游戏 ID", u.get("gameId"))
        line("区服", u.get("server"))
        line("站点身份", u.get("platformRole"), T.BRAND_D)
        lv = int(u.get("memberLevel") or 0)
        line("会员等级", TIER_LABEL.get(lv, "普通成员"), T.GOLD if lv >= 4 else None)
        line("邮箱", u.get("email") or "未绑定")
        line("权限", (d.get("perm") or {}).get("line") or "—")

        # 改名
        tk.Label(self.acc_box, text="· 修改个人名称 ·", bg=T.CARD, fg=T.INK2,
                 font=(T.FONT, 8, "bold"), anchor="w").pack(anchor="w", pady=(12, 4))
        row = tk.Frame(self.acc_box, bg=T.CARD)
        row.pack(fill="x")
        self.var_nick = tk.StringVar(value=u.get("nickname") or "")
        ttk.Entry(row, textvariable=self.var_nick, width=24, font=T.F_BODY).pack(side="left")
        W.primary_button(row, "保存", self._save_nick).pack(side="left", padx=(8, 0))
        tk.Label(self.acc_box,
                 text="改游戏名称不需要截图（随时可改，允许重复）；改游戏 ID 需在网页端用内政截图自证。",
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w").pack(anchor="w", pady=(4, 0))

        # 改密码
        tk.Label(self.acc_box, text="· 修改密码 ·", bg=T.CARD, fg=T.INK2,
                 font=(T.FONT, 8, "bold"), anchor="w").pack(anchor="w", pady=(12, 4))
        row2 = tk.Frame(self.acc_box, bg=T.CARD)
        row2.pack(fill="x")
        self.var_pwd_old = tk.StringVar()
        self.var_pwd_new = tk.StringVar()
        tk.Label(row2, text="旧密码", bg=T.CARD, fg=T.INK3, font=T.F_TINY).pack(side="left")
        ttk.Entry(row2, textvariable=self.var_pwd_old, width=18, font=T.F_BODY,
                  show="●").pack(side="left", padx=(4, 10))
        tk.Label(row2, text="新密码", bg=T.CARD, fg=T.INK3, font=T.F_TINY).pack(side="left")
        ttk.Entry(row2, textvariable=self.var_pwd_new, width=18, font=T.F_BODY,
                  show="●").pack(side="left", padx=(4, 10))
        W.primary_button(row2, "修改密码", self._save_pwd).pack(side="left", padx=(8, 0))

        btns = tk.Frame(self.acc_box, bg=T.CARD)
        btns.pack(fill="x", pady=(12, 0))
        W.btn(btns, "退出登录", self._logout).pack(side="left")
        W.flat_button(btns, "在浏览器中打开个人中心 ↗",
                      lambda: self.app.open_web("/index.html")).pack(side="left", padx=(10, 0))

    def _load_avatar(self, path):
        if not path:
            return
        api = self.api

        def work():
            return api.file_bytes(path)

        def done(raw):
            if not raw:
                return
            try:
                import io
                from PIL import Image, ImageTk
                im = Image.open(io.BytesIO(raw)).convert("RGBA").resize((56, 56))
                photo = ImageTk.PhotoImage(im)
                self._avatar_photo = photo
                self.avatar_lbl.configure(image=photo, text="", width=56, height=56)
            except Exception:
                pass

        W.run_async(self, work, done, None)

    def _upload_avatar(self):
        from tkinter import filedialog
        path = filedialog.askopenfilename(
            parent=self.winfo_toplevel(), title="选择头像图片",
            filetypes=[("图片", "*.png *.jpg *.jpeg *.webp *.gif"), ("所有文件", "*.*")])
        if not path:
            return
        api = self.api

        def work():
            return api.avatar_upload(path)

        def done(_r):
            self.toast("头像已上传", "ok")
            self._load_me()

        def fail(e):
            self.toast("上传失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _remove_avatar(self):
        api = self.api

        def work():
            return api.avatar_delete()

        def done(_r):
            self.toast("头像已移除", "ok")
            self._load_me()

        def fail(e):
            self.toast("移除失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _save_nick(self):
        nick = self.var_nick.get().strip()
        if not nick:
            self.toast("个人名称不能为空", "err")
            return
        api = self.api

        def work():
            return api.auth_profile_update({"nickname": nick})

        def done(_r):
            self.toast("个人名称已更新", "ok")
            self._load_me()

        def fail(e):
            self.toast("保存失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _save_pwd(self):
        old = self.var_pwd_old.get()
        new = self.var_pwd_new.get()
        if not old or not new:
            self.toast("请填写旧密码和新密码", "err")
            return
        api = self.api

        def work():
            return api.auth_password(old, new)

        def done(_r):
            self.var_pwd_old.set("")
            self.var_pwd_new.set("")
            self.toast("密码已修改", "ok")

        def fail(e):
            self.toast("修改失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _logout(self):
        try:
            self.api.logout()
        except Exception:
            pass
        self.toast("已退出登录", "ok")
        try:
            self.app.refresh_status()
        except Exception:
            pass
        self.refresh()

    # ---------------- 会员中心 ----------------
    def _load_member(self):
        api = self.api

        def work():
            return api.pay_config(), api.pay_orders()

        def done(res):
            cfg, orders = res
            self._render_member(cfg or {}, orders or {})

        def fail(e):
            self.toast("会员信息加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_member(self, cfg, orders):
        self._last_member_cache = (cfg, orders)
        for c in self.mem_box.winfo_children():
            c.destroy()
        d = self._me or {}
        lv = int(d.get("memberLevel") or 0)
        days = int(d.get("memberDaysLeft") or 0)
        label = d.get("memberLabel") or TIER_LABEL.get(lv, "普通成员")
        expire = d.get("memberExpireAt") or "—"
        if d.get("memberExpired"):
            status = "（已到期）"
        elif days > 0:
            status = "（剩余 %d 天，到期 %s）" % (days, expire)
        elif lv > 0:
            status = "（长期有效）"
        else:
            status = ""
        benefits = "　".join(d.get("memberBenefits") or [])
        tk.Label(self.mem_box, text="当前身份：%s %s" % (label, status),
                 bg=T.CARD, fg=T.INK, font=T.F_BODY, anchor="w").pack(anchor="w")
        if benefits:
            tk.Label(self.mem_box, text=benefits, bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY, anchor="w", justify="left",
                     wraplength=760).pack(anchor="w", pady=(2, 8))

        tiers = cfg.get("tiers") or []
        if not tiers:
            tk.Label(self.mem_box, text="暂无可购买的会员档位", bg=T.CARD,
                     fg=T.INK3, font=T.F_SMALL, anchor="w").pack(anchor="w", pady=(6, 0))
        else:
            row = tk.Frame(self.mem_box, bg=T.CARD)
            row.pack(fill="x", pady=(6, 0))
            for t in tiers:
                cell = tk.Frame(row, bg=T.CARD, highlightthickness=1,
                                highlightbackground=T.LINE)
                cell.pack(side="left", fill="both", expand=True, padx=(0, 8))
                pad = tk.Frame(cell, bg=T.CARD)
                pad.pack(fill="both", expand=True, padx=12, pady=9)
                tk.Label(pad, text=t.get("title") or "", bg=T.CARD, fg=T.INK,
                         font=(T.FONT, 9, "bold"), anchor="w").pack(fill="x")
                tk.Label(pad, text="%s 天" % t.get("days"), bg=T.CARD, fg=T.INK2,
                         font=T.F_SMALL, anchor="w").pack(fill="x")
                tk.Label(pad, text="¥%s" % t.get("price"), bg=T.CARD,
                         fg=T.GOLD, font=(T.FONT, 12, "bold"),
                         anchor="w").pack(fill="x", pady=(2, 0))
                W.primary_button(pad, "立即开通", lambda lv=t.get("level"): self._buy(lv)).pack(
                    anchor="w", pady=(6, 0))

        mode = cfg.get("mode") or "manual"
        tk.Label(self.mem_box,
                 text="收款方式：%s%s" % (mode, ("　" + cfg.get("qrNote")) if cfg.get("qrNote") else ""),
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w").pack(anchor="w", pady=(8, 0))

        # 订单
        rows = (orders or {}).get("orders") or []
        if rows:
            tk.Label(self.mem_box, text="· 我的订单 ·", bg=T.CARD, fg=T.INK2,
                     font=(T.FONT, 8, "bold"), anchor="w").pack(anchor="w", pady=(10, 4))
            tbl = W.DataTable(self.mem_box, [
                ("orderNo", "订单号", 200, "w"),
                ("title", "档位", 150, "w"),
                ("amountText", "金额", 80, "e"),
                ("statusText", "状态", 90, "center"),
                ("createdAt", "时间", 140, "w"),
            ], height=6, sortable=False, export_name="我的订单")
            tbl.pack(fill="x", padx=0, pady=(0, 8))
            tbl.set_rows([{
                "orderNo": o.get("orderNo"),
                "title": o.get("title") or ("level %s" % o.get("tier")),
                "amountText": "¥%s" % o.get("amount"),
                "statusText": {"pending": "待付款", "submitted": "已申报待核销",
                               "paid": "已支付", "closed": "已关闭"}.get(o.get("status"), o.get("status")),
                "createdAt": o.get("createdAt"),
                "_orderNo": o.get("orderNo"),
            } for o in rows])
            cur = [o for o in rows if o.get("status") == "submitted"]
            if cur:
                W.btn(self.mem_box, "刷新订单状态",
                      lambda: self._load_member()).pack(anchor="w")

    def _buy(self, tier):
        api = self.api

        def work():
            return api.pay_create(tier)

        def done(r):
            self._order = r or {}
            self._render_order(self._order)

        def fail(e):
            self.toast("下单失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_order(self, order):
        """把下单结果（订单号 + 收款码 + 说明）显示出来，并提供「我已付款」。"""
        for c in self.mem_box.winfo_children():
            c.destroy()
        self._render_member(*self._last_member_cache)

        box = tk.Frame(self.mem_box, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.GOLD)
        box.pack(fill="x", pady=(10, 0))
        pad = tk.Frame(box, bg=T.CARD)
        pad.pack(fill="x", padx=12, pady=10)
        tk.Label(pad, text="订单 %s · ¥%s · %s"
                 % (order.get("orderNo"), order.get("amount"), order.get("title")),
                 bg=T.CARD, fg=T.INK, font=(T.FONT, 9, "bold"),
                 anchor="w").pack(fill="x")
        if order.get("qrNote"):
            tk.Label(pad, text=order.get("qrNote"), bg=T.CARD, fg=T.INK2,
                     font=T.F_SMALL, anchor="w", justify="left",
                     wraplength=700).pack(fill="x", pady=(4, 0))
        qr = order.get("qrData")
        if qr:
            self._show_qr(pad, qr)
        row = tk.Frame(pad, bg=T.CARD)
        row.pack(fill="x", pady=(8, 0))
        W.primary_button(row, "我已付款", lambda: self._submit_order(order)).pack(side="left")
        W.flat_button(row, "查询订单状态",
                      lambda: self._check_order(order)).pack(side="left", padx=(10, 0))
        self.lbl_order = tk.Label(row, text="", bg=T.CARD, fg=T.INK3, font=T.F_SMALL)
        self.lbl_order.pack(side="left", padx=(10, 0))

    def _show_qr(self, parent, qr):
        """收款码：服务端给的是站内路径，下载后用 PIL 显示。"""
        api = self.api

        def work():
            return api.file_bytes(qr)

        def done(raw):
            if not raw:
                return
            try:
                import io
                from PIL import Image, ImageTk
                im = Image.open(io.BytesIO(raw)).convert("RGB").resize((150, 150))
                photo = ImageTk.PhotoImage(im)
                self._qr_photo = photo
                tk.Label(parent, image=photo, bg=T.CARD,
                         highlightthickness=1, highlightbackground=T.LINE).pack(
                    anchor="w", pady=(6, 0))
            except Exception:
                tk.Label(parent, text="收款码：%s" % qr, bg=T.CARD, fg=T.INK3,
                         font=T.F_TINY, anchor="w").pack(anchor="w")

        W.run_async(self, work, done, None)

    def _submit_order(self, order):
        api = self.api
        order_no = order.get("orderNo")

        def work():
            return api.pay_submit(order_no, "桌面端申报：已完成转账")

        def done(r):
            self.toast("已申报，等待站长核销", "ok")
            self._load_member()

        def fail(e):
            self.toast("申报失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _check_order(self, order):
        api = self.api
        order_no = order.get("orderNo")

        def work():
            return api.pay_status(order_no)

        def done(r):
            r = r or {}
            txt = "订单状态：%s" % r.get("status")
            if r.get("memberLabel"):
                txt += " · %s" % r.get("memberLabel")
            if r.get("memberExpireAt"):
                txt += " · 到期 %s" % r.get("memberExpireAt")
            if hasattr(self, "lbl_order"):
                self.lbl_order.configure(text=txt)
            self._load_me()

        def fail(e):
            self.toast("查询失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 同盟 ----------------
    def _load_alliance(self):
        api = self.api

        def work():
            return api.my_application(), api.alliances_public("")

        def done(res):
            app, publics = res
            self._render_alliance(app or {}, publics or [])

        def fail(e):
            self.toast("同盟信息加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_alliance(self, app, publics):
        for c in self.ally_box.winfo_children():
            c.destroy()
        d = self._me or {}
        u = d.get("user") or {}
        ally = d.get("alliance")
        if ally:
            tk.Label(self.ally_box, text="已加入：%s（%s）" %
                     (ally.get("name"), d.get("allianceRankLabel") or "成员"),
                     bg=T.CARD, fg=T.BRAND_D, font=T.F_BODY, anchor="w").pack(anchor="w")
            return
        pending = app.get("application")
        if pending:
            tk.Label(self.ally_box,
                     text="申请已提交：%s · 状态 %s · 提交时间 %s"
                          % (pending.get("allianceName"), pending.get("status"),
                             pending.get("createdAt") or "—"),
                     bg=T.CARD, fg=T.GOLD, font=T.F_BODY, anchor="w").pack(anchor="w")

        tk.Label(self.ally_box, text=OCR_NOTE, bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY, anchor="w", justify="left",
                 wraplength=760).pack(anchor="w", pady=(6, 4))

        grid = tk.Frame(self.ally_box, bg=T.CARD)
        grid.pack(fill="x")
        grid.grid_columnconfigure(1, weight=1)
        grid.grid_columnconfigure(3, weight=1)

        self.var_apply_code = tk.StringVar()
        tk.Label(grid, text="同盟号", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=0, column=0, sticky="w", padx=(0, 6), pady=3)
        ttk.Entry(grid, textvariable=self.var_apply_code, width=22,
                  font=T.F_BODY).grid(row=0, column=1, sticky="w", pady=3)
        tk.Label(grid, text="没有同盟号可填名称", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY, anchor="w").grid(row=0, column=2, columnspan=2,
                                                 sticky="w", padx=(14, 0), pady=3)

        tk.Label(grid, text="同盟名称（可不填）", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=1, column=0, sticky="w", padx=(0, 6), pady=3)
        self.var_apply_name = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_apply_name, width=22,
                  font=T.F_BODY).grid(row=1, column=1, sticky="w", pady=3)

        tk.Label(grid, text="游戏内官位（可不填）", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=1, column=2, sticky="w", padx=(14, 6), pady=3)
        self.var_apply_rank = tk.StringVar()
        ttk.Entry(grid, textvariable=self.var_apply_rank, width=14,
                  font=T.F_BODY).grid(row=1, column=3, sticky="w", pady=3)

        tk.Label(grid, text="内政截图（可不填）", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").grid(row=2, column=0, sticky="w", padx=(0, 6), pady=3)
        srow = tk.Frame(grid, bg=T.CARD)
        srow.grid(row=2, column=1, sticky="w", pady=3)
        self.lbl_apply_shot = tk.Label(srow, text="未选择图片", bg=T.CARD,
                                       fg=T.INK3, font=T.F_SMALL)
        self.lbl_apply_shot.pack(side="left")
        W.flat_button(srow, "选择图片", self._pick_apply_shot).pack(side="left", padx=(10, 0))
        self._apply_shot = ""

        row = tk.Frame(self.ally_box, bg=T.CARD)
        row.pack(fill="x", pady=(8, 0))
        self.lbl_apply = tk.Label(row, text="", bg=T.CARD, fg=T.INK3, font=T.F_SMALL)
        self.lbl_apply.pack(side="left")
        W.primary_button(row, "提交入盟申请", self._do_apply).pack(side="right")

        if publics:
            tk.Label(self.ally_box, text="· 公开同盟（可参考名称）·", bg=T.CARD,
                     fg=T.INK2, font=(T.FONT, 8, "bold"), anchor="w").pack(
                anchor="w", pady=(10, 4))
            tbl = W.DataTable(self.ally_box, [
                ("name", "同盟", 180, "w"),
                ("orgLabel", "类型", 80, "center"),
                ("memberText", "人数", 80, "e"),
                ("capacity", "容量", 80, "e"),
            ], height=6, sortable=False, export_name="公开同盟")
            tbl.pack(fill="x", padx=0, pady=(0, 6))
            tbl.set_rows([{
                "name": p.get("name"),
                "orgLabel": p.get("orgLabel") or p.get("orgType") or "",
                "memberText": "{:,}".format(int(p.get("memberCount") or 0)),
                "capacity": "{:,}".format(int(p.get("capacity") or 0)),
            } for p in publics])

    def _pick_apply_shot(self):
        from tkinter import filedialog
        path = filedialog.askopenfilename(
            parent=self.winfo_toplevel(), title="选择内政截图",
            filetypes=[("图片", "*.png *.jpg *.jpeg *.webp *.gif"), ("所有文件", "*.*")])
        if not path:
            return
        self._apply_shot = path
        self.lbl_apply_shot.configure(text=os.path.basename(path), fg=T.INK)

    def _do_apply(self):
        code = (self.var_apply_code.get() if hasattr(self, "var_apply_code") else "").strip()
        name = self.var_apply_name.get().strip()
        if not code and not name:
            self.toast("请填写同盟号（或同盟名称）", "err")
            return
        shot_path = self._apply_shot
        rank = self.var_apply_rank.get().strip()
        api = self.api
        self.lbl_apply.configure(text="提交中…")
        has_shot = bool(shot_path)
        if not has_shot:
            self.lbl_apply.configure(text="提交中…（未附截图，将转人工审核）")

        def work():
            data_url = _image_data_url(shot_path) if shot_path else ""
            if code:
                return api.org_join(code, screenshot=data_url)
            return api.alliance_apply({
                "mode": "join", "allianceName": name, "rank": rank,
                "screenshot": data_url,
            })

        def done(r):
            r = r or {}
            if r.get("joined"):
                self.lbl_apply.configure(text="已自动入盟", fg=T.BRAND_D)
                self.toast("已加入「%s」" % r.get("allianceName"), "ok")
            else:
                self.lbl_apply.configure(text="已提交，等待同盟管理审核", fg=T.GOLD)
                self.toast("申请已提交，转人工审核", "ok")
            self._load_me()

        def fail(e):
            self.lbl_apply.configure(text="提交失败")
            self.toast("提交失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 绑定 ----------------
    def _load_binds(self):
        api = self.api

        def work():
            return api.binds()

        def done(d):
            self._render_binds(d or {})

        def fail(e):
            self.toast("绑定信息加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_binds(self, d):
        for c in self.bind_box.winfo_children():
            c.destroy()
        binds = d.get("binds") or []
        cap = (d.get("capacity") or {}).get("cap") or {}
        remain = (d.get("capacity") or {}).get("remain") or {}
        tk.Label(self.bind_box,
                 text="当前等级可绑定：主盟 %s / 分盟 %s / 跨区同盟 %s / 团 %s"
                      % (cap.get("sameMain", 0), cap.get("sameSub", 0),
                         cap.get("cross", 0), cap.get("legion", 0)),
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w").pack(anchor="w")

        if binds:
            tbl = W.DataTable(self.bind_box, [
                ("server", "区服", 140, "w"),
                ("kindText", "类型", 90, "center"),
                ("allianceName", "名称", 200, "w"),
                ("op", "操作", 80, "center"),
            ], height=5, sortable=False, export_name="同盟绑定")
            tbl.pack(fill="x", padx=0, pady=(6, 8))
            rows = []
            for b in binds:
                rows.append({
                    "server": b.get("server"),
                    "kindText": BIND_KIND.get(b.get("kind"), b.get("kind")),
                    "allianceName": b.get("allianceName"),
                    "op": "解绑",
                    "_id": b.get("id"),
                })
            tbl.set_rows(rows)
            W.flat_button(self.bind_box, "解绑选中", self._del_bind).pack(anchor="w")
        else:
            tk.Label(self.bind_box, text="尚未绑定任何同盟 / 团", bg=T.CARD,
                     fg=T.INK3, font=T.F_SMALL, anchor="w").pack(anchor="w", pady=(4, 0))

        row = tk.Frame(self.bind_box, bg=T.CARD)
        row.pack(fill="x", pady=(10, 0))
        self.var_bind_kind = tk.StringVar(value="main")
        cb = ttk.Combobox(row, values=list(BIND_KIND.keys()), width=8,
                          state="readonly", textvariable=self.var_bind_kind,
                          font=T.F_BODY)
        cb.pack(side="left")
        self.var_bind_server = tk.StringVar()
        ttk.Entry(row, textvariable=self.var_bind_server, width=18,
                  font=T.F_BODY).pack(side="left", padx=(6, 0))
        self.var_bind_name = tk.StringVar()
        ttk.Entry(row, textvariable=self.var_bind_name, width=22,
                  font=T.F_BODY).pack(side="left", padx=(6, 0))
        W.primary_button(row, "绑定", self._add_bind).pack(side="left", padx=(8, 0))
        tk.Label(row, text="类型 / 区服 / 同盟名称", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(8, 0))

    def _add_bind(self):
        server = self.var_bind_server.get().strip()
        name = self.var_bind_name.get().strip()
        if not server or not name:
            self.toast("请填写区服与名称", "err")
            return
        # work 跑在后台线程，不能读 Tk 变量，先在主线程取出来
        kind = self.var_bind_kind.get()
        api = self.api

        def work():
            return api.bind_add(server, name, kind)

        def done(_r):
            self.toast("已绑定", "ok")
            self._load_binds()

        def fail(e):
            self.toast("绑定失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _del_bind(self):
        tbl = None
        for w in self.bind_box.winfo_children():
            if isinstance(w, W.DataTable):
                tbl = w
                break
        if tbl is None:
            self.toast("没有可解绑的记录", "info")
            return
        sel = tbl.selected()
        if not sel:
            self.toast("先选一条绑定记录", "info")
            return
        bid = sel.get("_id")
        api = self.api

        def work():
            return api.bind_delete(bid)

        def done(_r):
            self.toast("已解绑", "ok")
            self._load_binds()

        def fail(e):
            self.toast("解绑失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)
