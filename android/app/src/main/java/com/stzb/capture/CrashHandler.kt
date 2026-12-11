package com.stzb.capture

import android.content.Context
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 把未捕获异常落盘，并在下次启动时回放进「日志」页。
 *
 * 为什么需要：真机闪退时用户拿不到 logcat。有了这个，闪退后重开 App，
 * 「日志」页第一屏就能看到崩溃堆栈，不用再靠猜。
 */
object CrashHandler {

    private var dir: File? = null

    fun install(ctx: Context) {
        dir = File(ctx.filesDir, "logs").apply { runCatching { mkdirs() } }
        // 日志落盘：抓包服务在 :tun 子进程，日志页在主进程，只能靠文件互通
        AppLog.attach(dir!!)
        replayLast()
        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            runCatching {
                val sw = StringWriter()
                e.printStackTrace(PrintWriter(sw))
                write("线程[${t.name}] ${e.javaClass.name}: ${e.message}\n$sw")
            }
            prev?.uncaughtException(t, e)
        }
    }

    /** 记录一段崩溃信息（也可被手工调用，比如 native 层失败前）。 */
    fun write(text: String) {
        val d = dir ?: return
        runCatching {
            val f = File(d, "crash.log")
            f.appendText("----- ${stamp()} -----\n$text\n")
            if (f.length() > 96 * 1024) {
                val all = f.readText()
                f.writeText(all.substring(all.length - 48 * 1024))
            }
        }
    }

    fun readAll(): String {
        val d = dir ?: return ""
        return runCatching { File(d, "crash.log").readText() }.getOrDefault("")
    }

    /**
     * 每次启动抓包前清空「步骤轨迹」。
     * 为什么要单独一个文件：如果是 native 段错误，Java 的异常处理器根本不会被调用，
     * 但只要每一步都**同步落盘**，崩溃后这个文件里最后一行就是崩溃发生的位置。
     */
    fun beginSession() {
        val d = dir ?: return
        runCatching { File(d, "step.log").writeText("") }
    }

    /** 记录一步（同时落盘 + 进日志页）。 */
    fun step(msg: String) {
        val d = dir ?: return
        runCatching {
            File(d, "step.log").appendText("${stamp()}  $msg\n")
        }
        AppLog.log("· $msg")
    }

    /** 上一次运行的步骤轨迹（崩溃定位用）。 */
    fun lastSteps(tail: Int = 15): String {
        val d = dir ?: return ""
        val s = runCatching { File(d, "step.log").readText() }.getOrDefault("")
        return if (s.isBlank()) "" else s.trim().lines().takeLast(tail).joinToString("\n")
    }

    fun clear() {
        val d = dir ?: return
        runCatching { File(d, "crash.log").delete() }
    }

    /** 上次运行留下的崩溃记录，回放进日志页，方便闪退后定位。 */
    private fun replayLast() {
        val s = readAll()
        if (s.isNotBlank()) {
            val tail = s.trim().lines().takeLast(40).joinToString("\n")
            AppLog.err("【上次崩溃记录】\n$tail")
        }
        val steps = lastSteps(20)
        if (steps.isNotBlank()) {
            AppLog.err("【上次执行到最后一步】\n$steps")
        }
    }

    private fun stamp(): String =
        SimpleDateFormat("MM-dd HH:mm:ss", Locale.getDefault()).format(Date())
}
