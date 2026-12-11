# -*- coding: utf-8 -*-
"""模拟器相关控件：武将 / 战法 / 宝物选择器、单边阵容编辑器、胜率条。

这些控件同时被「战斗模拟」「英雄对比」「战报推演」三个页面复用，
所以单独抽出来，数据格式与后端 /api/sim 的 config 保持一致。
"""

import tkinter as tk

from tkinter import ttk

from . import theme as T
from . import widgets as W


POS_ORDER = [2, 1, 0]                    # 大营 / 中军 / 前锋（自上而下）
POS_NAME = {2: "大营", 1: "中军", 0: "前锋"}
POS_KEY = {2: "rear", 1: "mid", 0: "front"}
POS_INDEX = {"rear": 2, "mid": 1, "front": 0}

QUALITY_COLOR = {
    "S": T.WARN, "A": T.GOLD, "B": T.CYAN,
    "5-S": T.WARN, "4-A": T.GOLD, "3-B": T.CYAN,
    "2-UC": "#64748b", "1-C": "#94a3b8",
}
KIND_NAME = {
    "active": "主动", "chase": "追击", "command": "指挥",
    "passive": "被动", "normal": "普攻", "dot": "持续", "all": "全部",
}


def quality_stars(q):
    """品质原始值是「4-SR / 5-S / 2-UC」这种，统一显示成星级。"""
    s = str(q or "")
    try:
        n = int(s[0])
    except Exception:
        return s or "—"
    if 1 <= n <= 6:
        return "★" * n
    return s


def quality_color(q):
    s = str(q or "")
    n = 0
    try:
        n = int(s[0])
    except Exception:
        n = 0
    if n >= 5:
        return T.WARN
    if n == 4:
        return "#7c3aed"
    if n == 3:
        return T.CYAN
    if n == 2:
        return "#0f7a52"
    return QUALITY_COLOR.get(s, "#64748b")


# ============================== 元数据缓存 ==============================
class MetaCache(object):
    """武将 / 战法 / 宝物数据只在首次进入模拟器时拉一次，之后全进程复用。"""

    def __init__(self, api):
        self.api = api
        self.data = None
        self.hero_by_id = {}
        self.tactic_by_id = {}
        self.treasure_by_id = {}
        self._loading = False

    def ensure(self, on_ready=None, on_error=None):
        if self.data is not None:
            if on_ready:
                on_ready(self)
            return

        def work():
            return self.api.sim_meta()

        def done(d):
            self.data = d or {}
            for h in self.data.get("heroes") or []:
                self.hero_by_id[h["id"]] = h
            for t in self.data.get("tactics") or []:
                self.tactic_by_id[t["id"]] = t
            for x in self.data.get("treasures") or []:
                self.treasure_by_id[x["id"]] = x
            if on_ready:
                on_ready(self)

        W.run_async(None, work, done, on_error)

    # --- 便捷访问 ---
    @property
    def heroes(self):
        return (self.data or {}).get("heroes") or []

    @property
    def tactics(self):
        return (self.data or {}).get("tactics") or []

    @property
    def treasures(self):
        return (self.data or {}).get("treasures") or []

    def hero(self, hid):
        return self.hero_by_id.get(hid)

    def tactic(self, tid):
        return self.tactic_by_id.get(tid)

    def treasure(self, xid):
        return self.treasure_by_id.get(xid)

    def troop_names(self, hero):
        names = []
        troops = (self.data or {}).get("troops") or []
        system = (hero or {}).get("system") or ""
        for t in troops:
            if t.get("system") == system:
                names.append(t["name"])
        for n in (hero or {}).get("availTroops") or []:
            if n not in names:
                names.insert(0, n)
        return names


def hero_stats(hero, level):
    """按等级折算四维（不含加点），用于卡片展示。"""
    if not hero:
        return {}
    lv = max(1, int(level or 1)) - 1
    return {
        "攻击": int(round(hero.get("attack", 0) + (hero.get("attGrow") or 0) * lv)),
        "防御": int(round(hero.get("def", 0) + (hero.get("defGrow") or 0) * lv)),
        "谋略": int(round(hero.get("ruse", 0) + (hero.get("ruseGrow") or 0) * lv)),
        "速度": int(round(hero.get("speed", 0) + (hero.get("speedGrow") or 0) * lv)),
        "攻城": int(round(hero.get("siege", 0) + (hero.get("siegeGrow") or 0) * lv)),
    }


# ============================== 通用选择器 ==============================
class PickerDialog(tk.Toplevel):
    """可搜索的通用选择窗口：武将 / 战法 / 宝物共用。"""

    def __init__(self, parent, title, items, columns, on_pick,
                 search_keys=None, filters=None, subtitle=""):
        tk.Toplevel.__init__(self, parent)
        self.title(title)
        self.configure(bg=T.BG)
        self.geometry("760x560")
        self.transient(parent.winfo_toplevel())
        self.grab_set()
        self.items = list(items or [])
        self.columns = columns
        self.search_keys = search_keys or [c[0] for c in columns]
        self.on_pick = on_pick
        self.picked = None
        self._filters = filters or []
        self._filter_vars = {}

        head = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        head.pack(fill="x")
        bar = tk.Frame(head, bg=T.CARD)
        bar.pack(fill="x", padx=14, pady=10)

        tk.Label(bar, text="搜索", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(bar, textvariable=self.var_kw, width=20, font=T.F_BODY)
        e.pack(side="left", padx=(6, 12))
        e.bind("<KeyRelease>", lambda ev: self._render())
        self.e_kw = e

        for key, label, values in self._filters:
            tk.Label(bar, text=label, bg=T.CARD, fg=T.INK2,
                     font=T.F_SMALL).pack(side="left")
            var = tk.StringVar(value="全部")
            cb = W.combo(bar, ["全部"] + list(values), width=10, textvariable=var)
            cb.pack(side="left", padx=(6, 12))
            cb.bind("<<ComboboxSelected>>", lambda ev: self._render())
            self._filter_vars[key] = var

        if subtitle:
            tk.Label(head, text=subtitle, bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY, anchor="w").pack(fill="x", padx=16, pady=(0, 8))

        body = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        body.pack(fill="both", expand=True, padx=0, pady=(8, 0))
        self.tbl = W.DataTable(body, columns, height=18, on_double=self._pick,
                               sortable=True)
        self.tbl.pack(fill="both", expand=True, padx=12, pady=10)

        foot = tk.Frame(self, bg=T.BG)
        foot.pack(fill="x", pady=10, padx=14)
        self.lbl = tk.Label(foot, text="", bg=T.BG, fg=T.INK2, font=T.F_SMALL)
        self.lbl.pack(side="left")
        W.primary_button(foot, "选择", self._pick).pack(side="right")
        W.btn(foot, "取消", self.destroy).pack(side="right", padx=(0, 8))

        e.bind("<Return>", lambda ev: self._pick())
        self.tbl.tree.bind("<Return>", lambda ev: self._pick())

        self._render()
        self._center(parent)
        e.focus_set()

    def _center(self, parent):
        self.update_idletasks()
        p = parent.winfo_toplevel()
        x = p.winfo_rootx() + (p.winfo_width() - self.winfo_width()) // 2
        y = p.winfo_rooty() + (p.winfo_height() - self.winfo_height()) // 3
        self.geometry("+%d+%d" % (max(0, x), max(0, y)))

    def _visible(self):
        kw = self.var_kw.get().strip().lower()
        out = []
        for it in self.items:
            ok = True
            for key, var in self._filter_vars.items():
                v = var.get()
                if v and v != "全部" and str(it.get(key) or "") != v:
                    ok = False
                    break
            if not ok:
                continue
            if kw:
                blob = " ".join(str(it.get(k) or "") for k in self.search_keys).lower()
                if kw not in blob:
                    continue
            out.append(it)
        return out

    def _render(self):
        rows = self._visible()
        self.tbl.set_rows(rows)
        self.lbl.configure(text="共 %d 条%s" % (
            len(rows), "" if len(rows) == len(self.items) else "（已筛选）"))

    def _pick(self):
        row = self.tbl.selected()
        if not row:
            return
        self.picked = row
        if self.on_pick:
            self.on_pick(row)
        self.destroy()


def pick_hero(parent, cache, on_pick):
    heroes = []
    for h in cache.heroes:
        heroes.append({
            "id": h["id"],
            "name": h["name"],
            "country": h.get("country") or "",
            "system": h.get("system") or "",
            "quality": h.get("quality") or "",
            "cost": h.get("cost"),
            "tacticName": h.get("tacticName") or "",
        })
    PickerDialog(
        parent, "选择武将", heroes,
        [("name", "武将", 130, "w"),
         ("country", "势力", 60, "center"),
         ("system", "兵种", 60, "center"),
         ("quality", "品质", 70, "center"),
         ("cost", "Cost", 60, "center"),
         ("tacticName", "自带战法", 200, "w")],
        on_pick, search_keys=["name", "tacticName"],
        filters=[("country", "势力", ["魏", "蜀", "吴", "群", "汉", "晋"]),
                 ("system", "兵种", ["步", "骑", "弓", "器"])],
        subtitle="双击直接选中；同名武将优先按卡片编号匹配自带战法")


def pick_tactic(parent, cache, on_pick):
    rows = []
    for t in cache.tactics:
        rows.append({
            "id": t["id"],
            "name": t["name"],
            "kind": KIND_NAME.get(t.get("kind"), t.get("kind") or ""),
            "quality": t.get("quality") or "",
            "probability": t.get("probability") or "",
            "targetType": t.get("targetType") or "",
            "desc": t.get("desc") or "",
        })
    PickerDialog(
        parent, "选择战法", rows,
        [("name", "战法", 140, "w"),
         ("kind", "类型", 70, "center"),
         ("quality", "品质", 60, "center"),
         ("probability", "发动率", 70, "center"),
         ("targetType", "目标", 230, "w")],
        on_pick, search_keys=["name", "desc"],
        filters=[("kind", "类型", ["主动", "追击", "指挥", "被动"])],
        subtitle="选中后可在卡片里单独调战法等级（1~10）")


def pick_treasure(parent, cache, on_pick):
    rows = []
    for t in cache.treasures:
        rows.append({
            "id": t["id"],
            "name": t["name"],
            "quality": t.get("quality") or "",
            "type": t.get("type") or "",
            "desc": t.get("desc") or "",
        })
    PickerDialog(
        parent, "选择宝物", rows,
        [("name", "宝物", 110, "w"),
         ("quality", "品质", 80, "center"),
         ("type", "类型", 80, "center"),
         ("desc", "效果", 420, "w")],
        on_pick, search_keys=["name", "desc"],
        subtitle="宝物等级影响词条数值，满级为 10")



def _iv(var, dflt=0):
    """IntVar 在输入框为空/非法时会抛 TclError，统一兜底。"""
    try:
        return int(var.get())
    except Exception:
        return int(dflt)

# ============================== 小控件 ==============================
def spin(parent, var, lo, hi, width=5, step=1):
    s = tk.Spinbox(parent, from_=lo, to=hi, increment=step, width=width,
                   textvariable=var, relief="flat", bd=0, bg="#f7fbf9",
                   fg=T.INK, buttonbackground="#eef6f1", font=T.F_SMALL,
                   highlightthickness=1, highlightbackground=T.LINE,
                   justify="center")
    return s


def chip(parent, text, fg=T.BRAND_D, bg=T.BRAND_L):
    return tk.Label(parent, text=text, bg=bg, fg=fg, font=T.F_TINY,
                    padx=5, pady=1)


# ============================== 武将卡 ==============================
class HeroSlot(tk.Frame):
    """阵容里的一个位置（大营 / 中军 / 前锋）。"""

    def __init__(self, parent, cache, pos_index, on_change=None):
        tk.Frame.__init__(self, parent, bg=T.CARD, highlightthickness=1,
                          highlightbackground=T.LINE)
        self.cache = cache
        self.pos = pos_index
        self.data = None
        self.on_change = on_change
        self._vars = {}

        self.head = tk.Frame(self, bg=T.CARD)
        self.head.pack(fill="x", padx=10, pady=(6, 0))
        self.lbl_pos = tk.Label(self.head, text=POS_NAME[pos_index], bg=T.CARD,
                                fg=T.INK3, font=T.F_TINY, width=4, anchor="w")
        self.lbl_pos.pack(side="left")
        self.lbl_name = tk.Label(self.head, text="未选择武将", bg=T.CARD,
                                 fg=T.INK3, font=(T.FONT, 9, "bold"), anchor="w")
        self.lbl_name.pack(side="left", padx=(4, 0))
        self.btn_pick = W.flat_button(self.head, "选将", self._choose)
        self.btn_pick.pack(side="right")

        self.body = tk.Frame(self, bg=T.CARD)
        self.body.pack(fill="x", padx=10, pady=(2, 7))

        self._build_empty()

    # ---------------- 空状态 ----------------
    def _build_empty(self):
        for c in self.body.winfo_children():
            c.destroy()
        tk.Label(self.body, text="点击右侧「选将」添加武将",
                 bg=T.CARD, fg=T.INK3, font=T.F_SMALL, anchor="w").pack(fill="x", pady=6)

    # ---------------- 选择 ----------------
    def _choose(self):
        def done(row):
            self.set_hero(row["id"])
        pick_hero(self, self.cache, done)

    def set_hero(self, hero_id, keep=True):
        hero = self.cache.hero(hero_id)
        if not hero:
            return
        old = self.data or {}
        pos_key = POS_KEY[self.pos]
        troops = old.get("troops") or 10000
        self.data = {
            "heroId": hero_id,
            "level": old.get("level") or 40,
            "troops": troops,
            "position": pos_key,
            "troopType": (self.cache.troop_names(hero) or [""])[0],
            "traits": [],
            "tacticIds": [t for t in (old.get("tacticIds") or []) if t][:2],
            "mainTacticLevel": old.get("mainTacticLevel") or 10,
            "tacticLevels": old.get("tacticLevels") or {},
            "treasureId": old.get("treasureId"),
            "treasureLevel": old.get("treasureLevel", 10),
            "alloc": old.get("alloc") or {},
        }
        self._render_filled()
        self._changed()

    def set_data(self, data):
        """从后端 config 或战报复刻结果回填。"""
        self.data = dict(data) if data else None
        if not self.data:
            self.lbl_name.configure(text="未选择武将", fg=T.INK3)
            self._build_empty()
        else:
            self._render_filled()
        self._changed(silent=True)

    def clear(self):
        self.data = None
        self.lbl_name.configure(text="未选择武将", fg=T.INK3)
        self._build_empty()
        self._changed()

    def _changed(self, silent=False):
        if self.on_change and not silent:
            self.on_change()

    # ---------------- 填充 ----------------
    def _render_filled(self):
        d = self.data
        hero = self.cache.hero(d.get("heroId")) or {}
        for c in self.body.winfo_children():
            c.destroy()
        self._vars = {}

        q = hero.get("quality") or ""
        self.lbl_name.configure(
            text="%s  %s·%s" % (hero.get("name") or "?", hero.get("country") or "",
                                hero.get("system") or ""),
            fg=quality_color(q))

        # 第一行：兵种 / 等级 / 兵力
        row1 = tk.Frame(self.body, bg=T.CARD)
        row1.pack(fill="x", pady=(0, 3))

        troops_opts = self.cache.troop_names(hero)
        v_troop = tk.StringVar(value=d.get("troopType") or (troops_opts or [""])[0])
        cb = W.combo(row1, troops_opts, width=8, textvariable=v_troop)
        cb.pack(side="left")
        cb.bind("<<ComboboxSelected>>", lambda e: self._set("troopType", v_troop.get()))

        tk.Label(row1, text="Lv", bg=T.CARD, fg=T.INK3, font=T.F_TINY).pack(side="left", padx=(8, 2))
        v_lv = tk.IntVar(value=int(d.get("level") or 40))
        sp = spin(row1, v_lv, 1, 50, width=4)
        sp.pack(side="left")
        v_lv.trace_add("write", lambda *a: self._set("level", _iv(v_lv, 40), redraw_stats=True))
        self._vars["level"] = v_lv

        tk.Label(row1, text="兵", bg=T.CARD, fg=T.INK3, font=T.F_TINY).pack(side="left", padx=(8, 2))
        v_tp = tk.IntVar(value=int(d.get("troops") or 10000))
        sp2 = spin(row1, v_tp, 100, 30000, width=7, step=500)
        sp2.pack(side="left")
        v_tp.trace_add("write", lambda *a: self._set("troops", _iv(v_tp, 10000)))
        self._vars["troops"] = v_tp

        # 第二行：主战法
        row2 = tk.Frame(self.body, bg=T.CARD)
        row2.pack(fill="x", pady=2)
        tk.Label(row2, text="自带", bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                 width=3, anchor="w").pack(side="left")
        tk.Label(row2, text=(hero.get("tacticName") or "—")[:8], bg=T.CARD,
                 fg=T.INK, font=T.F_SMALL, anchor="w").pack(side="left")
        v_ml = tk.IntVar(value=int(d.get("mainTacticLevel") or 10))
        sp3 = spin(row2, v_ml, 1, 10, width=3)
        sp3.pack(side="left", padx=(6, 0))
        v_ml.trace_add("write", lambda *a: self._set("mainTacticLevel", _iv(v_ml, 10)))
        self._vars["mainTacticLevel"] = v_ml

        # 第三行：两个副战法
        for i in range(2):
            row = tk.Frame(self.body, bg=T.CARD)
            row.pack(fill="x", pady=1)
            tid = (d.get("tacticIds") or [None, None])
            tid = tid + [None] * (2 - len(tid))
            cur = self.cache.tactic(tid[i]) if tid[i] else None
            tk.Label(row, text="战法%d" % (i + 1), bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY, width=4, anchor="w").pack(side="left")
            txt = (cur.get("name") if cur else "未选")
            lbl = tk.Label(row, text=("%s" % txt)[:9], bg="#ffffff" if not cur else T.BRAND_L,
                           fg=T.INK2 if not cur else T.BRAND_D, font=T.F_SMALL,
                           anchor="w", padx=4, cursor="hand2")
            lbl.pack(side="left", fill="x", expand=True)
            lbl.bind("<Button-1>", lambda e, ix=i: self._choose_tactic(ix))
            if cur:
                v = tk.IntVar(value=int((d.get("tacticLevels") or {}).get(str(cur["id"])) or 10))
                sp4 = spin(row, v, 1, 10, width=3)
                sp4.pack(side="right")
                v.trace_add("write", lambda *a, c=cur, vv=v: self._set_tactic_level(c["id"], _iv(vv, 10)))

        # 第四行：宝物
        row4 = tk.Frame(self.body, bg=T.CARD)
        row4.pack(fill="x", pady=(2, 0))
        tr = self.cache.treasure(d.get("treasureId")) if d.get("treasureId") else None
        tk.Label(row4, text="宝物", bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                 width=4, anchor="w").pack(side="left")
        lbl_t = tk.Label(row4, text=(tr.get("name") if tr else "未选"),
                         bg="#ffffff" if not tr else T.GOLD_L,
                         fg=T.INK2 if not tr else T.GOLD, font=T.F_SMALL,
                         anchor="w", padx=4, cursor="hand2")
        lbl_t.pack(side="left", fill="x", expand=True)
        lbl_t.bind("<Button-1>", lambda e: self._choose_treasure())
        if tr:
            v_tl = tk.IntVar(value=int(d.get("treasureLevel") or 0))
            sp5 = spin(row4, v_tl, 0, 10, width=3)
            sp5.pack(side="right")
            v_tl.trace_add("write", lambda *a: self._set("treasureLevel", _iv(v_tl, 0)))

        # 第五行：属性摘要
        st = hero_stats(hero, d.get("level") or 40)
        self.lbl_stats = tk.Label(
            self.body,
            text="攻 %s　防 %s　谋 %s　速 %s" % (st.get("攻击"), st.get("防御"),
                                           st.get("谋略"), st.get("速度")),
            bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w")
        self.lbl_stats.pack(fill="x", pady=(3, 0))

    def _refresh_stats(self):
        hero = self.cache.hero(self.data.get("heroId")) if self.data else None
        if not hero or not hasattr(self, "lbl_stats"):
            return
        st = hero_stats(hero, self.data.get("level") or 40)
        try:
            self.lbl_stats.configure(
                text="攻 %s　防 %s　谋 %s　速 %s" % (st.get("攻击"), st.get("防御"),
                                               st.get("谋略"), st.get("速度")))
        except Exception:
            pass

    def _set(self, key, value, redraw_stats=False):
        if not self.data:
            return
        try:
            self.data[key] = value
        except Exception:
            return
        if redraw_stats:
            self._refresh_stats()
        self._changed()

    def _set_tactic_level(self, tid, lv):
        if not self.data:
            return
        levels = dict(self.data.get("tacticLevels") or {})
        levels[str(tid)] = int(lv)
        self.data["tacticLevels"] = levels
        self._changed()

    def _choose_tactic(self, index):
        def done(row):
            if not self.data:
                return
            ids = list(self.data.get("tacticIds") or [])
            while len(ids) < 2:
                ids.append(None)
            ids[index] = row["id"]
            # 不允许与自带战法重复
            hero = self.cache.hero(self.data["heroId"]) or {}
            if row["id"] == hero.get("tacticId"):
                ids[index] = None
            self.data["tacticIds"] = [i for i in ids if i]
            levels = dict(self.data.get("tacticLevels") or {})
            levels.setdefault(str(row["id"]), 10)
            self.data["tacticLevels"] = levels
            self._render_filled()
            self._changed()
        pick_tactic(self, self.cache, done)

    def _choose_treasure(self):
        def done(row):
            if not self.data:
                return
            self.data["treasureId"] = row["id"]
            if not self.data.get("treasureLevel"):
                self.data["treasureLevel"] = 10
            self._render_filled()
            self._changed()
        pick_treasure(self, self.cache, done)


# ============================== 单边阵容 ==============================
class SideEditor(tk.Frame):
    """一支队伍（3 个位置 + 队伍名 + 士气）。"""

    def __init__(self, parent, cache, side, on_change=None):
        tk.Frame.__init__(self, parent, bg=T.CARD, highlightthickness=1,
                          highlightbackground=T.LINE)
        self.cache = cache
        self.side = side
        self.on_change = on_change
        self.slots = {}

        top = tk.Frame(self, bg=T.CARD)
        top.pack(fill="x", padx=12, pady=(10, 6))
        tk.Label(top, text="攻方" if side == "A" else "守方",
                 bg=T.BRAND_L if side == "A" else T.WARN_L,
                 fg=T.BRAND_D if side == "A" else T.WARN,
                 font=T.F_TINY, padx=6, pady=1).pack(side="left")

        self.var_name = tk.StringVar(value="攻方" if side == "A" else "守方")
        e = ttk.Entry(top, textvariable=self.var_name, width=14, font=T.F_BODY)
        e.pack(side="left", padx=(8, 0))
        e.bind("<KeyRelease>", lambda ev: self._changed())

        tk.Label(top, text="士气", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="right")
        self.var_morale = tk.IntVar(value=100)
        sp = spin(top, self.var_morale, 0, 200, width=4)
        sp.pack(side="right", padx=(4, 6))
        self.var_morale.trace_add("write", lambda *a: self._changed())

        for pos in POS_ORDER:
            slot = HeroSlot(self, cache, pos, on_change=self._changed)
            slot.pack(fill="x", padx=12, pady=3)
            self.slots[pos] = slot

        tk.Frame(self, bg=T.CARD, height=6).pack(fill="x")

    def _changed(self):
        if self.on_change:
            self.on_change()

    # ---------------- 数据 ----------------
    def to_config(self):
        heroes = []
        for pos in (0, 1, 2):
            slot = self.slots.get(pos)
            if slot and slot.data:
                d = dict(slot.data)
                d["position"] = POS_KEY[pos]
                heroes.append(d)
        return {
            "name": self.var_name.get().strip() or ("攻方" if self.side == "A" else "守方"),
            "morale": int(self.var_morale.get() or 100),
            "heroes": heroes,
        }

    def load_config(self, cfg):
        cfg = cfg or {}
        self.var_name.set(cfg.get("name") or ("攻方" if self.side == "A" else "守方"))
        self.var_morale.set(int(cfg.get("morale") or 100))
        # 先清空
        for slot in self.slots.values():
            slot.data = None
        for h in cfg.get("heroes") or []:
            idx = POS_INDEX.get(h.get("position"), 2)
            slot = self.slots.get(idx)
            if slot is None:
                continue
            slot.data = dict(h)
            slot._render_filled()
        for slot in self.slots.values():
            if not slot.data:
                slot.clear()

    def is_ready(self):
        return any(s.data for s in self.slots.values())

    def clear(self):
        for s in self.slots.values():
            s.clear()


# ============================== 胜率条 ==============================
class RateBar(tk.Canvas):
    """三段式胜率条：攻方 / 平局 / 守方。"""

    def __init__(self, parent, height=26, bg=T.CARD):
        tk.Canvas.__init__(self, parent, bg=bg, height=height, bd=0,
                           highlightthickness=0)
        self._rates = (0.5, 0.0, 0.5)
        self._labels = ("攻方", "平局", "守方")
        self._empty = "尚未推演"
        self._bg = bg
        self.bind("<Configure>", lambda e: self._draw())

    def clear(self, text="尚未推演"):
        self._empty = text
        self._draw()

    def set(self, rates, labels=None):
        self._empty = None
        a = float(rates.get("A") or 0)
        b = float(rates.get("B") or 0)
        d = float(rates.get("draw") or max(0.0, 1 - a - b))
        total = a + b + d
        if total <= 0:
            a, b, d = 0.33, 0.34, 0.33
        else:
            a, b, d = a / total, b / total, d / total
        self._rates = (a, d, b)
        if labels:
            self._labels = labels
        self._draw()

    def _draw(self):
        self.delete("all")
        w = self.winfo_width()
        h = self.winfo_height()
        if w < 40:
            return
        if self._empty:
            self.create_rectangle(0, 0, w, h, fill="#f2f8f4", outline="")
            self.create_text(w / 2, h / 2, text=self._empty, fill=T.INK3,
                             font=(T.FONT, 8))
            return
        a, d, b = self._rates
        r = 6
        # 圆角矩形底
        self.create_rectangle(0, 0, w, h, fill="#f2f8f4", outline="")
        x1 = int(w * a)
        x2 = x1 + int(w * d)
        if x1 > 0:
            self.create_rectangle(0, 0, x1, h, fill=T.BRAND, outline="")
        if x2 > x1:
            self.create_rectangle(x1, 0, x2, h, fill="#cbd5cf", outline="")
        if x2 < w:
            self.create_rectangle(x2, 0, w, h, fill=T.WARN, outline="")

        def label(x, txt, fg):
            if x < 30:
                return
            self.create_text(x, h / 2, text=txt, fill=fg,
                             font=(T.FONT, 8, "bold"))

        label(x1 / 2, "%s %s" % (self._labels[0], _pct(a)), "#ffffff")
        label((x1 + x2) / 2, "平 %s" % _pct(d), "#475569")
        label((x2 + w) / 2, "%s %s" % (self._labels[2], _pct(b)), "#ffffff")


def _pct(v):
    return "%.1f%%" % (max(0.0, min(1.0, v)) * 100)
