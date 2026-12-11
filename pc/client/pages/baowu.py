# -*- coding: utf-8 -*-
"""拍卖行宝物：按页签查看在售宝物，按价格升序。

服务端接口：
  GET /game/baowu/tab      宝物页签列表（返回 [{data: 页签名}, ...]）
  GET /game/baowu?tab=xx   某页签下的宝物列表

字段对应关系（服务端 baowu 表 ↔ 安卓端 collectBaowu 的字段）：
  name         → name          宝物名
  attr         → codeCodeName  属性码名（服务端表里没有独立 attr 列）
  gongShi      → gongShi       是否公示中
  price        → money         售价（玉）
  followers    → followers     关注数
  timeStr      → timeStr       上架时间
  code         → code          编号
  codeCode     → （服务端未存数值型属性码，缺省 0）

去重规则沿用安卓端 collectBaowu：(code||0) + '_' + (codeCode||0) 相同只留一条。
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


def _int(v):
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return 0


class BaowuPage(W.Page):
    title = "拍卖行宝物"
    subtitle = "在售宝物 · 按价格升序"

    def build(self):
        self._tabs = []
        self._current = ""

        bar = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", padx=16, pady=(12, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="页签", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_tab = tk.StringVar(value="全部")
        self.cb_tab = W.combo(inner, ["全部"], width=16,
                               textvariable=self.var_tab)
        self.cb_tab.pack(side="left", padx=(6, 10))
        self.cb_tab.bind("<<ComboboxSelected>>", lambda e: self._load())

        tk.Label(inner, text="搜索", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=18, font=T.F_BODY)
        e.pack(side="left", padx=(6, 10))
        e.bind("<Return>", lambda ev: self._render_rows())

        self.lbl_info = tk.Label(inner, text="—", bg=T.CARD, fg=T.INK3,
                                 font=T.F_SMALL)
        self.lbl_info.pack(side="left")

        W.btn(inner, "刷新", self._load).pack(side="right")

        card = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        card.pack(fill="both", expand=True, padx=16, pady=(10, 14))
        W.section(card, "在售列表",
                  "同一宝物同一属性只保留一条（编号_属性码 去重），按价格升序")
        self.tbl = W.DataTable(card, [
            ("tab", "页签", 90, "center"),
            ("name", "宝物", 160, "w"),
            ("attr", "属性", 110, "w"),
            ("gongShiText", "公示", 60, "center"),
            ("priceText", "价格", 100, "e"),
            ("followersText", "关注", 80, "e"),
            ("timeStr", "上架时间", 140, "w"),
            ("code", "编号", 80, "center"),
        ], height=20, export_name="拍卖行宝物")
        self.tbl.pack(fill="both", expand=True, padx=10, pady=(0, 10))

    # ---------------- 生命周期 ----------------
    def on_show(self):
        self._load()

    def refresh(self):
        self._load()

    # ---------------- 加载 ----------------
    def _load(self):
        api = self.api
        self.lbl_info.configure(text="加载中…")

        def work():
            tabs = api.baowu_tabs()
            names = []
            for t in tabs or []:
                name = t.get("data") if isinstance(t, dict) else t
                if name:
                    names.append(str(name))
            rows = []
            for name in names:
                for r in api.baowu(name) or []:
                    x = dict(r)
                    x["tab"] = r.get("tab") or name
                    rows.append(x)
            if not names:
                # 没有页签时也把全量拉一次，兼容服务端没写 tab 的历史数据
                rows = [dict(r) for r in (api.baowu("") or [])]
            return names, rows

        def done(res):
            names, rows = res
            self.loaded = True
            self._tabs = names
            try:
                self.cb_tab.configure(values=["全部"] + names)
            except Exception:
                pass
            self._raw = rows
            self._render_rows()

        def fail(e):
            self.lbl_info.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _render_rows(self):
        rows = getattr(self, "_raw", None) or []
        tab = self.var_tab.get()
        kw = self.var_kw.get().strip().lower()

        # 去重：编号_属性码
        seen = {}
        for r in rows:
            code = _int(r.get("code"))
            code_code = _int(r.get("codeCode") or r.get("code_code"))
            key = "%s_%s" % (code, code_code)
            if key not in seen:
                seen[key] = r

        out = []
        for r in seen.values():
            if tab and tab != "全部" and r.get("tab") != tab:
                continue
            if kw:
                hay = " ".join(str(r.get(k) or "") for k in
                               ("name", "attr", "tab", "code"))
                if kw not in hay.lower():
                    continue
            x = dict(r)
            x["gongShiText"] = "公示中" if _int(r.get("gongShi")) else ""
            x["priceText"] = "{:,}".format(_int(r.get("money") or r.get("price")))
            x["followersText"] = "{:,}".format(_int(r.get("followers")))
            out.append(x)
        out.sort(key=lambda r: _int(r.get("money") or r.get("price")))
        self.tbl.set_rows(out)
        self.lbl_info.configure(text="共 %d 条（去重后 %d / 原始 %d）"
                                % (len(out), len(seen), len(rows)))
