package com.stzb.capture

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * 本地 SOCKS5 服务（对应参考 APK 的 LocalSocksCaptureServer）。
 *
 * 链路：游戏 → TUN → hev-socks5-tunnel(tun2socks) → 本服务(SOCKS5) → 真实服务器。
 * 本服务顺带把「服务器 → 游戏」的下行字节喂给 Python 解码器，解出的消息落本地库 + 上报网页端。
 *
 * 两个必须遵守的点（踩过坑）：
 *  1) 所有出站 socket 必须走 [protectTcp] / [protectUdp]（= VpnService.protect）。
 *     否则一旦本应用自己被算进 VPN 的拦截名单，出站包会再进 TUN 回到本服务，
 *     形成自我回环，表现为「游戏没网 + App 文件描述符耗尽闪退」。
 *  2) UDP（DNS）不能一包一 socket。用一个常驻 upstream socket 收，用 relay socket 回，
 *     否则解析延迟/丢包会让游戏登不上服务器。
 */
class LocalSocksServer(
    private val bridge: StzbBridge,
    private val uploader: WsUploader?,
    private val store: LocalStore?,
    private val decodePort: Int = 8001,
    private val protectTcp: (Socket) -> Unit = {},
    private val protectUdp: (DatagramSocket) -> Unit = {},
    private val log: (String) -> Unit
) {
    private var server: ServerSocket? = null
    private val running = AtomicBoolean(false)
    private val pool: ExecutorService = Executors.newCachedThreadPool()
    private val bridgeLock = Any()
    private val seq = AtomicLong(0)
    private val connCount = AtomicLong(0)
    private val udpCount = AtomicLong(0)
    private val tcpCount = AtomicLong(0)

    /** 启动并返回实际监听端口（127.0.0.1 上的随机空闲端口）。 */
    fun start(): Int {
        val ss = ServerSocket(0, 128, InetAddress.getByName("127.0.0.1"))
        ss.reuseAddress = true
        server = ss
        running.set(true)
        pool.execute { acceptLoop() }
        log("本地 SOCKS5 已监听 127.0.0.1:${ss.localPort}")
        return ss.localPort
    }

    fun stop() {
        running.set(false)
        try { server?.close() } catch (_: Exception) { }
        pool.shutdownNow()
    }

    /** 统计：SOCKS 端口上实际转发成功的连接数 / UDP 会话数，用于判断链路是否真的通。 */
    fun tcpForwarded(): Long = tcpCount.get()
    fun udpSessions(): Long = udpCount.get()

    private fun acceptLoop() {
        while (running.get()) {
            try {
                val c = server?.accept() ?: break
                pool.execute { handleClient(c) }
            } catch (_: Exception) {
                if (!running.get()) break
            }
        }
    }

    // ------------------------------------------------------------------ 协议

    private fun handleClient(client: Socket) {
        try {
            client.tcpNoDelay = true
            val ins = BufferedInputStream(client.getInputStream())
            val outs = BufferedOutputStream(client.getOutputStream())

            // 方法协商：只支持「无认证」
            if (ins.read() != 5) { closeQuietly(client); return }
            val nm = ins.read()
            if (nm <= 0) { closeQuietly(client); return }
            readN(ins, nm)
            outs.write(byteArrayOf(5, 0)); outs.flush()

            // 请求
            if (ins.read() != 5) { closeQuietly(client); return }
            val cmd = ins.read()
            ins.read() // RSV
            val atyp = ins.read()
            val dest: InetAddress = when (atyp) {
                1 -> InetAddress.getByAddress(readN(ins, 4))
                3 -> {
                    val l = ins.read()
                    InetAddress.getByName(String(readN(ins, l), Charsets.ISO_8859_1))
                }
                4 -> InetAddress.getByAddress(readN(ins, 16))
                else -> { closeQuietly(client); return }
            }
            val hi = ins.read(); val lo = ins.read()
            if (hi < 0 || lo < 0) { closeQuietly(client); return }
            val dport = (hi shl 8) or lo

            when (cmd) {
                1 -> handleConnect(client, ins, outs, dest, dport)
                3 -> handleUdpAssociate(client, ins, outs)
                else -> {
                    runCatching {
                        outs.write(byteArrayOf(5, 7, 0, 1, 0, 0, 0, 0, 0, 0)); outs.flush()
                    }
                    closeQuietly(client)
                }
            }
        } catch (_: Exception) {
            closeQuietly(client)
        }
    }

    private fun handleConnect(
        client: Socket, ins: InputStream, outs: OutputStream,
        dest: InetAddress, dport: Int
    ) {
        val upstream = Socket()
        try {
            protectTcp(upstream)
            upstream.tcpNoDelay = true
            upstream.connect(InetSocketAddress(dest, dport), 20000)
        } catch (e: Exception) {
            val n = connCount.incrementAndGet()
            if (n <= 30) log("SOCKS 连接失败 ${dest.hostAddress}:$dport -> ${e.message}")
            runCatching {
                outs.write(byteArrayOf(5, 5, 0, 1, 0, 0, 0, 0, 0, 0)); outs.flush()
            }
            closeQuietly(client); closeQuietly(upstream)
            return
        }

        // 成功应答（BND.ADDR/BND.PORT 用真实连接的本地地址）
        val la = upstream.localAddress
        if (la is Inet4Address) {
            val lp = upstream.localPort
            outs.write(byteArrayOf(5, 0, 0, 1) + la.address +
                byteArrayOf(((lp ushr 8) and 0xff).toByte(), (lp and 0xff).toByte()))
        } else {
            outs.write(byteArrayOf(5, 0, 0, 1, 0, 0, 0, 0, 0, 0))
        }
        outs.flush()
        tcpCount.incrementAndGet()

        val flowKey = "${dest.hostAddress}:$dport#${seq.incrementAndGet()}"
        val decode = dport == decodePort
        val n = connCount.incrementAndGet()
        if (n <= 30) {
            log("SOCKS 新连接 #$n → ${dest.hostAddress}:$dport${if (decode) "（解码下行）" else ""}")
        }

        // 上行：游戏 -> 服务器（不解码业务，只识别「玩家点了哪块地」，原样转发）
        val up = Thread({
            try {
                val buf = ByteArray(16384)
                val uo = upstream.getOutputStream()
                while (true) {
                    val r = ins.read(buf)
                    if (r < 0) break
                    // 点地请求「只传坐标」，一定是几十字节的小包，而且**不一定在 8001 这条连接上**
                    // （有的渠道服点地走单独的长连接）。所以这里不再按端口过滤，
                    // 只按大小过滤：超过 512 字节的段一律不喂，避免把大流量拖进 Python。
                    if (r in 1..512) {
                        try {
                            val chunk = buf.copyOf(r)
                            synchronized(bridgeLock) { LandWatch.onUpstream(bridge, flowKey, chunk) }
                        } catch (_: Throwable) {
                        }
                    }
                    uo.write(buf, 0, r); uo.flush()
                }
            } catch (_: Exception) {
            } finally {
                runCatching { upstream.shutdownOutput() }
            }
        }, "socks-up")
        up.isDaemon = true
        up.start()

        // 下行：服务器 -> 游戏（解码 + 转发）
        try {
            val buf = ByteArray(16384)
            val ui = upstream.getInputStream()
            while (true) {
                val r = ui.read(buf)
                if (r < 0) break
                if (decode) {
                    val chunk = buf.copyOf(r)
                    try {
                        val json = synchronized(bridgeLock) { bridge.feed(flowKey, chunk) }
                        if (json.isNotEmpty() && json != "[]") {
                            store?.insertBatch(json)
                            uploader?.enqueueJson(json)
                            // 队伍索引（5028 行军广播）：供「点地块弹队伍」与 App 内查询用
                            try { LandWatch.absorb(json) } catch (_: Throwable) {}
                        }
                    } catch (e: Exception) {
                        log("解码异常：${e.message}")
                    }
                }
                outs.write(buf, 0, r); outs.flush()
            }
        } catch (_: Exception) {
        }

        if (decode) runCatching { synchronized(bridgeLock) { bridge.reset(flowKey) } }
        closeQuietly(client); closeQuietly(upstream)
    }

    // ------------------------------------------------------------------ UDP (DNS)

    private fun handleUdpAssociate(client: Socket, ins: InputStream, outs: OutputStream) {
        val relay: DatagramSocket
        val upstream: DatagramSocket
        try {
            relay = DatagramSocket(0, InetAddress.getByName("127.0.0.1"))
            upstream = DatagramSocket()
            protectUdp(upstream)
        } catch (e: Exception) {
            log("UDP 关联创建失败：${e.message}")
            closeQuietly(client); return
        }
        relay.soTimeout = 500

        val port = relay.localPort
        outs.write(byteArrayOf(5, 0, 0, 1, 127, 0, 0, 1,
            ((port ushr 8) and 0xff).toByte(), (port and 0xff).toByte()))
        outs.flush()
        udpCount.incrementAndGet()

        val alive = AtomicBoolean(true)
        // tun2socks 的 UDP 出口地址（它可能换端口，每次收到就更新）
        val clientEp = AtomicReference<InetSocketAddress?>(null)

        // 控制连接断开 → 结束该关联
        val ctl = Thread({
            try {
                val b = ByteArray(256)
                while (ins.read(b) >= 0) { /* 忽略内容，断开即结束 */ }
            } catch (_: Exception) {
            }
            alive.set(false)
            runCatching { relay.close() }
            runCatching { upstream.close() }
        }, "socks-udp-ctl")
        ctl.isDaemon = true
        ctl.start()

        // 客户端 → 真实网络
        val fwd = Thread({
            val buf = ByteArray(65535)
            while (alive.get()) {
                try {
                    val pkt = DatagramPacket(buf, buf.size)
                    relay.receive(pkt)
                    clientEp.set(InetSocketAddress(pkt.address, pkt.port))
                    forwardUdpOut(upstream, pkt)
                } catch (_: java.net.SocketTimeoutException) {
                } catch (_: Exception) {
                    if (!alive.get()) break
                }
            }
        }, "socks-udp-out")
        fwd.isDaemon = true
        fwd.start()

        // 真实网络 → 客户端
        val back = Thread({
            val buf = ByteArray(65535)
            while (alive.get()) {
                try {
                    val rp = DatagramPacket(buf, buf.size)
                    upstream.receive(rp)
                    val to = clientEp.get() ?: continue
                    runCatching { relay.send(buildUdpReply(rp, to)) }
                } catch (_: Exception) {
                    if (!alive.get()) break
                }
            }
        }, "socks-udp-in")
        back.isDaemon = true
        back.start()
    }

    /** 解析 SOCKS5 UDP 头，把载荷投出去。 */
    private fun forwardUdpOut(upstream: DatagramSocket, pkt: DatagramPacket) {
        val d = pkt.data
        val base = pkt.offset
        val end = pkt.offset + pkt.length
        if (pkt.length < 5) return
        val atyp = d[base + 3].toInt() and 0xff
        var p = base + 4
        val dest: InetAddress = when (atyp) {
            1 -> {
                if (p + 4 > end) return
                InetAddress.getByAddress(d.copyOfRange(p, p + 4)).also { p += 4 }
            }
            3 -> {
                val l = d[p].toInt() and 0xff; p += 1
                if (p + l > end) return
                val host = String(d, p, l, Charsets.ISO_8859_1)
                p += l
                try {
                    InetAddress.getByName(host)
                } catch (e: Exception) {
                    log("UDP 域名解析失败 $host：${e.message}")
                    return
                }
            }
            4 -> {
                if (p + 16 > end) return
                InetAddress.getByAddress(d.copyOfRange(p, p + 16)).also { p += 16 }
            }
            else -> return
        }
        if (p + 2 > end) return
        val dport = ((d[p].toInt() and 0xff) shl 8) or (d[p + 1].toInt() and 0xff)
        p += 2
        if (p > end) return
        val payload = d.copyOfRange(p, end)
        runCatching { upstream.send(DatagramPacket(payload, payload.size, dest, dport)) }
    }

    /** 给应答加上 SOCKS5 UDP 头。 */
    private fun buildUdpReply(rp: DatagramPacket, to: InetSocketAddress): DatagramPacket {
        val a = rp.address.address
        val resp = ByteArray(4 + a.size + 2 + rp.length)
        resp[0] = 0; resp[1] = 0; resp[2] = 0
        resp[3] = if (a.size == 16) 4 else 1
        var o = 4
        System.arraycopy(a, 0, resp, o, a.size); o += a.size
        resp[o] = ((rp.port ushr 8) and 0xff).toByte(); o++
        resp[o] = (rp.port and 0xff).toByte(); o++
        System.arraycopy(rp.data, rp.offset, resp, o, rp.length)
        return DatagramPacket(resp, resp.size, to.address, to.port)
    }

    // ------------------------------------------------------------------ 自检

    /**
     * 启动前自检：通过本 SOCKS 端口 CONNECT 到一个本地回声服务，验证握手 + 双向转发。
     * 失败就不建 VPN —— 宁可抓不到，也不能让游戏断网。
     */
    fun selfTest(socksPort: Int): Boolean {
        var srv: ServerSocket? = null
        var ok = false
        try {
            srv = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
            val targetPort = srv.localPort
            val ss = srv
            val echo = Thread({
                try {
                    val c = ss.accept()
                    val i = c.getInputStream(); val o = c.getOutputStream()
                    val b = ByteArray(32)
                    val r = i.read(b)
                    if (r > 0) { o.write(b, 0, r); o.flush() }
                    runCatching { c.close() }
                } catch (_: Exception) {
                }
            }, "socks-selftest-echo")
            echo.isDaemon = true
            echo.start()

            Socket().use { s ->
                s.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), socksPort), 3000)
                s.soTimeout = 3000
                val o = s.getOutputStream(); val i = s.getInputStream()
                o.write(byteArrayOf(5, 1, 0)); o.flush()
                val greet = ByteArray(2); readFully(i, greet)
                if (greet[0] != 5.toByte() || greet[1] != 0.toByte()) return false
                o.write(byteArrayOf(5, 1, 0, 1, 127, 0, 0, 1,
                    ((targetPort ushr 8) and 0xff).toByte(), (targetPort and 0xff).toByte()))
                o.flush()
                val rep = ByteArray(10); readFully(i, rep)
                if (rep[1] != 0.toByte()) return false
                o.write("ping".toByteArray()); o.flush()
                val buf = ByteArray(4); readFully(i, buf)
                ok = String(buf, Charsets.ISO_8859_1) == "ping"
            }
        } catch (e: Exception) {
            log("SOCKS 自检异常：${e.message}")
        } finally {
            runCatching { srv?.close() }
        }
        return ok
    }

    private fun readN(i: InputStream, n: Int): ByteArray {
        val b = ByteArray(n)
        readFully(i, b)
        return b
    }

    private fun readFully(i: InputStream, b: ByteArray) {
        var off = 0
        while (off < b.size) {
            val r = i.read(b, off, b.size - off)
            if (r < 0) throw EOFException()
            off += r
        }
    }

    private fun closeQuietly(s: Socket) {
        runCatching { s.close() }
    }
}
