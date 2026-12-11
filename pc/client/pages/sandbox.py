# -*- coding: utf-8 -*-
"""战场沙盘：原生 Canvas 绘制的坐标地图。

数据来源与网页端完全一致：
  GET  /api/platform/sandbox         → { sandbox, allies, tiles, actions }
  POST /api/platform/sandbox/range   → 保存视野范围
  POST /api/platform/sandbox/allies  → 添加参战同盟（最多 5 个）
  POST /api/platform/sandbox/sync    → 从战报里同步占领地块

绘制规则沿用网页版：地块只画落在自定义范围内、且属于已登记同盟的格子；
数据端屏幕识别出的出征 / 驻守指令以圆环叠加，缩放足够大时才显示文字。
"""

import tkinter as tk

import time
from tkinter import ttk

from .. import theme as T
from .. import widgets as W


# 沙盘画布底色（与网页端 canvas 一致，深绿近黑）
MAP_BG = "#08120d"
GRID = "#123024"
GRID_MAJOR = "#1b4634"

BLUE = "#4a90e2"     # 我方 / 友方
RED = "#e25555"      # 敌方
ACT_ATK = "#f0b429"  # 出征
ACT_DEF = "#4ad9a4"  # 驻守


def _pro_mode():
    """是否处于专业模式（HUD 色板）。"""
    try:
        from .. import proskin
        return proskin.is_pro()
    except Exception:
        return False


def map_bg():
    """画布底色：普通模式深绿，专业模式近黑。"""
    return T.PRO_BG if _pro_mode() else MAP_BG


def grid_color(major=False):
    """网格线：普通模式绿，专业模式暗黄。

    注意：Tk 不认 rgba()，必须是实色 —— 这里用接近底色的暗黄。
    """
    if _pro_mode():
        return "#cfe8da" if major else "#e6f3ea"
    return GRID_MAJOR if major else GRID


def side_color(side):
    """阵营色：普通模式蓝/红，专业模式黄/灰。"""
    if _pro_mode():
        return T.PRO_INK if side == "red" else T.PRO_YELLOW
    return RED if side == "red" else BLUE


def action_color(action):
    """出征 / 驻守标记色。"""
    if _pro_mode():
        return T.PRO_INK if action == "驻守" else T.PRO_YELLOW
    return ACT_DEF if action == "驻守" else ACT_ATK


def range_edge():
    """范围框线色。"""
    if _pro_mode():
        return "#7ec99f"
    return "#2c6b4e"


def empty_text():
    """空地图提示文字色。"""
    return T.PRO_INK3 if _pro_mode() else "#5f8f79"


def coord_text():
    """坐标刻度文字色。"""
    return T.PRO_INK2 if _pro_mode() else "#d9f3e6"


def pad4(v):
    try:
        return "%04d" % int(round(float(v)))
    except Exception:
        return str(v)


class MapCanvas(tk.Canvas):
    """沙盘主视图：拖拽平移、滚轮缩放、坐标吸附读数。"""

    def __init__(self, parent, on_coord=None):
        tk.Canvas.__init__(self, parent, bg=map_bg(), highlightthickness=0, bd=0)
        self.on_coord = on_coord
        self.data = None            # {sandbox, allies, tiles, actions}
        self.view = {"cx": 751.0, "cy": 751.0, "span": 1501.0}
        self._drag = None
        self._tiles = []            # [(x, y, color)]
        self._acts = []             # [{x,y,action,...}]

        self.bind("<Configure>", lambda e: self.redraw())
        self.bind("<ButtonPress-1>", self._press)
        self.bind("<B1-Motion>", self._motion)
        self.bind("<ButtonRelease-1>", self._release)
        self.bind("<Motion>", self._hover)
        self.bind("<MouseWheel>", self._wheel)

    # ---------------- 范围 / 视野 ----------------
    def set_data(self, d):
        self.data = d or {}
        self.reset_view()
        self._prepare()
        self.redraw()

    def _range(self):
        s = (self.data or {}).get("sandbox") or {}

        def num(v, dflt):
            try:
                return int(round(float(v)))
            except Exception:
                return dflt

        min_x = max(1, min(1500, num(s.get("min_x"), 1)))
        min_y = max(1, min(1500, num(s.get("min_y"), 1)))
        max_x = max(min_x + 1, min(1501, num(s.get("max_x"), 1501)))
        max_y = max(min_y + 1, min(1501, num(s.get("max_y"), 1501)))
        return min_x, min_y, max_x, max_y

    def span_bounds(self):
        min_x, min_y, max_x, max_y = self._range()
        fit = max(max_x - min_x + 1, max_y - min_y + 1)
        return min(20, fit), fit

    def reset_view(self):
        min_x, min_y, max_x, max_y = self._range()
        self.view = {"cx": (min_x + max_x + 1) / 2.0,
                     "cy": (min_y + max_y + 1) / 2.0,
                     "span": float(max(max_x - min_x + 1, max_y - min_y + 1))}
        self.clamp_view()

    def clamp_view(self):
        min_x, min_y, max_x, max_y = self._range()
        lo, hi = self.span_bounds()
        v = self.view
        v["span"] = max(float(lo), min(float(hi), v["span"]))
        half = v["span"] / 2.0

        def axis(c, a, b):
            if (b - a) <= v["span"]:
                return (a + b) / 2.0
            return max(a + half, min(b - half, c))

        v["cx"] = axis(v["cx"], min_x, max_x + 1)
        v["cy"] = axis(v["cy"], min_y, max_y + 1)

    def zoom(self, factor):
        px = max(1, self.winfo_width()) / 2.0
        py = max(1, self.winfo_height()) / 2.0
        self.zoom_at(factor, px, py)

    def zoom_at(self, factor, px, py):
        before = self.to_world(px, py)
        lo, hi = self.span_bounds()
        self.view["span"] = max(float(lo), min(float(hi), self.view["span"] * factor))
        after = self.to_world(px, py)
        self.view["cx"] += before[0] - after[0]
        self.view["cy"] += before[1] - after[1]
        self.clamp_view()
        self.redraw()

    def _geom(self):
        w = max(1, self.winfo_width())
        h = max(1, self.winfo_height())
        cell = min(w, h) / float(self.view["span"])
        ox = w / 2.0 - self.view["cx"] * cell
        oy = h / 2.0 - self.view["cy"] * cell
        return w, h, cell, ox, oy

    def to_world(self, px, py):
        _w, _h, cell, ox, oy = self._geom()
        return ((px - ox) / cell, (py - oy) / cell)

    def to_screen(self, x, y):
        _w, _h, cell, ox, oy = self._geom()
        return (x * cell + ox, y * cell + oy)

    # ---------------- 数据整理 ----------------
    def _prepare(self):
        d = self.data or {}
        colors = {}
        for a in (d.get("allies") or []):
            colors[str(a.get("name") or "")] = side_color(a.get("side"))

        min_x, min_y, max_x, max_y = self._range()
        tiles = []
        for t in (d.get("tiles") or []):
            color = colors.get(str(t.get("ownerName") or ""))
            if not color:
                continue
            try:
                x = int(t.get("x"))
                y = int(t.get("y"))
            except Exception:
                continue
            if not (min_x <= x <= max_x and min_y <= y <= max_y):
                continue
            tiles.append((x, y, color))
        self._tiles = tiles

        acts = []
        for a in (d.get("actions") or []):
            if a.get("xCoord") is None or a.get("yCoord") is None:
                continue
            try:
                x = int(a.get("xCoord"))
                y = int(a.get("yCoord"))
            except Exception:
                continue
            if not (min_x <= x <= max_x and min_y <= y <= max_y):
                continue
            acts.append({"x": x, "y": y,
                         "action": a.get("action") or "",
                         "land": a.get("landName") or "",
                         "level": a.get("landLevel"),
                         "team": a.get("teamKey") or "",
                         "garrison": a.get("garrisonCount"),
                         "march": a.get("marchSeconds")})
        self._acts = acts

    def tile_counts(self):
        d = self.data or {}
        out = {}
        by_color = {}
        for a in (d.get("allies") or []):
            nm = str(a.get("name") or "")
            out[nm] = 0
            by_color[RED if a.get("side") == "red" else BLUE] = nm
        for _x, _y, color in self._tiles:
            nm = by_color.get(color)
            if nm is not None:
                out[nm] = out.get(nm, 0) + 1
        return out

    # ---------------- 绘制 ----------------
    def redraw(self):
        self.delete("all")
        w = self.winfo_width()
        h = self.winfo_height()
        if w < 8 or h < 8:
            return
        _w, _h, cell, ox, oy = self._geom()
        span = self.view["span"]
        cx, cy = self.view["cx"], self.view["cy"]

        # 网格：按缩放档位换疏密，太密就跳到 50 / 100 格一格
        step = 10 if span <= 80 else (50 if span <= 400 else 100)
        half = span / 2.0
        start_x = int(cx - half) - 1
        end_x = int(cx + half) + 1
        start_y = int(cy - half) - 1
        end_y = int(cy + half) + 1

        gx = (start_x // step) * step
        while gx <= end_x:
            px = gx * cell + ox
            if 0 <= px <= w:
                major = (gx % (step * 5) == 0)
                self.create_line(px, 0, px, h, fill=grid_color(major))
            gx += step
        gy = (start_y // step) * step
        while gy <= end_y:
            py = gy * cell + oy
            if 0 <= py <= h:
                major = (gy % (step * 5) == 0)
                self.create_line(0, py, w, py, fill=grid_color(major))
            gy += step

        # 自定义范围边框
        min_x, min_y, max_x, max_y = self._range()
        x1, y1 = self.to_screen(min_x - 0.5, min_y - 0.5)
        x2, y2 = self.to_screen(max_x + 0.5, max_y + 0.5)
        self.create_rectangle(x1, y1, x2, y2, outline=range_edge(), width=1)

        # 地块
        size = max(2.0, cell * 0.82)
        for x, y, color in self._tiles:
            px, py = self.to_screen(x, y)
            if px < -size or py < -size or px > w + size or py > h + size:
                continue
            self.create_rectangle(px - size / 2.0, py - size / 2.0,
                                  px + size / 2.0, py + size / 2.0,
                                  fill=color, outline="")

        # 数据端识别出的指令
        for a in self._acts:
            px, py = self.to_screen(a["x"], a["y"])
            if px < -30 or py < -30 or px > w + 30 or py > h + 30:
                continue
            color = action_color(a["action"])
            r = max(5.0, cell * 0.66)
            self.create_oval(px - r, py - r, px + r, py + r,
                             outline=color, width=2)
            d2 = max(1.6, cell * 0.2)
            self.create_oval(px - d2, py - d2, px + d2, py + d2,
                             fill=color, outline="")
            if span <= 140:
                bits = [a["action"]]
                if a["land"]:
                    bits.append(a["land"])
                elif a["level"] is not None:
                    bits.append("Lv.%s" % a["level"])
                if a["team"]:
                    bits.append(a["team"])
                label = " ".join([b for b in bits if b])
                if label:
                    self._text(px + r + 4, py - r - 2, label, color, "w")
                if span <= 60 and a["garrison"] is not None:
                    sub = "守军%s" % a["garrison"]
                    if a["march"]:
                        try:
                            sub += " 行军%d分" % int(round(float(a["march"]) / 60.0))
                        except Exception:
                            pass
                    self._text(px + r + 4, py + r + 2, sub, coord_text(), "w")

        # 坐标刻度
        self._text(8, h - 10, "%d, %d" % (int(cx - half), int(cy - half)),
                   coord_text(), "sw")
        self._text(w - 8, 10, "%d, %d" % (int(cx + half), int(cy + half)),
                   coord_text(), "ne")

        # 空态
        if not self._tiles and not self._acts:
            self.create_text(w / 2.0, h / 2.0,
                             text="范围内暂无地块\n点右侧「从战报同步占领」，或等数据端上报指令",
                             fill=empty_text(), anchor="center", justify="center",
                             font=(T.FONT, 9))

    def _text(self, x, y, s, color, anchor="nw"):
        # 深色底上先描一层阴影，避免和网格线糊在一起；浅色底不需要
        self.create_text(x + 0.6, y + 0.6, text=s,
                         fill="#ffffff" if _pro_mode() else "#04120b",
                         anchor=anchor, font=(T.MONO, 7))
        self.create_text(x, y, text=s, fill=color, anchor=anchor,
                         font=(T.MONO, 7))

    # ---------------- 交互 ----------------
    def _press(self, e):
        self._drag = (e.x, e.y)
        try:
            self.configure(cursor="fleur")
        except Exception:
            pass

    def _motion(self, e):
        self._hover(e)
        if not self._drag:
            return
        lx, ly = self._drag
        _w, _h, cell, _ox, _oy = self._geom()
        self.view["cx"] -= (e.x - lx) / cell
        self.view["cy"] -= (e.y - ly) / cell
        self._drag = (e.x, e.y)
        self.clamp_view()
        self.redraw()

    def _release(self, e=None):
        self._drag = None
        try:
            self.configure(cursor="")
        except Exception:
            pass

    def _hover(self, e):
        if not self.on_coord:
            return
        x, y = self.to_world(e.x, e.y)
        self.on_coord(int(round(x)), int(round(y)))

    def _wheel(self, e):
        step = e.delta or 0
        if not step:
            return
        self.zoom_at(1 / 1.15 if step > 0 else 1.15, e.x, e.y)


class SandboxPage(W.Page):
    title = "战场沙盘"
    subtitle = "战报占领地块 · 数据端出征/驻守指令 · 拖拽平移 滚轮缩放"

    # 战场沙盘是高级同盟会员（tier 3/4/5）独占功能
    NEED_TIER = 3

    def build(self):
        root = tk.Frame(self, bg=T.BG)
        root.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        # 会员闸门容器（等级不足时显示升级引导）
        self.gate_box = tk.Frame(root, bg=T.BG)
        self.gate_box.pack(fill="both", expand=True)

        # 正文容器（等级足够时显示）
        self.content = tk.Frame(root, bg=T.BG)
        self.content.pack(fill="both", expand=True)
        root = self.content

        # ---------- 左侧：地图 ----------
        left = tk.Frame(root, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)

        head = tk.Frame(left, bg=T.CARD)
        head.pack(fill="x", padx=12, pady=(10, 8))

        self.lbl_range = tk.Label(head, text="范围 —", bg=T.BRAND_L, fg=T.BRAND_D,
                                  font=T.F_SMALL, padx=8, pady=2)
        self.lbl_range.pack(side="left")
        self.lbl_act = tk.Label(head, text="识别操作 0", bg=T.BG, fg=T.INK2,
                                font=T.F_SMALL, padx=8, pady=2)
        self.lbl_act.pack(side="left", padx=(6, 0))
        self.lbl_coord = tk.Label(head, text="—, —", bg=T.BG, fg=T.INK2,
                                  font=(T.MONO, 8), padx=8, pady=2)
        self.lbl_coord.pack(side="left", padx=(6, 0))

        for text, cmd in (("全览范围", self._reset),
                          ("缩小", lambda: self.map.zoom(1.4)),
                          ("放大", lambda: self.map.zoom(1 / 1.4))):
            W.btn(head, text, cmd).pack(side="right", padx=(6, 0))

        self.map = MapCanvas(left, on_coord=self._on_coord)
        self.map.pack(fill="both", expand=True, padx=12, pady=(0, 6))

        legend = tk.Frame(left, bg=T.CARD)
        legend.pack(fill="x", padx=12, pady=(0, 10))
        for color, text in ((side_color("blue"), "我方 / 友方"),
                            (side_color("red"), "敌方"),
                            (action_color("出征"), "出征"),
                            (action_color("驻守"), "驻守")):
            dot = tk.Canvas(legend, width=10, height=10, bg=T.CARD,
                            highlightthickness=0, bd=0)
            dot.create_oval(1, 1, 9, 9, fill=color, outline="")
            dot.pack(side="left", padx=(0, 4))
            tk.Label(legend, text=text, bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY).pack(side="left", padx=(0, 14))
        tk.Label(legend, text="拖拽平移 · 滚轮缩放", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="right")

        # ---------- 右侧：控制面板 ----------
        right = tk.Frame(root, bg=T.BG, width=304)
        right.pack(side="left", fill="y", padx=(12, 0))
        right.pack_propagate(False)

        card1 = tk.Frame(right, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        card1.pack(fill="x")

        def _cnt(row):
            self.lbl_ally_count = tk.Label(row, text="0/5", bg=T.CARD,
                                           fg=T.INK3, font=T.F_TINY)
            self.lbl_ally_count.pack(side="right")

        W.section(card1, "沙盘同盟", right=_cnt)

        self.ally_box = tk.Frame(card1, bg=T.CARD)
        self.ally_box.pack(fill="x", padx=14, pady=(0, 8))

        form = tk.Frame(card1, bg=T.CARD)
        form.pack(fill="x", padx=14, pady=(2, 0))
        self.e_name = ttk.Entry(form, font=T.F_BODY)
        self.e_name.pack(fill="x", pady=(0, 6))
        row2 = tk.Frame(form, bg=T.CARD)
        row2.pack(fill="x", pady=(0, 6))
        self.v_side = tk.StringVar(value="我方（蓝）")
        ttk.Combobox(row2, values=["我方（蓝）", "敌方（红）"], width=11,
                     state="readonly", textvariable=self.v_side,
                     font=T.F_BODY).pack(side="left")
        self.e_rel = ttk.Entry(row2, font=T.F_BODY)
        self.e_rel.pack(side="left", fill="x", expand=True, padx=(6, 0))
        self.e_rel.insert(0, "关系（友方/敌方/中立）")

        ops = tk.Frame(card1, bg=T.CARD)
        ops.pack(fill="x", padx=14, pady=(0, 12))
        W.btn(ops, "添加同盟", self._add_ally).pack(side="left")

        card2 = tk.Frame(right, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        card2.pack(fill="x", pady=(12, 0))
        W.section(card2, "范围与同步", "BATTLE")

        grid = tk.Frame(card2, bg=T.CARD)
        grid.pack(fill="x", padx=14)
        self.vs = {}
        for i, (key, label) in enumerate((("min_x", "起点 X"), ("min_y", "起点 Y"),
                                          ("max_x", "终点 X"), ("max_y", "终点 Y"))):
            cellf = tk.Frame(grid, bg=T.CARD)
            cellf.grid(row=i // 2, column=i % 2, sticky="ew",
                       padx=(0, 8), pady=(0, 6))
            tk.Label(cellf, text=label, bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY, anchor="w").pack(fill="x")
            var = tk.StringVar()
            self.vs[key] = var
            ttk.Entry(cellf, textvariable=var, width=8,
                      font=T.F_BODY).pack(fill="x")
        grid.grid_columnconfigure(0, weight=1)
        grid.grid_columnconfigure(1, weight=1)

        ops2 = tk.Frame(card2, bg=T.CARD)
        ops2.pack(fill="x", padx=14, pady=(2, 0))
        W.btn(ops2, "保存范围", self._save_range).pack(side="left")
        W.primary_button(ops2, "从战报同步占领", self._sync).pack(side="left", padx=(6, 0))

        self.lbl_hint = tk.Label(
            card2, text="沙盘只展示战报中的占领坐标，范围决定视野与同步边界。",
            bg=T.CARD, fg=T.INK3, font=T.F_TINY,
            wraplength=262, justify="left", anchor="w")
        self.lbl_hint.pack(fill="x", padx=14, pady=(8, 4))

        self.lbl_stat = tk.Label(card2, text="", bg=T.CARD, fg=T.INK2,
                                 font=T.F_TINY, wraplength=262,
                                 justify="left", anchor="w")
        self.lbl_stat.pack(fill="x", padx=14, pady=(0, 12))

        # ---------- 战线情况汇报 ----------
        card3 = tk.Frame(right, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        card3.pack(fill="x", pady=(12, 0))
        W.section(card3, "战线情况汇报", "今日我方在该区域打掉 / 丢失 的土地")
        frm = tk.Frame(card3, bg=T.CARD)
        frm.pack(fill="x", padx=14, pady=(0, 6))
        tk.Label(frm, text="日期", bg=T.CARD, fg=T.INK2,
                 font=T.F_TINY).pack(side="left")
        self.v_date = tk.StringVar(value=time.strftime("%Y-%m-%d"))
        ttk.Entry(frm, textvariable=self.v_date, width=12,
                  font=T.F_BODY).pack(side="left", padx=(6, 6))
        W.btn(frm, "统计", self._stat_frontline).pack(side="left")
        self.lbl_frontline = tk.Label(
            card3, text="点击「统计」生成今日战线汇报（默认按沙盘范围过滤）",
            bg=T.CARD, fg=T.INK2, font=T.F_SMALL, wraplength=262,
            justify="left", anchor="w")
        self.lbl_frontline.pack(fill="x", padx=14, pady=(0, 12))

        self._aid = None
        self._live = None
        self._fl_done = False

    def destroy(self):
        try:
            self._stop_live()
        except Exception:
            pass
        tk.Frame.destroy(self)

    # ---------------- 生命周期 ----------------
    def on_show(self):
        self._check_tier()

    def refresh(self):
        self._check_tier()

    def _check_tier(self):
        """会员闸门：高级同盟会员（tier 3/4/5）才能进沙盘。

        等级不够时只显示升级引导，不发任何沙盘数据请求。
        """
        if not self.api.logged_in:
            self._show_hint("请先登录后使用战场沙盘。")
            return
        api = self.api

        def work():
            return api.member_level()

        def done(lv):
            self.loaded = True
            if int(lv or 0) < self.NEED_TIER:
                self._show_gate(lv)
                return
            self._hide_gate()
            self._load_sandbox()
            self._start_live()

        def fail(e):
            # 等级查不到时按最低等级处理，避免越权看到沙盘
            self._show_gate(0)

        W.run_async(self, work, done, fail)

    def _show_gate(self, tier):
        """显示升级引导，隐藏沙盘正文并停掉实时刷新。"""
        self._stop_live()
        self.content.pack_forget()
        for c in self.gate_box.winfo_children():
            c.destroy()
        W.member_gate(self.gate_box, tier=tier, tier_label="",
                      need_tier=self.NEED_TIER, feature="战场沙盘",
                      sub="战场沙盘为高级同盟会员专属功能，"
                          "升级后即可查看战报占领地块与数据端出征驻守指令。",
                      on_upgrade=self._go_subscribe)
        self.gate_box.pack(fill="both", expand=True)

    def _hide_gate(self):
        for c in self.gate_box.winfo_children():
            c.destroy()
        self.gate_box.pack_forget()
        self.content.pack(fill="both", expand=True)

    def _go_subscribe(self):
        """跳到订阅页升级会员。"""
        try:
            self.app.goto("subscribe")
        except Exception:
            self.toast("请在左侧「个人 · 会员订阅」中升级", "info")

    def _load_sandbox(self):
        self.busy(True)
        api = self.api

        def work():
            al = api.current_alliance()
            if not al:
                return {"no_alliance": True}
            return {"aid": al.get("id"), "data": api.sandbox(al.get("id"))}

        def done(out):
            self.busy(False)
            if out.get("no_alliance"):
                self._aid = None
                self._show_hint("当前账号未绑定同盟。\n\n"
                                "沙盘按同盟隔离，先加入/建立同盟后再来。")
                return
            self._aid = out.get("aid")
            self._apply(out.get("data") or {})

        def fail(e):
            self.busy(False)
            msg = getattr(e, "message", str(e))
            self._show_hint("沙盘加载失败：%s" % msg, warn=True)

        W.run_async(self, work, done, fail)

    def _show_hint(self, text, warn=False):
        self.map.data = None
        self.map.delete("all")
        self.map.create_text(10, 10, text="", fill=map_bg(), anchor="nw")
        self.lbl_range.configure(text="范围 —")
        self.lbl_act.configure(text="识别操作 0")
        for c in self.ally_box.winfo_children():
            c.destroy()
        tk.Label(self.ally_box, text=text, bg=T.CARD,
                 fg=T.WARN if warn else T.INK2, font=T.F_SMALL,
                 wraplength=258, justify="left", anchor="w").pack(fill="x")
        self.lbl_hint.configure(text="")
        self.lbl_stat.configure(text="")

    def _apply(self, d):
        self.map.set_data(d)
        min_x, min_y, max_x, max_y = self.map._range()
        self.lbl_range.configure(
            text="范围 %s,%s → %s,%s" % (pad4(min_x), pad4(min_y),
                                        pad4(max_x), pad4(max_y)))
        self.vs["min_x"].set(str(min_x))
        self.vs["min_y"].set(str(min_y))
        self.vs["max_x"].set(str(max_x))
        self.vs["max_y"].set(str(max_y))
        self.lbl_act.configure(text="识别操作 %d" % len(d.get("actions") or []))
        allies = d.get("allies") or []
        self.lbl_ally_count.configure(text="%d/5" % len(allies))
        self._fill_allies(allies)
        self._fill_stats(d)
        if not self._fl_done and self._aid:
            self._fl_done = True
            self._stat_frontline()

    def _fill_allies(self, allies):
        for c in self.ally_box.winfo_children():
            c.destroy()
        if not allies:
            tk.Label(self.ally_box,
                     text="尚未添加同盟，添加后战报地块才会着色",
                     bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                     wraplength=258, justify="left", anchor="w").pack(fill="x")
            return
        for a in allies:
            row = tk.Frame(self.ally_box, bg=T.CARD)
            row.pack(fill="x", pady=2)
            dot = tk.Canvas(row, width=10, height=10, bg=T.CARD,
                            highlightthickness=0, bd=0)
            dot.create_oval(1, 1, 9, 9,
                            fill=side_color(a.get("side")),
                            outline="")
            dot.pack(side="left", padx=(0, 6), pady=(3, 0))
            tk.Label(row, text=a.get("name") or "", bg=T.CARD, fg=T.INK,
                     font=T.F_SMALL, anchor="w").pack(side="left")
            rel = a.get("relation") or ("敌方" if a.get("side") == "red" else "我方")
            tk.Label(row, text=rel, bg=T.CARD,
                     fg=side_color(a.get("side")),
                     font=T.F_TINY).pack(side="left", padx=(6, 0))
            W.flat_button(row, "移除",
                          lambda r=a.get("id"): self._del_ally(r),
                          fg=T.INK3).pack(side="right")

    def _fill_stats(self, d):
        counts = self.map.tile_counts()
        allies = d.get("allies") or []
        if not allies:
            self.lbl_stat.configure(text="暂无地块")
            return
        parts = []
        for a in allies:
            nm = a.get("name") or ""
            parts.append("%s：%d 格" % (nm, counts.get(nm, 0)))
        self.lbl_stat.configure(text="　".join(parts))

    def _stat_frontline(self):
        if not self._aid:
            self.toast("请先加入同盟", "err")
            return
        rng = None
        try:
            rng = {"minX": int(self.vs["min_x"].get()), "minY": int(self.vs["min_y"].get()),
                   "maxX": int(self.vs["max_x"].get()), "maxY": int(self.vs["max_y"].get())}
        except Exception:
            rng = None
        date = self.v_date.get().strip()
        api = self.api

        def work():
            return api.sandbox_frontline(self._aid, date, rng)

        def done(d):
            if not d:
                self.lbl_frontline.configure(text="暂无数据")
                return
            txt = ("%s\n打掉土地：%d 块（歼灭敌军兵力 %s）\n丢失土地：%d 块（自身折损 %s）"
                   % (d.get("date"), d.get("conquered", 0),
                      "{:,}".format(d.get("conqueredEnemyLost", 0)),
                      d.get("lost", 0), "{:,}".format(d.get("lostOurLost", 0))))
            if d.get("hasRange"):
                txt += "\n（已按沙盘范围过滤）"
            self.lbl_frontline.configure(text=txt)

        def fail(e):
            self.toast("战线汇报失败：%s" % getattr(e, "message", e), "err")

        self.busy(True)
        W.run_async(self, work, lambda r: (self.busy(False), done(r)),
                    lambda e: (self.busy(False), fail(e)))

    def _on_coord(self, x, y):
        self.lbl_coord.configure(text="%d, %d" % (x, y))

    def _reset(self):
        self.map.reset_view()
        self.map.redraw()

    # ---------------- 实时刷新 ----------------
    def _start_live(self):
        if self._live is not None:
            return
        self._live = self.after(15000, self._live_tick)

    def _stop_live(self):
        """停掉实时刷新（会员闸门拦下时用，避免空跑请求）。"""
        if self._live is None:
            return
        try:
            self.after_cancel(self._live)
        except Exception:
            pass
        self._live = None

    def _live_tick(self):
        self._live = None
        try:
            if self.winfo_ismapped():
                self._pull_actions()
        finally:
            if self._live is None:
                try:
                    self._live = self.after(15000, self._live_tick)
                except Exception:
                    self._live = None

    def _pull_actions(self):
        """数据端屏幕识别是实时上报的，沙盘开着时只刷数据，不动视野。"""
        if not self._aid:
            return
        api, aid = self.api, self._aid

        def work():
            return api.sandbox(aid)

        def done(d):
            if not d or self.map.data is None:
                return
            self.map.data["actions"] = d.get("actions") or []
            self.map.data["tiles"] = d.get("tiles") or []
            self.map.data["sandbox"] = d.get("sandbox") or self.map.data.get("sandbox")
            self.map._prepare()
            self.map.redraw()
            self.lbl_act.configure(text="识别操作 %d" % len(d.get("actions") or []))
            self._fill_stats(self.map.data)

        W.run_async(self, work, done, lambda e: None)

    # ---------------- 操作 ----------------
    def _add_ally(self):
        if not self._aid:
            self.toast("未绑定同盟，无法编辑沙盘", "err")
            return
        name = self.e_name.get().strip()
        if not name:
            self.toast("请填写同盟名称", "err")
            return
        side = "blue" if self.v_side.get().startswith("我方") else "red"
        rel = self.e_rel.get().strip()
        if "关系" in rel:
            rel = ""
        api, aid = self.api, self._aid

        def work():
            return api.sandbox_ally_add(aid, name, side, rel)

        def done(_):
            self.e_name.delete(0, "end")
            self.e_rel.delete(0, "end")
            self.toast("已添加同盟「%s」" % name, "ok")
            self.refresh()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _del_ally(self, rid):
        if not rid:
            return
        api = self.api

        def work():
            return api.sandbox_ally_del(rid)

        def done(_):
            self.toast("已移除", "ok")
            self.refresh()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _read_range(self):
        out = []
        for key in ("min_x", "min_y", "max_x", "max_y"):
            try:
                out.append(int(round(float(self.vs[key].get().strip()))))
            except Exception:
                self.toast("请填写完整的范围坐标", "err")
                return None
        return out

    def _save_range(self):
        if not self._aid:
            self.toast("未绑定同盟，无法保存范围", "err")
            return
        vals = self._read_range()
        if vals is None:
            return
        min_x, min_y, max_x, max_y = vals
        if min_x < 1 or min_y < 1 or max_x > 1501 or max_y > 1501:
            self.toast("坐标需在 1–1501 之间", "err")
            return
        if max_x - min_x < 9 or max_y - min_y < 9:
            self.toast("范围至少 10×10 格", "err")
            return
        api, aid = self.api, self._aid

        def work():
            return api.sandbox_range(aid, min_x, min_y, max_x, max_y)

        def done(_):
            self.toast("范围已保存", "ok")
            self.refresh()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _sync(self):
        if not self._aid:
            self.toast("未绑定同盟，无法同步", "err")
            return
        self.lbl_hint.configure(text="正在同步战报…", fg=T.INK3)
        api, aid = self.api, self._aid

        def work():
            out = api.sandbox_sync(aid) or {}
            return {"out": out, "fresh": api.sandbox(aid)}

        def done(r):
            out = r.get("out") or {}
            hint = out.get("hint") or "同步完成，归属 %s 块土地。" % out.get("assigned", 0)
            self.lbl_hint.configure(text=hint,
                                    fg=T.WARN if out.get("hint") else T.INK3)
            self._apply(r.get("fresh") or {})
            if out.get("assigned"):
                self.toast("同步完成，归属 %s 块土地" % out.get("assigned"), "ok")

        def fail(e):
            self.lbl_hint.configure(text=getattr(e, "message", str(e)), fg=T.WARN)

        W.run_async(self, work, done, fail)
