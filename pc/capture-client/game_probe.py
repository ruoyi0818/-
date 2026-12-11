# -*- coding: utf-8 -*-
"""
未知命令帧采样上报（反查成员名单命令号用）
=============================================

背景
----
同盟成员名单一直停在某个旧日期，根因是：**线上数据端上报的命令统计里
从来没出现过 103**（历史 103 是旧版的名单命令号）。
也就是说游戏改了命令号，或者名单走了另一条帧，
而解析器只认 103 + 一堆兜底形状识别，一直没认出来。

光猜命令号没用，必须看到真实帧长什么样。本模块把
「解析器没处理掉的帧」按命令号采样，把原始 payload 上报到服务端，
服务端落到 pcap_frame_probe 表，我就能直接拿真实帧喂解析器验证。

安全边界
--------
* 只上报**解析器没认领**的帧，且每个命令号最多留 N 份样本，
  每份样本截断长度有限 —— 不会变成流量洪水。
* 样本只进诊断表，不进任何业务表。
* 上报走已有的 WebSocket 通道（type='frameProbe'），不额外开端口。
* 可以在 config.json 里用 "frame_probe": false 关掉。
"""

from __future__ import annotations

import json
import threading
import time
from typing import Any, Dict, List, Optional

# 每个命令号最多留几份样本
DEFAULT_MAX_PER_CMD = 2
# 单份样本最多带多少字符（名单帧一般几 KB，够用了）
DEFAULT_MAX_SAMPLE = 6000
# 大帧保留上限：名单是「一帧几百人」，几十万字符很正常。
# 之前固定截 6000 字符，正好把真正的名单帧砍成碎片，
# 所以对「最大的几帧」放开到这么大的完整内容。
#
# 【2026-11-03 再次上调】实测抓到两类超大帧：
#   cmd 99991：游戏下发的「数据表导出」，解压后 446156 / 448299 字符。
#              开头是一长串表名清单（Tb_xxx,字段名;Tb_xxx,字段名;…），
#              **成员数据行在这串表名之后** —— 也就是截 6000 / 20000 字符
#              正好停在「表名清单」末尾，成员行一个都没存下来。
#              这才是「按 31 列权威布局全量扫描 0 命中」的根本原因：
#              不是帧没抓到，是样本存不下。
#   cmd 103/92：全盟成员名单，布局与同源项目 stzbHelper 的 teamuser.go 一致。
# 放到 2MB，保证「表名清单 + 成员数据行」能整帧存下来。
DEFAULT_MAX_SAMPLE_BIG = 2 * 1024 * 1024
# 一个命令号最多采样多少次（同一个命令反复来，超过就不采了）
DEFAULT_MAX_HITS = 12
# 帧超过这个大小不采（图片/资源类）
DEFAULT_MAX_FRAME = 4 * 1024 * 1024


class ProbeCollector:
    """采集未知命令的原始帧样本，准备上报。"""

    def __init__(self, max_per_cmd: int = DEFAULT_MAX_PER_CMD,
                 max_sample: int = DEFAULT_MAX_SAMPLE,
                 max_hits: int = DEFAULT_MAX_HITS,
                 max_frame: int = DEFAULT_MAX_FRAME,
                 max_sample_big: int = DEFAULT_MAX_SAMPLE_BIG) -> None:
        self.max_per_cmd = max_per_cmd
        self.max_sample = max_sample
        self.max_hits = max_hits
        self.max_frame = max_frame
        self.max_sample_big = max_sample_big
        self._lock = threading.Lock()
        self._hits: Dict[int, int] = {}
        self._taken: Dict[int, int] = {}
        self._pending: List[Dict[str, Any]] = []
        # 每个命令号见过的最大帧大小，用来判断「这一帧是不是名单帧」
        self._biggest: Dict[int, int] = {}
        self.total_seen = 0
        self.total_sampled = 0

    # -- 采集 --------------------------------------------------------------

    def offer(self, frame: Any) -> None:
        """把一个「解析器没认领」的帧交给采样器。"""
        cmd = getattr(frame, "cmd", None)
        if cmd is None:
            return
        try:
            cmd = int(cmd)
        except Exception:
            return
        size = int(getattr(frame, "size", 0) or 0)
        if size and size > self.max_frame:
            return
        text = getattr(frame, "text", None)
        if not text:
            try:
                text = frame.json()
                text = json.dumps(text, ensure_ascii=False, separators=(",", ":"))
            except Exception:
                return
        if not isinstance(text, str) or not text:
            return
        with self._lock:
            self.total_seen += 1
            hits = self._hits.get(cmd, 0)
            if hits >= self.max_hits:
                return
            taken = self._taken.get(cmd, 0)
            if taken >= self.max_per_cmd:
                # 名单帧是「一帧几百人」，几十万字符很正常，之前固定截 6000 字符
                # 正好把真正的名单帧砍成碎片。命令号配额满了之后，仍然保留
                # 「这个命令号下最大的一帧」的完整内容 —— 那才是我们要找的东西。
                best = self._biggest.get(cmd, 0)
                if size <= best:
                    return
                for item in self._pending:
                    if item.get("cmd") == cmd and item.get("full"):
                        item["size"] = size
                        item["payloadLen"] = len(text)
                        item["sample"] = text[:self.max_sample_big]
                        self._biggest[cmd] = size
                        return
                # 队列里已经没有这个命令号了，就替换掉最小的那个待上报样本
                self._pending.append({
                    "cmd": cmd,
                    "size": size,
                    "payloadLen": len(text),
                    "sample": text[:self.max_sample_big],
                    "full": True,
                })
                self._biggest[cmd] = size
                return
            self._hits[cmd] = hits + 1
            self._taken[cmd] = taken + 1
            self.total_sampled += 1
            # 第一份样本先截断；如果它比后面的小，后面会替换成完整版。
            # 注意必须打上 full 标记：上面的「配额满了之后替换大帧」逻辑
            # 只认带 full 的条目，早先第一份样本没打这个标记，
            # 于是同一个命令号的大帧永远替换不进去，
            # 成员大帧（cmd 711 解压后 136KB）只能拿到 6000 字符的碎片。
            keep = text[:self.max_sample]
            if size > self._biggest.get(cmd, 0):
                self._biggest[cmd] = size
                keep = text[:self.max_sample_big]
            self._pending.append({
                "cmd": cmd,
                "size": size,
                "payloadLen": len(text),
                "sample": keep,
                "full": size > self.max_sample,
            })
    # -- 取走 --------------------------------------------------------------

    def drain(self) -> List[Dict[str, Any]]:
        """取走待上报的样本（一次一批，别攒太多）。"""
        with self._lock:
            if not self._pending:
                return []
            batch = self._pending[:12]
            self._pending = self._pending[12:]
            return batch

    def stats(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "seen": self.total_seen,
                "sampled": self.total_sampled,
                "cmds": {str(k): v for k, v in sorted(self._taken.items())},
                "pending": len(self._pending),
            }


class ProbeReporter:
    """把样本通过已有的 WebSocket 发给服务端。"""

    def __init__(self, collector: ProbeCollector, send: Any, interval: float = 20.0) -> None:
        self.collector = collector
        self.send = send
        self.interval = interval
        self._last = 0.0
        self._enabled = True

    async def tick(self, force: bool = False) -> int:
        if not self._enabled:
            return 0
        now = time.time()
        if not force and now - self._last < self.interval:
            return 0
        batch = self.collector.drain()
        if not batch:
            self._last = now
            return 0
        self._last = now
        try:
            await self.send(json.dumps({"type": "frameProbe", "items": batch},
                                       ensure_ascii=False))
        except Exception:
            return 0
        return len(batch)

    def disable(self) -> None:
        self._enabled = False
