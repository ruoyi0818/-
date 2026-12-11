/* v1_routes.js — v0.9.x / v1.0 新增业务接口
 * ==================================================================
 * 统一挂在 /api/platform/v1 下，与既有 /api/platform/* 不冲突。
 * 包含：统一错误上报、入盟审核、同盟变动通知、细粒度权限、审计、
 *       兑换码批量生成/导出、线下订阅预订单、灰度开关、结构化日志、
 *       自定义上报模板、赛季标签与归档、同盟数据导出、总览看板。
 */
const express = require('express');
const crypto = require('crypto');
const DB = require('./db');
const { q } = DB;
const features = require('./features');
const V1 = require('./v1_core');

const router = express.Router();
const wrap = V1.wrap;
const stamp = V1.stamp;
const cut = V1.cut;
const safe = (fn, dft) => { try { return fn(); } catch (e) { return dft; } };
const inAid = (aid, fn) => DB.allianceCtx.run({ aid: Number(aid) || 0 }, fn);

const requireAuth = features.requireAuth;
const requireSiteAdmin = features.requireSiteAdmin;
const managerOnly = (req, res, next) => {
  const aid = Number(req.user && req.user.alliance_id) || 0;
  if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '需要同盟管理权限', code: 'MANAGER_REQUIRED' });
  next();
};
// 【2026-11-18】入盟审核放宽：建立者及其任命的审核员即可，不再要求「管理账号」。
// 站长传 allianceId 时按目标盟判定，兼容站长代管其它盟。
const reviewerOnly = (req, res, next) => {
  const aid = (V1.isSiteAdmin(req.user) ? Number((req.body || {}).allianceId || (req.query || {}).allianceId) : 0)
    || Number(req.user && req.user.alliance_id) || 0;
  if (!features.isFounderOrReviewer(req.user, aid)) {
    return res.status(403).json({ error: '需要建立者或审核员权限', code: 'REVIEWER_REQUIRED' });
  }
  next();
};

let onlineProvider = () => ({});
function setOnlineProvider(fn) { if (typeof fn === 'function') onlineProvider = fn; }

/* ============================== 统一前端错误上报 ==============================
 * 网页 / 安卓 WebView / 数据端 / 队伍查询客户端 共用一个接口。
 * 携带 clientType / resourceHash（业务资源版本）/ appVersion / buildHash /
 *       account / allianceId / errorCode，便于定位「哪一版热更包出的问题」。
 * 登录与否都能报（登录页崩了也要能抓到）。
 */
router.post('/errors/report', (req, res) => {
  const b = req.body || {};
  // 四种形态都收：CommandHub 的 errors、部分端直接发的 items、
  // 单条对象、以及老上报器的 {errors:[...]}。避免客户端字段命名不一致导致静默丢日志。
  const rawList = Array.isArray(b.errors) && b.errors.length ? b.errors
    : (Array.isArray(b.items) && b.items.length ? b.items : [b]);
  const list = rawList.slice(0, 20);
  const ct = V1.clientType(req) === 'unknown' ? String(b.clientType || 'unknown') : V1.clientType(req);
  let saved = 0;
  // 可选 token 解析账号 / 同盟（不强制，失败也不影响上报）
  let uid = 0, account = '', aid = Number(b.allianceId) || 0;
  try {
    const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (t) {
      const u = q.get('SELECT u.id, u.username, u.nickname, u.alliance_id FROM auth_tokens t JOIN users u ON u.id=t.user_id WHERE t.token=?', [t]);
      if (u) { uid = Number(u.id) || 0; account = u.nickname || u.username || ''; aid = aid || Number(u.alliance_id) || 0; }
    }
  } catch (e) { /* ignore */ }
  for (const it of list) {
    const msg = cut(it.message || it.msg, 1000);
    if (!msg) continue;
    try {
      q.run(`INSERT INTO v1_client_errors
        (client_type,resource_hash,app_version,build_hash,account,user_id,alliance_id,level,message,source,stack,page,error_code,context,user_agent,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [cut(ct, 20), cut(it.resourceHash || b.resourceHash, 80), cut(it.appVersion || b.appVersion, 40),
          cut(it.buildHash || b.buildHash, 40), cut(b.account || account, 80), uid, aid,
          ['error', 'warn', 'info'].includes(it.level) ? it.level : 'error', msg,
          cut(it.source, 300), cut(it.stack, 4000), cut(it.page || b.page, 200),
          cut(it.errorCode || b.errorCode, 60), cut(it.context || b.context, 2000),
          cut(req.headers['user-agent'], 300), stamp()]);
      // 兼容旧后台「前端错误」页：同一条也写进老表
      safe(() => q.run(
        'INSERT INTO client_errors (user_id,nickname,level,message,source,line,column,stack,page,user_agent,context,count,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,?)',
        [uid, cut(b.account || account, 60), ['error','warn','info'].includes(it.level) ? it.level : 'error',
          msg, cut(it.source, 300), null, null, cut(it.stack, 4000), cut(it.page || b.page, 200),
          cut(req.headers['user-agent'], 300),
          cut('clientType=' + ct + '; hash=' + (b.resourceHash || '') + '; allianceId=' + aid, 2000), stamp()]), null);
      saved++;
    } catch (e) { /* 上报本身不能失败 */ }
  }
  // 淘汰旧数据
  safe(() => q.run('DELETE FROM v1_client_errors WHERE id IN (SELECT id FROM v1_client_errors ORDER BY id DESC LIMIT -1 OFFSET 5000)'), null);
  if (saved) V1.slog({ level: 'warn', action: 'client.error', allianceId: aid, account,
    clientType: ct, errorCode: String(b.errorCode || 'JS'), detail: `${saved} 条 · hash ${b.resourceHash || '-'}` });
  res.json({ ok: true, saved });
});
router.get('/errors', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
  const ct = String(req.query.clientType || '');
  let where = '1=1', args = [];
  if (ct) { where += ' AND client_type = ?'; args.push(ct); }
  if (req.query.allianceId) { where += ' AND alliance_id = ?'; args.push(Number(req.query.allianceId)); }
  const items = q.all(`SELECT * FROM v1_client_errors WHERE ${where} ORDER BY id DESC LIMIT ?`, args.concat([limit]));
  const stats = q.get('SELECT COUNT(*) AS total, COUNT(DISTINCT client_type) AS clients FROM v1_client_errors') || {};
  res.json({ ok: true, items, stats: { total: Number(stats.total) || 0, clients: Number(stats.clients) || 0 } });
}));

/* ============================== 客户端元数据 ============================== */
router.get('/meta', requireAuth, wrap((req, res) => {
  const u = req.user;
  const aid = Number(u.alliance_id) || 0;
  const flags = {};
  for (const k of ['command.v2', 'org.approval', 'report.templates', 'season.tags', 'alliance.export', 'overview.v1'])
    flags[k] = V1.flagEnabled(k, aid);
  const links = V1.alliancesOfUser(u).map(x => ({
    allianceId: Number(x.alliance_id), role: x.alliance_role,
    roleLabel: V1.ALLIANCE_ROLE[x.alliance_role] || x.alliance_role
  }));
  res.json({
    ok: true,
    platformRole: V1.platformRoleOf(u),
    allianceRole: V1.userAllianceRole(u, aid),
    allianceRoleLabel: V1.ALLIANCE_ROLE[V1.userAllianceRole(u, aid)] || '同盟成员',
    isManager: V1.isManagerRole(u, aid), isDeputy: V1.isDeputy(u, aid),
    allianceId: aid, allianceLinks: links,
    perms: V1.permsOf(aid, u.id), flags,
    clientType: V1.clientType(req),
    qpsQuota: V1.QPS_QUOTA[V1.clientType(req)] || V1.QPS_QUOTA.unknown,
    serverTime: stamp()
  });
}));

/* ============================== 入盟审核 ============================== */
router.get('/org/settings', requireAuth, wrap((req, res) => {
  const aid = (V1.isSiteAdmin(req.user) ? Number(req.query.allianceId) : 0) || Number(req.user.alliance_id) || 0;
  const s = V1.joinSettings(aid);
  res.json({ ok: true, allianceId: aid,
    approvalEnabled: Number(s.approval_enabled) === 1,
    leaveCooldownHours: Number(s.leave_cooldown_hours) || 0,
    blacklistEnabled: Number(s.blacklist_enabled) !== 0,
    isManager: V1.isManagerRole(req.user, aid),
    flagEnabled: V1.flagEnabled('org.approval', aid) });
}));
router.put('/org/settings', requireAuth, managerOnly, wrap((req, res) => {
  const aid = (V1.isSiteAdmin(req.user) ? Number((req.body || {}).allianceId) : 0) || Number(req.user.alliance_id) || 0;
  if (!aid) return res.status(400).json({ error: '当前账号尚未加入同盟' });
  const next = V1.setJoinSettings(aid, req.body || {}, req.user.nickname || req.user.username);
  V1.audit(req, 'org_settings', `入盟审核=${next.approval_enabled ? '开' : '关'} 退盟冷却=${next.leave_cooldown_hours}h`, { allianceId: aid });
  V1.event(aid, 'org_settings', '同盟设置变更', `入盟审核已${next.approval_enabled ? '开启' : '关闭'}`,
    req.user.nickname || req.user.username, { approvalEnabled: !!next.approval_enabled });
  res.json({ ok: true, approvalEnabled: !!next.approval_enabled,
    leaveCooldownHours: next.leave_cooldown_hours, blacklistEnabled: !!next.blacklist_enabled });
}));

router.get('/org/requests', requireAuth, reviewerOnly, wrap((req, res) => {
  const aid = (V1.isSiteAdmin(req.user) ? Number(req.query.allianceId) : 0) || Number(req.user.alliance_id) || 0;
  const status = String(req.query.status || 'pending');
  const all = V1.isSiteAdmin(req.user) && String(req.query.all) === '1';
  const rows = all
    ? q.all('SELECT * FROM alliance_join_requests WHERE status = ? ORDER BY id DESC LIMIT 200', [status])
    : q.all('SELECT * FROM alliance_join_requests WHERE alliance_id = ? AND status = ? ORDER BY id DESC LIMIT 200', [aid, status]);
  res.json({ ok: true, items: rows.map(r => ({
    id: Number(r.id), allianceId: Number(r.alliance_id) || aid, userId: Number(r.user_id), userName: r.user_name || '', gameName: r.game_name || '',
    code: r.code || '', status: r.status, reason: r.reason || '', reviewedBy: r.reviewed_by || '',
    reviewedAt: r.reviewed_at || '', clientType: r.client_type || '', createdAt: r.created_at || ''
  })), settings: V1.joinSettings(aid) });
}));
router.get('/org/my-requests', requireAuth, wrap((req, res) => {
  const rows = q.all('SELECT * FROM alliance_join_requests WHERE user_id = ? ORDER BY id DESC LIMIT 30', [Number(req.user.id)]);
  res.json({ ok: true, items: rows.map(r => ({ id: Number(r.id), allianceId: Number(r.alliance_id),
    status: r.status, reason: r.reason || '', createdAt: r.created_at || '', reviewedAt: r.reviewed_at || '' })) });
}));
router.post('/org/requests/:id/cancel', requireAuth, wrap((req, res) => {
  const id = Number(req.params.id);
  const row = q.get('SELECT * FROM alliance_join_requests WHERE id = ?', [id]);
  if (!row || Number(row.user_id) !== Number(req.user.id)) return res.status(404).json({ error: '申请不存在' });
  if (row.status !== 'pending') return res.status(400).json({ error: '该申请已处理' });
  q.run("UPDATE alliance_join_requests SET status='cancelled' WHERE id=?", [id]);
  res.json({ ok: true });
}));
router.post('/org/requests/:id/review', requireAuth, reviewerOnly, wrap((req, res) => {
  const aid = (V1.isSiteAdmin(req.user) ? Number((req.body || {}).allianceId) : 0) || Number(req.user.alliance_id) || 0;
  const id = Number(req.params.id);
  const b = req.body || {};
  const approve = b.approve === true || b.action === 'approve';
  const row = q.get('SELECT * FROM alliance_join_requests WHERE id = ? AND alliance_id = ?', [id, aid]);
  if (!row) return res.status(404).json({ error: '申请不存在' });
  if (row.status !== 'pending') return res.status(400).json({ error: '该申请已处理' });
  const a = q.get('SELECT id, name, public_id FROM alliances WHERE id = ?', [aid]);
  if (!a) return res.status(404).json({ error: '同盟不存在' });
  const actor = req.user.nickname || req.user.username || '';
  if (!approve) {
    q.run("UPDATE alliance_join_requests SET status='rejected', reason=?, reviewed_by=?, reviewed_at=? WHERE id=?",
      [cut(b.reason, 300), actor, stamp(), id]);
    V1.audit(req, 'join_review_reject', `驳回入盟申请 #${id}（${row.user_name}）`, { allianceId: aid });
    V1.event(aid, 'join_rejected', '入盟申请被驳回', `${row.user_name} 的申请未通过`, actor, { requestId: id });
    return res.json({ ok: true, status: 'rejected' });
  }
  // 审核通过 → 真正写入成员关系
  const user = q.get('SELECT * FROM users WHERE id = ?', [Number(row.user_id)]);
  if (!user) return res.status(404).json({ error: '申请账号已不存在' });
  doJoin(user, a, row.code || '', req, 'review');
  q.run("UPDATE alliance_join_requests SET status='approved', reviewed_by=?, reviewed_at=? WHERE id=?", [actor, stamp(), id]);
  // 【2026-11-21】同一条申请也可能落在统一申请表里（凭同盟号带截图申请），一起收口
  safe(() => {
    const F = require('./features');
    inAid(aid, () => q.run("UPDATE alliance_applications SET status='approved', reviewed_by=?, reviewed_at=? WHERE alliance_id=? AND user_id=? AND status='pending'",
      [actor, stamp(), aid, Number(row.user_id)]));
  }, null);
  V1.audit(req, 'join_review_approve', `通过入盟申请 #${id}（${row.user_name}）`, { allianceId: aid });
  V1.event(aid, 'join_approved', '新成员通过审核', `${row.user_name} 已加入同盟`, actor, { requestId: id, userId: Number(row.user_id) });
  res.json({ ok: true, status: 'approved', userId: Number(row.user_id) });
}));

/** 与 account_system.js /org/join 相同的落库逻辑（审核通过后复用） */
function doJoin(user, a, code, req, source) {
  const aid = Number(a.id);
  const uid = Number(user.id);
  const gname = String(user.game_name || user.nickname || user.username || '').trim();
  const oldAid = Number(user.alliance_id) || 0;
  if (oldAid && oldAid !== aid) {
    inAid(oldAid, () => safe(() => q.run('DELETE FROM alliance_members WHERE alliance_id=? AND member_name=?', [oldAid, gname]), null));
  }
  inAid(aid, () => {
    q.run(`INSERT INTO alliance_members (alliance_id, member_name, game_id, rank, joined_at, source)
           VALUES (?,?,?,?,?,?) ON CONFLICT(alliance_id, member_name) DO UPDATE SET
           game_id=excluded.game_id, joined_at=excluded.joined_at, source=excluded.source`,
      [aid, gname, user.game_id || '', '成员', stamp(), source || 'public-id']);
  });
  // 【2026-11-21】游戏里本来就带官职的人，入盟后沿用该官职
  let joinRank = '成员';
  try {
    const mapped = features.officeToRank(user.game_rank);
    if (mapped) joinRank = mapped;
  } catch (e) {}
  q.run('UPDATE users SET alliance_id=?, alliance_rank=? WHERE id=?', [aid, joinRank, uid]);
  if (joinRank !== '成员') {
    inAid(aid, () => safe(() => q.run('UPDATE alliance_members SET rank=? WHERE alliance_id=? AND member_name=?', [joinRank, aid, gname]), null));
  }
  // 审核通过 = 入盟 = 绑定：同一份成员关系写进绑定镜像，避免「审批过了但绑定列表没有」
  safe(() => features.ensureAllianceBinding(uid, aid, { role: 'main', rank: joinRank, verifiedBy: 'v1-review' }), null);
  q.run('INSERT INTO alliance_join_logs (user_id, alliance_id, code, action, created_at) VALUES (?,?,?,?,?)',
    [uid, aid, code || '', 'join', stamp()]);
  V1.syncUserAlliance(Object.assign({}, user, { alliance_id: aid }), aid);
  safe(() => q.run("UPDATE user_alliance SET status='left' WHERE user_id=? AND alliance_id<>? AND status='active'", [uid, aid]), null);
  V1.event(aid, 'member_join', '成员入盟', `${user.nickname || user.username || gname} 已加入同盟`,
    user.nickname || user.username || '', { userId: uid, source });
  V1.audit(req || {}, 'member_join', `${user.nickname || user.username || gname} 加入同盟`, { allianceId: aid, actor: '系统' });
  return aid;
}

/* ============================== 黑名单 ============================== */
router.get('/org/blacklist', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const rows = q.all('SELECT * FROM alliance_blacklist WHERE alliance_id = ? ORDER BY id DESC LIMIT 200', [aid]);
  res.json({ ok: true, items: rows.map(r => ({ id: Number(r.id), userId: Number(r.user_id) || 0,
    gameName: r.game_name || '', reason: r.reason || '', createdBy: r.created_by || '', createdAt: r.created_at || '' })) });
}));
router.post('/org/blacklist', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const b = req.body || {};
  const uid = Number(b.userId) || 0;
  const gname = cut(b.gameName, 60).trim();
  if (!uid && !gname) return res.status(400).json({ error: '请指定要拉黑的用户' });
  q.run('INSERT OR IGNORE INTO alliance_blacklist (alliance_id,user_id,game_name,reason,created_by,created_at) VALUES (?,?,?,?,?,?)',
    [aid, uid || null, gname, cut(b.reason, 200), req.user.nickname || req.user.username, stamp()]);
  V1.audit(req, 'blacklist_add', `拉黑 ${gname || uid}`, { allianceId: aid });
  if (uid) {
    try {
      require('./bus').publish({ type: 'alliance.member.kick', allianceId: aid,
        userId: uid, reason: 'blacklist' });
    } catch (e) { /* ignore */ }
  }
  res.json({ ok: true });
}));
router.delete('/org/blacklist/:id', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  q.run('DELETE FROM alliance_blacklist WHERE id=? AND alliance_id=?', [Number(req.params.id), aid]);
  V1.audit(req, 'blacklist_remove', `解除拉黑 #${req.params.id}`, { allianceId: aid });
  res.json({ ok: true });
}));

/* ============================== 变动通知 / 审计 ============================== */
router.get('/org/events', requireAuth, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  if (!aid) return res.json({ ok: true, items: [], unread: 0 });
  const rows = q.all('SELECT * FROM alliance_events WHERE alliance_id = ? ORDER BY id DESC LIMIT 80', [aid]);
  const readRows = q.all('SELECT event_id FROM alliance_event_reads WHERE user_id = ?', [Number(req.user.id)]);
  const read = new Set(readRows.map(r => Number(r.event_id)));
  res.json({ ok: true, unread: rows.filter(r => !read.has(Number(r.id))).length,
    items: rows.map(r => ({ id: Number(r.id), kind: r.kind, title: r.title || '', body: r.body || '',
      actor: r.actor || '', payload: V1.j(r.payload, {}), createdAt: r.created_at || '', read: read.has(Number(r.id)) })) });
}));
router.post('/org/events/read', requireAuth, wrap((req, res) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(Number) : [];
  for (const id of ids.slice(0, 100)) {
    q.run('INSERT OR IGNORE INTO alliance_event_reads (event_id,user_id,read_at) VALUES (?,?,?)',
      [id, Number(req.user.id), stamp()]);
  }
  res.json({ ok: true, marked: ids.length });
}));
router.get('/org/audit', requireAuth, wrap((req, res) => {
  const u = req.user;
  const aid = Number(u.alliance_id) || 0;
  const isAdmin = V1.isSiteAdmin(u);
  if (!isAdmin && !V1.isManagerRole(u, aid)) return res.status(403).json({ error: '仅同盟管理/站长可查看审计日志' });
  let sql = 'SELECT * FROM alliance_audit_log', args = [];
  if (!isAdmin || req.query.allianceId) {
    sql += ' WHERE alliance_id = ?'; args.push(Number(req.query.allianceId) || aid);
  }
  sql += ' ORDER BY id DESC LIMIT ?'; args.push(Math.min(500, Number(req.query.limit) || 150));
  const rows = q.all(sql, args);
  res.json({ ok: true, items: rows.map(r => ({ id: Number(r.id), allianceId: Number(r.alliance_id) || 0,
    actorId: Number(r.actor_id) || 0, actorName: r.actor_name || '', action: r.action,
    target: r.target || '', detail: r.detail || '', clientType: r.client_type || '',
    ip: r.ip || '', createdAt: r.created_at || '' })) });
}));

/* ============================== 细粒度成员权限 ============================== */
router.get('/perms', requireAuth, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const isManager = V1.isManagerRole(req.user, aid);
  res.json({ ok: true, isManager, perms: isManager ? Object.fromEntries(Object.keys(V1.DEFAULT_PERMS).map(k => [k, true]))
    : V1.permsOf(aid, req.user.id), defaults: V1.DEFAULT_PERMS });
}));
router.get('/perms/members', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const members = inAid(aid, () => safe(() => q.all('SELECT member_name, game_id FROM alliance_members WHERE alliance_id=? ORDER BY member_name', [aid]), []));
  const overrides = q.all('SELECT * FROM alliance_perm_overrides WHERE alliance_id = ?', [aid]);
  const byUid = new Map(overrides.filter(o => Number(o.user_id) > 0).map(o => [Number(o.user_id), V1.j(o.perms, {})]));
  const users = q.all('SELECT id, username, nickname, game_name FROM users WHERE alliance_id = ?', [aid]);
  const items = users.map(u => ({ userId: Number(u.id), name: u.nickname || u.game_name || u.username || '',
    perms: Object.assign({}, V1.permsOf(aid, 0), V1.permsOf(aid, u.id)), custom: byUid.has(Number(u.id)) }));
  res.json({ ok: true, items, memberCount: members.length, defaults: V1.DEFAULT_PERMS,
    global: V1.permsOf(aid, 0) });
}));
router.put('/perms/:uid', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const uid = Number(req.params.uid) || 0;   // 0 = 全盟默认
  const next = V1.setPerms(aid, uid, req.body || {}, req.user.nickname || req.user.username);
  V1.audit(req, 'perm_update', `调整${uid ? '成员 #' + uid : '全盟默认'}权限 ${JSON.stringify(next)}`, { allianceId: aid });
  res.json({ ok: true, perms: next });
}));

/* ============================== 自定义上报模板 ============================== */
router.get('/templates', requireAuth, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  if (!V1.flagEnabled('report.templates', aid)) return res.json({ ok: true, enabled: false, items: [] });
  const items = inAid(aid, () => safe(() => q.all('SELECT * FROM alliance_report_templates WHERE alliance_id=? ORDER BY sort,id', [aid]), []));
  res.json({ ok: true, enabled: true, items: items.map(t => ({ id: Number(t.id), name: t.name,
    fields: V1.j(t.fields, []), enabled: Number(t.enabled) === 1, sort: Number(t.sort) || 0 })) });
}));
router.post('/templates', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const b = req.body || {};
  const name = cut(b.name, 60).trim();
  const fields = Array.isArray(b.fields) ? b.fields.slice(0, 20).map(f => ({
    key: cut(f && f.key, 40), label: cut(f && f.label, 60), type: ['text', 'number', 'coord', 'select'].includes(f && f.type) ? f.type : 'text',
    required: !!(f && f.required), options: Array.isArray(f && f.options) ? f.options.slice(0, 20) : []
  })) : [];
  if (!name || !fields.length) return res.status(400).json({ error: '请填写模板名称和至少一个上报项' });
  const id = inAid(aid, () => {
    q.run('INSERT INTO alliance_report_templates (alliance_id,name,fields,enabled,sort,created_by,created_at) VALUES (?,?,?,1,?,?,?)',
      [aid, name, JSON.stringify(fields), Number(b.sort) || 0, req.user.nickname || req.user.username, stamp()]);
    const r = q.get('SELECT id FROM alliance_report_templates WHERE alliance_id=? ORDER BY id DESC LIMIT 1', [aid]);
    return r ? Number(r.id) : 0;
  });
  V1.audit(req, 'template_create', `新增上报模板「${name}」`, { allianceId: aid });
  res.json({ ok: true, id });
}));
router.delete('/templates/:id', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  inAid(aid, () => q.run('DELETE FROM alliance_report_templates WHERE id=? AND alliance_id=?', [Number(req.params.id), aid]));
  V1.audit(req, 'template_delete', `删除上报模板 #${req.params.id}`, { allianceId: aid });
  res.json({ ok: true });
}));
router.post('/templates/:id/submit', requireAuth, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const p = V1.permsOf(aid, req.user.id);
  if (!p.submitReport && !V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '当前账号无权提交上报', code: 'PERM_DENIED' });
  const id = Number(req.params.id);
  const b = req.body || {};
  const ok = inAid(aid, () => {
    const t = q.get('SELECT id FROM alliance_report_templates WHERE id=? AND alliance_id=?', [id, aid]);
    if (!t) return false;
    q.run('INSERT INTO alliance_report_submissions (template_id,alliance_id,user_id,user_name,payload,coord,created_at) VALUES (?,?,?,?,?,?,?)',
      [id, aid, Number(req.user.id), req.user.nickname || req.user.game_name || req.user.username || '',
        JSON.stringify(b.payload || {}), cut(b.coord, 80), stamp()]);
    return true;
  });
  if (!ok) return res.status(404).json({ error: '模板不存在' });
  V1.event(aid, 'report_submit', '收到成员上报', `${req.user.nickname || req.user.username || '成员'} 提交了上报`,
    req.user.nickname || req.user.username || '', { templateId: id, userId: Number(req.user.id) });
  res.json({ ok: true });
}));
router.get('/submissions', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const rows = inAid(aid, () => safe(() => q.all('SELECT * FROM alliance_report_submissions WHERE alliance_id=? ORDER BY id DESC LIMIT 200', [aid]), []));
  res.json({ ok: true, items: rows.map(r => ({ id: Number(r.id), templateId: Number(r.template_id),
    userId: Number(r.user_id), userName: r.user_name || '', payload: V1.j(r.payload, {}),
    coord: r.coord || '', createdAt: r.created_at || '' })) });
}));

/* ============================== 赛季标签与归档 ============================== */
router.get('/seasons', requireAuth, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const rows = q.all('SELECT * FROM season_tags WHERE alliance_id=? ORDER BY id DESC LIMIT 50', [aid]);
  res.json({ ok: true, enabled: V1.flagEnabled('season.tags', aid),
    items: rows.map(r => ({ id: Number(r.id), name: r.name, status: r.status,
      startAt: r.start_at || '', endAt: r.end_at || '', createdAt: r.created_at || '' })) });
}));
router.post('/seasons', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const b = req.body || {};
  const name = cut(b.name, 60).trim();
  if (!name) return res.status(400).json({ error: '请填写赛季名称' });
  q.run('INSERT INTO season_tags (alliance_id,name,status,start_at,end_at,created_by,created_at) VALUES (?,?,\'active\',?,?,?,?)',
    [aid, name, cut(b.startAt, 30), cut(b.endAt, 30), req.user.nickname || req.user.username, stamp()]);
  const row = q.get('SELECT id FROM season_tags WHERE alliance_id=? ORDER BY id DESC LIMIT 1', [aid]);
  V1.audit(req, 'season_create', `新建赛季「${name}」`, { allianceId: aid });
  res.json({ ok: true, id: row && Number(row.id) });
}));
router.post('/seasons/:id/archive', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const id = Number(req.params.id);
  const row = q.get('SELECT * FROM season_tags WHERE id=? AND alliance_id=?', [id, aid]);
  if (!row) return res.status(404).json({ error: '赛季不存在' });
  const snapshot = inAid(aid, () => ({
    members: safe(() => Number(q.get('SELECT COUNT(*) AS n FROM alliance_members WHERE alliance_id=?', [aid]).n), 0),
    reports: safe(() => Number(q.get('SELECT COUNT(*) AS n FROM battle_report WHERE alliance_id=?', [aid]).n), 0),
    commands: safe(() => Number(q.get('SELECT COUNT(*) AS n FROM alliance_command WHERE alliance_id=?', [aid]).n), 0),
    submissions: safe(() => Number(q.get('SELECT COUNT(*) AS n FROM alliance_report_submissions WHERE alliance_id=?', [aid]).n), 0)
  }));
  q.run("UPDATE season_tags SET status='archived', end_at=? WHERE id=?", [stamp(), id]);
  q.run('INSERT INTO season_archives (season_id,alliance_id,snapshot,created_by,created_at) VALUES (?,?,?,?,?)',
    [id, aid, JSON.stringify(snapshot), req.user.nickname || req.user.username, stamp()]);
  V1.audit(req, 'season_archive', `归档赛季「${row.name}」 ${JSON.stringify(snapshot)}`, { allianceId: aid });
  V1.event(aid, 'season_archive', '赛季已归档', `赛季「${row.name}」数据快照已生成`,
    req.user.nickname || req.user.username, { seasonId: id });
  res.json({ ok: true, snapshot });
}));

/* ============================== 兑换码批量生成 / 导出 ============================== */
function genRedeemCode() {
  const ab = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += ab[b[i] % ab.length];
  return 'STZB-' + s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8, 12);
}
router.post('/redeem/batch', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const b = req.body || {};
  const count = Math.max(1, Math.min(500, Number(b.count) || 1));
  const level = Number(b.level) || 0;
  if (![0, 2, 3, 4, 5, 6].includes(level)) return res.status(400).json({ error: '会员等级只能是 0 / 2 / 3 / 4 / 5 / 6' });
  // days=0 留给「永久 / 按档位默认」，校验时用 undefined 才落默认值 30
  const days = Math.max(0, Math.min(3650, b.days === undefined || b.days === '' ? 30 : (Number(b.days) || 0)));
  const reward = cut(b.reward, 300).trim();
  const codeType = ['personal', 'alliance'].includes(String(b.codeType)) ? String(b.codeType) : 'personal';
  const allianceId = codeType === 'alliance' ? (Number(b.allianceId) || 0) : 0;
  const expiresAt = cut(b.expiresAt, 30).trim();
  if (!reward) return res.status(400).json({ error: '请填写奖励内容' });
  if (codeType === 'alliance' && !allianceId) return res.status(400).json({ error: '同盟集体订阅码需指定同盟' });
  const batchNo = 'B' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
  q.run(`INSERT INTO redeem_batches (batch_no,code_type,alliance_id,count,level,days,reward,note,expires_at,created_by,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [batchNo, codeType, allianceId, count, level, days, reward, cut(b.note, 200), expiresAt || null,
      req.user.nickname || req.user.username, stamp()]);
  const codes = [];
  for (let i = 0; i < count; i++) {
    let code = '';
    for (let k = 0; k < 8; k++) {
      const c = genRedeemCode();
      if (!q.get('SELECT id FROM redeem_codes WHERE code=?', [c])) { code = c; break; }
    }
    if (!code) continue;
    q.run(`INSERT INTO redeem_codes
      (code,level,days,reward,note,max_uses,used_count,enabled,expires_at,created_by,created_at,code_type,alliance_id,batch_no)
      VALUES (?,?,?,?,?,1,0,1,?,?,?,?,?,?)`,
      [code, level, days, reward, cut(b.note, 200), expiresAt || null,
        req.user.nickname || req.user.username, stamp(), codeType, allianceId, batchNo]);
    codes.push(code);
  }
  V1.audit(req, 'redeem_batch', `批量生成 ${codes.length} 个兑换码（${batchNo}，${codeType}）`, { allianceId });
  V1.slog({ level: 'audit', action: 'redeem.batch', allianceId, account: req.user.username,
    clientType: V1.clientType(req), detail: batchNo });
  res.json({ ok: true, batchNo, count: codes.length, codeType, codes });
}));
router.get('/redeem/batches', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const rows = q.all('SELECT * FROM redeem_batches ORDER BY id DESC LIMIT 100');
  res.json({ ok: true, items: rows.map(r => ({ id: Number(r.id), batchNo: r.batch_no, codeType: r.code_type,
    allianceId: Number(r.alliance_id) || 0, count: Number(r.count), level: Number(r.level), days: Number(r.days),
    reward: r.reward || '', note: r.note || '', expiresAt: r.expires_at || '',
    createdBy: r.created_by || '', createdAt: r.created_at || '' })) });
}));
router.get('/redeem/export', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const batchNo = String(req.query.batchNo || '').trim();
  const where = batchNo ? 'WHERE batch_no = ?' : '';
  const args = batchNo ? [batchNo] : [];
  const rows = q.all('SELECT * FROM redeem_codes ' + where + ' ORDER BY id DESC LIMIT 2000', args);
  V1.audit(req, 'redeem_export', `导出兑换码 ${batchNo || '全部'}（${rows.length} 条）`, {});
  return V1.sendCsv(res, `兑换码_${batchNo || '全部'}.csv`, V1.toCsv(rows, [
    { label: '兑换码', key: 'code' }, { label: '类型', get: r => r.code_type === 'alliance' ? '同盟集体订阅' : '个人订阅' },
    { label: '会员等级', key: 'level' }, { label: '天数', key: 'days' },
    { label: '奖励内容', key: 'reward' }, { label: '过期时间', key: 'expires_at' },
    { label: '已用次数', key: 'used_count' }, { label: '批次', key: 'batch_no' },
    { label: '同盟ID', key: 'alliance_id' }, { label: '创建时间', key: 'created_at' }
  ]));
}));
router.get('/redeem/overview', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const total = q.get('SELECT COUNT(*) AS n FROM redeem_codes') || {};
  const used = q.get('SELECT COUNT(*) AS n FROM redeem_codes WHERE used_count > 0') || {};
  const expired = q.get("SELECT COUNT(*) AS n FROM redeem_codes WHERE expires_at IS NOT NULL AND expires_at <> '' AND expires_at < ?", [stamp()]) || {};
  const byType = q.all('SELECT code_type, COUNT(*) AS n, SUM(used_count) AS used FROM redeem_codes GROUP BY code_type');
  const records = q.all('SELECT * FROM redeem_records ORDER BY id DESC LIMIT 100');
  res.json({ ok: true, stats: { total: Number(total.n) || 0, used: Number(used.n) || 0, expired: Number(expired.n) || 0 },
    byType, recentRecords: records.map(r => ({ code: r.code, userName: r.user_name || '',
      codeType: r.code_type || 'personal', reward: r.reward || '', createdAt: r.created_at || '' })) });
}));

/* ============================== 线下订阅预订单 ============================== */
function orderNo() { return 'SO' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase(); }
function orderLog(id, action, operator, detail) {
  q.run('INSERT INTO subscription_order_logs (order_id,action,operator,detail,created_at) VALUES (?,?,?,?,?)',
    [id, action, cut(operator, 80), cut(detail, 500), stamp()]);
}
router.post('/orders', requireAuth, wrap((req, res) => {
  const b = req.body || {};
  const no = orderNo();
  const tier = Math.max(0, Math.min(5, Number(b.tier) || 1));
  const days = Math.max(1, Math.min(3650, Number(b.days) || 30));
  q.run(`INSERT INTO subscription_orders
    (order_no,user_id,user_name,alliance_id,tier,days,amount,contact,note,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?)`,
    [no, Number(req.user.id), req.user.nickname || req.user.username || '', Number(req.user.alliance_id) || 0,
      tier, days, Number(b.amount) || 0, cut(b.contact, 200), cut(b.note, 300), stamp(), stamp()]);
  const row = q.get('SELECT id FROM subscription_orders WHERE order_no=?', [no]);
  if (row) orderLog(Number(row.id), 'create', req.user.username, `创建预订单 ${no}`);
  V1.audit(req, 'order_create', `创建订阅预订单 ${no}（等级${tier}/${days}天）`, { allianceId: Number(req.user.alliance_id) || 0 });
  res.json({ ok: true, orderNo: no, status: 'pending' });
}));
router.get('/orders/my', requireAuth, wrap((req, res) => {
  const rows = q.all('SELECT * FROM subscription_orders WHERE user_id=? ORDER BY id DESC LIMIT 50', [Number(req.user.id)]);
  res.json({ ok: true, items: rows.map(orderRow) });
}));
function orderRow(r) {
  return { id: Number(r.id), orderNo: r.order_no, userId: Number(r.user_id) || 0, userName: r.user_name || '',
    allianceId: Number(r.alliance_id) || 0, tier: Number(r.tier), days: Number(r.days),
    amount: Number(r.amount) || 0, contact: r.contact || '', note: r.note || '',
    status: r.status, redeemCode: r.redeem_code || '', paidAt: r.paid_at || '',
    operator: r.operator || '', createdAt: r.created_at || '', updatedAt: r.updated_at || '' };
}
router.get('/orders', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const status = String(req.query.status || '');
  const rows = status ? q.all('SELECT * FROM subscription_orders WHERE status=? ORDER BY id DESC LIMIT 300', [status])
    : q.all('SELECT * FROM subscription_orders ORDER BY id DESC LIMIT 300');
  res.json({ ok: true, items: rows.map(orderRow) });
}));
/** 站长标记收款 → 自动生成并绑定兑换码 → 留存对账日志 */
router.post('/orders/:id/pay', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const id = Number(req.params.id);
  const o = q.get('SELECT * FROM subscription_orders WHERE id=?', [id]);
  if (!o) return res.status(404).json({ error: '订单不存在' });
  if (o.status === 'paid') return res.status(400).json({ error: '该订单已标记收款' });
  const b = req.body || {};
  let code = String(b.redeemCode || '').trim().toUpperCase();
  if (!code) {
    for (let k = 0; k < 8; k++) {
      const c = genRedeemCode();
      if (!q.get('SELECT id FROM redeem_codes WHERE code=?', [c])) { code = c; break; }
      code = '';
    }
    if (!code) return res.status(500).json({ error: '兑换码生成失败' });
    q.run(`INSERT INTO redeem_codes
      (code,level,days,reward,note,max_uses,used_count,enabled,expires_at,created_by,created_at,code_type,alliance_id,order_no)
      VALUES (?,?,?,?,?,1,0,1,NULL,?,?,?,?,?)`,
      [code, Number(o.tier), Number(o.days), `订阅预订单 ${o.order_no} 发放`, cut(b.note, 200) || '线下订阅',
        req.user.nickname || req.user.username, stamp(), o.alliance_id ? 'alliance' : 'personal',
        Number(o.alliance_id) || 0, o.order_no]);
  }
  q.run("UPDATE subscription_orders SET status='paid', redeem_code=?, paid_at=?, operator=?, updated_at=? WHERE id=?",
    [code, stamp(), req.user.nickname || req.user.username, stamp(), id]);
  orderLog(id, 'paid', req.user.nickname || req.user.username, `标记收款，发放兑换码 ${code}`);
  V1.audit(req, 'order_pay', `订单 ${o.order_no} 标记收款并发放兑换码 ${code}`, { allianceId: Number(o.alliance_id) || 0 });
  V1.event(Number(o.alliance_id) || 0, 'order_paid', '订阅已确认', `预订单 ${o.order_no} 已收款，兑换码已发放`,
    req.user.nickname || req.user.username, { orderNo: o.order_no, userId: Number(o.user_id) });
  res.json({ ok: true, orderNo: o.order_no, redeemCode: code, status: 'paid' });
}));
router.post('/orders/:id/cancel', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const id = Number(req.params.id);
  q.run("UPDATE subscription_orders SET status='cancelled', operator=?, updated_at=? WHERE id=?",
    [req.user.nickname || req.user.username, stamp(), id]);
  orderLog(id, 'cancel', req.user.nickname || req.user.username, cut((req.body || {}).reason, 300) || '取消订单');
  V1.audit(req, 'order_cancel', `取消订阅预订单 #${id}`, {});
  res.json({ ok: true });
}));
router.get('/orders/:id/logs', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const rows = q.all('SELECT * FROM subscription_order_logs WHERE order_id=? ORDER BY id', [Number(req.params.id)]);
  res.json({ ok: true, items: rows.map(r => ({ action: r.action, operator: r.operator || '',
    detail: r.detail || '', createdAt: r.created_at || '' })) });
}));

/* ============================== 灰度开关 ============================== */
router.get('/flags', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const rows = q.all('SELECT * FROM feature_flags ORDER BY key');
  res.json({ ok: true, items: rows.map(r => ({ key: r.key, enabled: Number(r.enabled) === 1,
    allianceIds: V1.j(r.alliance_ids, []), note: r.note || '', updatedBy: r.updated_by || '', updatedAt: r.updated_at || '' })) });
}));
router.put('/flags/:key', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const key = String(req.params.key).slice(0, 60);
  const b = req.body || {};
  const enabled = b.enabled ? 1 : 0;
  const ids = Array.isArray(b.allianceIds) ? [...new Set(b.allianceIds.map(Number).filter(n => n > 0))] : [];
  q.run(`INSERT INTO feature_flags (key,enabled,alliance_ids,note,updated_by,updated_at)
         VALUES (?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
         enabled=excluded.enabled, alliance_ids=excluded.alliance_ids, updated_by=excluded.updated_by, updated_at=excluded.updated_at`,
    [key, enabled, JSON.stringify(ids), cut(b.note, 200), req.user.nickname || req.user.username, stamp()]);
  V1.audit(req, 'flag_update', `灰度开关 ${key} → ${enabled ? '全量' : '灰度'}${ids.length ? ' [' + ids.join(',') + ']' : ''}`, {});
  res.json({ ok: true, key, enabled: !!enabled, allianceIds: ids });
}));
router.get('/flags/effective', requireAuth, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const keys = q.all('SELECT key FROM feature_flags').map(r => r.key);
  const out = {};
  keys.forEach(k => { out[k] = V1.flagEnabled(k, aid); });
  res.json({ ok: true, allianceId: aid, flags: out });
}));

/* ============================== 结构化日志 ============================== */
router.get('/logs', requireAuth, requireSiteAdmin, wrap((req, res) => {
  const level = String(req.query.level || '');
  const ct = String(req.query.clientType || '');
  let where = '1=1', args = [];
  if (level) { where += ' AND level=?'; args.push(level); }
  if (ct) { where += ' AND client_type=?'; args.push(ct); }
  const rows = q.all(`SELECT * FROM structured_logs WHERE ${where} ORDER BY id DESC LIMIT ?`, args.concat([Math.min(500, Number(req.query.limit) || 150)]));
  res.json({ ok: true, items: rows, qps: V1.qpsStats() });
}));

/* ============================== 同盟数据导出 ============================== */
router.get('/org/export', requireAuth, managerOnly, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  const type = String(req.query.type || 'members');
  if (!V1.flagEnabled('alliance.export', aid)) return res.status(403).json({ error: '该同盟尚未开放数据导出', code: 'FEATURE_DISABLED' });
  let rows = [], cols = [], name = type;
  if (type === 'members') {
    rows = inAid(aid, () => safe(() => q.all('SELECT * FROM alliance_members WHERE alliance_id=? ORDER BY member_name', [aid]), []));
    cols = [{ label: '成员名', key: 'member_name' }, { label: '游戏ID', key: 'game_id' },
      { label: '职位', key: 'rank' }, { label: '加入时间', key: 'joined_at' }, { label: '来源', key: 'source' }];
  } else if (type === 'reports') {
    rows = inAid(aid, () => safe(() => q.all('SELECT * FROM alliance_report_submissions WHERE alliance_id=? ORDER BY id DESC LIMIT 5000', [aid]), []));
    cols = [{ label: '成员', key: 'user_name' }, { label: '模板ID', key: 'template_id' },
      { label: '上报内容', key: 'payload' }, { label: '坐标', key: 'coord' }, { label: '时间', key: 'created_at' }];
  } else if (type === 'teams') {
    rows = inAid(aid, () => safe(() => q.all('SELECT * FROM player_team ORDER BY id DESC LIMIT 5000'), []));
    cols = rows.length && rows[0] ? Object.keys(rows[0]).filter(k => !/^_/.test(k)).slice(0, 20).map(k => ({ label: k, key: k })) : [{ label: '无数据', key: 'id' }];
  } else return res.status(400).json({ error: '导出类型只能是 members / reports / teams' });
  V1.audit(req, 'alliance_export', `导出同盟数据 ${type}（${rows.length} 行）`, { allianceId: aid });
  return V1.sendCsv(res, `同盟${name}_${stamp().slice(0, 10)}.csv`, V1.toCsv(rows, cols));
}));

/* ============================== 同盟总览看板 ============================== */
router.get('/overview', requireAuth, wrap((req, res) => {
  const aid = Number(req.user.alliance_id) || 0;
  if (!aid) return res.json({ ok: true, empty: true });
  const online = onlineProvider();
  const pending = q.get("SELECT COUNT(*) AS n FROM alliance_join_requests WHERE alliance_id=? AND status='pending'", [aid]) || {};
  const events = q.all('SELECT * FROM alliance_events WHERE alliance_id=? ORDER BY id DESC LIMIT 8', [aid]);
  const cmd = inAid(aid, () => {
    V1.joinSettings(aid);
    return {
      openCommands: safe(() => Number(q.get("SELECT COUNT(*) AS n FROM alliance_command WHERE alliance_id=? AND status='active'", [aid]).n), 0),
      urgent: safe(() => Number(q.get("SELECT COUNT(*) AS n FROM alliance_command WHERE alliance_id=? AND status='active' AND priority='urgent'", [aid]).n), 0),
      submissions: safe(() => Number(q.get('SELECT COUNT(*) AS n FROM alliance_report_submissions WHERE alliance_id=?', [aid]).n), 0),
      members: safe(() => Number(q.get('SELECT COUNT(*) AS n FROM alliance_members WHERE alliance_id=?', [aid]).n), 0)
    };
  });
  res.json({ ok: true, allianceId: aid, enabled: V1.flagEnabled('overview.v1', aid),
    online: Number(online[aid]) || 0, pendingRequests: Number(pending.n) || 0,
    openCommands: cmd.openCommands, urgentCommands: cmd.urgent,
    pendingSubmissions: cmd.submissions, memberCount: cmd.members,
    recentEvents: events.map(e => ({ id: Number(e.id), kind: e.kind, title: e.title || '',
      body: e.body || '', actor: e.actor || '', createdAt: e.created_at || '' })) });
}));

module.exports = { router, setOnlineProvider, doJoin };
