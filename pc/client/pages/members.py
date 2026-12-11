# -*- coding: utf-8 -*-
"""同盟成员：名单、分组、战绩统计、特别关注、档案编辑。"""

import tkinter as tk

from tkinter import ttk, messagebox

from .. import theme as T
from .. import widgets as W
from .. import grouping as G


RANKS = ["君主", "盟主", "副盟主", "丞相", "司徒", "指挥", "团长", "团代表", "成员"]


def ex_text(v, battles):
    """交换比文本：0 战显示 —，分母为 0 显示 ∞·无损，≥1 绿色语义（↑）、<1 红色语义（↓）。"""
    if not battles:
        return "—"
    if v is None:
        return "∞·无损"
    try:
        f = float(v)
    except Exception:
        return "—"
    return ("%.2f ↑" % f) if f >= 1 else ("%.2f ↓" % f)


def ex_color(v, battles):
    if not battles:
        return T.INK3
    if v is None:
        return T.POS
    try:
        f = float(v)
    except Exception:
        return T.INK3
    return T.POS if f >= 1 else T.WARN


class MembersPage(W.Page):
    title = "同盟成员"
    subtitle = "名单 · 分组 · 战绩 · 特别关注"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        # ---- 顶部筛选条 ----
        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)

        tk.Label(inner, text="同盟", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_al = tk.StringVar()
        self.cb_al = W.combo(inner, [], width=16, textvariable=self.var_al)
        self.cb_al.pack(side="left", padx=(6, 14))
        self.cb_al.bind("<<ComboboxSelected>>", lambda e: self.refresh())

        tk.Label(inner, text="分组", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_group = tk.StringVar(value="全部")
        self.cb_group = W.combo(inner, ["全部"], width=12, textvariable=self.var_group)
        self.cb_group.pack(side="left", padx=(6, 14))
        self.cb_group.bind("<<ComboboxSelected>>", lambda e: self._apply())

        tk.Label(inner, text="搜索", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left", padx=(0, 6))
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=20, font=T.F_BODY)
        e.pack(side="left")
        e.bind("<KeyRelease>", lambda ev: self._apply())
        self.e_kw = e

        self.var_only_focus = tk.BooleanVar(value=False)
        ttk.Checkbutton(inner, text="只看特别关注", variable=self.var_only_focus,
                        command=self._apply).pack(side="left", padx=(10, 0))

        ttk.Button(inner, text="刷新", command=self.refresh).pack(side="right")
        W.primary_button(inner, text="新增成员",
                   command=self._add_member).pack(side="right", padx=(0, 8))

        # ---- 分组筛选（游戏分组 + 网页自定义分组，可多选） ----
        grow = tk.Frame(bar, bg=T.CARD)
        grow.pack(fill="x", padx=14, pady=(0, 10))
        self.gf = W.GroupFilter(grow, height=3, width=24)
        self.gf.pack(side="left", fill="both", expand=True)
        self.lbl_groups = tk.Label(grow, text="", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, anchor="w", width=30)
        self.lbl_groups.pack(side="left", padx=(10, 0))
        self.lbl_season = tk.Label(grow, text="", bg=T.CARD, fg=T.INK3,
                                  font=T.F_TINY, anchor="e")
        self.lbl_season.pack(side="right")

        # ---- 统计条 ----
        stats = tk.Frame(outer, bg=T.BG)
        stats.pack(fill="x", pady=(10, 0))
        self.card_total = W.StatCard(stats, "名单人数", "—", "人")
        self.card_wu = W.StatCard(stats, "周武勋合计", "—", "")
        self.card_zero = W.StatCard(stats, "周武勋为 0", "—", "人", T.WARN)
        self.card_focus = W.StatCard(stats, "特别关注", "—", "人", T.GOLD)
        for i, c in enumerate((self.card_total, self.card_wu, self.card_zero, self.card_focus)):
            c.pack(side="left", fill="x", expand=True,
                   padx=(0, 10) if i < 3 else 0)

        # ---- 表格 ----
        box = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        box.pack(fill="both", expand=True, pady=(10, 0))

        hdr = W.section(box, "成员名单", "双击查看档案 · 右键更多操作")
        self.lbl_count = tk.Label(hdr, text="", bg=T.CARD, fg=T.INK3,
                                  font=T.F_TINY)
        self.lbl_count.pack(side="right")

        self.tbl = W.DataTable(box, [
            ("name", "成员", 130, "w"),
            ("rank", "职位", 76, "center"),
            ("group", "分组", 90, "w"),
            ("weekWu", "周武勋", 90, "e"),
            ("wu", "累计武勋", 96, "e"),
            ("flipped", "翻地", 60, "e"),
            ("roadTasks", "铺路", 58, "e"),
            ("siegeCount", "攻城", 58, "e"),
            ("seasonScore", "赛季贡献", 82, "e"),
            ("seasonWinEx", "赛季胜率交换比", 96, "e"),
            ("seasonTroopEx", "赛季兵力交换比", 96, "e"),
            ("selfNote", "备注", 160, "w"),
        ], height=16, on_double=self._open_file)
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        self.menu = tk.Menu(self, tearoff=0)
        self.menu.add_command(label="查看档案", command=lambda: self._open_file(self.tbl.selected()))
        self.menu.add_separator()
        self.menu.add_command(label="加入特别关注", command=lambda: self._set_focus(True))
        self.menu.add_command(label="取消特别关注", command=lambda: self._set_focus(False))
        self.menu.add_separator()
        self.menu.add_command(label="调整职位…", command=self._change_rank)
        self.menu.add_command(label="移出名单", command=self._remove_member)
        self.tbl.tree.bind("<Button-3>", self._popup)

        self._all = []
        self._focus = set()
        self._alliances = []
        self._al_id = None
        self._season = {}
        self._season_start = ""

    # ---------------- 数据 ----------------
    def on_show(self):
        if not self.loaded:
            self.refresh()

    def refresh(self):
        if not self.app.require_login():
            return
        self.busy(True)
        api = self.api
        # work 跑在后台线程，不能读 Tk 变量，先在主线程取出来
        target = self.var_al.get()

        def work():
            out = {"alliances": [], "members": [], "focus": [], "err": None}
            try:
                out["alliances"] = api.alliances()
            except Exception as e:
                out["err"] = getattr(e, "message", str(e))
                return out
            al = None
            for a in out["alliances"]:
                if a.get("name") == target:
                    al = a
                    break
            if al is None and out["alliances"]:
                al = out["alliances"][0]
            if al:
                out["al"] = al
                try:
                    out["members"] = api.members(al["id"])
                except Exception as e:
                    out["err"] = getattr(e, "message", str(e))
                try:
                    out["focus"] = api.focus_list(al["id"])
                except Exception:
                    pass
                try:
                    out["opts"] = G.load(api, al["id"], force=True)
                except Exception:
                    pass
                # 成员档案：本赛季贡献 + 赛季交换比（无权限时静默降级）
                try:
                    mf = api.member_files(al["id"]) or {}
                    out["mf_rows"] = mf.get("rows") or []
                    out["season_start"] = mf.get("seasonStart") or ""
                except Exception:
                    pass
            return out

        def done(out):
            self.busy(False)
            self.loaded = True
            if out.get("err"):
                self.toast(out["err"], "err")
            self._alliances = out.get("alliances") or []
            names = [a.get("name", "") for a in self._alliances]
            self.cb_al.configure(values=names)
            al = out.get("al")
            if al:
                self._al_id = al["id"]
                self.var_al.set(al.get("name", ""))
            self._all = out.get("members") or []
            self._focus = set()
            for f in (out.get("focus") or []):
                nm = f.get("memberName") or f.get("name")
                if nm:
                    self._focus.add(nm)
            self._rebuild_groups()
            self._season = {}
            for sf in (out.get("mf_rows") or []):
                nm = sf.get("name")
                if nm:
                    self._season[nm] = sf
            self._season_start = out.get("season_start") or ""
            if self._season_start:
                self.lbl_season.configure(text="赛季起点 %s" % self._season_start)
            else:
                self.lbl_season.configure(text="")
            opts = out.get("opts")
            if opts:
                self.gf.set_options(opts)
                self.lbl_groups.configure(
                    text="游戏分组 %d 个 · 网页分组 %d 个"
                         % (len(opts.get("game") or []), len(opts.get("web") or [])))
            self._apply()

        def fail(e):
            self.busy(False)
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _rebuild_groups(self):
        groups = sorted(set([m.get("group") or "未分组" for m in self._all]))
        cur = self.var_group.get()
        self.cb_group.configure(values=["全部"] + groups)
        if cur not in (["全部"] + groups):
            self.var_group.set("全部")

    def _apply(self):
        kw = (self.var_kw.get() or "").strip().lower()
        grp = self.var_group.get()
        only_focus = self.var_only_focus.get()
        # 多选分组筛选：游戏分组 + 网页自定义分组
        game_sel = self.gf.game_names() if hasattr(self, "gf") else []
        web_sel = self.gf.web_names() if hasattr(self, "gf") else []

        rows = []
        for m in self._all:
            name = m.get("name") or ""
            g = m.get("group") or "未分组"
            gg = m.get("gameGroup") or ""
            wg = m.get("webGroups") or []
            if grp != "全部" and g != grp:
                continue
            if game_sel and gg not in game_sel and g not in game_sel:
                continue
            if web_sel and not any(x in web_sel for x in wg):
                continue
            if only_focus and name not in self._focus:
                continue
            if kw:
                hay = " ".join([name, g, gg, " ".join(wg), m.get("rank") or "",
                                m.get("selfNote") or "", m.get("intro") or ""]).lower()
                if kw not in hay:
                    continue
            r = dict(m)
            r["group"] = g + (("[" + "、".join(wg) + "]") if wg else "")
            r["_focus"] = name in self._focus
            r["weekWu"] = int(m.get("weekWu") or 0)
            r["wu"] = int(m.get("wu") or 0)
            r["flipped"] = int(m.get("flipped") or 0)
            r["roadTasks"] = int(m.get("roadTasks") or 0)
            r["siegeCount"] = int(m.get("siegeCount") or 0)
            # 本赛季贡献 + 赛季交换比（口径与同盟管理工具一致）
            sf = (self._season or {}).get(name) or {}
            sx = sf.get("seasonExchange") or {}
            sb = int(sx.get("battles") or 0)
            try:
                score = float(sf.get("seasonScore") or 0)
            except Exception:
                score = 0
            r["seasonScore"] = ("%.2f" % score) if score else "—"
            r["seasonWinEx"] = ex_text(sx.get("winExchange"), sb)
            r["seasonTroopEx"] = ex_text(sx.get("troopExchange"), sb)
            rows.append(r)

        rows.sort(key=lambda r: -r["weekWu"])
        self.tbl.set_rows(rows)

        total = len(rows)
        wu = sum(r["weekWu"] for r in rows)
        zero = len([r for r in rows if r["weekWu"] <= 0])
        self.card_total.set(total, "人")
        self.card_wu.set("{:,}".format(wu), "")
        self.card_zero.set(zero, "人")
        self.card_focus.set(len([r for r in rows if r["_focus"]]), "人")
        self.lbl_count.configure(text="共 %d 条 · 名单 %d 人" % (total, len(self._all)))

    # ---------------- 操作 ----------------
    def _popup(self, e):
        row = self.tbl.tree.identify_row(e.y)
        if not row:
            return
        self.tbl.tree.selection_set(row)
        try:
            self.menu.tk_popup(e.x_root, e.y_root)
        finally:
            self.menu.grab_release()

    def _set_focus(self, on):
        r = self.tbl.selected()
        if not r or not self._al_id:
            return
        name = r.get("name")
        api, aid = self.api, self._al_id

        def work():
            if on:
                return api.focus_add(aid, name)
            return api.focus_remove(aid, name)

        def done(_):
            if on:
                self._focus.add(name)
            else:
                self._focus.discard(name)
            self._apply()
            self.toast("已加入特别关注" if on else "已取消特别关注", "ok")

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _open_file(self, row):
        if not row:
            return
        MemberFile(self.winfo_toplevel(), self, row)

    def _change_rank(self):
        r = self.tbl.selected()
        if not r or not self._al_id:
            return
        top = tk.Toplevel(self.winfo_toplevel())
        top.title("调整职位")
        top.configure(bg="#ffffff")
        top.resizable(False, False)
        top.transient(self.winfo_toplevel())
        top.grab_set()
        f = tk.Frame(top, bg="#ffffff")
        f.pack(padx=22, pady=18)
        tk.Label(f, text="给「%s」设置职位" % r.get("name"), bg="#ffffff",
                 fg=T.INK, font=T.F_BODY).pack(anchor="w", pady=(0, 10))
        var = tk.StringVar(value=r.get("rank") or "成员")
        W.combo(f, RANKS, width=16, textvariable=var).pack(anchor="w")
        row = tk.Frame(f, bg="#ffffff")
        row.pack(fill="x", pady=(14, 0))

        def save():
            aid, mid = self._al_id, r.get("id")
            val = var.get()
            top.destroy()
            W.run_async(self, lambda: self.api.member_rank(aid, mid, val),
                        lambda _: (self.toast("职位已更新", "ok"), self.refresh()),
                        lambda e: self.toast(getattr(e, "message", str(e)), "err"))

        ttk.Button(row, text="取消", command=top.destroy).pack(side="right")
        W.primary_button(row, text="保存",
                   command=save).pack(side="right", padx=(0, 8))

    def _remove_member(self):
        r = self.tbl.selected()
        if not r or not self._al_id:
            return
        if not messagebox.askyesno("确认", "确定把「%s」移出同盟名单？" % r.get("name"),
                                   parent=self.winfo_toplevel()):
            return
        aid, mid = self._al_id, r.get("id")
        W.run_async(self, lambda: self.api.member_delete(aid, mid),
                    lambda _: (self.toast("已移出名单", "ok"), self.refresh()),
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _add_member(self):
        if not self._al_id:
            self.toast("请先选择同盟", "err")
            return
        top = tk.Toplevel(self.winfo_toplevel())
        top.title("新增成员")
        top.configure(bg="#ffffff")
        top.resizable(False, False)
        top.transient(self.winfo_toplevel())
        top.grab_set()

        f = tk.Frame(top, bg="#ffffff")
        f.pack(padx=24, pady=20)

        def field(label):
            tk.Label(f, text=label, bg="#ffffff", fg=T.INK2,
                     font=T.F_SMALL).pack(anchor="w", pady=(8, 2))
            e = ttk.Entry(f, width=28, font=T.F_BODY)
            e.pack(anchor="w")
            return e

        e_name = field("游戏名（必填）")
        e_group = field("分组")
        tk.Label(f, text="职位", bg="#ffffff", fg=T.INK2,
                 font=T.F_SMALL).pack(anchor="w", pady=(8, 2))
        var_rank = tk.StringVar(value="成员")
        W.combo(f, RANKS, width=26, textvariable=var_rank).pack(anchor="w")

        row = tk.Frame(f, bg="#ffffff")
        row.pack(fill="x", pady=(16, 0))

        def save():
            name = e_name.get().strip()
            if not name:
                self.toast("请填写游戏名", "err")
                return
            aid = self._al_id
            grp, rk = e_group.get().strip(), var_rank.get()
            top.destroy()
            W.run_async(self, lambda: self.api.member_add(aid, name, rk, grp),
                        lambda _: (self.toast("已添加", "ok"), self.refresh()),
                        lambda e: self.toast(getattr(e, "message", str(e)), "err"))

        ttk.Button(row, text="取消", command=top.destroy).pack(side="right")
        W.primary_button(row, text="添加",
                   command=save).pack(side="right", padx=(0, 8))
        e_name.focus_set()


class MemberFile(tk.Toplevel):
    """成员档案弹窗：战绩概览 + 备注/档案编辑。"""

    def __init__(self, parent, page, row):
        tk.Toplevel.__init__(self, parent)
        self.page = page
        self.row = row
        self.title("成员档案 · %s" % row.get("name"))
        self.configure(bg="#ffffff")
        self.geometry("560x700")
        self.transient(parent)
        self.grab_set()

        pad = tk.Frame(self, bg="#ffffff")
        pad.pack(fill="both", expand=True, padx=22, pady=18)

        # 头部
        head = tk.Frame(pad, bg="#ffffff")
        head.pack(fill="x")
        av = tk.Canvas(head, width=46, height=46, bg="#ffffff",
                       highlightthickness=0, bd=0)
        av.pack(side="left")
        av.create_oval(1, 1, 45, 45, fill=T.BRAND_L, outline=T.BRAND_L2)
        nm = row.get("name") or "?"
        av.create_text(23, 23, text=nm[:1], fill=T.BRAND_D,
                       font=(T.FONT, 15, "bold"))
        tx = tk.Frame(head, bg="#ffffff")
        tx.pack(side="left", padx=12)
        tk.Label(tx, text=nm, bg="#ffffff", fg=T.INK,
                 font=(T.FONT, 13, "bold")).pack(anchor="w")
        tk.Label(tx, text="%s · %s" % (row.get("rank") or "成员",
                                       row.get("group") or "未分组"),
                 bg="#ffffff", fg=T.INK2, font=T.F_SMALL).pack(anchor="w", pady=(2, 0))

        # 数字
        nums = tk.Frame(pad, bg=T.BG, highlightthickness=1,
                        highlightbackground=T.LINE)
        nums.pack(fill="x", pady=(14, 0))
        grid = tk.Frame(nums, bg=T.BG)
        grid.pack(fill="x", padx=12, pady=10)
        items = [("周武勋", row.get("weekWu")), ("累计武勋", row.get("wu")),
                 ("翻地", row.get("flipped")), ("铺路", row.get("roadTasks")),
                 ("攻城", row.get("siegeCount"))]
        for i, (k, v) in enumerate(items):
            cell = tk.Frame(grid, bg=T.BG)
            cell.grid(row=0, column=i, sticky="nsew")
            grid.grid_columnconfigure(i, weight=1)
            tk.Label(cell, text=str(v or 0), bg=T.BG, fg=T.INK,
                     font=(T.FONT, 12, "bold")).pack()
            tk.Label(cell, text=k, bg=T.BG, fg=T.INK3,
                     font=T.F_TINY).pack()

        # 本赛季：贡献 + 胜率/兵力交换比（口径与同盟管理工具、网页端一致）
        season = tk.Frame(pad, bg=T.BRAND_L, highlightthickness=1,
                          highlightbackground=T.BRAND_L2)
        season.pack(fill="x", pady=(10, 0))
        sgrid = tk.Frame(season, bg=T.BRAND_L)
        sgrid.pack(fill="x", padx=12, pady=10)
        sx = (page._season or {}).get(row.get("name") or "") or {}
        sex = sx.get("seasonExchange") or {}
        sb = int(sex.get("battles") or 0)
        try:
            score = float(sx.get("seasonScore") or 0)
        except Exception:
            score = 0
        sitems = [
            ("本赛季贡献", ("%.2f" % score) if score else "—", T.INK),
            ("本赛季武勋", "{:,}".format(int(sx.get("seasonWu") or 0)), T.INK),
            ("赛季胜率交换比", ex_text(sex.get("winExchange"), sb),
             ex_color(sex.get("winExchange"), sb)),
            ("赛季兵力交换比", ex_text(sex.get("troopExchange"), sb),
             ex_color(sex.get("troopExchange"), sb)),
        ]
        for i, (k, v, color) in enumerate(sitems):
            cell = tk.Frame(sgrid, bg=T.BRAND_L)
            cell.grid(row=0, column=i, sticky="nsew")
            sgrid.grid_columnconfigure(i, weight=1)
            tk.Label(cell, text=str(v), bg=T.BRAND_L, fg=color,
                     font=(T.FONT, 12, "bold")).pack()
            tk.Label(cell, text=k, bg=T.BRAND_L, fg=T.INK2,
                     font=T.F_TINY).pack()
        tk.Label(season, text="赛季交战 %d 场（%d 胜 %d 负）· 交换比 = 敌方损失 ÷ 我方损失；胜率交换比 = 胜场 ÷ 负场"
                 % (sb, int(sex.get("win") or 0), int(sex.get("lose") or 0)),
                 bg=T.BRAND_L, fg=T.INK3, font=T.F_TINY,
                 anchor="w").pack(fill="x", padx=12, pady=(0, 8))

        # 编辑区
        tk.Label(pad, text="成员自述 / 简介", bg="#ffffff", fg=T.INK2,
                 font=T.F_SMALL).pack(anchor="w", pady=(16, 4))
        self.t_intro = tk.Text(pad, height=5, wrap="word", bd=1, relief="solid",
                               bg=T.CARD, fg=T.INK, font=T.F_BODY,
                               highlightthickness=0, padx=8, pady=6)
        self.t_intro.pack(fill="x")
        self.t_intro.insert("1.0", row.get("intro") or "")

        tk.Label(pad, text="管理备注（仅管理可见）", bg="#ffffff", fg=T.INK2,
                 font=T.F_SMALL).pack(anchor="w", pady=(12, 4))
        self.t_note = tk.Text(pad, height=3, wrap="word", bd=1, relief="solid",
                              bg=T.CARD, fg=T.INK, font=T.F_BODY,
                              highlightthickness=0, padx=8, pady=6)
        self.t_note.pack(fill="x")
        self.t_note.insert("1.0", row.get("selfNote") or "")

        act = tk.Frame(pad, bg="#ffffff")
        act.pack(fill="x", pady=(16, 0))
        ttk.Button(act, text="关闭", command=self.destroy).pack(side="right")
        W.primary_button(act, text="保存档案",
                   command=self._save).pack(side="right", padx=(0, 8))

    def _save(self):
        page = self.page
        aid = page._al_id
        name = self.row.get("name")
        payload = {
            "intro": self.t_intro.get("1.0", "end").strip(),
            "selfNote": self.t_note.get("1.0", "end").strip(),
        }
        W.run_async(self, lambda: page.api.member_file_save(aid, name, payload),
                    lambda _: (page.toast("档案已保存", "ok"), page.refresh(),
                               self.destroy()),
                    lambda e: page.toast(getattr(e, "message", str(e)), "err"))
