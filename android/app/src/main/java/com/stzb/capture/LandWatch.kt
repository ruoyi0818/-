package com.stzb.capture

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * 「点地块 → 弹出该格队伍」。
 *
 * 数据来源：5028 行军广播（marchTeam）按目标格建索引，含武将 / 兵种 / 状态 / 到达时间。
 * 触发来源：上行帧（游戏→服务器）里出现一对合法坐标，即视为玩家点了这块地。
 *          判定在 Python 侧（bridge.feed_up），这里只负责「有队伍才推」与发通知。
 *
 * 为什么用「坐标对」而不是某个固定指令号：各渠道服的点击请求号不一定相同，
 * 而坐标取值范围（8~1498）足够特征化；再叠加「该格必须已经有已知队伍」这一条，
 * 误报不会打扰用户（没队伍就不弹）。
 */
object LandWatch {

    const val CHANNEL_ID = "stzb_land_team"   // 供自检通知复用同一渠道
    private const val CH_ID = CHANNEL_ID
    private const val CH_NAME = "土地队伍提醒"

    /** 推送模式：关闭 / 系统通知 / 系统悬浮窗。 */
    const val MODE_OFF = "off"
    const val MODE_NOTIFY = "notify"
    const val MODE_OVERLAY = "overlay"

    /** 查询源：personal=只用本机 5028 索引（自己抓的）；alliance=本地优先+服务端补全（同盟数据）。 */
    const val SRC_PERSONAL = "personal"
    const val SRC_ALLIANCE = "alliance"

    data class Skill(val name: String, val level: Int)
    data class Hero(
        val name: String,
        val troop: String,
        val level: Int,
        val skills: List<Skill> = emptyList()
    )
    /** 一个阵位的兵种：position=大营/中军/前锋，troop=具体兵种名（重骑兵/死士…），
     *  编号没对照过名字时是兵系单字（骑/步/弓/器）——按铁律不猜名字。 */
    data class SeatTroop(val position: String, val troop: String)
    data class Team(
        val wid: Int,
        val player: String,
        val alliance: String,
        // 【2026-11-29 敌我标记】ours=我方 / enemy=敌方 / 空=证据不足不猜。
        // 服务端按「队伍主 unionId/盟名 vs 查看者盟」判定；本地索引由 Python 桥
        // 按捕获端自己的 unionId 判定。
        val side: String = "",
        // 【2026-12-03】队伍主角色ID：跟本盟成员名单比对用的硬证据（5028 行军行自带）
        val roleId: String = "",
        val state: String,
        val arriveAt: String,
        val remainSec: Int,
        val marchId: String,
        val heroes: List<Hero>,
        // 敌方队伍的武将游戏本身不下发（卡牌串全是 0），但阵位兵种是公开的：
        // 这三个字段就是「没武将时也要说清是什么兵」的兜底。
        val troopTypes: List<String> = emptyList(),
        val teamType: String = "",
        val seats: List<SeatTroop> = emptyList(),
        // 【2026-11-27】服务端 land/teams 的展示细节与阵容可信度。
        // 以前这里只保留 heroes/troopTypes，导致弹窗把「兵种推出来的阵容」当成游戏事实，
        // 推不出来时又只能写「数据端未下发武将」。现在把来源和阵位兵种都带过来。
        val dirLabel: String = "",
        val stateDetail: String = "",
        val pointName: String = "",
        val rosterConfidence: String = "",
        val rosterNote: String = "",
        val troopSeatText: String = "",
        // 阵位兵种三元组：轻骑兵/轻骑兵/重骑兵，未知编号退化成 骑/骑/骑
        val troopSlotText: String = "",
        // 【2026-12-02】服务端判定结果，客户端不再各算各的（否则「服务端滤了悬浮窗还弹」）：
        // demolish=拆迁（冲车/云梯/投石轰击/陷阵营/土垒督战，或 1~29 级）
        // spartan=斯巴达（不满三个人：阵位兵种只报两个 / 阵容只有两个武将）
        val demolish: Boolean = false,
        val spartan: Boolean = false
    )

    /* ---------- 悬浮窗展示设置（2026-12-02） ----------
       用户在「悬浮窗显示」页里改的过滤与重点战法开关，落盘到 filesDir/land_opts.json，
       由 :tun 进程（真正发通知/画悬浮窗的地方）读。跨进程只能走文件。 */
    data class Opts(
        val excludeOurs: Boolean = true,
        val excludeGarrison: Boolean = true,
        val excludeDemolish: Boolean = true,
        val excludeSparta: Boolean = true,
        val keySkillsOnly: Boolean = false,
        val keySkills: List<String> = KEY_SKILLS_DEFAULT
    )

    /** 重点战法（用户 2026-12-02 指定，顺序即展示优先级） */
    val KEY_SKILLS_DEFAULT = listOf(
        "枭雄", "战必断金", "磐阵善守", "反计之策", "一夫当关", "百战无怯", "空城",
        "舍身卫主", "白衣渡江", "名其虚实", "神兵天降", "大赏三军", "避其锋芒",
        "无心恋战", "垒实迎击"
    )

    /** wid -> 该格上的队伍（同一支部队以 marchId/玩家名去重，保留最新状态）。 */
    private val index = ConcurrentHashMap<Int, MutableList<Team>>()

    @Volatile
    var enabled: Boolean = true

    @Volatile
    var pushed: Int = 0
        private set

    @Volatile
    var lastText: String = ""
        private set

    /** 最近一次命中用的编码形态（text / u16le / varint …）：现场排查就看它。 */
    @Volatile
    var lastMode: String = ""
        private set

    /** 最近一次出征：目标格 + 出发城 + 第几队（由 cmd=6 解出）。诊断页直接显示。 */
    @Volatile
    var lastMarch: String = ""
        private set

    private var ctx: Context? = null

    /**
     * 诊断落盘文件。数据获取在 :tun 子进程，界面在 :main 主进程，两边各有自己的
     * LandWatch 实例（索引不共享）。:tun 定期把索引规模与上行猎取统计写到这里，
     * :main 直接读文件展示 —— 否则界面上永远是「0 格 0 队」。
     */
    private var diagFile: java.io.File? = null

    /** 提醒开关也跨进程：界面写文件，数据获取进程每次推送前读。 */
    private var flagFile: java.io.File? = null

    /**
     * 悬浮窗形态也跨进程：auto=按需弹出（点地才出现、几秒收起）/
     * pin=持续显示（常驻小窗，点地后原地更新）。界面写，推送进程读。
     */
    private var displayFile: java.io.File? = null

    /**
     * 查询源也跨进程：界面（JS 启动弹窗）写文件，数据获取进程每次推送前读。
     * personal=只用本机索引，不问服务端；alliance=本地优先+服务端补全（历史行为）。
     */
    private var sourceFile: java.io.File? = null

    /** 「清空诊断」跨进程信号：主进程放这个文件，数据获取进程看到就清 Python 侧计数。 */
    private var clearFlag: java.io.File? = null

    /** 悬浮窗展示设置（过滤开关 + 重点战法）：主进程写，数据获取进程读。 */
    private var optsFile: java.io.File? = null
    @Volatile private var optsCache: Opts? = null
    @Volatile private var optsCacheAt = 0L
    /** 缓存对应的文件 mtime：另一个进程改写后立刻失效（跨进程改设置即时生效）。 */
    @Volatile private var optsMtime = 0L

    /* ---------- 本机库阵容索引（roster_index.json） ----------
       【2026-12-01】用户口径：悬浮窗要读本机库，不靠云端。
       原生进程读不到 WebView 的 sql.js，所以由网页侧把本机库里的
       「玩家 → 最近几支队伍（武将/等级/战法）」导成 JSON 落盘，这里读。
       文件不存在 / 解析失败 = 退回服务端补全，绝不把悬浮窗弄空。 */
    private var rosterFile: java.io.File? = null
    @Volatile private var rosterMap: Map<String, Team> = emptyMap()
    @Volatile private var rosterAt = 0L
    @Volatile private var rosterMtime = 0L

    private var bridgeRef: StzbBridge? = null
    private var lastDiagAt = 0L

    /** 悬浮窗弹不出来（没授权/启动失败）只提示一次，别每点一次地就 Toast 一次。 */
    @Volatile private var overlayWarned = false

    /** 服务端查询放到独立线程，绝不阻塞数据获取线程。 */
    private val netPool = Executors.newSingleThreadExecutor { r -> Thread(r, "land-teams-fetch") }

    fun attach(context: Context) {
        ctx = context.applicationContext
        val dir = ctx!!.filesDir
        diagFile = java.io.File(dir, "land_diag.json")
        flagFile = java.io.File(dir, "land_notify.txt")
        clearFlag = java.io.File(dir, "land_clear.flag")
        displayFile = java.io.File(dir, "land_display.txt")
        /* 【2026-12-04】查询源文件名加 v2：旧文件里存的多半是 alliance（历史默认），
         * 而用户这次的口径是「悬浮窗只从本机取数，云端只做同步」。换文件名让老值
         * 自然失效，新默认走 SRC_PERSONAL；前端「进软件选查询源」仍可切回同盟。 */
        sourceFile = java.io.File(dir, "land_source_v2.txt")
        optsFile = java.io.File(dir, "land_opts.json")
        // 设置缓存失效：另一个进程刚写了新文件，本进程 3 秒内必须看到
        optsCacheAt = 0L
        // 【2026-12-01】本机库阵容索引：网页侧（js/roster-index.js）从本机库导出后写到这儿。
        // 原生进程读不到 WebView 里的 sql.js，这是「悬浮窗读本机库」的唯一通道。
        rosterFile = java.io.File(dir, "roster_index.json")
        ensureChannel()
    }

    /** 数据获取进程启动时把解码桥交给这里，用于读上行猎取统计。 */
    fun bindBridge(b: StzbBridge) {
        bridgeRef = b
    }

    /**
     * 当前推送模式（跨进程读文件，未写过按「系统通知」）。
     * 兼容历史取值："1"=notify、"0"=off。
     */
    fun getMode(): String {
        val f = flagFile ?: return if (enabled) MODE_NOTIFY else MODE_OFF
        return try {
            if (f.exists()) normalizeMode(f.readText().trim()) else if (enabled) MODE_NOTIFY else MODE_OFF
        } catch (_: Throwable) {
            if (enabled) MODE_NOTIFY else MODE_OFF
        }
    }

    /** 设置推送模式并落盘；旧版开关仍可通过 setNotifyEnabled 使用。 */
    fun setMode(mode: String) {
        val m = normalizeMode(mode)
        enabled = m != MODE_OFF
        overlayWarned = false          // 重新选一次模式就允许再提示一次权限问题
        runCatching { flagFile?.writeText(m) }
    }

    private fun normalizeMode(v: String): String = when (v) {
        "1" -> MODE_NOTIFY
        "0" -> MODE_OFF
        MODE_NOTIFY, MODE_OVERLAY, MODE_OFF -> v
        else -> MODE_NOTIFY
    }

    fun isEnabled(): Boolean = getMode() != MODE_OFF

    fun setNotifyEnabled(on: Boolean) = setMode(if (on) MODE_NOTIFY else MODE_OFF)

    /**
     * 悬浮窗形态：auto（按需弹出，默认）/ pin（持续显示）。
     * 只在 mode=overlay 时有意义；通知形态永远是一次性通知，不受它影响。
     */
    fun getDisplay(): String {
        val f = displayFile ?: return OverlayService.DISPLAY_AUTO
        return try {
            if (f.exists()) OverlayService.normalizeDisplay(f.readText().trim())
            else OverlayService.DISPLAY_AUTO
        } catch (_: Throwable) {
            OverlayService.DISPLAY_AUTO
        }
    }

    fun setDisplay(v: String) {
        val d = OverlayService.normalizeDisplay(v)
        runCatching { displayFile?.writeText(d) }
    }

    /**
     * 当前查询源（跨进程读文件，未写过按「同盟」= 历史行为：本地优先+服务端补全）。
     * 每次进软件 JS 都会弹窗让用户重选一次，所以这里只做落盘与读取。
     */
    fun getSource(): String {
        /* 【2026-12-04】默认 personal：悬浮窗只从本机取数。
         * 文件不存在（新装 / 首次升级到 2.1.9）一律按本机处理；
         * 用户在「悬浮窗显示 → 查询源」里主动选同盟才走云端补全。 */
        val f = sourceFile ?: return SRC_PERSONAL
        return try {
            if (f.exists() && f.readText().trim() == SRC_ALLIANCE) SRC_ALLIANCE else SRC_PERSONAL
        } catch (_: Throwable) {
            SRC_PERSONAL
        }
    }

    fun setSource(src: String) {
        val v = if (src.trim().lowercase() == SRC_PERSONAL) SRC_PERSONAL else SRC_ALLIANCE
        runCatching { sourceFile?.writeText(v) }
    }

    /**
     * 悬浮窗展示设置（跨进程读文件，3 秒缓存）。
     * 文件不存在 / 解析失败 = 全默认（过滤全开、不只看重点战法），绝不因为设置坏了把悬浮窗弄空。
     */
    fun getOpts(): Opts {
        val now = System.currentTimeMillis()
        val f = optsFile ?: return Opts()
        // 【2026-12-02】缓存不能只看时间：设置页在 :main 进程写文件，悬浮窗在 :tun
        // 进程读，两个进程各有各的缓存。原来纯 3 秒过期，用户「改完设置马上点地」
        // 会命中另一进程的旧缓存，表现就是「开关点了没用」。现在先比 mtime：
        // 文件被别的进程改过就立刻重读，3 秒只是兜底（避免频繁 stat）。
        val mt = try { f.lastModified() } catch (_: Throwable) { 0L }
        optsCache?.let { if (mt == optsMtime && now - optsCacheAt < 3000) return it }
        var o = Opts()
        try {
            if (f.exists()) {
                val j = JSONObject(f.readText())
                val ks = ArrayList<String>()
                j.optJSONArray("keySkills")?.let { a ->
                    for (i in 0 until a.length()) {
                        val s = a.optString(i, "").trim()
                        if (s.isNotEmpty()) ks.add(s)
                    }
                }
                o = Opts(
                    excludeOurs = j.optBoolean("excludeOurs", true),
                    excludeGarrison = j.optBoolean("excludeGarrison", true),
                    excludeDemolish = j.optBoolean("excludeDemolish", true),
                    excludeSparta = j.optBoolean("excludeSparta", true),
                    keySkillsOnly = j.optBoolean("keySkillsOnly", false),
                    keySkills = if (ks.isEmpty()) KEY_SKILLS_DEFAULT else ks
                )
            }
        } catch (_: Throwable) { o = Opts() }
        optsCache = o
        optsCacheAt = now
        optsMtime = mt
        return o
    }

    /** 主进程（网页设置页）写设置；写完后本进程缓存立即失效。 */
    fun setOpts(o: Opts) {
        optsCache = o
        optsCacheAt = System.currentTimeMillis()
        try {
            val a = JSONArray()
            o.keySkills.forEach { a.put(it) }
            val j = JSONObject()
                .put("excludeOurs", o.excludeOurs)
                .put("excludeGarrison", o.excludeGarrison)
                .put("excludeDemolish", o.excludeDemolish)
                .put("excludeSparta", o.excludeSparta)
                .put("keySkillsOnly", o.keySkillsOnly)
                .put("keySkills", a)
            optsFile?.writeText(j.toString())
            // 写完立刻记下新 mtime，否则本进程下一次 getOpts 会以为文件「变了」再读一遍
            optsMtime = try { optsFile?.lastModified() ?: 0L } catch (_: Throwable) { 0L }
        } catch (_: Throwable) { /* 落盘失败只影响下次重启，当前进程已生效 */ }
    }

    /** 开启「重点战法标记」后，只保留重点战法（其余战法不显示）。 */
    fun applyKeySkills(skills: List<Skill>): List<Skill> {
        val o = getOpts()
        if (!o.keySkillsOnly) return skills
        return skills.filter { s -> o.keySkills.any { k -> s.name.contains(k) } }
    }

    fun ensureChannel(context: android.content.Context? = ctx) {
        val c = context ?: return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = c.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CH_ID) != null) return
        val ch = NotificationChannel(CH_ID, CH_NAME, NotificationManager.IMPORTANCE_HIGH)
        ch.description = "点击土地时，提示该格停留/行军中的队伍与武将兵种"
        ch.enableVibration(true)
        nm.createNotificationChannel(ch)
    }

    /* ---------- 【2026-12-05】悬浮窗专用：本机「我方阵营」证据 ----------
     * 不再依赖 Python 桥的 cmd100 unionId（那个值为 0 时，桥会把所有带玩家名的
     * 队伍一律标成 enemy —— 悬浮窗就彻底分不清敌我）。这里只读本机已缓存的
     * 解码消息：teamUser / allianceInfo 自带的 unionId、unionName 就是这次抓的
     * 本盟声明；teamUser 的行还能给出本盟角色 ID 与名字。
     * 只影响悬浮窗这一条渲染路径，其它页面/接口一律不动。 */
    private data class SelfScope(
        val ids: Set<String> = emptySet(),
        val names: Set<String> = emptySet(),
        val roleIds: Set<String> = emptySet(),
        val memberNames: Set<String> = emptySet(),
        val at: Long = 0L
    )
    @Volatile private var selfScope = SelfScope()

    private fun normUnionName(s: String): String =
        s.trim().replace(Regex("[\\s|丨┃·・—\\-_（）()\\[\\]【】]"), "")

    private fun sameUnionName(a: String, b: String): Boolean {
        if (a == b) return true
        val x = normUnionName(a); val y = normUnionName(b)
        if (x.isEmpty() || y.isEmpty()) return false
        if (x == y) return true
        return x.length >= 3 && y.length >= 3 && (x.contains(y) || y.contains(x))
    }

    /** 从一批解码消息里增量收集本盟证据；调用方保证在同一线程或同步块里。 */
    private fun collectSelfScopeFrom(arr: JSONArray, base: SelfScope): SelfScope {
        val ids = base.ids.toMutableSet()
        val names = base.names.toMutableSet()
        val rids = base.roleIds.toMutableSet()
        val mns = base.memberNames.toMutableSet()
        for (i in 0 until arr.length()) {
            val m = arr.optJSONObject(i) ?: continue
            val type = m.optString("type")
            if (type == "teamUser" || type == "allianceInfo") {
                val data = m.optJSONObject("data")
                val uid = m.optString("unionId").ifBlank { data?.optString("unionId") ?: "" }.trim()
                if (uid.isNotBlank() && uid != "0") ids.add(uid)
                val un = m.optString("unionName").ifBlank {
                    data?.optString("unionName") ?: data?.optString("gameUnionName") ?: ""
                }.trim()
                if (un.isNotBlank()) names.add(un)
            }
            if (type == "teamUser") {
                val rows = m.optJSONArray("data") ?: continue
                for (j in 0 until rows.length()) {
                    val r = rows.optJSONObject(j) ?: continue
                    val rid = r.optString("roleId").ifBlank { r.optString("role_id") }.trim()
                    if (rid.isNotBlank() && rid != "0") rids.add(rid)
                    val nm = r.optString("name").ifBlank { r.optString("roleName") }.trim()
                    if (nm.isNotBlank()) mns.add(nm)
                }
            }
        }
        return SelfScope(ids.toSet(), names.toSet(), rids.toSet(), mns.toSet(), System.currentTimeMillis())
    }

    /** 首次进入时从本机消息缓存补一份（15 秒内不重复读库）。 */
    private fun loadSelfScope() {
        val now = System.currentTimeMillis()
        if (selfScope.at > 0 && now - selfScope.at < 15000) return
        var sc = selfScope
        try {
            for (type in arrayOf("allianceInfo", "teamUser")) {
                // 未初始化时会抛 UninitializedPropertyAccessException，下面的兜底吞掉即可
                val raw = AppStore.store.getMessages(type, 30, 0)
                if (raw.isNotBlank()) sc = collectSelfScopeFrom(JSONArray(raw), sc)
            }
        } catch (_: Throwable) {
        }
        selfScope = sc.copy(at = now)
    }

    /** 悬浮窗唯一敌我判定：盟名（实时）> 阵营ID > 角色ID > 玩家名；判不出给空串。 */
    private fun localSideOf(t: JSONObject): String {
        val sc = selfScope
        val uid = t.optString("unionId").trim()
        val uname = t.optString("alliance").trim()
        val rid = t.optString("roleId").trim()
        val player = t.optString("player").trim()
        // ① 盟名：跨服 union_id 撞号时唯一可靠的实时归属
        if (uname.isNotEmpty() && sc.names.isNotEmpty()) {
            return if (sc.names.any { sameUnionName(uname, it) }) "ours" else "enemy"
        }
        // ② 用户口径：5028 的阵营ID 对 本盟（抓到的名单/概况）的 unionId
        if (uid.isNotEmpty() && uid != "0" && sc.ids.isNotEmpty()) {
            return if (sc.ids.contains(uid)) "ours" else "enemy"
        }
        // ③ 名单硬证据：角色ID，再玩家名
        if (rid.isNotEmpty() && sc.roleIds.contains(rid)) return "ours"
        if (player.isNotEmpty() && sc.memberNames.contains(player)) return "ours"
        // ④ 本盟证据一个都没有就别猜（旧版「有玩家名=敌方」会把全部队伍标成敌方，
        //    正是这次分不清敌我的根因）。宁可显示但不贴标签，也不整屏误标。
        return ""
    }

    // ---- 索引维护 ---------------------------------------------------------

    /** 从解码后的消息 JSON 里吸收 marchTeam（5028）。 */
    fun absorb(json: String) {
        if (json.isEmpty() || json == "[]") return
        try {
            val arr = JSONArray(json)
            // 本批如果带 cmd100 概况 / 成员名单，先更新本盟 ID 证据，再用它判这批行军
            if (selfScope.at == 0L) loadSelfScope()
            // 【2026-12-10】再从账号绑定盟名的阵容索引补一次本盟盟名：清库后 cmd100
            // 没了也能靠盟名判敌我。ensureRoster 内部 5 分钟缓存，不会每帧读盘。
            ensureRoster()
            selfScope = collectSelfScopeFrom(arr, selfScope)
            for (i in 0 until arr.length()) {
                val msg = arr.optJSONObject(i) ?: continue
                if (msg.optString("type") != "marchTeam") continue
                val rows = msg.optJSONArray("data") ?: continue
                for (j in 0 until rows.length()) {
                    val t = rows.optJSONObject(j) ?: continue
                    // 【2026-11-27】驻守/停留帧常常只带锚点（toCoord 为空），以前这里
                    // 直接 continue —— 本地索引里根本没有这条记录，于是「点要塞里的
                    // 驻守队」在安卓端一条都弹不出来（服务端有、本机没有）。
                    // 按 目标 → 锚点 → 出发 依次兜底，取它此刻实际所在的坐标。
                    val coord = parseCoord(t.opt("toCoord"))
                        ?: parseCoord(t.opt("anchorCoord"))
                        ?: parseCoord(t.opt("fromCoord"))
                        ?: continue
                    val x = coord.first
                    val y = coord.second
                    if (x < 8 || x > 1498 || y < 8 || y > 1498) continue
                    val team = toTeam(t, x * 10000 + y)
                    val key = team.marchId.ifBlank { team.player }
                    val list = index.getOrPut(team.wid) { mutableListOf() }
                    synchronized(list) {
                        list.removeAll { (it.marchId.ifBlank { it.player }) == key }
                        list.add(team)
                    }
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun toTeam(t: JSONObject, wid: Int): Team {
        val heroes = mutableListOf<Hero>()
        val hs = t.optJSONArray("heroes")
        if (hs != null) {
            for (k in 0 until hs.length()) {
                val h = hs.optJSONObject(k) ?: continue
                heroes.add(
                    Hero(
                        name = h.optString("name"),
                        troop = h.optString("troop"),
                        level = h.optInt("level"),
                        skills = parseSkills(h.optJSONArray("skills"))
                    )
                )
            }
        }
        val types = mutableListOf<String>()
        t.optJSONArray("troopTypes")?.let { a ->
            for (k in 0 until a.length()) a.optString(k).takeIf { it.isNotBlank() }?.let { types.add(it) }
        }
        val seats = mutableListOf<SeatTroop>()
        t.optJSONArray("troopSeats")?.let { a ->
            for (k in 0 until a.length()) {
                val st = a.optJSONObject(k) ?: continue
                val name = st.optString("troop").ifBlank { st.optString("troopName") }
                if (name.isNotBlank()) seats.add(SeatTroop(st.optString("position"), name))
            }
        }
        return Team(
            wid = wid,
            player = t.optString("player"),
            alliance = t.optString("alliance"),
            // 【2026-12-05】悬浮窗本地判定优先，不信 Python 桥在 self union 未知时
            // 写下的「有玩家名=enemy」。ID/盟名证据都拿不到时才保留原值。
            side = localSideOf(t).ifBlank { t.optString("side") },
            roleId = t.optString("roleId"),
            state = t.optString("stateLabel").ifBlank { t.optString("state") },
            arriveAt = t.optString("arriveAt"),
            remainSec = t.optInt("remainSec", -1),
            marchId = t.optString("marchId"),
            heroes = heroes,
            troopTypes = types,
            teamType = t.optString("teamType"),
            seats = seats,
            dirLabel = t.optString("dirLabel"),
            stateDetail = t.optString("stateDetail"),
            pointName = t.optString("pointName"),
            troopSeatText = t.optString("troopSeatText"),
            demolish = t.optBoolean("demolish", false),
            spartan = t.optBoolean("spartan", false)
        )
    }

    /** 战法数组 → 展示用数据；本地索引没有战法，服务端补全的才有。 */
    private fun parseSkills(a: JSONArray?): List<Skill> {
        if (a == null) return emptyList()
        val out = ArrayList<Skill>()
        for (i in 0 until a.length()) {
            val o = a.optJSONObject(i) ?: continue
            val name = o.optString("name")
            if (name.isNotBlank()) out.add(Skill(name, o.optInt("level")))
        }
        return out
    }

    /**
     * 服务端返回的队伍 → 本地展示模型。服务端已过滤撤退队伍并补全战法，
     * 这里是推送渲染的主数据源；请求失败才退回本地索引。
     */
    private fun fromServerJson(arr: JSONArray?): List<Team> {
        if (arr == null) return emptyList()
        val out = ArrayList<Team>()
        for (i in 0 until arr.length()) {
            val t = arr.optJSONObject(i) ?: continue
            val heroes = ArrayList<Hero>()
            t.optJSONArray("heroes")?.let { hs ->
                for (k in 0 until hs.length()) {
                    val h = hs.optJSONObject(k) ?: continue
                    val name = h.optString("name")
                    if (name.isBlank()) continue
                    // 服务端战报推测出的真武将带 troop/troopSystem（如「轻骑兵」），
                    // 旧代码这里写死空串，导致弹窗只显示武将名+战法、丢掉兵种。
                    val troopName = h.optString("troop").ifBlank { h.optString("troopSystem") }
                    heroes.add(Hero(name, troopName, h.optInt("level"), parseSkills(h.optJSONArray("skills"))))
                }
            }
            val types = ArrayList<String>()
            t.optJSONArray("troopTypes")?.let { a ->
                for (k in 0 until a.length()) a.optString(k).takeIf { it.isNotBlank() }?.let { types.add(it) }
            }
            val dirKey = t.optString("dir")
            // 「正在撤离」= 队伍刚从这一格撤走（地块多半被敌方占了），比笼统的
            // 「撤退」更能说明用户点的这块地上发生了什么
            val label = if (dirKey == "leave") "正在撤离" else t.optString("stateLabel").ifBlank {
                when (dirKey) {
                    "to" -> "向此格行军"
                    "from" -> "离开此格"
                    "anchor" -> "驻守"
                    else -> t.optString("state")
                }
            }
            // 服务端给的是 unix 秒，格式化成 HH:mm:ss；缺省（驻守队）就留空。
            val arriveSec = t.optLong("arriveAt", 0L)
            val arriveText = if (arriveSec > 0) {
                val cal = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("Asia/Shanghai"))
                cal.timeInMillis = arriveSec * 1000L
                String.format("%02d:%02d:%02d", cal.get(java.util.Calendar.HOUR_OF_DAY),
                    cal.get(java.util.Calendar.MINUTE), cal.get(java.util.Calendar.SECOND))
            } else ""
            val seatList = ArrayList<SeatTroop>()
            t.optJSONArray("troopSeats")?.let { a ->
                for (k in 0 until a.length()) {
                    val so = a.optJSONObject(k) ?: continue
                    val nm = so.optString("name").ifBlank {
                        so.optString("troopName").ifBlank { so.optString("troop") }
                    }.ifBlank { so.optString("troopSystem") }
                    if (nm.isNotBlank()) seatList.add(SeatTroop(so.optString("position"), nm))
                }
            }
            out.add(
                Team(
                    wid = 0,
                    player = t.optString("player"),
                    alliance = t.optString("alliance"),
                    side = t.optString("side"),
                    // 【2026-12-03】服务端也下发 roleId：mergeTeams 按「roleId+槽位」配对，
                    // 缺了它本地/服务端两队会配不上，阵容与战法补全整段失效。
                    roleId = t.optString("roleId"),
                    state = label,
                    arriveAt = arriveText,
                    remainSec = t.optInt("remainSec", -1),
                    marchId = t.optString("id"),
                    heroes = heroes,
                    troopTypes = types,
                    teamType = t.optString("teamType"),
                    seats = seatList,
                    dirLabel = t.optString("dirLabel"),
                    stateDetail = t.optString("stateDetail"),
                    pointName = t.optString("pointName"),
                    rosterConfidence = t.optString("rosterConfidence"),
                    rosterNote = t.optString("rosterNote"),
                    troopSeatText = t.optString("troopSeatText"),
                    troopSlotText = t.optString("troopSlotText"),
                    demolish = t.optBoolean("demolish", false),
                    spartan = t.optBoolean("spartan", false)
                )
            )
        }
        return out
    }

    private fun parseCoord(v: Any?): Pair<Int, Int>? {
        if (v == null || v == JSONObject.NULL) return null
        if (v is JSONArray && v.length() >= 2) {
            return Pair(v.optInt(0, -1), v.optInt(1, -1))
        }
        if (v is JSONObject) {
            return Pair(v.optInt("x", -1), v.optInt("y", -1))
        }
        val s = v.toString().trim()
        if (s.isEmpty() || s == "null") return null
        val parts = s.split(',')
        if (parts.size >= 2) {
            return Pair(parts[0].trim().toIntOrNull() ?: -1, parts[1].trim().toIntOrNull() ?: -1)
        }
        return null
    }

    // ---- 上行触发 ---------------------------------------------------------

    /** 数据获取层每收到一段上行字节调用一次。命中「点地块」且该格有队伍就发通知。 */
    fun onUpstream(bridge: StzbBridge, key: String, data: ByteArray) {
        val json = try {
            bridge.feedUp(key, data)
        } catch (e: Throwable) {
            AppLog.err("上行解析失败：${e.message}")
            return
        }
        // 出征请求（cmd=6）跟「点地提醒」开关无关：它是诊断/观察信息，任何时候都记。
        // 明文形如 [目标wid, 部队ID, 0,0,0,"",0,0,[],0,0]，Python 侧已拆成出发城与槽位。
        if (json.isNotEmpty() && json != "[]") {
            try {
                val arr = JSONArray(json)
                for (i in 0 until arr.length()) {
                    val msg = arr.optJSONObject(i) ?: continue
                    if (msg.optString("type") != "march") continue
                    val rows = msg.optJSONArray("data") ?: continue
                    val r = rows.optJSONObject(0) ?: continue
                    val tx = r.optInt("tx", -1)
                    val ty = r.optInt("ty", -1)
                    if (tx < 0 || ty < 0) continue
                    lastMarch = if (r.isNull("cx")) {
                        "目标 ($tx,$ty)"
                    } else {
                        "第" + r.optInt("slot") + "队 (" + r.optInt("cx") + "," +
                            r.optInt("cy") + ") -> ($tx,$ty)"
                    }
                    AppLog.log("出征 $lastMarch")
                }
            } catch (e: Throwable) {
                AppLog.err("出征解析异常：${e.message}")
            }
        }
        // 不管有没有命中、也不管提醒开关是否关闭，都要落诊断：
        // 「点了地没提醒」现场排查全靠这份统计，不能因为关了提醒就断掉。
        persistDiag(bridge)
        if (!isEnabled()) return
        if (json.isEmpty() || json == "[]") return
        try {
            val arr = JSONArray(json)
            for (i in 0 until arr.length()) {
                val msg = arr.optJSONObject(i) ?: continue
                if (msg.optString("type") != "mapClick") continue
                val rows = msg.optJSONArray("data") ?: continue
                for (j in 0 until rows.length()) {
                    val r = rows.optJSONObject(j) ?: continue
                    val x = r.optInt("x", -1)
                    val y = r.optInt("y", -1)
                    if (x < 0 || y < 0) continue
                    // 本地索引（带实时状态）作为网络失败时的兜底；正常渲染优先用服务端数据
                    var fallback = lookup(x, y)
                    if (fallback.isEmpty()) fallback = fromJson(r.optJSONArray("teams"))
                    val hitMode = r.optString("mode").ifBlank { "mapClick" }
                    fetchAndPush(x, y, hitMode, fallback)
                }
            }
        } catch (e: Throwable) {
            AppLog.err("土地推送异常：${e.message}")
        }
    }

    /** Python 返回的 teams 数组 → Team 列表（本地索引为空时兜底）。 */
    private fun fromJson(arr: JSONArray?): List<Team> {
        if (arr == null) return emptyList()
        val out = ArrayList<Team>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            out.add(toTeam(o, 0))
        }
        return out
    }

    /**
     * 点地后先问服务端要带战法的队伍来补全，但【本地 5028 索引始终是主数据源】。
     * 登录令牌存在主进程的 SharedPreferences（CaptureConfig），ApiBridge 会自动带上。
     *
     * 【2026-11-26 重要修复】两级 bug 导致「登录后反而不显示」：
     *  1) ApiBridge.request() 统一把响应包成 {ok(HTTP),status,data:<服务端原始响应>}，
     *     旧代码却读 res.teams（顶级），真正数据在 res.data.teams → 永远读成 null；
     *  2) fromServerJson(null) 返回「空列表」而非 null，`serverTeams ?: fallback` 的
     *     Elvis 因左边非空而不生效 → 本地实时索引被空结果吞掉，只剩「无队伍或无数据」。
     *     不登录时接口 requireAuth 返回 401 → res.ok=false → serverTeams=null → 才走 fallback，
     *     于是出现「不登录有队伍、一登录就没队伍」的反直觉现象。
     * 现在改为：本地优先，服务端只用来补真武将名/战法，绝不覆盖本地实时状态。
     */
    /**
     * 【2026-12-10 用户口径：悬浮窗 / 所有页面一律只读本机库或本机缓存，绝不读云端】
     *
     * 历史：曾有一段时间同盟模式会点地后 POST /api/platform/land/teams 找服务端
     * 「补全武将名/战法」。服务端一旦清库（DATA_EPOCH 变更）或卡顿，补全就返回空，
     * 表现为「不显示敌军、只显示兵种」——因为 5028 帧本身只有兵种编号，真武将名
     * 全靠本机库阵容索引（roster_index.json）补，云端那条路既慢又不可靠。
     *
     * 现在：无论查询源是 personal 还是 alliance，**一律只用本机数据直出**：
     *   本机 5028 实时索引（状态/到达/阵位兵种）+ 本机库阵容索引（真武将名/战法）。
     * 不再请求云端，也不让显示依赖网络。查询源设置项保留但仅影响文案，不改数据源。
     */
    private fun fetchAndPush(x: Int, y: Int, mode: String, fallback: List<Team>) {
        val display = getMode()
        val local = applyRoster(fallback)
        if (local.isEmpty() && display != MODE_OVERLAY) return
        push(x, y, local, display, false)
    }

    /** 两份展示数据是否等价（只比会影响画面/通知文案的字段）。 */
    private fun sameRender(a: List<Team>, b: List<Team>): Boolean {
        if (a.size != b.size) return false
        for (i in a.indices) {
            val x = a[i]; val y = b[i]
            if (x.player != y.player || x.side != y.side) return false
            if (x.heroes.size != y.heroes.size) return false
            for (k in x.heroes.indices) {
                val hx = x.heroes[k]; val hy = y.heroes[k]
                if (hx.name != hy.name || hx.troop != hy.troop || hx.skills.size != hy.skills.size) return false
            }
            if (x.demolish != y.demolish || x.spartan != y.spartan) return false
        }
        return true
    }

    /**
     * 本地索引优先 + 服务端补全。
     * - 本地有队伍：以本地的实时字段（状态/到达/位置）为准；服务端若给出真武将名
     *   （战报推测，非 #编号），用它替换本地的假编号并带上战法。
     * - 本地没有、服务端有：用服务端兜底（战报推测出的驻守队等）。
     * - 都不加新队伍：服务端的数据只作为「补全」，不会往本地地图里塞本地没抓到的队伍，
     *   避免服务端内存与本地 5028 不同步时显示错格。
     */
    private fun mergeTeams(local: List<Team>, server: List<Team>?): List<Team> {
        if (local.isEmpty()) return server ?: emptyList()
        if (server.isNullOrEmpty()) return local
        // 【2026-12-03】以前只按玩家名合并：同一玩家的两支队伍同时在外（很常见），
        // 后一条会把前一条的阵容/兵种覆盖过来，点地看到的是「张冠李戴」的阵容。
        // 现在用与服务端同一个队伍键：角色ID + 行军号末位槽位（没有角色ID退回玩家名）。
        fun keyOf(t: Team): String {
            val mid = t.marchId.trim()
            val slot = if (mid.isNotEmpty() && mid.all { it.isDigit() }) (mid.toLong() % 10).toString() else ""
            val who = t.roleId.trim().ifBlank { t.player.trim() }
            if (who.isNotEmpty() && slot.isNotEmpty()) return "$who#$slot"
            return t.marchId.trim().ifBlank { t.player.trim() }
        }
        val byKey = HashMap<String, Team>()
        // 玩家名兜底表：只有该玩家在服务端结果里唯一时才用（同玩家两支队伍时不猜，交给 keyOf）
        val byPlayer = HashMap<String, Team>()
        val dupPlayer = HashSet<String>()
        server.forEach {
            byKey[keyOf(it)] = it
            val p = it.player.trim()
            if (p.isNotEmpty()) {
                if (byPlayer.containsKey(p)) dupPlayer.add(p) else byPlayer[p] = it
            }
        }
        dupPlayer.forEach { byPlayer.remove(it) }
        return local.map { lt ->
            val st = byKey[keyOf(lt)] ?: byPlayer[lt.player.trim()]
            if (st == null) return@map lt
            val hasRealName = st.heroes.any { it.name.isNotBlank() && !it.name.startsWith("#") }
            // 本地有队伍时状态/时间以本地为准；阵容与兵种描述取服务端（本地没有这套信息）。
            // 服务端判不出阵容时把 rosterConfidence='none' 一起带过来，弹窗才能说清
            // 「是推不出来」而不是「数据端漏发」。
            lt.copy(
                heroes = if (hasRealName) st.heroes else lt.heroes,
                // 【2026-12-03 改判据】服务端与本地各有一份名单，冲突时按「显示」
                // 处理：只要有一边说敌方就当我方之外的队伍照常显示。
                // 12-02 那版是「任一来源说我方即我方」，本机名单一旦被别的区服
                // 污染（角色ID 跨服撞号），整片敌人被标成我方、被「隐藏我方」
                // 一起隐藏 —— 用户看到「所有敌方都不见了」。战略上漏显示敌人
                // 比多显示一支队友危险得多，所以冲突永远倾向显示。
                side = when {
                    st.side == "enemy" || lt.side == "enemy" -> "enemy"
                    st.side == "ours" || lt.side == "ours" -> "ours"
                    else -> ""
                },
                troopTypes = if (st.troopTypes.isNotEmpty()) st.troopTypes else lt.troopTypes,
                teamType = if (st.teamType.isNotEmpty()) st.teamType else lt.teamType,
                seats = if (st.seats.isNotEmpty()) st.seats else lt.seats,
                dirLabel = if (st.dirLabel.isNotEmpty()) st.dirLabel else lt.dirLabel,
                stateDetail = if (st.stateDetail.isNotEmpty()) st.stateDetail else lt.stateDetail,
                pointName = if (st.pointName.isNotEmpty()) st.pointName else lt.pointName,
                rosterConfidence = if (hasRealName) st.rosterConfidence else
                    (st.rosterConfidence.ifEmpty { lt.rosterConfidence }),
                rosterNote = if (hasRealName) st.rosterNote else (st.rosterNote.ifEmpty { lt.rosterNote }),
                troopSeatText = if (st.troopSeatText.isNotEmpty()) st.troopSeatText else lt.troopSeatText,
                // 服务端判定（拆迁/斯巴达）优先：本地索引没有战法/等级，自己判会漏
                demolish = st.demolish || lt.demolish,
                spartan = st.spartan || lt.spartan
            )
        }
    }

    /**
     * 载入本机库阵容索引（最多 5 分钟一次）。
     * 结构：{"at":ts,"v":1,"players":{"玩家名":[{k,lv,sk,h:[{n,lv,sk:[战法名]}]}]}}
     */
    private fun ensureRoster() {
        val f = rosterFile ?: return
        if (!f.exists()) return
        // 【2026-12-10】按文件 mtime 失效，不再用固定 5 分钟：
        // 阵容索引由网页侧在数据落地后重写（手动/自动同步 + 对账三处钩子），
        // 文件一变悬浮窗就要立刻重读 —— 尤其新索引带上了账号绑定盟名（unionName），
        // 敌我判定等不起 5 分钟。mtime 没变时仍走缓存，不会每帧读盘。
        val mtime = try { f.lastModified() } catch (_: Throwable) { 0L }
        if (rosterAt > 0L && mtime == rosterMtime) return
        val now = System.currentTimeMillis()
        rosterAt = now
        rosterMtime = mtime
        try {
            val idxJson = JSONObject(f.readText())
            // 【2026-12-10】把账号绑定的本盟盟名注入敌我判定证据。
            // 战报只带攻守身份和对方盟名，判「我方/敌方」必须有本盟盟名；
            // 清库会清掉 native cmd100 概况（selfScope.names 的主要来源），
            // 但账号绑定盟名不受影响，随阵容索引一起落盘（roster-index.js v2）。
            // 这里补进 selfScope.names，localSideOf() 的盟名比对立刻生效。
            idxJson.optString("unionName", "").trim().takeIf { it.isNotEmpty() }?.let { un ->
                if (!selfScope.names.contains(un)) {
                    selfScope = selfScope.copy(names = selfScope.names + un, at = System.currentTimeMillis())
                }
            }
            val players = idxJson.optJSONObject("players") ?: return
            val out = HashMap<String, Team>()
            val keys = players.keys()
            while (keys.hasNext()) {
                val name = keys.next()
                val arr = players.optJSONArray(name) ?: continue
                var best: Team? = null
                var bestLv = -1
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val hs = ArrayList<Hero>()
                    var lvMax = 0
                    val ha = o.optJSONArray("h") ?: JSONArray()
                    for (j in 0 until ha.length()) {
                        val h = ha.optJSONObject(j) ?: continue
                        val lv = h.optInt("lv", 0)
                        if (lv > lvMax) lvMax = lv
                        val sk = ArrayList<Skill>()
                        val sa = h.optJSONArray("sk") ?: JSONArray()
                        for (k in 0 until sa.length()) {
                            val nm = sa.optString(k, "").trim()
                            if (nm.isNotEmpty()) sk.add(Skill(nm, 0))
                        }
                        hs.add(Hero(h.optString("n", ""), "", lv, sk))
                    }
                    if (hs.isEmpty()) continue
                    val lv2 = o.optInt("lv", lvMax)
                    if (lv2 > bestLv) {
                        bestLv = lv2
                        best = Team(
                            wid = 0, player = name, alliance = "", side = "",
                            state = "", arriveAt = "", remainSec = 0, marchId = "",
                            heroes = hs
                        )
                    }
                }
                if (best != null) out[name] = best
            }
            if (out.isNotEmpty()) rosterMap = out
        } catch (_: Throwable) {
            // 索引坏了就当没有：保持上一份 / 退回服务端补全，不影响点地
        }
    }

    /**
     * 用本机库索引给「还没有真武将名」的队伍补阵容。
     * 只补真名/战法，不动状态、到达时间、阵位兵种 —— 那些只有 5028 实时帧才准。
     */
    private fun applyRoster(local: List<Team>): List<Team> {
        if (local.isEmpty()) return local
        ensureRoster()
        val rm = rosterMap
        if (rm.isEmpty()) return local
        return local.map { t ->
            val hasReal = t.heroes.any { it.name.isNotBlank() && !it.name.startsWith("#") }
            if (hasReal) return@map t
            val rt = rm[t.player] ?: return@map t
            t.copy(
                heroes = rt.heroes,
                rosterConfidence = "local-db",
                rosterNote = "本机库阵容"
            )
        }
    }

    /**
     * 把 :tun 进程的索引规模与上行猎取统计写到 diagFile（最多每 3 秒一次）。
     * 主进程照这份文件显示「已索引格子 / 队伍数 / 上行包数 / 命中形态」。
     */
    private fun persistDiag(bridge: StzbBridge) {
        val f = diagFile ?: return
        // 主进程点过「清空诊断」：先把 Python 侧计数清零，再照常写
        val cf = clearFlag
        if (cf != null && cf.exists()) {
            bridge.clearUp()
            runCatching { cf.delete() }
            lastDiagAt = 0L
        }
        val now = System.currentTimeMillis()
        if (now - lastDiagAt < 3000) return
        lastDiagAt = now
        try {
            val o = JSONObject()
            var cells = 0
            var teams = 0
            index.forEach { (_, v) -> if (v.isNotEmpty()) { cells++; teams += v.size } }
            o.put("cells", cells).put("teams", teams)
            o.put("pushed", pushed).put("enabled", enabled)
            o.put("last", lastText).put("lastMode", lastMode)
            o.put("lastMarch", lastMarch)
            o.put("at", now / 1000)
            val st = runCatching { JSONObject(bridge.landStats()) }.getOrNull()
            if (st != null) {
                o.put("upFrames", st.optInt("upFrames"))
                o.put("upBytes", st.optLong("upBytes"))
                o.put("modes", st.optJSONObject("modes") ?: JSONObject())
                o.put("hits", st.optJSONObject("hits") ?: JSONObject())
            }
            val dump = runCatching { JSONObject(bridge.upDump()) }.getOrNull()
            if (dump != null) o.put("pkts", dump.optJSONArray("pkts") ?: JSONArray())
            // 原子替换：主进程随时可能读到，绝不能让它读到半截 JSON
            val tmp = java.io.File(f.parentFile, "land_diag.tmp")
            tmp.writeText(o.toString())
            if (!tmp.renameTo(f)) {
                f.writeText(o.toString())
                tmp.delete()
            }
        } catch (_: Throwable) {
        }
    }

    fun lookup(x: Int, y: Int): List<Team> {
        val list = index[x * 10000 + y] ?: return emptyList()
        return synchronized(list) { list.toList() }
    }

    fun lookupJson(x: Int, y: Int): String {
        val rows = lookup(x, y)
        return JSONObject()
            .put("x", x).put("y", y)
            .put("count", rows.size)
            .put("teams", rowsToJson(rows))
            .toString()
    }

    /** 队伍列表序列化：本地查询与悬浮窗展示共用同一份带战法的结构。 */
    private fun rowsToJson(rows: List<Team>): JSONArray {
        val arr = JSONArray()
        rows.forEach { t ->
            val o = JSONObject()
                .put("player", t.player)
                .put("alliance", t.alliance)
                .put("side", t.side)
                .put("roleId", t.roleId)
                .put("state", t.state)
                // 【2026-12-03】state 在本地索引里已经是中文标签；再给一份 stateLabel，
                // 悬浮窗卡片的状态兜底分支（stateLabel→state 英文映射）才认得出「出征/驻守」。
                .put("stateLabel", t.state)
                .put("arriveAt", t.arriveAt)
                .put("remainSec", t.remainSec)
                .put("marchId", t.marchId)
            val hs = JSONArray()
            t.heroes.forEach { h ->
                val ho = JSONObject().put("name", h.name).put("troop", h.troop).put("level", h.level)
                val sk = JSONArray()
                h.skills.forEach { sk.put(JSONObject().put("name", it.name).put("level", it.level)) }
                ho.put("skills", sk)
                hs.put(ho)
            }
            o.put("heroes", hs)
            // 壳层「按坐标查」也用这三个字段：敌方无武将时显示兵种构成。
            // 【2026-11-29】troopSeats 从字符串数组升级成 {position, troop} 对象数组，
            // 悬浮窗才能逐阵位独立显示「大营：重骑兵」。
            val ts = JSONArray(); t.troopTypes.forEach { ts.put(it) }
            val ss = JSONArray(); t.seats.forEach {
                ss.put(JSONObject().put("position", it.position).put("troop", it.troop))
            }
            o.put("troopTypes", ts).put("teamType", t.teamType).put("troopSeats", ss)
            // 悬浮窗要用的展示细节：在哪（驻守/赶来）、什么状态、哪个据点、阵容怎么来的
            o.put("dirLabel", t.dirLabel)
                .put("stateDetail", t.stateDetail)
                .put("pointName", t.pointName)
                .put("rosterConfidence", t.rosterConfidence)
                .put("rosterNote", t.rosterNote)
                .put("troopSeatText", t.troopSeatText)
                .put("troopSlotText", t.troopSlotText)
                .put("demolish", t.demolish)
                .put("spartan", t.spartan)
            arr.put(o)
        }
        return arr
    }

    /** 悬浮窗跨组件传参用：坐标 + 带战法的队伍 + 一句说明（全被过滤掉时告诉用户为什么）。 */
    internal fun teamsPayload(x: Int, y: Int, teams: List<Team>, hint: String = ""): String =
        JSONObject().put("x", x).put("y", y).put("teams", rowsToJson(teams))
            .put("hint", hint).toString()

    /**
     * 界面拿到的状态。数据获取进程（:tun）手里有真索引就直接算；
     * 主进程（:main）索引恒为空，改读数据获取进程写下的 land_diag.json。
     */
    fun statsJson(): String {
        val local = localStats()
        if (index.isNotEmpty()) return local
        val f = diagFile
        if (f != null && f.exists()) {
            val txt = runCatching { f.readText() }.getOrNull()
            val o = if (txt.isNullOrBlank()) null else runCatching { JSONObject(txt) }.getOrNull()
            if (o != null) {
                // 开关以主进程写下的文件为准（用户刚点的开关要立刻反映到界面）
                o.put("enabled", isEnabled())
                o.put("mode", getMode())
                o.put("source", getSource())
                o.put("local", false)
                return o.toString()
            }
        }
        return local
    }

    private fun localStats(): String {
        var cells = 0
        var teams = 0
        index.forEach { (_, v) -> if (v.isNotEmpty()) { cells++; teams += v.size } }
        return JSONObject()
            .put("cells", cells)
            .put("teams", teams)
            .put("pushed", pushed)
            .put("enabled", isEnabled())
            .put("mode", getMode())
            .put("source", getSource())
            .put("last", lastText)
            .put("lastMode", lastMode)
            .put("lastMarch", lastMarch)
            .put("local", true)
            .toString()
    }

    /** 现场诊断：最近上行小包 hex + 各形态命中数（主进程从 diag 文件读）。 */
    fun dumpJson(): String {
        val f = diagFile
        if (f != null && f.exists()) {
            val txt = runCatching { f.readText() }.getOrNull()
            val o = if (txt.isNullOrBlank()) null else runCatching { JSONObject(txt) }.getOrNull()
            if (o != null) {
                return JSONObject()
                    .put("upFrames", o.optInt("upFrames"))
                    .put("upBytes", o.optLong("upBytes"))
                    .put("modes", o.optJSONObject("modes") ?: JSONObject())
                    .put("hits", o.optJSONObject("hits") ?: JSONObject())
                    .put("pkts", o.optJSONArray("pkts") ?: JSONArray())
                    .put("downCand", o.optJSONArray("downCand") ?: JSONArray())
                    .put("enabled", isEnabled())
                    .put("pushed", o.optInt("pushed"))
                    .toString()
            }
        }
        return JSONObject().put("upFrames", 0).put("upBytes", 0).toString()
    }

    fun dumpClear() {
        // 只删 diag 文件不够：数据获取进程 3 秒后会把 Python 侧老计数又写回来，
        // 所以留一个信号文件，让那边把计数一起清零。
        runCatching { clearFlag?.writeText(System.currentTimeMillis().toString()) }
        runCatching { diagFile?.delete() }
    }

    fun clear() {
        index.clear()
        pushed = 0
        lastText = ""
        lastMode = ""
    }

    // ---- 通知 -------------------------------------------------------------

    private fun troopLabel(t: String): String = when (t) {
        "骑" -> "骑兵"
        "步" -> "步兵"
        "弓" -> "弓兵"
        "器" -> "器械"
        "" -> "兵种未知"
        else -> t
    }

    private fun teamLine(t: Team): String {
        // 【2026-11-29 敌我标记】第一眼就分清是敌是友；空串=证据不足不标
        val tag = when (t.side) {
            "ours" -> "【我方】"
            "enemy" -> "【敌方】"
            else -> ""
        }
        val who = buildString {
            append(tag)
            append(t.player.ifBlank { "未知玩家" })
            if (t.alliance.isNotBlank()) append("[").append(t.alliance).append("]")
        }
        val st = t.state.ifBlank { "状态未知" }
        // 自己/友方：武将 + 兵种；敌方：武将拿不到，改说阵位兵种（禁卫/长枪兵…）
        // 兵种优先、且只用游戏明说的口径：(轻骑兵/轻骑兵/重骑兵) 或 (骑/骑/骑)。
        // 不再拼「骑兵队/混编队」，兵种推出来的武将也不当事实写进通知。
        val tuple = when {
            t.troopSlotText.isNotBlank() -> t.troopSlotText
            t.seats.isNotEmpty() -> t.seats.joinToString("/") { it.troop }
            t.troopTypes.isNotEmpty() -> t.troopTypes.joinToString("/")
            else -> ""
        }
        val heroes = when {
            t.heroes.isNotEmpty() -> "($tuple)" + t.heroes.joinToString(" / ") { heroText(it) }
            tuple.isNotBlank() -> "($tuple)"
            else -> "兵种未知"
        }
        val eta = when {
            t.remainSec > 0 -> " · 剩余${fmtSec(t.remainSec)}"
            t.arriveAt.isNotBlank() -> " · 到达 ${t.arriveAt}"
            else -> ""
        }
        return "$who · $st$eta\n$heroes"
    }

    /** 武将一行：名字·等级·兵种 + 小字战法；没战法明确留「—」。
     *  【2026-12-02】开了「重点战法标记」后，这里只留重点战法（其余不显示）。 */
    internal fun heroText(h: Hero): String {
        val ln = if (h.level > 0) "Lv${h.level}" else ""
        val troop = if (h.troop.isNotBlank()) "(${troopLabel(h.troop)})" else ""
        val skills = applyKeySkills(h.skills.filter { it.name.isNotBlank() })
            .joinToString("、") { it.name + if (it.level > 0) "·Lv${it.level}" else "" }
        return "${h.name}$ln$troop｜战法：${if (skills.isEmpty()) "—" else skills}"
    }

    private fun fmtSec(s: Int): String {
        val h = s / 3600
        val m = (s % 3600) / 60
        val sec = s % 60
        return if (h > 0) "${h}时${m}分" else if (m > 0) "${m}分${sec}秒" else "${sec}秒"
    }

    /**
     * 拆迁队判据 —— 与 server/db.js、server/land_push.js、客户端 js/pages.js 同一口径：
     *   ① 战法里带 冲车 / 云梯 / 投石轰击 / 陷阵营（土垒督战变体一并算）
     *   ② 队伍最高等级 1~29（30 级及以上才算主力）
     * 等级未知（没有武将明细，或 level=0）时不判拆迁 —— 宁可多显示一队，
     * 也不能因为数据端没下发等级就把整格清空（用户会以为点地失效）。
     * ⚠️ 改这里必须同步改上面那三处，否则会出现「服务端滤了、悬浮窗还在弹」。
     */
    private fun isDemolishTeam(t: Team): Boolean {
        // 【2026-12-02】以服务端判定为准：服务端已经按「战法 + 等级 1~29」判过一遍，
        // 本地只在没有标记（老数据 / 本机索引）时自己再判一次。
        if (t.demolish) return true
        val keys = arrayOf("冲车", "云梯", "投石轰击", "陷阵营", "土垒督战")
        var lvMax = 0
        for (h in t.heroes) {
            if (h.level > lvMax) lvMax = h.level
            for (s in h.skills) {
                for (k in keys) if (s.name.contains(k)) return true
            }
        }
        return lvMax in 1..29
    }

    /**
     * 斯巴达判定（2026-12-02 用户口径）：不满三个人。
     * 依据是「游戏下发的阵位兵种只报了两个」或「阵容只有两个武将」——
     * 人数未知（0）不判，数据不全不该把整队藏掉。
     */
    private fun isSparta(t: Team): Boolean {
        if (t.spartan) return true
        val seatN = t.seats.size
        val heroN = t.heroes.count { it.name.isNotBlank() }
        val n = maxOf(seatN, heroN)
        return n in 1..2
    }

    /**
     * 点地推送的统一出口。
     * 【2026-12-01】在这里剔除拆迁队：个人模式（纯本地索引）不走服务端，
     * 只有这个汇聚点能同时覆盖「本地索引 / 服务端补全」两条路。
     * 【2026-12-02】再叠斯巴达（不满三人），并且开关走「悬浮窗显示」页的设置文件。
     */
    private fun push(x: Int, y: Int, teamsIn: List<Team>, mode: String, fromServer: Boolean) {
        val c = ctx ?: return
        val o = getOpts()
        var hiddenDemolish = 0
        var hiddenSparta = 0
        var hiddenOurs = 0
        // 🔴【2026-12-03 安全阀】「隐藏我方」是把整支队伍藏掉，判错一次就等于
        // 让用户看不到敌人（12-03 事故：成员名单跨服混入，敌人被当成本方全部隐藏）。
        // 所以这里加一道保险：如果这一格几乎全被判成「我方」（≥5 支且 ≥80%），
        // 说明敌我判定本身有问题，此时**照常显示**并提示名单可疑，绝不静默隐藏。
        val total = teamsIn.size
        val oursGuess = teamsIn.count { it.side == "ours" }
        val rosterSuspect = o.excludeOurs && total >= 5 && oursGuess * 5 >= total * 4
        val teams = teamsIn.filter { t ->
            if (o.excludeOurs && t.side == "ours") {
                if (!rosterSuspect) { hiddenOurs++; return@filter false }
            }
            if (o.excludeDemolish && isDemolishTeam(t)) { hiddenDemolish++; return@filter false }
            if (o.excludeSparta && isSparta(t)) { hiddenSparta++; return@filter false }
            true
        }
        if (hiddenOurs > 0 || hiddenDemolish > 0 || hiddenSparta > 0) {
            AppLog.log(
                "点地($x,$y)：隐藏我方 $hiddenOurs 支 / 拆迁 $hiddenDemolish 支 / 斯巴达 $hiddenSparta 支" +
                    (if (rosterSuspect) "（敌我比例异常，已放行显示）" else "") +
                    "（拆迁=冲车/云梯/投石轰击/陷阵营/土垒督战 或 1~29 级；斯巴达=不满三人）"
            )
        }
        // 通知形态下空结果直接略过：通知栏弹一条「没有队伍」只会烦人。
        if (teams.isEmpty() && mode != MODE_OVERLAY) return
        val title = "($x,$y) 有 ${teams.size} 支队伍"
        val body = teams.joinToString("\n") { teamLine(it) }
        // 全被过滤时告诉用户过滤了什么，别让他以为点地失效
        var hint = ""
        if (rosterSuspect) {
            hint = "这一格里 ${oursGuess}/${total} 支被判成「我方」，比例异常 —— 已按敌方显示。\n" +
                "多半是成员名单混进了别的区服（本盟成员页 → 重新获取一次名单即可）。"
        }
        if (teams.isEmpty() && (hiddenOurs > 0 || hiddenDemolish > 0 || hiddenSparta > 0)) {
            val bits = ArrayList<String>()
            if (hiddenOurs > 0) bits.add("我方 $hiddenOurs")
            if (hiddenDemolish > 0) bits.add("拆迁 $hiddenDemolish")
            if (hiddenSparta > 0) bits.add("斯巴达 $hiddenSparta")
            hint = "这一格有 ${bits.joinToString(" / ")} 支队伍，已按当前设置隐藏。\n" +
                "想看全量：悬浮窗显示 → 显示什么 → 关闭对应过滤。"
        }
        lastText = title + " " + body.replace('\n', ' ')
        lastMode = mode
        pushed++

        // 悬浮窗优先：权限没给（或启动失败）就退回通知，保证提醒不丢。
        if (mode == MODE_OVERLAY && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
            Settings.canDrawOverlays(c) && OverlayService.show(c, x, y, teams, getDisplay(), hint)
        ) {
            AppLog.log(
                "土地队伍悬浮卡片 ($x,$y) 队伍${teams.size}支 形态=${getDisplay()} " +
                    "数据端=${if (fromServer) "是" else "否"}"
            )
            return
        }
        // 走到这里说明「该弹悬浮窗但没弹出来」：权限没给或窗口启动失败。
        // 以前静默退回通知，空结果直接消失，用户只会觉得「点地没反应」。
        if (mode == MODE_OVERLAY && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M &&
            !Settings.canDrawOverlays(c) && !overlayWarned
        ) {
            overlayWarned = true
            AppLog.err("悬浮窗未授权，点地提醒已退回系统通知")
            try {
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    android.widget.Toast.makeText(
                        c, "点地提醒：未获得悬浮窗权限，已退回系统通知（去设置里授权可恢复悬浮窗）",
                        android.widget.Toast.LENGTH_LONG
                    ).show()
                }
            } catch (_: Throwable) { /* Toast 失败不影响主流程 */ }
        }
        if (teams.isEmpty()) return
        ensureChannel()
        val nm = c.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val intent = Intent(c, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra("land_x", x)
            putExtra("land_y", y)
        }
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M)
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        else PendingIntent.FLAG_UPDATE_CURRENT
        val pi = PendingIntent.getActivity(c, 9100 + (x * 31 + y) % 200, intent, flags)

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
            Notification.Builder(c, CH_ID) else Notification.Builder(c)
        val n = builder
            .setContentTitle(title)
            .setContentText(body.lineSequence().firstOrNull() ?: "")
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setSmallIcon(android.R.drawable.ic_menu_mylocation)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .setWhen(System.currentTimeMillis())
            .build()
        try {
            nm.notify(9100 + (x * 31 + y) % 200, n)
            AppLog.log("土地队伍提醒 ($x,$y) 队伍${teams.size}支 形态=$mode")
        } catch (e: Throwable) {
            AppLog.err("通知发送失败：${e.message}")
        }
    }
}
