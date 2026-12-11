# -*- coding: utf-8 -*-
"""考勤统计：攻城考勤（主力/拆迁）、出勤名单、非名单参战、导出。"""

import csv
import os
import tkinter as tk

from tkinter import ttk, filedialog

from .. import theme as T
from .. import widgets as W
from .. import grouping as G


class AttendancePage(W.Page):
    title = "考勤统计"
    subtitle = "攻城守军口径 · 自动排除玩家交战"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        # ---- 筛选 ----
        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)

        tk.Label(inner, text="同盟", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_al = tk.StringVar()
        self.cb_al = W.combo(inner, [], width=14, textvariable=self.var_al)
        self.cb_al.pack(side="left", padx=(6, 12))

        tk.Label(inner, text="目标", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_place = tk.StringVar(value="全部目标")
        self.cb_place = W.combo(inner, ["全部目标"], width=14,
                                textvariable=self.var_place)
        self.cb_place.pack(side="left", padx=(6, 12))

        tk.Label(inner, text="从", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.e_from = ttk.Entry(inner, width=11, font=T.F_SMALL)
        self.e_from.pack(side="left", padx=(5, 8))

        tk.Label(inner, text="到", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.e_to = ttk.Entry(inner, width=11, font=T.F_SMALL)
        self.e_to.pack(side="left", padx=(5, 12))

        W.primary_button(inner, text="查询",
                   command=self.refresh).pack(side="right")
        ttk.Button(inner, text="导出 CSV", command=self._export).pack(side="right", padx=(0, 8))

        # ---- 分组筛选（游戏分组 + 网页自定义分组，可多选） ----
        grow = tk.Frame(bar, bg=T.CARD)
        grow.pack(fill="x", padx=14, pady=(0, 10))
        self.gf = W.GroupFilter(grow, height=3, width=24)
        self.gf.pack(side="left", fill="both", expand=True)
        self.lbl_groups = tk.Label(grow, text="", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, anchor="w", width=30)
        self.lbl_groups.pack(side="left", padx=(10, 0))

        # ---- 汇总 ----
        stats = tk.Frame(outer, bg=T.BG)
        stats.pack(fill="x", pady=(10, 0))
        self.c_roster = W.StatCard(stats, "名单人数", "—", "人")
        self.c_present = W.StatCard(stats, "出勤", "—", "人")
        self.c_absent = W.StatCard(stats, "缺席", "—", "人", T.WARN)
        self.c_main = W.StatCard(stats, "主力次数", "—", "", T.BRAND)
        self.c_demo = W.StatCard(stats, "拆迁次数", "—", "", T.GOLD)
        self.c_report = W.StatCard(stats, "战报总数", "—", "条", T.CYAN)
        for i, c in enumerate((self.c_roster, self.c_present, self.c_absent,
                               self.c_main, self.c_demo, self.c_report)):
            c.pack(side="left", fill="x", expand=True,
                   padx=(0, 8) if i < 5 else 0)

        # ---- 提示 ----
        self.lbl_hint = tk.Label(outer, text="", bg=T.BG, fg=T.INK3,
                                 font=T.F_TINY, anchor="w", justify="left")
        self.lbl_hint.pack(fill="x", pady=(8, 0))

        # ---- 双表 ----
        panes = tk.Frame(outer, bg=T.BG)
        panes.pack(fill="both", expand=True, pady=(8, 0))

        left = tk.Frame(panes, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)
        h1 = W.section(left, "名单内考勤", "按主力+拆迁合计排序")
        self.lbl_cnt1 = tk.Label(h1, text="", bg=T.CARD, fg=T.INK3, font=T.F_TINY)
        self.lbl_cnt1.pack(side="right")

        self.tbl = W.DataTable(left, [
            ("name", "成员", 112, "w"),
            ("group", "分组", 72, "w"),
            ("main", "主力", 50, "e"),
            ("demolish", "拆迁", 50, "e"),
            ("total", "合计", 50, "e"),
            ("wins", "胜", 44, "e"),
            ("kills", "击杀", 76, "e"),
            ("lastTime", "最近参战", 132, "w"),
            ("present", "出勤", 48, "center"),
        ], height=15, on_double=self._show_records)
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        right = tk.Frame(panes, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE, width=330)
        right.pack(side="left", fill="both", padx=(12, 0))
        right.pack_propagate(False)
        h2 = W.section(right, "非名单参战", "不在名单但打了目标的人")
        self.lbl_cnt2 = tk.Label(h2, text="", bg=T.CARD, fg=T.INK3, font=T.F_TINY)
        self.lbl_cnt2.pack(side="right")

        self.tbl_out = W.DataTable(right, [
            ("name", "成员", 108, "w"),
            ("main", "主力", 50, "e"),
            ("wins", "胜", 44, "e"),
            ("kills", "击杀", 76, "e"),
        ], height=15)
        self.tbl_out.pack(fill="both", expand=True, padx=12, pady=(0, 12))

        self._data = {}
        self._targets = []
        self._al_id = None

    # ---------------- 数据 ----------------
    def on_show(self):
        if not self.loaded:
            self.refresh()

    def refresh(self):
        if not self.app.require_login():
            return
        self.busy(True)
        api = self.api
        place = self.var_place.get()
        if place == "全部目标":
            place = ""
        dt_from = self.e_from.get().strip()
        dt_to = self.e_to.get().strip()
        al_name = self.var_al.get()
        groups = self.gf.value() if hasattr(self, "gf") else ""

        def work():
            out = {"alliances": [], "data": {}, "err": None}
            try:
                out["alliances"] = api.alliances()
            except Exception as e:
                out["err"] = getattr(e, "message", str(e))
                return out
            al = None
            for a in out["alliances"]:
                if a.get("name") == al_name:
                    al = a
                    break
            if al is None and out["alliances"]:
                al = out["alliances"][0]
            if al:
                out["al"] = al
                try:
                    # 刷新该同盟的分组选项（游戏分组 + 网页自定义分组）
                    try:
                        out["opts"] = G.load(api, al["id"], force=True)
                    except Exception:
                        out["opts"] = None
                    out["data"] = api.siege_attendance(al["id"], place=place,
                                                       dt_from=dt_from, dt_to=dt_to,
                                                       groups=groups)
                except Exception as e:
                    out["err"] = getattr(e, "message", str(e))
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
            self._data = out.get("data") or {}
            self._fill()

        def fail(e):
            self.busy(False)
            self.toast("查询失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _fill(self):
        d = self._data
        s = d.get("summary") or {}
        self.c_roster.set(s.get("roster") or 0, "人")
        self.c_present.set(s.get("present") or 0, "人")
        self.c_absent.set(s.get("absent") or 0, "人")
        self.c_main.set(s.get("main") or 0, "")
        self.c_demo.set(s.get("demolish") or 0, "")
        self.c_report.set(s.get("reports") or 0, "条")

        hint = d.get("hint") or ""
        if d.get("from") or d.get("to"):
            hint += "　时间范围：%s ~ %s" % (d.get("from") or "不限", d.get("to") or "不限")
        self.lbl_hint.configure(text=hint)

        targets = d.get("targets") or []
        self._targets = targets
        names = ["全部目标"] + [t.get("place", "") for t in targets if t.get("place")]
        cur = self.var_place.get()
        self.cb_place.configure(values=names)
        if cur not in names:
            self.var_place.set("全部目标")

        members = []
        for m in d.get("members") or []:
            r = dict(m)
            r["present"] = "✓" if m.get("present") else "×"
            r["_present"] = bool(m.get("present"))
            members.append(r)
        members.sort(key=lambda r: (-(r.get("main") or 0) - (r.get("demolish") or 0)))
        self.tbl.set_rows(members)
        self.tbl.tree.tag_configure("absent", foreground=T.INK3)
        for r in members:
            if not r["_present"] and r.get("_iid"):
                self.tbl.tree.item(r["_iid"], tags=("odd", "absent"))
        self.lbl_cnt1.configure(text="%d 人" % len(members))

        outs = []
        for m in d.get("outsiders") or []:
            outs.append(dict(m))
        outs.sort(key=lambda r: -(r.get("main") or 0))
        self.tbl_out.set_rows(outs)
        self.lbl_cnt2.configure(text="%d 人" % len(outs))

    # ---------------- 明细 ----------------
    def _show_records(self, row):
        if not row:
            return
        top = tk.Toplevel(self.winfo_toplevel())
        top.title("考勤明细 · %s" % row.get("name"))
        top.configure(bg=T.CARD)
        top.geometry("620x460")
        top.transient(self.winfo_toplevel())

        W.section(top, "%s 的参战记录" % row.get("name"),
                  "主力 %s 次 · 拆迁 %s 次" % (row.get("main") or 0, row.get("demolish") or 0))
        tbl = W.DataTable(top, [
            ("time", "时间", 140, "w"),
            ("defend", "守方", 120, "w"),
            ("result", "结果", 70, "center"),
            ("location", "地点", 110, "w"),
            ("coord", "坐标", 90, "w"),
            ("kind", "类型", 66, "center"),
            ("kills", "击杀", 70, "e"),
        ], height=14)
        tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))
        recs = []
        for r in row.get("records") or []:
            rr = dict(r)
            rr["kind"] = "拆迁" if r.get("kind") == "demolish" else "主力"
            recs.append(rr)
        tbl.set_rows(recs)

    # ---------------- 导出 ----------------
    def _export(self):
        if not self.tbl.count():
            self.toast("没有可导出的数据", "err")
            return
        path = filedialog.asksaveasfilename(
            parent=self.winfo_toplevel(),
            title="导出考勤表",
            defaultextension=".csv",
            initialfile="攻城考勤_%s.csv" % (self.var_place.get() or "全部"),
            filetypes=[("CSV 表格", "*.csv"), ("所有文件", "*.*")])
        if not path:
            return
        try:
            # Excel 打开 UTF-8 CSV 需要 BOM，否则中文乱码
            with open(path, "w", newline="", encoding="utf-8-sig") as f:
                w = csv.writer(f)
                w.writerow(["成员", "分组", "职位", "主力", "拆迁", "合计",
                            "胜", "击杀", "最近参战", "出勤"])
                for r in self.tbl._rows:
                    w.writerow([r.get("name", ""), r.get("group", ""),
                                r.get("rank", ""), r.get("main", 0),
                                r.get("demolish", 0), r.get("total", 0),
                                r.get("wins", 0), r.get("kills", 0),
                                r.get("lastTime", ""),
                                "出勤" if r.get("_present") else "缺席"])
            self.toast("已导出到 %s" % os.path.basename(path), "ok")
            try:
                os.startfile(path)
            except Exception:
                pass
        except Exception as e:
            self.toast("导出失败：%s" % e, "err")
