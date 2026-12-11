# -*- coding: utf-8 -*-
"""entry_prefs.py — 数据端自定义入口（本机持久化）。

存储：app.cfg["entry_hidden"] = [page_key,...]；app.cfg["entry_picked"] = True
锁定 run（运行台）：它是数据端的核心，隐藏后无法抓数据。
"""
import tkinter as tk

LOCK = ("run",)

# 数据端全局默认勾选（与其它端一致：首启弹一次）
PAGES = (
    ("run", "运行台"),
    ("site", "站点与更新"),
    ("local", "本地数据"),
    ("screen", "识别与窗口"),
    ("channel", "联合指挥"),
    ("teams", "队伍查询"),
)


def hidden_of(cfg):
    try:
        v = (cfg or {}).get("entry_hidden") or []
        return set(v) if isinstance(v, (list, tuple, set)) else set()
    except Exception:
        return set()


def is_hidden(cfg, key):
    return bool(key and key not in LOCK and key in hidden_of(cfg))


def save(cfg, hidden_keys):
    cfg["entry_hidden"] = sorted(set(hidden_keys or []))
    cfg["entry_picked"] = True
    # 立即落盘，避免退出前首启标记丢失导致每次都弹
    try:
        from client_app import save_config
        save_config(cfg)
    except Exception:
        try:
            from .client_app import save_config
            save_config(cfg)
        except Exception:
            pass


def should_prompt(cfg):
    return not bool((cfg or {}).get("entry_picked"))


class EntryDialog(tk.Toplevel):
    def __init__(self, master, cfg, first=False):
        tk.Toplevel.__init__(self, master)
        self.cfg = cfg
        self.title("自定义功能入口")
        self.configure(bg="#ffffff")
        self.resizable(False, False)
        self.transient(master)
        self.grab_set()
        self.changed = False
        pad = tk.Frame(self, bg="#ffffff")
        pad.pack(fill="both", expand=True, padx=20, pady=16)
        tk.Label(pad, text="选择你要用的功能", bg="#ffffff", fg="#0f1c17",
                 font=("Microsoft YaHei UI", 12, "bold")).pack(anchor="w")
        tk.Label(pad, text="取消勾选的入口不在左侧显示；运行台始终保留。可在「站点与更新 → 自定义入口」重新调整。",
                 bg="#ffffff", fg="#5f7a70", font=("Microsoft YaHei UI", 9),
                 wraplength=360, justify="left").pack(anchor="w", pady=(4, 10))
        hidden = hidden_of(cfg)
        self.vars = {}
        for key, label in PAGES:
            if key in LOCK:
                continue
            v = tk.BooleanVar(value=(key not in hidden))
            self.vars[key] = v
            tk.Checkbutton(pad, text=label, variable=v, anchor="w", bg="#ffffff",
                           font=("Microsoft YaHei UI", 9)).pack(fill="x", pady=2)
        row = tk.Frame(pad, bg="#ffffff")
        row.pack(fill="x", pady=(12, 0))
        tk.Button(row, text="取消", command=self.destroy).pack(side="right")
        tk.Button(row, text="保存", bg="#5fbf95", fg="#06251a", relief="flat",
                  command=self._save).pack(side="right", padx=(0, 8))

    def _save(self):
        off = [k for k, v in self.vars.items() if not v.get()]
        save(self.cfg, off)
        self.changed = True
        self.destroy()

    def show(self):
        self.wait_window()
        return self.changed
