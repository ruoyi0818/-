/* eslint-disable */
/**
 * 战斗模拟引擎服务
 * ------------------------------------------------------------------
 * 网站上的模拟器是纯前端页面，引擎（engine.js）本身不含任何 DOM 代码，
 * 这里用 vm 沙箱把它和 data.js 一起加载到 Node 里直接跑，
 * 好处是客户端可以用原生界面绘制动画，而战斗数值仍来自同一份引擎，
 * 不会出现「网页算一套、客户端算另一套」的偏差。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const os = require('os');
const { Worker } = require('worker_threads');

const WEB_JS = path.resolve(__dirname, '..', 'web', 'simulator', 'js');
const WORKER_FILE = path.resolve(__dirname, 'sim-worker.js');

let ENGINE = null;          // { STZB, DATA, heroById, heroByName, tacticById, treasureByName, troopByName }
let META = null;            // 给客户端用的精简元数据（只算一次）

/* ------------------------------------------------------------------ *
 * 引擎加载
 * ------------------------------------------------------------------ */
function loadEngine() {
  if (ENGINE) return ENGINE;

  const sandbox = {
    console, Math, Date, JSON, Object, Array, Set, Map, Number, String,
    Boolean, RegExp, Error, TypeError, isNaN, parseFloat, parseInt,
    Uint32Array, Float64Array, Int32Array, ArrayBuffer, Promise,
    setTimeout, clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);

  const dataFile = path.join(WEB_JS, 'data.js');
  const engineFile = path.join(WEB_JS, 'engine.js');
  if (!fs.existsSync(dataFile) || !fs.existsSync(engineFile)) {
    throw new Error('找不到模拟器引擎文件：' + WEB_JS);
  }
  vm.runInContext(fs.readFileSync(dataFile, 'utf8'), sandbox, { filename: 'data.js' });
  vm.runInContext(fs.readFileSync(engineFile, 'utf8'), sandbox, { filename: 'engine.js' });

  const DATA = sandbox.STZB_DATA;
  const STZB = sandbox.STZB;
  if (!DATA || !STZB || !STZB.Battle) throw new Error('模拟器引擎初始化失败');

  const heroById = new Map();
  const heroByName = new Map();
  for (const h of DATA.heroes) {
    heroById.set(h.id, h);
    if (!heroByName.has(h.name)) heroByName.set(h.name, h);
  }
  const tacticById = new Map(DATA.tactics.map(t => [t.id, t]));
  const tacticByName = new Map(DATA.tactics.map(t => [t.name, t]));
  const treasureByName = new Map(DATA.treasures.map(t => [t.name, t]));
  const troopByName = new Map(DATA.advancedTroops.map(t => [t.name, t]));

  ENGINE = { STZB, DATA, heroById, heroByName, tacticById, tacticByName, treasureByName, troopByName };
  return ENGINE;
}

/* ------------------------------------------------------------------ *
 * 元数据（图鉴 / 阵容编辑器共用）
 * ------------------------------------------------------------------ */
const POS_LABEL = { front: '前锋', mid: '中军', rear: '大营' };
const POS_INDEX = { front: 0, mid: 1, rear: 2 };

function buildMeta() {
  const E = loadEngine();
  const D = E.DATA;

  const heroes = D.heroes.map(h => ({
    id: h.id,
    name: h.name,
    uniqueName: h.uniqueName,
    country: h.country,
    sex: h.sex,
    quality: h.quality,
    cost: h.cost,
    system: h.system,
    distance: h.distance,
    attack: h.attack, def: h.def, ruse: h.ruse, speed: h.speed, siege: h.siege,
    attGrow: h.attGrow, defGrow: h.defGrow, ruseGrow: h.ruseGrow,
    speedGrow: h.speedGrow, siegeGrow: h.siegeGrow,
    tacticId: h.tacticId,
    tacticName: h.tacticName,
    tacticDesc: h.tacticDesc || '',
    learnTacticId: h.learnTacticId,
    learnTacticName: h.learnTacticName,
    availTroops: h.availTroops || [],
    desc: String(h.desc || '').slice(0, 600),
  }));

  const tactics = D.tactics.map(t => ({
    id: t.id,
    name: t.name,
    kind: t.kind,
    quality: t.quality,
    probability: (t.probability && (t.probability.raw || t.probability.max)) || t.rawProbability || '',
    targetType: t.targetType || '',
    distance: t.distance,
    soldierType: t.soldierType || '',
    tags: t.effectTags || '',
    desc: t.rawDesc || '',
    prepare: t.prepare || 0,
  })).sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));

  const treasures = D.treasures.map(t => ({
    id: t.id,
    name: t.name,
    quality: t.quality,
    type: t.type,
    skills: t.skillNames || [],
    desc: t.skillDesc || '',
  })).sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));

  return {
    ok: true,
    meta: D.meta,
    systems: D.systems,
    positions: [['front', '前锋'], ['mid', '中军'], ['rear', '大营']],
    troops: D.advancedTroops.map(t => ({
      name: t.name, system: t.system, desc: t.desc || '',
      special: t.special || [],
    })),
    traits: (D.generalTraits || []).map(t => ({
      name: t.name, system: t.system, desc: t.desc || '',
    })),
    facilities: D.facilities || [],
    heroes,
    tactics,
    treasures,
  };
}

function meta() {
  if (!META) META = buildMeta();
  return META;
}

/* ------------------------------------------------------------------ *
 * 配置归一化
 * ------------------------------------------------------------------ */
function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}
function clampInt(v, lo, hi, dflt) {
  const n = Math.round(num(v, NaN));
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

/** 单个武将配置：把客户端传来的松散字段收拢成引擎认识的结构 */
function normalizeHero(row) {
  if (!row) return null;
  const E = loadEngine();
  const heroId = Number(row.heroId || row.id || 0);
  if (!heroId || !E.heroById.has(heroId)) return null;
  const hero = E.heroById.get(heroId);
  const level = clampInt(row.level, 1, 50, 40);
  const troops = clampInt(row.troops || row.fullSoldier, 1, 30000, 10000);
  const pos = POS_INDEX[row.position] != null ? row.position
    : (POS_LABEL[row.position] ? row.position : 'rear');
  const tactics = Array.isArray(row.tacticIds) ? row.tacticIds : [];
  const cleanTactics = tactics.map(v => Number(v) || null).filter(Boolean).slice(0, 2);
  const levels = {};
  const rawLevels = row.tacticLevels || {};
  Object.keys(rawLevels).forEach(k => {
    const lv = clampInt(rawLevels[k], 1, 10, 10);
    levels[Number(k)] = lv;
  });
  const alloc = {};
  ['攻击', '防御', '谋略', '速度'].forEach(k => {
    const v = Number(row.alloc && row.alloc[k]);
    if (v > 0) alloc[k] = Math.min(100, Math.round(v));
  });
  const treasureId = Number(row.treasureId) || undefined;
  return {
    heroId,
    level,
    troops,
    position: pos,
    troopType: row.troopType || (hero.availTroops || [])[0] || '',
    traits: (Array.isArray(row.traits) ? row.traits : []).filter(Boolean).slice(0, 2),
    tacticIds: cleanTactics,
    mainTacticLevel: clampInt(row.mainTacticLevel, 1, 10, 10),
    tacticLevels: levels,
    treasureId: treasureId && E.DATA.treasures.some(t => t.id === treasureId) ? treasureId : undefined,
    treasureLevel: clampInt(row.treasureLevel, 0, 10, 10),
    alloc,
  };
}

function normalizeSide(side, dfltName) {
  const heroes = (Array.isArray(side && side.heroes) ? side.heroes : [])
    .map(normalizeHero).filter(Boolean).slice(0, 3);
  if (!heroes.length) throw new Error((dfltName || '队伍') + '阵容为空');
  const ids = new Set((side && side.facilities) || []);
  return {
    name: String((side && side.name) || dfltName || '队伍').slice(0, 24),
    morale: clampInt(side && side.morale, 0, 200, 100),
    facilities: loadEngine().DATA.facilities.filter(f => ids.has(f.id)).map(f => f.id),
    heroes,
  };
}

function normalizeConfig(body) {
  const cfg = body && body.config ? body.config : (body || {});
  const attacker = normalizeSide(cfg.attacker, '攻方');
  const defender = normalizeSide(cfg.defender, '守方');
  return {
    attacker,
    defender,
    seed: clampInt(cfg.seed, 0, 4294967295, 20261024),
    maxRounds: clampInt(cfg.maxRounds, 1, 8, 8),
    terrain: cfg.terrain === 'city' ? 'city' : 'field',
  };
}

/** 跑一局，返回完整战报（含日志，供客户端逐条播放动画） */
function runBattle(config) {
  const E = loadEngine();
  const res = new E.STZB.Battle(config).run();
  return res;
}

function slimTeam(team) {
  if (!team) return null;
  return {
    name: team.name,
    side: team.side,
    morale: team.morale,
    faction: team.faction,
    system: team.system,
    systemName: team.systemName,
    initialTroops: team.initialTroops,
    troops: team.troops,
    wounded: team.wounded,
    heroes: (team.heroes || []).map(h => ({
      uid: h.uid,
      name: h.name,
      uniqueName: h.uniqueName,
      posName: h.posName,
      posIndex: h.posIndex,
      level: h.level,
      system: h.system,
      systemName: h.systemName,
      troopName: h.troopName,
      traitNames: h.traitNames || [],
      treasureName: h.treasureName,
      tactics: (h.tactics || []).map(t => ({
        id: t.id, name: t.name, kind: t.kind, level: t.level,
        probability: t.probability, source: t.source,
      })),
      initialTroops: h.initialTroops,
      troops: h.troops,
      wounded: h.wounded,
      dead: h.dead,
      lost: h.lost,
      stats: h.stats,
      statsFinal: h.statsFinal,
    })),
  };
}

function packReplay(res) {
  return {
    ok: true,
    winner: res.winner,
    winnerName: res.winnerName,
    rounds: res.rounds,
    seed: res.seed,
    terrain: res.terrain,
    teams: { A: slimTeam(res.teams && res.teams.A), B: slimTeam(res.teams && res.teams.B) },
    log: res.log,
  };
}

/* ------------------------------------------------------------------ *
 * 批量模拟（worker 线程池并行）
 * ------------------------------------------------------------------ */
function seedList(runs, seed) {
  const E = loadEngine();
  const rng = E.STZB.engine.mulberry32((Number(seed) || 20261024) >>> 0);
  const out = new Array(runs);
  for (let i = 0; i < runs; i++) out[i] = Math.floor(rng() * 4294967296) >>> 0;
  return out;
}

let POOL = null;
function poolSize() {
  const n = Math.max(1, Math.min(6, (os.cpus() || [1]).length - 1));
  return n;
}

function startPool(size) {
  const workers = [];
  for (let i = 0; i < size; i++) {
    const w = new Worker(WORKER_FILE);
    w.on('error', () => {});
    w.unref();
    workers.push({ worker: w, busy: false });
  }
  POOL = workers;
  return workers;
}

function runChunkOnWorker(entry, config, seeds) {
  return new Promise((resolve, reject) => {
    const w = entry.worker;
    const onMsg = (m) => {
      w.off('message', onMsg);
      w.off('error', onErr);
      entry.busy = false;
      if (m && m.ok) resolve(m.data);
      else reject(new Error((m && m.error) || '模拟线程出错'));
    };
    const onErr = (e) => {
      w.off('message', onMsg);
      w.off('error', onErr);
      entry.busy = false;
      reject(e);
    };
    w.on('message', onMsg);
    w.on('error', onErr);
    entry.busy = true;
    w.postMessage({ config, seeds });
  });
}

function emptyStats() {
  return { wins: 0, draws: 0, losses: 0, roundsSum: 0, total: 0 };
}

async function runBatch(config, runs) {
  const seeds = seedList(runs, config.seed);
  const size = poolSize();
  let statsA = { A: 0, B: 0, draw: 0, roundsSum: 0, total: 0, lossA: 0, lossB: 0 };

  // 太小的批次没必要起线程池
  if (runs >= 60 && size > 1) {
    try {
      if (!POOL || POOL.length !== size) {
        if (POOL) POOL.forEach(p => p.worker.terminate());
        startPool(size);
      }
      const chunks = [];
      const per = Math.ceil(runs / size);
      for (let i = 0; i < size; i++) {
        const slice = seeds.slice(i * per, (i + 1) * per);
        if (slice.length) chunks.push(slice);
      }
      const free = () => POOL.filter(p => !p.busy);
      const queue = chunks.slice();
      const results = [];
      await Promise.all(POOL.map(async (entry) => {
        while (queue.length) {
          const slice = queue.shift();
          const r = await runChunkOnWorker(entry, config, slice);
          results.push(r);
        }
      }));
      results.forEach(r => {
        statsA.A += r.A; statsA.B += r.B; statsA.draw += r.draw;
        statsA.roundsSum += r.roundsSum; statsA.total += r.total;
        statsA.lossA += r.lossA || 0; statsA.lossB += r.lossB || 0;
      });
      statsA.threads = results.length;
      return statsA;
    } catch (e) {
      // 线程池失败就退回单线程，功能不能因此不可用
      statsA = { A: 0, B: 0, draw: 0, roundsSum: 0, total: 0, lossA: 0, lossB: 0 };
    }
  }

  const E = loadEngine();
  for (const seed of seeds) {
    const res = new E.STZB.Battle(Object.assign({}, config, { seed })).run();
    if (res.winner === 'A') statsA.A++;
    else if (res.winner === 'B') statsA.B++;
    else statsA.draw++;
    statsA.roundsSum += res.rounds || 0;
    statsA.total++;
    const tA = res.teams && res.teams.A;
    const tB = res.teams && res.teams.B;
    if (tA) statsA.lossA += Math.max(0, (Number(tA.initialTroops) || 0) - (Number(tA.troops) || 0));
    if (tB) statsA.lossB += Math.max(0, (Number(tB.initialTroops) || 0) - (Number(tB.troops) || 0));
  }
  statsA.threads = 1;
  return statsA;
}

/* ------------------------------------------------------------------ *
 * 战报 → 模拟配置（复刻战报里的双方阵容）
 * ------------------------------------------------------------------ */
function flatStr(s) {
  return String(s == null ? '' : s).replace(/[\s·・]/g, '');
}

function resolveHero(row) {
  const E = loadEngine();
  const byId = E.heroById.get(Number(row.id));
  const nameKey = flatStr(String(row.name || '').split('|')[0]);
  if (byId && flatStr(byId.name) === nameKey) return byId;
  if (E.heroByName.has(nameKey)) return E.heroByName.get(nameKey);
  // 同名多形态时按 uniqueName 兜底
  const uniq = flatStr(row.name);
  for (const h of E.DATA.heroes) {
    if (flatStr(h.uniqueName) === uniq) return h;
  }
  return byId || null;
}

function posKeyOf(posName) {
  const s = String(posName || '');
  if (s.indexOf('大营') >= 0) return 'rear';
  if (s.indexOf('中军') >= 0) return 'mid';
  if (s.indexOf('前锋') >= 0) return 'front';
  return '';
}

function troopForHero(hero, row) {
  const E = loadEngine();
  const parts = String((row && row.name) || '').split('|');
  const sysMap = { 骑: '骑', 步: '步', 弓: '弓', 器: '器' };
  const sys = (parts[1] && sysMap[parts[1].trim()]) || hero.system;
  const avail = (hero.availTroops || []).find(n => E.troopByName.has(n));
  if (avail) return avail;
  const adv = E.DATA.advancedTroops.find(t => t.system === sys);
  return adv ? adv.name : '';
}

/** 战报单个武将 → 引擎英雄配置（尽量复刻：等级/兵力/战法/战法等级/宝物/加点） */
function heroFromReport(row) {
  if (!row) return null;
  const E = loadEngine();
  const hero = resolveHero(row);
  if (!hero) return null;

  const level = clampInt(row.level, 1, 50, 40);
  const troops = clampInt(row.fullSoldier || row.curSoldier, 1, 30000, 10000);
  const lvOf = v => {
    const n = Math.round(Number(v));
    return n >= 1 && n <= 10 ? n : null;
  };

  const pairs = [
    { id: Number(row.skill2Id) || 0, name: String(row.skill2Name || '').split('|')[0].trim(), lv: lvOf(row.skill2Lv) },
    { id: Number(row.skill3Id) || 0, name: String(row.skill3Name || '').split('|')[0].trim(), lv: lvOf(row.skill3Lv) },
  ].filter(s => s.id || (s.name && s.name !== '无' && !/未知/.test(s.name)));

  const tacticIds = [];
  const tacticLevels = {};
  pairs.forEach(p => {
    const t = (p.id && E.tacticById.get(p.id)) || E.tacticByName.get(p.name);
    if (!t || t.id === hero.tacticId) return;
    if (tacticIds.indexOf(t.id) >= 0) return;
    tacticIds.push(t.id);
    if (p.lv != null) tacticLevels[t.id] = p.lv;
  });

  const gearName = String(row.gearName || '').split('|')[0].trim();
  const treasure = gearName && !/无/.test(gearName) ? E.treasureByName.get(gearName) : null;

  // 战报没有加点信息：把等级里程碑 + 红度给出的自由点全部投到成长最高的属性
  const milestones = Math.min(5, Math.floor(level / 10));
  const per = hero.sex === '女' ? 15 : 10;
  const red = clampInt(row.a1, 0, 5, 0);
  const pool = milestones * per + red * 10;
  const keys = ['攻击', '防御', '谋略', '速度'];
  const growOf = { 攻击: hero.attGrow, 防御: hero.defGrow, 谋略: hero.ruseGrow, 速度: hero.speedGrow };
  const main = keys.slice().sort((a, b) => (growOf[b] || 0) - (growOf[a] || 0))[0];
  const alloc = {};
  if (pool > 0) alloc[main] = pool;

  return {
    heroId: hero.id,
    level,
    troops,
    position: posKeyOf(row.posName) || 'rear',
    troopType: troopForHero(hero, row),
    traits: [],
    tacticIds: tacticIds.slice(0, 2),
    mainTacticLevel: lvOf(row.skill1Lv) || 10,
    tacticLevels,
    treasureId: treasure ? treasure.id : undefined,
    treasureLevel: treasure ? clampInt(row.gearLevel, 0, 10, 10) : 0,
    alloc,
  };
}

function sideFromReport(heroes, name) {
  const list = (heroes || []).map(heroFromReport).filter(Boolean);
  const used = {};
  const out = [];
  list.forEach((h, i) => {
    let slot = POS_INDEX[h.position];
    if (used[slot]) {
      const free = [2, 1, 0].find(p => !used[p]);
      if (free == null) return;
      slot = free;
    }
    used[slot] = true;
    h.position = ['front', 'mid', 'rear'][slot];
    out.push(h);
  });
  return {
    name: String(name || '队伍').slice(0, 24),
    morale: 100,
    facilities: loadEngine().DATA.facilities.map(f => f.id),
    heroes: out,
  };
}

function configFromRow(row, opts) {
  const o = opts || {};
  // 战报武将明细可能是代号化 BLOB，统一解码（老明文 JSON 也兼容）
  const decode = v => (Array.isArray(v) ? v : require('./db').parseHeroJson(v));
  const attacker = sideFromReport(row.attackHeroInfo ? decode(row.attackHeroInfo) : decode(row.attack_hero),
    row.attackName || '攻方');
  const defender = sideFromReport(row.defendHeroInfo ? decode(row.defendHeroInfo) : decode(row.defend_hero),
    row.defendName || '守方');
  if (!attacker.heroes.length || !defender.heroes.length) {
    throw new Error('该战报缺少武将明细，无法复刻阵容');
  }
  return {
    attacker,
    defender,
    seed: clampInt(o.seed, 0, 4294967295, 20261024),
    maxRounds: 8,
    terrain: row.isCity || String(row.is_city) === '1' ? 'city' : 'field',
  };
}

/* ------------------------------------------------------------------ *
 * 战报分析：多局推演 + 归因
 * ------------------------------------------------------------------ */
function heroShares(team) {
  const total = (team.heroes || []).reduce((a, h) => a + ((h.stats && h.stats.dealt) || 0), 0);
  return (team.heroes || []).map(h => ({
    name: h.name,
    position: h.posName || '',
    dealt: (h.stats && h.stats.dealt) || 0,
    taken: (h.stats && h.stats.taken) || 0,
    healed: (h.stats && h.stats.healed) || 0,
    kills: (h.stats && h.stats.kills) || 0,
    share: total > 0 ? ((h.stats && h.stats.dealt) || 0) / total : 0,
  }));
}

function restraintCounts(teamA, teamB) {
  const E = loadEngine();
  const sysOf = h => {
    const t = E.troopByName.get(h.troopName);
    if (t && t.system) return t.system;
    const hero = E.heroById.get(h.heroId);
    return (hero && hero.system) || h.system || '';
  };
  let a = 0, b = 0;
  (teamA.heroes || []).forEach(ua => {
    (teamB.heroes || []).forEach(ub => {
      const sa = sysOf(ua), sb = sysOf(ub);
      if (!sa || !sb) return;
      if ((E.DATA.systems[sa] || {}).restrain === sb) a++;
      if ((E.DATA.systems[sb] || {}).restrain === sa) b++;
    });
  });
  return { a, b };
}

async function analyze(payload) {
  const cfg = payload.config
    ? normalizeConfig(payload)
    : configFromRow({
      attackHeroInfo: payload.attacker && payload.attacker.heroes,
      defendHeroInfo: payload.defender && payload.defender.heroes,
      attackName: payload.attacker && payload.attacker.name,
      defendName: payload.defender && payload.defender.name,
      isCity: payload.terrain === 'city',
    }, payload);

  const runs = clampInt(payload.runs, 20, 3000, 500);
  const stats = await runBatch(cfg, runs);
  const total = Math.max(1, stats.total || runs);
  const rates = { A: stats.A / total, B: stats.B / total, draw: stats.draw / total };

  // 取一局「典型」样本：优先与实测/主流结果一致，且回合数最接近平均值。
  // 不能挑「赢方零损失」那种碾压局，否则输出占比会失真（一方 0 输出）。
  const actual = payload.actualWinner;
  const dominant = rates.A > rates.B ? 'A' : (rates.B > rates.A ? 'B' : 'draw');
  const avgRounds = stats.roundsSum / Math.max(1, stats.total || runs);
  let sample = null;
  const probeSeeds = seedList(Math.min(14, Math.max(6, runs)), cfg.seed);
  for (const seed of probeSeeds) {
    const r = runBattle(Object.assign({}, cfg, { seed }));
    const want = actual || dominant;
    const hit = want ? (r.winner === want ? 1 : 0) : 1;
    const score = hit * 1000 - Math.abs((r.rounds || 0) - avgRounds) * 30;
    if (!sample || score > sample.score) sample = { res: r, score };
  }
  const res = sample ? sample.res : runBattle(cfg);

  const sa = heroShares(res.teams.A);
  const sb = heroShares(res.teams.B);
  const dealtA = sa.reduce((a, h) => a + h.dealt, 0);
  const dealtB = sb.reduce((a, h) => a + h.dealt, 0);
  const rc = restraintCounts(cfg.attacker, cfg.defender);

  const rateText = v => (Math.max(0, Math.min(1, v)) * 100).toFixed(1) + '%';
  const reasons = [];

  if (rates.draw >= 0.35) {
    reasons.push({
      kind: 'rounds', level: 'mid', title: '平局率偏高',
      detail: `${total} 局里 ${rateText(rates.draw)} 打成平局（${cfg.maxRounds} 回合未分胜负），常见于双方前排都扛得住、输出不足以打穿大营的情况。`,
    });
  }
  if (Math.abs(rates.A - rates.B) >= 0.35) {
    const win = rates.A > rates.B ? '攻方' : '守方';
    const w = Math.max(rates.A, rates.B);
    reasons.push({
      kind: 'power', level: 'high', title: '面板差距明显',
      detail: `${win}胜率 ${rateText(w)}，双方兵力与武将强度不在同一量级，这类对局几乎没有翻盘空间。`,
    });
  }
  if (Math.abs(dealtA - dealtB) > 0 && Math.min(dealtA, dealtB) / Math.max(dealtA, dealtB) < 0.8) {
    const weak = dealtA < dealtB ? sa : sb;
    const weakName = dealtA < dealtB ? '攻方' : '守方';
    const low = weak.filter(h => h.share < 0.18).map(h => `${h.name} ${Math.round(h.dealt)}`).join('、');
    reasons.push({
      kind: 'output', level: 'mid', title: '输出不足',
      detail: `${weakName}总输出 ${Math.round(Math.min(dealtA, dealtB))}，只有对手的 ${rateText(Math.min(dealtA, dealtB) / Math.max(dealtA, dealtB))}${low ? '；' + low + ' 输出偏低' : ''}。`,
    });
  }
  if (Math.abs(rc.a - rc.b) >= 2) {
    const adv = rc.a > rc.b ? '攻方' : '守方';
    reasons.push({
      kind: 'counter', level: 'mid', title: '兵种克制占优',
      detail: `${adv}有 ${Math.max(rc.a, rc.b)} 组克制关系占优、对方 ${Math.min(rc.a, rc.b)} 组，兵种相克带来约 30% 的伤害修正。`,
    });
  }
  if (Math.abs(rates.A - rates.B) < 0.15 && Math.min(rates.A, rates.B) >= 0.2) {
    reasons.push({
      kind: 'luck', level: 'mid', title: '胜负在毫厘之间',
      detail: `双方胜率相差不到 15 个百分点（${rateText(rates.A)} 对 ${rateText(rates.B)}），战法发动顺序与暴击规避的随机波动足以改变结果。`,
    });
  }
  if (!reasons.length) {
    reasons.push({
      kind: 'normal', level: 'low', title: '结果符合推演',
      detail: `多局推演主流结果是${dominant === 'A' ? '攻方胜' : dominant === 'B' ? '守方胜' : '平局'}，与实战一致，双方面板差距不大。`,
    });
  }

  return {
    ok: true,
    runs: total,
    rates,
    ratesText: { A: rateText(rates.A), B: rateText(rates.B), draw: rateText(rates.draw) },
    avgRounds: stats.roundsSum / total,
    threads: stats.threads || 1,
    dominant,
    actualWinner: actual || null,
    verdict: actual
      ? (dominant === 'draw' ? '推演多数为平局' : (dominant === actual ? '推演与实战一致' : '推演与实战不一致'))
      : '仅推演，无实测结果对照',
    reasons,
    restraint: rc,
    attacker: { name: res.teams.A.name, dealt: dealtA, heroes: sa, troops: res.teams.A.initialTroops, left: res.teams.A.troops },
    defender: { name: res.teams.B.name, dealt: dealtB, heroes: sb, troops: res.teams.B.initialTroops, left: res.teams.B.troops },
    config: cfg,
    sample: { winner: res.winner, rounds: res.rounds, seed: res.seed },
  };
}

module.exports = {
  loadEngine, meta, normalizeConfig, runBattle, packReplay, runBatch,
  configFromRow, heroFromReport, sideFromReport, analyze, POS_LABEL,
};
