package com.stzb.capture

import com.chaquo.python.Python
import com.chaquo.python.PyObject

/**
 * 解码桥接：把 Kotlin 抓包层得到的「下行 TCP 字节流」交给 android-client/app/src/main/python
 * 里的纯 Python 解码器（game_proto.TcpAssembler + game_mapper.GameMapper）。
 *
 * 之所以把解码放在 Python 里，是因为 game_mapper 里上千行字段映射（5028 行军广播、主公簿、
 * 战报、阵容…）已在桌面端抓包客户端验证过；安卓端直接复用同一份代码，行为完全一致，
 * 避免把这套逻辑用 Kotlin 重写一遍又引入新 bug。
 */
class StzbBridge {

    private val inst: PyObject

    init {
        val py = Python.getInstance()
        inst = py.getModule("bridge").callAttr("StzbBridge")
    }

    fun configure(cmd: Int, dungeon: String, detail: Boolean, lite: Boolean = false) {
        inst.callAttr("configure", cmd, dungeon, detail, lite)
    }

    /** 喂入一段下行字节，返回解码出的后端消息（JSON 数组字符串，可能为 "[]"）。 */
    fun feed(key: String, data: ByteArray): String {
        return inst.callAttr("feed", key, data).toString()
    }

    fun reset(key: String) {
        inst.callAttr("reset", key)
        runCatching { inst.callAttr("reset_up", key) }
    }

    /** 喂入一段上行（游戏→服务器）字节，返回「点了哪块地」的 JSON（无命中为 "[]"）。 */
    fun feedUp(key: String, data: ByteArray): String {
        return inst.callAttr("feed_up", key, data).toString()
    }

    /** 某格队伍（含武将 / 兵种 / 状态 / 到达时间）。 */
    fun landTeams(x: Int, y: Int): String = inst.callAttr("land_teams", x, y).toString()

    fun landStats(): String = inst.callAttr("land_stats").toString()

    /** 现场诊断：最近收到的上行小包（hex）+ 各形态命中数，用于「点了地没提醒」时定位。 */
    fun upDump(): String = inst.callAttr("up_dump").toString()

    /** 清空上行猎取诊断（清完再点一次地，只看新增）。 */
    fun clearUp() {
        runCatching { inst.callAttr("clear_up") }
    }

    fun cmdSummary(): String = inst.callAttr("cmd_summary").toString()
}
