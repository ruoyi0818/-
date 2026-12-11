# -*- coding: utf-8 -*-
"""proskin.py — 桌面端「专业模式」整屏换肤（ttk 样式部分）

单独拆出来是因为 ttk 样式是**全局**的，不跟控件走，
必须在换肤时单独改。

关键点：**vista 主题的 Entry.field 用系统色 SystemButtonFace，
忽略 fieldbackground** —— 截图里输入框永远是白的就是这么来的。
clam 主题才认 fieldbackground，所以专业模式切到 clam，
退出时切回 vista —— 普通模式的观感不变。
"""
from tkinter import ttk

from . import theme as T


def style_skin(root, pro=True):
    """切 ttk 全局样式（输入框 / 下拉 / 表格 / 滚动条 / 按钮）。"""
    try:
        style = ttk.Style(root)
    except Exception:
        return
    try:
        if pro:
            try:
                style.theme_use("clam")
            except Exception:
                pass
            style.configure("TEntry", fieldbackground=T.PRO_PANEL2,
                            background=T.PRO_PANEL2,
                            foreground=T.PRO_INK, insertcolor=T.PRO_INK,
                            bordercolor=T.PRO_LINE, lightcolor=T.PRO_PANEL2,
                            darkcolor=T.PRO_LINE, padding=3)
            style.configure("TCombobox", fieldbackground=T.PRO_PANEL2,
                            background=T.PRO_PANEL2,
                            foreground=T.PRO_INK, insertcolor=T.PRO_INK,
                            arrowcolor=T.PRO_INK,
                            bordercolor=T.PRO_LINE, lightcolor=T.PRO_PANEL2,
                            darkcolor=T.PRO_LINE, padding=3)
            style.map("TCombobox",
                      fieldbackground=[("readonly", T.PRO_PANEL2)],
                      background=[("readonly", T.PRO_PANEL2)],
                      foreground=[("readonly", T.PRO_INK)],
                      arrowcolor=[("readonly", T.PRO_INK)],
                      bordercolor=[("!focus", T.PRO_LINE)])
            style.configure("TButton", background=T.PRO_PANEL2,
                            foreground=T.PRO_INK, font=T.F_BODY,
                            bordercolor=T.PRO_LINE, lightcolor=T.PRO_PANEL2,
                            darkcolor=T.PRO_LINE, padding=(10, 4))
            style.map("TButton",
                      background=[("active", T.PRO_YELLOW_BG),
                                  ("disabled", "#eef2f0")],
                      foreground=[("active", T.PRO_YELLOW),
                                  ("disabled", T.PRO_INK3)])
            style.configure("Accent.TButton", background=T.PRO_YELLOW,
                            foreground="#ffffff", font=T.F_BODY,
                            bordercolor=T.PRO_YELLOW,
                            lightcolor=T.PRO_YELLOW, darkcolor=T.PRO_YELLOW_D,
                            padding=(12, 5))
            style.map("Accent.TButton",
                      background=[("active", T.PRO_YELLOW_D),
                                  ("disabled", "#a9d9c0")],
                      foreground=[("!disabled", "#ffffff")])
            style.configure("Treeview", background=T.PRO_PANEL2,
                            fieldbackground=T.PRO_PANEL2, foreground=T.PRO_INK,
                            rowheight=26, borderwidth=0, font=T.F_BODY)
            style.configure("Treeview.Heading", background=T.PRO_BG2,
                            foreground=T.PRO_YELLOW, font=(T.FONT, 8, "bold"),
                            relief="raised", borderwidth=1, padding=(6, 4))
            style.map("Treeview",
                      background=[("selected", T.PRO_YELLOW_BG)],
                      foreground=[("selected", T.PRO_YELLOW_L)])
            style.map("Treeview.Heading",
                      background=[("active", "#e4f6ec")],
                      foreground=[("active", T.PRO_YELLOW)])
            style.configure("Vertical.TScrollbar", background=T.PRO_LINE,
                            troughcolor=T.PRO_BG, bordercolor=T.PRO_BG,
                            arrowcolor=T.PRO_INK2, borderwidth=0, arrowsize=12)
            style.configure("Horizontal.TScrollbar", background=T.PRO_LINE,
                            troughcolor=T.PRO_BG, bordercolor=T.PRO_BG,
                            arrowcolor=T.PRO_INK2, borderwidth=0, arrowsize=12)
            style.configure("TSeparator", background=T.PRO_LINE_SOFT)
        else:
            # 切回 vista（普通模式原本用的主题），再按白银 + 淡绿配一遍
            try:
                style.theme_use("vista")
            except Exception:
                pass
            style.configure("TEntry", fieldbackground="#ffffff",
                            background="#ffffff", foreground=T.INK,
                            bordercolor=T.LINE, lightcolor="#ffffff",
                            darkcolor=T.LINE, padding=3)
            style.configure("TCombobox", fieldbackground="#ffffff",
                            background="#ffffff", foreground=T.INK,
                            bordercolor=T.LINE, lightcolor="#ffffff",
                            darkcolor=T.LINE, padding=3)
            style.map("TCombobox",
                      fieldbackground=[("readonly", "#ffffff")],
                      foreground=[("readonly", T.INK)],
                      bordercolor=[("!focus", T.LINE)])
            style.configure("TButton", background=T.CARD, foreground=T.INK,
                            font=T.F_BODY, padding=(10, 4))
            style.map("TButton",
                      background=[("active", T.BRAND_L)],
                      foreground=[("active", T.BRAND_D)])
            style.configure("Accent.TButton", font=T.F_BODY, padding=(12, 5))
            style.map("Accent.TButton",
                      background=[("active", T.BRAND_D), ("!disabled", T.BRAND)],
                      foreground=[("!disabled", T.ON_BRAND)])
            style.configure("Treeview", background="#ffffff",
                            fieldbackground="#ffffff", foreground=T.INK,
                            rowheight=26, borderwidth=0, font=T.F_BODY)
            style.configure("Treeview.Heading", background="#e3eae7",
                            foreground=T.INK2, font=(T.FONT, 8, "bold"),
                            relief="raised", borderwidth=1, padding=(6, 4))
            style.map("Treeview",
                      background=[("selected", T.BRAND_L)],
                      foreground=[("selected", T.BRAND_D)])
            style.map("Treeview.Heading",
                      background=[("active", "#d3ddd8")],
                      foreground=[("active", T.INK)])
            style.configure("Vertical.TScrollbar", background="#cfd9d4",
                            troughcolor=T.BG, borderwidth=0, arrowsize=12)
            style.configure("Horizontal.TScrollbar", background="#cfd9d4",
                            troughcolor=T.BG, borderwidth=0, arrowsize=12)
            style.configure("TSeparator", background=T.LINE_SOFT)
    except Exception:
        pass
