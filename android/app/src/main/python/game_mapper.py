"""
游戏数据 -> 后端消息映射
======================

把抓到的帧翻译成网页后端认识的 player / teamUser / battleReport /
battleReportAI / battleReportOther 消息。

映射口径完全照抄旧版 alliance-ops.jar（逐条反编译核对过），保证网页上看到的
分组、势力值、攻城/拆迁次数、攻击/防御次数和旧版一致：

* cmd 103 同盟成员名单
      行数组下标 -> 字段：0 角色ID 1 名称 2 累计战功 6 位置 7 本周战功
      8 势力值 10 武勋 13 分组 30 加入时间(秒)
* cmd 92  战报
      一帧里是若干条 [战报详情, idu, 时间, 类型, 状态]；
      详情字段是下划线命名（battle_id / attack_name / ...）
* cmd 3686 玩家信息（主公簿）
      数组第 1 项是对象：personal / history / city_card / union / server
      各字段是固定下标，映射见 _handle_player
* cmd 700  个人排行榜
      数组第 4 项是排行榜：每行 [名次(0基), {name,power,region,...}]
      分组取自 cmd 103 同盟名单，不在同盟里的填「非本盟」
* cmd 724  阵营聊天（叫阵）
      每行 [记录id, 字段数组]，字段 4=内容 5=时间 7=同盟 44=玩家名
"""

from __future__ import annotations

import json
import os
import re
import time

try:
    import local_store  # 用户本地存储（路径/读取源可配置）
except Exception:  # 远程更新中途断网时新文件可能还没到，绝不能让数据端起不来
    local_store = None
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from game_baowu import ATTR_TEXT, TREASURES
from game_battle import parse_battle
from game_data import CITIES, REGIONS, RESULT_DESC
from game_tableproto import TableProtocolDecoder, find_member_tables
import game_march

SHANGHAI = timezone(timedelta(hours=8))

CMD_BATTLE_REPORT = 92
# 个人战报列表（cmd 10）。行结构同 cmd 92，但混着别的条目，见 _report_rows。
# 依据：同源项目 stzb-warroom 的 upload.py BATTLE_LISTS = {0x0A: personal, 0x5C: alliance}。
CMD_BATTLE_REPORT_PERSONAL = 10
# 地图格子属性分层（261 精简 / 262 完整）。键 = 坐标 wid(x*10000+y)，
# 值按「层」不同：层0 = 同盟归属，层3 = 同盟 + 占领者，层2 = 地块状态码。
# 2026-11-22 现场实抓校准，别拿战报里的 wid 去猜，直接看这两条。
CMD_MAP_LAYERS = (261, 262)
# 郡内势力分布（725）：[郡ID(0=全量), [同盟编号, 同盟名, 0, 0, [[郡ID, 州ID, "势力名,…"]]]…, [], {}]
CMD_REGION_FORCE = 725
# 城池/关隘/要塞/码头的归属表（9 字段一行，见 _handle_city_info）
# 现场实测：类型码 2=州府、3=郡城、4=关隘/要塞/码头；只推「有归属或刚变过」的。
CMD_CITY_INFO = 135
# 自己的要塞/营垒列表（[wid, 玩家ID, 名称, 耐久, 上限, 类型, 玩家名, [], []]）
CMD_FORT = 4155
CMD_TEAM_USER = 103
CMD_LEADERBOARD = 700
CMD_BATTLE_CALL = 724
CMD_PLAYER = 3686
CMD_BAOWU = 3653
# 0x13A2 全量场景（cmd 5026）：玩家表[1] + 据点表[14]（要塞名/归属/耐久），不含队伍。
# 0x13A4 增量场景（cmd 5028）：只发变化的队伍，多数帧不带玩家/据点表。
# 两者合起来才是完整的「谁在哪、在哪个要塞驻守」；5026 的玩家/据点喂给
# game_march 的场景缓存，5028 解队伍时按 mainId / 坐标兜底查。
CMD_SCENE_FULL = 5026

# 守军 >= 13000 记为攻城战，否则记为拆迁战
GJ_HP_THRESHOLD = 13000
# 攻城考勤判定为胜利的结果码（拆迁必须胜利才计数）
WIN_RESULTS = {1, 2, 3, 4, 5, 10, 18}
# 守城精兵：拆迁战；其余城池守军：主力战
DEMOLISH_KEYWORDS = ("精兵",)
GARRISON_KEYWORDS = ("守军", "守城", "城池")
COORD_RE = re.compile(r"[（(]\s*(\d{1,4})\s*[,，]\s*(\d{1,4})\s*[)）]")
# AI 战报：双方兵力都要 >= 500
AI_HP_THRESHOLD = 500

DEFAULT_GROUP = "未分组"
UNDEFINED_GROUP = "未定义"
NO_NAME = "无名称"
NO_UNION = "无同盟"
# 排行榜上不在本同盟名单里的人，旧版统一归到这一组
NOT_ALLIANCE = "非本盟"
# 排行榜取不到州时旧版的占位
UNKNOWN_REGION = "未知州"


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

def to_int(value: Any, default: int = 0) -> int:
    """把协议里各种形态的数字（int / float / "123"）转成 int。"""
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


def format_time(ts: Any) -> Optional[str]:
    """旧版 TimeCheckUtil.autoToDefaultTime：10 位按秒、13 位按毫秒。"""
    if ts is None:
        return None
    try:
        value = int(ts)
    except (TypeError, ValueError):
        return None
    text = str(value)
    if len(text) == 10:
        moment = datetime.fromtimestamp(value, SHANGHAI)
    elif len(text) == 13:
        moment = datetime.fromtimestamp(value / 1000, SHANGHAI)
    else:
        return None
    return moment.strftime("%Y-%m-%d %H:%M:%S")


def format_day(ts: Any) -> Optional[str]:
    """旧版 TimeCheckUtil.autoToDefaultTimeByDay。"""
    text = format_time(ts)
    return text[:10] if text else None


def format_join_time(ts: Any) -> Optional[str]:
    """旧版用 SimpleDateFormat（跟随系统时区）格式化加入时间。"""
    if ts is None:
        return None
    try:
        value = int(ts)
    except (TypeError, ValueError):
        return None
    return datetime.fromtimestamp(value).strftime("%Y-%m-%d %H:%M:%S")


def round_time(moment: Optional[datetime] = None) -> str:
    """旧版 DataParseUtil.getRoundTime：当前时间四舍五入到 10 分钟。"""
    moment = moment or datetime.now()
    rounded = moment.replace(minute=(moment.minute // 10) * 10, second=0, microsecond=0)
    if moment.minute >= 50:
        rounded += timedelta(minutes=10)
    return rounded.strftime("%Y-%m-%d %H:%M")


def baowu_tab(followers: int) -> str:
    """旧版 CacheService.getBaoWuTabList：按关注数分页签，每 5 人一档。"""
    if followers > 100:
        return "100+"
    base = max(0, ((followers - 1) // 5) * 5)
    return "%d-%d" % (base, base + 5)


# ---------------------------------------------------------------------------
# cmd 3686 主公簿：字段在数组里的固定下标（用真实帧 + 游戏内截图逐项核对过）
# ---------------------------------------------------------------------------
# personal 数组
P_NAME = 0          # "角色名#数字ID"
P_INTRO = 1         # 主页介绍
P_LIKES = 2         # 点赞数量
P_GENDER = 8        # 性别：1 男 2 女
P_POWER = 14        # 势力值
P_ROLE_ID = 19      # 数字 ID（字符串形式）
P_FAMILY = 24       # 家族名
P_SCHOOL = 40       # 学校
P_MAIN_CITY = 41    # 主城坐标：x + 4 位 y 拼成的数字，如 5920011 -> 592,11
# history 数组
H_LOGIN_DAYS = 0
H_MAX_KILL = 1
H_MAX_WU = 2
H_MAX_POWER = 3
H_SEASON_COUNT = 4
H_MAX_SIEGE = 5
H_MAX_KILL_TEAM = 6   # [灭敌数, 武将名, 未知]
H_MAX_DEMOLISH = 7
H_SCENIC = 8
H_ACHIEVEMENT = 9
# union 数组
U_ALLIANCE = 3
U_GROUP = 4
U_OFFICE = 6
# city_card 数组
C_IP = 0            # JSON 字符串：["IP","端口","国家,省,市,区"]
C_GENDER = 1
C_BIRTH_MONTH = 3
C_BIRTH_DAY = 4

# 协议只传官职 id（union[6]），名称是游戏客户端本地表。这份口径由玩家从游戏内官职界面抄录，
# 网页侧同名表在 server/offices.js（那份才是显示用的权威）；没登记过的编号一律留空，
# 不猜名字，也不要把 id 拼成「官职26」当名字上传——库里存编号、显示时才查名。
OFFICE_NAMES = {
    1: "盟主", 2: "副盟主", 3: "官员", 5: "指挥官",
    11: "君主", 12: "司徒", 13: "司空", 14: "庭尉", 15: "卫尉",
    16: "大司农", 17: "光禄勋", 18: "太常", 19: "少府", 20: "太尉",
    22: "车骑将军", 23: "卫将军", 24: "左将军", 25: "右将军",
    26: "前将军", 27: "后将军",
}
GENDER_NAMES = {1: "男", 2: "女"}

# 主公簿逐帧结果口径：frame 是收到的总帧数，其余是各种「到了但没用」的原因
PLAYER_STAT_KEYS = ("frame", "ok", "decode", "nojson", "shape", "noname", "error")
PLAYER_STAT_LABELS = {
    "ok": "已解析",
    "decode": "解压失败（TCP 缺段）",
    "nojson": "正文不是合法 JSON",
    "shape": "包结构不是 [码, 对象]",
    "noname": "拿不到角色名/ID",
    "error": "解析异常",
}


def list_at(seq: Any, index: int) -> Any:
    """按固定下标取数组元素，越界返回 None。"""
    if isinstance(seq, list) and -len(seq) <= index < len(seq):
        return seq[index]
    return None


def number_or_none(value: Any) -> Optional[int]:
    """数字字段取值：缺省返回 None，0 是有效值要保留。"""
    if value is None or isinstance(value, bool):
        return None
    return to_int(value, 0)


def sum_pairs(text: Any) -> Optional[int]:
    """"1,750;2,11500;3,972;" 形如 [id,值] 的分号串，返回值的总和。"""
    if not isinstance(text, str) or not text.strip():
        return None
    total = 0
    for part in text.split(";"):
        part = part.strip()
        if not part or "," not in part:
            continue
        total += to_int(part.rsplit(",", 1)[1], 0)
    return total


def parse_city_card(raw: Any) -> Tuple[Optional[str], Optional[str]]:
    """city_card[0] -> (IP, 归属地)。"""
    card = raw
    if isinstance(raw, str):
        try:
            card = json.loads(raw)
        except (TypeError, ValueError):
            return None, None
    if not isinstance(card, list) or not card:
        return None, None
    ip = card[0] if isinstance(card[0], str) and card[0] else None
    region = card[2] if len(card) > 2 and isinstance(card[2], str) and card[2] else None
    return ip, region


def parse_main_city(value: Any) -> Optional[str]:
    """主城坐标：数值后 4 位是 y、前面是 x，旧版拼成 "x,y"。"""
    if value is None or value == "":
        return None
    text = str(value).strip()
    if not text.isdigit() or len(text) <= 4:
        return text or None
    x = text[:-4].lstrip("0") or "0"
    y = text[-4:].lstrip("0") or "0"
    return "%s,%s" % (x, y)


# ---------------------------------------------------------------------------
# 映射器
# ---------------------------------------------------------------------------

class GameMapper:
    """把帧翻译成后端消息，同时维护战报/成员的累计缓存。"""

    def __init__(self, cfg=None) -> None:
        # cfg 是 client_app 启动时读进来的同一个 dict；面板改「本地数据」配置后
        # 这里能立刻看到新路径，不需要重启数据端。--cli 模式不传 cfg，
        # local_store 会自己读 config.json。
        self.local_store = local_store.get_store(cfg) if local_store else None
        # 地图归属（261/262）与郡内势力（725）要等**后端**建好 map_cell / region_force 表才会收，
        # 否则服务端对未知类型直接抛 unknown type，白报一遍还刷错误日志。
        # 默认关闭；后端重启完成后在 config.json 打开："map_owner_enabled": true
        self.map_owner_enabled = bool(isinstance(cfg, dict) and cfg.get("map_owner_enabled"))
        self.team_users: Dict[str, Dict[str, Any]] = {}
        self.city_reports: Dict[str, Dict[Any, Dict[str, Any]]] = {}
        self.ai_reports: Dict[str, Dict[Any, Dict[str, Any]]] = {}
        self.baowu_cache: Dict[str, Dict[str, Any]] = {}
        self.seen_attendance: set = set()
        # 详细战报固定开启：完整战报和攻城考勤同时上报，不再有开关
        self.detail_mode: bool = True
        self.stats: Dict[str, int] = {}
        # 本地战报落盘：抓到一条就追加写一份到 capture-client/battle_log.jsonl，
        # 作为「用户本地备份」。网页仍照常把数据推到后端（云端）同步给其他成员，
        # 本地这份额外保险可在上传失败时重放，不会丢任何战报。
        self._blog_dir = os.path.dirname(os.path.abspath(__file__))
        self._blog_path = os.path.join(self._blog_dir, "battle_log.jsonl")
        self._blog_fh = None
        self._blog_buf = []
        # 【2026-11-28 战报重推去重】跨帧字节流（handle_detail_rows）会反复吐出
        # 同一批战报（游戏端习惯重推，实测一块孤儿字节就有 7 页）。每条重复战报
        # 都要全量解析 → _to_vo → JSON 序列化 → 本地落盘 → 进上报队列，手机端
        # 用户反馈「战报抓多软件就开始卡」的主要负载就在这里。加一道**会话级**
        # LRU 去重（上限 2 万条，重启即清零）：同一 battleId 本会话只解析一遍。
        # 门槛只对 battleId>0 的行生效（<=0 的无法判重，照旧放行，后端去重兜底）；
        # LRU 有界，不会再出现老版永久去重「后面全部不入库」的问题。
        self._detail_seen: "Dict[int, bool]" = {}
        self._detail_seen_max = 20000
        self._detail_dedup_hit = 0
        # cmd 103（同盟成员）的诊断计数：收到几帧、解析几行、丢弃几行、最后一次时间
        self.team_user_stat: Dict[str, Any] = {}
        # 确认过能解析出成员名单的命令号；游戏改号后这里会变成新号
        self.team_user_cmd: Optional[int] = None
        # 跨帧累积的名单：游戏可能「一个成员一帧」地推，
        # 单帧凑不出 5 行就永远过不了形状门槛，所以按命令号把行攒起来。
        self.member_pool: Dict[int, List[Any]] = {}
        self.member_pool_ts: Dict[int, float] = {}
        # 「数字键 -> 字段数组」形态的成员表，按角色 ID 累积。
        # 真实名单帧是分帧下发的（实测一次 3 个人），必须跨帧累积才能凑出完整名单。
        self.role_map: Dict[int, Dict[str, Any]] = {}
        # cmd 103 权威布局（stzbHelper 口径）的成员指标表。
        # 这张表才是真正带「总贡献/本周贡献/势力/武勋」的名单，
        # 220/5026 那几帧物理上装不下这四个指标。
        self.t103_map: Dict[Any, Dict[str, Any]] = {}
        # 游戏「数据表协议」解码器：cmd 99991 给表结构清单（394 张表），
        # cmd 90005 给按「列号」的数据行。两者配对能把列号翻成字段名，
        # 于是成员指标可以按**字段名**精确取，不再靠猜下标。
        self.table_proto = TableProtocolDecoder()
        # 最近一次收到的同盟概况（cmd 100）：union_id / total_member / level / power。
        # 用来给网页一个「游戏内真实人数」的对照值，去重靠它。
        self.union_info: Optional[Dict[str, Any]] = None
        # 【2026-11-28 用户口径：名单不从战报取】宽松形状识别（数字键->人名数组）
        # 收新人的帧白名单。同盟战报列表帧（cmd 711 等）往下划时，每条战报都带
        # 「数字键 -> 玩家档案数组」，结构和 5026 玩家表一模一样——宽松识别曾把
        # 全服玩家吸进名单（实测银河护卫队 987 人、150 多个分组）。现在：
        #   · 新人只从白名单帧收（5026 场景全量；103/220/90005 有各自的严格通道）；
        #   · 其它帧只允许刷新已知成员的势力值，绝不收新人。
        self._roster_frame_ok = {CMD_SCENE_FULL}
        # 【成员聚合】cmd 90005 的表数据行把一个人的信息拆在三张表里：
        #   Tb_user             —— 名字(name)、势力(power)、同盟(union_id/union_name)
        #   Tb_user_union_attr  —— 总贡献(contribution_cur)、本周贡献(contribution_week)、
        #                          本周武勋(wuxun_week)、入盟时间(join_time)、分组(group_name)
        #   Tb_user_res         —— 武勋(wu_xun)、同盟贡献(union_contribution)
        # 它们是**分帧、分行**下发的，单看任何一行都凑不出一个成员
        # （attr 行只有 user_id 没有名字，user 行有名字没有贡献）。
        # 所以必须按 user_id 攒起来再拼成一个人 —— 这正是「抓到了帧却一个成员也认不出」的原因。
        self.member_rows: Dict[str, Dict[int, Dict[str, Any]]] = {
            "user": {}, "attr": {}, "res": {},
        }
        # 本盟的游戏内同盟 ID（从推下来的行里按众数认，用来过滤别盟的人）
        self.self_union_id: Optional[int] = None
        # 【2026-11-29 区服声明】设备所在区服（主公簿里读到后常驻）。
        # cmd100 的 union_id 是每服独立编号会跨服撞号，上报时带上区服，
        # 服务端才能把「同 id 不同服」的同盟概况分开存、把认盟/改名锁在本服。
        self.last_service_id: Optional[str] = None
        self.last_server_name: Optional[str] = None
        # 成员详细列表（cmd 220）每帧 8 人，全盟 370+ 人要分几十帧才推完。
        # 这里记录上次上报时间，用来做「攒一批再报」的限流，避免每 8 人就重写一次整张名单。
        self._detail_last_report = 0.0
        self._detail_pending = 0
        # 本次抓取固定的快照时间（见 _session_snap）
        self.session_snap_date: Optional[str] = None
        # 最近一次名单帧的时间戳：距它超过 30 分钟的名单帧视为另一次抓取（新快照）
        self._last_roster_ts: float = 0.0
        # 【2026-12-03】这份名单属于「哪个区服 + 哪个同盟」。
        # union_id 每服独立编号，X108 和 X6172 都有 #1007；换号/换服继续抓时，
        # 30 分钟窗口会把两个服的名单并进同一份快照（实测 534 人、零重合），
        # 角色ID 跨服撞号 → 敌我判定把敌人判成我方。身份一变就重开快照并清缓冲。
        self._roster_ident: Optional[str] = None
        self.cmd_counts: Dict[int, int] = {}
        # 【2026-11-25】精简解码开关：True=只解战报与 5028 行军（未登录降级用）
        self.lite_mode: bool = False
        # 主公簿（cmd 3686）逐帧结果：帧到没到、到了解析成不成功、不成功卡在哪一步
        self.player_stat: Dict[str, int] = {k: 0 for k in PLAYER_STAT_KEYS}
        self.last_player: Dict[str, Any] = {}

    # -- 上报归属声明 ---------------------------------------------------------
    #
    # 【2026-11-27】成员名单帧（cmd 103 / cmd 90005 三表）里只有人名和指标，
    # 没有「这是哪个同盟」，服务端入库只能按「登录账号属于哪个盟」判断。于是
    # 同一台设备换角色继续抓，别家的整份名单就写进了上一个盟的库：
    # 8 号盟混进 297 人、9 号盟出现 1009 人（单盟上限 380）。
    # 现在把「这次抓的是哪个游戏同盟」一起报上去：
    #   · unionId  —— cmd 100 同盟概况里的 union_id（权威），没有就退回成员行投票结果；
    #   · unionName —— 同上，可能为空（游戏有时只给 id）；
    #   · totalMember —— 游戏自己认的成员总数，方便服务端判断这批是否完整。
    # 老服务端会忽略这几个字段，不影响正常上报。

    def _union_claim(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        try:
            info = self.union_info or {}
            uid = to_int(info.get("unionId"), 0) or to_int(self.self_union_id, 0)
            if uid:
                out["unionId"] = uid
            name = str(info.get("unionName") or "").strip()
            if name:
                out["unionName"] = name
            # 【2026-11-29】区服声明：服务端按 (unionId, 区服) 存概况、按区服锁认盟。
            if self.last_service_id:
                out["serviceId"] = str(self.last_service_id)
            if self.last_server_name:
                out["serverName"] = str(self.last_server_name)
            total = to_int(info.get("totalMember"), 0)
            if total:
                out["totalMember"] = total
        except Exception:
            pass
        return out

    def _team_user_msg(self, users: List[Dict[str, Any]],
                       snap: Optional[str] = None) -> Dict[str, Any]:
        """组装一条 teamUser 消息，并把「这次抓的是哪个游戏同盟」一并带上。"""
        msg: Dict[str, Any] = {
            "type": "teamUser",
            "snapDate": snap or users[0]["snapDate"],
            "data": users,
        }
        msg.update(self._union_claim())
        return msg

    # -- 对外 ---------------------------------------------------------------

    def set_lite(self, enabled: bool = False) -> None:
        """设置精简解码模式：True 时 handle_frame 只处理战报(92/10)与 5028 行军。"""
        self.lite_mode = bool(enabled)

    def set_detail_mode(self, enabled: bool = True) -> None:
        """详细战报开关（已废弃，仅为兼容旧调用保留）。

        新口径：详细战报永远开启，攻城考勤也一直在采，两者不再互斥。
        传进来的值一律忽略，避免老配置文件里的 detail_mode=false 又把明细关掉。
        """
        self.detail_mode = True

    def cmd_summary(self) -> Dict[str, int]:
        """抓到的 cmd 统计，用来确认线上跑的是哪些指令。"""
        return {str(k): v for k, v in sorted(self.cmd_counts.items())}

    def _player_skip(self, reason: str, frame: Any = None) -> None:
        self.player_stat[reason] = self.player_stat.get(reason, 0) + 1
        self.last_player = {
            "ok": False,
            "reason": reason,
            "label": PLAYER_STAT_LABELS.get(reason, reason),
            "size": getattr(frame, "size", None),
            "error": getattr(frame, "error", None),
            "at": time.strftime("%H:%M:%S"),
        }

    def player_summary(self) -> Dict[str, Any]:
        """给数据端界面/日志用：帧到了多少、成功多少、失败的分别卡在哪。"""
        return {
            "frame": self.player_stat.get("frame", 0),
            "ok": self.player_stat.get("ok", 0),
            "skip": {k: self.player_stat.get(k, 0)
                     for k in ("decode", "nojson", "shape", "noname", "error")
                     if self.player_stat.get(k, 0)},
            "last": dict(self.last_player),
        }

    def handle_frame(self, frame: Any) -> List[Dict[str, Any]]:
        """处理一帧，返回要发给后端的消息列表。"""
        cmd = getattr(frame, "cmd", None)
        if cmd is not None:
            self.cmd_counts[cmd] = self.cmd_counts.get(cmd, 0) + 1
        # 【2026-11-25】精简解码：未登录时只保留战报(cmd 92 战报 / 10 个人战报)与
        # 5028 行军广播——这两类正是「队伍查询」与「点地推送」所需的数据源；
        # 成员名单 / 主公簿 / 排行榜 / 宝物等其余命令在解码入口直接丢弃，
        # 既不入库也不上报。登录状态由上层登录成功后调用 set_lite(False) 解除。
        if getattr(self, "lite_mode", False) and not (
                cmd in (92, 10) or game_march.is_march_cmd(cmd)):
            return []
        # 攒了半天没凑够 12 人的名单池，到点结算一次（别让最后几个人白攒）
        flushed = self._flush_stale_pool()
        if cmd == CMD_PLAYER:
            self.player_stat["frame"] += 1
        if getattr(frame, "error", None):
            if cmd == CMD_PLAYER:
                self._player_skip("decode", frame)
            return []
        # 【2026-11-27】0x13A2 全量场景：把玩家表/据点表吸进场景缓存。
        # 只喂缓存，不改变它原有「同盟名单帧」的解析路径。
        if cmd == CMD_SCENE_FULL:
            try:
                game_march.absorb_scene(frame.json())
            except Exception:
                pass
        try:
            if frame.cmd == CMD_TEAM_USER:
                out = self._handle_team_user(frame)
            elif frame.cmd == CMD_BATTLE_REPORT:
                out = self._absorb_rows(frame.json())
            elif frame.cmd == CMD_BATTLE_REPORT_PERSONAL:
                out = self._absorb_rows(self._report_rows(frame.json()))
            elif frame.cmd in CMD_MAP_LAYERS:
                out = self._handle_map_layers(frame) if self.map_owner_enabled else []
            elif frame.cmd == CMD_REGION_FORCE:
                out = self._handle_region_force(frame) if self.map_owner_enabled else []
            elif frame.cmd == CMD_CITY_INFO:
                out = self._handle_city_info(frame) if self.map_owner_enabled else []
            elif frame.cmd == CMD_FORT:
                out = self._handle_fort(frame) if self.map_owner_enabled else []
            elif frame.cmd == CMD_PLAYER:
                out = self._handle_player(frame)
            elif frame.cmd == CMD_LEADERBOARD:
                out = self._handle_leaderboard(frame)
            elif frame.cmd == CMD_BATTLE_CALL:
                out = self._handle_battle_call(frame)
            elif frame.cmd == CMD_BAOWU:
                out = self._handle_baowu(frame)
            # 5028 行军广播（战场实时监控）：cmd 号由 config 注入 game_march.CMD_MARCH
            elif game_march.is_march_cmd(frame.cmd):
                out = self._handle_march(frame)
            else:
                # 顺序有讲究：
                # 0) 先按 cmd 103 权威布局（stzbHelper 口径）认成员指标帧。
                #    这是唯一同时带「总贡献/本周贡献/势力/武勋/分组/入盟时间」的表，
                #    认布局不认命令号 —— 游戏改版换了命令号也照样能认出来。
                # 0.5) 再按「数据表协议」认：cmd 99991 给表结构、cmd 90005 给列号数据行，
                #      配对后能按**字段名**取指标，比猜下标可靠。
                # 1) cmd 220 成员详细列表（字段布局已用真实帧锁定，但没有指标列）；
                # 2) 「数字键 -> 字段数组」形态的名单帧（cmd 5026）；
                # 3) 最后才退回老的形状识别。
                # 之前没有第 0 步，220 被第 3 步当成老 cmd 103 硬套列下标，
                # 结果武勋列取到入盟时间戳 → 看板「140 亿武勋」。
                # 0) 同盟概况对象（cmd 100，字段名是明文 key）。放在最前面判：
                #    它同时带 union_id / total_member，是唯一能告诉网页
                #    「游戏里到底有多少人」的来源，别被后面的名单识别抢走。
                union_info = self._handle_alliance_info(frame)
                if union_info is not None:
                    return self._finalize((flushed or []) + (union_info or []))
                detail = self._handle_team103(frame)
                if detail is None:
                    detail = self._handle_table_proto(frame)
                if detail is None:
                    detail = self._handle_member_detail(frame)
                if detail is None:
                    out = self._handle_role_map(frame) or self._try_member_frame(frame)
                else:
                    out = detail
            if flushed:
                return self._finalize(flushed + (out or []))
            return self._finalize(out or [])
        except Exception as exc:  # 解析失败不能拖垮数据获取线程
            self._bump("error")
            if cmd == CMD_PLAYER:
                self._player_skip("error", frame)
            print(f"[mapper] cmd {getattr(frame, 'cmd', '?')} 解析失败: {exc}")
        return self._finalize(flushed or [])

    def _finalize(self, out: Optional[List[Dict[str, Any]]]) -> List[Dict[str, Any]]:
        """上报前统一过滤「不是成员」的行。

        cmd 103 的帧里除了成员对象，还夹着**分组条目**，形如 [104, "天师", 13985, …]。
        形状识别会把它们当成员收下 —— 于是名单里凭空多出 12 个人，
        名字恰好全是分组名（天师 / 春风 / 子曰 / 猫 / 游龙 …），人数永远比游戏里多一截。
        真实角色 ID 都是 5 位数（实测 10017~16008），分组 ID 是 3 位（81~202），
        按这个门槛分开最稳。
        """
        # 不论这批有没有成员要报，都顺手把本地战报缓存刷盘（保险）
        self._blog_flush()
        if not out:
            return []
        cleaned: List[Dict[str, Any]] = []
        for msg in out:
            if not isinstance(msg, dict):
                cleaned.append(msg)
                continue
            data = msg.get("data")
            if msg.get("type") == "teamUser" and isinstance(data, list):
                # 【2026-11-28】名单人数超过权威上限（游戏一盟最多 380，cmd 100
                # 报过 total_member 就按它算）：宁可整条不发，也不把混了外盟
                # 玩家的名单报上去。清空名单池让它从后续帧重新累积。
                cap = self._roster_cap()
                if len(data) > cap + 10:
                    self.team_user_stat["rosterOverflowDrop"] = (
                        self.team_user_stat.get("rosterOverflowDrop", 0) + len(data))
                    self.role_map.clear()
                    continue
                kept = [u for u in data
                        if isinstance(u, dict) and to_int(u.get("roleId")) >= 1000]
                dropped = len(data) - len(kept)
                if dropped > 0:
                    self.stats["dropNonMember"] = self.stats.get("dropNonMember", 0) + dropped
                if not kept:
                    continue
                msg = dict(msg)
                msg["data"] = kept
            cleaned.append(msg)
        return cleaned

    # -- 本地战报落盘（用户本地备份，前端照常推云端） -----------------------
    def _blog_record(self, vo: Dict[str, Any]) -> None:
        """把一条战报追加进本地 JSONL 缓存（capture-client/battle_log.jsonl）。

        这是「用户本地存一份」的安全网：即使某次上传失败或后端抖动，
        本地这份也能在重连/重放时兜底，保证战报不丢。后端去重交给 battle_id。
        """
        try:
            rec = {
                "battleId": vo.get("battleId"),
                "attackName": vo.get("attackName"),
                "defendName": vo.get("defendName"),
                "result": vo.get("result"),
                "timeStr": vo.get("timeStr"),
                "widName": vo.get("widName"),
                "attackUnionName": vo.get("attackUnionName"),
                "defendUnionName": vo.get("defendUnionName"),
                "x": vo.get("x"),
                "y": vo.get("y"),
                "isAi": vo.get("isAi"),
                "isCity": vo.get("isCity"),
            }
            self._blog_buf.append(json.dumps(rec, ensure_ascii=False))
            if len(self._blog_buf) >= 50:
                self._blog_flush()
            # 完整战报落本地 SQLite（全量，不只是调试日志里的精简字段）。
            # 存到哪里、从哪里读由 config.json 的 local_store 段决定，面板可随时改。
            # 本地库是安全网，写失败绝不能影响上报。
            try:
                if self.local_store:
                    self.local_store.save_reports([vo])
            except Exception:
                pass
        except Exception:
            pass

    def _blog_flush(self) -> None:
        if not self._blog_buf:
            return
        try:
            if self._blog_fh is None:
                self._blog_fh = open(self._blog_path, "a", encoding="utf-8", buffering=1)
            self._blog_fh.write("\n".join(self._blog_buf) + "\n")
            self._blog_fh.flush()
            self._blog_buf = []
        except Exception:
            self._blog_buf = []

    def _bump(self, key: str) -> None:
        self.stats[key] = self.stats.get(key, 0) + 1

    # -- 5028 行军广播（战场实时监控）----------------------------------------

    def _handle_march(self, frame: Any) -> List[Dict[str, Any]]:
        # 一帧 5028 是「分表快照」，可能同时带多支队伍 → 一次上报一个数组
        teams = game_march.decode_frame(frame)
        if not teams:
            return []
        for _t in teams:
            self._bump("march")
        return [{"type": "marchTeam", "data": teams}]

    # -- cmd 103 同盟成员名单 -------------------------------------------------

    # 成员名单的列位置。
    #
    # 【权威来源】同源项目 stzbHelper（github.com/zixing131/stzbHelper）
    # 的 model/teamuser.go 对 cmd 103 给了完整注释，与这里的下标逐项一致：
    #     //0 id?   //1 名称   //2 总贡献   //6 坐标
    #     //7 本周贡献   //8 势力   //10 武勋   //13 分组   //30 应该是加入时间
    # 之前少了 [2] 总贡献（ContributeTotal），所以「贡献总量」这类数据无处可放，
    # 这里按同源项目补齐。
    #
    # 游戏改版时下标可能挪，所以运行时还会用 _infer_columns 整批推断，
    # 下标只在推断失败时兜底。
    LEGACY_COLS = {
        "roleId": 0,
        "name": 1,
        "contributeTotal": 2,
        "pos": 6,
        "contributeWeek": 7,
        "power": 8,
        "wu": 10,
        "groupName": 13,
        "joinTime": 30,
    }

    # 成员名单的容器键：游戏改版常换键名，全都试一遍；都命中不了就递归找
    # 「最大的那个行数组」——宁可多找一层，也不要整帧丢掉。
    MEMBER_LIST_KEYS = (
        "list", "users", "data", "members", "memberList", "member_list",
        "userList", "user_list", "rows", "items", "unionMembers", "union_members",
    )
    MEMBER_NAME_KEYS = (
        "name", "nickname", "nickName", "userName", "user_name", "roleName",
        "role_name", "memberName", "member_name", "playerName",
    )

    @staticmethod
    def _rows_from_payload(payload: Any) -> Optional[List[Any]]:
        """把 payload 归一成「行数组」，兼容 dict 包装与多层嵌套。

        真实帧里常见三种形态：
          1) [ {...}, {...} ]                      —— 行数组
          2) { "list": [ {...} ] }                —— 具名容器
          3) { "9310371": ["名字", 1004, ...], }  —— 每个成员一个「数字键 -> 字段数组」
        第 3 种以前直接被当成「容器 dict」丢掉，这里要能认出来。
        """
        if isinstance(payload, list):
            return payload
        if not isinstance(payload, dict):
            return None
        for key in GameMapper.MEMBER_LIST_KEYS:
            got = payload.get(key)
            if isinstance(got, list) and got:
                return got
            if isinstance(got, dict):
                inner = GameMapper._rows_from_payload(got)
                if inner:
                    return inner
        # 形态 3：值全是「字段数组」的 dict —— 把每个值当成一行
        vals = [v for v in payload.values() if isinstance(v, list) and v]
        if vals and all(GameMapper._looks_like_field_array(v) for v in vals):
            return vals
        best: Optional[List[Any]] = None
        for val in payload.values():
            if isinstance(val, list) and val:
                cand: Optional[List[Any]] = val
            elif isinstance(val, dict):
                cand = GameMapper._rows_from_payload(val)
            else:
                continue
            if not cand:
                continue
            if best is None or len(cand) > len(best):
                best = cand
        return best

    @staticmethod
    def _is_name_like(value: Any) -> bool:
        """像游戏里的角色名：1~20 字、不是纯数字。"""
        if not isinstance(value, str):
            return False
        text = value.strip()
        if not text or len(text) > 20:
            return False
        if text.isdigit():
            return False
        # 配置表名不是人名。实测误判案例（2026-11-03 生产库被写进 5 行脏数据）：
        #   Tb_user_res / Tb_user_city / Tb_user_servant / Tb_mail_receive
        # 这些是游戏的配置表名，形态是「英文标识符 + 下划线」，不含中文。
        # 真实玩家名几乎不会长这样，所以这里直接排除。
        if "_" in text and not any("一" <= ch <= "鿿" for ch in text):
            return False
        return True

    # 明显不是玩家名的配置/文案（避免把配置项字符串误当成角色名）
    NOT_NAME_WORDS = (
        "true", "false", "null", "none", "undefined",
        "error", "success", "fail", "ok", "yes", "no",
        "http", "https", "www", "com", "cn", "json", "xml",
    )

    @classmethod
    def _looks_like_player_names(cls, names: List[Any]) -> bool:
        """这批字符串像不像一群玩家名（用来区分名单帧和配置/广播帧）。

        名单帧的人名有两个特征：
        * 互不相同（配置项往往是同一个值重复出现）；
        * 长度参差（真实玩家名长度分布很散）。
        """
        texts = [str(n).strip() for n in names if isinstance(n, str) and n.strip()]
        if len(texts) < 3:
            return False
        low = [t.lower() for t in texts]
        if any(t in cls.NOT_NAME_WORDS for t in low):
            return False
        # 全部同一个值 → 多半是配置项
        if len(set(texts)) <= 1:
            return False
        # 去重率太低（大部分行同名）→ 也不像名单
        if len(set(texts)) / float(len(texts)) < 0.6:
            return False
        return True

    @staticmethod
    def _looks_like_field_array(arr: Any) -> bool:
        """一行的字段数组：整体以标量为主（允许个别嵌套小数组，比如分组信息）。"""
        if not isinstance(arr, list) or len(arr) < 4:
            return False
        scalar = 0
        for val in arr:
            if isinstance(val, (list, dict)):
                continue
            scalar += 1
        return scalar / float(len(arr)) >= 0.6

    @classmethod
    def _unwrap_fields(cls, row: Dict[str, Any]) -> Tuple[Optional[List[Any]], Any]:
        """dict 行 -> (字段数组, 数字键提示)。

        真实帧里成员行是 ``{"9310371": ["名字", 1004, ...]}`` 这种形态：
        字典的键是角色 ID，值才是字段数组。老解析只认 name/power 这类具名键，
        于是每一行都被判成「取不到名字」丢弃 —— 外部表现就是「收到 103 帧但一人都没有」。
        """
        for key, val in row.items():
            if isinstance(val, list) and cls._looks_like_field_array(val):
                return val, key
        return None, None

    @staticmethod
    def _pick_named(row: Dict[str, Any], keys: Tuple[str, ...]) -> Any:
        for key in keys:
            val = row.get(key)
            if val is not None and val != "":
                return val
        return None

    def _infer_columns(self, field_rows: List[List[Any]]) -> Dict[str, int]:
        """从整批行里推断列位置（游戏改版时下标会挪，不能写死）。

        * 名字列：绝大多数行都是「像名字的字符串」的那一列；
        * 分组列：另一列字符串，但取值种类少（一个盟就几个分组）。
        老的固定下标（1=名字、13=分组）仍然优先，只要它还成立。
        """
        cols: Dict[str, int] = {}
        if not field_rows:
            return cols
        width = max(len(r) for r in field_rows)
        name_idx = -1
        name_score = 0.0
        group_idx = -1
        group_score = 0.0
        for idx in range(width):
            vals = [r[idx] for r in field_rows if idx < len(r)]
            if not vals:
                continue
            names = [v for v in vals if self._is_name_like(v)]
            ratio = len(names) / float(len(vals))
            if ratio >= 0.5:
                distinct = len(set(str(v).strip() for v in names))
                if ratio > name_score or (ratio == name_score and idx < name_idx):
                    name_score, name_idx = ratio, idx
                    # 分组列不能和名字列重复统计
                    continue
            strs = [str(v).strip() for v in vals if isinstance(v, str) and v.strip()]
            if len(strs) >= max(3, len(vals) * 0.4):
                distinct = len(set(strs))
                # 取值种类少 → 更像分组
                if 1 < distinct <= max(6, len(vals) * 0.2):
                    if distinct / float(len(strs)) < group_score or group_idx < 0:
                        group_score = distinct / float(len(strs))
                        group_idx = idx
        legacy_name = GameMapper.LEGACY_COLS["name"]
        if legacy_name < width:
            vals = [r[legacy_name] for r in field_rows if legacy_name < len(r)]
            if vals and sum(1 for v in vals if self._is_name_like(v)) / float(len(vals)) >= 0.5:
                name_idx = legacy_name
        legacy_group = GameMapper.LEGACY_COLS["groupName"]
        if legacy_group < width and legacy_group != name_idx:
            vals = [r[legacy_group] for r in field_rows if legacy_group < len(r)]
            if vals and all(isinstance(v, str) for v in vals):
                group_idx = legacy_group
        if name_idx >= 0:
            cols["name"] = name_idx
        if group_idx >= 0:
            cols["groupName"] = group_idx
        return cols

    def _member_from_fields(self, fields: List[Any], key_hint: Any,
                            cols: Dict[str, int]) -> Optional[Dict[str, Any]]:
        """一行字段数组 -> 成员记录。"""
        def grab(idx: int) -> Any:
            return fields[idx] if 0 <= idx < len(fields) else None

        name_idx = cols.get("name", GameMapper.LEGACY_COLS["name"])
        name = grab(name_idx)
        if not self._is_name_like(name):
            # 老下标不成立了，退而求其次：找第一列像名字的字符串
            for idx in range(min(len(fields), 12)):
                if self._is_name_like(fields[idx]):
                    name = fields[idx]
                    name_idx = idx
                    break
        if not self._is_name_like(name):
            return None
        group_idx = cols.get("groupName", GameMapper.LEGACY_COLS["groupName"])
        group = grab(group_idx)
        if not isinstance(group, str):
            # 分组列也不对了：找另一个字符串列（不是名字列）
            for idx in range(min(len(fields), 32)):
                if idx == name_idx:
                    continue
                val = fields[idx]
                if isinstance(val, str) and val.strip():
                    group = val
                    break
        role_id = grab(GameMapper.LEGACY_COLS["roleId"])
        if not isinstance(role_id, int) and isinstance(key_hint, (int, str)):
            try:
                role_id = int(str(key_hint).strip())
            except (TypeError, ValueError):
                role_id = None
        return self._sanitize_numbers({
            "snapDate": round_time(),
            "roleId": to_int(role_id),
            "name": str(name).strip(),
            "contributeTotal": to_int(grab(GameMapper.LEGACY_COLS["contributeTotal"])),
            "contributeWeek": to_int(grab(GameMapper.LEGACY_COLS["contributeWeek"])),
            "power": to_int(grab(GameMapper.LEGACY_COLS["power"])),
            "wu": to_int(grab(GameMapper.LEGACY_COLS["wu"])),
            "coord": parse_main_city(grab(GameMapper.LEGACY_COLS["pos"])) or "",
            "groupName": (str(group).strip() if isinstance(group, str) and group.strip() else "") or DEFAULT_GROUP,
            "joinTime": to_int(grab(GameMapper.LEGACY_COLS["joinTime"])),
            "joinTimeStr": format_join_time(grab(GameMapper.LEGACY_COLS["joinTime"])),
        })

    def _member_named(self, row: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """具名字段的一行（新版协议直接给 name/power 这样的键）。"""
        def pick(*keys: str) -> Any:
            return self._pick_named(row, keys)

        name = pick(*self.MEMBER_NAME_KEYS)
        if not self._is_name_like(name):
            return None
        group = pick("groupName", "group_name", "group", "groupTitle")
        join_raw = pick("joinTime", "join_time", "joinAt", "join_at")
        pos_raw = pick("pos", "cityPos", "city_pos", "mainCity", "main_city", "indexXy", "index_xy")
        return {
            "snapDate": round_time(),
            "roleId": to_int(pick("roleId", "role_id", "id", "uid", "userId", "user_id")),
            "name": str(name).strip(),
            "contributeTotal": to_int(pick("contributeTotal", "totalContribute", "contribute_total",
                                          "total_contribute", "contributeAll")),
            "contributeWeek": to_int(pick("contributeWeek", "weekContribute", "week_contribute",
                                          "contribute", "weekGong")),
            "power": to_int(pick("power", "force", "strength", "powerValue")),
            "wu": to_int(pick("wu", "wuxun", "merit", "weekWu", "week_wu")),
            "coord": parse_main_city(pos_raw) or "",
            "groupName": (str(group).strip() if group is not None else "") or DEFAULT_GROUP,
            "joinTime": to_int(join_raw),
            "joinTimeStr": format_join_time(join_raw),
        }

    def _member_from_row(self, row: Any, cols: Optional[Dict[str, int]] = None) -> Optional[Dict[str, Any]]:
        """一行 -> 成员记录。list（按下标）/ dict（具名键）/ dict（数字键包数组）三种都吃。"""
        cols = cols or {}
        if isinstance(row, dict):
            if self._pick_named(row, self.MEMBER_NAME_KEYS) is not None:
                return self._member_named(row)
            fields, key_hint = self._unwrap_fields(row)
            if not fields:
                return None
            return self._member_from_fields(fields, key_hint, cols)
        if isinstance(row, list):
            return self._member_from_fields(row, None, cols)
        return None

    # ==================== 成员详细列表（cmd 220）====================
    # 2026-11-03 用真实帧实测出来的字段布局：
    #   [15092, 45081, "荼靡", 11105801, "101040,1590382801", "荼靡#3989771",
    #    "1i9okpgg4247", 1032, 0, "", 1793341944, "", 0]
    #     0=角色ID  1=战区分组  2=名字  3=势力值(定点)  4=坐标
    #     5=名字#编号  6=唯一串  7=同盟ID  10=入盟时间戳
    #
    # 【重要】这个帧里**没有武勋、没有周贡献**。以前没有专用解析器，
    # 它被当成老协议 cmd 103 用 LEGACY_COLS 硬套，于是：
    #   武勋列(10) 取到入盟时间戳 → 9 个人加起来「140 亿武勋」
    #   贡献列(7)  取到同盟ID 1004
    #   势力列(8)  取到 0
    # 所以这里必须按真实布局取字段，缺的列一律留 0，交给服务端沿用上一份快照。
    #
    # 【2026-11-03 二次修正】第 3 列是**定点数**，不是原始势力值：
    #   11105801 → 11105（1.1 万）  10159901 → 10159  10004201 → 10004
    #   301（未入盟新号）→ 0
    # 直接取原值会让页面显示「势力值 1110 万」，玩家一眼就知道是错的
    # （真实势力值 0~5 万）。低 3 位是编号（形如 N*100+1），所以要整除 1000。
    # 同一条规则也适用于 cmd 5026 的 [1] 列（5920011 → 5920），两处互相印证。
    DETAIL_COLS = {"roleId": 0, "name": 2, "power": 3, "pos": 4, "unionId": 7, "joinTime": 10}
    POWER_FIXED_SCALE = 1000
    # 单个玩家的势力值绝不可能超过 20 万；超过就说明是定点编码，要除以 1000
    POWER_FIXED_CAP = 200000

    @staticmethod
    def _is_timestamp(value: Any) -> bool:
        """是不是一个 Unix 时间戳（2020~2039）。用来挡住「时间戳被当成武勋」。"""
        try:
            n = int(value)
        except (TypeError, ValueError):
            return False
        return 1500000000 <= n <= 2200000000

    @classmethod
    def _sanitize_numbers(cls, user: Dict[str, Any]) -> Dict[str, Any]:
        """把明显不对的数值清 0，宁可不写也不要写错。

        历史真实数据的量级（2026-10-27 全盟 370 人）：
            势力值 6767~39427（单值不会超过 20 万，实测新协议除以 1000 后 5 千~1.1 万）
            周贡献最大 9.8 万
            武勋最大 14 万，全盟合计 269 万
        所以武勋/周贡献超过 500 万、势力值超过 20 万，或者落进时间戳区间，一定是取错列了。
        """
        for key, cap in (("wu", 5000000), ("contributeWeek", 5000000),
                         ("power", 200000)):
            raw = user.get(key)
            try:
                n = int(raw)
            except (TypeError, ValueError):
                user[key] = 0
                continue
            # 势力值在协议里是定点数（11105801 = 11105 势力，低 3 位是编号）。
            # 任何一条路径漏了换算，这里再兜一次，绝不让千万级的数进库。
            if key == "power" and cap < n < 2000000000:
                n //= cls.POWER_FIXED_SCALE
            if n < 0 or n > cap or cls._is_timestamp(n):
                user[key] = 0
                continue
            user[key] = n
        return user

    def _looks_like_detail_row(self, fields: Any) -> bool:
        """严格判定一行是不是 cmd 220 的成员详细行。

        必须同时满足，才能躲开参数相同的其它帧（实测 cmd 2100 / 711 / 3909
        里也有类似的多列数组，但它们 [2] 不是名字、[0] 不是角色 ID）：
          * 第 0 列是角色 ID（1 千 ~ 1 亿）
          * 第 2 列是像人名的字符串
          * 第 3 列是势力值定点数（≥0，未入盟新号是几百的小整数）
          * 第 7 列是小整数（同盟 ID）
          * 第 10 列是 Unix 时间戳（入盟时间）
        """
        if not isinstance(fields, list) or len(fields) < 13:
            return False
        rid, name, power = fields[0], fields[2], fields[3]
        union_id, join_at = fields[7], fields[10]
        if isinstance(rid, bool) or not isinstance(rid, int) or not (1000 <= rid <= 99999999):
            return False
        if not self._is_name_like(name):
            return False
        if isinstance(power, bool) or not isinstance(power, int) or power < 0:
            return False
        # 同盟 ID 允许是 0：实测有成员刚入盟、游戏侧还没同步同盟信息（奶龙丨观星言 就是 0）
        if isinstance(union_id, bool) or not isinstance(union_id, int) or not (0 <= union_id < 1000000):
            return False
        if not self._is_timestamp(join_at):
            return False
        return True

    # ==================== cmd 103 严格布局（权威口径）====================
    #
    # 【权威来源】同源项目 stzbHelper（github.com/zixing131/stzbHelper）
    # model/teamuser.go 的 ToTeamUser() 注释原文：
    #     //0 id?   //1 名称   //2 总贡献   //6 坐标
    #     //7 本周贡献   //8 势力   //10 武勋   //13 分组   //30 应该是加入时间
    # 它要求一行至少有 31 列（len(data) < 31 直接返回空）。
    #
    # 【为什么必须严格】cmd 220 / 5026 / 711 / 3909 里都有多列数组，
    # 但它们列数少、列位也不同，套上去就会把「入盟时间戳」当成武勋、
    # 把「同盟 ID」当成贡献——之前「140 亿武勋」就是这么来的。
    # 只有同时满足下面全部条件，才认定是真正的成员指标行。
    def _looks_like_team103_row(self, fields: Any) -> bool:
        if not isinstance(fields, list) or len(fields) < 31:
            return False
        name = fields[1]
        group = fields[13]
        join_at = fields[30]
        if not self._is_name_like(name):
            return False
        if not isinstance(group, str):
            return False
        if not self._is_timestamp(join_at):
            return False
        # 角色 ID：1 千 ~ 1 亿
        rid = fields[0]
        if isinstance(rid, bool) or not isinstance(rid, int) or not (1000 <= rid <= 99999999):
            return False
        # 三个指标列必须是「小的非负整数」或 0；
        # 若是时间戳（说明列位挪了）或百万级大数（说明取错列），一律不认。
        for idx in (2, 7, 8, 10):
            v = fields[idx]
            if isinstance(v, bool):
                return False
            if not isinstance(v, (int, float)):
                return False
            if v < 0 or v > 5000000:
                return False
            if self._is_timestamp(int(v)):
                return False
        return True

    def _member_from_team103_row(self, fields: List[Any]) -> Optional[Dict[str, Any]]:
        """按 stzbHelper 权威布局取成员指标（总贡献/本周贡献/势力/武勋/分组/入盟时间）。"""
        c = self.LEGACY_COLS
        name = str(fields[c["name"]]).strip()
        group = str(fields[c["groupName"]] or "").strip() or DEFAULT_GROUP
        join_at = fields[c["joinTime"]]
        return self._sanitize_numbers({
            "snapDate": self._session_snap(),
            "roleId": to_int(fields[c["roleId"]]),
            "name": name,
            "contributeTotal": to_int(fields[c["contributeTotal"]]),
            "contributeWeek": to_int(fields[c["contributeWeek"]]),
            "power": to_int(fields[c["power"]]),
            "wu": to_int(fields[c["wu"]]),
            "coord": parse_main_city(fields[c["pos"]]) if len(fields) > c["pos"] else "",
            "groupName": group,
            "joinTime": to_int(join_at),
            "joinTimeStr": format_join_time(join_at),
        })

    # -- 游戏「数据表协议」（cmd 99991 / 90005）------------------------------

    # 成员指标在表里的字段名（不同版本可能带前缀，这里用包含匹配）
    # 注意真实字段名是 contribution_* 而不是 contribute_* ——
    # 老口径按 contribute_week 写死，精确匹配一个都命不中，
    # 于是 Tb_user_union_attr 整表被当成「无关表」丢掉。
    _TBL_FIELD_POWER = ("power",)
    _TBL_FIELD_WU = ("wuxun_week", "wu_xun", "wu")
    _TBL_FIELD_TOTAL = ("contribution_cur", "contribute_total", "contribution_total",
                        "total_contribute")
    _TBL_FIELD_WEEK = ("contribution_week", "contribute_week", "week_contribute",
                       "contribute_now")
    _TBL_FIELD_POS = ("pos", "city_pos", "citypos", "main_city", "maincity",
                      "index_xy", "city_xy")
    _TBL_FIELD_GROUP = ("group_name", "group", "team_name")
    _TBL_FIELD_JOIN = ("join_time", "jointime", "join")
    _TBL_FIELD_NAME = ("name", "role_name", "nick_name", "nickname")
    # 成员表的三张来源表（按表名精确分派）
    _TBL_MEMBER_TABLES = ("Tb_user", "Tb_user_union_attr", "Tb_user_res")

    @staticmethod
    def _pick_field(fields: Dict[str, Any], hints: Tuple[str, ...]) -> Optional[Any]:
        """按字段名模糊取一个值（大小写不敏感）。"""
        low = {str(k).lower(): v for k, v in fields.items()}
        for h in hints:
            if h in low:
                return low[h]
        for k, v in low.items():
            if k.startswith("__"):
                continue
            for h in hints:
                if h in k:
                    return v
        return None

    def _member_from_table_row(self, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """把一条已按字段名还原的数据行变成成员记录。

        必须同时有名字和至少一个指标字段，否则不认 ——
        这张表里还混着大量非成员的行（资源、建筑、武将…）。
        """
        name = self._pick_field(fields, self._TBL_FIELD_NAME)
        if not isinstance(name, str) or not name.strip():
            return None
        total = self._pick_field(fields, self._TBL_FIELD_TOTAL)
        week = self._pick_field(fields, self._TBL_FIELD_WEEK)
        power = self._pick_field(fields, self._TBL_FIELD_POWER)
        wu = self._pick_field(fields, self._TBL_FIELD_WU)
        if all(v is None for v in (total, week, power, wu)):
            return None
        group = self._pick_field(fields, self._TBL_FIELD_GROUP)
        join_at = self._pick_field(fields, self._TBL_FIELD_JOIN)
        pos_raw = self._pick_field(fields, self._TBL_FIELD_POS)
        role_id = self._pick_field(fields, ("role_id", "userid", "user_id", "id"))
        return self._sanitize_numbers({
            "snapDate": self._session_snap(),
            "roleId": to_int(role_id) if role_id is not None else 0,
            "name": name.strip(),
            "contributeTotal": to_int(total) if total is not None else 0,
            "contributeWeek": to_int(week) if week is not None else 0,
            "power": to_int(power) if power is not None else 0,
            "wu": to_int(wu) if wu is not None else 0,
            "coord": parse_main_city(pos_raw) or "",
            "groupName": str(group) if isinstance(group, str) else "",
            "joinTime": to_int(join_at) if join_at is not None else 0,
            "joinTimeStr": format_join_time(to_int(join_at)) if join_at is not None else "",
        })

    def _absorb_member_tables(self, rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """把一批 cmd 90005 数据行里「属于成员的三张表」按 user_id 攒起来，
        返回本次新拼出来的成员记录。

        Tb_user_union_attr 是同盟成员属性表 —— **谁在这一表里有行，谁就是本盟成员**，
        所以它当主表；Tb_user 补名字和势力值，Tb_user_res 补武勋。
        """
        buckets = self.member_rows
        before = len(buckets["attr"])
        union_votes: Dict[int, int] = {}
        for r in rows:
            table = r.get("__table__")
            if table == "Tb_user":
                uid = to_int(r.get("userid") or r.get("user_id") or r.get("id"))
                if uid:
                    buckets["user"][uid] = r
                    u = to_int(r.get("union_id"))
                    if u:
                        union_votes[u] = union_votes.get(u, 0) + 1
            elif table == "Tb_user_union_attr":
                uid = to_int(r.get("user_id") or r.get("userid"))
                if uid:
                    buckets["attr"][uid] = r
            elif table == "Tb_user_res":
                uid = to_int(r.get("userid") or r.get("user_id"))
                if uid:
                    buckets["res"][uid] = r
        if union_votes and self.self_union_id is None:
            # 【2026-11-28】优先采信 cmd 100 同盟概况的权威 unionId：票源是
            # Tb_user 全服用户表，划战报时外盟行涌入会把票带偏（实测投票猜成
            # 别的盟后，本盟成员反被 union_id 过滤拒掉、外盟玩家全混进名单）。
            auth = to_int((self.union_info or {}).get("unionId"), 0)
            if auth:
                self.self_union_id = auth
                self.team_user_stat["unionIdSource"] = "alliance-info"
            else:
                self.self_union_id = max(union_votes.items(), key=lambda kv: kv[1])[0]
                self.team_user_stat["unionIdSource"] = "vote"
        if not buckets["attr"]:
            return []

        out: List[Dict[str, Any]] = []
        for uid, a in buckets["attr"].items():
            u = buckets["user"].get(uid) or {}
            rs = buckets["res"].get(uid) or {}
            name = u.get("name") or u.get("role_name")
            if not isinstance(name, str) or not name.strip():
                # 名字还没推到（Tb_user 行比 attr 行晚到/没抓到），
                # 这一轮先跳过，等名字到了自然补上
                continue
            union_id = to_int(u.get("union_id"))
            if self.self_union_id and union_id and union_id != self.self_union_id:
                continue        # 别盟的人，不要混进本盟名单
            total = a.get("contribution_cur")
            if total is None:
                total = rs.get("union_contribution")
            week = a.get("contribution_week")
            wu = a.get("wuxun_week")
            if wu is None:
                wu = rs.get("wu_xun")
            power = u.get("power")
            join_at = a.get("join_time")
            # 坐标一般在 Tb_user（用户信息表）；attr/res 兜底
            pos_raw = self._pick_field(u, self._TBL_FIELD_POS)
            if pos_raw is None:
                pos_raw = self._pick_field(a, self._TBL_FIELD_POS)
            if pos_raw is None:
                pos_raw = self._pick_field(rs, self._TBL_FIELD_POS)
            rec = self._sanitize_numbers({
                "snapDate": self._session_snap(),
                "roleId": uid,
                "name": name.strip(),
                "contributeTotal": to_int(total) if total is not None else 0,
                "contributeWeek": to_int(week) if week is not None else 0,
                "power": to_int(power) if power is not None else 0,
                "wu": to_int(wu) if wu is not None else 0,
                "coord": parse_main_city(pos_raw) or "",
                "groupName": str(a.get("group_name") or ""),
                "joinTime": to_int(join_at) if join_at is not None else 0,
                "joinTimeStr": format_join_time(to_int(join_at)) if join_at is not None else "",
            })
            out.append(rec)

        # 本盟成员数（含还没拿到名字的）：界面上的「人数」应该按这个口径
        if len(buckets["attr"]) != before or out:
            self.team_user_stat["attrRows"] = len(buckets["attr"])
            self.team_user_stat["attrNamed"] = len(out)
        return out

    def _handle_table_proto(self, frame: Any) -> Optional[List[Dict[str, Any]]]:
        """按表协议处理：结构清单 + 数据行。

        cmd 99991 是结构清单（一大段 "Tb_表名,字段,字段;…"），
        cmd 90005 是数据行（[2,"Tb_表名",[列号,值,…]]）。
        """
        payload = frame.json()
        if payload is None:
            return None
        text = getattr(frame, "text", None) or ""
        added_tables = 0
        # 结构清单：靠文本特征认，不靠命令号
        if text and "Tb_" in text:
            added_tables = self.table_proto.offer_schema(text)
            if added_tables:
                self._bump("tableSchema")
                self.team_user_stat["tableTables"] = len(self.table_proto.schema)
                member_tables = find_member_tables(self.table_proto.schema)
                if member_tables:
                    self.team_user_stat["tableMemberTables"] = [n for n, _ in member_tables]
        rows = self.table_proto.offer_rows(payload)
        if not rows:
            return None
        # 【主路径】成员三表按 user_id 聚合（Tb_user / Tb_user_union_attr / Tb_user_res）
        merged = self._absorb_member_tables(rows)
        added = 0
        for u in merged:
            key = u["roleId"] or u["name"]
            if key not in self.t103_map:
                added += 1
            self.t103_map[key] = u
            self.team_users[u["name"]] = u
        # 【兼容】老口径：单行里自带名字+指标的表（其它版本可能有）
        for fields in rows:
            if fields.get("__table__") in self._TBL_MEMBER_TABLES:
                continue        # 这三张表已经由上面的聚合路径处理
            u = self._member_from_table_row(fields)
            if not u:
                continue
            key = u["roleId"] or u["name"]
            if key not in self.t103_map:
                added += 1
            self.t103_map[key] = u
            self.team_users[u["name"]] = u
        if not added:
            return None
        self._bump("tableMember")
        self._prune_role_map_by_authority()
        now = time.time()
        if not (added >= 12 or now - self._detail_last_report >= 3.0):
            return []
        self._detail_last_report = time.time()
        self.team_user_stat["lastRows"] = len(self.t103_map)
        self.team_user_stat["lastAt"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        self.team_user_stat["lastOkTs"] = time.time()
        users = list(self.t103_map.values())
        return [self._team_user_msg(users)]

    def _handle_team103(self, frame: Any) -> Optional[List[Dict[str, Any]]]:
        """整帧按 cmd 103 权威布局识别成员指标行。

        刻意不看 cmd 号：游戏改版可能把 103 换成别的号，
        认布局比认命令号可靠（同源项目 stzbHelper 也是按布局硬取下标的）。
        """
        payload = frame.json()
        if not isinstance(payload, list):
            return None
        rows: List[Any] = []
        # 顶层可能是 [[行...]] 或 [行...]
        if payload and all(isinstance(x, list) and len(x) >= 31 for x in payload):
            rows = payload
        else:
            for item in payload:
                if isinstance(item, list) and len(item) >= 31:
                    rows.extend(item)
        if not rows:
            return None
        added = 0
        for row in rows:
            if not self._looks_like_team103_row(row):
                continue
            u = self._member_from_team103_row(row)
            if not u:
                continue
            key = u["roleId"] or u["name"]
            if key not in self.t103_map:
                added += 1
            self.t103_map[key] = u
            self.team_users[u["name"]] = u
        if not self.t103_map:
            return None
        # 名单是分帧下发的，攒够一批或隔几秒再上报（和 role_map 一致）
        now = time.time()
        if not (added >= 12 or now - self._detail_last_report >= 3.0 or added):
            return []
        self._detail_last_report = time.time()
        self.team_user_stat["cmd"] = getattr(frame, "cmd", None)
        self.team_user_stat["detectedCmd"] = getattr(frame, "cmd", None)
        self.team_user_stat["lastAt"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        self.team_user_stat["lastOkTs"] = time.time()
        self.team_user_stat["lastRows"] = len(self.t103_map)
        self._bump("teamUser")
        self._prune_role_map_by_authority()
        users = list(self.t103_map.values())
        self.team_user_stat["lastSnap"] = users[0]["snapDate"]
        return [self._team_user_msg(users)]

    def _member_from_detail_row(self, fields: List[Any]) -> Optional[Dict[str, Any]]:
        cols = self.DETAIL_COLS
        name = str(fields[cols["name"]]).strip()
        group = ""
        # 游戏里玩家名常是「战队名丨角色名」，前缀就是分组
        if "丨" in name:
            prefix = name.split("丨", 1)[0].strip()
            if prefix and len(prefix) <= 8:
                group = prefix
        join_at = to_int(fields[cols["joinTime"]])
        raw_power = to_int(fields[cols["power"]])
        pos_raw = fields[cols["pos"]] if len(fields) > cols["pos"] else None
        # 第 4 列形态是「坐标,时间戳」字符串（如 "101040,1590382801"），取逗号前半段
        if isinstance(pos_raw, str) and "," in pos_raw:
            pos_raw = pos_raw.split(",", 1)[0]
        return self._sanitize_numbers({
            "snapDate": self._session_snap(),
            "roleId": to_int(fields[cols["roleId"]]),
            "name": name,
            # 势力值：帧里是定点数（11105801 = 11105 势力），必须整除 1000，
            # 否则页面会出现「1110 万势力值」这种玩家一眼看出错误的数。
            # 未入盟的新号给的是小整数（实测 301），本身就已是真实值，不能再除。
            "power": (raw_power // self.POWER_FIXED_SCALE
                      if raw_power > self.POWER_FIXED_CAP else raw_power),
            # cmd 220 里没有这两列，留 0 让服务端沿用上一份快照的真实值
            "contributeWeek": 0,
            "wu": 0,
            "coord": parse_main_city(pos_raw) or "",
            "groupName": group or DEFAULT_GROUP,
            "joinTime": join_at,
            "joinTimeStr": format_join_time(join_at),
        })

    # -- 同盟概况（cmd 100）---------------------------------------------------
    #
    # 当前游戏版本的 cmd 100 会下发一个**带明文字段名**的同盟对象：
    #     [0, [0, "盟主名", 23, 2, {"union_id":1004, "total_member":378, ...}]]
    # 里面 total_member 就是游戏自己认的成员总数 —— 这是唯一能拿到
    # 「游戏内真实人数」的地方：成员明细（cmd 220）是分帧累积的，
    # 客户端有缓存时甚至完全不下发，而网页上显示的永远是上一次抓到的行数。
    # 有了它，页面才能显示「游戏内 378 人 / 已采集 370 人」，
    # 而不是让用户盯着一张 370 行的表怀疑数据获取坏了。

    def _handle_alliance_info(self, frame: Any) -> Optional[List[Dict[str, Any]]]:
        try:
            payload = frame.json()
        except Exception:
            return None
        if not isinstance(payload, list) or len(payload) < 2:
            return None
        body = payload[1]
        if not isinstance(body, list):
            return None
        info = None
        for item in body:
            if isinstance(item, dict) and ("total_member" in item or "union_id" in item):
                info = item
                break
        if info is None:
            return None
        uid = to_int(info.get("union_id"), 0)
        total = to_int(info.get("total_member"), 0)
        if not uid or total <= 0:
            return None
        leader = ""
        for item in body:
            if isinstance(item, str) and item.strip() and not item.startswith("Tb_"):
                leader = item.strip()
                break
        data = {
            "unionId": uid,
            "unionName": str(info.get("name") or "").strip(),
            "totalMember": total,
            "totalMemberHistory": to_int(info.get("total_member_history"), 0),
            "level": to_int(info.get("level"), 0),
            "power": to_int(info.get("power"), 0),
            "leaderId": to_int(info.get("leader_id"), 0),
            "leaderName": leader,
            "notice": str(info.get("notice") or "")[:500],
        }
        # 【2026-11-29】区服声明随概况上报：同 union_id 跨服并存时服务端分行存
        if self.last_service_id:
            data["serviceId"] = str(self.last_service_id)
        if self.last_server_name:
            data["serverName"] = str(self.last_server_name)
        if self.union_info and self.union_info.get("totalMember") == total \
                and self.union_info.get("unionId") == uid:
            return []                      # 同一份概况重复下发，不重复上报
        self.union_info = data
        self._bump("allianceInfo")
        self.team_user_stat["unionTotalMember"] = total
        # 【2026-11-28】权威 unionId 到达：如果成员行投票猜的 self_union_id 和它
        # 不一致（划战报时全服 Tb_user 行涌入会把票带偏），立刻纠正，并把按
        # 错误口径攒出来的成员全部作废 —— 各通道收到后续帧会重新累积，自愈。
        if self.self_union_id and self.self_union_id != uid:
            self.self_union_id = uid
            self.t103_map.clear()
            for k in ("user", "attr", "res"):
                try:
                    self.member_rows.get(k, {}).clear()
                except Exception:
                    pass
            self.role_map.clear()
            self.team_user_stat["unionIdCorrected"] = uid
        return [{"type": "allianceInfo", "data": data}]

    def _handle_member_detail(self, frame: Any) -> Optional[List[Dict[str, Any]]]:
        """cmd 220 成员详细列表：一次 8 人，跨帧累积成整份名单。

        返回 None 表示「这帧不是成员详细列表」，交给后面的通用识别继续试；
        返回列表（可能是空表）表示「已经认领了这帧」。
        """
        try:
            payload = frame.json()
        except Exception:
            return None
        rows = payload if isinstance(payload, list) else []
        if len(rows) < 2:
            return None
        users = []
        # 【2026-11-28】cmd 220 的布局校验（_looks_like_detail_row）不校验同盟列，
        # 同盟战报帧里满足「[0]角色ID/[2]人名/[3]势力/[10]时间戳」的玩家档案行
        # 会被误认成成员。权威 unionId（cmd 100，兜底 self_union_id）已知时，
        # 第 7 列同盟 ID 对不上的行直接拒收（0=未同步，放行）。
        auth_union = to_int((self.union_info or {}).get("unionId"), 0) or self.self_union_id
        for fields in rows:
            if not self._looks_like_detail_row(fields):
                continue
            if auth_union:
                row_union = to_int(fields[self.DETAIL_COLS["unionId"]]) if len(fields) > self.DETAIL_COLS["unionId"] else 0
                if row_union and row_union != auth_union:
                    self.team_user_stat["detailForeignSkip"] = (
                        self.team_user_stat.get("detailForeignSkip", 0) + 1)
                    continue
            user = self._member_from_detail_row(fields)
            if user:
                users.append(user)
        # 一帧里至少要有 2 行符合布局，才认这是成员详细列表。
        # 【2026-11-28 例外】权威 unionId 已知时，行已过 union 列硬校验，
        # 1 行就够认领 —— 混合帧（名单帧夹外盟档案行）过滤后只剩 1 个本盟成员，
        # 若退回 fallback 会因为「白名单外不收新人」把这位成员丢掉。
        if len(users) < (1 if auth_union else 2):
            return None
        added = 0
        for user in users:
            rid = user["roleId"]
            old = self.role_map.get(rid)
            if old is None:
                added += 1
            elif old.get("joinTime") and old.get("name") == user["name"]:
                # 同一个人重复下发：保留已有的贡献/武勋（如果之前从 cmd 103 拿到过）
                user["contributeWeek"] = old.get("contributeWeek") or 0
                user["wu"] = old.get("wu") or 0
                user["coord"] = user.get("coord") or old.get("coord") or ""
                user["groupName"] = user["groupName"] or old.get("groupName") or DEFAULT_GROUP
            self.role_map[rid] = user
            self.team_users[user["name"]] = user
        if not added and not self.role_map:
            return []
        self._detail_pending += added
        self.team_user_stat["cmd"] = getattr(frame, "cmd", None)
        self.team_user_stat["detectedCmd"] = getattr(frame, "cmd", None)
        self.team_user_stat["roleMapRows"] = len(self.role_map)
        self.team_user_stat["lastAt"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        self.team_user_stat["lastOkTs"] = time.time()
        self.team_user_stat["lastRows"] = len(self.role_map)
        now = time.time()
        # 全盟几百人是几十帧推完的。每帧都上报会反复重写整张名单（几百行 × 几十次），
        # 所以攒够 12 个新人、或者距上次上报超过 3 秒且有新增，才上报一次。
        if added and (added >= 12 or now - self._detail_last_report >= 3.0):
            return self._flush_detail_report()
        return []

    def _flush_detail_report(self) -> List[Dict[str, Any]]:
        """把当前累积的名单整理成一条 teamUser 消息。"""
        if not self.role_map:
            return []
        self._detail_last_report = time.time()
        self._detail_pending = 0
        self._bump("teamUser")
        users = list(self.role_map.values())
        self.team_user_stat["lastSnap"] = users[0]["snapDate"]
        return [self._team_user_msg(users)]

    def _roster_cap(self) -> int:
        """名单人数上限：优先用 cmd 100 同盟概况的权威总人数（+10% 容差）。

        游戏一盟最多 380 人，同盟概况没到过的会话退回 380。
        超过上限还在涨，说明识别通道混进了外盟玩家，一律拒收。
        """
        total = 0
        try:
            total = to_int((self.union_info or {}).get("totalMember"), 0)
        except Exception:
            total = 0
        if total > 0:
            return int(total * 1.1) + 5
        return 380

    def _prune_role_map_by_authority(self) -> int:
        """用 cmd 103 权威名单（t103_map）清洗 role_map 里的杂音。

        t103 的行要过 31 列严格布局校验，战报行混不进去；role_map 的宽松识别
        历史上可能吸过外盟玩家（热更前已污染的会话）。权威名单建立后（至少
        cap/3 人），把 role_map 里不在权威名单的角色剔除——误删的成员会被
        后续 5026 帧重新累积回来，自愈。
        """
        if len(self.t103_map) < max(20, self._roster_cap() // 3):
            return 0
        if len(self.role_map) <= len(self.t103_map):
            return 0
        pruned = 0
        for rid in list(self.role_map.keys()):
            if rid not in self.t103_map:
                u = self.role_map.pop(rid)
                name = (u or {}).get("name")
                if name and self.team_users.get(name) is u:
                    self.team_users.pop(name, None)
                pruned += 1
        if pruned:
            self.team_user_stat["roleMapPruned"] = pruned
        return pruned

    def _handle_role_map(self, frame: Any) -> List[Dict[str, Any]]:
        """识别「数字键 -> 字段数组」形态的成员表，并跨帧累积。

        名单是分帧下发的（实测一次只来 3 个人），所以不能「一帧认出来就上报」——
        那样网页上只会看到零星几个人。这里把每次收到的成员按 role_id 累积起来，
        每收到一批就上报一次**累积后的完整名单**（服务端按名字覆盖当天快照，
        所以重复上报不会产生重复行）。
        """
        try:
            payload = frame.json()
        except Exception:
            return []
        if not isinstance(payload, (list, dict)):
            return []
        found = self._extract_role_map(payload)
        if not found:
            return []
        # 一帧里认出的人名要像真人名（排除配置项、聊天内容等误伤）。
        # 注意：真实名单是分帧下发的，一帧可能只有 1~2 个人，
        # 所以这里不能用「一批至少 3 个名字」的批量判据（那会把小帧整帧丢掉，
        # 结果就是名单永远只攒到 12 个人就卡住）。改成：
        # 每个名字单独过 _is_name_like，并且不能是配置/文案类的关键词。
        names = [str(f[0]).strip() for f in found.values() if f and isinstance(f[0], str)]
        if not names:
            return []
        low = [t.lower() for t in names]
        if any(t in self.NOT_NAME_WORDS for t in low):
            return []
        if not all(self._is_name_like(n) for n in names):
            return []
        # 【2026-11-28 用户口径：名单不从战报取】
        #   · 已知成员：任何帧都允许刷新（同一玩家档案到处引用，无风险）；
        #   · 新人：只从白名单帧（5026 场景全量）收，且不超权威人数上限；
        #   · 其它帧（同盟战报列表等）遇到陌生角色一律拒收——它们只是被
        #     战报/场景顺带引用的玩家档案，不是同盟成员名单。
        cmd = getattr(frame, "cmd", None)
        known_ctx = cmd in self._roster_frame_ok
        cap = self._roster_cap()
        added = 0
        skipped_foreign = 0
        skipped_cap = 0
        for rid, fields in found.items():
            user = self._member_from_role_row(rid, fields)
            if user is None:
                continue
            if rid in self.role_map:
                self.role_map[rid] = user
                self.team_users[user["name"]] = user
                continue
            if not known_ctx:
                skipped_foreign += 1
                continue
            if len(self.role_map) >= cap:
                skipped_cap += 1
                continue
            self.role_map[rid] = user
            self.team_users[user["name"]] = user
            added += 1
        if skipped_foreign:
            self.team_user_stat["roleMapForeignSkip"] = (
                self.team_user_stat.get("roleMapForeignSkip", 0) + skipped_foreign)
        if skipped_cap:
            self.team_user_stat["roleMapCapSkip"] = (
                self.team_user_stat.get("roleMapCapSkip", 0) + skipped_cap)
        if not added and not self.role_map:
            return []
        self.team_user_stat["cmd"] = getattr(frame, "cmd", None)
        self.team_user_stat["detectedCmd"] = getattr(frame, "cmd", None)
        self.team_user_stat["roleMapRows"] = len(self.role_map)
        self.team_user_stat["lastAt"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        self.team_user_stat["lastOkTs"] = time.time()
        self.team_user_stat["lastRows"] = len(self.role_map)
        self._bump("teamUser")
        users = list(self.role_map.values())
        self.team_user_stat["lastSnap"] = users[0]["snapDate"]
        return [self._team_user_msg(users)]

    def _extract_role_map(self, payload: Any) -> Dict[int, List[Any]]:
        """递归找出「数字键 -> 字段数组」形态的成员表。

        2026-11 实测的真实名单帧（cmd 5026）长这样::

            [{"":0}, {"12036": ["红尘丨疯癫", 5510135, 1004, 0, ...],
                       "13985": ["天师丨纳西妲", 5920011, 1004, 0, ...]}, ...]

        和老协议有三处根本差异，也正是「成员名单一直不刷新」的原因：

        1. **角色 ID 在字典的 key 上**，不在字段数组里；
        2. **名字在字段数组的 [0]**，老协议在 [1]；
        3. 名单是**分帧下发**的（一次只有几个成员），凑不出「一帧 ≥5 行」。

        所以这里不按行处理，而是把整帧里所有「数字键 -> 以人名开头的字段数组」
        都认成成员记录，跨帧累积。
        """
        found: Dict[int, List[Any]] = {}

        def walk(node: Any) -> None:
            if isinstance(node, dict):
                for key, val in node.items():
                    if (isinstance(val, list) and len(val) >= 5
                            and self._is_name_like(val[0])):
                        try:
                            rid = int(str(key).strip())
                        except (TypeError, ValueError):
                            continue
                        found.setdefault(rid, val)
                for val in node.values():
                    walk(val)
            elif isinstance(node, list):
                for val in node:
                    walk(val)

        walk(payload)
        return found

    def _session_snap(self) -> str:
        """本次抓取的快照时间（精确到分钟）。

        名单是**分帧下发**的（实测一次 3 个人），一份完整名单要几十帧、跨几分钟。
        如果每帧各自按 10 分钟取整（round_time），成员会被拆到好几个 snap_date，
        而服务端 roster 只取 MAX(snap_date) —— 结果就是「名单只剩最后一批」。
        所以同一次抓取内的所有帧必须落在同一个 snap_date 上，逐帧累积、同名覆盖。

        【2026-11-28 口径变更】以前固定取「当天 00:00」，同一自然日的多次抓取
        全部揉进同一份快照：第二次抓到的人覆盖第一次的行，而第一次有、第二次
        已经退盟的人却残留在快照里 —— 用户要求两次抓取的名单不合并、
        由用户自己选择展示哪一次的名单。

        现在改为「一次抓取 = 一份快照」：
          · 进程启动后第一次收到名单帧 → 以当前时间（分钟）建新快照；
          · 距上一帧名单超过 30 分钟 → 视为另一次抓取，再建新快照；
          · 30 分钟内的连续帧视为同一次抓取（全盟几百人分几十帧也就几分钟）。
        """
        now = datetime.now()
        ts = time.time()
        last = self._last_roster_ts
        # 【2026-12-03】名单身份（区服 + 同盟）变了 → 上一批属于另一个服/另一个盟，
        # 必须清缓冲、开新快照，绝不能并进同一份（跨服角色ID 会撞号）。
        if self._roster_switched():
            self.session_snap_date = None
        if (self.session_snap_date is None
                or not last
                or ts - last > 1800):
            self.session_snap_date = now.strftime("%Y-%m-%d %H:%M")
        self._last_roster_ts = ts
        return self.session_snap_date

    def _roster_identity(self) -> str:
        """当前名单归属：区服 + 同盟。任一项未知时只保留已知项。"""
        zone = str(self.last_service_id or "").strip()
        union = str(self.self_union_id or "").strip()
        return zone + "|" + union

    def _roster_switched(self) -> bool:
        """名单归属是否变了；变了就把上一批缓冲清掉（返 True 让调用方重开快照）。

        只在「新旧身份都拿得到、且不同」时才算切换 —— 刚启动时 serviceId/unionId
        都还是空的，不能把刚攒的行当垃圾丢掉。
        """
        ident = self._roster_identity()
        prev = self._roster_ident
        if prev is None or prev == ident:
            self._roster_ident = ident
            return False
        pz, pu = (prev.split("|", 1) + [""])[:2]
        nz, nu = (ident.split("|", 1) + [""])[:2]
        zone_changed = bool(pz and nz and pz != nz)
        union_changed = bool(pu and nu and pu != nu)
        if not (zone_changed or union_changed):
            # 只是某一项从「未知」变成「已知」：采纳新身份，但不清已攒的行
            self._roster_ident = ident
            return False
        self._roster_ident = ident
        self._reset_roster_buffers()
        self.team_user_stat["rosterReset"] = self.team_user_stat.get("rosterReset", 0) + 1
        return True

    def _reset_roster_buffers(self) -> None:
        """换服/换盟：清空本会话已攒的名单行，避免两个服的人并进一份快照。"""
        try:
            self.member_rows = {"user": {}, "attr": {}, "res": {}}
        except Exception:
            pass
        for attr in ("t103_map", "role_map", "team_users"):
            try:
                getattr(self, attr).clear()
            except Exception:
                pass
        self._detail_pending = 0
        self._detail_last_report = 0.0

    def _member_from_role_row(self, role_id: int, fields: List[Any]) -> Optional[Dict[str, Any]]:
        """由「角色 ID + 字段数组」造一条成员记录。"""
        name = fields[0] if fields else None
        if not self._is_name_like(name):
            return None
        # 护栏：字段数组 [1] 是这一行的势力值定点数（实测 5510135 / 5920011 / 6330507，
        # 整除 1000 后才是 5510~6330 的真实势力值）。没有这个量级的数值，说明这行
        # 不是名单行（可能是配置项、广播行），不能当成成员收进来。
        raw_power = to_int(fields[1]) if len(fields) > 1 else 0
        if raw_power < 100000:
            return None
        power = raw_power // self.POWER_FIXED_SCALE
        # 分组：游戏里玩家名常带「战队名丨角色名」，前缀就是分组
        group = ""
        text = str(name).strip()
        if "丨" in text:
            prefix = text.split("丨", 1)[0].strip()
            if prefix and len(prefix) <= 12:
                group = prefix
        return {
            "snapDate": self._session_snap(),
            "roleId": role_id,
            "name": text,
            # [1] 是势力值定点数（数量级百万），整除 1000 后是真实势力值
            "power": power,
            "contributeWeek": 0,
            "wu": 0,
            "groupName": group or DEFAULT_GROUP,
            "joinTime": 0,
            "joinTimeStr": None,
        }

    def _collect_members(self, rows: List[Any], cmd: Any = None) -> List[Dict[str, Any]]:
        users: List[Dict[str, Any]] = []
        skipped = 0
        # 先把每一行归一成「字段数组」，再整批推断列位置
        prepared: List[Tuple[List[Any], Any]] = []
        for row in rows:
            if isinstance(row, dict):
                if self._pick_named(row, self.MEMBER_NAME_KEYS) is not None:
                    prepared.append(([], None))  # 具名行不用推断
                    continue
                fields, key_hint = self._unwrap_fields(row)
                prepared.append((fields or [], key_hint))
            elif isinstance(row, list):
                prepared.append((row, None))
            else:
                prepared.append(([], None))
        cols = self._infer_columns([f for f, _ in prepared if f])
        for row, (fields, key_hint) in zip(rows, prepared):
            if isinstance(row, dict) and self._pick_named(row, self.MEMBER_NAME_KEYS) is not None:
                user = self._member_named(row)
            elif fields:
                user = self._member_from_fields(fields, key_hint, cols)
            else:
                user = None
            if user is None:
                skipped += 1
                continue
            users.append(user)
            self.team_users[user["name"]] = user
        self.team_user_stat["cmd"] = cmd
        self.team_user_stat["rows"] = self.team_user_stat.get("rows", 0) + len(users)
        self.team_user_stat["skipped"] = self.team_user_stat.get("skipped", 0) + skipped
        if cols:
            self.team_user_stat["cols"] = "名字列%s/分组列%s" % (
                cols.get("name", "-"), cols.get("groupName", "-"))
        if users:
            self.team_user_stat["lastAt"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            self.team_user_stat["lastOkTs"] = time.time()
            self.team_user_stat["lastRows"] = len(users)
            self.team_user_stat["lastSnap"] = users[0]["snapDate"]
            self.team_user_stat.pop("lastError", None)
        return users

    def _dump_member_frame(self, payload: Any, reason: str) -> None:
        """解析失败时把原始 payload 落到安装目录，方便离线定位协议改版。"""
        try:
            base = os.path.join(
                os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
                "StzbAssistant", "frames")
            os.makedirs(base, exist_ok=True)
            olds = sorted(
                (os.path.join(base, n) for n in os.listdir(base) if n.startswith("member-")),
                key=os.path.getmtime)
            while len(olds) >= 6:
                os.remove(olds.pop(0))
            path = os.path.join(base, "member-%s.json" % time.strftime("%Y%m%d-%H%M%S"))
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({
                    "reason": reason,
                    "at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "preview": json.dumps(payload, ensure_ascii=False)[:200000],
                }, fh, ensure_ascii=False)
            self.team_user_stat["dump"] = path
        except Exception:
            pass

    def _handle_team_user(self, frame: Any) -> List[Dict[str, Any]]:
        """cmd 103：同盟成员名单（宽容解析，字段/结构一变不再整批丢弃）。"""
        payload = frame.json()
        self.team_user_stat["frame"] = self.team_user_stat.get("frame", 0) + 1
        rows = self._rows_from_payload(payload)
        if not rows:
            self.team_user_stat["badShape"] = self.team_user_stat.get("badShape", 0) + 1
            self.team_user_stat["lastError"] = "结构无法归一成行数组"
            self._dump_member_frame(payload, "badShape")
            return []
        users = self._collect_members(rows, CMD_TEAM_USER)
        if not users:
            self.team_user_stat["lastError"] = "行数组 %d 行，一行都没解析出成员" % len(rows)
            self._dump_member_frame(payload, "norows")
            return []
        self.team_user_cmd = CMD_TEAM_USER
        self._bump("teamUser")
        return [self._team_user_msg(users)]

    def _try_member_frame(self, frame: Any) -> List[Dict[str, Any]]:
        """成员名单可能换了命令号：低频、多行、行里有人名，就按成员名单试一次。

        约束都往保守里定，避免把实时推送/心跳这类高频帧误判成名单：
        * 已经锁定过成员名单命令号后，只认那个号；
        * 单个命令号出现超过 8 次（心跳/广播）直接跳过；
        * 至少 5 行、最多 300 行，list 行至少 8 列，前 5 行必须都取得到人名。

        【跨帧累积】游戏也可能「一个成员一帧」地推名单（单帧只有 1~2 行），
        这种单帧永远过不了「至少 5 行」的门槛。所以行数不够时先把行按命令号
        攒起来，攒够了再统一解析上报；超过 90 秒没新行就丢掉重来。
        """
        cmd = getattr(frame, "cmd", None)
        if cmd is None or cmd == CMD_TEAM_USER:
            return []
        locked = getattr(self, "team_user_cmd", None)
        if locked and cmd != locked:
            # 已确认过的命令号刚成功过就别乱试；但超过 30 分钟没再成功，
            # 说明游戏可能又改号了，这时候允许重新试探，避免永远锁死在老号上。
            recent = self.team_user_stat.get("lastOkTs", 0) or 0
            if time.time() - recent < 1800:
                return []
        # 【注意】不要用「同命令出现次数多」来排除：
        # 成员名单帧在游戏里会被反复推送（实测同号能到 14~49 次），
        # 次数多不代表它不是名单。真正的判据是下面的「行里有没有人名」。
        if getattr(frame, "size", 0) and frame.size > 2 * 1024 * 1024:
            return []
        try:
            payload = frame.json()
        except Exception:
            return []
        rows = self._rows_from_payload(payload)
        if not rows or len(rows) > 300:
            return []
        # 单帧行数不够 → 跨帧累积
        if len(rows) < 5:
            pooled = self.member_pool.get(cmd) or []
            # 只保留看起来像成员行的（有人名），避免把别的帧的行攒进来
            keep = [r for r in rows if self._row_has_name(r)]
            if not keep:
                return []
            pooled.extend(keep)
            # 同一个人的重复行不算数，按行内容去重（保持顺序）
            uniq: List[Any] = []
            seen = set()
            for r in pooled:
                k = repr(r)
                if k in seen:
                    continue
                seen.add(k)
                uniq.append(r)
            pooled = uniq[:400]
            self.member_pool[cmd] = pooled
            self.member_pool_ts[cmd] = time.time()
            self.team_user_stat["pooledCmd"] = cmd
            self.team_user_stat["pooledRows"] = len(pooled)
            # 攒到 12 人（一个典型小队的规模）才上报，
            # 否则会攒 5 人就报一次，网页上出现一串残缺的快照。
            if len(pooled) < 12:
                return []
            rows = pooled
        else:
            # 单帧就够 5 行：正常路径。但如果之前攒过这个命令号的碎片，先合并
            pooled_old = self.member_pool.pop(cmd, None)
            self.member_pool_ts.pop(cmd, None)
            if pooled_old:
                merged = list(pooled_old) + list(rows)
                uniq2: List[Any] = []
                seen2 = set()
                for r in merged:
                    k = repr(r)
                    if k in seen2:
                        continue
                    seen2.add(k)
                    uniq2.append(r)
                rows = uniq2[:400]
        # 攒够的行还是要过一遍人名校验
        sample = rows[:5]
        # 预判：这批行到底能不能解析出人名
        prepared: List[Tuple[List[Any], Any]] = []
        for row in sample:
            if isinstance(row, dict):
                if self._pick_named(row, self.MEMBER_NAME_KEYS) is not None:
                    prepared.append(([], None))
                else:
                    fields, key_hint = self._unwrap_fields(row)
                    prepared.append((fields or [], key_hint))
            elif isinstance(row, list):
                prepared.append((row, None))
            else:
                prepared.append(([], None))
        cols = self._infer_columns([f for f, _ in prepared if f])
        names = []
        for row, (fields, key_hint) in zip(sample, prepared):
            if isinstance(row, dict) and self._pick_named(row, self.MEMBER_NAME_KEYS) is not None:
                names.append(self._pick_named(row, self.MEMBER_NAME_KEYS))
            elif fields:
                idx = cols.get("name", GameMapper.LEGACY_COLS["name"])
                cand = fields[idx] if idx < len(fields) else None
                if not self._is_name_like(cand):
                    cand = next((v for v in fields[:12] if self._is_name_like(v)), None)
                names.append(cand)
            else:
                names.append(None)
        if not all(self._is_name_like(n) for n in names):
            return []
        # 光「像名字」不够：配置帧/广播帧里也有各种字符串。
        # 名单帧的人名应当互不相同且不像配置文案。
        if not self._looks_like_player_names(names):
            return []
        # 队伍/配置帧里也有玩家名（实测 cmd 90008 是「角色ID -> [角色ID, 名字, 0, 0, …]」），
        # 会被误认成名单并写进库。真名单除了「角色ID + 名字」，后面一定有
        # 势力值/战力/贡献这类**至少三位数以上**的数值列；队伍帧后面全是 0。
        has_big_num = False
        for row in rows[:20]:
            fields = row if isinstance(row, list) else None
            if fields is None and isinstance(row, dict):
                fields, _hint = self._unwrap_fields(row)
            if not fields:
                continue
            if any(isinstance(v, int) and not isinstance(v, bool) and v >= 1000
                   for v in fields[2:]):
                has_big_num = True
                break
        if not has_big_num:
            return []
        users = self._collect_members(rows, cmd)
        if len(users) < 5:
            return []
        # 【2026-11-28】人数上限兜底：试探通道锁定的 cmd 必须是名单帧——
        # 战报/档案类帧解析出的「成员」会远超一盟上限（380 或 cmd 100 权威值），
        # 超限就拒收并清掉这个 cmd 攒的行，绝不锁定成名单命令号。
        cap = self._roster_cap()
        if len(users) > cap + 10:
            self.member_pool.pop(cmd, None)
            self.member_pool_ts.pop(cmd, None)
            self.team_user_stat["tryFrameOverflowDrop"] = (
                self.team_user_stat.get("tryFrameOverflowDrop", 0) + len(users))
            return []
        self.team_user_cmd = cmd
        self.team_user_stat["detectedCmd"] = cmd
        self.member_pool.pop(cmd, None)
        self.member_pool_ts.pop(cmd, None)
        self._bump("teamUser")
        return [self._team_user_msg(users)]

    def tick_flush(self) -> List[Dict[str, Any]]:
        """定时器调用：把「攒着还没上报」的成员名单补报一次。

        名单是分帧下发的，客户端为了少写库会攒一批再报。用户滚完成员列表就
        不再动，不会再有新帧进来触发上报 —— 必须靠这个定时兜底，
        否则最后那批人永远传不上去。
        """
        if self._detail_pending and time.time() - self._detail_last_report >= 3.0:
            return self._flush_detail_report()
        return []

    def _flush_stale_pool(self) -> List[Dict[str, Any]]:
        """名单池超过 20 秒没有新行 → 把已攒的人报上去（哪怕不足 12 人）。

        没有这一步的话，成员只有 5~11 人的小盟会一直攒不满 12，
        结果就是「一条都传不上去」，等于没修。
        """
        now = time.time()
        stale = [cmd for cmd, ts in self.member_pool_ts.items() if now - ts > 20]
        messages: List[Dict[str, Any]] = []
        # cmd 220 的名单是「攒一批再报」的。如果数据端停止滚动成员列表，
        # 最后那批不足 12 人的成员会一直挂在内存里没上报 —— 这里补一次。
        messages.extend(self.tick_flush())
        if not stale:
            return messages
        for cmd in stale:
            rows = self.member_pool.pop(cmd, None) or []
            self.member_pool_ts.pop(cmd, None)
            if len(rows) < 5:
                continue
            users = self._collect_members(rows, cmd)
            if len(users) < 5:
                continue
            self.team_user_cmd = cmd
            self.team_user_stat["detectedCmd"] = cmd
            self._bump("teamUser")
            messages.append(self._team_user_msg(users))
        return messages

    def _row_has_name(self, row: Any) -> bool:
        """这一行能不能看出人名（用于跨帧累积时过滤掉无关行）。"""
        try:
            if isinstance(row, dict):
                if self._pick_named(row, self.MEMBER_NAME_KEYS) is not None:
                    return True
                fields, _ = self._unwrap_fields(row)
            elif isinstance(row, list):
                fields = row
            else:
                return False
            if not fields:
                return False
            for v in fields[:12]:
                if self._is_name_like(v):
                    return True
        except Exception:
            return False
        return False

    def team_user_summary(self) -> Dict[str, Any]:
        """给数据端界面用：成员名单到底有没有收到、最后一条是什么时候。"""
        return dict(self.team_user_stat)

    # -- cmd 92 战报 ---------------------------------------------------------

    def handle_detail_rows(self, rows: Any) -> List[Dict[str, Any]]:
        """跨帧字节流里拼出来的战报详情行数组，口径和 cmd 92 完全一致。

        同一条战报会被服务器反复推（实测一块孤儿字节里就有 7 页）。以前完全不
        去重（老版永久去重会把后续重推全丢掉，表现是「前面库涨、后面一个都不
        入库」），代价是每条重推都要全量解析+序列化+落盘+排队 —— 手机端用户
        反馈「战报抓多软件就开始卡」的主要负载就在这里。

        【2026-11-28】改成**会话级 LRU 去重**（上限 2 万条，重启即清零）：
        同一 battleId 本会话只解析/上报一遍，之后的重推直接丢弃。与永久去重
        的关键区别：有界 + 重启清零，就算某条战报第一次推来时是残缺页，
        重启数据端后再开战报页还能补全；battleId<=0 的行不判重照旧放行。
        后端仍按 battle_id 去重，双保险。
        """
        if not isinstance(rows, list):
            return []
        fresh: List[Any] = []
        for row in rows:
            if not isinstance(row, list) or not row or not isinstance(row[0], dict):
                continue
            detail = row[0]
            bid = detail.get("battle_id")
            if bid is None:
                bid = detail.get("battleId")
            bid = to_int(bid, 0) if bid is not None else 0
            if bid > 0:
                if bid in self._detail_seen:
                    # 已在本会话解析过：跳过，不再全量解析/落盘/排队
                    self._detail_seen.pop(bid)          # move_to_end：刚见过的放队尾
                    self._detail_seen[bid] = True
                    self._detail_dedup_hit += 1
                    self._bump("detailDedupSkip")
                    continue
                self._detail_seen[bid] = True
                while len(self._detail_seen) > self._detail_seen_max:
                    # LRU 淘汰最旧的（dict 保序：最旧在最前）
                    oldest = next(iter(self._detail_seen))
                    self._detail_seen.pop(oldest, None)
            fresh.append(row)
        if not fresh:
            return []
        self._bump("detailStreamRows")
        return self._absorb_rows(fresh)

    # ---- 地图归属（cmd 261 / 262）与郡内势力（cmd 725） ------------------

    def _handle_map_layers(self, frame: Any) -> List[Dict[str, Any]]:
        """cmd 261/262 -> 每格一条「坐标归属」。

        这两条是**同一张地图的属性分层**，每帧是若干层字典，键为 wid：

          261 层0  [同盟编号, 同盟名, 0, 0]                     ← 这块地属于哪个盟
          261 层3  [同盟编号, 同盟名, 0, 0, 角色ID, 角色名, 0, ""] ← 还带占领者
          262 层0  [同盟编号, 同盟名, 0, 0, 0, ""]
          262 层2  整数（地块状态码，实测 2）
          262 层3  [占领者名, 码]

        同一个 wid 在 261层0 与 262层0 的值一致（335 格交集里 329 格相同），
        所以按 wid 聚合成一条，缺的字段留空，前端拿到的就是「坐标 -> 敌/我/中立」。

        ⚠️ 只推「有归属或刚变的格」，不是整张 1500×1500 地图 —— 查不到就当作未知，
        不要反过来当成中立。
        """
        j = frame.json()
        if not isinstance(j, list):
            return []
        rows: Dict[int, Dict[str, Any]] = {}

        def slot(wid: int) -> Dict[str, Any]:
            row = rows.get(wid)
            if row is None:
                row = {
                    "wid": wid, "x": wid // 10000, "y": wid % 10000,
                    "allyNo": None, "allyName": None,
                    "ownerId": None, "ownerName": None, "cellStatus": None,
                }
                rows[wid] = row
            return row

        for block in j:
            if not isinstance(block, dict):
                continue
            for key, val in block.items():
                try:
                    wid = int(key)
                except (TypeError, ValueError):
                    continue
                if wid <= 0:
                    continue
                if isinstance(val, bool):
                    continue
                if isinstance(val, int):
                    slot(wid)["cellStatus"] = val
                elif isinstance(val, list) and val:
                    # 有同盟名的一档：[编号, "同盟名", …]（长度 4~6）或带占领者（长度 8）
                    if (len(val) >= 4 and isinstance(val[0], int)
                            and isinstance(val[1], str) and val[1]):
                        row = slot(wid)
                        row["allyNo"] = val[0]
                        row["allyName"] = val[1]
                        if len(val) >= 6 and isinstance(val[4], int) and val[4] > 0:
                            row["ownerId"] = val[4]
                        if len(val) >= 6 and isinstance(val[5], str) and val[5]:
                            row["ownerName"] = val[5]
                    # 只有占领者的一档：["玩家名", 码]
                    elif (len(val) == 2 and isinstance(val[0], str) and val[0]
                            and isinstance(val[1], int)):
                        row = slot(wid)
                        row["ownerName"] = val[0]
                        row["cellStatus"] = val[1]

        out: List[Dict[str, Any]] = []
        items = list(rows.values())
        # 单帧 1900 格一起发会有 130KB+，按 500 条切包，后端逐包 upsert
        for i in range(0, len(items), 500):
            out.append({"type": "mapCell", "data": items[i:i + 500]})
        if out:
            self._bump("mapCell")
        return out

    def _handle_region_force(self, frame: Any) -> List[Dict[str, Any]]:
        """cmd 725 -> 郡内势力分布（哪个郡里出现了哪些势力/玩家）。

        结构：[郡ID(0=全量), 同盟块…, [], {}]，同盟块每 6 个元素一组：
              [同盟编号, 同盟名, 0, 0, [[郡ID, 州ID, "势力A,势力B", ""], …]]
        所以一帧里可能同时带多个盟、多个郡；平铺成 (郡, 盟) 一条。
        """
        j = frame.json()
        if not isinstance(j, list) or len(j) < 2:
            return []
        head_region = j[0] if isinstance(j[0], int) else 0
        blocks = j[1] if isinstance(j[1], list) else []
        rows: List[Dict[str, Any]] = []
        i = 0
        while i + 4 < len(blocks):
            ally_no, ally_name = blocks[i], blocks[i + 1]
            subs = blocks[i + 4]
            i += 6
            if not isinstance(ally_no, int) or not isinstance(ally_name, str):
                continue
            if not isinstance(subs, list):
                continue
            for sub in subs:
                if not isinstance(sub, list) or len(sub) < 3:
                    continue
                region = sub[0] if isinstance(sub[0], int) else head_region
                state = sub[1] if isinstance(sub[1], int) else None
                names = sub[2] if isinstance(sub[2], str) else ""
                rows.append({
                    "regionId": region,
                    "stateId": state,
                    "allyNo": ally_no,
                    "allyName": ally_name,
                    "forces": [n for n in names.split(",") if n],
                })
        if not rows:
            return []
        out = [{"type": "regionForce", "data": rows[i:i + 500]} for i in range(0, len(rows), 500)]
        self._bump("regionForce")
        return out

    def _handle_city_info(self, frame: Any) -> List[Dict[str, Any]]:
        """cmd 135 -> 城池/关隘/要塞/码头归属 + 太守。

        现场实测（2026-11-22 抓到 5 块 82 行，字段数全为 9）：
            ["富平", 3, 2, 7330435, 4, 13370, "龙渊丨路明非", "101600,10160001", 0]
             ↑名    ↑类型 ↑州 ↑wid    ↑等级 ↑太守ID   ↑太守名       ↑同盟编号,分盟 ↑标志

        🔴 第 6/7 字段是**太守**（该城管辖者），不是「占领该格的玩家」——
        用户 2026-11-22 明确纠正：成都 Lv.8 的「龙渊丨归」是成都太守。
        城池的归属看第 8 字段的同盟编号，太守只是这个盟安在这座城的负责人。

        类型码：2=州府（成都）；3=郡城；4=关隘/要塞/码头。
        这批数据比 261/262 有用 —— 261/262 只给「坐标属于哪个盟」，
        这里直接给「叫什么名字、几级、太守是谁、属于哪个盟」。

        ⚠️ 只推「有归属或刚变过」的城，82 行里只有 11 行有太守。
        没推到的城不能当成「无主」，也不能当成「没太守」。
        """
        j = frame.json()
        if not isinstance(j, list):
            return []
        rows: List[Dict[str, Any]] = []
        for block in j:
            if not isinstance(block, list):
                continue
            for r in block:
                if not isinstance(r, list) or len(r) < 9:
                    continue
                name, kind, state, wid = r[0], r[1], r[2], r[3]
                if not isinstance(wid, int) or wid <= 0:
                    continue
                if not isinstance(name, str) or not name:
                    continue
                pair = r[7] if isinstance(r[7], str) else ""
                ally_no = None
                if pair:
                    try:
                        ally_no = int(pair.split(",")[0])
                    except (TypeError, ValueError):
                        ally_no = None
                rows.append({
                    "wid": wid,
                    "x": wid // 10000,
                    "y": wid % 10000,
                    "name": name,
                    "kind": kind if isinstance(kind, int) else None,
                    "stateId": state if isinstance(state, int) else None,
                    "level": r[4] if isinstance(r[4], int) else None,
                    "governorId": r[5] if isinstance(r[5], int) and r[5] > 0 else None,
                    "governorName": r[6] if isinstance(r[6], str) and r[6] else None,
                    "allyNo": ally_no,
                })
        if not rows:
            return []
        self._bump("cityInfo")
        return [{"type": "cityInfo", "data": rows[i:i + 500]}
                for i in range(0, len(rows), 500)]

    def _handle_fort(self, frame: Any) -> List[Dict[str, Any]]:
        """cmd 4155 -> 自己的要塞/营垒。

        现场实测：一帧一条，
            [5100151, 14106, "武都要塞", 200, 200, 1, "漢丨刀哥", [], []]
             ↑wid    ↑玩家ID ↑名称      ↑耐久 ↑上限 ↑类型 ↑玩家名

        这条路只推**自己**的（第一帧 16 条全是同一玩家的），
        所以它的用途是给自家据点补名字 —— 5028 里的据点只下发编号、没有名字。
        """
        j = frame.json()
        items = j if isinstance(j, list) else [j]
        # 有的帧是「一条」而不是「一批」，用第一项是不是 int 来判断
        if items and isinstance(items[0], int):
            items = [items]
        rows: List[Dict[str, Any]] = []
        for r in items:
            if not isinstance(r, list) or len(r) < 3:
                continue
            wid = r[0]
            if not isinstance(wid, int) or wid <= 0:
                continue
            rows.append({
                "wid": wid,
                "x": wid // 10000,
                "y": wid % 10000,
                "name": r[2] if isinstance(r[2], str) else "",
                "ownerId": r[1] if isinstance(r[1], int) and r[1] > 0 else None,
                "ownerName": r[6] if len(r) > 6 and isinstance(r[6], str) and r[6] else None,
                "hp": r[3] if isinstance(r[3], int) else None,
                "hpMax": r[4] if len(r) > 4 and isinstance(r[4], int) else None,
                "kind": r[5] if len(r) > 5 and isinstance(r[5], int) else None,
            })
        if not rows:
            return []
        self._bump("fort")
        return [{"type": "fort", "data": rows}]

    def _report_rows(self, rows: Any) -> List[Any]:
        """个人战报（cmd 10）先归一成「行数组」，再过一道形制闸。

        现场实测（2026-11-22 抓到 10 帧，形态完全一致）：
            [45147, [ {战报详情}, … ×8 ], 214]
        顶层三个元素 = 常量 / 详情对象数组 / 总封数；每帧一页 8 封，
        详情对象直接是 dict，**没有**外层行数组。个人战报一共 214 封，
        翻一页推一帧，所以帧数会随翻页累加。

        而 cmd 92 的行是「[详情对象, …]」，两种形态都得认，否则整帧被丢。

        形制闸本身不能省：_to_vo 不挑字段，脏对象会变成 battleId=0 的空战报
        推到后端。判据同 stzb-warroom 的 battle_reports()：battle_id 必须有，
        attack_name / defend_name 至少有一个。
        """
        if not isinstance(rows, list) or not rows:
            return []

        # 形态 A：cmd 10 —— [常量, [详情…], 总封数]
        # 判据要收紧：cmd 92 的行本身就是「[详情, 0, 时间, 1, 1]」，
        # 只看 rows[1][0] 是 dict 会把整页行数组误判成详情数组。
        # 现场帧三个元素依次是 int / 全是 dict 的数组 / int，按这个形状认最稳。
        if (len(rows) == 3 and not isinstance(rows[0], (list, dict))
                and not isinstance(rows[2], (list, dict))
                and isinstance(rows[1], list) and rows[1]
                and all(isinstance(x, dict) for x in rows[1])):
            items = [[row] for row in rows[1] if isinstance(row, dict)]
        # 形态 B：整帧就是详情对象数组
        elif isinstance(rows[0], dict):
            items = [[row] for row in rows if isinstance(row, dict)]
        # 形态 C：cmd 92 —— 行数组，每行 [详情, …]
        else:
            items = rows

        kept: List[Any] = []
        for row in items:
            if not isinstance(row, list) or not row:
                continue
            detail = row[0]
            if not isinstance(detail, dict):
                continue
            if not (detail.get("battle_id") or detail.get("battleId")):
                continue
            if not (detail.get("attack_name") or detail.get("defend_name")):
                continue
            kept.append(row)
        if kept:
            self._bump("personalReportRows")
        return kept

    def _absorb_rows(self, rows: Any) -> List[Dict[str, Any]]:
        """战报详情行数组 -> 分桶 + 待推送消息；cmd 92 与跨帧详情流共用。"""
        if not isinstance(rows, list):
            return []
        touched_cities: List[str] = []
        touched_days: List[str] = []
        others: List[Dict[str, Any]] = []
        attendance: List[Dict[str, Any]] = []
        # 只在本「一次调用」内去重，避免同一数组里重复行重复上报；
        # 故意不做跨调用的永久去重（那才是「后面一个都不入库」的根因）。
        seen_in_call: set = set()

        for row in rows:
            if not isinstance(row, list) or not row:
                continue
            detail = row[0]
            if not isinstance(detail, dict):
                continue
            vo = self._to_vo(detail)
            if vo is None:
                continue

            wid = vo["widName"]
            is_city = bool(wid) and wid in CITIES
            vo["isCity"] = 1 if is_city else 0
            # 沙盘落格用得上坐标；战报目标名里带「(x,y)」时才取，其他来源口径没确认过就不猜
            spot = COORD_RE.search(wid or "")
            if spot:
                vo["x"] = int(spot.group(1))
                vo["y"] = int(spot.group(2))

            # 战场沙盘要看到全部交战，这里不按兵力/城池/首占筛掉，只做去重。
            # 去重键用 battleId（服务器给的真实战报编号）；没有编号才退回
            # 攻方+守方+秒级时间 —— 后者会误杀：集火时同一攻方在同一秒连打同一
            # 守方两三场很常见，一场一个 battleId，用时间键就会被并成一条，
            # 表现就是「战报页 15 封，入库只有 8~13」。
            # 「同盟战报」页的旧筛选口径已经搬到后端查询层（getBattleOtherPage），
            # isCity / isAi / firstOccupy 三个标记就是给它用的。
            # 等价于「所有战报全部入库，只按 battle_id 去重」——永久去重已移除。
            battle_id = vo.get("battleId")
            other_key = ("id", battle_id) if battle_id else (
                "t", vo["attackName"], vo["defendName"], vo["timeStr"])
            if other_key not in seen_in_call:
                seen_in_call.add(other_key)
                others.append(vo)
                self._blog_record(vo)

            # 攻城考勤按“城池战报”逐条记账；详细战报和考勤同时上报，不再互斥
            if is_city:
                event = self._attendance_event(vo)
                if event is not None:
                    attendance.append(event)

            # 攻城战报：目标是正式城池
            if is_city:
                bucket = self.city_reports.setdefault(wid, {})
                if vo["battleId"] not in bucket:
                    bucket[vo["battleId"]] = vo
                if wid not in touched_cities:
                    touched_cities.append(wid)

            # AI 战报汇总页维持旧口径：双方兵力都 >= 500
            if vo["isAi"] == 1:
                if (vo["defendHp"] is not None and vo["defendHp"] >= AI_HP_THRESHOLD
                        and vo["attackHp"] is not None and vo["attackHp"] >= AI_HP_THRESHOLD):
                    day = vo["timeNyr"]
                    if day:
                        bucket = self.ai_reports.setdefault(day, {})
                        if vo["battleId"] not in bucket:
                            bucket[vo["battleId"]] = vo
                        if day not in touched_days:
                            touched_days.append(day)

        messages: List[Dict[str, Any]] = []
        for city in touched_cities:
            rows_out = self.build_city_rows(city)
            if rows_out:
                msg = {"type": "battleReport", "cityName": city,
                       "data": self._strip_detail(rows_out)}
                msg.update(self._union_claim())   # 战报归属声明（2026-11-28）
                messages.append(msg)
                self._bump("battleReport")
        for day in touched_days:
            rows_out = self.build_ai_rows(day)
            if rows_out:
                msg = {"type": "battleReportAI", "tab": day,
                       "data": self._strip_detail(rows_out)}
                # 【2026-11-28 战报归属】战报也声明「这次抓的是哪个游戏同盟」，
                # 服务端拿它与登录账号的绑定盟硬比对，换角色抓别盟会被整批拒收。
                msg.update(self._union_claim())
                messages.append(msg)
                self._bump("battleReportAI")
        if others:
            msg = {"type": "battleReportOther", "data": self._strip_detail(others)}
            msg.update(self._union_claim())
            messages.append(msg)
            self._bump("battleReportOther")
        if attendance:
            messages.append({"type": "attendance", "data": attendance})
            self._bump("attendance")
        return messages

    def _strip_detail(self, rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """保留完整战报（含武将/战法明细）。

        以前关闭详细战报会在这里摘掉 attackHeroInfo / defendHeroInfo，
        现在详细战报恒定开启，函数保留成直通，避免调用点到处改。
        """
        return rows

    def _attendance_event(self, vo: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """城池战报 -> 一条攻城考勤记录（按 battleId 去重）。"""
        battle_id = vo.get("battleId")
        if not battle_id or battle_id in self.seen_attendance:
            return None
        name = vo.get("attackName")
        if not name:
            return None
        wid = vo.get("widName") or ""
        defend_name = vo.get("defendName") or ""
        result = to_int(vo.get("result"), -1)
        win = result in WIN_RESULTS

        if any(k in defend_name for k in DEMOLISH_KEYWORDS):
            kind = "demolish"
        elif any(k in defend_name for k in GARRISON_KEYWORDS):
            kind = "main"
        else:
            # 没有守军/精兵标记时退回旧版口径：守军兵力 >= 13000 记主力
            kind = "main" if to_int(vo.get("defendHp")) >= GJ_HP_THRESHOLD else "demolish"

        # 灭敌 = 守方武将损兵之和；没有武将明细时用守军总兵力兜底
        kills = 0
        for hero in vo.get("defendHeroInfo") or []:
            kills += max(0, to_int(hero.get("fullSoldier")) - to_int(hero.get("curSoldier")))
        if not kills and kind == "main":
            kills = max(0, to_int(vo.get("defendHp")))

        coord_match = COORD_RE.search(wid)
        coord = "%s,%s" % coord_match.groups() if coord_match else ""
        user = self.team_users.get(name) or {}
        event = {
            "battleId": battle_id,
            "attackName": name,
            "groupName": user.get("groupName") or DEFAULT_GROUP,
            "defendName": defend_name,
            "kind": kind,
            "win": win,
            "kills": kills,
            "result": result,
            "resultStr": vo.get("resultStr"),
            "place": wid,
            "coord": coord,
            "timeStr": vo.get("timeStr"),
        }
        self.seen_attendance.add(battle_id)
        return event

    def _to_vo(self, detail: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """战报详情 -> 旧版 NiceBattleReportVo 的等价结构。"""
        battle_id = detail.get("battle_id")
        if battle_id is None:
            battle_id = detail.get("battleId")
        time_value = detail.get("time")
        time_str = format_time(time_value)
        time_nyr = format_day(time_value)
        result = detail.get("result")
        result_value = to_int(result, -1) if result is not None else -1
        vo = {
            "battleId": to_int(battle_id),
            "attackName": detail.get("attack_name"),
            "attackHp": detail.get("attack_hp"),
            "attackUnionName": detail.get("attack_union_name"),
            "defendName": detail.get("defend_name"),
            "defendHp": detail.get("defend_hp"),
            "defendUnionName": detail.get("defend_union_name"),
            "firstOccupy": to_int(detail.get("first_occupy_lvn_land"), 0),
            "isAi": to_int(detail.get("is_ai"), 0),
            "isNpc": to_int(detail.get("npc"), 0),
            "time": time_value,
            "timeNyr": time_nyr,
            "timeStr": time_str,
            "widName": detail.get("wid_name"),
            "result": result_value,
            "resultStr": RESULT_DESC.get(result_value),
        }
        # 武将明细（武将、战法、宝物、进阶），口径同旧版
        vo.update(parse_battle(detail))
        return vo

    def build_city_rows(self, city: str) -> List[Dict[str, Any]]:
        """攻城战报行：gjNum 攻城次数 / cqNum 拆迁次数 / sumNum 之和。"""
        reports = self.city_reports.get(city, {})
        counts: Dict[Tuple[Any, bool], int] = {}
        for vo in reports.values():
            defend_hp = to_int(vo["defendHp"])
            key = (vo["attackName"], defend_hp >= GJ_HP_THRESHOLD)
            counts[key] = counts.get(key, 0) + 1

        rows: List[Dict[str, Any]] = []
        for name, user in self.team_users.items():
            gj = counts.get((name, True), 0)
            cq = counts.get((name, False), 0)
            group = (user.get("groupName") or "").strip() or DEFAULT_GROUP
            rows.append({
                "attackName": name,
                "slz": to_int(user.get("power")),
                "groupName": group,
                "gjNum": gj,
                "cqNum": cq,
                "sumNum": cq + gj,
            })
        rows.sort(key=lambda r: (r["groupName"], -r["sumNum"]))
        return rows

    def build_ai_rows(self, day: str) -> List[Dict[str, Any]]:
        """AI 战报行：sumNum 参战总数 / jgNum 攻击次数 / gsNum 防御次数。"""
        reports = self.ai_reports.get(day, {})
        union_counts: Dict[Tuple[Any, Any], int] = {}
        attack_counts: Dict[Any, int] = {}
        defend_counts: Dict[Any, int] = {}
        for vo in reports.values():
            attack_name = vo["attackName"] or NO_NAME
            attack_union = vo["attackUnionName"] or NO_UNION
            union_counts[(attack_name, attack_union)] = union_counts.get((attack_name, attack_union), 0) + 1
            attack_counts[attack_name] = attack_counts.get(attack_name, 0) + 1
            defend_name = vo["defendName"] or NO_NAME
            defend_union = vo["defendUnionName"] or NO_UNION
            union_counts[(defend_name, defend_union)] = union_counts.get((defend_name, defend_union), 0) + 1
            defend_counts[defend_name] = defend_counts.get(defend_name, 0) + 1

        rows: List[Dict[str, Any]] = []
        for (name, union), total in union_counts.items():
            user = self.team_users.get(name)
            if user is None:
                group = UNDEFINED_GROUP
            else:
                group = user.get("groupName") or DEFAULT_GROUP
            rows.append({
                "name": name,
                "unionName": union,
                "groupName": group,
                "sumNum": total,
                "jgNum": attack_counts.get(name, 0),
                "gsNum": defend_counts.get(name, 0),
            })
        rows.sort(key=lambda r: -r["sumNum"])
        return rows

    # -- cmd 3686 玩家信息 ---------------------------------------------------

    def _handle_player(self, frame: Any) -> List[Dict[str, Any]]:
        payload = frame.json()
        if payload is None:
            self._player_skip("nojson", frame)
            return []
        if not isinstance(payload, list) or len(payload) < 2:
            self._player_skip("shape", frame)
            return []
        info = payload[1]
        if isinstance(info, str):
            try:
                info = json.loads(info)
            except (TypeError, ValueError):
                info = None
        if not isinstance(info, dict):
            self._player_skip("shape", frame)
            return []
        personal = info.get("personal") or []
        history = info.get("history") or []
        union = info.get("union") or []
        server = info.get("server") or []
        city = info.get("city_card") or []
        log = info.get("log") or {}
        # 个别版式给的是对象版 personalDTO，位置下标取不到，只能照顾主城/分城两项
        p_dto = personal if isinstance(personal, dict) else {}

        role_name = log.get("role_name") or list_at(personal, P_NAME) or p_dto.get("role_name")
        name = role_id = None
        if isinstance(role_name, str) and role_name:
            if "#" in role_name:
                name, role_id = role_name.split("#", 1)
            else:
                name = role_name
        if not name:
            self._player_skip("noname", frame)
            return []
        role_id = (role_id or "").strip() or str(p_dto.get("roleId") or "").strip() or None
        if not role_id:
            # 名字里没有 #时用包里的内部编号当键，否则同一个人会被并到别的行上
            internal = list_at(personal, 3)
            role_id = str(internal) if internal else str(log.get("role_id") or "") or None

        ip, region = parse_city_card(list_at(city, C_IP))
        gender_code = to_int(list_at(city, C_GENDER), 0)
        month = to_int(list_at(city, C_BIRTH_MONTH), 0)
        day = to_int(list_at(city, C_BIRTH_DAY), 0)
        birthday = "%d月%d日" % (month, day) if month and day else None

        office_id = to_int(list_at(union, U_OFFICE), 0) or 0
        office = OFFICE_NAMES.get(office_id)

        team = list_at(history, H_MAX_KILL_TEAM)
        if isinstance(team, list) and team:
            team_kills = to_int(list_at(team, 0))
            team_name = list_at(team, 1)
            max_kill_team = "%d（%s）" % (team_kills, team_name) if team_name else str(team_kills)
        else:
            max_kill_team = str(team) if team is not None else None

        # 风尚值 / 人气值在协议里是 "id,值;id,值;" 的分号串，相加得到界面数字
        fashion = sum_pairs(info.get("fashion"))
        if fashion is None:
            fashion = number_or_none(list_at(personal, 26))
        popularity = sum_pairs(info.get("populartiy"))
        if popularity is None:
            popularity = number_or_none(list_at(personal, 27))

        raw_json = getattr(frame, "text", None)
        if not raw_json:
            try:
                raw_json = json.dumps(payload, ensure_ascii=False)
            except (TypeError, ValueError):
                raw_json = None

        # 分城：新版在 personal[33]（[名称, 配置串] 的列表），老版式直接给字符串
        fen_rows = list_at(personal, 33)
        fen_names = [str(r[0]) for r in fen_rows
                     if isinstance(r, (list, tuple)) and r and r[0]] if isinstance(fen_rows, list) else []
        fen_name = "、".join(fen_names) or p_dto.get("fenChengInfo") or None

        data = {
            "roleName": name,
            "roleId": role_id or list_at(personal, P_ROLE_ID),
            "serviceId": str(list_at(server, 2) or log.get("server") or "") or None,
            "serverName": str(list_at(server, 0) or "") or None,
            "allianceName": str(list_at(union, U_ALLIANCE) or "") or None,
            "unionName": str(list_at(union, U_ALLIANCE) or "") or None,
            "groupName": str(list_at(union, U_GROUP) or "") or None,
            "office": office,
            "officeId": office_id or None,
            "ip": ip,
            "location": region.replace(",", " ") if region else None,
            "indexXy": parse_main_city(list_at(personal, P_MAIN_CITY)) or p_dto.get("zhuchengIndex") or None,
            "fenName": fen_name,
            "birthday": birthday,
            "gender": GENDER_NAMES.get(gender_code),
            "school": list_at(personal, P_SCHOOL) or p_dto.get("school") or None,
            "family": list_at(personal, P_FAMILY) or None,
            "intro": list_at(personal, P_INTRO) or None,
            "likes": number_or_none(list_at(personal, P_LIKES)),
            "power": number_or_none(list_at(personal, P_POWER)),
            "fashion": fashion,
            "popularity": popularity,
            "loginDays": number_or_none(list_at(history, H_LOGIN_DAYS)),
            "maxSeasonKill": number_or_none(list_at(history, H_MAX_KILL)),
            "maxWu": number_or_none(list_at(history, H_MAX_WU)),
            "maxPower": number_or_none(list_at(history, H_MAX_POWER)),
            "seasonCount": number_or_none(list_at(history, H_SEASON_COUNT)),
            "maxSiege": number_or_none(list_at(history, H_MAX_SIEGE)),
            "maxKillTeam": max_kill_team,
            "maxDemolish": number_or_none(list_at(history, H_MAX_DEMOLISH)),
            "scenicCount": number_or_none(list_at(history, H_SCENIC)),
            "achievementCount": number_or_none(list_at(history, H_ACHIEVEMENT)),
            "rawJson": raw_json,
        }
        self._bump("player")
        self.player_stat["ok"] = self.player_stat.get("ok", 0) + 1
        # 【2026-11-29】记下设备所在区服（主公簿里最准），供 claim / cmd100 上报携带
        try:
            if data.get("serviceId"):
                self.last_service_id = str(data.get("serviceId"))
            if data.get("serverName"):
                self.last_server_name = str(data.get("serverName"))
        except Exception:
            pass
        self.last_player = {
            "ok": True, "name": name, "roleId": data["roleId"],
            "alliance": data["unionName"] or "", "group": data["groupName"] or "",
            "office": data["office"] or "", "power": data["power"],
            "at": time.strftime("%H:%M:%S"),
        }
        # 【2026-11-28】个人主页也声明「这次是在哪个游戏同盟里抓到的」。
        # 以前服务端无条件把它记到登录账号名下：数据端被拿到别家盟里用过一次，
        # 绑定弹窗就会显示一个陌生盟的角色（用户反馈「能读到别人抓的个人主页」）。
        msg = {"type": "player", "data": data}
        msg.update(self._union_claim())
        return [msg]

    # -- cmd 700 排行榜 -------------------------------------------------------

    def _handle_leaderboard(self, frame: Any) -> List[Dict[str, Any]]:
        payload = frame.json()
        if not isinstance(payload, list) or len(payload) < 5:
            return []
        rows = payload[4]
        if not isinstance(rows, list):
            return []
        out: List[Dict[str, Any]] = []
        for row in rows:
            if not isinstance(row, list) or len(row) < 2:
                continue
            player = row[1]
            if not isinstance(player, dict):
                continue
            region = to_int(player.get("region"), 0)
            name = player.get("name")
            # 旧版口径：名次是 0 基的，排位 <= 0 时统一给 1000
            number = to_int(row[0], 0) + 1
            if number <= 0:
                number = 1000
            member = self.team_users.get(name)
            group = (member or {}).get("groupName") or NOT_ALLIANCE
            out.append({
                "number": number,
                "regionName": REGIONS.get(region) or UNKNOWN_REGION,
                "groupName": group,
                "name": name,
                "power": to_int(player.get("power")),
                "category": "all",
            })
        if not out:
            return []
        self._bump("leaderboard")
        return [{"type": "leaderboard", "data": out}]

    # -- cmd 724 阵营聊天（叫阵） ---------------------------------------------

    def _handle_battle_call(self, frame: Any) -> List[Dict[str, Any]]:
        """阵营聊天记录。字段位置来自 stzbHelper 的 parseBattleCallData。"""
        payload = frame.json()
        if not isinstance(payload, list):
            return []
        out: List[Dict[str, Any]] = []
        for entry in payload:
            if not isinstance(entry, list) or len(entry) < 2:
                continue
            fields = entry[1]
            if not isinstance(fields, list):
                continue
            content = fields[4] if len(fields) > 4 else None
            if not isinstance(content, str) or not content.strip():
                continue
            out.append({
                "roleId": fields[44] if len(fields) > 44 else None,
                "battleId": str(entry[0]) if entry[0] is not None else None,
                "allianceName": fields[7] if len(fields) > 7 else None,
                "accountFullId": fields[43] if len(fields) > 43 else None,
                "content": content,
                "timeStr": format_time(fields[5]) if len(fields) > 5 else None,
            })
        if not out:
            return []
        self._bump("battleChallenge")
        return [{"type": "battleChallenge", "data": out}]

    # -- cmd 3653 拍卖行宝物 --------------------------------------------------

    def _handle_baowu(self, frame: Any) -> List[Dict[str, Any]]:
        """拍卖行在售宝物。

        帧结构照抄旧版 DataParseUtil.parseToRootVO：
        payload = [code, [count, [ 宝物行, ... ]]]
        宝物行下标：0 id 1 宝物编号 2 阶段 3 上架时间 4 价格 5 唯一id
                    6 policyId 7 未知 8 extInfo(JSON 字符串) 9 序列号
                    10 未知 11 空串 12 关注数 13 属性编号
        """
        payload = frame.json()
        if not isinstance(payload, list) or len(payload) < 2:
            return []
        block = payload[1]
        if not isinstance(block, list) or len(block) < 2:
            return []
        rows = block[1]
        if not isinstance(rows, list):
            return []

        touched: Dict[str, List[Dict[str, Any]]] = {}
        for row in rows:
            if not isinstance(row, list) or len(row) < 14:
                continue
            feature_id = to_int(row[13], -1)
            if feature_id <= 0:
                continue
            # extInfo 里带着同一个属性编号，对不上说明这一行不是拍卖行在售记录
            ext_info = load_frame_json(row[8]) if isinstance(row[8], str) else row[8]
            if not isinstance(ext_info, dict):
                continue
            ext_feature = ext_info.get("featureId", ext_info.get("feature_id"))
            if ext_feature is None or to_int(ext_feature, -1) != feature_id:
                continue

            gear_id = to_int(row[1], -1)
            money = to_int(row[4], 0)
            create_time = to_int(row[3], 0)
            if gear_id <= 0 or not create_time:
                continue

            key = "%d_%d" % (gear_id, feature_id)
            cached = self.baowu_cache.get(key)
            if cached is not None and to_int(cached.get("price"), 0) > money:
                continue

            followers = to_int(row[12], 0)
            attr_type = feature_id // 100
            attr_levels = ATTR_TEXT.get(attr_type)
            attr = attr_levels[feature_id % 100] if attr_levels else None
            item = {
                "tab": baowu_tab(followers),
                "name": TREASURES.get(gear_id),
                "code": gear_id,
                "codeCode": feature_id,
                "attr": attr,
                "gongShi": bool(create_time + 86400 > int(time.time())),
                "price": money,
                "followers": followers,
                "timeStr": format_time(create_time),
            }
            self.baowu_cache[key] = item
            touched.setdefault(item["tab"], []).append(item)

        if not touched:
            return []
        self._bump("baowu")
        return [{"type": "baowu", "tab": tab, "data": items} for tab, items in touched.items()]


def load_frame_json(text: Optional[str]) -> Any:
    """把帧文本解析成 JSON，失败返回 None。"""
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        return None
