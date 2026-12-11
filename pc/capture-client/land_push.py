# -*- coding: utf-8 -*-
"""land_push.py — 点地队伍推送（数据端 / 侧边浮窗共用）

用户在游戏里点一块地后，数据端拿坐标向站点查该坐标的队伍（含战法），
再按配置用系统通知或置顶浮窗展示。本模块只负责「取数 + 排版 + Windows 通知」，
不碰界面框架，也不阻塞数据获取主线程。

取数失败一律降级成「仅坐标 + 一句说明」，不向用户抛裸异常。
"""
from __future__ import annotations

import os
import subprocess
import time
from typing import Any, Dict, List, Tuple

LAND_TEAMS_PATH = "/api/platform/land/teams"
MODES = ("off", "notify", "overlay")
MODE_LABELS = {"off": "关闭", "notify": "系统通知", "overlay": "悬浮窗"}
LABEL_MODES = {v: k for k, v in MODE_LABELS.items()}

# 悬挂窗形态（仅 mode=overlay 有意义）：
#   auto = 按需弹出，点地才出现，30 秒自动收起；
#   pin  = 持续显示，常驻卡片，点地后原地更新，不自动收起。
DISPLAY_MODES = ("auto", "pin")
DISPLAY_LABELS = {"auto": "按需弹出", "pin": "持续显示"}
LABEL_DISPLAYS = {v: k for k, v in DISPLAY_LABELS.items()}

_CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

# 系统通知：PowerShell 调 Windows.UI.Notifications。
# AUMID 用系统自带的 Windows PowerShell / 资源管理器，无需管理员、无需 pip 包、
# 也无需给用户装快捷方式；实测 Windows 11 上 CreateToastNotifier 可直接用。
_TOAST_PS = r"""
$ErrorActionPreference = 'Stop'
$title = [System.Security.SecurityElement]::Escape($env:LAND_PUSH_TITLE)
$body  = [System.Security.SecurityElement]::Escape($env:LAND_PUSH_BODY)
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = '<toast duration="short"><visual><binding template="ToastText02"><text id="1">' + $title + '</text><text id="2">' + $body + '</text></binding></visual></toast>'
$doc = New-Object Windows.Data.Xml.Dom.XmlDocument
$doc.LoadXml($xml)
$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)
try { $toast.Tag = 'landpush-' + $env:LAND_PUSH_TAG } catch { }
foreach ($appId in @('Microsoft.WindowsPowerShell', 'Microsoft.Windows.Explorer')) {
    try {
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
        $notifier.Show($toast)
        exit 0
    } catch { }
}
exit 1
"""


def normalize_mode(value: Any) -> str:
    """面板拍照/手填的旧值一律收敛到 off / notify / overlay。"""
    mode = str(value or "").strip().lower()
    return mode if mode in MODES else "off"


def normalize_display(value: Any) -> str:
    """悬浮窗形态：auto（按需弹出，默认）/ pin（持续显示）。"""
    d = str(value or "").strip().lower()
    return d if d in DISPLAY_MODES else "auto"


def _http_bases(ws_url: str) -> List[str]:
    """从站点地址推出候选 http(s) 基址；公网优先 https（已有证书）。"""
    url = str(ws_url or "").strip().rstrip("/")
    if not url:
        return []
    rest = url.split("://", 1)[1] if "://" in url else url
    host = rest.split("/", 1)[0].split(":", 1)[0].lower()
    local = host in ("localhost", "127.0.0.1", "::1", "0.0.0.0") or (
        len(host.split(".")) == 4 and all(p.isdigit() for p in host.split(".")))
    out: List[str] = []
    if not local:
        out.append("https://" + rest)
    scheme = "https" if url.startswith("wss://") or url.startswith("https://") else "http"
    out.append(scheme + "://" + rest)
    return list(dict.fromkeys(out))


def _post_teams(base, x, y, extra, headers, timeout, site_json, auth_header):
    """打一次 /land/teams。返回 (ok, data, error)，永不抛异常。"""
    body = {"x": int(x), "y": int(y)}
    if extra:
        body.update(extra)
    if site_json is not None:
        resp = site_json(base, LAND_TEAMS_PATH, method="POST", body=body, headers=headers,
                         timeout=timeout, retries=0, auth_header=auth_header)
        return bool(resp.get("ok")), resp.get("data"), str(resp.get("error") or "")
    # 兼容旧包没带 site_http 的情况（纯标准库兜底）
    import json
    import urllib.request
    try:
        h = dict(headers)
        if auth_header is not None:
            h.update(auth_header(h) or {})
        h["Content-Type"] = "application/json; charset=utf-8"
        req = urllib.request.Request(
            base.rstrip("/") + LAND_TEAMS_PATH,
            data=json.dumps(body).encode("utf-8"),
            headers=h, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as res:
            data = json.loads(res.read().decode("utf-8", "ignore"))
        return True, data, ""
    except Exception as exc:
        return False, None, str(exc)


def fetch_land_teams(ws_url: str, x: int, y: int, timeout: float = 8.0,
                     point_name: str = "") -> Dict[str, Any]:
    """查坐标队伍。永不抛异常；失败时 teams 为空、degraded=True。

    point_name 是「点击格所属据点名」（游戏 13A2/13A4 据点表缓存里查的）。
    要塞是多格建筑，队伍只记中心/锚点，玩家点占地边角格时按坐标永远对不上 ——
    这时服务端会按据点名 + 邻近据点兜一层，返回 near=True，前端会标成
    「附近据点驻守」，不会冒充本格驻守。
    """
    payload: Dict[str, Any] = {
        "x": x, "y": y, "at": time.time(), "count": 0, "teams": [],
        "near": False, "pointName": str(point_name or ""),
        "degraded": False, "error": "",
    }
    bases = _http_bases(ws_url)
    if not bases:
        payload.update(degraded=True, error="没有配置站点地址")
        return payload
    try:
        from site_http import site_json
    except Exception:
        site_json = None
    headers = {"Accept": "application/json"}
    auth_header = None
    try:
        import auth_token
        auth_header = auth_token.auth_header
    except Exception:
        pass
    pn = str(point_name or "").strip()
    body = {"pointName": pn} if pn else None
    last_error = ""
    for base in bases:
        ok, data, last_error = _post_teams(base, x, y, body, headers, timeout, site_json, auth_header)
        if not (ok and isinstance(data, dict) and data.get("ok") is not False):
            continue
        teams = [t for t in (data.get("teams") or []) if isinstance(t, dict)]
        # 【2026-11-28】不再发第二次「near」请求：服务端只认「同一据点名 + ≤3 格」的驻守队，
        # 点要塞任意格一次就查全了。以前无条件补一发「附近兜底」，会把隔壁地块的驻守队
        # 也拉进悬浮窗（用户反馈「多余的驻守」），而且时灵时不灵（3 个友军只显示 1 队）。
        payload.update(
            count=int(data.get("count") or len(teams)), teams=teams,
            near=bool(data.get("near")),
            pointName=str(data.get("pointName") or pn or ""))
        return payload
    payload.update(degraded=True, error=last_error or "暂时拿不到队伍数据")
    return payload


def _skills_text(hero: Dict[str, Any], limit: int = 3) -> str:
    skills = [s for s in (hero.get("skills") or []) if isinstance(s, dict)]
    if not skills:
        return "—"
    out = ["%s·%s" % (s.get("name") or "?", s.get("level") if s.get("level") is not None else "—")
           for s in skills[:limit]]
    if len(skills) > limit:
        out.append("等%d个" % len(skills))
    return "、".join(out)


def _troop_tuple(team: Dict[str, Any]) -> str:
    """阵位兵种三元组：轻骑兵/轻骑兵/重骑兵；有未知编号就整条退回 骑/骑/骑。

    服务端 land/teams 已经算好 troopSlotText，这里只是给老服务端兜底。
    """
    txt = str(team.get("troopSlotText") or "").strip()
    if txt:
        return txt
    slots = [s for s in (team.get("troopSlots") or []) if isinstance(s, dict)]
    seats = slots or [s for s in (team.get("troopSeats") or []) if isinstance(s, dict)]
    if seats:
        names = [str(s.get("name") or s.get("troopName") or "").strip() for s in seats]
        if names and all(names):
            return "/".join(names)
        syss = [str(s.get("system") or s.get("troopSystem") or "").strip() or "?" for s in seats]
        return "/".join(syss)
    types = [str(t) for t in (team.get("troopTypes") or []) if str(t).strip()]
    return "/".join(types)


def format_notify(payload: Dict[str, Any]) -> Tuple[str, str]:
    """系统通知文案：标题坐标，正文队伍 + 兵种 + 武将（长度截断）。"""
    x, y = payload.get("x"), payload.get("y")
    title = "点地队伍 (%s,%s)" % (x, y)
    teams = payload.get("teams") or []
    if payload.get("degraded") or not teams:
        return title, "暂时拿不到队伍数据，仅显示坐标 (%s,%s)" % (x, y)
    parts = ["共 %d 队" % (payload.get("count") or len(teams))]
    for i, team in enumerate(teams[:2], 1):
        who = str(team.get("player") or "未知玩家")
        if team.get("alliance"):
            who += "·" + str(team["alliance"])
        if team.get("dirLabel"):
            who += "·" + str(team["dirLabel"])
        # 兵种永远先说：这是游戏明说的口径；武将只在抓到战报/游戏下发时才追加
        tup = _troop_tuple(team)
        heroes = []
        for hero in (team.get("heroes") or [])[:3]:
            if not isinstance(hero, dict):
                continue
            heroes.append("%s(%s)" % (hero.get("name") or "?", _skills_text(hero, 2)))
        body = " / ".join(heroes) if heroes else (("(" + tup + ")") if tup else "")
        # 【2026-12-01】兵种阵位推断出来的阵容也要标出来，别和游戏下发的混为一谈
        if heroes and str(team.get("rosterConfidence") or "") == "troop-seat":
            body += "（兵种推断）"
        # 没有真阵容时，专属兵种能反推出武将（白衣死士→司马懿），标「推断」避免误认
        if not heroes:
            hinted = []
            for h in (team.get("heroHints") or []):
                if not isinstance(h, dict):
                    continue
                who = "/".join(str(x) for x in (h.get("heroes") or []) if x)
                if who:
                    hinted.append("%s推断" % who)
            if hinted:
                body = (body + " " if body else "") + "[" + "/".join(hinted) + "]"
        parts.append("%d.%s：%s" % (i, who, body or "兵种未知"))
    return title, "；".join(parts)[:380]


def format_overlay_lines(payload: Dict[str, Any]) -> List[Tuple[str, str]]:
    """置顶窗行数据：(Tk text tag, 文本)；战法用 skill 标签的小字号。"""
    x, y = payload.get("x"), payload.get("y")
    teams = payload.get("teams") or []
    # 驻守（13A4 状态码 5/6/7）单独计数：这块地上到底站着几支队伍，一眼能看出来
    n_gar = sum(1 for t in teams
                if str(t.get("state") or "") == "garrison" or t.get("dir") == "garrison")
    n_in = max(0, len(teams) - n_gar)
    head = "点地队伍 · 坐标 (%s,%s) · 共 %d 队" % (x, y, payload.get("count") or len(teams))
    if teams:
        head += "（驻守 %d · 在途 %d）" % (n_gar, n_in)
    # 要塞是多格建筑：请求带了据点名时服务端会把同一据点的驻守队一起列出来，得说清楚
    if payload.get("near"):
        head += "（含同据点其他格）"
    out: List[Tuple[str, str]] = [
        ("head", head + "\n"),
        ("dim", "%s\n" % time.strftime("%H:%M:%S", time.localtime(float(payload.get("at") or time.time())))),
    ]
    if payload.get("degraded") or not teams:
        # 没队伍和「取不到数据」要分开说：前者是这格真没人，后者是链路问题
        if payload.get("degraded"):
            out.append(("warn", "暂时拿不到队伍数据，仅显示坐标 (%s,%s)\n" % (x, y)))
        else:
            out.append(("warn", "无队伍或无数据\n"))
            out.append(("dim", "该格当前没有停留/行军中的队伍；若刚发生变动，稍后再点一次。\n"))
        if payload.get("error"):
            out.append(("dim", "%s\n" % str(payload["error"])[:120]))
        return out
    for i, team in enumerate(teams, 1):
        head = "%d. %s" % (i, team.get("player") or "未知玩家")
        if team.get("alliance"):
            head += "（%s）" % team["alliance"]
        # 先亮「在哪」：本格驻守 / 正在赶来 / 从本格出发（服务端 dirLabel，老数据回退 dir）
        if team.get("dirLabel"):
            head += " · " + str(team["dirLabel"])
        elif team.get("dir") is not None:
            head += " · 朝向 %s" % team["dir"]
        # 再亮「在干什么」：驻守 / 待命 / 停留（13A4 状态码细分），没有细分用 stateLabel。
        # 「正在撤离」本身已经说明了状态，别再叠一个「撤退」变成读不通的拼句。
        if str(team.get("dir") or "") != "leave" and not team.get("near"):
            label = team.get("stateDetail") or team.get("stateLabel")
            if label:
                head += " · " + str(label)
        if team.get("pointName"):
            head += "（%s）" % str(team["pointName"])
        elif team.get("inPoint"):
            head += "（在据点内）"
        out.append(("line", head + "\n"))
        heroes = [h for h in (team.get("heroes") or []) if isinstance(h, dict)]
        conf = str(team.get("rosterConfidence") or "")
        tup = _troop_tuple(team)
        # 没战报的队伍只给兵种：这是游戏明说的（13A4 阵位兵种），比任何阵容推测都可靠
        if not heroes and tup:
            out.append(("dim", "   (%s)\n" % tup))
        # 【2026-12-01】专属兵种反推武将：白衣死士→司马懿 这类「一个兵种只对应一个
        # 武将」的，等于把阵位武将确定了。必须标「兵种推断」，别让人当游戏下发。
        hints = [h for h in (team.get("heroHints") or []) if isinstance(h, dict)]
        if not heroes and hints:
            segs = []
            for h in hints:
                who = "/".join(str(x) for x in (h.get("heroes") or []) if x)
                if not who:
                    continue
                pos = str(h.get("position") or "").strip()
                segs.append("%s%s·%s%s" % (pos + " " if pos else "", who,
                                          h.get("troop") or "", "" if h.get("exclusive") else "候选"))
            if segs:
                out.append(("dim", "   兵种推断：%s\n" % "，".join(segs)))
        if heroes:
            # 武将来自「游戏下发 / 速度指纹 / 兵种阵位匹配」；
            # 【2026-12-01】troop-seat（阵位兵种唯一命中）以前只塞 rosterGuess 不下发，
            # 用户看到的就是「只能匹配到兵种」。现在会下发，必须标清是推断。
            if conf in ("fingerprint", "troop-seat"):
                out.append(("dim", "   阵容按%s\n" % (team.get("rosterNote") or (
                    "速度指纹匹配" if conf == "fingerprint" else "兵种阵位匹配"))))
            for hero in heroes:
                out.append(("skill", "   %s %s级 ｜ 战法 %s ｜ 宝物 %s\n" % (
                    hero.get("name") or "?", hero.get("level") if hero.get("level") is not None else "—",
                    _skills_text(hero), hero.get("gear") or "—")))
        elif not tup:
            out.append(("dim", "   兵种未知（还没收到这队的兵种帧）\n"))
        out.append(("dim", "\n"))
    return out


def windows_notify(title: str, message: str, timeout: float = 8.0) -> bool:
    """Windows 系统通知；任何失败都静默返回 False（由调用方记一行日志）。"""
    if os.name != "nt":
        return False
    env = dict(os.environ)
    env["LAND_PUSH_TITLE"] = str(title or "")[:120]
    env["LAND_PUSH_BODY"] = str(message or "")[:600]
    env["LAND_PUSH_TAG"] = str(int(time.time() * 1000))
    try:
        proc = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
             "-Command", _TOAST_PS],
            env=env, capture_output=True, timeout=timeout,
            creationflags=_CREATE_NO_WINDOW)
        return proc.returncode == 0
    except Exception:
        return False


__all__ = [
    "LAND_TEAMS_PATH", "MODES", "MODE_LABELS", "LABEL_MODES",
    "normalize_mode", "normalize_display", "DISPLAY_MODES", "DISPLAY_LABELS",
    "LABEL_DISPLAYS", "fetch_land_teams", "format_notify",
    "format_overlay_lines", "windows_notify",
]
