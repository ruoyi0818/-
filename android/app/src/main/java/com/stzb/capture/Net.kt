package com.stzb.capture

import java.net.InetAddress

/**
 * 极简 IPv4 / TCP 解析与构造。
 *
 * 抓包方式是「VPN 拦截游戏流量 + 用户态透明代理」：游戏发出来的 IP 包从 TUN 设备读出，
 * 我们解析出 TCP 四元组后，用真实 Socket 去连游戏服务器做双向中继（保证游戏照常联网），
 * 再把下行字节喂给 Python 解码器。本文件只负责「读 TUN 包 / 造回给游戏的 IP 包」。
 *
 * 注意：注入回 TUN 的 IP/TCP 包必须带正确的校验和，否则游戏侧的 TCP 栈会丢包。
 */
object Net {
    const val IPPROTO_TCP = 6
    const val IPPROTO_UDP = 17
    private val EMPTY = ByteArray(0)

    data class Ip4(
        val src: ByteArray,
        val dst: ByteArray,
        val protocol: Int,
        val payload: ByteArray
    ) {
        fun srcStr(): String = InetAddress.getByAddress(src).hostAddress ?: ""
        fun dstStr(): String = InetAddress.getByAddress(dst).hostAddress ?: ""
    }

    fun parseIp4(pkt: ByteArray, len: Int): Ip4? {
        if (len < 20) return null
        val versionIhl = pkt[0].toInt() and 0xFF
        if (versionIhl shr 4 != 4) return null
        val ihl = (versionIhl and 0x0F) * 4
        if (ihl < 20 || len < ihl) return null
        val totalLen = ((pkt[2].toInt() and 0xFF) shl 8) or (pkt[3].toInt() and 0xFF)
        if (totalLen < ihl || totalLen > len) return null
        val protocol = pkt[9].toInt() and 0xFF
        val src = pkt.copyOfRange(12, 16)
        val dst = pkt.copyOfRange(16, 20)
        val payload = pkt.copyOfRange(ihl, totalLen)
        return Ip4(src, dst, protocol, payload)
    }

    data class Tcp(
        val sport: Int,
        val dport: Int,
        val seq: Long,
        val ack: Long,
        val flags: Int,
        val payload: ByteArray
    ) {
        val syn get() = flags and 0x02 != 0
        val ackFlag get() = flags and 0x10 != 0
        val fin get() = flags and 0x01 != 0
        val rst get() = flags and 0x04 != 0
        val psh get() = flags and 0x08 != 0
    }

    fun parseTcp(data: ByteArray): Tcp? {
        if (data.size < 20) return null
        val sport = ((data[0].toInt() and 0xFF) shl 8) or (data[1].toInt() and 0xFF)
        val dport = ((data[2].toInt() and 0xFF) shl 8) or (data[3].toInt() and 0xFF)
        val seq = readU32(data, 4)
        val ack = readU32(data, 8)
        val off = (data[12].toInt() and 0xF0) shr 4
        val hdrLen = off * 4
        if (hdrLen < 20 || data.size < hdrLen) return null
        val flags = data[13].toInt() and 0xFF
        val payload = data.copyOfRange(hdrLen, data.size)
        return Tcp(sport, dport, seq, ack, flags, payload)
    }

    data class Udp(
        val sport: Int,
        val dport: Int,
        val payload: ByteArray
    )

    fun parseUdp(data: ByteArray): Udp? {
        if (data.size < 8) return null
        val sport = ((data[0].toInt() and 0xFF) shl 8) or (data[1].toInt() and 0xFF)
        val dport = ((data[2].toInt() and 0xFF) shl 8) or (data[3].toInt() and 0xFF)
        val payload = data.copyOfRange(8, data.size)
        return Udp(sport, dport, payload)
    }

    /**
     * 构造一个 IPv4 + TCP 包。options 紧跟在 20 字节 TCP 头之后（如 MSS 选项）。
     */
    fun buildIp4Tcp(
        srcIp: ByteArray,
        dstIp: ByteArray,
        sport: Int,
        dport: Int,
        seq: Long,
        ack: Long,
        flags: Int,
        payload: ByteArray,
        options: ByteArray = EMPTY
    ): ByteArray {
        val tcpHdrLen = 20 + options.size
        val totalTcp = tcpHdrLen + payload.size
        val totalIp = 20 + totalTcp
        val buf = ByteArray(totalIp)

        // ---- IPv4 头 ----
        buf[0] = 0x45.toByte()
        buf[1] = 0x00
        writeU16(buf, 2, totalIp)
        writeU16(buf, 4, 0)
        writeU16(buf, 6, 0)
        buf[8] = 64 // TTL
        buf[9] = IPPROTO_TCP.toByte()
        writeU16(buf, 10, 0) // 校验和占位
        System.arraycopy(srcIp, 0, buf, 12, 4)
        System.arraycopy(dstIp, 0, buf, 16, 4)
        writeU16(buf, 10, ipChecksum(buf, 0, 20))

        // ---- TCP 头 ----
        val t = 20
        writeU16(buf, t + 0, sport)
        writeU16(buf, t + 2, dport)
        writeU32(buf, t + 4, seq)
        writeU32(buf, t + 8, ack)
        val dataOff = (tcpHdrLen / 4) shl 4
        buf[t + 12] = dataOff.toByte()
        buf[t + 13] = flags.toByte()
        writeU16(buf, t + 14, 65535) // 窗口
        writeU16(buf, t + 16, 0)     // 校验和占位
        writeU16(buf, t + 18, 0)     // urgent
        if (options.isNotEmpty()) System.arraycopy(options, 0, buf, t + 20, options.size)
        System.arraycopy(payload, 0, buf, t + tcpHdrLen, payload.size)
        writeU16(buf, t + 16, tcpChecksum(srcIp, dstIp, buf, t, totalTcp))
        return buf
    }

    /**
     * 构造一个 IPv4 + UDP 包（用于把 DNS 应答写回游戏侧）。
     * UDP 校验和若算出来是 0 必须写成 0xFFFF，因为 0 在 UDP 里表示「不校验」。
     */
    fun buildIp4Udp(
        srcIp: ByteArray,
        dstIp: ByteArray,
        sport: Int,
        dport: Int,
        payload: ByteArray
    ): ByteArray {
        val udpLen = 8 + payload.size
        val totalIp = 20 + udpLen
        val buf = ByteArray(totalIp)

        // ---- IPv4 头 ----
        buf[0] = 0x45.toByte()
        buf[1] = 0x00
        writeU16(buf, 2, totalIp)
        writeU16(buf, 4, 0)
        writeU16(buf, 6, 0)
        buf[8] = 64 // TTL
        buf[9] = IPPROTO_UDP.toByte()
        writeU16(buf, 10, 0)
        System.arraycopy(srcIp, 0, buf, 12, 4)
        System.arraycopy(dstIp, 0, buf, 16, 4)
        writeU16(buf, 10, ipChecksum(buf, 0, 20))

        // ---- UDP 头 ----
        writeU16(buf, 20, sport)
        writeU16(buf, 22, dport)
        writeU16(buf, 24, udpLen)
        writeU16(buf, 26, 0)
        System.arraycopy(payload, 0, buf, 28, payload.size)
        var c = udpChecksum(srcIp, dstIp, buf, 20, udpLen)
        if (c == 0) c = 0xFFFF
        writeU16(buf, 26, c)
        return buf
    }

    fun udpChecksum(srcIp: ByteArray, dstIp: ByteArray, b: ByteArray, off: Int, len: Int): Int {
        var sum = 0
        sum += ((srcIp[0].toInt() and 0xFF) shl 8) or (srcIp[1].toInt() and 0xFF)
        sum += ((srcIp[2].toInt() and 0xFF) shl 8) or (srcIp[3].toInt() and 0xFF)
        sum += ((dstIp[0].toInt() and 0xFF) shl 8) or (dstIp[1].toInt() and 0xFF)
        sum += ((dstIp[2].toInt() and 0xFF) shl 8) or (dstIp[3].toInt() and 0xFF)
        sum += IPPROTO_UDP
        sum += len
        var i = off
        while (i < off + len - 1) {
            sum += ((b[i].toInt() and 0xFF) shl 8) or (b[i + 1].toInt() and 0xFF)
            i += 2
        }
        if (i == off + len - 1) {
            sum += (b[i].toInt() and 0xFF) shl 8
        }
        while (sum ushr 16 != 0) sum = (sum and 0xFFFF) + (sum ushr 16)
        return sum.inv() and 0xFFFF
    }

    private fun readU32(b: ByteArray, o: Int): Long =
        (((b[o].toLong() and 0xFF) shl 24) or
                ((b[o + 1].toLong() and 0xFF) shl 16) or
                ((b[o + 2].toLong() and 0xFF) shl 8) or
                (b[o + 3].toLong() and 0xFF)) and 0xFFFFFFFFL

    private fun writeU16(b: ByteArray, o: Int, v: Int) {
        b[o] = (v ushr 8).toByte()
        b[o + 1] = (v and 0xFF).toByte()
    }

    private fun writeU32(b: ByteArray, o: Int, v: Long) {
        b[o] = (v ushr 24).toByte()
        b[o + 1] = ((v ushr 16) and 0xFF).toByte()
        b[o + 2] = ((v ushr 8) and 0xFF).toByte()
        b[o + 3] = (v and 0xFF).toByte()
    }

    fun ipChecksum(b: ByteArray, off: Int, len: Int): Int {
        var sum = 0
        var i = off
        while (i < off + len) {
            sum += ((b[i].toInt() and 0xFF) shl 8) or (b[i + 1].toInt() and 0xFF)
            i += 2
        }
        while (sum ushr 16 != 0) sum = (sum and 0xFFFF) + (sum ushr 16)
        return sum.inv() and 0xFFFF
    }

    fun tcpChecksum(srcIp: ByteArray, dstIp: ByteArray, b: ByteArray, off: Int, len: Int): Int {
        var sum = 0
        sum += ((srcIp[0].toInt() and 0xFF) shl 8) or (srcIp[1].toInt() and 0xFF)
        sum += ((srcIp[2].toInt() and 0xFF) shl 8) or (srcIp[3].toInt() and 0xFF)
        sum += ((dstIp[0].toInt() and 0xFF) shl 8) or (dstIp[1].toInt() and 0xFF)
        sum += ((dstIp[2].toInt() and 0xFF) shl 8) or (dstIp[3].toInt() and 0xFF)
        sum += IPPROTO_TCP
        sum += len
        var i = off
        while (i < off + len - 1) {
            sum += ((b[i].toInt() and 0xFF) shl 8) or (b[i + 1].toInt() and 0xFF)
            i += 2
        }
        if (i == off + len - 1) {
            sum += (b[i].toInt() and 0xFF) shl 8
        }
        while (sum ushr 16 != 0) sum = (sum and 0xFFFF) + (sum ushr 16)
        return sum.inv() and 0xFFFF
    }
}
