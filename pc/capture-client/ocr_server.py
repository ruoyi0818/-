# -*- coding: utf-8 -*-
"""
本地 OCR 服务（RapidOCR）
=========================
只监听 127.0.0.1，只提供两个接口：

    POST /api/ocr        请求体 = 图片原始字节，返回带坐标的文本框
    GET  /api/ocr/health 引擎可用性

数据端启动时会自动拉起本文件（见 client_app.py 的 start_ocr），
战斗模拟器的「截图导入」也直接调用它，两边共用一个引擎实例。
不提供任何静态文件服务，避免把整个目录暴露成 Web 根。
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

MAX_IMAGE_BYTES = 25 * 1024 * 1024
DEFAULT_PORT = 8123

_engine = None
_engine_lock = threading.Lock()
_recognize_lock = threading.Lock()


def ocr_available() -> bool:
    return importlib.util.find_spec("rapidocr_onnxruntime") is not None


def get_engine():
    global _engine
    with _engine_lock:
        if _engine is None:
            from rapidocr_onnxruntime import RapidOCR
            _engine = RapidOCR()
        return _engine


def warm_engine() -> None:
    if not ocr_available():
        return
    try:
        get_engine()
    except Exception:
        pass


def image_size(path: str):
    try:
        import cv2
        image = cv2.imread(path)
        if image is not None:
            return int(image.shape[1]), int(image.shape[0])
    except Exception:
        pass
    return 0, 0


# 高精度预处理：截图文字普遍偏小、对比度低，直接送检丢字多。
# 这里先把图放大到引擎的最佳识别区间，再做灰度拉伸 + 锐化，最后交给引擎。
MIN_SIDE = 960           # 小于这个边长就放大
MAX_SIDE = 2200          # 超过就缩，避免内存与耗时暴涨
TARGET_SIDE = 1600       # 放大目标


def preprocess(path: str):
    """返回 (处理后图片, 缩放比例)。比例用于把识别坐标还原回原图像素。"""
    try:
        import cv2
        import numpy as np
    except Exception:
        return None, 1.0
    image = cv2.imread(path)
    if image is None:
        return None, 1.0

    h, w = image.shape[:2]
    scale = 1.0
    long_side = max(h, w)
    if long_side and long_side < MIN_SIDE:
        scale = min(TARGET_SIDE / float(long_side), 3.0)
    elif long_side and long_side > MAX_SIDE:
        scale = MAX_SIDE / float(long_side)
    if scale != 1.0:
        interp = cv2.INTER_CUBIC if scale > 1 else cv2.INTER_AREA
        image = cv2.resize(image, (int(w * scale), int(h * scale)), interpolation=interp)

    # 灰度世界：保留彩色原图的同时额外做一路增强，两路结果取并集（去重）
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    # 对比度拉伸：把灰度直方图拉到 0~255，浅色文字更清晰
    lo, hi = np.percentile(gray, 2), np.percentile(gray, 98)
    if hi - lo < 20:
        hi = lo + 20
    stretched = cv2.normalize(gray, None, 0, 255, cv2.NORM_MINMAX)
    stretched = cv2.convertScaleAbs(stretched, alpha=1.35, beta=-28)
    # 轻微锐化，笔画边缘更硬
    blur = cv2.GaussianBlur(stretched, (0, 0), 1.1)
    sharp = cv2.addWeighted(stretched, 1.7, blur, -0.7, 0)
    return (image, sharp, scale), scale


def _collect(result, boxes, scale, seen):
    for item in result or []:
        if len(item) < 3:
            continue
        points, text, score = item[0], item[1], item[2]
        try:
            xs = [float(p[0]) for p in points]
            ys = [float(p[1]) for p in points]
        except Exception:
            continue
        text = str(text).strip()
        if not text:
            continue
        try:
            score = float(score)
        except Exception:
            score = 0.0
        # 同一段文字在多路预处理里都会出现，按文本+位置去重
        x, y = min(xs), min(ys)
        key = (text, int(x / 12), int(y / 12))
        if key in seen:
            continue
        seen.add(key)
        boxes.append({
            "text": text,
            "score": round(score, 4),
            "x": round(x / scale, 1),
            "y": round(y / scale, 1),
            "w": round((max(xs) - x) / scale, 1),
            "h": round((max(ys) - y) / scale, 1),
        })


def recognize(path: str):
    """RapidOCR 的四点多边形压成轴对齐矩形，坐标是相对图片左上角的像素。
    高精度模式：原图 + 增强图两路各跑一次，结果合并去重。"""
    with _recognize_lock:
        engine = get_engine()
        prepared, scale = preprocess(path)
        boxes, seen = [], set()
        if prepared is None:
            result, _ = engine(path)
            _collect(result, boxes, 1.0, seen)
        else:
            color, sharp, scale = prepared
            for img in (color, sharp):
                try:
                    result, _ = engine(img)
                except Exception:
                    result = None
                _collect(result, boxes, scale, seen)
    boxes.sort(key=lambda b: (round(b["y"] / 24), b["x"]))
    return boxes


class Handler(BaseHTTPRequestHandler):
    server_version = "StzbOCR/1.0"

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if urlparse(self.path).path == "/api/ocr/health":
            self.send_json({
                "ok": True,
                "engine": "rapidocr",
                "available": ocr_available(),
                "ready": _engine is not None,
            })
            return
        self.send_json({"ok": False, "error": "未知接口"}, 404)

    def do_POST(self):
        if urlparse(self.path).path != "/api/ocr":
            self.send_json({"ok": False, "error": "未知接口"}, 404)
            return
        if not ocr_available():
            self.send_json({
                "ok": False,
                "error": "未安装 OCR 依赖，请运行：python -m pip install rapidocr_onnxruntime",
            }, 503)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            self.send_json({"ok": False, "error": "未收到图片数据"}, 400)
            return
        if length > MAX_IMAGE_BYTES:
            self.send_json({"ok": False, "error": "图片过大，请压缩到 25MB 以内"}, 413)
            return
        started = time.time()
        suffix = ".png" if (self.headers.get("Content-Type") or "").endswith("png") else ".jpg"
        handle, path = tempfile.mkstemp(prefix="stzb-ocr-", suffix=suffix)
        try:
            with os.fdopen(handle, "wb") as file:
                remaining = length
                while remaining > 0:
                    chunk = self.rfile.read(min(remaining, 1024 * 1024))
                    if not chunk:
                        break
                    file.write(chunk)
                    remaining -= len(chunk)
            width, height = image_size(path)
            boxes = recognize(path)
            self.send_json({
                "ok": True,
                "width": width,
                "height": height,
                "boxes": boxes,
                "elapsed": round(time.time() - started, 2),
            })
        except Exception as exc:
            self.send_json({"ok": False, "error": "识别失败：" + str(exc)}, 500)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def send_json(self, payload, status=200):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, fmt, *args):
        print("[ocr] " + (fmt % args), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="本地 OCR 服务")
    parser.add_argument("port", nargs="?", type=int, default=DEFAULT_PORT)
    parser.add_argument("--bind", default="127.0.0.1")
    args = parser.parse_args()
    threading.Thread(target=warm_engine, daemon=True).start()
    httpd = ThreadingHTTPServer((args.bind, args.port), Handler)
    httpd.daemon_threads = True
    print("[ocr] http://%s:%d/api/ocr" % (args.bind, args.port), flush=True)
    print("[ocr] engine: %s" % ("available" if ocr_available() else "missing rapidocr_onnxruntime"), flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
