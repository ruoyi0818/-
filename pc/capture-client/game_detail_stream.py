# -*- coding: utf-8 -*-
"""
战报详情跨帧字节流扫描
====================

战报详情正文不只走 cmd 92。结算时服务器还会推一种「一条大消息的压缩流横跨多段」
的下行：帧头声明的是整条消息解压后的长度（实测 57,618 这种），单帧只装 1452 字节，
后面的字节没有可识别的帧头，TcpAssembler 切不出帧，只能作为落单字节交上来。
实测一块 62KB 的落单字节里就有 7 页 ×15 行战报详情，字段和 cmd 92 完全一致
（116 个键，含逐将三战法等级、五维加成、兵种进阶、武勋、场景标记），
而且**结算时自动下行，不用点开回放**。

这个模块把落单字节按到达顺序喂进一个缓冲，在字节里找 zlib 流头，边喂边解；
解到流结束且整段能 json.loads、形状是「每行首项是带 battle_id 的 dict 的行数组」
才算一条战报详情流。闸口按形状硬设：cmd 6314 榜单流每行首项是数字、
cmd 11 回放流外层是 dict，都过不了这道闸，不会把别的指令当战报上传。

只做「字节 -> 行数组」，不碰映射也不碰上传，方便用落盘文件离线复现。
"""

from __future__ import annotations

import json
import zlib
from typing import Any, Dict, List, Optional, Tuple

# 一条流最多攒这么多还没解完就当它不是流头（实测战报详情整条压缩后约 7.5 KB）
MAX_STREAM = 256 * 1024
# 缓冲上限：一直没有完整流时也不能无限攒字节
BUFFER_LIMIT = 1024 * 1024

# zlib 常见的 CMF/FLG 组合，gzip 一并收
MAGICS = (b"\x78\x9c", b"\x78\x01", b"\x78\xda", b"\x78\x5e", b"\x1f\x8b")


def _report_rows(obj: Any) -> Optional[List[Any]]:
    """只认 cmd 92 那种 [ [战报详情dict, idu, 时间, 类型, 状态], … ] 行数组。"""
    if not isinstance(obj, list) or not obj:
        return None
    rows: List[Any] = []
    for row in obj:
        if not isinstance(row, list) or not row:
            return None
        detail = row[0]
        if not isinstance(detail, dict):
            return None
        if "battle_id" not in detail and "battleId" not in detail:
            return None
        rows.append(row)
    return rows or None


class DetailStreamScanner:
    """把落单字节按到达顺序拼起来，扫出其中完整的战报详情流。

    同一时刻只跟一条「还没解完」的流：孤儿字节本身就是一条 TCP 流的尾巴，
    流是一条接一条下来的，同时攒多条候选只会把算力浪费在乱码魔数上。
    """

    def __init__(self) -> None:
        self._buf = bytearray()
        # 已确认「不是流头」或「已解完」的位置之前不再回看
        self._scan_from = 0
        # 正在解的那条流在 _buf 里的起点，None = 没有在解的流
        self._stream_at: Optional[int] = None
        # 试过、确认不是流头的位置（_buf 内绝对下标）；缓冲整段丢弃时一起清
        self._skips: List[int] = []
        self.stats: Dict[str, int] = {"streams": 0, "rows": 0, "bytes": 0, "junk": 0}

    # -- 对外 ---------------------------------------------------------------

    def feed(self, data: bytes) -> List[List[Any]]:
        """喂入一段字节，返回其中解出的战报详情行数组（0 条或多条）。"""
        if not data:
            return []
        self.stats["bytes"] += len(data)
        self._buf += data
        out: List[List[Any]] = []
        while True:
            found = self._next_stream()
            if found is None:
                break
            _start, end, rows = found
            if rows is None:
                self.stats["junk"] += 1
            else:
                self.stats["streams"] += 1
                self.stats["rows"] += len(rows)
                out.append(rows)
            # 这条流（含它前面的字节）已经处理完，整段可以扔了
            del self._buf[:end]
            self._scan_from = 0
            self._stream_at = None
            self._skips = []
        self._cap_buffer()
        return out

    def reset(self) -> None:
        self._buf.clear()
        self._scan_from = 0
        self._stream_at = None
        self._skips = []

    # -- 内部 ---------------------------------------------------------------

    def _find_magic(self, start: int) -> int:
        buf = self._buf
        best = -1
        for magic in MAGICS:
            p = buf.find(magic, start)
            if p >= 0 and (best < 0 or p < best):
                best = p
        return best

    def _next_magic(self) -> int:
        """从 _scan_from 往后找第一个没试过的魔数，没有返回 -1。"""
        base = self._scan_from
        while True:
            p = self._find_magic(base)
            if p < 0:
                return -1
            if p not in self._skips:
                return p
            base = p + 2

    def _next_stream(self) -> Optional[Tuple[int, int, Optional[List[Any]]]]:
        """推进到下一条完整流；没解完返回 None。"""
        if self._stream_at is None:
            p = self._next_magic()
            if p < 0:
                # 整段缓冲都没有流头，只留最后几字节等着和后面的字节接上
                self._scan_from = max(0, len(self._buf) - 4)
                return None
            self._stream_at = p
        pos = self._stream_at
        try:
            dobj = zlib.decompressobj()
            plain = dobj.decompress(bytes(self._buf[pos:]))
        except Exception:
            # 这个魔数不是流头（压缩中段也会撞出 0x78 0x9c）：记下来别再回头试它
            self._skips.append(pos)
            self._stream_at = None
            self._scan_from = pos + 2
            return None
        if not dobj.eof:
            if len(self._buf) - pos > MAX_STREAM:
                # 等不完：这条流要么断了要么压根不是流，跳过它接着找
                self._skips.append(pos)
                self._stream_at = None
                self._scan_from = pos + 2
            return None
        end = len(self._buf) - len(dobj.unused_data)
        try:
            rows = _report_rows(json.loads(plain.decode("utf-8")))
        except Exception:
            rows = None
        return pos, end, rows

    def _cap_buffer(self) -> None:
        if len(self._buf) <= BUFFER_LIMIT:
            return
        drop = len(self._buf) - BUFFER_LIMIT // 2
        del self._buf[:drop]
        # 前面的字节没了，正在解的那条流也接不上了，从头再来
        self._scan_from = 0
        self._stream_at = None
        self._skips = []
