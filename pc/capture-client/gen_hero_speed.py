# -*- coding: utf-8 -*-
"""
生成 game_hero_speed.py（武将初始速度 / 速度成长表）

数据源：本仓库 reference/heroes/武将.txt
用法:
    python gen_hero_speed.py [武将.txt]
"""
from __future__ import annotations

import io
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CANDIDATES = [
    os.path.join(os.path.dirname(HERE), "reference", "heroes", "武将.txt"),
    os.path.join(os.path.dirname(os.path.dirname(HERE)), "武将", "武将.txt"),
    r"E:\同盟战斗模拟器 - 副本 - 副本\武将\武将.txt",
]
OUT = os.path.join(HERE, "game_hero_speed.py")
# 后端（Node）也要用同一份速度表做阵容指纹，导一份 JSON 过去避免两边各维护一套
OUT_JSON = os.path.join(os.path.dirname(HERE), "server", "hero_speed.json")

HEADER = '''# -*- coding: utf-8 -*-
"""
武将速度表（由 gen_hero_speed.py 从 武将\\\\武将.txt 生成，勿手改）

- HERO_SPEED: 武将编号 -> (名字, 初始速度, 速度成长, 兵种, 国家)

面板速度 = 初始速度 + 速度成长 × (等级 - 1) + 加点 + 装备/宝物/战法加成。

行军速度取队伍里**最慢**的那个武将（玩家确认口径）：
    队伍速度 = 80（基础）+ min(武将面板速度) + 20（疾风营）
反推时 minHeroSpeed = 实测队伍速度 - 100，拿它和本表的理论值比对即可匹配阵容。
加点最多能把最慢武将抬高 390 点（每级 10 点潜力），所以「速度变快」既可能是升级，
也可能是加点，判定逻辑见 server/march_fp.js。

重新生成：python gen_hero_speed.py
"""

from __future__ import annotations

'''


def find_source(argv):
    if len(argv) > 1:
        return argv[1]
    for p in CANDIDATES:
        if os.path.exists(p):
            return p
    return CANDIDATES[0]


def load(path):
    out = {}
    with io.open(path, encoding="utf-8-sig") as fh:
        for item in json.load(fh):
            hid = item.get("id")
            name = (item.get("name") or "").strip()
            if not hid or not name:
                continue
            try:
                spd = float(item.get("speed") or 0)
                grow = float(item.get("speedGrow") or 0)
            except (TypeError, ValueError):
                continue
            if spd <= 0:
                continue
            out[int(hid)] = (name, round(spd, 2), round(grow, 3),
                             (item.get("type") or "").strip(),
                             (item.get("country") or "").strip())
    return out


def main():
    src = find_source(sys.argv)
    table = load(src)
    if not table:
        print("没有可用的武将速度数据：", src)
        sys.exit(2)
    lines = ["HERO_SPEED = {"]
    for hid in sorted(table):
        name, spd, grow, arm, country = table[hid]
        lines.append("    %d: (%s, %s, %s, %s, %s)," % (
            hid, json.dumps(name, ensure_ascii=False), spd, grow,
            json.dumps(arm, ensure_ascii=False), json.dumps(country, ensure_ascii=False)))
    lines.append("}")
    with io.open(OUT, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(HEADER)
        fh.write("\n".join(lines))
        fh.write("\n")
    # 后端用的紧凑 JSON：id -> [名字, 初始速度, 速度成长, 兵种, 国家]
    with io.open(OUT_JSON, "w", encoding="utf-8", newline="\n") as fh:
        json.dump({str(k): list(v) for k, v in sorted(table.items())}, fh,
                  ensure_ascii=False, separators=(",", ":"))
    spd_min = min(v[1] for v in table.values())
    spd_max = max(v[1] + v[2] * 39 for v in table.values())
    print("武将 %d 条 -> %s" % (len(table), OUT))
    print("            -> %s" % OUT_JSON)
    print("（初始速度 %.1f ~ %.1f，40 级理论最高 %.1f）"
          % (spd_min, max(v[1] for v in table.values()), spd_max))


if __name__ == "__main__":
    main()

