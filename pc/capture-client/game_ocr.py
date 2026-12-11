# -*- coding: utf-8 -*-
"""
屏幕识别：把游戏画面变成结构化事件
==================================
数据端只能看到网络包，看不到玩家「点了哪块地、派了哪队、什么时候到」。
本模块用本地 OCR（ocr_server.py，127.0.0.1:8123）补上这一段：

    截屏 → OCR 文本框 → 版式还原（竖排/同行合并）→ 按游戏文案解析成事件

对外提供：
    grab(region)                截屏，返回 (png 字节, PIL.Image, 区域)
    ocr_image(png)              调 OCR 服务，返回带像素坐标的文本框
    tag_colors(image, boxes)    给每个框打 red/green/blue/other 颜色标签
    read_lines(boxes)           版式还原：把拆碎的框粘回「一行 / 一列」文字
    parse_land(boxes)           地块面板：坐标 / 等级 / 地名 / 守军 / 产量
    parse_march(boxes)          行军面板：到达时刻 / 行军时长 / 行军距离
    parse_team(boxes)           阵容：三将名字 + 阵位 + 兵种 + 兵力 + 统御
    find_enemy_tags(boxes, img) 大地图上的敌方行军条（红横幅 + 倒计时 + 兵种图标）
    classify_troop_icon(img, b) 用图标模板匹配认敌方兵种
    find_team_cards(boxes, img) 左下角我方部队卡：绿色状态图标 + 武将名 + 倒计时
    parse_builds(boxes, img)    建设倒计时：建设中列表 / 地图要塞牌的名称 + 时间
    parse_page(boxes, img)      一次识别的全量结论，含停在哪个界面

识别不到就返回空结果，绝不编造数据；调用方按「有没有坐标 / 有没有队伍」决定要不要上报。

标定依据（capture-client/calibration/ 里的四张真机截图，务必按实测文案匹配）：
    land.png             土地面板   土地Lv.3 / 益州-梓潼-汉寿（595，13）/ 守军兵力 2550
    dispatch_pick.png    选队页     请选择部队 + 三张「候选部队」卡（不是一队三人！）
    dispatch_confirm.png 确认页     大营/中军/前锋 + 行军时长 00:01:07 + 到达时刻 2026-10-25 04:02:02
    enemy_tag.png        敌方行军条 缘义|缘愿 横幅 + 00:49:36 倒计时 + 红色马形兵种图标
    team_cards/*.png     我方部队卡 待命(城门)/行动(马+倒计时)/征兵(卷轴+倒计时)/停留(帐篷)
真机 OCR 的两个坑：「出征」几乎每次被认成「出证」，「卫瓘」被认成「卫璀」；
倒计时 00:49:36 和顶栏 04:00:32 都是 HH:MM:SS，不能见时间就当行军时长。
"""

from __future__ import annotations

import difflib
import io
import json
import math
import re
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

OCR_URL = "http://127.0.0.1:8123/api/ocr"
OCR_HEALTH = "http://127.0.0.1:8123/api/ocr/health"

BASE_DIR = Path(__file__).resolve().parent
ICON_DIR = BASE_DIR / "calibration" / "troop_icons"
ICON_COLLECT_DIR = ICON_DIR / "collected"
TEAM_ICON_DIR = BASE_DIR / "calibration" / "team_icons"
TEAM_CARD_DIR = BASE_DIR / "calibration" / "team_cards"

try:  # 武将表是可选依赖：缺表时只做文本识别，不做名字归一
    from game_heroes import HERO_NAMES, SKILL_NAMES  # type: ignore
except Exception:  # pragma: no cover
    HERO_NAMES, SKILL_NAMES = {}, {}

_HERO_INDEX: Dict[str, Tuple[str, str]] = {}
for _raw in HERO_NAMES.values():
    _parts = str(_raw).split("|")
    if len(_parts) >= 2 and _parts[0]:
        _HERO_INDEX.setdefault(_parts[0], (_parts[1], _parts[2] if len(_parts) > 2 else ""))
_HERO_KEYS = list(_HERO_INDEX.keys())
_HERO_BY_FIRST: Dict[str, List[str]] = {}
for _name in _HERO_KEYS:
    _HERO_BY_FIRST.setdefault(_name[0], []).append(_name)

_SKILL_INDEX = set()
for _raw in SKILL_NAMES.values():
    _SKILL_INDEX.add(str(_raw).split("|")[0])

# 武将表里的兵种是单字（骑/步/弓/器/水），画面和上报都用全称
TROOP_SHORT = ("骑", "弓", "步", "器", "水")
TROOP_WORDS = ("骑兵", "弓兵", "步兵", "器械", "水军", "重步", "重骑", "名枪", "连弩", "象兵", "白马", "先登")
TROOP_FULL = {"骑": "骑兵", "弓": "弓兵", "步": "步兵", "器": "器械", "水": "水军"}
TROOP_SHORT_OF = {v: k for k, v in TROOP_FULL.items()}
LAND_TYPES = ("木材", "石料", "粮食", "铁矿", "铜矿", "垦地", "城池", "关隘", "要塞", "码头", "渡口", "粮仓", "营寨")
NATIONS = "魏蜀吴群汉"

# 真机 OCR 稳定误读：只在「判断文案是不是某个词」时替换，不回写原始文本
WORD_FIXES = (("出证", "出征"), ("连读出征", "连续出征"), ("领士", "领土"))
# 武将名里的形近字：瓘 常被拆成「王+雚」再认成「璀」
HERO_CHAR_FIX = str.maketrans({"璀": "瓘", "怹": "您"})

COORD_RE = re.compile(r"[（(]\s*(\d{1,4})\s*[,，]\s*(\d{1,4})\s*[)）]")
LEVEL_RE = re.compile(r"[Ll][Vv]\.?\s*(\d{1,2})")
CLOCK_RE = re.compile(r"^(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?$")
HHMMSS_RE = re.compile(r"\b(\d{1,2}):(\d{2}):(\d{2})\b")


def clock_digits(text: Any) -> str:
    """倒计时/时刻框里只留数字和冒号：OCR 偶尔在中间塞空格或把「:」认成「：」。"""
    return re.sub(r"[^0-9:：]", "", str(text or ""))


def fix_text(text: Any) -> str:
    out = str(text or "")
    for src, dst in WORD_FIXES:
        if src != dst:
            out = out.replace(src, dst)
    return out


def has_word(text: Any, *words: str) -> bool:
    """文案匹配走修正后的文本：画面里的「出证」就是「出征」。"""
    fixed = fix_text(text)
    return any(word in fixed for word in words)


# ---------------------------------------------------------------------------
# 截屏 / OCR
# ---------------------------------------------------------------------------

def grab(region: Optional[Tuple[int, int, int, int]] = None):
    """region = (left, top, width, height)；不传则整屏。多屏时负坐标也能截到。"""
    from PIL import ImageGrab
    bbox = None
    if region:
        left, top, width, height = (int(v) for v in region[:4])
        # ImageGrab 要的是 (左, 上, 右, 下)，不能直接把宽高塞进去
        bbox = (left, top, left + width, top + height)
    img = ImageGrab.grab(bbox=bbox, all_screens=True)
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="PNG", optimize=False)
    return buf.getvalue(), img, (img.width, img.height)


def _service_base(url: str) -> str:
    """从旧式完整 URL 里取出服务根，供 vision_client 使用。"""
    if url and "/api/" in url:
        return url.split("/api/", 1)[0]
    return url.rstrip("/") if url else ""


def ocr_image(png_bytes: bytes, timeout: int = 180, url: str = OCR_URL) -> Dict[str, Any]:
    """文字识别：统一走 vision_client 的 /api/vision/ocr（接口契约不变）。

    vision_client 会强制本地回环直连，绕开系统代理造成的 502。
    """
    try:
        import vision_client
        return vision_client.ocr(png_bytes, timeout=timeout, base=_service_base(url))
    except ImportError:  # 独立运行 game_ocr.py 时没有 vision_client，退回原始实现
        req = urllib.request.Request(url, data=png_bytes, method="POST",
                                     headers={"Content-Type": "image/png"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                return json.loads(res.read().decode("utf-8", "replace"))
        except (urllib.error.URLError, OSError, ValueError) as exc:
            return {"ok": False, "error": str(exc), "boxes": []}


def analyze_image(png_bytes: bytes, timeout: int = 240, url: str = OCR_URL) -> Dict[str, Any]:
    """图像识别：一次调用同时拿到带颜色标注的 boxes 与 page 结构化结论。

    服务端端点 POST /api/vision/analyze。返回的 page 与本地 parse_page() 逐字段
    一致，调用方（screen_watcher）无需再跑一遍解析。
    """
    try:
        import vision_client
        return vision_client.analyze(png_bytes, timeout=timeout, base=_service_base(url))
    except ImportError:
        return {"ok": False, "error": "缺少 vision_client.py", "boxes": []}


def analyze_or_fallback(png_bytes: bytes, image, timeout: int = 240):
    """屏幕识别统一入口：优先服务端图像识别，老服务/网络异常时退回本地解析。

    返回 (res, boxes, page)。老版本独立服务只有 /api/ocr（无 analyze），
    或用户仍在跑数据端内嵌的旧 OCR 进程时，这条降级保证功能不中断。
    """
    res = analyze_image(png_bytes, timeout=timeout)
    if res.get("ok") and res.get("page"):
        return res, res.get("boxes") or [], res["page"]
    res = ocr_image(png_bytes)
    if not res.get("ok"):
        return res, [], {}
    boxes = res.get("boxes") or []
    tag_colors(image, boxes)
    return res, boxes, parse_page(boxes, image)


def ocr_file(path: str) -> Dict[str, Any]:
    with open(path, "rb") as handle:
        return ocr_image(handle.read())


def health(timeout: int = 3) -> Dict[str, Any]:
    try:
        with urllib.request.urlopen(OCR_HEALTH, timeout=timeout) as res:
            return json.loads(res.read().decode("utf-8", "replace"))
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def shift_origin(boxes: List[Dict[str, Any]], region: Optional[Tuple[int, int, int, int]]) -> List[Dict[str, Any]]:
    """把框坐标换算回整屏坐标系，沙盘上标点要用屏幕绝对位置时才需要。"""
    if not region:
        return boxes
    dx, dy = int(region[0]), int(region[1])
    for box in boxes:
        box["sx"] = round(box.get("x", 0) + dx, 1)
        box["sy"] = round(box.get("y", 0) + dy, 1)
    return boxes


# ---------------------------------------------------------------------------
# 颜色：红色=敌方，绿色/蓝色=友方或我方
# ---------------------------------------------------------------------------

def box_color(image, box: Dict[str, Any]) -> str:
    """取框内「有颜色的笔画像素」求均值，判断这块文字是什么颜色。"""
    try:
        w, h = image.size
        x0 = max(0, int(box.get("x", 0)))
        y0 = max(0, int(box.get("y", 0)))
        x1 = min(w, x0 + int(box.get("w", 0) or 1))
        y1 = min(h, y0 + int(box.get("h", 0) or 1))
        if x1 - x0 < 3 or y1 - y0 < 3:
            return "other"
        crop = image.convert("RGB").crop((x0, y0, x1, y1))
        px = list(crop.getdata())
    except Exception:
        return "other"
    acc = [0, 0, 0]
    n = 0
    for r, g, b in px:
        if max(r, g, b) - min(r, g, b) < 45:  # 灰白底和描边不算
            continue
        acc[0] += r
        acc[1] += g
        acc[2] += b
        n += 1
    if n < max(6, (x1 - x0) * (y1 - y0) * 0.002):
        return "other"
    R, G, B = acc[0] / n, acc[1] / n, acc[2] / n
    if R - max(G, B) > 28:
        return "red"
    if G - max(R, B) > 18:
        return "green"
    if B - max(R, G) > 18:
        return "blue"
    if R > 150 and G > 110 and B < 90:
        return "gold"
    return "other"


def tag_colors(image, boxes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    for box in boxes:
        box["color"] = box_color(image, box)
    return boxes


# ---------------------------------------------------------------------------
# 文本归一与名字匹配
# ---------------------------------------------------------------------------

def norm_text(text: Any) -> str:
    return re.sub(r"[^一-龥A-Za-z0-9]", "", str(text or ""))


def match_hero(text: Any, min_ratio: float = 0.66) -> Optional[str]:
    """OCR 出来的名字先精确、再形近字修正、最后才模糊比对。

    两个字的名字不允许只靠相似度命中（会把「卫瓘」配到「卫青」），
    但「首字相同 + 长度相同 + 全表里只有这一个候选」可以放行 ——
    真机截图里「卫瓘」被认成「卫璀」就是靠这条兜住的。
    """
    clean = norm_text(text)
    if not clean:
        return None
    if clean in _HERO_INDEX:
        return clean
    fixed = clean.translate(HERO_CHAR_FIX)
    if fixed in _HERO_INDEX:
        return fixed
    if len(clean) <= 2:
        same = [n for n in _HERO_BY_FIRST.get(clean[0], []) if len(n) == len(clean)]
        return same[0] if len(same) == 1 and len(clean) == 2 else None
    best, best_ratio = None, 0.0
    for name in _HERO_KEYS:
        if abs(len(name) - len(clean)) > 2:
            continue
        ratio = difflib.SequenceMatcher(None, clean, name).ratio()
        if name in clean:
            ratio = max(ratio, 0.95)
        if ratio > best_ratio:
            best, best_ratio = name, ratio
    return best if best_ratio >= min_ratio else None


def find_heroes(text: Any) -> List[str]:
    """一行里塞了多个武将名（「守军 刘备 关羽 张飞」）时按子串全部取出来。"""
    clean = norm_text(text).translate(HERO_CHAR_FIX)
    if not clean:
        return []
    found = []
    for name in sorted(_HERO_KEYS, key=len, reverse=True):
        if name and name in clean:
            found.append(name)
            clean = clean.replace(name, "　" * len(name))
            if len(found) >= 5:
                break
    return found


def hero_troop(name: str) -> Tuple[str, str]:
    return _HERO_INDEX.get(name, ("", ""))


def match_skill(text: Any) -> Optional[str]:
    clean = norm_text(text)
    if len(clean) < 2:
        return None
    for name in _SKILL_INDEX:
        if name and (name == clean or (len(name) >= 3 and name in clean)):
            return name
    return None


# ---------------------------------------------------------------------------
# 版式还原：OCR 会把竖排名字拆成上下两框，把同一行标签切成左右两框
# ---------------------------------------------------------------------------

def _box(item: Dict[str, Any]) -> Dict[str, float]:
    return {"x": float(item.get("x", 0) or 0), "y": float(item.get("y", 0) or 0),
            "w": float(item.get("w", 0) or 1), "h": float(item.get("h", 0) or 1)}


def _overlap(a: Dict[str, float], b: Dict[str, float], axis: str) -> float:
    """两框在某个轴上的重叠比例（按较窄的那个算）。axis = "x" / "y"。"""
    size = "w" if axis == "x" else "h"
    lo = max(a[axis], b[axis])
    hi = min(a[axis] + a[size], b[axis] + b[size])
    return max(0.0, hi - lo) / max(1.0, min(a[size], b[size]))


def _is_narrow(item: Dict[str, float]) -> bool:
    """竖排文字框：宽不超过 1.35 倍字高（横排长条不参与纵向合并）。"""
    return item["w"] <= 1.35 * max(1.0, item["h"])


def merge_stacked(boxes: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """把竖排被拆碎的框粘回来：「卫」+「璀」→「卫璀」。"""
    items = []
    for src in boxes:
        text = str(src.get("text", "")).strip()
        if not text:
            continue
        item = dict(src)
        item.update(_box(src))
        item["text"] = text
        items.append(item)
    changed = True
    while changed:
        changed = False
        items.sort(key=lambda it: (it["y"], it["x"]))
        for i, a in enumerate(items):
            if not _is_narrow(a):
                continue
            for j in range(i + 1, len(items)):
                b = items[j]
                if not _is_narrow(b):
                    continue
                if _overlap(a, b, "x") < 0.5:
                    continue
                gap = b["y"] - (a["y"] + a["h"])
                if gap > 0.9 * min(a["h"], b["h"]) or gap < -0.6 * a["h"]:
                    continue
                if (b["y"] + b["h"]) - a["y"] > 7 * max(a["h"], b["h"]):
                    continue
                a["text"] += b["text"]
                a["h"] = (b["y"] + b["h"]) - a["y"]
                a["w"] = max(a["w"], b["w"])
                a["x"] = min(a["x"], b["x"])
                items.pop(j)
                changed = True
                break
            if changed:
                break
    for item in items:
        item["text"] = str(item["text"])
    return items


def merge_side_by_side(items: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """把横排被拆碎的字粘回来：「大」+「营」→「大营」（阵位标签就是这么散的）。"""
    out = [dict(it) for it in items]
    changed = True
    while changed:
        changed = False
        out.sort(key=lambda it: (it["x"], it["y"]))
        for i, a in enumerate(out):
            for j in range(i + 1, len(out)):
                b = out[j]
                if _overlap(a, b, "y") < 0.6:
                    continue
                gap = b["x"] - (a["x"] + a["w"])
                if gap > 0.4 * min(a["h"], b["h"]):
                    continue
                a["text"] = str(a["text"]) + str(b["text"])
                a["w"] = (b["x"] + b["w"]) - a["x"]
                a["h"] = max(a["h"], b["h"])
                out.pop(j)
                changed = True
                break
            if changed:
                break
    return out


def read_lines(boxes: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """返回「行」列表：同一水平带上的框按 x 拼成一句，供正则直接命中。

    游戏里的标签经常是「守军强度」+「2550」两个框，拼成一行才认得出来；
    挨得足够近的两块（「大」+「营」）中间不加空格，否则词就散了。
    """
    items = merge_stacked(boxes)
    rows: List[List[Dict[str, Any]]] = []
    for item in sorted(items, key=lambda it: it["y"] + it["h"] / 2.0):
        cy = item["y"] + item["h"] / 2.0
        placed = False
        for row in rows:
            band = row[0]
            reach = 0.6 * max(band["h"], item["h"])
            if abs((band["y"] + band["h"] / 2.0) - cy) <= reach:
                row.append(item)
                placed = True
                break
        if not placed:
            rows.append([item])
    lines = []
    for row in rows:
        row.sort(key=lambda it: it["x"])
        parts = []
        prev = None
        for item in row:
            if prev is not None:
                gap = item["x"] - (prev["x"] + prev["w"])
                join = "" if gap < 0.55 * max(prev["h"], item["h"]) else " "
            else:
                join = ""
            parts.append(join + str(item["text"]))
            prev = item
        head = row[0]
        lines.append({
            "text": "".join(parts),
            "x": head["x"],
            "y": min(it["y"] for it in row),
            "w": max(it["x"] + it["w"] for it in row) - head["x"],
            "h": max(it["h"] for it in row),
            "items": row,
        })
    return lines


def _join(boxes: Sequence[Dict[str, Any]]) -> str:
    return "  ".join(str(b.get("text", "")) for b in boxes)


def _lines_of(boxes, lines=None) -> List[Dict[str, Any]]:
    return lines if lines is not None else read_lines(boxes)


def _find_line(lines: Sequence[Dict[str, Any]], *keys: str) -> str:
    for line in lines:
        if has_word(line["text"], *keys):
            return str(line["text"])
    return ""


def _search_lines(lines: Sequence[Dict[str, Any]], pattern: str):
    """标签和数值经常是两个框，只有按「行」拼起来才挨在一起（整屏拼接的顺序不保证）。"""
    rx = re.compile(pattern)
    for line in lines:
        hit = rx.search(str(line.get("text", "")))
        if hit:
            return hit
    return None


# ---------------------------------------------------------------------------
# 解析器
# ---------------------------------------------------------------------------

LAND_TITLE_RE = re.compile(r"土地\s*[Ll][Vv]\.?\s*(\d{1,2})")
LAND_PATH_RE = re.compile(r"([一-龥]{1,8}(?:[-—·][一-龥]{1,8}){1,3})\s*[（(]\s*(\d{1,4})\s*[,，]\s*(\d{1,4})\s*[)）]")
GARRISON_LEVEL_RE = re.compile(r"守军强度\D{0,6}?(\d{1,2})")
GARRISON_TROOPS_RE = re.compile(r"守军兵力\D{0,6}(\d{1,6})")
OUTPUT_RE = re.compile(r"(粮草|木材|石料|铁料|铁矿|铜矿|垦地)\s*[+＋]?\s*(\d+)\s*/\s*小时")


def parse_land(boxes: Sequence[Dict[str, Any]], lines=None) -> Dict[str, Any]:
    """地块信息面板：坐标 + 等级 + 州郡县名 + 守军 + 产量。

    坐标优先取面板标题里的「益州-梓潼-汉寿（595，13）」，
    右上角小地图那组读数只是兜底。
    """
    lines = _lines_of(boxes, lines)
    text = fix_text(_join(boxes))
    out: Dict[str, Any] = {"x": None, "y": None, "level": None, "kind": "", "name": "",
                           "path": "", "garrisonLevel": None, "garrisonTroops": None,
                           "output": None, "outputKind": "", "developable": False,
                           "raw": _join(boxes)[:400]}
    # 目标地块的等级要跟着坐标读：选队页上面还挂着「出发点 土地Lv.5」，只认带坐标那一行
    title = ""
    for line in lines:
        t = str(line.get("text", ""))
        if LAND_TITLE_RE.search(t) and COORD_RE.search(t):
            title = t
            break
    if not title:
        title = _find_line(lines, "土地Lv", "土地lv", "土地 L")
    hit = LAND_TITLE_RE.search(title or text)
    if hit:
        out["level"] = int(hit.group(1))
        out["kind"] = "土地"
    if out["level"] is None:
        lvl = re.search(r"(\d{1,2})\s*级\s*([一-龥]{1,4})?", text)
        if lvl:
            out["level"] = int(lvl.group(1))
            out["kind"] = (lvl.group(2) or "").strip()
    path = LAND_PATH_RE.search(text)
    if path:
        out["path"] = path.group(1)
        out["name"] = re.split(r"[-—·]", path.group(1))[-1]
        out["x"], out["y"] = int(path.group(2)), int(path.group(3))
    if out["x"] is None:
        coord = COORD_RE.search(text)
        if coord:
            out["x"], out["y"] = int(coord.group(1)), int(coord.group(2))
    g = _search_lines(lines, GARRISON_LEVEL_RE.pattern) or GARRISON_LEVEL_RE.search(text)
    if g:
        out["garrisonLevel"] = int(g.group(1))
    g = _search_lines(lines, GARRISON_TROOPS_RE.pattern) or GARRISON_TROOPS_RE.search(text)
    if g:
        out["garrisonTroops"] = int(g.group(1))
    o = _search_lines(lines, OUTPUT_RE.pattern) or OUTPUT_RE.search(text)
    if o:
        out["outputKind"] = o.group(1)
        out["output"] = int(o.group(2))
    out["developable"] = "可开发" in text
    if not out["kind"]:
        for word in LAND_TYPES:
            if word in text:
                out["kind"] = word
                break
    return out


ARRIVE_FULL_RE = re.compile(r"到达时刻\D{0,3}?(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?\s*"
                            r"(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?")
ARRIVE_RE = re.compile(r"(到达|抵达|预计)[^0-9]{0,4}(\d{1,2})[:：](\d{2})(?:[:：](\d{2}))?")
MARCH_DUR_RE = re.compile(r"(行军时长|行军时间|耗时|时长)\D{0,3}?(\d{1,2}):(\d{2}):(\d{2})"
                          r"|(行军时长|行军时间|耗时|时长)\D{0,3}?(\d{1,2}):(\d{2})(?!\d)")
MARCH_DIST_RE = re.compile(r"行军距离\D{0,3}?(\d{1,3}(?:\.\d{1,2})?)")
ENEMY_TROOPS_RE = re.compile(r"敌军兵力\D{0,4}(\d{1,6})")


def parse_march(boxes: Sequence[Dict[str, Any]], lines=None, labeled_only: bool = False) -> Dict[str, Any]:
    """出征确认页：到达时刻（完整日期时间）+ 行军时长（秒）+ 行军距离。

    画面里 HH:MM:SS 出现的地方不止一处（顶栏倒计时、敌方行军条都长一样），
    所以只认带「行军时长 / 到达时刻」前缀的那一行；labeled_only 用于大地图。
    """
    lines = _lines_of(boxes, lines)
    out: Dict[str, Any] = {"arriveClock": "", "arriveTime": "", "marchSeconds": None,
                           "marchDistance": None, "enemyTroops": None}
    text = fix_text(_join(boxes))
    full = ARRIVE_FULL_RE.search(text)
    if full:
        y, mo, d, hh, mm = (int(full.group(i)) for i in range(1, 6))
        ss = int(full.group(6) or 0)
        out["arriveTime"] = "%04d-%02d-%02d %02d:%02d:%02d" % (y, mo, d, hh, mm, ss)
        out["arriveClock"] = "%02d:%02d:%02d" % (hh, mm, ss)
    else:
        hit = ARRIVE_RE.search(text)
        if hit:
            out["arriveClock"] = "%02d:%02d:%s" % (int(hit.group(2)), int(hit.group(3)),
                                                   str(hit.group(4) or "00").zfill(2))
    dur = MARCH_DUR_RE.search(text)
    if dur:
        if dur.group(2):
            out["marchSeconds"] = int(dur.group(2)) * 3600 + int(dur.group(3)) * 60 + int(dur.group(4))
        else:
            out["marchSeconds"] = int(dur.group(6)) * 60 + int(dur.group(7))
    dist = MARCH_DIST_RE.search(text)
    if dist:
        out["marchDistance"] = float(dist.group(1))
    foe = ENEMY_TROOPS_RE.search(text)
    if foe:
        out["enemyTroops"] = int(foe.group(1))
    if out["marchSeconds"] is None and not labeled_only:
        # 少数机型上「行军」和时长会掉到两行里，退一步在同一行找
        row = _find_line(lines, "行军", "耗时", "时长")
        near = HHMMSS_RE.search(row) if row else None
        if near and "距离" not in row:
            out["marchSeconds"] = int(near.group(1)) * 3600 + int(near.group(2)) * 60 + int(near.group(3))
    return out


TOTAL_TROOPS_RE = re.compile(r"总兵力\D{0,4}(\d{1,6})")
SIEGE_RE = re.compile(r"攻城\D{0,4}(\d{1,4})")
SPEED_RE = re.compile(r"速度\D{0,4}(\d{1,4})")
MORALE_RE = re.compile(r"士气(高昂|旺盛|一般|低落|衰竭)")
POSITION_WORDS = ("大营", "中军", "前锋")


def _hero_strips(items: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """找出「竖排武将名」框：又窄又高、且能对上武将表；按从左到右的阵位顺序返回。"""
    strips = []
    for item in items:
        if not _is_narrow(item) or item["h"] < 1.5 * max(1.0, item["w"]):
            continue
        if item["h"] < 12 or item["w"] < 6:
            continue
        raw = str(item.get("text", ""))
        clean = norm_text(raw)
        if len(clean) < 2 or len(clean) > 5:
            continue
        body = clean[1:] if clean[0] in NATIONS else clean
        name = match_hero(body) or match_hero(clean)
        if not name:
            continue
        strips.append(dict(item, name=name, nation=(clean[0] if clean[0] in NATIONS else ""),
                           raw=raw[:60]))
    strips.sort(key=lambda it: it["x"])
    return strips


def parse_team(boxes: Sequence[Dict[str, Any]], lines=None, image=None) -> Dict[str, Any]:
    """选队页 / 确认页的阵容。

    两页的版式完全不同，必须分开处理：
      选队页  三张卡 = 玩家的三支**候选部队**，每卡一个主将名，认不出整队；
      确认页  大营/中军/前锋 三个阵位 = 真正出征的三将，兵种徽记贴在名字头上。
    所以只有确认页的将名列表才当「这一队」用（screen_watcher 依赖这个约定）。
    """
    merged = merge_stacked(boxes)
    lines = _lines_of(boxes, lines)
    text = fix_text(_join(boxes))
    strips = _hero_strips(merged)
    page_kind = "confirm" if has_word(text, "大营", "中军", "前锋", "总兵力") else "pick"

    buckets: Dict[int, List[Dict[str, Any]]] = {i: [] for i in range(len(strips))}
    for item in merged:
        cy = item["y"] + item["h"] / 2.0
        cx = item["x"] + item["w"] / 2.0
        owner, best = None, None
        for idx, strip in enumerate(strips):
            if cx < strip["x"] - 0.6 * strip["w"]:
                continue          # 名字左边的不算这格
            if cy < strip["y"] + 0.45 * strip["h"]:
                continue          # 只收名字下半部分以下的附属信息
            offset = cx - strip["x"]
            if offset > 2.4 * max(24.0, strip["h"]):
                continue
            if best is None or offset < best:
                owner, best = idx, offset
        if owner is not None:
            buckets[owner].append(item)

    heroes: List[Dict[str, Any]] = []
    positions = [it for it in merge_side_by_side(merged)
                 if norm_text(it.get("text", "")) in POSITION_WORDS]
    for idx, strip in enumerate(strips):
        extra = " ".join(str(it.get("text", "")) for it in sorted(buckets[idx], key=lambda it: it["y"]))
        troop, nation = hero_troop(strip["name"])
        level = None
        lvl = LEVEL_RE.search(extra) or LEVEL_RE.search(strip["raw"])
        if lvl:
            level = int(lvl.group(1))
        cost = None
        decimals = re.findall(r"(\d\.\d)", extra)
        if decimals:
            cost = float(decimals[-1])
        troops = None
        explicit = re.search(r"兵力\D{0,3}(\d{2,6})", extra)
        if explicit:
            troops = int(explicit.group(1))
        else:
            # 选队页卡片上兵力是裸数字（26500 / 停留15829），先把等级那一串剔掉再取
            loose = re.findall(r"\d{3,6}", LEVEL_RE.sub(" ", extra))
            if loose:
                troops = int(loose[0])
        pos = ""
        if page_kind == "confirm":
            cx = strip["x"] + strip["w"] / 2.0
            if positions:
                nearest = min(positions, key=lambda p: abs((p["x"] + p["w"] / 2.0) - cx))
                pos = norm_text(nearest.get("text", ""))
            elif idx < len(POSITION_WORDS):
                pos = POSITION_WORDS[idx]
        heroes.append({"name": strip["name"], "pos": pos, "level": level, "troop": troop,
                       "nation": strip["nation"] or nation, "cost": cost, "troops": troops,
                       "raw": strip["raw"]})

    words = [w for w in TROOP_WORDS if w in text]
    votes: Dict[str, int] = {}
    for hero in heroes:
        if hero["troop"]:
            votes[hero["troop"]] = votes.get(hero["troop"], 0) + 1
    guess = max(votes, key=votes.get) if votes else ""
    total = TOTAL_TROOPS_RE.search(text)
    siege = SIEGE_RE.search(text)
    speed = SPEED_RE.search(text)
    morale = MORALE_RE.search(text)
    return {
        "heroes": heroes[:3],
        "heroCount": len(heroes),
        # 选队页那三张卡是三支候选部队，不是一个队的三个将，别拿多数票冒充队伍兵种
        "troop": (TROOP_FULL.get(words[0][:1], words[0]) if words
                  else (TROOP_FULL.get(guess, guess) if page_kind == "confirm" else "")),
        "troopFromText": bool(words),
        "pageKind": page_kind,
        "totalTroops": int(total.group(1)) if total else None,
        "siege": int(siege.group(1)) if siege else None,
        "speed": int(speed.group(1)) if speed else None,
        "morale": morale.group(1) if morale else "",
    }


ALLIANCE_BANNER_RE = re.compile(r"^([一-龥A-Za-z0-9_]{1,12})\s*[|｜]\s*([一-龥A-Za-z0-9_]{1,12})$")
# 大地图四周的常驻按钮也是红字，靠「下面挂着倒计时」才能和敌方行军条区分开
UI_NOISE = ("出征", "驻守", "行军", "到达", "取消", "确定", "任务", "庆典", "巡察", "武将",
            "库藏", "内政", "势力", "国家", "招募", "放大", "缩小", "多选", "领地", "土地",
            "路径预览", "锁定视角", "计划任务", "士气", "兵力", "体力", "攻城", "速度",
            "出发点", "请选择", "补给", "军略", "计略", "放烟花", "连续", "小时", "战报")


def _clock_boxes(items: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """找出 HH:MM:SS 形状的倒计时框。行军时长/到达时刻那一行也是这个形状，得剔掉。"""
    out = []
    for item in items:
        raw = str(item.get("text", "")).strip()
        hit = CLOCK_RE.match(clock_digits(raw))
        if not hit:
            continue
        if has_word(raw, "行军", "时长", "到达", "距离", "耗时"):
            continue
        secs = int(hit.group(1)) * 3600 + int(hit.group(2)) * 60 + int(hit.group(3) or 0)
        out.append(dict(item, seconds=secs))
    return out


def icon_crop_box(image, clock: Dict[str, Any], banner: Optional[Dict[str, Any]] = None) -> Optional[Dict[str, int]]:
    """兵种图标固定在倒计时左侧、和倒计时同一水平带；按倒计时字高推搜索窗口。

    窗口上沿压到横幅下边为止，否则会把红底横幅一起框进来当图标。
    """
    h = max(8.0, float(clock.get("h", 16) or 16))
    w, ih = image.size
    left = float(clock["x"]) - 2.6 * h
    right = float(clock["x"]) - 0.15 * h
    top = float(clock["y"]) + float(clock["h"]) / 2.0 - 1.25 * h
    if banner is not None:
        top = max(top, float(banner["y"]) + float(banner["h"]) + 1.0)
    bottom = float(clock["y"]) + float(clock["h"]) / 2.0 + 1.25 * h
    x0, y0 = max(0, int(left)), max(0, int(top))
    x1, y1 = min(w, int(right)), min(ih, int(bottom))
    if x1 - x0 < 6 or y1 - y0 < 6:
        return None
    try:
        px = image.convert("RGB").crop((x0, y0, x1, y1)).load()
    except Exception:
        return None
    cols, rows = [], []
    for yy in range(y1 - y0):
        count = 0
        for xx in range(x1 - x0):
            r, g, b = px[xx, yy]
            count += 1 if (r - max(g, b) > 35 and r > 70) else 0
        rows.append(count)
    for xx in range(x1 - x0):
        count = 0
        for yy in range(y1 - y0):
            r, g, b = px[xx, yy]
            count += 1 if (r - max(g, b) > 35 and r > 70) else 0
        cols.append(count)

    def _span(density: List[int]) -> Tuple[int, int]:
        peak = max(density) if density else 0
        if peak < 2:
            return (-1, -1)
        idx = [i for i, v in enumerate(density) if v >= max(1, peak * 0.18)]
        return (idx[0], idx[-1] + 1)

    sy, ey = _span(rows)
    sx, ex = _span(cols)
    if sx < 0 or sy < 0:
        return {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}
    box = {"x": x0 + sx, "y": y0 + sy, "w": ex - sx, "h": ey - sy}
    if box["w"] < 0.55 * h or box["h"] < 0.55 * h:
        return None
    return box


def _icon_signature(image, box: Dict[str, Any]):
    """红笔画形状签名：把图标缩到 32×32，取「红色通道 − 灰底」再归一化。"""
    try:
        crop = image.convert("RGB").crop((box["x"], box["y"], box["x"] + box["w"], box["y"] + box["h"]))
        crop = crop.resize((32, 32))
    except Exception:
        return None
    data = []
    for r, g, b in crop.getdata():
        data.append(r - (g + b) / 2.0)
    mean = sum(data) / len(data)
    centered = [v - mean for v in data]
    norm = math.sqrt(sum(v * v for v in centered))
    if norm < 1e-6:
        return None
    return [v / norm for v in centered]


def _correlation(a, b) -> float:
    return sum(x * y for x, y in zip(a, b))


def load_troop_templates() -> Dict[str, Any]:
    """模板 = calibration/troop_icons/<兵种>.png，文件名用单字（骑/弓/步/器/水）。"""
    from PIL import Image
    cached = getattr(load_troop_templates, "_cache", None)
    if cached is not None:
        return cached
    out: Dict[str, Any] = {}
    if ICON_DIR.exists():
        for path in sorted(ICON_DIR.glob("*.png")):
            label = path.stem[:1]
            try:
                with Image.open(path) as raw:
                    sig = _icon_signature(raw.convert("RGB"),
                                          {"x": 0, "y": 0, "w": raw.width, "h": raw.height})
            except Exception:
                continue
            if sig:
                out[label] = sig
    load_troop_templates._cache = out
    return out


def collect_icon(image, box: Dict[str, Any], tag: str) -> Optional[str]:
    """没匹配上的图标存下来，攒够真机样本再补模板，别把猜的结果当识别结果。"""
    try:
        ICON_COLLECT_DIR.mkdir(parents=True, exist_ok=True)
        crop = image.convert("RGB").crop((box["x"], box["y"], box["x"] + box["w"], box["y"] + box["h"]))
        target = ICON_COLLECT_DIR / ("%s_%dx%d.png" % (tag, crop.width, crop.height))
        if not target.exists():
            crop.save(target)
        return str(target)
    except Exception:
        return None


def classify_troop_icon(image, clock: Dict[str, Any], banner: Optional[Dict[str, Any]] = None,
                        threshold: float = 0.72) -> Dict[str, Any]:
    """按图标模板匹配敌方兵种；认不出来就返回空并留下样本。"""
    out = {"troop": "", "score": 0.0, "box": None, "collected": ""}
    box = icon_crop_box(image, clock, banner)
    if box is None:
        return out
    out["box"] = box
    sig = _icon_signature(image, box)
    if not sig:
        return out
    best, best_score = "", 0.0
    for label, tpl in load_troop_templates().items():
        score = _correlation(sig, tpl)
        if score > best_score:
            best, best_score = label, score
    if best and best_score >= threshold:
        out["troop"] = TROOP_FULL.get(best, best)
        out["score"] = round(best_score, 3)
        return out
    out["score"] = round(best_score, 3)
    out["collected"] = collect_icon(image, box, "unknown") or ""
    return out


def find_enemy_tags(boxes: Sequence[Dict[str, Any]], image=None,
                    lines=None) -> List[Dict[str, Any]]:
    """大地图上的敌方行军条 = 红色「同盟|玩家」横幅 + 下面一行倒计时。

    四周常驻按钮（任务/武将/招募…）也是红字，所以判定权交给倒计时：
    只有头顶挂着 HH:MM:SS 的红框才算敌方动向。
    """
    merged = merge_stacked(boxes)
    clocks = _clock_boxes(merged)
    out: List[Dict[str, Any]] = []
    for clock in clocks:
        band = clock["h"]
        cy = float(clock["y"])
        candidates = []
        for item in merged:
            if item is clock:
                continue
            raw = str(item.get("text", "")).strip()
            clean = norm_text(raw)
            if len(clean) < 2 or len(clean) > 24:
                continue
            if has_word(raw, *UI_NOISE):
                continue
            if item.get("color") not in ("red", "gold"):
                continue
            # 我方/友方行军条是绿蓝底，只有敌方是红的；顶栏那组「同盟|玩家」是别的颜色
            if item.get("color") == "gold" and not ALLIANCE_BANNER_RE.match(raw.replace(" ", "")):
                continue
            dy = cy - (float(item["y"]) + float(item["h"]))
            if dy < -0.6 * band or dy > 1.9 * band:
                continue          # 横幅就在倒计时正上方偏一点
            if _overlap({"x": item["x"], "y": item["y"], "w": item["w"], "h": item["h"]},
                        {"x": float(clock["x"]) - 1.2 * band, "y": 0, "w": 3.2 * band, "h": 1}, "x") < 0.25:
                continue          # 水平方向要压着倒计时
            candidates.append((abs(dy), item))
        if not candidates:
            continue
        candidates.sort(key=lambda pair: pair[0])
        banner = candidates[0][1]
        raw = str(banner.get("text", "")).strip()
        hit = ALLIANCE_BANNER_RE.match(raw.replace(" ", ""))
        player = hit.group(2) if hit else raw
        alliance = hit.group(1) if hit else ""
        if len(norm_text(player)) < 2:
            continue
        entry = {"text": raw[:40], "player": player[:40], "alliance": alliance[:40],
                 "hero": match_hero(player) or "", "countdown": clock.get("seconds"),
                 "x": banner.get("x"), "y": banner.get("y"),
                 "w": banner.get("w"), "h": banner.get("h"),
                 "clockX": clock.get("x"), "clockY": clock.get("y"), "clockH": clock.get("h")}
        if image is not None:
            icon = classify_troop_icon(image, clock, banner)
            entry["troop"] = icon["troop"]
            entry["troopScore"] = icon["score"]
            entry["iconBox"] = icon["box"]
            entry["troopFrom"] = "icon" if icon["troop"] else ""
            if not entry["troop"] and entry["hero"]:
                # 图标没攒到模板时，退一步用同名武将的兵种兜底（标明来源，别冒充识别结果）
                short = hero_troop(entry["hero"])[0]
                entry["troop"] = TROOP_FULL.get(short, "")
                entry["troopFrom"] = "hero" if entry["troop"] else ""
        out.append(entry)
    return out


# ---------------------------------------------------------------------------
# 我方部队卡片：左侧绿色状态图标 + 武将名 + 倒计时
#   城门=待命、马=行动、征兵=征兵、帐篷=停留（模板在 calibration/team_icons/）
# ---------------------------------------------------------------------------

TEAM_STATUSES = ("待命", "行动", "征兵", "停留")


def _green_signature(image, box: Dict[str, Any]):
    """绿笔画形状签名：绿通道 − 灰底，缩到 32×32 后归一化。"""
    from PIL import Image  # noqa: F401  (Image.open 在加载模板时用)
    try:
        crop = image.convert("RGB").crop((int(box["x"]), int(box["y"]),
                                         int(box["x"] + box["w"]), int(box["y"] + box["h"])))
        crop = crop.resize((32, 32))
    except Exception:
        return None
    data = [g - (r + b) / 2.0 for r, g, b in crop.getdata()]
    mean = sum(data) / len(data)
    centered = [v - mean for v in data]
    norm = math.sqrt(sum(v * v for v in centered))
    if norm < 1e-6:
        return None
    return [v / norm for v in centered]


def load_team_templates() -> Dict[str, Any]:
    """模板 = calibration/team_icons/<状态>.png（文件名就是 待命/行动/征兵/停留）。"""
    cached = getattr(load_team_templates, "_cache", None)
    if cached is not None:
        return cached
    from PIL import Image
    out: Dict[str, Any] = {}
    if TEAM_ICON_DIR.exists():
        for path in sorted(TEAM_ICON_DIR.glob("*.png")):
            label = path.stem
            if label not in TEAM_STATUSES:
                continue
            try:
                with Image.open(path) as raw:
                    img = raw.convert("RGB")
                    sig = _green_signature(img, {"x": 0, "y": 0, "w": img.width, "h": img.height})
            except Exception:
                continue
            if sig:
                out[label] = sig
    load_team_templates._cache = out
    return out


def _green_points(image, x0: int, y0: int, x1: int, y1: int) -> List[Tuple[int, int]]:
    try:
        crop = image.convert("RGB").crop((x0, y0, x1, y1))
    except Exception:
        return []
    px = crop.load()
    w, h = crop.size
    out = []
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            if g - max(r, b) > 30 and g > 85:
                out.append((x0 + x, y0 + y))
    return out


def _trim_points(pts: List[Tuple[int, int]], h: float) -> List[Tuple[int, int]]:
    """卡片旁边的地图草地也是绿的：两轮按均值收拢，把远处的绿色噪点剔掉。"""
    for ratio in (0.85, 0.7):
        mx = sum(p[0] for p in pts) / float(len(pts))
        my = sum(p[1] for p in pts) / float(len(pts))
        lim = max(6.0, ratio * h)
        pts = [p for p in pts if abs(p[0] - mx) <= lim and abs(p[1] - my) <= lim]
        if len(pts) < 18:
            return []
    return pts


def team_icon_box(image, name: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """状态图标在名字左侧约 3.2 个字高处（四张真机卡片实测 3.0~3.4）。
    返回绿色笔画的紧包围盒——签名就按这个盒子裁，别带边距，否则模板对不上。"""
    h = max(8.0, float(name.get("h") or 16))
    iw, ih = image.size
    cx = float(name.get("x", 0)) - 3.2 * h
    cy = float(name.get("y", 0)) + h / 2.0
    x0 = max(0, int(cx - 1.1 * h))
    x1 = min(iw, int(cx + 1.0 * h) + 1)
    y0 = max(0, int(cy - 1.4 * h))
    y1 = min(ih, int(cy + 1.4 * h) + 1)
    if x1 - x0 < 8 or y1 - y0 < 8:
        return None
    pts = _green_points(image, x0, y0, x1, y1)
    if len(pts) < 18:
        return None
    pts = _trim_points(pts, h)
    if not pts:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    gx0, gy0, gx1, gy1 = min(xs), min(ys), max(xs), max(ys)
    gw, gh = gx1 - gx0 + 1, gy1 - gy0 + 1
    if gw < 6 or gh < 6 or gw < 0.35 * h or gh < 0.30 * h:
        return None
    if not (0.35 <= gw / float(gh) <= 2.6):
        return None
    pad = max(2, int(0.2 * h))
    ex0, ey0 = max(0, gx0 - pad), max(0, gy0 - pad)
    ex1, ey1 = min(iw, gx1 + 1 + pad), min(ih, gy1 + 1 + pad)
    try:
        px = list(image.convert("RGB").crop((ex0, ey0, ex1, ey1)).getdata())
    except Exception:
        return None
    if not px:
        return None
    # 图标格必须是深色底，否则多半是大地图上的绿色装饰
    dark = sum(1 for r, g, b in px if (r + g + b) / 3.0 < 85)
    if dark < 0.35 * len(px):
        return None
    return {"x": gx0, "y": gy0, "w": gw, "h": gh,
            "green": len(pts), "dark": round(dark / float(len(px)), 2)}


def classify_team_icon(image, name: Dict[str, Any], threshold: float = 0.5) -> Dict[str, Any]:
    """按绿色状态图标判断队伍在干什么；认不出就返回空，别把猜测当结果。"""
    out: Dict[str, Any] = {"status": "", "score": 0.0, "box": None}
    box = team_icon_box(image, name)
    if box is None:
        return out
    out["box"] = box
    sig = _green_signature(image, box)
    if not sig:
        return out
    best, best_score = "", 0.0
    for label, tpl in load_team_templates().items():
        score = _correlation(sig, tpl)
        if score > best_score:
            best, best_score = label, score
    out["score"] = round(best_score, 3)
    if best and best_score >= threshold:
        out["status"] = best
    return out


def _card_dark_ratio(image, box: Dict[str, Any]) -> float:
    try:
        crop = image.convert("RGB").crop((int(box["x"]), int(box["y"]),
                                         int(box["x"] + box["w"]), int(box["y"] + box["h"])))
        px = list(crop.getdata())
    except Exception:
        return 0.0
    if not px:
        return 0.0
    return sum(1 for r, g, b in px if (r + g + b) / 3.0 < 90) / float(len(px))


def find_team_cards(boxes: Sequence[Dict[str, Any]], image=None,
                    lines=None) -> List[Dict[str, Any]]:
    """大地图左下角我方部队卡片：状态图标 + 武将名 + 倒计时（待命/停留没有倒计时）。

    敌方行军条的倒计时也是 HH:MM:SS，但它们没有「名字左边一个深底绿色图标」，
    所以这里以图标为准：认不出图标的文字一律不当队伍卡。
    """
    if image is None:
        return []
    merged = merge_stacked(boxes)
    clocks = _clock_boxes(merged)
    cards: List[Dict[str, Any]] = []
    seen = set()
    for name in merged:
        raw = str(name.get("text") or "").strip()
        clean = norm_text(raw)
        if not (2 <= len(clean) <= 5) or not re.fullmatch(r"[一-龥]+", clean):
            continue
        if has_word(raw, *UI_NOISE):
            continue
        if float(name.get("h") or 0) < 10:
            continue
        if name.get("color") in ("red", "blue"):
            continue
        if _card_dark_ratio(image, name) < 0.28:
            continue                      # 名字底下得是队伍卡的深色底
        icon = classify_team_icon(image, name)
        if not icon["status"]:
            continue
        hero = match_hero(clean) or ""
        label = hero or clean
        if label in seen:
            continue
        h = float(name.get("h") or 16)
        ncx = float(name["x"]) + float(name.get("w", 0)) / 2.0
        ncy = float(name["y"]) + h / 2.0
        clock = None
        for item in clocks:
            ccy = float(item["y"]) + float(item["h"]) / 2.0
            if not (0.35 * h <= ccy - ncy <= 1.6 * h):
                continue
            if not (float(item["x"]) - 2.0 * h <= ncx <= float(item["x"]) + float(item["w"]) + 2.0 * h):
                continue
            if clock is None or float(item["y"]) < float(clock["y"]):
                clock = item
        seen.add(label)
        entry = {"name": clean, "hero": hero, "status": icon["status"],
                 "iconScore": icon["score"], "iconBox": icon["box"],
                 "countdown": clock.get("seconds") if clock else None,
                 "nameX": name.get("x"), "nameY": name.get("y"),
                 "nameW": name.get("w"), "nameH": name.get("h"),
                 "iconX": (icon["box"] or {}).get("x"), "iconY": (icon["box"] or {}).get("y"),
                 "clockX": clock.get("x") if clock else None,
                 "clockY": clock.get("y") if clock else None}
        cards.append(entry)
    cards.sort(key=lambda c: (float(c.get("iconY") or 0), float(c.get("iconX") or 0)))
    for i, card in enumerate(cards, 1):
        card["index"] = i
    return cards


BUILD_HEADER_WORDS = ("建设中",)
FORT_SUFFIXES = ("要塞", "营寨", "关隘", "城池", "码头", "渡口", "粮仓", "哨塔", "烽火台")
BUILD_NAME_RE = re.compile(r"[一-龥]{2,8}")
BUILD_STOPWORDS = ("建设中", "建设", "剩余", "时间", "完成", "加速", "升级", "立即",
                   "详情", "前往", "坐标", "耐久", "守军", "部队")
BUILD_PATH_RE = re.compile(r"[一-龥]{1,6}\s*[（(]\s*\d{1,4}\s*[,，]\s*\d{1,4}\s*[)）]")
# 真机里 Lv 和倒计时经常被 OCR 粘成一个框：「Lv.407:36:08」= Lv.4 + 07:36:08
GLUED_CLOCK_RE = re.compile(r"^[Ll][Vv]\.?\s*(\d{1,2})\s*(\d{2})[:：](\d{2})(?:[:：](\d{2}))?$")


def _build_clocks(merged: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    clocks = _clock_boxes(merged)
    for item in merged:
        raw = str(item.get("text") or "").strip()
        hit = GLUED_CLOCK_RE.match(raw)
        if not hit:
            continue
        level = int(hit.group(1))
        hour, minute, second = int(hit.group(2)), int(hit.group(3)), int(hit.group(4) or 0)
        secs = hour * 3600 + minute * 60 + second
        if secs <= 0:
            continue
        clocks.append(dict(item, seconds=secs, level=level))
    return clocks


def _build_line_of(lines: Sequence[Dict[str, Any]], clock: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """倒计时所在的整行（read_lines 拼过的那行），拿它来读建筑名和等级。"""
    bx, by = float(clock.get("x") or 0), float(clock.get("y") or 0)
    for line in lines:
        for item in line.get("items") or []:
            if str(item.get("text") or "") != str(clock.get("text") or ""):
                continue
            if abs(float(item.get("x") or 0) - bx) <= 1.5 and abs(float(item.get("y") or 0) - by) <= 1.5:
                return line
    return None


def _build_prefix_name(line: Optional[Dict[str, Any]], clock: Dict[str, Any]) -> str:
    """倒计时左边的文字里取建筑名：「尚武营 Lv.9 11:20:59」→ 尚武营。"""
    if not line:
        return ""
    cx = float(clock.get("x") or 0)
    items = [it for it in (line.get("items") or [])
             if float(it.get("x") or 0) + float(it.get("w") or 0) <= cx + 1.0]
    if not items:
        return ""
    text = "".join(str(it.get("text") or "") for it in items)
    text = re.sub(r"[Ll][Vv]\.?\s*\d{1,2}", " ", text)
    text = BUILD_PATH_RE.sub(" ", text)
    text = COORD_RE.sub(" ", text)
    hits = []
    for hit in BUILD_NAME_RE.findall(text):
        if any(word in hit for word in BUILD_STOPWORDS):
            continue
        if has_word(hit, *UI_NOISE):
            continue
        hits.append(hit)
    return max(hits, key=len) if hits else ""


def _build_name_above(names: Sequence[Dict[str, Any]], clock: Dict[str, Any]) -> str:
    """要塞/营寨的地图牌：名字在锤子倒计时上方（中间可能还夹着坐标行）。"""
    cx = float(clock.get("x") or 0)
    cw = float(clock.get("w") or 0)
    cy = float(clock.get("y") or 0) + float(clock.get("h") or 0) / 2.0
    h = max(8.0, float(clock.get("h") or 16))
    best, best_d = "", 1e9
    for nb in names:
        ncy = float(nb["y"]) + float(nb["h"]) / 2.0
        dy = ncy - cy
        if not (-6.0 * h <= dy <= -0.3 * h):
            continue
        if float(nb["x"]) > cx + cw + 2.5 * h:
            continue
        if float(nb["x"]) + float(nb["w"]) < cx - 3.0 * h:
            continue
        d = abs(dy) + 0.15 * abs((float(nb["x"]) + float(nb["w"]) / 2.0) - (cx + cw / 2.0))
        if d < best_d:
            best, best_d = str(nb["clean"]), d
    return best


def _build_level_near(lines: Sequence[Dict[str, Any]], clock: Dict[str, Any]) -> Optional[int]:
    cx = float(clock.get("x") or 0)
    cw = float(clock.get("w") or 0)
    cy = float(clock.get("y") or 0) + float(clock.get("h") or 0) / 2.0
    h = max(8.0, float(clock.get("h") or 16))
    for line in lines:
        ly = float(line.get("y") or 0) + float(line.get("h") or 0) / 2.0
        if not (-2.2 * h <= ly - cy <= 1.2 * h):
            continue
        lx = float(line.get("x") or 0)
        if lx > cx + cw + 2.5 * h or lx + float(line.get("w") or 0) < cx - 3.0 * h:
            continue
        hit = LEVEL_RE.search(str(line.get("text") or ""))
        if hit:
            return int(hit.group(1))
    return None


def _build_has_red_banner(merged: Sequence[Dict[str, Any]], clock: Dict[str, Any]) -> bool:
    """敌方行军条也是 HH:MM:SS，上面压着一条红横幅；建设倒计时没有红底。"""
    cy = float(clock.get("y") or 0) + float(clock.get("h") or 0) / 2.0
    h = max(8.0, float(clock.get("h") or 16))
    for item in merged:
        if item.get("color") != "red":
            continue
        icy = float(item.get("y") or 0) + float(item.get("h") or 0) / 2.0
        if not (-2.4 * h <= icy - cy <= -0.2 * h):
            continue
        if float(item.get("x") or 0) <= float(clock.get("x") or 0) + float(clock.get("w") or 0) * 2 and \
           float(clock.get("x") or 0) <= float(item.get("x") or 0) + float(item.get("w") or 0) * 1.5:
            return True
    return False


def parse_builds(boxes: Sequence[Dict[str, Any]], image=None, lines=None,
                 teams: Optional[Sequence[Dict[str, Any]]] = None) -> List[Dict[str, Any]]:
    """建设倒计时：主城「建设中」列表（名字 + Lv + HH:MM:SS）和地图上的要塞/营寨牌。

    只认有名字挨着的倒计时；队伍卡、行军面板、敌方红色横幅都先剔掉，
    识别不到就返回空，别把地图上随便一个时间当成建设。
    """
    lines = _lines_of(boxes, lines)
    text = fix_text(_join(boxes))
    listing = has_word(text, *BUILD_HEADER_WORDS)
    merged = merge_stacked(boxes)
    clocks = _build_clocks(merged)
    if not clocks:
        return []
    team_clocks = set()
    for card in teams or []:
        if card.get("clockX") is not None and card.get("clockY") is not None:
            team_clocks.add((round(float(card["clockX"])), round(float(card["clockY"]))))
    names = []
    for item in merged:
        raw = str(item.get("text") or "").strip()
        clean = norm_text(re.sub(r"[Ll][Vv]\.?\s*\d{1,2}", "", raw))
        if not re.fullmatch(r"[一-龥]{2,8}", clean):
            continue
        if has_word(raw, *UI_NOISE) or has_word(raw, *BUILD_HEADER_WORDS):
            continue
        if item.get("color") in ("red", "blue"):
            continue
        names.append(dict(item, clean=clean))
    found: Dict[str, Dict[str, Any]] = {}
    for clock in clocks:
        if (round(float(clock.get("x") or 0)), round(float(clock.get("y") or 0))) in team_clocks:
            continue
        countdown = clock.get("seconds")
        if not countdown or countdown <= 0:
            continue
        line = _build_line_of(lines, clock)
        line_text = str((line or {}).get("text") or "")
        if has_word(line_text, "行军", "时长", "到达", "距离", "耗时"):
            continue
        if _build_has_red_banner(merged, clock):
            continue
        from_line = _build_prefix_name(line, clock)
        name = from_line or _build_name_above(names, clock)
        if not name:
            continue
        level = clock.get("level")
        if level is None:
            level = _build_level_near(lines, clock)
        fort = any(name.endswith(sfx) for sfx in FORT_SUFFIXES)
        if not (fort or level is not None or (listing and from_line)):
            continue
        prev = found.get(name)
        if prev is not None and prev.get("level") is not None:
            continue
        found[name] = {
            "name": name,
            "level": level,
            "countdown": int(countdown),
            "kind": "fort" if fort else "building",
            "x": clock.get("x"),
            "y": clock.get("y"),
        }
    return sorted(found.values(), key=lambda b: (float(b.get("y") or 0), float(b.get("x") or 0)))


CONFIRM_WORDS = ("行军时长", "到达时刻", "大营", "中军", "前锋", "总兵力", "路径预览", "士气")
PICK_WORDS = ("请选择部队", "出发点选择", "多选")


def parse_page(boxes: Sequence[Dict[str, Any]], image=None) -> Dict[str, Any]:
    """一次识别的全量结论，调用方据此判断当前停在哪个界面。

    map → land（点地块）→ pick（点出征，选部队）→ confirm（选好，看行军）→ map
    """
    lines = read_lines(boxes)
    text = fix_text(_join(boxes))
    land = parse_land(boxes, lines)
    team = parse_team(boxes, lines, image)
    page = "map"
    if has_word(text, *CONFIRM_WORDS) and team["heroCount"]:
        page = "confirm"
    elif has_word(text, *PICK_WORDS):
        page = "pick"
    elif land["x"] is not None:
        page = "land"
    march = parse_march(boxes, lines, labeled_only=(page == "map"))
    teams = find_team_cards(boxes, image, lines) if image is not None else []
    return {
        "page": page,
        "boxCount": len(boxes),
        "lineCount": len(lines),
        "land": land,
        "march": march,
        "team": team,
        "teams": teams,
        "builds": parse_builds(boxes, image, lines, teams),
        "enemies": find_enemy_tags(boxes, image, lines) if image is not None else [],
        "hasDispatch": has_word(text, "出征"),
        "hasGarrison": has_word(text, "驻守"),
    }


# ---------------------------------------------------------------------------
# 自检：python game_ocr.py 截图.png   /   python game_ocr.py --screen
# ---------------------------------------------------------------------------

def _selftest(argv: List[str]) -> int:
    if argv and argv[0] in ("--health",):
        print(json.dumps(health(), ensure_ascii=False, indent=2))
        return 0
    if argv and argv[0] == "--screen":
        png, image, size = grab(tuple(int(v) for v in argv[1:5]) if len(argv) >= 5 else None)
        print("截屏 %dx%d，%d 字节" % (size[0], size[1], len(png)))
    else:
        from PIL import Image
        path = argv[0] if argv else ""
        if not path:
            print(__doc__)
            print("用法：python game_ocr.py 截图.png  |  python game_ocr.py --screen [L T W H]  |  --health")
            return 2
        image = Image.open(path).convert("RGB")
        buf = io.BytesIO()
        image.save(buf, format="PNG")
        png = buf.getvalue()
    res = ocr_image(png)
    if not res.get("ok"):
        print("OCR 失败：%s" % res.get("error"))
        return 1
    boxes = res.get("boxes") or []
    tag_colors(image, boxes)
    print("OCR %d 框，耗时 %ss" % (len(boxes), res.get("elapsed")))
    for line in read_lines(boxes):
        print("  [%-5s] %5.2f %4d,%-4d %s" % (line.get("color", "?"), 0,
                                              line["x"], line["y"], line["text"]))
    print(json.dumps(parse_page(boxes, image), ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    import sys
    raise SystemExit(_selftest(sys.argv[1:]))

