# -*- coding: utf-8 -*-
"""
游戏「数据表协议」解码器
========================

背景
----
数据获取时发现两类命令构成了一套完整的表协议：

  cmd 99991 —— **表结构清单**。解压后是一大段
                 "Tb_表名,字段1,字段2,…;Tb_表名2,字段1,…;…"
                 实测 394 张表，结构部分约 83KB，**其余 365KB 是数据行**。
  cmd 90005 —— **表数据行**。形态是
                 [2, "Tb_表名", [列号, 值, 列号, 值, …], …]
                 列号指向该表结构里的第几个字段。

这两者配对就能把「列号」翻译成「字段名」，于是
**同盟成员的贡献/势力/武勋等指标能按字段名精确取出来**，
不再靠猜下标。

为什么以前看不到
----------------
历史探针样本按 6000 / 20000 / 400000 字符截断，
而 cmd 99991 解压后有 446156 字符 —— 截断点正好落在
「表结构清单」末尾，表数据行一行都没存下来。
所以「按 31 列权威布局全量扫描」永远是 0 命中。

这里的做法
----------
1. 先用 cmd 99991 的结构清单建 {表名: [字段名, …]} 映射；
2. 再把 cmd 90005 的数据行按映射还原成 {字段名: 值}；
3. 找出含成员指标字段的表，交给上层按字段名取值。

结构清单缺失时（还没抓到 99991）也能用：这时退化成
「按 stzbHelper 权威布局（下标）取值」的旧路径。
"""

from __future__ import annotations

import re
from typing import Any, Dict, List, Optional, Tuple

# 表结构清单里的单表定义：Tb_名字,字段,字段,…
_TABLE_DEF_RE = re.compile(r'(Tb_[A-Za-z0-9_]+)((?:,[A-Za-z0-9_]+)*)')

# 成员指标相关的字段名（不同版本可能带前缀，这里用包含匹配）
_MEMBER_FIELD_HINTS = (
    "contribute", "contribution", "power", "wu", "group", "join",
    "union", "member", "role_name", "nick", "name",
)

# 同盟成员表候选（表名里带这些词的）
_ALLIANCE_TABLE_HINTS = (
    "union", "member", "team", "guild", "alliance",
)


def parse_table_schema(text: str) -> Dict[str, List[str]]:
    """从结构清单文本解析出 {表名: [字段名, …]}。

    清单是一整段 "Tb_a,x,y;Tb_b,x;…"，
    但也可能被拆成多段或夹在别的 JSON 里，所以按正则全局扫，
    不依赖整体能解析成 JSON。
    """
    schema: Dict[str, List[str]] = {}
    if not text:
        return schema
    for m in _TABLE_DEF_RE.finditer(text):
        name = m.group(1)
        fields = [f for f in m.group(2).split(",") if f]
        if not fields:
            continue
        # 同名表以字段更多的那份为准（后到的通常是完整版）
        if name not in schema or len(fields) > len(schema[name]):
            schema[name] = fields
    return schema


def _iter_table_rows(obj: Any, depth: int = 0):
    """在任意嵌套结构里找出 [?, 表名, [列号,值,…]] 形态的数据行。"""
    if depth > 6:
        return
    if isinstance(obj, list):
        if (len(obj) >= 3 and isinstance(obj[1], str)
                and obj[1].startswith("Tb_") and isinstance(obj[2], list)):
            yield obj
        for x in obj:
            for row in _iter_table_rows(x, depth + 1):
                yield row
    elif isinstance(obj, dict):
        for v in obj.values():
            for row in _iter_table_rows(v, depth + 1):
                yield row


def decode_table_row(row: List[Any], schema: Dict[str, List[str]]) -> Dict[str, Any]:
    """把一条 [?, 表名, [列号,值,…]] 还原成 {字段名: 值}。"""
    name = row[1]
    fields = schema.get(name) or []
    out: Dict[str, Any] = {}
    pairs = row[2]
    if not isinstance(pairs, list):
        return out
    for i in range(0, len(pairs) - 1, 2):
        col = pairs[i]
        val = pairs[i + 1]
        if not isinstance(col, int):
            continue
        key = fields[col] if 0 <= col < len(fields) else ("col%d" % col)
        out[key] = val
    out["__table__"] = name
    return out


def find_member_tables(schema: Dict[str, List[str]]) -> List[Tuple[str, List[str]]]:
    """找出可能装同盟成员指标的表。"""
    hits = []
    for name, fields in schema.items():
        low = name.lower()
        if not any(h in low for h in _ALLIANCE_TABLE_HINTS):
            continue
        matched = [f for f in fields
                   if any(h in f.lower() for h in _MEMBER_FIELD_HINTS)]
        if matched:
            hits.append((name, fields))
    return hits


class TableProtocolDecoder:
    """攒结构清单 + 解数据行。"""

    def __init__(self) -> None:
        self.schema: Dict[str, List[str]] = {}
        self.rows: List[Dict[str, Any]] = []
        self._seen_tables: set = set()

    # -- 结构 ---------------------------------------------------------------

    def offer_schema(self, text: str) -> int:
        """吃进一段结构清单，返回新增的表数。"""
        if not text:
            return 0
        before = len(self.schema)
        for name, fields in parse_table_schema(text).items():
            if name not in self.schema or len(fields) > len(self.schema[name]):
                self.schema[name] = fields
        return len(self.schema) - before

    # -- 数据 ---------------------------------------------------------------

    def offer_rows(self, obj: Any) -> List[Dict[str, Any]]:
        """吃进一批数据行，返回还原成字段名的行列表。"""
        out = []
        for raw in _iter_table_rows(obj):
            decoded = decode_table_row(raw, self.schema)
            if not decoded:
                continue
            key = (decoded.get("__table__"), id(raw))
            out.append(decoded)
        if out:
            self.rows.extend(out)
        return out

    def summary(self) -> Dict[str, Any]:
        return {
            "tables": len(self.schema),
            "rows": len(self.rows),
            "memberTables": [n for n, _ in find_member_tables(self.schema)],
        }
