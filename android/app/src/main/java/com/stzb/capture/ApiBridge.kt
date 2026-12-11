package com.stzb.capture

import android.content.Context
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * 后端 HTTP 接口桥。
 *
 * 桌面端（desktop-client/client/api.py）全部功能都走 /api/platform、/game、/api/sim 这三组接口，
 * 这里实现同一套调用方式，让安卓端能复用后端已有的数据与推演引擎，
 * 从而做到与桌面端功能、口径完全一致（而不是在手机上重算一份）。
 *
 * 约定：
 *  - base 由「设置」里的 serverUrl 推出（ws://host:port → http://host:port）
 *  - 认证只认 Authorization: Bearer <token>
 *  - 返回统一包成 {"ok":bool,"status":int,"data":<原始 JSON>,"error":"..."}
 */
class ApiBridge(private val ctx: Context) {

    companion object {
        /** 站点在 Cloudflare 后面时必须伪装成浏览器，否则 403（error 1010）。 */
        const val BROWSER_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    }

    private fun base(): String {
        val raw = CaptureConfig(ctx).serverUrl.trim()
        if (raw.isEmpty()) return ""
        val http = when {
            raw.startsWith("wss://") -> "https://" + raw.removePrefix("wss://")
            raw.startsWith("ws://") -> "http://" + raw.removePrefix("ws://")
            raw.contains("://") -> raw
            // 只写了域名/IP 没写协议：公网站点在 443，按 https 连；
            // 本机/局域网自建后端多半是明文 http。
            else -> if (isLocalHost(raw)) "http://$raw" else "https://$raw"
        }
        return http.trimEnd('/')
    }

    /** host 是否指向本机（回环 / localhost / 局域网 IP）。与桌面端 site.py 同口径。 */
    private fun isLocalHost(hostRaw: String): Boolean {
        val h = hostRaw.trim().lowercase().substringBefore('/').substringBefore(':')
        if (h.isEmpty()) return false
        if (h == "127.0.0.1" || h == "localhost" || h == "::1" || h == "0.0.0.0") return true
        if (h.startsWith("192.168.") || h.startsWith("10.")) return true
        if (h.startsWith("172.")) {
            val seg = h.split(".").getOrNull(1)?.toIntOrNull() ?: return false
            return seg in 16..31
        }
        return false
    }

    /** 服务器根地址（http/https），供前端拼图片等资源链接。 */
    fun serverBase(): String = base()

    /**
     * 发一次请求。params / body 都传 JSON 对象字符串（可为空）。
     * 返回 {"ok":..,"status":..,"data":..} 的 JSON 文本。
     */
    fun request(method: String, path: String, params: String?, body: String?, timeoutSec: Int): String {
        val root = base()
        if (root.isEmpty()) return err("请先在「设置」里填写后端地址", 0)
        var conn: HttpURLConnection? = null
        try {
            var url = root + (if (path.startsWith("/")) path else "/$path")
            // 拼查询串
            if (!params.isNullOrBlank()) {
                val o = JSONObject(params)
                val sb = StringBuilder()
                val it = o.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    val v = o.opt(k)
                    if (v == null || v == JSONObject.NULL) continue
                    val sv = v.toString()
                    if (sv.isEmpty()) continue
                    sb.append(if (sb.isEmpty()) "" else "&")
                    sb.append(URLEncoder.encode(k, "UTF-8"))
                    sb.append("=")
                    sb.append(URLEncoder.encode(sv, "UTF-8"))
                }
                if (sb.isNotEmpty()) url += (if (url.contains("?")) "&" else "?") + sb
            }

            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = method.uppercase()
                connectTimeout = 12000
                readTimeout = timeoutSec.coerceIn(5, 300) * 1000
                setRequestProperty("Accept", "application/json")
                // 站点架在 Cloudflare 后面时，默认的 Dalvik/... UA 会被当爬虫挡掉
                // （403 + error code 1010），所以伪装成普通浏览器。
                setRequestProperty("User-Agent", BROWSER_UA)
                /* 【2026-12-04 强制升级】服务端 release.enforce 靠这两个头判版本：
                 * 低于 minClientVersion 的请求返回 426 CLIENT_TOO_OLD。
                 * 老 APK 不带这两个头 → 服务端按 legacyBlock 处理（只留热更通道）。 */
                setRequestProperty("X-Client-Type", "android")
                setRequestProperty("X-Client-Version", BuildConfig.VERSION_NAME)
                instanceFollowRedirects = true
            }
            val token = CaptureConfig(ctx).token
            if (token.isNotBlank()) conn.setRequestProperty("Authorization", "Bearer $token")

            if (method.uppercase() != "GET" && method.uppercase() != "HEAD") {
                val payload = (if (body.isNullOrBlank()) "{}" else body).toByteArray(Charsets.UTF_8)
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                conn.setFixedLengthStreamingMode(payload.size)
                val out: OutputStream = conn.outputStream
                out.write(payload)
                out.flush()
                out.close()
            }

            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.let {
                BufferedReader(InputStreamReader(it, Charsets.UTF_8)).use { r -> r.readText() }
            } ?: ""

            val o = JSONObject()
            o.put("ok", code in 200..299)
            o.put("status", code)
            val parsed = parseJsonOrText(text)
            if (code in 200..299) {
                o.put("data", parsed ?: JSONObject.NULL)
            } else {
                // 后端错误通常是 {error:"..."} 或 {message:"..."}
                var msg = text.take(300)
                if (parsed is JSONObject) {
                    msg = parsed.optString("error").ifBlank {
                        parsed.optString("message").ifBlank { msg }
                    }
                }
                o.put("error", msg.ifBlank { "HTTP $code" })
                o.put("data", parsed ?: JSONObject.NULL)
            }
            return o.toString()
        } catch (e: Throwable) {
            return err(humanError(e), 0)
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    /** 把常见的网络异常翻译成能指导用户操作的中文。 */
    private fun humanError(e: Throwable): String {
        val m = (e.message ?: "").lowercase()
        val name = e.javaClass.simpleName
        return when {
            m.contains("cleartext") -> "后端地址需要 http://（或改用 https）"
            name.contains("Timeout") || m.contains("timed out") -> "请求超时，检查手机与后端是否同网"
            name.contains("ConnectException") || m.contains("failed to connect") ->
                "连不上后端（${base()}），确认后端已启动、端口放通"
            name.contains("UnknownHost") -> "域名解析失败，检查后端地址是否正确"
            name.contains("SSL") -> "HTTPS 证书校验失败"
            else -> "$name: ${e.message ?: "请求失败"}"
        }
    }

    private fun parseJsonOrText(text: String): Any? {
        val t = text.trim()
        if (t.isEmpty()) return JSONObject()
        return try {
            when {
                t.startsWith("{") -> JSONObject(t)
                t.startsWith("[") -> org.json.JSONArray(t)
                else -> t
            }
        } catch (e: Exception) {
            t
        }
    }

    private fun err(msg: String, status: Int): String =
        JSONObject().put("ok", false).put("status", status).put("error", msg).toString()
}
