# -*- coding: utf-8 -*-
"""个人数据：赛季武勋 / 翻地 / 攻城 / 积分 + 同盟积分榜。

服务端接口：
  GET /api/platform/command/my-stats
    → { name, allianceName, seasonStart,
        stats: { wu, flipped, siege, road, score, rank, memberCount },
        config: { flipScore, wuScore },
        top: [ { name, score, wu, flipped } ] }

口径与网页端「成员档案 / 数据看板」完全一致（服务端同一套 deriveMemberStats），
桌面端只做展示，不重算积分，避免两处算法漂移。
"""

import tkinter as tk

from .. import theme as T
from .. import widgets as W


def _num(v):
    """千分位数字；非数值原样返回。"""
    try:
        return "{:,}".format(int(v))
    except Exception:
        return str(v if v is not None else "—")


class MyStatsPage(W.Page):
    title = "个人数据"
    subtitle = "本赛季战绩 · 同盟积分榜"

    def build(self):
        sc = W.ScrollFrame(self, bg=T.BG)
        sc.pack(fill="both", expand=True)
        body = sc.body

        pad = tk.Frame(body, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=16, pady=(12, 16))

        # ---- 指标卡 ----
        stats = tk.Frame(pad, bg=T.BG)
        stats.pack(fill="x")
        self.c_wu = W.StatCard(stats, "本赛季武勋总计", "—", "")
        self.c_flip = W.StatCard(stats, "赛季翻地总计", "—", "块")
        self.c_siege = W.StatCard(stats, "赛季攻城总计", "—", "次", T.GOLD)
        self.c_score = W.StatCard(stats, "本赛季积分", "—", "分", T.BRAND)
        for i, c in enumerate((self.c_wu, self.c_flip, self.c_siege, self.c_score)):
            c.pack(side="left", fill="x", expand=True,
                   padx=(0, 8) if i < 3 else 0)

        # ---- 文字说明 ----
        info = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        info.pack(fill="x", pady=(12, 0))
        W.section(info, "赛季概览", "口径同网页端成员档案")
        self.lbl_info = tk.Label(info, text="加载中…", bg=T.CARD, fg=T.INK2,
                                 font=T.F_SMALL, anchor="w", justify="left")
        self.lbl_info.pack(fill="x", padx=14, pady=(0, 12))

        # ---- 同盟积分榜 ----
        rank = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        rank.pack(fill="both", expand=True, pady=(12, 0))
        bar = tk.Frame(rank, bg=T.CARD)
        bar.pack(fill="x", padx=14, pady=(10, 6))
        tk.Label(bar, text="同盟积分榜", bg=T.CARD, fg=T.INK,
                 font=(T.FONT, 10, "bold")).pack(side="left")
        self.lbl_rank = tk.Label(bar, text="前 20 名", bg=T.CARD, fg=T.INK3,
                                 font=T.F_TINY)
        self.lbl_rank.pack(side="left", padx=(10, 0))
        W.flat_button(bar, "刷新", self._load).pack(side="right")

        self.tbl = W.DataTable(rank, [
            ("rankText", "名次", 60, "center"),
            ("name", "成员", 180, "w"),
            ("score", "积分", 110, "e"),
            ("wu", "赛季武勋", 130, "e"),
            ("flipped", "赛季翻地", 110, "e"),
        ], height=14, export_name="个人数据_同盟积分榜")
        self.tbl.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        self._my_name = ""

    # ---------------- 生命周期 ----------------
    def on_show(self):
        self._load()

    def refresh(self):
        self._load()

    # ---------------- 取数 ----------------
    def _load(self):
        if not self.api.logged_in:
            self.lbl_info.configure(text="请先登录后再查看个人数据。", fg=T.WARN)
            return
        api = self.api

        def work():
            return api.command_my_stats()

        def done(d):
            self.loaded = True
            d = d or {}
            if d.get("empty"):
                self.lbl_info.configure(
                    text="你还没有绑定同盟，暂无个人数据。\n"
                         "请到「个人资料」里绑定同盟后再看。", fg=T.WARN)
                self.c_wu.set("—")
                self.c_flip.set("—")
                self.c_siege.set("—")
                self.c_score.set("—")
                self.tbl.set_rows([])
                self.lbl_rank.configure(text="暂无数据")
                return

            st = d.get("stats") or {}
            cfg = d.get("config") or {}
            self._my_name = d.get("name") or ""

            self.c_wu.set(_num(st.get("wu")))
            self.c_flip.set(_num(st.get("flipped")))
            self.c_siege.set(_num(st.get("siege")))
            self.c_score.set(st.get("score") if st.get("score") is not None else "—")

            season = d.get("seasonStart") or "未设置"
            rank = int(st.get("rank") or 0)
            total = int(st.get("memberCount") or 0)
            lines = [
                "赛季起点：%s" % season,
                "所属同盟：%s" % (d.get("allianceName") or "—"),
                "积分排名：第 %s 名 / 共 %s 人" % (rank or "—", total or "—"),
                "铺路任务数：%s 条" % _num(st.get("road")),
                "积分算法：翻地 × %s + 武勋 ÷ 10000 × %s"
                % (cfg.get("flipScore"), cfg.get("wuScore")),
            ]
            self.lbl_info.configure(text="\n".join(lines), fg=T.INK2)

            # 积分榜：自己那行高亮
            rows = []
            for i, r in enumerate(d.get("top") or []):
                x = dict(r)
                x["rankText"] = str(i + 1)
                x["score"] = r.get("score") if r.get("score") is not None else "—"
                x["wu"] = _num(r.get("wu"))
                x["flipped"] = _num(r.get("flipped"))
                if self._my_name and r.get("name") == self._my_name:
                    x["_focus"] = True
                rows.append(x)
            self.tbl.set_rows(rows)
            self.lbl_rank.configure(text="前 %d 名" % len(rows))

        def fail(e):
            self.lbl_info.configure(
                text="加载失败：%s" % getattr(e, "message", e), fg=T.WARN)

        W.run_async(self, work, done, fail)
