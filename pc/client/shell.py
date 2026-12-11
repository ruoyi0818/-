# -*- coding: utf-8 -*-
"""客户端外壳：左侧导航 + 顶部标题栏 + 页面栈 + 底部状态条。"""

import tkinter as tk
import webbrowser
import urllib.request
import os

from tkinter import ttk

from . import theme as T
from . import widgets as W
from .api import Api, ApiError
from . import site as S
from . import entry_prefs
try:
    from . import qrcode_mini
    from PIL import Image, ImageTk
except Exception:      # 打包缺依赖时扫码入口自动降级，不影响其它登录方式
    qrcode_mini = None
    Image = ImageTk = None

# Cloudflare 会把 Python 默认 UA 当爬虫挡掉（403 / error 1010），
# 连公网站点时统一伪装成浏览器。
UA_BROWSER = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")


# 导航分组：每个分类可折叠 / 展开，分类名与网页端顶部功能栏保持一致
NAV_GROUPS = [
    ("总览", ["landing", "home", "dashboard", "data"]),
    ("作战", ["alliance", "simulator", "sandbox", "analysis", "teams",
              "monitor", "compare", "report_compare", "battles", "war",
              "warDaily", "landwatch"]),
    ("指挥协同", ["command", "channel", "road", "members", "attendance", "tasks",
                  ]),
    ("数据资料", ["codex", "baowu", "coordpanel", "battlefield", "battlefield_exec",
                  "datatools", "search"]),
    ("个人", ["mystats", "logiceditor", "dbm",
              ]),
    ("系统", ["settings"]),
]

NAV = [
    ("landing", "主页", "⌂"),
    ("home", "概览", "◇"),
    ("members", "同盟成员", "◈"),
    ("attendance", "考勤统计", "◷"),
    ("battles", "战报查询", "☰"),
    ("war", "攻城战报", "⊞"),
    ("warDaily", "攻城日报", "◷"),
    ("landwatch", "点地显示", "▣"),
    ("analysis", "战报推演", "◭"),
    ("simulator", "战斗推演", "⚔"),
    ("report_compare", "实报比对", "⇋"),
    ("compare", "英雄对比", "⇄"),
    ("codex", "武将图鉴", "▦"),
    ("teams", "队伍查询", "⛨"),
    ("sandbox", "战场沙盘", "◎"),
    ("monitor", "监视器", "◴"),
    ("tasks", "同盟任务", "✎"),
    ("road", "铺路管理", "⇉"),
    ("coordpanel", "坐标面板", "⌖"),
    ("alliance", "同盟管理", "⚖"),
    ("datatools", "数据工具", "▧"),
    ("search", "搜索", "⌕"),
    ("dashboard", "数据看板", "▤"),
    ("data", "数据管理", "▣"),
    ("baowu", "拍卖行宝物", "◆"),
    ("dbm", "数据库管理", "▤"),
    ("battlefield", "战场监控", "◎"),
    ("battlefield_exec", "战场执行", "▶"),
    ("settings", "设置", "☷"),
    ("command", "联合指挥", "✦"),
    ("channel", "频道", "✺"),
    ("logiceditor", "逻辑编辑器", "⋔"),
    ("mystats", "个人数据", "◑"),
]

# 【2026-11-18】能力裁剪：Windows 客户端导航 key -> 全站入口 id。
# 唯一来源是 /api/platform/client/features 的 allowedEntries；未登录/断网时不过滤，
# 保证公开队伍查询等纯本地/公开入口仍然可用。
NAV_ENTRY_MAP = {
    "landing": "home", "home": "home", "dashboard": "dashboard", "data": "dashboard",
    "alliance": "allianceTool", "simulator": "simulator", "sandbox": "sandbox",
    "analysis": "analysis", "teams": "teamQuery", "monitor": "monitor",
    "compare": "compare", "report_compare": "compare",
    "battles": "analysis", "war": "analysis",
    "warDaily": "analysis", "landwatch": "settings",
    "search": "home", "valueAdded": "valueAdded",
    "memberDistribute": "admin",
    "command": "command", "channel": "commandV2", "road": "road",
    "members": "memberFile", "attendance": "memberFile",
    "forum": "forum", "feedback": "feedback", "subscribe": "subscribe",
    "baowu": "baowu", "coordpanel": "coordPanel", "battlefield": "battlefield",
    "battlefield_exec": "battlefieldExec",
    "mystats": "myStats", "profile": "profile", "logiceditor": "logicEditor",
    "dbm": "profile", "admin": "admin", "settings": "settings",
    "service": "settings",
}

# 仍然只能交给浏览器渲染的复杂页面（全部功能已原生重写，保留此入口以防遗漏）
WEB_ONLY = []


class _NavScroll(tk.Frame):
    """侧边栏导航滚动容器。

    导航项已经到 19 个，窗口最小高度 640 时放不下，所以做成可滚动画布：
    内容比可视区高才滚，平时和普通 Frame 没区别。
    """

    def __init__(self, parent):
        tk.Frame.__init__(self, parent, bg=T.SIDE)
        self.canvas = tk.Canvas(self, bg=T.SIDE, highlightthickness=0, bd=0)
        self.canvas.pack(fill="both", expand=True)
        self.body = tk.Frame(self.canvas, bg=T.SIDE)
        self._win = self.canvas.create_window((0, 0), window=self.body, anchor="nw")

        self.body.bind("<Configure>", self._on_body)
        self.canvas.bind("<Configure>", self._on_canvas)
        self.canvas.bind("<MouseWheel>", self._wheel)

    def _on_body(self, e=None):
        self.canvas.configure(scrollregion=self.canvas.bbox("all"))
        self.sync_view()

    def shrink(self, frame):
        """容器清空后把高度收回去。

        Tk 只在新建子控件时重算请求高度，销毁子控件不会——收起分类后
        内容高度仍停在展开时的值，滚动区域跟着不变，视口就卡在空白处。
        显式配置一次 height 才能触发重新传播。
        """
        try:
            frame.configure(height=1)
            self.canvas.update_idletasks()
        except Exception:
            pass
        self._on_body()

    def _on_canvas(self, e):
        try:
            self.canvas.itemconfigure(self._win, width=e.width)
            self.sync_view()
        except Exception:
            pass

    def sync_view(self):
        """内容变矮或视口变大时收回无效滚动偏移，避免收起分类后停在空白区。"""
        try:
            bbox = self.canvas.bbox("all")
            if not bbox:
                return
            content_h = max(1, bbox[3] - bbox[1])
            view_h = self.canvas.winfo_height() or 1
            top = self.canvas.yview()[0]
            if content_h <= view_h:
                if top != 0:
                    self.canvas.yview_moveto(0)
            else:
                max_top = 1.0 - (float(view_h) / content_h)
                if max_top < 0:
                    max_top = 0.0
                if top > max_top:
                    self.canvas.yview_moveto(max_top)
        except Exception:
            pass

    def _wheel(self, e):
        try:
            bbox = self.canvas.bbox("all")
            if not bbox or bbox[3] <= self.canvas.winfo_height():
                return
            self.canvas.yview_scroll(-1 * int(e.delta / 120), "units")
        except Exception:
            pass

    def bind_all_wheel(self, widget=None):
        """把滚轮事件挂到每个子控件上（Tk 不会自动冒泡）。"""
        w = widget or self.body
        for child in w.winfo_children():
            child.bind("<MouseWheel>", self._wheel, add="+")
            self.bind_all_wheel(child)


class SideBar(tk.Frame):
    def __init__(self, parent, shell):
        tk.Frame.__init__(self, parent, bg=T.SIDE, width=196)
        self.pack_propagate(False)
        self.shell = shell
        self.items = {}
        self.groups = {}          # 分类名 → {"toggle":…, "body":…, "open":bool}
        self.allowed_entries = None  # None = 未拿到能力视图，暂不裁剪

        # 侧栏右缘分隔线（把导航区与内容区切开）
        tk.Frame(self, bg=T.SIDE_LINE, width=1).pack(side="right", fill="y")

        # 品牌
        brand = tk.Frame(self, bg=T.SIDE)
        brand.pack(fill="x", pady=(16, 10), padx=14)
        self.logo = tk.Canvas(brand, width=30, height=30, bg=T.SIDE,
                              highlightthickness=0, bd=0)
        self.logo.pack(side="left")
        self._paint_logo()
        tx = tk.Frame(brand, bg=T.SIDE)
        tx.pack(side="left", padx=(9, 0))
        tk.Label(tx, text="ALLIANCE OPS", bg=T.SIDE, fg=T.INK,
                 font=(T.FONT, 10, "bold"), anchor="w").pack(anchor="w")
        tk.Label(tx, text="// ALLIANCE OPS", bg=T.SIDE, fg=T.BRAND_D,
                 font=(T.FONT, 7), anchor="w").pack(anchor="w")

        tk.Frame(self, bg=T.SIDE_LINE, height=1).pack(fill="x", padx=14, pady=(4, 8))

        # 折叠 / 展开全部
        self.btn_fold_all = tk.Label(self, text="收起全部分类", bg=T.SIDE,
                                     fg=T.SIDE_TEXT, font=(T.FONT, 8),
                                     anchor="w", cursor="hand2")
        self.btn_fold_all.pack(fill="x", padx=14, pady=(0, 6))
        self.btn_fold_all.bind("<Button-1>", lambda e: self.toggle_all())

        nav = _NavScroll(self)
        nav.pack(fill="both", expand=True)
        self.nav = nav
        inner = nav.body

        label_of = {k: lb for k, lb, _ in NAV}
        icon_of = {k: ic for k, _, ic in NAV}

        # 默认展开前两组，其余折叠
        for gi, (gname, keys) in enumerate(NAV_GROUPS):
            self.groups[gname] = self._nav_group(inner, gname, keys,
                                                  label_of, icon_of,
                                                  open_=(gi < 2))
        nav.bind_all_wheel()

        # 浏览器才能跑的复杂页面（全部功能已原生实现时这里为空，整块不显示）
        if WEB_ONLY:
            bottom = tk.Frame(self, bg=T.SIDE)
            bottom.pack(side="bottom", fill="x", pady=(0, 10))
            tk.Frame(bottom, bg="#1a3d2f", height=1).pack(fill="x", padx=14, pady=(0, 8))
            tk.Label(bottom, text="复杂页面", bg=T.SIDE, fg=T.SIDE_TEXT,
                     font=(T.FONT, 7), anchor="w").pack(fill="x", padx=18, pady=(0, 4))
            for label, path in WEB_ONLY:
                row = tk.Frame(bottom, bg=T.SIDE, cursor="hand2")
                row.pack(fill="x")
                lbl = tk.Label(row, text="↗ " + label, bg=T.SIDE, fg=T.SIDE_TEXT,
                               font=(T.FONT, 8), anchor="w", padx=18, pady=3)
                lbl.pack(fill="x")
                for w in (row, lbl):
                    w.bind("<Button-1>", lambda e, p=path: self.shell.open_web(p))
                    w.bind("<Enter>", lambda e, w2=lbl: w2.configure(fg="#ffffff"))
                    w.bind("<Leave>", lambda e, w2=lbl: w2.configure(fg=T.SIDE_TEXT))

    def _paint_logo(self):
        c = self.logo
        # 金属绿切角块（切角 + 渐变面 = 金属质感最直接的信号）
        c.delete("all")
        pts = [(4, 1), (29, 1), (29, 26), (25, 30), (1, 30), (1, 6)]
        T.metal_polygon(c, pts, colors=T.METAL_GREEN, steps=14)
        c.create_text(15, 16, text="率", fill=T.ON_BRAND,
                      font=(T.FONT, 11, "bold"))

    # ---------------- 分类折叠 ----------------
    def _nav_group(self, parent, gname, keys, label_of, icon_of, open_=True):
        """一个可折叠的导航分类。

        折叠状态下只显示分类标题（带数量），点击标题展开/收起；
        展开时把该分类下的菜单项逐个挂到 body 里。
        """
        wrap = tk.Frame(parent, bg=T.SIDE)
        wrap.pack(fill="x")

        # 分类标题行
        head = tk.Frame(wrap, bg=T.SIDE, cursor="hand2")
        head.pack(fill="x", padx=8, pady=(6, 0))
        caret = tk.Label(head, text="▾" if open_ else "▸", bg=T.SIDE,
                         fg=T.BRAND_D, font=(T.FONT, 8, "bold"))
        caret.pack(side="left", padx=(6, 0))
        name = tk.Label(head, text=gname, bg=T.SIDE, fg=T.INK,
                        font=(T.FONT, 9, "bold"), anchor="w")
        name.pack(side="left", padx=(5, 0))
        cnt = tk.Label(head, text=str(len(keys)), bg=T.SIDE, fg=T.SIDE_TEXT,
                       font=(T.FONT, 7))
        cnt.pack(side="right", padx=(0, 4))

        # 菜单项容器（折叠时销毁，展开时重建）
        body = tk.Frame(wrap, bg=T.SIDE)
        body.pack(fill="x")

        state = {"open": bool(open_), "body": body, "caret": caret,
                 "head": head, "name": name, "cnt": cnt, "keys": list(keys)}

        def is_allowed(key):
            # 本机自定义入口（首启勾选）：取消的一律不显示；与服务端的权限裁剪叠加
            try:
                if entry_prefs.is_hidden(self.app.cfg, key):
                    return False
            except Exception:
                pass
            if not self.allowed_entries:
                return True
            entry = NAV_ENTRY_MAP.get(key)
            # 没映射的纯本地入口（概览 / 数据工具 / 反馈等）保持可见
            return (not entry) or (entry in self.allowed_entries)

        def render():
            # 先把上一轮挂上去的条目从索引里摘掉，
            # 否则 highlight() 会去 configure 已被销毁的控件 → TclError
            for key in state["keys"]:
                self.items.pop(key, None)
            for ch in list(body.winfo_children()):
                ch.destroy()
            visible = [k for k in state["keys"] if k in label_of and is_allowed(k)]
            try:
                cnt.configure(text=str(len(visible)))
            except Exception:
                pass
            if not state["open"]:
                self.nav.shrink(body)
                return
            for key in visible:
                self.items[key] = self._nav_item(body, key, label_of[key],
                                                 icon_of.get(key, ""))
            # 重新展开后，把当前选中项的高亮补回来
            try:
                self.highlight(self.shell.active)
            except Exception:
                pass
            self.nav.after_idle(self.nav.sync_view)

        def toggle(_e=None):
            state["open"] = not state["open"]
            caret.configure(text="▾" if state["open"] else "▸")
            render()
            self._sync_fold_label()

        state["render"] = render
        state["toggle"] = toggle
        for w in (head, caret, name, cnt):
            w.bind("<Button-1>", toggle)
        render()
        self.groups[gname] = state
        return state

    def toggle_all(self):
        """展开全部 / 收起全部。"""
        opens = [g["open"] for g in self.groups.values()]
        target = not all(opens) if opens else True
        for g in self.groups.values():
            g["open"] = target
            g["caret"].configure(text="▾" if target else "▸")
            g["render"]()
        self._sync_fold_label()

    def _sync_fold_label(self):
        try:
            all_open = all(g["open"] for g in self.groups.values())
            self.btn_fold_all.configure(text="收起全部分类" if all_open
                                        else "展开全部分类")
        except Exception:
            pass

    def refresh_nav(self):
        """本机自定义入口变化后重画导航（按当前 allowed_entries + cfg）。"""
        for g in self.groups.values():
            try:
                g["render"]()
            except Exception:
                pass
        self._sync_fold_label()

    def set_allowed(self, entries):
        """拿到 /client/features 后按 allowedEntries 重画导航。"""
        new = set(entries) if isinstance(entries, (list, tuple, set)) else None
        if new == self.allowed_entries:
            return
        self.allowed_entries = new
        for g in self.groups.values():
            try:
                g["render"]()
            except Exception:
                pass
        self._sync_fold_label()

    def expand_group_of(self, key):
        """切到某页时自动展开它所在的分类（折叠状态下也能从别处跳进来）。"""
        for gname, keys in NAV_GROUPS:
            if key in keys:
                g = self.groups.get(gname)
                if g and not g["open"]:
                    g["open"] = True
                    g["caret"].configure(text="▾")
                    g["render"]()
                    self._sync_fold_label()
                return

    def _nav_item(self, parent, key, label, icon):
        """菜单项：纯文字 + 选中时绿色竖条与绿字。"""
        row = tk.Frame(parent, bg=T.SIDE, cursor="hand2")
        row.pack(fill="x", padx=8, pady=1)
        bar = tk.Frame(row, bg=T.SIDE, width=3)
        bar.pack(side="left", fill="y")
        tx = tk.Label(row, text=label, bg=T.SIDE, fg=T.SIDE_TEXT,
                      font=T.F_BODY, anchor="w")
        tx.pack(side="left", fill="x", expand=True, padx=(11, 0), pady=7)

        def enter(e):
            if not self.shell.active == key:
                row.configure(bg=T.SIDE_HOVER)
                tx.configure(bg=T.SIDE_HOVER)

        def leave(e):
            if not self.shell.active == key:
                row.configure(bg=T.SIDE)
                tx.configure(bg=T.SIDE)

        for w in (row, tx):
            w.bind("<Button-1>", lambda e, k=key: self.shell.goto(k))
            w.bind("<Enter>", enter)
            w.bind("<Leave>", leave)
        return {"row": row, "bar": bar, "icon": tx, "text": tx}

    def highlight(self, key):
        for k, it in list(self.items.items()):
            if it is None:
                continue
            try:
                if k == key:
                    # 选中项 = 浅绿底 + 绿色竖条 + 深绿粗体
                    it["row"].configure(bg=T.BRAND_L)
                    it["icon"].configure(bg=T.BRAND_L, fg=T.BRAND_D)
                    it["text"].configure(bg=T.BRAND_L, fg=T.BRAND_D,
                                         font=(T.FONT, 9, "bold"))
                    it["bar"].configure(bg=T.BRAND)
                else:
                    it["row"].configure(bg=T.SIDE)
                    it["icon"].configure(bg=T.SIDE, fg=T.SIDE_TEXT)
                    it["text"].configure(bg=T.SIDE, fg=T.SIDE_TEXT,
                                         font=(T.FONT, 9))
                    it["bar"].configure(bg=T.SIDE)
            except Exception:
                # 控件已被销毁（分类折叠时）→ 忽略
                pass


def build_topbar(parent, title="概览", sub="", right_slot=None):
    """构建顶部标题栏（标题 + 副标题 + 右侧操作区 + 底部金属压条）。

    shell.py 与 tests/_page_shot.py 共用同一份实现，
    避免截图脚本复制一份样式后与真实界面脱节。

    返回 dict：title / sub / loading / ops / bar
    """
    head = tk.Frame(parent, bg=T.BG2, highlightthickness=1,
                    highlightbackground=T.LINE, height=64)
    head.pack(fill="x", side="top")
    head.pack_propagate(False)
    inner = tk.Frame(head, bg=T.BG2)
    inner.pack(fill="both", expand=True, padx=18, pady=4)

    left = tk.Frame(inner, bg=T.BG2)
    left.pack(side="left", fill="y")
    # "//" 前缀装饰（绿色）
    tk.Label(left, text="//", bg=T.BG2, fg=T.BRAND_D,
             font=(T.FONT, 13, "bold")).pack(side="left", padx=(0, 5))
    txbox = tk.Frame(left, bg=T.BG2)
    txbox.pack(side="left", fill="y")
    lbl_title = tk.Label(txbox, text=title, bg=T.BG2, fg=T.INK,
                         font=(T.FONT, 13, "bold"), anchor="w")
    lbl_title.pack(anchor="w")
    lbl_sub = tk.Label(txbox, text=sub, bg=T.BG2, fg=T.INK2,
                       font=T.F_SMALL, anchor="w")
    lbl_sub.pack(anchor="w", pady=(1, 0))

    ops = tk.Frame(inner, bg=T.BG2)
    ops.pack(side="right", fill="y")
    lbl_loading = tk.Label(ops, text="", bg=T.BG2, fg=T.INK2, font=T.F_SMALL)
    lbl_loading.pack(side="left", padx=(0, 10))
    if right_slot:
        right_slot(ops)

    # 顶栏底部 1px 淡分隔线（FROST 无金属压条，靠描边分层）
    bar = tk.Frame(parent, height=1, bg=T.LINE_SOFT)
    bar.pack(fill="x")
    return {"head": head, "title": lbl_title, "sub": lbl_sub,
            "loading": lbl_loading, "ops": ops, "bar": bar}


class ClientShell(tk.Frame):
    """业务界面总壳。由主程序创建并 pack 到主窗口。"""

    def __init__(self, parent, app, session_file):
        tk.Frame.__init__(self, parent, bg=T.BG)
        self.app = app                      # AssistantApp，提供服务托管与 root
        self.root = app.root
        self.api = Api(base=self._site_base(),
                       token_file=session_file)
        self.pages = {}
        self.active = None
        self._page_host = None
        self._hdr_title = None
        self._hdr_sub = None
        self._loading_lbl = None
        self._notif_seen = set()      # 已弹过的通知 id，避免重复打扰
        self._notif_busy = False
        # 专业模式：记住进入前的页面，退出时回原处
        self._pre_pro_key = "home"
        self.btn_mode = None
        self._pro_skin_on = False

        self._build()
        self.root.after(200, self._boot)

    def _site_base(self):
        """当前站点基址。

        优先级：环境变量 STZB_SITE_BASE / STZB_SITE_URL > 配置里 site_url > 本机自托管。
        环境变量用于联调时临时指向本机后端，不改配置也不破坏公网默认值。
        """
        try:
            env = (os.environ.get("STZB_SITE_BASE")
                   or os.environ.get("STZB_SITE_URL") or "").strip()
        except Exception:
            env = ""
        if env:
            return S.normalize_site(env)
        try:
            raw = (self.app.cfg.get("site_url") or "").strip()
        except Exception:
            raw = ""
        if raw:
            return S.normalize_site(raw)
        return "http://127.0.0.1:%d" % self._port()

    def _is_remote(self):
        """True = 连公网站点（不自托管后端）。"""
        return S.is_remote(self._site_base())

    def _port(self):
        """当前后端端口：优先用运行中服务上报的真实端口，其次配置值。"""
        try:
            svc = getattr(self.app, "svc", None)
            if svc is not None and getattr(svc, "port", 0):
                return int(svc.port)
        except Exception:
            pass
        try:
            return int(self.app.cfg.get("port") or 0) or 3000
        except Exception:
            return 3000

    # ---------------- 布局 ----------------
    def _build(self):
        body = tk.Frame(self, bg=T.BG)
        body.pack(fill="both", expand=True)

        self.side = SideBar(body, self)
        self.side.pack(side="left", fill="y")

        right = tk.Frame(body, bg=T.BG)
        right.pack(side="left", fill="both", expand=True)

        # 顶栏
        def _right_slot(ops):
            self.btn_user = tk.Button(ops, text="未登录", relief="flat", bd=0,
                                      bg=T.BG2, fg=T.INK2, font=T.F_SMALL,
                                      cursor="hand2", padx=8,
                                      command=self._on_user_click)
            self.btn_user.pack(side="right", padx=(8, 0))

            # 普通模式 / 专业模式 切换
            self.btn_mode = W.CutButton(
                ops, "专业模式", command=self.toggle_pro_mode,
                bg=T.GOLD, fg="#ffffff", hover=T.WARN,
                font=T.F_SMALL, height=26, mode="both", cut=7,
                width=96, grad=T.metal_of(T.GOLD))
            self.btn_mode.pack(side="right", padx=(0, 6))

            self.btn_refresh = W.flat_button(ops, "刷新", self.refresh_current,
                                             fg=T.BRAND_D, bg=T.BG2,
                                             hover=T.BRAND_L)
            self.btn_refresh.pack(side="right", padx=(0, 4))

        bar = build_topbar(right, "概览", "", _right_slot)
        self._hdr_title = bar["title"]
        self._hdr_sub = bar["sub"]
        self._loading_lbl = bar["loading"]

        # 页面容器
        self._page_host = tk.Frame(right, bg=T.BG)
        self._page_host.pack(fill="both", expand=True)

        # 底部状态条
        foot = tk.Frame(self, bg=T.BG2, highlightthickness=1,
                        highlightbackground=T.LINE)
        foot.pack(fill="x", side="bottom")
        self.lbl_site = tk.Label(foot, text="● 本机服务 未启动", bg=T.BG2,
                                 fg=T.INK2, font=T.F_SMALL, anchor="w")
        self.lbl_site.pack(side="left", padx=(14, 0), pady=5)
        self.lbl_msg = tk.Label(foot, text="就绪", bg=T.BG2, fg=T.INK3,
                                font=T.F_TINY, anchor="e")
        self.lbl_msg.pack(side="right", padx=14, pady=5)

    # ---------------- 启动 ----------------
    def _boot(self):
        self.refresh_status()
        self.root.after(1500, self._status_loop)
        self.goto("landing")
        # 进站先看有没有站内通知（会员等级被站长签发时会在这里弹窗）
        # 单机版：不检查网站站内通知
        # 能力视图决定左侧导航可见项；登录后每分钟刷新一次，兼容后台改权限。
        self.root.after(1200, self.load_features)
        # 首次进入弹一次自定义入口（每设备一次；稍后一点，避免遮住首屏加载）
        self.root.after(2200, self.maybe_prompt_entries)

    def maybe_prompt_entries(self):
        """首启弹一次自定义入口（每设备一次，由 cfg.entry_picked 标记）。"""
        try:
            if not entry_prefs.should_prompt(self.app.cfg):
                return
            dlg = entry_prefs.EntryDialog(self.root, self.app, NAV, NAV_GROUPS, first=True)
            changed = dlg.show()
            if changed:
                self.side.refresh_nav()
        except Exception:
            pass

    def load_features(self):
        """按全端唯一视图 /client/features 裁剪导航；未登录时全部恢复。"""
        try:
            if self.api.logged_in:
                def work():
                    return self.api.client_features() or {}

                def done(d):
                    self.side.set_allowed(d.get("allowedEntries"))

                W.run_async(self, work, done, lambda e: None)
            else:
                self.side.set_allowed(None)
        except Exception:
            pass
        self.root.after(60000, self.load_features)

    def _status_loop(self):
        try:
            self.refresh_status()
        except Exception:
            pass
        self.root.after(2500, self._status_loop)

    def refresh_status(self):
        svc = getattr(self.app, "svc", None)
        if svc is None:
            return
        remote = self._is_remote()
        # 端口可能随自动探测变化；公网模式下基址是固定站点地址
        try:
            self.api.set_base(self._site_base())
        except Exception:
            pass
        # 账号标签不依赖网络，直接刷新
        try:
            u = self.api.user or {}
            name = u.get("nickname") or u.get("username")
            if self.api.logged_in and name:
                self.btn_user.configure(text="◇ " + name, fg=T.BRAND_D)
            elif self.api.logged_in:
                self.btn_user.configure(text="本机", fg=T.BRAND_D)
            else:
                self.btn_user.configure(text="本机", fg=T.WARN)
        except Exception:
            pass

        # 连通性探测会阻塞（tcp connect / http 健康检查，本地模式超时可达 3 秒）。
        # 状态栏每 2.5 秒刷一次，绝不能卡在主线程上——否则整机跟着一起顿。
        # 全部丢后台线程，只把最终标签文字回主线程刷新。
        if getattr(self, "_status_busy", False):
            return
        self._status_busy = True

        def work():
            try:
                site_up = bool(self._remote_up()) if remote else bool(svc.backend_ready())
            except Exception:
                site_up = False
            return site_up

        def done(res):
            self._status_busy = False
            site_up = res
            if remote:
                self.lbl_site.configure(
                    text="● 本机服务 运行中" if site_up else "● 本机服务 未启动",
                    fg=T.BRAND if site_up else T.INK3)
            else:
                self.lbl_site.configure(
                    text="● 网站服务 运行中" if site_up else "● 本机服务 未启动",
                    fg=T.BRAND if site_up else T.INK3)

        def fail(_e):
            self._status_busy = False

        W.run_async(self, work, done, fail)

    # ---------------- 公网站点连通性 ----------------
    def _remote_up(self):
        """探测公网站点是否可达。

        结果缓存 8 秒：状态栏每 2.5 秒刷新一次，每次都发 HTTP 会太吵。
        探测放后台线程，绝不阻塞 UI。
        """
        import threading
        import time
        now = time.time()
        cached = getattr(self, "_remote_ok", None)
        checked = getattr(self, "_remote_at", 0)
        if cached is not None and (now - checked) < 8:
            return cached
        base = self._site_base()

        def work():
            ok = False
            try:
                req = urllib.request.Request(base.rstrip("/") + "/api/health",
                                             headers={"User-Agent": UA_BROWSER})
                with urllib.request.urlopen(req, timeout=6) as r:
                    ok = (r.status == 200)
            except Exception:
                ok = False
            self._remote_ok = ok
            self._remote_at = time.time()

        if getattr(self, "_remote_probe_busy", False):
            return bool(cached)
        self._remote_probe_busy = True

        def run():
            try:
                work()
            finally:
                self._remote_probe_busy = False

        threading.Thread(target=run, daemon=True).start()
        return bool(cached)

    # ---------------- 导航 ----------------
    def _make_page(self, key):
        if key == "landing":
            from .pages.landing import LandingPage
            return LandingPage(self._page_host, self)
        if key == "home":
            from .pages.home import HomePage
            return HomePage(self._page_host, self)
        if key == "members":
            from .pages.members import MembersPage
            return MembersPage(self._page_host, self)
        if key == "attendance":
            from .pages.attendance import AttendancePage
            return AttendancePage(self._page_host, self)
        if key == "battles":
            from .pages.battles import BattlesPage
            return BattlesPage(self._page_host, self)
        if key == "war":
            from .pages.war import WarPage
            return WarPage(self._page_host, self)
        if key == "warDaily":
            from .pages.war_daily import WarDailyPage
            return WarDailyPage(self._page_host, self)
        if key == "landwatch":
            from .pages.landwatch import LandWatchPage
            return LandWatchPage(self._page_host, self)
        if key == "analysis":
            from .pages.analysis import ReportAnalysisPage
            return ReportAnalysisPage(self._page_host, self)
        if key == "simulator":
            from .pages.simulator import SimulatorPage
            return SimulatorPage(self._page_host, self)
        if key == "compare":
            from .pages.compare import ComparePage
            return ComparePage(self._page_host, self)
        if key == "report_compare":
            from .pages.report_compare import ReportComparePage
            return ReportComparePage(self._page_host, self)
        if key == "codex":
            from .pages.codex import CodexPage
            return CodexPage(self._page_host, self)
        if key == "teams":
            from .pages.teams import TeamsPage
            return TeamsPage(self._page_host, self)
        if key == "sandbox":
            from .pages.sandbox import SandboxPage
            return SandboxPage(self._page_host, self)
        if key == "monitor":
            from .pages.monitor import MonitorPage
            return MonitorPage(self._page_host, self)
        if key == "road":
            from .pages.road import RoadPage
            return RoadPage(self._page_host, self)
        if key == "coordpanel":
            from .pages.coordpanel import CoordPanelPage
            return CoordPanelPage(self._page_host, self)
        if key == "datatools":
            from .pages.datatools import DataToolsPage
            return DataToolsPage(self._page_host, self)
        if key == "search":
            from .pages.search import SearchPage
            return SearchPage(self._page_host, self)
        if key == "valueAdded":
            from .pages.value_added import ValueAddedPage
            return ValueAddedPage(self._page_host, self)
        if key == "memberDistribute":
            from .pages.member_distribute import MemberDistributePage
            return MemberDistributePage(self._page_host, self)
        if key == "baowu":
            from .pages.baowu import BaowuPage
            return BaowuPage(self._page_host, self)
        if key == "dbm":
            from .pages.dbm import DbManagerPage
            return DbManagerPage(self._page_host, self)
        if key == "profile":
            from .pages.profile import ProfilePage
            return ProfilePage(self._page_host, self)
        if key == "admin":
            from .pages.admin import AdminPage
            return AdminPage(self._page_host, self)
        if key == "tasks":
            from .pages.tasks import TasksPage
            return TasksPage(self._page_host, self)
        if key == "alliance":
            from .pages.alliance import AlliancePage
            return AlliancePage(self._page_host, self)
        if key == "forum":
            from .pages.forum import ForumPage
            return ForumPage(self._page_host, self)
        if key == "feedback":
            from .pages.feedback import FeedbackPage
            return FeedbackPage(self._page_host, self)
        if key == "subscribe":
            from .pages.subscribe import SubscribePage
            return SubscribePage(self._page_host, self)
        if key == "dashboard":
            from .pages.dashboard import DashboardPage
            return DashboardPage(self._page_host, self)
        if key == "data":
            from .pages.data import DataPage
            return DataPage(self._page_host, self)
        if key == "battlefield":
            from .pages.battlefield import BattlefieldPage
            return BattlefieldPage(self._page_host, self)
        if key == "battlefield_exec":
            from .pages.battlefield_exec import BattlefieldExecPage
            return BattlefieldExecPage(self._page_host, self)
        if key == "service":
            from .pages.service import ServicePage
            return ServicePage(self._page_host, self)
        if key == "settings":
            from .pages.settings import SettingsPage
            return SettingsPage(self._page_host, self)
        if key == "command":
            from .pages.command import CommandPage
            return CommandPage(self._page_host, self)
        if key == "channel":
            from .pages.channel import ChannelPage
            return ChannelPage(self._page_host, self)
        if key == "logiceditor":
            from .pages.logiceditor import LogicEditorPage
            return LogicEditorPage(self._page_host, self)
        if key == "mystats":
            from .pages.mystats import MyStatsPage
            return MyStatsPage(self._page_host, self)
        if key == "pro":
            from .pages.professional import ProfessionalPage
            return ProfessionalPage(self._page_host, self)
        return None

    def goto(self, key):
        if key == self.active:
            return
        # 从专业模式直接跳到别的页面时，先把 HUD 皮肤还原掉
        if self._pro_skin_on and key != "pro":
            self._set_pro_skin(False)
        page = self.pages.get(key)
        if page is None:
            try:
                page = self._make_page(key)
            except Exception as e:
                import traceback
                traceback.print_exc()
                W.toast(self.root, "页面加载失败：%s" % e, "err")
                return
            if page is None:
                return
            self.pages[key] = page

        if self.active and self.active in self.pages:
            self.pages[self.active].pack_forget()

        page.pack(fill="both", expand=True)
        self.active = key
        try:
            self.side.expand_group_of(key)
        except Exception:
            pass
        self.side.highlight(key)
        self._hdr_title.configure(text=page.title)
        self._hdr_sub.configure(text=page.subtitle)
        self._sync_mode_btn()
        try:
            page.on_show()
        except Exception as e:
            W.toast(self.root, "页面加载出错：%s" % e, "err")

    # ---------------- 普通模式 / 专业模式 ----------------

    def toggle_pro_mode(self):
        """顶栏切换：普通模式 ↔ 专业模式（一屏三块）。

        进专业模式时整屏换 HUD 皮肤（亮黄 + 中性灰 + 黑），退出去时还原 ——
        这样「专业模式下所有 UI 组件同一色调」，而不是只有中间那块页面变了。

        顺序很关键：**先换肤再建页面**。Tk 控件创建时就把颜色固化了，
        先建后换的话新页面会带着普通模式的绿白配色。
        """
        try:
            if self.active == "pro":
                back = self._pre_pro_key or "home"
                if back == "pro":
                    back = "home"
                # 先还原皮肤再跳回去，普通页面才会是白银 + 淡绿
                self._set_pro_skin(False)
                self._drop_page("pro")
                self.goto(back)
            else:
                self._pre_pro_key = self.active or "home"
                # 先换肤，再建专业模式页
                self._set_pro_skin(True)
                self._drop_page("pro")
                self.goto("pro")
                # 页面里的硬编码色 / 系统色补刷一遍
                self._reskin_pro()
        except Exception as e:
            W.toast(self.root, "切换模式失败：%s" % e, "err")
        self._sync_mode_btn()

    def _drop_page(self, key):
        """丢掉缓存的页面实例，下次 goto 时重建（换肤后必须重建）。"""
        page = self.pages.pop(key, None)
        if page is None:
            return
        try:
            page.pack_forget()
        except Exception:
            pass
        try:
            page.destroy()
        except Exception:
            pass

    def _set_pro_skin(self, on):
        """专业模式整屏换肤 / 还原。"""
        try:
            from . import proskin
            from . import prostyle
        except Exception:
            return
        if on:
            self._pro_skin_on = True
            proskin.apply(self)
            prostyle.style_skin(self.root, pro=True)
        else:
            self._pro_skin_on = False
            proskin.restore(self)
            prostyle.style_skin(self.root, pro=False)

    def _reskin_pro(self):
        """专业模式页面建好之后补一次重着色。

        页面是在换肤**之后**新建的 —— 绝大多数控件用的是换肤后的令牌，
        已经是 HUD 色；但硬编码 hex 与 Tk 系统色（SystemWindow 等）
        不会跟着令牌走，建完后统一刷一遍才能收干净。
        """
        if not self._pro_skin_on:
            return
        try:
            from . import proskin
            proskin.reskin(self)
        except Exception:
            pass

    def _sync_mode_btn(self):
        """切换按钮的文案随当前模式走。"""
        b = self.btn_mode
        if b is None:
            return
        try:
            if self.active == "pro":
                b.set_text("普通模式")
                b.set_skin(bg=T.PRO_YELLOW, fg="#101010", grad=T.PRO_METAL_YELLOW)
            else:
                b.set_text("专业模式")
                b.set_skin(bg=T.GOLD, fg="#ffffff", grad=T.metal_of(T.GOLD))
        except Exception:
            pass

    def refresh_current(self):
        page = self.pages.get(self.active)
        if page is None:
            return
        try:
            page.refresh()
        except Exception as e:
            W.toast(self.root, "刷新失败：%s" % e, "err")

    def set_loading(self, on):
        try:
            self._loading_lbl.configure(text="加载中…" if on else "")
        except Exception:
            pass

    def set_msg(self, text):
        try:
            self.lbl_msg.configure(text=text)
        except Exception:
            pass

    # ---------------- 外部动作 ----------------
    def open_web(self, path="/index.html"):
        if self._is_remote():
            url = self._site_base().rstrip("/") + path
        else:
            url = "http://127.0.0.1:%d%s" % (self._port(), path)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    def _on_user_click(self):
        if self.api.logged_in:
            self.check_notifications()
            self.goto("settings")
        else:
            LoginDialog(self.root, self)

    # ---------------- 站内通知 ----------------
    def check_notifications(self):
        """检查站内通知：会员等级被站长签发时弹窗提醒。

        通知由后端在站长改等级时写入，所以即便当时没在网站里、
        下次进入客户端也会在这里弹出来。
        """
        if not self.api.logged_in:
            return
        if getattr(self, "_notif_busy", False):
            return
        self._notif_busy = True
        api = self.api

        def work():
            return api.notifications()

        def done(rows):
            self._notif_busy = False
            try:
                unread = [r for r in (rows or []) if not r.get("readAt")]
                pend = [r for r in unread
                        if int(r.get("id") or 0) not in self._notif_seen]
                if not pend:
                    return
                for r in pend:
                    self._notif_seen.add(int(r.get("id") or 0))
                self._show_notice(pend)
            except Exception:
                pass

        def fail(_e):
            self._notif_busy = False

        W.run_async(self, work, done, fail)

    def _show_notice(self, rows):
        """通知弹窗：会员等级签发走醒目的金色样式。"""
        dlg = tk.Toplevel(self.root)
        dlg.title("站内通知 · ALLIANCE OPS")
        dlg.configure(bg=T.BG)
        dlg.resizable(False, False)
        dlg.transient(self.root)
        try:
            dlg.grab_set()
        except Exception:
            pass

        pad = tk.Frame(dlg, bg=T.BG)
        pad.pack(fill="both", expand=True, padx=22, pady=18)

        tk.Label(pad, text="站内通知", bg=T.BG, fg=T.INK,
                 font=(T.FONT, 13, "bold")).pack(anchor="w")
        tk.Label(pad, text="共 %d 条未读" % len(rows), bg=T.BG, fg=T.INK3,
                 font=T.F_TINY).pack(anchor="w", pady=(2, 12))

        for r in rows:
            is_level = str(r.get("kind") or "") == "level"
            card = tk.Frame(pad, bg=T.CARD, highlightthickness=1,
                            highlightbackground=(T.GOLD if is_level else T.LINE))
            card.pack(fill="x", pady=(0, 8))
            cp = tk.Frame(card, bg=T.CARD)
            cp.pack(fill="x", padx=14, pady=11)
            tk.Label(cp, text=r.get("title") or "通知", bg=T.CARD,
                     fg=(T.GOLD if is_level else T.INK),
                     font=(T.FONT, 10, "bold"), anchor="w").pack(anchor="w")
            body = r.get("body") or ""
            if body:
                tk.Label(cp, text=body, bg=T.CARD, fg=T.INK2, font=T.F_SMALL,
                         anchor="w", justify="left", wraplength=420).pack(anchor="w",
                                                                        pady=(4, 0))
            if r.get("createdAt"):
                tk.Label(cp, text=str(r.get("createdAt")), bg=T.CARD, fg=T.INK3,
                         font=T.F_TINY).pack(anchor="w", pady=(4, 0))

        ids = [int(r.get("id") or 0) for r in rows if r.get("id")]

        def mark():
            try:
                self.api.notifications_read(ids)
            except Exception:
                pass
            dlg.destroy()

        W.primary_button(pad, "我知道了", mark).pack(anchor="e", pady=(6, 0))

        try:
            dlg.update_idletasks()
            w, h = dlg.winfo_width(), dlg.winfo_height()
            x = self.root.winfo_rootx() + (self.root.winfo_width() - w) // 2
            y = self.root.winfo_rooty() + (self.root.winfo_height() - h) // 3
            dlg.geometry("+%d+%d" % (max(0, x), max(0, y)))
        except Exception:
            pass

    def require_login(self):
        """确保已登录；未登录时弹窗，返回是否可用。"""
        if self.api.logged_in:
            return True
        return bool(LoginDialog(self.root, self).show())


class LoginDialog(tk.Toplevel):
    def __init__(self, parent, shell):
        tk.Toplevel.__init__(self, parent)
        self.shell = shell
        self.ok = False
        self.title("登录 · ALLIANCE OPS")
        self.configure(bg="#ffffff")
        self.resizable(False, False)
        self.transient(parent.winfo_toplevel())
        self.grab_set()

        pad = tk.Frame(self, bg="#ffffff")
        pad.pack(fill="both", expand=True, padx=26, pady=22)

        tk.Label(pad, text="登录ALLIANCE OPS", bg="#ffffff", fg=T.INK,
                 font=(T.FONT, 13, "bold")).pack(anchor="w")
        tk.Label(pad, text="账号与网页端通用；支持邮箱验证码 / 邮箱密码 / 站内ID密码",
                 bg="#ffffff", fg=T.INK2, font=T.F_SMALL).pack(anchor="w", pady=(4, 12))

        # 2026-12-09：扫码登录（第四种，和网页端一致）
        self._qr_after = None
        self._qr_photo = None
        self._qr_sid = ""
        # 2026-11-21：三种登录方式切换（与网页端、安卓端一致）
        self.mode = "id-password"
        self.var_email = tk.StringVar()
        self.var_id = tk.StringVar()
        self.var_pass = tk.StringVar()
        self.var_code = tk.StringVar()
        self.tabs = {}
        tabrow = tk.Frame(pad, bg="#ffffff")
        tabrow.pack(fill="x", pady=(0, 12))
        for key, label in (("qr", "扫码登录"), ("email-code", "邮箱验证码"),
                           ("email-password", "邮箱密码"), ("id-password", "站内ID密码")):
            lb = tk.Label(tabrow, text=label, bg="#f1f5f3", fg=T.INK2, font=T.F_SMALL,
                          padx=10, pady=5, cursor="hand2")
            lb.pack(side="left", padx=(0, 6))
            lb.bind("<Button-1>", lambda e, k=key: self._set_mode(k))
            self.tabs[key] = lb

        self.fields = tk.Frame(pad, bg="#ffffff")
        self.fields.pack(fill="x")

        self.lbl_err = tk.Label(pad, text="", bg="#ffffff", fg=T.WARN,
                                font=T.F_SMALL, anchor="w", wraplength=300, justify="left")
        self.lbl_err.pack(fill="x", pady=(8, 10))

        row = tk.Frame(pad, bg="#ffffff")
        row.pack(fill="x")
        ttk.Button(row, text="取消", command=self.destroy).pack(side="right")
        self.btn = W.primary_button(row, text="登录",
                              command=self._submit)
        self.btn.pack(side="right", padx=(0, 8))

        last = ""
        try:
            last = (shell.app.cfg.get("last_user") or "")
        except Exception:
            last = ""
        if last:
            self.var_id.set(last)
            if "@" in last:
                self.var_email.set(last)
        self._set_mode("id-password")
        self._center()

    def _center(self):
        self.update_idletasks()
        w, h = self.winfo_width(), self.winfo_height()
        p = self.shell.root
        x = p.winfo_rootx() + (p.winfo_width() - w) // 2
        y = p.winfo_rooty() + (p.winfo_height() - h) // 3
        self.geometry("+%d+%d" % (max(0, x), max(0, y)))

    def _set_mode(self, key):
        """切换登录方式：扫码 / 邮箱验证码 / 邮箱密码 / 站内ID密码"""
        self._qr_stop()
        self.mode = key
        for k, lb in self.tabs.items():
            active = (k == key)
            lb.configure(bg=T.INK if active else "#f1f5f3",
                         fg="#ffffff" if active else T.INK2)
        self._build_fields()

    def _build_fields(self):
        for w in self.fields.winfo_children():
            w.destroy()
        self.btn_send = None
        if self.mode == "qr":
            self._build_qr_fields()
            return
        email_mode = self.mode in ("email-code", "email-password")
        if email_mode:
            tk.Label(self.fields, text="邮箱", bg="#ffffff", fg=T.INK2,
                     font=T.F_SMALL).pack(anchor="w")
            self.e_user = ttk.Entry(self.fields, width=32, font=T.F_BODY,
                                    textvariable=self.var_email)
            self.e_user.pack(fill="x", pady=(3, 10))
        else:
            tk.Label(self.fields, text="站内ID / 账号（登录账号或站内数字ID）", bg="#ffffff",
                     fg=T.INK2, font=T.F_SMALL).pack(anchor="w")
            self.e_user = ttk.Entry(self.fields, width=32, font=T.F_BODY,
                                    textvariable=self.var_id)
            self.e_user.pack(fill="x", pady=(3, 10))

        if self.mode == "email-code":
            tk.Label(self.fields, text="邮箱验证码", bg="#ffffff", fg=T.INK2,
                     font=T.F_SMALL).pack(anchor="w")
            code_row = tk.Frame(self.fields, bg="#ffffff")
            code_row.pack(fill="x", pady=(3, 10))
            self.e_secret = ttk.Entry(code_row, width=18, font=T.F_BODY,
                                      textvariable=self.var_code)
            self.e_secret.pack(side="left", fill="x", expand=True)
            self.btn_send = tk.Label(code_row, text="发送验证码", bg="#f1f5f3", fg=T.INK2,
                                     font=T.F_SMALL, padx=8, pady=5, cursor="hand2")
            self.btn_send.pack(side="left", padx=(8, 0))
            self.btn_send.bind("<Button-1>", lambda e: self._send_code())
        else:
            tk.Label(self.fields, text="密码", bg="#ffffff", fg=T.INK2,
                     font=T.F_SMALL).pack(anchor="w")
            self.e_secret = ttk.Entry(self.fields, width=32, show="●", font=T.F_BODY,
                                      textvariable=self.var_pass)
            self.e_secret.pack(fill="x", pady=(3, 10))

        self.e_user.bind("<Return>", lambda e: self.e_secret.focus_set())
        self.e_secret.bind("<Return>", lambda e: self._submit())
        try:
            self.e_secret.focus_set()
        except Exception:
            pass

    # ---------------- 扫码登录 ----------------
    def _build_qr_fields(self):
        if not qrcode_mini or not ImageTk:
            tk.Label(self.fields, text="缺少二维码组件，请重装客户端；也可改用其它登录方式。",
                     bg="#ffffff", fg=T.WARN, font=T.F_SMALL, wraplength=300,
                     justify="left").pack(anchor="w")
            return
        self.lbl_qr = tk.Label(self.fields, bg="#ffffff", text="二维码生成中…",
                               font=T.F_SMALL, fg=T.INK2)
        self.lbl_qr.pack(pady=(4, 6))
        tk.Label(self.fields, text="用 ALLIANCE OPS 安卓客户端扫一扫，然后在手机上点「确认登录」。",
                 bg="#ffffff", fg=T.INK2, font=T.F_SMALL, wraplength=300,
                 justify="left").pack(anchor="w")
        row = tk.Frame(self.fields, bg="#ffffff")
        row.pack(anchor="w", pady=(8, 2))
        self.btn_qr_refresh = tk.Label(row, text="刷新二维码", bg="#f1f5f3",
                                       fg=T.INK2, font=T.F_SMALL, padx=10, pady=5,
                                       cursor="hand2")
        self.btn_qr_refresh.pack(side="left")
        self.btn_qr_refresh.bind("<Button-1>", lambda e: self._qr_start())
        self.btn_qr_copy = tk.Label(row, text="复制登录链接", bg="#f1f5f3",
                                    fg=T.INK2, font=T.F_SMALL, padx=10, pady=5,
                                    cursor="hand2")
        self.btn_qr_copy.pack(side="left", padx=(8, 0))
        self.btn_qr_copy.bind("<Button-1>", lambda e: self._qr_copy())
        self.btn.configure(state="disabled", text="等待扫码")
        self._qr_start()

    def _qr_stop(self):
        if self._qr_after:
            try:
                self.after_cancel(self._qr_after)
            except Exception:
                pass
            self._qr_after = None

    def _qr_start(self):
        self._qr_stop()
        api = self.shell.api
        self.lbl_err.configure(text="")
        if hasattr(self, "btn_qr_refresh"):
            self.btn_qr_refresh.configure(text="刷新二维码")
        if hasattr(self, "lbl_qr"):
            self.lbl_qr.configure(image="", text="二维码生成中…")

        def work():
            return api.qr_create()

        def done(d):
            if self.mode != "qr" or not self.winfo_exists():
                return
            self._qr_sid = d["sid"]
            self._qr_copy_url(d["url"])     # 存链接供复制；不弹提示
            try:
                matrix = qrcode_mini.make_matrix(d["url"])
                img = qrcode_mini.to_pil_image(matrix, scale=5, border=3)
                photo = ImageTk.PhotoImage(img)
                self._qr_photo = photo                      # 必须持有引用，否则被 GC
                self.lbl_qr.configure(image=photo, text="")
            except Exception as e:
                # 二维码失败时给可复制的链接，不让用户卡死
                self.lbl_qr.configure(image="", text="二维码生成失败，请复制下方链接到手机打开")
                self.lbl_err.configure(text=d["url"])
                self._qr_copy_url(d["url"])
            self._qr_poll(0)

        def fail(e):
            if self.winfo_exists() and self.mode == "qr":
                self.lbl_err.configure(text=getattr(e, "message", str(e)))
                if hasattr(self, "btn_qr_refresh"):
                    self.btn_qr_refresh.configure(text="重试")

        W.run_async(self, work, done, fail)

    def _qr_copy_url(self, url):
        self._qr_url = url
        try:
            self.clipboard_clear()
            self.clipboard_append(url)
        except Exception:
            pass

    def _qr_copy(self):
        url = getattr(self, "_qr_url", "")
        if url:
            self._qr_copy_url(url)
            self.lbl_err.configure(text="登录链接已复制，可在安卓端粘贴确认")
        else:
            self.lbl_err.configure(text="链接还没生成")

    def _qr_poll(self, ticks):
        if self.mode != "qr" or not self.winfo_exists() or not self._qr_sid:
            return
        if ticks >= 150:                                    # 2 秒 × 150 = 5 分钟
            self.lbl_err.configure(text="二维码已过期，请点「刷新二维码」")
            self.btn.configure(state="normal", text="重新登录")
            return
        self._qr_after = self.after(2000, lambda: self._qr_do_poll(ticks + 1))

    def _qr_do_poll(self, ticks):
        if self.mode != "qr" or not self.winfo_exists() or not self._qr_sid:
            return
        sid = self._qr_sid
        api = self.shell.api

        def work():
            return api.qr_status(sid)

        def done(d):
            if self.mode != "qr" or not self.winfo_exists() or self._qr_sid != sid:
                return
            st = (d or {}).get("status")
            if st == "ok":
                self._qr_stop()
                self.lbl_err.configure(text="扫码成功，正在登录…")
                self.btn.configure(state="disabled", text="登录中…")
                self._on_login_done((d or {}).get("token"), "")
            elif st == "expired":
                self._qr_stop()
                self.lbl_err.configure(text="二维码已过期，请点「刷新二维码」")
                self.btn.configure(state="normal", text="重新登录")
            else:
                self._qr_poll(ticks)

        def fail(e):
            if self.mode == "qr" and self.winfo_exists():
                self._qr_poll(ticks)                        # 网络抖动不中断轮询

        W.run_async(self, work, done, fail)

    def _on_login_done(self, token, user_label):
        """扫码与普通登录共用：落地登录态 + 刷新各页面。"""
        api = self.shell.api
        if token:
            try:
                u = api.login_with_token(token)
            except Exception as e:
                self.lbl_err.configure(text=getattr(e, "message", str(e)))
                self.btn.configure(state="normal", text="登录")
                return
        else:
            u = api.user
        self.ok = True
        try:
            self.shell.app.cfg["last_user"] = user_label
            if hasattr(self.shell.app, "save_cfg"):
                self.shell.app.save_cfg()
        except Exception:
            pass
        self.shell.refresh_status()
        for p in self.shell.pages.values():
            p.loaded = False
        cur = self.shell.pages.get(self.shell.active)
        if cur is not None:
            try:
                cur.refresh()
            except Exception:
                pass
        self._qr_stop()
        self.destroy()

    def _send_code(self):
        email = self.var_email.get().strip()
        if "@" not in email:
            self.lbl_err.configure(text="请先填写邮箱")
            return
        self.btn_send.configure(text="发送中…")
        self.lbl_err.configure(text="")
        api = self.shell.api

        def work():
            return api.send_email_code(email, "login")

        def done(_):
            self.lbl_err.configure(text="验证码已发送到 " + email + "，10 分钟内有效")
            self._countdown(60)

        def fail(e):
            self.btn_send.configure(text="发送验证码")
            self.lbl_err.configure(text=getattr(e, "message", str(e)))

        W.run_async(self, work, done, fail)

    def _countdown(self, left):
        if not self.btn_send.winfo_exists():
            return
        if left <= 0:
            self.btn_send.configure(text="重新发送", fg=T.INK2)
            return
        self.btn_send.configure(text="%ds" % left, fg=T.INK2)
        self.after(1000, lambda: self._countdown(left - 1))

    def _submit(self):
        if self.mode == "qr":
            self._qr_start()
            return
        if self.mode == "email-code":
            user = self.var_email.get().strip()
            secret = self.var_code.get().strip()
            if not user or not secret:
                self.lbl_err.configure(text="请填写邮箱和验证码")
                return
        elif self.mode == "email-password":
            user = self.var_email.get().strip()
            secret = self.var_pass.get()
            if not user or not secret:
                self.lbl_err.configure(text="请填写邮箱和密码")
                return
        else:
            user = self.var_id.get().strip()
            secret = self.var_pass.get()
            if not user or not secret:
                self.lbl_err.configure(text="请填写站内ID 和密码")
                return
        self.btn.configure(state="disabled", text="登录中…")
        self.lbl_err.configure(text="")

        api = self.shell.api
        mode = self.mode

        def work():
            return api.login(user, secret, mode=mode)

        def done(u):
            self._on_login_done("", user)

        def fail(e):
            self.btn.configure(state="normal", text="登录")
            self.lbl_err.configure(text=getattr(e, "message", str(e)))

        W.run_async(self, work, done, fail)

    def destroy(self):
        """关窗必须停轮询，否则 after 回调打已销毁控件。"""
        self._qr_stop()
        tk.Toplevel.destroy(self)

    def show(self):
        self.wait_window()
        return self.ok
