# -*- coding: utf-8 -*-
"""auth_token.py — 数据端统一取站点登录凭证

站点从 2026-10 起，所有数据接口（战报 / 队伍 / 行军 / 阵容推演）都要
`Authorization: Bearer <token>`，未登录直接 401。数据端没有登录界面，
所以按下面顺序找一个已有 token 复用：

1. 环境变量 `STZB_TOKEN`
2. `config.json` 的 `api_token`（数据端把数据推到远端站点、或想用单独账号时手填）
3. `%LOCALAPPDATA%\\StzbAssistant\\session.json`（网页或 Tk 客户端登录后写入，最常见）
4. `~/.stzb/session.json` 兜底

都找不到就返回空串，调用方按「未登录」处理：站点会 401，不会静默丢数据时
连原因都不知道，所以 main 里打印一次提示。
"""
from __future__ import annotations

import json
import os
import threading
from typing import Optional
from urllib.parse import quote

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")

_lock = threading.Lock()
_cache: dict = {"token": "", "mtime": None, "config_mtime": None}


def _session_paths() -> list:
    out = []
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    out.append(os.path.join(base, "StzbAssistant", "session.json"))
    out.append(os.path.join(os.path.expanduser("~"), ".stzb", "session.json"))
    return out


def _read_json(path: str) -> Optional[dict]:
    try:
        with open(path, "r", encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except Exception:
        return None


def _config_token() -> str:
    cfg = _read_json(CONFIG_PATH) or {}
    return str(cfg.get("api_token") or "").strip()


def get_token(force: bool = False) -> str:
    """取当前可用 token（带缓存，文件变了才重读）。"""
    env = str(os.environ.get("STZB_TOKEN") or "").strip()
    if env:
        return env

    with _lock:
        try:
            cm = os.path.getmtime(CONFIG_PATH)
        except OSError:
            cm = None
        cfg_tok = _config_token()
        if cfg_tok:
            _cache.update({"token": cfg_tok, "config_mtime": cm})
            return cfg_tok
        if not force and _cache.get("config_mtime") == cm and _cache.get("token"):
            # 之前从 session 文件读到的还新鲜吗？逐个比对 mtime
            for p in _session_paths():
                try:
                    if _cache.get("mtime") == os.path.getmtime(p):
                        return _cache["token"]
                except OSError:
                    continue

        for p in _session_paths():
            try:
                mt = os.path.getmtime(p)
            except OSError:
                continue
            d = _read_json(p) or {}
            tok = str(d.get("token") or "").strip()
            if tok:
                _cache.update({"token": tok, "mtime": mt, "config_mtime": cm})
                return tok
        _cache.update({"token": "", "mtime": None, "config_mtime": cm})
        return _anon_identity()


# 【2026-11-28 匿名身份】未登录设备不是"没有身份"，而是一个稳定随机身份：
# anon-<12位hex>，生成一次存进用户目录 session.json 的 anonToken（跟机器走、
# 不随文件夹拷贝）。服务端拿它查 auth_tokens 查不到账号 → 一律按匿名拒收入库，
# 但日志/审计里能认出是哪台设备在反复尝试。固定 anon- 前缀就是「未登录」标记。
ANON_PREFIX = "anon-"


def _anon_identity() -> str:
    with _lock:
        c = _cache.get("anon")
        if c:
            return c
    try:
        p = _session_paths()[0]
        d = _read_json(p) or {}
        t = str(d.get("anonToken") or "").strip()
        if not t.startswith(ANON_PREFIX):
            import secrets as _secrets
            t = ANON_PREFIX + _secrets.token_hex(6)
            d["anonToken"] = t
            with open(p, "w", encoding="utf-8") as f:
                json.dump(d, f, ensure_ascii=False, indent=2)
        with _lock:
            _cache["anon"] = t
        return t
    except Exception:
        return ANON_PREFIX + "unknown"


def real_token() -> str:
    """只返回真实登录凭证（匿名身份不算登录），没有就是空串。"""
    env = str(os.environ.get("STZB_TOKEN") or "").strip()
    if env:
        return env
    with _lock:
        if _cache.get("token"):
            return _cache["token"]
    tok = _config_token()
    if tok:
        return tok
    for p in _session_paths():
        d = _read_json(p) or {}
        t = str(d.get("token") or "").strip()
        if t:
            return t
    return ""


def is_logged_in() -> bool:
    """是否有真实登录凭证。未登录设备只有匿名身份（anon- 前缀），不算登录。"""
    return bool(real_token())


def auth_header(extra: Optional[dict] = None) -> dict:
    """拼请求头：带上 Bearer token（没有就只返回 extra）。"""
    h = dict(extra or {})
    tok = get_token()
    if tok:
        h["Authorization"] = "Bearer " + tok
    return h


def ws_url_with_token(base: str) -> str:
    """给 WebSocket 连接地址补上 ?token=（服务端 WS 握手校验登录态）。

    用查询串而不是请求头：websockets 不同版本头参数名不一样
    （extra_headers / additional_headers），查询串最稳。没有 token 就原样
    返回（服务端会 401），调用方再走 hint_if_missing 提示登录。
    """
    tok = get_token()
    if not tok:
        return base
    sep = '&' if '?' in base else '?'
    return base + sep + 'token=' + quote(tok)


def fetch_me(base: str, timeout: int = 12) -> dict:
    """查当前登录账号的信息（含所属同盟 ID）。

    数据端要在 hello 里报自己的同盟 ID —— 服务端据此把「前往坐标」指令
    只发给本盟的数据端，避免 A 盟的数据端去执行 B 盟的跳转。
    """
    import json
    import urllib.request

    tok = get_token()
    if not tok:
        return {}
    url = base.rstrip("/") + "/api/platform/auth/me"
    req = urllib.request.Request(url, headers={
        "Authorization": "Bearer " + tok,
        "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                       "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"),
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read().decode("utf-8", "ignore"))
    except Exception:
        return {}
    user = (data or {}).get("user") or {}
    alliance = (data or {}).get("alliance") or user.get("alliance") or {}
    return {
        "id": user.get("id"),
        "name": user.get("game_name") or user.get("nickname") or user.get("username") or "",
        "allianceId": alliance.get("id") or user.get("alliance_id") or 0,
        "allianceName": alliance.get("name") or "",
    }


def set_token(token: str) -> bool:
    """把登录拿到的 token 写进【用户目录】的 session.json，立刻刷新缓存。

    【2026-11-28 安全加固】不再写进文件夹里的 config.json —— 数据端文件夹会被
    整份拷贝分发（发群友/打包/换机），config.json 带着 api_token 就等于把登录
    凭证一起送出去（11-28 实锤：拷出去的副本顶着本机 client_id、以 ruoyi 登录态
    灌了整晚别盟数据，token 不得不吊销）。session.json 在
    %LOCALAPPDATA%/StzbAssistant/ 下，跟机器走、跟文件夹无关，拷不走。
    传空 token = 清除登录态（登出用）。
    """
    tok = str(token or "").strip()
    try:
        p = _session_paths()[0]
        os.makedirs(os.path.dirname(p), exist_ok=True)
        old = _read_json(p) or {}
        if tok:
            old["token"] = tok
        else:
            old.pop("token", None)
        with open(p, "w", encoding="utf-8") as f:
            json.dump(old, f, ensure_ascii=False, indent=2)
    except Exception:
        return False
    with _lock:
        try:
            mt = os.path.getmtime(p)
        except OSError:
            mt = None
        _cache.update({"token": tok, "mtime": mt, "config_mtime": None})
    return True


def reload() -> str:
    """清掉缓存重新读一遍（改完配置或换账号后调用）。"""
    with _lock:
        _cache.update({"token": "", "mtime": None, "config_mtime": None})
    return get_token()


def hint_if_missing() -> str:
    return ("缺少有效登录凭证：请先在网页或 Tk 客户端登录一次（token 写入 "
            "%LOCALAPPDATA%\\StzbAssistant\\session.json），"
            "或在 capture-client/config.json 里填 api_token")
