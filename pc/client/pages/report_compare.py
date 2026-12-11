# -*- coding: utf-8 -*-
"""实报比对：拿真实战报重跑模拟器，逐维对比误差并给精度评级。

与网页端 web/compare.js 同一套口径：
  · 维度   攻/守双方的「战损 / 伤兵 / 可带回兵力」+ 胜负结果，共 7 项
  · 误差率 = |模拟均值 − 实测| ÷ max(|实测|, 50)
  · 吻合度 = 各维度得分按权重加权平均（战损 0.20×2、伤兵 0.11×2、可带回 0.08×2、胜负 0.22）
  · 评级   S≥0.9 高度吻合 / A≥0.8 精度良好 / B≥0.65 基本可用 / C≥0.45 偏差明显 / 其余 D

与网页端的差别：网页端把模拟器跑在浏览器 iframe 里，桌面端这边走服务端
  · GET  /api/sim/report/:id  → 服务端按战报复刻出的双方阵容配置
  · POST /api/sim/batch       → N 局批量推演，给出胜率（胜负维度用这个）
  · POST /api/sim/battle      → 单局推演，多次不同种子取均值 + p5~p95 波动区间
"""

import tkinter as tk

from tkinter import ttk

from .. import theme as T
from .. import widgets as W


# 维度定义：与网页端 compare-metrics.js 的 DIMS 完全一致
DIMS = [
    ("aLoss", "攻方战损", 0.20),
    ("bLoss", "守方战损", 0.20),
    ("aWounded", "攻方伤兵", 0.11),
    ("bWounded", "守方伤兵", 0.11),
    ("aRemain", "攻方可带回", 0.08),
    ("bRemain", "守方可带回", 0.08),
    ("outcome", "胜负结果", 0.22),
]

# 结果码 → 胜方（网页端 winnerFromResult）
WIN_A = (1, 2, 3, 4, 5, 10, 18)
WIN_DRAW = (6, 7, 8, 13)

GRADES = [
    (0.90, "S", "高度吻合"),
    (0.80, "A", "精度良好"),
    (0.65, "B", "基本可用"),
    (0.45, "C", "偏差明显"),
    (0.00, "D", "严重偏离"),
]

DIR_TEXT = {"ok": "一致", "high": "模拟偏高", "low": "模拟偏低"}

# 服务端可提交的系数类型（server/compare.js 的 KINDS）
TUNING_KINDS = [
    ("tacticProbabilityMul", "战法发动率", 0.7, 1.3),
    ("tacticRateMul", "战法伤害率", 0.7, 1.3),
    ("heroGrowMul", "武将成长率", 0.95, 1.05),
]


def _num(v):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return 0.0
    return n


def _winner_of(code):
    """战报结果码 → 'A' / 'B' / 'draw' / None。"""
    try:
        n = int(code)
    except (TypeError, ValueError):
        return None
    if n in WIN_A:
        return "A"
    if n == 0:
        return "B"
    if n in WIN_DRAW:
        return "draw"
    return None


def _real_of(heroes):
    """从战报武将明细里算实测兵力口径。

    战报只给兵力：战损 = 满兵 − 现兵，伤兵 = siSoldier，可带回 = 现兵 + 伤兵。
    """
    out = {"loss": 0, "wounded": 0, "remain": 0, "full": 0, "dead": 0, "heroes": []}
    for h in heroes or []:
        full = _num(h.get("fullSoldier"))
        cur = _num(h.get("curSoldier"))
        si = _num(h.get("siSoldier"))
        loss = max(0.0, full - cur)
        out["full"] += full
        out["loss"] += loss
        out["wounded"] += si
        out["dead"] += max(0.0, loss - si)
        out["remain"] += cur + si
        pairs = []
        for i in (1, 2, 3):
            name = h.get("skill%dName" % i)
            if not name:
                continue
            pairs.append({"name": str(name).split("|")[0],
                          "lv": int(_num(h.get("skill%dLv" % i)))})
        out["heroes"].append({
            "name": str(h.get("name") or "").split("|")[0],
            "level": h.get("level") or 1,
            "troop": str(h.get("name") or "").split("|")[1]
            if "|" in str(h.get("name") or "") else "",
            "troopName": h.get("troopName") or "",
            "full": full, "cur": cur, "si": si, "loss": loss,
            "skills": pairs,
        })
    return out


def _target_of(detail):
    """实测目标值（7 个维度里的 6 个数值 + 胜方）。"""
    a = _real_of(detail.get("attackHeroInfo"))
    b = _real_of(detail.get("defendHeroInfo"))
    code = detail.get("result")
    return {
        "aLoss": a["loss"], "bLoss": b["loss"],
        "aWounded": a["wounded"], "bWounded": b["wounded"],
        "aRemain": a["remain"], "bRemain": b["remain"],
        "aFull": a["full"], "bFull": b["full"],
        "aDead": a["dead"], "bDead": b["dead"],
        "winner": _winner_of(code),
        "winnerText": detail.get("resultStr") or "未知",
        "a": a, "b": b,
    }


def _side_metrics(team):
    """单局推演里的一侧指标，口径与网页端 compare-metrics.js 的 sideSum 一致。"""
    out = {"lost": 0.0, "wounded": 0.0, "dead": 0.0, "remain": 0.0, "troops": 0.0}
    for h in ((team or {}).get("heroes") or []):
        lost = _num(h.get("lost"))
        wounded = _num(h.get("wounded"))
        troops = _num(h.get("troops"))
        out["lost"] += lost
        out["wounded"] += wounded
        out["dead"] += max(0.0, lost - wounded)
        out["troops"] += troops
        out["remain"] += troops + wounded
    return out


def _dim_score(sim, real):
    """单维度得分：误差率 = |模拟 − 实测| ÷ max(|实测|, 50)。"""
    base = max(abs(_num(real)), 50.0)
    return max(0.0, 1.0 - abs(_num(sim) - _num(real)) / base)


def _outcome_score(win_rate, real_winner):
    """胜负维度得分：模拟出真实胜方的概率越高越接近 1。"""
    if not real_winner:
        return 0.5
    rate = _num(win_rate)
    return max(0.0, 1.0 - abs(rate - 1.0) * 0.9)


def _grade_of(score):
    for threshold, label, text in GRADES:
        if score >= threshold:
            return {"label": label, "text": text}
    return {"label": "D", "text": "严重偏离"}


def _percentile(values, q):
    """线性插值分位数（values 需已排序）。"""
    if not values:
        return None
    if len(values) == 1:
        return values[0]
    pos = (len(values) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(values) - 1)
    frac = pos - lo
    return values[lo] * (1 - frac) + values[hi] * frac


def _build_envelope(samples, real, win_rate, real_winner):
    """随机波动区间：实测值落在模拟 p5~p95 之间就算「随机波动可解释」。

    网页端要求采样 ≥300 局才给结论，桌面端沿用同一门槛，采样不足时如实标注。
    """
    out = {"n": len(samples), "rows": [], "inside": 0, "outside": 0,
           "total": 0, "enough": False, "verdict": "few"}
    if not samples or len(samples) < 300:
        return out
    out["enough"] = True
    for key, label, _w in DIMS:
        if key == "outcome":
            continue
        vals = sorted(s[key] for s in samples)
        p05 = _percentile(vals, 0.05)
        p50 = _percentile(vals, 0.50)
        p95 = _percentile(vals, 0.95)
        rv = _num(real.get(key))
        inside = p05 <= rv <= p95
        out["rows"].append({"key": key, "label": label, "real": round(rv),
                             "p05": round(p05), "p50": round(p50),
                             "p95": round(p95), "inside": inside})
        out["total"] += 1
        if inside:
            out["inside"] += 1
        else:
            out["outside"] += 1
    rate = _num(win_rate)
    out["winnerRate"] = rate
    out["winnerInside"] = rate >= 0.05
    out["total"] += 1
    if out["winnerInside"]:
        out["inside"] += 1
    else:
        out["outside"] += 1
    out["coverage"] = (out["inside"] / out["total"]) if out["total"] else 0
    cov = out["coverage"]
    out["verdict"] = "explained" if cov >= 0.8 else ("partial" if cov >= 0.5 else "systematic")
    return out


def _skill_level_stats(detail):
    """战法等级统计：抓包给了每个战法的实际等级。"""
    levels = []
    for side in ("attackHeroInfo", "defendHeroInfo"):
        for h in (detail.get(side) or []):
            for i in (1, 2, 3):
                lv = _num(h.get("skill%dLv" % i))
                if lv > 0:
                    levels.append(lv)
    if not levels:
        return {"n": 0, "avg": 10.0, "below": 0}
    return {"n": len(levels), "avg": sum(levels) / float(len(levels)),
            "below": len([v for v in levels if v < 10])}


def _attribute(detail, real, sim_avg, dims, cfg, envelope, win_rate):
    """偏差归因：只给能用战报证据支撑的结论。"""
    out = []

    def push(kind, level, title, detail_text):
        out.append({"kind": kind, "level": level, "title": title, "detail": detail_text})

    lv = _skill_level_stats(detail)
    if lv["below"] > 0:
        push("level", "low",
             "战法等级已按实战复刻（%d/%d 个低于满级，均 %.1f 级）" % (lv["below"], lv["n"], lv["avg"]),
             "抓包给出了每个战法的实际等级，模拟器按「1 级 50% → 满级 100%」线性折算伤害率与发动率，"
             "固定属性点数不缩放。")

    # 兵种：战报里的兵种与模拟器采用的兵种不一致，说明是推断值
    guessed = []
    for side, cfg_side in (("attackHeroInfo", "attacker"), ("defendHeroInfo", "defender")):
        cfg_heroes = ((cfg or {}).get(cfg_side) or {}).get("heroes") or []
        for i, h in enumerate(detail.get(side) or []):
            if i >= len(cfg_heroes):
                continue
            report_troop = str(h.get("troopName") or "")
            sim_troop = str(cfg_heroes[i].get("troopType") or "")
            if report_troop and sim_troop and report_troop != sim_troop:
                guessed.append("%s（战报兵种「%s」→ 按 %s 计算）"
                               % (str(h.get("name") or "").split("|")[0], report_troop, sim_troop))
    if guessed:
        push("troop", "high", "兵种为推断值：%s" % "；".join(guessed[:3]),
             "兵种克制会带来约 ±30% 的伤害修正，若推断兵种与实战不同，克制关系会整体错位，"
             "是战损偏差的首要嫌疑。")

    facilities = ((cfg or {}).get("attacker") or {}).get("facilities") or []
    if facilities:
        push("facility", "mid", "城建设施按满级全开",
             "战报不提供设施等级，模拟器默认按全设施加成计算；实战设施不满时，模拟侧会系统性偏高。")
    else:
        push("facility", "low", "已关闭城建设施加成",
             "按「无设施」重跑，适合野战；若实战一方设施等级很高，模拟侧会偏低。")

    alloc_from = 0
    alloc_pts = 0.0
    total_heroes = 0
    for cfg_side in ("attacker", "defender"):
        for h in ((cfg or {}).get(cfg_side) or {}).get("heroes") or []:
            total_heroes += 1
            alloc = h.get("alloc") or {}
            if alloc:
                alloc_from += 1
                alloc_pts += sum(_num(v) for v in alloc.values())
    if alloc_from:
        push("alloc", "low",
             "%d/%d 名武将的加点已按战报属性表还原（共 %d 点）"
             % (alloc_from, total_heroes, int(alloc_pts)),
             "战报属性表口径为「成长 grow×(等级−1) ＋ 加点」，模拟器直接按这套加点建面板，不再靠猜。")
    elif total_heroes:
        push("alloc", "mid", "加点方案未知",
             "这封战报没有属性表（数据端升级前抓的旧数据），模拟器把自由属性堆到该武将成长最高的属性上，"
             "玩家实际若走均衡或谋略加点，攻防面板会出现百分之几到十几的偏差。")

    treasure_cnt = 0
    for cfg_side in ("attacker", "defender"):
        for h in ((cfg or {}).get(cfg_side) or {}).get("heroes") or []:
            if h.get("treasureId"):
                treasure_cnt += 1
    if treasure_cnt:
        push("treasure", "mid", "宝物词条明细不全（%d 件）" % treasure_cnt,
             "抓包只给出宝物名称与强化等级，属性、增减伤与控制类词条语义未确认，"
             "仍按默认词条组合推算，会残留一部分偏差。")

    ratio_real = (real["aWounded"] / real["aLoss"]) if real["aLoss"] > 0 else None
    ratio_sim = (sim_avg["aWounded"] / sim_avg["aLoss"]) if sim_avg["aLoss"] > 0 else None
    explained = envelope.get("verdict") == "explained"
    if ratio_real is not None and ratio_sim is not None \
            and abs(ratio_real - ratio_sim) > 0.12 and not explained:
        push("wound", "high",
             "伤兵占比实测 %.1f%%，模拟 %.1f%%" % (ratio_real * 100, ratio_sim * 100),
             "社区反推的伤兵模型是「每次受伤 95% 转伤兵、每进入下一回合伤兵 ×87%、阵亡再 ×60%」。"
             "实测比例明显更低，说明实战这局拖的回合更长或有武将阵亡，而模拟倾向于更快结束。")

    if (real["aLoss"] + real["bLoss"]) > (real["aFull"] + real["bFull"]) * 1.05:
        push("chain", "high", "实测战损超过两队满兵力",
             "该战报是多场连战累计的结果，模拟器只重跑单场，口径不可比。")

    worst = None
    for d in dims:
        if d["key"] == "outcome" or d.get("error") is None:
            continue
        if worst is None or d["error"] > worst["error"]:
            worst = d
    if worst and worst["error"] > 0.5 and not explained:
        push("magnitude", "mid" if envelope.get("verdict") == "partial" else "high",
             "%s偏差最大（实测 %s，模拟均值 %s）" % (worst["label"], int(worst["real"]),
                                                 int(worst["sim"])),
             "模拟侧偏高：优先下调战法伤害率或发动率系数。"
             if worst.get("direction") == "high" else
             "模拟侧偏低：优先上调战法伤害率或发动率系数。")

    rate = _num(win_rate)
    if real.get("winner") and 0.3 < rate < 0.7:
        push("luck", "low", "该结果本身胜率仅 %.1f%%" % (rate * 100),
             "胜负处于随机波动主导区间，单场战报与推演不一致属正常现象，"
             "不足以判定模拟器有问题。")
    if explained:
        push("luck", "low",
             "%d/%d 个维度的实测值落在模拟 p5~p95 区间内" % (envelope["inside"], envelope["total"]),
             "战法发动率和伤害浮动本来就会让每一局相差这么多，这场战报属于模拟分布内的正常抽样。")
    if not envelope.get("enough"):
        push("sample", "low",
             "波动区间样本不足（%d 局 < 300 局）" % envelope.get("n", 0),
             "网页端要求采样满 300 局才判定「实测值是否落在模拟 p5~p95 之间」，"
             "本结论暂不做随机波动判定，只给逐维误差。")
    return sorted(out, key=lambda a: {"high": 0, "mid": 1, "low": 2}.get(a["level"], 3))


class ReportComparePage(W.Page):
    title = "实报比对"
    subtitle = "真实战报重跑模拟器 · 逐维误差 · 精度评级"

    def build(self):
        self._last = None
        self._busy = False

        bar = tk.Frame(self, bg=T.CARD, highlightthickness=1,
                       highlightbackground=T.LINE)
        bar.pack(fill="x", padx=16, pady=(12, 0))
        inner = tk.Frame(bar, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=9)

        tk.Label(inner, text="搜索", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_kw = tk.StringVar()
        e = ttk.Entry(inner, textvariable=self.var_kw, width=20, font=T.F_BODY)
        e.pack(side="left", padx=(6, 10))
        e.bind("<Return>", lambda ev: self._load())

        tk.Label(inner, text="胜率局数", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_runs = tk.StringVar(value="200")
        W.combo(inner, ["100", "200", "500", "1000"], width=6,
                textvariable=self.var_runs).pack(side="left", padx=(6, 10))

        tk.Label(inner, text="采样局数", bg=T.CARD, fg=T.INK2,
                 font=T.F_SMALL).pack(side="left")
        self.var_samples = tk.StringVar(value="120")
        W.combo(inner, ["30", "60", "120", "300"], width=6,
                textvariable=self.var_samples).pack(side="left", padx=(6, 4))
        tk.Label(inner, text="（≥300 才判波动区间）", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left")

        self.lbl_info = tk.Label(inner, text="—", bg=T.CARD, fg=T.INK3,
                                 font=T.F_SMALL)
        self.lbl_info.pack(side="left", padx=(10, 0))

        W.btn(inner, "刷新", self._load).pack(side="right")
        self.btn_run = W.primary_button(inner, "开始比对", self._run_selected)
        self.btn_run.pack(side="right", padx=(0, 8))

        split = tk.Frame(self, bg=T.BG)
        split.pack(fill="both", expand=True, padx=16, pady=(10, 14))

        left = tk.Frame(split, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE, width=480)
        left.pack(side="left", fill="both")
        left.pack_propagate(False)
        W.section(left, "可选战报", "只有双方武将明细齐全的才能复刻")
        self.tbl = W.DataTable(left, [
            ("timeStr", "时间", 132, "w"),
            ("attackName", "攻方", 92, "w"),
            ("defendName", "守方", 92, "w"),
            ("resultStr", "结果", 66, "center"),
        ], height=22, on_double=self._run, export_name="实报比对_战报列表")
        self.tbl.pack(fill="both", expand=True, padx=10, pady=(0, 10))

        self.right = tk.Frame(split, bg=T.BG)
        self.right.pack(side="left", fill="both", expand=True, padx=(10, 0))
        W.empty_hint(self.right, "选择左侧任意一条战报",
                     "双击即开始复刻阵容并逐维比对")

    # ---------------- 生命周期 ----------------
    def on_show(self):
        if not self.loaded:
            self._load()

    def refresh(self):
        self._load()

    # ---------------- 战报列表 ----------------
    def _load(self):
        kw = self.var_kw.get().strip()
        api = self.api
        self.lbl_info.configure(text="加载中…")

        def work():
            return api.battles(keyword=kw, page=0, size=100, ready=True)

        def done(d):
            self.loaded = True
            rows = []
            for r in (d or {}).get("content") or []:
                x = dict(r)
                x["resultStr"] = r.get("resultStr") or r.get("result") or ""
                rows.append(x)
            self.tbl.set_rows(rows)
            total = (d or {}).get("totalElements") or len(rows)
            self.lbl_info.configure(text="共 %s 条可复刻" % "{:,}".format(total))

        def fail(e):
            self.lbl_info.configure(text="加载失败")
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    # ---------------- 比对 ----------------
    def _run_selected(self):
        row = self.tbl.selected()
        if not row:
            self.toast("先在左侧选一条战报", "info")
            return
        self._run(row)

    def _run(self, row):
        if not row or self._busy:
            return
        bid = row.get("id")
        if not bid:
            self.toast("这条战报缺少 ID", "err")
            return
        try:
            runs = int(self.var_runs.get() or 200)
        except ValueError:
            runs = 200
        try:
            samples = int(self.var_samples.get() or 120)
        except ValueError:
            samples = 120
        samples = max(1, min(300, samples))

        self._busy = True
        self.btn_run.configure(state="disabled", text="比对中…")
        self.lbl_info.configure(text="正在复刻阵容并推演…")
        api = self.api

        def work():
            return self._do_compare(api, int(bid), runs, samples)

        def done(res):
            self._busy = False
            self.btn_run.configure(state="normal", text="开始比对")
            self._last = res
            self.lbl_info.configure(text="比对完成 · %d 局采样" % res.get("sampleCount", 0))
            self._render(res)
            self._load_applied()

        def fail(e):
            self._busy = False
            self.btn_run.configure(state="normal", text="开始比对")
            self.lbl_info.configure(text="比对失败")
            self.toast("比对失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _do_compare(self, api, bid, runs, samples):
        """后台线程里跑：取配置 → 批量胜率 → 多次单局采样 → 算维度与评级。"""
        # 1) 服务端按战报复刻出的双方阵容
        cfg = api.sim_report_config(bid)
        if not cfg:
            raise RuntimeError("服务端没能复刻这份战报的阵容")

        # 2) 批量推演进胜率（胜负维度用这个，N 局更稳）
        batch = api.sim_batch(cfg, runs=runs, timeout=180) or {}
        rates = batch.get("rates") or {}

        # 3) 多次单局推演采样：兵力口径均值 + p5~p95 波动区间
        detail = api.battle_detail(bid) or {}
        real = _target_of(detail)
        collected = []
        for i in range(samples):
            seed = 20261024 + i * 7919
            out = api.sim_battle(dict(cfg, seed=seed), timeout=60) or {}
            teams = out.get("teams") or {}
            a = _side_metrics(teams.get("A"))
            b = _side_metrics(teams.get("B"))
            collected.append({
                "aLoss": a["lost"], "bLoss": b["lost"],
                "aWounded": a["wounded"], "bWounded": b["wounded"],
                "aRemain": a["remain"], "bRemain": b["remain"],
            })

        n = float(len(collected) or 1)
        sim_avg = {}
        for key in ("aLoss", "bLoss", "aWounded", "bWounded", "aRemain", "bRemain"):
            sim_avg[key] = sum(c[key] for c in collected) / n

        # 胜负维度：取真实胜方在批量推演里的概率
        winner = real.get("winner")
        if winner == "A":
            win_rate = rates.get("A")
        elif winner == "B":
            win_rate = rates.get("B")
        elif winner == "draw":
            win_rate = rates.get("draw")
        else:
            win_rate = None

        # 逐维打分
        dims = []
        for key, label, weight in DIMS:
            if key == "outcome":
                score = _outcome_score(win_rate, winner)
                sim_text = ("胜 %.1f%% / 负 %.1f%% / 平 %.1f%%"
                            % ((rates.get("A") or 0) * 100, (rates.get("B") or 0) * 100,
                               (rates.get("draw") or 0) * 100))
                dims.append({
                    "key": key, "label": label, "weight": weight,
                    "real": None, "sim": None, "score": score,
                    "error": 1.0 - score, "direction": "ok" if score >= 0.8 else "low",
                    "realText": real.get("winnerText") or "—",
                    "simText": sim_text,
                })
                continue
            rv = _num(real.get(key))
            sv = sim_avg.get(key) or 0.0
            score = _dim_score(sv, rv)
            if score >= 0.9:
                direction = "ok"
            elif sv > rv * 1.02:
                direction = "high"
            elif sv < rv * 0.98:
                direction = "low"
            else:
                direction = "ok"
            dims.append({
                "key": key, "label": label, "weight": weight,
                "real": rv, "sim": sv, "score": score,
                "error": 1.0 - score, "direction": direction,
                "realText": "{:,}".format(int(rv)),
                "simText": "{:,}".format(int(sv)),
            })

        total_w = 0.0
        total_s = 0.0
        for d in dims:
            total_s += d["weight"] * d["score"]
            total_w += d["weight"]
        score = (total_s / total_w) if total_w else 0.0
        grade = _grade_of(score)
        envelope = _build_envelope(collected, real, win_rate, winner)
        attribution = _attribute(detail, real, sim_avg, dims, cfg, envelope, win_rate)

        tactic_ids = []
        for side in ("attackHeroInfo", "defendHeroInfo"):
            for h in (detail.get(side) or []):
                for i in (1, 2, 3):
                    v = h.get("skill%dId" % i)
                    if v:
                        tactic_ids.append(str(v))

        return {
            "battleId": bid,
            "detail": detail,
            "cfg": cfg,
            "runs": batch.get("runs") or runs,
            "sampleCount": len(collected),
            "rates": rates,
            "avgRounds": batch.get("avgRounds"),
            "winRate": win_rate,
            "real": real,
            "sim": sim_avg,
            "dims": dims,
            "score": score,
            "grade": grade,
            "envelope": envelope,
            "attribution": attribution,
            "tacticIds": sorted(set(tactic_ids)),
            "rows": [
                {"timeStr": detail.get("timeStr") or "",
                 "attackName": detail.get("attackName") or "",
                 "defendName": detail.get("defendName") or "",
                 "resultStr": detail.get("resultStr") or ""},
            ],
        }

    # ---------------- 渲染 ----------------
    def _render(self, res):
        for c in self.right.winfo_children():
            c.destroy()

        sc = W.ScrollFrame(self.right, bg=T.BG)
        sc.pack(fill="both", expand=True)
        body = sc.body

        detail = res.get("detail") or {}
        real = res.get("real") or {}
        grade = res.get("grade") or {}
        score = res.get("score") or 0.0

        # 概况
        head = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        head.pack(fill="x", pady=(0, 10))
        pad = tk.Frame(head, bg=T.CARD)
        pad.pack(fill="x", padx=14, pady=11)
        row = tk.Frame(pad, bg=T.CARD)
        row.pack(fill="x")
        tk.Label(row, text=(detail.get("attackName") or "攻方"), bg=T.CARD,
                 fg=T.BRAND_D, font=(T.FONT, 11, "bold")).pack(side="left")
        tk.Label(row, text=" VS ", bg=T.CARD, fg=T.INK3,
                 font=(T.FONT, 10, "bold")).pack(side="left", padx=4)
        tk.Label(row, text=(detail.get("defendName") or "守方"), bg=T.CARD,
                 fg=T.WARN, font=(T.FONT, 11, "bold")).pack(side="left")
        meta = "　".join([x for x in [
            detail.get("timeStr") or "",
            detail.get("widName") or "",
            ("实测：" + real.get("winnerText")) if real.get("winnerText") else "",
        ] if x])
        tk.Label(pad, text=meta, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 anchor="w").pack(fill="x", pady=(4, 0))

        cards = tk.Frame(pad, bg=T.CARD)
        cards.pack(fill="x", pady=(10, 0))
        W.StatCard(cards, "吻合度", "%.1f%%" % (score * 100),
                   grade.get("text") or "", T.BRAND_D).pack(
            side="left", fill="both", expand=True, padx=(0, 8))
        W.StatCard(cards, "精度评级", grade.get("label") or "—",
                   grade.get("text") or "").pack(
            side="left", fill="both", expand=True, padx=(0, 8))
        W.StatCard(cards, "胜率推演", "%d" % (res.get("runs") or 0),
                   "局（服务端批量）").pack(
            side="left", fill="both", expand=True, padx=(0, 8))
        W.StatCard(cards, "采样局数", "%d" % (res.get("sampleCount") or 0),
                   "局（逐维均值口径）").pack(
            side="left", fill="both", expand=True, padx=(0, 8))
        W.StatCard(cards, "平均回合", "%.1f" % (res.get("avgRounds") or 0),
                   "战报 %s" % (detail.get("resultStr") or "—")).pack(
            side="left", fill="both", expand=True)

        # 逐维对比
        dims_card = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                             highlightbackground=T.LINE)
        dims_card.pack(fill="x", pady=(0, 10))
        W.section(dims_card, "逐维对比",
                  "误差率 = |模拟均值 − 实测| ÷ max(|实测|, 50)，按权重加权得吻合度")
        tbl = W.DataTable(dims_card, [
            ("label", "维度", 116, "w"),
            ("weightText", "权重", 56, "center"),
            ("realText", "实测", 92, "e"),
            ("simText", "模拟", 92, "e"),
            ("errText", "误差率", 72, "e"),
            ("dirText", "判定", 82, "center"),
        ], height=8, sortable=False, export_name="实报比对_逐维误差")
        tbl.pack(fill="x", padx=10, pady=(0, 8))
        rows = []
        for d in res.get("dims") or []:
            rows.append({
                "label": d["label"],
                "weightText": "%d%%" % int(d["weight"] * 100),
                "realText": d.get("realText") or "—",
                "simText": d.get("simText") or "—",
                "errText": "%.1f%%" % (d.get("error", 0) * 100),
                "dirText": DIR_TEXT.get(d.get("direction"), "—"),
            })
        tbl.set_rows(rows)

        # 波动区间
        env = res.get("envelope") or {}
        env_card = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                            highlightbackground=T.LINE)
        env_card.pack(fill="x", pady=(0, 10))
        W.section(env_card, "随机波动区间",
                  "实测值落在模拟 p5~p95 之间才算随机波动可解释")
        if env.get("enough"):
            tb = W.DataTable(env_card, [
                ("label", "维度", 116, "w"),
                ("realText", "实测", 84, "e"),
                ("p05Text", "p5", 84, "e"),
                ("p50Text", "p50", 84, "e"),
                ("p95Text", "p95", 84, "e"),
                ("inText", "是否在区间", 88, "center"),
            ], height=7, sortable=False, export_name="实报比对_波动区间")
            tb.pack(fill="x", padx=10, pady=(0, 8))
            tb.set_rows([{
                "label": r["label"],
                "realText": "{:,}".format(r["real"]),
                "p05Text": "{:,}".format(r["p05"]),
                "p50Text": "{:,}".format(r["p50"]),
                "p95Text": "{:,}".format(r["p95"]),
                "inText": "是" if r["inside"] else "否",
            } for r in env.get("rows") or []])
            verdict = {"explained": "差距在随机波动范围内（不进入系数建议）",
                       "partial": "部分维度越出波动区间（进入系数建议）",
                       "systematic": "整体越出波动区间（进入系数建议）"}.get(
                           env.get("verdict"), "—")
            tk.Label(env_card, text="%d/%d 维落在区间内 · %s"
                     % (env.get("inside", 0), env.get("total", 0), verdict),
                     bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                     anchor="w").pack(fill="x", padx=14, pady=(0, 10))
        else:
            tk.Label(env_card, text="采样 %d 局，不足 300 局门槛，本次不做随机波动判定"
                     % env.get("n", 0), bg=T.CARD, fg=T.INK3, font=T.F_SMALL,
                     anchor="w").pack(fill="x", padx=14, pady=(0, 10))

        # 偏差归因
        attr_card = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                             highlightbackground=T.LINE)
        attr_card.pack(fill="x", pady=(0, 10))
        W.section(attr_card, "偏差归因", "只列有战报证据支撑的结论")
        box = tk.Frame(attr_card, bg=T.CARD)
        box.pack(fill="x", padx=14, pady=(0, 12))
        attrs = res.get("attribution") or []
        if not attrs:
            tk.Label(box, text="没有发现明显偏差来源", bg=T.CARD, fg=T.INK3,
                     font=T.F_SMALL).pack(anchor="w")
        for a in attrs:
            color = {"high": T.WARN, "mid": T.GOLD, "low": T.BRAND_D}.get(
                a.get("level"), T.INK2)
            line = tk.Frame(box, bg=T.CARD)
            line.pack(fill="x", pady=(0, 9))
            tk.Label(line, text="● " + (a.get("title") or ""), bg=T.CARD,
                     fg=color, font=(T.FONT, 8, "bold"), anchor="w").pack(fill="x")
            tk.Label(line, text=a.get("detail") or "", bg=T.CARD, fg=T.INK2,
                     font=T.F_TINY, anchor="w", wraplength=640,
                     justify="left").pack(fill="x", pady=(2, 0))

        # 上传 / 服务端样本
        up_card = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                           highlightbackground=T.LINE)
        up_card.pack(fill="x", pady=(0, 10))
        W.section(up_card, "上传与统计",
                  "上传的是比对结果（不含战报原文），供全服精度统计")
        act = tk.Frame(up_card, bg=T.CARD)
        act.pack(fill="x", padx=14, pady=(0, 8))
        W.primary_button(act, "上传样本", self._upload).pack(side="left")
        W.btn(act, "刷新服务端看板", self._load_dashboard).pack(side="left", padx=(8, 0))
        self.lbl_up = tk.Label(act, text="", bg=T.CARD, fg=T.INK3, font=T.F_SMALL)
        self.lbl_up.pack(side="left", padx=(10, 0))
        self.lbl_dash = tk.Label(up_card, text="", bg=T.CARD, fg=T.INK2,
                                 font=T.F_SMALL, anchor="w", justify="left")
        self.lbl_dash.pack(fill="x", padx=14, pady=(0, 6))

        # 服务端已批准的系数（web/compare.js 的 loadServerProfile）
        self.lbl_applied = tk.Label(up_card, text="", bg=T.CARD, fg=T.INK2,
                                    font=T.F_SMALL, anchor="w", justify="left")
        self.lbl_applied.pack(fill="x", padx=14, pady=(0, 10))

        # 提交系数建议给站长审批（web/compare.js 的 submitProfile）
        sub_card = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                            highlightbackground=T.LINE)
        sub_card.pack(fill="x", pady=(0, 10))
        W.section(sub_card, "提交系数建议",
                  "提交后进入站长审批队列，审批通过前不会影响任何人")
        sbox = tk.Frame(sub_card, bg=T.CARD)
        sbox.pack(fill="x", padx=14, pady=(0, 8))
        self.tune_vars = {}
        for key, label, lo, hi in TUNING_KINDS:
            line = tk.Frame(sbox, bg=T.CARD)
            line.pack(fill="x", pady=(0, 4))
            tk.Label(line, text=label, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                     width=10, anchor="w").pack(side="left")
            var = tk.StringVar(value="1.0")
            self.tune_vars[key] = var
            ttk.Entry(line, textvariable=var, width=8, font=T.F_BODY).pack(side="left")
            tk.Label(line, text="（限幅 %.2f ~ %.2f，1 表示不改）" % (lo, hi),
                     bg=T.CARD, fg=T.INK3, font=T.F_TINY).pack(side="left", padx=(8, 0))
        note_row = tk.Frame(sbox, bg=T.CARD)
        note_row.pack(fill="x", pady=(4, 0))
        tk.Label(note_row, text="说明", bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                 width=10, anchor="w").pack(side="left")
        self.var_tune_note = tk.StringVar(value="桌面端实报比对提交")
        ttk.Entry(note_row, textvariable=self.var_tune_note, width=34,
                  font=T.F_BODY).pack(side="left")
        W.primary_button(sbox, "提交站长审批", self._submit_tuning).pack(
            anchor="w", pady=(8, 0))
        self.lbl_tune = tk.Label(sub_card, text="", bg=T.CARD, fg=T.INK3,
                                 font=T.F_TINY, anchor="w", justify="left")
        self.lbl_tune.pack(fill="x", padx=14, pady=(0, 10))

    # ---------------- 上传 ----------------
    def _upload(self):
        res = self._last
        if not res:
            self.toast("先完成一次比对", "info")
            return
        api = self.api
        detail = res.get("detail") or {}
        real = res.get("real") or {}
        payload = {
            "reportId": res.get("battleId"),
            "runs": res.get("runs"),
            "threads": 1,
            "score": round(res.get("score") or 0.0, 3),
            "grade": (res.get("grade") or {}).get("label") or "",
            "reportMeta": {
                "attackName": detail.get("attackName") or "",
                "defendName": detail.get("defendName") or "",
                "resultStr": detail.get("resultStr") or "",
                "timeStr": detail.get("timeStr") or "",
                "place": detail.get("widName") or "",
            },
            "real": {k: round(_num(real.get(k))) for k in
                     ("aLoss", "bLoss", "aWounded", "bWounded", "aRemain", "bRemain")},
            "sim": {k: round(_num((res.get("sim") or {}).get(k))) for k in
                    ("aLoss", "bLoss", "aWounded", "bWounded", "aRemain", "bRemain")},
            "dims": [{"key": d["key"], "label": d["label"], "weight": d["weight"],
                      "real": d["real"], "sim": d["sim"],
                      "error": round(d.get("error") or 0.0, 3),
                      "direction": d.get("direction")} for d in res.get("dims") or []],
            "attribution": [{"kind": a.get("kind"), "level": a.get("level"),
                             "title": a.get("title"), "detail": a.get("detail")}
                            for a in res.get("attribution") or []],
            "noise": {
                "verdict": (res.get("envelope") or {}).get("verdict") or "unknown",
                "inside": (res.get("envelope") or {}).get("inside") or 0,
                "outside": (res.get("envelope") or {}).get("outside") or 0,
                "total": (res.get("envelope") or {}).get("total") or 0,
                "sampled": (res.get("envelope") or {}).get("n") or 0,
            },
            "calibration": {},
            "tacticIds": res.get("tacticIds") or [],
        }

        def work():
            return api.compare_sample_add(payload)

        def done(r):
            self.lbl_up.configure(text="已上传 · 样本 ID %s" % (r or {}).get("id"))
            self.toast("样本已上传", "ok")
            self._load_dashboard()

        def fail(e):
            self.lbl_up.configure(text="上传失败")
            self.toast("上传失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    def _load_dashboard(self):
        api = self.api

        def work():
            return api.compare_dashboard()

        def done(d):
            d = d or {}
            grades = d.get("grades") or {}
            gtext = "　".join("%s×%d" % (k, v) for k, v in grades.items()) or "无"
            self.lbl_dash.configure(
                text="服务端看板：样本 %s 份 · 平均吻合度 %.1f%% · 评级分布 %s\n"
                     "波动判定：已解释 %s / 部分 %s / 系统性 %s / 未知 %s"
                     % (d.get("samples", 0), (d.get("avgScore") or 0) * 100, gtext,
                        (d.get("verdicts") or {}).get("explained", 0),
                        (d.get("verdicts") or {}).get("partial", 0),
                        (d.get("verdicts") or {}).get("systematic", 0),
                        (d.get("verdicts") or {}).get("unknown", 0)))

        def fail(e):
            self.lbl_dash.configure(text="看板加载失败：%s" % getattr(e, "message", e))

        W.run_async(self, work, done, fail)

    # ---------------- 服务端已批准系数 ----------------
    def _load_applied(self):
        """读取站长已批准的校准系数（游客也能读，不含战报内容）。"""
        api = self.api

        def work():
            return api.compare_tuning_applied()

        def done(d):
            profile = (d or {}).get("profile") or {}
            rows = profile.get("rows") or []
            if not rows:
                self.lbl_applied.configure(text="服务端已批准系数：暂无（还没有通过审批的方案）")
                return
            txt = "　".join("%s %s×%s" % (
                dict((k, lbl) for k, lbl, _a, _b in TUNING_KINDS).get(
                    r.get("kind"), r.get("kind") or ""),
                r.get("target") or "all", r.get("mul")) for r in rows)
            self.lbl_applied.configure(text="服务端已批准系数：%s" % txt)

        def fail(e):
            self.lbl_applied.configure(
                text="已批准系数读取失败：%s" % getattr(e, "message", e))

        W.run_async(self, work, done, fail)

    # ---------------- 提交系数建议 ----------------
    def _submit_tuning(self):
        """把本机算出的系数方案提交给站长审批。"""
        rows = []
        for key, label, lo, hi in TUNING_KINDS:
            raw = (self.tune_vars[key].get() or "1").strip()
            try:
                mul = round(float(raw), 3)
            except ValueError:
                self.toast("%s 的系数必须是数字" % label, "err")
                return
            if not (lo <= mul <= hi):
                self.toast("%s 的系数需在 %.2f ~ %.2f 之间" % (label, lo, hi), "err")
                return
            if abs(mul - 1.0) < 0.005:
                continue
            rows.append({"kind": key, "target": "all", "mul": mul})
        if not rows:
            self.toast("三个系数都填了 1，等于不提交", "info")
            return
        api = self.api
        note = self.var_tune_note.get().strip() or "桌面端实报比对提交"

        def work():
            return api.compare_suggestions_manual({"rows": rows, "note": note})

        def done(r):
            n = int((r or {}).get("inserted") or 0)
            self.lbl_tune.configure(
                text="已提交 %d 条待审批建议，等待站长在后台处理" % n, fg=T.BRAND_D)
            self.toast("建议已提交", "ok")

        def fail(e):
            self.lbl_tune.configure(text="提交失败：%s" % getattr(e, "message", e))
            self.toast("提交失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)
