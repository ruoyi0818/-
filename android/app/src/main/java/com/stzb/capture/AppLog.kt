package com.stzb.capture

import android.util.Log
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 日志汇：既打 Logcat，又落盘，并保留一小段内存缓冲，供 App 内「日志」页查看。
 *
 * 为什么要落盘：抓包服务跑在 `:tun` 子进程，界面在主进程。
 * 两个进程各有各的 AppLog 实例，只靠内存缓冲的话，界面永远看不到抓包进程的日志。
 * 所以统一追加到 filesDir/logs/app.log，界面读文件即可看到两边的日志。
 */
object AppLog {
    var sink: ((String) -> Unit)? = null

    private const val MAX = 400
    private const val MAX_BYTES = 256L * 1024
    private val buf = ArrayDeque<String>()
    private val fmt = SimpleDateFormat("HH:mm:ss", Locale.getDefault())
    @Volatile
    private var file: File? = null

    /** 由 CrashHandler.install 调用，绑定日志目录（保留已有内容，只做大小上限控制）。 */
    fun attach(dir: File) {
        try {
            dir.mkdirs()
            file = File(dir, "app.log")
        } catch (_: Exception) {
        }
    }

    private fun now(): String = synchronized(fmt) { fmt.format(Date()) }

    private fun keep(line: String) {
        synchronized(buf) {
            buf.addLast(line)
            while (buf.size > MAX) buf.removeFirst()
            try {
                val f = file
                if (f != null) {
                    f.appendText(line + "\n")
                    if (f.length() > MAX_BYTES) {
                        val all = f.readText()
                        f.writeText(all.substring((all.length - MAX_BYTES / 2).toInt().coerceAtLeast(0)))
                    }
                }
            } catch (_: Exception) {
            }
        }
    }

    fun log(s: String) {
        Log.i("STZB", s)
        keep("${now()}  $s")
        sink?.invoke(s)
    }

    fun err(s: String) {
        Log.e("STZB", s)
        keep("${now()}  E $s")
        sink?.invoke(s)
    }

    /** 最近 limit 条（按时间正序）。优先读文件，跨进程也能看到。 */
    fun recent(limit: Int): List<String> {
        val n = limit.coerceIn(1, MAX)
        val fromFile: List<String> = try {
            val f = file
            if (f != null && f.exists()) f.readLines().takeLast(n) else emptyList()
        } catch (e: Exception) {
            emptyList()
        }
        if (fromFile.isNotEmpty()) return fromFile
        synchronized(buf) {
            val start = (buf.size - n).coerceAtLeast(0)
            return buf.toList().subList(start, buf.size)
        }
    }
}
