/* chat.js — 全站聊天大厅（2026-11-26）
 * ==================================================================
 * 与「联合指挥 · 频道」共用同一条 WS 通道（/channel）与 bus 事件机制，
 * 但数据落在**主库**（chat_message），不按同盟隔离 —— 登录即可看、即可说。
 *
 * 规则：
 *   · 只要登录就能发言，纯文字（不支持指令/点位/战报卡片）
 *   · 10 条/分钟（CRM_CHAT_LIMIT 可调），独立令牌桶，不进 guard 全局封禁
 *   · 「@玩家名」会解析成本站账号，被 @ 的人收到 chat.mention 实时推送
 *     （网页 → 桌面通知 + 站内提示；Windows → 系统通知；安卓 → 原生通知）
 *   · @全体仅 tier≥3（执世及以上）可用，避免公共频道被刷屏
 *   · 消息保留 30 天滚动清理；站长或本人 2 分钟内可撤回
 *
 * 通信：客户端在 /channel 连接上发 {type:'chat.subscribe'} 后，
 *       服务端按连接投递 chat.msg / chat.mention / chat.presence。
 */
const express = require('express');
const DB = require('./db');
const bus = require('./bus');
const V1 = require('./v1_core');
const features = require('./features');

const { q } = DB;
const wrap = V1.wrap;
const stamp = V1.stamp;
const cut = V1.cut;

const LIMIT_PER_MIN = Math.max(1, Number(process.env.CRM_CHAT_LIMIT) || 10);
const MAX_LEN = Math.max(50, Number(process.env.CRM_CHAT_MAX_LEN) || 500);
const KEEP_DAYS = Math.max(1, Number(process.env.CRM_CHAT_KEEP_DAYS) || 30);
const MAX_MENTIONS = 10;

/* ============================== 建表 ============================== */
let tableReady = false;
function ensureTables() {
  if (tableReady) return;
  try {
    q.run(`CREATE TABLE IF NOT EXISTS chat_message (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid INTEGER NOT NULL DEFAULT 0,
      name TEXT,
      game_name TEXT,
      content TEXT,
      mentions TEXT NOT NULL DEFAULT '[]',
      created_at TEXT,
      created_sec INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0
    )`);
    q.run('CREATE INDEX IF NOT EXISTS ix_chat_sec ON chat_message(created_sec DESC, id DESC)');
    // @ 收件箱：被 @ 时落一行，离线也能在下次进来时看到「你被 @ 了 N 次」
    q.run(`CREATE TABLE IF NOT EXISTS chat_mention (
      uid INTEGER NOT NULL,
      msg_id INTEGER NOT NULL,
      created_sec INTEGER NOT NULL DEFAULT 0,
      read_at TEXT,
      PRIMARY KEY(uid, msg_id)
    )`);
    q.run('CREATE INDEX IF NOT EXISTS ix_chat_mention_uid ON chat_mention(uid, read_at, created_sec)');
    tableReady = true;
  } catch (e) { /* DB 尚未就绪：下次入口再试 */ }
}

function init() {
  ensureTables();
  startHousekeeping();
  console.log('[chat] 聊天大厅表就绪');
}

/* ============================== 工具 ============================== */
function nowSec() { return Math.floor(Date.now() / 1000); }
function parseJson(s, fb) { try { return JSON.parse(s || '') || fb; } catch (e) { return fb; } }
function displayName(u) {
  if (!u) return '';
  return String(u.game_name || u.nickname || u.username || ('用户' + (u.id || '')));
}
function dto(r, myUid) {
  return {
    id: Number(r.id) || 0,
    uid: Number(r.uid) || 0,
    name: r.name || '',
    gameName: r.game_name || '',
    content: r.content || '',
    mentions: parseJson(r.mentions, []),
    createdAt: r.created_at || '',
    createdSec: Number(r.created_sec) || 0,
    revoked: !!Number(r.revoked),
    mine: Number(r.uid) === Number(myUid)
  };
}
function publish(type, payload) { bus.publish(Object.assign({ type: type }, payload || {})); }

/** 未读 @ 数量（只统计未撤回的消息） */
function unreadMentions(uid) {
  if (!uid) return 0;
  try {
    const r = q.get(`SELECT COUNT(*) AS n FROM chat_mention m
      JOIN chat_message c ON c.id = m.msg_id
      WHERE m.uid = ? AND IFNULL(m.read_at,'') = '' AND IFNULL(c.revoked,0) = 0`, [Number(uid)]);
    return Number(r && r.n) || 0;
  } catch (e) { return 0; }
}

/* ============================== 限流（uid 级令牌桶）============================== */
const buckets = new Map();
function rateCheck(uid) {
  const key = String(uid);
  const t = nowSec();
  let a = buckets.get(key) || [];
  a = a.filter(x => x > t - 60);
  if (a.length >= LIMIT_PER_MIN) {
    buckets.set(key, a);
    return { ok: false, retryAfter: Math.max(1, 60 - (t - a[0])) };
  }
  a.push(t);
  buckets.set(key, a);
  if (buckets.size > 8000) for (const [k, v] of buckets) if (!v.length || v[v.length - 1] < t - 120) buckets.delete(k);
  return { ok: true, left: LIMIT_PER_MIN - a.length };
}

/* ============================== @ 提及解析 ============================== */
/** 从正文里抠出 @名字，再回查 users 表；返回 {uids, names} */
function resolveMentions(content) {
  const out = { uids: [], names: [], mentionAll: false };
  if (!content) return out;
  const raw = [];
  const re = /@([^\s@]{1,20})/g;
  let m;
  while ((m = re.exec(content)) && raw.length < MAX_MENTIONS * 2) raw.push(m[1]);
  if (!raw.length) return out;
  const uniq = [...new Set(raw)];
  if (uniq.includes('全体') || uniq.includes('所有人') || uniq.includes('all')) out.mentionAll = true;
  const tokens = uniq.filter(t => t !== '全体' && t !== '所有人' && t !== 'all');
  if (!tokens.length) return out;
  try {
    const where = tokens.map(() => '(game_name = ? OR nickname = ? OR username = ?)').join(' OR ');
    const args = [];
    tokens.forEach(t => args.push(t, t, t));
    const rows = q.all(`SELECT id, username, nickname, game_name FROM users
      WHERE IFNULL(status,'active') <> 'disabled' AND (${where}) LIMIT ${MAX_MENTIONS * 3}`, args);
    const seen = new Set();
    for (const u of rows) {
      const id = Number(u.id) || 0;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.uids.push(id);
      out.names.push(displayName(u));
      if (out.uids.length >= MAX_MENTIONS) break;
    }
  } catch (e) { /* 老库缺列时忽略，正文照常发送 */ }
  return out;
}

/* ============================== 在线人数 ============================== */
let getOnline = () => ({ count: 0, uids: [] });
function setOnlineProvider(fn) { if (typeof fn === 'function') getOnline = fn; }
function online() {
  try { const r = getOnline() || {}; return { count: Number(r.count) || 0, uids: r.uids || [] }; }
  catch (e) { return { count: 0, uids: [] }; }
}

/* ============================== 定时清理 ============================== */
let presenceAt = 0;
function startHousekeeping() {
  const timer = setInterval(() => {
    try {
      ensureTables();
      const cutoff = nowSec() - KEEP_DAYS * 86400;
      q.run('DELETE FROM chat_message WHERE created_sec < ?', [cutoff]);
      q.run('DELETE FROM chat_mention WHERE created_sec < ?', [cutoff]);
    } catch (e) { /* 忽略 */ }
  }, 3600 * 1000);
  if (timer.unref) timer.unref();
}

/* ============================== 路由 ============================== */
function makeRouter(requireAuth) {
  const r = express.Router();
  r.use(requireAuth);
  r.use((req, res, next) => { ensureTables(); next(); });

  /** 首屏：我是谁、在线人数、限流口径、保留天数 */
  r.get('/bootstrap', wrap((req, res) => {
    const u = req.user || {};
    const on = online();
    res.json({
      ok: true,
      me: { id: Number(u.id) || 0, name: displayName(u), gameName: u.game_name || '',
        tier: Number(features.tierOf(u)) || 0, isAdmin: !!V1.isSiteAdmin(u) },
      online: on.count,
      unread: unreadMentions(Number(u.id) || 0),
      limitPerMin: LIMIT_PER_MIN, maxLen: MAX_LEN, keepDays: KEEP_DAYS
    });
  }));

  /** 历史 / 增量拉取：after=<id> 增量，before=<id> 翻历史，都不传取最近 N 条 */
  function readMessages(req, res) {
    const myUid = Number(req.user && req.user.id) || 0;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 60));
    const after = Number(req.query.after) || 0;
    const before = Number(req.query.before) || 0;
    let rows;
    if (after) {
      rows = q.all('SELECT * FROM chat_message WHERE id > ? AND IFNULL(revoked,0)=0 ORDER BY id ASC LIMIT ?', [after, limit]);
    } else if (before) {
      rows = q.all('SELECT * FROM chat_message WHERE id < ? AND IFNULL(revoked,0)=0 ORDER BY id DESC LIMIT ?', [before, limit]);
      rows.reverse();
    } else {
      rows = q.all('SELECT * FROM chat_message WHERE IFNULL(revoked,0)=0 ORDER BY id DESC LIMIT ?', [limit]);
      rows.reverse();
    }
    const on = online();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true, messages: rows.map(x => dto(x, myUid)),
      online: on.count, hasMore: rows.length >= limit, serverAt: nowSec()
    });
  }
  r.get('/history', wrap(readMessages));
  r.get('/poll', wrap(readMessages));

  /** @ 输入联想：最近说过话的人（含在线） */
  r.get('/members', wrap((req, res) => {
    const limit = Math.min(80, Math.max(1, Number(req.query.limit) || 40));
    let rows = [];
    try {
      rows = q.all(`SELECT uid, name, game_name, MAX(created_sec) AS s FROM chat_message
        WHERE IFNULL(revoked,0)=0 AND uid > 0 GROUP BY uid ORDER BY s DESC LIMIT ?`, [limit]);
    } catch (e) { rows = []; }
    const on = online();
    const onSet = new Set((on.uids || []).map(Number));
    res.json({
      ok: true,
      items: rows.map(x => ({
        uid: Number(x.uid) || 0,
        name: x.game_name || x.name || ('用户' + x.uid),
        online: onSet.has(Number(x.uid))
      }))
    });
  }));

  /** 发言（纯文字） */
  r.post('/send', wrap((req, res) => {
    const u = req.user || {};
    const uid = Number(u.id) || 0;
    if (!uid) return res.status(401).json({ error: '请先登录' });
    const b = req.body || {};
    let content = String(b.content == null ? '' : b.content).replace(/\r\n/g, '\n').trim();
    if (!content) return res.status(400).json({ error: '消息不能为空' });
    content = cut(content, MAX_LEN);
    const men = resolveMentions(content);
    // 权限先判：@全体 被拒不该吃掉发言配额
    if (men.mentionAll) {
      let tier = 0;
      try { tier = Number(features.tierOf(u)) || 0; } catch (e) { tier = 0; }
      if (!features.isEliteTier(tier) && u.platform_role !== '站长') {
        return res.status(403).json({ error: '@全体 需要「执世 · 专属」', needTier: 3, code: 'CHAT_MENTION_ALL_LOCKED' });
      }
    }
    const gate = rateCheck(uid);
    if (!gate.ok) {
      return res.status(429).json({
        error: `发言太快了，每分钟最多 ${LIMIT_PER_MIN} 条`, retryAfter: gate.retryAfter,
        code: 'CHAT_TOO_FAST'
      });
    }
    const name = displayName(u);
    const t = nowSec();
    q.run(`INSERT INTO chat_message (uid,name,game_name,content,mentions,created_at,created_sec,revoked)
      VALUES (?,?,?,?,?,?,?,0)`,
      [uid, name, u.game_name || '', content, JSON.stringify(men.uids), stamp(), t]);
    const newId = Number(DB.lastInsertRowid() || 0);
    const row = newId ? q.get('SELECT * FROM chat_message WHERE id = ?', [newId]) : null;
    const msg = dto(row || { id: newId, uid: uid, name: name, content: content, created_at: stamp(), created_sec: t }, uid);
    msg.mentionAll = !!men.mentionAll;
    msg.mentionNames = men.names;

    // @ 收件箱（不含自己）
    for (const target of men.uids) {
      if (Number(target) === uid) continue;
      try {
        q.run('INSERT OR IGNORE INTO chat_mention (uid,msg_id,created_sec) VALUES (?,?,?)', [Number(target), msg.id, t]);
      } catch (e) { /* 忽略单条失败 */ }
    }
    // @全体 也要写收件箱：否则离线用户 bootstrap.unread 永远是 0，
    // 等他想起来进聊天页时那条 @全体 早被 30 天清理掉，等于从未提醒过。
    // 用一条 INSERT…SELECT 批量落，不逐条 q.run 阻塞事件循环。
    if (men.mentionAll) {
      try {
        q.run(`INSERT OR IGNORE INTO chat_mention (uid,msg_id,created_sec)
          SELECT id, ?, ? FROM users
          WHERE IFNULL(status,'active') <> 'disabled' AND id <> ?`, [msg.id, t, uid]);
      } catch (e) { console.warn('[chat] @全体收件箱写入失败:', e.message); }
    }

    publish('chat.msg', { message: msg });
    if (men.uids.length) {
      publish('chat.mention', { uids: men.uids, message: msg, from: name });
    }
    if (men.mentionAll) publish('chat.all', { message: msg, from: name });

    res.json({ ok: true, message: msg, left: gate.left });
  }));

  /** 撤回：站长随时 / 本人 2 分钟内 */
  r.post('/:id/revoke', wrap((req, res) => {
    const u = req.user || {};
    const uid = Number(u.id) || 0;
    const mid = Number(req.params.id) || 0;
    const row = q.get('SELECT * FROM chat_message WHERE id = ?', [mid]);
    if (!row) return res.status(404).json({ error: '消息不存在' });
    const isAdmin = u.platform_role === '站长';
    const mine = Number(row.uid) === uid;
    if (!isAdmin && !(mine && nowSec() - Number(row.created_sec || 0) <= 120)) {
      return res.status(403).json({ error: '只能撤回自己 2 分钟内的消息' });
    }
    q.run('UPDATE chat_message SET revoked = 1 WHERE id = ?', [mid]);
    try { q.run('DELETE FROM chat_mention WHERE msg_id = ?', [mid]); } catch (e) { /* ignore */ }
    publish('chat.revoke', { id: mid });
    res.json({ ok: true });
  }));

  /** 未读 @ 数量 / 标记已读 */
  r.get('/unread', wrap((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, unread: unreadMentions(Number(req.user && req.user.id) || 0) });
  }));
  r.post('/read', wrap((req, res) => {
    const uid = Number(req.user && req.user.id) || 0;
    if (!uid) return res.json({ ok: true, unread: 0 });
    const upTo = Number((req.body || {}).upTo) || 0;
    try {
      if (upTo) q.run("UPDATE chat_mention SET read_at = ? WHERE uid = ? AND IFNULL(read_at,'') = '' AND msg_id <= ?", [stamp(), uid, upTo]);
      else q.run("UPDATE chat_mention SET read_at = ? WHERE uid = ? AND IFNULL(read_at,'') = ''", [stamp(), uid]);
    } catch (e) { /* ignore */ }
    res.json({ ok: true, unread: unreadMentions(uid) });
  }));

  return r;
}

/* ============================== WS 支持 ============================== */
function handleWsFrame(ws, msg) {
  if (!msg || !msg.type) return false;
  if (msg.type === 'chat.subscribe') {
    ensureTables();
    ws.__chatOn = true;
    const on = online();
    try { ws.send(JSON.stringify({ type: 'chat.subscribed', online: on.count })); } catch (e) { /* ignore */ }
    // 在线人数变化节流广播（避免每次订阅都刷一遍所有连接）
    const t = Date.now();
    if (t - presenceAt > 3000) {
      presenceAt = t;
      publish('chat.presence', { online: on.count });
    }
    return true;
  }
  if (msg.type === 'chat.unsubscribe') { ws.__chatOn = false; return true; }
  if (msg.type === 'chat.ping') {
    try { ws.send(JSON.stringify({ type: 'chat.pong', at: Date.now() })); } catch (e) { /* ignore */ }
    return true;
  }
  return false;
}
function initWs(ws) { ws.__chatOn = true; }

/** bus 事件是否推给这条连接：null = 不是聊天事件 */
function shouldDeliver(ws, evt) {
  if (!evt || !String(evt.type || '').startsWith('chat.')) return null;
  if (!ws.__chatOn) return false;
  if (evt.type === 'chat.mention') {
    const uids = Array.isArray(evt.uids) ? evt.uids.map(Number) : [];
    return uids.indexOf(Number(ws.__userId)) >= 0;
  }
  return true;
}

module.exports = {
  init, makeRouter, handleWsFrame, initWs, shouldDeliver, setOnlineProvider,
  ensureTables, LIMIT_PER_MIN, MAX_LEN, KEEP_DAYS
};
