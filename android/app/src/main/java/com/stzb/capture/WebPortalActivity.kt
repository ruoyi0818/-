package com.stzb.capture

import android.os.Bundle
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat

/**
 * 网页端入口：在独立 WebView 里加载完整的网页客户端（联合指挥系统）。
 * token 已由 JsBridge.buildWebUrl 拼进 URL，网页端打开即处于登录态，
 * 因此「模拟器 / 同盟对比 / 战场监控 / 导出 / 洞察」等所有网页功能都可直接使用。
 *
 * 这样安卓客户端就等价于「本地抓包 + 本地看数据 + 完整网页端」三合一，
 * 而不必把网页端的每一块分析逻辑都用 Kotlin/JS 重写一遍。
 */
class WebPortalActivity : AppCompatActivity() {

    private lateinit var webView: WebView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_portal)
        WindowCompat.setDecorFitsSystemWindows(window, true)

        val url = intent.getStringExtra("url") ?: ""
        webView = findViewById(R.id.portal)

        val ws: WebSettings = webView.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.loadsImagesAutomatically = true
        ws.cacheMode = WebSettings.LOAD_DEFAULT
        // 网页端的 WebSocket / 接口走 https 或 http，按远端要求即可
        ws.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        webView.webViewClient = WebViewClient()

        if (url.isNotEmpty()) {
            webView.loadUrl(url)
        }

        findViewById<Button>(R.id.close).setOnClickListener { finish() }
    }

    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else finish()
    }
}
