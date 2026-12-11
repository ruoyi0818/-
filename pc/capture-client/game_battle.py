# -*- coding: utf-8 -*-
"""
战报武将 / 战法解析
====================

把 cmd 92 战报详情里的字符串字段拆成武将明细，口径逐条照抄旧版
alliance-ops.jar（BattleReportDataService），保证网页上看到的和旧版一致：

* attack_all_hero_info / defend_all_hero_info
      "武将编号,等级,满兵,剩余兵,损兵;…"
      两个阵营的武将表都是 大营、中军、前锋 顺序；守方输出时倒过来，
      页面上的顺序是 前锋、中军、大营。
* all_skill_info
      "位置,战法1编号,1级,战法2编号,2级,战法3编号,3级;…"
      位置 1/2/3 = 攻方 大营/中军/前锋，4/5/6 = 守方 前锋/中军/大营。
* attacker_gear_info / defender_gear_info
      "宝物编号,等级,属性编号;…"
      攻方从第 2 条开始对上三个武将，守方从第 1 条开始对上。
* attack_advance / defend_advance
      "进阶1,…,进阶6;…"
      攻方从第 2 条开始对上，守方从第 1 条开始对上。
* all_exp
      "经验,武勋;…"共 6 段，位置口径同 all_skill_info。
      第一段是战后逐将经验（逐将战功/输出贡献的代理量）；
      第二段同一方三将相同，就是这一方的**武勋**：实测与该方杀敌数
      相关系数 0.98（守方）/0.83（攻方），对方无武将时为 0，
      数值在杀敌数的 2.3~4.0 倍之间浮动。
* attack_attr_add / defend_attr_add
      "攻,防,谋,速,攻城;…"三行按武将表顺序（大营、中军、前锋，双方同向），
      内部刻度 1 点 = 100。列序由全库相关性定出（每列与同名面板属性的相关性最高，攻城列 0.973）。
      口径已用 538 个「武将编号+等级」组合对模拟器属性表反证：
      该值 = 成长部分 grow*(等级-1) + 加点，**不含武将初始属性**，
      每个武将每一维的（观测值 - grow*(等级-1)）最小值恒为 0、从不为负，
      攻城列的差值全部为 0（游戏里攻城不能加点），其余四维按玩家不同呈 5/10 的台阶变化。
      所以前端可用「观测值 - 表内成长」直接还原玩家的真实加点。
* attack_hero_type / defend_hero_type
      四段兵种编号：攻方 "0,大营,中军,前锋,"，守方 "前锋,中军,大营,0"
      （守方向量和属性表相反，已按武将名逐条核对）。
      编号 = 兵种序号 * 10 + 兵系（1弓 2步 3骑 4器），只有个位表示未转职。
* attack_hero_type_advance
      与 hero_type 同结构的 0/1 标记，1 = 已转高级兵种。
* mvp_svp_pos
      "MVP位置,SVP位置"，原样透传；实测 MVP 不是经验最高的一档，只作展示。
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from game_affix import AFFIX_NAMES, AFFIX_RULES, AFFIX_TEMPLATES
from game_baowu import TREASURES
from game_heroes import HERO_NAMES, SKILL_NAMES

# 武将位置（武将表、宝物表、进阶表的排列顺序）
POSITIONS = ("大营", "中军", "前锋")

# all_skill_info 里各位置对应的编号
SKILL_POS_ATTACK = (1, 2, 3)
SKILL_POS_DEFEND = (6, 5, 4)

# hero_type 编号 = 兵种序号 * 10 + 兵系（个位）
TROOP_SYSTEM = {1: "弓", 2: "步", 3: "骑", 4: "器"}
# 个位数就是本系基础兵种
TROOP_BASIC = {1: "弓兵", 2: "步兵", 3: "骑兵", 4: "器械"}
# 前 11 条是 1815 封历史战报里能唯一对上的编号。
# 【2026-12-01】其余用「兵种编号 ↔ 武将」统计补齐（同 server/troop_dict.js、game_march.py）：
#   33→弓骑兵  42→藤甲兵  52→蛮兵  153→西凉铁骑(马超)  173→木牛流马(姜维)
#   41/51/61/62/81/92/93/101/102/103/131/141/142/162/163 游戏字典只有兵系没有名字，
#   按「兵系 + 编号」显示（troopLabel），不猜。
TROOP_NAMES = {
    11: "长弓兵", 21: "弩兵", 31: "死士",
    12: "重步兵", 22: "长枪兵", 32: "禁卫", 172: "白衣死士",
    13: "重骑兵", 23: "轻骑兵", 43: "铁骑兵", 53: "象兵",
    33: "弓骑兵", 42: "藤甲兵", 52: "蛮兵",
    153: "西凉铁骑", 173: "木牛流马",
}

# 兵种编号 → 兵系（游戏 code_dict d:b:troopSys 的 34 条，权威）
TROOP_SYS_BY_CODE = {
    1: "弓", 2: "步", 3: "骑",
    11: "弓", 12: "步", 13: "骑", 21: "弓", 22: "步", 23: "骑",
    31: "弓", 32: "步", 33: "骑", 41: "弓", 42: "步", 43: "骑",
    51: "弓", 52: "步", 53: "骑", 61: "弓", 62: "步", 81: "弓",
    92: "步", 93: "骑", 101: "弓", 102: "步", 103: "骑",
    131: "弓", 141: "弓", 142: "步", 153: "骑", 162: "步", 163: "骑",
    172: "步", 173: "骑",
}

# attr_add 的列序，与模拟器 STAT_KEYS 同向
ATTR_KEYS = ("attack", "def", "ruse", "speed", "siege")
ATTR_LABELS = ("攻击", "防御", "谋略", "速度", "攻城")

# 武将立绘
HERO_URL = ("https://g0.gph.netease.com/ngsocial/community/stzb/cn/cards/cut/"
            "card_medium_%d.jpg?gameid=g10")


def to_int(value: Any, default: int = 0) -> int:
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    try:
        return int(float(str(value).strip()))
    except (TypeError, ValueError):
        return default


def _rows(text: Optional[str]) -> List[List[str]]:
    """把 "a,b,c;d,e,f;" 拆成 [[a,b,c],[d,e,f]]。"""
    if not text:
        return []
    out: List[List[str]] = []
    for part in text.split(";"):
        if not part:
            continue
        out.append(part.split(","))
    return out


def _split(text: str, sep: str) -> List[str]:
    """等价 Java 的 String.split：尾部的空串会被丢掉。"""
    parts = text.split(sep)
    while parts and parts[-1] == "":
        parts.pop()
    return parts


def _format(template: str, value: str) -> str:
    """等价 Java String.format(template, value)，但容忍模板里的裸 % 。"""
    out: List[str] = []
    index = 0
    length = len(template)
    while index < length:
        char = template[index]
        if char != "%":
            out.append(char)
            index += 1
            continue
        if index + 1 >= length:
            out.append("%")
            break
        nxt = template[index + 1]
        if nxt == "%":
            out.append("%")
            index += 2
        elif nxt == "s":
            out.append(str(value))
            index += 2
        else:
            out.append("%")
            index += 1
    return "".join(out)


def attr_text(gear_id: int, attr: int) -> Optional[str]:
    """宝物属性编号 -> 词条说明，口径同旧版 DanWeiUtil.getBusxInfo。

    属性编号 = 词条组编号 * 100 + 档位，词条组再跟宝物编号一起定位词条。
    """
    if attr is None or attr < 100:
        return None
    group = attr // 100
    tier = attr % 100
    name = AFFIX_NAMES.get((gear_id, group))
    if name is None:
        return None
    rules = AFFIX_RULES.get(name)
    template = AFFIX_TEMPLATES.get(name)
    if rules is None or template is None:
        return None
    values = _split(rules, ",")
    if not values:
        return None
    value = values[tier % len(values)]
    parts = _split(value, "#_#")
    if len(parts) > 1:
        return "%s|%s|%s" % (name, parts[1], _format(template, parts[0]))
    return "%s|%s" % (name, _format(template, value))


def parse_skills(text: Optional[str]) -> Dict[int, List[int]]:
    """all_skill_info -> {位置: [战法1编号,1级,战法2编号,2级,战法3编号,3级]}。"""
    table: Dict[int, List[int]] = {}
    for row in _rows(text):
        if len(row) < 7:
            continue
        table[to_int(row[0])] = [to_int(row[1]), to_int(row[2]), to_int(row[3]),
                                  to_int(row[4]), to_int(row[5]), to_int(row[6])]
    return table


def parse_exp(text: Optional[str]) -> List[Tuple[int, int]]:
    """all_exp -> [(经验, 武勋)] 按位置 1..6 排列，缺的补 0。

    每段形如 "116266,7890"。第一段是逐将战后经验；第二段在同一方三将之间
    相同，就是这一方的武勋（与该方杀敌数相关系数 0.83~0.98，对方无武将时为 0）。
    段序 1/2/3=攻方 大营/中军/前锋、4/5/6=守方 前锋/中军/大营，
    已用 121 帧历史战报的「逐将经验 vs 逐将战损」相关性反证过：
    攻方 r=+0.21（倒序 -0.20）、守方 r=+0.06（倒序 -0.08）。
    """
    out: List[Tuple[int, int]] = [(0, 0)] * 6
    for index, row in enumerate(_rows(text)[:6]):
        if row:
            out[index] = (to_int(row[0]), to_int(row[1]) if len(row) > 1 else 0)
    return out


def parse_attrs(text: Optional[str]) -> List[Dict[str, float]]:
    """attack_attr_add / defend_attr_add -> 每个位置的实战五维（单位：点）。

    协议里 1 点记成 100，所以除以 100。三行依次对应武将表顺序，
    攻守同向，不需要倒过来。
    """
    out: List[Dict[str, float]] = []
    for row in _rows(text):
        values = [to_int(value) for value in row[:5]]
        while len(values) < 5:
            values.append(0)
        out.append({key: round(value / 100.0, 2) for key, value in zip(ATTR_KEYS, values)})
    return out


def parse_hero_type(type_text: Optional[str], advance_text: Optional[str],
                    attacker: bool) -> List[Dict[str, Any]]:
    """hero_type / hero_type_advance -> 每个位置的实战兵种。

    攻方四段是 "0,大营,中军,前锋,"，守方是 "前锋,中军,大营,0"，
    所以守方要按 2-index 取；属性表（attr_add、武将表）不需要反向。
    """
    types = _rows(type_text)
    advances = _rows(advance_text)
    flat_t = types[0] if types else []
    flat_a = advances[0] if advances else []
    out: List[Dict[str, Any]] = []
    for index in range(3):
        slot = index + 1 if attacker else 2 - index
        code = to_int(flat_t[slot]) if slot < len(flat_t) else 0
        system = (TROOP_SYS_BY_CODE.get(code) or TROOP_SYSTEM.get(code % 10)) if code else None
        name = TROOP_NAMES.get(code) or ((system + "兵") if system and code < 10 else None)
        out.append({
            "troopCode": code,
            "troopName": name,
            # 知道名字给名字；只知道兵系给「骑兵(62)」，前端不再只有空白
            "troopLabel": name or ((system + "兵(%d)" % code) if system else ("兵种(%d)" % code if code else None)),
            "troopSystem": system,
            "troopAdvance": to_int(flat_a[slot]) if slot < len(flat_a) else 0,
        })
    return out


def parse_mvp_svp(text: Optional[str]) -> Tuple[int, int]:
    """mvp_svp_pos -> (MVP 位置, SVP 位置)，协议里 0 表示没有。"""
    parts = _rows(text)
    flat = parts[0] if parts else []
    return (to_int(flat[0]) if len(flat) > 0 else 0,
            to_int(flat[1]) if len(flat) > 1 else 0)


def _hero(skill: Optional[List[int]], gear: Optional[List[str]],
          advance: Optional[List[str]]) -> Dict[str, Any]:
    skill = skill or [0, 0, 0, 0, 0, 0]
    gear = gear or ["0", "0", "0"]
    advance = advance or ["0", "0", "0", "0", "0", "0"]
    gear_id = to_int(gear[0])
    gear_level = to_int(gear[1]) if len(gear) > 1 else 0
    attr = to_int(gear[2]) if len(gear) > 2 else 0
    hero: Dict[str, Any] = {
        "skill1Id": skill[0], "skill1Name": SKILL_NAMES.get(skill[0]), "skill1Lv": skill[1],
        "skill2Id": skill[2], "skill2Name": SKILL_NAMES.get(skill[2]), "skill2Lv": skill[3],
        "skill3Id": skill[4], "skill3Name": SKILL_NAMES.get(skill[4]), "skill3Lv": skill[5],
        "gearId": gear_id,
        "gearName": TREASURES.get(gear_id),
        "gearLevel": gear_level,
        "attr": attr,
        "attrName": attr_text(gear_id, attr) if gear_id else None,
    }
    for i in range(6):
        hero["a%d" % (i + 1)] = to_int(advance[i]) if len(advance) > i else 0
    return hero


def parse_side(heroes_text: Optional[str], gear_text: Optional[str],
               advance_text: Optional[str], skills: Dict[int, List[int]],
               attacker: bool, exps: Optional[List[Tuple[int, int]]] = None,
               attrs: Optional[List[Dict[str, float]]] = None,
               troops: Optional[List[Dict[str, Any]]] = None) -> List[Dict[str, Any]]:
    """一方武将列表。

    attacker=True 时按 攻方 的下标规则（宝物/进阶从第 2 条起），
    attacker=False 时按 守方 的下标规则（从第 1 条起），并且输出倒序。
    attrs / troops 已经按 大营、中军、前锋 排好，直接按 index 取。
    """
    heroes = _rows(heroes_text)
    gears = _rows(gear_text)
    advances = _rows(advance_text)
    skill_pos = SKILL_POS_ATTACK if attacker else SKILL_POS_DEFEND
    offset = 1 if attacker else 0
    exps = exps or [(0, 0)] * 6
    attrs = attrs or []
    troops = troops or []

    out: List[Dict[str, Any]] = []
    for index, row in enumerate(heroes):
        if len(row) < 3:
            continue
        hero_id = to_int(row[0])
        hero: Dict[str, Any] = {
            "posName": POSITIONS[index] if index < len(POSITIONS) else "",
            "level": to_int(row[1]),
            "id": hero_id,
            "url": HERO_URL % hero_id,
            "name": HERO_NAMES.get(hero_id),
            "fullSoldier": to_int(row[2]),
            "curSoldier": to_int(row[3]) if len(row) > 3 else 0,
            "siSoldier": to_int(row[4]) if len(row) > 4 else 0,
        }
        hero.update(_hero(skills.get(skill_pos[index]) if index < len(skill_pos) else None,
                          gears[index + offset] if index + offset < len(gears) else None,
                          advances[index + offset] if index + offset < len(advances) else None))
        # 经验按 all_skill_info 的位置口径对上人；战功占比用
        if index < len(skill_pos):
            hero["exp"] = exps[skill_pos[index] - 1][0] if skill_pos[index] - 1 < len(exps) else 0
        if index < len(attrs):
            hero["attrs"] = attrs[index]
        if index < len(troops):
            hero.update(troops[index])
        out.append(hero)

    if not attacker:
        out.reverse()
    return out


def side_merit(exps: List[Tuple[int, int]], attacker: bool) -> int:
    """一方的武勋 = all_exp 第二段里该方三将共同的那个值。"""
    positions = SKILL_POS_ATTACK if attacker else SKILL_POS_DEFEND
    values = [exps[pos - 1][1] for pos in positions if pos - 1 < len(exps)]
    return max(values) if values else 0


# 战报里能定出来的场景/规则字段：只登记字段本身，代号含义没有确认过就不猜名字
EXTRA_FIELDS = (
    ("fight_type", "fightType"),
    ("res_type", "resType"),
    ("city_type", "cityType"),
    ("battle_scenes", "battleScenes"),
    ("wid", "wid"),
    ("block_id", "blockId"),
    ("is_ai", "isAi"),
    ("npc", "isNpc"),
    ("garrison", "garrison"),
    ("in_night_mode", "nightMode"),
    ("weather", "weather"),
    ("blind", "blind"),
    ("rob", "rob"),
    ("bandit", "bandit"),
    ("press_attack", "pressAttack"),
    ("huangjin_convert", "huangjinConvert"),
    ("tech_quan_xiang_effect", "techQuanXiang"),
    ("tech_jian_jun_effect", "techJianJun"),
    ("machine_effect", "machineEffect"),
    ("ship_effect", "shipEffect"),
    ("attack_army_group", "attackArmyGroup"),
    ("defend_army_group", "defendArmyGroup"),
    ("nation_member_union_info", "nationInfo"),
    ("attack_base_heroid", "attackBaseHeroId"),
    ("defend_base_heroid", "defendBaseHeroId"),
    ("attack_base_level", "attackBaseLevel"),
    ("defend_base_level", "defendBaseLevel"),
    ("attack_fight_event_count", "attackFightEventCount"),
    ("defend_fight_event_count", "defendFightEventCount"),
    ("attack_fight_event_facade", "attackFightEventFacade"),
    ("defend_fight_event_facade", "defendFightEventFacade"),
    ("attacker_xwc", "attackerXwc"),
    ("defender_xwc", "defenderXwc"),
    ("attacker_gongxun", "attackerGongxun"),
    ("defender_gongxun", "defenderGongxun"),
    ("military", "military"),
    ("reference_count", "referenceCount"),
    ("extra_result", "extraResult"),
)


def parse_extra(detail: Dict[str, Any]) -> Dict[str, Any]:
    """把没解析过但确实带值的场景字段原样收下来，空/0 的不占体积。

    土地三要素（场景包里能拿到的部分）：
    * wid        —— 地格编号，x*10000+y，这里额外解出 landX/landY
    * resType    —— 资源类型编码（原值透传，含义未确认就不猜名字）
    * cityType   —— 地块/建筑类型编码
    地块「等级」(new_level) 属于 Tb_land_reclamation 表，战报详情里不下发，
    只在场景表协议帧真正下发该表列时由 game_tableproto 侧解析，别在这里伪造。
    """
    out: Dict[str, Any] = {}
    for key, name in EXTRA_FIELDS:
        if key not in detail:
            continue
        value = detail.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            if value:
                out[name] = value
        elif isinstance(value, str):
            if value.strip():
                out[name] = value.strip()
    # 土地坐标：wid = x*10000 + y（与服务端 widToXY / battlefield_exec.coordsOf 同口径）
    wid = out.get("wid")
    if wid:
        try:
            w = int(wid)
            if w > 10000:
                out["landX"] = w // 10000
                out["landY"] = w % 10000
        except (TypeError, ValueError):
            pass
    return out


def parse_battle(detail: Dict[str, Any]) -> Dict[str, Any]:
    """战报详情 -> 攻守双方武将明细、剩余兵力、双方武勋与场景附加信息。"""
    skills = parse_skills(detail.get("all_skill_info"))
    exps = parse_exp(detail.get("all_exp"))
    mvp_pos, svp_pos = parse_mvp_svp(detail.get("mvp_svp_pos"))
    attack = parse_side(detail.get("attack_all_hero_info"), detail.get("attacker_gear_info"),
                        detail.get("attack_advance"), skills, True, exps,
                        parse_attrs(detail.get("attack_attr_add")),
                        parse_hero_type(detail.get("attack_hero_type"),
                                        detail.get("attack_hero_type_advance"), True))
    defend = parse_side(detail.get("defend_all_hero_info"), detail.get("defender_gear_info"),
                        detail.get("defend_advance"), skills, False, exps,
                        parse_attrs(detail.get("defend_attr_add")),
                        parse_hero_type(detail.get("defend_hero_type"),
                                        detail.get("defend_hero_type_advance"), False))
    extra = parse_extra(detail)
    extra["attackMerit"] = side_merit(exps, True)
    extra["defendMerit"] = side_merit(exps, False)
    return {
        "attackHeroInfo": attack,
        "defendHeroInfo": defend,
        "attackNow": sum(hero["curSoldier"] for hero in attack),
        "defendNow": sum(hero["curSoldier"] for hero in defend),
        "allExp": detail.get("all_exp") or None,
        "mvpSvpPos": "%d,%d" % (mvp_pos, svp_pos) if (mvp_pos or svp_pos) else None,
        "attackMerit": extra["attackMerit"] or None,
        "defendMerit": extra["defendMerit"] or None,
        "battleExtra": extra or None,
    }
