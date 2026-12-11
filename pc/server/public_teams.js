/* ============================== 公开队伍查询（免登录 + 快照缓存） ==============================
 * 需求：所有端的「队伍查询」无需登录/入盟，凭同盟号(public_id)即可查该盟抓到的敌方队伍。
 *  - 免登录：只用同盟号定位同盟库，不读 req.user。
 *  - 只能查敌方不能查本盟：side 固定 'enemy'（queryPlayerTeams 内部按数据获取账号的
 *    我方同盟名+成员名单比对，过滤掉 g.our 的队伍）。
 *  - 不做实时查询（对服务端压力大）：查询走内存快照；只有点「拉取」按钮才真正查库刷新。
 *  - 快照按同盟号隔离，落盘到 data/public_teams_cache.json 防重启丢失。
 *  - 防刷：全局 guard.middleware 已在 server.js 挂载；这里额外对 pull 按 code+IP 限频。
 *
 * 挂载：server.js 里 app.use('/api/platform', publicTeams.router)（在 features.router 之前即可，
 * 路径 /public/teams/* 不与现有路由冲突）。
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const DB = require('./db');

const router = express.Router();
const q = DB.q;

const CACHE_FILE = path.join(DB.DATA_DIR || path.join(__dirname, 'data'), 'public_teams_cache.json');
const PULL_MIN_INTERVAL_MS = Number(process.env.CRM_PUBLIC_TEAMS_PULL_INTERVAL) || 60000; // 同 code 拉取最小间隔
const SNAPSHOT_MAX_PLAYERS = Number(process.env.CRM_PUBLIC_TEAMS_MAX) || 500;             // 快照最多保留玩家数
const SNAPSHOT_TTL_MS = Number(process.env.CRM_PUBLIC_TEAMS_TTL) || 12 * 3600 * 1000;      // 快照有效期 12h

function wrap(fn) {
  return async (req, res, next) => {
    try { await fn(req, res, next); } catch (err) { res.status(500).json({ error: err.message }); }
  };
}

/* ---------------- 快照缓存（内存 + 落盘） ---------------- */
let cache = Object.create(null); // code -> { allianceId, allianceName, updatedAt, players:[...], totalTeams }

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
      if (raw && typeof raw === 'object') cache = raw;
      console.log('[public-teams] 已载入快照缓存：' + Object.keys(cache).length + ' 个同盟');
    }
  } catch (e) { console.error('[public-teams] 载入缓存失败:', e.message); }
}
let saveTimer = null;
function saveCacheSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const dir = path.dirname(CACHE_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = CACHE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cache));
      fs.renameSync(tmp, CACHE_FILE);
    } catch (e) { console.error('[public-teams] 保存缓存失败:', e.message); }
  }, 1500);
  if (saveTimer.unref) saveTimer.unref();
}
loadCache();

/* ---------------- 同盟号 -> 同盟 ---------------- */
/* 同盟号格式：区号-四位字母（X6795-LTSC / S26758-CBNR / 7006-SCVB）。
   老格式 STZB-XXXXXX 只在过渡期还认，库里已经按新规则重排过了。 */
const NEW_CODE_RE = /^[0-9A-Z]{1,8}-[A-Z]{4}$/;
const OLD_CODE_RE = /^STZB-[0-9A-Z]{4,10}$/;
function findAllianceByCode(codeRaw) {
  let code = '';
  try { code = require('./account_system').normalizeCode(codeRaw); } catch (e) { code = String(codeRaw || '').trim().toUpperCase(); }
  if (!code || (!NEW_CODE_RE.test(code) && !OLD_CODE_RE.test(code))) return null;
  return q.get('SELECT id, name, public_id FROM alliances WHERE UPPER(public_id) = ?', [code]) || null;
}

/* ---------------- 登录态：没给同盟号就用自己绑定的同盟 ----------------
 * 需求（2026-11-24）：已登录且已绑定/加入同盟的账号，「队伍查询」不该再手输同盟号。
 * 只有未登录（或没绑盟）的访客才需要输入同盟号。
 * 优先级：显式 code（分享链接/查别盟） > 登录账号所属同盟 > 报错提示。
 */
function bearerToken(req) {
  const h = String((req && req.headers && req.headers.authorization) || '');
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  if (h.startsWith('bearer ')) return h.slice(7).trim();
  const qv = String(((req && req.query) || {}).token || '').trim();
  return qv || '';
}
function currentUser(req) {
  const token = bearerToken(req);
  if (!token) return null;
  try {
    const F = require('./features');            // 懒加载，避开 features ↔ public_teams 循环依赖
    const u = F.userFromToken(token);
    if (!u || u.status === 'disabled' || u.status === 'deleted') return null;
    return u;
  } catch (e) { return null; }
}
// 合并进主库的同盟：数据实际写在 root 库里，查库要用 root 的 aid
function dataAidOf(allianceId) {
  try {
    const r = q.get('SELECT id, data_root_id FROM alliances WHERE id = ?', [Number(allianceId) || 0]);
    const root = r && Number(r.data_root_id);
    return root || Number(allianceId) || 0;
  } catch (e) { return Number(allianceId) || 0; }
}
/* 解析出本次查询的目标同盟：
 *   { code, alliance, aid, via: 'code'|'self' } 或 { error, status } */
function resolveTarget(req) {
  const rawCode = String(((req.body || {}).code) || ((req.query || {}).code) || '').trim();
  if (rawCode) {
    const a = findAllianceByCode(rawCode);
    if (!a) return { error: '没有找到该同盟号对应的同盟', status: 404 };
    return { code: String(a.public_id || '').toUpperCase(), alliance: a, aid: dataAidOf(a.id), via: 'code' };
  }
  const u = currentUser(req);
  if (!u) return { error: '请先登录，或输入同盟号再查询', status: 401 };
  const aid = Number(u.alliance_id) || Number(u.legion_id) || 0;
  if (!aid) return { error: '当前账号还没有绑定同盟：请先绑定同盟，或直接输入同盟号查询', status: 400 };
  const a = q.get('SELECT id, name, public_id FROM alliances WHERE id = ?', [aid]);
  if (!a) return { error: '当前账号绑定的同盟不存在，请重新绑定或输入同盟号', status: 400 };
  if (!a.public_id) return { error: '该同盟还没有同盟号，请到「同盟管理」生成，或直接输入要查的同盟号', status: 400 };
  return { code: String(a.public_id).toUpperCase(), alliance: a, aid: dataAidOf(a.id), via: 'self' };
}

/* ---------------- 拉取：真正查库并刷新快照 ---------------- */
const pullLocks = new Map(); // code -> last pull ts（服务端限频）

function buildSnapshot(aid, allianceName, code) {
  // 关键：用 allianceCtx 切到该同盟库；side 固定 enemy，只取敌方队伍。
  return DB.allianceCtx.run({ aid }, () => {
    const res = DB.queryPlayerTeams({
      side: 'enemy',
      allianceId: aid,
      page: 0,
      size: SNAPSHOT_MAX_PLAYERS
    });
    // 保留 mapTeams 的完整结构（heros/teamKey/side/battleTime/...），前端可复用同一套卡片渲染。
    const players = (res.content || []).map(g => ({
      roleName: String(g.role_name || '').trim(),
      roleId: String(g.role_id || ''),
      roleKey: String(g.role_key || ''),
      allianceName: String(g.alliance_name || ''),
      teamCount: Number(g.teamCount) || 0,
      levelMax: Number(g.levelMax) || 0,
      updateTime: String(g.update_time || ''),
      lastBattle: String(g.lastBattle || ''),
      our: false, // 快照固定只含敌方
      teams: g.teams || []
    }));
    return {
      allianceId: aid,
      allianceName: String(allianceName || ''),
      publicId: code,
      updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
      players,
      playerCount: players.length,
      totalTeams: players.reduce((s, p) => s + p.teamCount, 0)
    };
  });
}

// GET 公开查询：只读快照，不查库
router.get('/public/teams', wrap((req, res) => {
  const t = resolveTarget(req);
  if (t.error) return res.status(t.status || 400).json({ error: t.error });
  const a = t.alliance;
  const snap = cache[t.code] || cache[a.public_id];
  if (!snap) {
    return res.json({
      ok: true, publicId: t.code, allianceName: a.name, viaSelf: t.via === 'self',
      empty: true, players: [], playerCount: 0, totalTeams: 0, updatedAt: null,
      tip: '暂无快照，点「拉取最新」从该同盟库获取敌方队伍'
    });
  }
  const stale = Date.now() - new Date(String(snap.updatedAt).replace(' ', 'T') + 'Z').getTime() > SNAPSHOT_TTL_MS;
  res.json(Object.assign({ ok: true }, snap, { stale: !!stale, viaSelf: t.via === 'self' }));
}));

// POST 拉取：真正查库刷新快照（按 code 限频）
router.post('/public/teams/pull', wrap((req, res) => {
  const t = resolveTarget(req);
  if (t.error) return res.status(t.status || 400).json({ error: t.error });
  const a = t.alliance;
  const key = t.code;
  const last = pullLocks.get(key) || 0;
  const now = Date.now();
  if (now - last < PULL_MIN_INTERVAL_MS) {
    const waitSec = Math.ceil((PULL_MIN_INTERVAL_MS - (now - last)) / 1000);
    return res.status(429).json({ error: '拉取太频繁，请 ' + waitSec + ' 秒后再试', retryAfter: waitSec });
  }
  pullLocks.set(key, now);
  if (pullLocks.size > 500) {
    // 简单淘汰：清掉过期的
    for (const [k, v] of pullLocks) if (now - v > PULL_MIN_INTERVAL_MS * 2) pullLocks.delete(k);
  }
  const snap = buildSnapshot(t.aid, a.name, key);
  cache[key] = snap;
  saveCacheSoon();
  console.log('[public-teams] 拉取刷新 ' + key + (t.via === 'self' ? '(本人同盟)' : '') + ' -> ' + snap.playerCount + ' 玩家 / ' + snap.totalTeams + ' 队伍');
  res.json({ ok: true, players: snap.playerCount, totalTeams: snap.totalTeams, updatedAt: snap.updatedAt, publicId: key, allianceName: a.name });
}));

// 查看某同盟快照是否已缓存（可选，便于前端显示状态）
router.get('/public/teams/status', wrap((req, res) => {
  const t = resolveTarget(req);
  if (t.error) return res.status(t.status || 400).json({ error: t.error });
  const a = t.alliance;
  const key = t.code;
  const snap = cache[key];
  res.json({
    ok: true, publicId: key, allianceName: a.name, viaSelf: t.via === 'self',
    cached: !!snap,
    updatedAt: snap ? snap.updatedAt : null,
    canPull: (Date.now() - (pullLocks.get(key) || 0)) >= PULL_MIN_INTERVAL_MS
  });
}));

module.exports = { router, findAllianceByCode };
