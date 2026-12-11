# -*- coding: utf-8 -*-
"""MINT 组件库（Windows 客户端 / Tkinter）

Tk 没有圆角、没有渐变蒙版、没有 CSS，所以这里用 Canvas 手绘一套：

  · Hero    首页大图：网站主页背景图 + 白色/黑色蒙版 + 圆角裁切 + 逐条淡入
  · Ticker  滚动文字条：Canvas 匀速左移，无缝循环（鼠标悬停暂停）
  · Tile    圆角磁贴：hover 抬升 + 描边变绿 + 入场动画
  · fade_in 窗口淡入（root.attributes('-alpha') 逐帧）

配色一律取 theme 的令牌，夜间模式自动跟随。
"""

import os
import sys
import tkinter as tk

from . import theme as T

try:                       # Pillow 已在打包清单里（--hidden-import PIL.Image）
    from PIL import Image, ImageTk, ImageEnhance
except Exception:          # 极端情况下退回纯色 hero，不崩
    Image = None
    ImageTk = None
    ImageEnhance = None


# ---------------------------------------------------------------- 资源
def resource_path(*names):
    """按 打包解压目录 → 程序目录 → 包目录 的顺序找随包资源。"""
    cands = []
    if hasattr(sys, "_MEIPASS"):
        cands.append(sys._MEIPASS)
    here = os.path.dirname(os.path.abspath(__file__))
    cands += [os.path.dirname(here), here, os.getcwd()]
    for base in cands:
        for n in names:
            p = os.path.join(base, n)
            if os.path.isfile(p):
                return p
    return ""


def _cover(img, w, h):
    """等比缩放并居中裁切（等价 CSS background-size: cover）。"""
    sw, sh = img.size
    if sw <= 0 or sh <= 0 or w <= 0 or h <= 0:
        return img
    scale = max(w / float(sw), h / float(sh))
    nw, nh = max(1, int(sw * scale + 0.5)), max(1, int(sh * scale + 0.5))
    img = img.resize((nw, nh), Image.LANCZOS)
    left = max(0, (nw - w) // 2)
    top = max(0, (nh - h) // 2)
    return img.crop((left, top, left + w, top + h))


# ---------------------------------------------------------------- Hero
class Hero(tk.Canvas):
    """首页大图区：背景图 + 蒙版 + 标题 + 说明 + 圆角按钮组。"""

    def __init__(self, parent, title="", subtitle="", kicker="ALLIANCE OPS",
                 actions=(), height=196, image_name="home-bg.jpg", **pack):
        self._bg_src = ""  # 单机版：禁用主页大图
        self._cache = {}
        self._photo = None
        self._size = (0, 0)
        self._title = title
        self._sub = subtitle
        self._kicker = kicker
        self._actions = list(actions)
        self._hot = None
        self._height = height
        self._anim_items = []
        tk.Canvas.__init__(self, parent, height=height, bg=T.CARD,
                           highlightthickness=0, bd=0)
        if pack:
            self.pack(**pack)
        self.bind("<Configure>", self._on_conf)
        self.bind("<Motion>", self._on_motion)
        self.bind("<Leave>", lambda e: self._set_hot(None))
        self.bind("<Button-1>", self._on_click)

    # --- 背景合成（按尺寸缓存，避免每次 hover 重算） ---
    def _compose(self, w, h):
        key = (w, h, T.DARK)
        if key in self._cache:
            return self._cache[key]
        photo = None
        if Image is not None and self._bg_src:
            try:
                img = Image.open(self._bg_src).convert("RGB")
                img = _cover(img, w, h)
                overlay = Image.new("RGB", (w, h),
                                    (7, 12, 9) if T.DARK else (255, 255, 255))
                alpha = 0.90 if T.DARK else 0.90
                img = Image.blend(img, overlay, alpha)
                # 右下角一层淡绿光晕（模拟网页 hero 的渐变高光）
                photo = ImageTk.PhotoImage(img)
            except Exception:
                photo = None
        self._cache[key] = photo
        if len(self._cache) > 6:
            self._cache.pop(next(iter(self._cache)))
        return photo

    def _on_conf(self, ev):
        if (ev.width, ev.height) != self._size:
            self._size = (ev.width, ev.height)
            self._draw()

    def _draw(self):
        self.delete("all")
        self._anim_items = []
        w, h = self._size
        if w < 40 or h < 40:
            return
        r = 18
        photo = self._compose(w, h)
        if photo is not None:
            self._photo = photo
            self.create_image(0, 0, image=photo, anchor="nw", tags=("bg",))
        else:
            self.create_rectangle(0, 0, w, h, fill=T.BRAND_L, outline="", tags=("bg",))
        # 圆角遮罩：四角用页面底色盖掉，形成圆角裁切
        corner = T.BG
        for pts in (
            [(0, 0), (r, 0), (0, r)],
            [(w, 0), (w - r, 0), (w, r)],
            [(0, h), (r, h), (0, h - r)],
            [(w, h), (w - r, h), (w, h - r)],
        ):
            self.create_polygon(pts, fill=corner, outline="")
        T.round_rect(self, 1, 1, w - 1, h - 1, r, fill="", outline=T.LINE, width=1)

        pad = 30
        y = 26
        self.create_text(pad, y, text=self._kicker, anchor="nw",
                         fill=T.BRAND_D, font=(T.MONO, 8))
        y += 22
        t = self.create_text(pad, y, text=self._title, anchor="nw",
                             fill=T.INK, font=(T.FONT, 21, "bold"))
        if self._sub:
            y += 36
            s = self.create_text(pad, y, text=self._sub, anchor="nw",
                                 fill=T.INK2, font=T.F_BODY,
                                 width=max(240, w - 2 * pad - 40))
            self._anim_items += [t, s]
        else:
            self._anim_items.append(t)

        # 按钮组（圆角胶囊，画在 canvas 上）
        bx, by = pad, h - 50
        for i, (label, cmd) in enumerate(self._actions):
            tw = self._text_w(label, (T.FONT, 9, "bold")) + 36
            tag = "btn%d" % i
            fill = T.BRAND if i == 0 else T.CARD
            fg = T.ON_BRAND if i == 0 else T.INK2
            if self._hot == tag:
                fill = T.shade(fill, 0.10) if i == 0 else T.BRAND_L
            T.round_rect(self, bx, by, bx + tw, by + 32, 16,
                         fill=fill, outline=T.LINE if i else "", tags=(tag,))
            self.create_text(bx + tw / 2, by + 16, text=label, fill=fg,
                             font=(T.FONT, 9, "bold"), tags=(tag,))
            bx += tw + 10
        self._slide_in()

    def _text_w(self, text, font):
        tmp = self.create_text(-4000, -4000, text=text, font=font, anchor="nw")
        bb = self.bbox(tmp)
        self.delete(tmp)
        return (bb[2] - bb[0]) if bb else 80

    def _slide_in(self):
        """入场：文字整体从下方 10px 匀速滑上来。"""
        if not self._anim_items:
            return
        steps = 8
        dist = 10.0
        for it in self._anim_items:
            try:
                self.move(it, 0, dist)
            except Exception:
                pass

        def step(i):
            if i >= steps or not self.winfo_exists():
                return
            for it in self._anim_items:
                try:
                    self.move(it, 0, -dist / steps)
                except Exception:
                    pass
            self.after(16, lambda: step(i + 1))

        self.after(16, lambda: step(0))

    # --- 交互 ---
    def _hit(self, x, y):
        for i, _ in enumerate(self._actions):
            try:
                bb = self.bbox("btn%d" % i)
            except Exception:
                bb = None
            if bb and bb[0] <= x <= bb[2] and bb[1] <= y <= bb[3]:
                return "btn%d" % i
        return None

    def _set_hot(self, tag):
        if tag == self._hot:
            return
        self._hot = tag
        self._draw()

    def _on_motion(self, ev):
        self._set_hot(self._hit(ev.x, ev.y))
        self.configure(cursor="hand2" if self._hot else "arrow")

    def _on_click(self, ev):
        tag = self._hit(ev.x, ev.y)
        if not tag:
            return
        idx = int(tag[3:])
        try:
            fn = self._actions[idx][1]
            if fn:
                fn()
        except Exception:
            pass


# ---------------------------------------------------------------- Ticker
class Ticker(tk.Canvas):
    """底部滚动文字条：匀速左移，无缝循环，鼠标悬停暂停。"""

    def __init__(self, parent, items=(), height=28, speed=1, **pack):
        self._items = list(items) or ["ALLIANCE OPS"]
        self._speed = speed
        self._paused = False
        self._offset = 0.0
        self._half = 0
        tk.Canvas.__init__(self, parent, height=height, bg=T.BG,
                           highlightthickness=0, bd=0)
        if pack:
            self.pack(**pack)
        self.bind("<Configure>", lambda e: self._build())
        self.bind("<Enter>", lambda e: setattr(self, "_paused", True))
        self.bind("<Leave>", lambda e: setattr(self, "_paused", False))
        self.after(120, self._tick)

    def _build(self):
        self.delete("all")
        w = max(200, self.winfo_width())
        h = max(20, self.winfo_height())
        T.round_rect(self, 0, 0, w, h, h // 2, fill=T.CARD, outline=T.LINE)
        sep = "     ·     "
        line = sep.join(self._items) + sep
        # 画两份，滚动到一半时无缝回绕
        font = (T.MONO, 8)
        x = 30
        for _ in range(2):
            it = self.create_text(x, h / 2, text=line, anchor="w",
                                  fill=T.INK3, font=font)
            bb = self.bbox(it)
            span = (bb[2] - bb[0]) + 14 if bb else w
            x += span
        self._half = x / 2.0
        self.tag_raise("all")
        self._mask_edges(w, h)

    def _mask_edges(self, w, h):
        """两端做一点渐隐：用细矩形叠出过渡（Tk 无 alpha，用近似色带）。"""
        for i in range(10):
            col = T.lerp(T.BG, T.CARD, i / 9.0)
            self.create_rectangle(i * 2, 1, i * 2 + 2, h - 1, fill=col, outline="")
            self.create_rectangle(w - i * 2 - 2, 1, w - i * 2, h - 1, fill=col, outline="")

    def _tick(self):
        try:
            if not self.winfo_exists():
                return
            if not self._paused and self._half > 0:
                self._offset -= self._speed
                if -self._offset >= self._half:
                    self._offset += self._half
                for it in self.find_all():
                    if self.type(it) == "text":
                        self.move(it, -self._speed, 0)
                # 回绕：把移出左端的文字整体挪回
                for it in self.find_all():
                    if self.type(it) != "text":
                        continue
                    bb = self.bbox(it)
                    if bb and bb[2] < 0:
                        self.move(it, self._half, 0)
            self.after(30, self._tick)
        except Exception:
            pass


# ---------------------------------------------------------------- Tile
class Tile(tk.Canvas):
    """圆角磁贴：图标 + 标题 + 说明，hover 抬升，点击回调。"""

    def __init__(self, parent, icon, title, sub="", command=None,
                 width=220, height=88, **pack):
        self._icon = icon
        self._title = title
        self._sub = sub
        self._cmd = command
        self._hot = False
        self._w, self._h = width, height
        tk.Canvas.__init__(self, parent, width=width, height=height, bg=T.BG,
                           highlightthickness=0, bd=0, cursor="hand2")
        if pack:
            self.pack(**pack)
        self.bind("<Configure>", lambda e: self._draw())
        self.bind("<Enter>", lambda e: self._set_hot(True))
        self.bind("<Leave>", lambda e: self._set_hot(False))
        self.bind("<Button-1>", self._click)
        self._draw()

    def _draw(self):
        self.delete("all")
        w = self.winfo_width() or self._w
        h = self.winfo_height() or self._h
        fill = T.BRAND_L if self._hot else T.CARD
        edge = T.BRAND if self._hot else T.LINE
        T.round_rect(self, 1, 2 if self._hot else 3, w - 1, h - 1, 14,
                     fill=fill, outline=edge)
        # 图标：圆角色块
        T.round_rect(self, 14, 16, 46, 48, 10, fill=T.BRAND_L2 if not self._hot else T.CARD,
                     outline="")
        self.create_text(30, 32, text=self._icon, fill=T.BRAND_D,
                         font=(T.FONT, 12, "bold"))
        self.create_text(58, 24, text=self._title, anchor="nw", fill=T.INK,
                         font=(T.FONT, 10, "bold"))
        if self._sub:
            self.create_text(58, 46, text=self._sub, anchor="nw", fill=T.INK3,
                             font=(T.FONT, 8), width=max(80, w - 76))
        self.create_text(w - 16, 24, text="↗", anchor="ne",
                         fill=T.BRAND_D if self._hot else T.INK3, font=(T.FONT, 10))

    def _set_hot(self, hot):
        if hot == self._hot:
            return
        self._hot = hot
        self._draw()

    def _click(self, _e=None):
        if self._cmd:
            try:
                self._cmd()
            except Exception:
                pass


# ---------------------------------------------------------------- 动画工具
def fade_in(window, ms=220, steps=12):
    """窗口淡入（Tk 只支持整窗 alpha，够用）。"""
    try:
        window.attributes("-alpha", 0.0)
    except Exception:
        return

    def step(i):
        try:
            window.attributes("-alpha", min(1.0, (i + 1) / float(steps)))
        except Exception:
            return
        if i + 1 < steps:
            window.after(max(8, ms // steps), lambda: step(i + 1))

    step(0)


def slide_in(widget, delay=0, distance=10, steps=8):
    """给 pack 布局的控件做轻微下滑入场（用 pady 递增近似）。"""
    target = None
    try:
        info = widget.pack_info()
        target = int(info.get("pady", 0) or 0)
    except Exception:
        return

    def step(i):
        try:
            if not widget.winfo_exists():
                return
            off = int(distance * (1 - (i + 1) / float(steps)))
            widget.pack_configure(pady=(target + off, target))
        except Exception:
            return
        if i + 1 < steps:
            widget.after(14, lambda: step(i + 1))

    def start():
        try:
            widget.pack_configure(pady=(target + distance, target))
        except Exception:
            return
        step(0)

    widget.after(delay, start)


# ---------------------------------------------------------------- RowList
class RowList(tk.Canvas):
    """圆角卡片里的功能行列表（替代落地页磁贴网格）。

    为什么改成行：6 个等宽大磁贴是典型的"AI 生成落地页"，一屏全是方块。
    桌面软件更像 Windows 设置页：一张圆角卡，里面若干行「图标 + 标题 + 说明 + ›」。
    """

    def __init__(self, parent, rows, cols=2, row_h=54, radius=20, **pack):
        self.rows = list(rows)          # [(icon, title, sub, key)]
        self.cols = max(1, int(cols))
        self.row_h = int(row_h)
        self.radius = int(radius)
        self._hot = -1
        n = len(self.rows)
        lines = (n + self.cols - 1) // self.cols
        tk.Canvas.__init__(self, parent,
                           height=lines * self.row_h + 16,
                           bg=T.BG, highlightthickness=0, bd=0)
        if pack:
            self.pack(**pack)
        self.bind("<Configure>", lambda e: self._draw())
        self.bind("<Motion>", self._on_motion)
        self.bind("<Leave>", lambda e: self._set_hot(-1))
        self.bind("<Button-1>", self._on_click)

    # --- 命中 ---
    def _index_at(self, x, y):
        w = self.winfo_width()
        if w < 40:
            return -1
        pad = 8
        col_w = (w - pad * 2) // self.cols
        if col_w <= 0:
            return -1
        c = int((x - pad) // col_w)
        r = int((y - 8) // self.row_h)
        if c < 0 or c >= self.cols or r < 0:
            return -1
        i = r * self.cols + c
        return i if 0 <= i < len(self.rows) else -1

    def _set_hot(self, i):
        if i != self._hot:
            self._hot = i
            self._draw()

    def _on_motion(self, ev):
        self._set_hot(self._index_at(ev.x, ev.y))

    def _on_click(self, ev):
        i = self._index_at(ev.x, ev.y)
        if i < 0:
            return
        cb = self.rows[i][3]
        if callable(cb):
            cb()

    # --- 绘制 ---
    def _draw(self):
        self.delete("all")
        w = self.winfo_width()
        h = self.winfo_height()
        if w < 40 or h < 30:
            return
        T.round_rect(self, 1, 1, w - 1, h - 1, self.radius, T.CARD,
                     outline=T.LINE, width=1)
        pad = 8
        col_w = (w - pad * 2) // self.cols
        for i, (icon, title, sub, _key) in enumerate(self.rows):
            r, c = divmod(i, self.cols)
            x0 = pad + c * col_w
            y0 = 8 + r * self.row_h
            x1 = x0 + col_w
            y1 = y0 + self.row_h
            hot = (i == self._hot)
            if hot:
                T.round_rect(self, x0 + 3, y0 + 2, x1 - 3, y1 - 2, 14,
                             T.ROW_ALT if T.DARK else T.BRAND_L,
                             outline="", width=0)
            ix = x0 + 22
            cy = (y0 + y1) // 2
            T.round_rect(self, ix - 16, cy - 16, ix + 16, cy + 16, 10,
                         T.BRAND_L, outline="", width=0)
            self.create_text(ix, cy, text=str(icon), fill=T.BRAND_D,
                             font=(T.FONT, 10, "bold"))
            self.create_text(ix + 26, cy - 9, text=title, fill=T.INK,
                             font=(T.FONT, 10, "bold"), anchor="w")
            self.create_text(ix + 26, cy + 9, text=sub, fill=T.INK3,
                             font=T.F_SMALL, anchor="w")
            self.create_text(x1 - 18, cy, text="›", fill=T.INK3,
                             font=(T.FONT, 12), anchor="e")


# ---------------------------------------------------------------- Card
class Card(tk.Canvas):
    """圆角卡片容器：Canvas 画圆角底 + 内嵌 Frame 放真实控件。

    Tk 的 Frame 只能是矩形，想要圆角就得自己在 Canvas 上画底，再把内容
    用 create_window 贴上去（padding 内缩，避免内容压到圆角上）。
    """

    def __init__(self, parent, height=None, radius=20, pad=18, bg=None, **pack):
        tk.Canvas.__init__(self, parent, bg=T.BG, highlightthickness=0, bd=0)
        self.radius = int(radius)
        self.pad = int(pad)
        self.inner = tk.Frame(self, bg=bg or T.CARD)
        self._win = self.create_window(self.pad, self.pad, window=self.inner, anchor="nw")
        self._bg = bg or T.CARD
        if height:
            self.configure(height=height)
        if pack:
            self.pack(**pack)
        self.bind("<Configure>", self._redraw)

    def _redraw(self, _e=None):
        w, h = self.winfo_width(), self.winfo_height()
        if w < 20 or h < 20:
            return
        self.delete("bg")
        T.round_rect(self, 1, 1, w - 1, h - 1, self.radius, self._bg,
                     outline=T.LINE, width=1, tags="bg")
        self.tag_lower("bg")
        self.coords(self._win, self.pad, self.pad)
        self.itemconfigure(self._win, width=max(1, w - self.pad * 2),
                           height=max(1, h - self.pad * 2))
