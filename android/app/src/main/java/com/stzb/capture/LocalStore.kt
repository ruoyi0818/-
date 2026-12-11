package com.stzb.capture

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import org.json.JSONArray
import org.json.JSONObject

/**
 * 本地消息仓库：把解码器产出的「后端消息」原样落盘到 SQLite，
 * 这样即使不联网也能在客户端内直接查看数据；同时抓包服务仍会把消息实时上报网页端。
 *
 * 表 capture_msg：
 *   id  自增主键
 *   type 消息类型（battleReportOther / marchTeam / player / baowu ...）
 *   ts   入库毫秒时间戳
 *   raw  整条消息 JSON（含 type 与 data）
 *
 * 用裸 SQLite（不引 Room）是为了不改动现有构建配置、降低编译风险。
 */
class LocalStore(context: Context) {

    private val db: SQLiteDatabase

    init {
        /* 【2026-12-04 清库换路径】capture.db → capture_v2.db。
         * 这次是服务端整体重置（DATA_EPOCH=reset-20261204-1）：旧库里的战报、
         * 行军、名单行全部属于「旧世界」，而 schema 没有变，靠代码分辨太容易漏。
         * 直接换文件名 = 旧库不再被任何代码读到，效果等于清库，但不需要在启动路径上
         * 做几万行 DELETE（这块盘慢，删库会卡首屏）。
         * 旧文件随后 deleteDatabase 掉，别白占用户空间。 */
        val f = context.getDatabasePath("capture_v3.db")
        runCatching { context.deleteDatabase("capture.db")
        runCatching { context.deleteDatabase("capture_v2.db") } }
        f.parentFile?.mkdirs()
        db = SQLiteDatabase.openOrCreateDatabase(f, null)
        // 抓包服务在 :tun 子进程写、界面在主进程读，必须开 WAL，否则并发会「database is locked」
        runCatching { db.enableWriteAheadLogging() }
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS capture_msg (" +
                "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
                "type TEXT, ts INTEGER, raw TEXT)"
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_cm_type ON capture_msg(type)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_cm_ts ON capture_msg(ts)")
        // done：0=还没进业务库，1=已由页面写进 data.sqlite。
        // 抓包在 :tun 进程写、入库在主进程的 WebView 里做，靠这一列做跨进程交接。
        runCatching { db.execSQL("ALTER TABLE capture_msg ADD COLUMN done INTEGER DEFAULT 0") }
        runCatching { db.execSQL("CREATE INDEX IF NOT EXISTS idx_cm_done ON capture_msg(done, id)") }
        // 【账号隔离 2026-11-28】本地库属于「谁」：换账号必须先清库，
        // 否则上一个人抓的战报/主公簿会显示给下一个人（用户投诉的「数据乱串」）。
        db.execSQL("CREATE TABLE IF NOT EXISTS app_meta (k TEXT PRIMARY KEY, v TEXT)")
    }

    /** 本地数据归属的站内账号（空 = 还没登录过，或者本机模式）。 */
    @Synchronized
    fun owner(): String {
        var out = ""
        try {
            db.rawQuery("SELECT v FROM app_meta WHERE k = 'owner'", null).use { c ->
                if (c.moveToFirst()) out = c.getString(0) ?: ""
            }
        } catch (e: Exception) { AppLog.err("读取本地归属失败：${e.message}") }
        return out
    }

    /** 通用键值读取（补传水位等用）。 */
    @Synchronized
    fun meta(key: String): String {
        var out = ""
        try {
            db.rawQuery("SELECT v FROM app_meta WHERE k = ?", arrayOf(key)).use { c ->
                if (c.moveToFirst()) out = c.getString(0) ?: ""
            }
        } catch (_: Exception) { }
        return out
    }

    @Synchronized
    fun setMeta(key: String, value: String) {
        try {
            db.execSQL("INSERT OR REPLACE INTO app_meta (k, v) VALUES (?, ?)", arrayOf(key, value))
        } catch (e: Exception) { AppLog.err("写入元数据失败：${e.message}") }
    }

    /** 当前最大消息 id（判断还有没有没补传过的历史数据）。 */
    @Synchronized
    fun maxId(): Long {
        var n = 0L
        try {
            db.rawQuery("SELECT IFNULL(MAX(id), 0) FROM capture_msg", null).use { c ->
                if (c.moveToFirst()) n = c.getLong(0)
            }
        } catch (_: Exception) { }
        return n
    }

    /**
     * 【2026-11-28 补传】取 id 大于 afterId 的一批原始消息（按 id 升序）。
     * 返回一个 JSONObject，字段 rows 是原始消息字符串数组，maxId 是本批最大 id；
     * 没有更多时 rows 为空数组。
     * 与 takePending 的区别：这里不管 done 标记（done=1 表示已写进本机业务库，
     * 与「是否上传过服务器」无关），并按升序稳定分页，配合水位号幂等续传。
     */
    @Synchronized
    fun replayBatch(afterId: Long, limit: Int = 200): JSONObject {
        val out = JSONObject()
        val rows = JSONArray()
        var max = afterId
        val n = limit.coerceIn(1, 500)
        try {
            val c = db.rawQuery(
                "SELECT id, raw FROM capture_msg WHERE id > ? ORDER BY id ASC LIMIT ?",
                arrayOf(afterId.toString(), n.toString())
            )
            while (c.moveToNext()) {
                max = c.getLong(0)
                rows.put(c.getString(1))
            }
            c.close()
        } catch (e: Exception) {
            AppLog.err("读取补传批次失败：${e.message}")
        }
        out.put("rows", rows)
        out.put("maxId", max)
        return out
    }

    private fun setOwner(who: String) {
        // 用 INSERT OR REPLACE 而不是 ON CONFLICT（Android 7/8 自带的 SQLite 3.9 不认语法）
        db.execSQL("INSERT OR REPLACE INTO app_meta (k, v) VALUES ('owner', ?)", arrayOf(who))
    }

    /**
     * 认领本地库。返回 true 表示「换账号了，旧数据已清空」。
     * 只在「原来有归属且和这次不同」时才清，第一次登录/本机模式不会误清。
     */
    @Synchronized
    fun claimOwner(who: String): Boolean {
        val name = who.trim()
        val cur = owner()
        if (name.isEmpty()) return false
        if (cur.isEmpty()) {
            runCatching { setOwner(name) }
            return false
        }
        if (cur == name) return false
        runCatching {
            clearAll()
            // 补传水位也跟着清：新账号的本机数据要整份重新上传
            db.execSQL("DELETE FROM app_meta WHERE k = 'replay_upto'")
            setOwner(name)
        }
        return true
    }

    /** 解码层传来的 JSON 数组字符串，逐条入库（同一事务）。 */
    @Synchronized
    fun insertBatch(json: String) {
        if (json.isBlank() || json == "[]") return
        try {
            val arr = JSONArray(json)
            if (arr.length() == 0) return
            db.beginTransaction()
            try {
                val now = System.currentTimeMillis()
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val type = obj.optString("type", "unknown")
                    val raw = obj.toString()
                    db.execSQL(
                        "INSERT INTO capture_msg (type, ts, raw, done) VALUES (?,?,?,0)",
                        arrayOf(type, now, raw)
                    )
                }
                db.setTransactionSuccessful()
            } finally {
                db.endTransaction()
            }
            // 防止无限增长：超过上限就清掉最旧的
            val cnt = countAll()
            if (cnt > MAX_ROWS) {
                val drop = cnt - MAX_ROWS
                db.execSQL(
                    "DELETE FROM capture_msg WHERE id IN " +
                        "(SELECT id FROM capture_msg ORDER BY id ASC LIMIT ?)",
                    arrayOf(drop.toString())
                )
            }
        } catch (e: Exception) {
            AppLog.err("本地存储失败：${e.message}")
        }
    }

    /**
     * 取一批还没入库的消息（给 WebView 消费）。
     * 返回 JSON 数组，每项 {id, raw}；raw 就是解码器产出的整条消息。
     */
    @Synchronized
    fun takePending(limit: Int = 200): String {
        val out = JSONArray()
        val n = limit.coerceIn(1, 500)
        val c = db.rawQuery(
            "SELECT id, raw FROM capture_msg WHERE done = 0 ORDER BY id ASC LIMIT ?",
            arrayOf(n.toString())
        )
        while (c.moveToNext()) {
            val o = JSONObject()
            o.put("id", c.getLong(0))
            o.put("raw", c.getString(1))
            out.put(o)
        }
        c.close()
        return out.toString()
    }

    /** 页面处理完后回调，把对应行标记成已入库 */
    @Synchronized
    fun markDone(ids: String) {
        if (ids.isBlank() || ids == "[]") return
        try {
            val arr = JSONArray(ids)
            if (arr.length() == 0) return
            val sb = StringBuilder()
            for (i in 0 until arr.length()) {
                if (sb.isNotEmpty()) sb.append(',')
                sb.append(arr.optLong(i, 0L))
            }
            if (sb.isEmpty()) return
            db.execSQL("UPDATE capture_msg SET done = 1 WHERE id IN ($sb)")
        } catch (e: Exception) {
            AppLog.err("标记已入库失败：${e.message}")
        }
    }

    /** 还没入库的条数（概览页显示「待处理」用） */
    fun pendingCount(): Int {
        val c = db.rawQuery("SELECT COUNT(*) FROM capture_msg WHERE done = 0", null)
        val n = if (c.moveToFirst()) c.getInt(0) else 0
        c.close()
        return n
    }

    fun countAll(): Int {
        val c = db.rawQuery("SELECT COUNT(*) FROM capture_msg", null)
        val n = if (c.moveToFirst()) c.getInt(0) else 0
        c.close()
        return n
    }

    /** 各类型消息计数，按数量降序。 */
    fun stats(): Map<String, Int> {
        val map = LinkedHashMap<String, Int>()
        val c = db.rawQuery(
            "SELECT type, COUNT(*) FROM capture_msg GROUP BY type ORDER BY COUNT(*) DESC",
            null
        )
        while (c.moveToNext()) map[c.getString(0)] = c.getInt(1)
        c.close()
        return map
    }

    /** 按类型分页取消息（id 倒序，最新在前）。 */
    fun getMessages(type: String, limit: Int, offset: Int): String {
        val c = db.rawQuery(
            "SELECT id, ts, raw FROM capture_msg WHERE type=? ORDER BY id DESC LIMIT ? OFFSET ?",
            arrayOf(type, limit.toString(), offset.toString())
        )
        val arr = JSONArray()
        while (c.moveToNext()) {
            val o = JSONObject()
            o.put("id", c.getLong(0))
            o.put("ts", c.getLong(1))
            o.put("raw", c.getString(2))
            arr.put(o)
        }
        c.close()
        return arr.toString()
    }

    /** 最近 N 条（跨类型），用于总览/搜索兜底。 */
    fun getRecent(limit: Int): String {
        val c = db.rawQuery(
            "SELECT id, ts, raw FROM capture_msg ORDER BY id DESC LIMIT ?",
            arrayOf(limit.toString())
        )
        val arr = JSONArray()
        while (c.moveToNext()) {
            val o = JSONObject()
            o.put("id", c.getLong(0))
            o.put("ts", c.getLong(1))
            o.put("raw", c.getString(2))
            arr.put(o)
        }
        c.close()
        return arr.toString()
    }

    /** 跨类型分页取全部消息（id 倒序），供「全部」浏览页使用。 */
    fun getAll(limit: Int, offset: Int): String {
        val c = db.rawQuery(
            "SELECT id, ts, raw FROM capture_msg ORDER BY id DESC LIMIT ? OFFSET ?",
            arrayOf(limit.toString(), offset.toString())
        )
        val arr = JSONArray()
        while (c.moveToNext()) {
            val o = JSONObject()
            o.put("id", c.getLong(0))
            o.put("ts", c.getLong(1))
            o.put("raw", c.getString(2))
            arr.put(o)
        }
        c.close()
        return arr.toString()
    }

    /** 全文搜索（raw LIKE），用于「搜索」页。 */
    fun search(q: String, limit: Int): String {
        val c = db.rawQuery(
            "SELECT id, ts, raw FROM capture_msg WHERE raw LIKE ? ORDER BY id DESC LIMIT ?",
            arrayOf("%$q%", limit.toString())
        )
        val arr = JSONArray()
        while (c.moveToNext()) {
            val o = JSONObject()
            o.put("id", c.getLong(0))
            o.put("ts", c.getLong(1))
            o.put("raw", c.getString(2))
            arr.put(o)
        }
        c.close()
        return arr.toString()
    }

    @Synchronized
    fun clearAll() {
        db.execSQL("DELETE FROM capture_msg")
    }

    /**
     * 【2026-12-01】删掉 id ≤ maxId 的原始报文（返回删除条数）。
     * 网页侧会先把这段报文搬进本机库（__localIngest）再调这里，所以缓存里
     * 只留最近一小段「页面还要实时看的新消息」，历史全集都在本机库。
     * 🔴 绝不能在这里顺手做「保留最近 N 条」：调用方已经把「哪些搬完了」算好，
     *    多删一条就是永久丢数据（本机库没写进去的那条没了）。
     */
    @Synchronized
    fun dropBefore(maxId: Long): Int {
        if (maxId <= 0) return 0
        return try {
            db.execSQL("DELETE FROM capture_msg WHERE id <= ?", arrayOf(maxId.toString()))
            db.rawQuery("SELECT changes()", null).use { c ->
                if (c.moveToFirst()) c.getInt(0) else 0
            }
        } catch (e: Exception) {
            AppLog.err("清理抓取缓存失败：${e.message}")
            0
        }
    }

    /** 取出全部 raw（用于「重新上传到网页端」时重放）。 */
    fun allRaw(): List<String> {
        val list = ArrayList<String>()
        val c = db.rawQuery("SELECT raw FROM capture_msg ORDER BY id ASC", null)
        while (c.moveToNext()) list.add(c.getString(0))
        c.close()
        return list
    }

    companion object {
        /**
         * 抓取缓存上限（行）。
         * 【2026-12-01】原来 30 万行 —— 一条战报 raw 几 KB，手机上能吃掉几百 MB。
         * 现在网页侧 cache-drain.js 会持续把老报文搬进本机库并调 dropMessagesBefore 删掉，
         * 缓存里只留最近 8000 条；这里留 10 万是「搬运跟不上」时的安全垫。
         * 🔴 不要再往大改：超限是按 id 删最老的，删掉的如果还没入本机库就是永久丢失。
         */
        const val MAX_ROWS = 100_000
    }

    /** 导出全部消息为 JSON 数组字符串（每条是完整消息对象）。 */
    fun exportAll(): String {
        val arr = JSONArray()
        val c = db.rawQuery("SELECT raw FROM capture_msg ORDER BY id ASC", null)
        while (c.moveToNext()) {
            try { arr.put(JSONObject(c.getString(0))) } catch (_: Exception) { }
        }
        c.close()
        return arr.toString()
    }
}
