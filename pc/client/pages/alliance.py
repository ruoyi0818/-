# -*- coding: utf-8 -*-
"""同盟管理：贡献排行 / 数据可见权限 / 入盟审批 / 组织合并 / 组织架构。

对应网页端「同盟管理工具」里的几块：
  GET  PUT  /api/platform/alliances/:id/contribution
  GET  PUT  /api/platform/alliances/:id/visibility
  GET  POST /api/platform/alliances/:id/applications[/:appId]
  GET  POST DELETE /api/platform/alliances/:id/merge[/:subId]
  GET       /api/platform/org/status
"""

import tkinter as tk

from tkinter import ttk, messagebox

from .. import theme as T
from .. import widgets as W
from .. import grouping as G


VIS_KEYS = [("battle", "战报数据"), ("member", "成员数据"), ("road", "铺路上报"),
            ("forum", "论坛内容"), ("feedback", "反馈内容"), ("sandbox", "战场沙盘")]
VIS_LEVELS = [("alliance", "全组成员"), ("admin", "仅管理层"), ("self", "仅本人")]
VIS_LABEL = dict(VIS_LEVELS)


def _num(v, dflt=0):
    try:
        return float(v)
    except Exception:
        return dflt


class GroupMembersDialog(tk.Toplevel):
    """编辑网页自定义分组的成员名单（整组覆盖）。"""

    def __init__(self, parent, page, gid, gname):
        tk.Toplevel.__init__(self, parent)
        self.page = page
        self.gid = gid
        self.gname = gname
        self.changed = False
        self.title("编辑分组 · %s" % gname)
        self.configure(bg=T.BG)
        self.geometry("560x520")
        self.transient(parent)

        pad = tk.Frame(self, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=16, pady=14)

        head = tk.Frame(pad, bg=T.BG)
        head.pack(fill="x")
        tk.Label(head, text="分组「%s」成员" % gname, bg=T.BG, fg=T.INK,
                 font=(T.FONT, 12, "bold"), anchor="w").pack(side="left")
        tk.Label(head, text="勾选后保存即整组覆盖", bg=T.BG, fg=T.INK3,
                 font=T.F_TINY, anchor="e").pack(side="right")

        card = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, pady=(10, 0))
        self.lst = tk.Listbox(card, selectmode="extended", exportselection=False,
                              font=T.F_BODY, bg="#ffffff", fg=T.INK, bd=0,
                              relief="flat", activestyle="none",
                              highlightthickness=0, selectbackground=T.BRAND_L,
                              selectforeground=T.BRAND_D)
        self.lst.pack(fill="both", expand=True, padx=12, pady=12)
        self._names = []

        ops = tk.Frame(pad, bg=T.BG)
        ops.pack(fill="x", pady=(10, 0))
        ttk.Button(ops, text="取消", command=self.destroy).pack(side="right")
        W.primary_button(ops, "保存名单", self._save).pack(side="right", padx=(0, 8))
        self.lbl = tk.Label(ops, text="", bg=T.BG, fg=T.INK3, font=T.F_TINY,
                            anchor="w")
        self.lbl.pack(side="left")

        self._load()

    def _load(self):
        api, aid = self.page.api, self.page._aid

        def work():
            roster = api.roster(aid) or {"members": []}
            groups = api.web_groups(aid) or []
            cur = []
            for g in groups:
                if int(g.get("id") or 0) == int(self.gid):
                    cur = g.get("members") or []
                    break
            return roster.get("members") or [], cur

        def done(out):
            members, cur = out
            self.lst.delete(0, "end")
            self._names = []
            for m in members:
                nm = str(m.get("name") or "")
                if not nm:
                    continue
                tags = []
                if m.get("game"):
                    tags.append(str(m.get("game")))
                wg = m.get("webGroups") or []
                if wg:
                    tags.append("/".join(wg))
                label = "%s%s" % (nm, ("（%s）" % " ".join(tags)) if tags else "")
                self.lst.insert("end", label)
                self._names.append(nm)
                if nm in cur:
                    self.lst.selection_set(len(self._names) - 1)
            self.lbl.configure(text="共 %d 人 · 已选 %d 人"
                               % (len(self._names), len(self.lst.curselection())))

        def fail(e):
            self.lbl.configure(text="载入失败：%s" % getattr(e, "message", e))

        W.run_async(self, work, done, fail)

    def _save(self):
        picked = []
        for i in self.lst.selection():
            if 0 <= i < len(self._names):
                picked.append(self._names[i])
        api, aid = self.page.api, self.page._aid

        def work():
            return api.web_group_members_set(aid, self.gid, picked)

        def done(_):
            self.changed = True
            self.destroy()

        def fail(e):
            self.lbl.configure(text=getattr(e, "message", str(e)))

        W.run_async(self, work, done, fail)


class AlliancePage(W.Page):
    title = "同盟管理"
    subtitle = "贡献排行 · 可见权限 · 入盟审批 · 组织合并 · 架构"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        self.nb = ttk.Notebook(wrap)
        self.nb.pack(fill="both", expand=True)

        self.tab_contrib = tk.Frame(self.nb, bg=T.BG)
        self.tab_vis = tk.Frame(self.nb, bg=T.BG)
        self.tab_apps = tk.Frame(self.nb, bg=T.BG)
        self.tab_merge = tk.Frame(self.nb, bg=T.BG)
        self.tab_org = tk.Frame(self.nb, bg=T.BG)
        self.tab_ex = tk.Frame(self.nb, bg=T.BG)
        self.tab_groups = tk.Frame(self.nb, bg=T.BG)
        self.tab_season = tk.Frame(self.nb, bg=T.BG)

        self.nb.add(self.tab_contrib, text="  贡献排行  ")
        self.nb.add(self.tab_vis, text="  可见权限  ")
        self.nb.add(self.tab_apps, text="  入盟审批  ")
        self.nb.add(self.tab_merge, text="  组织合并  ")
        self.nb.add(self.tab_org, text="  组织架构  ")
        self.nb.add(self.tab_ex, text="  交换比  ")
        self.nb.add(self.tab_groups, text="  自定义分组  ")
        self.nb.add(self.tab_season, text="  赛季设置  ")

        self._build_contrib()
        self._build_vis()
        self._build_apps()
        self._build_merge()
        self._build_org()
        self._build_ex()
        self._build_groups()
        self._build_season()

        self._aid = None
        self._org = {}
        self._apps = {}
        self._loaded_tabs = set()
        self.nb.bind("<<NotebookTabChanged>>", self._on_tab)

    # ================= 贡献排行 =================
    def _build_contrib(self):
        card = tk.Frame(self.tab_contrib, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, pady=(10, 0))

        def _ops(row):
            W.primary_button(row, "保存计分口径", self._save_contrib).pack(side="right")
            tk.Label(row, text="翻地分值", bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY).pack(side="left", padx=(10, 4))
            self.e_flip = ttk.Entry(row, width=7, font=T.F_BODY)
            self.e_flip.pack(side="left")
            tk.Label(row, text="武勋系数", bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY).pack(side="left", padx=(10, 4))
            self.e_wu = ttk.Entry(row, width=7, font=T.F_BODY)
            self.e_wu.pack(side="left")

        W.section(card, "贡献排行", "得分 = 翻地×分值 + 武勋/10000×系数", right=_ops)

        # 分组筛选（游戏分组 + 网页自定义分组）
        grow = tk.Frame(card, bg=T.CARD)
        grow.pack(fill="x", padx=14, pady=(0, 6))
        self.gf_contrib = W.GroupFilter(grow, height=3, width=24)
        self.gf_contrib.pack(side="left", fill="both", expand=True)
        self.lbl_g_contrib = tk.Label(grow, text="", bg=T.CARD, fg=T.INK3,
                                      font=T.F_TINY, anchor="w", width=30)
        self.lbl_g_contrib.pack(side="left", padx=(10, 0))

        self.tbl_contrib = W.DataTable(card, [
            ("idx", "#", 46, "center"),
            ("name", "成员", 140, "w"),
            ("rank", "职位", 90, "w"),
            ("group", "分组", 90, "w"),
            ("flipped", "翻地", 70, "center"),
            ("wu", "武勋", 100, "w"),
            ("roadTasks", "铺路", 70, "center"),
            ("siegeCount", "攻城", 70, "center"),
            ("score", "贡献分", 90, "w"),
        ], height=16)
        self.tbl_contrib.pack(fill="both", expand=True, padx=14, pady=(0, 12))

    def _load_contrib(self):
        api, aid = self.api, self._aid
        groups = self.gf_contrib.value() if hasattr(self, "gf_contrib") else ""

        def work():
            return api.contribution(aid, groups=groups)

        def done(d):
            self.busy(False)
            cfg = (d or {}).get("config") or {}
            self.e_flip.delete(0, "end")
            self.e_wu.delete(0, "end")
            self.e_flip.insert(0, str(cfg.get("flipScore", 0.15)))
            self.e_wu.insert(0, str(cfg.get("wuScore", 1)))
            rows = []
            for i, m in enumerate((d or {}).get("members") or []):
                rows.append({
                    "idx": i + 1,
                    "name": m.get("name") or "",
                    "rank": m.get("rank") or "",
                    "group": m.get("group") or "",
                    "flipped": m.get("flipped") or 0,
                    "wu": "{:,}".format(int(_num(m.get("wu")))),
                    "roadTasks": m.get("roadTasks") or 0,
                    "siegeCount": m.get("siegeCount") or 0,
                    "score": m.get("score") or 0,
                })
            self.tbl_contrib.set_rows(rows)

        def fail(e):
            self.busy(False)
            self.toast("贡献数据加载失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _save_contrib(self):
        if not self._aid:
            return
        try:
            flip = float(self.e_flip.get().strip())
            wu = float(self.e_wu.get().strip())
        except Exception:
            self.toast("计分口径要填数字", "err")
            return
        api, aid = self.api, self._aid

        def work():
            return api.contribution_save(aid, flip, wu)

        def done(_):
            self.toast("计分口径已保存", "ok")
            self._load_contrib()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    # ================= 可见权限 =================
    def _build_vis(self):
        card = tk.Frame(self.tab_vis, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, pady=(10, 0))

        def _ops(row):
            W.primary_button(row, "保存权限", self._save_vis).pack(side="right")

        W.section(card, "数据可见权限", "仅管理层可见的数据不会对普通成员展示", right=_ops)

        body = tk.Frame(card, bg=T.CARD)
        body.pack(fill="x", padx=14, pady=(0, 6))
        self.vis_vars = {}
        for i, (key, label) in enumerate(VIS_KEYS):
            cell = tk.Frame(body, bg=T.CARD)
            cell.grid(row=i // 2, column=i % 2, sticky="ew",
                      padx=(0, 16), pady=(0, 10))
            tk.Label(cell, text=label, bg=T.CARD, fg=T.INK2, width=10,
                     anchor="w", font=T.F_SMALL).pack(side="left")
            var = tk.StringVar(value="全组成员")
            self.vis_vars[key] = var
            ttk.Combobox(cell, values=[x[1] for x in VIS_LEVELS], width=12,
                         state="readonly", textvariable=var,
                         font=T.F_BODY).pack(side="left")
        body.grid_columnconfigure(0, weight=1)
        body.grid_columnconfigure(1, weight=1)

        self.lbl_vis_tip = tk.Label(
            card, text="由君主 / 盟主 / 副盟主 / 司徒 / 丞相设置；团长可设置本团。",
            bg=T.CARD, fg=T.INK3, font=T.F_TINY, anchor="w", wraplength=640,
            justify="left")
        self.lbl_vis_tip.pack(fill="x", padx=14, pady=(6, 14))

    def _load_vis(self):
        api, aid = self.api, self._aid

        def work():
            return api.visibility(aid)

        def done(d):
            self.busy(False)
            for key, _label in VIS_KEYS:
                lv = (d or {}).get(key) or "alliance"
                self.vis_vars[key].set(VIS_LABEL.get(lv, "全组成员"))

        def fail(e):
            self.busy(False)
            msg = getattr(e, "message", str(e))
            self.lbl_vis_tip.configure(text="读取失败：%s（需要指挥及以上权限）" % msg,
                                       fg=T.WARN)

        W.run_async(self, work, done, fail)

    def _save_vis(self):
        if not self._aid:
            return
        rev = dict((v, k) for k, v in VIS_LEVELS)
        body = {}
        for key, _label in VIS_KEYS:
            body[key] = rev.get(self.vis_vars[key].get(), "alliance")
        api, aid = self.api, self._aid

        def work():
            return api.visibility_save(aid, body)

        def done(_):
            self.toast("可见权限已保存", "ok")

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    # ================= 入盟审批 =================
    def _build_apps(self):
        card = tk.Frame(self.tab_apps, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, pady=(10, 0))

        def _ops(row):
            self.btn_reject = W.btn(row, "拒绝", lambda: self._review(False), danger=True)
            self.btn_reject.pack(side="right")
            self.btn_approve = W.primary_button(row, "通过", lambda: self._review(True))
            self.btn_approve.pack(side="right", padx=(0, 8))
            self.v_app_status = tk.StringVar(value="待审批")
            cb = ttk.Combobox(row, values=["待审批", "全部", "已通过", "已拒绝"], width=9,
                              state="readonly", textvariable=self.v_app_status,
                              font=T.F_BODY)
            cb.pack(side="right", padx=(0, 10))
            cb.bind("<<ComboboxSelected>>", lambda e: self._load_apps())

        W.section(card, "入盟申请", "需要首领权限", right=_ops)

        self.tbl_apps = W.DataTable(card, [
            ("created_at", "提交时间", 132, "w"),
            ("nick", "网站名称", 110, "w"),
            ("gameName", "游戏名称", 110, "w"),
            ("gameId", "游戏ID", 100, "w"),
            ("allianceName", "申请组织", 120, "w"),
            ("ocrOk", "识图", 52, "center"),
            ("status", "状态", 70, "center"),
        ], height=14)
        self.tbl_apps.pack(fill="both", expand=True, padx=14, pady=(0, 6))

        self.txt_ocr = tk.Text(card, height=5, wrap="word", bd=0, relief="flat",
                               bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                               padx=10, pady=6, state="disabled")
        self.txt_ocr.pack(fill="x", padx=14, pady=(0, 12))

    def _load_apps(self):
        if not self._aid:
            return
        api, aid = self.api, self._aid
        sel = self.v_app_status.get()
        status = {"待审批": "pending", "全部": "all",
                  "已通过": "approved", "已拒绝": "rejected"}.get(sel, "pending")
        self.busy(True)

        def work():
            return api.applications(aid, status)

        def done(rows):
            self.busy(False)
            view = []
            self._apps = {}
            for r in rows or []:
                self._apps[r.get("id")] = r
                view.append({
                    "id": r.get("id"),
                    "created_at": r.get("createdAt") or "",
                    "nick": ((r.get("user") or {}).get("nickname")
                             or (r.get("user") or {}).get("username") or "—"),
                    "gameName": r.get("gameName") or "—",
                    "gameId": r.get("gameId") or "—",
                    "allianceName": r.get("allianceName") or "",
                    "ocrOk": "✓" if r.get("ocrOk") else "—",
                    "status": {"pending": "待审批", "approved": "已通过",
                               "rejected": "已拒绝"}.get(r.get("status"), r.get("status") or ""),
                })
            self.tbl_apps.set_rows(view)
            self._show_ocr(None)

        def fail(e):
            self.busy(False)
            self.tbl_apps.clear()
            self.txt_ocr.configure(state="normal")
            self.txt_ocr.delete("1.0", "end")
            self.txt_ocr.insert("1.0", "读取失败：%s" % getattr(e, "message", str(e)))
            self.txt_ocr.configure(state="disabled")

        self.tbl_apps.on_select = lambda r: self._show_ocr(r)
        W.run_async(self, work, done, fail)

    def _show_ocr(self, row):
        self.txt_ocr.configure(state="normal")
        self.txt_ocr.delete("1.0", "end")
        if row:
            raw = (self._apps or {}).get(row.get("id")) or {}
            lines = raw.get("ocrLines") or []
            head = []
            u = raw.get("user") or {}
            if u:
                head.append("网站名称：%s（账号 %s）" % (u.get("nickname") or "—", u.get("username") or "—"))
            if raw.get("gameName"):
                head.append("游戏名称：%s　游戏ID：%s" % (raw.get("gameName"), raw.get("gameId") or "—"))
            head.append("内政截图：%s" % (raw.get("screenshot") or "未上传（凭同盟号申请允许不传）"))
            head.append("识别文本：" + (lines[0] if lines else "无"))
            self.txt_ocr.insert("1.0", "\n".join(head) + ("\n" + " / ".join(str(x) for x in lines[1:]) if len(lines) > 1 else ""))
        else:
            self.txt_ocr.insert("1.0", "选中一条申请，可查看网站名称 / 游戏名称 / 内政截图路径 / 识别文本")
        self.txt_ocr.configure(state="disabled")

    def _review(self, approve):
        r = self.tbl_apps.selected()
        if not r:
            self.toast("请先选中一条申请", "err")
            return
        if r.get("status") != "待审批":
            self.toast("该申请已经处理过了", "err")
            return
        if not messagebox.askyesno("入盟审批",
                                   "确定%s「%s」的入盟申请？" % ("通过" if approve else "拒绝",
                                                        r.get("gameName") or "该玩家"),
                                   parent=self.winfo_toplevel()):
            return
        api, aid = self.api, self._aid
        app_id = r.get("id")

        def work():
            return api.application_review(aid, app_id, approve)

        def done(_):
            self.toast("已%s" % ("通过" if approve else "拒绝"), "ok")
            self._load_apps()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    # ================= 组织合并 =================
    def _build_merge(self):
        card = tk.Frame(self.tab_merge, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, pady=(10, 0))

        def _ops(row):
            W.primary_button(row, "并入本盟", self._do_merge).pack(side="right")
            self.btn_merge_del = W.btn(row, "解除并入", self._undo_merge, danger=True)
            self.btn_merge_del.pack(side="right", padx=(0, 8))

        W.section(card, "组织合并", "盟+盟同步扩充上限，团并入盟不改变上限", right=_ops)

        info = tk.Frame(card, bg=T.CARD)
        info.pack(fill="x", padx=14, pady=(0, 8))
        self.lbl_merge = tk.Label(info, text="", bg=T.CARD, fg=T.INK2,
                                  font=T.F_SMALL, anchor="w", justify="left",
                                  wraplength=760)
        self.lbl_merge.pack(fill="x")

        cols = tk.Frame(card, bg=T.CARD)
        cols.pack(fill="both", expand=True, padx=14, pady=(0, 6))
        cols.grid_columnconfigure(0, weight=1)
        cols.grid_columnconfigure(1, weight=1)
        cols.grid_rowconfigure(0, weight=1)

        left = tk.Frame(cols, bg=T.CARD)
        left.grid(row=0, column=0, sticky="nsew", padx=(0, 8))
        tk.Label(left, text="已并入的组织", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL, anchor="w").pack(fill="x", pady=(0, 4))
        self.tbl_merged = W.DataTable(left, [
            ("subName", "组织", 150, "w"),
            ("orgLabel", "类型", 80, "w"),
            ("memberCount", "人数", 56, "center"),
            ("mode", "方式", 70, "center"),
        ], height=9, sortable=False)
        self.tbl_merged.pack(fill="both", expand=True)

        right = tk.Frame(cols, bg=T.CARD)
        right.grid(row=0, column=1, sticky="nsew", padx=(8, 0))
        tk.Label(right, text="可并入的组织（选中后点右上「并入本盟」）",
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(fill="x", pady=(0, 4))
        self.tbl_cand = W.DataTable(right, [
            ("name", "组织", 150, "w"),
            ("orgLabel", "类型", 80, "w"),
            ("memberCount", "人数", 56, "center"),
            ("capacity", "上限", 56, "center"),
        ], height=9, sortable=False)
        self.tbl_cand.pack(fill="both", expand=True)

        self.lbl_merge_hint = tk.Label(
            card, text="", bg=T.CARD, fg=T.INK3, font=T.F_TINY,
            anchor="w", justify="left", wraplength=760)
        self.lbl_merge_hint.pack(fill="x", padx=14, pady=(4, 12))

    def _load_merge(self):
        if not self._aid:
            return
        api, aid = self.api, self._aid
        self.busy(True)

        def work():
            info = api.merge_info(aid)
            orgs = api.alliances() or []
            return {"info": info, "orgs": orgs}

        def done(r):
            self.busy(False)
            info = r.get("info") or {}
            org = info.get("org") or {}
            self.lbl_merge.configure(text="　".join([x for x in [
                "当前组织：%s" % (org.get("name") or "—"),
                "类型：%s" % (org.get("orgLabel") or "—"),
                "人数：%s / %s" % (info.get("memberCount") or 0,
                                 info.get("capacity") or 0),
            ] if x]))

            merged = info.get("merges") or []
            self.tbl_merged.set_rows([{
                "id": m.get("id"),
                "subName": m.get("subName") or "",
                "orgLabel": m.get("orgLabel") or "",
                "memberCount": m.get("memberCount") or 0,
                "mode": "并入" if (m.get("mode") or "merge") == "merge" else "加入",
            } for m in merged])

            sub_ids = set([int(m.get("id") or 0) for m in merged])
            cand = []
            for a in (r.get("orgs") or []):
                if int(a.get("id") or 0) == int(self._aid):
                    continue
                if int(a.get("id") or 0) in sub_ids:
                    continue
                if a.get("parentId"):
                    continue
                cand.append({
                    "id": a.get("id"),
                    "name": a.get("name") or "",
                    "orgLabel": a.get("orgLabel") or "",
                    "memberCount": a.get("memberCount") or 0,
                    "capacity": a.get("capacity") or 0,
                })
            self.tbl_cand.set_rows(cand)

            bits = []
            parent = info.get("parent")
            if parent:
                bits.append("已并入「%s」（%s）" % (parent.get("name"),
                                                 parent.get("orgLabel") or "组织"))
            for inv in (info.get("invites") or []):
                bits.append("待处理邀请：%s" % (inv.get("mainName") or ""))
            if not bits:
                bits.append("尚无合并关系。选中右侧组织后点「并入本盟」即可。")
            self.lbl_merge_hint.configure(text="　".join(bits))

        def fail(e):
            self.busy(False)
            self.lbl_merge_hint.configure(
                text="读取失败：%s（需要本组织成员权限）" % getattr(e, "message", str(e)),
                fg=T.WARN)

        W.run_async(self, work, done, fail)

    def _do_merge(self):
        r = self.tbl_cand.selected()
        if not r:
            self.toast("请在右侧选中一个要并入的组织", "err")
            return
        if not messagebox.askyesno(
                "并入组织",
                "确定把「%s」并入本组织？\n并入后该组织成员会进本盟统计。"
                % (r.get("name") or ""),
                parent=self.winfo_toplevel()):
            return
        api, aid = self.api, self._aid
        sid = r.get("id")

        def work():
            return api.merge_do(aid, [sid], True)

        def done(out):
            errs = (out or {}).get("errors") or []
            if errs:
                self.toast("；".join([str(x) for x in errs]), "err")
            else:
                self.toast("已并入", "ok")
            self._load_merge()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _undo_merge(self):
        r = self.tbl_merged.selected()
        if not r:
            self.toast("请在左侧选中要解除的组织", "err")
            return
        api = self.api

        def work():
            return api.merge_remove(self._aid, r.get("id"))

        def done(_):
            self.toast("已解除并入", "ok")
            self._load_merge()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    # ================= 组织架构 =================
    def _build_org(self):
        card = tk.Frame(self.tab_org, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, pady=(10, 0))
        W.section(card, "组织架构", "组织类型 · 容量 · 分组织")

        self.org_box = tk.Frame(card, bg=T.CARD)
        self.org_box.pack(fill="both", expand=True, padx=14, pady=(0, 12))

    def _load_org(self):
        api = self.api
        self.busy(True)

        def work():
            st = api.org_status()
            orgs = api.alliances() or []
            return {"status": st, "orgs": orgs}

        def done(r):
            self.busy(False)
            for c in self.org_box.winfo_children():
                c.destroy()
            st = r.get("status") or {}
            org = st.get("org") or {}
            if not st.get("hasOrg"):
                tk.Label(self.org_box, text="当前账号未加入任何组织。",
                         bg=T.CARD, fg=T.WARN, font=T.F_BODY).pack(anchor="w")
                return

            def line(label, value, accent=None):
                row = tk.Frame(self.org_box, bg=T.CARD)
                row.pack(fill="x", pady=3)
                tk.Label(row, text=label, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                         width=10, anchor="w").pack(side="left")
                tk.Label(row, text=str(value or "—"), bg=T.CARD,
                         fg=accent or T.INK, font=T.F_BODY,
                         anchor="w").pack(side="left", fill="x", expand=True)

            line("组织名称", org.get("name"), T.BRAND_D)
            line("组织类型", org.get("orgLabel"))
            line("成员容量", "%s / %s" % (org.get("memberCount") or 0,
                                     org.get("capacity") or 0))
            if org.get("isLegion") is not None:
                line("是否大团", "是" if org.get("isLegion") else "否")

            subs = org.get("subs") or []
            line("分组织", "、".join([x.get("name", "") for x in subs]) or "无")

            tk.Frame(self.org_box, bg=T.LINE_SOFT, height=1).pack(fill="x", pady=8)
            tk.Label(self.org_box, text="全部组织", bg=T.CARD, fg=T.INK,
                     font=(T.FONT, 10, "bold"), anchor="w").pack(fill="x",
                                                                 pady=(0, 6))
            for a in (r.get("orgs") or []):
                row = tk.Frame(self.org_box, bg=T.CARD)
                row.pack(fill="x", pady=2)
                tk.Label(row, text=a.get("name") or "", bg=T.CARD, fg=T.INK,
                         font=T.F_SMALL, width=18, anchor="w").pack(side="left")
                tk.Label(row, text=a.get("orgLabel") or "", bg=T.CARD,
                         fg=T.INK2, font=T.F_TINY, width=8,
                         anchor="w").pack(side="left")
                tk.Label(row, text="%s / %s 人" % (a.get("memberCount") or 0,
                                                   a.get("capacity") or 0),
                         bg=T.CARD, fg=T.INK2, font=T.F_TINY,
                         width=12, anchor="w").pack(side="left")
                if a.get("mainName"):
                    tk.Label(row, text="并入 %s" % a.get("mainName"), bg=T.CARD,
                             fg=T.BRAND_D, font=T.F_TINY).pack(side="left")

        def fail(e):
            self.busy(False)
            self.toast("组织信息加载失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    # ================= 自定义分组 =================
    def _build_groups(self):
        wrap = tk.Frame(self.tab_groups, bg=T.BG)
        wrap.pack(fill="both", expand=True, pady=(10, 0))

        # --- 新建分组 ---
        newc = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        newc.pack(fill="x")
        W.section(newc, "新建自定义分组",
                  "站内自建分组，与游戏内团名互不冲突；一个成员可同时属于多个分组")
        row = tk.Frame(newc, bg=T.CARD)
        row.pack(fill="x", padx=14, pady=(0, 12))
        tk.Label(row, text="名称", bg=T.CARD, fg=T.INK2, font=T.F_TINY).pack(side="left")
        self.e_gname = ttk.Entry(row, width=22, font=T.F_BODY)
        self.e_gname.pack(side="left", padx=(6, 12))
        tk.Label(row, text="备注", bg=T.CARD, fg=T.INK2, font=T.F_TINY).pack(side="left")
        self.e_gnote = ttk.Entry(row, width=26, font=T.F_BODY)
        self.e_gnote.pack(side="left", padx=(6, 12))
        W.primary_button(row, "创建分组", self._add_group).pack(side="left")

        # --- 分组列表 ---
        listc = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        listc.pack(fill="both", expand=True, pady=(12, 0))
        W.section(listc, "分组列表", "双击分组可编辑成员名单",
                  right=lambda r: W.primary_button(r, "刷新", self._load_groups))
        self.tbl_groups = W.DataTable(listc, [
            ("id", "ID", 46, "center"),
            ("name", "分组名", 160, "w"),
            ("note", "备注", 200, "w"),
            ("memberCount", "人数", 70, "center"),
            ("members", "成员", 380, "w"),
        ], height=13, on_double=lambda r: self._edit_group())
        self.tbl_groups.pack(fill="both", expand=True, padx=14, pady=(0, 12))

    def _load_groups(self):
        api, aid = self.api, self._aid

        def work():
            return api.web_groups(aid) or []

        def done(rows):
            self.busy(False)
            view = []
            for g in rows:
                members = g.get("members") or []
                view.append({
                    "id": g.get("id"),
                    "name": g.get("name") or "",
                    "note": g.get("note") or "",
                    "memberCount": len(members),
                    "members": "、".join(members) or "—",
                })
            self.tbl_groups.set_rows(view)
            # 分组选项变了，刷新各处缓存
            G.invalidate()

        def fail(e):
            self.busy(False)
            self.toast("分组加载失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _add_group(self):
        if not self._aid:
            return
        name = self.e_gname.get().strip()
        if not name:
            self.toast("请填写分组名称", "err")
            return
        note = self.e_gnote.get().strip()
        api, aid = self.api, self._aid

        def work():
            return api.web_group_save(aid, {"name": name, "note": note})

        def done(_):
            self.e_gname.delete(0, "end")
            self.e_gnote.delete(0, "end")
            self.toast("分组已创建", "ok")
            self._load_groups()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _edit_group(self):
        r = self.tbl_groups.selected()
        if not r:
            self.toast("请先选中一个分组", "err")
            return
        dlg = GroupMembersDialog(self.winfo_toplevel(), self, r.get("id"),
                                 r.get("name") or "")
        dlg.wait_window()
        if dlg.changed:
            self._load_groups()

    # ================= 赛季设置 =================
    def _build_season(self):
        wrap = tk.Frame(self.tab_season, bg=T.BG)
        wrap.pack(fill="both", expand=True, pady=(10, 0))

        # --- 赛季起始日 ---
        c1 = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                      highlightbackground=T.LINE)
        c1.pack(fill="x")
        W.section(c1, "赛季起始日",
                  "翻地 / 武勋累计 / 赛季交换比都从这个日期开始算")
        r1 = tk.Frame(c1, bg=T.CARD)
        r1.pack(fill="x", padx=14, pady=(0, 12))
        tk.Label(r1, text="起始日期", bg=T.CARD, fg=T.INK2,
                 font=T.F_TINY).pack(side="left")
        self.e_ss = ttk.Entry(r1, width=16, font=T.F_BODY)
        self.e_ss.pack(side="left", padx=(6, 12))
        W.primary_button(r1, "保存", self._save_season).pack(side="left")
        self.lbl_ss = tk.Label(r1, text="", bg=T.CARD, fg=T.INK3,
                               font=T.F_TINY, anchor="w")
        self.lbl_ss.pack(side="left", padx=(10, 0))

        # --- 武勋周更新 ---
        c2 = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                      highlightbackground=T.LINE)
        c2.pack(fill="x", pady=(12, 0))
        W.section(c2, "武勋周更新",
                  "游戏中每周一清零上周战功；系统在设定时刻自动把本周战功并入赛季总账")
        r2 = tk.Frame(c2, bg=T.CARD)
        r2.pack(fill="x", padx=14, pady=(0, 6))
        self.var_wu_on = tk.BooleanVar(value=True)
        ttk.Checkbutton(r2, text="启用自动更新", variable=self.var_wu_on).pack(side="left")
        tk.Label(r2, text="星期", bg=T.CARD, fg=T.INK2,
                 font=T.F_TINY).pack(side="left", padx=(16, 4))
        self.var_wu_day = tk.StringVar(value="周日")
        W.combo(r2, ["周日", "周一", "周二", "周三", "周四", "周五", "周六"],
                width=8, textvariable=self.var_wu_day).pack(side="left")
        tk.Label(r2, text="时间", bg=T.CARD, fg=T.INK2,
                 font=T.F_TINY).pack(side="left", padx=(16, 4))
        self.e_wu_time = ttk.Entry(r2, width=8, font=T.F_BODY)
        self.e_wu_time.pack(side="left", padx=(6, 12))
        W.primary_button(r2, "保存设置", self._save_wu_cfg).pack(side="left")
        W.btn(r2, "立即结算本周", self._roll_wu).pack(side="left", padx=(8, 0))
        self.lbl_wu = tk.Label(r2, text="", bg=T.CARD, fg=T.INK3,
                               font=T.F_TINY, anchor="w")
        self.lbl_wu.pack(side="left", padx=(12, 0))

        # --- 本赛季武勋榜 ---
        c3 = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                      highlightbackground=T.LINE)
        c3.pack(fill="both", expand=True, pady=(12, 0))
        W.section(c3, "本赛季武勋榜", "周账累计 + 当前周战功")
        self.tbl_season = W.DataTable(c3, [
            ("idx", "#", 46, "center"),
            ("name", "成员", 200, "w"),
            ("wu", "赛季武勋", 120, "w"),
        ], height=12)
        self.tbl_season.pack(fill="both", expand=True, padx=14, pady=(0, 12))

    def _load_season(self):
        api, aid = self.api, self._aid

        def work():
            return api.season_settings(aid) or {}

        def done(d):
            self.busy(False)
            ss = str(d.get("seasonStart") or "")[:10]
            self.e_ss.delete(0, "end")
            self.e_ss.insert(0, ss)
            self.lbl_ss.configure(text="当前：%s" % (ss or "未设置"))
            cfg = d.get("wuConfig") or {}
            self.var_wu_on.set(bool(cfg.get("enabled", True)))
            days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
            try:
                self.var_wu_day.set(days[int(cfg.get("weekday") or 0)])
            except Exception:
                self.var_wu_day.set("周日")
            self.e_wu_time.delete(0, "end")
            self.e_wu_time.insert(0, str(cfg.get("time") or "23:30"))
            self.lbl_wu.configure(text="本周 %s · %s" % (
                d.get("weekKey") or "-",
                "已结算" if d.get("rolledThisWeek") else "尚未结算"))
            rows = []
            for i, m in enumerate((d.get("members") or [])[:60]):
                rows.append({"idx": i + 1, "name": m.get("name") or "",
                             "wu": "{:,}".format(int(_num(m.get("wu"))))})
            self.tbl_season.set_rows(rows)

        def fail(e):
            self.busy(False)
            self.toast("赛季设置加载失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _save_season(self):
        if not self._aid:
            return
        v = self.e_ss.get().strip()
        api, aid = self.api, self._aid

        def work():
            return api.season_start_save(aid, v)

        def done(_):
            self.toast("赛季起始日已保存", "ok")
            self._load_season()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _save_wu_cfg(self):
        if not self._aid:
            return
        days = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]
        try:
            wd = days.index(self.var_wu_day.get())
        except ValueError:
            wd = 0
        tm = self.e_wu_time.get().strip() or "23:30"
        # work 跑在后台线程，不能读 Tk 变量，先在主线程取出来
        on = self.var_wu_on.get()
        api, aid = self.api, self._aid

        def work():
            return api.wu_update_config_save(aid, on, wd, tm)

        def done(_):
            self.toast("武勋周更新设置已保存", "ok")
            self._load_season()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _roll_wu(self):
        if not self._aid:
            return
        if not messagebox.askyesno("结算本周武勋",
                                   "立即把本周战功并入赛季武勋总账？\n可重复执行，结果幂等。",
                                   parent=self.winfo_toplevel()):
            return
        api, aid = self.api, self._aid

        def work():
            return api.wu_roll(aid) or {}

        def done(r):
            self.toast("已结算 %s，并入 %s 人" % (r.get("weekKey") or "",
                                          r.get("rolled") or 0), "ok")
            self._load_season()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    # ================= 生命周期 =================
    def _on_tab(self, e=None):
        try:
            idx = self.nb.index(self.nb.select())
        except Exception:
            return
        key = ["contrib", "vis", "apps", "merge", "org", "ex", "groups", "season"][idx]
        if not self._aid:
            return
        if key in self._loaded_tabs:
            return
        self._loaded_tabs.add(key)
        {"contrib": self._load_contrib, "vis": self._load_vis,
         "apps": self._load_apps, "merge": self._load_merge,
         "org": self._load_org, "ex": self._load_ex,
         "groups": self._load_groups, "season": self._load_season}[key]()

    def on_show(self):
        if self.loaded:
            return
        if not self.api.logged_in:
            self.toast("请先登录", "err")
            return
        self.busy(True)
        api = self.api

        def work():
            return api.current_alliance()

        def done(al):
            self.busy(False)
            self.loaded = True
            if not al:
                self._aid = None
                self.toast("当前账号未加入组织，无法使用同盟管理", "err")
                return
            self._aid = al.get("id")
            self._loaded_tabs = set()
            self._on_tab()

        def fail(e):
            self.busy(False)
            self.toast("加载失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def refresh(self):
        self.loaded = False
        self._loaded_tabs = set()
        self.on_show()

    # ================= 全盟交换比 =================
    def _build_ex(self):
        card = tk.Frame(self.tab_ex, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, pady=(10, 0))
        W.section(card, "全盟交换比",
                  "仅统计玩家对战：双方均为玩家同盟，守军 / 攻城不计入",
                  right=lambda r: W.primary_button(r, "刷新", self._load_ex))
        tk.Label(card, text="交换比 = 敌方损失 / 我方损失；胜率交换比 = 胜场 / 负场。"
                            "数值 ≥1 为盈余，<1 为吃亏。", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY, anchor="w").pack(fill="x", padx=14, pady=(0, 6))

        head = tk.Frame(card, bg=T.CARD)
        head.pack(fill="x", padx=14, pady=(0, 4))
        for i, t in enumerate(["指标", "今日", "本周", "赛季"]):
            tk.Label(head, text=t, bg=T.CARD,
                     fg=(T.INK if i == 0 else T.INK2),
                     font=(T.FONT, 10, "bold") if i == 0 else T.F_H2).grid(
                row=0, column=i, padx=12, sticky="w")

        rows = [
            ("全盟总体交换比", "headline"),
            ("胜率交换比", "win"),
            ("兵力交换比", "troop"),
            ("进攻 胜/负/平", "atk_rec"),
            ("防守 胜/负/平", "def_rec"),
        ]
        self._ex_cells = {}
        for r, (label, key) in enumerate(rows, start=1):
            tk.Label(head, text=label, bg=T.CARD, fg=T.INK2,
                     font=T.F_SMALL).grid(row=r, column=0, padx=12, sticky="w")
            self._ex_cells[key] = {}
            for c, win in enumerate(["day", "week", "season"], start=1):
                lab = tk.Label(head, text="—", bg=T.CARD, fg=T.INK,
                              font=T.F_NUM if key == "headline" else T.F_BODY)
                lab.grid(row=r, column=c, padx=12, sticky="w")
                self._ex_cells[key][win] = lab

    def _load_ex(self):
        if not self._aid:
            return
        api = self.api

        def work():
            return api.alliance_exchange(self._aid)

        def done(d):
            wins = (d or {}).get("windows") or {}
            for key in self._ex_cells:
                for win in ("day", "week", "season"):
                    w = wins.get(win, {}).get("all", {}) if key == "headline" or key in ("win", "troop") else wins.get(win, {})
                    lab = self._ex_cells[key][win]
                    nb = w.get("battles") or 0
                    if key == "headline":
                        # 全盟总体交换比 = 兵力交换比（敌损/我损），带定性
                        v = w.get("troopExchange")
                        if not nb:
                            lab.configure(text="—", fg=T.INK3)
                        else:
                            lab.configure(text=self._fmt_ex(v, "troop") + " " + self._verdict(v),
                                          fg=T.POS if (v or 0) >= 1 else T.WARN)
                    elif key == "win":
                        v = w.get("winExchange")
                        lab.configure(text=self._fmt_ex(v, "win") if nb else "—",
                                      fg=T.POS if (v or 0) >= 1 else T.WARN)
                    elif key == "troop":
                        v = w.get("troopExchange")
                        lab.configure(text=self._fmt_ex(v, "troop") if nb else "—",
                                      fg=T.POS if (v or 0) >= 1 else T.WARN)
                    elif key == "atk_rec":
                        a = wins.get(win, {}).get("attack", {})
                        lab.configure(text="%d/%d/%d" % (a.get("win", 0), a.get("lose", 0),
                                                         a.get("draw", 0)))
                    elif key == "def_rec":
                        a = wins.get(win, {}).get("defend", {})
                        lab.configure(text="%d/%d/%d" % (a.get("win", 0), a.get("lose", 0),
                                                         a.get("draw", 0)))

        def fail(e):
            self.toast("交换比加载失败：%s" % getattr(e, "message", e), "err")

        self.busy(True)
        W.run_async(self, work, lambda d: (self.busy(False), done(d)),
                    lambda e: (self.busy(False), fail(e)))

    @staticmethod
    def _fmt_ex(v, kind="win"):
        if v is None:
            return "∞·无损" if kind == "troop" else "∞"
        return "%.2f" % v

    @staticmethod
    def _verdict(v):
        """交换比定性：≥1.2 稳赚、≥1 盈余、≥0.5 吃亏、更低大亏；null 为无损。"""
        if v is None:
            return "稳赚"
        if v >= 1.2:
            return "稳赚"
        if v >= 1:
            return "盈余"
        if v >= 0.5:
            return "吃亏"
        return "大亏"
