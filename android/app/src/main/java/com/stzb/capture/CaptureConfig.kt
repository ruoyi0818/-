package com.stzb.capture

import android.content.Context
import android.content.SharedPreferences

/**
 * 抓包端配置：后端地址、登录令牌、行军广播指令号、副本名。
 * 与桌面端 capture-client/config.json 字段对齐，方便两边用同一套服务器。
 */
class CaptureConfig(ctx: Context) {
    private val sp: SharedPreferences =
        ctx.getSharedPreferences("stzb_capture", Context.MODE_PRIVATE)

    /** 站点默认地址：公网服务器（wss://，走 https）。用户可在「设置」里改。 */
    private val defaultServerUrl = "http://127.0.0.1:3000" // 单机版：无公网

    /**
     * 运行模式：
     *   site —— 业务数据全部直连网站服务器（默认）。抓到的数据也直接上报到站点，
     *            手机和电脑看的是同一份库。
     *   local —— 本机内核离线跑：不连服务器，数据只在这台手机上。
     */
    var mode: String
        get() = "local" // 单机版：永远本机内核
        set(v) = sp.edit().putString("mode", if (v == "local") "local" else "site").apply()

    /** 站点账号（最近一次登录用的用户名，只用于界面显示）。 */
    var siteUser: String
        get() = sp.getString("site_user", "") ?: ""
        set(v) = sp.edit().putString("site_user", v.trim()).apply()

    var serverUrl: String
        // 默认直连网站服务器；抓到的数据直接上报到公网站点，电脑端和手机端看同一份数据。
        // 想「手机抓包、电脑看数据」时在「设置」里填 ws://<PC IP>:3000 即可。
        get() = defaultServerUrl // 单机版：不接受外部地址
        set(v) = sp.edit().putString("server_url", v.trim()).apply()

    /**
     * WebSocket 上报地址：把用户填的地址规整成 ws:// 或 wss://。
     * 设置里填 https://xxx 也行，这里自动换成 wss://。
     */
    val wsUrl: String
        get() {
            val raw = serverUrl.trim()
            return when {
                raw.isEmpty() -> ""
                raw.startsWith("wss://") || raw.startsWith("ws://") -> raw
                raw.startsWith("https://") -> "wss://" + raw.removePrefix("https://")
                raw.startsWith("http://") -> "ws://" + raw.removePrefix("http://")
                raw.contains("://") -> raw
                else -> if (isLocalHost(raw)) "ws://$raw" else "wss://$raw"
            }
        }

    private fun isLocalHost(hostRaw: String): Boolean {
        val h = hostRaw.trim().lowercase().substringBefore('/').substringBefore(':')
        if (h.isEmpty()) return false
        if (h == "127.0.0.1" || h == "localhost" || h == "::1" || h == "0.0.0.0") return true
        if (h.startsWith("192.168.") || h.startsWith("10.")) return true
        if (h.startsWith("172.")) {
            val seg = h.split(".").getOrNull(1)?.toIntOrNull() ?: return false
            return seg in 16..31
        }
        return false
    }

    var token: String
        get() = sp.getString("token", "") ?: ""
        set(v) = sp.edit().putString("token", v.trim()).apply()

    var cmd: Int
        get() = sp.getInt("cmd", 5028)
        set(v) = sp.edit().putInt("cmd", v).apply()

    var dungeon: String
        get() = sp.getString("dungeon", "") ?: ""
        set(v) = sp.edit().putString("dungeon", v.trim()).apply()
}
