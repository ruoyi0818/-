package com.stzb.capture

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * 【v1.5】客户端内置的离线中文文字识别引擎。
 *
 * 安卓设备没有 PC 上的 127.0.0.1:8123 独立识别服务，所以这里用 ML Kit 的
 * bundled 中文模型在设备本地跑 OCR；输出刻意做成与独立服务 /api/vision/ocr
 * 完全同形状（ok / width / height / boxes[{text,score,x,y,w,h}]），
 * js/vision.js 拿到 boxes 后统一做颜色标注与结构化页面解析。
 *
 * 模型随 APK 打包，首次调用加载约 1~2 秒，全程不联网、不上传图片。
 */
object VisionOcr {

    private val recognizer by lazy {
        TextRecognition.getClient(ChineseTextRecognizerOptions.Builder().build())
    }

    fun health(): String = try {
        JSONObject()
            .put("ok", true)
            .put("engine", "mlkit-chinese")
            .put("quality", "high")
            .put("offline", true)
            .put("capabilities", JSONArray(listOf("ocr", "colors", "layout", "structure")))
            .toString()
    } catch (e: Throwable) {
        fail(e.message ?: "识别引擎不可用")
    }

    /** dataUrl 支持 "data:image/...;base64,xxx" 或纯 base64 字符串。 */
    fun recognize(dataUrl: String): String {
        var bmp: Bitmap? = null
        var scaledBmp: Bitmap? = null
        return try {
            val b64 = if (dataUrl.contains(",")) dataUrl.substringAfter(",") else dataUrl
            val bytes = Base64.decode(b64, Base64.NO_WRAP)
            bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                ?: return fail("图片解码失败，请换一张截图")
            // 超大图先降采样，避免 ML Kit 在手机上 OOM（长边封顶 2000px）
            val scaled = downscale(bmp, 2000)
            scaledBmp = scaled
            val image = InputImage.fromBitmap(scaled, 0)
            val text = Tasks.await(recognizer.process(image), 90, TimeUnit.SECONDS)

            val boxes = JSONArray()
            for (block in text.textBlocks) {
                for (line in block.lines) {
                    val r = line.boundingBox ?: continue
                    val o = JSONObject()
                        .put("text", line.text)
                        .put("score", 0.9)
                        .put("x", r.left.toDouble())
                        .put("y", r.top.toDouble())
                        .put("w", r.width().toDouble())
                        .put("h", r.height().toDouble())
                    boxes.put(o)
                }
            }
            // boxes 坐标基于 scaled，若发生缩放要还原到原图像素
            val ratio = bmp.width.toDouble() / scaled.width.toDouble()
            if (ratio != 1.0) {
                for (i in 0 until boxes.length()) {
                    val b = boxes.getJSONObject(i)
                    b.put("x", b.getDouble("x") * ratio)
                    b.put("y", b.getDouble("y") * ratio)
                    b.put("w", b.getDouble("w") * ratio)
                    b.put("h", b.getDouble("h") * ratio)
                }
            }
            JSONObject()
                .put("ok", true)
                .put("width", bmp.width)
                .put("height", bmp.height)
                .put("boxes", boxes)
                .put("engine", "mlkit-chinese")
                .put("quality", "high")
                .put("offline", true)
                .toString()
        } catch (e: Throwable) {
            fail(e.message ?: "识别失败")
        } finally {
            try { if (scaledBmp !== bmp) scaledBmp?.recycle() } catch (_: Throwable) { }
            try { bmp?.recycle() } catch (_: Throwable) { }
        }
    }

    private fun downscale(src: Bitmap, maxSide: Int): Bitmap {
        val longSide = maxOf(src.width, src.height)
        if (longSide <= maxSide) return src
        val scale = maxSide.toDouble() / longSide
        return Bitmap.createScaledBitmap(
            src,
            maxOf(1, (src.width * scale).toInt()),
            maxOf(1, (src.height * scale).toInt()),
            true
        )
    }

    private fun fail(msg: String): String = JSONObject()
        .put("ok", false)
        .put("error", msg)
        .toString()
}
