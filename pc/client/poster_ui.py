# -*- coding: utf-8 -*-
"""战报海报预览窗口（客户端）。

用 Pillow 画出的长图通过 ImageTk 贴到 Canvas 上预览，
提供「另存为…」「打开所在文件夹」「关闭」三个动作。
"""

import os
import tkinter as tk
from tkinter import filedialog

from PIL import ImageTk

from . import theme as T
from . import poster as P


class PosterPreview(tk.Toplevel):
    """战报海报预览 + 导出。"""

    def __init__(self, parent, report, page=None):
        tk.Toplevel.__init__(self, parent)
        self.report = report
        self.page = page
        self.title("战报分享图")
        self.configure(bg=T.BG)
        self.geometry("640x820")
        self.minsize(420, 560)
        self.transient(parent)

        # 先落一份默认位置，用户想看文件夹时立即可用
        try:
            self.path = P.save(report)
        except Exception:
            self.path = None

        head = tk.Frame(self, bg=T.CARD, highlightthickness=1, highlightbackground=T.LINE)
        head.pack(fill="x")
        inner = tk.Frame(head, bg=T.CARD)
        inner.pack(fill="x", padx=14, pady=10)
        tk.Label(inner, text="战报分享图", bg=T.CARD, fg=T.INK,
                 font=(T.FONT, 12, "bold")).pack(side="left")
        tk.Label(inner, text="竖版长图 · 可直接发群里", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY).pack(side="left", padx=(10, 0))
        tk.Label(inner, text=self.path or "保存失败", bg=T.CARD, fg=T.INK3,
                 font=T.F_TINY, anchor="e").pack(side="right")

        box = tk.Frame(self, bg=T.BG)
        box.pack(fill="both", expand=True, padx=14, pady=12)
        self.canvas = tk.Canvas(box, bg="#eef1f6", highlightthickness=1,
                                highlightbackground=T.LINE)
        self.canvas.pack(fill="both", expand=True)
        self.canvas.bind("<Configure>", lambda e: self._redraw())

        bar = tk.Frame(self, bg=T.BG)
        bar.pack(fill="x", padx=14, pady=(0, 12))
        self._photo = None
        self._img = None
        try:
            self._img = P.render(report)
        except Exception:
            self._img = None

        tk.Button(bar, text="另存为…", width=12, command=self._save_as).pack(side="right")
        tk.Button(bar, text="关闭", width=10, command=self.destroy).pack(side="right", padx=6)
        tk.Button(bar, text="打开所在文件夹", width=16,
                  command=self._open_folder).pack(side="right")

        self._redraw()

    # ---------------- 绘制 ----------------
    def _redraw(self):
        c = self.canvas
        c.delete("all")
        if self._img is None:
            c.create_text(c.winfo_width() // 2, c.winfo_height() // 2,
                          text="海报生成失败", fill="#6b7280")
            return
        cw = c.winfo_width()
        ch = c.winfo_height()
        # 窗口还没完成布局时尺寸是 1，这里给个兜底，保证图一定画得出来
        if cw <= 10:
            cw = 600
        if ch <= 10:
            ch = 700
        w = cw - 16
        h = ch - 16
        ratio = min(w / float(self._img.size[0]), h / float(self._img.size[1]))
        if ratio >= 1:
            ratio = 1.0
        nw = max(1, int(self._img.size[0] * ratio))
        nh = max(1, int(self._img.size[1] * ratio))
        small = self._img.resize((nw, nh))
        self._photo = ImageTk.PhotoImage(small)
        c.create_image(cw // 2, ch // 2, image=self._photo, anchor="center")

    # ---------------- 动作 ----------------
    def _save_as(self):
        try:
            init = self.path or os.path.join(os.path.expanduser("~"), "Pictures",
                                              P.default_name(self.report))
            out = filedialog.asksaveasfilename(
                parent=self, title="保存战报分享图",
                initialfile=os.path.basename(init),
                defaultextension=".png",
                filetypes=[("PNG 图片", "*.png"), ("所有文件", "*.*")])
            if not out:
                return
            img = self._img if self._img is not None else P.render(self.report)
            img.save(out, "PNG")
            self.path = out
            self.toast_ok("已保存：%s" % out)
        except Exception as e:
            self.toast_err("保存失败：%s" % e)

    def _open_folder(self):
        if not self.path:
            self.toast_err("还没有生成文件")
            return
        try:
            os.startfile(os.path.dirname(self.path))
        except Exception as e:
            self.toast_err("打开失败：%s" % e)

    # ---------------- 提示 ----------------
    def toast_ok(self, text):
        if self.page is not None:
            try:
                self.page.toast(text, "ok")
                return
            except Exception:
                pass
        tk.Label(self, text=text, bg=T.BG, fg=T.POS, font=T.F_SMALL).pack()

    def toast_err(self, text):
        if self.page is not None:
            try:
                self.page.toast(text, "err")
                return
            except Exception:
                pass
        tk.Label(self, text=text, bg=T.BG, fg=T.WARN, font=T.F_SMALL).pack()
