# -*- coding: utf-8 -*-
"""entry_prefs.py — Windows 客户端自定义入口偏好（本机持久化）。

与服务端权限裁剪叠加：这里只负责「本机勾选隐藏」，权限不足的入口仍由
shell.Sidebar.is_allowed 按 /client/features 的 allowedEntries 过滤。

存储：app.cfg["entry_hidden"] = [nav_key, ...]（随 session/config 一起落盘）
首次运行：cfg 里没有 entry_picked 标记时，主窗口起来后弹一次选择框。
"""
import tkinter as tk
from tkinter import ttk

# 永远保留，避免把自己锁在门外（没有主页/设置/服务环境就没法恢复）
LOCK = ("home", "landing", "settings", "service")


def hidden_of(cfg):
    try:
        v = cfg.get("entry_hidden") or []
        return set(v) if isinstance(v, (list, tuple, set)) else set()
    except Exception:
        return set()


def is_hidden(cfg, key):
    if not key or key in LOCK:
        return False
    return key in hidden_of(cfg)


def save(cfg, app, hidden_keys):
    cfg["entry_hidden"] = sorted(set(hidden_keys or []))
    cfg["entry_picked"] = True
    try:
        if app and hasattr(app, "save_cfg"):
            app.save_cfg()
    except Exception:
        pass


def should_prompt(cfg):
    return not bool(cfg.get("entry_picked"))


class EntryDialog(tk.Toplevel):
    """勾选要显示的入口；首次进入与设置页共用。"""

    def __init__(self, parent, app, nav, groups, first=False):
        tk.Toplevel.__init__(self, parent)
        self.app = app
        self.nav = {k: (lab, icon) for k, lab, icon in nav}
        self.title("自定义功能入口")
        self.configure(bg="#ffffff")
        self.resizable(False, False)
        self.transient(parent.winfo_toplevel())
        self.grab_set()
        self.first = first
        self.changed = False

        # 候选项：排除锁定项与分组标题
        self.keys = []
        for _, keys in groups:
            for k in keys:
                if k not in LOCK and k in self.nav and k not in self.keys:
                    self.keys.append(k)

        pad = tk.Frame(self, bg="#ffffff")
        pad.pack(fill="both", expand=True, padx=22, pady=18)
        tk.Label(pad, text="选择你要用的功能入口", bg="#ffffff", fg="#0f1c17",
                 font=("Microsoft YaHei UI", 13, "bold")).pack(anchor="w")
        tk.Label(pad, text="取消勾选的入口不再显示在左侧导航；主页、设置、服务环境始终保留。",
                 bg="#ffffff", fg="#5f7a70", font=("Microsoft YaHei UI", 9),
                 wraplength=420, justify="left").pack(anchor="w", pady=(4, 10))

        hidden = hidden_of(app.cfg)
        self.vars = {}
        grid = tk.Frame(pad, bg="#ffffff")
        grid.pack(fill="both")
        cols = 3
        for i, k in enumerate(self.keys):
            lab = self.nav.get(k, (k, ""))[0]
            v = tk.BooleanVar(value=(k not in hidden))
            self.vars[k] = v
            cb = tk.Checkbutton(grid, text=lab, variable=v, anchor="w", bg="#ffffff",
                                font=("Microsoft YaHei UI", 9), activebackground="#ffffff")
            cb.grid(row=i // cols, column=i % cols, sticky="w", padx=(0, 14), pady=2)

        row = tk.Frame(pad, bg="#ffffff")
        row.pack(fill="x", pady=(14, 0))
        tk.Button(row, text="全选", relief="flat", bg="#f1f5f3",
                  command=self._all).pack(side="left")
        tk.Button(row, text="取消", relief="flat", command=self.destroy).pack(side="right")
        tk.Button(row, text="保存", relief="flat", bg="#5fbf95", fg="#06251a",
                  command=self._save).pack(side="right", padx=(0, 8))
        self._center()

    def _center(self):
        self.update_idletasks()
        w, h = self.winfo_width(), self.winfo_height()
        p = self.master
        x = p.winfo_rootx() + (p.winfo_width() - w) // 2
        y = p.winfo_rooty() + (p.winfo_height() - h) // 3
        self.geometry("+%d+%d" % (max(0, x), max(0, y)))

    def _all(self):
        for v in self.vars.values():
            v.set(True)

    def _save(self):
        off = [k for k, v in self.vars.items() if not v.get()]
        save(self.app.cfg, self.app, off)
        self.changed = True
        self.destroy()

    def show(self):
        self.wait_window()
        return self.changed
