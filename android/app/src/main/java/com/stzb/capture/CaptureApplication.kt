package com.stzb.capture

import android.app.Application
import android.os.Build
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform

/**
 * 提前把嵌入式 CPython 起起来，供 VpnService 里的解码桥接层（Chaquopy）使用。
 * 解码逻辑全部复用桌面端 capture-client 的纯 Python 解码器（game_proto / game_mapper …）。
 *
 * 注意：抓包服务跑在 :tun 子进程，Python 只在那个进程里启动。
 * Chaquopy 不支持同一次运行在多个进程各起一份解释器，主进程用不到 Python，
 * 所以这里按进程名区分，避免两个进程同时初始化导致启动异常。
 */
class CaptureApplication : Application() {
    override fun onCreate() {
        super.onCreate()

        // 崩溃落盘：闪退后重开 App 能在「日志」页看到堆栈与最后的执行步骤
        CrashHandler.install(this)

        // 本地消息仓库（应用级单例，每个进程各一份）：抓包进程写、界面进程读
        AppStore.init(this)

        // 点地队伍提醒：建好通知渠道（Android 8+ 必须先建），读跨进程开关文件
        LandWatch.attach(this)

        if (isCaptureProcess()) {
            try {
                if (!Python.isStarted()) {
                    Python.start(AndroidPlatform(this))
                }
            } catch (e: Throwable) {
                // 真正用到时会再试一次（CaptureVpnService.boot 里有兜底）
                AppLog.err("Python 预启动失败：${e.message}")
            }
        }
    }

    /** 当前进程是否是抓包服务的子进程（:tun）。 */
    private fun isCaptureProcess(): Boolean {
        val name = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            Application.getProcessName()
        } else {
            ""
        }
        return name != null && name.endsWith(":tun")
    }
}
