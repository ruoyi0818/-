# -*- coding: utf-8 -*-
"""HTTP 客户端：直连本机 Node 后端，行为与网页端一致。

所有方法都返回 Python 对象；网络/业务错误统一抛 ApiError，由页面捕获后弹提示。
"""

import json
import os
import threading
import time

try:
    from urllib.request import Request, urlopen, build_opener, ProxyHandler
    from urllib.error import HTTPError, URLError
    from urllib.parse import urlencode, quote
except ImportError:  # pragma: no cover
    raise


# 本机回环请求一律不走系统代理：装了代理软件的用户访问 127.0.0.1 会被劫持，
# 表现为「连不上本机服务」，但网页端用浏览器访问却是好的。
_LOCAL_OPENER = build_opener(ProxyHandler({}))

# 公网请求走系统代理。opener 每次构造都要重建整条 handler 链（Proxy/HTTP/HTTPS/
# Redirect…约十个对象），页面一屏往往并发好几个请求，累计开销不小。这里缓存复用：
# 代理设置在一次会话里基本不变，读一次即可。
_PUBLIC_OPENER = build_opener()

# 【2026-11-18】统一外网请求层：浏览器 UA 单一来源来自 site_http，
# 429/超时的退避与降级文案也由它提供；opener 分流仍保留本文件的局域网语义。
try:
    from client.site_http import (BROWSER_UA_VALUE as BROWSER_UA,
                                  site_request as _site_request,
                                  friendly_error as _friendly_error)
except ImportError:  # 旧包未带 site_http 时退回内置 UA
    BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36")
    _site_request = None
    _friendly_error = None


def _is_local_base(base):
    """基址是否指向本机（回环 / localhost / 局域网 IP）。"""
    try:
        from urllib.parse import urlparse
        host = (urlparse(base).hostname or "").lower()
    except Exception:
        return False
    return host in ("127.0.0.1", "localhost", "::1", "0.0.0.0") or \
        host.startswith("192.168.") or host.startswith("10.") or host.startswith("172.")


def _snake_to_camel(key):
    """snake_case -> camelCase：attack_name -> attackName。"""
    parts = str(key).split("_")
    return parts[0] + "".join(p[:1].upper() + p[1:] for p in parts[1:])


# 这些键的值本身是已解析的对象（如战报 battleExtra 是 JSON 反序列化结果），
# 不应再递归改名其内部字段，否则会破坏下游（推演 / 分享图）对结构的预期。
_NORMALIZE_SKIP_RAW = {"battleExtra", "battle_extra"}


def normalize_keys(obj):
    """把后端 snake_case 的键名统一转成 camelCase（与网页端 exField 兼容）。

    后端战报接口走 SELECT * 返回 snake_case（attack_name / x_coord / result_str…），
    而桌面端页面按 camelCase 读取（attackName / xCoord / resultStr…）。这里在 API
    边界一次性归一化，页面无需逐个字段兼容两套命名。已为 camelCase 的键（无下划线）
    保持不变；battleExtra 的值保持原样不递归。
    """
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            nk = _snake_to_camel(k)
            if k in _NORMALIZE_SKIP_RAW or nk in _NORMALIZE_SKIP_RAW:
                out[nk] = v
            else:
                out[nk] = normalize_keys(v)
        return out
    if isinstance(obj, list):
        return [normalize_keys(x) for x in obj]
    return obj


class ApiError(Exception):
    def __init__(self, message, status=0, data=None):
        Exception.__init__(self, message)
        self.message = message
        self.status = status
        # 服务端的完整错误体（如会员闸门的 needTier / tier / tierLabel）。
        # 页面要靠它展示升级引导，所以不能只留一句 error 文案。
        self.data = data or {}


class Api(object):
    """线程安全的轻量 API 封装。

    约定：
      - base 形如 http://127.0.0.1:3000
      - 平台接口都在 /api/platform 下，游戏数据在 /game 下
    """

    PLATFORM = "/api/platform"

    def __init__(self, base="http://127.0.0.1:3000", token_file=None):
        self.base = base.rstrip("/")
        self.token = ""
        self.user = None
        self._lock = threading.Lock()
        self._token_file = token_file
        if token_file:
            self._load_token()

    # ---------------- token 持久化 ----------------
    def _load_token(self):
        try:
            if self._token_file and os.path.exists(self._token_file):
                with open(self._token_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                self.token = data.get("token") or ""
                self.user = data.get("user")
        except Exception:
            self.token = ""

    def _save_token(self):
        if not self._token_file:
            return
        try:
            d = os.path.dirname(self._token_file)
            if d and not os.path.isdir(d):
                os.makedirs(d)
            with open(self._token_file, "w", encoding="utf-8") as f:
                json.dump({"token": self.token, "user": self.user,
                           "base": self.base}, f, ensure_ascii=False)
        except Exception:
            pass

    def set_base(self, base):
        """切换基址。换站点时 token 属于旧站点，必须作废，否则 401 循环。"""
        new = (base or "").rstrip("/")
        if new and new != self.base:
            # token 是站点签发的：本地库和公网站点是两套数据库，
            # 带着旧 token 去新站点必然 401。这里直接清掉，等用户重新登录。
            try:
                if self._token_file and os.path.exists(self._token_file):
                    with open(self._token_file, "r", encoding="utf-8") as f:
                        data = json.load(f)
                    if (data.get("base") or "") != new:
                        self.token = ""
                        self.user = None
                        self._save_token()
            except Exception:
                self.token = ""
                self.user = None
        self.base = new

    @property
    def logged_in(self):
        return bool(self.token)

    # ---------------- 底层请求 ----------------
    def _request(self, method, path, body=None, params=None, timeout=15, auth=True):
        url = self.base + path
        if params:
            clean = {}
            for k, v in params.items():
                if v is None or v == "":
                    continue
                clean[k] = v
            if clean:
                url += ("&" if "?" in url else "?") + urlencode(clean, doseq=True)

        data = None
        headers = {"Accept": "application/json", "User-Agent": BROWSER_UA}
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json; charset=utf-8"
        if auth and self.token:
            headers["Authorization"] = "Bearer " + self.token

        local = _is_local_base(self.base)
        # 本机回环/局域网必须绕过系统代理；公网则走系统代理（部分网络需要）
        opener = _LOCAL_OPENER if local else _PUBLIC_OPENER
        if _site_request is None:
            req = Request(url, data=data, headers=headers, method=method)
            try:
                with opener.open(req, timeout=timeout) as r:
                    raw = r.read()
            except HTTPError as e:
                raw = b""
                try:
                    raw = e.read()
                except Exception:
                    pass
                msg = "请求失败（HTTP %s）" % e.code
                data = {}
                try:
                    j = json.loads(raw.decode("utf-8", "replace"))
                    if isinstance(j, dict):
                        data = j
                    msg = j.get("error") or j.get("message") or msg
                except Exception:
                    pass
                if e.code == 401:
                    msg = msg or "登录已失效，请重新登录"
                elif e.code == 403:
                    msg = msg or "站点拒绝了请求（403），请稍后重试"
                raise ApiError(msg, e.code, data)
            except URLError as e:
                if local:
                    raise ApiError("连不上本机服务（%s），请先启动网站服务" % (e.reason,), 0)
                raise ApiError("连不上站点 %s（%s），请检查网络" % (self.base, e.reason), 0)
            except Exception as e:
                raise ApiError("网络异常：%s" % (e,), 0)
        else:
            # 统一层：UA + 45s 默认超时 + 429/5xx 退避重试 + 降级文案；
            # 局域网分流通过 opener 参数保留本文件原有语义。
            rr = _site_request(url, method=method, body=body if body is not None else None,
                               headers=headers, timeout=timeout,
                               retries=0 if local else 2, opener=opener)
            if not rr.get("ok"):
                payload = rr.get("data") if isinstance(rr.get("data"), dict) else {}
                status = rr.get("status") or 0
                msg = rr.get("error") or _friendly_error(status, "") if _friendly_error else (rr.get("error") or "请求失败")
                if status == 401:
                    msg = "登录已失效，请重新登录"
                elif status == 429:
                    wait = rr.get("retryAfter") or 0
                    msg = "请求过于频繁" + ("，请 %d 秒后再试" % wait if wait else "，请稍后再试")
                raise ApiError(msg, status, payload)
            raw = None
            payload = rr.get("data")
            if payload is not None:
                return payload
            return None

        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8", "replace"))
        except Exception:
            return raw.decode("utf-8", "replace")

    def get(self, path, **params):
        return self._request("GET", path, params=params)

    def get_platform(self, path, **params):
        return self._request("GET", self.PLATFORM + path, params=params)

    def post(self, path, body=None, **params):
        return self._request("POST", self.PLATFORM + path, body=body if body is not None else {}, params=params)

    def put(self, path, body=None, **params):
        return self._request("PUT", self.PLATFORM + path, body=body if body is not None else {}, params=params)

    def delete(self, path, **params):
        return self._request("DELETE", self.PLATFORM + path, params=params)

    # ---------------- 战场执行（/api/battlefield） ----------------
    def bfx_alliances(self):
        return self._request("GET", "/api/battlefield/exec/alliances")

    def bfx_overview(self, body, timeout=120):
        return self._request("POST", "/api/battlefield/exec/overview", body=body, timeout=timeout)

    def bfx_share(self, body, timeout=120):
        return self._request("POST", "/api/battlefield/share", body=body, timeout=timeout)

    def bfx_shares(self):
        return self._request("GET", "/api/battlefield/shares")

    def bfx_accept(self, token):
        return self._request("POST", "/api/battlefield/share/%s/accept" % token, body={})

    # ---------------- 健康检查 ----------------
    def healthy(self, timeout=1.5):
        try:
            d = self._request("GET", "/api/health", timeout=timeout, auth=False)
            return bool(d and d.get("ok"))
        except Exception:
            return False

    # ---------------- 账号 ----------------
    # 三种登录方式（2026-11-21）：
    #   id-password    站内ID（登录账号 或 站内数字ID）+ 密码；游戏ID允许重复，不再当登录名
    #   email-password 邮箱 + 密码
    #   email-code     邮箱 + 邮箱验证码（先 send_email_code(email, "login")）
    def login(self, username, password, mode="id-password"):
        if mode.startswith("email") or mode == "email-code":
            body = {"mode": mode, "email": username}
        else:
            body = {"mode": "id-password", "account": username}
        if mode == "email-code":
            body["emailCode"] = password
        else:
            body["password"] = password
        d = self._request("POST", self.PLATFORM + "/auth/login",
                          body=body, auth=False)
        if not d or not d.get("token"):
            raise ApiError("登录失败：服务端未返回凭证")
        self.token = d["token"]
        self.user = d.get("user")
        self._save_token()
        return self.user

    # 扫码登录（2026-12-09）：网页/PC 建会话 → 安卓扫码确认 → 本端轮询拿 token
    def qr_create(self):
        """创建扫码登录会话。返回 {ok, sid, url, expiresIn}；url 即二维码内容。"""
        d = self._request("POST", self.PLATFORM + "/qrlogin/create", body={}, auth=False)
        if not d or not d.get("ok") or not d.get("sid") or not d.get("url"):
            raise ApiError("创建扫码登录失败")
        return d

    def qr_status(self, sid):
        """轮询扫码状态：pending / ok(token,userId) / expired。"""
        return self._request("GET", self.PLATFORM + "/qrlogin/status",
                             params={"sid": sid}, auth=False)

    def login_with_token(self, token):
        """扫码拿到的 token 直接落地为登录态（服务端已签发，无需再走密码）。"""
        if not token:
            raise ApiError("扫码未返回登录凭证")
        self.token = token
        try:
            me = self.me()
        except Exception:
            self.token = ""
            raise
        if not isinstance(me, dict) or me.get("error"):
            self.token = ""
            raise ApiError("扫码凭证无效，请重新扫码")
        self.user = me
        self._save_token()
        return self.user

    def send_email_code(self, email, purpose="login"):
        """发送邮箱验证码：purpose = login / register / bind / reset"""
        return self._request("POST", self.PLATFORM + "/auth/email-code",
                             body={"email": (email or "").strip(), "purpose": purpose}, auth=False)

    def logout(self):
        try:
            if self.token:
                self._request("POST", self.PLATFORM + "/auth/logout", body={})
        except Exception:
            pass
        self.token = ""
        self.user = None
        self._save_token()

    def me(self):
        return self.get_platform("/auth/me")

    def restore_session(self):
        """用本地保存的 token 试一次 /auth/me，失效则清掉。"""
        if not self.token:
            return None
        try:
            d = self.me()
            if d and d.get("user"):
                self.user = d["user"]
                return d
        except ApiError as e:
            if e.status in (401, 403):
                self.token = ""
                self.user = None
                self._save_token()
            return None
        return None

    # ---------------- 同盟 ----------------
    def alliances(self):
        return self.get_platform("/alliances") or []

    def alliance(self, aid):
        for a in self.alliances():
            if int(a.get("id") or 0) == int(aid):
                return a
        return None

    def members(self, aid):
        return self.get_platform("/alliances/%d/members" % int(aid)) or []

    def dashboard(self, aid, groups=""):
        return self.get_platform("/alliances/%d/dashboard" % int(aid), groups=groups) or {}

    def siege_attendance(self, aid, place="", coord="", dt_from="", dt_to="", group="",
                         groups=""):
        return self.get_platform("/alliances/%d/siege-attendance" % int(aid),
                                 place=place, coord=coord, group=group, groups=groups,
                                 **{"from": dt_from, "to": dt_to}) or {}

    def siege_daily(self, aid, date="", groups=""):
        """成员当天的进攻次数 / 战报数量 / 拆迁数。"""
        try:
            return self.get_platform("/alliances/%d/siege-daily" % int(aid),
                                     date=date, groups=groups) or {}
        except ApiError:
            return {}

    def group_options(self, aid):
        """分组选项：游戏内团名 + 网页自定义分组。

        返回 {"game": ["春风", ...], "web": [{"id":1,"name":"开荒一组",...}]}
        """
        try:
            return self.get_platform("/alliances/%d/group-options" % int(aid)) or {}
        except ApiError:
            return {}

    def roster(self, aid):
        """任务「指定人员」可选名单：游戏内快照 + 站内已注册同盟成员。"""
        try:
            return self.get_platform("/alliances/%d/roster" % int(aid)) or {"members": []}
        except ApiError:
            return {"members": []}

    def web_groups(self, aid):
        try:
            return self.get_platform("/alliances/%d/web-groups" % int(aid)) or []
        except ApiError:
            return []

    def web_group_save(self, aid, payload):
        return self.post("/alliances/%d/web-groups" % int(aid), payload)

    def web_group_delete(self, aid, gid):
        return self.delete("/alliances/%d/web-groups/%d" % (int(aid), int(gid)))

    def web_group_members_set(self, aid, gid, names):
        """整组覆盖某个网页分组的成员名单。"""
        return self.put("/alliances/%d/web-groups/%d/members" % (int(aid), int(gid)),
                        {"members": list(names or [])})

    def sidebar_stats(self, aid, kind, groups="", date=""):
        """带登录态与分组筛选的侧栏栏目数据（rank1 / groupWu / develop）。"""
        try:
            return self.get_platform("/alliances/%d/sidebar-stats" % int(aid),
                                     kind=kind, groups=groups, date=date) or {}
        except ApiError:
            return {}

    def season_settings(self, aid):
        """赛季起始日 + 武勋周更新配置 + 结算历史 + 本赛季武勋榜。"""
        try:
            return self.get_platform("/alliances/%d/season-settings" % int(aid)) or {}
        except ApiError:
            return {}

    def season_start_save(self, aid, date_str):
        return self.put("/alliances/%d/season-start" % int(aid), {"seasonStart": date_str})

    def wu_update_config(self, aid):
        try:
            return self.get_platform("/alliances/%d/wu-update-config" % int(aid)) or {}
        except ApiError:
            return {}

    def wu_update_config_save(self, aid, enabled, weekday, time_str):
        return self.put("/alliances/%d/wu-update-config" % int(aid),
                        {"enabled": bool(enabled), "weekday": int(weekday),
                         "time": time_str})

    def wu_roll(self, aid):
        return self.post("/alliances/%d/wu-roll" % int(aid), {})

    def tasks(self, aid):
        return self.get_platform("/alliances/%d/tasks" % int(aid)) or []

    def task_add(self, aid, payload):
        return self.post("/alliances/%d/tasks" % int(aid), payload)

    def task_update(self, tid, payload):
        return self.put("/tasks/%d" % int(tid), payload)

    def task_delete(self, tid):
        return self.delete("/tasks/%d" % int(tid))

    def set_current_alliance(self, aid):
        """数据库管理器里切换「当前同盟库」时调用：0 表示回到账号默认所属同盟。"""
        try:
            self._aid_override = int(aid or 0)
        except (TypeError, ValueError):
            self._aid_override = 0
        return self._aid_override

    def current_alliance(self):
        """当前账号所属组织；未加入返回 None。
        数据库管理器切换过同盟时优先用那个（各页面都靠它取 aid，切换后整端跟着走）。"""
        override = int(getattr(self, "_aid_override", 0) or 0)
        if override:
            try:
                for a in (self.alliances() or []):
                    if int(a.get("id") or 0) == override:
                        return a
            except ApiError:
                pass
        try:
            d = self.me() or {}
        except ApiError:
            return None
        return d.get("alliance")

    # ---------------- 同盟管理 ----------------
    def applications(self, aid, status="pending"):
        return self.get_platform("/alliances/%d/applications" % int(aid),
                                 status=status) or []

    def application_review(self, aid, app_id, approve=True):
        return self.post("/alliances/%d/applications/%d" % (int(aid), int(app_id)),
                         {"action": "approve" if approve else "reject"})

    def contribution(self, aid, groups=""):
        return self.get_platform("/alliances/%d/contribution" % int(aid), groups=groups) or {}

    def contribution_save(self, aid, flip_score, wu_score):
        return self.put("/alliances/%d/contribution" % int(aid),
                        {"flipScore": flip_score, "wuScore": wu_score})

    def visibility(self, aid):
        return self.get_platform("/alliances/%d/visibility" % int(aid)) or {}

    def visibility_save(self, aid, mapping):
        return self.put("/alliances/%d/visibility" % int(aid), mapping)

    def merge_info(self, aid):
        return self.get_platform("/alliances/%d/merge" % int(aid)) or {}

    def merge_do(self, aid, sub_ids, merged_view=True):
        return self.post("/alliances/%d/merge" % int(aid),
                         {"subIds": sub_ids, "mergedView": bool(merged_view)})

    def merge_remove(self, aid, sub_id):
        return self.delete("/alliances/%d/merge/%d" % (int(aid), int(sub_id)))

    def org_status(self):
        return self.get_platform("/org/status") or {}

    # ---------------- 战场沙盘 ----------------
    def sandbox(self, alliance_id=None):
        return self.get_platform("/sandbox", allianceId=alliance_id)

    def sandbox_range(self, alliance_id, min_x, min_y, max_x, max_y):
        return self.post("/sandbox/range", {"allianceId": alliance_id,
                                            "minX": min_x, "minY": min_y,
                                            "maxX": max_x, "maxY": max_y})

    def sandbox_ally_add(self, alliance_id, name, side="blue", relation=""):
        return self.post("/sandbox/allies", {"allianceId": alliance_id, "name": name,
                                             "side": side, "relation": relation})

    def sandbox_ally_del(self, row_id):
        return self.delete("/sandbox/allies/%d" % int(row_id))

    def sandbox_sync(self, alliance_id):
        return self.post("/sandbox/sync", {"allianceId": alliance_id})

    def sandbox_frontline(self, alliance_id, date="", rng=None):
        p = {"allianceId": alliance_id}
        if date:
            p["date"] = date
        if rng and rng.get("minX") is not None:
            p.update({"minX": rng["minX"], "minY": rng["minY"],
                      "maxX": rng["maxX"], "maxY": rng["maxY"]})
        return self.get_platform("/sandbox/frontline", **p) or {}

    # ---------------- 交换比 ----------------
    def role_exchange(self, role_key):
        """个人/队伍交换比：day/week/season 的胜率交换比 + 兵力交换比。"""
        d = self.get_platform("/teams/detail", role=role_key) or {}
        return d.get("exchange") or {"roleName": role_key, "windows": {}}

    def alliance_exchange(self, aid):
        """全盟总体交换比（仅统计玩家对战）。返回 windows{day,week,season}。"""
        return self.get_platform("/alliances/%d/exchange" % int(aid)) or {}

    # ---------------- 论坛 / 反馈 ----------------
    def forum_list(self, category="", keyword=""):
        return self.get_platform("/forum/posts", category=category,
                                 keyword=keyword) or []

    def forum_detail(self, pid):
        return self.get_platform("/forum/posts/%d" % int(pid))

    def forum_post(self, category, title, content, contact=""):
        return self.post("/forum/posts", {"category": category, "title": title,
                                          "content": content, "contact": contact})

    def forum_reply(self, pid, content):
        return self.post("/forum/posts/%d/replies" % int(pid), {"content": content})

    def feedback_send(self, kind, content):
        return self.post("/feedback", {"kind": kind, "content": content})

    def feedback_mark(self, fid, status="已处理"):
        return self.put("/feedback/%d" % int(fid), {"status": status})

    def focus_list(self, aid):
        return self.get_platform("/alliances/%d/member-focus" % int(aid)) or []

    def focus_add(self, aid, name, group="特别关注"):
        return self.put("/alliances/%d/member-focus" % int(aid),
                        {"memberName": name, "group": group})

    def focus_remove(self, aid, name):
        return self.delete("/alliances/%d/member-focus/%s" % (int(aid), quote(name)))

    def member_add(self, aid, name, rank="成员", group=""):
        return self.post("/alliances/%d/members" % int(aid),
                         {"name": name, "rank": rank, "group": group})

    def member_delete(self, aid, mid):
        return self.delete("/alliances/%d/members/%d" % (int(aid), int(mid)))

    def member_rank(self, aid, mid, rank):
        return self.put("/alliances/%d/members/%d/rank" % (int(aid), int(mid)), {"rank": rank})

    def member_file_save(self, aid, name, payload):
        return self.put("/alliances/%d/member-files/%s" % (int(aid), quote(name)), payload)

    # ---------------- 战报 ----------------
    def battles(self, keyword="", result="", page=0, size=50, ready=False,
                groups="", aid=0):
        d = self.get("/game/battleReport/other/new", keyword=keyword,
                     result=result, page=page, size=size,
                     ready="1" if ready else "",
                     groups=groups, aid=aid)
        return normalize_keys(d) if isinstance(d, (dict, list)) else d

    def battle_detail(self, bid):
        d = self.get("/game/battleReport/other/%d" % int(bid))
        return normalize_keys(d) if isinstance(d, (dict, list)) else d

    # ---------------- 队伍 ----------------
    @staticmethod
    def normalize_public_code(code):
        """同盟号统一成 STZB-XXXXXX，短号自动补前缀。"""
        c = str(code or "").strip().upper()
        if c and not c.startswith("STZB-"):
            c = "STZB-" + c
        return c

    def client_features(self):
        """全端唯一能力视图；未登录或断网时返回空对象，调用方按全开放降级。"""
        try:
            return self.get_platform("/client/features") or {}
        except ApiError:
            return {}

    def public_teams(self, code):
        """公开队伍查询：免登录读快照，不实时查库。"""
        code = self.normalize_public_code(code)
        if not code:
            raise ApiError("请输入同盟号")
        d = self._request("GET", self.PLATFORM + "/public/teams",
                          params={"code": code}, auth=False)
        return d or {}

    def public_teams_pull(self, code):
        """按需拉取：真正查库刷新该同盟号的快照。"""
        code = self.normalize_public_code(code)
        if not code:
            raise ApiError("请输入同盟号")
        d = self._request("POST", self.PLATFORM + "/public/teams/pull",
                          body={"code": code}, auth=False)
        return d or {}

    def public_teams_status(self, code):
        code = self.normalize_public_code(code)
        if not code:
            return {}
        try:
            return self._request("GET", self.PLATFORM + "/public/teams/status",
                                 params={"code": code}, auth=False) or {}
        except ApiError:
            return {}

    def org_lookup(self, code):
        """按同盟号查同盟（需登录）。"""
        return self.get_platform("/org/lookup", code=self.normalize_public_code(code))

    def org_join(self, code, screenshot="", ocr_lines=None):
        """凭同盟号申请入盟（需登录，免会员等级）。
        截图可选：带了就随申请单一起进审批队列，审批人能看到截图。"""
        body = {"code": self.normalize_public_code(code)}
        if screenshot:
            body["screenshot"] = screenshot
        if ocr_lines:
            body["ocrLines"] = ocr_lines
        return self.post("/org/join", body)

    def teams(self, keyword="", only_ours=None, groups="", aid=0,
              min_level=None, max_level=None):
        p = {"keyword": keyword}
        if groups:
            p["groups"] = groups
        if aid:
            p["aid"] = aid
        if min_level is not None and min_level != "":
            p["minLevel"] = min_level
        if max_level is not None and max_level != "":
            p["maxLevel"] = max_level
        if only_ours:
            p["side"] = "our"
        return self._request("GET", self.PLATFORM + "/teams", params=p)

    def team_detail(self, role_key):
        return self.get_platform("/teams/detail", roleKey=role_key)

    def member_files(self, aid, groups=""):
        """成员档案：本赛季贡献 / 胜率交换比 / 兵力交换比。"""
        try:
            return self.get_platform("/alliances/%d/member-files" % int(aid),
                                     groups=groups) or {}
        except ApiError:
            return {}

    # ---------------- 账号 / 通知 ----------------
    def notifications(self, unread_only=False):
        try:
            return self.get_platform("/notifications") or []
        except ApiError:
            return []

    def notifications_read(self, ids=None):
        """标记通知已读；ids 为空表示全部已读。"""
        try:
            return self.post("/notifications/read", {"ids": list(ids) if ids else []})
        except ApiError:
            return {}

    def avatar_upload(self, path):
        """上传头像到后端数据库，返回 { ok, avatarPath }。"""
        import base64
        import mimetypes
        try:
            with open(path, "rb") as f:
                raw = f.read()
        except Exception as e:
            raise ApiError("读取图片失败：%s" % (e,))
        if len(raw) > 4 * 1024 * 1024:
            raise ApiError("图片过大，请控制在 4MB 以内")
        mime = mimetypes.guess_type(path)[0] or "image/png"
        if mime not in ("image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"):
            raise ApiError("头像格式不支持，请使用 png / jpg / webp 图片")
        data_url = "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))
        return self.post("/auth/avatar", {"avatar": data_url})

    def avatar_delete(self):
        try:
            return self.delete("/auth/avatar")
        except ApiError:
            return {}

    def avatar_bytes(self, path):
        """下载头像二进制；返回 bytes 或 None。"""
        return self.file_bytes(path)

    def file_bytes(self, path):
        """下载站点上的静态文件（头像 / 收款码 / 截图）；返回 bytes 或 None。"""
        if not path:
            return None
        url = path if str(path).startswith("http") else (self.base + str(path))
        try:
            with _LOCAL_OPENER.open(Request(url, headers={"Accept": "*/*"}),
                                    timeout=10) as r:
                return r.read()
        except Exception:
            return None

    # ---------------- 站点数据 ----------------
    def home_summary(self):
        try:
            return self.get("/api/home/summary") or {}
        except ApiError:
            return {}

    def downloads(self):
        try:
            return self.get_platform("/downloads") or {}
        except ApiError:
            return {}

    def monitor(self):
        try:
            return self.get_platform("/monitor") or {}
        except ApiError:
            return {}

    def announcement(self):
        try:
            return self.get_platform("/announcement") or {}
        except ApiError:
            return {}

    def feedback_list(self):
        try:
            return self.get_platform("/feedback") or []
        except ApiError:
            return []

    def forum_posts(self):
        try:
            return self.get_platform("/forum/posts") or []
        except ApiError:
            return []

    # ---------------- 模拟器引擎 ----------------
    def sim_meta(self):
        """武将 / 战法 / 宝物图鉴数据，约 800KB，页面内缓存一次即可。"""
        return self._request("GET", "/api/sim/meta", timeout=40)

    def sim_battle(self, config, timeout=40):
        return self._request("POST", "/api/sim/battle", body={"config": config},
                             timeout=timeout)

    def sim_batch(self, config, runs=200, timeout=90):
        return self._request("POST", "/api/sim/batch",
                             body={"config": config, "runs": runs}, timeout=timeout)

    def sim_analyze(self, battle_id=None, config=None, runs=500, actual_winner=None,
                    attacker=None, defender=None, timeout=120):
        body = {"runs": runs}
        if battle_id:
            body["battleId"] = int(battle_id)
        if config:
            body["config"] = config
        if actual_winner:
            body["actualWinner"] = actual_winner
        if attacker:
            body["attacker"] = attacker
        if defender:
            body["defender"] = defender
        return self._request("POST", "/api/sim/analyze", body=body, timeout=timeout)

    def sim_report(self, bid):
        return self._request("GET", "/api/sim/report/%d" % int(bid), timeout=20)

    def sim_report_config(self, bid):
        """战报 → 模拟器阵容配置（服务端已按战报复刻双方武将）。"""
        d = self._request("GET", "/api/sim/report/%d" % int(bid), timeout=30)
        return (d or {}).get("config") or {}

    # ---------------- 实报比对（compare） ----------------
    def compare_dashboard(self, scope=""):
        """全站/本人比对的聚合看板：评级分布、各维度平均误差、最近样本。"""
        try:
            d = self.get_platform("/compare/dashboard", scope=scope) or {}
        except ApiError:
            return {}
        # 服务端 compare.js 走 sendJson（res.send），绕过了 camelize 中间件，
        # 这里补一次 snake_case -> camelCase 归一化，页面只认 camelCase。
        return normalize_keys(d)

    def compare_samples(self, scope="mine", page=0, size=50):
        """已上传的比对样本列表。"""
        try:
            d = self.get_platform("/compare/samples", scope=scope,
                                  page=page, size=size) or {}
        except ApiError:
            return {"rows": [], "total": 0}
        return normalize_keys(d)

    def compare_sample_add(self, payload):
        """上传一份比对样本（不含战报原文）。"""
        return self.post("/compare/samples", payload)

    def compare_sample_delete(self, sid):
        return self.delete("/compare/samples/%d" % int(sid))

    def compare_tuning_applied(self):
        """服务端已批准的校准系数。"""
        try:
            return self.get_platform("/compare/tuning/applied") or {}
        except ApiError:
            return {}

    def compare_tuning(self):
        try:
            return self.get_platform("/compare/tuning") or {}
        except ApiError:
            return {}

    def compare_suggestions_manual(self, payload):
        """人工提交一条系数校正建议。"""
        return self.post("/compare/suggestions/manual", payload)

    def compare_suggestions_recompute(self):
        """按现有样本重算系数建议（站长权限）。"""
        return self.post("/compare/suggestions/recompute", {})

    # ---------------- 铺路管理 ----------------
    def road_reports(self):
        """本同盟最近 200 条铺路上报。"""
        try:
            return self.get_platform("/road/reports") or []
        except ApiError:
            return []

    def road_report_add(self, grids, from_place, to_place, screenshot=""):
        """上报一次铺路；screenshot 为 data URL。"""
        return self.post("/road/reports", {
            "grids": int(grids or 0),
            "fromPlace": from_place or "",
            "toPlace": to_place or "",
            "screenshot": screenshot or "",
        })

    # ---------------- 监视器 ----------------
    def monitor_save(self, state):
        """保存监视器状态（建设倒计时 / 政令 / 资源 / 队伍 / 闹钟）。"""
        return self.put("/monitor", {"state": state or {}})

    def hero_names(self):
        """武将名清单：监视器据此把「要塞 / 营寨」之类的地名排除在队伍计时外。"""
        try:
            return self.get_platform("/hero-names") or {}
        except ApiError:
            return {}

    # ---------------- 个人资料 / 账号 ----------------
    def auth_register(self, payload):
        """注册账号（服务端可能要求内政截图 OCR）。"""
        return self._request("POST", self.PLATFORM + "/auth/register",
                             body=payload or {}, auth=False)

    def auth_profile_update(self, payload):
        """改昵称 / 游戏 ID 等资料。"""
        return self.put("/auth/profile", payload)

    def auth_password(self, old_password, new_password):
        return self.post("/auth/password", {"oldPassword": old_password or "",
                                            "newPassword": new_password or ""})

    def auth_email_code(self, email, purpose="register"):
        """获取邮箱验证码（站点绑定发信邮箱后注册强制验证）。"""
        return self._request("POST", self.PLATFORM + "/auth/email-code",
                             body={"email": email or "", "purpose": purpose},
                             auth=False)

    def binds(self):
        """同盟 / 团绑定列表 + 会员等级容量。"""
        try:
            return self.get_platform("/binds") or {}
        except ApiError:
            return {}

    def bind_add(self, server, alliance_name, kind="main"):
        return self.post("/binds", {"server": server or "",
                                    "allianceName": alliance_name or "",
                                    "kind": kind})

    def bind_delete(self, bid):
        return self.delete("/binds/%d" % int(bid))

    def alliances_public(self, keyword=""):
        """公开同盟列表（申请入盟用）。"""
        try:
            return self.get_platform("/alliances/public", q=keyword) or []
        except ApiError:
            return []

    def alliance_apply(self, payload):
        """申请加入同盟（服务端可能要求内政截图 OCR）。"""
        return self.post("/alliances/apply", payload)

    def my_application(self):
        """我提交的入盟申请及审核状态。"""
        try:
            return self.get_platform("/alliances/my-application") or {}
        except ApiError:
            return {}

    # ---------------- 会员支付 ----------------
    def pay_config(self):
        """会员档位与收款方式配置。"""
        try:
            return self.get_platform("/pay/config") or {}
        except ApiError:
            return {}

    def pay_orders(self):
        try:
            return self.get_platform("/pay/orders") or {}
        except ApiError:
            return {}

    def pay_create(self, tier):
        """下单（返回订单号 + 收款码）。"""
        return self.post("/pay/create", {"tier": int(tier)})

    def pay_submit(self, order_no, note=""):
        """申报「我已付款」，等待站长核销。"""
        return self.post("/pay/submit", {"orderNo": order_no or "",
                                         "note": note or ""})

    def pay_status(self, order_no):
        """订单状态轮询。"""
        return self.get_platform("/pay/status/%s" % quote(str(order_no)))

    # ---------------- 坐标面板（主公簿） ----------------
    def game_profiles(self, limit=0):
        """所有看过的角色快照（每人一条最新）。"""
        try:
            return self.get("/game/profiles", limit=limit or None) or []
        except ApiError:
            return []

    def game_home(self):
        """最新角色快照（主公簿当前视角）。"""
        try:
            return self.get("/game/home") or {}
        except ApiError:
            return {}

    def game_player_teams(self, role):
        """某玩家的队伍明细；抓包里没有该玩家时服务端返回 404。"""
        return self.get("/game/playerTeams", role=role)

    # ---------------- 同盟数据工具 ----------------
    def team_user_kai(self):
        """同盟开荒检测。"""
        try:
            return self.get("/game/teamUser/kai") or []
        except ApiError:
            return []

    def team_user_dates(self):
        """有开荒记录的日期列表。"""
        try:
            return self.get("/game/teamUser/data") or []
        except ApiError:
            return []

    def team_user_group_wu(self, date=""):
        """某日各分组武勋排名。"""
        try:
            return self.get("/game/teamUser/groupWu", date=date) or []
        except ApiError:
            return []

    def leaderboard(self, category="all"):
        """24 小时开荒榜：all / photo1 / photo2。"""
        try:
            if category == "photo1":
                return self.get("/game/24hLeaderboard/photo") or []
            if category == "photo2":
                return self.get("/game/24hLeaderboard/photo/2") or []
            return self.get("/game/24hLeaderboard") or []
        except ApiError:
            return []

    def win_rate(self):
        """玩家胜率 + 队伍胜率。"""
        try:
            return self.get_platform("/win-rate") or {}
        except ApiError:
            return {}

    def lineups_facets(self):
        """阵容对位的可选筛选项（时间范围 + 同盟）。"""
        try:
            return self.get("/game/lineups/facets") or {}
        except ApiError:
            return {}

    def lineups_summary(self, **params):
        """阵容对位汇总（可传 alliance / from / to 等筛选）。"""
        try:
            return self.get("/game/lineups/summary", **params) or {}
        except ApiError:
            return {}

    def lineups_detail(self, **params):
        try:
            return self.get("/game/lineups/detail", **params) or {}
        except ApiError:
            return {}

    def lineups_recommend(self, **params):
        try:
            return self.get("/game/lineups/recommend", **params) or {}
        except ApiError:
            return {}

    def lineups_matrix(self, **params):
        try:
            return self.get("/game/lineups/matrix", **params) or {}
        except ApiError:
            return {}

    def lineups_job(self, job_id):
        """阵容对位异步任务进度。"""
        try:
            return self.get("/game/lineups/job/%s" % job_id) or {}
        except ApiError:
            return {}

    def lineups_recommendations(self):
        """阵容对位的既有推荐记录。"""
        try:
            return self.get("/game/lineups/recommendations") or {}
        except ApiError:
            return {}

    # ---------------- 角色设置 ----------------
    def role_page(self, role_name="", page=0, size=50):
        """角色列表（分页）。"""
        try:
            return self.get("/role/page", roleName=role_name, page=page,
                            size=size) or {}
        except ApiError:
            return {}

    def role_save(self, role_name, description="", db_name=""):
        """新建角色。"""
        return self._request("POST", "/role/save", body={
            "roleName": role_name or "", "description": description or "",
            "dbName": db_name or ""})

    def role_set_main(self, rid):
        """设为主角色。"""
        return self._request("PUT", "/role/set-main/%d" % int(rid), body={})

    def role_db_set(self, rid, db_name):
        """改角色绑定的数据库名。"""
        return self._request("PUT", "/role/db/%d" % int(rid),
                             body={"dbName": db_name or ""})

    # ---------------- 拍卖行宝物 ----------------
    def baowu_tabs(self):
        """宝物分类页签。"""
        try:
            return self.get("/game/baowu/tab") or []
        except ApiError:
            return []

    def baowu(self, tab=""):
        """某一分类下的宝物列表。"""
        try:
            return self.get("/game/baowu", tab=tab) or []
        except ApiError:
            return []

    # ---------------- 后台管理 ----------------
    def admin_overview(self):
        """站长后台概览：服务信息 / 数据库 / 各表行数。"""
        try:
            return self.get_platform("/admin/overview") or {}
        except ApiError:
            return {}

    def admin_users(self, search=""):
        """账号列表。

        服务端 admin.js 走 sendJson（res.send），绕过了 camelize 中间件，
        字段是原始 snake_case（game_name / member_level / platform_role…），
        这里在 API 边界归一化成 camelCase，页面统一按 camelCase 读。
        """
        try:
            rows = self.get_platform("/admin/users", search=search) or []
        except ApiError:
            return []
        return normalize_keys(rows)

    def admin_user_update(self, uid, payload):
        """改账号：角色 / 会员等级 / 有效期 / 状态等。"""
        return self.put("/admin/users/%d" % int(uid), payload)

    def admin_content(self):
        """公告 + 下载位内容。"""
        try:
            return self.get_platform("/admin/content") or {}
        except ApiError:
            return {}

    def admin_announcement(self, content):
        """发布公告。"""
        return self.post("/admin/announcement", {"content": content or ""})

    def admin_pay_settings(self):
        """收款设置。"""
        try:
            return self.get_platform("/admin/pay-settings") or {}
        except ApiError:
            return {}

    def admin_pay_settings_save(self, payload):
        """改收款方式 / 说明。"""
        return self.put("/admin/pay-settings", payload)

    def admin_pay_qr_upload(self, image):
        """上传收款二维码（data URL）。"""
        return self.post("/admin/pay-qr", {"image": image})

    def admin_pay_qr_delete(self):
        return self.delete("/admin/pay-qr")

    def admin_pay_orders(self, status="", limit=200):
        """全部支付订单流水。

        orders 数组走 res.send，字段是 snake_case（order_no / created_at…），
        这里归一化成 camelCase（orderNo / createdAt…）。
        """
        try:
            d = self.get_platform("/admin/pay-orders", status=status,
                                  limit=limit) or {}
        except ApiError:
            return {}
        return normalize_keys(d)

    def admin_pay_order_confirm(self, order_no, note=""):
        """核销订单（确认收款 → 自动开通会员）。"""
        return self.post("/admin/pay-orders/%s/confirm" % quote(str(order_no)),
                         {"note": note or ""})

    def admin_pay_order_reject(self, order_no, note=""):
        """关闭订单。"""
        return self.post("/admin/pay-orders/%s/reject" % quote(str(order_no)),
                         {"note": note or ""})

    # ---------------- 会员等级 ----------------
    def member_level(self):
        """当前账号的会员等级（memberLevel）。

        /auth/me 顶层直接给 memberLevel，缺字段按 0（无会员）算。
        会员闸门（高级同盟会员 = tier 3/4/5）各页面都要用这个判断。
        """
        try:
            d = self.me() or {}
        except ApiError:
            return 0
        try:
            return int(d.get("memberLevel") or 0)
        except Exception:
            return 0

    def member_label(self):
        """会员等级的可读名称，如「高级同盟会员 · 合纵连横」。"""
        try:
            d = self.me() or {}
        except ApiError:
            return "无会员"
        return d.get("memberLabel") or "无会员"

    # ---------------- 联合指挥 ----------------
    def command_init(self):
        """联合指挥初始化：同盟、是否指挥、指令类型、上报类型、会员等级。

        非高级同盟会员（tier < 3）服务端返回 403，
        错误体带 needTier / tier / tierLabel，页面据此展示升级引导。
        """
        return self.get_platform("/command/init") or {}

    def command_orders(self, limit=100):
        """本同盟的指挥指令列表。"""
        return self.get_platform("/command/orders", limit=limit) or {}

    def command_order_add(self, kind, title, content, coord="", meet_at="",
                          urgent=False):
        """发布指令（仅指挥）。kind: focus / garrison / notice。"""
        return self.post("/command/orders", {
            "kind": kind or "notice",
            "title": title or "",
            "content": content or "",
            "coord": coord or "",
            "meetAt": meet_at or "",
            "urgent": 1 if urgent else 0,
        })

    def command_order_delete(self, oid):
        """删除指令（仅指挥）。"""
        return self.delete("/command/orders/%d" % int(oid))

    def command_order_read(self, oid):
        """标记指令已读。"""
        return self.post("/command/orders/%d/read" % int(oid), {})

    def command_order_respond(self, oid, action="respond", note=""):
        """响应指令。action: respond（响应）/ goto（前往）。"""
        return self.post("/command/orders/%d/respond" % int(oid),
                         {"action": action or "respond", "note": note or ""})

    def command_order_responses(self, oid):
        """指令的响应明细。"""
        return self.get_platform("/command/orders/%d/responses" % int(oid)) or {}

    def command_reports(self, type="", unreplied=False, limit=200):
        """上报表。指挥看全盟，成员只看自己（服务端按角色过滤）。"""
        return self.get_platform("/command/reports", type=type or "",
                                 unreplied="1" if unreplied else "",
                                 limit=limit) or {}

    def command_report_add(self, type, coord="", content="", order_id=None):
        """提交上报。type: enemy / fallen / assembled / arrived / other。"""
        body = {"type": type or "other", "coord": coord or "",
                "content": content or ""}
        if order_id:
            body["orderId"] = int(order_id)
        return self.post("/command/reports", body)

    def command_report_reply(self, rid, reply):
        """指挥回复上报。"""
        return self.post("/command/reports/%d/reply" % int(rid),
                         {"reply": reply or ""})

    def command_my_stats(self):
        """个人数据：赛季武勋 / 翻地 / 攻城 / 积分 + 同盟积分榜前 20。"""
        return self.get_platform("/command/my-stats") or {}

    # ---------------- 频道模式（channel） ----------------
    # 全部挂在 /api/platform/channel 之下；非网页端按设计走轮询（无 WS）。
    def channel_bootstrap(self):
        """我的同盟频道列表（按常驻/临时/私有分组）+ 类型/角色/消息类型字典 + 当前账号。"""
        try:
            return self.get_platform("/channel/bootstrap") or {}
        except ApiError:
            return {}

    def channel_state(self, cid):
        """频道详情：消息流 + 看板 + 成员 + 在场 + 公告。"""
        try:
            return self.get_platform("/channel/%s/state" % int(cid)) or {}
        except ApiError:
            return {}

    def channel_create(self, payload):
        """创建频道。payload: type/name/parentId/sort/expireDays/wsEnabled/visibility/password"""
        return self.post("/channel/create", payload)

    def channel_update(self, cid, payload):
        return self.put("/channel/%s" % int(cid), payload)

    def channel_regenerate(self, cid):
        return self.post("/channel/%s/regenerate" % int(cid), {})

    def channel_delete(self, cid):
        return self.delete("/channel/%s" % int(cid))

    def channel_join(self, channel_no, password="", confirm=False):
        """频道号 + 密码加入。返回可能含 needConfirm / pending / approved。"""
        body = {"channelNo": str(channel_no or "").strip().upper(), "password": password or ""}
        if confirm:
            body["confirm"] = True
        return self.post("/channel/join", body)

    def channel_applications(self, cid):
        try:
            return self.get_platform("/channel/%s/applications" % int(cid)) or {}
        except ApiError:
            return {}

    def channel_approve(self, cid, uid, reject=False):
        return self.post("/channel/%s/approve" % int(cid),
                        {"userId": int(uid), "reject": bool(reject)})

    def channel_kick(self, cid, uid):
        return self.post("/channel/%s/kick" % int(cid), {"userId": int(uid)})

    def channel_set_role(self, cid, uid, role):
        return self.post("/channel/%s/role" % int(cid), {"userId": int(uid), "role": role})

    def channel_mute(self, cid, all_=False, muted=True):
        body = {"all": bool(all_)} if all_ else {"muted": (not not muted)}
        return self.post("/channel/%s/mute" % int(cid), body)

    def channel_send(self, cid, msg_type, content, extra=None, mention_all=False, highlight=False):
        body = {"msgType": msg_type, "content": content or ""}
        if extra:
            body["extra"] = extra
        if mention_all:
            body["mentionAll"] = True
        if highlight:
            body["highlight"] = True
        return self.post("/channel/%s/messages" % int(cid), body)

    def channel_mark(self, cid, mid, **fields):
        return self.post("/channel/%s/messages/%s" % (int(cid), int(mid)), fields)

    def channel_board_upsert(self, cid, payload):
        return self.put("/channel/%s/board" % int(cid), payload)

    def channel_board_delete(self, cid, bid):
        return self.delete("/channel/%s/board/%s" % (int(cid), int(bid)))

    def channel_share(self, cid):
        return self.post("/channel/%s/share" % int(cid), {})

    def channel_export_ticket(self, cid):
        return self.post("/channel/%s/export-ticket" % int(cid), {})

    def channel_export_save(self, cid, ticket, path):
        """下载频道 ZIP 备份到本地 path；返回字节数或抛 ApiError。"""
        url = self.base + self.PLATFORM + "/channel/%s/export?ticket=%s" % (int(cid), ticket)
        local = _is_local_base(self.base)
        opener = _LOCAL_OPENER if local else _PUBLIC_OPENER
        hdrs = {"User-Agent": BROWSER_UA}
        if self.token:
            hdrs["Authorization"] = "Bearer " + self.token
        req = Request(url, headers=hdrs)
        try:
            with opener.open(req, timeout=30) as r:
                data = r.read()
        except HTTPError as e:
            raw = b""
            try:
                raw = e.read()
            except Exception:
                pass
            msg = "导出失败（HTTP %s）" % e.code
            try:
                j = json.loads(raw.decode("utf-8", "replace"))
                msg = j.get("error") or msg
            except Exception:
                pass
            raise ApiError(msg, e.code, {})
        with open(path, "wb") as f:
            f.write(data)
        return len(data)

    def channel_screenshot(self, cid, uid):
        return self.get_platform("/channel/%s/screenshot?userId=%s" % (int(cid), int(uid)))
