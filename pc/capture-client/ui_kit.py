# -*- coding: utf-8 -*-
"""
数据端界面工具箱（现代 · 简洁 · 淡绿 + 白 · 支持夜间模式）
=========================================================
只负责"长什么样"：色板、字体、圆角绘制、常用控件。
业务逻辑一律在 client_app.App，界面不碰。

设计要点
  · 两套色板 LIGHT / DARK，键名完全一致；换肤 = 换 C 字典 + 重建控件
  （Tk 的控件颜色在创建时固化，热切换只能重建，1 秒内完成）
  · 圆角一律 Canvas 平滑多边形绘制，卡片用 Panel（Canvas 垫底 + 内嵌 Frame）
  · 主色只给"主按钮 / 选中态 / 在线状态"，其余靠灰阶与留白分层
  · 数字用 Consolas，中文用微软雅黑
"""
from __future__ import annotations

import tkinter as tk
from tkinter import font as tkfont
from tkinter import ttk
from typing import Any, Callable, Dict, Optional

# ============================== 字体 ==============================
FONT = "Microsoft YaHei"
MONO = "Consolas"

F_DISPLAY = (FONT, 18, "bold")     # 页面主标题
F_TITLE = (FONT, 12, "bold")       # 卡片标题
F_BODY = (FONT, 10)
F_SMALL = (FONT, 9)
F_TINY = (FONT, 8)
F_NUM = (MONO, 20, "bold")         # 指标数字
F_NUM_S = (MONO, 11, "bold")

# ============================== 色板 ==============================
LIGHT: Dict[str, str] = {
    "bg": "#eef7f2",          # FROST --app 底
    "side": "#f7fbf9",        # 侧栏玻璃
    "card": "#ffffff",        # --glass 面板
    "well": "#f6fbf8",        # 内嵌面板
    "line": "#dceae2",
    "line_soft": "#edf5f0",
    "ink": "#0f1c17",         # --ink
    "ink2": "#33463f",        # --ink-2
    "ink3": "#5f7a70",        # --muted
    "ink4": "#8ba096",
    "brand": "#5fbf95",       # --accent
    "brand_hover": "#43b184",
    "brand_press": "#2f9370",
    "brand_soft": "#e6f6ee",
    "brand_soft2": "#d3eddf",
    "brand_ink": "#2f9370",
    "on_brand": "#06251a",    # --on-accent
    "ok": "#2f7d5b",
    "warn": "#b5732a",
    "err": "#cf4f44",
    "sel": "#e6f6ee",
    "row_alt": "#f6fbf8",
    "chip_bg": "#eef7f2",
}

DARK: Dict[str, str] = {
    "bg": "#070c09",
    "side": "#0a100d",
    "card": "#101a15",
    "well": "#14211a",
    "line": "#22332b",
    "line_soft": "#1a2921",
    "ink": "#e9f6ef",
    "ink2": "#adc9bc",
    "ink3": "#7c988b",
    "ink4": "#5f7a70",
    "brand": "#7fe0b0",
    "brand_hover": "#8fe8bd",
    "brand_press": "#4dbf92",
    "brand_soft": "#16291f",
    "brand_soft2": "#1d3a2b",
    "brand_ink": "#7fe0b0",
    "on_brand": "#041610",
    "ok": "#4dbf92",
    "warn": "#e5b072",
    "err": "#ec8177",
    "sel": "#16291f",
    "row_alt": "#14211a",
    "chip_bg": "#101a15",
}
C: Dict[str, str] = dict(LIGHT)
MODE = "light"


def set_mode(mode: str) -> str:
    """切换色板（light / dark）。只改模块级字典，控件需重建才生效。"""
    global MODE
    mode = "dark" if str(mode).lower() == "dark" else "light"
    MODE = mode
    C.clear()
    C.update(DARK if mode == "dark" else LIGHT)
    return MODE


def toggle_mode() -> str:
    return set_mode("light" if MODE == "dark" else "dark")


# ============================== 绘制 ==============================
def round_rect(cv: tk.Canvas, x1: float, y1: float, x2: float, y2: float,
               r: float = 16, **kw: Any) -> int:
    """圆角矩形（平滑多边形近似，r 自动收敛到半高/半宽）。"""
    r = max(0.0, min(float(r), (x2 - x1) / 2.0, (y2 - y1) / 2.0))
    pts = [x1 + r, y1, x2 - r, y1, x2, y1, x2, y1 + r,
           x2, y2 - r, x2, y2, x2 - r, y2, x1 + r, y2,
           x1, y2, x1, y2 - r, x1, y1 + r, x1, y1]
    return cv.create_polygon(pts, smooth=True, splinesteps=18, **kw)


def _measure(text: str, font: tuple) -> int:
    try:
        return tkfont.Font(family=font[0], size=font[1],
                           weight=(font[2] if len(font) > 2 else "normal")).measure(text)
    except Exception:
        return int(len(str(text)) * 9)


# ============================== 卡片 ==============================
class Panel(tk.Frame):
    """圆角面板：Canvas 画底，内嵌 body 放内容。

    用法与 Frame 一致：Panel(parent, radius=12) 后往 .body 里 pack。
    """

    def __init__(self, parent: Any, radius: int = 18, tint: str = "",
                 outline: str = "", pad: int = 0, **pack: Any) -> None:
        bg = parent.cget("bg") if hasattr(parent, "cget") else C["bg"]
        tk.Frame.__init__(self, parent, bg=bg, highlightthickness=0, bd=0)
        if pack:
            self.pack(**pack)
        self._radius = radius
        self._fill = tint
        self._outline = outline
        self._pad = pad
        self._cv = tk.Canvas(self, bg=bg, highlightthickness=0, bd=0)
        self._cv.place(x=0, y=0, relwidth=1, relheight=1)
        # body 用 pack 而不是 place：place 不影响父容器的请求尺寸，
        # 卡片会被压成 0 高（踩过一次）。
        self.body = tk.Frame(self, bg=self._bg())
        self.body.pack(fill="both", expand=True,
                       padx=max(1, pad), pady=max(1, pad))
        self.bind("<Configure>", lambda _e: self._paint())

    def _bg(self) -> str:
        return self._fill or C["card"]

    def _paint(self) -> None:
        w, h = self.winfo_width(), self.winfo_height()
        if w <= 1 or h <= 1:
            return
        cv = self._cv
        cv.delete("all")
        edge = self._outline or C["line"]
        round_rect(cv, 0, 0, w, h, self._radius, fill=edge, outline="")
        round_rect(cv, 1, 1, w - 1, h - 1, max(1, self._radius - 1),
                   fill=self._bg(), outline="")

    def set_fill(self, color: str) -> None:
        self._fill = color
        self.body.configure(bg=color)
        self._paint()


class Card(Panel):
    """带标题的面板：标题行 + 内容区 body。"""

    def __init__(self, parent: Any, title: str = "", sub: str = "",
                 right: Optional[Callable[[tk.Frame], None]] = None,
                 **kw: Any) -> None:
        Panel.__init__(self, parent, radius=14, pad=14, **kw)
        inner = tk.Frame(self.body, bg=C["card"])
        inner.pack(fill="both", expand=True, padx=6, pady=(0, 2))
        if title:
            head = tk.Frame(inner, bg=C["card"])
            head.pack(fill="x", pady=(0, 10))
            tk.Label(head, text=title, bg=C["card"], fg=C["ink"],
                     font=F_TITLE, anchor="w").pack(side="left")
            if sub:
                tk.Label(head, text=sub, bg=C["card"], fg=C["ink3"],
                         font=F_TINY, anchor="w").pack(side="left", padx=(8, 0))
            if right:
                holder = tk.Frame(head, bg=C["card"])
                holder.pack(side="right")
                right(holder)
        self.inner = inner
        self.body = tk.Frame(inner, bg=C["card"])
        self.body.pack(fill="both", expand=True)


class StatCard(Panel):
    """指标卡：小标题 + 大号等宽数字 + 单位。"""

    def __init__(self, parent: Any, label: str, value: str = "—",
                 unit: str = "", accent: str = "") -> None:
        Panel.__init__(self, parent, radius=18, pad=14)
        box = tk.Frame(self.body, bg=C["card"])
        box.pack(fill="both", expand=True, padx=2, pady=(0, 1))
        row = tk.Frame(box, bg=C["card"])
        row.pack(fill="x")
        self._dot = tk.Canvas(row, width=6, height=6, bg=C["card"],
                              highlightthickness=0, bd=0)
        self._dot.pack(side="left", padx=(0, 6), pady=(2, 0))
        self._dot_id = self._dot.create_oval(0, 0, 6, 6,
                                             fill=accent or C["brand"], outline="")
        self.lbl = tk.Label(row, text=label, bg=C["card"], fg=C["ink3"],
                            font=F_SMALL, anchor="w")
        self.lbl.pack(side="left")
        num = tk.Frame(box, bg=C["card"])
        num.pack(fill="x", pady=(4, 0))
        self.val = tk.Label(num, text=value, bg=C["card"], fg=C["ink"],
                            font=F_NUM, anchor="w")
        self.val.pack(side="left")
        self.unit = tk.Label(num, text=unit, bg=C["card"], fg=C["ink3"],
                             font=F_SMALL, anchor="w")
        self.unit.pack(side="left", padx=(5, 0), pady=(7, 0))

    def set(self, value: Any, color: str = "", unit: Optional[str] = None) -> None:
        try:
            self.val.configure(text=str(value), fg=color or C["ink"])
            if unit is not None:
                self.unit.configure(text=unit)
            col = color or C["brand"]
            self._dot.itemconfigure(self._dot_id, fill=col)
        except Exception:
            pass


# ============================== 按钮 ==============================
class Btn(tk.Canvas):
    """圆角按钮。kind: primary（绿实底）/ secondary（白底描边）/ ghost（无底）。"""

    def __init__(self, parent: Any, text: str, command: Optional[Callable] = None,
                 kind: str = "secondary", width: Optional[int] = None,
                 height: int = 32, font: tuple = F_BODY) -> None:
        bg = parent.cget("bg") if hasattr(parent, "cget") else C["bg"]
        self._text = text
        self._cmd = command
        self._kind = kind
        self._font = font
        self._ph = height
        self._pw = width or max(64, _measure(text, font) + 30)
        self._state = "normal"
        self._hover = False
        tk.Canvas.__init__(self, parent, width=self._pw, height=self._ph,
                          bg=bg, highlightthickness=0, bd=0, cursor="hand2")
        self.bind("<Configure>", lambda _e: self._draw())
        self.bind("<Enter>", self._enter)
        self.bind("<Leave>", self._leave)
        self.bind("<Button-1>", self._press)
        self.bind("<ButtonRelease-1>", self._release)
        self._draw()

    # --- 配色 ---
    def _palette(self):
        if self._state == "disabled":
            return C["line_soft"], C["ink4"], ""
        if self._kind == "primary":
            fill = C["brand_press"] if self._pressed else (
                C["brand_hover"] if self._hover else C["brand"])
            return fill, C["on_brand"], ""
        if self._kind == "ghost":
            fill = C["brand_soft"] if self._hover else ""
            return fill, C["brand_ink"], ""
        if self._kind == "danger":
            fill = C["brand_soft"] if self._hover else C["card"]
            return fill, C["err"], C["line"]
        fill = C["brand_soft"] if self._hover else C["card"]
        return fill, C["ink"], C["line"]

    _pressed = False

    def _draw(self) -> None:
        w, h = self.winfo_width(), self.winfo_height()
        if w <= 1:
            w, h = self._pw, self._ph
        self.delete("all")
        fill, fg, outline = self._palette()
        if fill:
            r = min(9, h // 2 - 1)
            if outline:
                round_rect(self, 0, 0, w, h, r, fill=outline, outline="")
                round_rect(self, 1, 1, w - 1, h - 1, max(1, r - 1),
                           fill=fill, outline="")
            else:
                round_rect(self, 0, 0, w, h, r, fill=fill, outline="")
        self.create_text(w / 2, h / 2 + 1, text=self._text, fill=fg,
                         font=self._font)

    # --- 交互 ---
    def _enter(self, _e=None) -> None:
        if self._state == "disabled":
            return
        self._hover = True
        self.configure(cursor="hand2")
        self._draw()

    def _leave(self, _e=None) -> None:
        self._hover = False
        self._pressed = False
        self._draw()

    def _press(self, _e=None) -> None:
        if self._state == "disabled":
            return
        self._pressed = True
        self._draw()

    def _release(self, _e=None) -> None:
        if self._state == "disabled":
            return
        self._pressed = False
        self._draw()
        if self._cmd:
            try:
                self._cmd()
            except Exception:
                pass

    # --- 兼容 tk 控件 ---
    def configure(self, **kw):  # noqa: D401 - tk 兼容
        if "text" in kw:
            self._text = kw.pop("text")
            self._pw = max(64, _measure(self._text, self._font) + 30)
            try:
                tk.Canvas.configure(self, width=self._pw)
            except Exception:
                pass
        if "state" in kw:
            self._state = kw.pop("state")
        if kw:
            tk.Canvas.configure(self, **kw)
        self._draw()

    config = configure


# ============================== 状态胶囊 ==============================
class Chip(tk.Canvas):
    """状态胶囊：一个柔和色点 + 文字，浅色底，无描边。"""

    def __init__(self, parent: Any, text: str, min_width: int = 0) -> None:
        bg = parent.cget("bg") if hasattr(parent, "cget") else C["bg"]
        self._text = text
        self._level = ""
        self._min = min_width
        self._font = F_SMALL
        self._ph = 26
        self._pw = max(min_width, _measure(text, self._font) + 34)
        tk.Canvas.__init__(self, parent, width=self._pw, height=self._ph,
                          bg=bg, highlightthickness=0, bd=0)
        self.bind("<Configure>", lambda _e: self._draw())
        self._draw()

    def _dot_color(self) -> str:
        return {"ok": C["ok"], "warn": C["warn"], "err": C["err"]}.get(
            self._level, C["ink4"])

    def _draw(self) -> None:
        w = self.winfo_width() or self._pw
        h = self._ph
        self.delete("all")
        round_rect(self, 0.5, 0.5, w - 0.5, h - 0.5, h / 2,
                   fill=C["chip_bg"], outline=C["chip_bg"], width=1)
        self.create_oval(10, h / 2 - 3, 16, h / 2 + 3,
                         fill=self._dot_color(), outline="")
        self.create_text(22, h / 2 + 1, text=self._text, anchor="w",
                         fill=C["ink2"] if self._level else C["ink3"],
                         font=self._font)

    def set(self, text: str, level: str = "") -> None:
        self._text = text
        self._level = level
        need = max(self._min, _measure(text, self._font) + 34)
        if abs(need - self._pw) > 2:
            self._pw = need
            try:
                self.configure(width=need)
            except Exception:
                pass
        self._draw()


# ============================== 侧栏导航项 ==============================
class NavItem(tk.Canvas):
    """侧栏导航：整块圆角 pill，选中时浅绿底 + 绿字 + 左侧短竖条。"""

    def __init__(self, parent: Any, text: str, icon: str,
                 command: Optional[Callable] = None) -> None:
        bg = parent.cget("bg") if hasattr(parent, "cget") else C["side"]
        self._text = text
        self._icon = icon
        self._cmd = command
        self._active = False
        self._hover = False
        tk.Canvas.__init__(self, parent, height=38, bg=bg,
                          highlightthickness=0, bd=0, cursor="hand2")
        self.bind("<Configure>", lambda _e: self._draw())
        self.bind("<Enter>", lambda _e: self._set_hover(True))
        self.bind("<Leave>", lambda _e: self._set_hover(False))
        self.bind("<Button-1>", lambda _e: self._cmd() if self._cmd else None)

    def _set_hover(self, on: bool) -> None:
        self._hover = on
        self._draw()

    def set_active(self, on: bool) -> None:
        self._active = on
        self._draw()

    def _draw(self) -> None:
        w, h = self.winfo_width(), self.winfo_height()
        if w <= 1:
            return
        self.delete("all")
        if self._active:
            round_rect(self, 0, 2, w - 6, h - 2, 14,
                       fill=C["brand_soft"], outline=C["brand_soft"], width=1)
            self.create_rectangle(0, h / 2 - 9, 3, h / 2 + 9,
                                  fill=C["brand"], outline="")
            fg, icon_fg = C["brand_ink"], C["brand"]
            weight = "bold"
        elif self._hover:
            round_rect(self, 0, 2, w - 6, h - 2, 14,
                       fill=C["line_soft"], outline=C["line_soft"], width=1)
            fg, icon_fg, weight = C["ink"], C["ink2"], "normal"
        else:
            fg, icon_fg, weight = C["ink2"], C["ink3"], "normal"
        self.create_text(18, h / 2, text=self._icon, anchor="w",
                         fill=icon_fg, font=(FONT, 10))
        self.create_text(40, h / 2 + 1, text=self._text, anchor="w",
                         fill=fg, font=(FONT, 9, weight))


# ============================== 勾选 ==============================
class Check(tk.Canvas):
    """自绘勾选：16×16 圆角方框 + 白勾，选中填主色。"""

    def __init__(self, parent: Any, text: str, value: bool = True,
                 command: Optional[Callable] = None, font: tuple = F_SMALL) -> None:
        bg = parent.cget("bg") if hasattr(parent, "cget") else C["card"]
        self._text = text
        self._on = bool(value)
        self._cmd = command
        self._font = font
        self._bw = max(80, 24 + _measure(text, font) + 6)
        tk.Canvas.__init__(self, parent, width=self._bw, height=24, bg=bg,
                          highlightthickness=0, bd=0, cursor="hand2")
        self.bind("<Configure>", lambda _e: self._draw())
        self.bind("<Button-1>", self._click)
        self._draw()

    def _draw(self) -> None:
        w = self.winfo_width() or self._bw
        self.delete("all")
        x, y = 1, 4
        if self._on:
            round_rect(self, x, y, x + 16, y + 16, 5,
                       fill=C["brand"], outline=C["brand"], width=1)
            self.create_line(x + 4, y + 8, x + 7, y + 11.5, x + 12.5, y + 5,
                             fill=C["on_brand"], width=2, capstyle="round",
                             joinstyle="round")
        else:
            round_rect(self, x, y, x + 16, y + 16, 5,
                       fill=C["card"], outline=C["line"], width=1)
        self.create_text(24, 12, text=self._text, anchor="w",
                         fill=C["ink2"] if self._on else C["ink3"],
                         font=self._font)

    def _click(self, _e=None) -> None:
        self._on = not self._on
        self._draw()
        if self._cmd:
            try:
                self._cmd()
            except Exception:
                pass

    def get(self) -> bool:
        return self._on

    def set(self, value: bool) -> None:
        self._on = bool(value)
        self._draw()


# ============================== 日志 / 文本面板 ==============================
class LogView(tk.Frame):
    """内嵌浅色面板 + 无边框文本 + 细滚动条。"""

    def __init__(self, parent: Any, height: int = 12, mono: bool = True,
                 wrap: str = "word") -> None:
        bg = parent.cget("bg") if hasattr(parent, "cget") else C["card"]
        tk.Frame.__init__(self, parent, bg=bg, highlightthickness=0, bd=0)
        self.canvas = tk.Canvas(self, bg=bg, highlightthickness=0, bd=0)
        self.canvas.pack(fill="both", expand=True)
        self.txt = tk.Text(self.canvas, height=height, wrap=wrap, bd=0,
                           relief="flat", bg=C["well"], fg=C["ink2"],
                           font=(MONO if mono else FONT, 9), padx=12, pady=10,
                           insertbackground=C["brand"],
                           selectbackground=C["brand_soft2"],
                           selectforeground=C["ink"], spacing1=2, spacing3=2,
                           state="disabled")
        self._pwin = self.canvas.create_window(0, 0, window=self.txt,
                                              anchor="nw", tags="txt")
        self.vs = ttk.Scrollbar(self.canvas, orient="vertical",
                                command=self.txt.yview, style="Thin.Vertical.TScrollbar")
        self._sb = self.canvas.create_window(0, 0, window=self.vs,
                                             anchor="ne", tags="sb")
        self.txt.configure(yscrollcommand=self.vs.set)
        self.canvas.bind("<Configure>", self._resize)

    def _resize(self, e) -> None:
        pad = 10
        self.canvas.coords("txt", pad, pad)
        self.canvas.itemconfigure("txt", width=max(1, e.width - pad * 2 - 8),
                                  height=max(1, e.height - pad * 2))
        self.canvas.coords("sb", e.width - 2, pad)
        self.canvas.itemconfigure("sb", height=max(1, e.height - pad * 2))

    # 常用代理
    def tag_configure(self, *a, **kw) -> None:
        self.txt.tag_configure(*a, **kw)

    def configure_text(self, **kw) -> None:
        self.txt.configure(**kw)

    def see(self, index: str) -> None:
        self.txt.see(index)


# ============================== 表格 ==============================
class Table(tk.Frame):
    """无边框表格：表头弱色小字，行高 30，极淡斑马纹。"""

    def __init__(self, parent: Any, columns, height: int = 12,
                 export: bool = False, export_name: str = "数据") -> None:
        bg = parent.cget("bg") if hasattr(parent, "cget") else C["card"]
        tk.Frame.__init__(self, parent, bg=bg, highlightthickness=0, bd=0)
        self.columns = columns
        self._rows = []
        self._sig = None
        self.export_name = export_name

        bar = tk.Frame(self, bg=bg)
        self.bar = bar
        self.lbl_count = tk.Label(bar, text="共 0 行", bg=bg, fg=C["ink3"],
                                  font=F_TINY, anchor="w")
        self.actions = tk.Frame(bar, bg=bg)
        self.actions.pack(side="right")
        if export:
            Btn(bar, "导出 Excel", self.export_excel, kind="ghost",
                height=26, font=F_SMALL).pack(side="right")
        self.lbl_count.pack(side="left", pady=(0, 8))
        bar.pack(fill="x", side="top")

        self.tree = ttk.Treeview(self, columns=[c[0] for c in columns],
                                 show="headings", height=height,
                                 selectmode="browse")
        for key, title, width, anchor in columns:
            self.tree.heading(key, text=title, anchor="w")
            self.tree.column(key, width=width, anchor=anchor,
                             stretch=(key == columns[-1][0]), minwidth=50)
        self.vs = ttk.Scrollbar(self, orient="vertical", command=self.tree.yview,
                                style="Thin.Vertical.TScrollbar")
        self.tree.configure(yscrollcommand=self.vs.set)
        self.vs.pack(side="right", fill="y", padx=(8, 0))
        self.tree.pack(side="left", fill="both", expand=True)

    # --- 数据 ---
    def _rows_sig(self, rows):
        keys = [c[0] for c in self.columns]
        try:
            return tuple(tuple(str(r.get(k, "")) for k in keys) for r in rows)
        except Exception:
            return None

    def set_rows(self, rows) -> None:
        rows = list(rows or [])
        sig = self._rows_sig(rows)
        if sig == self._sig and len(self.tree.get_children()) == len(rows):
            self._rows = rows
            return
        self._sig = sig
        self._rows = rows
        self.tree.delete(*self.tree.get_children())
        for i, r in enumerate(rows):
            vals = [r.get(c[0], "") for c in self.columns]
            tag = "odd" if i % 2 else "even"
            self.tree.insert("", "end", values=vals, tags=(tag,))
        self.lbl_count.configure(text="共 %d 行" % len(rows))

    def export_excel(self) -> None:
        if not self._rows:
            return
        try:
            from tkinter import filedialog
            import xlsxlite
            path = filedialog.asksaveasfilename(
                parent=self.winfo_toplevel(), title="导出 Excel",
                defaultextension=".xlsx",
                initialfile="%s.xlsx" % self.export_name,
                filetypes=[("Excel 工作簿", "*.xlsx")])
            if not path:
                return
            headers = [c[1] for c in self.columns]
            body = [[r.get(c[0], "") for c in self.columns] for r in self._rows]
            xlsxlite.write_xlsx(path, headers, body, sheet_name=self.export_name,
                                widths=[c[2] for c in self.columns])
        except Exception:
            pass


# ============================== ttk 样式 ==============================
def apply(root: tk.Misc) -> None:
    """把 ttk 控件（表格、滚动条、输入框、下拉、勾选）统一到当前色板。"""
    st = ttk.Style()
    try:
        st.theme_use("clam")
    except Exception:
        pass

    st.configure(".", background=C["bg"], foreground=C["ink"], font=F_BODY)

    # 表格：无外框、行高 30、表头弱色
    try:
        st.layout("Treeview", [("Treeview.treearea", {"sticky": "nswe"})])
    except Exception:
        pass
    st.configure("Treeview", background=C["card"], fieldbackground=C["card"],
                 foreground=C["ink2"], rowheight=30, borderwidth=0,
                 font=F_BODY)
    st.map("Treeview",
           background=[("selected", C["brand_soft"])],
           foreground=[("selected", C["brand_ink"])])
    st.configure("Treeview.Heading", background=C["card"],
                 foreground=C["ink2"], relief="flat",
                 font=(FONT, 8, "bold"), padding=(8, 7))
    st.map("Treeview.Heading", background=[("active", C["card"])])

    # 细滚动条
    for orient in ("Vertical", "Horizontal"):
        name = "Thin.%s.TScrollbar" % orient
        st.configure(name, background=C["line"], troughcolor=C["card"],
                     bordercolor=C["card"], lightcolor=C["line"],
                     darkcolor=C["line"], arrowcolor=C["ink3"],
                     arrowsize=9, gripcount=0)
        st.map(name, background=[("active", C["ink4"])])

    st.configure("TEntry", fieldbackground=C["well"], foreground=C["ink"],
                 bordercolor=C["line"], lightcolor=C["line"],
                 darkcolor=C["line"], insertcolor=C["brand"], padding=6)
    st.map("TEntry", bordercolor=[("focus", C["brand"])])

    st.configure("TCombobox", fieldbackground=C["well"], background=C["well"],
                 foreground=C["ink"], arrowcolor=C["ink2"],
                 bordercolor=C["line"], lightcolor=C["line"],
                 darkcolor=C["line"], padding=5)
    st.map("TCombobox",
           fieldbackground=[("readonly", C["well"])],
           foreground=[("readonly", C["ink"])],
           bordercolor=[("focus", C["brand"])])
    try:
        root.option_add("*TCombobox*Listbox.background", C["card"])
        root.option_add("*TCombobox*Listbox.foreground", C["ink"])
        root.option_add("*TCombobox*Listbox.selectBackground", C["brand_soft"])
        root.option_add("*TCombobox*Listbox.selectForeground", C["brand_ink"])
    except Exception:
        pass

    st.configure("TCheckbutton", background=C["card"], foreground=C["ink2"],
                 font=F_SMALL, indicatorcolor=C["card"])
    st.map("TCheckbutton", background=[("active", C["card"])])
