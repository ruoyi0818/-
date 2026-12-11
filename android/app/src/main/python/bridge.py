# -*- coding: utf-8 -*-
"""Android 端解码桥接层
=====================

抓包端的「解码」逻辑全部复用桌面端 capture-client 里已经验证过的纯 Python
解码器（game_proto / game_mapper / game_march / game_baowu / game_battle /
game_data / game_affix / game_heroes）。这里只做一件事：把安卓抓包层喂进来的
**下行 TCP 字节流** 交给 game_proto 的 TcpAssembler 重组、按帧头切帧、decode_frame
解成 Frame，再交给 GameMapper.handle_frame 翻成后端消息，返回 JSON 字符串给 Kotlin。

为什么不放 Kotlin 里重写一遍：解码字段映射（5028 行军广播、主公簿、战报、阵容…）
在 game_mapper 里上千行，重写成 Kotlin 既慢又容易错；用 Chaquopy 直接复用
已验证代码，桌面端和安卓端共用同一套解码，行为完全一致。

接口（供 Kotlin 通过 Chaquopy 调用）：
    b = StzbBridge()
    b.configure(cmd=5028, dungeon="", detail=False)
    json_str = b.feed(flow_key, bytearray_or_bytes)   # 一段下行字节
    b.reset(flow_key)                                  # 连接关闭时清掉该流
    summary = b.cmd_summary()                          # dict: cmd -> 计数
"""

from __future__ import annotations

import json
import re
import time
from typing import Any, Dict, List, Optional, Tuple

import game_proto
import game_mapper
import game_march
import game_heroes


# 一条 TCP 连接（下行字节流）对应一个重组器 + 已经喂进去的字节总数（用作伪 seq）。
# 透明代理给我们的是「按序到达」的字节流，所以 seq 直接用累计偏移即可，
# TcpAssembler 的丢段/重传逻辑不会被触发，纯追加。
class _Flow:
    __slots__ = ("asm", "offset")

    def __init__(self) -> None:
        self.asm = game_proto.TcpAssembler()
        self.offset = 0


# ---- 「点了哪块地」识别：切上行帧 + XOR 解出 [x,y] ---------------------------
# 战场地图 1500×1500，合法坐标 8~1498（与后端 wid = x*10000+y 同一口径）。
#
# 【2026-11-22 实测定案】以前一直认不出来，是因为连错三步假设：
#   ① 以为坐标是二进制整数 —— 其实客户端发的是明文 ASCII "[494,216]"；
#   ② 以为上行不能按帧解析 —— 其实上行帧结构完整，只是**和下行版式不同**：
#        len(4) + 0xB05B(4) + 0x371A(4) + token(32) + cmd(4) + 07 05 09 + key(1) + 05 + 密文
#      没有 dataType 字节，所以拿下行的 decode_frame 去解必然整帧失败；
#   ③ 密文只做了**逐字节 XOR**，key 就明写在密文前一个字节。
#      实测样本（官服渠道，桌面端双向抓包 2026-11-22 09:14）：
#        key=0xA1  fa9598958d939097fc  →  [494,216]   玩家最后点的那块地
#        key=0x10  4b2429243c2221284d  →  [494,218]
#        cmd 5025  解出 [489,509,154,174,0,0] → 视口矩形 x1,x2,y1,y2
#        cmd 262   解出 [11] → 图层号；cmd 725 解出 [0] → 区域势力
#
# 所以识别规则**不认 cmd 号**（各渠道服可能不同），只认形态：
#   「某个 0x05 之后那段密文，用前一个字节当 key 解出来，恰好是两个坐标」。
# 图层号 [11]、矩形 [x1,x2,y1,y2] 天然被排除；再叠加「该格必须有已知队伍」，
# 误报不会打扰人。
_COORD_MIN, _COORD_MAX = 8, 1498
_NUM_RE = re.compile(r'\d{1,4}')

# 上行帧魔数：去掉 4 字节长度前缀后，帧体开头固定是它
_UP_MAGIC = b'\x00\x00\xb0\x5b'
# 点地明文形态：整个数据段就是 "[494,216]"
_CLICK_RE = re.compile(r'\[(\d{1,4}),(\d{1,4})\]')
# 明文长度区间："[8,8]" 5 字节 ~ "[1498,1498]" 11 字节
_CLICK_MIN, _CLICK_MAX = 5, 12
# 出征明文形态：长参数表，前两项是目标格 wid、部队 ID，后面还有 8 个参数位
#   实测：[5020156, 50501564, 0,0,0,"",0,0,[],0,0]
_MARCH_RE = re.compile(r'^\[\s*(\d{5,12})\s*,\s*(\d{5,12})\s*,')
_MARCH_MIN, _MARCH_MAX = 20, 240
# 短包阈值：点地请求一定在这个长度以内，诊断页只留这些小包
_SMALL_PKT = 512
# 每个流留多少字节做跨段拼接（点地帧 60~70 字节，4KB 足够）
_UP_BUF_MAX = 4096
# 同一格点击的去重窗口（秒）。同一次点击会连发多个上行包，太短会重复弹窗；
# 太长会把「想再点一下刷新这格」吃掉，用户看到的就是悬浮窗不刷新。
_CLICK_DEDUP_SEC = 1.2


def _xor_bytes(data: bytes, key: int) -> bytes:
    if not key:
        return data
    return bytes(b ^ key for b in data)


def _click_at(frame: bytes) -> Optional[Tuple[int, int, int]]:
    """在一段帧体里找「点地块」坐标，返回 (x, y, 密文起点偏移) 或 None。

    传进来的可以是完整帧体，也可以是半截/多帧混在一起的原始字节 —— 规则只看
    「0x05 + 前一个字节当 key + 后面解出 [x,y]」这个形态，不依赖帧头位置。
    """
    n = len(frame)
    if n < 16 or n > 8192:
        return None
    for p in range(2, n - 1):
        if frame[p] != 0x05:
            continue
        body = frame[p + 1:]
        if not (_CLICK_MIN <= len(body) <= _CLICK_MAX):
            continue
        plain = _xor_bytes(body, frame[p - 1])
        try:
            txt = plain.decode('ascii')
        except Exception:
            continue
        m = _CLICK_RE.fullmatch(txt)
        if m is None:
            continue
        x, y = int(m.group(1)), int(m.group(2))
        if _COORD_MIN <= x <= _COORD_MAX and _COORD_MIN <= y <= _COORD_MAX:
            return x, y, p + 1
    return None


def _split_wid(v: Any) -> Optional[Tuple[int, int]]:
    """wid（x*10000+y）还原成坐标，越界返回 None。"""
    x, y = divmod(_to_int(v), 10000)
    if _COORD_MIN <= x <= _COORD_MAX and _COORD_MIN <= y <= _COORD_MAX:
        return x, y
    return None


def _split_unit(unit: Any) -> Optional[Tuple[Tuple[int, int], int]]:
    """拆部队 ID：末位是队伍槽位，前缀是出发城 wid。

    2026-11-22 实测（桌面端双向抓包）：出发城 (505,156)，第 4 队 = 50501564、
    第 5 队 = 50501565，即 unit = 出发城wid*10 + 槽位。两边都要落在合法坐标内
    才认，蒙不上就返回 None（宁可不显示，不给错数据）。
    """
    city, slot = divmod(_to_int(unit), 10)
    if not (1 <= slot <= 9):
        return None
    xy = _split_wid(city)
    if xy is None:
        return None
    return xy, slot


def _march_at(frame: bytes) -> Optional[Dict[str, Any]]:
    """在一段帧体里找「出征请求」，返回 {tx,ty,tid,unit,cx,cy,city,slot} 或 None。

    与 _click_at 同一套形态规则（不认子命令号），区别只在明文形态：
    点地是 "[494,216]"，出征是十几个参数的长表。逗号数 <7 直接排除，
    所以点地、视口矩形、图层号都不会被误认。
    """
    n = len(frame)
    if n < 24 or n > 8192:
        return None
    for p in range(2, n - 1):
        if frame[p] != 0x05:
            continue
        body = frame[p + 1:]
        if not (_MARCH_MIN <= len(body) <= _MARCH_MAX):
            continue
        plain = _xor_bytes(body, frame[p - 1])
        try:
            txt = plain.decode('ascii')
        except Exception:
            continue
        if txt.count(',') < 7:
            continue
        m = _MARCH_RE.match(txt)
        if m is None:
            continue
        tid = int(m.group(1))
        txy = _split_wid(tid)
        if txy is None:
            continue
        unit = int(m.group(2))
        info: Dict[str, Any] = {
            'tx': txy[0], 'ty': txy[1], 'tid': tid, 'unit': unit,
            'cx': None, 'cy': None, 'city': None, 'slot': None, 'text': txt,
        }
        got = _split_unit(unit)
        if got is not None:
            cxy, slot = got
            info['cx'], info['cy'] = cxy[0], cxy[1]
            info['city'] = cxy[0] * 10000 + cxy[1]
            info['slot'] = slot
        return info
    return None


def _hunt_text_str(txt: str, limit: int = 3) -> List[Tuple[int, int, str, int]]:
    """纯文本（已解码的 str）里的坐标对，供下行诊断用。"""
    if not txt:
        return []
    nums: List[Tuple[int, int]] = []
    for m in _NUM_RE.finditer(txt):
        nums.append((int(m.group(0)), m.start()))
    out: List[Tuple[int, int, str, int]] = []
    for i in range(len(nums) - 1):
        x, off = nums[i]
        y = nums[i + 1][0]
        if _COORD_MIN <= x <= _COORD_MAX and _COORD_MIN <= y <= _COORD_MAX:
            out.append((x, y, 'text', off))
            if len(out) >= limit:
                break
    return out


def _to_int(v: Any, d: int = 0) -> int:
    try:
        return int(v)
    except Exception:
        return d


def _hero_troop(cid: Any, name: Any = '') -> str:
    """武将兵种（骑/步/弓/器械）。HERO_NAMES 的值格式是「名字|兵种|国家」。"""
    info = None
    try:
        info = game_heroes.HERO_NAMES.get(_to_int(cid))
        if info is None and name:
            for v in game_heroes.HERO_NAMES.values():
                if str(v).split('|')[0] == str(name):
                    info = v
                    break
    except Exception:
        info = None
    if not info:
        return ''
    parts = str(info).split('|')
    return parts[1] if len(parts) > 1 else ''


def _coord_pairs(text: str, limit: int = 3) -> List[Tuple[int, int]]:
    """从一段文本里找出所有「相邻两个数都像坐标」的组合。"""
    if not text:
        return []
    nums: List[int] = []
    for m in _NUM_RE.finditer(text):
        try:
            nums.append(int(m.group(0)))
        except Exception:
            continue
    out: List[Tuple[int, int]] = []
    for i in range(len(nums) - 1):
        x, y = nums[i], nums[i + 1]
        if _COORD_MIN <= x <= _COORD_MAX and _COORD_MIN <= y <= _COORD_MAX:
            out.append((x, y))
            if len(out) >= limit:
                break
    return out


def _parse_coord(v: Any) -> Optional[Tuple[int, int]]:
    """fromCoord / toCoord 可能是 "x,y" 字符串、[x,y] 数组或 {x,y}。"""
    if v is None:
        return None
    if isinstance(v, (list, tuple)) and len(v) >= 2:
        return _to_int(v[0], -1), _to_int(v[1], -1)
    if isinstance(v, dict):
        x = v.get('x', v.get('X'))
        y = v.get('y', v.get('Y'))
        if x is not None and y is not None:
            return _to_int(x, -1), _to_int(y, -1)
        return None
    txt = str(v).strip()
    if not txt:
        return None
    if ',' in txt:
        a, b = txt.split(',', 1)
        return _to_int(a, -1), _to_int(b, -1)
    return None


def _norm_coord(v: Any) -> str:
    """坐标显示规范化：'503,0215' → '503,215'（游戏按 4 位补零，展示时不带前导零）。"""
    txt = str(v or '').strip()
    if ',' not in txt:
        return txt
    a, b = txt.split(',', 1)
    try:
        return '%d,%d' % (int(a), int(b))
    except Exception:
        return txt


# 盟名里常见的装饰符号：全角空格、分隔符、「丨」「『』」这类，比对前统一剔掉
_UNION_NAME_NOISE = ' \t\r\n\u3000·・|｜/\\,，、-—_【】[]『』「」()（）"\'“”‘’'


def _norm_union_name(s: Any) -> str:
    txt = str(s or '')
    return ''.join(ch for ch in txt if ch not in _UNION_NAME_NOISE).strip()


def _same_union_name(a: Any, b: Any) -> bool:
    """两个盟名是否同一家（归一化后相等，或长名互相包含）。

    服务端用的是 allianceScope.matchesUnion（同口径：前后缀包含），这里只是
    本地兜底，宁可比服务端更保守 —— 三个字以上才允许包含匹配，避免「战」这种
    单字把不相干的盟认成自家。"""
    na, nb = _norm_union_name(a), _norm_union_name(b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    return len(na) >= 3 and len(nb) >= 3 and (na in nb or nb in na)


def _side_of(t: Dict[str, Any], self_union: int, self_union_name: str = '',
             member_ids: Any = None, member_names: Any = None) -> str:
    """敌我标记 —— 【2026-12-03 第二轮】改为「游戏实时盟名 > 名单 ID > 名字 > unionId」。

    🔴 上一版把「角色ID/玩家名 ∈ 本盟名单」放在最前面，被真实数据打穿：
    5028 行军行几乎不带 roleId（线上指纹表 3357 支队伍 role_id 全空），实际生效的
    只有名字，而名字既会跨服重名（本服「听雨丨十八」vs 别服「听雨丨飞地盟」的
    「听雨丨十八」），也会因为成员转盟而变成「昨天的队友」。实测 24% 的外盟队伍
    因此被判成我方，被「隐藏我方」一起隐藏。

    现在：队伍带盟名、且知道自己盟名时，**盟名说了算**（这是游戏实时下发的当前归属）；
    盟名缺失才退回名单 ID / 名字 / unionId。判不出来给空串，绝不默认 enemy。
    """
    uid = str(t.get('unionId') or '').strip()
    name = str(t.get('alliance') or '').strip()
    rid = str(t.get('roleId') or '').strip()
    player = str(t.get('player') or '').strip()
    ids = member_ids if isinstance(member_ids, (set, frozenset)) else None
    names = member_names if isinstance(member_names, (set, frozenset)) else None
    # ① 盟名优先（实时归属），能判定就定死
    if name and self_union_name:
        return 'ours' if _same_union_name(name, self_union_name) else 'enemy'
    # ② 盟名缺失：角色ID（最硬）→ 玩家名 → unionId
    if ids and rid and rid in ids:
        return 'ours'
    if names and player:
        pn = _norm_union_name(player)
        if len(pn) >= 2 and pn in names:
            return 'ours'
    if uid and self_union:
        return 'ours' if uid == str(self_union) else 'enemy'
    # ③ 有证据但都对不上 → 敌方；④ 什么都没有 → 空串
    if uid or name or rid or player:
        return 'enemy'
    return ''


def _team_brief(t: Dict[str, Any], self_union: int = 0,
                self_union_name: str = '') -> Dict[str, Any]:
    """行军行 → 通知/列表用的精简队伍（含武将兵种）。"""
    heroes = []
    for h in (t.get('heroes') or []):
        if not isinstance(h, dict):
            continue
        # 兵种必须用「玩家实际带的兵」：5028 的 I_SEATS 阵位串（game_march 已解成
        # troopName，如「骑兵/步兵/弓兵/器械」）。同一武将换兵种是常规玩法，
        # 武将表里的兵种只是默认值，只能当兜底 —— 有 troopName 就绝不用它覆盖。
        tn = str(h.get('troopName') or h.get('troop') or '')
        if not tn:
            tn = _hero_troop(h.get('id'), h.get('name'))
        heroes.append({
            'name': h.get('name') or '',
            'troop': tn,
            'level': _to_int(h.get('level')),
        })
    # 敌方队伍的武将游戏本身就不下发（卡牌串全是 0），但阵位兵种是公开的。
    # 所以兵种必须单独成字段带出去，否则「有兵种没武将」时会显示成一片空白。
    seats = []
    for st in (t.get('troopSeats') or []):
        if not isinstance(st, dict):
            continue
        seats.append({'position': st.get('position') or '',
                      'troop': st.get('troopName') or ''})
    return {
        'player': t.get('player') or '',
        'alliance': t.get('alliance') or '',
        # 【2026-11-29 敌我标记】ours=我方 / enemy=敌方 / ''=证据不足
        # 【2026-12-03】优先用 _enrich_teams 已经写进消息行的 side（成员名单判定），
        # 保证本地索引、悬浮窗、服务端三处口径一致。
        'side': t.get('side') or _side_of(t, self_union, self_union_name),
        'unionId': t.get('unionId') or '',
        # 角色ID：客户端按成员名单自己核对「是不是自己人」时用
        'roleId': t.get('roleId') or '',
        'state': t.get('stateLabel') or t.get('state') or '',
        'from': _norm_coord(t.get('fromCoord')),
        'to': _norm_coord(t.get('toCoord')),
        'arriveAt': t.get('arriveAt') or '',
        'remainSec': t.get('remainSec'),
        'marchId': t.get('marchId') or '',
        'heroes': heroes,
        # 敌方队伍拿不到武将时，用这三项回答「是什么兵」
        'troopTypes': list(t.get('troopTypes') or []),
        'teamType': t.get('teamType') or '',
        'troopSeats': seats,
        'pointName': t.get('pointName') or '',
        'inPoint': bool(t.get('inPoint')),
    }


class StzbBridge:
    """解码桥。Kotlin 侧持有一个实例反复调用 feed()。"""

    def __init__(self) -> None:
        self.mapper = game_mapper.GameMapper()
        # flow_key -> _Flow
        self._flows: Dict[str, _Flow] = {}
        # 防御：单实例里流太多（理论上一个游戏同时没几条 8001 连接）就清最旧的
        self._max_flows = 64
        # ---- 上行（游戏→服务器）：不走帧解析，直接对原始字节做多形态坐标猎取 ----
        self._up_buf: Dict[str, bytes] = {}      # 每连接的上行拼接缓冲（按 4 字节长度前缀切帧）
        self._up_frames: int = 0                 # 上行段数
        self._up_bytes: int = 0                  # 上行总字节
        self._up_modes: Dict[str, int] = {}      # 形态 -> 候选数（负数=噪声丢弃）
        self._up_hits: Dict[str, int] = {}       # 形态 -> 真命中数（该格有队伍）
        self._up_pkts: List[Dict[str, Any]] = [] # 最近的小包十六进制，供现场诊断
        self._down_cand: List[Dict[str, Any]] = []  # 下行里「含坐标且该格有队伍」的小帧
        self._click_at: Dict[Tuple[int, int], float] = {}
        # ---- 队伍索引：wid -> [队伍摘要]，由 5028 行军广播维护 ----
        self._teams: Dict[int, List[Dict[str, Any]]] = {}
        self._team_at: float = 0.0

    # -- 配置 ---------------------------------------------------------------

    def configure(self, cmd: Any = None, dungeon: str = "", detail: bool = False,
                  lite: bool = False) -> None:
        """对齐桌面端 client.py 的 set_cmd / set_dungeon / set_detail_mode。

        lite=True 时 mapper 只解析战报(92/10)与 5028 行军——未登录精简抓包用。
        """
        if cmd is not None:
            try:
                game_march.set_cmd(int(cmd))
            except Exception:
                pass
        game_march.set_dungeon(dungeon or "")
        self.mapper.set_detail_mode(bool(detail))
        self.set_lite(lite)

    def set_lite(self, enabled: bool = False) -> None:
        """运行时切换精简解码：登录成功后 Kotlin 调 setLite(false) 解除。"""
        try:
            self.mapper.set_lite(bool(enabled))
        except Exception:
            pass

    # -- 流管理 -------------------------------------------------------------

    def _flow(self, key: str) -> _Flow:
        f = self._flows.get(key)
        if f is None:
            if len(self._flows) >= self._max_flows:
                # 随便清一个（这里不追求 LRU，流数量极小）
                try:
                    old = next(iter(self._flows))
                    self._flows.pop(old, None)
                except StopIteration:
                    pass
            f = self._flows[key] = _Flow()
        return f

    def reset(self, key: str) -> None:
        self._flows.pop(key, None)

    # -- 核心：喂下行字节，返回解码消息（JSON 字符串） -----------------------

    def feed(self, key: str, data: Any) -> str:
        """data: bytes / bytearray / list[int]。返回 JSON 数组字符串（可能为空 []）。"""
        if not data:
            return "[]"
        if not isinstance(data, (bytes, bytearray)):
            try:
                data = bytes(data)
            except Exception:
                return "[]"

        f = self._flows.get(key)
        if f is None:
            f = self._flows[key] = _Flow()

        # 按序喂入：seq = 当前累计偏移，payload = 这一批字节
        frames: List[bytes] = f.asm.feed(f.offset, bytes(data))
        f.offset += len(data)

        messages: List[Dict[str, Any]] = []
        for raw in frames:
            try:
                frame = game_proto.decode_frame(raw)
            except Exception:
                continue
            try:
                messages.extend(self.mapper.handle_frame(frame))
            except Exception as exc:  # 单帧解析失败不能拖垮整条流
                print("[bridge] handle_frame 失败 cmd=%s: %s" % (getattr(frame, "cmd", "?"), exc))
            self._scan_down(frame)
        self._derive_attendance(messages)
        # 【审计修复】2026-12-10：_enrich_teams 是每帧必走路径，历史事故
        # （self.team_user_stat 属性归属错误）就是这里抛 AttributeError 让整批
        # marchTeam/战报解码失败，表现为「抓不到包」。属性错误虽已修，但调用处
        # 仍裸奔；加 try 隔离——补兵种/敌我标记失败只跳过这一步，消息照常返回。
        try:
            self._enrich_teams(messages)
        except Exception as exc:
            print("[bridge] _enrich_teams 失败（已跳过，不影响消息返回）: %s" % exc)
        try:
            self._index_teams(messages)
        except Exception as exc:
            print("[bridge] _index_teams 失败（已跳过）: %s" % exc)
        try:
            return json.dumps(messages, ensure_ascii=False)
        except Exception:
            return "[]"

    # -- 详细战报模式下补出攻城考勤 -----------------------------------------

    def _derive_attendance(self, messages: List[Dict[str, Any]]) -> None:
        """安卓端固定开「详细战报」，此时 mapper 不再产出考勤，这里补一次。

        game_mapper._absorb_rows 在 detail_mode 下会跳过 attendance 生成
        （桌面端的口径是「看详情会顶掉考勤列表」）。但手机上两种情况要同时看：
        既要阵容明细，又要攻城考勤，所以桥接层用同一套判据补出来，字段一致。
        """
        mapper = self.mapper
        events: List[Dict[str, Any]] = []
        for msg in messages:
            if msg.get("type") != "battleReportOther":
                continue
            for vo in msg.get("data") or []:
                if not isinstance(vo, dict) or not vo.get("isCity"):
                    continue
                try:
                    event = mapper._attendance_event(vo)
                except Exception:
                    event = None
                if event:
                    events.append(event)
        if events:
            messages.append({"type": "attendance", "data": events})

    # -- 队伍索引（5028 行军广播 → wid 索引） --------------------------------

    def _self_union(self) -> int:
        """捕获端自己的游戏 unionId：cmd 100 权威值优先，退化 self_union_id 投票。"""
        try:
            info = getattr(self.mapper, 'union_info', None) or {}
            return _to_int(info.get('unionId'), 0) or _to_int(getattr(self.mapper, 'self_union_id', 0), 0)
        except Exception:
            return 0

    def _self_union_name(self) -> str:
        """捕获端自己的盟名（概况包 cmd 100）。unionId 还没到时用它兜底判敌我。"""
        try:
            info = getattr(self.mapper, 'union_info', None) or {}
            return str(info.get('unionName') or '').strip()
        except Exception:
            return ''

    def _self_member_sets(self):
        """本盟成员名单（角色ID / 归一化名字），30 秒缓存。

        【2026-12-03】用户口径「直接核对同盟人员名单，ID 一样就不显示」的本地落点。
        名单来自 mapper.team_users（成员名单帧 roleId）；5028 行军行也带同一个角色ID。
        名单帧几百行，不能每条行军帧都重扫，缓存 30 秒。
        """
        now = time.time()
        hit = getattr(self, '_member_cache', None)
        if hit and now - hit[0] < 30:
            return hit[1], hit[2]
        ids, names = set(), set()
        try:
            users = getattr(self.mapper, 'team_users', None) or {}
            for u in users.values():
                if not isinstance(u, dict):
                    continue
                rid = str(_to_int(u.get('roleId'), 0) or '')
                if rid and rid != '0':
                    ids.add(rid)
                nm = _norm_union_name(u.get('name'))
                if len(nm) >= 2:
                    names.add(nm)
        except Exception:
            pass
        # 🔴【2026-12-03 护栏】名单不可能超过游戏单盟上限（380）。超了说明这份
        # team_users 是「多个服/多个盟」混在一起的（union_id 跨服撞号，X108 与
        # X6172 都是 #1007），而角色ID 是每服各自递增的 —— 混进来的号必然和本服
        # 毫不相干的玩家撞号，拿它判敌我会把大半敌人标成「我方」并隐藏。
        # 宁可不判（退回 unionId/盟名），也不能拿脏名单隐藏队伍。
        if len(ids) > 420:
            # 🔴 统计量在 GameMapper 上（`game_mapper.py: self.team_user_stat`），
            # 不在 StzbBridge。2026-12-03 这里误写成 `self.team_user_stat`，
            # AttributeError 让 `_self_member_sets()` 整个抛出去 → 每条 marchTeam /
            # teamUser 帧解码都失败（用户截图：满屏「解码异常: 'StzbBridge' object
            # has no attribute 'team_user_stat'」）→ 表现就是「抓不到包」。
            # 统计不上就算了，绝不能让它影响抓取。
            try:
                stat = getattr(self.mapper, "team_user_stat", None)
                if isinstance(stat, dict):
                    stat["memberUntrusted"] = len(ids)
            except Exception:
                pass
            ids, names = set(), set()
        self._member_cache = (now, ids, names)
        return ids, names

    def _enrich_teams(self, messages: List[Dict[str, Any]]) -> None:
        """给 marchTeam 的每个武将补「兵种」，并写入敌我标记 side。

        兵种：游戏帧里只有卡牌 ID，界面要显示骑/步/弓。
        敌我：以前这里只算 brief（Python 自己的索引），Kotlin 的本地索引读的是
        **原始 marchTeam 消息**，根本没有 side 字段 —— 个人查询源（纯本地）里
        Team.side 恒为空，悬浮窗「隐藏我方」永远过滤不掉队友。现在把 side
        直接写进消息行，两端读到的是同一个判定结果。
        """
        member_ids, member_names = self._self_member_sets()
        self_union = self._self_union()
        self_name = self._self_union_name()
        for msg in messages:
            if msg.get('type') != 'marchTeam':
                continue
            for t in (msg.get('data') or []):
                if not isinstance(t, dict):
                    continue
                t['side'] = _side_of(t, self_union, self_name, member_ids, member_names)
                for h in (t.get('heroes') or []):
                    if not isinstance(h, dict):
                        continue
                    # troopName 来自 5028 的阵位兵种串，优先；没有才用武将表兜底。
                    if not h.get('troopName'):
                        h['troopName'] = _hero_troop(h.get('id'), h.get('name'))
                    if not h.get('troop'):
                        h['troop'] = h.get('troopName') or ''

    def _index_teams(self, messages: List[Dict[str, Any]]) -> None:
        """把 marchTeam 消息按「目标格」建索引。同一队伍再次出现就覆盖旧状态。"""
        touched = False
        for msg in messages:
            if msg.get('type') != 'marchTeam':
                continue
            for t in (msg.get('data') or []):
                if not isinstance(t, dict):
                    continue
                # 驻守/停留帧常常只带锚点（toCoord 为空）：以前这里整条丢弃，
                # Python 侧索引里没有驻守队 → 「点要塞里的驻守队」查不到。
                # 按 目标 → 锚点 → 出发 依次兜底（与 Kotlin LandWatch.absorb 同口径）。
                coord = (_parse_coord(t.get('toCoord'))
                         or _parse_coord(t.get('anchorCoord'))
                         or _parse_coord(t.get('fromCoord')))
                if not coord:
                    continue
                x, y = coord
                if not (_COORD_MIN <= x <= _COORD_MAX and _COORD_MIN <= y <= _COORD_MAX):
                    continue
                wid = x * 10000 + y
                brief = _team_brief(t, self._self_union(), self._self_union_name())
                key = brief.get('marchId') or brief.get('player') or ''
                rows = self._teams.get(wid) or []
                # 同一支部队只留最新一条（换目标格时旧格要清掉）
                rows = [r for r in rows if (r.get('marchId') or r.get('player')) != key]
                rows.append(brief)
                self._teams[wid] = rows
                touched = True
        if touched:
            self._team_at = time.time()

    def land_teams(self, x: Any, y: Any) -> List[Dict[str, Any]]:
        """查某格上的队伍（含武将 / 兵种 / 状态 / 到达时间）。

        【2026-11-29 用户口径】读侧剔除土地守军：5028 里 NPC 守军天然无名
        （无玩家名 + 无盟名 + 驻守 + 不在据点里）。玩家守军/要塞里的队伍
        都带名字或 inPoint 标记，一律保留 —— 结构判据，不猜名字不误杀。
        我方剔除（side=='ours'）在 Kotlin 展示层做，这里不动。"""
        x, y = _to_int(x, -1), _to_int(y, -1)
        if x < 0 or y < 0:
            return []
        out = []
        for t in (self._teams.get(x * 10000 + y) or []):
            st = str(t.get('state') or '')
            if (st == 'garrison'
                    and not str(t.get('player') or '').strip()
                    and not str(t.get('alliance') or '').strip()
                    and not t.get('inPoint')):
                continue
            out.append(t)
        return out

    # -- 下行诊断：小帧里出现「该格有队伍」的坐标 ------------------------------

    def _scan_down(self, frame: Any) -> None:
        """记录「下行小帧里出现了有队伍的坐标」。**只做诊断，不推送。**

        万一上行识别不到（坐标编码不在支持范围内），这份记录就是第二条线索：
        玩家点地时服务器若回了这格的详情，这里会留下 cmd、帧大小与坐标。
        只扫 2KB 以内的帧，避免在下行热路径上做无谓的正则。
        """
        try:
            if getattr(frame, 'size', 0) > 2048:
                return
            txt = getattr(frame, 'text', '') or ''
            if len(txt) < 4:
                return
            for x, y, _m, _o in _hunt_text_str(txt, 2):
                teams = self._teams.get(x * 10000 + y)
                if not teams:
                    continue
                self._down_cand.append({
                    'ts': int(time.time()),
                    'cmd': _to_int(getattr(frame, 'cmd', 0)),
                    'size': getattr(frame, 'size', 0),
                    'x': x, 'y': y, 'n': len(teams),
                })
                if len(self._down_cand) > 40:
                    del self._down_cand[:len(self._down_cand) - 40]
                return
        except Exception:
            pass

    def land_stats(self) -> str:
        """索引规模 + 上行猎取统计。**返回 JSON 字符串**：Kotlin 侧直接 JSONObject() 解析，
        返回 dict 会被 Chaquopy 的 str() 变成 Python repr（单引号），那边解不出来。"""
        return json.dumps({
            'cells': len(self._teams),
            'teams': sum(len(v) for v in self._teams.values()),
            'at': int(self._team_at),
            'upFrames': self._up_frames,
            'upBytes': self._up_bytes,
            'modes': dict(self._up_modes),
            'hits': dict(self._up_hits),
        }, ensure_ascii=False)

    def up_dump(self) -> str:
        """现场诊断：最近收到的上行小包（十六进制）+ 各形态命中情况（JSON 字符串）。

        「点了地却没提醒」时先看这里：如果 frames 在涨、但 hits 一直是 0，
        说明坐标编码不在已支持的形态里，把这几条 hex 发回来就能直接定位。
        """
        return json.dumps({
            'frames': self._up_frames,
            'bytes': self._up_bytes,
            'modes': dict(self._up_modes),
            'hits': dict(self._up_hits),
            'pkts': list(self._up_pkts),
            'downCand': list(self._down_cand),
        }, ensure_ascii=False)

    # -- 上行：识别「点了哪块地」，命中就查队伍并返回通知载荷 ------------------

    def feed_up(self, key: str, data: Any) -> str:
        """喂入上行（游戏→服务器）字节。返回命中地块的 JSON（无命中为 "[]"）。

        返回值形如：
            [{"type": "mapClick", "data": [{"x": 494, "y": 216,
                                           "off": 55, "teams": [...]}]}]

        只有「该格确实有我们已知的队伍」才返回 —— 没队伍不推，误报自然被过滤。
        """
        if not data:
            return '[]'
        if not isinstance(data, (bytes, bytearray)):
            try:
                data = bytes(data)
            except Exception:
                return '[]'
        data = bytes(data)
        self._up_frames += 1
        self._up_bytes += len(data)

        buf = self._up_buf.get(key, b'') + data
        found: List[Tuple[int, int, int]] = []
        marchs: List[Dict[str, Any]] = []
        # 按 4 字节长度前缀切上行帧；失步（比如中途接入）就滑 1 字节重新对魔数
        while len(buf) >= 8:
            ln = int.from_bytes(buf[0:4], 'big')
            if ln <= 0 or ln > 60000 or buf[4:8] != _UP_MAGIC:
                buf = buf[1:]
                continue
            if len(buf) < 4 + ln:
                break
            frame = buf[4:4 + ln]
            buf = buf[4 + ln:]
            got = _click_at(frame)
            if got:
                found.append(got)
            mar = _march_at(frame)
            if mar:
                marchs.append(mar)
        # 尾部可能是半帧，留着等下一段
        self._up_buf[key] = buf[-_UP_BUF_MAX:]
        if len(self._up_buf) > 64:
            try:
                self._up_buf.pop(next(iter(self._up_buf)), None)
            except StopIteration:
                pass

        if not found:
            # 帧没切出来（首段从中间开始、或渠道服版式不同）：直接按形态扫**残留缓冲**。
            # 扫缓冲而不是只扫本段，才能覆盖「点击帧被 TCP 切成两段」的情况。
            tail = self._up_buf.get(key, b'')
            got = _click_at(tail) if tail else None
            if got is None:
                got = _click_at(data)
            if got:
                found.append(got)

        # 诊断：只留短包（点地请求一定短），最多 60 条；hex 截前 160 字节足够看清结构
        if len(data) <= _SMALL_PKT:
            self._up_pkts.append({
                'ts': int(time.time()),
                'len': len(data),
                'hex': data[:160].hex(),
                'cand': [[f[0], f[1], 'click'] for f in found[:4]],
            })
            if len(self._up_pkts) > 60:
                del self._up_pkts[:len(self._up_pkts) - 60]

        if not found and not marchs:
            return '[]'

        now = time.time()
        out: List[Dict[str, Any]] = []
        seen = set()
        for x, y, off in found:
            if (x, y) in seen:
                continue
            seen.add((x, y))
            # 解出来的就是点击坐标 —— 先记候选数（不管这格有没有队伍）
            self._up_modes['click'] = self._up_modes.get('click', 0) + 1
            # 同一坐标短时间内只推一次：一次点击往往连发多个上行包，不去重会让悬浮窗反复重弹。
            # 窗口不能太长 —— 用户想「再点一下刷新这格」时，3 秒内点击会被吃掉，
            # 表现成「点了地悬浮窗不刷新」。1.2 秒足够覆盖同一次点击的连发包。
            if now - self._click_at.get((x, y), 0.0) < _CLICK_DEDUP_SEC:
                continue
            self._click_at[(x, y)] = now
            teams = self.land_teams(x, y)
            if teams:
                self._up_hits['click'] = self._up_hits.get('click', 0) + 1
            # 【2026-11-26】空结果也要下发：悬浮窗形态要写「无队伍或无数据」，
            # 通知形态由客户端自己决定不打扰。旧代码这里 `if not teams: continue`，
            # 于是「点了没队伍的地」一块反馈都没有 —— 用户以为功能没生效。
            out.append({'x': x, 'y': y, 'off': off, 'mode': 'click',
                        'teams': teams[:6]})
            if len(out) >= 4:
                break

        # 防内存无界：点击去重表超过 4000 条就清掉过期的
        if len(self._click_at) > 4000:
            cut = now - 60.0
            for k in [k for k, v in self._click_at.items() if v < cut]:
                self._click_at.pop(k, None)

        msgs: List[Dict[str, Any]] = []
        if out:
            msgs.append({'type': 'mapClick', 'data': out})
        # 出征单独一条消息：目标格 + 出发城 + 第几队。跟点地互不影响，
        # 前端/Kotlin 不认识的 type 会自然跳过，所以多带一类不会破坏旧逻辑。
        if marchs:
            self._up_hits['march'] = self._up_hits.get('march', 0) + len(marchs)
            msgs.append({'type': 'march', 'data': marchs[:4]})
        if not msgs:
            return '[]'
        try:
            return json.dumps(msgs, ensure_ascii=False)
        except Exception:
            return '[]'

    def reset_up(self, key: str) -> None:
        self._up_buf.pop(key, None)

    def clear_up(self) -> None:
        """清空上行诊断（界面「清空诊断」用：清完再点一下地，只看新增）。"""
        self._up_frames = 0
        self._up_bytes = 0
        self._up_modes.clear()
        self._up_hits.clear()
        self._up_pkts.clear()
        self._down_cand.clear()
        self._up_buf.clear()

    def cmd_summary(self) -> Dict[str, int]:
        return self.mapper.cmd_summary()
