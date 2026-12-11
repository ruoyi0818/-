# -*- coding: utf-8 -*-
"""统一视觉：白银 + 淡绿 + 轻金属。

设计语言（与 Android 端 app.html 的 :root 使用同一套 hex）：
  · 外壳（页面底、侧栏、顶栏）是**冷白银**，所有中性色统一带一点绿灰，
    避免纯灰的呆板，也避免深色外壳的高对比带来的压迫感
  · 内容面板（卡片）是纯白浮层，靠极细描边和浅色阶差分层，不靠阴影
  · 主强调色是**低饱和淡绿**，只给品牌与选中态，不做装饰滥用
  · 金属质感落在三处：切角按钮的渐变面、装饰压条、表头立体 —— 内容区保持干净
  · 直角为主，强调元素带 45° 斜切角（CUT）
  · 数字用等宽字体，强化"工业/数据面板"观感

改这里就能改全局：全端 800+ 处引用的是 T.* 令牌，不是写死的颜色。
"""

import tkinter as tk
from tkinter import ttk

# ============================== 外壳：冷白银 ==============================
BG = "#eef2f0"          # 页面底（冷白）
BG2 = "#e2e9e5"         # 次级外壳（顶栏 / 底栏 / 分区底）
CARD = "#ffffff"        # 内容面板（纯白浮层）
ROW_ALT = "#f2f4f6"     # 表格斑马纹·偶数行底（比面板底略深一档）
DIS_BG = "#dfe4e2"      # 按钮禁用态底色
DIS_FG = "#9aa5a0"      # 按钮禁用态文字色
LINE = "#ccd6d1"        # 面板描边
LINE_SOFT = "#e7ecea"   # 面板内弱描边 / 分隔线
INK = "#1b2521"         # 面板上的主文字（深墨绿，不用纯黑）
INK2 = "#55625e"        # 次要文字
INK3 = "#7d8a84"        # 更弱

# 深色金属件（提示气泡 / 抽屉等少数需要对比度锚点的地方）
DEEP = "#e6efe9"        # 深色件上的主文字
DEEP_SUB = "#9db0a9"    # 深色件上的次要文字
DEEP_LINE = "#31433c"   # 深色件的描边
DEEP2 = "#243330"       # 深色金属面板底（墨绿，不是纯黑）

# ============================== 强调色：淡绿 ==============================
BRAND = "#5fc79b"       # 主强调（绿）—— 实底按钮 / 进度条 / 选中条
BRAND_D = "#2e7c5a"     # 主强调（深）—— 浅底上的强调文字
BRAND_L = "#e0f5ec"     # 浅绿底（选中行 / 标签底）
BRAND_L2 = "#c6ecdb"    # 浅绿底（深一档）
ON_BRAND = "#0e2b21"    # 绿底上的文字（深墨绿，白字在淡绿上对比不足）
BRAND_GRAD = ("#8fdcb4", "#4fbb8c")   # 绿金属渐变（两端）

LIME = "#a6d76e"        # 浅黄绿
TEAL = "#4fb3a8"        # 青
CYAN = "#5aa0c4"        # 钢蓝
MAGENTA = "#c97ba0"     # 淡玫瑰
VIOLET = "#9489cf"      # 淡紫

# ============================== 语义色 ==============================
WARN = "#b8622f"        # 警示 / 危险
WARN_L = "#f9e8dc"      # 警示浅底
POS = "#2f7d5b"         # 正向（绿）
POS_L = "#ddf2e8"       # 正向浅底
GOLD = "#8a7c4a"        # 香槟金（强调文字）
GOLD_L = "#f6f0dc"      # 强调浅底

# 深色金属件上用的亮色语义色
POS_ON_DEEP = "#5fd8a0"
WARN_ON_DEEP = "#f0a95e"
LOSE_ON_DEEP = "#e86a5c"
INFO_ON_DEEP = "#66b6e0"

# ============================== 侧栏（拉丝银） ==============================
SIDE = "#d6e0db"
SIDE_HOVER = "#e6edea"
SIDE_TEXT = "#55625e"
SIDE_LINE = "#c3cfca"

# ============================== 金属质感 ==============================
# 金属的三个信号：上沿高光带、中段亮面、下沿暗边 + 多停靠点渐变
METAL_HI = "#ffffff"        # 上沿高光
METAL_LO = "#b3c0ba"        # 下沿暗边
METAL_SILVER = ("#f7faf9", "#dbe3e0", "#eef3f1", "#cbd5d1")   # 银金属
METAL_GREEN = ("#a9e6c6", "#5fc79b", "#86d7b0", "#3fa87c")    # 绿金属
METAL_DARK = ("#35473f", "#1e2c28")                          # 深色金属
METAL_EDGE = ("#ffffff", "#c3cfca", "#e9efec", "#aebbb5")    # 分隔压条（对比度更高）

# ============================== 专业模式 HUD 色板 ==============================
# 只有三族：白 #FFFFFF / 淡绿（主色 #3F9D6B 系）/ 深灰文字。HUD 语言：
# 白底、淡绿主色、45° 斜切色块、细绿描边。
# 这是**专业模式专用**的一套色，不动上面的全局令牌 ——
# 普通模式仍是白银+淡绿，桌面端专业模式整屏切到这套色。
PRO_BG = "#ffffff"          # 页面底（纯白）
PRO_BG2 = "#f3faf6"        # 次级外壳（标题条 / 分区底）
PRO_PANEL = "#ffffff"      # 面板底
PRO_PANEL2 = "#f5fbf7"     # 面板内卡片
PRO_LINE = "#cfe8da"       # 面板描边（淡绿）
PRO_LINE_SOFT = "#e2f2e9"  # 弱描边
PRO_INK = "#16281f"        # 主文字（深墨绿）
PRO_INK2 = "#4a6357"       # 次要文字
PRO_INK3 = "#8a9c94"       # 更弱
PRO_YELLOW = "#3f9d6b"     # 主强调（淡绿）
PRO_YELLOW_D = "#2c7f52"   # 深绿
PRO_YELLOW_L = "#2c7f52"   # 深绿文字（白底上可读）
PRO_YELLOW_BG = "#e4f6ec"  # 绿底块（浅底上的标签）
PRO_METAL_YELLOW = ("#a8e6c0", "#7ed6a0", "#4fae7c", "#2c7f52")  # 绿金属
PRO_METAL_EDGE = ("#a8e6c0", "#8fdcae", "#7ed6a0", "#6fcb95")    # 绿分隔压条（浅一档，白底上不压眼）

# ============================== 尺寸 ==============================
CUT = 9                # 斜切角边长（像素）
RADIUS = 0             # 直角为主

# ============================== 字体 ==============================
FONT = "Microsoft YaHei UI"
MONO = "Consolas"

F_TITLE = (FONT, 15, "bold")
F_H2 = (FONT, 11, "bold")
F_BODY = (FONT, 9)
F_SMALL = (FONT, 8)
F_TINY = (FONT, 7)
F_NUM = (FONT, 20, "bold")
F_MONO = (MONO, 9)
F_NUM_MONO = (MONO, 13, "bold")


# ============================== 颜色工具 ==============================
def _hex_rgb(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def _rgb_hex(rgb):
    return "#%02x%02x%02x" % tuple(max(0, min(255, int(round(v)))) for v in rgb)


def lerp(c1, c2, t):
    """两个 hex 颜色按 t(0~1) 线性插值。"""
    a = _hex_rgb(c1)
    b = _hex_rgb(c2)
    return _rgb_hex([a[i] + (b[i] - a[i]) * t for i in range(3)])


def ramp(colors, t):
    """多停靠点渐变取色。t ∈ [0,1]，colors 为 2~4 个 hex。"""
    t = max(0.0, min(1.0, t))
    n = len(colors)
    if n == 1:
        return colors[0]
    seg = (n - 1)
    pos = t * seg
    i = int(pos)
    if i >= seg:
        return colors[-1]
    return lerp(colors[i], colors[i + 1], pos - i)


def shade(c, t):
    """t>0 提亮（向白靠），t<0 压暗（向墨绿靠）。"""
    if t >= 0:
        return lerp(c, "#ffffff", t)
    return lerp(c, "#1e2c28", -t)


def metal_of(c):
    """由单一颜色生成 4 停靠点的金属渐变（上亮面 → 中亮 → 本色 → 下暗）。"""
    return (lerp(c, "#ffffff", 0.45), shade(c, 0.16), c, shade(c, -0.26))


# ============================== 金属绘制 ==============================
def metal_strip(canvas, x, y, w, h, colors=None, steps=None, vertical=True):
    """在 canvas 上画一条金属渐变条（用多条 1px 色带近似，视觉上即为渐变）。

    金属条通常竖向渐变（上亮下暗），与水平金属条分开处理。
    """
    colors = colors or METAL_SILVER
    if w <= 0 or h <= 0:
        return
    steps = steps or max(1, int(h if vertical else w))
    for i in range(steps):
        t = i / float(steps - 1) if steps > 1 else 0.0
        col = ramp(colors, t)
        if vertical:
            seg = h / float(steps)
            canvas.create_rectangle(x, y + i * seg, x + w, y + (i + 1) * seg + 1,
                                   fill=col, outline="")
        else:
            seg = w / float(steps)
            canvas.create_rectangle(x + i * seg, y, x + (i + 1) * seg + 1, y + h,
                                   fill=col, outline="")


def metal_polygon(canvas, points, colors=None, steps=26, hi=True, lo=True):
    """把一个多边形（切角矩形）填成金属渐变面。

    做法：把多边形沿 y 切成若干横带，每条横带取该带的左右边界，
    逐带填近似色 —— 切角边因此自然形成斜面。
    """
    colors = colors or METAL_SILVER
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    y0, y1 = min(ys), max(ys)
    h = y1 - y0
    if h <= 0:
        return
    edges = []
    for i in range(n := len(points)):
        ax, ay = points[i]
        bx, by = points[(i + 1) % n]
        if abs(by - ay) < 0.001:
            continue
        edges.append((ax, ay, bx, by))

    def span_at(y):
        """多边形在高度 y 处的左右边界。"""
        xs_at = []
        for ax, ay, bx, by in edges:
            if (ay <= y < by) or (by <= y < ay):
                t = (y - ay) / (by - ay)
                xs_at.append(ax + (bx - ax) * t)
        if not xs_at:
            return (min(xs), max(xs))
        return (min(xs_at), max(xs_at))

    for i in range(steps):
        ya = y0 + h * i / float(steps)
        yb = y0 + h * (i + 1) / float(steps)
        t = i / float(steps - 1) if steps > 1 else 0.0
        col = ramp(colors, t)
        la, ra = span_at(ya)
        lb, rb = span_at(yb)
        pts = [(la, ya), (ra, ya), (rb, yb), (lb, yb)]
        canvas.create_polygon(pts, fill=col, outline="")
    if hi:
        # 上沿高光
        la, ra = span_at(y0 + 0.5)
        canvas.create_line(la + 1, y0 + 0.5, ra - 1, y0 + 0.5,
                           fill=METAL_HI, width=1)
    if lo:
        # 下沿暗边
        la, ra = span_at(y1 - 0.5)
        canvas.create_line(la + 1, y1 - 0.5, ra - 1, y1 - 0.5,
                           fill=METAL_LO, width=1)


def apply(root):
    """初始化全局 ttk 样式。在创建任何页面之前调用一次。"""
    style = ttk.Style(root)
    for name in ("vista", "winnative", "clam"):
        try:
            style.theme_use(name)
            break
        except Exception:
            continue

    root.configure(bg=BG)

    # 容器
    style.configure("TFrame", background=BG)
    style.configure("Card.TFrame", background=CARD)
    style.configure("Side.TFrame", background=SIDE)
    style.configure("Deep.TFrame", background=DEEP2)

    # 文字
    style.configure("TLabel", background=BG, foreground=INK, font=F_BODY)
    style.configure("Card.TLabel", background=CARD, foreground=INK, font=F_BODY)
    style.configure("Title.TLabel", background=CARD, foreground=INK, font=F_TITLE)
    style.configure("H2.TLabel", background=CARD, foreground=INK, font=F_H2)
    style.configure("Sub.TLabel", background=CARD, foreground=INK2, font=F_SMALL)
    style.configure("Hint.TLabel", background=BG, foreground=INK3, font=F_SMALL)
    style.configure("Num.TLabel", background=CARD, foreground=BRAND_D, font=F_NUM)

    # 按钮：主按钮绿底深字（淡绿风格），次按钮走描边
    style.configure("Accent.TButton", font=F_BODY, padding=(12, 5))
    style.configure("TButton", font=F_BODY, padding=(10, 4))
    try:
        style.map("Accent.TButton",
                  background=[("active", BRAND_D), ("!disabled", BRAND)],
                  foreground=[("!disabled", ON_BRAND)])
    except Exception:
        pass

    # 输入（位于白色面板上 → 白底深字 + 浅银描边）
    style.configure("TEntry", fieldbackground="#ffffff", foreground=INK, padding=3,
                    bordercolor=LINE, lightcolor="#ffffff", darkcolor=LINE)
    style.configure("TCombobox", fieldbackground="#ffffff", foreground=INK, padding=3,
                    bordercolor=LINE, lightcolor="#ffffff", darkcolor=LINE)
    try:
        style.map("TCombobox",
                  fieldbackground=[("readonly", "#ffffff")],
                  foreground=[("readonly", INK)],
                  bordercolor=[("!focus", LINE)])
    except Exception:
        pass

    # 表格（白色面板上的数据表，表头做成金属立体）
    style.configure("Treeview",
                    background="#ffffff", fieldbackground="#ffffff",
                    foreground=INK, rowheight=26, borderwidth=0, font=F_BODY)
    style.configure("Treeview.Heading",
                    background="#e3eae7", foreground=INK2,
                    font=(FONT, 8, "bold"), relief="raised", borderwidth=1,
                    padding=(6, 4))
    style.map("Treeview",
              background=[("selected", BRAND_L)],
              foreground=[("selected", BRAND_D)])
    style.map("Treeview.Heading",
              background=[("active", "#d3ddd8")],
              foreground=[("active", INK)])

    # 滚动条
    try:
        style.configure("Vertical.TScrollbar", background="#cfd9d4", troughcolor=BG,
                        borderwidth=0, arrowsize=12)
        style.configure("Horizontal.TScrollbar", background="#cfd9d4", troughcolor=BG,
                        borderwidth=0, arrowsize=12)
    except Exception:
        pass

    style.configure("TSeparator", background=LINE_SOFT)

    # 启动跨线程回调泵（必须在主线程调用本函数）
    try:
        from . import widgets as _W
        _W.bind_ui(root)
    except Exception:
        pass
    return style


def card(parent, padx=0, pady=0, **pack):
    """白色内容面板（卡片）：白底 + 细描边，压在冷白外壳上。"""
    f = tk.Frame(parent, bg=CARD, highlightthickness=1, highlightbackground=LINE)
    if pack:
        f.pack(**pack)
    return f


# ==============================================================================
# 【2026-11-18】MINT 视觉重构：白 + 淡绿 / 黑 + 淡绿
#
# 这一段在模块末尾**覆盖**上面的令牌，因此全端 800+ 处 `T.XXX` 引用一次生效，
# 不需要改页面代码。规则：
#   · 浅色：外壳近白、卡片纯白、描边极淡，强调色是低饱和淡绿
#   · 夜间：外壳近黑、卡片深灰绿、描边深绿灰、强调色提亮一档淡绿
#   · 圆角统一 11px（按钮 / 标签 / 卡片顶部条），45° 斜切全部取消
#   · 金属渐变退化成同色系微渐变（简约优先）
#
# 切换主题：写 settings.json 的 "ui_theme": "dark" / "light"，重启客户端生效。
# 之所以不在运行时热切：令牌是模块级常量，Tk 控件的颜色在创建时就固化了，
# 半路换色只会出现「一半白一半黑」的脏界面。
# ==============================================================================
import json as _json
import os as _os


def _settings_path():
    base = _os.environ.get("LOCALAPPDATA") or _os.path.expanduser("~")
    return _os.path.join(base, "StzbAssistant", "settings.json")


def theme_mode():
    """当前主题：light | dark。读 settings.json 的 ui_theme，缺省 light。"""
    try:
        with open(_settings_path(), "r", encoding="utf-8") as fh:
            cfg = _json.load(fh)
        m = str(cfg.get("ui_theme") or "light").lower()
        return "dark" if m == "dark" else "light"
    except Exception:
        return "light"


def set_theme_mode(mode):
    """写入主题偏好（restart=True 提示调用方重启生效）。"""
    mode = "dark" if str(mode).lower() == "dark" else "light"
    p = _settings_path()
    cfg = {}
    try:
        with open(p, "r", encoding="utf-8") as fh:
            cfg = _json.load(fh) or {}
    except Exception:
        cfg = {}
    cfg["ui_theme"] = mode
    try:
        d = _os.path.dirname(p)
        if d and not _os.path.isdir(d):
            _os.makedirs(d)
        with open(p, "w", encoding="utf-8") as fh:
            _json.dump(cfg, fh, ensure_ascii=False, indent=2)
        return True
    except Exception:
        return False


DARK = theme_mode() == "dark"

RADIUS = 11            # 全局圆角（像素）
CUT = 0                # 斜切角取消

if DARK:
    BG = "#070b09"          # 页面底
    BG2 = "#0f1613"         # 顶栏 / 侧栏 / 次级外壳
    CARD = "#111917"        # 内容卡片
    ROW_ALT = "#16211c"     # 斑马纹
    DIS_BG = "#1a2721"
    DIS_FG = "#5f776c"
    LINE = "#22332b"
    LINE_SOFT = "#1a2a22"
    INK = "#e8f5ee"
    INK2 = "#aec7bb"
    INK3 = "#7e9a8d"
    DEEP = "#e8f5ee"
    DEEP_SUB = "#9db0a9"
    DEEP_LINE = "#26382f"
    DEEP2 = "#101a16"
    BRAND = "#7fe0b0"
    BRAND_D = "#4dbf92"
    BRAND_L = "#16291f"
    BRAND_L2 = "#1d3a2b"
    ON_BRAND = "#041610"
    BRAND_GRAD = ("#8fe8bd", "#5cc99b")
    LIME = "#b6e08a"
    TEAL = "#6cc4ba"
    CYAN = "#74b3d4"
    MAGENTA = "#d99bb8"
    VIOLET = "#a79ddc"
    WARN = "#e0ac66"
    WARN_L = "#2a2115"
    POS = "#6fd7a4"
    POS_L = "#14261e"
    GOLD = "#c0ad74"
    GOLD_L = "#241f14"
    POS_ON_DEEP = "#5fd8a0"
    WARN_ON_DEEP = "#f0a95e"
    LOSE_ON_DEEP = "#e86a5c"
    INFO_ON_DEEP = "#66b6e0"
    SIDE = "#0b1210"
    SIDE_HOVER = "#16211c"
    SIDE_TEXT = "#a9c2b6"
    SIDE_LINE = "#1c2c24"
    METAL_HI = "#2a3d33"
    METAL_LO = "#08100c"
    METAL_SILVER = ("#18241e", "#121b17", "#16211c", "#0e1713")
    METAL_GREEN = ("#8fe8bd", "#7fe0b0", "#6ccfa2", "#4dbf92")
    METAL_DARK = ("#26382f", "#101a16")
    METAL_EDGE = ("#2c4438", "#22332b", "#1a2a22", "#142019")
else:
    BG = "#f5faf7"
    BG2 = "#ffffff"
    CARD = "#ffffff"
    ROW_ALT = "#f4faf7"
    DIS_BG = "#eef4f0"
    DIS_FG = "#a2b3aa"
    LINE = "#e3efe9"
    LINE_SOFT = "#edf6f1"
    INK = "#13221d"
    INK2 = "#40564d"
    INK3 = "#7b9189"
    DEEP = "#e8f5ee"
    DEEP_SUB = "#9db0a9"
    DEEP_LINE = "#31433c"
    DEEP2 = "#16211c"
    BRAND = "#6ec9a0"
    BRAND_D = "#2f9370"
    BRAND_L = "#e2f6ec"
    BRAND_L2 = "#cceddd"
    ON_BRAND = "#0b2b20"
    BRAND_GRAD = ("#9fe3c1", "#5cc99b")
    LIME = "#a6d76e"
    TEAL = "#4fb3a8"
    CYAN = "#5aa0c4"
    MAGENTA = "#c97ba0"
    VIOLET = "#9489cf"
    WARN = "#b5732a"
    WARN_L = "#fdf3e2"
    POS = "#2f7d5b"
    POS_L = "#e2f6ec"
    GOLD = "#8a7c4a"
    GOLD_L = "#f7f1de"
    POS_ON_DEEP = "#5fd8a0"
    WARN_ON_DEEP = "#f0a95e"
    LOSE_ON_DEEP = "#e86a5c"
    INFO_ON_DEEP = "#66b6e0"
    SIDE = "#fbfdfc"
    SIDE_HOVER = "#f1f8f4"
    SIDE_TEXT = "#5c6f66"
    SIDE_LINE = "#e8f2ec"
    METAL_HI = "#ffffff"
    METAL_LO = "#dbe7e1"
    METAL_SILVER = ("#ffffff", "#f4faf7", "#f8fcfa", "#eef6f2")
    METAL_GREEN = ("#9fe3c1", "#6ec9a0", "#84d5b0", "#4fbb8d")
    METAL_DARK = ("#35473f", "#1e2c28")
    METAL_EDGE = ("#ffffff", "#e8f2ec", "#f4faf7", "#dfece6")


def round_rect(canvas, x1, y1, x2, y2, r, fill, outline="", width=1, tags=None):
    """在 Canvas 上画圆角矩形（解析式圆角多边形，四角用 8 段折线逼近）。

    为什么不用 smooth=True：Tk 的 smooth 是二次 B 样条，半径接近高度一半时
    会把整个形状抹成方角；用「矩形 + pieslice」又会在接缝处露白边。
    这里直接算出圆周上的点连成多边形，边和角都是同一块填充，没有接缝。
    """
    import math
    x1, y1, x2, y2 = float(x1), float(y1), float(x2), float(y2)
    w, h = x2 - x1, y2 - y1
    if w <= 0 or h <= 0:
        return None
    r = max(0.0, min(float(r), w / 2.0, h / 2.0))
    if r <= 0:
        canvas.create_rectangle(x1, y1, x2, y2, fill=fill,
                                outline=outline, width=width, tags=tags)
        return None
    seg = 8
    pts = []
    # 右上 → 右下 → 左下 → 左上，顺时针
    for cx, cy, a0 in ((x2 - r, y1 + r, -90.0),
                       (x2 - r, y2 - r, 0.0),
                       (x1 + r, y2 - r, 90.0),
                       (x1 + r, y1 + r, 180.0)):
        for i in range(seg + 1):
            a = math.radians(a0 + 90.0 * i / seg)
            pts.append(cx + r * math.cos(a))
            pts.append(cy + r * math.sin(a))
    canvas.create_polygon(pts, fill=fill, outline=outline, width=width, tags=tags)
    return None


def shadowless_card(parent, **pack):
    """圆角感更强的卡片容器：白面 + 极淡描边（用 1px 内描边模拟圆角卡）。"""
    f = tk.Frame(parent, bg=CARD, highlightthickness=1, highlightbackground=LINE)
    if pack:
        f.pack(**pack)
    return f


# ====================== 2026-11-18 圆润窗口 ======================
def apply_window_style(root):
    """Win11：窗口本体圆角 + 标题栏跟随主题色/深色模式。

    Tk 自己不提供圆角窗口，只能借 DWM：DWMWA_WINDOW_CORNER_PREFERENCE=33
    设成 DWMWCP_ROUND(2)，系统会把四个角削成圆角，最大化时自动变直角。
    Win10 上这些属性不被支持，调用返回非 0，静默忽略即可。
    """
    try:
        import ctypes
        from ctypes import wintypes
    except Exception:
        return False
    try:
        root.update_idletasks()
        child = wintypes.HWND(int(root.winfo_id()))
        hwnd = ctypes.windll.user32.GetParent(child) or child
        dwm = ctypes.windll.dwmapi

        def _set(attr, value):
            v = ctypes.c_int(int(value))
            try:
                return dwm.DwmSetWindowAttribute(hwnd, attr, ctypes.byref(v), ctypes.sizeof(v)) == 0
            except Exception:
                return False

        ok = _set(33, 2)                      # DWMWCP_ROUND
        _set(20, 1 if DARK else 0)            # DWMWA_USE_IMMERSIVE_DARK_MODE
        # 标题栏 / 边框颜色（COLORREF = 0x00BBGGRR）
        def _c(hexcolor):
            h = hexcolor.lstrip('#')
            r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
            return (b << 16) | (g << 8) | r
        _set(35, _c(globals().get("FROST_CAPTION", DARK and "#0b1210" or "#fbfdfc")))
        _set(34, _c(globals().get("FROST_BORDER", DARK and "#22332b" or "#e3efe9")))
        _set(36, _c(INK))   # TEXT_COLOR 跟随 FROST 文字色
        return ok
    except Exception:
        return False


# ==============================================================================
# 【2026-12-09】FROST 皮肤：与 Windows 队伍查询端 renderer/style.css 对齐
#
# 队伍查询端是 Electron + FROST 皮肤（淡绿 + 白 / 夜间黑 + 淡绿，大圆角、
# 毛玻璃面板）。桌面主客户端仍用 tkinter，做不到真正的 backdrop-filter，
# 但把色板、强调色、圆角、字号全部换到同一套令牌上，三端观感一致。
# 本段放在文件最末，覆盖前面的 MINT 令牌；页面代码 800+ 处 T.* 引用不动。
# ==============================================================================
if DARK:
    # 夜间：黑 + 淡绿（对应 html[data-theme="dark"]）
    BG = "#070c09"          # --app 底
    BG2 = "#0d1511"         # 顶栏 / 底栏
    CARD = "#101a15"        # 毛玻璃面板的近似实色
    ROW_ALT = "#14211a"
    DIS_BG = "#18261f"
    DIS_FG = "#5f776c"
    LINE = "#22332b"
    LINE_SOFT = "#1a2921"
    INK = "#e9f6ef"         # --ink
    INK2 = "#adc9bc"        # --ink-2
    INK3 = "#7c988b"        # --muted
    BRAND = "#7fe0b0"       # --accent
    BRAND_D = "#4dbf92"     # --accent-2
    BRAND_L = "#16291f"
    BRAND_L2 = "#1d3a2b"
    ON_BRAND = "#041610"    # --on-accent
    BRAND_GRAD = ("#8fe8bd", "#4dbf92")
    WARN = "#e5b072"
    WARN_L = "#2a2115"
    DANGER = "#ec8177"
    DANGER_L = "#2b1a18"
    SIDE = "#0a100d"        # FROST 侧栏：比内容区更深一档
    SIDE_HOVER = "#16251d"
    SIDE_TEXT = "#9fb8ab"
    SIDE_LINE = "#1c2c24"
    METAL_HI = "#2a3d33"
    METAL_LO = "#08100c"
    METAL_SILVER = ("#18241e", "#121b17", "#16211c", "#0e1713")
    METAL_GREEN = ("#8fe8bd", "#7fe0b0", "#6ccfa2", "#4dbf92")
    METAL_EDGE = ("#2c4438", "#22332b", "#1a2a22", "#142019")
else:
    # 浅色：淡绿 + 白（对应 :root）
    BG = "#eef7f2"          # --app 底（洗过一层淡绿）
    BG2 = "#ffffff"         # 顶栏 / 底栏
    CARD = "#ffffff"        # --glass 面板
    ROW_ALT = "#f6fbf8"
    DIS_BG = "#edf4f0"
    DIS_FG = "#a2b3aa"
    LINE = "#dceae2"
    LINE_SOFT = "#edf5f0"
    INK = "#0f1c17"         # --ink
    INK2 = "#33463f"        # --ink-2
    INK3 = "#5f7a70"        # --muted
    BRAND = "#5fbf95"       # --accent
    BRAND_D = "#2f9370"     # --accent-2
    BRAND_L = "#e6f6ee"     # --accent-soft
    BRAND_L2 = "#d3eddf"
    ON_BRAND = "#06251a"    # --on-accent
    BRAND_GRAD = ("#86e6b8", "#43b184")
    WARN = "#b5732a"
    WARN_L = "#fdf3e2"
    DANGER = "#cf4f44"
    DANGER_L = "#fceceb"
    SIDE = "#f7fbf9"        # FROST 侧栏：近白玻璃
    SIDE_HOVER = "#e9f6ef"
    SIDE_TEXT = "#5f7a70"
    SIDE_LINE = "#e4efe9"
    METAL_HI = "#ffffff"
    METAL_LO = "#dbe7e1"
    METAL_SILVER = ("#ffffff", "#f6fbf8", "#f9fdfb", "#eef6f2")
    METAL_GREEN = ("#86e6b8", "#5fbf95", "#7dd3ab", "#43b184")
    METAL_EDGE = ("#ffffff", "#e8f2ec", "#f4faf7", "#dfece6")

# FROST 圆角：--r-sm 14 / --r-md 18 / --r-lg 22（tk 侧统一用 16，按钮视觉最稳）
RADIUS = 16
CUT = 0

# 字号往查询端的 13.5px 靠一档（tk 用 point，9→10 约等于 12px→13px）
FONT = "Microsoft YaHei UI"
F_TITLE = (FONT, 16, "bold")
F_H2 = (FONT, 11, "bold")
F_BODY = (FONT, 10)
F_SMALL = (FONT, 9)
F_TINY = (FONT, 8)
F_NUM = (FONT, 20, "bold")
F_MONO = (MONO, 10)
F_NUM_MONO = (MONO, 13, "bold")

# 查询端标题栏 / 边框色（apply_window_style 会在启动时再读一次）
FROST_CAPTION = "#f7fbf9" if not DARK else "#070c09"
FROST_BORDER = "#dceae2" if not DARK else "#22332b"
