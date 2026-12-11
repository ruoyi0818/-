# -*- coding: utf-8 -*-
"""战报推演：用真实战报复刻双方阵容，跑多局推演并给出归因。

网页端的「战报分析」是同一套逻辑（1000 局推演 + 原因归纳），
这里把它做成原生面板，既能嵌进页面，也能从战报详情弹窗里直接看。
"""

import tkinter as tk

from tkinter import ttk

from . import theme as T
from . import widgets as W
from . import simwidgets as S
from .replay import ReplayWindow


class AnalysisPanel(tk.Frame):
    """一块可复用的战报推演结果面板。"""

    def __init__(self, parent, api, battle_id, info=None, runs=500,
                 on_replay=None):
        tk.Frame.__init__(self, parent, bg=T.BG)
        self.api = api
        self.bid = battle_id
        self.info = info or {}
        self.runs = runs
        self.data = None
        self._win = None
        self._on_replay = on_replay
        self._build()
        self.start()

    # ---------------- 界面 ----------------
    def _build(self):
        head = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        head.pack(fill="x")
        pad = tk.Frame(head, bg=T.CARD)
        pad.pack(fill="x", padx=14, pady=10)

        left = tk.Frame(pad, bg=T.CARD)
        left.pack(side="left", fill="x", expand=True)

        name_a = self.info.get("attackName") or "攻方"
        name_b = self.info.get("defendName") or "守方"
        row = tk.Frame(left, bg=T.CARD)
        row.pack(fill="x")
        tk.Label(row, text=name_a, bg=T.CARD, fg=T.BRAND_D,
                 font=(T.FONT, 10, "bold")).pack(side="left")
        tk.Label(row, text=" VS ", bg=T.CARD, fg=T.INK3,
                 font=(T.FONT, 9, "bold")).pack(side="left", padx=4)
        tk.Label(row, text=name_b, bg=T.CARD, fg=T.WARN,
                 font=(T.FONT, 10, "bold")).pack(side="left")

        meta = "　".join([x for x in [
            self.info.get("timeStr") or "",
            self.info.get("widName") or "",
            ("实测：" + self.info["resultStr"]) if self.info.get("resultStr") else "",
        ] if x])
        tk.Label(left, text=meta, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(fill="x", pady=(3, 0))

        self.lbl_state = tk.Label(pad, text="正在复刻阵容…", bg=T.CARD,
                                  fg=T.INK3, font=T.F_SMALL)
        self.lbl_state.pack(side="right")

        self.body = tk.Frame(self, bg=T.BG)
        self.body.pack(fill="both", expand=True, pady=(10, 0))

    def set_state(self, text, color=None):
        try:
            self.lbl_state.configure(text=text, fg=color or T.INK3)
        except Exception:
            pass

    # ---------------- 请求 ----------------
    def start(self):
        def work():
            return self.api.sim_analyze(battle_id=self.bid, runs=self.runs,
                                        timeout=180)

        def done(d):
            self.data = d or {}
            self.set_state("推演完成 · %d 局" % (self.data.get("runs") or 0), T.BRAND_D)
            self._render()

        def fail(e):
            self.set_state("推演失败", T.WARN)
            for c in self.body.winfo_children():
                c.destroy()
            W.empty_hint(self.body, "推演失败",
                         getattr(e, "message", str(e)))

        self.set_state("推演中（%d 局）…" % self.runs)
        W.run_async(self, work, done, fail)

    # ---------------- 渲染 ----------------
    def _render(self):
        for c in self.body.winfo_children():
            c.destroy()
        d = self.data or {}

        cards = tk.Frame(self.body, bg=T.BG)
        cards.pack(fill="x")

        rates = d.get("rates") or {}
        self._card(cards, "推演胜率", "%s / %s" % (
            d.get("ratesText", {}).get("A", "—"),
            d.get("ratesText", {}).get("B", "—")),
            "%d 局 · 平局 %s" % (d.get("runs") or 0,
                              d.get("ratesText", {}).get("draw", "—")),
            T.BRAND_D)
        self._card(cards, "平均回合", "%.1f" % (d.get("avgRounds") or 0),
                   "%s" % (d.get("verdict") or ""), T.INK)
        att = d.get("attacker") or {}
        dfd = d.get("defender") or {}
        self._card(cards, "攻方输出", "{:,}".format(int(att.get("dealt") or 0)),
                   "剩余兵力 %s" % (att.get("left", "—")), T.BRAND_D)
        self._card(cards, "守方输出", "{:,}".format(int(dfd.get("dealt") or 0)),
                   "剩余兵力 %s" % (dfd.get("left", "—")), T.WARN)

        bar = S.RateBar(self.body, height=26)
        bar.pack(fill="x", pady=(10, 0))
        labels = (att.get("name") or "攻方", "平局", dfd.get("name") or "守方")
        bar.set(rates, labels=labels)

        bottom = tk.Frame(self.body, bg=T.BG)
        bottom.pack(fill="both", expand=True, pady=(10, 0))

        # 左：输出占比
        left = tk.Frame(bottom, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)
        W.section(left, "输出占比", "单局样本中各武将的伤害贡献")
        chart_box = tk.Frame(left, bg=T.CARD)
        chart_box.pack(fill="both", expand=True, padx=12, pady=(0, 10))
        self._hero_bars(chart_box, d)

        # 右：原因
        right = tk.Frame(bottom, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE, width=380)
        right.pack(side="left", fill="both", padx=(10, 0))
        right.pack_propagate(False)

        head = W.section(right, "推演结论", "按胜率、输出、克制逐项判断")

        def _ops(row):
            W.flat_button(row, "回放单局", self.open_replay).pack(side="right")

        _ops(head)

        box = tk.Frame(right, bg=T.CARD)
        box.pack(fill="both", expand=True, padx=12, pady=(0, 10))
        for r in d.get("reasons") or []:
            line = tk.Frame(box, bg=T.CARD)
            line.pack(fill="x", pady=(0, 8))
            color = {"high": T.WARN, "mid": T.GOLD, "low": T.BRAND_D}.get(
                r.get("level"), T.INK2)
            tk.Label(line, text="● " + (r.get("title") or ""), bg=T.CARD,
                     fg=color, font=(T.FONT, 8, "bold"), anchor="w").pack(fill="x")
            tk.Label(line, text=r.get("detail") or "", bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY, anchor="w", wraplength=340,
                     justify="left").pack(fill="x")

    def _card(self, parent, label, value, sub, color):
        card = tk.Frame(parent, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(side="left", fill="both", expand=True, padx=(0, 8))
        pad = tk.Frame(card, bg=T.CARD)
        pad.pack(fill="both", expand=True, padx=12, pady=9)
        tk.Label(pad, text=label, bg=T.CARD, fg=T.INK2, font=T.F_TINY,
                 anchor="w").pack(fill="x")
        tk.Label(pad, text=str(value), bg=T.CARD, fg=color,
                 font=(T.FONT, 13, "bold"), anchor="w").pack(fill="x", pady=(2, 0))
        tk.Label(pad, text=str(sub), bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                 anchor="w").pack(fill="x")

    def _hero_bars(self, parent, d):
        rows = []
        for side, color in (("attacker", T.BRAND), ("defender", T.WARN)):
            for h in (d.get(side) or {}).get("heroes") or []:
                rows.append((h, color))
        if not rows:
            W.empty_hint(parent, "没有武将输出数据")
            return

        top = max([h.get("dealt") or 0 for h, _ in rows] + [1])
        for h, color in rows:
            r = tk.Frame(parent, bg=T.CARD)
            r.pack(fill="x", pady=2)
            tk.Label(r, text=(h.get("name") or "")[:7], bg=T.CARD, fg=T.INK,
                     font=T.F_SMALL, width=8, anchor="w").pack(side="left")
            tk.Label(r, text=h.get("position") or "", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY, width=3, anchor="w").pack(side="left")
            holder = tk.Frame(r, bg="#f1f6f3", height=13)
            holder.pack(side="left", fill="x", expand=True, padx=6)
            holder.pack_propagate(False)
            w = max(2, int(240 * ((h.get("dealt") or 0) / float(top))))
            inner = tk.Frame(holder, bg=color, height=13, width=w)
            inner.pack(side="left")
            inner.pack_propagate(False)
            tk.Label(r, text="{:,}".format(int(h.get("dealt") or 0)), bg=T.CARD,
                     fg=T.INK2, font=T.F_TINY, width=8,
                     anchor="e").pack(side="left")

    # ---------------- 回放 ----------------
    def open_replay(self):
        cfg = (self.data or {}).get("config")
        if not cfg:
            return
        sample = (self.data or {}).get("sample") or {}
        payload = dict(cfg)
        if sample.get("seed") is not None:
            payload["seed"] = sample["seed"]

        def work():
            return self.api.sim_battle(payload)

        def done(d):
            if not d or not d.get("ok"):
                return
            try:
                if self._win is not None and self._win.winfo_exists():
                    self._win.destroy()
            except Exception:
                pass
            self._win = ReplayWindow(self.winfo_toplevel(), d, title="战报推演回放")

        self.set_state("正在取回放样本…")
        W.run_async(self, work, done, lambda e: self.set_state("回放失败", T.WARN))


class AnalysisWindow(tk.Toplevel):
    """从战报详情里弹出的推演窗口。"""

    def __init__(self, parent, api, battle_id, info=None, runs=500):
        tk.Toplevel.__init__(self, parent)
        self.title("战报推演 · #%s" % battle_id)
        self.configure(bg=T.BG)
        self.geometry("980x740")
        self.minsize(900, 640)
        self.transient(parent.winfo_toplevel())
        panel = AnalysisPanel(self, api, battle_id, info=info, runs=runs)
        panel.pack(fill="both", expand=True, padx=12, pady=12)
