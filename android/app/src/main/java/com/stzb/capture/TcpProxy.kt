package com.stzb.capture

import android.os.ParcelFileDescriptor
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.util.Random
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 用户态透明 TCP 代理 —— 本应用对 APK「VpnService + tun2socks」抓包方式的等价实现。
 *
 * 思路（与 APK 一致：拦截游戏流量、游戏照常联网、顺带把下行字节喂给解码器）：
 *   1. VpnService 把「仅 com.netease.stzb」的流量导进 TUN 设备；
 *   2. 本类从 TUN 读出 IPv4/TCP 包，按四元组识别每条连接；
 *   3. 对每条连接用一个真实 Socket 去连游戏服务器，双向中继（游戏因此照常能玩）；
 *   4. 把「服务器 -> 游戏」的下行字节流交给 StzbBridge 解码，再把消息发到后端。
 *
 * 这里不依赖任何 native 库，纯 Kotlin 实现 TCP 中继 + 序列号/校验和，便于维护。
 * 注意：只处理 TCP（游戏逻辑主要走 TCP；Voice/聊天类 UDP 暂不强求）。
 */
class TcpProxy(
    private val fd: ParcelFileDescriptor,
    private val bridge: StzbBridge,
    private val uploader: WsUploader?,
    private val log: (String) -> Unit,
    private val store: LocalStore? = null,
    private val gamePort: Int = GAME_PORT
) {
    companion object {
        const val GAME_PORT = 8001
        // TCP MSS 选项：kind=2, len=4, MSS=1460，让对端别发超大段
        private val MSS_OPTION = byteArrayOf(0x02, 0x04, 0x05, 0xB4.toByte()) // kind=2,len=4,MSS=1460
        // 需要交给解码器的服务器端口（参考桌面端 GAME_PORT=8001，另含游戏常开的其他端口以防万一）
        private val DECODE_PORTS = setOf(8001, 80, 8080, 8081, 18080, 443)
    }

    private val input = FileInputStream(fd.fileDescriptor)
    private val output = FileOutputStream(fd.fileDescriptor)
    private val tunLock = Any()
    private val running = AtomicBoolean(true)
    private val conns = ConcurrentHashMap<String, Conn>()
    private val rand = Random()
    private val dns = DnsForwarder()
    private val dnsExecutor: ExecutorService = Executors.newSingleThreadExecutor()

    fun start() {
        Thread({ readLoop() }, "vpn-read").also { it.isDaemon = true; it.start() }
    }

    fun stop() {
        running.set(false)
        try { input.close() } catch (_: Exception) { }
        try { output.close() } catch (_: Exception) { }
        conns.values.forEach { it.close() }
        conns.clear()
        try { dnsExecutor.shutdownNow() } catch (_: Exception) { }
        try { dns.close() } catch (_: Exception) { }
    }

    private fun readLoop() {
        val buf = ByteArray(65536)
        while (running.get()) {
            try {
                val n = input.read(buf)
                if (n <= 0) {
                    if (n < 0) break
                    continue
                }
                val ip = Net.parseIp4(buf, n) ?: continue
                when (ip.protocol) {
                    Net.IPPROTO_UDP -> {
                        val udp = Net.parseUdp(ip.payload) ?: continue
                        handleUdp(ip, udp)
                    }
                    Net.IPPROTO_TCP -> {
                        val tcp = Net.parseTcp(ip.payload) ?: continue
                        handlePacket(ip, tcp)
                    }
                }
            } catch (_: Exception) {
                // 单个包解析异常忽略，继续读
            }
        }
    }

    /**
     * 处理 TUN 里游戏发出的 UDP 包。目前只处理 DNS 查询（目的端口 53）：
     * 替游戏转发到真实 DNS 服务器，再把应答写回 TUN，游戏才能解析出服务器 IP。
     */
    private fun handleUdp(ip: Net.Ip4, udp: Net.Udp) {
        if (udp.dport != 53) return  // 其余 UDP（语音等）暂不处理
        val server = try { InetAddress.getByAddress(ip.dst) } catch (_: Exception) { return }
        val clientIp = ip.src
        val clientPort = udp.sport
        val query = udp.payload
        dnsExecutor.submit {
            val resp = dns.forward(query, server) ?: run {
                log("DNS 解析失败（${server.hostAddress}）")
                return@submit
            }
            try {
                val pkt = Net.buildIp4Udp(server.getAddress(), clientIp, 53, clientPort, resp)
                synchronized(tunLock) { output.write(pkt) }
            } catch (_: Exception) { }
        }
    }

    private fun key(ip: Net.Ip4, tcp: Net.Tcp): String =
        "${ip.srcStr()}:${tcp.sport}->${ip.dstStr()}:${tcp.dport}"

    private fun handlePacket(ip: Net.Ip4, tcp: Net.Tcp) {
        val k = key(ip, tcp)
        if (tcp.rst) {
            conns[k]?.close()
            conns.remove(k)
            return
        }
        var c = conns[k]
        if (c == null) {
            if (tcp.syn) {
                try {
                    // Conn 在 init 里已自动建链并启动下行线程，这里只需登记
                    c = Conn(ip, tcp)
                    conns[k] = c
                } catch (e: Exception) {
                    log("建连失败 ${ip.dstStr()}:${tcp.dport} -> ${e.message}")
                }
            }
            return
        }
        c.onGamePacket(tcp)
        if (tcp.payload.isNotEmpty()) {
            c.sendUplink(tcp.payload)
        }
        if (tcp.fin) {
            c.onGameFin()
        }
    }

    private inner class Conn(val ip: Net.Ip4, syn: Net.Tcp) {
        val gameIp = ip.src
        val gamePortLocal = syn.sport
        val serverIp = ip.dst
        val serverPort = syn.dport
        val key = key(ip, syn)
        // 解码流标识：同一服务器不同本地端口要区分（游戏常开多条 8001 连接）
        val flowKey = "${ip.dstStr()}:$serverPort:$gamePortLocal"
        val decode = DECODE_PORTS.contains(serverPort)

        var gameSeqExpected = (syn.seq + 1) and 0xFFFFFFFFL
        val ourIsn = (rand.nextLong() and 0x7FFFFFFF) or 1L
        var ourSeqNext = (ourIsn + 1) and 0xFFFFFFFFL

        val realSocket = Socket()
        var out: OutputStream? = null
        var `in`: InputStream? = null
        val downThread: Thread
        val closed = AtomicBoolean(false)
        // 真实连接建好前，上行数据先囤着，连上后再按序 flush
        private val uplinkQueue: ConcurrentLinkedQueue<ByteArray> = ConcurrentLinkedQueue()
        @Volatile private var realReady = false

        init {
            // 立刻回 SYN-ACK（带 MSS 选项），让游戏完成握手，不用等真实连接建好
            writeToTun(
                Net.buildIp4Tcp(
                    serverIp, gameIp, serverPort, gamePortLocal,
                    ourIsn, gameSeqExpected, 0x12, ByteArray(0), MSS_OPTION
                )
            )
            downThread = Thread({ connectAndRun() }, "down-$serverPort")
            downThread.isDaemon = true
            downThread.start()
        }

        private fun connectAndRun() {
            try {
                realSocket.connect(InetSocketAddress(InetAddress.getByAddress(serverIp), serverPort), 20000)
            } catch (e: Exception) {
                log("连接真实服务器失败 ${ip.dstStr()}:$serverPort -> ${e.message}")
                close()
                return
            }
            val o = realSocket.getOutputStream()
            val i = realSocket.getInputStream()
            synchronized(this) {
                out = o
                `in` = i
                realReady = true
                // 把连上前囤下的上行数据按序发出
                while (true) {
                    val d = uplinkQueue.poll() ?: break
                    try { out!!.write(d) } catch (_: Exception) { close(); return }
                }
            }
            downLoop()
        }

        fun onGamePacket(tcp: Net.Tcp) {
            if (tcp.payload.isNotEmpty()) {
                gameSeqExpected = (tcp.seq + tcp.payload.size) and 0xFFFFFFFFL
                // 立即回 ACK
                writeToTun(
                    Net.buildIp4Tcp(
                        serverIp, gameIp, serverPort, gamePortLocal,
                        ourSeqNext, gameSeqExpected, 0x10, ByteArray(0)
                    )
                )
            }
        }

        @Synchronized
        fun sendUplink(data: ByteArray) {
            if (!realReady || out == null) {
                uplinkQueue.offer(data)
                return
            }
            try {
                out!!.write(data)
            } catch (_: Exception) {
                close()
            }
        }

        private fun downLoop() {
            val buf = ByteArray(16384)
            try {
                while (!closed.get()) {
                    val n = `in`?.read(buf) ?: -1
                    if (n <= 0) break
                    val chunk = buf.copyOf(n)
                    if (decode) {
                        try {
                            val json = bridge.feed(flowKey, chunk)
                            // 先落本地仓库（客户端内直接看数据），再实时上报网页端
                            store?.insertBatch(json)
                            uploader?.enqueueJson(json)
                        } catch (e: Exception) {
                            log("解码失败：${e.message}")
                        }
                    }
                    sendDownlink(chunk)
                }
            } catch (_: Exception) {
            }
            try {
                writeToTun(
                    Net.buildIp4Tcp(
                        serverIp, gameIp, serverPort, gamePortLocal,
                        ourSeqNext, gameSeqExpected, 0x11, ByteArray(0)
                    )
                )
            } catch (_: Exception) { }
            close()
        }

        /** 下行按 MSS 切段，避免超过对端 MSS 被丢。 */
        private fun sendDownlink(data: ByteArray) {
            var off = 0
            while (off < data.size) {
                val end = (off + 1400).coerceAtMost(data.size)
                val seg = data.copyOfRange(off, end)
                writeToTun(
                    Net.buildIp4Tcp(
                        serverIp, gameIp, serverPort, gamePortLocal,
                        ourSeqNext, gameSeqExpected, 0x18, seg
                    )
                )
                ourSeqNext = (ourSeqNext + seg.size) and 0xFFFFFFFFL
                off = end
            }
        }

        fun onGameFin() {
            try {
                writeToTun(
                    Net.buildIp4Tcp(
                        serverIp, gameIp, serverPort, gamePortLocal,
                        ourSeqNext, gameSeqExpected, 0x11, ByteArray(0)
                    )
                )
            } catch (_: Exception) { }
            close()
        }

        fun close() {
            if (closed.compareAndSet(false, true)) {
                try { realSocket.close() } catch (_: Exception) { }
                conns.remove(key)
                if (decode) bridge.reset(flowKey)
            }
        }

        private fun writeToTun(pkt: ByteArray) {
            try { synchronized(tunLock) { output.write(pkt) } } catch (_: Exception) { }
        }
    }
}
