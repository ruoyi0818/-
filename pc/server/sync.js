// sync.js — 云端同步层 v2：push / pull / status
//
// 数据链路（用户拍板的目标架构）：
//   数据端获取 → 用户本地端 SQLite → POST /sync/push → 云端同盟库（字段级 merge 去重补全）
//   登录网站 → GET /sync/status + /sync/pull → 浏览器 IndexedDB 镜像 → 页面优先读本地
//   网站上的同盟 = 游戏同盟（features.bindGameUnionToAlliance，名称跟随 cmd100）
//
// 契约要点：
//   - 全部走 features.requireAuth（Bearer / ?token=），同盟上下文由它注入，
//     db.js 的 routeConn 据此把业务表读写落到 alliance_data/<aid>.sqlite。
//   - push 单批 ≤500 行 / 2MB；(clientId, clientSeq) 命中收据直接回原结果，
//     断网重传不会产生重复写入。
//   - 每批 push 一个事务、事务外统一发号（决策 #36①：接受短暂锁写，换 seq 不撞）。
//   - 业务表只按 sync_seq 增量拉，软删靠 deleted_at tombstone 才能同步出去。
//   - site_settings.sync_v2_enabled 显式置 0/false 可一键回滚到旧的 WS 逐条通道。

const express = require('express');
const DB = require('./db');
const { q } = DB;
const features = require('./features');
const heroCodec = require('./hero_codec');
const allianceScope = require('./alliance_scope');
const accountScope = require('./account_scope');   // 私有表（主公簿）按 owner_uid 过滤

const router = express.Router();
const wrap = fn => async (req, res, next) => {
  try { await fn(req, res, next); } catch (err) {
    res.status(err && err.status ? err.status : 500).json({ ok: false, error: (err && err.message) || String(err) });
  }
};

const MAX_ROWS = 500;
const MAX_BYTES = 2 * 1024 * 1024;
const TOMBSTONE_DAYS = 90;               // 决策 #36②：tombstone 保留 90 天，可在运维脚本里压缩

/** 灰度开关：没配置就视为启用（保证开箱即用），显式 0/false 时整体停用。 */
function syncEnabled() {
  try {
    const r = q.get("SELECT value FROM site_settings WHERE key = 'sync_v2_enabled'");
    if (!r) return true;
    const v = String(r.value).replace(/^"|"$/g, '').toLowerCase();
    return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
  } catch (_) { return true; }
}
function guardEnabled(res) {
  if (syncEnabled()) return true;
  res.status(404).json({ ok: false, error: '同步 v2 已关闭（site_settings.sync_v2_enabled=0），请走原有 WS 通道', disabled: true });
  return false;
}

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
/**
 * 同步范围：有同盟用 aid（正数），免费账号没有同盟用 -uid（负数）。
 * sync_receipts.aid / sync_watermark.aid 本来就是普通整数列，
 * 用负数当「个人库作用域」不需要改表结构，也不会和真实同盟 ID 撞。
 */
function scopeOf(user) {
  const u = user || {};
  const aid = Number(u.alliance_id) || 0;
  if (aid) return { aid, uid: 0, scope: aid, personal: false, key: 'a' + aid };
  const uid = Number(u.id) || 0;
  return { aid: uid ? -uid : 0, uid, scope: uid ? -uid : 0, personal: !!uid, key: uid ? 'u' + uid : 'x0' };
}
/** 免费账号每次 push/pull 记一次活跃时间（7 天清理只认它）。 */
function touchScope(sc) {
  if (!sc || !sc.personal || !sc.uid) return;
  try { DB.touchUserDb(sc.uid, null); } catch (_) { /* 统计失败不影响同步 */ }
}

/**
 * 个人库自愈：早期版本只把战报同步上来、没派生 player_team，
 * 队伍查询就会一直空。这里在个人库「有战报但没有队伍」时补跑一次回填。
 * 每个账号每个进程只尝试一次，避免老格式战报（没有阵容）导致每次都全量重放。
 */
const healedUids = new Set();
function healPersonalTeams(sc) {
  if (!sc || !sc.personal || !sc.uid || healedUids.has(sc.uid)) return 0;
  let teams = 0;
  try {
    const pt = q.get('SELECT COUNT(*) AS n FROM player_team');
    if (pt && Number(pt.n) > 0) { healedUids.add(sc.uid); return 0; }
    const br = q.get('SELECT COUNT(*) AS n FROM battle_report_other');
    if (!br || Number(br.n) === 0) return 0;
    healedUids.add(sc.uid);
    const r = DB.backfillTeamsFromBattles();
    teams = Number(r && r.teams) || 0;
    if (teams) console.log(`[sync] 个人库 uid=${sc.uid} 回填队伍 ${teams} 支（源战报 ${r.reports} 封）`);
  } catch (_) { /* 自愈失败不影响同步本身 */ }
  return teams;
}
const clean = (v, n) => String(v == null ? '' : v).slice(0, n || 64);

/** Express 直接 res.json 一个 Uint8Array 会变成 {"0":1,...}，先把 BLOB 解回对象。 */
const BLOB_COLS = ['attack_hero', 'defend_hero', 'heros'];
function jsonSafe(rows) {
  return rows.map(r => {
    const o = {};
    for (const [k, v] of Object.entries(r)) {
      if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
        o[k] = BLOB_COLS.includes(k) ? heroCodec.decodeIfEncoded(v) : null;
      } else o[k] = v;
    }
    return o;
  });
}

/** 一次性把主库同步表建好并回填历史 sync_seq（幂等，只在启动时跑一次）。 */
function init() {
  DB.syncInitTables();
  try {
    const done = q.get("SELECT value FROM site_settings WHERE key = 'sync_v2_backfilled'");
    if (!done || String(done.value).replace(/^"|"$/g, '') !== '1') {
      const ids = q.all('SELECT id FROM alliances').map(r => Number(r.id)).filter(Boolean);
      let top = 0;
      for (const aid of ids) top = Math.max(top, Number(DB.backfillSyncSeqForAid(aid)) || 0);
      // 没有任何登记同盟时也要把主库里的老数据编上号
      if (!ids.length) top = Number(DB.backfillSyncSeqForAid(0)) || 0;
      q.run(`INSERT INTO site_settings (key,value,updated_at) VALUES ('sync_v2_backfilled','1',?)
        ON CONFLICT(key) DO UPDATE SET value='1', updated_at=excluded.updated_at`, [now()]);
      console.log(`[sync] 历史数据回填完成，水位 ${top}`);
    }
  } catch (e) {
    console.warn('[sync] 回填跳过:', (e && e.message) || e);
  }
  console.log('[sync] v2 ' + (syncEnabled() ? '已启用' : '已停用') + `，tombstone 保留 ${TOMBSTONE_DAYS} 天`);
}

/* ------------------------------ GET /status ------------------------------ */
router.get('/status', features.requireAuth, wrap((req, res) => {
  if (!guardEnabled(res)) return;
  const s = DB.syncStatus();
  const sc = scopeOf(req.user);
  const aid = sc.aid;
  if (sc.personal) touchScope(sc);
  res.json({
    ...s,
    aid,
    scope: sc.scope,
    personal: sc.personal,
    userDb: sc.personal ? DB.userDataStats() : null,
    enabled: true,
    batchLimit: MAX_ROWS,
    batchBytes: MAX_BYTES,
    tombstoneDays: TOMBSTONE_DAYS,
    tables: s.tables,
    serverTime: now()
  });
}));

/* ------------------------------- GET /pull ------------------------------ */
router.get('/pull', features.requireAuth, wrap((req, res) => {
  if (!guardEnabled(res)) return;
  const sc = scopeOf(req.user);
  if (sc.personal) { try { DB.touchUserDb(sc.uid, 'pull'); } catch (_) {} }
  const healed = healPersonalTeams(sc);
  const since = Math.max(0, Number(req.query.since) || 0);
  const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || MAX_ROWS));
  const tables = String(req.query.tables || '').split(',').map(s => s.trim()).filter(Boolean);
  // 【2026-11-28 账号隔离】私有表（主公簿）只推给抓它的账号；共享表照旧按同盟推。
  const result = DB.syncPull(since, tables, limit, { ownerUid: Number(req.user && req.user.id) || 0 });
  // 对 BLOB 列解码，前端拿到的是原始 camel/snake 混排的业务行
  for (const t of Object.keys(result.changes)) result.changes[t] = jsonSafe(result.changes[t]);
  for (const t of Object.keys(result.deletions)) {
    result.deletions[t] = result.deletions[t].map(id => Number(id));
  }
  // 水位：按客户端记，多标签页可以各自拉，不互相抢
  const clientId = clean(req.query.clientId || req.query.client_id, 64);
  if (clientId) {
    const aid = sc.aid;
    for (const t of Object.keys(result.changes)) {
      const rows = result.changes[t];
      if (!rows.length) continue;
      const mx = rows.reduce((m, r) => Math.max(m, Number(r.sync_seq) || 0), 0);
      try {
        q.run(`INSERT INTO sync_watermark (client_id,aid,table_name,last_seq,updated_at)
          VALUES (?,?,?,?,?) ON CONFLICT(client_id,aid,table_name)
          DO UPDATE SET last_seq=excluded.last_seq, updated_at=excluded.updated_at`,
          [clientId, aid, t, mx, now()]);
      } catch (_) { /* 表刚建好时忽略 */ }
    }
  }
  res.json(result);
}));

/* ---------------------------- GET /bootstrap ----------------------------
 * 全量引导：按自增 id 一页页把整张表搬给客户端。
 * 为什么必须有它：v2 增量拉取只认 sync_seq，而历史大批行的 sync_seq 还是 0
 * （实测某同盟库 team_user 8897 条、battle_report 2452 条全是 0）——
 * 这些数据 /pull 永远拉不到，客户端就成了「空库 + 拉不动」。
 * 只读、只走 req.user 的同盟上下文（routeConn），不接受 aid 参数，
 * 因此不可能跨盟取数；私有表沿用 account_scope.privateWhere 的归属过滤。 */
router.get('/bootstrap', features.requireAuth, wrap((req, res) => {
  if (!guardEnabled(res)) return;
  const table = clean(req.query.table || '', 64);
  if (!DB.isSyncPullable(table)) {
    return res.status(400).json({ ok: false, error: '该表只存档、不下发: ' + (table || '(空)') });
  }
  const afterId = Math.max(0, Number(req.query.afterId) || 0);
  const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || 500));
  const sc = scopeOf(req.user);
  if (sc.personal) { try { DB.touchUserDb(sc.uid, 'pull'); } catch (_) {} }
  const pw = accountScope.privateWhere(table, Number(req.user && req.user.id) || 0);
  let rows = [];
  try {
    rows = q.all(`SELECT * FROM ${table} WHERE id > ?${pw.sql} ORDER BY id ASC LIMIT ?`,
      [afterId, ...pw.params, limit]);
  } catch (e) {
    return res.json({ ok: false, error: '读取失败：' + ((e && e.message) || e) });
  }
  let maxSeq = 0;
  for (const r of rows) maxSeq = Math.max(maxSeq, Number(r.sync_seq) || 0);
  const nextId = rows.length ? (Number(rows[rows.length - 1].id) || afterId) : afterId;
  let total = 0;
  try { total = Number((q.get(`SELECT COUNT(*) c FROM ${table}`) || {}).c) || 0; } catch (_) {}
  res.json({
    ok: true, table, afterId, nextId, limit, maxSeq, total,
    rows: jsonSafe(rows), done: rows.length < limit
  });
}));

/* ==================== 存在性对账（reconcile / manifest） ====================
 * 用户拍板的目标口径（2026-12-01）：
 *   本地库与云端库分家，读优先本地；两端轮询对账；
 *   **不比新旧，只比「有没有」** —— 云端没有的本地补传，本地没有的从云端取。
 *
 * 为什么不能继续只靠 sync_seq：
 *   水位只回答「云端在 T 之后新写了什么」，不回答「我这条云端到底有没有」。
 *   历史行 sync_seq=0、push 被拒后本地留了数据、换了设备重装 ——
 *   这些场景在增量水位下永远对不齐，而「有 / 没有」是幂等的、能收敛。
 *
 * 编号从哪来：db.js 的 SYNC_KEYS 就是每张表的业务键（battle_report_other 用
 *   battle_id，team_user 用 role_id+snap_date …）。同一行在任何设备、任何时间
 *   算出来的编号都一样，这才拿来做集合比对。
 *
 * 两级对比（Merkle 分桶），流量 ~2KB/表：
 *   ① 每行编号 fnv1a 取模落到 N 个桶，每桶给「行数 + 摘要」；
 *   ② 桶摘要相同 ⇒ 这一桶两边完全一致，直接跳过；
 *      不同才对这个桶拉具体编号，算差集。
 *   只有真不一致时才传输行数据。
 */
const RECON_BUCKETS = 64;
const RECON_TTL = 30 * 1000;      // manifest 30 秒内复用，避免多端同时进重复算
const reconCache = new Map();
/** 本作用域的数据变了，摘要缓存必须立刻作废 —— 否则「推完再对账」会读到旧摘要，
 *  客户端会以为自己没推上去，无限重推（虽然幂等，但白跑流量）。 */
function dropReconCache(sc, uid) {
  const pre = sc.key + ':u' + uid + ':';
  for (const k of reconCache.keys()) { if (k.indexOf(pre) === 0) reconCache.delete(k); }
}

/** FNV-1a 32bit。客户端 JS 必须用逐位一致的实现（不要换成别的哈希）。 */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}
/** 桶摘要：桶内编号排序后拼起来再哈希 —— 与顺序无关，少一条/多一条/换一条都会变。 */
function digestOf(keys) {
  const arr = keys.slice().sort();
  return fnv1a(arr.join('\u001e')).toString(16).padStart(8, '0');
}
function keySpecOf(table) {
  const ks = (DB.SYNC_KEYS && DB.SYNC_KEYS[table]) || ['id'];
  return ks.slice();
}
/** 一行 → 稳定编号。字段值去空白，空值占位，用 \u001f 连接（实际数据不会含该控制符）。 */
function rowKeyOf(ks, row) {
  const out = [];
  for (let i = 0; i < ks.length; i++) {
    const v = row[ks[i]];
    out.push(v == null ? '' : String(v).trim());
  }
  return out.join('\u001f');
}
/** 读整表编号（不含软删）。老库没有 deleted_at 列时自动退化。 */
function scanKeys(table, uid) {
  const ks = keySpecOf(table);
  const pw = accountScope.privateWhere(table, uid);
  const sel = ks.map(k => '"' + k + '"').join(', ');
  let rows = null;
  try {
    rows = q.all(`SELECT ${sel} FROM ${table} WHERE IFNULL(deleted_at,'') = ''${pw.sql}`, pw.params);
  } catch (_) {
    try { rows = q.all(`SELECT ${sel} FROM ${table} WHERE 1=1${pw.sql}`, pw.params); }
    catch (e2) { return { keys: [], unkeyed: 0, error: (e2 && e2.message) || String(e2) }; }
  }
  const keys = [];
  let unkeyed = 0;
  for (const r of rows) {
    const k = rowKeyOf(ks, r);
    // 业务键全空的行没法编号，宁可报出来也不瞎算（否则两端算法不一致会永久对不上）
    if (!k.replace(/\u001f/g, '')) { unkeyed++; continue; }
    keys.push(k);
  }
  return { keys, unkeyed };
}
function buildManifest(tables, nb, uid) {
  const out = {};
  for (const t of tables) {
    const sc = scanKeys(t, uid);
    const bucketKeys = [];
    for (let i = 0; i < nb; i++) bucketKeys.push([]);
    for (const k of sc.keys) bucketKeys[fnv1a(k) % nb].push(k);
    out[t] = {
      count: sc.keys.length,
      unkeyed: sc.unkeyed,
      buckets: bucketKeys.map((arr, i) => ({ i, n: arr.length, d: digestOf(arr) })),
    };
    if (sc.error) out[t].error = sc.error;
  }
  return out;
}
function clampBuckets(v) {
  const n = Number(v) || RECON_BUCKETS;
  return Math.max(8, Math.min(256, n));
}
function reconTables(raw) {
  const list = String(raw || '').split(',').map(s => s.trim()).filter(Boolean);
  const src = list.length ? list : DB.SYNC_TABLES;
  // 【2026-12-04】名单类只存档、不下发（见 db.js PULL_BLOCKED_TABLES）：
  // 对账清单里直接不出现，客户端就不会去比对/拉取，也就不会把别盟名单灌进本机。
  return src.filter(t => DB.isSyncPullable(t));
}

/* GET /manifest —— 云端每张表的编号摘要（只数字，不含业务数据） */
router.get('/manifest', features.requireAuth, wrap((req, res) => {
  if (!guardEnabled(res)) return;
  const sc = scopeOf(req.user);
  const uid = Number(req.user && req.user.id) || 0;
  if (sc.personal) { try { DB.touchUserDb(sc.uid, 'pull'); } catch (_) {} }
  const nb = clampBuckets(req.query.buckets);
  const tables = reconTables(req.query.tables);
  const ck = sc.key + ':u' + uid + ':' + nb + ':' + tables.join(',');
  const noCache = String(req.query.nocache || '') === '1';
  const hit = noCache ? null : reconCache.get(ck);
  if (hit && Date.now() - hit.at < RECON_TTL) {
    return res.json(Object.assign({}, hit.data, { cached: true }));
  }
  const tg = buildManifest(tables, nb, uid);
  const keySpec = {};
  for (const t of tables) keySpec[t] = keySpecOf(t);
  const data = {
    ok: true, aid: sc.aid, scope: sc.scope, personal: sc.personal,
    buckets: nb, keySpec, tables: tg, serverTime: now(),
  };
  reconCache.set(ck, { at: Date.now(), data });
  // 缓存别无限长（每端每表一个键）
  if (reconCache.size > 200) reconCache.delete(reconCache.keys().next().value);
  res.json(data);
}));

/* GET /keys —— 指定桶的全部编号（桶摘要不一致时才调） */
router.get('/keys', features.requireAuth, wrap((req, res) => {
  if (!guardEnabled(res)) return;
  const table = clean(req.query.table || '', 64);
  // 【2026-12-04】合法但「只存档不下发」的表（名单类）返回空集，不报错：
  // 老客户端还按自己的清单来对账，400 会在它日志里刷一片红，看起来像整站坏了。
  if (!DB.isSyncPullable(table)) {
    if (DB.SYNC_TABLES.includes(table)) {
      return res.json({ ok: true, table, bucket: -1, buckets: 0, count: 0, unkeyed: 0, keys: [], blocked: true });
    }
    const e = new Error('不支持同步的表: ' + (table || '(空)')); e.status = 400; throw e;
  }
  const uid = Number(req.user && req.user.id) || 0;
  const nb = clampBuckets(req.query.buckets);
  const bucket = req.query.bucket == null || req.query.bucket === '' ? -1 : Number(req.query.bucket);
  const sc = scanKeys(table, uid);
  if (sc.error) return res.json({ ok: false, table, error: sc.error });
  const keys = bucket >= 0 ? sc.keys.filter(k => fnv1a(k) % nb === bucket) : sc.keys;
  res.json({ ok: true, table, bucket, buckets: nb, count: keys.length, unkeyed: sc.unkeyed, keys });
}));

/* POST /fetch —— 按编号取整行（本地缺的那些） */
router.post('/fetch', features.requireAuth, wrap((req, res) => {
  if (!guardEnabled(res)) return;
  const body = req.body || {};
  const table = clean(body.table || '', 64);
  if (!DB.isSyncPullable(table)) {
    if (DB.SYNC_TABLES.includes(table)) {
      return res.json({ ok: true, table, rows: [], missing: [], blocked: true });
    }
    const e = new Error('不支持同步的表: ' + (table || '(空)')); e.status = 400; throw e;
  }
  const want = Array.isArray(body.keys) ? body.keys : [];
  if (!want.length) return res.json({ ok: true, table, rows: [], missing: [] });
  if (want.length > 500) {
    const e = new Error('单次最多取 500 个编号，请拆批'); e.status = 413; throw e;
  }
  const uid = Number(req.user && req.user.id) || 0;
  const pw = accountScope.privateWhere(table, uid);
  const ks = keySpecOf(table);
  const wanted = new Set(want.map(String));
  let rows = [];
  try {
    rows = q.all(`SELECT * FROM ${table} WHERE IFNULL(deleted_at,'') = ''${pw.sql}`, pw.params);
  } catch (_) {
    rows = q.all(`SELECT * FROM ${table} WHERE 1=1${pw.sql}`, pw.params);
  }
  const hit = [], seen = new Set();
  for (const r of rows) {
    const k = rowKeyOf(ks, r);
    if (!wanted.has(k)) continue;
    hit.push(r); seen.add(k);
  }
  const missing = want.map(String).filter(k => !seen.has(k));
  res.json({ ok: true, table, rows: jsonSafe(hit), missing });
}));

/* ------------------------------- POST /push ----------------------------- */
router.post('/push', features.requireAuth, wrap((req, res) => {
  if (!guardEnabled(res)) return;
  // 【2026-11-28 数据纪元闸门】没完成本次纪元清理确认的客户端，数据一律不同步——
  // 防止旧客户端把清库前的旧数据（含串库混合名单）重新推回新空库。
  if (!DB.isEpochAcked(req.user.id)) {
    return res.status(426).json({
      error: '数据纪元未确认：请更新客户端到最新热更版本并联网打开一次，完成本机数据清理后重试',
      needEpoch: DB.DATA_EPOCH, rejected: 'epoch',
    });
  }
  const body = req.body || {};
  const clientId = clean(body.clientId || body.client_id, 64);
  const clientSeq = clean(body.clientSeq || body.client_seq, 64);
  if (!clientId) { const e = new Error('clientId 必填'); e.status = 400; throw e; }
  if (!clientSeq) { const e = new Error('clientSeq 必填（断网重传靠它幂等）'); e.status = 400; throw e; }

  // 幂等收据：同一个客户端的同一批重传，直接回第一次的结果
  const receipt = q.get('SELECT result_json FROM sync_receipts WHERE client_id = ? AND client_seq = ?',
    [clientId, clientSeq]);
  if (receipt && receipt.result_json) {
    try { return res.json({ ...JSON.parse(receipt.result_json), replayed: true }); } catch (_) { /* 坏收据重算 */ }
  }

  const rawBytes = JSON.stringify(body).length;
  if (rawBytes > MAX_BYTES) {
    const e = new Error(`单批超过 ${MAX_BYTES} 字节，请拆批`); e.status = 413; throw e;
  }
  const changes = (body.changes && typeof body.changes === 'object') ? body.changes : {};
  let total = 0;
  for (const t of Object.keys(changes)) {
    if (!Array.isArray(changes[t])) { const e = new Error(`changes.${t} 必须是数组`); e.status = 400; throw e; }
    total += changes[t].length;
  }
  if (total > MAX_ROWS) { const e = new Error(`单批 ${total} 行，超过上限 ${MAX_ROWS}`); e.status = 413; throw e; }
  if (total === 0 && !(body.deletions || []).length) {
    return res.json({ ok: true, inserted: 0, merged: 0, skipped: 0, serverSeq: DB.currentSyncSeq(), empty: true });
  }

  const sc = scopeOf(req.user);
  const aid = sc.aid;
  const uploaderUid = Number(req.user && req.user.id) || 0;
  if (sc.personal) { try { DB.touchUserDb(sc.uid, 'push'); } catch (_) {} }
  // 【2026-11-28 全端审计】通用归属声明：数据端在 body 顶层声明了 captureUnionId
  // 时与登录账号的盟硬比对，对不上整批拒收 —— 覆盖名单/战报之外的所有同步表
  // （sight_enemy / pcap_action / build_status / leaderboard…此前没有任何归属判定）。
  if (aid > 0 && (body.captureUnionId || body.capture_union_id || body.unionId)) {
    const cg = allianceScope.judgeClaim({
      unionId: body.captureUnionId || body.capture_union_id || body.unionId,
      unionName: body.captureUnionName || body.capture_union_name || body.unionName || '',
    }, aid);
    if (cg && cg.reject) {
      DB.logGate({
        clientId, uid: (req.user && req.user.id) || 0, aid, kind: 'sync-push',
        unionId: body.captureUnionId || body.capture_union_id || body.unionId,
        decision: 'reject', reason: cg.reason || 'union-mismatch',
        detail: cg.detail || '',
      });
      const e = new Error(cg.detail || '这批数据不属于当前同盟，已拒绝入库');
      e.status = 409;
      e.rejected = cg.reason || 'union-mismatch';
      throw e;
    }
  }
  // 【2026-11-28 全端审计】主公簿同步通道补归属闸门：WS 通道有 judgeIdentity，
  // 这里此前没有 —— 换角色抓别盟的个人主页会以「登录账号」名义入库，
  // 绑定弹窗随即显示陌生盟的角色（「能读到别人抓的个人主页」同源问题）。
  if (aid > 0 && Array.isArray(changes.player_info) && changes.player_info.length) {
    for (const row of changes.player_info) {
      if (!row || typeof row !== 'object') continue;
      const iv = allianceScope.judgeIdentity({ data: row }, { __allianceId: aid });
      if (iv && iv.reject) {
        const e = new Error(iv.detail || '这批个人主页不属于当前同盟，已拒绝入库');
        e.status = 409;
        e.rejected = iv.reason || 'union-mismatch';
        throw e;
      }
    }
  }
  // 【2026-11-27】同步通道也要过名单归属闸门：team_user 的帧不带盟名，
  // 只看「账号属于哪个盟」的话，同一台数据端换角色抓别家名单会整份写进这里。
  // 新版数据端会在 body 顶层声明 captureUnionId（这次抓的是哪个游戏同盟），有就直接比。
  if (aid > 0 && Array.isArray(changes.team_user) && changes.team_user.length) {
    // 【2026-11-28 纪元护栏】清库重置前的旧成员快照一律拒收：数据端解码缓冲里
    // 压着清库前的多盟混合名单，完成纪元确认后会整批重传，这里按快照日期再拦一道。
    const epochDay = DB.DATA_EPOCH_DAY || '2026-11-28';
    const stale = changes.team_user.some(r =>
      String((r && (r.snap_date || r.snapDate)) || '').slice(0, 10) < epochDay);
    if (stale) {
      const e = new Error('包含纪元重置前的旧成员快照（早于 ' + epochDay + '），已拒绝入库');
      e.status = 409;
      e.rejected = 'roster-stale';
      throw e;
    }
    const rg = allianceScope.checkRoster(changes.team_user, aid, {
      unionId: body.captureUnionId || body.capture_union_id || body.unionId,
      unionName: body.captureUnionName || body.capture_union_name || body.unionName || '',
      totalMember: body.captureTotalMember || body.capture_total_member || 0,
    });
    // 【2026-11-28 闸门审计】放行/拒绝都落 gate_log，掐源头。
    {
      const _gs = new Set();
      for (const _it of changes.team_user) {
        const _g = String((_it && (_it.groupName || _it.group || _it.group_name)) || '').trim();
        if (_g) _gs.add(_g);
      }
      DB.logGate({
        clientId, uid: (req.user && req.user.id) || 0, aid, kind: 'teamUser',
        unionId: body.captureUnionId || body.capture_union_id || body.unionId,
        members: changes.team_user.length, groups: _gs.size,
        decision: (rg && rg.reject) ? 'reject' : 'accept',
        reason: (rg && rg.reason) || '',
        detail: (rg && rg.detail) || '',
      });
    }
    if (rg && rg.reject) {
      const e = new Error(rg.detail || '这批成员名单不属于当前同盟，已拒绝入库');
      e.status = 409;
      e.rejected = rg.reason || 'roster-mismatch';
      throw e;
    }
  }
  // 【2026-11-28 战报归属闸门】同名单：数据端换角色抓别盟的战斗，会以「登录账号的盟」
  // 名义入库。声明了 captureUnionId → 硬比对；没声明 → 战报内盟名交叉验证。
  if (aid > 0 && Array.isArray(changes.battle_report_other) && changes.battle_report_other.length) {
    const bg = allianceScope.judgeBattle({
      type: 'battle_report_other',
      data: changes.battle_report_other,
      unionId: body.captureUnionId || body.capture_union_id || body.unionId,
      unionName: body.captureUnionName || body.capture_union_name || body.unionName || '',
    }, { __allianceId: aid });
    if (bg && bg.reject) {
      const e = new Error(bg.detail || '这批战报不属于当前同盟，已拒绝入库');
      e.status = 409;
      e.rejected = bg.reason || 'battle-union-mismatch';
      throw e;
    }
  }
  const updatedAt = clean(body.updatedAt || body.updated_at || now(), 32);
  let inserted = 0, merged = 0, skipped = 0, deleted = 0;
  let teamsFromBattle = 0;   // 由战报派生出来的队伍行（player_team）
  const details = {};

  // 事务外一次性发号：mergeUpsert 收到 seq 就不会再写主库 sync_clock，
  // 于是整个事务只碰同盟库一个连接，不会出现「跨库事务部分未提交」。
  const seqPool = [];
  for (const t of Object.keys(changes)) {
    for (let i = 0; i < changes[t].length; i++) seqPool.push(DB.nextSyncSeq());
  }
  let si = 0;
  const tx = q.transaction(() => {
    for (const t of Object.keys(changes)) {
      if (!DB.SYNC_TABLES.includes(t)) {
        const e = new Error('不允许同步的表: ' + t); e.status = 400; throw e;
      }
      const rows = changes[t];
      let a = 0, b = 0, c = 0;
      for (const raw of rows) {
        if (!raw || typeof raw !== 'object') { c++; skipped++; continue; }
        const seq = seqPool[si++];
        // 【2026-11-28 账号隔离】归属只认登录态：报文里的 owner_uid 一律覆盖掉，
        // 否则客户端可以伪造成别人的账号，把私有数据塞进别人眼里。
        const row = { ...raw };
        if (uploaderUid) row.owner_uid = uploaderUid; else delete row.owner_uid;
        let r;
        if (t === 'battle_report_other') {
          // 战报有自己的坐标反解 / battle_extra / 武将序列化口径，复用同一入口
          r = DB.insertBattleOther({
            ...row,
            sourceClient: clientId,
            updatedAt,
            __syncSeq: seq
          });
          r.action = r.replaced ? 'merge' : 'insert';
          // 【2026-11-26】队伍库由战报派生：数据端只上传战报，player_team 由服务端算。
          // 走 WS 通道时（server.js battleReportOther）本来就有这一步，同步通道漏了，
          // 表现就是「免费账号战报同步上来了，但队伍查询一条也查不到」。
          // player_team 在 USER_TABLES 里，免费账号会落到自己的个人库。
          try {
            teamsFromBattle += DB.upsertTeamsFromBattle(row, clientId);
          } catch (_) { /* 单封阵容解析失败不影响战报入库 */ }
        } else {
          r = DB.mergeUpsert(t, row, {
            sourceClient: clientId,
            updatedAt,
            incomingSeq: Number(body.clientSeqNum) || undefined,
            seq
          });
        }
        if (r.action === 'insert') { a++; inserted++; }
        else if (r.action === 'merge') { b++; merged++; }
        else { c++; skipped++; }
      }
      details[t] = { inserted: a, merged: b, skipped: c };
    }
  });
  tx();

  // 软删不走上面的业务表事务（syncSoftDelete 自己会写主库发号）
  for (const d of (body.deletions || [])) {
    try {
      const r = DB.syncSoftDelete(String(d.table || ''), d.row || d.key || {}, clientId);
      if (r.action === 'deleted') deleted++;
    } catch (_) { /* 单条失败不打断整批 */ }
  }

  const result = {
    ok: true,
    aid,
    clientId,
    clientSeq,
    serverSeq: DB.currentSyncSeq(),
    inserted, merged, skipped, deleted,
    teams: teamsFromBattle,
    personal: sc.personal,
    details
  };
  try {
    q.run(`INSERT INTO sync_receipts (client_id,client_seq,aid,result_json,created_at)
      VALUES (?,?,?,?,?) ON CONFLICT(client_id,client_seq) DO UPDATE SET result_json=excluded.result_json`,
      [clientId, clientSeq, aid, JSON.stringify(result), now()]);
  } catch (_) { /* 收据写失败不影响本批结果 */ }
  // 数据变了：摘要缓存立刻作废，客户端推完马上对账能看到「已齐」
  dropReconCache(sc, uploaderUid);
  res.json(result);
}));

/* ------------------ POST /migrate-personal（手动：个人库 → 同盟库） ------------------
 * 用户口径「个人库与同盟库互相同步」：无盟期间抓在个人库的数据，入盟后由这里
 * 合并进同盟库（去重合并不覆盖）。绑定同盟时也会自动跑一次（ensureAllianceBinding），
 * 这个接口给用户/网页「立即同步」手动补跑 —— 断点续迁，重跑幂等。 */
router.post('/migrate-personal', features.requireAuth, wrap((req, res) => {
  if (!guardEnabled(res)) return;
  const uid = Number(req.user && req.user.id) || 0;
  const sc = scopeOf(req.user);
  if (!sc.aid || sc.aid <= 0) {
    return res.json({ ok: true, migrated: false,
      hint: '当前账号没有同盟，个人数据已经在云端个人库里，无需迁移' });
  }
  const r = DB.migratePersonalToAlliance(uid, sc.aid);
  console.log(`[sync] 个人库迁移 uid=${uid} → aid=${sc.aid}: ` +
    `入库 ${r.inserted} 合并 ${r.merged} 跳过 ${r.skipped}`);
  res.json(Object.assign({ ok: true, migrated: true }, r));
}));

/* ------------------ POST /epoch-ack（客户端纪元清理确认） ------------------
 * 客户端完成本机数据清理（或启动时核对纪元号一致）后调这里登记账号级确认；
 * WS 与 /push 双通道都按这张表放行。幂等，epoch 不匹配当前纪元时拒收。 */
router.post('/epoch-ack', features.requireAuth, wrap((req, res) => {
  const r = DB.setEpochAck(req.user.id, (req.body || {}).epoch);
  if (!r.ok) return res.status(409).json(Object.assign({ error: '纪元号不匹配' }, r));
  console.log(`[sync] 数据纪元确认 uid=${req.user.id} epoch=${DB.DATA_EPOCH}`);
  res.json(Object.assign({ ok: true }, r));
}));

/* --------------------- POST /purge（站长压缩 tombstone） -------------------- */
router.post('/purge', features.requireAuth, features.requireSiteAdmin, wrap((req, res) => {
  const days = Math.max(1, Number((req.body || {}).days) || TOMBSTONE_DAYS);
  const sc = scopeOf(req.user);
  const aid = Number((req.body || {}).aid || sc.aid) || 0;
  const n = DB.purgeTombstones(days, aid || undefined);
  res.json({ ok: true, tables: n, days, aid });
}));

module.exports = { router, init, syncEnabled, TOMBSTONE_DAYS, buildManifest, scanKeys, fnv1a, digestOf, RECON_BUCKETS };
