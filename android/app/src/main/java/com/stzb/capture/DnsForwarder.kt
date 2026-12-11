package com.stzb.capture

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress

/**
 * 极简 DNS 转发器。
 *
 * 抓包方式是「VpnService 把游戏流量导进 TUN」。VpnService 一旦建立，
 * 游戏（com.netease.stzb）的 DNS 查询（UDP 到我们配置的 8.8.8.8:53）也会走 TUN，
 * 而不是被系统正常解析。本类替游戏把 DNS 查询转发到真实 DNS 服务器（走本进程自己的
 * 网络——我们已把自己从 VPN 里 disallow，所以这里用的是手机真实网络），
 * 再把应答原样写回 TUN，游戏才能解析出游戏服务器 IP、进而建立 8001 连接。
 *
 * 不做任何缓存/改写，纯转发，保证和手机正常联网时解析结果一致。
 */
class DnsForwarder {

    // 本进程自己的 UDP socket（不经过 VPN）
    private val sock = DatagramSocket()

    // 串行化：DNS 查询量很小，避免并发 send/recv 串包
    @Synchronized
    fun forward(query: ByteArray, dnsServer: InetAddress, timeoutMs: Int = 8000): ByteArray? {
        return try {
            sock.soTimeout = timeoutMs
            val out = DatagramPacket(query, query.size, dnsServer, 53)
            sock.send(out)
            val buf = ByteArray(4096)
            val inp = DatagramPacket(buf, buf.size)
            sock.receive(inp)
            buf.copyOf(inp.length)
        } catch (e: Exception) {
            null
        }
    }

    fun close() {
        try { sock.close() } catch (_: Exception) { }
    }
}
