package com.stzb.capture

import android.content.Context

/**
 * 应用级单例：持有本地消息仓库（LocalStore），并跟踪抓包服务是否在运行。
 * 抓包服务（CaptureVpnService）与界面（WebView 的 JsBridge）都通过它访问同一份本地数据。
 */
object AppStore {
    lateinit var store: LocalStore
        private set

    fun init(ctx: Context) {
        if (!::store.isInitialized) {
            store = LocalStore(ctx.applicationContext)
        }
    }

    /** 抓包服务是否正在运行（由 CaptureVpnService 在 onStartCommand/onDestroy 维护）。 */
    @Volatile
    var running: Boolean = false
}
