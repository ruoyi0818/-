# -*- coding: utf-8 -*-
"""
屏幕识别守护线程
================
数据获取只看得见网络包，看不见玩家「点了哪块地、派了哪一队、什么时候到」。
这里用 game_ocr 把画面变成事件，走数据端已有的上报队列发给站点。

真机流程（按四张标定截图）：
    大地图 → 点地块出「土地面板」（坐标 / 等级 / 守军）
           → 点「出征 / 驻守」进「选队页」（三张卡是三支候选部队，不是一队三人）
           → 选中后进「确认页」（大营/中军/前锋 + 行军时长 + 到达时刻）
           → 点确认页的出征键回到大地图 —— 这一刻才上报一条指令
    大地图上的红色「同盟|玩家」横幅 + 倒计时 = 敌方行军条，连兵种图标一起上报

只在画面发生变化时才做 OCR（整屏识别要 5~7 秒，逐帧跑会把 CPU 吃满），
识别不到就什么也不报，绝不拿猜测值冒充真实操作。
注意：中途按「取消」退出确认页，画面和真出征一样，这里无法区分，会多报一条。
"""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import io
import threading
import time
from typing import Any, Callable, Dict, List, Optional

import game_ocr
import screen_target


def _now_text() -> str:
    return dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _fingerprint(image) -> str:
    small = image.convert("L").resize((64, 64))
    return hashlib.md5(small.tobytes()).hexdigest()


class ScreenWatcher:
    """一次只跑一个；start/stop 由数据端界面控制。"""

    def __init__(self, cfg: Dict[str, Any], bus, emit: Callable[[Dict[str, Any]], None]) -> None:
        self.cfg = cfg
        self.bus = bus
        self.emit = emit
        self.running = False
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()

        self.frames = 0
        self.ocr_runs = 0
        self.events = 0
        self.errors = 0
        self.last_error = ""
        self.last_page = ""
        self.last_boxes: List[Dict[str, Any]] = []
        self.last_result: Dict[str, Any] = {}
        self._last_fp = ""
        self._preview = ""
        self._pending_land: Dict[str, Any] = {}
        self._pending_team: Dict[str, Any] = {}
        self._pending_kind = ""
        self._last_march: Dict[str, Any] = {}
        self._dispatch_open = False
        self._seen_actions: Dict[str, float] = {}
        self._seen_enemies: Dict[str, float] = {}
        self._seen_teams: Dict[str, Dict[str, Any]] = {}
        self._seen_builds: Dict[str, Dict[str, Any]] = {}
        # 框选时先压住识别，遮罩层不能被当成游戏画面
        self._hold = threading.Event()
        self._reset_fp = threading.Event()
        self.recent: List[Dict[str, Any]] = []

    # -- 生命周期 -----------------------------------------------------------

    @property
    def holding(self) -> bool:
        return self._hold.is_set()

    def hold(self) -> None:
        """框选 / 选窗口期间暂停抓帧。"""
        self._hold.set()

    def release(self) -> None:
        self._hold.clear()
        self._reset_fp.set()

    def invalidate(self) -> None:
        """目标变了，下一轮强制重新 OCR，不拿旧画面的指纹做比较。"""
        self._reset_fp.set()

    def start(self) -> Dict[str, Any]:
        if self.running:
            return {"ok": True, "message": "屏幕识别已在运行"}
        probe = game_ocr.health()
        if not probe.get("ok") or not probe.get("available"):
            message = "OCR 服务未就绪：%s" % (probe.get("error") or probe.get("engine") or "无响应")
            self.bus.error("屏幕识别", message)
            return {"ok": False, "message": message}
        self._stop.clear()
        self.running = True
        self._thread = threading.Thread(target=self._loop, name="screen-watch", daemon=True)
        self._thread.start()
        label = screen_target.describe(self.cfg).get("label") or "整屏"
        self.bus.info("屏幕识别", "已开始识别（%s，间隔 %sms）"
                      % (label, int(self.cfg.get("screen_poll_ms") or 1200)))
        return {"ok": True, "message": "屏幕识别已启动"}

    def stop(self) -> Dict[str, Any]:
        if not self.running:
            return {"ok": True, "message": "屏幕识别未在运行"}
        self.bus.info("屏幕识别", "正在停止 …")
        self._stop.set()
        self.running = False
        return {"ok": True, "message": "屏幕识别已停止"}

    # -- 主循环 -------------------------------------------------------------

    def _loop(self) -> None:
        last_fp = ""
        try:
            while not self._stop.is_set():
                if self._hold.is_set():
                    last_fp = ""
                    self._stop.wait(0.2)
                    continue
                if self._reset_fp.is_set():
                    self._reset_fp.clear()
                    last_fp = ""
                poll = max(400, int(self.cfg.get("screen_poll_ms") or 1200))
                started = time.time()
                target = screen_target.resolve(self.cfg)
                if target.get("error"):
                    self.errors += 1
                    self.last_error = str(target.get("error"))[:200]
                    new_fp = last_fp
                    if self.errors % 10 == 1:
                        self.bus.warn("屏幕识别", "%s：%s"
                                      % (target.get("label") or "识别目标", self.last_error))
                else:
                    try:
                        ok = self._tick(target.get("region"), last_fp)
                        new_fp = self._last_fp
                        if ok:
                            self.last_error = ""
                    except Exception as exc:
                        self.errors += 1
                        self.last_error = str(exc)[:200]
                        new_fp = last_fp
                        if self.errors % 10 == 1:
                            self.bus.warn("屏幕识别", "本轮识别失败：%s" % self.last_error)
                wait = max(0.2, poll / 1000.0 - (time.time() - started))
                self._stop.wait(wait)
                if new_fp != last_fp:
                    last_fp = new_fp
        finally:
            self.running = False
            self.bus.info("屏幕识别", "识别线程已退出（累计事件 %d 个）" % self.events)

    def _tick(self, region: Optional[tuple], last_fp: str) -> bool:
        png, image, _size = game_ocr.grab(region)
        fp = _fingerprint(image)
        self.frames += 1
        self._last_fp = fp
        if fp == last_fp:
            return True  # 画面没变，不重复烧 CPU
        # 文字识别与图像识别都直接调用独立识别服务（POST /api/vision/analyze）：
        # 一次请求即返回带颜色标注的 boxes 与 page 结构化结论，不再在本地跑解析。
        # 老版本服务没有 analyze 端点时，analyze_or_fallback 自动退回本地解析。
        res, boxes, page = game_ocr.analyze_or_fallback(png, image)
        if not res.get("ok"):
            self.errors += 1
            self.last_error = str(res.get("error") or "识别服务无结果")[:200]
            return False
        self.ocr_runs += 1
        self._preview = self._make_preview(image, boxes)
        with self._lock:
            self.last_boxes = boxes[:200]
        page = page or {}
        self.last_page = page.get("page", "")
        self.last_result = page
        self._absorb(page)
        return True

    def _make_preview(self, image, boxes: List[Dict[str, Any]]) -> str:
        try:
            small = image.convert("RGB")
            if small.width > 900:
                small = small.resize((900, int(small.height * 900 / small.width)))
            buf = io.BytesIO()
            small.save(buf, format="JPEG", quality=62)
            return base64.b64encode(buf.getvalue()).decode("ascii")
        except Exception:
            return ""

    # -- 状态机 -------------------------------------------------------------

    def _absorb(self, page: Dict[str, Any]) -> None:
        kind = page.get("page") or "map"
        land = page.get("land") or {}
        team = page.get("team") or {}
        march = page.get("march") or {}

        if land.get("x") is not None:
            fresh = {k: v for k, v in land.items() if v not in (None, "", [])}
            if (self._pending_land or {}).get("x") != land.get("x") or \
               (self._pending_land or {}).get("y") != land.get("y"):
                self._pending_land = dict(fresh)   # 换了地块，别把上一块的守军信息带过去
            else:
                self._pending_land.update(fresh)   # 选队/确认页只剩坐标，地名守军要留着
            self._pending_land["at"] = _now_text()

        if march.get("arriveClock") or march.get("marchSeconds") is not None:
            self._last_march = {k: v for k, v in march.items() if v not in (None, "")}
            self._last_march["at"] = _now_text()

        # 真机流程是 大地图 → 土地面板 → 选队页 → 确认页 → 大地图。
        # 选队页那三张卡是玩家的三支「候选部队」，只有确认页的 大营/中军/前锋 才是真正出征的这一队，
        # 所以队伍只在确认页取；页面一关（回到大地图或土地面板）就当作命令已下达，把最后一刻的值上报。
        if kind in ("pick", "confirm"):
            self._dispatch_open = True
            self._pending_kind = ("驻守" if page.get("hasGarrison") and not page.get("hasDispatch")
                                  else "出征")
            if kind == "confirm" and team.get("heroCount"):
                self._pending_team = team
        elif self._dispatch_open:
            action = self._pending_kind or "出征"
            self._dispatch_open = False
            self._fire_action(action)

        for enemy in page.get("enemies") or []:
            self._fire_sighting(enemy)

        for card in page.get("teams") or []:
            self._fire_team(card)

        for build in page.get("builds") or []:
            self._fire_build(build, kind)

    def _fire_action(self, action: str) -> None:
        team = self._pending_team or {}
        land = self._pending_land or {}
        heroes = team.get("heroes") or []
        if not heroes:
            return
        names = "/".join(h["name"] for h in heroes)
        key = "%s|%s|%s|%s" % (action, land.get("x"), land.get("y"), names)
        now = time.time()
        if now - self._seen_actions.get(key, 0) < 60:
            return
        self._seen_actions = {k: v for k, v in self._seen_actions.items() if now - v < 600}
        self._seen_actions[key] = now
        payload = {
            "action": action,
            "x": land.get("x"),
            "y": land.get("y"),
            "landLevel": land.get("level"),
            "landKind": land.get("kind") or "",
            "landName": land.get("name") or "",
            "garrisonLevel": land.get("garrisonLevel"),
            "garrisonTroops": land.get("garrisonTroops"),
            "heros": [{k: v for k, v in h.items() if k != "raw"} for h in heroes[:3]],
            "troop": team.get("troop") or "",
            "totalTroops": team.get("totalTroops"),
            "arriveClock": self._last_march.get("arriveClock") or "",
            "arriveTime": self._last_march.get("arriveTime") or "",
            "marchSeconds": self._last_march.get("marchSeconds"),
            "marchDistance": self._last_march.get("marchDistance"),
            "enemyTroops": self._last_march.get("enemyTroops") or land.get("garrisonTroops"),
            "timeStr": _now_text(),
            "snapDate": dt.datetime.now().strftime("%Y-%m-%d"),
        }
        self._push("marchAction", payload,
                   "识别到 %s：%s → %s(%s,%s) Lv.%s 守军%s 到达 %s 行军 %s"
                   % (action, names, payload["landName"] or "地块", payload["x"], payload["y"],
                      payload["landLevel"] if payload["landLevel"] is not None else "?",
                      payload["garrisonTroops"] if payload["garrisonTroops"] is not None else "?",
                      payload["arriveClock"] or "?",
                      self._fmt_dur(payload["marchSeconds"])))
        self._pending_team = {}

    def _fire_sighting(self, enemy: Dict[str, Any]) -> None:
        name = str(enemy.get("player") or enemy.get("text") or "").strip()
        if not name:
            return
        now = time.time()
        if now - self._seen_enemies.get(name, 0) < 180:
            return
        self._seen_enemies = {k: v for k, v in self._seen_enemies.items() if now - v < 1800}
        self._seen_enemies[name] = now
        alliance = str(enemy.get("alliance") or "")[:40]
        troop = str(enemy.get("troop") or "")
        countdown = enemy.get("countdown")
        self._push("enemySighting", {
            "playerName": name[:40],
            "allianceName": alliance,
            "hero": enemy.get("hero") or "",
            "troop": troop,
            "troopFrom": enemy.get("troopFrom") or "",
            "countdown": countdown,
            "screenX": enemy.get("x"),
            "screenY": enemy.get("y"),
            "timeStr": _now_text(),
            "snapDate": dt.datetime.now().strftime("%Y-%m-%d"),
        }, "敌方动向：%s%s%s%s" % (name,
                                   "（同盟 %s）" % alliance if alliance else "",
                                   " %s" % troop if troop else "",
                                   " 还有 %s" % self._fmt_dur(countdown) if countdown else ""))

    def _fire_team(self, card: Dict[str, Any]) -> None:
        """队伍卡上报：状态变了、倒计时跳了 8 秒以上、或者隔了一段时间再确认一次。
        待命/停留没有倒计时，五分钟补报一次就够了。"""
        status = str(card.get("status") or "")
        if not status:
            return
        key = str(card.get("hero") or card.get("name") or "").strip()
        if not key:
            return
        now = time.time()
        countdown = card.get("countdown")
        prev = self._seen_teams.get(key) or {}
        if prev:
            gap = now - float(prev.get("at") or 0)
            if gap < 5:
                return
            if prev.get("status") == status:
                if countdown is not None and prev.get("countdown") is not None:
                    if abs(int(countdown) - int(prev["countdown"])) < 8 and gap < 45:
                        return
                elif gap < (300 if status in ("待命", "停留") else 45):
                    return
        self._seen_teams[key] = {"status": status, "countdown": countdown, "at": now}
        if len(self._seen_teams) > 40:
            self._seen_teams = {k: v for k, v in self._seen_teams.items()
                                if now - float(v.get("at") or 0) < 3600}
        self._push("teamStatus", {
            "name": card.get("name") or key,
            "hero": card.get("hero") or "",
            "status": status,
            "countdown": countdown,
            "index": card.get("index"),
            "iconScore": card.get("iconScore"),
            "page": "map",
            "timeStr": _now_text(),
            "snapDate": dt.datetime.now().strftime("%Y-%m-%d"),
        }, "队伍 %s：%s%s" % (card.get("hero") or card.get("name") or "?",
                             status,
                             " 还有 %s" % self._fmt_dur(countdown) if countdown else ""))

    def _fire_build(self, card: Dict[str, Any], page: str) -> None:
        """建设倒计时：第一次识别到就报，之后倒计时跳了 8 秒以上或隔一分钟再确认一次。"""
        name = str(card.get("name") or "").strip()
        countdown = card.get("countdown")
        if not name or countdown is None or int(countdown) <= 0:
            return
        now = time.time()
        prev = self._seen_builds.get(name) or {}
        if prev:
            gap = now - float(prev.get("at") or 0)
            if gap < 5:
                return
            if prev.get("countdown") is not None and \
               abs(int(countdown) - int(prev["countdown"])) < 8 and gap < 60:
                return
        self._seen_builds[name] = {"countdown": int(countdown), "at": now}
        if len(self._seen_builds) > 40:
            self._seen_builds = {k: v for k, v in self._seen_builds.items()
                                 if now - float(v.get("at") or 0) < 3600}
        level = card.get("level")
        self._push("buildStatus", {
            "name": name,
            "level": level,
            "countdown": int(countdown),
            "kind": card.get("kind") or "building",
            "page": page,
            "timeStr": _now_text(),
            "snapDate": dt.datetime.now().strftime("%Y-%m-%d"),
        }, "建设 %s%s：还有 %s" % (name,
                                   " Lv.%s" % level if level is not None else "",
                                   self._fmt_dur(countdown)))

    @staticmethod
    def _fmt_dur(seconds: Any) -> str:
        if seconds is None:
            return "未知"
        seconds = int(seconds)
        return "%02d:%02d:%02d" % (seconds // 3600, seconds % 3600 // 60, seconds % 60)

    def _push(self, kind: str, payload: Dict[str, Any], note: str) -> None:
        payload["kind"] = kind
        payload["note"] = note
        with self._lock:
            self.events += 1
            self.recent.insert(0, {"kind": kind, "note": note, "time": _now_text(),
                                   "data": payload})
            del self.recent[40:]
        try:
            self.emit({"type": kind, "data": payload})
        except Exception as exc:
            self.bus.error("屏幕识别", "上报失败：%s" % exc)
            return
        self.bus.info("屏幕识别", note)

    # -- 给界面用 -----------------------------------------------------------

    def capture_once(self) -> Dict[str, Any]:
        """手动识别一次（标定区域用），不改变状态机、不上报。"""
        target = screen_target.resolve(self.cfg)
        if target.get("error"):
            return {"ok": False, "error": target["error"],
                    "target": screen_target.describe(self.cfg)}
        region = target.get("region")
        png, image, size = game_ocr.grab(region)
        res, boxes, page = game_ocr.analyze_or_fallback(png, image)
        if not res.get("ok"):
            return {"ok": False, "error": res.get("error") or "识别服务无结果",
                    "target": screen_target.describe(self.cfg)}
        return {
            "ok": True,
            "screen": {"w": size[0], "h": size[1]},
            "region": region,
            "target": screen_target.describe(self.cfg),
            "elapsed": res.get("elapsed"),
            "quality": res.get("quality", ""),
            "vision": bool(res.get("capabilities")),
            "page": page or {},
            "boxes": [{k: b.get(k) for k in ("text", "score", "x", "y", "w", "h", "color")}
                      for b in boxes[:120]],
            "preview": self._make_preview(image, boxes),
        }

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            recent = list(self.recent[:12])
            boxes = list(self.last_boxes[:60])
        return {
            "running": self.running,
            "frames": self.frames,
            "ocrRuns": self.ocr_runs,
            "events": self.events,
            "errors": self.errors,
            "lastError": self.last_error,
            "lastPage": self.last_page,
            "lastResult": {k: v for k, v in self.last_result.items() if k != "enemies"},
            "enemies": (self.last_result or {}).get("enemies") or [],
            "pendingLand": self._pending_land,
            "pendingTeam": self._pending_team,
            "lastMarch": self._last_march,
            "recent": recent,
            "boxes": boxes,
            "preview": self._preview,
            "region": str(self.cfg.get("screen_region") or ""),
            "target": screen_target.describe(self.cfg),
            "holding": self._hold.is_set(),
            "pollMs": int(self.cfg.get("screen_poll_ms") or 1200),
        }
