"""
游戏协议解析
=====================

抓到的 TCP 流（服务器 -> 客户端，端口 8001）按下面的帧格式切分：

    len(4, 大端) | cmdId(4, 大端) | X(4) | dataType(1) | payload

其中整帧字节数 = len + 4（len 不含自己那 4 字节），
payload 起点由 dataType 决定：

    dataType = 2    明文 UTF-8，payload 从第 13 字节开始
    dataType = 3    压缩流，buf[13:17] 是解压后的长度，payload 从第 17 字节开始
                    （0x8B1F 开头是 gzip，0x78 开头是 zlib，否则是 raw deflate）
    dataType = 5    单字节 XOR 0x98，payload 从第 13 字节开始
    dataType = 100  透传，payload 从第 13 字节开始

TCP 层不能直接按数据获取顺序拼接：同一个 seq 可能出现多次（长度不同的重复段），
也会出现夹在中间的 6 字节假段。所以这里按 seq 重组，并允许失步后重新找帧头。
"""

from __future__ import annotations

import gzip
import json
import queue
import re
import threading
import time
import zlib
from typing import Any, Dict, Iterable, List, Optional, Tuple

GAME_PORT = 8001
XOR_KEY = 0x98

# 游戏下发的是 JS 对象字面量，不是严格 JSON：对象 key 这种纯数字**不带引号**
#   真实帧：`[{},{13176:["寶島丨吕布",11050630,...]}]`
#   标准 JSON 会报 Expecting property name enclosed in double quotes
# 之前 pcap 样本文件里的 `"13099":[...]` 是人工整理时补了引号的，所以自测一直绿、
# 真实链路一帧都解不出来（5028 收 70 帧、入库 0 行）。这里统一补引号，别在业务层各自打补丁。
BARE_KEY_RE = re.compile(r'([{,]\s*)(\d+)(\s*:)')

HEADER_MIN = 13
MAX_FRAME = 8 * 1024 * 1024
KNOWN_DATA_TYPES = (2, 3, 5, 100)
# PSH 旁路单条消息的字节上限：全盟成员帧解压后 136KB、压缩后约 27KB，
# 留足余量；超过这个数基本可以断定 PSH 丢了、缓冲没被清空。
PSH_MAX_BYTES = 4 * 1024 * 1024
# 见过的指令号最大才 99991，真帧的解压后长度也只有几 KB（回放包 46KB 已经算大的）。
# 丢段之后要靠扫描重新找帧头，而「长度 + dataType」两条一共十万分之一才会蒙错一次，
# 十万个偏移扫下去平均撞上三个假头——假头声明的长度动辄几 MB，于是重组器一直等一个
# 永远收不齐的帧，期间真正下行的主公簿全被吞进这条假帧里。
# 网页上就表现为「前面几个人抓得好，点过一次盟里的之后谁都不下行」。
MAX_CMD = 10 * 1000 * 1000
MAX_DECLARED = 4 * 1024 * 1024
# 一条帧攒到这么多字节还没收齐，基本可以断定长度前缀是垃圾，重新扫描
PHANTOM_BYTES = 256 * 1024
# 连着这么多段全被判成旧数据，就是 _next_seq 被推过头了，跟着最新一段重起算
STALE_FEEDS = 8
ZLIB_MAGICS = (b"\x78\x9c", b"\x78\x01", b"\x78\xda", b"\x78\x5e", b"\x1f\x8b")
# seq 回退超过这个量就不是重传，而是连接重建了
REORDER_WINDOW = 1 << 20
# 游戏会同时开多条 8001 连接（心跳一条、拉数据一条），每条要各自重组
MAX_FLOWS = 24
# 缺段先等这么久，等 TCP 重传把洞补上
GAP_WAIT = 2.5
# 空洞超过这个字节数不像是丢段，是流本身错位了，直接重建
MAX_GAP = 1 << 20
# 乱序段囤到这个数就不再等，强制跳过（防止 Wi-Fi 大量丢包时内存无界增长）
PEND_LIMIT = 512
# 落单字节最多攒这么多，超了就交出去（一条 57KB 的压缩流用不完）
ORPHAN_FLUSH = 64 * 1024


# ---------------------------------------------------------------------------
# 解压 / 解密
# ---------------------------------------------------------------------------

def decompress(data: bytes) -> bytes:
    """按 FastDecompressor 的规则解压。"""
    if len(data) < 2:
        return data
    if (data[0] << 8 | data[1]) == 0x8B1F:
        return gzip.decompress(data)
    if data[0] == 0x78:
        return zlib.decompress(data)
    return zlib.decompress(data, -15)


def xor_decrypt(data: bytes, key: int = XOR_KEY) -> bytes:
    return bytes(b ^ key for b in data)


# ---------------------------------------------------------------------------
# TCP 重组
# ---------------------------------------------------------------------------

class TcpAssembler:
    """按 seq 重组 TCP 字节流：缺段先等重传，等不到就废掉那一帧。

    数据获取环境有三个坑：
      1. 同一个 seq 会以不同长度重复出现，取最长的那段；
      2. 流里混有 6 字节的假段；
      3. Wi-Fi 嗅探会真丢段。原来遇到洞直接把后面那段接上去，就会切出
         「帧头看着合法、内容是错位的」垃圾帧，46KB 的回放包最容易被祸害。
    现在改成：停在洞前等重传补，等不到就把洞之前的半成品整段丢掉，
    保证 _stream 里永远只有一段连续字节，宁可丢一帧也不发错帧。

    另外两条自己爬出来的路，都指向同一个症状——「包一直在进、帧数为 0」：
      * 假帧头：重新同步时扫到一个像帧头的随机字节，声明的长度动辄几 MB，
        于是攒到 PHANTOM_BYTES 还收不齐；此时缓冲里往往已经躺着一条被吞掉的真帧，
        就按 complete 要求再扫一次，跳到那条真帧上，不等看门狗。
      * 越过头：某一段被网卡报成比实际更长，_next_seq 从此领先真实字节，
        后面每一段都被判成旧数据扔掉；连着 STALE_FEEDS 段就跟着最新一段重起算。

    切不出帧头的连续字节不再直接扔：cmd 0 是一种「一条大消息的压缩流横跨多段」的
    下行（帧内自带解压后长度、每段只带一小截 zlib），按帧头去切就永远只能拿到第一片，
    剩下的会被当成垃圾丢掉。这些落单的字节现在攒进 orphan，交给侦察层按顺序落盘，
    离线可以和 cmd 0 片段拼回整条流。
    """

    def __init__(self) -> None:
        self._pend: Dict[int, Tuple[bytes, float]] = {}   # seq -> (payload, 到达时间)
        self._stream = bytearray()          # 已连续拼好、还没分帧的字节
        self._next_seq: Optional[int] = None  # 下一段期望的 seq
        self._gap_since = 0.0               # 当前空洞开始等待的时间
        self._gaps_dropped = 0              # 因为等不到重传而废掉的帧数
        self._stale = 0                     # 连续被判成旧数据的段数
        self._stale_resyncs = 0             # 因为旧段连投而跟着最新段重起算的次数
        self._phantom = False                # 正在等的这条帧已经胖得像个假头
        self._phantom_at = 0                 # 上一次为它重新扫描时缓冲区的字节数
        self.orphan = bytearray()           # 切不出帧头的连续字节，按到达顺序攒着
        self.orphan_holes = 0               # orphan 里跨过的空洞数，>0 表示中间缺字节

    # -- 内部 ---------------------------------------------------------------

    def _header_at(self, buf: bytes, off: int, strict: bool = False) -> int:
        """off 处是合法帧头就返回整帧长度，否则返回 0。

        对齐好了就用宽判定：丢段会把长度前缀整个吃掉，那种帧的 cmd 位读出来是长度、
        dataType 位读出来是解压后长度的最低字节，严格条件会把它误杀。
        扫描垃圾字节时反过来用严判定：宽判定十万个偏移里能蒙中好几个假头，
        而假头声明的长度动辄几 MB，重组器会一直等一个永远收不齐的帧，
        期间真正下行的主公簿全被吞进这条假帧里。
        """
        if len(buf) - off < HEADER_MIN:
            return 0
        total = int.from_bytes(buf[off:off + 4], "big") + 4
        if not (HEADER_MIN <= total <= MAX_FRAME):
            return 0
        dt = buf[off + 12] & 0xFF
        if dt not in KNOWN_DATA_TYPES:
            return 0
        if not strict:
            return total
        if int.from_bytes(buf[off + 4:off + 8], "big") > MAX_CMD:
            return 0
        if dt == 3:
            declared = int.from_bytes(buf[off + 13:off + 17], "big")
            if not (0 < declared <= MAX_DECLARED):
                return 0
            if len(buf) - off >= 19 and not buf[off + 17:off + 19].startswith(ZLIB_MAGICS):
                return 0
        elif dt in (2, 100):
            # 明文帧的 payload 紧跟在 dataType 后面，dt=100 是透传认不出开头就不算
            if len(buf) - off > 13 and buf[off + 13:off + 14] not in b"[{":
                return 0
        return total

    def _find_header(self, buf: bytes, complete: bool = False) -> int:
        """在 buf 里找下一个像样的帧头，返回下标；找不到返回 -1。

        complete=True 时只认「这条帧在 buf 里本身已经收齐」的头：假帧内部往往躺着
        一整条被吞掉的真帧，要求收齐就不会把一条合法大帧切一半。
        """
        limit = len(buf) - HEADER_MIN
        for i in range(1, limit + 1):
            total = self._header_at(buf, i, strict=True)
            if total and (not complete or i + total <= len(buf)):
                return i
        return -1

    def _push(self, seq: int, payload: bytes) -> None:
        old = self._pend.get(seq)
        if old is None or len(payload) > len(old[0]):
            self._pend[seq] = (payload, time.monotonic())

    def _stash_orphan(self, data: bytes) -> None:
        """切不出帧头的字节先攒着，攒够一批就等着被取走落盘。"""
        if not data:
            return
        self.orphan += data
        if len(self.orphan) > ORPHAN_FLUSH:
            del self.orphan[: len(self.orphan) - ORPHAN_FLUSH]

    def _skip_gap(self, now: float) -> None:
        """重传等不到了：丢掉空洞之前的半成品，从最近的乱序段起点接着重组。"""
        ahead = [s for s in self._pend if s > self._next_seq]
        if not ahead:
            return
        lo = min(ahead)
        if lo - self._next_seq > MAX_GAP:
            self.reset()
            return
        self._gaps_dropped += 1
        self.orphan_holes += 1     # orphan 里从此有了缺口，拼接时要按段分开看
        self._stash_orphan(bytes(self._stream))
        self._stream.clear()      # 洞之前的字节属于那一帧废掉的半成品
        self._next_seq = lo
        self._gap_since = 0.0
        for s in [s for s in self._pend if s < lo]:
            self._pend.pop(s, None)

    def _extend(self) -> None:
        while self._pend:
            hit = self._pend.get(self._next_seq)
            if hit is not None:
                self._pend.pop(self._next_seq)
                payload = hit[0]
                self._stream += payload
                self._next_seq += len(payload)
                self._gap_since = 0.0
                continue
            ahead = [s for s in self._pend if s > self._next_seq]
            if not ahead:
                break                       # 只剩比期望位置更旧的段
            if self._gap_since == 0.0:
                self._gap_since = time.monotonic()
                break                       # 先给 TCP 重传留时间
            if (time.monotonic() - self._gap_since < GAP_WAIT
                    and len(self._pend) < PEND_LIMIT):
                break
            self._skip_gap(time.monotonic())

    # -- 对外 ---------------------------------------------------------------

    def feed(self, seq: int, payload: bytes) -> List[bytes]:
        """喂入一段 TCP 负载，返回切出来的完整帧。"""
        if not payload:
            return []

        if self._next_seq is None:
            self._next_seq = seq

        if seq + len(payload) <= self._next_seq:
            # 整段都是旧数据。空洞不会在 _next_seq 之后，所以这里不可能是补洞的段；
            # seq 大幅回退说明连接换了一条。
            if self._next_seq - seq > REORDER_WINDOW:
                self.reset()
                return []
            # 连着好几段全落在「我们已经越过的位置」后面，多半是某一段被网卡报成了
            # 比实际更长的长度（TSO/数据获取截断都会这样），_next_seq 因此被推过头，
            # 真实字节从此全当旧数据扔掉——这条流会一直进包却一个帧也切不出来，
            # 要等看门狗 60 秒才复位。这里不等它，直接跟着最新到达的这段重新起算。
            self._stale += 1
            if self._stale < STALE_FEEDS or not (self._stream or self._pend):
                return []
            self._stale_resyncs += 1
            self._stale = 0
            self._stash_orphan(bytes(self._stream))
            self._pend.clear()
            self._stream.clear()
            self._phantom = False
            self._phantom_at = 0
            self._next_seq = seq
            self._gap_since = 0.0

        self._stale = 0
        if seq < self._next_seq:
            # 和已拼好的部分重叠，掐掉重叠部分
            payload = payload[self._next_seq - seq:]
            seq = self._next_seq

        self._push(seq, payload)
        self._extend()
        return self._extract()

    def describe(self) -> str:
        """卡住时给运行日志用的一句话：到底是等什么，手里攒了多少。"""
        buf = bytes(self._stream)
        claimed = 0
        if len(buf) >= HEADER_MIN:
            t = int.from_bytes(buf[0:4], "big") + 4
            claimed = t if HEADER_MIN <= t <= MAX_FRAME else 0
        bits = ["等一条 %s 字节的帧" % (claimed or "未知长度"),
                "缓冲 %d 字节" % len(buf),
                "乱序段 %d" % len(self._pend),
                "空洞跳过 %d" % self._gaps_dropped,
                "旧段连投 %d" % self._stale,
                "旧段复位 %d" % self._stale_resyncs]
        return "｜".join(bits)

    def is_stalled(self) -> bool:
        """手上压着补不齐的洞或半成品，才值得重置；单纯没流量不算失步。"""
        return bool(self._pend) or bool(self._stream)

    def take_orphan(self) -> Tuple[bytes, int]:
        """取走攒下的落单字节（连同中间跨过的空洞数）。"""
        holes = self.orphan_holes
        data = bytes(self.orphan)
        self.orphan.clear()
        self.orphan_holes = 0
        return data, holes

    def _extract(self) -> List[bytes]:
        frames: List[bytes] = []
        buf = self._stream
        while True:
            if len(buf) < HEADER_MIN:
                break
            total = self._header_at(buf, 0)
            if not total:
                # 帧头不可信 → 重新同步
                self._phantom = False
                idx = self._find_header(bytes(buf))
                if idx < 0:
                    keep = HEADER_MIN - 1
                    if len(buf) > keep:
                        self._stash_orphan(bytes(buf[: len(buf) - keep]))
                        del buf[: len(buf) - keep]
                    break
                self._stash_orphan(bytes(buf[:idx]))
                del buf[:idx]
                continue
            if len(buf) < total:
                # 真帧解压后也只有几十 KB；攒到 256KB 还没收齐、而里面已经躺着一整条
                # 收齐的真帧，说明这条长度前缀是丢段蒙出来的假头，
                # 继续等下去只会把后面所有真帧都吞进这条假帧里。
                if len(buf) >= PHANTOM_BYTES and (
                        not self._phantom or len(buf) >= self._phantom_at + PHANTOM_BYTES):
                    self._phantom = True
                    self._phantom_at = len(buf)
                    idx = self._find_header(bytes(buf), complete=True)
                    if idx > 0:
                        self._stash_orphan(bytes(buf[:idx]))
                        del buf[:idx]
                        self._phantom = False
                        continue
                break  # 还没收全
            self._phantom = False
            frames.append(bytes(buf[:total]))
            del buf[:total]
        return frames

    def reset(self) -> None:
        self._stash_orphan(bytes(self._stream))
        self._phantom = False
        self._phantom_at = 0
        self._stale = 0
        self._pend.clear()
        self._stream.clear()
        self._next_seq = None
        self._gap_since = 0.0


# ---------------------------------------------------------------------------
# 帧解码
# ---------------------------------------------------------------------------

class Frame:
    """解出来的一帧。"""

    __slots__ = ("cmd", "data_type", "raw_len", "size", "text", "payload", "error",
                 "header", "rescued")

    def __init__(self, cmd: int, data_type: int, raw_len: Optional[int],
                 size: int, text: Optional[str], payload: bytes, error: Optional[str],
                 header: bytes = b"", rescued: bool = False) -> None:
        self.cmd = cmd
        self.data_type = data_type
        self.raw_len = raw_len
        self.size = size
        # 有的消息会拿 NUL 把 body 补到固定缓冲区大小（同源项目 stzb-warroom 的
        # frame_row 也是先 rstrip(b"\0") 再上传）。尾部 NUL 不是 JSON 的空白，
        # 不剪掉会让 json.loads 直接失败，整帧被当成「解不出 JSON」丢掉。
        self.text = text.rstrip("\x00") if text else text
        self.payload = payload
        self.error = error
        # 原始帧头留一份：cmd 解出乱码时，只有靠字节本身才能判断版式到底是哪种
        self.header = header
        self.rescued = rescued

    def json(self) -> Any:
        """文本按 JSON 解析，失败返回 None。

        游戏给的是 JS 对象字面量（数字 key 不带引号），所以标准解析失败后再补一次引号。
        """
        if not self.text:
            return None
        try:
            return json.loads(self.text)
        except Exception:
            pass
        try:
            return json.loads(BARE_KEY_RE.sub(r'\1"\2"\3', self.text))
        except Exception:
            return None

    def __repr__(self) -> str:  # pragma: no cover - 调试用
        preview = (self.text or "")[:120]
        return f"<Frame cmd={self.cmd} dt={self.data_type} size={self.size} {preview!r}>"


def _decode_shifted(frame: bytes) -> Optional[Frame]:
    """救回「起点比真帧头晚 4 字节」的压缩帧。

    丢段跳过空洞后是从某个 TCP 段中间接着拼的，长度前缀正好掉在洞里，于是切出来的帧
    整体晚 4 格：cmd 位读成了长度、dataType 位读成了 2。

    【同源项目对照】stzbHelper（github.com/zixing131/stzbHelper）main.go 里
    对这种「cmdId 读成 >99999 的乱码」的帧的处理办法是：
        if cmdId > 99999 && PacketLoss { 把 LossBytes 和当前段拼起来重新解析 }
    它**不校验 cmd 号**，只靠「帧内声明的解压后长度 == 实际解出来的字节数」对账。
    之前这里取 declared 的位置取错了（错位后应往前挪 4 格），
    于是「晚 4 格」的成员大帧（cmd 103 全盟几百人）全都对账失败被丢掉 ——
    表现就是「包一直在进、frames 在涨，但名单帧一次都没出现过」。

    下面按同源项目的判据重写。错位 4 格后的字节布局（实测推导）：
        原帧: [0:4]len [4:8]cmd [8:12]X [12]dt [13:17]declaredLen [17:]zlib
        错位: [0:4]cmd [4:8]X [8]dt [9:13]declaredLen [13:]zlib
    即：dataType 落在 frame[8]、声明长度落在 frame[9:13]、压缩数据从 frame[13] 开始。
    之前错位分支把压缩数据从 frame[9] 取（那是声明长度字段），
    于是 zlib 头对不上、整帧被丢 ——
    表现就是「包一直在进、frames 在涨，但名单帧一次都没出现过」。
    对账：解压出来字节数 == 声明长度。
    """
    if len(frame) < 18:
        return None
    # 错位 4 格：dataType 从 [12] 挪到 [8]
    if (frame[8] & 0xFF) != 3:
        return None
    declared = int.from_bytes(frame[9:13], "big")
    if not 0 < declared <= MAX_FRAME:
        return None
    comp = frame[13:]
    if not comp.startswith(ZLIB_MAGICS):
        return None
    try:
        out = decompress(comp)
    except Exception:
        return None
    if len(out) != declared:
        return None
    # cmd 号在错位后读的是长度，不可信；但 payload 一定是对的。
    # 交给上层按「布局」识别（成员指标帧就是按布局认的，不看 cmd 号）。
    return Frame(0, 3, declared, len(frame) + 4,
                 out.decode("utf-8", errors="replace"), out, None, frame[:24], True)


def header_len(buf: bytes, off: int, strict: bool = True) -> int:
    """off 处是合法帧头就返回整帧长度，否则 0（模块级，PSH 旁路也用这一份）。"""
    if len(buf) - off < HEADER_MIN:
        return 0
    total = int.from_bytes(buf[off:off + 4], "big") + 4
    if not (HEADER_MIN <= total <= MAX_FRAME):
        return 0
    dt = buf[off + 12] & 0xFF
    if dt not in KNOWN_DATA_TYPES:
        return 0
    if not strict:
        return total
    if int.from_bytes(buf[off + 4:off + 8], "big") > MAX_CMD:
        return 0
    if dt == 3:
        declared = int.from_bytes(buf[off + 13:off + 17], "big")
        if not (0 < declared <= MAX_DECLARED):
            return 0
        if len(buf) - off >= 19 and not bytes(buf[off + 17:off + 19]).startswith(ZLIB_MAGICS):
            return 0
    elif dt in (2, 100):
        if len(buf) - off > 13 and bytes(buf[off + 13:off + 14]) not in b"[{":
            return 0
    return total


class PshReassembler:
    """把 PSH 置位的那一段段字节按**到达顺序**攒成一条连续字节流，再从里面切帧。

    为什么不按 seq：虚拟网卡 / NAT / 网卡 offload 下 seq 经常跳号，
    按 seq 重组会不停判「有空洞」，27KB 的成员大帧只要缺一段就整帧报废 ——
    表现就是「包一直在进、帧数也在涨，但全盟名单一次都没入库」。

    为什么不是「每条 PSH 消息独立切」：实测一条消息常被网卡拆成好几个 PSH 置位的段，
    逐条独立切会因为开头是半截而整条对不上帧头，于是每段都解出天文数字的 cmd 号
    （日志里那些 186018777 / 4152210867）。这里改成**流式累积**：
    收到字节就追加，用「严格帧头 + 声明长度」切出完整帧，切不动就留着等下一段。
    """

    # 对齐扫描最多看这么多字节，再多就认为是长垃圾，直接跳过
    SCAN_WINDOW = 256 * 1024

    def __init__(self) -> None:
        self.buf = bytearray()
        self.resyncs = 0

    def push(self, data: bytes) -> List[bytes]:
        if data:
            self.buf += data
        out: List[bytes] = []
        while True:
            n = len(self.buf)
            if n < HEADER_MIN:
                break
            total = header_len(self.buf, 0, strict=True)
            if not total:
                pos = self._find_header()
                if pos < 0:
                    # 全是垃圾：留最后 HEADER_MIN-1 字节，防止帧头被切在边界上
                    keep = HEADER_MIN - 1
                    if n > keep:
                        del self.buf[:n - keep]
                    break
                del self.buf[:pos]
                self.resyncs += 1
                continue
            if n < total:
                break               # 这一帧还没收齐，等下一段
            out.append(bytes(self.buf[:total]))
            del self.buf[:total]
        if len(self.buf) > PSH_MAX_BYTES:
            del self.buf[:len(self.buf) - PSH_MAX_BYTES]
        return out

    def _find_header(self) -> int:
        limit = min(len(self.buf) - HEADER_MIN, self.SCAN_WINDOW)
        for i in range(1, limit + 1):
            if header_len(self.buf, i, strict=True):
                return i
        return -1

    def reset(self) -> None:
        self.buf.clear()


def split_frames(buf: bytes) -> List[bytes]:
    """把「一条消息里串了多帧」的字节切成若干帧（按帧头的长度前缀）。

    先对齐：消息开头不一定正好是帧头（第一段可能是流的半截），
    从 0 硬切会整条错位，解出天文数字的 cmd 号。这里先扫到第一个
    **严格合法**的帧头再开始切；切不动的尾巴交给下一次拼接。
    """
    out: List[bytes] = []
    n = len(buf)
    if not n:
        return out
    off = 0
    if not header_len(buf, 0, strict=True):
        off = -1
        for i in range(1, n - HEADER_MIN + 1):
            if header_len(buf, i, strict=True):
                off = i
                break
        if off < 0:
            return [buf]
    while off + HEADER_MIN <= n:
        total = header_len(buf, off, strict=True)
        if total and off + total <= n:
            out.append(buf[off:off + total])
            off += total
            continue
        break
    if not out:
        return [buf]
    if off < n:
        out.append(buf[off:])
    return out


def _decode_text(data: bytes) -> str:
    """body 先按 UTF-8 解，解不开再按 GBK。

    同源项目 stzb-warroom（github.com/nzery/stzb-warroom）的 frames.py 也是
    utf-8 → gbk 两轮：个别 body（昵称、聊天、老区文本）是 GBK，按 UTF-8 硬解
    会得到一串 U+FFFD，JSON 直接解析失败，整帧被当成垃圾丢掉。
    """
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("gbk", errors="replace")


def _json_like(text: Optional[str]) -> bool:
    s = (text or "").lstrip()
    return s.startswith("[") or s.startswith("{")


def decode_frame(frame: bytes) -> Frame:
    """把一帧原始字节解成 Frame。"""
    cmd = int.from_bytes(frame[4:8], "big")
    dt = frame[12] & 0xFF
    raw_len: Optional[int] = None
    text: Optional[str] = None
    payload = b""
    error: Optional[str] = None

    # 【错位帧优先】TCP 丢段后从段中间接着拼，切出来的帧会整体晚 4 格：
    # dataType 位从 [12] 挪到 [8]。这一类必须先判，否则主路径会把
    # frame[12] 当成 dataType（读出 123 这种垃圾值），整帧进不了解析器。
    # 同源项目 stzbHelper 对「cmdId 读成乱码」的帧也是照样解析，
    # 只靠「声明长度 == 实际解压长度」对账。
    shifted_early = _decode_shifted(frame)
    if shifted_early is not None:
        return shifted_early

    try:
        if dt == 3:
            raw_len = int.from_bytes(frame[13:17], "big")
            payload = decompress(frame[17:])
            text = _decode_text(payload)
        elif dt == 2:
            payload = frame[13:]
            text = _decode_text(payload)
        elif dt == 5:
            payload = xor_decrypt(frame[13:])
            text = _decode_text(payload)
            # 【备用密钥】同源项目 stzb-warroom 的 frames.py 解 dataType 5 时
            # 会依次试 0x98 和 frame[7] 两个密钥：有的指令密钥就是 cmdId 低字节，
            # 只按 0x98 解只会得到一段乱码，JSON 解析失败，整帧被静默丢掉。
            # 这里只在 0x98 的结果不像 JSON 时才换密钥重解，正常帧不受影响。
            if not _json_like(text) and frame[7] != XOR_KEY:
                alt = xor_decrypt(frame[13:], frame[7])
                alt_text = _decode_text(alt)
                if _json_like(alt_text):
                    payload, text = alt, alt_text
        elif dt == 100:
            payload = frame[13:]
            text = _decode_text(payload)
        else:
            error = f"未知 dataType {dt}"
            # 未知编码没有公认的 payload 起点，原样留 13 字节头之后的内容
            payload = frame[13:]
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"
        # 解压失败最常见的就是「这不是 zlib/gzip/deflate」，例如 jar 里 RateBattleParser 解的 LZ4 战斗包。
        # 此时必须把压缩后的原始字节留下，否则侦察用的落盘会把它当空帧跳过。
        payload = frame[17:] if dt == 3 else frame[13:]

    if not (text or "").lstrip().startswith("["):
        shifted = _decode_shifted(frame)
        if shifted is not None:
            return shifted

    return Frame(cmd, dt, raw_len, len(frame), text, payload, error, frame[:24])


# ---------------------------------------------------------------------------
# 数据获取 -> 帧
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# 上行（客户端 -> 服务器）
# ---------------------------------------------------------------------------
# 【2026-11-22 实测定案】上行帧版式与下行**不同**，拿 decode_frame 去解必然整帧失败：
#
#     len(4) | 0x0000B05B(4) | 0x0000371A(4) | token(32B ASCII) | 子命令(4)
#            | 序号(4) | ... | key(1) | 0x05 | 密文
#
# 业务段是逐字节 XOR，key 明写在密文前一个字节（实测固定在帧体第 51 字节）。
# 实测子命令：21=点地（明文 "[494,216]"）、5025=视口矩形、262=图层号、
#            725=区域势力、90009=心跳（明文是十位数字串）。
#
# 识别**不依赖子命令号**（渠道服可能不同），只认形态：
# 「key 解出来是恰好两个合法坐标」才当点地；图层号 [5]、矩形 [480,500,210,230,0,0]
# 天然被严格匹配排除。
UP_MAGIC = b"\x00\x00\xb0\x5b"
UP_KEY_OFF = 51          # key 在帧体（去掉 4 字节长度前缀）里的偏移
UP_BODY_OFF = 53         # 密文起点
COORD_MIN, COORD_MAX = 8, 1498

_CLICK_RE = re.compile(r"^\[(\d{1,4}),(\d{1,4})\]$")
_PRINT_RE = re.compile(r"^[\x20-\x7e]{1,512}$")

# 出征/行军请求的子命令号（2026-11-22 两次实测都是 6）
MARCH_CMD = 6
# 出征明文前两项：目标格 wid、部队 ID，后面还有 8 个参数位
_MARCH_RE = re.compile(r"^\[\s*(\d{5,12})\s*,\s*(\d{5,12})\s*,")


def split_wid(v: int) -> Optional[Tuple[int, int]]:
    """把 wid（x*10000+y）还原成坐标；越界返回 None。"""
    x, y = divmod(int(v), 10000)
    if COORD_MIN <= x <= COORD_MAX and COORD_MIN <= y <= COORD_MAX:
        return x, y
    return None


def split_unit(unit: int) -> Optional[Tuple[Tuple[int, int], int]]:
    """拆部队 ID：末位是队伍槽位号，前缀是出发城的 wid。

    2026-11-22 实测：出发城 (505,156) → 第 4 队 = 50501564，第 5 队 = 50501565，
    即 ``unit = 出发城wid * 10 + 槽位``。两支队、同一座城，末位不同 —— 规律成立。
    拆分要求两边都落在合法坐标内，蒙不上的直接放弃（宁可不显示，不给错数据）。
    """
    city, slot = divmod(int(unit), 10)
    if not (1 <= slot <= 9):
        return None
    xy = split_wid(city)
    if xy is None:
        return None
    return xy, slot


def parse_march(cmd: int, text: str) -> Optional[Dict[str, Any]]:
    """从出征请求里取出「目标格 / 出发城 / 第几队」。

    实测明文：``[5020156, 50501564, 0,0,0,"",0,0,[],0,0]``
    第 1 项 = 目标格 wid，第 2 项 = 部队 ID（内含出发城与槽位）。

    渠道服可能换子命令号，所以 cmd 不匹配时走形态兜底：前两项都是 5 位以上的
    整数、且总项数够多（≥8 个逗号），才认为是出征。
    """
    if not text or not text.startswith("["):
        return None
    m = _MARCH_RE.match(text)
    if m is None:
        return None
    if cmd != MARCH_CMD and text.count(",") < 7:
        return None  # 形态兜底时要求是长参数表，避免把点地/矩形认成出征
    target = int(m.group(1))
    unit = int(m.group(2))
    txy = split_wid(target)
    if txy is None:
        return None
    got = split_unit(unit)
    info: Dict[str, Any] = {
        "tx": txy[0], "ty": txy[1],
        "tid": target,
        "unit": unit,
        "city": None,
        "cx": None, "cy": None,
        "slot": None,
    }
    if got is not None:
        cxy, slot = got
        info["city"] = cxy[0] * 10000 + cxy[1]
        info["cx"], info["cy"] = cxy
        info["slot"] = slot
    return info


def xor_bytes(data: bytes, key: int) -> bytes:
    if not key:
        return data
    return bytes(b ^ key for b in data)


class UpFrame:
    """一条上行帧。text 是 XOR 解出来的明文（解不出就是空串）。"""

    __slots__ = ("cmd", "size", "key", "text", "click", "march", "raw", "at")

    def __init__(self, cmd: int, size: int, key: int, text: str,
                 click: Optional[Tuple[int, int]], raw: bytes, at: float,
                 march: Optional[Dict[str, Any]] = None) -> None:
        self.cmd = cmd
        self.size = size
        self.key = key
        self.text = text
        self.click = click
        # 出征请求解出来的 {tx,ty,tid,unit,cx,cy,slot}；不是出征就是 None
        self.march = march
        self.raw = raw
        self.at = at

    def __repr__(self) -> str:
        return "UpFrame(cmd=%s, size=%s, text=%r)" % (self.cmd, self.size, self.text)


def _up_body(raw: bytes) -> Optional[bytes]:
    """从「4 字节长度 + 帧体」里取出帧体；不是上行帧返回 None。"""
    if len(raw) < 12 or raw[4:8] != UP_MAGIC:
        return None
    ln = int.from_bytes(raw[0:4], "big")
    if ln <= 0 or ln > 65535:
        return raw[4:]
    return raw[4:4 + ln]


def _up_scan(body: bytes) -> Tuple[int, str]:
    """形态扫描兜底：找「0x05 + 前一字节当 key + 后面解出可打印 ASCII」。

    渠道服改版、key 位置变了都能吃到。判别是不是点地，交给 _CLICK_RE 的严格匹配。
    """
    n = len(body)
    for p in range(2, n - 1):
        if body[p] != 0x05:
            continue
        key = body[p - 1]
        if not key:
            continue
        plain = xor_bytes(body[p + 1:], key)
        if not plain or len(plain) > 512:
            continue
        try:
            txt = plain.decode("ascii")
        except Exception:
            continue
        if _PRINT_RE.match(txt) and ("[" in txt or txt.isdigit()):
            return key, txt
    return 0, ""


def decode_up_frame(raw: bytes) -> Optional[UpFrame]:
    """解一条上行帧。明文解不出也照样返回（cmd/size 对统计有用）。"""
    body = _up_body(raw)
    if body is None:
        return None
    cmd = int.from_bytes(body[40:44], "big") if len(body) >= 44 else 0
    key = 0
    text = ""
    # ① 实测固定偏移（最快最准）
    if len(body) >= UP_BODY_OFF + 1:
        k = body[UP_KEY_OFF]
        plain = xor_bytes(body[UP_BODY_OFF:], k)
        try:
            t = plain.decode("ascii")
        except Exception:
            t = ""
        if t and _PRINT_RE.match(t):
            key, text = k, t
    # ② 形态扫描兜底（渠道服改了版式时走这条）
    if not text:
        k2, t2 = _up_scan(body)
        if t2:
            key, text = k2, t2
    click = None
    m = _CLICK_RE.match(text) if text else None
    if m:
        x, y = int(m.group(1)), int(m.group(2))
        if COORD_MIN <= x <= COORD_MAX and COORD_MIN <= y <= COORD_MAX:
            click = (x, y)
    march = parse_march(cmd, text)
    return UpFrame(cmd, len(raw), key, text, click, raw, time.time(), march)


class UpStream:
    """上行按到达顺序拼字节，用「4 字节长度 + 魔数」切帧。

    不复用 TcpAssembler：上行 seq 在虚拟网卡下同样会跳号，按 seq 等缺失段会
    永远卡住；上行帧小（几十字节）、魔数固定，滑窗对齐最稳。
    """

    def __init__(self) -> None:
        self.buf = b""
        self.frames = 0
        self.resyncs = 0

    def push(self, payload: bytes) -> List[bytes]:
        out: List[bytes] = []
        self.buf += payload
        while len(self.buf) >= 8:
            if self.buf[4:8] != UP_MAGIC:
                i = self.buf.find(UP_MAGIC)
                self.resyncs += 1
                if i < 0:
                    self.buf = self.buf[-8:]
                    break
                self.buf = self.buf[i - 4:] if i >= 4 else self.buf[i:]
                continue
            ln = int.from_bytes(self.buf[0:4], "big")
            if ln <= 0 or ln > 65535:
                self.buf = self.buf[1:]
                self.resyncs += 1
                continue
            if len(self.buf) < 4 + ln:
                break
            out.append(self.buf[:4 + ln])
            self.buf = self.buf[4 + ln:]
        if len(self.buf) > 65536:
            self.buf = self.buf[-8192:]
        self.frames += len(out)
        return out


class GameSniffer:
    """在指定网卡上嗅探 8001 端口，把 TCP 重组后解成帧。

    只关心服务器 -> 客户端方向（下行）。
    """

    def __init__(self, iface: Optional[str] = None, port: int = GAME_PORT,
                 on_frame: Optional[Any] = None,
                 on_orphan: Optional[Any] = None,
                 extra_ifaces: Optional[Iterable[str]] = None,
                 on_up_frame: Optional[Any] = None) -> None:
        self.iface = iface
        self.port = port
        self.on_frame = on_frame
        # 上行（客户端 -> 服务器）。传了回调才采，不传就完全不碰，零开销。
        # 与下行彻底隔离：独立重组器、独立队列、独立解码线程 —— 上行解析
        # 出任何异常都不会影响战报/成员帧。
        self.on_up_frame = on_up_frame
        self._up_q: "queue.SimpleQueue" = queue.SimpleQueue()
        self._up_worker: Optional[threading.Thread] = None
        self._up_streams: Dict[Tuple[str, int], UpStream] = {}
        self.up_cmds: Dict[int, int] = {}
        # 落单字节（跨帧的压缩流碎片）单独走一条回调，只给侦察落盘用
        self.on_orphan = on_orphan
        # 额外的网卡：同源项目 stzbHelper 是「所有网卡各起一个监听器」，
        # 因为模拟器（MuMu 等）的流量走本地虚拟网卡，
        # 按总流量挑一块网卡很可能挑错 —— 挑到物理网卡就一条游戏帧都收不到，
        # 表现为「包在涨但没有成员名单帧」。
        self.extra_ifaces = [x for x in (extra_ifaces or []) if x and x != iface]
        # 每条 (服务器IP, 客户端端口) 一个重组器：共用一个会把交替到达的两条流互相冲掉，
        # 表现为「包一直在进、帧数为 0」。
        self._flows: Dict[Tuple[str, int], TcpAssembler] = {}
        self._flow_used: Dict[Tuple[str, int], float] = {}
        self._flow_stat: Dict[Tuple[str, int], Dict[str, float]] = {}
        self.stats = {"packets": 0, "bytes": 0, "frames": 0, "resyncs": 0,
                      "dropped": 0, "orphan": 0, "pshFrames": 0, "pshResync": 0,
                      "upPackets": 0, "upBytes": 0, "upFrames": 0, "upResyncs": 0}
        self._lock = threading.Lock()
        # 【PSH 旁路】同源项目 stzbHelper 根本不按 seq 重组，它只按到达顺序拼字节。
        # 原因：虚拟网卡/NAT/网卡 offload 下 seq 经常不连续，按 seq 重组会不停丢段，
        # 27KB 的成员大帧（跨 20 多个段）只要缺一段就整帧解压失败 ——
        # 表现就是「包在涨、帧在切，但全盟名单一次都没入库」。
        # 这条旁路与 seq 重组并行，谁先拼出帧算谁的，解码后按内容去重。
        self._psh_stream: Dict[Any, PshReassembler] = {}
        self._psh_seen: List[Any] = []
        self._psh_seen_set: set = set()
        self._sniffer = None
        # 额外网卡上的监听器（模拟器流量常走虚拟网卡）
        self._sniffers: List[Any] = []
        # 解码/落盘/上传都排在回调里，突发下载时 sniffer 线程跟不上就会真丢包，
        # 所以这里只把切好的帧丢进队列，由后台线程慢慢解。
        self._q: "queue.SimpleQueue" = queue.SimpleQueue()
        self._worker: Optional[threading.Thread] = None
        self._stopping = threading.Event()

    def _assembler(self, flow: Tuple[str, int]) -> TcpAssembler:
        asm = self._flows.get(flow)
        if asm is None:
            if len(self._flows) >= MAX_FLOWS:
                for old in sorted(self._flow_used, key=self._flow_used.get)[:len(self._flows) - MAX_FLOWS + 1]:
                    self._flows.pop(old, None)
                    self._flow_used.pop(old, None)
            asm = self._flows[flow] = TcpAssembler()
        self._flow_used[flow] = time.monotonic()
        return asm

    # -- scapy 回调 ---------------------------------------------------------

    def _on_packet(self, pkt: Any) -> None:
        try:
            from scapy.layers.inet import IP, TCP
            if IP not in pkt or TCP not in pkt:
                return
            t = pkt[TCP]
            sport = int(t.sport)
            dport = int(t.dport)
            payload = bytes(t.payload)
            if not payload:
                return
            # 上行的源端口 == 下行的目的端口 == 游戏端口。
            # 以前这里写的是 `if t.sport != self.port: return`，把上行整条丢掉了。
            if sport == self.port:
                pass  # 下行，继续走下面的重组逻辑
            elif dport == self.port:
                if self.on_up_frame is not None:
                    self._on_up_packet(pkt, payload)
                return
            else:
                return
            flow = (pkt[IP].src, dport)
            orphan: Optional[Tuple[bytes, int]] = None
            psh_frames: List[bytes] = []
            with self._lock:
                self.stats["packets"] += 1
                self.stats["bytes"] += len(payload)
                asm = self._assembler(flow)
                frames = asm.feed(int(t.seq), payload)
                self.stats["frames"] += len(frames)
                if self.on_orphan:
                    data, holes = asm.take_orphan()
                    if data:
                        orphan = (data, holes)
                        self.stats["orphan"] += len(data)
                # 【PSH 旁路】完全不看 seq，按到达顺序把字节攒成一条流再从里面切帧。
                # 同源项目 stzbHelper 就是只靠 TCP 段拼接、从不校验 seq ——
                # 虚拟网卡的 seq 会跳号，按 seq 重组必然丢大帧。
                pr = self._psh_stream.get(flow)
                if pr is None:
                    pr = self._psh_stream[flow] = PshReassembler()
                psh_frames = pr.push(payload)
                if psh_frames:
                    self.stats["pshFrames"] += len(psh_frames)
                self.stats["pshResync"] = self.stats.get("pshResync", 0) + pr.resyncs
                pr.resyncs = 0
                st = self._flow_stat.setdefault(
                    flow, {"packets": 0, "at_frame": 0, "ts": time.monotonic()})
                st["packets"] += 1
                if frames:
                    st["at_frame"] = st["packets"]
                    st["ts"] = time.monotonic()
            if frames and self.on_frame:
                for f in frames:
                    self._q.put(f)
            if psh_frames:
                for piece in psh_frames:
                    if len(piece) >= 19:
                        self._q.put(piece)
            if orphan:
                self._q.put(("orphan",) + orphan)
        except Exception:
            pass

    def _on_up_packet(self, pkt: Any, payload: bytes) -> None:
        """上行包：拼流切帧后丢给 up-decode 线程，绝不在数据获取线程里解析。"""
        try:
            from scapy.layers.inet import IP, TCP
            flow = (pkt[IP].src, int(pkt[TCP].sport))
            with self._lock:
                self.stats["upPackets"] += 1
                self.stats["upBytes"] += len(payload)
                st = self._up_streams.get(flow)
                if st is None:
                    if len(self._up_streams) >= MAX_FLOWS:
                        self._up_streams.pop(next(iter(self._up_streams)), None)
                    st = self._up_streams[flow] = UpStream()
                frames = st.push(payload)
                self.stats["upResyncs"] += st.resyncs
                st.resyncs = 0
            for raw in frames:
                self._up_q.put(raw)
        except Exception:
            pass

    def _drain_up(self) -> None:
        while not self._stopping.is_set():
            try:
                raw = self._up_q.get(timeout=0.5)
            except queue.Empty:
                continue
            if raw is None:
                break
            try:
                fr = decode_up_frame(raw)
                if fr is None:
                    continue
                with self._lock:
                    self.stats["upFrames"] += 1
                    self.up_cmds[fr.cmd] = self.up_cmds.get(fr.cmd, 0) + 1
                self.on_up_frame(fr)  # type: ignore[misc]
            except Exception:
                pass

    def _drain(self) -> None:
        while not self._stopping.is_set():
            try:
                raw = self._q.get(timeout=0.5)
            except queue.Empty:
                continue
            if raw is None:
                break
            try:
                if isinstance(raw, tuple):
                    self.on_orphan(raw[1], raw[2])
                else:
                    fr = decode_frame(raw)
                    # seq 重组和 PSH 旁路会产出同一帧，按内容去重（只放行第一次）。
                    payload = fr.payload or b""
                    sig = (fr.cmd, len(payload), zlib.crc32(payload))
                    if sig in self._psh_seen_set:
                        continue
                    self._psh_seen.append(sig)
                    self._psh_seen_set.add(sig)
                    if len(self._psh_seen) > 800:
                        old = self._psh_seen.pop(0)
                        self._psh_seen_set.discard(old)
                    self.on_frame(fr)
            except Exception:
                pass

    # -- 生命周期 -----------------------------------------------------------

    def start(self) -> bool:
        try:
            from scapy.all import AsyncSniffer
        except Exception:
            return False
        self._stopping.clear()
        self._worker = threading.Thread(target=self._drain, name="frame-decode", daemon=True)
        self._worker.start()
        if self.on_up_frame is not None:
            self._up_worker = threading.Thread(target=self._drain_up, name="up-decode", daemon=True)
            self._up_worker.start()
        # 主网卡 + 额外网卡各起一个监听器。
        # 起因：模拟器（MuMu 等）的游戏流量走本地虚拟网卡，
        # 而选网卡时按「累计流量最大」挑，挑中的常常是物理网卡，
        # 结果战报能收到（同一条物理链路）但同盟成员帧收不到。
        # 同源项目 stzbHelper 直接对每块网卡都开监听，这里照做。
        ifaces = [self.iface] + list(self.extra_ifaces)
        started = 0
        for ifc in ifaces:
            kwargs: Dict[str, Any] = {"filter": f"tcp port {self.port}",
                                      "prn": self._on_packet, "store": 0}
            if ifc:
                kwargs["iface"] = ifc
            sniffer = AsyncSniffer(**kwargs)
            try:
                sniffer.start()
            except Exception:
                continue
            if not self._sniffers:
                self._sniffer = sniffer
            else:
                self._sniffers.append(sniffer)
            started += 1
        if not started:
            self._sniffer = None
            self._sniffers = []
            self._stopping.set()
            self._q.put(None)
            return False
        return True

    def stop(self) -> None:
        for sniffer in ([self._sniffer] if self._sniffer else []) + list(self._sniffers):
            try:
                sniffer.stop()
            except Exception:
                pass
        self._sniffer = None
        self._sniffers = []
        self._stopping.set()
        self._q.put(None)
        self._up_q.put(None)
        if self._worker is not None:
            try:
                self._worker.join(timeout=5.0)
            except Exception:
                pass
            self._worker = None
        if self._up_worker is not None:
            try:
                self._up_worker.join(timeout=5.0)
            except Exception:
                pass
            self._up_worker = None

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            out = dict(self.stats)
            out["dropped"] = sum(a._gaps_dropped for a in self._flows.values())
            out["staleResyncs"] = sum(a._stale_resyncs for a in self._flows.values())
            out["flows"] = len(self._flows)
            out["upCmds"] = dict(self.up_cmds)
            return out

    def recover_if_stalled(self, idle_seconds: float = 60.0) -> Optional[str]:
        """某条流一直在进包却 60 秒切不出帧、而且手上确实压着补不齐的洞，才重置那一条流。

        以前这里是全局判定：只要 60 秒没帧就把 24 条流全清，
        游戏下行本来就是一阵一阵的（心跳间隔 70 秒左右），
        于是每个心跳周期都误杀一次，正卡在中间的 46KB 回放包直接被毁。

        返回值是给运行日志看的「当时到底卡在什么上」，没动过任何流就返回 None。
        reset() 会把证据一起清掉，所以描述必须在 reset 之前取。
        """
        now = time.monotonic()
        why: Optional[str] = None
        with self._lock:
            for flow, asm in list(self._flows.items()):
                st = self._flow_stat.get(flow)
                if not st or st["packets"] <= st["at_frame"]:
                    continue                     # 这条流没有新数据
                if now - float(st["ts"]) < idle_seconds:
                    continue
                if not asm.is_stalled():
                    continue                     # 单纯没流量，不是失步
                why = asm.describe()
                asm.reset()
                st["at_frame"] = st["packets"]
                st["ts"] = now
                self.stats["resyncs"] += 1
        return why
