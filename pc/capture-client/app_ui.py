# -*- coding: utf-8 -*-
"""
数据端 · 桌面主界面
====================
只管"长什么样"：外壳、页面布局、控件摆放。业务逻辑全在 client_app.App。

布局
    左侧栏  品牌 + 四个入口（运行台 / 本地数据 / 识别与窗口 / 联合指挥）+ 底部信息与换肤
    右侧    标题区（页面名 + 一句话说明 + 三个状态胶囊）+ 页面内容
    视觉    淡绿 + 白，圆角卡片、细描边、大留白；夜间模式一套深色板，点一下即时切换
"""
from __future__ import annotations

import os
import queue
import threading
import time
import tkinter as tk
from tkinter import messagebox, ttk
from typing import Any, Dict, List, Optional

import ui_kit as K
from game_updater import CLIENT_VERSION



def _ver_gt(a: str, b: str) -> bool:
    """按段比版本号（1.5.0 > 1.4.9）；非数字段当 0，够用且不会抛。"""
    def seg(v: str):
        out = []
        for x in str(v or "").split("."):
            out.append(int(x) if x.isdigit() else 0)
        return out
    pa, pb = seg(a), seg(b)
    for i in range(max(len(pa), len(pb))):
        x = pa[i] if i < len(pa) else 0
        y = pb[i] if i < len(pb) else 0
        if x != y:
            return x > y
    return False


TITLE = "联合指挥系统 · 数据端"

# 悬浮窗展示项（与站点 / 网页端同一套 id）
LAND_PUSH_LABELS = {"off": "关闭", "notify": "系统通知", "overlay": "悬浮窗"}
LAND_PUSH_MODES = {v: k for k, v in LAND_PUSH_LABELS.items()}
# 悬浮窗形态（仅 overlay 生效）：按需弹出 / 持续显示
LAND_DISPLAY_LABELS = {"auto": "按需弹出", "pin": "持续显示"}
LAND_DISPLAY_MODES = {v: k for k, v in LAND_DISPLAY_LABELS.items()}

OVERLAY_LABELS = [
    ("teamFloating", "队伍悬浮"),
    ("battleMonitor", "战报监控"),
    ("commandOrders", "指挥命令"),
    ("coordPanel", "坐标面板"),
    ("roadReport", "铺路上报"),
    ("sandbox", "战场沙盘"),
    ("exchange", "交换比"),
]

# 页面代码统一从这里取色；换肤后由 refresh_palette() 就地更新
P: Dict[str, str] = {}


def refresh_palette() -> None:
    P.update({
        "bg": K.C["bg"],
        "card": K.C["card"],
        "card2": K.C["well"],
        "line": K.C["line"],
        "soft": K.C["line_soft"],
        "ink": K.C["ink"],
        "ink2": K.C["ink2"],
        "ink3": K.C["ink3"],
        "ink4": K.C["ink4"],
        "accent": K.C["brand"],
        "accent_d": K.C["brand_ink"],
        "accent_s": K.C["brand_soft"],
        "ok": K.C["ok"],
        "warn": K.C["warn"],
        "err": K.C["err"],
        "grey": K.C["ink3"],
    })


def _btn(parent: Any, text: str, command: Any, accent: bool = False,
         kind: str = "", height: int = 32, **pack: Any) -> tk.Widget:
    """统一按钮入口：accent=True 主按钮，否则白底描边，ghost 为纯文字。"""
    b = K.Btn(parent, text, command, height=height,
              kind="primary" if accent else (kind or "secondary"))
    if pack:
        b.pack(**pack)
    return b


class Card(K.Card):
    """带标题的圆角卡片（页面里直接用这个）。"""


class StatBox(K.StatCard):
    def set(self, value: Any, color: str = "") -> None:  # type: ignore[override]
        K.StatCard.set(self, value, color)


class Chip(K.Chip):
    pass


class Page(tk.Frame):
    name = ""
    icon = ""

    def __init__(self, master: Any, win: "CaptureWindow") -> None:
        tk.Frame.__init__(self, master, bg=K.C["bg"])
        self.win = win
        self.app = win.app

    def build(self) -> None:  # 子类实现
        pass

    def refresh(self) -> None:  # 定时刷新（仅当前页调用）
        pass

    def log(self, text: str, level: str = "info") -> None:
        self.win.log(text, level)

    def wrap(self) -> tk.Frame:
        """页面外层：左右留白 24。内容比窗口高时整页竖向滚动（小屏笔记本常见）。"""
        holder = tk.Frame(self, bg=K.C["bg"])
        holder.pack(fill="both", expand=True)
        cv = tk.Canvas(holder, bg=K.C["bg"], highlightthickness=0, bd=0)
        cv.pack(side="left", fill="both", expand=True)
        vs = ttk.Scrollbar(holder, orient="vertical", command=cv.yview,
                           style="Thin.Vertical.TScrollbar")
        inner = tk.Frame(cv, bg=K.C["bg"])
        win = cv.create_window((0, 0), window=inner, anchor="nw")
        box = tk.Frame(inner, bg=K.C["bg"])
        box.pack(fill="both", expand=True, padx=24, pady=(0, 20))

        def sync(_e=None) -> None:
            try:
                cw, ch = cv.winfo_width(), cv.winfo_height()
                if cw <= 1 or ch <= 1:
                    return
                need = inner.winfo_reqheight()
                ih = max(need, ch)
                if int(cv.itemcget(win, "height") or 0) != ih:
                    cv.itemconfigure(win, width=cw, height=ih)
                cv.configure(scrollregion=(0, 0, cw, ih))
                if need > ch + 2:
                    if not vs.winfo_ismapped():
                        # 必须排在画布前面：画布是 expand 的，后 pack 会抢不到位置
                        vs.pack(side="right", fill="y", before=cv)
                elif vs.winfo_ismapped():
                    vs.pack_forget()
            except Exception:
                pass

        def on_wheel(e) -> None:
            try:
                if not self.winfo_ismapped():
                    return
                px, py = cv.winfo_pointerxy()
                ox, oy = cv.winfo_rootx(), cv.winfo_rooty()
                if not (ox <= px <= ox + cv.winfo_width()
                        and oy <= py <= oy + cv.winfo_height()):
                    return
                first, last = cv.yview()
                if first <= 0.0 and last >= 1.0:
                    return
                cv.yview_scroll(int(-1 * (e.delta / 120)), "units")
            except Exception:
                pass

        inner.bind("<Configure>", sync)
        cv.bind("<Configure>", sync)
        self._cv = cv
        self._wheel = on_wheel
        return box


def _stat_row(parent: Any, specs) -> List[K.StatCard]:
    """一行等宽指标卡。specs = [(label, value, unit), ...]"""
    row = tk.Frame(parent, bg=K.C["bg"])
    row.pack(fill="x")
    cards = []
    for i, (label, value, unit) in enumerate(specs):
        card = K.StatCard(row, label, value, unit)
        card.pack(side="left", fill="x", expand=True,
                  padx=(0, 12) if i < len(specs) - 1 else 0)
        cards.append(card)
    return cards


def _action_bar(parent: Any, **pack: Any) -> tk.Frame:
    """操作条：一张扁卡片，里面放按钮。"""
    panel = K.Panel(parent, radius=14, pad=14, **pack)
    inner = tk.Frame(panel.body, bg=K.C["card"])
    inner.pack(fill="x", padx=2, pady=(0, 1))
    return inner


def login_dialog(page: Page) -> None:
    """登录站点弹窗（运行台与站点页共用）。

    【2026-11-21】三种登录方式，与网页 / Windows / 安卓 / 队查端保持一致：
      站内ID密码 / 邮箱密码 / 邮箱验证码
    """
    win, app, log = page.win, page.app, page.log
    dlg = tk.Toplevel(win.root)
    dlg.title("登录站点")
    dlg.configure(bg=K.C["card"])
    dlg.resizable(False, False)
    dlg.transient(win.root)
    dlg.grab_set()
    try:
        dlg.iconbitmap(default=win.icon_path)
    except Exception:
        pass

    pad = tk.Frame(dlg, bg=K.C["card"])
    pad.pack(padx=26, pady=22)
    tk.Label(pad, text="登录站点账号", bg=K.C["card"], fg=K.C["ink"],
             font=(K.FONT, 12, "bold")).grid(row=0, column=0, columnspan=2,
                                             sticky="w", pady=(0, 4))
    tk.Label(pad, text="已获取数据上报到该站点所属同盟", bg=K.C["card"],
             fg=K.C["ink3"], font=K.F_SMALL).grid(row=1, column=0,
                                                  columnspan=2, sticky="w",
                                                  pady=(0, 10))

    state = {"mode": "id-password"}
    var_account = tk.StringVar(value=str(app.cfg.get("site_user") or ""))
    var_secret = tk.StringVar()
    var_code = tk.StringVar()

    tabrow = tk.Frame(pad, bg=K.C["card"])
    tabrow.grid(row=2, column=0, columnspan=2, sticky="w", pady=(0, 10))
    tabs = {}

    fields = tk.Frame(pad, bg=K.C["card"])
    fields.grid(row=3, column=0, columnspan=2, sticky="we")
    hold = {"entry": None, "send": None}

    def build_fields() -> None:
        for w in fields.winfo_children():
            w.destroy()
        hold["entry"] = None
        hold["send"] = None
        email_mode = state["mode"].startswith("email")
        tk.Label(fields, text=("邮箱" if email_mode else "站内ID / 账号"),
                 bg=K.C["card"], fg=K.C["ink2"], font=K.F_BODY).pack(anchor="w")
        e = ttk.Entry(fields, textvariable=var_account, width=32, font=K.F_BODY)
        e.pack(fill="x", pady=(2, 6))
        if state["mode"] == "email-code":
            tk.Label(fields, text="邮箱验证码", bg=K.C["card"], fg=K.C["ink2"],
                     font=K.F_BODY).pack(anchor="w")
            code_row = tk.Frame(fields, bg=K.C["card"])
            code_row.pack(fill="x", pady=(2, 6))
            ce = ttk.Entry(code_row, textvariable=var_code, width=18, font=K.F_BODY)
            ce.pack(side="left", fill="x", expand=True)
            sb = tk.Label(code_row, text="发送验证码", bg=P["card2"], fg=K.C["ink2"],
                          font=K.F_SMALL, padx=8, pady=4, cursor="hand2")
            sb.pack(side="left", padx=(8, 0))
            sb.bind("<Button-1>", lambda _e: send_code(sb))
            hold["send"] = sb
            hold["entry"] = ce
        else:
            tk.Label(fields, text="密码", bg=K.C["card"], fg=K.C["ink2"],
                     font=K.F_BODY).pack(anchor="w")
            pe = ttk.Entry(fields, textvariable=var_secret, width=32, show="*",
                           font=K.F_BODY)
            pe.pack(fill="x", pady=(2, 6))
            hold["entry"] = pe
        try:
            e.bind("<Return>", lambda _e: (hold["entry"] or e).focus_set())
            (hold["entry"] or e).bind("<Return>", lambda _e: do_login())
        except Exception:
            pass

    def set_mode(mode: str) -> None:
        state["mode"] = mode
        for key, lb in tabs.items():
            lb.configure(bg=P["accent"] if key == mode else P["card2"],
                         fg=K.C["on_brand"] if key == mode else K.C["ink2"])
        tip.configure(text="")
        build_fields()
        try:
            (hold["entry"] or fields).focus_set()
        except Exception:
            pass

    for key, label in (("id-password", "站内ID密码"), ("email-password", "邮箱密码"),
                       ("email-code", "邮箱验证码")):
        lb = tk.Label(tabrow, text=label, bg=P["card2"], fg=K.C["ink2"],
                      font=K.F_SMALL, padx=10, pady=4, cursor="hand2")
        lb.pack(side="left", padx=(0, 6))
        lb.bind("<Button-1>", lambda _e, k=key: set_mode(k))
        tabs[key] = lb

    tip = tk.Label(pad, text="", bg=K.C["card"], fg=K.C["err"], font=K.F_SMALL,
                   wraplength=300, justify="left")
    tip.grid(row=5, column=0, columnspan=2, sticky="w", pady=(8, 0))

    def send_code(btn) -> None:
        email = var_account.get().strip()
        if "@" not in email:
            tip.configure(text="请先填写邮箱", fg=K.C["err"])
            return
        btn.configure(text="发送中…")

        def work() -> None:
            try:
                res = app.site_send_code(email)
            except Exception as exc:
                res = {"ok": False, "message": str(exc)}

            def done() -> None:
                if res.get("ok"):
                    tip.configure(text="验证码已发送到 %s（10 分钟内有效）" % email,
                                  fg=K.C["ink3"])
                    left = {"n": 60}
                    btn.configure(text="60s")

                    def tick() -> None:
                        left["n"] -= 1
                        try:
                            if left["n"] <= 0:
                                btn.configure(text="重新发送")
                                return
                            btn.configure(text="%ds" % left["n"])
                            dlg.after(1000, tick)
                        except Exception:
                            pass

                    dlg.after(1000, tick)
                else:
                    btn.configure(text="发送验证码")
                    tip.configure(text=str(res.get("message") or "发送失败"), fg=K.C["err"])
            try:
                dlg.after(0, done)
            except Exception:
                pass

        threading.Thread(target=work, daemon=True).start()

    def do_login() -> None:
        account = var_account.get().strip()
        if not account:
            tip.configure(text="请填写邮箱" if state["mode"].startswith("email") else "请填写站内ID / 账号",
                          fg=K.C["err"])
            return
        secret = var_code.get().strip() if state["mode"] == "email-code" else var_secret.get()
        if not secret:
            tip.configure(text="请填写邮箱验证码" if state["mode"] == "email-code" else "请填写密码",
                          fg=K.C["err"])
            return
        tip.configure(text="正在登录…", fg=K.C["ink3"])
        dlg.update_idletasks()

        def work() -> None:
            try:
                res = app.site_login(account, secret, mode=state["mode"])
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}

            def done() -> None:
                if res.get("ok"):
                    dlg.destroy()
                    log("站点登录成功：%s" % (res.get("user") or account), "ok")
                else:
                    tip.configure(text=str(res.get("error") or res.get("message") or "登录失败"),
                                  fg=K.C["err"])
            try:
                dlg.after(0, done)
            except Exception:
                pass

        threading.Thread(target=work, daemon=True).start()

    build_fields()
    row = tk.Frame(pad, bg=K.C["card"])
    row.grid(row=6, column=0, columnspan=2, sticky="e", pady=(16, 0))
    _btn(row, "取消", dlg.destroy, side="right")
    _btn(row, "登录", do_login, accent=True, side="right", padx=(0, 8))
    dlg.bind("<Return>", lambda _e: do_login())
    set_mode("id-password")


class RunPage(Page):
    name = "运行台"
    name_key = "run"
    icon = "◉"

    def build(self) -> None:
        wrap = self.wrap()

        self.s_state, self.s_conn, self.s_pkt, self.s_frame, self.s_out = _stat_row(
            wrap, [("数据获取状态", "未启动", ""), ("站点连接", "未连接", ""),
                   ("已收包", "0", "个"), ("解析帧", "0", "帧"),
                   ("待上报", "0", "条")])

        inner = _action_bar(wrap, fill="x", pady=(16, 0))
        self.btn_start = _btn(inner, "启动数据获取", self._start, accent=True,
                              side="left")
        self.btn_stop = _btn(inner, "停止获取数据", self._stop, side="left", padx=(8, 0))
        _btn(inner, "重新连接站点", self._reconnect, side="left", padx=(18, 0))
        _btn(inner, "登录站点", self._login, side="left", padx=(8, 0))
        self.lbl_who = tk.Label(inner, text="", bg=K.C["card"], fg=K.C["ink3"],
                                font=K.F_SMALL)
        self.lbl_who.pack(side="right")

        def head_right(row):
            _btn(row, "清空", self._clear, kind="ghost", height=26,
                 side="right")

        card = Card(wrap, "运行日志", "实时同步数据端输出", right=head_right)
        card.pack(fill="both", expand=True, pady=(16, 0))
        self.log_view = K.LogView(card.body, height=14)
        self.log_view.pack(fill="both", expand=True)
        self.txt = self.log_view.txt
        self.txt.tag_configure("info", foreground=K.C["ink2"])
        self.txt.tag_configure("ok", foreground=K.C["brand_ink"])
        self.txt.tag_configure("warn", foreground=K.C["warn"])
        self.txt.tag_configure("error", foreground=K.C["err"])
        self.txt.tag_configure("time", foreground=K.C["ink4"])
        self.txt.configure(state="disabled")

    # -- 动作 ---------------------------------------------------------------
    def _start(self) -> None:
        try:
            self.app.capture.start()
            self.log("已请求启动数据获取", "ok")
        except Exception as exc:
            self.log("启动数据获取失败：%s" % exc, "error")

    def _stop(self) -> None:
        try:
            self.app.capture.stop()
            self.log("已停止获取数据", "warn")
        except Exception as exc:
            self.log("停止获取数据失败：%s" % exc, "error")

    def _reconnect(self) -> None:
        try:
            self.app.capture.reconnect_now()
            self.log("正在重新连接站点…", "info")
        except Exception as exc:
            self.log("重连失败：%s" % exc, "error")

    def _clear(self) -> None:
        try:
            self.app.bus.clear()
        except Exception:
            pass
        self.txt.configure(state="normal")
        self.txt.delete("1.0", "end")
        self.txt.configure(state="disabled")

    def _login(self) -> None:
        login_dialog(self)
    # -- 整包更新：下载安装程序 -------------------------------------------
    def _paint_prog(self, pct: int, got: float = 0, total: float = 0) -> None:
        try:
            self.upd_bar.place_configure(relwidth=max(0.0, min(1.0, pct / 100.0)))
            if total:
                self.lbl_prog.configure(text="%.1f / %.1f MB · %d%%"
                                        % (got / 1048576.0, total / 1048576.0, pct))
            else:
                self.lbl_prog.configure(text="%d%%" % pct)
        except Exception:
            pass

    def _install(self) -> None:
        app = self._pending_app
        if not isinstance(app, dict):
            return
        mb = float(app.get("size") or 0) / 1048576.0
        if not messagebox.askokcancel(
                "安装新版本",
                "将下载 %.1f MB 安装程序（v%s），下载完成后自动打开安装向导，"
                "安装过程会关闭数据端。继续吗？" % (mb, str(app.get("versionName") or "")),
                parent=self.win.root):
            return
        self.btn_install.configure(state="disabled")
        self.lbl_upd.configure(text="正在下载安装程序…", fg=K.C["ink3"])
        self._paint_prog(0, 0, float(app.get("size") or 0))

        def prog(pct: int, got: float, total: float) -> None:
            try:
                self.after(0, lambda: self._paint_prog(pct, got, total))
            except Exception:
                pass

        def work() -> None:
            try:
                res = self.app.installer_download(app, prog)
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}

            def done() -> None:
                if not res.get("ok"):
                    self.lbl_upd.configure(text="下载失败：%s" % str(res.get("error") or ""),
                                           fg=K.C["err"])
                    self.btn_install.configure(state="normal")
                    return
                self._paint_prog(100, 0, 0)
                self.lbl_upd.configure(text="下载完成，正在打开安装向导…", fg=K.C["brand_ink"])
                r2 = self.app.installer_launch(str(res.get("path") or ""))
                if not r2.get("ok"):
                    self.lbl_upd.configure(text="无法启动安装程序：%s" % str(r2.get("error") or ""),
                                           fg=K.C["err"])
                    self.btn_install.configure(state="normal")
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    # -- 刷新 ---------------------------------------------------------------
    def refresh(self) -> None:
        st = self.win.state or {}
        cap = st.get("capture") or {}
        cfg = st.get("config") or {}
        ls = st.get("localStore") or {}
        running = bool(cap.get("running"))
        conn = bool(cap.get("connected"))
        self.s_state.set("获取数据中" if running else "未启动",
                         K.C["ok"] if running else "")
        self.s_conn.set("已连接" if conn else "未连接",
                        K.C["ok"] if conn else K.C["err"])
        stats = cap.get("stats") or {}
        self.s_pkt.set(stats.get("packets", 0))
        self.s_frame.set(stats.get("frames", 0))
        self.s_out.set(ls.get("pending", 0),
                       K.C["warn"] if int(ls.get("pending") or 0) else "")
        user = str(cfg.get("siteUser") or "")
        self.lbl_who.configure(text=("已登录：%s" % user) if user else "未登录站点")
        if cap.get("lastError"):
            self.s_conn.set(str(cap["lastError"])[:28], K.C["err"])


class SitePage(Page):
    name = "站点与更新"
    name_key = "site"
    icon = "⇅"

    def build(self) -> None:
        wrap = self.wrap()

        # ---- 连接 ----
        c1 = Card(wrap, "站点连接", "已获取数据实时上报到该站点所属同盟")
        c1.pack(fill="x")
        r1 = tk.Frame(c1.body, bg=K.C["card"])
        r1.pack(fill="x")
        tk.Label(r1, text="地址", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_ws = tk.StringVar(value=str(self.app.cfg.get("ws_url") or ""))
        self.ent_ws = ttk.Entry(r1, textvariable=self.var_ws, font=K.F_BODY)
        self.ent_ws.pack(side="left", fill="x", expand=True, padx=(12, 10))
        self.ent_ws.bind("<Return>", lambda _e: self._save_ws())
        _btn(r1, "保存并重连", self._save_ws, accent=True, side="left")

        r2 = tk.Frame(c1.body, bg=K.C["card"])
        r2.pack(fill="x", pady=(12, 0))
        _btn(r2, "测试连接", self._probe, side="left")
        _btn(r2, "打开网站", self._open_site, side="left", padx=(8, 0))
        _btn(r2, "立即重连", self._reconnect, kind="ghost", side="left",
             padx=(8, 0))
        self.lbl_probe = tk.Label(r2, text="", bg=K.C["card"], fg=K.C["ink3"],
                                  font=K.F_SMALL)
        self.lbl_probe.pack(side="left", padx=(14, 0))

        # ---- 账号 ----
        c2 = Card(wrap, "账号", "登录后站点才会接收数据")
        c2.pack(fill="x", pady=(16, 0))
        r3 = tk.Frame(c2.body, bg=K.C["card"])
        r3.pack(fill="x")
        self.lbl_acct = tk.Label(r3, text="未登录", bg=K.C["card"],
                                 fg=K.C["ink2"], font=K.F_BODY)
        self.lbl_acct.pack(side="left")
        _btn(r3, "登录站点", self._login, accent=True, side="left", padx=(16, 0))
        _btn(r3, "退出登录", self._logout, kind="ghost", side="left", padx=(8, 0))

        # ---- 版本与更新 ----
        c3 = Card(wrap, "版本与更新", "从站点拉取解析逻辑的最新文件")
        c3.pack(fill="x", pady=(16, 0))
        r4 = tk.Frame(c3.body, bg=K.C["card"])
        r4.pack(fill="x")
        self.lbl_ver = tk.Label(r4, text="当前版本 —", bg=K.C["card"],
                                fg=K.C["ink2"], font=K.F_BODY)
        self.lbl_ver.pack(side="left")
        _btn(r4, "立即更新", self._apply, side="left", padx=(16, 0))
        self.btn_apply = r4.winfo_children()[-1]
        self.btn_apply.configure(state="disabled")
        _btn(r4, "检查更新", self._check, accent=True, side="left", padx=(8, 0))
        self.lbl_upd = tk.Label(c3.body, text="", bg=K.C["card"], fg=K.C["ink3"],
                                font=K.F_SMALL)
        self.lbl_upd.pack(anchor="w", pady=(10, 0))

        # 整包更新（原生层改动只能重装）：进度条 + 下载安装按钮
        self.upd_track = tk.Frame(c3.body, bg=K.C["line"], height=8)
        self.upd_track.pack(fill="x", pady=(8, 0))
        self.upd_track.pack_propagate(False)
        self.upd_bar = tk.Frame(self.upd_track, bg=K.C["brand"], height=8)
        self.upd_bar.place(x=0, y=0, relheight=1.0, relwidth=0.0)
        r5 = tk.Frame(c3.body, bg=K.C["card"])
        r5.pack(fill="x", pady=(8, 0))
        self.lbl_prog = tk.Label(r5, text="", bg=K.C["card"], fg=K.C["ink3"],
                                 font=K.F_SMALL)
        self.lbl_prog.pack(side="left")
        _btn(r5, "下载并安装新版本", self._install, accent=True, side="right")
        self.btn_install = r5.winfo_children()[-1]
        self.btn_install.configure(state="disabled")
        self._pending_app: Optional[Dict[str, Any]] = None

        # ---- 自定义入口 ----
        c4 = Card(wrap, "功能入口", "勾选你要用的入口，取消的不在左侧显示")
        c4.pack(fill="x")
        r4 = tk.Frame(c4.body, bg=K.C["card"])
        r4.pack(fill="x")
        _btn(r4, "✓ 自定义入口", self._open_entries, side="left")
        tk.Label(r4, text="运行台始终保留 · 本机生效", bg=K.C["card"],
                 fg=K.C["ink3"], font=K.F_SMALL).pack(side="left", padx=(10, 0))

    def _open_entries(self) -> None:
        try:
            from . import entry_prefs as EP
            d = EP.EntryDialog(self.winfo_toplevel(), self.app.cfg)
            if d.show():
                win = getattr(self.app, "ui_window", None)
                if win and hasattr(win, "refresh_nav"):
                    win.refresh_nav()
        except Exception:
            pass

    # -- 动作 ---------------------------------------------------------------
    def _save_ws(self) -> None:
        url = self.var_ws.get().strip()
        if not url:
            self.log("站点地址不能为空", "warn")
            return
        try:
            self.app.set_ws(url)
            self.log("站点地址已保存，正在重连：%s" % url, "ok")
        except Exception as exc:
            self.log("保存失败：%s" % exc, "error")

    def _probe(self) -> None:
        self.lbl_probe.configure(text="正在测试…", fg=K.C["ink3"])

        def work() -> None:
            try:
                res = self.app.site_probe()
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
            text = res.get("message") or res.get("error") or (
                "连接正常" if res.get("ok") else "连接失败")

            def done() -> None:
                self.lbl_probe.configure(text=str(text)[:60],
                                         fg=K.C["brand_ink"] if res.get("ok") else K.C["err"])
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def _open_site(self) -> None:
        import webbrowser
        url = str(self.app.cfg.get("ws_url") or "")
        url = url.replace("ws://", "http://").replace("wss://", "https://")
        try:
            webbrowser.open(url)
            self.log("已打开网站：%s" % url)
        except Exception as exc:
            self.log("打开网站失败：%s" % exc, "error")

    def _reconnect(self) -> None:
        try:
            self.app.capture.reconnect_now()
            self.log("正在重新连接站点…")
        except Exception as exc:
            self.log("重连失败：%s" % exc, "error")

    def _login(self) -> None:
        login_dialog(self)

    def _logout(self) -> None:
        if not messagebox.askokcancel("退出登录", "退出后数据端将无法上报数据，确定吗？",
                                      parent=self.win.root):
            return
        try:
            import auth_token
            self.app.cfg["api_token"] = ""
            self.app.cfg["site_user"] = ""
            import client_app
            client_app.save_config(self.app.cfg)
            auth_token.set_token("")   # 【2026-11-28】session.json 里的 token 一并清掉
            auth_token.reload()
            self.app.capture.reconnect_now()
            self.log("已退出站点登录", "warn")
        except Exception as exc:
            self.log("退出登录失败：%s" % exc, "error")

    def _check(self) -> None:
        self.lbl_upd.configure(text="正在检查…", fg=K.C["ink3"])

        def work() -> None:
            try:
                res = self.app.update_check()
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
            changed = res.get("changed") or []

            def done() -> None:
                if not res.get("ok"):
                    self.lbl_upd.configure(text=str(res.get("error") or "检查失败"),
                                           fg=K.C["err"])
                    return
                # 整包更新优先：装了新版安装包才谈得上用新功能
                app = res.get("app") or None
                self._pending_app = app if isinstance(app, dict) else None
                need_app = bool(isinstance(app, dict)
                                and _ver_gt(str(app.get("versionName") or ""), CLIENT_VERSION))
                try:
                    self.btn_apply.configure(state="normal" if changed else "disabled")
                except Exception:
                    pass
                try:
                    self.btn_install.configure(state="normal" if need_app else "disabled")
                except Exception:
                    pass
                if need_app:
                    mb = float(app.get("size") or 0) / 1048576.0
                    self.lbl_upd.configure(
                        text="有新版本安装程序 v%s（%.1f MB），点右侧按钮下载安装"
                             % (str(app.get("versionName") or ""), mb),
                        fg=K.C["brand_ink"])
                else:
                    self.lbl_upd.configure(text=str(res.get("hint") or ""),
                                           fg=K.C["brand_ink"] if changed else K.C["ink3"])
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def _apply(self) -> None:
        if not messagebox.askokcancel(
                "立即更新", "会替换程序文件并自动重启数据端，确定吗？",
                parent=self.win.root):
            return
        self.lbl_upd.configure(text="正在更新…", fg=K.C["ink3"])

        def work() -> None:
            try:
                res = self.app.update_apply()
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
            text = res.get("hint") or res.get("error") or "更新完成"

            def done() -> None:
                self.lbl_upd.configure(text=str(text)[:80],
                                       fg=K.C["brand_ink"] if res.get("ok") else K.C["err"])
                self.log(str(text), "ok" if res.get("ok") else "error")
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    # -- 刷新 ---------------------------------------------------------------
    def refresh(self) -> None:
        st = self.win.state or {}
        cfg = st.get("config") or {}
        # 输入框正在编辑时不要抢内容
        try:
            focused = self.win.root.focus_get() is self.ent_ws
        except Exception:
            focused = False
        url = str(cfg.get("wsUrl") or "")
        if url and not focused and url != self.var_ws.get():
            self.var_ws.set(url)
        user = str(cfg.get("siteUser") or "")
        ok = bool(cfg.get("tokenSet"))
        self.lbl_acct.configure(
            text=("已登录：%s" % user) if (ok and user) else
                 ("凭证已就绪" if ok else "未登录 · 站点会拒绝上报"),
            fg=K.C["brand_ink"] if ok else K.C["err"])
        ver = str(getattr(self.app, "version", "") or "")
        self.lbl_ver.configure(text="当前版本 %s" % (("v" + ver) if ver else "—"))


class LocalPage(Page):
    name = "本地数据"
    name_key = "local"
    icon = "▤"

    def build(self) -> None:
        wrap = self.wrap()
        cards = _stat_row(wrap, [("战报", "0", "条"), ("成员", "0", "人"),
                                 ("待上报", "0", "条"), ("已上报", "0", "条"),
                                 ("本地库", "0 MB", "")])
        self.boxes = dict(zip(("battle", "member", "pending", "synced", "size"),
                              cards))

        inner = _action_bar(wrap, fill="x", pady=(16, 0))
        _btn(inner, "立即上报", self._upload, accent=True, side="left")
        _btn(inner, "刷新", self.refresh, side="left", padx=(8, 0))
        _btn(inner, "打开目录", self._open_dir, kind="ghost", side="left",
             padx=(16, 0))
        _btn(inner, "选择目录", self._pick_dir, kind="ghost", side="left",
             padx=(4, 0))
        self.lbl_path = tk.Label(inner, text="", bg=K.C["card"], fg=K.C["ink3"],
                                 font=K.F_TINY)
        self.lbl_path.pack(side="right")

        # ---- 本地库设置 ----
        cfg = dict((self.win.state or {}).get("config") or {})
        ls = dict(self.app.cfg.get("local_store") or {})
        c = Card(wrap, "本地库设置", "战报全量存本机，未送达的部分自动补传")
        c.pack(fill="x", pady=(16, 0))

        ra = tk.Frame(c.body, bg=K.C["card"])
        ra.pack(fill="x")
        tk.Label(ra, text="存储目录", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_dir = tk.StringVar(value=str(ls.get("dir") or ""))
        ttk.Entry(ra, textvariable=self.var_dir, font=K.F_BODY).pack(
            side="left", fill="x", expand=True, padx=(10, 10))
        _btn(ra, "选择目录", self._pick_dir, side="left")
        _btn(ra, "打开目录", self._open_dir, kind="ghost", side="left", padx=(8, 0))

        rb = tk.Frame(c.body, bg=K.C["card"])
        rb.pack(fill="x", pady=(12, 0))
        tk.Label(rb, text="库文件名", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_file = tk.StringVar(value=str(ls.get("file") or "capture_local.sqlite"))
        ttk.Entry(rb, textvariable=self.var_file, width=22,
                  font=K.F_BODY).pack(side="left", padx=(8, 16))
        tk.Label(rb, text="保留天数", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_keep = tk.StringVar(value=str(ls.get("raw_retention_days") or 0))
        ttk.Entry(rb, textvariable=self.var_keep, width=5,
                  font=K.F_BODY).pack(side="left", padx=(8, 16))
        tk.Label(rb, text="读取来源", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_src = tk.StringVar()
        self.cb_src = ttk.Combobox(rb, textvariable=self.var_src, width=12,
                                   state="readonly", font=K.F_BODY,
                                   values=["本机库", "指定库文件", "站点库"])
        self.cb_src.pack(side="left", padx=(8, 16))
        self.var_src.set({"local": "本机库", "file": "指定库文件",
                          "cloud": "站点库"}.get(str(ls.get("read_source") or "local"),
                                               "本机库"))
        self.chk_up = K.Check(rb, "自动补传", bool(ls.get("upload_enabled", True)),
                              None, font=K.F_BODY)
        self.chk_up.pack(side="left")
        self.var_gap = tk.StringVar(value=str(ls.get("upload_interval") or 15))
        ttk.Entry(rb, textvariable=self.var_gap, width=4,
                  font=K.F_BODY).pack(side="left", padx=(8, 4))
        tk.Label(rb, text="秒", bg=K.C["card"], fg=K.C["ink3"],
                 font=K.F_SMALL).pack(side="left")

        rc = tk.Frame(c.body, bg=K.C["card"])
        rc.pack(fill="x", pady=(12, 0))
        _btn(rc, "保存设置", self._save_settings, accent=True, side="left")
        _btn(rc, "导出本地库", self._export, side="left", padx=(8, 0))
        _btn(rc, "清空本地库", self._clear, kind="danger", side="left", padx=(8, 0))
        self.lbl_note = tk.Label(rc, text="", bg=K.C["card"], fg=K.C["ink3"],
                                 font=K.F_SMALL)
        self.lbl_note.pack(side="left", padx=(14, 0))

        card = Card(wrap, "待上报队列", "本地库排队中、尚未送达站点的记录")
        card.pack(fill="both", expand=True, pady=(16, 0))
        self.table = K.Table(card.body, [
            ("table", "表", 220, "w"), ("seq", "序号", 90, "w"),
            ("state", "状态", 100, "w"), ("key", "去重键", 360, "w"),
        ], height=9, export=True, export_name="待上报队列")
        self.table.pack(fill="both", expand=True)

    def _upload(self) -> None:
        try:
            res = self.app.local_store_upload_now()
            self.log("立即上报：%s" % (res.get("message") or res.get("error") or res),
                     "ok" if res.get("ok") else "warn")
        except Exception as exc:
            self.log("上报失败：%s" % exc, "error")
        self.refresh()

    def _open_dir(self) -> None:
        try:
            self.app.local_store_open_dir()
        except Exception as exc:
            self.log("打开目录失败：%s" % exc, "error")

    def _pick_dir(self) -> None:
        try:
            res = self.app.local_store_pick_dir()
            if res.get("ok"):
                self.refresh()
        except Exception as exc:
            self.log("选择目录失败：%s" % exc, "error")

    def _save_settings(self) -> None:
        src = {"本机库": "local", "指定库文件": "file", "站点库": "cloud"}.get(
            self.var_src.get() or "本机库", "local")
        body = {
            "dir": self.var_dir.get().strip(),
            "file": self.var_file.get().strip() or "capture_local.sqlite",
            "raw_retention_days": self.var_keep.get().strip() or 0,
            "read_source": src,
            "upload_enabled": bool(self.chk_up.get()),
            "upload_interval": self.var_gap.get().strip() or 15,
        }
        try:
            res = self.app.local_store_config(body)
            ok = bool(res.get("ok", True))
            self.lbl_note.configure(
                text=str(res.get("message") or ("已保存" if ok else "保存失败"))[:60],
                fg=K.C["brand_ink"] if ok else K.C["err"])
            self.log("本地库设置：%s" % (res.get("message") or "已保存"),
                     "ok" if ok else "error")
        except Exception as exc:
            self.lbl_note.configure(text="保存失败：%s" % exc, fg=K.C["err"])
        self.refresh()

    def _export(self) -> None:
        try:
            res = self.app.local_store_export({"path": self.var_dir.get().strip()})
            text = res.get("path") or res.get("message") or res.get("error") or ""
            self.lbl_note.configure(text=str(text)[:60],
                                    fg=K.C["brand_ink"] if res.get("ok") else K.C["err"])
            self.log("导出本地库：%s" % text, "ok" if res.get("ok") else "error")
        except Exception as exc:
            self.lbl_note.configure(text="导出失败：%s" % exc, fg=K.C["err"])

    def _clear(self) -> None:
        if not messagebox.askokcancel(
                "清空本地库",
                "会删除本机已存的全部战报和待上报队列（站点上已入库的不受影响），确定吗？",
                parent=self.win.root):
            return
        try:
            res = self.app.local_store_clear({"confirm": True})
            self.lbl_note.configure(
                text=str(res.get("message") or ("已清空" if res.get("ok") else "清空失败"))[:60],
                fg=K.C["brand_ink"] if res.get("ok") else K.C["err"])
            self.log("清空本地库：%s" % (res.get("message") or ""),
                     "ok" if res.get("ok") else "error")
        except Exception as exc:
            self.lbl_note.configure(text="清空失败：%s" % exc, fg=K.C["err"])
        self.refresh()

    def refresh(self) -> None:
        st = self.win.state or {}
        ls = st.get("localStore") or {}
        counts = ls.get("counts") or {}
        battle = counts.get("battle_report") or counts.get("battles") or 0
        member = counts.get("alliance_member") or counts.get("members") or 0
        total = sum(int(v or 0) for v in counts.values())
        pending = int(ls.get("pending") or 0)
        self.boxes["battle"].set(battle)
        self.boxes["member"].set(member)
        self.boxes["pending"].set(pending, K.C["warn"] if pending else "")
        self.boxes["synced"].set(max(0, total - pending))
        size = int(ls.get("fileSize") or 0)
        self.boxes["size"].set("%.1f MB" % (size / 1048576.0) if size else "0 MB")
        self.lbl_path.configure(text=str(ls.get("writePath") or ls.get("dir") or ""))
        try:
            rows = self.app.local_store_pending({"limit": 60}).get("rows") or []
            items = [{
                "table": r.get("table") or "",
                "seq": r.get("clientSeq") if r.get("clientSeq") is not None else "",
                "state": r.get("state") or "",
                "key": str(r.get("dedupKey") or "")[:60],
            } for r in rows]
            if not rows and pending:
                # 队列里有数据但都在退避窗口里（retry_at 未到），不是丢了
                items = [{"table": "（%d 条等待重试）" % pending, "seq": "",
                          "state": "pending",
                          "key": "等上一条失败重试后自动出现"}]
            self.table.set_rows(items)
        except Exception:
            pass


class ScreenPage(Page):
    name = "识别与窗口"
    name_key = "screen"
    icon = "◫"

    def build(self) -> None:
        wrap = self.wrap()

        # ---- 屏幕识别 ----
        c1 = Card(wrap, "屏幕识别", "从游戏画面读取战报与队伍")
        c1.pack(fill="x")
        top = tk.Frame(c1.body, bg=K.C["card"])
        top.pack(fill="x")
        self.lbl_screen = tk.Label(top, text="未启动", bg=K.C["card"],
                                   fg=K.C["ink"], font=(K.FONT, 11, "bold"))
        self.lbl_screen.pack(side="left")
        _btn(top, "选择区域", self._pick, side="right")
        _btn(top, "停止识别", self._stop, side="right", padx=(0, 8))
        _btn(top, "开始识别", self._start, accent=True, side="right", padx=(0, 8))
        self.lbl_target = tk.Label(c1.body, text="", bg=K.C["card"],
                                   fg=K.C["ink3"], font=K.F_SMALL)
        self.lbl_target.pack(anchor="w", pady=(10, 0))

        # ---- 侧边浮窗 ----
        c2 = Card(wrap, "游戏侧边浮窗", "在游戏窗口旁显示战报 / 交换比 / 指挥指令")
        c2.pack(fill="x", pady=(16, 0))
        self.chk_overlay = K.Check(c2.body, "启用侧边浮窗", True,
                                   self._toggle_overlay, font=K.F_BODY)
        self.chk_overlay.pack(anchor="w")
        rowi = tk.Frame(c2.body, bg=K.C["card"])
        rowi.pack(anchor="w", pady=(10, 0))
        rowj = tk.Frame(c2.body, bg=K.C["card"])
        rowj.pack(anchor="w", pady=(6, 0))
        self.items = {}
        live = list((self.app.cfg.get("overlay_items") or []))
        for i, (key, label) in enumerate(OVERLAY_LABELS):
            chk = K.Check(rowi if i < 4 else rowj, label, key in live,
                          self._save_overlay, font=K.F_BODY)
            chk.pack(side="left", padx=(0, 16))
            self.items[key] = chk
        rowk = tk.Frame(c2.body, bg=K.C["card"])
        rowk.pack(anchor="w", pady=(10, 0))
        tk.Label(rowk, text="交换比范围", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_SMALL).pack(side="left")
        self.var_range = tk.StringVar()
        self.cb_range = ttk.Combobox(rowk, textvariable=self.var_range, width=8,
                                     state="readonly", font=K.F_SMALL,
                                     values=["hour", "day", "week", "season"])
        self.cb_range.pack(side="left", padx=(8, 0))
        self.cb_range.bind("<<ComboboxSelected>>", lambda _e: self._save_overlay())

        # ---- 识别服务 / 目标窗口 ----
        c3 = Card(wrap, "识别服务 / 目标窗口")
        c3.pack(fill="both", expand=True, pady=(16, 0))
        ro = tk.Frame(c3.body, bg=K.C["card"])
        ro.pack(fill="x")
        self.lbl_ocr = tk.Label(ro, text="识别服务：读取中…", bg=K.C["card"],
                                fg=K.C["ink3"], font=K.F_SMALL)
        self.lbl_ocr.pack(side="left")
        _btn(ro, "一键安装识别服务", self._install_ocr, side="right")
        _btn(ro, "识别一次", self._shot, side="right", padx=(0, 8))

        row = tk.Frame(c3.body, bg=K.C["card"])
        row.pack(fill="x", pady=(12, 0))
        tk.Label(row, text="目标窗口", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.cb_win = ttk.Combobox(row, width=34, state="readonly",
                                   font=K.F_BODY)
        self.cb_win.pack(side="left", padx=(10, 8))
        self.cb_win.bind("<<ComboboxSelected>>", lambda _e: self._pick_window())
        _btn(row, "刷新", self._load_windows, kind="ghost", height=28, side="left")
        _btn(row, "整屏", self._full_screen, kind="ghost", height=28,
             side="left", padx=(6, 0))

        row2 = tk.Frame(c3.body, bg=K.C["card"])
        row2.pack(fill="x", pady=(12, 0))
        tk.Label(row2, text="拉取间隔", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_poll = tk.StringVar()
        ttk.Entry(row2, textvariable=self.var_poll, width=6,
                  font=K.F_BODY).pack(side="left", padx=(8, 4))
        tk.Label(row2, text="ms", bg=K.C["card"], fg=K.C["ink3"],
                 font=K.F_SMALL).pack(side="left")
        _btn(row2, "保存间隔", self._save_poll, side="left", padx=(10, 0))
        self.lbl_shot = tk.Label(row2, text="", bg=K.C["card"], fg=K.C["ink3"],
                                 font=K.F_SMALL)
        self.lbl_shot.pack(side="left", padx=(14, 0))

    def _pick(self) -> None:
        try:
            res = self.app.pick_screen_region()
            self.log("已选择识别区域：%s" % (res.get("region") or res.get("error") or ""),
                     "ok")
        except Exception as exc:
            self.log("选择区域失败：%s" % exc, "error")
        self.refresh()

    def _start(self) -> None:
        try:
            res = self.app.screen.start()
            if res.get("ok"):
                self.app.autostart_overlay()
            self.log("屏幕识别：%s" % ("已启动" if res.get("ok") else res.get("error")),
                     "ok" if res.get("ok") else "warn")
        except Exception as exc:
            self.log("启动识别失败：%s" % exc, "error")
        self.refresh()

    def _stop(self) -> None:
        try:
            self.app.screen.stop()
            self.app.processes.stop("侧边浮窗")
            self.log("屏幕识别已停止", "warn")
        except Exception as exc:
            self.log("停止识别失败：%s" % exc, "error")
        self.refresh()

    def _toggle_overlay(self) -> None:
        try:
            self.app.set_screen_config({"overlay": bool(self.chk_overlay.get())})
        except Exception:
            pass

    def _save_overlay(self) -> None:
        items = [k for k, v in self.items.items() if v.get()]
        body = {"items": items}
        rng = self.var_range.get()
        if rng:
            body["exchangeRange"] = rng
        try:
            self.app.set_overlay_config(body)
            self.log("浮窗展示项已保存：%d 项" % len(items), "ok")
        except Exception as exc:
            self.log("保存浮窗展示项失败：%s" % exc, "error")

    def _pick_window(self) -> None:
        wins = getattr(self, "_wins", []) or []
        idx = self.cb_win.current()
        if not (0 <= idx < len(wins)):
            return
        w = wins[idx]
        try:
            res = self.app.set_screen_window({"title": w.get("title") or "",
                                              "process": w.get("process") or ""})
            self.log(res.get("message") or "已切换识别窗口",
                     "ok" if res.get("ok") else "warn")
        except Exception as exc:
            self.log("切换识别窗口失败：%s" % exc, "error")
        self.refresh()

    def _full_screen(self) -> None:
        try:
            res = self.app.set_screen_config({"target": "full"})
            self.log(res.get("message") or "已切回整屏", "ok")
        except Exception as exc:
            self.log("切回整屏失败：%s" % exc, "error")
        self.refresh()

    def _save_poll(self) -> None:
        try:
            ms = int(self.var_poll.get().strip() or 1200)
        except ValueError:
            self.log("间隔要填数字（毫秒）", "warn")
            return
        try:
            res = self.app.set_screen_config({"pollMs": ms})
            self.log(res.get("message") or "识别间隔已保存", "ok")
        except Exception as exc:
            self.log("保存间隔失败：%s" % exc, "error")
        self.refresh()

    def _shot(self) -> None:
        self.lbl_shot.configure(text="正在识别…", fg=K.C["ink3"])

        def work() -> None:
            try:
                res = self.app.screen.capture_once()
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
            text = ("识别完成 · 页面 %s" % res.get("page")) if res.get("ok") else \
                   str(res.get("error") or "识别失败")

            def done() -> None:
                self.lbl_shot.configure(text=text[:60],
                                        fg=K.C["brand_ink"] if res.get("ok") else K.C["err"])
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def _install_ocr(self) -> None:
        if not messagebox.askokcancel(
                "安装识别服务", "会安装随包分发的独立识别服务（约需数十秒），确定吗？",
                parent=self.win.root):
            return
        self.lbl_ocr.configure(text="识别服务：正在安装…", fg=K.C["ink3"])

        def work() -> None:
            try:
                res = self.app.install_ocr_service()
            except Exception as exc:
                res = {"ok": False, "message": str(exc)}
            text = str(res.get("message") or ("已安装" if res.get("ok") else "安装失败"))

            def done() -> None:
                self.lbl_ocr.configure(text="识别服务：" + text[:50],
                                       fg=K.C["brand_ink"] if res.get("ok") else K.C["err"])
                self.log(text, "ok" if res.get("ok") else "error")
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def _load_windows(self) -> None:
        try:
            wins = screen_target_list()
            self._wins = wins
            self.cb_win["values"] = [w.get("title") or w.get("label") or "?"
                                     for w in wins] or ["（没有找到游戏窗口）"]
            saved = str(((self.app.cfg.get("screen_window") or {}).get("title")) or "")
            idx = 0
            for i, w in enumerate(wins):
                if saved and (w.get("title") or "") == saved:
                    idx = i
                    break
            if wins:
                self.cb_win.current(idx)
        except Exception as exc:
            self.log("刷新窗口失败：%s" % exc, "error")

    def refresh(self) -> None:
        st = self.win.state or {}
        scr = st.get("screen") or {}
        cfg = st.get("config") or {}
        run = bool(scr.get("running"))
        self.lbl_screen.configure(
            text="识别中 · 已处理 %s 帧" % scr.get("frames", 0) if run else "未启动",
            fg=K.C["brand_ink"] if run else K.C["ink"])
        target = scr.get("target") or {}
        self.lbl_target.configure(text="当前区域：%s · 轮询 %s ms · 事件 %s / 失败 %s" % (
            target.get("label") or cfg.get("screenTarget") or "整屏",
            cfg.get("screenPollMs") or 1200,
            scr.get("events", 0), scr.get("errors", 0)))
        vis = st.get("vision") or {}
        state = "在线" if vis.get("online") else (vis.get("status") or "未安装")
        self.lbl_ocr.configure(text="识别服务：%s%s" % (
            state, (" · " + str(vis["version"])) if vis.get("version") else ""),
            fg=K.C["brand_ink"] if vis.get("online") else K.C["ink3"])
        if not self.var_poll.get():
            self.var_poll.set(str(cfg.get("screenPollMs") or 1200))
        if not self.var_range.get():
            self.var_range.set(str(cfg.get("overlayExchangeRange") or "day"))
        if not getattr(self, "_win_loaded", False):
            self._win_loaded = True
            self._load_windows()


class TeamsPage(Page):
    name = "队伍查询"
    name_key = "teams"
    icon = "◎"

    def build(self) -> None:
        wrap = self.wrap()

        top = K.Panel(wrap, radius=14, pad=14)
        top.pack(fill="x")
        inner = tk.Frame(top.body, bg=K.C["card"])
        inner.pack(fill="x", padx=2, pady=(0, 1))
        tk.Label(inner, text="同盟号", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_code = tk.StringVar(
            value=str(self.app.cfg.get("public_team_code") or ""))
        ent = ttk.Entry(inner, textvariable=self.var_code, width=16,
                        font=K.F_BODY)
        ent.pack(side="left", padx=(10, 10))
        ent.bind("<Return>", lambda _e: self._query())
        _btn(inner, "查敌方队伍", self._query, accent=True, side="left")
        _btn(inner, "拉取最新", self._pull, side="left", padx=(8, 0))
        _btn(inner, "用此号入盟", self._join, kind="ghost", side="left", padx=(8, 0))
        self.lbl_state = tk.Label(inner, text="", bg=K.C["card"], fg=K.C["ink3"],
                                  font=K.F_SMALL)
        self.lbl_state.pack(side="right")

        push = tk.Frame(top.body, bg=K.C["card"])
        push.pack(fill="x", pady=(10, 2))
        tk.Label(push, text="点地队伍推送", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        value = str(self.app.cfg.get("land_push_mode") or "off")
        self.var_land_push = tk.StringVar(
            value=LAND_PUSH_LABELS.get(value, LAND_PUSH_LABELS["off"]))
        cb = ttk.Combobox(push, textvariable=self.var_land_push,
                          values=list(LAND_PUSH_LABELS.values()),
                          state="readonly", width=10)
        cb.pack(side="left", padx=(10, 0))
        cb.bind("<<ComboboxSelected>>", self._on_land_push)
        tk.Label(push, text="点地后查询该坐标队伍并展示（本机显示）",
                 bg=K.C["card"], fg=K.C["ink3"], font=K.F_SMALL).pack(side="left", padx=(10, 0))

        push2 = tk.Frame(top.body, bg=K.C["card"])
        push2.pack(fill="x", pady=(4, 2))
        tk.Label(push2, text="悬浮窗形态", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_land_disp = tk.StringVar(
            value=LAND_DISPLAY_LABELS.get(
                str(self.app.cfg.get("land_push_display") or "auto"),
                LAND_DISPLAY_LABELS["auto"]))
        cbd = ttk.Combobox(push2, textvariable=self.var_land_disp,
                           values=list(LAND_DISPLAY_LABELS.values()),
                           state="readonly", width=10)
        cbd.pack(side="left", padx=(10, 0))
        cbd.bind("<<ComboboxSelected>>", self._on_land_display)
        tk.Label(push2, text="按需弹出约 30 秒收起；持续显示常驻、可拖动可拉大小（仅悬浮窗生效）",
                 bg=K.C["card"], fg=K.C["ink3"], font=K.F_SMALL).pack(side="left", padx=(10, 0))

        card = Card(wrap, "敌方队伍", "已加入同盟可直接查（同盟号留空）；未登录时填同盟号")
        card.pack(fill="both", expand=True, pady=(16, 0))
        self.table = K.Table(card.body, [
            ("role", "玩家", 220, "w"), ("alliance", "所属同盟", 260, "w"),
            ("count", "队伍数", 100, "w"),
        ], height=9, export=True, export_name="敌方队伍")
        self.table.pack(fill="both", expand=True)

    def _on_land_push(self, _event: Any = None) -> None:
        label = str(self.var_land_push.get() or "关闭")
        self.app.cfg["land_push_mode"] = LAND_PUSH_MODES.get(label, "off")
        try:
            from client_app import save_config
            save_config(self.app.cfg)
        except Exception:
            pass
        self.log("点地队伍推送：" + label, "ok")

    def _on_land_display(self, _event: Any = None) -> None:
        label = str(self.var_land_disp.get() or "按需弹出")
        self.app.cfg["land_push_display"] = LAND_DISPLAY_MODES.get(label, "auto")
        try:
            from client_app import save_config
            save_config(self.app.cfg)
        except Exception:
            pass
        self.log("悬浮窗形态：" + label, "ok")

    # -- 展示 ---------------------------------------------------------------
    def refresh(self) -> None:
        """进入本页时：同盟号空着就先读自己绑定的同盟号并直接查一次。
        已登录且已加入同盟的账号不该再让用户抄同盟号（2026-11-24）。"""
        if getattr(self, "_auto_done", False):
            return
        self._auto_done = True

        def work() -> None:
            own = ""
            try:
                res = self._call("/api/platform/client/features")
                data = res.get("data") if isinstance(res, dict) else None
                own = str((data or {}).get("alliancePublicId") or "").strip().upper()
            except Exception:
                own = ""

            def done() -> None:
                cur = str(self.var_code.get() or "").strip().upper()
                # 本盟同盟号以站点为准：空着、或还是老格式 STZB-xxxxxx（2026-11-24 换号）
                # 都直接换成新号；用户手填的别盟号码不动。
                if own and (not cur or (cur != own and cur.startswith("STZB-"))):
                    self.var_code.set(own)
                    cur = own
                    try:
                        from client_app import save_config
                        self.app.cfg["public_team_code"] = own
                        save_config(self.app.cfg)
                    except Exception:
                        pass
                    self.lbl_state.configure(
                        text="已按你绑定的同盟自动查询（同盟号可留空）", fg=K.C["ink3"])
                if cur:
                    self._query()
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    # -- 动作 ---------------------------------------------------------------
    def _norm(self) -> str:
        # 同盟号格式：区号-四位字母（X6795-LTSC）；容忍小写、全角横线、漏写横线
        code = str(self.var_code.get() or "").strip().upper()
        for _a in ("\uFF0D", "\u2014", "\u2013", "_"):
            code = code.replace(_a, "-")
        for _a in (" ", "\u00a0", "\t"):
            code = code.replace(_a, "")
        while "--" in code:
            code = code.replace("--", "-")
        code = code.strip("-")
        if code and "-" not in code and 5 <= len(code) <= 12 and code[-4:].isalpha():
            code = code[:-4] + "-" + code[-4:]
        self.var_code.set(code)
        return code

    def _call(self, path: str, method: str = "GET", body: Any = None) -> Dict[str, Any]:
        return self.app.site_proxy(path, method, body or {})

    def _query(self) -> None:
        code = self._norm()
        self.lbl_state.configure(text="查询中…", fg=K.C["ink3"])
        path = "/api/platform/public/teams" + (("?code=" + code) if code else "")

        def work() -> None:
            res = self._call(path)
            data = res.get("data") if isinstance(res, dict) else None
            players = (data or {}).get("players") or []
            rows = [{"role": p.get("roleName") or "?",
                     "alliance": p.get("allianceName") or "",
                     "count": p.get("teamCount") or len(p.get("teams") or [])}
                    for p in players]
            if res.get("ok"):
                text = "同盟 %s · 敌方 %d 人 / %s 队" % (
                    (data or {}).get("allianceName") or code or "本盟", len(rows),
                    int((data or {}).get("totalTeams") or 0))
                if not code and (data or {}).get("publicId"):
                    code2 = str((data or {}).get("publicId"))
                    try:
                        self.after(0, lambda: self.var_code.set(code2))
                    except Exception:
                        pass
            else:
                text = str(res.get("error") or "查询失败")
                if res.get("status") == 401:
                    text = "请先登录，或填同盟号后再查"
                elif (data or {}).get("empty"):
                    text = "该同盟暂无快照，点「拉取最新」"

            def done() -> None:
                self.table.set_rows(rows)
                self.lbl_state.configure(text=text[:70],
                                         fg=K.C["ink3"] if res.get("ok") else K.C["err"])
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def _pull(self) -> None:
        code = self._norm()
        self.lbl_state.configure(text="正在从该盟库拉取…", fg=K.C["ink3"])

        def work() -> None:
            res = self._call("/api/platform/public/teams/pull", "POST",
                             {"code": code} if code else {})
            data = res.get("data") if isinstance(res, dict) else None
            if res.get("ok"):
                text = "拉取完成：%s 人 / %s 队" % ((data or {}).get("players", 0),
                                                 (data or {}).get("totalTeams", 0))
                if not code and (data or {}).get("publicId"):
                    code2 = str((data or {}).get("publicId"))
                    try:
                        self.after(0, lambda: self.var_code.set(code2))
                    except Exception:
                        pass
            else:
                text = str(res.get("error") or "拉取失败")
                if res.get("status") == 401:
                    text = "请先登录，或填同盟号"

            def done() -> None:
                self.lbl_state.configure(text=text[:70],
                                         fg=K.C["ink3"] if res.get("ok") else K.C["err"])
                if res.get("ok"):
                    self._query()
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def _join(self) -> None:
        code = self._norm()
        if not code:
            self.lbl_state.configure(text="请先填同盟号", fg=K.C["err"])
            return
        if not messagebox.askokcancel("加入同盟", "用 %s 加入该同盟？" % code,
                                     parent=self.win.root):
            return
        self.lbl_state.configure(text="正在提交…", fg=K.C["ink3"])

        def work() -> None:
            self._call("/api/platform/client/org/lookup?code=" + code)
            res = self._call("/api/platform/client/org/join", "POST", {"code": code})
            data = res.get("data") if isinstance(res, dict) else None
            if not res.get("ok"):
                text = str(res.get("error") or "加入失败")
            elif (data or {}).get("pending"):
                text = "已提交申请，等待首领审核"
            elif (data or {}).get("already"):
                text = "你已经在该同盟中"
            else:
                text = "已加入 %s" % ((data or {}).get("allianceName") or code)

            def done() -> None:
                self.lbl_state.configure(text=text[:70],
                                         fg=K.C["ink3"] if res.get("ok") else K.C["err"])
            try:
                self.after(0, done)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()


class ChannelPage(Page):
    name = "联合指挥"
    name_key = "channel"
    icon = "◈"

    def build(self) -> None:
        wrap = self.wrap()

        top = K.Panel(wrap, radius=14, pad=14)
        top.pack(fill="x")
        inner = tk.Frame(top.body, bg=K.C["card"])
        inner.pack(fill="x", padx=2, pady=(0, 1))
        tk.Label(inner, text="频道", bg=K.C["card"], fg=K.C["ink2"],
                 font=K.F_BODY).pack(side="left")
        self.var_no = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_no, width=10, font=K.F_BODY)
        e.pack(side="left", padx=(10, 10))
        e.bind("<Return>", lambda _e: self._connect())
        _btn(inner, "进入频道", self._connect, accent=True, side="left")
        self.cb = ttk.Combobox(inner, width=26, state="readonly", font=K.F_BODY)
        self.cb.pack(side="left", padx=(14, 10))
        _btn(inner, "刷新列表", self._load_list, kind="ghost", height=30,
             side="left")
        self.lbl_state = tk.Label(inner, text="未连接", bg=K.C["card"],
                                  fg=K.C["ink3"], font=K.F_SMALL)
        self.lbl_state.pack(side="right")

        # 发送栏先占住底部，再把消息卡片填满剩余空间
        bottom = K.Panel(wrap, radius=14, pad=14)
        bottom.pack(side="bottom", fill="x", pady=(12, 0))
        send = tk.Frame(bottom.body, bg=K.C["card"])
        send.pack(fill="x", padx=2, pady=(0, 1))
        self.var_msg = tk.StringVar()
        ent = ttk.Entry(send, textvariable=self.var_msg, font=K.F_BODY)
        ent.pack(side="left", fill="x", expand=True)
        ent.bind("<Return>", lambda _e: self._send())
        _btn(send, "发送", self._send, accent=True, side="left", padx=(10, 0))

        card = Card(wrap, "消息", "来自同盟频道的实时消息")
        card.pack(fill="both", expand=True, pady=(16, 0))
        self.log_view = K.LogView(card.body, height=14, mono=False)
        self.log_view.pack(fill="both", expand=True)
        self.txt = self.log_view.txt
        self.txt.tag_configure("meta", foreground=K.C["ink4"],
                               font=(K.FONT, 8))
        self.txt.tag_configure("body", foreground=K.C["ink2"],
                               font=(K.FONT, 10), spacing1=2, spacing3=8)
        self.txt.configure(state="disabled")

        self.channel_no = ""
        self._cache: List[Dict[str, Any]] = []
        self._last_poll = 0.0
        self._polling = False

    # -- 站点接口 -----------------------------------------------------------
    def _api(self, path: str, method: str = "GET",
             body: Optional[dict] = None) -> Dict[str, Any]:
        return self.app.site_proxy("/api/platform/channel" + path, method, body or {})

    def _load_list(self) -> None:
        def work() -> None:
            res = self._api("/bootstrap")
            data = res.get("data") if isinstance(res, dict) else None
            rows = (data or {}).get("channels") or []
            labels = ["%s · %s" % (c.get("channel_no") or c.get("channelNo"),
                                   c.get("name") or "") for c in rows]

            def apply() -> None:
                self.cb["values"] = labels
                self.cb.unbind("<<ComboboxSelected>>")
                self.cb.bind("<<ComboboxSelected>>", lambda _e: self._pick(rows))
            try:
                self.after(0, apply)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def _pick(self, rows: List[Dict[str, Any]]) -> None:
        idx = self.cb.current()
        if 0 <= idx < len(rows):
            self.var_no.set(str(rows[idx].get("channel_no")
                                or rows[idx].get("channelNo") or ""))

    def _connect(self) -> None:
        no = self.var_no.get().strip()
        if not no:
            return
        self.channel_no = no
        self.lbl_state.configure(text="已进入 %s" % no, fg=K.C["brand_ink"])
        self._poll()

    def _poll(self) -> None:
        if not self.channel_no or self._polling:
            return
        no = self.channel_no
        self._polling = True
        self._last_poll = time.time()

        def work() -> None:
            try:
                res = self._api("/%s/state" % no)
            except Exception:
                res = {}
            self._polling = False
            data = res.get("data") if isinstance(res, dict) else None
            msgs = (data or {}).get("messages") or []
            if msgs:
                try:
                    self.after(0, lambda: self._render(msgs))
                except Exception:
                    pass
        threading.Thread(target=work, daemon=True).start()

    def _render(self, msgs: List[Dict[str, Any]]) -> None:
        if msgs == self._cache:
            return
        self._cache = msgs
        self.txt.configure(state="normal")
        self.txt.delete("1.0", "end")
        for m in msgs[-200:]:
            meta = "%s · %s" % (m.get("created_at") or "",
                                m.get("sender_name") or "")
            self.txt.insert("end", meta + "\n", "meta")
            self.txt.insert("end", str(m.get("content") or "") + "\n", "body")
        self.txt.configure(state="disabled")
        self.txt.see("end")

    def _send(self) -> None:
        text = self.var_msg.get().strip()
        if not text or not self.channel_no:
            return
        no = self.channel_no
        self.var_msg.set("")

        def work() -> None:
            res = self._api("/%s/messages" % no, "POST",
                            {"content": text, "msgType": "text"})
            if isinstance(res, dict) and not res.get("ok"):
                try:
                    self.after(0, lambda: self.log(
                        "发送失败：%s" % res.get("error"), "error"))
                except Exception:
                    pass
            try:
                self.after(0, self._poll)
            except Exception:
                pass
        threading.Thread(target=work, daemon=True).start()

    def refresh(self) -> None:
        # 面板每 1.2s 刷一次；频道状态 5s 拉一次就够，别把站点打成压力源
        if self.channel_no and (time.time() - self._last_poll) >= 5:
            self._poll()


def screen_target_list() -> List[Dict[str, Any]]:
    try:
        import screen_target
        return screen_target.list_windows() or []
    except Exception:
        return []


def _safe_shutdown(app: Any) -> None:
    """依次关掉识别 / 浮窗 / 数据获取，任何一步失败都不影响退出。"""
    for fn in ("shutdown",):
        try:
            getattr(app, fn)()
            return
        except Exception:
            pass
    for obj, name in ((getattr(app, "screen", None), "stop"),
                      (getattr(app, "capture", None), "shutdown")):
        try:
            getattr(obj, name)()
        except Exception:
            pass
    try:
        app.processes.stop("侧边浮窗")
    except Exception:
        pass


class CaptureWindow:
    """数据端主窗口。"""

    PAGE_META = {
        "run": ("运行台", "数据获取引擎 · 站点连接 · 实时日志"),
        "site": ("站点与更新", "站点地址 · 账号登录 · 版本更新"),
        "local": ("本地数据", "本地库统计 · 待上报队列 · 存储设置"),
        "screen": ("识别与窗口", "屏幕识别 · 侧边浮窗 · 目标窗口"),
        "channel": ("联合指挥", "频道消息 · 队伍共享"),
        "teams": ("队伍查询", "凭同盟号查敌方队伍"),
    }

    def __init__(self, app: Any) -> None:
        self.app = app
        try:
            app.ui_window = self   # 供设置页「自定义入口」保存后重建侧栏
        except Exception:
            pass
        self.state: Dict[str, Any] = {}
        self._logq: Optional[queue.Queue] = None
        self._pages: Dict[str, Page] = {}
        self._nav: Dict[str, K.NavItem] = {}
        self._show_seen = int(getattr(app, "ui_show_request", 0))
        self._tick_id = None
        self.current = ""

        K.set_mode(str(getattr(app, "cfg", {}).get("ui_theme") or "light"))
        refresh_palette()

        self.root = tk.Tk()
        self.root.title(TITLE)
        sw, sh = self.root.winfo_screenwidth(), self.root.winfo_screenheight()
        w, h = min(1220, max(980, sw - 80)), min(780, max(640, sh - 90))
        self.root.geometry("%dx%d+%d+%d" % (w, h, max(0, (sw - w) // 2),
                                            max(0, (sh - h) // 3)))
        self.root.minsize(min(980, w), min(640, h))
        self.root.configure(bg=K.C["bg"])
        self.icon_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                      "app.ico")
        try:
            if os.path.isfile(self.icon_path):
                self.root.iconbitmap(default=self.icon_path)
        except Exception:
            pass

        self._style()
        self._build()
        try:
            # 全局只绑一次：滚轮交给当前页面的滚动容器
            self.root.bind_all("<MouseWheel>", self._on_wheel, add="+")
        except Exception:
            pass
        self.root.protocol("WM_DELETE_WINDOW", self.close)
        self._subscribe_log()
        self._tick()

    # -- 外观 ---------------------------------------------------------------
    def _style(self) -> None:
        try:
            K.apply(self.root)
        except Exception:
            pass

    def _build(self) -> None:
        """搭外壳：左栏 + 右侧（标题区 + 页面）。换肤时整块重建。"""
        self.root.configure(bg=K.C["bg"])

        body = tk.Frame(self.root, bg=K.C["bg"])
        body.pack(fill="both", expand=True)

        # ---------------- 侧栏 ----------------
        side = tk.Frame(body, bg=K.C["side"], width=212)
        side.pack(side="left", fill="y")
        side.pack_propagate(False)
        tk.Frame(side, bg=K.C["line_soft"], width=1).pack(side="right", fill="y")

        brand = tk.Frame(side, bg=K.C["side"])
        brand.pack(fill="x", padx=18, pady=(20, 18))
        logo = tk.Canvas(brand, width=38, height=38, bg=K.C["side"],
                         highlightthickness=0, bd=0)
        logo.pack(side="left", padx=(0, 11))
        logo.bind("<Configure>", lambda _e: self._paint_logo(logo))
        tx = tk.Frame(brand, bg=K.C["side"])
        tx.pack(side="left", fill="y")
        tk.Label(tx, text="ALLIANCE OPS", bg=K.C["side"], fg=K.C["ink"],
                 font=(K.FONT, 10, "bold"), anchor="w").pack(anchor="w")
        tk.Label(tx, text="数据端", bg=K.C["side"], fg=K.C["ink3"],
                 font=K.F_SMALL, anchor="w").pack(anchor="w", pady=(1, 0))

        nav = tk.Frame(side, bg=K.C["side"])
        nav.pack(fill="x", padx=12)
        self._nav_frame = nav
        self._build_nav_items()

        # 侧栏底部：身份信息 + 换肤
        foot = tk.Frame(side, bg=K.C["side"])
        foot.pack(side="bottom", fill="x", padx=18, pady=(0, 16))
        tk.Frame(foot, bg=K.C["line_soft"], height=1).pack(fill="x", pady=(0, 12))
        self.lbl_id = tk.Label(foot, text="数据获取 ID —", bg=K.C["side"],
                               fg=K.C["ink2"], font=(K.FONT, 8), anchor="w",
                               justify="left", wraplength=176)
        self.lbl_id.pack(fill="x")
        self.lbl_site = tk.Label(foot, text="", bg=K.C["side"], fg=K.C["ink3"],
                                 font=(K.FONT, 7), anchor="w", justify="left",
                                 wraplength=176)
        self.lbl_site.pack(fill="x", pady=(2, 0))

        row = tk.Frame(foot, bg=K.C["side"])
        row.pack(fill="x", pady=(12, 0))
        self.lbl_ver = tk.Label(row, text="", bg=K.C["side"], fg=K.C["ink3"],
                                font=(K.FONT, 8), anchor="w")
        self.lbl_ver.pack(side="left")
        self.btn_theme = K.Btn(row, self._theme_label(), self._toggle_theme,
                               kind="ghost", height=26, font=K.F_SMALL)
        self.btn_theme.pack(side="right")

        # ---------------- 右侧 ----------------
        main = tk.Frame(body, bg=K.C["bg"])
        main.pack(side="left", fill="both", expand=True)

        head = tk.Frame(main, bg=K.C["bg"])
        head.pack(fill="x", padx=24, pady=(22, 16))
        left = tk.Frame(head, bg=K.C["bg"])
        left.pack(side="left")
        self.lbl_title = tk.Label(left, text="运行台", bg=K.C["bg"],
                                  fg=K.C["ink"], font=K.F_DISPLAY, anchor="w")
        self.lbl_title.pack(anchor="w")
        self.lbl_sub = tk.Label(left, text="", bg=K.C["bg"], fg=K.C["ink3"],
                                font=K.F_SMALL, anchor="w")
        self.lbl_sub.pack(anchor="w", pady=(3, 0))

        chips = tk.Frame(head, bg=K.C["bg"])
        chips.pack(side="right")
        self.chip_cap = K.Chip(chips, "数据获取 未启动", min_width=104)
        self.chip_cap.pack(side="left", padx=(0, 8))
        self.chip_site = K.Chip(chips, "站点 未连接", min_width=112)
        self.chip_site.pack(side="left", padx=(0, 8))
        self.chip_out = K.Chip(chips, "待上报 0", min_width=96)
        self.chip_out.pack(side="left")

        self.content = tk.Frame(main, bg=K.C["bg"])
        self.content.pack(fill="both", expand=True)

        self._pages.clear()
        for cls in (RunPage, SitePage, LocalPage, ScreenPage,
                    ChannelPage, TeamsPage):
            page = cls(self.content, self)
            page.build()
            self._pages[cls.name_key] = page
        self.current = ""
        self.show("run")

    def _on_wheel(self, e) -> None:
        page = self._pages.get(self.current)
        fn = getattr(page, "_wheel", None)
        if fn is not None:
            fn(e)

    def _paint_logo(self, c: tk.Canvas) -> None:
        c.delete("all")
        K.round_rect(c, 0, 0, 38, 38, 11, fill=K.C["brand"],
                     outline=K.C["brand"], width=1)
        c.create_text(19, 20, text="联", fill=K.C["on_brand"],
                      font=(K.FONT, 13, "bold"))

    # -- 主题 ---------------------------------------------------------------
    def _theme_label(self) -> str:
        return "☀ 日间" if K.MODE == "dark" else "☾ 夜间"

    def _toggle_theme(self) -> None:
        K.toggle_mode()
        refresh_palette()
        try:
            self.app.cfg["ui_theme"] = K.MODE
            import client_app
            client_app.save_config(self.app.cfg)
        except Exception:
            pass
        self._rebuild()

    def _rebuild(self) -> None:
        """换肤：销毁所有子控件重建（Tk 控件颜色创建时固化，只能重建）。"""
        if self._tick_id:
            try:
                self.root.after_cancel(self._tick_id)
            except Exception:
                pass
            self._tick_id = None
        for w in list(self.root.winfo_children()):
            try:
                w.destroy()
            except Exception:
                pass
        self._pages.clear()
        self._nav.clear()
        self._style()
        self._build()
        self._tick()

    # -- 页面切换 -----------------------------------------------------------
    def show(self, key: str) -> None:
        if key == self.current:
            return
        for page in self._pages.values():
            page.pack_forget()
        for k, item in self._nav.items():
            item.set_active(k == key)
        page = self._pages.get(key)
        if page is None:
            return
        page.pack(fill="both", expand=True)
        self.current = key
        title, sub = self.PAGE_META.get(key, (key, ""))
        try:
            self.lbl_title.configure(text=title)
            self.lbl_sub.configure(text=sub)
        except Exception:
            pass
        try:
            page.refresh()
        except Exception:
            pass

    # -- 日志 ---------------------------------------------------------------
    def _subscribe_log(self) -> None:
        try:
            self._logq = self.app.bus.subscribe()
        except Exception:
            self._logq = None
        for entry in (self.app.bus.snapshot()[-200:] if self._logq else []):
            self._append(entry)

    def _append(self, entry: Dict[str, Any]) -> None:
        page = self._pages.get("run")
        if not isinstance(page, RunPage):
            return
        txt = page.txt
        try:
            txt.configure(state="normal")
            txt.insert("end", "[%s] " % entry.get("time", ""), "time")
            txt.insert("end", "%s · %s\n" % (entry.get("source", ""),
                                             entry.get("message", "")),
                       entry.get("level", "info"))
            lines = int(txt.index("end-1c").split(".")[0])
            if lines > 1500:
                txt.delete("1.0", "%d.0" % (lines - 1200))
            txt.see("end")
            txt.configure(state="disabled")
        except Exception:
            pass

    def log(self, text: str, level: str = "info") -> None:
        self._append({"time": time.strftime("%H:%M:%S"), "source": "界面",
                      "message": text, "level": level})

    # -- 定时 ---------------------------------------------------------------
    def _tick(self) -> None:
        try:
            req = int(getattr(self.app, "ui_show_request", 0))
            if req != self._show_seen:
                self._show_seen = req
                try:
                    self.root.deiconify()
                    self.root.lift()
                    self.root.focus_force()
                except Exception:
                    pass
            if self._logq is not None:
                for _ in range(40):
                    try:
                        self._append(self._logq.get_nowait())
                    except queue.Empty:
                        break
            self.state = self.app.state()
            cap = self.state.get("capture") or {}
            ls = self.state.get("localStore") or {}
            running = bool(cap.get("running"))
            conn = bool(cap.get("connected"))
            self.chip_cap.set("数据获取 运行中" if running else "数据获取 未启动",
                              "ok" if running else "")
            self.chip_site.set("站点 已连接" if conn else "站点 未连接",
                               "ok" if conn else "err")
            pending = int(ls.get("pending") or 0)
            self.chip_out.set("待上报 %d" % pending, "warn" if pending else "")
            cid = str(cap.get("clientId") or "—")
            self.lbl_id.configure(text="数据获取 ID\n%s" % (cid[-21:] if len(cid) > 21 else cid))
            self.lbl_site.configure(text=str(self.state.get("siteUrl") or ""))
            self.lbl_ver.configure(
                text=("v%s" % self.app.version) if hasattr(self.app, "version")
                else "数据端")
            page = self._pages.get(self.current)
            if page is not None:
                page.refresh()
        except Exception:
            pass
        try:
            self._tick_id = self.root.after(1200, self._tick)
        except Exception:
            pass

    # -- 关闭 ---------------------------------------------------------------
    def close(self) -> None:
        try:
            ok = messagebox.askokcancel("退出数据端",
                                        "关闭窗口会停止获取数据并退出程序，确定吗？",
                                        parent=self.root)
        except Exception:
            ok = True
        if not ok:
            return
        try:
            if self._tick_id:
                self.root.after_cancel(self._tick_id)
        except Exception:
            pass
        try:
            _safe_shutdown(self.app)
        except Exception:
            pass
        try:
            self.app.ui_closed = True
        except Exception:
            pass
        try:
            self.root.destroy()
        except Exception:
            pass

    def _build_nav_items(self) -> None:
        """按本机自定义偏好重建侧栏导航项。"""
        nav = getattr(self, "_nav_frame", None)
        if nav is None:
            return
        try:
            from . import entry_prefs as EP
        except Exception:
            EP = None
        cfg = getattr(self.app, "cfg", {})
        for key, cls in (("run", RunPage), ("site", SitePage),
                         ("local", LocalPage), ("screen", ScreenPage),
                         ("channel", ChannelPage), ("teams", TeamsPage)):
            if EP and EP.is_hidden(cfg, key):
                continue
            item = K.NavItem(nav, cls.name, cls.icon,
                             command=lambda k=key: self.show(k))
            item.pack(fill="x", pady=1)
            self._nav[key] = item
            if key == self.current:
                item.set_active(True)

    def refresh_nav(self) -> None:
        """自定义入口变化后重建侧栏（保留当前页）。"""
        cur = self.current
        try:
            for k, item in list(self._nav.items()):
                item.destroy()
        except Exception:
            pass
        self._nav.clear()
        # 找到 nav 容器并重建条目（与其它入口共用同一套 PAGE_META）
        try:
            self._build_nav_items()
        except Exception:
            pass
        if cur in self._nav:
            self.show(cur)

    def _maybe_prompt_entries(self) -> None:
        try:
            from . import entry_prefs as EP
            cfg = getattr(self.app, "cfg", {})
            if not EP.should_prompt(cfg):
                return
            d = EP.EntryDialog(self.root, cfg, first=True)
            if d.show():
                self.refresh_nav()
        except Exception:
            pass

    def run(self) -> None:
        self.root.after(1200, self._maybe_prompt_entries)
        self.root.mainloop()


def open_window(app: Any, on_close: Any = None) -> None:
    """创建并运行主窗口（阻塞到窗口关闭）。"""
    win = CaptureWindow(app)
    try:
        win.run()
    finally:
        if on_close:
            try:
                on_close()
            except Exception:
                pass
