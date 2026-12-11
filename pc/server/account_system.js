// account_system.js — 账号类型 / 成员可见入口 / 同盟唯一ID / 加入同盟 / 全端功能同步
// 2026-11-05 新注册体系。全部为主库全局表，routeConn 自动落主库。
const express = require('express');
const crypto = require('crypto');
const DB = require('./db');
const { q } = DB;
const V1 = require('./v1_core');

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const wrap = fn => (req, res, next) => Promise.resolve()
  .then(() => fn(req, res, next)).catch(e => res.status(500).json({ error: e.message }));

const ACCOUNT_TYPE_LABEL = { member: '同盟成员', manager: '同盟管理' };

/* 全站入口清单：id 与网页 data-nav-key 一一对应，其它端复用同一份。
   managerOnly=true 的属于「同盟管理相关工具」，成员账号默认不可见。 */
const ENTRIES = [
  { id: 'home', label: '主页' },
  { id: 'dashboard', label: '同盟数据管理器', managerOnly: true },
  { id: 'allianceBoard', label: '数据看板' },
  { id: 'allianceTool', label: '同盟管理工具', managerOnly: true },
  { id: 'simulator', label: '战斗模拟器' },
  { id: 'sandbox', label: '战场沙盘' },
  { id: 'analysis', label: '战报分析' },
  { id: 'teamQuery', label: '队伍查询' },
  { id: 'serverTeams', label: '全服队伍概览' },
  { id: 'monitor', label: '监视器' },
  { id: 'compare', label: '实报比对' },
  { id: 'command', label: '联合指挥', managerOnly: true },
  { id: 'commandV2', label: '实时指挥' },
  { id: 'road', label: '铺路管理', managerOnly: true },
  { id: 'memberFile', label: '成员档案', managerOnly: true },
  { id: 'forum', label: '论坛' },
  { id: 'knowledge', label: '知识库' },
  { id: 'baowu', label: '拍卖行宝物' },
  { id: 'coordPanel', label: '坐标面板披露' },
  { id: 'battlefield', label: '战场监控' },
  { id: 'battlefieldExec', label: '战场执行' },
  { id: 'downloads', label: '下载工具' },
  { id: 'myStats', label: '个人数据' },
  { id: 'profile', label: '个人资料' },
  { id: 'logicEditor', label: '逻辑编辑器' },
  { id: 'subscribe', label: '订阅' },
  { id: 'feedback', label: '反馈' },
  { id: 'settings', label: '系统设置' },
  { id: 'gacha', label: '抽卡记录' },
  { id: 'redeem', label: '兑换码' },
  { id: 'tutorial', label: '教程' },
  { id: 'valueAdded', label: '增值功能中心' },
  { id: 'contact', label: '联系站长' },
  { id: 'admin', label: '后台管理', managerOnly: true }
];
const ALL_ENTRY_IDS = ENTRIES.map(x => x.id);
const DEFAULT_MEMBER_ENTRIES = ENTRIES.filter(x => !x.managerOnly).map(x => x.id);
const CONFIG_KEY = 'memberVisibleEntries';

/* ------------------------------ 基础判定 ------------------------------ */
function accountTypeOf(u) {
  if (!u) return 'member';
  if (u.platform_role === '站长') return 'manager';
  const t = String(u.account_type || '').trim();
  if (t === 'manager' || t === 'member') return t;
  return (u.platform_role === '同盟管理') ? 'manager' : 'member';
}
/* 【2026-11-21 同盟机制】「有官职 = 能用同盟管理工具」。
 * 官职来源两条：游戏里本来就有的官职（users.game_rank，绑定/数据获取时写入）、
 * 站内被任命（alliance_rank 由君主在「官职管理」里改，或被任命为审核员）。
 * 二者任一命中即视为管理身份，管理入口（dashboard / allianceTool / command ...）全部打开。 */
const OFFICE_RANKS = new Set(['君主', '盟主', '丞相', '副盟主', '司徒', '司空', '太尉',
  '官员', '指挥', '指挥官', '团长', '团代表']);
function hasAllianceOffice(u) {
  if (!u) return false;
  if (u.platform_role === '站长') return true;
  if (OFFICE_RANKS.has(String(u.game_rank || '').trim())) return true;
  if (OFFICE_RANKS.has(String(u.alliance_rank || '').trim())) return true;
  const aid = Number(u.alliance_id) || 0;
  if (aid) {
    try {
      if (q.get('SELECT id FROM alliance_reviewers WHERE alliance_id = ? AND user_id = ?', [aid, Number(u.id)])) return true;
    } catch (e) { /* 表还没建 */ }
  }
  return false;
}

function isManager(u) {
  if (!u) return false;
  if (u.platform_role === '站长') return true;
  if (accountTypeOf(u) === 'manager') return true;
  return hasAllianceOffice(u);
}
function isMember(u) { return !isManager(u); }

function getSetting(key, dft) {
  const r = q.get('SELECT value FROM site_settings WHERE key = ?', [key]);
  if (!r || r.value == null || r.value === '') return dft;
  try { return JSON.parse(r.value); } catch (e) { return dft; }
}
function setSetting(key, value) {
  q.run(`INSERT INTO site_settings (key,value,updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, JSON.stringify(value == null ? null : value), now()]);
}
function configKey(aid) { return aid > 0 ? CONFIG_KEY + '_' + aid : CONFIG_KEY; }

function memberEntryConfig(aid) {
  const ownRaw = getSetting(configKey(aid), null);
  const globalRaw = getSetting(CONFIG_KEY, null);
  // 三级回退：本盟单独配置 → 站长设置的全局配置 → 默认（除管理入口外全部开放）。
  // 之前只判断「本盟和全局都没配」，于是全局配置对已入盟的成员完全不生效。
  const base = Array.isArray(ownRaw) ? ownRaw
    : (Array.isArray(globalRaw) ? globalRaw : DEFAULT_MEMBER_ENTRIES);
  // 后台管理入口不允许被管理员下放，永远剔除
  const out = base.filter(x => ALL_ENTRY_IDS.includes(x) && x !== 'admin');
  // 新功能默认对现有配置可见：老配置里没有 battlefieldExec 的，补一次并落盘，
  // 否则「战场执行」只对全新同盟可见（管理员之后仍可在后台关掉）。
  if ((Array.isArray(ownRaw) || Array.isArray(globalRaw)) && out.indexOf('battlefieldExec') < 0) {
    out.push('battlefieldExec');
    try { setSetting(Array.isArray(ownRaw) ? configKey(aid) : CONFIG_KEY, out); } catch (e) {}
  }
  return out;
}
function allowedEntries(u) {
  if (isManager(u)) return ALL_ENTRY_IDS.slice();
  const aid = Number(u && u.alliance_id) || 0;
  return memberEntryConfig(aid);
}

/* 成员账号的保护：写操作按入口配置拦截，管理后台永远禁止。
   只拦「非 GET」，保证数据查询类接口对成员始终开放。 */
const PATH_ENTRY = [
  ['/api/platform/alliances', 'dashboard'],
  ['/api/platform/command', 'command'],
  ['/api/platform/road', 'road'],
  ['/api/platform/tasks', 'dashboard'],
  ['/api/platform/member-file', 'memberFile'],
  ['/api/platform/member_files', 'memberFile'],
  ['/api/platform/sandbox', 'sandbox'],
  ['/api/platform/analytics', 'analysis']
];
function guardMember(req, u) {
  if (!isMember(u)) return null;
  const p = String(req.originalUrl || req.url || '').split('?')[0];
  if (p.startsWith('/api/platform/admin/')) return '后台管理仅限同盟管理账号';
  const m = String(req.method || 'GET').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null;
  // 自己的账号/加入同盟/兑换码/抽卡/订阅等一律放行
  if (p.startsWith('/api/platform/account/') || p.startsWith('/api/platform/org/') ||
      p.startsWith('/api/platform/redeem/') || p.startsWith('/api/platform/gacha/') ||
      p.startsWith('/api/platform/pay/') || p.startsWith('/api/platform/overlay/')) return null;
  // 【2026-11-18】入盟审核相关：被任命的审核员（哪怕只是成员账号）也要能操作。
  // 建立者/审核员的最终鉴权在 features/v1_routes 里做，这里只放行路径、不做越权判断。
  if (/^\/api\/platform\/alliances\/\d+\/(applications|reviewers)(\/|$)/.test(p) ||
      /^\/api\/platform\/v1\/org\/requests(\/|$)/.test(p)) return null;
  // 【2026-11-19】绑定同盟就是入盟/建盟：成员账号必须能自己提交绑定，
  // 不能被「同盟数据管理器」的入口权限拦住（原来 member 调 bind-profile 直接 403）。
  if (/^\/api\/platform\/alliances\/(bind-profile|bind-capture)(\/|$)/.test(p) ||
      /^\/api\/platform\/my\/bindings(\/|$)/.test(p)) return null;
  // 【2026-11-19】同盟数据库管理器：切库/合并/拦截开关在页面里操作，
  // 被合并方可能只是普通成员，路径先放行；真正的首领权限在 features 路由里判断。
  if (/^\/api\/platform\/alliances\/\d+\/data-(manager|merge|strict)(\/|$)/.test(p)) return null;
  for (const [prefix, entry] of PATH_ENTRY) {
    if (p.startsWith(prefix)) {
      if (!allowedEntries(u).includes(entry)) return '当前账号类型无权使用该管理工具';
      break;
    }
  }
  return null;
}

/* ------------------------------ 同盟唯一ID ------------------------------
 * 【2026-11-24】格式改为「区号-四位字母」：X6795-LTSC / S26758-CBNR / 7006-SCVB
 *   · 区号 = 绑定时用的区服，原样带前缀（有 X 就带 X，没有就不带；S2 / S3 打头就连 S2 / S3 一起带上）
 *   · 四位字母取自去掉 I / O 的大写字母表，同一区号内唯一（顺带全局也唯一）
 *   老格式 STZB-XXXXXX 启动时按新规则重排一次（已有同盟会换号，旧号即刻失效）。
 */
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';   // 24 个字母，去掉易混的 I / O
const FALLBACK_ZONE = 'SITE';                      // 还没拿到区服时先占位；知道区号后只换前缀、保留字母
function zoneCodeOf(raw) {
  // 区服可能写成 "X6795" / "x6173" / "S2-6758" / "S2 6758"，统一成大写、去掉分隔符
  let s = String(raw || '').trim().toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (s.length > 8) s = s.slice(0, 8);
  return s;
}
// 取这个盟的区号：显式提示 > 最早一条绑定记录 > 建立者/建盟人账号上的区服
function zoneOfAlliance(aid, hint) {
  const h = zoneCodeOf(hint);
  if (h) return h;
  try {
    const b = q.get(`SELECT server_name, service_id FROM user_alliance_bindings
                     WHERE alliance_id = ? AND COALESCE(server_name,'') <> ''
                     ORDER BY id ASC LIMIT 1`, [Number(aid)]);
    const z = zoneCodeOf(b && b.server_name);
    if (z) return z;
    const z2 = zoneCodeOf(b && b.service_id);
    if (z2) return z2;
  } catch (e) { /* 绑定表还没建：走下面的兜底 */ }
  try {
    const r = q.get(`SELECT u.server AS srv FROM alliances a
                     LEFT JOIN users u ON u.id = COALESCE(NULLIF(a.founder_id,0), a.created_by)
                     WHERE a.id = ?`, [Number(aid)]);
    const z = zoneCodeOf(r && r.srv);
    if (z) return z;
  } catch (e) { /* ignore */ }
  return '';
}
/* 同盟号输入归一化：大小写 / 全角横线 / 空格 / 漏了横线（X6795LTSC 也能认） */
function normalizeCode(raw) {
  let c = String(raw || '').trim().toUpperCase()
    .replace(/[\uFF0D\u2014\u2013_\uFF3F]/g, '-')
    .replace(/[\s\u00a0]+/g, '');
  if (!c) return '';
  c = c.replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (c.indexOf('-') < 0) {
    const m = /^([0-9A-Z]{1,8})([A-Z]{4})$/.exec(c);
    if (m) c = m[1] + '-' + m[2];
  }
  return c;
}
function genPublicId(zone) {
  const z = zoneCodeOf(zone) || FALLBACK_ZONE;
  for (let i = 0; i < 200; i++) {
    const b = crypto.randomBytes(4);
    let s = '';
    for (let j = 0; j < 4; j++) s += CODE_LETTERS[b[j] % CODE_LETTERS.length];
    const code = z + '-' + s;
    if (!q.get('SELECT id FROM alliances WHERE public_id = ?', [code])) return code;
  }
  throw new Error('同盟号生成失败：区号 ' + z + ' 下的四位字母已用尽');
}
/* 保证同盟号存在且符合新格式。
   zoneHint：这次操作已知的区服（绑定个人主页 / 手填区服时传进来，最准） */
function ensurePublicId(aid, zoneHint) {
  const a = q.get('SELECT id, public_id FROM alliances WHERE id = ?', [Number(aid)]);
  if (!a) return '';
  const zone = zoneOfAlliance(a.id, zoneHint);
  const cur = String(a.public_id || '').trim().toUpperCase();
  const m = /^([0-9A-Z]{1,8})-([A-Z]{4})$/.exec(cur);
  if (m && (!zone || m[1] === zone)) return a.public_id;      // 已是新格式、区号也对：原样返回
  if (m && zone) {
    // 当初没拿到区服，先用 SITE 占位：这四位字母不动，只把前缀换成真实区号
    const code = zone + '-' + m[2];
    if (!q.get('SELECT id FROM alliances WHERE public_id = ? AND id <> ?', [code, a.id])) {
      q.run('UPDATE alliances SET public_id = ? WHERE id = ?', [code, a.id]);
      return code;
    }
  }
  const code = genPublicId(zone);
  q.run('UPDATE alliances SET public_id = ? WHERE id = ?', [code, a.id]);
  return code;
}
function alliancePublicIdOf(u) {
  const aid = Number(u && u.alliance_id) || 0;
  if (!aid) return '';
  return ensurePublicId(aid);
}

/* ------------------------------ 建表 / 回填 ------------------------------ */
function init() {
  // 老库补列（CREATE TABLE IF NOT EXISTS 不会给已有表加字段）
  try { q.run('ALTER TABLE users ADD COLUMN account_type TEXT'); } catch (e) { /* 已存在 */ }
  try { q.run('ALTER TABLE alliances ADD COLUMN public_id TEXT'); } catch (e) { /* 已存在 */ }
  q.run('CREATE UNIQUE INDEX IF NOT EXISTS ix_alliance_public_id ON alliances(public_id)');
  q.run(`CREATE TABLE IF NOT EXISTS alliance_join_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    alliance_id INTEGER NOT NULL,
    code TEXT,
    action TEXT DEFAULT 'join',
    created_at TEXT
  )`);
  q.run('CREATE INDEX IF NOT EXISTS ix_joinlog_user ON alliance_join_logs(user_id, id)');
  // 老账号按既有角色回填账号类型
  q.run("UPDATE users SET account_type = 'manager' WHERE (account_type IS NULL OR account_type = '') AND platform_role IN ('站长','同盟管理')");
  q.run("UPDATE users SET account_type = 'member' WHERE account_type IS NULL OR account_type = ''");
  // 站长恒为管理账号：兼容早期用 DEFAULT 'member' 补列造就的老行（回填语句命中不到）
  q.run("UPDATE users SET account_type = 'manager' WHERE platform_role = '站长' AND account_type <> 'manager'");
  // 老盟补唯一ID；【2026-11-24】老格式 STZB-XXXXXX 一律按新规则「区号-四位字母」重排
  const rows = q.all('SELECT id, public_id FROM alliances ORDER BY id');
  let filled = 0, reissued = 0;
  rows.forEach(r => {
    const before = String(r.public_id || '').trim();
    const code = ensurePublicId(r.id);
    if (!before) filled++;
    else if (before.toUpperCase() !== String(code).toUpperCase()) reissued++;
  });
  console.log('[account] 账号类型 / 同盟唯一ID 就绪（补 ' + filled + ' 个盟，重排 ' + reissued + ' 个同盟号）');
}

/* ------------------------------ 全端统一视图 ------------------------------ */
function clientFeatures(u) {
  const aid = Number(u && u.alliance_id) || 0;
  const a = aid ? q.get('SELECT id, name, public_id FROM alliances WHERE id = ?', [aid]) : null;
  return {
    // 数据纪元号（唯一来源 db.js DATA_EPOCH）：数据端启动时比对，不一致清本机库
    dataEpoch: DB.DATA_EPOCH,
    accountType: accountTypeOf(u),
    accountTypeLabel: ACCOUNT_TYPE_LABEL[accountTypeOf(u)],
    isManager: isManager(u),
    // 站长专用入口（如手机端「会员分发」）只凭这一位显示；前端显示不可当鉴权，接口侧仍有 requireSiteAdmin
    siteAdmin: !!(u && u.platform_role === '站长'),
    subscriptionId: (require('./features').subscriptionIdOf)(u && u.id),
    entries: ENTRIES,
    allowedEntries: allowedEntries(u),
    memberEntryConfig: memberEntryConfig(aid),
    // 第二阶段测试（与 features.tierOf 同口径）：非站长签发（5/6）展示为掌幕·订阅 tier 2
    memberLevel: 3,  // 2026-12-09 全站免费：统一按最高可用档展示
    allianceId: aid,
    allianceName: a ? a.name : '',
    alliancePublicId: a ? (a.public_id || ensurePublicId(aid)) : '',
    siteVersion: 'v0.9'
  };
}

/* ------------------------------ 路由 ------------------------------ */
function makeRouter(requireAuth) {
  const r = express.Router();
  const managerOnly = (req, res, next) => {
    if (!isManager(req.user)) return res.status(403).json({ error: '需要同盟管理账号' });
    next();
  };

  // 所有端（网页 / 数据端 / 安卓 / 队伍查询客户端）统一拉这一份
  r.get('/client/features', requireAuth, wrap((req, res) => {
    res.json(clientFeatures(req.user));
  }));

  // 个人主页更改账号类型
  r.post('/account/type', requireAuth, wrap((req, res) => {
    const t = String((req.body || {}).accountType || '').trim();
    if (t !== 'member' && t !== 'manager') return res.status(400).json({ error: '账号类型不正确' });
    if (req.user.platform_role === '站长' && t !== 'manager')
      return res.status(400).json({ error: '站长账号不能改为成员账号' });
    const role = req.user.platform_role === '站长' ? '站长' : ACCOUNT_TYPE_LABEL[t];
    q.run('UPDATE users SET account_type = ?, platform_role = ? WHERE id = ?', [t, role, req.user.id]);
    const fresh = q.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    res.json(Object.assign({ ok: true, accountType: t, accountTypeLabel: ACCOUNT_TYPE_LABEL[t] },
      clientFeatures(fresh)));
  }));

  // 按唯一ID查同盟（成员 / 管理都可查）
  r.get('/org/lookup', requireAuth, wrap((req, res) => {
    const code = normalizeCode(req.query.code);
    if (!code) return res.status(400).json({ error: '请输入同盟ID' });
    const a = q.get('SELECT id, name, public_id, org_type FROM alliances WHERE UPPER(public_id) = ?', [code]);
    if (!a) return res.status(404).json({ error: '没有找到该ID对应的同盟' });
    const cnt = DB.allianceCtx.run({ aid: a.id }, () =>
      q.get('SELECT COUNT(*) AS n FROM alliance_members WHERE alliance_id = ?', [a.id]));
    res.json({
      found: true, id: a.id, name: a.name, publicId: a.public_id,
      orgType: a.org_type || 'alliance',
      memberCount: Number(cnt && cnt.n) || 0,
      joined: Number(req.user.alliance_id) === Number(a.id)
    });
  }));

  // 成员凭 ID 加入同盟（直接生效，留痕）
  r.post('/org/join', requireAuth, wrap((req, res) => {
    const code = normalizeCode((req.body || {}).code);
    if (!code) return res.status(400).json({ error: '请输入同盟ID' });
    const a = q.get('SELECT id, name, public_id FROM alliances WHERE UPPER(public_id) = ?', [code]);
    if (!a) return res.status(404).json({ error: '没有找到该ID对应的同盟' });
  // 【2026-11-24】已经是这个盟的成员就直接回 already，不再往下走审核门控。
  // 原来这个判断在 beforeJoin 之后：开了审核的盟里，成员再点一次「申请加入」
  // 会凭空生成一条待审申请，界面还提示「已提交申请」，用户以为没进去。
  if (Number(req.user.alliance_id) === Number(a.id)) {
    return res.json({ ok: true, already: true, allianceId: a.id, allianceName: a.name });
  }
  // 【v0.9.x 入盟审核】开启审核时改为提交申请，不改成员关系；默认关闭=原免审核直接加入
  const gate = V1.beforeJoin(req.user, a, req);
  if (gate) {
    if (gate.__deny) return res.status(gate.status).json(gate.body);
    // 【2026-11-21】凭同盟号申请也能带内政截图：申请单同时落进同盟管理工具的审批队列，
    // 审批人能看到「网站名称 / 游戏名称 / 内政截图」。
    let app = null;
    try {
      const F = require('./features');
      app = F.createJoinApplication(req.user, a, {
        screenshot: (req.body || {}).screenshot,
        ocrLines: (req.body || {}).ocrLines || (req.body || {}).ocr_lines
      });
    } catch (e) { /* 截图/申请表异常不影响申请本身 */ }
    return res.json(Object.assign({}, gate, {
      applicationId: app ? app.applicationId : null,
      screenshot: app ? !!app.screenshot : false
    }));
  }
    const uid = Number(req.user.id);
    const oldAid = Number(req.user.alliance_id) || 0;
    if (oldAid === Number(a.id)) return res.json({ ok: true, already: true, allianceId: a.id, allianceName: a.name });
    // 先退出旧盟的成员行，再写新盟成员行（同盟表必须显式切库）
    const gname = String(req.user.game_name || req.user.nickname || req.user.username || '').trim();
    if (oldAid) {
      DB.allianceCtx.run({ aid: oldAid }, () =>
        q.run('DELETE FROM alliance_members WHERE alliance_id = ? AND member_name = ?', [oldAid, gname]));
    }
    DB.allianceCtx.run({ aid: a.id }, () => {
      q.run(`INSERT INTO alliance_members (alliance_id, member_name, game_id, rank, joined_at, source)
             VALUES (?,?,?,?,?,?) ON CONFLICT(alliance_id, member_name) DO UPDATE SET
             game_id = excluded.game_id, joined_at = excluded.joined_at, source = excluded.source`,
        [a.id, gname, req.user.game_id || '', '成员', now(), 'public-id']);
    });
    // 【2026-11-21】游戏里本来就带官职的成员，入盟后直接沿用该官职（有官职 = 能用管理工具）
    let joinRank = '成员';
    try {
      const F = require('./features');
      const mapped = F.officeToRank(req.user.game_rank);
      if (mapped) joinRank = mapped;
    } catch (e) {}
    q.run('UPDATE users SET alliance_id = ?, alliance_rank = ? WHERE id = ?', [a.id, joinRank, uid]);
    if (joinRank !== '成员') {
      DB.allianceCtx.run({ aid: a.id }, () =>
        q.run('UPDATE alliance_members SET rank = ? WHERE alliance_id = ? AND member_name = ?', [joinRank, a.id, gname]));
    }
    // 【2026-11-19】凭同盟号入盟与「绑定同盟」是同一件事：同步写绑定镜像。
    try { require('./features').ensureAllianceBinding(uid, a.id, { role: 'main', rank: joinRank, verifiedBy: 'join-code' }); } catch (e) {}
    q.run('INSERT INTO alliance_join_logs (user_id, alliance_id, code, action, created_at) VALUES (?,?,?,?,?)',
      [uid, a.id, code, 'join', now()]);
    V1.syncUserAlliance(Object.assign({}, req.user, { alliance_id: a.id }), a.id);
    V1.afterJoin(req.user, a, code, req);
    const fresh = q.get('SELECT * FROM users WHERE id = ?', [uid]);
    res.json({ ok: true, allianceId: a.id, allianceName: a.name, features: clientFeatures(fresh) });
  }));

  // 退出当前同盟
  r.post('/org/leave', requireAuth, wrap((req, res) => {
    const aid = Number(req.user.alliance_id) || 0;
    if (!aid) return res.status(400).json({ error: '当前未加入任何同盟' });
    // 【v0.9.x】退盟冷却：管理可配置，防止误操作反复换盟
    const cd = V1.beforeLeave(req.user, req);
    if (cd) return res.status(cd.status).json(cd.body);
    const gname = String(req.user.game_name || req.user.nickname || req.user.username || '').trim();
    DB.allianceCtx.run({ aid }, () =>
      q.run('DELETE FROM alliance_members WHERE alliance_id = ? AND member_name = ?', [aid, gname]));
    q.run("UPDATE users SET alliance_id = NULL, alliance_rank = '成员', legion_id = NULL WHERE id = ?", [req.user.id]);
    // 退盟与解绑保持一致：删掉该盟的绑定镜像与成员行（其它盟的绑定保留）
    try {
      const bind = q.get('SELECT id FROM user_alliance_bindings WHERE user_id = ? AND alliance_id = ?', [req.user.id, aid]);
      if (bind) require('./features').removeAllianceBinding(req.user.id, bind.id);
    } catch (e) {}
    q.run('INSERT INTO alliance_join_logs (user_id, alliance_id, code, action, created_at) VALUES (?,?,?,?,?)',
      [req.user.id, aid, '', 'leave', now()]);
    V1.afterLeave(req.user, aid, req);
    const fresh = q.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    res.json({ ok: true, features: clientFeatures(fresh) });
  }));

  // 管理：查看/重置本盟唯一ID
  r.get('/org/my-id', requireAuth, managerOnly, wrap((req, res) => {
    const aid = Number(req.user.alliance_id) || 0;
    if (!aid) return res.status(400).json({ error: '当前账号尚未加入同盟' });
    const a = q.get('SELECT id, name FROM alliances WHERE id = ?', [aid]);
    res.json({ ok: true, allianceId: aid, allianceName: a ? a.name : '', publicId: ensurePublicId(aid) });
  }));
  r.post('/org/regenerate-id', requireAuth, managerOnly, wrap((req, res) => {
    const aid = Number(req.user.alliance_id) || 0;
    if (!aid) return res.status(400).json({ error: '当前账号尚未加入同盟' });
    const code = genPublicId(zoneOfAlliance(aid));
    q.run('UPDATE alliances SET public_id = ? WHERE id = ?', [code, aid]);
    V1.audit(req, 'org_id_reset', `重置本盟唯一ID → ${code}`, { allianceId: aid });
    V1.event(aid, 'org_id_reset', '同盟ID已重置', '管理重置了本盟唯一ID，旧ID即刻失效',
      req.user.nickname || req.user.username || '', { publicId: code });
    res.json({ ok: true, publicId: code });
  }));

  // 管理：设置「成员可见入口」（同盟管理工具里调用）
  r.get('/member-entries', requireAuth, managerOnly, wrap((req, res) => {
    const aid = Number(req.user.alliance_id) || 0;
    res.json({
      ok: true, allianceId: aid, entries: ENTRIES.filter(x => x.id !== 'admin'),
      visible: memberEntryConfig(aid), defaults: DEFAULT_MEMBER_ENTRIES
    });
  }));
  r.put('/member-entries', requireAuth, managerOnly, wrap((req, res) => {
    const list = (req.body || {}).visible;
    if (!Array.isArray(list)) return res.status(400).json({ error: '参数不正确' });
    const clean = [...new Set(list)].filter(x => ALL_ENTRY_IDS.includes(x) && x !== 'admin');
    const aid = Number(req.user.alliance_id) || 0;
    setSetting(configKey(aid), clean);
    // 同时写一份全局默认，供尚未加入任何同盟的成员账号使用
    setSetting(CONFIG_KEY, clean);
    res.json({ ok: true, visible: clean, entries: ENTRIES.filter(x => x.id !== 'admin') });
  }));

  return r;
}

module.exports = {
  init, makeRouter, clientFeatures, guardMember, accountTypeOf, isManager, isMember,
  allowedEntries, ensurePublicId, genPublicId, normalizeCode, zoneOfAlliance, zoneCodeOf, alliancePublicIdOf, ACCOUNT_TYPE_LABEL, ENTRIES,
  DEFAULT_MEMBER_ENTRIES, hasAllianceOffice
};
