/* command_v2.js — 实时指挥系统（2026-11-06，三端互通）
 * ==================================================================
 * 三张表（全部落同盟私有库，见 db.js ALLIANCE_TABLES）：
 *   alliance_command_channel  指挥频道（预置4个系统频道，内置不可删）
 *   alliance_command          指令主表（频道/优先级/状态/坐标/截止时间/扩展JSON）
 *   alliance_command_receipt  回执（command_id + uid 联合唯一）
 * 另有 alliance_command_audit 记录发指令/撤回/编辑，便于回溯。
 *
 * 通信：WebSocket 主通道（ws://host/command?token=..&aid=..，握手校验归属），
 *       断线由前端自动降级到 GET /bootstrap + /poll 轮询。
 *       所有事件通过 bus.publish 广播，server.js 按 allianceId 定向推送
 *       （网页 / 安卓 WebView / 数据端三端都能收到）。
 *
 * 权限：复用 v1_core 的同盟角色。管理可发布/撤回/编辑/管频道/看回执看板；
 *       副手仅可发指令；成员仅可查看与回执；非本同盟一律 403。
 *       基础指挥永久免费，不受会员等级限制。
 */
const express = require('express');
const DB = require('./db');
const { q } = DB;
const features = require('./features');
const bus = require('./bus');
const V1 = require('./v1_core');

const router = express.Router();
const wrap = V1.wrap;
const stamp = V1.stamp;
const cut = V1.cut;

const PRIORITIES = { normal: '普通', important: '重要', urgent: '紧急' };
const STATUSES = { active: '有效', revoked: '已撤回', expired: '已过期' };
const RECEIPT_STATUS = { unread: '未读', read: '已读', executed: '已执行' };
const CHANNEL_KINDS = { urgent: '紧急', routine: '常规', announcement: '公告' };
const SYSTEM_CHANNELS = [
  { name: '紧急集结', kind: 'urgent', sort: 1 },
  { name: '常规指挥', kind: 'routine', sort: 2 },
  { name: '同盟公告', kind: 'announcement', sort: 3 },
  { name: '战报联动', kind: 'routine', sort: 4 }
];

function inAid(aid, fn) { return DB.allianceCtx.run({ aid: Number(aid) || 0 }, fn); }

/* ============================== 建表（主库留 schema，同盟库自动复制）============================== */
function init() {
  const DDL = [
    `CREATE TABLE IF NOT EXISTS alliance_command_channel (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alliance_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'routine',
      enabled INTEGER NOT NULL DEFAULT 1,
      sort INTEGER NOT NULL DEFAULT 0,
      builtin INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS alliance_command (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alliance_id INTEGER NOT NULL,
      channel_id INTEGER NOT NULL DEFAULT 0,
      publisher_id INTEGER NOT NULL,
      publisher_name TEXT,
      title TEXT NOT NULL,
      content TEXT,
      coord_text TEXT,
      x_coord INTEGER,
      y_coord INTEGER,
      priority TEXT NOT NULL DEFAULT 'normal',
      status TEXT NOT NULL DEFAULT 'active',
      due_at TEXT,
      extra TEXT NOT NULL DEFAULT '{}',
      created_at TEXT,
      updated_at TEXT,
      revoked_by TEXT,
      revoked_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS ix_cmd_aid ON alliance_command(alliance_id, status, id)`,
    `CREATE TABLE IF NOT EXISTS alliance_command_receipt (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      user_name TEXT,
      status TEXT NOT NULL DEFAULT 'read',
      feedback TEXT,
      created_at TEXT,
      updated_at TEXT,
      UNIQUE(command_id, user_id)
    )`,
    `CREATE INDEX IF NOT EXISTS ix_receipt_cmd ON alliance_command_receipt(command_id, status)`,
    `CREATE TABLE IF NOT EXISTS alliance_command_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alliance_id INTEGER NOT NULL,
      command_id INTEGER,
      action TEXT NOT NULL,
      actor TEXT,
      detail TEXT,
      created_at TEXT
    )`
  ];
  for (const sql of DDL) { try { q.run(sql); } catch (e) { /* 已存在 */ } }
  console.log('[command-v2] 指挥频道 / 指令 / 回执表就绪');
}

/* ============================== WS 握手鉴权 ============================== */
/** 供 server.js 的 verifyClient 调用：/command 路径必须带 token + aid 且校验归属 */
function verifyUpgrade(info) {
  const req = info && info.req;
  if (!req) return true;
  let pathname = '';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch (e) { pathname = String(req.url || '').split('?')[0]; }
  if (pathname !== '/command') return true;   // 其它路径沿用原有登录校验
  const u = features.userFromUpgrade(req);
  if (!u || u.status === 'disabled') return false;
  let aid = 0;
  try { aid = Number(new URL(req.url, 'http://localhost').searchParams.get('aid')) || 0; } catch (e) { aid = 0; }
  const own = Number(u.alliance_id) || 0;
  // 站长可显式指定同盟；普通用户只能连自己所属同盟
  const target = (u.platform_role === '站长' && aid) ? aid : own;
  if (!target || !V1.isAllianceMember(u, target) || V1.isBlacklisted(u, target)) return false;
  req.__commandAid = target;
  req.__commandUserId = Number(u.id);
  return true;
}
function isCommandUpgrade(req) {
  try { return new URL(req.url, 'http://localhost').pathname === '/command'; }
  catch (e) { return String(req.url || '').split('?')[0] === '/command'; }
}

/* ============================== 频道 ============================== */
function ensureChannels(aid) {
  const rows = q.all('SELECT id, name, builtin FROM alliance_command_channel WHERE alliance_id = ?', [Number(aid)]);
  const names = new Set(rows.map(r => String(r.name)));
  for (const c of SYSTEM_CHANNELS) {
    if (names.has(c.name)) continue;
    q.run(`INSERT INTO alliance_command_channel (alliance_id,name,kind,enabled,sort,builtin,created_by,created_at)
           VALUES (?,?,?,1,?,1,'system',?)`,
      [Number(aid), c.name, c.kind, c.sort, stamp()]);
  }
}
function channelsOf(aid) {
  ensureChannels(aid);
  return q.all('SELECT * FROM alliance_command_channel WHERE alliance_id = ? ORDER BY sort ASC, id ASC', [Number(aid)])
    .map(r => ({
      id: Number(r.id), name: r.name, kind: r.kind, kindLabel: CHANNEL_KINDS[r.kind] || r.kind,
      enabled: Number(r.enabled) === 1, sort: Number(r.sort) || 0, builtin: Number(r.builtin) === 1
    }));
}

/* ============================== 指令 ============================== */
function expireCommands(aid) {
  q.run("UPDATE alliance_command SET status = 'expired' WHERE alliance_id = ? AND status = 'active' AND due_at IS NOT NULL AND due_at <> '' AND due_at < ?",
    [Number(aid), stamp()]);
}
function commandRow(r) {
  const extra = V1.j(r.extra, {});
  return {
    id: Number(r.id), allianceId: Number(r.alliance_id), channelId: Number(r.channel_id) || 0,
    publisherId: Number(r.publisher_id), publisherName: r.publisher_name || '',
    title: r.title || '', content: r.content || '', coordText: r.coord_text || '',
    x: r.x_coord == null ? null : Number(r.x_coord), y: r.y_coord == null ? null : Number(r.y_coord),
    priority: r.priority || 'normal', priorityLabel: PRIORITIES[r.priority] || r.priority,
    urgent: r.priority === 'urgent',
    status: r.status || 'active', statusLabel: STATUSES[r.status] || r.status,
    dueAt: r.due_at || '', extra, createdAt: r.created_at || '', updatedAt: r.updated_at || '',
    revokedBy: r.revoked_by || '', revokedAt: r.revoked_at || ''
  };
}
function commandsOf(aid, opt) {
  const o = opt || {};
  expireCommands(aid);
  let sql = 'SELECT * FROM alliance_command WHERE alliance_id = ?';
  const args = [Number(aid)];
  if (o.channelId) { sql += ' AND channel_id = ?'; args.push(Number(o.channelId)); }
  if (o.status) { sql += ' AND status = ?'; args.push(String(o.status)); }
  if (o.since) { sql += ' AND (updated_at > ? OR created_at > ?)'; args.push(String(o.since), String(o.since)); }
  sql += ' ORDER BY (priority = \'urgent\') DESC, id DESC LIMIT ?';
  args.push(Math.max(1, Math.min(200, Number(o.limit) || 80)));
  return q.all(sql, args).map(commandRow);
}
function receiptsOf(aid, commandId) {
  if (commandId) {
    return q.all('SELECT * FROM alliance_command_receipt WHERE command_id = ? ORDER BY updated_at DESC', [Number(commandId)])
      .map(receiptRow);
  }
  return q.all('SELECT * FROM alliance_command_receipt ORDER BY id DESC LIMIT 500').map(receiptRow);
}
function receiptRow(r) {
  return {
    id: Number(r.id), commandId: Number(r.command_id), userId: Number(r.user_id),
    userName: r.user_name || '', status: r.status || 'read',
    statusLabel: RECEIPT_STATUS[r.status] || r.status,
    feedback: r.feedback || '', createdAt: r.created_at || '', updatedAt: r.updated_at || ''
  };
}
function myReceipts(aid, uid) {
  return q.all(`SELECT r.* FROM alliance_command_receipt r
                JOIN alliance_command c ON c.id = r.command_id
                WHERE r.user_id = ? AND c.alliance_id = ?`, [Number(uid), Number(aid)]).map(receiptRow);
}
function membersOf(aid) {
  try {
    return q.all('SELECT member_name, game_id FROM alliance_members WHERE alliance_id = ? ORDER BY member_name', [Number(aid)]);
  } catch (e) { return []; }
}
function auditCmd(aid, commandId, action, actor, detail) {
  try {
    q.run('INSERT INTO alliance_command_audit (alliance_id,command_id,action,actor,detail,created_at) VALUES (?,?,?,?,?,?)',
      [Number(aid), commandId || null, action, cut(actor, 80), cut(detail, 500), stamp()]);
  } catch (e) { /* ignore */ }
}
function publish(type, aid, payload) {
  bus.publish(Object.assign({ type, allianceId: Number(aid), toAllClients: true, at: stamp() }, payload || {}));
}

/* ============================== 发指令限流 ============================== */
const RATE = { perManagerCap: 8, perAllianceCap: 30, windowMs: 60000 };
const rateBuckets = new Map();
function rateOk(key, cap) {
  const t = Date.now();
  let b = rateBuckets.get(key);
  if (!b || t - b.start > RATE.windowMs) { b = { start: t, n: 0, last: '' }; rateBuckets.set(key, b); }
  b.n++;
  return b.n <= cap;
}
function rateLast(key) { const b = rateBuckets.get(key); return b ? b.last : ''; }
function rateSetLast(key, v) { const b = rateBuckets.get(key); if (b) b.last = v; }
function rateClean() { if (rateBuckets.size > 5000) rateBuckets.clear(); }

/* ============================== 路由 ============================== */
function makeRouter(requireAuth) {
  const r = express.Router();

  /** 所有 /v1/cmd 接口都要先做服务端二次鉴权（不依赖前端隐藏按钮） */
  r.use(requireAuth, (req, res, next) => {
    const aid = V1.assertAlliance(req, res, req.query.aid || req.body?.aid || req.user.alliance_id);
    if (!aid) return;
    req.cmdAid = aid;
    next();
  });

  /** 一次性拉全量（WS 断线时的降级入口，也是首屏数据） */
  r.get('/bootstrap', wrap((req, res) => {
    const aid = req.cmdAid;
    const data = inAid(aid, () => ({
      channels: channelsOf(aid),
      commands: commandsOf(aid, { limit: 100 }),
      receipts: myReceipts(aid, req.user.id)
    }));
    const done = new Set(data.receipts.map(x => x.commandId));
    const unread = data.commands.filter(c => c.status === 'active' && !done.has(c.id));
    res.json({
      ok: true, serverTime: stamp(), allianceId: aid,
      isManager: V1.isManagerRole(req.user, aid), isDeputy: V1.isDeputy(req.user, aid),
      channels: data.channels, commands: data.commands, receipts: data.receipts,
      unreadCount: unread.length, urgentUnreadCount: unread.filter(c => c.urgent).length,
      perms: V1.permsOf(aid, req.user.id),
      flags: { commandV2: V1.flagEnabled('command.v2', aid) }
    });
  }));

  /** 轮询增量：?since=YYYY-MM-DD HH:MM:SS */
  r.get('/poll', wrap((req, res) => {
    const aid = req.cmdAid;
    const since = String(req.query.since || '').slice(0, 30);
    const data = inAid(aid, () => ({
      channels: channelsOf(aid),
      commands: commandsOf(aid, { since, limit: 100 })
    }));
    res.json({ ok: true, serverTime: stamp(), allianceId: aid,
      channels: data.channels, commands: data.commands, receipts: myReceipts(aid, req.user.id) });
  }));

  /* ---------------- 频道 ---------------- */
  r.get('/channels', wrap((req, res) => {
    res.json({ ok: true, channels: inAid(req.cmdAid, () => channelsOf(req.cmdAid)) });
  }));
  r.post('/channels', wrap((req, res) => {
    const aid = req.cmdAid;
    if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '只有同盟管理可管理指挥频道', code: 'MANAGER_REQUIRED' });
    const name = cut((req.body || {}).name, 40).trim();
    const kind = String((req.body || {}).kind || 'routine');
    if (!name) return res.status(400).json({ error: '请填写频道名称' });
    if (!CHANNEL_KINDS[kind]) return res.status(400).json({ error: '频道类型不正确' });
    const id = inAid(aid, () => {
      const dup = q.get('SELECT id FROM alliance_command_channel WHERE alliance_id = ? AND name = ?', [aid, name]);
      if (dup) return -1;
      q.run(`INSERT INTO alliance_command_channel (alliance_id,name,kind,enabled,sort,builtin,created_by,created_at)
             VALUES (?,?,?,1,?,0,?,?)`, [aid, name, kind, 100, req.user.nickname || req.user.username, stamp()]);
      const row = q.get('SELECT id FROM alliance_command_channel WHERE alliance_id = ? ORDER BY id DESC LIMIT 1', [aid]);
      return row ? Number(row.id) : 0;
    });
    if (id === -1) return res.status(400).json({ error: '频道名称已存在' });
    V1.audit(req, 'command_channel_create', `新增指挥频道「${name}」`, { allianceId: aid });
    publish('command.v1.channel', aid, { action: 'create', name });
    res.json({ ok: true, id, channels: inAid(aid, () => channelsOf(aid)) });
  }));
  r.put('/channels/:id', wrap((req, res) => {
    const aid = req.cmdAid;
    if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '只有同盟管理可管理指挥频道', code: 'MANAGER_REQUIRED' });
    const id = Number(req.params.id);
    const b = req.body || {};
    const changed = inAid(aid, () => {
      ensureChannels(aid);
      const row = q.get('SELECT * FROM alliance_command_channel WHERE id = ? AND alliance_id = ?', [id, aid]);
      if (!row) return null;
      if (Number(row.builtin) === 1 && b.enabled === false)
        return { err: '内置系统频道不可停用' };
      if (b.name !== undefined && cut(b.name, 40).trim() && Number(row.builtin) !== 1)
        q.run('UPDATE alliance_command_channel SET name = ? WHERE id = ?', [cut(b.name, 40).trim(), id]);
      if (b.enabled !== undefined) q.run('UPDATE alliance_command_channel SET enabled = ? WHERE id = ?', [b.enabled ? 1 : 0, id]);
      if (b.sort !== undefined) q.run('UPDATE alliance_command_channel SET sort = ? WHERE id = ?', [Number(b.sort) || 0, id]);
      return { ok: true };
    });
    if (!changed) return res.status(404).json({ error: '频道不存在' });
    if (changed.err) return res.status(400).json({ error: changed.err });
    V1.audit(req, 'command_channel_update', `修改指挥频道 #${id}`, { allianceId: aid });
    publish('command.v1.channel', aid, { action: 'update', channelId: id });
    res.json({ ok: true, channels: inAid(aid, () => channelsOf(aid)) });
  }));

  /* ---------------- 指令 ---------------- */
  r.get('/commands', wrap((req, res) => {
    const aid = req.cmdAid;
    const list = inAid(aid, () => commandsOf(aid, {
      channelId: req.query.channelId, status: req.query.status, limit: req.query.limit
    }));
    res.json({ ok: true, commands: list });
  }));

  r.post('/commands', wrap((req, res) => {
    const aid = req.cmdAid;
    if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '只有同盟管理/副手可发布指令', code: 'MANAGER_REQUIRED' });
    if (V1.isDeputy(req.user, aid) && (req.body || {}).priority === 'urgent')
      return res.status(403).json({ error: '副手不可发布紧急指令', code: 'DEPUTY_LIMIT' });
    if (!V1.flagEnabled('command.v2', aid)) return res.status(403).json({ error: '该同盟尚未开放实时指挥', code: 'FEATURE_DISABLED' });
    const b = req.body || {};
    const title = cut(b.title, 120).trim();
    if (!title) return res.status(400).json({ error: '请填写指令标题' });
    const priority = PRIORITIES[b.priority] ? b.priority : 'normal';
    const content = cut(b.content, 2000).trim();
    const signature = title + '|' + content;
    if (!rateOk('m:' + req.user.id, RATE.perManagerCap) || !rateOk('a:' + aid, RATE.perAllianceCap)) {
      return res.status(429).json({ error: '指令发布过于频繁，请稍后再试', code: 'COMMAND_RATE_LIMIT' });
    }
    if (rateLast('m:' + req.user.id) === signature)
      return res.status(400).json({ error: '请勿重复发布相同指令', code: 'DUPLICATE_COMMAND' });
    rateSetLast('m:' + req.user.id, signature);
    rateClean();

    const channelId = Number(b.channelId) || 0;
    const dueAt = String(b.dueAt || '').trim().slice(0, 30);
    const id = inAid(aid, () => {
      ensureChannels(aid);
      const ch = channelId ? q.get('SELECT id FROM alliance_command_channel WHERE id = ? AND alliance_id = ?', [channelId, aid]) : null;
      const coordText = cut(b.coordText, 80).trim();
      const xy = String(coordText).match(/(\d{1,4})\D+(\d{1,4})/);
      q.run(`INSERT INTO alliance_command
        (alliance_id,channel_id,publisher_id,publisher_name,title,content,coord_text,x_coord,y_coord,priority,status,due_at,extra,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?)`,
        [aid, ch ? channelId : 0, Number(req.user.id), req.user.nickname || req.user.username || '',
          title, content, coordText, xy ? Number(xy[1]) : null, xy ? Number(xy[2]) : null,
          priority, dueAt || null, JSON.stringify({
            battleId: b.battleId || '', templateId: Number(b.templateId) || 0,
            source: V1.clientType(req)
          }), stamp(), stamp()]);
      const row = q.get('SELECT id FROM alliance_command WHERE alliance_id = ? ORDER BY id DESC LIMIT 1', [aid]);
      const newId = row ? Number(row.id) : 0;
      auditCmd(aid, newId, 'create', req.user.nickname || req.user.username, `发布「${title}」优先级 ${priority}`);
      return newId;
    });
    const command = inAid(aid, () => {
      const row = q.get('SELECT * FROM alliance_command WHERE id = ?', [id]);
      return row ? commandRow(row) : null;
    });
    V1.audit(req, 'command_create', `发布指令 #${id}「${title}」`, { allianceId: aid });
    V1.slog({ level: 'info', action: 'command.create', allianceId: aid, account: req.user.username,
      clientType: V1.clientType(req), detail: `#${id} ${priority}` });
    publish('command.v1.created', aid, { command });
    res.json({ ok: true, command });
  }));

  r.put('/commands/:id', wrap((req, res) => {
    const aid = req.cmdAid;
    if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '只有同盟管理可编辑指令', code: 'MANAGER_REQUIRED' });
    const id = Number(req.params.id);
    const b = req.body || {};
    const okEdit = inAid(aid, () => {
      const row = q.get('SELECT * FROM alliance_command WHERE id = ? AND alliance_id = ?', [id, aid]);
      if (!row) return null;
      if (row.status !== 'active') return { err: '已撤回或过期的指令不可编辑' };
      const title = b.title !== undefined ? cut(b.title, 120).trim() : row.title;
      const content = b.content !== undefined ? cut(b.content, 2000).trim() : row.content;
      const priority = PRIORITIES[b.priority] ? b.priority : row.priority;
      q.run('UPDATE alliance_command SET title=?,content=?,priority=?,due_at=?,updated_at=? WHERE id=?',
        [title, content, priority, b.dueAt !== undefined ? String(b.dueAt).slice(0, 30) : row.due_at, stamp(), id]);
      auditCmd(aid, id, 'update', req.user.nickname || req.user.username, '编辑指令');
      return { ok: true };
    });
    if (!okEdit) return res.status(404).json({ error: '指令不存在' });
    if (okEdit.err) return res.status(400).json({ error: okEdit.err });
    const command = inAid(aid, () => commandRow(q.get('SELECT * FROM alliance_command WHERE id = ?', [id])));
    publish('command.v1.updated', aid, { command });
    res.json({ ok: true, command });
  }));

  r.post('/commands/:id/revoke', wrap((req, res) => {
    const aid = req.cmdAid;
    if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '只有同盟管理可撤回指令', code: 'MANAGER_REQUIRED' });
    const id = Number(req.params.id);
    const done = inAid(aid, () => {
      const row = q.get('SELECT * FROM alliance_command WHERE id = ? AND alliance_id = ?', [id, aid]);
      if (!row) return null;
      q.run("UPDATE alliance_command SET status='revoked', revoked_by=?, revoked_at=?, updated_at=? WHERE id=?",
        [req.user.nickname || req.user.username || '', stamp(), stamp(), id]);
      auditCmd(aid, id, 'revoke', req.user.nickname || req.user.username, '撤回指令');
      return commandRow(q.get('SELECT * FROM alliance_command WHERE id = ?', [id]));
    });
    if (!done) return res.status(404).json({ error: '指令不存在' });
    V1.audit(req, 'command_revoke', `撤回指令 #${id}`, { allianceId: aid });
    publish('command.v1.revoked', aid, { command: done });
    res.json({ ok: true, command: done });
  }));

  /** 回执统计：已读/已执行/未响应成员清单 */
  r.get('/commands/:id/receipts', wrap((req, res) => {
    const aid = req.cmdAid;
    if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '回执看板仅同盟管理可见', code: 'MANAGER_REQUIRED' });
    const id = Number(req.params.id);
    const data = inAid(aid, () => {
      const cmd = q.get('SELECT * FROM alliance_command WHERE id = ? AND alliance_id = ?', [id, aid]);
      if (!cmd) return null;
      const receipts = receiptsOf(aid, id);
      const members = membersOf(aid);
      const byName = new Map();
      receipts.forEach(x => byName.set(String(x.userName), x));
      const noResponse = members.filter(m => !byName.has(String(m.member_name)) ||
        byName.get(String(m.member_name)).status === 'unread').map(m => String(m.member_name));
      return {
        command: commandRow(cmd), receipts, memberCount: members.length, noResponse,
        stats: {
          total: members.length, read: receipts.filter(x => x.status === 'read').length,
          executed: receipts.filter(x => x.status === 'executed').length,
          pending: noResponse.length
        }
      };
    });
    if (!data) return res.status(404).json({ error: '指令不存在' });
    res.json(Object.assign({ ok: true }, data));
  }));

  /** 成员标记已读 / 已执行 + 留言 */
  r.post('/commands/:id/receipt', wrap((req, res) => {
    const aid = req.cmdAid;
    const id = Number(req.params.id);
    const b = req.body || {};
    const status = String(b.status || 'read');
    if (!RECEIPT_STATUS[status] || status === 'unread') return res.status(400).json({ error: '回执状态不正确' });
    const feedback = cut(b.feedback, 500).trim();
    const result = inAid(aid, () => {
      const cmd = q.get('SELECT * FROM alliance_command WHERE id = ? AND alliance_id = ?', [id, aid]);
      if (!cmd) return { err: 404, msg: '指令不存在' };
      if (cmd.status !== 'active') return { err: 400, msg: '该指令已撤回或过期，不再接收回执' };
      const name = req.user.nickname || req.user.game_name || req.user.username || '';
      q.run(`INSERT INTO alliance_command_receipt (command_id,user_id,user_name,status,feedback,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?) ON CONFLICT(command_id,user_id) DO UPDATE SET
             status=excluded.status, feedback=excluded.feedback, updated_at=excluded.updated_at`,
        [id, Number(req.user.id), name, status, feedback, stamp(), stamp()]);
      auditCmd(aid, id, 'receipt.' + status, name, feedback || '');
      return { ok: true, receipt: receiptRow(q.get('SELECT * FROM alliance_command_receipt WHERE command_id=? AND user_id=?', [id, Number(req.user.id)])) };
    });
    if (result.err) return res.status(result.err).json({ error: result.msg });
    publish('command.v1.receipt', aid, { commandId: id, userId: Number(req.user.id), status, feedback });
    res.json(Object.assign({ ok: true }, result));
  }));

  /** 回执导出 CSV（增值扩展，基础指挥免费） */
  r.get('/commands/:id/export', wrap((req, res) => {
    const aid = req.cmdAid;
    if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '仅同盟管理可导出', code: 'MANAGER_REQUIRED' });
    const id = Number(req.params.id);
    const rows = inAid(aid, () => receiptsOf(aid, id));
    V1.audit(req, 'command_export', `导出指令 #${id} 回执`, { allianceId: aid });
    return V1.sendCsv(res, `指挥回执_${id}.csv`, V1.toCsv(rows, [
      { label: '成员', key: 'userName' }, { label: '状态', key: 'statusLabel' },
      { label: '反馈留言', key: 'feedback' }, { label: '回执时间', key: 'updatedAt' }
    ]));
  }));

  /** 指挥审计日志 */
  r.get('/audit', wrap((req, res) => {
    const aid = req.cmdAid;
    if (!V1.isManagerRole(req.user, aid)) return res.status(403).json({ error: '仅同盟管理可查看', code: 'MANAGER_REQUIRED' });
    const rows = inAid(aid, () => q.all('SELECT * FROM alliance_command_audit WHERE alliance_id = ? ORDER BY id DESC LIMIT 200', [aid]));
    res.json({ ok: true, items: rows.map(x => ({ id: Number(x.id), commandId: Number(x.command_id) || 0,
      action: x.action, actor: x.actor || '', detail: x.detail || '', createdAt: x.created_at || '' })) });
  }));

  return r;
}

module.exports = { init, makeRouter, verifyUpgrade, isCommandUpgrade, channelsOf, commandsOf,
  PRIORITIES, STATUSES, RECEIPT_STATUS, CHANNEL_KINDS, SYSTEM_CHANNELS };
