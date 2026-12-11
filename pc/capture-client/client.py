"""
ALLIANCE OPS PCAP Client —— 本地数据端
======================================
连接 WebSocket 后端，上报从游戏抓到的数据。
数据获取原理：psutil 找活跃网卡 + scapy (Npcap) sniff。

用法：
    pip install -r requirements.txt
    python client.py                                    # 用 config.json 里的 ws_url
    python client.py --ws ws://192.168.1.24:3000         # 命令行临时覆盖
    set ALLIANCE_OPS_WS_URL=ws://1.2.3.4:3000 && python client.py   # 环境变量覆盖（Windows）
    export ALLIANCE_OPS_WS_URL=ws://1.2.3.4:3000 && python client.py  # 环境变量覆盖（Linux/Mac）

服务端地址优先级：命令行 --ws > 环境变量 ALLIANCE_OPS_WS_URL > config.json 的 ws_url。
地址可以只写 host:port（如 192.168.1.24:3000），会自动补成 ws://。

如果要抓真实游戏包，请安装 Npcap + scapy 并把 config.json 的 sample_mode 设为 false。
"""

from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import json
import os
import platform
import queue
import random
import re
import socket
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))

from game_mapper import GameMapper  # noqa: E402
import game_march  # noqa: E402
from game_proto import GAME_PORT, Frame, GameSniffer  # noqa: E402
from game_probe import ProbeCollector  # noqa: E402
# 模块级导入：FirstWorking 建连时要给它补 ?token=，
# 只在 run_client_async / replay_async 里局部 import 是接不上的（NameError）。
import auth_token  # noqa: E402

# ---------------------------------------------------------------------------
# 0. 日志工具
# ---------------------------------------------------------------------------

def _stream_encoding(stream: Any) -> str:
    """输出编码。

    控制台必须用 UTF-8：Windows 控制台内部本来就按 UTF-8 处理（PEP 528），
    改成 cp936 会让中文在控制台里变成乱码。重定向到文件时用系统 ANSI 代码页
    （中文 Windows 为 936），记事本直接打开就是正常中文。
    """
    env = os.environ.get('PYTHONIOENCODING')
    if env:
        return env.split(':')[0]
    if os.name != 'nt':
        return 'utf-8'
    if stream.isatty():
        return 'utf-8'
    try:
        '中'.encode('mbcs')
        return 'mbcs'
    except Exception:
        return 'utf-8'


for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding=_stream_encoding(_stream), errors='replace')
    except Exception:
        pass


def log(msg: Any) -> None:
    """带时间戳的 print。"""
    ts = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{ts}] {msg}", flush=True)


# ---------------------------------------------------------------------------
# 1. 配置
# ---------------------------------------------------------------------------

# 官方站点：默认连这里，装好登录就能用（想连自己部署的服务器再改 config.json）
PUBLIC_SITE = "ws://127.0.0.1:3000"

DEFAULT_CONFIG: Dict[str, Any] = {
    "ws_url": PUBLIC_SITE,
    "game_process_names": [
        "MuMuVMMHeadless.exe",
        "NemuPlayer.exe",
        "LeiDian.exe",
        "LDPlayer.exe",
    ],
    "capture_interface": "auto",
    "local_ports": [80, 443, 8080, 8081, 18080],
    "sample_mode": True,
    "heartbeat_interval": 30,
    "sample_data_file": "sample_payloads.json",
}


def ensure_config(path: Path) -> Dict[str, Any]:
    """加载配置；不存在则写入默认值并返回。"""
    if not path.exists():
        log(f"配置文件不存在，自动生成默认配置: {path}")
        path.write_text(
            json.dumps(DEFAULT_CONFIG, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return dict(DEFAULT_CONFIG)
    try:
        cfg = json.loads(path.read_text(encoding="utf-8"))
        # 补全缺失字段
        for k, v in DEFAULT_CONFIG.items():
            cfg.setdefault(k, v)
        return cfg
    except Exception as exc:
        log(f"配置文件损坏，使用默认值: {exc}")
        return dict(DEFAULT_CONFIG)


def _is_local_host(host: str) -> bool:
    h = (host or "").strip().lower()
    if h in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
        return True
    return bool(re.match(r"^\d{1,3}(\.\d{1,3}){3}$", h))


BROWSER_UA = {
    "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                   "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
}


def normalize_ws_url(url: str) -> str:
    """允许直接写 host:port，自动补全 ws:// 前缀。

    公网域名（不带端口）默认补 wss://：站点跑在 443 上，ws:// 打过去握手必失败。
    https://xxx 会自动转成 wss://，方便直接抄浏览器地址栏。
    """
    url = (url or "").strip().rstrip("/")
    if not url:
        return url
    if url.startswith("https://"):
        return "wss://" + url[len("https://"):]
    if url.startswith("http://"):
        return "ws://" + url[len("http://"):]
    if "://" in url:
        return url
    host = url.split("/")[0]
    if ":" in host and not host.startswith("["):
        return "ws://" + url
    if _is_local_host(host):
        return "ws://" + url
    return "wss://" + url


def _ws_header_kwarg() -> str:
    """探测当前 websockets 版本该用哪个请求头参数名。

    websockets 10~13 的 legacy connect 用 extra_headers，14+ 的新 asyncio 实现用
    additional_headers。legacy 版 Connect 有 **kwargs 兜底，传错名字不会立刻报错，
    而是把错名字一路传到 asyncio.create_connection 才炸：
    "create_connection() got an unexpected keyword argument 'additional_headers'"。
    所以必须用签名探测，不能 try/except 试错。
    """
    try:
        import inspect
        import websockets
        params = inspect.signature(websockets.connect).parameters
        if "additional_headers" in params:
            return "additional_headers"
        if "extra_headers" in params:
            return "extra_headers"
    except Exception:
        pass
    return "extra_headers"


def ws_connect(url: str, **kwargs):
    """建 WS 连接：带浏览器 UA（Cloudflare 会挡 Python 默认 UA，返回 403/1010），
    请求头参数名按当前 websockets 版本自动适配。"""
    # 局部导入：界面模式（client_app）不装 websockets 也要能起，
    # 但这里必须自己拿到——调用方的局部 import 对本函数无效。
    import websockets

    key = _ws_header_kwarg()
    return websockets.connect(url, **{key: dict(BROWSER_UA)}, **kwargs)


def ws_candidates(url: str) -> List[str]:
    """公网站点 wss / ws 两个都给：反代常只认其中一个，谁先握上用谁。"""
    u = normalize_ws_url(url)
    if "://" not in u:
        return [u]
    scheme, rest = u.split("://", 1)
    host = rest.split("/")[0].split(":")[0]
    if _is_local_host(host):
        return ["ws://" + rest]
    if scheme == "wss":
        return ["wss://" + rest, "ws://" + rest]
    return ["ws://" + rest, "wss://" + rest]


class FirstWorking:
    """依次试候选地址（wss / ws），第一个握上就用它。

    公网站点常只认其中一种，写死一个就会「明明能开网页却连不上」。
    used 记录真正连上的地址，外层可以把它写回配置，下次少试一次。
    """

    def __init__(self, url: str, **kwargs: Any) -> None:
        self.url = url
        self.kwargs = kwargs
        self.used = url
        self._cm: Any = None

    async def __aenter__(self) -> Any:
        errs: List[str] = []
        for cand in ws_candidates(self.url):
            cm = ws_connect(auth_token.ws_url_with_token(cand), **self.kwargs)
            try:
                ws = await cm.__aenter__()
                self.used = cand
                self._cm = cm
                if cand != self.url:
                    log(f"改用 {cand} 连上了（配置里写的 {self.url} 不通）")
                return ws
            except Exception as exc:
                errs.append("%s：%s" % (cand, str(exc)[:120]))
                try:
                    await cm.__aexit__(type(exc), exc, exc.__traceback__)
                except Exception:
                    pass
        raise RuntimeError("；".join(errs) or "没有可用地址")

    async def __aexit__(self, *args: Any) -> Any:
        if self._cm is not None:
            return await self._cm.__aexit__(*args)
        return False


def http_base(ws_url: str) -> str:
    """从 ws 地址推出站点 http(s) 基址，用于登录 / 健康检查。"""
    u = (ws_url or "").strip()
    if u.startswith("wss://"):
        return "https://" + u[len("wss://"):]
    if u.startswith("ws://"):
        return "http://" + u[len("ws://"):]
    return "http://" + u.lstrip("/")


def resolve_ws_url(cfg: Dict[str, Any], cli_ws: Optional[str] = None) -> tuple:
    """按优先级解析服务端地址：命令行 > 环境变量 > config.json。

    返回 (ws_url, 来源说明)。
    """
    if cli_ws and cli_ws.strip():
        return normalize_ws_url(cli_ws), "命令行 --ws"

    env_ws = os.environ.get("ALLIANCE_OPS_WS_URL", "").strip()
    if env_ws:
        return normalize_ws_url(env_ws), "环境变量 ALLIANCE_OPS_WS_URL"

    cfg_ws = (cfg.get("ws_url") or "").strip() or DEFAULT_CONFIG["ws_url"]
    return normalize_ws_url(cfg_ws), "config.json"


# ---------------------------------------------------------------------------
# 2. 示例数据生成
# ---------------------------------------------------------------------------

# 常用随机池
CHINESE_NAMES = [
    "关羽", "张飞", "刘备", "赵云", "诸葛亮", "曹操", "孙权", "周瑜",
    "司马懿", "马超", "黄忠", "魏延", "姜维", "吕布", "貂蝉", "董卓",
    "袁绍", "袁术", "陆逊", "吕蒙", "甘宁", "太史慈", "夏侯惇", "夏侯渊",
    "张辽", "徐晃", "许褚", "典韦", "张郃", "于禁", "乐进", "李典",
    "程普", "黄盖", "韩当", "周泰", "鲁肃", "张昭", "顾雍", "诸葛瑾",
    "庞统", "徐庶", "法正", "马谡", "魏延", "廖化", "王平", "张嶷",
    "高顺", "颜良", "文丑", "华雄", "庞德", "左慈", "华佗",
]

GROUP_NAMES = ["一组", "二组", "三组", "四组", "五组"]

HERO_SKILLS = [
    ("S2 桃园结义", 3), ("S3 挟主行令", 5), ("S1 舌战群儒", 4),
    ("S3 一夫当关", 3), ("S3 盛气凌敌", 5), ("S1 杯蛇鬼车", 4),
    ("S2 破阵摧坚", 3), ("S3 临机应变", 3), ("S3 风声鹤唳", 4),
    ("S1 四面楚歌", 3), ("S2 所向披靡", 5), ("S3 按兵不动", 3),
    ("S1 横扫千军", 4), ("S3 趁敌不备", 5), ("S2 诱敌深入", 3),
    ("S1 不辱使命", 4), ("S3 乘胜追击", 4), ("S2 声东击西", 3),
]

POS_NAMES = ["主将", "副将", "前锋", "中军", "大营"]

HERO_AVATARS = [
    "https://game.gtimg.cn/images/wlztj/share/hero/guanyu.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/zhangfei.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/liubei.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/zhaoyun.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/zhugeliang.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/caocao.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/sunquan.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/zhouyu.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/simayi.png",
    "https://game.gtimg.cn/images/wlztj/share/hero/machao.png",
]

ALLIANCE_NAMES = ["义子团", "群雄逐鹿", "虎豹骑", "江东猛虎", "蜀汉精英", "魏武之威"]

BAOWU_ATTRS = ["攻击+20", "防御+15", "谋略+18", "速度+12", "攻城+25", "兵力+100"]
BAOWU_NAMES = ["方天画戟", "青龙偃月刀", "丈八蛇矛", "倚天剑", "青釭剑", "的卢马", "赤兔马", "紫电", "爪黄飞电", "绝影", "玉屏风", "金缕衣", "诸葛弩", "羽扇"]
BAOWU_TABS = ["共犯", "奸雄"]


def _rand_name() -> str:
    return random.choice(CHINESE_NAMES)


def _rand_date_str(days_back: int = 30) -> str:
    d = dt.date.today() - dt.timedelta(days=random.randint(0, days_back))
    return d.isoformat()


def _rand_time_str() -> str:
    now = dt.datetime.now() - dt.timedelta(
        hours=random.randint(0, 72),
        minutes=random.randint(0, 59),
    )
    return now.strftime("%Y-%m-%d %H:%M")


def _make_hero() -> Dict[str, Any]:
    name = _rand_name()
    skill1, lv1 = random.choice(HERO_SKILLS)
    skill2, lv2 = random.choice(HERO_SKILLS)
    skill3, lv3 = random.choice(HERO_SKILLS)
    full = random.randint(8000, 30000)
    cur = full - random.randint(0, full)
    return {
        "name": name,
        "url": random.choice(HERO_AVATARS),
        "level": random.randint(30, 50),
        "a1": random.randint(0, 5),
        "a3": 1 if random.random() < 0.2 else 0,
        "posName": random.choice(POS_NAMES),
        "fullSoldier": full,
        "curSoldier": cur,
        "skill1Name": skill1,
        "skill1Lv": lv1,
        "skill2Name": skill2,
        "skill2Lv": lv2,
        "skill3Name": skill3,
        "skill3Lv": lv3,
        "gearName": random.choice(BAOWU_NAMES),
        "gearLevel": random.randint(0, 15),
        "attrName": random.choice(BAOWU_ATTRS),
    }


def build_player() -> Dict[str, Any]:
    return {
        "type": "player",
        "data": {
            "serviceId": "S3481-群雄逐鹿",
            "roleName": _rand_name(),
            "roleId": f"{random.randint(100000, 999999)}",
            "allianceName": random.choice(ALLIANCE_NAMES),
            "indexXy": f"({random.randint(0, 1000)},{random.randint(0, 1000)})",
        },
    }


def build_team_user_list(count: Optional[int] = None) -> List[Dict[str, Any]]:
    """生成 15~25 条 teamUser，snapDate 用今天。"""
    n = count if count is not None else random.randint(15, 25)
    today = dt.date.today().isoformat()
    out: List[Dict[str, Any]] = []
    for i in range(n):
        out.append({
            "type": "teamUser",
            "data": {
                "roleId": f"{random.randint(100000, 999999)}",
                "roleName": _rand_name(),
                "groupName": random.choice(GROUP_NAMES),
                "power": random.randint(5000, 25000),
                "wu": random.randint(200, 8000),
                "snapDate": today,
                "join_time": _rand_date_str(30),
            },
        })
    return out


def build_baowu_list(count: int = 10) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for _ in range(count):
        out.append({
            "type": "baowu",
            "data": {
                "tab": random.choice(BAOWU_TABS),
                "name": random.choice(BAOWU_NAMES),
                "attr": random.choice(BAOWU_ATTRS),
                "price": random.randint(500, 50000),
            },
        })
    return out


RESULT_MAP = {
    0: "失败",
    1: "胜利",
    2: "胜利-成功占领",
    3: "胜利-成功占领城池",
    4: "胜利-成功沦陷",
    5: "成功占领或解救",
    6: "平",
    7: "同归于尽",
    10: "胜利-成功剿灭",
    13: "平-立即撤退",
    18: "占领沃土",
}


def build_battle_report_other() -> Dict[str, Any]:
    """生成单条 battleReportOther。"""
    result = random.choice(list(RESULT_MAP.keys()))
    attack_hp = random.randint(10000, 50000)
    defend_hp = random.randint(10000, 50000)

    # 根据结果推断双方剩余（简单模拟）
    if result in (1, 2, 3, 4, 5, 10, 18):  # 进攻方赢
        attack_now = random.randint(int(attack_hp * 0.3), attack_hp)
        defend_now = random.randint(0, int(defend_hp * 0.3))
    elif result == 0:  # 失败
        attack_now = random.randint(0, int(attack_hp * 0.3))
        defend_now = random.randint(int(defend_hp * 0.3), defend_hp)
    else:  # 平
        attack_now = random.randint(int(attack_hp * 0.2), int(attack_hp * 0.7))
        defend_now = random.randint(int(defend_hp * 0.2), int(defend_hp * 0.7))

    attack_heros = [_make_hero() for _ in range(random.randint(1, 3))]
    defend_heros = [_make_hero() for _ in range(random.randint(1, 3))]

    return {
        "type": "battleReportOther",
        "data": {
            "attackName": _rand_name(),
            "attackUnionName": random.choice(ALLIANCE_NAMES),
            "attackHp": attack_hp,
            "attackNow": attack_now,
            "attackHeroInfo": attack_heros,
            "defendName": _rand_name(),
            "defendUnionName": random.choice(ALLIANCE_NAMES),
            "defendHp": defend_hp,
            "defendNow": defend_now,
            "defendHeroInfo": defend_heros,
            "result": result,
            "resultStr": RESULT_MAP.get(result, "未知"),
            "timeStr": _rand_time_str(),
            "widName": random.choice(["洛阳", "虎牢关", "许昌", "成都", "建业", "长安", "陈留"]),
        },
    }


def build_sample_payloads() -> List[Dict[str, Any]]:
    """一次打包 player + teamUser(18) + baowu(10) + battleReportOther(3)。"""
    payloads: List[Dict[str, Any]] = []
    payloads.append(build_player())
    payloads.extend(build_team_user_list(18))
    payloads.extend(build_baowu_list(10))
    for _ in range(3):
        payloads.append(build_battle_report_other())
    return payloads


# ---------------------------------------------------------------------------
# 3. 数据获取模块（scapy + psutil）
# ---------------------------------------------------------------------------

def find_active_interface(auto: bool, preferred: str = "") -> Optional[str]:
    """找活跃网卡。auto=True 时用 psutil.net_io_counters_pernic 找流量最大的。"""
    try:
        import psutil
    except Exception as exc:
        log(f"psutil 不可用: {exc}")
        return preferred if preferred else None

    if not auto and preferred:
        log(f"使用指定网卡: {preferred}")
        return preferred

    counters = psutil.net_io_counters(pernic=True, nowrap=True)
    addrs = psutil.net_if_addrs()

    best_iface = None
    best_traffic = -1
    for name, c in counters.items():
        # 跳过 lo / 虚拟 / 无地址的
        if name.lower() in ("lo", "loopback", "utun", "tun", "wsl"):
            continue
        if not addrs.get(name):
            continue
        traffic = c.bytes_sent + c.bytes_recv
        if traffic > best_traffic:
            best_traffic = traffic
            best_iface = name

    if best_iface:
        log(f"自动选择活跃网卡: {best_iface} (累计流量 {best_traffic} bytes)")
    else:
        # fallback：返回第一个有地址的接口
        for name in addrs:
            if name.lower() in ("lo", "loopback"):
                continue
            best_iface = name
            log(f"兜底选择网卡: {best_iface}")
            break
    return best_iface


def start_game_sniffer(iface: str, on_frame: Any) -> Optional[GameSniffer]:
    """在网卡上嗅探游戏端口（8001），把重组好的帧交给 on_frame。

    scapy / Npcap 不可用时返回 None，调用方据此回退到示例模式。
    """
    try:
        import scapy  # noqa: F401
    except Exception as exc:
        log(f"scapy 未安装或 Npcap 不可用，无法数据获取: {exc}")
        return None

    sniffer = GameSniffer(iface=iface, port=GAME_PORT, on_frame=on_frame)
    if not sniffer.start():
        log("数据获取启动失败（Npcap 未安装或网卡不可用）")
        return None
    log(f"开始获取数据: iface={iface}, tcp port {GAME_PORT}")
    return sniffer


# ---------------------------------------------------------------------------
# 4. WebSocket 客户端
# ---------------------------------------------------------------------------

async def ws_consumer(ws, stop_event: asyncio.Event, stats: Dict[str, Any]) -> None:
    """后台接收服务端回执，统计真正入库的条数。"""
    try:
        async for msg in ws:
            try:
                data = json.loads(msg)
            except Exception:
                log(f"[server] {msg}")
                continue
            kind = data.get("type")
            if kind == "ack":
                what = data.get("kind") or "数据"
                rows = int(data.get("rows") or 0)
                # 服务端闸门拒收（不属于当前同盟）时别写成「已入库 +0 行」
                rej = data.get("rejected")
                if rej:
                    log(f"[已拦截] {what} 未入库（{rej}）："
                        f"{data.get('detail') or '这批数据不属于当前账号绑定的同盟'}")
                    continue
                stats["messages"] += 1
                stats["rows"] += rows
                stats["kinds"][what] = stats["kinds"].get(what, 0) + rows
                log(f"[已入库] {what} +{rows} 行，累计 {stats['rows']} 行")
            elif kind == "error":
                log(f"[服务端报错] {data.get('msg')}")
            else:
                log(f"[server] {msg}")
    except Exception:
        pass
    stop_event.set()


async def run_client_async(cfg: Dict[str, Any]) -> None:
    """主协程：连 WebSocket + hello + heartbeat + 定时上报。"""
    import websockets

    ws_url = cfg["ws_url"]
    heartbeat_interval = cfg.get("heartbeat_interval", 30)
    sample_mode = bool(cfg.get("sample_mode", True))

    # clientId
    hostname = socket.gethostname()
    pid = os.getpid()
    client_id = f"{hostname}-{pid}"

    # 数据获取初始化
    mapper = GameMapper()
    # 详细战报固定开启：完整战报和攻城考勤同时上报（老配置里的 detail_mode 已无效）
    mapper.set_detail_mode(True)
    outbox: "queue.Queue[Dict[str, Any]]" = queue.Queue()
    sniffer: Optional[GameSniffer] = None
    # 未知命令帧采样（反查成员名单真实命令号用）
    probe = ProbeCollector() if cfg.get("frame_probe", True) else None

    def on_frame(frame: Any) -> None:
        """数据获取线程回调：解析帧 -> 翻译成后端消息 -> 放进待发队列。"""
        produced = mapper.handle_frame(frame)
        for message in produced:
            outbox.put(message)
            kind = message.get("type")
            size = len(message.get("data") or []) if isinstance(message.get("data"), list) else 1
            log(f"[抓到] {kind} x{size}")
        # 一个消息都没产出 → 解析器不认识这帧，采样原始 payload 上报服务端
        if not produced and probe is not None:
            try:
                probe.offer(frame)
            except Exception:
                pass

    def ensure_sniffer() -> None:
        """尝试拉起数据获取线程。失败时保持 None，等下一轮重试，绝不退回示例数据。"""
        nonlocal sniffer
        if sniffer is not None:
            return
        iface = find_active_interface(
            cfg.get("capture_interface", "auto") == "auto",
            preferred=cfg.get("capture_interface", "auto"),
        )
        if not iface:
            log("找不到可用网卡，暂时抓不到包（不会上传示例数据）")
            return
        sniffer = start_game_sniffer(iface, on_frame)
        if not sniffer:
            log("scapy/Npcap 不可用，暂时抓不到包（不会上传示例数据）")

    if not sample_mode:
        ensure_sniffer()

    # 首次示例数据缓存
    sample_initial: List[Dict[str, Any]] = build_sample_payloads() if sample_mode else []

    # 连线上报
    reconnect_delay = 5
    stats: Dict[str, Any] = {"messages": 0, "rows": 0, "kinds": {}}
    while True:
        try:
            # 【账号隔离铁律 2026-11-28】未登录一律不上传：没有令牌时服务端 WS 握手就是 401，
            # 硬连只会把日志刷成一片红，还让人以为「在传但没进库」。这里直接转成本机模式。
            # 【2026-11-28 匿名身份】get_token 未登录时返回 anon- 随机身份（用于日志归属），
            # 那不算登录 —— 判断「是否该上传」必须用 is_logged_in()。
            if not auth_token.is_logged_in():
                log("未登录站点：抓到的数据只存本机，不上传服务器"
                    "（在网页或客户端登录一次后自动开始上传）")
                await asyncio.sleep(30)
                continue
            log(f"连接 WebSocket {ws_url} ...")
            conn = FirstWorking(ws_url, ping_interval=20, ping_timeout=10)
            async with conn as ws:
                ws_url = conn.used
                log("WebSocket 已连接")
                log(f"网页地址: {ws_url.replace('ws://', 'http://').replace('wss://', 'https://')}")

                # hello
                hello = {
                    "type": "hello",
                    "clientId": client_id,
                    "platform": "win32",
                    "version": "1.0",
                }
                await ws.send(json.dumps(hello, ensure_ascii=False))
                log(f"发送 hello: {hello}")

                # 先打印一次完整示例数据
                for p in sample_initial:
                    log(f"[sample->server] {json.dumps(p, ensure_ascii=False)[:160]}")

                stop_event = asyncio.Event()
                consumer_task = asyncio.create_task(ws_consumer(ws, stop_event, stats))

                last_heartbeat = time.monotonic()
                last_pcap_report = time.monotonic()
                last_battle_report = time.monotonic()
                last_sniffer_retry = time.monotonic()
                first_report = True

                while not stop_event.is_set():
                    now = time.monotonic()

                    # heartbeat
                    if now - last_heartbeat >= heartbeat_interval:
                        await ws.send(json.dumps({"type": "heartbeat"}))
                        log("发送 heartbeat")
                        last_heartbeat = now

                    # 数据获取模式：数据获取线程没起来时定期重试（Npcap 可能后装、网卡可能后连上）
                    if (not sample_mode) and sniffer is None and now - last_sniffer_retry >= 30:
                        ensure_sniffer()
                        last_sniffer_retry = now

                    # 数据获取模式：一直有包却切不出帧时重置重组，重新找帧头
                    if (not sample_mode) and sniffer is not None:
                        try:
                            if sniffer.recover_if_stalled():
                                log("重组失步，已重置 TCP 重组状态并重新同步帧头")
                        except Exception:
                            pass

                    # 数据获取模式：把解析出来的真实数据推给后端
                    if not sample_mode:
                        while True:
                            try:
                                message = outbox.get_nowait()
                            except queue.Empty:
                                break
                            try:
                                await ws.send(json.dumps(message, ensure_ascii=False))
                            except Exception as exc:
                                log(f"发送失败: {exc}")
                                stop_event.set()
                                break
                        # 未知命令帧样本上报（反查成员名单命令号用）
                        if probe is not None:
                            try:
                                batch = probe.drain()
                                for item in batch:
                                    await ws.send(json.dumps(
                                        {"type": "frameProbe", "items": [item]},
                                        ensure_ascii=False))
                            except Exception:
                                pass

                    # 示例模式：启动立即上报一次 player + teamUser + baowu
                    if first_report and sample_mode:
                        for p in sample_initial:
                            try:
                                await ws.send(json.dumps(p, ensure_ascii=False))
                            except Exception as exc:
                                log(f"发送失败: {exc}")
                                stop_event.set()
                                break
                        if not stop_event.is_set():
                            log(f"已发送初始示例数据 {len(sample_initial)} 条")
                        first_report = False

                    # battleReportOther：每 2 分钟随机 3~5 条
                    if sample_mode and now - last_battle_report >= 120:
                        n = random.randint(3, 5)
                        for _ in range(n):
                            try:
                                await ws.send(
                                    json.dumps(build_battle_report_other(), ensure_ascii=False)
                                )
                            except Exception as exc:
                                log(f"发送失败: {exc}")
                                stop_event.set()
                                break
                        if not stop_event.is_set():
                            log(f"发送 battleReportOther x{n}")
                        last_battle_report = now

                    # 数据获取模式：每 10 秒汇总上报
                    if (not sample_mode) and sniffer and (now - last_pcap_report >= 10):
                        snap = sniffer.snapshot()
                        msg = {"type": "pcap_stats", "data": {
                            "packetCount": snap.get("packets", 0),
                            "bytesCount": snap.get("bytes", 0),
                            "frames": snap.get("frames", 0),
                            "cmds": mapper.cmd_summary(),
                            "teamUser": mapper.team_user_summary(),
                            "topFlows": [],
                        }}
                        try:
                            await ws.send(json.dumps(msg, ensure_ascii=False))
                            cmds = " ".join(
                                f"{k}x{v}" for k, v in mapper.cmd_summary().items()
                            )
                            tu = mapper.team_user_summary()
                            if tu.get("frame"):
                                tu_txt = (f" teamUser: {tu.get('lastRows', 0)} 行 @ {tu.get('lastAt', '-')}"
                                          f"（累计 {tu.get('frame', 0)} 帧/{tu.get('rows', 0)} 行"
                                          + (f"，丢弃 {tu.get('skipped', 0)} 行" if tu.get("skipped") else "")
                                          + "）")
                            else:
                                tu_txt = " teamUser: 尚未收到 —— 请在游戏里打开【同盟成员】界面刷新名单"
                            log(
                                f"发送 pcap_stats: packets={snap.get('packets', 0)} "
                                f"bytes={snap.get('bytes', 0)} frames={snap.get('frames', 0)}"
                                + (f" cmds={cmds}" if cmds else "")
                                + tu_txt
                            )
                        except Exception as exc:
                            log(f"发送失败: {exc}")
                            stop_event.set()
                        last_pcap_report = now

                    await asyncio.sleep(1)

                consumer_task.cancel()
                try:
                    await consumer_task
                except BaseException:
                    # CancelledError 是 BaseException：不接住会被当成整个任务被取消，
                    # 表现为断一次线就再也不重连
                    pass

        except asyncio.CancelledError:
            log("收到取消信号，退出")
            return
        except Exception as exc:
            log(f"WebSocket 断开/错误: {exc}")
            if isinstance(exc, OSError) or "refused" in str(exc).lower():
                log("网页服务没有响应：请先运行 deploy\\start.bat 启动网页（默认 http://localhost:3000）")
                log("若网页在别的机器上，用 --ws 主机:端口 指定，例如 --ws 192.168.1.24:3000")

        if stats["rows"]:
            kinds = "、".join(f"{k} {v} 行" for k, v in stats["kinds"].items())
            log(f"本次上传汇总：{stats['messages']} 条消息 / {stats['rows']} 行（{kinds}）")
        log(f"{reconnect_delay} 秒后重连 ...")
        await asyncio.sleep(reconnect_delay)


# ---------------------------------------------------------------------------
# 5. 帧回放（把之前抓到的真实帧重新推给后端，用于自检/补数）
# ---------------------------------------------------------------------------

async def replay_async(cfg: Dict[str, Any], path: Path) -> None:
    """读本地数据获取帧文件，走一遍解析 -> 上传，确认链路通。"""
    import websockets

    frames = json.loads(path.read_text(encoding="utf-8"))
    mapper = GameMapper()
    messages: List[Dict[str, Any]] = []
    for f in frames:
        frame = Frame(
            int(f.get("cmd", 0)),
            int(f.get("dt", 2)),
            f.get("rawlen"),
            int(f.get("size", 0)),
            f.get("text"),
            b"",
            None,
        )
        messages.extend(mapper.handle_frame(frame))

    log(f"回放 {len(frames)} 帧，解析出 {len(messages)} 条消息")
    for m in messages:
        size = len(m.get("data") or []) if isinstance(m.get("data"), list) else 1
        log(f"  {m.get('type')} x{size}")

    conn = FirstWorking(cfg["ws_url"], ping_interval=20, ping_timeout=10)
    async with conn as ws:
        await ws.send(json.dumps({"type": "hello", "clientId": "replay"}, ensure_ascii=False))
        for m in messages:
            await ws.send(json.dumps(m, ensure_ascii=False))
        log(f"已发送到 {conn.used}，等待回执 ...")

        rows = 0
        try:
            while True:
                raw = await asyncio.wait_for(ws.recv(), timeout=5)
                data = json.loads(raw)
                if data.get("type") == "ack":
                    rows += int(data.get("rows") or 0)
                    log(f"  [已入库] {data.get('kind')} +{data.get('rows')} 行")
                elif data.get("type") == "error":
                    log(f"  [服务端报错] {data.get('msg')}")
        except asyncio.TimeoutError:
            pass
        log(f"回放结束，共入库 {rows} 行")


# ---------------------------------------------------------------------------
# 6. 入口
# ---------------------------------------------------------------------------

def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="ALLIANCE OPS 本地数据端（WebSocket 上报）",
    )
    parser.add_argument(
        "--ws", "--ws-url",
        dest="ws_url",
        default=None,
        help="后端 WebSocket 地址，如 ws://192.168.1.24:3000（可只写 host:port）",
    )
    parser.add_argument(
        "--replay",
        dest="replay",
        default=None,
        help="回放本地数据获取帧文件（JSON 数组），不嗅探网卡",
    )
    return parser.parse_args()


def main() -> None:
    args = parse_args()

    try:
        import websockets  # noqa: F401
    except ModuleNotFoundError:
        log("缺少依赖 websockets，请先执行：pip install -r requirements.txt")
        return

    base_dir = Path(__file__).resolve().parent
    config_path = base_dir / "config.json"
    cfg = ensure_config(config_path)

    # 5028 行军广播 cmd 号（战场实时监控）：由 config.json 的 march_cmd 注入。
    # cmd 已用真实对局样本确认 = 5028；config 里留空/写 null 会回落到这个默认值。
    game_march.set_cmd(cfg.get("march_cmd"))
    # 当前副本名：只有「铁城雄兵」不吃夜间行军减速（00:00~06:00 速度减半）
    game_march.set_dungeon(cfg.get("dungeon"))

    # 地址优先级：命令行 > 环境变量 > config.json
    ws_url, ws_source = resolve_ws_url(cfg, args.ws_url)
    cfg["ws_url"] = ws_url

    # 回放模式：直接把本地数据获取帧推给后端，不嗅探网卡
    if args.replay:
        replay_file = Path(args.replay)
        if not replay_file.is_absolute():
            replay_file = base_dir / replay_file
        if not replay_file.exists():
            log(f"回放文件不存在: {replay_file}")
            return
        log(f"回放模式: {replay_file} -> {cfg['ws_url']}")
        try:
            asyncio.run(replay_async(cfg, replay_file))
        except KeyboardInterrupt:
            log("Ctrl+C 收到，优雅退出")
        return

    # 输出一份内置示例数据到 sample_payloads.json 方便查看
    if cfg.get("sample_mode"):
        sample_file = base_dir / cfg.get("sample_data_file", "sample_payloads.json")
        try:
            sample_payloads = build_sample_payloads()
            sample_file.write_text(
                json.dumps(sample_payloads, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            log(f"已生成示例数据文件: {sample_file} ({len(sample_payloads)} 条)")
        except Exception as exc:
            log(f"写 sample_payloads.json 失败: {exc}")

    # 环境提示
    log(f"平台: {platform.platform()}  Python: {sys.version.split()[0]}")
    log(f"配置: ws_url={cfg['ws_url']}（来源：{ws_source}）  sample_mode={cfg['sample_mode']}")
    if cfg.get("sample_mode"):
        log("当前为示例模式（sample_mode=true），启动即可在前端看到模拟数据")
        log("如果要抓真实游戏包，请安装 Npcap + scapy 并把 config.json 的 sample_mode 设为 false")
    else:
        log(f"当前为数据获取模式（sample_mode=false），嗅探游戏端口 TCP {GAME_PORT} 并把解析结果实时上传")
        log("需要 Npcap + scapy；游戏运行后打开同盟/战报界面即可看到数据上传")

    # psutil 探测
    try:
        import psutil  # noqa: F401
        log("psutil: OK")
    except Exception:
        log("psutil: 未安装，请 pip install psutil")

    # scapy 探测
    try:
        import scapy  # noqa: F401
        log(f"scapy: OK (version {getattr(scapy, '__version__', '?')})")
    except Exception:
        log("scapy: 未安装，请 pip install scapy 并安装 Npcap")

    try:
        asyncio.run(run_client_async(cfg))
    except KeyboardInterrupt:
        log("Ctrl+C 收到，优雅退出")
    except Exception as exc:
        log(f"主循环异常退出: {exc}")


if __name__ == "__main__":
    main()
