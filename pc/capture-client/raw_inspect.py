# -*- coding: utf-8 -*-
"""
原始帧侦察：在落盘的未处理 cmd 里找「战斗过程」数据
====================================================

配合 game_rawdump.py 用。用法：

    python raw_inspect.py                # 分析 capture-client/raw-frames 里最新的文件
    python raw_inspect.py 某.jsonl       # 指定文件

对每一帧依次尝试：明文 JSON / zlib / gzip / raw deflate / 跳 8 字节后 LZ4 块解压，
LZ4 解出来的再按旧版 alliance-ops.jar 里 RateBattleParser 的小端结构探一遍：

    int32 battleId | int16 cmd | byte battleType | byte roundMax | byte result
    int64 time | int64 roleId | byte nameLen | name | int16 totalTroop | int16 lossTroop | 3×武将

roundMax（回合数）和逐将实战五维就是比对系统缺的「战斗详情」，
所以这里只做可行性判定，不解析全部字段。判定靠取值是否落在合理区间，
拿到真实帧后还要人工复核。
"""

from __future__ import annotations

import base64
import glob
import gzip
import io
import json
import os
import struct
import sys
import zlib
from typing import Any, Dict, List, Optional, Tuple

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DUMP_DIR = os.path.join(BASE_DIR, "raw-frames")

# 旧版 RateBattleParser 的头部布局（小端）
LZ4_HEADER_LEN = 8
LZ4_MAX_OUT = 1 << 20


# ---------------------------------------------------------------------------
# LZ4 块解压（不预先知道解压后长度，边解边长）
# ---------------------------------------------------------------------------

def lz4_block_decompress(src: bytes, limit: int = LZ4_MAX_OUT) -> bytes:
    out = bytearray()
    i, n = 0, len(src)
    while i < n:
        token = src[i]
        i += 1
        lit = token >> 4
        if lit == 15:
            while i < n:
                b = src[i]
                i += 1
                lit += b
                if b != 255:
                    break
        if i + lit > n:
            out += src[i:n]
            break
        out += src[i:i + lit]
        i += lit
        if i >= n or len(out) > limit:
            break
        if i + 2 > n:
            break
        offset = src[i] | (src[i + 1] << 8)
        i += 2
        if offset == 0 or offset > len(out):
            break
        match = (token & 0xF) + 4
        if (token & 0xF) == 15:
            while i < n:
                b = src[i]
                i += 1
                match += b
                if b != 255:
                    break
        start = len(out) - offset
        while match > 0:
            step = min(offset, match, max(1, limit - len(out)))
            chunk = bytes(out[start:start + step])
            out += chunk
            start += step
            match -= step
            if len(out) > limit:
                break
    return bytes(out[:limit])


# ---------------------------------------------------------------------------
# 解压候选
# ---------------------------------------------------------------------------

def inflate_candidates(payload: bytes) -> List[Tuple[str, bytes]]:
    out: List[Tuple[str, bytes]] = []
    body = payload[LZ4_HEADER_LEN:] if len(payload) > LZ4_HEADER_LEN else b""
    if body:
        try:
            out.append(("lz4(跳8字节)", lz4_block_decompress(body)))
        except Exception as exc:
            out.append(("lz4(跳8字节):失败", b""))
    for name, fn in (("gzip", lambda b: gzip.decompress(b)),
                     ("zlib", lambda b: zlib.decompress(b)),
                     ("raw-deflate", lambda b: zlib.decompress(b, -15))):
        try:
            out.append((name, fn(payload)))
        except Exception:
            pass
        if body:
            try:
                out.append((name + "(跳8字节)", fn(body)))
            except Exception:
                pass
    return [(k, v) for k, v in out if v]


# ---------------------------------------------------------------------------
# 战斗结构探测
# ---------------------------------------------------------------------------

def plausible_time(value: int) -> bool:
    """2025-01-01 ~ 2030-01-01，按秒或按毫秒都算合理。"""
    return 1735689600 <= value <= 1893456000 or \
        1735689600000 <= value <= 1893456000000


def probe_battle_info(buf: bytes) -> Dict[str, Any]:
    """按旧版布局读头部，给每一项打「是否合理」的分。"""
    if len(buf) < 17:
        return {"ok": False, "reason": "长度不足 17 字节", "score": 0}
    battle_id, cmd_value, battle_type, round_max, result = struct.unpack_from("<iHBBb", buf, 0)
    stamp = struct.unpack_from("<q", buf, 9)[0]
    checks = {
        "battleId": 100000 <= battle_id <= 999999999,
        "roundMax": 1 <= round_max <= 8,
        "result": -20 <= result <= 30,
        "time": plausible_time(stamp),
        "battleType": battle_type <= 20,
    }
    score = sum(1 for v in checks.values() if v)
    return {
        "ok": score >= 4,
        "score": score,
        "battleId": battle_id,
        "cmd": cmd_value,
        "battleType": battle_type,
        "roundMax": round_max,
        "result": result,
        "time": stamp,
        "checks": checks,
        "size": len(buf),
    }


def as_text(buf: bytes) -> Optional[str]:
    for enc in ("utf-8", "gbk"):
        try:
            return buf.decode(enc)
        except UnicodeDecodeError:
            continue
    return None


def inspect_payload(payload: bytes) -> Dict[str, Any]:
    report: Dict[str, Any] = {"len": len(payload), "head": payload[:16].hex(), "tries": []}
    text = as_text(payload[:4096])
    if text:
        stripped = text.lstrip()
        if stripped[:1] in ("[", "{"):
            try:
                json.loads(as_text(payload) or "")
                report["kind"] = "JSON 明文（已是可读业务包）"
                report["preview"] = stripped[:120]
                return report
            except Exception:
                report["textPreview"] = stripped[:120]
        else:
            report["textPreview"] = text[:80]

    for name, buf in inflate_candidates(payload):
        entry: Dict[str, Any] = {"decoder": name, "outLen": len(buf)}
        inner = as_text(buf[:4096])
        if inner:
            s = inner.lstrip()
            if s[:1] in ("[", "{"):
                entry["looks"] = "解压后是 JSON"
                entry["preview"] = s[:120]
                report["tries"].append(entry)
                continue
        probe = probe_battle_info(buf)
        entry.update(probe)
        report["tries"].append(entry)
        if probe.get("ok"):
            report["battleInfo"] = {"decoder": name, **probe}
    return report


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------

def newest_dump() -> Optional[str]:
    files = glob.glob(os.path.join(DUMP_DIR, "raw-*.jsonl"))
    return max(files, key=os.path.getmtime) if files else None


def main(argv: List[str]) -> int:
    paths = argv[1:] or ([newest_dump()] if newest_dump() else [])
    if not paths:
        print("没有可分析的落盘文件。先在 config.json 里把 raw_dump 设为 true，"
              "重启数据端，在游戏里打一仗，再回来运行本脚本。")
        return 1
    for path in paths:
        print("=" * 78)
        print("文件:", path)
        hits = 0
        by_cmd: Dict[str, int] = {}
        with io.open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                cmd = entry.get("cmd")
                by_cmd[str(cmd)] = by_cmd.get(str(cmd), 0) + 1
                payload = base64.b64decode(entry.get("b64") or "")
                report = inspect_payload(payload)
                info = report.get("battleInfo")
                if info:
                    hits += 1
                    print("★ cmd=%s dt=%s len=%s 命中战斗结构：%s" % (cmd, entry.get("dataType"),
                          entry.get("payloadLen"), report.get("tries", [{}])[-1].get("decoder")))
                    print("   battleId=%s cmd=%s battleType=%s roundMax=%s result=%s time=%s 检查=%s" % (
                        info["battleId"], info["cmd"], info["battleType"], info["roundMax"],
                        info["result"], info["time"], info["checks"]))
        print("-" * 78)
        print("cmd 分布:", " ".join("%s×%s" % (k, v) for k, v in sorted(by_cmd.items(), key=lambda x: -x[1])))
        print("命中带 roundMax 的战斗结构: %d 帧" % hits)
        if not hits:
            print("这批未处理帧里没有战斗结构（可能只是心跳/资源包），"
                  "可以在游戏里打开「战报详情/回放」后重新落盘再看。")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
