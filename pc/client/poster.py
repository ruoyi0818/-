# -*- coding: utf-8 -*-
"""战报海报长图（客户端版）。

网页端用 html2canvas 把战报渲染成竖版长图；Tkinter 没有 DOM，
所以这里用 Pillow 直接画一张 750px 宽的长图 PNG，视觉与网页端保持一致：
    深蓝→蓝渐变页头 / 双方武将阵容双栏 / 兵力对比条 / 深色页脚。

导出：
    from .poster import render, save
    img = render(report_dict)
    path = save(report_dict, r"D:\\xxx.png")
"""

import os
import time

from PIL import Image, ImageDraw, ImageFont

# ---- 配色（与 web/warposter.js 保持一致） ----
C = {
    "primary": (59, 130, 246),
    "dark": (30, 42, 74),
    "good": (22, 163, 74),
    "warn": (245, 158, 11),
    "bad": (220, 38, 38),
    "line": (229, 231, 235),
    "text": (31, 41, 55),
    "muted": (107, 114, 128),
    "bg": (255, 255, 255),
    "panel": (248, 250, 252),
    "white": (255, 255, 255),
}

W = 750
PAD = 24

# 攻方视角的胜利结果码（与数据端 WIN_RESULTS 一致）
ATTACK_WIN = {1, 2, 3, 4, 5, 10, 18}
DRAW_RESULTS = {6, 7, 8, 13}

_FONT_CANDIDATES = [
    ("C:/Windows/Fonts/msyh.ttc", 0),
    ("C:/Windows/Fonts/msyhbd.ttc", 0),
    ("C:/Windows/Fonts/simhei.ttf", 0),
    ("C:/Windows/Fonts/simsun.ttc", 0),
    ("C:/Windows/Fonts/simsun.ttf", 0),
]
_FONT_BOLD_CANDIDATES = [
    ("C:/Windows/Fonts/msyhbd.ttc", 0),
    ("C:/Windows/Fonts/msyh.ttc", 0),
    ("C:/Windows/Fonts/simhei.ttf", 0),
]
_font_cache = {}


def font(size, bold=False):
    """取一个能显示中文的字体；找不到就退回 PIL 内置位图字体。"""
    key = (size, bool(bold))
    if key in _font_cache:
        return _font_cache[key]
    cands = _FONT_BOLD_CANDIDATES if bold else _FONT_CANDIDATES
    f = None
    for path, idx in cands:
        try:
            f = ImageFont.truetype(path, size, index=idx)
            break
        except Exception:
            continue
    if f is None:
        try:
            f = ImageFont.load_default()
        except Exception:
            f = None
    _font_cache[key] = f
    return f


# ------------------------- 数据清洗 -------------------------
def _num(v):
    try:
        return int(float(v))
    except Exception:
        return 0


def _fmt(n):
    return "{:,}".format(int(n))


def _f(r, camel, snake, default=""):
    if not isinstance(r, dict):
        return default
    v = r.get(camel)
    if v is None or v == "":
        v = r.get(snake)
    return default if v is None else v


def _heroes(r, camel, snake):
    raw = _f(r, camel, snake, None)
    if isinstance(raw, str):
        try:
            import json
            raw = json.loads(raw)
        except Exception:
            return []
    return raw if isinstance(raw, list) else []


def _hero_parts(h):
    """name 形如「姓名|兵种|阵营」。"""
    raw = str((h or {}).get("name") or "")
    p = raw.split("|")
    while len(p) < 3:
        p.append("")
    return p[0] or raw, p[1], p[2]


def _hero_skills(h):
    out = []
    for i in (1, 2, 3):
        s = (h or {}).get("skill%dName" % i)
        if s:
            out.append(str(s).split("|")[0])
    return out


def outcome(result):
    """返回 'attack' / 'defend' / 'draw' / ''。"""
    r = _num(result)
    if r in ATTACK_WIN:
        return "attack"
    if r == 0:
        return "defend"
    if r in DRAW_RESULTS:
        return "draw"
    return ""


def exchange_info(r):
    """返回 (文本, 是否为优势)。口径与网页端一致：敌方损失 / 我方损失。"""
    ex = (r or {}).get("exchange")
    if isinstance(ex, dict) and ex.get("ourLost") is not None:
        our = _num(ex.get("ourLost"))
        enemy = _num(ex.get("enemyLost"))
        if our <= 0:
            return ("∞ 无损", True) if enemy > 0 else ("—", None)
        e = enemy / float(our)
        return ("%.2f" % e, True if e >= 1 else (None if e >= 0.5 else False))
    att_hp, att_now = _num(_f(r, "attackHp", "attack_hp", 0)), _num(_f(r, "attackNow", "attack_now", 0))
    def_hp, def_now = _num(_f(r, "defendHp", "defend_hp", 0)), _num(_f(r, "defendNow", "defend_now", 0))
    att_lost = max(0, att_hp - att_now)
    def_lost = max(0, def_hp - def_now)
    if att_lost <= 0 and def_lost > 0:
        return "∞ 无损", True
    if att_lost > 0:
        e = def_lost / float(att_lost)
        return "%.2f" % e, True if e >= 1 else (None if e >= 0.5 else False)
    return "—", None


# ------------------------- 绘制基元 -------------------------
def _gradient(draw, x0, y0, x1, y1, c0, c1):
    """竖直渐变。"""
    h = max(1, y1 - y0)
    for i in range(h):
        t = i / float(h - 1) if h > 1 else 0
        col = tuple(int(c0[i] + (c1[i] - c0[i]) * t) for i in range(3))
        draw.line([(x0, y0 + i), (x1, y0 + i)], fill=col)


def _mix(c0, c1, t):
    return tuple(int(c0[i] + (c1[i] - c0[i]) * t) for i in range(3))


def _chip(draw, x, y, text, bg, fg=(255, 255, 255), fsize=13):
    """圆角胶囊标签，返回画完后的右边界。"""
    f = font(fsize)
    tw = _measure(draw, text, fsize)
    pad_x, pad_y = 12, 5
    w, h = tw + pad_x * 2, fsize + pad_y * 2
    draw.rounded_rectangle([x, y, x + w, y + h], radius=h // 2, fill=bg)
    draw.text((x + pad_x, y + pad_y), text, font=f, fill=fg)
    return x + w + 10


def _text(draw, xy, text, fsize=13, color=None, bold=False, anchor=None):
    draw.text(xy, text, font=font(fsize, bold), fill=color or C["text"], anchor=anchor)


def _measure(draw, text, fsize=13, bold=False):
    try:
        return int(draw.textlength(text, font=font(fsize, bold)))
    except Exception:
        return len(text) * fsize


# ------------------------- 各区块 -------------------------
def _side_block_h(list_):
    """预估一侧阵容块高度（与 _draw_side 的实际推进保持一致）。"""
    if not list_:
        return 78
    return 50 + len(list_) * 104


def _draw_side(draw, x, y, cw, list_, title, is_win, accent):
    """画一侧阵容，返回底部 y。"""
    f = font(15, True)
    head_h = 42
    draw.rounded_rectangle([x, y, x + cw, y + head_h], radius=8, fill=accent)
    _text(draw, (x + 14, y + 12), title, 15, C["white"], True)
    if is_win is True:
        bx = x + cw - 14 - 34
        draw.rounded_rectangle([bx, y + 9, bx + 34, y + 33], radius=12, fill=C["white"])
        _text(draw, (bx + 17, y + 21), "胜", 13, accent, True, anchor="mm")
    elif is_win is False:
        bx = x + cw - 14 - 34
        draw.rounded_rectangle([bx, y + 9, bx + 34, y + 33], radius=12, fill=C["white"])
        _text(draw, (bx + 17, y + 21), "败", 13, C["bad"], True, anchor="mm")

    cy = y + head_h + 8
    if not list_:
        _text(draw, (x + 14, cy + 6), "无明细", 13, C["muted"])
        return cy + 30

    for h in list_:
        name, troop, nation = _hero_parts(h)
        lv = _num(h.get("level"))
        full = _num(h.get("fullSoldier"))
        cur = _num(h.get("curSoldier"))
        pct = int(round(cur / float(full) * 100)) if full else 0
        pct = max(0, min(100, pct))

        _text(draw, (x + 14, cy), name, 15, C["text"], True)
        meta = troop + ("·" + nation if nation else "") + " Lv%d" % lv
        _text(draw, (x + 14, cy + 22), meta, 12, C["muted"])

        # 战法 chips
        sx = x + 14
        for s in _hero_skills(h)[:3]:
            tw = _measure(draw, s, 11)
            draw.rounded_rectangle([sx, cy + 42, sx + tw + 14, cy + 62], radius=9,
                                   fill=(239, 246, 255))
            _text(draw, (sx + 7, cy + 45), s, 11, C["primary"])
            sx += tw + 14 + 6

        # 兵力条
        bar_x, bar_y, bar_w = x + 14, cy + 70, cw - 28
        draw.rounded_rectangle([bar_x, bar_y, bar_x + bar_w, bar_y + 8], radius=4,
                               fill=C["line"])
        col = C["good"] if pct > 60 else (C["warn"] if pct > 25 else C["bad"])
        if pct > 0:
            draw.rounded_rectangle([bar_x, bar_y, bar_x + max(3, int(bar_w * pct / 100)), bar_y + 8],
                                   radius=4, fill=col)
        _text(draw, (bar_x + bar_w, bar_y + 12), "余 %s / %s" % (_fmt(cur), _fmt(full)),
              11, C["muted"], anchor="ra")
        cy += 104
    return cy


def _draw_compare(draw, x, y, w, att_hp, att_now, def_hp, def_now, mvp):
    """兵力对比面板，返回底部 y。"""
    rows = [
        ("进攻方", att_hp, att_now, C["primary"]),
        ("防守方", def_hp, def_now, C["bad"]),
    ]
    ph = 42 + len(rows) * 46 + (26 if mvp else 0)
    draw.rounded_rectangle([x, y, x + w, y + ph], radius=10, fill=C["panel"],
                           outline=C["line"], width=1)
    _text(draw, (x + 18, y + 16), "兵力对比", 13, C["muted"])
    cy = y + 42
    for label, total, now, color in rows:
        lost = max(0, total - now)
        pct = int(round(now / float(total) * 100)) if total else 0
        pct = max(0, min(100, pct))
        _text(draw, (x + 18, cy), label, 13, C["text"])
        _text(draw, (x + w - 18, cy),
              "总 %s · 损 %s · 存 %s" % (_fmt(total), _fmt(lost), _fmt(now)),
              13, C["muted"], anchor="ra")
        bx, by, bw = x + 18, cy + 22, w - 36
        draw.rounded_rectangle([bx, by, bx + bw, by + 10], radius=5, fill=C["line"])
        if pct > 0:
            draw.rounded_rectangle([bx, by, bx + max(3, int(bw * pct / 100)), by + 10],
                                   radius=5, fill=color)
        cy += 46
    if mvp:
        mname, _, _ = _hero_parts(mvp)
        label = "等级最高："
        _text(draw, (x + 18, cy - 4), label, 13, C["muted"])
        nx = x + 18 + _measure(draw, label, 13)
        _text(draw, (nx, cy - 4), mname, 13, C["text"], True)
        _text(draw, (nx + _measure(draw, mname, 13, True) + 6, cy - 4),
              "Lv%d" % _num(mvp.get("level")), 13, C["muted"])
    return y + ph


# ------------------------- 主入口 -------------------------
def render(report):
    """把一条战报渲染成 750px 宽的竖版长图，返回 PIL.Image。"""
    r = report or {}
    att = _heroes(r, "attackHeroInfo", "attack_hero")
    def_ = _heroes(r, "defendHeroInfo", "defend_hero")
    att_name = _f(r, "attackName", "attack_name", "进攻方")
    def_name = _f(r, "defendName", "defend_name", "防守方")
    att_union = _f(r, "attackUnionName", "attack_union_name", "")
    def_union = _f(r, "defendUnionName", "defend_union_name", "")
    time_str = _f(r, "timeStr", "time_str", "")
    wid = _f(r, "widName", "wid_name", "")
    result_str = _f(r, "resultStr", "result_str", "")
    oc = outcome(_f(r, "result", "result", 0))

    att_hp = _num(_f(r, "attackHp", "attack_hp", 0))
    att_now = _num(_f(r, "attackNow", "attack_now", 0))
    def_hp = _num(_f(r, "defendHp", "defend_hp", 0))
    def_now = _num(_f(r, "defendNow", "defend_now", 0))

    ex_text, _good = exchange_info(r)

    mvp = None
    for h in att + def_:
        if mvp is None or _num(h.get("level")) > _num(mvp.get("level")):
            mvp = h

    # ---- 计算总高 ----
    header_h = 190
    side_h = max(_side_block_h(att), _side_block_h(def_))
    compare_h = 42 + 2 * 46 + (26 if mvp else 0)
    footer_h = 46
    total_h = header_h + 20 + side_h + 20 + compare_h + 18 + footer_h
    total_h = max(total_h, 900)   # 分享长图下限，避免矮得不像长图

    img = Image.new("RGB", (W, total_h), C["bg"])
    draw = ImageDraw.Draw(img)

    # ---- 页头 ----
    _gradient(draw, 0, 0, W, header_h, C["dark"], C["primary"])
    _text(draw, (PAD + 6, 26), "ALLIANCE OPS · 战报", 13, (222, 232, 250))
    _text(draw, (PAD + 6, 50), str(att_name), 26, C["white"], True)
    if att_union:
        aw = _measure(draw, str(att_name), 26, True)
        _text(draw, (PAD + 6 + aw + 10, 60), "[%s]" % att_union, 14, (200, 214, 240))
    line2 = "vs %s" % def_name
    if def_union:
        line2 += " [%s]" % def_union
    if wid:
        line2 += " · 目标 %s" % wid
    _text(draw, (PAD + 6, 88), line2, 14, (219, 229, 246))

    chip_y = 122
    # 胶囊底色：取页头渐变在该行的颜色，再提亮一点，模拟半透明白
    chip_bg = _mix(_mix(C["dark"], C["primary"], chip_y / float(header_h)), (255, 255, 255), 0.18)
    label = result_str or ("攻方获胜" if oc == "attack" else
                           "守方获胜" if oc == "defend" else
                           "平局" if oc == "draw" else "交战")
    cx = _chip(draw, PAD + 6, chip_y, label, chip_bg)
    cx = _chip(draw, cx, chip_y, "兵力交换比 %s" % ex_text, chip_bg)
    if time_str:
        _chip(draw, cx, chip_y, str(time_str), chip_bg)

    # ---- 双方阵容 ----
    gap = 16
    cw = (W - PAD * 2 - gap) // 2
    top = header_h + 20
    _draw_side(draw, PAD, top, cw, att, "进攻方", oc == "attack", C["primary"])
    _draw_side(draw, PAD + cw + gap, top, cw, def_, "防守方", oc == "defend", C["bad"])

    # ---- 兵力对比 ----
    cy = top + side_h + 20
    _draw_compare(draw, PAD, cy, W - PAD * 2, att_hp, att_now, def_hp, def_now, mvp)

    # ---- 页脚 ----
    fy = total_h - footer_h
    draw.rectangle([0, fy, W, total_h], fill=C["dark"])
    _text(draw, (PAD + 6, fy + 16), "由ALLIANCE OPS生成", 12, (196, 206, 226))
    _text(draw, (W - PAD - 6, fy + 16), time.strftime("%Y-%m-%d %H:%M:%S"), 12,
          (196, 206, 226), anchor="ra")

    return img


def default_name(report):
    who = _f(report or {}, "attackName", "attack_name", "战报")
    return "战报_%s_%s.png" % (who, time.strftime("%Y%m%d_%H%M%S"))


def save(report, path=None, folder=None):
    """生成并保存 PNG，返回文件路径。"""
    img = render(report)
    if not path:
        if not folder:
            folder = os.path.join(os.path.expanduser("~"), "Pictures", "战报图片")
        try:
            os.makedirs(folder, exist_ok=True)
        except Exception:
            folder = os.path.join(os.path.expanduser("~"), "Pictures")
        path = os.path.join(folder, default_name(report))
    img.save(path, "PNG")
    return path
