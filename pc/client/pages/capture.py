# -*- coding: utf-8 -*-
"""抓包控制：数据端状态、启停、屏幕识别、实时日志。"""

import json
import tkinter as tk
import urllib.request

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class CapturePage(W.Page):
    title = "抓包控制"
    subtitle = "实时抓包 · 屏幕识别 · 运行日志"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        # ---- 状态卡 ----
        stats = tk.Frame(outer, bg=T.BG)
        stats.pack(fill="x")
        self.c_state = W.StatCard(stats, "抓包状态", "未启动", "")
        self.c_conn = W.StatCard(stats, "服务端连接", "—", "")
        self.c_pkt = W.StatCard(stats, "已收包", "0", "个", T.GOLD)
        self.c_frame = W.StatCard(stats, "解析帧", "0", "帧", T.CYAN)
        self.c_screen = W.StatCard(stats, "屏幕识别", "未启动", "")
        for i, c in enumerate((self.c_state, self.c_conn, self.c_pkt,
                               self.c_frame, self.c_screen)):
            c.pack(side="left", fill="x", expand=True,
                   padx=(0, 10) if i < 4 else 0)

        # ---- 操作条 ----
        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", pady=(10, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)

        self.btn_start = W.primary_button(inner, text="开始抓包",
                                    command=lambda: self._act("capture/start"))
        self.btn_start.pack(side="left")
        self.btn_stop = ttk.Button(inner, text="停止抓包",
                                   command=lambda: self._act("capture/stop"))
        self.btn_stop.pack(side="left", padx=(8, 0))

        ttk.Separator(inner, orient="vertical").pack(side="left", fill="y", padx=14)

        self.btn_screen = ttk.Button(inner, text="开始屏幕识别",
                                     command=lambda: self._act("screen/start"))
        self.btn_screen.pack(side="left")
        ttk.Button(inner, text="停止识别",
                   command=lambda: self._act("screen/stop")).pack(side="left", padx=(8, 0))

        ttk.Button(inner, text="抓包面板", command=self.host.open_capture_panel).pack(side="right")
        ttk.Button(inner, text="安装 Npcap", command=self.host.install_npcap).pack(side="right", padx=(0, 8))

        self.lbl_target = tk.Label(inner, text="", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY)
        self.lbl_target.pack(side="right", padx=(0, 14))

        # ---- 日志 ----
        logbox = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                          highlightbackground=T.LINE)
        logbox.pack(fill="both", expand=True, pady=(10, 0))

        def _ops(row):
            W.flat_button(row, "清空", self._clear_log).pack(side="right")
            W.flat_button(row, "打开完整面板 ↗",
                          self.host.open_capture_panel).pack(side="right", padx=(0, 8))

        W.section(logbox, "抓包日志", "实时同步数据端输出", right=_ops)

        wrap = tk.Frame(logbox, bg=T.CARD)
        wrap.pack(fill="both", expand=True, padx=14, pady=(0, 12))
        self.log_text = tk.Text(wrap, wrap="word", bd=0, relief="flat",
                                bg=T.CARD, fg=T.INK2,
                                font=(T.MONO, 9), padx=9, pady=7,
                                state="disabled")
        sb = ttk.Scrollbar(wrap, orient="vertical", command=self.log_text.yview)
        self.log_text.configure(yscrollcommand=sb.set)
        self.log_text.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.log_text.tag_configure("info", foreground="#475569")
        self.log_text.tag_configure("ok", foreground="#0f7a52")
        self.log_text.tag_configure("warn", foreground=T.GOLD)
        self.log_text.tag_configure("error", foreground=T.WARN)
        self.log_text.tag_configure("time", foreground="#b6c2bd")

        self._last_seq = -1
        self._polling = False
        self._tick_id = None

    # ---------------- 生命周期 ----------------
    def on_show(self):
        self.loaded = True
        self._start_poll()

    def destroy(self):
        try:
            self._stop_poll()
        except Exception:
            pass
        tk.Frame.destroy(self)

    def _start_poll(self):
        if getattr(self, "_polling", False):
            return
        self._polling = True
        self._poll()

    def _stop_poll(self):
        self._polling = False
        tid = getattr(self, "_tick_id", None)
        if tid:
            try:
                self.after_cancel(tid)
            except Exception:
                pass
            self._tick_id = None

    def _poll(self):
        if not self._polling:
            return
        # 页面被切走后不再拉数据：客户端的页面是缓存复用的，导航离开时并不销毁，
        # 若不加判断，这个 2 秒轮询会在后台一直跑（且 _fetch_* 是主线程阻塞式
        # urlopen），白白拖慢整机。仅在可见时抓取，定时器照常续期。
        try:
            visible = self.winfo_ismapped()
        except Exception:
            visible = True
        if visible:
            try:
                self._fetch_state()
                self._fetch_logs()
            except Exception:
                pass
        self._tick_id = self.after(2000, self._poll)

    # ---------------- 数据端接口 ----------------
    def _base(self):
        return "http://127.0.0.1:%s" % (self.host.cfg.get("cap_port") or 3999)

    def _get(self, path, timeout=2.0):
        req = urllib.request.Request(self._base() + path,
                                     headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read(65536)
        return json.loads(raw.decode("utf-8", "replace"))

    def _fetch_state(self):
        try:
            d = self._get("/api/state")
        except Exception:
            self.c_state.set("未启动", accent=T.INK3)
            self.c_conn.set("—")
            self.c_screen.set("未启动", accent=T.INK3)
            self.lbl_target.configure(text="数据端未运行 · 请到「服务环境」启动")
            return

        cap = d.get("capture") or {}
        running = bool(cap.get("running"))
        connected = bool(cap.get("connected"))
        self.c_state.set("抓包中" if running else "空闲",
                         accent=T.BRAND if running else T.INK2)
        self.c_conn.set("已连接" if connected else "未连接",
                        accent=T.BRAND if connected else T.WARN)

        stats = cap.get("stats") or {}
        self.c_pkt.set("{:,}".format(stats.get("packets") or 0), "个")
        self.c_frame.set("{:,}".format(stats.get("frames") or 0), "帧")

        screen = d.get("screen") or {}
        scr_on = bool(screen.get("running"))
        self.c_screen.set("识别中" if scr_on else "未启动",
                          accent=T.BRAND if scr_on else T.INK2)

        tgt = (screen.get("target") or {})
        label = tgt.get("label") or ""
        err = tgt.get("error") or screen.get("lastError") or ""
        page = screen.get("lastPage") or ""
        parts = [x for x in [label, ("当前页：" + page) if page else "",
                             ("⚠ " + err) if err else ""] if x]
        self.lbl_target.configure(text="　".join(parts)[:80])

        self.btn_start.configure(state="normal" if not running else "disabled")
        self.btn_stop.configure(state="normal" if running else "disabled")

    def _fetch_logs(self):
        try:
            d = self._get("/api/logs?limit=200")
        except Exception:
            return
        lines = d.get("lines") or []
        fresh = [x for x in lines if x.get("seq", 0) > self._last_seq]
        if not fresh:
            return
        self._last_seq = max([x.get("seq", 0) for x in fresh] + [self._last_seq])

        self.log_text.configure(state="normal")
        for it in fresh:
            lvl = it.get("level") or "info"
            tag = {"ok": "ok", "success": "ok", "warn": "warn",
                   "warning": "warn", "error": "error"}.get(lvl, "info")
            self.log_text.insert("end", "[%s] " % (it.get("time") or ""), "time")
            src = it.get("source")
            if src:
                self.log_text.insert("end", "%s " % src, "time")
            self.log_text.insert("end", (it.get("message") or "") + "\n", tag)
        self.log_text.see("end")
        self.log_text.configure(state="disabled")

    def _clear_log(self):
        try:
            self._get("/api/logs/clear")
        except Exception:
            pass
        self.log_text.configure(state="normal")
        self.log_text.delete("1.0", "end")
        self.log_text.configure(state="disabled")
        self._last_seq = -1

    def _act(self, path):
        def work():
            req = urllib.request.Request(self._base() + "/api/" + path,
                                         headers={"Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=8) as r:
                return json.loads(r.read(8192).decode("utf-8", "replace") or "{}")

        def done(d):
            if isinstance(d, dict) and d.get("error"):
                self.toast(d["error"], "err")
            else:
                self.toast("操作已下发", "ok")
            self.after(600, self._fetch_state)

        def fail(e):
            self.toast("数据端未响应：%s" % e, "err")

        W.run_async(self, work, done, fail)

    def refresh(self):
        try:
            self._fetch_state()
            self._last_seq = -1
            self.log_text.configure(state="normal")
            self.log_text.delete("1.0", "end")
            self.log_text.configure(state="disabled")
            self._fetch_logs()
        except Exception as e:
            self.toast("刷新失败：%s" % e, "err")
