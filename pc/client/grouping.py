# -*- coding: utf-8 -*-
"""分组选项缓存：游戏内团名 + 网页自定义分组。

各页面都要用到同一份分组列表，这里做一层进程内缓存，
避免每翻一页都重新拉一次。网页自定义分组有增删时调用 invalidate()。
"""

_cache = {"aid": 0, "opts": None}


def invalidate():
    _cache["aid"] = 0
    _cache["opts"] = None


def load(api, aid, force=False):
    """返回 {"game": [...], "web": [{"id":..,"name":..}]}；失败时返回空结构。"""
    aid = int(aid or 0)
    if not aid:
        return {"game": [], "web": []}
    if not force and _cache["opts"] is not None and _cache["aid"] == aid:
        return _cache["opts"]
    try:
        opts = api.group_options(aid) or {}
    except Exception:
        opts = {}
    out = {
        "game": list(opts.get("game") or []),
        "web": list(opts.get("web") or []),
    }
    _cache["aid"] = aid
    _cache["opts"] = out
    return out


def current_aid(api):
    """当前账号所属同盟 ID；未加入任何组织返回 0。"""
    try:
        a = api.current_alliance() or {}
        return int(a.get("id") or 0)
    except Exception:
        return 0
