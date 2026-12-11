# -*- coding: utf-8 -*-
"""auth_token.py — 抓包端统一取站点登录凭证

站点从 2026-10 起，所有数据接口（战报 / 队伍 / 行军 / 阵容推演）都要
`Authorization: Bearer <token>`，未登录直接 401。抓包端没有登录界面，
所以按下面顺序找一个已有 token 复用：

1. 环境变量 `STZB_TOKEN`
2. `config.json` 的 `api_token`（抓包端把数据推到远端站点、或想用单独账号时手填）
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
        return ""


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


def hint_if_missing() -> str:
    return ("缺少有效登录凭证：请先在网页或 Tk 客户端登录一次（token 写入 "
            "%LOCALAPPDATA%\\StzbAssistant\\session.json），"
            "或在 capture-client/config.json 里填 api_token")
