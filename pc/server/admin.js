// admin.js — 站长后台 API：系统概览 / 账号与权限 / 数据浏览与导出 / 内容运营 / 危险操作
// 全部路由都在 requireAuth + requireSiteAdmin 之后，非站长一律 403。
const express = require('express');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const dbcodec = require('./dbcodec');
const features = require('./features');
const guard = require('./guard');
const pay = require('./pay');

const q = db.q;
const router = express.Router();
// 沙箱库（CRM_DB）验证功能时，概览与备份也必须跟着指同一份文件，别去动真库。
// 【2026-12-10】存储迁移：DB_PATH 用 db 的导出（已含 CRM_STORAGE_DIR），
// 备份目录也从 db.DATA_DIR 派生，避免「库在新盘、备份还在老盘」。
const DB_PATH = db.DB_PATH || path.join(__dirname, 'data.sqlite');
const BACKUP_DIR = path.join(db.DATA_DIR || path.join(__dirname, 'data'), 'backups');

// 数据获取链路是 WebSocket 实时数据，由 server.js 注入只读快照函数
let liveSnapshot = () => null;
function setLive(fn) { liveSnapshot = fn; }

// 备份调度器由 server.js 启动后注入（返回 status() / doHourly() / doDaily()）
let backupScheduler = null;
function setBackupScheduler(fn) { backupScheduler = fn; }

function now() { return new Date().toISOString().replace('T', ' ').slice(0, 19); }
function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function wrap(fn) {
  return async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (err) { res.status(err && err.status === 400 ? 400 : 500).json({ error: (err && err.message) || '服务端错误' }); }
  };
}
function badRequest(msg) { const e = new Error(msg); e.status = 400; throw e; }
// 后台「有效期」输入：站长可以直接写「永久」/ 0 / -1，也可以写正整数天数。
// 前端会拆成 permanent=true，这里再兜一层，便于直接调接口。
function wantsPermanent(v) {
  if (v === true || v === 0 || v === -1) return true;
  return /^(永久|长期|forever|permanent|0|-1)$/i.test(String(v == null ? '' : v).trim());
}
const ADMIN_TIERS = [0, 2, 3, 4, 5, 6];
// server.js 会把 res.json 的 key 统一转成 camelCase；后台要按数据库原始列名浏览，
// 所以这里用 res.send 绕开那层转换。
function sendJson(res, payload) {
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(payload));
}

/* ============================== 表元数据 ============================== */
// 数据获取链路写入的表：可在后台浏览/导出/清空
const CAPTURE_TABLES = ['role', 'player_info', 'team_user', 'team_user_day', 'battle_city', 'battle_report',
  'battle_report_ai', 'battle_report_other', 'baowu', 'battle_challenge', 'attack_attendance',
  'leaderboard', 'pcap_session'];
// 平台自有数据：只能逐条管理，不提供整表清空
const PLATFORM_TABLES = ['users', 'auth_tokens', 'alliances', 'alliance_members', 'alliance_tasks',
  'alliance_contribution_config', 'alliance_merge', 'member_files', 'road_reports', 'forum_posts',
  'forum_replies', 'feedback', 'announcements', 'data_visibility', 'sandboxes', 'sandbox_allies',
  'sandbox_tiles', 'capture_clients', 'download_links'];

function allTableNames() {
  return q.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name);
}
function assertTable(name) {
  if (!/^[A-Za-z0-9_]+$/.test(String(name || ''))) badRequest('表名不合法');
  if (!allTableNames().includes(name)) badRequest('未知的数据表');
  return name;
}
function assertClearable(name) {
  assertTable(name);
  if (!CAPTURE_TABLES.includes(name)) badRequest('该表属于平台数据，不支持整表清空');
  return name;
}
function columnsOf(table) {
  return q.all(`PRAGMA table_info(${table})`).map(c => ({ name: c.name, type: c.type, pk: !!c.pk }));
}
function rowCount(table) {
  const r = q.get(`SELECT COUNT(*) AS c FROM ${table}`);
  return r ? Number(r.c) : 0;
}
function pageCount(sizeRaw, pageRaw) {
  let size = Math.floor(Number(sizeRaw) || 50);
  size = Math.min(500, Math.max(10, size));
  let page = Math.floor(Number(pageRaw) || 1);
  page = Math.min(100000, Math.max(1, page));
  return { size, page, offset: (page - 1) * size };
}

/* ============================== 备份 ============================== */
// 备份实现挪到独立模块 backup.js 了：定时备份调度器也要用这套逻辑，
// 放在 admin.js 里 features.js 就没法反向引用（会成循环依赖）。
const backup = require('./backup');

function ensureBackupDir() { backup.ensureBackupDir(); }
function createBackup(reason) {
  return backup.createBackup(db, reason, 20);
}
function pruneBackups(keep) { return backup.pruneBackups(keep); }
function listBackups() { return backup.listBackups(); }
function backupPath(file) {
  if (!/^(backup|daily)-\d{8}-\d{6}(-\d+)?\.sqlite$/.test(String(file || ''))) badRequest('备份文件名不合法');
  const p = path.join(backup.BACKUP_DIR, file);
  if (!fs.existsSync(p)) badRequest('备份文件不存在');
  return p;
}

/* ============================== CSV ============================== */
function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(columns, rows) {
  const head = columns.map(c => csvCell(c)).join(',');
  const body = rows.map(r => columns.map(c => csvCell(r[c])).join(',')).join('\r\n');
  return '\uFEFF' + head + '\r\n' + body;
}

router.use(features.requireAuth, features.requireSiteAdmin);

router.get('/guard/stats', wrap((req, res) => { res.json(guard.stats()); }));

/* ============================== 系统概览 ============================== */
router.get('/overview', wrap((req, res) => {
  const tables = allTableNames();
  const counts = {};
  let totalRows = 0;
  tables.forEach(t => { const c = rowCount(t); counts[t] = c; totalRows += c; });
  let stat = { size: 0, mtime: null };
  try { const s = fs.statSync(DB_PATH); stat = { size: s.size, mtime: new Date(s.mtime).toISOString().replace('T', ' ').slice(0, 19) }; } catch (e) { /* ignore */ }
  const g = (sql, ...p) => { try { const r = q.get(sql, ...p); return r ? Number(Object.values(r)[0]) : 0; } catch (e) { return 0; } };
  const latest = (sql, ...p) => { try { const r = q.get(sql, ...p); return r ? Object.values(r)[0] : null; } catch (e) { return null; } };

  sendJson(res, {
    service: {
      node: process.version,
      pid: process.pid,
      platform: `${process.platform} ${process.arch}`,
      cwd: process.cwd(),
      dir: __dirname,
      startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString().replace('T', ' ').slice(0, 19),
      uptimeSeconds: Math.round(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1048576)
    },
    database: {
      path: DB_PATH,
      bytes: stat.size,
      modifiedAt: stat.mtime,
      tableCount: tables.length,
      totalRows
    },
    counts,
    capture: (() => {
      let sessions = [];
      try { sessions = db.listPcapSessions(); } catch (e) { /* ignore */ }
      const live = liveSnapshot() || {};
      return {
        sessions: sessions.map(s => ({
          clientId: s.client_id, lastSeen: s.last_seen, packets: Number(s.packet_count) || 0,
          idleSeconds: s.idle_seconds == null ? null : Number(s.idle_seconds), online: Number(s.idle_seconds) <= 120
        })),
        liveClients: live.captureClients == null ? null : live.captureClients,
        webClients: live.webClients == null ? null : live.webClients,
        lastUpload: live.lastKind ? { kind: live.lastKind, rows: live.lastRows, at: live.lastAt } : null
      };
    })(),
    freshness: {
      teamUser: latest('SELECT MAX(snap_date) FROM team_user'),
      teamUserDay: latest('SELECT MAX(snap_time) FROM team_user_day'),
      battleReportOther: latest('SELECT MAX(time_str) FROM battle_report_other'),
      attendance: latest('SELECT MAX(time_str) FROM attack_attendance'),
      lastCapture: latest('SELECT MAX(last_seen) FROM pcap_session')
    },
    platform: {
      users: g('SELECT COUNT(*) FROM users'),
      activeUsers: g("SELECT COUNT(*) FROM users WHERE status <> 'disabled'"),
      siteAdmins: g("SELECT COUNT(*) FROM users WHERE platform_role = '站长' AND status <> 'disabled'"),
      alliances: g('SELECT COUNT(*) FROM alliances'),
      members: g('SELECT COUNT(*) FROM alliance_members'),
      tasks: g('SELECT COUNT(*) FROM alliance_tasks'),
      pendingFeedback: g("SELECT COUNT(*) FROM feedback WHERE status IS NULL OR status = '待处理'"),
      openPosts: g("SELECT COUNT(*) FROM forum_posts WHERE status IS NULL OR status = 'open'"),
      tokens: g('SELECT COUNT(*) FROM auth_tokens')
    }
  });
}));

/* ============================== 数据浏览 / 导出 / 备份 ============================== */
router.get('/tables', wrap((req, res) => {
  const names = allTableNames();
  sendJson(res, names.map(name => ({
    name,
    rows: rowCount(name),
    group: CAPTURE_TABLES.includes(name) ? '已获取数据' : (PLATFORM_TABLES.includes(name) ? '平台数据' : '其他'),
    columns: columnsOf(name)
  })));
}));

router.get('/table/:name', wrap((req, res) => {
  const table = assertTable(req.params.name);
  const cols = columnsOf(table);
  const { size, page, offset } = pageCount(req.query.size, req.query.page);
  const search = String(req.query.search || '').trim();
  const where = [];
  const params = [];
  if (search) {
    const textCols = cols.filter(c => !c.pk && /TEXT|CHAR|CLOB/i.test(c.type || 'TEXT')).map(c => c.name).slice(0, 10);
    if (textCols.length) {
      where.push('(' + textCols.map(c => `"${c}" LIKE ?`).join(' OR ') + ')');
      textCols.forEach(() => params.push('%' + search + '%'));
    }
  }
  const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
  let by = String(req.query.by || '');
  if (!cols.some(c => c.name === by)) by = cols.some(c => c.name === 'id') ? 'id' : (cols[0] && cols[0].name) || '';
  const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const orderSql = by ? ` ORDER BY "${by}" ${dir}` : '';
  const totalRow = q.get(`SELECT COUNT(*) AS c FROM ${table}${whereSql}`, ...params);
  const rows = q.all(`SELECT * FROM ${table}${whereSql}${orderSql} LIMIT ? OFFSET ?`, ...params, size, offset);
  sendJson(res, { table, columns: cols, rows, total: Number(totalRow ? totalRow.c : 0), page, size });
}));

router.get('/export/:name', wrap((req, res) => {
  const table = assertTable(req.params.name);
  const cols = columnsOf(table).map(c => c.name);
  const rows = q.all(`SELECT * FROM ${table} LIMIT 200000`);
  const file = `${table}-${stamp()}`;
  if (String(req.query.format || 'csv').toLowerCase() === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file}.json"`);
    return res.send(JSON.stringify(rows, null, 2));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file}.csv"`);
  res.send(toCsv(cols, rows));
}));

router.get('/backups', wrap((req, res) => sendJson(res, listBackups())));

router.post('/backup', wrap((req, res) => sendJson(res, createBackup((req.body && req.body.reason) || '手动备份'))));

router.get('/backup/:file', wrap((req, res) => {
  const p = backupPath(req.params.file);
  /* 【2026-12-01】库文件现在是私有的 STZDB1+gzip 存储格式，直接 res.download 会
   * 给用户一个打不开的二进制包。下载时解码回明文 SQLite，用户拿到的是标准 .sqlite。
   * 老的纯 gzip 备份（.sqlite.gz）和更老的明文备份也都由 decodeDeep 统一还原。 */
  let plain;
  try { plain = dbcodec.decodeDeep(fs.readFileSync(p)); } catch (e) { plain = fs.readFileSync(p); }
  const name = path.basename(p).replace(/\.gz$/, '');
  res.setHeader('Content-Type', 'application/vnd.sqlite3');
  res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.send(plain);
}));

// 备份调度器状态（是否在跑、保留策略、最近一次备份）
router.get('/backup-status', wrap((req, res) => {
  const list = listBackups();
  sendJson(res, {
    scheduler: backupScheduler
      ? (typeof backupScheduler.status === 'function' ? backupScheduler.status() : backupScheduler)
      : { running: false },
    selfCheck: backup.startupSelfCheck(),
    count: list.length,
    latest: list[0] || null,
    dbPath: DB_PATH,
    dbBytes: (() => { try { return fs.statSync(DB_PATH).size; } catch (e) { return 0; } })()
  });
}));

// 手动触发一次定时备份（测试用：hourly / daily）
router.post('/backup/run', wrap((req, res) => {
  const kind = String((req.body && req.body.kind) || 'hourly');
  if (!backupScheduler) return sendJson(res, { ok: false, error: '备份调度器未启动' });
  const r = kind === 'daily'
    ? backupScheduler.doDaily('手动触发每日备份')
    : backupScheduler.doHourly('手动触发小时备份');
  sendJson(res, r ? { ok: true, file: r.file, bytes: r.bytes } : { ok: false, error: '备份失败' });
}));

// 校验某个备份文件是否可用
router.get('/backup-verify/:file', wrap((req, res) => {
  const file = String(req.params.file || '');
  if (!/^(backup|daily)-\d{8}-\d{6}(-\d+)?\.sqlite$/.test(file)) badRequest('备份文件名不合法');
  sendJson(res, { file, ...backup.verifyBackup(file) });
}));

/* ============================== 账号与权限 ============================== */
function allianceNames() {
  const map = {};
  try { q.all('SELECT id, name FROM alliances').forEach(a => { map[a.id] = a.name; }); } catch (e) { /* ignore */ }
  return map;
}
function userRows() {
  const names = allianceNames();
  return q.all('SELECT * FROM users ORDER BY id').map(u => ({
    ...features.sanitizeUser(u),
    // 有效等级：过期后自动按 0 显示，但原始 member_level 仍留着，方便站长看到「曾发过几级」
    tierLevel: features.tierOf(u),
    tierExpired: features.tierExpired(u),
    tierDaysLeft: features.tierDaysLeft(u),
    permLine: features.permLineFor(u),
    subId: features.subscriptionIdOf(u.id),
    allianceName: names[u.alliance_id] || '',
    tokens: (() => { try { return Number(q.get('SELECT COUNT(*) AS c FROM auth_tokens WHERE user_id = ?', u.id).c); } catch (e) { return 0; } })()
  }));
}
function allianceRows() {
  return q.all('SELECT * FROM alliances ORDER BY id').map(a => ({
    id: a.id, name: a.name, kind: a.kind, parentId: a.parent_id, mergedView: a.merged_view,
    createdAt: a.created_at,
    members: Number(q.get('SELECT COUNT(*) AS c FROM alliance_members WHERE alliance_id = ?', a.id).c),
    accounts: Number(q.get('SELECT COUNT(*) AS c FROM users WHERE alliance_id = ?', a.id).c),
    subAlliances: q.all('SELECT id, name FROM alliances WHERE parent_id = ?', a.id).map(s => ({ id: s.id, name: s.name }))
  }));
}

router.get('/users', wrap((req, res) => {
  const kw = String(req.query.search || '').trim();
  let rows = userRows();
  if (kw) {
    const k = kw.toLowerCase();
    rows = rows.filter(u => [u.username, u.nickname, u.gameName, u.gameId, u.server, u.platformRole, u.allianceRank, u.groupName, u.subId]
      .some(v => String(v || '').toLowerCase().includes(k)));
  }
  sendJson(res, rows);
}));

router.post('/users', wrap((req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim();
  const gameName = String(b.gameName || '').trim();
  const gameId = String(b.gameId || '').trim();
  const password = String(b.password || '');
  if (!username) badRequest('请填写登录账号');
  if (!gameName) badRequest('请填写游戏昵称');
  if (!gameId) badRequest('请填写游戏编号');
  if (password.length < 6) badRequest('密码至少 6 位');
  if (q.get('SELECT id FROM users WHERE username = ?', username)) badRequest('该登录账号已存在');
  if (q.get('SELECT id FROM users WHERE game_id = ?', gameId)) badRequest('该游戏编号已被占用');
  const role = ['站长', '同盟管理', '同盟成员'].includes(b.platformRole) ? b.platformRole : '同盟成员';
  const level = ADMIN_TIERS.includes(Number(b.memberLevel)) ? Number(b.memberLevel) : 0;
  const days = Number(b.memberDays);
  // 5 / 6 是签发档：默认永久（NULL）；显式给了天数才按天数算。2/3 默认 60 天，4 默认 7 天。
  // 站长显式填「永久」时直接置 NULL，不受档位默认值影响。
  const defDays = features.tierDays(level);
  const useDays = Number.isFinite(days) && days > 0 ? days : defDays;
  const expireAt = wantsPermanent(b.permanent) || wantsPermanent(b.memberDays) ? null
    : (useDays ? features.addDaysText(now(), useDays) : null);
  q.run(`INSERT INTO users (username,password_hash,nickname,game_name,game_id,server,platform_role,alliance_id,alliance_rank,game_rank,member_level,member_expire_at,game_id_at,group_name,status,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    username, features.hashPassword(password), String(b.nickname || gameName), gameName, gameId,
    String(b.server || '默认区'), role, b.allianceId ? Number(b.allianceId) : null,
    b.allianceRank || '成员', String(b.gameRank || '').trim().slice(0, 12) || null, level, expireAt, now(),
    b.groupName || '', 'active', now());
  const id = q.lastInsertRowid();
  // 站长直接建号也要走一遍自动匹配：优先按数字 ID 认领已有成员行，其次按游戏名，都没有才新增
  let join = null;
  if (b.allianceId) {
    const a = q.get('SELECT * FROM alliances WHERE id = ?', Number(b.allianceId));
    if (a) join = features.linkMember(a, { id, game_id: gameId, game_name: gameName }, b.gameRank || b.allianceRank || '');
  }
  sendJson(res, {
    ok: true, id,
    user: features.sanitizeUser(q.get('SELECT * FROM users WHERE id = ?', id)),
    perm: features.permLineFor(q.get('SELECT * FROM users WHERE id = ?', id)),
    join
  });
}));

router.put('/users/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  const u = q.get('SELECT * FROM users WHERE id = ?', id);
  if (!u) return res.status(404).json({ error: '账号不存在' });
  const b = req.body || {};
  const cols = [];
  const vals = [];
  const set = (col, val) => { cols.push(`${col} = ?`); vals.push(val); };
  if (b.platformRole) {
    if (!['站长', '同盟管理', '同盟成员'].includes(b.platformRole)) badRequest('角色不合法');
    if (u.platform_role === '站长' && b.platformRole !== '站长' && adminCount() <= 1) badRequest('至少保留一名站长');
    set('platform_role', b.platformRole);
  }
  if (b.allianceId !== undefined) set('alliance_id', b.allianceId ? Number(b.allianceId) : null);
  if (b.allianceRank) set('alliance_rank', b.allianceRank);
  // 【2026-11-26】站长后台可直接写「天数」或「永久」，不必改等级再续期：
  //   memberDays = 正整数 → 从今天起 N 天；permanent=true / memberDays='永久' → 清空到期时间；
  //   两者都不传 → 按等级默认（2/3=60 天、4=7 天、5/6/0=永久），同等级保存不清零。
  const perm = wantsPermanent(b.permanent) || wantsPermanent(b.memberDays);
  if (b.memberLevel !== undefined) {
    const lv = Number(b.memberLevel);
    if (!ADMIN_TIERS.includes(lv)) badRequest('会员等级只能是 0 / 2 / 3 / 4 / 5 / 6');
    set('member_level', lv);
    set('member_expire_at', features.tierExpiryFor(lv, b.memberDays, u, perm));
  } else if (b.memberDays !== undefined || b.permanent !== undefined) {
    // 只改有效期，不动等级（列表里直接改天数/永久走这里）
    if (!perm) {
      const days = Number(b.memberDays);
      if (!Number.isFinite(days) || days <= 0 || days > 36500) badRequest('有效期请填 1-36500 天的整数或「永久」');
      set('member_expire_at', features.addDaysText(now(), days));
    } else {
      set('member_expire_at', null);
    }
  }
  if (b.gameRank !== undefined) set('game_rank', String(b.gameRank).trim().slice(0, 12) || null);
  if (b.gameId !== undefined && b.gameId) {
    const gid = String(b.gameId).trim();
    if (!/^#\d+$/.test(gid)) badRequest('游戏 ID 格式应为 #数字');
    // 【2026-11-21】游戏 ID 允许重复，不再查占用
    set('game_id', gid);
    set('game_id_at', now());
  }
  if (b.clearGameIdCooldown) set('game_id_at', null);
  if (b.groupName !== undefined) set('group_name', b.groupName || '');
  if (b.status) {
    if (!['active', 'disabled'].includes(b.status)) badRequest('状态不合法');
    if (u.platform_role === '站长' && b.status === 'disabled' && activeAdminCount() <= 1) badRequest('至少保留一名可用站长');
    if (id === req.user.id && b.status === 'disabled') badRequest('不能停用当前登录的账号');
    set('status', b.status);
  }
  if (b.nickname !== undefined) set('nickname', b.nickname || u.game_name);
  if (b.gameName !== undefined) set('game_name', b.gameName || u.game_name);
  if (b.server !== undefined) set('server', b.server || u.server);
  if (!cols.length) return sendJson(res, { ok: true, user: features.sanitizeUser(u) });
  q.run(`UPDATE users SET ${cols.join(', ')} WHERE id = ?`, ...vals, id);
  const after = q.get('SELECT * FROM users WHERE id = ?', id);
  // 站长签发「掌幕（站长签发）」时给用户写站内通知，下次进站弹窗提醒
  if (b.memberLevel !== undefined) {
    try { features.notifyTierChange(u, Number(b.memberLevel), req.user); } catch (e) { /* 通知失败不影响改级 */ }
  }
  if (after.alliance_id && after.game_name) {
    // 认人先认数字 ID 再认游戏名：改过 ID 的账号若只按名字找会插出第二行成员
    const m = (u.game_id ? q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND game_id = ?', after.alliance_id, u.game_id) : null)
      || q.get('SELECT * FROM alliance_members WHERE alliance_id = ? AND member_name = ?', after.alliance_id, u.game_name || after.game_name);
    if (m) q.run('UPDATE alliance_members SET rank = ?, group_name = ?, game_id = ?, member_name = ? WHERE id = ?',
      after.alliance_rank || '成员', after.group_name || '', after.game_id || m.game_id || null, after.game_name, m.id);
    else q.run('INSERT OR IGNORE INTO alliance_members (alliance_id, member_name, game_id, rank, group_name, joined_at) VALUES (?,?,?,?,?,?)',
      after.alliance_id, after.game_name, after.game_id, after.alliance_rank || '成员', after.group_name || '', now());
  }
  sendJson(res, { ok: true, user: features.sanitizeUser(after) });
}));

function adminCount() {
  return Number(q.get("SELECT COUNT(*) AS c FROM users WHERE platform_role = '站长'").c);
}
function activeAdminCount() {
  return Number(q.get("SELECT COUNT(*) AS c FROM users WHERE platform_role = '站长' AND status <> 'disabled'").c);
}

router.post('/users/:id/password', wrap((req, res) => {
  const id = Number(req.params.id);
  const pwd = String((req.body || {}).password || '');
  if (pwd.length < 6) badRequest('密码至少 6 位');
  if (!q.get('SELECT id FROM users WHERE id = ?', id)) return res.status(404).json({ error: '账号不存在' });
  q.run('UPDATE users SET password_hash = ? WHERE id = ?', features.hashPassword(pwd), id);
  sendJson(res, { ok: true });
}));

router.post('/users/:id/revoke', wrap((req, res) => {
  const id = Number(req.params.id);
  q.run('DELETE FROM auth_tokens WHERE user_id = ?', id);
  sendJson(res, { ok: true });
}));

router.delete('/users/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  const u = q.get('SELECT * FROM users WHERE id = ?', id);
  if (!u) return res.status(404).json({ error: '账号不存在' });
  if (id === req.user.id) badRequest('不能删除当前登录的账号');
  if (u.platform_role === '站长' && adminCount() <= 1) badRequest('至少保留一名站长');
  if (String(req.body && req.body.confirm || '') !== u.username) badRequest('请输入登录账号以确认删除');
  q.run('DELETE FROM auth_tokens WHERE user_id = ?', id);
  q.run('DELETE FROM feedback WHERE user_id = ?', id);
  q.run('DELETE FROM users WHERE id = ?', id);
  sendJson(res, { ok: true });
}));

/* ============================== 会员分发（订阅ID → 账号 → 直接签发） ==============================
   用户付款只备注 5 位订阅ID，站长在这里凭 ID 精确定人，不必再猜昵称/金额。
   订阅ID由账号 id 双射生成，固定不变，见 features.subscriptionIdOf。 */
function normalizeSubId(v) {
  const s = String(v == null ? '' : v).replace(/[\s#-]/g, '');
  return /^\d{5}$/.test(s) ? s : '';
}
function userBySubId(sid) {
  return q.all('SELECT * FROM users').find(u => features.subscriptionIdOf(u.id) === sid) || null;
}
function distributeUserView(u) {
  return {
    id: u.id,
    subId: features.subscriptionIdOf(u.id),
    username: u.username,
    nickname: u.nickname || u.game_name,
    gameName: u.game_name,
    gameId: u.game_id,
    server: u.server,
    platformRole: u.platform_role,
    allianceName: allianceNames()[u.alliance_id] || '',
    status: u.status,
    createdAt: u.created_at,
    memberLevel: Number(u.member_level) || 0,
    tierLevel: features.tierOf(u),
    memberLabel: features.tierLabel(features.tierOf(u)),
    memberExpireAt: u.member_expire_at || '',
    memberDaysLeft: features.tierDaysLeft(u),
    memberExpired: features.tierExpired(u)
  };
}
function distributeLogView(r) {
  return {
    id: r.id, subId: r.sub_id, targetId: r.target_id, targetName: r.target_name || '',
    fromLevel: Number(r.from_level) || 0, toLevel: Number(r.to_level) || 0,
    days: Number(r.days) || 0, permanent: !!r.permanent, stack: !!r.stack,
    operatorName: r.operator_name || '', note: r.note || '', createdAt: r.created_at || ''
  };
}

router.get('/member-distribute/lookup', wrap((req, res) => {
  const sid = normalizeSubId(req.query.sid || req.query.subId);
  if (!sid) return sendJson(res, { ok: false, error: '订阅ID是5位数字' });
  const u = userBySubId(sid);
  const recent = q.all('SELECT * FROM member_distribute_log WHERE sub_id = ? ORDER BY id DESC LIMIT 20', sid).map(distributeLogView);
  if (!u) return sendJson(res, { ok: false, error: '没有找到该订阅ID对应的账号', subId: sid, recent });
  sendJson(res, { ok: true, subId: sid, user: distributeUserView(u), recent });
}));

router.post('/member-distribute/lookup', wrap((req, res) => {
  const b = req.body || {};
  const sid = normalizeSubId(b.sid || b.subId);
  if (!sid) return sendJson(res, { ok: false, error: '订阅ID是5位数字' });
  const u = userBySubId(sid);
  const recent = q.all('SELECT * FROM member_distribute_log WHERE sub_id = ? ORDER BY id DESC LIMIT 20', sid).map(distributeLogView);
  if (!u) return sendJson(res, { ok: false, error: '没有找到该订阅ID对应的账号', subId: sid, recent });
  sendJson(res, { ok: true, subId: sid, user: distributeUserView(u), recent });
}));

router.get('/member-distribute/recent', wrap((req, res) => {
  const rows = q.all('SELECT * FROM member_distribute_log ORDER BY id DESC LIMIT 30').map(distributeLogView);
  sendJson(res, { ok: true, rows });
}));

router.post('/member-distribute/grant', wrap((req, res) => {
  const b = req.body || {};
  const sid = normalizeSubId(b.sid || b.subId);
  if (!sid) badRequest('订阅ID必须是5位数字');
  const u = userBySubId(sid);
  if (!u) badRequest('没有找到该订阅ID对应的账号，请核对5位订阅ID');
  const lv = Number(b.level);
  if (!ADMIN_TIERS.includes(lv)) badRequest('会员等级只能是 0 / 2 / 3 / 4 / 5 / 6');
  const permanent = wantsPermanent(b.permanent) || wantsPermanent(b.days);
  let days = 0;
  if (!permanent && b.days !== undefined && b.days !== null && String(b.days).trim() !== '') {
    days = Number(b.days);
    if (!Number.isInteger(days) || days <= 0 || days > 36500) badRequest('天数请填 1-36500 的整数，或勾选「永久」');
  }
  const stack = b.stack === true || b.stack === '1' || b.stack === 'true';
  let expireAt;
  if (permanent) {
    expireAt = null;
  } else if (days > 0) {
    // 叠加：当前等级仍有效时从原到期日往后接；否则从今天起算
    const keepBase = stack && !features.tierExpired(u) && u.member_expire_at && u.member_expire_at > now();
    expireAt = features.addDaysText(keepBase ? u.member_expire_at : now(), days);
  } else {
    expireAt = features.tierExpiryFor(lv, null, u, false);
  }
  q.run('UPDATE users SET member_level = ?, member_expire_at = ? WHERE id = ?', lv, expireAt, u.id);
  const after = q.get('SELECT * FROM users WHERE id = ?', u.id);
  const note = String(b.note || '').trim().slice(0, 200);
  q.run(`INSERT INTO member_distribute_log
      (target_id, sub_id, target_name, from_level, to_level, days, permanent, stack, operator_id, operator_name, note, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    u.id, sid, u.nickname || u.game_name || '', Number(u.member_level) || 0, lv,
    days, permanent ? 1 : 0, stack ? 1 : 0, req.user.id,
    req.user.nickname || req.user.username || '', note, now());
  try { features.notifyTierChange(u, lv, req.user); } catch (e) { /* 通知失败不影响分发 */ }
  try {
    features.pushNotification(u.id, 'level', '会员已到账：' + features.tierLabel(lv),
      '站长已通过订阅ID ' + sid + ' 为你开通「' + features.tierLabel(lv) + '」' +
      (expireAt ? '，有效期至 ' + expireAt : '，永久有效') + '。如有疑问请联系站长。',
      { level: lv, subId: sid, expireAt: expireAt || '' });
  } catch (e) { /* 通知失败不影响分发 */ }
  features.audit(req, 'member_distribute', {
    targetType: 'user', targetId: u.id, targetName: u.nickname || u.game_name || u.username,
    detail: { subId: sid, fromLevel: Number(u.member_level) || 0, toLevel: lv, days, permanent, stack, note }
  });
  sendJson(res, { ok: true, subId: sid, user: distributeUserView(after), level: lv, expireAt: expireAt || '' });
}));

/* ============================== 同盟 ============================== */
router.get('/alliances', wrap((req, res) => sendJson(res, allianceRows())));

router.post('/alliances', wrap((req, res) => {
  const name = String((req.body || {}).name || '').trim();
  if (!name) badRequest('请填写同盟名称');
  // 【2026-11-18】允许同盟重名，唯一标识为同盟号
  q.run('INSERT INTO alliances (name,kind,parent_id,merged_view,created_by,created_at,founder_id) VALUES (?,?,?,?,?,?,?)',
    name, (req.body.kind === 'sub' ? 'sub' : 'main'), req.body.parentId ? Number(req.body.parentId) : null, 1, req.user.id, now(), req.user.id);
  const newId = q.lastInsertRowid();
  try { require('./account_system').ensurePublicId(newId); } catch (e) {}
  sendJson(res, { ok: true, id: newId });
}));

router.put('/alliances/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  const a = q.get('SELECT * FROM alliances WHERE id = ?', id);
  if (!a) return res.status(404).json({ error: '同盟不存在' });
  const b = req.body || {};
  if (b.name !== undefined) {
    const name = String(b.name || '').trim();
    if (!name) badRequest('同盟名称不能为空');
    // 【2026-11-18】允许重名
    q.run('UPDATE alliances SET name = ? WHERE id = ?', name, id);
  }
  if (b.kind !== undefined) q.run('UPDATE alliances SET kind = ? WHERE id = ?', b.kind === 'sub' ? 'sub' : 'main', id);
  if (b.parentId !== undefined) {
    const pid = b.parentId ? Number(b.parentId) : null;
    if (pid === id) badRequest('不能把同盟挂到自己下面');
    q.run('UPDATE alliances SET parent_id = ? WHERE id = ?', pid, id);
  }
  sendJson(res, { ok: true });
}));

router.delete('/alliances/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  const a = q.get('SELECT * FROM alliances WHERE id = ?', id);
  if (!a) return res.status(404).json({ error: '同盟不存在' });
  if (String(req.body && req.body.confirm || '') !== a.name) badRequest('请输入同盟名称以确认删除');
  const backup = createBackup(`删除同盟 ${a.name} 前自动备份`);
  const kids = q.all('SELECT id FROM alliances WHERE parent_id = ?', id).map(r => r.id);
  const ids = [id, ...kids];
  for (const aid of ids) {
    const sb = q.get('SELECT id FROM sandboxes WHERE alliance_id = ?', aid);
    if (sb) {
      q.run('DELETE FROM sandbox_tiles WHERE sandbox_id = ?', sb.id);
      q.run('DELETE FROM sandbox_allies WHERE sandbox_id = ?', sb.id);
      q.run('DELETE FROM sandboxes WHERE id = ?', sb.id);
    }
    q.run('DELETE FROM alliance_members WHERE alliance_id = ?', aid);
    q.run('DELETE FROM alliance_tasks WHERE alliance_id = ?', aid);
    q.run('DELETE FROM member_files WHERE alliance_id = ?', aid);
    q.run('DELETE FROM road_reports WHERE alliance_id = ?', aid);
    q.run('DELETE FROM data_visibility WHERE alliance_id = ?', aid);
    q.run('DELETE FROM alliance_contribution_config WHERE alliance_id = ?', aid);
    q.run('DELETE FROM alliance_merge WHERE main_alliance_id = ? OR sub_alliance_id = ?', aid, aid);
    q.run('DELETE FROM forum_replies WHERE post_id IN (SELECT id FROM forum_posts WHERE alliance_id = ?)', aid);
    q.run('DELETE FROM forum_posts WHERE alliance_id = ?', aid);
    q.run('UPDATE users SET alliance_id = NULL WHERE alliance_id = ?', aid);
    q.run('DELETE FROM alliances WHERE id = ?', aid);
  }
  sendJson(res, { ok: true, removed: ids, backup });
}));

/* ============================== 内容运营 ============================== */
router.get('/content', wrap((req, res) => {
  const ann = q.all('SELECT * FROM announcements ORDER BY id DESC LIMIT 20');
  const plain = ann.find(a => !String(a.content || '').startsWith('__downloads__'));
  // 下载位统一存在 download_links 表；公告历史里那条 __downloads__ 记录是旧版本遗留，只作展示
  const downloads = db.listDownloads().map(r => ({
    id: Number(r.id), name: r.name, url: r.url, sort: Number(r.sort) || 0,
    key: r.key || '', version: r.version || '', updated: r.updated || '', desc: r.desc || ''
  }));
  sendJson(res, {
    announcement: {
      content: (plain && plain.content) || '',
      title: (plain && plain.title) || '',
      popup: plain ? (Number(plain.popup) ? 1 : 0) : 0,
      updatedAt: plain && plain.updated_at,
      id: plain && plain.id
    },
    contact: features.contactOf ? features.contactOf() : { text: '', qr: '', qrNote: '', updatedAt: '' },
    downloads,
    history: ann.slice(0, 10).map(a => ({ id: a.id, updatedAt: a.updated_at, kind: String(a.content || '').startsWith('__downloads__') ? '下载位（旧）' : '公告' }))
  });
}));

router.post('/announcement', wrap((req, res) => {
  const body = req.body || {};
  const content = String(body.content || '');
  const title = String(body.title || '');
  const popup = body.popup ? 1 : 0;
  q.run('INSERT INTO announcements (content,title,popup,updated_by,updated_at) VALUES (?,?,?,?,?)',
    content, title, popup, req.user.id, now());
  sendJson(res, { ok: true });
}));

router.get('/downloads', wrap((req, res) => {
  const rows = db.listDownloads().map(r => ({
    id: Number(r.id),
    name: r.name,
    url: r.url,
    sort: Number(r.sort) || 0,
    key: r.key || '',
    version: r.version || '',
    updated: r.updated || '',
    desc: r.desc || '',
    createdAt: r.created_at
  }));
  sendJson(res, rows);
}));

router.post('/downloads', wrap((req, res) => {
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const url = String(body.url || '').trim();
  if (!name) badRequest('请填写下载名称');
  if (!url) badRequest('请填写下载链接');
  const sort = Number(body.sort);
  const id = db.addDownload(name, url, Number.isFinite(sort) ? sort : 0, {
    key: body.key, version: body.version, updated: body.updated, desc: body.desc
  });
  sendJson(res, { ok: true, id });
}));

router.put('/downloads/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  if (!id) badRequest('下载项 ID 不合法');
  const body = req.body || {};
  if (body.name !== undefined && !String(body.name || '').trim()) badRequest('下载名称不能为空');
  if (body.url !== undefined && !String(body.url || '').trim()) badRequest('下载链接不能为空');
  if (!db.updateDownload(id, body)) return res.status(404).json({ error: '下载项不存在' });
  sendJson(res, { ok: true });
}));

router.delete('/downloads/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  if (!id) badRequest('下载项 ID 不合法');
  if (!q.get('SELECT id FROM download_links WHERE id = ?', id)) return res.status(404).json({ error: '下载项不存在' });
  db.deleteDownload(id);
  sendJson(res, { ok: true });
}));

router.get('/forum', wrap((req, res) => {
  const kw = String(req.query.search || '').trim();
  const like = '%' + kw + '%';
  const where = kw ? ' WHERE (p.title LIKE ? OR p.content LIKE ? OR p.nickname LIKE ?)' : '';
  const params = kw ? [like, like, like] : [];
  const rows = q.all(`SELECT p.*, (SELECT COUNT(*) FROM forum_replies r WHERE r.post_id = p.id) AS reply_count
    FROM forum_posts p${where} ORDER BY p.id DESC LIMIT 200`, ...params);
  sendJson(res, rows.map(r => ({
    id: r.id, userId: r.user_id, nickname: r.nickname, allianceId: r.alliance_id, category: r.category,
    title: r.title, content: r.content, contact: r.contact, createdAt: r.created_at, status: r.status || 'open',
    replies: Number(r.reply_count)
  })));
}));

router.put('/forum/posts/:id', wrap((req, res) => {
  const status = (req.body || {}).status === 'closed' ? 'closed' : 'open';
  q.run('UPDATE forum_posts SET status = ? WHERE id = ?', status, Number(req.params.id));
  sendJson(res, { ok: true });
}));

router.delete('/forum/posts/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  q.run('DELETE FROM forum_replies WHERE post_id = ?', id);
  q.run('DELETE FROM forum_posts WHERE id = ?', id);
  sendJson(res, { ok: true });
}));

router.delete('/forum/replies/:id', wrap((req, res) => {
  q.run('DELETE FROM forum_replies WHERE id = ?', Number(req.params.id));
  sendJson(res, { ok: true });
}));

router.get('/feedback', wrap((req, res) => {
  const onlyOpen = req.query.status === 'open';
  sendJson(res, q.all(`SELECT * FROM feedback ${onlyOpen ? "WHERE status IS NULL OR status = '待处理'" : ''} ORDER BY id DESC LIMIT 500`)
    .map(f => ({ id: f.id, userId: f.user_id, nickname: f.nickname, kind: f.kind, content: f.content, status: f.status || '待处理', createdAt: f.created_at })));
}));

router.put('/feedback/:id', wrap((req, res) => {
  const status = (req.body || {}).status === '待处理' ? '待处理' : '已处理';
  q.run('UPDATE feedback SET status = ? WHERE id = ?', status, Number(req.params.id));
  sendJson(res, { ok: true });
}));

router.delete('/feedback/:id', wrap((req, res) => {
  q.run('DELETE FROM feedback WHERE id = ?', Number(req.params.id));
  sendJson(res, { ok: true });
}));

/* ============================== 危险操作 ============================== */
router.get('/danger', wrap((req, res) => {
  sendJson(res, {
    clearable: CAPTURE_TABLES.filter(t => allTableNames().includes(t)).map(t => ({ table: t, rows: rowCount(t) })),
    backups: listBackups().slice(0, 5),
    note: '清空数据获取表前会自动生成一份数据库备份；平台账号与同盟数据不在可清空范围内。'
  });
}));

router.post('/data/clear', wrap((req, res) => {
  const b = req.body || {};
  const table = assertClearable(b.table);
  if (String(b.confirm || '').trim() !== table) badRequest(`请输入表名 ${table} 以确认清空`);
  const backup = createBackup(`清空 ${table} 前自动备份`);
  const before = rowCount(table);
  q.run(`DELETE FROM ${table}`);
  try { q.run('DELETE FROM sqlite_sequence WHERE name = ?', table); } catch (e) { /* 表无自增列 */ }
  db.persist();
  // 审计：清表是不可逆操作，必须留痕
  features.audit(req, 'table_clear', {
    targetType: 'table', targetId: table, targetName: table,
    detail: `清空数据表 ${table}，删除 ${before} 行；备份 ${backup.file}`
  });
  console.log(`[admin] ${req.user.username} 清空了数据表 ${table}（${before} 行），备份：${backup.file}`);
  sendJson(res, { ok: true, table, deleted: before, backup });
}));

/* ============================== 收款管理 ============================== */
/** 收款方式说明（前端下拉用） */
const PAY_MODE_LABEL = {
  manual: '手动收款（上传收款码，付款后人工核销）',
  aggregator: '自动识别到账（免签聚合支付平台回调）',
  mock: '测试模式（不真实扣款）',
};

/** 收款设置 + 收款码 */
router.get('/pay-settings', wrap((req, res) => {
  const qr = pay.qrInfo();
  sendJson(res, {
    mode: pay.activeMode(),
    modeLabel: PAY_MODE_LABEL[pay.activeMode()] || pay.activeMode(),
    modes: Object.keys(PAY_MODE_LABEL).map(k => ({ value: k, label: PAY_MODE_LABEL[k] })),
    qrImage: qr.image,
    qrNote: qr.note,
    qrMethod: qr.method,
    counts: db.countPayOrdersByStatus(),
  });
}));

/** 切换收款方式 / 改收款说明 */
router.put('/pay-settings', wrap((req, res) => {
  const b = req.body || {};
  if (b.mode != null) {
    const m = String(b.mode);
    if (!PAY_MODE_LABEL[m]) badRequest('收款方式不合法');
    db.setPaySetting('active_mode', m);
  }
  if (b.qrNote != null) db.setPaySetting('qr_note', String(b.qrNote).slice(0, 300));
  if (b.qrMethod != null) db.setPaySetting('qr_method', String(b.qrMethod).slice(0, 50));
  features.audit(req, 'pay_settings', {
    targetType: 'pay', targetId: 'settings', targetName: '收款设置',
    detail: `收款方式=${db.getPaySetting('active_mode', '')}，说明=${db.getPaySetting('qr_note', '')}`,
  });
  const qr = pay.qrInfo();
  sendJson(res, { ok: true, mode: pay.activeMode(), qrImage: qr.image, qrNote: qr.note, qrMethod: qr.method });
}));

/** 上传/替换收款二维码（base64 data URL，落 uploads 目录） */
router.post('/pay-qr', wrap((req, res) => {
  const dataUrl = (req.body || {}).image;
  if (!dataUrl) badRequest('缺少图片数据');
  const p = features.saveDataUrl(dataUrl, 'payqr');
  if (!p) badRequest('图片格式不支持，请上传 png / jpg / webp 图片');
  const old = db.getPaySetting('qr_image', null);
  db.setPaySetting('qr_image', p);
  // 旧图清掉，避免 uploads 无限膨胀
  if (old && String(old).startsWith('/uploads/')) {
    try { fs.unlinkSync(path.join(features.UPLOAD_DIR, path.basename(String(old)))); } catch (e) { /* ignore */ }
  }
  features.audit(req, 'pay_qr_upload', {
    targetType: 'pay', targetId: 'qr', targetName: '收款码',
    detail: `更新收款码：${p}`,
  });
  sendJson(res, { ok: true, qrImage: p });
}));

/** 删除收款码 */
router.delete('/pay-qr', wrap((req, res) => {
  const old = db.getPaySetting('qr_image', null);
  db.setPaySetting('qr_image', '');
  if (old && String(old).startsWith('/uploads/')) {
    try { fs.unlinkSync(path.join(features.UPLOAD_DIR, path.basename(String(old)))); } catch (e) { /* ignore */ }
  }
  features.audit(req, 'pay_qr_delete', {
    targetType: 'pay', targetId: 'qr', targetName: '收款码', detail: '删除收款码',
  });
  sendJson(res, { ok: true });
}));

/** 订单流水（含账号信息） */
router.get('/pay-orders', wrap((req, res) => {
  const status = req.query.status ? String(req.query.status) : null;
  const rows = db.listAllPayOrders({ status, limit: Number(req.query.limit) || 300 });
  sendJson(res, { orders: rows, counts: db.countPayOrdersByStatus(), mode: pay.activeMode() });
}));

/** 确认收款 → 自动开通会员（手动收款核心动作） */
router.post('/pay-orders/:orderNo/confirm', wrap((req, res) => {
  const orderNo = String(req.params.orderNo || '');
  const order = db.getPayOrder(orderNo);
  if (!order) badRequest('订单不存在');
  const r = pay.confirmOrder(orderNo, req.user.id, (req.body || {}).note);
  if (!r.ok) badRequest(r.reason || '核销失败');
  features.audit(req, 'pay_confirm', {
    targetType: 'pay_order', targetId: orderNo, targetName: orderNo,
    detail: `确认收款 ¥${order.amount}（${order.tier} 档），用户 #${order.user_id} → ${r.memberLabel || '-'}，到期 ${r.nextExpire || '-'}`,
  });
  features.pushNotification(order.user_id, 'pay',
    '会员已开通：' + (r.memberLabel || ''),
    `你的订单 ${orderNo}（¥${order.amount}）已确认收款，会员身份已生效。`,
    { orderNo, amount: order.amount, memberLabel: r.memberLabel });
  console.log(`[admin] ${req.user.username} 确认收款 ${orderNo}（¥${order.amount}），用户 #${order.user_id} → ${r.memberLabel}`);
  sendJson(res, { ok: true, ...r });
}));

/** 拒绝/关闭订单（用户申报了但没收到钱） */
router.post('/pay-orders/:orderNo/reject', wrap((req, res) => {
  const orderNo = String(req.params.orderNo || '');
  const order = db.getPayOrder(orderNo);
  if (!order) badRequest('订单不存在');
  if (order.status === 'paid') badRequest('订单已支付，不能关闭');
  const note = String((req.body || {}).note || '站长关闭：未收到款');
  db.closePayOrder(orderNo, note);
  features.audit(req, 'pay_reject', {
    targetType: 'pay_order', targetId: orderNo, targetName: orderNo,
    detail: `关闭订单 ${orderNo}：${note}`,
  });
  features.pushNotification(order.user_id, 'pay',
    '订单未确认收款',
    `订单 ${orderNo}（¥${order.amount}）未确认收款：${note}。如有疑问请联系站长。`,
    { orderNo });
  sendJson(res, { ok: true });
}));

/* 【2026-11-21】数字ID 抢注申诉已下线（游戏名称 / 游戏ID 允许重复），
   后台不再提供申诉列表与判ID操作。历史表 gameid_claims 只读保留。 */

exports.router = router;
exports.setLive = setLive;
exports.setBackupScheduler = setBackupScheduler;
