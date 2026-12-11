// -*- coding: utf-8 -*-
/**
 * 战场实时监控 —— 实时行军队存储与推送
 * ==================================
 *
 * 数据来源：数据端（pcap-client）在识别到游戏「行军广播」帧后，
 * 通过 WebSocket 上报 { type: 'marchTeam', data: {...} }；
 * 本模块把它存进内存环形缓冲，并 bus.publish({type:'march', team}) 转 WS 推给网页端。
 *
 * 这是实时 ephemeral 数据，不落库（刷新页面后从列表接口重新拉最近 N 条即可）。
 *
 * 行军队结构（数据端解出后上报）：
 *   { id, player, alliance, fromCoord, toCoord, status,
 *     durability, enemyAlliance, heroes:[{name,level,position,id}], mainId, marchId, ts,
 *     departAt, arriveAt, updateAt,   // 出发/到达/服务器当前时间（unix 秒，来自 5028）
 *     remainSec, totalSec, progress,  // 倒计时/总时长/进度（由上面三个时间推）
 *     statusCode, roleId, unionId }
 *
 * 5028 真实样本（清庭 / 耀丨山河无恙 / mainId 13099 / marchId 93103711）已校准，
 * 倒计时在 list() 与每次 push() 时按当前时间重算，到点自动把状态翻成 arrived。
 */

const express = require('express');
const bus = require('./bus');
const db = require('./db');
const fp = require('./march_fp');
const allianceScope = require('./alliance_scope');
const sideOfMod = require('./side_of');
// 行军数据是「谁在哪、什么时候到」的军情，读和写都必须登录（2026-10 加固）。
// 数据端走 Bearer token（见 capture-client/auth_token.py）；自测脚本也要带 token。
const { requireAuth } = require('./features');

const router = express.Router();

// 内存环形缓冲：保留最近 MAX_KEEP 条，避免长期占用内存
const MAX_KEEP = 4000;
let teams = [];              // 进来的顺序
let byId = new Map();        // id -> team（用于状态更新/去重）
let seq = 0;
let frozenUntil = 0;         // 自测冻结窗口（ms 时间戳），期间丢弃真实实时帧

function _now() {
  return Date.now();
}

function _numOrNull(v) {
  const n = Number(v);
  return isFinite(n) && n > 0 ? n : null;
}

/**
 * 刷新倒计时/进度：出发/到达时间来自 5028 的服务器 unix 秒。
 * 列表接口和每次写入都过一遍，页面显示才是「活的」。
 */
function refreshCountdown(t) {
  if (!t) return t;
  if (!t.arriveAt) return t;
  const nowS = Math.floor(Date.now() / 1000);
  t.remainSec = Math.max(0, t.arriveAt - nowS);
  if (t.departAt && t.arriveAt > t.departAt) {
    t.progress = Math.min(1, Math.max(0, (nowS - t.departAt) / (t.arriveAt - t.departAt)));
    t.totalSec = t.arriveAt - t.departAt;
  }
  // 【2026-11-27】到点要按「去哪」翻状态，不能一律翻 arrived：
  //   出征/调动 到点 = 到了目标格 → arrived
  //   撤退     到点 = 回到驻地   → returned
  // 以前只翻 marching，撤退队的 status 永远停在 returning，倒计时早就 0 了，
  // 点地匹配还把它当「正在撤离」在这个格上挂着（最长 2 小时），一块地上能堆出
  // 好几支「多余的队伍」。实测一块地上 6 条记录里 3 条是这种情况。
  if (t.remainSec <= 0) {
    const st = String(t.state || '').toLowerCase();
    if (t.status === 'marching') t.status = 'arrived';
    else if (t.status === 'returning' || st === 'retreat') t.status = 'returned';
  }
  return t;
}

/**
 * 规整一条行军队上报，补全默认值 + 生成/复用 id。
 * 返回规整后的记录，或 null（非法）。
 */
function normalize(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const player = String(raw.player || raw.name || '').trim();
  if (!player && !raw.id && !raw.marchId && !raw.mainId) return null;
  const id = String(raw.id || raw.marchId || raw.mainId || ('m' + (++seq)));
  const heroes = Array.isArray(raw.heroes)
    ? raw.heroes.slice(0, 5).map(h => ({
        name: String(h && h.name || '').trim(),
        level: Number(h && h.level || 0) || 0,
        position: String(h && h.position || '').trim() || null,
        id: h && h.id ? Number(h.id) || null : null,
        // 场景兵种（数据端把 [16] seats 的兵种挂到每个武将上）
        troopCode: h && h.troopCode != null ? Number(h.troopCode) || null : null,
        troopSystem: String(h && h.troopSystem || '').trim() || null,
        troopName: String(h && h.troopName || '').trim() || null,
      }))
    : [];
  return {
    id,
    player: player || null,
    alliance: String(raw.alliance || raw.unionName || '').trim() || null,
    fromCoord: String(raw.fromCoord || raw.from || '').trim() || null,
    toCoord: String(raw.toCoord || raw.to || raw.target || '').trim() || null,
    // [10] 队伍锚点（上一站/驻地）：锚点==目标 是回程，出发==目标 是驻守
    anchorCoord: String(raw.anchorCoord || '').trim() || null,
    status: String(raw.status || 'marching').trim(),
    // ---- 行军类型：驻守 / 撤退 / 出征 / 调动 ----
    state: String(raw.state || '').trim() || null,
    stateLabel: String(raw.stateLabel || '').trim() || null,
    // 13A4 状态码细分：驻守(5) / 待命(6) / 停留(7)，state 统一是 garrison
    stateDetail: String(raw.stateDetail || '').trim() || null,
    stationary: raw.stationary === true || String(raw.state || '') === 'garrison',
    stateReason: String(raw.stateReason || '').trim() || null,
    durability: raw.durability == null ? null : (Number(raw.durability) || 0),
    enemyAlliance: String(raw.enemyAlliance || '').trim() || null,
    heroes,
    mainId: String(raw.mainId || '').trim() || null,
    marchId: String(raw.marchId || '').trim() || null,
    // ---- 5028 真实样本带来的时间/身份字段（出发→到达倒计时、队伍唯一号）----
    departAt: _numOrNull(raw.departAt),
    arriveAt: _numOrNull(raw.arriveAt),
    updateAt: _numOrNull(raw.updateAt),
    remainSec: raw.remainSec == null ? null : (Number(raw.remainSec) || 0),
    totalSec: _numOrNull(raw.totalSec),
    progress: typeof raw.progress === 'number' ? raw.progress : null,
    // ---- 行军距离与实测速度（数据端由「直线距离 ÷ 总耗时」反推，5028 本身没有速度字段）----
    // 口径：60 速度 = 60 格/小时，行军走直线（允许斜线）→ 距离用 √(dx²+dy²)
    distanceGrid: _numOrNull(raw.distanceGrid),   // 直线格数（精确值，参与速度计算）
    gameGrid: _numOrNull(raw.gameGrid),           // 游戏界面显示口径（向上取整到 0.1 格）
    speedGpm: _numOrNull(raw.speedGpm),           // 格/分
    speedHour: _numOrNull(raw.speedHour),         // 格/小时 = 游戏「速度」单位（**观测值**）
    secPerGrid: _numOrNull(raw.secPerGrid),       // 秒/格
    // ---- 倍率折算：实测 = 面板 × 状态倍率 × 政令倍率 × 夜间倍率 ----
    // panelSpeed 是折算后的队伍面板速度；减 80（基础）再减 20（疾风营）= 最慢武将面板速度
    panelSpeed: _numOrNull(raw.panelSpeed),
    minHeroSpeed: raw.minHeroSpeed == null ? null : (Number(raw.minHeroSpeed) || 0),
    stateMul: _numOrNull(raw.stateMul),           // 调动 3 / 其他 1
    boostMul: _numOrNull(raw.boostMul),           // 政令加速 1/0.7 / 否则 1
    nightMul: _numOrNull(raw.nightMul),           // 夜间减半 0.5 / 否则 1
    speedFactor: _numOrNull(raw.speedFactor),     // 三者乘积
    nightSpeed: raw.nightSpeed === true,
    lowConfidence: raw.lowConfidence === true,
    mayBoosted: raw.mayBoosted === true || raw.mayBoosted === 1,
    speedHourBase: _numOrNull(raw.speedHourBase),
    minHeroSpeedNoBoost: raw.minHeroSpeedNoBoost == null ? null : (Number(raw.minHeroSpeedNoBoost) || 0),
    // 全部倍率组合，供 march_fp 用阵容指纹复核后重定（解码器算好，后端只是选）
    speedCandidates: Array.isArray(raw.speedCandidates) ? raw.speedCandidates : [],
    // ---- 阵容指纹匹配结果（push 时算一次）----
    fpKind: raw.fpKind || null,
    fpNote: raw.fpNote || null,
    fpTeamKey: raw.fpTeamKey || null,
    fpLevelMax: raw.fpLevelMax == null ? null : Number(raw.fpLevelMax),
    fpDiff: raw.fpDiff == null ? null : Number(raw.fpDiff),
    fpEvidence: raw.fpEvidence == null ? null : Number(raw.fpEvidence),
    speedSource: raw.speedSource || null,
    timeSrc: String(raw.timeSrc || '').trim() || null,
    statusCode: raw.statusCode == null ? null : (Number(raw.statusCode) || 0),
    roleId: String(raw.roleId || '').trim() || null,
    unionId: String(raw.unionId || '').trim() || null,
    // ---- 场景兵种 → 队伍类型（数据端 game_march.parse_troop_seats 解析 [16] seats）----
    troopTypes: Array.isArray(raw.troopTypes) ? raw.troopTypes.slice(0, 5).map(String) : [],
    teamType: String(raw.teamType || '').trim() || null,
    troopSeats: Array.isArray(raw.troopSeats) ? raw.troopSeats.slice(0, 3) : [],
    // ---- 据点对齐（数据端 [14] 据点表）：区分野外驻守 / 待在要塞里 ----
    pointName: String(raw.pointName || '').trim() || null,
    pointType: raw.pointType == null ? null : (Number(raw.pointType) || null),
    pointCoord: String(raw.pointCoord || '').trim() || null,
    inPoint: raw.inPoint === true,
    ts: Number(raw.ts) || _now(),
  };
}

// 战报对齐的节流表：同一个玩家 60 秒内只尝试一次（战报查询比指纹匹配重得多）
const _assocAt = new Map();
const ASSOC_TTL = 60000;

/**
 * 写入前富化一条队伍：据点学习 + 阵容指纹匹配。
 *
 * 为什么放在后端而不是数据端：据点库、战报、队伍查询都在数据库里，
 * 数据端（Python）只负责把 5028 的物理量（距离/耗时/倍率候选）算出来。
 */
function enrich(t) {
  if (!t) return t;
  // 1) 驻守队 → 这个坐标是谁的地盘（调动的判据基础：往己方据点运兵才是调动）
  if (t.state === 'garrison' && t.fromCoord) {
    try { fp.notePoint(t.fromCoord, t.alliance, t.player); } catch (e) { /* ignore */ }
  }
  if (!Array.isArray(t.speedCandidates) || !t.speedCandidates.length) return t;

  let m = null;
  try { m = fp.match(t); } catch (e) { m = null; }

  // 2) 没指纹 → 用「到达时刻 ±4 分钟 + 目标坐标」去对同盟战报，现场学一套阵容
  if (m && (m.kind === 'unknown' || m.kind === 'unrecorded') && t.player && t.arriveAt) {
    const last = _assocAt.get(t.player) || 0;
    if (Date.now() - last > ASSOC_TTL) {
      _assocAt.set(t.player, Date.now());
      try {
        const as = fp.associateFromReport(t);
        t.fpAssoc = as;
        if (as && as.matched && as.teams) {
          m = fp.match(t);    // 学到新阵容后再匹配一次
        }
      } catch (e) { /* ignore */ }
    }
  }

  if (m) {
    try { fp.applyMatch(t, m); } catch (e) { /* ignore */ }
    // 3) 还是对不上 → 按速度登记一支「未记录队」占位指纹，
    //    下次同速出现就能认出是同一支，不至于每次都说「未知」。
    if ((m.kind === 'unrecorded' || m.kind === 'spartan') && t.player && t.panelSpeed) {
      try {
        fp.upsertFp({
          roleKey: t.player,
          alliance: t.alliance,
          teamKey: '@auto:' + Math.round(Number(t.minHeroSpeed) || Number(t.panelSpeed) - 100),
          heroes: [],
          heroMinSpeed: Number(t.minHeroSpeed) || null,
          panelSpeed: Number(t.panelSpeed) || null,
          source: '5028-auto',
          // 【2026-11-28 数据隔离】实测占位指纹同样归属到上报者
          srcAid: t.srcAid, srcUid: t.srcUid,
        });
      } catch (e) { /* ignore */ }
    }
  }
  return t;
}

/**
 * 写入一条（或一批）行军队。返回写入条数。
 * 同一 id 的新上报会更新已有记录（行军状态变化：出发 -> 到达 -> 返回）。
 *
 * `opts.noEnrich` = true 时跳过指纹匹配/据点学习——自动化测试推 mock 数据时用，
 * 避免把假玩家写进 march_team_fp 污染真实匹配（enrich 另有自测覆盖）。
 */
/**
 * 合并同一条队伍的新上报。
 *
 * 【2026-11-27 修】以前是 `Object.assign(exist, t)` —— 直接以新帧为准。
 * 但 13A4 是**增量帧**：同一支队伍状态变化时（出征→到达→驻守）会重复上报，
 * 后面的帧经常不带卡牌串/兵种/据点表，于是 heroes 被空数组覆盖、troopSeats 被清空、
 * 玩家名和要塞名丢失。表现就是「第一次点地有阵容，看一圈回来同一格变成没有」。
 * 现在改成：空值（null/''/[]）不覆盖已有值，只有真值才写。
 */
const KEEP_WHEN_EMPTY = new Set([
  'player', 'alliance', 'fromCoord', 'toCoord', 'anchorCoord',
  'departAt', 'arriveAt', 'pointName', 'pointType', 'pointCoord',
  'fpTeamKey', 'fpKind', 'fpNote', 'stateReason', 'roleId', 'unionId',
  'mainId', 'marchId', 'speedHour', 'panelSpeed', 'minHeroSpeed',
]);
function isEmptyVal(v) {
  return v === null || v === undefined || v === '' ||
    (Array.isArray(v) && v.length === 0) ||
    (typeof v === 'number' && !isFinite(v));
}
// 【2026-11-28】同一毫秒内连推多条（自测灌 fixture、补帧重放）时 updatedAt 会完全相等，
// 点地按「最后收到」去重就分不清谁在后，结果随数组顺序漂。这里保证严格递增。
let lastStamp = 0;
function nextStamp() {
  const now = Date.now();
  lastStamp = now > lastStamp ? now : lastStamp + 1;
  return lastStamp;
}

function mergeTeam(exist, t) {
  const firstTs = exist.ts;
  for (const k of Object.keys(t)) {
    // 【2026-11-28 数据隔离】归属保持「第一个上报者」，别的源上报同一条不改归属
    if (k === 'srcUid' || k === 'srcAid') continue;
    const v = t[k];
    if (isEmptyVal(v)) {
      // 空值只允许写进「本来就没值」的记录，不覆盖已有的有效值
      const old = exist[k];
      if (!isEmptyVal(old)) continue;
      if (KEEP_WHEN_EMPTY.has(k)) continue;
    }
    exist[k] = v;
  }
  exist.ts = t.ts || firstTs;
  exist.updatedAt = nextStamp();
  // 【2026-11-27】状态切换后不能留着上一个状态的细分标签：撤退队还挂着
  // 「停留 / 驻守」会让悬浮窗显示成「正在撤离·停留」，用户以为队伍还在原地守着。
  const stNew = String(t.state || '').toLowerCase();
  if (stNew && stNew !== 'garrison') exist.stateDetail = null;
  return exist;
}

/**
 * 过期判定：队伍早已离开战场，但内存里还留着（13A4 只在变化时发，不会主动说「这支走了」）。
 * 以前点一块旧地会把几小时前的队伍当成「还在这儿」。驻守/待命/停留不按时间淘汰
 * （驻守可以站很久，只能靠状态码 4 撤退或全量场景覆盖来判断离开）。
 *
 * 时间基准用 ts（5028 的到达时刻），不是 updatedAt（收到该帧的本机时间）：
 * 队伍到达后游戏就不再发帧了，只有收到新帧才算「还在场」这一条对到达队不成立。
 */
const STALE_MS = 2 * 3600 * 1000;
function isStale(t, nowMs) {
  if (!t) return true;
  const st = String(t.state || '').toLowerCase();
  if (st === 'garrison' || t.stationary === true) return false;
  let last = Number(t.ts || t.updatedAt || 0);
  if (!last) return false;
  if (last < 1e11) last *= 1000;      // 兼容秒级时间戳（数据端历史上两种都给过）
  return (nowMs || Date.now()) - last > STALE_MS;
}

/* ==================== 全场点名（2026-11-28 清驻守残影） ====================
 * 5028 的部队表[6] 是「捕获视角下的全场队伍」（行军中 + 原地驻守/停留，
 * capture-client/game_march.py TBL_TEAM 注释，实抓校准）——也就是说**每一帧
 * 都自带一份在场名单**。数据端漏帧时（战报高峰解析繁忙 / 游戏后台被杀），
 * 驻守队的「出发帧」丢了，它的旧驻守记录就永远挂在原地：用户点地看到的
 * 「之前在这儿待过、早走了的队伍」就是它。以前 isStale 对驻守豁免过期，
 * 又没有别的离开信号，只能干等。
 * 现在：收到 WS marchTeam 批次（一帧 = 一份点名册）时，对同来源的驻守记录
 * 点名 —— **持续缺席 ≥90 秒**（点名册仍在正常滚动）的驻守队标记 returned，
 * matchAt 会立刻不再把它当「本格驻守」列出。时间门槛而不是批次数门槛：
 * 帧率波动时不误伤；驻守队只要还在场，每一帧都会出现在名单里，不会误清。
 * 保守边界：空批/少于 3 支的批不点名；sync /push 的离线重放批次不点名
 * （opts.scene 只由 WS marchTeam 传入）；无来源标记的旧记录不点名。
 */
const SCENE_MIN_BATCH = 3;          // 批次队伍数下限，低于此视为残缺帧不点名
// 缺席时长门槛支持环境变量覆盖（自测用；生产默认 90 秒）
const SCENE_ABSENT_MS = (Number(process.env.MARCH_SCENE_ABSENT_MS) > 0
  ? Number(process.env.MARCH_SCENE_ABSENT_MS) : 90 * 1000);
const sceneRoll = new Map();        // srcKey -> Map(teamKey -> firstMissMs)

/** 与 land_push.teamKeyOf 同口径的稳定队伍标识（避免循环 require，这里留副本） */
function teamKeyOfLocal(t) {
  if (!t) return '';
  const rid = String(t.roleId || '').trim();
  const mid = String(t.marchId || t.id || '').trim();
  const slot = /^\d+$/.test(mid) ? String(Number(mid) % 10) : '';
  if (rid && slot) return rid + '#' + slot;
  if (mid) return mid;
  return String(t.player || '') + '@' + String(t.mainId || '');
}

function srcKeyOfT(t) {
  const a = Number(t && t.srcAid) || 0;
  const u = Number(t && t.srcUid) || 0;
  return a ? 'a' + a : (u ? 'u' + u : '');
}

/** 把一支已不在点名册里的驻守队标记为「已离开」：matchAt 的 retreat 分支
 *  对 status=returned 直接跳过，各页面也不再把它当在场队伍。 */
function sceneMarkDeparted(t) {
  t.state = 'retreat';
  t.status = 'returned';
  t.stateDetail = null;
  t.stationary = false;
  t.clearedBy = 'scene';
  t.clearedAt = Math.floor(Date.now() / 1000);
  t.updatedAt = nextStamp();
}

function sceneReconcile(batchTeams) {
  if (!Array.isArray(batchTeams) || batchTeams.length < SCENE_MIN_BATCH) return;
  const srcKey = srcKeyOfT(batchTeams[0]);
  if (!srcKey) return;                       // 批次没带归属（不该发生），不点名
  const present = new Set();
  for (const t of batchTeams) {
    const k = teamKeyOfLocal(t);
    if (k) present.add(k);
  }
  if (!present.size) return;
  const nowMs = Date.now();
  let roll = sceneRoll.get(srcKey);
  if (!roll) { roll = new Map(); sceneRoll.set(srcKey, roll); }
  // ① 对池中同来源的驻守记录点名（被清过残影的也要点名：重新出现就撤销标记）
  for (const t of teams) {
    if (srcKeyOfT(t) !== srcKey) continue;
    if (!(String(t.state || '').toLowerCase() === 'garrison' || t.stationary === true)) continue;
    const tk = teamKeyOfLocal(t);
    if (!tk) continue;
    if (present.has(tk)) {
      roll.delete(tk);
      // 点到名了：如果之前被点名清过残影（队伍离场又回来了），撤销清除标记
      if (t.clearedBy === 'scene') { t.clearedBy = null; t.clearedAt = null; }
      continue;
    }
    if (t.clearedBy === 'scene') continue;   // 已清过残影的不再重复标记/广播
    const first = roll.get(tk) || nowMs;
    roll.set(tk, first);
    if (nowMs - first >= SCENE_ABSENT_MS) {
      sceneMarkDeparted(t);
      roll.delete(tk);
      // 广播状态变化，网页端立刻摘掉这支残影
      try {
        bus.publish({
          type: 'march', team: t,
          allianceId: Number(t.srcAid) || 0,
          userId: (Number(t.srcAid) || 0) ? 0 : (Number(t.srcUid) || 0),
        });
      } catch (e) { /* ignore */ }
    }
  }
  // ② 剪枝：点名册总量封顶（缺席计数只是临时状态，丢了顶多晚 90 秒再清）
  if (roll.size > 600) {
    while (roll.size > 500) {
      const oldest = roll.keys().next().value;
      if (oldest === undefined) break;
      roll.delete(oldest);
    }
  }
}

function push(rawOrList, clientId, opts) {
  // 自测冻结窗口：CDP 测试会先 clear 再灌固定 mock，
  // 但线上数据获取是每 2 秒一帧，随时插进来把行数/统计打乱。
  // 冻结期间只收带 X-March-Test:1 的请求，真实帧直接丢弃（本来就是临时数据）。
  if (frozenUntil > Date.now() && !(opts && opts.test)) return 0;
  const list = Array.isArray(rawOrList) ? rawOrList : [rawOrList];
  const noEnrich = !!(opts && opts.noEnrich);
  // 【2026-11-28 数据隔离】每条记录打上「上报者归属」：同盟数据端抓的 → 归该盟；
  // 无盟个人抓的 → 归本人。读取侧按查看者归属过滤，不同盟/不同账号互不可见。
  // 归属只认 WS 会话/登录态（opts.src），报文里自称的 src 一律不采信。
  const src = (opts && opts.src) || null;
  let added = 0;
  const normed = [];
  for (const raw of list) {
    const t = normalize(raw);
    if (!t) continue;
    normed.push(t);
    if (src) {
      t.srcUid = Number(src.uid) || 0;
      t.srcAid = Number(src.aid) || 0;
    }
    refreshCountdown(t);
    if (!noEnrich) enrich(t);
    const exist = byId.get(t.id);
    if (exist) {
      mergeTeam(exist, t);
    } else {
      t.updatedAt = nextStamp();
      byId.set(t.id, t);
      teams.push(t);
      added++;
    }
    // 广播给网页端（按上报者归属定向：同盟 → 该盟连接；无盟 → 本人连接）
    try {
      const cur = byId.get(t.id);
      bus.publish({
        type: 'march', team: cur,
        allianceId: Number(cur.srcAid) || 0,
        userId: (Number(cur.srcAid) || 0) ? 0 : (Number(cur.srcUid) || 0),
      });
    } catch (e) { /* ignore */ }
    // 顺手把「距离 ÷ 耗时」喂给排表引擎（geo.js 的实测速度学习）。
    // 实时链路不能因为落库失败而断，所以整段吞异常。
    if (t.totalSec > 0 && t.distanceGrid > 0) {
      try { db.recordMarchSpeed(t); } catch (e) { /* ignore */ }
    }
  }
  // 裁剪
  while (teams.length > MAX_KEEP) {
    const old = teams.shift();
    if (old) byId.delete(old.id);
  }
  // 【2026-11-28】全场点名：WS marchTeam 批次（opts.scene=true）当一次点名册，
  // 清掉持续缺席的驻守残影。CDP 自测批次（opts.test）不点名，避免把 mock 冲掉。
  if (opts && opts.scene && !opts.test) {
    try { sceneReconcile(normed); } catch (e) { /* 点名失败不影响实时链路 */ }
  }
  return added;
}

/**
 * 【2026-11-29 恢复共享展示】5028 军情是同盟例外共享类：写入仍按上报者归属
 * （srcAid/srcUid 只做审计），读取恢复全池 —— 战场监控/点地队伍能看到所有
 * 数据端抓到的队伍，不再按查看者 scope 过滤（数据隔离只管存储归属）。
 *
 * 【2026-11-29 守军筛选恢复】土地守军 / NPC 队伍从展示面筛掉（用户确认点地
 * 悬浮窗和战场监控两处都要筛）。判据一条、宁缺勿滥：
 *   无玩家名 + 无盟名 + 状态驻守 + 不在据点里 = 无名野地驻守，只能是土地守军
 *   （5028 的 NPC 不在玩家表里，天然无名；玩家的驻守队靠玩家表/场景缓存兜底后
 *   都带名字；据点里的队伍有 inPoint 标记，一律保留）。
 * 🔴 不做名字词表匹配 —— 5028 层 NPC 根本没有名字，而玩家完全可以取名叫
 *   「守军甲」（自测 mock 就踩过这个坑），按名字筛只会误杀真实玩家。
 * 行军中的无名队伍不筛 —— 那可能是玩家表没跟上的真实敌方行军队。
 */
function isNpcTeam(t) {
  if (!t) return false;
  const st = String(t.state || '').toLowerCase();
  // 【2026-12-03】据点里的无名顶守队保留：玩家表没跟上的真实驻守队也会「暂时无名」，
  // 宁可多显示一条「未知玩家」也不能把用户的驻守信息吞掉（这就是 12-02 的教训）。
  return !String(t.player || '').trim() && !String(t.alliance || '').trim()
    && t.inPoint !== true && st === 'garrison';
}

/**
 * 列表查询（GET /api/platform/march/list）。
 * 支持过滤：q（玩家/同盟/坐标/阵容/main_id/march_id）、status、state、onlyNotArrived、
 * includeNpc（默认筛掉土地守军/NPC 队伍，true 才显示）。
 * scope（2026-12-01 恢复）：传了就按「上报者归属」过滤 + 剔我方；不传仍是全池
 * （点地悬浮窗 land_push 走全池，再由它自己按 side 过滤）。
 */
function list({ q, status, state, onlyNotArrived, scope, includeNpc, includeOurs } = {}) {
  const nowMs = Date.now();
  // 过期队伍（早已离场、内存里还挂着的）不再返回，否则点老地块会看到几小时前的队伍
  let arr = teams.filter(t => !isStale(t, nowMs));
  if (scope) arr = scopeMarches(arr, scope, includeOurs === true);
  if (!includeNpc) arr = arr.filter(t => !isNpcTeam(t));
  arr.forEach(refreshCountdown);   // 倒计时/进度按当前时间重算，状态到点自动翻「已到达」
  // 撤退队不该带「驻守 / 待命 / 停留」这类原地细分：那是上一帧留下的（13A4 增量帧
  // 不带该字段时 mergeTeam 按「空值不覆盖」保留了旧值）。查询时纠正，老库存也立刻正常。
  arr.forEach(t => {
    if (String(t.state || '').toLowerCase() === 'retreat') t.stateDetail = null;
  });
  if (status) {
    arr = arr.filter(t => t.status === status);
  }
  if (state) {
    arr = arr.filter(t => t.state === state);
  }
  if (onlyNotArrived) {
    // 驻守/待命/停留（state=garrison）和撤退（state=retreat）都不算「还没到」，
    // 但它们恰恰是用户点地时最想看到的「这块地上有谁」，不能被这个开关藏掉。
    arr = arr.filter(t => (t.status !== 'arrived' && t.status !== 'returned')
      || t.state === 'garrison' || t.state === 'retreat');
  }
  if (q) {
    const kw = String(q).toLowerCase();
    arr = arr.filter(t => {
      if (t.player && t.player.toLowerCase().includes(kw)) return true;
      if (t.alliance && t.alliance.toLowerCase().includes(kw)) return true;
      if (t.fromCoord && t.fromCoord.toLowerCase().includes(kw)) return true;
      if (t.toCoord && t.toCoord.toLowerCase().includes(kw)) return true;
      if (t.mainId && t.mainId.toLowerCase().includes(kw)) return true;
      if (t.marchId && t.marchId.toLowerCase().includes(kw)) return true;
      if (t.fpTeamKey && t.fpTeamKey.toLowerCase().includes(kw)) return true;
      if ((t.heroes || []).some(h => h.name && h.name.toLowerCase().includes(kw))) return true;
      return false;
    });
  }
  // 最新的排前面
  arr.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  markSpeedTier(arr);
  return arr;
}

/**
 * 速度分档：同一批队伍里「明显偏快」的标成 fast（斯巴达的典型形态是轻装快队）。
 *
 * 现在所有速度都已经折算成**面板速度**（乘回了调动/加速/夜间的倍率），
 * 所以可以直接横向比，不用再区分「这队是不是开了加速」。
 * 判据取双门槛，避免小样本互相误判：
 *   - 绝对：≥ 200 格/小时（基础 100 + 最慢武将 100，已经到骑将档）
 *   - 相对：≥ 同批中位数 × 1.25
 * 更准的判定靠阵容指纹（fpKind=spartan 才是真正的「疑斯巴达」）。
 */
function markSpeedTier(arr) {
  const panelOf = (t) => (Number(t.panelSpeed) || 0);
  const sps = arr.map(panelOf).filter(v => v > 0).sort((a, b) => a - b);
  const med = sps.length ? sps[Math.floor(sps.length / 2)] : null;
  // 同速聚类：用「折算后的最慢武将速度」取整做 key。
  // 同一套阵容的队伍速度必然相同，所以这个计数≈「同编队有几支」。
  const byHero = {};
  for (const t of arr) {
    const v = t.minHeroSpeed;
    if (v == null) continue;
    const k = String(Math.round(v));
    byHero[k] = (byHero[k] || 0) + 1;
  }
  for (const t of arr) {
    t.speedMedian = med;
    t.speedTag = null;
    const v = t.minHeroSpeed;
    t.sameSpeed = (v == null) ? 0 : (byHero[String(Math.round(v))] || 0);
    const panel = panelOf(t);
    if (!panel) continue;
    if (med && panel >= 200 && panel >= med * 1.25) t.speedTag = 'fast';
  }
}

/** 按行军类型统计（列表页顶部的状态卡用） */
function stateStats(arr) {
  const out = { garrison: 0, retreat: 0, march: 0, transfer: 0, unknown: 0 };
  for (const t of arr) {
    const s = t.state || 'unknown';
    out[s] = (out[s] || 0) + 1;
  }
  return out;
}

/* ===================== 数据隔离（2026-11-28） =====================
 * 5028 行军是「谁抓到的就归谁」的军情：
 *   · 同盟数据端（登录账号有盟）抓的 → 该盟全体成员可见（同盟共享例外）；
 *   · 无盟个人账号抓的 → 只有本人可见；
 *   · 不同同盟、不同账号之间互不可见，绝不串池。
 * scope 由服务端从登录态解析（scopeOfUser），客户端无法越权查看。 */
function scopeMatch(t, scope) {
  if (!scope) return true;                       // 无 scope = 内部调用/自测，不过滤
  const vAid = Number(scope.aid) || 0;
  const vUid = Number(scope.uid) || 0;
  if (vAid > 0) return (Number(t.srcAid) || 0) === vAid;
  return (Number(t.srcAid) || 0) === 0 && (Number(t.srcUid) || 0) === vUid;
}

/** 从登录用户解析查看归属（同盟 → rootAid；无盟 → 本人 uid） */
function scopeOfUser(u) {
  if (!u) return null;
  let aid = 0;
  try { aid = db.rootAidOf(Number(u.alliance_id) || 0) || 0; } catch (e) { aid = 0; }
  return { uid: Number(u.id) || 0, aid: aid };
}

function clear() {
  teams = [];
  byId = new Map();
}

/** 冻结实时写入 n 秒（自测用），0 解除 */
function freezeFor(sec) {
  const n = Number(sec) || 0;
  frozenUntil = n > 0 ? Date.now() + n * 1000 : 0;
  return frozenUntil ? Math.round((frozenUntil - Date.now()) / 1000) : 0;
}

// ---- 路由 ----

/**
 * 【2026-12-01 串数据事故】行军列表按「谁抓到的」过滤。
 * 用户口径：只看敌方（除我方以外），且只取**本盟成员抓到的**其他盟数据 ——
 * 不能用别的盟的人抓的数据来同步（union_id=1007 跨服撞号时尤其致命：
 * X108 倾丨天上人间 / X6172 漢丨建宁中兴 / S3597 怀八荒 共用一个编号，
 * 池子里混着三家上报的队伍，页面直接看到「别盟的人在我盟画面上行军」）。
 *
 * 归属只认上报时的登录态 t.srcAid（写入时锁定，mergeTeam 不允许覆盖）。
 * 我方判定复用 land_push 的口径：unionId ∈ 本盟登记 ∪ 盟名匹配 → ours，剔除。
 * 无盟用户 srcAid=0：只收自己账号（srcUid）抓的，同样剔我方（无 scope 时无法判，保守放行）。
 * 历史/自测要看全池：?scope=all（仅本盟账号可用，用于战场总览调试）。
 */
function scopeMarches(arr, viewer, includeOurs) {
  const scope = viewer || null;
  const vAid = Number(scope && scope.aid) || 0;
  const vUid = Number(scope && scope.uid) || 0;
  const scoped = arr.filter(t => {
    if (!scope) return true;
    const a = Number(t && t.srcAid) || 0;
    const u = Number(t && t.srcUid) || 0;
    if (vAid > 0) return a === vAid;          // 本盟数据端抓的
    if (vUid > 0) return a === 0 && u === vUid; // 无盟个人：只认自己抓的
    return false;
  });
  if (includeOurs || vAid <= 0) return scoped;
  // 【2026-12-03】敌我判定统一走 side_of.js（点地 / 行军列表 / 悬浮窗同一份实现）。
  // 以前这里自己抄了一套「名字 > unionId > 盟名」的顺序，名字在前 —— 名字跨服重名
  // 或成员转盟后，敌人会被判成我方剔掉。现在盟名（游戏实时归属）优先。
  const ctx = sideOfMod.contextOf(vAid, { allianceScope: allianceScope, db: db });
  if (!ctx.ownScope && !ctx.ownUnions.length && !ctx.ownNames.length
    && !(ctx.ownMembers && ctx.ownMembers.size)) return scoped;  // 什么都没登记，不猜
  return scoped.filter(t => sideOfMod.sideOfTeam(
    t, ctx.ownScope, ctx.ownUnions, ctx.ownNames, ctx.ownMembers) !== 'ours');
}

// 网页端拉最近列表（默认只给本盟成员抓到的敌方队伍；?scope=all 看全池）
router.get('/march/list', requireAuth, (req, res) => {
  try {
    const all = req.query.scope === 'all';
    const data = list({
      q: req.query.q,
      status: req.query.status,
      state: req.query.state,
      onlyNotArrived: req.query.onlyNotArrived === '1' || req.query.onlyNotArrived === 'true',
      includeNpc: req.query.includeNpc === '1' || req.query.includeNpc === 'true',
      scope: all ? null : scopeOfUser(req.user),
      includeOurs: req.query.includeOurs === '1' || req.query.includeOurs === 'true',
    });
    res.json({
      ok: true,
      count: data.length,
      items: data,
      stats: stateStats(data),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 数据端 / 测试 写入（?noEnrich=1 跳过指纹匹配，自动化测试用）
// 归属只认登录态：同盟账号 → 归该盟；无盟账号 → 归本人
router.post('/march/push', requireAuth, (req, res) => {
  try {
    const noEnrich = req.query.noEnrich === '1' || req.query.noEnrich === 'true';
    const isTest = req.get('X-March-Test') === '1';
    const n = push(req.body && (req.body.data || req.body.items || req.body), null,
      { noEnrich: noEnrich, test: isTest, src: scopeOfUser(req.user) });
    res.json({ ok: true, added: n });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 清空调试用
router.post('/march/clear', requireAuth, (req, res) => {
  try {
    clear();
    // freeze：自测期间冻结实时写入，避免线上数据获取打乱 mock 行数（默认不冻结）
    const frozen = freezeFor(req.body && req.body.freeze);
    res.json({ ok: true, frozen });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ---- 阵容指纹 ----

// 某玩家的指纹（?player=xxx；不传则按证据数取前 N 条）
// 【2026-11-29 指纹共享】march_team_fp 是同盟例外共享表（谁学的都进同一池，
// 写入仍带 src 归属审计），匹配/查询不再按查看者 scope 过滤 —— 否则守军
// 筛选的指纹库会因「个人库断粮」失效（用户实测：土地守军筛选消失的直接根因）。
router.get('/march/fp', requireAuth, (req, res) => {
  try {
    const player = req.query.player;
    const rows = player
      ? fp.listFp(player, null)
      : fp.listFpAll(null, Number(req.query.limit) || 100);
    res.json({ ok: true, count: rows.length, items: rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 从队伍查询（player_team）重建全部指纹
router.post('/march/fp/rebuild', requireAuth, (req, res) => {
  try {
    const r = fp.refreshFromPlayerTeam(Number(req.body && req.body.limit) || 4000,
      { clean: req.body && req.body.clean !== false });
    const total = (db.q.get('SELECT COUNT(*) AS n FROM march_team_fp') || {}).n || 0;
    res.json({ ok: true, ...r, total });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 据点归属（驻守队学来的「这块地是谁的」）
router.get('/march/point', requireAuth, (req, res) => {
  try {
    const rows = db.q.all('SELECT * FROM march_point ORDER BY last_seen DESC LIMIT ?',
      Number(req.query.limit) || 200);
    res.json({ ok: true, count: rows.length, items: rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 手动查一支队伍能匹配到哪些阵容（调参数用）
router.get('/march/match', requireAuth, (req, res) => {
  try {
    const player = String(req.query.player || '').trim();
    const obs = Number(req.query.speed) || 0;
    if (!player || !obs) return res.status(400).json({ ok: false, error: 'need player & speed' });
    const rows = fp.listFp(player, null).map(f => {
      const gap = Math.round((obs - Number(f.panel_speed)) * 10) / 10;
      return {
        teamKey: f.team_key, panelSpeed: f.panel_speed, levelMax: f.level_max,
        evidence: f.evidence_count, source: f.source, gap,
        ratio: Number(f.panel_speed) > 0 ? Math.round(obs / Number(f.panel_speed) * 1000) / 1000 : null,
      };
    });
    res.json({ ok: true, player, speed: obs, items: rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// 数据端经 WS 上报的入口（server.js 调用）
/** 坐标归一化：'478,360' / '478, 360' / [478,360] 都变成 '478,360'。 */
function coordKey(v) {
  const nums = String(v == null ? '' : v).match(/-?\d+/g);
  if (!nums || nums.length < 2) return '';
  return (Number(nums[0]) || 0) + ',' + (Number(nums[1]) || 0);
}

/** 队伍精简行（给「点地块弹队伍」用）：只留界面要显示的字段，含武将兵种。 */
function slimTeam(t, dir) {
  return {
    id: t.id,
    player: t.player,
    alliance: t.alliance,
    state: t.state,
    stateLabel: t.stateLabel,
    status: t.status,
    dir: dir,                       // to=正在去这格 / from=从这格出发（回程）
    fromCoord: t.fromCoord,
    toCoord: t.toCoord,
    arriveAt: t.arriveAt,
    remainSec: t.remainSec,
    totalSec: t.totalSec,
    teamType: t.teamType,
    pointName: t.pointName,
    inPoint: t.inPoint === true,
    heroes: (t.heroes || []).map(h => ({
      name: h.name,
      level: h.level,
      position: h.position,
      troopName: h.troopName || null,
      troopCode: h.troopCode == null ? null : h.troopCode
    })),
    // 敌方队伍的武将游戏不下发（卡牌串全 0），但阵位兵种是公开的
    troopTypes: t.troopTypes || [],
    troopSeats: (t.troopSeats || []).map(s => ({ position: s.position, troop: s.troopName || null }))
  };
}

/**
 * 某坐标上的队伍（5028 实时行军，内存态）。
 * dir=to：正在往这格去（含驻守/调动/出征/撤退）；dir=from：刚从这格出发（回程）。
 * scope：查看者归属（{uid, aid}），只返回该盟/本人抓到的队伍。
 */
function teamsAt(x, y, scope) {
  const cx = Number(x), cy = Number(y);
  if (!isFinite(cx) || !isFinite(cy)) return [];
  const key = cx + ',' + cy;
  const out = [];
  const nowMs = Date.now();
  for (const t of teams) {
    if (isStale(t, nowMs)) continue;
    if (!scopeMatch(t, scope)) continue;
    let dir = '';
    if (coordKey(t.toCoord) === key) dir = 'to';
    else if (coordKey(t.fromCoord) === key) dir = 'from';
    else if (coordKey(t.anchorCoord) === key) dir = 'anchor';
    if (!dir) continue;
    try { refreshCountdown(t); } catch (e) { /* ignore */ }
    out.push(slimTeam(t, dir));
  }
  // 正在赶来的排前面，其次按剩余时间
  out.sort((a, b) => {
    const ra = a.dir === 'to' ? 0 : 1;
    const rb = b.dir === 'to' ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return (Number(a.remainSec) || 1e9) - (Number(b.remainSec) || 1e9);
  });
  return out;
}

function handleWsMarchTeam(msg, clientId, ws) {
  // 【2026-11-28 数据隔离】归属只认 WS 会话身份（登录账号 → 同盟 rootAid / 本人 uid），
  // 报文内容一律不采信；未登录连接在上游闸门已被拒收，走不到这里。
  const src = ws ? { uid: ws.__userId, aid: db.rootAidOf(Number(ws.__allianceId) || 0) } : null;
  // scene=true：一帧 5028 = 一份「全场点名册」，用于清持续缺席的驻守残影
  const n = push(msg && (msg.data || msg), clientId, { src: src, scene: true });
  return { kind: 'marchTeam', rows: n };
}

// 启动时把「队伍查询」里已有的阵容算成指纹（一次全量，之后只增量印证）。
// clean=true：先清掉推导型指纹再重建，把早期误收的拆迁队 / 土地守军清出去。
// 不阻塞服务启动：等 db.ready 之后再跑，失败也不影响实时链路。
Promise.resolve(db.ready).then(() => {
  try {
    const r = fp.refreshFromPlayerTeam(4000, { clean: true });
    const total = (db.q.get('SELECT COUNT(*) AS n FROM march_team_fp') || {}).n || 0;
    const sk = r.skipKinds || {};
    console.log('[march] 阵容指纹库就绪：扫描 ' + r.scanned + ' 套，入库 ' + total + ' 条，'
      + '挡掉 ' + (r.skipped || 0) + ' 套（资源地守军 ' + (sk.land || 0)
      + '、城池守军 ' + (sk.city || 0) + '、NPC 目标 ' + (sk.npc || 0)
      + '、拆迁 ' + (sk.demolish || 0) + '）');
    if (r.skipSample && r.skipSample.length) {
      console.log('[march] 挡掉的样例：' + r.skipSample.join('；'));
    }
  } catch (e) {
    console.warn('[march] 指纹库初始化失败:', e.message);
  }
}).catch(() => { /* db 没起来就算了 */ });

module.exports = {
  router,
  push,
  list,
  clear,
  normalize,
  mergeTeam,
  isStale,
  refreshCountdown,
  handleWsMarchTeam,
  teamsAt,
  stateStats,
  enrich,
  scopeOfUser,
  scopeMarches,
  scopeMatch,
  isNpcTeam,
};
