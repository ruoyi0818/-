// visit.js — 访问统计
// 设计取舍：这是 SPA，整站只有一个 index.html，如果按 HTTP 请求计数，
// 一次页面切换会产生十几条 API 调用，"访问量"会变成接口调用量，没有意义。
// 所以统计口径是**前端页面级埋点**：每打开一个页面记一条，30 秒内同人同页只算一次。
//
// 对外接口：
//   POST /api/platform/visit/hit   公开（登录页也要统计），前端埋点调用
//   GET  /api/platform/admin/visit/*  站长专用，挂在 requireAuth + requireSiteAdmin 之后
const express = require('express');
const crypto = require('crypto');
const db = require('./db');

const q = db.q;
const router = express.Router();
const adminRouter = express.Router();

const KEEP_DAYS = 180;        // 保留天数
const MAX_ROWS = 300000;      // 行数硬上限，超出按时间淘汰
const DEDUP_SECONDS = 30;     // 同人同页去重窗口

function nowSec() { return Math.floor(Date.now() / 1000); }
function pad(n) { return String(n).padStart(2, '0'); }
function dayOf(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }

// 后台接口沿用 admin.js 的做法：绕开全局 camelCase 转换，字段原样返回给前端
function sendJson(res, payload) {
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(payload));
}
function wrap(fn) {
  return async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (err) { res.status(500).json({ error: (err && err.message) || '统计服务异常' }); }
  };
}

// 反向代理后取真实来源：Cloudflare 隧道会写 CF-Connecting-IP
function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || '';
}

function deviceOf(ua) {
  const s = String(ua || '').toLowerCase();
  if (/ipad|tablet|playbook|silk/.test(s)) return 'tablet';
  if (/mobile|android|iphone|ipod|windows phone/.test(s)) return 'mobile';
  return 'pc';
}

// 访客指纹：IP + UA 摘要。不存明文 UA 哈希以外的东西，够用来算 UV
function visitorOf(ip, ua) {
  return crypto.createHash('sha1').update(ip + '|' + ua).digest('hex').slice(0, 16);
}

// 定期清理：每 50 次埋点触发一次检查，避免每次都全表扫描
let hitCounter = 0;
function housekeeping() {
  hitCounter++;
  if (hitCounter % 50 !== 0) return;
  try {
    const cutoff = nowSec() - KEEP_DAYS * 86400;
    q.run('DELETE FROM visit_log WHERE ts < ?', cutoff);
    const total = Number((q.get('SELECT COUNT(*) AS c FROM visit_log') || {}).c || 0);
    if (total > MAX_ROWS) {
      const drop = total - MAX_ROWS;
      q.run(`DELETE FROM visit_log WHERE id IN (SELECT id FROM visit_log ORDER BY ts ASC LIMIT ?)`, drop);
      console.log('[visit] 超出上限，淘汰最旧', drop, '条');
    }
  } catch (err) {
    console.warn('[visit] 清理失败:', err.message);
  }
}

/* ============================== 埋点入口 ============================== */
router.post('/visit/hit', wrap((req, res) => {
  const body = req.body || {};
  const page = String(body.page || '').slice(0, 40);
  if (!/^[A-Za-z0-9:_-]{1,40}$/.test(page)) return res.json({ ok: false, error: '页面标识不合法' });

  const ua = String(req.headers['user-agent'] || '').slice(0, 300);
  const ip = clientIp(req);
  const visitor = visitorOf(ip, ua);
  const ts = nowSec();

  // 去重：同一个人 30 秒内重复进同一个页面（刷新、来回切）只记一次
  const dup = q.get('SELECT id FROM visit_log WHERE visitor = ? AND page = ? AND ts > ? LIMIT 1',
    visitor, page, ts - DEDUP_SECONDS);
  if (dup) return res.json({ ok: true, deduped: true });

  const d = new Date();
  q.run(`INSERT INTO visit_log (ts, day, hour, page, path, referer, ip, ua, device, visitor, user_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ts, dayOf(d), d.getHours(),
    page,
    String(body.path || '').slice(0, 200),
    String(req.headers.referer || body.referer || '').slice(0, 200),
    ip.slice(0, 60), ua, deviceOf(ua), visitor,
    req.user && req.user.id ? req.user.id : null);

  housekeeping();
  res.json({ ok: true });
}));

/* ============================== 统计查询 ============================== */
function rangeStart(days) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  return Math.floor(d.getTime() / 1000);
}
function todayStr() { return dayOf(new Date()); }

function pvuv(fromTs) {
  const pv = Number((q.get('SELECT COUNT(*) AS c FROM visit_log WHERE ts >= ?', fromTs) || {}).c || 0);
  const uv = Number((q.get('SELECT COUNT(DISTINCT visitor) AS c FROM visit_log WHERE ts >= ?', fromTs) || {}).c || 0);
  return { pv, uv };
}

adminRouter.get('/summary', wrap((req, res) => {
  const days = Math.min(90, Math.max(1, Math.floor(Number(req.query.days) || 14)));
  const now = nowSec();
  const today = todayStr();

  const todayStart = rangeStart(1);
  const yesterdayStart = rangeStart(2);
  const y = new Date(); y.setDate(y.getDate() - 1);
  const yStr = dayOf(y);

  const todayPV = Number((q.get('SELECT COUNT(*) AS c FROM visit_log WHERE day = ?', today) || {}).c || 0);
  const todayUV = Number((q.get('SELECT COUNT(DISTINCT visitor) AS c FROM visit_log WHERE day = ?', today) || {}).c || 0);
  const yPV = Number((q.get('SELECT COUNT(*) AS c FROM visit_log WHERE day = ?', yStr) || {}).c || 0);
  const yUV = Number((q.get('SELECT COUNT(DISTINCT visitor) AS c FROM visit_log WHERE day = ?', yStr) || {}).c || 0);

  const d7 = pvuv(rangeStart(7));
  const d30 = pvuv(rangeStart(30));
  const total = Number((q.get('SELECT COUNT(*) AS c FROM visit_log') || {}).c || 0);
  const online = Number((q.get('SELECT COUNT(DISTINCT visitor) AS c FROM visit_log WHERE ts >= ?', now - 300) || {}).c || 0);

  // 按天趋势：先把空白天补 0，前端画图不会断档
  const seriesMap = {};
  q.all(`SELECT day, COUNT(*) AS pv, COUNT(DISTINCT visitor) AS uv
         FROM visit_log WHERE ts >= ? GROUP BY day ORDER BY day`, rangeStart(days))
    .forEach(r => { seriesMap[r.day] = { pv: Number(r.pv) || 0, uv: Number(r.uv) || 0 }; });
  const series = [];
  for (let i = days - 1; i >= 0; i--) {
    const dt = new Date(); dt.setHours(0, 0, 0, 0); dt.setDate(dt.getDate() - i);
    const key = dayOf(dt);
    series.push({ day: key, pv: (seriesMap[key] || {}).pv || 0, uv: (seriesMap[key] || {}).uv || 0 });
  }

  const pages = q.all(`SELECT page, COUNT(*) AS pv, COUNT(DISTINCT visitor) AS uv
                       FROM visit_log WHERE ts >= ? GROUP BY page ORDER BY pv DESC LIMIT 20`,
    rangeStart(days)).map(r => ({ page: r.page, pv: Number(r.pv) || 0, uv: Number(r.uv) || 0 }));

  const hours = new Array(24).fill(0);
  q.all(`SELECT hour, COUNT(*) AS c FROM visit_log WHERE day = ? GROUP BY hour`, today)
    .forEach(r => { const h = Number(r.hour); if (h >= 0 && h < 24) hours[h] = Number(r.c) || 0; });

  const devices = { pc: 0, mobile: 0, tablet: 0 };
  q.all(`SELECT device, COUNT(*) AS c FROM visit_log WHERE ts >= ? GROUP BY device`, rangeStart(days))
    .forEach(r => { devices[r.device] = Number(r.c) || 0; });

  const referers = q.all(`SELECT referer, COUNT(*) AS c FROM visit_log
                          WHERE ts >= ? AND referer IS NOT NULL AND referer <> ''
                          GROUP BY referer ORDER BY c DESC LIMIT 10`, rangeStart(days))
    .map(r => ({ referer: r.referer, hits: Number(r.c) || 0 }));

  sendJson(res, {
    generatedAt: new Date().toISOString(),
    range: { days, from: rangeStart(days), to: now },
    today: { pv: todayPV, uv: todayUV, date: today },
    yesterday: { pv: yPV, uv: yUV, date: yStr },
    last7: d7, last30: d30, total, online,
    series, pages, hours, devices, referers,
    retentionDays: KEEP_DAYS
  });
}));

adminRouter.get('/recent', wrap((req, res) => {
  const limit = Math.min(200, Math.max(1, Math.floor(Number(req.query.limit) || 50)));
  const rows = q.all(`SELECT id, hit_time, page, device, ip, referer, substr(ua,1,120) AS ua
                      FROM visit_log ORDER BY ts DESC LIMIT ?`, limit);
  sendJson(res, rows);
}));

module.exports = { router, adminRouter };
