# -*- coding: utf-8 -*-
"""战场实时监控：捕获 5028 行军广播，实时显示行军队伍。

对应后端 `server/march.js`：
  GET  /march/list    实时行军队列表（q/status/onlyNotArrived 过滤）
  POST /march/clear   清空（调试）

数据来源：数据端解出「行军广播」帧 → 后端 march.js 内存存储；
本网页端（原生客户端）经轮询拉取最新列表。
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W

STATUS_TEXT = {"marching": "行军中", "arrived": "已到达",
               "returning": "返回中", "returned": "已返回", "unknown": "未知"}

# 行军类型（5028 的 [0] 状态码 + [10] 锚点坐标判出来，见 capture-client/game_march.judge_state）
STATE_TEXT = {"garrison": "驻守", "retreat": "撤退", "march": "出征", "transfer": "调动"}
# 阵容指纹匹配结果（server/march_fp.js）
FP_TEXT = {"exact": "命中", "levelChange": "升级", "drifted": "变化",
           "spartan": "疑斯巴达", "unrecorded": "未记录", "unknown": "待匹配"}


def _fmt_remain(sec):
    """剩余秒数 → mm:ss（>1 小时 → h:mm:ss）。"""
    if sec is None:
        return "—"
    s = max(0, int(sec))
    h, m, ss = s // 3600, (s % 3600) // 60, s % 60
    if h:
        return "%d:%02d:%02d" % (h, m, ss)
    return "%02d:%02d" % (m, ss)


class BattlefieldPage(W.Page):
    title = "战场监控"
    subtitle = "5028 行军广播 · 实时队伍"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        # ---- 工具条 ----
        bar = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x")
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="搜索", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=22, font=T.F_BODY)
        e.pack(side="left", padx=(6, 12))
        e.bind("<Return>", lambda _ev: self._load())

        tk.Label(inner, text="类型", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_type = tk.StringVar(value="全部")
        W.combo(inner, ["全部", "出征", "调动", "撤退", "驻守"], width=7,
                textvariable=self.var_type).pack(side="left", padx=(6, 12))

        tk.Label(inner, text="状态", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_status = tk.StringVar(value="全部")
        W.combo(inner, ["全部", "行军中", "已到达", "返回中", "已返回"], width=8,
                textvariable=self.var_status).pack(side="left", padx=(6, 12))

        self.var_only = tk.BooleanVar(value=True)
        tk.Checkbutton(inner, text="只看未到达", variable=self.var_only,
                       bg=T.CARD, fg=T.INK2, selectcolor=T.CARD,
                       activebackground=T.CARD, font=T.F_SMALL,
                       command=self._load).pack(side="left", padx=(0, 12))

        W.primary_button(inner, "刷新", self._load).pack(side="left", padx=(0, 8))
        W.btn(inner, "清空", self._clear).pack(side="left")

        self.lbl_info = tk.Label(inner, text="—", bg=T.CARD, fg=T.INK3,
                                 font=T.F_SMALL)
        self.lbl_info.pack(side="right")

        # ---- 统计卡 ----
        stats = tk.Frame(outer, bg=T.BG)
        stats.pack(fill="x", pady=(10, 0))
        self.c_total = W.StatCard(stats, "实时队伍", "—", "支", T.BRAND)
        self.c_state = W.StatCard(stats, "出征/调动", "—", "", "#7c3aed")
        self.c_still = W.StatCard(stats, "撤退/驻守", "—", "", "#64748b")
        self.c_match = W.StatCard(stats, "已识别阵容", "—", "支", T.POS)
        self.c_speed = W.StatCard(stats, "面板均速", "—", "格/时", "#0e7490")
        self.c_evt = W.StatCard(stats, "5028 事件", "—", "条", T.CYAN)
        cards = (self.c_total, self.c_state, self.c_still, self.c_match,
                 self.c_speed, self.c_evt)
        for i, c in enumerate(cards):
            c.pack(side="left", fill="x", expand=True,
                   padx=(0, 10) if i < len(cards) - 1 else 0)

        # ---- 倍率图例（省得每次都要问「×3 是什么」）----
        legend = tk.Label(
            outer, anchor="w", justify="left", font=T.F_SMALL, bg=T.BG, fg=T.INK3,
            text="速度列是折算后的面板速度（可直接横向比）　·　调动 ×3（往己方据点运兵，可再叠加速）"
                 "　·　政令加速 ×1.43（时长 −30%）　·　夜间 ×0.5（00:00–06:00 出发，铁城雄兵除外）")
        legend.pack(fill="x", pady=(6, 0))

        # ---- 表格 ----
        tbl_card = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                            highlightbackground=T.LINE)
        tbl_card.pack(fill="both", expand=True, pady=(10, 0))
        W.section(tbl_card, "实时队伍", "按最近上报时间倒序")
        self.tbl = W.DataTable(tbl_card, [
            ("route", "路线", 150, "w"),
            ("stateText", "类型", 58, "center"),
            ("statusText", "状态", 68, "center"),
            ("remainText", "剩余", 82, "center"),
            ("speedText", "速度", 165, "e"),
            ("player", "玩家", 110, "w"),
            ("alliance", "同盟", 84, "w"),
            ("heroText", "阵容", 190, "w"),
            ("durability", "耐久", 60, "e"),
            ("idText", "ID", 100, "w"),
            ("timeText", "时间", 68, "center"),
        ], height=20)
        self.tbl.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        self._rows = []

    # ---------------- 数据 ----------------
    def on_show(self):
        if not self.loaded:
            self._load()

    def refresh(self):
        self._load()

    def _clear(self):
        if not self.app.require_login():
            return
        if not W.confirm(self, "清空当前所有实时行军数据？", danger=True):
            return
        self.busy(True)
        api = self.api

        def work():
            return api.post("/march/clear")

        def done(_d):
            self.busy(False)
            self._load()

        def fail(err):
            self.busy(False)
            self.toast("清空失败：%s" % getattr(err, "message", err), "err")

        W.run_async(self, work, done, fail)

    def _load(self):
        if not self.app.require_login():
            return
        self.busy(True)
        api = self.api
        kw = self.var_kw.get().strip()
        status_txt = self.var_status.get()
        type_txt = self.var_type.get()
        only = bool(self.var_only.get())
        status = {"行军中": "marching", "已到达": "arrived",
                  "返回中": "returning", "已返回": "returned"}.get(status_txt, "")
        state = {"出征": "march", "调动": "transfer",
                 "撤退": "retreat", "驻守": "garrison"}.get(type_txt, "")

        def work():
            return api.get_platform("/march/list", q=kw, status=status, state=state,
                                    onlyNotArrived="1" if only else "0")

        def done(d):
            self.busy(False)
            self.loaded = True
            items = (d or {}).get("items") or []

            # 统计：类型分布按后端的 state 字段；阵容命中用指纹匹配结果
            cnt = {"garrison": 0, "retreat": 0, "march": 0, "transfer": 0}
            fp_ok = 0
            for t in items:
                s = t.get("state")
                if s in cnt:
                    cnt[s] += 1
                k = t.get("fpKind")
                if k in ("exact", "levelChange", "drifted"):
                    fp_ok += 1
            self.c_total.set(len(items), "支")
            self.c_state.set("%d / %d" % (cnt["march"], cnt["transfer"]), "")
            self.c_still.set("%d / %d" % (cnt["retreat"], cnt["garrison"]), "")
            self.c_match.set(fp_ok, "支")
            self.c_evt.set((d or {}).get("count", len(items)), "条")
            # 面板均速：折算后的速度中位数（调动/加速/夜间都已还原，
            # 直接拿 speedHour 会被调动队拉到几百，看不出主力速度）
            sps = sorted(float(t["panelSpeed"]) for t in items
                         if t.get("panelSpeed"))
            med = sps[len(sps) // 2] if sps else None
            self.c_speed.set("%.1f" % med if med else "—", "格/时")

            rows = []
            for t in items:
                x = dict(t)
                x["route"] = "%s → %s" % (t.get("fromCoord") or "--",
                                          t.get("toCoord") or "--")
                x["stateText"] = STATE_TEXT.get(t.get("state"), t.get("state") or "—")
                x["statusText"] = STATUS_TEXT.get(t.get("status"), t.get("status") or "未知")
                heroes = t.get("heroes") or []
                fp_kind = t.get("fpKind")
                if heroes:
                    order = {"大营": 0, "中军": 1, "前锋": 2}
                    heroes = sorted(heroes, key=lambda h: order.get(h.get("position"), 9))
                    hero_txt = "  ".join(
                        "%s %s%s" % (h.get("position") or "", h.get("name") or "",
                                     (" Lv%d" % h["level"]) if h.get("level") else "")
                        for h in heroes)
                    # 有阵容才追加匹配状态（无阵容时那串文字本身就是状态，别重复）
                    if fp_kind and fp_kind != "unknown":
                        hero_txt += "  [%s]" % FP_TEXT.get(fp_kind, fp_kind)
                else:
                    hero_txt = FP_TEXT.get(fp_kind, "等待匹配")
                x["heroText"] = hero_txt
                x["durability"] = t.get("durability") if t.get("durability") is not None else "—"
                # 剩余时间：后端 /march/list 已按当前时间重算 remainSec
                remain = t.get("remainSec")
                if remain is None and t.get("arriveAt"):
                    import time as _t
                    remain = max(0, int(t["arriveAt"]) - int(_t.time()))
                pct = t.get("progress")
                x["remainText"] = _fmt_remain(remain) if remain is not None else "—"
                if remain is not None and pct is not None:
                    x["remainText"] += " %d%%" % round(float(pct) * 100)
                x["idText"] = t.get("marchId") or t.get("mainId") or t.get("id") or "--"
                # 行军速度：5028 本身没有速度字段，后端存的是换算后的**面板速度**
                #   panelSpeed = 实测 ÷（状态倍率 × 政令倍率 × 夜间倍率）
                #   调动 ×3、政令加速 ×1.43（时长 −30%）、夜间 ×0.5（00:00–06:00 出发）
                # 显示面板速度（可以横向比），倍率用中括号标出来。
                panel = t.get("panelSpeed")
                if panel is None:
                    panel = t.get("speedHour")
                    if panel is None and t.get("speedGpm"):
                        panel = float(t["speedGpm"]) * 60
                if panel:
                    txt = "%.1f 格/时" % float(panel)
                    marks = []
                    if (t.get("stateMul") or 1) > 1:
                        marks.append("×%d" % int(t["stateMul"]))
                    if (t.get("boostMul") or 1) > 1:
                        marks.append("加速×%.2f" % float(t["boostMul"]))
                    if t.get("nightMul") and float(t["nightMul"]) < 1:
                        marks.append("夜间×%.1f" % float(t["nightMul"]))
                    if t.get("speedTag") == "fast":
                        txt = "快 " + txt
                    if marks:
                        txt += "  " + " ".join(marks)
                    x["speedText"] = txt
                else:
                    x["speedText"] = "—"
                ts = t.get("ts") or 0
                try:
                    import datetime
                    x["timeText"] = datetime.datetime.fromtimestamp(ts / 1000.0).strftime("%H:%M:%S") if ts else "--"
                except Exception:
                    x["timeText"] = "--"
                rows.append(x)
            self.tbl.set_rows(rows)
            self._rows = rows
            self.lbl_info.configure(text="共 %d 支行军队伍" % len(items))

        def fail(err):
            self.busy(False)
            self.lbl_info.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(err, "message", err), "err")

        W.run_async(self, work, done, fail)
