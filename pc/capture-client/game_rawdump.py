# -*- coding: utf-8 -*-
"""
未处理 cmd 原始帧落盘（侦察用）
================================

数据获取只认 cmd 92/103/700/724/3686/3653，其余指令的帧会被计入统计后丢掉。
旧版 jar 里有个没接进协议的实验解析器（RateBattleParser），它解的是一段
LZ4 压缩的二进制战斗数据，结构里带 roundMax（回合数）和逐将实战五维，
比战报详情里的口径细得多。这个模块就是把没处理的帧原样写到本机磁盘，
好确认那段二进制到底走的是哪条 cmd。

只在 config.json 里 "raw_dump": true 时工作；写本地文件，不上传、不入库。
"""

from __future__ import annotations

import base64
import json
import os
import threading
import time
from typing import Any, Dict, Optional

# 已经解析过的指令不再落盘，文件才不会被心跳刷爆
HANDLED_CMDS = frozenset({92, 103, 700, 724, 3653, 3686})

DEFAULT_DIR_NAME = "raw-frames"
DEFAULT_MAX_BYTES = 24 * 1024 * 1024
# 单帧上限：再大的帧基本是图片/资源，存下来也解不动
DEFAULT_MAX_FRAME = 512 * 1024


class RawDumper:
    """把未处理 cmd 的原始帧按 JSON Lines 追加写入一个会话文件。"""

    def __init__(self, directory: str, max_bytes: int = DEFAULT_MAX_BYTES,
                 max_frame: int = DEFAULT_MAX_FRAME) -> None:
        self.directory = directory
        self.max_bytes = max_bytes
        self.max_frame = max_frame
        self._lock = threading.Lock()
        self._fh = None
        self._path: Optional[str] = None
        self._written = 0
        self._frames = 0
        self._skipped_cmds: Dict[str, int] = {}
        self._stopped_reason: Optional[str] = None

    # -- 生命周期 ----------------------------------------------------------

    def _open(self) -> bool:
        if self._fh is not None:
            return True
        try:
            os.makedirs(self.directory, exist_ok=True)
            stamp = time.strftime("%Y%m%d-%H%M%S")
            self._path = os.path.join(self.directory, "raw-%s.jsonl" % stamp)
            self._fh = open(self._path, "a", encoding="utf-8")
            return True
        except OSError as exc:
            self._stopped_reason = "打开失败 %s" % exc
            return False

    def close(self) -> Optional[str]:
        with self._lock:
            if self._fh is None:
                return self._path
            try:
                self._fh.close()
            except OSError:
                pass
            self._fh = None
            return self._path

    # -- 写入 --------------------------------------------------------------

    def feed(self, frame: Any) -> None:
        cmd = getattr(frame, "cmd", None)
        if cmd is None or cmd in HANDLED_CMDS:
            return
        payload = getattr(frame, "payload", b"") or b""
        if not payload:
            return
        if len(payload) > self.max_frame:
            self._note(cmd, "帧过大 %d" % len(payload))
            return
        with self._lock:
            if self._stopped_reason:
                return
            if self._written >= self.max_bytes:
                self._stopped_reason = "已达上限 %d 字节" % self.max_bytes
                return
            if not self._open():
                return
            entry = {
                "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                "cmd": cmd,
                "dataType": getattr(frame, "data_type", None),
                "rawLen": getattr(frame, "raw_len", None),
                "size": getattr(frame, "size", len(payload)),
                "payloadLen": len(payload),
                "error": getattr(frame, "error", None),
                "rescued": bool(getattr(frame, "rescued", False)),
                # 帧头原样留 24 字节：cmd 解成乱码时得靠它判断到底是版式不同还是切错了位置
                "frameHead": (getattr(frame, "header", b"") or b"").hex(),
                "head": payload[:16].hex(),
                "b64": base64.b64encode(payload).decode("ascii"),
            }
            line = json.dumps(entry, ensure_ascii=False) + "\n"
            try:
                self._fh.write(line)
                # 不立即 flush 的话帧会压在 Python 缓冲里，客户端被杀掉就全丢，
                # 而未处理 cmd 的量本来就低（心跳类已排除），逐条落盘不影响数据获取。
                self._fh.flush()
            except OSError as exc:
                self._stopped_reason = "写入失败 %s" % exc
                return
            self._written += len(line)
            self._frames += 1

    def orphan(self, data: bytes, holes: int = 0) -> None:
        """落单字节（切不出帧头的连续流）原样落盘。

        cmd 0 这类「一条大消息的压缩流横跨多段」就是靠它才留得下来：帧头能切出来的
        只有头一片，后面的字节没有帧头，按帧处理会被直接扔掉。
        """
        if not data:
            return
        with self._lock:
            if self._stopped_reason:
                return
            if self._written >= self.max_bytes:
                self._stopped_reason = "已达上限 %d 字节" % self.max_bytes
                return
            if not self._open():
                return
            entry = {
                "ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                "kind": "orphan",
                "bytes": len(data),
                "holes": holes,
                "head": data[:24].hex(),
                "b64": base64.b64encode(data).decode("ascii"),
            }
            line = json.dumps(entry, ensure_ascii=False) + "\n"
            try:
                self._fh.write(line)
                self._fh.flush()
            except OSError as exc:
                self._stopped_reason = "写入失败 %s" % exc
                return
            self._written += len(line)

    def _note(self, cmd: Any, why: str) -> None:
        key = "%s %s" % (cmd, why)
        with self._lock:
            self._skipped_cmds[key] = self._skipped_cmds.get(key, 0) + 1

    # -- 状态 --------------------------------------------------------------

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "path": self._path,
                "frames": self._frames,
                "bytes": self._written,
                "maxBytes": self.max_bytes,
                "stopped": self._stopped_reason,
                "skipped": dict(self._skipped_cmds),
            }
