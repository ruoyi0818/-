/* ============================================================
 *  governance.js — 发布治理开关（正式版 P1）
 *
 *  四个站点级开关全部存在主库 site_settings，站长后台可改，重启不丢：
 *    channel_enabled        频道模式总开关（0 = 维护中/回滚，HTTP + WS 同时停）
 *    channel_alliance_ids    按盟灰度名单 JSON，[] 或空 = 全量
 *    legacy_command_write    旧指挥体系是否允许写入（默认 0，只留读）
 *    channel_ws_enabled      沿用频道模块原有 WS 灰度
 *
 *  回滚步骤（后台「合规与发布」页也看得到）：
 *    1) channel_enabled=0 → 频道接口立即 503，前端提示维护中；
 *    2) legacy_command_write=1 → 旧指挥恢复可写；
 *    3) 需要回滚数据库时用 deploy/backups/pre-* 备份 + server/maintenance/restore.js；
 *    4) 重启 ALLIANCE OPS-Server 让 sql.js 重新加载磁盘数据。
 * ============================================================ */
const express = require('express');
const DB = require('./db');
const { q } = DB;
const F = require('./features');
const fs = require('fs');
const npath = require('path');

const KEYS = {
  channel: 'channel_enabled',
  gray: 'channel_alliance_ids',
  legacy: 'legacy_command_write',
  ws: 'channel_ws_enabled'
};
const DEFAULTS = { channel: '1', gray: '[]', legacy: '0', ws: '1' };

function stamp() { return new Date().toISOString().replace('T', ' ').slice(0, 19); }
function get(key) {
  try {
    const r = q.get('SELECT value FROM site_settings WHERE key = ?', [key]);
    return r && r.value != null ? String(r.value) : DEFAULTS[key];
  } catch (e) { return DEFAULTS[key]; }
}
function set(key, value) {
  q.run(`INSERT INTO site_settings (key,value,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
    [key, String(value), stamp()]);
}
function grayList() {
  try { const a = JSON.parse(get(KEYS.gray)); return Array.isArray(a) ? a.map(Number).filter(Boolean) : []; }
  catch (e) { return []; }
}
function channelOn() { return get(KEYS.channel) !== '0'; }
function legacyWritesOn() { return get(KEYS.legacy) === '1'; }
function wsOn() { return get(KEYS.ws) !== '0'; }
function grayAllows(aid) {
  const list = grayList();
  return !list.length || list.includes(Number(aid) || 0);
}
function releaseInfo() {
  try {
    const r = require('../deploy/release.json');
    return { clientVersion: r.clientVersion || '', siteVersion: r.siteVersion || '', buildHash: r.buildHash || '' };
  } catch (e) { return { clientVersion: '', siteVersion: '', buildHash: '' }; }
}
function state() {
  return {
    channelEnabled: channelOn(), legacyWrite: legacyWritesOn(), wsEnabled: wsOn(),
    grayAllianceIds: grayList(), grayMode: grayList().length ? 'pilot' : 'all',
    updatedAt: stamp(), ...releaseInfo()
  };
}

/** 挂在 /api/platform/channel 前面的总开关 */
function guardChannel(req, res, next) {
  if (!channelOn()) {
    return res.status(503).json({ error: '频道模式维护中，请稍后再试（站长可在「合规与发布」页切换）', code: 'CHANNEL_MAINTENANCE' });
  }
  const explicit = Number(req.query && req.query.allianceId) || 0;
  if (explicit && !grayAllows(explicit)) {
    return res.status(403).json({ error: '该同盟尚未开放频道模式（灰度中）', code: 'CHANNEL_NOT_IN_PILOT' });
  }
  next();
}

/** 旧指挥（command / commandV2）默认只读；GET 一律放行，写操作按开关拦截 */
function guardLegacy(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const p = String(req.path || '');
  if (!/^\/api\/platform\/(command\/|v1\/cmd\/)/.test(p)) return next();
  if (!legacyWritesOn()) {
    return res.status(403).json({ error: '旧指挥体系已停用，请使用「联合指挥 · 频道」', code: 'LEGACY_DISABLED' });
  }
  next();
}

const router = express.Router();

/* 历史数据归位：alliance_data/2.sqlite 是 7452 条战报 + 4957 条队伍的老库，
 * 但主库 alliances 里没有 id=2，导致增值中心按盟选择看不到这批数据。
 * 这里只补一条「归档同盟」登记，不搬动/不修改任何历史行，可随时回滚。
 * 走运行中的服务进程写，避免磁盘改库被 sql.js 内存态覆盖。 */
router.post('/admin/legacy-reattribute', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const exist = q.get('SELECT id,name FROM alliances WHERE id = 2');
  if (exist) return res.json({ ok: true, already: true, name: exist.name });
  const dir = process.env.CRM_ALLIANCE_DIR || DB.ALLIANCE_DIR || npath.join(__dirname, 'alliance_data');
  const file = npath.join(dir, '2.sqlite');
  if (!fs.existsSync(file)) return res.status(400).json({ error: '未找到 alliance_data/2.sqlite，无需归位' });
  const count = sql => { try { const r = DB.allA(2, sql); return Number(r && r[0] && r[0].n) || 0; } catch (e) { return 0; } };
  const battleReports = count('SELECT COUNT(*) AS n FROM battle_report_other');
  const teams = count('SELECT COUNT(*) AS n FROM player_team');
  const pub = 'SITE-ARCH';   // 归档同盟占位号，符合「区号-四位字母」格式
  const clash = q.get('SELECT id FROM alliances WHERE public_id = ?', [pub]);
  if (clash) return res.status(409).json({ error: '归档同盟 public_id 已被占用，请先处理' });
  q.run(`INSERT INTO alliances (id,name,kind,parent_id,created_by,created_at,org_type,public_id,display_alias,name_locked,sync_enabled)
    VALUES (2,?,'sub',0,0,?,'alliance',?,'历史归档数据',1,0)`,
    ['历史归档（原同盟数据）', stamp(), pub]);
  res.json({ ok: true, created: true, allianceId: 2, battleReports, teams,
    note: '已登记归档同盟；2.sqlite 原始行未改动，增值中心「按盟选择」即可查看历史战报与队伍。' });
});
router.delete('/admin/legacy-reattribute', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  q.run("DELETE FROM alliances WHERE id = 2 AND name = '历史归档（原同盟数据）'");
  res.json({ ok: true, rolledBack: true });
});

router.get('/governance/public', (req, res) => res.json({ ok: true, ...state() }));
router.get('/admin/governance', F.requireAuth, F.requireSiteAdmin, (req, res) => res.json({ ok: true, ...state() }));
router.put('/admin/governance', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const b = req.body || {};
  if (b.channelEnabled !== undefined) set(KEYS.channel, b.channelEnabled ? '1' : '0');
  if (b.legacyWrite !== undefined) set(KEYS.legacy, b.legacyWrite ? '1' : '0');
  if (b.wsEnabled !== undefined) set(KEYS.ws, b.wsEnabled ? '1' : '0');
  if (b.grayAllianceIds !== undefined) {
    const arr = Array.isArray(b.grayAllianceIds) ? b.grayAllianceIds.map(Number).filter(n => n > 0) : [];
    set(KEYS.gray, JSON.stringify(arr));
  }
  res.json({ ok: true, ...state() });
});

module.exports = { router, guardChannel, guardLegacy, channelOn, legacyWritesOn, wsOn,
  grayAllows, grayList, state, KEYS };
