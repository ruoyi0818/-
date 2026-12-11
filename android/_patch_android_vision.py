# -*- coding: utf-8 -*-
"""一次性补丁：安卓客户端内置 OCR + 图像识别（保持原换行风格）。"""
from pathlib import Path

BASE = Path(__file__).resolve().parent
MAIN = BASE / "app" / "src" / "main"


def patch(rel, pairs):
    p = MAIN / rel
    raw = p.read_bytes()
    crlf = b"\r\n" in raw
    text = raw.decode("utf-8").replace("\r\n", "\n")
    for old, new in pairs:
        if text.count(old) != 1:
            raise SystemExit("PATCH_MISS %s count=%d : %r" % (rel, text.count(old), old[:120]))
        text = text.replace(old, new, 1)
    p.write_bytes((text.replace("\n", "\r\n") if crlf else text).encode("utf-8"))
    print("PATCHED %s (%s)" % (rel, "CRLF" if crlf else "LF"))


# ------------------------------------------------------------------ JsBridge.kt
patch("java/com/stzb/capture/JsBridge.kt", [
    (
        "    /** 让系统图片选择器挑一张截图，结果走 window.__roadShotCb 回传。 */\n"
        "    @android.webkit.JavascriptInterface\n"
        "    fun pickImage() {\n"
        "        activity.runOnUiThread { activity.pickImageFlow() }\n"
        "    }\n",
        "    /** 让系统图片选择器挑一张截图，结果走 window.__roadShotCb 回传。 */\n"
        "    @android.webkit.JavascriptInterface\n"
        "    fun pickImage() {\n"
        "        activity.runOnUiThread { activity.pickImageFlow() }\n"
        "    }\n\n"
        "    /** 【v1.5】客户端内置离线中文 OCR：返回与独立服务 /api/vision/ocr 同形状的 JSON。 */\n"
        "    @android.webkit.JavascriptInterface\n"
        "    fun ocrRecognize(dataUrl: String): String {\n"
        "        return try { VisionOcr.recognize(dataUrl) }\n"
        "        catch (e: Throwable) { fail(\"OCR 失败：\" + (e.message ?: \"\")) }\n"
        "    }\n\n"
        "    /** 【v1.5】图像识别能力探测（引擎 / 是否离线 / 能力清单）。 */\n"
        "    @android.webkit.JavascriptInterface\n"
        "    fun visionHealth(): String {\n"
        "        return try { VisionOcr.health() }\n"
        "        catch (e: Throwable) { fail(\"识别引擎不可用：\" + (e.message ?: \"\")) }\n"
        "    }\n\n"
        "    /** 【v1.5】挑一张截图给识别页，结果走 window.__visionShotCb 回传。 */\n"
        "    @android.webkit.JavascriptInterface\n"
        "    fun pickImageForVision() {\n"
        "        activity.runOnUiThread { activity.pickVisionImage() }\n"
        "    }\n",
    ),
    (
        '            "js/command-hub.js", "js/command-v2.js",\n',
        '            "js/command-hub.js", "js/command-v2.js", "js/vision.js",\n',
    ),
])

# ------------------------------------------------------------------ MainActivity.kt
patch("java/com/stzb/capture/MainActivity.kt", [
    (
        "    /** 系统图片选择器给的 content URI 末段往往是 MediaStore ID，取真实文件名给人看。 */\n",
        "    /** 【v1.5】识别用截图：长边上限 2000（比铺路存档更清晰，OCR 需要细节）。 */\n"
        "    private val visionPick = registerForActivityResult(\n"
        "        ActivityResultContracts.GetContent()\n"
        "    ) { uri ->\n"
        "        if (uri == null) { visionShot(\"\", \"\"); return@registerForActivityResult }\n"
        "        Thread {\n"
        "            try {\n"
        "                val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }\n"
        "                contentResolver.openInputStream(uri)?.use {\n"
        "                    android.graphics.BitmapFactory.decodeStream(it, null, bounds)\n"
        "                }\n"
        "                var sample = 1\n"
        "                while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 2000) sample *= 2\n"
        "                val opt = android.graphics.BitmapFactory.Options().apply { inSampleSize = sample }\n"
        "                val bmp = contentResolver.openInputStream(uri)?.use {\n"
        "                    android.graphics.BitmapFactory.decodeStream(it, null, opt)\n"
        "                }\n"
        "                if (bmp == null) { runOnUiThread { toastJs(\"这张图片读不出来\") }; return@Thread }\n"
        "                val out = java.io.ByteArrayOutputStream()\n"
        "                bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 88, out)\n"
        "                val b64 = android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)\n"
        "                bmp.recycle()\n"
        "                visionShot(\"data:image/jpeg;base64,$b64\", displayName(uri))\n"
        "            } catch (e: Throwable) {\n"
        "                AppLog.err(\"识别选图失败：${e.message}\")\n"
        "                runOnUiThread { toastJs(\"选图失败：${e.message}\") }\n"
        "            }\n"
        "        }.start()\n"
        "    }\n\n"
        "    /** 供 JsBridge 调用：打开图片选择器（OCR / 图像识别用）。 */\n"
        "    fun pickVisionImage() {\n"
        "        runCatching { visionPick.launch(\"image/*\") }\n"
        "            .onFailure { toastJs(\"无法打开图片选择器：${it.message}\") }\n"
        "    }\n\n"
        "    /** 把选好的截图交回网页：window.__visionShotCb(dataUrl, 文件名)。 */\n"
        "    private fun visionShot(dataUrl: String, name: String) {\n"
        "        runOnUiThread {\n"
        "            runCatching {\n"
        "                webView.evaluateJavascript(\n"
        "                    \"window.__visionShotCb&&window.__visionShotCb(${org.json.JSONObject.quote(dataUrl)},${org.json.JSONObject.quote(name)})\",\n"
        "                    null\n"
        "                )\n"
        "            }\n"
        "        }\n"
        "    }\n\n"
        "    /** 系统图片选择器给的 content URI 末段往往是 MediaStore ID，取真实文件名给人看。 */\n",
    ),
])

# ------------------------------------------------------------------ assets/app.html
VISION_PANEL = '''<!-- 【v1.5】内置 OCR 与图像识别：原生 ML Kit 中文引擎 + 本地图像结构化解析 -->
<div id="visionScreen" style="display:none;position:fixed;inset:0;z-index:9998;background:var(--panel,#fff);overflow:auto;padding:12px">
  <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
    <b style="font-size:15px">OCR 与图像识别</b><span style="flex:1"></span>
    <button id="visionClose" class="mini">返回</button>
  </div>
  <p class="hint tiny">文字识别用客户端内置的离线中文引擎，图像识别再结合原图像素颜色与版式还原出结构化结论。全程在手机本地完成，不联网、不上传图片。</p>
  <div id="visionStatus" class="hint tiny" style="margin:8px 0">正在检测引擎…</div>
  <div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0">
    <button id="visionPick" class="mini">选择图片</button>
    <button id="visionOcr" class="mini">文字识别</button>
    <button id="visionAnalyze" class="mini">图像识别</button>
  </div>
  <div id="visionPreview" style="margin:8px 0"></div>
  <pre id="visionOut" style="white-space:pre-wrap;word-break:break-all;max-height:44vh;overflow:auto;font-size:11px;background:rgba(127,127,127,.08);padding:10px;border-radius:8px"></pre>
</div>

'''

VISION_ENTRY = (
    "'<div id=\"visionEntry\" style=\"margin:8px 0 12px;padding:12px;border-radius:10px;"
    "border:1px solid var(--line,#d9e2de);background:linear-gradient(135deg,#eef7f2,#e3f0ff);cursor:pointer\">'+\n"
    "        '<b style=\"font-size:13px\">◉ OCR 与图像识别</b>'+\n"
    "        '<div class=\"hint tiny\" style=\"margin-top:4px\">客户端内置离线中文识别 + 图像结构化解析 · 点此打开</div></div>'+\n"
    "        "
)

patch("assets/app.html", [
    (
        '  let h=\'<div class="sec"><b>工具</b><i>共 \'+total+\' 项 · 右滑回主页</i></div>\'+\n'
        '        \'<div class="tsearch"><i>⌕</i><input id="toolSearch" type="search" \'+\n',
        '  let h=\'<div class="sec"><b>工具</b><i>共 \'+total+\' 项 · 右滑回主页</i></div>\'+\n'
        '        ' + VISION_ENTRY +
        '\'<div class="tsearch"><i>⌕</i><input id="toolSearch" type="search" \'+\n',
    ),
    (
        "  $('pgTools').innerHTML=h;\n",
        "  $('pgTools').innerHTML=h;\n"
        "  var ve=$('visionEntry'); if(ve) ve.onclick=function(){ window.Vision&&window.Vision.open(); };\n",
    ),
    (
        '<div id="toast" class="toast"></div>\n',
        VISION_PANEL + '<div id="toast" class="toast"></div>\n',
    ),
    (
        '<script src="js/channel.js"></script>\n',
        '<script src="js/channel.js"></script>\n'
        '<!-- 【v1.5】OCR 与图像识别引擎（内置离线中文 OCR + 颜色/版式/结构化解析） -->\n'
        '<script src="js/vision.js"></script>\n',
    ),
])

print("PATCH_ALL_OK")
