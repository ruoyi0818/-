#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""command_orders.py — 【#78】Windows 客户端的「指挥接收」本地存储。

站点通过 WebSocket 下发 ``command.order``（集火 / 驻守安排 / 预备进攻，可带多块地、
每块地可单独设约定时间）。数据端收到后写进本文件，游戏侧悬浮窗（overlay_app.py）
读同一个文件，把指令直接铺在屏幕上。

选文件而不是 SQLite：指令条数很少（一屏几十条），但要求「数据端写、悬浮窗读」
两个进程并发访问，JSON 原子写最省事也最不容易出错。

    python capture-client\\command_orders.py --list
"""
from __future__ import annotations

import argparse
import json
import os
import tempfile
import time
from typing import Any, Dict, List, Optional

MAX_ORDERS = 60
KIND_LABEL = {
    "focus": "集火",
    "garrison": "驻守安排",
    "preattack": "预备进攻",
    "notice": "通知",
}


def default_path() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "StzbAssistant", "command_orders.json")


def _now() -> float:
    return time.time()


def read_orders(path: Optional[str] = None) -> List[Dict[str, Any]]:
    p = path or default_path()
    try:
        with open(p, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception:
        return []
    items = data.get("orders") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return []
    return [o for o in items if isinstance(o, dict)]


def write_orders(orders: List[Dict[str, Any]], path: Optional[str] = None) -> None:
    p = path or default_path()
    os.makedirs(os.path.dirname(p), exist_ok=True)
    payload = {"updatedAt": _now(), "orders": orders[:MAX_ORDERS]}
    # 原子写：先写临时文件再改名，悬浮窗不会读到半截 JSON
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(p), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
        os.replace(tmp, p)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def normalize_order(data: Dict[str, Any]) -> Dict[str, Any]:
    """把服务端下发的 command.order 规整成悬浮窗好渲染的结构。"""
    d = data or {}
    kind = str(d.get("kind") or "notice")
    points = []
    for i, p in enumerate(d.get("points") or []):
        if not isinstance(p, dict):
            continue
        points.append({
            "seq": p.get("seq") or (i + 1),
            "coord": p.get("coord") or "",
            "x": p.get("xCoord"),
            "y": p.get("yCoord"),
            "meetAt": p.get("meetAt") or "",
            "meetAtSec": p.get("meetAtSec") or "",
            "note": p.get("note") or "",
        })
    return {
        "orderId": d.get("orderId"),
        "kind": kind,
        "kindLabel": KIND_LABEL.get(kind, kind),
        "urgent": bool(d.get("urgent")),
        "title": d.get("title") or "",
        "content": d.get("content") or "",
        "coord": d.get("coord") or "",
        "x": d.get("xCoord"),
        "y": d.get("yCoord"),
        "meetAt": d.get("meetAt") or "",
        "meetAtSec": d.get("meetAtSec") or "",
        "points": points,
        "pointsCount": int(d.get("pointsCount") or len(points)),
        "createdByName": d.get("createdByName") or "",
        "createdAt": d.get("createdAt") or time.strftime("%H:%M:%S"),
        "receivedAt": _now(),
    }


def accept_order(data: Dict[str, Any], path: Optional[str] = None) -> Dict[str, Any]:
    """收到一条指挥指令：写盘并返回该条。同一 orderId 覆盖旧的一条。"""
    order = normalize_order(data)
    orders = read_orders(path)
    oid = order.get("orderId")
    if oid is not None:
        orders = [o for o in orders if o.get("orderId") != oid]
    orders.insert(0, order)
    write_orders(orders, path)
    return order


def remove_order(order_id: Any, path: Optional[str] = None) -> bool:
    orders = read_orders(path)
    rest = [o for o in orders if o.get("orderId") != order_id]
    if len(rest) == len(orders):
        return False
    write_orders(rest, path)
    return True


def clear_orders(path: Optional[str] = None) -> None:
    write_orders([], path)


def describe(order: Dict[str, Any]) -> str:
    """一行摘要，给数据端运行日志用。"""
    o = order or {}
    bits = [o.get("kindLabel") or o.get("kind") or "指令"]
    if o.get("title"):
        bits.append(str(o["title"]))
    if o.get("pointsCount"):
        bits.append("%d 块地" % o["pointsCount"])
    elif o.get("coord"):
        bits.append(str(o["coord"]))
    when = o.get("meetAtSec") or o.get("meetAt") or ""
    if when:
        bits.append("约定 %s" % when)
    if o.get("createdByName"):
        bits.append("来自 %s" % o["createdByName"])
    return " · ".join(str(b) for b in bits)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--file", default=None, help="指令文件路径（默认 %%LOCALAPPDATA%%/StzbAssistant）")
    parser.add_argument("--list", action="store_true", help="列出当前收到的指令")
    parser.add_argument("--clear", action="store_true", help="清空")
    args = parser.parse_args()
    if args.clear:
        clear_orders(args.file)
        print("已清空")
        return
    orders = read_orders(args.file)
    if not orders:
        print("（暂无指令）")
        return
    for o in orders:
        print("- " + describe(o))
        for p in o.get("points") or []:
            print("    #%s %s %s %s" % (p.get("seq"), p.get("coord") or "",
                                       p.get("meetAtSec") or p.get("meetAt") or "",
                                       p.get("note") or ""))


if __name__ == "__main__":
    main()
