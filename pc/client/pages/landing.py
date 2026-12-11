# -*- coding: utf-8 -*-
"""主页（Landing）：页头 + 滚动文字 + 功能行列表 + 状态。

2026-11-18 二次重构：去掉「大图卡 + 六宫格磁贴」这种落地页写法，
改成桌面软件惯用的结构 —— 一行标题 + 一条滚动提示 + 一张圆角卡里的功能行。
圆润来自圆角卡与圆角按钮，层次来自留白与色阶，不靠渐变和发光。
"""

import tkinter as tk

from .. import theme as T
from .. import widgets as W
from .. import mint as M


class LandingPage(W.Page):
    title = "主页"
    subtitle = "总览 · 快捷入口 · 服务状态"

    def build(self):
        sf = self.scroll_body()
        sf.pack(fill="both", expand=True)
        body = sf.body

        wrap = tk.Frame(body, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=22, pady=(18, 22))

        # ---------------- 页头 ----------------
        head = tk.Frame(wrap, bg=T.BG)
        head.pack(fill="x")
        tk.Label(head, text="主页", bg=T.BG, fg=T.INK,
                 font=(T.FONT, 18, "bold")).pack(anchor="w")
        tk.Label(head, text="战报、队伍、行军、同盟协同都在左侧导航；下面是常用的几个入口。",
                 bg=T.BG, fg=T.INK2, font=T.F_BODY).pack(anchor="w", pady=(4, 0))

        # ---------------- 滚动文字 ----------------
        tk.Frame(wrap, bg=T.BG, height=12).pack()
        ticker = M.Ticker(wrap, items=[
            "薪火相传，生生不息",
            "战报 · 队伍 · 行军 · 同盟 · 频道",
            "交换比 ≥ 1.2 为优 · 0.85~1.2 为平 · < 0.85 为亏",
            "数据端上报后网页、桌面、手机同时可见",
            "夜间模式：黑底淡绿 · 设置里可切换",
        ], height=28)
        ticker.pack(fill="x")

        # ---------------- 功能行 ----------------
        tk.Frame(wrap, bg=T.BG, height=14).pack()
        rows = [
            ("☰", "战报查询", "筛选 · 交换比 · 详情", "battles"),
            ("⛨", "队伍查询", "武将 / 技能 / 等级", "teams"),
            ("✦", "联合指挥", "频道 · 看板 · 在场", "channel"),
            ("◭", "战报推演", "对比 · 复盘 · 结论", "analysis"),
            ("◎", "战场沙盘", "地图 · 坐标 · 行军", "sandbox"),
            ("◇", "数据看板", "全盟统计 · 趋势", "dashboard"),
        ]
        items = [(ico, name, sub, (lambda k=key: self._goto(k)))
                 for ico, name, sub, key in rows]
        M.RowList(wrap, items, cols=2, row_h=56, radius=20).pack(fill="x")

        # ---------------- 状态 ----------------
        tk.Frame(wrap, bg=T.BG, height=14).pack()
        panel = M.Card(wrap, height=96, radius=20, pad=18)
        panel.pack(fill="x")

        grid2 = tk.Frame(panel.inner, bg=T.CARD)
        grid2.pack(fill="x")
        for c in range(3):
            grid2.columnconfigure(c, weight=1, uniform="kv")

        self._kv(grid2, 0, 0, "登录账号", "statusUser")
        self._kv(grid2, 0, 1, "站点", "statusSite")
        self._kv(grid2, 0, 2, "抓包", "statusCapture")

        # 主题切换（写 settings.json，重启生效）
        foot = tk.Frame(wrap, bg=T.BG)
        foot.pack(fill="x", pady=(14, 0))
        tk.Label(foot, text="当前主题：" + ("夜间（黑 + 淡绿）" if T.DARK else "浅色（白 + 淡绿）"),
                 bg=T.BG, fg=T.INK3, font=T.F_SMALL).pack(side="left")
        W.CutButton(foot, "切换到夜间模式" if not T.DARK else "切换到浅色模式",
                    command=self._toggle_theme, bg=T.BRAND, fg=T.ON_BRAND,
                    hover=T.BRAND_D, font=T.F_SMALL, height=30, cut=0,
                    mode="none", metal=False, width=170).pack(side="right")

        self.after(80, self.refresh_status)

    # ---------------- 小工具 ----------------
    def _kv(self, parent, row, col, label, key):
        box = tk.Frame(parent, bg=T.CARD)
        box.grid(row=row, column=col, sticky="w")
        tk.Label(box, text=label, bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(anchor="w")
        lbl = tk.Label(box, text="—", bg=T.CARD, fg=T.INK,
                       font=(T.MONO, 10, "bold"))
        lbl.pack(anchor="w", pady=(2, 0))
        setattr(self, key, lbl)

    def _goto(self, key):
        try:
            self.app.goto(key)
        except Exception:
            pass

    def _toggle_theme(self):
        ok = T.set_theme_mode("light" if T.DARK else "dark")
        if not ok:
            self.toast("写入主题偏好失败，请检查程序目录权限", "error")
            return
        self.toast("主题已切换，重启客户端后生效", "info")

    # ---------------- 数据 ----------------
    def on_show(self):
        self.refresh_status()

    def refresh_status(self):
        try:
            cfg = getattr(self.host, "cfg", {}) or {}
        except Exception:
            cfg = {}
        site = str(cfg.get("site_url") or "").strip() or "本机自托管"
        self.statusSite.configure(text=site.replace("https://", "").replace("http://", "")[:34])
        user = str(cfg.get("site_user") or "").strip() or "未登录"
        self.statusUser.configure(text=user[:22])
        try:
            cap = getattr(self.host, "capture", None)
            running = bool(getattr(cap, "running", False)) if cap is not None else False
        except Exception:
            running = False
        self.statusCapture.configure(text="抓包中" if running else "未启动")
        self.statusCapture.configure(fg=T.BRAND_D if running else T.INK2)
