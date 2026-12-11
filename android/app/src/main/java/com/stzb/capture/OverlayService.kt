package com.stzb.capture

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.AbsoluteSizeSpan
import android.text.style.ForegroundColorSpan
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject

/**
 * 点地提醒的系统悬浮窗。两种形态（由界面「悬浮窗」二级选项决定）：
 *  - auto（按需弹出，默认）：点地才出现，几秒后自动收起；
 *  - pin （持续显示）：常驻一个小窗，没点地时显示「等待点地…」，点地后原地更新，不自动收起。
 *
 * 共同点：
 *  - 该格没有队伍时也显示，写明「无队伍或无数据」，不再静默（仅悬浮窗如此，通知形态仍然不打扰）；
 *  - 按住标题栏可拖动，按住右下角「◢」可调整大小，位置与尺寸记在 SharedPreferences，下次沿用；
 *  - 只在本机显示，不跨设备；FLAG_NOT_FOCUSABLE 保证不抢游戏焦点。
 */
class OverlayService : Service() {

    companion object {
        private const val CH_ID = "stzb_land_overlay"
        // 独立 id 段：点地通知用 9100+(x*31+y)%200（9100~9299），
        // 9202 会与之碰撞导致前台服务通知被点地通知覆盖（反之亦然）。
        private const val NOTIF_ID = 9601
        private const val EX_PAYLOAD = "payload"
        private const val EX_DISPLAY = "display"
        private const val EX_PRIME = "prime"

        /** 按需弹出形态的自动收起时长 */
        private const val AUTO_HIDE_MS = 9000L

        const val DISPLAY_AUTO = "auto"
        const val DISPLAY_PIN = "pin"

        private const val PREFS = "land_overlay"
        private const val KEY_GEO = "geo"       // "x,y,w,h"，w/h=0 表示随内容自适应
        private const val KEY_DISPLAY = "display"

        fun normalizeDisplay(v: String?): String =
            if (v == DISPLAY_PIN) DISPLAY_PIN else DISPLAY_AUTO

        /**
         * 最近一次真正画到窗口上的时间/坐标。诊断页拿它判断「消息到了没画」还是「压根没收到」：
         * 前者是窗口复用 bug，后者是识别/推送链路。0 表示本次进程内还没画过。
         */
        @Volatile
        var lastRenderAt: Long = 0L

        @Volatile
        var lastRenderX: Int = -1

        @Volatile
        var lastRenderY: Int = -1

        /** 当前是否有活着的窗口实例（服务常驻但窗口可能被收起）。 */
        @Volatile
        var windowAlive: Boolean = false

        /** 返回 false 表示权限没给或启动失败，调用方应退回系统通知。 */
        fun show(
            ctx: Context,
            x: Int,
            y: Int,
            teams: List<LandWatch.Team>,
            display: String = DISPLAY_AUTO,
            hint: String = ""
        ): Boolean {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) return false
            val intent = Intent(ctx, OverlayService::class.java)
                .putExtra(EX_PAYLOAD, LandWatch.teamsPayload(x, y, teams, hint))
                .putExtra(EX_DISPLAY, normalizeDisplay(display))
            return start(ctx, intent)
        }

        /**
         * 预热：持续显示形态下，即使还没点地也要把窗口挂出来（显示「等待点地…」）。
         * 用于用户刚把开关切到「悬浮窗 + 持续显示」时立刻看到效果。
         */
        fun prime(ctx: Context, display: String): Boolean {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(ctx)) return false
            val intent = Intent(ctx, OverlayService::class.java)
                .putExtra(EX_DISPLAY, normalizeDisplay(display))
                .putExtra(EX_PRIME, true)
            return start(ctx, intent)
        }

        /** 关闭常驻窗口（切到关闭/通知形态时调用），服务随之结束。 */
        fun dismiss(ctx: Context) {
            try { ctx.stopService(Intent(ctx, OverlayService::class.java)) } catch (_: Throwable) { }
        }

        private fun start(ctx: Context, intent: Intent): Boolean = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
                ctx.startForegroundService(intent) else ctx.startService(intent)
            true
        } catch (e: Throwable) {
            AppLog.err("悬浮卡片启动失败：${e.message}")
            false
        }
    }

    private val handler = Handler(Looper.getMainLooper())
    private val hideTask = Runnable {
        // 按需形态收起后服务一并结束，避免留下一条前台通知；
        // 持续形态只把窗口藏起来，服务继续活着等下一次点地。
        if (display == DISPLAY_PIN) hideView() else hideAndStop()
    }

    private var wm: WindowManager? = null
    private var card: View? = null
    private var lp: WindowManager.LayoutParams? = null
    private var host: LinearLayout? = null        // 内容容器，原地替换里面的子视图
    private var titleView: TextView? = null
    private var pinTagView: TextView? = null      // 「常驻」角标，形态变化时要跟着变
    private var content: LinearLayout? = null
    private var prefs: SharedPreferences? = null

    private var display = DISPLAY_AUTO
    private var geoX = -1
    private var geoY = -1
    private var geoW = 0                            // 0 = 自适应内容
    private var geoH = 0
    /** 用户自己拉过高（>0）：此后不再自动限高，尊重手动尺寸。 */
    private var userFixedH = 0

    private val density by lazy { resources.displayMetrics.density }
    private fun dp(v: Int) = (v * density).toInt()

    override fun onCreate() {
        super.onCreate()
        ensureChannel()
        prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        // 形态必须从设置里恢复：onStartCommand 若拿到不带 EX_DISPLAY 的 intent
        // （系统/厂商 ROM 重建服务、dismiss 后又 start），旧代码会把 pin 静默写成 auto，
        // 于是常驻小窗变成「9 秒后自动收起」，用户看到的就是「刷新一下就没了」。
        display = normalizeDisplay(prefs?.getString(KEY_DISPLAY, DISPLAY_AUTO))
        userFixedH = 0
        loadGeo()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // 只有 intent 明确带了形态才改；没带就沿用上次的设置，别把 pin 冲成 auto
        val wantDisplay = intent?.getStringExtra(EX_DISPLAY)
        if (wantDisplay != null) {
            display = normalizeDisplay(wantDisplay)
            saveDisplay()
        }
        startForeground(NOTIF_ID, foregroundNotification())
        handler.removeCallbacks(hideTask)
        val payload = intent?.getStringExtra(EX_PAYLOAD)
        val prime = intent?.getBooleanExtra(EX_PRIME, false) == true
        try {
            if (card == null) {
                buildWindow()
            }
            render(if (payload != null) JSONObject(payload) else null)
        } catch (e: Throwable) {
            AppLog.err("悬浮卡片渲染失败：${e.message}")
            hideView()
        }
        if (card == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        // 持续显示形态不自动收起；按需弹出形态照旧定时收起。
        if (display == DISPLAY_AUTO && !prime) handler.postDelayed(hideTask, AUTO_HIDE_MS)
        return START_NOT_STICKY
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CH_ID) != null) return
        nm.createNotificationChannel(
            NotificationChannel(CH_ID, "点地悬浮提醒", NotificationManager.IMPORTANCE_LOW)
                .apply { description = "点地队伍卡片；持续显示形态下常驻" }
        )
    }

    private fun foregroundNotification(): Notification {
        val b = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            Notification.Builder(this, CH_ID) else Notification.Builder(this)
        val pin = display == DISPLAY_PIN
        return b.setContentTitle("点地提醒")
            .setContentText(if (pin) "悬浮卡片常驻中" else "悬浮卡片显示中，几秒后自动收起")
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setOngoing(pin)
            .build()
    }

    // ---- 窗口搭建 ---------------------------------------------------------

    private fun buildWindow() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(this)) return

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                setColor(Color.parseColor("#F0242833"))
                cornerRadius = 12f * density
                setStroke(1, Color.parseColor("#66FFFFFF"))
            }
            setPadding(dp(12), dp(8), dp(12), dp(8))
        }

        val titleBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val title = TextView(this).apply {
            text = "点地提醒 · 等待点地"
            textSize = 15f
            setTextColor(Color.WHITE)
            setTypeface(null, Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val pinTag = TextView(this).apply {
            text = "常驻"
            textSize = 10f
            setTextColor(Color.parseColor("#8AB4F8"))
            setPadding(dp(4), 0, dp(4), 0)
            // 注意：TextView 自己有 display 属性（Display 对象），这里必须显式取外部字段
            visibility = if (this@OverlayService.display == DISPLAY_PIN) View.VISIBLE else View.GONE
        }
        val close = TextView(this).apply {
            text = "×"
            textSize = 22f
            setTextColor(Color.WHITE)
            setPadding(dp(10), 0, dp(2), dp(4))
            setOnClickListener { onCloseClicked() }
        }
        titleBar.addView(title)
        titleBar.addView(pinTag)
        titleBar.addView(close)
        root.addView(titleBar)

        val scroll = ScrollView(this).apply {
            isFillViewport = false
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }
        val body = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        scroll.addView(body)
        root.addView(scroll)

        // 右下角缩放手柄：只有这里响应拉伸，避免和拖动冲突
        val grip = TextView(this).apply {
            text = "◢"
            textSize = 13f
            gravity = Gravity.END
            setTextColor(Color.parseColor("#99FFFFFF"))
            setPadding(0, 0, 0, 0)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(18)
            )
        }
        root.addView(grip)

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        else WindowManager.LayoutParams.TYPE_PHONE
        val w = if (geoW > 0) geoW else WindowManager.LayoutParams.WRAP_CONTENT
        val h = if (geoH > 0) geoH else WindowManager.LayoutParams.WRAP_CONTENT
        val params = WindowManager.LayoutParams(
            w, h, type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            this.x = if (geoX >= 0) geoX else dp(20)
            this.y = if (geoY >= 0) geoY else dp(150)
        }

        enableDrag(titleBar, title)
        enableResize(grip)

        wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        try {
            wm!!.addView(root, params)
        } catch (e: Throwable) {
            AppLog.err("悬浮窗挂载失败：${e.message}")
            wm = null
            return
        }
        card = root
        lp = params
        host = body
        titleView = title
        pinTagView = pinTag
        content = body
        userFixedH = if (geoH > 0) geoH else 0
        windowAlive = true
        // 高度上限交给 render() 的 applyHeightCap()：一次固定成 55% 会在内容变少时留下大片空白，
        // 看起来就像「窗口没刷新」。这里不再预先钉死。
    }

    /**
     * 内容变了就重算窗口高度：用户手动拉过尺寸就不动；否则超屏 55% 才限高，内容变少要还回去。
     * 用 UNSPECIFIED 重新测量自然高度 —— 直接看 root.height 会被上一次限高污染。
     */
    private fun applyHeightCap() {
        val root = card ?: return
        if (userFixedH > 0) return
        root.post {
            val p = lp ?: return@post
            if (card !== root) return@post
            val dm = resources.displayMetrics
            val maxW = (dm.widthPixels - dp(40)).coerceAtLeast(dp(200))
            val maxH = (dm.heightPixels * 0.55).toInt()
            runCatching {
                root.measure(
                    View.MeasureSpec.makeMeasureSpec(maxW, View.MeasureSpec.AT_MOST),
                    View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
                )
            }
            val want = if (root.measuredHeight > maxH) maxH else WindowManager.LayoutParams.WRAP_CONTENT
            if (p.height != want) {
                p.height = want
                runCatching { wm?.updateViewLayout(root, p) }
            }
        }
    }

    // ---- 内容渲染（原地更新，持续显示形态不闪） ---------------------------

    private fun render(payload: JSONObject?) {
        val body = content ?: return
        val title = titleView ?: return
        // 形态可能在窗口已存在时被切换（auto ↔ pin），角标要跟着走
        pinTagView?.visibility = if (display == DISPLAY_PIN) View.VISIBLE else View.GONE
        body.removeAllViews()
        try {
            fillBody(body, title, payload)
        } finally {
            lastRenderX = payload?.optInt("x", -1) ?: -1
            lastRenderY = payload?.optInt("y", -1) ?: -1
            lastRenderAt = System.currentTimeMillis()
            applyHeightCap()
        }
    }

    /** 真正往窗口里塞内容。每次都是 removeAllViews + 重建，保证原地刷新不叠影。 */
    private fun fillBody(body: LinearLayout, title: TextView, payload: JSONObject?) {
        if (payload == null) {
            title.text = "点地提醒 · 等待点地"
            body.addView(hintText("在游戏里点一块地，这里会显示该格的队伍、武将与战法。"))
            return
        }

        val x = payload.optInt("x", -1)
        val y = payload.optInt("y", -1)
        val teams = payload.optJSONArray("teams") ?: JSONArray()
        title.text = "坐标 ($x,$y) · ${teams.length()} 支队伍"

        if (teams.length() == 0) {
            // 没有队伍也明确回一句，用户才知道「点了但确实没人」，而不是以为功能没生效
            val hint = payload.optString("hint")
            body.addView(TextView(this).apply {
                text = if (hint.isNotBlank()) "已全部隐藏" else "无队伍或无数据"
                textSize = 14f
                setTextColor(Color.parseColor("#FFE082"))
                setTypeface(null, Typeface.BOLD)
                setPadding(0, dp(6), 0, 0)
            })
            body.addView(hintText(if (hint.isNotBlank()) hint
            else "该格当前没有停留/行军中的队伍；若刚发生变动，稍后再点一次。"))
            return
        }

        for (i in 0 until teams.length()) {
            val t = teams.optJSONObject(i) ?: continue
            body.addView(teamHead(t))
            appendHeroes(body, t)
        }
    }

    private fun hintText(s: String): TextView = TextView(this).apply {
        text = s
        textSize = 12f
        setTextColor(Color.parseColor("#B9C2CC"))
        setPadding(0, dp(4), 0, 0)
    }

    private fun teamHead(t: JSONObject): TextView {
        // 【2026-11-29 敌我标记】队伍主 unionId/盟名与查看者盟比对出来的，
        // 空 = 证据不足不标。颜色仍用同一套，靠文字区分，避免引入新配色。
        val sideTag = when (t.optString("side")) {
            "ours" -> "【我方】"
            "enemy" -> "【敌方】"
            else -> ""
        }
        val who = sideTag + t.optString("player").ifBlank { "未知玩家" } +
            if (t.optString("alliance").isNotBlank()) "[${t.optString("alliance")}]" else ""
        // 不在 / 干什么 / 在哪，三段都说人话。
        // 以前直接显示 state（英文 garrison/march），用户看不出「就站在这格驻守」。
        val bits = ArrayList<String>()
        val dirLabel = t.optString("dirLabel")
        if (dirLabel.isNotBlank()) bits.add(dirLabel)
        val st = when {
            t.optString("stateDetail").isNotBlank() -> t.optString("stateDetail")
            t.optString("stateLabel").isNotBlank() -> t.optString("stateLabel")
            else -> when (t.optString("state")) {
                "garrison" -> "驻守"
                "march" -> "出征"
                "transfer" -> "调动"
                "retreat" -> "撤退"
                else -> ""
            }
        }
        // 服务端已经说「正在撤离」时别再叠一个「撤退」，读起来像两个状态
        // 「同据点驻守」已经说明状态，别再叠一个「驻守」
        if (st.isNotBlank() && dirLabel.indexOf(st) < 0 && t.optString("dir") != "leave" &&
            !t.optBoolean("near")
        ) bits.add(st)
        if (t.optString("pointName").isNotBlank()) bits.add(t.optString("pointName"))
        // 【2026-12-02】用户把拆迁/斯巴达过滤关掉时，至少标出来，别让人以为看错了
        if (t.optBoolean("demolish", false)) bits.add("拆迁队")
        if (t.optBoolean("spartan", false)) bits.add("斯巴达")
        val eta = when {
            t.optInt("remainSec", -1) > 0 -> "剩余 ${t.optInt("remainSec")}秒"
            t.optInt("remainSec", -1) == 0 -> "已到达"
            else -> ""
        }
        if (eta.isNotBlank()) bits.add(eta)
        return TextView(this).apply {
            text = who + if (bits.isEmpty()) "" else " · " + bits.joinToString(" · ")
            textSize = 14f
            setTextColor(Color.parseColor("#FFE082"))
            setTypeface(null, Typeface.BOLD)
            setPadding(0, dp(8), 0, dp(2))
        }
    }

    private fun appendHeroes(list: LinearLayout, t: JSONObject) {
        val hs = t.optJSONArray("heroes") ?: JSONArray()
        // 【2026-11-28】兵种永远是第一手、最可靠的信息：13A4 对敌方队伍不下发武将，
        // 只有阵位兵种是游戏明说的。以前这里把「骑兵队 / 混编队」当标题，判不出阵容
        // 再补一长句「游戏不下发敌方武将…」；现在统一成 (轻骑兵/轻骑兵/重骑兵)，
        // 未知编号就退成 (骑/骑/骑)，一行说完，不再猜武将名（猜错就是「显示是曹彰」）。
        val slotText = t.optString("troopSlotText").ifBlank { troopSlotFallback(t) }
        if (hs.length() == 0) {
            // 没有战报只有兵种：【2026-11-29】三个阵位**逐行独立**显示
            // 「大营：重骑兵 / 中军：死士 / 前锋：轻骑兵」——用户要求每个武将的
            // 兵种单独一行，不再挤成一串括号。某个阵位编号查不到名字时那位退兵系
            // 单字（服务端已逐阵位退化，不再整条连坐成 骑/骑/骑）。
            val seats = seatTroopsOf(t)
            if (seats.isNotEmpty()) {
                for (s in seats) {
                    list.addView(TextView(this).apply {
                        text = (if (s.position.isNotBlank()) s.position + "：" else "") +
                            s.troop.ifBlank { "兵种未知" }
                        textSize = 12.5f
                        setTextColor(Color.parseColor("#D8DEE6"))
                        setPadding(0, 0, 0, dp(2))
                    })
                }
            } else if (slotText.isNotBlank()) {
                list.addView(TextView(this).apply {
                    text = "($slotText)"
                    textSize = 12.5f
                    setTextColor(Color.parseColor("#D8DEE6"))
                    setPadding(0, 0, 0, dp(2))
                })
            } else {
                list.addView(hintText("没抓到这队的兵种/战报"))
            }
            return
        }
        // 有阵容时也要说清来源：【2026-12-01】兵种阵位唯一命中的阵容现在也会下发
        // （服务端 land_push 以前只塞 rosterGuess，客户端从不读 → 用户只看到兵种），
        // 这类阵容必须标「兵种阵位匹配」，别让人误以为是游戏下发的真阵容。
        val conf = t.optString("rosterConfidence")
        if (conf == "fingerprint" || conf == "troop-seat") {
            val note = t.optString("rosterNote").ifBlank {
                if (conf == "troop-seat") "兵种阵位匹配" else "速度指纹匹配"
            }
            list.addView(TextView(this).apply {
                text = "阵容按$note"
                textSize = 11f
                setTextColor(Color.parseColor("#8C96A0"))
            })
        }
        for (k in 0 until hs.length()) {
            val h = hs.optJSONObject(k) ?: continue
            val skills = ArrayList<LandWatch.Skill>()
            h.optJSONArray("skills")?.let { sa ->
                for (m in 0 until sa.length()) {
                    val s = sa.optJSONObject(m) ?: continue
                    if (s.optString("name").isNotBlank())
                        skills.add(LandWatch.Skill(s.optString("name"), s.optInt("level")))
                }
            }
            // 【2026-11-29】每个武将的兵种独立显示：该武将自己没带兵种时，
            // 用同阵位的 5028 兵种补上（大营→第1位…），不再留空。
            val seats = seatTroopsOf(t)
            val ownTroop = h.optString("troop").ifBlank {
                h.optString("troopName").ifBlank { seats.getOrNull(k)?.troop ?: "" }
            }
            val hero = LandWatch.Hero(
                h.optString("name"), ownTroop, h.optInt("level"), skills
            )
            val full = LandWatch.heroText(hero)
            val sb = SpannableStringBuilder(full)
            val mark = full.indexOf("｜战法：")
            if (mark >= 0) {
                sb.setSpan(AbsoluteSizeSpan(11, true), mark, full.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                sb.setSpan(
                    ForegroundColorSpan(Color.parseColor("#BFC7D1")), mark, full.length,
                    Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
                )
            }
            list.addView(TextView(this).apply {
                text = sb
                textSize = 13f
                setTextColor(Color.WHITE)
                setPadding(0, dp(2), 0, dp(2))
            })
        }
    }

    /** 阵位兵种对（悬浮窗逐行显示用）：troopSeats/troopSlots 兼容新旧两种形态。 */
    private data class SeatTroop(val position: String, val troop: String)

    private fun seatTroopsOf(t: JSONObject): List<SeatTroop> {
        val out = ArrayList<SeatTroop>()
        val arr = t.optJSONArray("troopSlots") ?: t.optJSONArray("troopSeats") ?: return out
        for (i in 0 until arr.length()) {
            val s = arr.optJSONObject(i) ?: continue
            val troop = sequenceOf("name", "troopName", "troop", "troopSystem")
                .map { s.optString(it) }.firstOrNull { it.isNotBlank() } ?: ""
            out.add(SeatTroop(s.optString("position"), troop))
        }
        return out
    }

    /** 服务端没给 troopSlotText 时的兜底（老服务端）：从 troopSeats / troopTypes 拼三元组。 */
    private fun troopSlotFallback(t: JSONObject): String {
        val seats = t.optJSONArray("troopSeats")
        if (seats != null && seats.length() > 0) {
            val names = ArrayList<String>()
            var allNamed = true
            val systems = ArrayList<String>()
            for (i in 0 until seats.length()) {
                val s = seats.optJSONObject(i) ?: continue
                // 【2026-11-29】兼容两种形态：LandWatch 序列化的 {position, troop}
                // 与服务端原生的 {position, troopName, troopSystem}
                val nm = sequenceOf("troopName", "troop")
                    .map { s.optString(it) }.firstOrNull { it.isNotBlank() } ?: ""
                if (nm.isBlank()) allNamed = false
                names.add(nm)
                val sy = s.optString("troopSystem").ifBlank { s.optString("system") }
                systems.add(if (sy.isBlank()) "?" else sy)
            }
            if (names.isNotEmpty()) return if (allNamed) names.joinToString("/") else systems.joinToString("/")
        }
        val types = t.optJSONArray("troopTypes")
        if (types != null && types.length() > 0)
            return (0 until types.length()).joinToString("/") { types.optString(it) }
        return ""
    }

    // ---- 拖动 / 缩放 ------------------------------------------------------

    /** 按住标题（不含关闭按钮）拖动整个窗口；松手记位置。 */
    private fun enableDrag(bar: ViewGroup, title: View) {
        var lastX = 0f
        var lastY = 0f
        var moved = false
        val listener = View.OnTouchListener { _, event ->
            val p = lp ?: return@OnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    lastX = event.rawX
                    lastY = event.rawY
                    moved = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.rawX - lastX).toInt()
                    val dy = (event.rawY - lastY).toInt()
                    if (!moved && kotlin.math.abs(dx) + kotlin.math.abs(dy) < dp(3)) return@OnTouchListener true
                    moved = true
                    p.x += dx
                    p.y += dy
                    lastX = event.rawX
                    lastY = event.rawY
                    clampPosition(p)
                    runCatching { wm?.updateViewLayout(card, p) }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (moved) saveGeo(false)
                    false
                }
                else -> false
            }
        }
        bar.setOnTouchListener(listener)
        title.setOnTouchListener(listener)
    }

    /** 右下角手柄：按位移同时加宽加高，最小 dp(200x120)，松手记尺寸。 */
    private fun enableResize(grip: View) {
        var startX = 0f
        var startY = 0f
        var startW = 0
        var startH = 0
        grip.setOnTouchListener { _, event ->
            val p = lp ?: return@setOnTouchListener false
            val root = card ?: return@setOnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    startX = event.rawX
                    startY = event.rawY
                    startW = if (p.width > 0) p.width else root.width
                    startH = if (p.height > 0) p.height else root.height
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val maxW = resources.displayMetrics.widthPixels - p.x
                    val maxH = resources.displayMetrics.heightPixels - p.y
                    val w = (startW + (event.rawX - startX)).toInt().coerceIn(dp(200), maxW)
                    val h = (startH + (event.rawY - startY)).toInt().coerceIn(dp(120), maxH)
                    p.width = w
                    p.height = h
                    runCatching { wm?.updateViewLayout(root, p) }
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    saveGeo(true)
                    false
                }
                else -> false
            }
        }
    }

    private fun clampPosition(p: WindowManager.LayoutParams) {
        val dm = resources.displayMetrics
        val w = if (p.width > 0) p.width else (card?.width ?: 0)
        val h = if (p.height > 0) p.height else (card?.height ?: 0)
        if (p.x < 0) p.x = 0
        if (p.y < 0) p.y = 0
        if (w > 0 && p.x + w > dm.widthPixels) p.x = (dm.widthPixels - w).coerceAtLeast(0)
        if (h > 0 && p.y + h > dm.heightPixels) p.y = (dm.heightPixels - h).coerceAtLeast(0)
    }

    private fun loadGeo() {
        val raw = prefs?.getString(KEY_GEO, "") ?: ""
        if (raw.isBlank()) return
        val a = raw.split(",")
        if (a.size < 4) return
        geoX = a[0].toIntOrNull() ?: -1
        geoY = a[1].toIntOrNull() ?: -1
        geoW = a[2].toIntOrNull() ?: 0
        geoH = a[3].toIntOrNull() ?: 0
    }

    /**
     * 记位置与尺寸。只有用户主动拉右下角手柄才更新高度：
     * 拖动时若把当前「自动限高」当成用户定高存下来，下次内容变少就再也不会缩回去
     * （表现是窗口下方一大片空白，看着像没刷新）。
     */
    private fun saveGeo(byResize: Boolean = false) {
        val p = lp ?: return
        geoX = p.x
        geoY = p.y
        if (byResize) {
            geoW = if (p.width > 0) p.width else 0
            geoH = if (p.height > 0) p.height else 0
            userFixedH = geoH
        }
        prefs?.edit()?.putString(KEY_GEO, "$geoX,$geoY,$geoW,$geoH")?.apply()
    }

    private fun saveDisplay() {
        prefs?.edit()?.putString(KEY_DISPLAY, display)?.apply()
    }

    // ---- 关闭与销毁 -------------------------------------------------------

    /**
     * 关闭按钮：按需形态直接收工；持续形态只是把窗口藏起来（服务还在），
     * 下一次点地会重新显示，符合「常驻但不强行遮屏」的预期。
     */
    private fun onCloseClicked() {
        if (display == DISPLAY_PIN) hideView() else hideAndStop()
    }

    private fun hideAndStop() {
        handler.removeCallbacks(hideTask)
        hideView()
        stopSelf()
    }

    private fun hideView() {
        val v = card
        if (v != null) runCatching { wm?.removeViewImmediate(v) }
        card = null
        host = null
        content = null
        titleView = null
        pinTagView = null
        lp = null
        wm = null
        windowAlive = false
    }

    override fun onDestroy() {
        handler.removeCallbacks(hideTask)
        hideView()
        super.onDestroy()
    }
}
