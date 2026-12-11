/* automation.js — 逻辑编辑器后端（2026-11-21 重做）
 *
 * 只做三件事，全部是主库全局表：
 *   1) API Key：给自动化客户端签发 / 查看 / 吊销；key 只存 sha256，明文只在创建时返回一次。
 *   2) 日志：自动化客户端上报的日志，按用户隔离，只留最近 N 条。
 *   3) 底层文档：站长上传的默认文档 + 每个用户自己的定制版本（仅本人可见），可导出。
 *
 * 鉴权：
 *   - 网页调用走 features.requireAuth（登录 token）
 *   - 自动化客户端调用走 Authorization: Bearer ak_xxxx（本模块 verifyKey）
 *   - 同一个 ak_ Key 也可以直接当全站 Bearer 用（features.requireAuth 会回调 verifyKey），
 *     这样客户端既能取本站数据，也能往本站上传数据。
 */
const express = require('express');
const crypto = require('crypto');
const DB = require('./db');
const { q } = DB;

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const wrap = fn => (req, res, next) => Promise.resolve()
  .then(() => fn(req, res, next)).catch(e => res.status(500).json({ error: e.message }));

const KEY_PREFIX = 'ak_';
const MAX_KEYS = 8;              // 每人最多 8 个 key
const MAX_LOG_LEN = 4000;        // 单条日志上限
const MAX_LOGS = 500;            // 每人保留最近 500 条
const MAX_DOC_LEN = 200 * 1024;  // 底层文档 200KB

/* 逻辑编辑器只对「执世」等级开放（3 执世·专属 / 5 执世·站长签发）。
   2026-11-26：tier 4 由「执世·测试」改为「掌幕·测试」，不再算执世，逻辑编辑器不开放。
   站长本人也放行：底层默认文档要他上传。 */
const OPEN_LEVEL = 3;
// 执世级档位：3 执世·专属 / 5 执世·站长签发（tier 4 已降为掌幕·测试，不含逻辑编辑器）
const ELITE_LEVELS = new Set([3, 5]);
function effectiveLevel(user) {
  if (!user) return 0;
  // 【第二阶段测试 2026-11-28】与 features.tierOf 同口径：
  // 非站长签发（5/6）一律按「掌幕·订阅」tier 2 处理（执世专属 3 也不开放逻辑编辑器）
  const lv0 = Number(user.member_level) || 0;
  const norm = lv0 === 1 ? 0 : lv0;
  if (norm !== 5 && norm !== 6) return 2;
  const at = String(user.member_expire_at || '').trim();
  if (!norm || (at && at <= now())) return 0;
  return norm;
}
function canUse(user) {
  if (!user) return false;
  if (String(user.platform_role || '') === '站长') return true;
  return ELITE_LEVELS.has(effectiveLevel(user));
}

let tablesReady = false;
function ensureTables() {
  if (tablesReady) return;
  q.run(`CREATE TABLE IF NOT EXISTS automation_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT,
    key_hash TEXT NOT NULL,
    key_prefix TEXT,
    created_at TEXT,
    last_used_at TEXT,
    revoked INTEGER NOT NULL DEFAULT 0
  )`);
  q.run('CREATE INDEX IF NOT EXISTS ix_ak_user ON automation_keys(user_id, revoked)');
  q.run(`CREATE TABLE IF NOT EXISTS automation_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    key_id INTEGER,
    level TEXT DEFAULT 'info',
    source TEXT DEFAULT 'client',
    message TEXT,
    created_at TEXT
  )`);
  q.run('CREATE INDEX IF NOT EXISTS ix_alog_user ON automation_logs(user_id, id)');
  q.run(`CREATE TABLE IF NOT EXISTS automation_base_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    user_id INTEGER NOT NULL DEFAULT 0,
    title TEXT,
    content TEXT,
    updated_at TEXT,
    updated_by INTEGER
  )`);
  q.run('CREATE UNIQUE INDEX IF NOT EXISTS ix_abdoc ON automation_base_docs(scope, user_id)');
  tablesReady = true;
}

function hashKey(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

/** 校验 ak_ Key；返回 { user, key } 或 null。走主库（key 一定是全局表）。 */
function verifyKey(raw) {
  const k = String(raw || '').trim();
  if (!k || k.indexOf(KEY_PREFIX) !== 0) return null;
  try { ensureTables(); } catch (e) { return null; }
  const row = q.get('SELECT * FROM automation_keys WHERE key_hash = ? AND revoked = 0', hashKey(k));
  if (!row) return null;
  const user = q.get('SELECT * FROM users WHERE id = ?', row.user_id);
  if (!user || user.status === 'disabled') return null;
  // last_used_at 一分钟内不重复写，免得自动化高频调用把库写爆
  const t = String(row.last_used_at || '');
  if (!t || (Date.now() - new Date(t.replace(' ', 'T') + 'Z').getTime()) > 60000) {
    q.run('UPDATE automation_keys SET last_used_at = ? WHERE id = ?', now(), row.id);
  }
  return { user, key: row };
}

function pruneLogs(userId) {
  const total = q.get('SELECT COUNT(*) AS n FROM automation_logs WHERE user_id = ?', userId);
  if (!total || total.n <= MAX_LOGS) return;
  q.run(`DELETE FROM automation_logs WHERE user_id = ? AND id NOT IN (
           SELECT id FROM automation_logs WHERE user_id = ? ORDER BY id DESC LIMIT ?)`,
    userId, userId, MAX_LOGS);
}

function makeRouter(requireAuth) {
  const router = express.Router();

  // 所有网页侧接口都要：登录 + 等级门禁
  const gate = (req, res, next) => {
    if (!canUse(req.user)) {
      return res.status(403).json({ error: '逻辑编辑器不公开开放，仅「执世 · 站长签发」会员可用', code: 'TIER_LOCKED' });
    }
    next();
  };
  const userOnly = [requireAuth, gate];

  // 自动化客户端侧：API Key 鉴权
  const keyAuth = (req, res, next) => {
    const h = String(req.headers.authorization || '');
    const raw = h.startsWith('Bearer ') ? h.slice(7).trim()
      : String(req.query.apiKey || req.body && req.body.apiKey || '').trim();
    const hit = verifyKey(raw);
    if (!hit) return res.status(401).json({ error: 'API Key 无效或已吊销' });
    req.user = hit.user;
    req.apiKey = hit.key;
    next();
  };

  /* ---------------- 门禁状态 ---------------- */
  router.get('/status', requireAuth, wrap((req, res) => {
    ensureTables();
    res.json({
      allowed: canUse(req.user),
      level: effectiveLevel(req.user),
      needLevel: OPEN_LEVEL,
      isSiteAdmin: String(req.user.platform_role || '') === '站长'
    });
  }));

  /* ---------------- API Key ---------------- */
  router.get('/keys', ...userOnly, wrap((req, res) => {
    ensureTables();
    const rows = q.all('SELECT id,name,key_prefix,created_at,last_used_at,revoked FROM automation_keys WHERE user_id = ? ORDER BY id DESC', req.user.id);
    res.json({ keys: rows || [], limit: MAX_KEYS });
  }));

  router.post('/keys', ...userOnly, wrap((req, res) => {
    ensureTables();
    const cnt = q.get('SELECT COUNT(*) AS n FROM automation_keys WHERE user_id = ? AND revoked = 0', req.user.id);
    if (cnt && cnt.n >= MAX_KEYS) {
      return res.status(400).json({ error: `最多同时保留 ${MAX_KEYS} 个可用 Key，请先吊销不用的` });
    }
    const name = String((req.body || {}).name || '').trim().slice(0, 40) || ('自动化客户端 ' + (cnt ? cnt.n + 1 : 1));
    const raw = KEY_PREFIX + crypto.randomBytes(24).toString('hex');
    q.run('INSERT INTO automation_keys (user_id,name,key_hash,key_prefix,created_at,revoked) VALUES (?,?,?,?,?,0)',
      req.user.id, name, hashKey(raw), raw.slice(0, 10), now());
    const id = q.lastInsertRowid();
    // 明文只在这里返回一次，之后只能看前缀
    res.json({ ok: true, id, name, key: raw });
  }));

  router.delete('/keys/:id', ...userOnly, wrap((req, res) => {
    ensureTables();
    const id = Number(req.params.id) || 0;
    const row = q.get('SELECT * FROM automation_keys WHERE id = ? AND user_id = ?', id, req.user.id);
    if (!row) return res.status(404).json({ error: 'Key 不存在' });
    q.run('UPDATE automation_keys SET revoked = 1 WHERE id = ?', id);
    res.json({ ok: true });
  }));

  /* ---------------- 日志窗口 ---------------- */
  router.get('/logs', ...userOnly, wrap((req, res) => {
    ensureTables();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const rows = q.all('SELECT id,level,source,message,created_at FROM automation_logs WHERE user_id = ? ORDER BY id DESC LIMIT ?', req.user.id, limit);
    res.json({ logs: rows || [], keep: MAX_LOGS });
  }));

  router.post('/logs', ...userOnly, wrap((req, res) => {
    ensureTables();
    const msg = String((req.body || {}).message || '').trim().slice(0, MAX_LOG_LEN);
    if (!msg) return res.status(400).json({ error: '日志内容不能为空' });
    const lv = ['info', 'ok', 'warn', 'error'].includes((req.body || {}).level) ? req.body.level : 'info';
    q.run('INSERT INTO automation_logs (user_id,key_id,level,source,message,created_at) VALUES (?,?,?,?,?,?)',
      req.user.id, null, lv, 'web', msg, now());
    pruneLogs(req.user.id);
    res.json({ ok: true });
  }));

  router.post('/logs/clear', ...userOnly, wrap((req, res) => {
    ensureTables();
    q.run('DELETE FROM automation_logs WHERE user_id = ?', req.user.id);
    res.json({ ok: true });
  }));

  /* ---------------- 底层文档 ---------------- */
  function readDoc(scope, userId) {
    ensureTables();
    return q.get('SELECT * FROM automation_base_docs WHERE scope = ? AND user_id = ?', scope, userId);
  }
  function effectiveDoc(user) {
    const mine = readDoc('user', user.id);
    if (mine) return { source: 'user', doc: mine };
    const def = readDoc('default', 0);
    return { source: def ? 'default' : 'empty', doc: def || null };
  }

  router.get('/base', ...userOnly, wrap((req, res) => {
    const eff = effectiveDoc(req.user);
    res.json({
      source: eff.source,
      title: (eff.doc && eff.doc.title) || '',
      content: (eff.doc && eff.doc.content) || '',
      updatedAt: (eff.doc && eff.doc.updated_at) || '',
      hasDefault: !!readDoc('default', 0),
      isSiteAdmin: String(req.user.platform_role || '') === '站长'
    });
  }));

  router.put('/base', ...userOnly, wrap((req, res) => {
    ensureTables();
    const body = req.body || {};
    const content = String(body.content === undefined ? '' : body.content);
    if (content.length > MAX_DOC_LEN) return res.status(400).json({ error: '文档太大（上限 200KB）' });
    const title = String(body.title || '我的底层文档').trim().slice(0, 60);
    const exist = readDoc('user', req.user.id);
    if (exist) {
      q.run('UPDATE automation_base_docs SET title = ?, content = ?, updated_at = ?, updated_by = ? WHERE id = ?',
        title, content, now(), req.user.id, exist.id);
    } else {
      q.run('INSERT INTO automation_base_docs (scope,user_id,title,content,updated_at,updated_by) VALUES (?,?,?,?,?,?)',
        'user', req.user.id, title, content, now(), req.user.id);
    }
    res.json({ ok: true, source: 'user', title, content, updatedAt: now() });
  }));

  // 放弃个人定制，重新跟随站长默认
  router.delete('/base', ...userOnly, wrap((req, res) => {
    ensureTables();
    q.run("DELETE FROM automation_base_docs WHERE scope = 'user' AND user_id = ?", req.user.id);
    res.json({ ok: true });
  }));

  // 只有站长能改「默认底层文档」
  router.put('/base/default', ...userOnly, wrap((req, res) => {
    if (String(req.user.platform_role || '') !== '站长') return res.status(403).json({ error: '只有站长能修改默认底层文档' });
    ensureTables();
    const body = req.body || {};
    const content = String(body.content === undefined ? '' : body.content);
    if (content.length > MAX_DOC_LEN) return res.status(400).json({ error: '文档太大（上限 200KB）' });
    const title = String(body.title || '站长默认底层文档').trim().slice(0, 60);
    const exist = readDoc('default', 0);
    if (exist) {
      q.run('UPDATE automation_base_docs SET title = ?, content = ?, updated_at = ?, updated_by = ? WHERE id = ?',
        title, content, now(), req.user.id, exist.id);
    } else {
      q.run('INSERT INTO automation_base_docs (scope,user_id,title,content,updated_at,updated_by) VALUES (?,?,?,?,?,?)',
        'default', 0, title, content, now(), req.user.id);
    }
    res.json({ ok: true, title, updatedAt: now() });
  }));

  /* ---------------- 自动化客户端接口（Key 鉴权） ---------------- */
  const ext = express.Router();

  ext.post('/ping', keyAuth, wrap((req, res) => {
    res.json({
      ok: true,
      user: { id: req.user.id, username: req.user.username, nickname: req.user.nickname, gameName: req.user.game_name, gameId: req.user.game_id },
      key: { id: req.apiKey.id, name: req.apiKey.name },
      serverTime: now()
    });
  }));

  ext.post('/logs', keyAuth, wrap((req, res) => {
    ensureTables();
    const body = req.body || {};
    const list = Array.isArray(body.logs) ? body.logs : [body];
    let n = 0;
    for (const item of list.slice(0, 50)) {
      const msg = String((item && (item.message || item.msg || item.text)) || '').trim().slice(0, MAX_LOG_LEN);
      if (!msg) continue;
      const lv = ['info', 'ok', 'warn', 'error'].includes(item.level) ? item.level : 'info';
      q.run('INSERT INTO automation_logs (user_id,key_id,level,source,message,created_at) VALUES (?,?,?,?,?,?)',
        req.user.id, req.apiKey.id, lv, String(item.source || 'client').slice(0, 30), msg, now());
      n += 1;
    }
    if (n) pruneLogs(req.user.id);
    res.json({ ok: true, accepted: n });
  }));

  ext.get('/base', keyAuth, wrap((req, res) => {
    const eff = effectiveDoc(req.user);
    res.json({
      source: eff.source,
      title: (eff.doc && eff.doc.title) || '',
      content: (eff.doc && eff.doc.content) || '',
      updatedAt: (eff.doc && eff.doc.updated_at) || ''
    });
  }));

  return { router, ext, verifyKey, canUse };
}

module.exports = { makeRouter, verifyKey, canUse, ensureTables };
