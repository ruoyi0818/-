// lineups.js — 阵容对位 / 推演推荐 / 推荐回填
// 口径：只使用双方兵力 >= 10000 的野外玩家战报；夜间与攻城样本默认剔除（引擎未建模）。
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Worker } = require('worker_threads');
const DB = require('./db');
const features = require('./features');
const C = require('./sim/canonical');

const { DATA } = C.loadEngine();
const router = express.Router();

function wrap(fn) {
  return async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (err) { res.status(500).json({ error: (err && err.message) || String(err) }); }
  };
}
function pct(v) { return Math.round((Number(v) || 0) * 1000) / 10; }
function round3(v) { return Math.round((Number(v) || 0) * 1000) / 1000; }
function sum(arr) { return arr.reduce((a, b) => a + b, 0); }

function pickFilters(src) {
  const s = src || {};
  const bool = v => v === true || v === '1' || v === 'true';
  return {
    dateFrom: String(s.dateFrom || '').trim(),
    dateTo: String(s.dateTo || '').trim(),
    ourAlliance: String(s.ourAlliance || '').trim(),
    enemyAlliance: String(s.enemyAlliance || '').trim(),
    minLevel: Math.max(0, Number(s.minLevel) || 0),
    minTroops: Math.max(0, Number(s.minTroops) || 0),
    maxTroops: Math.max(0, Number(s.maxTroops) || 0),
    includeNight: bool(s.includeNight),
    includeSiege: bool(s.includeSiege)
  };
}

function teamMetrics(team) {
  const heroes = team || [];
  if (!heroes.length) return { minLevel: 0, avgLevel: 0, troops: 0 };
  const levels = heroes.map(h => Number(h.level) || 0);
  return {
    minLevel: Math.min.apply(null, levels),
    avgLevel: Math.round((sum(levels) / heroes.length) * 10) / 10,
    troops: sum(heroes.map(h => Number(h.troops) || 0))
  };
}

function passesTeam(team, opts) {
  const m = teamMetrics(team);
  if (opts.minLevel && m.minLevel < opts.minLevel) return false;
  if (opts.minTroops && m.troops < opts.minTroops) return false;
  if (opts.maxTroops && m.troops > opts.maxTroops) return false;
  return true;
}

function isNight(timeStr) {
  const m = /(?:^|[ T])(\d{1,2}):\d{2}/.exec(String(timeStr || ''));
  if (!m) return false;
  const h = Number(m[1]);
  return h >= 22 || h < 8;
}

function orient(row, opts) {
  const aU = row.attack_union_name || '';
  const dU = row.defend_union_name || '';
  const oA = opts.ourAlliance;
  const eA = opts.enemyAlliance;
  if (oA && eA) {
    if (aU === oA && dU === eA) return { our: 'attack', enemy: 'defend' };
    if (dU === oA && aU === eA) return { our: 'defend', enemy: 'attack' };
    return null;
  }
  if (oA) {
    if (aU === oA && dU !== oA) return { our: 'attack', enemy: 'defend' };
    if (dU === oA && aU !== oA) return { our: 'defend', enemy: 'attack' };
    if (aU === oA) return { our: 'attack', enemy: 'defend' };
    return null;
  }
  if (eA) {
    if (aU === eA && dU !== eA) return { our: 'defend', enemy: 'attack' };
    if (dU === eA && aU !== eA) return { our: 'attack', enemy: 'defend' };
    if (dU === eA) return { our: 'attack', enemy: 'defend' };
    return null;
  }
  return { our: 'attack', enemy: 'defend' };
}

function sideOf(row, side) {
  return side === 'attack'
    ? {
        player: row.attack_name || '', union: row.attack_union_name || '',
        heroes: row.attackHeroInfo || [], hp: Number(row.attack_hp) || 0,
        now: Number(row.attack_now) || 0, role: 'attack'
      }
    : {
        player: row.defend_name || '', union: row.defend_union_name || '',
        heroes: row.defendHeroInfo || [], hp: Number(row.defend_hp) || 0,
        now: Number(row.defend_now) || 0, role: 'defend'
      };
}

function normalize(opts, rowsOverride) {
  const rows = rowsOverride || DB.getLineupBattleRows(opts);
  const stats = {
    scanned: rows.length, included: 0,
    excludedNight: 0, excludedLineup: 0, excludedFilter: 0, excludedResult: 0, excludedSide: 0
  };
  const battles = [];
  for (const row of rows) {
    const time = row.time_str || '';
    if (!opts.includeNight && isNight(time)) { stats.excludedNight++; continue; }
    const dir = orient(row, opts);
    if (!dir) { stats.excludedSide++; continue; }
    const ourSide = sideOf(row, dir.our);
    const enemySide = sideOf(row, dir.enemy);
    const ourTeam = C.canonicalTeam(DATA, ourSide.heroes);
    const enemyTeam = C.canonicalTeam(DATA, enemySide.heroes);
    const enemyKey = C.lineupKey(enemyTeam);
    if (!enemyKey) { stats.excludedLineup++; continue; }
    if (!passesTeam(enemyTeam, opts)) { stats.excludedFilter++; continue; }
    const outcome = DB.outcomeOf(Number(row.result), dir.our);
    if (!outcome) { stats.excludedResult++; continue; }
    const ourKey = C.lineupKey(ourTeam);
    const attackSide = dir.our === 'attack' ? { key: ourKey, team: ourTeam, union: ourSide.union, player: ourSide.player }
      : { key: enemyKey, team: enemyTeam, union: enemySide.union, player: enemySide.player };
    const defendSide = dir.our === 'attack' ? { key: enemyKey, team: enemyTeam, union: enemySide.union, player: enemySide.player }
      : { key: ourKey, team: ourTeam, union: ourSide.union, player: ourSide.player };
    battles.push({
      id: row.id,
      time,
      resultCode: Number(row.result) || 0,
      resultStr: row.result_str || '',
      widName: row.wid_name || '',
      x: row.x_coord, y: row.y_coord,
      outcome,
      ourKey,
      enemyKey,
      ourTeam,
      enemyTeam,
      ourPlayer: ourSide.player,
      ourUnion: ourSide.union,
      enemyPlayer: enemySide.player,
      enemyUnion: enemySide.union,
      ourRole: dir.our,
      enemyRole: dir.enemy,
      attackKey: attackSide.key,
      defendKey: defendSide.key,
      attackUnion: attackSide.union,
      defendUnion: defendSide.union,
      attackPlayer: attackSide.player,
      defendPlayer: defendSide.player
    });
  }
  stats.included = battles.length;
  return { battles, stats };
}

function heroDisplay(h) {
  if (!h) return null;
  return {
    heroId: h.heroId,
    heroName: h.heroName,
    level: h.level,
    troops: h.troops,
    posName: h.posName,
    posIdx: h.posIdx,
    troopName: h.troopName,
    redStar: h.redStar,
    tacticNames: (h.skills || []).filter(Boolean).map(s => s.name).filter(Boolean),
    mainTactic: h.mainTactic && h.mainTactic.name,
    gearName: h.gearName,
    gearLevel: h.gearLevel,
    fourthName: h.fourth ? h.fourth.name : '',
    attrs: h.attrs,
    alloc: h.alloc
  };
}
function teamDisplay(team) {
  return (team || []).map(heroDisplay).filter(Boolean).sort((a, b) => b.posIdx - a.posIdx);
}

function candidateFromRow(row) {
  // 统一解码：代号化后的 BLOB(Uint8Array) 与老明文 JSON 都能读
  const heros = DB.parseHeroJson(row.heros);
  const team = C.canonicalTeam(DATA, Array.isArray(heros) ? heros : []);
  const key = C.lineupKey(team);
  if (!key) return null;
  const units = C.buildSimUnits(DATA, team);
  if (units.length !== 3) return null;
  return {
    key,
    name: row.team_key || team.map(h => h.heroName).join(' / '),
    roleName: row.role_name || '',
    alliance: row.alliance_name || '',
    updateTime: row.update_time || '',
    levelMax: Number(row.level_max) || 0,
    heroes: teamDisplay(team),
    units
  };
}

function candidateFromArchiveRow(row, user) {
  let heroes = [];
  try { heroes = JSON.parse(row.heroes || '[]'); } catch (_) { heroes = []; }
  const team = C.canonicalTeam(DATA, Array.isArray(heroes) ? heroes : []);
  const key = C.lineupKey(team);
  if (!key) return null;
  const units = C.buildSimUnits(DATA, team);
  if (units.length !== 3) return null;
  return {
    key,
    name: row.name || team.map(h => h.heroName).join(' / '),
    roleName: (user && (user.nickname || user.game_name)) || '',
    alliance: '',
    updateTime: row.updated_at || '',
    levelMax: Math.max.apply(null, team.map(h => Number(h.level) || 0)),
    heroes: teamDisplay(team),
    units,
    source: 'archive'
  };
}

function candidatePool(alliance, limit, user) {
  const seen = new Set();
  const out = [];
  if (user && user.id) {
    for (const row of DB.getSavedTeamCandidateRows(user.id)) {
      const c = candidateFromArchiveRow(row, user);
      if (!c || seen.has(c.key)) continue;
      seen.add(c.key);
      out.push(c);
      if (out.length >= (limit || 300)) break;
    }
  }
  if (out.length < (limit || 300)) {
    for (const row of DB.getLineupCandidateRows(alliance)) {
      const c = candidateFromRow(row);
      if (!c || seen.has(c.key)) continue;
      seen.add(c.key);
      out.push(c);
      if (out.length >= (limit || 300)) break;
    }
  }
  return out;
}

// 队伍库为空或落后时，用战报里我方实际出现过的阵容补齐候选
function candidateFromBattle(b) {
  const units = C.buildSimUnits(DATA, b.ourTeam);
  if (units.length !== 3 || !b.ourKey) return null;
  return {
    key: b.ourKey,
    name: b.ourTeam.map(h => h.heroName).join(' / '),
    roleName: b.ourPlayer || '',
    alliance: b.ourUnion || '',
    updateTime: b.time || '',
    levelMax: Math.max.apply(null, b.ourTeam.map(h => Number(h.level) || 0)),
    heroes: teamDisplay(b.ourTeam),
    units
  };
}

function mergeBattlePool(pool, battles) {
  const seen = new Set(pool.map(c => c.key));
  const out = pool.slice();
  for (const b of battles) {
    if (!b.ourKey || seen.has(b.ourKey)) continue;
    const c = candidateFromBattle(b);
    if (!c) continue;
    seen.add(c.key);
    out.push(c);
  }
  return out;
}

function observeOurLineups(battles, enemyKey) {  const map = new Map();
  for (const b of battles) {
    if (enemyKey && b.enemyKey !== enemyKey) continue;
    if (!b.ourKey) continue;
    let s = map.get(b.ourKey);
    if (!s) {
      s = { battles: 0, win: 0, draw: 0, lose: 0, lastTime: '', team: b.ourTeam };
      map.set(b.ourKey, s);
    }
    s.battles++;
    s[b.outcome]++;
    if (!s.lastTime || b.time > s.lastTime) s.lastTime = b.time;
  }
  return map;
}

function unitsSig(units) {  return (units || []).map(u => [
    u.heroId, u.level, u.troops, u.troopType,
    (u.tacticIds || []).join('.'), u.mainTacticLevel,
    JSON.stringify(u.alloc || {}), u.treasureId, u.treasureLevel,
    u.treasureFourth, u.treasureFourthTier, u.redStar
  ].join(',')).join('|');
}

// 推荐回填：不预设攻守方向，按双方阵容签名对齐，再按推荐时保存的我方阵营判定胜负
function verificationBattles(dateFrom) {
  const rows = DB.getLineupBattleRows(dateFrom ? { dateFrom } : {});
  const out = [];
  for (const row of rows) {
    const time = row.time_str || '';
    if (isNight(time)) continue;
    const attackTeam = C.canonicalTeam(DATA, row.attackHeroInfo || []);
    const defendTeam = C.canonicalTeam(DATA, row.defendHeroInfo || []);
    const attackKey = C.lineupKey(attackTeam);
    const defendKey = C.lineupKey(defendTeam);
    if (!attackKey || !defendKey) continue;
    out.push({
      time,
      result: Number(row.result) || 0,
      attackKey, defendKey,
      attackUnion: row.attack_union_name || '',
      defendUnion: row.defend_union_name || ''
    });
  }
  return out;
}

/* ---------------- 任务队列 ---------------- */
const jobs = new Map();
const jobByKey = new Map();
const recCache = new Map();
const matrixCache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

// 同时在跑的推演线程数 / 排队长度。默认 2 + 24：小服务器上既不会互相抢核，
// 也够「几个人同时点一下」用。可用 CRM_SIM_CONCURRENCY / CRM_SIM_QUEUE 覆盖。
const MAX_RUNNING = Math.max(1, Math.min(8, Number(process.env.CRM_SIM_CONCURRENCY) || 2));
const MAX_QUEUED = Math.max(1, Math.min(200, Number(process.env.CRM_SIM_QUEUE) || 24));
let runningWorkers = 0;
const queue = [];

function cacheGet(cache, key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) { cache.delete(key); return null; }
  return hit.value;
}
function cacheSet(cache, key, value) {
  if (cache.size > 40) {
    const first = cache.keys().next().value;
    cache.delete(first);
  }
  cache.set(key, { value, expires: Date.now() + CACHE_TTL });
}

function optionalUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : (req.query.token || null);
  if (!token) return null;
  try { return features.userFromToken(token); } catch (_) { return null; }
}

function startJob(workerData, meta) {
  if (meta.cacheKey && jobByKey.has(meta.cacheKey)) {
    const running = jobs.get(jobByKey.get(meta.cacheKey));
    if (running && running.status === 'running') return running;
  }
  const id = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  for (const [jid, job] of jobs) {
    if (now - job.createdAt > 30 * 60 * 1000) jobs.delete(jid);
  }
  const job = {
    id, status: 'running', progress: 0, total: 0, result: null, error: null,
    createdAt: now, kind: meta.kind, meta, queued: false
  };
  jobs.set(id, job);
  if (meta.cacheKey) jobByKey.set(meta.cacheKey, id);

  // 并发闸门：一个批次本身就是单线程串行（lineup-worker.js 里两层 for），
  // 同时开满只会互相抢核，把主线程（sql.js 全库驻内存）和 WS 广播一起拖慢。
  // 对接口表现没有任何改变——仍然是「投递拿 jobId → 轮询 /job/:id」，排队期间 status 保持 running、progress 0。
  if (runningWorkers >= MAX_RUNNING) {
    if (queue.length >= MAX_QUEUED) {
      job.status = 'error';
      job.error = '当前推演任务已满，请稍后再试';
      if (meta.cacheKey) jobByKey.delete(meta.cacheKey);
      return job;
    }
    job.queued = true;
    queue.push({ job, workerData, meta });
    return job;
  }
  spawnJob(job, workerData, meta);
  return job;
}

function spawnJob(job, workerData, meta) {
  runningWorkers++;
  let released = false;
  // 无论正常结束、报错还是线程异常退出，都必须把名额还回去并把队首放出来
  const release = () => {
    if (released) return;
    released = true;
    runningWorkers = Math.max(0, runningWorkers - 1);
    const next = queue.shift();
    if (next) { next.job.queued = false; spawnJob(next.job, next.workerData, next.meta); }
  };

  let worker;
  try {
    worker = new Worker(path.join(__dirname, 'sim', 'lineup-worker.js'), { workerData });
  } catch (err) {
    job.status = 'error';
    job.error = err.message;
    if (meta.cacheKey) jobByKey.delete(meta.cacheKey);
    release();
    return;
  }
  worker.on('message', msg => {
    if (!msg || !msg.type) return;
    if (msg.type === 'progress') {
      job.progress = msg.done || 0;
      job.total = msg.total || 0;
    } else if (msg.type === 'done') {
      job.result = msg.result;
      job.status = 'done';
      job.progress = job.total || job.progress;
      if (meta.kind === 'recommend') finishRecommend(job, meta);
      if (meta.cacheKey && job.result) {
        cacheSet(meta.cacheKey.startsWith('mx:') ? matrixCache : recCache, meta.cacheKey, job.result);
      }
      if (meta.cacheKey) jobByKey.delete(meta.cacheKey);
      worker.terminate().catch(() => {});
    } else if (msg.type === 'error') {
      job.status = 'error';
      job.error = msg.message || '推演失败';
      if (meta.cacheKey) jobByKey.delete(meta.cacheKey);
      worker.terminate().catch(() => {});
    }
  });
  worker.on('error', err => {
    job.status = 'error';
    job.error = (err && err.message) || String(err);
    if (meta.cacheKey) jobByKey.delete(meta.cacheKey);
  });
  worker.on('exit', code => {
    if (job.status === 'running') {
      job.status = 'error';
      job.error = '推演线程异常退出（' + code + '）';
      if (meta.cacheKey) jobByKey.delete(meta.cacheKey);
    }
    release();
  });
}

function saveRecommendation(user, result, info) {
  if (!user || !result || !result.best) return null;
  try {
    const id = DB.insertLineupRecommendation({
      userId: user.id,
      enemyKey: info.enemyKey,
      enemyName: info.enemyName,
      enemyAlliance: info.enemyAlliance,
      ourKey: result.best.key,
      ourName: result.best.name,
      ourAlliance: info.ourAlliance,
      runs: result.runs,
      simWin: result.best.wins / result.runs,
      simDraw: result.best.draws / result.runs,
      simLose: result.best.losses / result.runs,
      simScore: result.best.combined
    });
    result.logId = id;
    return id;
  } catch (err) { return null; }
}

function finishRecommend(job, meta) {
  const result = job.result;
  if (!result || !Array.isArray(result.results)) return;
  const obsMap = meta.observed || new Map();
  for (const r of result.results) {
    const o = obsMap.get(r.key) || { battles: 0, win: 0, draw: 0, lose: 0 };
    r.observed = {
      battles: o.battles || 0, win: o.win || 0, draw: o.draw || 0, lose: o.lose || 0,
      winRate: o.battles ? pct(o.win / o.battles) : null
    };
    r.simWinRate = pct(r.wins / r.runs);
    r.simDrawRate = pct(r.draws / r.runs);
    r.simLoseRate = pct(r.losses / r.runs);
    r.simLower = round3(C.wilsonLower(r.wins, r.runs));
    r.obsLower = o.battles ? round3(C.wilsonLower(o.win, o.battles)) : 0;
    r.combined = o.battles >= 20
      ? round3(0.6 * r.simLower + 0.4 * r.obsLower)
      : round3(r.simLower);
    r.basis = o.battles >= 20 ? 'sim+obs' : 'sim';
    r.avgRounds = r.runs ? Math.round((r.roundsSum / r.runs) * 10) / 10 : 0;
    r.avgRemain = r.runs ? Math.round(r.remainSum / r.runs) : 0;
  }
  result.results.sort((a, b) => b.combined - a.combined || b.simLower - a.simLower || b.simWinRate - a.simWinRate);
  result.best = result.results[0] || null;
  saveRecommendation(meta.user, result, meta);
}

function decorateRecommendResult(result) {
  if (!result || !Array.isArray(result.results)) return result;
  result.results.forEach(r => {
    r.simWinRate = pct(r.wins / r.runs);
    r.simDrawRate = pct(r.draws / r.runs);
    r.simLoseRate = pct(r.losses / r.runs);
    r.simLower = r.simLower != null ? r.simLower : round3(C.wilsonLower(r.wins, r.runs));
    r.combined = r.combined != null ? r.combined : r.simLower;
  });
  return result;
}

/* ---------------- 路由 ---------------- */

router.get('/facets', wrap((req, res) => {
  res.json(DB.getLineupFacets());
}));

// 敌军阵容聚合
router.get('/summary', wrap((req, res) => {
  const opts = pickFilters(req.query);
  const minSample = Math.max(1, Number(req.query.minSample) || 1);
  const { battles, stats } = normalize(opts);
  const map = new Map();
  for (const b of battles) {
    let L = map.get(b.enemyKey);
    if (!L) {
      L = {
        key: b.enemyKey, heroes: teamDisplay(b.enemyTeam), units: C.buildSimUnits(DATA, b.enemyTeam),
        battles: 0, win: 0, draw: 0, lose: 0,
        troops: 0, levels: 0, players: new Set(), unions: new Set(),
        ourKeys: new Set(), lastTime: b.time, firstTime: b.time
      };
      map.set(b.enemyKey, L);
    }
    L.battles++;
    L[b.outcome]++;
    const m = teamMetrics(b.enemyTeam);
    L.troops += m.troops;
    L.levels += m.avgLevel;
    if (b.enemyPlayer) L.players.add(b.enemyPlayer);
    if (b.enemyUnion) L.unions.add(b.enemyUnion);
    if (b.ourKey) L.ourKeys.add(b.ourKey);
    if (b.time > L.lastTime) L.lastTime = b.time;
    if (b.time < L.firstTime) L.firstTime = b.time;
  }
  const lineups = [...map.values()]
    .filter(x => x.battles >= minSample)
    .map(x => ({
      key: x.key,
      heroes: x.heroes,
      units: x.units,
      battles: x.battles,
      win: x.win, draw: x.draw, lose: x.lose,
      winRate: pct(x.win / x.battles),
      drawRate: pct(x.draw / x.battles),
      loseRate: pct(x.lose / x.battles),
      score: pct((x.win + x.draw * 0.5) / x.battles),
      avgTroops: Math.round(x.troops / x.battles),
      avgLevel: Math.round((x.levels / x.battles) * 10) / 10,
      players: [...x.players],
      unions: [...x.unions],
      ourLineupCount: x.ourKeys.size,
      lastTime: x.lastTime,
      firstTime: x.firstTime
    }))
    .sort((a, b) => b.battles - a.battles || b.winRate - a.winRate);

  res.json({
    lineups,
    stats,
    facets: DB.getLineupFacets(),
    filters: opts,
    note: '样本：野外玩家对战，双方兵力≥10000；夜间（22:00–08:00）与攻城/要塞样本默认剔除。'
  });
}));

// 单个敌军阵容的观测对位
router.get('/detail', wrap((req, res) => {
  const opts = pickFilters(req.query);
  const key = String(req.query.key || '');
  if (!key) return res.status(400).json({ error: '缺少阵容 key' });
  const { battles, stats } = normalize(opts);
  const rows = battles.filter(b => b.enemyKey === key);
  if (!rows.length) return res.status(404).json({ error: '没有匹配到该阵容的战报' });

  const enemyTeam = rows[0].enemyTeam;
  const map = new Map();
  for (const b of rows) {
    const k = b.ourKey || 'unknown';
    let g = map.get(k);
    if (!g) {
      g = {
        key: b.ourKey,
        heroes: teamDisplay(b.ourTeam),
        units: b.ourKey ? C.buildSimUnits(DATA, b.ourTeam) : [],
        battles: 0, win: 0, draw: 0, lose: 0,
        players: new Set(), lastTime: b.time
      };
      map.set(k, g);
    }
    g.battles++;
    g[b.outcome]++;
    if (b.ourPlayer) g.players.add(b.ourPlayer);
    if (b.time > g.lastTime) g.lastTime = b.time;
  }
  const matchups = [...map.values()]
    .map(g => ({
      key: g.key,
      heroes: g.heroes,
      units: g.units,
      battles: g.battles,
      win: g.win, draw: g.draw, lose: g.lose,
      winRate: pct(g.win / g.battles),
      drawRate: pct(g.draw / g.battles),
      loseRate: pct(g.lose / g.battles),
      score: pct((g.win + g.draw * 0.5) / g.battles),
      players: [...g.players],
      lastTime: g.lastTime
    }))
    .sort((a, b) => b.battles - a.battles);

  const totals = { battles: rows.length, win: 0, draw: 0, lose: 0 };
  rows.forEach(b => { totals[b.outcome]++; });
  res.json({
    key,
    enemy: {
      key,
      heroes: teamDisplay(enemyTeam),
      units: C.buildSimUnits(DATA, enemyTeam),
      players: [...new Set(rows.map(b => b.enemyPlayer).filter(Boolean))],
      unions: [...new Set(rows.map(b => b.enemyUnion).filter(Boolean))],
      avgTroops: Math.round(sum(rows.map(b => teamMetrics(b.enemyTeam).troops)) / rows.length),
      avgLevel: Math.round((sum(rows.map(b => teamMetrics(b.enemyTeam).avgLevel)) / rows.length) * 10) / 10
    },
    totals: {
      battles: totals.battles, win: totals.win, draw: totals.draw, lose: totals.lose,
      winRate: pct(totals.win / totals.battles),
      drawRate: pct(totals.draw / totals.battles),
      loseRate: pct(totals.lose / totals.battles)
    },
    matchups,
    battles: rows.slice(0, 100).map(b => ({
      id: b.id, time: b.time, outcome: b.outcome, resultStr: b.resultStr,
      ourPlayer: b.ourPlayer, enemyPlayer: b.enemyPlayer,
      ourKey: b.ourKey, ourUnion: b.ourUnion, enemyUnion: b.enemyUnion
    })),
    stats,
    filters: opts
  });
}));

// 我方候选池
router.get('/candidates', wrap((req, res) => {
  const alliance = String(req.query.alliance || '');
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
  res.json({ candidates: candidatePool(alliance, limit, optionalUser(req)) });
}));

// 推演推荐（后台任务）
router.post('/recommend', wrap((req, res) => {
  const body = req.body || {};
  const opts = pickFilters(body);
  const enemyKey = String(body.enemyKey || '');
  if (!enemyKey) return res.status(400).json({ error: '缺少敌方阵容 key' });
  const runs = Math.max(50, Math.min(1000, Number(body.runs) || 200));
  const top = Math.max(4, Math.min(16, Number(body.top) || 10));
  const { battles } = normalize(opts);
  const enemyBattle = battles.find(b => b.enemyKey === enemyKey);
  if (!enemyBattle) return res.status(404).json({ error: '筛选条件下没有该敌方阵容的战报' });

  const observed = observeOurLineups(battles, enemyKey);
  const user = optionalUser(req);
  const pool = mergeBattlePool(candidatePool(opts.ourAlliance, 300, user), battles)
    .filter(c => c.units.length === 3)
    .sort((a, b) => {
      const oa = observed.get(a.key) || { battles: 0 };
      const ob = observed.get(b.key) || { battles: 0 };
      return (b.source === 'archive') - (a.source === 'archive')
        || ob.battles - oa.battles || b.levelMax - a.levelMax
        || String(b.updateTime).localeCompare(String(a.updateTime));
    });
  const chosen = pool.slice(0, top);
  if (!chosen.length) {
    return res.status(400).json({
      error: opts.ourAlliance
        ? '队伍库中没有该同盟的可用候选队伍，请先在数据端同步队伍或换一个我方同盟'
        : '队伍库暂无可用候选队伍，请先在数据端同步队伍'
    });
  }

  const enemyUnits = C.buildSimUnits(DATA, enemyBattle.enemyTeam);
  const cacheKey = 'rc:' + crypto.createHash('md5').update(JSON.stringify({
    enemyKey, enemyUnits: unitsSig(enemyUnits),
    candidates: chosen.map(c => c.key + ':' + unitsSig(c.units)),
    runs, filters: opts
  })).digest('hex');
  const cached = cacheGet(recCache, cacheKey);
  if (cached) {
    const result = decorateRecommendResult(cached);
    const cachedUser = optionalUser(req);
    saveRecommendation(cachedUser, result, {
      enemyKey,
      enemyName: enemyBattle.enemyPlayer || teamDisplay(enemyBattle.enemyTeam).map(h => h.heroName).join(' / '),
      enemyAlliance: enemyBattle.enemyUnion,
      ourAlliance: opts.ourAlliance
    });
    return res.json({ cached: true, result });
  }

  const enemyName = enemyBattle.enemyPlayer || teamDisplay(enemyBattle.enemyTeam).map(h => h.heroName).join(' / ');
  const workerData = {
    type: 'recommend',
    runs,
    seed: parseInt(cacheKey.slice(3, 11), 16) >>> 0,
    enemy: {
      key: enemyKey,
      name: enemyName,
      alliance: enemyBattle.enemyUnion,
      heroes: teamDisplay(enemyBattle.enemyTeam),
      units: enemyUnits
    },
    candidates: chosen.map(c => ({
      key: c.key, name: c.name, alliance: c.alliance,
      players: [c.roleName].filter(Boolean),
      heroes: c.heroes, units: c.units,
      observed: observed.get(c.key) ? {
        battles: observed.get(c.key).battles,
        win: observed.get(c.key).win,
        draw: observed.get(c.key).draw,
        lose: observed.get(c.key).lose
      } : { battles: 0, win: 0, draw: 0, lose: 0 }
    }))
  };
  const job = startJob(workerData, {
    kind: 'recommend', cacheKey, user,
    observed,
    enemyKey, enemyName,
    enemyAlliance: enemyBattle.enemyUnion,
    ourAlliance: opts.ourAlliance
  });
  res.json({
    jobId: job.id,
    cached: false,
    candidates: chosen.length,
    runs,
    note: '候选来自队伍库；模拟固定我方为攻方、敌方为守方，野外、满设施、士气100、8回合。'
  });
}));

// 对位矩阵（后台任务）
router.post('/matrix', wrap((req, res) => {
  const body = req.body || {};
  const opts = pickFilters(body);
  const runs = Math.max(20, Math.min(200, Number(body.runs) || 50));
  const grid = Math.max(2, Math.min(10, Number(body.grid || body.gridSize) || 5));
  const { battles } = normalize(opts);
  if (!battles.length) return res.status(400).json({ error: '筛选条件下没有可用战报' });

  const enemyMap = new Map();
  for (const b of battles) {
    let e = enemyMap.get(b.enemyKey);
    if (!e) { e = { key: b.enemyKey, team: b.enemyTeam, battles: 0 }; enemyMap.set(b.enemyKey, e); }
    e.battles++;
  }
  const enemies = [...enemyMap.values()].sort((a, b) => b.battles - a.battles)
    .slice(0, grid)
    .map(e => ({
      key: e.key, name: e.key, heroes: teamDisplay(e.team),
      units: C.buildSimUnits(DATA, e.team)
    }))
    .filter(e => e.units.length === 3);

  const observedAll = observeOurLineups(battles, null);
  const candidates = mergeBattlePool(candidatePool(opts.ourAlliance, 300), battles)
    .filter(c => c.units.length === 3)
    .sort((a, b) => (observedAll.get(b.key) || { battles: 0 }).battles - (observedAll.get(a.key) || { battles: 0 }).battles
      || b.levelMax - a.levelMax)
    .slice(0, grid);
  if (!enemies.length || !candidates.length) {
    return res.status(400).json({ error: '矩阵需要的敌方阵容或候选队伍不足' });
  }
  const cacheKey = 'mx:' + crypto.createHash('md5').update(JSON.stringify({
    enemies: enemies.map(e => e.key + ':' + unitsSig(e.units)),
    candidates: candidates.map(c => c.key + ':' + unitsSig(c.units)),
    runs, filters: opts
  })).digest('hex');
  const cached = cacheGet(matrixCache, cacheKey);
  if (cached) return res.json({ cached: true, result: cached });

  const job = startJob({
    type: 'matrix',
    runs,
    seed: parseInt(cacheKey.slice(3, 11), 16) >>> 0,
    enemies,
    candidates
  }, { kind: 'matrix', cacheKey });
  res.json({ jobId: job.id, cached: false, grid: { enemies: enemies.length, candidates: candidates.length } });
}));

router.get('/job/:id', wrap((req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在或已过期' });
  res.json({
    id: job.id,
    status: job.status,
    progress: job.progress,
    total: job.total,
    error: job.error,
    result: job.result
  });
}));

// 推荐记录 / 后续战报回填
router.get('/recommendations', wrap((req, res) => {
  const user = optionalUser(req);
  if (!user) return res.json({ loginRequired: true, items: [], stats: {} });
  const rows = DB.listLineupRecommendations(user.id, 30);
  if (!rows.length) return res.json({ loginRequired: false, items: [], stats: { total: 0, verified: 0, hitRate: 0, avgDeviation: 0 } });

  const earliest = rows.map(r => String(r.created_at || '')).sort()[0] || '';
  const allBattles = verificationBattles(earliest.slice(0, 10));

  const items = rows.map(r => {
    const obs = { battles: 0, win: 0, draw: 0, lose: 0 };
    if (r.our_key && r.enemy_key) {
      for (const b of allBattles) {
        if (b.time <= String(r.created_at || '')) continue;
        let ourSide = null;
        if (b.attackKey === r.our_key && b.defendKey === r.enemy_key) ourSide = 'attack';
        else if (b.defendKey === r.our_key && b.attackKey === r.enemy_key) ourSide = 'defend';
        if (!ourSide) continue;
        const ourUnion = ourSide === 'attack' ? b.attackUnion : b.defendUnion;
        const enemyUnion = ourSide === 'attack' ? b.defendUnion : b.attackUnion;
        if (r.our_alliance && ourUnion !== r.our_alliance) continue;
        if (r.enemy_alliance && enemyUnion !== r.enemy_alliance) continue;
        const outcome = DB.outcomeOf(b.result, ourSide);
        if (!outcome) continue;
        obs.battles++;
        obs[outcome]++;
      }
    }
    let status = 'pending';
    if (obs.battles >= 5) status = (obs.win / obs.battles) >= 0.5 ? 'hit' : 'miss';
    if (obs.battles !== (r.observed_battles || 0) || status !== r.status) {
      try {
        DB.updateLineupRecommendationObserved(r.id, {
          ...obs, status,
          verifiedAt: new Date().toISOString().replace('T', ' ').slice(0, 19)
        });
      } catch (_) { /* ignore */ }
    }
    return {
      id: r.id,
      createdAt: r.created_at,
      enemyName: r.enemy_name,
      enemyAlliance: r.enemy_alliance,
      ourName: r.our_name,
      ourAlliance: r.our_alliance,
      runs: r.runs,
      simWinRate: pct(r.sim_win),
      simDrawRate: pct(r.sim_draw),
      simLoseRate: pct(r.sim_lose),
      simScore: round3(r.sim_score),
      observed: {
        battles: obs.battles,
        win: obs.win, draw: obs.draw, lose: obs.lose,
        winRate: obs.battles ? pct(obs.win / obs.battles) : null
      },
      deviation: obs.battles ? pct(Math.abs(obs.win / obs.battles - Number(r.sim_win || 0))) : null,
      status
    };
  });

  const verified = items.filter(i => i.observed.battles >= 5);
  const hits = verified.filter(i => i.status === 'hit').length;
  const avgDeviation = verified.length
    ? Math.round((sum(verified.map(i => i.deviation || 0)) / verified.length) * 10) / 10
    : 0;
  res.json({
    loginRequired: false,
    items,
    stats: {
      total: items.length,
      verified: verified.length,
      hitRate: verified.length ? pct(hits / verified.length) : 0,
      avgDeviation,
      observedBattles: sum(items.map(i => i.observed.battles))
    }
  });
}));

exports.router = router;
exports.normalize = normalize;
exports.pickFilters = pickFilters;
