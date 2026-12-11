package com.stzb.capture

import android.Manifest
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebSettings
import androidx.core.view.WindowCompat

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var cfg: CaptureConfig
    private var jsBridge: JsBridge? = null
    /** 通知点进来要定位的格子（外壳加载完后消费一次）。 */
    private var pendingLand: Pair<Int, Int>? = null

    /** 【v0.9.1】热更资源健康：连续 3 次加载失败自动删掉 filesDir/web 回退 APK 内置资源 */
    private val bootPrefs by lazy { getSharedPreferences("stzb_web_boot", MODE_PRIVATE) }
    private var usingBuiltinFallback = false
    private val hotWebDir by lazy { java.io.File(filesDir, "web") }

    private fun loadWebPage() {
        val live = java.io.File(hotWebDir, "app.html")
        // 【2026-11-23】热更通道已关闭（服务端 CRM_HOT_UPDATE 未开时一律 410）。
        // 手机里若残留过旧的热更目录 filesDir/web，它会盖掉 APK 内置的新界面
        // （登录入口、绑定同盟这些都看不到），必须做版本比对：
        // 只有热更目录的 version.txt 是数字且严格大于内置版本时才用热更资源。
        // 内置 web-version.txt 因此改为递增整数（原来是一串 hash，无法比较大小）。
        if (!usingBuiltinFallback && live.exists() && hotWebNewerThanBuiltin())
            webView.loadUrl("file://" + live.absolutePath)
        else
            webView.loadUrl("file:///android_asset/app.html")
    }

    /** 热更目录版本是否真的比内置版新（非数字/缺失一律视为不新） */
    private fun hotWebNewerThanBuiltin(): Boolean = try {
        val builtin = assets.open("web-version.txt").use { it.bufferedReader().readText() }.trim()
        val liveFile = java.io.File(hotWebDir, "version.txt")
        val b = builtin.toLongOrNull() ?: Long.MAX_VALUE
        val l = if (liveFile.exists()) (liveFile.readText().trim().toLongOrNull() ?: -1L) else -1L
        l > b
    } catch (e: Throwable) {
        false
    }

    /**
     * 【2026-11-27】装上新安装包后，手机里上一轮热更的目录还在（版本号小于内置版本）。
     * 加载时用的是内置资源没问题，但 webVersion() 会把这个旧版本号报给网页，
     * 网页据此以为「服务端还有新版」，于是刚装完包又提示热更、把内置包里已有的文件
     * 再下一遍 —— 纯粹浪费用户流量。这里在启动时把过期目录清掉，从根上断掉这种状态。
     */
    private fun cleanupStaleHotWeb() {
        if (!hotWebDir.exists()) return
        if (hotWebNewerThanBuiltin()) return
        runCatching { hotWebDir.deleteRecursively() }
        AppLog.log("热更目录版本不高于安装包内置版本，已清理（升级安装包后的残留）")
    }

    /** 供 JsBridge 调用：网页外壳启动成功 → 清零失败计数 */
    fun noteWebBootOk() {
        if (bootPrefs.getInt("fails", 0) != 0)
            bootPrefs.edit().putInt("fails", 0).apply()
    }

    /** 供 JsBridge / WebViewClient 调用：连续失败达到阈值就整体回滚 */
    fun noteWebBootFail(reason: String) {
        if (usingBuiltinFallback || !hotWebDir.exists()) return
        val n = bootPrefs.getInt("fails", 0) + 1
        bootPrefs.edit().putInt("fails", n).putString("last", reason).apply()
        AppLog.err("热更资源加载失败 %d/3：%s".format(n, reason))
        if (n >= 3) {
            runCatching { hotWebDir.deleteRecursively() }
            bootPrefs.edit().putInt("fails", 0)
                .putLong("rolledBack", System.currentTimeMillis()).apply()
            usingBuiltinFallback = true
            runOnUiThread {
                webView.loadUrl("file:///android_asset/app.html")
                toastJs("热更资源连续加载失败，已切回安装包内置版本")
            }
        }
    }

    private val vpnPermission = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { r ->
        if (r.resultCode == RESULT_OK) doStartCapture() else AppLog.err("VPN 权限被拒绝")
    }

    private val notifPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* 通知权限被拒绝也能跑，只是没前台通知 */ }

    /** 悬浮窗权限：用户在设置里选择「系统悬浮窗」时才申请，回来后只记状态，不强推。 */
    private val overlayPermission = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        val granted = Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(this)
        AppLog.log("悬浮窗权限：" + if (granted) "已授权" else "未授权，推送将退回系统通知")
    }

    /**
     * 跳系统悬浮窗授权页。
     *
     * 用户反馈「设置里的悬浮窗权限给不上，设置页面找不到这个软件」：标准
     * ACTION_MANAGE_OVERLAY_PERMISSION + `package:` URI 在部分 ROM（MIUI/EMUI/ColorOS）
     * 上要么跳到「应用信息」二级页（悬浮窗开关藏在「其他权限」里，用户找不到），
     * 要么抛 ActivityNotFound 被静默吞掉（以前 onFailure 只写日志，用户看到的就是
     * 「点了没反应」）。这里按「厂商专页 → 带包名 → 总列表 → 应用详情」四级兜底，
     * 总有一个能落到用户找得到的页面。
     */
    fun requestOverlayPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(this)) return
        val pkgUri = Uri.parse("package:$packageName")
        val tries = ArrayList<Intent>()
        // ① 小米/红米：悬浮窗在「应用信息 → 其他权限 → 显示悬浮窗」
        if (isMiui()) {
            tries.add(Intent("miui.intent.action.APP_PERM_EDITOR").apply {
                putExtra("extra_pkgname", packageName)
                addCategory(Intent.CATEGORY_DEFAULT)
            })
        }
        // ② 原生：直接落到本应用的「显示在其他应用上层」开关
        tries.add(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, pkgUri))
        // ③ 退化：悬浮窗权限总列表（这里能按应用名找到本应用）
        tries.add(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION))
        // ④ 最后兜底：应用详情页（一定有本应用，用户可从这里进「其他权限」）
        tries.add(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri))
        for (it in tries) {
            try { overlayPermission.launch(it); return } catch (e: Throwable) { /* 试下一条 */ }
        }
        AppLog.err("悬浮窗权限申请失败：所有授权页都打不开")
        toastJs("打不开系统授权页，请到「设置 → 应用 → ALLIANCE OPS → 其他权限」里手动开启悬浮窗")
    }

    /** MIUI 判断：系统属性里有 ro.miui.ui.version.name。 */
    private fun isMiui(): Boolean = try {
        val c = Class.forName("android.os.SystemProperties")
        val m = c.getMethod("get", String::class.java)
        !(m.invoke(null, "ro.miui.ui.version.name") as? String).isNullOrBlank()
    } catch (e: Throwable) { false }

    /** 导入电脑端的 data.sqlite：选文件 → 分块塞给网页 → 覆盖本机库后自动重启 */
    private val dbPick = registerForActivityResult(
        ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri == null) { AppLog.log("导入数据库：已取消"); return@registerForActivityResult }
        Thread {
            try {
                val bytes = contentResolver.openInputStream(uri)!!.use { it.readBytes() }
                if (bytes.size < 512 || String(bytes, 0, 15) != "SQLite format 3") {
                    runOnUiThread { toastJs("这不是有效的 data.sqlite 文件") }
                    return@Thread
                }
                val b64 = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
                AppLog.log("导入数据库：${bytes.size / 1024}KB")
                runOnUiThread { pushDbToWeb(b64) }
            } catch (e: Throwable) {
                AppLog.err("导入数据库失败：${e.message}")
                runOnUiThread { toastJs("导入失败：${e.message}") }
            }
        }.start()
    }

    /** 铺路截图：挑一张图片 → 压成 data URL → 回传给网页里的铺路表单。 */
    private val imgPick = registerForActivityResult(
        ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri == null) { roadShot("", ""); return@registerForActivityResult }
        Thread {
            try {
                // 先量尺寸再决定采样率：手机截图动辄 2000+ 像素，原样 base64 有 3~6MB，
                // 跨桥一次性传这么大字符串没必要，服务端也只是存档给人看。
                val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                contentResolver.openInputStream(uri)?.use {
                    android.graphics.BitmapFactory.decodeStream(it, null, bounds)
                }
                var sample = 1
                while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 1280) sample *= 2
                val opt = android.graphics.BitmapFactory.Options().apply { inSampleSize = sample }
                val bmp = contentResolver.openInputStream(uri)?.use {
                    android.graphics.BitmapFactory.decodeStream(it, null, opt)
                }
                if (bmp == null) { runOnUiThread { toastJs("这张图片读不出来") }; return@Thread }
                val out = java.io.ByteArrayOutputStream()
                bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 72, out)
                val b64 = android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
                AppLog.log("铺路截图：${out.size() / 1024}KB（采样 1/${sample}）")
                roadShot("data:image/jpeg;base64,$b64", displayName(uri))
            } catch (e: Throwable) {
                AppLog.err("选图失败：${e.message}")
                runOnUiThread { toastJs("选图失败：${e.message}") }
            }
        }.start()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        // 关闭 edge-to-edge：让系统保留底部导航栏空间，避免 WebView 内容（含底部功能栏）被系统栏遮挡
        WindowCompat.setDecorFitsSystemWindows(window, true)

        cfg = CaptureConfig(this)
        webView = findViewById(R.id.webview)

        val ws: WebSettings = webView.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.allowFileAccess = true
        // 应用内更新后的页面放在 filesDir/web/，需要允许 file:// 页面加载同目录下的 js/ 与图片
        ws.allowFileAccessFromFileURLs = true
        ws.allowUniversalAccessFromFileURLs = true
        ws.loadsImagesAutomatically = true
        ws.cacheMode = WebSettings.LOAD_NO_CACHE
        // 点地提醒的通知点进来时带着坐标：外壳加载完就回显这一格
        val lx = intent?.getIntExtra("land_x", -1) ?: -1
        val ly = intent?.getIntExtra("land_y", -1) ?: -1
        if (lx >= 0 && ly >= 0) pendingLand = Pair(lx, ly)

        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                val p = pendingLand
                if (p != null && url != null &&
                    (url.contains("app.html") || url.contains("/web/"))
                ) {
                    pendingLand = null
                    view?.evaluateJavascript(
                        "window.__landPushHit&&window.__landPushHit(${p.first},${p.second})", null
                    )
                }
            }

            override fun onReceivedError(
                view: WebView?, request: android.webkit.WebResourceRequest?,
                error: android.webkit.WebResourceError?
            ) {
                if (request?.isForMainFrame == true)
                    noteWebBootFail("main-frame ${error?.errorCode ?: -1}")
            }

            @Suppress("OverridingDeprecatedMember")
            override fun onReceivedError(view: WebView?, errorCode: Int,
                                         description: String?, failingUrl: String?) {
                if (failingUrl?.startsWith("file://") == true)
                    noteWebBootFail("legacy $errorCode $description")
            }
        }
        jsBridge = JsBridge(this, webView)
        webView.addJavascriptInterface(jsBridge!!, "STZB")
        // 业务逻辑就在这个 WebView 里跑（assets/local/brain.js），
        // 没有独立进程、没有端口，页面加载完就等于「服务端」已就绪。
        // 应用内更新过就优先加载私有目录里的新页面，否则用 APK 内置资源
        cleanupStaleHotWeb()
        loadWebPage()

        // Android 13+ 申请通知权限（前台服务需要）
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                notifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }

        // 【2026-12-03】悬浮窗权限主动申请（用户反馈「软件不主动申请，设置里也给不上」）。
        // 以前只有用户在设置页手动点「系统悬浮窗」才跳授权页，很多人根本找不到入口；
        // 这里冷启动检查一次，未授权就主动拉起系统页。只在**第一次**冷启动问，
        // 之后用户拒绝过就不再骚扰（设置页里仍可随时手动授权）。
        webView.postDelayed({ askOverlayOnce() }, 1500)
    }

    /**
     * 冷启动主动要一次悬浮窗权限。
     *
     * 为什么不是每次都问：悬浮窗只是「点地提醒」的可选展示方式，不授权也能用系统通知；
     * 每次启动都跳系统设置会被当成骚扰（而且从设置页返回会重走 onCreate 的部分流程）。
     */
    private fun askOverlayOnce() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        if (Settings.canDrawOverlays(this)) return
        val sp = getSharedPreferences("overlay_ask", MODE_PRIVATE)
        if (sp.getBoolean("asked", false)) return
        sp.edit().putBoolean("asked", true).apply()
        requestOverlayPermission()
    }

    /** 供 JsBridge 调用：进入抓包启动流程（先申请 VPN 授权）。 */
    fun startCaptureFlow() {
        requestStart()
    }

    /** 供 JsBridge 调用：选文件导入 data.sqlite。 */
    fun pickDbFileFlow() {
        runCatching { dbPick.launch("*/*") }
            .onFailure { toastJs("无法打开文件选择器：${it.message}") }
    }

    /** 供 JsBridge 调用：打开图片选择器（铺路上报用）。 */
    fun pickImageFlow() {
        runCatching { imgPick.launch("image/*") }
            .onFailure { toastJs("无法打开图片选择器：${it.message}") }
    }

    /** 【v1.5】识别用截图：长边上限 2000（比铺路存档更清晰，OCR 需要细节）。 */
    private val visionPick = registerForActivityResult(
        ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri == null) { visionShot("", ""); return@registerForActivityResult }
        Thread {
            try {
                val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                contentResolver.openInputStream(uri)?.use {
                    android.graphics.BitmapFactory.decodeStream(it, null, bounds)
                }
                var sample = 1
                while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 2000) sample *= 2
                val opt = android.graphics.BitmapFactory.Options().apply { inSampleSize = sample }
                val bmp = contentResolver.openInputStream(uri)?.use {
                    android.graphics.BitmapFactory.decodeStream(it, null, opt)
                }
                if (bmp == null) { runOnUiThread { toastJs("这张图片读不出来") }; return@Thread }
                val out = java.io.ByteArrayOutputStream()
                bmp.compress(android.graphics.Bitmap.CompressFormat.JPEG, 88, out)
                val b64 = android.util.Base64.encodeToString(out.toByteArray(), android.util.Base64.NO_WRAP)
                bmp.recycle()
                visionShot("data:image/jpeg;base64,$b64", displayName(uri))
            } catch (e: Throwable) {
                AppLog.err("识别选图失败：${e.message}")
                runOnUiThread { toastJs("选图失败：${e.message}") }
            }
        }.start()
    }

    /** 供 JsBridge 调用：打开图片选择器（OCR / 图像识别用）。 */
    fun pickVisionImage() {
        runCatching { visionPick.launch("image/*") }
            .onFailure { toastJs("无法打开图片选择器：${it.message}") }
    }

    /** 把选好的截图交回网页：window.__visionShotCb(dataUrl, 文件名)。 */
    private fun visionShot(dataUrl: String, name: String) {
        runOnUiThread {
            runCatching {
                webView.evaluateJavascript(
                    "window.__visionShotCb&&window.__visionShotCb(${org.json.JSONObject.quote(dataUrl)},${org.json.JSONObject.quote(name)})",
                    null
                )
            }
        }
    }

    /** 系统图片选择器给的 content URI 末段往往是 MediaStore ID，取真实文件名给人看。 */
    private fun displayName(uri: android.net.Uri): String {
        val name = runCatching {
            contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull()
        val clean = name?.trim().orEmpty()
        // 相册里截图的 DISPLAY_NAME 常常就是「1000000041.jpg」这种 MediaStore ID，
        // 报给用户不如一句「游戏截图」有用
        if (clean.isEmpty() || clean.substringBeforeLast('.').all { it.isDigit() }) return "游戏截图.jpg"
        return clean
    }

    /** 把选好的截图交回网页：window.__roadShotCb(dataUrl, 文件名)。 */
    private fun roadShot(dataUrl: String, name: String) {
        runOnUiThread {
            runCatching {
                webView.evaluateJavascript(
                    "window.__roadShotCb&&window.__roadShotCb(${org.json.JSONObject.quote(dataUrl)},${org.json.JSONObject.quote(name)})",
                    null
                )
            }
        }
    }

    /** 把 base64 分块喂给网页（一次 8.7MB 的 JS 字符串容易顶住 WebView）。 */
    private fun pushDbToWeb(b64: String) {
        val js = java.lang.StringBuilder()
        js.append("window.__dbImportBegin&&window.__dbImportBegin()")
        webView.evaluateJavascript(js.toString(), null)
        val chunk = 256 * 1024
        var i = 0
        while (i < b64.length) {
            val seg = b64.substring(i, minOf(i + chunk, b64.length))
            webView.evaluateJavascript(
                "window.__dbImportChunk&&window.__dbImportChunk(${org.json.JSONObject.quote(seg)})", null
            )
            i += chunk
        }
        webView.evaluateJavascript("window.__dbImportEnd&&window.__dbImportEnd()", null)
    }

    private fun toastJs(msg: String) {
        runCatching {
            webView.evaluateJavascript("window.__toast&&window.__toast(${org.json.JSONObject.quote(msg)})", null)
        }
    }

    /** 供 JsBridge 调用：停止抓包服务。 */
    fun stopCaptureFlow() {
        stopService(Intent(this, CaptureVpnService::class.java))
        AppStore.running = false
        runCatching { java.io.File(filesDir, CaptureVpnService.HEARTBEAT).delete() }
        AppLog.log("已请求停止")
    }

    /** 供 JsBridge 调用：重载网页（切换运行模式 / 登录站点之后刷新）。 */
    fun reloadWeb() {
        runOnUiThread { webView.post { loadWebPage() } }
    }

    /**
     * 切换屏幕方向：普通模式竖屏，专业模式横屏。
     * manifest 里默认 portrait，这里运行时覆盖；configChanges 已声明，
     * 所以旋转不会重建 WebView，页面状态（抓包队列、已渲染数据）都保留。
     */
    fun applyOrientation(mode: String) {
        requestedOrientation = when (mode) {
            "landscape" -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            "auto" -> ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR
            else -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
        AppLog.log("屏幕方向切换为：$mode")
    }

    private fun requestStart() {
        val prep = VpnService.prepare(this)
        if (prep != null) vpnPermission.launch(prep) else doStartCapture()
    }

    private fun doStartCapture() {
        val i = Intent(this, CaptureVpnService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(i)
        } else {
            startService(i)
        }
        AppStore.running = true
        AppLog.log("正在启动抓包服务…")
    }

    /** 退到后台时立刻把内存库落盘，避免被系统杀掉丢最后几笔数据 */
    override fun onPause() {
        super.onPause()
        runCatching {
            webView.evaluateJavascript(
                "try{window.__localFlush&&window.__localFlush()}catch(e){}", null
            )
        }
    }

    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else super.onBackPressed()
    }

    override fun onDestroy() {
        try { jsBridge?.release() } catch (e: Throwable) {}
        super.onDestroy()
    }
}
