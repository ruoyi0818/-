package com.stzb.capture

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Base64
import android.webkit.WebView
import androidx.core.content.FileProvider
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 整包（APK）更新器。
 *
 * 为什么需要：原生层（Kotlin / so / 系统服务声明）的改动没法靠 html/js 热更换掉。
 * 这里让客户端直接下载服务端发布的最新安装包并拉起系统安装器，用户不用再去官网找文件。
 *
 * 安全边界（与热更同一条链）：
 *  1) 服务端给 manifest.app 附 RSA 签名，覆盖 versionCode / size / sha256 / url；
 *     验签不通过一律不下载，避免中间人换成木马包；
 *  2) 下载时边写边算 sha256，落盘后再与签名里的值比对，确保装的就是签过名的那个包；
 *  3) 只从 cacheDir/apk 发 FileProvider 的 content:// URI，不暴露任意路径。
 */
object ApkUpdater {
    private const val PREFIX = "STZB-APP-V1"

    /** 与热更清单同一把公钥（deploy/hotupdate_private.pem 的配对公钥，DER/SPKI base64） */
    private const val PUB_DER =
        "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyqoIs593seJYtEYHomzGOBZrdZ7mILTeZQR0SiE7DVfTwfGBZLIEoKBciJ+TObdo1boVo1pA1JO4fFJ/8Rq2ASRGf+FIphkvChwciNPnhd5DFy2WkTCf+wil6ky4ZIp25RHtIWot/CMsjsVq9up4oSZw5eo5/6XGb7JujYgzMVdfSuO3ttyNE+g7osXkOqEl1tdCpqWTxUOS4W4AhVPCXVKmLYQtGILhC0hwASAFrLlctAcXIsl7xYkmc4GGBTPYtvf1kVKbmOFEa28attyIOuqYx6lWwhm08W8XQ9YUBdjgGTj8q7Y9BHHRPLsjd5LFfJfw2uD55FuqhXT+WWQSdQIDAQAB"

    private val client = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(90, TimeUnit.SECONDS)
        .build()
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val running = AtomicBoolean(false)

    /**
     * 【2026-12-02】分段并发下载。
     * 生产机上行只有 ~10Mbps：41MB 的 APK 单连接实测 806KB/s（55 秒），
     * 4 并发也才 1.3MB/s；同样的包放香港 OSS 单连 1.14MB/s、8 并发 2.5MB/s。
     * 所以下载改成多段 Range 并发（服务端 /download/android 会 302 到 OSS，
     * 本地直出也支持单段 Range，两条路都能分段）。
     * 任何一段不是 206 / 出错 → 整个回退单连接重下，绝不把半残包交给安装器。
     */
    private const val SEGMENTS = 12
    private const val SEG_MIN_TOTAL = 8L * 1024 * 1024   // 小于 8MB 不值得分段
    private const val SEG_MIN_LEN = 2L * 1024 * 1024     // 每段至少 2MB

    @Volatile private var current: okhttp3.Call? = null
    private val calls = java.util.Collections.synchronizedList(mutableListOf<okhttp3.Call>())

    /** 当前安装包的版本信息，界面用它判断「服务端给的 versionCode 是否比本机大」 */
    fun packageInfo(act: Activity): String {
        return try {
            val pm = act.packageManager
            val pi = if (Build.VERSION.SDK_INT >= 33) {
                pm.getPackageInfo(act.packageName, android.content.pm.PackageManager.PackageInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION") pm.getPackageInfo(act.packageName, 0)
            }
            val vc = if (Build.VERSION.SDK_INT >= 28) pi.longVersionCode.toInt()
            else @Suppress("DEPRECATION") pi.versionCode
            JSONObject().put("ok", true)
                .put("versionCode", vc)
                .put("versionName", pi.versionName ?: "")
                .put("packageName", act.packageName)
                .put("canInstall", canInstall(act))
                .toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: "读取版本失败").toString()
        }
    }

    fun canInstall(act: Activity): Boolean =
        Build.VERSION.SDK_INT < 26 || act.packageManager.canRequestPackageInstalls()

    fun cancel(): String {
        try { current?.cancel() } catch (e: Throwable) { }
        try { calls.toList().forEach { it.cancel() } } catch (e: Throwable) { }
        return JSONObject().put("ok", true).toString()
    }

    /**
     * 开始下载安装。appJson 即服务端 manifest.app 对象。
     * 返回 ok=true 表示已在后台开始，界面通过 window.__apkProgress 收进度。
     */
    fun start(act: Activity, webView: WebView?, appJson: String): String {
        return try {
            val a = JSONObject(appJson)
            val key = a.optString("key", "android")
            val vc = a.optInt("versionCode", 0)
            val size = a.optLong("size", 0L)
            val sha = a.optString("sha256", "").lowercase()
            val url = a.optString("url", "")
            val sig = a.optString("sig", "")
            val ver = a.optString("versionName", "")

            if (url.isEmpty() || sha.length != 64 || vc <= 0) return err("安装包信息不完整，请稍后重试")
            if (!verifySig(key, vc, size, sha, url, sig)) return err("安装包签名校验失败，已拒绝下载")

            if (!canInstall(act)) {
                // 去系统里开「安装未知应用」；回来后再点一次即可，不做静默引导
                try {
                    act.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + act.packageName)))
                } catch (e: Throwable) { }
                return JSONObject().put("ok", false).put("needPermission", true)
                    .put("error", "请先允许「安装未知应用」，授权后回到应用再点一次更新").toString()
            }
            if (!running.compareAndSet(false, true)) {
                return JSONObject().put("ok", true).put("already", true).put("versionName", ver).toString()
            }

            val base = if (url.startsWith("http")) url else baseOf(act) + url
            val dir = File(act.cacheDir, "apk").apply { mkdirs() }
            val out = File(dir, "client-$vc.apk")
            emit(webView, 0, 0L, size, "download")

            io.execute {
                val tmp = File(dir, out.name + ".part")
                try {
                    val total = if (size > 0) size else probeSize(base)
                    val segs = planSegments(total)
                    var got = 0L
                    if (segs > 1) {
                        got = trySegmented(base, tmp, total, segs, webView)
                        if (got < 0) {
                            // 分段不可用（服务端忽略 Range / 某段出错）→ 清干净重来
                            if (tmp.exists()) tmp.delete()
                            got = singleStream(base, tmp, total, webView)
                        }
                    } else {
                        got = singleStream(base, tmp, total, webView)
                    }
                    if (total > 0 && got != total) throw RuntimeException("下载不完整（" + got + "/" + total + "）")
                    val digest = sha256Of(tmp)
                    if (digest != sha) throw RuntimeException("安装包校验失败（下载不完整或被替换）")
                    if (out.exists()) out.delete()
                    if (!tmp.renameTo(out)) {
                        tmp.copyTo(out, true)
                        tmp.delete()
                    }
                    emit(webView, 100, out.length(), out.length(), "install")
                    main.post { install(act, out, webView) }
                } catch (e: Throwable) {
                    val msg = e.message ?: "下载失败"
                    emit(webView, -1, 0L, 0L, "error:" + msg)
                } finally {
                    current = null
                    try { calls.toList().forEach { it.cancel() } } catch (e: Throwable) { }
                    calls.clear()
                    running.set(false)
                }
            }
            JSONObject().put("ok", true).put("started", true).put("versionName", ver).toString()
        } catch (e: Throwable) {
            err(e.message ?: "启动更新失败")
        }
    }

    /** 分段数：小包单段（分段反而多一轮握手），大包最多 SEGMENTS 段、每段不少于 SEG_MIN_LEN */
    private fun planSegments(total: Long): Int {
        if (total <= 0 || total < SEG_MIN_TOTAL) return 1
        val byLen = (total / SEG_MIN_LEN).toInt()
        return minOf(SEGMENTS, maxOf(2, byLen))
    }

    /** 拿不到 size 时用 Range: bytes=0-0 探一次总长度（比 HEAD 靠谱，CDN 常不回 HEAD） */
    private fun probeSize(url: String): Long {
        return try {
            val call = client.newCall(
                Request.Builder().url(url).header("Range", "bytes=0-0")
                    .header("Accept", "application/octet-stream").build()
            )
            current = call
            call.execute().use { r ->
                val cr = r.header("Content-Range") ?: ""
                val m = Regex("""/(\d+)\s*$""").find(cr)
                if (m != null) m.groupValues[1].toLongOrNull() ?: 0L
                else if (r.code == 200) r.body?.contentLength() ?: 0L else 0L
            }
        } catch (e: Throwable) { 0L } finally { current = null }
    }

    /**
     * 多段 Range 并发下载到 tmp；成功返回总字节数，失败返回 -1（调用方回退单连接）。
     * 任何一段返回非 206 都视为"服务端不支持分段"，整体回退。
     */
    private fun trySegmented(url: String, tmp: File, total: Long, segs: Int, webView: WebView?): Long {
        val chunk = total / segs
        val parts = ArrayList<File>(segs)
        for (i in 0 until segs) {
            val f = File(tmp.parentFile, tmp.name + ".seg" + i)
            if (f.exists()) f.delete()
            parts.add(f)
        }
        val done = java.util.concurrent.atomic.AtomicLong(0L)
        val failed = AtomicBoolean(false)
        // 并发线程各自算百分号会互相覆盖，统一走一个节流器
        val probe = SegProgress(total) { pct, got -> emit(webView, pct, got, total, "download") }
        val latch = java.util.concurrent.CountDownLatch(segs)
        val pool = Executors.newFixedThreadPool(segs)
        try {
            for (i in 0 until segs) {
                val start = i.toLong() * chunk
                val end = if (i == segs - 1) total - 1 else start + chunk - 1
                val target = parts[i]
                pool.execute {
                    try {
                        if (!failed.get()) {
                            val call = client.newCall(
                                Request.Builder().url(url)
                                    .header("Range", "bytes=" + start + "-" + end)
                                    .header("Accept", "application/octet-stream")
                                    .build()
                            )
                            calls.add(call)
                            call.execute().use { resp ->
                                val body = resp.body
                                if (resp.code != 206 || body == null) {
                                    failed.set(true)          // 服务端没按 Range 回 206 → 不支持分段
                                } else {
                                    body.byteStream().use { input ->
                                        target.outputStream().use { fo ->
                                            val buf = ByteArray(64 * 1024)
                                            while (true) {
                                                if (failed.get()) throw RuntimeException("已取消")
                                                val n = input.read(buf)
                                                if (n <= 0) break
                                                fo.write(buf, 0, n)
                                                probe.advance(done.addAndGet(n.toLong()))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    } catch (e: Throwable) {
                        failed.set(true)
                    } finally {
                        latch.countDown()
                    }
                }
            }
            latch.await(15, TimeUnit.MINUTES)
        } catch (e: Throwable) {
            failed.set(true)
        } finally {
            pool.shutdownNow()
        }
        if (failed.get()) { parts.forEach { try { it.delete() } catch (x: Throwable) { } }; return -1L }
        var got = 0L
        try {
            tmp.outputStream().use { fo ->
                for (p in parts) {
                    if (!p.exists()) return -1L
                    p.inputStream().use { it.copyTo(fo, 64 * 1024) }
                    got += p.length()
                }
            }
        } catch (e: Throwable) {
            return -1L
        } finally {
            parts.forEach { try { it.delete() } catch (x: Throwable) { } }
        }
        return if (got == total) got else -1L
    }

    /** 进度节流器：多线程并发累加，只有百分数变化才回调网页 */
    private class SegProgress(private val total: Long, private val onPct: (Int, Long) -> Unit) {
        @Volatile private var lastPct = -1
        fun advance(got: Long) {
            if (total <= 0) return
            val pct = ((got * 100) / total).toInt().coerceIn(0, 99)
            if (pct != lastPct) {
                lastPct = pct
                onPct(pct, got)
            }
        }
    }

    /** 单连接下载（分段不可用时的兜底，也是小包的唯一路径） */
    private fun singleStream(url: String, tmp: File, total0: Long, webView: WebView?): Long {
        val call = client.newCall(
            Request.Builder().url(url).header("Accept", "application/octet-stream").build()
        )
        current = call
        var got = 0L
        var total = total0
        call.execute().use { resp ->
            if (!resp.isSuccessful) throw RuntimeException("下载失败 HTTP " + resp.code)
            val body = resp.body ?: throw RuntimeException("下载内容为空")
            if (total <= 0 && body.contentLength() > 0) total = body.contentLength()
            var lastPct = -1
            body.byteStream().use { input ->
                tmp.outputStream().use { fo ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        fo.write(buf, 0, n)
                        got += n
                        val pct = if (total > 0) ((got * 100) / total).toInt().coerceIn(0, 100) else 0
                        if (pct != lastPct) {
                            lastPct = pct
                            emit(webView, pct, got, total, "download")
                        }
                    }
                }
            }
        }
        return got
    }

    private fun sha256Of(f: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        f.inputStream().use { input ->
            val buf = ByteArray(1 shl 20)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    }

    private fun install(act: Activity, file: File, webView: WebView?) {
        try {
            val uri = FileProvider.getUriForFile(act, act.packageName + ".fileprovider", file)
            val it = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            act.startActivity(it)
            emit(webView, 100, file.length(), file.length(), "launched")
        } catch (e: Throwable) {
            emit(webView, -1, 0L, 0L, "error:" + ("无法打开安装器：" + (e.message ?: "")))
        }
    }

    /** 服务端签名的 payload：STZB-APP-V1|<key>|<versionCode>|<size>|<sha256>|<url> */
    private fun verifySig(key: String, vc: Int, size: Long, sha: String, url: String, sig: String): Boolean {
        if (sig.isEmpty()) return false
        return try {
            val payload = "$PREFIX|$key|$vc|$size|$sha|$url"
            val pub = KeyFactory.getInstance("RSA")
                .generatePublic(X509EncodedKeySpec(Base64.decode(PUB_DER, Base64.DEFAULT)))
            val s = Signature.getInstance("SHA256withRSA")
            s.initVerify(pub)
            s.update(payload.toByteArray(Charsets.UTF_8))
            s.verify(Base64.decode(sig, Base64.DEFAULT))
        } catch (e: Throwable) {
            false
        }
    }

    private fun baseOf(act: Activity): String = try {
        ApiBridge(act).serverBase().trimEnd('/')
    } catch (e: Throwable) { "" }

    private fun emit(webView: WebView?, pct: Int, got: Long, total: Long, stage: String) {
        if (webView == null) return
        val js = "window.__apkProgress&&window.__apkProgress($pct,$got,$total,${JSONObject.quote(stage)})"
        main.post { try { webView.evaluateJavascript(js, null) } catch (e: Throwable) { } }
    }

    private fun err(msg: String): String =
        JSONObject().put("ok", false).put("error", msg).toString()
}
