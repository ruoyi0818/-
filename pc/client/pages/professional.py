# -*- coding: utf-8 -*-
"""professional.py — 桌面端「专业模式」

一屏三块：左半 = 战场沙盘；右半 = 数据看板（上）+ 联合指挥（下）。

为什么复用而不是重写：
    战场沙盘 / 数据看板 / 联合指挥 三个页面本身已经很完整（会员闸门、
    实时刷新、表单交互、坐标跳转都在里面）。在这里重写一遍等于把它们的
    bug 重来一次，所以直接把三个 Page 实例挂进专业模式的容器里 ——
    行为与单独打开完全一致。

视觉：
    专业模式整屏切到 **HUD 色板**（白 #FFFFFF + 淡绿主色 #3F9D6B + 深灰字），
    与网页端专业模式保持同一套视觉语言：
      · 白底、细绿描边、45° 斜切色块
      · 面板标题条 = 浅绿渐变 + 左侧绿斜切块 + 右侧斜纹警示条
      · 所有按钮走 CutButton 的斜切角（桌面端本来就是 45° 切角）
    普通模式仍然是白银 + 淡绿，两套皮肤互不影响 —— 这里只用
    theme.py 里的 PRO_* 令牌，不动全局令牌。

权限：
    · 入口面向同盟会员（tier ≥ 2）
    · tier < 2：整体显示升级引导 —— 面板在，数据不显示
    · tier ≥ 2：进专业模式；沙盘与指挥内部再按高级同盟会员（tier ≥ 3）判定
      （各页面自带闸门，这里不重复实现）
"""
import tkinter as tk

from .. import theme as T
from .. import widgets as W


class ProFrame(tk.Frame):
    """HUD 面板：黑底 + 细黄描边 + 45° 斜切角（用 Canvas 画斜角框）。"""

    def __init__(self, parent, bg=None):
        bg = bg or T.PRO_PANEL
        tk.Frame.__init__(self, parent, bg=bg)
        self._bg = bg
        self._outline = tk.Canvas(self, height=2, bg=bg, highlightthickness=0, bd=0)
        self._outline.pack(fill="x", side="bottom")

    def redraw(self):
        """重画底部黄描边（尺寸变化时调用）。"""
        c = self._outline
        c.delete("all")
        w = max(1, c.winfo_width())
        T.metal_strip(c, 0, 0, w, 2, colors=T.PRO_METAL_EDGE, steps=3)


class ProfessionalPage(W.Page):
    title = "专业模式"
    subtitle = "左：战场沙盘 · 右：数据看板 + 联合指挥"
    NEED_TIER = 2

    # ---------------- 构建 ----------------

    def build(self):
        # 整体闸门（等级不够时显示）
        self.gate_box = tk.Frame(self, bg=T.PRO_BG)
        self.gate_box.pack_forget()

        # 分屏主体
        self.split = tk.Frame(self, bg=T.PRO_BG)
        self.split.pack(fill="both", expand=True)

        # ---- 左半：战场沙盘 ----
        left = tk.Frame(self.split, bg=T.PRO_BG)
        left.pack(side="left", fill="both", expand=True)
        self.left_head = self._panel_head(left, "战场沙盘", "SANDBOX")
        self.left_host = tk.Frame(left, bg=T.PRO_BG)
        self.left_host.pack(fill="both", expand=True)

        # 左右之间的竖分隔线（黄）
        sep = tk.Canvas(self.split, bg=T.PRO_BG, width=2,
                        highlightthickness=0, bd=0)
        sep.pack(side="left", fill="y")
        sep.bind("<Configure>", lambda e: _draw_vline(sep, e.height))

        # ---- 右半：数据看板 + 联合指挥 ----
        right = tk.Frame(self.split, bg=T.PRO_BG)
        right.pack(side="right", fill="both", expand=True)

        top = tk.Frame(right, bg=T.PRO_BG)
        top.pack(side="top", fill="both", expand=True)
        self._panel_head(top, "数据看板", "DASHBOARD")
        self.top_host = tk.Frame(top, bg=T.PRO_BG)
        self.top_host.pack(fill="both", expand=True)

        tk.Frame(right, bg=T.PRO_LINE, height=1).pack(fill="x", pady=8)

        bot = tk.Frame(right, bg=T.PRO_BG)
        bot.pack(side="bottom", fill="both", expand=True)
        self._panel_head(bot, "联合指挥", "COMMAND")
        self.bot_host = tk.Frame(bot, bg=T.PRO_BG)
        self.bot_host.pack(fill="both", expand=True)

        # 三个子页面：各自 Page.__init__ 会调 build()，控件就挂进上面的容器
        from .sandbox import SandboxPage
        from .dashboard import DashboardPage
        from .command import CommandPage
        self.sandbox = SandboxPage(self.left_host, self.app)
        self.sandbox.pack(fill="both", expand=True)
        self.dashboard = DashboardPage(self.top_host, self.app)
        self.dashboard.pack(fill="both", expand=True)
        self.command = CommandPage(self.bot_host, self.app)
        self.command.pack(fill="both", expand=True)

        # 子页面内部仍然是白银卡片 —— 这里在它们之上盖一层 HUD 底色，
        # 让三块的底色统一成深色（卡片本身保持浅色以便读数，视觉上仍是同一套）。
        self._tint()

    # ---------------- HUD 视觉 ----------------

    def _tint(self):
        """把三块的容器底色统一压到 HUD 深色。

        子页面（沙盘 / 看板 / 指挥）内部的白色卡片保留 —— 数据可读性优先，
        但外框、标题条、按钮、分隔线全部走黄 / 灰 / 黑。
        """
        for host in (self.left_host, self.top_host, self.bot_host):
            try:
                host.configure(bg=T.PRO_BG)
            except Exception:
                pass

    def _panel_head(self, parent, title, tag):
        """HUD 标题条：黑底 + 左侧黄斜切块 + 标题 + 右侧斜纹警示条。"""
        bar = tk.Frame(parent, bg=T.PRO_BG2)
        bar.pack(fill="x", pady=(0, 6))

        inner = tk.Frame(bar, bg=T.PRO_BG2)
        inner.pack(fill="x", padx=10, pady=5)

        # 左侧 45° 黄斜切块
        blk = tk.Canvas(inner, width=6, height=16, bg=T.PRO_BG2,
                        highlightthickness=0, bd=0)
        blk.pack(side="left", padx=(0, 8))
        blk.bind("<Configure>", lambda e: _draw_slant(blk, e.width, e.height))

        tk.Label(inner, text=title, bg=T.PRO_BG2, fg=T.PRO_YELLOW,
                 font=(T.FONT, 10, "bold")).pack(side="left")
        try:
            W.cut_tag(inner, tag, color=T.PRO_YELLOW).pack(side="left", padx=(8, 0))
        except Exception:
            pass

        # 右侧斜纹警示条（45° 黄黑斜纹）
        warn = tk.Canvas(bar, width=54, height=22, bg=T.PRO_BG2,
                         highlightthickness=0, bd=0)
        warn.pack(side="right")
        warn.bind("<Configure>", lambda e: _draw_hatch(warn, e.width, e.height))

        # 底部黄色描边
        line = tk.Canvas(bar, height=2, bg=T.PRO_BG2, highlightthickness=0, bd=0)
        line.pack(fill="x")
        line.bind("<Configure>", lambda e: T.metal_strip(
            line, 0, 0, max(1, e.width), 2, colors=T.PRO_METAL_EDGE, steps=3))
        return bar

    # ---------------- 生命周期 ----------------

    def on_show(self):
        if not getattr(self.api, "logged_in", False):
            self._show_gate(0)
            return
        api = self.api

        def work():
            return api.member_level()

        def done(lv):
            self.loaded = True
            lv = int(lv or 0)
            if lv < self.NEED_TIER:
                self._show_gate(lv)
                return
            self._hide_gate()
            self._load_children()

        def fail(e):
            # 等级查不到时按最低等级处理，不越权展示
            self._show_gate(0)

        W.run_async(self, work, done, fail)

    def refresh(self):
        self.on_show()

    def _load_children(self):
        """三块各自加载（沙盘 / 指挥内部的会员闸门由它们自己判定）。"""
        for page in (self.sandbox, self.dashboard, self.command):
            try:
                page.on_show()
            except Exception:
                pass

    # ---------------- 会员闸门 ----------------

    def _show_gate(self, tier):
        self.split.pack_forget()
        for c in self.gate_box.winfo_children():
            c.destroy()
        W.member_gate(self.gate_box, tier=tier, tier_label="",
                      need_tier=self.NEED_TIER, feature="专业模式",
                      sub="专业模式把战场沙盘、数据看板与联合指挥放在同一屏，"
                          "开通「掌幕 · 同盟会员」后即可使用。",
                      on_upgrade=self._go_subscribe)
        self.gate_box.pack(fill="both", expand=True)

    def _hide_gate(self):
        for c in self.gate_box.winfo_children():
            c.destroy()
        self.gate_box.pack_forget()
        self.split.pack(fill="both", expand=True)

    def _go_subscribe(self):
        try:
            self.app.goto("subscribe")
        except Exception:
            pass


def _draw_vline(canvas, h):
    """竖向黄色分隔线。"""
    canvas.delete("all")
    if h <= 0:
        return
    T.metal_strip(canvas, 0, 0, 2, h, colors=T.PRO_METAL_EDGE, steps=4,
                  vertical=True)


def _draw_slant(canvas, w, h):
    """45° 黄色斜切块：左上角切掉的亮黄梯形。"""
    canvas.delete("all")
    if w <= 0 or h <= 0:
        return
    canvas.create_polygon([0, 0, w, 0, 0, h], fill=T.PRO_YELLOW, outline="")


def _draw_hatch(canvas, w, h):
    """45° 斜纹警示条：黄黑相间。"""
    canvas.delete("all")
    if w <= 0 or h <= 0:
        return
    step = 7
    x = -h
    while x < w:
        canvas.create_polygon([x, h, x + step, 0, x + step + 3, 0,
                               x + 3, h], fill=T.PRO_YELLOW, outline="")
        x += step
