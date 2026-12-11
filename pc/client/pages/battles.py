# -*- coding: utf-8 -*-
"""战报查询：全量战报分页检索 + 双方阵容详情。"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W
from .. import grouping as G


RESULT_OPTS = [
    ("全部结果", ""),
    ("胜利", "1"),
    ("失败", "0"),
    ("平局", "6"),
    ("胜利-成功占领", "2"),
    ("胜利-成功占领城池", "3"),
    ("胜利-成功剿灭", "10"),
]
RESULT_TEXT = {"0": "失败", "1": "胜利", "2": "胜利·占领", "3": "胜利·占城",
               "6": "平局", "10": "胜利·剿灭"}


def result_label(v):
    return RESULT_TEXT.get(str(v), str(v))


def battle_exchange_text(r, our_union):
    """按「我方同盟」视角算兵力交换比 = 敌方损失 / 我方损失，附带优劣判定。

    后端已按数据端的真实同盟名算好 exchange 时直接沿用：
    客户端拿到的系统同盟名（同盟管理工具建的组织）和战报里的游戏同盟名
    不是一个东西，本地算会把守方战报算成攻方视角。
    """
    ex = r.get("exchange")
    if isinstance(ex, dict) and ex.get("ourLost") is not None:
        our_lost = int(ex.get("ourLost") or 0)
        enemy_lost = int(ex.get("enemyLost") or 0)
        if our_lost <= 0:
            return "∞·无损" if enemy_lost > 0 else "—"
        ratio = enemy_lost / our_lost
        return "%.2f·%s" % (ratio, _verdict(ratio))

    au = (r.get("attackUnionName") or "").strip()
    du = (r.get("defendUnionName") or "").strip()
    if our_union and au == our_union:
        our_side = "attack"
    elif our_union and du == our_union:
        our_side = "defend"
    else:
        our_side = "attack"  # 兜底：攻方视角
    if our_side == "attack":
        our_lost = (r.get("attackHp") or 0) - (r.get("attackNow") or 0)
        enemy_lost = (r.get("defendHp") or 0) - (r.get("defendNow") or 0)
    else:
        our_lost = (r.get("defendHp") or 0) - (r.get("defendNow") or 0)
        enemy_lost = (r.get("attackHp") or 0) - (r.get("attackNow") or 0)
    our_lost = max(0, int(our_lost))
    enemy_lost = max(0, int(enemy_lost))
    if our_lost <= 0:
        if enemy_lost > 0:
            return "∞·无损"
        return "—"
    ex = enemy_lost / our_lost
    return "%.2f·%s" % (ex, _verdict(ex))


def _verdict(ex):
    if ex >= 1.2:
        return "优"
    elif ex >= 0.85:
        return "平"
    elif ex >= 0.5:
        return "亏"
    return "大亏"


class BattlesPage(W.Page):
    title = "战报查询"
    subtitle = "野外对战战报 · 双方兵力≥1万"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))
        self.outer = outer

        # ---- 筛选 ----
        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)

        tk.Label(inner, text="关键词", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=24, font=T.F_BODY)
        e.pack(side="left", padx=(6, 12))
        e.bind("<Return>", lambda ev: self._search())
        self.e_kw = e

        tk.Label(inner, text="结果", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_res = tk.StringVar(value="全部结果")
        cb = W.combo(inner, [x[0] for x in RESULT_OPTS], width=14,
                     textvariable=self.var_res)
        cb.pack(side="left", padx=(6, 12))
        cb.bind("<<ComboboxSelected>>", lambda ev: self._search())

        self.var_ready = tk.BooleanVar(value=False)
        ttk.Checkbutton(inner, text="仅看有武将明细", variable=self.var_ready,
                        command=self._search).pack(side="left")

        W.primary_button(inner, text="搜索",
                   command=self._search).pack(side="right")

        # ---- 分组筛选（游戏分组 + 网页自定义分组） ----
        grow = tk.Frame(bar, bg=T.CARD)
        grow.pack(fill="x", padx=14, pady=(0, 10))
        self.gf = W.GroupFilter(grow, height=3, width=26)
        self.gf.pack(side="left", fill="both", expand=True)
        self.lbl_groups = tk.Label(grow, text="", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, anchor="w", width=34)
        self.lbl_groups.pack(side="left", padx=(10, 0))

        # ---- 交换比汇总 ----
        self.sum_bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                                 highlightbackground=T.LINE)
        self.sum_bar.pack(fill="x", pady=(8, 0))
        self.sum_inner = tk.Frame(self.sum_bar, bg=T.CARD)
        self.sum_inner.pack(fill="x", padx=14, pady=8)

        # ---- 分页 ----
        pagebar = tk.Frame(outer, bg=T.BG)
        pagebar.pack(fill="x", pady=(10, 0))
        self.lbl_info = tk.Label(pagebar, text="—", bg=T.BG, fg=T.INK2,
                                 font=T.F_SMALL, anchor="w")
        self.lbl_info.pack(side="left")

        nav = tk.Frame(pagebar, bg=T.BG)
        nav.pack(side="right")
        ttk.Button(nav, text="上一页", width=8, command=lambda: self._page(-1)).pack(side="left")
        self.lbl_page = tk.Label(nav, text="1 / 1", bg=T.BG, fg=T.INK,
                                 font=T.F_BODY, width=10)
        self.lbl_page.pack(side="left", padx=6)
        ttk.Button(nav, text="下一页", width=8, command=lambda: self._page(1)).pack(side="left")

        # ---- 表格 ----
        box = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        box.pack(fill="both", expand=True, pady=(8, 0))
        W.section(box, "战报列表", "双击查看双方阵容")

        self.tbl = W.DataTable(box, [
            ("timeStr", "时间", 138, "w"),
            ("attackName", "攻方", 108, "w"),
            ("attackUnionName", "攻方同盟", 118, "w"),
            ("defendName", "守方", 108, "w"),
            ("defendUnionName", "守方同盟", 118, "w"),
            ("_res", "结果", 88, "center"),
            ("_hp", "兵力（攻/守）", 120, "center"),
            ("_ex", "兵力交换比", 104, "center"),
            ("widName", "地点", 120, "w"),
        ], height=17, on_double=self._open)
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        self._page_no = 0
        self._total_pages = 1
        self._size = 50

    # ---------------- 查询 ----------------
    def on_show(self):
        if not self.loaded:
            self._load_groups()
            self._search()

    def refresh(self):
        self._load_groups()
        self._search()

    def _load_groups(self):
        """拉一次分组选项填进筛选控件。"""
        aid = G.current_aid(self.api)
        if not aid:
            self.lbl_groups.configure(text="当前账号未加入同盟，分组筛选不可用")
            self.gf.set_enabled(False)
            return
        self.gf.set_enabled(True)
        try:
            opts = G.load(self.api, aid)
        except Exception:
            opts = {"game": [], "web": []}
        self.gf.set_options(opts)
        self._aid = aid
        self.lbl_groups.configure(text="游戏分组 %d 个 · 网页分组 %d 个"
                                  % (len(opts.get("game") or []),
                                     len(opts.get("web") or [])))

    def _search(self):
        self._page_no = 0
        self._load()

    def _page(self, delta):
        nxt = self._page_no + delta
        if nxt < 0 or nxt >= self._total_pages:
            return
        self._page_no = nxt
        self._load()

    def _load(self):
        self.busy(True)
        kw = self.var_kw.get().strip()
        res = dict(RESULT_OPTS).get(self.var_res.get(), "")
        ready = self.var_ready.get()
        page, size = self._page_no, self._size
        groups = self.gf.value()
        aid = getattr(self, "_aid", 0)
        api = self.api

        def work():
            our = (api.current_alliance() or {}).get("name")
            d = api.battles(keyword=kw, result=res, page=page, size=size,
                            ready=ready, groups=groups, aid=aid) or {}
            return our, d

        def done(res):
            our, d = res
            self.busy(False)
            self.loaded = True
            rows = []
            for r in d.get("content") or []:
                x = dict(r)
                x["_res"] = result_label(r.get("result"))
                x["_hp"] = "%s / %s" % (r.get("attackHp") or 0, r.get("defendHp") or 0)
                x["_ex"] = battle_exchange_text(r, our)
                rows.append(x)
            self.tbl.set_rows(rows)

            self._total_pages = max(1, int(d.get("totalPages") or 1))
            self._page_no = min(self._page_no, self._total_pages - 1)
            total = d.get("totalElements") or 0
            self.lbl_info.configure(text="共 %s 条 · 每页 %d 条 · 本页 %d 条"
                                    % ("{:,}".format(total), self._size, len(rows)))
            self.lbl_page.configure(text="%d / %d" % (self._page_no + 1, self._total_pages))
            self._render_summary(d.get("summary") or {})

        def fail(e):
            self.busy(False)
            self.toast("查询失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _open(self, row):
        if row:
            BattleDetail(self.winfo_toplevel(), self, row.get("id"))

    # ---------------- 交换比汇总 ----------------
    def _render_summary(self, s):
        """后端对全部匹配战报算好的交换比聚合（不受分页影响）。"""
        for c in self.sum_inner.winfo_children():
            c.destroy()
        battles = int(s.get("battles") or 0)
        if not battles:
            self.sum_bar.pack_forget()
            return
        self.sum_bar.pack(fill="x", pady=(8, 0))
        win = int(s.get("win") or 0)
        lose = int(s.get("lose") or 0)
        draw = int(s.get("draw") or 0)
        our_lost = int(s.get("ourLost") or 0)
        enemy_lost = int(s.get("enemyLost") or 0)
        tex = s.get("troopExchange")
        wex = s.get("winExchange")

        tk.Label(self.sum_inner, text="交换比汇总", bg=T.CARD, fg=T.BRAND_D,
                 font=(T.FONT, 9, "bold")).pack(side="left", padx=(0, 12))
        tk.Label(self.sum_inner,
                 text="全部 %d 场 · 胜 %d / 负 %d%s" % (battles, win, lose,
                                                     (" / 平 %d" % draw) if draw else ""),
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL).pack(side="left", padx=(0, 16))

        def chip(k, v, color):
            f = tk.Frame(self.sum_inner, bg=T.CARD)
            f.pack(side="left", padx=(0, 16))
            tk.Label(f, text=k, bg=T.CARD, fg=T.INK3, font=T.F_TINY,
                     anchor="w").pack(anchor="w")
            tk.Label(f, text=v, bg=T.CARD, fg=color, font=(T.FONT, 12, "bold"),
                     anchor="w").pack(anchor="w")

        if tex is None:
            chip("兵力交换比", "∞·无损", T.POS)
        else:
            chip("兵力交换比", "%.2f" % float(tex), T.POS if float(tex) >= 1 else "#dc2626")
        chip("胜率交换比", "—" if wex is None else "%.2f" % float(wex),
             T.POS if (wex is None or float(wex) >= 1) else "#dc2626")
        chip("无损场次", str(int(s.get("noLoss") or 0)),
             T.POS if int(s.get("noLoss") or 0) > 0 else T.INK3)

        tk.Label(self.sum_inner,
                 text="我损 %s · 敌损 %s" % ("{:,}".format(our_lost), "{:,}".format(enemy_lost)),
                 bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="e").pack(side="right")


# ============================== 详情 ==============================
class BattleDetail(tk.Toplevel):
    def __init__(self, parent, page, bid):
        tk.Toplevel.__init__(self, parent)
        self.page = page
        self.bid = bid
        self.title("战报详情")
        self.configure(bg=T.BG)
        self.geometry("880x680")
        self.transient(parent)

        self.body = tk.Frame(self, bg=T.BG)
        self.body.pack(fill="both", expand=True, padx=14, pady=12)
        tk.Label(self.body, text="正在载入战报…", bg=T.BG, fg=T.INK3,
                 font=T.F_BODY).pack(pady=40)

        def work():
            return page.api.battle_detail(bid)

        def done(d):
            for c in self.body.winfo_children():
                c.destroy()
            self._render(d or {})

        def fail(e):
            for c in self.body.winfo_children():
                c.destroy()
            tk.Label(self.body, text="载入失败：%s" % getattr(e, "message", e),
                     bg=T.BG, fg=T.WARN, font=T.F_BODY).pack(pady=40)

        W.run_async(self, work, done, fail)

    def _render(self, d):
        self.data = d
        # 顶部结果条
        head = tk.Frame(self.body, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        head.pack(fill="x")

        res = d.get("result")
        win = str(res) not in ("0", "6")
        bar = tk.Frame(head, bg=T.BRAND if win else T.WARN, height=3)
        bar.pack(fill="x")

        inner = tk.Frame(head, bg=T.CARD)
        inner.pack(fill="x", padx=16, pady=12)

        left = tk.Frame(inner, bg=T.CARD)
        left.pack(side="left", fill="x", expand=True)
        tk.Label(left, text=d.get("resultStr") or result_label(res),
                 bg=T.CARD, fg=T.BRAND_D if win else T.WARN,
                 font=(T.FONT, 15, "bold"), anchor="w").pack(anchor="w")
        meta = "　".join([x for x in [
            d.get("timeStr") or "",
            d.get("widName") or "",
            ("(%s,%s)" % (d.get("xCoord"), d.get("yCoord")))
            if d.get("xCoord") is not None else "",
        ] if x])
        tk.Label(left, text=meta, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(anchor="w", pady=(4, 0))

        ops = tk.Frame(inner, bg=T.CARD)
        ops.pack(side="right", fill="y")
        W.primary_button(ops, "推演分析", self._analyze).pack(side="right")
        self.btn_analysis = ops.winfo_children()[0]
        W.primary_button(ops, "生成分享图", self._poster).pack(side="right", padx=(0, 8))

        # 双方
        sides = tk.Frame(self.body, bg=T.BG)
        sides.pack(fill="x", pady=(10, 0))
        bex = d.get("battleExtra") or {}
        self._side(sides, "攻方", d.get("attackName"), d.get("attackUnionName"),
                   d.get("attackHp"), d.get("attackNow"), T.BRAND_D,
                   d.get("attackHeroInfo") or [], bex.get("attackMerit"))
        self._side(sides, "守方", d.get("defendName"), d.get("defendUnionName"),
                   d.get("defendHp"), d.get("defendNow"), T.WARN,
                   d.get("defendHeroInfo") or [], bex.get("defendMerit"))

        # 阵容明细
        heroes = tk.Frame(self.body, bg=T.CARD, highlightthickness=1,
                          highlightbackground=T.LINE)
        heroes.pack(fill="both", expand=True, pady=(10, 0))
        W.section(heroes, "阵容明细", "按大营 / 中军 / 前锋排列")

        sc = W.ScrollFrame(heroes, bg=T.CARD)
        sc.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        a = d.get("attackHeroInfo") or []
        b = d.get("defendHeroInfo") or []
        if not a and not b:
            W.empty_hint(sc.body, "这条战报没有武将明细",
                         "数据端未上报双方阵容，战报分析需要它才能重推")
            return

        if a:
            tk.Label(sc.body, text="攻方阵容", bg=T.CARD, fg=T.BRAND_D,
                     font=(T.FONT, 9, "bold"), anchor="w").pack(fill="x", pady=(4, 4))
            for h in a:
                self._hero_row(sc.body, h, T.BRAND_L)
        if b:
            tk.Label(sc.body, text="守方阵容", bg=T.CARD, fg=T.WARN,
                     font=(T.FONT, 9, "bold"), anchor="w").pack(fill="x", pady=(12, 4))
            for h in b:
                self._hero_row(sc.body, h, T.WARN_L)

    def _analyze(self):
        d = getattr(self, "data", None) or {}
        if not (d.get("attackHeroInfo") and d.get("defendHeroInfo")):
            self.page.toast("这条战报缺少武将明细，无法复刻阵容", "err")
            return
        from ..analysis import AnalysisWindow
        AnalysisWindow(self, self.page.api, d.get("id") or self.bid, info={
            "attackName": d.get("attackName"),
            "defendName": d.get("defendName"),
            "timeStr": d.get("timeStr"),
            "widName": d.get("widName"),
            "resultStr": d.get("resultStr"),
        })

    def _poster(self):
        """生成战报分享长图（竖版 PNG），可直接发同盟群。"""
        d = getattr(self, "data", None) or {}
        if not (d.get("attackHeroInfo") or d.get("defendHeroInfo")):
            self.page.toast("这条战报缺少武将明细，海报会不完整", "err")
            return
        try:
            from ..poster_ui import PosterPreview
            PosterPreview(self, d, self.page)
        except Exception as e:
            self.page.toast("海报生成失败：%s" % getattr(e, "message", e), "err")

    def _side(self, parent, tag, name, union, hp, now, color, _heroes, merit=None):
        card = tk.Frame(parent, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(side="left", fill="both", expand=True,
                  padx=(0, 6) if tag == "攻方" else (6, 0))
        pad = tk.Frame(card, bg=T.CARD)
        pad.pack(fill="x", padx=14, pady=11)

        top = tk.Frame(pad, bg=T.CARD)
        top.pack(fill="x")
        tk.Label(top, text=tag, bg=color, fg="#ffffff", font=T.F_TINY,
                 padx=6, pady=1).pack(side="left")
        tk.Label(top, text=name or "—", bg=T.CARD, fg=T.INK,
                 font=(T.FONT, 11, "bold")).pack(side="left", padx=(8, 0))
        if merit is not None:
            tk.Label(top, text="武勋 %s" % "{:,}".format(int(merit or 0)),
                     bg=T.CARD, fg=T.GOLD, font=T.F_TINY).pack(side="right")

        tk.Label(pad, text=union or "—", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL, anchor="w").pack(anchor="w", pady=(4, 0))

        row = tk.Frame(pad, bg=T.CARD)
        row.pack(fill="x", pady=(6, 0))
        try:
            hp = int(hp or 0)
            now = int(now or 0)
            ratio = (float(now) / hp * 100) if hp else 0
        except Exception:
            hp, now, ratio = 0, 0, 0
        tk.Label(row, text="兵力 %s → %s" % ("{:,}".format(hp), "{:,}".format(now)),
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL).pack(side="left")
        tk.Label(row, text="损失 %d%%" % (100 - ratio), bg=T.CARD,
                 fg=T.WARN if ratio < 50 else T.INK2,
                 font=T.F_SMALL).pack(side="right")

    def _hero_row(self, parent, h, bgc):
        row = tk.Frame(parent, bg=bgc, highlightthickness=0)
        row.pack(fill="x", pady=2)

        pos = (h.get("posName") or "").replace("|", "·")
        tk.Label(row, text=pos, bg=bgc, fg=T.INK2, font=T.F_TINY,
                 width=5, anchor="w").pack(side="left", padx=(8, 0))

        nm = (h.get("name") or "").replace("|", " · ")
        tk.Label(row, text=nm, bg=bgc, fg=T.INK, font=(T.FONT, 9, "bold"),
                 width=16, anchor="w").pack(side="left")

        tk.Label(row, text="Lv.%s" % (h.get("level") or "—"), bg=bgc, fg=T.INK2,
                 font=T.F_TINY, width=6, anchor="w").pack(side="left")

        so = "%s/%s" % (h.get("curSoldier") or 0, h.get("fullSoldier") or 0)
        tk.Label(row, text=so, bg=bgc, fg=T.INK2, font=T.F_TINY,
                 width=11, anchor="w").pack(side="left")

        skills = []
        for i in (1, 2, 3):
            s = h.get("skill%dName" % i)
            if s:
                lv = h.get("skill%dLv" % i)
                s = s.split("|")[0]
                skills.append("%s%s" % (s, ("·%s" % lv) if lv else ""))
        tk.Label(row, text="  ".join(skills), bg=bgc, fg=T.INK2,
                 font=T.F_TINY, anchor="w").pack(side="left", fill="x", expand=True)

        gear = h.get("gearName")
        if gear:
            tk.Label(row, text="%s+%s" % (gear.split("|")[0], h.get("gearLevel") or 0),
                     bg=bgc, fg=T.GOLD, font=T.F_TINY).pack(side="right", padx=(0, 8))
