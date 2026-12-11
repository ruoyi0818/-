# -*- coding: utf-8 -*-
"""
数据端远程自更新
================

为什么需要它
------------
数据端跑在**测试机**上（游戏也在测试机）。以前每改一次解析逻辑，
流程是：改代码 → 打包 → 人工把文件拷到测试机 → 重启数据端。
一轮下来半小时起步，字段口径（贡献/势力/武勋到底在哪一列）根本没法快速试。

这里让数据端自己从站点拉更新：

    1. 拉 /api/capture/update/manifest  → {version, files:[{name,size,sha256}]}
    2. 比对本机同名文件的 sha256
    3. 只下载**变了**的文件，先写临时文件再原子替换
    4. 全部替换完再退出，由启动脚本/看门狗拉起新进程

安全边界
--------
* 只接受服务端白名单里的 .py 文件名，本地也校验名字，拒绝任何路径穿越；
* 替换前先把旧文件备份到 .bak-<时间戳>，出问题能手工回退；
* **默认关闭**，需要 config.json 里 "auto_update": true 才生效 ——
  自动替换正在运行的代码是有风险的动作，必须由用户明确打开；
* 下载走站点自己的 HTTPS 通道，不连任何第三方地址。

失败的处置
----------
任何一步失败都只记日志、不中断数据获取 —— 数据端正在工作的时候，
不能因为一次更新失败就把用户的采集搞停了。
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

# 服务端允许更新的文件（与 server.js 里的 CAPTURE_UPDATE_FILES 对应）
# 含一个带子目录的（ui/index.html）—— 数据端面板的「检查并更新」按钮就在里面。
ALLOWED_FILES = (
    "local_store.py",  # 依赖模块：服务端 manifest 里也排第一，先落地
    "game_mapper.py", "game_proto.py", "game_probe.py", "client_app.py",
    "client.py", "game_detail_stream.py", "game_march.py", "game_battle.py",
    "game_rawdump.py", "game_nav.py", "game_heroes.py", "game_ocr.py",
    "game_data.py", "game_baowu.py", "game_hero_speed.py", "game_affix.py",
    "game_updater.py", "game_tableproto.py",
    # 【#78】指挥指令接收（command_orders.py）与游戏侧浮窗（overlay_app.py）
    "command_orders.py", "overlay_app.py",
    # 【v1.1】独立识别服务统一调用层（文字识别 + 图像识别 + 一键安装）
    "vision_client.py",
    "ui/index.html",
    # 【v0.9.1】实时指挥面板（三端共用 CommandHub + UI 组件）
    "ui/command-hub.js", "ui/command-v2.js", "ui/channel.js",
)

# 浏览器 UA：站点前面挂了 Cloudflare，Python 默认 UA 会被拦
BROWSER_UA = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                  "AppleWebKit/537.36 (KHTML, like Gecko) "
                  "Chrome/124.0 Safari/537.36",
}

# 底层客户端版本：只在 APK / EXE / 主进程 / JsBridge 变化时升。
# 服务端 release.enforce 用它拦截旧客户端；更新通道始终 exempt。
CLIENT_VERSION = "1.6.0"
MAX_BOOT_FAILS = 3


def _headers() -> Dict[str, str]:
    h = dict(BROWSER_UA)
    h["X-Client-Type"] = "capture"
    h["X-Client-Version"] = CLIENT_VERSION
    return h


def _http_base(ws_url: str) -> str:
    """从 WebSocket 地址推出 HTTP 基址。"""
    u = (ws_url or "").strip()
    if u.startswith("wss://"):
        return "https://" + u[6:]
    if u.startswith("ws://"):
        return "http://" + u[5:]
    if u.startswith("https://"):
        return u.rstrip("/")
    if u.startswith("http://"):
        return u.rstrip("/")
    return ""



# 【2026-11-25 加固】manifest 签名校验（纯标准库实现 RSA PKCS#1 v1.5 / SHA256）
import binascii as _binascii

_HOT_N = int("caaa08b39f77b1e258b44607a26cc638166b759ee620b4de6504744a213b0d57d3c1f18164b204a0a05c889f9339b768d5ba15a35a40d493b87c527ff11ab60124467fe148a6192f0a1c1c88d3e785de43172d9691309ffb08a5ea4cb8648a76e511ed216a2dfc232c8ec56af6ea78a12670e5ea39ffa5c66fb26e8d883331575f4ae3b7b6dc8d13e83ba2c5e43aa125d6d742a6a593c54392e16e008553c25d52a62d842d1882e10b4870012005acb95cb4071722c97bc589267381860533d8b6f7f591529b98e1446b6f1ab6dc883aea98c7a956c219b4f16f1743d61405d8e01938fcabb63d0471d13cbb237792c57c97f0dae0f9e45baa8574fe59641275", 16)
_HOT_E = 65537
# DigestInfo prefix for SHA-256 (PKCS#1 v1.5)
_SHA256_DIGESTINFO = bytes.fromhex("3031300d060960864801650304020105000420")


# 【2026-11-25】整包（安装程序）签名：格式与安卓 / 桌面端一致
#   STZB-APP-V1|<key>|<versionCode>|<size>|<sha256>|<url>
APP_PREFIX = "STZB-APP-V1"


def _app_payload(a):
    return "|".join([
        APP_PREFIX,
        str((a or {}).get("key") or ""),
        str(int((a or {}).get("versionCode") or 0)),
        str(int((a or {}).get("size") or 0)),
        str((a or {}).get("sha256") or ""),
        str((a or {}).get("url") or ""),
    ]).encode("utf-8")


def _verify_app_sig(a):
    """安装包信息必须验签通过才允许下载；签名覆盖 size 与 sha256，改任何一项都会失败。"""
    sig = str((a or {}).get("sig") or "")
    if not sig:
        return False
    try:
        return _rsa_verify_pkcs1_sha256(_app_payload(a), _binascii.a2b_base64(sig), _HOT_N, _HOT_E)
    except Exception:
        return False


def _rsa_verify_pkcs1_sha256(data: bytes, sig: bytes, n: int, e: int) -> bool:
    try:
        if len(sig) != (n.bit_length() + 7) // 8:
            return False
        m = pow(int.from_bytes(sig, "big"), e, n)
        em = m.to_bytes((n.bit_length() + 7) // 8, "big")
        if em[0] != 0x00 or em[1] != 0x01:
            return False
        sep = em.find(b"\x00", 2)
        if sep < 0 or sep < 10:
            return False
        if any(b != 0xFF for b in em[2:sep]):
            return False
        digest_info = em[sep + 1:]
        if not digest_info.startswith(_SHA256_DIGESTINFO):
            return False
        return digest_info[len(_SHA256_DIGESTINFO):] == __import__("hashlib").sha256(data).digest()
    except Exception:
        return False


def _hot_payload(obj):
    parts = ["STZB-HU-V1", str(obj.get("version") or "")]
    for f in (obj.get("files") or []):
        parts.append(str(f.get("name") or "") + ":" + str(f.get("sha256") or ""))
    return "|".join(parts).encode("utf-8")


def _verify_hot_manifest(obj):
    sig = str(obj.get("sig") or "")
    if not sig:
        return False
    try:
        return _rsa_verify_pkcs1_sha256(_hot_payload(obj), _binascii.a2b_base64(sig), _HOT_N, _HOT_E)
    except Exception:
        return False


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _local_sha256(path: str) -> Optional[str]:
    try:
        with open(path, "rb") as f:
            return _sha256(f.read())
    except Exception:
        return None


class CaptureUpdater:
    """数据端自更新器。"""

    def __init__(self, base_dir: str, ws_url: str,
                 log: Optional[Any] = None,
                 enabled: bool = False,
                 timeout: int = 30) -> None:
        self.base_dir = os.path.abspath(base_dir)
        self.ws_url = ws_url
        self.log = log
        self.enabled = enabled
        self.timeout = timeout
        self.last_error = ""
        self.last_version = ""
        self.updated_files: List[str] = []

    # -- 日志 ---------------------------------------------------------------

    def _info(self, msg: str) -> None:
        if self.log is not None:
            try:
                self.log.info("更新", msg)
                return
            except Exception:
                pass
        print("[更新] %s" % msg)

    def _warn(self, msg: str) -> None:
        if self.log is not None:
            try:
                self.log.warn("更新", msg)
                return
            except Exception:
                pass
        print("[更新] %s" % msg)

    # -- 网络 ---------------------------------------------------------------

    def _get(self, url: str) -> bytes:
        req = urllib.request.Request(url, headers=_headers())
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return r.read()

    def _file_url(self, base: str, name: str) -> str:
        """拼下载链接。文件名走 query：白名单里有 ui/index.html（带斜杠），
        放在路径参数里会被 Express 当成两级路由，匹配不上。"""
        return "%s/api/capture/update/file?name=%s" % (base, urllib.parse.quote(name))

    def fetch_manifest(self) -> Dict[str, Any]:
        base = _http_base(self.ws_url)
        if not base:
            raise RuntimeError("站点地址不对，无法拉更新清单")
        url = base + "/api/capture/update/manifest"
        data = self._get(url)
        obj = json.loads(data.decode("utf-8", errors="replace"))
        if not obj.get("ok"):
            raise RuntimeError("清单接口返回异常：%s" % (obj.get("error") or "未知"))
        if not _verify_hot_manifest(obj):
            raise RuntimeError("更新清单签名校验失败，已拒绝")
        return obj

    # -- 核心 ---------------------------------------------------------------

    def check(self) -> Dict[str, Any]:
        """比对版本，返回 {'changed': [...], 'version': ..., 'app': {...}}；不改动任何文件。

        两个要点：
          1) 热更关闭时仍然要拉清单 —— 新版安装程序的信息必须拿到，否则原生层
             改动永远推不下去；只是把 changed 清空，不替换任何文件；
          2) app 只有验签通过才回传，调用方据此决定要不要下载安装程序。
        已被回滚兜底判坏的版本会被 blockVersion 挡住，防止坏包反复重装。
        """
        man = self.fetch_manifest()
        version = str(man.get("version") or "")
        self.last_version = version
        hot = bool(getattr(self, "hot_update_enabled", False))
        out: Dict[str, Any] = {
            "version": version,
            "disabled": not hot,
            "updateMode": str(man.get("updateMode") or "optional"),
            "forceUpdate": bool(man.get("forceUpdate")),
            "minClientVersion": str(man.get("minClientVersion") or ""),
            "clientVersion": str(man.get("clientVersion") or ""),
            "buildHash": str(man.get("buildHash") or ""),
            "siteVersion": str(man.get("siteVersion") or ""),
            "changelog": man.get("changelog") or [],
            "rolledBack": False,
        }
        app = man.get("app")
        out["app"] = app if (isinstance(app, dict) and _verify_app_sig(app)) else None
        if not hot:
            out["changed"] = []
            out["note"] = "应用内热更已关闭，如有新版本请安装安装包"
            return out
        h = self.health()
        blocked = str(h.get("blockVersion") or "")
        if blocked and blocked == version:
            out["changed"] = []
            out["rolledBack"] = True
            return out
        if blocked and blocked != version:
            self._save_health({"fails": 0, "clearedBlock": blocked, "lastVersion": version})
        files = man.get("files") or []
        changed: List[Dict[str, Any]] = []
        for f in files:
            name = str(f.get("name") or "")
            if name not in ALLOWED_FILES:
                continue
            local = os.path.join(self.base_dir, name)
            cur = _local_sha256(local)
            if cur != str(f.get("sha256") or ""):
                changed.append({"name": name, "sha256": str(f.get("sha256") or "")})
        out["changed"] = changed
        return out

    def download_installer(self, app: Dict[str, Any], progress: Optional[Any] = None,
                           cancel: Optional[Any] = None) -> str:
        """下载新版安装程序到临时目录并校验 sha256，返回本地路径（不负责启动）。

        progress(pct, got, total)：每 64KB 回调一次，供界面画进度条；
        校验不过会删掉临时文件并抛异常，绝不把半截包交给安装程序。
        """
        if not isinstance(app, dict) or not _verify_app_sig(app):
            raise RuntimeError("安装包签名校验失败，已拒绝下载")
        base = _http_base(self.ws_url)
        url = str(app.get("url") or "")
        if not url:
            raise RuntimeError("安装包地址缺失")
        if url.startswith("/"):
            if not base:
                raise RuntimeError("站点地址不对，无法下载安装包")
            url = base + url
        want = str(app.get("sha256") or "").lower()
        size = int(app.get("size") or 0)
        ext = os.path.splitext(urllib.parse.urlparse(url).path)[1] or ".exe"
        d = os.path.join(tempfile.gettempdir(), "stzb-update")
        try:
            os.makedirs(d, exist_ok=True)
        except Exception:
            pass
        name = "%s-%s%s" % (str(app.get("key") or "client"),
                            str(app.get("versionName") or "new").replace("/", "_"), ext)
        path = os.path.join(d, name)
        tmp = path + ".part"
        got = 0
        digest = hashlib.sha256()
        req = urllib.request.Request(url, headers=_headers())
        with urllib.request.urlopen(req, timeout=max(60, self.timeout * 2)) as r:
            total = int(r.headers.get("Content-Length") or 0) or size
            with open(tmp, "wb") as f:
                while True:
                    if cancel is not None and cancel():
                        raise RuntimeError("已取消下载")
                    chunk = r.read(64 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
                    digest.update(chunk)
                    got += len(chunk)
                    if progress:
                        try:
                            progress(int(got * 100 / total) if total else 0, got, total)
                        except Exception:
                            pass
        if digest.hexdigest() != want:
            try:
                os.remove(tmp)
            except Exception:
                pass
            raise RuntimeError("安装包校验失败（下载不完整或被替换）")
        try:
            if os.path.exists(path):
                os.remove(path)
        except Exception:
            pass
        os.replace(tmp, path)
        return path


    def apply(self) -> List[str]:
        """下载并替换变化的文件。返回被替换的文件名列表。"""
        if not getattr(self, 'hot_update_enabled', False):
            return []
        info = self.check()
        changed = info.get("changed") or []
        if not changed:
            self.updated_files = []
            return []
        base = _http_base(self.ws_url)
        stamp = time.strftime("%Y%m%d-%H%M%S")
        replaced: List[str] = []
        for item in changed:
            name = item["name"]
            if name not in ALLOWED_FILES:
                continue
            target = os.path.join(self.base_dir, name)
            # 白名单里有 ui/index.html 这种带子目录的，父目录要确保存在
            parent = os.path.dirname(target)
            if parent and not os.path.isdir(parent):
                try:
                    os.makedirs(parent, exist_ok=True)
                except Exception:
                    pass
            try:
                data = self._get(self._file_url(base, name))
            except Exception as exc:
                self._warn("下载 %s 失败：%s（本次更新放弃，保持现状）" % (name, exc))
                return []
            if _sha256(data) != item["sha256"]:
                self._warn("%s 下载后校验不一致（可能是网络截断），本次更新放弃" % name)
                return []
            # 备份旧文件：出问题可以手工改回来
            try:
                if os.path.exists(target):
                    shutil.copy2(target, target + ".bak-" + stamp)
            except Exception:
                pass
            tmp = target + ".tmp-" + stamp
            try:
                with open(tmp, "wb") as f:
                    f.write(data)
                os.replace(tmp, target)
            except Exception as exc:
                self._warn("替换 %s 失败：%s" % (name, exc))
                try:
                    if os.path.exists(tmp):
                        os.remove(tmp)
                except Exception:
                    pass
                return []
            replaced.append(name)
        self.updated_files = replaced
        # 记下本次装上的版本：万一后续连续启动失败要回滚，屏蔽的就是它
        self._save_health({"fails": 0, "lastVersion": self.last_version or "",
                           "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S")})
        self._info("已更新 %d 个文件：%s" % (len(replaced), "、".join(replaced)))
        return replaced

    def run(self, restart: bool = False) -> List[str]:
        """完整流程。restart=True 时替换完退出进程（由看门狗/启动脚本拉起）。"""
        if not self.enabled:
            return []
        try:
            replaced = self.apply()
        except Exception as exc:
            self.last_error = str(exc)
            self._warn("检查更新失败：%s（不影响数据获取）" % exc)
            return []
        if replaced and restart:
            self._info("更新完成，正在重启数据端…")
            try:
                os._exit(0)
            except Exception:
                pass
        return replaced


    # -- 【v0.9.1】热更回滚兜底 ----------------------------------------------

    def health_file(self) -> str:
        return os.path.join(self.base_dir, "update_health.json")

    def health(self) -> Dict[str, Any]:
        try:
            with open(self.health_file(), "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {}

    def _save_health(self, h: Dict[str, Any]) -> None:
        try:
            tmp = self.health_file() + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(h, f, ensure_ascii=False, indent=2)
            os.replace(tmp, self.health_file())
        except Exception:
            pass

    def note_boot_ok(self) -> Dict[str, Any]:
        """面板启动成功 → 清零连续失败计数。"""
        self._save_health({"fails": 0, "bootOkAt": time.strftime("%Y-%m-%d %H:%M:%S")})
        return {"ok": True}

    def note_boot_fail(self, reason: str = "") -> Dict[str, Any]:
        """面板启动失败 → 计数；连续 3 次自动把 .bak-* 覆盖回去。"""
        h = self.health()
        n = int(h.get("fails") or 0) + 1
        self._save_health({"fails": n, "lastReason": str(reason or ""),
                           "lastAt": time.strftime("%Y-%m-%d %H:%M:%S"),
                           "blockVersion": str(h.get("blockVersion") or "")})
        rolled = False
        if n >= MAX_BOOT_FAILS:
            rolled = self.rollback()
        return {"ok": True, "fails": 0 if rolled else n, "rolledBack": rolled}

    def rollback(self) -> bool:
        """把每个文件最近一份 .bak-<时间戳> 覆盖回去，并记下被判坏的版本，
        这样下次 check 不会再把这个版本装回来。"""
        restored: List[str] = []
        for name in ALLOWED_FILES:
            target = os.path.join(self.base_dir, name)
            parent = os.path.dirname(target)
            if not os.path.isdir(parent):
                continue
            prefix = os.path.basename(target) + ".bak-"
            try:
                cands = sorted(x for x in os.listdir(parent) if x.startswith(prefix))
            except Exception:
                continue
            if not cands:
                continue
            try:
                shutil.copy2(os.path.join(parent, cands[-1]), target)
                restored.append(name)
            except Exception:
                pass
        ver = self.last_version or str(self.health().get("lastVersion") or "")
        self._save_health({"fails": 0, "blockVersion": ver,
                           "rolledBackAt": time.strftime("%Y-%m-%d %H:%M:%S"),
                           "restored": restored})
        self._warn("热更回滚完成：恢复 %d 个文件，已屏蔽坏版本 %s" % (len(restored), ver))
        return len(restored) > 0


def make_updater(cfg: Dict[str, Any], base_dir: str,
                 log: Optional[Any] = None) -> CaptureUpdater:
    """按 config.json 造一个更新器。

    auto_update 默认 **false**：自动替换正在运行的代码是有风险的动作，
    必须是用户明确打开（config.json 里 "auto_update": true）。
    """
    upd = CaptureUpdater(
        base_dir=base_dir,
        ws_url=str(cfg.get("ws_url") or ""),
        log=log,
        enabled=bool(cfg.get("auto_update", False)),
    )
    # 【2026-11-24】热更新默认开启；只有回滚坏版本需要冻结客户端时才设 CRM_HOT_UPDATE=0。
    import os as _os
    upd.hot_update_enabled = (_os.environ.get("CRM_HOT_UPDATE") != "0")
    return upd
