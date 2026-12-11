# -*- coding: utf-8 -*-
"""
数据端窗口壳（独立进程，pywebview / WebView2）
================================================
只做一件事：把本机 http://127.0.0.1:<port>/ 用 Windows 原生窗口显示出来。

为什么要单独一个进程：
  pywebview 的 WebView2 初始化失败时不会抛异常，只会「窗口不出现」然后
  start() 直接返回。放在主进程里试错，用户看到的就是「点了没反应」。
  拆成子进程后，父进程可以盯着它：N 秒内没把页面加载起来就直接退 3，
  父进程拿到 3 立刻改用系统自带的 Chromium 内核浏览器开应用窗口。

退出码：
  0  用户正常关窗
  2  环境不支持（没有 pywebview / 没有 WebView2 运行时）
  3  窗口起了但页面没加载成功（超时）
"""
from __future__ import annotations

import argparse
import os
import sys
import threading
import time

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--title", default="联合指挥系统 · 数据端")
    ap.add_argument("--timeout", type=float, default=12.0)
    ap.add_argument("--debug", action="store_true")
    args = ap.parse_args()

    try:
        import webview  # type: ignore
    except Exception:
        return 2

    state = {"loaded": False}

    def _on_loaded(*_a, **_k) -> None:
        state["loaded"] = True

    def _watchdog(win) -> None:
        deadline = time.time() + max(4.0, args.timeout)
        while time.time() < deadline:
            if state["loaded"]:
                return
            time.sleep(0.25)
        # 页面 N 秒都没加载出来，判定这个壳不可用
        try:
            win.destroy()
        except Exception:
            pass
        os._exit(3)

    try:
        win = webview.create_window(
            args.title, args.url,
            width=1360, height=900, min_size=(1024, 680),
            background_color="#f3faf6",
            text_select=True,
        )
        try:
            win.events.loaded += _on_loaded
        except Exception:
            state["loaded"] = True  # 老版本没有事件，退化成「不做超时判定」
        threading.Thread(target=_watchdog, args=(win,), daemon=True).start()
        webview.start(gui="edgechromium", debug=args.debug,
                      private_mode=False,
                      storage_path=os.path.join(BASE_DIR, ".webview"))
        # 【2026-11-19 修】WebView2 起不来时 pywebview 是「静默返回」：
        # 不抛异常、窗口也没出现，start() 直接 return。以前这里返回 0，
        # 父进程以为窗口开好了，结果用户桌面什么都没有（打不开就是这个原因）。
        # 现在只要页面没真正加载过，一律退 3，让父进程改用浏览器应用窗口。
        return 0 if state["loaded"] else 3
    except Exception:
        return 2


if __name__ == "__main__":
    sys.exit(main())
