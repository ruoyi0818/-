// features.js — 账号 / 同盟工具 / 论坛 / 反馈 / 成员档案 / 铺路 / 沙盘
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const DB = require('./db');
const rosterSnap = require('./roster_snap');
const unionNameU = require('./union_name');
const jobs = require('./job_slices');
const { q } = DB;
const guard = require('./guard');
const account = require('./account_system');
const { execFile } = require('child_process');

const router = express.Router();
// 桌面客户端会把可写目录放到 exe 同级的 data/ 下，用 CRM_UPLOAD_DIR 覆盖
const UPLOAD_DIR = process.env.CRM_UPLOAD_DIR
  ? path.resolve(process.env.CRM_UPLOAD_DIR)
  : path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

function wrap(fn) {
  return async (req, res, next) => {
    try { await fn(req, res, next); } catch (err) { res.status(500).json({ error: err.message }); }
  };
}
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const n2 = (v) => Number(v) || 0;
const today = () => now().slice(0, 10);
// 数据端写进 snap_date 的是本机日期，按 UTC 的 today() 过滤会在每天 00:00–08:00 漏掉一整天
const localToday = () => {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/* ============================== 建表 ============================== */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    nickname TEXT,
    game_name TEXT NOT NULL,
    game_id TEXT NOT NULL,
    server TEXT NOT NULL,
    platform_role TEXT NOT NULL DEFAULT '同盟成员',
    alliance_id INTEGER,
    alliance_rank TEXT DEFAULT '成员',
    game_rank TEXT,
    member_level INTEGER DEFAULT 0,
    member_expire_at TEXT,
    game_id_at TEXT,
    group_name TEXT,
    avatar_text TEXT,
    screenshot_path TEXT,
    status TEXT DEFAULT 'active',
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS auth_tokens (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT
  )`,
  // 站点级键值配置（发信邮箱、注册开关等），值统一存 JSON 文本
  `CREATE TABLE IF NOT EXISTS site_settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT
  )`,
  // 数字ID抢注申诉：游戏数字ID被他人占用时，凭内政截图申请把该ID判给自己。
  // 存主库（全局表），站长在后台逐条审批。
  `CREATE TABLE IF NOT EXISTS gameid_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    game_id TEXT NOT NULL,
    game_name TEXT,
    server TEXT,
    alliance_name TEXT,
    screenshot_path TEXT,
    ocr_lines TEXT,
    holder_id INTEGER,
    status TEXT DEFAULT 'pending',
    admin_note TEXT,
    created_at TEXT,
    reviewed_at TEXT,
    reviewed_by INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS ix_claim_status ON gameid_claims(status)`,
  `CREATE INDEX IF NOT EXISTS ix_claim_user ON gameid_claims(user_id)`,
  // 武勋周结算日志：同一同盟同一周只结算一次，调度器靠它避免重复入账
  `CREATE TABLE IF NOT EXISTS wu_roll_log (
    alliance_id INTEGER NOT NULL,
    week_key TEXT NOT NULL,
    member_count INTEGER DEFAULT 0,
    rolled_at TEXT,
    PRIMARY KEY (alliance_id, week_key)
  )`,
  // 注册邮箱验证码：按邮箱记一行，重发覆盖
  `CREATE TABLE IF NOT EXISTS email_codes (
    email TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    purpose TEXT DEFAULT 'register',
    tries INTEGER DEFAULT 0,
    expires_at TEXT NOT NULL,
    created_at TEXT
  )`,
  // 站内公告 / 版本日志：站长在后台发布，前台顶栏横幅 + 详情弹窗展示
  `CREATE TABLE IF NOT EXISTS site_notices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    level TEXT DEFAULT 'info',
    active INTEGER DEFAULT 1,
    created_at TEXT
  )`,
  // 成员档案「特别关注」：按账号 + 同盟存，可自定义关注分组
  `CREATE TABLE IF NOT EXISTS member_focus (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    owner_id INTEGER NOT NULL,
    member_name TEXT NOT NULL,
    group_name TEXT DEFAULT '特别关注',
    created_at TEXT,
    UNIQUE(alliance_id, owner_id, member_name)
  )`,
  `CREATE TABLE IF NOT EXISTS alliances (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    kind TEXT DEFAULT 'main',
    org_type TEXT DEFAULT 'alliance',
    parent_id INTEGER,
    merged_view INTEGER DEFAULT 1,
    created_by INTEGER,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    member_name TEXT NOT NULL,
    game_id TEXT,
    rank TEXT DEFAULT '成员',
    group_name TEXT,
    joined_at TEXT,
    source TEXT,
    UNIQUE(alliance_id, member_name)
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    title TEXT,
    task_time TEXT,
    place TEXT,
    coord TEXT,
    group_name TEXT,
    member_names TEXT,
    note TEXT,
    created_by INTEGER,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_contribution_config (
    alliance_id INTEGER PRIMARY KEY,
    flip_score REAL DEFAULT 0.15,
    wu_score REAL DEFAULT 1,
    updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_merge (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    main_alliance_id INTEGER NOT NULL,
    sub_alliance_id INTEGER NOT NULL,
    merged_view INTEGER DEFAULT 1,
    mode TEXT DEFAULT 'merge',
    status TEXT DEFAULT 'active',
    created_at TEXT,
    UNIQUE(main_alliance_id, sub_alliance_id)
  )`,
  `CREATE TABLE IF NOT EXISTS member_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    member_name TEXT NOT NULL,
    flipped INTEGER,
    wu INTEGER,
    road_tasks INTEGER,
    siege_count INTEGER,
    self_note TEXT,
    intro TEXT,
    updated_at TEXT,
    UNIQUE(alliance_id, member_name)
  )`,
  `CREATE TABLE IF NOT EXISTS road_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER,
    user_id INTEGER,
    member_name TEXT,
    grids INTEGER DEFAULT 0,
    from_place TEXT,
    to_place TEXT,
    screenshot_path TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS forum_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    nickname TEXT,
    alliance_id INTEGER,
    category TEXT,
    title TEXT,
    content TEXT,
    contact TEXT,
    created_at TEXT,
    status TEXT DEFAULT 'open'
  )`,
  `CREATE TABLE IF NOT EXISTS forum_replies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id INTEGER NOT NULL,
    user_id INTEGER,
    nickname TEXT,
    content TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    nickname TEXT,
    kind TEXT,
    content TEXT,
    status TEXT DEFAULT '待处理',
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT,
    updated_by INTEGER,
    updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS data_visibility (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    data_key TEXT NOT NULL,
    level TEXT DEFAULT 'alliance',
    UNIQUE(alliance_id, data_key)
  )`,
  `CREATE TABLE IF NOT EXISTS sandboxes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    name TEXT,
    min_x INTEGER DEFAULT 1,
    min_y INTEGER DEFAULT 1,
    max_x INTEGER DEFAULT 1501,
    max_y INTEGER DEFAULT 1501,
    -- 沙盘地块是从同盟战报推出来的，不是手点出来的。记住上次同步到的战报 id，
    -- 只有又进来新战报才重算，避免每次打开/轮询都全表扫一遍。
    last_sync_battle_id INTEGER DEFAULT 0,
    last_sync_at TEXT,
    created_at TEXT,
    UNIQUE(alliance_id)
  )`,
  `CREATE TABLE IF NOT EXISTS sandbox_allies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sandbox_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    side TEXT DEFAULT 'blue',
    relation TEXT DEFAULT '我方',
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sandbox_tiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sandbox_id INTEGER NOT NULL,
    x INTEGER NOT NULL,
    y INTEGER NOT NULL,
    owner_name TEXT,
    label TEXT,
    battle_id INTEGER,
    updated_at TEXT,
    UNIQUE(sandbox_id, x, y)
  )`,
  `CREATE TABLE IF NOT EXISTS capture_clients (
    client_id TEXT PRIMARY KEY,
    last_seen TEXT,
    note TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    kind TEXT DEFAULT 'join',
    alliance_id INTEGER,
    alliance_name TEXT,
    game_name TEXT,
    game_id TEXT,
    ocr_ok INTEGER DEFAULT 0,
    ocr_lines TEXT,
    screenshot_path TEXT,
    status TEXT DEFAULT 'pending',
    reviewed_by INTEGER,
    reviewed_at TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS sim_team_archives (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    side TEXT DEFAULT 'A',
    payload TEXT,
    heroes TEXT,
    source TEXT,
    created_at TEXT,
    updated_at TEXT,
    UNIQUE(user_id, name)
  )`,
  /* 网页自定义分组：与游戏内分组完全独立的一套标签，只在站内生效 */
  `CREATE TABLE IF NOT EXISTS web_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    color TEXT DEFAULT '#3b82f6',
    note TEXT DEFAULT '',
    sort_order INTEGER DEFAULT 0,
    created_by INTEGER,
    created_at TEXT,
    UNIQUE(alliance_id, name)
  )`,
  `CREATE TABLE IF NOT EXISTS web_group_members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL,
    alliance_id INTEGER NOT NULL,
    member_name TEXT NOT NULL,
    created_at TEXT,
    UNIQUE(group_id, member_name)
  )`,
  /* 站内通知：站长给用户升级会员等级等事件写入，用户下次进站弹窗提醒 */
  `CREATE TABLE IF NOT EXISTS user_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    kind TEXT DEFAULT 'level',
    title TEXT,
    body TEXT,
    payload TEXT,
    read_at TEXT,
    created_at TEXT
  )`,
  /* 攻城/土地战报的每日存档：一天一行，保留历史便于回溯 */
  `CREATE TABLE IF NOT EXISTS siege_daily_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    stat_date TEXT NOT NULL,
    member_name TEXT NOT NULL,
    group_name TEXT DEFAULT '',
    attacks INTEGER DEFAULT 0,
    reports INTEGER DEFAULT 0,
    demolish INTEGER DEFAULT 0,
    main INTEGER DEFAULT 0,
    coord TEXT DEFAULT '',
    detail TEXT,
    created_at TEXT,
    UNIQUE(alliance_id, stat_date, member_name, coord)
  )`,
  /* 武勋周累计：游戏中周一清零上周武勋，这里按周把武勋累加进总账 */
  `CREATE TABLE IF NOT EXISTS wu_weekly_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    member_name TEXT NOT NULL,
    week_key TEXT NOT NULL,
    wu INTEGER DEFAULT 0,
    rolled INTEGER DEFAULT 0,
    created_at TEXT,
    UNIQUE(alliance_id, member_name, week_key)
  )`,
  /* 操作审计：谁在什么时候动了什么。
     删战报、签发掌幕等级、改分组、清表这些高权限操作全要留痕，
     出了事能查到「谁干的」。 */
  `CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    username TEXT,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    target_name TEXT,
    detail TEXT,
    ip TEXT,
    alliance_id INTEGER,
    created_at TEXT
  )`,
  // 【2026-11-18】同盟建立者任命的审核员：建立者可指定若干成员帮忙审批入盟申请。
  `CREATE TABLE IF NOT EXISTS alliance_reviewers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT,
    appointed_by INTEGER,
    created_at TEXT,
    UNIQUE(alliance_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_reviewers_aid ON alliance_reviewers(alliance_id, id)`,
  /* 会员分发流水：站长按订阅ID签发会员后留痕，便于对账与回滚核查 */
  `CREATE TABLE IF NOT EXISTS member_distribute_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id INTEGER NOT NULL,
    sub_id TEXT NOT NULL,
    target_name TEXT,
    from_level INTEGER,
    to_level INTEGER,
    days INTEGER,
    permanent INTEGER DEFAULT 0,
    stack INTEGER DEFAULT 0,
    operator_id INTEGER,
    operator_name TEXT,
    note TEXT,
    created_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_member_distribute_sub ON member_distribute_log(sub_id, id)`
];

/* ============================== 工具 ============================== */
function hashPassword(pwd) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pwd, stored) {
  try {
    const [alg, salt, hash] = String(stored || '').split('$');
    if (alg !== 'scrypt' || !salt || !hash) return false;
    const calc = crypto.scryptSync(String(pwd), salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(hash, 'hex'));
  } catch (e) { return false; }
}
function newToken() { return crypto.randomBytes(32).toString('hex'); }
function sanitizeUser(u) {
  if (!u) return null;
  const { password_hash, ...rest } = u;
  // 空数字占位符对外一律显示为空
  if (typeof rest.game_id === 'string' && /^#empty-/.test(rest.game_id)) rest.game_id = '';
  return rest;
}
function bearer(req) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return req.query.token || null;
}
function userFromToken(token) {
  if (!token) return null;
  // 【2026-11-21】自动化客户端的 API Key（ak_ 开头，逻辑编辑器签发）也能当全站 Bearer 用：
  // 客户端既能拉数据，也能往本站上传数据。懒加载避免 features ↔ automation 循环依赖。
  if (String(token).indexOf('ak_') === 0) {
    try {
      const hit = require('./automation').verifyKey(token);
      return hit ? hit.user : null;
    } catch (e) { return null; }
  }
  const row = q.get(
    `SELECT u.* FROM auth_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token = ? AND t.expires_at > ?`, token, now());
  return row || null;
}
// 空数字（抢注申诉被驳回）时仍然允许访问的接口：
// 登录态/改资料/提交申诉/看公告/找站长/战斗模拟器，其余一律拦住。
const GAMEID_EMPTY_ALLOW = [
  '/api/platform/auth/',        // 登录、/auth/me、改资料（补填ID）、头像
  '/api/platform/gameid/',      // 抢注申诉
  '/api/platform/feedback',     // 反馈
  '/api/platform/announcement', // 公告
  '/api/platform/site-contact', // 联系站长
  '/api/platform/pay/',         // 价格与订单（能付费开通，不锁死）
  '/api/platform/health',
  '/api/sim', '/simulator/', '/music'  // 战斗模拟器（唯一放开的业务功能）
];
function gameIdEmptyBlocked(u, req) {
  if (String(u.game_id_status || 'verified') !== 'empty') return false;
  if (String(u.platform_role || '') === '站长') return false;   // 站长永不受限
  const p = String(req.originalUrl || req.url || '').split('?')[0];
  return !GAMEID_EMPTY_ALLOW.some(x => p === x || p.startsWith(x));
}
function requireAuth(req, res, next) {
  const u = userFromToken(bearer(req));
  if (!u) {
    // 【2026-11-28 匿名身份】未登录设备带 anon- 前缀的稳定随机 token（只作日志归属），
    // 服务端永远查不到账号 —— 匿名数据一律不入库，这里把标记带回给客户端。
    const _t = String(bearer(req) || '');
    return res.status(401).json({ error: '请先登录', anon: _t.startsWith('anon-') ? _t : undefined });
  }
  if (u.status === 'disabled' || u.status === 'deleted')
    return res.status(403).json({ error: u.status === 'deleted' ? '账号已注销' : '账号已被停用' });
  // 【空数字限制】抢注申诉被驳回后，除模拟器外一律不可用，直到补填正确的数字ID
  if (gameIdEmptyBlocked(u, req)) {
    return res.status(403).json({
      error: '请先填写正确的游戏数字ID后再使用该功能',
      code: 'GAME_ID_REQUIRED',
      gameIdStatus: 'empty',
      canClaim: true
    });
  }
  req.user = u;
  // 【新注册体系】成员账号不得调用同盟管理类写接口（按管理员配置的可见入口判定）
  const blocked = account.guardMember(req, u);
  if (blocked) return res.status(403).json({ error: blocked, code: 'MEMBER_ACCOUNT_LIMIT' });
  // 【同盟隔离】把当前登录账号所属同盟作为查询上下文，路由层据此把同盟表读写导向对应同盟库。
  // 若上层（server.js 的 /alliances/:id 全局中间件）已设置上下文，则不覆盖，让 URL 指定的同盟优先。
  const aid = Number(u.alliance_id) || 0;
  const uid = Number(u.id) || 0;
  // 上层（/alliances/:id 等）已经定好上下文时不覆盖，让 URL 指定的同盟优先。
  // 但免费账号在那些接口外没有任何同盟，必须把 uid 带下去 —— db.js 据此
  // 把战报路由到 user_data/<uid>.sqlite（一个账号一个库）。
  if (DB.allianceCtx.getStore()) {
    const cur = DB.allianceCtx.getStore() || {};
    if (!cur.uid && uid) return DB.allianceCtx.run({ ...cur, uid }, next);
    return next();
  }
  DB.allianceCtx.run({ aid, uid }, next);
}
// WebSocket 升级请求没有 Express 的 req.query / 中间件，手工从
// 原始 url 的 ?token= 或 Authorization 头里取 token，再复用 userFromToken 校验。
function tokenFromUpgrade(req) {
  const h = (req && req.headers && req.headers.authorization) || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  const u = (req && req.url) || '';
  const qi = u.indexOf('?');
  if (qi >= 0) {
    try {
      return new URLSearchParams(u.slice(qi + 1)).get('token') || null;
    } catch (e) { return null; }
  }
  return null;
}
function userFromUpgrade(req) {
  return userFromToken(tokenFromUpgrade(req));
}
function requireSiteAdmin(req, res, next) {
  if (!req.user || req.user.platform_role !== '站长') return res.status(403).json({ error: '需要站长权限' });
  next();
}
// 系统内建立的组织：同盟 / 大团 / 标准团，官职编制与人数上限各自独立
// 【任务 #72 团改版】团不再限制人数（capacity = 0 表示不限）；团可以建在同盟内部，
// 也可以独立存在；玩家可以同时属于「一个团」和「一个同盟」（users.legion_id 单独记）。
const ORG_TYPES = {
  alliance: {
    label: '同盟', short: '盟', capacity: 380,
    // 【2026-11-21】「官员」进官职表：游戏里带官职的成员绑定后即可使用同盟管理工具。
    ranks: { '君主': 1, '盟主': 1, '丞相': 1, '副盟主': 1, '司徒': 1, '官员': 3, '指挥': 2, '团长': 1, '团代表': 2 },
    leader: ['君主', '盟主', '丞相', '副盟主', '司徒', '官员'], monarch: ['君主', '盟主']
  },
  legion_big: {
    label: '大团', short: '团', capacity: 0,
    ranks: { '团长': 1, '团代表': 5 }, leader: ['团长'], monarch: ['团长']
  },
  legion_std: {
    label: '标准团', short: '团', capacity: 0,
    ranks: { '团长': 1, '团代表': 2 }, leader: ['团长'], monarch: ['团长']
  }
};
const LEADER_RANKS = new Set(ORG_TYPES.alliance.leader);
const COMMAND_RANKS = new Set(ORG_TYPES.alliance.leader.concat('指挥'));
const TEAM_RANKS = new Set(['团长', '团代表']);
const RANK_LIMITS = ORG_TYPES.alliance.ranks;
function allianceById(id) {
  const n = Number(id);
  return n ? q.get('SELECT * FROM alliances WHERE id = ?', n) : null;
}
function orgTypeOf(a) { const t = a && a.org_type; return ORG_TYPES[t] ? t : 'alliance'; }
function isLegion(a) { return orgTypeOf(a) !== 'alliance'; }
function orgSpec(a) { return ORG_TYPES[orgTypeOf(a)]; }
function rankLimitsOf(a) { return orgSpec(a).ranks; }
function leaderRanksOf(a) { return new Set(orgSpec(a).leader); }
function commandRanksOf(a) { return isLegion(a) ? new Set(orgSpec(a).leader) : COMMAND_RANKS; }
function monarchRanksOf(a) { return orgSpec(a).monarch; }
function rankSetOf(a) {
  return isLegion(a)
    ? ['团长', '团代表', '成员']
    : (a && a.kind === 'sub'
      ? ['盟主', '副盟主', '官员', '指挥', '团长', '团代表', '成员']
      : ['君主', '丞相', '司徒', '副盟主', '官员', '指挥', '团长', '团代表', '成员']);
}
// 盟并盟同步扩充上限；团并入盟不改变上限（团本身不限位）
function capacityOf(a) {
  if (!a) return 0;
  const base = orgSpec(a).capacity;
  if (isLegion(a)) return base;   // 团：0 = 不限人数
  const subs = q.all('SELECT org_type FROM alliances WHERE parent_id = ?', a.id);
  return base + subs.reduce((n, s) => n + (isLegion(s) ? 0 : orgSpec(s).capacity), 0);
}
// 【#72】一个人可以同时属于「一个团」和「一个同盟」。
//   users.alliance_id = 主组织（同盟或独立团），决定战报/沙盘的数据落库上下文；
//   users.legion_id  = 额外所属的团（主组织是同盟时才用得上）；
//   users.legion_rank = 在这个团里的官职（团长 / 团代表 / 成员）。
function userOrgIds(user) {
  const ids = [];
  if (user && user.alliance_id) ids.push(Number(user.alliance_id));
  if (user && user.legion_id) ids.push(Number(user.legion_id));
  return [...new Set(ids)];
}
// 某个组织里这个人的官职：团看 legion_rank，同盟看 alliance_rank
function rankInOrg(user, orgId) {
  if (!user) return '成员';
  const id = Number(orgId);
  if (Number(user.alliance_id) === id) return user.alliance_rank || '成员';
  if (Number(user.legion_id) === id) return user.legion_rank || '成员';
  return '成员';
}
function allianceRelation(user, allianceId) {
  if (!user) return null;
  const target = Number(allianceId);
  if (!target) return null;
  // 【#72】主组织或所属团命中，都算「自己人」
  if (userOrgIds(user).includes(target)) return 'self';
  const targetA = q.get('SELECT id, parent_id FROM alliances WHERE id = ?', target);
  // 主盟成员可查看/管理其分盟
  if (targetA && userOrgIds(user).includes(Number(targetA.parent_id))) return 'sub';
  return null;
}
function isMember(user, allianceId) {
  if (!user) return false;
  if (user.platform_role === '站长') return true;
  return allianceRelation(user, allianceId) !== null;
}
function isLeader(user, allianceId) {
  if (!user) return false;
  if (user.platform_role === '站长') return true;
  const rel = allianceRelation(user, allianceId);
  if (!rel) return false;
  if (user.platform_role === '同盟管理') return true;
  // 【#72】官职按「在这个组织里的官职」取：团看 legion_rank，同盟看 alliance_rank
  const rank = rel === 'self' ? rankInOrg(user, allianceId) : (user.alliance_rank || '');
  if (rel === 'self') return leaderRanksOf(allianceById(allianceId)).has(rank);
  // 并入组织的首领由上级组织首领代管（例如团合并为盟后，团长已升为盟主）
  return leaderRanksOf(allianceById(user.alliance_id)).has(user.alliance_rank || '');
}
function canCommand(user, allianceId) {
  if (!user) return false;
  if (user.platform_role === '站长') return true;
  const rel = allianceRelation(user, allianceId);
  if (!rel) return false;
  if (user.platform_role === '同盟管理') return true;
  const rank = rel === 'self' ? rankInOrg(user, allianceId) : (user.alliance_rank || '');
  return commandRanksOf(allianceById(allianceId)).has(rank);
}
function userGroup(user) {
  if (!user) return '';
  if (user.group_name) return user.group_name;
  const m = q.get('SELECT group_name FROM alliance_members WHERE alliance_id = ? AND member_name = ?',
    user.alliance_id, user.game_name || user.nickname || '');
  return (m && m.group_name) || '';
}
function canTeam(user, allianceId, group) {
  if (canCommand(user, allianceId)) return true;
  if (!user || !TEAM_RANKS.has(user.alliance_rank || '')) return false;
  if (allianceRelation(user, allianceId) !== 'self') return false;
  const mine = userGroup(user);
  return !group || mine === group;
}
function checkRankLimit(allianceId, rank, groupName, excludeMid) {
  const a = allianceById(allianceId);
  const limit = rankLimitsOf(a)[rank];
  if (!limit) return null;
  const monarchs = monarchRanksOf(a);
  // 团组织的团长 / 团代表是全团编制，同盟里的团长 / 团代表按分组各算一套
  const perGroup = !isLegion(a) && (rank === '团长' || rank === '团代表');
  const rows = inOrg(allianceId, () => q.all('SELECT id, member_name, rank, group_name FROM alliance_members WHERE alliance_id = ? AND id <> ?',
    allianceId, Number(excludeMid) || 0));
  const target = excludeMid
    ? inOrg(allianceId, () => q.get('SELECT member_name FROM alliance_members WHERE id = ? AND alliance_id = ?', Number(excludeMid), allianceId))
    : null;
  const targetName = (target && target.member_name) || '';
  const sameMonarch = r => monarchs.includes(r.rank) && monarchs.includes(rank);
  const same = r => r.rank === rank || sameMonarch(r);
  let pool = rows;
  if (perGroup) pool = rows.filter(r => (r.group_name || '') === (groupName || ''));
  let count = pool.filter(same).length;
  // 首领可能只存在于 users 表（例如站长账号），需要一并计入
  if (monarchs.includes(rank)) {
    // 【#72】团的官职存在 legion_rank，同盟的存在 alliance_rank，按组织类型取对应列
    const col = isLegion(a) ? 'legion_rank' : 'alliance_rank';
    const whereCol = isLegion(a) ? 'legion_id' : 'alliance_id';
    count += q.all(`SELECT game_name, nickname, ${col} AS rk FROM users WHERE ${whereCol} = ?`, allianceId)
      .filter(u => monarchs.includes(u.rk || ''))
      .filter(u => {
        const n = u.game_name || u.nickname || '';
        if (!n || n === targetName) return false;
        return !pool.some(m => m.member_name === n && same(m));
      }).length;
  }
  if (count >= limit) {
    const scope = perGroup ? '同一分组内' : '';
    return `${scope}${rank}最多 ${limit} 名`;
  }
  return null;
}
function syncUserRank(allianceId, memberName) {
  const m = inOrg(allianceId, () => q.get('SELECT rank, group_name FROM alliance_members WHERE alliance_id = ? AND member_name = ?', allianceId, memberName));
  if (!m) return;
  const a = allianceById(allianceId);
  // 【#72】团的官职写 legion_rank（额外所属的团），同盟的写 alliance_rank。
  // 同一个人可以同时是两个组织的成员，两边的官职各存各的，互不覆盖。
  if (a && isLegion(a)) {
    q.run('UPDATE users SET legion_id = ?, legion_rank = ? WHERE (game_name = ? OR nickname = ?)',
      allianceId, m.rank || '成员', memberName, memberName);
    return;
  }
  q.run('UPDATE users SET alliance_id = ?, alliance_rank = ?, group_name = ? WHERE (game_name = ? OR nickname = ?)',
    allianceId, m.rank || '成员', m.group_name || '', memberName, memberName);
}
function visLevel(allianceId, key) {
  const r = q.get('SELECT level FROM data_visibility WHERE alliance_id = ? AND data_key = ?', allianceId, key);
  return r ? (r.level || 'alliance') : 'alliance';
}
function visAllows(user, allianceId, key) {
  if (user && user.platform_role === '站长') return true;
  return visLevel(allianceId, key) === 'admin' ? canCommand(user, allianceId) : isMember(user, allianceId);
}
function visSelfOnly(allianceId, key) { return visLevel(allianceId, key) === 'self'; }
function selfName(user) { return (user && (user.game_name || user.nickname)) || ''; }
function allianceOf(user) {
  if (!user) return null;
  if (user.alliance_id) return q.get('SELECT * FROM alliances WHERE id = ?', user.alliance_id);
  return null;
}
function rankLabel(alliance, rank) {
  if (!alliance || alliance.kind !== 'sub') return rank;
  if (rank === '君主') return '盟主';
  if (rank === '丞相' || rank === '司徒') return '副盟主';
  return rank;
}
function monarchTitle(a) {
  if (!a) return '君主';
  return isLegion(a) ? '团长' : (a.kind === 'sub' ? '盟主' : '君主');
}
/* 站内会员等级（2026-11-26 第二次改版：名号 × 来源）
   从高到低：
     5 执世 · 站长签发（永久）
     3 执世 · 专属（60 天，¥256，逻辑编辑器独占）
     6 掌幕 · 站长签发（默认永久，站长可签成指定天数）
     4 掌幕 · 测试（7 天，体验掌幕全部权益，**不含**逻辑编辑器）
     2 掌幕 · 订阅（60 天，¥200）
     0 观局（免费）
   个人会员（原 1 筹策）已下线：老账号统一按「观局」显示，功能不受影响。
   注册礼「掌幕 7 天」（= tier 2）：先挂账（users.gift_level / gift_days / gift_granted_at），
   用户到订阅页或首页点「激活」才写入 member_level + member_expire_at，从激活那一刻开始计时。

   ⚠️ 数值大小 **不再** 等于权限高低：tier 4 是掌幕级（低于 3），tier 6 虽比 5 大但只是掌幕级。
   任何能力判定都不要写 `tier >= 3` / `tier >= 2`，统一用 isEliteTier() / isCoreTier()。 */
const SITE_TIERS = {
  0: { title: '观局', plan: '免费',     days: null, price: 0 },
  2: { title: '掌幕', plan: '订阅',     days: 60,   price: 0.15 }, // 临时测试价(yzfpay最低0.15)，测完恢复 200
  4: { title: '掌幕', plan: '测试',     days: 7,    price: 0 },
  6: { title: '掌幕', plan: '站长签发', days: null, price: 0 },
  3: { title: '执世', plan: '专属',     days: 60,   price: 0.15 }, // 临时测试价(yzfpay最低0.15)，测完恢复 256
  5: { title: '执世', plan: '站长签发', days: null, price: 0 },
};
// 展示顺序（高 → 低），后台下拉与会员中心都按这个走
const TIER_ORDER = [5, 3, 6, 4, 2, 0];
// 能力分组：执世级（含逻辑编辑器 / 联合指挥 / 战场沙盘）与掌幕级
const ELITE_TIERS = new Set([3, 5]);
const CORE_TIERS = new Set([2, 4, 6]);
// 已下线的历史档位：旧账号里仍存着 1，显示与判定统一按 0（免费）处理
const LEGACY_TIER_MAP = { 1: 0 };
// 注册礼：掌幕 7 天（tier 2），需用户自助激活才计时
const GIFT_TIER = 2;
const GIFT_DAYS = 7;
// 升级到这些等级时给用户写一条站内弹窗通知
const TIER_NOTIFY_LEVELS = new Set([2, 3, 5, 6]);

/* 各等级权益（用于会员中心展示与部分功能限制）。
   高一级默认包含低一级的全部功能，这里只列各级「相对上一级多出来的」与关键限制。 */
const TIER_BENEFITS = {
  0: {
    name: '观局', canBindAlliance: false, canBindLegion: true, canExport: true,
    items: ['同盟战报拉取', '玩家胜率', '队伍胜率', '阵容对位', '团组织建立', '战报分析', '队伍查询（个人）',
            '战报云端同步（每账号独立库，多端自动对齐）',
            '战斗模拟器', '实报比对', '监视器', '知识库', '论坛', '反馈', '个人资料', '全部数据可导出',
            '可凭同盟号加入同盟，不可自行绑定同盟（绑定需掌幕及以上）'],
  },
  2: {
    name: '掌幕', canBindAlliance: true, canBindLegion: false, canExport: true,
    items: ['解锁现有的所有功能', '同盟数据上传云端 / 分享', '联合指挥发布命令', '铺路与成员档案管理'],
  },
  4: {
    name: '掌幕', canBindAlliance: true, canBindLegion: false, canExport: true,
    items: ['测试会员：体验掌幕全部权益（7 天）', '不含逻辑编辑器（执世专属）'],
  },
  6: {
    name: '掌幕', canBindAlliance: true, canBindLegion: false, canExport: true,
    items: ['站长签发：掌幕全部权益', '默认长期有效，站长可签成指定天数', '不含逻辑编辑器（执世专属）'],
  },
  3: {
    name: '执世', canBindAlliance: true, canBindLegion: false, canExport: true,
    items: ['默认解锁所有功能', '逻辑编辑器独占（执世等级专属）'],
  },
  5: {
    name: '执世', canBindAlliance: true, canBindLegion: false, canExport: true,
    items: ['站长签发：专属永久权限', '逻辑编辑器独占'],
  },
};
/* 各等级同盟 / 团绑定容量
   sameMain = 同区主盟数，sameSub = 同区分盟数，cross = 跨区同盟数，legion = 团数
   2026-11-24 规则：一个账号只能绑定/改绑「同一个区服」的同盟（cross 归零，站长除外）。
   免费档（观局 = 原个人会员）：只能建 1 个团，不能绑定同盟（可凭同盟号加入）。 */
const TIER_BIND = {
  0: { sameMain: 0, sameSub: 0, cross: 0, legion: 1 },
  2: { sameMain: 1, sameSub: 2, cross: 0, legion: 0 },
  4: { sameMain: 1, sameSub: 2, cross: 0, legion: 0 },
  6: { sameMain: 1, sameSub: 2, cross: 0, legion: 0 },
  3: { sameMain: 1, sameSub: 2, cross: 0, legion: 0 },
  5: { sameMain: 3, sameSub: 9, cross: 9, legion: 9 },
};

/* ===================== 功能权限矩阵（站长可配置，细分到入口下各选项）=====================
   用户需求：站长可在后台按会员等级设置每个入口下每个选项的可用状态。
   FEATURE_TREE 为「受权限控制的入口/选项」清单；未列入口默认各等级均可使用。
   DEFAULT_FEATURE_PERMS 为各等级默认开关；站长在后台修改后写入 site_settings.feature_permissions。
   解析规则：高一级默认继承低一级（往上取最近一次显式设置），即低等级开了高等级默认也开。 */
const FEATURE_TREE = [
  { id: 'simulator', label: '战斗模拟器', opts: [ { id: 'use', label: '使用' } ] },
  { id: 'analysis', label: '战报分析', opts: [ { id: 'use', label: '使用' }, { id: 'export', label: '数据导出' } ] },
  { id: 'compare', label: '实报比对', opts: [ { id: 'use', label: '使用' } ] },
  { id: 'serverTeams', label: '全服队伍概览', opts: [ { id: 'use', label: '使用' } ] },
  { id: 'monitor', label: '监视器', opts: [ { id: 'use', label: '使用' } ] },
  { id: 'teamQuery', label: '队伍查询', opts: [
      { id: 'receive', label: '接收他人获取的同盟数据' },
      { id: 'personal', label: '个人查询（仅自己战报）' },
      { id: 'capture', label: '获取同盟战报' },
      { id: 'uploadCloud', label: '上传云端' },
      { id: 'share', label: '分享' },
  ] },
  { id: 'command', label: '联合指挥', opts: [ { id: 'receive', label: '接收指挥命令' }, { id: 'issue', label: '发布命令（管理）' } ] },
  { id: 'sandbox', label: '战场沙盘', opts: [ { id: 'use', label: '使用' }, { id: 'winPush', label: '胜败推送' } ] },
  { id: 'allianceData', label: '同盟数据管理器', opts: [ { id: 'use', label: '使用（需绑定同盟）' } ] },
  { id: 'downloads', label: '下载工具', opts: [ { id: 'use', label: '使用' } ] },
  { id: 'road', label: '铺路管理', opts: [ { id: 'use', label: '使用' } ] },
  { id: 'memberFile', label: '成员档案', opts: [ { id: 'use', label: '使用' } ] },
  // 【#85】悬浮窗展示项：与网站内同名功能权限联动（overlayPerms 里再做二次约束）
  { id: 'overlay', label: '悬浮窗展示项（数据端）', opts: [
      { id: 'teamFloating', label: '队伍查询悬浮版' },
      { id: 'battleMonitor', label: '战场监控（不显示本盟）' },
      { id: 'commandOrders', label: '指挥命令（强制开启）' },
      { id: 'coordPanel', label: '坐标面板披露（坐标/武勋/队伍）' },
      { id: 'roadReport', label: '铺路上报' },
      { id: 'sandbox', label: '战场沙盘（仅管理）' },
      { id: 'exchange', label: '当前同盟交换比' },
  ] },
];
// 默认开关：true=默认开放。等级 0=免费（含原个人会员全部功能）2=同盟 3=高级同盟 4=测试 5=站长签发
// 【2026-11-24】个人会员已下线，0 档直接继承原 1 档的全部开关；1 档保留键位只为兼容后台已存的旧覆盖值。
const DEFAULT_FEATURE_PERMS = {
  0: { simulator:{use:true}, analysis:{use:true,export:true}, compare:{use:true}, serverTeams:{use:true}, monitor:{use:true},
       teamQuery:{receive:true,personal:true,capture:true,uploadCloud:true,share:false}, command:{receive:true,issue:false},
       sandbox:{use:true,winPush:false}, allianceData:{use:false}, downloads:{use:true}, road:{use:false}, memberFile:{use:false}, overlay:{teamFloating:true,battleMonitor:true,commandOrders:true,coordPanel:true,roadReport:false,sandbox:false,exchange:false} },
  1: { simulator:{use:true}, analysis:{use:true,export:true}, compare:{use:true}, serverTeams:{use:true}, monitor:{use:true},
       teamQuery:{receive:true,personal:true,capture:true,uploadCloud:true,share:false}, command:{receive:true,issue:false},
       sandbox:{use:true,winPush:false}, allianceData:{use:false}, downloads:{use:true}, road:{use:false}, memberFile:{use:false}, overlay:{teamFloating:true,battleMonitor:true,commandOrders:true,coordPanel:true,roadReport:false,sandbox:false,exchange:false} },
  2: { simulator:{use:true}, analysis:{use:true,export:true}, compare:{use:true}, serverTeams:{use:true}, monitor:{use:true},
       teamQuery:{receive:true,personal:true,capture:true,uploadCloud:true,share:true}, command:{receive:true,issue:true},
       sandbox:{use:true,winPush:true}, allianceData:{use:true}, downloads:{use:true}, road:{use:true}, memberFile:{use:true}, overlay:{teamFloating:true,battleMonitor:true,commandOrders:true,coordPanel:true,roadReport:true,sandbox:true,exchange:true} },
  3: { simulator:{use:true}, analysis:{use:true,export:true}, compare:{use:true}, serverTeams:{use:true}, monitor:{use:true},
       teamQuery:{receive:true,personal:true,capture:true,uploadCloud:true,share:true}, command:{receive:true,issue:true},
       sandbox:{use:true,winPush:true}, allianceData:{use:true}, downloads:{use:true}, road:{use:true}, memberFile:{use:true}, overlay:{teamFloating:true,battleMonitor:true,commandOrders:true,coordPanel:true,roadReport:true,sandbox:true,exchange:true} },
  4: { simulator:{use:true}, analysis:{use:true,export:true}, compare:{use:true}, serverTeams:{use:true}, monitor:{use:true},
       teamQuery:{receive:true,personal:true,capture:true,uploadCloud:true,share:true}, command:{receive:true,issue:true},
       sandbox:{use:true,winPush:true}, allianceData:{use:true}, downloads:{use:true}, road:{use:true}, memberFile:{use:true}, overlay:{teamFloating:true,battleMonitor:true,commandOrders:true,coordPanel:true,roadReport:true,sandbox:true,exchange:true} },
  5: { simulator:{use:true}, analysis:{use:true,export:true}, compare:{use:true}, serverTeams:{use:true}, monitor:{use:true},
       teamQuery:{receive:true,personal:true,capture:true,uploadCloud:true,share:true}, command:{receive:true,issue:true},
       sandbox:{use:true,winPush:true}, allianceData:{use:true}, downloads:{use:true}, road:{use:true}, memberFile:{use:true}, overlay:{teamFloating:true,battleMonitor:true,commandOrders:true,coordPanel:true,roadReport:true,sandbox:true,exchange:true} },
  6: { simulator:{use:true}, analysis:{use:true,export:true}, compare:{use:true}, serverTeams:{use:true}, monitor:{use:true},
       teamQuery:{receive:true,personal:true,capture:true,uploadCloud:true,share:true}, command:{receive:true,issue:true},
       sandbox:{use:true,winPush:true}, allianceData:{use:true}, downloads:{use:true}, road:{use:true}, memberFile:{use:true}, overlay:{teamFloating:true,battleMonitor:true,commandOrders:true,coordPanel:true,roadReport:true,sandbox:true,exchange:true} },
};
function _mergePerms(base, override) {
  const out = JSON.parse(JSON.stringify(base || {}));
  for (const fid in (override || {})) {
    const f = override[fid]; if (!out[fid]) out[fid] = {};
    for (const oid in f) out[fid][oid] = f[oid];
  }
  return out;
}
function loadFeaturePerms() {
  const saved = getSetting('feature_permissions', null);
  const out = {};
  for (const lv of TIER_ORDER) out[lv] = _mergePerms(DEFAULT_FEATURE_PERMS[lv] || DEFAULT_FEATURE_PERMS[0], saved && saved[lv]);
  return out;
}
// 解析某等级对某功能/选项是否开放。
// 每个等级在 DEFAULT_FEATURE_PERMS 中都有一份显式默认开关；站长可在后台按等级覆盖。
// 'use' 未显式设置时，取「任一子选项开启」为可用（入口可见性跟随子功能）。
function featureAllowed(tier, featureId, optId) {
  const t = Math.max(0, Math.min(6, Number(tier) || 0));
  const map = loadFeaturePerms();
  const f = (map[t] && map[t][featureId]) || {};
  optId = optId || 'use';
  if (optId === 'use') {
    if (typeof f.use === 'boolean') return f.use;
    return Object.keys(f).some(k => f[k] === true);
  }
  return f[optId] === true;
}

// 历史档位 1（个人会员）已下线，统一折算到 0，避免老账号显示成「无会员」以外的东西
function normTier(lv) {
  const n = Number(lv) || 0;
  return Object.prototype.hasOwnProperty.call(LEGACY_TIER_MAP, n) ? LEGACY_TIER_MAP[n] : n;
}
/* ---------- 第二阶段测试（2026-11-28 起） ----------
   口径：除「站长签发」（5 执世·站长签发 / 6 掌幕·站长签发）外，
   所有账号（含新注册）一律按「掌幕·订阅」（tier 2）且永久有效处理；
   逻辑编辑器等执世专属功能不开放（isEliteTier 只认 3/5，3 专属在此期间也按 2 处理）。
   实现：读侧覆盖，不动数据库——测试结束把 on 改回 false 即还原每个人的原始等级。 */
/* 🔴 2026-12-09 全站免费：所有功能对所有人开放，会员等级/订阅体系停用。
 * 保留数据库字段与判定函数不动，只在读侧把每个账号的等级覆盖为最高可用档 3（执世），
 * 这样 tierOf→3、isEliteTier→true、所有 needTier 能力门全开。
 * 回滚：把 on 改回 false 即恢复每个人的原始等级（字段一直在，没被清）。 */
const BETA_TIER_OVERRIDE = { on: true, level: 3, keep: new Set() };
function betaTier(user) {
  if (!BETA_TIER_OVERRIDE.on || !user) return null;
  return BETA_TIER_OVERRIDE.level;
}
function tierTitle(lv) { const t = SITE_TIERS[normTier(lv)]; return t ? t.title : SITE_TIERS[0].title; }
function tierPlan(lv) { const t = SITE_TIERS[normTier(lv)]; return t ? t.plan : SITE_TIERS[0].plan; }
function tierDays(lv) { const t = SITE_TIERS[normTier(lv)]; return t ? t.days : null; }
function tierPrice(lv) { const t = SITE_TIERS[normTier(lv)]; return t ? t.price : 0; }
/* 手动收款对账：每个账号固定一个专属金额（199.00~199.99，共100个值）。
 * 用 (id*37)%100：37 与 100 互质，是 0..99 上的双射 —— 前100个账号金额两两不同，
 * 不会像普通哈希那样撞车导致两人付一样的钱分不清。同一账号每次恒定。
 * 站长收到钱后按金额即可定位付款人，配合「备注数字ID」双保险。
 * 注意：金额本身也是订单实付额，下单/展示两处必须都调本函数，保持一致。 */
function personalPrice(userId) {
  const id = Math.max(0, Number(userId) || 0);
  const n = (id * 37) % 100;                       // 0..99，双射不重复（前100个id）
  return Math.round((199 + n / 100) * 100) / 100; // 199.00 .. 199.99
}
/* 订阅ID（5位，固定不变）：用户付款备注这个 ID，站长据此在会员分发系统里精确定位账号。
 * 用 id→[10000,99999] 的双射（137 与 90000 互质），不写库、不需要补列、不会撞号；
 * 只要账号 id 不变，订阅ID就永远不变，重装/换设备也不变。 */
const SUB_ID_BASE = 10000;
const SUB_ID_SPAN = 90000;
function subscriptionIdOf(userId) {
  const id = Math.max(1, Math.floor(Number(userId) || 0));
  return String(SUB_ID_BASE + ((id * 137 + 4567) % SUB_ID_SPAN));
}
function tierLabel(lv) {
  const t = SITE_TIERS[normTier(lv)];
  if (!t) return '无会员';
  return t.title + ' · ' + t.plan;
}
/* ---------- 能力判定（唯一入口，别处不要再写 tier >= N） ----------
   tier 数值已经不代表权限高低：4 是掌幕级但比 3 大，6 是掌幕级但比 5 大。
   ELITE = 执世级（逻辑编辑器 / 联合指挥 / 战场沙盘 / @全体）
   CORE  = 掌幕级（含执世，绑定同盟、云端上传等） */
function isEliteTier(lv) { return ELITE_TIERS.has(normTier(lv)); }
function isCoreTier(lv) {
  const n = normTier(lv);
  return CORE_TIERS.has(n) || ELITE_TIERS.has(n);
}
// 跨档比较用的权重（付费档 40 > 签发掌幕 26 > 测试 22 > 订阅 20）
const TIER_RANK = { 0: 0, 2: 20, 4: 22, 6: 26, 3: 40, 5: 50 };
function tierRank(lv) { const n = normTier(lv); return TIER_RANK[n] == null ? 0 : TIER_RANK[n]; }
function bindCapacityOf(lv) { return TIER_BIND[lv] || TIER_BIND[0]; }
// 官位高低是站内约定（君主/盟主 → 三公 → 将军号 → 九卿 → 指挥 → 团级 → 成员），要调只改这一张表
const RANK_WEIGHT = {
  '君主': 100, '盟主': 96, '丞相': 92, '副盟主': 88,
  '太尉': 84, '司徒': 82, '司空': 80,
  '车骑将军': 78, '卫将军': 76, '左将军': 74, '右将军': 74, '前将军': 72, '后将军': 72,
  '太常': 70, '光禄勋': 68, '卫尉': 66, '庭尉': 64, '廷尉': 64, '大司农': 62, '少府': 60,
  '指挥': 56, '官员': 54, '团长': 48, '团代表': 44, '成员': 10
};
const GAME_ID_COOLDOWN_DAYS = 60;
// 游戏名称：每 50 天只能改一次（站长不限）
const GAME_NAME_COOLDOWN_DAYS = 50;
function rankWeight(r) { return RANK_WEIGHT[String(r || '').trim()] || 0; }

/* 【2026-11-21】游戏官职 → 站内官职。
 * 游戏里「cmd 3686 union[6]」给的是编号（offices.js），玩家主页里的 office 已经是中文名。
 * 站内官职表只认自己那一套名字，这里做一次翻译；没登记的官职按「官员」处理（有管理权）。 */
const GAME_OFFICE_RANK = {
  '君主': '君主', '盟主': '君主', '国主': '君主',
  '副盟主': '副盟主', '副君主': '副盟主',
  '丞相': '丞相', '司徒': '司徒', '司空': '司徒', '太尉': '司徒',
  '官员': '官员', '大司农': '官员', '太常': '官员', '光禄勋': '官员',
  '卫尉': '官员', '庭尉': '官员', '廷尉': '官员', '少府': '官员',
  '指挥官': '指挥', '指挥': '指挥',
  '车骑将军': '指挥', '卫将军': '指挥', '左将军': '指挥', '右将军': '指挥',
  '前将军': '指挥', '后将军': '指挥',
  '团长': '团长', '团代表': '团代表'
};
/** 游戏官职名 → 站内官职名；不认识的官职一律当「官员」（有官职 = 有管理权） */
function officeToRank(office) {
  const o = String(office || '').trim();
  if (!o) return '';
  if (GAME_OFFICE_RANK[o]) return GAME_OFFICE_RANK[o];
  if (o === '成员' || o === '平民' || o === '无' || o === '在野') return '';
  if (RANK_WEIGHT[o]) return o;
  return '官员';
}
/** 这个官职算不算「有官职」（空 / 成员 / 平民 都不算） */
function isOfficeTitle(office) {
  return !!officeToRank(office);
}
// 会员有效期：member_expire_at 为空 = 永久；有值且已过 = 按「无会员」处理（惰性过期）
function tierExpired(user) {
  const bt = betaTier(user);          // 测试期（非站长签发）一律视为永久有效
  if (bt != null) return false;
  const at = String((user && user.member_expire_at) || '').trim();
  return !!at && at <= now();
}
function tierOf(user) {
  if (!user) return 0;
  const bt = betaTier(user);          // 第二阶段测试：非站长签发全员按掌幕·订阅
  if (bt != null) return bt;
  const lv = normTier(Number(user.member_level) || 0);
  if (!lv || tierExpired(user)) return 0;
  return lv;
}
/* 注册礼：掌幕 7 天，先挂账，首页/订阅页点「激活」才写入会员等级并开始计时。
   字段：users.gift_level / gift_days / gift_granted_at / gift_activated_at */
function giftState(user) {
  if (!user) return { pending: false, level: 0, days: 0, label: '', grantedAt: '', activatedAt: '' };
  const lv = Number(user.gift_level) || 0;
  const days = Number(user.gift_days) || 0;
  const activatedAt = String(user.gift_activated_at || '').trim();
  const pending = lv > 0 && days > 0 && !activatedAt;
  return {
    pending, level: lv, days,
    label: lv ? tierLabel(lv) : '',
    grantedAt: user.gift_granted_at || '',
    activatedAt,
  };
}
/* 激活注册礼：等级取「当前等级」与「礼包等级」中更高的一档，天数叠加到现有到期时间上。
   已激活过 / 没有礼包 → 返回 already 状态，不重复发放。 */
function activateGift(userId) {
  const u = q.get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!u) throw new Error('账号不存在');
  const g = giftState(u);
  if (!g.pending) return { ok: false, already: true, gift: g, user: u };
  const baseExpire = tierExpired(u) ? now() : (String(u.member_expire_at || '').trim() || '');
  const addFrom = baseExpire || now();
  const newExpire = addDaysText(addFrom, g.days);
  const curLv = tierOf(u);
  const nextLv = Math.max(curLv, g.level);
  q.run('UPDATE users SET member_level = ?, member_expire_at = ?, gift_activated_at = ? WHERE id = ?',
    [nextLv, newExpire, now(), userId]);
  const after = q.get('SELECT * FROM users WHERE id = ?', [userId]);
  return { ok: true, already: false, gift: giftState(after), user: after, memberLevel: nextLv, memberExpireAt: newExpire };
}
function tierDaysLeft(user) {
  const bt = betaTier(user);          // 测试期（非站长签发）显示「长期有效」
  if (bt != null) return 0;
  const at = String((user && user.member_expire_at) || '').trim();
  if (!at) return 0;
  const t = Date.parse(at.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return 0;
  const ms = t - Date.now();
  return ms > 0 ? Math.ceil(ms / 864e5) : 0;
}
function siteLabel(user) {
  if (!user) return '同盟成员';
  if (user.platform_role === '站长') return '站长';
  const lv = tierOf(user);
  if (!lv) return user.platform_role || '同盟成员';
  return tierLabel(lv);
}
// 升级到某等级时应写入的到期时间（空 = 永久）
// permanent=true 时站长显式指定永久，不再被等级默认天数覆盖（后台「天数/永久」输入）。
function tierExpiryFor(nextLevel, memberDays, cur, permanent) {
  if (permanent === true || permanent === '1' || permanent === 'true') return null;
  const d = Number(memberDays);
  if (Number.isFinite(d) && d > 0) return addDaysText(now(), d);
  // 同等级保存且原本就有有效期：保留原到期，别让「保存一次」变成自动续期
  if (nextLevel === Number(cur.member_level) && cur.member_expire_at) return cur.member_expire_at;
  const def = tierDays(nextLevel);
  if (!def) return null; // 永久（观局 / 站长签发）
  return addDaysText(now(), def);
}
// 内政图官位与系统内官位取高的那个；一样高时以游戏内为准
function pickRank(gameRank, sysRank) {
  const g = String(gameRank || '').trim();
  const s = String(sysRank || '').trim();
  if (!g) return { rank: s, from: s ? 'system' : '' };
  if (!s) return { rank: g, from: 'game' };
  return rankWeight(g) >= rankWeight(s) ? { rank: g, from: 'game' } : { rank: s, from: 'system' };
}
function permParts(user, alliance) {
  let rank = '';
  let from = '';
  if (user.platform_role === '站长') { rank = '君主'; from = 'fixed'; }
  else {
    const picked = pickRank(user.game_rank, user.alliance_rank);
    rank = picked.rank;
    from = picked.from;
  }
  const label = rank ? rankLabel(alliance, rank) : '';
  const site = siteLabel(user);
  return { site, rank: label, from, line: label ? `${site}•${label}` : site };
}
function permLineFor(user) {
  if (!user) return '';
  return permParts(user, allianceOf(user)).line;
}
// now() 存的是 UTC 的「YYYY-MM-DD HH:MM:SS」，补 Z 再解析才不会差一个时区
function addDaysText(base, days) {
  const t = Date.parse(String(base || '').trim().replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return '';
  return new Date(t + days * 864e5).toISOString().replace('T', ' ').slice(0, 19);
}
// game_id_at 为空 = 老账号或站长已放行，立刻可改
function gameIdNextChangeAt(user) {
  const base = String(user.game_id_at || '').trim();
  if (!base) return '';
  return addDaysText(base, GAME_ID_COOLDOWN_DAYS);
}
function gameIdDaysLeft(user) {
  const next = gameIdNextChangeAt(user);
  if (!next) return 0;
  const ms = Date.parse(next.replace(' ', 'T') + 'Z') - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 864e5) : 0;
}
// 游戏名称冷却（每 50 天一次）：为空 = 从没改过 / 站长已放行，立刻可改
function gameNameNextChangeAt(user) {
  const base = String(user.game_name_at || '').trim();
  if (!base) return '';
  return addDaysText(base, GAME_NAME_COOLDOWN_DAYS);
}
function gameNameDaysLeft(user) {
  const next = gameNameNextChangeAt(user);
  if (!next) return 0;
  const ms = Date.parse(next.replace(' ', 'T') + 'Z') - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 864e5) : 0;
}
function orgSummary(a) {
  if (!a) return null;
  const spec = orgSpec(a);
  const parent = a.parent_id ? allianceById(a.parent_id) : null;
  const subs = q.all('SELECT id, name, org_type, kind FROM alliances WHERE parent_id = ?', a.id);
  const pending = q.all(`SELECT m.sub_alliance_id, o.name, m.mode, o.org_type
    FROM alliance_merge m JOIN alliances o ON o.id = m.sub_alliance_id
    WHERE m.main_alliance_id = ? AND m.status = 'pending'`, a.id);
  return {
    id: a.id,
    name: a.name,
    kind: a.kind || 'main',
    orgType: orgTypeOf(a),
    orgLabel: spec.label,
    isLegion: isLegion(a),
    monarchTitle: monarchTitle(a),
    capacity: capacityOf(a),
    baseCapacity: spec.capacity,
    // 【#72】团不限人数：unlimited = true 时前端显示「不限」，不显示数字上限
    unlimited: isLegion(a),
    memberCount: memberCount(a.id),
    rankSet: rankSetOf(a),
    rankLimits: rankLimitsOf(a),
    parentId: a.parent_id || null,
    parentName: parent ? parent.name : '',
    parentIsLegion: parent ? isLegion(parent) : false,
    subs: subs.map(s => ({ id: s.id, name: s.name, orgLabel: orgSpec(s).label, memberCount: memberCount(s.id) })),
    pendingInvites: pending.map(p => ({
      id: p.sub_alliance_id, name: p.name, orgLabel: orgSpec(p).label, mode: p.mode || 'merge'
    }))
  };
}
function saveDataUrl(dataUrl, prefix) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return null;
  const m = dataUrl.match(/^data:image\/(\w+);base64,(.+)$/);
  if (!m) return null;
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const file = `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), Buffer.from(m[2], 'base64'));
  return `/uploads/${file}`;
}
/* 【2026-11-21】内政截图预上传：个人主页先传一张，申请加入同盟时可直接复用。
 * 图片落 UPLOAD_DIR（服务器本地），记录落主库；只保留最近 30 天，过期自动清。 */
const PRESHOT_DAYS = 30;
function ensureShotTables() {
  try {
    q.run(`CREATE TABLE IF NOT EXISTS preupload_shots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      path TEXT NOT NULL,
      created_at TEXT
    )`);
    q.run('CREATE INDEX IF NOT EXISTS ix_preshot_user ON preupload_shots(user_id, id)');
  } catch (e) { /* 已存在 */ }
}
function purgePreShots(userId) {
  try {
    const cut = new Date(Date.now() - PRESHOT_DAYS * 864e5).toISOString().replace('T', ' ').slice(0, 19);
    const rows = q.all('SELECT id, path FROM preupload_shots WHERE user_id = ? AND created_at < ?', userId, cut) || [];
    for (const r of rows) {
      q.run('DELETE FROM preupload_shots WHERE id = ?', r.id);
      try {
        const f = path.join(UPLOAD_DIR, path.basename(String(r.path || '')));
        if (r.path && fs.existsSync(f)) fs.unlinkSync(f);
      } catch (e) { /* 文件不在就算了 */ }
    }
  } catch (e) { /* 清不掉不影响主流程 */ }
}
function latestPreShot(userId) {
  if (!userId) return null;
  ensureShotTables();
  purgePreShots(userId);
  return q.get('SELECT * FROM preupload_shots WHERE user_id = ? ORDER BY id DESC LIMIT 1', userId) || null;
}
function shotDaysLeft(createdAt) {
  const t = new Date(String(createdAt || '').replace(' ', 'T') + 'Z').getTime();
  if (!t || isNaN(t)) return PRESHOT_DAYS;
  return Math.max(0, Math.ceil((t + PRESHOT_DAYS * 864e5 - Date.now()) / 864e5));
}

function ocrLines(raw) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (e) { list = String(list).split(/\r?\n/); }
  }
  if (!Array.isArray(list)) return [];
  return list.map(x => String(typeof x === 'string' ? x : (x && (x.text || x.line)) || '').trim())
    .filter(Boolean).slice(0, 300);
}
function flatOcr(text) {
  // OCR 常把游戏名里的分隔符「丨」识别成竖线，比对时统一去掉
  return String(text || '').replace(/[\s\u00a0|｜丨·•,，。.：:；;]/g, '');
}
// 内政截图校验：游戏名 + 数字ID + 同盟名必须同时出现在 OCR 文本里
function verifyInternalAffairs(lines, user, allianceName) {
  const joined = flatOcr(ocrLines(lines).join('\n'));
  const name = flatOcr(user && user.game_name);
  const idText = String((user && user.game_id) || '');
  const idDigits = idText.replace(/[^\d]/g, '');
  const ally = flatOcr(allianceName);
  const checks = {
    player: !!name && joined.includes(name),
    gameId: !!idDigits && (joined.includes(idDigits) || (!!idText && joined.includes(flatOcr(idText)))),
    alliance: !!ally && joined.includes(ally)
  };
  return { ok: checks.player && checks.gameId && checks.alliance, checks };
}
function pendingApplication(userId) {
  return q.get("SELECT * FROM alliance_applications WHERE user_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", userId);
}
function writeApplication(data) {
  const d = data || {};
  const existing = q.get("SELECT id FROM alliance_applications WHERE user_id = ? AND status = 'pending' AND IFNULL(alliance_name,'') = ?",
    d.user_id, d.alliance_name || '');
  if (existing) {
    q.run(`UPDATE alliance_applications SET kind = ?, alliance_id = ?, game_name = ?, game_id = ?,
      ocr_ok = ?, ocr_lines = ?, screenshot_path = ?, created_at = ? WHERE id = ?`,
      d.kind || 'join', d.alliance_id || null, d.game_name || null, d.game_id || null,
      d.ocr_ok ? 1 : 0, JSON.stringify(d.ocr_lines || []), d.screenshot_path || null, now(), existing.id);
    return existing.id;
  }
  q.run(`INSERT INTO alliance_applications
    (user_id, kind, alliance_id, alliance_name, game_name, game_id, ocr_ok, ocr_lines, screenshot_path, status, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,'pending',?)`,
    d.user_id, d.kind || 'join', d.alliance_id || null, d.alliance_name || null,
    d.game_name || null, d.game_id || null, d.ocr_ok ? 1 : 0,
    JSON.stringify(d.ocr_lines || []), d.screenshot_path || null, now());
  return q.lastInsertRowid();
}

/* 【2026-11-21】凭同盟号申请入盟（/org/join）也要落一条统一申请单：
 * 同盟管理工具里的「审批」只看 alliance_applications，两条入口各写各的表会漏掉一半申请。
 * 截图可选；有截图就跑一次内政校验，成功与否只作为给审批人的参考（ocr_ok）。 */
function createJoinApplication(user, alliance, opts) {
  const d = opts || {};
  const aid = Number(alliance && alliance.id) || 0;
  if (!user || !aid) return null;
  const lines = ocrLines(d.ocrLines || d.lines || []);
  let shot = String(d.screenshot || d.screenshotData || '').trim();
  if (shot && /^data:/.test(shot)) { try { shot = saveDataUrl(shot, 'ally'); } catch (e) { shot = null; } }
  // 【2026-11-21】没现场传图就用个人主页「预上传」的那张
  if (!shot) { const pre = latestPreShot(user.id); shot = (pre && pre.path) || null; }
  if (!shot) shot = null;
  let ocrOk = false;
  try { ocrOk = !!verifyInternalAffairs(lines, user, alliance.name).ok; } catch (e) { ocrOk = false; }
  const write = () => writeApplication({
    user_id: user.id, kind: 'join', alliance_id: aid, alliance_name: alliance.name,
    game_name: user.game_name || '', game_id: user.game_id || '',
    ocr_ok: ocrOk ? 1 : 0, ocr_lines: lines, screenshot_path: shot
  });
  const appId = DB.allianceCtx.run({ aid }, write);
  return { applicationId: appId, ocrOk, screenshot: shot };
}
// 【#72】同盟表按「请求上下文」落库，但同一个人可能在多个组织里，
// 读/写某个组织的成员行时必须显式切到那个组织的根库，否则会查到别的库的同名表。
function inOrg(aid, fn) {
  return DB.allianceCtx.run({ aid: Number(aid) || 0 }, fn);
}
function memberCount(allianceId) {
  const r = inOrg(allianceId, () => q.get('SELECT COUNT(*) AS n FROM alliance_members WHERE alliance_id = ?', Number(allianceId)));
  return (r && r.n) || 0;
}
function addAllianceMember(allianceId, user, rank) {
  return inOrg(allianceId, () => addAllianceMemberIn(allianceId, user, rank));
}
function addAllianceMemberIn(allianceId, user, rank) {
  const name = (user && user.game_name) || '';
  if (!name) return;
  q.run('INSERT OR IGNORE INTO alliance_members (alliance_id, member_name, game_id, rank, group_name, joined_at, source) VALUES (?,?,?,?,?,?,?)',
    allianceId, name, user.game_id || null, rank || '成员', '', now(), 'manual');
  q.run('UPDATE alliance_members SET rank = ?, game_id = COALESCE(?, game_id) WHERE alliance_id = ? AND member_name = ?',
    rank || '成员', user.game_id || null, allianceId, name);
  const a = allianceById(allianceId);
  // 【#72】团与同盟可以并存：加入团不动用户的同盟归属，只记 legion_id / legion_rank。
  if (a && isLegion(a)) {
    q.run('UPDATE users SET legion_id = ?, legion_rank = ? WHERE id = ?',
      allianceId, rank || '成员', user.id);
    // 还没有任何组织归属的人，主组织就落在团上
    if (!user.alliance_id) {
      q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?',
        allianceId, rank || '成员', user.id);
    }
    return;
  }
  q.run('UPDATE users SET alliance_id = ?, alliance_rank = ?, group_name = ? WHERE id = ?',
    allianceId, rank || '成员', '', user.id);
}
// 改游戏 ID / 改名要靠截图自证：数字 ID 与玩家名都得在 OCR 文本里
function verifyIdClaim(lines, gameId, gameName) {
  const joined = flatOcr(ocrLines(lines).join('\n'));
  const digits = String(gameId || '').replace(/[^\d]/g, '');
  const name = flatOcr(gameName);
  const checks = {
    gameId: !!digits && joined.includes(digits),
    player: !!name && joined.includes(name)
  };
  return { ok: checks.gameId && checks.player, checks };
}
/* 挂到已存在的组织上：先认数字 ID 再认游戏名，同一个人不会再冒出第二行成员。
   注册自报的官位只有在组织编制里、且没被已有任命顶掉时才生效，否则官位只当游戏内记录 */
function chooseJoinRank(a, currentRank, claimedRank, group, excludeMid) {
  const base = String(currentRank || '成员').trim() || '成员';
  const claimed = String(claimedRank || '').trim();
  if (!claimed || !rankSetOf(a).includes(claimed)) return base;
  if (rankWeight(claimed) <= rankWeight(base)) return base;
  if (checkRankLimit(a.id, claimed, group, excludeMid)) return base;
  return claimed;
}
function linkMember(a, user, claimedRank) {
  return inOrg(a.id, () => linkMemberIn(a, user, claimedRank));
}
function linkMemberIn(a, user, claimedRank) {
  const gid = String(user.game_id || '').trim();
  const byId = gid ? q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND game_id = ?', a.id, gid) : null;
  const m = byId || (user.game_name
    ? q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND member_name = ?', a.id, user.game_name) : null);
  const nextRank = chooseJoinRank(a, m ? m.rank : '', claimedRank, m ? m.group_name : '', m ? m.id : 0);
  // 【#72】加入团不动用户的同盟归属（团与同盟共存）；只有还没有组织归属的人才落主组织。
  const toLegion = isLegion(a);
  if (m) {
    q.run('UPDATE alliance_members SET game_id = ?, rank = ? WHERE id = ?', gid || m.game_id || null, nextRank, m.id);
    if (toLegion) {
      q.run('UPDATE users SET legion_id = ?, legion_rank = ? WHERE id = ?', a.id, nextRank, user.id);
      if (!user.alliance_id) {
        q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?', a.id, nextRank, user.id);
      }
    } else {
      q.run('UPDATE users SET alliance_id = ?, alliance_rank = ?, group_name = ? WHERE id = ?',
        a.id, nextRank, m.group_name || '', user.id);
    }
    return { rank: nextRank, matched: byId ? 'gameId' : 'name', memberId: m.id };
  }
  q.run('INSERT INTO alliance_members (alliance_id, member_name, game_id, rank, group_name, joined_at, source) VALUES (?,?,?,?,?,?,?)',
    a.id, user.game_name || '', gid || null, nextRank, '', now(), 'manual');
  if (toLegion) {
    q.run('UPDATE users SET legion_id = ?, legion_rank = ? WHERE id = ?', a.id, nextRank, user.id);
    if (!user.alliance_id) {
      q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?', a.id, nextRank, user.id);
    }
  } else {
    q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?', a.id, nextRank, user.id);
  }
  return { rank: nextRank, matched: 'new' };
}
// 成员表里认人：先认数字 ID，再认游戏名
function memberRowOf(allianceId, user) {
  const aid = Number(allianceId) || 0;
  if (!aid || !user) return null;
  return (user.game_id ? q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND game_id = ?', aid, user.game_id) : null)
    || (user.game_name ? q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND member_name = ?', aid, user.game_name) : null)
    || null;
}
// 改游戏 ID / 游戏名后，成员表里那一行要跟着走，否则考勤和名单认不出人
function repointMembership(user, nextGid, nextName) {
  const m = memberRowOf(user.alliance_id, user);
  if (!m) return false;
  q.run('UPDATE alliance_members SET game_id = ?, member_name = ? WHERE id = ?',
    String(nextGid || '').trim() || m.game_id || null, String(nextName || '').trim() || m.member_name, m.id);
  return true;
}
function parseList(text) {
  if (!text) return [];
  if (Array.isArray(text)) return text;
  try { const v = JSON.parse(text); return Array.isArray(v) ? v : String(text).split(/[,，、\s]+/).filter(Boolean); }
  catch (e) { return String(text).split(/[,，、\s]+/).filter(Boolean); }
}
function allianceTreeIds(allianceId) {
  const ids = new Set([Number(allianceId)]);
  const subs = q.all('SELECT id FROM alliances WHERE parent_id = ?', allianceId);
  // 【#72】团有两种关系：'join' = 并入同盟（成员算进同盟名单）；
  // 'coexist' = 建在同盟内部但名单独立（团与同盟共存，同一人两边各一行）。
  // 只有 join 型的下级才并入本组织的名单范围。
  const joined = new Set(q.all(
    "SELECT sub_alliance_id AS id FROM alliance_merge WHERE main_alliance_id = ? AND mode = 'join'",
    Number(allianceId)).map(r => Number(r.id)));
  subs.forEach(s => {
    const sid = Number(s.id);
    if (joined.has(sid) || !q.get('SELECT id FROM alliance_merge WHERE main_alliance_id = ? AND sub_alliance_id = ?',
      Number(allianceId), sid)) ids.add(sid);
  });
  return [...ids];
}
/**
 * 取「当前有效的成员快照行」。
 *
 * 【2026-11-28 口径变更】不再把历史快照合并进最新快照。
 * 以前：最新快照不足历史人数最多那份的一半时，把那份历史名单并进来保底，
 * 结果两次抓取的名单被揉成一份 —— 第一次抓取有、第二次已经退盟的人
 * 照样出现在最新记录里。用户明确要求：同盟上限 380 人，两次抓取的名单
 * 各自独立展示，用户自己选看哪一份；第一次有、第二次没有的人不显示。
 * 数据端侧配套改为「一次抓取 = 一个精确到分钟的新快照」
 * （capture-client/game_mapper.py `_session_snap`）。
 *
 * @param {string} [snapDate] 指定快照；不传取最新一份。返回行带 _snap（来源快照）。
 */
function effectiveTeamUserRows(snapDate) {
  let d = String(snapDate || '').trim();
  if (!d) {
    // 【2026-12-03】只认人数说得通的快照：12-03 11:40 那份 534 人是「自家 186 +
    // 别的区服 348」混出来的（union_id 跨服撞号），读 MAX 就会把两个服的人
    // 显示成同一个盟。详见 db.js latestCleanSnapDate。
    try {
      d = DB.rosterSnapDate();
    } catch (e) { /* 没有名单表 */ }
    if (!d) {
      const row = q.get('SELECT MAX(snap_date) AS d FROM team_user');
      d = (row && row.d) || '';
    }
  }
  if (!d) return [];
  return q.all('SELECT * FROM team_user WHERE snap_date = ?', d)
    .map(r => normPower(Object.assign({ _snap: d }, r)));
}

/**
 * 势力值兜底归一化。
 * 2026-11-03 事故：数据端把协议里的定点数（11105801）直接当势力值写进库，
 * 页面就成了「势力值 1110 万」。真实势力值 0~5 万，超过 20 万一定是定点数。
 * 读出来时就地修正，老数据不用等下一次数据获取也能显示正常。
 */
function normPower(row) {
  const p = Number(row && row.power);
  if (!Number.isFinite(p) || p <= 0) return row;
  if (p > 200000) row.power = p < 2000000000 ? Math.floor(p / 1000) : 0;
  return row;
}

function latestTeamUsers() {
  return effectiveTeamUserRows();
}
// 数据获取成员快照的概况：考勤工具可以不按系统名单、直接按这份快照点名
function snapRosterInfo() {
  const rows = effectiveTeamUserRows();
  // 快照日期与行数据必须同源：以前这里单独读 MAX(snap_date)，行是干净快照、
  // 日期却是混合快照（534 人那份），考勤点名会以为「这次抓了 534 人」。
  const snapDate = (rows[0] && rows[0]._snap) || '';
  const byName = new Map(rows.map(r => [r.name, r.group_name || '']));
  return {
    snapDate,
    count: byName.size,
    groups: [...new Set([...byName.values()])].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-CN')),
  };
}
function deriveMemberStats(allianceId) {
  const scope = allianceTreeIds(allianceId);
  const marks = scope.map(() => '?').join(',');
  const rows = q.all(`SELECT * FROM alliance_members WHERE alliance_id IN (${marks})`, ...scope);
  const manual = new Map(q.all(`SELECT * FROM member_files WHERE alliance_id IN (${marks})`, ...scope).map(r => [r.member_name, r]));
  const tu = new Map(latestTeamUsers().map(r => [r.name, r]));
  const flipRows = q.all(
    `SELECT attack_name AS name, COUNT(*) AS n FROM battle_report_other
      WHERE result IN (2,3,5,18) AND IFNULL(attack_name,'') <> ''
      GROUP BY attack_name`);
  const flips = new Map(flipRows.map(r => [r.name, Number(r.n) || 0]));
  const siegeRows = q.all(
    `SELECT attack_name AS name, COUNT(*) AS n FROM battle_report
      WHERE IFNULL(attack_name,'') <> '' GROUP BY attack_name`);
  const sieges = new Map(siegeRows.map(r => [r.name, Number(r.n) || 0]));
  const roads = new Map(q.all(`SELECT member_name, COUNT(*) AS n FROM road_reports WHERE alliance_id IN (${marks}) GROUP BY member_name`, ...scope)
    .map(r => [r.member_name, Number(r.n) || 0]));
  // 本赛季翻地：只统计赛季起点之后的占地战报（翻地是赛季累计口径）
  const ss = seasonStart();
  const seasonFlips = new Map(q.all(
    `SELECT attack_name AS name, COUNT(*) AS n FROM battle_report_other
      WHERE result IN (2,3,5,18) AND IFNULL(attack_name,'') <> '' AND IFNULL(time_str,'') >= ?
      GROUP BY attack_name`, ss).map(r => [r.name, Number(r.n) || 0]));
  // 本赛季武勋：周账累计 + 当前周战功（游戏里周一清零，周账负责补齐）
  const seasonWu = seasonWuMap(allianceId);
  return rows.map(m => {
    const mf = manual.get(m.member_name) || {};
    const t = tu.get(m.member_name) || {};
    return {
      id: m.id,
      alliance_id: m.alliance_id,
      name: m.member_name,
      rank: m.rank || '成员',
      group: m.group_name || t.group_name || '',
      subGroup: m.sub_group || '',
      // 【2026-11-27 口径修正】游戏改版后 team_user.contribute_week 存的是「本周贡献」
      // （捐献，量级 20万+），真正的武勋在 wu 列（量级 几千，与游戏界面一致）。
      // weekWu 回归「周武勋」本义；本周贡献单开 weekContrib 字段。
      weekWu: Number(t.wu) || 0,
      weekContrib: Number(t.contribute_week) || 0,
      coord: String(t.pos || ''),
      flipped: mf.flipped != null ? mf.flipped : (flips.get(m.member_name) || 0),
      wu: mf.wu != null ? mf.wu : (Number(t.wu) || 0),
      seasonFlipped: seasonFlips.get(m.member_name) || 0,
      seasonWu: seasonWu.get(m.member_name) || 0,
      roadTasks: mf.road_tasks != null ? mf.road_tasks : (roads.get(m.member_name) || 0),
      siegeCount: mf.siege_count != null ? mf.siege_count : (sieges.get(m.member_name) || 0),
      selfNote: mf.self_note || '',
      intro: mf.intro || ''
    };
  });
}

/* ============================ 成员页取数口径 ============================
 * 【2026-12-04】成员页改为「以本盟最近一次上报的名单快照为准」，在下一次上报前固定不变。
 *
 * 为什么必须改（线上两个症状同源）：
 *   ① 「同盟成员名单获取不到」——抓到的名单进的是 `team_user`，而成员页原来只读
 *      `alliance_members`（系统内手工录入/审批表）。一个从没手工录过人的盟，
 *      `alliance_members` 只有 1 行（君主），页面自然「什么都看不到」，
 *      但库里其实躺着 1278 行、6 份快照。用户看到的「抓不到」是**读错表**，不是没数据。
 *   ② 「短暂显示我是天上人间的成员」——`alliance_members` 是按家族树 IN 取的，
 *      而同一份库文件里会躺着别的盟的行（实测 aid=8 漢丨建宁中兴 的两行落在
 *      aid=22 倾丨天上人间 的库里），IN 一查就把别人盟的人带出来。
 *
 * 现在的口径：
 *   - 快照是「本盟这次抓的」，天然按盟隔离，不会带出别盟成员；
 *   - `alliance_members` 降级为**按名字增强**（rank/统计/备注），不再决定「有哪些人」；
 *   - 快照日期选中后不再变，直到数据端下一次上报 → 「在下一次上报前固定」；
 *   - 已登记但这次没抓到的人仍然保留并标 `notInSnap`，避免人数忽然变少被当成丢数据。
 */
function membersFromSnapshot(allianceId, base) {
  /* 【2026-12-04】按用户口径取「刚刚上报的那一份」，然后固定到下一次上报：
   * 直接取最新 snap_date，不再用「≥最干净快照 85%」去挑一份更早更大的。
   * 挑最大份会让页面在 187/294/336 之间来回跳，看起来像「名单乱」。
   * 人数明显少于历史（< 50%）时只加 partial 标记，交给界面提示，不偷偷换一份。 */
  let snap = '';
  try {
    const r = DB.allA(allianceId,
      `SELECT snap_date AS d FROM team_user WHERE IFNULL(snap_date,'') <> ''
        GROUP BY snap_date ORDER BY snap_date DESC LIMIT 1`) || [];
    snap = String((r[0] && r[0].d) || '');
  } catch (e) { snap = ''; }
  if (!snap) return null;
  let rows = [];
  try {
    rows = DB.allA(allianceId,
      'SELECT name, role_id, group_name, wu, contribute_week, pos FROM team_user WHERE snap_date = ?',
      [snap]) || [];
  } catch (e) { return null; }
  if (!rows.length) return null;
  let maxN = 0;
  try {
    const m = DB.allA(allianceId,
      `SELECT COUNT(*) AS n FROM team_user WHERE IFNULL(snap_date,'') <> ''
        GROUP BY snap_date ORDER BY n DESC LIMIT 1`) || [];
    maxN = Number((m[0] && m[0].n) || 0);
  } catch (e) { maxN = 0; }
  const partial = maxN > 0 && rows.length < maxN * 0.5;

  const byName = new Map();
  for (const m of (base || [])) {
    const k = String(m && m.name || '').trim();
    if (k) byName.set(k, m);
  }
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    const nm = String(r.name || '').trim();
    if (!nm || seen.has(nm)) continue;
    seen.add(nm);
    const b = byName.get(nm);
    if (b) {
      // 已登记：保留人工口径（段位/统计/备注），只把快照里的游戏侧信息补进去
      out.push(Object.assign({}, b, {
        group: b.group || r.group_name || '',
        roleId: String(r.role_id || ''),
        fromSnapshot: true, snapDate: snap,
      }));
    } else {
      // 只在上报里出现：按成员渲染，id 置空表示「尚未登记」
      out.push({
        id: null, alliance_id: allianceId, name: nm, rank: '成员',
        group: r.group_name || '', subGroup: '',
        weekWu: Number(r.wu) || 0, weekContrib: Number(r.contribute_week) || 0,
        coord: String(r.pos || ''), flipped: 0, wu: Number(r.wu) || 0,
        seasonFlipped: 0, seasonWu: 0, roadTasks: 0, siegeCount: 0,
        selfNote: '', intro: '', roleId: String(r.role_id || ''),
        fromSnapshot: true, snapDate: snap, onlyInSnap: true,
      });
    }
  }
  for (const m of (base || [])) {
    const nm = String(m && m.name || '').trim();
    if (nm && !seen.has(nm)) {
      out.push(Object.assign({}, m, { fromSnapshot: false, snapDate: snap, notInSnap: true }));
    }
  }
  // 这一份是不是「明显没抓全」（低于历史最多的一半）：只做标记，不替换数据。
  if (partial) for (const r of out) r.partial = true;
  return out;
}

/* ============================== 网页自定义分组 ==============================
 * 与游戏内「团名」完全独立：游戏分组是数据获取同步来的，网页分组是站内自建的一套标签。
 * 一个成员可以同时属于多个网页分组（开荒进度这类场景需要多标签并存）。
 */
function webGroupRows(allianceId) {
  const scope = allianceTreeIds(allianceId);
  const marks = scope.map(() => '?').join(',');
  const groups = q.all(`SELECT * FROM web_groups WHERE alliance_id IN (${marks}) ORDER BY sort_order, id`, ...scope);
  if (!groups.length) return [];
  const gids = groups.map(g => g.id);
  const mmarks = gids.map(() => '?').join(',');
  const members = q.all(`SELECT group_id, member_name FROM web_group_members WHERE group_id IN (${mmarks})`, ...gids);
  const byGid = new Map();
  for (const m of members) {
    if (!byGid.has(m.group_id)) byGid.set(m.group_id, []);
    byGid.get(m.group_id).push(m.member_name);
  }
  return groups.map(g => ({
    id: g.id,
    name: g.name,
    color: g.color || '#3b82f6',
    note: g.note || '',
    sortOrder: Number(g.sort_order) || 0,
    createdAt: g.created_at,
    members: (byGid.get(g.id) || []).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  }));
}

/** 成员名 → 网页分组名数组 */
function webGroupIndex(allianceId) {
  const idx = new Map();
  for (const g of webGroupRows(allianceId)) {
    for (const m of g.members) {
      if (!idx.has(m)) idx.set(m, []);
      idx.get(m).push(g.name);
    }
  }
  return idx;
}

/** 分组筛选值的统一解析：'g:游戏分组' / 'w:网页分组ID' */
function parseGroupSel(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
  const game = [], web = [];
  for (const item of list) {
    const v = String(item || '').trim();
    if (!v) continue;
    if (v.startsWith('g:')) game.push(v.slice(2));
    else if (v.startsWith('w:')) web.push(Number(v.slice(2)));
  }
  return { game, web };
}

/** 解析分组筛选时所属的同盟：前端显式传 aid，站长可以筛选任意同盟 */
function selAllianceId(req) {
  const raw = req.query.aid !== undefined ? req.query.aid : req.query.allianceId;
  const n = Number(raw);
  if (n) return n;
  return Number(req.user && req.user.alliance_id) || 0;
}

/** 把 'w:分组ID' 解析成网页分组名数组 */
function webSelNames(aid, sel) {
  if (!aid || !sel.web.length) return [];
  return webGroupRows(aid).filter(g => sel.web.includes(g.id)).map(g => g.name);
}

/** 判断某成员是否命中分组筛选（未选 = 全部命中） */
function memberInSel(name, gameGroup, webNames, sel) {
  if (!sel || (!sel.game.length && !sel.web.length)) return true;
  if (sel.game.length && !sel.game.includes(String(gameGroup || ''))) return false;
  if (sel.web.length) {
    const mine = webNames || [];
    if (!sel.web.some(gid => mine.includes(gid))) return false;
  }
  return true;
}

/** 全站统一的分组下拉选项：游戏分组 + 网页自定义分组 */
function groupOptions(allianceId) {
  const scope = allianceTreeIds(allianceId);
  const marks = scope.map(() => '?').join(',');
  const gameRows = q.all(`SELECT DISTINCT group_name FROM alliance_members WHERE alliance_id IN (${marks})
    AND IFNULL(group_name,'') <> ''`, ...scope);
  const snapRows = q.all("SELECT DISTINCT group_name FROM team_user WHERE IFNULL(group_name,'') <> ''");
  const game = [...new Set([...gameRows.map(r => r.group_name), ...snapRows.map(r => r.group_name)])].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const web = webGroupRows(allianceId).map(g => ({ id: g.id, name: g.name, color: g.color, count: g.members.length }));
  return { game, web };
}

/* ============================== 赛季口径 ============================== */
/** 赛季起点：优先取管理工具配置的赛季起始日，其次取最早的成员快照日期 */
function seasonStart() {
  const cfg = q.get("SELECT value FROM site_settings WHERE key = 'seasonStart'");
  if (cfg && cfg.value) {
    const v = String(cfg.value).replace(/"/g, '').trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v + ' 00:00:00';
  }
  const d = q.get('SELECT MIN(snap_date) AS d FROM team_user');
  if (d && d.d) return String(d.d).slice(0,  10) + ' 00:00:00';
  return '0000-01-01 00:00:00';
}

/** ISO 周键：2026-W44 */
function weekKeyOf(dateStr) {
  const d = new Date(String(dateStr).slice(0, 10) + 'T00:00:00');
  if (isNaN(d.getTime())) return '';
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const fDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - fDayNum + 3);
  const week = 1 + Math.round((t - firstThursday) / (7 * 86400000));
  return t.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
}

/* ============================== 站内通知 ============================== */
function pushNotification(userId, kind, title, body, payload) {
  try {
    q.run('INSERT INTO user_notifications (user_id, kind, title, body, payload, created_at) VALUES (?,?,?,?,?,?)',
      Number(userId), kind || 'level', title || '', body || '',
      payload ? JSON.stringify(payload) : null, now());
  } catch (e) { /* 通知写失败不影响主流程 */ }
}

/* ============================== 操作审计 ============================== */
/**
 * 记一条操作审计。
 * @param {object} req      express 请求对象（取 req.user / req.ip）
 * @param {string} action   动作标识，如 'level_grant' / 'battle_delete' / 'group_update'
 * @param {object} o        { targetType, targetId, targetName, detail, allianceId }
 */
function audit(req, action, o) {
  try {
    const opt = o || {};
    const u = (req && req.user) || {};
    q.run(`INSERT INTO audit_log
        (user_id, username, action, target_type, target_id, target_name, detail, ip, alliance_id, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`,
      u.id != null ? Number(u.id) : null,
      u.username || (req && req.user && req.user.nickname) || null,
      String(action || 'unknown'),
      opt.targetType || null,
      opt.targetId != null ? String(opt.targetId) : null,
      opt.targetName || null,
      opt.detail ? (typeof opt.detail === 'string' ? opt.detail : JSON.stringify(opt.detail)) : null,
      (req && req.ip) ? String(req.ip).replace(/^::ffff:/, '') : null,
      opt.allianceId != null ? Number(opt.allianceId) : (u.alliance_id != null ? Number(u.alliance_id) : null),
      now());
  } catch (e) { /* 审计写失败不能挡住业务操作 */ }
}

/** 审计查询：支持按动作类型、用户、对象过滤 + 分页 */
function queryAudit(o) {
  const opt = o || {};
  const where = [];
  const params = [];
  if (opt.action) { where.push('action = ?'); params.push(String(opt.action)); }
  if (opt.userId) { where.push('user_id = ?'); params.push(Number(opt.userId)); }
  if (opt.targetType) { where.push('target_type = ?'); params.push(String(opt.targetType)); }
  if (opt.keyword) {
    where.push('(username LIKE ? OR target_name LIKE ? OR detail LIKE ? OR action LIKE ?)');
    const k = '%' + String(opt.keyword) + '%';
    params.push(k, k, k, k);
  }
  if (opt.from) { where.push('created_at >= ?'); params.push(String(opt.from)); }
  if (opt.to) { where.push('created_at <= ?'); params.push(String(opt.to)); }
  const w = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  const page = Math.max(0, Number(opt.page) || 0);
  const size = Math.min(200, Math.max(10, Number(opt.size) || 50));
  const total = Number((q.get(`SELECT COUNT(*) AS c FROM audit_log ${w}`, params) || {}).c || 0);
  const rows = q.all(`SELECT * FROM audit_log ${w} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, size, page * size]);
  return { content: rows, totalElements: total, totalPages: Math.ceil(total / size), number: page, size };
}

/** 审计动作清单（后台筛选下拉用） */
function auditActions() {
  return q.all('SELECT action, COUNT(*) AS c FROM audit_log GROUP BY action ORDER BY c DESC')
    .map(r => ({ action: r.action, count: Number(r.c) }));
}

/* ============================== 初始化 ============================== */
/* ===== 【2026-11-18】同盟建立者 / 重名改造 =====
 * 需求：加入同盟免会员、凭同盟号唯一标识、允许重名、首个绑定者为建立者、建立者可任命审核员。
 * 底层 alliances.name 历史上带 UNIQUE 约束，重名必须去掉它；但直接改 CREATE TABLE 对老库无效，
 * 故这里做一次幂等迁移：当发现 name 上仍有唯一索引时，重建表（保留全部列/数据），
 * 只保留 public_id 唯一。同盟号由 account_system.ensurePublicId 保证唯一，作为对外唯一标识。
 */
const ALLIANCE_COLS = [
  'id','name','kind','parent_id','merged_view','created_by','created_at','org_type',
  'union_id','game_union_name','display_alias','name_locked','sync_enabled','public_id','founder_id'
];
function ensureAllianceNameNotUnique() {
  let idx = [];
  try { idx = q.all("PRAGMA index_list('alliances')") || []; } catch (e) { return; }
  // origin='u' 且不是主键的那个唯一索引就是 name 的 autoindex；public_id 是 origin='c'
  const nameUnique = idx.find(x => Number(x.unique) === 1 && x.origin === 'u');
  if (!nameUnique) return;   // 已迁移过
  console.log('[migrate] 去除 alliances.name 唯一约束（允许同盟重名）…');
  try {
    q.run('BEGIN TRANSACTION');
    q.run('ALTER TABLE alliances RENAME TO alliances_old_nameuq');
    // 新表不带 name UNIQUE；founder_id 一并带入（老库这一步之前可能还没 ALTER，见下方兜底）
    q.run(`CREATE TABLE alliances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      kind TEXT DEFAULT 'main',
      parent_id INTEGER,
      merged_view INTEGER DEFAULT 1,
      created_by INTEGER,
      created_at TEXT,
      org_type TEXT DEFAULT 'alliance',
      union_id INTEGER,
      game_union_name TEXT,
      display_alias TEXT,
      name_locked INTEGER DEFAULT 0,
      sync_enabled INTEGER DEFAULT 1,
      public_id TEXT,
      founder_id INTEGER
    )`);
    const colList = ALLIANCE_COLS.filter(c => c !== 'founder_id');
    q.run(`INSERT INTO alliances (${colList.join(',')})
           SELECT ${colList.join(',')} FROM alliances_old_nameuq`);
    q.run('DROP TABLE alliances_old_nameuq');
    q.run('CREATE UNIQUE INDEX IF NOT EXISTS ix_alliance_public_id ON alliances(public_id)');
    q.run('CREATE INDEX IF NOT EXISTS ix_alliance_union_id ON alliances(union_id)');
    q.run('COMMIT');
    console.log('[migrate] alliances.name 唯一约束已去除，public_id 仍唯一');
  } catch (e) {
    try { q.run('ROLLBACK'); } catch (e2) {}
    console.warn('[migrate] 去除 name 唯一约束失败（保留原状，功能降级为不可重名）:', e.message);
  }
}

// 首个绑定/创建该同盟的人自动成为建立者；已设置则不覆盖。
function ensureFounder(allianceId, userId) {
  if (!allianceId || !userId) return;
  try {
    q.run('UPDATE alliances SET founder_id = ? WHERE id = ? AND (founder_id IS NULL OR founder_id = 0)',
      [Number(userId), Number(allianceId)]);
  } catch (e) {}
}
// 建立者本人，或建立者任命的审核员；站长恒有权限。
function isFounderOrReviewer(user, allianceId) {
  if (!user) return false;
  if (user.platform_role === '站长') return true;
  const aid = Number(allianceId);
  if (q.get('SELECT id FROM alliances WHERE id = ? AND founder_id = ?', [aid, Number(user.id)])) return true;
  if (q.get('SELECT id FROM alliance_reviewers WHERE alliance_id = ? AND user_id = ?', [aid, Number(user.id)])) return true;
  return false;
}

/* ===== 【2026-11-21】「站内ID」才是唯一标识 =====
 * 需求：网站内游戏名称、游戏 ID 都允许重复（同名同 ID 多开、买号转手很常见），
 * 抢注申诉整套去掉。users.game_id 历史上带 UNIQUE，必须重建表才能去掉；
 * 这里做一次幂等迁移：只在检测到 game_id 上仍有唯一索引时重建，保留全部列与数据。
 * 注意：username 的唯一约束保持不动。
 */
function ensureGameIdNotUnique() {
  let idx = [];
  try { idx = q.all("PRAGMA index_list('users')") || []; } catch (e) { return; }
  let gameIdUnique = false;
  for (const x of idx) {
    if (Number(x.unique) !== 1 || x.origin !== 'u') continue;
    let cols = [];
    try { cols = q.all("PRAGMA index_info('" + String(x.name).replace(/'/g, "''") + "')") || []; } catch (e) { cols = []; }
    if (cols.length === 1 && cols[0].name === 'game_id') gameIdUnique = true;
  }
  if (!gameIdUnique) return;   // 已迁移过
  console.log('[migrate] 去除 users.game_id 唯一约束（允许游戏名称 / 游戏ID重复）…');
  try {
    const row = q.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'");
    const ddl = String((row && row.sql) || '');
    if (!ddl) throw new Error('读不到 users 建表语句');
    let next = ddl
      .replace(/^(CREATE\s+TABLE\s+)(IF\s+NOT\s+EXISTS\s+)?["'`]?users["'`]?/i, '$1users_uq_tmp')
      .replace(/game_id\s+TEXT\s+UNIQUE\s+NOT\s+NULL/i, 'game_id TEXT NOT NULL')
      .replace(/game_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i, 'game_id TEXT NOT NULL');
    if (next === ddl || !/users_uq_tmp/i.test(next)) throw new Error('建表语句中没有可改写的唯一约束');
    q.run('BEGIN TRANSACTION');
    q.run(next);
    q.run('INSERT INTO users_uq_tmp SELECT * FROM users');
    q.run('DROP TABLE users');
    q.run('ALTER TABLE users_uq_tmp RENAME TO users');
    q.run('COMMIT');
    console.log('[migrate] users.game_id 唯一约束已去除，username 仍唯一');
  } catch (e) {
    try { q.run('ROLLBACK'); } catch (e2) {}
    console.warn('[migrate] 去除 game_id 唯一约束失败（保留原状，功能降级为不可重复）:', e.message);
  }
}

function init() {
  for (const sql of TABLES) q.run(sql);
  // 【2026-11-21】游戏名称 / 游戏ID 允许重复：先去 users.game_id 唯一约束
  ensureGameIdNotUnique();
  // 【重名改造】老库补 founder_id 列（新表已含），再去 name 唯一约束
  try { q.run('ALTER TABLE alliances ADD COLUMN founder_id INTEGER'); } catch (e) {}
  ensureAllianceNameNotUnique();
  // 绑定表（#71 数据获取绑定同盟）建表 —— 下面的建立者回填要读它，必须先建好
  ensureBindTables();
  // 历史盟没有建立者：用 created_by 兜底；再没有就用该盟最早绑定的用户
  try {
    q.run(`UPDATE alliances SET founder_id = created_by
           WHERE (founder_id IS NULL OR founder_id = 0) AND created_by IS NOT NULL AND created_by > 0`);
    q.run(`UPDATE alliances SET founder_id = (
             SELECT user_id FROM user_alliance_bindings WHERE alliance_id = alliances.id ORDER BY id ASC LIMIT 1)
           WHERE founder_id IS NULL OR founder_id = 0`);
  } catch (e) {}
  // 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段
  try { q.run('ALTER TABLE alliance_members ADD COLUMN sub_group TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE alliance_members ADD COLUMN source TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE alliances ADD COLUMN org_type TEXT DEFAULT \'alliance\''); } catch (e) {}
  // 【2026-11-19 同盟数据库管理器】合并开关 + 跨盟数据拦截开关，两个都不带 DEFAULT：
  // 带 DEFAULT 会让历史盟直接变成「已合并 / 已拦截」，必须由用户显式打开。
  // 全新库（第一次装）时 db.js 的 COLUMN_ADDITIONS 跑在建表之前，ALTER 全部静默失败，
  // 于是 alliances 缺 union_id / game_union_name，绑定同盟直接报 "no such column"。
  // 这里按名字兜底补一遍（老库已有这些列，ALTER 会报错并被忽略）。
  for (const [col, type] of [['union_id', 'INTEGER'], ['game_union_name', 'TEXT'],
    ['display_alias', 'TEXT'], ['name_locked', 'INTEGER'], ['sync_enabled', 'INTEGER']]) {
    try { q.run(`ALTER TABLE alliances ADD COLUMN ${col} ${type}`); } catch (e) { /* 已存在 */ }
  }
  try { q.run('ALTER TABLE alliances ADD COLUMN data_root_id INTEGER'); } catch (e) {}
  try { q.run('ALTER TABLE alliances ADD COLUMN data_strict INTEGER'); } catch (e) {}
  // 跨盟数据拦截默认开启：只对「已掌握游戏官方盟名」的盟生效（alliance_scope 里判定），
  // 没绑定过游戏同盟的历史盟不会因此丢数据。
  try { q.run('UPDATE alliances SET data_strict = 1 WHERE data_strict IS NULL'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN game_rank TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN member_level INTEGER DEFAULT 0'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN member_expire_at TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN game_id_at TEXT'); } catch (e) {}
  // 游戏名称冷却：每 50 天只能改一次（站长不限）
  try { q.run('ALTER TABLE users ADD COLUMN game_name_at TEXT'); } catch (e) {}
  // 注册礼（掌幕 7 天，待激活）：gift_level/gift_days/gift_granted_at 挂账，gift_activated_at 为激活时间
  try { q.run('ALTER TABLE users ADD COLUMN gift_level INTEGER DEFAULT 0'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN gift_days INTEGER DEFAULT 0'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN gift_granted_at TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN gift_activated_at TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN email TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE users ADD COLUMN avatar_path TEXT'); } catch (e) {}
  // 数字ID状态：verified 正常 / pending 抢注申诉中（功能照常）/ empty 空数字（功能受限）
  try { q.run("ALTER TABLE users ADD COLUMN game_id_status TEXT DEFAULT 'verified'"); } catch (e) {}
  // 申诉中的目标数字ID（pending 时用户还没拿到它，故 game_id 先留空，避免破坏唯一性）
  try { q.run('ALTER TABLE users ADD COLUMN game_id_claim TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE alliance_members ADD COLUMN web_group_id INTEGER'); } catch (e) {}
  // 【#72 团改版】额外所属的团：主组织（alliance_id）与团（legion_id）可以并存
  try { q.run('ALTER TABLE users ADD COLUMN legion_id INTEGER'); } catch (e) {}
  try { q.run("ALTER TABLE users ADD COLUMN legion_rank TEXT DEFAULT '成员'"); } catch (e) {}
  try { q.run('ALTER TABLE alliance_tasks ADD COLUMN group_names TEXT'); } catch (e) {}
  try { q.run("ALTER TABLE alliance_merge ADD COLUMN mode TEXT DEFAULT 'merge'"); } catch (e) {}
  try { q.run("ALTER TABLE alliance_merge ADD COLUMN status TEXT DEFAULT 'active'"); } catch (e) {}
  // 公告是否作为「进站弹窗」推送：0 = 只在后台留档，1 = 前台进站弹窗。历史公告默认 0，避免升级后炸屏
  try { q.run('ALTER TABLE announcements ADD COLUMN popup INTEGER DEFAULT 0'); } catch (e) {}
  try { q.run('ALTER TABLE announcements ADD COLUMN title TEXT'); } catch (e) {}
  // 旧版本把数据获取快照整团灌进过成员表；那批行 joined_at 恰好等于 team_user.snap_date（分钟精度），
  // 手工录入用的是 19 位秒级时间戳，可以据此区分，标记后交给「解除数据获取导入」清理
  try {
    q.run(`UPDATE alliance_members SET source = 'capture'
      WHERE source IS NULL AND joined_at IN (SELECT snap_date FROM team_user)`);
    q.run("UPDATE alliance_members SET source = 'manual' WHERE source IS NULL");
  } catch (e) {}
  // 【2026-11-21】不再自动播种 admin/admin123：站点账号已全部注销，
  // 空库时由「第一个注册的人自动成为站长」接管（见 /auth/register 的 isFirstUser）。
  // 需要人工开号时用 server/maintenance/grant_admin.js。
  const users = q.get('SELECT COUNT(*) AS n FROM users');
  // 武勋周结算调度器：每个周日在设定时刻自动把本周战功并入赛季总账
  startWuScheduler();
  // 任务 #28：网站同盟与游戏 cmd100 概况同步已就绪；历史数据 union_id 需由维护脚本
  // 显式调用 exports.backfillAllianceUnionId() 回填，init 不自动跑，避免误改老库。
  console.log('[features] 同盟同步就绪：bindGameUnionToAlliance / backfillAllianceUnionId 已导出（回填需手动触发）');
}

/* ============================== 账号 ============================== */
router.get('/auth/status', wrap((req, res) => {
  const u = userFromToken(bearer(req));
  res.json({ loggedIn: !!u, user: sanitizeUser(u) });
}));

// 注册 / 账号面板共用的字典：官位候选、会员等级、游戏 ID 冷却天数
router.get('/auth/meta', wrap((req, res) => {
  // 按 TIER_ORDER（高 → 低）返回，前端直接照序渲染
  const tiers = TIER_ORDER.map(lv => {
    return {
      level: lv, title: tierTitle(lv), plan: tierPlan(lv), days: tierDays(lv),
      price: tierPrice(lv), label: tierLabel(lv),
      benefits: (TIER_BENEFITS[lv] || {}).items || [],
      bind: bindCapacityOf(lv),
    };
  });
  res.json({
    ranks: Object.keys(RANK_WEIGHT),
    tiers,
    tierBenefits: TIER_BENEFITS,
    tierBind: TIER_BIND,
    cooldownDays: GAME_ID_COOLDOWN_DAYS,
    gameNameCooldownDays: GAME_NAME_COOLDOWN_DAYS,
    // 支付：当前收款方式 + 可购买档位（登录页/注册页用）
    payMode: currentPayMode(),
    payTiers: [2, 3].map(lv => ({
      level: lv, title: tierLabel(lv), days: tierDays(lv),
      price: currentPayMode() === 'manual' && req.user && req.user.id ? personalPrice(req.user.id) : tierPrice(lv),
    })),
  });
}));

router.post('/auth/register', wrap((req, res) => {
  const { username, password, gameName, gameId, server, nickname, allianceName, rank, screenshot,
    ocrLines: rawOcr, email, emailCode, accountType: rawAccountType, allianceCode } = req.body || {};
  // 【新注册体系】注册时选择「我是成员 / 我是管理」，缺省按成员处理
  const accountType = rawAccountType === 'manager' ? 'manager' : 'member';
  // 【2026-11-21】站点账号已全部清空：空库上第一个注册的人自动成为站长，
  // 否则清空后没人能进站长面板（默认 admin 账号也不再自动播种）。
  const isFirstUser = (Number((q.get('SELECT COUNT(*) AS n FROM users') || {}).n) || 0) === 0;
  const regRole = isFirstUser ? '站长' : (accountType === 'manager' ? '同盟管理' : '同盟成员');
  if (!username || !password) return res.status(400).json({ error: '请填写账号与密码' });
  if (String(password).length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  if (!gameName || !gameId || !server) return res.status(400).json({ error: '请填写游戏名称、游戏 ID 与区服' });
  // 【正式版合规】注册必须勾选同意《用户协议》与《隐私政策》
  if ((req.body || {}).agree !== true) {
    return res.status(400).json({ error: '请先阅读并勾选同意《用户协议》与《隐私政策》' });
  }
  const gid = String(gameId).trim();
  if (!/^#\d+$/.test(gid)) return res.status(400).json({ error: '游戏 ID 需以 # 开头且只含数字，例如 #1203436' });
  if (!/^(?:\d{4}|S[123]\d{4}|X\d{4}|备战区)$/i.test(String(server).trim()))
    return res.status(400).json({ error: '区服格式：S1 填 4 位数字，S2/S3 填 S2xxxx / S3xxxx，征服填 Xxxxx，或备战区' });
  // 【2026-11-21】注册必须绑定邮箱：邮箱是唯一取回凭证，也是「验证码登录」的凭证。
  if (!mailConfig()) return res.status(400).json({ error: '站长还没有配置发信邮箱，暂时无法注册，请联系站长' });
  const mailAddr = String(email || '').trim().toLowerCase();
  if (!mailAddr) return res.status(400).json({ error: '请填写邮箱并获取验证码' });
  if (!EMAIL_RE.test(mailAddr)) return res.status(400).json({ error: '邮箱格式不正确' });
  {
    const chk = checkEmailCode(mailAddr, String(emailCode || '').trim());
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    if (q.get("SELECT id FROM users WHERE LOWER(IFNULL(email,'')) = ?", mailAddr))
      return res.status(400).json({ error: '该邮箱已被注册' });
  }
  const showName = String(nickname || gameName).trim().slice(0, 20);
  const allyName = String(allianceName || '').trim();
  const claimedRank = String(rank || '').trim().slice(0, 12);
  // 【2026-11-21】注册页不再强制官位/内政截图：官位由游戏内绑定自动带入，截图改为
  // 「凭同盟号申请」时可选项，由同盟管理人工审核。
  if (q.get('SELECT id FROM users WHERE username = ?', username)) return res.status(400).json({ error: '账号已存在' });
  // 【2026-11-21】游戏名称与游戏 ID 允许重复（同名同 ID 多开、买号转手都很常见），
  // 站内唯一的只有「账号 username / 站内ID」，所以注册不再查 game_id 占用，也不再走抢注申诉。
  const shot = saveDataUrl(screenshot, 'reg');
  const finalGameId = gid;
  const idStatus = 'verified';
  const idClaim = null;
  // 【2026-11-24】注册礼改为「同盟会员 7 天」：先挂账（gift_*），
  // 用户到订阅页点「激活」才写入 member_level / member_expire_at，从激活那一刻开始计时。
  // 【第二阶段测试 2026-11-28】新注册账号直接写「掌幕·订阅」tier 2 + 永久（member_expire_at=NULL）。
  q.run(`INSERT INTO users (username,password_hash,nickname,game_name,game_id,server,
          platform_role,alliance_rank,game_rank,member_level,member_expire_at,game_id_at,avatar_text,screenshot_path,status,created_at,email,
          game_id_status,game_id_claim,account_type,gift_level,gift_days,gift_granted_at)
         VALUES (?,?,?,?,?,?,?,?,?,2,NULL,?,?,?,?,?,?,?,?,?,?,?,?)`,
    username, hashPassword(password), showName, gameName, finalGameId, String(server).trim(),
    regRole, '成员', claimedRank || null, now(),
    showName.slice(0, 1), shot, 'active', now(), mailAddr || null,
    idStatus, idClaim, accountType, GIFT_TIER, GIFT_DAYS, now());
  const u = q.get('SELECT * FROM users WHERE username = ?', username);
  // 【新注册体系】注册时可直接填同盟唯一ID加入（无需等审批）
  let joinByCode = null;
  const joinCode = account.normalizeCode(allianceCode);
  if (joinCode && u) {
    const ja = q.get('SELECT id, name FROM alliances WHERE UPPER(public_id) = ?', [joinCode]);
    if (ja) {
      DB.allianceCtx.run({ aid: ja.id }, () => {
        q.run(`INSERT INTO alliance_members (alliance_id, member_name, game_id, rank, joined_at, source)
               VALUES (?,?,?,?,?,?) ON CONFLICT(alliance_id, member_name) DO UPDATE SET
               game_id = excluded.game_id, joined_at = excluded.joined_at, source = excluded.source`,
          [ja.id, gameName, finalGameId, '成员', now(), 'register-code']);
      });
      q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?', [ja.id, '成员', u.id]);
      // 【2026-11-18】凭同盟号入驻的首位用户即建立者
      ensureFounder(ja.id, u.id);
      // 【2026-11-19】注册填同盟号也是一次真实的入盟，绑定列表必须同步出现
      try { ensureAllianceBinding(u.id, ja.id, { role: 'main', verifiedBy: 'register-code' }); } catch (e) {}
      try {
        q.run('INSERT INTO alliance_join_logs (user_id, alliance_id, code, action, created_at) VALUES (?,?,?,?,?)',
          [u.id, ja.id, joinCode, 'join', now()]);
      } catch (e) { /* 表由 account_system.init 建立 */ }
      joinByCode = { ok: true, allianceId: ja.id, allianceName: ja.name, publicId: joinCode };
    } else {
      joinByCode = { ok: false, error: '没有找到该同盟ID，可稍后在个人资料里加入' };
    }
  }
  q.run('DELETE FROM email_codes WHERE email = ?', mailAddr);
  let allianceResult = null;
  if (allyName) {
    /* 口径变更（任务 #28）：网站同盟 = 游戏同盟 + 人工审核，游戏里可以不在盟。
       旧逻辑在 OCR 通过时自动 linkMember / 自动建盟并写死 alliance_id，等于替首领做了
       准入决定，也覆盖不了「游戏内不在盟、但网站要收人」的场景，OCR 误判还会误绑。
       现在无论 OCR 结果如何，只要填了目标同盟就只落一条 pending 申请单，
       截图路径与 OCR 明细作为人工审核材料；OCR 失败标 ocr_ok=0 但不拒绝注册。
       绑定只在 /alliances/:id/applications/:appId 审批通过时发生。 */
    const a = q.get('SELECT * FROM alliances WHERE name = ?', allyName);
    if (!a) {
      // 【2026-11-21】站内同盟只能由「游戏里带官职的成员绑定」时建立，注册填的名字不存在
      // 就不再凭空下单，直接告诉用户走数据端绑定。
      allianceResult = {
        auto: false, pending: false, needBind: true, allianceName: allyName,
        notice: '该同盟还没有在网站建立：用数据端进入一次同盟主页、由带官职的成员绑定即可自动建立（同名），建立者成为君主。'
      };
    } else {
    const verify = verifyInternalAffairs(rawOcr, u, allyName);
    const lines = ocrLines(rawOcr);
    // 注册是公开接口、没有登录态的同盟上下文；申请单按 alliance_id 落在对应同盟库，
    // 否则会写进主库空壳，首领在审批页（同盟库）永远看不到。
    const write = () => writeApplication({
      user_id: u.id, kind: 'join', alliance_id: a ? a.id : null, alliance_name: allyName,
      game_name: gameName, game_id: gid, ocr_ok: verify.ok ? 1 : 0,
      ocr_lines: lines, screenshot_path: shot
    });
    const appId = a ? DB.allianceCtx.run({ aid: a.id }, write) : write();
    allianceResult = {
      auto: false, pending: true, applicationId: appId,
      allianceId: a ? a.id : null, allianceName: allyName,
      checks: verify.checks, ocrOk: verify.ok,
      notice: '已提交同盟申请，待首领/站长审核通过后生效；游戏里可以不在盟，截图仅作人工核对材料。'
    };
    }
  }
  const token = newToken();
  const exp = new Date(Date.now() + 30 * 864e5).toISOString().replace('T', ' ').slice(0, 19);
  q.run('INSERT INTO auth_tokens (token,user_id,expires_at,created_at) VALUES (?,?,?,?)', token, u.id, exp, now());
  const fresh = q.get('SELECT * FROM users WHERE id = ?', u.id);
  res.json({
    token,
    user: sanitizeUser(fresh),
    accountType,
    accountTypeLabel: account.ACCOUNT_TYPE_LABEL[accountType],
    siteAdmin: isFirstUser,
    siteAdminNotice: isFirstUser ? '站点此前没有账号，你已被设为站长，请在个人资料里完善邮箱与密码。' : '',
    joinByCode,
    clientFeatures: account.clientFeatures(fresh),
    memberLevel: tierOf(fresh),
    memberLabel: tierLabel(tierOf(fresh)),
    memberExpireAt: fresh.member_expire_at || '',
    memberDaysLeft: tierDaysLeft(fresh),
    // 注册礼未激活：前端提示「有一份同盟会员 7 天，可在订阅页激活」
    gift: giftState(fresh),
    gameIdStatus: String(fresh.game_id_status || 'verified'),
    gameIdClaim: fresh.game_id_claim || '',
    allianceResult
  });
}));

/* 【2026-11-21】数字ID 抢注申诉整套下线：游戏名称 / 游戏 ID 现在允许重复，
   站内唯一标识只有「账号（username）」和「站内ID（users.id）」，不再需要抢注与占用判定。
   表 gameid_claims 保留（历史数据只读），不再提供任何写入接口。 */

/* 【2026-11-21】登录标识解析：
   ① 站内账号（username，注册时填的那个）
   ② 站内数字 ID（users.id，个人资料里显示的「站内ID」）
   ③ 邮箱（顺手认，老用户习惯不用改）
   注意：游戏ID 现在允许重复，不能再拿来登录（同一个 #1234567 可能对应好几个账号），
   所以这里刻意不查 game_id。 */
function findUserByLoginId(key) {
  let k = String(key || '').trim();
  if (!k) return null;
  /* 【2026-11-24】输入容错：站内ID 在个人资料/游戏里常写成「#11」，手机输入法还会打出全角「１１」。
     原来 "#11" 既不等于任何 username，也过不了 /^\d+$/，结果就是「站内ID 或密码错误」——
     用户明明填的是对的 ID 却登不进去。这里统一：全角转半角 + 允许前导 # / 空格。 */
  k = k.replace(/[\uFF10-\uFF19]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  let u = q.get('SELECT * FROM users WHERE username = ?', k);
  if (u) return u;
  const digits = k.replace(/^#+\s*/, '').trim();
  if (/^\d+$/.test(digits)) {
    u = q.get('SELECT * FROM users WHERE id = ?', Number(digits));
    if (u) return u;
  }
  if (k.includes('@')) {
    u = q.get("SELECT * FROM users WHERE LOWER(IFNULL(email,'')) = ?", k.toLowerCase());
  }
  return u || null;
}

/* 【2026-11-24】登录失败留痕：只记「输入了什么 + 结果」，绝不记密码。
   没有这行日志，用户来问「为什么密码不对」时服务端完全无从判断。 */
function authFailLog(ip, key, reason, uid) {
  try {
    const k = String(key == null ? '' : key);
    console.log('[auth] 登录失败 reason=' + reason +
      ' key=' + JSON.stringify(k.slice(0, 40)) +
      (k.length > 40 ? '(len ' + k.length + ')' : '') +
      (uid ? ' uid=' + uid : '') +
      ' ip=' + (ip || '-'));
  } catch (e) { /* 日志失败不影响主流程 */ }
}

/* 登录：三种方式
 *   mode=id-password     站内ID / 账号 / #游戏ID + 密码（默认，兼容老客户端只传 username）
 *   mode=email-password  邮箱 + 密码
 *   mode=email-code      邮箱 + 邮箱验证码（无密码，验证码由 /auth/email-code?purpose=login 下发）
 */
router.post('/auth/login', wrap((req, res) => {
  const b = req.body || {};
  const mode = String(b.mode || 'id-password');
  const emailMode = mode === 'email-code' || mode === 'email-password';
  const password = String(b.password || '');
  const ip = guard.ipOf(req);
  const key = emailMode
    ? String(b.email || '').trim().toLowerCase()
    : String(b.account || b.username || '').trim();
  if (!key) return res.status(400).json({ error: emailMode ? '请填写邮箱' : '请填写站内ID / 账号' });
  const locked = guard.loginCheck(ip, key);
  if (locked) { res.set('Retry-After', String(locked.retryAfter)); return res.status(429).json({ error: '尝试次数过多，请稍后再试' }); }

  let u = null;
  if (emailMode) {
    if (!EMAIL_RE.test(key)) return res.status(400).json({ error: '邮箱格式不正确' });
    u = q.get("SELECT * FROM users WHERE LOWER(IFNULL(email,'')) = ?", key);
    if (!u) { guard.loginFail(ip, key); return res.status(401).json({ error: '该邮箱还没有注册账号' }); }
    if (mode === 'email-code') {
      const code = String(b.emailCode || b.code || '').trim();
      if (!code) return res.status(400).json({ error: '请填写邮箱验证码' });
      const chk = checkEmailCode(key, code);
      if (!chk.ok) { guard.loginFail(ip, key); return res.status(401).json({ error: chk.error }); }
      q.run('DELETE FROM email_codes WHERE email = ?', key);   // 验证码一次性
    } else if (!verifyPassword(password, u.password_hash)) {
      guard.loginFail(ip, key); return res.status(401).json({ error: '邮箱或密码错误' });
    }
  } else {
    /* 【2026-11-24】失败原因分两种回给前端：没找到账号 / 找到了但密码不对。
       原来两者都只回一句「站内ID 或密码错误」，用户没法判断是自己记错了 ID、
       还是密码记错了，也没有任何服务端记录可查。现在：
         · 响应带 code（NO_USER / BAD_PASSWORD）+ hint（怎么自救）
         · 服务端打一行失败日志（不记密码），排查时能直接对上
       安全上只区分「账号存在与否」，不回显用户名/昵称，避免被用来枚举。 */
    u = findUserByLoginId(key);
    if (!u) {
      guard.loginFail(ip, key);
      authFailLog(ip, key, 'no_user');
      return res.status(401).json({
        error: '站内ID 或密码错误',
        code: 'NO_USER',
        hint: '没找到这个账号。站内ID 是「个人资料」里那串纯数字（例如 11，不要带 #）；也可以直接填注册时的账号名或绑定邮箱。'
      });
    }
    if (!verifyPassword(password, u.password_hash)) {
      guard.loginFail(ip, key);
      authFailLog(ip, key, 'bad_password', u.id);
      return res.status(401).json({
        error: '站内ID 或密码错误',
        code: 'BAD_PASSWORD',
        hint: '账号找到了，是这个密码不对。可以改用「邮箱验证码」登录，或点「忘记密码」用绑定邮箱重置。'
      });
    }
  }
  if (u.status === 'disabled') return res.status(403).json({ error: '账号已被停用' });
  guard.loginOk(ip, key);
  const token = newToken();
  const exp = new Date(Date.now() + 30 * 864e5).toISOString().replace('T', ' ').slice(0, 19);
  q.run('INSERT INTO auth_tokens (token,user_id,expires_at,created_at) VALUES (?,?,?,?)', token, u.id, exp, now());
  res.json({ token, user: sanitizeUser(u) });
}));

router.post('/auth/logout', wrap((req, res) => {
  const t = bearer(req);
  if (t) q.run('DELETE FROM auth_tokens WHERE token = ?', t);
  res.json({ ok: true });
}));

router.get('/auth/me', requireAuth, wrap((req, res) => {
  const alliance = allianceOf(req.user);
  const perm = permParts(req.user, alliance);
  res.json({
    user: sanitizeUser(req.user),
    alliance: alliance || null,
    org: orgSummary(alliance),
    allianceRankLabel: rankLabel(alliance, req.user.alliance_rank),
    perm,
    memberLevel: tierOf(req.user),
    // 固定5位订阅ID：付款备注用这个，站长在「会员分发」里凭它定位账号
    subscriptionId: subscriptionIdOf(req.user.id),
    memberExpireAt: (betaTier(req.user) != null) ? '' : (req.user.member_expire_at || ''),
    memberDaysLeft: tierDaysLeft(req.user),
    memberExpired: tierExpired(req.user),
    memberLabel: tierLabel(tierOf(req.user)),
    memberBenefits: (TIER_BENEFITS[tierOf(req.user)] || {}).items || [],
    memberCanExport: (TIER_BENEFITS[tierOf(req.user)] || {}).canExport !== false,
    gift: giftState(req.user),
    binds: userBinds(req.user.id),
    bindCapacity: bindCapacityOfUser(req.user),
    gameRank: req.user.game_rank || '',
    gameIdChangedAt: req.user.game_id_at || '',
    gameIdNextChangeAt: gameIdNextChangeAt(req.user),
    gameIdDaysLeft: gameIdDaysLeft(req.user),
    gameNameChangedAt: req.user.game_name_at || '',
    gameNameNextChangeAt: gameNameNextChangeAt(req.user),
    gameNameDaysLeft: gameNameDaysLeft(req.user),
    accountType: account.accountTypeOf(req.user),
    accountTypeLabel: account.ACCOUNT_TYPE_LABEL[account.accountTypeOf(req.user)],
    clientFeatures: account.clientFeatures(req.user),
    permissions: {
      siteAdmin: req.user.platform_role === '站长',
      allianceAdmin: isLeader(req.user, req.user.alliance_id),
      allianceLeader: canCommand(req.user, req.user.alliance_id),
      teamGroup: userGroup(req.user),
      allianceRank: req.user.alliance_rank || '成员'
    }
  });
}));

/* ===== 注册礼：同盟会员 7 天 =====
   注册只挂账（gift_level / gift_days / gift_granted_at），会员等级保持 0、不计时；
   用户在订阅页点「激活」后写入 member_level + member_expire_at，从激活那一刻开始算 7 天。 */
router.get('/membership/gift', requireAuth, wrap((req, res) => {
  res.json({
    ok: true, gift: giftState(req.user),
    memberLevel: tierOf(req.user), memberLabel: tierLabel(tierOf(req.user)),
  });
}));

router.post('/membership/gift/activate', requireAuth, wrap((req, res) => {
  const out = activateGift(req.user.id);
  const u = out.user;
  res.json({
    ok: true, already: !!out.already,
    memberLevel: tierOf(u),
    memberExpireAt: u.member_expire_at || '',
    memberDaysLeft: tierDaysLeft(u),
    memberLabel: tierLabel(tierOf(u)),
    gift: out.gift,
  });
}));

/* ============================== 会员同盟 / 团绑定 ==============================
   绑定数量受会员等级容量限制（见 TIER_BIND）。个人会员不可绑同盟，只能绑 1 个团；
   同盟会员可绑同区 1 主盟 + 3 分盟 + 1 跨区同盟；高级同盟会员再 +1 跨区同盟。 */
function userBinds(uid) {
  // 【2026-11-19】绑定表就是同盟成员关系的镜像，不再读早期那张只记名字的 user_alliance_binds。
  return listMyBindings(uid);
}
function bindCapacityOfUser(u) {
  const cap = bindCapacityOf(tierOf(u));
  const bs = userBinds(u.id);
  const cur = {
    main: bs.filter(b => b.role === 'main').length,
    sub: bs.filter(b => b.role === 'sub').length,
    cross: 0, legion: 0
  };
  const remain = {
    main: Math.max(0, cap.sameMain - cur.main),
    sub: Math.max(0, cap.sameSub - cur.sub),
    cross: cap.cross, legion: cap.legion,
  };
  return { cap, cur, remain };
}
const BIND_KIND_NAME = { main: '主盟', sub: '分盟', cross: '跨区同盟', legion: '团' };

router.get('/binds', requireAuth, wrap((req, res) => {
  const uid = Number(req.query.userId) || req.user.id;
  if (uid !== req.user.id && req.user.platform_role !== '站长') return res.status(403).json({ error: '需要站长权限' });
  const u = q.get('SELECT * FROM users WHERE id = ?', uid);
  if (!u) return res.status(404).json({ error: '账号不存在' });
  res.json({ binds: userBinds(uid), capacity: bindCapacityOfUser(u) });
}));

router.post('/binds', requireAuth, wrap((req, res) => {
  const uid = Number(req.query.userId) || req.user.id;
  if (uid !== req.user.id && req.user.platform_role !== '站长') return res.status(403).json({ error: '需要站长权限' });
  const u = q.get('SELECT * FROM users WHERE id = ?', uid);
  if (!u) return res.status(404).json({ error: '账号不存在' });
  const { server, allianceName, kind } = req.body || {};
  const srv = String(server || '').trim();
  const name = String(allianceName || '').trim();
  const k = ['main', 'sub', 'cross', 'legion'].includes(kind) ? kind : 'main';
  if (!srv) return res.status(400).json({ error: '请填写区服' });
  if (!name) return res.status(400).json({ error: '请填写同盟 / 团名称' });
  // 【2026-11-19】绑定不再受会员档位限制，也不再只写名字：
  // 有这个同盟就直接加入；没有就以当前账号为建立者新建（当场生成同盟号）。
  let out;
  try {
    out = bindProfileToUser(uid, {
      unionName: name, serverName: srv, serviceId: srv,
      office: (req.body || {}).office || (req.body || {}).gameRank || ''
    }, 'manual');
  } catch (e) {
    return res.status(400).json({ error: (e && e.message) || '绑定失败' });
  }
  res.json({
    ok: true, binds: userBinds(uid), capacity: bindCapacityOfUser(u),
    binding: out.binding, allianceId: out.binding ? out.binding.allianceId : null,
    alliance: out.alliance ? orgSummary(out.alliance) : null,
    created: !!out.created, already: !!out.already, publicId: out.publicId || null
  });
}));

router.delete('/binds/:id', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const b = q.get('SELECT * FROM user_alliance_bindings WHERE id = ?', id);
  if (!b) return res.status(404).json({ error: '绑定不存在' });
  if (b.user_id !== req.user.id && req.user.platform_role !== '站长') return res.status(403).json({ error: '需要站长权限' });
  const out = removeAllianceBinding(b.user_id, id);
  res.json(out || { ok: true });
}));

router.post('/auth/password', requireAuth, wrap((req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!verifyPassword(oldPassword, req.user.password_hash)) return res.status(400).json({ error: '原密码错误' });
  if (!newPassword || String(newPassword).length < 6) return res.status(400).json({ error: '新密码至少 6 位' });
  q.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(newPassword), req.user.id);
  res.json({ ok: true });
}));

router.put('/auth/profile', requireAuth, wrap((req, res) => {
  const body = req.body || {};
  const cols = [];
  const vals = [];
  const set = (col, val) => { cols.push(`${col} = ?`); vals.push(val); };

  if (body.nickname !== undefined) {
    const nickname = String(body.nickname || '').trim();
    if (!nickname) return res.status(400).json({ error: '个人名称不能为空' });
    if (nickname.length > 20) return res.status(400).json({ error: '个人名称最多 20 个字符' });
    set('nickname', nickname);
    set('avatar_text', nickname.slice(0, 1));
  }

  const nextGid = String(body.gameId === undefined ? '' : body.gameId).trim();
  const nextName = String(body.gameName === undefined ? '' : body.gameName).trim();
  const gidChanged = !!nextGid && nextGid !== req.user.game_id;
  const nameChanged = !!nextName && nextName !== req.user.game_name;
  if (nextGid && !/^#\d+$/.test(nextGid)) return res.status(400).json({ error: '游戏 ID 格式应为 #数字' });
  if (nextName && nextName.length > 20) return res.status(400).json({ error: '游戏名称最多 20 个字符' });
  if (gidChanged || nameChanged) {
    // 【2026-11-24】游戏名称每 50 天只能改一次；游戏 ID 每 60 天一次且要内政截图自证。
    // 站长（platform_role === '站长'）不受任何冷却限制。
    const isSiteAdmin = req.user.platform_role === '站长';
    if (gidChanged) {
      const idOk = String(req.user.game_id_status || 'verified') === 'verified';
      const left = (idOk && !isSiteAdmin) ? gameIdDaysLeft(req.user) : 0;
      if (left > 0) return res.status(400).json({ error: `游戏 ID 每 ${GAME_ID_COOLDOWN_DAYS} 天只能改一次，还需 ${left} 天`, daysLeft: left, field: 'gameId' });
      const verify = verifyIdClaim(body.ocrLines, nextGid, nextName || req.user.game_name);
      if (!verify.ok) return res.status(400).json({ error: '内政截图未同时识别到游戏 ID 与游戏名称', checks: verify.checks });
      const shot = saveDataUrl(body.screenshot, 'id');
      set('game_id', nextGid); set('game_id_at', now());
      // 原来是「空数字」的老账号：填对了就立刻恢复正常功能
      if (String(req.user.game_id_status || 'verified') !== 'verified') {
        set('game_id_status', 'verified');
        set('game_id_claim', null);
      }
      if (shot) set('screenshot_path', shot);
    }
    if (nameChanged) {
      const left = isSiteAdmin ? 0 : gameNameDaysLeft(req.user);
      if (left > 0) return res.status(400).json({ error: `游戏名称每 ${GAME_NAME_COOLDOWN_DAYS} 天只能改一次，还需 ${left} 天`, daysLeft: left, field: 'gameName' });
      set('game_name', nextName);
      set('game_name_at', now());
    }
  }
  if (!cols.length) return res.status(400).json({ error: '没有需要保存的修改' });

  q.run(`UPDATE users SET ${cols.join(', ')} WHERE id = ?`, ...vals, req.user.id);
  const after = q.get('SELECT * FROM users WHERE id = ?', req.user.id);
  if (gidChanged || nameChanged) repointMembership(req.user, after.game_id, after.game_name);
  const alliance = allianceOf(after);
  res.json({ ok: true, user: sanitizeUser(after), alliance, org: orgSummary(alliance), perm: permParts(after, alliance) });
}));

/* ===== 【2026-11-21】内政截图预上传 =====
 * 个人主页先上传一张「内政」截图存到服务器，最多保留 30 天；
 * 之后凭同盟号/名称申请入盟时可以直接复用，也可以现场再传一张。
 */
router.get('/profile/preshot', requireAuth, wrap((req, res) => {
  const row = latestPreShot(req.user.id);
  res.json({
    shot: row ? {
      path: row.path,
      createdAt: row.created_at,
      daysLeft: shotDaysLeft(row.created_at)
    } : null,
    keepDays: PRESHOT_DAYS
  });
}));

router.post('/profile/preshot', requireAuth, wrap((req, res) => {
  ensureShotTables();
  const saved = saveDataUrl((req.body || {}).screenshot, 'preshot');
  if (!saved) return res.status(400).json({ error: '请选择一张图片（png / jpg / webp）' });
  q.run('INSERT INTO preupload_shots (user_id, path, created_at) VALUES (?,?,?)', req.user.id, saved, now());
  // 只留最近一张：换图即覆盖，避免越攒越多
  try {
    const keep = q.get('SELECT id FROM preupload_shots WHERE user_id = ? ORDER BY id DESC LIMIT 1', req.user.id);
    if (keep) q.run('DELETE FROM preupload_shots WHERE user_id = ? AND id <> ?', req.user.id, keep.id);
  } catch (e) { /* 清理失败不影响上传 */ }
  const row = latestPreShot(req.user.id);
  res.json({ ok: true, shot: { path: row.path, createdAt: row.created_at, daysLeft: shotDaysLeft(row.created_at) }, keepDays: PRESHOT_DAYS });
}));

router.delete('/profile/preshot', requireAuth, wrap((req, res) => {
  ensureShotTables();
  q.run('DELETE FROM preupload_shots WHERE user_id = ?', req.user.id);
  res.json({ ok: true });
}));

/* ============================== 模拟器队伍存档 ============================== */
function archiveJson(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (e) { return fallback; }
}
function archiveRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    side: row.side || 'A',
    source: row.source || 'simulator',
    payload: archiveJson(row.payload, null),
    heroes: archiveJson(row.heroes, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
router.get('/sim/teams', requireAuth, wrap((req, res) => {
  const rows = q.all('SELECT * FROM sim_team_archives WHERE user_id = ? ORDER BY updated_at DESC, id DESC', req.user.id);
  res.json({ teams: rows.map(archiveRow) });
}));

router.post('/sim/teams', requireAuth, wrap((req, res) => {
  const body = req.body || {};
  const name = String(body.name == null ? '' : body.name).trim();
  if (!name) return res.status(400).json({ error: '请填写队伍名称' });
  if (name.length > 30) return res.status(400).json({ error: '队伍名称最多 30 个字符' });
  const side = body.side === 'B' ? 'B' : 'A';
  const payload = JSON.stringify(body.payload == null ? {} : body.payload);
  const heroes = JSON.stringify(Array.isArray(body.heroes) ? body.heroes : []);
  const source = String(body.source || 'simulator').slice(0, 30);
  const existing = q.get('SELECT * FROM sim_team_archives WHERE user_id = ? AND name = ?', req.user.id, name);
  if (existing) {
    q.run('UPDATE sim_team_archives SET side = ?, payload = ?, heroes = ?, source = ?, updated_at = ? WHERE id = ?',
      side, payload, heroes, source, now(), existing.id);
  } else {
    q.run(`INSERT INTO sim_team_archives (user_id, name, side, payload, heroes, source, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?)`, req.user.id, name, side, payload, heroes, source, now(), now());
  }
  const saved = q.get('SELECT * FROM sim_team_archives WHERE user_id = ? AND name = ?', req.user.id, name);
  res.json({ ok: true, team: archiveRow(saved), overwritten: !!existing });
}));

router.put('/sim/teams/:id', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const row = q.get('SELECT * FROM sim_team_archives WHERE id = ? AND user_id = ?', id, req.user.id);
  if (!row) return res.status(404).json({ error: '存档不存在' });
  const body = req.body || {};
  const name = body.name == null ? row.name : String(body.name).trim();
  if (!name) return res.status(400).json({ error: '请填写队伍名称' });
  if (name.length > 30) return res.status(400).json({ error: '队伍名称最多 30 个字符' });
  const dup = q.get('SELECT id FROM sim_team_archives WHERE user_id = ? AND name = ? AND id <> ?', req.user.id, name, id);
  if (dup) return res.status(400).json({ error: '已存在同名存档' });
  q.run('UPDATE sim_team_archives SET name = ?, side = ?, payload = ?, heroes = ?, updated_at = ? WHERE id = ?',
    name,
    body.side === 'B' ? 'B' : (body.side === 'A' ? 'A' : row.side || 'A'),
    body.payload === undefined ? row.payload : JSON.stringify(body.payload),
    body.heroes === undefined ? row.heroes : JSON.stringify(Array.isArray(body.heroes) ? body.heroes : []),
    now(), id);
  res.json({ ok: true, team: archiveRow(q.get('SELECT * FROM sim_team_archives WHERE id = ?', id)) });
}));

router.delete('/sim/teams/:id', requireAuth, wrap((req, res) => {
  q.run('DELETE FROM sim_team_archives WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  res.json({ ok: true });
}));

router.get('/auth/users', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const rows = q.all('SELECT * FROM users ORDER BY id');
  res.json(rows.map(u => ({
    ...sanitizeUser(u),
    permLine: permLineFor(u),
    memberLabel: tierLabel(u.member_level),
    tierExpired: tierExpired(u),
    tierDaysLeft: tierDaysLeft(u),
  })));
}));

router.put('/auth/users/:id', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const id = Number(req.params.id);
  const { platformRole, allianceId, allianceRank, groupName, status, nickname, memberLevel, memberDays, gameRank, gameId, clearGameIdCooldown } = req.body || {};
  const cur = q.get('SELECT * FROM users WHERE id = ?', id);
  if (!cur) return res.status(404).json({ error: '账号不存在' });
  const nextGid = gameId === undefined ? '' : String(gameId).trim();
  if (nextGid && !/^#\d+$/.test(nextGid)) return res.status(400).json({ error: '游戏 ID 格式应为 #数字' });
  if (nextGid && nextGid !== cur.game_id && q.get('SELECT id FROM users WHERE game_id = ? AND id <> ?', nextGid, id))
    return res.status(400).json({ error: '该游戏 ID 已被其他账号使用' });
  const nextLevel = memberLevel === undefined ? null : Number(memberLevel) || 0;
  if (nextLevel !== null && ![0, 2, 3, 4, 5, 6].includes(nextLevel)) return res.status(400).json({ error: '会员等级只能是 0 / 2 / 3 / 4 / 5 / 6' });
  if (platformRole && platformRole !== cur.platform_role && cur.platform_role === '站长' && platformRole !== '站长') {
    const left = Number(q.get("SELECT COUNT(*) AS c FROM users WHERE platform_role = '站长' AND status <> 'disabled' AND id <> ?", id).c);
    if (left < 1) return res.status(400).json({ error: '至少保留一名可用站长' });
  }
  if (status === 'disabled' && cur.platform_role === '站长') {
    const left = Number(q.get("SELECT COUNT(*) AS c FROM users WHERE platform_role = '站长' AND status <> 'disabled' AND id <> ?", id).c);
    if (left < 1) return res.status(400).json({ error: '至少保留一名可用站长' });
  }
  if (allianceRank) {
    // 站长也不能越过组织编制：团里设不了君主，同盟里设不了五个团代表
    const nextAid = allianceId !== undefined ? (Number(allianceId) || null) : (cur.alliance_id || null);
    const a = nextAid ? allianceById(nextAid) : null;
    if (a) {
      const valid = rankSetOf(a);
      if (!valid.includes(allianceRank)) {
        return res.status(400).json({ error: `${orgSpec(a).label}只设 ${valid.slice(0, -1).join(' / ')}，没有「${allianceRank}」` });
      }
      const mr = memberRowOf(a.id, cur);
      const limitErr = checkRankLimit(a.id, allianceRank, groupName !== undefined ? groupName : cur.group_name, mr ? mr.id : 0);
      if (limitErr) return res.status(400).json({ error: limitErr + '，请先调整该组织内的其他成员' });
    }
  }
  const cols = [];
  const vals = [];
  if (platformRole) { cols.push('platform_role = ?'); vals.push(platformRole); }
  if (allianceId !== undefined) { cols.push('alliance_id = ?'); vals.push(allianceId || null); }
  if (allianceRank) { cols.push('alliance_rank = ?'); vals.push(allianceRank); }
  if (groupName !== undefined) { cols.push('group_name = ?'); vals.push(groupName); }
  if (status) { cols.push('status = ?'); vals.push(status); }
  if (nickname) { cols.push('nickname = ?'); vals.push(nickname); }
  let nextTierExpire = null;
  if (nextLevel !== null) {
    cols.push('member_level = ?'); vals.push(nextLevel);
    // 各级有效期：SITE_TIERS[x].days 为 null 的是永久（0 观局 / 5 / 6 签发）；
    // 2、3 付费档 = 60 天；4 测试 = 7 天。
    // 显式给了天数按今天起算；同等级保存且原本就有时效则保留原到期（避免「保存一次」变自动续期）。
    nextTierExpire = tierExpiryFor(nextLevel, memberDays, cur);
    cols.push('member_expire_at = ?'); vals.push(nextTierExpire);
  }
  if (gameRank !== undefined) { cols.push('game_rank = ?'); vals.push(String(gameRank).trim().slice(0, 12) || null); }
  if (nextGid) { cols.push('game_id = ?'); vals.push(nextGid); }
  if (clearGameIdCooldown) { cols.push('game_id_at = ?'); vals.push(null); }
  else if (nextGid && nextGid !== cur.game_id) { cols.push('game_id_at = ?'); vals.push(now()); }
  if (!cols.length) return res.json({ ok: true });
  q.run(`UPDATE users SET ${cols.join(', ')} WHERE id = ?`, ...vals, id);
  const updated = q.get('SELECT * FROM users WHERE id = ?', id);
  notifyTierChange(cur, nextLevel, req.user);
  // 审计：账号权限被改动是最高优先级的事，必须留痕
  const changes = [];
  if (platformRole && platformRole !== cur.platform_role) changes.push(`平台角色 ${cur.platform_role || '无'} → ${platformRole}`);
  if (nextLevel !== null && nextLevel !== (Number(cur.member_level) || 0))
    changes.push(`会员等级 ${Number(cur.member_level) || 0} → ${nextLevel}（${tierLabel(nextLevel)}）`);
  if (nextTierExpire) changes.push(`会员有效期至 ${nextTierExpire}（UTC）`);
  if (nextLevel !== null && tierDays(nextLevel) === null && cur.member_expire_at) changes.push('已清除会员有效期');
  if (allianceRank && allianceRank !== cur.alliance_rank) changes.push(`同盟官职 ${cur.alliance_rank || '无'} → ${allianceRank}`);
  if (status && status !== cur.status) changes.push(`状态 ${cur.status || '正常'} → ${status}`);
  if (groupName !== undefined && groupName !== cur.group_name) changes.push(`分组 ${cur.group_name || '无'} → ${groupName || '无'}`);
  if (nextGid && nextGid !== cur.game_id) changes.push(`游戏ID ${cur.game_id || '无'} → ${nextGid}`);
  if (changes.length) {
    audit(req, 'user_update', {
      targetType: 'user',
      targetId: id,
      targetName: (updated && (updated.username || updated.game_name)) || ('用户#' + id),
      detail: changes.join('；'),
      allianceId: updated && updated.alliance_id
    });
  }
  if (updated && updated.alliance_id && updated.game_name) {
    const m = memberRowOf(updated.alliance_id, cur);
    if (m) {
      q.run('UPDATE alliance_members SET rank = ?, group_name = ?, game_id = ?, member_name = ? WHERE id = ?',
        updated.alliance_rank || '成员', updated.group_name || '', updated.game_id || m.game_id || null, updated.game_name, m.id);
    } else if (updated.alliance_rank) {
      q.run('INSERT OR IGNORE INTO alliance_members (alliance_id, member_name, game_id, rank, group_name, joined_at) VALUES (?,?,?,?,?,?)',
        updated.alliance_id, updated.game_name, updated.game_id || null, updated.alliance_rank, updated.group_name || '', now());
    }
  }
  res.json({ ok: true, user: sanitizeUser(updated), perm: permParts(updated, allianceOf(updated)) });
}));

/* 站长签发「掌幕（站长签发）」时给用户写一条站内通知，用户下次进站弹窗提醒 */
function notifyTierChange(cur, nextLevel, operator) {
  if (nextLevel === null) return;
  const prev = Number(cur.member_level) || 0;
  if (prev === nextLevel) return;
  if (!TIER_NOTIFY_LEVELS.has(nextLevel)) return;
  const label = tierLabel(nextLevel);
  pushNotification(cur.id, 'level',
    '会员等级已提升：' + label,
    '站长' + (operator ? '「' + String(operator.nickname || operator.username || '') + '」' : '') +
    '已为你签发会员等级「' + label + '」。如非本人操作，请联系站长。',
    { level: nextLevel, label, prevLevel: prev });
}

router.get('/alliances', requireAuth, wrap((req, res) => {
  let rows = q.all('SELECT * FROM alliances ORDER BY kind DESC, id');
  if (req.user.platform_role !== '站长') {
    const own = Number(req.user.alliance_id);
    if (!own) rows = [];
    else {
      const me = rows.find(a => Number(a.id) === own) || {};
      const root = Number(me.parent_id) || own;
      rows = rows.filter(a => Number(a.id) === root || Number(a.parent_id) === root);
    }
  }
  res.json(rows.map(a => ({
    ...a,
    orgType: orgTypeOf(a),
    orgLabel: orgSpec(a).label,
    capacity: capacityOf(a),
    memberCount: memberCount(a.id),
    mainName: a.parent_id ? (q.get('SELECT name FROM alliances WHERE id = ?', a.parent_id) || {}).name : ''
  })));
}));

// 组织检索：建盟 / 入盟 / 合并都用它，只暴露名称、类型与人数
router.get('/alliances/public', wrap((req, res) => {
  const kw = String(req.query.q || '').trim();
  const rows = kw
    ? q.all('SELECT * FROM alliances WHERE name LIKE ? ORDER BY id LIMIT 200', '%' + kw + '%')
    : q.all('SELECT * FROM alliances ORDER BY id LIMIT 200');
  res.json(rows.map(a => ({
    id: a.id,
    name: a.name,
    kind: a.kind,
    parentId: a.parent_id || null,
    orgType: orgTypeOf(a),
    orgLabel: orgSpec(a).label,
    capacity: capacityOf(a),
    memberCount: memberCount(a.id)
  })));
}));

// 门控：同盟数据管理器与同盟管理工具都要先建立组织才能用
router.get('/org/exists', wrap((req, res) => {
  const n = q.get('SELECT COUNT(*) AS c FROM alliances').c || 0;
  res.json({ hasOrg: n > 0, orgCount: n });
}));

router.get('/org/status', requireAuth, wrap((req, res) => {
  const a = allianceOf(req.user);
  res.json({ hasOrg: !!a, org: orgSummary(a), loggedIn: true });
}));

function createOrg(user, rawName, orgType, opts) {
  const name = String(rawName || '').trim();
  if (!name) return { error: '请填写名称' };
  if (name.length > 30) return { error: '名称最多 30 个字符' };
  const spec = ORG_TYPES[orgType] || ORG_TYPES.alliance;
  // 【2026-11-18】允许同盟重名，唯一标识为同盟号(public_id)，不再按 name 判重。
  const isLegionType = spec !== ORG_TYPES.alliance;
  // 【#72】建团不再要求「当前没有组织」——团和同盟可以共存。
  //   建同盟仍然要求当前没加入任何组织（一个账号只主属一个同盟）。
  if (!isLegionType && user.alliance_id) {
    const cur = allianceById(user.alliance_id);
    if (cur) return { error: `当前已加入「${cur.name}」，请先解散或退出` };
  }
  // 团可以建在某个同盟内部（parent_id 指向该同盟），也可以独立存在
  let parentId = null;
  if (isLegionType) {
    const wantParent = Number((opts || {}).parentId || 0);
    if (wantParent) {
      const parent = allianceById(wantParent);
      if (!parent) return { error: '所属同盟不存在' };
      if (isLegion(parent)) return { error: '团只能建在同盟内部，不能建在另一个团里' };
      if (!isMember(user, wantParent) && user.platform_role !== '站长') {
        return { error: '只有该同盟的成员才能在同盟内部建团' };
      }
      parentId = wantParent;
    }
  }
  q.run('INSERT INTO alliances (name,kind,org_type,merged_view,created_by,created_at,founder_id) VALUES (?,?,?,?,?,?,?)',
    name, 'main', spec === ORG_TYPES.alliance ? 'alliance' : orgType, 1, user.id, now(), user.id);
  const a = q.get('SELECT * FROM alliances WHERE id = ?', q.lastInsertRowid());
  const rank = spec === ORG_TYPES.alliance ? '君主' : '团长';
  if (parentId) {
    q.run('UPDATE alliances SET parent_id = ?, kind = ? WHERE id = ?', parentId, 'sub', a.id);
    DB.invalidateAidCache();
    // mode='coexist'：团建在同盟内部，但成员名单与同盟各自独立（#72 共存）
    q.run(`INSERT INTO alliance_merge (main_alliance_id,sub_alliance_id,merged_view,mode,status,created_at) VALUES (?,?,?,?,?,?)
           ON CONFLICT(main_alliance_id,sub_alliance_id) DO UPDATE SET mode='coexist', status='active'`,
      parentId, a.id, 1, 'coexist', 'active', now());
  }
  addAllianceMember(a.id, user, rank);
  if (!user.game_name) {
    const meName = selfName(user) || user.username;
    q.run('INSERT OR IGNORE INTO alliance_members (alliance_id, member_name, rank, joined_at, source) VALUES (?,?,?,?,?)',
      a.id, meName, rank, now(), 'manual');
    q.run('UPDATE alliance_members SET rank = ? WHERE alliance_id = ? AND member_name = ?', rank, a.id, meName);
  }
  q.run('UPDATE alliances SET created_by = ?, founder_id = ? WHERE id = ?', user.id, user.id, a.id);
  // 【2026-11-17】建盟即生成同盟号（不再惰性生成），并默认开启入盟审核（由建盟者审核）。
  const publicId = account.ensurePublicId(a.id, user.server);
  try {
    q.run(`INSERT INTO alliance_join_settings (alliance_id, approval_enabled, leave_cooldown_hours, blacklist_enabled, updated_by, updated_at)
           VALUES (?,1,0,1,?,?) ON CONFLICT(alliance_id) DO UPDATE SET approval_enabled=1`,
      [a.id, String(user.id || ''), now()]);
  } catch (e) { /* 表不存在时忽略，审核表由 v1_core.init 建 */ }
  // 回读最新行：parent_id / kind / public_id 刚被改过，用旧对象做摘要会丢掉
  const fresh = q.get('SELECT * FROM alliances WHERE id = ?', a.id) || a;
  return { alliance: fresh, org: Object.assign({}, orgSummary(fresh), { publicId }) };
}

/* ============================== 网站同盟 ↔ 游戏同盟同步（任务 #28） ==============================
 * 口径：网站同盟 = 游戏同盟 + 人工审核。游戏内 cmd100 概况是同盟名/ID 的唯一事实来源，
 * 名称跟随游戏改名；display_alias 留给站长做自定义别名，name_locked=1 时冻结 name。
 * 数据端每份 cmd100 都会调用，必须按 union_id 幂等，绝不重复建盟。
 */
/* 【2026-11-29 同盟劫持闸门】unionId 是「设备最近一次看到的 cmd100」，在游戏里
   翻过别盟概况页就会翻转；而 union_id 是每服独立编号，X108 的倾丨天上人间与
   X6172 的漢丨建宁中兴撞同一个 1007 —— 曾把站内盟名全天来回翻转、外服成员被
   按名字/union_id 吸进盟（用户反馈「别人绑的时候把我的盟改了」）。
   因此 unionId 认盟前必须与盟名交叉验证，对不上就弃用 unionId 改按名字解析。 */
const normUnionName = (x) => String(x || '').replace(/[\s\u00a0|｜丨·•]/g, '').replace(/漢/g, '汉').toLowerCase();
function allianceGameNameOf(a) {
  return String((a && (a.game_union_name || a.name)) || '').trim();
}
/* unionId 反查同盟：命中行若与已知盟名冲突（归一化后不等）返回 null。
   knownName 传调用方手里的盟名（主页 / cmd100 的 unionName）。 */
function allianceByUnionIdChecked(unionId, knownName) {
  if (!unionId) return null;
  let a = null;
  try { a = q.get('SELECT * FROM alliances WHERE union_id = ?', [Number(unionId)]) || null; }
  catch (e) { return null; }
  if (!a) return null;
  if (knownName && allianceGameNameOf(a) && normUnionName(allianceGameNameOf(a)) !== normUnionName(knownName)) {
    console.log('[bind] unionId=' + unionId + ' 命中 #' + a.id + '「' + allianceGameNameOf(a) +
      '」但名字与「' + knownName + '」不一致，弃用 unionId 改按名字解析');
    return null;
  }
  return a;
}

function bindGameUnionToAlliance(info, ownerUser, opts) {
  const d = info || {};
  const unionId = Number(d.unionId || d.union_id) || null;
  const unionName = String(d.unionName || d.name || d.union_name || '').trim();
  const owner = ownerUser && Number(ownerUser.id) ? ownerUser : null;
  // 【2026-11-29】cmd100 自动路径由 server.js 传入触发上报的账号 id：
  // 只有「绑在该盟的成员设备」才允许改这个盟的名字 / 补写 union_id。
  const actorUid = Number(opts && opts.actorUid) || (owner ? Number(owner.id) : 0) || 0;
  // 【2026-11-29】绑定入口（bindProfileToUser / bindCaptureToUser）已按「unionId×名字
  // 交叉验证 + 名字区服认领」解析出的同盟：直接采用，避免内部再按 union_id 解析时
  // 因弃用污染 id 而重复建盟。
  const hintAid = Number(opts && opts.hintAid) || 0;
  // 【2026-11-19】同盟号在「游戏概况自动建盟」时就要生成，否则绑定前拿不到 STZB- 号；
  // 建盟人一并落到 created_by / founder_id，避免「建了盟但没建立者、没加入」。
  const out = { unionId, unionName, aid: null, created: false, renamed: false, publicId: null };

  if (hintAid) {
    let hint = null;
    try { hint = q.get('SELECT * FROM alliances WHERE id = ?', [hintAid]); } catch (e) { hint = null; }
    if (hint) {
      out.aid = hint.id;
      const locked = Number(hint.name_locked) === 1;
      if (unionName && unionName !== hint.name && !locked) {
        try { q.run('UPDATE alliances SET name = ? WHERE id = ?', [unionName, hint.id]); out.renamed = true; }
        catch (e) { /* UNIQUE 冲突：保留原名 */ }
      }
      try {
        q.run('UPDATE alliances SET game_union_name = ?, union_id = COALESCE(?, union_id) WHERE id = ?',
          [unionName || null, unionId, hint.id]);
      } catch (e) { /* 老库缺列 */ }
      try { out.publicId = account.ensurePublicId(hint.id, d.serverName || d.serviceId); } catch (e) {}
      if (owner) {
        try {
          q.run('UPDATE alliances SET created_by = COALESCE(created_by, ?), founder_id = ? WHERE id = ? AND (founder_id IS NULL OR founder_id = 0)',
            [owner.id, owner.id, hint.id]);
        } catch (e) {}
      }
      return out;
    }
  }

  // 老库可能还没 ALTER 出 union_id：整条查询 try/catch，失败就退化为按名字匹配。
  // 按名字匹配同时也让「历史手填、union_id 为 NULL」的盟被认领，避免重复建盟。
  let row = null;
  if (unionId) {
    try { row = q.get('SELECT * FROM alliances WHERE union_id = ?', [unionId]); }
    catch (e) { row = null; }
    // 【2026-11-29】unionId 命中已有盟后，若盟名与本次上报的盟名冲突：
    //   · 触发者是本盟绑定成员 → 视为游戏内正常改名，放行；
    //   · 触发者是路人（没绑这个盟）→ 拒绝认领/改名/写 union_id（防跨服撞号劫持）。
    if (row && actorUid && !isLegion(row) && unionName &&
        allianceGameNameOf(row) && normUnionName(allianceGameNameOf(row)) !== normUnionName(unionName)) {
      const bound = q.get('SELECT id FROM user_alliance_bindings WHERE user_id = ? AND alliance_id = ?', [actorUid, row.id]);
      if (!bound) {
        console.log('[bind] 拒绝非成员改盟名：unionId=' + unionId + ' #' + row.id +
          '「' + allianceGameNameOf(row) + '」被上报为「' + unionName + '」（uid=' + actorUid + ' 未绑定该盟）');
        out.aid = row.id;
        out.reason = 'rename_blocked';
        return out;
      }
    }
  }
  // 【重名改造】允许同名并存：只有 union_id 为空的历史盟才按名字回退认领；
  // 若已有多个同名盟（重名），取最早一条，避免游戏同步反复新建。
  // 【2026-11-27】按名字认领必须校验区服 —— 跨区同名盟太常见，别人在别的区一绑定
  // 就把你这个盟认领走（写 union_id、改名字、抢建立者），站内看着就是「别人的绑定
  // 把我自己的同盟改了」。站内这个盟没登记过区服时才允许认领，认领后区服一并落账。
  if (!row && unionName) {
    const cand = q.get('SELECT * FROM alliances WHERE name = ? AND (union_id IS NULL OR union_id = 0) ORDER BY id ASC LIMIT 1') || null;
    if (cand) {
      const zk = zoneKeyOf(d.serviceId, d.serverName);
      let bz = '';
      try {
        const b = q.get(`SELECT zone_key FROM user_alliance_bindings
                          WHERE alliance_id = ? AND COALESCE(zone_key,'') <> '' LIMIT 1`, cand.id);
        bz = String((b && b.zone_key) || '');
      } catch (e) { bz = ''; }
      /* 【2026-12-02 审计 M5】只有「站内区服」和「本次上报区服」都拿到且一致才认领。
         以前 `!bz || !zk` 直接放行 —— 任何一边缺区服，别服同名盟就能被认领走
         （写 union_id、改名、抢建立者）。判不出来时宁可不认领：让用户凭同盟号绑定，
         重复的盟由管理员合并，比被人劫持好。 */
      if (bz && zk && bz === zk) row = cand;
      else {
        console.log('[bind] 不认领同名同盟 #' + cand.id + '（区服判不了或不等：站内 '
          + (bz || '未知') + ' / 本次 ' + (zk || '未知') + '）—— 如需合并请用同盟号绑定');
      }
    }
  }

  if (row) {
    out.aid = row.id;
    const locked = Number(row.name_locked) === 1;
    if (unionName && unionName !== row.name && !locked) {
      // 改名单独一条语句：新名与其它盟冲突时只放弃改名，不影响后面的概况同步。
      try { q.run('UPDATE alliances SET name = ? WHERE id = ?', [unionName, row.id]); out.renamed = true; }
      catch (e) { /* UNIQUE 冲突：保留原名 */ }
    }
    // name_locked=1 时不碰 name，只把游戏概况同步进来（game_union_name / union_id）。
    try {
      q.run('UPDATE alliances SET game_union_name = ?, union_id = COALESCE(?, union_id) WHERE id = ?',
        [unionName || null, unionId, row.id]);
    } catch (e) { /* 老库缺这几列：忽略，name 仍已按上面同步 */ }
    try { out.publicId = account.ensurePublicId(row.id, d.serverName || d.serviceId); } catch (e) { /* 老库缺列 */ }
    if (owner) {
      try {
        q.run('UPDATE alliances SET created_by = COALESCE(created_by, ?), founder_id = ? WHERE id = ? AND (founder_id IS NULL OR founder_id = 0)',
          [owner.id, owner.id, row.id]);
      } catch (e) {}
    }
    return out;
  }

  // 找不到对应行：按游戏同盟名新建。owner 存在时（用户主动绑定/建盟）直接把关系落到人。
  // 【2026-11-21 同盟机制】数据端看到 cmd100 只记「游戏里有这个盟」（game_union_info），
  // 不再自动建站内同盟 —— 必须有真实成员主动绑定，且该成员在游戏里带官职，才建盟。
  if (!owner) {
    out.reason = 'not_created';
    return out;
  }
  const insertName = unionName || ('游戏同盟' + (unionId || ''));
  try {
    q.run(`INSERT INTO alliances
      (name,kind,org_type,merged_view,created_by,created_at,union_id,game_union_name,sync_enabled,founder_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [insertName, 'main', 'alliance', 1, owner ? owner.id : null, now(), unionId, unionName || insertName, 1,
        owner ? owner.id : null]);
  } catch (e) {
    if (/no such column/i.test(String(e && e.message))) {
      // 老库缺新列：退回与 createOrg 完全一致的基础 INSERT。
      q.run('INSERT INTO alliances (name,kind,org_type,merged_view,created_by,created_at) VALUES (?,?,?,?,?,?)',
        [insertName, 'main', 'alliance', 1, owner ? owner.id : null, now()]);
    } else {
      throw e;
    }
  }
  out.aid = Number(q.lastInsertRowid()) || null;
  // 建盟即生成同盟号：绑定完成当场就能把同盟号发给其他成员。
  if (out.aid) {
    try { out.publicId = account.ensurePublicId(out.aid, d.serverName || d.serviceId); } catch (e) { /* 老库缺列 */ }
  }
  out.created = true;
  // 【2026-11-21】绑定即建盟：和手工建盟一样默认开入盟审核，
  // 这样别人凭同盟号申请时才有「待审 + 内政截图」这一环。
  if (out.aid) {
    try {
      q.run(`INSERT INTO alliance_join_settings (alliance_id, approval_enabled, leave_cooldown_hours, blacklist_enabled, updated_by, updated_at)
             VALUES (?,1,0,1,?,?) ON CONFLICT(alliance_id) DO UPDATE SET approval_enabled=1`,
        [out.aid, String(owner.id || ''), now()]);
    } catch (e) { /* 表由 v1_core.init 建，缺失时忽略 */ }
  }
  return out;
}

/* 回填老数据的 union_id：导出但不在 init 里自动跑，由维护脚本/主 agent 显式调用。
   1) game_union_info.union_name = alliances.name 精确匹配；
   2) 匹配不上再用 battle_report_other.attack_union_name 全局众数反查 game_union_info
      （该表在同盟库、主库常为空，分库后也拿不到 per-alliance 明细，故只作保守兜底；
        try/catch 包住，取不到就跳过）；
   3) 仍匹配不上留 NULL，等人工确认，绝不瞎猜。 */
function backfillAllianceUnionId() {
  let rows;
  try { rows = q.all('SELECT id, name FROM alliances WHERE union_id IS NULL'); }
  catch (e) { rows = q.all('SELECT id, name FROM alliances'); }
  const matchedIds = [];
  const unmatched = [];
  for (const a of rows) {
    let uid = null;
    try {
      const g = q.get('SELECT union_id FROM game_union_info WHERE union_name = ?', [a.name]);
      if (g) uid = g.union_id;
    } catch (e) { /* 缺表：跳过 */ }
    if (!uid) {
      try {
        const top = q.get(`SELECT attack_union_name AS n, COUNT(*) AS c FROM battle_report_other
          WHERE attack_union_name IS NOT NULL AND attack_union_name <> ''
          GROUP BY attack_union_name ORDER BY c DESC LIMIT 1`);
        if (top && top.n) {
          const g2 = q.get('SELECT union_id FROM game_union_info WHERE union_name = ?', [top.n]);
          if (g2) uid = g2.union_id;
        }
      } catch (e) { /* 主库没有战报数据：跳过 */ }
    }
    if (!uid) { unmatched.push(a.id); continue; }
    try {
      q.run('UPDATE alliances SET union_id = ?, game_union_name = COALESCE(game_union_name, ?) WHERE id = ?',
        [uid, a.name, a.id]);
      matchedIds.push(a.id);
    } catch (e) { unmatched.push(a.id); }   // 老库缺列：留待人工
  }
  return { matched: matchedIds.length, matchedIds, unmatched };
}

// 建立同盟 / 建立大团 / 建立标准团
router.post('/alliances', requireAuth, wrap((req, res) => {
  const body = req.body || {};
  const orgType = ORG_TYPES[body.orgType] ? body.orgType : 'alliance';
  // 任务 #28：新建同盟优先从游戏 cmd100 概况同步，站长手填的名字不覆盖游戏名
  // （name_locked 默认 0，后续上报会自动跟随游戏改名）。
  const wantName = String(body.name || '').trim();
  const wantUnionId = Number(body.unionId || body.union_id) || null;
  if (wantName) {
    let gu = null;
    if (wantUnionId) {
      try { gu = q.get('SELECT * FROM game_union_info WHERE union_id = ?', [wantUnionId]); } catch (e) { gu = null; }
    }
    if (!gu) {
      try { gu = q.get('SELECT * FROM game_union_info WHERE union_name = ? ORDER BY updated_at DESC LIMIT 1', [wantName]); } catch (e) { gu = null; }
    }
    if (gu && req.user.alliance_id) {
      const cur = allianceById(req.user.alliance_id);
      if (cur) return res.status(400).json({ error: `当前已加入「${cur.name}」，请先退出后再加入` });
    }
    if (gu) {
      let bound = null;
      try { bound = q.get('SELECT id FROM alliances WHERE union_id = ?', [gu.union_id]); } catch (e) { bound = null; }
      // 【重名改造】同名同盟可以并存，只有 union_id 命中才算已绑定；不再按 name 兜底认领。

      if (!bound) {
        // 【2026-11-19】按游戏概况建盟后必须让操作者真正入盟并建立者/同盟号齐全，
        // 不能只返回一个空壳组织。
        const r = bindGameUnionToAlliance({ unionId: gu.union_id, unionName: gu.union_name }, req.user);
        ensureAllianceBinding(req.user.id, r.aid, { role: 'main', rank: '君主', verifiedBy: 'create-game' });
        const a = q.get('SELECT * FROM alliances WHERE id = ?', [r.aid]);
        return res.json(Object.assign({}, orgSummary(a), {
          syncedFromGame: true, joined: true, publicId: r.publicId, notice: '已从游戏同盟同步并加入'
        }));
      }
    }
  }
  const r = createOrg(req.user, body.name, orgType, { parentId: body.parentId || body.parent_id });
  if (r.error) return res.status(400).json({ error: r.error });
  res.json(r.org);
}));

// 解散同盟 / 解散团：首领本人即可操作，解散后账号回到未绑定状态
router.delete('/alliances/:id/disband', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const a = allianceById(id);
  if (!a) return res.status(404).json({ error: '组织不存在' });
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const name = String((req.body || {}).name || (req.query && req.query.name) || '').trim();
  if (name && name !== a.name) return res.status(400).json({ error: '确认名称与组织名不一致' });
  const label = orgSpec(a).label;
  const subs = q.all('SELECT id FROM alliances WHERE parent_id = ?', id);
  const sb = q.get('SELECT id FROM sandboxes WHERE alliance_id = ?', id);
  if (sb) {
    q.run('DELETE FROM sandbox_tiles WHERE sandbox_id = ?', sb.id);
    q.run('DELETE FROM sandbox_allies WHERE sandbox_id = ?', sb.id);
    q.run('DELETE FROM sandboxes WHERE id = ?', sb.id);
  }
  q.run('DELETE FROM alliance_members WHERE alliance_id = ?', id);
  q.run('DELETE FROM alliance_tasks WHERE alliance_id = ?', id);
  q.run('DELETE FROM member_files WHERE alliance_id = ?', id);
  q.run('DELETE FROM road_reports WHERE alliance_id = ?', id);
  q.run('DELETE FROM data_visibility WHERE alliance_id = ?', id);
  q.run('DELETE FROM alliance_contribution_config WHERE alliance_id = ?', id);
  q.run("DELETE FROM alliance_applications WHERE alliance_id = ? OR (status = 'pending' AND alliance_name = ?)", id, a.name);
  q.run('DELETE FROM alliance_merge WHERE main_alliance_id = ? OR sub_alliance_id = ?', id, id);
  for (const s of subs) q.run('UPDATE alliances SET parent_id = NULL, kind = ? WHERE id = ?', 'main', s.id);
  DB.invalidateAidCache();
  // 【#72】团解散：只清 legion_id；同盟解散：清 alliance_id。
  // 但两种情况都要把「指向本组织的」那一列清干净，且不能误伤玩家在另一个组织的归属。
  if (isLegion(a)) {
    q.run("UPDATE users SET legion_id = NULL, legion_rank = '成员' WHERE legion_id = ?", id);
  } else {
    q.run("UPDATE users SET alliance_id = NULL, alliance_rank = '成员', group_name = NULL WHERE alliance_id = ?", id);
    q.run("UPDATE users SET legion_id = NULL, legion_rank = '成员' WHERE legion_id = ?", id);
  }
  q.run('DELETE FROM alliances WHERE id = ?', id);
  // 审计：删同盟影响成员、任务、沙盘、主题，不可逆
  audit(req, 'alliance_delete', {
    targetType: 'alliance', targetId: id, targetName: a.name,
    detail: `解散${label}「${a.name}」，同时清理成员/任务/沙盘/铺路/合并记录，释放 ${subs.length} 个下级组织`,
    allianceId: id
  });
  res.json({ ok: true, disbanded: { id, name: a.name, label }, freed: subs.length });
}));

// 个人资料页：上传内政截图申请加入 / 创建同盟
router.post('/alliances/apply', requireAuth, wrap((req, res) => {
  const body = req.body || {};
  const mode = body.mode === 'create' ? 'create' : 'join';
  const allianceName = String(body.allianceName || '').trim();
  if (!allianceName) return res.status(400).json({ error: '请填写同盟名称' });
  if (allianceName.length > 30) return res.status(400).json({ error: '同盟名称最多 30 个字符' });
  if (req.user.alliance_id) {
    const joined = q.get('SELECT * FROM alliances WHERE id = ?', req.user.alliance_id);
    // 【#72】已经是同盟成员的人依然可以申请加入「团」——团与同盟共存。
    // 只有申请加入另一个同盟时才需要先退出当前同盟。
    const targetOrg = q.get('SELECT * FROM alliances WHERE name = ?', allianceName);
    if (joined && !(targetOrg && isLegion(targetOrg))) {
      return res.status(400).json({ error: '已加入「' + joined.name + '」，请先退出后再申请' });
    }
  }
  // 【2026-11-21】内政截图改为「可选」：现场传的优先，没传就用个人主页里预上传的那张。
  // 「内政截图预上传」保存在服务器，最多留 30 天（见 /profile/preshot）。
  const shotNow = saveDataUrl(body.screenshot, 'ally');
  const pre = latestPreShot(req.user.id);
  const screenshot = shotNow || (pre && pre.path) || null;
  const gameName = String(body.gameName || req.user.game_name || '').trim();
  const gameId = String(body.gameId || req.user.game_id || '').trim();
  if (!gameName) return res.status(400).json({ error: '请填写游戏名称' });
  if (!/^#\d+$/.test(gameId)) return res.status(400).json({ error: '游戏 ID 格式应为 #数字' });
  if (gameName !== req.user.game_name || gameId !== req.user.game_id) {
    // 【2026-11-21】游戏名称 / 游戏ID 允许重复，不再查占用
    q.run('UPDATE users SET game_name = ?, game_id = ?, avatar_text = ? WHERE id = ?',
      gameName, gameId, gameName.slice(0, 1), req.user.id);
    // 【2026-11-28】个人库文件名含游戏名（账号-游戏名.sqlite），改名后立即失效命名缓存，
    // 下一次读写个人库时自动把库文件重命名到新名
    try { require('./db').invalidateNameCaches(); } catch (e) {}
  }
  const user = q.get('SELECT * FROM users WHERE id = ?', req.user.id);
  const lines = ocrLines(body.ocrLines);
  const verify = verifyInternalAffairs(lines, user, allianceName);
  const existing = q.get('SELECT * FROM alliances WHERE name = ?', allianceName);
  if (mode === 'create') {
    // 【重名改造】同名同盟允许并存，唯一标识为同盟号；创建者即建立者。
    if (!verify.ok) {
      return res.status(400).json({
        error: '内政截图校验未通过，创建同盟需要识别到玩家名称、数字 ID 与同盟名称',
        checks: verify.checks
      });
    }
    q.run('INSERT INTO alliances (name,kind,merged_view,created_by,created_at,founder_id) VALUES (?,?,?,?,?,?)',
      allianceName, 'main', 1, user.id, now(), user.id);
    const created = q.get('SELECT * FROM alliances WHERE id = ?', q.lastInsertRowid());
    // 建盟即入盟并生成同盟号/绑定记录，避免「建了盟却没加入」
    ensureAllianceBinding(user.id, created.id, { role: 'main', rank: '君主', verifiedBy: 'register-shot' });
    return res.json({
      auto: true, created: true, joined: true,
      allianceId: created.id, allianceName: created.name, checks: verify.checks
    });
  }
  if (!existing) return res.status(404).json({ error: '同盟不存在，请确认名称或改为创建同盟', checks: verify.checks });
  const cap = capacityOf(existing);
  if (verify.ok && cap && memberCount(existing.id) >= cap) {
    return res.status(400).json({ error: `「${existing.name}」已达人数上限 ${cap} 人`, checks: verify.checks });
  }
  if (verify.ok) {
    const claimedRank = String(body.rank || req.user.game_rank || '').trim().slice(0, 12);
    const link = linkMember(existing, user, claimedRank);
    // 内政校验通过 = 直接入盟，绑定记录同步落库
    try { ensureAllianceBinding(user.id, existing.id, { role: 'main', verifiedBy: 'apply-auto' }); } catch (e) { /* 已有绑定不重复写 */ }
    if (claimedRank) q.run('UPDATE users SET game_rank = ? WHERE id = ?', claimedRank, user.id);
    return res.json({
      auto: true, joined: true, allianceId: existing.id, allianceName: existing.name,
      rank: link.rank, gameRank: claimedRank, matched: link.matched, checks: verify.checks
    });
  }
  const appId = writeApplication({
    user_id: user.id, kind: 'join', alliance_id: existing.id, alliance_name: existing.name,
    game_name: gameName, game_id: gameId, ocr_ok: 0, ocr_lines: lines, screenshot_path: screenshot
  });
  res.json({
    auto: false, pending: true, applicationId: appId,
    allianceId: existing.id, allianceName: existing.name, checks: verify.checks
  });
}));

router.get('/alliances/my-application', requireAuth, wrap((req, res) => {
  const app = pendingApplication(req.user.id);
  if (!app) return res.json({ application: null });
  res.json({
    application: {
      id: app.id,
      kind: app.kind,
      allianceId: app.alliance_id,
      allianceName: app.alliance_name,
      status: app.status,
      createdAt: app.created_at
    }
  });
}));

/* ===================== 绑定同盟（数据端捕获一次同盟主页即可绑定）=====================
   用户需求：把「建立同盟」改为「绑定同盟」——打开数据端进入一次要绑定的同盟主页，
   数据端上报 cmd100 同盟概况后，服务端为当前账号记录一条 pending 捕获；网页轮询到后弹出
   「确定绑定同盟（同盟名）吗？」确认框；确认后落库为绑定关系。一个账号最多绑定 1 个主盟 + 3 个分盟，
   各绑定可独立开关（控制数据/战报/沙盘是否并入展示）。 */

function ensureBindTables() {
  try {
    q.run(`CREATE TABLE IF NOT EXISTS capture_pending_unions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      union_id INTEGER NOT NULL,
      union_name TEXT,
      captured_at TEXT
    )`);
    q.run(`CREATE TABLE IF NOT EXISTS user_alliance_bindings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      alliance_id INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'sub',
      slot INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT
    )`);
    q.run(`CREATE INDEX IF NOT EXISTS idx_cap_pending_user ON capture_pending_unions(user_id, captured_at)`);
    q.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_user_binding_aid ON user_alliance_bindings(user_id, alliance_id)`);
    // 2026-11-06：绑定改为「用个人主页验证区服 + 同盟」。
    // 绑定时把区服、游戏同盟名、角色名一起落库，用于「同区服 3 个 + 其他区服 1 个」的额度判断。
    if (!ensureBindTables._colsDone) {
      try {
        const cols = q.all('PRAGMA table_info(user_alliance_bindings)').map(c => c.name);
        ['service_id TEXT', 'server_name TEXT', 'union_name TEXT', 'role_name TEXT', 'role_id TEXT', 'zone_key TEXT', 'verified_by TEXT']
          .forEach(def => {
            const col = def.split(' ')[0];
            if (!cols.includes(col)) q.run('ALTER TABLE user_alliance_bindings ADD COLUMN ' + def);
          });
        ensureBindTables._colsDone = true;
      } catch (e) { /* 忽略，下次再试 */ }
    }
    // 个人主页（主公簿）捕获：数据端看到一次别的玩家 / 自己的个人主页就记一条
    q.run(`CREATE TABLE IF NOT EXISTS capture_pending_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      service_id TEXT,
      server_name TEXT,
      role_name TEXT,
      role_id TEXT,
      union_name TEXT,
      alliance_name TEXT,
      union_id INTEGER,
      client_id TEXT,
      captured_at TEXT
    )`);
    // 【2026-11-21】官职是「能不能建盟 / 能不能用管理工具」的判据，个人主页里就有
    if (!ensureBindTables._profileCols) {
      try {
        const cols = q.all('PRAGMA table_info(capture_pending_profiles)').map(c => c.name);
        ['office TEXT', 'office_id INTEGER'].forEach(def => {
          const col = def.split(' ')[0];
          if (!cols.includes(col)) q.run('ALTER TABLE capture_pending_profiles ADD COLUMN ' + def);
        });
        ensureBindTables._profileCols = true;
      } catch (e) { /* 下次再试 */ }
    }
    // 【2026-11-28】记下这条主页是从哪台数据端、哪个游戏同盟抓到的：
    // 别盟的主页不该进这个账号的绑定凭据，宁可让用户重抓一次自己的角色。
    if (!ensureBindTables._profileCols2) {
      try {
        const cols = q.all('PRAGMA table_info(capture_pending_profiles)').map(c => c.name);
        ['union_id INTEGER', 'client_id TEXT'].forEach(def => {
          const col = def.split(' ')[0];
          if (!cols.includes(col)) q.run('ALTER TABLE capture_pending_profiles ADD COLUMN ' + def);
        });
        ensureBindTables._profileCols2 = true;
      } catch (e) { /* 下次再试 */ }
    }
    q.run('CREATE INDEX IF NOT EXISTS idx_cap_profile_user ON capture_pending_profiles(user_id, captured_at)');
  } catch (e) { /* 表已存在则忽略 */ }
}

/* 最近一次个人主页捕获（绑定同盟时用来验证区服 + 同盟） */
function recordProfileCapturePending(userId, info, ctx) {
  if (!userId) return null;
  const d = info || {};
  ensureBindTables();
  const serviceId = String(d.serviceId || d.service_id || '').trim();
  const serverName = String(d.serverName || d.server_name || '').trim();
  const roleName = String(d.roleName || d.role_name || '').trim();
  const unionName = String(d.unionName || d.union_name || d.allianceName || d.alliance_name || '').trim();
  if (!serviceId && !serverName && !unionName) return null;
  const office = String(d.office || d.officeName || '').trim();
  const c = ctx || {};
  // 【2026-11-29】claim 的 unionId 是「设备最近一次看到的 cmd100」，会因翻看别盟页面翻转；
  // 撞 union_id（每服独立编号）时更会把别盟 id 贴到主页上。落库前交叉验证：
  // 该 unionId 在 game_union_info 里的名字与主页盟名对得上才采信，否则置空（绑定改按名字解析）。
  let claimUnionId = Number(c.unionId || d.unionId || d.union_id) || null;
  if (claimUnionId && unionName) {
    try {
      const gi = q.all('SELECT union_name FROM game_union_info WHERE union_id = ?', [claimUnionId]) || [];
      const norm = normUnionName;
      const ok = gi.some(r => norm(r.union_name) === norm(unionName));
      if (gi.length && !ok) {
        console.log('[bind] 主页凭据弃用 unionId=' + claimUnionId + '（概况名与主页盟名「' + unionName + '」不一致）');
        claimUnionId = null;
      }
    } catch (e) { /* 表缺失：保守起见保留原值 */ }
  }
  const unionId = claimUnionId;
  q.run(`INSERT INTO capture_pending_profiles (user_id, service_id, server_name, role_name, role_id, union_name, alliance_name, office, office_id, union_id, client_id, captured_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [userId, serviceId || null, serverName || null, roleName || null,
      String(d.roleId || d.role_id || '').trim() || null, unionName || null,
      String(d.allianceName || d.alliance_name || '').trim() || null, office || null,
      Number(d.officeId || d.office_id) > 0 ? Number(d.officeId || d.office_id) : null,
      unionId, String(c.clientId || '').trim() || null, now()]);
  // 只保留最近 20 条，避免无上限增长
  const keep = q.get('SELECT COUNT(*) AS n FROM capture_pending_profiles WHERE user_id = ?', [userId]);
  if (keep && n2(keep.n) > 20) {
    q.run(`DELETE FROM capture_pending_profiles WHERE user_id = ? AND id NOT IN
           (SELECT id FROM capture_pending_profiles WHERE user_id = ? ORDER BY id DESC LIMIT 20)`, [userId, userId]);
  }
  return true;
}

/* 绑定额度规则：同一个区服最多 3 个同盟，其他区服合计最多 1 个同盟。
   以「最早绑定的那个区服」为本区服。 */
const BIND_HOME_ZONE_LIMIT = 3;
const BIND_OTHER_ZONE_LIMIT = 1;

function zoneKeyOf(serviceId, serverName) {
  const s = String(serviceId || '').trim();
  if (s) return 'sid:' + s;
  const n = String(serverName || '').trim();
  return n ? 'srv:' + n : '';
}

function bindingQuota(userId) {
  ensureBindTables();
  const rows = q.all('SELECT zone_key, service_id, server_name FROM user_alliance_bindings WHERE user_id = ? ORDER BY id ASC', [userId]);
  const home = rows.length ? (rows[0].zone_key || '') : '';
  const homeCount = rows.filter(r => (r.zone_key || '') === home).length;
  const otherCount = rows.filter(r => (r.zone_key || '') !== home).length;
  return {
    homeZone: home,
    homeZoneLabel: rows.length ? (rows[0].server_name || rows[0].service_id || '') : '',
    homeCount, otherCount,
    homeLimit: BIND_HOME_ZONE_LIMIT, otherLimit: BIND_OTHER_ZONE_LIMIT
  };
}

// 数据端每次上报 cmd100 时调用：把这次捕获记到发起上报的账号名下，供网页确认绑定。
function recordCapturePending(userId, info) {
  if (!userId) return null;
  const d = info || {};
  const unionId = Number(d.unionId || d.union_id) || null;
  const unionName = String(d.unionName || d.name || d.union_name || '').trim();
  if (!unionId && !unionName) return null;
  ensureBindTables();
  const existing = q.get('SELECT id FROM capture_pending_unions WHERE user_id = ? AND union_id = ?', [userId, unionId || -1]);
  if (existing) {
    q.run('UPDATE capture_pending_unions SET union_name = ?, captured_at = ? WHERE id = ?', [unionName || null, now(), existing.id]);
    return existing.id;
  }
  q.run('INSERT INTO capture_pending_unions (user_id, union_id, union_name, captured_at) VALUES (?,?,?,?)',
    [userId, unionId || 0, unionName || null, now()]);
  return q.get('SELECT id FROM capture_pending_unions WHERE user_id = ? ORDER BY id DESC LIMIT 1', [userId]).id;
}

// 返回当前账号的绑定列表（主盟 + 分盟，含同盟名与 game 概况）
function listMyBindings(userId) {
  ensureBindTables();
  const rows = q.all(`SELECT b.*, a.name AS alliance_name, a.kind, a.union_id, a.game_union_name
    FROM user_alliance_bindings b LEFT JOIN alliances a ON a.id = b.alliance_id
    WHERE b.user_id = ? ORDER BY b.role = 'main' DESC, b.slot ASC`, [userId]);
  return rows.map(r => {
    let publicId = '', founder = false;
    try {
      const a = q.get('SELECT public_id, founder_id FROM alliances WHERE id = ?', [r.alliance_id]);
      publicId = (a && a.public_id) || '';
      founder = !!(a && a.founder_id && Number(a.founder_id) === Number(r.user_id));
    } catch (e) {}
    return {
      id: r.id, allianceId: r.alliance_id, role: r.role, slot: r.slot,
      enabled: Number(r.enabled) === 1,
      allianceName: r.alliance_name || ('同盟#' + r.alliance_id),
      publicId, founder, verifiedBy: r.verified_by || '',
      unionId: r.union_id || null,
      unionName: r.game_union_name || r.union_name || null,
      serviceId: r.service_id || '', serverName: r.server_name || '',
      zoneKey: r.zone_key || '', roleName: r.role_name || '', gameId: r.role_id || ''
    };
  });
}

/* 解绑 = 退出该同盟的成员关系：绑定记录与同盟成员行必须一起清掉，
   否则又会出现「已解绑但还在盟里」的分叉。主盟被解绑时把主归属让给下一个绑定。 */
function removeAllianceBinding(userId, id) {
  ensureBindTables();
  const uid = Number(userId);
  const b = q.get('SELECT * FROM user_alliance_bindings WHERE id = ? AND user_id = ?', [Number(id), uid]);
  if (!b) return null;
  const u = q.get('SELECT * FROM users WHERE id = ?', [uid]);
  const a = allianceById(b.alliance_id);
  q.run('DELETE FROM user_alliance_bindings WHERE id = ?', [b.id]);
  const still = q.get('SELECT id FROM user_alliance_bindings WHERE user_id = ? AND alliance_id = ?', [uid, b.alliance_id]);
  if (!still && a && !isLegion(a) && u) {
    const gname = String(u.game_name || u.nickname || u.username || '').trim();
    if (gname) inOrg(a.id, () => q.run('DELETE FROM alliance_members WHERE alliance_id = ? AND member_name = ?', [a.id, gname]));
  }
  const activeAid = Number(u && u.alliance_id) || 0;
  if (activeAid === Number(b.alliance_id) || b.role === 'main') {
    const next = q.get(`SELECT * FROM user_alliance_bindings WHERE user_id = ? AND enabled = 1
                        ORDER BY role = 'main' DESC, slot ASC LIMIT 1`, [uid]);
    q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?',
      [next ? next.alliance_id : null, '成员', uid]);
  }
  return { ok: true, id: b.id };
}

/* ===================== 绑定 = 加入/建立同盟（统一入口） =====================
 * 【2026-11-19】历史上「绑定同盟」只写 user_alliance_bindings，另一套「同盟体系」写
 * alliances/alliance_members/users.alliance_id，两套各走各的 → 绑完了却没入盟。
 * 现在所有路径（数据获取个人主页、手填绑定、同盟号申请通过、注册填号、内政截图自动通过）
 * 都必须走这里：一条绑定记录 + 一条同盟成员记录 + 账号主归属 + 同盟号 + 建立者，一次落齐。
 */
function ensureAllianceBinding(userId, aid, opts) {
  ensureBindTables();
  const d = opts || {};
  const uid = Number(userId);
  const a = allianceById(Number(aid));
  const u = q.get('SELECT * FROM users WHERE id = ?', [uid]);
  if (!u) throw new Error('账号不存在');
  if (!a) throw new Error('同盟不存在');
  if (isLegion(a)) return null;   // 团走 legion_id，不占主盟/分盟名额

  const dup = q.get('SELECT * FROM user_alliance_bindings WHERE user_id = ? AND alliance_id = ?', [uid, a.id]);
  if (dup) {
    // 已绑过：补齐区服信息，不重复加成员、不覆盖建立者
    if (d.zoneKey || d.serviceId || d.serverName || d.unionName || d.roleName) {
      q.run(`UPDATE user_alliance_bindings
             SET service_id = COALESCE(?, service_id), server_name = COALESCE(?, server_name),
                 union_name = COALESCE(?, union_name), role_name = COALESCE(?, role_name),
                 role_id = COALESCE(?, role_id), zone_key = COALESCE(?, zone_key) WHERE id = ?`,
        [d.serviceId || null, d.serverName || null, d.unionName || null, d.roleName || null, d.gameId || d.roleId || null, d.zoneKey || null, dup.id]);
    }
    // 重新绑定 = 游戏官职可能变了：站内官职跟着升，但不降级手工任命的更高官职。
    if (d.rank && rankWeight(d.rank) > rankWeight(u.alliance_rank)) {
      try {
        const mr = inOrg(a.id, () => q.get('SELECT id FROM alliance_members WHERE alliance_id = ? AND member_name = ?', [a.id, u.game_name || '']));
        if (mr && !checkRankLimit(a.id, d.rank, u.group_name || '', mr.id)) {
          q.run('UPDATE alliance_members SET rank = ? WHERE id = ?', [d.rank, mr.id]);
          q.run('UPDATE users SET alliance_rank = ? WHERE id = ?', [d.rank, uid]);
        }
      } catch (e) { /* 官职上限/缺表：保持原样 */ }
    }
    return { id: dup.id, allianceId: a.id, role: dup.role, slot: dup.slot, enabled: Number(dup.enabled) === 1, already: true, publicId: account.ensurePublicId(a.id, d.serverName || d.serviceId) };
  }

  const rows = q.all('SELECT * FROM user_alliance_bindings WHERE user_id = ? ORDER BY id ASC', [uid]);
  const hasMain = rows.some(r => r.role === 'main');
  let role = d.role === 'main' || d.role === 'sub' ? d.role : (hasMain ? 'sub' : 'main');
  if (role === 'main' && hasMain && !d.forceMain) role = 'sub';
  let slot = role === 'main' ? 0 : (Number(d.slot) || 0);
  if (role === 'sub' && ![1, 2, 3].includes(slot)) slot = [1, 2, 3].find(s => !rows.some(x => x.role === 'sub' && x.slot === s)) || 0;
  if (!slot && rows.some(x => x.role === 'sub' && x.slot === 0)) throw new Error('已达上限：最多绑定 1 个主盟 + 3 个分盟');

  // 区服额度：同区 3 个 + 跨区 1 个（共 4 个）。
  // 【2026-11-28 放开跨区】11-24 起曾一度禁止跨区绑定；现在按新口径允许：
  // 额度由 BIND_HOME_ZONE_LIMIT(3) / BIND_OTHER_ZONE_LIMIT(1) 控制，不再一刀切拒绝。
  const zoneKey = d.zoneKey || zoneKeyOf(d.serviceId, d.serverName);
  if (zoneKey) {
    const homeKey = rows.length ? (rows[0].zone_key || '') : zoneKey;
    const same = rows.filter(r => (r.zone_key || '') === zoneKey);
    if (zoneKey === homeKey) {
      if (same.length >= BIND_HOME_ZONE_LIMIT) throw new Error(`本区服最多绑定 ${BIND_HOME_ZONE_LIMIT} 个同盟，已满。如需更换请先解绑。`);
    } else if (rows.filter(r => (r.zone_key || '') !== homeKey).length >= BIND_OTHER_ZONE_LIMIT) {
      throw new Error(`跨区最多绑定 ${BIND_OTHER_ZONE_LIMIT} 个同盟，已满（本区服最多 ${BIND_HOME_ZONE_LIMIT} 个）。如需更换请先解绑。`);
    }
  }

  const prevAid = Number(u.alliance_id) || 0;
  const prevRank = u.alliance_rank || '成员';
  q.run(`INSERT INTO user_alliance_bindings
          (user_id, alliance_id, role, slot, enabled, created_at, service_id, server_name, union_name, role_name, role_id, zone_key, verified_by)
          VALUES (?,?,?,?,1,?,?,?,?,?,?,?,?)`,
    [uid, a.id, role, slot, now(), d.serviceId || null, d.serverName || null, d.unionName || a.name || null,
      d.roleName || null, d.gameId || d.roleId || null, zoneKey || null, d.verifiedBy || 'bind']);
  const bid = q.get('SELECT id FROM user_alliance_bindings WHERE user_id = ? AND alliance_id = ?', [uid, a.id]).id;

  // 三个写点一次做齐：建立者、同盟号、成员行（成员行会写 users.alliance_id）
  ensureFounder(a.id, uid);
  let publicId = '';
  try { publicId = account.ensurePublicId(a.id, d.serverName || d.serviceId); } catch (e) {}
  const members = inOrg(a.id, () => q.all('SELECT id FROM alliance_members WHERE alliance_id = ? LIMIT 1', [a.id]));
  let wantRank = d.rank || (members.length ? '成员' : '君主');
  // 官职编制满了（例如已有 3 个官员）就按普通成员入盟，不硬塞
  if (wantRank && wantRank !== '君主') {
    try { if (checkRankLimit(a.id, wantRank, '', 0)) wantRank = '成员'; } catch (e) { /* 缺表 */ }
  }
  addAllianceMember(a.id, u, wantRank);
  // 分盟绑定不改变账号主归属：addAllianceMember 会顺手改掉，这里按绑定规则恢复。
  if (role === 'sub' && prevAid && prevAid !== Number(a.id)) {
    q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?', [prevAid, prevRank, uid]);
  }
  // 【2026-11-28 个人库⇄同盟库同步】入盟那一刻开始两个库互通：
  // 无盟期间抓在个人库（user_data/<uid>.sqlite）的数据合并进同盟库，
  // 去重合并不覆盖；游标幂等，量大时分批自动续。异步跑，不挡绑定返回。
  try {
    setTimeout(() => {
      try {
        const r = DB.migratePersonalToAlliance(uid, a.id);
        if (r.inserted || r.merged) {
          console.log(`[bind] 个人库并入同盟库 uid=${uid} aid=${a.id}: ` +
            `入库 ${r.inserted} 合并 ${r.merged}（未迁完会在下次手动同步续迁）`);
        }
      } catch (e) { console.warn('[bind] 个人库迁移失败（可用同步页手动重跑）:', (e && e.message) || e); }
    }, 1500);
  } catch (_) { /* 调度失败不影响绑定本身 */ }
  return { id: bid, allianceId: a.id, role, slot, enabled: true, already: false, publicId };
}

/* 观局（免费）= 原个人会员：可以凭同盟号加入同盟，但不能自行「绑定同盟」。
   绑定/改绑需要掌幕级（2 订阅 / 4 测试 / 6 签发）或站长。返回 null 表示放行，否则抛错给路由转成 400。 */
function assertCanBindAlliance(u) {
  if (!u) throw new Error('账号不存在');
  if (u.platform_role === '站长') return;
  if (isCoreTier(tierOf(u))) return;
  throw new Error('观局（免费）可以凭同盟号加入同盟；自行绑定同盟需要「掌幕」及以上。注册礼「掌幕 7 天」可在首页或订阅页免费激活。');
}

/* 用个人主页（主公簿）绑定同盟：区服 + 同盟名都来自数据端看到的那一页个人主页，
   规则「同一个区服最多 3 个同盟、其他区服合计最多 1 个同盟」。 */
function bindProfileToUser(userId, info, source) {
  ensureBindTables();
  const u = q.get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!u) throw new Error('账号不存在');
  assertCanBindAlliance(u);
  const d = info || {};
  const unionName = String(d.unionName || d.union_name || '').trim();
  const roleName = String(d.roleName || d.role_name || '').trim();
  const serviceId = String(d.serviceId || d.service_id || '').trim();
  const serverName = String(d.serverName || d.server_name || '').trim();
  if (!unionName) throw new Error('个人主页里没有读到同盟，请进入一个「有同盟」的角色主页再试');
  // 【2026-11-21】数据获取时会看到别人的主页：角色名对不上就不能拿去绑定/建盟，
  // 否则随便看一个敌盟盟主的主页就能在自己名下建出对方的盟。
  const norm = x => String(x || '').replace(/[\s\u00a0|｜丨·•]/g, '').toLowerCase();
  if (roleName && u.game_name && norm(roleName) !== norm(u.game_name)) {
    throw new Error(`这张个人主页是「${roleName}」的，和你账号的游戏名称「${u.game_name}」不一致，` +
      '请用数据端打开自己的个人主页后再绑定');
  }
  const zoneKey = zoneKeyOf(serviceId, serverName);
  if (!zoneKey) throw new Error('个人主页里没有读到区服，请确认数据端已抓到这个角色的主公簿');

  const rows = q.all('SELECT b.*, a.name AS alliance_name FROM user_alliance_bindings b LEFT JOIN alliances a ON a.id = b.alliance_id WHERE b.user_id = ? ORDER BY b.id ASC', [userId]);
  const homeKey = rows.length ? (rows[0].zone_key || '') : zoneKey;
  const sameZone = rows.filter(r => (r.zone_key || '') === zoneKey);

  // 同区服同名的同盟已经绑过：幂等返回
  const dup = sameZone.find(r => String(r.union_name || r.alliance_name || '') === unionName);
  if (dup) {
    return { already: true, binding: { id: dup.id, allianceId: dup.alliance_id, role: dup.role, slot: dup.slot }, alliance: allianceById(dup.alliance_id) };
  }

  // 【2026-11-28 放开跨区】允许绑定其他区服的同盟，额度照旧：同区 3 个 + 跨区 1 个。
  if (u.platform_role !== '站长' && rows.length && homeKey && zoneKey !== homeKey) {
    const otherZone = rows.filter(r => (r.zone_key || '') !== homeKey);
    if (otherZone.length >= BIND_OTHER_ZONE_LIMIT)
      throw new Error(`跨区最多绑定 ${BIND_OTHER_ZONE_LIMIT} 个同盟，已满。如需更换请先解绑。`);
  }

  if (zoneKey === homeKey) {
    if (sameZone.length >= BIND_HOME_ZONE_LIMIT)
      throw new Error(`本区服最多绑定 ${BIND_HOME_ZONE_LIMIT} 个同盟，已满。如需更换请先解绑。`);
  } else {
    const otherZone = rows.filter(r => (r.zone_key || '') !== homeKey);
    if (otherZone.length >= BIND_OTHER_ZONE_LIMIT)
      throw new Error(`其他区服最多绑定 ${BIND_OTHER_ZONE_LIMIT} 个同盟，已满（本区服「${rows[0].server_name || rows[0].service_id || ''}」最多 ${BIND_HOME_ZONE_LIMIT} 个）。如需更换请先解绑。`);
  }

  let unionId = Number(d.unionId || d.union_id) || 0;
  if (!unionId) {
    // 按名字查概况表补 unionId：优先带区服的行（2026-11-29 加区服维度后同 id 跨服并存）
    try {
      let hit = null;
      try { hit = q.get('SELECT union_id FROM game_union_info WHERE union_name = ? AND COALESCE(zone_key,\'\') = ? ORDER BY updated_at DESC LIMIT 1', [unionName, zoneKey]); } catch (e) {}
      if (!hit) hit = q.get('SELECT union_id FROM game_union_info WHERE union_name = ? ORDER BY updated_at DESC LIMIT 1', [unionName]);
      unionId = Number(hit && hit.union_id) || 0;
    } catch (e) { unionId = 0; }
  }
  // 【2026-11-21 同盟机制】绑定即入盟；同盟「首次被绑定」时才建立，且必须由游戏里
  // 带官职的成员发起（否则任何人都能把一个不存在的盟凭空建出来）。
  const office = String(d.office || d.officeName || d.gameRank || '').trim();
  if (office && office !== u.game_rank) {
    try { q.run('UPDATE users SET game_rank = ? WHERE id = ?', [office.slice(0, 12), userId]); } catch (e) {}
  }
  // 【2026-11-29 绑定劫持修复】unionId 来自数据端「最近一次看到的同盟概况」，
  // 在游戏里翻过别盟概况页就会翻转；union_id 又是每服独立编号，跨服撞号时
  // 会把盟主的漢丨建宁中兴绑到倾丨天上人间头上（2026-11-29 实际事故）。
  // 反查出的盟名与主页盟名对不上 → 弃用 unionId，改按「名字 + 区服」解析。
  let existing = allianceByUnionIdChecked(unionId, unionName);
  if (!existing) unionId = 0;
  if (!existing) {
    // 按名字认领：不再要求 union_id 为空（老 union_id 可能被跨服撞号污染），
    // 但必须区服一致（绑定记录里的 zone_key）——跨区同名盟绝不认领。
    try {
      const cands = q.all('SELECT * FROM alliances WHERE name = ? OR game_union_name = ? ORDER BY id ASC', [unionName, unionName]) || [];
      for (const cand of cands) {
        let bz = '';
        try {
          const b = q.get(`SELECT zone_key FROM user_alliance_bindings
                            WHERE alliance_id = ? AND COALESCE(zone_key,'') <> '' ORDER BY id ASC LIMIT 1`, cand.id);
          bz = String((b && b.zone_key) || '');
        } catch (e2) { bz = ''; }
        if (!bz || !zoneKey || bz === zoneKey) { existing = cand; break; }
        console.log('[bind] 不认领跨区同名同盟 #' + cand.id + '「' + cand.name + '」（站内 ' + bz + ' / 本次 ' + zoneKey + '）');
      }
    } catch (e) { existing = null; }
  }
  if (!existing && !isOfficeTitle(office)) {
    throw new Error('该同盟还没有在网站建立：需要同盟内在游戏中带官职的成员先绑定一次，同盟才会自动建立');
  }
  const r = bindGameUnionToAlliance({ unionId: unionId || null, unionName, serverName, serviceId }, u, { hintAid: existing ? existing.id : 0 });
  const aid = r.aid;
  if (!aid) throw new Error('未能解析同盟，请确认个人主页里的同盟名与游戏一致');

  const b = ensureAllianceBinding(userId, aid, {
    zoneKey, serviceId, serverName, unionName, roleName,
    rank: r.created ? '君主' : (officeToRank(office) || undefined),
    verifiedBy: source === 'manual' ? 'manual' : 'profile'
  });
  return { binding: { id: b.id, allianceId: aid, role: b.role, slot: b.slot, enabled: true },
           alliance: allianceById(aid), created: r.created, already: b.already, publicId: b.publicId };
}

// 把一个游戏同盟绑定到当前账号（1 主 + 3 分）。返回 {binding, alliance, created}
function bindCaptureToUser(userId, unionId, unionName) {
  ensureBindTables();
  const u = q.get('SELECT * FROM users WHERE id = ?', [userId]);
  if (!u) throw new Error('账号不存在');
  assertCanBindAlliance(u);
  // 官职：优先取最近一次个人主页捕获里读到的那一栏，其次账号上已记录的 game_rank
  let office = String(u.game_rank || '').trim();
  try {
    const p = q.get(`SELECT office FROM capture_pending_profiles WHERE user_id = ?
                     AND (union_name = ? OR ? = '') ORDER BY id DESC LIMIT 1`, [userId, unionName || '', unionName || '']);
    if (p && p.office) office = String(p.office).trim();
  } catch (e) { /* 老库没这几列 */ }
  // 【2026-11-29 绑定劫持修复】unionId 反查必须与盟名交叉验证（详见 bindProfileToUser）。
  let existing = allianceByUnionIdChecked(Number(unionId) || 0, unionName);
  if (!existing && unionName) {
    // 区服：这次捕获的个人主页里读到的最准
    let capZone = '';
    try {
      const capz = q.get(`SELECT service_id, server_name FROM capture_pending_profiles WHERE user_id = ?
                          AND COALESCE(server_name,'') <> '' ORDER BY id DESC LIMIT 1`, [userId]);
      capZone = zoneKeyOf((capz && capz.service_id) || '', (capz && capz.server_name) || '');
    } catch (e) { capZone = ''; }
    try {
      const cands = q.all('SELECT * FROM alliances WHERE name = ? OR game_union_name = ? ORDER BY id ASC', [unionName, unionName]) || [];
      for (const cand of cands) {
        let bz = '';
        try {
          const b = q.get(`SELECT zone_key FROM user_alliance_bindings
                            WHERE alliance_id = ? AND COALESCE(zone_key,'') <> '' ORDER BY id ASC LIMIT 1`, cand.id);
          bz = String((b && b.zone_key) || '');
        } catch (e2) { bz = ''; }
        if (!bz || !capZone || bz === capZone) { existing = cand; break; }
        console.log('[bind] 不认领跨区同名同盟 #' + cand.id + '「' + cand.name + '」（站内 ' + bz + ' / 本次 ' + capZone + '）');
      }
    } catch (e) { existing = null; }
  }
  if (!existing && !isOfficeTitle(office)) {
    throw new Error('该同盟还没有在网站建立：需要同盟内在游戏中带官职的成员先绑定一次，同盟才会自动建立');
  }
  if (existing && unionId && Number(existing.union_id) !== Number(unionId)) {
    // 绑定成员自己报来的 (unionId, unionName) 一致：回写修正被污染的 union_id。
    // unionId 只有在概况表里能对上盟名时才可信（防「翻过别盟页」的污染 id 回写）。
    let trust = false;
    try {
      const gi = q.all('SELECT union_name FROM game_union_info WHERE union_id = ?', [Number(unionId)]) || [];
      trust = gi.some(gr => normUnionName(gr.union_name) === normUnionName(unionName));
    } catch (e) { trust = false; }
    if (trust) {
      try {
        q.run('UPDATE alliances SET union_id = ? WHERE id = ?', [Number(unionId), existing.id]);
        console.log('[bind] 同盟 #' + existing.id + ' union_id 修正 → ' + unionId + '（capture 绑定）');
      } catch (e) { /* 老库缺列 */ }
    }
  }
  if (office && office !== u.game_rank) {
    try { q.run('UPDATE users SET game_rank = ? WHERE id = ?', [office.slice(0, 12), userId]); } catch (e) {}
  }
  // 区服：这次捕获的个人主页里读到的最准，同盟号要拿它做前缀
  let capServer = '';
  try {
    const cap = q.get(`SELECT server_name FROM capture_pending_profiles WHERE user_id = ?
                       AND COALESCE(server_name,'') <> '' ORDER BY id DESC LIMIT 1`, [userId]);
    capServer = String((cap && cap.server_name) || '').trim();
  } catch (e) { /* 老库没这列 */ }
  const r = bindGameUnionToAlliance({ unionId, unionName, serverName: capServer }, u, { hintAid: existing ? existing.id : 0 });
  const aid = r.aid;
  if (!aid) throw new Error('未能解析同盟，请确认数据端已正确上报同盟主页');
  // 绑定即入盟：成员行、账号归属、同盟号、建立者由统一入口一次落齐（已绑过则幂等）
  const b = ensureAllianceBinding(userId, aid, {
    unionName, serverName: capServer, rank: r.created ? '君主' : (officeToRank(office) || undefined), verifiedBy: 'capture'
  });
  return { binding: { id: b.id, allianceId: aid, role: b.role, slot: b.slot, enabled: true },
           alliance: allianceById(aid), created: r.created, already: b.already, publicId: b.publicId };
}

router.get('/capture/pending', requireAuth, wrap((req, res) => {
  ensureBindTables();
  const row = q.get('SELECT * FROM capture_pending_unions WHERE user_id = ? ORDER BY captured_at DESC LIMIT 1', [req.user.id]);
  if (!row) return res.json({ pending: null });
  res.json({
    pending: { unionId: row.union_id || null, unionName: row.union_name || null, capturedAt: row.captured_at }
  });
}));

router.get('/my/bindings', requireAuth, wrap((req, res) => {
  res.json({
    bindings: listMyBindings(req.user.id),
    activeAllianceId: Number(req.user.alliance_id) || 0,
    quota: bindingQuota(req.user.id)
  });
}));

/* 切换当前同盟（2026-11-28）：在已绑定的同盟之间切换账号主归属。
 * - 只允许切到「已绑定且开启」的同盟（最多 1 主盟 + 3 分盟，3 同区 + 1 跨区）；
 * - users.alliance_id 是唯一主归属：WS 上报、名单闸门、个人数据读写全部跟着走，
 *   任何一端切换后其他端下次请求即生效（数据端重连后生效）；
 * - 每个同盟是独立库文件（alliance_data/<aid>.sqlite）+ owner_uid 归属过滤，
 *   所以切到哪个盟，个人数据池就是哪个盟的，天然互不串。
 */
router.post('/my/bindings/switch', requireAuth, wrap((req, res) => {
  ensureBindTables();
  const body = req.body || {};
  const uid = Number(req.user.id) || 0;
  // 允许直接传绑定行 id：先映射到 alliance_id
  let target = Number(body.allianceId || body.aid) || 0;
  if (!target && body.bindingId) {
    const b = q.get('SELECT * FROM user_alliance_bindings WHERE id = ? AND user_id = ?', [Number(body.bindingId) || 0, uid]);
    target = Number(b && b.alliance_id) || 0;
  }
  if (!target) return res.status(400).json({ error: '缺少 allianceId / bindingId' });
  const bind = q.get('SELECT * FROM user_alliance_bindings WHERE user_id = ? AND alliance_id = ?', [uid, target]);
  if (!bind) return res.status(403).json({ error: '该同盟不在你的绑定列表里，不能切换' });
  if (Number(bind.enabled) !== 1) return res.status(403).json({ error: '该绑定已被停用，先开启再切换' });
  const prev = Number(req.user.alliance_id) || 0;
  if (prev === target) {
    return res.json({ ok: true, activeAllianceId: target, unchanged: true, bindings: listMyBindings(uid) });
  }
  // 官职跟随目标盟的成员行（绑定时就已写入 alliance_members）
  let rank = '成员';
  try {
    const mr = inOrg(target, () => q.get('SELECT rank FROM alliance_members WHERE alliance_id = ? AND member_name = ?', [target, req.user.game_name || '']));
    if (mr && mr.rank) rank = mr.rank;
  } catch (e) { /* 缺表兜底 */ }
  q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?', [target, rank, uid]);
  // 清归属相关缓存：切盟后名单闸门 / scope 判定必须立刻用新盟
  try { DB.invalidateAidCache(); } catch (e) {}
  try { require('./alliance_scope').invalidateAll(); } catch (e) {}
  try { audit(req, 'alliance_switch', { targetId: target, detail: `切换主归属同盟：${prev} -> ${target}` }); } catch (e) {}
  res.json({ ok: true, activeAllianceId: target, previousAllianceId: prev, allianceName: (allianceById(target) || {}).name || '', bindings: listMyBindings(uid) });
}));

/* 最近一次个人主页捕获：网页用它显示「区服 / 角色 / 同盟」，让用户确认后绑定
 *
 * 【2026-11-28】以前是「这个账号名下最新一条，不管多久、不管哪个盟」。
 * 数据端被拿到别家盟里用过一次，绑定弹窗就会显示一个陌生盟的角色 —— 用户看到
 * 的就是「能读取到别人抓的个人主页」。现在两道口子都收紧：
 *   ① 只认最近 30 分钟内的捕获（旧记录不再被当成「刚抓到的自己」）；
 *   ② 账号已经绑了盟时，别盟的主页一律不返回，并说明为什么。
 * 判断不出归属（库里没有官方盟名）时仍然放行，避免把正常绑定卡死。
 */
const PROFILE_PENDING_MINUTES = 30;
const isoAgo = (min) => new Date(Date.now() - min * 60000).toISOString().replace('T', ' ').slice(0, 19);

router.get('/capture/profile-pending', requireAuth, wrap((req, res) => {
  ensureBindTables();
  const minutes = Math.max(5, Math.min(Number(req.query.minutes) || PROFILE_PENDING_MINUTES, 24 * 60));
  const rows = q.all(`SELECT * FROM capture_pending_profiles
                      WHERE user_id = ? AND captured_at >= ?
                      ORDER BY id DESC LIMIT 20`, [req.user.id, isoAgo(minutes)]);
  const total = q.get('SELECT COUNT(*) AS n FROM capture_pending_profiles WHERE user_id = ?', [req.user.id]);
  const hasAny = !!(total && n2(total.n) > 0);
  if (!rows.length) {
    return res.json({
      pending: null,
      reason: hasAny ? 'stale' : 'empty',
      windowMinutes: minutes,
      hint: hasAny
        ? `最近 ${minutes} 分钟内没有新的个人主页。在游戏里点开一次你自己的「角色主页」，几秒后再点读取。`
        : '还没读到个人主页。在游戏里点开一次「角色个人主页」（能看到区服和同盟的那一页），数据端上报后几秒再点一次。'
    });
  }
  let scope = null;
  if (Number(req.user.alliance_id)) {
    try { scope = require('./alliance_scope').scopeOf(req.user.alliance_id); } catch (e) { scope = null; }
  }
  let row = null, foreign = null;
  try {
    const as = require('./alliance_scope');
    for (const r of rows) {
      if (scope && scope.authoritative && r.union_name && !as.matchesUnion(scope, r.union_name)) {
        if (!foreign) foreign = r;
        continue;
      }
      row = r; break;
    }
  } catch (e) { row = rows[0] || null; }
  if (!row) {
    return res.json({
      pending: null, reason: 'foreign', windowMinutes: minutes,
      foreignUnion: foreign ? (foreign.union_name || '') : '',
      foreignServer: foreign ? (foreign.server_name || '') : '',
      hint: foreign
        ? `数据端最近抓到的是「${foreign.union_name || '别盟'}」（${foreign.server_name || '区服未知'}）的个人主页，`
          + '不在你所在的数据库里，已忽略。请用你自己的角色抓一次。'
        : '数据端最近抓到的个人主页不属于你所在的数据库，已忽略。'
    });
  }
  const agoMin = Math.max(0, Math.round((Date.now() - Date.parse(String(row.captured_at).replace(' ', 'T') + 'Z')) / 60000));
  res.json({
    pending: {
      serviceId: row.service_id || '', serverName: row.server_name || '',
      roleName: row.role_name || '', roleId: row.role_id || '',
      unionName: row.union_name || '', allianceName: row.alliance_name || '',
      unionId: row.union_id || null,
      office: row.office || '', officeId: row.office_id || null,
      canCreate: isOfficeTitle(row.office),
      capturedAt: row.captured_at, minutesAgo: agoMin,
      checked: !!(scope && scope.authoritative)
    },
    windowMinutes: minutes
  });
}));

/* 清掉本账号名下所有个人主页捕获（「这条不是我」时用） */
router.post('/capture/profile-pending/clear', requireAuth, wrap((req, res) => {
  ensureBindTables();
  // sql.js 的 run() 不给 changes，先数一遍再删，返回给前端看删了多少
  const c = q.get('SELECT COUNT(*) AS n FROM capture_pending_profiles WHERE user_id = ?', [req.user.id]);
  q.run('DELETE FROM capture_pending_profiles WHERE user_id = ?', [req.user.id]);
  res.json({ ok: true, removed: c ? n2(c.n) : 0 });
}));

/* 用个人主页绑定同盟（本区服 3 个 + 其他区服 1 个） */
router.post('/alliances/bind-profile', requireAuth, wrap((req, res) => {
  try {
    const out = bindProfileToUser(req.user.id, req.body || {});
    res.json({
      ok: true, binding: out.binding, created: !!out.created, already: !!out.already,
      allianceId: out.binding ? out.binding.allianceId : null, publicId: out.publicId || null,
      alliance: out.alliance ? orgSummary(out.alliance) : null,
      quota: bindingQuota(req.user.id)
    });
  } catch (e) {
    res.status(400).json({ error: (e && e.message) || '绑定失败' });
  }
}));

router.post('/alliances/bind-capture', requireAuth, wrap((req, res) => {
  const body = req.body || {};
  const unionId = Number(body.unionId || body.union_id) || null;
  const unionName = String(body.unionName || body.name || body.union_name || '').trim();
  if (!unionId && !unionName) return res.status(400).json({ error: '缺少同盟信息（unionId / unionName）' });
  try {
    const out = bindCaptureToUser(req.user.id, unionId, unionName);
    res.json({ ok: true, binding: out.binding, allianceId: out.binding ? out.binding.allianceId : null,
      publicId: out.publicId || null, alliance: out.alliance ? orgSummary(out.alliance) : null,
      created: !!out.created, already: !!out.already });
  } catch (e) {
    res.status(400).json({ error: (e && e.message) || '绑定失败' });
  }
}));

router.post('/my/bindings/:id/toggle', requireAuth, wrap((req, res) => {
  ensureBindTables();
  const id = Number(req.params.id);
  const enabled = Number((req.body || {}).enabled);
  const b = q.get('SELECT * FROM user_alliance_bindings WHERE id = ? AND user_id = ?', [id, req.user.id]);
  if (!b) return res.status(404).json({ error: '绑定关系不存在' });
  q.run('UPDATE user_alliance_bindings SET enabled = ? WHERE id = ?', [enabled ? 1 : 0, id]);
  // 主盟被关闭时，把 users.alliance_id 让位给下一个已开启的绑定；重新开启主盟时恢复为主归属
  if (b.role === 'main') {
    if (!enabled) {
      const next = q.get(`SELECT * FROM user_alliance_bindings WHERE user_id = ? AND enabled = 1 ORDER BY role = 'main' DESC, slot ASC LIMIT 1`, [req.user.id]);
      q.run('UPDATE users SET alliance_id = ? WHERE id = ?', [next ? next.alliance_id : null, req.user.id]);
    } else {
      q.run('UPDATE users SET alliance_id = ? WHERE id = ?', [b.alliance_id, req.user.id]);
    }
  }
  res.json({ ok: true, enabled: !!enabled });
}));

router.delete('/my/bindings/:id', requireAuth, wrap((req, res) => {
  const out = removeAllianceBinding(req.user.id, Number(req.params.id));
  if (!out) return res.status(404).json({ error: '绑定关系不存在' });
  res.json(out);
}));

function applicationRow(row) {
  const u = row.user_id ? q.get('SELECT id, username, nickname, game_name, game_id, server, screenshot_path FROM users WHERE id = ?', row.user_id) : null;
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    allianceId: row.alliance_id,
    allianceName: row.alliance_name,
    gameName: row.game_name,
    gameId: row.game_id,
    ocrOk: !!row.ocr_ok,
    ocrLines: ocrLines(row.ocr_lines),
    screenshot: row.screenshot_path,
    status: row.status,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,
    createdAt: row.created_at,
    user: u
  };
}

router.get('/alliances/:id/applications', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isFounderOrReviewer(req.user, id)) return res.status(403).json({ error: '需要建立者或审核员权限' });
  const status = String(req.query.status || 'pending');
  const list = status === 'all'
    ? q.all('SELECT * FROM alliance_applications WHERE alliance_id = ? ORDER BY id DESC LIMIT 200', id)
    : q.all('SELECT * FROM alliance_applications WHERE alliance_id = ? AND status = ? ORDER BY id DESC LIMIT 200', id, status);
  res.json(list.map(applicationRow));
}));

router.post('/alliances/:id/applications/:appId', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isFounderOrReviewer(req.user, id)) return res.status(403).json({ error: '需要建立者或审核员权限' });
  const action = (req.body || {}).action === 'approve' ? 'approve' : 'reject';
  const app = q.get('SELECT * FROM alliance_applications WHERE id = ? AND alliance_id = ?', Number(req.params.appId), id);
  if (!app) return res.status(404).json({ error: '申请不存在' });
  if (app.status !== 'pending') return res.status(400).json({ error: '该申请已处理' });
  const target = q.get('SELECT * FROM users WHERE id = ?', app.user_id);
  if (!target) return res.status(404).json({ error: '申请人账号不存在' });
  if (action === 'approve') {
    const a = allianceById(id);
    if (!a) return res.status(404).json({ error: '组织不存在' });
    const cap = capacityOf(a);
    if (cap && memberCount(id) >= cap) return res.status(400).json({ error: `${orgSpec(a).label}已达人数上限 ${cap} 人` });
    if (target.alliance_id && target.alliance_id !== id) {
      const other = q.get('SELECT * FROM alliances WHERE id = ?', target.alliance_id);
      if (other) return res.status(400).json({ error: '申请人已加入「' + other.name + '」' });
    }
    addAllianceMember(id, target, officeToRank(target.game_rank) || '成员');
    // 审批通过 = 真正加入：绑定记录同步建立，四个入口看到的是同一份成员关系
    try {
      ensureAllianceBinding(target.id, id, {
        role: 'main', rank: officeToRank(target.game_rank) || '成员', verifiedBy: 'application'
      });
    } catch (e) { /* 已绑定则幂等 */ }
    // 同一份申请可能同时存在于「凭同盟号申请」那张表，审批通过后一起收口
    try {
      q.run("UPDATE alliance_join_requests SET status = 'approved', reviewed_at = ? WHERE alliance_id = ? AND user_id = ? AND status = 'pending'",
        [now(), id, target.id]);
    } catch (e) { /* 表不存在 */ }
  }
  q.run('UPDATE alliance_applications SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?',
    action === 'approve' ? 'approved' : 'rejected', req.user.id, now(), app.id);
  res.json({ ok: true, action, application: applicationRow(q.get('SELECT * FROM alliance_applications WHERE id = ?', app.id)) });
}));

/* ---------- 【2026-11-18】建立者任命审核员 ----------
 * 只有建立者本人（或站长）能任命/撤销审核员；审核员可审批入盟申请，但不能再任命别人。
 */
function canAppointReviewer(user, aid) {
  if (!user) return false;
  if (user.platform_role === '站长') return true;
  return !!q.get('SELECT id FROM alliances WHERE id = ? AND founder_id = ?', [Number(aid), Number(user.id)]);
}

router.get('/alliances/:id/reviewers', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isFounderOrReviewer(req.user, id)) return res.status(403).json({ error: '需要建立者或审核员权限' });
  const a = allianceById(id);
  const list = q.all(`SELECT r.id, r.user_id, r.user_name, r.appointed_by, r.created_at,
                     u.nickname, u.game_name FROM alliance_reviewers r
                     LEFT JOIN users u ON u.id = r.user_id
                     WHERE r.alliance_id = ? ORDER BY r.id ASC`, [id])
    .map(r => ({
      id: r.id, userId: Number(r.user_id),
      name: r.nickname || r.game_name || r.user_name || ('用户#' + r.user_id),
      appointedBy: r.appointed_by || null, createdAt: r.created_at
    }));
  res.json({
    ok: true,
    founderId: a ? (a.founder_id || null) : null,
    founderName: (() => {
      if (!a || !a.founder_id) return null;
      const f = q.get('SELECT nickname, game_name, username FROM users WHERE id = ?', [a.founder_id]);
      return f ? (f.nickname || f.game_name || f.username) : null;
    })(),
    canAppoint: canAppointReviewer(req.user, id),
    reviewers: list
  });
}));

router.post('/alliances/:id/reviewers', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!canAppointReviewer(req.user, id)) return res.status(403).json({ error: '只有建立者能任命审核员' });
  const b = req.body || {};
  // 支持按 user_id 或按游戏名/昵称定位成员
  let uid = Number(b.userId || b.user_id) || 0;
  const kw = String(b.name || b.userName || b.gameName || '').trim();
  if (!uid && kw) {
    const u = q.get('SELECT id FROM users WHERE nickname = ? OR game_name = ? OR username = ? ORDER BY id LIMIT 1',
      [kw, kw, kw]);
    uid = u ? Number(u.id) : 0;
  }
  if (!uid) return res.status(400).json({ error: '请指定要任命的成员（用户ID或名称）' });
  const target = q.get('SELECT id, nickname, game_name, username, alliance_id FROM users WHERE id = ?', [uid]);
  if (!target) return res.status(404).json({ error: '用户不存在' });
  if (Number(target.alliance_id) !== Number(id)) return res.status(400).json({ error: '该用户还不是本盟成员' });
  if (uid === Number(req.user.id)) return res.status(400).json({ error: '建立者本身已有审核权，无需任命' });
  const dup = q.get('SELECT id FROM alliance_reviewers WHERE alliance_id = ? AND user_id = ?', [id, uid]);
  if (dup) return res.json({ ok: true, already: true, userId: uid });
  q.run(`INSERT INTO alliance_reviewers (alliance_id,user_id,user_name,appointed_by,created_at) VALUES (?,?,?,?,?)`,
    [id, uid, target.nickname || target.game_name || target.username || '', req.user.id, now()]);
  res.json({ ok: true, appointed: true, userId: uid,
    name: target.nickname || target.game_name || target.username });
}));

router.delete('/alliances/:id/reviewers/:userId', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!canAppointReviewer(req.user, id)) return res.status(403).json({ error: '只有建立者能撤销审核员' });
  q.run('DELETE FROM alliance_reviewers WHERE alliance_id = ? AND user_id = ?', [id, Number(req.params.userId)]);
  res.json({ ok: true });
}));

router.put('/alliances/:id', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const a = q.get('SELECT * FROM alliances WHERE id = ?', id);
  if (!a) return res.status(404).json({ error: '同盟不存在' });
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const { name, mergedView } = req.body || {};
  if (name) q.run('UPDATE alliances SET name = ? WHERE id = ?', name, id);
  if (mergedView !== undefined) q.run('UPDATE alliances SET merged_view = ? WHERE id = ?', mergedView ? 1 : 0, id);
  res.json({ ok: true });
}));

function deriveTeamStats(allianceId, group) {
  const rows = deriveMemberStats(allianceId).filter(m => (m.group || '') === (group || ''));
  const todayStr = today();
  const weekFrom = new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10);
  const todayCount = new Map();
  const weekCount = new Map();
  const flips = q.all(`SELECT attack_name AS name, time_str FROM battle_report_other
    WHERE result IN (2,3,5,18) AND IFNULL(attack_name,'') <> ''`);
  for (const f of flips) {
    const d = String(f.time_str || '').slice(0, 10);
    if (!d) continue;
    if (d === todayStr) todayCount.set(f.name, (todayCount.get(f.name) || 0) + 1);
    if (d >= weekFrom && d <= todayStr) weekCount.set(f.name, (weekCount.get(f.name) || 0) + 1);
  }
  return rows.map(m => Object.assign({}, m, {
    todayFlip: todayCount.get(m.name) || 0,
    weekFlip: weekCount.get(m.name) || 0
  }));
}

router.get('/alliances/:id/members', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟成员数据' });
  // 成员名单只由系统内录入 / 审批产生，绝不从数据获取快照自动灌入，避免系统同盟与游戏同盟混成一份数据
  let rows = deriveMemberStats(id);
  // 【2026-12-04】以「本盟最近一次上报的快照」为准（见 membersFromSnapshot 注释）：
  // 抓到的名单本来就该显示出来，而且快照天然按盟隔离，不会把别盟的行带进来。
  // 拿不到快照（还没抓过）才退回纯登记表。
  try {
    const snapRows = membersFromSnapshot(id, rows);
    if (snapRows && snapRows.length) rows = snapRows;
  } catch (e) { /* 快照表还没建：保持登记表口径 */ }
  if (visSelfOnly(id, 'member')) rows = rows.filter(m => m.name === selfName(req.user));
  // 分组筛选：游戏分组（数据获取快照的团名）+ 网页自定义分组
  const sel = parseGroupSel(req.query.groups);
  const webNames = webSelNames(id, sel);
  const gidx = DB.memberGroupIndex(id);
  const gameSel = sel.game;
  const webSel = webNames;
  const filterOn = gameSel.length > 0 || webSel.length > 0;
  rows = rows.map(r => {
    const nm = String(r.name || '').trim();
    return Object.assign({}, r, {
      gameGroup: gidx.game.get(nm) || '',
      webGroups: gidx.web.get(nm) || [],
    });
  });
  if (filterOn) {
    rows = rows.filter(r => {
      const g = r.gameGroup || r.group || '';
      if (gameSel.length && !gameSel.includes(g)) return false;
      if (webSel.length && !webSel.some(x => (r.webGroups || []).includes(x))) return false;
      return true;
    });
  }
  res.json(rows);
}));

/* 数据获取快照名单（team_user）——只读，不写 alliance_members。
   安卓/桌面端「同盟成员」页要显示游戏里真实抓到的整团名单（几百人），
   而 /members 只返回站内录入/审批产生的成员，两者口径不同，所以单独开一个只读接口：
     · 默认挑「最新一份且人数达到各快照最大值 60%」的快照，避免残缺数据获取把页面清空；
     · 传 ?date=YYYY-MM-DD HH:MM 可指定某一份（前端做日期切换用）；
     · 返回 dates 列表供前端下拉，members 已按势力值倒序。 */
router.get('/alliances/:id/capture-roster', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟成员数据' });
  return inOrg(id, () => {
    let dates = [];
    try {
      dates = q.all(`SELECT snap_date AS date, COUNT(*) AS n FROM team_user
                     WHERE IFNULL(snap_date,'') <> ''
                     GROUP BY snap_date ORDER BY snap_date DESC LIMIT 40`) || [];
      // 【2026-12-03】超单盟上限（380）的快照一定是多服/多盟混合名单，
      // 从下拉里去掉 —— 留着只会让人误选出一份「全服名单」。
      dates = dates.filter(d => (Number(d.n) || 0) <= 380);
    } catch (e) { dates = []; }
    if (!dates.length) return res.json({ ok: true, snapDate: '', dates: [], count: 0, members: [] });
    const want = String((req.query || {}).date || '').trim();
    // 【2026-12-03】默认只从「人数不超过单盟上限」的快照里挑：超过 380 的快照
    // 一定是多服/多盟混合名单（角色ID 跨服撞号，成员页会把所有服的人都列出来）。
    // 与全站同一套选片规则（server/roster_snap.js）：超 380 人的混合快照永不采用，
    // 刚开还没抓完的残缺快照也不采用，避免「人数忽多忽少 / 两个服混在一起」。
    const wantRow = want ? dates.find(d => String(d.date) === want) : null;
    const pickRow = wantRow || null;
    const autoDate = DB.rosterSnapDate();
    const pick = pickRow || dates.find(d => String(d.date) === autoDate) || dates[0];

    // 自测口径：?self=1 时只回该账号绑定的游戏名（跟 /members 的 self 可见级别一致）
    let rows = [];
    try {
      rows = q.all(`SELECT name, role_id, power, contribute_week, wu, IFNULL(join_time_str,'') AS join_time_str,
                           IFNULL(group_name,'') AS group_name, IFNULL(pos,'') AS pos,
                           IFNULL(contribute_total,0) AS contribute_total
                    FROM team_user WHERE snap_date = ?
                    ORDER BY IFNULL(power,0) DESC, name`, pick.date) || [];
    } catch (e) { rows = []; }
    const members = rows.map(r => ({
      name: String(r.name || '').trim(),
      roleId: String(r.role_id || ''),
      power: Number(r.power) || 0,
      // 【2026-11-27 口径修正】weekWu=周武勋（wu 列，与游戏界面一致）；
      // contribute_week 现在是「本周贡献」（捐献），单开 weekContrib 字段。
      weekWu: Number(r.wu) || 0,
      weekContrib: Number(r.contribute_week) || 0,
      wu: Number(r.wu) || 0,
      coord: String(r.pos || ''),
      contributeTotal: Number(r.contribute_total) || 0,
      joinTimeStr: String(r.join_time_str || ''),
      group: String(r.group_name || ''),
      fromCapture: true
    })).filter(m => m.name);
    // 可见级别设为「只看自己」时，数据获取名单同样只给本人
    const selfOnly = visSelfOnly(id, 'member');
    const only = selfOnly ? selfName(req.user) : '';
    const out = selfOnly ? members.filter(m => m.name === only) : members;
    res.json({
      ok: true, snapDate: String(pick.date || ''),
      count: out.length,
      dates: dates.map(d => ({ date: String(d.date || ''), n: Number(d.n) || 0 })),
      members: out
    });
  });
}));

// 旧版本自动导入的数据获取成员：先给出数量，由用户决定是否清除
router.get('/alliances/:id/capture-seeded', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const n = q.get("SELECT COUNT(*) AS n FROM alliance_members WHERE alliance_id = ? AND source = 'capture'", id).n || 0;
  res.json({ count: n });
}));

router.delete('/alliances/:id/capture-seeded', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const before = q.get("SELECT COUNT(*) AS n FROM alliance_members WHERE alliance_id = ? AND source = 'capture'", id).n || 0;
  q.run("DELETE FROM alliance_members WHERE alliance_id = ? AND source = 'capture'", id);
  res.json({ ok: true, deleted: before });
}));

/* ===================== 同盟数据库管理器（2026-11-19） =====================
   每个盟一个独立库文件。这里把两个盟的库「合并」：被合并方 data_root_id 指向主库所属盟，
   读写全部路由过去（db.rootAidOf 统一处理），于是两边抓到的数据进同一个库、页面合并展示。
   开关随时可关；关掉时把合并期间新增的数据搬回自己的库，不丢数据。
   同时提供「跨盟数据拦截」开关：数据获取上报的同盟/区服和当前同盟不符时直接不入库，
   避免在 A 盟账号下抓 B 盟的包导致数据互串。 */
function zoneOfAlliance(aid) {
  let rows = [];
  try {
    rows = q.all(`SELECT service_id, server_name, COUNT(*) AS n FROM user_alliance_bindings
                  WHERE alliance_id = ? GROUP BY COALESCE(server_name, service_id) ORDER BY n DESC LIMIT 5`, [aid]) || [];
  } catch (e) { rows = []; }
  const first = rows[0] || {};
  return {
    serverName: first.server_name || '', serviceId: first.service_id || '',
    all: rows.map(r => r.server_name || r.service_id).filter(Boolean)
  };
}

function dataRootIdOf(aid) {
  try {
    const r = q.get('SELECT data_root_id FROM alliances WHERE id = ?', [aid]);
    return Number(r && r.data_root_id) || 0;
  } catch (e) { return 0; }
}

function dataManagerPayload(id, user) {
  const a = allianceById(id);
  if (!a) return null;
  const mergedInto = dataRootIdOf(id);
  const root = mergedInto || id;
  let family = [];
  try {
    family = q.all('SELECT id, name, public_id, founder_id, data_root_id FROM alliances WHERE id = ? OR data_root_id = ? ORDER BY id', [root, root]) || [];
  } catch (e) { family = []; }
  const famIds = new Set(family.map(r => Number(r.id)));
  // 候选：我绑定过的、没被合并、也不是主库家族的其它同盟
  let binds = [];
  try {
    binds = q.all('SELECT DISTINCT alliance_id FROM user_alliance_bindings WHERE user_id = ?', [user.id]) || [];
  } catch (e) { binds = []; }
  const candidates = [];
  for (const b of binds) {
    const cid = Number(b.alliance_id) || 0;
    if (!cid || famIds.has(cid)) continue;
    const c = allianceById(cid);
    if (!c) continue;
    if (String(c.org_type || 'alliance') !== 'alliance') continue;   // 团不能当数据库
    const cRoot = dataRootIdOf(cid);
    if (cRoot) continue;                                            // 已被别的盟合并
    const kids = Number((q.get('SELECT COUNT(*) AS n FROM alliances WHERE data_root_id = ?', [cid]) || {}).n) || 0;
    if (kids) continue;                                             // 自己已经是主库
    candidates.push({
      id: cid, name: c.name, publicId: c.public_id || '',
      zone: zoneOfAlliance(cid), isLeader: isLeader(user, cid)
    });
  }
  return {
    ok: true,
    current: {
      id: Number(id), name: a.name, publicId: a.public_id || '',
      zone: zoneOfAlliance(id), mergedInto, rootAid: root,
      strict: a.data_strict == null ? true : Number(a.data_strict) !== 0, isLeader: isLeader(user, id),
      stats: DB.allianceDataStats(id)
    },
    family: family.map(r => ({
      id: Number(r.id), name: r.name, publicId: r.public_id || '',
      isRoot: Number(r.id) === Number(root), zone: zoneOfAlliance(Number(r.id)),
      stats: DB.allianceDataStats(Number(r.id))
    })),
    candidates
  };
}

router.get('/alliances/:id/data-manager', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟数据' });
  const out = dataManagerPayload(id, req.user);
  if (!out) return res.status(404).json({ error: '同盟不存在' });
  res.json(out);
}));

router.post('/alliances/:id/data-merge', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const mergeAid = Number((req.body || {}).mergeAid);
  const enabled = (req.body || {}).enabled !== false;
  if (!id) return res.status(400).json({ error: '参数不完整' });
  if (enabled && !mergeAid) return res.status(400).json({ error: '请选择要合并的同盟' });
  if (id === mergeAid) return res.status(400).json({ error: '不能和自己合并' });
  const siteAdmin = req.user.platform_role === '站长';
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要本盟首领权限' });
  const a = allianceById(id);
  if (!a) return res.status(404).json({ error: '同盟不存在' });
  if (String(a.org_type || 'alliance') !== 'alliance') {
    return res.status(400).json({ error: '团不能作为数据库主体，请用上级同盟' });
  }
  const curRoot = dataRootIdOf(id);
  // 关闭合并：不需要选对方，目标就是当前主库
  if (!enabled) {
    if (!curRoot) return res.json({ ok: true, enabled: false, already: true, manager: dataManagerPayload(id, req.user) });
    const back = DB.copyAllianceData(curRoot, id);
    q.run('UPDATE alliances SET data_root_id = NULL WHERE id = ?', [id]);
    DB.invalidateAidCache();
    try { require('./alliance_scope').invalidate(); } catch (e) {}
    console.log(`[alliance] 取消合并 ${id} ← ${curRoot}：${back.rows} 行`);
    return res.json({ ok: true, enabled: false, copied: back.rows, skipped: back.skipped, manager: dataManagerPayload(id, req.user) });
  }
  // 两个盟都要有首领权限：拿别人的盟当主库会把对方数据卷进来，不能只凭成员身份
  if (!siteAdmin && !isLeader(req.user, mergeAid)) return res.status(403).json({ error: '需要同时是对方同盟的首领' });
  const b = allianceById(mergeAid);
  if (!b) return res.status(404).json({ error: '对方同盟不存在' });
  if (String(b.org_type || 'alliance') !== 'alliance') {
    return res.status(400).json({ error: '对方是团，不能作为数据库主体' });
  }
  {
    if (curRoot) return res.status(409).json({ error: '本盟已经合并到另一个同盟，请先关闭合并' });
    if (dataRootIdOf(mergeAid)) return res.status(409).json({ error: '对方同盟已经并入别的同盟，请先关闭对方的合并' });
    const kids = Number((q.get('SELECT COUNT(*) AS n FROM alliances WHERE data_root_id = ?', [mergeAid]) || {}).n) || 0;
    if (kids) return res.status(409).json({ error: '对方同盟已经是主库（还有其他盟并入），不能再并入新盟' });
    const copy = DB.copyAllianceData(id, mergeAid);          // 先把历史数据搬进主库
    q.run('UPDATE alliances SET data_root_id = ? WHERE id = ?', [mergeAid, id]);
    DB.invalidateAidCache();
    try { require('./alliance_scope').invalidate(); } catch (e) {}
    try { DB.resyncAllianceSchemas && DB.resyncAllianceSchemas(); } catch (e) {}
    console.log(`[alliance] 数据库合并 ${id} → ${mergeAid}：${copy.rows} 行`);
    return res.json({ ok: true, enabled: true, copied: copy.rows, skipped: copy.skipped, manager: dataManagerPayload(id, req.user) });
  }
}));

router.post('/alliances/:id/data-strict', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要本盟首领权限' });
  const on = (req.body || {}).enabled !== false;
  q.run('UPDATE alliances SET data_strict = ? WHERE id = ?', [on ? 1 : 0, id]);
  try { require('./alliance_scope').invalidate(); } catch (e) {}
  res.json({ ok: true, enabled: on, manager: dataManagerPayload(id, req.user) });
}));

// 数据新鲜度：网页上「同盟成员信息」等页面直接吃 team_user 快照，
// 快照不更新时页面看起来就像「数据丢了」。这里把各类数据最后一次上报时间吐出来，
// 前端能直接告诉用户「成员名单停在 X 天前，请在游戏里打开同盟成员界面」。
// 数据端「未知命令原始帧样本」：反查同盟成员名单真实命令号用（站长可见）
router.get('/capture/frame-probes', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const rows = DB.listFrameProbes(Number(req.query.limit) || 50);
  res.json({ rows: rows || [] });
}));

router.get('/alliances/:id/data-freshness', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟数据' });
  const one = (sql) => { try { return q.get(sql) || {}; } catch (e) { return {}; }; };
  const tu = one('SELECT MAX(snap_date) AS last, COUNT(*) AS n FROM team_user');
  // 【2026-12-03】latestRows 只数「人数合规的完整快照」，别再报混合快照的人数
  const cleanSnap = DB.rosterSnapDate();
  const tuRows = cleanSnap
    ? one('SELECT COUNT(*) AS n FROM team_user WHERE snap_date = ' + JSON.stringify(cleanSnap))
    : { n: 0 };
  const br = one('SELECT MAX(time_str) AS last, COUNT(*) AS n FROM battle_report_other');
  const pt = one('SELECT MAX(time_str) AS last, COUNT(*) AS n FROM player_team');
  const am = one('SELECT COUNT(*) AS n FROM alliance_members');
  res.json({
    teamUser: { last: tu.last || '', total: Number(tu.n) || 0, latestRows: Number(tuRows.n) || 0 },
    battleReport: { last: br.last || '', total: Number(br.n) || 0 },
    playerTeam: { last: pt.last || '', total: Number(pt.n) || 0 },
    members: { total: Number(am.n) || 0 },
    serverTime: new Date().toISOString()
  });
}));

// 数据获取成员快照 → 系统名单：首领主动点一次的批量导入，导入行标 source='capture'，可用上面的清除按钮撤销
function memberImportPlan(a) {
  const snapDate = DB.rosterSnapDate();
  const rows = snapDate ? q.all('SELECT name, group_name FROM team_user WHERE snap_date = ?', snapDate) : [];
  const stored = q.all('SELECT member_name, group_name, source FROM alliance_members WHERE alliance_id = ?', a.id);
  const byName = new Map(stored.map(m => [m.member_name, m]));
  const inSnap = new Set();
  const missing = [];
  const regroup = [];
  for (const r of rows) {
    if (!r.name || inSnap.has(r.name)) continue;
    inSnap.add(r.name);
    const g = r.group_name || '';
    const cur = byName.get(r.name);
    if (!cur) missing.push({ name: r.name, group: g });
    else if ((cur.group_name || '') !== g) regroup.push({ name: r.name, from: cur.group_name || '', to: g });
  }
  // 手工录入的成员本来就可能不在游戏快照里，只有数据获取导入的那批才按离盟提示
  const leavers = stored.filter(m => m.source === 'capture' && !inSnap.has(m.member_name)).map(m => m.member_name);
  return { snapDate, total: rows.length, existing: rows.length - missing.length, missing, regroup, leavers };
}

router.get('/alliances/:id/member-import', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const a = allianceById(id);
  if (!a) return res.status(404).json({ error: '组织不存在' });
  const p = memberImportPlan(a);
  const groups = {};
  p.missing.forEach(r => { groups[r.group || '未分组'] = (groups[r.group || '未分组'] || 0) + 1; });
  const moves = {};
  p.regroup.forEach(r => { const k = (r.from || '未分组') + ' → ' + (r.to || '未分组'); moves[k] = (moves[k] || 0) + 1; });
  res.json({
    snapDate: p.snapDate, snapshotTotal: p.total, alreadyIn: p.existing,
    willImport: p.missing.length, groups, capacity: capacityOf(a), memberCount: memberCount(id),
    willRegroup: p.regroup.length, moves, leaverCount: p.leavers.length,
  });
}));

router.post('/alliances/:id/member-import', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const a = allianceById(id);
  if (!a) return res.status(404).json({ error: '组织不存在' });
  const p = memberImportPlan(a);
  if (!p.missing.length && !p.regroup.length) {
    return res.status(400).json({ error: p.snapDate ? '最新数据获取成员快照已与系统名单一致' : '还没有数据获取到成员名单，请在游戏里打开成员列表' });
  }
  const cap = capacityOf(a);
  if (cap && memberCount(id) + p.missing.length > cap) {
    return res.status(400).json({
      error: `导入 ${p.missing.length} 人后达 ${memberCount(id) + p.missing.length} 人，超过${orgSpec(a).label}上限 ${cap} 人`,
    });
  }
  const ts = now();
  p.missing.forEach(r => {
    q.run('INSERT OR IGNORE INTO alliance_members (alliance_id, member_name, rank, group_name, joined_at, source) VALUES (?,?,?,?,?,?)',
      id, r.name, '成员', r.group || '', ts, 'capture');
  });
  p.regroup.forEach(r => {
    q.run('UPDATE alliance_members SET group_name = ? WHERE alliance_id = ? AND member_name = ?', r.to, id, r.name);
  });
  res.json({
    ok: true, imported: p.missing.length, regrouped: p.regroup.length, snapDate: p.snapDate,
    memberCount: memberCount(id), capacity: cap,
  });
}));

router.post('/alliances/:id/members', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!canCommand(req.user, id)) return res.status(403).json({ error: '需要指挥及以上权限' });
  const { name, gameId, rank, group } = req.body || {};
  if (!name) return res.status(400).json({ error: '请填写成员名称' });
  const a = allianceById(id);
  const exists = q.get('SELECT id FROM alliance_members WHERE alliance_id = ? AND member_name = ?', id, name);
  if (!exists) {
    const cap = capacityOf(a);
    if (cap && memberCount(id) >= cap) return res.status(400).json({ error: `${orgSpec(a).label}人数已达上限 ${cap} 人` });
  }
  if (rank) {
    const limitErr = checkRankLimit(id, rank, group, null);
    if (limitErr) return res.status(400).json({ error: limitErr });
  }
  q.run('INSERT OR IGNORE INTO alliance_members (alliance_id, member_name, game_id, rank, group_name, joined_at, source) VALUES (?,?,?,?,?,?,?)',
    id, name, gameId || null, rank || '成员', group || '', now(), 'manual');
  q.run('UPDATE alliance_members SET rank = ?, group_name = ? WHERE alliance_id = ? AND member_name = ?',
    rank || '成员', group || '', id, name);
  syncUserRank(id, name);
  res.json({ ok: true });
}));

router.delete('/alliances/:id/members/:mid', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!canCommand(req.user, id)) return res.status(403).json({ error: '权限不足' });
  q.run('DELETE FROM alliance_members WHERE id = ? AND alliance_id = ?', Number(req.params.mid), id);
  res.json({ ok: true });
}));

router.put('/alliances/:id/members/:mid/rank', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const { rank, group } = req.body || {};
  const a = allianceById(id);
  const valid = rankSetOf(a);
  if (rank && !valid.includes(rank)) {
    return res.status(400).json({ error: `${orgSpec(a).label}只设 ${valid.slice(0, -1).join(' / ')}，没有「${rank}」` });
  }
  const mid = Number(req.params.mid);
  const target = q.get('SELECT * FROM alliance_members WHERE id = ? AND alliance_id = ?', mid, id);
  if (!target) return res.status(404).json({ error: '成员不存在' });
  const nextGroup = group !== undefined ? group : target.group_name;
  if (rank) {
    const limitErr = checkRankLimit(id, rank, nextGroup, mid);
    if (limitErr) {
      return res.status(400).json({
        error: limitErr + (monarchRanksOf(a).includes(rank) ? `，请使用「禅让」转移${monarchTitle(a)}位置` : '')
      });
    }
  }
  q.run('UPDATE alliance_members SET rank = COALESCE(?, rank), group_name = COALESCE(?, group_name) WHERE id = ? AND alliance_id = ?',
    rank || null, group !== undefined ? group : null, mid, id);
  if (rank || group !== undefined) syncUserRank(id, target.member_name);
  res.json({ ok: true });
}));

router.post('/alliances/:id/abdicate', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const a = allianceById(id);
  if (!a) return res.status(404).json({ error: '组织不存在' });
  const monarchRank = monarchTitle(a);
  const monarchs = monarchRanksOf(a);
  const marks = monarchs.map(() => '?').join(',');
  // 【#72】团长在团里、同盟里各存一份官职：判断"我是不是这个组织的团长"要按组织类型取对应列
  const isLegionOrg = isLegion(a);
  const myRank = isLegionOrg ? rankInOrg(req.user, id) : (req.user.alliance_rank || '');
  const isMonarch = userOrgIds(req.user).includes(id) && monarchs.includes(myRank);
  if (!isMonarch && req.user.platform_role !== '站长') {
    return res.status(403).json({ error: `只有当前${monarchRank}可以禅让` });
  }
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '请选择禅让对象' });
  const meName = selfName(req.user);
  if (name === meName && isMonarch) return res.status(400).json({ error: '不能禅让给自己' });
  let target = q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND member_name = ?', id, name);
  if (!target) {
    // 团里可能有成员账号还没建档，这里补一行
    const acct = q.get('SELECT id FROM users WHERE (game_name = ? OR nickname = ?)', name, name);
    if (!acct) return res.status(404).json({ error: '成员不存在' });
    q.run('INSERT INTO alliance_members (alliance_id, member_name, rank, group_name, joined_at, source) VALUES (?,?,?,?,?,?)',
      id, name, '成员', '', now(), 'manual');
    target = q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND member_name = ?', id, name);
  }
  q.run(`UPDATE alliance_members SET rank = '成员' WHERE alliance_id = ? AND id <> ? AND rank IN (${marks})`, id, target.id, ...monarchs);
  if (isLegionOrg) {
    // 团：官职写在 legion_rank，不动 alliance_rank（玩家的同盟官职保持原样）
    q.run(`UPDATE users SET legion_rank = '成员' WHERE legion_id = ? AND COALESCE(game_name, nickname, '') <> ? AND legion_rank IN (${marks})`,
      id, name, ...monarchs);
    q.run('UPDATE alliance_members SET rank = ? WHERE id = ?', monarchRank, target.id);
    q.run('UPDATE users SET legion_rank = ? WHERE legion_id = ? AND (game_name = ? OR nickname = ?)',
      monarchRank, id, name, name);
  } else {
    q.run(`UPDATE users SET alliance_rank = '成员' WHERE alliance_id = ? AND COALESCE(game_name, nickname, '') <> ? AND alliance_rank IN (${marks})`, id, name, ...monarchs);
    q.run('UPDATE alliance_members SET rank = ? WHERE id = ?', monarchRank, target.id);
    q.run('UPDATE users SET alliance_rank = ? WHERE alliance_id = ? AND (game_name = ? OR nickname = ?)',
      monarchRank, id, name, name);
  }
  // 【2026-11-21】禅让 = 换建立者：建立者决定「谁能任命审核员 / 谁有最高权限」，
  // 只改官职不改 founder_id 会出现「新君主却不能任命审核员」的裂缝。
  if (!isLegionOrg) {
    // 同名账号可能不止一个，优先在本盟成员里找人，避免把建立者写给同名的陌生人
    let tu = q.get(`SELECT id FROM users WHERE (game_name = ? OR nickname = ?) AND alliance_id = ?
                    ORDER BY id ASC LIMIT 1`, [name, name, id]);
    /* 【2026-12-02 审计 M4】本盟里找不到时，以前的全局兜底不区服 —— 跨服重名会把
       建立者写给另一个服的陌生人（那个人从此拥有任命审核员等最高权限）。
       现在只在「区服一致」时才认这个账号；判不出区服就宁可不动 founder_id。 */
    if (!tu) {
      const z = zoneOfAlliance(id);
      const zoneKey = (v) => account.zoneCodeOf(v);
      const want = zoneKey(z.serverName) || zoneKey(z.serviceId);
      const cand = q.all('SELECT id, server FROM users WHERE (game_name = ? OR nickname = ?) ORDER BY id ASC',
        [name, name]) || [];
      if (want) {
        tu = cand.find(u => zoneKey(u.server) === want) || null;
      } else if (cand.length === 1) {
        // 区服未知但全站只有这一个同名账号 —— 才敢认（多于一个说明判不了，别猜）
        tu = cand[0];
      }
    }
    if (tu) {
      try { q.run('UPDATE alliances SET founder_id = ? WHERE id = ?', [Number(tu.id), id]); } catch (e) {}
      // 绑定镜像里的主盟角色不变（还是 main），只补一条审计，界面上的「建立者」按 founder_id 实时算
      audit(req, 'alliance_abdicate', {
        targetType: 'alliance', targetId: id, targetName: a.name,
        detail: `禅让：${meName} → ${name}`, allianceId: id
      });
    }
  }
  res.json({ ok: true, monarch: name, rank: monarchRank });
}));

/* ============================== 【#72 团改版】新增能力 ==============================
 * 1) 团整体变更所属同盟：团长把整个团并到另一个同盟（团内成员的主同盟一起搬过去，
 *    团内官职原样保留在 legion_rank）。
 *    要求团长本人已绑定目标同盟（走 #71 的绑定体系），避免把团塞进陌生同盟。
 * 2) 退出团：成员主动退出所在团（不影响他的同盟归属）。
 * 3) 我的团列表：一个账号同时属于同盟和团时，页面上要能分别看到两边。
 */

// 团长整体变更所属同盟
router.post('/alliances/:id/change-alliance', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const a = allianceById(id);
  if (!a) return res.status(404).json({ error: '组织不存在' });
  if (!isLegion(a)) return res.status(400).json({ error: '只有团可以整体变更所属同盟' });
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '只有团长可以整体变更所属同盟' });
  const body = req.body || {};
  const targetId = Number(body.targetId || body.target_id);
  if (!targetId) return res.status(400).json({ error: '请选择要变更到的同盟' });
  if (targetId === id) return res.status(400).json({ error: '目标同盟不能是自己' });
  const target = allianceById(targetId);
  if (!target) return res.status(404).json({ error: '目标同盟不存在' });
  if (isLegion(target)) return res.status(400).json({ error: '目标必须是同盟，不能是团' });
  // 团长必须已绑定目标同盟（#71 绑定体系）
  ensureBindTables();
  const bound = q.get('SELECT id FROM user_alliance_bindings WHERE user_id = ? AND alliance_id = ? AND enabled = 1',
    req.user.id, targetId);
  // 已经是目标同盟的成员，或在「个人资料 → 绑定同盟」里绑定了目标同盟，都允许变更
  const alreadyMember = isMember(req.user, targetId);
  if (!bound && !alreadyMember && req.user.platform_role !== '站长') {
    return res.status(403).json({ error: '请先在「个人资料 → 绑定同盟」里绑定目标同盟（或先加入该同盟），再整体变更' });
  }
  // 解除原上级关系，挂到新同盟下
  q.run('DELETE FROM alliance_merge WHERE main_alliance_id = ? AND sub_alliance_id = ?', a.parent_id || -1, id);
  q.run('DELETE FROM alliance_merge WHERE main_alliance_id = ? AND sub_alliance_id = ?', targetId, id);
  q.run(`INSERT INTO alliance_merge (main_alliance_id,sub_alliance_id,merged_view,mode,status,created_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(main_alliance_id,sub_alliance_id) DO UPDATE SET mode='coexist', status='active', merged_view=1`,
    targetId, id, 1, 'coexist', 'active', now());
  q.run('UPDATE alliances SET parent_id = ?, kind = ? WHERE id = ?', targetId, 'sub', id);
  DB.invalidateAidCache();
  // 团内成员的主同盟一起搬到目标同盟
  const members = q.all('SELECT member_name FROM alliance_members WHERE alliance_id = ?', id);
  let moved = 0;
  for (const m of members) {
    const nm = String(m.member_name || '').trim();
    if (!nm) continue;
    q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE (game_name = ? OR nickname = ?) AND alliance_id = ?',
      targetId, '成员', nm, nm, id);
    moved++;
  }
  audit(req, 'legion_change_alliance', {
    targetType: 'alliance', targetId: id, targetName: a.name,
    detail: `团长把团「${a.name}」整体变更到同盟「${target.name}」，${moved} 名成员跟随`,
    allianceId: targetId
  });
  res.json({ ok: true, moved, alliance: orgSummary(a), target: { id: target.id, name: target.name } });
}));

// 退出团（不影响同盟归属）
router.post('/alliances/:id/leave-legion', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const a = allianceById(id);
  if (!a) return res.status(404).json({ error: '组织不存在' });
  if (!isLegion(a)) return res.status(400).json({ error: '只有团可以退出' });
  const meName = selfName(req.user);
  const mine = q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND member_name = ?', id, meName);
  if (!mine && Number(req.user.legion_id) !== id) {
    return res.status(400).json({ error: '你不在这个团里' });
  }
  if (mine && leaderRanksOf(a).has(mine.rank || '')) {
    return res.status(400).json({ error: '团长请先把团长位让给其他成员再退出' });
  }
  if (mine) q.run('DELETE FROM alliance_members WHERE id = ?', mine.id);
  q.run('UPDATE users SET legion_id = NULL, legion_rank = ? WHERE legion_id = ?', '成员', id);
  // 主组织就是这个团的话，同步清掉主归属
  q.run('UPDATE users SET alliance_id = NULL, alliance_rank = ? WHERE alliance_id = ?', '成员', id);
  res.json({ ok: true });
}));

// 我的团列表（#72）：同盟 + 团 双归属分别列出
router.get('/my/legions', requireAuth, wrap((req, res) => {
  const ids = [];
  if (req.user.alliance_id) ids.push(Number(req.user.alliance_id));
  if (req.user.legion_id) ids.push(Number(req.user.legion_id));
  const rows = ids.map(id => {
    const a = allianceById(id);
    if (!a) return null;
    // 团挂在同盟下面时，团成员行落在上级同盟的库里；这里按团 id 切上下文，
    // routeConn 会再解析成 rootAid，保证读的是同一个库文件。
    const summary = DB.allianceCtx.run({ aid: id }, () => orgSummary(a));
    return Object.assign({}, summary, {
      myRank: rankInOrg(req.user, a.id),
      role: Number(req.user.legion_id) === a.id ? 'legion' : 'alliance',
      isLeader: isLeader(req.user, id),
      canCommand: canCommand(req.user, id)
    });
  }).filter(Boolean);
  res.json({ legions: rows });
}));

router.get('/alliances/:id/teams/:group/members', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const group = req.params.group === '_none_' ? '' : req.params.group;
  if (!canTeam(req.user, id, group)) return res.status(403).json({ error: '需要本团团长 / 团代表或指挥以上权限' });
  const rows = deriveTeamStats(id, group);
  const totals = rows.reduce((a, m) => {
    a.wu += Number(m.wu) || 0;
    a.weekWu += Number(m.weekWu) || 0;
    a.flipped += Number(m.flipped) || 0;
    a.todayFlip += Number(m.todayFlip) || 0;
    a.weekFlip += Number(m.weekFlip) || 0;
    return a;
  }, { wu: 0, weekWu: 0, flipped: 0, todayFlip: 0, weekFlip: 0 });
  res.json({ group, memberCount: rows.length, totals, members: rows });
}));

router.put('/alliances/:id/teams/:group/members/:mid', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const group = req.params.group === '_none_' ? '' : req.params.group;
  if (!canTeam(req.user, id, group)) return res.status(403).json({ error: '权限不足' });
  const target = q.get('SELECT * FROM alliance_members WHERE id = ? AND alliance_id = ?', Number(req.params.mid), id);
  if (!target) return res.status(404).json({ error: '成员不存在' });
  if ((target.group_name || '') !== group) return res.status(400).json({ error: '该成员不在本团' });
  const subGroup = String((req.body || {}).subGroup || '').slice(0, 30);
  q.run('UPDATE alliance_members SET sub_group = ? WHERE id = ?', subGroup, target.id);
  res.json({ ok: true });
}));

router.get('/alliances/:id/tasks', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isMember(req.user, id)) return res.status(403).json({ error: '无权查看该同盟任务' });
  const rows = q.all('SELECT * FROM alliance_tasks WHERE alliance_id = ? ORDER BY task_time DESC, id DESC', id);
  // 把 group_names 里的编码翻成可读名：游戏分组名 / 网页分组名
  const webIdx = webGroupIndex(id);
  const webNameById = new Map(webGroupRows(id).map(g => [g.id, g.name]));
  res.json(rows.map(t => {
    let sel = [];
    try { sel = JSON.parse(t.group_names || '[]'); } catch (e) { sel = []; }
    if (!Array.isArray(sel)) sel = [];
    const labels = sel.map(v => {
      const s = String(v || '');
      if (s.startsWith('g:')) return s.slice(2);
      if (s.startsWith('w:')) return webNameById.get(Number(s.slice(2))) || s;
      return s;
    }).filter(Boolean);
    return { ...t, groupLabels: labels };
  }));
}));

/** 任务「指定人员」可选名单：
    游戏内名单（数据获取快照 team_user）+ 网站已注册的同盟成员（哪怕当前不在盟内也能选）。 */
router.get('/alliances/:id/roster', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isMember(req.user, id)) return res.status(403).json({ error: '无权查看该同盟名单' });
  const map = new Map();
  const put = (name, group, source) => {
    const n = String(name || '').trim();
    if (!n) return;
    let e = map.get(n);
    if (!e) { e = { name: n, game: '', sources: [] }; map.set(n, e); }
    if (group && !e.game) e.game = group;
    if (!e.sources.includes(source)) e.sources.push(source);
  };
  // 游戏内名单：最新数据获取快照（独立快照，不再合并历史名单，2026-11-28）
  const tuRows = effectiveTeamUserRows();
  const snapDate = (tuRows[0] && tuRows[0]._snap) || '';
  // 最新快照人数不足「历史最完整快照」的一半时，说明这次只抓到一部分（名单分帧下发），
  // 快照本身不再并进历史数据，用 partial 告诉前端「这次没抓全」。
  const partial = (() => {
    if (!snapDate) return false;
    const cur = q.get('SELECT COUNT(*) AS n FROM team_user WHERE snap_date = ?', [snapDate]);
    const base = q.get(
      'SELECT snap_date AS d, COUNT(*) AS n FROM team_user GROUP BY snap_date ORDER BY n DESC LIMIT 1');
    if (!cur || !cur.n || !base || !base.d || base.d === snapDate || !base.n) return false;
    return cur.n < Number(base.n) * 0.5;
  })();
  if (snapDate) {
    for (const r of tuRows) {
      put(r.name, r.group_name, 'game');
    }
  }
  // 网站已注册的同盟成员（不在盟内也可选）
  for (const r of q.all('SELECT member_name, group_name FROM alliance_members WHERE alliance_id = ?', id)) {
    put(r.member_name, r.group_name, 'site');
  }
  for (const r of q.all(`SELECT u.game_name AS name, u.group_name FROM users u
      WHERE u.alliance_id = ? AND IFNULL(u.status,'active') = 'active'`, id)) {
    put(r.name, r.group_name, 'site');
  }
  // 网页自定义分组
  const webIdx = webGroupIndex(id);
  const list = [...map.values()].map(e => ({ ...e, webGroups: webIdx.get(e.name) || [] }));
  list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'));
  res.json({ snapDate, members: list, count: list.length, partial });
}));

router.post('/alliances/:id/tasks', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!canCommand(req.user, id)) return res.status(403).json({ error: '需要指挥及以上权限' });
  const { title, taskTime, place, coord, groupName, groupNames, memberNames, note } = req.body || {};
  if (!title || !taskTime) return res.status(400).json({ error: '请填写任务名称与时间' });
  // 分组：可以是数组（游戏分组 + 网页自定义分组），也兼容旧的单个字符串
  const sel = Array.isArray(groupNames) ? groupNames.map(String).filter(Boolean) : (groupName ? [String(groupName)] : []);
  // group_name 存可读名（游戏分组名用「、」分隔），group_names 存原始编码
  const readable = sel.filter(v => !v.startsWith('w:')).map(v => v.startsWith('g:') ? v.slice(2) : v).join('、');
  q.run(`INSERT INTO alliance_tasks (alliance_id,title,task_time,place,coord,group_name,group_names,member_names,note,created_by,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, title, taskTime, place || '', coord || '',
    readable || (sel[0] || ''),
    JSON.stringify(sel),
    JSON.stringify(parseList(memberNames)), note || '', req.user.id, now());
  res.json({ ok: true });
}));

router.put('/tasks/:tid', requireAuth, wrap((req, res) => {
  const t = q.get('SELECT * FROM alliance_tasks WHERE id = ?', Number(req.params.tid));
  if (!t) return res.status(404).json({ error: '任务不存在' });
  if (!canCommand(req.user, t.alliance_id)) return res.status(403).json({ error: '权限不足' });
  const { title, taskTime, place, coord, groupName, groupNames, memberNames, note } = req.body || {};
  const sel = Array.isArray(groupNames) ? groupNames.map(String).filter(Boolean) : null;
  const readable = sel ? sel.filter(v => !v.startsWith('w:')).map(v => v.startsWith('g:') ? v.slice(2) : v).join('、') : null;
  q.run(`UPDATE alliance_tasks SET title=?, task_time=?, place=?, coord=?, group_name=?, group_names=?, member_names=?, note=? WHERE id=?`,
    title || t.title, taskTime || t.task_time, place != null ? place : t.place, coord != null ? coord : t.coord,
    sel ? (readable || (sel[0] || '')) : (groupName != null ? groupName : t.group_name),
    sel ? JSON.stringify(sel) : t.group_names,
    memberNames != null ? JSON.stringify(parseList(memberNames)) : t.member_names,
    note != null ? note : t.note, t.id);
  res.json({ ok: true });
}));

router.delete('/tasks/:tid', requireAuth, wrap((req, res) => {
  const t = q.get('SELECT * FROM alliance_tasks WHERE id = ?', Number(req.params.tid));
  if (!t) return res.json({ ok: true });
  if (!canCommand(req.user, t.alliance_id)) return res.status(403).json({ error: '权限不足' });
  q.run('DELETE FROM alliance_tasks WHERE id = ?', t.id);
  res.json({ ok: true });
}));

router.get('/alliances/:id/dashboard', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟数据看板' });
  const alliance = q.get('SELECT * FROM alliances WHERE id = ?', id);
  if (!alliance) return res.status(404).json({ error: '同盟不存在' });
  const merged = alliance.merged_view !== 0;
  const scope = merged ? allianceTreeIds(id) : [id];
  const marks = scope.map(() => '?').join(',');
  const members = deriveMemberStats(id).filter(m => scope.includes(Number(m.alliance_id)));
  const cfg = q.get(`SELECT * FROM alliance_contribution_config WHERE alliance_id IN (${marks}) ORDER BY updated_at DESC LIMIT 1`, ...scope) || { flip_score: 0.15, wu_score: 1 };
  const totals = members.reduce((a, m) => {
    // 看板口径改成本赛季：武勋 = 周账累计 + 当前周，翻地 = 赛季累计
    a.wu += Number(m.seasonWu) || 0;
    a.flipped += Number(m.seasonFlipped) || 0;
    if (!(Number(m.seasonWu) > 0)) a.noWu += 1;
    if (!(Number(m.seasonFlipped) > 0)) a.noFlip += 1;
    a.score += (Number(m.seasonFlipped) || 0) * Number(cfg.flip_score || 0.15) + (Number(m.seasonWu) || 0) / 10000 * Number(cfg.wu_score || 1);
    return a;
  }, { wu: 0, flipped: 0, noWu: 0, noFlip: 0, score: 0 });
  const tasksToday = q.all(`SELECT * FROM alliance_tasks WHERE alliance_id IN (${marks}) AND IFNULL(task_time,'') LIKE ? ORDER BY task_time`,
    ...scope, today() + '%');
  // 交换比（当天/本周/赛季）与今日攻占、丢失土地
  const exchange = DB.getAllianceExchange(id) || null;
  const frontline = (() => {
    try { return DB.getFrontline(id, localToday(), null) || null; } catch (e) { return null; }
  })();
  res.json({
    alliance,
    org: orgSummary(alliance),
    capacity: capacityOf(alliance),
    merged,
    scope,
    memberCount: members.length,
    noWu: totals.noWu,
    noFlip: totals.noFlip,
    totalWu: totals.wu,
    totalFlipped: totals.flipped,
    totalScore: Math.round(totals.score * 100) / 100,
    seasonStart: seasonStart(),
    exchange,
    frontline: frontline ? {
      date: frontline.date,
      conquered: frontline.conquered,
      lost: frontline.lost,
      attacks: frontline.attacks,
      defends: frontline.defends
    } : null,
    tasksToday,
    tasksAll: q.all(`SELECT * FROM alliance_tasks WHERE alliance_id IN (${marks}) ORDER BY task_time DESC LIMIT 20`, ...scope)
  });
}));

/** 千分位格式化（下钻明细里的数字列用） */
function fmtNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('zh-CN');
}

/* ============================== 看板 KPI 下钻 ==============================
 * 看板上的每个数字卡片都能点开看明细。
 * 统一返回 { metric, title, columns, rows, total, note }，
 * 前端只要按 columns/rows 渲染成表格，不用为每个指标写一套。
 */
const BOARD_DRILLS = {
  members: '成员明细',
  wu: '赛季武勋明细',
  battles: '战报明细',
  online: '数据端在线明细',
  conquered: '今日攻占土地',
  lost: '今日丢失土地',
  combat: '今日攻防明细',
  treasure: '宝物明细',
  snapshots: '数据获取快照明细'
};

router.get('/alliances/:id/board-drill', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟数据看板' });
  const alliance = q.get('SELECT * FROM alliances WHERE id = ?', id);
  if (!alliance) return res.status(404).json({ error: '同盟不存在' });
  const metric = String(req.query.metric || '').trim();
  if (!BOARD_DRILLS[metric]) return res.status(400).json({ error: '未知的下钻指标：' + metric });
  const date = String(req.query.date || localToday()).slice(0, 10);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));

  const out = { metric, title: BOARD_DRILLS[metric], columns: [], rows: [], total: 0, note: '' };

  if (metric === 'members' || metric === 'wu') {
    const merged = alliance.merged_view !== 0;
    const scope = merged ? allianceTreeIds(id) : [id];
    const members = deriveMemberStats(id).filter(m => scope.includes(Number(m.alliance_id)));
    const cfg = q.get(`SELECT * FROM alliance_contribution_config WHERE alliance_id IN (${scope.map(() => '?').join(',')}) ORDER BY updated_at DESC LIMIT 1`, ...scope)
      || { flip_score: 0.15, wu_score: 1 };
    let list = members.map(m => ({
      name: m.name, rank: m.rank || '成员', group: m.group || m.subGroup || '',
      wu: Number(m.seasonWu) || 0, flipped: Number(m.seasonFlipped) || 0,
      score: Math.round(((Number(m.seasonFlipped) || 0) * Number(cfg.flip_score || 0.15)
        + (Number(m.seasonWu) || 0) / 10000 * Number(cfg.wu_score || 1)) * 100) / 100,
      siege: Number(m.siegeCount) || 0, road: Number(m.roadTasks) || 0
    }));
    if (metric === 'wu') {
      list = list.filter(m => m.wu > 0 || m.flipped > 0);
      list.sort((a, b) => b.wu - a.wu || b.flipped - a.flipped || a.name.localeCompare(b.name, 'zh-CN'));
    } else {
      list.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'zh-CN'));
    }
    out.columns = ['成员', '职务', '分组', '赛季武勋', '赛季翻地', '贡献分', '攻城', '铺路'];
    out.rows = list.slice(0, limit).map(m => [m.name, m.rank, m.group, fmtNum(m.wu), fmtNum(m.flipped), fmtNum(m.score), fmtNum(m.siege), fmtNum(m.road)]);
    out.total = list.length;
    out.note = metric === 'wu'
      ? '只列出本赛季有武勋或翻地记录的成员，按赛季武勋降序'
      : '按贡献分降序（贡献分 = 翻地 × 翻地系数 + 赛季武勋 ÷ 10000 × 武勋系数）';
    return res.json(out);
  }

  if (metric === 'battles') {
    const union = DB.allianceUnionName(id) || '';
    const rows = q.all(
      `SELECT id, attack_name, defend_name, result_str, time_str, attack_union_name, defend_union_name, is_city
         FROM battle_report_other
        WHERE IFNULL(time_str,'') LIKE ?
        ORDER BY IFNULL(time_str,'') DESC, id DESC LIMIT ?`, date + '%', limit);
    out.columns = ['时间', '进攻方', '防守方', '结果', '攻方同盟', '守方同盟', '类型'];
    out.rows = rows.map(r => [
      r.time_str || '', r.attack_name || '', r.defend_name || '', r.result_str || '',
      r.attack_union_name || '', r.defend_union_name || '', Number(r.is_city) === 1 ? '攻城' : '玩家'
    ]);
    out.total = rows.length;
    out.note = (union ? '我方同盟：' + union + ' · ' : '') + date + ' 全天战报（最多 ' + limit + ' 条）';
    return res.json(out);
  }

  if (metric === 'online') {
    const sessions = q.all('SELECT * FROM pcap_session ORDER BY last_seen DESC LIMIT 100');
    const now = Date.now();
    out.columns = ['客户端 ID', '最近上报', '状态', '报文数'];
    out.rows = sessions.map(s => {
      const t = new Date(String(s.last_seen || '').replace(' ', 'T')).getTime();
      const online = Number.isFinite(t) && now - t < 120000;
      return [s.client_id || '', s.last_seen || '', online ? '在线' : '离线', fmtNum(s.packet_count)];
    });
    out.total = sessions.length;
    out.note = '2 分钟内有上报视为在线';
    return res.json(out);
  }

  if (metric === 'treasure') {
    const rows = q.all('SELECT id, tab, name, code, gong_shi, money, followers, time_str FROM baowu ORDER BY id DESC LIMIT ?', limit);
    out.columns = ['名称', '分类', '编号', '公司', '金钱', '粉丝', '时间'];
    out.rows = rows.map(r => [r.name || '', r.tab || '', r.code || '', r.code_code_name || '', fmtNum(r.money), fmtNum(r.followers), r.time_str || '']);
    out.total = rows.length;
    out.note = '宝物条目（来自数据获取上报）';
    return res.json(out);
  }

  if (metric === 'snapshots') {
    const rows = q.all(
      `SELECT snap_date, COUNT(*) AS n, SUM(IFNULL(wu,0)) AS w, SUM(IFNULL(contribute_week,0)) AS cw
         FROM team_user GROUP BY snap_date ORDER BY snap_date DESC LIMIT ?`, limit);
    // 【2026-11-27 口径修正】wu=本周武勋、contribute_week=本周贡献（游戏改版后语义）
    out.columns = ['快照时间', '成员数', '本周武勋', '本周贡献'];
    out.rows = rows.map(r => [r.snap_date || '', fmtNum(r.n), fmtNum(r.w), fmtNum(r.cw)]);
    out.total = rows.length;
    out.note = '每次数据获取上报都会落一份成员快照；最新一份即看板上的成员/武勋口径';
    return res.json(out);
  }

  // conquered / lost / combat —— 复用 getFrontline 的我方判定口径
  const union = DB.allianceUnionName(id) || '';
  if (!union) {
    out.note = '未识别到我方同盟名（数据端主公簿），无法统计攻占与丢失';
    return res.json(out);
  }
  const rows = q.all(
    `SELECT id, attack_name, defend_name, result, result_str, time_str, wid_name, x_coord, y_coord,
            attack_union_name, defend_union_name, is_city
       FROM battle_report_other
      WHERE IFNULL(time_str,'') >= ? AND IFNULL(time_str,'') <= ?
      ORDER BY IFNULL(time_str,'') DESC LIMIT ?`,
    date + ' 00:00:00', date + ' 23:59:59', 4000);
  const conquered = [], lost = [], combat = [];
  for (const r of rows) {
    const side = DB.ourSideOf(r, union);
    if (!side) continue;
    const outcome = DB.outcomeOf(Number(r.result), side);
    const city = String(r.wid_name || '').replace(/\(\s*-?\d+\s*,\s*-?\d+\s*\)\s*$/, '').trim();
    const coord = (r.x_coord != null && r.y_coord != null && (r.x_coord || r.y_coord)) ? `(${r.x_coord},${r.y_coord})` : '';
    const row = [
      r.time_str || '',
      side === 'attack' ? r.attack_name : r.defend_name,
      side === 'attack' ? r.defend_name : r.attack_name,
      r.result_str || '',
      city || '—', coord || '—'
    ];
    if (metric === 'combat') {
      combat.push([side === 'attack' ? '进攻' : '防守', ...row]);
    } else if (side === 'attack') {
      if (outcome === 'win') conquered.push(row);
    } else if (outcome === 'lose') {
      lost.push(row);
    }
  }
  if (metric === 'conquered') {
    out.columns = ['时间', '我方', '敌方', '结果', '目标', '坐标'];
    out.rows = conquered.slice(0, limit);
    out.total = conquered.length;
    out.note = date + ' 我方作为进攻方且获胜的战报';
  } else if (metric === 'lost') {
    out.columns = ['时间', '我方', '敌方', '结果', '目标', '坐标'];
    out.rows = lost.slice(0, limit);
    out.total = lost.length;
    out.note = date + ' 我方作为防守方且失守的战报';
  } else {
    out.columns = ['方向', '时间', '我方', '敌方', '结果', '目标', '坐标'];
    out.rows = combat.slice(0, limit);
    out.total = combat.length;
    out.note = date + ' 涉及我方同盟的全部战报（进攻 + 防守）';
  }
  return res.json(out);
}));

router.get('/alliances/:id/attendance', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'battle')) return res.status(403).json({ error: '无权查看该同盟考勤数据' });
  const taskId = req.query.taskId ? Number(req.query.taskId) : null;
  let place = String(req.query.place || '').trim();
  let coord = String(req.query.coord || '').trim();
  if (taskId) {
    const t = q.get('SELECT * FROM alliance_tasks WHERE id = ?', taskId);
    if (t) { place = place || t.place || ''; coord = coord || t.coord || ''; }
  }
  const hint = '拆迁战报需要单独拉取该城池“守城精兵”战报；主力按与城池守军交战次数统计，拆迁按与守城精兵交战且获胜次数统计（扣除主力次数）。';

  // 数据端上报的考勤明细优先（battle_id 去重）
  const match = [];
  const args = [];
  if (place) { match.push('place LIKE ?'); args.push('%' + place + '%'); }
  if (coord) { match.push('coord LIKE ?'); args.push('%' + coord + '%'); }
  if (match.length) {
    const rows = q.all(`SELECT * FROM attack_attendance WHERE ${match.join(' OR ')} ORDER BY time_str DESC LIMIT 3000`, ...args);
    if (rows.length) {
      const by = new Map();
      for (const r of rows) {
        const name = r.attack_name || '未知';
        const s = by.get(name) || { name, group: r.group_name || '未分组', main: 0, demolishRaw: 0, demolishWins: 0, kills: 0, records: [] };
        if (r.kind === 'demolish') {
          s.demolishRaw += 1;
          if (r.win) s.demolishWins += 1;
        } else {
          s.main += 1;
          s.kills += Number(r.kills) || 0;
        }
        if (s.records.length < 30) s.records.push({
          time: r.time_str, defend: r.defend_name, result: r.result_str,
          location: r.place, coord: r.coord, kind: r.kind, win: !!r.win, kills: r.kills
        });
        by.set(name, s);
      }
      let members = [...by.values()].map(s => {
        const demolish = Math.max(0, s.demolishRaw - s.main);
        return Object.assign(s, { demolish, total: s.main + demolish });
      }).sort((a, b) => (b.main + b.demolishWins) - (a.main + a.demolishWins));
      if (visSelfOnly(id, 'battle')) members = members.filter(m => m.name === selfName(req.user));
      return res.json({ place, coord, hint, source: 'capture', members });
    }
  }

  // 兼容旧数据：从同盟战报里按守军/精兵名称推断
  const oldMatch = [];
  const oldArgs = [];
  if (place) { oldMatch.push("wid_name LIKE ?"); oldArgs.push('%' + place + '%'); }
  if (coord) { oldMatch.push("wid_name LIKE ?"); oldArgs.push('%' + coord + '%'); }
  const where = oldMatch.length ? oldMatch.join(' OR ') : '1=0';
  const rows = q.all(`SELECT * FROM battle_report_other WHERE (${where}) ORDER BY time_str DESC LIMIT 2000`, ...oldArgs);
  const by = new Map();
  for (const r of rows) {
    const name = r.attack_name || '未知';
    const s = by.get(name) || { name, main: 0, demolish: 0, demolishWins: 0, kills: 0, records: [] };
    const def = r.defend_name || '';
    const win = [1, 2, 3, 4, 5, 10, 18].includes(Number(r.result));
    if (def.includes('精兵')) {
      if (win) s.demolishWins += 1;
    } else if (def.includes('守军') || def.includes('城池') || def.includes('守城')) {
      s.main += 1;
      s.kills += Math.max(0, (Number(r.defend_hp) || 0) - (Number(r.defend_now) || 0));
    } else {
      s.main += 1;
      s.kills += Math.max(0, (Number(r.defend_hp) || 0) - (Number(r.defend_now) || 0));
    }
    if (s.records.length < 30) s.records.push({
      time: r.time_str, defend: def, result: r.result_str, location: r.wid_name,
      attackHp: r.attack_hp, attackNow: r.attack_now, defendHp: r.defend_hp, defendNow: r.defend_now
    });
    by.set(name, s);
  }
  let members = [...by.values()].map(s => {
    s.demolish = Math.max(0, s.demolishWins);
    s.total = s.main + s.demolish;
    return s;
  }).sort((a, b) => (b.main + b.demolish) - (a.main + a.demolish));
  if (visSelfOnly(id, 'battle')) members = members.filter(m => m.name === selfName(req.user));
  res.json({ place, coord, hint, source: 'legacy', members });
}));

/* ============================== 考勤工具：单一目标的进攻出勤 ============================== */
// 进攻次数只按 battle_report_other 的 attack_name 聚合：数据获取上报里 x_coord/y_coord 从来是空的
// （坐标在入库时由 db.insertBattleOther 从 battle_extra.wid 反解补齐），
// 而 attack_attendance 在「详细战报」开启时根本不上报，用它统计会整表空白。
const ATT_WIN_RESULTS = '1,2,3,4,5,10,18';
const ATT_WIN_SET = new Set(ATT_WIN_RESULTS.split(',').map(Number));

/**
 * 考勤统计规则：把「一场进攻战报」判成「算不算一次有效出勤」。
 *   最低兵力 minTroops —— 看该场战报攻方总兵力（attack_hp），拆迁队混出勤就是被这条挡掉的
 *   最低等级 minLevel  —— 看该场战报攻方三名武将里的最低等级；老战报没有武将明细时按放行处理，
 *                        免得因为早期数据缺明细把整段考勤算成 0（返回的 noDetailCount 会如实报出来）
 *   最低出勤进攻次数 minAttacks —— 有效进攻次数达到这个数才判出勤，默认 1
 */
function attRuleOf(query) {
  const num = (v, def) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : def;
  };
  const q0 = query || {};
  return {
    minTroops: Math.round(num(q0.minTroops, 0)),
    minLevel: Math.min(50, Math.round(num(q0.minLevel, 0))),
    minAttacks: Math.max(1, Math.round(num(q0.minAttacks, 1)))
  };
}

// 取数并聚合：返回 { byName, rows, dropped, noDetail }
function attScanAttacks(where, args, rule, opts) {
  const minTroops = rule.minTroops || 0;
  const minLevel = rule.minLevel || 0;
  const keepRows = !!(opts && opts.reports);
  const sql = `SELECT id, attack_name AS name, defend_name AS defendName, result,
                      result_str AS resultStr,
                      time_str AS timeStr, wid_name AS place,
                      x_coord AS x, y_coord AS y,
                      attack_hp AS troops, attack_now AS troopsNow,
                      attack_union_name AS unionName,
                      ${minLevel ? "IFNULL(attack_hero,'') AS heroJson" : "'' AS heroJson"}
                 FROM battle_report_other
                WHERE ${where} AND IFNULL(attack_name,'') <> ''
                  ${minTroops ? 'AND IFNULL(attack_hp,0) >= ?' : ''}
                ORDER BY IFNULL(time_str,'') DESC, id DESC`;
  const rows = q.all(sql, ...(minTroops ? args.concat([minTroops]) : args));
  // 最低兵力在 SQL 里就筛掉了，单独补一个计数，否则结果里「按规则筛掉」会显示 0 条
  let droppedByTroops = 0;
  if (minTroops) {
    const d = q.get(
      `SELECT COUNT(*) AS n FROM battle_report_other
        WHERE ${where} AND IFNULL(attack_name,'') <> '' AND IFNULL(attack_hp,0) < ?`, ...args.concat([minTroops]));
    droppedByTroops = Number(d && d.n) || 0;
  }
  const byName = new Map();
  const kept = [];
  let dropped = 0, noDetail = 0;
  for (const r of rows) {
    let detailLevel = 0, hasDetail = false;
    if (minLevel) {
      const heroes = DB.parseHeroJson(r.heroJson);
      if (heroes.length) {
        hasDetail = true;
        const levels = heroes.map(h => Number(h.level) || 0);
        detailLevel = Math.min(...levels);
      }
    }
    const passLevel = !minLevel || !hasDetail || detailLevel >= minLevel;
    if (!passLevel) { dropped++; continue; }
    if (minLevel && !hasDetail) noDetail++;
    let a = byName.get(r.name);
    if (!a) { a = { name: r.name, attacks: 0, wins: 0, lastTime: '' }; byName.set(r.name, a); }
    a.attacks++;
    if (ATT_WIN_SET.has(Number(r.result))) a.wins++;
    if (!a.lastTime || String(r.timeStr || '') > a.lastTime) a.lastTime = String(r.timeStr || '');
    if (keepRows) {
      kept.push({
        id: r.id, name: r.name, defendName: r.defendName || '', place: r.place || '',
        coord: (r.x != null && r.y != null) ? (r.x + ',' + r.y) : '',
        time: r.timeStr || '', result: Number(r.result) || 0,
        resultStr: r.resultStr || '',
        win: ATT_WIN_SET.has(Number(r.result)),
        troops: Number(r.troops) || 0, troopsNow: Number(r.troopsNow) || 0,
        level: hasDetail ? detailLevel : null,
        unionName: r.unionName || ''
      });
    }
  }
  return { byName, rows: kept, dropped: dropped + droppedByTroops, noDetail, scanned: rows.length };
}


function attTimeInput(v, endOfDay) {
  const s = String(v || '').trim().replace('T', ' ');
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s + (endOfDay ? ' 23:59:59' : ' 00:00:00');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) return s + ':00';
  return s;
}
function attLocalDay(daysAgo) {
  const d = new Date(Date.now() - (Number(daysAgo) || 0) * 86400000);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
// 任务/沙盘传过来的目标常带尾巴坐标（白帝(650,780) / 白帝,650,780），战报里只存名字
function attSplitTarget(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/(\d+)\s*[,，]\s*(\d+)/);
  const xy = m ? { x: Number(m[1]), y: Number(m[2]), text: m[1] + ',' + m[2] } : null;
  const name = s.replace(/\s*[（(][^（）()]*[）)]\s*$/, '').replace(/[,，]?\s*\d+\s*[,，]\s*\d+\s*$/, '').trim();
  return { name, xy };
}
function attTargetFilter(place, coord) {
  const p = attSplitTarget(place);
  const c = attSplitTarget(coord);
  const xy = p.xy || c.xy;
  if (!p.name && !xy) return null;
  const clauses = [];
  const params = [];
  if (p.name) { clauses.push("IFNULL(wid_name,'') = ?"); params.push(p.name); }
  if (xy) {
    clauses.push("(x_coord = ? AND y_coord = ?) OR IFNULL(wid_name,'') LIKE ?");
    params.push(xy.x, xy.y, '%' + xy.text + '%');
  }
  return { sql: '(' + clauses.join(' OR ') + ')', params, name: p.name, xy, fuzzySql: null, fuzzyParams: null };
}

router.get('/alliances/:id/attendance-targets', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'battle')) return res.status(403).json({ error: '无权查看该同盟考勤数据' });
  const raw = Number(req.query.days);
  const days = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 365) : 30;
  const targets = q.all(
    `SELECT wid_name AS place, COUNT(*) AS reports, COUNT(DISTINCT attack_name) AS attackers,
            MIN(time_str) AS firstTime, MAX(time_str) AS lastTime
       FROM battle_report_other
      WHERE IFNULL(wid_name,'') <> '' AND IFNULL(time_str,'') >= ?
      GROUP BY wid_name ORDER BY lastTime DESC LIMIT 80`, attLocalDay(days));
  res.json({ days, targets, rosterSnap: snapRosterInfo() });
}));

router.get('/alliances/:id/attendance-tool', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'battle')) return res.status(403).json({ error: '无权查看该同盟考勤数据' });
  const scope = allianceTreeIds(id);
  const marks = scope.map(() => '?').join(',');

  let task = null;
  if (req.query.taskId) {
    const t = q.get('SELECT * FROM alliance_tasks WHERE id = ?', Number(req.query.taskId));
    if (!t) return res.status(404).json({ error: '任务不存在' });
    if (!scope.includes(Number(t.alliance_id))) return res.status(403).json({ error: '该任务不属于本组织' });
    task = t;
  }
  const qv = (key, fallback) => (req.query[key] === undefined ? String(fallback || '') : String(req.query[key])).trim();
  const place = qv('place', task && task.place);
  const coord = qv('coord', task && task.coord);
  const from = attTimeInput(qv('from', '') || (task ? task.task_time : ''), false);
  const to = attTimeInput(qv('to', ''), true);
  const group = qv('group', task && task.group_name);
  // 网页自定义分组筛选：'g:游戏分组' / 'w:网页分组ID'
  const sel = parseGroupSel(req.query.groups);
  const webNames = webSelNames(id, sel);
  const taskMembers = parseList(task && task.member_names);
  const scopeRoster = qv('scope', '') || (taskMembers.length ? 'task' : 'roster');
  // 只有任务真的带了点名名单才按名单点名，否则退回组织成员表，免得页面挂着个不存在的「点名名单」
  const useTaskRoster = scopeRoster === 'task' && taskMembers.length > 0;
  // 「数据获取成员快照」点名：还没导入系统名单的人也算应到，只读不写库
  const useSnapRoster = scopeRoster === 'snap';
  const rosterSource = useTaskRoster ? 'task' : useSnapRoster ? 'snap' : 'roster';
  const snapInfo = useSnapRoster ? snapRosterInfo() : null;
  if (useSnapRoster && !snapInfo.count) return res.status(400).json({ error: '还没有抓到成员名单，请在游戏里打开成员列表' });

  let filter = attTargetFilter(place, coord);
  let matchMode = filter ? 'exact' : 'all';
  if (filter && filter.name) {
    const hit = q.get(`SELECT COUNT(*) AS n FROM battle_report_other WHERE ${filter.sql}`, ...filter.params).n || 0;
    if (!hit) {
      matchMode = 'fuzzy';
      filter.sql = "(IFNULL(wid_name,'') LIKE ?)";
      filter.params = ['%' + filter.name + '%'];
    }
  }
  const timeSql = [];
  const timeParams = [];
  if (from) { timeSql.push("IFNULL(time_str,'') >= ?"); timeParams.push(from); }
  if (to) { timeSql.push("IFNULL(time_str,'') <= ?"); timeParams.push(to); }
  const where = [(filter ? filter.sql : null)].concat(timeSql).filter(Boolean).join(' AND ') || '1=1';
  const args = (filter ? filter.params : []).concat(timeParams);

  const rule = attRuleOf(req.query);
  const scan = attScanAttacks(where, args, rule, { reports: false });

  const defRows = q.all(
    `SELECT defend_name AS name, COUNT(*) AS defends, MAX(time_str) AS lastDefendTime
       FROM battle_report_other WHERE ${where} AND IFNULL(defend_name,'') <> '' GROUP BY defend_name`, ...args);
  const targetNames = q.all(
    `SELECT wid_name AS place, COUNT(*) AS reports FROM battle_report_other
      WHERE ${where} AND IFNULL(wid_name,'') <> '' GROUP BY wid_name ORDER BY reports DESC LIMIT 24`, ...args);

  let raw;
  if (useTaskRoster) {
    raw = taskMembers.map(n => ({ name: String(n).trim(), group: group || '', rank: '' }));
  } else if (useSnapRoster) {
    raw = q.all(`SELECT name, group_name FROM team_user WHERE snap_date = ? AND IFNULL(name,'') <> ''${group ? " AND IFNULL(group_name,'') = ?" : ''} ORDER BY name`,
      ...(group ? [snapInfo.snapDate, group] : [snapInfo.snapDate]))
      .map(r => ({ name: r.name, group: r.group_name || '', rank: '' }));
  } else {
    raw = q.all(`SELECT * FROM alliance_members WHERE alliance_id IN (${marks})${group ? " AND IFNULL(group_name,'') = ?" : ''} ORDER BY member_name`,
      ...(group ? scope.concat(group) : scope))
      .map(m => ({ name: m.member_name, group: m.group_name || '', rank: m.rank || '成员' }));
  }
  // 网页自定义分组过滤：按成员名命中
  if (webNames.length) {
    const webIdx = webGroupIndex(id);
    raw = raw.filter(r => {
      const mine = webIdx.get(String(r.name || '').trim()) || [];
      return webNames.some(w => mine.includes(w));
    });
  }
  if (visSelfOnly(id, 'battle')) {
    const me = selfName(req.user);
    raw.splice(0, raw.length, ...raw.filter(r => r.name === me));
  }
  const rosterNames = new Set();
  const roster = [];
  for (const r of raw) {
    const n = (r.name || '').trim();
    if (!n || rosterNames.has(n)) continue;
    rosterNames.add(n);
    roster.push(r);
  }

  const atk = scan.byName;
  const def = new Map(defRows.map(r => [r.name, r]));
  let presentCount = 0;
  const members = roster.map(r => {
    const a = atk.get(r.name) || {};
    const attacks = Number(a.attacks) || 0;
    const wins = Number(a.wins) || 0;
    const present = attacks >= rule.minAttacks;
    if (present) presentCount++;
    return {
      name: r.name, group: r.group || '未分组', rank: r.rank || '',
      attacks, wins, losses: attacks - wins,
      defends: Number((def.get(r.name) || {}).defends) || 0,
      lastTime: a.lastTime || '', present
    };
  }).sort((x, y) => y.attacks - x.attacks || x.name.localeCompare(y.name, 'zh-CN'));

  const outside = [...atk.values()].filter(r => !rosterNames.has(r.name))
    .map(r => ({ name: r.name, attacks: Number(r.attacks) || 0 }))
    .sort((a, b) => b.attacks - a.attacks);
  res.json({
    target: {
      place, coord, matchMode,
      name: (filter && filter.name) || '',
      xy: (filter && filter.xy) || null,
      label: (filter && filter.name) || (filter && filter.xy && filter.xy.text) || '全部战报'
    },
    task: task ? { id: task.id, title: task.title || '', taskTime: task.task_time || '', place: task.place || '', coord: task.coord || '' } : null,
    window: { from, to },
    group, rosterSource,
    snapDate: useSnapRoster ? snapInfo.snapDate : '',
    rosterCount: roster.length,
    presentCount,
    absentCount: roster.length - presentCount,
    members,
    targetNames,
    outsiders: outside.slice(0, 40),
    outsiderCount: outside.length,
    outsiderRows: outside.reduce((s, r) => s + r.attacks, 0),
    totalRows: [...atk.values()].reduce((s, r) => s + (Number(r.attacks) || 0), 0),
    rule,
    ruleNote: (rule.minTroops || rule.minLevel || rule.minAttacks > 1)
      ? `统计规则：兵力 ≥ ${rule.minTroops || 0}、最低等级 ≥ ${rule.minLevel || 0}、有效进攻 ≥ ${rule.minAttacks} 次才算出勤；`
        + `按规则筛掉的战报 ${scan.dropped} 条`
        + (rule.minLevel ? `，其中 ${scan.noDetail} 条因为老战报没有武将明细按放行处理` : '')
      : '未设置统计规则：进攻过就算出勤',
    selfOnly: visSelfOnly(id, 'battle'),
    source: 'battle_report_other',
    sourceNote: useSnapRoster
      ? `应到名单直接读 ${snapInfo.snapDate} 的数据获取成员快照，没导入系统名单的人一样算应到；进攻次数按同盟战报全量流的攻击方名字统计，胜负都算。`
      : '进攻次数按同盟战报全量流的攻击方名字统计，胜负都算；名单外进攻者不参与出勤判定。',
    generatedAt: attLocalDay(0) + ' ' + new Date().toTimeString().slice(0, 8)
  });
}));

/* 考勤战报单独查看：把「按同一套规则算进考勤」的战报逐条列出来，供对账 / 申诉 */
router.get('/alliances/:id/attendance-reports', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'battle')) return res.status(403).json({ error: '无权查看该同盟考勤数据' });

  let task = null;
  if (req.query.taskId) {
    const t = q.get('SELECT * FROM alliance_tasks WHERE id = ?', Number(req.query.taskId));
    if (!t) return res.status(404).json({ error: '任务不存在' });
    if (!allianceTreeIds(id).includes(Number(t.alliance_id))) return res.status(403).json({ error: '该任务不属于本组织' });
    task = t;
  }
  const qv = (key, fallback) => (req.query[key] === undefined ? String(fallback || '') : String(req.query[key])).trim();
  const place = qv('place', task && task.place);
  const coord = qv('coord', task && task.coord);
  const from = attTimeInput(qv('from', '') || (task ? task.task_time : ''), false);
  const to = attTimeInput(qv('to', ''), true);
  const name = qv('name', '');
  const rule = attRuleOf(req.query);
  const limit = Math.min(2000, Math.max(1, Number(req.query.limit) || 500));

  const filter = attTargetFilter(place, coord);
  const timeSql = [];
  const timeParams = [];
  if (from) { timeSql.push("IFNULL(time_str,'') >= ?"); timeParams.push(from); }
  if (to) { timeSql.push("IFNULL(time_str,'') <= ?"); timeParams.push(to); }
  let where = [(filter ? filter.sql : null)].concat(timeSql).filter(Boolean).join(' AND ') || '1=1';
  let args = (filter ? filter.params : []).concat(timeParams);
  if (name) { where += " AND IFNULL(attack_name,'') = ?"; args = args.concat([name]); }

  const scan = attScanAttacks(where, args, rule, { reports: true });
  let rows = scan.rows;
  if (visSelfOnly(id, 'battle')) {
    const me = selfName(req.user);
    rows = rows.filter(r => r.name === me);
  }
  res.json({
    name,
    rule,
    total: rows.length,
    dropped: scan.dropped,
    noDetail: scan.noDetail,
    scanned: scan.scanned,
    window: { from, to },
    target: {
      place, coord,
      label: (filter && filter.name) || (filter && filter.xy && filter.xy.text) || '全部战报'
    },
    rows: rows.slice(0, limit),
    note: '这里列出的就是「按当前统计规则算进考勤」的进攻战报；被最低兵力 / 最低等级筛掉的战报不在其中（规则筛掉 '
      + scan.dropped + ' 条）。'
  });
}));

router.get('/alliances/:id/contribution', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟贡献数据' });
  const cfg = q.get('SELECT * FROM alliance_contribution_config WHERE alliance_id = ?', id) || { flip_score: 0.15, wu_score: 1 };
  // 贡献口径改成本赛季：翻地取赛季累计，武勋取赛季累计（周账 + 当前周）
  let members = deriveMemberStats(id).map(m => ({
    ...m,
    flipped: m.seasonFlipped || 0,
    wu: m.seasonWu || 0,
    score: Math.round(((Number(m.seasonFlipped) || 0) * Number(cfg.flip_score || 0.15)
      + (Number(m.seasonWu) || 0) / 10000 * Number(cfg.wu_score || 1)) * 100) / 100
  })).sort((a, b) => b.score - a.score);
  if (visSelfOnly(id, 'member')) members = members.filter(m => m.name === selfName(req.user));
  // 分组筛选：游戏分组（team_user 快照）+ 网页自定义分组
  const sel = parseGroupSel(req.query.groups);
  const webNames = webSelNames(id, sel);
  if (sel.game.length || webNames.length) {
    const gidx = DB.memberGroupIndex(id);
    members = members.filter(m => {
      const n = String(m.name || '').trim();
      if (sel.game.length && !sel.game.includes(gidx.game.get(n) || '')) return false;
      if (webNames.length && !webNames.some(w => (gidx.web.get(n) || []).includes(w))) return false;
      return true;
    });
  }
  res.json({ config: { flipScore: cfg.flip_score, wuScore: cfg.wu_score }, members });
}));

router.put('/alliances/:id/contribution', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const { flipScore, wuScore } = req.body || {};
  const fs_ = Number(flipScore); const ws = Number(wuScore);
  q.run(`INSERT INTO alliance_contribution_config (alliance_id,flip_score,wu_score,updated_at) VALUES (?,?,?,?)
         ON CONFLICT(alliance_id) DO UPDATE SET flip_score=excluded.flip_score, wu_score=excluded.wu_score, updated_at=excluded.updated_at`,
    id, isFinite(fs_) ? fs_ : 0.15, isFinite(ws) ? ws : 1, now());
  res.json({ ok: true });
}));

/* ============================== 合并同盟 / 加入同盟 / 团合并为盟 ============================== */
function treeMemberCount(allianceId) {
  return allianceTreeIds(allianceId).reduce((n, i) => n + memberCount(i), 0);
}
// 【#72 团改版】同盟自己的「占名额人数」：只算同盟直属成员 + 并入的其他同盟。
// 团的人不占同盟名额 —— 团现在不限人数，若把团的人算进同盟的 380 上限，
// 一个 300 人的团就能把同盟撑爆，团并入盟必然失败。
function allianceOwnCount(allianceId) {
  const a = allianceById(allianceId);
  if (!a) return 0;
  let n = memberCount(allianceId);
  const subs = q.all('SELECT id, org_type FROM alliances WHERE parent_id = ?', allianceId);
  for (const s of subs) {
    if (isLegion(s)) continue;               // 团不占名额
    n += allianceOwnCount(s.id);
  }
  return n;
}
// 并入：盟+盟同步扩充上限，团并入盟不改变上限
function attachSub(mainId, sub, mode, mergedView) {
  const main = allianceById(mainId);
  if (!main) return '同盟不存在';
  if (!sub || Number(sub.id) === Number(mainId)) return '请选择要并入的组织';
  if (isLegion(main)) return '只有同盟可以接收并入';
  if (Number(sub.parent_id)) return `「${sub.name}」已并入其他组织`;
  const isJoin = isLegion(sub);
  const capAfter = capacityOf(main) + (isJoin ? 0 : orgSpec(sub).capacity);
  // 【#72】团并入同盟不占同盟名额（团不限人数），所以只算同盟自己的占名额人数
  const need = allianceOwnCount(main.id) + (isJoin ? 0 : allianceOwnCount(sub.id));
  if (need > capAfter) return `并入后共 ${need} 人，超过上限 ${capAfter} 人`;
  q.run(`INSERT INTO alliance_merge (main_alliance_id,sub_alliance_id,merged_view,mode,status,created_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(main_alliance_id,sub_alliance_id) DO UPDATE SET mode=excluded.mode, status='active', merged_view=excluded.merged_view`,
    main.id, sub.id, mergedView ? 1 : 0, isJoin ? 'join' : 'merge', 'active', now());
  q.run('UPDATE alliances SET parent_id = ?, kind = ? WHERE id = ?', main.id, 'sub', sub.id);
  return null;
}
function mergeRow(r) {
  const sub = allianceById(r.sub_alliance_id);
  return {
    id: r.sub_alliance_id,
    subName: r.sub_name,
    orgLabel: sub ? orgSpec(sub).label : '组织',
    isLegion: sub ? isLegion(sub) : false,
    memberCount: memberCount(r.sub_alliance_id),
    mode: r.mode || 'merge',
    status: r.status || 'active',
    mergedView: r.merged_view,
    createdAt: r.created_at
  };
}

router.get('/alliances/:id/merge', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isMember(req.user, id)) return res.status(403).json({ error: '无权查看该组织合并信息' });
  const a = allianceById(id);
  const merges = q.all(`SELECT m.*, o.name AS sub_name FROM alliance_merge m
    JOIN alliances o ON o.id = m.sub_alliance_id WHERE m.main_alliance_id = ? ORDER BY m.id`, id).map(mergeRow);
  const invites = q.all(`SELECT m.*, o.name AS main_name FROM alliance_merge m
    JOIN alliances o ON o.id = m.main_alliance_id WHERE m.sub_alliance_id = ? AND m.status = 'pending' ORDER BY m.id`, id)
    .map(r => ({ id: r.main_alliance_id, mainName: r.main_name, mode: r.mode || 'join', createdAt: r.created_at }));
  const parent = a && a.parent_id ? allianceById(a.parent_id) : null;
  res.json({
    org: orgSummary(a),
    isLegion: a ? isLegion(a) : false,
    capacity: capacityOf(a),
    memberCount: treeMemberCount(id),
    merges,
    invites,
    parent: parent ? { id: parent.id, name: parent.name, orgLabel: orgSpec(parent).label } : null
  });
}));

// 同盟侧：把选中的同盟 / 团并入本盟
router.post('/alliances/:id/merge', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const main = allianceById(id);
  if (!main) return res.status(404).json({ error: '同盟不存在' });
  if (isLegion(main)) return res.status(400).json({ error: '团请使用「加入同盟」并入同盟' });
  const { subIds, mergedView } = req.body || {};
  const errs = [];
  let done = 0;
  for (const sid of (Array.isArray(subIds) ? subIds : [])) {
    const err = attachSub(id, allianceById(Number(sid)), 'merge', mergedView !== false);
    if (err) errs.push(err); else done++;
  }
  if (!done) return res.status(400).json({ error: errs.join('；') || '没有可并入的组织' });
  if (mergedView !== undefined) q.run('UPDATE alliances SET merged_view = ? WHERE id = ?', mergedView ? 1 : 0, id);
  res.json({ ok: true, merged: done, errors: errs });
}));

// 团侧：本团直接并入某个同盟，不改变该同盟人数上限
router.post('/alliances/:id/join-alliance', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要本团团长权限' });
  const self = allianceById(id);
  if (!self) return res.status(404).json({ error: '组织不存在' });
  if (!isLegion(self)) return res.status(400).json({ error: '只有团可以直接并入同盟' });
  if (self.parent_id) return res.status(400).json({ error: '本团已并入同盟，请先解除' });
  const target = allianceById((req.body || {}).targetId);
  if (!target || isLegion(target)) return res.status(400).json({ error: '请选择要并入的同盟' });
  if (target.parent_id) return res.status(400).json({ error: '该同盟本身是并入他人的分盟' });
  const err = attachSub(target.id, self, 'join', target.merged_view !== 0);
  if (err) return res.status(400).json({ error: err });
  res.json({ ok: true, main: { id: target.id, name: target.name } });
}));

// 团合并为盟：邀请多个团共同组成一个新同盟，总人数上限 380
router.post('/alliances/:id/merge-to-alliance', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要本团团长权限' });
  const self = allianceById(id);
  if (!self) return res.status(404).json({ error: '组织不存在' });
  if (!isLegion(self)) return res.status(400).json({ error: '只有团可以合并为同盟' });
  if (self.parent_id) return res.status(400).json({ error: '本团已并入同盟，请先解除' });
  const body = req.body || {};
  const name = String(body.name || '').trim();
  if (!name) return res.status(400).json({ error: '请填写新同盟名称' });
  if (name.length > 30) return res.status(400).json({ error: '名称最多 30 个字符' });
  if (q.get('SELECT id FROM alliances WHERE name = ?', name)) return res.status(400).json({ error: '该名称已存在' });
  const picked = new Set((Array.isArray(body.legionIds) ? body.legionIds : []).map(Number));
  picked.delete(id);
  const legions = [...picked].map(x => allianceById(x)).filter(x => x && isLegion(x) && !x.parent_id);
  const total = memberCount(id) + legions.reduce((n, l) => n + memberCount(l.id), 0);
  if (total > ORG_TYPES.alliance.capacity) {
    return res.status(400).json({ error: `组成同盟后共 ${total} 人，超过同盟上限 ${ORG_TYPES.alliance.capacity} 人` });
  }
  q.run('INSERT INTO alliances (name,kind,org_type,merged_view,created_by,created_at) VALUES (?,?,?,?,?,?)',
    name, 'main', 'alliance', 1, req.user.id, now());
  const fresh = q.get('SELECT * FROM alliances WHERE name = ?', name);
  addAllianceMember(fresh.id, req.user, '君主');
  const err = attachSub(fresh.id, self, 'join', true);
  if (err) {
    q.run('DELETE FROM alliances WHERE id = ?', fresh.id);
    q.run('DELETE FROM alliance_members WHERE alliance_id = ?', fresh.id);
    return res.status(400).json({ error: err });
  }
  let invited = 0;
  for (const l of legions) {
    q.run(`INSERT INTO alliance_merge (main_alliance_id,sub_alliance_id,merged_view,mode,status,created_at) VALUES (?,?,?,?,?,?)
           ON CONFLICT(main_alliance_id,sub_alliance_id) DO UPDATE SET status='pending', mode='join'`,
      fresh.id, l.id, 1, 'join', 'pending', now());
    invited++;
  }
  res.json({ ok: true, alliance: orgSummary(fresh), invited });
}));

// 受邀团对「团合并为盟」的邀请表态
router.post('/alliances/:id/merge-invites/:mid', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要本团团长权限' });
  const mid = Number(req.params.mid);
  const row = q.get("SELECT * FROM alliance_merge WHERE main_alliance_id = ? AND sub_alliance_id = ? AND status = 'pending'", mid, id);
  if (!row) return res.status(404).json({ error: '邀请不存在或已处理' });
  const action = (req.body || {}).action === 'accept' ? 'accept' : 'reject';
  if (action === 'accept') {
    const err = attachSub(mid, allianceById(id), row.mode || 'join', row.merged_view !== 0);
    if (err) return res.status(400).json({ error: err });
  } else {
    q.run('DELETE FROM alliance_merge WHERE id = ?', row.id);
  }
  res.json({ ok: true, action });
}));

router.delete('/alliances/:id/merge/:sid', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const sid = Number(req.params.sid);
  // 主盟和并入方任一侧的首领都可以解除关系
  if (!isLeader(req.user, id) && !isLeader(req.user, sid)) return res.status(403).json({ error: '需要首领权限' });
  q.run('DELETE FROM alliance_merge WHERE main_alliance_id = ? AND sub_alliance_id = ?', id, sid);
  q.run('UPDATE alliances SET parent_id = NULL, kind = ? WHERE id = ?', 'main', sid);
  DB.invalidateAidCache();
  res.json({ ok: true });
}));

/* ============================== 成员档案 ============================== */
router.get('/alliances/:id/member-files', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟成员档案' });
  let rows = deriveMemberStats(id);
  if (visSelfOnly(id, 'member')) rows = rows.filter(m => m.name === selfName(req.user));
  const cfg = q.get('SELECT * FROM alliance_contribution_config WHERE alliance_id = ?', id) || { flip_score: 0.15, wu_score: 1 };
  const webIdx = webGroupIndex(id);
  res.json({
    config: { flipScore: Number(cfg.flip_score) || 0.15, wuScore: Number(cfg.wu_score) || 1 },
    seasonStart: seasonStart(),
    rows: rows.map(r => ({
      ...r,
      webGroups: webIdx.get(r.name) || [],
      seasonWu: r.seasonWu || 0,
      seasonFlipped: r.seasonFlipped || 0,
      // 赛季贡献 = 赛季翻地 × 翻地系数 + 赛季武勋 ÷ 10000 × 武勋系数
      seasonScore: Math.round(((Number(r.seasonFlipped) || 0) * (Number(cfg.flip_score) || 0.15)
        + (Number(r.seasonWu) || 0) / 10000 * (Number(cfg.wu_score) || 1)) * 100) / 100,
      seasonExchange: DB.getMemberSeasonExchange(r.name) || null
    }))
  });
}));

router.put('/alliances/:id/member-files/:name', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const name = req.params.name;
  const isSelf = req.user.game_name === name || req.user.nickname === name;
  if (!isSelf && !isLeader(req.user, id)) return res.status(403).json({ error: '只能填写自己的备注，或由首领修改数据' });
  const { flipped, wu, roadTasks, siegeCount, selfNote, intro } = req.body || {};
  const old = q.get('SELECT * FROM member_files WHERE alliance_id = ? AND member_name = ?', id, name) || {};
  const leader = isLeader(req.user, id);
  q.run(`INSERT INTO member_files (alliance_id,member_name,flipped,wu,road_tasks,siege_count,self_note,intro,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(alliance_id, member_name) DO UPDATE SET
           flipped=excluded.flipped, wu=excluded.wu, road_tasks=excluded.road_tasks,
           siege_count=excluded.siege_count, self_note=excluded.self_note, intro=excluded.intro, updated_at=excluded.updated_at`,
    id, name,
    leader && flipped !== undefined ? Number(flipped) : (old.flipped != null ? old.flipped : null),
    leader && wu !== undefined ? Number(wu) : (old.wu != null ? old.wu : null),
    leader && roadTasks !== undefined ? Number(roadTasks) : (old.road_tasks != null ? old.road_tasks : null),
    leader && siegeCount !== undefined ? Number(siegeCount) : (old.siege_count != null ? old.siege_count : null),
    selfNote !== undefined ? selfNote : (old.self_note || ''),
    intro !== undefined ? intro : (old.intro || ''),
    now());
  res.json({ ok: true });
}));

/* ============================== 铺路 ============================== */
let roadBroadcast = null;
function setBroadcast(fn) { roadBroadcast = fn; }

router.get('/road/reports', requireAuth, wrap((req, res) => {
  const id = req.user.alliance_id;
  if (!id) return res.json([]);
  if (!visAllows(req.user, id, 'road')) return res.status(403).json({ error: '无权查看该同盟铺路数据' });
  let rows = q.all('SELECT * FROM road_reports WHERE alliance_id = ? ORDER BY id DESC LIMIT 200', id);
  if (visSelfOnly(id, 'road')) rows = rows.filter(r => r.member_name === selfName(req.user));
  res.json(rows);
}));

router.post('/road/reports', requireAuth, wrap((req, res) => {
  const { grids, fromPlace, toPlace, screenshot } = req.body || {};
  const shot = saveDataUrl(screenshot, 'road');
  const name = req.user.game_name || req.user.nickname || '成员';
  q.run(`INSERT INTO road_reports (alliance_id,user_id,member_name,grids,from_place,to_place,screenshot_path,created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
    req.user.alliance_id, req.user.id, name, Number(grids) || 0, fromPlace || '', toPlace || '', shot, now());
  const row = q.get('SELECT * FROM road_reports WHERE id = (SELECT MAX(id) FROM road_reports)');
  if (roadBroadcast) roadBroadcast({ type: 'road_report', data: row });
  res.json({ ok: true, report: row });
}));

/* ============================== 论坛 ============================== */
router.get('/forum/posts', wrap((req, res) => {
  const { category, keyword } = req.query;
  const args = [];
  let where = '1=1';
  if (category) { where += ' AND category = ?'; args.push(category); }
  if (keyword) { where += ' AND (title LIKE ? OR content LIKE ?)'; args.push('%' + keyword + '%', '%' + keyword + '%'); }
  const viewer = userFromToken(bearer(req));
  const posts = q.all(`SELECT * FROM forum_posts WHERE ${where} ORDER BY id DESC LIMIT 200`, ...args)
    .filter(p => {
      if (!p.alliance_id) return true;
      if (visLevel(p.alliance_id, 'forum') !== 'admin') return true;
      return viewer ? visAllows(viewer, p.alliance_id, 'forum') : false;
    });
  for (const p of posts) p.replyCount = q.get('SELECT COUNT(*) AS n FROM forum_replies WHERE post_id = ?', p.id).n || 0;
  res.json(posts);
}));

router.post('/forum/posts', wrap((req, res) => {
  const user = userFromToken(bearer(req));
  const { category, title, content, contact } = req.body || {};
  if (!title || !content) return res.status(400).json({ error: '请填写标题与内容' });
  const valid = ['团纳新', '团找盟', '盟找团', '提问', '杂谈'];
  q.run(`INSERT INTO forum_posts (user_id,nickname,alliance_id,category,title,content,contact,created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
    user ? user.id : null, user ? (user.nickname || user.game_name) : '访客',
    user ? user.alliance_id : null, valid.includes(category) ? category : '杂谈',
    title, content, contact || '', now());
  res.json({ ok: true });
}));

router.get('/forum/posts/:id', wrap((req, res) => {
  const p = q.get('SELECT * FROM forum_posts WHERE id = ?', Number(req.params.id));
  if (!p) return res.status(404).json({ error: '帖子不存在' });
  p.replies = q.all('SELECT * FROM forum_replies WHERE post_id = ? ORDER BY id', p.id);
  res.json(p);
}));

router.post('/forum/posts/:id/replies', wrap((req, res) => {
  const user = userFromToken(bearer(req));
  const { content } = req.body || {};
  if (!content) return res.status(400).json({ error: '请填写回复内容' });
  const p = q.get('SELECT * FROM forum_posts WHERE id = ?', Number(req.params.id));
  if (!p) return res.status(404).json({ error: '帖子不存在' });
  q.run('INSERT INTO forum_replies (post_id,user_id,nickname,content,created_at) VALUES (?,?,?,?,?)',
    p.id, user ? user.id : null, user ? (user.nickname || user.game_name) : '访客', content, now());
  res.json({ ok: true });
}));

/* ============================== 反馈 / 公告 ============================== */
/* 【第二阶段测试 2026-11-28】进站公告自动 seed（幂等）：库里有这条标题就不再发。
   前端按公告 id 判断「确认过没有」，新公告 id 更大 → 所有用户进站都会弹一次。 */
const BETA_NOTICE_TITLE = '第二阶段测试正式开始';
/* 【2026-11-28 数据纪元】纪元号唯一来源在 db.js（DATA_EPOCH），这里只引用。 */
const BETA_NOTICE_BODY = '第二阶段测试正式开始，此阶段所有用户会员等级皆为二级，可使用本站所有非专属功能。\n\n' +
  '当前所有账号（含新注册）已统一按「掌幕 · 订阅」长期有效，绑定同盟、云端同步、联合指挥等掌幕功能全部开放；' +
  '逻辑编辑器等执世专属功能暂不开放。测试结束后各账号恢复原始等级。';
router.get('/announcement', wrap((req, res) => {
  try {
    const has = q.get('SELECT id FROM announcements WHERE title = ?', BETA_NOTICE_TITLE);
    if (!has) {
      q.run('INSERT INTO announcements (content,title,popup,updated_by,updated_at) VALUES (?,?,?,?,?)',
        BETA_NOTICE_BODY, BETA_NOTICE_TITLE, 1, 0, now());
    }
  } catch (e) { /* 表还没建等异常不阻塞公告读取 */ }
  const a = q.get(`SELECT id, content, title, IFNULL(popup,0) AS popup, updated_at
                     FROM announcements ORDER BY id DESC LIMIT 1`);
  res.json(Object.assign({ dataEpoch: DB.DATA_EPOCH }, a || { content: '' }));
}));

router.put('/announcement', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const { content, popup, title } = req.body || {};
  q.run('INSERT INTO announcements (content,title,popup,updated_by,updated_at) VALUES (?,?,?,?,?)',
    content || '', String(title || ''), popup ? 1 : 0, req.user.id, now());
  res.json({ ok: true });
}));

/* ---------- 联系站长（后台可填文字 + 二维码图，前台「联系站长」入口展示） ---------- */
const CONTACT_KEY = 'siteContact';
function contactOf() {
  const c = getSetting(CONTACT_KEY, null) || {};
  return {
    text: String(c.text || ''),
    qr: String(c.qr || ''),
    qrNote: String(c.qrNote || ''),
    updatedAt: String(c.updatedAt || '')
  };
}

router.get('/site-contact', wrap((req, res) => res.json(contactOf())));

router.put('/site-contact', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const { text, qr, qrNote } = req.body || {};
  const img = String(qr || '');
  if (img && !/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(img)) {
    return res.status(400).json({ error: '二维码必须是 PNG / JPG / GIF / WebP 图片' });
  }
  // 二维码按 base64 存在站点配置里，太大拖慢每次读取，压到 1.5MB 以内
  if (img.length > 1.5 * 1024 * 1024) {
    return res.status(400).json({ error: '二维码图片太大（超过 1.5MB），请压缩后再传' });
  }
  setSetting(CONTACT_KEY, {
    text: String(text || ''), qr: img, qrNote: String(qrNote || ''),
    updatedAt: now()
  });
  res.json({ ok: true, contact: contactOf() });
}));

router.get('/feedback', requireAuth, wrap((req, res) => {
  if (req.user.platform_role === '站长') return res.json(q.all('SELECT * FROM feedback ORDER BY id DESC LIMIT 500'));
  res.json(q.all('SELECT * FROM feedback WHERE user_id = ? ORDER BY id DESC LIMIT 200', req.user.id));
}));

router.post('/feedback', wrap((req, res) => {
  const user = userFromToken(bearer(req));
  const { kind, content } = req.body || {};
  if (!content) return res.status(400).json({ error: '请填写反馈内容' });
  q.run('INSERT INTO feedback (user_id,nickname,kind,content,created_at) VALUES (?,?,?,?,?)',
    user ? user.id : null, user ? (user.nickname || user.game_name) : '访客',
    kind === '错误' ? '错误' : '建议', content, now());
  res.json({ ok: true });
}));

router.put('/feedback/:id', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const { status } = req.body || {};
  q.run('UPDATE feedback SET status = ? WHERE id = ?', status || '已处理', Number(req.params.id));
  res.json({ ok: true });
}));

/* ============================== 站点设置 / 发信邮箱 ============================== */
const mailer = require('./mailer');

function getSetting(key, dft) {
  const r = q.get('SELECT value FROM site_settings WHERE key = ?', key);
  if (!r || r.value == null || r.value === '') return dft;
  try { return JSON.parse(r.value); } catch (e) { return r.value; }
}
function setSetting(key, value) {
  q.run(`INSERT INTO site_settings (key,value,updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key, JSON.stringify(value == null ? null : value), now());
}
function mailConfig() {
  const c = getSetting('mailbox', null);
  if (!c || !c.host || !(c.fromEmail || c.user)) return null;
  return c;
}
const maskSecret = v => (v ? '••••••' + String(v).slice(-4) : '');

router.get('/mail', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const c = getSetting('mailbox', null) || {};
  res.json({
    host: c.host || '', port: c.port || 465, secure: c.secure !== false,
    user: c.user || '', fromEmail: c.fromEmail || '', fromName: c.fromName || '联合指挥系统',
    passSet: !!c.pass, passMask: maskSecret(c.pass),
    configured: !!mailConfig()
  });
}));

router.put('/mail', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const b = req.body || {};
  const cur = getSetting('mailbox', null) || {};
  const host = String(b.host || '').trim();
  const fromEmail = String(b.fromEmail || b.user || '').trim();
  // 传空 pass 表示不修改已保存的密码 / 授权码
  const pass = b.pass ? String(b.pass) : (cur.pass || '');
  if (host && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromEmail)) {
    return res.status(400).json({ error: '发件邮箱格式不正确' });
  }
  setSetting('mailbox', {
    host, port: Number(b.port) || 465, secure: b.secure !== false,
    user: String(b.user || fromEmail).trim(), pass,
    fromEmail, fromName: String(b.fromName || '联合指挥系统').trim().slice(0, 24)
  });
  res.json({ ok: true, configured: !!mailConfig() });
}));

router.post('/mail/test', requireAuth, requireSiteAdmin, wrap(async (req, res) => {
  const cfg = mailConfig();
  if (!cfg) return res.status(400).json({ error: '请先填写并保存发信邮箱' });
  const to = String((req.body || {}).to || cfg.fromEmail || '').trim();
  try {
    await mailer.sendMail(cfg, {
      to,
      subject: '联合指挥系统 · 发信测试',
      html: `<p>这是一封测试邮件。</p><p>发件邮箱：<b>${cfg.fromEmail}</b><br>时间：${now()}</p>`,
      text: '这是一封测试邮件。发件邮箱：' + cfg.fromEmail
    });
    res.json({ ok: true, to });
  } catch (e) {
    res.status(400).json({ error: '发送失败：' + (e.message || e) });
  }
}));

// 注册页用：告知前端是否已经绑定发信邮箱（未绑定时不显示验证码输入）
router.get('/auth/mail-status', wrap((req, res) => {
  const cfg = mailConfig();
  res.json({ configured: !!cfg, fromName: cfg ? (cfg.fromName || '') : '' });
}));

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EMAIL_SUBJECT = {
  register: '联合指挥系统 · 注册验证码',
  reset: '联合指挥系统 · 找回密码验证码',
  bind: '联合指挥系统 · 绑定邮箱验证码',
  login: '联合指挥系统 · 登录验证码'
};
/* 各用途在邮件正文里的说法 */
const EMAIL_ACTION = { register: '注册', reset: '找回密码', bind: '绑定邮箱', login: '登录' };

router.post('/auth/email-code', wrap(async (req, res) => {
  const cfg = mailConfig();
  if (!cfg) return res.status(400).json({ error: '站长尚未绑定发信邮箱，暂不能发送验证码' });
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const purpose = EMAIL_SUBJECT[String((req.body || {}).purpose)] ? String((req.body || {}).purpose) : 'register';
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: '邮箱格式不正确' });
  // 【2026-11-21】purpose=login 用于「邮箱 + 验证码」登录：要求该邮箱已注册；
  // 其余场景（register / bind）仍然拦「已注册」，reset 交由 forgot-code 判定账号存在性。
  if (purpose === 'login') {
    if (!q.get("SELECT id FROM users WHERE LOWER(IFNULL(email,'')) = ?", email))
      return res.status(400).json({ error: '该邮箱还没有注册账号' });
  } else if (purpose !== 'reset' && q.get('SELECT id FROM users WHERE LOWER(IFNULL(email,\'\')) = ?', email))
    return res.status(400).json({ error: '该邮箱已被注册' });
  const prev = q.get('SELECT * FROM email_codes WHERE email = ?', email);
  if (prev) {
    const wait = 60 - Math.floor((Date.now() - new Date(String(prev.created_at).replace(' ', 'T') + '+08:00').getTime()) / 1000);
    if (wait > 0 && Number(prev.tries) === 0) return res.status(429).json({ error: `请 ${wait} 秒后再发送` });
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const exp = new Date(Date.now() + 10 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  q.run(`INSERT INTO email_codes (email,code,purpose,tries,expires_at,created_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(email) DO UPDATE SET code=excluded.code,purpose=excluded.purpose,tries=0,expires_at=excluded.expires_at,created_at=excluded.created_at`,
    email, code, purpose, 0, exp, now());
  const DEV_ECHO = process.env.CRM_DEV_EMAIL_CODE === '1';
  if (!DEV_ECHO) {
  try {
    const act = EMAIL_ACTION[purpose] || '注册';
    await mailer.sendMail(cfg, {
      to: email,
      subject: EMAIL_SUBJECT[purpose],
      html: `<div style="font:14px/1.7 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif;color:#0c2a20">
        <p>你正在${act}<b>联合指挥系统</b>，验证码：</p>
        <p style="font-size:28px;letter-spacing:6px;font-weight:700;color:#16b978;margin:14px 0">${code}</p>
        <p>验证码 10 分钟内有效，请勿转发给他人。若非本人操作，请忽略本邮件。</p></div>`,
      text: `联合指挥系统${act}验证码：${code}（10 分钟内有效）`
    });
  } catch (e) {
    q.run('DELETE FROM email_codes WHERE email = ?', email);
    return res.status(400).json({ error: '验证码发送失败：' + (e.message || e) });
  }
  }
  res.json({ ok: true, ttl: 600, from: cfg.fromEmail,
    // 仅沙箱自测：显式设置 CRM_DEV_EMAIL_CODE=1 时跳过真实发信并回显验证码，
    // 生产计划任务不设这个变量，因此线上永远走真实 SMTP。
    ...(DEV_ECHO ? { devCode: code } : {}) });
}));

router.post('/auth/email-verify', wrap((req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const code = String((req.body || {}).code || '').trim();
  const chk = checkEmailCode(email, code);
  if (!chk.ok) return res.status(400).json({ error: chk.error });
  res.json({ ok: true });
}));

/* ============================== 找回密码（自助） ============================== */
// 前提：账号绑过邮箱（注册时必填；老账号可在个人主页补绑）。
// 流程：账号 → 给绑定邮箱发验证码（purpose=reset）→ 验证码 + 新密码重置。
function maskEmail(e) {
  const s = String(e || '');
  const at = s.indexOf('@');
  if (at <= 0) return s;
  return s.slice(0, Math.min(2, at)) + '***' + s.slice(at);
}

router.post('/auth/forgot-code', wrap(async (req, res) => {
  const cfg = mailConfig();
  if (!cfg) return res.status(400).json({ error: '站长尚未绑定发信邮箱，暂不能自助找回，请联系站长人工重置' });
  /* 【2026-11-24】找回密码的标识与登录保持一致：站内ID / 账号 / 邮箱都认。
     原来只按 username 查，用户在「站内ID / 账号」框里填了数字 ID 时会静默回
     「若该账号绑定了邮箱，验证码已发出」，实际一个码都没发出去 —— 用户以为系统坏了。 */
  const ident = String((req.body || {}).account || (req.body || {}).username || (req.body || {}).email || '').trim();
  if (!ident) return res.status(400).json({ error: '请输入站内ID / 账号' });
  const hit = findUserByLoginId(ident);
  const u = hit ? { id: hit.id, email: hit.email } : null;
  // 不存在也照常回 ok，避免被拿来探测账号是否存在
  if (!u || !u.email) return res.json({ ok: true, sent: false, hint: '若该账号绑定了邮箱，验证码已发出；未绑定邮箱的账号请联系站长人工重置' });
  if (!EMAIL_RE.test(u.email)) return res.status(400).json({ error: '该账号邮箱信息异常，请联系站长人工重置' });
  const prev = q.get('SELECT * FROM email_codes WHERE email = ?', u.email);
  if (prev) {
    const wait = 60 - Math.floor((Date.now() - new Date(String(prev.created_at).replace(' ', 'T') + '+08:00').getTime()) / 1000);
    if (wait > 0 && Number(prev.tries) === 0) return res.status(429).json({ error: `请 ${wait} 秒后再发送` });
  }
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const exp = new Date(Date.now() + 10 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  q.run(`INSERT INTO email_codes (email,code,purpose,tries,expires_at,created_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(email) DO UPDATE SET code=excluded.code,purpose='reset',tries=0,expires_at=excluded.expires_at,created_at=excluded.created_at`,
    u.email, code, 'reset', 0, exp, now());
  try {
    await mailer.sendMail(cfg, {
      to: u.email,
      subject: EMAIL_SUBJECT.reset,
      html: `<div style="font:14px/1.7 -apple-system,'Segoe UI','Microsoft YaHei',sans-serif;color:#0c2a20">
        <p>账号 <b>${String(ident).slice(0, 40).replace(/[<>&"]/g, c => ({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[c]))}</b> 正在找回密码，验证码：</p>
        <p style="font-size:28px;letter-spacing:6px;font-weight:700;color:#16b978;margin:14px 0">${code}</p>
        <p>验证码 10 分钟内有效。若非本人操作，请立即修改密码并联系站长。</p></div>`,
      text: `联合指挥系统找回密码验证码：${code}（10 分钟内有效）`
    });
  } catch (e) {
    return res.status(400).json({ error: '验证码发送失败：' + (e.message || e) });
  }
  res.json({ ok: true, sent: true, emailMasked: maskEmail(u.email) });
}));

router.post('/auth/forgot-reset', wrap((req, res) => {
  // 与登录/找回发码同口径：站内ID / 账号 / 邮箱都能用来定位账号
  const ident = String((req.body || {}).account || (req.body || {}).username || (req.body || {}).email || '').trim();
  const code = String((req.body || {}).code || '').trim();
  const newPassword = String((req.body || {}).newPassword || '');
  if (!ident || !code) return res.status(400).json({ error: '请填写站内ID / 账号与验证码' });
  if (String(newPassword).length < 6) return res.status(400).json({ error: '新密码至少 6 位' });
  const hit = findUserByLoginId(ident);
  const u = hit ? { id: hit.id, email: hit.email } : null;
  if (!u || !u.email) return res.status(400).json({ error: '账号不存在或未绑定邮箱，请联系站长人工重置' });
  const chk = checkEmailCode(u.email, code);
  if (!chk.ok) return res.status(400).json({ error: chk.error });
  // 用完即毁，防止重放
  q.run('DELETE FROM email_codes WHERE email = ?', u.email);
  q.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(newPassword), u.id);
  // 安全起见：改密后让所有已登录设备下线（重新登录）
  try { q.run('DELETE FROM auth_tokens WHERE user_id = ?', u.id); } catch (e) { /* 表不存在时忽略 */ }
  res.json({ ok: true });
}));

/* ============================== 绑定 / 换绑邮箱 ============================== */
router.put('/auth/bind-email', requireAuth, wrap(async (req, res) => {
  const cfg = mailConfig();
  if (!cfg) return res.status(400).json({ error: '站长尚未绑定发信邮箱，暂不能绑定，请联系站长' });
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  const code = String((req.body || {}).code || '').trim();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: '邮箱格式不正确' });
  const taken = q.get('SELECT id FROM users WHERE LOWER(IFNULL(email,\'\')) = ? AND id != ?', email, req.user.id);
  if (taken) return res.status(400).json({ error: '该邮箱已被其他账号绑定' });
  const chk = checkEmailCode(email, code);
  if (!chk.ok) return res.status(400).json({ error: chk.error });
  q.run('DELETE FROM email_codes WHERE email = ?', email);
  q.run('UPDATE users SET email = ? WHERE id = ?', email, req.user.id);
  res.json({ ok: true, email: maskEmail(email) });
}));

/* ===== 隐私政策「你的权利」：自助导出 / 自助注销 ===== */
router.get('/auth/my-data/export', requireAuth, wrap((req, res) => {
  const uid = Number(req.user.id);
  const u = q.get('SELECT * FROM users WHERE id = ?', uid);
  const keys = ['id', 'username', 'nickname', 'game_name', 'game_id', 'server', 'platform_role',
    'alliance_id', 'alliance_rank', 'email', 'member_level', 'member_expire_at', 'created_at', 'status', 'account_type'];
  const acct = {}; keys.forEach(k => { if (u && u[k] !== undefined) acct[k] = u[k]; });
  const safeAll = sql => { try { return q.all(sql, uid); } catch (e) { return []; } };
  const data = {
    exportedAt: now(), notice: '本文件为你的个人数据副本，请妥善保管。',
    account: acct,
    payOrders: safeAll('SELECT order_no,tier,amount,status,pay_method,created_at,paid_at FROM pay_orders WHERE user_id=? ORDER BY id DESC'),
    redeemRecords: safeAll('SELECT code,reward,level,days,created_at FROM redeem_records WHERE user_id=? ORDER BY id DESC'),
    bindings: safeAll('SELECT * FROM user_alliance_bindings WHERE user_id=? ORDER BY id DESC'),
    feedback: safeAll('SELECT kind,content,status,created_at FROM feedback WHERE user_id=? ORDER BY id DESC'),
    gacha: safeAll('SELECT * FROM gacha_records WHERE user_id=? ORDER BY id DESC LIMIT 200'),
    directOrders: safeAll('SELECT order_no,tier,amount,channel,code,note,created_at FROM direct_orders WHERE user_id=? ORDER BY id DESC')
  };
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="my-data-' + uid + '.json"');
  res.end(JSON.stringify(data, null, 2));
}));
router.delete('/auth/my-account', requireAuth, wrap((req, res) => {
  const uid = Number(req.user.id);
  const u = q.get('SELECT username,platform_role FROM users WHERE id = ?', uid);
  if (u && u.platform_role === '站长') return res.status(403).json({ error: '站长账号不可自助注销' });
  if (String((req.body || {}).confirm || '').trim() !== String((u && u.username) || '')) {
    return res.status(400).json({ error: '请输入登录账号名以确认注销', needConfirm: true });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  // game_id / username 有唯一约束，匿名化必须给每人一个唯一占位值，不能统一写空串
  const tag = 'deleted_' + uid + '_' + salt.slice(0, 10);
  q.run(`UPDATE users SET status='deleted', username=?, nickname='已注销用户', game_name='', game_id=?,
    server='', email='', screenshot_path='', avatar_path='', avatar_text='', password_hash=?,
    alliance_id=NULL, legion_id=NULL WHERE id=?`,
    [tag, tag, salt, uid]);
  q.run('DELETE FROM auth_tokens WHERE user_id = ?', uid);
  q.run('INSERT INTO feedback (user_id,nickname,kind,content,created_at) VALUES (?,?,?,?,?)',
    [uid, '已注销用户', '账号注销', '用户自助注销账号，已完成匿名化', now()]);
  res.json({ ok: true, message: '账号已注销，个人数据已匿名化。若需彻底删除，可在 3 日内联系站长。' });
}));

router.get('/auth/my-email', requireAuth, wrap((req, res) => {
  const u = q.get('SELECT email FROM users WHERE id = ?', req.user.id);
  res.json({ email: u && u.email ? maskEmail(u.email) : '' });
}));

/* ============================== 站内公告 / 版本日志 ============================== */
// 前台任何人可读（登录与否都要能弹公告），增删改只在站长后台
router.get('/notices/active', wrap((req, res) => {
  res.json({ notices: q.all('SELECT id,title,body,level,created_at FROM site_notices WHERE active = 1 ORDER BY id DESC LIMIT 10') });
}));

router.get('/notices', requireAuth, requireSiteAdmin, wrap((req, res) => {
  res.json({ notices: q.all('SELECT * FROM site_notices ORDER BY id DESC LIMIT 200') });
}));

router.post('/notices', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 60);
  const body = String(b.body || '').trim().slice(0, 4000);
  const level = ['info', 'warn', 'version'].includes(String(b.level)) ? String(b.level) : 'info';
  if (!title || !body) return res.status(400).json({ error: '标题和内容都要填' });
  q.run('INSERT INTO site_notices (title,body,level,active,created_at) VALUES (?,?,?,1,?)', title, body, level, now());
  const row = q.get('SELECT id FROM site_notices ORDER BY id DESC LIMIT 1');
  res.json({ ok: true, id: row ? row.id : null });
}));

router.put('/notices/:id', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!q.get('SELECT id FROM site_notices WHERE id = ?', id)) return res.status(404).json({ error: '公告不存在' });
  const b = req.body || {};
  const title = String(b.title || '').trim().slice(0, 60);
  const body = String(b.body || '').trim().slice(0, 4000);
  const level = ['info', 'warn', 'version'].includes(String(b.level)) ? String(b.level) : 'info';
  const active = b.active === false ? 0 : 1;
  if (!title || !body) return res.status(400).json({ error: '标题和内容都要填' });
  q.run('UPDATE site_notices SET title=?,body=?,level=?,active=? WHERE id=?', title, body, level, active, id);
  res.json({ ok: true });
}));

router.delete('/notices/:id', requireAuth, requireSiteAdmin, wrap((req, res) => {
  q.run('DELETE FROM site_notices WHERE id = ?', Number(req.params.id));
  res.json({ ok: true });
}));

function checkEmailCode(email, code) {
  const row = q.get('SELECT * FROM email_codes WHERE email = ?', email);
  if (!row) return { ok: false, error: '请先获取邮箱验证码' };
  if (Number(row.tries) >= 6) return { ok: false, error: '尝试次数过多，请重新获取验证码' };
  if (String(row.expires_at) < now()) return { ok: false, error: '验证码已过期，请重新获取' };
  if (String(row.code) !== String(code)) {
    q.run('UPDATE email_codes SET tries = tries + 1 WHERE email = ?', email);
    return { ok: false, error: '验证码不正确' };
  }
  return { ok: true };
}

/* ============================== 成员档案 · 特别关注 ============================== */
router.get('/alliances/:id/member-focus', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该组织成员关注' });
  res.json(q.all(
    'SELECT member_name, group_name, created_at FROM member_focus WHERE alliance_id = ? AND owner_id = ? ORDER BY group_name, created_at',
    id, req.user.id));
}));

router.put('/alliances/:id/member-focus', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权设置该组织成员关注' });
  const name = String((req.body || {}).memberName || '').trim();
  if (!name) return res.status(400).json({ error: '请选择成员' });
  const group = String((req.body || {}).groupName || '').trim().slice(0, 20) || '特别关注';
  q.run(`INSERT INTO member_focus (alliance_id,owner_id,member_name,group_name,created_at) VALUES (?,?,?,?,?)
         ON CONFLICT(alliance_id,owner_id,member_name) DO UPDATE SET group_name = excluded.group_name`,
    id, req.user.id, name, group, now());
  res.json({ ok: true });
}));

router.delete('/alliances/:id/member-focus/:name', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权修改该组织成员关注' });
  q.run('DELETE FROM member_focus WHERE alliance_id = ? AND owner_id = ? AND member_name = ?',
    id, req.user.id, String(req.params.name || '').trim());
  res.json({ ok: true });
}));

/* ============================== 一键考勤（攻城守军口径） ============================== */
// 只认「城池守军 / 守城精兵」两类战报，玩家交战一律不计：
//   main     = 与城池守军交战次数
//   demolish = 与守城精兵交战次数（拆迁队）
// 与「数据管理器 → 考勤工具」完全独立，互不共用统计口径。
function siegeKindOf(defendName) {
  const s = String(defendName || '');
  if (!s) return '';
  if (/精兵/.test(s)) return 'demolish';
  if (/守军|守城|城池/.test(s)) return 'main';
  return '';
}

router.get('/alliances/:id/siege-attendance', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'battle')) return res.status(403).json({ error: '无权查看该同盟考勤数据' });
  const scope = allianceTreeIds(id);
  const marks = scope.map(() => '?').join(',');
  const place = String(req.query.place || '').trim();
  const coord = String(req.query.coord || '').trim();
  const group = String(req.query.group || '').trim();
  const from = attTimeInput(req.query.from, false);
  const to = attTimeInput(req.query.to, true);

  // 分组筛选（可多选）：'g:游戏分组' / 'w:网页分组ID'
  const sel = parseGroupSel(req.query.groups);
  const webNames = webSelNames(id, sel);
  const gidx = DB.memberGroupIndex(id);
  const gameSel = sel.game;
  const webSel = webNames;
  const groupFilterOn = !!(gameSel.length || webSel.length);
  // 成员是否落在所选分组内：游戏分组取数据获取快照，网页分组取站内自建分组
  const inSel = (name, extraGame) => {
    if (!groupFilterOn) return true;
    const nm = String(name || '').trim();
    if (!nm) return false;
    const g = gidx.game.get(nm) || String(extraGame || '');
    const w = gidx.web.get(nm) || [];
    if (gameSel.length && !gameSel.includes(g)) return false;
    if (webSel.length && !webSel.some(x => w.includes(x))) return false;
    return true;
  };

  const where = ["IFNULL(attack_name,'') <> ''"];
  const args = [];
  // 只取守军类战报：守城精兵（拆迁）/ 城池守军（主力）
  where.push("(IFNULL(defend_name,'') LIKE '%守军%' OR IFNULL(defend_name,'') LIKE '%守城%'"
    + " OR IFNULL(defend_name,'') LIKE '%城池%' OR IFNULL(defend_name,'') LIKE '%精兵%'"
    + " OR IFNULL(is_city,0) = 1)");
  if (place) {
    where.push("IFNULL(wid_name,'') LIKE ?");
    args.push('%' + (attSplitTarget(place).name || place) + '%');
  }
  if (coord) {
    const xy = attSplitTarget(coord).xy;
    if (xy) {
      where.push("((x_coord = ? AND y_coord = ?) OR IFNULL(wid_name,'') LIKE ?)");
      args.push(xy.x, xy.y, '%' + xy.text + '%');
    }
  }
  if (from) { where.push("IFNULL(time_str,'') >= ?"); args.push(from); }
  if (to) { where.push("IFNULL(time_str,'') <= ?"); args.push(to); }

  const rows = q.all(`SELECT attack_name, defend_name, result, time_str, wid_name, x_coord, y_coord,
      attack_hp, attack_now, defend_hp, defend_now, is_city
      FROM battle_report_other WHERE ${where.join(' AND ')} ORDER BY time_str DESC LIMIT 8000`, ...args);

  const WIN = new Set([1, 2, 3, 4, 5, 10, 18]);
  const by = new Map();
  const targets = new Map();
  for (const r of rows) {
    // 分组筛选：只保留落在所选分组内的成员的战报
    if (groupFilterOn && !inSel(r.attack_name)) continue;
    const kind = siegeKindOf(r.defend_name) || (Number(r.is_city) ? 'main' : '');
    if (!kind) continue;                       // 玩家交战：直接跳过，不计入任何口径
    const name = String(r.attack_name || '').trim();
    if (!name) continue;
    const s = by.get(name) || { name, main: 0, demolish: 0, wins: 0, kills: 0, lastTime: '', records: [] };
    if (kind === 'demolish') s.demolish += 1;
    else {
      s.main += 1;
      s.kills += Math.max(0, (Number(r.defend_hp) || 0) - (Number(r.defend_now) || 0));
    }
    if (WIN.has(Number(r.result))) s.wins += 1;
    if (!s.lastTime || String(r.time_str) > s.lastTime) s.lastTime = String(r.time_str || '');
    if (s.records.length < 20) {
      s.records.push({
        time: r.time_str, defend: r.defend_name, place: r.wid_name,
        kind, win: WIN.has(Number(r.result)), result: r.result
      });
    }
    by.set(name, s);
    const tKey = String(r.wid_name || '未命名目标');
    const t = targets.get(tKey) || { place: tKey, reports: 0, attackers: new Set() };
    t.reports += 1;
    t.attackers.add(name);
    targets.set(tKey, t);
  }

  // 应到名单：本组织（含并入）成员表，可按分组过滤
  const roster = q.all(`SELECT member_name, group_name, rank FROM alliance_members
      WHERE alliance_id IN (${marks})${group ? " AND IFNULL(group_name,'') = ?" : ''} ORDER BY member_name`,
    ...(group ? scope.concat(group) : scope));
  const seen = new Set();
  const members = [];
  for (const m of roster) {
    const name = String(m.member_name || '').trim();
    if (!name || seen.has(name)) continue;
    // 分组筛选：应到名单同样按所选分组过滤
    if (groupFilterOn && !inSel(name, m.group_name)) continue;
    seen.add(name);
    const s = by.get(name) || { main: 0, demolish: 0, wins: 0, kills: 0, lastTime: '', records: [] };
    members.push({
      name, group: m.group_name || '未分组', rank: m.rank || '成员',
      main: s.main, demolish: s.demolish, total: s.main + s.demolish,
      wins: s.wins, kills: s.kills, lastTime: s.lastTime,
      present: (s.main + s.demolish) > 0
    });
  }
  members.sort((a, b) => b.main - a.main || b.demolish - a.demolish || a.name.localeCompare(b.name, 'zh'));

  if (visSelfOnly(id, 'battle')) {
    const me = selfName(req.user);
    for (let i = members.length - 1; i >= 0; i--) if (members[i].name !== me) members.splice(i, 1);
  }

  const outsiders = [...by.values()]
    .filter(s => !seen.has(s.name))
    .map(s => ({ name: s.name, main: s.main, demolish: s.demolish, total: s.main + s.demolish, wins: s.wins, kills: s.kills }))
    .sort((a, b) => b.total - a.total);

  const present = members.filter(m => m.present).length;
  // 汇总按「所有出手玩家」算，名册为空（还没导入成员）时也能看出主力和拆迁分别有多少
  const all = [...by.values()];
  const sumMain = all.reduce((a, x) => a + x.main, 0);
  const sumDemolish = all.reduce((a, x) => a + x.demolish, 0);
  res.json({
    place, coord, from, to, group,
    hint: '统计口径：与「城池守军」交战计主力，与「守城精兵」交战计拆迁；玩家之间的交战不会计入本表。',
    summary: {
      roster: members.length,
      present,
      absent: members.length - present,
      attackers: all.length,
      main: sumMain,
      demolish: sumDemolish,
      reports: rows.length
    },
    targets: [...targets.values()].map(t => ({ place: t.place, reports: t.reports, attackers: t.attackers.size }))
      .sort((a, b) => b.reports - a.reports).slice(0, 12),
    members,
    outsiders
  });
}));


/* ============================== 可见权限 ============================== */
const VIS_KEYS = ['battle', 'member', 'road', 'forum', 'feedback', 'sandbox'];
router.get('/alliances/:id/visibility', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!canCommand(req.user, id)) return res.status(403).json({ error: '需要指挥及以上权限' });
  const rows = q.all('SELECT * FROM data_visibility WHERE alliance_id = ?', id);
  const map = {};
  VIS_KEYS.forEach(k => { const r = rows.find(x => x.data_key === k); map[k] = r ? r.level : 'alliance'; });
  res.json(map);
}));

router.put('/alliances/:id/visibility', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const body = req.body || {};
  for (const k of VIS_KEYS) {
    if (!body[k]) continue;
    q.run(`INSERT INTO data_visibility (alliance_id,data_key,level) VALUES (?,?,?)
           ON CONFLICT(alliance_id, data_key) DO UPDATE SET level=excluded.level`, id, k, body[k]);
  }
  res.json({ ok: true });
}));

/* ============================== 下载入口 ==============================
 * 🔴 全站唯一的下载链接数据源 = download_links 表（后台「内容运营 · 下载工具」维护）。
 * 旧版本把链接塞在 announcements 表的 __downloads__ JSON 里，和后台 CRUD 各写各的，
 * 导致「后台填了链接、前台下载页还是下载链接待填写」。现在统一走这张表。
 * key 用来对应前台下载页的三个页签：win-client / win-capture / android。
 */
function normalizeDownloadUrl(url) {
  const u = String(url || '').trim();
  if (!u) return '';
  if (/^(https?:)?\/\//i.test(u) || u.startsWith('/') || u.startsWith('./')) return u;
  // 只填了域名（example.invalid）时补上 https://，否则前台按钮会一直判为「未填链接」
  if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(u)) return 'https://' + u;
  return u;
}

function downloadItems() {
  return DB.listDownloads().map(r => ({
    id: Number(r.id),
    name: r.name,
    url: normalizeDownloadUrl(r.url),
    sort: Number(r.sort) || 0,
    key: r.key || '',
    version: r.version || '',
    updated: r.updated || '',
    desc: r.desc || ''
  }));
}

router.get('/downloads', wrap((req, res) => {
  res.json(downloadItems());
}));

/* ===== 下载页文案 + 定向链接 =====
 * 前台下载页的三块内容（页签名 / 大标题 / 卖点列表）原来写死在前端，
 * 现在存进 site_settings.downloadPage，站长能在后台直接改；
 * 三端各自的下载链接仍然落在 download_links 表，按 key 定向。
 */
const DOWNLOAD_PAGE_KEY = 'downloadPage';
const DOWNLOAD_SLOTS = ['win-client', 'win-capture', 'win-query', 'android', 'android-query'];

function downloadPageCopy() {
  const row = q.get('SELECT value FROM site_settings WHERE key = ?', DOWNLOAD_PAGE_KEY);
  let v = null;
  try { v = row && row.value ? JSON.parse(row.value) : null; } catch (e) { v = null; }
  if (!v || typeof v !== 'object') v = {};
  if (!v.items || typeof v.items !== 'object') v.items = {};
  return v;
}
exports.downloadPageCopy = downloadPageCopy;

router.get('/download-page', wrap((req, res) => {
  res.json({ copy: downloadPageCopy(), items: downloadItems() });
}));

router.put('/download-page', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const body = req.body || {};
  const copy = body.copy || {};
  const saved = { heroTitle: '', heroSub: '', items: {} };
  saved.heroTitle = String(copy.heroTitle || '').slice(0, 40);
  saved.heroSub = String(copy.heroSub || '').slice(0, 200);
  const srcItems = (copy.items && typeof copy.items === 'object') ? copy.items : {};
  for (const k of DOWNLOAD_SLOTS) {
    const src = srcItems[k];
    if (!src || typeof src !== 'object') continue;
    const points = Array.isArray(src.points)
      ? src.points.map(s => String(s || '').trim()).filter(Boolean).slice(0, 8)
      : [];
    saved.items[k] = {
      tab: String(src.tab || '').slice(0, 20),
      title: String(src.title || '').slice(0, 60),
      tagline: String(src.tagline || '').slice(0, 120),
      points
    };
  }
  q.run(`INSERT INTO site_settings (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    DOWNLOAD_PAGE_KEY, JSON.stringify(saved), now());

  // 三端链接：按 key 定向写入 download_links（没有就补一条，保证前台拿得到）
  // 老数据没有 key（历史上只填了名字），先按名字认领再更新，避免一保存就多出三条重复项
  const guessKey = (name) => {
    const n = String(name || '');
    if (/数据获取|capture/i.test(n)) return 'win-capture';
    if (/安卓|android|手机|mobile/i.test(n)) return 'android';
    if (/windows|win/i.test(n)) return 'win-client';
    return '';
  };
  const rows = Array.isArray(body.items) ? body.items : [];
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const key = String(raw.key || '').trim();
    if (!key) continue;
    const name = String(raw.name || '').trim();
    const url = normalizeDownloadUrl(raw.url);
    const fields = {
      name: name || undefined,
      url: url || undefined,
      key,
      version: raw.version === undefined ? undefined : String(raw.version || '').trim(),
      updated: raw.updated === undefined ? undefined : String(raw.updated || '').trim(),
      desc: raw.desc === undefined ? undefined : String(raw.desc || '').trim()
    };
    let exist = q.get('SELECT * FROM download_links WHERE key = ? ORDER BY id ASC LIMIT 1', key);
    if (!exist) {
      // 认领历史无 key 的条目：名字全等优先，其次按名字关键字
      const all = q.all("SELECT * FROM download_links WHERE IFNULL(key,'') = '' ORDER BY id ASC");
      exist = all.find(r => String(r.name || '').trim() === name)
        || all.find(r => guessKey(r.name) === key)
        || null;
    }
    if (exist) DB.updateDownload(exist.id, fields);
    else if (name || url) DB.addDownload(name || key, url || '', 0, fields);
  }
  res.json({ ok: true, copy: downloadPageCopy(), items: downloadItems() });
}));

router.put('/downloads', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const items = Array.isArray(req.body) ? req.body : (req.body && req.body.items) || [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || '').trim();
    const url = String(raw.url || '').trim();
    if (!name && !url) continue;
    const id = Number(raw.id) || 0;
    const fields = {
      name: name || undefined,
      url: url || undefined,
      sort: raw.sort === undefined ? undefined : Number(raw.sort) || 0,
      key: raw.key === undefined ? undefined : String(raw.key || '').trim(),
      version: raw.version === undefined ? undefined : String(raw.version || '').trim(),
      updated: raw.updated === undefined ? undefined : String(raw.updated || '').trim(),
      desc: raw.desc === undefined ? undefined : String(raw.desc || '').trim()
    };
    if (id && DB.updateDownload(id, fields)) continue;
    // 没有 id 时按 name 合并：保留该条目已有的 key/version，平台端改链接不会把页签信息冲掉
    const exist = q.get('SELECT * FROM download_links WHERE name = ? ORDER BY id ASC LIMIT 1', name);
    if (exist) {
      DB.updateDownload(exist.id, fields);
    } else if (name) {
      DB.addDownload(name, url, fields.sort || 0, fields);
    }
  }
  res.json({ ok: true });
}));

/* ============================== 战场沙盘 ============================== */
/* 战场沙盘与联合指挥一样，是执世级（3 专属 / 5 站长签发）独占功能。 */
const ADVANCED_TIERS = new Set([3, 5]);
function requireAdvancedTier(req, res, next) {
  if (!req.user) return res.status(401).json({ error: '请先登录' });
  const lv = tierOf(req.user) || 0;
  if (!ADVANCED_TIERS.has(lv)) {
    return res.status(403).json({
      error: '战场沙盘为「执世 · 专属」专属功能',
      needTier: 3,
      tier: lv,
      tierLabel: tierLabel(lv),
    });
  }
  next();
}

function ensureSandbox(allianceId, name) {
  let s = q.get('SELECT * FROM sandboxes WHERE alliance_id = ?', allianceId);
  if (!s) {
    q.run('INSERT INTO sandboxes (alliance_id,name,created_at) VALUES (?,?,?)',
      allianceId, name || '默认沙盘', now());
    s = q.get('SELECT * FROM sandboxes WHERE alliance_id = ?', allianceId);
  }
  // 新建的沙盘默认把自己这个同盟挂成「我方（蓝）」。
  // 不挂的话，战报里的同盟一个都对不上，地块永远是 0 格 —— 用户会以为沙盘坏了。
  const cnt = q.get('SELECT COUNT(*) AS n FROM sandbox_allies WHERE sandbox_id = ?', s.id);
  if (!Number((cnt && cnt.n) || 0)) {
    // 站内登记的同盟名（「测试」这种）经常和游戏里的同盟名不一样，
    // 只有它真的出现在战报里才用；否则退而取战报里出现最多的那个同盟名。
    const inReports = (nm) => !!(nm && q.get('SELECT 1 AS x FROM battle_report_other WHERE attack_union_name = ? LIMIT 1', nm));
    let myName = name;
    if (!myName) {
      const row = q.get('SELECT name FROM alliances WHERE id = ?', allianceId);
      myName = row && row.name;
    }
    if (!inReports(myName)) {
      const top = q.get(`SELECT attack_union_name AS n FROM battle_report_other
        WHERE IFNULL(attack_union_name,'') <> '' GROUP BY attack_union_name ORDER BY COUNT(*) DESC LIMIT 1`);
      myName = (top && top.n) || myName;
    }
    if (myName) {
      q.run('INSERT INTO sandbox_allies (sandbox_id,name,side,relation,created_at) VALUES (?,?,?,?,?)',
        s.id, myName, 'blue', '我方', now());
      q.run('UPDATE sandboxes SET last_sync_battle_id = 0 WHERE id = ?', s.id);
    }
  }
  return s;
}

/**
 * 从同盟战报推导沙盘地块（真正的实现在 db.syncSandboxTiles，方便离线自测）。
 * 这里只负责「什么时候算」：有新战报才算，没新数据直接跳过。
 */
function syncSandboxTiles(s) {
  return DB.syncSandboxTiles(s.id);
}

/** 有新战报（或强制）时才重算；返回本次同步的格子数，跳过则 -1。 */
function autoSyncSandbox(s, force) {
  try {
    if (!force) {
      const top = q.get('SELECT MAX(id) AS m FROM battle_report_other');
      const topId = Number((top && top.m) || 0);
      if (!topId || Number(s.last_sync_battle_id || 0) >= topId) return -1;
    }
    return syncSandboxTiles(s);
  } catch (e) {
    console.warn('[sandbox] 自动同步失败:', (e && e.message) || e);
    return -1;
  }
}

/* ===================== 战场沙盘：胜败推送开关 + 指挥标记 =====================
   胜败推送：每个同盟一个开关（site_settings 按 aid 分键存）。开着以后，数据端每上报一条
   新战报，服务端就按坐标广播一次「这一格我方赢了 / 输了」，沙盘页面在该坐标闪绿(胜)/红(负)。 */
function winPushKey(aid) { return 'sandbox_win_push_' + Number(aid || 0); }
function getWinPush(aid) { return getSetting(winPushKey(aid), 0) ? 1 : 0; }
function setWinPush(aid, on) { setSetting(winPushKey(aid), on ? 1 : 0); return on ? 1 : 0; }

router.post('/sandbox/win-push', requireAuth, requireAdvancedTier, wrap((req, res) => {
  const aid = Number(req.body.allianceId || req.user.alliance_id);
  if (!aid) return res.status(400).json({ error: '请先加入同盟' });
  if (!visAllows(req.user, aid, 'sandbox')) return res.status(403).json({ error: '无权修改该同盟沙盘' });
  if (!canCommand(req.user, aid)) return res.status(403).json({ error: '只有同盟指挥可以开关胜败推送' });
  const on = (req.body || {}).enabled ? 1 : 0;
  setWinPush(aid, on);
  res.json({ ok: true, winPush: on });
}));

/* ---- 沙盘「归属层」：多数据源合并，逐字段取最高优先级 ----
 * 优先级：战报(cmd 92/10，实时) > 地图帧 262 > 地图帧 261 > 城池表 135 > 要塞表 4155
 *   · 战报是实时数据：占领战报（result IN 2/3/18）直接说明「这一格此刻归哪个盟、谁占的」，
 *     所以同盟归属和占格人都以它为准，地图帧只在没有战报时兜底（用户 2026-11-22 纠正：
 *     战报能反映土地最新归属，不能只当「占格人」用）。
 *   · 同一格多场战报按时间升序覆盖，最后留下的就是最新一场。
 *   · 城池/关隘/要塞提供名字、等级、太守/主人；城池名优先于要塞名（「武都」优于「武都要塞3」）。
 *   · 表可能还没建（后端没重启过），所有查询 try 兜底成空层，绝不影响沙盘主体。 */
function sandboxOwnerLayer(aid, s) {
  const layer = { ourUnion: '', cells: [], places: [], counts: { report: 0, map: 0, city: 0, fort: 0 } };
  try { layer.ourUnion = DB.allianceUnionName(aid) || ''; } catch (e) { /* ignore */ }
  const minX = Math.round(Number(s.min_x) || 1), minY = Math.round(Number(s.min_y) || 1);
  const maxX = Math.round(Number(s.max_x) || 1501), maxY = Math.round(Number(s.max_y) || 1501);
  const byWid = new Map();
  try {
    const rows = q.all(`SELECT wid, x, y, ally_no, ally_name, owner_id, owner_name, cell_status, updated_at
                          FROM map_cell
                         WHERE alliance_id = ? AND x BETWEEN ? AND ? AND y BETWEEN ? AND ?`,
      [aid, minX, maxX, minY, maxY]);
    for (const r of rows) {
      byWid.set(Number(r.wid), {
        wid: Number(r.wid), x: r.x, y: r.y,
        allyNo: r.ally_no, allyName: r.ally_name || '',
        holder: r.owner_name || '', holderId: r.owner_id,
        cellStatus: r.cell_status, src: 'map', srcAt: r.updated_at
      });
    }
    layer.counts.map = rows.length;
  } catch (e) { /* 表还没建 */ }
  // 战报层（实时，最高优先级）：口径与 db.syncSandboxTiles 一致 ——
  // 占领战报 result IN (2,3,18) 且带坐标，攻方同盟即这一格的新主人。
  // 升序遍历，后打的覆盖先打的，每格留下最新那场。
  try {
    const reports = DB.allA(aid, `SELECT x_coord, y_coord, attack_name, attack_union_name, battle_id, time_str
        FROM battle_report_other
        WHERE result IN (2,3,18) AND x_coord BETWEEN ? AND ? AND y_coord BETWEEN ? AND ?
        ORDER BY IFNULL(time_str,'') ASC, id ASC`, [minX, maxX, minY, maxY]);
    for (const r of reports) {
      const x = Number(r.x_coord), y = Number(r.y_coord);
      if (!isFinite(x) || !isFinite(y)) continue;
      const wid = x * 10000 + y;
      const c = byWid.get(wid) || {
        wid, x, y, allyNo: null, allyName: '', holder: '', holderId: null, cellStatus: null
      };
      c.allyName = r.attack_union_name || c.allyName || '';
      c.holder = r.attack_name || c.holder || '';
      c.src = 'report';
      c.battleId = r.battle_id || '';
      c.srcAt = r.time_str || '';
      byWid.set(wid, c);
    }
  } catch (e) { /* 同盟库还没建 / 老库没有坐标列 */ }
  byWid.forEach(c => { if (c.src === 'report') layer.counts.report++; });
  // 编号 -> 盟名：地图帧里两个字段都有，城池表只有编号
  const noToName = {};
  byWid.forEach(c => {
    if (c.allyNo != null && c.allyName) noToName[Number(c.allyNo)] = c.allyName;
  });
  // 【2026-12-03】盟名归一化比较：装饰符/前后缀不同也算同一家（以前整片沙盘会标红）
  const sideOf = name => (!name ? 'none' : (layer.ourUnion && unionNameU.same(name, layer.ourUnion) ? 'ours' : 'enemy'));
  const cellOut = [];
  byWid.forEach(c => {
    if (cellOut.length >= 25000) return;
    cellOut.push({
      wid: c.wid, x: c.x, y: c.y,
      allyNo: c.allyNo, allyName: c.allyName,
      holder: c.holder, cellStatus: c.cellStatus,
      src: c.src, battleId: c.battleId || '', srcAt: c.srcAt || '',
      side: sideOf(c.allyName)
    });
  });
  layer.cells = cellOut;

  // 城池 / 关隘 / 要塞：一个 wid 只留一条，城池优先
  const placeByWid = new Map();
  try {
    const rows = q.all(`SELECT wid, source, x, y, name, kind, state_id, level,
                               holder_id, holder_name, ally_no, hp, hp_max, updated_at
                          FROM map_place
                         WHERE alliance_id = ? AND x BETWEEN ? AND ? AND y BETWEEN ? AND ?
                         ORDER BY wid, source`, [aid, minX, maxX, minY, maxY]);
    for (const r of rows) {
      const wid = Number(r.wid);
      const cur = placeByWid.get(wid);
      const item = {
        wid, x: r.x, y: r.y, source: r.source, name: r.name || '',
        kind: r.kind, level: r.level, stateId: r.state_id,
        holder: r.holder_name || '', holderId: r.holder_id,
        allyNo: r.ally_no, hp: r.hp, hpMax: r.hp_max, srcAt: r.updated_at
      };
      if (cur && r.source !== 'city') { layer.counts.fort++; continue; }
      placeByWid.set(wid, item);
      if (r.source === 'city') layer.counts.city++; else layer.counts.fort++;
    }
  } catch (e) { /* 表还没建 */ }
  layer.places = [...placeByWid.values()].map(p => {
    const allyName = noToName[Number(p.allyNo)] || '';
    const side = p.source === 'fort' ? 'ours'
      : (p.allyNo == null ? 'unknown' : (allyName ? sideOf(allyName) : 'unknown'));
    return { ...p, allyName, side };
  });
  return layer;
}

router.get('/sandbox', requireAuth, requireAdvancedTier, wrap((req, res) => {
  const aid = Number(req.query.allianceId || req.user.alliance_id);
  if (!aid) return res.status(400).json({ error: '请先加入同盟' });
  if (!visAllows(req.user, aid, 'sandbox')) return res.status(403).json({ error: '无权查看该同盟沙盘' });
  let s = ensureSandbox(aid, (allianceOf(req.user) || {}).name);
  // ensureSandbox 可能刚改了水位（新建同盟/新加盟友），重新读一次再判断要不要同步
  s = q.get('SELECT * FROM sandboxes WHERE id = ?', s.id);
  // 打开即同步：沙盘永远跟着同盟战报走，不用等新战报，也不用点按钮
  if (autoSyncSandbox(s) >= 0) s = q.get('SELECT * FROM sandboxes WHERE id = ?', s.id);
  const allies = q.all('SELECT * FROM sandbox_allies WHERE sandbox_id = ? ORDER BY id', s.id);
  // 只展示来自战报的地块，旧的点击标记数据不再返回
  // 前端统一按 camelCase 取（t.ownerName），这里漏转就会一颗地块都画不出来
  const tiles = q.all('SELECT * FROM sandbox_tiles WHERE sandbox_id = ? AND battle_id IS NOT NULL ORDER BY id', s.id)
    .map(t => ({ id: t.id, x: t.x, y: t.y, ownerName: t.owner_name, label: t.label, battleId: t.battle_id, at: t.updated_at }));
  // 联合指挥指令：沙盘上画集火 / 驻守安排 / 预备进攻标记（含每块地的坐标与时间）
  let orders = [];
  try {
    const ors = q.all(`SELECT id, kind, title, coord, x_coord, y_coord, meet_at, meet_at_sec, created_by_name, created_at
                         FROM command_orders WHERE alliance_id = ? ORDER BY id DESC LIMIT 30`, aid);
    orders = ors.map(o => {
      let pts = [];
      try {
        pts = q.all('SELECT seq, coord, x_coord, y_coord, meet_at, meet_at_sec, note FROM command_order_points WHERE order_id = ? ORDER BY seq, id', o.id)
          .map(p => ({
            seq: Number(p.seq) || 0, coord: p.coord || '',
            xCoord: p.x_coord == null ? null : Number(p.x_coord),
            yCoord: p.y_coord == null ? null : Number(p.y_coord),
            meetAt: p.meet_at || '', meetAtSec: p.meet_at_sec || '', note: p.note || '',
          }));
      } catch (e) { pts = []; }
      if (!pts.length && o.x_coord != null && o.y_coord != null) {
        pts = [{
          seq: 1, coord: o.coord || '', xCoord: Number(o.x_coord), yCoord: Number(o.y_coord),
          meetAt: o.meet_at || '', meetAtSec: o.meet_at_sec || '', note: '',
        }];
      }
      return {
        id: o.id, kind: o.kind, title: o.title || '',
        meetAt: o.meet_at || '', meetAtSec: o.meet_at_sec || '',
        createdByName: o.created_by_name || '', createdAt: o.created_at, points: pts,
      };
    });
  } catch (e) { orders = []; }
  res.json({ sandbox: s, allies, tiles, orders,
    // 归属层：战报(最高) + 261/262 地图帧 + 135 城池表 + 4155 要塞表，按 wid 合并好再下发
    // layer=0 时不下发（10 秒轮询只刷地块，归属层 60 秒才重算一次，省 20k 格的 JSON）
    ownerLayer: String(req.query.layer) === '0' ? undefined : sandboxOwnerLayer(aid, s),
    winPush: getWinPush(aid),
    // 数据端屏幕识别出来的出征 / 驻守指令（当日），沙盘直接画
    actions: DB.getPcapActions({ date: localToday(), limit: 300 }) });
}));

router.post('/sandbox/range', requireAuth, requireAdvancedTier, wrap((req, res) => {
  const aid = Number(req.body.allianceId || req.user.alliance_id);
  if (!visAllows(req.user, aid, 'sandbox')) return res.status(403).json({ error: '无权编辑该同盟沙盘' });
  const s = ensureSandbox(aid);
  const pick = (v, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : d; };
  const minX = pick(req.body.minX, 1), minY = pick(req.body.minY, 1);
  const maxX = pick(req.body.maxX, 1501), maxY = pick(req.body.maxY, 1501);
  if (minX < 1 || minY < 1 || maxX > 1501 || maxY > 1501)
    return res.status(400).json({ error: '坐标需在 1–1501 之间' });
  if (maxX - minX < 9 || maxY - minY < 9)
    return res.status(400).json({ error: '范围至少 10×10 格' });
  // 范围变了 → 地块全集要重推，把水位清零让下次读取重算
  q.run('UPDATE sandboxes SET min_x = ?, min_y = ?, max_x = ?, max_y = ?, last_sync_battle_id = 0 WHERE id = ?',
    minX, minY, maxX, maxY, s.id);
  res.json({ ok: true, sandbox: q.get('SELECT * FROM sandboxes WHERE id = ?', s.id) });
}));

router.post('/sandbox/allies', requireAuth, requireAdvancedTier, wrap((req, res) => {
  const aid = Number(req.body.allianceId || req.user.alliance_id);
  if (!visAllows(req.user, aid, 'sandbox')) return res.status(403).json({ error: '无权编辑该同盟沙盘' });
  const s = ensureSandbox(aid);
  const { name, side, relation } = req.body || {};
  if (!name) return res.status(400).json({ error: '请填写同盟名称' });
  if (q.get('SELECT COUNT(*) AS n FROM sandbox_allies WHERE sandbox_id = ?', s.id).n >= 5)
    return res.status(400).json({ error: '最多选择 5 个同盟' });
  q.run('INSERT INTO sandbox_allies (sandbox_id,name,side,relation,created_at) VALUES (?,?,?,?,?)',
    s.id, name, side === 'red' ? 'red' : 'blue', relation || (side === 'red' ? '敌方' : '我方'), now());
  // 多了一个同盟 → 之前「不属于任何沙盘同盟」的战报可能现在能归属了，重推一遍
  q.run('UPDATE sandboxes SET last_sync_battle_id = 0 WHERE id = ?', s.id);
  res.json({ ok: true });
}));

router.delete('/sandbox/allies/:id', requireAuth, requireAdvancedTier, wrap((req, res) => {
  const id = Number(req.params.id);
  const a = q.get('SELECT * FROM sandbox_allies WHERE id = ?', id);
  if (!a) return res.json({ ok: true });
  const s = q.get('SELECT * FROM sandboxes WHERE id = ?', a.sandbox_id);
  if (!canCommand(req.user, s.alliance_id)) return res.status(403).json({ error: '权限不足' });
  q.run('DELETE FROM sandbox_allies WHERE id = ?', id);
  res.json({ ok: true });
}));

router.post('/sandbox/sync', requireAuth, requireAdvancedTier, wrap((req, res) => {
  const aid = Number(req.body.allianceId || req.user.alliance_id);
  if (!visAllows(req.user, aid, 'sandbox')) return res.status(403).json({ error: '无权编辑该同盟沙盘' });
  const s = ensureSandbox(aid);
  // 手动按钮保留（强制重算），但打开页面时已经自动同步过了
  const assigned = syncSandboxTiles(s);
  res.json({ ok: true, assigned, hint: assigned ? '' : '当前范围内没有带坐标的占领战报。坐标由战报的 battle_extra.wid 反解得到（wid = x*10000+y），10-23 之前抓到的老战报多数没有这个字段，所以早期数据无法落图。' });
}));

/* ============================== 队伍查询 / 屏幕识别 ============================== */

// 数据端（游戏侧边浮窗）没有登录态，用已注册的 client_id 走同一套信任模型
function authSite(req) {
  // 【2026-10 加固】只认登录 token（Authorization: Bearer，也接受 ?token=）。
  // 原先还允许「已知 client_id 即免登录」，但 client_id 是数据端首次上报时自动注册的任意字符串
  // （见 db.js recordPcapPacket），等于没有校验：任何人都能先注册一个 id，再读
  // /reports、/teams/detail、/sandbox/frontline、/alliances/:id/exchange。
  // 数据端现在直接复用浏览器/客户端登录后的 token（capture-client/auth_token.py）。
  return !!userFromToken(bearer(req));
}

router.get('/teams', requireAuth, wrap((req, res) => {
  const page = Math.max(0, Number(req.query.page) || 0);
  const size = Math.min(50, Math.max(1, Number(req.query.size) || 12));
  // 分组筛选：'g:游戏分组' / 'w:网页分组ID'
  const sel = parseGroupSel(req.query.groups);
  const aid = selAllianceId(req);
  // 【#77 队伍查询客户端】个人模式：只能看自己的战报。
  // 客户端给未绑同盟的个人会员用；关键词强制锁定为自己的游戏名，且只返回自己那一组。
  // 注意 req.query 在 Express 5 是只读 getter，参数要落到局部变量再往下传。
  const q = req.query || {};
  let keyword = q.keyword;
  let side = q.side;
  let selfNameExact = '';
  const personal = q.personal === '1' || q.personal === 'true';
  if (personal) {
    if (!featureAllowed(tierOf(req.user), 'teamQuery', 'personal')) {
      return res.status(403).json({ error: '当前会员等级不支持个人查询' });
    }
    const me = selfName(req.user);
    if (!me) return res.status(400).json({ error: '账号还没填游戏名，无法使用个人查询' });
    // 战报只按「战报里的角色名」存，不改用模糊查询（否则「张三」会把「张三丰」的战报也带出来）；
    // 也不用侧别筛选（个人库没有主公簿成员快照，判不出我方/敌方）。
    selfNameExact = me;
    keyword = '';
    side = '';
  }
  const webNames = webSelNames(aid, sel);
  res.json(DB.queryPlayerTeams({
    keyword, hero: q.hero,
    skill: q.skill, alliance: q.alliance,
    side, noDemolish: q.noDemolish,
    exchange: q.exchange,
    selfName: selfNameExact,
    selfOnly: !!selfNameExact,
    gameGroups: sel.game,
    webGroups: webNames,
    allianceId: aid,
    minLevel: q.minLevel,
    maxLevel: q.maxLevel,
    page, size
  }));
}));

router.get('/teams/detail', wrap((req, res) => {
  if (!authSite(req)) return res.status(401).json({ error: '需要登录或提供数据端 clientId' });
  const role = String(req.query.role || '').trim();
  if (!role) return res.status(400).json({ error: '请填写玩家名或 ID' });
  // 2026-12-01：列表面板默认不含拆迁队，详情也必须同一口径，否则点进去又冒出来
  const detail = DB.getRoleTeamDetail(role, { noDemolish: req.query.noDemolish });
  if (!detail) return res.status(404).json({ error: '队伍库里还没有这个玩家的记录，先去拉一次同盟战报' });
  // 附加该玩家的交换比（day / week / season）
  detail.exchange = DB.getRoleExchange(role) || { roleName: role, windows: {} };
  res.json(detail);
}));

router.get('/screen/actions', requireAuth, wrap((req, res) => {
  // 【2026-11-28 全端审计】换成 requireAuth：归属路由靠 allianceCtx（登录账号的盟），
  // authSite 不注入上下文 —— sight_enemy 会落空，pcap_action 会读到主库残留。
  res.json({
    actions: DB.getPcapActions({ date: req.query.date, limit: req.query.limit }),
    sightings: DB.getSightEnemies({ date: req.query.date, limit: req.query.limit })
  });
}));

// 战报分析 / 实报比对的平台侧列表（数据获取库直读，不依赖外部 /game 服务）
router.get('/reports', wrap((req, res) => {
  if (!authSite(req)) return res.status(401).json({ error: '需要登录' });
  const page = Math.max(0, Number(req.query.page) || 0);
  const size = Math.min(100, Math.max(1, Number(req.query.size) || 30));
  const sel = parseGroupSel(req.query.groups);
  const aid = selAllianceId(req);
  const webNames = webSelNames(aid, sel);
  const d = DB.getBattleOtherPage(req.query.keyword || '', req.query.result, page, size, {
    ready: req.query.ready === '1',
    gameGroups: sel.game,
    webGroups: webNames,
    allianceId: aid
  });
  d.content = DB.attachExchange(d.content, req.query.ourUnion || '');
  res.json(d);
}));

/* ============================== 战报删除（带审计） ==============================
 * 之前网页端没有删战报的功能，用户只能去后台「清空数据表」把整张表删掉 ——
 * 那会把所有人的战报一起清干净。现在支持按分组 / 按 ID 精确删除。
 */
router.post('/reports/delete', requireAuth, wrap((req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.ids) ? b.ids.map(x => Number(x)).filter(x => Number.isInteger(x) && x > 0) : [];
  const mode = String(b.mode || '');

  let where = '';
  const params = [];

  if (mode === 'ids' && ids.length) {
    const ph = ids.map(() => '?').join(',');
    where = `id IN (${ph})`;
    params.push(...ids);
  } else if (mode === 'group') {
    // 按分组删：分组筛选的口径与战报列表一致（游戏分组 g: / 网页分组 w:）
    // parseGroupSel/selAllianceId 都从 req.query 读，这里把 body 里的筛选条件
    // 映射到 query 上，保证「列表看到什么，删掉的就是什么」
    if (b.groups !== undefined) req.query.groups = b.groups;
    if (b.aid !== undefined) req.query.aid = b.aid;
    if (b.keyword !== undefined) req.query.keyword = b.keyword;
    if (b.result !== undefined) req.query.result = b.result;
    if (b.ready !== undefined) req.query.ready = b.ready;
    const sel = parseGroupSel(req.query.groups);
    const aid = selAllianceId(req);
    const webNames = webSelNames(aid, sel);

    // **安全护栏（关键）**：buildBattleOtherWhere 总会附加「只统计可推演战报」这类
    // 基础条件，所以 where 永远不为空 —— 不能拿它来判断用户有没有给筛选条件，
    // 否则「没填任何条件」会被当成「删全部」，一次误操作就清空整张战报表。
    // 这里单独判断用户到底传了什么。
    const kw = String(b.keyword || '').trim();
    // 注意：这里绝不能把变量命名为 res —— 会把 Express 的响应对象遮蔽掉，
    // 后面 res.status(400) 会抛 "res.status is not a function"
    const resultFilter = String(b.result === undefined || b.result === null ? '' : b.result).trim();
    const hasGroup = !!(sel.game.length || sel.web.length);
    const hasFilter = !!(kw || resultFilter !== '' || hasGroup);
    if (!hasFilter) {
      return res.status(400).json({
        error: '没有指定任何筛选条件，拒绝执行全表删除。'
          + '如确需清空全部战报，请到后台管理 → 危险操作 → 清空数据表。'
      });
    }

    const built = DB.buildBattleOtherWhere(kw, resultFilter, {
      ready: b.ready === '1' || b.ready === true,
      gameGroups: sel.game,
      webGroups: webNames,
      allianceId: aid
    });
    where = built.where.replace(/^WHERE\s+/i, '');
    params.push(...built.params);
    if (!where) return res.status(400).json({ error: '分组筛选条件为空，拒绝执行全表删除' });
  } else {
    return res.status(400).json({ error: '请指定删除方式：按 ID 或按分组' });
  }

  const before = Number((q.get(`SELECT COUNT(*) AS c FROM battle_report_other WHERE ${where}`, params) || {}).c || 0);
  if (!before) return res.json({ ok: true, deleted: 0, message: '没有符合条件的战报' });

  // 数量护栏：一次删太多多半是筛选条件写错了，让调用方显式确认
  const LIMIT = 2000;
  if (before > LIMIT && b.confirmAll !== true) {
    return res.status(400).json({
      error: `本次将删除 ${before} 条战报，超过单次上限 ${LIMIT} 条。`
        + '确认无误请传 confirmAll=true。',
      needConfirm: true, count: before, limit: LIMIT
    });
  }

  // 删之前先算清楚删的是哪些，免得审计里只有个数没有内容
  const sample = q.all(`SELECT id, attack_name, defend_name, time_str FROM battle_report_other WHERE ${where} LIMIT 20`, params);

  q.run(`DELETE FROM battle_report_other WHERE ${where}`, params);

  const detail = ids.length
    ? `按 ID 删除 ${ids.length} 条战报（共命中 ${before} 行）`
    : `按分组删除 ${before} 条战报`;
  const names = sample.slice(0, 5).map(r =>
    `${r.attack_name || '?'} vs ${r.defend_name || '?'} @${r.time_str || '?'}`).join('；');
  audit(req, 'battle_delete', {
    targetType: 'battle_report',
    targetId: ids.length ? ids.join(',') : (b.groupLabel || '按分组'),
    targetName: b.groupLabel || '战报',
    detail: detail + (names ? '；样例：' + names + (sample.length >= 20 ? ' …' : '') : ''),
    allianceId: selAllianceId(req)
  });

  res.json({ ok: true, deleted: before, sample });
}));

// 同盟交换比（全盟总体 / 胜率 / 兵力，仅统计玩家对战）
router.get('/alliances/:id/exchange', wrap((req, res) => {
  if (!authSite(req)) return res.status(401).json({ error: '需要登录' });
  const d = DB.getAllianceExchange(req.params.id);
  if (!d) return res.status(404).json({ error: '同盟不存在或无同盟名' });
  res.json(d);
}));

// 沙盘战线汇报（今日我方在该区域打掉 / 丢失的土地）
router.get('/sandbox/frontline', wrap((req, res) => {
  if (!authSite(req)) return res.status(401).json({ error: '需要登录' });
  const aid = Number(req.query.allianceId) || 0;
  if (!aid) return res.status(400).json({ error: '缺少 allianceId' });
  const range = (req.query.minX != null) ? {
    minX: Number(req.query.minX), maxX: Number(req.query.maxX),
    minY: Number(req.query.minY), maxY: Number(req.query.maxY)
  } : null;
  res.json(DB.getFrontline(aid, req.query.date || '', range));
}));

/* ============================== 监视器 ============================== */

let heroNameCache = null;
function getHeroNames() {
  if (heroNameCache) return heroNameCache;
  try {
    const file = path.join(__dirname, '..', 'web', 'simulator', 'js', 'data.js');
    const raw = fs.readFileSync(file, 'utf8');
    const data = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    heroNameCache = [...new Set((data.heroes || [])
      .map(h => String(h && h.name || '').trim())
      .filter(Boolean))];
  } catch (e) {
    heroNameCache = [];
  }
  return heroNameCache;
}

router.get('/hero-names', wrap((req, res) => {
  res.json({ names: getHeroNames() });
}));

router.get('/monitor', requireAuth, wrap((req, res) => {
  res.json({
    state: DB.getMonitorState(req.user.id),
    teams: DB.getTeamStatuses(20),
    builds: DB.getBuildStatuses(20),
    serverTime: new Date().toISOString()
  });
}));

router.put('/monitor', requireAuth, wrap((req, res) => {
  const state = req.body && req.body.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return res.status(400).json({ error: '缺少 state' });
  }
  DB.saveMonitorState(req.user.id, state);
  res.json({ ok: true, savedAt: new Date().toISOString() });
}));

/* ============================== 网页自定义分组 API ============================== */
router.get('/alliances/:id/web-groups', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟分组' });
  res.json(webGroupRows(id));
}));

router.post('/alliances/:id/web-groups', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const name = String((req.body || {}).name || '').trim();
  if (!name) return res.status(400).json({ error: '请填写分组名称' });
  const color = String((req.body || {}).color || '#3b82f6');
  const note = String((req.body || {}).note || '').trim();
  const exist = q.get('SELECT id FROM web_groups WHERE alliance_id = ? AND name = ?', id, name);
  if (exist) return res.status(400).json({ error: '该分组已存在' });
  const maxSort = q.get('SELECT MAX(sort_order) AS s FROM web_groups WHERE alliance_id = ?', id);
  q.run('INSERT INTO web_groups (alliance_id, name, color, note, sort_order, created_by, created_at) VALUES (?,?,?,?,?,?,?)',
    id, name, color, note, (Number(maxSort && maxSort.s) || 0) + 1, req.user.id, now());
  res.json({ ok: true, groups: webGroupRows(id) });
}));

router.put('/alliances/:id/web-groups/:gid', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const gid = Number(req.params.gid);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const g = q.get('SELECT * FROM web_groups WHERE id = ? AND alliance_id = ?', gid, id);
  if (!g) return res.status(404).json({ error: '分组不存在' });
  const b = req.body || {};
  const name = b.name !== undefined ? String(b.name).trim() : g.name;
  if (!name) return res.status(400).json({ error: '请填写分组名称' });
  const dup = q.get('SELECT id FROM web_groups WHERE alliance_id = ? AND name = ? AND id <> ?', id, name, gid);
  if (dup) return res.status(400).json({ error: '该分组名称已存在' });
  q.run('UPDATE web_groups SET name = ?, color = ?, note = ? WHERE id = ?',
    name,
    b.color !== undefined ? String(b.color) : (g.color || '#3b82f6'),
    b.note !== undefined ? String(b.note) : (g.note || ''),
    gid);
  const diff = [];
  if (name !== g.name) diff.push(`名称 ${g.name} → ${name}`);
  if (b.note !== undefined && String(b.note) !== (g.note || '')) diff.push('备注已修改');
  if (b.color !== undefined && String(b.color) !== (g.color || '')) diff.push('颜色已修改');
  if (diff.length) {
    audit(req, 'group_update', {
      targetType: 'web_group', targetId: gid, targetName: name,
      detail: diff.join('；'), allianceId: id
    });
  }
  res.json({ ok: true, groups: webGroupRows(id) });
}));

router.delete('/alliances/:id/web-groups/:gid', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const gid = Number(req.params.gid);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const g = q.get('SELECT * FROM web_groups WHERE id = ? AND alliance_id = ?', gid, id);
  const memberCount = Number((q.get('SELECT COUNT(*) AS c FROM web_group_members WHERE group_id = ? AND alliance_id = ?', gid, id) || {}).c || 0);
  q.run('DELETE FROM web_group_members WHERE group_id = ? AND alliance_id = ?', gid, id);
  q.run('DELETE FROM web_groups WHERE id = ? AND alliance_id = ?', gid, id);
  audit(req, 'group_delete', {
    targetType: 'web_group', targetId: gid, targetName: g ? g.name : ('分组#' + gid),
    detail: `删除分组，同时移除 ${memberCount} 名成员`, allianceId: id
  });
  res.json({ ok: true, groups: webGroupRows(id) });
}));

/** 设置某个网页分组的成员名单（整组覆盖） */
router.put('/alliances/:id/web-groups/:gid/members', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const gid = Number(req.params.gid);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const g = q.get('SELECT * FROM web_groups WHERE id = ? AND alliance_id = ?', gid, id);
  if (!g) return res.status(404).json({ error: '分组不存在' });
  const raw = (req.body || {}).members;
  const list = Array.isArray(raw) ? raw : parseList(raw);
  const names = [...new Set(list.map(n => String(n || '').trim()).filter(Boolean))];
  const before = q.all('SELECT member_name FROM web_group_members WHERE group_id = ? AND alliance_id = ?', gid, id)
    .map(r => r.member_name);
  q.run('DELETE FROM web_group_members WHERE group_id = ? AND alliance_id = ?', gid, id);
  for (const n of names) {
    q.run('INSERT OR IGNORE INTO web_group_members (group_id, alliance_id, member_name, created_at) VALUES (?,?,?,?)',
      gid, id, n, now());
  }
  const added = names.filter(n => !before.includes(n));
  const removed = before.filter(n => !names.includes(n));
  if (added.length || removed.length) {
    const parts = [];
    if (added.length) parts.push('加入 ' + added.join('、'));
    if (removed.length) parts.push('移出 ' + removed.join('、'));
    audit(req, 'group_members', {
      targetType: 'web_group', targetId: gid, targetName: g.name,
      detail: parts.join('；'), allianceId: id
    });
  }
  res.json({ ok: true, groups: webGroupRows(id) });
}));

/** 全站统一的分组下拉数据源：游戏分组 + 网页自定义分组 */
router.get('/alliances/:id/group-options', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isMember(req.user, id) && req.user.platform_role !== '站长') {
    return res.status(403).json({ error: '无权查看该同盟分组' });
  }
  res.json(groupOptions(id));
}));

/* ============================== 侧栏栏目：开荒进度 / 分组武勋 / 上榜名单 ==============================
 * 这三个栏目原先直接读 /game/* 的数据获取库，没有登录态、也没有分组筛选。
 * 这里补一个带登录态 + 分组筛选的版本：游戏分组按团名匹配，网页分组按成员名匹配。
 */
router.get('/alliances/:id/sidebar-stats', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isMember(req.user, id) && req.user.platform_role !== '站长') {
    return res.status(403).json({ error: '无权查看该同盟数据' });
  }
  const sel = parseGroupSel(req.query.groups);
  const webNames = webSelNames(id, sel);
  const gidx = DB.memberGroupIndex(id);
  const inSel = (name, group) => {
    const n = String(name || '').trim();
    if (sel.game.length && !sel.game.includes(String(group || ''))) return false;
    if (webNames.length && !webNames.some(w => (gidx.web.get(n) || []).includes(w))) return false;
    return true;
  };
  const kind = String(req.query.kind || '').trim();

  if (kind === 'kai') {
    // 成员开荒进度：与 /game/teamUser/kai 同口径（最近 4 个快照的势力差值）
    const rows = DB.getTeamUserKai().filter(r => inSel(r.name, r.group));
    return res.json({ rows });
  }
  if (kind === 'groupWu') {
    // 各分组武勋排名：按团名聚合
    const dates = DB.getTeamUserDates();
    const date = String(req.query.date || (dates[0] && dates[0].data) || '').trim();
    if (!date) return res.json({ date, rows: [] });
    const users = DB.getTeamUsersByDate(date).filter(u => inSel(u.name, u.group));
    const agg = new Map();
    for (const u of users) {
      const g = String(u.group || '未分组');
      if (!agg.has(g)) agg.set(g, { groupName: g, totalWu: 0, cnt: 0 });
      const a = agg.get(g);
      a.totalWu += Number(u.wu) || 0;
      a.cnt++;
    }
    const rows = [...agg.values()].map(a => ({
      groupName: a.groupName,
      totalWu: a.totalWu,
      aveTotalWu: a.cnt ? Math.round((a.totalWu / a.cnt) * 100) / 100 : 0,
      memberCount: a.cnt
    })).sort((x, y) => y.totalWu - x.totalWu);
    return res.json({ date, rows });
  }
  if (kind === 'develop') {
    // 开荒本盟上榜名单：24 小时战力榜（与 /game/24hLeaderboard 同源）
    const rows = DB.getLeaderboard('all').filter(r => inSel(r.name, r.group));
    return res.json({ rows });
  }
  res.status(400).json({ error: '未知栏目类型' });
}));

/* ============================== 操作审计 API ============================== */
/** 审计日志查询。站长看全部；同盟管理只给首领权限。 */
router.get('/audit-log', requireAuth, wrap((req, res) => {
  const isAdmin = req.user.platform_role === '站长';
  const opts = {
    action: req.query.action || '',
    userId: req.query.userId || '',
    targetType: req.query.targetType || '',
    keyword: req.query.keyword || '',
    from: req.query.from || '',
    to: req.query.to || '',
    page: req.query.page || 0,
    size: req.query.size || 50
  };
  // 非站长只能看自己的操作记录
  if (!isAdmin) opts.userId = req.user.id;
  res.json(queryAudit(opts));
}));

/** 审计动作清单（筛选下拉） */
router.get('/audit-actions', requireAuth, wrap((req, res) => {
  res.json(auditActions());
}));

/* ============================== 站内通知 API ============================== */router.get('/notifications', requireAuth, wrap((req, res) => {
  const rows = q.all('SELECT * FROM user_notifications WHERE user_id = ? ORDER BY id DESC LIMIT 50', req.user.id);
  res.json(rows.map(r => ({
    id: r.id, kind: r.kind, title: r.title, body: r.body,
    payload: r.payload ? (() => { try { return JSON.parse(r.payload); } catch (e) { return null; } })() : null,
    readAt: r.read_at, createdAt: r.created_at
  })));
}));

router.post('/notifications/read', requireAuth, wrap((req, res) => {
  const ids = (req.body || {}).ids;
  if (Array.isArray(ids) && ids.length) {
    const marks = ids.map(() => '?').join(',');
    q.run(`UPDATE user_notifications SET read_at = ? WHERE user_id = ? AND id IN (${marks})`, now(), req.user.id, ...ids);
  } else {
    q.run('UPDATE user_notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now(), req.user.id);
  }
  res.json({ ok: true });
}));

/* ============================== 头像 API ============================== */
router.post('/auth/avatar', requireAuth, wrap((req, res) => {
  const dataUrl = (req.body || {}).avatar;
  if (!dataUrl) return res.status(400).json({ error: '缺少头像数据' });
  const old = req.user.avatar_path;
  const p = saveDataUrl(dataUrl, 'avatar');
  if (!p) return res.status(400).json({ error: '头像格式不支持，请上传 png / jpg / webp 图片' });
  q.run('UPDATE users SET avatar_path = ? WHERE id = ?', p, req.user.id);
  // 旧头像文件顺手清掉，避免 uploads 目录无限膨胀
  if (old && String(old).startsWith('/uploads/')) {
    try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(String(old)))); } catch (e) { /* ignore */ }
  }
  res.json({ ok: true, avatarPath: p });
}));

router.delete('/auth/avatar', requireAuth, wrap((req, res) => {
  const old = req.user.avatar_path;
  q.run('UPDATE users SET avatar_path = NULL WHERE id = ?', req.user.id);
  if (old && String(old).startsWith('/uploads/')) {
    try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(String(old)))); } catch (e) { /* ignore */ }
  }
  res.json({ ok: true });
}));

/* ============================== 攻城/土地战报 · 每日统计 ============================== */
/** 成员当天进攻次数 / 战报数量 / 拆迁数（打到守城精兵记拆迁） */
router.get('/alliances/:id/siege-daily', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'battle')) return res.status(403).json({ error: '无权查看该同盟攻城数据' });
  const date = String(req.query.date || localToday()).slice(0, 10);
  const coord = String(req.query.coord || '').trim();
  const sel = parseGroupSel(req.query.groups);
  const selAid = selAllianceId(req) || id;

  // 战报明细：当天、坐标范围内
  const args = [date + '%'];
  let coordCond = '';
  if (coord) {
    const m = coord.match(/^(-?\d+)\s*,\s*(-?\d+)$/);
    if (m) {
      coordCond = ' AND IFNULL(x_coord,0) = ? AND IFNULL(y_coord,0) = ?';
      args.push(Number(m[1]), Number(m[2]));
    } else {
      const rm = coord.match(/^(-?\d+)\s*,\s*(-?\d+)\s*~\s*(-?\d+)\s*,\s*(-?\d+)$/);
      if (rm) {
        coordCond = ' AND IFNULL(x_coord,0) BETWEEN ? AND ? AND IFNULL(y_coord,0) BETWEEN ? AND ?';
        args.push(Number(rm[1]), Number(rm[3]), Number(rm[2]), Number(rm[4]));
      }
    }
  }
  const rows = q.all(
    `SELECT attack_name, defend_name, result, result_str, time_str, wid_name, x_coord, y_coord,
            is_city, attack_hp, attack_now, defend_hp, defend_now
       FROM battle_report_other
      WHERE IFNULL(time_str,'') LIKE ?${coordCond}
      ORDER BY IFNULL(time_str,'') DESC LIMIT 4000`, ...args);

  const webIdx = webGroupIndex(selAid);
  const memberRows = deriveMemberStats(id);
  const memberInfo = new Map(memberRows.map(m => [m.name, m]));
  const byName = new Map();
  for (const r of rows) {
    const name = String(r.attack_name || '').trim();
    if (!name) continue;
    if (!byName.has(name)) byName.set(name, { name, attacks: 0, reports: 0, demolish: 0, main: 0, cities: [] });
    const s = byName.get(name);
    s.reports++;
    // 进攻次数：同一目标城池的连续进攻按「次数」计，这里按战报条数统计
    s.attacks++;
    const def = String(r.defend_name || '');
    if (/精兵/.test(def)) s.demolish++;
    else if (/守军|城防|要塞/.test(def) || Number(r.is_city) === 1) s.main++;
    const city = String(r.wid_name || '').replace(/\(\s*-?\d+\s*,\s*-?\d+\s*\)\s*$/, '').trim();
    if (city && !s.cities.includes(city)) s.cities.push(city);
  }
  let list = [...byName.values()].map(s => {
    const mi = memberInfo.get(s.name) || {};
    return {
      ...s,
      group: mi.group || '',
      webGroups: webIdx.get(s.name) || [],
      rank: mi.rank || '成员'
    };
  });
  // 分组筛选
  list = list.filter(s => {
    if (!sel.game.length && !sel.web.length) return true;
    if (sel.game.length && !sel.game.includes(String(s.group || ''))) return false;
    if (sel.web.length && !sel.web.some(gid => (webIdx.get(s.name) || []).includes(webGroupName(selAid, gid)))) return false;
    return true;
  });
  list.sort((a, b) => b.attacks - a.attacks || a.name.localeCompare(b.name, 'zh-CN'));

  // 历史存档
  const saved = q.all('SELECT * FROM siege_daily_stats WHERE alliance_id = ? AND stat_date = ? ORDER BY attacks DESC',
    id, date);
  res.json({
    date, coord,
    groups: groupOptions(id),
    rows: list,
    saved: saved.map(r => ({
      memberName: r.member_name, group: r.group_name, attacks: r.attacks,
      reports: r.reports, demolish: r.demolish, main: r.main, coord: r.coord
    }))
  });
}));

function webGroupName(allianceId, gid) {
  const g = q.get('SELECT name FROM web_groups WHERE id = ? AND alliance_id = ?', Number(gid), Number(allianceId));
  return g ? g.name : '';
}

/** 每天一存：把当天统计写入存档表（同一成员同坐标覆盖） */
router.post('/alliances/:id/siege-daily/save', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const b = req.body || {};
  const date = String(b.date || localToday()).slice(0, 10);
  const coord = String(b.coord || '').trim();
  const rows = Array.isArray(b.rows) ? b.rows : [];
  let saved = 0;
  for (const r of rows) {
    const name = String(r.name || r.memberName || '').trim();
    if (!name) continue;
    q.run(`INSERT OR REPLACE INTO siege_daily_stats
      (alliance_id, stat_date, member_name, group_name, attacks, reports, demolish, main, coord, detail, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      id, date, name, String(r.group || ''),
      Number(r.attacks) || 0, Number(r.reports) || 0,
      Number(r.demolish) || 0, Number(r.main) || 0,
      coord, JSON.stringify(r.cities || []), now());
    saved++;
  }
  res.json({ ok: true, saved, date });
}));

/** 删除某天/某坐标的存档分组 */
router.delete('/alliances/:id/siege-daily', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const date = String(req.query.date || '').slice(0, 10);
  const coord = String(req.query.coord || '');
  if (!date) return res.status(400).json({ error: '缺少日期' });
  if (coord) q.run('DELETE FROM siege_daily_stats WHERE alliance_id = ? AND stat_date = ? AND coord = ?', id, date, coord);
  else q.run('DELETE FROM siege_daily_stats WHERE alliance_id = ? AND stat_date = ?', id, date);
  res.json({ ok: true });
}));

/* ============================== 武勋周更新 ============================== */
/** 管理工具里设置的武勋更新时间（每周几 + 时刻） */
const WU_UPDATE_CFG_KEY = 'wuUpdateAt';
function wuUpdateConfig() {
  const cfg = q.get('SELECT value FROM site_settings WHERE key = ?', WU_UPDATE_CFG_KEY);
  let val = { weekday: 0, time: '23:30', enabled: true };
  if (cfg && cfg.value) {
    try { val = Object.assign(val, JSON.parse(cfg.value)); } catch (e) { /* ignore */ }
  }
  return val;
}
/** 执行本周武勋结算：把本周战功写进周账（rolled=1 表示已并入总账）
 *  force=true 时忽略「本周已结算」的判断，重复执行会覆盖同一行（幂等）
 *  skipLogged=true 时若本周已结算过则跳过
 */
function rollWuForAlliance(id, opts) {
  const o = opts || {};
  const wk = weekKeyOf(localToday());
  if (o.skipLogged) {
    const done = q.get('SELECT rolled_at FROM wu_roll_log WHERE alliance_id = ? AND week_key = ?', id, wk);
    if (done) return { skipped: true, weekKey: wk, rolled: 0, snapDate: '', reason: '本周已结算' };
  }
  const snapDate = DB.rosterSnapDate();
  // 【2026-11-27 口径修正】周武勋结算取 team_user.wu（真武勋，与游戏一致）；
  // contribute_week 游戏改版后是「本周贡献」（捐献），不能进武勋周账。
  const rows = snapDate ? q.all('SELECT name, wu FROM team_user WHERE snap_date = ?', snapDate) : [];
  let rolled = 0;
  for (const r of rows) {
    const name = String(r.name || '').trim();
    if (!name) continue;
    const wkWu = Number(r.wu) || 0;
    if (!wkWu) continue;
    q.run(`INSERT INTO wu_weekly_ledger (alliance_id, member_name, week_key, wu, rolled, created_at)
           VALUES (?,?,?,?,1,?)
           ON CONFLICT(alliance_id, member_name, week_key) DO UPDATE SET wu = excluded.wu, rolled = 1`,
      id, name, wk, wkWu, now());
    rolled++;
  }
  q.run(`INSERT INTO wu_roll_log (alliance_id, week_key, member_count, rolled_at) VALUES (?,?,?,?)
         ON CONFLICT(alliance_id, week_key) DO UPDATE SET member_count = excluded.member_count, rolled_at = excluded.rolled_at`,
    id, wk, rolled, now());
  return { skipped: false, weekKey: wk, rolled, snapDate };
}

/** 顶层同盟列表（团不单独结算，武勋按同盟口径归集） */
function topAllianceIds() {
  const rows = q.all('SELECT id FROM alliances WHERE IFNULL(parent_id,0) = 0');
  return rows.map(r => Number(r.id));
}

/** 武勋周结算调度器：到达配置时刻且本周还没结算，就自动把本周战功并入总账 */
let wuTimer = null;
function wuSchedulerTick() {
  jobs.mark('job:wu-roll');
  try {
    const cfg = wuUpdateConfig();
    if (!cfg.enabled) return;
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const wd = d.getDay();              // 0=周日
    if (wd !== Number(cfg.weekday)) return;
    if (hhmm < String(cfg.time || '23:30')) return;
    const wk = weekKeyOf(localToday());
    for (const id of topAllianceIds()) {
      const done = q.get('SELECT rolled_at FROM wu_roll_log WHERE alliance_id = ? AND week_key = ?', id, wk);
      if (done) continue;
      const r = rollWuForAlliance(id, { skipLogged: true });
      console.log(`[wu-roll] 自动结算 同盟${id} ${r.weekKey} 写入 ${r.rolled} 人`);
    }
  } catch (e) {
    console.error('[wu-roll] 调度失败:', e.message);
  }
}
function startWuScheduler() {
  if (wuTimer) return;
  wuTimer = setInterval(wuSchedulerTick, 60000);
  if (wuTimer.unref) wuTimer.unref();
}

router.get('/alliances/:id/wu-update-config', requireAuth, wrap((req, res) => {
  res.json(wuUpdateConfig());
}));
router.put('/alliances/:id/wu-update-config', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const b = req.body || {};
  const cfg = {
    enabled: b.enabled === undefined ? true : !!b.enabled,
    weekday: Math.max(0, Math.min(6, Number(b.weekday) || 0)),
    time: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.time || '')) ? String(b.time) : '23:30'
  };
  q.run(`INSERT INTO site_settings (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    WU_UPDATE_CFG_KEY, JSON.stringify(cfg), now());
  res.json(cfg);
}));

/** 手动执行本周武勋结算（管理员可重复执行，结果幂等） */
router.post('/alliances/:id/wu-roll', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const r = rollWuForAlliance(id, {});
  res.json({ ok: true, weekKey: r.weekKey, rolled: r.rolled, snapDate: r.snapDate });
}));

/** 赛季设置总览：赛季起始日 + 武勋周更新配置 + 结算历史 */
router.get('/alliances/:id/season-settings', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟数据' });
  const logs = q.all('SELECT week_key AS weekKey, member_count AS memberCount, rolled_at AS rolledAt FROM wu_roll_log WHERE alliance_id = ? ORDER BY rolled_at DESC LIMIT 12', id);
  const wk = weekKeyOf(localToday());
  const doneThisWeek = !!q.get('SELECT rolled_at FROM wu_roll_log WHERE alliance_id = ? AND week_key = ?', id, wk);
  res.json({
    seasonStart: seasonStart(),
    weekKey: wk,
    wuConfig: wuUpdateConfig(),
    rolledThisWeek: doneThisWeek,
    logs,
    members: [...seasonWuMap(id).entries()].map(([name, wu]) => ({ name, wu })).sort((a, b) => b.wu - a.wu)
  });
}));

/** 设置赛季起始日（全局赛季口径：翻地 / 武勋 / 交换比都按它切窗口） */
router.put('/alliances/:id/season-start', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!isLeader(req.user, id)) return res.status(403).json({ error: '需要首领权限' });
  const b = req.body || {};
  let v = String(b.seasonStart || '').trim().slice(0, 10);
  if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return res.status(400).json({ error: '赛季起始日格式应为 YYYY-MM-DD' });
  }
  if (v) {
    // 起始日不能晚于今天，否则所有赛季统计都会是空的
    if (v > localToday()) return res.status(400).json({ error: '赛季起始日不能晚于今天' });
  }
  q.run(`INSERT INTO site_settings (key, value, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    'seasonStart', JSON.stringify(v), now());
  res.json({ ok: true, seasonStart: seasonStart() });
}));

/** 赛季武勋 = 周账累计（已结算的周）+ 当前周战功 */
function seasonWuMap(allianceId) {
  const scope = allianceTreeIds(allianceId);
  const marks = scope.map(() => '?').join(',');
  const rows = q.all(`SELECT member_name, SUM(wu) AS wu FROM wu_weekly_ledger
    WHERE alliance_id IN (${marks}) AND rolled = 1 GROUP BY member_name`, ...scope);
  const map = new Map(rows.map(r => [r.member_name, Number(r.wu) || 0]));
  // 【2026-12-03】武勋也按「人数合规的完整快照」取，避免跨服混合快照把别服的人算进来
  const wuSnap = DB.rosterSnapDate();
  const snap = wuSnap ? { d: wuSnap } : null;
  if (snap && snap.d) {
    // 【2026-11-27 口径修正】当前周武勋取 team_user.wu（真武勋）；
    // contribute_week 游戏改版后是「本周贡献」（捐献），不能再混进武勋积分。
    const cur = q.all('SELECT name, wu FROM team_user WHERE snap_date = ?', snap.d);
    for (const r of cur) {
      const name = String(r.name || '').trim();
      if (!name) continue;
      map.set(name, (map.get(name) || 0) + (Number(r.wu) || 0));
    }
  }
  return map;
}
exports.seasonWuMap = seasonWuMap;

router.get('/alliances/:id/season-wu', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  if (!visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟数据' });
  const map = seasonWuMap(id);
  res.json({ seasonStart: seasonStart(), weekKey: weekKeyOf(localToday()), members: [...map.entries()].map(([name, wu]) => ({ name, wu })) });
}));

/* ============================== OCR 集成 ==============================
 * 网页端不再直连 127.0.0.1:8123（跨域 + 部署环境不一致），统一走后端代理。
 * 后端再转发到本地 OCR 服务，前端只要跟同源后端打交道。
 */
const OCR_PORT = Number(process.env.CRM_OCR_PORT) || 8123;
const OCR_URL = 'http://127.0.0.1:' + OCR_PORT + '/api/ocr';
// 【v1.1.0】独立识别服务的图像识别端点：boxes(带颜色) + page 结构化结论 + lines
const VISION_URL = 'http://127.0.0.1:' + OCR_PORT + '/api/vision/analyze';
const VISION_HEALTH_URL = 'http://127.0.0.1:' + OCR_PORT + '/api/vision/health';
let ocrAvailableCache = null;
let ocrAvailableAt = 0;

async function ocrHealth() {
  if (ocrAvailableCache !== null && Date.now() - ocrAvailableAt < 20000) return ocrAvailableCache;
  ocrAvailableAt = Date.now();
  try {
    const ctl = AbortController ? new AbortController() : null;
    const timer = setTimeout(() => { if (ctl) ctl.abort(); }, 2500);
    const res = await fetch(OCR_URL.replace('/api/ocr', '/api/ocr/health'), { signal: ctl ? ctl.signal : undefined });
    clearTimeout(timer);
    if (!res.ok) { ocrAvailableCache = false; return false; }
    const j = await res.json().catch(() => null);
    ocrAvailableCache = !!(j && j.available);
  } catch (e) {
    ocrAvailableCache = false;
  }
  return ocrAvailableCache;
}

/* 调用时自启动：OCR 服务是后台服务，被数据端 / 队伍端 / 网页端调用。
 * 若端口没监听，网页端代理请求时用同一计划任务拉起（与数据端 start_ocr 一致），
 * 拉起后轮询就绪再转发，实现「调用的时候自己启动」。AtLogOn 仍保留为常驻预热，
 * 此处只在确实没起来时兜底拉起（任务 MultipleInstances=IgnoreNew，重复调用无副作用）。 */
let _ocrStarting = null;
async function _ocrRawHealth() {
  try {
    const ctl = AbortController ? new AbortController() : null;
    const timer = setTimeout(() => { if (ctl) ctl.abort(); }, 2500);
    const r = await fetch(OCR_URL.replace('/api/ocr', '/api/ocr/health'), { signal: ctl ? ctl.signal : undefined });
    clearTimeout(timer);
    if (!r.ok) return false;
    const j = await r.json().catch(() => null);
    return !!(j && j.available);
  } catch (e) { return false; }
}
async function ensureOcrService() {
  if (await _ocrRawHealth()) return true;
  if (!_ocrStarting) {
    _ocrStarting = new Promise((resolve) => {
      execFile('powershell.exe',
        ['-NoProfile', '-WindowStyle', 'Hidden', '-NonInteractive', '-Command',
         "Start-ScheduledTask -TaskName 'ALLIANCE OPS-OCR'"],
        { windowsHide: true, timeout: 20000 },
        () => resolve());
    }).finally(() => { _ocrStarting = null; });
  }
  await _ocrStarting;
  const deadline = Date.now() + 70000;
  while (Date.now() < deadline) {
    if (await _ocrRawHealth()) { ocrAvailableCache = true; return true; }
    await new Promise(r => setTimeout(r, 1500));
  }
  return false;
}

/* 玩家胜率 / 队伍胜率：带登录态，支持分组筛选（游戏分组 + 网页自定义分组） */
router.get('/win-rate', requireAuth, wrap((req, res) => {
  const sel = parseGroupSel(req.query.groups);
  const aid = selAllianceId(req);
  const webNames = webSelNames(aid, sel);
  res.json(DB.getWinRateData({
    keyword: req.query.keyword || '',
    minLevel: req.query.minLevel,
    minTroops: req.query.minTroops,
    maxTroops: req.query.maxTroops,
    gameGroups: sel.game,
    webGroups: webNames,
    allianceId: aid
  }));
}));

/* 全服队伍概览：把每个同盟库的战报按「武将组合」聚合，跨同盟排行。
 * 队伍身份只看武将组合；战法差异是同一队伍的配置版本，默认取出现最多的那一版。 */
router.get('/server-teams', requireAuth, wrap((req, res) => {
  res.json(DB.getServerTeamOverview({
    keyword: req.query.keyword || '',
    minBattles: req.query.minBattles,
    minWinRate: req.query.minWinRate,
    sort: req.query.sort || 'battles',
    limit: req.query.limit || 100,
    offset: req.query.offset || 0
  }));
}));

/* 单支队伍的阵容对位：全服范围内用它打过谁、各方胜率，用于「以队打队」 */
router.get('/server-teams/matchup', requireAuth, wrap((req, res) => {
  const key = String(req.query.key || '').trim();
  if (!key) return res.status(400).json({ error: '缺少队伍标识' });
  res.json(DB.getServerTeamMatchup(key, { minBattles: req.query.minBattles }));
}));

/* 战报统计中心：武将 / 战法 胜率（按出场方统计胜负） */
router.get('/analytics/hero-winrate', requireAuth, wrap((req, res) => {
  res.json(DB.getHeroWinRate({
    keyword: req.query.keyword || '',
    minBattles: req.query.minBattles,
    limit: req.query.limit || 200
  }));
}));

/* 战报统计中心：对手画像（以我方同盟视角聚合各敌方同盟） */
router.get('/analytics/opponent-profile', requireAuth, wrap((req, res) => {
  res.json(DB.getOpponentProfile({
    keyword: req.query.keyword || '',
    minBattles: req.query.minBattles
  }));
}));

/* 战报统计中心：撞州 / 克制分析（按 battle_id 聚类） */
router.get('/analytics/clash', requireAuth, wrap((req, res) => {
  res.json(DB.getClashAnalysis({
    minReports: req.query.minReports,
    limit: req.query.limit || 100
  }));
}));

/* 战报统计中心：时段胜率（按小时聚合） */
router.get('/analytics/hourly-winrate', requireAuth, wrap((req, res) => {
  res.json(DB.getHourlyWinRate({}));
}));

/* 成员活跃 & 流失预警：对比最近若干次成员快照 */
router.get('/member-activity', requireAuth, wrap((req, res) => {
  res.json(DB.getMemberActivity({ lookback: req.query.lookback }));
}));

/* 站长总览：跨所有同盟库聚合（仅站长） */
router.get('/site/overview', requireAuth, requireSiteAdmin, wrap((req, res) => {
  res.json(DB.getSiteOverview());
}));

/* 战报检索（撞库 / 历史回溯）：多维过滤 + 分页 */
router.get('/analytics/battle-search', requireAuth, wrap((req, res) => {
  res.json(DB.getBattleSearch({
    union: req.query.union, hero: req.query.hero, player: req.query.player,
    dateFrom: req.query.dateFrom, dateTo: req.query.dateTo,
    onlyPvp: req.query.onlyPvp === '1' || req.query.onlyPvp === 'true',
    winner: req.query.winner, outcome: req.query.outcome,
    sort: req.query.sort, limit: req.query.limit, offset: req.query.offset
  }));
}));

/* 战报导出（脱敏）：默认掩盖玩家名，站长可显式 ?unmask=1 导出原始名 */
router.get('/analytics/battle-export', requireAuth, wrap((req, res) => {
  const admin = !!(req.user && req.user.platform_role === '站长');
  const unmask = admin && req.query.unmask === '1';
  const data = DB.getBattleSearch({
    union: req.query.union, hero: req.query.hero, player: req.query.player,
    dateFrom: req.query.dateFrom, dateTo: req.query.dateTo,
    onlyPvp: req.query.onlyPvp === '1' || req.query.onlyPvp === 'true',
    winner: req.query.winner, outcome: req.query.outcome,
    sort: req.query.sort, limit: req.query.limit || 5000, offset: 0
  });
  const mask = (n) => {
    if (unmask) return n || '';
    const s = String(n || '');
    return s.length <= 1 ? s : (s[0] + '**' + (s.length > 2 ? s.slice(-1) : ''));
  };
  const ocMap = { win: '胜', lose: '负', draw: '平' };
  const cols = ['time', 'outcome', 'attackUnion', 'defendUnion', 'attackName', 'defendName', 'attackHeroes', 'defendHeroes', 'x', 'y', 'wid', 'attackHp', 'attackNow', 'defendHp', 'defendNow', 'isPvp'];
  const head = ['时间', '胜负', '攻方同盟', '守方同盟', '攻方', '守方', '攻方武将', '守方武将', 'X', 'Y', 'wid', '攻方原兵力', '攻方现兵力', '守方原兵力', '守方现兵力', '玩家交战'];
  const escCsv = (v) => { const s = String(v == null ? '' : v).replace(/"/g, '""'); return /[",\n]/.test(s) ? '"' + s + '"' : s; };
  const lines = [head.join(',')];
  for (const r of data.rows) {
    lines.push(cols.map(c => {
      if (c === 'attackName') return escCsv(mask(r.attackName));
      if (c === 'defendName') return escCsv(mask(r.defendName));
      if (c === 'attackHeroes') return escCsv((r.attackHeroes || []).join('/'));
      if (c === 'defendHeroes') return escCsv((r.defendHeroes || []).join('/'));
      if (c === 'outcome') return escCsv(ocMap[r.outcome] || '');
      if (c === 'isPvp') return escCsv(r.isPvp ? '是' : '否');
      return escCsv(r[c]);
    }).join(','));
  }
  const csv = '﻿' + lines.join('\n');
  const ts = new Date().toISOString().slice(0, 10);
  res.json({ filename: 'battle_export_' + ts + '.csv', csv, count: data.rows.length, total: data.total, masked: !unmask });
}));

/* 作战标注 / 协作层：按同盟分库的地图标注（评论 / 指挥 / 分派） */
router.get('/analytics/map-annotations', requireAuth, wrap((req, res) => {
  const aid = DB.currentAid();
  if (!aid) return res.status(400).json({ error: '无法确定所属同盟' });
  res.json({ annotations: DB.listMapAnnotations(aid) });
}));
router.post('/analytics/map-annotations', requireAuth, wrap((req, res) => {
  const aid = DB.currentAid();
  if (!aid) return res.status(400).json({ error: '无法确定所属同盟' });
  const b = req.body || {};
  if (!String(b.text || '').trim()) return res.status(400).json({ error: '标注内容不能为空' });
  const r = DB.addMapAnnotation(aid, b);
  res.json({ ok: true, id: r.id });
}));
router.delete('/analytics/map-annotations/:id', requireAuth, wrap((req, res) => {
  const aid = DB.currentAid();
  if (!aid) return res.status(400).json({ error: '无法确定所属同盟' });
  DB.deleteMapAnnotation(aid, req.params.id);
  res.json({ ok: true });
}));

/* 管理员手动触发一次周报生成（用于验证自动周报逻辑，无需等到配置时点） */
router.post('/admin/weekly/generate-now', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const weekly = require('./weekly');
  const b = req.body || {};
  const aid = b.allianceId ? Number(b.allianceId) : null;
  if (!aid) return res.status(400).json({ error: '缺少 allianceId' });
  let r = null;
  DB.allianceCtx.run({ aid }, () => { r = weekly.generateAndStore(aid, b.weekKey); });
  if (!r || r.error) return res.status(400).json({ error: (r && r.error) || '生成失败' });
  res.json({ ok: true, id: r.id, replaced: !!r.replaced, weekKey: r.data.weekKey });
}));

/* OCR 服务状态（后端代理，前端不直连 8123）
 * authenticated 反映当前登录态是否可用：识别接口要鉴权，
 * 前端据此判断「代理通道真的能用」，避免健康检查说可用、实际识别却 401。 */
router.get('/ocr/health', wrap(async (req, res) => {
  const available = await ocrHealth();
  let authenticated = false;
  try { authenticated = !!userFromToken(bearer(req)); } catch (e) { authenticated = false; }
  res.json({ ok: true, available, authenticated, engine: 'rapidocr', url: OCR_URL, highPrecision: true });
}));

/** 代理 OCR 识别：body = { image: 'data:image/png;base64,...' } */
router.post('/ocr/recognize', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const dataUrl = String(b.image || '');
  const m = dataUrl.match(/^data:image\/(\w+);base64,(.+)$/);
  if (!m) return res.status(400).json({ error: '图片格式不支持，请上传 png / jpg / webp' });
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return res.status(400).json({ error: '图片内容为空' });
  if (buf.length > 25 * 1024 * 1024) return res.status(413).json({ error: '图片过大，请压缩到 25MB 以内' });
  if (!(await ensureOcrService())) {
    return res.status(503).json({ error: '本地识别服务未能启动（127.0.0.1:' + OCR_PORT + '）。请确认已安装 ALLIANCE OPS 识别服务，或在数据端点「一键安装识别服务」。' });
  }
  try {
    const ctl = AbortController ? new AbortController() : null;
    // 高精度双路在复杂截图上可能超过 60s，与数据端/队伍查询端保持同一量级
    const timer = setTimeout(() => { if (ctl) ctl.abort(); }, 180000);
    const r = await fetch(OCR_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'image/' + (m[1] === 'jpeg' ? 'jpeg' : m[1]) },
      body: buf,
      signal: ctl ? ctl.signal : undefined
    });
    clearTimeout(timer);
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.ok) {
      return res.status(r.status || 502).json({ error: (data && data.error) || ('识别服务返回 HTTP ' + r.status) });
    }
    ocrAvailableCache = true;
    res.json({ ok: true, boxes: data.boxes || [], width: data.width || 0, height: data.height || 0, elapsed: data.elapsed || 0 });
  } catch (e) {
    ocrAvailableCache = false;
    res.status(503).json({ error: '无法连接本地识别服务（127.0.0.1:' + OCR_PORT + '），请确认已安装并启动 ALLIANCE OPS 识别服务（可在数据端点「一键安装识别服务」）' });
  }
}));

/* 【v1.1.0】图像识别能力探测：网页/模拟器不直连 8123，避免 HTTPS 生产环境的跨域与混合内容问题 */
router.get('/ocr/vision/health', wrap(async (req, res) => {
  try {
    const ctl = AbortController ? new AbortController() : null;
    const timer = setTimeout(() => { if (ctl) ctl.abort(); }, 5000);
    const r = await fetch(VISION_HEALTH_URL, { signal: ctl ? ctl.signal : undefined });
    clearTimeout(timer);
    const data = await r.json().catch(() => null);
    if (!r.ok || !data) return res.json({ ok: false, capabilities: [], templates: {} });
    return res.json(data);
  } catch (e) {
    return res.json({ ok: false, capabilities: [], templates: {} });
  }
}));

/* 【v1.1.0】图像识别代理：body = { image: 'data:image/png;base64,...' }
 * 返回 { ok, boxes, page, lines, capabilities, width, height, elapsed }，
 * page 与数据端「屏幕识别」同形状，供四端复用同一份结构化结论。 */
router.post('/ocr/analyze', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const m = String(b.image || '').match(/^data:image\/(\w+);base64,(.+)$/);
  if (!m) return res.status(400).json({ error: '图片格式不支持，请上传 png / jpg / webp' });
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) return res.status(400).json({ error: '图片内容为空' });
  if (buf.length > 25 * 1024 * 1024) return res.status(413).json({ error: '图片过大，请压缩到 25MB 以内' });
  if (!(await ensureOcrService())) {
    return res.status(503).json({ error: '本地识别服务未能启动（127.0.0.1:' + OCR_PORT + '）。请确认已安装 ALLIANCE OPS 识别服务，或在数据端点「一键安装识别服务」。' });
  }
  try {
    const ctl = AbortController ? new AbortController() : null;
    const timer = setTimeout(() => { if (ctl) ctl.abort(); }, 240000);
    const r = await fetch(VISION_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'image/' + (m[1] === 'jpeg' ? 'jpeg' : m[1]) },
      body: buf,
      signal: ctl ? ctl.signal : undefined
    });
    clearTimeout(timer);
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || !data.ok) {
      return res.status(r.status || 502).json({ error: (data && data.error) || ('图像识别服务返回 HTTP ' + r.status) });
    }
    ocrAvailableCache = true;
    res.json({
      ok: true, boxes: data.boxes || [], page: data.page || null, lines: data.lines || [],
      capabilities: data.capabilities || [], width: data.width || 0, height: data.height || 0,
      quality: data.quality || '', elapsed: data.elapsed || 0
    });
  } catch (e) {
    res.status(503).json({ error: '无法连接本地识别服务（127.0.0.1:' + OCR_PORT + '），请安装/升级到 v1.1.0 及以上版本' });
  }
}));

/* ============================== 导出 ============================== */
exports.router = router;
exports.init = init;
exports.setBroadcast = setBroadcast;
exports.requireAuth = requireAuth;
exports.userFromUpgrade = userFromUpgrade;
/** 支付方式由 pay.js 注册（避免 features ↔ pay 循环依赖）：手动收款 / 聚合支付 / 测试 */
let payModeResolver = null;
function setPayModeResolver(fn) { try { payModeResolver = fn; } catch (e) { /* ignore */ } }
function currentPayMode() {
  try { if (payModeResolver) return payModeResolver(); } catch (e) { /* ignore */ }
  return 'manual';
}

/* ===================== 功能权限矩阵（站长可配置）===================== */
router.get('/admin/feature-permissions', requireAuth, requireSiteAdmin, wrap((req, res) => {
  res.json({ tree: FEATURE_TREE, tiers: SITE_TIERS, perms: loadFeaturePerms() });
}));
router.put('/admin/feature-permissions', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const body = req.body && req.body.perms;
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'invalid body' });
  const clean = {};
  for (const f of FEATURE_TREE) {
    if (typeof body[f.id] !== 'object' || !body[f.id]) continue;
    clean[f.id] = {};
    for (const o of f.opts) { if (typeof body[f.id][o.id] === 'boolean') clean[f.id][o.id] = body[f.id][o.id]; }
  }
  setSetting('feature_permissions', clean);
  res.json({ ok: true, perms: loadFeaturePerms() });
}));
router.get('/feature-permissions', requireAuth, wrap((req, res) => {
  // 测试期走 tierOf：非站长签发全员按「掌幕·订阅」取权限矩阵
  const tier = tierOf(req.user);
  const map = loadFeaturePerms();
  res.json({ tier, perms: map[tier] || map[0] });
}));

exports.requireSiteAdmin = requireSiteAdmin;
exports.setPayModeResolver = setPayModeResolver;
/** 供 server/extras.js 的悬浮窗展示项复用同一份权限矩阵 */
exports.featureAllowed = featureAllowed;
exports.loadFeaturePerms = loadFeaturePerms;
exports.visAllows = visAllows;
exports.canCommand = canCommand;
// 战场沙盘「胜败推送」开关（server.js 数据获取入库后据此广播胜/负）
exports.getWinPush = getWinPush;
exports.setWinPush = setWinPush;
/** 用户的游戏角色名（优先 game_name，退回昵称）。
 *  联合指挥「前往坐标」要靠它做定向 —— 同盟里每人一个数据端，
 *  只有名字对得上的那个数据端才该跳地图。 */
function gameName(user) { return (user && (user.game_name || user.nickname)) || ''; }
exports.gameName = gameName;
exports.userFromToken = userFromToken;
exports.hashPassword = hashPassword;
exports.sanitizeUser = sanitizeUser;
exports.permParts = permParts;
exports.permLineFor = permLineFor;
exports.siteLabel = siteLabel;
exports.SITE_TIERS = SITE_TIERS;
exports.LEGACY_TIER_MAP = LEGACY_TIER_MAP;
exports.GIFT_TIER = GIFT_TIER;
exports.GIFT_DAYS = GIFT_DAYS;
exports.giftState = giftState;
exports.activateGift = activateGift;
exports.normTier = normTier;
exports.TIER_ORDER = TIER_ORDER;
exports.ELITE_TIERS = ELITE_TIERS;
exports.CORE_TIERS = CORE_TIERS;
exports.isEliteTier = isEliteTier;
exports.isCoreTier = isCoreTier;
exports.tierRank = tierRank;
exports.assertCanBindAlliance = assertCanBindAlliance;
exports.tierOf = tierOf;
exports.tierExpired = tierExpired;
exports.tierDaysLeft = tierDaysLeft;
exports.tierTitle = tierTitle;
exports.tierPlan = tierPlan;
exports.tierDays = tierDays;
exports.tierPrice = tierPrice;
exports.personalPrice = personalPrice;
exports.subscriptionIdOf = subscriptionIdOf;
exports.tierLabel = tierLabel;
exports.tierBenefits = TIER_BENEFITS;
exports.tierBind = TIER_BIND;
exports.bindCapacityOf = bindCapacityOf;
exports.tierExpiryFor = tierExpiryFor;
exports.addDaysText = addDaysText;
exports.RANK_WEIGHT = RANK_WEIGHT;
exports.GAME_ID_COOLDOWN_DAYS = GAME_ID_COOLDOWN_DAYS;
exports.GAME_NAME_COOLDOWN_DAYS = GAME_NAME_COOLDOWN_DAYS;
exports.gameNameDaysLeft = gameNameDaysLeft;
exports.gameIdDaysLeft = gameIdDaysLeft;
exports.linkMember = linkMember;
exports.UPLOAD_DIR = UPLOAD_DIR;
exports.saveDataUrl = saveDataUrl;
exports.pushNotification = pushNotification;
exports.notifyTierChange = notifyTierChange;
exports.audit = audit;
exports.queryAudit = queryAudit;
exports.auditActions = auditActions;
exports.SITE_TIERS = SITE_TIERS;
exports.seasonStart = seasonStart;
exports.weekKeyOf = weekKeyOf;
exports.webGroupRows = webGroupRows;
exports.groupOptions = groupOptions;
// 沙盘归属层（自测 / 复用）：多源合并结果
if (typeof module !== 'undefined' && module.exports) module.exports.sandboxOwnerLayer = sandboxOwnerLayer;
// 供联合指挥模块（command.js）复用的口径与权限判定
exports.deriveMemberStats = deriveMemberStats;
exports.allianceById = allianceById;
exports.selfName = selfName;
exports.isMember = isMember;
exports.isLeader = isLeader;
// 【2026-11-18】建立者 / 审核员权限（入盟审核用）
exports.isFounderOrReviewer = isFounderOrReviewer;
exports.ensureFounder = ensureFounder;
exports.canCommand = canCommand;
exports.canTeam = canTeam;
exports.allianceRelation = allianceRelation;
exports.userGroup = userGroup;
// 联系站长：后台写入、前台「联系站长」入口读取
exports.contactOf = contactOf;
// 任务 #28：网站同盟 ↔ 游戏同盟同步（cmd100 上报绑定 / 历史数据回填，均由外部显式调用）
exports.bindGameUnionToAlliance = bindGameUnionToAlliance;
exports.ensureAllianceBinding = ensureAllianceBinding;
exports.removeAllianceBinding = removeAllianceBinding;
exports.backfillAllianceUnionId = backfillAllianceUnionId;
// 绑定同盟：数据端上报 cmd100 时记录「当前账号刚捕获的同盟」，供网页确认绑定
exports.recordCapturePending = recordCapturePending;
exports.recordProfileCapturePending = recordProfileCapturePending;
// 【2026-11-29】绑定入口导出（沙箱自测 / 维护脚本复核用）
exports.bindProfileToUser = bindProfileToUser;
exports.bindCaptureToUser = bindCaptureToUser;
// 【2026-11-21】游戏官职 → 站内官职 / 凭同盟号申请的统一下单入口
exports.officeToRank = officeToRank;
exports.isOfficeTitle = isOfficeTitle;
exports.createJoinApplication = createJoinApplication;
