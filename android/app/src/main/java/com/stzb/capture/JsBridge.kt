package com.stzb.capture

import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.speech.tts.TextToSpeech
import java.util.Locale
import org.json.JSONArray
import org.json.JSONObject

/**
 * WebView 与 Kotlin 之间的桥：界面里的 HTML/JS 通过 window.STZB 调用这里的方法，
 * 拿到本地抓到的数据、控制抓包、配置后端、触发「重新上传到网页端」。
 *
 * 注意：这些方法是 @JavascriptInterface，由 WebView 的后台线程调用；
 * 涉及 UI（开始/停止抓包）的动作必须切回主线程执行。
 */
class JsBridge(
    private val activity: MainActivity,
    private val webView: android.webkit.WebView? = null
) {

    private val apiBridge by lazy { ApiBridge(activity) }
    private val pool = java.util.concurrent.Executors.newFixedThreadPool(4)
    /** 【v1-plus】紧急指挥语音播报，延迟初始化，避免拖慢 WebView 首屏 */
    private var tts: TextToSpeech? = null
    @Volatile private var ttsReady = false

    private companion object {
        /** 打包时放进去的初始数据库，首次启动灌进 IndexedDB 后就不再读它 */
        const val SEED_ASSET = "local/data.sqlite"
    }

    /**
     * 通用后端请求（复刻桌面端全部功能靠它）。
     * method: GET/POST/PUT/DELETE；params/body: JSON 对象文本，可传空串。
     * 返回 {"ok":bool,"status":int,"data":..,"error":".."}
     */
    @android.webkit.JavascriptInterface
    fun api(method: String, path: String, params: String, body: String, timeoutSec: Int): String {
        return try {
            apiBridge.request(method, path, params, body, timeoutSec.coerceAtLeast(5))
        } catch (e: Throwable) {
            "{\"ok\":false,\"status\":0,\"error\":\"${(e.message ?: "请求失败").replace("\"", "'")}\"}"
        }
    }

    /**
     * 异步版本：立刻返回，结果通过 window.__apiCb(id, json) 回调。
     * 大请求（图鉴 800KB、批量推演上千局）不能占用 JS 线程，否则界面会假死。
     */
    @android.webkit.JavascriptInterface
    fun apiAsync(method: String, path: String, params: String, body: String, timeoutSec: Int, cbId: String) {
        pool.execute {
            val res = try {
                apiBridge.request(method, path, params, body, timeoutSec.coerceAtLeast(5))
            } catch (e: Throwable) {
                "{\"ok\":false,\"status\":0,\"error\":\"${(e.message ?: "请求失败").replace("\"", "'")}\"}"
            }
            val js = "window.__apiCb&&window.__apiCb(${org.json.JSONObject.quote(cbId)},${org.json.JSONObject.quote(res)})"
            activity.runOnUiThread {
                webView?.evaluateJavascript(js, null)
            }
        }
    }

    /** 后端根地址（http://host:port），供前端拼资源链接。 */
    /** 【v1-plus】紧急指挥指令语音播报（系统 TTS，切主线程初始化/播放）。 */
    @android.webkit.JavascriptInterface
    fun speak(text: String): String {
        return try {
            val ctx = activity.applicationContext
            val content = text.take(300)
            activity.runOnUiThread {
                try {
                    if (tts == null) {
                        tts = TextToSpeech(ctx, TextToSpeech.OnInitListener { status ->
                            ttsReady = status == TextToSpeech.SUCCESS
                            try { tts?.language = Locale.SIMPLIFIED_CHINESE } catch (e: Throwable) {}
                            if (ttsReady) speakNow(content)
                        })
                    } else if (ttsReady) speakNow(content)
                } catch (e: Throwable) {}
            }
            JSONObject().put("ok", true).toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: "").toString()
        }
    }
    private fun speakNow(text: String) {
        try { tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "stzb_cmd_voice") } catch (e: Throwable) {}
    }
    /** 由 MainActivity.onDestroy 调用，释放 TTS 引擎 */
    fun release() {
        try { tts?.stop(); tts?.shutdown() } catch (e: Throwable) {}
        tts = null; ttsReady = false
    }

    /**
     * 系统通知统一出口。2026-11-26：拆成 3 个独立渠道 + 独立通知 id，避免互相覆盖：
     *   9001 stzb_command_urgent  同盟紧急指挥指令
     *   9002 stzb_chat_mention    聊天大厅被 @（原来也挤在 9001，和指令互相顶掉）
     *   9501 stzb_land_team       点地自检（点地真实通知是 9100+(x*31+y)%200，
     *                             9199 落在里面会碰撞，改到 9501）
     * 通知 id 在不同渠道间也共享命名空间：NotificationManager.notify(id) 是按 id 覆盖，
     * 渠道不同也照样互相顶。所以必须让各业务 id 段完全不重叠。
     */
    private fun systemNotify(channelId: String, channelName: String, notifId: Int,
                             title: String, body: String, icon: Int): String {
        return try {
            val ctx = activity.applicationContext
            val nm = ctx.getSystemService(android.content.Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
                val ch = android.app.NotificationChannel(channelId, channelName,
                    android.app.NotificationManager.IMPORTANCE_HIGH)
                ch.description = when (channelId) {
                    "stzb_chat_mention" -> "聊天大厅被 @ 或 @全体 时的提醒"
                    "stzb_land_team" -> "点击土地时，提示该格停留/行军中的队伍与武将兵种"
                    else -> "同盟紧急指挥指令"
                }
                ch.enableVibration(true)
                nm.createNotificationChannel(ch)
            }
            val builder = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O)
                android.app.Notification.Builder(ctx, channelId)
            else android.app.Notification.Builder(ctx)
            // 点击通知回到 App，否则用户看到提醒却点不开对应页面
            val intent = android.content.Intent(ctx, MainActivity::class.java).apply {
                addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP)
                putExtra("notifyChannel", channelId)
            }
            val flags = android.app.PendingIntent.FLAG_UPDATE_CURRENT or
                (if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M)
                    android.app.PendingIntent.FLAG_IMMUTABLE else 0)
            val pi = android.app.PendingIntent.getActivity(ctx, notifId, intent, flags)
            val n = builder.setContentTitle(title.ifBlank { "提醒" })
                .setContentText(body)
                .setSmallIcon(icon)
                .setContentIntent(pi)
                .setAutoCancel(true)
                .build()
            nm.notify(notifId, n)
            JSONObject().put("ok", true).toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: "").toString()
        }
    }

    /** 同盟紧急指挥指令（id 9001）。 */
    @android.webkit.JavascriptInterface
    fun notifyUrgent(title: String, body: String): String =
        systemNotify("stzb_command_urgent", "紧急指挥指令", 9001,
            title.ifBlank { "紧急指令" }, body, android.R.drawable.ic_dialog_alert)

    /** 聊天大厅被 @ 提醒（id 9002）。与指挥指令完全隔离，避免后发的把先发的顶掉。 */
    @android.webkit.JavascriptInterface
    fun notifyMention(title: String, body: String): String =
        systemNotify("stzb_chat_mention", "聊天提醒", 9002,
            title.ifBlank { "聊天提醒" }, body, android.R.drawable.ic_dialog_info)

    /**
     * 前端据此真实显示「系统提醒 开/关」：不能只看 JS Bridge 方法在不在。
     * Android 13+ 用户拒绝 POST_NOTIFICATIONS 后 nm.notify 会静默丢弃，
     * 以前前端显示「已开启」是假阳性，用户以为开着其实一条都收不到。
     */
    @android.webkit.JavascriptInterface
    fun getNotificationState(): String = try {
        val ctx = activity.applicationContext
        val nm = ctx.getSystemService(android.content.Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
        val granted = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU)
            ctx.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
                android.content.pm.PackageManager.PERMISSION_GRANTED
        else true
        val chans = JSONObject()
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
            for (id in listOf("stzb_command_urgent", "stzb_chat_mention", "stzb_land_team")) {
                val ch = nm.getNotificationChannel(id)
                chans.put(id, ch != null && ch.importance != android.app.NotificationManager.IMPORTANCE_NONE)
            }
        }
        JSONObject().put("granted", granted)
            .put("enabled", granted)
            .put("channels", chans)
            .toString()
    } catch (e: Throwable) {
        JSONObject().put("granted", false).put("enabled", false)
            .put("error", e.message ?: "").toString()
    }

    /** 土地队伍提醒：外壳的设置页与开关直接用它。 */
    @android.webkit.JavascriptInterface
    fun landTeams(x: Int, y: Int): String = LandWatch.lookupJson(x, y)

    @android.webkit.JavascriptInterface
    fun landStats(): String = LandWatch.statsJson()

    /** 「点了地没提醒」现场诊断：上行包数 + 各编码形态命中数 + 最近小包 hex。 */
    @android.webkit.JavascriptInterface
    fun landDump(): String = LandWatch.dumpJson()

    @android.webkit.JavascriptInterface
    fun landDumpClear(): String {
        LandWatch.dumpClear()
        return JSONObject().put("ok", true).toString()
    }

    /** 旧版开关：只区分「开 = 系统通知 / 关 = 关闭」，新界面请直接用 setLandPushMode。 */
    @android.webkit.JavascriptInterface
    fun setLandNotify(on: Boolean): String = setLandPushMode(if (on) LandWatch.MODE_NOTIFY else LandWatch.MODE_OFF)

    /**
     * 点地推送模式：off（关闭）/ notify（系统通知）/ overlay（系统悬浮窗）。
     * 选悬浮窗时在当前界面申请系统悬浮窗权限，权限没给会自动退回系统通知。
     */
    @android.webkit.JavascriptInterface
    fun setLandPushMode(mode: String): String {
        val m = mode.trim().lowercase()
        val normalized = if (m in listOf(LandWatch.MODE_OFF, LandWatch.MODE_NOTIFY, LandWatch.MODE_OVERLAY))
            m else LandWatch.MODE_OFF
        LandWatch.setMode(normalized)
        if (normalized == LandWatch.MODE_OVERLAY) {
            activity.runOnUiThread { activity.requestOverlayPermission() }
            // 持续显示形态：切过去就先把窗口挂出来，用户能立刻看到「等待点地…」
            if (LandWatch.getDisplay() == OverlayService.DISPLAY_PIN) {
                activity.applicationContext.let { c ->
                    OverlayService.prime(c, OverlayService.DISPLAY_PIN)
                }
            }
        } else {
            // 离开悬浮窗形态时把常驻窗口收掉，别留一个孤儿小窗
            activity.applicationContext.let { c -> OverlayService.dismiss(c) }
        }
        return JSONObject()
            .put("ok", true)
            .put("mode", normalized)
            .put("display", LandWatch.getDisplay())
            .put("enabled", normalized != LandWatch.MODE_OFF)
            .toString()
    }

    @android.webkit.JavascriptInterface
    fun getLandPushMode(): String = LandWatch.getMode()

    /**
     * 悬浮窗形态二级选项：auto=按需弹出（默认，点地才出现）/ pin=持续显示（常驻小窗）。
     * 只在 mode=overlay 时生效；切到 pin 且当前就是悬浮窗形态，会立刻把窗口挂出来。
     */
    @android.webkit.JavascriptInterface
    fun setLandPushDisplay(display: String): String {
        val d = OverlayService.normalizeDisplay(display.trim().lowercase())
        LandWatch.setDisplay(d)
        val ctx = activity.applicationContext
        if (LandWatch.getMode() == LandWatch.MODE_OVERLAY) {
            if (d == OverlayService.DISPLAY_PIN) {
                activity.runOnUiThread { OverlayService.prime(ctx, d) }
            } else {
                OverlayService.dismiss(ctx)
            }
        }
        return JSONObject().put("ok", true).put("display", d).toString()
    }

    @android.webkit.JavascriptInterface
    fun getLandPushDisplay(): String = LandWatch.getDisplay()

    /**
     * 点地推送查询源：personal（只用本机抓的 5028 索引）/ alliance（本地优先+服务端补全）。
     * 每次进软件 JS 弹窗让用户选一次，落盘到 filesDir/land_source.txt 供 :tun 进程读。
     */
    @android.webkit.JavascriptInterface
    fun setLandPushSource(src: String): String {
        val s = src.trim().lowercase()
        val v = if (s == LandWatch.SRC_PERSONAL) LandWatch.SRC_PERSONAL else LandWatch.SRC_ALLIANCE
        LandWatch.setSource(v)
        return JSONObject().put("ok", true).put("source", v).toString()
    }

    @android.webkit.JavascriptInterface
    fun getLandPushSource(): String = LandWatch.getSource()

    /**
     * 悬浮窗展示设置（2026-12-02「悬浮窗显示」页）：过滤开关 + 重点战法。
     * 入参是一段 JSON，字段缺省按默认（过滤全开、不限重点战法）：
     *   {excludeOurs, excludeGarrison, excludeDemolish, excludeSparta, keySkillsOnly, keySkills:[...]}
     */
    @android.webkit.JavascriptInterface
    fun setLandOverlayOptions(json: String): String {
        val cur = LandWatch.getOpts()
        val o = try {
            val j = JSONObject(json.ifBlank { "{}" })
            val ks = ArrayList<String>()
            j.optJSONArray("keySkills")?.let { a ->
                for (i in 0 until a.length()) {
                    val s = a.optString(i, "").trim()
                    if (s.isNotEmpty()) ks.add(s)
                }
            }
            LandWatch.Opts(
                excludeOurs = j.optBoolean("excludeOurs", cur.excludeOurs),
                excludeGarrison = j.optBoolean("excludeGarrison", cur.excludeGarrison),
                excludeDemolish = j.optBoolean("excludeDemolish", cur.excludeDemolish),
                excludeSparta = j.optBoolean("excludeSparta", cur.excludeSparta),
                keySkillsOnly = j.optBoolean("keySkillsOnly", cur.keySkillsOnly),
                keySkills = if (ks.isEmpty()) LandWatch.KEY_SKILLS_DEFAULT else ks
            )
        } catch (e: Throwable) {
            return JSONObject().put("ok", false).put("error", "设置格式不对：${e.message}").toString()
        }
        LandWatch.setOpts(o)
        return JSONObject().put("ok", true).put("opts", landOptsJson(o)).toString()
    }

    @android.webkit.JavascriptInterface
    fun getLandOverlayOptions(): String = landOptsJson(LandWatch.getOpts()).toString()

    private fun landOptsJson(o: LandWatch.Opts): JSONObject {
        val a = org.json.JSONArray()
        o.keySkills.forEach { a.put(it) }
        return JSONObject()
            .put("excludeOurs", o.excludeOurs)
            .put("excludeGarrison", o.excludeGarrison)
            .put("excludeDemolish", o.excludeDemolish)
            .put("excludeSparta", o.excludeSparta)
            .put("keySkillsOnly", o.keySkillsOnly)
            .put("keySkills", a)
    }

    /**
     * 悬浮窗刷新状态。诊断页据此区分两种「没反应」：
     *  - at=0 且 alive=true → 窗口挂着但一次都没画过（消息没到）
     *  - at 一直在变但画面没变 → 画了，是渲染/尺寸问题
     */
    @android.webkit.JavascriptInterface
    fun landOverlayStat(): String {
        val at = OverlayService.lastRenderAt
        return JSONObject()
            .put("alive", OverlayService.windowAlive)
            .put("at", at / 1000)
            .put("x", OverlayService.lastRenderX)
            .put("y", OverlayService.lastRenderY)
            .put("display", LandWatch.getDisplay())
            .toString()
    }

    /** 悬浮窗权限是否已授权：设置页据此显示「未授权，会退回系统通知」。 */
    @android.webkit.JavascriptInterface
    fun getOverlayGranted(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.M || Settings.canDrawOverlays(activity)

    /** 跳系统「显示在其他应用上层」授权页（已授权时本方法什么都不做）。 */
    @android.webkit.JavascriptInterface
    fun openOverlaySettings(): String {
        activity.runOnUiThread { activity.requestOverlayPermission() }
        return JSONObject().put("ok", true).toString()
    }

    /** 自检：手动弹一条样例通知，确认系统通知权限与渠道都正常。 */
    @android.webkit.JavascriptInterface
    fun landNotifyTest(): String {
        // 先确认权限：Android 13+ 拒绝 POST_NOTIFICATIONS 时 nm.notify 静默丢弃，
        // 以前照样返回 ok=true，设置页会骗用户「已发送」，实际什么都没有。
        val st = JSONObject(getNotificationState())
        if (!st.optBoolean("granted", false)) {
            return JSONObject().put("ok", false).put("error", "系统通知权限未开启，无法发送测试通知").toString()
        }
        return try {
            val ctx = activity.applicationContext
            val nm = ctx.getSystemService(android.content.Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
            // 用与 LandWatch 一致的完整渠道配置（描述+振动），不要在这里无参重建一个残废渠道
            LandWatch.ensureChannel(ctx)
            val b = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O)
                android.app.Notification.Builder(ctx, LandWatch.CHANNEL_ID)
            else android.app.Notification.Builder(ctx)
            val pi = android.app.PendingIntent.getActivity(
                ctx, 9501,
                android.content.Intent(ctx, MainActivity::class.java).apply {
                    addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP)
                },
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or
                    (if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M)
                        android.app.PendingIntent.FLAG_IMMUTABLE else 0))
            // 9501：离开点地通知的 9100~9299 段，避免按坐标算出的 id 覆盖自检通知
            nm.notify(
                9501,
                b.setContentTitle("(478,360) 有 1 支队伍")
                    .setContentText("自检：示例玩家[示例盟] · 驻守 · 吕布Lv40(骑兵)")
                    .setStyle(
                        android.app.Notification.BigTextStyle()
                            .bigText("自检：示例玩家[示例盟] · 驻守 · 剩余12分\n" +
                                "吕布Lv40(骑兵)｜战法：一骑当千·Lv10、雄姿英发·Lv9 / " +
                                "张辽Lv38(骑兵)｜战法：—")
                    )
                    .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                    .setContentIntent(pi)
                    .setAutoCancel(true)
                    .build()
            )
            JSONObject().put("ok", true).toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: "").toString()
        }
    }

    @android.webkit.JavascriptInterface
    fun serverBase(): String = apiBridge.serverBase()


    /**
     * 取一批「已抓包但还没写进业务库」的消息。
     * 抓包在 :tun 进程写 capture_msg，页面在主进程消费，这一列 done 就是跨进程交接标记。
     */
    @android.webkit.JavascriptInterface
    fun pullPending(limit: Int): String {
        return try {
            AppStore.store.takePending(limit.coerceAtLeast(1))
        } catch (e: Throwable) {
            AppLog.err("取待入库数据失败：${e.message}")
            "[]"
        }
    }

    /** 页面处理完一批后回调，标记已入库 */
    @android.webkit.JavascriptInterface
    fun markDone(ids: String) {
        try {
            AppStore.store.markDone(ids)
        } catch (e: Throwable) {
            AppLog.err("标记已入库失败：${e.message}")
        }
    }

    /** 还没入库的条数 */
    @android.webkit.JavascriptInterface
    fun pendingCount(): Int {
        return try { AppStore.store.pendingCount() } catch (e: Throwable) { 0 }
    }

    /** 把 base64 内容写到 App 外部文件目录（导出数据库 / 报表用），返回真实路径 */
    @android.webkit.JavascriptInterface
    fun saveFile(b64: String, name: String): String {
        return try {
            val dir = activity.getExternalFilesDir(null) ?: activity.filesDir
            dir.mkdirs()
            val f = java.io.File(dir, name.replace("/", "_"))
            val bytes = android.util.Base64.decode(b64, android.util.Base64.DEFAULT)
            f.writeBytes(bytes)
            AppLog.log("已导出：${f.absolutePath}（${bytes.size / 1024}KB）")
            f.absolutePath
        } catch (e: Throwable) {
            AppLog.err("导出失败：${e.message}")
            ""
        }
    }

    /**
     * 首次启动的初始数据库大小（assets/local/data.sqlite 的字节数）。
     * 没有这个文件就返回 0，App 会自己建一个空库。
     */
    @android.webkit.JavascriptInterface
    fun seedSize(): Long {
        return try {
            val fd = activity.assets.openFd(SEED_ASSET)
            val n = fd.length
            fd.close()
            n
        } catch (e: Throwable) {
            try { activity.assets.open(SEED_ASSET).use { it.available().toLong() } } catch (e2: Throwable) { 0L }
        }
    }

    /** 让系统文件选择器挑一个 data.sqlite，导进来覆盖本机库。 */
    @android.webkit.JavascriptInterface
    fun pickDbFile() {
        activity.runOnUiThread { activity.pickDbFileFlow() }
    }

    /** 让系统图片选择器挑一张截图，结果走 window.__roadShotCb 回传。 */
    @android.webkit.JavascriptInterface
    fun pickImage() {
        activity.runOnUiThread { activity.pickImageFlow() }
    }

    /** 【v1.5】客户端内置离线中文 OCR：返回与独立服务 /api/vision/ocr 同形状的 JSON。 */
    @android.webkit.JavascriptInterface
    fun ocrRecognize(dataUrl: String): String {
        return try { VisionOcr.recognize(dataUrl) }
        catch (e: Throwable) { fail("OCR 失败：" + (e.message ?: "")) }
    }

    /** 【v1.5】图像识别能力探测（引擎 / 是否离线 / 能力清单）。 */
    @android.webkit.JavascriptInterface
    fun visionHealth(): String {
        return try { VisionOcr.health() }
        catch (e: Throwable) { fail("识别引擎不可用：" + (e.message ?: "")) }
    }

    /** 【v1.5】挑一张截图给识别页，结果走 window.__visionShotCb 回传。 */
    @android.webkit.JavascriptInterface
    fun pickImageForVision() {
        activity.runOnUiThread { activity.pickVisionImage() }
    }

    /**
     * 分块读取初始数据库（base64）。
     * 整库 6.5MB 走 base64 是 8.7MB 一个字符串，一次性跨桥容易把 WebView 顶住，
     * 所以按 128KB 一片让 JS 循环取。
     * 注意：assets 里的文件是被压缩的，每片都 skip(offset) 会让总解压量变成 O(n²)，
     * 所以这里把流留住，顺序读；只有发现乱序才重新打开。
     */
    private var seedStream: java.io.InputStream? = null
    private var seedPos = 0L

    @android.webkit.JavascriptInterface
    fun readSeedChunk(offset: Long, length: Int): String {
        return try {
            if (seedStream == null || offset != seedPos) {
                seedStream?.close()
                val s = activity.assets.open(SEED_ASSET)
                if (offset > 0) s.skip(offset)
                seedStream = s
                seedPos = offset
            }
            val buf = ByteArray(length.coerceIn(1, 256 * 1024))
            var read = 0
            while (read < buf.size) {
                val n = seedStream!!.read(buf, read, buf.size - read)
                if (n <= 0) break
                read += n
            }
            seedPos += read
            if (read <= 0) {
                seedStream?.close(); seedStream = null
                ""
            } else {
                android.util.Base64.encodeToString(buf, 0, read, android.util.Base64.NO_WRAP)
            }
        } catch (e: Throwable) {
            try { seedStream?.close() } catch (e2: Throwable) {}
            seedStream = null
            ""
        }
    }

    /** 各类型消息计数 {type: count}。 */
    @android.webkit.JavascriptInterface
    fun getStats(): String {
        val stats = AppStore.store.stats()
        val o = JSONObject()
        for ((k, v) in stats) o.put(k, v)
        return o.toString()
    }

    /** 最近运行日志（供 App 内「日志」页排查抓不到包的问题）。 */
    @android.webkit.JavascriptInterface
    fun getLogs(limit: Int): String {
        return try {
            val n = limit.coerceAtLeast(1)
            val arr = JSONArray()
            for (s in AppLog.recent(n)) arr.put(s)
            // 内置服务（:node 进程）的日志：拍平到同一页，出问题时能直接看到 node 的报错
            try {
                val f = java.io.File(activity.filesDir, "nodeapp/logs/node.log")
                if (f.exists()) {
                    val tail = f.readLines().takeLast((n / 2).coerceAtLeast(20))
                    for (s in tail) arr.put("[node] " + s)
                }
            } catch (e: Exception) { /* 日志缺失不影响主流程 */ }
            arr.toString()
        } catch (e: Exception) {
            "[]"
        }
    }

    /** 按类型分页取消息：返回 [{id, ts, raw}, ...]，raw 是完整消息 JSON。 */
    @android.webkit.JavascriptInterface
    fun getMessages(type: String, limit: Int, offset: Int): String {
        return try {
            AppStore.store.getMessages(type, limit.coerceAtLeast(1), offset.coerceAtLeast(0))
        } catch (e: Exception) {
            "[]"
        }
    }

    /** 最近 N 条（跨类型）。 */
    @android.webkit.JavascriptInterface
    fun getRecent(limit: Int): String {
        return try {
            AppStore.store.getRecent(limit.coerceAtLeast(1))
        } catch (e: Exception) {
            "[]"
        }
    }

    /** 跨类型分页取全部消息（供「全部」浏览）。 */
    @android.webkit.JavascriptInterface
    fun getAll(limit: Int, offset: Int): String {
        return try {
            AppStore.store.getAll(limit.coerceAtLeast(1), offset.coerceAtLeast(0))
        } catch (e: Exception) {
            "[]"
        }
    }

    /** 全文搜索。 */
    @android.webkit.JavascriptInterface
    fun search(q: String, limit: Int): String {
        return try {
            AppStore.store.search(q, limit.coerceAtLeast(1))
        } catch (e: Exception) {
            "[]"
        }
    }

    /** 总览状态：{running, alive, total, serverUrl, token, mode, siteUser}。 */
    @android.webkit.JavascriptInterface
    fun getStatus(): String {
        val o = JSONObject()
        // 抓包服务在 :tun 子进程，本进程的 AppStore.running 只是「我点过开始」，
        // 真正的存活看心跳文件（子进程每 2 秒刷新一次）。
        val alive = isServiceAlive()
        o.put("requested", AppStore.running)
        o.put("alive", alive)
        o.put("running", AppStore.running && alive)
        o.put("total", AppStore.store.countAll())
        val cfg = CaptureConfig(activity)
        o.put("serverUrl", cfg.serverUrl)
        o.put("token", cfg.token)
        o.put("mode", cfg.mode)
        o.put("siteUser", cfg.siteUser)
        return o.toString()
    }

    /** 运行模式：site（连网站服务器）/ local（本机内核）。前端每次取数前都会问一次。 */
    @android.webkit.JavascriptInterface
    fun getMode(): String = CaptureConfig(activity).mode

    /** 切换运行模式。切完要重载页面，前端才知道走哪条路。 */
    @android.webkit.JavascriptInterface
    fun setMode(mode: String): String {
        val cfg = CaptureConfig(activity)
        cfg.mode = if (mode == "local") "local" else "site"
        AppLog.log("运行模式已切到：" + cfg.mode)
        return JSONObject().put("ok", true).put("mode", cfg.mode).toString()
    }

    /**
     * 屏幕方向：普通模式竖屏、专业模式横屏，由网页发起。
     * @JavascriptInterface 跑在 WebView 后台线程，改方向必须回主线程。
     */
    @android.webkit.JavascriptInterface
    fun setOrientation(mode: String): String {
        activity.runOnUiThread { activity.applyOrientation(mode) }
        return JSONObject().put("ok", true).put("mode", mode).toString()
    }

    /**
     * 站点账号密码登录：POST /api/platform/auth/login，成功后把 token 存进配置。
     * 登录后所有业务接口（/game、/api/platform、/api/sim）都带这个 token。
     */
    @android.webkit.JavascriptInterface
    fun loginSite(username: String, password: String): String {
        return loginSiteMode("id-password", username, password)
    }

    /**
     * 【2026-11-21】三种登录方式：
     *   mode = id-password     account = 站内ID/账号/#游戏ID，secret = 密码
     *   mode = email-password  account = 邮箱，secret = 密码
     *   mode = email-code      account = 邮箱，secret = 邮箱验证码
     * 成功后把 token 写进配置，并记下用于显示的账号。
     */
    @android.webkit.JavascriptInterface
    fun loginSiteMode(mode: String, account: String, secret: String): String {
        val m = if (mode in listOf("id-password", "email-password", "email-code")) mode else "id-password"
        val who = account.trim()
        if (who.isEmpty()) return fail(if (m.startsWith("email")) "请填邮箱" else "请填站内ID / 账号")
        if (secret.isEmpty()) return fail(if (m == "email-code") "请填邮箱验证码" else "请填密码")
        val body = JSONObject()
        body.put("mode", m)
        if (m.startsWith("email")) body.put("email", who) else body.put("account", who)
        if (m == "email-code") body.put("emailCode", secret.trim()) else body.put("password", secret)
        val res = try {
            apiBridge.request("POST", "/api/platform/auth/login", "", body.toString(), 25)
        } catch (e: Throwable) {
            return fail("登录请求失败：${e.message}")
        }
        val o = JSONObject(res)
        if (!o.optBoolean("ok")) return fail(o.optString("error", "登录失败"))
        val data = o.optJSONObject("data") ?: return fail("站点没有返回 token")
        val token = data.optString("token", "")
        if (token.isEmpty()) return fail("站点没有返回 token")
        val cfg = CaptureConfig(activity)
        cfg.token = token
        cfg.siteUser = who
        // 【账号隔离】本地库跟着账号走：换了账号就把上一批本机数据清掉，
        // 免得新账号在「队伍查询 / 坐标面板」里看到别人抓的东西。
        var wiped = false
        try { wiped = AppStore.store.claimOwner(who) } catch (e: Throwable) {
            AppLog.err("切换本地数据归属失败：${e.message}")
        }
        if (wiped) AppLog.log("检测到换了站点账号：已清空本机上一位账号的抓取缓存（服务端数据不受影响）")
        AppLog.log("站点登录成功（$m）：$who")
        // 【2026-11-28 补传】通知抓包服务：上报通道换新令牌恢复，
        // 并把未登录期间攒在本机的战报/行军按水位补传上去（不用重启数据获取）。
        try {
            val i = Intent(CaptureVpnService.ACTION_SYNC).setPackage(activity.packageName)
            i.putExtra("mode", "relogin")
            i.putExtra("token", token)
            activity.sendBroadcast(i)
        } catch (e: Throwable) {
            AppLog.err("通知上报通道恢复失败：${e.message}")
        }
        val out = JSONObject().put("ok", true).put("username", who)
        data.optJSONObject("user")?.let { out.put("user", it) }
        return out.toString()
    }

    /** 退出登录：通知站点删掉这个 token，本地也清掉。 */
    @android.webkit.JavascriptInterface
    fun logoutSite(): String {
        val cfg = CaptureConfig(activity)
        if (cfg.token.isNotBlank()) {
            runCatching { apiBridge.request("POST", "/api/platform/auth/logout", "", "{}", 15) }
        }
        cfg.token = ""
        cfg.siteUser = ""
        // 通知抓包服务停传：别再拿这个已经作废的令牌往服务器发数据
        try {
            val i = Intent(CaptureVpnService.ACTION_SYNC).setPackage(activity.packageName)
            i.putExtra("mode", "logout")
            activity.sendBroadcast(i)
        } catch (_: Throwable) { }
        AppLog.log("已退出站点登录")
        return "{\"ok\":true}"
    }

    /** 重载界面（切换模式 / 登录之后刷新用）。 */
    @android.webkit.JavascriptInterface
    fun reloadApp(): String {
        activity.reloadWeb()
        return "{\"ok\":true}"
    }

    /** 【v0.9.1】网页外壳启动成功：告诉原生清零热更失败计数。 */
    @android.webkit.JavascriptInterface
    fun reportWebBootOk(): String {
        activity.noteWebBootOk()
        return "{\"ok\":true}"
    }

    /** 【v0.9.1】网页启动期 JS 异常：累计失败，连续 3 次自动回退内置资源。 */
    @android.webkit.JavascriptInterface
    fun reportWebBootFail(reason: String): String {
        activity.noteWebBootFail(reason ?: "js bootstrap error")
        return "{\"ok\":true}"
    }

    /** 【2026-11-25】整包更新：原生层改动没法靠热更换，由这里下载安装包并拉起系统安装器。 */
    @android.webkit.JavascriptInterface
    fun appPackageInfo(): String = ApkUpdater.packageInfo(activity)

    @android.webkit.JavascriptInterface
    fun installApkUpdate(appJson: String): String = ApkUpdater.start(activity, webView, appJson)

    @android.webkit.JavascriptInterface
    fun cancelApkUpdate(): String = ApkUpdater.cancel()

    /** 应用内更新：当前 Web 资源版本（内置版本 / 已下载版本）。 */
    @android.webkit.JavascriptInterface
    fun webVersion(): String {
        return try {
            val builtin = activity.assets.open("web-version.txt").use { it.bufferedReader().readText() }.trim()
            val live = java.io.File(activity.filesDir, "web/version.txt")
            val hot = if (live.exists()) live.readText().trim() else ""
            // 实际生效的版本：与 MainActivity.loadWebPage 同一口径 ——
            // 只有热更目录版本严格大于内置版本时才用热更资源，否则用的是内置资源。
            // 之前这里无条件报热更目录的版本，装新包后残留的旧目录会让网页以为
            // 「服务端还有新版」，明明内置包已经包含了同样的文件，还要再下一遍。
            val b = builtin.toLongOrNull()
            val h = hot.toLongOrNull()
            val cur = if (b != null && h != null && h <= b) builtin else (hot.ifEmpty { builtin })
            JSONObject().put("ok", true).put("version", cur).put("builtin", builtin)
                .put("hotVersion", hot).toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", true).put("version", "builtin").put("builtin", "builtin").toString()
        }
    }

    /**
     * 应用内热更新：按服务端清单下载 app.html / js / 背景图到私有目录，
     * 之后 MainActivity 与 reloadWeb() 都会优先加载这个目录，无需重装 APK。
     * 首次更新会先把 APK 内置资源完整镜像一份，保证未列入清单的 local/brain.js 等也能加载。
     */
    @android.webkit.JavascriptInterface
    /**
     * 【2026-11-25 加固】热更包签名校验：
     *  1) 用内置公钥验 manifest 签名（version + 每文件 name:sha256），失败一律拒绝；
     *  2) 逐文件下载后比对 sha256，不一致整个更新作废；
     *  3) 先写临时目录，全部成功再原子替换，绝不留半套被篡改的资源。
     */
    fun applyWebUpdate(manifestJson: String): String {
        return try {
            val root = apiBridge.serverBase().trimEnd('/')
            if (root.isEmpty()) return JSONObject().put("ok", false).put("error", "请先在设置里填写站点地址").toString()
            val m = JSONObject(manifestJson)
            val files = m.optJSONArray("files") ?: JSONArray()
            val version = m.optString("version", "")
            val profile = m.optString("profile", "app")
            val sig = m.optString("sig", "")

            // ---- 1) 验签：manifest 被替换/文件清单被改即拒绝（fail-closed）----
            if (sig.isEmpty()) {
                return JSONObject().put("ok", false).put("error", "更新源缺少签名，已拒绝（请更新客户端或联系管理员）").toString()
            }
            val sb = StringBuilder("STZB-HU-V1|").append(version)
            for (i in 0 until files.length()) {
                val it = files.getJSONObject(i)
                sb.append('|').append(it.optString("name", "")).append(':').append(it.optString("sha256", ""))
            }
            val pubDer = android.util.Base64.decode("MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyqoIs593seJYtEYHomzGOBZrdZ7mILTeZQR0SiE7DVfTwfGBZLIEoKBciJ+TObdo1boVo1pA1JO4fFJ/8Rq2ASRGf+FIphkvChwciNPnhd5DFy2WkTCf+wil6ky4ZIp25RHtIWot/CMsjsVq9up4oSZw5eo5/6XGb7JujYgzMVdfSuO3ttyNE+g7osXkOqEl1tdCpqWTxUOS4W4AhVPCXVKmLYQtGILhC0hwASAFrLlctAcXIsl7xYkmc4GGBTPYtvf1kVKbmOFEa28attyIOuqYx6lWwhm08W8XQ9YUBdjgGTj8q7Y9BHHRPLsjd5LFfJfw2uD55FuqhXT+WWQSdQIDAQAB", android.util.Base64.DEFAULT)
            val pubKey = java.security.KeyFactory.getInstance("RSA")
                .generatePublic(java.security.spec.X509EncodedKeySpec(pubDer))
            val sigCheck = java.security.Signature.getInstance("SHA256withRSA")
            sigCheck.initVerify(pubKey)
            sigCheck.update(sb.toString().toByteArray(Charsets.UTF_8))
            val sigBytes = android.util.Base64.decode(sig, android.util.Base64.DEFAULT)
            if (!sigCheck.verify(sigBytes)) {
                return JSONObject().put("ok", false).put("error", "更新包签名校验失败，已拒绝").toString()
            }

            // ---- 1.5) 版本不高于内置版本 → 内置包里就是这些文件，一个字节都不用下 ----
            // 【2026-11-27】装新包后最常见的一幕：安装包内置资源已经是 2026112715，
            // 服务端也是 2026112715，只有手机上残留的热更目录还是旧的，于是又被喊更新，
            // 13 个文件 1.2MB 全下一遍。这里直接短路，不产生任何流量。
            val builtinVer = runCatching {
                activity.assets.open("web-version.txt").use { it.bufferedReader().readText() }.trim()
            }.getOrNull()
            val bNum = builtinVer?.toLongOrNull()
            val vNum = version.toLongOrNull()
            if (bNum != null && vNum != null && vNum <= bNum) {
                java.io.File(activity.filesDir, "web_update_tmp").deleteRecursively()
                return JSONObject().put("ok", true).put("count", 0).put("reused", files.length())
                    .put("version", builtinVer).put("noop", true).toString()
            }

            // ---- 2) 下载到临时目录并逐文件比对 sha256 ----
            // 🔴【2026-12-03】热更慢到卡住的根因修复，三处改动：
            //   ① 清单里带 url（服务端下发的 OSS 签名直链）就直接连 OSS，
            //      不再为每个文件先绕一次本站拿 302（站点走海外隧道，单程 ~1.9s，
            //      41 个文件光拿 302 就白扔 80 秒）；
            //   ② 并发 6 路（以前纯串行，41 个文件排队等握手）；
            //   ③ 不再 conn.disconnect()：连接放回 JDK 连接池复用。
            //      以前 finally 里 disconnect，等于每个文件都重新 TLS 握手一次。
            // 失败重试 2 次（网络抖动不该让整包作废），仍失败才整体取消。
            val baseDir = java.io.File(activity.filesDir, "web")
            val tmpDir = java.io.File(activity.filesDir, "web_update_tmp")
            if (tmpDir.exists()) tmpDir.deleteRecursively()
            tmpDir.mkdirs()
            mirrorWebAssets(tmpDir)
            var count = 0
            var reused = 0
            val t0 = System.currentTimeMillis()
            // (文件名, 期望sha256, OSS直链或空)
            val needs = ArrayList<Triple<String, String, String>>()
            for (i in 0 until files.length()) {
                val item = files.getJSONObject(i)
                val name = item.optString("name", "")
                val expectSha = item.optString("sha256", "")
                if (name.isEmpty() || name.contains("..")) continue
                // 本地已有完全相同的内容（镜像自安装包 / 上次热更留下的文件）就不下载，
                // 只下真正变了的文件。
                if (reuseLocal(tmpDir, baseDir, name, expectSha)) { reused++; continue }
                needs.add(Triple(name, expectSha, item.optString("url", "")))
            }
            val errs = java.util.Collections.synchronizedList(ArrayList<String>())
            if (needs.isNotEmpty()) {
                val pool = java.util.concurrent.Executors.newFixedThreadPool(6)
                try {
                    val futures = needs.map { nd ->
                        pool.submit(java.util.concurrent.Callable {
                            val name = nd.first
                            val expectSha = nd.second
                            val directUrl = nd.third
                            var last = "未知错误"
                            for (attempt in 0 until 3) {
                                try {
                                    // 前两次走清单直链，最后一次回退本站 —— OSS 漏传/签名过期
                                    // 时也不会整包失败（服务端 /update/file 永远有货）。
                                    val useDirect = directUrl.isNotEmpty() && attempt < 2
                                    val path = if (useDirect) directUrl
                                    else root + "/api/android/update/file?name=" +
                                        java.net.URLEncoder.encode(name, "UTF-8") +
                                        (if (profile == "teams") "&client=teams" else "")
                                    val conn = java.net.URL(path).openConnection() as java.net.HttpURLConnection
                                    conn.connectTimeout = 15000
                                    conn.readTimeout = 30000
                                    conn.instanceFollowRedirects = true
                                    conn.setRequestProperty("User-Agent", ApiBridge.BROWSER_UA)
                                    try {
                                        if (conn.responseCode != 200) {
                                            last = "HTTP ${conn.responseCode}"
                                            throw java.io.IOException(last)
                                        }
                                        val bytes = conn.inputStream.use { it.readBytes() }
                                        val actual = java.security.MessageDigest.getInstance("SHA-256")
                                            .digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xFF) }
                                        if (!actual.equals(expectSha, ignoreCase = true)) {
                                            last = "sha256 不符"
                                            throw java.io.IOException(last)
                                        }
                                        val target = java.io.File(tmpDir, name)
                                        target.parentFile?.mkdirs()
                                        target.writeBytes(bytes)
                                        return@Callable true
                                    } finally {
                                        // 🔴 绝不 disconnect：连接放回池里给下一个文件复用。
                                        try { conn.inputStream?.close() } catch (e: Throwable) {}
                                        try { conn.errorStream?.close() } catch (e: Throwable) {}
                                    }
                                } catch (e: Throwable) {
                                    last = e.message ?: last
                                    if (attempt < 2) {
                                        try { Thread.sleep(500L * (attempt + 1)) } catch (ie: Throwable) {}
                                    }
                                }
                            }
                            errs.add("$name（$last）")
                            false
                        })
                    }
                    futures.forEach { it.get() }
                } finally { pool.shutdown() }
            }
            if (errs.isNotEmpty()) {
                tmpDir.deleteRecursively()
                return JSONObject().put("ok", false)
                    .put("error", "下载失败：${errs.joinToString("、")}，已取消更新").toString()
            }
            count = needs.size
            val costMs = System.currentTimeMillis() - t0
            android.util.Log.i("STZB-HU", "热更完成 v=$version 下载=$count 复用=$reused 直连=${needs.count { it.third.isNotEmpty() }} 耗时=${costMs}ms")
            java.io.File(tmpDir, "version.txt").writeText(version)

            // ---- 3) 原子替换：先备份旧目录，失败可回滚 ----
            val backupDir = java.io.File(activity.filesDir, "web_backup")
            if (backupDir.exists()) backupDir.deleteRecursively()
            if (baseDir.exists()) {
                if (!baseDir.renameTo(backupDir)) {
                    tmpDir.deleteRecursively()
                    return JSONObject().put("ok", false).put("error", "旧资源备份失败，已取消更新").toString()
                }
            }
            if (!tmpDir.renameTo(baseDir)) {
                backupDir.renameTo(baseDir)
                tmpDir.deleteRecursively()
                return JSONObject().put("ok", false).put("error", "新资源落地失败，已回滚").toString()
            }
            backupDir.deleteRecursively()
            JSONObject().put("ok", true).put("count", count).put("reused", reused).put("version", version)
                .put("verified", true).toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", (e.message ?: "更新失败")).toString()
        }
    }

    /** 文件 sha256（小写 hex）；读失败返回 null */
    private fun sha256Of(f: java.io.File): String? = try {
        if (!f.isFile) null else {
            val d = java.security.MessageDigest.getInstance("SHA-256")
            f.inputStream().use { ins ->
                val buf = ByteArray(8192)
                while (true) {
                    val n = ins.read(buf)
                    if (n <= 0) break
                    d.update(buf, 0, n)
                }
            }
            d.digest().joinToString("") { "%02x".format(it.toInt() and 0xFF) }
        }
    } catch (e: Throwable) { null }

    /**
     * 【2026-11-27】本地已有和清单完全一致的内容就不再下载。
     * 查找顺序：镜像到 tmp 的 → 上次热更目录 → 安装包内置 assets。
     * 命中时把内容落到 tmpDir（最终整体替换用），返回 true。
     * 效果：装新包后那一轮「更新」，13 个文件全部命中内置资源，下载量 0；
     * 平时只改一两个文件的热更，也只下那一两个。
     */
    private fun reuseLocal(tmpDir: java.io.File, baseDir: java.io.File, name: String, expectSha: String): Boolean {
        if (expectSha.isEmpty()) return false
        val target = java.io.File(tmpDir, name)
        if (target.exists() && sha256Of(target).equals(expectSha, ignoreCase = true)) return true
        val live = java.io.File(baseDir, name)
        if (live.exists() && sha256Of(live).equals(expectSha, ignoreCase = true)) {
            return runCatching {
                target.parentFile?.mkdirs()
                live.copyTo(target, overwrite = true)
                true
            }.getOrDefault(false)
        }
        return runCatching {
            val bytes = activity.assets.open(name).use { it.readBytes() }
            val sha = java.security.MessageDigest.getInstance("SHA-256").digest(bytes)
                .joinToString("") { "%02x".format(it.toInt() and 0xFF) }
            if (!sha.equals(expectSha, ignoreCase = true)) return@runCatching false
            target.parentFile?.mkdirs()
            target.writeBytes(bytes)
            true
        }.getOrDefault(false)
    }

    private fun mirrorWebAssets(dir: java.io.File) {
        val names = listOf(
            "app.html", "home-bg.jpg", "web-version.txt",
            "js/core.js", "js/pages.js", "js/simpages.js", "js/command.js",
            "js/command-hub.js", "js/command-v2.js", "js/vision.js",
            "js/channel.js", "js/chat.js",
            "local/brain.js", "local/data.sqlite"
        )
        for (n in names) {
            val t = java.io.File(dir, n)
            if (t.exists()) continue
            try {
                activity.assets.open(n).use { input ->
                    t.parentFile?.mkdirs()
                    t.outputStream().use { out -> input.copyTo(out) }
                }
            } catch (e: Throwable) { /* 该资源不存在则跳过 */ }
        }
    }

    private fun fail(msg: String): String =
        JSONObject().put("ok", false).put("error", msg).toString()

    /** 心跳文件 6 秒内更新过 → 抓包子进程还活着。 */
    private fun isServiceAlive(): Boolean {
        return try {
            val f = java.io.File(activity.filesDir, CaptureVpnService.HEARTBEAT)
            if (!f.exists()) return false
            val ts = f.readText().trim().toLongOrNull() ?: return false
            System.currentTimeMillis() - ts < 6000
        } catch (e: Exception) {
            false
        }
    }

    /** 开始抓包（切主线程，因为要弹 VPN 授权）。 */
    @android.webkit.JavascriptInterface
    fun startCapture(): String {
        activity.runOnUiThread { activity.startCaptureFlow() }
        return "{\"ok\":true}"
    }

    /** 停止抓包。 */
    @android.webkit.JavascriptInterface
    fun stopCapture(): String {
        activity.runOnUiThread { activity.stopCaptureFlow() }
        return "{\"ok\":true}"
    }

    /** 保存后端地址与令牌。 */
    @android.webkit.JavascriptInterface
    fun setConfig(serverUrl: String, token: String): String {
        val cfg = CaptureConfig(activity)
        cfg.serverUrl = serverUrl
        cfg.token = token
        return "{\"ok\":true}"
    }

    /** 清空本地数据。 */
    @android.webkit.JavascriptInterface
    fun clearLocal(): String {
        AppStore.store.clearAll()
        return "{\"ok\":true,\"total\":0}"
    }

    /**
     * 【2026-12-01】把网页侧从本机库导出的「玩家 → 阵容」索引写到私有目录。
     *
     * 背景：悬浮窗/点地通知跑在 :tun 进程（LandWatch），它读不到 WebView 里的本机库，
     * 以前阵容只能问云端接口 —— 所以「悬浮窗读本机库」只能靠这条文件桥。
     * 原子替换（先写 .tmp 再 rename），避免读到半截 JSON 把整份索引作废。
     */
    @android.webkit.JavascriptInterface
    fun saveRosterIndex(json: String): String {
        return try {
            if (json.isBlank()) return JSONObject().put("ok", false).put("error", "空内容").toString()
            val f = java.io.File(activity.filesDir, "roster_index.json")
            val tmp = java.io.File(activity.filesDir, "roster_index.tmp")
            tmp.writeText(json)
            if (!tmp.renameTo(f)) {
                f.writeText(json)
                tmp.delete()
            }
            AppLog.log("悬浮窗阵容索引已更新：" + (f.length() / 1024) + "KB")
            JSONObject().put("ok", true).put("bytes", f.length()).toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: "").toString()
        }
    }

    /**
     * 【2026-12-01】清掉抓取缓存里 id ≤ maxId 的原始报文。
     * 网页侧先把这些报文搬进本机库（__localIngest），搬完再调这里，
     * 这样「缓存只留最近一小段、其余全进本机库」，手机存储不会被原始报文撑爆。
     */
    @android.webkit.JavascriptInterface
    fun dropMessagesBefore(maxId: Long): String {
        return try {
            val n = AppStore.store.dropBefore(maxId)
            if (n > 0) AppLog.log("抓取缓存已清理 $n 条（id ≤ $maxId，已入本机库）")
            JSONObject().put("ok", true).put("dropped", n).toString()
        } catch (e: Throwable) {
            JSONObject().put("ok", false).put("error", e.message ?: "").toString()
        }
    }

    /** 重新把本地数据上传到网页端（需抓包服务在运行以连接后端）。 */
    @android.webkit.JavascriptInterface
    fun syncNow(): String {
        if (!AppStore.running) {
            return "{\"ok\":false,\"msg\":\"请先开始抓包以连接网页端\"}"
        }
        val i = Intent(CaptureVpnService.ACTION_SYNC).setPackage(activity.packageName)
        i.putExtra("mode", "replay")
        activity.sendBroadcast(i)
        return "{\"ok\":true,\"msg\":\"已开始按水位补传本机历史数据\"}"
    }

    /** 打开网页端（在独立 WebView 里加载完整的网页客户端，token 自动注入）。 */
    @android.webkit.JavascriptInterface
    fun openPortal(): String = openPortalWith("")

    /** 【2026-11-17】打开网页端并跳到指定入口，如 openPortalWith("auth=register") 打开注册弹窗。 */
    @android.webkit.JavascriptInterface
    fun openPortalWith(extraQuery: String): String {
        val cfg = CaptureConfig(activity)
        var url = buildWebUrl(cfg.serverUrl, cfg.token)
        if (url == null) {
            return "{\"ok\":false,\"msg\":\"请先在设置里填写网页端地址\"}"
        }
        val extra = extraQuery.trim().trimStart('?', '&')
        if (extra.isNotEmpty()) {
            url += (if (url.contains('?')) "&" else "?") + extra
        }
        val intent = Intent(activity, WebPortalActivity::class.java)
        intent.putExtra("url", url)
        activity.startActivity(intent)
        return "{\"ok\":true,\"url\":\"$url\"}"
    }

    /** 【2026-11-17】打开网页端注册弹窗（复用网页完整注册表单：协议/内政截图/邮箱等）。 */
    @android.webkit.JavascriptInterface
    fun openRegister(): String = openPortalWith("auth=register")

    /** 把本地全部数据导出为 JSON 文件，返回文件绝对路径。 */
    @android.webkit.JavascriptInterface
    fun exportData(): String {
        return try {
            val json = AppStore.store.exportAll()
            val dir = activity.getExternalFilesDir(null)
                ?: throw Exception("无法访问外部存储")
            val file = java.io.File(dir, "stzb_export_${System.currentTimeMillis()}.json")
            file.writeText(json)
            val o = JSONObject()
            o.put("ok", true)
            o.put("path", file.absolutePath)
            o.put("rows", JSONArray(json).length())
            o.toString()
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("msg", e.message ?: "导出失败").toString()
        }
    }

    /** ws://host:port 或 wss://host:port → http(s)://host:port?token=xxx */
    private fun buildWebUrl(serverUrl: String, token: String): String? {
        val s = serverUrl.trim()
        if (s.isEmpty()) return null
        val http = when {
            s.startsWith("wss://") -> "https://" + s.removePrefix("wss://")
            s.startsWith("ws://") -> "http://" + s.removePrefix("ws://")
            s.contains("://") -> s
            else -> "http://$s"
        }
        val base = http.trimEnd('/')
        val t = if (token.isNotBlank())
            "?token=${java.net.URLEncoder.encode(token, "UTF-8")}" else ""
        return "$base/$t"
    }
}
