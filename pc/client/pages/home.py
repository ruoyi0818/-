# -*- coding: utf-8 -*-
"""概览页：全站关键数字 + 同盟概况 + 最近战报 + 公告。"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


def fmt_num(n):
    try:
        n = int(n)
    except Exception:
        return str(n)
    if abs(n) >= 100000000:
        return "%.2f亿" % (n / 100000000.0)
    if abs(n) >= 10000:
        return "%.1f万" % (n / 10000.0)
    return "{:,}".format(n)


class HomePage(W.Page):
    title = "概览"
    subtitle = "本机数据总览 · 同盟概况 · 最新战报"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 16))

        # ---- 统计卡 ----
        cards = tk.Frame(wrap, bg=T.BG)
        cards.pack(fill="x")
        self.card_member = W.StatCard(cards, "同盟成员", "—", "人")
        self.card_wu = W.StatCard(cards, "累计武勋", "—", "")
        self.card_battle = W.StatCard(cards, "战报总数", "—", "场", T.GOLD)
        self.card_attend = W.StatCard(cards, "近期参战", "—", "人", T.CYAN)
        for c in (self.card_member, self.card_wu, self.card_battle, self.card_attend):
            c.pack(side="left", fill="x", expand=True, padx=(0, 10))
            c.pack_configure(padx=(0, 10))
        self.card_attend.pack_configure(padx=0)

        # ---- 中部：同盟概况 + 公告 ----
        mid = tk.Frame(wrap, bg=T.BG)
        mid.pack(fill="x", pady=(12, 0))

        left = tk.Frame(mid, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)

        W.section(left, "同盟概况", "当前账号所属组织")
        self.alliance_box = tk.Frame(left, bg=T.CARD)
        self.alliance_box.pack(fill="x", padx=14, pady=(0, 12))

        right = tk.Frame(mid, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE, width=300)
        right.pack(side="left", fill="both", padx=(12, 0))
        right.pack_propagate(False)

        W.section(right, "站点公告", "")
        self.anno = tk.Text(right, height=4, wrap="word", bd=0, relief="flat",
                            bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                            padx=9, pady=7, state="disabled")
        self.anno.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        # ---- 最近战报 ----
        bot = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bot.pack(fill="both", expand=True, pady=(12, 0))

        def _more(row):
            W.flat_button(row, "进入战报查询 →",
                          lambda: self.app.goto("battles")).pack(side="right")

        W.section(bot, "最近战报", "双方兵力≥1万的对战", right=_more)
        self.tbl = W.DataTable(bot, [
            ("timeStr", "时间", 140, "w"),
            ("attackName", "攻方", 120, "w"),
            ("defendName", "守方", 120, "w"),
            ("resultStr", "结果", 66, "center"),
            ("attackHp", "攻方兵力", 82, "e"),
            ("defendHp", "守方兵力", 82, "e"),
            ("widName", "地点", 130, "w"),
        ], height=7, on_double=lambda r: self._open_battle(r))
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        self.loaded = False

    # ---------------- 数据 ----------------
    def on_show(self):
        if not self.loaded:
            self.refresh()

    def refresh(self):
        self.busy(True)
        api = self.api

        def work():
            out = {"summary": {}, "me": {}, "battles": [], "anno": "", "err": None}
            try:
                out["summary"] = api.home_summary()
            except Exception as e:
                out["err"] = str(e)
            try:
                if api.logged_in:
                    out["me"] = api.me() or {}
            except Exception:
                pass
            try:
                d = api.battles(size=8) or {}
                out["battles"] = d.get("content") or []
            except Exception:
                pass
            try:
                a = api.announcement() or {}
                out["anno"] = a.get("content") or a.get("text") or ""
            except Exception:
                pass
            return out

        def done(out):
            self.busy(False)
            self.loaded = True
            self._fill(out)

        def fail(e):
            self.busy(False)
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _fill(self, out):
        s = out.get("summary") or {}
        self.card_member.set(fmt_num(s.get("memberCount") or 0), "人")
        self.card_wu.set(fmt_num(s.get("totalWu") or 0), "")
        self.card_battle.set(fmt_num(s.get("battleCount") or 0), "场")

        rows = out.get("battles") or []
        self.tbl.set_rows(rows)

        # 参战人数：从最近战报里统计去重
        names = set()
        for r in rows:
            if r.get("attackName"):
                names.add(r["attackName"])
            if r.get("defendName"):
                names.add(r["defendName"])
        self.card_attend.set(len(names) or "—", "人")

        # 同盟概况
        for c in self.alliance_box.winfo_children():
            c.destroy()
        me = out.get("me") or {}
        user = me.get("user") or (self.api.user or {})
        al = me.get("alliance")
        org = me.get("org") or {}

        def line(label, value, accent=None):
            r = tk.Frame(self.alliance_box, bg=T.CARD)
            r.pack(fill="x", pady=2)
            tk.Label(r, text=label, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                     width=9, anchor="w").pack(side="left")
            tk.Label(r, text=str(value or "—"), bg=T.CARD,
                     fg=accent or T.INK, font=T.F_BODY, anchor="w").pack(
                side="left", fill="x", expand=True)

        line("当前账号", "%s（%s）" % (user.get("nickname") or user.get("username") or "未登录",
                                  user.get("gameId") or "无ID"))
        line("身份", me.get("allianceRankLabel") or user.get("allianceRank") or "—",
             T.BRAND_D)
        if al:
            line("所属同盟", al.get("name"), T.BRAND_D)
        else:
            line("所属同盟", "未加入同盟", T.WARN)
        if org:
            line("组织类型", org.get("orgLabel") or "—")
            line("成员容量", "%s / %s" % (org.get("memberCount") or 0,
                                      org.get("capacity") or 0))
            subs = org.get("subs") or []
            if subs:
                line("分盟", "、".join([x.get("name", "") for x in subs])[:40])

        # 公告
        txt = out.get("anno") or ""
        self.anno.configure(state="normal")
        self.anno.delete("1.0", "end")
        self.anno.insert("1.0", txt.strip() or "暂无公告")
        self.anno.configure(state="disabled")

    def _open_battle(self, row):
        from .battles import BattleDetail
        BattleDetail(self.winfo_toplevel(), self, row.get("id"))
