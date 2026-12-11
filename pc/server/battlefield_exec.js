/* ============================== 战场执行（Battlefield Exec） ==============================
 *
 * 目标：把「一段时间内的全部战报」还原成可播放的战场态势。
 *
 * 战场判定（用户口径）：
 *   同一天内，若一组战报中任意两封的最远距离不超过 50 格，且这一组数量 > 50 封，
 *   则这一组构成一个「战场」。范围不固定，随战线移动。
 *   实现：以 50 格为半径做切比雪夫距离的连通分量（单链聚类），
 *         逐日聚类后按质心跨天关联，得到持续存在的战场 ID（pid）。
 *
 * 指标口径：
 *   我方损失 / 敌方损失 = Σ(兵力 - 剩余兵力)，按该同盟在战报中的实际站位（攻/守）判定，
 *   与 /api/platform/alliance-compare 同一把尺子（DB.reportExchange）。
 *   翻地 = 我方为攻击方且获胜且非攻城；被翻 = 我方为防守方且失败且非攻城。
 *
 * 接口（挂在 /api/battlefield，全部要求登录）：
 *   GET  /exec/alliances                      可选同盟列表
 *   GET  /exec/overview?from=&to=&aids=&shares=&minReports=
 *   POST /exec/overview                        同上，body 传参（aids 多时更好）
 *   POST /share                                生成分享（快照）
 *   GET  /share/:token                         查看分享内容
 *   POST /share/:token/accept                  接受分享（并入自己的战场视图）
 *   GET  /shares                               我发出的 + 我接受的
 *   POST /share/:token/revoke                   撤销
 *
 * 性能约束：sql.js 是同步的，单次查询会占住事件循环。
 *   - 结果按 (from,to,aids,shares,minReports) 缓存 120 秒（最多 8 条）
 *   - 时间范围硬上限 60 天；只取有坐标的战报
 *   - 首次访问给 time_str 建索引（每个同盟库一次，落盘持久）
 */
const express = require('express');
const crypto = require('crypto');
const DB = require('./db');
const bec = require('./battle_extra_codec');
const jobs = require('./job_slices');
const F = require('./features');

const router = express.Router();
const q = DB.q;

const MAX_DAYS = 60;
const DEFAULT_MIN_REPORTS = 50;   // 「大于 50 封」→ 判定时用 > minReports
const CLUSTER_GRID = 50;          // 50 格范围（切比雪夫）
const MATCH_DIST = 80;            // 跨天战场关联半径
const CACHE_TTL = 120 * 1000;
const CACHE_MAX = 8;

/* ------------------------------ 工具 ------------------------------ */

function pad2(n) { return (n < 10 ? '0' : '') + n; }

/** 'YYYY-MM-DDTHH:00' / 'YYYY-MM-DD HH:mm' / 'YYYY-MM-DD' → 'YYYY-MM-DD HH:00:00' */
function normHour(v, isEnd) {
  const s = String(v || '').trim().replace('T', ' ');
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ ](\d{1,2}))?/);
  if (!m) return '';
  const hh = m[4] == null ? (isEnd ? 23 : 0) : Math.min(23, Math.max(0, Number(m[4])));
  const mm = m[4] == null ? (isEnd ? 59 : 0) : 59;
  return m[1] + '-' + m[2] + '-' + m[3] + ' ' + pad2(hh) + ':' + pad2(mm || 0) + ':00';
}

function hourKey(ts) { return String(ts || '').slice(0, 13) + ':00'; }
function dayKey(ts) { return String(ts || '').slice(0, 10); }

function dist(a, b) { return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])); }

/** 从 battle_extra 里补坐标：wid = x * 10000 + y */
function coordsOf(r) {
  let x = Number(r.x_coord) || 0;
  let y = Number(r.y_coord) || 0;
  if (x > 0 && y > 0) return [x, y];
  const extra = r.battle_extra;
  if (extra) {
    // 【2026-12-01】battle_extra 已代号化成 "H[wid,...]"（见 battle_extra_codec.js），
    // 原来用 /"wid":\d+/ 正则在代号格式里再也匹配不到，统一走 decode（兼容老 JSON）。
    const ex = bec.decode(extra);
    const wid = Number(ex && ex.wid);
    if (wid > 10000) return [Math.floor(wid / 10000), wid % 10000];
  }
  return null;
}

/* ------------------------------ 索引 ------------------------------ */
// 只在进程内首次分析某同盟时建一次；CREATE INDEX IF NOT EXISTS 幂等。
const _indexed = new Set();
function ensureIndex(aid) {
  if (_indexed.has(aid)) return;
  _indexed.add(aid);
  // 索引名与 db.js 同盟库建库时保持一致：建库就建好了，这里正常情况下是纯 no-op，
  // 只有历史上没建过索引的老库才会在第一次取数时补一次（一次性 ~500ms）。
  try { DB.runA(aid, 'CREATE INDEX IF NOT EXISTS ix_bro_ts ON battle_report_other(time_str, id)'); } catch (e) {}
  try { DB.runA(aid, 'CREATE INDEX IF NOT EXISTS ix_bro_xy ON battle_report_other(x_coord,y_coord)'); } catch (e) {}
}

/* ------------------------------ 取数 ------------------------------ */

// 本盟成员名单（战报里只有玩家名，没有「我方」标记时用它兜底判定）
const _memberCache = new Map();
function memberSetOf(aid) {
  if (_memberCache.has(aid)) return _memberCache.get(aid);
  const names = new Set();
  try {
    const rows = DB.allA(aid,
      `SELECT name FROM team_user
        WHERE snap_date = (SELECT MAX(snap_date) FROM team_user) AND IFNULL(name,'') <> ''`) || [];
    for (const r of rows) names.add(String(r.name).trim());
  } catch (e) {}
  try {
    const rows = DB.allA(aid, 'SELECT game_name, name FROM alliance_members') || [];
    for (const r of rows) {
      const n = String(r.game_name || r.name || '').trim();
      if (n) names.add(n);
    }
  } catch (e) {}
  _memberCache.set(aid, names);
  return names;
}

/* 单日战报查询语句。
   ⚠️ WHERE 里绝对不能写 IFNULL(time_str,'')：sql.js 里那样写用不上 ix_bro_time，
   18 天花 1128ms 全表扫；改成裸列比较后 517ms，且能按天切片（每片 30~50ms）。 */
const LOAD_SQL = `SELECT id, x_coord, y_coord, time_str, battle_id,
        attack_name, defend_name, attack_union_name, defend_union_name,
        result, attack_hp, attack_now, defend_hp, defend_now,
        is_city,
        CASE WHEN IFNULL(x_coord,0) > 0 AND IFNULL(y_coord,0) > 0 THEN NULL ELSE battle_extra END AS battle_extra
   FROM battle_report_other
  WHERE time_str <= ? AND (time_str > ? OR (time_str = ? AND id > ?))
  ORDER BY time_str ASC, id ASC LIMIT ?`;
/* 单片行数：一天可能有五千多封战报（历史归档集中在一天导入），
   光按天切还是会有 500ms 的整段占用，所以天内再按 (time_str,id) 游标切片。 */
const LOAD_SLICE = Math.max(100, Math.min(3000, Number(process.env.CRM_BFX_SLICE) || 800));

/**
 * 按天切片读战报：每片一次查询 + 一次映射，片间让出事件循环。
 * 长范围（60 天）最坏也是 60 个小片，单次同步占用从 1.2s 降到 30~50ms。
 */
async function loadReports(aid, from, to) {
  ensureIndex(aid);
  const union = (DB.allianceUnionName(aid) || '').trim();
  const members = memberSetOf(aid);
  const out = [];
  const firstDay = String(from || '').slice(0, 10);
  const lastDay = String(to || '').slice(0, 10);
  let day = firstDay;
  let guard = 0;
  while (day && day <= lastDay && guard++ < 400) {
    // 片起点：第一天用传进来的精确时刻，其余用「当天零点日期串」，顺带兜住只有日期的老数据
    const startTs = day === firstDay ? from : day;
    const dayEnd = day + ' 23:59:59';
    const endTs = dayEnd < to ? dayEnd : to;
    let curTs = startTs, curId = 0;
    for (let slice = 0; slice < 20000; slice++) {
    jobs.mark('battlefield:load aid=' + aid + ' ' + day);
    const rows = DB.allA(aid, LOAD_SQL, endTs, curTs, curTs, curId, LOAD_SLICE) || [];
    for (const r of rows) {
      const c = coordsOf(r);
      if (!c) continue;
      let side = union ? DB.ourSideOf(r, union) : null;
      if (!side && members.size) {
        // 同盟名对不上（历史归档 / 数据端没拿到主公簿）时，按成员名判定
        if (members.has(String(r.attack_name || '').trim())) side = 'attack';
        else if (members.has(String(r.defend_name || '').trim())) side = 'defend';
      }
      if (!side) continue;           // 与本盟无关的战报直接丢，避免把别人的战斗算进来
      const ourLost = DB.sideLossOf(r, side);
      const enemyLost = DB.sideLossOf(r, side === 'attack' ? 'defend' : 'attack');
      out.push({
        aid, union, r, x: c[0], y: c[1],
        side,
        ourLost,
        enemyLost,
        outcome: DB.outcomeOf(Number(r.result), side),
        ts: String(r.time_str || '')
      });
    }
    if (rows.length) { curTs = String(rows[rows.length - 1].time_str || curTs); curId = Number(rows[rows.length - 1].id) || curId; }
    if (rows.length < LOAD_SLICE) break;      // 当天取完
    await jobs.yieldLoop();                    // 天内还有下一片，先让出
    }
    if (endTs >= to) break;
    day = nextDayStr(day);
    await jobs.yieldLoop();
  }
  return out;
}

/** 'YYYY-MM-DD' → 后一天；只做纯字符串/日期运算，避免时区陷阱 */
function nextDayStr(day) {
  const d = new Date(day + 'T00:00:00Z');
  if (isNaN(d.getTime())) return '';
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/* ------------------------------ 聚类 ------------------------------ */

/**
 * 单日战场识别（严格口径）：
 *   一个 50×50 的窗口内战报数 > minReports，才算一个战场。
 *   「两两最远距离 ≤ 50 格」等价于「所有点落在同一个 50×50 的方框里」，
 *   因此不能用单链聚类（A-B 50 格、B-C 50 格会把 A、C 拉成 100 格的一团）。
 *
 * 实现：把当天的点栅格化到 5 格分辨率，用二维前缀和让「任意 50×50 窗口内的点数」
 *       变成 O(1)；窗口以 5 格为步长滑过整张图取最大值，超过阈值就吃下这块区域，
 *       剩下的点继续找下一个战场。5 格步长相对 50 格窗口是 10% 的量化误差，
 *       换来的是 60 天范围也能在百毫秒级算完。
 */
function windowsOfDay(pts, eps, minCount) {
  if (!pts.length || pts.length <= minCount) return [];
  const Q = 5;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const dimX = Math.floor((maxX - minX) / Q) + 1;
  const dimY = Math.floor((maxY - minY) / Q) + 1;
  if (dimX * dimY > 900000) return [];        // 异常散点（整张图铺开）不判定为战场
  const raster = new Int32Array(dimX * dimY);
  for (const p of pts) {
    const cx = Math.floor((p.x - minX) / Q), cy = Math.floor((p.y - minY) / Q);
    raster[cy * dimX + cx]++;
  }
  const W = dimX + 1;
  const pre = new Int32Array(W * (dimY + 1));
  for (let y = 0; y < dimY; y++) {
    for (let x = 0; x < dimX; x++) {
      pre[(y + 1) * W + x + 1] = raster[y * dimX + x]
        + pre[y * W + x + 1] + pre[(y + 1) * W + x] - pre[y * W + x];
    }
  }
  const rect = (x0, y0, x1, y1) => pre[y1 * W + x1] - pre[y0 * W + x1] - pre[y1 * W + x0] + pre[y0 * W + x0];
  const span = Math.max(1, Math.round(eps / Q));   // 50 格 = 10 个栅格

  let alive = pts.slice();
  const out = [];
  let guard = 0;
  while (alive.length > minCount && guard++ < 60) {
    let best = null;
    for (let oy = 0; oy < dimY; oy++) {
      const y1 = Math.min(dimY, oy + span);
      if (y1 - oy <= 0) continue;
      for (let ox = 0; ox < dimX; ox++) {
        const x1 = Math.min(dimX, ox + span);
        if (x1 - ox <= 0) continue;
        const c = rect(ox, oy, x1, y1);
        if (c > (best ? best.c : minCount)) best = { ox, oy, x1, y1, c };
      }
    }
    if (!best) break;
    const bx0 = minX + best.ox * Q, bx1 = minX + (best.x1 - 1) * Q + (Q - 1);
    const by0 = minY + best.oy * Q, by1 = minY + (best.y1 - 1) * Q + (Q - 1);
    const members = [];
    const rest = [];
    for (const p of alive) {
      if (p.x >= bx0 && p.x <= bx1 && p.y >= by0 && p.y <= by1) members.push(p);
      else rest.push(p);
    }
    if (members.length <= minCount) break;
    let x0 = Infinity, x1v = -Infinity, y0 = Infinity, y1v = -Infinity, sx = 0, sy = 0;
    for (const p of members) {
      if (p.x < x0) x0 = p.x;
      if (p.x > x1v) x1v = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1v) y1v = p.y;
      sx += p.x; sy += p.y;
    }
    out.push({
      members, x0, x1: x1v, y0, y1: y1v,
      cx: Math.round(sx / members.length), cy: Math.round(sy / members.length)
    });
    alive = rest;
  }
  return out;
}

/** 把逐日聚类串成持续战场：质心 80 格内视为同一个战场 */
async function buildBattlefields(byDay, minReports) {
  const list = [];           // {pid, name, firstDay, lastDay, cx, cy, days:[...], reports, ourLost, enemyLost, unions:Set}
  const dayKeys = Array.from(byDay.keys()).sort();
  let pid = 0;
  for (const day of dayKeys) {
    const rows = byDay.get(day);
    jobs.mark('battlefield:cluster day=' + day);
    const raw = windowsOfDay(rows, CLUSTER_GRID, minReports);
    for (const c of raw) {
      let best = null, bestD = Infinity;
      for (const bf of list) {
        // 只和「最近两天内还活跃」的战场关联，避免整张地图串成一个
        if (dayIndexGap(bf.lastDay, day) > 2) continue;
        const d = dist([botCx(bf), botCy(bf)], [c.cx, c.cy]);
        if (d <= MATCH_DIST && d < bestD) { bestD = d; best = bf; }
      }
      if (!best) {
        pid += 1;
        best = {
          pid, firstDay: day, lastDay: day, cx: c.cx, cy: c.cy,
          days: [], reports: 0, ourLost: 0, enemyLost: 0, unions: new Set(),
          x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1
        };
        list.push(best);
      }
      best.lastDay = day;
      best.cx = c.cx; best.cy = c.cy;
      best.x0 = Math.min(best.x0, c.x0); best.x1 = Math.max(best.x1, c.x1);
      best.y0 = Math.min(best.y0, c.y0); best.y1 = Math.max(best.y1, c.y1);
      let lost = 0, elost = 0;
      const members = [];
      for (const p of c.members) {
        lost += p.ourLost; elost += p.enemyLost;
        if (p.union) best.unions.add(p.union);
        members.push(p._idx);
      }
      best.reports += c.members.length;
      best.ourLost += lost; best.enemyLost += elost;
      best.days.push({
        day, reports: c.members.length, cx: c.cx, cy: c.cy,
        x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1,
        ourLost: Math.round(lost), enemyLost: Math.round(elost),
        members
      });
    }
    await jobs.yieldLoop();
  }
  return list;
}
function botCx(bf) { return bf.cx; }
function botCy(bf) { return bf.cy; }
function dayIndexGap(a, b) {
  const ta = Date.parse(a + 'T00:00:00Z'), tb = Date.parse(b + 'T00:00:00Z');
  if (!isFinite(ta) || !isFinite(tb)) return 99;
  return Math.abs(tb - ta) / 86400000;
}

/* ------------------------------ 主分析 ------------------------------ */

const cache = new Map();
function cacheGet(k) {
  const hit = cache.get(k);
  if (!hit) return null;
  if (Date.now() - hit.t > CACHE_TTL) { cache.delete(k); return null; }
  return hit.data;
}
function cacheSet(k, data) {
  cache.set(k, { t: Date.now(), data });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

async function analyze(opts) {
  const from = normHour(opts.from, false);
  const to = normHour(opts.to, true);
  if (!from || !to) throw Object.assign(new Error('时间格式不正确'), { code: 400 });
  if (to < from) throw Object.assign(new Error('结束时间早于开始时间'), { code: 400 });
  const days = Math.max(1, Math.round((Date.parse(to.replace(' ', 'T') + 'Z') - Date.parse(from.replace(' ', 'T') + 'Z')) / 86400000 * 10) / 10);
  if (days > MAX_DAYS + 1) throw Object.assign(new Error('时间范围最长 60 天'), { code: 400 });

  const aids = (opts.aids || []).map(Number).filter(Boolean);
  if (!aids.length) throw Object.assign(new Error('请至少选择一个同盟'), { code: 400 });
  if (aids.length > 12) throw Object.assign(new Error('最多同时合并 12 个同盟'), { code: 400 });
  const minReports = Math.max(5, Math.min(2000, Number(opts.minReports) || DEFAULT_MIN_REPORTS));

  const key = [from, to, aids.slice().sort().join(','), (opts.shareTokens || []).join(','), minReports].join('|');
  const hit = cacheGet(key);
  if (hit) return hit;

  /* ---- 逐盟取数 ---- */
  const seen = new Set();          // 跨盟去重（同一场战斗在两边库里都有）
  let all = [];
  const allianceRows = [];
  for (const aid of aids) {
    const info = q.get('SELECT id,name FROM alliances WHERE id = ?', aid) || { id: aid, name: '同盟 #' + aid };
    const union = (DB.allianceUnionName(aid) || '').trim();
    let rows = [];
    try { rows = await loadReports(aid, from, to); } catch (e) {
      allianceRows.push({ id: aid, name: info.name, union, error: e.message, reports: 0, ourLost: 0, enemyLost: 0 });
      continue;
    }
    let kept = 0, lost = 0, elost = 0;
    for (const p of rows) {
      const dk = p.r.battle_id
        ? 'b:' + p.r.battle_id
        : 'k:' + p.ts + '|' + (p.r.attack_name || '') + '|' + (p.r.defend_name || '') + '|' + p.x + '|' + p.y;
      if (seen.has(dk)) continue;
      seen.add(dk);
      p._dk = dk;
      kept++;
      lost += p.ourLost; elost += p.enemyLost;
      all.push(p);
    }
    allianceRows.push({
      id: aid, name: info.name, union,
      reports: kept, ourLost: Math.round(lost), enemyLost: Math.round(elost),
      exchange: lost > 0 ? Math.round(elost / lost * 100) / 100 : (elost > 0 ? null : 0)
    });
    // 多盟合并时每个盟是一整段同步扫描，逐个让出，避免 12 盟时把事件循环按住十几秒
    jobs.mark('battlefield:load aid=' + aid);
    await jobs.yieldLoop();
  }

  /* ---- 外部分享数据（接受后并入） ---- */
  const shares = [];
  for (const tok of (opts.shareTokens || [])) {
    const sh = loadShare(tok);
    if (!sh || !sh.payload) continue;
    shares.push({ token: tok, title: sh.title, ownerName: sh.owner_name, from: sh.from_ts, to: sh.to_ts });
  }

  all.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

  /* ---- 逐日聚类 ---- */
  const byDay = new Map();
  for (let i = 0; i < all.length; i++) {
    all[i]._idx = i;
    const d = dayKey(all[i].ts);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(all[i]);
  }
  const battlefields = await buildBattlefields(byDay, minReports);

  /* ---- 时间轴（按小时） ---- */
  const hours = new Map();          // 'YYYY-MM-DD HH:00' -> {n, ourLost, enemyLost, cells:Map, centers:Map}
  const CELL = 6;
  for (const p of all) {
    const hk = hourKey(p.ts);
    if (!hours.has(hk)) hours.set(hk, { n: 0, ourLost: 0, enemyLost: 0, cells: new Map(), centers: new Map() });
    const h = hours.get(hk);
    h.n++;
    h.ourLost += p.ourLost;
    h.enemyLost += p.enemyLost;
    const ck = Math.floor(p.x / CELL) + ',' + Math.floor(p.y / CELL);
    h.cells.set(ck, (h.cells.get(ck) || 0) + 1);
  }
  // 把每小时的战报点挂到所属战场（用于播放时显示阵地中心）
  const pidOfRow = new Map();
  for (const bf of battlefields) {
    for (const d of bf.days) for (const idx of d.members) pidOfRow.set(idx, bf.pid);
  }
  for (const p of all) {
    const pidv = pidOfRow.get(p._idx);
    if (!pidv) continue;
    const h = hours.get(hourKey(p.ts));
    if (!h) continue;
    const cur = h.centers.get(pidv) || { n: 0, sx: 0, sy: 0 };
    cur.n++; cur.sx += p.x; cur.sy += p.y;
    h.centers.set(pidv, cur);
  }

  const timeline = [];
  for (const hk of Array.from(hours.keys()).sort()) {
    const h = hours.get(hk);
    const pts = [];
    for (const [ck, n] of h.cells) {
      if (n < 2) continue;
      const xy = ck.split(',');
      pts.push([Number(xy[0]) * CELL, Number(xy[1]) * CELL, n]);
    }
    // 单帧点数上限，按权重取前 500，避免 60 天范围把包撑大
    if (pts.length > 500) pts.sort((a, b) => b[2] - a[2]).splice(500);
    const centers = [];
    for (const [pidv, c] of h.centers) {
      centers.push([pidv, Math.round(c.sx / c.n), Math.round(c.sy / c.n), c.n]);
    }
    timeline.push({ t: hk, n: h.n, ourLost: Math.round(h.ourLost), enemyLost: Math.round(h.enemyLost), pts, centers });
  }

  /* ---- 成员统计 ---- */
  const players = new Map();
  function bump(name, union, aid, patch) {
    if (!name) return null;
    const k = aid + '|' + union + '|' + name;
    if (!players.has(k)) players.set(k, {
      name, union, aid,
      reports: 0, asAttack: 0, asDefend: 0, win: 0, lose: 0, draw: 0,
      flip: 0, beFlipped: 0, ourLost: 0, enemyLost: 0, firstTs: '', lastTs: ''
    });
    const o = players.get(k);
    for (const f in patch) {
      if (f === '_ts') continue;
      o[f] = (o[f] || 0) + patch[f];
    }
    if (!o.firstTs || patch._ts < o.firstTs) o.firstTs = patch._ts;
    if (!o.lastTs || patch._ts > o.lastTs) o.lastTs = patch._ts;
    return o;
  }
  for (const p of all) {
    const r = p.r;
    const isLand = Number(r.is_city) === 0;
    const ts = p.ts;
    const aName = String(r.attack_name || '').trim();
    const dName = String(r.defend_name || '').trim();
    const myName = p.side === 'attack' ? aName : p.side === 'defend' ? dName : '';
    if (myName) {
      bump(myName, p.union, p.aid, {
        reports: 1, _ts: ts,
        asAttack: p.side === 'attack' ? 1 : 0,
        asDefend: p.side === 'defend' ? 1 : 0,
        win: p.outcome === 'win' ? 1 : 0,
        lose: p.outcome === 'lose' ? 1 : 0,
        draw: p.outcome === 'draw' ? 1 : 0,
        ourLost: Math.round(p.ourLost), enemyLost: Math.round(p.enemyLost),
        flip: (isLand && p.side === 'attack' && p.outcome === 'win') ? 1 : 0,
        beFlipped: (isLand && p.side === 'defend' && p.outcome === 'lose') ? 1 : 0
      });
    }
    // 敌方个体也统计「被翻」，方便对照
    if (p.side === 'attack' && dName && isLand && p.outcome === 'win') {
      const eu = String(r.defend_union_name || '').trim();
      bump(dName, eu, p.aid, { _ts: ts, beFlipped: 1 });
    } else if (p.side === 'defend' && aName && isLand && p.outcome === 'lose') {
      const eu = String(r.attack_union_name || '').trim();
      bump(aName, eu, p.aid, { _ts: ts, flip: 1 });
    }
  }

  const totals = {
    reports: all.length,
    ourLost: Math.round(all.reduce((s, p) => s + p.ourLost, 0)),
    enemyLost: Math.round(all.reduce((s, p) => s + p.enemyLost, 0)),
    members: players.size,
    battlefields: battlefields.length,
    days: days,
    hours: timeline.length
  };
  totals.exchange = totals.ourLost > 0 ? Math.round(totals.enemyLost / totals.ourLost * 100) / 100
    : (totals.enemyLost > 0 ? null : 0);

  const data = {
    ok: true,
    range: { from, to, days },
    minReports,
    rule: '同一天内两两最远距离 ≤ ' + CLUSTER_GRID + ' 格且战报数 > ' + minReports + ' 封的区域判定为战场',
    alliances: allianceRows,
    totals,
    battlefields: battlefields.map(bf => ({
      pid: bf.pid,
      firstDay: bf.firstDay, lastDay: bf.lastDay,
      cx: bf.cx, cy: bf.cy,
      x0: bf.x0, x1: bf.x1, y0: bf.y0, y1: bf.y1,
      reports: bf.reports,
      ourLost: Math.round(bf.ourLost), enemyLost: Math.round(bf.enemyLost),
      unions: Array.from(bf.unions),
      days: bf.days
    })),
    timeline,
    players: Array.from(players.values()).map(p => ({
      name: p.name, union: p.union, aid: p.aid,
      reports: p.reports, asAttack: p.asAttack, asDefend: p.asDefend,
      win: p.win, lose: p.lose, draw: p.draw,
      flip: p.flip, beFlipped: p.beFlipped,
      ourLost: Math.round(p.ourLost), enemyLost: Math.round(p.enemyLost),
      firstTs: p.firstTs, lastTs: p.lastTs
    })),
    shares: shares,
    generatedAt: new Date().toISOString()
  };
  cacheSet(key, data);
  return data;
}

/* ------------------------------ 分享 ------------------------------ */

function ensureShareTable() {
  const ddl = `CREATE TABLE IF NOT EXISTS battlefield_shares (
      token TEXT PRIMARY KEY,
      title TEXT,
      owner_aid INTEGER DEFAULT 0,
      owner_user INTEGER DEFAULT 0,
      owner_name TEXT,
      from_ts TEXT,
      to_ts TEXT,
      aids TEXT,
      payload TEXT,
      created_at TEXT,
      expires_at TEXT,
      revoked INTEGER DEFAULT 0,
      accepts INTEGER DEFAULT 0
    )`;
  try { q.run(ddl); } catch (e) {}
  const ddl2 = `CREATE TABLE IF NOT EXISTS battlefield_share_accepts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT,
      aid INTEGER DEFAULT 0,
      user_id INTEGER DEFAULT 0,
      user_name TEXT,
      accepted_at TEXT
    )`;
  try { q.run(ddl2); } catch (e) {}
}
let _tableReady = false;
function ready() { if (!_tableReady) { ensureShareTable(); _tableReady = true; } }

function loadShare(token) {
  ready();
  const t = String(token || '').trim();
  if (!t) return null;
  const row = q.get('SELECT * FROM battlefield_shares WHERE token = ?', t);
  if (!row) return null;
  if (Number(row.revoked)) return null;
  if (row.expires_at && String(row.expires_at) < new Date().toISOString().slice(0, 19).replace('T', ' ')) return null;
  try { row.payload = row.payload ? JSON.parse(row.payload) : null; } catch (e) { row.payload = null; }
  return row;
}

function newToken() {
  // 人类可读的短码：BF-XXXXXX（去掉了易混的 0/O/1/I）
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  const buf = crypto.randomBytes(6);
  for (let i = 0; i < 6; i++) s += abc[buf[i] % abc.length];
  return 'BF-' + s;
}

function visibleAid(user, aid) {
  try { return F.visAllows(user, Number(aid), 'member'); } catch (e) { return false; }
}

/* ------------------------------ 路由 ------------------------------ */

router.get('/exec/alliances', F.requireAuth, (req, res) => {
  const rows = q.all('SELECT id, name, public_id FROM alliances ORDER BY id') || [];
  const list = rows.filter(a => visibleAid(req.user, a.id)).map(a => {
    const union = (DB.allianceUnionName(a.id) || '').trim();
    let cnt = 0;
    try { cnt = Number((DB.getA(a.id, 'SELECT COUNT(*) AS n FROM battle_report_other') || {}).n) || 0; } catch (e) {}
    return { id: a.id, name: a.name, code: a.public_id || '', union, reports: cnt, isMine: Number(a.id) === Number(req.user.alliance_id || 0) };
  });
  res.json({ ok: true, alliances: list, maxDays: MAX_DAYS, rule: '同一天内 50 格范围内战报数 > 50 判定为战场' });
});

function parseAids(v) {
  if (Array.isArray(v)) return v.map(Number).filter(Boolean);
  return String(v || '').split(',').map(s => Number(String(s).trim())).filter(Boolean);
}

async function runOverview(req, res, params) {
  let aids = parseAids(params.aids);
  const own = Number(req.user.alliance_id || 0);
  if (!aids.length && own) aids = [own];
  for (const aid of aids) {
    if (!visibleAid(req.user, aid)) return res.status(403).json({ ok: false, error: '无权查看同盟 #' + aid });
  }
  const shareTokens = Array.isArray(params.shares) ? params.shares
    : String(params.shares || '').split(',').map(s => s.trim()).filter(Boolean);
  try {
    const data = await analyze({
      from: params.from, to: params.to, aids,
      minReports: params.minReports, shareTokens
    });
    res.json(data);
  } catch (e) {
    res.status(e.code === 400 ? 400 : 500).json({ ok: false, error: e.message });
  }
}

router.get('/exec/overview', F.requireAuth, (req, res) => {
  runOverview(req, res, req.query).catch(e => {
    if (!res.headersSent) res.status(500).json({ ok: false, error: (e && e.message) || '分析失败' });
  });
});
router.post('/exec/overview', F.requireAuth, (req, res) => {
  runOverview(req, res, req.body || {}).catch(e => {
    if (!res.headersSent) res.status(500).json({ ok: false, error: (e && e.message) || '分析失败' });
  });
});

router.post('/share', F.requireAuth, async (req, res) => {
  ready();
  const body = req.body || {};
  const aids = parseAids(body.aids);
  if (!aids.length) return res.status(400).json({ ok: false, error: '请先选择要分享的同盟' });
  for (const aid of aids) if (!visibleAid(req.user, aid)) return res.status(403).json({ ok: false, error: '无权分享同盟 #' + aid });
  let data;
  try {
    data = await analyze({ from: body.from, to: body.to, aids, minReports: body.minReports });
  } catch (e) {
    return res.status(e.code === 400 ? 400 : 500).json({ ok: false, error: e.message });
  }
  // 快照瘦身：分享只需要汇总 + 成员表 + 战场轮廓，时间轴点数砍到 200/帧
  const snap = {
    range: data.range,
    rule: data.rule,
    minReports: data.minReports,
    totals: data.totals,
    alliances: data.alliances,
    battlefields: data.battlefields,
    players: data.players,
    timeline: data.timeline.map(f => ({ t: f.t, n: f.n, ourLost: f.ourLost, enemyLost: f.enemyLost, pts: (f.pts || []).slice(0, 200) }))
  };
  const token = newToken();
  const now = new Date();
  const days = Math.max(1, Math.min(90, Number(body.expireDays) || 14));
  const expires = new Date(now.getTime() + days * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const aid0 = aids[0];
  q.run(`INSERT INTO battlefield_shares
      (token,title,owner_aid,owner_user,owner_name,from_ts,to_ts,aids,payload,created_at,expires_at,revoked,accepts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0)`, [
    token,
    String(body.title || ('战场数据 ' + data.range.from.slice(0, 10) + ' ~ ' + data.range.to.slice(0, 10))).slice(0, 80),
    aid0, Number(req.user.id) || 0, String(req.user.username || ''),
    data.range.from, data.range.to, aids.join(','),
    JSON.stringify(snap),
    now.toISOString().slice(0, 19).replace('T', ' '), expires
  ]);
  res.json({ ok: true, token, expiresAt: expires, snapshot: snap });
});

router.get('/share/:token', F.requireAuth, (req, res) => {
  const sh = loadShare(req.params.token);
  if (!sh) return res.status(404).json({ ok: false, error: '分享不存在或已过期' });
  res.json({
    ok: true,
    token: sh.token, title: sh.title, ownerName: sh.owner_name,
    from: sh.from_ts, to: sh.to_ts, aids: String(sh.aids || ''),
    createdAt: sh.created_at, expiresAt: sh.expires_at,
    snapshot: sh.payload
  });
});

router.post('/share/:token/accept', F.requireAuth, (req, res) => {
  ready();
  const sh = loadShare(req.params.token);
  if (!sh) return res.status(404).json({ ok: false, error: '分享不存在或已过期' });
  const aid = Number(req.body && req.body.aid) || Number(req.user.alliance_id || 0);
  const exists = q.get('SELECT id FROM battlefield_share_accepts WHERE token = ? AND user_id = ?', sh.token, Number(req.user.id) || 0);
  if (!exists) {
    q.run('INSERT INTO battlefield_share_accepts (token,aid,user_id,user_name,accepted_at) VALUES (?,?,?,?,?)',
      [sh.token, aid, Number(req.user.id) || 0, String(req.user.username || ''), new Date().toISOString().slice(0, 19).replace('T', ' ')]);
    q.run('UPDATE battlefield_shares SET accepts = IFNULL(accepts,0) + 1 WHERE token = ?', sh.token);
  }
  res.json({ ok: true, token: sh.token, title: sh.title, snapshot: sh.payload });
});

router.get('/shares', F.requireAuth, (req, res) => {
  ready();
  const mine = q.all('SELECT token,title,owner_aid,from_ts,to_ts,aids,created_at,expires_at,revoked,accepts FROM battlefield_shares WHERE owner_user = ? ORDER BY created_at DESC LIMIT 50',
    Number(req.user.id) || 0) || [];
  const acc = q.all(`SELECT a.token, a.accepted_at, s.title, s.owner_name, s.from_ts, s.to_ts, s.aids, s.expires_at
       FROM battlefield_share_accepts a JOIN battlefield_shares s ON s.token = a.token
      WHERE a.user_id = ? ORDER BY a.id DESC LIMIT 50`, Number(req.user.id) || 0) || [];
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const alive = (r) => !Number(r.revoked) && (!r.expires_at || String(r.expires_at) >= now);
  res.json({
    ok: true,
    mine: mine.map(r => Object.assign({}, r, { alive: alive(r) })),
    accepted: acc.filter(alive).map(r => Object.assign({}, r, { alive: true }))
  });
});

router.post('/share/:token/revoke', F.requireAuth, (req, res) => {
  ready();
  const row = q.get('SELECT token, owner_user FROM battlefield_shares WHERE token = ?', String(req.params.token || ''));
  if (!row) return res.status(404).json({ ok: false, error: '分享不存在' });
  if (Number(row.owner_user) !== Number(req.user.id) && !F.tierOf(req.user)) {
    // 站长（tier >= 4）可代为撤销
    /* 2026-12-09 全站免费：站长代撤能力对所有账号开放 */
  }
  q.run('UPDATE battlefield_shares SET revoked = 1 WHERE token = ?', row.token);
  res.json({ ok: true });
});

module.exports = { router, analyze, ensureShareTable, MAX_DAYS };
