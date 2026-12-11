# -*- coding: utf-8 -*-
"""双向数据获取探针：把 8001 端口的上行 + 下行原始 TCP 载荷原样落盘。

为什么单独写一个：`game_proto.GameSniffer` 里有 `if t.sport != self.port: return`，
只采下行。而「玩家点了哪块地」这件事一定发生在上行，所以必须把上行也录下来。

用法：
    runtime\\python.exe _clickprobe.py [秒数]

落盘：capture-client/raw-frames/click-YYYYmmdd-HHMMSS.jsonl
每行一条：{"t": 时间, "ts": epoch, "dir": "up"/"down", "len": 载荷长度, "hex": 载荷}
"""
import json
import os
import sys
import threading
import time

PORT = 8001
HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.join(HERE, 'raw-frames')
MAX_HEX_UP = 1024      # 上行最多留 1KB（点地包只有几十字节）
MAX_HEX_DOWN = 512     # 下行只要特征，不用全文

_lock = threading.Lock()
_counts = {'up': 0, 'down': 0, 'upBytes': 0, 'downBytes': 0}


def main():
    secs = float(sys.argv[1]) if len(sys.argv) > 1 else 300.0
    from scapy.all import AsyncSniffer, get_if_list

    os.makedirs(OUT_DIR, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    path = os.path.join(OUT_DIR, 'click-%s.jsonl' % stamp)
    fh = open(path, 'a', encoding='utf-8', newline='\n')

    def write(obj):
        with _lock:
            fh.write(json.dumps(obj, ensure_ascii=False) + '\n')
            fh.flush()

    def on_pkt(pkt):
        try:
            from scapy.layers.inet import IP, TCP
            if IP not in pkt or TCP not in pkt:
                return
            t = pkt[TCP]
            payload = bytes(t.payload)
            if not payload:
                return
            if int(t.sport) == PORT:
                direction = 'down'
                cap = MAX_HEX_DOWN
            elif int(t.dport) == PORT:
                direction = 'up'
                cap = MAX_HEX_UP
            else:
                return
            ts = time.time()
            rec = {
                't': time.strftime('%H:%M:%S', time.localtime(ts)) + ('.%03d' % int((ts % 1) * 1000)),
                'ts': round(ts, 3),
                'dir': direction,
                'src': pkt[IP].src,
                'sport': int(t.sport),
                'dport': int(t.dport),
                'len': len(payload),
                'hex': payload[:cap].hex(),
            }
            if len(payload) > cap:
                rec['trunc'] = True
            write(rec)
            with _lock:
                _counts[direction] += 1
                _counts[direction + 'Bytes'] += len(payload)
        except Exception:
            pass

    # 模拟器（MuMu / 雷电 / 夜神）走本地虚拟网卡，按总流量挑网卡很容易挑错，
    # 所以每块网卡都开一个监听器（与 GameSniffer 的做法一致）。
    ifaces = [i for i in get_if_list() if i]
    started = []
    sniffers = []
    for ifc in ifaces:
        try:
            s = AsyncSniffer(iface=ifc, filter='tcp port %d' % PORT, prn=on_pkt, store=0)
            s.start()
            sniffers.append(s)
            started.append(ifc)
        except Exception as exc:
            print('[probe] 网卡 %s 启用失败: %s' % (ifc, exc))

    print('[probe] 监听网卡 %d 块：%s' % (len(started), ', '.join(started[:6])))
    print('[probe] 落盘：%s' % path)
    print('[probe] 现在请点地块；%d 秒后自动停（Ctrl+C 也可）' % int(secs))

    t0 = time.time()
    try:
        while time.time() - t0 < secs:
            time.sleep(2.0)
            with _lock:
                c = dict(_counts)
            print('[probe] up=%d (%dB)  down=%d (%dB)' % (
                c['up'], c['upBytes'], c['down'], c['downBytes']))
    except KeyboardInterrupt:
        pass
    finally:
        for s in sniffers:
            try:
                s.stop()
            except Exception:
                pass
        with _lock:
            fh.flush()
            fh.close()
        print('[probe] 已停止，输出：%s' % path)
        print('[probe] 统计：%s' % json.dumps(_counts, ensure_ascii=False))


if __name__ == '__main__':
    main()
