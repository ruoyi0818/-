# -*- coding: utf-8 -*-
"""proskin.py — 桌面端「专业模式」整屏换肤

桌面端专业模式要求**所有 UI 组件都是同一色调**（亮黄 #FFD400 + 中性灰阶 + 黑）。
Tk 没有 CSS 那样一条规则搞定，但桌面端所有颜色都走 theme.py 的 `T.XXX`
属性访问（`from . import theme as T`），**没有一处直接 import 常量**，
所以换肤分两手做：

  1. 令牌替换（管新控件）
     把 theme 模块上的颜色令牌整体换成 HUD 版。之后新建的控件自然就是 HUD 色。

  2. 控件树重着色（管老控件）
     Tk 控件创建时就把颜色固化了，令牌换了老控件不会变。
     所以遍历控件树，按「原色 → HUD 色」映射表重新 configure，
     原色记在控件上，restore() 能原样还回去。

配色与网页端 pro.css 一致：亮黄 + 中性灰 + 黑，三族色，没有第四种。
"""
from . import theme as T
import tkinter as tk
from tkinter import ttk

# 令牌名 → HUD 值
_TOKEN_MAP = {
    # 外壳
    "BG": T.PRO_BG,
    "BG2": T.PRO_BG2,
    "CARD": T.PRO_PANEL,
    "LINE": T.PRO_LINE,
    "LINE_SOFT": T.PRO_LINE_SOFT,
    # 表格斑马纹
    "ROW_ALT": "#f5fbf7",
    # 按钮禁用态
    "DIS_BG": "#eef2f0",
    "DIS_FG": T.PRO_INK3,
    # 文字
    "INK": T.PRO_INK,
    "INK2": T.PRO_INK2,
    "INK3": T.PRO_INK3,
    # 强调色（绿 → 黄）
    "BRAND": T.PRO_YELLOW,
    "BRAND_D": T.PRO_YELLOW_D,
    "BRAND_L": T.PRO_YELLOW_BG,
    "BRAND_L2": "#d9f0e3",
    "ON_BRAND": "#ffffff",
    "GOLD": T.PRO_YELLOW,
    "GOLD_L": T.PRO_YELLOW_BG,
    # 语义色：统一到黄 / 白 / 灰，不再有绿红
    "POS": T.PRO_YELLOW_D,
    "POS_L": "#e9f7ef",
    "WARN": T.PRO_YELLOW_L,
    "WARN_L": "#e9f7ef",
    # 深色件
    "DEEP": T.PRO_INK,
    "DEEP_SUB": T.PRO_INK2,
    "DEEP_LINE": T.PRO_LINE,
    "DEEP2": "#ffffff",
    # 侧栏
    "SIDE": "#ffffff",
    "SIDE_HOVER": "#eef7f1",
    "SIDE_TEXT": T.PRO_INK2,
    "SIDE_LINE": "#dcefe2",
    # 其它强调色
    "LIME": T.PRO_YELLOW_L,
    "TEAL": T.PRO_YELLOW,
    "CYAN": T.PRO_INK2,
    "MAGENTA": T.PRO_INK2,
    "VIOLET": T.PRO_INK2,
    "POS_ON_DEEP": T.PRO_YELLOW,
    "WARN_ON_DEEP": T.PRO_YELLOW_L,
    "LOSE_ON_DEEP": T.PRO_INK,
    "INFO_ON_DEEP": T.PRO_INK2,
    # 金属件
    "METAL_HI": "#a8e6c0",
    "METAL_LO": "#2c7f52",
    "METAL_SILVER": ("#a8e6c0", "#7ed6a0", "#4fae7c", "#2c7f52"),
    "METAL_GREEN": ("#a8e6c0", "#7ed6a0", "#4fae7c", "#2c7f52"),
    "METAL_DARK": ("#ffffff", "#f3faf6"),
    "METAL_EDGE": ("#a8e6c0", "#8fdcae", "#7ed6a0", "#6fcb95"),
}

# 硬编码颜色（页面里直接写的 hex）→ HUD 色
_EXTRA_COLOR_MAP = {    "#ffffff": T.PRO_PANEL,
    "#f7faf9": T.PRO_PANEL,
    "#f1f6f3": T.PRO_PANEL2,
    "#eef2f0": T.PRO_BG,
    "#e2e9e5": T.PRO_BG2,
    "#e3eae7": T.PRO_PANEL2,
    "#eef3f1": T.PRO_PANEL2,
    "#f7fbf9": T.PRO_PANEL,
    "#e9efec": T.PRO_LINE_SOFT,
    "#e6edea": "#eef7f1",
    "#cfd9d4": T.PRO_LINE,
    "#c3cfca": "#dcefe2",
    "#b6c2bd": T.PRO_INK3,
    "#8fbea8": T.PRO_INK2,
    "#55625e": T.PRO_INK2,
    "#7d8a84": T.PRO_INK3,
    "#475569": T.PRO_INK2,
    "#64748b": T.PRO_INK3,
    "#e7ecea": T.PRO_LINE_SOFT,
    "#f2f4f6": T.PRO_PANEL2,
    "#eff5f1": T.PRO_PANEL2,
    "#eef4f0": T.PRO_BG,
    "#eef6f1": T.PRO_BG,
    "#f2f8f4": T.PRO_BG2,
    "#f7f7f6": T.PRO_PANEL2,
    "#f5f0ff": T.PRO_PANEL2,
    "#f9e8dc": "#f0faf4",
    "#fbe6d9": "#f0faf4",
    "#d9f3e6": T.PRO_YELLOW_L,
    "#e6efe9": T.PRO_INK,
    "#9db0a9": T.PRO_INK2,
    "#31433c": T.PRO_LINE,
    "#243330": "#ffffff",
    "#1e2c28": "#ffffff",
    "#35473f": "#f3faf6",
    "#b3c0ba": "#c3d2ca",
    "#e0f5ec": T.PRO_YELLOW_BG,
    "#c6ecdb": "#d9f0e3",
    "#0e2b21": "#ffffff",
    "#2e7c5a": T.PRO_YELLOW_D,
    "#5fc79b": T.PRO_YELLOW,
    "#8a7c4a": T.PRO_YELLOW,
    "#2f7d5b": T.PRO_INK,
    "#b8622f": T.PRO_YELLOW_L,
    "#d6e0db": "#ffffff",
    "#0c2a20": T.PRO_INK,
    "#355247": T.PRO_INK2,
    "#5b7a6e": T.PRO_INK3,
}

# Tk 系统色（tk.Text / tk.Listbox 未显式设 bg 时走的就是这些）→ HUD 色。
# ⚠️ 这些不是 hex，是 Tk 的系统色名，cget 出来就是 "SystemWindow" 这种字符串。
_SYSTEM_COLOR_MAP = {
    "systemwindow": T.PRO_PANEL,
    "systemwindowtext": T.PRO_INK,
    "systembuttonface": T.PRO_PANEL,
    "systembuttontext": T.PRO_INK,
    "window": T.PRO_PANEL,
    "windowtext": T.PRO_INK,
    "background": T.PRO_PANEL,
    "foreground": T.PRO_INK,
    "buttonface": T.PRO_PANEL,
    "buttontext": T.PRO_INK,
    "highlight": T.PRO_YELLOW,
    "highlighttext": T.PRO_INK,
}

# 这些属性是「控件底 / 前景」类的，颜色映射只对它们生效
BG_OPTS = ("bg", "background", "fg", "foreground", "activebackground",
           "activeforeground", "selectbackground", "highlightbackground",
           "insertbackground", "disabledforeground", "troughcolor",
           "selectforeground", "disabledbackground")

_ATTR = "_pro_skin_orig"

# 令牌原值存档
_ORIG = {}
# 控件原色存档：id(widget) → {opt: value}
_WIDGET_ORIG = {}


def _color_map():
    """原色 → HUD 色。令牌原值 + 硬编码表 + 系统色表合并。

    🔴 两条纪律：
      1. **METAL_* 不参与** —— 它们是装饰色（上沿高光等），原值常常和
         BG / CARD 撞车（如 METAL_HI == "#ffffff"），参与映射会把整屏底色
         刷成金属色。
      2. **硬编码表优先**（setdefault）—— _EXTRA_COLOR_MAP 是页面里直接写的
         颜色，语义比令牌更明确，不能被同值的令牌覆盖。
    """
    m = dict(_EXTRA_COLOR_MAP)
    for name, hud in _TOKEN_MAP.items():
        if name.startswith("METAL_"):
            continue
        orig = _ORIG.get(name)
        if orig is None:
            continue
        if isinstance(orig, str) and isinstance(hud, str):
            m.setdefault(orig.lower(), hud)
    m.update(_SYSTEM_COLOR_MAP)
    return m


def _walk(widget, out):
    out.append(widget)
    for child in widget.winfo_children():
        _walk(child, out)


def _recolor_tree(root, mapping):
    """按 mapping 给控件树重着色；原色记在控件上。"""
    widgets = []
    _walk(root, widgets)
    for w in widgets:
        orig = getattr(w, _ATTR, None)
        if orig is None:
            orig = {}
            setattr(w, _ATTR, orig)
        for opt in BG_OPTS:
            try:
                cur = w.cget(opt)
            except Exception:
                continue
            if not isinstance(cur, str):
                continue
            new = mapping.get(cur.lower())
            if not new:
                continue
            orig.setdefault(opt, cur)
            try:
                w.configure(**{opt: new})
            except Exception:
                pass
        # Canvas 上手绘的元素（金属条 / 斜切按钮）无法靠 cget 换色，
        # 触发一次 Configure 让它们按新参数重画。
        if isinstance(w, tk.Canvas):
            try:
                w.event_generate("<Configure>")
            except Exception:
                pass
        # Treeview 的行底色走 tag（odd/even 斑马纹），不在控件选项里，
        # cget 拿不到 —— 必须单独刷 tag。
        if isinstance(w, ttk.Treeview):
            _recolor_tree_tags(w, mapping, orig)


def _recolor_tree_tags(tree, mapping, orig):
    """重着色 Treeview 的行 tag（斑马纹）。"""
    try:
        tags = tree.tag_configure("odd")
    except Exception:
        return
    if not isinstance(tags, dict):
        return
    for tag in ("odd", "even"):
        try:
            cfg = tree.tag_configure(tag)
        except Exception:
            continue
        if not isinstance(cfg, dict):
            continue
        for key in ("background", "foreground"):
            val = cfg.get(key)
            if not isinstance(val, str):
                continue
            new = mapping.get(val.lower())
            if not new:
                continue
            orig.setdefault("__tag__%s__%s" % (tag, key), val)
            try:
                tree.tag_configure(tag, **{key: new})
            except Exception:
                pass


def _restore_tree(root):
    """把重着色改过的控件还原。"""
    widgets = []
    _walk(root, widgets)
    for w in widgets:
        orig = getattr(w, _ATTR, None)
        if not orig:
            continue
        # Treeview 的行 tag 单独还原
        tag_items = [(k, v) for k, v in orig.items()
                     if k.startswith("__tag__")]
        for k, v in tag_items:
            try:
                _, tag, key = k.split("__")
                w.tag_configure(tag, **{key: v})
            except Exception:
                pass
        for opt, val in orig.items():
            if opt.startswith("__tag__"):
                continue
            try:
                w.configure(**{opt: val})
            except Exception:
                pass
        try:
            delattr(w, _ATTR)
        except Exception:
            pass
        if isinstance(w, tk.Canvas):
            try:
                w.event_generate("<Configure>")
            except Exception:
                pass


def apply(root=None):
    """切到 HUD 色板：令牌替换 + 老控件重着色。"""
    if not _ORIG:
        for name, val in _TOKEN_MAP.items():
            if hasattr(T, name):
                _ORIG[name] = getattr(T, name)
        for name, val in _TOKEN_MAP.items():
            if hasattr(T, name):
                try:
                    setattr(T, name, val)
                except Exception:
                    pass
    if root is not None:
        _recolor_tree(root, _color_map())


def reskin(root=None):
    """对**新建**的控件树补一次重着色。

    为什么要单独有这个入口：
        专业模式的页面是在换肤**之后**才新建的（先换肤、再建页，
        否则新控件会带着普通模式的绿白配色）。这些新控件创建时
        用的是**换肤后**的令牌，多数已经是 HUD 色；但仍有
        ① 硬编码色（页面里直接写的 hex）
        ② Tk 系统色（tk.Text / tk.Listbox 未设 bg 时的 SystemWindow）
        这两类漏网 —— 建完页面后补一次重着色即可收干净。
    """
    if not _ORIG:
        return
    if root is not None:
        _recolor_tree(root, _color_map())


def restore(root=None):
    """还原成普通模式色板。"""
    if root is not None:
        _restore_tree(root)
    for name, val in list(_ORIG.items()):
        try:
            setattr(T, name, val)
        except Exception:
            pass
    _ORIG.clear()


def is_pro():
    """当前是否处于专业模式色板。"""
    return bool(_ORIG)
