# -*- coding: utf-8 -*-
"""站点地址配置：桌面端连哪台服务器。

两种模式：
  · 公网模式（默认）—— 直连网站服务器 https://example.invalid。
    桌面端不再自己拉起 Node 后端，数据全部走公网站点的库；
    数据端也直接 wss 上报到公网站点。适合「客户端只是访问已有站点」。
  · 本地模式 —— 自托管本机 Node 后端（127.0.0.1:port），
    适合开发调试、数据不出本机。

判定只看地址是不是本机回环/局域网 IP，不做其他猜测。
"""

PUBLIC_SITE = "https://example.invalid"


def is_local_host(host):
    """host 是否指向本机（回环 / localhost / 局域网 IP）。"""
    h = (host or "").strip().lower()
    if not h:
        return False
    if h in ("127.0.0.1", "localhost", "::1", "0.0.0.0"):
        return True
    if h.startswith("192.168.") or h.startswith("10."):
        return True
    # 172.16 ~ 172.31
    if h.startswith("172."):
        try:
            seg = int(h.split(".")[1])
            if 16 <= seg <= 31:
                return True
        except Exception:
            pass
    return False


def host_of(url):
    """取 URL 的主机名（不含端口）。"""
    try:
        from urllib.parse import urlparse
        return (urlparse(url or "").hostname or "").lower()
    except Exception:
        return ""


def is_remote(url):
    """True = 公网站点（走互联网）；False = 本机自托管。"""
    return not is_local_host(host_of(url))


def normalize_site(url):
    """规整站点地址：补协议、去尾斜杠。

    用户在设置里只写域名（example.invalid）时按 https 补全 ——
    公网站点跑在 443，写 http:// 会被反代 301，反而连不上。
    """
    u = (url or "").strip().rstrip("/")
    if not u:
        return PUBLIC_SITE
    if u.startswith("https://") or u.startswith("http://"):
        return u
    if "://" in u:
        return u
    if is_local_host(u.split("/")[0]):
        return "http://" + u
    return "https://" + u


def ws_url_for(site_url):
    """由站点地址推导 WebSocket 上报地址。

    https → wss，http → ws。数据端用它连公网站点上报战斗数据。
    """
    u = normalize_site(site_url)
    if u.startswith("https://"):
        return "wss://" + u[len("https://"):]
    if u.startswith("http://"):
        return "ws://" + u[len("http://"):]
    return u


def http_base(site_url):
    """站点地址本身（http/https），用于浏览器打开页面。"""
    return normalize_site(site_url)
