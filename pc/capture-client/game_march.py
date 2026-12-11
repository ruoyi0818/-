# -*- coding: utf-8 -*-
"""
5028 行军广播解码（战场实时监控）
==============================

同类工具的战场实时监控靠抓「5028 协议」——服务器周期性广播场上的
行军队（玩家、同盟、出发/目标坐标、大营/中军/前锋阵容、行军状态）。

**cmd 号已确认为 5028**（2026-10-29 真实对局样本 + 后端日志 `5028x1` 双重印证）。

payload 形态（真实样本，401 字节）
--------------------------------
5028 是一张「分表快照」，顶层是定长数组，每个下标是一张表（表内是
`{"<主键>": [变长字段数组]}`，没数据的表就是 `{}` / `[]`）：

    payload[1]  = 玩家表  {mainId: [名字, 角色ID, 同盟ID, ... , [同盟ID, 职位, 同盟名], ...]}
    payload[6]  = 部队表  {marchId: [状态, mainId, 出发坐标, 目标坐标, 出发时间,
                                    到达时间, ... , "武将卡串", "兵种串", ... , 空闲时刻, ...]}

真实样本（清庭 / 耀丨山河无恙 / 13099 / 93103711）已把下标钉死在下面的 `TBL_*` /
`I_*` 常量里；`python game_march.py explain '<payload>'` 可以打印一份「下标 → 含义」
对照表，后续再拿到新变体时先 explain 再改常量即可。

坐标口径：拼接整数「后 4 位是 y、前面是 x」（同 game_mapper.P_MAIN_CITY），
如 `9490359` → `949,0359`。

行军速度（5028 没有速度字段，用几何+时间反推）
----------------------------------------------
玩家确认的口径（2026-10-29）：
- 60 速度 = 每小时走 60 格 → **速度值就是「格/小时」**，可直接与武将面板速度比
- 行军走**直线**，允许斜线 → 距离 = √(dx²+dy²)，**不是**曼哈顿
- 队伍速度 = 80（基础）+ min(武将速度) + 20（疾风营）
- 界面把距离向上取整到 0.1 格（真值 3.6056 → 显示 3.7）

实测两份对局截图互验：136 速走 136.1 格用 3592s（136.4 格/时）、
136 速走 3.6 格用 95s，均吻合。本帧 `949,0359→952,0357` 直线 3.61 格、
82 秒 → **158.3 格/时 → 最慢武将 58.3 速**，落在正常武将速度区间内。

时间戳判别：部队表 [4] 与 [23] 都是 unix 秒，只有 [4] 当出发时间才推出物理可行的速度
（用 [23] 得 37.3 格/时，比「基础 80 + 疾风 20」的硬下限还低）→ [23] 是队伍上一段空闲时刻。

尚未能从 5028 单独拿到的
----------------------
- 阵容**武将名**：payload 只给卡牌 ID 串（样本 `101174,0;0,0;0,0;`），而本地
  `game_heroes.HERO_NAMES` 是「武将编号」表（100xxx/102xxx/130xxx/132xxx 段），
  卡牌 ID 段（101xxx）对不上 → 先显示 `#101174`，等补到卡牌表再映射成名字。
- 单场**耐久下降**：5028 正文没有该字段（战报 cmd 92 也没有）。
- `team_id: 126900201,981205,981251,981215,0` 这种「队伍五槽位 ID」不在本帧里，
  应来自出征前的队伍/编队帧，需另抓一帧对齐。

用法：
  python game_march.py explain payload.json    # 打印表结构下标对照（真实样本）
  python game_march.py decode  payload.json    # 解出一条广播 -> 行军队列表
  python game_march.py push    payload.json [http://127.0.0.1:3000] [--now]
                                               # 解完直接推给后端（--now 把时间平移到当前，
                                               # 没开游戏也能在网页「战场监控」看到实时倒计时）
  python game_march.py scan    raw-frames/raw-2026xxxx.jsonl   # 扫样本，找候选 cmd
"""

from __future__ import annotations

import base64
import json
import math
import re
import sys
import time
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

# ---- 行军广播 cmd 号（真实对局已确认 5028，可在 config.json 的 march_cmd 覆盖）----
DEFAULT_CMD: Optional[int] = 5028
CMD_MARCH: Optional[int] = DEFAULT_CMD
# 当前副本名（config.json 的 dungeon 注入）。只有「铁城雄兵」会让夜间减半失效。
CURRENT_DUNGEON: Optional[str] = None


def set_cmd(cmd: Any) -> None:
    """由 config.json 的 march_cmd 覆盖 5028（留空/None 回落到默认）。"""
    global CMD_MARCH
    try:
        v = int(cmd)
    except (TypeError, ValueError):
        CMD_MARCH = DEFAULT_CMD
        return
    CMD_MARCH = v if v > 0 else DEFAULT_CMD


def set_dungeon(name: Any) -> None:
    """由 config.json 的 dungeon 覆盖副本名（铁城雄兵不享夜间减半）。"""
    global CURRENT_DUNGEON
    s = str(name).strip() if name else ""
    CURRENT_DUNGEON = s or None

# ---- 5028 分表下标（2026-10-29 真实样本校准）----
TBL_PLAYER = 1          # 玩家表
TBL_TEAM = 6            # 部队表（全场队伍：行军中 + 原地驻守/停留）
# 据点表（要塞/建筑），key = 坐标（如 7300542 → 730,0542）。
# 子键 "0" = 完整主记录（己方/同盟可见），"2" = 摘要（多为敌方，只有状态码数组）。
TBL_POINT = 14

# 据点主记录（子键 "0"）字段下标（2026-11-22 两条真实样本校准，未确认的只透传不解释）
I_PT_TYPE = 0           # 类型码（样本 4 = 要塞，其余未确认 → 原值透传）
I_PT_LEVEL = 1          # 等级/档位（样本 1）
I_PT_OWNER = 2          # 所属玩家 mainId（= 玩家表 key，可用于关联名字/同盟）
I_PT_TS = 4             # unix 秒
I_PT_NAME = 6           # 据点名（玩家可改名，样本「后备要塞」）
I_PT_FROM_TS = 10       # 生效起（样本与 [11] 差 8000s）
I_PT_TO_TS = 11         # 生效止

# 玩家表字段下标
I_PLAYER_NAME = 0       # "清庭"
I_PLAYER_ROLE_ID = 1    # 9310371（角色唯一 ID，marchId = 角色ID*10 + 队伍序号）
I_PLAYER_UNION_ID = 2   # 1004
I_PLAYER_UNION_BOX = 12  # [1004, 0, "耀丨山河无恙"] → [同盟ID, 职位, 同盟名]

# 部队表字段下标
I_STATUS = 0            # 1 = 行军中
I_MAIN_ID = 1           # 13099（= 玩家表主键）
I_FROM = 2              # 9490359 → 949,0359
I_TO = 3                # 9520357 → 952,0357
I_TS_A = 4              # 时间戳 A（实测=出发时间，见 _resolve_times）
I_ARRIVE = 5            # 到达时间（unix 秒）
# [10] 队伍锚点坐标＝「上一站 / 驻地」。真实帧 12 支队伍的实测规律：
#   code=1/2 → 锚点 == 出发地（从驻地出发，去程）
#   code=4   → 锚点 == 目标地（回驻地，回程＝撤退）
#   code=5   → 出发 == 目标 == 锚点（原地不动＝驻守，没有行军时间）
I_ANCHOR = 10
I_CARDS = 15            # "卡牌ID,等级;..." 三个槽位（大营/中军/前锋）
I_SEATS = 16            # "槽位,兵种编号;..." 三个阵位兵种（真实 "1,11;1,21;2,12;"，个位=兵系）
I_TS_B = 23             # 时间戳 B（实测=队伍上一段空闲时刻，**不是**出发时间）

# ---- 行军速度口径（玩家确认 2026-10-29）----
#   60 速度 = 每小时走 60 格 → 速度值 = 格/小时
#   行军走直线（允许斜线）→ 距离 = √(dx²+dy²)，不是曼哈顿
#   队伍速度 = 80（基础）+ min(武将速度) + 20（疾风营）
SPEED_BASE = 80         # 基础行军速度
SPEED_JF = 20           # 疾风营加成
SPEED_MIN = 95          # 物理下限（80+20=100，留 5 格容差）→ 低于此的时长解读一定错了
# 物理上限：面板速度 = 80 + 20 + 最慢武将速度。武将表（394 条）40 级理论最高 211，
# 再加加点/宝物，单队上限约 80+20+230 = 330；调动的 ×3、加速的 ×1.43 都在这之上，
# 所以要靠「倍率折算」而不是「绝对上限」来判异常。
SPEED_MAX = 330

# ---- 政令加速（实测标定，2026-10-29 二次修正）----
# ★ 关键前提：面板速度是**带小数**的（宝物/兵种加成会给出 .16 这种尾数）。
#   例：最慢武将 100.16 → 队伍 200.16（+80 基础 +20 疾风营）。
#   面板 UI 只显示到整数/一位，肉眼记成「200 速」，于是「400 格 ÷ 200 = 2:00:00」永远对不上：
#   400 ÷ 200.16 × 3600 = 7194.2s → 正是实测的 1:59:54（7194s）。差 6 秒全在这 0.16 上。
#
# 实测 A（本次，自洽度最高，用它标定）：
#   900 格 / 16187s（4:29:47）→ 200.166 格/时 = 100.16 + 80 + 20   ✓ 误差 0.006
#   同队开加速 11330s（3:08:50）→ 285.966 格/时
#   16187.05 × 0.7 = 11330.9s → **时长 ×0.7（减 30%）**，倍率 = 1/0.7 = 1.42857 ✓ 误差 0.9s
#
# 实测 B（早先，只有整数口径）：400 格 / 7194s → 200.166 ✓（印证 A 的速度）；
#   同队开加速 **1:23:55（5035s）** → 7194.24 × 0.7 = 5035.97，floor 到秒正是 5035 ✓
#   （一度误记成 1:25:55 才推出 ×1.4，已更正）。两组不同距离的加速队反推速度都是 286.0 格/时，
#   说明倍率固定是 1.4286，不是时长取整的巧合。
#
# 注意：加速后的时长本来就写在 5028 的 arriveAt 里，**反推速度不需要建模**，
#       这个常量只用来把「加速后的实测速度」折算回面板速度，供阵容匹配用。
SPEED_BOOST_RATIO = 1 / 0.7    # = 1.428571，等价于「行军时长 -30%」

# ---- 行军类型与倍率（玩家口径 2026-10-29 晚 + 实测数据双向印证）----
#
# 实测印证（182 条真实 5028 记录 × 已知阵容反推理论速度，比值分布）：
#   比值 ≈ 1.00（69 条）→ 正常出征       ← 主峰，公式「队伍速度 = 最慢武将 + 100」成立
#   比值 ≈ 1.43（多条 1.43~1.51）→ 政令加速
#   比值 = 3.01（秦乄大将军 172.1→518.4）→ **调动 ×3** 的铁证
#   比值 ≈ 3.9~4.9（3 条）→ 调动 + 加速（3 × 1.4286 = 4.286）
#
# 400 格 / 900 格两组政令加速标定：时长 ×0.7，倍率 1/0.7 = 1.42857。
TRANSFER_RATIO = 3.0           # 调动（往自己的城/要塞运兵）速度 ×3，且**可以再叠加速**
NIGHT_RATIO = 0.5              # 夜间出发速度减半
NIGHT_FROM_HOUR = 0            # 00:00
NIGHT_TO_HOUR = 6              # 06:00（含 6 点前）
NIGHT_EXEMPT_DUNGEON = "铁城雄兵"   # 该副本不受夜间减速影响

# 行军状态（结构判据见 _judge_state）
STATE_GARRISON = "garrison"    # 驻守/待命：原地，没有行军时间
STATE_RETREAT = "retreat"      # 撤退/返回：回自己的驻地
STATE_MARCH = "march"          # 出征（普通行军）
STATE_TRANSFER = "transfer"    # 调动（速度 ×3）

STATE_LABELS = {
    STATE_GARRISON: "驻守",
    STATE_RETREAT: "撤退",
    STATE_MARCH: "出征",
    STATE_TRANSFER: "调动",
}

# 最慢武将面板速度的物理区间（武将表 394 条：初始 21.0 ~ 105.0，40 级理论最高 211.1，
# 再算加点/宝物留到 230）。折算后落在区间外的倍率组合一律视为不可能。
HERO_SPEED_MIN = 15.0
HERO_SPEED_MAX = 230.0
PANEL_MIN = SPEED_BASE + SPEED_JF + HERO_SPEED_MIN    # 115
PANEL_MAX = SPEED_BASE + SPEED_JF + HERO_SPEED_MAX    # 330
# 「典型队伍面板速度」：182 条真实 5028 记录的观测速度中位数 182，主峰 150~199。
# 无阵容指纹时，用它当参照挑最可能的倍率组合（详见 resolve_speed）。
TYPICAL_PANEL = 180.0

# 旧字段保留（前端 tooltip 里还引用），语义改成「高于面板上限即有倍率」
HERO_SPEED_OF = "heroes"   # 预留：卡牌ID → 面板速度（表未建时为空）

# 坐标对：两种形态
#   (748, 40) / （748,402） / 7480402（x + 后 4 位 y 拼接，口径同 game_mapper.P_MAIN_CITY）
COORD_PAIR_RE = re.compile(r"^\(?\s*(\d{1,4})\s*[,，]\s*(\d{1,4})\s*\)?$")

# 玩家名常见形态：含「｜|·」的区服前缀或纯中文/字母名
NAME_RE = re.compile(r"^[\w\|｜·一-鿿]{2,20}$")

POSITIONS = ("大营", "中军", "前锋")

# ---- 场景行军广播里的兵种（5028 的 I_SEATS=16）------------------------------
# 真实样本 [16] = "1,11;1,21;2,12;" → 每个槽位 [槽位序号, 兵种编号]。
# 兵种编号编码与战报 attack/defend_hero_type 完全同一套：个位=兵系，十位=兵种序号。
# 与 game_battle.TROOP_SYSTEM / TROOP_NAMES 保持一致（那边是战报来源，这边是场景来源）。
TROOP_SYSTEM = {1: "弓", 2: "步", 3: "骑", 4: "器"}
TROOP_BASIC = {1: "弓兵", 2: "步兵", 3: "骑兵", 4: "器械"}
TROOP_NAMES = {
    11: "长弓兵", 21: "弩兵", 31: "死士",
    12: "重步兵", 22: "长枪兵", 32: "禁卫", 172: "白衣死士",
    13: "重骑兵", 23: "轻骑兵", 43: "铁骑兵", 53: "象兵",
    # 【2026-12-01】用 18000 个战报 blob 的「兵种编号 ↔ 武将」统计补齐（与后端
    # server/troop_dict.js 同一份结论，改一处必须同步另一处）：
    #   33  → 太史慈/公孙瓒/夏侯渊/步度根…（与弓骑兵 13 人候选全命中）
    #   42  → 兀突骨/孟获（藤甲兵候选 3 人）
    #   52  → 祝融夫人/沙摩柯/花鬘…（蛮兵候选 14 人）
    #   153 → 马超（252 次，唯一）→ 西凉铁骑
    #   173 → 姜维（11 次，唯一）→ 木牛流马（姜维-蜀-骑 的专属兵种）
    33: "弓骑兵", 42: "藤甲兵", 52: "蛮兵",
    153: "西凉铁骑", 173: "木牛流马",
    # 其余编号（41/51/61/62/81/92/93/101/102/103/131/141/142/162/163）游戏字典里
    # 只有兵系没有名字，一律按「兵系 + 编号」显示，不猜。
}

# 兵种编号 → 兵系（游戏 code_dict d:b:troopSys 的 34 条，权威）
TROOP_SYS_BY_CODE = {
    1: "弓", 2: "步", 3: "骑",
    11: "弓", 12: "步", 13: "骑",
    21: "弓", 22: "步", 23: "骑",
    31: "弓", 32: "步", 33: "骑",
    41: "弓", 42: "步", 43: "骑",
    51: "弓", 52: "步", 53: "骑",
    61: "弓", 62: "步", 81: "弓",
    92: "步", 93: "骑",
    101: "弓", 102: "步", 103: "骑",
    131: "弓", 141: "弓", 142: "步",
    153: "骑", 162: "步", 163: "骑",
    172: "步", 173: "骑",
}

# 兵种 → 能带它的武将（武将库 type_availible 全量统计，只留 1~3 人的才有反推价值）
TROOP_HEROES = {
    "白衣死士": ["司马懿"],
    "西凉铁骑": ["马超"],
    "木牛流马": ["姜维"],
    "象兵": ["木鹿大王"],
    "白毦兵": ["陈到"],
    "解烦兵": ["孙权"],
    "藤甲兵": ["兀突骨", "孟获", "许褚"],
}

# 兵系组合 → 队伍类型（用户口径：按兵系归类，稳定、抗游戏改号）
# 优先级：含器械→器械队（器通常只出现在混合队伍里）；全同系→纯X队；否则混编队。
TROOP_TEAM_LABEL = {"弓": "弓兵队", "步": "步兵队", "骑": "骑兵队", "器": "器械队"}


def troop_name(code: int) -> Optional[str]:
    """兵种编号 → 具体兵种名；个位落回本系基础兵种。"""
    if not code:
        return None
    if code in TROOP_NAMES:
        return TROOP_NAMES[code]
    system = TROOP_SYSTEM.get(code % 10)
    return (system + "兵") if system and code < 10 else None


def troop_system_of(code: int) -> Optional[str]:
    """兵种编号 → 兵系；优先用游戏字典（34 条），没有再退回个位规则。"""
    if not code:
        return None
    if code in TROOP_SYS_BY_CODE:
        return TROOP_SYS_BY_CODE[code]
    return TROOP_SYSTEM.get(code % 10)


def troop_label(code: int) -> Optional[str]:
    """展示标签：知道名字给名字，只知道兵系给「骑兵(62)」，都没有给「兵种(编号)」。"""
    if not code:
        return None
    name = troop_name(code)
    if name:
        return name
    system = troop_system_of(code)
    if system:
        return system + "兵(%d)" % code
    return "兵种(%d)" % code


def troop_hero_hint(code: int) -> Optional[Dict[str, Any]]:
    """专属兵种 → 该阵位武将（唯一/少数候选才算数，普通兵种返回 None）。

    依据：兵种在武将库 type_availible 里只对应 1 个武将时，阵位武将就唯一确定
    （白衣死士→司马懿、西凉铁骑→马超、木牛流马→姜维、象兵→木鹿大王）；
    对应 2~3 个时给候选（藤甲兵→兀突骨/孟获/许褚），不到 2 个不反推。
    """
    name = troop_name(code)
    if not name:
        return None
    heroes = TROOP_HEROES.get(name)
    if not heroes:
        return None
    return {
        "code": code, "troop": name, "heroes": list(heroes),
        "exclusive": len(heroes) == 1,
        "label": heroes[0] if len(heroes) == 1 else "候选 " + "/".join(heroes),
    }


def classify_team_type(systems: list) -> Optional[str]:
    """兵系列表（如 ['弓','步','弓']）→ 队伍类型。

    - 全部同系 → 弓兵队/步兵队/骑兵队/器械队
    - 含器械的混合 → X器队（如 步器队），器械一般只占一个槽位
    - 其余多系 → 混编队（括号里写具体兵系，如 混编队(弓/步/骑)）
    """
    systems = [s for s in systems if s]
    if not systems:
        return None
    uniq = sorted(set(systems), key=lambda s: list(TROOP_SYSTEM.values()).index(s))
    if len(uniq) == 1:
        return TROOP_TEAM_LABEL.get(uniq[0])
    if "器" in uniq:
        others = [s for s in uniq if s != "器"]
        return ("".join(others) + "器队") if others else "器械队"
    return "混编队(%s)" % "/".join(uniq)


def parse_troop_seats(raw: Any) -> Dict[str, Any]:
    """5028 的 I_SEATS 兵种串 → 每阵位兵种 + 兵系组合 + 队伍类型。

    入参形如 "1,11;1,21;2,12;"：每段 [槽位, 兵种编号]，按分号顺序对应
    大营/中军/前锋三个阵位（第一个数字是槽位序号，不用它做下标，实测存在 1/2 混用）。
    返回：
      seats   = [{position, slot, troopCode, troopSystem, troopName}, ...]
      systems = ['弓','步',...] 去空
      teamType = 归类后的队伍类型
    """
    seats: List[Dict[str, Any]] = []
    systems: List[str] = []
    if not isinstance(raw, str):
        return {"seats": seats, "troopTypes": systems, "teamType": None}
    for i, part in enumerate(raw.split(";")):
        part = part.strip()
        if not part:
            continue
        nums = [_to_int(x) for x in part.split(",")]
        if len(nums) < 2 or not nums[1]:
            continue
        slot, code = nums[0], nums[1]
        system = troop_system_of(code) or TROOP_SYSTEM.get(code % 10)
        hint = troop_hero_hint(code)
        seats.append({
            "position": POSITIONS[i] if i < len(POSITIONS) else "",
            "slot": slot,
            "troopCode": code,
            "troopSystem": system,
            "troopName": troop_name(code),
            # 未知编号也给可读标签（骑兵(62)），前端不再只能显示一个「骑」
            "troopLabel": troop_label(code),
            # 专属兵种反推的武将（无则 None），展示时必须标「兵种推断」
            "heroHint": hint,
        })
        if system:
            systems.append(system)
    uniq: List[str] = []
    for s in systems:
        if s not in uniq:
            uniq.append(s)
    return {
        "seats": seats,
        "troopTypes": uniq,
        "teamType": classify_team_type(systems),
    }


# 13A4（5028）部队表 [0] 状态码 → 生命周期名。
# 【2026-11-27 用 117 帧真实增量帧校准】以前只有 {1:行军, 2:到达, 3:返回}，
# 结果 code=2（调动）被当成「已到达」——调动队在途中就显示到达，悬浮窗判定全错。
# 真实语义（同一 marchId 连续帧的转移链 5→2→5、5→1→7→4 可自证）：
#   1 = 出征（锚点==出发，速度≈面板）
#   2 = 调动（锚点==出发，速度 ×3）        ← 以前误判成 arrived
#   3 = 未观测到（保留 返回中）
#   4 = 撤退（锚点==目标，回驻地）
#   5 = 驻守（出发==目标==锚点，原地；长期停留）
#   6 = 待命（出发==目标==锚点，t4==t5，反复出现）
#   7 = 停留（出发==目标≠锚点，攻占/抵达后原地停留，t5=停留到期后转 4 撤退）
STATUS_BY_CODE: Dict[int, str] = {
    1: "marching", 2: "marching", 3: "returning",
    4: "returning", 5: "arrived", 6: "arrived", 7: "arrived",
}
# 原地不动的状态码（驻守 / 待命 / 停留）：这三种 "出发==目标"，没有行军时长，
# 也是点地悬浮窗里最该展示的「这块地上现在站着谁」。
STATIONARY_CODES = (5, 6, 7)
# 原地状态细分标签（给悬浮窗显示「驻守 / 待命 / 停留」，state 仍统一为 garrison，
# 前端按 state 过滤/统计的逻辑不用动）
CODE_DETAIL = {5: "驻守", 6: "待命", 7: "停留"}


def _to_int(v: Any, default: int = 0) -> int:
    if v is None or isinstance(v, bool):
        return default
    if isinstance(v, int):
        return v
    if isinstance(v, float):
        return int(v)
    try:
        return int(float(str(v).strip()))
    except (TypeError, ValueError):
        return default


def parse_coord(v: Any) -> Optional[str]:
    """把各种坐标形态规整成 "x,y"；不是坐标返回 None。"""
    if v is None:
        return None
    if isinstance(v, (list, tuple)) and len(v) >= 2:
        a, b = _to_int(v[0]), _to_int(v[1])
        return "%d,%d" % (a, b) if (a or b) else None
    s = str(v).strip()
    if not s:
        return None
    m = COORD_PAIR_RE.match(s)
    if m:
        return "%s,%s" % (m.group(1), m.group(2))
    # 拼接数字：后 4 位是 y、前面是 x（口径同 game_mapper.P_MAIN_CITY，如 7480402 -> 748,0402）
    if s.isdigit() and len(s) >= 5:
        return "%s,%s" % (s[:-4], s[-4:])
    # 科学计数法 7.480402e+06 这类
    try:
        n = str(int(float(s)))
        if n.isdigit() and len(n) >= 5:
            return "%s,%s" % (n[:-4], n[-4:])
    except (TypeError, ValueError):
        pass
    return None


def _coord_xy(c: Any) -> Optional[Tuple[int, int]]:
    """`"949,0359"` → (949, 359)；解析失败 None。"""
    if not isinstance(c, str) or "," not in c:
        return None
    a, _, b = c.partition(",")
    try:
        return int(a.strip()), int(b.strip())
    except (TypeError, ValueError):
        return None


def night_factor(depart_ts: Any, dungeon: Any = None, tz_hours: int = 8) -> float:
    """出发时刻落在 00:00~06:00 → 速度 ×0.5（铁城雄兵副本除外）。

    用户口径（2026-10-29）：「武将开始行动的时间如果在晚上 00:00~06:00 速度减半
    （铁城雄兵副本除外）」。**看的是出发时间，不是到达时间**——半夜出发、天亮到达
    一样吃减速，所以这里只接收 depart_ts。

    5028 的时间戳是服务器 unix 秒（UTC），游戏时钟是 UTC+8，所以要按东八区钟点判断。
    """
    ts = _to_int(depart_ts)
    if ts <= 0:
        return 1.0
    if dungeon and NIGHT_EXEMPT_DUNGEON in str(dungeon):
        return 1.0
    hour = ((ts + tz_hours * 3600) // 3600) % 24
    if NIGHT_FROM_HOUR <= hour < NIGHT_TO_HOUR:
        return NIGHT_RATIO
    return 1.0


def judge_state(code: Any, from_c: Any, to_c: Any, anchor_c: Any) -> Dict[str, Any]:
    """只靠 5028 自身字段判定行军类型（不看速度）。

    结构判据来自真实帧 12 支队伍的实测规律（`[10]` 是队伍锚点＝上一站/驻地）：
      - `出发 == 目标`                    → 驻守（原地，没有行军时间）
      - `锚点 == 目标` 且 `出发 != 目标`   → 撤退（往自己的驻地回）
      - `锚点 == 出发` 且 `出发 != 目标`   → 外出（出征 / 调动，两者要靠归属或速度再分）
    剩下 `march` 与 `transfer` 的分歧交给 `resolve_speed()`：
    调动 ×3 与出征 ×1 在同一速度下都可能自洽，单看帧判不出来。
    """
    code_i = _to_int(code, -1)
    frm, to, anchor = str(from_c or ""), str(to_c or ""), str(anchor_c or "")
    # 【2026-11-27】先认状态码：游戏自己给的类型，比结构猜更准。
    #   5/6/7 = 驻守/待命/停留，4 = 撤退，2 = 调动。
    #   以前只按结构判：code=2 被当作出征，code=6/7 的细分也丢了。
    #   【2026-11-27 二次修】状态码不再附带 `frm == to` 前提：
    #     · 停留帧（7）可能是「出发地 → 停留地」两个不同坐标，附带前提时判不出来，
    #       会掉到下面 `anchor == to` 那支被判成「撤退」，点地时整条被过滤掉，
    #       表现就是「停留的队伍点不出来」。
    #     · 撤退帧（4）真实数据 229/229 都是 anchor == to，直接从码判定更稳。
    if code_i in STATIONARY_CODES:
        return {"state": STATE_GARRISON, "reason": "状态码=%d(原地)" % code_i,
                "detail": CODE_DETAIL.get(code_i), "code": code_i}
    if code_i == 4 and frm and to:
        return {"state": STATE_RETREAT, "reason": "状态码=撤退", "code": code_i}
    if code_i == 2 and frm and to and frm != to:
        return {"state": STATE_TRANSFER, "reason": "状态码=调动", "code": code_i}
    if frm and to and frm == to:
        return {"state": STATE_GARRISON, "reason": "出发==目标(原地)",
                "detail": CODE_DETAIL.get(code_i), "code": code_i}
    if anchor and to and anchor == to and frm != to:
        return {"state": STATE_RETREAT, "reason": "锚点==目标(回驻地)", "code": code_i}
    if anchor and frm and anchor == frm:
        return {"state": STATE_MARCH, "reason": "锚点==出发(外出)", "code": code_i,
                "outbound": True}
    return {"state": STATE_MARCH, "reason": "无锚点线索", "code": code_i}


def resolve_speed(obs_speed: Any, night: float = 1.0,
                  state_hint: Optional[str] = None,
                  panel_hint: Optional[float] = None) -> Dict[str, Any]:
    """把「实测格/时」折回「队伍面板速度」，同时定出状态与倍率。

    模型（玩家口径）：`实测 = 面板 × 状态倍率 × 政令倍率 × 夜间倍率`
      - 状态倍率：出征/撤退 1，调动 3
      - 政令倍率：1 或 1/0.7 = 1.4286（可叠在调动上 → 4.2857）
      - 夜间倍率：1 或 0.5（由出发时刻直接算出，不用猜）

    判定顺序（越靠前越可信）：
      1. `panel_hint`（已知阵容算出的理论面板速度）→ 直接取最接近的组合
      2. `state_hint`（外部给的归属判据，如「目标是己方据点」）
      3. 物理区间过滤 + 奥卡姆（倍率最小者优先，即默认按出征算）

    返回 `candidates` 供上层（backend 有据点库/指纹库）复核，避免这里一锤定音。
    """
    obs = float(obs_speed or 0)
    if obs <= 0:
        return {"ok": False, "error": "no-speed"}
    nf = float(night or 1.0)
    combos = []
    for state, smul in ((STATE_MARCH, 1.0), (STATE_TRANSFER, TRANSFER_RATIO)):
        for boost, bmul in ((False, 1.0), (True, SPEED_BOOST_RATIO)):
            mul = smul * bmul * nf
            panel = obs / mul
            mh = panel - SPEED_BASE - SPEED_JF
            combos.append({
                "state": state,
                "boosted": bool(boost),
                "mul": round(mul, 4),
                "panelSpeed": round(panel, 1),
                "minHeroSpeed": round(mh, 1),
                "feasible": bool(HERO_SPEED_MIN <= mh <= HERO_SPEED_MAX),
            })

    def _pick(cand: Dict[str, Any], how: str) -> Dict[str, Any]:
        out = dict(cand)
        out.update({
            "ok": True,
            "nightMul": nf,
            "stateMul": TRANSFER_RATIO if cand["state"] == STATE_TRANSFER else 1.0,
            "boostMul": SPEED_BOOST_RATIO if cand["boosted"] else 1.0,
            "panelSpeed": cand["panelSpeed"],
            "minHeroSpeed": cand["minHeroSpeed"],
            # 兼容旧字段：speedHourBase 现在就是「面板速度」，minHeroSpeedNoBoost 是折算后的最慢武将
            "mayBoosted": bool(cand["boosted"]),
            "speedHourBase": cand["panelSpeed"],
            "minHeroSpeedNoBoost": cand["minHeroSpeed"],
            "evidence": how,
            # 多个组合都落在物理区间 → 单看速度分不出，交给上层用阵容指纹/据点归属定夺
            "ambiguous": sum(1 for c in combos if c["feasible"]) > 1,
            "candidates": combos,
        })
        return out

    # 1) 有已知阵容 → 以理论面板速度为准
    if panel_hint and panel_hint > 0:
        best = min(combos, key=lambda c: (abs(c["panelSpeed"] - panel_hint),
                                          c["state"] != STATE_MARCH))
        return _pick(best, "fingerprint")

    # 2) 有外部状态判据 → 在指定状态里挑
    pool = [c for c in combos if c["state"] == state_hint] if state_hint else combos
    # 3) 物理区间过滤 → 「最少额外假设」优先，同层取最接近典型面板速度
    #
    #    单看速度根本定不死：同一支实测 286 格/时的队，既可以解释成「面板 286 的高速队」，
    #    也可以解释成「面板 200.16 开了政令加速」。既然两种都物理可行，就按假设最少的来：
    #    普通出征（0 个假设）> 只多一个假设（加速 或 调动）> 两个都叠（调动+加速）。
    #    真正定死靠上层传 panel_hint（阵容指纹算出的理论面板速度）。
    #    如果这里就默认「最接近典型值」，会把大量普通队误标成加速队。
    feas = [c for c in pool if c["feasible"]]
    if feas:
        def _cost(c):
            assumptions = (1 if c["state"] == STATE_TRANSFER else 0) + (1 if c["boosted"] else 0)
            return (assumptions, abs(c["panelSpeed"] - TYPICAL_PANEL), c["mul"])
        best = min(feas, key=_cost)
        return _pick(best, "range")

    # 4) 都不在区间 → 取离区间最近的那个（数据脏/等级极端），并标低置信
    def _dist(c):
        mh = c["minHeroSpeed"]
        if mh < HERO_SPEED_MIN:
            return HERO_SPEED_MIN - mh
        if mh > HERO_SPEED_MAX:
            return mh - HERO_SPEED_MAX
        return 0
    best = min(combos, key=_dist)
    out = _pick(best, "nearest")
    out["lowConfidence"] = True
    return out


def march_geom(from_c: Any, to_c: Any, total_sec: Any) -> Optional[Dict[str, Any]]:
    """起止坐标 + 总耗时 → 行军距离与实测速度（纯几何，不含状态/倍率判定）。

    **距离口径**：行军走直线、允许斜线（玩家确认）→ √(dx²+dy²)，**不是**曼哈顿。
    游戏界面把距离向上取整到 0.1 格显示（实测 949,359→952,357 真值 3.6056，显示 3.7），
    所以这里给两个数：`lineGrid` 精确值（算速度用它）、`gameGrid` 界面显示值。

    **速度口径**：60 速度 = 60 格/小时 → `speedHour` 就能直接和武将面板速度比。
    `speedHour` 是**观测值**（含调动/加速/夜间的倍率），
    `minHeroSpeed` 是**折算后**的最慢武将面板速度（见 `resolve_speed`）。
    """
    p1, p2 = _coord_xy(from_c), _coord_xy(to_c)
    sec = _to_int(total_sec)
    if not p1 or not p2 or sec <= 0:
        return None
    dx, dy = p2[0] - p1[0], p2[1] - p1[1]
    line = math.hypot(dx, dy)
    if line <= 0:
        return None
    sp_h = line / (sec / 3600.0)          # 格/小时 = 游戏速度单位（观测值）
    return {
        "lineGrid": round(line, 2),
        "gameGrid": round(math.ceil(line * 10) / 10.0, 1),   # 界面显示口径
        "manhattan": abs(dx) + abs(dy),                      # 仅留作对照，不参与速度
        "dx": dx,
        "dy": dy,
        "speedHour": round(sp_h, 1),
        "speedGpm": round(sp_h / 60.0, 2),
        "secPerGrid": round(sec / line, 1),
    }


def _line_grid(from_c: Any, to_c: Any) -> float:
    """直线格数（只算距离，不看时间）。"""
    p1, p2 = _coord_xy(from_c), _coord_xy(to_c)
    if not p1 or not p2:
        return 0.0
    return math.hypot(p2[0] - p1[0], p2[1] - p1[1])


def _resolve_times(arr: Any, dist: float) -> Tuple[Optional[int], Optional[int], Optional[str]]:
    """定出「出发时间」，返回 (depart, arrive, tag)。

    5028 部队表里有两个时间戳 [4] 与 [23]，只能靠物理约束判别哪个是出发时刻：
    实测样本 949,359→952,357（直线 3.6056 格）
      - `[5]-[4]  = 82s`  → 158.3 格/时 = 80+58+20，完全合理
      - `[5]-[23] = 348s` →  37.3 格/时，比「基础 80 + 疾风 20」的硬下限还低，不可能
    所以 [4] 是出发时间，[23] 是队伍上一段空闲时刻。这里仍写成自适应：
    谁推出来的速度落在 [SPEED_MIN, SPEED_MAX] 就信谁，避免以后版本字段漂移。
    """
    arrive = _to_int(_at(arr, I_ARRIVE))
    if not arrive:
        return None, None, None
    cands = [(_to_int(_at(arr, I_TS_A)), "tsA"), (_to_int(_at(arr, I_TS_B)), "tsB")]
    for val, tag in cands:
        if not val or arrive <= val:
            continue
        sec = arrive - val
        if dist and dist > 0:
            sp = dist / sec * 3600.0
            if SPEED_MIN <= sp <= SPEED_MAX:
                return val, arrive, tag
    # 两个候选都推不出物理上说得通的速度 → 干脆不认出发时间。
    # 以前这里会兜底取第一个候选，结果给出一堆 500~950 格/时的假速度，
    # 把「实测均速」和 matchSpeed 全带偏（真实对局里 53 支队有一半是这种）。
    # 宁可 totalSec 为空、速度显示 -- ，也不能编一个数字出来。
    return None, arrive, None


def _pick(obj: Dict[str, Any], keys: Tuple[str, ...], default: Any = None) -> Any:
    for k in keys:
        if k in obj and obj[k] not in (None, ""):
            return obj[k]
    return default


def _at(arr: Any, i: int, default: Any = None) -> Any:
    if isinstance(arr, (list, tuple)) and 0 <= i < len(arr):
        return arr[i]
    return default


def _parse_slots(s: Any) -> List[List[int]]:
    """`"101174,0;0,0;0,0;"` → [[101174, 0], [0, 0], [0, 0]]（去掉空段）。"""
    out: List[List[int]] = []
    if not isinstance(s, str):
        return out
    for part in s.split(";"):
        part = part.strip()
        if not part:
            continue
        out.append([_to_int(x) for x in part.split(",")])
    return out


def _hero_name(card_id: int) -> Optional[str]:
    """卡牌 ID → 武将名。表里没有就返回 None（样本 101174 属于未收录段）。"""
    if not card_id:
        return None
    try:
        from game_heroes import HERO_NAMES  # 延迟导入：自测/无表环境也能跑
    except Exception:
        return None
    raw = HERO_NAMES.get(card_id)
    if not raw:
        return None
    return str(raw).split("|")[0].strip() or None


def _as_heroes(raw: Any) -> List[Dict[str, Any]]:
    """从多种形态抽武将：[{name,level,position}] / [名字,...] / dict。"""
    out: List[Dict[str, Any]] = []
    if not isinstance(raw, (list, tuple)):
        return out
    for i, item in enumerate(raw):
        if isinstance(item, dict):
            name = str(_pick(item, ("name", "heroName", "hero", "n"), "")).strip()
            if not name:
                continue
            out.append({
                "name": name,
                "level": _to_int(_pick(item, ("level", "lv", "lvl"), 0)),
                "position": str(_pick(item, ("position", "pos", "seat"), "")).strip()
                           or (POSITIONS[i] if i < len(POSITIONS) else None),
            })
        elif isinstance(item, (list, tuple)) and item:
            name = str(item[0]).strip()
            if name:
                out.append({"name": name,
                            "level": _to_int(item[1]) if len(item) > 1 else 0,
                            "position": POSITIONS[i] if i < len(POSITIONS) else None})
        elif isinstance(item, str) and item.strip():
            out.append({"name": item.strip(), "level": 0,
                        "position": POSITIONS[i] if i < len(POSITIONS) else None})
    return out[:3]


# ---- 5028 分表广播解码 ----------------------------------------------------

def _dict_of_records(v: Any) -> bool:
    """是不是「主键 → 字段数组」形态的表。"""
    if not isinstance(v, dict):
        return False
    for k, x in v.items():
        if str(k).isdigit() and isinstance(x, (list, tuple)) and x:
            return True
    return False


def looks_like_broadcast(payload: Any) -> bool:
    """顶层定长数组 + 下标 1/7 是「主键→数组」表 = 5028 分表快照。"""
    if not isinstance(payload, (list, tuple)) or len(payload) <= TBL_TEAM:
        return False
    return _dict_of_records(_at(payload, TBL_PLAYER)) or _dict_of_records(_at(payload, TBL_TEAM))


def _decode_player(arr: Any) -> Optional[Dict[str, Any]]:
    name = _at(arr, I_PLAYER_NAME)
    if not isinstance(name, str) or not name.strip():
        return None
    box = _at(arr, I_PLAYER_UNION_BOX)
    union_name = None
    union_id = _to_int(_at(arr, I_PLAYER_UNION_ID))
    if isinstance(box, (list, tuple)):
        if not union_id:
            union_id = _to_int(_at(box, 0))
        un = _at(box, 2)
        if isinstance(un, str) and un.strip():
            union_name = un.strip()
    return {
        "name": name.strip(),
        "roleId": str(_to_int(_at(arr, I_PLAYER_ROLE_ID))) or None,
        "unionId": str(union_id) if union_id else None,
        "alliance": union_name,
    }


def parse_points(payload: Any) -> Dict[str, Dict[str, Any]]:
    """5028 据点表 `[14]` → `{坐标: {name/type/level/ownerMainId/…}}`。

    为什么要解它：部队表 `[6]` 只说「某支队伍停在这个坐标」，光看坐标分不出
    是**野外驻守**还是**待在要塞里**。据点表给出「哪些坐标是己方要塞/建筑」，
    两边按坐标一对，就能把驻守队标成「驻守要塞·后备要塞」。

    记录形态（真实样本）::

        [14] = {"7300542": {
            "0": [4, 1, 11668, 0, 1793717936, "w", "后备要塞", 0,0,0,
                  1793714336, 1793722336, 0, "", 0,0,0,0,0, 1862004, 0],   # 完整主记录
            "2": [0, 1, 1, 0, 0]}}}                                        # 状态摘要

    ⚠️ 只有己方/同盟的据点才带 `"0"` 完整记录（有名字）；敌方据点样本里只给
    `"2"` 摘要数组，拿不到名称，只能标出「这里有敌方据点」。
    类型码（`I_PT_TYPE`）目前只确认样本 4 是要塞，其余原值透传、不猜含义。
    """
    out: Dict[str, Dict[str, Any]] = {}
    table = _at(payload, TBL_POINT)
    if not isinstance(table, dict):
        return out
    for k, rec in table.items():
        if not str(k).isdigit():
            continue
        coord = parse_coord(k)
        if not coord:
            continue
        info: Dict[str, Any] = {}
        main = rec.get("0") if isinstance(rec, dict) else None
        if isinstance(main, (list, tuple)) and main:
            name = _at(main, I_PT_NAME)
            if isinstance(name, str) and name.strip():
                info["name"] = name.strip()
            info["type"] = _to_int(_at(main, I_PT_TYPE)) or None
            info["level"] = _to_int(_at(main, I_PT_LEVEL)) or None
            owner = _to_int(_at(main, I_PT_OWNER))
            if owner:
                info["ownerMainId"] = str(owner)
            info["fromTs"] = _to_int(_at(main, I_PT_FROM_TS)) or None
            info["toTs"] = _to_int(_at(main, I_PT_TO_TS)) or None
        brief = rec.get("2") if isinstance(rec, dict) else None
        if isinstance(brief, (list, tuple)) and brief:
            info["brief"] = [_to_int(x) for x in brief]
        if info:
            out[coord] = info
    return out


# ---- 场景缓存（0x13A2 全量场景 / 0x13A4 增量场景共用）-----------------------
# 0x13A2（cmd 5026）是全量场景：一帧里带 20~60 个玩家 + 据点（要塞名/归属），
# 但没有队伍表；0x13A4（cmd 5028）是增量：只发变化了的队伍，多数帧连玩家表都不带。
# 之前的后果：增量帧里的驻守队只显示 mainId / 坐标，玩家名和「在哪个要塞驻守」全丢。
# 这里把两种帧里的玩家表[1]与据点表[14]沉淀成带 TTL 的缓存，增量帧解队伍时按
# mainId / 坐标兜底查一次——既不改变现有输出字段，又能把驻守信息补全。
SCENE_TTL = 20 * 60          # 秒：场景变了会再收到全量帧，20 分钟足够跨过空窗
SCENE_MAX = 4000             # 每类缓存上限（据点约 1k，玩家约 2k，够用）
_point_cache: Dict[str, Tuple[int, Dict[str, Any]]] = {}
_player_cache: Dict[str, Tuple[int, Dict[str, Any]]] = {}


def _scene_now() -> int:
    return int(time.time())


def _cache_put(store: Dict[str, Tuple[int, Dict[str, Any]]], key: str,
               value: Dict[str, Any], now: int) -> None:
    if not key or not value:
        return
    if len(store) >= SCENE_MAX:
        # 简单裁剪：先清过期，仍然超限就丢掉最早写入的一批
        for k, (ts, _) in list(store.items()):
            if now - ts > SCENE_TTL:
                store.pop(k, None)
        if len(store) >= SCENE_MAX:
            for k in list(store.keys())[:SCENE_MAX // 4]:
                store.pop(k, None)
    store[key] = (now, value)


def absorb_scene(payload: Any, now: Optional[int] = None) -> Dict[str, int]:
    """把一帧分表快照里的玩家表[1]、据点表[14]吸进场景缓存。

    两种帧都调：0x13A2 全量场景（玩家 + 据点），0x13A4 增量（偶尔带据点表）。
    返回 {"players": n, "points": m}，仅用于自测/诊断。
    """
    ts = _scene_now() if now is None else int(now)
    got_p = got_pt = 0
    players = _at(payload, TBL_PLAYER)
    if isinstance(players, dict):
        for k, arr in players.items():
            if not str(k).isdigit():
                continue
            p = _decode_player(arr)
            if p:
                _cache_put(_player_cache, str(_to_int(k)), p, ts)
                got_p += 1
    for coord, info in parse_points(payload).items():
        _cache_put(_point_cache, coord, info, ts)
        got_pt += 1
    return {"players": got_p, "points": got_pt}


def _lookup_player(main_id: Any) -> Dict[str, Any]:
    key = str(_to_int(main_id))
    hit = _player_cache.get(key) if key else None
    if not hit:
        return {}
    ts, val = hit
    if _scene_now() - ts > SCENE_TTL:
        _player_cache.pop(key, None)
        return {}
    return val


def _lookup_point(coord: Any) -> Optional[Dict[str, Any]]:
    if not coord:
        return None
    hit = _point_cache.get(str(coord))
    if not hit:
        return None
    ts, val = hit
    if _scene_now() - ts > SCENE_TTL:
        _point_cache.pop(str(coord), None)
        return None
    return dict(val)


def clear_scene_cache() -> None:
    """自测/切号用：清空场景缓存。"""
    _player_cache.clear()
    _point_cache.clear()


def lookup_point(coord: Any) -> Optional[Dict[str, Any]]:
    """公开版据点查询：点地推送拿「这一格上的据点名」用。

    据点表只给要塞中心/锚点，玩家点要塞占地边角格时服务器按坐标对不上，
    把这里查到的名字一起上报，服务端就能按「同一据点」把驻守队找回来。
    """
    return _lookup_point(coord)


def lookup_point_xy(x: Any, y: Any) -> Optional[Dict[str, Any]]:
    """点地坐标查询：缓存 key 是 parse_coord 的产物，y 可能是 "0402" 这种补零写法，
    点地上行帧给的是整数 402，两种写法都要试。"""
    try:
        ix, iy = int(x), int(y)
    except Exception:
        return None
    for key in ("%d,%d" % (ix, iy), "%d,%04d" % (ix, iy)):
        hit = _lookup_point(key)
        if hit:
            return hit
    return None


def _decode_team(march_id: str, arr: Any, players: Dict[str, Dict[str, Any]],
                 dungeon: Any = None,
                 points: Optional[Dict[str, Dict[str, Any]]] = None) -> Optional[Dict[str, Any]]:
    if not isinstance(arr, (list, tuple)):
        return None

    main_id = _to_int(_at(arr, I_MAIN_ID))
    player = players.get(str(main_id)) or {}
    # 【2026-11-27】增量帧（13A4）经常不带玩家表：用 13A2 全量场景沉淀的缓存兜底，
    # 否则驻守队会显示成「未知玩家」，点地悬浮窗完全没法判定是谁在守。
    if not player:
        player = _lookup_player(main_id)
    if not player and not _at(arr, I_FROM):
        return None

    from_c = parse_coord(_at(arr, I_FROM))
    to_c = parse_coord(_at(arr, I_TO))

    # 出发时间：帧里有两个候选时间戳，靠「推出来的速度是否物理可行」自适应判定
    line = _line_grid(from_c, to_c)
    depart, arrive, time_src = _resolve_times(arr, line)
    now = _to_int(_at(arr, I_TS_B))    # 只作参考展示，不参与倒计时

    code = _to_int(_at(arr, I_STATUS), -1)
    status = STATUS_BY_CODE.get(code, "marching")

    total = (arrive - depart) if (depart and arrive and arrive > depart) else 0
    progress = None      # 帧里没有「服务器当前时间」，进度由后端按墙上时钟算
    remain = None
    speed = march_geom(from_c, to_c, total) if total > 0 else None

    # ---- 状态判定（结构层）----
    anchor_c = parse_coord(_at(arr, I_ANCHOR))
    st = judge_state(code, from_c, to_c, anchor_c)
    state = st["state"]
    # 驻守队伍帧里仍带 t4/t5，但那不是「行军时长」（原地不动也算一段停留），
    # 所以驻守一律不当行军看：不给速度、不给倒计时。
    if state == STATE_GARRISON:
        speed = None
        total = 0

    # ---- 据点对齐：这支队伍所在/前往的坐标是不是一座要塞/建筑 ----
    # 部队表只给坐标，分不出「野外驻守」和「待在要塞里」，要靠 [14] 据点表按坐标对。
    # 驻守队 from==to==anchor，优先用锚点；行军/调动则退到目标、再退到出发。
    point: Optional[Dict[str, Any]] = None
    if points:
        for cand in (anchor_c, to_c, from_c):
            if cand and cand in points:
                point = dict(points[cand])
                point["coord"] = cand
                break
    # 增量帧多数不带据点表[14]：用全量场景缓存补「这块地上的要塞名」，
    # 让驻守队显示成「驻守·富平要塞」而不是干巴巴一个坐标。
    if point is None:
        for cand in (anchor_c, to_c, from_c):
            hit = _lookup_point(cand)
            if hit:
                point = hit
                point["coord"] = cand
                break

    # ---- 倍率折算（夜间由出发时刻直接算出，不用猜）----
    night = night_factor(depart, dungeon)
    resolved = resolve_speed(speed["speedHour"], night, state_hint=None) if speed else None
    # 结构层已明确的状态（撤退/驻守）优先于速度推断
    if resolved and state in (STATE_RETREAT, STATE_GARRISON):
        resolved = dict(resolved)
        resolved["state"] = state
    final_state = (resolved or {}).get("state") or state
    state_reason = st["reason"] if final_state == state else "速度倍率推断"
    # 【2026-11-27】远征/调动以游戏状态码为准：code=1 出征、code=2 调动。
    # 速度倍率推断在拿不到可信出发时刻时会把调动误判成出征（×3 倍率判不出来），
    # 而 13A4 的 [0] 列本身就是权威答案，别让猜测覆盖事实。
    if code == 2 and final_state != STATE_GARRISON and from_c != to_c:
        final_state, state_reason = STATE_TRANSFER, "状态码=调动"
    elif code == 1 and final_state == STATE_TRANSFER:
        final_state, state_reason = STATE_MARCH, "状态码=出征"
    # 细分标签（驻守/待命/停留）只属于「原地」状态。撤退帧如果还挂着「停留」，
    # 悬浮窗会出现「正在撤离·停留」这种自相矛盾的写法。
    state_detail = st.get("detail") if final_state == STATE_GARRISON else None
    if state_detail is None and final_state == STATE_GARRISON and code in STATIONARY_CODES:
        state_detail = CODE_DETAIL.get(code)

    # 【场景兵种】5028 的 I_SEATS=16 是三个阵位的兵种串（真实样本 "1,11;1,21;2,12;"）。
    # 这才是「场景里敌方队伍兵种」的来源，不依赖战报。按兵系归类出队伍类型。
    troop = parse_troop_seats(_at(arr, I_SEATS))

    # 阵容：卡牌串 → 武将（表里没有的卡牌显示 #ID，便于后续补表）
    heroes: List[Dict[str, Any]] = []
    for i, pair in enumerate(_parse_slots(_at(arr, I_CARDS))[:3]):
        cid = _to_int(pair[0]) if pair else 0
        if not cid:
            continue
        seat = troop["seats"][i] if i < len(troop["seats"]) else {}
        heroes.append({
            "name": _hero_name(cid) or ("#%d" % cid),
            "id": cid,
            "level": _to_int(pair[1]) if len(pair) > 1 else 0,
            "position": POSITIONS[i],
            # 场景兵种挂到武将上（没有 seats 帧时不覆盖）
            "troopCode": seat.get("troopCode"),
            "troopSystem": seat.get("troopSystem"),
            "troopName": seat.get("troopName"),
        })

    return {
        "id": str(march_id),
        "player": player.get("name"),
        "alliance": player.get("alliance"),
        "unionId": player.get("unionId"),
        "roleId": player.get("roleId"),
        "fromCoord": from_c,
        "toCoord": to_c,
        "anchorCoord": anchor_c,
        "status": status,
        "statusCode": code if code >= 0 else None,
        # ---- 行军类型（驻守 / 撤退 / 出征 / 调动）----
        "state": final_state,
        "stateLabel": STATE_LABELS.get(final_state, final_state),
        # 原地状态细分：驻守 / 待命 / 停留（state 统一是 garrison，前端过滤不用改）
        "stateDetail": state_detail,
        "stationary": final_state == STATE_GARRISON,
        "stateReason": state_reason,
        "durability": None,          # 5028 不携带耐久
        "enemyAlliance": None,       # 需按目标坐标反查，暂缺
        "heroes": heroes,
        "mainId": str(main_id) if main_id else None,
        "marchId": str(march_id),
        "departAt": depart or None,
        "arriveAt": arrive or None,
        "updateAt": None,             # 5028 帧内没有「服务器当前时间」，倒计时由后端按墙上时钟算
        "idleAt": now or None,        # [23] 实测是队伍上一段空闲时刻，仅供排查
        "remainSec": remain,
        "totalSec": total or None,
        "progress": progress,
        "timeSrc": time_src,          # tsA=出发时间(实测) / tsB=兜底
        # ---- 行军距离与实测速度（5028 无速度字段，由「直线距离 ÷ 总耗时」反推）----
        # speedHour 与武将面板速度同单位（60 速度 = 60 格/小时），是**观测值**（含各倍率）
        "distanceGrid": speed["lineGrid"] if speed else None,   # 直线格数（参与速度计算）
        "gameGrid": speed["gameGrid"] if speed else None,       # 游戏界面显示口径（向上取整 0.1）
        "speedGpm": speed["speedGpm"] if speed else None,
        "speedHour": speed["speedHour"] if speed else None,
        "secPerGrid": speed["secPerGrid"] if speed else None,
        # ---- 倍率折算（panelSpeed = 实测 / (状态 × 政令 × 夜间)）----
        # panelSpeed 是「队伍面板速度」，减掉 80 基础 + 20 疾风营 = 最慢武将面板速度
        "panelSpeed": (resolved or {}).get("panelSpeed"),
        "minHeroSpeed": (resolved or {}).get("minHeroSpeed"),
        "stateMul": (resolved or {}).get("stateMul"),
        "boostMul": (resolved or {}).get("boostMul"),
        "nightMul": (resolved or {}).get("nightMul"),
        "speedFactor": (resolved or {}).get("mul"),
        "mayBoosted": bool((resolved or {}).get("mayBoosted")),
        "speedHourBase": (resolved or {}).get("speedHourBase"),
        "minHeroSpeedNoBoost": (resolved or {}).get("minHeroSpeedNoBoost"),
        "nightSpeed": bool(night != 1.0),
        "lowConfidence": bool((resolved or {}).get("lowConfidence")),
        # 全部倍率组合，供后端拿据点归属/阵容指纹复核后落定
        "speedCandidates": (resolved or {}).get("candidates") or [],
        "ts": (arrive * 1000) if arrive else None,
        "rawSlots": {"cards": _at(arr, I_CARDS), "seats": _at(arr, I_SEATS)},
        # ---- 场景兵种 → 队伍类型（供前端/后端按兵系识别敌方队伍）----
        "troopTypes": troop["troopTypes"],       # 兵系组合，如 ['弓','步']
        "teamType": troop["teamType"],           # 归类：纯骑/纯步/弓兵队/器械队/混编队(...)
        "troopSeats": troop["seats"],            # 每阵位兵种明细
        # ---- 据点对齐（[14] 据点表）：区分「野外驻守」与「待在要塞里」----
        "pointName": (point or {}).get("name"),    # 命中的据点名（要塞名），无则 None
        "pointType": (point or {}).get("type"),    # 据点类型码（样本 4=要塞，其余原值透传）
        "pointCoord": (point or {}).get("coord"),  # 命中的据点坐标
        "inPoint": bool(state == STATE_GARRISON and point),  # True = 驻守在据点（要塞）里
    }


def decode_broadcast(payload: Any, dungeon: Any = None) -> List[Dict[str, Any]]:
    """一帧 5028 → 若干条行军队（同一帧可能带多支队伍）。

    `dungeon` 传当前副本名：夜间减半（00:00~06:00 出发）对「铁城雄兵」不生效。
    """
    if not looks_like_broadcast(payload):
        return []

    # 顺手把本帧的玩家表/据点表吸进场景缓存（13A4 偶尔带据点表；
    # 13A2 全量帧由 game_mapper 直接调 absorb_scene）
    try:
        absorb_scene(payload)
    except Exception:
        pass

    players: Dict[str, Dict[str, Any]] = {}
    for k, arr in (_at(payload, TBL_PLAYER) or {}).items():
        if not str(k).isdigit():
            continue
        p = _decode_player(arr)
        if p:
            players[str(_to_int(k))] = p

    # 据点表：先解出来，用来给驻守队伍标「在哪个要塞」
    points = parse_points(payload)

    teams: List[Dict[str, Any]] = []
    for k, arr in (_at(payload, TBL_TEAM) or {}).items():
        if not str(k).isdigit():
            continue
        t = _decode_team(str(_to_int(k)), arr, players, dungeon=dungeon, points=points)
        if t:
            teams.append(t)
    return teams


# ---- 兼容：单条「扁平 dict」形态（老接口/测试用）----------------------------

def decode_team(obj: Any) -> Optional[Dict[str, Any]]:
    """把一条扁平行军 JSON 解成行军队结构；不像行军返回 None。"""
    if not isinstance(obj, dict):
        return None
    player = _pick(obj, ("player", "playerName", "name", "roleName", "nick"))
    if player is not None:
        player = str(player).strip() or None

    # 坐标：优先显式 from/to，其次 numbers / coord 数组里的成对坐标
    from_c = parse_coord(_pick(obj, ("fromCoord", "from", "fromXy", "startCoord", "src")))
    to_c = parse_coord(_pick(obj, ("toCoord", "to", "target", "targetCoord", "toXy", "dest")))
    if not (from_c or to_c):
        # 数组里的成对坐标（如 [7480402, 933008] 或 [[748,40],[933,8]]）
        for key in ("coords", "xy", "coord", "path", "points"):
            arr = obj.get(key)
            if isinstance(arr, (list, tuple)):
                parsed = [parse_coord(x) for x in arr]
                parsed = [p for p in parsed if p]
                if len(parsed) >= 2:
                    from_c, to_c = parsed[0], parsed[-1]
                    break
                if len(parsed) == 1:
                    to_c = to_c or parsed[0]

    heroes = _as_heroes(_pick(obj, ("heroes", "heroInfo", "team", "troops", "units", "cards"), []))
    alliance = _pick(obj, ("alliance", "unionName", "union", "ally"))
    if alliance is not None:
        alliance = str(alliance).strip() or None

    if not (player or heroes or (from_c and to_c)):
        return None

    team_id = str(_pick(obj, ("id", "marchId", "mainId", "mid"), "")).strip() or None
    main_id = str(_pick(obj, ("mainId", "main_id"), "")).strip() or None
    march_id = str(_pick(obj, ("marchId", "march_id"), "")).strip() or None
    ts = _to_int(_pick(obj, ("ts", "time", "timestamp"), 0)) or None
    # 秒级时间戳统一抬成毫秒，和后端 march.js 对齐
    if ts and ts < 100000000000:
        ts *= 1000

    depart_at = _to_int(_pick(obj, ("departAt", "departTs", "startTime"), 0)) or None
    arrive_at = _to_int(_pick(obj, ("arriveAt", "arriveTs", "endTime"), 0)) or None
    total = (arrive_at - depart_at) if (depart_at and arrive_at and arrive_at > depart_at) else 0
    if not total:
        total = _to_int(_pick(obj, ("totalSec", "totalSeconds"), 0))
    speed = march_geom(from_c, to_c, total)

    # 和分表路径保持一致：扁平输入也要判状态 / 折倍率，否则这一路解出来的队伍
    # 在页面上会没有类型、速度也是原始的（曾经就是这样漏掉的）
    anchor_c = parse_coord(_pick(obj, ("anchorCoord", "anchor", "fromAnchor")))
    code_raw = _pick(obj, ("statusCode", "code"))
    st = judge_state(code_raw, from_c, to_c, anchor_c)
    state = st["state"]
    if state == STATE_GARRISON:
        speed = None
        total = 0
    night = night_factor(depart_at, CURRENT_DUNGEON)
    resolved = resolve_speed(speed["speedHour"], night) if speed else None
    if resolved and state in (STATE_RETREAT, STATE_GARRISON):
        resolved = dict(resolved, state=state)
    final_state = (resolved or {}).get("state") or state

    return {
        "id": team_id,
        "player": player,
        "alliance": alliance,
        "fromCoord": from_c,
        "toCoord": to_c,
        "anchorCoord": anchor_c,
        "status": str(_pick(obj, ("status", "phase"), "marching")).strip() or "marching",
        "state": final_state,
        "stateLabel": STATE_LABELS.get(final_state, final_state),
        "stateReason": st["reason"] if final_state == state else "速度倍率推断",
        "statusCode": _to_int(code_raw) if code_raw is not None else None,
        "durability": (_pick(obj, ("durability", "dura", "wallDura", "cityDurability"), None)),
        "enemyAlliance": str(_pick(obj, ("enemyAlliance", "enemyUnion"), "")).strip() or None,
        "heroes": heroes,
        "mainId": main_id or team_id,
        "marchId": march_id or team_id,
        "departAt": depart_at,
        "arriveAt": arrive_at,
        "updateAt": (ts // 1000) if ts else None,
        "remainSec": _to_int(_pick(obj, ("remainSec", "remain"), 0)) or None,
        "totalSec": total or None,
        "progress": None,
        "distanceGrid": speed["lineGrid"] if speed else None,
        "gameGrid": speed["gameGrid"] if speed else None,
        "speedGpm": speed["speedGpm"] if speed else None,
        "speedHour": speed["speedHour"] if speed else None,
        "secPerGrid": speed["secPerGrid"] if speed else None,
        "panelSpeed": (resolved or {}).get("panelSpeed"),
        "minHeroSpeed": (resolved or {}).get("minHeroSpeed"),
        "stateMul": (resolved or {}).get("stateMul"),
        "boostMul": (resolved or {}).get("boostMul"),
        "nightMul": (resolved or {}).get("nightMul"),
        "speedFactor": (resolved or {}).get("mul"),
        "mayBoosted": bool((resolved or {}).get("mayBoosted")),
        "speedHourBase": (resolved or {}).get("speedHourBase"),
        "minHeroSpeedNoBoost": (resolved or {}).get("minHeroSpeedNoBoost"),
        "nightSpeed": bool(night != 1.0),
        "lowConfidence": bool((resolved or {}).get("lowConfidence")),
        "speedCandidates": (resolved or {}).get("candidates") or [],
        "ts": ts,
    }


# ---- 识别：从原始帧找候选 cmd --------------------------------------------

def looks_like_march(payload: Any) -> float:
    """给一个 payload 打分（0~1），越高越像行军广播。"""
    if isinstance(payload, (str, bytes)):
        try:
            payload = json.loads(payload.decode("utf-8") if isinstance(payload, bytes) else payload)
        except Exception:
            return 0.0
    # 5028 分表快照：命中表结构就是强信号
    if looks_like_broadcast(payload):
        teams = decode_broadcast(payload)
        score = 0.6
        if any(t.get("player") for t in teams):
            score += 0.2
        if any(t.get("fromCoord") and t.get("toCoord") for t in teams):
            score += 0.2
        return min(1.0, score)
    if not isinstance(payload, dict):
        return 0.0
    score = 0.0
    # 有玩家名
    player = _pick(payload, ("player", "playerName", "name", "roleName", "nick"))
    if player and NAME_RE.match(str(player).strip()):
        score += 0.3
    # 有成对坐标
    has_coord = False
    for key in ("fromCoord", "toCoord", "from", "to", "target", "coords", "xy", "path"):
        v = payload.get(key)
        if v is None:
            continue
        if parse_coord(v):
            has_coord = True
        if isinstance(v, (list, tuple)) and any(parse_coord(x) for x in v):
            has_coord = True
    if has_coord:
        score += 0.3
    # 有武将列表
    heroes = _pick(payload, ("heroes", "heroInfo", "team", "troops", "units", "cards"), [])
    if isinstance(heroes, (list, tuple)) and len(heroes) in (2, 3):
        score += 0.2
    # 有同盟名 / 状态字段
    if _pick(payload, ("alliance", "unionName", "union")):
        score += 0.1
    if _pick(payload, ("status", "state", "phase")):
        score += 0.1
    return min(1.0, score)


def scan_raw_file(path: str, top: int = 8) -> List[Tuple[Any, float, int]]:
    """扫一个 raw-frames jsonl，按 cmd 分组打分，返回 [(cmd, 平均分, 样本数), ...]。"""
    from collections import defaultdict
    sums = defaultdict(float)
    counts = defaultdict(int)
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                entry = json.loads(line)
            except Exception:
                continue
            cmd = entry.get("cmd")
            if cmd is None:
                continue
            b64 = entry.get("b64")
            if not b64:
                continue
            try:
                payload = base64.b64decode(b64)
            except Exception:
                continue
            # 尝试按 JSON 解出（行军广播应是 JSON）
            try:
                text = payload.decode("utf-8")
                obj = json.loads(text)
            except Exception:
                obj = None
            s = looks_like_march(obj if obj is not None else payload)
            sums[cmd] += s
            counts[cmd] += 1
    ranked = [(c, sums[c] / counts[c], counts[c]) for c in sums if counts[c] > 0]
    ranked.sort(key=lambda x: (x[1], x[2]), reverse=True)
    return ranked[:top]


def is_march_cmd(cmd: Any) -> bool:
    return CMD_MARCH is not None and cmd == CMD_MARCH


def decode_frame(frame: Any) -> List[Dict[str, Any]]:
    """给 game_mapper 用：Frame -> 行军队列表（可能 0 条 / 多条）。"""
    try:
        obj = frame.json()
    except Exception:
        return []
    if isinstance(obj, (list, tuple)):
        teams = decode_broadcast(obj, dungeon=CURRENT_DUNGEON)
        if teams:
            return teams
        # 兜底：有些广播是 [ {...}, {...} ]，逐个解
        for item in obj:
            t = decode_team(item)
            if t:
                return [t]
        return []
    t = decode_team(obj)
    return [t] if t else []


# ---- 结构说明（explain）----------------------------------------------------

def explain(payload: Any) -> str:
    """打印「顶层下标 → 表内容」与「部队表字段下标 → 样本值」，用于校准新变体。"""
    lines: List[str] = []
    if not isinstance(payload, (list, tuple)):
        return "顶层不是数组（5028 应为定长数组），实际类型：%s" % type(payload).__name__
    hit = {TBL_PLAYER: "玩家表", TBL_TEAM: "部队表", TBL_POINT: "据点表"}
    slot_hint = {
        I_STATUS: "状态码", I_MAIN_ID: "mainId", I_FROM: "出发坐标", I_TO: "目标坐标",
        I_TS_A: "出发时间(实测)", I_ARRIVE: "到达时间", I_CARDS: "武将卡串",
        I_SEATS: "三阵位兵种串(个位=兵系)", I_TS_B: "队伍空闲时刻(非出发)",
    }
    lines.append("顶层共 %d 项（{} 空表 / [] 空列表 = 本轮无数据）：" % len(payload))
    for i, v in enumerate(payload):
        if isinstance(v, dict) and not v:
            continue
        if isinstance(v, (list, tuple)) and not v:
            continue
        tag = hit.get(i, "")
        desc = ""
        if isinstance(v, dict):
            desc = "dict keys=%s" % list(v.keys())[:4]
        elif isinstance(v, (list, tuple)):
            desc = "list len=%d" % len(v)
        else:
            desc = repr(v)[:40]
        lines.append("  [%2d] %-6s %s" % (i, tag, desc))

    players = _at(payload, TBL_PLAYER)
    if isinstance(players, dict) and players:
        pid, arr = list(players.items())[0]
        lines.append("")
        lines.append("玩家表样本 key=%s（%d 个字段）：" % (pid, len(arr) if isinstance(arr, (list, tuple)) else 0))
        for i, v in enumerate(arr if isinstance(arr, (list, tuple)) else []):
            lines.append("  [%2d] %r" % (i, v))

    teams = _at(payload, TBL_TEAM)
    if isinstance(teams, dict) and teams:
        tid, arr = list(teams.items())[0]
        lines.append("")
        lines.append("部队表样本 key=%s（%d 个字段）：" % (tid, len(arr) if isinstance(arr, (list, tuple)) else 0))
        for i, v in enumerate(arr if isinstance(arr, (list, tuple)) else []):
            hint = slot_hint.get(i, "")
            lines.append("  [%2d] %-18r %s" % (i, v, ("← " + hint) if hint else ""))

    decoded = decode_broadcast(payload)
    lines.append("")
    lines.append("据点表 [%d] 解码：%d 个据点" % (TBL_POINT, len(parse_points(payload))))
    for coord, p in list(parse_points(payload).items())[:10]:
        lines.append("  %-10s %s" % (coord, json.dumps(p, ensure_ascii=False)))
    lines.append("")
    lines.append("解码结果：%d 支队伍" % len(decoded))
    if decoded:
        lines.append(json.dumps(decoded, ensure_ascii=False, indent=2))
    return "\n".join(lines)


def main() -> int:
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        return 0

    def _load(path: str) -> Any:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)

    if args[0] in ("scan",) and len(args) >= 2:
        ranked = scan_raw_file(args[1])
        print("候选 cmd（按「像行军广播」程度排序）：")
        for cmd, score, n in ranked:
            print("  cmd=%s  相似度=%.2f  样本=%d" % (cmd, score, n))
        if ranked:
            best = ranked[0]
            print("\n→ 建议：把 config.json 的 march_cmd 设为 %s（相似度 %.2f，共 %d 条样本）"
                  % (best[0], best[1], best[2]))
        else:
            print("没有可分析的样本（确认 raw_dump:true 时录了数据）")
        return 0
    if args[0] in ("decode", "explain") and len(args) >= 2:
        raw = args[1]
        try:
            obj = json.loads(raw) if raw.lstrip()[:1] in ("{", "[") else _load(raw)
        except Exception as exc:
            print("读取/解析失败：", exc)
            return 1
        if args[0] == "explain":
            print(explain(obj))
            return 0
        teams = decode_broadcast(obj)
        if teams:
            print(json.dumps(teams, ensure_ascii=False, indent=2))
            return 0
        t = decode_team(obj) if isinstance(obj, dict) else None
        print(json.dumps(t, ensure_ascii=False, indent=2) if t else "不像行军广播")
        return 0
    if args[0] == "push" and len(args) >= 2:
        server = next((a for a in args[2:] if a.startswith("http")), "http://127.0.0.1:3000")
        rebase = "--now" in args
        try:
            teams = decode_broadcast(_load(args[1]))
        except Exception as exc:
            print("读取/解析失败：", exc)
            return 1
        if not teams:
            print("这批 payload 里没有解出行军队")
            return 1
        if rebase:
            # 老样本回放：把出发/到达时间整体平移到当前，才能在页面上看到活倒计时
            import time as _time
            now = int(_time.time())
            for t in teams:
                span = (t.get("arriveAt") or 0) - (t.get("departAt") or 0)
                span = span if span > 0 else 348
                t["departAt"] = now - int(span * 0.4)
                t["updateAt"] = now
                t["arriveAt"] = t["departAt"] + span
                t["ts"] = now * 1000
                t["status"] = "marching"
        body = json.dumps({"data": teams}, ensure_ascii=False).encode("utf-8")
        try:
            from auth_token import auth_header, hint_if_missing  # 同目录模块
        except Exception:                     # 单独拷贝本文件跑时降级为无凭证
            auth_header = lambda extra=None: dict(extra or {})
            hint_if_missing = lambda: "未找到登录凭证（auth_token.py 缺失）"
        headers = auth_header({"Content-Type": "application/json"})
        if "Authorization" not in headers:
            # 站点 2026-10 起 march/push 也要登录态，没 token 会 401
            print("提示：" + hint_if_missing())
        try:
            req = urllib.request.Request(server + "/api/platform/march/push", data=body,
                                         headers=headers)
            print("推送 %d 支队伍 -> %s" % (len(teams), server))
            # 本机回环请求必须显式绕过系统代理，否则会被 http_proxy 拦成 502
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            print(opener.open(req, timeout=10).read().decode("utf-8"))
        except Exception as exc:
            if getattr(exc, "code", None) == 401:
                print("推送失败：站点返回 401（未登录）。" + hint_if_missing())
            else:
                print("推送失败：", exc)
            return 1
        return 0
    print(__doc__)
    return 0


if __name__ == "__main__":
    sys.exit(main())
