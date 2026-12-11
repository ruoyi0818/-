# -*- coding: utf-8 -*-
"""名单归属防污染自测（2026-11-28 用户口径：名单不从战报取）。

复现「银河护卫队 987 人 / 150 分组」事故的三条污染路径并验证修复：
  1. 战报列表帧（cmd 711 等）的「数字键->玩家档案」被 role_map 吸进名单；
  2. cmd 90005 表协议投票被全服 Tb_user 行带偏，本盟反被过滤；
  3. cmd 100 同盟概况（权威）到达后纠偏 + 作废错误存量。
"""
import os
import sys
import tempfile

CRM_DB = os.environ.get("CRM_DB") or os.path.join(tempfile.gettempdir(), "_roster_pollute_sbx.sqlite")
os.environ["CRM_DB"] = CRM_DB
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

OK = []
def check(name, cond):
    OK.append(bool(cond))
    print(("✅ " if cond else "❌ ") + name)

class FakeFrame:
    def __init__(self, cmd, payload, text=None, size=1024):
        self.cmd = cmd
        self._payload = payload
        self.text = text
        self.size = size
    def json(self):
        return self._payload

def role_row(name, power=5510135, union=1004):
    """5026/711 共用的玩家档案行结构：[名字, 势力定点数, 同盟ID, ...]"""
    return [name, power, union, 0, 1764300000, 1, "100,100"]

def make_gm():
    from game_mapper import GameMapper
    gm = GameMapper({})
    return gm

# ---------- ① 战报帧不收新人、5026 收 ----------
gm = make_gm()
battle_frame = FakeFrame(711, [
    {"": 0},
    {"12036": role_row("北伐丨测试甲"), "12037": role_row("北伐丨测试乙")},
])
out1 = gm.handle_frame(battle_frame)
tu1 = [m for m in out1 if isinstance(m, dict) and m.get("type") == "teamUser"]
check("①a 战报帧(cmd711)不产出名单新人", not any(
    u.get("name") in ("北伐丨测试甲", "北伐丨测试乙") for m in tu1 for u in (m.get("data") or [])))
check("①b role_map 没被战报帧灌人", len(gm.role_map) == 0)

scene_frame = FakeFrame(5026, [
    {"": 0},
    {"13001": role_row("建宁丨成员一"), "13002": role_row("建宁丨成员二"), "13003": role_row("建宁丨成员三")},
])
out2 = gm.handle_frame(scene_frame)
tu2 = [m for m in out2 if isinstance(m, dict) and m.get("type") == "teamUser"]
names2 = {u.get("name") for m in tu2 for u in (m.get("data") or [])}
check("①c 5026 场景帧正常收成员", "建宁丨成员一" in names2)

# 战报帧在名单建立后只刷新、不收新人
battle_frame2 = FakeFrame(711, [
    {"": 0},
    {"12036": role_row("北伐丨测试甲"), "12099": role_row("北伐丨测试丙")},
])
gm.handle_frame(battle_frame2)
check("①d 名单建立后战报帧仍不收新人", all(u.get("name") != "北伐丨测试丙" for u in gm.role_map.values()))

# ---------- ② cap 兜底：超权威总人数整条丢弃 ----------
gm2 = make_gm()
info_frame = FakeFrame(100, [0, [0, "盟主名", 23, 2, {"union_id": 1004, "total_member": 10, "name": "建宁中兴"}]])
gm2.handle_frame(info_frame)
check("②a cmd100 权威人数生效", gm2.union_info and gm2.union_info.get("totalMember") == 10)
scene_rows = {"130%02d" % i: role_row("建宁丨成员%02d" % i) for i in range(30)}
scene_big = FakeFrame(5026, [{"": 0}, scene_rows])
out3 = gm2.handle_frame(scene_big)
tu3 = [m for m in out3 if isinstance(m, dict) and m.get("type") == "teamUser"]
check("②b 名单人数被权威上限挡住", not any(
    len(m.get("data") or []) > 21 for m in tu3))
check("②c role_map 不超权威上限", len(gm2.role_map) <= 16)

# ---------- ③ 表协议投票不被带偏（权威优先） ----------
gm3 = make_gm()
gm3.union_info = {"unionId": 1004, "totalMember": 10}
rows_proto = [
    {"__table__": "Tb_user", "id": 7001, "name": "外盟丨玩家A", "power": 6000000, "union_id": 9999},
    {"__table__": "Tb_user_union_attr", "user_id": 7001, "contribution_cur": 500, "contribution_week": 100, "group_name": "敌盟组"},
    {"__table__": "Tb_user", "id": 7002, "name": "建宁丨自己人", "power": 5500000, "union_id": 1004},
    {"__table__": "Tb_user_union_attr", "user_id": 7002, "contribution_cur": 900, "contribution_week": 200, "group_name": "主力组"},
]
out4 = gm3.handle_frame(FakeFrame(90005, [2, "Tb_user", [list(r.keys()) if False else 0]])) if False else None
# 直接走内部聚合口
msgs = gm3._absorb_member_tables(rows_proto)
names4 = {m["name"] for m in msgs}
check("③a 表协议按权威 unionId 过滤外盟", "外盟丨玩家A" not in names4 and "建宁丨自己人" in names4)
check("③b 权威 unionId 下投票不被带偏", gm3.self_union_id == 1004)

# 投票发生在权威未到时：猜错后 cmd100 到达纠正
gm4 = make_gm()
rows_wrong = [
    {"__table__": "Tb_user", "id": 8001, "name": "敌盟丨甲", "power": 6000000, "union_id": 8888},
    {"__table__": "Tb_user_union_attr", "user_id": 8001, "contribution_cur": 100, "group_name": "敌组"},
    {"__table__": "Tb_user", "id": 8002, "name": "敌盟丨乙", "power": 6000000, "union_id": 8888},
    {"__table__": "Tb_user_union_attr", "user_id": 8002, "contribution_cur": 100, "group_name": "敌组"},
    {"__table__": "Tb_user", "id": 8003, "name": "本盟丨丙", "power": 5500000, "union_id": 1004},
    {"__table__": "Tb_user_union_attr", "user_id": 8003, "contribution_cur": 900, "group_name": "主力组"},
]
msgs_wrong = gm4._absorb_member_tables(rows_wrong)
check("④a 无权威时投票产生 self_union_id", gm4.self_union_id == 8888)
info4 = FakeFrame(100, [0, [0, "盟主名", 23, 2, {"union_id": 1004, "total_member": 3, "name": "建宁中兴"}]])
gm4.handle_frame(info4)
check("④b cmd100 到达纠正投票错误", gm4.self_union_id == 1004)
check("④c 纠正后错误口径存量作废（t103_map 清空）", len(gm4.t103_map) == 0)
# 纠正后重积：本盟成员可进、外盟被滤
msgs5 = gm4._absorb_member_tables(rows_wrong)
names5 = {m["name"] for m in msgs5}
check("④d 纠正后重积只收本盟", "本盟丨丙" in names5 and "敌盟丨甲" not in names5)

# ---------- ⑤ 220 通道 union 列校验 ----------
gm5 = make_gm()
gm5.union_info = {"unionId": 1004, "totalMember": 50}
from game_mapper import GameMapper
det_cols = GameMapper.DETAIL_COLS["unionId"]
def det_row(rid, name, union, power=5500000, join=1764000000):
    f = [0] * 13
    f[0] = rid; f[2] = name; f[3] = power; f[det_cols] = union; f[10] = join
    return f
frame220 = FakeFrame(220, [det_row(9001, "建宁丨真成员", 1004), det_row(9002, "外盟丨卧底", 7777)])
out6 = gm5.handle_frame(frame220)
tu6 = [m for m in out6 if isinstance(m, dict) and m.get("type") == "teamUser"]
names6 = {u.get("name") for m in tu6 for u in (m.get("data") or [])}
check("⑤ 220 通道拒收外盟 union 行", "建宁丨真成员" in names6 and "外盟丨卧底" not in names6)

passed = all(OK)
print("\n%s 名单防污染自测 %d/%d 项通过" % ("✅" if passed else "❌", sum(OK), len(OK)))
sys.exit(0 if passed else 1)
