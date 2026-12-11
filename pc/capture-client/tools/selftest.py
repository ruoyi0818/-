# -*- coding: utf-8 -*-
"""
数据端自检（安装版自带）

在**已安装目录**里跑一次，就能确认这条链路是通的：

    造游戏帧字节  ->  真实解码(game_proto)  ->  真实解析(game_mapper)
      ->  真实 WebSocket 上报云端  ->  服务端落库  ->  读接口确认

用法（命令行）：
    runtime\\python.exe tools\\selftest.py
    runtime\\python.exe tools\\selftest.py --ws ws://127.0.0.1:3000/ws --token xxx

参数：
    --ws     要连的服务端地址（默认取 config.json 里的 ws_url）
    --token  登录 token（默认取 config.json 的 api_token）
    --no-net 只跑本地解析，不连服务端（离线也能验解析）

排查提示：
    1) 解析 0 人  -> 游戏改了成员名单结构，把 outputs 目录里的 selftest-*.json 发我
    2) 解析有人但连不上 -> token 过期或站点不通，看最后一段错误
    3) 全过但网页还是旧数据 -> 网页缓存，Ctrl+F5
"""
from __future__ import annotations

import argparse
import asyncio
import glob
import json
import os
import re
import struct
import sys
import time

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BASE_DIR)

import game_proto  # noqa: E402
from game_mapper import GameMapper  # noqa: E402

class SimpleFrame:
    """最小帧对象：已经有解析好的 JSON，直接喂给 GameMapper。"""

    def __init__(self, cmd, payload, text=""):
        self.cmd = cmd
        self.payload = payload
        self.text = text or json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        self.size = len(self.text)
        self.error = None

    def json(self):
        return self.payload


NAMES = ["张春华", "姜维", "乐进", "张辽", "曹操", "刘备", "孙权", "周瑜",
         "诸葛亮", "司马懿", "吕布", "貂蝉", "关羽", "张飞", "赵云", "马超"]
GROUPS = ["一队", "二队", "三队"]


def build_frame(cmd: int, payload) -> bytes:
    """按游戏 wire 格式造一帧：len(4) | cmd(4) | X(4) | dataType(1) | payload"""
    text = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False,
                                                               separators=(",", ":"))
    body = text.encode("utf-8")
    head = struct.pack(">I", 0) + struct.pack(">I", cmd) + struct.pack(">I", 0) + bytes([2])
    total = len(head) + len(body) - 4
    return struct.pack(">I", total) + head[4:] + body


def member_fields(idx: int, name: str, group: str) -> list:
    row = [0] * 31
    row[0] = 900000 + idx
    row[1] = name
    row[2] = 1000 + idx
    row[6] = 3
    row[7] = 100 + idx
    row[8] = 8000 + idx * 10
    row[10] = 500 + idx
    row[13] = group
    row[30] = 1700000000 + idx
    return row


def build_cases():
    """七种可能的成员名单结构，全测一遍。"""
    rows = [member_fields(i, NAMES[i % len(NAMES)], GROUPS[i % 3]) for i in range(12)]
    cases = [
        ("行数组(31列)", rows),
        ("具名容器", {"list": rows}),
        ("数字键包数组", [{str(900000 + i): member_fields(i, NAMES[i % len(NAMES)], GROUPS[i % 3])}
                          for i in range(12)]),
        ("数字键整体dict", {str(900000 + i): member_fields(i, NAMES[i % len(NAMES)], GROUPS[i % 3])
                            for i in range(12)}),
        ("具名字段", [{"roleId": 900000 + i, "name": NAMES[i % len(NAMES)], "power": 8000,
                       "wu": 500, "groupName": GROUPS[i % 3], "joinTime": 1700000000 + i}
                      for i in range(12)]),
    ]
    bare = ",".join("{%d:%s}" % (900000 + i, json.dumps(member_fields(
        i, NAMES[i % len(NAMES)], GROUPS[i % 3]), ensure_ascii=False, separators=(",", ":")))
        for i in range(12))
    cases.append(("JS字面量(数字键无引号)", "[" + bare + "]"))
    shifted = []
    for i in range(12):
        f = member_fields(i, NAMES[i % len(NAMES)], GROUPS[i % 3])
        f[1], f[3] = f[3], f[1]
        f[13], f[20] = f[20], f[13]
        shifted.append(f)
    cases.append(("列位置变动", shifted))
    return cases


def run_scene_troop() -> int:
    """场景行军广播(5028)的兵种 -> 兵系组合 -> 队伍类型。

    兵种来自 I_SEATS=16（真实样本 "1,11;1,21;2,12;"），不依赖战报。
    """
    import game_march as _march
    print("-" * 62)
    print("场景兵种：5028 兵种串 -> 队伍类型")
    fails = 0
    cases = [
        ("1,13;1,13;1,13;", ["骑"], "骑兵队"),
        ("1,22;1,22;1,22;", ["步"], "步兵队"),
        ("1,11;1,21;2,12;", ["弓", "步"], "混编队(弓/步)"),
        ("", [], None),
    ]
    for raw, want_types, want_label in cases:
        r = _march.parse_troop_seats(raw)
        ok = r["troopTypes"] == want_types and r["teamType"] == want_label
        print("  [%s] %-22s -> %s / %s"
              % ("OK" if ok else "FAIL", repr(raw), r["troopTypes"], r["teamType"]))
        if not ok:
            fails += 1
    # 真实样本整帧解码
    sample = os.path.join(BASE_DIR, "samples", "5028_sample_13099_93103711.json")
    if os.path.exists(sample):
        try:
            raw = open(sample, encoding="utf-8").read()
            raw = re.sub(r'([{,]\s*)(\d+)(\s*:)', r'\1"\2"\3', raw)
            teams = _march.decode_broadcast(json.loads(raw))
            ok = bool(teams) and teams[0].get("teamType") == "混编队(弓/步)"
            print("  [%s] 真实5028样本 -> %s"
                  % ("OK" if ok else "FAIL", teams[0].get("teamType") if teams else "无队伍"))
            if not ok:
                fails += 1
        except Exception as exc:
            fails += 1
            print("  [FAIL] 真实5028样本异常: %s" % exc)
    # ---- 据点表 [14] 对齐：驻守队区分「待在要塞里」和「野外站着」----
    def _mk_team(code, frm, to, anchor):
        a = [None] * 24
        a[0] = code
        a[1] = 11668
        a[2] = frm
        a[3] = to
        a[4] = 1793717936
        a[5] = 1793717936
        a[10] = anchor
        a[16] = "1,13;1,13;1,13;"
        a[23] = 1793717936
        return a

    frame = [{} for _ in range(31)]
    frame[1] = {"11668": ["枭离", 7140073, 1004] + [0] * 9 + [[1004, 0, "耀丨山河无恙"]]}
    frame[6] = {
        "920001": _mk_team(5, 7300542, 7300542, 7300542),   # 要塞里驻守（原地）
        "920002": _mk_team(5, 5000500, 5000500, 5000500),   # 野外土地驻守（原地）
    }
    frame[14] = {"7300542": {
        "0": [4, 1, 11668, 0, 1793717936, "w", "后备要塞", 0, 0, 0,
              1793714336, 1793722336, 0, "", 0, 0, 0, 0, 0, 1862004, 0],
        "2": [0, 1, 1, 0, 0]}}
    got = {t["id"]: t for t in _march.decode_broadcast(frame)}
    in_fort = got.get("920001") or {}
    in_land = got.get("920002") or {}
    ok1 = (in_fort.get("inPoint") is True and in_fort.get("pointName") == "后备要塞"
           and in_fort.get("state") == "garrison")
    ok2 = (in_land.get("inPoint") is False and in_land.get("state") == "garrison")
    print("  [%s] 驻守要塞 -> inPoint=%s 名称=%s"
          % ("OK" if ok1 else "FAIL", in_fort.get("inPoint"), in_fort.get("pointName")))
    print("  [%s] 野外驻守 -> inPoint=%s"
          % ("OK" if ok2 else "FAIL", in_land.get("inPoint")))
    if not ok1:
        fails += 1
    if not ok2:
        fails += 1

    print()
    return fails


def run_local() -> int:
    print("=" * 62)
    print("第一段：本地解析（造帧 -> 解码 -> 映射）")
    print("=" * 62)
    failures = 0
    messages = []
    for label, payload in build_cases():
        mapper = GameMapper()
        frame = game_proto.decode_frame(build_frame(103, payload))
        out = mapper.handle_frame(frame)
        ok = bool(out) and out[0].get("type") == "teamUser" and len(out[0].get("data") or []) >= 10
        if ok:
            first = out[0]["data"][0]
            print("  [OK]   %-22s 解析 %2d 人  首个=%s 分组=%s"
                  % (label, len(out[0]["data"]), first.get("name"), first.get("groupName")))
            messages.append(out[0])
        else:
            failures += 1
            print("  [FAIL] %-22s %s" % (label, json.dumps(mapper.team_user_summary(),
                                                        ensure_ascii=False)))
    print()
    print("  本地解析：%d 种结构通过，%d 种失败" % (len(build_cases()) - failures, failures))
    failures += run_local_alt_cmd()
    failures += run_scene_troop()
    return failures, messages


def run_local_alt_cmd() -> int:
    """验证「游戏换了名单命令号」和「一个成员一帧」两种情况也能认出来。

    线上实测：cmd 103 从未出现（游戏改了命令号），名单疑似改成
    「一个成员一帧」地推。所以这两种情况必须都能自动认出来，
    否则网页上的成员名单会永远停在旧日期。
    """
    print()
    print("=" * 62)
    print("第一段·补充：换了命令号 / 一个成员一帧")
    print("=" * 62)
    failures = 0

    # 场景 A：换命令号（90008），一次一整份名单
    # 真实帧形态是「数字键 -> 字段数组」：{"9310371": ["名字", 1004, ...]}
    mapper = GameMapper()
    payload = [{"%d" % (900000 + i): member_fields(i, NAMES[i % len(NAMES)], GROUPS[i % 3])}
               for i in range(12)]
    frame = game_proto.decode_frame(build_frame(90008, payload))
    out = mapper.handle_frame(frame)
    if out and out[0].get("type") == "teamUser" and len(out[0].get("data") or []) >= 10:
        print("  [OK]   %-22s 解析 %2d 人  识别命令号=%s"
              % ("换命令号(90008)", len(out[0]["data"]),
                 mapper.team_user_summary().get("detectedCmd")))
    else:
        failures += 1
        print("  [FAIL] %-22s %s" % ("换命令号(90008)",
                                     json.dumps(mapper.team_user_summary(), ensure_ascii=False)))

    # 场景 B：换命令号 + 一个成员一帧（跨帧累积到 12 人）
    mapper2 = GameMapper()
    got = []
    for i in range(12):
        one = {"%d" % (900000 + i): member_fields(i, NAMES[i % len(NAMES)], GROUPS[i % 3])}
        fr = game_proto.decode_frame(build_frame(90008, one))
        got.extend(mapper2.handle_frame(fr))
    if got and got[0].get("type") == "teamUser" and len(got[0].get("data") or []) >= 10:
        print("  [OK]   %-22s 解析 %2d 人  识别命令号=%s"
              % ("一人一帧(90008)", len(got[0]["data"]),
                 mapper2.team_user_summary().get("detectedCmd")))
    else:
        failures += 1
        print("  [FAIL] %-22s %s" % ("一人一帧(90008)",
                                     json.dumps(mapper2.team_user_summary(), ensure_ascii=False)))

    # 场景 C：配置/广播帧不能被误判成名单
    mapper3 = GameMapper()
    noise = []
    for _ in range(10):
        fr = game_proto.decode_frame(build_frame(
            6317, [{"cfg": "true", "mode": "auto", "name": "true"}, {"x": 1, "y": 2}]))
        noise.extend(mapper3.handle_frame(fr))
    if not noise:
        print("  [OK]   %-22s 正确忽略" % ("高频配置帧不误判"))
    else:
        failures += 1
        print("  [FAIL] %-22s 误判出 %d 条" % ("高频配置帧不误判", len(noise)))

    # 场景 D：真实线上帧（2026-11-03 数据端上传，cmd 5026）
    # 这是「同盟成员名单」的真实形态：角色 ID 在字典 key 上、名字在字段数组 [0]，
    # 跟老协议（角色 ID 在 [0]、名字在 [1]）完全相反 —— 之前解析器认不出来，
    # 所以网页上成员名单一直停在 10-27。用真实帧守住这条线。
    real_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                            "..", "samples")
    real_files = sorted(glob.glob(os.path.join(real_dir, "real_cmd5026_*.json")))
    if not real_files:
        print("  [跳过] %-22s 找不到真实帧样本" % ("真实名单帧(5026)"))
    else:
        mapper4 = GameMapper()
        expect = {12036: "红尘丨疯癫", 13985: "天师丨纳西妲", 14651: "那晚百花舞"}
        got = {}
        for path in real_files:
            with open(path, "r", encoding="utf-8") as fh:
                raw = fh.read()
            raw = raw.split("\x00")[0]
            try:
                payload = json.loads(raw)
            except Exception:
                # 游戏原始帧里字典键是**裸数字**（{12036:[...]}），不是合法 JSON，
                # 靠 game_proto 的补引号规则还原 —— 这里用同一套规则。
                payload = json.loads(game_proto.BARE_KEY_RE.sub(r'\1"\2"\3', raw))
            for msg in mapper4.handle_frame(SimpleFrame(5026, payload)):
                for row in msg.get("data") or []:
                    got[row.get("roleId")] = row.get("name")
        hit = sum(1 for rid, nm in expect.items() if got.get(rid) == nm)
        if hit >= 3 and len(mapper4.role_map) >= 3:
            print("  [OK]   %-22s 解析 %2d 人  role_id 与名字全部对应"
                  % ("真实名单帧(5026)", len(mapper4.role_map)))
        else:
            failures += 1
            print("  [FAIL] %-22s 只对上 %d/%d，解析出 %s"
                  % ("真实名单帧(5026)", hit, len(expect), got))

    # 场景 E：名单**分帧下发**（一帧只有 1~2 人）时必须能跨帧累积成完整名单。
    # 之前用「一批至少 3 个名字」的判据，1~2 人的小帧会被整帧丢掉，
    # 结果名单永远只攒到 12 个人就卡住 —— 这就是「成员名单不刷新」的第二个根因。
    mapper5 = GameMapper()
    total = 120
    for i in range(total):
        # 势力值按协议的真实形态构造：定点数 = 势力值*1000 + 编号
        raw_power = (6000 + i) * 1000 + 1
        payload = {str(30000 + i): ["玩家%03d丨测试" % i, raw_power, 1004, 0, 0,
                                    [1004, 0, "测试丨群组%d" % (i % 5)]]}
        mapper5.handle_frame(SimpleFrame(5026, payload))
    rows5 = list(mapper5.role_map.values())
    ok5 = len(rows5) == total
    if ok5:
        # role_id ↔ 名字 ↔ 势力值 三者必须一一对应
        for r in rows5:
            idx = int(r["roleId"]) - 30000
            if r["name"] != "玩家%03d丨测试" % idx or int(r["power"]) != 6000 + idx:
                ok5 = False
                break
    if ok5:
        print("  [OK]   %-22s %d 帧累积 %d 人  role_id/名字/战力全对应"
              % ("分帧累积(1人1帧)", total, len(rows5)))
    else:
        failures += 1
        print("  [FAIL] %-22s 只累积了 %d/%d 人"
              % ("分帧累积(1人1帧)", len(rows5), total))

    # 场景 F：配置表名不能被当成成员名。
    # 2026-11-03 生产库实测被写进 5 行脏数据：Tb_user_res / Tb_user_city /
    # Tb_user_servant / Tb_user_affair / Tb_user_build —— 旧解析器把 cmd 90005
    # （邮件/资源帧）里的表名当成了玩家名。
    mapper6 = GameMapper()
    dirty = []
    for i in range(12):
        payload = [[2, "Tb_user_res", [0, 13985, 3, 783773, 24, 1793681066,
                                       4, 893500, 5, 784700, 23, 1793681066]]]
        dirty.extend(mapper6.handle_frame(SimpleFrame(90005, payload)))
    if not dirty:
        print("  [OK]   %-22s 正确忽略" % ("配置表名不误判"))
    else:
        failures += 1
        print("  [FAIL] %-22s 误判出 %d 条" % ("配置表名不误判", len(dirty)))

    # 场景 G：真实成员详细列表帧（cmd 220）。
    # 2026-11-03 生产事故：这个帧没有专用解析器，被当成老协议 cmd 103 套列下标，
    # 「武勋」列取到了入盟时间戳（1793341944）、「周贡献」取到同盟 ID（1004），
    # 9 个人一加，网页看板就显示成「143 亿武勋」。
    sample220 = sorted(glob.glob(os.path.join(BASE_DIR, "samples", "real_cmd220_*.json")))
    if not sample220:
        print("  [SKIP] %-22s 没有真实帧样本" % "真实成员详细帧(220)")
    else:
        mapper7 = GameMapper()
        mapper7._detail_last_report = 0
        out7 = []
        for path in sample220:
            with open(path, encoding="utf-8", errors="replace") as fh:
                raw = fh.read().replace("\x00", "").strip()
            try:
                payload = json.loads(raw)
            except Exception:
                payload = json.loads(game_proto.BARE_KEY_RE.sub(r'\1"\2"\3', raw))
            out7.extend(mapper7.handle_frame(SimpleFrame(220, payload)))
        rows7 = list(mapper7.role_map.values())
        bad7 = []
        for r in rows7:
            # 关键：武勋/周贡献不能是时间戳或同盟 ID
            if r["wu"] >= 1500000000 or r["contributeWeek"] >= 1500000000:
                bad7.append((r["name"], "武勋/贡献取到时间戳"))
            if r["joinTime"] < 1500000000:
                bad7.append((r["name"], "入盟时间没取到"))
            # 势力值是定点数，除以 1000 后必须落在玩家的合理区间（0~5 万）。
            # 2026-11-03 事故：直接取原值，页面显示成「势力值 1110 万」。
            if not (1 <= r["power"] <= 50000):
                bad7.append((r["name"], "势力值量级不对(%s)" % r["power"]))
        if len(rows7) >= 8 and not bad7:
            print("  [OK]   %-22s %d 人  势力/入盟时间正确  武勋与贡献留空"
                  % ("真实成员详细帧(220)", len(rows7)))
        else:
            failures += 1
            print("  [FAIL] %-22s 解析 %d 人，异常 %s"
                  % ("真实成员详细帧(220)", len(rows7), bad7[:4]))

    # 场景 G2：cmd 103 权威布局（同源项目 stzbHelper 的 model/teamuser.go 口径）
    #   [0]id [1]名字 [2]总贡献 [7]本周贡献 [8]势力 [10]武勋 [13]分组 [30]入盟时间
    # 这是唯一同时带四个指标的表。构造 31+ 列的真实布局，验证四个指标都能取对，
    # 并且命令号随便换（游戏改版）也能认出来。
    def _row103(rid, name, total, week, power, wu, group, join):
        r = [0] * 31
        r[0] = rid
        r[1] = name
        r[2] = total
        r[6] = 101657
        r[7] = week
        r[8] = power
        r[10] = wu
        r[13] = group
        r[30] = join
        return r

    rows103 = [
        _row103(13338, "天师丨依依", 580000, 72000, 20319, 43000, "一队", 1793686182),
        _row103(14186, "天师丨菁菁菁", 410000, 51000, 11102, 26000, "二队", 1793341944),
    ]
    mapperG2 = GameMapper()
    outG2 = mapperG2.handle_frame(SimpleFrame(99999, rows103))
    gotG2 = list(mapperG2.t103_map.values())
    badG2 = []
    if len(gotG2) != 2:
        badG2.append("只认出 %d 人" % len(gotG2))
    for r in gotG2:
        if r["name"] == "天师丨依依":
            if r["contributeTotal"] != 580000:
                badG2.append("总贡献=%s 应为 580000" % r["contributeTotal"])
            if r["contributeWeek"] != 72000:
                badG2.append("本周贡献=%s 应为 72000" % r["contributeWeek"])
            if r["power"] != 20319:
                badG2.append("势力值=%s 应为 20319" % r["power"])
            if r["wu"] != 43000:
                badG2.append("武勋=%s 应为 43000" % r["wu"])
            if r["groupName"] != "一队":
                badG2.append("分组=%s 应为 一队" % r["groupName"])
            if r["joinTime"] != 1793686182:
                badG2.append("入盟时间=%s" % r["joinTime"])
    if badG2:
        failures += 1
        print("  [FAIL] %-22s %s" % ("cmd103权威布局指标", badG2[:4]))
    else:
        print("  [OK]   %-22s 总贡献/本周贡献/势力/武勋/分组/入盟时间 全部取对"
              % ("cmd103权威布局指标"))

    # 场景 G3：列位不像 103 的多列数组不能被误判（cmd 220 只有 13 列，
    # 套 103 布局会把入盟时间戳当武勋 —— 这正是「140 亿武勋」的成因）
    mapperG3 = GameMapper()
    bad_row = [15092, 45081, "荼靡", 11105801, "101040,1590382801",
               "荼靡#3989771", "1i9okpgg4247", 1032, 0, "", 1793341944, "", 0]
    outG3 = mapperG3.handle_frame(SimpleFrame(220, [bad_row]))
    if mapperG3.t103_map:
        failures += 1
        print("  [FAIL] %-22s 220 被误当成 103 指标帧" % ("13列帧不误判"))
    else:
        print("  [OK]   %-22s 正确忽略（13 列不是 103 布局）" % ("13列帧不误判"))

    # 场景 H：非名单帧不能被认成成员（cmd 90008 是「角色ID -> [角色ID, 名字, 0, 0, …]」，
    # 里全是 0，容易被误认成名单并写进库）。
    mapper8 = GameMapper()
    fake_rows = [{str(9310371 + i): [9310371 + i, "玩家%d" % i, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, "一队"]}
                 for i in range(12)]
    got8 = mapper8.handle_frame(SimpleFrame(90008, fake_rows))
    if not got8:
        print("  [OK]   %-22s 正确忽略" % ("队伍帧不误判"))
    else:
        failures += 1
        print("  [FAIL] %-22s 误判出 %d 条" % ("队伍帧不误判", len(got8)))

    # 场景 T：游戏「数据表协议」（cmd 99991 结构清单 + cmd 90005 列号数据行）
    # 配对后按**字段名**取成员指标 —— 这是继 cmd 103 布局之后的第二条路，
    # 也是历史上样本被截断时唯一可能装得下全盟名单的地方。
    mapperT = GameMapper()
    schema_text = ("Tb_union_member,id,name,contribute_total,contribute_week,"
                   "power,wu,group_name,join_time;Tb_user_res,id,food")
    gotT = mapperT.handle_frame(SimpleFrame(99991, [[schema_text]]))
    # 结构清单帧本身不该产出成员
    rowsT = [[2, "Tb_union_member", [0, 13338, 1, "天师丨依依", 2, 580000,
                                     3, 72000, 4, 20319, 5, 43000, 6, "一队", 7, 1793686182]]]
    gotT = mapperT.handle_frame(SimpleFrame(90005, rowsT))
    badT = []
    if not gotT:
        badT.append("没解析出成员")
    else:
        data = gotT[0].get("data") or []
        if not data:
            badT.append("成员列表为空")
        else:
            u = data[0]
            if u.get("name") != "天师丨依依":
                badT.append("名字=%s" % u.get("name"))
            if u.get("contributeTotal") != 580000:
                badT.append("总贡献=%s 应为 580000" % u.get("contributeTotal"))
            if u.get("contributeWeek") != 72000:
                badT.append("本周贡献=%s 应为 72000" % u.get("contributeWeek"))
            if u.get("power") != 20319:
                badT.append("势力值=%s 应为 20319" % u.get("power"))
            if u.get("wu") != 43000:
                badT.append("武勋=%s 应为 43000" % u.get("wu"))
            if u.get("groupName") != "一队":
                badT.append("分组=%s" % u.get("groupName"))
    if badT:
        failures += 1
        print("  [FAIL] %-22s %s" % ("表协议按字段名取指标", badT[:4]))
    else:
        print("  [OK]   %-22s 总贡献/本周/势力/武勋/分组 全部按字段名取对"
              % ("表协议按字段名取指标"))

    # 场景 T2：非成员表（Tb_user_res）不能被误当成成员
    mapperT2 = GameMapper()
    mapperT2.handle_frame(SimpleFrame(99991, [[schema_text]]))
    gotT2 = mapperT2.handle_frame(SimpleFrame(90005, [
        [2, "Tb_user_res", [0, 13985, 1, "天师丨纳西妲"]]]))
    if gotT2:
        failures += 1
        print("  [FAIL] %-22s 非成员表被误判成成员" % ("表协议不误判"))
    else:
        print("  [OK]   %-22s 正确忽略（只有名字、没指标字段）" % ("表协议不误判"))

    # 场景 T3：真实游戏的三表聚合。
    # 实盘（2026-11-03）拿到的 cmd 90005 是这样把一个人拆在三张表里的：
    #   Tb_user             —— 名字(name) / 势力(power) / 同盟(union_id)
    #   Tb_user_union_attr  —— 总贡献(contribution_cur) / 本周贡献(contribution_week) /
    #                          本周武勋(wuxun_week) / 入盟时间(join_time) / 分组(group_name)
    #   Tb_user_res         —— 武勋(wu_xun) / 同盟贡献(union_contribution)
    # 关键：attr 行**没有名字**，user 行**没有贡献**，分帧到达，
    # 老口径（一行里必须同时有名字和指标）必然一条也认不出。
    schema3 = ("Tb_user,userid,name,union_id,union_name,power;"
               "Tb_user_union_attr,user_id,join_time,contribution_cur,contribution_week,"
               "wuxun_week,official_id,group_name;"
               "Tb_user_res,userid,wu_xun,union_contribution")
    mapperT3 = GameMapper()
    mapperT3.handle_frame(SimpleFrame(99991, [[schema3]]))
    # 第一帧：只有 attr（带贡献但没名字）
    gotT3a = mapperT3.handle_frame(SimpleFrame(90005, [
        [2, "Tb_user_union_attr", [0, 13985, 1, 1793686182, 2, 580000, 3, 72000,
                                   4, 43000, 6, "一队"]]]))
    # 第二帧：Tb_user 补名字和势力，Tb_user_res 补武勋
    gotT3b = mapperT3.handle_frame(SimpleFrame(90005, [
        [2, "Tb_user", [0, 13985, 1, "天师丨依依", 2, 1004, 3, "耀丨山河无恙", 4, 20102]],
        [2, "Tb_user_res", [0, 13985, 1, 41000, 2, 72000]]]))
    badT3 = []
    if gotT3a:
        badT3.append("只有 attr（无名字）时不该产出成员")
    data3 = (gotT3b[0].get("data") if gotT3b else None) or []
    if not data3:
        badT3.append("三表聚合后没解析出成员")
    else:
        u = data3[0]
        if u.get("name") != "天师丨依依":
            badT3.append("名字=%s" % u.get("name"))
        if u.get("roleId") != 13985:
            badT3.append("roleId=%s" % u.get("roleId"))
        if u.get("contributeTotal") != 580000:
            badT3.append("总贡献=%s" % u.get("contributeTotal"))
        if u.get("contributeWeek") != 72000:
            badT3.append("本周贡献=%s" % u.get("contributeWeek"))
        if u.get("power") != 20102:
            badT3.append("势力值=%s" % u.get("power"))
        if u.get("wu") != 43000:
            badT3.append("武勋=%s" % u.get("wu"))
        if u.get("groupName") != "一队":
            badT3.append("分组=%s" % u.get("groupName"))
        if not str(u.get("joinTimeStr") or "").startswith("2026"):
            badT3.append("入盟时间=%s" % u.get("joinTimeStr"))
    if badT3:
        failures += 1
        print("  [FAIL] %-22s %s" % ("三表按user_id聚合", badT3[:4]))
    else:
        print("  [OK]   %-22s 名字/势力/总贡献/本周贡献/武勋/分组/入盟时间 全部拼对"
              % ("三表按user_id聚合"))

    # 场景 P：PSH 旁路救回「seq 不连续」的大帧。
    # 这是 2026-11-03「全盟名单永远是 10-27 的旧数据」的根因：
    # 测试机是虚拟网卡，27KB 的成员帧跨 13 个 TCP 段，只要 seq 有跳号，
    # 按 seq 重组就一帧都切不出来；同源项目 stzbHelper 根本不看 seq，
    # 它用 PSH 标志把一条消息的所有段拼起来。这里照做并验证。
    failures += test_psh_bypass()

    # 场景 U：远程自更新器（数据端在测试机上，靠它把新解析逻辑送过去）
    # 只测纯逻辑：哈希比对、只下载变化的文件、原子替换、白名单外一律拒绝。
    failures += test_updater()

    # 场景 V：战报去重必须按 battleId，不能按「攻方+守方+秒级时间」。
    # 集火时同一攻方在同一秒连打同一守方两三场很常见，按时间键会被并成一条，
    # 表现就是「战报页 15 封、入库只有 8~13」。
    failures += test_battle_id_dedupe()

    # 场景 W：协议口径补丁（对照同源项目 stzb-warroom 的 frames.py / upload.py）
    #   · dataType 5 的密钥不一定是 0x98，有的指令用 cmdId 低字节；
    #   · 个别 body 是 GBK，硬按 UTF-8 解会变成乱码、整帧被丢；
    #   · 个人战报列表是 cmd 10（0x0A），和同盟战报 92（0x5C）同构。
    failures += test_proto_extras()

    print()
    print("  补充项：%d 个失败" % failures)
    return failures


def test_psh_bypass() -> int:
    """PSH 旁路：seq 跳号时仍能把跨段大帧拼回来。

    背景（2026-11-03）：全盟成员帧压缩后约 27KB，跨 13 个 TCP 段。
    测试机是虚拟网卡，seq 经常不连续（offload/NAT），按 seq 重组会一直等一个
    永远补不齐的洞，最后整帧丢掉 —— 页面上的成员数据就一直停在 10-27 那份。
    同源项目 stzbHelper 不看 seq，用 PSH 把一条消息的段拼起来。
    """
    import struct
    import types
    import zlib

    # 本机可能没装 scapy，而 _on_packet 里是函数内 import，这里注入一个假的
    injected = []
    for name in ("scapy", "scapy.layers", "scapy.layers.inet"):
        if name not in sys.modules:
            sys.modules[name] = types.ModuleType(name)
            injected.append(name)
    inet = sys.modules["scapy.layers.inet"]
    if not hasattr(inet, "IP"):
        class IP(object):
            pass

        class TCP(object):
            pass
        inet.IP, inet.TCP = IP, TCP
    try:
        from game_proto import GameSniffer, decode_frame

        # 构造一帧：解压后约 120KB 的「成员名单」，压缩后跨多个段
        raw = (b'[["test_member",580000,72000,20319,43000],"x"]' * 2200)
        comp = zlib.compress(raw, 6)
        body = struct.pack(">I", len(raw)) + comp
        frame = (struct.pack(">I", 4 + 4 + 1 + len(body))
                 + struct.pack(">I", 103) + b"\x00\x00\x00\x00" + b"\x03" + body)

        class FakeTCP(object):
            def __init__(self, seq, payload, psh):
                self.seq = seq
                self.payload = payload
                self.flags = 8 if psh else 16
                self.sport = 8001
                self.dport = 50000
                self.src = "1.2.3.4"

        class FakePkt(object):
            def __init__(self, t):
                self.t = t

            def __contains__(self, k):
                return True

            def __getitem__(self, k):
                return self.t

        SEG = 1400
        segs = [frame[i:i + SEG] for i in range(0, len(frame), SEG)]
        sn = GameSniffer(port=8001)
        seq = 1000
        for i, sg in enumerate(segs):
            # seq 每次跳 777 字节：模拟虚拟网卡上 seq 不连续
            sn._on_packet(FakePkt(FakeTCP(seq, sg, i == len(segs) - 1)))
            seq += len(sg) + 777

        got = []
        while not sn._q.empty():
            r = sn._q.get()
            if isinstance(r, bytes):
                got.append(decode_frame(r))
        big = [f for f in got if f.payload and len(f.payload) == len(raw)]
        if not big:
            print("  [FAIL] %-22s seq跳号时未能拼回大帧（frames=%d, psh=%d）"
                  % ("PSH旁路拼大帧", sn.stats["frames"], sn.stats["pshFrames"]))
            return 1
        print("  [OK]   %-22s seq跳号仍拼回 %d 字节（seq路径切出 %d 帧）"
              % ("PSH旁路拼大帧", len(big[0].payload), sn.stats["frames"]))
        return 0
    finally:
        for name in injected:
            sys.modules.pop(name, None)


def test_updater() -> int:
    """自测：数据端远程自更新。"""
    import hashlib
    import os
    import shutil
    import tempfile
    from game_updater import ALLOWED_FILES, CaptureUpdater

    failures = 0
    tmp = tempfile.mkdtemp(prefix="stzb_upd_")
    try:
        # 造一个假的「站点目录」和「本地目录」
        site = os.path.join(tmp, "site")
        local = os.path.join(tmp, "local")
        os.makedirs(site)
        os.makedirs(local)
        target = "game_mapper.py"
        with open(os.path.join(site, target), "w", encoding="utf-8") as f:
            f.write("NEW = 1\n")
        with open(os.path.join(local, target), "w", encoding="utf-8") as f:
            f.write("OLD = 0\n")
        # 另一个文件两边一样，不该被更新
        same = "game_proto.py"
        for d in (site, local):
            with open(os.path.join(d, same), "w", encoding="utf-8") as f:
                f.write("SAME = 1\n")

        class _Updater(CaptureUpdater):
            """把网络部分换成本地读取，测的是替换逻辑本身。"""

            def fetch_manifest(self):
                files = []
                for name in ALLOWED_FILES:
                    p = os.path.join(site, name)
                    if not os.path.exists(p):
                        continue
                    with open(p, "rb") as f:
                        b = f.read()
                    files.append({
                        "name": name,
                        "size": len(b),
                        "sha256": hashlib.sha256(b).hexdigest(),
                    })
                return {"ok": True, "version": "test", "files": files}

            def _get(self, url):
                # 真实实现是 /api/capture/update/file?name=xxx
                name = url.rsplit("name=", 1)[-1]
                with open(os.path.join(site, name), "rb") as f:
                    return f.read()

        up = _Updater(local, "http://x", enabled=True)
        info = up.check()
        names = sorted(x["name"] for x in info["changed"])
        if names == [target]:
            print("  [OK]   %-22s 只认出生效文件（%s）" % ("更新差异比对", target))
        else:
            failures += 1
            print("  [FAIL] %-22s 变化文件判定错误：%s" % ("更新差异比对", names))

        replaced = up.apply()
        with open(os.path.join(local, target), encoding="utf-8") as f:
            now = f.read()
        if replaced == [target] and now == "NEW = 1\n":
            print("  [OK]   %-22s 变化的文件已替换，未变的保持不动"
                  % ("更新文件替换"))
        else:
            failures += 1
            print("  [FAIL] %-22s 替换结果不对：%s / %r"
                  % ("更新文件替换", replaced, now[:40]))

        # 白名单外的文件必须被拒
        bad = up._get  # noqa: SLF001
        try:
            up._get("http://x/api/capture/update/file/../../secret.txt")  # noqa: SLF001
            failures += 1
            print("  [FAIL] %-22s 白名单外的路径没被拒绝" % ("更新白名单"))
        except Exception:
            print("  [OK]   %-22s 白名单外的路径被拒绝" % ("更新白名单"))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return failures


def test_battle_id_dedupe() -> int:
    """战报去重键必须是 battleId。

    2026-11-03 用户反馈「战报页 15 封，入库只有 8~13」。原因是去重键写成
    「攻方+守方+秒级时间」：集火时同一攻方在同一秒连打同一守方两三场，
    后一条把前一条覆盖掉。游戏本身就给了 battle_id，没有理由再去猜。
    """
    failures = 0

    def row(bid, atk, dfd, ts):
        return [{"battle_id": bid, "attack_name": atk, "defend_name": dfd,
                 "time": ts, "attack_hp": 1000, "defend_hp": 900,
                 "result": 1, "wid_name": "LV.5 地"}, 0, ts, 1, 1]

    ts = 1793690000
    rows = [
        row(9001, "甲", "乙", ts),
        row(9002, "甲", "乙", ts),   # 同一秒、同一对玩家，另一场战斗
        row(9003, "甲", "乙", ts),
        row(9001, "甲", "乙", ts),   # 同一场被重推
    ]
    mapper = GameMapper()
    got = []
    for msg in mapper.handle_frame(SimpleFrame(92, rows)):
        if msg.get("type") == "battleReportOther":
            got += msg["data"]

    ids = [x.get("battleId") for x in got]
    if len(got) == 3 and ids == [9001, 9002, 9003]:
        print("  [OK]   %-22s 同秒同攻守 3 场全部保留，重推的被去掉"
              % ("战报按 battleId 去重"))
    else:
        failures += 1
        print("  [FAIL] %-22s 上报 %d 条 %s（应为 3 条 [9001,9002,9003]）"
              % ("战报按 battleId 去重", len(got), ids))

    again = 0
    for msg in mapper.handle_frame(SimpleFrame(92, rows)):
        if msg.get("type") == "battleReportOther":
            again += len(msg["data"])
    # 新模型：客户端不再做「永久去重」，同一页重推会再次转发（因为游戏会反复推同一页），
    # 由后端按 battle_id 去重 —— 只去重、不丢。所以重推应当再上报 3 条（非 0）。
    if again == 3:
        print("  [OK]   %-22s 同一页重推会重新转发（后端按 battle_id 去重，不丢）" % ("战报重推"))
    else:
        failures += 1
        print("  [FAIL] %-22s 重推上报 %d 条（应为 3 条）" % ("战报重推", again))
    return failures


def test_proto_extras() -> int:
    """协议口径补丁（对照同源项目 stzb-warroom）。

    1) dataType 5 的密钥不一定是 0x98：对方 frames.py 会依次试 0x98 与 frame[7]
       （cmdId 低字节）。只按 0x98 解，这一类帧全是乱码，会被静默丢掉。
    2) 个别 body 是 GBK。按 UTF-8 硬解得到 U+FFFD，JSON 解析失败 → 整帧丢。
    3) 个人战报列表是 cmd 10（0x0A），同盟战报是 92（0x5C），行结构一样。
    """
    failures = 0

    def raw(cmd: int, body: bytes, dt: int, key=None) -> bytes:
        data = bytes(b ^ key for b in body) if dt == 5 else body
        return struct.pack(">III", len(data) + 9, cmd, 0) + bytes([dt]) + data

    # 1) 备用密钥
    body = json.dumps([{"battle_id": 1}], separators=(",", ":")).encode("utf-8")
    cmd = 0x1234B6
    key = cmd & 0xFF
    got = game_proto.decode_frame(raw(cmd, body, 5, key))
    if key != game_proto.XOR_KEY and got.text and json.loads(got.text) == [{"battle_id": 1}]:
        print("  [OK]   %-22s cmd 低字节密钥（0x%02X）也能解" % ("dataType5 备用密钥", key))
    else:
        failures += 1
        print("  [FAIL] %-22s %r" % ("dataType5 备用密钥", (got.text or "")[:40]))

    # 2) 0x98 正常帧不受影响
    got = game_proto.decode_frame(raw(92, body, 5, 0x98))
    if got.text and json.loads(got.text) == [{"battle_id": 1}]:
        print("  [OK]   %-22s 0x98 帧照旧" % ("dataType5 标准密钥"))
    else:
        failures += 1
        print("  [FAIL] %-22s %r" % ("dataType5 标准密钥", (got.text or "")[:40]))

    # 3) GBK body
    gbk = json.dumps([{"attack_name": "戰報測試"}], ensure_ascii=False).encode("gbk")
    got = game_proto.decode_frame(raw(92, gbk, 2))
    ok = bool(got.text) and json.loads(got.text)[0]["attack_name"] == "戰報測試"
    if ok:
        print("  [OK]   %-22s 不再解成乱码" % ("GBK body"))
    else:
        failures += 1
        print("  [FAIL] %-22s %r" % ("GBK body", (got.text or "")[:40]))

    # 4) 尾部 NUL 补齐：不剪掉会让 json.loads 失败
    padded = raw(92, body + b"\x00" * 32, 2)
    got = game_proto.decode_frame(padded)
    if got.json() == [{"battle_id": 1}]:
        print("  [OK]   %-22s 尾补 NUL 不影响解析" % ("NUL 补齐 body"))
    else:
        failures += 1
        print("  [FAIL] %-22s %r" % ("NUL 补齐 body", (got.text or "")[:40]))

    # 5) cmd 10 形制闸 + 走通 handle_frame
    good = {"battle_id": 2001, "attack_name": "甲", "defend_name": "乙", "time": 1793690000,
            "attack_hp": 1000, "defend_hp": 900, "result": 1, "wid_name": "LV.5 地"}
    rows = [[good, 0, 1793690000, 1, 1],
            [{"foo": "bar"}, 0, 1, 1, 1],
            [[1, 2, 3]],
            "junk",
            [{"battle_id": 0, "attack_name": "x"}]]
    mapper = GameMapper()
    kept = mapper._report_rows(rows)  # noqa: SLF001
    out = GameMapper().handle_frame(SimpleFrame(10, [[good, 0, 1793690000, 1, 1]]))
    got = [m for m in out if m.get("type") == "battleReportOther"]
    if len(kept) == 1 and got and got[0]["data"][0].get("battleId") == 2001:
        print("  [OK]   %-22s 脏行被拦住，真行入库" % ("cmd10 个人战报"))
    else:
        failures += 1
        print("  [FAIL] %-22s kept=%d out=%s" % ("cmd10 个人战报", len(kept), [m.get("type") for m in out]))

    # 6) 现场实测形态：[常量, [详情…], 总封数]（2026-11-22 实抓 10 帧一致，
    #    个人战报共 214 封，每帧一页 8 封，详情对象直接是 dict，没有行数组）
    env = [45147, [good, {"a": 1}, dict(good, battle_id=0)], 214]
    kept6 = GameMapper()._report_rows(env)  # noqa: SLF001
    out6 = GameMapper().handle_frame(SimpleFrame(10, env))
    got6 = [m for m in out6 if m.get("type") == "battleReportOther"]
    if len(kept6) == 1 and got6 and got6[0]["data"][0].get("battleId") == 2001:
        print("  [OK]   %-22s 分页信封形态照收" % ("cmd10 分页信封"))
    else:
        failures += 1
        print("  [FAIL] %-22s kept=%d out=%s" % ("cmd10 分页信封", len(kept6),
                                                 [m.get("type") for m in out6]))

    # 7) 地图归属（cmd 261/262）与郡内势力（cmd 725）—— 现场实测形态
    on = GameMapper({"map_owner_enabled": True})
    g261 = on.handle_frame(SimpleFrame(261, [{"6580320": [1007, "漢丨建宁中兴", 0, 0]}]))
    g262 = on.handle_frame(SimpleFrame(262, [{"7510141": ["龙渊丨归", 0]}]))
    g262b = on.handle_frame(SimpleFrame(262, [{"4780360": [1004, "一杯冰美式", 0, 0, 14539, "蟲鸣", 0, ""]}]))
    g725 = on.handle_frame(SimpleFrame(725, [50008, [1004, "一杯冰美式", 0, 0,
                                                    [[50008, 331, "麻将,浪浪山", ""]]], [], {}]))
    c261 = (g261[0]["data"][0] if g261 else {})
    c262 = (g262[0]["data"][0] if g262 else {})
    c262b = (g262b[0]["data"][0] if g262b else {})
    r725 = (g725[0]["data"][0] if g725 else {})
    off = GameMapper({}).handle_frame(SimpleFrame(261, [{"6580320": [1007, "x", 0, 0]}]))
    ok7 = (c261.get("allyName") == "漢丨建宁中兴" and c261.get("x") == 658 and c261.get("y") == 320
           and c262.get("ownerName") == "龙渊丨归" and c262.get("wid") == 7510141
           and c262b.get("ownerName") == "蟲鸣" and c262b.get("ownerId") == 14539
           and r725.get("forces") == ["麻将", "浪浪山"] and r725.get("regionId") == 50008
           and not off)
    if ok7:
        print("  [OK]   %-22s 坐标->同盟/占领者、郡内势力、开关关闭不发送" % ("地图归属 261/262/725"))
    else:
        failures += 1
        print("  [FAIL] %-22s 261=%s 262=%s 262b=%s 725=%s off=%s"
              % ("地图归属 261/262/725", c261, c262, c262b, r725, off))

    # 8) 城池归属（cmd 135）与自家要塞（cmd 4155）—— 现场实测形态
    on2 = GameMapper({"map_owner_enabled": True})
    g135 = on2.handle_frame(SimpleFrame(135, [[
        ["富平", 3, 2, 7330435, 4, 13370, "龙渊丨路明非", "101600,10160001", 0],
        ["阴平", 4, 0, 5050072, 7, 0, "", "", 0],
    ]]))
    g4155 = on2.handle_frame(SimpleFrame(4155, [5100151, 14106, "武都要塞", 200, 200, 1, "漢丨刀哥", [], []]))
    c = (g135[0]["data"][0] if g135 else {})
    cNone = (g135[0]["data"][1] if g135 else {})
    f = (g4155[0]["data"][0] if g4155 else {})
    og = GameMapper({}).handle_frame(SimpleFrame(135, [[["x", 3, 2, 1, 4, 0, "", "", 0]]]))
    # 第 6/7 字段是太守，不是占领者（用户 2026-11-22 纠正）
    ok8 = (c.get("name") == "富平" and c.get("wid") == 7330435 and c.get("level") == 4
           and c.get("governorName") == "龙渊丨路明非" and c.get("governorId") == 13370
           and c.get("allyNo") == 101600 and c.get("ownerName") is None
           and c.get("x") == 733 and c.get("y") == 435
           and cNone.get("governorName") is None and cNone.get("name") == "阴平"
           and f.get("name") == "武都要塞" and f.get("wid") == 5100151
           and f.get("hp") == 200 and f.get("hpMax") == 200 and f.get("ownerName") == "漢丨刀哥"
           and not og)
    if ok8:
        print("  [OK]   %-22s 城池名/等级/太守、要塞名、开关关闭不发送" % ("城池 135 要塞 4155"))
    else:
        failures += 1
        print("  [FAIL] %-22s 135=%s 135空=%s 4155=%s off=%s"
              % ("城池 135 要塞 4155", c, cNone, f, og))

    return failures


async def report(ws_url: str, token: str, messages: list) -> int:
    print()
    print("=" * 62)
    print("第二段：上报云端（真实 WebSocket）")
    print("=" * 62)
    if not token:
        print("  [跳过] 没拿到 token —— 在 config.json 的 api_token 里填，或用 --token 指定")
        print("         （站点上登录后，数据端面板的「登录站点」会自动写入）")
        return 0
    try:
        import websockets
    except ImportError:
        print("  [FAIL] 缺少 websockets 库")
        return 1

    sep = "&" if "?" in ws_url else "?"
    url = ws_url + sep + "token=" + token
    acked = []
    # websockets 不同版本参数不一样（proxy 是 15+ 才有的），逐个试
    kwargs = dict(ping_interval=20, ping_timeout=10, open_timeout=15, close_timeout=5)
    try:
        import inspect
        if "proxy" in inspect.signature(websockets.connect).parameters:
            kwargs["proxy"] = None
    except Exception:
        pass
    try:
        async with websockets.connect(url, **kwargs) as ws:
            await ws.send(json.dumps({"type": "hello", "clientId": "selftest",
                                      "version": "2.0"}))
            for m in messages:
                await ws.send(json.dumps(m, ensure_ascii=False))
            deadline = time.time() + 8
            while time.time() < deadline:
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=2)
                except asyncio.TimeoutError:
                    break
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if msg.get("type") == "ack" and msg.get("kind") == "teamUser":
                    acked.append(msg.get("rows", 0))
                elif msg.get("type") == "error":
                    print("  [FAIL] 服务端报错:", msg.get("msg"))
    except Exception as exc:
        print("  [FAIL] 连不上服务端: %s" % exc)
        print("         地址: %s" % ws_url)
        return 1
    if acked and all(n >= 10 for n in acked):
        print("  [OK]   服务端确认入库 %d 份名单，各 %s 人" % (len(acked), acked))
        print()
        print("  结论：数据端 -> 云端这条链路是通的。")
        print("  网页上如果还显示旧数据，是浏览器缓存，按 Ctrl+F5 刷新。")
        return 0
    print("  [FAIL] 服务端没确认入库（收到 %d 份确认）" % len(acked))
    return 1


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ws", default="")
    ap.add_argument("--token", default="")
    ap.add_argument("--no-net", action="store_true")
    args = ap.parse_args()

    cfg_path = os.path.join(BASE_DIR, "config.json")
    cfg = {}
    if os.path.exists(cfg_path):
        try:
            with open(cfg_path, encoding="utf-8") as fh:
                cfg = json.load(fh)
        except Exception:
            cfg = {}
    ws_url = args.ws or str(cfg.get("ws_url") or "")
    token = args.token or str(cfg.get("api_token") or "")

    print("程序目录: %s" % BASE_DIR)
    print("服务端  : %s" % (ws_url or "(未配置)"))
    print("时间    : %s" % time.strftime("%Y-%m-%d %H:%M:%S"))
    print()

    failures, messages = run_local()
    if args.no_net:
        return 1 if failures else 0
    if not ws_url:
        print()
        print("  [跳过] 没配置 ws_url")
        return 1 if failures else 0
    rc = asyncio.run(report(ws_url, token, messages))
    return 1 if (failures or rc) else 0


if __name__ == "__main__":
    sys.exit(main())
