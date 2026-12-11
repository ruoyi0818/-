# -*- coding: utf-8 -*-
"""原生战斗回放：把后端返回的逐条战斗日志映射成 Canvas 动画。

引擎日志里每个条目都带 uid / sourceUid / amount / remaining，
所以「谁打谁、掉了多少兵」都能精确还原，不需要再算一遍战斗。
动画全部由 tkinter Canvas 绘制，没有任何网页或第三方渲染库。
"""

import tkinter as tk

from tkinter import ttk

from . import theme as T
from . import widgets as W


DMG_COLOR = {
    "phys": T.WARN,
    "strat": T.CYAN,
    "active": T.WARN,
    "dot": "#7c3aed",
    "heal": "#0f7a52",
    "true": T.GOLD,
}

# 每类条目的基础停留时间（×1 速度，单位毫秒）
STEP_MS = {
    "action": 170,
    "attack": 130,
    "normal": 230,
    "active": 260,
    "chase": 200,
    "dot": 190,
    "damage": 230,
    "dodge": 200,
    "tactic": 240,
    "buff": 60,
    "summary": 420,
    "end": 900,
    "text": 50,
}
DAMAGE_KINDS = ("normal", "active", "chase", "dot", "damage")


def _fmt(n):
    try:
        return "{:,}".format(int(n))
    except Exception:
        return str(n)


def build_steps(log):
    """日志 → 可播放的步骤序列（跳过准备回合，避免开播先等半分钟）。"""
    steps = []
    for block in log or []:
        bkind = block.get("kind")
        if bkind == "prep":
            continue
        for e in block.get("entries") or []:
            k = e.get("kind") or "text"
            if k in ("team", "unit", "facility", "faction", "systemBonus",
                     "system", "speed", "final"):
                continue
            if bkind == "prepDone":
                continue
            st = {
                "kind": k,
                "text": e.get("text") or "",
                "uid": e.get("uid"),
                "source": e.get("sourceUid"),
                "target": e.get("targetUid") or e.get("uid"),
                "side": e.get("side"),
                "amount": e.get("amount"),
                "remaining": e.get("remaining"),
                "crit": bool(e.get("crit")),
                "evaded": bool(e.get("evaded")),
                "dtype": e.get("damageType"),
                "round": block.get("round") or 0,
                "block": bkind,
                "ms": STEP_MS.get(k, 60),
            }
            if k == "summary":
                st["ms"] = STEP_MS["summary"]
            if k == "end":
                st["winner"] = e.get("winner")
            steps.append(st)
    return steps


class ReplayWindow(tk.Toplevel):
    """独立回放窗口：上 3 下 3 的武将卡 + 中央特效 + 右侧战报流。"""

    CARD_H = 118

    def __init__(self, parent, replay, title="战斗回放", on_analyze=None):
        tk.Toplevel.__init__(self, parent)
        self.title(title)
        self.configure(bg=T.BG)
        self.geometry("1120x740")
        self.minsize(940, 640)
        self.transient(parent.winfo_toplevel())

        self.replay = replay or {}
        self.steps = build_steps(self.replay.get("log") or [])
        self.speed = 2.0
        self.playing = False
        self.idx = 0
        self._job = None
        self._effects = []
        self._on_analyze = on_analyze
        self._finished = False
        self._action_text = ""

        self._init_units()
        self._build()
        self._render()
        self._sync_progress()
        self.after(220, self.play)

    # ---------------- 状态 ----------------
    def _init_units(self):
        teams = self.replay.get("teams") or {}
        self.units = {}
        for side in ("A", "B"):
            team = teams.get(side) or {}
            for h in team.get("heroes") or []:
                self.units[h["uid"]] = {
                    "uid": h["uid"],
                    "side": side,
                    "name": h.get("name") or "?",
                    "pos": h.get("posName") or "",
                    "troop": h.get("troopName") or "",
                    "level": h.get("level"),
                    "init": int(h.get("initialTroops") or 1),
                    "troops": int(h.get("initialTroops") or 1),
                    "dead": False,
                    "tactics": [t.get("name") for t in (h.get("tactics") or [])][:3],
                    "badges": [],
                }
        self.team_name = {
            "A": ((teams.get("A") or {}).get("name") or "攻方"),
            "B": ((teams.get("B") or {}).get("name") or "守方"),
        }
        self.team_init = {
            "A": sum(u["init"] for u in self.units.values() if u["side"] == "A") or 1,
            "B": sum(u["init"] for u in self.units.values() if u["side"] == "B") or 1,
        }

    def _reset_units(self):
        for u in self.units.values():
            u["troops"] = u["init"]
            u["dead"] = False
            u["badges"] = []

    def _apply(self, st, visual=True):
        """把一个步骤作用到状态上；visual=False 用于拖动进度条时快进。"""
        k = st["kind"]
        uid = st.get("uid")
        u = self.units.get(uid)
        if k in DAMAGE_KINDS:
            if u is not None:
                if st.get("remaining") is not None:
                    try:
                        u["troops"] = max(0, int(st["remaining"]))
                    except Exception:
                        pass
                elif st.get("amount"):
                    u["troops"] = max(0, u["troops"] - int(st["amount"]))
                u["dead"] = u["troops"] <= 0
        elif k == "dodge":
            pass
        elif k == "buff" and u is not None:
            txt = (st.get("text") or "")
            for mark in ("获得", "进入"):
                if mark in txt:
                    seg = txt.split(mark, 1)[1]
                    seg = seg.split("，")[0].split("持续")[0].strip()
                    if seg and seg not in u["badges"]:
                        u["badges"] = (u["badges"] + [seg])[-2:]
                    break
        elif k == "summary":
            for x in self.units.values():
                x["badges"] = []

    # ---------------- 界面 ----------------
    def _build(self):
        head = tk.Frame(self, bg="#ffffff", highlightthickness=1,
                        highlightbackground=T.LINE)
        head.pack(fill="x")
        pad = tk.Frame(head, bg="#ffffff")
        pad.pack(fill="x", padx=16, pady=9)

        tk.Label(pad, text="战斗回放", bg="#ffffff", fg=T.INK,
                 font=(T.FONT, 12, "bold")).pack(side="left")
        self.lbl_meta = tk.Label(pad, text="", bg="#ffffff", fg=T.INK2,
                                 font=T.F_SMALL)
        self.lbl_meta.pack(side="left", padx=(10, 0))
        self.lbl_round = tk.Label(pad, text="准备", bg=T.BRAND_L, fg=T.BRAND_D,
                                  font=T.F_TINY, padx=8, pady=2)
        self.lbl_round.pack(side="right")

        main = tk.Frame(self, bg=T.BG)
        main.pack(fill="both", expand=True, padx=12, pady=(10, 0))

        # 左侧：战场
        left = tk.Frame(main, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)

        self.canvas = tk.Canvas(left, bg=T.CARD, highlightthickness=0, bd=0)
        self.canvas.pack(fill="both", expand=True, padx=2, pady=2)
        self.canvas.bind("<Configure>", lambda e: self._render())

        # 控制条
        ctrl = tk.Frame(left, bg=T.CARD)
        ctrl.pack(fill="x", padx=12, pady=(0, 10))

        self.btn_play = W.primary_button(ctrl, "暂停", self.toggle)
        self.btn_play.pack(side="left")
        W.btn(ctrl, "重播", self.replay_from_start).pack(side="left", padx=(8, 0))

        sp = tk.Frame(ctrl, bg=T.CARD)
        sp.pack(side="left", padx=(16, 0))
        tk.Label(sp, text="速度", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(0, 4))
        self.speed_btns = {}
        for n in (1, 2, 3, 5):
            b = tk.Label(sp, text="×%d" % n, bg=T.CARD, fg=T.INK2,
                         font=T.F_TINY, padx=7, pady=2, cursor="hand2")
            b.pack(side="left", padx=1)
            b.bind("<Button-1>", lambda e, v=n: self.set_speed(float(v)))
            self.speed_btns[n] = b
        self.set_speed(self.speed)

        self.prog = ttk.Scale(ctrl, from_=0, to=max(1, len(self.steps) - 1),
                              orient="horizontal", command=self._on_scale)
        self.prog.pack(side="left", fill="x", expand=True, padx=(16, 10))
        self.lbl_prog = tk.Label(ctrl, text="0 / 0", bg=T.CARD, fg=T.INK3,
                                 font=T.F_TINY, width=11)
        self.lbl_prog.pack(side="left")

        # 右侧：战报流
        right = tk.Frame(main, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE, width=328)
        right.pack(side="left", fill="both", padx=(10, 0))
        right.pack_propagate(False)

        W.section(right, "战斗过程", "与左侧动画同步")
        box = tk.Frame(right, bg=T.CARD)
        box.pack(fill="both", expand=True, padx=10, pady=(0, 10))
        self.log = tk.Text(box, wrap="word", bd=0, relief="flat", bg=T.CARD,
                           fg=T.INK2, font=(T.FONT, 8), padx=8, pady=6,
                           state="disabled", spacing1=1, spacing3=1)
        sb = ttk.Scrollbar(box, orient="vertical", command=self.log.yview)
        self.log.configure(yscrollcommand=sb.set)
        self.log.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")
        self.log.tag_configure("round", foreground=T.BRAND_D,
                               font=(T.FONT, 8, "bold"), spacing1=6)
        self.log.tag_configure("hit", foreground=T.INK)
        self.log.tag_configure("crit", foreground=T.WARN, font=(T.FONT, 8, "bold"))
        self.log.tag_configure("skill", foreground="#7c3aed")
        self.log.tag_configure("end", foreground=T.GOLD, font=(T.FONT, 9, "bold"))
        self.log.tag_configure("dim", foreground=T.INK3)

        self._prefill_prep()

    def _prefill_prep(self):
        """准备回合不参与动画，但战报流里保留完整文字。"""
        lines = []
        for block in self.replay.get("log") or []:
            if block.get("kind") != "prep":
                continue
            for e in block.get("entries") or []:
                if e.get("kind") in ("team",):
                    lines.append((e.get("text") or "", "round"))
                elif e.get("kind") in ("unit", "tactic"):
                    lines.append((e.get("text") or "", "dim"))
        self._push_lines(lines, reset=True)

    # ---------------- 日志面板 ----------------
    def _push_lines(self, lines, reset=False):
        self.log.configure(state="normal")
        if reset:
            self.log.delete("1.0", "end")
        for text, tag in lines:
            self.log.insert("end", text + "\n", tag)
        self.log.see("end")
        self.log.configure(state="disabled")

    def _line_of(self, st):
        k = st["kind"]
        txt = st.get("text") or ""
        if k == "summary":
            return (txt, "round")
        if k == "end":
            return (txt, "end")
        if k == "tactic":
            return (txt, "skill")
        if k in DAMAGE_KINDS:
            return (txt, "crit" if st.get("crit") else "hit")
        if k == "action":
            return (txt, "dim")
        return (txt, "hit")

    # ---------------- 渲染 ----------------
    def _layout(self):
        w = self.canvas.winfo_width()
        h = self.canvas.winfo_height()
        margin = 16
        gap = 10
        cw = max(120, (w - margin * 2 - gap * 2) / 3.0)
        ch = self.CARD_H
        top_y = 62
        bot_y = h - 62 - ch
        return w, h, margin, gap, cw, ch, top_y, bot_y

    def _card_rect(self, uid):
        w, h, margin, gap, cw, ch, top_y, bot_y = self._layout()
        u = self.units.get(uid)
        if not u:
            return None
        idx = u.get("_idx", 0)
        x0 = margin + idx * (cw + gap)
        y0 = top_y if u["side"] == "A" else bot_y
        return x0, y0, x0 + cw, y0 + ch

    def _render(self):
        c = self.canvas
        c.delete("all")
        w, h, margin, gap, cw, ch, top_y, bot_y = self._layout()
        if w < 100 or h < 100:
            return

        # 按位置排序：大营在上（A 方），B 方镜像
        for side in ("A", "B"):
            lst = [u for u in self.units.values() if u["side"] == side]
            order = {"大营": 0, "中军": 1, "前锋": 2}
            lst.sort(key=lambda x: (order.get(x["pos"], 3), x["name"]))
            for i, u in enumerate(lst[:3]):
                u["_idx"] = i

        # 顶部比分条
        self._draw_team_header(c, w, "A", margin, 8, top_y - 10)
        self._draw_team_header(c, w, "B", margin, h - 30, bot_y + ch + 4, align_bottom=True)

        # 中央分隔：淡 VS 水印 + 当前行动说明
        cy = (top_y + ch + bot_y) / 2.0
        c.create_line(margin, cy, w - margin, cy, fill="#eef4f0", dash=(4, 6))
        c.create_text(w / 2, cy - 6, text="VS", fill="#eff5f1",
                      font=(T.FONT, 30, "bold"))
        if self._action_text and not self._finished:
            c.create_text(w / 2, cy + 26, text=self._action_text[:46],
                          fill=T.INK2, font=(T.FONT, 9), width=int(w * 0.62),
                          justify="center")

        for u in sorted(self.units.values(), key=lambda x: (x["side"], x.get("_idx", 0))):
            self._draw_card(c, u)

        # 结果覆盖
        if self._finished:
            self._draw_result(c, w, h)

    def _draw_team_header(self, c, w, side, margin, y, bottom, align_bottom=False):
        name = self.team_name.get(side) or ("攻方" if side == "A" else "守方")
        color = T.BRAND_D if side == "A" else T.WARN
        bg = T.BRAND_L if side == "A" else T.WARN_L
        tag = "攻方" if side == "A" else "守方"
        troops = sum(u["troops"] for u in self.units.values() if u["side"] == side)
        init = self.team_init.get(side) or 1

        c.create_rectangle(margin, y, margin + 42, y + 18, fill=bg, outline="")
        c.create_text(margin + 21, y + 9, text=tag, fill=color,
                      font=(T.FONT, 7, "bold"))
        if name != tag:
            c.create_text(margin + 50, y + 9, text=name[:12], anchor="w", fill=T.INK,
                          font=(T.FONT, 9, "bold"))
        c.create_text(w - margin, y + 9, text="兵力 %s / %s" % (_fmt(troops), _fmt(init)),
                      anchor="e", fill=T.INK2, font=(T.FONT, 7))
        # 队伍总兵力条
        bw = w - margin * 2
        ratio = max(0.0, min(1.0, troops / float(init)))
        c.create_rectangle(margin, y + 21, margin + bw, y + 25, fill="#f1f6f3", outline="")
        if ratio > 0:
            c.create_rectangle(margin, y + 21, margin + bw * ratio, y + 25,
                               fill=color, outline="")

    def _draw_card(self, c, u):
        rect = self._card_rect(u["uid"])
        if not rect:
            return
        x0, y0, x1, y1 = rect
        is_a = u["side"] == "A"
        dead = u["troops"] <= 0
        edge = T.BRAND_L2 if is_a else "#fbe6d9"
        bgc = "#ffffff" if not dead else "#f7f7f6"
        if u.get("_acting"):
            edge = T.BRAND if is_a else T.WARN
        lw = 2 if u.get("_acting") else 1
        c.create_rectangle(x0, y0, x1, y1, fill=bgc, outline=edge, width=lw)

        # 名字 + 位置
        c.create_text(x0 + 10, y0 + 13, text=u["name"][:8], anchor="w",
                      fill=T.INK if not dead else T.INK3,
                      font=(T.FONT, 10, "bold"))
        c.create_text(x1 - 10, y0 + 13, text="%s · Lv.%s" % (u["pos"], u.get("level") or ""),
                      anchor="e", fill=T.INK3, font=(T.FONT, 7))

        # 兵种
        c.create_text(x0 + 10, y0 + 30, text=u.get("troop") or "", anchor="w",
                      fill=T.INK2, font=(T.FONT, 7))

        # 血条
        bx0, bx1 = x0 + 10, x1 - 10
        by = y0 + 42
        ratio = max(0.0, min(1.0, u["troops"] / float(max(1, u["init"]))))
        c.create_rectangle(bx0, by, bx1, by + 9, fill="#f1f6f3", outline="")
        if ratio > 0:
            fill = T.BRAND if ratio > 0.5 else (T.GOLD if ratio > 0.22 else T.WARN)
            c.create_rectangle(bx0, by, bx0 + (bx1 - bx0) * ratio, by + 9,
                               fill=fill, outline="")
        c.create_text(bx0, by + 19, text=_fmt(u["troops"]), anchor="w",
                      fill=T.INK if not dead else T.INK3, font=(T.FONT, 8, "bold"))
        c.create_text(bx1, by + 19, text="%d%%" % int(round(ratio * 100)), anchor="e",
                      fill=T.INK3, font=(T.FONT, 7))

        # 战法名
        tact = u.get("tactics") or []
        if tact:
            c.create_text(x0 + 10, y1 - 10, text=" / ".join(tact)[:24], anchor="w",
                          fill=T.INK3, font=(T.FONT, 7))

        # 状态徽章
        badges = u.get("badges") or []
        for i, b in enumerate(badges[:2]):
            tw = min(74, 8 + len(b) * 7)
            bx = x1 - 10 - tw - i * (tw + 4) - 2
            byy = y1 - 18
            c.create_rectangle(bx, byy, bx + tw, byy + 14, fill=T.GOLD_L, outline="")
            c.create_text(bx + tw / 2, byy + 7, text=b[:6], fill=T.GOLD,
                          font=(T.FONT, 6))

        if dead:
            c.create_text((x0 + x1) / 2, (y0 + y1) / 2 - 4, text="溃败",
                          fill="#9aa8a2", font=(T.FONT, 14, "bold"))

    def _draw_result(self, c, w, h):
        winner = self.replay.get("winner")
        if winner == "A":
            txt, color = "%s 胜利" % self.team_name.get("A"), T.BRAND_D
        elif winner == "B":
            txt, color = "%s 胜利" % self.team_name.get("B"), T.WARN
        else:
            txt, color = "平局", T.GOLD
        bw, bh = 360, 118
        x0 = (w - bw) / 2
        y0 = (h - bh) / 2
        c.create_rectangle(x0, y0, x0 + bw, y0 + bh, fill="#ffffff",
                           outline=T.LINE, width=2)
        c.create_text(w / 2, y0 + 34, text=txt, fill=color,
                      font=(T.FONT, 17, "bold"))
        a_left = sum(u["troops"] for u in self.units.values() if u["side"] == "A")
        b_left = sum(u["troops"] for u in self.units.values() if u["side"] == "B")
        c.create_text(w / 2, y0 + 62,
                      text="%d 回合 · 剩余兵力 %s / %s" % (self.replay.get("rounds") or 0,
                                                    _fmt(a_left), _fmt(b_left)),
                      fill=T.INK2, font=T.F_SMALL)
        c.create_text(w / 2, y0 + 92,
                      text="点击下方「重播」可再看一次", fill=T.INK3, font=T.F_TINY)

    # ---------------- 播放控制 ----------------
    def play(self):
        if self._finished:
            self.replay_from_start()
            return
        self.playing = True
        try:
            self.btn_play.configure(text="暂停")
        except Exception:
            pass
        self._tick()

    def pause(self):
        self.playing = False
        if self._job:
            try:
                self.after_cancel(self._job)
            except Exception:
                pass
            self._job = None
        try:
            self.btn_play.configure(text="播放")
        except Exception:
            pass

    def toggle(self):
        if self.playing:
            self.pause()
        else:
            self.play()

    def set_speed(self, v):
        self.speed = max(0.5, float(v))
        for n, b in getattr(self, "speed_btns", {}).items():
            if abs(float(n) - self.speed) < 0.01:
                b.configure(bg=T.BRAND_L, fg=T.BRAND_D, font=(T.FONT, 7, "bold"))
            else:
                b.configure(bg=T.CARD, fg=T.INK2, font=T.F_TINY)

    def _tick(self):
        if not self.playing:
            return
        if self.idx >= len(self.steps):
            self._finish()
            return
        st = self.steps[self.idx]
        self._enter(st)
        self._render()
        self._push_lines([self._line_of(st)])
        self.idx += 1
        self._sync_progress()
        delay = max(25, int(st.get("ms", 60) / self.speed))
        self._job = self.after(delay, self._tick)

    def _enter(self, st):
        """进入某个步骤时的瞬时特效。"""
        for u in self.units.values():
            u.pop("_acting", None)
        k = st["kind"]
        if k == "action":
            u = self.units.get(st.get("uid"))
            if u:
                u["_acting"] = True
            self._action_text = (st.get("text") or "").replace("【", "").replace("】", "")
            self._set_round(st.get("round"))
        elif k == "attack":
            a = self.units.get(st.get("uid"))
            t = self.units.get(st.get("target") or st.get("targetUid"))
            if t:
                t["_acting"] = True
            self._arrow(a, t)
        elif k in DAMAGE_KINDS:
            self._float_damage(st)
        elif k == "dodge":
            self._float_text(st.get("uid"), "规避", "#64748b")
        elif k == "tactic":
            self._skill_banner(st.get("text") or "")
        elif k == "summary":
            self._set_round(st.get("round"))
            self._summary_banner(st.get("text") or "")
        elif k == "end":
            self._finish()

    def _set_round(self, r):
        try:
            self.lbl_round.configure(text=("第 %s 回合" % r) if r else "准备")
        except Exception:
            pass

    # ---------------- 特效 ----------------
    def _arrow(self, a, t):
        if not a or not t:
            return
        ra = self._card_rect(a["uid"])
        rt = self._card_rect(t["uid"])
        if not ra or not rt:
            return
        ax, ay = (ra[0] + ra[2]) / 2, (ra[1] + ra[3]) / 2
        tx, ty = (rt[0] + rt[2]) / 2, (rt[1] + rt[3]) / 2
        color = T.BRAND if a["side"] == "A" else T.WARN
        c = self.canvas
        c.create_line(ax, ay, tx, ty, fill=color, width=2, arrow="last",
                      arrowshape=(10, 12, 4), dash=(6, 4))

    def _float_damage(self, st, back=False):
        uid = st.get("uid")
        if not uid:
            return
        rect = self._card_rect(uid)
        if not rect:
            return
        if st.get("evaded"):
            self._float_text(uid, "规避", "#64748b")
            return
        amt = st.get("amount")
        if not amt:
            return
        sign = "+" if st.get("dtype") == "heal" else "-"
        txt = "%s%s" % (sign, _fmt(abs(int(amt))))
        if st.get("crit"):
            txt = "暴击 " + txt
        color = DMG_COLOR.get(st.get("dtype") or "phys", T.WARN)
        self._float_text(uid, txt, color, big=bool(st.get("crit")))

    def _float_text(self, uid, text, color, big=False):
        rect = self._card_rect(uid)
        if not rect:
            return
        x = (rect[0] + rect[2]) / 2
        y = rect[1] + self.CARD_H * 0.42
        item = self.canvas.create_text(
            x, y, text=text, fill=color,
            font=(T.FONT, 12 if big else 10, "bold"), tags=("fx",))
        self.canvas.tag_raise(item)

        def step(i=0):
            if i >= 8 or not self.canvas.winfo_exists():
                try:
                    self.canvas.delete(item)
                except Exception:
                    pass
                return
            try:
                self.canvas.move(item, 0, -4)
                self.canvas.itemconfigure(item, fill=color)
            except Exception:
                return
            self.after(45, lambda: step(i + 1))

        step()

    def _skill_banner(self, text):
        import re
        m = re.search(r"【([^】]{1,14})】", text or "")
        if not m:
            return
        c = self.canvas
        w = c.winfo_width()
        h = c.winfo_height()
        item = c.create_text(w / 2, h / 2 + 12, text="【%s】" % m.group(1),
                             fill="#7c3aed", font=(T.FONT, 14, "bold"), tags=("fx",))
        bg = c.create_rectangle(w / 2 - 96, h / 2 - 8, w / 2 + 96, h / 2 + 32,
                                fill="#f5f0ff", outline="")
        c.tag_lower(bg, item)

        def kill():
            try:
                c.delete(item)
                c.delete(bg)
            except Exception:
                pass

        self.after(int(950 / max(1.0, self.speed)), kill)

    def _summary_banner(self, text):
        c = self.canvas
        w = c.winfo_width()
        h = c.winfo_height()
        item = c.create_text(w / 2, h / 2, text=text[:60], fill=T.INK2,
                             font=(T.FONT, 9), width=int(w * 0.5),
                             justify="center", tags=("fx",))

        def kill():
            try:
                c.delete(item)
            except Exception:
                pass

        self.after(int(900 / max(1.0, self.speed)), kill)

    def _finish(self):
        if self._finished:
            return
        self._finished = True
        self.playing = False
        try:
            self.btn_play.configure(text="重播")
        except Exception:
            pass
        self.idx = len(self.steps)
        self._sync_progress()
        self._render()
        # 战报流补上未播放的结尾条目
        rest = [self._line_of(s) for s in self.steps[self.idx:] if s.get("text")]
        if rest:
            self._push_lines(rest)

    # ---------------- 进度条 ----------------
    def _sync_progress(self):
        try:
            self.prog.set(min(self.idx, len(self.steps)))
        except Exception:
            pass
        try:
            self.lbl_prog.configure(text="%d / %d" % (self.idx, len(self.steps)))
        except Exception:
            pass

    def _on_scale(self, val):
        if not self.steps:
            return
        try:
            idx = int(float(val))
        except Exception:
            return
        if abs(idx - self.idx) < 2:
            return
        self._seek(idx)

    def _seek(self, idx):
        was = self.playing
        self.pause()
        self._reset_units()
        lines = []
        for s in self.steps[:idx]:
            self._apply(s, visual=False)
            if s.get("text"):
                lines.append(self._line_of(s))
        self.idx = max(0, min(idx, len(self.steps)))
        self._finished = False
        self._prefill_prep()
        self._push_lines(lines)
        self._render()
        self._sync_progress()
        if self.idx > 0:
            last = self.steps[min(self.idx, len(self.steps)) - 1]
            self._set_round(last.get("round"))
        if was:
            self.play()

    def replay_from_start(self):
        self.pause()
        self._reset_units()
        self.idx = 0
        self._finished = False
        self._prefill_prep()
        self._render()
        self._sync_progress()
        self._set_round(0)
        self.after(120, self.play)

    def destroy(self):
        self.pause()
        tk.Toplevel.destroy(self)
