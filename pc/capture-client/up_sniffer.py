# -*- coding: utf-8 -*-
"""上行数据获取探针（客户端 -> 服务器）：实时解析 + 落盘，供测试用。

为什么单独一个：正式数据端 GameSniffer 现在也支持上行了（on_up_frame），
但这个脚本不依赖它的网卡选择、也不会被下行帧淹没，点地/视口/图层这些
上行请求一条一条打在屏幕上，方便现场对着游戏动作核对。

用法（在 capture-client 目录下，用打包环境自带的 Python）：

    ..\\_build_capture_20261119e_191944\\app\\runtime\\python.exe -u up_sniffer.py
    ..\\...\\python.exe -u up_sniffer.py --seconds 120
    ..\\...\\python.exe -u up_sniffer.py --all            # 连心跳一起打
    ..\\...\\python.exe -u up_sniffer.py --hex            # 额外打印原始 hex
    ..\\...\\python.exe -u up_sniffer.py --cmd 21         # 只看某一类子命令

落盘：capture-client/raw-frames/up-YYYYmmdd-HHMMSS.jsonl
每行：{"t","ts","cmd","len","key","text","click":[x,y],"src","hex"}
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import threading
import time
import zlib
from typing import Any, Dict, List, Tuple

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import game_proto as G  # noqa: E402

# 心跳：量最大、无业务含义，默认折叠成计数
HEARTBEAT = 90009

_names = {
    # 地图浏览
    21: "点地块",
    262: "图层号",
    725: "区域势力",
    5025: "视口矩形",
    # 格子详情（点地后紧跟着的一串，2026-11-22 实测）
    4330: "查格子详情",
    4329: "查格子队伍",
    4159: "空请求",
    6219: "空请求",
    1677: "选部队",
    6: "出征/行军请求",
    62: "查部队",
    91: "查战报详情",
    10: "查战报列表",
    885: "UI埋点",
    7041: "空请求C",
    6318: "查排行/榜单",
    6316: "榜单数据",
    3811: "区域势力B",
    3808: "区域参数",
    5207: "坐标跳转",
    724: "区域势力C",
    # 保活/上报
    90009: "心跳",
    90006: "时间戳",
    24: "帧率上报",
    694: "空请求A",
    671: "空请求B",
    3400: "区服信息",
}


def march_text(m: Dict[str, Any]) -> str:
    """把出征解析结果说成一句人话。

    实测：出发城 (505,156) 第 4 队 -> 目标 (502,156)
    部队 ID 里能拆出「出发城 + 槽位」，但这是推断出来的编码，解不出就老实说不知道。
    """
    dst = "(%d,%d)" % (m["tx"], m["ty"])
    if m.get("cx") is None:
        return "<== 出征 -> %s（部队 %s，出发地未解出）" % (dst, m.get("unit"))
    return "<== 出征 %d 队：(%d,%d) -> %s" % (
        m["slot"], m["cx"], m["cy"], dst)


def _now() -> Tuple[float, str]:
    ts = time.time()
    return ts, time.strftime("%H:%M:%S", time.localtime(ts)) + (".%03d" % int((ts % 1) * 1000))


def main() -> int:
    ap = argparse.ArgumentParser(description="上行（客户端 -> 服务器）数据获取探针")
    ap.add_argument("--seconds", type=float, default=0, help="运行秒数，0=一直跑到 Ctrl+C")
    ap.add_argument("--port", type=int, default=G.GAME_PORT, help="游戏端口，默认 8001")
    ap.add_argument("--dump", default=os.path.join(HERE, "raw-frames"), help="落盘目录")
    ap.add_argument("--all", action="store_true", help="连心跳一起逐条打印")
    ap.add_argument("--hex", action="store_true", help="每帧额外打印原始 hex")
    ap.add_argument("--cmd", type=int, default=0, help="只看指定子命令（0=全部）")
    ap.add_argument("--no-dump", action="store_true", help="不落盘")
    args = ap.parse_args()

    try:
        from scapy.all import AsyncSniffer, get_if_list
    except Exception as exc:
        print("[up] 缺少 scapy：%s" % exc)
        print("[up] 请用打包环境的 python 跑：_build_capture_*/app/runtime/python.exe")
        return 2

    os.makedirs(args.dump, exist_ok=True)
    path = os.path.join(args.dump, "up-%s.jsonl" % time.strftime("%Y%m%d-%H%M%S"))
    fh = open(path, "w", encoding="utf-8", newline="\n") if not args.no_dump else None

    lock = threading.Lock()
    streams: Dict[Tuple[str, int], G.UpStream] = {}
    seen: Dict[Tuple[Any, ...], float] = {}
    stat = {"seg": 0, "bytes": 0, "frames": 0, "clicks": 0, "resync": 0}
    cmds: Dict[int, int] = {}
    last_hb = 0.0
    hb_n = 0

    def write(obj: Dict[str, Any]) -> None:
        if fh is None:
            return
        fh.write(json.dumps(obj, ensure_ascii=False) + "\n")
        fh.flush()

    def on_frame(fr: G.UpFrame) -> None:
        nonlocal last_hb, hb_n
        ts, hhmmss = _now()
        cmds[fr.cmd] = cmds.get(fr.cmd, 0) + 1
        is_hb = fr.cmd == HEARTBEAT
        if is_hb:
            hb_n += 1
        write({
            "t": hhmmss, "ts": round(ts, 3), "cmd": fr.cmd, "len": fr.size,
            "key": fr.key, "text": fr.text, "click": list(fr.click) if fr.click else None,
            "march": fr.march,
            "hex": fr.raw[:1024].hex(),
        })
        if args.cmd and fr.cmd != args.cmd:
            return
        if is_hb and not args.all:
            # 心跳不逐条刷屏，每 10 秒报一次计数
            if ts - last_hb >= 10.0:
                last_hb = ts
                print("%s  心跳 %d 条（%.1f/秒）" % (hhmmss, hb_n, hb_n / 10.0))
                hb_n = 0
            return
        label = _names.get(fr.cmd, "")
        show = fr.text if len(fr.text) <= 120 else fr.text[:117] + "..."
        mark = ""
        if fr.click:
            mark = "  <== 点地 (%d,%d)" % fr.click
        if fr.march:
            mark = "  " + march_text(fr.march)
        print("%s  cmd=%-6d len=%-4d %-8s %s%s" % (
            hhmmss, fr.cmd, fr.size, label, show or "(解不出明文)", mark))
        if args.hex:
            print("    %s" % fr.raw.hex())

    def on_pkt(pkt: Any) -> None:
        try:
            from scapy.layers.inet import IP, TCP
            if IP not in pkt or TCP not in pkt:
                return
            t = pkt[TCP]
            if int(t.dport) != args.port or int(t.sport) == args.port:
                return  # 只要上行
            payload = bytes(t.payload)
            if not payload:
                return
            src = pkt[IP].src
            seq = int(t.seq)
            # 多网卡会重复收到同一个包（桥接/虚拟网卡），按内容去重
            sig = (src, int(t.sport), seq, len(payload), zlib.crc32(payload))
            now = time.monotonic()
            with lock:
                if now - seen.get(sig, 0.0) < 1.0:
                    return
                seen[sig] = now
                if len(seen) > 4000:
                    for k in [k for k, v in seen.items() if now - v > 30]:
                        seen.pop(k, None)
                stat["seg"] += 1
                stat["bytes"] += len(payload)
                key = (src, int(t.sport))
                st = streams.get(key)
                if st is None:
                    st = streams[key] = G.UpStream()
                raws = st.push(payload)
                stat["resync"] += st.resyncs
                st.resyncs = 0
                stat["frames"] += len(raws)
            for raw in raws:
                try:
                    fr = G.decode_up_frame(raw)
                except Exception:
                    continue
                if fr is None:
                    continue
                if fr.click:
                    stat["clicks"] += 1
                try:
                    on_frame(fr)
                except Exception:
                    pass
        except Exception:
            pass

    ifaces = [i for i in get_if_list() if i]
    sniffers: List[Any] = []
    started: List[str] = []
    for ifc in ifaces:
        try:
            s = AsyncSniffer(iface=ifc, filter="tcp port %d" % args.port, prn=on_pkt, store=0)
            s.start()
            sniffers.append(s)
            started.append(ifc)
        except Exception as exc:
            print("[up] 网卡 %s 启用失败：%s" % (ifc, exc))

    print("[up] 监听网卡 %d 块：%s" % (len(started), ", ".join(started[:6])))
    print("[up] 端口 %d，只看上行（客户端 -> 服务器）" % args.port)
    print("[up] 落盘：%s" % (path if fh else "（已关闭）"))
    print("[up] Ctrl+C 结束；点地块会标 <== 点地 (x,y)")
    print("")

    t0 = time.time()
    try:
        while args.seconds <= 0 or time.time() - t0 < args.seconds:
            time.sleep(1.0)
    except KeyboardInterrupt:
        pass
    finally:
        for s in sniffers:
            try:
                s.stop()
            except Exception:
                pass
        if fh:
            fh.flush()
            fh.close()

    print("")
    print("[up] 停止。上行段 %d，字节 %d，帧 %d，重同步 %d，点地 %d 次" % (
        stat["seg"], stat["bytes"], stat["frames"], stat["resync"], stat["clicks"]))
    top = sorted(cmds.items(), key=lambda kv: -kv[1])
    print("[up] 子命令分布：")
    for cmd, n in top[:20]:
        print("      %-6d %-8s %d" % (cmd, _names.get(cmd, ""), n))
    print("[up] 输出：%s" % (path if fh else "（未落盘）"))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        pass
