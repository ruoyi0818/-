/* v1_plus.js — v0.9.x / v1.0 需求里「长线增值 / 增值扩展 / 配套小体验」补齐模块
 * ==================================================================
 * 覆盖原始需求中此前留作路线图、未落地的部分：
 *  A 指挥增值扩展：指令定时发布、分团分组指挥看板、指令历史回放、语音播报设置
 *  B 长线增值：战报批量解析 / 批量汇总对比、云端模拟任务队列、
 *              赛季战绩报表（含分享图数据）、多盟总控面板
 *  C v1.0 配套：同盟共享队伍库 + 收藏 + 一键导入模拟器
 *  D 配套小体验：个人自有数据完整导出
 *  E 补齐：业务数据真正绑定赛季并支持按赛季隔离（原有 season_tags 只有标签+快照）
 *
 * 设计原则（沿用用户既定口径）：
 *  - 基础核心能力永久免费、不锁刚需：查询类对所有同盟成员开放；
 *    写入/高消耗类需要同盟管理或会员等级，且灰度可按盟关闭。
 *  - 同盟私有数据全部落 alliance_data/<aid>.sqlite（db.js ALLIANCE_TABLES）。
 *  - 跨盟读一律用 q.allA/getA(aid, ...) 显式切库，不依赖登录态的 allianceCtx。
 *  - 所有接口服务端二次鉴权，不依赖前端隐藏按钮。
 */
const express = require('express');
const crypto = require('crypto');
const DB = require('./db');
const unionName = require('./union_name');
const jobs = require('./job_slices');
const { q } = DB;
const features = require('./features');
const V1 = require('./v1_core');
const bus = require('./bus');
const sim = require('./sim');

const wrap = V1.wrap;
const stamp = V1.stamp;
const cut = V1.cut;
const safe = (fn, dft) => { try { return fn(); } catch (e) { return dft; } };
const inAid = (aid, fn) => DB.allianceCtx.run({ aid: Number(aid) || 0 }, fn);
const num = (v, d) => { const n = Number(v); return isFinite(n) ? n : (d || 0); };
const list = v => Array.isArray(v) ? v : [];

const FLAG = {
  root: 'plus.valueAdded',
  schedule: 'command.schedule',
  replay: 'command.replay',
  groups: 'command.groups',
  voice: 'command.voice',
  reports: 'report.batch',
  simQueue: 'sim.queue',
  seasonReport: 'season.report',
  console: 'console.multi',
  teams: 'team.shared',
  meExport: 'me.export'
};
const DEFAULT_FLAG_LIST = Object.keys(FLAG).map(k => [FLAG[k], 1, '增值能力：' + k]);

/* ============================== 建表 ============================== */
/* 主库（全局）：任务队列 / 赛季报表 / 用户跨端设置 / 导出审计 */
const MAIN_DDL = [
  `CREATE TABLE IF NOT EXISTS simulation_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_no TEXT, user_id INTEGER NOT NULL, user_name TEXT, alliance_id INTEGER,
    mode TEXT NOT NULL DEFAULT 'analyze', runs INTEGER NOT NULL DEFAULT 500,
    payload TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending',
    progress INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT,
    created_at TEXT, updated_at TEXT, started_at TEXT, finished_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_simjob_status ON simulation_jobs(status, id)`,
  `CREATE TABLE IF NOT EXISTS season_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    season_id INTEGER NOT NULL, alliance_id INTEGER NOT NULL, name TEXT,
    stats TEXT NOT NULL DEFAULT '{}', snapshot TEXT NOT NULL DEFAULT '{}',
    created_by TEXT, created_at TEXT, updated_at TEXT,
    UNIQUE(season_id, alliance_id)
  )`,
  `CREATE TABLE IF NOT EXISTS plus_user_settings (
    user_id INTEGER NOT NULL, key TEXT NOT NULL, value TEXT, updated_at TEXT,
    UNIQUE(user_id, key)
  )`,
  `CREATE TABLE IF NOT EXISTS plus_exports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, format TEXT,
    sections TEXT, rows INTEGER, created_at TEXT
  )`
];

/* 同盟私有库（需登记进 db.js ALLIANCE_TABLES） */
const ALLIANCE_DDL = [
  `CREATE TABLE IF NOT EXISTS alliance_command_schedule (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL, channel_id INTEGER NOT NULL DEFAULT 0,
    publisher_id INTEGER, publisher_name TEXT,
    title TEXT NOT NULL, content TEXT, coord_text TEXT,
    priority TEXT NOT NULL DEFAULT 'normal', due_at TEXT,
    scheduled_at TEXT NOT NULL, repeat_kind TEXT NOT NULL DEFAULT 'once',
    status TEXT NOT NULL DEFAULT 'pending', command_id INTEGER NOT NULL DEFAULT 0,
    season_id INTEGER NOT NULL DEFAULT 0,
    created_at TEXT, sent_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS ix_cmdsched_due ON alliance_command_schedule(alliance_id, status, scheduled_at)`,
  `CREATE TABLE IF NOT EXISTS alliance_command_group (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL, name TEXT NOT NULL,
    member_names TEXT NOT NULL DEFAULT '[]', note TEXT,
    created_by TEXT, created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_shared_teams (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL, name TEXT NOT NULL, team_key TEXT,
    payload TEXT NOT NULL DEFAULT '{}', tags TEXT, source TEXT NOT NULL DEFAULT 'manual',
    created_by TEXT, user_id INTEGER, season_id INTEGER NOT NULL DEFAULT 0,
    created_at TEXT, updated_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alliance_team_favorites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL, team_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
    created_at TEXT, UNIQUE(team_id, user_id)
  )`
];

/* 赛季绑定列：由 db.js COLUMN_ADDITIONS 落到每个同盟库；这里对主库兜底 */
const SEASON_COLUMNS = [
  ['battle_report_other', 'season_id'],
  ['alliance_command', 'season_id'],
  ['alliance_command_receipt', 'season_id'],
  ['alliance_report_submissions', 'season_id'],
  ['player_team', 'season_id'],
  ['alliance_members', 'season_id']
];

let READY = false;
function init() {
  if (READY) return;
  for (const sql of MAIN_DDL.concat(ALLIANCE_DDL)) { try { q.run(sql); } catch (e) { /* 已存在 */ } }
  for (const [t, c] of SEASON_COLUMNS) {
    try { q.run(`ALTER TABLE ${t} ADD COLUMN ${c} INTEGER DEFAULT 0`); } catch (e) { /* 已存在 */ }
  }
  for (const [key, enabled, note] of DEFAULT_FLAG_LIST) {
    try {
      q.run('INSERT OR IGNORE INTO feature_flags (key,enabled,alliance_ids,note,updated_by,updated_at) VALUES (?,?,?,?,?,?)',
        [key, enabled, '[]', note, 'system', stamp()]);
    } catch (e) { /* feature_flags 由 v1_core 建 */ }
  }
  READY = true;
  console.log('[v1-plus] 增值能力表 / 赛季绑定列就绪');
}

/* ============================== 通用辅助 ============================== */
function aidOf(req) { return Number(req.user && req.user.alliance_id) || 0; }
// 上限放宽到 6：掌幕·站长签发是新档位，截到 5 会被误判成执世
function tierOf(req) { return Math.max(0, Math.min(6, num(req.user && req.user.member_level, 0))); }
function targetAid(req, res, allowQuery) {
  // 站长（生产常见：平台管理员账号不归属任何同盟）可显式指定 allianceId 建立跨盟上下文；
  // 非站长仍严格锁死在自己所属同盟 —— V1.assertAlliance 会做成员 / 黑名单二次校验。
  const canQuery = allowQuery || V1.isSiteAdmin(req.user);
  const want = canQuery ? (req.query.allianceId || req.body?.allianceId || aidOf(req)) : aidOf(req);
  return V1.assertAlliance(req, res, want);
}
function gate(req, res, key) {
  if (!V1.flagEnabled(FLAG.root, aidOf(req))) {
    res.status(403).json({ error: '该同盟尚未开放增值功能', code: 'FEATURE_DISABLED' }); return false;
  }
  if (key && !V1.flagEnabled(key, aidOf(req))) {
    res.status(403).json({ error: '该功能暂未对本同盟开放', code: 'FEATURE_DISABLED', flag: key }); return false;
  }
  return true;
}
function managerOnly(req, res, next) {
  if (!V1.isManagerRole(req.user, aidOf(req)))
    return res.status(403).json({ error: '需要同盟管理权限', code: 'MANAGER_REQUIRED' });
  next();
}
function lastId(table, scopeSql, args) {
  const r = q.get(`SELECT MAX(id) AS id FROM ${table}` + (scopeSql ? ' WHERE ' + scopeSql : ''), args || []);
  return r ? Number(r.id) || 0 : 0;
}
function jparse(v, dft) { try { return JSON.parse(v); } catch (e) { return dft; } }
function csv(res, filename, rows, cols) { return V1.sendCsv(res, filename, V1.toCsv(rows, cols)); }
function audit(req, action, detail, aid) {
  V1.audit(req, action, detail, { allianceId: aid == null ? aidOf(req) : aid });
}
function publish(aid, type, payload) {
  bus.publish(Object.assign({ type, allianceId: Number(aid), toAllClients: true, at: stamp() }, payload || {}));
}

/* 当前活跃赛季；无活跃赛季时返回 0（= 未分赛季 / 全部） */
function currentSeason(aid) {
  const r = q.get("SELECT * FROM season_tags WHERE alliance_id=? AND status='active' ORDER BY id DESC LIMIT 1", [Number(aid)]);
  return r ? { id: Number(r.id), name: r.name || '', startAt: r.start_at || '', endAt: r.end_at || '' } : null;
}
function currentSeasonId(aid) { const s = currentSeason(aid); return s ? s.id : 0; }
function seasonList(aid) {
  return q.all('SELECT * FROM season_tags WHERE alliance_id=? ORDER BY id DESC LIMIT 50', [Number(aid)]).map(r => ({
    id: Number(r.id), name: r.name || '', status: r.status || 'active',
    startAt: r.start_at || '', endAt: r.end_at || '', createdAt: r.created_at || ''
  }));
}
/** 把 season_id=0 的业务数据回填到当前活跃赛季（不覆盖已归档赛季的数据） */
function rebindSeason(aid, seasonId, limitPerTable) {
  const sid = Number(seasonId) || 0;
  if (!sid) return { bound: 0, skipped: true };
  const lim = Math.max(50, Math.min(5000, num(limitPerTable, 1000)));
  const out = { bound: 0, byTable: {} };
  inAid(aid, () => {
    for (const [t] of SEASON_COLUMNS) {
      const n = safe(() => {
        const before = q.get(`SELECT COUNT(*) AS n FROM ${t} WHERE IFNULL(season_id,0)=0`);
        const b = before ? Number(before.n) || 0 : 0;
        if (!b) return 0;
        q.run(`UPDATE ${t} SET season_id=? WHERE IFNULL(season_id,0)=0 AND id IN
               (SELECT id FROM ${t} WHERE IFNULL(season_id,0)=0 LIMIT ?)`, [sid, lim]);
        const after = q.get(`SELECT COUNT(*) AS n FROM ${t} WHERE IFNULL(season_id,0)=0`);
        return Math.max(0, b - (after ? Number(after.n) || 0 : 0));
      }, 0);
      out.byTable[t] = n;
      out.bound += n;
    }
  });
  return out;
}
/** 赛季过滤 SQL 片段（用在同盟库查询里）；seasonId=0 表示不限 */
function seasonWhere(seasonId, alias) {
  const sid = Number(seasonId) || 0;
  if (!sid) return { sql: '', args: [] };
  const a = alias ? alias + '.' : '';
  return { sql: ` AND IFNULL(${a}season_id,0)=?`, args: [sid] };
}

/* ============================== 战报口径 ============================== */
const WIN_RESULTS = new Set([1, 2, 3, 4, 5, 10, 18]);
const DRAW_RESULTS = new Set([6, 7, 8, 13]);
function outcomeOf(result) {
  const r = Number(result);
  if (WIN_RESULTS.has(r)) return 'win';
  if (DRAW_RESULTS.has(r)) return 'draw';
  if (r === 0) return 'lose';
  return 'unknown';
}
function ourUnionOf(aid) {
  const a = q.get('SELECT id,name,game_union_name FROM alliances WHERE id=?', [Number(aid)]);
  return a ? String(a.game_union_name || a.name || '').trim() : '';
}
/** 把一行战报解析成结构化明细（本盟视角） */
function parseBattle(row, ourUnion) {
  const atk = String(row.attack_union_name || '').trim();
  const def = String(row.defend_union_name || '').trim();
  // 【2026-12-03】盟名归一化比较，避免装饰符差异把「我方战报」判成无关战报
  const ourAtk = ourUnion ? (unionName.same(atk, ourUnion) && !unionName.same(def, ourUnion)) : false;
  const ourDef = ourUnion ? (unionName.same(def, ourUnion) && !unionName.same(atk, ourUnion)) : false;
  const result = Number(row.result);
  let outcome = 'unknown';
  if (ourAtk) outcome = outcomeOf(result);
  else if (ourDef) { const o = outcomeOf(result); outcome = o === 'win' ? 'lose' : (o === 'lose' ? 'win' : o); }
  else outcome = outcomeOf(result);   // 无关战报按攻方视角展示
  const aHp = num(row.attack_hp), aNow = num(row.attack_now);
  const dHp = num(row.defend_hp), dNow = num(row.defend_now);
  const aLoss = Math.max(0, aHp - aNow), dLoss = Math.max(0, dHp - dNow);
  const myLoss = ourDef ? dLoss : aLoss, foeLoss = ourDef ? aLoss : dLoss;
  const ratio = myLoss > 0 ? Math.round((foeLoss / myLoss) * 100) / 100 : (foeLoss > 0 ? null : 0);
  const extra = jparse(row.battle_extra, {}) || {};
  const wid = num(extra.wid);
  let x = row.x_coord == null ? null : num(row.x_coord), y = row.y_coord == null ? null : num(row.y_coord);
  if ((!x || !y) && wid >= 10001) { x = Math.floor(wid / 10000); y = wid % 10000; }
  const atkHeroes = DB.parseHeroJson(row.attack_hero), defHeroes = DB.parseHeroJson(row.defend_hero);
  const heroNames = arr => list(arr).map(h => String((h && (h.name || h.hero_name || h.heroName)) || '')).filter(Boolean);
  return {
    id: Number(row.id), battleId: row.battle_id || '', time: row.time_str || row.create_time || '',
    attackName: row.attack_name || '', defendName: row.defend_name || '',
    attackUnion: atk, defendUnion: def, result, resultStr: row.result_str || '',
    outcome, outcomeLabel: { win: '胜', draw: '平', lose: '负', unknown: '未知' }[outcome],
    ourSide: ourDef ? 'defend' : (ourAtk ? 'attack' : 'neutral'),
    attackHeroes: heroNames(atkHeroes), defendHeroes: heroNames(defHeroes),
    myHeroes: heroNames(ourDef ? defHeroes : atkHeroes),
    myPlayer: ourDef ? (row.defend_name || '') : (row.attack_name || ''),
    foePlayer: ourDef ? (row.attack_name || '') : (row.defend_name || ''),
    attackHp: aHp, attackNow: aNow, defendHp: dHp, defendNow: dNow,
    myLoss, foeLoss, exchange: ratio, exchangeText: ratio === null ? '无损' : String(ratio),
    x, y, wid, widName: row.wid_name || '',
    isPvp: num(row.is_ai) === 0 && num(row.is_city) === 0 && atk !== def,
    seasonId: num(row.season_id)
  };
}
/** 读取战报（统一走当前盟库） */
function loadBattles(aid, opt) {
  const o = opt || {};
  const where = [], args = [];
  const sw = seasonWhere(o.seasonId, '');
  if (sw.sql) { where.push(sw.sql.replace(/^\s*AND\s*/, '')); args.push(...sw.args); }
  const timeCol = "CASE WHEN time_str IS NULL OR time_str='' THEN IFNULL(create_time,'') ELSE time_str END";
  if (o.dateFrom) { where.push(`${timeCol} >= ?`); args.push(String(o.dateFrom)); }
  if (o.dateTo) { where.push(`${timeCol} <= ?`); args.push(String(o.dateTo) + ' 23:59:59'); }
  if (o.player) { where.push('(attack_name LIKE ? OR defend_name LIKE ?)'); args.push('%' + o.player + '%', '%' + o.player + '%'); }
  if (o.union) { where.push('(attack_union_name LIKE ? OR defend_union_name LIKE ?)'); args.push('%' + o.union + '%', '%' + o.union + '%'); }
  if (o.onlyPvp) where.push('IFNULL(is_ai,0)=0 AND IFNULL(is_city,0)=0 AND attack_union_name<>defend_union_name');
  if (list(o.ids).length) {
    const ids = list(o.ids).map(Number).filter(n => n > 0).slice(0, 500);
    if (ids.length) { where.push('id IN (' + ids.map(() => '?').join(',') + ')'); args.push(...ids); }
  }
    const sql = 'SELECT * FROM battle_report_other' + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ` ORDER BY ${timeCol} DESC LIMIT ` + Math.max(1, Math.min(2000, num(o.limit, 500)));
  const union = ourUnionOf(aid);
  const rows = inAid(aid, () => safe(() => q.all(sql, args), []));
  return { union, items: rows.map(r => parseBattle(r, union)) };
}
function summarize(items) {
  const s = { total: items.length, win: 0, draw: 0, lose: 0, unknown: 0,
    myLoss: 0, foeLoss: 0, pvp: 0, players: {}, days: {}, teams: {} };
  for (const it of items) {
    if (it.outcome === 'win') s.win++; else if (it.outcome === 'draw') s.draw++;
    else if (it.outcome === 'lose') s.lose++; else s.unknown++;
    s.myLoss += it.myLoss; s.foeLoss += it.foeLoss;
    if (it.isPvp) s.pvp++;
    const p = it.myPlayer || '未知';
    if (!s.players[p]) s.players[p] = { player: p, total: 0, win: 0, draw: 0, lose: 0, myLoss: 0, foeLoss: 0 };
    const g = s.players[p]; g.total++; if (it.outcome === 'win') g.win++; else if (it.outcome === 'lose') g.lose++; else if (it.outcome === 'draw') g.draw++;
    g.myLoss += it.myLoss; g.foeLoss += it.foeLoss;
    const d = String(it.time || '').slice(0, 10);
    if (d) { if (!s.days[d]) s.days[d] = { day: d, total: 0, win: 0, lose: 0, myLoss: 0, foeLoss: 0 }; const t = s.days[d]; t.total++; if (it.outcome === 'win') t.win++; if (it.outcome === 'lose') t.lose++; t.myLoss += it.myLoss; t.foeLoss += it.foeLoss; }
    const key = (it.myHeroes || []).slice(0, 3).join('/') || '未知队伍';
    if (!s.teams[key]) s.teams[key] = { team: key, total: 0, win: 0, lose: 0, myLoss: 0, foeLoss: 0 };
    const t = s.teams[key]; t.total++; if (it.outcome === 'win') t.win++; if (it.outcome === 'lose') t.lose++; t.myLoss += it.myLoss; t.foeLoss += it.foeLoss;
  }
  const finish = g => { g.exchange = g.myLoss > 0 ? Math.round((g.foeLoss / g.myLoss) * 100) / 100 : null; g.winRate = g.total ? Math.round(g.win / g.total * 1000) / 10 : 0; return g; };
  finish(s);
  s.topPlayers = Object.values(s.players).map(finish).sort((a, b) => b.total - a.total).slice(0, 20);
  s.trend = Object.values(s.days).map(finish).sort((a, b) => a.day.localeCompare(b.day)).slice(-60);
  s.topTeams = Object.values(s.teams).map(finish).sort((a, b) => b.total - a.total).slice(0, 20);
  delete s.players; delete s.days; delete s.teams;
  return s;
}

/* ============================== 指令：定时 / 分团 / 回放 ============================== */
const PRIORITIES = { normal: '普通', important: '重要', urgent: '紧急' };
const REPEATS = { once: '不重复', daily: '每天', weekly: '每周' };
function scheduleRow(r) {
  return { id: Number(r.id), allianceId: Number(r.alliance_id), channelId: Number(r.channel_id) || 0,
    publisherName: r.publisher_name || '', title: r.title || '', content: r.content || '',
    coordText: r.coord_text || '', priority: r.priority || 'normal',
    priorityLabel: PRIORITIES[r.priority] || r.priority, dueAt: r.due_at || '',
    scheduledAt: r.scheduled_at || '', repeatKind: r.repeat_kind || 'once',
    repeatLabel: REPEATS[r.repeat_kind] || r.repeat_kind,
    status: r.status || 'pending', commandId: Number(r.command_id) || 0,
    createdAt: r.created_at || '', sentAt: r.sent_at || '' };
}
/** 把一条定时指令真正发成普通指令，并广播（与 command_v2 的事件结构一致） */
function fireSchedule(aid, srow) {
  const now = stamp();
  const xy = String(srow.coord_text || '').match(/(\d{1,4})\D+(\d{1,4})/);
  const sid = currentSeasonId(aid);
  const cmd = inAid(aid, () => {
    q.run(`INSERT INTO alliance_command
      (alliance_id,channel_id,publisher_id,publisher_name,title,content,coord_text,x_coord,y_coord,
       priority,status,due_at,extra,created_at,updated_at,season_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,'active',?,?,?,?,?)`,
      [Number(aid), num(srow.channel_id), num(srow.publisher_id), srow.publisher_name || '',
        srow.title, srow.content || '', srow.coord_text || '', xy ? Number(xy[1]) : null, xy ? Number(xy[2]) : null,
        srow.priority || 'normal', srow.due_at || null,
        JSON.stringify({ scheduledFrom: Number(srow.id), source: 'schedule' }), now, now, sid]);
    const id = lastId('alliance_command', 'alliance_id=?', [Number(aid)]);
    try {
      q.run('INSERT INTO alliance_command_audit (alliance_id,command_id,action,actor,detail,created_at) VALUES (?,?,?,?,?,?)',
        [Number(aid), id, 'scheduled.create', srow.publisher_name || 'system', `定时发布「${srow.title}」`, now]);
    } catch (e) { /* ignore */ }
    return { id, allianceId: Number(aid), channelId: num(srow.channel_id),
      publisherId: num(srow.publisher_id), publisherName: srow.publisher_name || '',
      title: srow.title, content: srow.content || '', coordText: srow.coord_text || '',
      x: xy ? Number(xy[1]) : null, y: xy ? Number(xy[2]) : null,
      priority: srow.priority || 'normal', priorityLabel: PRIORITIES[srow.priority] || srow.priority,
      urgent: srow.priority === 'urgent', status: 'active', statusLabel: '有效',
      dueAt: srow.due_at || '', extra: { scheduledFrom: Number(srow.id), source: 'schedule' },
      createdAt: now, updatedAt: now, revokedBy: '', revokedAt: '' };
  });
  publish(aid, 'command.v1.created', { command: cmd });
  return cmd;
}
function nextOccurrence(scheduledAt, repeat) {
  const base = new Date(String(scheduledAt).replace(' ', 'T'));
  if (isNaN(base.getTime())) return '';
  const d = new Date(base.getTime() + (repeat === 'weekly' ? 7 : 1) * 86400000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
/** 调度器 ①：到点发布定时指令 */
function runDueSchedules() {
  const aids = q.all('SELECT id FROM alliances ORDER BY id').map(r => Number(r.id)).filter(Boolean);
  let fired = 0;
  for (const aid of aids) {
    try {
      inAid(aid, () => {
        const due = safe(() => q.all("SELECT * FROM alliance_command_schedule WHERE alliance_id=? AND status='pending' AND scheduled_at<>'' AND scheduled_at<=? ORDER BY scheduled_at LIMIT 20", [aid, stamp()]), []);
        for (const s of due) {
          let cmd = null;
          try { cmd = fireSchedule(aid, s); } catch (e) { console.warn('[v1-plus] 定时指令发布失败 #' + s.id, e.message); }
          const repeat = String(s.repeat_kind || 'once');
          if (cmd && (repeat === 'daily' || repeat === 'weekly')) {
            const next = nextOccurrence(s.scheduled_at, repeat);
            q.run('UPDATE alliance_command_schedule SET scheduled_at=?, command_id=?, sent_at=?, status=? WHERE id=?',
              [next, cmd.id, stamp(), next ? 'pending' : 'sent', s.id]);
          } else {
            q.run('UPDATE alliance_command_schedule SET status=?, command_id=?, sent_at=? WHERE id=?',
              [cmd ? 'sent' : 'failed', cmd ? cmd.id : 0, stamp(), s.id]);
          }
          fired++;
        }
      });
    } catch (e) { /* 单个盟失败不影响其它盟 */ }
  }
  return fired;
}

/* ============================== 调度器 ②：模拟任务队列 ============================== */
let simBusy = false;
async function runSimJobs() {
  if (simBusy) return 0;
  const jobs = safe(() => q.all("SELECT * FROM simulation_jobs WHERE status='pending' ORDER BY id LIMIT 2"), []);
  if (!jobs.length) return 0;
  simBusy = true;
  let done = 0;
  try {
    for (const job of jobs) {
      const now = stamp();
      q.run("UPDATE simulation_jobs SET status='running', progress=10, started_at=?, updated_at=? WHERE id=?", [now, now, job.id]);
      try {
        const payload = jparse(job.payload, {}) || {};
        const cfg = sim.normalizeConfig(payload.config || payload);
        const runs = Math.max(1, Math.min(3000, num(job.runs, 200)));
        let out;
        if (String(job.mode) === 'batch') out = await sim.runBatch(cfg, runs);
        else {
          const a = await sim.analyze({ config: cfg, runs });
          out = { ok: a.ok, runs: a.runs, rates: a.rates, ratesText: a.ratesText, avgRounds: a.avgRounds,
            dominant: a.dominant, verdict: a.verdict, reasons: (a.reasons || []).slice(0, 12),
            restraint: a.restraint, attacker: a.attacker, defender: a.defender, config: cfg };
        }
        q.run("UPDATE simulation_jobs SET status='done', progress=100, result=?, error=NULL, finished_at=?, updated_at=? WHERE id=?",
          [JSON.stringify(out).slice(0, 200000), stamp(), stamp(), job.id]);
        publish(num(job.alliance_id), 'plus.sim.done', { jobId: Number(job.id), jobNo: job.job_no });
      } catch (e) {
        q.run("UPDATE simulation_jobs SET status='failed', error=?, finished_at=?, updated_at=? WHERE id=?",
          [cut(e && e.message, 500), stamp(), stamp(), job.id]);
      }
      done++;
    }
  } finally { simBusy = false; }
  return done;
}

/* ============================== 调度器 ③：赛季绑定回填 ============================== */
function runRebind() {
  const aids = q.all('SELECT id FROM alliances ORDER BY id').map(r => Number(r.id)).filter(Boolean);
  let n = 0;
  for (const aid of aids) {
    const sid = currentSeasonId(aid);
    if (!sid) continue;
    try { n += rebindSeason(aid, sid, 2000).bound; } catch (e) { /* ignore */ }
  }
  return n;
}
let schedulerTimer = null;
function startScheduler() {
  if (schedulerTimer) return;
  const tick = () => {
    jobs.mark('job:v1plus-tick');
    // 用 span 包住同步部分：超过阈值就打 [slow]，以后卡顿能直接定位到具体哪一段，
    // 而不是只能看到「job:v1plus-tick 之后过了 N 秒」这种含糊归因。
    try { jobs.span('v1plus:dueSchedules', () => runDueSchedules()); }
    catch (e) { console.warn('[v1-plus] 定时指令调度失败:', e.message); }
    jobs.mark('job:v1plus-sim');
    try { runSimJobs().catch(e => console.warn('[v1-plus] 模拟队列失败:', e.message)); } catch (e) {}
  };
  const slow = () => { jobs.mark('job:v1plus-rebind'); try { runRebind(); } catch (e) { console.warn('[v1-plus] 赛季绑定失败:', e.message); } };
  setTimeout(() => { tick(); slow(); }, 12000);
  schedulerTimer = setInterval(tick, 15000);
  const slowTimer = setInterval(slow, 10 * 60 * 1000);
  if (schedulerTimer.unref) schedulerTimer.unref();
  if (slowTimer.unref) slowTimer.unref();
  console.log('[v1-plus] 调度器就绪（定时指令 15s / 模拟队列 15s / 赛季绑定 10min）');
}

/* ============================== 路由 ============================== */
function makeRouter(requireAuth) {
  const r = express.Router();
  r.use(requireAuth);

  /* ---------- 元信息 / 跨端设置 ---------- */
  r.get('/meta', wrap((req, res) => {
    const aid = aidOf(req);
    const flags = {};
    Object.keys(FLAG).forEach(k => { flags[k] = V1.flagEnabled(FLAG[k], aid); });
    const season = currentSeason(aid);
    res.json({ ok: true, allianceId: aid, tier: tierOf(req),
      isManager: V1.isManagerRole(req.user, aid), isSiteAdmin: V1.isSiteAdmin(req.user),
      flags, season, seasons: seasonList(aid),
      simRunsMax: (features.isCoreTier(tierOf(req)) || V1.isManagerRole(req.user, aid)) ? 3000 : 200,
      // 站长无所属同盟时，前端需要一份可选同盟列表来建立跨盟上下文
      alliances: V1.isSiteAdmin(req.user) ? safe(() => q.all(
        'SELECT id, game_union_name, name FROM alliances ORDER BY id'), []).map(x => ({
          id: Number(x.id), name: String(x.game_union_name || x.name || ('同盟#' + x.id)) })) : [],
      buildHash: (() => { try { return require('../deploy/release.json').buildHash; } catch (e) { return ''; } })() });
  }));
  r.get('/settings', wrap((req, res) => {
    const rows = safe(() => q.all('SELECT key,value FROM plus_user_settings WHERE user_id=?', [Number(req.user.id)]), []);
    const out = {};
    rows.forEach(x => { out[x.key] = jparse(x.value, x.value); });
    res.json({ ok: true, settings: Object.assign({ voiceEnabled: true, voiceUrgentOnly: true, defaultSeasonId: 0 }, out) });
  }));
  r.put('/settings', wrap((req, res) => {
    const b = req.body || {};
    const allowed = ['voiceEnabled', 'voiceUrgentOnly', 'defaultSeasonId', 'dnd'];
    let n = 0;
    for (const k of allowed) {
      if (b[k] === undefined) continue;
      q.run(`INSERT INTO plus_user_settings (user_id,key,value,updated_at) VALUES (?,?,?,?)
             ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        [Number(req.user.id), k, JSON.stringify(b[k]), stamp()]);
      n++;
    }
    res.json({ ok: true, saved: n });
  }));

  /* ---------- 赛季标签：绑定 / 隔离 ---------- */
  r.get('/seasons', wrap((req, res) => {
    const aid = aidOf(req);
    const items = seasonList(aid).map(s => {
      const cover = inAid(aid, () => safe(() => {
        const b = q.get('SELECT COUNT(*) AS total, SUM(CASE WHEN IFNULL(season_id,0)<>0 THEN 1 ELSE 0 END) AS bound FROM battle_report_other');
        return { total: Number((b || {}).total) || 0, bound: Number((b || {}).bound) || 0 };
      }, { total: 0, bound: 0 }));
      return Object.assign(s, cover);
    });
    res.json({ ok: true, items, current: currentSeason(aid), enabled: V1.flagEnabled('season.tags', aid) });
  }));
  r.post('/seasons/rebind', requireAuth, managerOnly, wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    const sid = num((req.body || {}).seasonId, currentSeasonId(aid));
    const out = rebindSeason(aid, sid, 5000);
    audit(req, 'season_rebind', `赛季 #${sid} 绑定回填 ${out.bound} 行`, aid);
    res.json({ ok: true, seasonId: sid, bound: out.bound, byTable: out.byTable });
  }));

  /* ---------- 战报批量解析 / 汇总对比 ---------- */
  r.post('/reports/batch', wrap((req, res) => {
    if (!gate(req, res, FLAG.reports)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const b = req.body || {};
    const data = loadBattles(aid, b);
    audit(req, 'report_batch_parse', `批量解析战报 ${data.items.length} 封`, aid);
    res.json({ ok: true, union: data.union, count: data.items.length, summary: summarize(data.items), items: data.items });
  }));
  r.get('/reports/summary', wrap((req, res) => {
    if (!gate(req, res, FLAG.reports)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const base = loadBattles(aid, { seasonId: req.query.seasonId, dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo, player: req.query.player, union: req.query.union,
      onlyPvp: req.query.onlyPvp === '1', limit: 2000 });
    const out = { ok: true, union: base.union, count: base.items.length, summary: summarize(base.items) };
    const cmp = String(req.query.compare || '').split(',').map(Number).filter(n => n > 0).slice(0, 2);
    if (cmp.length) {
      out.compare = cmp.map(sid => {
        const d = loadBattles(aid, { seasonId: sid, limit: 2000 });
        return { seasonId: sid, count: d.items.length, summary: summarize(d.items) };
      });
    }
    res.json(out);
  }));
  r.get('/reports/export', wrap((req, res) => {
    if (!gate(req, res, FLAG.reports)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const d = loadBattles(aid, { seasonId: req.query.seasonId, dateFrom: req.query.dateFrom,
      dateTo: req.query.dateTo, player: req.query.player, onlyPvp: req.query.onlyPvp === '1', limit: 2000 });
    audit(req, 'report_batch_export', `导出批量解析结果 ${d.items.length} 行`, aid);
    return csv(res, `战报批量解析_${stamp().slice(0, 10)}.csv`, d.items, [
      { label: '时间', key: 'time' }, { label: '我方', key: 'myPlayer' }, { label: '对手', key: 'foePlayer' },
      { label: '结果', key: 'outcomeLabel' }, { label: '我方武将', get: x => (x.myHeroes || []).join('/') },
      { label: '我方损失', key: 'myLoss' }, { label: '敌方损失', key: 'foeLoss' },
      { label: '交换比', key: 'exchangeText' }, { label: '坐标', get: x => x.x && x.y ? `${x.x},${x.y}` : '' },
      { label: '赛季ID', key: 'seasonId' }
    ]);
  }));

  /* ---------- 云端模拟任务队列 ---------- */
  function jobRow(x) {
    return { id: Number(x.id), jobNo: x.job_no || '', mode: x.mode || 'analyze', runs: Number(x.runs) || 0,
      status: x.status || 'pending', progress: Number(x.progress) || 0,
      result: jparse(x.result, null), error: x.error || '',
      createdAt: x.created_at || '', updatedAt: x.updated_at || '',
      finishedAt: x.finished_at || '' };
  }
  r.get('/sim/jobs', wrap((req, res) => {
    if (!gate(req, res, FLAG.simQueue)) return;
    const rows = safe(() => q.all('SELECT * FROM simulation_jobs WHERE user_id=? ORDER BY id DESC LIMIT 30', [Number(req.user.id)]), []);
    res.json({ ok: true, items: rows.map(jobRow), maxRuns: (features.isCoreTier(tierOf(req)) || V1.isManagerRole(req.user, aidOf(req))) ? 3000 : 200 });
  }));
  r.post('/sim/jobs', wrap((req, res) => {
    if (!gate(req, res, FLAG.simQueue)) return;
    const b = req.body || {};
    const cfg = b.config || b;
    if (!cfg || typeof cfg !== 'object') return res.status(400).json({ error: '请提供模拟配置' });
    const maxRuns = (features.isCoreTier(tierOf(req)) || V1.isManagerRole(req.user, aidOf(req))) ? 3000 : 200;
    const runs = Math.max(1, Math.min(maxRuns, num(b.runs, 200)));
    const mode = String(b.mode || 'analyze') === 'batch' ? 'batch' : 'analyze';
    const jobNo = 'SIM' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
    q.run(`INSERT INTO simulation_jobs
      (job_no,user_id,user_name,alliance_id,mode,runs,payload,status,progress,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,'pending',0,?,?)`,
      [jobNo, Number(req.user.id), req.user.nickname || req.user.username || '', aidOf(req), mode, runs,
        JSON.stringify({ config: cfg }).slice(0, 100000), stamp(), stamp()]);
    const id = lastId('simulation_jobs', 'job_no=?', [jobNo]);
    audit(req, 'sim_job_submit', `提交云端模拟任务 ${jobNo}（${mode}/${runs} 局）`, aidOf(req));
    res.json({ ok: true, id, jobNo, status: 'pending', runs, mode });
  }));
  r.get('/sim/jobs/:id', wrap((req, res) => {
    const x = q.get('SELECT * FROM simulation_jobs WHERE id=? AND user_id=?', [Number(req.params.id), Number(req.user.id)]);
    if (!x) return res.status(404).json({ error: '任务不存在' });
    res.json({ ok: true, job: jobRow(x) });
  }));
  r.post('/sim/jobs/:id/cancel', wrap((req, res) => {
    const x = q.get('SELECT * FROM simulation_jobs WHERE id=? AND user_id=?', [Number(req.params.id), Number(req.user.id)]);
    if (!x) return res.status(404).json({ error: '任务不存在' });
    if (x.status === 'done') return res.status(400).json({ error: '已完成的任务不可取消' });
    q.run("UPDATE simulation_jobs SET status='cancelled', updated_at=? WHERE id=?", [stamp(), x.id]);
    res.json({ ok: true, status: 'cancelled' });
  }));
  r.post('/sim/jobs/:id/retry', wrap((req, res) => {
    const x = q.get('SELECT * FROM simulation_jobs WHERE id=? AND user_id=?', [Number(req.params.id), Number(req.user.id)]);
    if (!x) return res.status(404).json({ error: '任务不存在' });
    if (!['failed', 'cancelled'].includes(x.status)) return res.status(400).json({ error: '仅失败/已取消任务可重试' });
    q.run("UPDATE simulation_jobs SET status='pending', progress=0, error=NULL, result=NULL, updated_at=? WHERE id=?", [stamp(), x.id]);
    res.json({ ok: true, status: 'pending' });
  }));

  /* ---------- 赛季战绩报表 + 分享图数据 ---------- */
  function buildSeasonReport(aid, seasonId) {
    const season = seasonId ? q.get('SELECT * FROM season_tags WHERE id=? AND alliance_id=?', [Number(seasonId), Number(aid)]) : currentSeason(aid);
    const sid = season ? Number(season.id) : 0;
    const d = loadBattles(aid, { seasonId: sid, limit: 2000 });
    const base = summarize(d.items);
    const extra = inAid(aid, () => ({
      members: safe(() => Number((q.get('SELECT COUNT(*) AS n FROM alliance_members WHERE alliance_id=?', [aid]) || {}).n), 0),
      commands: safe(() => Number((q.get('SELECT COUNT(*) AS n FROM alliance_command WHERE alliance_id=?', [aid]) || {}).n), 0),
      urgent: safe(() => Number((q.get("SELECT COUNT(*) AS n FROM alliance_command WHERE alliance_id=? AND priority='urgent'", [aid]) || {}).n), 0),
      receipts: safe(() => Number((q.get('SELECT COUNT(*) AS n FROM alliance_command_receipt', []) || {}).n), 0),
      executed: safe(() => Number((q.get("SELECT COUNT(*) AS n FROM alliance_command_receipt WHERE status='executed'", []) || {}).n), 0),
      submissions: safe(() => Number((q.get('SELECT COUNT(*) AS n FROM alliance_report_submissions WHERE alliance_id=?', [aid]) || {}).n), 0),
      sharedTeams: safe(() => Number((q.get('SELECT COUNT(*) AS n FROM alliance_shared_teams WHERE alliance_id=?', [aid]) || {}).n), 0)
    }));
    const prev = season ? q.get('SELECT * FROM season_tags WHERE alliance_id=? AND id<? ORDER BY id DESC LIMIT 1', [Number(aid), Number(season.id)]) : null;
    let compare = null;
    if (prev) {
      const pd = loadBattles(aid, { seasonId: Number(prev.id), limit: 2000 });
      compare = { seasonId: Number(prev.id), name: prev.name || '', summary: summarize(pd.items) };
    }
    const al = q.get('SELECT id,name,game_union_name FROM alliances WHERE id=?', [Number(aid)]);
    return {
      seasonId: sid, seasonName: season ? (season.name || '') : '未分赛季（全部数据）',
      startAt: season ? (season.start_at || '') : '', endAt: season ? (season.end_at || '') : '',
      allianceId: Number(aid), allianceName: al ? String(al.game_union_name || al.name || '') : '',
      generatedAt: stamp(), battles: base, infra: extra,
      receiptRate: extra.receipts ? Math.round(extra.executed / extra.receipts * 1000) / 10 : 0,
      compare
    };
  }
  r.get('/season/report', wrap((req, res) => {
    if (!gate(req, res, FLAG.seasonReport)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const sid = num(req.query.seasonId, currentSeasonId(aid));
    const saved = q.get('SELECT * FROM season_reports WHERE season_id=? AND alliance_id=?', [sid, aid]);
    res.json(Object.assign({ ok: true, cached: !!saved }, saved ? jparse(saved.stats, {}) : buildSeasonReport(aid, sid)));
  }));
  r.post('/season/report/generate', requireAuth, managerOnly, wrap((req, res) => {
    if (!gate(req, res, FLAG.seasonReport)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const sid = num((req.body || {}).seasonId, currentSeasonId(aid));
    const report = buildSeasonReport(aid, sid);
    q.run(`INSERT INTO season_reports (season_id,alliance_id,name,stats,snapshot,created_by,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(season_id,alliance_id) DO UPDATE SET
           name=excluded.name, stats=excluded.stats, snapshot=excluded.snapshot,
           created_by=excluded.created_by, updated_at=excluded.updated_at`,
      [sid, aid, report.seasonName, JSON.stringify(report), JSON.stringify({ battles: report.battles.total, infra: report.infra }),
        req.user.nickname || req.user.username, stamp(), stamp()]);
    audit(req, 'season_report_generate', `生成赛季战绩报表 #${sid}`, aid);
    V1.event(aid, 'season_report', '赛季战绩报表已生成', `赛季「${report.seasonName}」报表已更新`,
      req.user.nickname || req.user.username, { seasonId: sid });
    res.json(Object.assign({ ok: true, cached: false }, report));
  }));
  r.get('/season/report/export', wrap((req, res) => {
    if (!gate(req, res, FLAG.seasonReport)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const rep = buildSeasonReport(aid, num(req.query.seasonId, currentSeasonId(aid)));
    const rows = rep.battles.topPlayers.map(p => Object.assign({ season: rep.seasonName }, p));
    audit(req, 'season_report_export', `导出赛季报表 #${rep.seasonId}`, aid);
    return csv(res, `赛季战绩_${rep.seasonName || rep.seasonId}.csv`, rows, [
      { label: '赛季', key: 'season' }, { label: '成员', key: 'player' }, { label: '场次', key: 'total' },
      { label: '胜', key: 'win' }, { label: '负', key: 'lose' }, { label: '胜率%', key: 'winRate' },
      { label: '我方损失', key: 'myLoss' }, { label: '敌方损失', key: 'foeLoss' }, { label: '交换比', key: 'exchange' }
    ]);
  }));
  r.get('/season/report/share', wrap((req, res) => {
    if (!gate(req, res, FLAG.seasonReport)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const rep = buildSeasonReport(aid, num(req.query.seasonId, currentSeasonId(aid)));
    const b = rep.battles;
    res.json({ ok: true, card: {
      title: `${rep.allianceName || '同盟'} · ${rep.seasonName}`,
      subtitle: `赛季战绩报表 · ${rep.generatedAt}`,
      metrics: [
        { label: '参战场次', value: String(b.total) }, { label: '胜 / 负', value: `${b.win} / ${b.lose}` },
        { label: '胜率', value: (b.total ? Math.round(b.win / b.total * 1000) / 10 : 0) + '%' },
        { label: '交换比', value: b.exchange == null ? '无损' : String(b.exchange) },
        { label: '盟成员', value: String(rep.infra.members) }, { label: '指挥指令', value: String(rep.infra.commands) },
        { label: '回执完成率', value: rep.receiptRate + '%' }, { label: '共享队伍', value: String(rep.infra.sharedTeams) }
      ],
      ranking: b.topPlayers.slice(0, 5).map((p, i) => `${i + 1}. ${p.player}  ${p.total}场 / 胜率${p.winRate}% / 交换比${p.exchange == null ? '无损' : p.exchange}`),
      footer: '若此生 · 同盟数据工具（数据仅供决策参考）'
    } });
  }));

  /* ---------- 多盟总控 ---------- */
  r.get('/console/alliances', wrap((req, res) => {
    if (!gate(req, res, FLAG.console)) return;
    // 显式指定同盟时必须做归属二次鉴权：非本盟用户一律 403，不返回空列表蒙混
    if (req.query.allianceId && !V1.assertAlliance(req, res, req.query.allianceId)) return;
    const admin = V1.isSiteAdmin(req.user);
    let aids;
    if (admin && req.query.all === '1') aids = q.all('SELECT id FROM alliances ORDER BY id').map(x => Number(x.id));
    else aids = [...new Set(V1.alliancesOfUser(req.user).map(x => Number(x.alliance_id)).filter(Boolean))];
    if (!aids.length) aids = [Number(req.query.allianceId) || aidOf(req)].filter(Boolean);
    if (!admin) aids = aids.filter(a => V1.isAllianceMember(req.user, a));
    const items = aids.map(aid => {
      const al = q.get('SELECT id,name,game_union_name,public_id FROM alliances WHERE id=?', [aid]) || {};
      const stat = safe(() => {
        const members = DB.getA(aid, 'SELECT COUNT(*) AS n FROM alliance_members WHERE alliance_id=?', [aid]);
        const battles = DB.getA(aid, 'SELECT COUNT(*) AS n, MAX(IFNULL(time_str,create_time)) AS lastTime FROM battle_report_other', []);
        const cmds = DB.getA(aid, "SELECT COUNT(*) AS n FROM alliance_command WHERE status='active'", []);
        const urgent = DB.getA(aid, "SELECT COUNT(*) AS n FROM alliance_command WHERE status='active' AND priority='urgent'", []);
        const receipts = DB.getA(aid, 'SELECT COUNT(*) AS n FROM alliance_command_receipt', []);
        const pending = DB.getA(aid, "SELECT COUNT(*) AS n FROM alliance_command WHERE status='active' AND id NOT IN (SELECT command_id FROM alliance_command_receipt)", []);
        return { members: Number((members || {}).n) || 0, battles: Number((battles || {}).n) || 0,
          lastBattle: (battles || {}).lastTime || '', openCommands: Number((cmds || {}).n) || 0,
          urgent: Number((urgent || {}).n) || 0, receipts: Number((receipts || {}).n) || 0,
          pendingCommands: Number((pending || {}).n) || 0 };
      }, { members: 0, battles: 0, lastBattle: '', openCommands: 0, urgent: 0, receipts: 0, pendingCommands: 0 });
      const pendingReq = safe(() => Number((q.get("SELECT COUNT(*) AS n FROM alliance_join_requests WHERE alliance_id=? AND status='pending'", [aid]) || {}).n), 0);
      const season = currentSeason(aid);
      return { allianceId: aid, name: String(al.game_union_name || al.name || ('同盟#' + aid)),
        publicId: al.public_id || '', pendingRequests: pendingReq,
        season: season ? season.name : '', seasonId: season ? season.id : 0, stats: stat };
    });
    res.json({ ok: true, isSiteAdmin: admin, items,
      totals: items.reduce((a, x) => ({ alliances: a.alliances + 1, members: a.members + x.stats.members,
        battles: a.battles + x.stats.battles, openCommands: a.openCommands + x.stats.openCommands,
        pendingRequests: a.pendingRequests + x.pendingRequests }),
        { alliances: 0, members: 0, battles: 0, openCommands: 0, pendingRequests: 0 }) });
  }));

  /* ---------- 同盟共享队伍库 + 收藏 + 导入模拟器 ---------- */
  function teamRow(x, favSet) {
    const p = jparse(x.payload, {}) || {};
    return { id: Number(x.id), name: x.name || '', teamKey: x.team_key || '',
      payload: p, tags: jparse(x.tags, []), source: x.source || 'manual',
      heroes: list(p.heroes || p.heroNames).map(h => String((h && (h.name || h.hero_name || h.heroName)) || h)).filter(Boolean),
      createdBy: x.created_by || '', userId: Number(x.user_id) || 0,
      seasonId: Number(x.season_id) || 0, createdAt: x.created_at || '', updatedAt: x.updated_at || '',
      favorite: !!(favSet && favSet.has(Number(x.id))) };
  }
  function favSetOf(aid, uid) {
    return new Set(safe(() => inAid(aid, () => q.all('SELECT team_id FROM alliance_team_favorites WHERE alliance_id=? AND user_id=?', [aid, uid])), []).map(x => Number(x.team_id)));
  }
  r.get('/teams/shared', wrap((req, res) => {
    if (!gate(req, res, FLAG.teams)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const uid = Number(req.user.id);
    const favs = favSetOf(aid, uid);
    const kw = String(req.query.keyword || '').trim();
    let sql = 'SELECT * FROM alliance_shared_teams WHERE alliance_id=?';
    const args = [aid];
    if (kw) { sql += ' AND (name LIKE ? OR team_key LIKE ? OR tags LIKE ?)'; args.push('%' + kw + '%', '%' + kw + '%', '%' + kw + '%'); }
    if (req.query.favorite === '1') { sql += ' AND id IN (SELECT team_id FROM alliance_team_favorites WHERE user_id=?)'; args.push(uid); }
    sql += ' ORDER BY id DESC LIMIT 200';
    const rows = inAid(aid, () => safe(() => q.all(sql, args), []));
    res.json({ ok: true, items: rows.map(x => teamRow(x, favs)), canEdit: V1.isManagerRole(req.user, aid) });
  }));
  r.post('/teams/shared', wrap((req, res) => {
    if (!gate(req, res, FLAG.teams)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    if (!V1.isManagerRole(req.user, aid) && !V1.permsOf(aid, Number(req.user.id)).viewTeam)
      return res.status(403).json({ error: '当前账号无权录入共享队伍', code: 'PERM_DENIED' });
    const b = req.body || {};
    const name = cut(b.name, 80).trim();
    if (!name) return res.status(400).json({ error: '请填写方案名称' });
    let payload = b.payload || {};
    let source = String(b.source || 'manual');
    if (b.fromPlayerTeamId) {
      const src = inAid(aid, () => safe(() => q.get('SELECT * FROM player_team WHERE id=?', [Number(b.fromPlayerTeamId)]), null));
      if (!src) return res.status(404).json({ error: '源队伍不存在' });
      payload = { heroes: DB.parseHeroJson(src.heros || src.hero_names), teamKey: src.team_key,
        heroNames: String(src.hero_names || ''), troop: src.troop, levelMax: src.level_max,
        skillNames: String(src.skill_names || ''), roleName: src.role_name, battleRef: src.battle_ref };
      source = 'player_team#' + Number(b.fromPlayerTeamId);
    }
    const sid = num(b.seasonId, currentSeasonId(aid));
    inAid(aid, () => q.run(`INSERT INTO alliance_shared_teams
      (alliance_id,name,team_key,payload,tags,source,created_by,user_id,season_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [aid, name, cut(b.teamKey || payload.teamKey || '', 80), JSON.stringify(payload).slice(0, 100000),
        JSON.stringify(list(b.tags).slice(0, 12)), source,
        req.user.nickname || req.user.username || '', Number(req.user.id), sid, stamp(), stamp()]));
    const id = inAid(aid, () => lastId('alliance_shared_teams', 'alliance_id=?', [aid]));
    audit(req, 'shared_team_create', `录入共享队伍「${name}」`, aid);
    res.json({ ok: true, id });
  }));
  r.delete('/teams/shared/:id', wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    const id = Number(req.params.id);
    const row = inAid(aid, () => q.get('SELECT * FROM alliance_shared_teams WHERE id=? AND alliance_id=?', [id, aid]));
    if (!row) return res.status(404).json({ error: '方案不存在' });
    if (!V1.isManagerRole(req.user, aid) && Number(row.user_id) !== Number(req.user.id))
      return res.status(403).json({ error: '只能删除自己创建的方案', code: 'OWNER_REQUIRED' });
    inAid(aid, () => {
      q.run('DELETE FROM alliance_shared_teams WHERE id=?', [id]);
      q.run('DELETE FROM alliance_team_favorites WHERE team_id=?', [id]);
    });
    audit(req, 'shared_team_delete', `删除共享队伍 #${id}`, aid);
    res.json({ ok: true });
  }));
  r.post('/teams/favorite', wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    const id = Number((req.body || {}).teamId) || 0;
    const on = (req.body || {}).on !== false;
    inAid(aid, () => {
      if (on) q.run('INSERT OR IGNORE INTO alliance_team_favorites (alliance_id,team_id,user_id,created_at) VALUES (?,?,?,?)',
        [aid, id, Number(req.user.id), stamp()]);
      else q.run('DELETE FROM alliance_team_favorites WHERE team_id=? AND user_id=?', [id, Number(req.user.id)]);
    });
    res.json({ ok: true, teamId: id, favorite: on });
  }));
  r.get('/teams/shared/:id/config', wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    const row = inAid(aid, () => q.get('SELECT * FROM alliance_shared_teams WHERE id=? AND alliance_id=?', [Number(req.params.id), aid]));
    if (!row) return res.status(404).json({ error: '方案不存在' });
    res.json({ ok: true, config: teamConfig(teamRow(row)) });
  }));
  function teamConfig(t) {
    const p = t.payload || {};
    const heroes = list(p.heroes).length ? p.heroes : list(String(p.heroNames || '').split(/[\/,，]/)).map(n => ({ name: String(n).trim() })).filter(h => h.name);
    return { attacker: { name: t.name || '共享方案', morale: 100, facilities: [], heroes },
      defender: (p.defender && typeof p.defender === 'object') ? p.defender : null,
      seed: 0, maxRounds: 8, terrain: 'plain', sharedTeamId: t.id };
  }
  r.post('/teams/shared/:id/import-sim', wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    const row = inAid(aid, () => q.get('SELECT * FROM alliance_shared_teams WHERE id=? AND alliance_id=?', [Number(req.params.id), aid]));
    if (!row) return res.status(404).json({ error: '方案不存在' });
    const t = teamRow(row);
    let cfg = teamConfig(t);
    let battle = null, error = '';
    try {
      const normalized = sim.normalizeConfig(cfg);
      cfg = normalized;
      battle = sim.packReplay(sim.runBattle(normalized));
    } catch (e) { error = cut(e && e.message, 300); }
    audit(req, 'shared_team_import_sim', `一键导入模拟器 #${t.id}${error ? '（引擎未就绪，仅返回配置）' : ''}`, aid);
    res.json({ ok: true, config: cfg, battle, error, simulatorUrl: '/game?import=shared-team-' + t.id });
  }));

  /* ---------- 指挥：定时发布 ---------- */
  r.get('/cmd/schedules', wrap((req, res) => {
    if (!gate(req, res, FLAG.schedule)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const rows = inAid(aid, () => safe(() => q.all('SELECT * FROM alliance_command_schedule WHERE alliance_id=? ORDER BY scheduled_at DESC LIMIT 100', [aid]), []));
    res.json({ ok: true, items: rows.map(scheduleRow), canEdit: V1.isManagerRole(req.user, aid), serverTime: stamp() });
  }));
  r.post('/cmd/schedules', requireAuth, managerOnly, wrap((req, res) => {
    if (!gate(req, res, FLAG.schedule)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const b = req.body || {};
    const title = cut(b.title, 120).trim();
    const at = String(b.scheduledAt || '').trim().replace('T', ' ').slice(0, 30);
    if (!title) return res.status(400).json({ error: '请填写指令标题' });
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(at)) return res.status(400).json({ error: '发布时间格式不正确' });
    if (at < stamp()) return res.status(400).json({ error: '发布时间不能早于当前时间' });
    const priority = PRIORITIES[b.priority] ? b.priority : 'normal';
    const repeat = REPEATS[b.repeatKind] ? b.repeatKind : 'once';
    inAid(aid, () => q.run(`INSERT INTO alliance_command_schedule
      (alliance_id,channel_id,publisher_id,publisher_name,title,content,coord_text,priority,due_at,
       scheduled_at,repeat_kind,status,season_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
      [aid, num(b.channelId), Number(req.user.id), req.user.nickname || req.user.username || '',
        title, cut(b.content, 2000), cut(b.coordText, 80), priority, cut(b.dueAt, 30) || null,
        at.length === 16 ? at + ':00' : at, repeat, currentSeasonId(aid), stamp()]));
    const id = inAid(aid, () => lastId('alliance_command_schedule', 'alliance_id=?', [aid]));
    audit(req, 'command_schedule_create', `创建定时指令 #${id}「${title}」@${at}`, aid);
    publish(aid, 'command.v1.schedule', { action: 'create', id, title, scheduledAt: at });
    res.json({ ok: true, id, scheduledAt: at });
  }));
  r.post('/cmd/schedules/:id/cancel', requireAuth, managerOnly, wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    const id = Number(req.params.id);
    const row = inAid(aid, () => q.get('SELECT * FROM alliance_command_schedule WHERE id=? AND alliance_id=?', [id, aid]));
    if (!row) return res.status(404).json({ error: '定时指令不存在' });
    if (row.status !== 'pending') return res.status(400).json({ error: '只有待发布的定时指令可取消' });
    inAid(aid, () => q.run("UPDATE alliance_command_schedule SET status='cancelled' WHERE id=?", [id]));
    audit(req, 'command_schedule_cancel', `取消定时指令 #${id}`, aid);
    res.json({ ok: true });
  }));
  r.delete('/cmd/schedules/:id', requireAuth, managerOnly, wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    inAid(aid, () => q.run('DELETE FROM alliance_command_schedule WHERE id=? AND alliance_id=?', [Number(req.params.id), aid]));
    res.json({ ok: true });
  }));

  /* ---------- 指挥：分团分组 + 看板 ---------- */
  function groupRow(x) { return { id: Number(x.id), name: x.name || '',
    memberNames: jparse(x.member_names, []), note: x.note || '', createdBy: x.created_by || '', createdAt: x.created_at || '' }; }
  r.get('/cmd/groups', wrap((req, res) => {
    if (!gate(req, res, FLAG.groups)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const rows = inAid(aid, () => safe(() => q.all('SELECT * FROM alliance_command_group WHERE alliance_id=? ORDER BY id', [aid]), []));
    const members = inAid(aid, () => safe(() => q.all('SELECT member_name FROM alliance_members WHERE alliance_id=?', [aid]), []));
    res.json({ ok: true, items: rows.map(groupRow),
      members: members.map(m => String(m.member_name || '')).filter(Boolean),
      canEdit: V1.isManagerRole(req.user, aid) });
  }));
  r.post('/cmd/groups', requireAuth, managerOnly, wrap((req, res) => {
    if (!gate(req, res, FLAG.groups)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const b = req.body || {};
    const name = cut(b.name, 60).trim();
    if (!name) return res.status(400).json({ error: '请填写分团名称' });
    inAid(aid, () => q.run('INSERT INTO alliance_command_group (alliance_id,name,member_names,note,created_by,created_at) VALUES (?,?,?,?,?,?)',
      [aid, name, JSON.stringify(list(b.memberNames).slice(0, 300).map(String)), cut(b.note, 300),
        req.user.nickname || req.user.username, stamp()]));
    const id = inAid(aid, () => lastId('alliance_command_group', 'alliance_id=?', [aid]));
    audit(req, 'command_group_create', `新增指挥分团「${name}」`, aid);
    res.json({ ok: true, id });
  }));
  r.put('/cmd/groups/:id', requireAuth, managerOnly, wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    const id = Number(req.params.id), b = req.body || {};
    const row = inAid(aid, () => q.get('SELECT * FROM alliance_command_group WHERE id=? AND alliance_id=?', [id, aid]));
    if (!row) return res.status(404).json({ error: '分团不存在' });
    inAid(aid, () => q.run('UPDATE alliance_command_group SET name=?, member_names=?, note=? WHERE id=?',
      [b.name !== undefined ? cut(b.name, 60).trim() : row.name,
        b.memberNames !== undefined ? JSON.stringify(list(b.memberNames).slice(0, 300).map(String)) : row.member_names,
        b.note !== undefined ? cut(b.note, 300) : row.note, id]));
    res.json({ ok: true });
  }));
  r.delete('/cmd/groups/:id', requireAuth, managerOnly, wrap((req, res) => {
    const aid = targetAid(req, res, false); if (!aid) return;
    inAid(aid, () => q.run('DELETE FROM alliance_command_group WHERE id=? AND alliance_id=?', [Number(req.params.id), aid]));
    res.json({ ok: true });
  }));
  r.get('/cmd/board', wrap((req, res) => {
    if (!gate(req, res, FLAG.groups)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const gid = num(req.query.groupId);
    const groups = inAid(aid, () => safe(() => q.all('SELECT * FROM alliance_command_group' + (gid ? ' WHERE id=?' : '') + ' ORDER BY id', gid ? [gid] : []), []));
    const cmds = inAid(aid, () => safe(() => q.all("SELECT id,title,priority,status,created_at FROM alliance_command WHERE alliance_id=? AND status='active' ORDER BY id DESC LIMIT 50", [aid]), []));
    const receipts = inAid(aid, () => safe(() => q.all('SELECT command_id,user_name,status,updated_at FROM alliance_command_receipt', []), []));
    const byCmd = {};
    receipts.forEach(x => { const k = Number(x.command_id); (byCmd[k] = byCmd[k] || []).push(x); });
    const boards = groups.map(g => {
      const names = new Set(list(jparse(g.member_names, [])).map(String));
      let total = 0, done = 0, executed = 0, pendingCmds = 0;
      const noResponse = [];
      cmds.forEach(c => {
        const rs = (byCmd[Number(c.id)] || []).filter(x => names.has(String(x.user_name)));
        total += names.size;
        const got = rs.length; done += got;
        executed += rs.filter(x => x.status === 'executed').length;
        if (got < names.size) pendingCmds++;
        const gotNames = new Set(rs.map(x => String(x.user_name)));
        names.forEach(n => { if (!gotNames.has(n) && noResponse.length < 30) noResponse.push({ commandId: Number(c.id), title: c.title, member: n }); });
      });
      return { groupId: Number(g.id), name: g.name || '', memberCount: names.size,
        commands: cmds.length, expected: total, responded: done, executed,
        responseRate: total ? Math.round(done / total * 1000) / 10 : 0,
        pendingCommands: pendingCmds, noResponse };
    });
    res.json({ ok: true, commands: cmds.length, items: boards });
  }));

  /* ---------- 指挥：历史回放（指令 + 回执 + 审计时间轴） ---------- */
  r.get('/cmd/replay', wrap((req, res) => {
    if (!gate(req, res, FLAG.replay)) return;
    const aid = targetAid(req, res, false); if (!aid) return;
    const from = String(req.query.from || '').slice(0, 30), to = String(req.query.to || '').slice(0, 30);
    const ch = num(req.query.channelId);
    const data = inAid(aid, () => {
      const cw = [], ca = [];
      if (from) { cw.push('created_at >= ?'); ca.push(from); }
      if (to) { cw.push('created_at <= ?'); ca.push(to + ' 23:59:59'); }
      if (ch) { cw.push('channel_id = ?'); ca.push(ch); }
      const cs = safe(() => q.all('SELECT * FROM alliance_command' + (cw.length ? ' WHERE ' + cw.join(' AND ') : '') + ' ORDER BY created_at ASC, id ASC LIMIT 300', ca), []);
      const ids = cs.map(x => Number(x.id));
      let rs = [], au = [];
      if (ids.length) {
        const ph = ids.map(() => '?').join(',');
        rs = safe(() => q.all(`SELECT r.*, c.title AS cmd_title FROM alliance_command_receipt r
          LEFT JOIN alliance_command c ON c.id=r.command_id WHERE r.command_id IN (${ph}) ORDER BY r.created_at ASC`, ids), []);
        au = safe(() => q.all(`SELECT * FROM alliance_command_audit WHERE alliance_id=? AND command_id IN (${ph}) ORDER BY created_at ASC`, [aid].concat(ids)), []);
      }
      return { cs, rs, au };
    });
    const events = [];
    data.cs.forEach(c => events.push({ at: c.created_at || '', kind: 'command', label: '发布指令',
      title: c.title || '', detail: `[${PRIORITIES[c.priority] || c.priority}] ${c.content || ''}`,
      commandId: Number(c.id), status: c.status, priority: c.priority,
      x: c.x_coord == null ? null : Number(c.x_coord), y: c.y_coord == null ? null : Number(c.y_coord) }));
    data.rs.forEach(x => events.push({ at: x.updated_at || x.created_at || '', kind: 'receipt',
      label: x.status === 'executed' ? '已执行' : '已读', title: x.cmd_title || '',
      detail: `${x.user_name || ''}${x.feedback ? '：' + x.feedback : ''}`, commandId: Number(x.command_id) }));
    data.au.forEach(x => events.push({ at: x.created_at || '', kind: 'audit', label: x.action || '操作',
      title: x.actor || '', detail: x.detail || '', commandId: Number(x.command_id) || 0 }));
    events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    res.json({ ok: true, from, to, channelId: ch, count: events.length,
      events: events.slice(0, 900),
      stats: { commands: data.cs.length, receipts: data.rs.length, audits: data.au.length,
        urgent: data.cs.filter(c => c.priority === 'urgent').length,
        revoked: data.cs.filter(c => c.status === 'revoked').length } });
  }));

  /* ---------- 个人自有数据完整导出 ---------- */
  function personalData(req, aid) {
    const uid = Number(req.user.id);
    const sections = {};
    const pick = (rows, keys) => rows.map(r => { const o = {}; keys.forEach(k => { o[k] = r[k] == null ? '' : r[k]; }); return o; });
    sections.account = pick(safe(() => q.all('SELECT id,username,nickname,game_name,account_type,platform_role,member_level,member_expire_at,alliance_id,created_at FROM users WHERE id=?', [uid]), []),
      ['id', 'username', 'nickname', 'game_name', 'account_type', 'platform_role', 'member_level', 'member_expire_at', 'alliance_id', 'created_at']);
    sections.allianceLinks = safe(() => q.all('SELECT alliance_id,alliance_role,status,joined_at FROM user_alliance WHERE user_id=? ORDER BY alliance_id', [uid]), []);
    sections.joinRequests = safe(() => q.all('SELECT alliance_id,status,reason,created_at,reviewed_at FROM alliance_join_requests WHERE user_id=? ORDER BY id DESC LIMIT 500', [uid]), []);
    sections.redeemRecords = safe(() => q.all("SELECT code,reward,created_at FROM redeem_records WHERE user_id=? OR user_name=? ORDER BY id DESC LIMIT 500", [uid, req.user.username || '']), []);
    sections.subscriptionOrders = safe(() => q.all('SELECT order_no,tier,days,amount,status,paid_at,created_at FROM subscription_orders WHERE user_id=? ORDER BY id DESC LIMIT 500', [uid]), []);
    sections.gachaRecords = safe(() => q.all('SELECT * FROM gacha_records WHERE user_id=? ORDER BY id DESC LIMIT 2000', [uid]), []);
    sections.simulationJobs = safe(() => q.all('SELECT job_no,mode,runs,status,created_at,finished_at FROM simulation_jobs WHERE user_id=? ORDER BY id DESC LIMIT 500', [uid]), []);
    sections.settings = safe(() => q.all('SELECT key,value,updated_at FROM plus_user_settings WHERE user_id=?', [uid]), []);
    sections.exports = safe(() => q.all('SELECT format,sections,rows,created_at FROM plus_exports WHERE user_id=? ORDER BY id DESC LIMIT 100', [uid]), []);
    if (aid) {
      sections.reportSubmissions = inAid(aid, () => safe(() => q.all('SELECT template_id,payload,coord,created_at FROM alliance_report_submissions WHERE user_id=? ORDER BY id DESC LIMIT 1000', [uid]), []));
      sections.commandReceipts = inAid(aid, () => safe(() => q.all('SELECT command_id,status,feedback,created_at,updated_at FROM alliance_command_receipt WHERE user_id=? ORDER BY id DESC LIMIT 1000', [uid]), []));
      sections.sharedTeams = inAid(aid, () => safe(() => q.all('SELECT id,name,team_key,payload,created_at FROM alliance_shared_teams WHERE user_id=? ORDER BY id DESC LIMIT 500', [uid]), []));
      sections.teamFavorites = inAid(aid, () => safe(() => q.all('SELECT team_id,created_at FROM alliance_team_favorites WHERE user_id=?', [uid]), []));
    }
    return sections;
  }
  r.get('/me/export/preview', wrap((req, res) => {
    const d = personalData(req, aidOf(req));
    const counts = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, list(v).length]));
    res.json({ ok: true, sections: counts, total: Object.values(counts).reduce((a, b) => a + b, 0),
      enabled: V1.flagEnabled(FLAG.meExport, aidOf(req)) });
  }));
  r.get('/me/export', wrap((req, res) => {
    if (!gate(req, res, FLAG.meExport)) return;
    const format = String(req.query.format || 'json') === 'csv' ? 'csv' : 'json';
    const d = personalData(req, aidOf(req));
    const total = Object.values(d).reduce((a, v) => a + list(v).length, 0);
    q.run('INSERT INTO plus_exports (user_id,format,sections,rows,created_at) VALUES (?,?,?,?,?)',
      [Number(req.user.id), format, JSON.stringify(Object.keys(d)), total, stamp()]);
    audit(req, 'personal_export', `导出个人数据（${format}，${total} 行）`, aidOf(req));
    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('个人数据_' + stamp().slice(0, 10) + '.json')}`);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(JSON.stringify({ exportedAt: stamp(), accountId: Number(req.user.id), sections: d }, null, 2));
    }
    let text = '';
    for (const [name, rows] of Object.entries(d)) {
      text += `# ${name}\r\n`;
      const arr = list(rows);
      const keys = arr.length ? Object.keys(arr[0]) : ['(空)'];
      text += keys.join(',') + '\r\n';
      arr.forEach(row => { text += keys.map(k => {
        const v = typeof row[k] === 'object' ? JSON.stringify(row[k]) : String(row[k] == null ? '' : row[k]);
        return '"' + v.replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
      }).join(',') + '\r\n'; });
      text += '\r\n';
    }
    return V1.sendCsv(res, `个人数据_${stamp().slice(0, 10)}.csv`, text);
  }));

  return r;
}

module.exports = {
  init, makeRouter, startScheduler,
  currentSeason, currentSeasonId, rebindSeason, runDueSchedules, runSimJobs, runRebind,
  loadBattles, summarize, parseBattle,
  FLAG, MAIN_DDL, ALLIANCE_DDL, SEASON_COLUMNS
};
