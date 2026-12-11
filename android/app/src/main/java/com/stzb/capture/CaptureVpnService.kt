package com.stzb.capture

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import androidx.core.app.NotificationCompat
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import hev.htproxy.TProxyService
import org.json.JSONObject
import java.io.File
import java.net.DatagramSocket
import java.net.Socket
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 抓包 VpnService（运行在独立进程 :tun）。
 *
 *   游戏 → TUN → libhev-socks5-tunnel.so(tun2socks) → 本地 SOCKS5(LocalSocksServer)
 *        → 真实服务器 → 下行字节喂 Python 解码器 → 本地库 + 上报网页端
 *
 * 几条硬规则（都是真机踩出来的，别再改回去）：
 *
 *  1) **配置只写参考包实际写的字段**。绝不能加 `misc.log-file`：Android 上会被当文件路径去开，
 *     应用 cwd 不可写 → 句柄为空 → hev 写日志时段错误，进程当场死（表现「一点抓包就闪退」）。
 *  2) **用 `pfd.getFd()` 并保留 PFD**，不要 `detachFd()`。参考包就是这么做的。
 *  3) `TProxyStartService` 在 native 里起自己的线程后**立即返回**，所以「返回」不等于「退出」；
 *     真正的存活检测靠 [TProxyGetStats] 轮询。
 *  4) 整个服务跑在 `:tun` 子进程。万一 native 崩了，只会死这个子进程：
 *     主 App 不闪退，系统自动拆掉 VPN，游戏网络自动恢复。
 *  5) 所有建 VPN 的准备工作都在子线程做（主线程做 socket 会抛 NetworkOnMainThreadException）。
 *  6) 允许列表必须排除本应用自己（包名 com.stzb.capture 也含 "stzb"），否则出站回环。
 */
class CaptureVpnService : VpnService() {

    /** 保留 PFD：传给 native 的是 getFd()，对象本体必须一直活着。 */
    private var fd: ParcelFileDescriptor? = null
    private var socks: LocalSocksServer? = null
    private var uploader: WsUploader? = null
    private var bridge: StzbBridge? = null
    private var syncReceiver: BroadcastReceiver? = null
    private var cfgFile: File? = null

    private val starting = AtomicBoolean(false)
    private val started = AtomicBoolean(false)
    private val stopping = AtomicBoolean(false)

    /** 【2026-11-28 补传】本机历史数据上传循环：单飞标志 + 停止标志。 */
    private val replaying = AtomicBoolean(false)
    @Volatile private var replayStop = false

    private val NOTIF_ID = 1
    private val CHANNEL = "capture_chan"

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startForegroundSafely()

        if (started.get() || !starting.compareAndSet(false, true)) {
            AppLog.log("抓包服务已在运行，忽略重复启动")
            return START_STICKY
        }
        // 所有初始化放子线程：主线程建 socket 会抛 NetworkOnMainThreadException，
        // 而且 native 启动也不能压住主线程
        Thread({
            try {
                boot()
            } catch (t: Throwable) {
                AppLog.err("启动抓包失败：${t.javaClass.simpleName}: ${t.message}")
                CrashHandler.write("boot 异常\n${t.stackTraceToString()}")
                teardown("启动异常", stopService = true)
            } finally {
                starting.set(false)
            }
        }, "capture-boot").start()

        return START_STICKY
    }

    // ------------------------------------------------------------------ 启动

    private fun boot() {
        CrashHandler.beginSession()
        CrashHandler.step("开始启动抓包")

        // 0) native 库能不能加载
        try {
            System.loadLibrary("hev-socks5-tunnel")
        } catch (t: Throwable) {
            AppLog.err("tun2socks 原生库加载失败（${t.javaClass.simpleName}），已放弃抓包以保证游戏正常联网")
            teardown("原生库加载失败", stopService = true)
            return
        }
        CrashHandler.step("native 库加载成功")

        // 1) Python 解码器
        try {
            if (!Python.isStarted()) Python.start(AndroidPlatform(this))
        } catch (e: Throwable) {
            AppLog.err("Python 初始化失败：${e.message}")
        }
        CrashHandler.step("Python 就绪（started=${Python.isStarted()}）")

        val cfg = CaptureConfig(this)
        // 【账号隔离】本地库跟着账号走：升级前没有归属记录、或者换了账号，
        // 启动抓包时补一次认领，避免上一个账号的本机数据继续显示给现在这个人。
        try {
            if (cfg.siteUser.isNotBlank() && AppStore.store.claimOwner(cfg.siteUser)) {
                AppLog.log("检测到换了站点账号：已清空本机上一位账号的抓取缓存（服务端数据不受影响）")
            }
        } catch (e: Throwable) {
            AppLog.err("本地数据归属检查失败：${e.message}")
        }
        bridge = StzbBridge().also {
            try {
                // 第三个参数 detail=true：带上双方武将/战法/宝物明细。
                // 手机上要能看阵容，所以固定开详细战报；攻城考勤由 bridge.py
                // 的 _derive_attendance 单独补出来，两种数据都不缺。
                // 【2026-11-25】未登录也能抓包：token 为空时启用精简解码，
                // 只解析战报与 5028 行军（供队伍查询 / 点地推送），其余命令丢弃。
                // 登录后再启动数据获取即按完整解码运行。
                it.configure(cfg.cmd, cfg.dungeon, true, cfg.token.isBlank())
                // 点地队伍提醒：读上行猎取统计，落到 land_diag.json 给界面看
                LandWatch.bindBridge(it)
            } catch (e: Throwable) {
                AppLog.err("解码器初始化失败：${e.message}")
            }
        }
        CrashHandler.step("解码器就绪")

        val clientId = "${Build.MODEL}-${(100000..999999).random()}"
        // 上报通道：把抓到的报文直接送进网站服务器（站点库里就有一份，电脑端和手机端看同一份）。
        // 服务端 WS 握手要校验登录态，没登录会被 401 拒掉，所以这里先把话说清楚。
        val remoteUrl = cfg.wsUrl
        uploader = if (remoteUrl.isNotEmpty()) {
            if (cfg.token.isBlank()) {
                AppLog.log("还没登录站点：抓到的数据只存本机，不上传服务器。到「设置 → 站点账号」登录后重启数据获取即可开始上传。")
            }
            WsUploader(remoteUrl, cfg.token, clientId) { AppLog.log(it) }.also {
                runCatching { it.connect() }
            }
        } else null
        CrashHandler.step(if (uploader == null) "未配置上报地址（不外发）" else "上报通道就绪：$remoteUrl")
        // 服务一启动就检查补传水位：上一次登录后没传完的历史，接着传
        if (uploader != null) maybeReplayLocal()

        registerSyncReceiver()

        // 2) 本地 SOCKS5
        val socksServer = LocalSocksServer(
            bridge = bridge!!,
            uploader = uploader,
            store = AppStore.store,
            decodePort = 8001,
            protectTcp = { s: Socket -> runCatching { protect(s) } },
            protectUdp = { d: DatagramSocket -> runCatching { protect(d) } },
            log = { AppLog.log(it) }
        )
        socks = socksServer
        val socksPort = socksServer.start()
        CrashHandler.step("本地 SOCKS5 已监听 $socksPort")

        // 3) 自检：SOCKS 不通就不建 VPN（宁可抓不到，也绝不断网）
        if (!socksServer.selfTest(socksPort)) {
            AppLog.err("SOCKS 自检未通过，已放弃建 VPN（游戏网络不受影响）")
            teardown("SOCKS 自检未通过", stopService = true)
            return
        }
        CrashHandler.step("SOCKS 自检通过")

        // 4) 建 TUN
        val pfd = buildVpn()
        if (pfd == null) {
            AppLog.err("VPN 建立失败（可能没授予 VPN 权限）")
            teardown("VPN 建立失败", stopService = true)
            return
        }
        fd = pfd
        CrashHandler.step("TUN 已建立 fd=${runCatching { pfd.fd }.getOrDefault(-1)}")

        // 5) tun2socks 配置（字段与参考包完全一致）
        val cf = File(cacheDir, "tproxy.conf")
        cf.writeText(buildHevConfig(socksPort))
        cfgFile = cf
        CrashHandler.step("配置已写入 ${cf.absolutePath}")
        AppLog.log("tun2socks 配置：\n${buildHevConfig(socksPort)}")

        // 6) 起 tun2socks（同步调用，native 内部起线程后立即返回）
        started.set(true)
        AppStore.running = true
        CrashHandler.step("即将调用 TProxyStartService")
        try {
            TProxyService.TProxyStartService(cf.absolutePath, pfd.fd)
            CrashHandler.step("TProxyStartService 已返回")
        } catch (t: Throwable) {
            AppLog.err("tun2socks 启动失败：${t.javaClass.simpleName}: ${t.message}")
            CrashHandler.write("TProxyStartService 异常\n${t.stackTraceToString()}")
            teardown("tun2socks 启动失败", stopService = true)
            return
        }

        // 7) 存活巡检 + 心跳（给主进程看）
        startWatchdog(socksServer)
        AppLog.log("抓包已启动：tun2socks(hev) + 本地 SOCKS5 + 下行解码(8001)")
    }

    /**
     * hev-socks5-tunnel 的配置。
     * 只写参考包实际写的字段，顺序也一致；**不要加 log-file / log-level**（会段错误）。
     */
    private fun buildHevConfig(socksPort: Int): String = buildString {
        append("misc:\n  task-stack-size: 20480")
        append("\ntunnel:\n  mtu: 1500")
        append("\nsocks5:\n  port: $socksPort")
        append("\n  address: '127.0.0.1'")
        append("\n  udp: 'udp'")
        append("\n  udp-address: '127.0.0.1'")
        append("\n")
    }

    private fun buildVpn(): ParcelFileDescriptor? {
        val builder = Builder()
        // 与参考包一致：非阻塞模式
        builder.setBlocking(false)
        builder.setMtu(1500)
        builder.addAddress("10.0.0.2", 24)
        builder.addRoute("0.0.0.0", 0)
        // 国内可达的解析器（8.8.8.8/1.1.1.1 在国内多数网络不可达 → 游戏解析不出服务器 → 没网）
        builder.addDnsServer("223.5.5.5")
        builder.addDnsServer("119.29.29.29")

        val me = packageName
        val games = findGamePackages(me)
        var allowed = false
        for (g in games) {
            try {
                builder.addAllowedApplication(g); allowed = true
            } catch (_: Exception) {
            }
        }
        if (allowed) {
            AppLog.log("只劫持游戏流量：${games.joinToString(", ")}")
        } else {
            runCatching { builder.addDisallowedApplication(me) }
            AppLog.log("未匹配到游戏包名，改为劫持「除本应用外全部」流量（已排除自身）")
        }
        builder.setSession("ALLIANCE OPS · 抓包")
        return try {
            builder.establish()
        } catch (e: Exception) {
            AppLog.err("establish 失败：${e.message}")
            null
        }
    }

    /** 枚举名字里带 stzb 的包（覆盖官方包与渠道服），**排除本应用自己**（否则出站回环）。 */
    private fun findGamePackages(self: String): List<String> {
        val out = ArrayList<String>()
        try {
            for (pi in packageManager.getInstalledPackages(0)) {
                val p = pi.packageName ?: continue
                if (p == self) continue
                if (p.endsWith(".capture")) continue
                if (p.contains("stzb", ignoreCase = true)) out.add(p)
            }
        } catch (e: Exception) {
            AppLog.err("枚举已安装包失败：${e.message}")
        }
        return out
    }

    // ------------------------------------------------------------------ 巡检 / 心跳

    /**
     * tun2socks 是「起线程后立即返回」的，光看调用返回判断不了死活。
     * 这里用 [TProxyGetStats] 轮询：能取到统计就说明 native 还活着。
     * 心跳文件给主进程（:main）读，用来在界面上显示「服务是否还活着」。
     */
    private fun startWatchdog(socks: LocalSocksServer) {
        val aliveFile = File(filesDir, HEARTBEAT)
        Thread({
            var dead = 0
            while (started.get() && !stopping.get()) {
                try {
                    Thread.sleep(2000)
                } catch (_: InterruptedException) {
                    break
                }
                if (!started.get() || stopping.get()) break

                // 心跳
                runCatching { aliveFile.writeText(System.currentTimeMillis().toString()) }

                // 存活巡检
                val stats = runCatching { TProxyService.TProxyGetStats() }
                if (stats.isSuccess) {
                    dead = 0
                } else {
                    dead++
                    if (dead >= 3) {
                        AppLog.err("tun2socks 无响应（${stats.exceptionOrNull()?.message}），停止抓包并恢复网络")
                        teardown("tun2socks 无响应", stopService = true)
                        break
                    }
                }
            }
        }, "capture-watchdog").start()
        AppLog.log("tun2socks 巡检已启动（每 2 秒）")
    }

    // ------------------------------------------------------------------ 收尾

    /**
     * 统一收尾：停 native → 停 SOCKS → 关 TUN → 清心跳 → 复位状态；
     * stopService=true 时连服务一起停（系统据此拆掉 VPN，网络恢复）。
     */
    private fun teardown(reason: String, stopService: Boolean) {
        if (stopping.getAndSet(true)) return
        replayStop = true   // 停掉补传循环（如果有）
        runCatching { syncReceiver?.let { unregisterReceiver(it) } }
        syncReceiver = null
        if (started.getAndSet(false)) {
            runCatching { TProxyService.TProxyStopService() }
        }
        runCatching { socks?.stop() }
        socks = null
        runCatching { uploader?.stop() }
        uploader = null
        runCatching { fd?.close() }
        fd = null
        runCatching { File(filesDir, HEARTBEAT).delete() }
        AppStore.running = false
        AppLog.log("抓包已停止（$reason）")
        if (stopService) runCatching { stopSelf() }
    }

    private fun registerSyncReceiver() {
        syncReceiver = object : BroadcastReceiver() {
            override fun onReceive(c: Context?, i: Intent?) {
                if (i?.action != ACTION_SYNC) return
                // 【2026-11-28 补传】三种模式：
                //   relogin —— 登录成功：上报通道换新令牌恢复，然后按水位补传本机历史
                //   replay  —— 手动「重新上传」：按水位补传（不再全量重放）
                //   logout  —— 退出登录：立刻停传，别拿旧令牌继续发
                when (i.getStringExtra("mode") ?: "replay") {
                    "relogin" -> {
                        val up = uploader
                        val tk = i.getStringExtra("token") ?: ""
                        if (up == null) {
                            AppLog.log("[补传] 上报通道未就绪，跳过本次恢复")
                        } else if (tk.isNotBlank()) {
                            up.resumeWithToken(tk)
                        }
                        maybeReplayLocal()
                    }
                    "logout" -> uploader?.suspendToken()
                    else -> maybeReplayLocal()
                }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(syncReceiver, IntentFilter(ACTION_SYNC), Context.RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(syncReceiver, IntentFilter(ACTION_SYNC))
        }
    }

    /**
     * 【2026-11-28 补传】把本机攒下的历史抓取数据按水位补传到服务器。
     *
     * 触发点：①服务启动（已登录且水位落后）；②登录成功广播；③手动「重新上传」。
     * 设计要点：
     *  - 水位存 app_meta.replay_upto，只发 id > 水位的行，断线重启从断点继续；
     *  - 服务端按业务键去重（mergeUpsert），最坏情况重复一批也不会产生脏数据；
     *  - 未连接/发送失败就等待重连后重试同一批；令牌被拒（401/未登录）即停；
     *  - 单飞：同时只有一个补传循环在跑；
     *  - 补传完成后顺手调一次 /api/platform/sync/migrate-personal：
     *    无盟期抓的数据已经进了个人库的，绑盟后自动并入同盟库（幂等、游标续跑）。
     */
    private fun maybeReplayLocal() {
        val up = uploader ?: return
        val cfg = CaptureConfig(this)
        if (cfg.token.isBlank()) return
        if (!replaying.compareAndSet(false, true)) return   // 已有循环在跑，别重复起
        replayStop = false
        Thread {
            var sent = 0
            try {
                val store = AppStore.store
                var watermark = store.meta("replay_upto").toLongOrNull() ?: 0L
                val total = store.maxId()
                if (total > watermark) {
                    AppLog.log("[补传] 开始上传本机历史数据：约 ${total - watermark} 条")
                }
                var idleRounds = 0
                while (!replayStop) {
                    if (up.isStopped()) {          // 未登录 / 令牌被拒
                        AppLog.log("[补传] 上报通道未登录或令牌被拒，暂停（登录后自动继续）")
                        break
                    }
                    val batch = store.replayBatch(watermark, 200)
                    val rows = batch.optJSONArray("rows")
                    if (rows == null || rows.length() == 0) {
                        // 没有新数据了；连接还没就绪时等几轮再确认，避免把「还没连上」当成「传完了」
                        if (!up.isConnected() && idleRounds < 10) {
                            idleRounds++
                            Thread.sleep(3000)
                            continue
                        }
                        break
                    }
                    idleRounds = 0
                    var ok = true
                    for (k in 0 until rows.length()) {
                        if (!up.sendOne(rows.getString(k))) { ok = false; break }
                    }
                    if (!ok) {
                        // 未连接或发送失败：等重连，重试同一批（水位未推进，幂等）
                        Thread.sleep(4000)
                        continue
                    }
                    watermark = batch.optLong("maxId", watermark)
                    store.setMeta("replay_upto", watermark.toString())
                    sent += rows.length()
                    if (sent % 1000 == 0) AppLog.log("[补传] 已上传 $sent 条…")
                }
                if (sent > 0) AppLog.log("[补传] 本机历史数据上传完成：$sent 条")
                // 无论有没有补传，都触发一次个人库→同盟库合并（幂等，游标续跑）
                migratePersonal(cfg.token)
            } catch (t: Throwable) {
                AppLog.err("[补传] 异常中断：${t.message}（已完成 $sent 条，下次继续）")
            } finally {
                replaying.set(false)
            }
        }.start()
    }

    /** 补传完成后把个人库历史并入同盟库（已绑盟才生效；幂等，服务端游标续跑）。 */
    private fun migratePersonal(token: String) {
        try {
            val res = ApiBridge(this).request(
                "POST", "/api/platform/sync/migrate-personal", "", "{}", 30)
            val o = JSONObject(res)
            if (o.optBoolean("ok")) {
                val d = o.optJSONObject("data") ?: JSONObject()
                val copied = d.optInt("copied", 0)
                if (copied > 0) AppLog.log("[补传] 个人库历史已并入同盟库：$copied 行")
            }
        } catch (t: Throwable) {
            AppLog.err("[补传] 个人库合并检查失败：${t.message}")
        }
    }

    private fun startForegroundSafely() {
        try {            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NOTIF_ID, buildNotification(),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                )
            } else {
                startForeground(NOTIF_ID, buildNotification())
            }
        } catch (t: Throwable) {
            AppLog.err("前台通知失败（不影响抓包）：${t.message}")
        }
    }

    private fun buildNotification(): Notification {
        createChannel()
        val pi = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setContentTitle("ALLIANCE OPS『安卓beta』运行中")
            .setContentText("tun2socks 已接管游戏流量，正在解码并上报")
            .setSmallIcon(R.drawable.ic_logo)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(
                CHANNEL, "抓包服务",
                NotificationManager.IMPORTANCE_LOW
            )
            (getSystemService(NOTIFICATION_SERVICE) as NotificationManager)
                .createNotificationChannel(ch)
        }
    }

    /** 用户在系统里撤销 VPN 授权时走这里。 */
    override fun onRevoke() {
        AppLog.err("VPN 授权被撤销，停止抓包")
        teardown("VPN 被撤销", stopService = true)
        super.onRevoke()
    }

    override fun onDestroy() {
        AppLog.log("抓包服务进程结束")
        teardown("服务销毁", stopService = false)
        super.onDestroy()
    }

    companion object {
        /** 重新上传本地数据到网页端时，界面发出的广播 action。 */
        const val ACTION_SYNC = "com.stzb.capture.action.SYNC_NOW"

        /** 心跳文件名（写在 filesDir，主进程可读）。 */
        const val HEARTBEAT = "capture_alive"
    }
}
