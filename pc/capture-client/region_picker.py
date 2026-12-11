# -*- coding: utf-8 -*-
"""全屏框选识别区域
=================
由数据端 /api/screen/pick-region 拉起：桌面盖一层半透明遮罩，拖动鼠标画出
识别区域，结果写到 --out 指定的 JSON 文件。Esc / 右键 / 超时都按取消处理。

坐标是虚拟桌面物理像素，多屏（含负坐标副屏）也能框。
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import sys
import tkinter as tk
from pathlib import Path
from typing import Any, Dict, Optional


def _dpi_aware() -> None:
    try:
        ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        return
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
        return
    except Exception:
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass


def _virtual_screen() -> tuple:
    user32 = ctypes.windll.user32
    left = int(user32.GetSystemMetrics(76))   # SM_XVIRTUALSCREEN
    top = int(user32.GetSystemMetrics(77))    # SM_YVIRTUALSCREEN
    width = int(user32.GetSystemMetrics(78))  # SM_CXVIRTUALSCREEN
    height = int(user32.GetSystemMetrics(79))  # SM_CYVIRTUALSCREEN
    return left, top, width, height


def _write(path: str, data: Dict[str, Any]) -> None:
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, target)


def pick(out_path: str, timeout: int = 120) -> Dict[str, Any]:
    _dpi_aware()
    left, top, width, height = _virtual_screen()
    result: Dict[str, Any] = {"ok": False, "cancel": True}

    try:
        root = tk.Tk()
    except Exception as exc:
        return {"ok": False, "cancel": True, "error": "无法创建框选窗口：%s" % exc}

    root.overrideredirect(True)
    root.attributes("-topmost", True)
    root.attributes("-alpha", 0.30)
    root.configure(bg="#04110b")
    if width <= 0 or height <= 0:
        width, height = root.winfo_screenwidth(), root.winfo_screenheight()
        left = top = 0
    root.geometry("%dx%d%+d%+d" % (width, height, left, top))

    canvas = tk.Canvas(root, bg="#04110b", highlightthickness=0, cursor="crosshair")
    canvas.pack(fill="both", expand=True)

    hint = canvas.create_text(
        width // 2, 46, text="拖动鼠标框选识别区域   ·   Esc / 右键取消",
        fill="#eafff5", font=("Microsoft YaHei", 16, "bold"))
    canvas.create_rectangle(
        width // 2 - 290, 18, width // 2 + 290, 74,
        outline="#5eead4", width=1)

    state: Dict[str, Any] = {"start": None, "rect": None, "label": None, "size": None}
    finished = {"done": False}

    def finish(data: Dict[str, Any]) -> None:
        if finished["done"]:
            return
        finished["done"] = True
        result.clear()
        result.update(data)
        try:
            root.destroy()
        except Exception:
            pass

    def cancel(_event=None) -> None:
        finish({"ok": False, "cancel": True})

    def on_press(event) -> None:
        state["start"] = (event.x, event.y)
        state["rect"] = canvas.create_rectangle(
            event.x, event.y, event.x, event.y,
            outline="#5eead4", width=2)
        if state["label"] is not None:
            canvas.delete(state["label"])
        state["label"] = canvas.create_text(
            event.x + 8, event.y + 14, anchor="nw", text="",
            fill="#eafff5", font=("Microsoft YaHei", 11, "bold"))

    def on_drag(event) -> None:
        if not state["start"] or not state["rect"]:
            return
        x0, y0 = state["start"]
        canvas.coords(state["rect"], x0, y0, event.x, event.y)
        w, h = abs(event.x - x0), abs(event.y - y0)
        if state["label"] is not None:
            canvas.coords(state["label"], min(x0, event.x) + 8, min(y0, event.y) + 14)
            canvas.itemconfigure(state["label"], text="%d × %d" % (w, h))

    def on_release(event) -> None:
        if not state["start"]:
            return
        x0, y0 = state["start"]
        x1, y1 = event.x, event.y
        box = (min(x0, x1), min(y0, y1), abs(x1 - x0), abs(y1 - y0))
        if box[2] < 20 or box[3] < 20:
            if state["rect"]:
                canvas.delete(state["rect"])
                state["rect"] = None
            if state["label"] is not None:
                canvas.delete(state["label"])
                state["label"] = None
            state["start"] = None
            canvas.itemconfigure(hint, text="区域太小，请重新拖动框选   ·   Esc / 右键取消")
            return
        origin_x = root.winfo_rootx()
        origin_y = root.winfo_rooty()
        region = [int(origin_x + box[0]), int(origin_y + box[1]), int(box[2]), int(box[3])]
        finish({"ok": True, "region": region})

    canvas.bind("<ButtonPress-1>", on_press)
    canvas.bind("<B1-Motion>", on_drag)
    canvas.bind("<ButtonRelease-1>", on_release)
    root.bind("<Escape>", cancel)
    root.bind("<Button-3>", cancel)
    root.after(max(1, int(timeout)) * 1000, cancel)

    try:
        root.update_idletasks()
        root.focus_force()
        try:
            root.grab_set()
        except Exception:
            pass
        root.mainloop()
    except Exception as exc:
        result = {"ok": False, "cancel": True, "error": "框选窗口异常：%s" % exc}
    finally:
        try:
            root.destroy()
        except Exception:
            pass

    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="框选屏幕识别区域")
    parser.add_argument("--out", required=True, help="结果 JSON 输出路径")
    parser.add_argument("--timeout", type=int, default=120, help="超时秒数")
    args = parser.parse_args()
    try:
        data = pick(args.out, args.timeout)
    except Exception as exc:
        data = {"ok": False, "cancel": True, "error": "框选失败：%s" % exc}
    try:
        _write(args.out, data)
    except Exception:
        sys.exit(1)
    sys.exit(0)


if __name__ == "__main__":
    main()
