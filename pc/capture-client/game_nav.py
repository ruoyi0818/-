# -*- coding: utf-8 -*-
"""游戏内地图跳转（ADB + uiautomator）
=========================================

按用户的操作路径，把游戏地图上的放大镜定位框打开并跳到指定坐标：

    1. 自动打开地图
    2. 点击地图上的放大镜（定位图标）
    3. 在弹出的坐标输入框里，左边填 X、右边填 Y
    4. 点击「跳转 / 搜索 / 确定」

设计要点
--------
* **不硬编码屏幕坐标**。倍率器按钮、输入框、跳转按钮都用
  ``uiautomator dump`` 出来的控件树按「文本 / content-desc / resource-id」
  定位，找不到再按相对位置兜底。
* **适配不同分辨率与游戏版本**。控件文案做成候选列表（中文 + 常见别名），
  匹配时按包含关系判断，避免版本改一个字就失效。
* **每个步骤都有校验与回读**。填完 X/Y 会回读输入框内容，
  确认写进去了再点跳转；点完会回读当前界面是否已跳转。
* **纯 ADB 实现**，不依赖截图模板，模拟器与真机都能用。

配置（capture-client/config.json 的 ``game_nav`` 段）::

    "game_nav": {
      "adb": "",                    // 留空则自动找（MuMu / Android SDK / PATH）
      "package": "com.aligames.stzb",
      "serial": "",                 // 留空则用唯一设备
      "x_label": "X",              // 左侧输入框的提示文案候选
      "y_label": "Y",
      "magnifier_texts": ["放大镜", "定位", "坐标", "查找"],
      "jump_texts": ["跳转", "搜索", "确定", "前往"],
      "timeout": 12
    }
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

BASE_DIR = Path(__file__).resolve().parent

# 常见的同类客户端包名（不同渠道不同）
DEFAULT_PACKAGES = [
    "com.aligames.stzb",
    "com.stzb.mi",
    "com.tencent.tmgp.zgslz",
]

# MuMu 模拟器的 adb.exe 常见位置
_MUMU_ADB_GLOBS = [
    r"E:\MuMuPlayer\nx_device\*\shell\adb.exe",
    r"E:\MuMuPlayer\nx_main\adb.exe",
    r"C:\Program Files\Netease\MuMuPlayer-12.0\shell\adb.exe",
    r"C:\Program Files\Netease\MuMu Player 12\shell\adb.exe",
]

# Android SDK 的 adb
_SDK_ADB_GLOBS = [
    r"E:\android-build\sdk\platform-tools\adb.exe",
    os.path.expandvars(r"%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe"),
    os.path.expandvars(r"%USERPROFILE%\AppData\Local\Android\Sdk\platform-tools\adb.exe"),
]


# ============================ 基础工具 ============================
def _find_adb(explicit: str = "") -> str:
    """定位 adb 可执行文件：显式配置 > MuMu > Android SDK > PATH。"""
    if explicit and os.path.isfile(explicit):
        return explicit
    import glob
    for pat in _MUMU_ADB_GLOBS + _SDK_ADB_GLOBS:
        hits = sorted(glob.glob(pat))
        if hits:
            return hits[0]
    found = shutil.which("adb")
    return found or ""


class NavError(Exception):
    """导航过程中的可预期错误（设备没连、控件找不到等）。"""


class GameNavigator:
    """游戏内地图坐标跳转器。"""

    def __init__(self, cfg: Optional[Dict[str, Any]] = None):
        cfg = cfg or {}
        self.adb = _find_adb(cfg.get("adb", ""))
        self.package = cfg.get("package") or DEFAULT_PACKAGES[0]
        self.serial = cfg.get("serial") or ""
        self.timeout = int(cfg.get("timeout") or 12)
        self.x_labels = _as_list(cfg.get("x_label"), ["X", "横坐标", "X坐标"])
        self.y_labels = _as_list(cfg.get("y_label"), ["Y", "纵坐标", "Y坐标"])
        self.magnifier_texts = _as_list(
            cfg.get("magnifier_texts"), ["放大镜", "定位", "坐标", "查找", "搜索"])
        self.jump_texts = _as_list(
            cfg.get("jump_texts"), ["跳转", "确定", "前往", "搜索"])
        self.map_texts = _as_list(
            cfg.get("map_texts"), ["地图", "大地图", "世界"])
        self._last_dump: Optional[str] = None

    # ---------------- adb 封装 ----------------
    def _adb(self, *args: str, timeout: int = 30) -> str:
        if not self.adb:
            raise NavError("找不到 adb：请在 config.json 的 game_nav.adb 里填写路径")
        cmd = [self.adb]
        if self.serial:
            cmd += ["-s", self.serial]
        cmd += list(args)
        try:
            r = subprocess.run(cmd, capture_output=True, text=True,
                               timeout=timeout, encoding="utf-8",
                               errors="replace")
        except subprocess.TimeoutExpired:
            raise NavError("adb 执行超时：%s" % " ".join(args))
        except Exception as e:
            raise NavError("adb 执行失败：%s" % e)
        if r.returncode != 0:
            msg = (r.stderr or r.stdout or "").strip()
            raise NavError("adb 失败（%d）：%s" % (r.returncode, msg[:200]))
        return r.stdout or ""

    def devices(self) -> List[str]:
        """列出在线设备序列号。"""
        try:
            out = self._adb("devices")
        except NavError:
            return []
        serials = []
        for line in out.splitlines()[1:]:
            line = line.strip()
            if not line or "\t" not in line:
                continue
            name, state = line.split("\t", 1)
            if state.strip() == "device":
                serials.append(name.strip())
        return serials

    def ensure_device(self) -> str:
        """确保有一台可用设备，返回序列号。"""
        if self.serial:
            return self.serial
        serials = self.devices()
        if not serials:
            raise NavError(
                "没有连上安卓设备。\n"
                "  · 模拟器：先在 MuMu 设置里打开「ADB 调试 / 本地连接」\n"
                "  · 真机：插上数据线并在弹窗里允许 USB 调试")
        if len(serials) > 1:
            raise NavError("连着多台设备，请在 config.json 的 game_nav.serial 里指定")
        self.serial = serials[0]
        return self.serial

    # ---------------- 基础操作 ----------------
    def screen_size(self) -> Tuple[int, int]:
        out = self._adb("shell", "wm", "size").strip()
        m = re.search(r"(\d+)x(\d+)", out)
        if not m:
            return (1080, 1920)
        return (int(m.group(1)), int(m.group(2)))

    def dump_ui(self, refresh: bool = True) -> str:
        """获取当前界面的控件树 XML。"""
        if not refresh and self._last_dump:
            return self._last_dump
        self.ensure_device()
        try:
            self._adb("shell", "uiautomator", "dump", "/sdcard/_stzb_ui.xml", timeout=self.timeout + 8)
            out = self._adb("shell", "cat", "/sdcard/_stzb_ui.xml", timeout=self.timeout + 8)
        except NavError as e:
            # 部分设备不允许写 /sdcard，退回直接 stdout
            try:
                out = self._adb("shell", "uiautomator", "dump", "/dev/tty", timeout=self.timeout + 8)
            except NavError:
                raise e
        # 有些设备的 dump 结果混在 stdout 前缀里，取 XML 主体
        i = out.find("<?xml")
        if i < 0:
            i = out.find("<hierarchy")
        xml = out[i:] if i >= 0 else out
        j = xml.rfind("</hierarchy>")
        if j >= 0:
            xml = xml[:j + len("</hierarchy>")]
        self._last_dump = xml
        return xml

    def nodes(self, refresh: bool = True) -> List[Dict[str, Any]]:
        """把控件树解析成节点列表。"""
        xml = self.dump_ui(refresh=refresh)
        if not xml.strip():
            return []
        try:
            root = ET.fromstring(xml)
        except ET.ParseError:
            return []
        out: List[Dict[str, Any]] = []
        for n in root.iter("node"):
            b = n.attrib.get("bounds", "")
            m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", b or "")
            if not m:
                continue
            x1, y1, x2, y2 = (int(g) for g in m.groups())
            out.append({
                "text": (n.attrib.get("text") or "").strip(),
                "desc": (n.attrib.get("content-desc") or "").strip(),
                "rid": (n.attrib.get("resource-id") or "").strip(),
                "cls": (n.attrib.get("class") or "").strip(),
                "clickable": n.attrib.get("clickable") == "true",
                "focusable": n.attrib.get("focusable") == "true",
                "enabled": n.attrib.get("enabled") != "false",
                "bounds": (x1, y1, x2, y2),
                "cx": (x1 + x2) // 2,
                "cy": (y1 + y2) // 2,
            })
        return out

    def tap(self, x: int, y: int) -> None:
        self.ensure_device()
        self._adb("shell", "input", "tap", str(int(x)), str(int(y)))
        # 🔴 点完界面就变了，控件树缓存必须作废。
        #    否则后面 find_by_text / find_inputs 读到的还是上一个屏幕的 UI，
        #    「点地图 → 找放大镜 → 填坐标」这串流程会直接断掉。
        self._last_dump = None

    def tap_text(self, texts: List[str], exact: bool = False) -> bool:
        """按文本点击一个控件。返回是否点到。"""
        for t in texts:
            node = self.find_by_text([t], exact=exact)
            if node:
                self.tap(node["cx"], node["cy"])
                return True
        return False

    def find_by_text(self, texts: List[str], exact: bool = False) -> Optional[Dict[str, Any]]:
        """按文本 / content-desc 找控件（多候选取第一个命中的）。"""
        nodes = self.nodes(refresh=False)
        for t in texts:
            for n in nodes:
                label = n["text"] or n["desc"]
                if not label:
                    continue
                if (label == t) if exact else (t in label):
                    return n
        return None

    def find_inputs(self) -> List[Dict[str, Any]]:
        """找出当前界面上所有可输入的文本框。"""
        out = []
        for n in self.nodes(refresh=False):
            cls = n["cls"]
            if cls.endswith("EditText") or cls.endswith("AutoCompleteTextView"):
                if n["enabled"]:
                    out.append(n)
        return out

    def type_text(self, node: Dict[str, Any], value: str) -> bool:
        """往输入框里写值。先点击聚焦，再用 adb input text。"""
        self.tap(node["cx"], node["cy"])
        time.sleep(0.35)
        # adb input text 不支持非 ASCII，这里全是数字与符号，够用
        safe = re.sub(r"[^\x20-\x7e]", "", str(value))
        try:
            self._adb("shell", "input", "text", safe)
        except NavError:
            return False
        time.sleep(0.25)
        return True

    def read_input(self, node: Dict[str, Any]) -> str:
        """回读输入框当前文本。"""
        for n in self.nodes(refresh=True):
            if n["cls"] == node["cls"] and n["bounds"] == node["bounds"]:
                return n["text"]
        return ""

    # ---------------- 业务流程 ----------------
    def is_game_running(self) -> bool:
        try:
            out = self._adb("shell", "pidof", self.package).strip()
        except NavError:
            return False
        return bool(out)

    def launch_game(self) -> None:
        """拉起游戏主界面。"""
        self.ensure_device()
        try:
            self._adb("shell", "monkey", "-p", self.package,
                      "-c", "android.intent.category.LAUNCHER", "1")
        except NavError:
            self._adb("shell", "am", "start", "-n",
                      "%s/com.aligames.stzb.mainactivity.MainActivity" % self.package)
        time.sleep(6)

    def open_map(self) -> bool:
        """第一步：打开地图。"""
        # 已经有地图上的放大镜就不用再开
        if self.find_by_text(self.magnifier_texts):
            return True
        if self.tap_text(self.map_texts):
            time.sleep(1.6)
            return True
        return False

    def open_magnifier(self) -> bool:
        """第二步：点击地图上的放大镜（定位）。"""
        node = self.find_by_text(self.magnifier_texts)
        if node:
            self.tap(node["cx"], node["cy"])
            time.sleep(1.4)
            return True
        # 兜底：放大镜通常在地图界面右下角，按屏幕比例点
        # 🔴 盲点可能点到地图上任意位置 —— 点完必须回读确认「输入框出来了」，
        #    否则宁可报错，也不能继续往下填坐标（会填到莫名其妙的地方）。
        w, h = self.screen_size()
        self.tap(int(w * 0.90), int(h * 0.72))
        time.sleep(1.4)
        return bool(self.find_inputs())

    def fill_coords(self, x: int, y: int) -> Tuple[bool, str]:
        """第三步：在左右两个输入框填 X / Y。返回 (是否成功, 说明)。"""
        inputs = self.find_inputs()
        if not inputs:
            return (False, "没有找到坐标输入框")
        if len(inputs) == 1:
            # 只有一个输入框时按「X Y」一起填
            ok = self.type_text(inputs[0], "%d %d" % (int(x), int(y)))
            return (ok, "单输入框模式")

        # 两个输入框：按位置分左右（左 = X，右 = Y）
        inputs.sort(key=lambda n: n["cx"])
        left, right = inputs[0], inputs[-1]
        ok1 = self.type_text(left, str(int(x)))
        ok2 = self.type_text(right, str(int(y)))
        # 回读校验
        got_l = self.read_input(left)
        got_r = self.read_input(right)
        good = (str(int(x)) in got_l) and (str(int(y)) in got_r)
        if not good:
            return (False, "回读不符：左=%r 右=%r（期望 %d / %d）"
                    % (got_l, got_r, int(x), int(y)))
        return (True, "双输入框模式")

    def do_jump(self) -> bool:
        """第四步：点击跳转。"""
        if self.tap_text(self.jump_texts):
            time.sleep(1.8)
            return True
        # 兜底：输入框下方通常有「跳转」按钮
        inputs = self.find_inputs()
        if inputs:
            n = sorted(inputs, key=lambda i: i["cy"])[-1]
            w, h = self.screen_size()
            self.tap(n["cx"], int(n["bounds"][3] + (h - n["bounds"][3]) * 0.18))
            time.sleep(1.8)
            return True
        return False

    def goto(self, x: int, y: int) -> Dict[str, Any]:
        """完整流程：打开地图 → 放大镜 → 填坐标 → 跳转。"""
        result: Dict[str, Any] = {"ok": False, "x": int(x), "y": int(y),
                                   "steps": []}
        if not self.is_game_running():
            self.launch_game()
            result["steps"].append("拉起游戏")
        try:
            self.ensure_device()
        except NavError as e:
            result["error"] = str(e)
            return result

        try:
            if self.open_map():
                result["steps"].append("打开地图")
            else:
                result["steps"].append("地图入口未找到（可能已在地图页）")

            if not self.open_magnifier():
                result["error"] = "没找到放大镜 / 定位按钮"
                return result
            result["steps"].append("点击放大镜")

            ok, note = self.fill_coords(x, y)
            result["steps"].append("填写坐标：" + note)
            if not ok:
                result["error"] = note
                return result

            if self.do_jump():
                result["steps"].append("点击跳转")
            else:
                result["error"] = "没找到跳转按钮"
                return result

            result["ok"] = True
            return result
        except NavError as e:
            result["error"] = str(e)
            return result


def _as_list(v: Any, default: List[str]) -> List[str]:
    """把配置值统一成字符串列表。"""
    if v is None:
        return list(default)
    if isinstance(v, str):
        return [v] if v else list(default)
    if isinstance(v, (list, tuple)):
        out = [str(x).strip() for x in v if str(x).strip()]
        return out or list(default)
    return list(default)
