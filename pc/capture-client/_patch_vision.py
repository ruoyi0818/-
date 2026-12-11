# -*- coding: utf-8 -*-
"""一次性补丁：把识别服务调用与「一键安装」接进数据端（保持原 CRLF/LF 风格）。"""
from pathlib import Path

BASE = Path(__file__).resolve().parent


def patch(path, pairs):
    raw = path.read_bytes()
    crlf = b"\r\n" in raw
    text = raw.decode("utf-8").replace("\r\n", "\n")
    for old, new in pairs:
        if old not in text:
            raise SystemExit("PATCH_MISS in %s:\n%s" % (path.name, old[:200]))
        if text.count(old) != 1:
            raise SystemExit("PATCH_NOT_UNIQUE in %s: %s (count=%d)" % (path.name, old[:80], text.count(old)))
        text = text.replace(old, new, 1)
    out = text.replace("\n", "\r\n") if crlf else text
    path.write_bytes(out.encode("utf-8"))
    print("PATCHED %s (%s)" % (path.name, "CRLF" if crlf else "LF"))


# ---------------------------------------------------------------- client_app.py
patch(BASE / "client_app.py", [
    (
        "from game_updater import make_updater  # noqa: E402\n",
        "from game_updater import make_updater  # noqa: E402\n"
        "import vision_client  # noqa: E402  独立识别服务统一调用层（文字识别 + 图像识别）\n",
    ),
    (
        "    def start_ocr(self) -> Dict[str, Any]:\n"
        "        \"\"\"OCR 引擎：模拟器「截图导入」和屏幕识别共用同一个实例，已在监听就复用。\"\"\"\n"
        "        port = int(self.ocr_port)\n"
        "        if self._port_open(port):\n"
        "            self.bus.info(\"识别服务\", \"%d 端口已在监听，直接复用\" % port)\n"
        "            return {\"ok\": True, \"message\": \"OCR 服务已在运行\"}\n"
        "        script = BASE_DIR / \"ocr_server.py\"\n",
        "    def start_ocr(self) -> Dict[str, Any]:\n"
        "        \"\"\"识别服务：优先复用独立服务；已安装但没跑时交给计划任务托管拉起。\n\n"
        "        数据端内嵌的 ocr_server.py 只作最后兜底（缺 OCR 依赖时只会返回 503），\n"
        "        正常路径是面板「一键安装识别服务」装好的独立服务，无黑框、开机自启。\n"
        "        \"\"\"\n"
        "        port = int(self.ocr_port)\n"
        "        if self._port_open(port):\n"
        "            self.bus.info(\"识别服务\", \"%d 端口已在监听，直接复用\" % port)\n"
        "            return {\"ok\": True, \"message\": \"识别服务已在运行\"}\n"
        "        try:\n"
        "            if vision_client.is_installed():\n"
        "                import subprocess\n"
        "                proc = subprocess.run(\n"
        "                    [\"powershell\", \"-NoProfile\", \"-WindowStyle\", \"Hidden\",\n"
        "                     \"-NonInteractive\", \"-Command\",\n"
        "                     \"Start-ScheduledTask -TaskName 'ALLIANCE OPS-OCR'\"],\n"
        "                    capture_output=True, text=True, timeout=20)\n"
        "                if proc.returncode == 0:\n"
        "                    return {\"ok\": True, \"message\": \"已通过计划任务启动独立识别服务\"}\n"
        "        except Exception:\n"
        "            pass\n"
        "        script = BASE_DIR / \"ocr_server.py\"\n",
    ),
    (
        "    def state(self) -> Dict[str, Any]:\n",
        "    _vision_cache = {\"at\": 0.0, \"data\": {}}\n\n"
        "    def ocr_service_info(self) -> Dict[str, Any]:\n"
        "        \"\"\"面板用：独立识别服务在线状态 / 版本 / 能力 / 随包安装包。5 秒缓存避免拖慢刷新。\"\"\"\n"
        "        now = time.time()\n"
        "        if now - self._vision_cache[\"at\"] < 5 and self._vision_cache[\"data\"]:\n"
        "            return self._vision_cache[\"data\"]\n"
        "        try:\n"
        "            data = vision_client.service_info()\n"
        "        except Exception as exc:\n"
        "            data = {\"ok\": False, \"online\": False, \"error\": str(exc)}\n"
        "        self._vision_cache = {\"at\": now, \"data\": data}\n"
        "        return data\n\n"
        "    def install_ocr_service(self) -> Dict[str, Any]:\n"
        "        \"\"\"一键安装随数据端分发的独立识别服务（文字识别 + 图像识别）。\"\"\"\n"
        "        try:\n"
        "            result = vision_client.install_service()\n"
        "        except Exception as exc:\n"
        "            result = {\"ok\": False, \"message\": \"安装失败：%s\" % exc}\n"
        "        self._vision_cache = {\"at\": 0.0, \"data\": {}}\n"
        "        self.bus.info(\"识别服务\", result.get(\"message\", \"\"))\n"
        "        return result\n\n"
        "    def state(self) -> Dict[str, Any]:\n",
    ),
    (
        "            \"config\": {\n"
        "                \"wsUrl\": self.capture.ws_url,\n",
        "            \"vision\": self.ocr_service_info(),\n"
        "            \"config\": {\n"
        "                \"wsUrl\": self.capture.ws_url,\n",
    ),
    (
        "            if path == \"/api/screen/test\":\n"
        "                return self._json(app.screen.capture_once())\n",
        "            if path == \"/api/screen/test\":\n"
        "                return self._json(app.screen.capture_once())\n"
        "            if path == \"/api/ocr/service-info\":\n"
        "                return self._json(app.ocr_service_info())\n"
        "            if path == \"/api/ocr/install\":\n"
        "                return self._json(app.install_ocr_service())\n",
    ),
])

# ---------------------------------------------------------------- ui/index.html
patch(BASE / "ui" / "index.html", [
    (
        '        <button class="btn" id="btnOcrSvc">识别服务</button>\n',
        '        <button class="btn" id="btnOcrSvc">识别服务</button>\n'
        '        <button class="btn" id="btnInstallOcr">一键安装识别服务</button>\n',
    ),
    (
        "    $('#btnOcrSvc').onclick = async function(){\n",
        "    $('#btnInstallOcr').onclick = async function(){\n"
        "      setNote('正在安装独立识别服务，请在弹出的权限确认中点「是」…');\n"
        "      try {\n"
        "        var r = await post('/api/ocr/install', {});\n"
        "        setNote((r && r.message) || '识别服务安装结束');\n"
        "      } catch(e) { setNote('安装请求失败：' + e); }\n"
        "      setTimeout(refresh, 1200);\n"
        "    };\n"
        "    $('#btnOcrSvc').onclick = async function(){\n",
    ),
])

print("PATCH_ALL_OK")
