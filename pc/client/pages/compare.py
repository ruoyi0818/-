# -*- coding: utf-8 -*-
"""英雄对比：两名武将的四维、战法与单挑胜率放在同一屏对照。"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W
from ..replay import ReplayWindow
from .. import simwidgets as S


ATTRS = [
    ("攻击", "attack", "attGrow"),
    ("防御", "def", "defGrow"),
    ("谋略", "ruse", "ruseGrow"),
    ("速度", "speed", "speedGrow"),
    ("攻城", "siege", "siegeGrow"),
]



def _hero_rank(h):
    """品质（原型是 4-SR 这种）＋Cost 排序。"""
    q = str(h.get("quality") or "")
    try:
        star = int(q[0])
    except Exception:
        star = 0
    return (-star, -(h.get("cost") or 0))

class ComparePage(W.Page):
    title = "英雄对比"
    subtitle = "两名武将逐项对照，并可跑单挑推演"

    def build(self):
        self.cache = S.MetaCache(self.api)
        self._last = None
        self._win = None

        bar = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", padx=16, pady=(12, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="对比基准", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_level = tk.IntVar(value=40)
        self.var_troops = tk.IntVar(value=10000)
        self.var_runs = tk.StringVar(value="100")
        tk.Label(inner, text="等级", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(8, 3))
        S.spin(inner, self.var_level, 1, 50, width=3).pack(side="left")
        tk.Label(inner, text="兵力", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(10, 3))
        S.spin(inner, self.var_troops, 1000, 30000, width=6, step=500).pack(side="left")
        tk.Label(inner, text="局数", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(10, 3))
        W.combo(inner, ["50", "100", "200", "500"], width=6,
                textvariable=self.var_runs).pack(side="left")

        self.btn = W.primary_button(inner, "开始对比", self.run)
        self.btn.pack(side="right")
        W.btn(inner, "看回放", self.open_replay).pack(side="right", padx=(0, 8))

        body = tk.Frame(self, bg=T.BG)
        body.pack(fill="x", padx=16, pady=(10, 0))

        self.col_a = tk.Frame(body, bg=T.BG)
        self.col_a.pack(side="left", fill="x", expand=True)
        self.col_mid = tk.Frame(body, bg=T.BG, width=8)
        self.col_mid.pack(side="left", fill="y")
        self.col_b = tk.Frame(body, bg=T.BG)
        self.col_b.pack(side="left", fill="x", expand=True)

        # 属性对照
        self.cmp_card = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                                 highlightbackground=T.LINE)
        self.cmp_card.pack(fill="x", padx=16, pady=(10, 0))
        W.section(self.cmp_card, "逐项对照", "按所选等级折算，含成长值")
        self.cmp_body = tk.Frame(self.cmp_card, bg=T.CARD)
        self.cmp_body.pack(fill="x", padx=14, pady=(0, 10))
        tk.Label(self.cmp_body, text="选好两名武将后点「开始对比」",
                 bg=T.CARD, fg=T.INK3, font=T.F_SMALL).pack(pady=12)

        # 结果
        res = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        res.pack(fill="x", padx=16, pady=(10, 14))
        head = W.section(res, "单挑推演", "同等级同兵力，双方各带自带战法")
        self.lbl_res = tk.Label(head, text="尚未推演", bg=T.CARD, fg=T.INK3,
                                font=T.F_SMALL)
        self.lbl_res.pack(side="left", padx=(10, 0))
        self.rate = S.RateBar(res, height=22)
        self.rate.pack(fill="x", padx=14, pady=(0, 8))
        self.lbl_health = tk.Label(res, text="", bg=T.CARD, fg=T.INK2,
                                   font=T.F_SMALL, anchor="w")
        self.lbl_health.pack(fill="x", padx=14, pady=(0, 10))

        self.slot_a = None
        self.slot_b = None
        self._load()

    def _load(self):
        def ready(cache):
            if self.slot_a is not None:
                return
            self.slot_a = S.HeroSlot(self.col_a, cache, 2)
            self.slot_a.pack(fill="x")
            self.slot_b = S.HeroSlot(self.col_b, cache, 2)
            self.slot_b.pack(fill="x")
            # 兵力/等级跟随顶部基准
            for slot in (self.slot_a, self.slot_b):
                slot._render_filled = self._wrap_render(slot)
            self._fill_default()
            self.loaded = True

        def fail(e):
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        self.cache.ensure(ready, fail)

    def on_show(self):
        pass

    def _wrap_render(self, slot):
        """占位：对比页不强制同步等级，只在推演时用卡片里的值。"""
        return slot._render_filled

    def _fill_default(self):
        heroes = self.cache.heroes
        if len(heroes) < 2:
            return
        best = sorted(heroes, key=_hero_rank)
        self.slot_a.set_hero(best[0]["id"])
        self.slot_b.set_hero(best[1]["id"])

    # ---------------- 对比 ----------------
    def run(self):
        a = self.slot_a.data if self.slot_a else None
        b = self.slot_b.data if self.slot_b else None
        if not a or not b:
            self.toast("左右两侧都要先选武将", "err")
            return
        self._render_compare(a, b)
        self._run_duel(a, b)

    def _render_compare(self, a, b):
        for c in self.cmp_body.winfo_children():
            c.destroy()

        ha = self.cache.hero(a["heroId"])
        hb = self.cache.hero(b["heroId"])
        if not ha or not hb:
            return

        head = tk.Frame(self.cmp_body, bg=T.CARD)
        head.pack(fill="x", pady=(0, 4))
        head.grid_columnconfigure(0, weight=1)
        head.grid_columnconfigure(2, weight=1)
        tk.Label(head, text=ha.get("name"), bg=T.CARD, fg=T.BRAND_D,
                 font=(T.FONT, 9, "bold"), anchor="w").grid(
            row=0, column=0, sticky="w")
        tk.Label(head, text="属性", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY, width=6).grid(row=0, column=1)
        tk.Label(head, text=hb.get("name"), bg=T.CARD, fg=T.WARN,
                 font=(T.FONT, 9, "bold"), anchor="e").grid(
            row=0, column=2, sticky="e")

        grid = tk.Frame(self.cmp_body, bg=T.CARD)
        grid.pack(fill="x")
        grid.grid_columnconfigure(0, weight=1)
        grid.grid_columnconfigure(1, weight=0)
        grid.grid_columnconfigure(2, weight=1)

        for i, (label, key, grow) in enumerate(ATTRS):
            va = S.hero_stats(ha, a.get("level") or 40).get(label, 0)
            vb = S.hero_stats(hb, b.get("level") or 40).get(label, 0)
            total = max(1, va + vb)
            row = tk.Frame(grid, bg=T.CARD)
            row.grid(row=i, column=0, columnspan=3, sticky="ew", pady=2)
            row.grid_columnconfigure(0, weight=1, uniform="v")
            row.grid_columnconfigure(2, weight=1, uniform="v")

            # 左侧条形（右对齐）
            la = tk.Frame(row, bg=T.CARD)
            la.grid(row=0, column=0, sticky="ew", padx=(0, 6))
            bar_a = tk.Frame(la, bg=T.BRAND, height=14,
                             width=int(140 * (float(va) / total)))
            bar_a.pack(side="right")
            bar_a.pack_propagate(False)
            tk.Label(la, text=str(va), bg=T.CARD, fg=T.INK,
                     font=T.F_SMALL).pack(side="right", padx=(0, 6))

            tk.Label(row, text=label, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                     width=5).grid(row=0, column=1)

            lb = tk.Frame(row, bg=T.CARD)
            lb.grid(row=0, column=2, sticky="ew", padx=(6, 0))
            bar_b = tk.Frame(lb, bg=T.WARN, height=14,
                             width=int(140 * (float(vb) / total)))
            bar_b.pack(side="left")
            bar_b.pack_propagate(False)
            tk.Label(lb, text=str(vb), bg=T.CARD, fg=T.INK,
                     font=T.F_SMALL).pack(side="left", padx=(6, 0))

        # 战法对照
        row = tk.Frame(self.cmp_body, bg=T.CARD)
        row.pack(fill="x", pady=(8, 0))
        for hero, color in ((ha, T.BRAND_D), (hb, T.WARN)):
            box = tk.Frame(row, bg=T.CARD)
            box.pack(side="left", fill="both", expand=True, padx=(0, 8))
            tk.Label(box, text="自带【%s】" % (hero.get("tacticName") or "—"),
                     bg=T.CARD, fg=color, font=T.F_SMALL, anchor="w").pack(fill="x")
            tk.Label(box, text=hero.get("tacticDesc") or "", bg=T.CARD,
                     fg=T.INK2, font=T.F_TINY, anchor="w", wraplength=330,
                     justify="left").pack(fill="x")

    def _run_duel(self, a, b):
        runs = int(self.var_runs.get() or 100)
        cfg = {
            "attacker": {"name": self.cache.hero(a["heroId"]).get("name") or "甲",
                         "morale": 100,
                         "heroes": [dict(a, position="rear")]},
            "defender": {"name": self.cache.hero(b["heroId"]).get("name") or "乙",
                         "morale": 100,
                         "heroes": [dict(b, position="rear")]},
            "maxRounds": 8,
            "terrain": "field",
        }
        self.lbl_res.configure(text="推演中（%d 局）…" % runs, fg=T.INK2)

        def work():
            return self.api.sim_batch(cfg, runs=runs)

        def done(d):
            rates = (d or {}).get("rates") or {}
            self.rate.set(rates, labels=(cfg["attacker"]["name"],
                                         "平局", cfg["defender"]["name"]))
            self.lbl_res.configure(
                text="%d 局 · %.1f%% / 平 %.1f%% / %.1f%% · 平均 %.1f 回合" % (
                    d.get("runs"), (rates.get("A") or 0) * 100,
                    (rates.get("draw") or 0) * 100, (rates.get("B") or 0) * 100,
                    d.get("avgRounds") or 0), fg=T.INK)

        def fail(e):
            self.lbl_res.configure(text="推演失败", fg=T.WARN)
            self.toast("推演失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

        # 同时取一局回放
        def work2():
            return self.api.sim_battle(cfg)

        def done2(d):
            if d and d.get("ok"):
                self._last = d
                self._show_health(d)

        W.run_async(self, work2, done2, None)

    def _show_health(self, d):
        """1v1 八回合通常分不出生死，用剩余兵力比例给出强弱结论。"""
        teams = (d or {}).get("teams") or {}
        parts = []
        ratios = {}
        for side in ("A", "B"):
            t = teams.get(side) or {}
            init = float(t.get("initialTroops") or 0)
            left = float(t.get("troops") or 0)
            ratios[side] = (left / init) if init else 0
            parts.append("%s 剩余 %.1f%%" % (t.get("name") or side,
                                            ratios[side] * 100))
        verdict = ""
        if abs(ratios.get("A", 0) - ratios.get("B", 0)) > 0.02:
            verdict = "　→　%s 占优（按剩余兵力）" % (
                (teams.get("A") or {}).get("name") if ratios["A"] > ratios["B"]
                else (teams.get("B") or {}).get("name"))
        self.lbl_health.configure(
            text="样本一局：" + "　".join(parts) + verdict +
                 "　（单挑只打 8 回合，通常分不出生死，按剩余兵力判定强弱）")


    def open_replay(self):
        if not self._last:
            self.toast("先点「开始对比」跑一局", "info")
            return
        try:
            if self._win is not None and self._win.winfo_exists():
                self._win.destroy()
        except Exception:
            pass
        self._win = ReplayWindow(self.winfo_toplevel(), self._last, title="单挑回放")
