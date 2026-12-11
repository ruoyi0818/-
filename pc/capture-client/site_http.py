# -*- coding: utf-8 -*-
"""site_http — 全端统一的外网 HTTP 请求层（Python 侧）

背景（2026-11-18）：
  数据端代理曾先撞 Cloudflare Error 1010（Python 默认 UA 被当爬虫），
  补浏览器 UA 后又撞读超时——外网大快照经常 8~20 秒，原 12s 超时被打穿。
  同一类问题在每个端、每个新接口上重复踩。本模块把「怎么请求站点」收敛到一处：

    1. 统一浏览器 UA（Cloudflare 1010 的硬要求）
    2. 统一 45s 超时（覆盖外网大快照）
    3. 统一 429 / Retry-After / JSON retryAfter 解析
    4. 统一重试 + 指数退避（只对可重试错误：429/500/502/503/504/超时/连接错）
    5. 统一降级文案（永不向用户暴露裸异常）
    6. 本机回环绕过系统代理（与 Windows 客户端 api.py 的 opener 分流一致）

设计约束：
  * 不认识业务，不做鉴权决策；token 由调用方通过 auth_header() 注入。
  * 返回的 data 是「服务端原始 JSON」或 None；HTTP 错误也尽量带服务端 body，
    让调用方保留原有错误语义（如 site_proxy 把 error 回给面板）。
  * 无第三方依赖，纯标准库，Python 3.8 可用（数据端 py38 / Windows 端 py38）。

用法：
    from site_http import site_request, BROWSER_UA, friendly_error
    r = site_request('https://.../api/platform/public/teams?code=X6795-LTSC',
                     headers={'Accept': 'application/json'}, timeout=45)
    # r = {"ok": bool, "status": int, "data": dict|None, "error": str,
    #      "retryAfter": int, "attempts": int}
"""
from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional

# ---- 单一来源：浏览器 UA --------------------------------------------------
BROWSER_UA_VALUE = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
BROWSER_UA = {"User-Agent": BROWSER_UA_VALUE}

DEFAULT_TIMEOUT = 45.0     # 外网大快照实测 8~20s，12s 不够
DEFAULT_RETRIES = 2        # 额外重试次数（总尝试 = 1 + retries）
MAX_RETRY_WAIT = 8.0       # 单次退避上限（秒）
RETRYABLE_STATUS = {429, 500, 502, 503, 504}

FRIENDLY = {
    400: "请求格式不正确（400）",
    401: "登录已失效，请重新登录",
    403: "站点拒绝了访问（403），请稍后重试",
    404: "没有找到对应的数据（404）",
    429: "请求过于频繁，请稍后再试",
    500: "站点开小差了（500），请稍后重试",
    502: "站点暂时不可用（502），请稍后重试",
    503: "站点正在维护（503），请稍后重试",
    504: "站点响应超时（504），请稍后重试",
}


def _is_local_base(base: str) -> bool:
    try:
        host = base.split("://", 1)[-1].split("/", 1)[0].split(":", 1)[0].lower()
    except Exception:
        return False
    return host in ("localhost", "127.0.0.1", "::1", "0.0.0.0")


def _opener_for(base: str):
    """本机回环绕过系统代理；公网复用 opener，避免每次 build_opener 的开销。"""
    if _is_local_base(base):
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener()


def friendly_error(status: int, error: str = "", retry_after: int = 0) -> str:
    """把状态码/异常翻译成人话，429 带上可重试倒计时。"""
    if status == 429:
        if retry_after:
            return "请求过于频繁，请 %d 秒后再试" % retry_after
        return FRIENDLY[429]
    if status in FRIENDLY:
        return FRIENDLY[status]
    if error:
        low = str(error).lower()
        if "timed out" in low or "timeout" in low:
            return "连接超时，请检查网络后重试"
        if "unreachable" in low or "refused" in low or "name or service" in low:
            return "连不上站点，请检查网络或站点地址"
        if "certificate" in low or "ssl" in low:
            return "站点证书校验失败，请检查系统时间"
        return str(error)[:200]
    return "请求失败，请稍后重试"


def _parse_retry_after(resp, body: Any) -> int:
    """429/503 的重试倒计时：优先服务端 JSON 的 retryAfter，其次 Retry-After 头。"""
    try:
        if isinstance(body, dict):
            v = body.get("retryAfter")
            if v is not None:
                return max(0, int(v))
    except Exception:
        pass
    try:
        v = resp.headers.get("Retry-After")
        if v:
            return max(0, int(float(v)))
    except Exception:
        pass
    return 0


def _decode(raw: bytes):
    try:
        return json.loads(raw.decode("utf-8", "ignore"))
    except Exception:
        return None


def site_request(url: str, method: str = "GET", body: Any = None,
                 headers: Optional[Dict[str, str]] = None,
                 timeout: float = DEFAULT_TIMEOUT, retries: int = DEFAULT_RETRIES,
                 raw_body: Optional[bytes] = None, opener=None) -> Dict[str, Any]:
    """统一外网请求。永不抛异常，返回结构稳定的 dict。

    Args:
        url:      完整 URL（调用方自己拼 base + path）
        method:   GET/POST/PUT/DELETE
        body:     会被 json.dumps 的 dict；raw_body 优先（表单/上传用）
        headers:  业务 header（Accept / Authorization / X-Client-* 等）
        timeout:  单次读超时；默认 45s
        retries:  额外重试次数；0 表示只请求一次
        raw_body: 已编码的原始 body（提供时忽略 body 参数）
        opener:   调用方可传自定义 opener（Windows 客户端把局域网 IP 也当本机
                  绕过系统代理，与本模块默认「仅回环」不同）；不传则自动分流
    """
    # 注意：下面这个局部变量绝不能和参数 headers 同名 —— 2026-11-19 之前就是把
    # 参数盖成 UA 默认值再自己更新自己，等于把调用方传进来的 Authorization /
    # Accept 全丢了（本地回环之外全部 401，而只带 ?token= 的 WS 又正常，很难看出来）。
    merged: Dict[str, str] = dict(BROWSER_UA)
    for k, v in (headers or {}).items():
        if v is not None:
            merged[k] = v
    # 【2026-11-27】不带客户端类型时，服务端按 unknown 只给 45 次/分的配额，
    # 点地查询 + 状态轮询一起打很快就 429（日志里 qps.deny 全是 unknown）。
    # 数据端的批量上报本来就有专属的 300 次/分额度，这里统一声明身份。
    merged.setdefault("X-Client-Type", "capture")
    headers = merged
    data = raw_body
    if data is None and body is not None:
        try:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers.setdefault("Content-Type", "application/json; charset=utf-8")
        except Exception:
            data = None
    if data is not None:
        headers.setdefault("Content-Length", str(len(data)))

    opener = opener or _opener_for(url)
    last = {"ok": False, "status": 0, "data": None, "error": "", "retryAfter": 0, "attempts": 0}
    for attempt in range(max(0, retries) + 1):
        last["attempts"] = attempt + 1
        retry_after = 0
        try:
            req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
            with opener.open(req, timeout=timeout) as resp:
                payload = _decode(resp.read())
                last.update(ok=True, status=getattr(resp, "status", 200) or 200,
                            data=payload, error="", retryAfter=0)
                return last
        except urllib.error.HTTPError as e:
            try:
                payload = _decode(e.read())
            except Exception:
                payload = None
            retry_after = _parse_retry_after(e, payload)
            status = e.code
            server_err = ""
            if isinstance(payload, dict):
                server_err = str(payload.get("error") or payload.get("message") or "")[:200]
            last.update(ok=False, status=status, data=payload,
                        error=server_err or friendly_error(status, retry_after=retry_after),
                        retryAfter=retry_after)
            if status not in RETRYABLE_STATUS or attempt >= retries:
                return last
            wait = min(MAX_RETRY_WAIT, retry_after or (0.8 * (2 ** attempt)))
            time.sleep(wait)
        except (socket.timeout, TimeoutError) as e:
            last.update(ok=False, status=0, data=None, error=friendly_error(0, str(e)))
            if attempt >= retries:
                return last
            time.sleep(min(MAX_RETRY_WAIT, 0.8 * (2 ** attempt)))
        except urllib.error.URLError as e:
            why = getattr(e, "reason", e)
            last.update(ok=False, status=0, data=None, error=friendly_error(0, str(why)))
            if attempt >= retries:
                return last
            time.sleep(min(MAX_RETRY_WAIT, 0.8 * (2 ** attempt)))
        except Exception as e:
            # 未知异常不重试，直接降级文案返回
            last.update(ok=False, status=0, data=None, error=friendly_error(0, str(e)))
            return last
    return last


def site_json(base: str, path: str, method: str = "GET", body: Any = None,
              headers: Optional[Dict[str, str]] = None,
              timeout: float = DEFAULT_TIMEOUT, retries: int = DEFAULT_RETRIES,
              auth_header=None) -> Dict[str, Any]:
    """拼 base+path 并可选注入鉴权头的便捷封装。"""
    h = dict(headers or {})
    if auth_header:
        try:
            h.update(auth_header(h) or {})
        except Exception:
            pass
    return site_request(base.rstrip("/") + path, method=method, body=body,
                        headers=h, timeout=timeout, retries=retries)


__all__ = [
    "BROWSER_UA", "BROWSER_UA_VALUE", "DEFAULT_TIMEOUT", "DEFAULT_RETRIES",
    "FRIENDLY", "friendly_error", "site_request", "site_json",
]
