# -*- coding: utf-8 -*-
"""攻城日报（对齐安卓端 warDaily / 网页端 siege-daily）。

接口：
  GET  /api/platform/alliances/<aid>/siege-daily?date=&coord=&groups=
  POST /api/platform/alliances/<aid>/siege-daily/save   { date, coord, rows }
  DEL  /api/platform/alliances/<aid>/siege-daily?date=&coord=

只统计玩家进攻城池的战报：打到「守城精兵」记拆迁，其余城池守军/城防记主力。
存档需要首领权限，失败时只提示不中断页面。
"""

import datetime
import tkinter as tk
from tkinter import ttk

from .. import theme as T
from .. import widgets as W


class WarDailyPage(W.Page):
    title = "攻城日报"
    subtitle = "按日统计进攻次数 / 战报 / 拆迁 / 主力 · 可存档"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        # ---- 筛选条 ----
        bar = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")

        row = tk.Frame(bar, bg=T.CARD)
        row.pack(fill="x", padx=14, pady=(12, 4))
        tk.Label(row, text="日期", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left")
        self.v_date = tk.StringVar(value=datetime.date.today().isoformat())
        tk.Entry(row, textvariable=self.v_date, width=12, font=T.F_BODY,
                 bd=1, relief="solid").pack(side="left", padx=(6, 14))
        tk.Label(row, text="坐标", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left")
        self.v_coord = tk.StringVar(value="")
        tk.Entry(row, textvariable=self.v_coord, width=26, font=T.F_BODY,
                 bd=1, relief="solid").pack(side="left", padx=(6, 10))
        tk.Label(row, text="x,y 或 x1,y1~x2,y2；留空=全部", bg=T.CARD,
                 fg=T.INK3, font=T.F_TINY).pack(side="left")

        row2 = tk.Frame(bar, bg=T.CARD)
        row2.pack(fill="x", padx=14, pady=(4, 12))
        tk.Label(row2, text="分组", bg=T.CARD, fg=T.INK2,
                 font=T.F_BODY).pack(side="left")
        self.v_group = tk.StringVar(value="")
        self.cb_group = ttk.Combobox(row2, textvariable=self.v_group,
                                     state="readonly", width=18)
        self.cb_group.pack(side="left", padx=(6, 10))
        self.cb_group["values"] = [""]
        self.cb_group.current(0)

        W.primary_button(row2, "统计", self.refresh).pack(side="left")
        W.btn(row2, "存档", self._save).pack(side="left", padx=(8, 0))
        W.btn(row2, "删除存档", self._delete, danger=True).pack(
            side="left", padx=(8, 0))
        self.lbl_note = tk.Label(row2, text="", bg=T.CARD, fg=T.INK3,
                                 font=T.F_TINY, anchor="w")
        self.lbl_note.pack(side="left", padx=(12, 0))

        # ---- 汇总卡 ----
        cards = tk.Frame(wrap, bg=T.BG)
        cards.pack(fill="x", pady=(10, 0))
        self.card_att = W.StatCard(cards, "进攻次数", "—", "")
        self.card_rep = W.StatCard(cards, "战报数", "—", "")
        self.card_dem = W.StatCard(cards, "拆迁", "—", "")
        self.card_main = W.StatCard(cards, "主力", "—", "")
        for c in (self.card_att, self.card_rep, self.card_dem, self.card_main):
            c.pack(side="left", fill="x", expand=True, padx=(0, 10))
        self.card_main.pack_configure(padx=0)

        # ---- 明细 ----
        body = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        body.pack(fill="both", expand=True, pady=(10, 0))
        W.section(body, "成员明细", "按进攻次数降序；点「存档」写入服务端")
        self.tbl = W.DataTable(body, [
            ("name", "成员", 150, "w"),
            ("group", "分组", 110, "w"),
            ("attacks", "进攻", 70, "center"),
            ("reports", "战报", 70, "center"),
            ("demolish", "拆迁", 70, "center"),
            ("main", "主力", 70, "center"),
            ("cities", "涉及城池", 360, "w"),
        ], height=16)
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        self._rows = []

    # ---------------- 数据 ----------------
    def on_show(self):
        self.refresh()

    def refresh(self):
        if not self.api.logged_in:
            self.tbl.clear()
            self.lbl_note.configure(text="未登录：请先登录后再统计。", fg=T.WARN)
            return
        aid = 0
        try:
            aid = int((self.api.current_alliance() or {}).get("id") or 0)
        except Exception:
            aid = 0
        if not aid:
            self.tbl.clear()
            self.lbl_note.configure(text="未绑定同盟：请先在「同盟管理」绑定。", fg=T.WARN)
            return

        self.busy(True)
        api = self.api
        date = self.v_date.get().strip()
        coord = self.v_coord.get().strip()
        group = self.v_group.get().strip()

        def work():
            params = {"date": date, "coord": coord}
            if group:
                params["groups"] = "g:" + group
            d = api.get_platform("/alliances/%d/siege-daily" % aid, **params) or {}
            groups = d.get("groups") or {}
            return {"d": d, "groups": groups}

        def done(out):
            self.busy(False)
            d = out["d"] or {}
            self._rows = list(d.get("rows") or [])
            saved = d.get("saved") or []
            self.lbl_note.configure(
                text=("已存档 %d 人" % len(saved)) if saved else "当日暂无存档",
                fg=T.INK3)
            names = []
            for g in ((out["groups"] or {}).get("game") or []):
                names.append(str(g))
            if not names:
                for g in ((out["groups"] or {}).get("web") or []):
                    names.append(str(g.get("name") or ""))
            self.cb_group["values"] = [""] + [x for x in names if x]

            view = []
            ta = tr = td = tm = 0
            for r in self._rows:
                a = int(r.get("attacks") or 0)
                rp = int(r.get("reports") or 0)
                dm = int(r.get("demolish") or 0)
                mn = int(r.get("main") or 0)
                ta += a; tr += rp; td += dm; tm += mn
                cities = r.get("cities") or []
                if isinstance(cities, list):
                    ctxt = "、".join(str(x) for x in cities[:12])
                    if len(cities) > 12:
                        ctxt += " 等%d处" % len(cities)
                else:
                    ctxt = str(cities)
                view.append({
                    "name": r.get("name") or "—",
                    "group": r.get("group") or "",
                    "attacks": a, "reports": rp, "demolish": dm, "main": mn,
                    "cities": ctxt,
                })
            view.sort(key=lambda x: (-x["attacks"], -x["reports"]))
            self.tbl.set_rows(view)
            self.card_att.set(str(ta))
            self.card_rep.set(str(tr))
            self.card_dem.set(str(td))
            self.card_main.set(str(tm))

        def fail(e):
            self.busy(False)
            self.tbl.clear()
            self.lbl_note.configure(
                text="加载失败：%s" % getattr(e, "message", str(e)), fg=T.WARN)

        W.run_async(self, work, done, fail)

    def _save(self):
        if not self._rows:
            self.toast("当天没有数据可存", "info")
            return
        aid = 0
        try:
            aid = int((self.api.current_alliance() or {}).get("id") or 0)
        except Exception:
            aid = 0
        if not aid:
            self.toast("未绑定同盟", "err")
            return
        api = self.api
        payload = {
            "date": self.v_date.get().strip(),
            "coord": self.v_coord.get().strip(),
            "rows": [{
                "name": r.get("name") or "",
                "group": r.get("group") or "",
                "attacks": int(r.get("attacks") or 0),
                "reports": int(r.get("reports") or 0),
                "demolish": int(r.get("demolish") or 0),
                "main": int(r.get("main") or 0),
                "cities": r.get("cities") or [],
            } for r in self._rows],
        }
        self.busy(True)

        def work():
            return api.post("/alliances/%d/siege-daily/save" % aid, payload)

        def done(d):
            self.busy(False)
            self.toast("已存档 %s 人" % (d.get("saved") if isinstance(d, dict) else "—"))
            self.refresh()

        def fail(e):
            self.busy(False)
            self.toast("存档失败：%s（需要首领权限）" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _delete(self):
        if not self._rows and not self.lbl_note.cget("text").startswith("已存档"):
            self.toast("当天没有存档", "info")
            return
        aid = 0
        try:
            aid = int((self.api.current_alliance() or {}).get("id") or 0)
        except Exception:
            aid = 0
        if not aid:
            self.toast("未绑定同盟", "err")
            return
        api = self.api
        params = {"date": self.v_date.get().strip(),
                  "coord": self.v_coord.get().strip()}
        self.busy(True)

        def work():
            return api.delete("/alliances/%d/siege-daily" % aid, **params)

        def done(_):
            self.busy(False)
            self.toast("已删除存档")
            self.refresh()

        def fail(e):
            self.busy(False)
            self.toast("删除失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)
