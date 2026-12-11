/* command.js — 联合指挥模块
 * ============================== 联合指挥 ==============================
 * 需求（2026-10-31）：
 *   1) 角色分两种：同盟指挥（管理员）/ 普通成员。
 *      只有指挥能发布指挥指令，成员不能发指挥消息。
 *   2) 指挥发布：消息 + 游戏地块坐标 + 备注；可选「集火」（带地块和时间）/
 *      「驻守」（带地块）/ 勾选紧急提醒。消息推送到本同盟全部成员。
 *   3) 成员端：实时接收，区分已读未读；上报表单（敌情/被沦陷/集结完成/
 *      部队到达/其他 + 坐标 + 文字说明）；收到集火/驻守消息可点击「响应」。
 *   4) 指挥后台：集中查看所有成员上报，支持单独回复、按类型筛选。
 *
 * 技术要求：WebSocket 实时推送、同盟之间数据隔离、沿用现有登录、
 *           不引入外部聊天 SDK。
 *
 * 设计要点：
 *   - 同盟隔离：所有查询都带 alliance_id 过滤，且校验请求者确实是该同盟成员
 *     （features.isMember）；分盟成员向上盟发指令按 features.canCommand 判定。
 *   - 实时推送：复用 bus 事件总线 —— server.js 已经把 bus.subscribe 的事件
 *     广播给所有网页端 WS 连接。事件里带 alliance_id，前端按自己的同盟过滤，
 *     避免「同一条消息推给别的盟」。服务端再做一次同盟校验，避免越权读。
 *   - 会员闸门：联合指挥属高级同盟会员（tier 3/4/5）独占。服务端强校验，
 *     前端只做展示隐藏 —— 前端隐藏是体验，服务端拦截才是安全。
 */
const express = require('express');
const DB = require('./db');
const { q } = DB;
const features = require('./features');
const bus = require('./bus');

const router = express.Router();

/* ============================== 表结构 ============================== */
const TABLES = [
  /* 指挥指令：指挥发布，推送给全盟 */
  `CREATE TABLE IF NOT EXISTS command_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    kind TEXT DEFAULT 'focus',        -- focus 集火 | garrison 驻守 | notice 通知
    title TEXT,
    content TEXT,
    coord TEXT,                       -- 地块坐标文本（用户填的原文）
    x_coord INTEGER,                  -- 结构化坐标（用户填了数字就解析）
    y_coord INTEGER,
    meet_at TEXT,                     -- 集火约定时间
    urgent INTEGER DEFAULT 0,         -- 紧急提醒
    created_by INTEGER,                -- 发布人 user.id
    created_by_name TEXT,
    created_at TEXT,
    expires_at TEXT                    -- 到期后前端自动淡出（可选）
  )`,
  /* 成员上报表 */
  `CREATE TABLE IF NOT EXISTS command_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    order_id INTEGER,                 -- 关联的指挥指令（可空）
    type TEXT DEFAULT 'other',        -- enemy 敌情 | fallen 被沦陷 | assembled 集结完成
                                        -- | arrived 部队到达 | other 其他
    coord TEXT,
    x_coord INTEGER,
    y_coord INTEGER,
    content TEXT,
    created_by INTEGER,
    created_by_name TEXT,
    created_at TEXT,
    reply_content TEXT,               -- 指挥的回复
    reply_by_name TEXT,
    replied_at TEXT
  )`,
  /* 已读记录：一条指令 × 一个成员 = 一行 */
  `CREATE TABLE IF NOT EXISTS command_reads (
    order_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    alliance_id INTEGER NOT NULL,
    read_at TEXT,
    PRIMARY KEY (order_id, user_id)
  )`,
  /* 响应记录：成员对集火/驻守的响应 */
  `CREATE TABLE IF NOT EXISTS command_responses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    alliance_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    user_name TEXT,
    action TEXT DEFAULT 'respond',     -- respond 响应 | goto 前往
    note TEXT,
    created_at TEXT
  )`,
  /* 指令地块明细：一条指令可带多块地（驻守安排多块 / 预备进攻多块各设时间 / 集火多目标）
     每块地可单独带约定时间（预备进攻要求各设时间） */
  `CREATE TABLE IF NOT EXISTS command_order_points (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    alliance_id INTEGER NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    coord TEXT,
    x_coord INTEGER,
    y_coord INTEGER,
    meet_at TEXT,                       -- 该块地的约定时间（可为 HH:MM 或 HH:MM:SS 卡秒）
    meet_at_sec TEXT,                   -- 秒级时间（卡秒），形如 20:05:30
    note TEXT,                          -- 该块地的备注（如「主队先上」「二队接替」）
    created_at TEXT
  )`,
];

function init() {
  for (const sql of TABLES) {
    try { q.run(sql); } catch (e) { console.warn('[command] 建表失败:', e && e.message); }
  }
  try { q.run('ALTER TABLE command_orders ADD COLUMN expires_at TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE command_reports ADD COLUMN reply_content TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE command_reports ADD COLUMN reply_by_name TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE command_reports ADD COLUMN replied_at TEXT'); } catch (e) {}
  // 联合指挥改版：集火可卡秒（秒级时间）+ 多块地
  try { q.run('ALTER TABLE command_orders ADD COLUMN meet_at_sec TEXT'); } catch (e) {}
  try { q.run('ALTER TABLE command_orders ADD COLUMN points_count INTEGER DEFAULT 0'); } catch (e) {}
  // command_order_points 是新表，但同名老表可能缺 meet_at_sec（各同盟库由 COLUMN_ADDITIONS 补）
  try { q.run('ALTER TABLE command_order_points ADD COLUMN meet_at_sec TEXT'); } catch (e) {}
  try { q.run('CREATE INDEX IF NOT EXISTS idx_cmd_points_order ON command_order_points(order_id)'); } catch (e) {}
}

/* ============================== 工具 ============================== */
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

function wrap(fn) {
  return (req, res) => {
    try { fn(req, res); }
    catch (e) {
      console.error('[command] 接口异常:', e && e.stack);
      if (!res.headersSent) res.status(500).json({ error: (e && e.message) || '服务器内部错误' });
    }
  };
}

/* 执世级独占：3 执世·专属 / 5 执世·站长签发（4 掌幕·测试不含） */
const ADVANCED_TIERS = new Set([3, 5]);
function isAdvanced(user) {
  return ADVANCED_TIERS.has(Number(features.tierOf(user)) || 0);
}

/** 会员闸门：不是高级同盟会员 → 403 */
function requireAdvanced(req, res, next) {
  if (!req.user) return res.status(401).json({ error: '请先登录' });
  if (!isAdvanced(req.user)) {
    return res.status(403).json({
      error: '联合指挥为「执世 · 专属」专属功能',
      needTier: 3,
      tier: features.tierOf(req.user) || 0,
      tierLabel: features.tierLabel(features.tierOf(req.user) || 0),
    });
  }
  next();
}

/**
 * 取请求者所属同盟 ID，并校验他确实是该同盟成员。
 * 分盟成员向上盟发指令是允许的（canCommand 会向上级组织首领代管）。
 */
function myAlliance(req, res) {
  const aid = Number(req.user && req.user.alliance_id) || 0;
  if (!aid) {
    res.status(400).json({ error: '你还没有绑定同盟，请先在「个人资料」里绑定同盟' });
    return null;
  }
  return aid;
}

/** 坐标解析："500,600" / "500 600" / "X500 Y600" → { x, y } */
function parseCoord(text) {
  if (text === undefined || text === null) return { x: null, y: null, raw: '' };
  const raw = String(text).trim();
  if (!raw) return { x: null, y: null, raw: '' };
  // 允许 "500,600" / "500，600" / "500 600" / "X500 Y600" / "(500,600)"
  const cleaned = raw.replace(/[()（）\[\]]/g, ' ').replace(/[xXYyY坐标]/g, ' ');
  const nums = cleaned.match(/-?\d+/g);
  if (!nums || nums.length < 2) return { x: null, y: null, raw };
  const x = Number(nums[0]);
  const y = Number(nums[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: null, y: null, raw };
  return { x, y, raw };
}

/* ============================== 常量 ============================== */
// 联合指挥改版：focus 集火（可卡秒）/ garrison 驻守安排（多块地）/ prep 预备进攻（多块地各设时间）/ notice 通知
const ORDER_KINDS = new Set(['focus', 'garrison', 'prep', 'notice']);
const REPORT_TYPES = new Set(['enemy', 'fallen', 'assembled', 'arrived', 'other']);

const KIND_TEXT = { focus: '集火', garrison: '驻守安排', prep: '预备进攻', notice: '通知' };
const TYPE_TEXT = {
  enemy: '敌情', fallen: '被沦陷', assembled: '集结完成',
  arrived: '部队到达', other: '其他',
};

/* 需要「多块地」的指令类型：驻守安排 / 预备进攻（每块可各设时间） */
const MULTI_POINT_KINDS = new Set(['garrison', 'prep']);

/**
 * 规范化时间：支持 "HH:MM" 与 "HH:MM:SS"（秒级＝卡秒）。
 * 返回 { text, sec }：text 为原样文本，sec 为 HH:MM:SS 或空串。
 * 例：'21:30' → {text:'21:30', sec:''}；'21:30:05' → {text:'21:30', sec:'21:30:05'}
 */
function normalizeTiming(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!s) return { text: '', sec: '' };
  const m = /^(\d{1,2})[:：](\d{1,2})(?:[:：](\d{1,2}))?$/.exec(s);
  if (m) {
    const h = Number(m[1]), mi = Number(m[2]), se = m[3] === undefined ? null : Number(m[3]);
    const text = (h < 24 && mi < 60 && (se === null || se < 60))
      ? String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0')
      : s;
    const sec = (h < 24 && mi < 60 && se !== null && se < 60)
      ? String(h).padStart(2, '0') + ':' + String(mi).padStart(2, '0') + ':' + String(se).padStart(2, '0')
      : '';
    return { text, sec };
  }
  return { text: s, sec: '' };
}

/**
 * 规范化指令地块明细：接受 [{coord, meetAt, note}]，解析坐标与时间。
 * 最多 20 块；每块至少要有坐标文本或备注。
 */
function normalizePoints(list, max) {
  const out = [];
  const arr = Array.isArray(list) ? list : [];
  for (const it of arr) {
    if (!it || typeof it !== 'object') continue;
    const coordRaw = String(it.coord || it.coordText || '').trim().slice(0, 60);
    const note = String(it.note || '').trim().slice(0, 200);
    const tm = normalizeTiming(it.meetAt || it.meet_at || it.time);
    const tmSec = normalizeTiming(it.meetAtSec || it.meet_at_sec);
    const tmText = tmSec.sec ? tmSec.text : tm.text;
    const tmSecText = tmSec.sec || tm.sec;
    if (!coordRaw && !note) continue;
    const pc = parseCoord(coordRaw);
    out.push({
      coord: coordRaw || pc.raw,
      x: pc.x,
      y: pc.y,
      meetAt: tmText,
      meetAtSec: tmSecText,
      note,
    });
    if (out.length >= (max || 20)) break;
  }
  return out;
}

/* ============================== 实时推送 ============================== */
/**
 * 通过站内事件总线广播。server.js 已经把 bus.subscribe 的事件转给所有网页端 WS。
 * 事件里必须带 alliance_id，前端按自己的同盟过滤。
 */
function publish(evt) {
  try { bus.publish(Object.assign({ source: 'command' }, evt)); }
  catch (e) { console.warn('[command] 推送失败:', e && e.message); }
}

/* ============================== 查询 ============================== */
function pointRow(p) {
  return {
    id: p.id,
    seq: Number(p.seq) || 0,
    coord: p.coord || '',
    xCoord: p.x_coord === null || p.x_coord === undefined ? null : Number(p.x_coord),
    yCoord: p.y_coord === null || p.y_coord === undefined ? null : Number(p.y_coord),
    meetAt: p.meet_at || '',
    meetAtSec: p.meet_at_sec || '',
    note: p.note || '',
    hasCoord: p.x_coord !== null && p.x_coord !== undefined && p.y_coord !== null && p.y_coord !== undefined,
  };
}

/** 一次性把一批指令的地块明细取出来挂到 map（避免 N+1 查询） */
function attachPoints(rows) {
  const map = {};
  if (!rows.length) return map;
  const ids = rows.map(r => r.id);
  const ph = ids.map(() => '?').join(',');
  let pts = [];
  try {
    pts = q.all(
      `SELECT * FROM command_order_points WHERE order_id IN (${ph}) ORDER BY order_id, seq, id`, ...ids);
  } catch (e) { pts = []; }
  for (const p of pts) {
    if (!map[p.order_id]) map[p.order_id] = [];
    map[p.order_id].push(pointRow(p));
  }
  return map;
}

function orderRow(r, userId, points) {
  return {
    id: r.id,
    allianceId: r.alliance_id,
    kind: r.kind,
    kindText: KIND_TEXT[r.kind] || r.kind,
    title: r.title || '',
    content: r.content || '',
    coord: r.coord || '',
    xCoord: r.x_coord === null || r.x_coord === undefined ? null : Number(r.x_coord),
    yCoord: r.y_coord === null || r.y_coord === undefined ? null : Number(r.y_coord),
    meetAt: r.meet_at || '',
    meetAtSec: r.meet_at_sec || '',
    urgent: !!r.urgent,
    createdBy: r.created_by,
    createdByName: r.created_by_name || '',
    createdAt: r.created_at,
    read: !!r.read_at,
    responses: Number(r.resp_count || 0),
    responseCount: Number(r.resp_count || 0),
    hasCoord: r.x_coord !== null && r.x_coord !== undefined && r.y_coord !== null && r.y_coord !== undefined,
    // 联合指挥改版：多块地明细（驻守多块 / 预备进攻多块各设时间 / 集火多目标）
    points: Array.isArray(points) ? points : [],
    pointsCount: Array.isArray(points) ? points.length : (Number(r.points_count) || 0),
    multiPoint: MULTI_POINT_KINDS.has(r.kind),
  };
}

function reportRow(r) {
  return {
    id: r.id,
    allianceId: r.alliance_id,
    orderId: r.order_id,
    type: r.type,
    typeText: TYPE_TEXT[r.type] || r.type,
    coord: r.coord || '',
    xCoord: r.x_coord === null || r.x_coord === undefined ? null : Number(r.x_coord),
    yCoord: r.y_coord === null || r.y_coord === undefined ? null : Number(r.y_coord),
    content: r.content || '',
    createdBy: r.created_by,
    createdByName: r.created_by_name || '',
    createdAt: r.created_at,
    replyContent: r.reply_content || '',
    replyByName: r.reply_by_name || '',
    repliedAt: r.replied_at || '',
    hasReply: !!r.reply_content,
  };
}

/* ============================== 路由 ============================== */

/* 初始化（在 server.js 启动时调用） */
router.get('/command/init', features.requireAuth, requireAdvanced, wrap((req, res) => {
  // 🔴 init 是页面加载时的自动请求，未绑同盟属于可引导的业务状态，
  //    返回 200 + noAlliance，别用 400 —— 否则三端每次打开页面都会报错。
  const aid = Number(req.user && req.user.alliance_id) || 0;
  if (!aid) {
    return res.json({
      alliance: null, allianceId: 0, noAlliance: true, canCommand: false,
      myName: features.selfName(req.user) || (req.user.nickname || ''),
      orderKinds: Object.keys(KIND_TEXT).map(k => ({ key: k, text: KIND_TEXT[k] })),
      reportTypes: Object.keys(TYPE_TEXT).map(k => ({ key: k, text: TYPE_TEXT[k] })),
      advanced: true,
      tier: features.tierOf(req.user) || 0,
      tierLabel: features.tierLabel(features.tierOf(req.user) || 0),
    });
  }
  const alliance = features.allianceById(aid);
  const canCmd = features.canCommand(req.user, aid);
  res.json({
    alliance: alliance ? { id: alliance.id, name: alliance.name } : null,
    allianceId: aid,
    canCommand: canCmd,
    myName: features.selfName(req.user) || (req.user.nickname || ''),
    orderKinds: Object.keys(KIND_TEXT).map(k => ({ key: k, text: KIND_TEXT[k] })),
    reportTypes: Object.keys(TYPE_TEXT).map(k => ({ key: k, text: TYPE_TEXT[k] })),
    advanced: true,
    tier: features.tierOf(req.user) || 0,
    tierLabel: features.tierLabel(features.tierOf(req.user) || 0),
  });
}));

/* 指令列表：指挥看到全部（含自己的已读状态），成员也看到全部（同盟共享） */
router.get('/command/orders', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const rows = q.all(
    `SELECT o.*, (SELECT read_at FROM command_reads r WHERE r.order_id = o.id AND r.user_id = ?) AS read_at,
            (SELECT COUNT(*) FROM command_responses p WHERE p.order_id = o.id) AS resp_count
       FROM command_orders o
      WHERE o.alliance_id = ?
      ORDER BY o.id DESC LIMIT ?`,
    req.user.id, aid, limit);
  const pm = attachPoints(rows);
  res.json({
    allianceId: aid,
    canCommand: features.canCommand(req.user, aid),
    orders: rows.map(r => orderRow(r, req.user.id, pm[r.id])),
  });
}));

/* 发布指令：只有指挥能发 */
router.post('/command/orders', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  if (!features.canCommand(req.user, aid)) {
    return res.status(403).json({ error: '只有同盟指挥可以发布指挥指令' });
  }
  const b = req.body || {};
  const kind = ORDER_KINDS.has(b.kind) ? b.kind : 'notice';
  const title = String(b.title || '').trim().slice(0, 80);
  const content = String(b.content || '').trim().slice(0, 2000);
  const coordRaw = String(b.coord || '').trim().slice(0, 60);
  // 卡秒：优先用显式传入的 meetAtSec（HH:MM:SS），否则从 meetAt 推导
  const tm = normalizeTiming(b.meetAt || b.meet_at || b.time);
  const tmSec = normalizeTiming(b.meetAtSec || b.meet_at_sec);
  const meetAt = tmSec.sec ? tmSec.text : tm.text;
  const meetAtSec = tmSec.sec || tm.sec;
  const urgent = b.urgent ? 1 : 0;

  // 联合指挥改版：多块地（驻守安排多块 / 预备进攻多块各设时间）
  let points = normalizePoints(b.points || b.lands, 20);
  // 没给 points 时，主坐标也算一块（兼容旧调用）
  if (!points.length && coordRaw) {
    const pc0 = parseCoord(coordRaw);
    points = [{ coord: coordRaw || pc0.raw, x: pc0.x, y: pc0.y, meetAt, meetAtSec, note: '' }];
  }

  if (!title && !content && !points.length) return res.status(400).json({ error: '请填写指挥内容' });
  // 驻守安排 / 预备进攻：必须给出至少一块地
  if (MULTI_POINT_KINDS.has(kind) && !points.length) {
    return res.status(400).json({ error: kind === 'prep' ? '预备进攻请至少指定一块进攻地块' : '驻守安排请至少指定一块驻守地块' });
  }
  // 预备进攻：每块地各设时间（缺时间的那块按主时间兜底；主时间也没有就报错）
  if (kind === 'prep') {
    for (const p of points) {
      if (!p.meetAt) { p.meetAt = meetAt; p.meetAtSec = meetAtSec; }
    }
    if (!points.some(p => p.meetAt)) {
      return res.status(400).json({ error: '预备进攻请为每块地设置约定时间' });
    }
  }
  const pc = parseCoord(coordRaw);
  const createdByName = features.selfName(req.user) || (req.user.nickname || req.user.username || '');

  // 主坐标/时间取第一块地，便于旧端（只认单坐标）继续显示
  const primaryCoord = points.length ? (points[0].coord || coordRaw) : coordRaw;
  const primaryPc = points.length && points[0].x !== null ? { x: points[0].x, y: points[0].y } : pc;

  q.run(
    `INSERT INTO command_orders (alliance_id,kind,title,content,coord,x_coord,y_coord,meet_at,meet_at_sec,urgent,created_by,created_by_name,created_at,points_count)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    aid, kind, title, content, primaryCoord, primaryPc.x, primaryPc.y,
    meetAt || (points[0] && points[0].meetAt) || '', meetAtSec || (points[0] && points[0].meetAtSec) || '',
    urgent, req.user.id, createdByName, now(), points.length);

  const id = Number(q.get('SELECT MAX(id) AS id FROM command_orders').id);

  // 地块明细落库
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    try {
      q.run(
        `INSERT INTO command_order_points (order_id,alliance_id,seq,coord,x_coord,y_coord,meet_at,meet_at_sec,note,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        id, aid, i + 1, p.coord || '', p.x, p.y, p.meetAt || '', p.meetAtSec || '', p.note || '', now());
    } catch (e) { /* 单块落库失败不影响指令本身 */ }
  }

  // 发布者自己算已读
  try {
    q.run('INSERT OR REPLACE INTO command_reads (order_id,user_id,alliance_id,read_at) VALUES (?,?,?,?)',
      id, req.user.id, aid, now());
  } catch (e) {}

  // 实时推送给本盟成员（含多块地明细，成员端直接渲染）
  publish({
    type: 'command.order',
    allianceId: aid,
    orderId: id,
    kind, urgent,
    title, content,
    coord: primaryCoord,
    xCoord: primaryPc.x, yCoord: primaryPc.y,
    meetAt,
    meetAtSec,
    points: points.map((p, i) => ({
      seq: i + 1, coord: p.coord || '', xCoord: p.x, yCoord: p.y,
      meetAt: p.meetAt || '', meetAtSec: p.meetAtSec || '', note: p.note || '',
    })),
    pointsCount: points.length,
    createdByName,
    createdAt: now(),
  });

  const fresh = q.get('SELECT * FROM command_orders WHERE id = ?', id);
  res.json({ ok: true, id, order: orderRow(fresh, req.user.id, points.map((p, i) => ({
    id: id + i, seq: i + 1, coord: p.coord, x_coord: p.x, y_coord: p.y,
    meet_at: p.meetAt, meet_at_sec: p.meetAtSec, note: p.note,
  }))) });
}));

/* 删除指令：只有指挥能删自己发的（或同盟指挥） */
router.delete('/command/orders/:id', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  if (!features.canCommand(req.user, aid)) {
    return res.status(403).json({ error: '只有同盟指挥可以删除指令' });
  }
  const id = Number(req.params.id);
  const row = q.get('SELECT * FROM command_orders WHERE id = ? AND alliance_id = ?', id, aid);
  if (!row) return res.status(404).json({ error: '指令不存在或不属于你的同盟' });
  q.run('DELETE FROM command_orders WHERE id = ?', id);
  q.run('DELETE FROM command_reads WHERE order_id = ?', id);
  q.run('DELETE FROM command_responses WHERE order_id = ?', id);
  try { q.run('DELETE FROM command_order_points WHERE order_id = ?', id); } catch (e) {}
  publish({ type: 'command.order.deleted', allianceId: aid, orderId: id });
  res.json({ ok: true });
}));

/* 标记已读 */
router.post('/command/orders/:id/read', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  const id = Number(req.params.id);
  const row = q.get('SELECT id FROM command_orders WHERE id = ? AND alliance_id = ?', id, aid);
  if (!row) return res.status(404).json({ error: '指令不存在或不属于你的同盟' });
  q.run('INSERT OR REPLACE INTO command_reads (order_id,user_id,alliance_id,read_at) VALUES (?,?,?,?)',
    id, req.user.id, aid, now());
  publish({ type: 'command.read', allianceId: aid, orderId: id, userId: req.user.id });
  res.json({ ok: true });
}));

/* 响应指令（集火/驻守的「我响应了」） */
router.post('/command/orders/:id/respond', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  const id = Number(req.params.id);
  const row = q.get('SELECT * FROM command_orders WHERE id = ? AND alliance_id = ?', id, aid);
  if (!row) return res.status(404).json({ error: '指令不存在或不属于你的同盟' });
  const name = features.selfName(req.user) || (req.user.nickname || req.user.username || '');
  const action = String((req.body && req.body.action) || 'respond') === 'goto' ? 'goto' : 'respond';
  const note = String((req.body && req.body.note) || '').trim().slice(0, 500);
  q.run('INSERT INTO command_responses (order_id,alliance_id,user_id,user_name,action,note,created_at) VALUES (?,?,?,?,?,?,?)',
    id, aid, req.user.id, name, action, note, now());
  // 响应即视为已读
  q.run('INSERT OR REPLACE INTO command_reads (order_id,user_id,alliance_id,read_at) VALUES (?,?,?,?)',
    id, req.user.id, aid, now());
  publish({
    type: 'command.response', allianceId: aid, orderId: id,
    userId: req.user.id, userName: name, action, note,
  });
  // 「前往」= 成员要在游戏地图上跳到该坐标。
  // 除了记一条响应，还要单独发一条 command.goto —— 数据端收到后
  // 在设备上执行「打开地图 → 点放大镜 → 填 X/Y → 点跳转」。
  //
  // 🔴 定向：事件里必须带 userId / gameName。同盟里可能有多个成员各跑一个数据端，
  //    如果只按同盟广播，全盟的数据端都会跳到同一个坐标 —— 那是灾难。
  //    数据端在 hello 里报自己的 gameName，服务端按 gameName 精确投递。
  if (action === 'goto') {
    const ord = q.get('SELECT x_coord, y_coord, coord, title FROM command_orders WHERE id = ?', id);
    const ox = ord ? ord.x_coord : null;
    const oy = ord ? ord.y_coord : null;
    let gx = null;
    let gy = null;
    if (ox !== null && ox !== undefined && oy !== null && oy !== undefined) {
      gx = Number(ox); gy = Number(oy);
    } else {
      // 指令没带结构化坐标 → 只能靠 note 里的 "X500 Y600"
      const m = /X\s*(\d+)\s*Y\s*(\d+)/i.exec(note || '');
      if (m) { gx = Number(m[1]); gy = Number(m[2]); }
    }
    if (gx !== null && gy !== null) {
      publish({
        type: 'command.goto', allianceId: aid, orderId: id,
        userId: req.user.id, userName: name,
        // 目标玩家的游戏名：数据端据此判断「这条是不是给我的」
        gameName: features.gameName(req.user) || name,
        x: gx, y: gy,
        title: ord ? (ord.title || '') : '',
        note,
      });
    }
  }
  res.json({ ok: true });
}));

/* 指令的响应明细（指挥看谁响应了） */
router.get('/command/orders/:id/responses', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  const id = Number(req.params.id);
  const row = q.get('SELECT id FROM command_orders WHERE id = ? AND alliance_id = ?', id, aid);
  if (!row) return res.status(404).json({ error: '指令不存在或不属于你的同盟' });
  const rows = q.all('SELECT * FROM command_responses WHERE order_id = ? ORDER BY id DESC', id);
  res.json({ responses: rows.map(r => ({
    id: r.id, userId: r.user_id, userName: r.user_name || '',
    action: r.action, note: r.note || '', createdAt: r.created_at,
  })) });
}));

/* ============================== 上报表单 ============================== */

/* 上报列表：指挥看全部；成员看自己的（+ 指挥回复过的自己的） */
router.get('/command/reports', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  const canCmd = features.canCommand(req.user, aid);
  const type = String(req.query.type || '').trim();
  const onlyUnreplied = String(req.query.unreplied || '') === '1';
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));

  const where = ['r.alliance_id = ?'];
  const args = [aid];
  if (!canCmd) {
    // 普通成员只能看自己上报的
    where.push('r.created_by = ?');
    args.push(req.user.id);
  }
  if (REPORT_TYPES.has(type)) { where.push('r.type = ?'); args.push(type); }
  if (onlyUnreplied) where.push("IFNULL(r.reply_content,'') = ''");

  const rows = q.all(
    `SELECT r.* FROM command_reports r WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT ?`,
    ...args, limit);

  // 统计：各类型总数（指挥看全盟，成员看自己的）
  const statWhere = canCmd ? 'alliance_id = ?' : 'alliance_id = ? AND created_by = ?';
  const statArgs = canCmd ? [aid] : [aid, req.user.id];
  const statRows = q.all(`SELECT type, COUNT(*) AS n FROM command_reports WHERE ${statWhere} GROUP BY type`, ...statArgs);
  const stats = {};
  Object.keys(TYPE_TEXT).forEach(k => { stats[k] = 0; });
  statRows.forEach(r => { stats[r.type] = Number(r.n); });

  res.json({
    allianceId: aid,
    canCommand: canCmd,
    reports: rows.map(reportRow),
    stats,
    total: Object.values(stats).reduce((a, b) => a + b, 0),
    unreplied: q.get(
      `SELECT COUNT(*) AS n FROM command_reports WHERE ${statWhere} AND IFNULL(reply_content,'') = ''`,
      ...statArgs).n,
  });
}));

/* 提交上报 */
router.post('/command/reports', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  const b = req.body || {};
  const type = REPORT_TYPES.has(b.type) ? b.type : 'other';
  const content = String(b.content || '').trim().slice(0, 2000);
  const coordRaw = String(b.coord || '').trim().slice(0, 60);
  const orderId = Number(b.orderId) || null;
  if (!content && !coordRaw) {
    return res.status(400).json({ error: '请填写坐标或文字说明' });
  }
  // 关联的指令必须属于本盟
  if (orderId) {
    const o = q.get('SELECT id FROM command_orders WHERE id = ? AND alliance_id = ?', orderId, aid);
    if (!o) return res.status(400).json({ error: '关联的指挥指令不存在' });
  }
  const pc = parseCoord(coordRaw);
  const name = features.selfName(req.user) || (req.user.nickname || req.user.username || '');

  q.run(
    `INSERT INTO command_reports (alliance_id,order_id,type,coord,x_coord,y_coord,content,created_by,created_by_name,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    aid, orderId, type, coordRaw || pc.raw, pc.x, pc.y, content, req.user.id, name, now());
  const id = Number(q.get('SELECT MAX(id) AS id FROM command_reports').id);

  publish({
    type: 'command.report',
    allianceId: aid,
    reportId: id,
    orderId,
    reportType: type,
    coord: coordRaw || pc.raw,
    xCoord: pc.x, yCoord: pc.y,
    content,
    userId: req.user.id,
    userName: name,
    createdAt: now(),
  });

  res.json({ ok: true, id, report: reportRow(q.get('SELECT * FROM command_reports WHERE id = ?', id)) });
}));

/* 指挥回复某条上报 */
router.post('/command/reports/:id/reply', features.requireAuth, requireAdvanced, wrap((req, res) => {
  const aid = myAlliance(req, res);
  if (!aid) return;
  if (!features.canCommand(req.user, aid)) {
    return res.status(403).json({ error: '只有同盟指挥可以回复上报' });
  }
  const id = Number(req.params.id);
  const row = q.get('SELECT * FROM command_reports WHERE id = ? AND alliance_id = ?', id, aid);
  if (!row) return res.status(404).json({ error: '上报不存在或不属于你的同盟' });
  const reply = String((req.body && req.body.reply) || '').trim().slice(0, 1000);
  if (!reply) return res.status(400).json({ error: '回复内容不能为空' });
  const byName = features.selfName(req.user) || (req.user.nickname || req.user.username || '');
  q.run('UPDATE command_reports SET reply_content = ?, reply_by_name = ?, replied_at = ? WHERE id = ?',
    reply, byName, now(), id);
  publish({
    type: 'command.reply',
    allianceId: aid,
    reportId: id,
    orderId: row.order_id,
    reply,
    replyByName: byName,
    toUserId: row.created_by,
  });
  res.json({ ok: true, report: reportRow(q.get('SELECT * FROM command_reports WHERE id = ?', id)) });
}));

/* ============================== 个人数据 ============================== */
/**
 * 个人面板：赛季武勋总计 / 赛季翻地总计 / 赛季攻城总计（来自考勤）/ 本赛季积分。
 * 数据口径与网页端「成员档案 / 数据看板」完全一致，避免两处算法漂移。
 */
router.get('/command/my-stats', features.requireAuth, wrap((req, res) => {
  const aid = Number(req.user && req.user.alliance_id) || 0;
  const name = features.selfName(req.user) || (req.user.nickname || req.user.username || '');
  if (!aid) return res.json({ ok: true, empty: true, name, allianceId: 0, stats: null });
  if (!name) {
    return res.status(400).json({ error: '你的账号还没绑定游戏角色名，无法统计个人数据' });
  }

  const rows = features.deriveMemberStats(aid);
  const mine = rows.find(r => r.name === name) || null;
  const cfg = q.get('SELECT * FROM alliance_contribution_config WHERE alliance_id = ?', aid)
    || { flip_score: 0.15, wu_score: 1 };
  const flipScore = Number(cfg.flip_score) || 0.15;
  const wuScore = Number(cfg.wu_score) || 1;

  const wu = Number(mine && mine.seasonWu) || 0;
  const flipped = Number(mine && mine.seasonFlipped) || 0;
  // 攻城总计来自考勤（siege_daily_stats）
  const siege = Number(mine && mine.siegeCount) || 0;
  const road = Number(mine && mine.roadTasks) || 0;
  const score = Math.round((flipped * flipScore + wu / 10000 * wuScore) * 100) / 100;

  // 同盟排名
  const ranked = rows.map(r => ({
    name: r.name,
    score: Math.round((Number(r.seasonFlipped || 0) * flipScore + Number(r.seasonWu || 0) / 10000 * wuScore) * 100) / 100,
    wu: Number(r.seasonWu) || 0,
    flipped: Number(r.seasonFlipped) || 0,
  })).sort((a, b) => b.score - a.score);
  const rankIdx = ranked.findIndex(r => r.name === name);
  const rank = rankIdx >= 0 ? rankIdx + 1 : 0;

  res.json({
    ok: true,
    empty: false,
    name,
    allianceId: aid,
    allianceName: (features.allianceById(aid) || {}).name || '',
    seasonStart: features.seasonStart(),
    stats: {
      wu, flipped, siege, road,
      score,
      rank,
      memberCount: rows.length,
      // 换算成"万"方便阅读
      wuWan: Math.round(wu / 100) / 100,
    },
    config: { flipScore, wuScore },
    // 排行榜（给个人面板做个小榜单）
    top: ranked.slice(0, 20),
  });
}));

/* ============================== 导出 ============================== */
exports.router = router;
exports.init = init;
exports.publish = publish;
exports.isAdvanced = isAdvanced;
exports.parseCoord = parseCoord;
exports.KIND_TEXT = KIND_TEXT;
exports.TYPE_TEXT = TYPE_TEXT;
