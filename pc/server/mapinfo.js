// -*- coding: utf-8 -*-
/**
 * 地图归属 / 郡内势力（cmd 261 · 262 · 725）
 * ==========================================
 *
 * 来源：数据端（capture-client/game_mapper.py）
 *   cmd 261 / 262 -> { type:'mapCell', data:[{wid,x,y,allyNo,allyName,ownerId,ownerName,cellStatus}] }
 *   cmd 725       -> { type:'regionForce', data:[{regionId,stateId,allyNo,allyName,forces:[]}] }
 *   cmd 135       -> { type:'cityInfo', data:[{wid,x,y,name,kind,stateId,level,ownerId,ownerName,allyNo}] }
 *   cmd 4155      -> { type:'fort',     data:[{wid,x,y,name,ownerId,ownerName,hp,hpMax,kind}] }
 *
 * 现场实测口径（2026-11-22 05:03 实抓，见 .workbuddy/memory/2026-11-22.md）：
 *   261/262 是同一张地图的**属性分层**，键 wid = x*10000+y：
 *     层0 = 该格属于哪个同盟；层3 = 还带占领者（角色ID + 名）；层2 = 地块状态码。
 *   725 = 按郡推送的势力分布：[郡ID(0=全量), 同盟块…, [], {}]，
 *     同盟块每 6 个元素一组，第 5 个是该盟在各郡的「势力/玩家名清单」。
 *
 * ⚠️ 只推「有归属或刚变过的格」，不是整张 1500×1500 地图 —— 查不到一律当未知，
 * 不能反过来当「中立」用，否则会把没推过的敌方领地误标成中立。
 *
 * 存储：主库 + alliance_id 列（同 alert_rules 口径），不放进同盟分库，
 * 避免 sql.js 分库路由带来的读写不一致。
 */

const express = require('express');
const db = require('./db');
const march = require('./march');
const landPush = require('./land_push');
const unionName = require('./union_name');
const { requireAuth } = require('./features');

const router = express.Router();
const q = db.q;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS map_cell (
    alliance_id INTEGER NOT NULL,
    wid INTEGER NOT NULL,
    x INTEGER,
    y INTEGER,
    ally_no INTEGER,
    ally_name TEXT,
    owner_id INTEGER,
    owner_name TEXT,
    cell_status INTEGER,
    updated_at TEXT,
    PRIMARY KEY (alliance_id, wid)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_map_cell_ally ON map_cell (alliance_id, x, y)`,
  // 城池/关隘/要塞/码头的名字与归属（cmd 135）。source='city'。
  // 单独一张表不并进 map_cell：map_cell 是「地格属于哪个盟」（1500×1500 逐格），
  // 这里是「城里叫什么、几级、谁占着」（82 条），粒度、更新节奏都不一样。
  `CREATE TABLE IF NOT EXISTS map_place (
    alliance_id INTEGER NOT NULL,
    wid INTEGER NOT NULL,
    source TEXT NOT NULL,
    x INTEGER,
    y INTEGER,
    name TEXT,
    kind INTEGER,
    state_id INTEGER,
    level INTEGER,
    -- 持有人。source='city' 时是**太守**（用户 2026-11-22 纠正：成都 Lv.8 的
    -- 「龙渊丨归」是成都太守，不是占格子的玩家）；source='fort' 时是要塞主人。
    holder_id INTEGER,
    holder_name TEXT,
    ally_no INTEGER,
    hp INTEGER,
    hp_max INTEGER,
    updated_at TEXT,
    PRIMARY KEY (alliance_id, wid, source)
  )`,
  `CREATE INDEX IF NOT EXISTS ix_map_place_name ON map_place (alliance_id, name)`,
  `CREATE TABLE IF NOT EXISTS region_force (
    alliance_id INTEGER NOT NULL,
    region_id INTEGER NOT NULL,
    state_id INTEGER,
    ally_no INTEGER,
    ally_name TEXT,
    forces TEXT,
    updated_at TEXT,
    PRIMARY KEY (alliance_id, region_id, ally_no)
  )`
];

function now() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function init() {
  for (const ddl of TABLES) {
    try { q.run(ddl); } catch (e) { console.warn('[mapinfo] 建表失败:', e.message); }
  }
}

// 数据端不一定带准确的 x/y（老版本只给 wid），统一在这里补齐
function normCell(c) {
  const wid = Number(c && c.wid);
  if (!isFinite(wid) || wid <= 0) return null;
  return {
    wid,
    x: Number.isFinite(Number(c.x)) ? Number(c.x) : Math.floor(wid / 10000),
    y: Number.isFinite(Number(c.y)) ? Number(c.y) : (wid % 10000),
    allyNo: c.allyNo == null || c.allyNo === '' ? null : Number(c.allyNo),
    allyName: c.allyName ? String(c.allyName) : null,
    ownerId: c.ownerId == null || c.ownerId === '' ? null : Number(c.ownerId),
    ownerName: c.ownerName ? String(c.ownerName) : null,
    cellStatus: c.cellStatus == null || c.cellStatus === '' ? null : Number(c.cellStatus)
  };
}

/**
 * 写入地图格子。同一个 wid 会被不同「层」的消息分别带一半字段，
 * 所以按字段合并：新值为空就保留旧值，不能用整行 REPLACE 覆盖。
 */
function upsertCells(aid, list) {
  if (!aid) return 0;
  const ts = now();
  const rows = (list || []).map(normCell).filter(Boolean);
  if (!rows.length) return 0;
  let n = 0;
  const tx = q.transaction(() => {
    for (const c of rows) {
      const old = q.get('SELECT ally_no, ally_name, owner_id, owner_name, cell_status FROM map_cell WHERE alliance_id=? AND wid=?', [aid, c.wid]);
      const pick = (nv, ov) => (nv == null ? (ov == null ? null : ov) : nv);
      const merged = {
        allyNo: pick(c.allyNo, old && old.ally_no),
        allyName: pick(c.allyName, old && old.ally_name),
        ownerId: pick(c.ownerId, old && old.owner_id),
        ownerName: pick(c.ownerName, old && old.owner_name),
        cellStatus: pick(c.cellStatus, old && old.cell_status)
      };
      if (old) {
        q.run('UPDATE map_cell SET ally_no=?, ally_name=?, owner_id=?, owner_name=?, cell_status=?, updated_at=? WHERE alliance_id=? AND wid=?',
          [merged.allyNo, merged.allyName, merged.ownerId, merged.ownerName, merged.cellStatus, ts, aid, c.wid]);
      } else {
        q.run('INSERT INTO map_cell (alliance_id, wid, x, y, ally_no, ally_name, owner_id, owner_name, cell_status, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          [aid, c.wid, c.x, c.y, merged.allyNo, merged.allyName, merged.ownerId, merged.ownerName, merged.cellStatus, ts]);
      }
      n++;
    }
  });
  tx();
  return n;
}

/**
 * 写入城池归属（cmd 135）与自家要塞（cmd 4155）。
 * source: 'city' = 135 的城/关隘/要塞/码头；'fort' = 4155 自己的要塞营垒。
 * 同一 wid 两边都可能有（要塞常建在城池格上），用 (wid, source) 做主键分开存，
 * 前端取名时优先 city —— 城池名比「武都要塞3」权威。
 */
function upsertPlaces(aid, list, source) {
  if (!aid) return 0;
  const ts = now();
  const rows = (list || []).map(p => {
    const wid = Number(p && p.wid);
    if (!isFinite(wid) || wid <= 0) return null;
    return {
      wid,
      x: Number.isFinite(Number(p.x)) ? Number(p.x) : Math.floor(wid / 10000),
      y: Number.isFinite(Number(p.y)) ? Number(p.y) : (wid % 10000),
      name: p.name ? String(p.name) : null,
      kind: p.kind == null ? null : Number(p.kind),
      stateId: p.stateId == null ? null : Number(p.stateId),
      level: p.level == null ? null : Number(p.level),
      // 数据端对城池给 governor*，对要塞给 owner*，这里统一成 holder
      holderId: (p.governorId != null ? p.governorId : p.ownerId) == null ? null
        : Number(p.governorId != null ? p.governorId : p.ownerId),
      holderName: p.governorName ? String(p.governorName)
        : (p.ownerName ? String(p.ownerName) : null),
      allyNo: p.allyNo == null || p.allyNo === '' ? null : Number(p.allyNo),
      hp: p.hp == null ? null : Number(p.hp),
      hpMax: p.hpMax == null ? null : Number(p.hpMax)
    };
  }).filter(Boolean);
  if (!rows.length) return 0;
  // 全是 null 的名字不写：135 里没推到的字段是空串，别拿空值把已有的好名字覆盖掉
  const tx = q.transaction(() => {
    for (const p of rows) {
      q.run(`INSERT INTO map_place (alliance_id, wid, source, x, y, name, kind, state_id, level,
               holder_id, holder_name, ally_no, hp, hp_max, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(alliance_id, wid, source) DO UPDATE SET
               x=excluded.x, y=excluded.y,
               name=COALESCE(excluded.name, map_place.name),
               kind=COALESCE(excluded.kind, map_place.kind),
               state_id=COALESCE(excluded.state_id, map_place.state_id),
               level=COALESCE(excluded.level, map_place.level),
               holder_id=COALESCE(excluded.holder_id, map_place.holder_id),
               holder_name=COALESCE(excluded.holder_name, map_place.holder_name),
               ally_no=COALESCE(excluded.ally_no, map_place.ally_no),
               hp=COALESCE(excluded.hp, map_place.hp),
               hp_max=COALESCE(excluded.hp_max, map_place.hp_max),
               updated_at=excluded.updated_at`,
        [aid, p.wid, source, p.x, p.y, p.name, p.kind, p.stateId, p.level,
          p.holderId, p.holderName, p.allyNo, p.hp, p.hpMax, ts]);
    }
  });
  tx();
  return rows.length;
}

function upsertRegions(aid, list) {
  if (!aid) return 0;
  const ts = now();
  const rows = (list || []).filter(r => r && isFinite(Number(r.regionId)) && Number(r.regionId) > 0);
  if (!rows.length) return 0;
  const tx = q.transaction(() => {
    for (const r of rows) {
      q.run(`INSERT OR REPLACE INTO region_force (alliance_id, region_id, state_id, ally_no, ally_name, forces, updated_at)
             VALUES (?,?,?,?,?,?,?)`,
        [aid, Number(r.regionId), r.stateId == null ? null : Number(r.stateId),
          r.allyNo == null ? null : Number(r.allyNo), r.allyName ? String(r.allyName) : null,
          Array.isArray(r.forces) ? r.forces.join(',') : String(r.forces || ''), ts]);
    }
  });
  tx();
  return rows.length;
}

// ---- WebSocket 入口（server.js 的消息分发里调用） ----
function handleWsMapCell(msg, clientId, ws) {
  const aid = Number((ws && ws.__allianceId) || 0);
  const n = upsertCells(aid, (msg && msg.data) || []);
  return { kind: 'mapCell', rows: n };
}

function handleWsRegionForce(msg, clientId, ws) {
  const aid = Number((ws && ws.__allianceId) || 0);
  const n = upsertRegions(aid, (msg && msg.data) || []);
  return { kind: 'regionForce', rows: n };
}

function handleWsCityInfo(msg, clientId, ws) {
  const aid = Number((ws && ws.__allianceId) || 0);
  const n = upsertPlaces(aid, (msg && msg.data) || [], 'city');
  return { kind: 'cityInfo', rows: n };
}

function handleWsFort(msg, clientId, ws) {
  const aid = Number((ws && ws.__allianceId) || 0);
  const n = upsertPlaces(aid, (msg && msg.data) || [], 'fort');
  return { kind: 'fort', rows: n };
}

// ---- 读接口 ----
function aidOf(req) {
  return Number(req.user && req.user.alliance_id) || 0;
}

/** 我方盟名：用于前端把格子分成「我 / 敌 / 未知」 */
function ourUnion(aid) {
  try { return db.allianceUnionName(aid) || ''; } catch (e) { return ''; }
}

router.get('/map/cells', requireAuth, (req, res) => {
  try {
    const aid = aidOf(req);
    if (!aid) return res.status(400).json({ ok: false, error: '当前账号未归属同盟' });
    const limit = Math.min(Number(req.query.limit) || 5000, 20000);
    const rows = q.all(`SELECT wid, x, y, ally_no, ally_name, owner_id, owner_name, cell_status, updated_at
                        FROM map_cell WHERE alliance_id=? ORDER BY wid LIMIT ?`, [aid, limit]);
    const union = ourUnion(aid);
    const items = rows.map(r => ({
      wid: r.wid, x: r.x, y: r.y,
      allyNo: r.ally_no, allyName: r.ally_name,
      ownerId: r.owner_id, ownerName: r.owner_name,
      cellStatus: r.cell_status, updatedAt: r.updated_at,
      // ours=我方 / enemy=他盟 / none=该格无同盟归属（中立地）
      side: r.ally_name ? (union && unionName.same(r.ally_name, union) ? 'ours' : 'enemy') : 'none'
    }));
    res.json({ ok: true, count: items.length, ourUnion: union, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/**
 * 某一格的「人」：实时队伍 + 归属 + 城名/太守。
 *
 * 沙盘点格、安卓端「点地块弹队伍」都走这一个接口 —— 队伍取自 5028 内存态
 * （march.teamsAt），归属取 map_cell / map_place（战报与地图帧合并后的结果）。
 */
router.get('/map/teams', requireAuth, (req, res) => {
  try {
    const x = Number(req.query.x), y = Number(req.query.y);
    if (!isFinite(x) || !isFinite(y) || x < 0 || y < 0) {
      return res.status(400).json({ ok: false, error: '缺少合法的 x / y' });
    }
    const aid = aidOf(req);
    const wid = x * 10000 + y;
    let cell = null;
    let place = null;
    if (aid) {
      try {
        const c = q.get(`SELECT wid, x, y, ally_no, ally_name, owner_id, owner_name,
                                cell_status, source, updated_at
                         FROM map_cell WHERE alliance_id=? AND wid=?`, [aid, wid]);
        if (c) {
          const union = ourUnion(aid);
          cell = {
            wid: c.wid, x: c.x, y: c.y,
            allyNo: c.ally_no, allyName: c.ally_name,
            ownerId: c.owner_id, ownerName: c.owner_name,
            cellStatus: c.cell_status, source: c.source, updatedAt: c.updated_at,
            side: c.ally_name ? (union && unionName.same(c.ally_name, union) ? 'ours' : 'enemy') : 'none'
          };
        }
      } catch (e) { /* 表还没建 */ }
      try {
        const p = q.get(`SELECT source, name, kind, state_id, level, holder_id, holder_name,
                                ally_no, hp, hp_max, updated_at
                         FROM map_place WHERE alliance_id=? AND wid=?
                         ORDER BY CASE source WHEN 'city' THEN 0 ELSE 1 END LIMIT 1`, [aid, wid]);
        if (p) {
          place = {
            source: p.source, name: p.name, kind: p.kind, stateId: p.state_id,
            level: p.level, allyNo: p.ally_no, hp: p.hp, hpMax: p.hp_max,
            updatedAt: p.updated_at,
            // city 的持有人是太守，fort 的持有人是要塞主人（口径统一在 holder*）
            governorId: p.source === 'city' ? p.holder_id : null,
            governorName: p.source === 'city' ? p.holder_name : null,
            ownerName: p.source === 'fort' ? p.holder_name : null
          };
        }
      } catch (e) { /* 表还没建 */ }
    }
    // 【2026-11-27】统一口径：沙盘点地以前走 march.teamsAt（只认 to/from/anchor，
    // 不认驻守/停留/撤离，也不按据点认人），和悬浮窗的 land/teams 是两套结果 ——
    // 同一格在网页端和安卓端能看到不同的队伍。这里直接复用 land_push.matchAt。
    // 点到的格若是自家要塞/城池（map_place 有记录），把它带名字的据点一起传下去，
    // 要塞占多格、队伍只记中心，靠名字才找得到驻守队。
    const near = req.query.near === '1';
    const m = landPush.matchAt(x, y, {
      // 🔴【2026-12-02】带上查看者归属：不传 scope 时 matchAt 里的 sideOf 判不出敌我，
      // 每条队伍 side 都是空串 —— 网页点地面板因此一直没有「我方/敌方」标记
      // （本接口要显示我方驻守，只标记不剔除）。
      scope: march.scopeOfUser(req.user),
      includeRetreat: req.query.retreat === '1',
      near,
      limit: 12,
      pointName: (place && place.name) || '',
    });
    const teams = m.teams || [];
    res.json({ ok: true, x, y, wid, cell, place, count: teams.length, teams, near: m.near === true });  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/map/summary', requireAuth, (req, res) => {
  try {
    const aid = aidOf(req);
    if (!aid) return res.status(400).json({ ok: false, error: '当前账号未归属同盟' });
    const union = ourUnion(aid);
    const rows = q.all(`SELECT ally_no, ally_name, COUNT(*) AS n FROM map_cell
                        WHERE alliance_id=? GROUP BY ally_no, ally_name ORDER BY n DESC`, [aid]);
    const items = rows.map(r => ({
      allyNo: r.ally_no,
      allyName: r.ally_name,
      cells: r.n,
      side: r.ally_name ? (union && unionName.same(r.ally_name, union) ? 'ours' : 'enemy') : 'none'
    }));
    const total = items.reduce((s, x) => s + x.cells, 0);
    res.json({ ok: true, ourUnion: union, total, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/** 城池/关隘/要塞的名字与占领者（cmd 135 + 4155）。前端拿它给坐标配名字。 */
router.get('/map/places', requireAuth, (req, res) => {
  try {
    const aid = aidOf(req);
    if (!aid) return res.status(400).json({ ok: false, error: '当前账号未归属同盟' });
    const union = ourUnion(aid);
    let rows = q.all(`SELECT wid, source, x, y, name, kind, state_id, level,
                             holder_id, holder_name, ally_no, hp, hp_max, updated_at
                      FROM map_place WHERE alliance_id=? ORDER BY wid, source`, [aid]);
    const onlyOwned = req.query.owned === '1';
    if (onlyOwned) rows = rows.filter(r => r.holder_name);
    // 城池行里只有同盟**编号**，没有名字。编号 -> 名字的映射从 map_cell 里借：
    // 261/262 的格子上两个字段都有，取每个编号第一个非空名字即可。
    const noToName = {};
    try {
      const pairs = q.all(`SELECT ally_no, ally_name FROM map_cell
                           WHERE alliance_id=? AND ally_no IS NOT NULL AND ally_name IS NOT NULL
                           GROUP BY ally_no`, [aid]);
      for (const p of pairs) noToName[Number(p.ally_no)] = p.ally_name;
    } catch (e) { /* 没有 map_cell 也不影响城池列表 */ }
    const items = rows.map(r => {
      const isCity = r.source === 'city';
      const base = {
        wid: r.wid, source: r.source, x: r.x, y: r.y,
        name: r.name,
        // 2=州府 3=郡城 4=关隘/要塞/码头（source='fort' 时是自家要塞，kind 无意义）
        kind: r.kind, stateId: r.state_id, level: r.level,
        allyNo: r.ally_no,
        allyName: r.ally_no != null ? (noToName[Number(r.ally_no)] || null) : null,
        hp: r.hp, hpMax: r.hp_max,
        // 城池归属只看同盟编号，跟有没有太守无关 ——
        // 135 只推「有归属或刚变过」的城，没推太守不代表城没主。
        // ours=我方 / enemy=他盟 / unknown=有编号但 map_cell 里没有该编号的名字
        side: !isCity ? 'ours'
          : (r.ally_no == null ? 'unknown'
            : (noToName[Number(r.ally_no)]
              ? (union && unionName.same(noToName[Number(r.ally_no)], union) ? 'ours' : 'enemy')
              : 'unknown'))
      };
      // 城池给 governor*（太守），要塞给 owner*（要塞主人）—— 同一个物理列，语义不同
      if (isCity) {
        base.governorId = r.holder_id;
        base.governorName = r.holder_name;
      } else {
        base.ownerId = r.holder_id;
        base.ownerName = r.holder_name;
      }
      return base;
    });
    res.json({ ok: true, count: items.length, ourUnion: union, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.get('/map/regions', requireAuth, (req, res) => {
  try {
    const aid = aidOf(req);
    if (!aid) return res.status(400).json({ ok: false, error: '当前账号未归属同盟' });
    let rows = q.all(`SELECT region_id, state_id, ally_no, ally_name, forces, updated_at
                      FROM region_force WHERE alliance_id=? ORDER BY region_id, ally_no`, [aid]);
    const region = req.query.regionId ? Number(req.query.regionId) : 0;
    if (region) rows = rows.filter(r => Number(r.region_id) === region);
    const items = rows.map(r => ({
      regionId: r.region_id,
      stateId: r.state_id,
      allyNo: r.ally_no,
      allyName: r.ally_name,
      forces: r.forces ? String(r.forces).split(',').filter(Boolean) : [],
      updatedAt: r.updated_at
    }));
    res.json({ ok: true, count: items.length, items });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = { router, init, handleWsMapCell, handleWsRegionForce, handleWsCityInfo, handleWsFort, upsertCells, upsertRegions, upsertPlaces };
