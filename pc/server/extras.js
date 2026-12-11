// extras.js — 抽卡记录 / 兑换码 / 悬浮窗展示项（2026-11-05）
// 全部为「主库全局表」：这些表不在 db.js 的 ALLIANCE_TABLES 里，routeConn 自动落主库。
const express = require('express');
const crypto = require('crypto');
const DB = require('./db');
const bec = require('./battle_extra_codec');
const features = require('./features');
const { q } = DB;

const router = express.Router();
const requireAuth = features.requireAuth;
const requireSiteAdmin = features.requireSiteAdmin;

function wrap(fn) {
  return async (req, res, next) => {
    try { await fn(req, res, next); } catch (err) { res.status(500).json({ error: err.message }); }
  };
}
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function n2(v) { return Number(v) || 0; }
function safe(fn, dft) { try { return fn(); } catch (e) { return dft; } }

/* ============================== 建表 ============================== */
function init() {
  q.run(`CREATE TABLE IF NOT EXISTS gacha_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    client_key TEXT
  )`);
  q.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_gacha_client ON gacha_records(user_id, client_key)');
  q.run('CREATE INDEX IF NOT EXISTS idx_gacha_user_seq ON gacha_records(user_id, seq)');

  // 直连站长 / 兑换码订阅台账：与 pay_orders（网关/手动收款）互补，正式收费后对账用
  q.run(`CREATE TABLE IF NOT EXISTS direct_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no TEXT UNIQUE NOT NULL,
    user_id INTEGER,
    user_name TEXT,
    tier INTEGER NOT NULL DEFAULT 1,
    days INTEGER NOT NULL DEFAULT 30,
    amount REAL NOT NULL DEFAULT 0,
    channel TEXT NOT NULL DEFAULT 'direct',
    code_id INTEGER,
    code TEXT,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'issued',
    created_by TEXT,
    created_at TEXT,
    paid_at TEXT
  )`);
  q.run('CREATE INDEX IF NOT EXISTS ix_direct_order_user ON direct_orders(user_id, status)');

  q.run(`CREATE TABLE IF NOT EXISTS redeem_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE NOT NULL,
    level INTEGER NOT NULL DEFAULT 1,
    days INTEGER NOT NULL DEFAULT 30,
    reward TEXT NOT NULL DEFAULT '',
    note TEXT,
    max_uses INTEGER NOT NULL DEFAULT 1,
    used_count INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    expires_at TEXT,
    created_by TEXT,
    created_at TEXT
  )`);
  q.run(`CREATE TABLE IF NOT EXISTS redeem_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code_id INTEGER NOT NULL,
    code TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT,
    reward TEXT,
    level INTEGER,
    days INTEGER,
    before_level INTEGER,
    after_level INTEGER,
    created_at TEXT
  )`);
  q.run('CREATE UNIQUE INDEX IF NOT EXISTS idx_redeem_once ON redeem_records(code_id, user_id)');
  q.run('CREATE INDEX IF NOT EXISTS idx_redeem_user ON redeem_records(user_id, id)');
  console.log('[extras] 抽卡记录 / 兑换码表就绪');
}

/* ============================== 抽卡记录（#84，免费版可用）==============================
 * 三档：miss 没出（白） / small 小保底（黄） / big 大保底（红）。
 * 每次点击追加一格，格子内写记录时间；本地与云端都存（前端 localStorage 镜像）。
 */
const GACHA_KINDS = { miss: '没出', small: '小保底', big: '大保底' };

function gachaRows(userId) {
  return q.all('SELECT id, seq, kind, created_at FROM gacha_records WHERE user_id = ? ORDER BY seq ASC, id ASC', [userId]);
}
router.get('/gacha/records', requireAuth, wrap((req, res) => {
  const rows = gachaRows(n2(req.user.id)).map(r => ({
    id: n2(r.id), seq: n2(r.seq), kind: r.kind,
    kindLabel: GACHA_KINDS[r.kind] || r.kind, createdAt: r.created_at
  }));
  const counts = { miss: 0, small: 0, big: 0 };
  rows.forEach(r => { if (counts[r.kind] != null) counts[r.kind]++; });
  res.json({ records: rows, counts, total: rows.length });
}));
router.post('/gacha/records', requireAuth, wrap((req, res) => {
  const body = req.body || {};
  const kind = String(body.kind || '').trim();
  if (!GACHA_KINDS[kind]) return res.status(400).json({ error: '记录类型只能是 没出 / 小保底 / 大保底' });
  const uid = n2(req.user.id);
  const clientKey = String(body.clientKey || '').trim().slice(0, 80);
  // 幂等：本地重试带同一个 clientKey 时不重复插格
  if (clientKey) {
    const hit = q.get('SELECT id, seq, kind, created_at FROM gacha_records WHERE user_id = ? AND client_key = ?', [uid, clientKey]);
    if (hit) return res.json({ record: { id: n2(hit.id), seq: n2(hit.seq), kind: hit.kind, createdAt: hit.created_at }, duplicate: true });
  }
  const mx = q.get('SELECT MAX(seq) AS s FROM gacha_records WHERE user_id = ?', [uid]);
  const seq = n2(mx && mx.s) + 1;
  const at = stamp();
  q.run('INSERT INTO gacha_records (user_id, seq, kind, created_at, client_key) VALUES (?,?,?,?,?)',
    [uid, seq, kind, at, clientKey || null]);
  const row = q.get('SELECT id, seq, kind, created_at FROM gacha_records WHERE user_id = ? AND seq = ? ORDER BY id DESC LIMIT 1', [uid, seq]);
  res.json({ record: { id: n2(row && row.id), seq, kind, kindLabel: GACHA_KINDS[kind], createdAt: at } });
}));
router.delete('/gacha/records', requireAuth, wrap((req, res) => {
  q.run('DELETE FROM gacha_records WHERE user_id = ?', [n2(req.user.id)]);
  res.json({ ok: true });
}));

/* ============================== 兑换码（#87）==============================
 * 站长先录入「奖励内容 / 会员等级 / 天数 / 可用次数」，点生成后才由系统随机出码。
 * 用户输入兑换码 → 立即获得奖励（会员等级+天数，并记录奖励文本），一人一码只能兑一次。
 */
function genCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混淆的 0/O/1/I
  const bytes = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += alphabet[bytes[i] % alphabet.length];
  return 'STZB-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8, 12);
}
function codeRow(r) {
  const max = n2(r.max_uses);
  const used = n2(r.used_count);
  const expired = !!(r.expires_at && String(r.expires_at) < stamp());
  let status = 'active', statusLabel = '未使用';
  if (n2(r.enabled) !== 1) { status = 'disabled'; statusLabel = '已停用'; }
  else if (expired) { status = 'expired'; statusLabel = '已过期'; }
  else if (used >= max) { status = 'used'; statusLabel = '已用完'; }
  else if (used > 0) { status = 'partial'; statusLabel = '使用中'; }
  return {
    id: n2(r.id), code: r.code, level: n2(r.level), days: n2(r.days),
    reward: r.reward || '', note: r.note || '', maxUses: max,
    usedCount: used, remaining: Math.max(0, max - used),
    enabled: n2(r.enabled) === 1, usedUp: used >= max,
    status, statusLabel, expired,
    expiresAt: r.expires_at || '', createdBy: r.created_by || '', createdAt: r.created_at || '',
    codeType: r.code_type || 'personal', codeTypeLabel: r.code_type === 'alliance' ? '同盟集体订阅' : '个人订阅',
    allianceId: Number(r.alliance_id) || 0, batchNo: r.batch_no || '', orderNo: r.order_no || ''
  };
}
function logAudit(action, req, detail) {
  try {
    q.run(`INSERT INTO audit_log (user_id, username, action, target_type, target_name, detail, ip, alliance_id, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
      [n2(req.user && req.user.id), (req.user && req.user.username) || '', action, 'redeem', '兑换码', detail,
        '', (req.user && req.user.alliance_id) || null, stamp()]);
  } catch (e) { /* 审计失败不影响业务 */ }
}

router.get('/admin/redeem-codes', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const codes = q.all('SELECT * FROM redeem_codes ORDER BY id DESC LIMIT 300').map(codeRow);
  const records = q.all('SELECT * FROM redeem_records ORDER BY id DESC LIMIT 200').map(r => ({
    id: n2(r.id), code: r.code, userName: r.user_name || '', reward: r.reward || '',
    level: n2(r.level), days: n2(r.days), beforeLevel: n2(r.before_level),
    afterLevel: n2(r.after_level), createdAt: r.created_at || ''
  }));
  res.json({ codes, records, tiers: features.SITE_TIERS });
}));
router.post('/admin/redeem-codes', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const b = req.body || {};
  const level = n2(b.level);
  if (![0, 2, 3, 4, 5, 6].includes(level)) return res.status(400).json({ error: '会员等级只能是 0 / 2 / 3 / 4 / 5 / 6' });
  const days = Math.max(0, Math.min(3650, n2(b.days)));
  const reward = String(b.reward || '').trim().slice(0, 500);
  if (!reward) return res.status(400).json({ error: '请填写奖励内容' });
  const maxUses = Math.max(1, Math.min(10000, n2(b.maxUses) || 1));
  const expiresAt = String(b.expiresAt || '').trim().slice(0, 30);
  // v0.9.x：兑换码类型标记（个人订阅 / 同盟集体订阅），便于对账区分
  const codeType = ['personal', 'alliance'].includes(String(b.codeType)) ? String(b.codeType) : 'personal';
  const allianceId = codeType === 'alliance' ? (Number(b.allianceId) || 0) : 0;
  if (codeType === 'alliance' && !allianceId) return res.status(400).json({ error: '同盟集体订阅码需指定同盟' });

  // 自定义兑换码：允许中文 / 字母 / 数字 / - _ ，不填则随机生成
  const custom = String(b.code || '').trim();
  let code = '', row = null;
  if (custom) {
    if (custom.length < 2 || custom.length > 40) return res.status(400).json({ error: '自定义兑换码长度需在 2–40 个字符之间' });
    if (!/^[\u4e00-\u9fa5A-Za-z0-9_-]+$/.test(custom))
      return res.status(400).json({ error: '兑换码只能包含中文、字母、数字、下划线和短横线' });
    const dupCode = q.get('SELECT id FROM redeem_codes WHERE code = ? COLLATE NOCASE', [custom]);
    if (dupCode) return res.status(400).json({ error: '这个兑换码已经存在了，换一个吧' });
    code = custom;
  } else {
    for (let i = 0; i < 8; i++) {
      code = genCode();
      if (!q.get('SELECT id FROM redeem_codes WHERE code = ?', [code])) break;
      code = '';
    }
    if (!code) return res.status(500).json({ error: '兑换码生成失败，请重试' });
  }
  q.run(`INSERT INTO redeem_codes (code, level, days, reward, note, max_uses, used_count, enabled, expires_at, created_by, created_at, code_type, alliance_id)
         VALUES (?,?,?,?,?,?,0,1,?,?,?,?,?)`,
    [code, level, days, reward, String(b.note || '').trim().slice(0, 300), maxUses,
      expiresAt || null, (req.user && (req.user.nickname || req.user.username)) || '站长', stamp(), codeType, allianceId]);
  row = q.get('SELECT * FROM redeem_codes WHERE code = ?', [code]);
  logAudit('redeem_code_create', req, `生成兑换码 ${code}：等级 ${level} / ${days} 天 / 奖励「${reward}」/ ${maxUses} 次`);
  res.json({ ok: true, code: codeRow(row) });
}));
router.put('/admin/redeem-codes/:id', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const id = n2(req.params.id);
  const row = q.get('SELECT * FROM redeem_codes WHERE id = ?', [id]);
  if (!row) return res.status(404).json({ error: '兑换码不存在' });
  const b = req.body || {};
  if (b.enabled !== undefined) {
    q.run('UPDATE redeem_codes SET enabled = ? WHERE id = ?', [b.enabled ? 1 : 0, id]);
    logAudit('redeem_code_toggle', req, `${row.code} ${b.enabled ? '启用' : '停用'}`);
  }
  // 可用次数可随时调整（下限不能小于已用次数，否则会变成负数剩余）
  if (b.maxUses !== undefined) {
    const used = n2(row.used_count);
    const maxUses = Math.max(used, Math.min(10000, n2(b.maxUses) || 1));
    q.run('UPDATE redeem_codes SET max_uses = ? WHERE id = ?', [maxUses, id]);
    logAudit('redeem_code_maxuses', req, `${row.code} 可用次数 ${row.max_uses}→${maxUses}`);
  }
  if (b.days !== undefined) q.run('UPDATE redeem_codes SET days = ? WHERE id = ?', [Math.max(0, Math.min(3650, n2(b.days))), id]);
  if (b.reward !== undefined) q.run('UPDATE redeem_codes SET reward = ? WHERE id = ?', [String(b.reward).trim().slice(0, 500), id]);
  if (b.note !== undefined) q.run('UPDATE redeem_codes SET note = ? WHERE id = ?', [String(b.note).trim().slice(0, 300), id]);
  if (b.expiresAt !== undefined) q.run('UPDATE redeem_codes SET expires_at = ? WHERE id = ?', [String(b.expiresAt || '').trim().slice(0, 30) || null, id]);
  res.json({ ok: true, code: codeRow(q.get('SELECT * FROM redeem_codes WHERE id = ?', [id])) });
}));
router.delete('/admin/redeem-codes/:id', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const id = n2(req.params.id);
  const row = q.get('SELECT * FROM redeem_codes WHERE id = ?', [id]);
  if (!row) return res.status(404).json({ error: '兑换码不存在' });
  q.run('DELETE FROM redeem_codes WHERE id = ?', [id]);
  logAudit('redeem_code_delete', req, `删除兑换码 ${row.code}`);
  res.json({ ok: true });
}));

router.get('/redeem/my', requireAuth, wrap((req, res) => {
  const rows = q.all('SELECT * FROM redeem_records WHERE user_id = ? ORDER BY id DESC LIMIT 50', [n2(req.user.id)]);
  res.json({ records: rows.map(r => ({
    code: r.code, reward: r.reward || '', level: n2(r.level), days: n2(r.days),
    afterLevel: n2(r.after_level), createdAt: r.created_at || ''
  })) });
}));
router.post('/redeem/exchange', requireAuth, wrap((req, res) => {
  const code = String((req.body || {}).code || '').trim();
  if (!code) return res.status(400).json({ error: '请输入兑换码' });
  // 大小写不敏感（自定义码可能是中文+字母混排），中文不受影响
  const row = q.get('SELECT * FROM redeem_codes WHERE code = ? COLLATE NOCASE', [code]);
  if (!row) return res.status(404).json({ error: '兑换码不存在，请检查后重试' });
  if (n2(row.enabled) !== 1) return res.status(400).json({ error: '该兑换码已被停用' });
  if (row.expires_at && String(row.expires_at) < stamp()) return res.status(400).json({ error: '该兑换码已过期' });
  if (String(row.code_type || 'personal') === 'alliance' && Number(row.alliance_id) > 0 &&
      Number(row.alliance_id) !== Number(req.user.alliance_id || 0))
    return res.status(403).json({ error: '该兑换码仅限指定同盟成员使用', code: 'ALLIANCE_CODE_ONLY' });
  if (n2(row.used_count) >= n2(row.max_uses)) return res.status(400).json({ error: '该兑换码已被兑完' });
  const uid = n2(req.user.id);
  const dup = q.get('SELECT id FROM redeem_records WHERE code_id = ? AND user_id = ?', [n2(row.id), uid]);
  if (dup) return res.status(400).json({ error: '你已经兑换过这个兑换码了' });

  const user = q.get('SELECT * FROM users WHERE id = ?', [uid]) || req.user;
  const before = features.tierOf(user);
  // 六档模型里数值大小 ≠ 权限高低（tier6 掌幕 < tier5 执世，tier4 测试 < tier3 专属），
  // 不能再用 Math.max 判谁高，否则兑换掌幕码会把执世降成掌幕。
  const gift = n2(row.level);
  const boosting = features.tierRank(gift) >= features.tierRank(before);
  const after = boosting ? gift : before;
  const days = n2(row.days);
  // 码等级不如当前等级时，只记一次兑换记录，不动等级也不动有效期
  // （否则用掌幕码兑换会把还有效的执世永久号改成 30 天）。
  let expireAt = user.member_expire_at || null;
  if (boosting) {
    if (days > 0) {
      const curExpire = String(user.member_expire_at || '').trim();
      const base = (curExpire && curExpire > now()) ? curExpire : now();
      expireAt = features.addDaysText(base, days);
    } else {
      const def = features.tierDays(gift);
      expireAt = def ? features.addDaysText(now(), def) : null; // 天数留空 = 按档位默认，永久档就是 null
    }
  }
  q.run('UPDATE users SET member_level = ?, member_expire_at = ? WHERE id = ?', [after, expireAt, uid]);
  q.run('UPDATE redeem_codes SET used_count = used_count + 1 WHERE id = ?', [n2(row.id)]);
  q.run(`INSERT INTO redeem_records (code_id, code, user_id, user_name, reward, level, days, before_level, after_level, created_at, code_type, alliance_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [n2(row.id), code, uid, user.nickname || user.game_name || user.username || '',
      row.reward || '', n2(row.level), days, before, after, stamp(),
      String(row.code_type || 'personal'), Number(row.alliance_id) || 0]);
  safe(() => q.run(`INSERT INTO user_notifications (user_id, kind, title, body, payload, created_at)
        VALUES (?,?,?,?,?,?)`,
    [uid, 'level', '兑换成功', `已获得奖励：${row.reward || '会员权益'}`,
      JSON.stringify({ code, level: after, days }), stamp()]), null);
  logAudit('redeem_exchange', req, `兑换 ${code}：等级 ${before}→${after}，${days} 天，奖励「${row.reward}」`);
  res.json({
    ok: true, reward: row.reward || '', level: after, days,
    levelLabel: features.tierLabel(after), expireAt,
    memberDaysLeft: days, message: `兑换成功：${row.reward || '会员权益'}`
  });
}));

/* ============================== 悬浮窗展示项（#85）==============================
 * 每一项都挂在同一个功能权限矩阵下（FEATURE_TREE 的 overlay 分组），
 * 并附加「网站内同名功能」的原有权限作为二次约束 —— 站长改矩阵，浮窗同步生效。
 * 数据源：同盟会员及以上 = 本地 + 云端；个人会员 / 免费版 = 仅本地。
 */
const OVERLAY_ITEMS = [
  { id: 'teamFloating', label: '队伍查询悬浮版', feature: 'overlay', opt: 'teamFloating', legacy: ['teamQuery', 'receive'] },
  { id: 'battleMonitor', label: '战场监控（不显示本盟）', feature: 'overlay', opt: 'battleMonitor', legacy: ['monitor', 'use'] },
  { id: 'commandOrders', label: '指挥命令（强制开启）', feature: 'overlay', opt: 'commandOrders', legacy: ['command', 'receive'], forced: true },
  { id: 'coordPanel', label: '坐标面板披露（坐标/武勋/队伍）', feature: 'overlay', opt: 'coordPanel' },
  { id: 'roadReport', label: '铺路上报', feature: 'overlay', opt: 'roadReport', legacy: ['road', 'use'] },
  { id: 'sandbox', label: '战场沙盘（仅管理）', feature: 'overlay', opt: 'sandbox', legacy: ['sandbox', 'use'], adminOnly: true },
  { id: 'exchange', label: '当前同盟交换比', feature: 'overlay', opt: 'exchange', legacy: ['analysis', 'use'] },
];
const OVERLAY_RANGES = [
  { id: 'hour', label: '一小时', hours: 1 },
  { id: 'day', label: '一天', hours: 24 },
  { id: 'week', label: '一星期', hours: 168 },
  { id: 'season', label: '一赛季', hours: 0 },
];
function isManager(user) {
  if (!user) return false;
  if (user.platform_role === '站长' || user.platform_role === '同盟管理') return true;
  const w = features.RANK_WEIGHT[String(user.alliance_rank || '').trim()] || 0;
  return w >= 56; // 指挥及以上
}
function overlayPerms(user) {
  const tier = features.tierOf(user);
  const items = OVERLAY_ITEMS.map(it => {
    let allowed = features.featureAllowed(tier, it.feature, it.opt);
    if (allowed && it.legacy) allowed = features.featureAllowed(tier, it.legacy[0], it.legacy[1]);
    if (it.adminOnly && !isManager(user)) allowed = false;
    if (it.forced) allowed = true; // 指挥命令强制开启，不受等级限制
    return {
      id: it.id, label: it.label, allowed, forced: !!it.forced,
      adminOnly: !!it.adminOnly, feature: it.feature, opt: it.opt
    };
  });
  const aid = n2(user.alliance_id);
  const allianceName = aid ? safe(() => DB.allianceUnionName(aid), '') : '';
  return {
    tier, levelLabel: features.tierLabel(tier), isManager: isManager(user),
    dataSource: features.isCoreTier(tier) ? 'local+cloud' : 'local',
    allianceName: allianceName || '',
    items, ranges: OVERLAY_RANGES.map(r => ({ id: r.id, label: r.label }))
  };
}
router.get('/overlay/config', requireAuth, wrap((req, res) => {
  res.json(overlayPerms(req.user));
}));

/* 云端聚合数据：只有 dataSource 含 cloud 才真正下发业务数据。 */
function rangeStart(range) {
  const found = OVERLAY_RANGES.find(r => r.id === range) || OVERLAY_RANGES[1];
  if (found.id === 'season') {
    const r = safe(() => q.get("SELECT value FROM site_settings WHERE key = 'seasonStart'"), null);
    const v = String((r && r.value) || '').replace(/"/g, '').trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v + ' 00:00:00';
    const m = safe(() => q.get('SELECT MIN(time_str) AS t FROM battle_report_other'), null);
    return (m && m.t) ? String(m.t).slice(0, 10) + ' 00:00:00' : '0000-01-01 00:00:00';
  }
  const d = new Date(Date.now() - found.hours * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function exchangeStats(range, union) {
  const from = rangeStart(range);
  const rows = safe(() => q.all(`SELECT * FROM battle_report_other
      WHERE IFNULL(is_ai,0) = 0 AND IFNULL(is_city,0) = 0
        AND attack_union_name <> '' AND defend_union_name <> ''
        AND time_str >= ?`, [from]), []);
  let battles = 0, win = 0, lose = 0, ourLost = 0, enemyLost = 0;
  for (const r of rows) {
    if (!union) continue;
    if (r.attack_union_name !== union && r.defend_union_name !== union) continue;
    if (r.attack_union_name === r.defend_union_name) continue;
    const ourSide = DB.ourSideOf(r, union);
    if (!ourSide) continue;
    const outcome = DB.outcomeOf(Number(r.result), ourSide);
    if (!outcome) continue;
    battles++;
    if (outcome === 'win') win++; else if (outcome === 'lose') lose++;
    ourLost += DB.sideLossOf(r, ourSide);
    enemyLost += DB.sideLossOf(r, ourSide === 'attack' ? 'defend' : 'attack');
  }
  return {
    range, from, battles, win, lose,
    winRate: battles ? Math.round(win / battles * 1000) / 10 : 0,
    exchange: ourLost > 0 ? Math.round(enemyLost / ourLost * 100) / 100 : (enemyLost > 0 ? null : 0),
    ourLost, enemyLost
  };
}
router.get('/overlay/data', requireAuth, wrap((req, res) => {
  const perms = overlayPerms(req.user);
  const range = String(req.query.range || 'day');
  const payload = {
    source: perms.dataSource, tier: perms.tier,
    allianceName: perms.allianceName, isManager: perms.isManager,
    generatedAt: stamp(), range,
    items: perms.items,
    exchange: null, road: [], coord: [], sandbox: null, team: [], monitor: []
  };
  if (perms.dataSource !== 'local+cloud') return res.json(payload);
  // 交换比：胜率 + 兵力，按所选时间范围
  if (perms.items.find(i => i.id === 'exchange' && i.allowed)) {
    payload.exchange = exchangeStats(range, perms.allianceName);
  }
  // 铺路上报（同盟库）
  payload.road = safe(() => q.all('SELECT member_name, grids, from_place, to_place, created_at FROM road_reports ORDER BY id DESC LIMIT 5'), [])
    .map(r => ({ name: r.member_name || '', grids: n2(r.grids), from: r.from_place || '', to: r.to_place || '', at: r.created_at || '' }));
  // 沙盘（仅管理）：只给摘要数字，不下发全量地块
  if (perms.isManager) {
    const t = safe(() => q.get('SELECT COUNT(*) AS n FROM sandbox_tiles'), null);
    const a = safe(() => q.get('SELECT COUNT(*) AS n FROM sandbox_allies'), null);
    payload.sandbox = { tiles: n2(t && t.n), allies: n2(a && a.n) };
  }
  // 坐标面板披露：只给 坐标 / 武勋 / 队伍 三类字段。
  // 【2026-11-29 恢复共享展示】战报按账号分库后披露读不到别人的了（用户实测），
  // 现在读主库投影表 overlay_recent_battles —— 所有数据端入库的战报都会投一份
  // 精简行进来，覆盖所有抓取者（含敌方战报；这个功能本来就是用来看敌方的）。
  payload.coord = safe(() => q.all(`SELECT battle_extra, attack_name, defend_name, time_str FROM overlay_recent_battles
      WHERE battle_extra IS NOT NULL AND battle_extra <> '' ORDER BY id DESC LIMIT 5`), [])
    .map(r => {
      let wid = '', merit = '';
      try {
        // 战报附加字段已代号化（H[...]），decode 同时兼容历史明文 JSON
        const e = bec.decode(r.battle_extra) || {};
        wid = String(e.wid || '');
        const parts = [e.attackMerit, e.defendMerit].filter(v => v !== undefined && v !== null && v !== '');
        if (parts.length) merit = parts.join(' / ');
      } catch (err) { /* 老战报没有 extra */ }
      const n = Number(wid);
      const coord = Number.isFinite(n) && n > 0 ? `${Math.floor(n / 10000)},${n % 10000}` : wid;
      return { coord, merit, team: r.attack_name || r.defend_name || '', at: r.time_str || '' };
    });
  // 队伍查询悬浮版：最近队伍摘要（主库投影表，全量抓取者）
  payload.team = safe(() => q.all('SELECT role_name, team_key, level_max FROM overlay_recent_teams ORDER BY id DESC LIMIT 3'), [])
    .map(r => ({ name: r.role_name || '', team: r.team_key || '', level: n2(r.level_max) }));
  // 战场监控（不显示本盟）：盟外最近交战（主库投影表，全量抓取者）
  payload.monitor = safe(() => q.all(`SELECT attack_name, attack_union_name, defend_name, defend_union_name, result, time_str
      FROM overlay_recent_battles WHERE IFNULL(is_ai,0)=0 ORDER BY id DESC LIMIT 24`), [])
    .filter(r => perms.allianceName
      ? (r.attack_union_name !== perms.allianceName && r.defend_union_name !== perms.allianceName)
      : true)
    .slice(0, 5)
    .map(r => ({ attack: r.attack_name || '', defend: r.defend_name || '',
      union: r.attack_union_name || r.defend_union_name || '', at: r.time_str || '' }));
  res.json(payload);
}));

/* ===== 直连订阅台账（站长补录 / 查询 / 删除） ===== */
router.get('/admin/direct-orders', requireAuth, requireSiteAdmin, wrap((req, res) => {
  res.json({ ok: true, orders: q.all('SELECT * FROM direct_orders ORDER BY id DESC LIMIT 300') });
}));
router.post('/admin/direct-orders', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const b = req.body || {};
  const no = String(b.orderNo || '').trim() || ('DR-' + Date.now().toString(36).toUpperCase());
  q.run(`INSERT INTO direct_orders (order_no,user_id,user_name,tier,days,amount,channel,code_id,code,note,status,created_by,created_at,paid_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [no, Number(b.userId) || null, String(b.userName || '').slice(0, 60),
      Math.max(0, Math.min(5, Number(b.tier) || 1)), Math.max(0, Math.min(3650, Number(b.days) || 30)),
      Number(b.amount) || 0, String(b.channel || 'direct').slice(0, 20), Number(b.codeId) || null,
      String(b.code || '').slice(0, 80), String(b.note || '').slice(0, 300),
      String(b.status || 'issued').slice(0, 20), req.user.username, now(), b.paidAt || now()]);
  res.json({ ok: true, orderNo: no });
}));
router.delete('/admin/direct-orders/:id', requireAuth, requireSiteAdmin, wrap((req, res) => {
  q.run('DELETE FROM direct_orders WHERE id = ?', [Number(req.params.id)]);
  res.json({ ok: true });
}));

exports.router = router;
exports.init = init;
exports.OVERLAY_ITEMS = OVERLAY_ITEMS;
exports.OVERLAY_RANGES = OVERLAY_RANGES;
