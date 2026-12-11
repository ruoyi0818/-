/* channel.js — 联合指挥「频道模式」（2026-11-09）
 * ==================================================================
 * 取代旧 command（表单式指令/上报）与 commandV2（单频道指令列表）两套体系，
 * 统一为频道：频道号+密码进入、允许跨盟、管理审核与踢人、频道级权限。
 *
 * 落库：
 *   主库 channel_index        频道号 → 同盟ID/频道ID（跨盟加入的唯一入口，全局唯一）
 *   同盟库 alliance_command_channel  扩展列（频道号/类型/父子/status/过期/config/密码/可见范围）
 *   同盟库 channel_member / channel_message / channel_board / channel_audit / channel_meta
 *   全部同盟表已登记 db.js 的 ALLIANCE_TABLES + COLUMN_ADDITIONS。
 *
 * 通信：新增 WS 路径 /channel（握手只校验登录，不强校验盟属 → 支持跨盟订阅），
 *       客户端发 {type:'channel.subscribe', channelIds:[...]}，服务端按连接订阅集合定向推送。
 *       bus 事件 channel.msg / channel.notice / channel.member_change / channel.state。
 *
 * 定稿参数：常驻/私有消息保留 60 天；临时频道到期直接删除（到期前 3 天/1 天提醒）；
 *           独立令牌桶 60 条/分钟（uid×频道，不进 guard 全局封禁）；
 *           私有/临时/@全体/强制静音需 tier≥3；其余基础能力免费。
 */
const express = require('express');
const GOV = require('./governance');
const crypto = require('crypto');
const jobs = require('./job_slices');
const DB = require('./db');
const { q } = DB;
// 显式切库（q 只有 run/get/all，runA/getA/allA 是 db.js 模块级导出）
const runA = DB.runA, getA = DB.getA, allA = DB.allA;
const features = require('./features');
const bus = require('./bus');
const V1 = require('./v1_core');

const wrap = V1.wrap;
const stamp = V1.stamp;
const cut = V1.cut;

const RETAIN_DAYS = 60;
const MSG_LIMIT_PER_MIN = 60;
const TYPES = {
  main: { prefix: 'MAIN', label: '指挥主频道', group: '常驻', adv: false },
  war: { prefix: 'WAR', label: '战区频道', group: '常驻', adv: false },
  tmp: { prefix: 'TMP', label: '任务临时频道', group: '临时', adv: true },
  pri: { prefix: 'PRI', label: '私聊/小组频道', group: '私有', adv: true }
};
const ROLES = { owner: '建立者', manager: '管理', observer: '观察员', member: '成员', blocked: '黑名单' };
const MSG_TYPES = { text: '普通消息', command: '指挥指令', point: '点位卡片', report: '战报上报', notice: '系统通知' };
const VISIBILITY = { members: '仅频道成员', owner: '盟主可见', admin: '站长可见', private: '完全私密' };

/* ============================== 工具 ============================== */
function inAid(aid, fn) { return DB.allianceCtx.run({ aid: Number(aid) || 0 }, fn); }
function nowSec() { return Math.floor(Date.now() / 1000); }
function isoAt(sec) { return new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 19); }
function daysAfter(d) { return isoAt(nowSec() + Number(d || 0) * 86400); }
function parseJson(s, fb) { try { return JSON.parse(s || '') || fb; } catch (e) { return fb; } }
function hashPwd(pwd) {
  const salt = crypto.randomBytes(8).toString('hex');
  return salt + ':' + crypto.createHash('sha256').update(salt + '|' + String(pwd)).digest('hex');
}
function checkPwd(pwd, stored) {
  if (!stored) return true;
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const mine = crypto.createHash('sha256').update(salt + '|' + String(pwd || '')).digest('hex');
  return mine.length === hash.length && crypto.timingSafeEqual(Buffer.from(mine), Buffer.from(hash));
}
function randNo(n) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const b = crypto.randomBytes(n);
  for (let i = 0; i < n; i++) s += abc[b[i] % abc.length];
  return s;
}
function newChannelNo(type) {
  const t = TYPES[type] || TYPES.main;
  return 'CH-' + t.prefix + '-' + randNo(6);
}
function audit(aid, channelId, req, action, detail) {
  try {
    runA(aid, `INSERT INTO channel_audit (channel_id,action,actor,actor_id,detail,created_at) VALUES (?,?,?,?,?,?)`,
      [Number(channelId) || 0, action, String((req.user && (req.user.nickname || req.user.username)) || 'system'),
        Number(req.user && req.user.id) || 0, cut(detail, 300), stamp()]);
  } catch (e) { /* 审计失败不阻断业务 */ }
}
function tierOf(req) { return features.tierOf(req.user || {}) || 0; }
/** 站长常不归属任何同盟（生产现状）：允许 ?allianceId= / body.allianceId 显式指定，
 *  未提供时回退到第一个同盟；普通成员严格锁在自己所属同盟。与 v1-plus targetAid 同口径。 */
function resolveAid(req) {
  const own = Number(req.user && req.user.alliance_id) || 0;
  const want = Number((req.query && req.query.allianceId) || (req.body && req.body.allianceId) || 0);
  // 站长显式指定的同盟优先于自身归属，便于跨盟巡检与灰度验证
  if (V1.isSiteAdmin(req.user) && want) return want;
  if (own) return own;
  if (!V1.isSiteAdmin(req.user)) return 0;
  if (want) return want;
  const first = q.get('SELECT id FROM alliances ORDER BY id ASC LIMIT 1');
  return Number(first && first.id) || 0;
}
function requireAdv(req, res) {
  // 执世级（3 专属 / 5 站长签发）；tier 4 已降为掌幕·测试，不再算执世
  if (features.isEliteTier(tierOf(req))) return true;
  res.status(403).json({ error: '该能力需要「执世 · 专属」', needTier: 3, tier: tierOf(req) });
  return false;
}
function publish(type, aid, channelId, payload, opts) {
  if (!GOV.channelOn() || !GOV.wsOn()) return;   // 发布治理：总开关 + WS 灰度
  // 各同盟库的频道 id 各自从 1 开始，会重复；带上全局唯一频道号作为订阅键
  const idx = q.get('SELECT channel_no FROM channel_index WHERE alliance_id = ? AND channel_id = ?',
    [Number(aid) || 0, Number(channelId) || 0]);
  bus.publish(Object.assign({ type, allianceId: Number(aid) || 0, channelId: Number(channelId) || 0,
    channelNo: idx ? idx.channel_no : '', toAllClients: false }, payload || {}, opts || {}));
}

/* ============================== 建表 ============================== */
function init() {
  // 主库：全局频道号索引（不在 ALLIANCE_TABLES，只落主库）
  const MAIN_DDL = [
    `CREATE TABLE IF NOT EXISTS channel_index (
      channel_no TEXT PRIMARY KEY,
      alliance_id INTEGER NOT NULL,
      channel_id INTEGER NOT NULL,
      channel_type TEXT,
      created_at TEXT
    )`
  ];
  // 同盟库：新表（主库先建 schema，同盟库首次载入时 copySchemaFromMain 复制）
  const A_DDL = [
    `CREATE TABLE IF NOT EXISTS channel_member (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      user_name TEXT,
      game_name TEXT,
      game_id TEXT,
      role TEXT NOT NULL DEFAULT 'member',
      status TEXT NOT NULL DEFAULT 'active',
      source_aid INTEGER,
      muted INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      joined_at TEXT,
      UNIQUE(channel_id, user_id)
    )`,
    `CREATE INDEX IF NOT EXISTS ix_cmember_ch ON channel_member(channel_id, status)`,
    `CREATE TABLE IF NOT EXISTS channel_message (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL,
      alliance_id INTEGER NOT NULL,
      sender_id INTEGER NOT NULL DEFAULT 0,
      sender_name TEXT,
      msg_type TEXT NOT NULL DEFAULT 'text',
      content TEXT,
      extra TEXT NOT NULL DEFAULT '{}',
      pinned INTEGER NOT NULL DEFAULT 0,
      highlight INTEGER NOT NULL DEFAULT 0,
      tag TEXT,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT,
      created_sec INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS ix_cmsg_ch ON channel_message(channel_id, created_sec DESC, id DESC)`,
    `CREATE TABLE IF NOT EXISTS channel_board (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'point',
      title TEXT,
      content TEXT,
      extra TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'todo',
      created_by TEXT,
      created_at TEXT,
      updated_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS ix_cboard_ch ON channel_board(channel_id, kind)`,
    `CREATE TABLE IF NOT EXISTS channel_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      actor TEXT,
      actor_id INTEGER,
      detail TEXT,
      created_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS channel_meta (
      key TEXT PRIMARY KEY,
      value TEXT
    )`
  ];
  // 主库也要有同盟表空壳（copySchemaFromMain 才能复制）
  for (const sql of MAIN_DDL.concat(A_DDL)) { try { q.run(sql); } catch (e) { /* 已存在 */ } }
  // 既有频道表补列（主库）；同盟库由 COLUMN_ADDITIONS 补
  const ADD = [
    ['channel_no', 'TEXT'], ['parent_id', 'INTEGER DEFAULT 0'], ['channel_type', "TEXT DEFAULT 'main'"],
    ['status', "TEXT DEFAULT 'enabled'"], ['expire_time', 'TEXT'], ['config', "TEXT DEFAULT '{}'"],
    ['password_hash', 'TEXT'], ['visibility', "TEXT DEFAULT 'members'"],
    ['created_by_uid', 'INTEGER'], ['owner_uid', 'INTEGER'], ['archived_at', 'TEXT'], ['deleted_at', 'TEXT']
  ];
  try {
    const cols = q.all('PRAGMA table_info(alliance_command_channel)').map(r => r.name);
    for (const [c, t] of ADD) if (!cols.includes(c)) q.run(`ALTER TABLE alliance_command_channel ADD COLUMN ${c} ${t}`);
  } catch (e) { /* 表不存在则跳过 */ }
  // 合规台账（主库）：导出留痕 / 内政截图按需拉取留痕，30 天自动清理
  q.run(`CREATE TABLE IF NOT EXISTS channel_export_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, channel_no TEXT, user_id INTEGER, user_name TEXT,
    msg_count INTEGER, bytes INTEGER, created_at TEXT, created_sec INTEGER)`);
  q.run(`CREATE TABLE IF NOT EXISTS channel_screenshot_pull (
    id INTEGER PRIMARY KEY AUTOINCREMENT, channel_no TEXT, manager_id INTEGER, target_uid INTEGER,
    created_at TEXT, created_sec INTEGER)`);
  q.run("CREATE UNIQUE INDEX IF NOT EXISTS ix_chan_no ON alliance_command_channel(channel_no)");
  q.run("CREATE INDEX IF NOT EXISTS ix_chan_idx_cid ON channel_index(channel_id)");
  startHousekeeping();
  console.log('[channel] 频道体系表就绪');
}

/* ============================== 频道号索引 ============================== */
function indexOfNo(no) {
  return q.get('SELECT * FROM channel_index WHERE channel_no = ?', String(no || '').trim().toUpperCase());
}
function putIndex(no, aid, channelId, type) {
  q.run('INSERT INTO channel_index (channel_no,alliance_id,channel_id,channel_type,created_at) VALUES (?,?,?,?,?) ' +
    'ON CONFLICT(channel_no) DO UPDATE SET alliance_id=excluded.alliance_id, channel_id=excluded.channel_id, channel_type=excluded.channel_type',
    [no, Number(aid), Number(channelId), type, stamp()]);
}
function uniqueNo(type) {
  for (let i = 0; i < 12; i++) {
    const no = newChannelNo(type);
    if (!indexOfNo(no)) return no;
  }
  return newChannelNo(type) + randNo(2);
}

/* ============================== 每盟初始化 / 迁移 ============================== */
function ensureAlliance(aid) {
  aid = Number(aid) || 0;
  if (!aid) return;
  const done = getA(aid, "SELECT value FROM channel_meta WHERE key = 'migrated_v1'");
  if (done) return;
  return inAid(aid, () => {
    // 1) 停用 4 个内置频道，按 4 类重建
    runA(aid, "UPDATE alliance_command_channel SET status='archived', archived_at=? WHERE IFNULL(builtin,0)=1 AND IFNULL(status,'')<>'archived'", [stamp()]);
    let mainId = getA(aid, "SELECT id FROM alliance_command_channel WHERE channel_type='main' AND IFNULL(status,'')<>'deleted' ORDER BY id LIMIT 1");
    if (!mainId) {
      runA(aid, `INSERT INTO alliance_command_channel (alliance_id,name,kind,enabled,sort,builtin,created_by,created_at,
        channel_no,parent_id,channel_type,status,expire_time,config,visibility,created_by_uid,owner_uid)
        VALUES (?,?,?,1,?,0,'system',?,?,0,'main','enabled',NULL,'{}','members',0,0)`,
        [aid, '指挥主频道', 'routine', 1, stamp(), 'CH-MAIN-' + randNo(6)]);
      mainId = getA(aid, 'SELECT id FROM alliance_command_channel ORDER BY id DESC LIMIT 1');
    }
    const mainChannelId = Number((mainId && mainId.id) || 0);
    const mainNo = String((getA(aid, 'SELECT channel_no FROM alliance_command_channel WHERE id = ?', mainChannelId) || {}).channel_no || '');
    if (mainNo) putIndex(mainNo, aid, mainChannelId, 'main');
    // 其余 3 类各建一个默认频道
    for (const [type, name] of [['war', '战区频道'], ['tmp', '任务临时频道'], ['pri', '私聊/小组频道']]) {
      const exist = getA(aid, 'SELECT id FROM alliance_command_channel WHERE channel_type = ? AND IFNULL(status,?)<>?', [type, '', 'deleted']);
      if (exist) continue;
      const no = uniqueNo(type);
      const exp = type === 'tmp' ? daysAfter(7) : null;
      runA(aid, `INSERT INTO alliance_command_channel (alliance_id,name,kind,enabled,sort,builtin,created_by,created_at,
        channel_no,parent_id,channel_type,status,expire_time,config,visibility,created_by_uid,owner_uid)
        VALUES (?,?,?,1,?,0,'system',?,?,0,?,'enabled',?,'{}',?,0,0)`,
        [aid, name, 'routine', TYPES[type] ? 2 : 3, stamp(), no, type, exp, type === 'pri' ? 'members' : 'members']);
      const row = getA(aid, 'SELECT id FROM alliance_command_channel WHERE channel_no = ?', no);
      if (row) putIndex(no, aid, row.id, type);
    }
    // 2) 历史数据全量迁移成频道消息（旧页 5 表 + v2 指令表）
    let moved = 0;
    const legacy = allA(aid, `SELECT id,title,content,coord,kind,meet_at,urgent,created_by_name,created_at FROM command_orders ORDER BY id ASC`);
    for (const r of legacy) {
      runA(aid, `INSERT INTO channel_message (channel_id,alliance_id,sender_id,sender_name,msg_type,content,extra,highlight,created_at,created_sec)
        VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [mainChannelId, aid, 0, r.created_by_name || '指挥', 'command',
          [r.title, r.content].filter(Boolean).join('：'),
          JSON.stringify({ legacy: 'command_order', id: r.id, kind: r.kind, coord: r.coord, meetAt: r.meet_at }),
          Number(r.urgent) ? 1 : 0, r.created_at || stamp(), toSec(r.created_at)]);
      moved++;
    }
    const reports = allA(aid, `SELECT id,created_by_name,type,content,coord,reply_content,created_at FROM command_reports ORDER BY id ASC`);
    for (const r of reports) {
      runA(aid, `INSERT INTO channel_message (channel_id,alliance_id,sender_id,sender_name,msg_type,content,extra,created_at,created_sec)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        [mainChannelId, aid, 0, r.created_by_name || '成员', 'report',
          [r.type, r.content].filter(Boolean).join('：'),
          JSON.stringify({ legacy: 'command_report', id: r.id, coord: r.coord, reply: r.reply_content }),
          r.created_at || stamp(), toSec(r.created_at)]);
      moved++;
    }
    const cmds = allA(aid, `SELECT id,channel_id,publisher_name,title,content,coord_text,x_coord,y_coord,priority,due_at,created_at,extra
      FROM alliance_command ORDER BY id ASC`);
    for (const r of cmds) {
      runA(aid, `INSERT INTO channel_message (channel_id,alliance_id,sender_id,sender_name,msg_type,content,extra,highlight,created_at,created_sec)
        VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [mainChannelId, aid, 0, r.publisher_name || '指挥', 'command',
          [r.title, r.content].filter(Boolean).join('：'),
          JSON.stringify({ legacy: 'alliance_command', id: r.id, oldChannelId: r.channel_id, priority: r.priority,
            dueAt: r.due_at, coord: r.coord_text, x: r.x_coord, y: r.y_coord, extra: parseJson(r.extra, {}) }),
          r.priority === 'urgent' ? 1 : 0, r.created_at || stamp(), toSec(r.created_at)]);
      moved++;
    }
    // 3) 旧内置频道成员不需要迁移：channel_member 由首次进入时按同盟角色自动推导
    runA(aid, "INSERT INTO channel_meta (key,value) VALUES ('migrated_v1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [String(moved)]);
    console.log(`[channel] 同盟 ${aid} 迁移完成，历史消息 ${moved} 条`);
  });
}
function toSec(s) {
  if (!s) return nowSec();
  const t = Date.parse(String(s).replace(' ', 'T') + (String(s).length <= 19 ? '+08:00' : ''));
  return Number.isFinite(t) ? Math.floor(t / 1000) : nowSec();
}

/* ============================== 频道读写 ============================== */
function rowOf(aid, id) {
  return getA(aid, 'SELECT * FROM alliance_command_channel WHERE id = ? AND IFNULL(deleted_at,?)=?', [Number(id), '', '']);
}
function channelDto(r) {
  const cfg = parseJson(r.config, {});
  return {
    id: Number(r.id), allianceId: Number(r.alliance_id), name: r.name,
    channelNo: r.channel_no || '', type: r.channel_type || 'main',
    typeLabel: (TYPES[r.channel_type] || TYPES.main).label,
    group: (TYPES[r.channel_type] || TYPES.main).group,
    parentId: Number(r.parent_id) || 0, status: r.status || 'enabled',
    expireTime: r.expire_time || null, retainDays: RETAIN_DAYS,
    hasPassword: !!r.password_hash, visibility: r.visibility || 'members',
    visibilityLabel: VISIBILITY[r.visibility] || r.visibility,
    wsEnabled: cfg.wsEnabled !== false, wsDisabled: cfg.wsDisabled === true,
    ownerUid: Number(r.owner_uid) || 0, builtin: !!Number(r.builtin),
    sort: Number(r.sort) || 0, createdAt: r.created_at
  };
}
function channelsOf(aid, u) {
  ensureAlliance(aid);
  const rows = allA(aid, "SELECT * FROM alliance_command_channel WHERE IFNULL(deleted_at,'')='' ORDER BY sort ASC, id ASC");
  const uid = Number(u && u.id) || 0;
  const out = [];
  for (const r of rows) {
    const c = channelDto(r);
    const mem = getA(aid, 'SELECT role,status,muted FROM channel_member WHERE channel_id = ? AND user_id = ?', [r.id, uid]);
    c.myRole = mem && mem.status === 'active' ? mem.role : (roleOfAlliance(u, aid, r) || 'member');
    c.myStatus = mem ? mem.status : 'none';
    c.muted = !!(mem && Number(mem.muted));
    c.canEnter = c.myRole !== 'blocked' && r.status !== 'deleted';
    // 完全私密的频道：非成员连名字都不列（站长也不列）
    if (r.visibility === 'private' && c.myStatus !== 'active' && Number(r.owner_uid) !== uid) continue;
    if (r.status === 'archived' && c.myStatus !== 'active' && Number(r.owner_uid) !== uid) continue;
    out.push(c);
  }
  return out;
}
/** 本盟成员按同盟等级推导频道角色；跨盟用户默认成员 */
function roleOfAlliance(u, aid, ch) {
  if (!u) return 'member';
  const uid = Number(u.id) || 0;
  if (Number(ch.owner_uid) === uid) return 'owner';
  if (u.platform_role === '站长') return 'manager';
  const own = Number(u.alliance_id) || 0;
  if (own !== Number(aid)) return 'member';           // 跨盟
  try {
    if (V1.isManagerRole(u, aid)) return 'manager';
  } catch (e) { /* 回落 */ }
  if (u.platform_role === '同盟管理' || u.alliance_rank === '盟主' || u.alliance_rank === '副盟主') return 'manager';
  return 'member';
}
function isManager(role) { return role === 'owner' || role === 'manager'; }
function memberRow(aid, channelId, uid) {
  return getA(aid, 'SELECT * FROM channel_member WHERE channel_id = ? AND user_id = ?', [Number(channelId), Number(uid)]);
}
/** 取当前用户在某频道的角色（含自动推导与黑名单），不传 req 时按 u 推导 */
function myRole(aid, ch, u) {
  const uid = Number(u && u.id) || 0;
  const m = memberRow(aid, ch.id, uid);
  if (m) {
    if (m.status === 'kicked' || m.status === 'blocked' || m.role === 'blocked') return 'blocked';
    if (m.status === 'pending') return 'pending';
    if (m.status === 'active') return m.role || 'member';
  }
  if (ch.visibility === 'private' && Number(ch.owner_uid) !== uid) return 'blocked';
  return roleOfAlliance(u, aid, ch);
}
function assertChannel(req, res, idOrNo) {
  // 频道号或频道ID都能定位；跨盟时从主库索引拿到 aid，再切到该盟库
  let aid = Number(req.user && req.user.alliance_id) || 0;
  let id = Number(idOrNo) || 0;
  let no = '';
  if (!id && idOrNo) {
    no = String(idOrNo).trim().toUpperCase();
    const idx = indexOfNo(no);
    if (idx) { aid = Number(idx.alliance_id); id = Number(idx.channel_id); }
  } else if (id) {
    // 数字 ID 也可能属于别的盟（跨盟成员自己的 alliance_id 不对）。
    // 各同盟库的 id 各自从 1 开始，可能重复：优先匹配本盟，否则只在唯一命中时采用；
    // 有歧义时要求前端改用全局唯一的频道号。
    const rows = q.all('SELECT alliance_id FROM channel_index WHERE channel_id = ?', [id]);
    const aids = [...new Set(rows.map(r => Number(r.alliance_id)).filter(Boolean))];
    if (aids.includes(Number(aid))) { /* 本盟优先 */ }
    else if (aids.length === 1) aid = aids[0];
    else if (aids.length > 1) aid = 0;   // 歧义 → 提示改用频道号
  }
  if (!aid && req.user && req.user.platform_role === '站长') {
    const idx = no ? indexOfNo(no) : null;
    if (idx) aid = Number(idx.alliance_id);
  }
  if (!aid || !id) { res.status(400).json({ error: '频道不存在或频道号无效（跨盟请用频道号）' }); return null; }
  const ch = getA(aid, 'SELECT * FROM alliance_command_channel WHERE id = ?', [id]);
  if (!ch || ch.deleted_at) { res.status(404).json({ error: '频道不存在或已删除' }); return null; }
  ensureAlliance(aid);
  return { aid, ch };
}
function assertRead(req, res, idOrNo) {
  const c = assertChannel(req, res, idOrNo);
  if (!c) return null;
  const role = myRole(c.aid, c.ch, req.user);
  if (role === 'blocked' || role === 'pending') {
    res.status(403).json({ error: role === 'pending' ? '加入申请待管理审核' : '你已被禁止进入该频道', role });
    return null;
  }
  c.role = role;
  return c;
}
function assertManage(req, res, idOrNo) {
  const c = assertRead(req, res, idOrNo);
  if (!c) return null;
  if (!isManager(c.role)) { res.status(403).json({ error: '仅频道建立者与管理可操作', role: c.role }); return null; }
  return c;
}

/* ============================== 限流（独立令牌桶）============================== */
const buckets = new Map();
function rateOk(uid, channelId) {
  const key = uid + ':' + channelId;
  const t = nowSec();
  let a = buckets.get(key) || [];
  a = a.filter(x => x > t - 60);
  if (a.length >= MSG_LIMIT_PER_MIN) { buckets.set(key, a); return false; }
  a.push(t); buckets.set(key, a);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (!v.length || v[v.length - 1] < t - 120) buckets.delete(k);
  return true;
}

/* ============================== 定时清理 ============================== */
function startHousekeeping() {
  const timer = setInterval(() => {
    try { housekeeping(); } catch (e) { console.warn('[channel] 清理失败:', e.message); }
  }, 3600 * 1000);
  if (timer.unref) timer.unref();
  setTimeout(() => { try { housekeeping(); } catch (e) {} }, 8000).unref?.();
}
function housekeeping() {
  jobs.mark('job:channel-housekeeping');
  // 合规台账只留 30 天（只清留痕记录，不动原始截图/消息）
  try {
    const cutoff = nowSec() - 30 * 86400;
    q.run('DELETE FROM channel_export_log WHERE created_sec < ?', [cutoff]);
    q.run('DELETE FROM channel_screenshot_pull WHERE created_sec < ?', [cutoff]);
  } catch (e) { /* 表尚未建好时跳过 */ }
  // 只处理已加载过的同盟库（未加载的库等首次访问 ensureAlliance 时再处理）
  const aids = q.all("SELECT DISTINCT id FROM alliances").map(r => Number(r.id)).filter(Boolean);
  const t = nowSec();
  for (const aid of aids) {
    let rows = [];
    try { rows = allA(aid, "SELECT * FROM alliance_command_channel WHERE IFNULL(deleted_at,'')='' AND IFNULL(status,'')<>'archived'"); }
    catch (e) { continue; }
    for (const ch of rows) {
      if (ch.expire_time) {
        const exp = toSec(ch.expire_time);
        const left = exp - t;
        if (left <= 0) {
          // 到期直接删除：消息/看板/成员全部清掉，频道标记 deleted
          runA(aid, 'DELETE FROM channel_message WHERE channel_id = ?', ch.id);
          runA(aid, 'DELETE FROM channel_board WHERE channel_id = ?', ch.id);
          runA(aid, 'DELETE FROM channel_member WHERE channel_id = ?', ch.id);
          runA(aid, "UPDATE alliance_command_channel SET status='deleted', deleted_at=? WHERE id=?", [stamp(), ch.id]);
          q.run('DELETE FROM channel_index WHERE channel_no = ?', ch.channel_no || '');
          audit(aid, ch.id, { user: { id: 0, username: 'system' } }, 'channel.expired', '临时频道到期删除');
          publish('channel.state', aid, ch.id, { action: 'expired', channelNo: ch.channel_no });
          continue;
        }
        for (const d of [3, 1]) {
          if (left <= d * 86400 && left > (d - 1) * 86400) {
            const key = 'remind_' + d + '_' + ch.id;
            if (!getA(aid, 'SELECT value FROM channel_meta WHERE key = ?', key)) {
              runA(aid, `INSERT INTO channel_message (channel_id,alliance_id,sender_id,sender_name,msg_type,content,extra,created_at,created_sec)
                VALUES (?,?,0,'系统','notice',?,'{}',?,?)`,
                [ch.id, aid, `临时频道「${ch.name}」将在 ${d} 天后到期删除，请及时导出聊天备份。`, stamp(), t]);
              runA(aid, 'INSERT OR REPLACE INTO channel_meta (key,value) VALUES (?,?)', [key, '1']);
              publish('channel.msg', aid, ch.id, { msgType: 'notice' });
            }
          }
        }
      }
      // 常驻/私有：保留 60 天
      runA(aid, 'DELETE FROM channel_message WHERE channel_id = ? AND created_sec < ?', [ch.id, t - RETAIN_DAYS * 86400]);
    }
  }
}

/* ============================== ZIP（store 模式，浏览器可直接解析）============================== */
function crc32(buf) {
  let c, table = crc32.table;
  if (!table) {
    table = crc32.table = [];
    for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function makeZip(files) {
  const locals = [], centrals = [];
  let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8); lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10); ch.writeUInt16LE(0, 12); ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(off, 42);
    centrals.push(ch, name);
    off += lh.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16); end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, end]);
}
function viewerHtml(name) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${String(name).replace(/[<>&]/g, '')} · 频道备份</title>
<style>body{font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f4fbf7;color:#0c2a20;margin:0;padding:24px}
.wrap{max-width:920px;margin:0 auto}h1{font-size:20px}meta{color:#5a7a6b}.msg{border:1px solid #dbe8e1;background:#fff;border-radius:12px;padding:12px 14px;margin:10px 0}
.t{font-size:11px;color:#6b8c7d}.pin{border-left:4px solid #e0a11a}.hl{border-left:4px solid #d33a25}.tag{background:#eef7f1;border-radius:6px;padding:1px 6px;font-size:11px}</style></head>
<body><div class="wrap"><h1 id="h"></h1><p>本地只读备份 · 不上传服务器</p><div id="list"></div></div>
<script>
var D={__DATA__};document.getElementById('h').textContent=D.channel.name+' · 聊天备份';
var box=document.getElementById('list');
(D.messages||[]).forEach(function(m){var d=document.createElement('div');d.className='msg'+(m.pinned?' pin':'')+(m.highlight?' hl':'');
d.innerHTML='<div class="t">'+esc(m.created_at)+' · '+esc(m.sender_name)+' · '+esc(m.msg_type)+(m.tag?' <span class="tag">'+esc(m.tag)+'</span>':'')+'</div><div>'+esc(m.content)+'</div>';box.appendChild(d)});
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
<\/script></body></html>`;
}

/* ============================== 路由 ============================== */
function makeRouter(requireAuth) {
  const r = express.Router();
  r.use(requireAuth);
  // 按盟灰度：名单为空 = 全量；站长不受限
  r.use((req, res, next) => {
    const aid = resolveAid(req);
    if (aid && !V1.isSiteAdmin(req.user) && !GOV.grayAllows(aid)) {
      return res.status(403).json({ error: '该同盟尚未开放频道模式（灰度中）', code: 'CHANNEL_NOT_IN_PILOT' });
    }
    next();
  });

  /** 首屏：我的同盟频道列表 + 当前频道消息/看板/成员/公告 */
  r.get('/bootstrap', wrap((req, res) => {
    const isAdmin = V1.isSiteAdmin(req.user);
    const aid = resolveAid(req);
    if (!aid) return res.json({ ok: true, allianceId: 0, channels: [], groups: [], alliances: [],
      isSiteAdmin: isAdmin, me: null, hint: '尚未加入同盟' });
    ensureAlliance(aid);
    const channels = channelsOf(aid, req.user);
    const groups = ['常驻', '临时', '私有'].map(g => ({ group: g, channels: channels.filter(c => c.group === g) }));
    let alliances = [];
    if (isAdmin) { try { alliances = q.all('SELECT id,name FROM alliances ORDER BY id ASC'); } catch (e) { alliances = []; } }
    res.json({ ok: true, allianceId: aid, channels, groups, alliances, isSiteAdmin: isAdmin,
      me: { id: req.user.id, name: req.user.nickname || req.user.username, tier: tierOf(req),
        gameName: req.user.game_name || req.user.nickname || '', gameId: req.user.game_id || '' },
      types: TYPES, roles: ROLES, msgTypes: MSG_TYPES, visibility: VISIBILITY, retainDays: RETAIN_DAYS });
  }));

  /** 频道详情（消息 + 看板 + 在场人员 + 公告） */
  r.get('/:id/state', wrap((req, res) => {
    const c = assertRead(req, res, req.params.id);
    if (!c) return;
    const { aid, ch, role } = c;
    const cfg = parseJson(ch.config, {});
    const messages = allA(aid, `SELECT * FROM channel_message WHERE channel_id = ? AND IFNULL(revoked,0)=0
      ORDER BY pinned DESC, created_sec ASC, id ASC LIMIT 300`, ch.id).map(m => ({
      id: Number(m.id), senderName: m.sender_name, senderId: Number(m.sender_id),
      msgType: m.msg_type, content: m.content, extra: parseJson(m.extra, {}),
      pinned: !!Number(m.pinned), highlight: !!Number(m.highlight), tag: m.tag || '',
      createdAt: m.created_at, createdSec: Number(m.created_sec) || 0
    }));
    const board = allA(aid, 'SELECT * FROM channel_board WHERE channel_id = ? ORDER BY id ASC LIMIT 200', ch.id).map(b => ({
      id: Number(b.id), kind: b.kind, title: b.title, content: b.content,
      extra: parseJson(b.extra, {}), status: b.status, createdBy: b.created_by, updatedAt: b.updated_at
    }));
    const members = allA(aid, "SELECT * FROM channel_member WHERE channel_id = ? AND status='active' ORDER BY role, id", ch.id).map(m => ({
      userId: Number(m.user_id), userName: m.user_name, gameName: m.game_name, gameId: m.game_id,
      role: m.role, roleLabel: ROLES[m.role] || m.role, muted: !!Number(m.muted),
      sourceAid: Number(m.source_aid) || 0, joinedAt: m.joined_at
    }));
    const online = onlineMembers(aid, ch.id, members, ch.channel_no);
    res.json({ ok: true, channel: channelDto(ch), role, canManage: isManager(role),
      messages, board, members, online, announcement: cfg.announcement || '',
      wsEnabled: cfg.wsEnabled !== false && cfg.wsDisabled !== true,
      fullyPrivate: ch.visibility === 'private' });
  }));

  /** 在线人员：以 WS 实时连接为准（server.js 注入 onlineProvider） */
  function onlineMembers(aid, channelId, members, channelNo) {
    const live = typeof getOnlineUids === 'function' ? getOnlineUids(aid, channelId, channelNo) : [];
    const set = new Set(live.map(Number));
    return members.filter(m => set.has(m.userId));
  }

  /** 创建频道 */
  r.post('/create', wrap((req, res) => {
    const b = req.body || {};
    const type = TYPES[b.type] ? b.type : 'main';
    if (TYPES[type].adv && !requireAdv(req, res)) return;
    const aid = resolveAid(req);
    if (!aid) return res.status(400).json({ error: '请先加入同盟' });
    ensureAlliance(aid);
    if (b.parentId) {
      const p = getA(aid, 'SELECT parent_id,channel_type FROM alliance_command_channel WHERE id = ?', Number(b.parentId));
      if (!p) return res.status(400).json({ error: '父频道不存在' });
      if (Number(p.parent_id) > 0) return res.status(400).json({ error: '只支持二级子频道' });
    }
    const name = cut(String(b.name || '').trim(), 40) || TYPES[type].label;
    const no = uniqueNo(type);
    const expire = type === 'tmp' ? daysAfter(Math.max(1, Math.min(365, Number(b.expireDays) || 7))) : null;
    const cfg = { wsEnabled: b.wsEnabled !== false, announcement: '', preorderHook: true };
    runA(aid, `INSERT INTO alliance_command_channel
      (alliance_id,name,kind,enabled,sort,builtin,created_by,created_at,channel_no,parent_id,channel_type,status,
       expire_time,config,password_hash,visibility,created_by_uid,owner_uid)
      VALUES (?,?,?,1,?,0,?,?,?,?,?,'enabled',?,?,?,?,?,?)`,
      [aid, name, 'routine', Number(b.sort) || 9, req.user.nickname || req.user.username, stamp(), no,
        Number(b.parentId) || 0, type, expire, JSON.stringify(cfg),
        b.password ? hashPwd(String(b.password)) : null,
        VISIBILITY[b.visibility] ? b.visibility : 'members', Number(req.user.id), Number(req.user.id)]);
    const row = getA(aid, 'SELECT * FROM alliance_command_channel WHERE channel_no = ?', no);
    const id = Number(row && row.id) || 0;
    putIndex(no, aid, id, type);
    // 创建者自动成为 owner
    runA(aid, `INSERT INTO channel_member (channel_id,user_id,user_name,game_name,game_id,role,status,source_aid,joined_at)
      VALUES (?,?,?,?,?,'owner','active',?,?)
      ON CONFLICT(channel_id,user_id) DO UPDATE SET role='owner',status='active'`,
      [id, Number(req.user.id), req.user.nickname || req.user.username, req.user.game_name || '', req.user.game_id || '', aid, stamp()]);
    audit(aid, id, req, 'channel.create', `创建${TYPES[type].label}「${name}」 ${no}`);
    publish('channel.state', aid, id, { action: 'create', channelNo: no });
    res.json({ ok: true, id, channelNo: no, channel: channelDto(row) });
  }));

  /** 修改频道（名称/状态/密码/可见范围/过期/推送开关/公告） */
  r.put('/:id', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const { aid, ch } = c;
    const b = req.body || {};
    if (b.name !== undefined) runA(aid, 'UPDATE alliance_command_channel SET name=? WHERE id=?', [cut(String(b.name).trim(), 40), ch.id]);
    if (b.status !== undefined && ['enabled', 'archived'].includes(b.status)) {
      runA(aid, 'UPDATE alliance_command_channel SET status=?,archived_at=? WHERE id=?',
        [b.status, b.status === 'archived' ? stamp() : null, ch.id]);
    }
    if (b.password !== undefined) runA(aid, 'UPDATE alliance_command_channel SET password_hash=? WHERE id=?',
      [b.password ? hashPwd(String(b.password)) : null, ch.id]);
    if (b.visibility !== undefined && VISIBILITY[b.visibility]) runA(aid, 'UPDATE alliance_command_channel SET visibility=? WHERE id=?', [b.visibility, ch.id]);
    if (b.expireDays !== undefined) runA(aid, 'UPDATE alliance_command_channel SET expire_time=? WHERE id=?',
      [daysAfter(Math.max(1, Math.min(365, Number(b.expireDays) || 7))), ch.id]);
    if (b.wsEnabled !== undefined || b.announcement !== undefined) {
      const cfg = parseJson(ch.config, {});
      if (b.wsEnabled !== undefined) cfg.wsEnabled = !!b.wsEnabled;
      if (b.announcement !== undefined) cfg.announcement = cut(String(b.announcement), 500);
      runA(aid, 'UPDATE alliance_command_channel SET config=? WHERE id=?', [JSON.stringify(cfg), ch.id]);
    }
    audit(aid, ch.id, req, 'channel.update', JSON.stringify(Object.keys(b)));
    publish('channel.state', aid, ch.id, { action: 'update' });
    res.json({ ok: true, channel: channelDto(getA(aid, 'SELECT * FROM alliance_command_channel WHERE id = ?', ch.id)) });
  }));

  /** 重置频道号 */
  r.post('/:id/regenerate', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const no = uniqueNo(c.ch.channel_type);
    runA(c.aid, 'UPDATE alliance_command_channel SET channel_no=? WHERE id=?', [no, c.ch.id]);
    q.run('DELETE FROM channel_index WHERE channel_id = ? AND alliance_id = ?', [c.ch.id, c.aid]);
    putIndex(no, c.aid, c.ch.id, c.ch.channel_type);
    audit(c.aid, c.ch.id, req, 'channel.regenerate', '重置频道号');
    res.json({ ok: true, channelNo: no });
  }));

  /** 删除频道（仅建立者） */
  r.delete('/:id', wrap((req, res) => {
    const c = assertRead(req, res, req.params.id);
    if (!c) return;
    if (c.role !== 'owner' && req.user.platform_role !== '站长') return res.status(403).json({ error: '仅建立者可删除频道' });
    runA(c.aid, "UPDATE alliance_command_channel SET status='deleted',deleted_at=? WHERE id=?", [stamp(), c.ch.id]);
    runA(c.aid, 'DELETE FROM channel_message WHERE channel_id = ?', c.ch.id);
    runA(c.aid, 'DELETE FROM channel_board WHERE channel_id = ?', c.ch.id);
    q.run('DELETE FROM channel_index WHERE channel_id = ? AND alliance_id = ?', [c.ch.id, c.aid]);
    audit(c.aid, c.ch.id, req, 'channel.delete', '删除频道');
    publish('channel.state', c.aid, c.ch.id, { action: 'delete' });
    res.json({ ok: true });
  }));

  /** 频道号 + 密码加入（允许跨盟；跨盟/私有/临时需管理审核）
   *  安全：失败统一错误码（不泄露频道号是否存在）+ 10 次/10 分钟锁定，防枚举与爆破。 */
  const JOIN_FAIL = new Map();
  const EXPORT_TICKETS = new Map();
  function joinKey(req) {
    return String(Number(req.user.id) || 0) + '|' + String(req.ip || (req.headers && req.headers['x-forwarded-for']) || '');
  }
  function joinLocked(req, res) {
    const e = JOIN_FAIL.get(joinKey(req));
    if (e && e.until > nowSec()) {
      res.status(429).json({ error: '尝试过于频繁，请 10 分钟后再试', code: 'JOIN_LOCKED' });
      return true;
    }
    return false;
  }
  function joinDenied(req, res) {
    const k = joinKey(req), t = nowSec();
    const e = JOIN_FAIL.get(k) || { n: 0, until: 0 };
    e.n += 1;
    if (e.n >= 10) e.until = t + 600;
    JOIN_FAIL.set(k, e);
    console.warn('[channel] join denied uid=' + req.user.id + ' ip=' + req.ip + ' n=' + e.n);
    return res.status(403).json({ error: '频道号或密码不正确', code: 'JOIN_INVALID' });
  }
  r.post('/join', wrap((req, res) => {
    if (joinLocked(req, res)) return;
    const no = String((req.body || {}).channelNo || '').trim().toUpperCase();
    const idx = indexOfNo(no);
    if (!idx) return joinDenied(req, res);
    const aid = Number(idx.alliance_id);
    const ch = getA(aid, 'SELECT * FROM alliance_command_channel WHERE id = ?', Number(idx.channel_id));
    if (!ch || ch.deleted_at || ch.status === 'deleted') return joinDenied(req, res);
    if (!checkPwd((req.body || {}).password, ch.password_hash)) return joinDenied(req, res);
    if (ch.visibility === 'private' && Number(req.user.id) !== Number(ch.owner_uid) && !V1.isSiteAdmin(req.user))
      return joinDenied(req, res);
    const uid = Number(req.user.id);
    /* 跨盟二次确认：进来即可见全部情报，且游戏名/数字 ID 对频道内成员可见 */
    const cross = !V1.isSiteAdmin(req.user) && (Number(req.user.alliance_id) || 0) !== aid;
    if (cross && !(req.body || {}).confirm) {
      return res.json({ ok: false, needConfirm: true, notice:
        '该频道属于其它同盟。加入并通过审核后，你可查看频道内全部消息、坐标、战报与点位情报；' +
        '同时你的游戏名与数字 ID 会对频道内成员可见。确认继续？' });
    }
    const own = memberRow(aid, ch.id, uid);
    JOIN_FAIL.delete(joinKey(req));
    if (own && own.status === 'active') return res.json({ ok: true, approved: true, channelId: Number(ch.id), allianceId: aid });
    if (own && own.status === 'pending') return res.json({ ok: true, approved: false, pending: true, message: '加入申请待管理审核' });
    const needApprove = cross || ch.channel_type === 'pri' || ch.channel_type === 'tmp';
    const status = needApprove ? 'pending' : 'active';
    const role = cross ? 'member' : roleOfAlliance(req.user, aid, ch);
    runA(aid, `INSERT INTO channel_member (channel_id,user_id,user_name,game_name,game_id,role,status,source_aid,joined_at)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(channel_id,user_id) DO UPDATE SET role=excluded.role,status=excluded.status,joined_at=excluded.joined_at`,
      [ch.id, uid, req.user.nickname || req.user.username, req.user.game_name || '', req.user.game_id || '',
        role, status, Number(req.user.alliance_id) || 0, stamp()]);
    audit(aid, ch.id, req, 'channel.join_apply', cross ? '跨盟申请加入' : '申请加入');
    publish('channel.member_change', aid, ch.id, { action: status === 'pending' ? 'apply' : 'join', userId: uid });
    res.json({ ok: true, approved: status === 'active', pending: status === 'pending',
      channelId: Number(ch.id), allianceId: aid, message: status === 'pending' ? '已提交申请，等待管理审核' : '已加入频道' });
  }));

  /** 待审列表 / 审核 / 踢人 / 改角色 / 静音 */
  r.get('/:id/applications', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const rows = allA(c.aid, "SELECT * FROM channel_member WHERE channel_id=? AND status='pending' ORDER BY id", c.ch.id);
    res.json({ ok: true, items: rows.map(m => ({ userId: Number(m.user_id), userName: m.user_name, gameName: m.game_name,
      gameId: m.game_id, sourceAid: Number(m.source_aid) || 0, joinedAt: m.joined_at })) });
  }));
  r.post('/:id/approve', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const uid = Number((req.body || {}).userId);
    if ((req.body || {}).reject) {
      runA(c.aid, "UPDATE channel_member SET status='kicked' WHERE channel_id=? AND user_id=?", [c.ch.id, uid]);
      audit(c.aid, c.ch.id, req, 'channel.reject', `驳回 ${uid}`);
    } else {
      runA(c.aid, "UPDATE channel_member SET status='active',role=IFNULL(role,'member') WHERE channel_id=? AND user_id=?", [c.ch.id, uid]);
      audit(c.aid, c.ch.id, req, 'channel.approve', `通过 ${uid}`);
    }
    publish('channel.member_change', c.aid, c.ch.id, { action: (req.body || {}).reject ? 'reject' : 'approve', userId: uid });
    res.json({ ok: true });
  }));
  r.post('/:id/kick', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const uid = Number((req.body || {}).userId);
    if (uid === Number(req.user.id)) return res.status(400).json({ error: '不能踢自己' });
    runA(c.aid, "UPDATE channel_member SET status='kicked',role='blocked' WHERE channel_id=? AND user_id=?", [c.ch.id, uid]);
    audit(c.aid, c.ch.id, req, 'channel.kick', `踢出 ${uid}`);
    publish('channel.member_change', c.aid, c.ch.id, { action: 'kick', userId: uid });
    res.json({ ok: true });
  }));
  r.post('/:id/role', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const b = req.body || {};
    if (!ROLES[b.role]) return res.status(400).json({ error: '角色无效' });
    const uid = Number(b.userId);
    runA(c.aid, `INSERT INTO channel_member (channel_id,user_id,user_name,role,status,joined_at) VALUES (?,?,?,?,'active',?)
      ON CONFLICT(channel_id,user_id) DO UPDATE SET role=excluded.role,status='active'`,
      [c.ch.id, uid, '', b.role, stamp()]);
    audit(c.aid, c.ch.id, req, 'channel.role', `${uid} → ${b.role}`);
    publish('channel.member_change', c.aid, c.ch.id, { action: 'role', userId: uid });
    res.json({ ok: true });
  }));
  r.post('/:id/mute', wrap((req, res) => {
    const c = assertRead(req, res, req.params.id);
    if (!c) return;
    const b = req.body || {};
    const all = !!b.all;
    if (all) {
      if (!requireAdv(req, res)) return;
      if (!isManager(c.role)) return res.status(403).json({ error: '仅指挥长及以上可强制全员静音' });
      runA(c.aid, "UPDATE channel_member SET muted=1 WHERE channel_id=? AND user_id<>?", [c.ch.id, Number(c.ch.owner_uid) || 0]);
      audit(c.aid, c.ch.id, req, 'channel.mute_all', '强制全员静音');
    } else {
      /* 不能用固定 'member' 建行：站长/同盟管理点「静音」会被写死成普通成员，
         之后同一频道的管理判定全部降级。用 assertRead 推导出的有效角色。 */
      runA(c.aid, `INSERT INTO channel_member (channel_id,user_id,user_name,role,status,muted,joined_at) VALUES (?,?,?,?,'active',?,?)
        ON CONFLICT(channel_id,user_id) DO UPDATE SET muted=excluded.muted`,
        [c.ch.id, Number(req.user.id), req.user.nickname || req.user.username, c.role || 'member',
          b.muted === false ? 0 : 1, stamp()]);
    }
    res.json({ ok: true });
  }));

  /** 发消息（文本/指令/点位/战报/系统通知） */
  r.post('/:id/messages', wrap((req, res) => {
    const c = assertRead(req, res, req.params.id);
    if (!c) return;
    const { aid, ch, role } = c;
    if (ch.status === 'archived') return res.status(403).json({ error: '频道已归档，只读不可发言' });
    if (role === 'observer') return res.status(403).json({ error: '观察员只读' });
    const m = memberRow(aid, ch.id, Number(req.user.id));
    if (m && Number(m.muted) && role !== 'owner') return res.status(403).json({ error: '你已被静音' });
    if (!rateOk(Number(req.user.id), Number(ch.id))) return res.status(429).json({ error: '发言太快了，每分钟最多 60 条' });
    const b = req.body || {};
    const mt = MSG_TYPES[b.msgType] ? b.msgType : 'text';
    if (b.mentionAll && !requireAdv(req, res)) return;
    const content = cut(String(b.content || '').trim(), 2000);
    if (!content && mt === 'text') return res.status(400).json({ error: '消息不能为空' });
    const extra = Object.assign({}, b.extra || {}, b.mentionAll ? { mentionAll: true } : {});
    const t = nowSec();
    runA(aid, `INSERT INTO channel_message
      (channel_id,alliance_id,sender_id,sender_name,msg_type,content,extra,highlight,created_at,created_sec)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [ch.id, aid, Number(req.user.id), req.user.game_name || req.user.nickname || req.user.username,
        mt, content, JSON.stringify(extra), mt === 'command' && b.highlight ? 1 : 0, stamp(), t]);
    const row = getA(aid, 'SELECT id FROM channel_message WHERE channel_id=? ORDER BY id DESC LIMIT 1', ch.id);
    audit(aid, ch.id, req, b.mentionAll ? 'channel.mention_all' : 'channel.msg', `${mt}: ${cut(content, 60)}`);
    publish('channel.msg', aid, ch.id, { id: Number(row && row.id) || 0, msgType: mt,
      highlight: mt === 'command' && !!b.highlight, mentionAll: !!b.mentionAll,
      toCapture: mt === 'command' && !!b.highlight }, { toCapture: mt === 'command' && !!b.highlight });
    res.json({ ok: true, id: Number(row && row.id) || 0 });
  }));

  /** 管理标注：置顶 / 标红 / 自定义标签 / 撤回 */
  r.post('/:id/messages/:mid', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const b = req.body || {}, mid = Number(req.params.mid);
    if (b.pinned !== undefined) runA(c.aid, 'UPDATE channel_message SET pinned=? WHERE id=? AND channel_id=?', [b.pinned ? 1 : 0, mid, c.ch.id]);
    if (b.highlight !== undefined) runA(c.aid, 'UPDATE channel_message SET highlight=? WHERE id=? AND channel_id=?', [b.highlight ? 1 : 0, mid, c.ch.id]);
    if (b.tag !== undefined) runA(c.aid, 'UPDATE channel_message SET tag=? WHERE id=? AND channel_id=?', [cut(String(b.tag), 30), mid, c.ch.id]);
    if (b.revoke) runA(c.aid, 'UPDATE channel_message SET revoked=1 WHERE id=? AND channel_id=?', [mid, c.ch.id]);
    audit(c.aid, c.ch.id, req, 'channel.msg_mark', `#${mid} ${JSON.stringify(b)}`);
    publish('channel.msg', c.aid, c.ch.id, { action: 'mark', id: mid, pinned: !!b.pinned, highlight: !!b.highlight });
    res.json({ ok: true });
  }));

  /** 频道看板：集结倒计时 / 点位清单 / 公告 */
  r.put('/:id/board', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const b = req.body || {};
    if (b.id) {
      /* 前端「切换状态」只传 {id,status}：此时不能把标题/说明/坐标一并覆盖成空 */
      if (b.title === undefined && b.content === undefined && b.extra === undefined) {
        runA(c.aid, 'UPDATE channel_board SET status=?,updated_at=? WHERE id=? AND channel_id=?',
          [['todo', 'doing', 'done'].includes(b.status) ? b.status : 'todo', stamp(), Number(b.id), c.ch.id]);
      } else {
        runA(c.aid, 'UPDATE channel_board SET title=?,content=?,extra=?,status=?,updated_at=? WHERE id=? AND channel_id=?',
          [cut(String(b.title || ''), 80), cut(String(b.content || ''), 500), JSON.stringify(b.extra || {}),
            ['todo', 'doing', 'done'].includes(b.status) ? b.status : 'todo', stamp(), Number(b.id), c.ch.id]);
      }
    } else {
      runA(c.aid, `INSERT INTO channel_board (channel_id,kind,title,content,extra,status,created_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`,
        [c.ch.id, ['rally', 'point', 'announcement'].includes(b.kind) ? b.kind : 'point',
          cut(String(b.title || ''), 80), cut(String(b.content || ''), 500), JSON.stringify(b.extra || {}),
          ['todo', 'doing', 'done'].includes(b.status) ? b.status : 'todo',
          req.user.nickname || req.user.username, stamp(), stamp()]);
    }
    audit(c.aid, c.ch.id, req, 'channel.board', '更新看板');
    publish('channel.notice', c.aid, c.ch.id, { action: 'board' });
    res.json({ ok: true });
  }));
  r.delete('/:id/board/:bid', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    runA(c.aid, 'DELETE FROM channel_board WHERE id=? AND channel_id=?', [Number(req.params.bid), c.ch.id]);
    res.json({ ok: true });
  }));

  /** 分享频道号到同盟（公告/系统通知，密码不随公告下发） */
  r.post('/:id/share', wrap((req, res) => {
    const c = assertRead(req, res, req.params.id);
    if (!c) return;
    const dto = channelDto(c.ch);
    const text = `【频道分享】${dto.name} · ${dto.typeLabel} · 频道号 ${dto.channelNo}${dto.hasPassword ? '（需密码，请私询管理）' : ''}`;
    // 写到本盟「指挥主频道」的消息流，并广播给全盟在线连接
    const main = getA(c.aid, "SELECT id FROM alliance_command_channel WHERE channel_type='main' AND IFNULL(deleted_at,'')='' ORDER BY id LIMIT 1");
    if (main) {
      runA(c.aid, `INSERT INTO channel_message (channel_id,alliance_id,sender_id,sender_name,msg_type,content,extra,created_at,created_sec)
        VALUES (?,?,0,'系统','notice',?,?,?,?)`,
        [main.id, c.aid, text, JSON.stringify({ channelNo: dto.channelNo, sharedChannelId: c.ch.id,
          hasPassword: dto.hasPassword, group: dto.group }), stamp(), nowSec()]);
    }
    publish('channel.notice', c.aid, c.ch.id, { action: 'share', text, channelNo: dto.channelNo });
    audit(c.aid, c.ch.id, req, 'channel.share', text);
    res.json({ ok: true, text, channelNo: dto.channelNo });
  }));

  /** 导出票据：一次性 + 5 分钟有效，避免长期有效的下载链接 */
  r.post('/:id/export-ticket', wrap((req, res) => {
    const c = assertRead(req, res, req.params.id);
    if (!c) return;
    const t = nowSec();
    const last = q.get('SELECT created_sec FROM channel_export_log WHERE channel_no=? AND user_id=? ORDER BY id DESC LIMIT 1',
      [c.ch.channel_no, Number(req.user.id)]);
    if (last && t - Number(last.created_sec) < 10) return res.status(429).json({ error: '导出太频繁，请稍后再试' });
    const ticket = crypto.randomBytes(18).toString('hex');
    EXPORT_TICKETS.set(ticket, { no: c.ch.channel_no, uid: Number(req.user.id), exp: t + 300 });
    for (const [k, v] of EXPORT_TICKETS) if (v.exp < t) EXPORT_TICKETS.delete(k);
    res.json({ ok: true, ticket: ticket, expiresIn: 300 });
  }));

  /** 全员 ZIP 备份（临时频道到期前自行导出） */
  r.get('/:id/export', wrap((req, res) => {
    const c = assertRead(req, res, req.params.id);
    if (!c) return;
    const { aid, ch } = c;
    const dto = channelDto(ch);
    const tk = String((req.query && req.query.ticket) || '');
    const rec = EXPORT_TICKETS.get(tk);
    if (!tk || !rec || rec.exp < nowSec() || rec.no !== dto.channelNo || rec.uid !== Number(req.user.id)) {
      return res.status(403).json({ error: '导出链接已失效，请重新点击「导出 ZIP」', code: 'EXPORT_TICKET_INVALID' });
    }
    EXPORT_TICKETS.delete(tk);
    const msgs = allA(aid, 'SELECT * FROM channel_message WHERE channel_id=? ORDER BY created_sec,id', ch.id).map(m => ({
      id: Number(m.id), sender_name: m.sender_name, msg_type: m.msg_type, content: m.content,
      extra: parseJson(m.extra, {}), pinned: Number(m.pinned), highlight: Number(m.highlight),
      tag: m.tag, created_at: m.created_at
    }));
    const board = allA(aid, 'SELECT * FROM channel_board WHERE channel_id=? ORDER BY id', ch.id);
    const exportId = 'EXP-' + String(Date.now()) + '-' + String(Number(req.user.id));
    const watermark = '导出编号 ' + exportId + ' | 导出人 ' + (req.user.nickname || req.user.username) +
      ' | 频道号 ' + dto.channelNo + ' | 时间 ' + stamp();
    const data = { channel: dto, exportedAt: stamp(), exportedBy: req.user.nickname || req.user.username,
      exportId: exportId, watermark: watermark, messages: msgs, board };
    const html = viewerHtml(dto.name).replace('{__DATA__}', JSON.stringify(data).replace(/</g, '\\u003c'));
    const zip = makeZip([
      { name: 'messages.json', data: JSON.stringify(data, null, 2) },
      { name: 'board.json', data: JSON.stringify(board, null, 2) },
      { name: 'index.html', data: html },
      { name: 'README.txt', data: `联合指挥系统 · 频道聊天备份\n频道：${dto.name}\n频道号：${dto.channelNo}\n导出时间：${stamp()}\n导出人：${req.user.nickname || req.user.username}\n${watermark}\n本备份含频道全员消息，请妥善保管，勿外传。\n双击 index.html 即可在浏览器只读浏览；messages.json 为完整原始数据。\n` }
    ]);
    audit(aid, ch.id, req, 'channel.export', `导出 ${msgs.length} 条消息 · ${exportId}`);
    q.run(`INSERT INTO channel_export_log (channel_no,user_id,user_name,msg_count,bytes,created_at,created_sec)
      VALUES (?,?,?,?,?,?,?)`,
      [dto.channelNo, Number(req.user.id), req.user.nickname || req.user.username,
        msgs.length, zip.length, stamp(), nowSec()]);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="channel-' + String(dto.channelNo || ch.id).replace(/[^A-Za-z0-9_-]/g, '') + '.zip"');
    res.end(zip);
  }));

  /** 管理按需拉取单个成员的内政截图（复用注册/申诉旧图，不实时采集） */
  r.get('/:id/screenshot', wrap((req, res) => {
    const c = assertManage(req, res, req.params.id);
    if (!c) return;
    const uid = Number(req.query.userId);
    if (!uid) return res.status(400).json({ error: '请指定单个成员' });
    const u = q.get('SELECT id,username,nickname,game_name,game_id,screenshot_path FROM users WHERE id = ?', uid);
    let shot = u && u.screenshot_path ? String(u.screenshot_path) : '';
    if (!shot) {
      const ap = getA(c.aid, 'SELECT screenshot_path FROM alliance_applications WHERE user_id=? AND IFNULL(screenshot_path,?)<>? ORDER BY id DESC LIMIT 1', [uid, '', '']);
      shot = ap && ap.screenshot_path ? String(ap.screenshot_path) : '';
    }
    audit(c.aid, c.ch.id, req, 'channel.screenshot', `拉取成员 ${uid} 内政截图`);
    q.run(`INSERT INTO channel_screenshot_pull (channel_no,manager_id,target_uid,created_at,created_sec)
      VALUES (?,?,?,?,?)`, [c.ch.channel_no, Number(req.user.id), uid, stamp(), nowSec()]);
    res.json({ ok: true, userId: uid, name: (u && (u.game_name || u.nickname || u.username)) || '',
      gameId: (u && u.game_id) || '', url: shot || null,
      hint: (shot ? '本次拉取已记入审计台账（保留 30 天）' : '该成员未上传过内政截图；本次拉取已记入审计台账') });
  }));

  /** 灰度开关（站长） */
  r.get('/admin/config', wrap((req, res) => {
    if (req.user.platform_role !== '站长') return res.status(403).json({ error: '仅站长' });
    const row = q.get("SELECT value FROM site_settings WHERE key = 'channel_ws_enabled'");
    res.json({ ok: true, wsEnabled: !row || String(row.value) !== '0' });
  }));
  r.put('/admin/config', wrap((req, res) => {
    if (req.user.platform_role !== '站长') return res.status(403).json({ error: '仅站长' });
    const v = (req.body || {}).wsEnabled === false ? '0' : '1';
    q.run("INSERT INTO site_settings (key,value,updated_at) VALUES ('channel_ws_enabled',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at", [v, stamp()]);
    res.json({ ok: true, wsEnabled: v === '1' });
  }));

  return r;
}

/* ============================== WS 支持 ============================== */
let getOnlineUids = () => [];
function setOnlineProvider(fn) { if (typeof fn === 'function') getOnlineUids = fn; }
function isChannelUpgrade(req) {
  try { return new URL(req.url, 'http://localhost').pathname === '/channel'; }
  catch (e) { return String(req.url || '').split('?')[0] === '/channel'; }
}
/** 供 server.js 的 message handler 调用：订阅/退订频道；返回 true 表示已处理 */
function handleWsFrame(ws, msg) {
  if (!ws.__isChannel) return false;
  if (msg.type === 'channel.subscribe') {
    const ids = Array.isArray(msg.channelIds) ? msg.channelIds : [];
    ids.forEach(id => {
      const k = String(id);
      ws.__channelSubs.add(k);
      if (Number(id)) ws.__channelSubs.add(Number(id));   // 兼容旧的数字订阅
    });
    try { ws.send(JSON.stringify({ type: 'channel.subscribed', channelIds: [...ws.__channelSubs] })); } catch (e) {}
    return true;
  }
  if (msg.type === 'channel.unsubscribe') {
    (Array.isArray(msg.channelIds) ? msg.channelIds : []).forEach(id => {
      ws.__channelSubs.delete(String(id));
      if (Number(id)) ws.__channelSubs.delete(Number(id));
    });
    return true;
  }
  if (msg.type === 'channel.ping') {
    try { ws.send(JSON.stringify({ type: 'channel.pong', at: Date.now() })); } catch (e) {}
    return true;
  }
  return false;
}
/** bus 事件是否应该推给这条连接（频道订阅过滤 + 数据端轻量规则） */
function shouldDeliver(ws, evt) {
  if (!evt || !String(evt.type || '').startsWith('channel.')) return null; // null = 不是频道事件
  if (ws.__isCapture) {
    // 数据端只收置顶/标红/紧急指令，不做完整频道 UI
    return !!(evt.toCapture || evt.pinned || evt.highlight || evt.mentionAll);
  }
  // 优先按全局频道号匹配（跨盟不串消息），兼容旧的数字 id 订阅
  const key = evt.channelNo ? String(evt.channelNo) : String(evt.channelId);
  if (!ws.__channelSubs.has(key) && !ws.__channelSubs.has(Number(evt.channelId))) return false;
  return GOV.channelOn() && GOV.wsOn();
}
function initWs(ws) { ws.__channelSubs = new Set(); ws.__isChannel = true; }

module.exports = { init, makeRouter, isChannelUpgrade, handleWsFrame, shouldDeliver, initWs,
  setOnlineProvider, ensureAlliance, publish, TYPES, ROLES, MSG_TYPES };
