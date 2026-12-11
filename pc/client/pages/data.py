# -*- coding: utf-8 -*-
"""数据管理：数据库概况、数据量统计、下载资源、目录入口。"""

import os
import tkinter as tk

from .. import theme as T
from .. import widgets as W


class DataPage(W.Page):
    title = "数据管理"
    subtitle = "本机数据库与采集数据概况"

    def build(self):
        outer = tk.Frame(self, bg=T.BG)
        outer.pack(fill="both", expand=True, padx=16, pady=(12, 14))

        stats = tk.Frame(outer, bg=T.BG)
        stats.pack(fill="x")
        self.c_size = W.StatCard(stats, "数据库体积", "—", "")
        self.c_battle = W.StatCard(stats, "战报条数", "—", "条", T.GOLD)
        self.c_team = W.StatCard(stats, "队伍档案", "—", "支", T.CYAN)
        self.c_member = W.StatCard(stats, "成员记录", "—", "条")
        for i, c in enumerate((self.c_size, self.c_battle, self.c_team, self.c_member)):
            c.pack(side="left", fill="x", expand=True,
                   padx=(0, 10) if i < 3 else 0)

        body = tk.Frame(outer, bg=T.BG)
        body.pack(fill="both", expand=True, pady=(10, 0))

        left = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                        highlightbackground=T.LINE)
        left.pack(side="left", fill="both", expand=True)
        W.section(left, "下载资源", "站点公开的补丁与工具")
        self.tbl_dl = W.DataTable(left, [
            ("name", "资源名称", 170, "w"),
            ("desc", "说明", 330, "w"),
            ("_link", "下载地址", 240, "w"),
        ], height=10, on_double=self._open_dl)
        self.tbl_dl.pack(fill="both", expand=True, padx=14, pady=(0, 8))
        W.flat_button(left, "在浏览器中打开发布页 →",
                      lambda: self.app.open_web("/index.html#downloads")).pack(
            anchor="e", padx=14, pady=(0, 12))

        right = tk.Frame(body, bg=T.CARD, highlightthickness=1,
                         highlightbackground=T.LINE, width=340)
        right.pack(side="left", fill="both", padx=(12, 0))
        right.pack_propagate(False)
        W.section(right, "本机数据目录", "")

        self.path_box = tk.Frame(right, bg=T.CARD)
        self.path_box.pack(fill="both", expand=True, padx=14, pady=(0, 12))

        self._rows = []

    def on_show(self):
        if not self.loaded:
            self.refresh()

    def refresh(self):
        self.busy(True)
        api = self.api
        root = getattr(self.host, "root_dir", "")

        def work():
            out = {"dl": {}, "sizes": {}, "counts": {}, "files": []}
            try:
                out["dl"] = api.downloads()
            except Exception:
                pass
            # 直接量数据库文件，比问接口快
            try:
                import sqlite3
                dbp = os.path.join(root, "server", "data.sqlite")
                if os.path.exists(dbp):
                    out["sizes"]["db"] = os.path.getsize(dbp)
                    con = sqlite3.connect(dbp)
                    try:
                        for tbl in ("battle_report_other", "battle_report",
                                    "team_user", "alliance_members",
                                    "battle_city", "player_info", "role"):
                            try:
                                n = con.execute("SELECT COUNT(*) FROM %s" % tbl).fetchone()[0]
                                out["counts"][tbl] = n
                            except Exception:
                                pass
                    finally:
                        con.close()
            except Exception:
                pass
            for d in ("server/data.sqlite", "server/uploads", "_cache"):
                p = os.path.join(root, *d.split("/"))
                if os.path.exists(p):
                    out["files"].append((p, self._du(p)))
            return out

        def done(out):
            self.busy(False)
            self.loaded = True
            self._fill(out)

        def fail(e):
            self.busy(False)
            self.toast("加载失败：%s" % getattr(e, "message", e), "err")

        W.run_async(self, work, done, fail)

    @staticmethod
    def _du(path):
        try:
            if os.path.isfile(path):
                return os.path.getsize(path)
            total = 0
            for r, _ds, fs in os.walk(path):
                for f in fs:
                    try:
                        total += os.path.getsize(os.path.join(r, f))
                    except Exception:
                        pass
            return total
        except Exception:
            return 0

    @staticmethod
    def _human(n):
        n = float(n or 0)
        for unit in ("B", "KB", "MB", "GB"):
            if n < 1024 or unit == "GB":
                return "%.1f %s" % (n, unit) if unit != "B" else "%d B" % n
            n /= 1024.0
        return "%.1f GB" % n

    def _fill(self, out):
        sizes = out.get("sizes") or {}
        counts = out.get("counts") or {}
        self.c_size.set(self._human(sizes.get("db")), "")
        self.c_battle.set("{:,}".format((counts.get("battle_report_other") or 0)
                                        + (counts.get("battle_report") or 0)), "条")
        self.c_team.set("{:,}".format(counts.get("team_user") or 0), "支")
        self.c_member.set("{:,}".format(counts.get("alliance_members") or 0), "条")

        # 下载资源
        dl = out.get("dl") or {}
        items = dl.get("items") if isinstance(dl, dict) else dl
        rows = []
        for it in items or []:
            if not isinstance(it, dict):
                continue
            url = it.get("url") or it.get("link") or ""
            rows.append({
                "name": it.get("name") or it.get("title") or "—",
                "desc": it.get("desc") or it.get("description") or "",
                "_link": url or "未设置（由站长在设置中填写）",
                "_url": url,
            })
        self._rows = rows
        self.tbl_dl.set_rows(rows)

        # 目录
        for c in self.path_box.winfo_children():
            c.destroy()
        tk.Label(self.path_box, text=getattr(self.host, "root_dir", ""), bg=T.CARD,
                 fg=T.INK2, font=T.F_TINY, wraplength=300, justify="left",
                 anchor="w").pack(fill="x", pady=(0, 8))

        for path, size in out.get("files") or []:
            row = tk.Frame(self.path_box, bg=T.CARD)
            row.pack(fill="x", pady=2)
            name = os.path.basename(path)
            tk.Label(row, text=name, bg=T.CARD, fg=T.INK, font=T.F_SMALL,
                     anchor="w").pack(side="left")
            tk.Label(row, text=self._human(size), bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY).pack(side="right")

        # 明细项
        detail = [
            ("野战战报", counts.get("battle_report_other") or 0),
            ("城池战报", counts.get("battle_report") or 0),
            ("队伍快照", counts.get("team_user") or 0),
            ("成员名单", counts.get("alliance_members") or 0),
            ("攻城记录", counts.get("battle_city") or 0),
            ("角色资料", counts.get("role") or 0),
        ]
        W.divider(self.path_box, pady=10)
        for k, v in detail:
            row = tk.Frame(self.path_box, bg=T.CARD)
            row.pack(fill="x", pady=1)
            tk.Label(row, text=k, bg=T.CARD, fg=T.INK2, font=T.F_TINY,
                     anchor="w").pack(side="left")
            tk.Label(row, text="{:,}".format(v), bg=T.CARD, fg=T.INK,
                     font=T.F_SMALL).pack(side="right")

        btns = tk.Frame(self.path_box, bg=T.CARD)
        btns.pack(fill="x", pady=(12, 0))
        W.flat_button(btns, "打开数据目录",
                      self.host.open_data_dir).pack(side="left")
        W.flat_button(btns, "备份数据库", self._backup).pack(side="left", padx=(8, 0))

    def _open_dl(self, row):
        url = row.get("_url") if row else ""
        if url:
            import webbrowser
            if url.startswith("/"):
                url = self._site_base().rstrip("/") + url
            webbrowser.open(url)
        else:
            self.toast("该资源没有直接下载地址", "info")

    def _site_base(self):
        """站点基址：公网站点用配置地址，否则本机端口。"""
        try:
            from .. import site as S
            raw = (self.host.cfg.get("site_url") or "").strip()
            if raw:
                return S.normalize_site(raw)
        except Exception:
            pass
        return "http://127.0.0.1:%d" % (self.host.cfg.get("port", 3000))

    def _backup(self):
        import shutil
        import datetime
        root = getattr(self.host, "root_dir", "")
        src = os.path.join(root, "server", "data.sqlite")
        if not os.path.exists(src):
            self.toast("找不到数据库文件", "err")
            return
        stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
        dst = os.path.join(root, "server", "data_%s.bak.sqlite" % stamp)
        try:
            shutil.copy2(src, dst)
            self.toast("已备份：%s" % os.path.basename(dst), "ok")
            self.refresh()
        except Exception as e:
            self.toast("备份失败：%s" % e, "err")
