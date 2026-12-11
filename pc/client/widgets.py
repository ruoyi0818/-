# -*- coding: utf-8 -*-
"""通用原生控件：卡片、统计块、数据表、工具条、柱状图、异步任务。"""

import tkinter as tk
import queue
import threading
import time
import traceback

from tkinter import ttk
from . import theme as T


# ============================== 异步 ==============================
# tkinter 的 after() 只能在主线程调用。后台线程把回调塞进队列，
# 由主线程上的 _pump() 定时取出执行 —— 这是唯一稳妥的跨线程回 UI 方式。
_UIQ = queue.Queue()
_UI_ROOT = [None]


def bind_ui(root):
    """在主线程调用一次：绑定 Tk 根窗口并启动回调泵。"""
    _UI_ROOT[0] = root
    _pump()


def _pump():
    did = False
    for _ in range(64):
        try:
            fn = _UIQ.get_nowait()
        except queue.Empty:
            break
        did = True
        try:
            fn()
        except Exception:
            traceback.print_exc()
    root = _UI_ROOT[0]
    if root is not None:
        # 队列空时放慢轮询：这个泵全程常驻，50ms 空转每秒要唤醒主线程 20 次，
        # 和页面自身的秒级定时器叠加会造成持续卡顿。有回调时仍保持 50ms 响应。
        try:
            root.after(50 if did else 150, _pump)
        except Exception:
            pass


def run_async(widget, work, done=None, fail=None):
    """在后台线程跑 work()，结果回到主线程交给 done(result)。

    widget 参数保留是为了调用点语义清晰（用哪个控件触发的），
    实际调度统一走主线程队列。

    页面可能在请求返回前就被切走销毁（用户快速翻页），此时回调里的
    控件已经不存在，直接操作会抛 TclError 并在 stderr 里刷栈。
    这里在执行回调前先确认 widget 还活着，死了就静默丢弃结果。
    """
    def _alive():
        try:
            return bool(widget.winfo_exists())
        except Exception:
            return False

    def _runner():
        try:
            result = work()
        except Exception as e:
            _UIQ.put(lambda err=e: (fail(err) if fail else _default_fail(widget, err))
                     if _alive() else None)
            return
        if done:
            _UIQ.put(lambda: done(result) if _alive() else None)

    t = threading.Thread(target=_runner)
    t.daemon = True
    t.start()
    return t


def _default_fail(widget, err):
    try:
        toast(widget, str(err), kind="err")
    except Exception:
        traceback.print_exc()


# ============================== 终末地风格控件 ==============================
class CutButton(tk.Canvas):
    """45° 斜切角按钮，**金属渐变面**。

    Tk 没有 CSS clip-path，斜切只能用 Canvas 画多边形实现；
    金属感则靠「上沿白色高光 + 中段亮面 + 下沿暗边」的竖向渐变近似。
    切角模式：
      "both"  左上 + 右下对角切（默认）
      "left"  仅左上切
      "right" 仅右下切
      "none"  不切（退化成矩形）
    """

    def __init__(self, parent, text, command=None, bg=None, fg=None, hover=None,
                 font=None, width=None, height=26, cut=None, mode="both",
                 disabled=False, grad=None, metal=True, **pack):
        self._text = text
        self._cmd = command
        self._bg = bg if bg is not None else T.BRAND
        self._fg = fg if fg is not None else T.ON_BRAND
        self._hover = hover if hover is not None else T.BRAND_D
        self._font = font or T.F_BODY
        self._cut = T.CUT if cut is None else cut
        self._mode = mode
        self._disabled = disabled
        # ⚠️ 不能叫 self._w —— tkinter 用 _w 存控件路径名（字符串），
        #    Widget.__init__ 会覆盖它，导致宽高变成字符串而崩。
        self._width = width or 96
        self._height = height
        self._metal = metal
        # 渐变色组：显式指定 > 由底色推导
        if grad is not None:
            self._grad = tuple(grad)
        elif metal:
            self._grad = T.METAL_GREEN if self._bg == T.BRAND else T.metal_of(self._bg)
        else:
            self._grad = None

        tk.Canvas.__init__(self, parent, width=self._width, height=self._height,
                          bg=parent.cget("bg"), highlightthickness=0, bd=0,
                          cursor="arrow" if disabled else "hand2")
        if pack:
            self.pack(**pack)
        self.bind("<Configure>", lambda e: self._draw())
        self.bind("<Enter>", self._on_enter)
        self.bind("<Leave>", self._on_leave)
        self.bind("<Button-1>", self._on_click)
        self._draw()

    # --- 绘制 ---
    def _points(self, w, h):
        c = self._cut
        if self._mode == "none" or c <= 0:
            return [(0, 0), (w, 0), (w, h), (0, h)]
        if self._mode == "left":
            return [(c, 0), (w, 0), (w, h), (0, h), (0, c)]
        if self._mode == "right":
            return [(0, 0), (w, 0), (w, h - c), (w - c, h), (0, h)]
        # both：左上 + 右下对角切
        return [(c, 0), (w, 0), (w, h - c), (w - c, h), (0, h), (0, c)]

    def _draw(self, hot=False):
        self.delete("all")
        w = max(1, self.winfo_width())
        h = max(1, self.winfo_height())
        if w <= 2 or h <= 2:
            w, h = self._width, self._height
        if self._disabled:
            self.create_polygon(self._points(w, h), fill=T.DIS_BG, outline="")
            self.create_text(w / 2, h / 2, text=self._text, fill=T.DIS_FG,
                             font=self._font)
            return

        pts = self._points(w, h)
        # 【MINT】圆角模式：平色 + 圆角，hover 提亮一档（比金属渐变更简约）
        if getattr(T, "RADIUS", 0) > 0:
            base = self._bg
            col = T.shade(base, 0.10) if hot else base
            edge = T.shade(base, -0.10) if not hot else T.shade(base, -0.18)
            T.round_rect(self, 1, 1, w - 1, h - 1, T.RADIUS, fill=col, outline=edge)
            self.create_text(w / 2, h / 2, text=self._text, fill=self._fg,
                             font=self._font)
            return
        if self._grad and self._metal:
            # 金属渐变面（hover 时整体提亮一档）
            if hot:
                grad = tuple(T.shade(c, 0.10) for c in self._grad)
            else:
                grad = self._grad
            T.metal_polygon(self, pts, colors=grad, steps=max(12, min(h, 40)))
        else:
            color = self._hover if hot else self._bg
            self.create_polygon(pts, fill=color, outline="")
        self.create_text(w / 2, h / 2, text=self._text, fill=self._fg,
                         font=self._font)

    def _on_enter(self, _e=None):
        if not self._disabled:
            self._draw(hot=True)

    def _on_leave(self, _e=None):
        self._draw(hot=False)

    def _on_click(self, _e=None):
        if self._disabled:
            return
        if self._cmd:
            try:
                self._cmd()
            except Exception:
                traceback.print_exc()

    # tk.Button 兼容层：调用方普遍用 .configure(state=..., text=...)
    def configure(self, cnf=None, **kw):
        if cnf is not None and not kw:
            return tk.Canvas.configure(self, cnf)
        if "text" in kw:
            self.set_text(kw.pop("text"))
        if "state" in kw:
            self.set_enabled(kw.pop("state") != "disabled")
        if kw:
            tk.Canvas.configure(self, **kw)
        return self

    config = configure

    def set_text(self, text):
        self._text = text
        self._draw()

    def set_enabled(self, on=True):
        self._disabled = not on
        self.configure(cursor="arrow" if not on else "hand2")
        self._draw()

    def set_skin(self, bg=None, fg=None, grad=None):
        """换底色 / 字色（金属渐变会跟着重算）。

        configure() 只认 text / state —— Canvas 没有 bg/fg 属性，
        直接传会抛 TclError，所以换肤要走这里。
        """
        if bg is not None:
            self._bg = bg
        if fg is not None:
            self._fg = fg
        if grad is not None:
            self._grad = tuple(grad)
        elif self._metal:
            self._grad = T.METAL_GREEN if self._bg == T.BRAND else T.metal_of(self._bg)
        self._draw()


def cut_tag(parent, text, color=None, fg=None, size=None):
    """斜切小金属标签，用于卡片内的状态标记。"""
    c = color if color is not None else T.BRAND
    f = fg if fg is not None else T.ON_BRAND
    return CutButton(parent, text, bg=c, fg=f, font=size or T.F_TINY,
                     width=max(34, 8 * len(str(text)) + 12), height=17,
                     cut=5, mode="both", grad=T.metal_of(c))


def tech_title(parent, text, sub="", color=None):
    """带绿色 "//" 前缀的标题行。"""
    c = color if color is not None else T.BRAND_D
    row = tk.Frame(parent, bg=T.CARD)
    tk.Label(row, text="//", bg=T.CARD, fg=c, font=(T.FONT, 10, "bold")).pack(
        side="left", padx=(0, 3))
    tk.Label(row, text=text, bg=T.CARD, fg=T.INK,
             font=(T.FONT, 10, "bold"), anchor="w").pack(side="left")
    if sub:
        tk.Label(row, text=sub, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                 anchor="w").pack(side="left", padx=(8, 0))
    return row


# ============================== 提示条 ==============================
_TOASTS = {}


def toast(root, text, kind="info", ms=2600):
    """非阻塞气泡提示，贴在主窗口底部居中。

    深墨绿金属底 + 彩色描边 —— 全局唯一保留深色的控件，
    给浅色界面留一个对比度锚点。
    """
    top = root.winfo_toplevel()
    colors = {
        "info": (T.DEEP, T.DEEP2, T.INFO_ON_DEEP),
        "ok": (T.DEEP, T.DEEP2, T.POS_ON_DEEP),
        "err": (T.DEEP, T.DEEP2, T.WARN_ON_DEEP),
    }
    fg, bg, bd = colors.get(kind, colors["info"])

    old = _TOASTS.pop(id(top), None)
    if old is not None:
        try:
            old.destroy()
        except Exception:
            pass

    wrap = tk.Frame(top, bg=bg, highlightthickness=1, highlightbackground=bd)
    tk.Label(wrap, text=text, bg=bg, fg=fg, font=T.F_BODY,
             padx=14, pady=7, wraplength=520, justify="left").pack()
    wrap.place(relx=0.5, rely=1.0, anchor="s", y=-26)
    wrap.lift()
    _TOASTS[id(top)] = wrap

    def _kill():
        try:
            wrap.destroy()
        except Exception:
            pass
        _TOASTS.pop(id(top), None)

    top.after(ms, _kill)


# ============================== 页面基类 ==============================
class Page(tk.Frame):
    """所有业务页面的基类。

    生命周期：on_show() 在每次切换到本页时调用（首次进入也会调用）。
    子类一般在这里发起数据加载，并用 self.dirty 控制是否重复加载。
    """
    title = "页面"
    subtitle = ""

    def __init__(self, parent, app):
        tk.Frame.__init__(self, parent, bg=T.BG)
        self.app = app                      # ClientShell：导航、登录、打开网页
        self.host = getattr(app, "app", app)  # AssistantApp：进程、配置、托盘
        self.api = app.api
        self.loaded = False
        self._loading = False
        self.build()

    # --- 子类实现 ---
    def build(self):
        pass

    def on_show(self):
        pass

    def refresh(self):
        pass

    # --- 工具 ---
    def toast(self, text, kind="info"):
        toast(self.winfo_toplevel(), text, kind)

    def busy(self, on=True):
        self._loading = on
        try:
            self.app.set_loading(on)
        except Exception:
            pass

    def scroll_body(self):
        """返回一个可纵向滚动的容器，页面内容多时用。"""
        return ScrollFrame(self)


class ScrollFrame(tk.Frame):
    """Canvas + 内嵌 Frame 的滚动容器。"""

    def __init__(self, parent, bg=None):
        tk.Frame.__init__(self, parent, bg=bg or T.BG)
        self.canvas = tk.Canvas(self, bg=bg or T.BG, highlightthickness=0, bd=0)
        self.vs = ttk.Scrollbar(self, orient="vertical", command=self.canvas.yview)
        self.canvas.configure(yscrollcommand=self.vs.set)
        self.canvas.pack(side="left", fill="both", expand=True)
        self.vs.pack(side="right", fill="y")

        self.body = tk.Frame(self.canvas, bg=bg or T.BG)
        self._win = self.canvas.create_window((0, 0), window=self.body, anchor="nw")

        self.body.bind("<Configure>", self._on_body)
        self.canvas.bind("<Configure>", self._on_canvas)
        self.canvas.bind_all("<MouseWheel>", self._on_wheel, add="+")

    def _on_body(self, e=None):
        self.canvas.configure(scrollregion=self.canvas.bbox("all"))

    def _on_canvas(self, e):
        self.canvas.itemconfigure(self._win, width=e.width)

    def _on_wheel(self, e):
        try:
            if not self.winfo_ismapped():
                return
            x, y = self.winfo_pointerxy()
            w = self.winfo_containing(x, y)
            node = w
            while node is not None:
                if node is self:
                    self.canvas.yview_scroll(int(-1 * (e.delta / 120)), "units")
                    return
                node = getattr(node, "master", None)
        except Exception:
            pass


# ============================== 统计块 ==============================
class StatCard(tk.Frame):
    """指标卡：白色面板 + 顶部金属压条 + 等宽大数字。"""

    def __init__(self, parent, label, value="—", unit="", accent=None):
        accent = accent if accent is not None else T.BRAND
        tk.Frame.__init__(self, parent, bg=T.CARD, highlightthickness=1,
                          highlightbackground=T.LINE)
        # 顶部金属压条：上沿白高光 + 中段本色 + 下沿暗边
        self._bar = tk.Canvas(self, width=1, height=4, bg=T.CARD,
                              highlightthickness=0, bd=0)
        self._bar.pack(fill="x")
        self._bar.bind("<Configure>", lambda e: self._paint_bar(accent))
        self._accent = accent
        pad = tk.Frame(self, bg=T.CARD)
        pad.pack(fill="both", expand=True, padx=13, pady=(9, 10))

        self.lbl = tk.Label(pad, text=label, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                            anchor="w")
        self.lbl.pack(fill="x")

        row = tk.Frame(pad, bg=T.CARD)
        row.pack(fill="x", pady=(3, 0))
        self.val = tk.Label(row, text=value, bg=T.CARD, fg=T.INK,
                            font=T.F_NUM_MONO, anchor="w")
        self.val.pack(side="left")
        self.unit = tk.Label(row, text=unit, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                             anchor="w")
        self.unit.pack(side="left", padx=(4, 0), pady=(9, 0))

    def _paint_bar(self, accent=None):
        accent = accent or self._accent
        c = self._bar
        w = max(1, c.winfo_width())
        c.delete("all")
        T.metal_strip(c, 0, 0, w, 4, colors=T.metal_of(accent), steps=4)

    def set(self, value, unit=None, accent=None):
        self.val.configure(text=str(value))
        if unit is not None:
            self.unit.configure(text=unit)
        if accent:
            self.val.configure(fg=accent)


# ============================== 数据表 ==============================
class DataTable(tk.Frame):
    """Treeview 封装：列定义、斑马纹、点击表头排序、双击回调。

    columns: [(key, 显示名, 宽度, 对齐), ...]
    每张表自带「导出 Excel」按钮（表头行右侧），把当前表格数据写成 xlsx。
    """

    def __init__(self, parent, columns, height=14, on_double=None,
                 on_select=None, sortable=True, export_name=None):
        tk.Frame.__init__(self, parent, bg=T.CARD)
        self.columns = columns
        self.on_double = on_double
        self.on_select = on_select
        self.sortable = sortable
        self.export_name = export_name or "数据导出"
        self._rows = []
        self._sort_key = None
        self._sort_desc = False
        self._sig = None

        keys = [c[0] for c in columns]
        self.tree = ttk.Treeview(self, columns=keys, show="headings",
                                 height=height, selectmode="browse")
        last = len(columns) - 1
        self._last = keys[last]
        self._base_w = {}
        for i, (key, title, width, anchor) in enumerate(columns):
            self._base_w[key] = width
            self.tree.heading(key, text=title, anchor="w",
                              command=(lambda k=key: self._sort_by(k)) if sortable else "")
            self.tree.column(key, width=width, anchor=anchor, stretch=False, minwidth=40)
        self.tree.bind("<Configure>", self._fit)

        self.vs = ttk.Scrollbar(self, orient="vertical", command=self.tree.yview)
        self.hs = ttk.Scrollbar(self, orient="horizontal", command=self.tree.xview)
        self.tree.configure(yscrollcommand=self.vs.set, xscrollcommand=self.hs.set)

        # 工具条：左边的行数统计 + 右边的「导出 Excel」
        self.bar = tk.Frame(self, bg=T.CARD)
        self.bar.grid(row=0, column=0, columnspan=2, sticky="ew")
        self.lbl_count = tk.Label(self.bar, text="共 0 行", bg=T.CARD, fg=T.INK3,
                                  font=T.F_TINY, anchor="w")
        self.lbl_count.pack(side="left")
        flat_button(self.bar, "导出 Excel", self.export_excel,
                    fg=T.BRAND_D, bg=T.CARD, hover=T.BRAND_L).pack(side="right")

        self.tree.grid(row=1, column=0, sticky="nsew")
        self.vs.grid(row=1, column=1, sticky="ns")
        self.hs.grid(row=2, column=0, sticky="ew")
        self.grid_rowconfigure(1, weight=1)
        self.grid_columnconfigure(0, weight=1)

        self.tree.tag_configure("odd", background=T.CARD)
        self.tree.tag_configure("even", background=T.ROW_ALT)
        self.tree.tag_configure("focus", background=T.BRAND_L)

        self.tree.bind("<Double-1>", self._dbl)
        self.tree.bind("<<TreeviewSelect>>", self._sel)

    # --- 导出 Excel ---
    def export_excel(self):
        """把当前表格数据导出为 xlsx 文件。"""
        if not self._rows:
            try:
                toast(self.winfo_toplevel(), "当前表格没有数据可导出", "info")
            except Exception:
                pass
            return
        try:
            from tkinter import filedialog
        except Exception:
            return
        base = "%s_%s" % (self.export_name, time.strftime("%Y%m%d_%H%M%S"))
        path = filedialog.asksaveasfilename(
            parent=self.winfo_toplevel(),
            title="导出 Excel",
            defaultextension=".xlsx",
            initialfile=base + ".xlsx",
            filetypes=[("Excel 工作簿", "*.xlsx")])
        if not path:
            return
        try:
            headers = [c[1] for c in self.columns]
            widths = [c[2] for c in self.columns]
            body = []
            for r in self._rows:
                body.append([r.get(c[0], "") for c in self.columns])
            from . import xlsxlite
            n = xlsxlite.write_xlsx(path, headers, body,
                                    sheet_name=self.export_name, widths=widths)
            toast(self.winfo_toplevel(), "已导出 %d 行到 %s" % (n, path), "ok")
        except Exception as e:
            toast(self.winfo_toplevel(), "导出失败：%s" % e, "err")

    # --- 数据 ---
    def _fit(self, e=None):
        """把控件多出来的宽度补给最后一列，右边不留白。"""
        try:
            avail = self.tree.winfo_width()
            if avail <= 1:
                return
            total = sum(self._base_w.values())
            extra = avail - total - 4
            if extra > 1:
                self.tree.column(self._last, width=self._base_w[self._last] + extra)
            else:
                self.tree.column(self._last, width=self._base_w[self._last])
        except Exception:
            pass

    def _rows_sig(self, rows):
        """当前展示内容的指纹：只看各列显示值 + 高亮标记，忽略 _iid。

        轮询页面每 1~2 秒 set_rows 一次，数据往往没变。有了指纹就能跳过
        「整表 delete + 逐行 insert」的重建（Treeview 重建是纯主线程开销，
        行数一多就是肉眼可见的卡顿）。
        """
        keys = [c[0] for c in self.columns]
        try:
            return tuple(
                tuple(str(r.get(k, "")) for k in keys) + (bool(r.get("_focus")),)
                for r in rows
            )
        except Exception:
            return None

    def set_rows(self, rows):
        rows = list(rows or [])
        sig = self._rows_sig(rows)
        # 内容与当前完全一致，且表里行数对得上 → 无需重建
        if (sig is not None and sig == self._sig
                and len(self.tree.get_children()) == len(rows)):
            # 指纹相同意味着顺序、行数一致，按位置把旧的 _iid 迁移到新 dict 上，
            # 否则 selected()/双击回调会因为在 self._rows 里找不到 _iid 而失效。
            old = self._rows
            for i, r in enumerate(rows):
                if i < len(old) and "_iid" in old[i]:
                    r["_iid"] = old[i]["_iid"]
            self._rows = rows
            return
        self._rows = rows
        self._render()

    def _render(self):
        sel = self.tree.selection()
        keep = sel[0] if sel else None
        self.tree.delete(*self.tree.get_children())
        for i, r in enumerate(self._rows):
            vals = [r.get(c[0], "") for c in self.columns]
            tags = ["odd" if i % 2 else "even"]
            if r.get("_focus"):
                tags.append("focus")
            iid = self.tree.insert("", "end", values=vals, tags=tuple(tags))
            r["_iid"] = iid
        if keep and self.tree.exists(keep):
            self.tree.selection_set(keep)
        # 排序直接调 _render（不走 set_rows），也要更新指纹，
        # 否则排完序后同样数据的 set_rows 会被误判为「无变化」而跳过。
        self._sig = self._rows_sig(self._rows)
        try:
            self.lbl_count.configure(text="共 %s 行" % "{:,}".format(len(self._rows)))
        except Exception:
            pass

    def clear(self):
        self._rows = []
        self._sig = None
        self.tree.delete(*self.tree.get_children())
        try:
            self.lbl_count.configure(text="共 0 行")
        except Exception:
            pass

    def selected(self):
        sel = self.tree.selection()
        if not sel:
            return None
        iid = sel[0]
        for r in self._rows:
            if r.get("_iid") == iid:
                return r
        return None

    def count(self):
        return len(self._rows)

    # --- 交互 ---
    def _dbl(self, e):
        r = self.selected()
        if r and self.on_double:
            self.on_double(r)

    def _sel(self, e):
        if self.on_select:
            r = self.selected()
            if r:
                self.on_select(r)

    def _sort_by(self, key):
        if not self.sortable:
            return
        if self._sort_key == key:
            self._sort_desc = not self._sort_desc
        else:
            self._sort_key = key
            self._sort_desc = True

        def cast(v):
            if isinstance(v, (int, float)):
                return (0, v)
            s = str(v)
            import re
            m = re.match(r"^-?\d+(\.\d+)?$", s.strip())
            if m:
                return (0, float(s))
            return (1, s)

        self._rows.sort(key=lambda r: cast(r.get(key, "")), reverse=self._sort_desc)
        self._render()

        for key2, title, _, _ in self.columns:
            if key2 == key:
                arrow = " ▼" if self._sort_desc else " ▲"
                self.tree.heading(key2, text=title + arrow)
            else:
                self.tree.heading(key2, text=title)


# ============================== 区块标题 ==============================
def section(parent, title, sub="", right=None):
    """卡片内的小标题行：金属绿竖条 + 深色粗标题。"""
    row = tk.Frame(parent, bg=T.CARD)
    row.pack(fill="x", padx=14, pady=(12, 8))
    bar = tk.Canvas(row, width=4, height=15, bg=T.CARD, highlightthickness=0, bd=0)
    bar.pack(side="left", padx=(0, 8))
    bar.bind("<Configure>", lambda e: (bar.delete("all"),
                                       T.metal_strip(bar, 0, 0, 4, 15,
                                                     colors=T.METAL_GREEN, steps=4)))
    tk.Label(row, text=title, bg=T.CARD, fg=T.INK,
             font=(T.FONT, 10, "bold"), anchor="w").pack(side="left")
    if sub:
        tk.Label(row, text=sub, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                 anchor="w").pack(side="left", padx=(8, 0))
    if right:
        right(row)
    return row


def flat_button(parent, text, command, fg=None, bg=None, hover=None, font=None):
    """无边框文字按钮，用于卡片内的轻量操作。"""
    b = tk.Button(parent, text=text, command=command, relief="flat", bd=0,
                  bg=bg or T.CARD, fg=fg or T.BRAND_D,
                  activebackground=hover or T.BRAND_L,
                  activeforeground=fg or T.BRAND_D,
                  font=font or T.F_SMALL, cursor="hand2", padx=8, pady=3)
    return b


def primary_button(parent, text, command, width=None):
    """主按钮：金属绿渐变面 + 深墨绿字。

    用 CutButton（Canvas 自绘）而不是 tk.Button：
    tk.Button 画不出渐变，也吃不掉 vista 主题的底色。
    返回对象兼容 .configure(state=..., text=...)（见 CutButton.configure）。
    """
    b = CutButton(parent, text, command=command,
                  bg=T.BRAND, fg=T.ON_BRAND, hover=T.BRAND_D,
                  font=T.F_BODY, height=25, mode="both",
                  width=width or max(62, 15 * len(str(text)) + 26),
                  grad=T.METAL_GREEN)
    return b


def btn(parent, text, command, width=None, danger=False):
    """次按钮：白底描边（浅银边，金属质感靠高光/暗边）。"""
    fg = T.WARN if danger else T.INK
    b = tk.Button(parent, text=text, command=command,
                  bg=T.CARD, fg=fg,
                  activebackground=T.BRAND_L, activeforeground=T.BRAND_D,
                  relief="raised", bd=1, font=T.F_BODY, cursor="hand2",
                  padx=12, pady=3, highlightthickness=0,
                  highlightbackground=T.LINE)
    if width:
        b.configure(width=width)
    return b


def entry(parent, width=22, textvariable=None, placeholder=""):
    e = ttk.Entry(parent, width=width, textvariable=textvariable, font=T.F_BODY)
    return e


# ============================== 统一分组筛选 ==============================
class GroupFilter(tk.Frame):
    """分组筛选控件：游戏内团名 + 网页自定义分组，多选。

    选中值编码与网页端完全一致：
      'g:<游戏分组名>'  游戏内团名（抓包同步）
      'w:<网页分组ID>'  站内自建自定义分组
    前缀区分避免同名冲突；未选任何项 = 全部。
    """

    def __init__(self, parent, on_change=None, height=4, width=22):
        tk.Frame.__init__(self, parent, bg=T.CARD)
        self.on_change = on_change
        self._items = []          # [(显示文本, 编码值, 类型)]
        self._by_label = {}

        head = tk.Frame(self, bg=T.CARD)
        head.pack(fill="x")
        tk.Label(head, text="分组筛选", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL, anchor="w").pack(side="left")
        W_all = tk.Button(head, text="全选", command=self.select_all,
                          relief="flat", bd=0, bg=T.CARD, fg=T.BRAND_D,
                          activebackground=T.BRAND_L, font=T.F_TINY,
                          cursor="hand2", padx=6)
        W_all.pack(side="right")
        W_none = tk.Button(head, text="清空", command=self.clear,
                           relief="flat", bd=0, bg=T.CARD, fg=T.INK2,
                           activebackground=T.BRAND_L, font=T.F_TINY,
                           cursor="hand2", padx=6)
        W_none.pack(side="right", padx=(0, 2))

        wrap = tk.Frame(self, bg=T.CARD)
        wrap.pack(fill="both", expand=True, pady=(4, 0))
        self.listbox = tk.Listbox(wrap, height=height, width=width,
                                  selectmode="extended", exportselection=False,
                                  font=T.F_BODY, bg=T.CARD, fg=T.INK,
                                  bd=1, highlightthickness=1,
                                  highlightbackground=T.LINE,
                                  activestyle="none")
        self.listbox.pack(side="left", fill="both", expand=True)
        # 无任何分组时的占位（否则是一大块空白色列表框，很突兀）
        self.hint = tk.Label(wrap, text="暂无分组（可在「同盟管理」里添加网页分组）",
                             bg=T.CARD, fg=T.INK3, font=T.F_SMALL,
                             anchor="w", justify="left")
        self.sb = ttk.Scrollbar(wrap, orient="vertical", command=self.listbox.yview)
        self.sb.pack(side="right", fill="y")
        self.listbox.configure(yscrollcommand=self.sb.set)
        self.listbox.bind("<<ListboxSelect>>", self._changed)
        self.listbox.bind("<Double-1>", lambda e: self._changed())

    # --- 数据 ---
    def set_options(self, opts):
        """opts = {"game": ["春风", ...], "web": [{"id":1,"name":"开荒一组",...}]}"""
        self._items = []
        for g in (opts or {}).get("game") or []:
            g = str(g).strip()
            if g:
                self._items.append(("[游戏] " + g, "g:" + g, "game"))
        for w in (opts or {}).get("web") or []:
            if isinstance(w, dict):
                gid = w.get("id")
                name = str(w.get("name") or "").strip()
            else:
                gid = w
                name = str(w)
            if gid is None or not name:
                continue
            self._items.append(("[网页] " + name, "w:%s" % gid, "web"))
        self._by_label = {t: v for (t, v, _k) in self._items}
        self.listbox.delete(0, "end")
        for (t, _v, _k) in self._items:
            self.listbox.insert("end", t)
        # 空态切换：有分组显示列表，无分组显示提示
        try:
            if self._items:
                if self.hint.winfo_ismapped():
                    self.hint.pack_forget()
                if not self.listbox.winfo_ismapped():
                    self.listbox.pack(side="left", fill="both", expand=True)
                if not self.sb.winfo_ismapped():
                    self.sb.pack(side="right", fill="y")
            else:
                self.listbox.pack_forget()
                self.sb.pack_forget()
                if not self.hint.winfo_ismapped():
                    self.hint.pack(side="left", fill="both", expand=True)
        except Exception:
            pass
        self._emit()

    def _changed(self, _e=None):
        self._emit()

    def _emit(self):
        if self.on_change:
            try:
                self.on_change(self.value())
            except Exception:
                pass

    # --- 选择 ---
    def select_all(self):
        self.listbox.selection_set(0, "end")
        self._emit()

    def clear(self):
        self.listbox.selection_clear(0, "end")
        self._emit()

    def value(self):
        """返回后端要的编码串，如 'g:春风,w:1'；未选返回 ''。"""
        vals = []
        for i in self.listbox.curselection():
            label = self.listbox.get(i)
            code = self._by_label.get(label)
            if code and code not in vals:
                vals.append(code)
        return ",".join(vals)

    def labels(self):
        """返回可读名列表（不含类型前缀），用于任务分组展示。"""
        out = []
        for i in self.listbox.curselection():
            label = self.listbox.get(i)
            if "]" in label:
                out.append(label.split("]", 1)[1].strip())
        return out

    def web_names(self):
        """返回选中的网页自定义分组名（前端过滤用）。"""
        out = []
        for i in self.listbox.curselection():
            label = self.listbox.get(i)
            if label.startswith("[网页] "):
                out.append(label[len("[网页] "):].strip())
        return out

    def game_names(self):
        """返回选中的游戏分组名。"""
        out = []
        for i in self.listbox.curselection():
            label = self.listbox.get(i)
            if label.startswith("[游戏] "):
                out.append(label[len("[游戏] "):].strip())
        return out

    def codes(self):
        """返回原始编码列表 ['g:春风', 'w:1']。"""
        out = []
        for i in self.listbox.curselection():
            label = self.listbox.get(i)
            code = self._by_label.get(label)
            if code and code not in out:
                out.append(code)
        return out

    def select_codes(self, codes):
        """按编码回填选中状态。"""
        want = set(codes or [])
        self.listbox.selection_clear(0, "end")
        for i, (label, code, _k) in enumerate(self._items):
            if code in want:
                self.listbox.selection_set(i)
        self._emit()

    def set_enabled(self, enabled):
        state = "normal" if enabled else "disabled"
        try:
            self.listbox.configure(state=state)
        except Exception:
            pass


def group_filter_row(parent, label, gf, hint=None):
    """把 GroupFilter 摆成一行：标题 + 控件。"""
    row = tk.Frame(parent, bg=T.CARD)
    row.pack(fill="x", pady=(4, 0))
    tk.Label(row, text=label, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
             anchor="w").pack(side="left", padx=(0, 8))
    gf.pack(side="left", fill="both", expand=True)
    if hint:
        tk.Label(row, text=hint, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                 anchor="w").pack(side="left", padx=(8, 0))
    return row


def combo(parent, values, width=14, textvariable=None):
    return ttk.Combobox(parent, values=values, width=width, state="readonly",
                        textvariable=textvariable, font=T.F_BODY)


def divider(parent, pady=8):
    f = tk.Frame(parent, bg=T.LINE_SOFT, height=1)
    f.pack(fill="x", padx=14, pady=pady)
    return f


# ============================== 柱状图 ==============================
class BarChart(tk.Canvas):
    """极简横向柱状图，不依赖任何第三方绘图库。"""

    def __init__(self, parent, height=220, bg=None):
        # ⚠️ 默认值不能写 bg=T.CARD —— 默认参数在 import 时求值，
        # 专业模式换肤后拿到的还是普通模式的白色。运行时读令牌才正确。
        bg = bg if bg is not None else T.CARD
        tk.Canvas.__init__(self, parent, bg=bg, highlightthickness=0, bd=0,
                           height=height)
        self._data = []
        self._bg = bg
        self.bind("<Configure>", lambda e: self._draw())

    def set_data(self, data, fmt=None):
        """data: [(标签, 数值), ...]，按数值降序绘制。"""
        self._data = sorted(data, key=lambda x: -(x[1] or 0))
        self._fmt = fmt
        self._draw()

    def _draw(self):
        self.delete("all")
        w = self.winfo_width()
        h = self.winfo_height()
        if w < 60 or h < 60 or not self._data:
            if not self._data:
                self.create_text(w / 2, h / 2, text="暂无数据", fill=T.INK3,
                                 font=T.F_SMALL)
            return

        data = self._data[:12]
        n = len(data)
        top = 8
        gap = 4
        row_h = max(16, min(30, (h - top - 8) / max(1, n) - gap))
        maxv = max([abs(v or 0) for _, v in data] + [1])
        label_w = min(120, max(60, w * 0.22))

        for i, (label, val) in enumerate(data):
            y = top + i * (row_h + gap)
            self.create_text(6, y + row_h / 2, text=str(label)[:12], anchor="w",
                             fill=T.INK2, font=T.F_SMALL)
            bw = max(1, (w - label_w - 60) * (abs(val or 0) / maxv))
            self.create_rectangle(label_w, y, label_w + bw, y + row_h,
                                  fill=T.BRAND, outline="")
            txt = ("{:,}".format(int(val)) if isinstance(val, (int, float))
                   else str(val))
            self.create_text(label_w + bw + 6, y + row_h / 2, text=txt, anchor="w",
                             fill=T.INK, font=T.F_SMALL)


# ============================== 空状态 ==============================
def empty_hint(parent, text="暂无数据", sub=""):
    f = tk.Frame(parent, bg=T.CARD)
    f.pack(fill="both", expand=True, pady=30)
    tk.Label(f, text=text, bg=T.CARD, fg=T.INK2, font=(T.FONT, 10)).pack()
    if sub:
        tk.Label(f, text=sub, bg=T.CARD, fg=T.INK3, font=T.F_SMALL).pack(pady=(6, 0))
    return f


# ============================== 会员闸门 ==============================
def member_gate(parent, tier=0, tier_label="", need_tier=3, feature="",
                on_upgrade=None, sub=""):
    """会员闸门卡片：等级不足时展示的升级引导。

    服务端对高级同盟会员独占的接口返回 403 + {needTier, tier, tierLabel}，
    页面拿到后调这个函数，把「你是什么等级 / 需要什么等级 / 怎么升级」讲清楚，
    而不是只弹一句「403 无权限」。

    on_upgrade: 点「前往订阅升级」时的回调（一般是 shell.goto("subscribe")）。
    """
    box = tk.Frame(parent, bg=T.CARD, highlightthickness=1,
                   highlightbackground=T.GOLD)
    pad = tk.Frame(box, bg=T.CARD)
    pad.pack(fill="both", expand=True, padx=18, pady=18)

    head = tk.Frame(pad, bg=T.CARD)
    head.pack(fill="x")
    tk.Label(head, text="// 会员专属功能", bg=T.CARD, fg=T.GOLD,
             font=(T.FONT, 10, "bold")).pack(side="left")
    tk.Label(head, text=feature or "该功能", bg=T.CARD, fg=T.INK,
             font=(T.FONT, 10, "bold")).pack(side="left", padx=(8, 0))

    lines = [
        "当前身份：%s（等级 %s）" % (tier_label or "无会员", tier),
        "需要身份：%s（等级 %s）" % (_tier_name(need_tier), need_tier),
    ]
    if sub:
        lines.append(sub)
    for text in lines:
        tk.Label(pad, text=text, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w", justify="left").pack(fill="x", pady=(6, 0))

    row = tk.Frame(pad, bg=T.CARD)
    row.pack(fill="x", pady=(14, 0))
    if on_upgrade:
        primary_button(row, "前往订阅升级", on_upgrade).pack(side="left")
    tk.Label(row, text="升级后本页面会自动恢复可用", bg=T.CARD, fg=T.INK3,
             font=T.F_TINY).pack(side="left", padx=(12, 0))
    return box


# 站内会员等级名（与 server/features.js 的 SITE_TIERS 严格一致）
_TIER_NAMES = {0: "观局 · 无会员", 1: "筹策 · 个人会员", 2: "掌幕 · 同盟会员",
               3: "执世 · 高级同盟会员", 4: "执世 · 测试会员",
               5: "执世 · 站长签发"}


def _tier_name(lv):
    """会员等级数字转可读名。"""
    try:
        lv = int(lv)
    except Exception:
        lv = 0
    return _TIER_NAMES.get(lv, "无会员")


# ============================== 确认对话框 ==============================
def confirm(parent, text, title="确认", danger=False):
    """模态确认框：确定返回 True，取消返回 False。

    Tkinter 没有原生模态对话框，这里用 grab_set 模拟。
    """
    top = parent.winfo_toplevel()
    win = tk.Toplevel(top)
    win.title(title)
    win.configure(bg=T.CARD)
    win.transient(top)
    win.resizable(False, False)
    result = {"ok": False}

    body = tk.Frame(win, bg=T.CARD)
    body.pack(fill="both", expand=True, padx=22, pady=18)
    tk.Label(body, text=text, bg=T.CARD, fg=T.INK, font=T.F_BODY,
             justify="left", wraplength=340).pack(fill="x")

    row = tk.Frame(body, bg=T.CARD)
    row.pack(fill="x", pady=(16, 0))

    def yes():
        result["ok"] = True
        win.destroy()

    def no():
        result["ok"] = False
        win.destroy()

    if danger:
        btn(parent=row, text="确定删除", command=yes, danger=True).pack(side="right")
    else:
        primary_button(row, "确定", yes).pack(side="right")
    btn(row, "取消", no).pack(side="right", padx=(0, 8))

    win.protocol("WM_DELETE_WINDOW", no)
    try:
        win.grab_set()
    except Exception:
        pass
    win.update_idletasks()
    # 居中到父窗口
    try:
        x = top.winfo_rootx() + (top.winfo_width() - win.winfo_width()) // 2
        y = top.winfo_rooty() + (top.winfo_height() - win.winfo_height()) // 2
        win.geometry("+%d+%d" % (max(0, x), max(0, y)))
    except Exception:
        pass
    top.wait_window(win)
    return result["ok"]

