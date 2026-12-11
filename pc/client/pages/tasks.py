# -*- coding: utf-8 -*-
"""同盟任务：列表 + 新建 / 编辑 / 删除。

字段与网页端一致（alliance_tasks）：
  title 任务名称 · task_time 时间 · place 地点 · coord 坐标
  group_name 分组 · member_names 参与成员（数组）· note 备注
"""

import json
import tkinter as tk

from tkinter import ttk, messagebox

from .. import theme as T
from .. import widgets as W
from .. import grouping as G


def _members(raw):
    """member_names 在库里可能是 JSON 数组字符串，也可能是逗号分隔。"""
    if not raw:
        return []
    if isinstance(raw, (list, tuple)):
        return [str(x).strip() for x in raw if str(x).strip()]
    s = str(raw).strip()
    if s.startswith("["):
        try:
            arr = json.loads(s)
            return [str(x).strip() for x in arr if str(x).strip()]
        except Exception:
            pass
    return [x.strip() for x in s.replace("，", ",").split(",") if x.strip()]


class TaskDialog(tk.Toplevel):
    """新建 / 编辑任务。"""

    def __init__(self, parent, page, row=None):
        tk.Toplevel.__init__(self, parent)
        self.page = page
        self.row = row or {}
        self.ok = False
        self._preset_codes = []
        self._preset_members = []
        self._member_names = []
        self.title("编辑任务 · ALLIANCE OPS" if row else "新建任务 · ALLIANCE OPS")
        self.configure(bg="#ffffff")
        self.resizable(False, False)
        self.transient(parent.winfo_toplevel())
        self.grab_set()

        pad = tk.Frame(self, bg="#ffffff")
        pad.pack(fill="both", expand=True, padx=24, pady=20)

        tk.Label(pad, text="编辑同盟任务" if row else "新建同盟任务",
                 bg="#ffffff", fg=T.INK, font=(T.FONT, 12, "bold")).pack(anchor="w")
        tk.Label(pad, text="任务名与时间为必填项；分组与参与人员用勾选框指定",
                 bg="#ffffff", fg=T.INK2, font=T.F_SMALL).pack(anchor="w", pady=(3, 14))

        grid = tk.Frame(pad, bg="#ffffff")
        grid.pack(fill="x")
        self.e = {}

        def field(key, label, rowi, coli, width=18, span=1):
            cell = tk.Frame(grid, bg="#ffffff")
            cell.grid(row=rowi, column=coli, columnspan=span, sticky="ew",
                      padx=(0, 10), pady=(0, 10))
            tk.Label(cell, text=label, bg="#ffffff", fg=T.INK2,
                     font=T.F_TINY, anchor="w").pack(fill="x")
            ent = ttk.Entry(cell, width=width, font=T.F_BODY)
            ent.pack(fill="x", pady=(2, 0))
            self.e[key] = ent
            return ent

        field("title", "任务名称 *", 0, 0, 22, 2)
        field("task_time", "时间（如 2026-10-28 20:00）*", 1, 0, 22)
        field("place", "地点", 1, 1, 22)
        field("coord", "坐标（如 591,11）", 2, 0, 22)

        # ---- 分组：勾选游戏分组 + 网页自定义分组 ----
        gcell = tk.Frame(grid, bg="#ffffff")
        gcell.grid(row=2, column=1, columnspan=1, sticky="ew", padx=(0, 10), pady=(0, 10))
        tk.Label(gcell, text="分组（游戏分组 + 网页自定义分组，可多选）",
                 bg="#ffffff", fg=T.INK2, font=T.F_TINY, anchor="w").pack(fill="x")
        self.gf = W.GroupFilter(gcell, height=4, width=24)
        self.gf.pack(fill="x", pady=(2, 0))

        # ---- 指定人员：游戏内名单 + 站内已注册同盟成员 ----
        mcell = tk.Frame(grid, bg="#ffffff")
        mcell.grid(row=3, column=0, columnspan=2, sticky="ew", padx=(0, 10), pady=(0, 10))
        mhead = tk.Frame(mcell, bg="#ffffff")
        mhead.pack(fill="x")
        tk.Label(mhead, text="指定人员（游戏内名单 + 站内已注册同盟成员，可多选）",
                 bg="#ffffff", fg=T.INK2, font=T.F_TINY, anchor="w").pack(side="left")
        self.lbl_roster = tk.Label(mhead, text="", bg="#ffffff", fg=T.INK3,
                                   font=T.F_TINY, anchor="e")
        self.lbl_roster.pack(side="right")

        mwrap = tk.Frame(mcell, bg="#ffffff")
        mwrap.pack(fill="x", pady=(2, 0))
        self.lst_members = tk.Listbox(mwrap, height=7, width=60,
                                      selectmode="extended", exportselection=False,
                                      font=T.F_BODY, bg="#ffffff", fg=T.INK,
                                      bd=1, highlightthickness=1,
                                      highlightbackground=T.LINE,
                                      activestyle="none")
        self.lst_members.pack(side="left", fill="both", expand=True)
        msb = ttk.Scrollbar(mwrap, orient="vertical", command=self.lst_members.yview)
        msb.pack(side="right", fill="y")
        self.lst_members.configure(yscrollcommand=msb.set)
        self._member_names = []       # 与列表顺序一一对应

        field("note", "备注", 4, 0, 22, 2)
        grid.grid_columnconfigure(0, weight=1)
        grid.grid_columnconfigure(1, weight=1)

        self.lbl_err = tk.Label(pad, text="", bg="#ffffff", fg=T.WARN,
                                font=T.F_SMALL, anchor="w")
        self.lbl_err.pack(fill="x", pady=(2, 8))

        ops = tk.Frame(pad, bg="#ffffff")
        ops.pack(fill="x")
        ttk.Button(ops, text="取消", command=self.destroy).pack(side="right")
        self.btn = W.primary_button(ops, "保存", self._submit)
        self.btn.pack(side="right", padx=(0, 8))

        r = self.row
        if r:
            self.e["title"].insert(0, r.get("title") or "")
            self.e["task_time"].insert(0, r.get("task_time") or "")
            self.e["place"].insert(0, r.get("place") or "")
            self.e["coord"].insert(0, r.get("coord") or "")
            self.e["note"].insert(0, r.get("note") or "")
            # 已保存的分组编码回填
            self._preset_codes = r.get("group_codes") or []
            self._preset_members = _members(r.get("member_names"))

        self.e["title"].focus_set()
        self._center()
        self._load_options()

    # ---------------- 异步加载分组与名单 ----------------
    def _load_options(self):
        api = self.page.api
        aid = self.page._aid

        def work():
            opts = {"game": [], "web": []}
            roster = {"members": []}
            try:
                if aid:
                    opts = G.load(api, aid) or opts
            except Exception:
                pass
            try:
                if aid:
                    roster = api.roster(aid) or {"members": []}
            except Exception:
                roster = {"members": []}
            return opts, roster

        def done(out):
            opts, roster = out
            self.gf.set_options(opts)
            if self._preset_codes:
                self.gf.select_codes(self._preset_codes)
            members = roster.get("members") or []
            self.lst_members.delete(0, "end")
            self._member_names = []
            for m in members:
                tags = []
                if m.get("game"):
                    tags.append(str(m.get("game")))
                wg = m.get("webGroups") or []
                if wg:
                    tags.append("/".join(wg))
                src = "游戏" if "game" in (m.get("sources") or []) else "站内"
                label = "%s%s" % (m.get("name") or "?",
                                  ("（%s · %s）" % (" ".join(tags), src)) if tags else "（%s）" % src)
                self.lst_members.insert("end", label)
                self._member_names.append(str(m.get("name") or ""))
            self.lbl_roster.configure(text="共 %d 人" % len(self._member_names))
            # 回填已选人员
            if self._preset_members:
                for i, nm in enumerate(self._member_names):
                    if nm in self._preset_members:
                        self.lst_members.selection_set(i)

        def fail(e):
            self.lbl_err.configure(text="分组与名单载入失败：%s" % getattr(e, "message", e))

        W.run_async(self, work, done, fail)

    def _center(self):
        self.update_idletasks()
        w, h = self.winfo_width(), self.winfo_height()
        p = self.master.winfo_toplevel()
        self.geometry("+%d+%d" % (max(0, p.winfo_rootx() + (p.winfo_width() - w) // 2),
                                  max(0, p.winfo_rooty() + (p.winfo_height() - h) // 3)))

    def _submit(self):
        title = self.e["title"].get().strip()
        when = self.e["task_time"].get().strip()
        if not title or not when:
            self.lbl_err.configure(text="请填写任务名称与时间")
            return
        # 分组：编码数组（g:游戏分组 / w:网页分组ID），另存可读名
        codes = self.gf.codes()
        labels = self.gf.labels()
        # 参与成员：Listbox 勾选
        picked = []
        for i in self.lst_members.selection():
            if 0 <= i < len(self._member_names):
                nm = self._member_names[i]
                if nm and nm not in picked:
                    picked.append(nm)
        payload = {
            "title": title,
            "taskTime": when,
            "place": self.e["place"].get().strip(),
            "coord": self.e["coord"].get().strip(),
            "groupNames": codes,
            "groupName": "、".join(labels),
            "memberNames": picked,
            "note": self.e["note"].get().strip(),
        }
        self.btn.configure(state="disabled", text="保存中…")
        self.lbl_err.configure(text="")

        def done(_):
            self.ok = True
            self.destroy()

        def fail(e):
            self.btn.configure(state="normal", text="保存")
            self.lbl_err.configure(text=getattr(e, "message", str(e)))

        self.page._save_task(self.row.get("id"), payload, done, fail)


class TasksPage(W.Page):
    title = "同盟任务"
    subtitle = "作战安排 · 集合时间 · 参与成员"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        card = tk.Frame(wrap, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True)

        def _ops(row):
            W.primary_button(row, "新建任务", self._new).pack(side="right")
            self.btn_del = W.btn(row, "删除", self._del, danger=True)
            self.btn_del.pack(side="right", padx=(0, 8))
            self.btn_edit = W.btn(row, "编辑", self._edit)
            self.btn_edit.pack(side="right", padx=(0, 8))

        W.section(card, "任务列表", "按时间倒序", right=_ops)

        self.tbl = W.DataTable(card, [
            ("title", "任务", 200, "w"),
            ("task_time", "时间", 150, "w"),
            ("place", "地点", 120, "w"),
            ("coord", "坐标", 96, "w"),
            ("group_name", "分组", 96, "w"),
            ("members", "参与成员", 240, "w"),
            ("note", "备注", 200, "w"),
        ], height=16, on_double=lambda r: self._edit())
        self.tbl.pack(fill="both", expand=True, padx=14, pady=(0, 4))

        self.lbl_foot = tk.Label(card, text="", bg=T.CARD, fg=T.INK3,
                                 font=T.F_TINY, anchor="w")
        self.lbl_foot.pack(fill="x", padx=14, pady=(0, 12))

        self._rows = []
        self._rows_by_iid = {}
        self._aid = None

    # ---------------- 数据 ----------------
    def on_show(self):
        if not self.loaded:
            self.refresh()

    def refresh(self):
        if not self.api.logged_in:
            self.tbl.clear()
            self.lbl_foot.configure(text="未登录：请先登录后查看同盟任务。", fg=T.WARN)
            return
        self.busy(True)
        api = self.api

        def work():
            al = api.current_alliance()
            if not al:
                return {"no_alliance": True}
            rows = api.tasks(al.get("id")) or []
            return {"aid": al.get("id"), "rows": rows}

        def done(out):
            self.busy(False)
            self.loaded = True
            if out.get("no_alliance"):
                self._aid = None
                self.tbl.clear()
                self.lbl_foot.configure(text="当前账号未绑定同盟，无法查看任务。", fg=T.WARN)
                return
            self._aid = out.get("aid")
            rows = out.get("rows") or []
            view = []
            for r in rows:
                labels = r.get("group_labels") or r.get("groupLabels") or []
                if not labels:
                    labels = [x for x in (r.get("group_name") or "").split("、") if x]
                view.append({
                    "id": r.get("id"),
                    "title": r.get("title") or "",
                    "task_time": r.get("task_time") or "",
                    "place": r.get("place") or "",
                    "coord": r.get("coord") or "",
                    "group_name": "、".join(labels),
                    "group_codes": _members(r.get("group_names")),
                    "members": "、".join(_members(r.get("member_names"))) or "—",
                    "note": r.get("note") or "",
                })
            self._rows = view
            self.tbl.set_rows(view)
            self.lbl_foot.configure(
                text="共 %d 条任务%s" % (len(view),
                                     "" if view else "　·　还没有任务，点右上「新建任务」"),
                fg=T.INK3)

        def fail(e):
            self.busy(False)
            self.tbl.clear()
            self.lbl_foot.configure(text="加载失败：%s" % getattr(e, "message", str(e)),
                                    fg=T.WARN)

        W.run_async(self, work, done, fail)

    # ---------------- 操作 ----------------
    def _new(self):
        if not self._aid:
            self.toast("未绑定同盟，无法新建任务", "err")
            return
        dlg = TaskDialog(self.winfo_toplevel(), self)
        dlg.wait_window()
        if dlg.ok:
            self.refresh()

    def _edit(self):
        r = self.tbl.selected()
        if not r:
            self.toast("请先选中一条任务", "err")
            return
        raw = None
        for x in (self._rows or []):
            if x.get("id") == r.get("id"):
                raw = x
                break
        dlg = TaskDialog(self.winfo_toplevel(), self, raw)
        dlg.wait_window()
        if dlg.ok:
            self.refresh()

    def _del(self):
        r = self.tbl.selected()
        if not r:
            self.toast("请先选中一条任务", "err")
            return
        label = r.get("title") or ""
        if not messagebox.askyesno("删除任务", "确定删除任务「%s」？" % label,
                                   parent=self.winfo_toplevel()):
            return
        api = self.api
        tid = r.get("id")

        def work():
            return api.task_delete(tid)

        def done(_):
            self.toast("已删除", "ok")
            self.refresh()

        W.run_async(self, work, done,
                    lambda e: self.toast(getattr(e, "message", str(e)), "err"))

    def _save_task(self, tid, payload, done, fail):
        api = self.api
        aid = self._aid

        def work():
            if tid:
                return api.task_update(tid, payload)
            return api.task_add(aid, payload)

        W.run_async(self, work, done, fail)
