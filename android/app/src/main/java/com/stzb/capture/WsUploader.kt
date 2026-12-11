package com.stzb.capture

import okhttp3.*
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 后端 WebSocket 上传器，协议与桌面端 capture-client 完全一致：
 *   - 连接地址带 ?token=（服务端 WS 握手校验登录态）
 *   - 首条发 hello{clientId, platform:"android", version}
 *   - 周期 heartbeat
 *   - 解码出的消息原样发送
 *   - 服务端回 ack{kind, rows} / error
 *   - 断线指数退避重连
 */
class WsUploader(
    private val baseUrl: String,
    @Volatile private var token: String,
    private val clientId: String,
    private val log: (String) -> Unit
) {
    private val client = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .build()
    private val queue: ConcurrentLinkedQueue<String> = ConcurrentLinkedQueue()
    private var ws: WebSocket? = null
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val connected = AtomicBoolean(false)
    private var reconnectDelayMs = 5000L
    /** 2026-11-28：没登录 / 令牌被拒 → 只本机保存，不再无限重连。 */
    @Volatile private var giveUp = false

    private companion object {
        /** 上传队列上限：断网时本机 store 有完整备份，队列只做「转运缓冲」。 */
        const val MAX_QUEUE = 3000
    }

    fun connect() {
        // 【账号隔离铁律】未登录不上传：没有令牌就根本不该连，
        // 连上去服务端也是 401，只会把日志刷成一片红、还让用户以为在传。
        if (token.isBlank()) {
            giveUp = true
            log("未登录站点：抓到的数据只存本机，不上传服务器（到「设置 → 站点账号」登录后自动开始上传）")
            return
        }
        val sep = if (baseUrl.contains('?')) '&' else '?'
        val url = "$baseUrl${sep}token=${URLEncoder.encode(token, "UTF-8")}"
        log("连接后端：$url")
        val req = Request.Builder().url(url).build()
        ws = client.newWebSocket(req, listener)
        scheduler.scheduleAtFixedRate({ trySendHeartbeat() }, 30, 30, TimeUnit.SECONDS)
    }

    private val listener = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            connected.set(true)
            reconnectDelayMs = 5000
            sendHello()
            flush()
            log("WebSocket 已连接")
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            try {
                val j = JSONObject(text)
                when (j.optString("type")) {
                    "ack" -> {
                        // 【2026-11-27】服务端会拒收「不属于当前账号同盟」的批次（换角色抓别家、
                        // 名单混了别家的人），回执里带 rejected + detail。以前一律写成「已入库 +0 行」，
                        // 看上去像抓到了却没显示，用户会反复重抓 —— 必须把原因写清楚。
                        val rej = j.optString("rejected")
                        if (rej.isNotBlank()) {
                            val detail = j.optString("detail")
                            log("[已拦截] ${j.optString("kind")} 未入库（$rej）：" +
                                detail.ifBlank { "这批数据不属于当前账号绑定的同盟" })
                        } else {
                            log("[已入库] ${j.optString("kind")} +${j.optInt("rows")} 行")
                        }
                    }
                    "error" -> log("[服务端报错] ${j.optString("msg")}")
                    else -> log("[server] $text")
                }
            } catch (e: Exception) {
                log("[server] $text")
            }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            // 服务端只发文本，二进制忽略
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            connected.set(false)
            val msg = t.message ?: ""
            if (msg.contains("401") || (response != null && response.code == 401)) {
                // 令牌无效：同一个坏令牌重连一万次也还是 401，直接停，等用户重新登录
                giveUp = true
                log("WebSocket 认证失败(401)：登录令牌无效，数据只存本机。请到「设置 → 站点账号」重新登录")
                return
            }
            log("WebSocket 断开：$msg")
            scheduleReconnect()
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            connected.set(false)
            log("WebSocket 关闭：$reason")
            scheduleReconnect()
        }
    }

    private fun sendHello() {
        val hello = JSONObject().apply {
            put("type", "hello")
            put("clientId", clientId)
            put("platform", "android")
            /* version 是协议版本（历史值固定 "1.0"），vc 才是 APK versionCode。
             * 【2026-12-04】服务端按 vc 判「是否只配收热更」：vc<82 的连接除了
             * hello/heartbeat 之外全部拒收，并回 forceUpdate 让它引导升级。 */
            put("version", "1.0")
            put("vc", BuildConfig.VERSION_CODE)
        }
        ws?.send(hello.toString())
    }

    /** 解码层传来的 JSON 数组字符串，拆成多条消息入队发送。 */
    fun enqueueJson(json: String) {
        if (json.isBlank() || json == "[]") return
        // 【账号隔离】未登录 / 令牌被拒：本机 store 已经落了一份，队列不再堆，
        // 否则挂一整天会把这个内存队列撑爆（每条报文都进队却永远发不出去）。
        if (giveUp) return
        try {
            val arr = JSONArray(json)
            for (i in 0 until arr.length()) {
                queue.offer(arr.getString(i))
            }
            // 断网时也别无限堆：超过 3000 条丢最老的（本机 store 里有完整备份）
            while (queue.size > MAX_QUEUE) queue.poll()
            flush()
        } catch (e: Exception) {
            log("消息解析失败：${e.message}")
        }
    }

    @Synchronized
    private fun flush() {
        val w = ws ?: return
        if (!connected.get()) return
        var m = queue.poll()
        while (m != null) {
            w.send(m)
            m = queue.poll()
        }
    }

    private fun trySendHeartbeat() {
        if (connected.get()) ws?.send("{\"type\":\"heartbeat\"}")
    }

    private fun scheduleReconnect() {
        if (giveUp) return          // 未登录 / 401：不再重连
        scheduler.schedule({
            if (!connected.get() && !giveUp) connect()
        }, reconnectDelayMs, TimeUnit.MILLISECONDS)
        reconnectDelayMs = (reconnectDelayMs * 2).coerceAtMost(60000L)
    }

    fun isConnected(): Boolean = connected.get() && ws != null

    /** 令牌被拒（401）或从未登录：补传循环据此停住，不再空转。 */
    fun isStopped(): Boolean = giveUp

    /**
     * 【2026-11-28 补传】登录成功后免重启恢复上传：
     * 换上新令牌、清掉 giveUp、重连。旧连接先关，避免两条并存。
     */
    @Synchronized
    fun resumeWithToken(newToken: String) {
        val t = newToken.trim()
        if (t.isEmpty()) return
        token = t
        giveUp = false
        reconnectDelayMs = 5000
        try { ws?.close(1000, "re-login") } catch (_: Exception) { }
        ws = null
        connected.set(false)
        log("检测到新登录：上报通道恢复，开始补传本机历史数据")
        connect()
    }

    /** 退出登录：立刻停传，别再拿旧令牌往服务器发数据。 */
    @Synchronized
    fun suspendToken() {
        giveUp = true
        try { ws?.close(1000, "logout") } catch (_: Exception) { }
        ws = null
        connected.set(false)
        log("已退出登录：上报通道挂起，数据只存本机")
    }

    /**
     * 单条直发（不走 3000 上限的内存队列），供本机历史数据补传循环使用。
     * 返回 false 表示当前未连接/发送失败，调用方应等待重连后重试同一批。
     */
    fun sendOne(msg: String): Boolean {
        if (giveUp) return false
        val w = ws ?: return false
        if (!connected.get()) return false
        return try { w.send(msg) } catch (e: Exception) {
            log("补传发送失败：${e.message}")
            false
        }
    }

    fun stop() {
        scheduler.shutdownNow()
        try { ws?.close(1000, "bye") } catch (_: Exception) {
        }
        try { client.dispatcher.executorService.shutdown() } catch (_: Exception) {
        }
    }
}
