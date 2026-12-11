// qrlogin.js — 扫码登录（网页/PC 显示二维码，安卓端扫码确认）
//
// 流程：
//   1) 网页/PC 调 POST /qr/create → 拿到 sessionId + scanUrl（二维码内容）
//   2) 网页/PC 轮询 GET /qr/status?sid=xxx → pending / ok(token) / expired
//   3) 安卓端（已登录）扫到二维码里的 scanUrl，调 POST /qr/confirm {sid, token:安卓自己的登录token}
//   4) 服务端校验安卓 token 有效 → 生成一枚新的 Web token 绑定到 session
//   5) 网页轮询拿到 token → 写入 localStorage 完成登录
//
// 安全：
//   - 会话只在内存，后端重启即全部失效（一次性短时凭据，不落库）
//   - 5 分钟过期；一次性（确认后或取到 token 后立即作废）
//   - confirm 必须用一枚有效登录 token（= 安卓端已登录），不能匿名确认
//   - sessionId 是 32 字节随机，不可枚举
'use strict';
const express = require('express');
const crypto = require('crypto');
const DB = require('./db');
const features = require('./features');
const { q } = DB;

const router = express.Router();
const TTL = 5 * 60 * 1000;
const sessions = new Map();   // sid → { at, status, token, userId }

function gc() {
  const now = Date.now();
  for (const [k, v] of sessions) if (now - v.at > TTL) sessions.delete(k);
}
function cleanTokenFromHeader(req) {
  const h = String(req.headers.authorization || '');
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : '';
}

// 生成二维码内容：指向本站点的一个扫码入口页，安卓扫后解析 sid 调 confirm
function scanUrlOf(req, sid) {
  const host = String(req.headers.host || '');
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https');
  return proto + '://' + host + '/scan.html?sid=' + encodeURIComponent(sid);
}

// 1) 创建登录会话（公开，无需登录）
router.post('/create', (req, res) => {
  gc();
  const sid = crypto.randomBytes(32).toString('hex');
  sessions.set(sid, { at: Date.now(), status: 'pending', token: '', userId: 0 });
  res.json({ ok: true, sid, url: scanUrlOf(req, sid), expiresIn: TTL / 1000 });
});

// 2) 轮询状态（公开；只有 pending/expired，成功时返回 token）
router.get('/status', (req, res) => {
  gc();
  const sid = String(req.query.sid || '').slice(0, 128);
  const s = sessions.get(sid);
  if (!s) return res.json({ ok: true, status: 'expired' });
  if (Date.now() - s.at > TTL) { sessions.delete(sid); return res.json({ ok: true, status: 'expired' }); }
  if (s.status === 'ok') {
    // 一次性：取到 token 后立刻作废，防止 reused
    const token = s.token;
    const userId = s.userId;
    sessions.delete(sid);
    return res.json({ ok: true, status: 'ok', token, userId });
  }
  return res.json({ ok: true, status: 'pending' });
});

// 3) 安卓扫码确认（必须带有效登录 token）
router.post('/confirm', (req, res) => {
  gc();
  const body = req.body || {};
  const sid = String(body.sid || '').slice(0, 128);
  const s = sessions.get(sid);
  if (!s) return res.status(404).json({ ok: false, error: '二维码已失效，请刷新后重试' });
  if (Date.now() - s.at > TTL) { sessions.delete(sid); return res.status(410).json({ ok: false, error: '二维码已过期' }); }
  if (s.status === 'ok') return res.json({ ok: true, already: true });

  // 校验确认方的 token（安卓端已登录）
  const token = cleanTokenFromHeader(req) || String(body.token || '').trim();
  if (!token) return res.status(401).json({ ok: false, error: '需要已登录的安卓客户端扫码确认' });
  const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const row = q.get(
    `SELECT u.* FROM auth_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token = ? AND t.expires_at > ?`, [token, stamp]);
  if (!row) return res.status(401).json({ ok: false, error: '登录凭证无效或已过期' });

  // 生成一枚新的 Web token 给扫码方（网页/PC），与安卓当前 token 独立
  const webToken = crypto.randomBytes(32).toString('hex');
  const exp = new Date(Date.now() + 30 * 864e5).toISOString().replace('T', ' ').slice(0, 19);
  q.run('INSERT INTO auth_tokens (token,user_id,expires_at,created_at) VALUES (?,?,?,?)',
    [webToken, row.id, exp, new Date().toISOString().replace('T', ' ').slice(0, 19)]);
  s.status = 'ok';
  s.token = webToken;
  s.userId = row.id;
  res.json({ ok: true, nickname: row.nickname || row.game_name || row.username });
});

module.exports = { router };
