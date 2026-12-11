# -*- coding: utf-8 -*-
"""服务环境：网站服务 / 数据端 / 数据库状态、启停、运行日志、环境检测。"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class ServicePage(W.Page):
    title = "服务环境"
    subtitle = "网站服务 · 数据端 · 数据库 · 运行日志"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        # ---- 三张状态卡 ----
        stats = tk.Frame(outer, bg=T.BG)
        stats.pack(fill="x")
        self.c_site = W.StatCard(stats, "网站服务", "未启动", "")
        self.c_cap = W.StatCard(stats, "数据端", "未启动", "")
        self.c_db = W.StatCard(stats, "数据库", "—", "")
        for i, c in enumerate((self.c_site, self.c_cap, self.c_db)):
            c.pack(side="left", fill="x", expand=True,
                   padx=(0, 10) if i < 2 else 0)

        self.lbl_site_sub = tk.Label(outer, text="", bg=T.BG, fg=T.INK3,
                                     font=T.F_TINY, anchor="w")
        self.lbl_site_sub.pack(fill="x", pady=(6, 0))

        # ---- 操作条 ----
        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", pady=(10, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)

        W.primary_button(inner, text="启动全部",
                   command=self.host.start_all).pack(side="left")
        ttk.Button(inner, text="停止全部",
                   command=self.host.stop_all).pack(side="left", padx=(8, 0))
        ttk.Separator(inner, orient="vertical").pack(side="left", fill="y", padx=14)
        ttk.Button(inner, text="只启网站",
                   command=lambda: self.host.svc.start_backend()
                   if self.host.svc else None).pack(side="left")
        ttk.Button(inner, text="只启抓包",
                   command=self.host.start_capture_only).pack(side="left", padx=(8, 0))

        ttk.Button(inner, text="检测环境", command=self.host.diagnose).pack(side="right")
        ttk.Button(inner, text="打开网站 ↗",
                   command=self.host.open_site).pack(side="right", padx=(0, 8))
        ttk.Button(inner, text="打开数据目录",
                   command=self.host.open_data_dir).pack(side="right", padx=(0, 8))

        # ---- 日志 ----
        logbox = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                          highlightbackground=T.LINE)
        logbox.pack(fill="both", expand=True, pady=(10, 0))

        def _ops(row):
            W.flat_button(row, "清空", self._clear_log).pack(side="right")
            W.flat_button(row, "打开日志文件",
                          self.host.open_log_file).pack(side="right", padx=(0, 8))

        W.section(logbox, "运行日志", "服务端与数据端输出", right=_ops)

        wrap = tk.Frame(logbox, bg=T.CARD)
        wrap.pack(fill="both", expand=True, padx=14, pady=(0, 12))
        self.console = tk.Text(wrap, height=16, wrap="word", bd=0, relief="flat",
                               bg=T.CARD, fg=T.INK2,
                               font=(T.MONO, 9), padx=9, pady=7,
                               state="disabled")
        sb = ttk.Scrollbar(wrap, orient="vertical", command=self.console.yview)
        self.console.configure(yscrollcommand=sb.set)
        self.console.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.console.tag_configure("info", foreground="#475569")
        self.console.tag_configure("ok", foreground="#0f7a52")
        self.console.tag_configure("err", foreground=T.WARN)
        self.console.tag_configure("cmd", foreground="#7c8b86")
        self.console.tag_configure("time", foreground="#b6c2bd")

        self.loaded = True

    def destroy(self):
        try:
            self.host.detach_log()
        except Exception:
            pass
        tk.Frame.destroy(self)

    def on_show(self):
        # 主程序把日志实时写进本页的控件
        try:
            self.host.attach_log(self.console)
        except Exception:
            pass
        self.refresh()

    def _clear_log(self):
        self.console.configure(state="normal")
        self.console.delete("1.0", "end")
        self.console.configure(state="disabled")
        try:
            self.host.log_buffer = []
        except Exception:
            pass

    def refresh(self):
        svc = getattr(self.host, "svc", None)
        if svc is None:
            return
        try:
            site = bool(svc.backend_ready())
        except Exception:
            site = False
        try:
            cap = bool(svc.capture_ready())
        except Exception:
            cap = False

        try:
            remote = self.host.svc.is_remote()
        except Exception:
            remote = False

        if remote:
            self.c_site.set("已连接" if site else "未连接",
                            accent=T.BRAND if site else T.WARN)
        else:
            self.c_site.set("运行中" if site else "已停止",
                            accent=T.BRAND if site else T.WARN)
        self.c_cap.set("运行中" if cap else "已停止",
                       accent=T.BRAND if cap else T.WARN)

        port = self.host.cfg.get("port") or (getattr(self.host.svc, "port", 0) or 3000)
        if remote:
            self.lbl_site_sub.configure(
                text="站点地址 %s　·　抓包面板 http://127.0.0.1:%s"
                     % (self.host.svc.site_url(),
                        self.host.cfg.get("cap_port") or 3999))
        else:
            self.lbl_site_sub.configure(
                text="站点地址 http://127.0.0.1:%s　·　抓包面板 http://127.0.0.1:%s"
                     % (port, self.host.cfg.get("cap_port") or 3999))

        # 数据库
        try:
            import os
            p = os.path.join(self.host.root_dir, "server", "data.sqlite")
            if os.path.exists(p):
                mb = os.path.getsize(p) / 1048576.0
                self.c_db.set("%.1f MB" % mb, "")
            else:
                self.c_db.set("未找到", accent=T.WARN)
        except Exception:
            self.c_db.set("—")
