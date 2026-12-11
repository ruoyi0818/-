# -*- coding: utf-8 -*-
"""逻辑编辑器（占位入口，功能开发中）。

只做入口占位，不实现任何功能：
  · 页面里给出「未来会在这里做什么」的规划说明
  · 让用户在侧栏能先看到入口位置，避免上线后再改导航结构

真正的规则引擎（触发条件、动作编排、定时任务）会放在联合指挥模块之后做，
届时再补接口与交互。
"""

import tkinter as tk

from .. import theme as T
from .. import widgets as W

# 规划中的三项能力（占位说明用）
_PLANS = [
    ("保存常用指挥动作成规则",
     "把「集火某坐标」「驻守某要塞」这类反复下发的指挥动作存成命名规则，"
     "下次一键调用，不用每次重填类型、坐标和时间。"),
    ("按坐标地形敌军规模自动触发",
     "结合沙盘地块与战报数据判断目标区域的敌军规模，"
     "达到阈值时自动生成集火建议并推给指挥确认。"),
    ("定时与条件组合",
     "规则支持「每天 20:00」「每周一开荒前」这类时间条件，"
     "也能与坐标、敌军规模等条件组合，做成可复用的作战预案。"),
]


class LogicEditorPage(W.Page):
    title = "逻辑编辑器"
    subtitle = "功能开发中，敬请期待"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        # ---- 顶部说明 ----
        head = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        head.pack(fill="x")
        W.section(head, "逻辑编辑器", "自动化规则的编排入口")
        tk.Label(head,
                 text="未来会在这里做自动化相关内容，敬请期待。",
                 bg=T.CARD, fg=T.INK, font=(T.FONT, 10, "bold"),
                 anchor="w").pack(fill="x", padx=14)
        tk.Label(head,
                 text="规则引擎正在设计中，本页先作为导航占位，暂不提供任何可操作功能。",
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL, anchor="w",
                 justify="left").pack(fill="x", padx=14, pady=(6, 12))

        # ---- 规划说明 ----
        card = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, pady=(12, 0))
        W.section(card, "规划中的能力", "3 项")

        grid = tk.Frame(card, bg=T.CARD)
        grid.pack(fill="both", expand=True, padx=14, pady=(0, 14))
        grid.grid_columnconfigure(0, weight=1)

        for i, (title, desc) in enumerate(_PLANS):
            cell = tk.Frame(grid, bg=T.BG2, highlightthickness=1,
                            highlightbackground=T.LINE)
            cell.grid(row=i, column=0, sticky="ew", pady=(0, 8))
            pad = tk.Frame(cell, bg=T.BG2)
            pad.pack(fill="both", expand=True, padx=14, pady=11)
            row = tk.Frame(pad, bg=T.BG2)
            row.pack(fill="x")
            tk.Label(row, text="%d." % (i + 1), bg=T.BG2, fg=T.BRAND_D,
                     font=(T.FONT, 9, "bold")).pack(side="left")
            tk.Label(row, text=title, bg=T.BG2, fg=T.INK,
                     font=(T.FONT, 9, "bold")).pack(side="left")
            tk.Label(pad, text=desc, bg=T.BG2, fg=T.INK2, font=T.F_SMALL,
                     anchor="w", justify="left", wraplength=680).pack(
                fill="x", pady=(5, 0))

    # ---------------- 生命周期 ----------------
    def on_show(self):
        pass

    def refresh(self):
        pass
