# -*- coding: utf-8 -*-
"""同盟数据库管理器：切换已绑定同盟的库 / 两盟合库（可随时开关）/ 跨盟数据拦截开关。

服务端接口：
  GET  /api/platform/alliances/:id/data-manager   当前库、家族、可切换同盟、拦截状态
  POST /api/platform/alliances/:id/data-merge     {mergeAid, enabled}
  POST /api/platform/alliances/:id/data-strict    {enabled}
"""

import tkinter as tk

from tkinter import ttk, messagebox

from .. import theme as T
from .. import widgets as W


def _fmt(n):
    try:
        return "{:,}".format(int(n or 0))
    except (TypeError, ValueError):
        return "0"


def _mb(b):
    try:
        return "%.1f MB" % (float(b or 0) / 1048576.0)
    except (TypeError, ValueError):
        return "—"


class DbManagerPage(W.Page):
    title = "数据库管理"
    subtitle = "切换同盟库 · 合并数据库 · 跨盟数据拦截"

    def build(self):
        self._data = None
        self._aid = 0

        bar = tk.Frame(self, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
        bar.pack(fill="x", padx=16, pady=(12, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="同盟库", bg=T.CARD, fg=T.INK2, font=T.F_SMALL).pack(side="left")
        self.var_switch = tk.StringVar()
        self.cmb_switch = ttk.Combobox(inner, textvariable=self.var_switch, state="readonly",
                                       width=30, font=T.F_BODY)
        self.cmb_switch.pack(side="left", padx=(6, 8))
        tk.Button(inner, text="切换", command=self._switch, bg=T.BRAND_D, fg="#fff",
                  relief="flat", padx=12, pady=3).pack(side="left")

        tk.Button(inner, text="刷新", command=lambda: self._load(0), bg=T.CARD, fg=T.INK,
                  relief="flat", padx=12, pady=3).pack(side="right")

        self.body = tk.Frame(self, bg=T.BG)
        self.body.pack(fill="both", expand=True, padx=16, pady=(10, 14))

        # 合并区
        self.merge_box = tk.Frame(self.body, bg=T.CARD, highlightthickness=1,
                                  highlightbackground=T.LINE)
        self.merge_box.pack(fill="x", pady=(0, 8))
        self.merge_inner = tk.Frame(self.merge_box, bg=T.CARD)
        self.merge_inner.pack(fill="x", padx=14, pady=10)

        # 拦截区
        self.strict_box = tk.Frame(self.body, bg=T.CARD, highlightthickness=1,
                                   highlightbackground=T.LINE)
        self.strict_box.pack(fill="x")
        self.strict_inner = tk.Frame(self.strict_box, bg=T.CARD)
        self.strict_inner.pack(fill="x", padx=14, pady=10)

    # ---------------- 数据 ----------------
    def on_show(self):
        self._load(0)

    def _load(self, _page=0):
        api = self.api
        al = api.current_alliance() or {}
        aid = int(al.get("id") or 0)
        if not aid:
            self._render_empty()
            return
        self._aid = aid
        try:
            d = api.get_platform("/alliances/%d/data-manager" % aid)
        except Exception as e:  # noqa: BLE001
            self._render_error(str(e))
            return
        self._data = d or {}
        self._render()

    def _render_empty(self):
        for w in self.body.winfo_children():
            w.destroy()
        tk.Label(self.body, text="还没有绑定同盟：请到网页端「个人资料 → 绑定同盟」绑定后再用。",
                 bg=T.BG, fg=T.INK2, font=T.F_BODY).pack(anchor="w", pady=8)

    def _render_error(self, msg):
        for w in self.body.winfo_children():
            w.destroy()
        tk.Label(self.body, text="加载失败：%s" % msg, bg=T.BG, fg=T.WARN,
                 font=T.F_BODY).pack(anchor="w", pady=8)

    def _clear(self, frame):
        for w in frame.winfo_children():
            w.destroy()

    def _render(self):
        d = self._data or {}
        cur = d.get("current") or {}
        st = cur.get("stats") or {}
        fam = d.get("family") or []
        cands = d.get("candidates") or []
        merged_into = int(cur.get("mergedInto") or 0)
        merged_name = ""
        for x in fam:
            if int(x.get("id") or 0) == merged_into:
                merged_name = x.get("name") or ""
        zone = (cur.get("zone") or {}).get("serverName") or (cur.get("zone") or {}).get("serviceId") or "未登记区服"

        self._clear(self.body)
        head = tk.Frame(self.body, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
        head.pack(fill="x", pady=(0, 8))
        inner = tk.Frame(head, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)
        tk.Label(inner, text=cur.get("name") or "—", bg=T.CARD, fg=T.INK,
                 font=T.F_H2).pack(anchor="w")
        tk.Label(inner,
                 text="同盟号 %s · %s · %s" % (cur.get("publicId") or "—", zone,
                                              ("合并中：与 %s 同库" % merged_name) if merged_into else "独立库"),
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL).pack(anchor="w", pady=(2, 8))

        grid = tk.Frame(inner, bg=T.CARD)
        grid.pack(fill="x")
        cells = [
            ("战报累计", _fmt(st.get("battles")), "最近 %s" % (st.get("battlesLast") or "暂无")),
            ("成员名单", _fmt(st.get("teamUsers")), "快照 %s" % (st.get("teamSnapLast") or "暂无")),
            ("主公簿", _fmt(st.get("players")), "采集玩家"),
            ("库文件", _mb(st.get("sizeBytes")), "成员行 %s" % _fmt(st.get("members"))),
        ]
        for i, (k, v, sub) in enumerate(cells):
            box = tk.Frame(grid, bg=T.BG, highlightthickness=1, highlightbackground=T.LINE)
            box.grid(row=0, column=i, sticky="nsew", padx=(0 if i == 0 else 6, 0))
            grid.columnconfigure(i, weight=1)
            tk.Label(box, text=k, bg=T.BG, fg=T.INK3, font=T.F_SMALL).pack(anchor="w", padx=8, pady=(6, 0))
            tk.Label(box, text=v, bg=T.BG, fg=T.INK, font=T.F_H2).pack(anchor="w", padx=8)
            tk.Label(box, text=sub, bg=T.BG, fg=T.INK3, font=T.F_SMALL).pack(anchor="w", padx=8, pady=(0, 6))

        # 合并区
        self.merge_box = tk.Frame(self.body, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
        self.merge_box.pack(fill="x", pady=(0, 8))
        mi = tk.Frame(self.merge_box, bg=T.CARD)
        mi.pack(fill="x", padx=14, pady=10)
        tk.Label(mi, text="合并数据库", bg=T.CARD, fg=T.INK, font=T.F_H2).pack(anchor="w")
        tk.Label(mi, text="合并后两盟的抓包数据都写进同一个库、页面合并展示；可随时关闭，"
                          "关闭时合并期间的数据会搬回本盟库。需要同时是两个盟的首领。",
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL, wraplength=900, justify="left").pack(anchor="w", pady=(2, 8))
        row = tk.Frame(mi, bg=T.CARD)
        row.pack(fill="x")
        if merged_into:
            tk.Button(row, text="关闭合并（与 %s 分开）" % (merged_name or "主库"),
                      command=self._unmerge, bg=T.WARN, fg="#fff", relief="flat",
                      padx=14, pady=4).pack(side="left")
        elif cands:
            self.var_merge = tk.StringVar()
            self._merge_opts = {("%s（%s）" % (c.get("name"), c.get("publicId") or "无同盟号")): int(c.get("id") or 0)
                                for c in cands}
            cmb = ttk.Combobox(row, textvariable=self.var_merge, state="readonly", width=32, font=T.F_BODY)
            cmb["values"] = list(self._merge_opts.keys())
            cmb.current(0)
            cmb.pack(side="left", padx=(0, 8))
            tk.Button(row, text="合并到该同盟", command=self._merge, bg=T.BRAND_D, fg="#fff",
                      relief="flat", padx=14, pady=4).pack(side="left")
        else:
            tk.Label(row, text="没有可合并的同盟：需要先绑定另一个同盟，且两边都是首领。",
                     bg=T.CARD, fg=T.INK3, font=T.F_SMALL).pack(side="left")

        # 拦截区
        sb = tk.Frame(self.body, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
        sb.pack(fill="x")
        si = tk.Frame(sb, bg=T.CARD)
        si.pack(fill="x", padx=14, pady=10)
        strict = bool(cur.get("strict"))
        tk.Label(si, text="跨盟数据拦截 · %s" % ("开" if strict else "关"), bg=T.CARD,
                 fg=T.INK, font=T.F_H2).pack(anchor="w")
        tk.Label(si, text="抓包上报的同盟名 / 区服和当前库对不上时，这条数据不入库，避免两盟数据互串；"
                          "判定不了的情况（没有盟名、没登记区服）一律放行。",
                 bg=T.CARD, fg=T.INK2, font=T.F_SMALL, wraplength=900, justify="left").pack(anchor="w", pady=(2, 8))
        tk.Button(si, text="关闭拦截" if strict else "开启拦截",
                  command=lambda: self._set_strict(not strict),
                  bg=T.WARN if strict else T.BRAND_D, fg="#fff", relief="flat",
                  padx=14, pady=4).pack(anchor="w")

        # 切换下拉
        items = []
        self._switch_opts = {}
        for x in fam:
            label = "%s%s" % (x.get("name"), " · 当前" if int(x.get("id") or 0) == int(cur.get("id") or 0) else "")
            self._switch_opts[label] = int(x.get("id") or 0)
            items.append(label)
        for c in cands:
            label = "%s（%s）" % (c.get("name"), c.get("publicId") or "无同盟号")
            self._switch_opts[label] = int(c.get("id") or 0)
            items.append(label)
        self.cmb_switch["values"] = items
        if items:
            self.cmb_switch.current(0)

    # ---------------- 动作 ----------------
    def _switch(self):
        label = self.var_switch.get()
        aid = (self._switch_opts or {}).get(label) or 0
        if not aid:
            return
        self.api.set_current_alliance(aid)
        messagebox.showinfo("数据库管理", "已切换，其它页面重新进入后会读该同盟的库。")
        self._load(0)

    def _merge(self):
        label = getattr(self, "var_merge", tk.StringVar()).get()
        aid = (getattr(self, "_merge_opts", {}) or {}).get(label) or 0
        if not aid:
            return
        if not messagebox.askyesno("合并数据库", "确认把该同盟的数据并入本盟的库？合并后两边的抓包都会写进同一个库。"):
            return
        try:
            r = self.api.post("/alliances/%d/data-merge" % self._aid, {"mergeAid": aid, "enabled": True}) or {}
            messagebox.showinfo("数据库管理", "已合并，搬入 %s 行数据。" % _fmt(r.get("copied")))
        except Exception as e:  # noqa: BLE001
            messagebox.showerror("合并失败", str(e))
        self._load(0)

    def _unmerge(self):
        if not messagebox.askyesno("数据库管理", "确认关闭合并？合并期间的数据会搬回本盟自己的库。"):
            return
        try:
            r = self.api.post("/alliances/%d/data-merge" % self._aid, {"enabled": False}) or {}
            messagebox.showinfo("数据库管理", "已关闭合并，搬回 %s 行数据。" % _fmt(r.get("copied")))
        except Exception as e:  # noqa: BLE001
            messagebox.showerror("关闭失败", str(e))
        self._load(0)

    def _set_strict(self, on):
        try:
            self.api.post("/alliances/%d/data-strict" % self._aid, {"enabled": bool(on)})
        except Exception as e:  # noqa: BLE001
            messagebox.showerror("操作失败", str(e))
        self._load(0)
