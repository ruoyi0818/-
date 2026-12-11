# -*- coding: utf-8 -*-
"""设置：账号、服务参数、窗口行为、关于。"""

import tkinter as tk

from tkinter import ttk, messagebox

from .. import theme as T
from .. import widgets as W


# 站内会员等级（与后端 SITE_TIERS 一致）
TIER_LABEL = {1: "观局", 2: "筹策", 3: "掌幕", 4: "掌幕（站长签发）"}


class SettingsPage(W.Page):
    title = "设置"
    subtitle = "账号 · 服务参数 · 窗口行为"

    def build(self):
        sc = W.ScrollFrame(self, bg=T.BG)
        sc.pack(fill="both", expand=True)
        body = sc.body

        pad = tk.Frame(body, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=16, pady=(12, 16))

        # ---- 账号 ----
        acc = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        acc.pack(fill="x")
        W.section(acc, "账号", "与网页端通用")

        self.acc_box = tk.Frame(acc, bg=T.CARD)
        self.acc_box.pack(fill="x", padx=14, pady=(0, 12))

        # ---- 功能入口（自定义工具页导航） ----
        ent = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        ent.pack(fill="x", pady=(12, 0))
        W.section(ent, "功能入口", "勾选你要用的功能，取消的不再显示在左侧导航")
        ebox = tk.Frame(ent, bg=T.CARD)
        ebox.pack(fill="x", padx=14, pady=(0, 12))
        tk.Button(ebox, text="✓ 自定义入口", relief="flat", bg="#e8f5ee", fg="#1c5e42",
                  font=T.F_BODY, command=self._open_entries).pack(side="left")
        tk.Label(ebox, text="（本机生效 · 主页/设置/服务环境始终保留）",
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL).pack(side="left", padx=(10, 0))

        # ---- 服务参数 ----
        svc = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        svc.pack(fill="x", pady=(12, 0))
        W.section(svc, "服务参数", "修改后需重启客户端生效")

        grid = tk.Frame(svc, bg=T.CARD)
        grid.pack(fill="x", padx=14, pady=(0, 12))

        self.var_site = tk.StringVar(value=str(self.host.cfg.get("port") or 3000))
        self.var_cap = tk.StringVar(value=str(self.host.cfg.get("cap_port") or 3999))
        self.var_node = tk.StringVar(value=self.host.cfg.get("node_path") or "")
        self.var_url = tk.StringVar(value=self.host.cfg.get("site_url") or "")
        self.var_auto = tk.BooleanVar(value=bool(self.host.cfg.get("autostart_windows")))
        self.var_tray = tk.BooleanVar(value=bool(self.host.cfg.get("close_to_tray", True)))
        self.var_boot = tk.BooleanVar(value=bool(self.host.cfg.get("auto_start", True)))

        self._row(grid, 0, "站点地址", ttk.Entry(grid, textvariable=self.var_url, width=44, font=T.F_BODY),
                  hint="留空 = 本机自托管；填 https://域名 = 直连网站服务器")
        self._row(grid, 1, "网站端口", ttk.Entry(grid, textvariable=self.var_site, width=12, font=T.F_BODY),
                  hint="仅本机自托管模式用得到")
        self._row(grid, 2, "数据端口", ttk.Entry(grid, textvariable=self.var_cap, width=12, font=T.F_BODY))
        self._row(grid, 3, "Node 路径", ttk.Entry(grid, textvariable=self.var_node, width=44, font=T.F_BODY),
                  hint="留空则自动查找，找不到时再手填 node.exe 全路径")

        chk = tk.Frame(svc, bg=T.CARD)
        chk.pack(fill="x", padx=14, pady=(0, 8))
        ttk.Checkbutton(chk, text="启动客户端时自动拉起服务", variable=self.var_boot).pack(anchor="w", pady=1)
        ttk.Checkbutton(chk, text="开机自动启动客户端", variable=self.var_auto).pack(anchor="w", pady=1)
        ttk.Checkbutton(chk, text="关闭窗口时最小化到托盘", variable=self.var_tray).pack(anchor="w", pady=1)

        act = tk.Frame(svc, bg=T.CARD)
        act.pack(fill="x", padx=14, pady=(4, 12))
        W.primary_button(act, text="保存设置",
                   command=self._save).pack(side="left")
        W.flat_button(act, "创建桌面快捷方式",
                      self.host.create_shortcut).pack(side="left", padx=(12, 0))

        # ---- 关于 ----
        about = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        about.pack(fill="x", pady=(12, 0))
        W.section(about, "关于", "")
        box = tk.Frame(about, bg=T.CARD)
        box.pack(fill="x", padx=14, pady=(0, 14))
        tk.Label(box, text="ALLIANCE OPS v%s" % getattr(self.host, "APP_VER", "2.0"),
                 bg=T.CARD, fg=T.INK, font=(T.FONT, 10, "bold"), anchor="w").pack(anchor="w")
        tk.Label(box, text="原生客户端：成员 / 考勤 / 战报 / 队伍 / 看板 / 抓包一体化。\n"
                           "模拟器推演、武将图鉴、英雄对比、战场沙盘等复杂渲染页面\n"
                           "仍由内置浏览器打开，见左侧「复杂页面」。",
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL, justify="left",
                 anchor="w").pack(anchor="w", pady=(6, 0))
        W.flat_button(box, "查看使用说明", self.host.show_help).pack(anchor="w", pady=(8, 0))

        self.loaded = True

    def _open_entries(self):
        try:
            from .. import entry_prefs
            from ..shell import NAV, NAV_GROUPS
            shell = self.app              # ClientShell
            app = getattr(shell, "app", None) or self.host
            d = entry_prefs.EntryDialog(self.winfo_toplevel(), app, NAV, NAV_GROUPS)
            if d.show():
                side = getattr(shell, "side", None)
                if side and hasattr(side, "refresh_nav"):
                    side.refresh_nav()
        except Exception as e:
            messagebox.showwarning("自定义入口", "打开失败：%s" % e)

    def _row(self, grid, r, label, widget, hint=""):
        tk.Label(grid, text=label, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").grid(row=r, column=0, sticky="w", pady=4)
        widget.grid(row=r, column=1, sticky="w", pady=4)
        if hint:
            tk.Label(grid, text=hint, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                     anchor="w").grid(row=r, column=2, sticky="w", padx=(10, 0))

    def on_show(self):
        self.refresh()

    def refresh(self):
        for c in self.acc_box.winfo_children():
            c.destroy()

        api = self.api
        if not api.logged_in:
            row = tk.Frame(self.acc_box, bg=T.CARD)
            row.pack(fill="x")
            tk.Label(row, text="当前未登录", bg=T.CARD, fg=T.WARN,
                     font=T.F_BODY).pack(side="left")
            W.primary_button(row, text="立即登录",
                       command=self._login).pack(side="left", padx=(12, 0))
            return

        u = api.user or {}
        try:
            u = api.me().get("user") or u
        except Exception:
            pass

        # ---- 头像 ----
        av = tk.Frame(self.acc_box, bg=T.CARD)
        av.pack(fill="x", pady=(2, 8))
        self.avatar_photo = None
        self.avatar_lbl = tk.Label(av, text="头像", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, width=8, height=4, anchor="w")
        self.avatar_lbl.pack(side="left")
        self._avatar_path = u.get("avatarPath") or ""
        self._load_avatar(self._avatar_path)
        btns0 = tk.Frame(av, bg=T.CARD)
        btns0.pack(side="left", padx=(12, 0))
        W.flat_button(btns0, "上传头像", self._upload_avatar).pack(side="left")
        if self._avatar_path:
            W.flat_button(btns0, "移除头像", self._remove_avatar).pack(side="left", padx=(8, 0))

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

        btns = tk.Frame(self.acc_box, bg=T.CARD)
        btns.pack(fill="x", pady=(10, 0))
        ttk.Button(btns, text="退出登录", command=self._logout).pack(side="left")
        W.flat_button(btns, "在浏览器中修改资料 ↗",
                      lambda: self.app.open_web("/index.html#settings")).pack(side="left", padx=(10, 0))

    # ---------------- 头像 ----------------
    def _load_avatar(self, path):
        """把后端存的头像下载下来显示。"""
        if not path:
            return
        api = self.api

        def work():
            return api.avatar_bytes(path)

        def done(raw):
            if not raw:
                return
            try:
                import io
                from PIL import Image, ImageTk
                im = Image.open(io.BytesIO(raw)).convert("RGBA").resize((56, 56))
                photo = ImageTk.PhotoImage(im)
                self.avatar_photo = photo          # 必须留住引用，否则会被回收掉
                self.avatar_lbl.configure(image=photo, text="", width=56, height=56)
            except Exception:
                pass

        W.run_async(self, work, done, None)

    def _upload_avatar(self):
        from tkinter import filedialog
        path = filedialog.askopenfilename(
            parent=self.winfo_toplevel(),
            title="选择头像图片",
            filetypes=[("图片", "*.png *.jpg *.jpeg *.webp *.gif"), ("所有文件", "*.*")])
        if not path:
            return
        api = self.api

        def work():
            return api.avatar_upload(path)

        def done(r):
            self.toast("头像已上传", "ok")
            try:
                api.user = api.me() or api.user
            except Exception:
                pass
            self.refresh()

        def fail(e):
            self.toast("上传失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _remove_avatar(self):
        api = self.api

        def work():
            return api.avatar_delete()

        def done(_):
            self.toast("头像已移除", "ok")
            try:
                api.user = api.me() or api.user
            except Exception:
                pass
            self.refresh()

        def fail(e):
            self.toast("移除失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _login(self):
        from ..shell import LoginDialog
        shell = self.app
        if LoginDialog(shell.root, shell).show():
            self.refresh()

    def _logout(self):
        if not messagebox.askyesno("确认", "退出登录？下次进入需要重新输入账号密码。",
                                   parent=self.winfo_toplevel()):
            return
        try:
            self.api.logout()
        except Exception:
            pass
        self.toast("已退出登录", "ok")
        self.refresh()
        try:
            self.app.refresh_status()
        except Exception:
            pass

    def _save(self):
        cfg = self.host.cfg
        try:
            cfg["port"] = int(self.var_site.get().strip() or 3000)
            cfg["cap_port"] = int(self.var_cap.get().strip() or 3999)
        except ValueError:
            self.toast("端口必须是数字", "err")
            return
        url = self.var_url.get().strip()
        if url and "://" not in url:
            url = "https://" + url
        cfg["site_url"] = url
        cfg["node_path"] = self.var_node.get().strip()
        cfg["autostart_windows"] = bool(self.var_auto.get())
        cfg["close_to_tray"] = bool(self.var_tray.get())
        cfg["auto_start"] = bool(self.var_boot.get())
        try:
            self.host.save_cfg()
        except Exception:
            pass
        # 开机自启需要同步注册表
        try:
            self.host.toggle_autostart()
        except Exception:
            pass
        self.toast("设置已保存，站点地址与端口修改需重启客户端生效", "ok")
