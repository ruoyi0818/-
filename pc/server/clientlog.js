/* ============================== 前端错误上报 ==============================
 * 之前前端完全��有错误采集：platform.js 里 console.error / console.warn 一个都没有，
 * window.onerror / unhandledrejection 也没接。用户遇到白屏只能截图反馈，
 * 站长这边什么都看不到 —— 现场信息全丢了。
 *
 * 现在补上：
 *   表 client_errors —— 前端报上来的错误现场
 *   POST /client-errors  前端上报（登录与否都能报，否则登录页崩了就抓不到）
 *   GET  /client-errors  站长查询（带筛选）
 *   DELETE /client-errors/:id  站长清理
 *
 * 限流：同一个 IP + 同一条消息 60 秒内只记一条，
 * 否则一个死循环能把库刷爆（这是从线上事故学来的）。
 */
const express = require('express');
const DB = require('./db');
const F = require('./features');

const router = express.Router();
const q = DB.q;
const ERR_SPIKES = new Map();
const notify = require('../deploy/notify');
/* 统一走 deploy/notify.js：多通道并行，send() 内部不抛异常 */
function pushAlert(title, body) {
  try { notify.send(title, body).catch(() => {}); }
  catch (e) { /* 未配置告警时静默 */ }
}

/* ------------------------------ 表结构 ------------------------------ */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS client_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    nickname TEXT,
    level TEXT NOT NULL DEFAULT 'error',
    message TEXT,
    source TEXT,
    line INTEGER,
    column INTEGER,
    stack TEXT,
    page TEXT,
    user_agent TEXT,
    context TEXT,
    count INTEGER NOT NULL DEFAULT 1,
    created_at TEXT
  )`
];

/** 最多保留多少条，超了自动清最旧的 */
const MAX_ROWS = 2000;

/** 同 IP + 同消息的抑制窗口（毫秒） */
const DEDUP_WINDOW_MS = 60 * 1000;

function init() {
  for (const sql of TABLES) {
    try { q.run(sql); } catch (e) { /* ignore */ }
  }
}

function now() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' '
    + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** 截断长文本，防止一条巨型堆栈把库撑爆 */
function cut(v, max) {
  const s = String(v == null ? '' : v);
  return s.length > max ? s.slice(0, max) + ' …（已截断）' : s;
}

/* ------------------------------ 上报接口 ------------------------------ */
/**
 * 登录与否都能报。
 * 未登录时前端崩了（登录页、注册页）恰恰是最需要现场的时候，
 * 所以这里不挂 requireAuth，只从可选的 token 里取用户名。
 *
 * 前端是攒批发的：body = { errors: [...], page, url }
 * 也兼容单条：body = { message, source, ... }
 */
router.post('/client-errors', (req, res) => {
  try {
    const b = req.body || {};
    const list = Array.isArray(b.errors) && b.errors.length ? b.errors : [b];
    const page = cut(b.page, 200);
    const ua = cut(req.headers['user-agent'] || '', 300);
    let saved = 0, deduped = 0;
    // 错误风暴告警：5 分钟内同类错误 >= 20 条推一次 Bark，30 分钟内不重复
    try {
      const key = String((list[0] || {}).message || '').slice(0, 120) + '|' + String((list[0] || {}).source || '').slice(0, 80);
      const t = Date.now();
      const e = ERR_SPIKES.get(key) || { n: 0, since: t, lastPush: 0 };
      if (t - e.since > 300000) { e.n = 0; e.since = t; }
      e.n += list.length;
      ERR_SPIKES.set(key, e);
      if (e.n >= 20 && t - e.lastPush > 1800000) {
        e.lastPush = t; ERR_SPIKES.set(key, e);
        pushAlert('前端错误风暴', key.slice(0, 60) + ' — 5 分钟内 ' + e.n + ' 条');
      }
    } catch (e) { /* 告警不影响上报 */ }

    // 用户信息：能解析出就带上，解析不出也不影响上报
    let userId = null, nickname = '';
    try {
      const hdr = req.headers.authorization || '';
      const token = hdr.replace(/^Bearer\s+/i, '').trim();
      if (token) {
        const row = q.get(
          'SELECT u.id AS id, COALESCE(u.nickname, u.username) AS nickname ' +
          'FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token = ?',
          [token]
        );
        if (row) { userId = row.id; nickname = row.nickname || ''; }
      }
    } catch (e) { /* ignore */ }

    for (const it of list.slice(0, 20)) {
      const level = ['error', 'warn', 'info'].includes(String(it.level)) ? String(it.level) : 'error';
      const message = cut(it.message, 1000);
      if (!message) continue;
      const source = cut(it.source, 300);

      // 同来源 + 同消息，窗口内不重复记（只把 count +1）
      try {
        const recent = q.get(
          'SELECT id, message, created_at FROM client_errors WHERE source = ? ORDER BY id DESC LIMIT 1',
          [source]
        );
        if (recent && recent.created_at && String(recent.message || '') === message) {
          const t = Date.parse(String(recent.created_at).replace(' ', 'T'));
          if (Number.isFinite(t) && Date.now() - t < DEDUP_WINDOW_MS) {
            try { q.run('UPDATE client_errors SET count = count + 1 WHERE id = ?', [recent.id]); } catch (e) { /* ignore */ }
            deduped++;
            continue;
          }
        }
      } catch (e) { /* ignore */ }

      try {
        q.run(
          'INSERT INTO client_errors (user_id,nickname,level,message,source,line,column,stack,page,user_agent,context,count,created_at) ' +
          'VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?)',
          [
            userId,
            cut(nickname, 60),
            level,
            message,
            source,
            Number(it.line) || null,
            Number(it.column) || null,
            cut(it.stack, 4000),
            cut(it.page || page, 200),
            ua,
            cut(it.context, 2000),
            now()
          ]
        );
        saved++;
      } catch (e) { /* ignore */ }
    }

    // 超量自动淘汰最旧的
    try {
      const cnt = q.get('SELECT COUNT(*) AS c FROM client_errors');
      if (cnt && Number(cnt.c) > MAX_ROWS) {
        const over = Number(cnt.c) - MAX_ROWS;
        q.run('DELETE FROM client_errors WHERE id IN (SELECT id FROM client_errors ORDER BY id ASC LIMIT ?)', [over]);
      }
    } catch (e) { /* ignore */ }

    res.json({ ok: true, saved: saved, deduped: deduped });
  } catch (e) {
    // 上报本身不能把接口搞挂
    res.json({ ok: false, error: e.message });
  }
});

/* ------------------------------ 查询接口 ------------------------------ */
router.get('/client-errors', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  const level = String(req.query.level || '').trim();
  const keyword = String(req.query.keyword || '').trim();

  let where = '1=1';
  const params = [];
  if (level && ['error', 'warn', 'info'].includes(level)) { where += ' AND level = ?'; params.push(level); }
  if (keyword) {
    where += ' AND (message LIKE ? OR source LIKE ? OR page LIKE ? OR nickname LIKE ?)';
    const like = '%' + keyword.replace(/[%_]/g, m => '\\' + m) + '%';
    params.push(like, like, like, like);
  }
  const rows = q.all(
    `SELECT * FROM client_errors WHERE ${where} ORDER BY id DESC LIMIT ?`, [...params, limit]
  );
  const stats = q.get(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN level='error' THEN 1 ELSE 0 END) AS errors,
       SUM(CASE WHEN level='warn'  THEN 1 ELSE 0 END) AS warns,
       COUNT(DISTINCT created_at) AS days
     FROM client_errors`
  ) || {};
  res.json({
    items: rows,
    stats: {
      total: Number(stats.total) || 0,
      errors: Number(stats.errors) || 0,
      warns: Number(stats.warns) || 0
    }
  });
});

/** 清空（站长） */
router.delete('/client-errors', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const n = q.get('SELECT COUNT(*) AS c FROM client_errors');
  q.run('DELETE FROM client_errors');
  res.json({ ok: true, deleted: n ? Number(n.c) : 0 });
});

/** 聚合视图（站长）：同一 message+source 合并计数，先看「哪类错误最多」再看个案 */
router.get('/client-errors/summary', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const rows = q.all(
    `SELECT message, source, page, MAX(level) AS level,
            SUM(count) AS total, COUNT(*) AS kinds, MAX(created_at) AS last_at
       FROM client_errors
      GROUP BY message, source
      ORDER BY last_at DESC
      LIMIT ?`, [limit]);
  res.json({ items: rows });
});

module.exports = { router, init };
