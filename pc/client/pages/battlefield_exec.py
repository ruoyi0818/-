# -*- coding: utf-8 -*-
"""战场执行：把一段时间内的全部战报还原成可播放的战场态势。

对应后端 `server/battlefield_exec.js`（/api/battlefield/*）：
  GET  /exec/alliances    可选同盟
  POST /exec/overview     战场概览（多盟合并）
  POST /share             生成分享码
  POST /share/<tok>/accept 接受分享

页面能力：时间范围（精确到小时，最长 60 天）· 多同盟合并 · 双方损失 ·
        时间轴回放战线 · 逐人战报/翻地/被翻表格（点表头排序）· 分享与接受。
战场判定：同一天内 50 格范围内战报数 > 阈值（默认 50）。
"""

import datetime
import tkinter as tk
from tkinter import ttk

from .. import theme as T
from .. import widgets as W

CARD = getattr(T, "CARD", "#ffffff")
LINE = getattr(T, "LINE", "#e2e8f0")
INK = getattr(T, "INK", "#0c2a20")
INK2 = getattr(T, "INK2", "#355247")
INK3 = getattr(T, "INK3", "#64748b")
BG = getattr(T, "BG", "#f3faf6")
BRAND = getattr(T, "BRAND", "#16b978")
F_BODY = getattr(T, "F_BODY", ("Microsoft YaHei UI", 10))
F_SMALL = getattr(T, "F_SMALL", ("Microsoft YaHei UI", 9))
F_TITLE = getattr(T, "F_TITLE", ("Microsoft YaHei UI", 12, "bold"))
F_MONO = ("Consolas", 10)

OUR = "#ef4444"
ENEMY = "#16b978"


def _num(v):
    try:
        return "{:,}".format(int(v or 0))
    except Exception:
        return "—"


def _short(v):
    try:
        v = float(v or 0)
    except Exception:
        return "—"
    if abs(v) >= 1e8:
        return "%.2f 亿" % (v / 1e8)
    if abs(v) >= 1e4:
        return "%.1f 万" % (v / 1e4)
    return "{:,}".format(int(v))


class BattlefieldExecPage(W.Page):
    title = "战场执行"
    subtitle = "按时间段还原战场态势 · 多盟合并 · 战线回放"

    # ---------------- 构建 ----------------
    def build(self):
        outer = tk.Frame(self, bg=BG)
        outer.pack(fill="both", expand=True, padx=14, pady=(10, 12))

        # ---- 条件栏 ----
        bar = tk.Frame(outer, bg=CARD, highlightthickness=1, highlightbackground=LINE)
        bar.pack(fill="x")
        row = tk.Frame(bar, bg=CARD)
        row.pack(fill="x", padx=12, pady=8)

        now = datetime.datetime.now()
        tk.Label(row, text="开始", bg=CARD, fg=INK2, font=F_SMALL).pack(side="left")
        self.var_from = tk.StringVar(value=(now - datetime.timedelta(days=3)).strftime("%Y-%m-%d %H") + ":00")
        e1 = ttk.Entry(row, textvariable=self.var_from, width=17, font=F_BODY)
        e1.pack(side="left", padx=(5, 10))

        tk.Label(row, text="结束", bg=CARD, fg=INK2, font=F_SMALL).pack(side="left")
        self.var_to = tk.StringVar(value=now.strftime("%Y-%m-%d %H") + ":00")
        e2 = ttk.Entry(row, textvariable=self.var_to, width=17, font=F_BODY)
        e2.pack(side="left", padx=(5, 10))
        for e in (e1, e2):
            e.bind("<Return>", lambda _e: self._run())

        tk.Label(row, text="阈值", bg=CARD, fg=INK2, font=F_SMALL).pack(side="left")
        self.var_min = tk.StringVar(value="50")
        ttk.Entry(row, textvariable=self.var_min, width=5, font=F_BODY).pack(side="left", padx=(5, 10))

        W.primary_button(row, "生成战场", self._run).pack(side="left", padx=(0, 6))
        W.flat_button(row, "全选同盟", self._select_all).pack(side="left", padx=(0, 6))
        self.lbl_hint = tk.Label(row, text="最长 60 天 · 时间精确到小时", bg=CARD, fg=INK3, font=F_SMALL)
        self.lbl_hint.pack(side="left", padx=(8, 0))

        # 同盟多选
        self.aid_box = tk.Frame(bar, bg=CARD)
        self.aid_box.pack(fill="x", padx=12, pady=(0, 8))
        self.var_aids = {}

        # ---- 概览卡 ----
        cards = tk.Frame(outer, bg=BG)
        cards.pack(fill="x", pady=(10, 0))
        self.kpi = {}
        for key, label, color in (("reports", "战报总数", INK),
                                  ("ourLost", "我方损失", OUR),
                                  ("enemyLost", "敌方损失", ENEMY),
                                  ("exchange", "兵力交换比", INK),
                                  ("battlefields", "识别战场", INK),
                                  ("members", "参战人员", INK)):
            box = tk.Frame(cards, bg=CARD, highlightthickness=1, highlightbackground=LINE)
            box.pack(side="left", fill="x", expand=True, padx=(0, 8))
            tk.Label(box, text=label, bg=CARD, fg=INK3, font=F_SMALL).pack(anchor="w", padx=12, pady=(8, 0))
            lab = tk.Label(box, text="—", bg=CARD, fg=color, font=F_TITLE)
            lab.pack(anchor="w", padx=12, pady=(0, 8))
            self.kpi[key] = lab

        # ---- 战线回放 ----
        stage = tk.Frame(outer, bg=CARD, highlightthickness=1, highlightbackground=LINE)
        stage.pack(fill="both", expand=True, pady=(10, 0))
        head = tk.Frame(stage, bg=CARD)
        head.pack(fill="x", padx=12, pady=(8, 4))
        tk.Label(head, text="战线演变", bg=CARD, fg=INK, font=F_TITLE).pack(side="left")
        self.lbl_clock = tk.Label(head, text="—", bg=CARD, fg=BRAND, font=F_MONO)
        self.lbl_clock.pack(side="left", padx=(10, 0))
        self.btn_play = W.flat_button(head, "▶ 播放", self._toggle_play)
        self.btn_play.pack(side="right")
        self.var_speed = tk.StringVar(value="1×")
        W.combo(head, ["0.5×", "1×", "2×", "4×"], width=5, textvariable=self.var_speed).pack(side="right", padx=(0, 8))

        self.canvas = tk.Canvas(stage, bg="#f7fcf9", highlightthickness=0, height=280)
        self.canvas.pack(fill="both", expand=True, padx=12, pady=(0, 6))
        self.canvas.bind("<Configure>", lambda _e: self._draw())

        self.var_idx = tk.IntVar(value=0)
        self.scale = tk.Scale(stage, from_=0, to=0, orient="horizontal",
                              variable=self.var_idx, showvalue=False,
                              bg=CARD, highlightthickness=0, troughcolor="#e6f2eb",
                              command=lambda _v: self._draw())
        self.scale.pack(fill="x", padx=12, pady=(0, 10))

        # ---- 成员表 ----
        tbox = tk.Frame(outer, bg=CARD, highlightthickness=1, highlightbackground=LINE)
        tbox.pack(fill="both", expand=True, pady=(10, 0))
        thead = tk.Frame(tbox, bg=CARD)
        thead.pack(fill="x", padx=12, pady=(8, 2))
        tk.Label(thead, text="成员战场数据", bg=CARD, fg=INK, font=F_TITLE).pack(side="left")
        tk.Label(thead, text="（点表头排序）", bg=CARD, fg=INK3, font=F_SMALL).pack(side="left", padx=(6, 0))

        cols = [("name", "成员", 110, "w"), ("union", "同盟", 130, "w"),
                ("reports", "战报", 60, "e"), ("flip", "翻地", 60, "e"),
                ("beFlipped", "被翻", 60, "e"), ("win", "胜", 50, "e"),
                ("lose", "负", 50, "e"), ("draw", "平", 50, "e"),
                ("ourLost", "我方损失", 100, "e"), ("enemyLost", "敌方损失", 100, "e")]
        self.table = W.DataTable(tbox, cols, height=11, export_name="战场执行_成员")
        self.table.pack(fill="both", expand=True, padx=10, pady=(0, 8))

        # ---- 分享 ----
        share = tk.Frame(outer, bg=BG)
        share.pack(fill="x", pady=(10, 0))
        W.primary_button(share, "生成分享码", self._make_share).pack(side="left")
        self.lbl_share = tk.Label(share, text="把当前战场快照发给别人（不含原始战报）", bg=BG, fg=INK3, font=F_SMALL)
        self.lbl_share.pack(side="left", padx=(10, 20))
        tk.Label(share, text="接受分享码", bg=BG, fg=INK2, font=F_SMALL).pack(side="left")
        self.var_code = tk.StringVar()
        ttk.Entry(share, textvariable=self.var_code, width=14, font=F_BODY).pack(side="left", padx=(6, 6))
        W.flat_button(share, "接受并合并", self._accept).pack(side="left")

        self.data = None
        self.frames = []
        self.playing = False
        self._after_id = None
        self.bounds = None

    # ---------------- 数据 ----------------
    def on_show(self):
        if not self.loaded:
            self.loaded = True
            self._load_alliances()

    def _load_alliances(self):
        if not getattr(self.api, "token", None):
            self.lbl_hint.configure(text="未登录：请先登录后再使用战场执行")
            return

        def work():
            return self.api.bfx_alliances() or {}

        def done(res):
            lst = (res or {}).get("alliances") or []
            for w in self.aid_box.winfo_children():
                w.destroy()
            self.var_aids = {}
            if not lst:
                tk.Label(self.aid_box, text="没有可查看的同盟", bg=CARD, fg=INK3, font=F_SMALL).pack(side="left")
                return
            for a in lst:
                aid = int(a.get("id") or 0)
                v = tk.BooleanVar(value=bool(a.get("isMine")) or len(lst) == 1)
                self.var_aids[aid] = v
                label = "%s（%s 报）" % (a.get("name") or ("同盟 #%d" % aid), _num(a.get("reports")))
                tk.Checkbutton(self.aid_box, text=label, variable=v, bg=CARD, fg=INK2,
                               selectcolor=CARD, activebackground=CARD,
                               font=F_SMALL).pack(side="left", padx=(0, 12))

        W.run_async(self, work, done)

    def _select_all(self):
        on = not all(v.get() for v in self.var_aids.values()) if self.var_aids else False
        for v in self.var_aids.values():
            v.set(on)

    def _run(self):
        if not getattr(self.api, "token", None):
            self.toast("请先登录", "warn")
            return
        frm = (self.var_from.get() or "").strip()
        to = (self.var_to.get() or "").strip()
        if len(frm) < 13 or len(to) < 13:
            self.toast("时间格式：YYYY-MM-DD HH:00", "warn")
            return
        aids = [aid for aid, v in self.var_aids.items() if v.get()]
        if not aids:
            self.toast("请至少选择一个同盟", "warn")
            return
        try:
            t0 = datetime.datetime.strptime(frm[:13], "%Y-%m-%d %H")
            t1 = datetime.datetime.strptime(to[:13], "%Y-%m-%d %H")
        except Exception:
            self.toast("时间格式：YYYY-MM-DD HH:00", "warn")
            return
        if t1 <= t0:
            self.toast("结束时间要晚于开始时间", "warn")
            return
        if (t1 - t0).total_seconds() > 60 * 86400:
            self.toast("时间范围最长 60 天", "warn")
            return
        try:
            mn = max(5, min(2000, int(self.var_min.get() or 50)))
        except Exception:
            mn = 50

        body = {"from": frm[:13] + ":00", "to": to[:13] + ":59", "aids": aids, "minReports": mn}
        self.lbl_hint.configure(text="正在扫描战报并识别战场…")
        self.busy(True)

        def work():
            return self.api.bfx_overview(body)

        def done(res):
            self.busy(False)
            self.data = res or {}
            self.frames = self.data.get("timeline") or []
            self.scale.configure(to=max(0, len(self.frames) - 1))
            self.var_idx.set(0)
            self._fill_kpi()
            self._fill_table()
            self.bounds = None
            self._draw()
            self.lbl_hint.configure(
                text="%s ~ %s · %d 帧 · 判定：50 格内 > %d 报/天" %
                     (self.data.get("range", {}).get("from", "")[:16],
                      self.data.get("range", {}).get("to", "")[:16],
                      len(self.frames), mn))

        def fail(err):
            self.busy(False)
            self.lbl_hint.configure(text="加载失败：%s" % err)
            self.toast(str(err), "error")

        W.run_async(self, work, done, fail)

    def _fill_kpi(self):
        t = (self.data or {}).get("totals") or {}
        ex = t.get("exchange")
        self.kpi["reports"].configure(text=_num(t.get("reports")))
        self.kpi["ourLost"].configure(text=_short(t.get("ourLost")))
        self.kpi["enemyLost"].configure(text=_short(t.get("enemyLost")))
        self.kpi["exchange"].configure(text="我方无损" if ex is None else ("%.2f" % float(ex)))
        self.kpi["battlefields"].configure(text=_num(t.get("battlefields")))
        self.kpi["members"].configure(text=_num(t.get("members")))

    def _fill_table(self):
        rows = []
        for p in ((self.data or {}).get("players") or []):
            rows.append({
                "name": p.get("name") or "",
                "union": p.get("union") or "—",
                "reports": int(p.get("reports") or 0),
                "flip": int(p.get("flip") or 0),
                "beFlipped": int(p.get("beFlipped") or 0),
                "win": int(p.get("win") or 0),
                "lose": int(p.get("lose") or 0),
                "draw": int(p.get("draw") or 0),
                "ourLost": int(p.get("ourLost") or 0),
                "enemyLost": int(p.get("enemyLost") or 0),
            })
        try:
            self.table.set_rows(rows)
        except Exception:
            pass

    # ---------------- 绘制 ----------------
    def _bounds(self):
        bf = (self.data or {}).get("battlefields") or []
        if not bf:
            return (0, 0, 100, 100)
        x0 = min(b.get("x0", 0) for b in bf)
        y0 = min(b.get("y0", 0) for b in bf)
        x1 = max(b.get("x1", 0) for b in bf)
        y1 = max(b.get("y1", 0) for b in bf)
        mx = max(12, (x1 - x0) * 0.08)
        my = max(12, (y1 - y0) * 0.08)
        return (x0 - mx, y0 - my, x1 + mx, y1 + my)

    def _draw(self):
        c = self.canvas
        c.delete("all")
        if not self.frames:
            c.create_text(20, 20, anchor="nw", fill=INK3,
                          text="尚无数据：选择时间范围与同盟后点「生成战场」", font=F_SMALL)
            return
        w = max(200, c.winfo_width())
        h = max(160, c.winfo_height())
        x0, y0, x1, y1 = self.bounds or self._bounds()
        span_x = max(1.0, x1 - x0)
        span_y = max(1.0, y1 - y0)
        scale = min((w - 24) / span_x, (h - 24) / span_y)
        ox = (w - span_x * scale) / 2 - x0 * scale
        oy = (h - span_y * scale) / 2 - y0 * scale

        def X(x):
            return ox + x * scale

        def Y(y):
            return oy + y * scale

        step = 100 if span_x > 900 else 50 if span_x > 400 else 25
        gx = int(x0 // step) * step
        while gx <= x1:
            c.create_line(X(gx), Y(y0), X(gx), Y(y1), fill="#e8f3ed")
            gx += step
        gy = int(y0 // step) * step
        while gy <= y1:
            c.create_line(X(x0), Y(gy), X(x1), Y(gy), fill="#e8f3ed")
            gy += step

        for b in (self.data or {}).get("battlefields") or []:
            c.create_rectangle(X(b.get("x0", 0)), Y(b.get("y0", 0)),
                               X(b.get("x1", 0)), Y(b.get("y1", 0)),
                               outline="#8ad9b6", dash=(5, 4))
            c.create_text(X(b.get("x0", 0)) + 4, Y(b.get("y0", 0)) - 8, anchor="w",
                          text="战场 #%s · %s 报" % (b.get("pid"), b.get("reports")),
                          fill="#0f7a52", font=("Microsoft YaHei UI", 8))

        idx = int(self.var_idx.get() or 0)
        idx = max(0, min(idx, len(self.frames) - 1))

        # 历史轨迹
        for i in range(1, idx + 1):
            a = (self.frames[i - 1].get("centers") or [])
            b2 = (self.frames[i].get("centers") or [])
            if not a or not b2:
                continue
            c.create_line(X(a[0][1]), Y(a[0][2]), X(b2[0][1]), Y(b2[0][2]), fill="#a9e3c8", width=2)

        cur = self.frames[idx]
        for p in cur.get("pts") or []:
            n = p[2] if len(p) > 2 else 1
            r = min(20, 3 + (n ** 0.5) * 2.2)
            c.create_oval(X(p[0]) - r, Y(p[1]) - r, X(p[0]) + r, Y(p[1]) + r,
                          fill="#f7c9c9", outline="")
            c.create_oval(X(p[0]) - r * .4, Y(p[1]) - r * .4, X(p[0]) + r * .4, Y(p[1]) + r * .4,
                          fill=OUR, outline="")
        for cen in cur.get("centers") or []:
            c.create_oval(X(cen[1]) - 6, Y(cen[2]) - 6, X(cen[1]) + 6, Y(cen[2]) + 6, fill=ENEMY, outline="")

        self.lbl_clock.configure(text=str(cur.get("t", "")).replace("T", " ") +
                                 "   战报 %s   我损 %s   敌损 %s" %
                                 (_num(cur.get("n")), _short(cur.get("ourLost")), _short(cur.get("enemyLost"))))

    # ---------------- 播放 ----------------
    def _toggle_play(self):
        if self.playing:
            self.playing = False
            if self._after_id:
                try:
                    self.after_cancel(self._after_id)
                except Exception:
                    pass
                self._after_id = None
            self.btn_play.configure(text="▶ 播放")
            return
        if not self.frames:
            return
        self.playing = True
        self.btn_play.configure(text="❚❚ 暂停")
        self._tick()

    def _tick(self):
        if not self.playing:
            return
        speed = {"0.5×": 1500, "1×": 900, "2×": 450, "4×": 200}.get(self.var_speed.get(), 900)
        nxt = int(self.var_idx.get() or 0) + 1
        if nxt >= len(self.frames):
            self.playing = False
            self.btn_play.configure(text="▶ 播放")
            return
        self.var_idx.set(nxt)
        self._draw()
        self._after_id = self.after(speed, self._tick)

    # ---------------- 分享 ----------------
    def _make_share(self):
        if not self.data:
            self.toast("先生成战场数据", "warn")
            return
        aids = [aid for aid, v in self.var_aids.items() if v.get()]
        body = {"from": self.var_from.get()[:13] + ":00",
                "to": self.var_to.get()[:13] + ":59",
                "aids": aids, "minReports": int(self.var_min.get() or 50)}
        self.lbl_share.configure(text="正在生成分享码…")

        def work():
            return self.api.bfx_share(body)

        def done(res):
            tok = (res or {}).get("token") or ""
            self.lbl_share.configure(text="分享码：%s（有效期至 %s）" % (tok, str((res or {}).get("expiresAt", ""))[:10]))
            try:
                self.clipboard_clear()
                self.clipboard_append(tok)
                self.toast("分享码已复制到剪贴板", "ok")
            except Exception:
                pass

        def fail(err):
            self.lbl_share.configure(text="生成失败：%s" % err)

        W.run_async(self, work, done, fail)

    def _accept(self):
        code = (self.var_code.get() or "").strip().upper()
        if not code:
            self.toast("请输入分享码", "warn")
            return
        self.lbl_share.configure(text="正在接受分享…")

        def work():
            return self.api.bfx_accept(code)

        def done(_res):
            self.lbl_share.configure(text="已接受分享码 %s，重新生成即可合并" % code)
            self.toast("已接受分享，正在合并…", "ok")
            self._run()

        def fail(err):
            self.lbl_share.configure(text="接受失败：%s" % err)

        W.run_async(self, work, done, fail)
