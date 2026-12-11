/* v1_core.js — v0.9.x / v1.0 共用基础设施
 * ==================================================================
 * 设计目标（2026-11-06）：
 *   1) 权限模型解耦：平台角色（全局只读：普通用户 / 站长）与同盟角色
 *      （成员 / 管理 / 副手，绑定同盟）分开；user_alliance 中间表为多盟预留。
 *      【渐进式重构】users.alliance_id 暂保留为兼容镜像，所有新代码通过
 *      userAllianceRole() / isAllianceMember() 取角色，业务层短期仍约束单盟。
 *      彻底移除 users 里的同盟字段属于下一阶段，需要连同 400+ 处 SQL 一起迁。
 *   2) 同盟入盟审核、审计日志、变动通知、灰度开关、结构化日志、QPS 限流。
 *   3) 所有同盟相关接口都有服务端二次鉴权入口（assertAlliance / assertManager）。
 *
 * 本文件不挂任何路由，只提供 init() + 纯函数，由 server.js 统一初始化，
 * 由 v1_routes.js / command_v2.js 调用。全部表都在主库（不在 ALLIANCE_TABLES），
 * 路由自动落主库，跨盟查询不受 allianceCtx 影响。
 */
const DB = require('./db');
const bus = require('./bus');
const { q } = DB;

const PLATFORM_ROLE = { USER: '普通用户', ADMIN: '站长' };
const ALLIANCE_ROLE = { member: '同盟成员', manager: '同盟管理', deputy: '副手' };
const CLIENT_TYPES = ['web', 'android', 'capture', 'team-client', 'unknown'];

/* 细粒度权限默认值：管理账号不受此表限制 */
const DEFAULT_PERMS = {
  viewReport: true,      // 查看战报
  viewTeam: true,        // 查看队伍库
  submitReport: true,    // 提交上报
  viewCoord: true        // 查看同盟坐标
};

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function iso() { return new Date().toISOString(); }
function j(v, dft) { try { return JSON.parse(v); } catch (e) { return dft; } }
function cut(v, n) { const s = String(v == null ? '' : v); return s.length > n ? s.slice(0, n) + '…' : s; }
function clientType(req) {
  const h = String((req && req.headers && req.headers['x-client-type']) ||
    (req && req.query && req.query.clientType) || '').trim().toLowerCase();
  return CLIENT_TYPES.includes(h) ? h : 'unknown';
}
function ipOf(req) {
  const h = req && req.headers;
  if (!h) return '';
  return String(h['cf-connecting-ip'] || (h['x-forwarded-for'] || '').split(',')[0] ||
    (req.socket && req.socket.remoteAddress) || '').trim().slice(0, 80);
}

/* ============================== 建表 ============================== */
const DDL = [
  // 用户-同盟关联中间表（多盟能力预留，当前业务层仍约束一人一主盟）
  `CREATE TABLE IF NOT EXISTS user_alliance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    alliance_id INTEGER NOT NULL,
    alliance_role TEXT NOT NULL DEFAULT 'member',
    status TEXT NOT NULL DEFAULT 'active',
    joined_at TEXT,
    created_at TEXT,
    UNIQUE(user_id, alliance_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_user_alliance_user ON user_alliance(user_id, status)`,
  `CREATE INDEX IF NOT EXISTS ix_user_alliance_aid ON user_alliance(alliance_id, status)`,

  // 入盟审核开关 + 退盟冷却 + 黑名单开关
  `CREATE TABLE IF NOT EXISTS alliance_join_settings (
    alliance_id INTEGER PRIMARY KEY,
    approval_enabled INTEGER NOT NULL DEFAULT 0,
    leave_cooldown_hours INTEGER NOT NULL DEFAULT 0,
    blacklist_enabled INTEGER NOT NULL DEFAULT 1,
    updated_by TEXT,
    updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_join_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT,
    game_name TEXT,
    code TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    reason TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT,
    client_type TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_join_req_aid ON alliance_join_requests(alliance_id, status, id)`,
  `CREATE INDEX IF NOT EXISTS ix_join_req_user ON alliance_join_requests(user_id, id)`,

  `CREATE TABLE IF NOT EXISTS alliance_blacklist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    user_id INTEGER,
    game_name TEXT,
    reason TEXT,
    created_by TEXT,
    created_at TEXT,
    UNIQUE(alliance_id, user_id)
  )`,

  // 敏感操作审计（重置同盟ID / 成员审核 / 兑换码发放 / 指令撤回…）
  `CREATE TABLE IF NOT EXISTS alliance_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER,
    actor_id INTEGER,
    actor_name TEXT,
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT,
    client_type TEXT,
    ip TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_audit_aid ON alliance_audit_log(alliance_id, id)`,

  // 同盟变动事件（入盟/退盟/管理变更/ID重置…），三端推送 + 管理流水
  `CREATE TABLE IF NOT EXISTS alliance_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    user_id INTEGER DEFAULT 0,
    kind TEXT NOT NULL,
    title TEXT,
    body TEXT,
    actor TEXT,
    payload TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_events_aid ON alliance_events(alliance_id, id)`,
  `CREATE TABLE IF NOT EXISTS alliance_event_reads (
    event_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    read_at TEXT,
    PRIMARY KEY(event_id, user_id)
  )`,

  // 功能灰度：enabled 全量开关 + alliance_ids 白名单（按单个同盟灰度）
  `CREATE TABLE IF NOT EXISTS feature_flags (
    key TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    alliance_ids TEXT NOT NULL DEFAULT '[]',
    note TEXT,
    updated_by TEXT,
    updated_at TEXT
  )`,

  // 细粒度成员权限（user_id=0 为该盟默认配置）
  `CREATE TABLE IF NOT EXISTS alliance_perm_overrides (
    alliance_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    perms TEXT NOT NULL DEFAULT '{}',
    updated_by TEXT,
    updated_at TEXT,
    PRIMARY KEY(alliance_id, user_id)
  )`,

  // 自定义上报模板 + 上报记录（业务数据，放同盟库，见 db.js ALLIANCE_TABLES）
  `CREATE TABLE IF NOT EXISTS alliance_report_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    fields TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_report_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    template_id INTEGER NOT NULL,
    alliance_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT,
    payload TEXT NOT NULL DEFAULT '{}',
    coord TEXT,
    created_at TEXT
  )`,

  // 赛季标签与归档快照
  `CREATE TABLE IF NOT EXISTS season_tags (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    start_at TEXT,
    end_at TEXT,
    created_by TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS season_archives (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    season_id INTEGER NOT NULL,
    alliance_id INTEGER NOT NULL,
    snapshot TEXT NOT NULL DEFAULT '{}',
    created_by TEXT,
    created_at TEXT
  )`,

  // 兑换码批次 + 线下订阅预订单 + 操作对账日志
  `CREATE TABLE IF NOT EXISTS redeem_batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_no TEXT NOT NULL,
    code_type TEXT NOT NULL DEFAULT 'personal',
    alliance_id INTEGER,
    count INTEGER NOT NULL DEFAULT 0,
    level INTEGER NOT NULL DEFAULT 1,
    days INTEGER NOT NULL DEFAULT 30,
    reward TEXT,
    note TEXT,
    expires_at TEXT,
    created_by TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS subscription_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_no TEXT UNIQUE NOT NULL,
    user_id INTEGER,
    user_name TEXT,
    alliance_id INTEGER,
    tier INTEGER NOT NULL DEFAULT 1,
    days INTEGER NOT NULL DEFAULT 30,
    amount REAL,
    contact TEXT,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    redeem_code TEXT,
    paid_at TEXT,
    operator TEXT,
    created_at TEXT,
    updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS subscription_order_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    operator TEXT,
    detail TEXT,
    created_at TEXT
  )`,

  // 统一前端错误上报（client_errors 老表补列，这里建 v1 明细表）
  `CREATE TABLE IF NOT EXISTS v1_client_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_type TEXT NOT NULL DEFAULT 'unknown',
    resource_hash TEXT,
    app_version TEXT,
    build_hash TEXT,
    account TEXT,
    user_id INTEGER,
    alliance_id INTEGER,
    level TEXT NOT NULL DEFAULT 'error',
    message TEXT,
    source TEXT,
    stack TEXT,
    page TEXT,
    error_code TEXT,
    context TEXT,
    user_agent TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_v1err_time ON v1_client_errors(id)`,

  // 结构化运行日志
  `CREATE TABLE IF NOT EXISTS structured_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT,
    level TEXT NOT NULL DEFAULT 'info',
    client_type TEXT,
    action TEXT,
    alliance_id INTEGER,
    account TEXT,
    error_code TEXT,
    detail TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_slog_id ON structured_logs(id)`
];

const COLUMN_ADDITIONS = [
  ['users', 'platform_role_global', "TEXT DEFAULT '普通用户'"],
  ['redeem_codes', 'code_type', "TEXT DEFAULT 'personal'"],
  ['redeem_codes', 'alliance_id', 'INTEGER'],
  ['redeem_codes', 'batch_no', 'TEXT'],
  ['redeem_codes', 'order_no', 'TEXT'],
  ['redeem_records', 'code_type', "TEXT DEFAULT 'personal'"],
  ['redeem_records', 'alliance_id', 'INTEGER'],
  ['client_errors', 'client_type', "TEXT DEFAULT 'web'"],
  ['client_errors', 'resource_hash', 'TEXT'],
  ['client_errors', 'alliance_id', 'INTEGER']
];

const DEFAULT_FLAGS = [
  ['command.v2', 1, '实时指挥系统（三端互通）'],
  ['org.approval', 1, '同盟入盟审核开关可用'],
  ['report.templates', 1, '自定义上报模板'],
  ['season.tags', 1, '赛季标签与归档'],
  ['alliance.export', 1, '同盟数据 CSV 导出'],
  ['overview.v1', 1, '同盟总览看板']
];

let READY = false;
function init() {
  if (READY) return;
  for (const sql of DDL) { try { q.run(sql); } catch (e) { /* 已存在 */ } }
  for (const [t, c, def] of COLUMN_ADDITIONS) {
    try { q.run(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`); } catch (e) { /* 已存在 */ }
  }
  // 平台角色回填：站长只读全局角色，其余为普通用户；account_type 继续作为同盟角色镜像
  try {
    q.run("UPDATE users SET platform_role_global = '站长' WHERE platform_role = '站长'");
    q.run("UPDATE users SET platform_role_global = '普通用户' WHERE platform_role_global IS NULL OR platform_role_global = ''");
  } catch (e) { /* ignore */ }
  // 中间表回填：老账号按 users.alliance_id 建一条 active 关联
  try {
    const rows = q.all('SELECT id, alliance_id, account_type, platform_role FROM users WHERE alliance_id IS NOT NULL AND alliance_id > 0');
    for (const u of rows) syncUserAlliance(u, Number(u.alliance_id), null, true);
  } catch (e) { /* ignore */ }
  // 默认灰度开关（全量启用，允许站长按盟灰度关闭）
  for (const [key, enabled, note] of DEFAULT_FLAGS) {
    q.run('INSERT OR IGNORE INTO feature_flags (key, enabled, alliance_ids, note, updated_by, updated_at) VALUES (?,?,?,?,?,?)',
      [key, enabled, '[]', note, 'system', stamp()]);
  }
  READY = true;
  console.log('[v1] 权限解耦 / 审核 / 灰度 / 审计 / 结构化日志 就绪');
}

/* ============================== 角色解耦 ============================== */
function platformRoleOf(u) {
  if (!u) return '普通用户';
  return String(u.platform_role_global || (u.platform_role === '站长' ? '站长' : '普通用户'));
}
function isSiteAdmin(u) { return !!u && u.platform_role === '站长'; }

/** 优先读 user_alliance，兼容回落到 users.account_type / platform_role */
function userAllianceRole(u, aid) {
  if (!u) return 'member';
  const target = Number(aid != null ? aid : u.alliance_id) || 0;
  if (!target) return accountTypeMirror(u);
  let row = null;
  try {
    row = q.get('SELECT alliance_role, status FROM user_alliance WHERE user_id = ? AND alliance_id = ?',
      [Number(u.id), target]);
  } catch (e) { row = null; }
  if (row && row.status === 'active' && ALLIANCE_ROLE[row.alliance_role]) return row.alliance_role;
  // 兼容：账号主盟与查询盟一致时，用老字段兜底
  if (Number(u.alliance_id) === target) return accountTypeMirror(u);
  return 'member';
}
function accountTypeMirror(u) {
  const t = String(u && u.account_type || '').trim();
  if (t === 'manager' || t === 'deputy') return t;
  return (u && (u.platform_role === '站长' || u.platform_role === '同盟管理')) ? 'manager' : 'member';
}
/* 【2026-11-21】有官职 = 同盟管理：游戏官职（users.game_rank）、站内任命（alliance_rank）、
   被任命为审核员，任一命中即算管理身份（与管理工具、审批口径保持一致）。 */
const OFFICE_RANKS = new Set(['君主', '盟主', '丞相', '副盟主', '司徒', '司空', '太尉',
  '官员', '指挥', '指挥官', '团长', '团代表']);
function hasOfficeRank(u, aid) {
  if (!u) return false;
  const a = Number(aid != null ? aid : u.alliance_id) || 0;
  // 官职是「在这个盟里的官职」：不是本盟成员就不算，避免拿别盟官职越权
  if (a && Number(u.alliance_id) !== a) return false;
  if (OFFICE_RANKS.has(String(u.game_rank || '').trim())) return true;
  if (OFFICE_RANKS.has(String(u.alliance_rank || '').trim())) return true;
  if (a) {
    try {
      if (q.get('SELECT id FROM alliance_reviewers WHERE alliance_id = ? AND user_id = ?', [a, Number(u.id)])) return true;
    } catch (e) { /* 表未建 */ }
  }
  return false;
}
function isManagerRole(u, aid) {
  if (isSiteAdmin(u)) return true;
  const r = userAllianceRole(u, aid);
  if (r === 'manager' || r === 'deputy') return true;
  return hasOfficeRank(u, aid);
}
function isDeputy(u, aid) { return !isSiteAdmin(u) && userAllianceRole(u, aid) === 'deputy'; }

/** 双写中间表。sideEffect=false 时不写库，仅返回将要写入的角色 */
function syncUserAlliance(u, aid, role, skipWrite) {
  const uid = Number(u && u.id) || 0;
  const target = Number(aid) || 0;
  const r = role || accountTypeMirror(u);
  if (!uid || !target || skipWrite === true) return r;
  try {
    q.run(`INSERT INTO user_alliance (user_id, alliance_id, alliance_role, status, joined_at, created_at)
           VALUES (?,?,?,'active',?,?) ON CONFLICT(user_id, alliance_id) DO UPDATE SET
           alliance_role = excluded.alliance_role, status = 'active', joined_at = excluded.joined_at`,
      [uid, target, r, stamp(), stamp()]);
  } catch (e) { /* ignore */ }
  return r;
}
/** 退出同盟时把关联标为 left（保留历史，不物理删） */
function leaveUserAlliance(uid, aid) {
  try { q.run("UPDATE user_alliance SET status = 'left' WHERE user_id = ? AND alliance_id = ?", [Number(uid), Number(aid)]); }
  catch (e) { /* ignore */ }
}
function alliancesOfUser(u) {
  let rows = [];
  try { rows = q.all("SELECT alliance_id, alliance_role FROM user_alliance WHERE user_id = ? AND status = 'active'", [Number(u && u.id) || 0]); }
  catch (e) { rows = []; }
  // 兼容镜像：users.alliance_id 仍是老代码写入的主盟，中间表缺行时补一条视图行
  const aid = Number(u && u.alliance_id) || 0;
  if (aid && !rows.some(x => Number(x.alliance_id) === aid)) {
    rows = rows.concat([{ alliance_id: aid, alliance_role: accountTypeMirror(u) }]);
  }
  return rows;
}

/** 服务端二次鉴权：必须属于该同盟（含站长），且不在黑名单里 */
function isAllianceMember(u, aid) {
  if (!u) return false;
  if (isSiteAdmin(u)) return true;
  const target = Number(aid) || 0;
  if (!target) return false;
  const direct = Number(u.alliance_id) === target;
  const linked = alliancesOfUser(u).some(x => Number(x.alliance_id) === target);
  return direct || linked;
}
function isBlacklisted(u, aid) {
  try {
    return !!q.get('SELECT id FROM alliance_blacklist WHERE alliance_id = ? AND (user_id = ? OR game_name = ?)',
      [Number(aid), Number(u && u.id) || 0, String((u && (u.game_name || u.nickname || u.username)) || '')]);
  } catch (e) { return false; }
}
function assertAlliance(req, res, aid) {
  const target = Number(aid) || Number(req.user && req.user.alliance_id) || 0;
  if (!target) { res.status(403).json({ error: '当前账号尚未加入同盟', code: 'NO_ALLIANCE' }); return null; }
  if (!isAllianceMember(req.user, target)) {
    res.status(403).json({ error: '非本同盟用户，禁止访问', code: 'ALLIANCE_FORBIDDEN' }); return null;
  }
  if (isBlacklisted(req.user, target)) {
    res.status(403).json({ error: '你已被该同盟拉黑', code: 'ALLIANCE_BLACKLISTED' }); return null;
  }
  return target;
}
function assertManager(req, res, aid) {
  const target = assertAlliance(req, res, aid);
  if (!target) return null;
  if (!isManagerRole(req.user, target)) {
    res.status(403).json({ error: '需要同盟管理权限', code: 'MANAGER_REQUIRED' }); return null;
  }
  return target;
}

/* ============================== 入盟审核 ============================== */
function joinSettings(aid) {
  const r = q.get('SELECT * FROM alliance_join_settings WHERE alliance_id = ?', [Number(aid)]);
  return r || { alliance_id: Number(aid), approval_enabled: 0, leave_cooldown_hours: 0, blacklist_enabled: 1 };
}
function setJoinSettings(aid, patch, actor) {
  const cur = joinSettings(aid);
  const next = {
    approval_enabled: patch.approvalEnabled === undefined ? cur.approval_enabled : (patch.approvalEnabled ? 1 : 0),
    leave_cooldown_hours: Math.max(0, Math.min(720, Number(patch.leaveCooldownHours) || 0)),
    blacklist_enabled: patch.blacklistEnabled === undefined ? cur.blacklist_enabled : (patch.blacklistEnabled ? 1 : 0)
  };
  q.run(`INSERT INTO alliance_join_settings (alliance_id, approval_enabled, leave_cooldown_hours, blacklist_enabled, updated_by, updated_at)
         VALUES (?,?,?,?,?,?) ON CONFLICT(alliance_id) DO UPDATE SET
         approval_enabled=excluded.approval_enabled, leave_cooldown_hours=excluded.leave_cooldown_hours,
         blacklist_enabled=excluded.blacklist_enabled, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
    [Number(aid), next.approval_enabled, next.leave_cooldown_hours, next.blacklist_enabled, actor || '', stamp()]);
  return next;
}

/** /org/join 的守卫钩子。返回非 null 表示「不用继续走直接入盟」。 */
function beforeJoin(user, alliance, req) {
  const aid = Number(alliance.id);
  const s = joinSettings(aid);
  if (isBlacklisted(user, aid) && s.blacklist_enabled) {
    return { __deny: true, status: 403, body: { error: '你已被该同盟拉黑，无法申请加入', code: 'ALLIANCE_BLACKLISTED' } };
  }
  if (!s.approval_enabled) return null;  // 免审核（向下兼容）
  const pending = q.get("SELECT id, status FROM alliance_join_requests WHERE alliance_id = ? AND user_id = ? AND status = 'pending'",
    [aid, Number(user.id)]);
  if (pending) {
    return { ok: true, pending: true, requestId: pending.id,
      message: '申请已提交，请等待同盟管理审核', allianceId: aid, allianceName: alliance.name };
  }
  q.run('INSERT INTO alliance_join_requests (alliance_id, user_id, user_name, game_name, code, status, client_type, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [aid, Number(user.id), user.nickname || user.username || '', user.game_name || '', String(alliance.public_id || ''),
      'pending', clientType(req), stamp()]);
  const row = q.get('SELECT id FROM alliance_join_requests WHERE alliance_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1', [aid, Number(user.id)]);
  event(aid, 'join_request', '新的入盟申请', `${user.nickname || user.username || '用户'} 申请加入同盟`,
    user.nickname || user.username || '', { requestId: row && row.id, userId: Number(user.id) });
  audit(req, 'join_request', `提交入盟申请 #${row && row.id}`, { allianceId: aid });
  return { ok: true, pending: true, requestId: row && row.id,
    message: '已提交入盟申请，请等待同盟管理审核', allianceId: aid, allianceName: alliance.name };
}
function afterJoin(user, alliance, code, req) {
  const aid = Number(alliance.id);
  syncUserAlliance(user, aid);
  // 把该用户此前其它盟的 active 关联关掉（短期业务约束：一人一主盟）
  try { q.run("UPDATE user_alliance SET status = 'left' WHERE user_id = ? AND alliance_id <> ? AND status = 'active'", [Number(user.id), aid]); }
  catch (e) { /* ignore */ }
  q.run("UPDATE alliance_join_requests SET status = 'approved' WHERE alliance_id = ? AND user_id = ? AND status = 'pending'", [aid, Number(user.id)]);
  event(aid, 'member_join', '成员入盟', `${user.nickname || user.username || '用户'} 已加入同盟`,
    user.nickname || user.username || '', { userId: Number(user.id), byCode: code || '' });
  audit(req, 'member_join', `${user.nickname || user.username || ''} 加入同盟（${code || '直接加入'}）`, { allianceId: aid });
}
function beforeLeave(user, req) {
  const aid = Number(user.alliance_id) || 0;
  const s = joinSettings(aid);
  const hours = Number(s.leave_cooldown_hours) || 0;
  if (hours <= 0) return null;
  const last = q.get("SELECT created_at FROM alliance_join_logs WHERE user_id = ? AND action = 'leave' ORDER BY id DESC LIMIT 1",
    [Number(user.id)]);
  if (!last || !last.created_at) return null;
  const t = Date.parse(String(last.created_at).replace(' ', 'T'));
  if (!Number.isFinite(t)) return null;
  const left = hours * 3600 * 1000 - (Date.now() - t);
  if (left > 0) return { status: 400, body: { error: `退出后 ${hours} 小时内不能再次退出/换盟，请 ${Math.ceil(left / 60000)} 分钟后再试`, code: 'LEAVE_COOLDOWN' } };
  return null;
}
function afterLeave(user, aid, req) {
  leaveUserAlliance(Number(user.id), aid);
  // 【实时指挥】移出同盟立刻踢掉该用户的指挥 WebSocket，回收访问权限
  try { bus.publish({ type: 'alliance.member.kick', allianceId: Number(aid),
    userId: Number(user.id), reason: 'leave' }); } catch (e) { /* ignore */ }
  event(aid, 'member_leave', '成员退盟', `${user.nickname || user.username || '用户'} 已退出同盟`,
    user.nickname || user.username || '', { userId: Number(user.id) });
  audit(req, 'member_leave', `${user.nickname || user.username || ''} 退出同盟`, { allianceId: aid });
}

/* ============================== 细粒度权限 ============================== */
function permsOf(aid, uid) {
  const base = Object.assign({}, DEFAULT_PERMS);
  try {
    const d = q.get('SELECT perms FROM alliance_perm_overrides WHERE alliance_id = ? AND user_id = 0', [Number(aid)]);
    if (d) Object.assign(base, j(d.perms, {}));
    if (uid) {
      const p = q.get('SELECT perms FROM alliance_perm_overrides WHERE alliance_id = ? AND user_id = ?', [Number(aid), Number(uid)]);
      if (p) Object.assign(base, j(p.perms, {}));
    }
  } catch (e) { /* ignore */ }
  return base;
}
function setPerms(aid, uid, patch, actor) {
  const cur = permsOf(aid, uid);
  const next = Object.assign({}, cur);
  for (const k of Object.keys(DEFAULT_PERMS)) if (patch[k] !== undefined) next[k] = !!patch[k];
  q.run(`INSERT INTO alliance_perm_overrides (alliance_id, user_id, perms, updated_by, updated_at)
         VALUES (?,?,?,?,?) ON CONFLICT(alliance_id, user_id) DO UPDATE SET
         perms=excluded.perms, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
    [Number(aid), Number(uid) || 0, JSON.stringify(next), actor || '', stamp()]);
  return next;
}

/* ============================== 审计 / 通知 / 灰度 / 日志 ============================== */
function audit(req, action, detail, opt) {
  const o = opt || {};
  const u = (req && req.user) || {};
  const aid = o.allianceId != null ? Number(o.allianceId) : (Number(u.alliance_id) || 0);
  try {
    q.run(`INSERT INTO alliance_audit_log (alliance_id, actor_id, actor_name, action, target, detail, client_type, ip, created_at)
           VALUES (?,?,?,?,?,?,?,?,?)`,
      [aid, Number(u.id) || 0, u.nickname || u.username || o.actor || 'system', action,
        cut(o.target || '', 200), cut(detail || '', 1000), clientType(req), ipOf(req), stamp()]);
  } catch (e) { /* 审计失败不影响业务 */ }
  slog({ level: 'audit', action, allianceId: aid, account: u.username || '', clientType: clientType(req), detail: cut(detail || '', 300) });
}
function event(aid, kind, title, body, actor, payload) {
  try {
    q.run('INSERT INTO alliance_events (alliance_id, user_id, kind, title, body, actor, payload, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [Number(aid), Number((payload && payload.userId) || 0), kind, cut(title, 200), cut(body, 500), cut(actor, 80),
        JSON.stringify(payload || {}), stamp()]);
    const row = q.get('SELECT id FROM alliance_events WHERE alliance_id = ? ORDER BY id DESC LIMIT 1', [Number(aid)]);
    if (Number(aid) > 0) bus.publish({ type: 'alliance.event', allianceId: Number(aid), toAllClients: true,
      id: row && row.id, kind, title, body, actor, createdAt: stamp() });
  } catch (e) { /* 通知失败不影响业务 */ }
}
function flagEnabled(key, aid) {
  try {
    const r = q.get('SELECT enabled, alliance_ids FROM feature_flags WHERE key = ?', [key]);
    if (!r) return false;
    const list = j(r.alliance_ids, []);
    if (Number(r.enabled) === 1) return true;
    return Array.isArray(list) && list.map(Number).includes(Number(aid));
  } catch (e) { return false; }
}
const SLOG_MAX = 5000;
let slogCount = 0;
function slog(e) {
  const row = {
    ts: iso(), level: e.level || 'info', clientType: e.clientType || 'server',
    action: cut(e.action || '', 120), allianceId: Number(e.allianceId) || 0,
    account: cut(e.account || '', 80), errorCode: cut(e.errorCode || '', 60), detail: cut(e.detail || '', 500)
  };
  try { q.run('INSERT INTO structured_logs (ts,level,client_type,action,alliance_id,account,error_code,detail) VALUES (?,?,?,?,?,?,?,?)',
    [row.ts, row.level, row.clientType, row.action, row.allianceId, row.account, row.errorCode, row.detail]); } catch (err) { /* ignore */ }
  if (++slogCount % 200 === 0) {
    try { q.run('DELETE FROM structured_logs WHERE id IN (SELECT id FROM structured_logs ORDER BY id DESC LIMIT -1 OFFSET ?)', [SLOG_MAX]); }
    catch (err) { /* ignore */ }
  }
  if (row.level === 'error' || row.level === 'warn') {
    console.log('[slog] ' + JSON.stringify(row));
  }
}

/* ============================== QPS 限流（账号 + 客户端类型）==============================
 * 按 key = account|clientType 做滑动窗口计数。数据端单独一套更宽的配额
 * （它每次数据获取都要批量上报，配额太紧会误伤正常采集）。
 */
const QPS_QUOTA = {
  web: { cap: 90, window: 60 },
  android: { cap: 90, window: 60 },
  capture: { cap: 300, window: 60 },
  'team-client': { cap: 90, window: 60 },
  unknown: { cap: 45, window: 60 }
};
const qpsBuckets = new Map();
function qpsKey(req) {
  let u = req.user;
  // 全局中间件在 requireAuth 之前执行，这里从 token 反查账号，
  // 保证限流维度确实是「账号 + 客户端类型」而不是退化为 IP。
  if (!u) {
    try {
      const t = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
      if (t) u = q.get('SELECT id FROM auth_tokens WHERE token = ?', [t]);
    } catch (e) { /* ignore */ }
  }
  const acct = u && u.id ? String(u.id) : (ipOf(req) || 'anon');
  return acct + '|' + clientType(req);
}
function qpsMiddleware(req, res, next) {
  // 只管 API，静态资源不占配额
  if (!String(req.path || '').startsWith('/api/')) return next();
  // 本机调试/自测默认放行（与 guard.js 同口径），设 CRM_QPS_FORCE=1 可强制校验
  if (process.env.CRM_QPS_FORCE !== '1') {
    const addr = String((req.socket && req.socket.remoteAddress) || '');
    const local = addr === '::1' || addr === '127.0.0.1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.');
    if (local && !(req.headers && req.headers['cf-connecting-ip'])) return next();
  }
  const ct = clientType(req);
  const quota = QPS_QUOTA[ct] || QPS_QUOTA.unknown;
  const k = qpsKey(req);
  const t = Date.now();
  let b = qpsBuckets.get(k);
  if (!b || t - b.start > quota.window * 1000) { b = { start: t, n: 0 }; qpsBuckets.set(k, b); }
  b.n++;
  if (b.n > quota.cap) {
    slog({ level: 'warn', action: 'qps.deny', allianceId: req.user && req.user.alliance_id,
      account: req.user && req.user.username, clientType: ct, errorCode: 'QPS_LIMIT', detail: req.path });
    return res.status(429).json({ error: '请求过于频繁，请稍后再试', code: 'QPS_LIMIT',
      retryAfter: Math.ceil((quota.window * 1000 - (t - b.start)) / 1000) });
  }
  if (qpsBuckets.size > 20000) qpsBuckets.clear();
  next();
}
function qpsStats() {
  const out = {};
  for (const [k, v] of qpsBuckets) out[k] = v.n;
  return out;
}

/* ============================== 工具 ============================== */
function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(rows, cols) {
  const head = cols.map(c => csvEscape(c.label)).join(',');
  const body = rows.map(r => cols.map(c => csvEscape(typeof c.get === 'function' ? c.get(r) : r[c.key])).join(',')).join('\r\n');
  // BOM 让 Excel 正确识别中文
  return '\uFEFF' + head + (body ? '\r\n' + body : '');
}
function sendCsv(res, filename, text) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(text);
}
function wrap(fn) {
  return (req, res, next) => Promise.resolve().then(() => fn(req, res, next))
    .catch(e => {
      slog({ level: 'error', action: 'api.error', allianceId: req.user && req.user.alliance_id,
        account: req.user && req.user.username, clientType: clientType(req), errorCode: 'EXCEPTION', detail: e.message });
      res.status(500).json({ error: e.message, code: 'INTERNAL_ERROR' });
    });
}

module.exports = {
  init, stamp, iso, j, cut, clientType, ipOf,
  PLATFORM_ROLE, ALLIANCE_ROLE, CLIENT_TYPES, DEFAULT_PERMS,
  platformRoleOf, isSiteAdmin, userAllianceRole, isManagerRole, isDeputy,
  syncUserAlliance, leaveUserAlliance, alliancesOfUser, isAllianceMember, isBlacklisted,
  assertAlliance, assertManager,
  joinSettings, setJoinSettings, beforeJoin, afterJoin, beforeLeave, afterLeave,
  permsOf, setPerms,
  audit, event, flagEnabled, slog, qpsMiddleware, qpsStats, QPS_QUOTA,
  csvEscape, toCsv, sendCsv, wrap
};
