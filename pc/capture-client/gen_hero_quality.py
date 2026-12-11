# -*- coding: utf-8 -*-
"""
生成 server/hero_quality.json（武将星级表）

数据源：本仓库 reference/heroes/武将.txt（字段 quality，形如 "3-R"）

🔴 表里的 quality 档位比真实星级**低一档**：
    2-UC → 三星   3-R → 四星   4-SR → 五星
取证：1 级地守军（武将 2 级）= 2-UC、6 级地守军 = 3-R、9 级地守军 = 3-R/4-SR；
而玩家主力队伍几乎全是 4-SR。本游戏没有二星武将，所以 2-UC 只能是三星。

用途：城池守军判定 —— 「五级城及以下守军只要包含四星武将」，
即队伍里出现星级 ≤4 的武将（3-R / 2-UC）就判守军，玩家攻城主力全是五星不会误伤。

用法:
    python gen_hero_quality.py [武将.txt]
"""
from __future__ import annotations

import io
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CANDIDATES = [
    os.path.join(os.path.dirname(HERE), "reference", "heroes", "武将.txt"),
    os.path.join(os.path.dirname(os.path.dirname(HERE)), "武将", "武将.txt"),
    r"E:\同盟战斗模拟器 - 副本 - 副本\武将\武将.txt",
]
OUT_JSON = os.path.join(os.path.dirname(HERE), "server", "hero_quality.json")


def find_source(argv):
    if len(argv) > 1:
        return argv[1]
    for p in CANDIDATES:
        if os.path.exists(p):
            return p
    return CANDIDATES[0]


def main():
    path = find_source(sys.argv)
    print("数据源:", path)
    with io.open(path, encoding="utf-8-sig") as fh:
        items = json.load(fh)

    out = {}
    dist = {}
    for it in items:
        hid = it.get("id")
        q = str(it.get("quality") or "")
        m = re.match(r"^(\d)", q)
        if hid is None or not m:
            continue
        star = int(m.group(1)) + 1          # 表内档位 +1 = 真实星级
        out[str(hid)] = star
        dist[star] = dist.get(star, 0) + 1

    os.makedirs(os.path.dirname(OUT_JSON), exist_ok=True)
    with io.open(OUT_JSON, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, separators=(",", ":"))
    print("已写出 %s：%d 条" % (OUT_JSON, len(out)))
    print("星级分布:", dict(sorted(dist.items())))
    print("低星（≤4 星，即四星及以下）共 %d 条" % sum(v for k, v in dist.items() if k <= 4))


if __name__ == "__main__":
    main()

