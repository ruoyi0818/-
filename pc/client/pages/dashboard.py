# -*- coding: utf-8 -*-
"""数据看板：同盟整体指标、武勋排行、分组分布、任务进度。"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W
from .. import grouping as G


class DashboardPage(W.Page):
    title = "数据看板"
    subtitle = "同盟指标 · 武勋排行 · 分组分布"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)
        tk.Label(inner, text="同盟", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_al = tk.StringVar()
        self.cb_al = W.combo(inner, [], width=18, textvariable=self.var_al)
        self.cb_al.pack(side="left", padx=(6, 12))
        self.cb_al.bind("<<ComboboxSelected>>", lambda e: self.refresh())
        ttk.Button(inner, text="刷新", command=self.refresh).pack(side="right")
        self.lbl_range = tk.Label(inner, text="", bg=T.CARD, fg=T.INK3,
                                  font=T.F_TINY)
        self.lbl_range.pack(side="right", padx=(0, 12))

        # ---- 分组筛选（游戏分组 + 网页自定义分组，可多选） ----
        grow = tk.Frame(bar, bg=T.CARD)
        grow.pack(fill="x", padx=14, pady=(0, 10))
        self.gf = W.GroupFilter(grow, height=3, width=24)
        self.gf.pack(side="left", fill="both", expand=True)
        self.lbl_groups = tk.Label(grow, text="", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, anchor="w", width=30)
        self.lbl_groups.pack(side="left", padx=(10, 0))

        # ---- 指标卡 ----
        stats = tk.Frame(outer, bg=T.BG)
        stats.pack(fill="x", pady=(10, 0))
        self.c_member = W.StatCard(stats, "名单人数", "—", "人")
        self.c_wu = W.StatCard(stats, "周武勋合计", "—", "")
        self.c_avg = W.StatCard(stats, "人均周武勋", "—", "")
        self.c_nowu = W.StatCard(stats, "零武勋人数", "—", "人", T.WARN)
        self.c_noflip = W.StatCard(stats, "零翻地人数", "—", "人", T.WARN)
        for i, c in enumerate((self.c_member, self.c_wu, self.c_avg,
                               self.c_nowu, self.c_noflip)):
            c.pack(side="left", fill="x", expand=True,
                   padx=(0, 10) if i < 4 else 0)

        # ---- 今日土地与攻防 ----
        land = tk.Frame(outer, bg=T.BG)
        land.pack(fill="x", pady=(10, 0))
        self.c_conq = W.StatCard(land, "今日攻占土地", "—", "块", T.POS)
        self.c_lost = W.StatCard(land, "今日丢失土地", "—", "块", T.WARN)
        self.c_fight = W.StatCard(land, "今日攻防次数", "—", "次", T.CYAN)
        for i, c in enumerate((self.c_conq, self.c_lost, self.c_fight)):
            c.pack(side="left", fill="x", expand=True, padx=(0, 10) if i < 2 else 0)

        # ---- 交换比 ----
        exch = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        exch.pack(fill="x", pady=(10, 0))
        self.ex_inner = tk.Frame(exch, bg=T.CARD)
        self.ex_inner.pack(fill="x", padx=14, pady=9)
        self.lbl_ex = tk.Label(self.ex_inner, text="交换比加载中…", bg=T.CARD,
                               fg=T.INK2, font=T.F_SMALL, anchor="w")
        self.lbl_ex.pack(side="left")

        # ---- 图表区 ----
        charts = tk.Frame(outer, bg=T.BG)
        charts.pack(fill="both", expand=True, pady=(10, 0))

        left = tk.Frame(charts, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)
        W.section(left, "周武勋排行", "TOP 12")
        self.chart_wu = W.BarChart(left, height=250)
        self.chart_wu.pack(fill="both", expand=True, padx=12, pady=(0, 12))

        mid = tk.Frame(charts, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        mid.pack(side="left", fill="both", expand=True, padx=(12, 0))
        W.section(mid, "分组人数分布", "")
        self.chart_group = W.BarChart(mid, height=250)
        self.chart_group.pack(fill="both", expand=True, padx=12, pady=(0, 12))

        right = tk.Frame(charts, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE, width=280)
        right.pack(side="left", fill="both", padx=(12, 0))
        right.pack_propagate(False)
        W.section(right, "勤勉度预警", "武勋或翻地为 0")
        self.warn_box = W.ScrollFrame(right, bg=T.CARD)
        self.warn_box.pack(fill="both", expand=True, padx=12, pady=(0, 12))

        self._al_id = None

    def on_show(self):
        if not self.loaded:
            self.refresh()

    def refresh(self):
        if not self.app.require_login():
            return
        self.busy(True)
        api = self.api
        want = self.var_al.get()
        groups = self.gf.value() if hasattr(self, "gf") else ""

        def work():
            out = {"err": None, "alliances": []}
            try:
                out["alliances"] = api.alliances()
            except Exception as e:
                out["err"] = getattr(e, "message", str(e))
                return out
            al = None
            for a in out["alliances"]:
                if a.get("name") == want:
                    al = a
                    break
            if al is None and out["alliances"]:
                al = out["alliances"][0]
            if al:
                out["al"] = al
                try:
                    out["dash"] = api.dashboard(al["id"], groups=groups)
                except Exception as e:
                    out["err"] = getattr(e, "message", str(e))
                try:
                    out["members"] = api.members(al["id"])
                except Exception:
                    out["members"] = []
                try:
                    out["ex"] = api.alliance_exchange(al["id"])
                except Exception:
                    out["ex"] = None
                try:
                    out["opts"] = G.load(api, al["id"], force=True)
                except Exception:
                    pass
            return out

        def done(out):
            self.busy(False)
            self.loaded = True
            if out.get("err"):
                self.toast(out["err"], "err")
            self.cb_al.configure(values=[a.get("name", "") for a in out.get("alliances") or []])
            al = out.get("al")
            if al:
                self._al_id = al["id"]
                self.var_al.set(al.get("name", ""))
            opts = out.get("opts")
            if opts:
                self.gf.set_options(opts)
                self.lbl_groups.configure(
                    text="游戏分组 %d 个 · 网页分组 %d 个"
                         % (len(opts.get("game") or []), len(opts.get("web") or [])))
            self._fill(out.get("dash") or {}, out.get("members") or [])
            self._fill_exchange(out.get("ex") or {})

        def fail(e):
            self.busy(False)
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 交换比 / 土地 ----------------
    def _fill_exchange(self, ex):
        for c in self.ex_inner.winfo_children():
            c.destroy()
        wins = (ex or {}).get("windows") or {}
        if not wins:
            self.lbl_ex = tk.Label(self.ex_inner, text="暂无交换比数据",
                                   bg=T.CARD, fg=T.INK3, font=T.F_SMALL,
                                   anchor="w")
            self.lbl_ex.pack(side="left")
            return
        tk.Label(self.ex_inner, text="交换比", bg=T.CARD, fg=T.BRAND_D,
                 font=(T.FONT, 9, "bold")).pack(side="left", padx=(0, 14))
        for k, title in (("day", "今日"), ("week", "本周"), ("season", "赛季")):
            w = wins.get(k) or {}
            allw = w.get("all") or {}
            we = allw.get("winExchange")
            te = allw.get("troopExchange")
            nb = allw.get("battles") or 0
            box = tk.Frame(self.ex_inner, bg=T.CARD)
            box.pack(side="left", padx=(0, 20))
            tk.Label(box, text=title, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                     anchor="w").pack(anchor="w")
            line = tk.Frame(box, bg=T.CARD)
            line.pack(anchor="w")
            tk.Label(line, text="胜率 ", bg=T.CARD, fg=T.INK3, font=T.F_TINY).pack(side="left")
            tk.Label(line, text=("—" if we is None else "%.2f" % we), bg=T.CARD,
                     fg=(T.POS if (we or 0) >= 1 else T.WARN),
                     font=(T.FONT, 10, "bold")).pack(side="left")
            tk.Label(line, text="　兵力 ", bg=T.CARD, fg=T.INK3, font=T.F_TINY).pack(side="left")
            tk.Label(line, text=("—" if te is None else "%.2f" % te), bg=T.CARD,
                     fg=(T.POS if (te or 0) >= 1 else T.WARN),
                     font=(T.FONT, 10, "bold")).pack(side="left")
            tk.Label(box, text="%d 场" % nb, bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(anchor="w")

    def _fill(self, d, members):
        n = len(members)
        wu_total = sum(int(m.get("weekWu") or 0) for m in members)
        zero_wu = [m for m in members if int(m.get("weekWu") or 0) <= 0]
        zero_flip = [m for m in members if int(m.get("flipped") or 0) <= 0]

        self.c_member.set(n, "人")
        self.c_wu.set("{:,}".format(wu_total), "")
        self.c_avg.set("{:,}".format(int(wu_total / n) if n else 0), "")
        self.c_nowu.set(len(zero_wu), "人")
        self.c_noflip.set(len(zero_flip), "人")

        org = d.get("org") or {}
        if org:
            self.lbl_range.configure(text="容量 %s / %s · 贡献分 %s"
                                     % (org.get("memberCount") or n,
                                        org.get("capacity") or "—",
                                        d.get("totalScore") or 0))

        # 今日土地与攻防
        fl = d.get("frontline") or {}
        self.c_conq.set("{:,}".format(int(fl.get("conquered") or 0)), "块")
        self.c_lost.set("{:,}".format(int(fl.get("lost") or 0)), "块")
        self.c_fight.set("{:,}".format(int(fl.get("attacks") or 0) + int(fl.get("defends") or 0)),
                         "次")

        # 武勋排行
        ranked = sorted(members, key=lambda m: -int(m.get("weekWu") or 0))[:12]
        self.chart_wu.set_data([(m.get("name", "")[:8], int(m.get("weekWu") or 0))
                                for m in ranked])

        # 分组分布
        dist = {}
        for m in members:
            g = m.get("group") or "未分组"
            dist[g] = dist.get(g, 0) + 1
        self.chart_group.set_data(list(dist.items()))

        # 预警
        for c in self.warn_box.body.winfo_children():
            c.destroy()
        alerts = zero_wu + [m for m in zero_flip if m not in zero_wu]
        seen = set()
        shown = 0
        for m in alerts:
            nm = m.get("name")
            if nm in seen:
                continue
            seen.add(nm)
            shown += 1
            row = tk.Frame(self.warn_box.body, bg=T.CARD)
            row.pack(fill="x", pady=1)
            tags = []
            if int(m.get("weekWu") or 0) <= 0:
                tags.append("零武勋")
            if int(m.get("flipped") or 0) <= 0:
                tags.append("零翻地")
            tk.Label(row, text=nm, bg=T.CARD, fg=T.INK, font=T.F_SMALL,
                     anchor="w").pack(side="left", padx=6, pady=4)
            tk.Label(row, text=" ".join(tags), bg=T.CARD, fg=T.WARN,
                     font=T.F_TINY).pack(side="right", padx=6)
        if not shown:
            W.empty_hint(self.warn_box.body, "全员达标", "没有零武勋 / 零翻地成员")
