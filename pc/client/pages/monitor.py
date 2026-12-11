# -*- coding: utf-8 -*-
"""监视器：建设倒计时 / 政令计时 / 资源计算 / 队伍倒计时 / 任务闹钟。

与网页端 web/platform.js 的 renderMonitor 同一套口径：
  · 状态结构 {builds, resources, order, tasks, hiddenBuilds, blockNames,
    syncAlliance, teams[5]}，PUT /api/platform/monitor 存服务端
  · 资源   数量 + 每小时产量，按「上次结算时刻 at」线性累加
  · 政令   每小时第 minute 分钟恢复 1 点，上限 cap
  · 建设   抓包快照 countdown 落成绝对截止时间，手动添加也可
  · 队伍   5 个槽位，状态「待命 / 行动 / 征兵 / 停留」，行动与征兵才倒计时
  · 闹钟   到点弹提示，状态存服务端

客户端快照（GET /api/platform/monitor）里的 builds / teams 会自动并入本地状态。
"""

import tkinter as tk
import time

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


MON_STATUSES = ["待命", "行动", "征兵", "停留"]
MON_RES = [("wood", "木头"), ("iron", "铁"), ("stone", "石头"), ("food", "粮食")]
# 客户端抓包快照的时效：超过 10 分钟视为过期，不再参与合并
MON_OCR_TTL = 600000


def _now_ms():
    return int(time.time() * 1000)


def _int(v, lo, hi, dft):
    try:
        n = int(round(float(v)))
    except (TypeError, ValueError):
        return dft
    return max(lo, min(hi, n))


def _dur(ms):
    """毫秒 → 「1天 02:03:04」/「02:03:04」。"""
    s = max(0, int(ms // 1000))
    d, s = divmod(s, 86400)
    h, s = divmod(s, 3600)
    m, sec = divmod(s, 60)
    hms = "%02d:%02d:%02d" % (h, m, sec)
    return ("%d天 %s" % (d, hms)) if d else hms


def _datetime(ms):
    t = time.localtime((int(ms or 0)) / 1000.0)
    return time.strftime("%m-%d %H:%M:%S", t)


def _norm_name(v):
    """武将名归一：只留中文与字母数字。"""
    out = []
    for ch in str(v or ""):
        if ("一" <= ch <= "鿿") or ch.isalnum():
            out.append(ch)
    return "".join(out)


def _defaults():
    res = {}
    for key, _label in MON_RES:
        res[key] = {"amount": 0, "rate": 0, "at": _now_ms()}
    return {
        "builds": [], "resources": res,
        "order": {"current": 0, "cap": 24, "minute": 53, "lastGrantAt": 0},
        "tasks": [], "hiddenBuilds": [], "blockNames": [], "syncAlliance": False,
        "teams": [{"name": "", "status": "待命", "deadline": None} for _ in range(5)],
    }


def _normalize(raw):
    """把服务端存下来的旧状态补齐成当前结构。"""
    out = _defaults()
    if not isinstance(raw, dict):
        return out
    if isinstance(raw.get("builds"), list):
        out["builds"] = [b for b in raw["builds"]
                         if isinstance(b, dict) and b.get("name") and b.get("deadline")]
    if isinstance(raw.get("blockNames"), list):
        seen = []
        for n in raw["blockNames"]:
            n = str(n or "").strip()[:20]
            if n and n not in seen:
                seen.append(n)
        out["blockNames"] = seen[:30]
    if isinstance(raw.get("hiddenBuilds"), list):
        now = _now_ms()
        out["hiddenBuilds"] = [h for h in raw["hiddenBuilds"]
                               if isinstance(h, dict) and h.get("name") and h.get("at")
                               and now - int(h["at"]) < 86400000]
    out["syncAlliance"] = bool(raw.get("syncAlliance"))
    if isinstance(raw.get("resources"), dict):
        for key, _label in MON_RES:
            r = raw["resources"].get(key) or {}
            out["resources"][key] = {
                "amount": max(0, float(r.get("amount") or 0)),
                "rate": max(0, float(r.get("rate") or 0)),
                "at": int(r.get("at") or _now_ms()),
            }
    if isinstance(raw.get("order"), dict):
        o = raw["order"]
        out["order"] = {
            "current": _int(o.get("current"), 0, 999, 0),
            "cap": _int(o.get("cap"), 1, 999, 24),
            "minute": _int(o.get("minute"), 0, 59, 53),
            "lastGrantAt": int(o.get("lastGrantAt") or 0),
        }
        if out["order"]["current"] > out["order"]["cap"]:
            out["order"]["current"] = out["order"]["cap"]
    if isinstance(raw.get("tasks"), list):
        out["tasks"] = [t for t in raw["tasks"]
                        if isinstance(t, dict) and t.get("name") and t.get("at")]
    if isinstance(raw.get("teams"), list):
        for i, t in enumerate(raw["teams"][:5]):
            if not isinstance(t, dict):
                continue
            out["teams"][i] = {
                "name": str(t.get("name") or "")[:12],
                "status": t.get("status") if t.get("status") in MON_STATUSES else "待命",
                "deadline": int(t["deadline"]) if t.get("deadline") else None,
            }
    return out


def _order_last_grant(now, minute):
    """上一次政令恢复的时刻（最近一个「每小时第 minute 分钟」）。"""
    lt = time.localtime(now / 1000.0)
    sec = lt.tm_min * 60 + lt.tm_sec
    base = now - sec * 1000
    cand = base + minute * 60000
    if cand > now:
        cand -= 3600000
    return int(cand)


class MonitorPage(W.Page):
    title = "监视器"
    subtitle = "建设倒计时 · 政令 · 资源 · 队伍 · 任务闹钟"

    def build(self):
        self.state = _defaults()
        self._hero_names = set()
        self._fired = set()
        self._ticker = None
        self._poll = None
        # 程序回填输入框时置位，避免 trace 回调把「回填」当成用户修改而反复存云端
        self._updating = False

        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        # 顶部：时钟 + 同步状态
        top = tk.Frame(outer, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        top.pack(fill="x")
        trow = tk.Frame(top, bg=T.CARD)
        trow.pack(fill="x", padx=14, pady=8)
        self.lbl_clock = tk.Label(trow, text="--", bg=T.CARD, fg=T.INK,
                                  font=(T.FONT, 12, "bold"))
        self.lbl_clock.pack(side="left")
        self.lbl_sync = tk.Label(trow, text="本机存储", bg=T.CARD, fg=T.INK3,
                                  font=T.F_SMALL)
        self.lbl_sync.pack(side="right")

        body = tk.Frame(outer, bg=T.BG)
        body.pack(fill="both", expand=True, pady=(10, 0))

        # 左列：建设 + 队伍
        left = tk.Frame(body, bg=T.BG)
        left.pack(side="left", fill="both", expand=True)

        # 建设倒计时
        bcard = tk.Frame(left, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        bcard.pack(fill="both", expand=True)
        W.section(bcard, "建设倒计时", "抓包快照与手动添加合并显示")
        add = tk.Frame(bcard, bg=T.CARD)
        add.pack(fill="x", padx=14, pady=(0, 6))
        self.var_bname = tk.StringVar()
        ttk.Entry(add, textvariable=self.var_bname, width=16, font=T.F_BODY).pack(side="left")
        self.var_bh = tk.StringVar()
        self.var_bm = tk.StringVar()
        self.var_bs = tk.StringVar()
        for var, w in ((self.var_bh, 4), (self.var_bm, 4), (self.var_bs, 4)):
            ttk.Entry(add, textvariable=var, width=w, font=T.F_BODY).pack(side="left", padx=(4, 0))
        tk.Label(add, text="时 分 秒", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(6, 0))
        W.primary_button(add, "添加", self._add_build).pack(side="left", padx=(8, 0))
        self.tbl_build = W.DataTable(bcard, [
            ("name", "建筑", 130, "w"),
            ("levelText", "等级", 60, "center"),
            ("deadlineText", "完成时间", 130, "w"),
            ("remainText", "剩余", 110, "e"),
        ], height=8, sortable=False, export_name="建设倒计时")
        self.tbl_build.pack(fill="both", expand=True, padx=10, pady=(0, 8))
        btns = tk.Frame(bcard, bg=T.CARD)
        btns.pack(fill="x", padx=14, pady=(0, 10))
        W.flat_button(btns, "删除选中", self._del_build).pack(side="left")

        # 队伍倒计时
        tcard = tk.Frame(left, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        tcard.pack(fill="both", expand=True, pady=(10, 0))
        W.section(tcard, "队伍倒计时", "行动 / 征兵 才计时；待命与停留不计时")
        grid = tk.Frame(tcard, bg=T.CARD)
        grid.pack(fill="x", padx=14, pady=(0, 8))
        self.team_vars = []
        for i in range(5):
            row = tk.Frame(grid, bg=T.CARD)
            row.pack(fill="x", pady=2)
            tk.Label(row, text="队伍%s" % "一二三四五"[i], bg=T.CARD, fg=T.INK2,
                     font=T.F_SMALL, width=6, anchor="w").pack(side="left")
            v_name = tk.StringVar()
            v_status = tk.StringVar(value="待命")
            v_time = tk.StringVar()
            e_name = ttk.Entry(row, textvariable=v_name, width=16, font=T.F_BODY)
            e_name.pack(side="left")
            cb = ttk.Combobox(row, values=MON_STATUSES, width=6, state="readonly",
                              textvariable=v_status, font=T.F_BODY)
            cb.pack(side="left", padx=(6, 0))
            e_time = ttk.Entry(row, textvariable=v_time, width=9, font=T.F_BODY)
            e_time.pack(side="left", padx=(6, 0))
            tk.Label(row, text="时:分:秒", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="left", padx=(4, 0))
            self.team_vars.append({"name": v_name, "status": v_status,
                                   "time": v_time, "remain": None, "finish": None,
                                   "time_entry": e_time})
            for var in (v_name, v_status, v_time):
                var.trace_add("write", lambda *_a, i=i: self._team_changed(i))
            e_time.bind("<FocusOut>", lambda e, i=i: self._team_changed(i))
        self.team_rows = {}
        for i in range(5):
            r = tk.Frame(grid, bg=T.CARD)
            r.pack(fill="x", pady=(0, 2))
            self.team_rows[i] = {
                "remain": tk.Label(r, text="待命中", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, anchor="w"),
                "finish": tk.Label(r, text="", bg=T.CARD, fg=T.INK3,
                                   font=T.F_TINY, anchor="w"),
            }
            self.team_rows[i]["remain"].pack(side="left")
            self.team_rows[i]["finish"].pack(side="left", padx=(10, 0))

        # 右列：政令 + 资源 + 闹钟
        right = tk.Frame(body, bg=T.BG, width=380)
        right.pack(side="left", fill="both", padx=(10, 0))
        right.pack_propagate(False)

        # 政令
        ocard = tk.Frame(right, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        ocard.pack(fill="x")
        W.section(ocard, "政令计时", "每小时定点恢复")
        ogrid = tk.Frame(ocard, bg=T.CARD)
        ogrid.pack(fill="x", padx=14, pady=(0, 6))
        self.var_ocur = tk.StringVar(value="0")
        self.var_ocap = tk.StringVar(value="24")
        self.var_omin = tk.StringVar(value="53")
        for label, var in (("当前", self.var_ocur), ("上限", self.var_ocap),
                           ("恢复分", self.var_omin)):
            tk.Label(ogrid, text=label, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                     anchor="w").pack(side="left")
            ttk.Entry(ogrid, textvariable=var, width=5, font=T.F_BODY).pack(
                side="left", padx=(4, 10))
            var.trace_add("write", lambda *_a: self._order_changed())
        self.lbl_order = tk.Label(ocard, text="", bg=T.CARD, fg=T.INK2,
                                  font=T.F_SMALL, anchor="w")
        self.lbl_order.pack(fill="x", padx=14, pady=(0, 10))

        # 资源
        rcard = tk.Frame(right, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        rcard.pack(fill="x", pady=(10, 0))
        W.section(rcard, "资源计算", "总量 = 基数 + 产量 × 小时")
        rg = tk.Frame(rcard, bg=T.CARD)
        rg.pack(fill="x", padx=14, pady=(0, 10))
        self.res_vars = {}
        for key, label in MON_RES:
            row = tk.Frame(rg, bg=T.CARD)
            row.pack(fill="x", pady=2)
            tk.Label(row, text=label, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                     width=5, anchor="w").pack(side="left")
            v_amt = tk.StringVar()
            v_rate = tk.StringVar()
            ttk.Entry(row, textvariable=v_amt, width=10, font=T.F_BODY).pack(side="left")
            tk.Label(row, text="数量", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="left", padx=(4, 8))
            ttk.Entry(row, textvariable=v_rate, width=8, font=T.F_BODY).pack(side="left")
            tk.Label(row, text="/小时", bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="left", padx=(4, 8))
            lbl = tk.Label(row, text="0", bg=T.CARD, fg=T.BRAND_D,
                           font=(T.FONT, 9, "bold"), anchor="e")
            lbl.pack(side="right")
            self.res_vars[key] = {"amt": v_amt, "rate": v_rate, "out": lbl}
            v_amt.trace_add("write", lambda *_a, k=key: self._res_changed(k))
            v_rate.trace_add("write", lambda *_a, k=key: self._res_changed(k))

        # 任务闹钟
        acard = tk.Frame(right, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE)
        acard.pack(fill="both", expand=True, pady=(10, 0))
        W.section(acard, "任务闹钟", "到点弹窗提醒")
        arow = tk.Frame(acard, bg=T.CARD)
        arow.pack(fill="x", padx=14, pady=(0, 6))
        self.var_tname = tk.StringVar()
        self.var_tat = tk.StringVar()
        ttk.Entry(arow, textvariable=self.var_tname, width=14, font=T.F_BODY).pack(side="left")
        ttk.Entry(arow, textvariable=self.var_tat, width=17, font=T.F_BODY).pack(
            side="left", padx=(6, 0))
        tk.Label(arow, text="任务名 / YYYY-MM-DD HH:MM", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(6, 0))
        W.primary_button(arow, "添加", self._add_task).pack(side="left", padx=(8, 0))
        self.tbl_task = W.DataTable(acard, [
            ("name", "任务", 120, "w"),
            ("atText", "时间", 130, "w"),
            ("remainText", "剩余", 90, "e"),
        ], height=8, sortable=False, export_name="任务闹钟")
        self.tbl_task.pack(fill="both", expand=True, padx=10, pady=(0, 6))
        abtns = tk.Frame(acard, bg=T.CARD)
        abtns.pack(fill="x", padx=14, pady=(0, 10))
        W.flat_button(abtns, "删除选中", self._del_task).pack(side="left")
        self.var_sync = tk.BooleanVar(value=False)
        ttk.Checkbutton(abtns, text="并入同盟任务", variable=self.var_sync).pack(
            side="left", padx=(12, 0))
        self.var_sync.trace_add("write", lambda *_a: self._sync_changed())

    # ---------------- 生命周期 ----------------
    def on_show(self):
        self._load()
        if self._ticker is None:
            self._ticker = self.after(1000, self._tick)
        if self._poll is None:
            self._poll = self.after(10000, self._poll_remote)

    def refresh(self):
        self._load()

    # ---------------- 加载 ----------------
    def _load(self):
        api = self.api

        def work():
            mon = api.monitor()
            heroes = api.hero_names()
            return mon, heroes

        def done(res):
            mon, heroes = res
            self.loaded = True
            self.state = _normalize((mon or {}).get("state"))
            names = (heroes or {}).get("names") or []
            if names:
                self._hero_names = set(_norm_name(n) for n in names)
            self._apply_remote_teams(mon or {})
            self._apply_remote_builds(mon or {})
            self._fill_inputs()
            self._render_builds()
            self._render_tasks()
            self._tick()

        def fail(e):
            self.toast("监视器数据加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _fill_inputs(self):
        self._updating = True
        try:
            for key, _label in MON_RES:
                r = self.state["resources"][key]
                self.res_vars[key]["amt"].set(str(int(r["amount"])))
                self.res_vars[key]["rate"].set(str(int(r["rate"])))
            o = self.state["order"]
            self.var_ocur.set(str(o["current"]))
            self.var_ocap.set(str(o["cap"]))
            self.var_omin.set(str(o["minute"]))
            self.var_sync.set(bool(self.state.get("syncAlliance")))
            for i in range(5):
                t = self.state["teams"][i]
                self.team_vars[i]["name"].set(t["name"])
                self.team_vars[i]["status"].set(t["status"])
        finally:
            self._updating = False

    # ---------------- 抓包快照合并 ----------------
    def _is_hero(self, name):
        if not self._hero_names:
            return True
        return _norm_name(name) in self._hero_names

    def _name_has_hero(self, name):
        clean = _norm_name(name)
        if not clean:
            return False
        for hero in self._hero_names:
            if hero and hero in clean:
                return True
        return False

    def _build_blocked(self, name):
        if self._name_has_hero(name):
            return True
        clean = _norm_name(name)
        for word in self.state.get("blockNames") or []:
            key = _norm_name(word)
            if key and key in clean:
                return True
        return False

    def _apply_remote_teams(self, mon):
        """把服务端推来的队伍快照并进 5 个槽位（客户端数据优先）。"""
        cards = mon.get("teams") or []
        if not cards:
            return
        now = _now_ms()
        for card in cards:
            hero = str(card.get("heroName") or card.get("displayName") or "").strip()
            status = card.get("status")
            if not hero or status not in MON_STATUSES:
                continue
            if not self._is_hero(hero):
                continue
            countdown = card.get("countdown")
            captured = now
            ut = card.get("updateTime")
            if ut:
                try:
                    parsed = time.mktime(time.strptime(str(ut), "%Y-%m-%d %H:%M:%S")) * 1000
                except Exception:
                    parsed = 0
                if parsed and parsed <= now + 60000 and now - parsed < 86400000:
                    captured = int(parsed)
            deadline = None
            if countdown is not None and status in ("行动", "征兵"):
                deadline = captured + int(countdown) * 1000
            slot = None
            for t in self.state["teams"]:
                if t["name"] and (t["name"] == hero or t["name"] == str(card.get("displayName") or "").strip()):
                    slot = t
                    break
            if slot is None:
                idx = int(card.get("seqIndex") or 0) - 1
                if 0 <= idx < len(self.state["teams"]):
                    slot = self.state["teams"][idx]
                else:
                    for t in self.state["teams"]:
                        if not t["name"]:
                            slot = t
                            break
            if slot is None:
                continue
            slot["name"] = hero[:12]
            slot["status"] = status
            slot["deadline"] = deadline

    def _apply_remote_builds(self, mon):
        """把服务端推来的建设快照并进本地列表。"""
        cards = mon.get("builds") or []
        if not cards:
            return
        now = _now_ms()
        hidden = self.state.get("hiddenBuilds") or []
        for card in cards:
            name = str(card.get("buildName") or card.get("name") or "").strip()[:20]
            countdown = card.get("countdown")
            if not name or countdown is None:
                continue
            try:
                countdown = int(countdown)
            except (TypeError, ValueError):
                continue
            if countdown < 0 or self._build_blocked(name):
                continue
            captured = now
            ut = card.get("updateTime")
            if ut:
                try:
                    parsed = time.mktime(time.strptime(str(ut), "%Y-%m-%d %H:%M:%S")) * 1000
                except Exception:
                    parsed = 0
                if parsed and parsed <= now + 60000:
                    if now - parsed > MON_OCR_TTL:
                        continue
                    captured = int(parsed)
            if any(h.get("name") == name and now - int(h.get("at") or 0) < MON_OCR_TTL
                   for h in hidden):
                continue
            deadline = captured + countdown * 1000
            slot = None
            for b in self.state["builds"]:
                if b["name"] == name:
                    slot = b
                    break
            if slot is None:
                self.state["builds"].append({
                    "id": str(_now_ms()) + str(len(self.state["builds"])),
                    "name": name, "deadline": deadline, "level": card.get("level")})
            else:
                slot["deadline"] = deadline
                if card.get("level") is not None:
                    slot["level"] = card.get("level")

    # ---------------- 交互 ----------------
    def _add_build(self):
        name = self.var_bname.get().strip()[:20]
        if not name:
            self.toast("请填写建筑名称", "err")
            return
        secs = (_int(self.var_bh.get(), 0, 999, 0) * 3600
                + _int(self.var_bm.get(), 0, 59, 0) * 60
                + _int(self.var_bs.get(), 0, 59, 0))
        if not secs:
            self.toast("请填写建设时间（时/分/秒）", "err")
            return
        deadline = _now_ms() + secs * 1000
        for b in self.state["builds"]:
            if b["name"] == name:
                b["deadline"] = deadline
                break
        else:
            self.state["builds"].append({
                "id": str(_now_ms()), "name": name, "deadline": deadline, "level": None})
        self.var_bname.set("")
        self.var_bh.set("")
        self.var_bm.set("")
        self.var_bs.set("")
        self._render_builds()
        self._save()

    def _del_build(self):
        row = self.tbl_build.selected()
        if not row:
            self.toast("先选一条建设记录", "info")
            return
        name = row.get("name")
        self.state["builds"] = [b for b in self.state["builds"] if b["name"] != name]
        # 手动删掉的建筑 10 分钟内不再被客户端快照加回来
        self.state.setdefault("hiddenBuilds", []).append({"name": name, "at": _now_ms()})
        self._render_builds()
        self._save()

    def _add_task(self):
        name = self.var_tname.get().strip()[:24]
        raw = self.var_tat.get().strip()
        if not name:
            self.toast("请填写任务名称", "err")
            return
        ts = self._parse_time(raw)
        if ts is None:
            self.toast("任务时间格式应为 YYYY-MM-DD HH:MM", "err")
            return
        self.state["tasks"].append({
            "id": str(_now_ms()) + str(len(self.state["tasks"])),
            "name": name, "at": ts, "src": "", "ref": "", "place": ""})
        self.var_tname.set("")
        self.var_tat.set("")
        self._render_tasks()
        self._save()

    def _del_task(self):
        row = self.tbl_task.selected()
        if not row:
            self.toast("先选一条闹钟", "info")
            return
        tid = row.get("_id")
        self.state["tasks"] = [t for t in self.state["tasks"] if t.get("id") != tid]
        self._render_tasks()
        self._save()

    def _parse_time(self, raw):
        if not raw:
            return None
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y/%m/%d %H:%M",
                    "%Y-%m-%d %H:%M:%S".replace(":", "-")):
            try:
                return int(time.mktime(time.strptime(raw, fmt)) * 1000)
            except Exception:
                continue
        return None

    def _team_changed(self, i):
        if self._updating:
            return
        v = self.team_vars[i]
        name = v["name"].get().strip()[:12]
        status = v["status"].get()
        if status not in MON_STATUSES:
            status = "待命"
        raw = v["time"].get().strip()
        deadline = None
        if name and status in ("行动", "征兵") and raw:
            parts = raw.split(":")
            try:
                nums = [int(p) for p in parts]
            except ValueError:
                nums = []
            if nums:
                h = nums[0]
                m = nums[1] if len(nums) > 1 else 0
                s = nums[2] if len(nums) > 2 else 0
                secs = h * 3600 + m * 60 + s
                if secs > 0:
                    deadline = _now_ms() + secs * 1000
        t = self.state["teams"][i]
        t["name"] = name
        t["status"] = status
        t["deadline"] = deadline
        self._save()

    def _res_changed(self, key):
        if self._updating:
            return
        r = self.state["resources"][key]
        now = _now_ms()
        amt = self.res_vars[key]["amt"].get()
        rate = self.res_vars[key]["rate"].get()
        # 先把已累积的部分结算进基数，避免改产量时显示回跳
        r["amount"] = max(0.0, r["amount"] + r["rate"] * max(0, now - r["at"]) / 3600000.0)
        try:
            r["rate"] = max(0.0, float(rate))
        except (TypeError, ValueError):
            r["rate"] = 0.0
        try:
            r["amount"] = max(0.0, float(amt))
        except (TypeError, ValueError):
            r["amount"] = 0.0
        r["at"] = now
        self._render_res()
        self._save()

    def _order_changed(self):
        if self._updating:
            return
        o = self.state["order"]
        old_minute = o["minute"]
        o["current"] = _int(self.var_ocur.get(), 0, 999, o["current"])
        o["cap"] = _int(self.var_ocap.get(), 1, 999, o["cap"])
        o["minute"] = _int(self.var_omin.get(), 0, 59, o["minute"])
        if o["current"] > o["cap"]:
            o["current"] = o["cap"]
            self.var_ocur.set(str(o["current"]))
        if old_minute != o["minute"]:
            o["lastGrantAt"] = _order_last_grant(_now_ms(), o["minute"])
        self._render_order()
        self._save()

    def _sync_changed(self):
        if self._updating:
            return
        self.state["syncAlliance"] = bool(self.var_sync.get())
        self._save()

    # ---------------- 保存 ----------------
    def _save(self):
        api = self.api
        state = self.state

        def work():
            return api.monitor_save(state)

        def done(_r):
            self.lbl_sync.configure(text="云端已同步", fg=T.BRAND_D)

        def fail(_e):
            self.lbl_sync.configure(text="仅本机（云端同步失败）", fg=T.WARN)

        W.run_async(self, work, done, fail)

    # ---------------- 渲染 ----------------
    def _render_builds(self):
        now = _now_ms()
        rows = []
        for b in sorted(self.state["builds"], key=lambda x: x.get("deadline") or 0):
            left = (b.get("deadline") or 0) - now
            rows.append({
                "name": b.get("name"),
                "levelText": ("Lv.%s" % b["level"]) if b.get("level") else "—",
                "deadlineText": _datetime(b.get("deadline")),
                "remainText": _dur(left) if left > 0 else "已完成",
                "_id": b.get("id"),
            })
        self.tbl_build.set_rows(rows)

    def _render_tasks(self):
        now = _now_ms()
        rows = []
        for t in sorted(self.state["tasks"], key=lambda x: x.get("at") or 0):
            left = (t.get("at") or 0) - now
            rows.append({
                "name": t.get("name"),
                "atText": _datetime(t.get("at")),
                "remainText": _dur(left) if left > 0 else "到点",
                "_id": t.get("id"),
            })
        self.tbl_task.set_rows(rows)

    def _render_res(self):
        now = _now_ms()
        for key, _label in MON_RES:
            r = self.state["resources"][key]
            total = max(0.0, r["amount"] + r["rate"] * max(0, now - r["at"]) / 3600000.0)
            self.res_vars[key]["out"].configure(
                text="%s (%s)" % ("{:,}".format(int(total)), "{:,}".format(int(r["rate"]))))

    def _render_order(self):
        o = self.state["order"]
        now = _now_ms()
        last = _order_last_grant(now, o["minute"])
        if not o["lastGrantAt"]:
            o["lastGrantAt"] = last
        elif last > o["lastGrantAt"]:
            grants = int((last - o["lastGrantAt"]) // 3600000)
            if grants > 0:
                add = min(grants, max(0, o["cap"] - o["current"]))
                if add:
                    o["current"] += add
                    self._updating = True
                    try:
                        self.var_ocur.set(str(o["current"]))
                    finally:
                        self._updating = False
                o["lastGrantAt"] += grants * 3600000
                self._save()
        if o["current"] >= o["cap"]:
            self.lbl_order.configure(text="政令(%d/%d) · 已达上限，不再回复"
                                     % (o["current"], o["cap"]), fg=T.INK2)
        else:
            nxt = o["lastGrantAt"] + 3600000
            self.lbl_order.configure(
                text="政令(%d/%d) · 下次回复 %s · 还有 %s"
                     % (o["current"], o["cap"], _datetime(nxt), _dur(nxt - now)),
                fg=T.INK2)

    def _tick(self):
        now = _now_ms()
        try:
            visible = self.winfo_ismapped()
        except Exception:
            visible = True
        if visible:
            self.lbl_clock.configure(
                text=time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now / 1000.0)))
            self._render_res()
            self._render_order()
            self._render_builds()
            self._render_tasks()
        # 队伍倒计时
        for i in range(5):
            t = self.state["teams"][i]
            v = self.team_vars[i]
            idle = (not t.get("deadline")) or t.get("status") in ("待命", "停留")
            remain = self.team_rows[i]["remain"]
            finish = self.team_rows[i]["finish"]
            if idle:
                remain.configure(text=("待命中" if t.get("status") == "待命"
                                       else ("停留中" if t.get("status") == "停留" else "未计时")),
                                 fg=T.INK3)
                finish.configure(text=("%s · 无需倒计时" % t["status"]) if t.get("name")
                                 else "填名称 / 状态 / 倒计时后自动开始", fg=T.INK3)
            else:
                left = t["deadline"] - now
                remain.configure(text=_dur(left) if left > 0 else "已结束",
                                 fg=T.BRAND_D if left > 0 else T.WARN)
                finish.configure(text="完成 %s" % _datetime(t["deadline"]), fg=T.INK3)
            # 倒计时输入框回填剩余时间（正在编辑时不覆盖）
            if t.get("deadline") and t.get("status") in ("行动", "征兵"):
                focus = self.focus_get()
                if focus is not v["time_entry"]:
                    secs = max(0, int((t["deadline"] - now) // 1000))
                    self._updating = True
                    try:
                        v["time"].set("%02d:%02d:%02d" % (secs // 3600, secs % 3600 // 60,
                                                         secs % 60))
                    finally:
                        self._updating = False
        # 闹钟到点提示
        for t in self.state["tasks"]:
            if t.get("at") and t["at"] <= now and t.get("id") not in self._fired:
                self._fired.add(t.get("id"))
                self.toast("任务到点：%s" % t.get("name"), "info")
        if self._ticker is not None:
            try:
                self._ticker = self.after(1000, self._tick)
            except Exception:
                self._ticker = None

    def _poll_remote(self):
        # 只有本页可见时才轮询，避免在别的页面也每秒打服务端
        try:
            if self.winfo_ismapped():
                self._load()
        except Exception:
            pass
        if self._poll is not None:
            try:
                self._poll = self.after(10000, self._poll_remote)
            except Exception:
                self._poll = None
