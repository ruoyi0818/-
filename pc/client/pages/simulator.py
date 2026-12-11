# -*- coding: utf-8 -*-
"""战斗模拟：双方阵容编辑 + 单局推演回放 + 批量胜率统计。

引擎跑在后端（复用网站同一份 battle engine），本页只负责编辑阵容和展示结果。
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W
from ..replay import ReplayWindow
from .. import simwidgets as S


class SimulatorPage(W.Page):
    title = "战斗推演"
    subtitle = "配置双方阵容，实时推演胜负并播放原生战斗动画"

    def build(self):
        self.cache = S.MetaCache(self.api)
        self._last_replay = None
        self._replay_win = None

        # 顶部控制条
        bar = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", padx=16, pady=(12, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="地形", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_terrain = tk.StringVar(value="野战")
        cb = W.combo(inner, ["野战", "攻城"], width=7, textvariable=self.var_terrain)
        cb.pack(side="left", padx=(4, 10))

        tk.Label(inner, text="回合", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_rounds = tk.IntVar(value=8)
        S.spin(inner, self.var_rounds, 1, 8, width=3).pack(side="left", padx=(4, 10))

        tk.Label(inner, text="种子", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_seed = tk.StringVar(value="")
        ttk.Entry(inner, textvariable=self.var_seed, width=10,
                  font=T.F_SMALL).pack(side="left", padx=(4, 10))

        tk.Label(inner, text="局数", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_runs = tk.StringVar(value="300")
        W.combo(inner, ["100", "300", "500", "1000", "2000"], width=6,
                textvariable=self.var_runs).pack(side="left", padx=(4, 10))

        self.btn_run = W.primary_button(inner, "开始推演", self.run_single)
        self.btn_run.pack(side="right")
        W.btn(inner, "批量胜率", self.run_batch).pack(side="right", padx=(0, 8))
        W.btn(inner, "从战报载入", self.load_from_report).pack(side="right", padx=(0, 8))
        W.btn(inner, "清空", self.clear_all).pack(side="right", padx=(0, 8))

        # 主体：左右阵容
        body = tk.Frame(self, bg=T.BG)
        body.pack(fill="both", expand=True, padx=16, pady=(10, 0))

        self.left = tk.Frame(body, bg=T.BG)
        self.left.pack(side="left", fill="both", expand=True)
        self.right = tk.Frame(body, bg=T.BG)
        self.right.pack(side="left", fill="both", expand=True, padx=(10, 0))

        self.editor_a = None
        self.editor_b = None

        self.lbl_loading = tk.Label(body, text="正在加载武将 / 战法数据…",
                                    bg=T.BG, fg=T.INK3, font=T.F_BODY)
        self.lbl_loading.pack(pady=40)

        # 底部结果
        res = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        res.pack(fill="x", padx=16, pady=(6, 10))
        head = W.section(res, "推演结果", "单局回放 / 批量胜率")
        self.rate = S.RateBar(head, height=18)
        self.rate.configure(width=420)
        self.rate.pack(side="right", padx=(10, 0))
        self.lbl_result = tk.Label(head, text="尚未推演", bg=T.CARD, fg=T.INK3,
                                   font=T.F_SMALL)
        self.lbl_result.pack(side="left", padx=(10, 0))

        self.res_body = tk.Frame(res, bg=T.CARD)

        self._build_editors()

    # ---------------- 初始化 ----------------
    def on_show(self):
        if self.editor_a is not None and not self.loaded:
            self.loaded = True

    def _build_editors(self):
        def ready(cache):
            try:
                self.lbl_loading.destroy()
            except Exception:
                pass
            if self.editor_a is not None:
                self.loaded = True
                return
            self.editor_a = S.SideEditor(self.left, cache, "A")
            self.editor_a.pack(fill="both", expand=True)
            self.editor_b = S.SideEditor(self.right, cache, "B")
            self.editor_b.pack(fill="both", expand=True)
            self._fill_default()
            self.loaded = True

        def fail(e):
            try:
                self.lbl_loading.configure(
                    text="加载失败：%s" % getattr(e, "message", e), fg=T.WARN)
            except Exception:
                pass

        self.cache.ensure(ready, fail)

    @staticmethod
    def _rank(h):
        """品质（原型是 4-SR 这种）＋Cost 排序，默认阵容要用真正能打的武将。"""
        q = str(h.get("quality") or "")
        try:
            star = int(q[0])
        except Exception:
            star = 0
        return (-star, -(h.get("cost") or 0))

    def _fill_default(self):
        """默认填两组强度接近的阵容，打开就能直接点推演。"""
        heroes = self.cache.heroes
        if not heroes:
            return
        best = sorted(heroes, key=self._rank)
        pick = [h["id"] for h in best[:6]]
        tactics = self._default_tactics()
        ti = [0]

        def fill(slot, hero_id):
            slot.set_hero(hero_id)
            if not slot.data or not tactics:
                return
            ids = tactics[ti[0] % len(tactics):][:2]
            ti[0] += 2
            slot.data["tacticIds"] = ids
            slot.data["tacticLevels"] = {str(t): 10 for t in ids}
            slot.data["treasureId"] = None
            slot._render_filled()

        for i, pos in enumerate((2, 1, 0)):
            if i < len(pick) // 2:
                slot = self.editor_a.slots.get(pos)
                if slot:
                    fill(slot, pick[i])
        for i, pos in enumerate((2, 1, 0)):
            idx = 3 + i
            if idx < len(pick):
                slot = self.editor_b.slots.get(pos)
                if slot:
                    fill(slot, pick[idx])
        self.editor_a.var_name.set("攻方")
        self.editor_b.var_name.set("守方")

    def _default_tactics(self):
        """挑一批高品质主动/追击战法给默认阵容，保证推演能分出胜负。"""
        rank = {"S": 5, "A": 4, "B": 3, "C": 2}
        pool = [t for t in self.cache.tactics
                if t.get("kind") in ("active", "chase")]
        pool.sort(key=lambda t: -rank.get(str(t.get("quality") or ""), 0))
        return [t["id"] for t in pool[:24]]

    # ---------------- 配置 ----------------
    def _config(self):
        if not self.editor_a or not self.editor_a.is_ready():
            raise ValueError("请先给攻方选择武将")
        if not self.editor_b or not self.editor_b.is_ready():
            raise ValueError("请先给守方选择武将")
        seed_txt = self.var_seed.get().strip()
        seed = int(seed_txt) if seed_txt.isdigit() else None
        cfg = {
            "attacker": self.editor_a.to_config(),
            "defender": self.editor_b.to_config(),
            "maxRounds": int(self.var_rounds.get() or 8),
            "terrain": "city" if self.var_terrain.get() == "攻城" else "field",
        }
        if seed is not None:
            cfg["seed"] = seed
        return cfg

    # ---------------- 单局 ----------------
    def run_single(self):
        try:
            cfg = self._config()
        except ValueError as e:
            self.toast(str(e), "err")
            return
        self.busy(True)
        self.lbl_result.configure(text="推演中…", fg=T.INK2)

        def work():
            return self.api.sim_battle(cfg)

        def done(d):
            self.busy(False)
            if not d or not d.get("ok"):
                self.lbl_result.configure(text="推演失败", fg=T.WARN)
                return
            self._last_replay = d
            win = d.get("winner")
            name = d.get("winnerName") or ""
            txt = {"A": "攻方胜", "B": "守方胜"}.get(win, "平局")
            self.lbl_result.configure(
                text="%s · %s · %s 回合 · 种子 %s" % (txt, name, d.get("rounds"), d.get("seed")),
                fg=T.BRAND_D if win == "A" else (T.WARN if win == "B" else T.GOLD))
            self._show_stats(d)
            self._show_exchange(d)
            self.open_replay()

        def fail(e):
            self.busy(False)
            self.lbl_result.configure(text="推演失败", fg=T.WARN)
            self.toast("推演失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def open_replay(self):
        if not self._last_replay:
            self.toast("先跑一局推演", "info")
            return
        try:
            if self._replay_win is not None and self._replay_win.winfo_exists():
                self._replay_win.destroy()
        except Exception:
            pass
        self._replay_win = ReplayWindow(self.winfo_toplevel(), self._last_replay,
                                        title="战斗推演 · 回放")

    # ---------------- 批量 ----------------
    def run_batch(self):
        try:
            cfg = self._config()
        except ValueError as e:
            self.toast(str(e), "err")
            return
        runs = int(self.var_runs.get() or 300)
        self.busy(True)
        self.lbl_result.configure(text="批量推演中（%d 局）…" % runs, fg=T.INK2)

        def work():
            return self.api.sim_batch(cfg, runs=runs)

        def done(d):
            self.busy(False)
            if not d or not d.get("ok"):
                self.lbl_result.configure(text="批量推演失败", fg=T.WARN)
                return
            rates = d.get("rates") or {}
            self.rate.set(rates, labels=("攻方", "平局", "守方"))
            self.lbl_result.configure(
                text="%d 局 · 攻方胜 %d / 平 %d / 守方胜 %d · 平均 %.1f 回合 · %d 线程"
                     % (d.get("runs"), d.get("wins"), d.get("draws"), d.get("losses"),
                        d.get("avgRounds") or 0, d.get("threads") or 1),
                fg=T.INK)
            self._clear_res()
            self._show_batch_exchange(d)

        def fail(e):
            self.busy(False)
            self.lbl_result.configure(text="批量推演失败", fg=T.WARN)
            self.toast("批量推演失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 结果面板 ----------------
    def _clear_res(self):
        for c in self.res_body.winfo_children():
            c.destroy()

    # ---------------- 兵力交换比 ----------------
    @staticmethod
    def _loss_of(team):
        """一方战后的损失兵力 = 初始兵力 - 剩余兵力。"""
        if not isinstance(team, dict):
            return 0
        try:
            ini = float(team.get("initialTroops") or 0)
            now = float(team.get("troops") or 0)
        except Exception:
            return 0
        return max(0, ini - now)

    @staticmethod
    def _ex_text(ratio):
        """交换比文本：我方无损时显示「∞·无损」。"""
        if ratio is None:
            return "∞·无损"
        try:
            r = float(ratio)
        except Exception:
            return "—"
        return "%.2f" % r

    @staticmethod
    def _ex_color(ratio):
        if ratio is None:
            return T.POS
        try:
            return T.POS if float(ratio) >= 1 else "#dc2626"
        except Exception:
            return T.INK3

    def _show_exchange(self, d):
        """单局：攻方视角的兵力交换比。"""
        teams = d.get("teams") or {}
        loss_a = self._loss_of(teams.get("A"))
        loss_b = self._loss_of(teams.get("B"))
        ratio = (loss_b / loss_a) if loss_a > 0 else (None if loss_b > 0 else 0)
        self._exchange_card("兵力交换比 · 攻方视角",
                            self._ex_text(ratio), self._ex_color(ratio),
                            "攻方损失 %s · 守方损失 %s" % ("{:,}".format(int(loss_a)),
                                                    "{:,}".format(int(loss_b))))

    def _show_batch_exchange(self, d):
        """批量：N 局平均兵力交换比。"""
        ratio = d.get("troopExchange")
        runs = d.get("runs") or 0
        self._exchange_card("兵力交换比 · %d 局平均" % runs,
                            self._ex_text(ratio) if ratio is not None else "—",
                            self._ex_color(ratio),
                            "攻方平均损失 %s · 守方平均损失 %s"
                            % ("{:,}".format(int(d.get("avgLossA") or 0)),
                               "{:,}".format(int(d.get("avgLossB") or 0))))
        tk.Label(self.res_body,
                 text="换几个战法或加点再点一次，可以直接比较两版阵容的差距",
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w").pack(fill="x", pady=(6, 0))

    def _exchange_card(self, title, value, color, sub):
        card = tk.Frame(self.res_body, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="x", pady=(0, 8))
        pad = tk.Frame(card, bg=T.CARD)
        pad.pack(fill="x", padx=12, pady=10)
        row = tk.Frame(pad, bg=T.CARD)
        row.pack(fill="x")
        tk.Label(row, text=title, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(side="left")
        tk.Label(row, text=value, bg=T.CARD, fg=color,
                 font=(T.FONT, 16, "bold"), anchor="e").pack(side="right")
        tk.Label(pad, text=sub, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                 anchor="w").pack(fill="x", pady=(3, 0))

    def _show_stats(self, d):
        self._clear_res()
        teams = d.get("teams") or {}
        row = tk.Frame(self.res_body, bg=T.CARD)
        row.pack(fill="x")
        for side, color in (("A", T.BRAND_D), ("B", T.WARN)):
            t = teams.get(side) or {}
            box = tk.Frame(row, bg=T.CARD)
            box.pack(side="left", fill="x", expand=True, padx=(0, 12))
            tk.Label(box, text="%s　%s" % (t.get("name") or "", "攻方" if side == "A" else "守方"),
                     bg=T.CARD, fg=color, font=(T.FONT, 9, "bold"), anchor="w").pack(fill="x")
            heroes = t.get("heroes") or []
            for h in heroes:
                st = h.get("stats") or {}
                line = "%s %s　剩余 %s　输出 %s" % (
                    h.get("posName") or "", h.get("name") or "",
                    "{:,}".format(int(h.get("troops") or 0)),
                    "{:,}".format(int(st.get("dealt") or 0)))
                tk.Label(box, text=line, bg=T.CARD, fg=T.INK2,
                         font=T.F_SMALL, anchor="w").pack(fill="x")

    # ---------------- 战报载入 ----------------
    def load_from_report(self):
        ReportPicker(self.winfo_toplevel(), self)

    def apply_report(self, cfg, info):
        if not self.editor_a or not self.editor_b:
            return
        self.editor_a.load_config(cfg.get("attacker"))
        self.editor_b.load_config(cfg.get("defender"))
        self.var_terrain.set("攻城" if cfg.get("terrain") == "city" else "野战")
        self.lbl_result.configure(
            text="已载入战报 #%s · %s vs %s（实测：%s）" % (
                info.get("id"), info.get("attackName") or "攻方",
                info.get("defendName") or "守方", info.get("resultStr") or "—"),
            fg=T.INK2)
        self.toast("阵容已载入，可直接推演或看胜率", "ok")

    def clear_all(self):
        if self.editor_a:
            self.editor_a.clear()
        if self.editor_b:
            self.editor_b.clear()
        self.lbl_result.configure(text="尚未推演", fg=T.INK3)
        self.rate.clear("点「开始推演」看一局，点「批量胜率」看 N 局分布")
        self._clear_res()


# ============================== 战报选择 ==============================
class ReportPicker(tk.Toplevel):
    """挑一条有武将明细的战报，把双方阵容复刻到模拟器。"""

    def __init__(self, parent, page):
        tk.Toplevel.__init__(self, parent)
        self.page = page
        self.title("从战报载入阵容")
        self.configure(bg=T.BG)
        self.geometry("820x560")
        self.transient(parent)

        head = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        head.pack(fill="x")
        pad = tk.Frame(head, bg=T.CARD)
        pad.pack(fill="x", padx=14, pady=10)
        tk.Label(pad, text="只列出双方武将明细齐全的战报", bg=T.CARD,
                 fg=T.INK2, font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(pad, textvariable=self.var_kw, width=20, font=T.F_BODY)
        e.pack(side="left", padx=(10, 6))
        e.bind("<Return>", lambda ev: self._load())
        W.btn(pad, "搜索", self._load).pack(side="left")
        self.lbl = tk.Label(pad, text="", bg=T.CARD, fg=T.INK3, font=T.F_TINY)
        self.lbl.pack(side="right")

        body = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        body.pack(fill="both", expand=True, pady=(8, 0))
        self.tbl = W.DataTable(body, [
            ("timeStr", "时间", 132, "w"),
            ("attackName", "攻方", 110, "w"),
            ("defendName", "守方", 110, "w"),
            ("_res", "结果", 76, "center"),
            ("_hp", "兵力（攻/守）", 118, "center"),
            ("widName", "地点", 120, "w"),
        ], height=15, on_double=self._pick)
        self.tbl.pack(fill="both", expand=True, padx=12, pady=10)

        foot = tk.Frame(self, bg=T.BG)
        foot.pack(fill="x", pady=10, padx=14)
        W.primary_button(foot, "载入到模拟器", self._pick).pack(side="right")
        W.btn(foot, "取消", self.destroy).pack(side="right", padx=(0, 8))

        self._load()

    def _load(self):
        kw = self.var_kw.get().strip()
        self.lbl.configure(text="加载中…")
        api = self.page.api

        def work():
            return api.battles(keyword=kw, page=0, size=60, ready=True)

        def done(d):
            rows = []
            for r in (d or {}).get("content") or []:
                x = dict(r)
                x["_res"] = r.get("resultStr") or r.get("result") or ""
                x["_hp"] = "%s / %s" % (r.get("attackHp") or 0, r.get("defendHp") or 0)
                rows.append(x)
            self.tbl.set_rows(rows)
            self.lbl.configure(text="共 %d 条" % len(rows))

        def fail(e):
            self.lbl.configure(text="加载失败：%s" % getattr(e, "message", e))

        W.run_async(self, work, done, fail)

    def _pick(self):
        row = self.tbl.selected()
        if not row:
            return
        bid = row.get("id")
        self.lbl.configure(text="正在复刻阵容…")

        def work():
            return self.page.api.sim_report(bid)

        def done(d):
            if not d or not d.get("ok"):
                self.lbl.configure(text="复刻失败")
                return
            self.page.apply_report(d.get("config") or {}, d.get("info") or {})
            self.destroy()

        def fail(e):
            self.lbl.configure(text="复刻失败：%s" % getattr(e, "message", e))

        W.run_async(self, work, done, fail)
