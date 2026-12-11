# -*- coding: utf-8 -*-
"""增值功能中心（对齐安卓端 valueAdded / 网页端 /value-added）。

与服务端 /api/platform/v1/plus 同一套接口，8 个页签：
  1 战报批量解析   POST /v1/plus/reports/batch
  2 汇总对比       GET  /v1/plus/reports/summary
  3 模拟任务队列   GET  /v1/plus/sim/jobs
  4 赛季战绩报表   GET  /v1/plus/season/report
  5 多盟总控       GET  /v1/plus/console/alliances
  6 共享队伍库     GET  /v1/plus/teams/shared
  7 指挥扩展       GET  /v1/plus/cmd/board
  8 个人数据导出   GET  /v1/plus/me/export/preview

返回结构各页签不同，统一以 JSON 原文展示，保证接口能力与安卓端一致；
常用写操作提供按钮，输入区按页签切换。
"""

import json
import tkinter as tk
from tkinter import ttk

from .. import theme as T
from .. import widgets as W

VA = "/v1/plus"

_TABS = [
    ("reports", "战报批量解析"),
    ("compare", "汇总对比"),
    ("sim", "模拟任务队列"),
    ("season", "赛季战绩报表"),
    ("console", "多盟总控"),
    ("teams", "共享队伍库"),
    ("command", "指挥扩展"),
    ("me", "个人数据导出"),
]

# 页签 -> (方法, 路径, 输入提示, 是否需要输入体)
_API = {
    "reports": ("POST", VA + "/reports/batch", "粘贴战报文本或 JSON 数组（每行一条）", True),
    "compare": ("GET", VA + "/reports/summary", "", False),
    "sim": ("GET", VA + "/sim/jobs", "新建任务时填入任务参数 JSON", True),
    "season": ("GET", VA + "/season/report", "可选：赛季ID（留空取当前）", True),
    "console": ("GET", VA + "/console/alliances", "", False),
    "teams": ("GET", VA + "/teams/shared", "导入模拟器时填入队伍 JSON", True),
    "command": ("GET", VA + "/cmd/board", "", False),
    "me": ("GET", VA + "/me/export/preview", "", False),
}


class ValueAddedPage(W.Page):
    title = "增值中心"
    subtitle = "批量解析 / 汇总对比 / 模拟队列 / 赛季报表 / 多盟总控 / 共享队伍 / 指挥扩展 / 数据导出"

    def build(self):
        wrap = tk.Frame(self, bg=T.BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=(14, 14))

        head = tk.Frame(wrap, bg=T.BG)
        head.pack(fill="x")
        W.section(head, "增值功能中心", "与网页端 /value-added、安卓端增值中心同一套服务端接口")
        self.lbl_foot = tk.Label(head, text="", bg=T.BG, fg=T.INK3,
                                 font=T.F_TINY, anchor="w")
        self.lbl_foot.pack(fill="x", pady=(4, 8))

        nb = ttk.Notebook(wrap)
        nb.pack(fill="both", expand=True)
        self.nb = nb
        self.panes = {}
        for key, label in _TABS:
            p = tk.Frame(nb, bg=T.CARD)
            nb.add(p, text=label)
            self.panes[key] = self._make_pane(p, key)

    def _make_pane(self, parent, key):
        method, path, hint, need_input = _API[key]
        top = tk.Frame(parent, bg=T.CARD)
        top.pack(fill="x", padx=12, pady=(10, 6))
        tk.Label(top, text="%s  %s" % (method, path), bg=T.CARD,
                 fg=T.BRAND_D, font=T.F_MONO, anchor="w").pack(side="left")
        W.primary_button(top, "加载" if not need_input else "执行",
                         lambda k=key: self._run(k)).pack(side="right")
        if key == "season":
            W.btn(top, "生成报表", self._season_generate).pack(
                side="right", padx=(0, 8))
        if key == "me":
            W.btn(top, "导出 JSON", self._export_json).pack(
                side="right", padx=(0, 8))
        if key == "sim":
            W.btn(top, "新建任务", self._sim_new).pack(side="right", padx=(0, 8))
        if key == "teams":
            W.btn(top, "导入模拟器", self._team_import).pack(
                side="right", padx=(0, 8))

        inp = None
        if need_input:
            tk.Label(parent, text=hint, bg=T.CARD, fg=T.INK3,
                     font=T.F_TINY, anchor="w").pack(fill="x", padx=12)
            inp = tk.Text(parent, height=5, wrap="word", font=T.F_MONO,
                          bd=1, relief="solid", bg="#fbfcfb",
                          highlightthickness=0, padx=8, pady=6)
            inp.pack(fill="x", padx=12, pady=(2, 8))

        out = tk.Text(parent, wrap="none", font=T.F_MONO, bd=1,
                      relief="solid", bg="#fbfcfb", highlightthickness=0,
                      padx=8, pady=6)
        out.pack(fill="both", expand=True, padx=12, pady=(0, 12))
        out.insert("1.0", "点右上角按钮加载数据…")
        out.configure(state="disabled")
        return {"input": inp, "output": out}

    def on_show(self):
        pass

    def _set_out(self, key, text):
        out = self.panes[key]["output"]
        out.configure(state="normal")
        out.delete("1.0", "end")
        out.insert("1.0", text)
        out.configure(state="disabled")

    def _run(self, key):
        if not self.api.logged_in:
            self.toast("未登录：请先登录", "err")
            return
        method, path, _hint, need_input = _API[key]
        api = self.api
        body = None
        params = {}
        if need_input:
            inp = self.panes[key]["input"]
            raw = (inp.get("1.0", "end") or "").strip() if inp else ""
            if key == "reports":
                if not raw:
                    self.toast("请粘贴战报内容", "err")
                    return
                try:
                    body = {"reports": json.loads(raw)}
                except Exception:
                    body = {"text": raw}
            elif key == "season" and raw:
                params["seasonId"] = raw

        self.busy(True)
        self.lbl_foot.configure(text="请求中：%s %s" % (method, path), fg=T.INK3)

        def work():
            if method == "POST":
                return api.post(path, body or {})
            return api.get_platform(path, **params)

        def done(d):
            self.busy(False)
            txt = json.dumps(d, ensure_ascii=False, indent=2) if d is not None else "（空响应）"
            self._set_out(key, txt)
            self.lbl_foot.configure(text="完成：%s %s" % (method, path), fg=T.BRAND_D)

        def fail(e):
            self.busy(False)
            self._set_out(key, "请求失败：%s" % getattr(e, "message", str(e)))
            self.lbl_foot.configure(
                text="失败：%s" % getattr(e, "message", str(e)), fg=T.WARN)

        W.run_async(self, work, done, fail)

    # ------------- 常用写操作 -------------
    def _season_generate(self):
        api = self.api
        self.busy(True)

        def work():
            return api.post(VA + "/season/report/generate", {})

        def done(d):
            self.busy(False)
            self.toast("赛季报表已生成")
            self._set_out("season", json.dumps(d, ensure_ascii=False, indent=2))

        def fail(e):
            self.busy(False)
            self.toast("生成失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _sim_new(self):
        api = self.api
        raw = (self.panes["sim"]["input"].get("1.0", "end")
               if self.panes["sim"]["input"] else "")
        raw = (raw or "").strip()
        if not raw:
            self.toast("请先在模拟页签输入任务参数 JSON", "err")
            return
        try:
            body = json.loads(raw)
        except Exception:
            self.toast("输入不是合法 JSON", "err")
            return

        def work():
            return api.post(VA + "/sim/jobs", body)

        def done(d):
            self.toast("任务已创建")
            self._set_out("sim", json.dumps(d, ensure_ascii=False, indent=2))

        def fail(e):
            self.toast("创建失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _team_import(self):
        api = self.api
        raw = (self.panes["teams"]["input"].get("1.0", "end")
               if self.panes["teams"]["input"] else "")
        raw = (raw or "").strip()
        if not raw:
            self.toast("请先在共享队伍库页签输入队伍 JSON", "err")
            return
        try:
            body = json.loads(raw)
        except Exception:
            self.toast("输入不是合法 JSON", "err")
            return

        def work():
            return api.post(VA + "/import-sim", body)

        def done(d):
            self.toast("已导入模拟器")
            self._set_out("teams", json.dumps(d, ensure_ascii=False, indent=2))

        def fail(e):
            self.toast("导入失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)

    def _export_json(self):
        """个人数据导出：服务端返回 JSON 后落到本地文件。"""
        from tkinter import filedialog
        api = self.api
        path = filedialog.asksaveasfilename(
            parent=self.winfo_toplevel(),
            title="导出个人数据",
            defaultextension=".json",
            filetypes=[("JSON 文件", "*.json"), ("全部文件", "*.*")])
        if not path:
            return
        self.busy(True)

        def work():
            d = api.get_platform(VA + "/me/export", format="json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False, indent=2)
            return path

        def done(p):
            self.busy(False)
            self.toast("已导出：%s" % p)

        def fail(e):
            self.busy(False)
            self.toast("导出失败：%s" % getattr(e, "message", str(e)), "err")

        W.run_async(self, work, done, fail)
