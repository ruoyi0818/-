# -*- coding: utf-8 -*-
"""
重新生成 game_heroes.py 里的武将 / 战法名称表

数据源是 本仓库 reference/heroes/武将.txt 与 reference/skills/战法.txt。
txt 里没有的编号（例如赛季武将）沿用表里已有的条目，不会丢。

用法:
    python gen_game_tables.py [武将.txt] [战法.txt]
"""

from __future__ import annotations

import io
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

PROJ = os.path.dirname(HERE)  # 网站主体和数据获取解析工具（capture-client 的父目录）
DEFAULT_HERO = os.path.join(PROJ, "reference", "heroes", "武将.txt")
DEFAULT_SKILL = os.path.join(PROJ, "reference", "skills", "战法.txt")
OUT = os.path.join(HERE, "game_heroes.py")

HEADER = '''# -*- coding: utf-8 -*-
"""
武将 / 战法 名称表（由 gen_game_tables.py 生成，勿手改）

- HERO_NAMES: 武将编号 -> "名字|兵种|国家"
- SKILL_NAMES: 战法编号 -> "战法名|类型"

数据源：本仓库 reference/heroes/武将.txt 与 reference/skills/战法.txt。
重新生成：python gen_game_tables.py
"""

from __future__ import annotations

'''


def load_heroes(path):
    out = {}
    for item in json.load(io.open(path, encoding="utf-8-sig")):
        if item.get("id") and item.get("name"):
            out[int(item["id"])] = "%s|%s|%s" % (
                item["name"], item.get("type") or "", item.get("country") or "")
    return out


def load_skills(path):
    out = {}
    for item in json.load(io.open(path, encoding="utf-8-sig")):
        if item.get("id") and item.get("name"):
            out[int(item["id"])] = "%s|%s" % (item["name"], item.get("type") or "")
    return out


def dump_dict(name, mapping):
    lines = ["%s = {" % name]
    for key in sorted(mapping):
        lines.append("    %d: %s," % (key, json.dumps(mapping[key], ensure_ascii=False)))
    lines.append("}")
    return "\n".join(lines)


def main():
    hero_path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_HERO
    skill_path = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_SKILL

    import game_heroes
    heroes = dict(game_heroes.HERO_NAMES)
    skills = dict(game_heroes.SKILL_NAMES)
    heroes.update(load_heroes(hero_path))
    skills.update(load_skills(skill_path))

    with io.open(OUT, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(HEADER)
        fh.write(dump_dict("HERO_NAMES", heroes))
        fh.write("\n\n")
        fh.write(dump_dict("SKILL_NAMES", skills))
        fh.write("\n")
    print("heroes=%d skills=%d -> %s" % (len(heroes), len(skills), OUT))


if __name__ == "__main__":
    main()
