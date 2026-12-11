/* 战斗引擎 · 纯前端无依赖 */
(function (root) {
  'use strict';
  const DATA = root.STZB_DATA;
  const STZB = root.STZB = root.STZB || {};
  if (!DATA) throw new Error('STZB_DATA 未加载');

  /* 数据清洗：个别战法的阶段被解析成了自相矛盾的时间窗
     （例如「前3回合……第4回合起……」被合成 window{maxRound:3,minRound:4}），
     inWindow 会永远返回 false，导致这类战法「发动了但完全不生效」。
     这里把它们拆成「只带上限」和「只带下限」两个阶段，效果照常执行。 */
  (function normalizeWindows() {
    if (!Array.isArray(DATA.tactics)) return;
    let fixed = 0;
    for (const t of DATA.tactics) {
      if (!Array.isArray(t.phases)) continue;
      const out = [];
      let changed = false;
      for (const p of t.phases) {
        const w = p.window;
        if (w && w.maxRound != null && w.minRound != null && w.maxRound < w.minRound) {
          changed = true;
          const a = Object.assign({}, p, { window: Object.assign({}, w, { minRound: undefined }) });
          const b = Object.assign({}, p, { window: Object.assign({}, w, { maxRound: undefined }) });
          out.push(a, b);
        } else {
          out.push(p);
        }
      }
      if (changed) { t.phases = out; fixed++; }
    }
    if (fixed) {
      try { console.log('[engine] 已修正 ' + fixed + ' 个战法的矛盾时间窗'); } catch (e) { /* 忽略 */ }
    }
  })();

  const POS_KEYS = ['front', 'mid', 'rear'];
  const POS_NAMES = { front: '前锋', mid: '中军', rear: '大营' };
  const POS_ALIAS = { 前锋: 0, 中军: 1, 大营: 2, front: 0, mid: 1, rear: 2, 0: 0, 1: 1, 2: 2 };
  const STAT_KEYS = ['attack', 'def', 'ruse', 'speed', 'siege'];
  const STAT_NAMES = { attack: '攻击', def: '防御', ruse: '谋略', speed: '速度', siege: '攻城' };
  const HARD_CONTROLS = ['chaos', 'fear', 'hesitate', 'berserk', 'taunt'];
  const CONTROL_NAMES = { chaos: '混乱', fear: '怯战', hesitate: '犹豫', berserk: '暴走', taunt: '挑衅', noheal: '围困', silence: '沉默' };
  const STATE_NAMES = { insight: '洞察', evade: '规避', combo: '连击', first: '先手', counter: '反击', split: '分兵', guard: '援护', immuneFear: '免疫怯战', ignoreEvade: '无视规避', noNormalAttack: '无法普通攻击', noActive: '无法发动主动战法', untargetable: '无法被选为目标', together: '同心' };
  const NEGATIVE_STATES = ['noNormalAttack', 'noActive'];
  const DOT_NAMES = { panic: '恐慌', burn: '燃烧', poison: '妖术', shake: '动摇', extra: '策略反噬' };
  const DOT_COND_TEXT = { normal: '发动或受到普通攻击', damaged: '每次受到伤害', statDebuff: '被施加属性下降效果' };
  const KIND_NAMES = { normal: '普通攻击', active: '主动战法', chase: '追击战法', command: '指挥战法', passive: '被动战法', dot: '持续伤害', counter: '反击', split: '分兵' };
  // 马良「同心」：受到伤害的武将，其同心状态下友军为其分摊的比例（其余同心友军各分摊该比例）
  const TOGETHER_SHARE_RATIO = 0.15;

  const TROOP_TABLE = [
    [0, 0.05], [500, 0.37], [1000, 0.65], [2000, 1.10], [3500, 1.50],
    [5000, 1.75], [7000, 2.00], [8000, 2.08], [10000, 2.20], [11000, 2.25]
  ];

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function roundHalf(x) { return Math.floor(x + 0.5); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function pct(v) { return (Math.round(v * 1000) / 10).toFixed(1) + '%'; }
  function signPct(v) { return (v >= 0 ? '+' : '') + pct(v); }
  function toNum(v, d) { const n = Number(v); return Number.isFinite(n) ? n : (d === undefined ? 0 : d); }
  function shuffleSelf(arr, rng) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }
  function sample(arr, n, rng) {
    const copy = arr.slice();
    shuffleSelf(copy, rng);
    return copy.slice(0, Math.max(0, n));
  }
  function weightedCount(rng, min, max) {
    if (min === max) return min;
    if (min === 1 && max === 2) return rng() < 0.6 ? 1 : 2;
    if (min === 2 && max === 3) return rng() < 0.7 ? 2 : 3;
    if (min === 2 && max === 4) { const r = rng(); return r < 0.5 ? 2 : r < 0.85 ? 3 : 4; }
    return min + Math.floor(rng() * (max - min + 1));
  }
  function troopMultiplier(troops) {
    const t = Math.max(0, troops);
    if (t <= TROOP_TABLE[0][0]) return TROOP_TABLE[0][1];
    for (let i = 1; i < TROOP_TABLE.length; i++) {
      if (t <= TROOP_TABLE[i][0]) {
        const [x0, y0] = TROOP_TABLE[i - 1], [x1, y1] = TROOP_TABLE[i];
        return y0 + (y1 - y0) * (t - x0) / (x1 - x0);
      }
    }
    return Math.min(2.5, 2.25 + (t - 11000) / 10000 * 0.2);
  }
  function findHero(key) {
    if (key === undefined || key === null) return null;
    return DATA.heroes.find(h => h.id === key) ||
      DATA.heroes.find(h => h.uniqueName === key) ||
      DATA.heroes.find(h => h.name === key) || null;
  }
  function findTactic(key) {
    if (key === undefined || key === null) return null;
    return DATA.tactics.find(t => t.id === key) ||
      DATA.tactics.find(t => t.name === key) || null;
  }
  /* 战法等级复刻：源数据同时给了 1 级和满级两套数值。
   * 实测 642 个战法的两级描述，比例固定为 1 级 50% → 满级 100%；
   * 只有带「受XX影响」的数值和百分比会缩放，固定属性点数（如三军夺帅 +10 攻击）不随等级变化。 */
  const TACTIC_LV_MAX = 10;
  const LEVEL_SCALED_FIELDS = ['rate', 'heal', 'chance', 'extraTargetChance'];
  function tacticLevelRatio(lv) {
    const n = toNum(lv, TACTIC_LV_MAX);
    return clamp((n - 1) / (TACTIC_LV_MAX - 1), 0, 1);
  }
  function tacticAtLevel(t, lv) {
    const r = tacticLevelRatio(lv);
    if (r >= 1) return t;
    const num = 0.5 + 0.5 * r;
    const cache = t._byLevel || (t._byLevel = {});
    const rounded = Math.round(r * 1000);
    if (cache[rounded]) return cache[rounded];
    const p = t.probability;
    const eff = p ? p.min + (p.max - p.min) * r : p;
    const out = Object.assign({}, t, {
      probability: p ? { min: eff, max: eff, raw: p.raw } : p,
      phases: (t.phases || []).map(ph => Object.assign({}, ph, {
        effects: (ph.effects || []).map(e => {
          const clone = Object.assign({}, e);
          for (const k of LEVEL_SCALED_FIELDS) if (typeof clone[k] === 'number') clone[k] = clone[k] * num;
          // mod 的 value 是增减伤百分比；stat 的 value 只在受属性影响时随等级走
          if (typeof clone.value === 'number' &&
            (clone.t === 'mod' || (clone.growth && Number(clone.growth) !== 0))) clone.value = clone.value * num;
          return clone;
        })
      }))
    });
    delete out._byLevel;
    cache[rounded] = out;
    return out;
  }
  /* 战法主伤害类型：宝物第四词条里「造成攻击/策略伤害的武将」靠这个判定 */
  function tacticDamageKind(t) {
    for (const ph of (t.phases || [])) {
      for (const e of (ph.effects || [])) {
        if (e.t === 'damage' && (e.dmg === 'phys' || e.dmg === 'strat')) return e.dmg;
      }
    }
    return null;
  }

  /* 第四词条 29 条里只有纯发动率加成的几条口径明确，先按档位数值接入战斗；
   * 属性、增减伤、概率控制类词条语义未确认，仍只展示不计入。 */
  const FOURTH_APPLIED = {
    机敏: { scope: 'main' },
    奔袭: { scope: 'chase' },
    熟虑: { scope: 'prepare' },
    筹算: { scope: 'main', dmg: 'strat' },
    英勇: { scope: 'main', dmg: 'phys' },
    善谋: { scope: 'main', dmg: 'phys', rounds: [4, 6] }
  };
  function fourthAffixEffects(name, value) {
    const v = toNum(value, 0) / 100;
    const base = FOURTH_APPLIED[String(name || '')];
    if (!(v > 0) || !base) return [];
    return [{ t: 'activation', scope: base.scope, value: v, dmg: base.dmg || null, rounds: base.rounds || null }];
  }

  function findTreasure(key) {
    if (key === undefined || key === null) return null;
    return DATA.treasures.find(t => t.id === key) ||
      DATA.treasures.find(t => t.name === key) || null;
  }
  function findTroop(name) {
    if (!name) return null;
    return DATA.advancedTroops.find(t => t.name === name) || null;
  }
  function findTrait(name) {
    if (!name) return null;
    return DATA.generalTraits.find(t => t.name === name) || null;
  }
  function systemName(sys) {
    const s = DATA.systems[sys];
    return s ? s.name : (sys || '未知');
  }

  class Battle {
    constructor(config) {
      this.config = config || {};
      this.seed = this.config.seed == null ? (Date.now() >>> 0) : (this.config.seed >>> 0);
      this.rng = mulberry32(this.seed);
      this.maxRounds = this.config.maxRounds || 8;
      this.terrain = this.config.terrain || this.config.mode || 'field';
      this.round = 0;
      this.actionSeq = 0;
      this.over = false;
      this.winner = null;
      this.units = [];
      this.byUid = {};
      this.teams = {};
      this.triggers = [];
      this.preparing = [];
      this.log = [];
      this.block = null;
      this.damageSerial = 0;
      this._uid = 0;
      this.init();
    }

    /* ---------------- 初始化 ---------------- */
    init() {
      this.startBlock('prep', '准备回合');
      for (const side of ['A', 'B']) {
        const cfg = side === 'A' ? this.config.attacker : this.config.defender;
        if (!cfg || !Array.isArray(cfg.heroes)) throw new Error((side === 'A' ? '攻方' : '守方') + '阵容为空');
        const team = {
          side, name: cfg.name || (side === 'A' ? '攻方' : '守方'),
          morale: cfg.morale == null ? 100 : toNum(cfg.morale, 100),
          facilities: cfg.facilities || [], heroes: [],
          faction: null, factionCount: 0, factionPct: 0,
          system: null, systemCount: 0, systemPct: 0,
          initialTroops: 0, totalDamage: 0, totalHeal: 0
        };
        this.teams[side] = team;
        cfg.heroes.slice(0, 3).forEach((hc, idx) => {
          const u = this.createUnit(side, team, hc, idx);
          team.heroes.push(u);
          this.units.push(u);
          this.byUid[u.uid] = u;
          team.initialTroops += u.initialTroops;
        });
        const rear = team.heroes.find(u => u.posIndex === 2) || team.heroes[team.heroes.length - 1];
        team.rear = rear;
        team.keyUid = rear ? rear.uid : null;
      }
      this.prepComposition();
      this.applyFacilities();
      this.applyTeamBonuses();
      this.applyStaticUnitBonuses();
      this.applyTreasures();
      this.applyPrepPassivesAndCommands();
      this.registerTriggers();
      this.prepFinalStats();
      this.startBlock('prepDone', '准备完毕');
      this.msg('双方阵容集结完毕，战斗即将开始。', 'system');
    }

    createUnit(side, team, hc, idx) {
      const hero = findHero(hc.heroId != null ? hc.heroId : hc.hero);
      if (!hero) throw new Error('找不到武将：' + (hc.heroId || hc.hero));
      const level = clamp(toNum(hc.level, 40), 1, 50);
      const usedPos = team.heroes.map(u => u.posIndex);
      let posIndex = POS_ALIAS[hc.position] !== undefined ? POS_ALIAS[hc.position] : idx;
      if (usedPos.includes(posIndex)) {
        for (let i = 0; i < 3; i++) if (!usedPos.includes(i)) { posIndex = i; break; }
      }
      posIndex = clamp(posIndex, 0, 2);
      const alloc = hc.alloc || {};
      const core = {};
      for (const k of STAT_KEYS) {
        const base = toNum(hero[k], 0);
        const grow = toNum(hero[k === 'attack' ? 'attGrow' : k === 'def' ? 'defGrow' : k === 'ruse' ? 'ruseGrow' : k === 'speed' ? 'speedGrow' : 'siegeGrow'], 0);
        core[k] = roundHalf(base + grow * (level - 1) + toNum(alloc[k], 0));
      }
      const troopName = hc.troopType || hc.advancedTroop || '';
      const troopDef = findTroop(troopName);
      const heroSystem = hero.system || '步';
      const system = troopDef ? troopDef.system : heroSystem;
      const traitNames = (hc.traits || []).slice(0, 2);
      const traitDefs = traitNames.map(n => findTrait(n)).filter(Boolean);
      const tactics = [];
      const lvMap = hc.tacticLevels || {};
      const addTactic = (key, source, lv) => {
        const base = findTactic(key);
        if (!base) return;
        if (tactics.some(x => x.tactic.id === base.id)) return;
        const level = lv != null ? lv : lvMap[base.id];
        tactics.push({ tactic: tacticAtLevel(base, level), source, lvl: Math.round(toNum(level, TACTIC_LV_MAX)) });
      };
      addTactic(hero.tacticId, 'main', hc.mainTacticLevel);
      (hc.tacticIds || []).slice(0, 2).forEach((id, i) => addTactic(id, 'slot' + (i + 1)));
      if (hc.tacticId != null) addTactic(hc.tacticId, 'main', hc.mainTacticLevel);
      const mainEntry = tactics.find(x => x.source === 'main');
      const mainDamageType = mainEntry ? tacticDamageKind(mainEntry.tactic) : null;
      const initialTroops = Math.max(1, Math.floor(toNum(hc.troops, 10000)));
      let baseDistance = toNum(hero.distance, 1);
      if (troopDef && troopDef.static && troopDef.static.distance) baseDistance += troopDef.static.distance;
      const unit = {
        uid: side + (this._uid++),
        side, team, idx, posIndex, posKey: POS_KEYS[posIndex], posName: POS_NAMES[POS_KEYS[posIndex]],
        hero, level, coreStats: core,
        stats: Object.assign({}, core),
        permFlat: { attack: 0, def: 0, ruse: 0, speed: 0, siege: 0 },
        permPct: { attack: 0, def: 0, ruse: 0, speed: 0, siege: 0 },
        baseDistance, distance: baseDistance,
        tacticRange: 0,
        tactics, traitNames, traitDefs,
        mainDamageType,
        troopName: troopDef ? troopDef.name : systemName(heroSystem),
        troopDef, system,
        treasure: null,
        troops: initialTroops, initialTroops, wounded: 0, maxTroops: initialTroops,
        dead: false, deathRound: null,
        mods: [], statMods: [], controls: [], dots: [], states: [], restHeals: [], hotHeals: [],
        shields: [], pierces: [], rangeMods: [], dotBoosts: [], activationMods: [],
        critRate: 0, critDamageBonus: 0,
        preparing: [],
        specials: new Set(troopDef && troopDef.special ? troopDef.special : []),
        traitspecial: new Set(traitDefs.reduce((a, t) => a.concat(t.special || []), [])),
        hpTriggered: {},
        scatterUsed: false,
        morale: team.morale,
        config: hc,
        statsCount: { dealt: 0, taken: 0, healed: 0, kills: 0, normalAttacks: 0, tactics: 0, dodges: 0, crits: 0, dotDamage: 0 },
        tacticStats: {},
        _turnDamage: 0, _lastDamage: 0, _lastElem: null
      };
      unit.statesSpecial = unit.specials;
      return unit;
    }

    /* ---------------- 日志 ---------------- */
    startBlock(kind, title, round) {
      this.block = { kind, title, round: round == null ? this.round : round, entries: [] };
      this.log.push(this.block);
    }
    ensureBlock() { if (!this.block) this.startBlock('prep', '准备回合'); }
    entry(kind, text, extra) {
      this.ensureBlock();
      const e = Object.assign({ kind, text }, extra || {});
      this.block.entries.push(e);
      return e;
    }
    msg(text, kind, extra) { return this.entry(kind || 'text', text, extra); }
    unitName(u) { return '『' + u.hero.name + '』'; }
    sideName(u) { return u.side === 'A' ? this.teams.A.name : this.teams.B.name; }
    tacticName(t) { return t ? '【' + t.name + '】' : ''; }
    isAlive(u) { return u && !u.dead && u.troops > 0; }

    /* ---------------- 阵容与准备 ---------------- */
    prepComposition() {
      for (const side of ['A', 'B']) {
        const team = this.teams[side];
        this.entry('team', `${team.name}阵容（士气 ${team.morale}）`, { side });
        const order = team.heroes.slice().sort((a, b) => b.posIndex - a.posIndex);
        for (const u of order) {
          const fac = u.hero.country || '无';
          const sys = systemName(u.system);
          this.entry('unit', `（${u.posName}）${this.unitName(u)}${u.level}级，兵力${u.initialTroops}｜${fac}·${sys}｜攻击${u.coreStats.attack} 防御${u.coreStats.def} 谋略${u.coreStats.ruse} 速度${u.coreStats.speed} 距离${u.baseDistance}`, { side, uid: u.uid });
        }
        const moraleMult = 1 + (team.morale - 100) * 0.006;
        if (team.morale !== 100) {
          this.entry('morale', `${team.name}士气为${team.morale}，战法发动率与效果生效几率${moraleMult >= 1 ? '增幅' : '衰减'}为${pct(Math.abs(moraleMult - 1))}（变为原几率的${pct(moraleMult)}）`, { side });
        }
        for (const u of order) {
          if (u.troopDef) this.entry('troop', `${this.unitName(u)}兵种为${u.troopDef.name}（${systemName(u.system)}）${u.troopDef.desc ? '：' + u.troopDef.desc : ''}`, { side, uid: u.uid });
          for (const tr of u.traitDefs) this.entry('trait', `${this.unitName(u)}携带兵种特性【${tr.name}】：${tr.desc}`, { side, uid: u.uid });
          for (const t of u.tactics) this.entry('tactic', `${this.unitName(u)}${t.source === 'main' ? '自带' : '学习'}战法【${t.tactic.name}】（${kindName(t.tactic.kind)}，发动率${t.tactic.probability ? pct(t.tactic.probability.max) : '—'}）`, { side, uid: u.uid });
        }
      }
      const lineA = this.actionPreview('A');
      const lineB = this.actionPreview('B');
      this.entry('order', `预计行动顺序：${lineA.concat(lineB).join(' → ')}`, {});
    }
    actionPreview(side) {
      return this.teams[side].heroes.slice().sort((a, b) => b.stats.speed - a.stats.speed).map(u => this.unitName(u));
    }
    applyFacilities() {
      for (const side of ['A', 'B']) {
        const team = this.teams[side];
        if (!team.facilities.length) continue;
        this.entry('facility', `${team.name}设施加成`, { side });
        const living = team.heroes.slice();
        for (const fid of team.facilities) {
          const def = DATA.facilities.find(f => f.id === fid);
          if (!def) continue;
          if (fid === 'jijun') {
            const u = this.pick(living);
            if (u) {
              this.addState(u, 'insight', 1, { source: '军机营', silent: false });
              this.entry('facility', `军机营：${this.unitName(u)}进入洞察状态，持续1回合`, { side, uid: u.uid });
            }
          } else if (fid === 'jifeng') {
            for (const u of living) {
              u.permFlat.speed += 10;
              this.entry('facility', `疾风营：${this.unitName(u)}的速度属性提高10（${this.recalcStats(u).speed}）`, { side, uid: u.uid });
            }
          } else if (fid === 'shangwu') {
            const u = this.pick(living);
            if (u) { u.ignoreRestraintOnce = true; this.entry('facility', `尚武营：${this.unitName(u)}造成的首次伤害无视兵种相克`, { side, uid: u.uid }); }
          } else if (fid === 'tiebi') {
            const u = this.pick(living);
            if (u) { this.addState(u, 'evade', 1, { stacks: 1, source: '铁壁营' }); this.entry('facility', `铁壁营：${this.unitName(u)}受到首次伤害时进入规避状态`, { side, uid: u.uid }); }
          }
        }
      }
    }
    applyTeamBonuses() {
      for (const side of ['A', 'B']) {
        const team = this.teams[side];
        const cCount = {}; const sCount = {};
        for (const u of team.heroes) {
          cCount[u.hero.country] = (cCount[u.hero.country] || 0) + 1;
          sCount[u.system] = (sCount[u.system] || 0) + 1;
        }
        let bestC = null, bestCC = 0;
        for (const k in cCount) if (cCount[k] > bestCC) { bestCC = cCount[k]; bestC = k; }
        if (bestCC >= 2) {
          const p = bestCC === 3 ? 0.10 : 0.08;
          team.faction = bestC; team.factionCount = bestCC; team.factionPct = p;
          this.entry('faction', `${team.name}获得${bestC}阵营加成：${bestC}阵营武将攻击、防御、谋略、速度提高${pct(p)}（${bestCC === 3 ? '三' : '两'}名同阵营）`, { side });
          for (const u of team.heroes) {
            if (u.hero.country !== bestC) continue;
            const parts = [];
            for (const k of ['attack', 'def', 'ruse', 'speed']) {
              const add = u.coreStats[k] * p;
              u.permPct[k] += p;
              parts.push(`${STAT_NAMES[k]}+${roundHalf(add)}（${roundHalf(u.coreStats[k] + add)}）`);
            }
            this.entry('faction', `${this.unitName(u)}：${parts.join('，')}`, { side, uid: u.uid });
          }
        }
        let bestS = null, bestSC = 0;
        for (const k in sCount) if (sCount[k] > bestSC) { bestSC = sCount[k]; bestS = k; }
        if (bestSC >= 2) {
          const p = bestSC === 3 ? 0.10 : 0.08;
          team.system = bestS; team.systemCount = bestSC; team.systemPct = p;
          this.entry('systemBonus', `${team.name}获得${systemName(bestS)}兵种加成：${systemName(bestS)}武将攻击、速度提高${pct(p)}（${bestSC === 3 ? '三' : '两'}名同兵种）`, { side });
          for (const u of team.heroes) {
            if (u.system !== bestS) continue;
            for (const k of ['attack', 'speed']) {
              const add = u.coreStats[k] * p;
              u.permPct[k] += p;
            }
            const na = roundHalf(u.coreStats.attack * (1 + p));
            const ns = roundHalf(u.coreStats.speed * (1 + p));
            this.entry('systemBonus', `${this.unitName(u)}：攻击+${roundHalf(u.coreStats.attack * p)}（${na}），速度+${roundHalf(u.coreStats.speed * p)}（${ns}）`, { side, uid: u.uid });
          }
        }
      }
    }
    applyStaticUnitBonuses() {
      for (const u of this.units) {
        if (u.troopDef) {
          const st = u.troopDef.static || {};
          for (const k of STAT_KEYS) if (st[k]) {
            u.permFlat[k] += st[k];
            this.entry('troop', `${this.unitName(u)}【${u.troopDef.name}】${STAT_NAMES[k]}${st[k] >= 0 ? '+' : ''}${st[k]}`, { side: u.side, uid: u.uid });
          }
          for (const m of u.troopDef.mods || []) {
            this.addMod(u, {
              side: m.side, dtype: m.dtype, value: m.value, duration: 99,
              sourceName: u.troopDef.name, sourceKind: 'troop', terrain: m.terrain,
              vsSystem: m.vsSystem, fromSystem: m.fromSystem, fromSystems: m.fromSystems,
              vsPos: m.vsPos, vsMostTroops: m.vsMostTroops, minRound: m.minRound, maxRound: m.maxRound,
              condition: m.condition, exceptFire: m.exceptFire
            }, { silent: true });
          }
          this.applyTroopSpecial(u);
        }
        for (const tr of u.traitDefs) {
          for (const m of tr.mods || []) {
            this.addMod(u, {
              side: m.side, dtype: m.dtype, value: m.value, duration: 99,
              sourceName: tr.name, sourceKind: 'trait', terrain: m.terrain,
              vsSystem: m.vsSystem, fromSystem: m.fromSystem, fromSystems: m.fromSystems,
              vsPos: m.vsPos, vsMostTroops: m.vsMostTroops, minRound: m.minRound, maxRound: m.maxRound,
              condition: m.condition, exceptFire: m.exceptFire
            }, { silent: true });
            this.entry('trait', `${this.unitName(u)}【${tr.name}】效果已施加（${tr.desc}）`, { side: u.side, uid: u.uid });
          }
          this.applyTraitSpecial(u, tr);
        }
      }
      const order = this.actionOrder();
      this.entry('speed', `准备阶段速度排序：${order.map(u => this.unitName(u) + '（' + u.stats.speed + '）').join(' → ')}`, {});
    }
    applyTroopSpecial(u) {
      const sp = u.specials;
      if (sp.has('heavyCavalry')) {
        this.addState(u, 'counter', 2, { rate: 0.75, source: '重骑兵' });
        this.entry('troop', `${this.unitName(u)}【重骑兵】前两回合获得反击（伤害率75%）`, { side: u.side, uid: u.uid });
      }
      if (sp.has('lightCavalry')) {
        this.addMod(u, { side: 'dealt', dtype: 'all', value: 0.12, duration: 3, charges: 4, sourceName: '轻骑兵', sourceKind: 'troop' }, { silent: true });
        this.entry('troop', `${this.unitName(u)}【轻骑兵】造成的前四次伤害提高12%`, { side: u.side, uid: u.uid });
      }
      if (sp.has('ironCavalry')) {
        this.addMod(u, { side: 'taken', dtype: 'all', value: -0.25, duration: 99, condition: 'controlled', sourceName: '铁骑兵', sourceKind: 'troop' }, { silent: true });
        this.entry('troop', `${this.unitName(u)}【铁骑兵】处于控制状态时受到伤害降低25%`, { side: u.side, uid: u.uid });
      }
      if (sp.has('longBow')) {
        this.addState(u, 'first', 2, { source: '长弓兵' });
        this.entry('troop', `${this.unitName(u)}【长弓兵】前2回合获得先手，攻击距离+1`, { side: u.side, uid: u.uid });
      }
      if (sp.has('whiteDeathSoldier')) {
        this.addState(u, 'first', 2, { source: '白衣死士' });
        this.addMod(u, { side: 'taken', dtype: 'all', value: -0.15, duration: 99, sourceName: '白衣死士', sourceKind: 'troop' }, { silent: true });
        this.addMod(u, { side: 'taken', dtype: 'all', value: -0.9, duration: 99, charges: 1, sourceName: '白衣死士·首伤', sourceKind: 'troop' }, { silent: true });
        this.entry('troop', `${this.unitName(u)}【白衣死士】前两回合优先行动，受到全部伤害降低15%，首次受伤大幅降低（-90%），克制弓兵且不受兵种克制`, { side: u.side, uid: u.uid });
      }
      if (sp.has('heavyInfantry')) {
        this.entry('troop', `${this.unitName(u)}【重步兵】每回合行动前额外减伤8%`, { side: u.side, uid: u.uid });
      }
      if (sp.has('vineArmor')) {
        this.entry('troop', `${this.unitName(u)}【藤甲兵】受到火攻/燃烧时暴走2回合`, { side: u.side, uid: u.uid });
      }
      if (systemOf(u) === '步' && u.troopDef && u.troopDef.name === '蛮兵') {
        this.addMod(u, { side: 'dealt', dtype: 'all', value: -0.08, duration: 99, terrain: 'city', sourceName: '蛮兵', sourceKind: 'troop' }, { silent: true });
      }
      u.distance = u.baseDistance + this.sumRangeMods(u);
    }
    applyTraitSpecial(u, tr) {
      if (tr.special && tr.special.includes('blade')) {
        const count = u.tactics.filter(t => t.tactic.kind !== 'active').length;
        u.permFlat.attack += 22 * count;
        this.entry('trait', `${this.unitName(u)}【利刃】携带${count}个非主动战法，攻击+${22 * count}`, { side: u.side, uid: u.uid });
      }
      if (tr.special && tr.special.includes('geLi')) {
        const add = { front: { def: 24 }, mid: { def: 10, ruse: 10 }, rear: { def: 6, ruse: 6, attack: 6 } }[u.posKey] || {};
        for (const k in add) u.permFlat[k] += add[k];
        const txt = Object.keys(add).map(k => STAT_NAMES[k] + '+' + add[k]).join('，');
        this.entry('trait', `${this.unitName(u)}【地利】位于${u.posName}，${txt}`, { side: u.side, uid: u.uid });
      }
      if (tr.special && tr.special.includes('gallop')) {
        this.addState(u, 'first', 3, { source: '疾行' });
        this.entry('trait', `${this.unitName(u)}【疾行】战斗前3回合获得先手`, { side: u.side, uid: u.uid });
      }
      if (tr.special && tr.special.includes('straightShot')) u.straightShot = true;
      if (tr.special && tr.special.includes('scatter')) u.scatterTrait = true;
    }
    applyTreasures() {
      for (const u of this.units) {
        const tr = findTreasure(u.config.treasureId != null ? u.config.treasureId : u.config.treasure);
        if (!tr) continue;
        u.treasure = tr;
        const level = clamp(Math.round(toNum(u.config.treasureLevel, 10)), 0, 10);
        const affixes = (Array.isArray(tr.affixEffects) && tr.affixEffects.length) ? tr.affixEffects : [tr.effects || []];
        const names = tr.skillNames || [];
        const descs = tr.skillDescs || [];
        const highPoints = Math.max(0, level - 5);
        const upgrades = Array.isArray(u.config.treasureUpgrades) ? u.config.treasureUpgrades : [];
        let firstExtra = 0, secondExtra = 0;
        for (let i = 0; i < highPoints; i++) {
          const dir = upgrades[i] === 'first' || affixes.length < 2 ? 'first' : 'second';
          if (dir === 'first') firstExtra++; else secondExtra++;
        }
        const firstBonus = Math.min(level, 5) + firstExtra;
        const secondBonus = secondExtra;
        const activeAffixes = [];
        activeAffixes.push({ slot: 1, name: names[0] || '第一词条', desc: descs[0] || '', mult: 1 + firstBonus, effects: affixes[0] || [] });
        if (affixes[1]) activeAffixes.push({ slot: 2, name: names[1] || '第二词条', desc: descs[1] || '', mult: 1 + secondBonus, effects: affixes[1] });
        if (level >= 10 && affixes[2]) activeAffixes.push({ slot: 3, name: names[2] || '第三词条', desc: descs[2] || '', mult: 1, effects: affixes[2] });
        let fourth = null;
        if (level >= 10 && u.config.treasureFourth != null) {
          const fourthPool = DATA.treasureFourthPool || DATA.treasureAffixes || [];
          fourth = fourthPool.find(a => a.id === Number(u.config.treasureFourth)) || null;
          if (fourth) {
            const columns = (DATA.treasureAffixTiers && DATA.treasureAffixTiers.columns) || [];
            let tierIdx = columns.indexOf(u.config.treasureFourthTier);
            if (tierIdx < 0 || !fourth.values || fourth.values[tierIdx] == null) {
              tierIdx = -1;
              for (let i = (fourth.values || []).length - 1; i >= 0; i--) {
                if (fourth.values[i] != null) { tierIdx = i; break; }
              }
            }
            const tierLabel = tierIdx >= 0 ? String(columns[tierIdx]).replace(/[（(].*?[)）]/g, '') : '';
            const tierValue = tierIdx >= 0 ? fourth.values[tierIdx] : null;
            const valueTxt = tierValue == null ? '' : `，${tierLabel} ${tierValue}${fourth.suffix || ''}`;
            activeAffixes.push({ slot: 4, name: fourth.name, desc: (fourth.desc || '') + valueTxt, mult: 1,
              effects: (fourth.effects || []).concat(fourthAffixEffects(fourth.name, tierValue)) });
          }
        }
        const bonusTxt = [];
        if (firstBonus) bonusTxt.push(`第一条+${firstBonus * 100}%`);
        if (secondBonus) bonusTxt.push(`第二条+${secondBonus * 100}%`);
        this.entry('treasure', `${this.unitName(u)}的宝物『${tr.name}』强化+${level}${bonusTxt.length ? '（' + bonusTxt.join('，') + '）' : ''}`, { side: u.side, uid: u.uid });
        for (const aff of activeAffixes) {
          const scaleTxt = aff.mult !== 1 ? `，效果×${aff.mult.toFixed(1)}` : '';
          const descTxt = aff.desc || (aff.slot === 4 ? '（暂无详细数值，不计入战斗效果）' : '');
          this.entry('treasure', `${this.unitName(u)}第${aff.slot}词条【${aff.name}】${descTxt}${scaleTxt}`, { side: u.side, uid: u.uid });
        }
        if (level < 10) {
          const pending = [];
          if (affixes[2]) pending.push('第三词条');
          if (u.config.treasureFourth != null) pending.push('第四词条');
          if (pending.length) this.entry('treasure', `${this.unitName(u)}的宝物『${tr.name}』强化+${level}，${pending.join('、')}需强化至10级生效`, { side: u.side, uid: u.uid });
        }
        for (const aff of activeAffixes) {
          const sourceName = '宝物·' + tr.name + '·' + aff.name;
          for (const e of aff.effects || []) {
            if (e.t === 'stat') {
              if (e.maxHeroCost && toNum(u.hero.cost, 0) > e.maxHeroCost) continue;
              const val = toNum(e.value, 0) * aff.mult;
              if (e.mode === 'pct') {
                u.permPct[e.stat] += val;
                this.entry('treasure', `${this.unitName(u)}的宝物『${tr.name}』${STAT_NAMES[e.stat]}提高${pct(val)}`, { side: u.side, uid: u.uid });
              } else {
                u.permFlat[e.stat] += val;
                this.entry('treasure', `${this.unitName(u)}的宝物『${tr.name}』${STAT_NAMES[e.stat]}提高${Math.round(val * 10) / 10}`, { side: u.side, uid: u.uid });
              }
            } else if (e.t === 'mod') {
              this.addMod(u, {
                side: e.side, dtype: e.dtype || 'all', value: toNum(e.value, 0) * aff.mult, duration: 99,
                sourceName: sourceName, sourceKind: 'treasure', condition: e.condition,
                mainTacticOnly: e.mainTacticOnly, charges: e.charges,
                perDistance: e.perDistance ? e.perDistance * aff.mult : 0,
                minRound: e.minRound, maxRound: e.maxRound,
                dmgType: e.dmgType, vsLeastTroops: e.vsLeastTroops
              }, { silent: true });
            } else if (e.t === 'range') {
              this.addRangeMod(u, { key: e.key || 'distance', value: Math.round(toNum(e.value, 0) * aff.mult), duration: 99, sourceName: sourceName });
            } else if (e.t === 'pierce') {
              u.pierces.push({ defPct: (e.defPct || 0) * aff.mult, resPct: (e.resPct || 0) * aff.mult, duration: 99, sourceName: sourceName });
            } else if (e.t === 'dotBoost') {
              u.dotBoosts.push({ value: toNum(e.value, 0) * aff.mult, duration: 99, sourceName: sourceName });
            } else if (e.t === 'activation') {
              const val = toNum(e.value, 0) * aff.mult;
              u.activationMods.push({ value: val, scope: e.scope || 'all', duration: 99, sourceName, dmg: e.dmg || null, rounds: e.rounds || null, charges: null });
              this.entry('treasure', `${this.unitName(u)}的宝物『${tr.name}·${aff.name}』使${aff.name}限定战法的发动率提高${pct(val)}`, { side: u.side, uid: u.uid });
            }
          }
        }
        u.treasureInfo = {
          id: tr.id, name: tr.name, quality: tr.quality, level: level,
          firstBonus: firstBonus, secondBonus: secondBonus,
          fourth: fourth ? { id: fourth.id, name: fourth.name, desc: fourth.desc } : null,
          affixes: activeAffixes.map(a => ({ slot: a.slot, name: a.name, desc: a.desc, mult: a.mult }))
        };
        const crit = /(?:暴击率|暴击几率)(?:提高|提升)?\s*([\d.]+)\s*%/.exec(tr.skillDesc || '');
        if (crit) u.critRate = Math.min(0.5, u.critRate + parseFloat(crit[1]) / 100);
        const critD = /暴击伤害(?:提高|提升)\s*([\d.]+)\s*%/.exec(tr.skillDesc || '');
        if (critD) u.critDamageBonus += parseFloat(critD[1]) / 100;
      }
      for (const u of this.units) this.recalcStats(u);
    }
    applyPrepPassivesAndCommands() {
      const sorted = this.actionOrder();
      for (const u of sorted) {
        for (const t of u.tactics) {
          if (t.tactic.kind !== 'passive') continue;
          const stat = this.tacticStatOf(u, t.tactic.id);
          stat.casts = Math.max(1, stat.casts);
          const prep = t.tactic.phases.filter(p => p.on === 'prep');
          if (prep.length) {
            this.entry('passive', `${this.unitName(u)}的战法${this.tacticName(t.tactic)}生效`, { side: u.side, uid: u.uid });
            for (const p of prep) this.executePhase(u, t, p, { kind: 'passive' });
          }
        }
      }
      for (const u of sorted) {
        for (const t of u.tactics) {
          if (t.tactic.kind !== 'passive') continue;
          const hasTrigger = t.tactic.phases.some(p => p.on !== 'prep' && p.on !== 'activate');
          if (hasTrigger) this.entry('passive', `${this.unitName(u)}的战法${this.tacticName(t.tactic)}效果已施加`, { side: u.side, uid: u.uid });
        }
      }
      const commands = [];
      for (const u of sorted) for (const t of u.tactics) if (t.tactic.kind === 'command') commands.push({ u, t });
      const isType2 = (t) => ['始计'].includes(t.name);
      for (const { u, t } of commands) {
        const stat = this.tacticStatOf(u, t.tactic.id);
        stat.casts = Math.max(1, stat.casts);
        if (isType2(t.tactic)) { this.entry('command', `${this.unitName(u)}发动${this.tacticName(t.tactic)}（二类指挥，动态结算）`, { side: u.side, uid: u.uid }); continue; }
        this.entry('command', `${this.unitName(u)}发动${this.tacticName(t.tactic)}`, { side: u.side, uid: u.uid });
        const prep = t.tactic.phases.filter(p => p.on === 'prep');
        for (const p of prep) this.executePhase(u, t, p, { kind: 'command' });
      }
      // 主动/追击战法中的战前效果（少见，按描述执行）
      for (const u of sorted) for (const t of u.tactics) {
        if (t.tactic.kind === 'active' || t.tactic.kind === 'chase') {
          const prep = t.tactic.phases.filter(x => x.on === 'prep');
          if (prep.length) {
            const stat = this.tacticStatOf(u, t.tactic.id);
            stat.casts = Math.max(1, stat.casts);
          }
          for (const p of prep) this.executePhase(u, t, p, { kind: t.tactic.kind });
        }
      }
      for (const u of this.units) this.recalcStats(u);
    }
    registerTriggers() {
      this.triggers = [];
      for (const u of this.units) for (const t of u.tactics) {
        for (const p of t.tactic.phases) {
          if (p.on === 'prep' || p.on === 'activate') continue;
          if (p.windowFromActivation) continue;
          this.triggers.push({ unit: u, tactic: t, phase: p, on: p.on, left: p.charges == null ? null : toNum(p.charges, 1) });
        }
      }
    }
    prepFinalStats() {
      for (const side of ['A', 'B']) {
        const team = this.teams[side];
        this.entry('final', `${team.name}最终属性：`, { side });
        for (const u of team.heroes.slice().sort((a, b) => b.posIndex - a.posIndex)) {
          this.recalcStats(u);
          this.entry('final', `（${u.posName}）${this.unitName(u)}攻击${u.stats.attack} 防御${u.stats.def} 谋略${u.stats.ruse} 速度${u.stats.speed} 距离${u.distance} 兵力${u.initialTroops}`, { side, uid: u.uid });
        }
      }
    }

    /* ---------------- 属性与状态 ---------------- */
    recalcStats(u) {
      const st = {};
      for (const k of STAT_KEYS) {
        let v = u.coreStats[k] + (u.permFlat[k] || 0) + (u.permPct[k] || 0) * u.coreStats[k];
        for (const m of u.statMods) {
          if (m.stat !== k) continue;
          if (m.mode === 'pct') v += m.value * u.coreStats[k];
          else v += m.value;
        }
        st[k] = roundHalf(v);
      }
      u.stats = st;
      u.distance = Math.max(0, u.baseDistance + this.sumRangeMods(u));
      return st;
    }
    sumRangeMods(u) {
      let sum = 0;
      for (const r of u.rangeMods) if (r.key === 'distance' && r.duration !== 0) sum += r.value;
      return sum;
    }
    tacticDistance(u, tactic) {
      let d = toNum(tactic.distance, 0);
      // 追击战法的战法距离常为「--」，实际按「普通攻击后」触发，沿用自身攻击距离
      if (!(d > 0) && tactic && tactic.kind === 'chase') d = u.distance;
      for (const r of u.rangeMods) if (r.key === 'tacticDistance' && r.duration !== 0) d += r.value;
      return d;
    }
    addStatMod(u, opt, flags) {
      flags = flags || {};
      const val = toNum(opt.value, 0);
      if (!val) return null;
      if (opt.mode === 'pct') {
        const key = opt.conflict || ('pct:' + opt.stat);
        const existing = u.statMods.find(m => m.stat === opt.stat && m.mode === 'pct' && (m.value >= 0) === (val >= 0) && (m.battleKey === opt.battleKey || m.conflict === key));
        if (existing && flags.allowPctStack) {
          const cap = opt.stacks == null ? 99 : toNum(opt.stacks, 99);
          existing.layers = Math.min(cap, (existing.layers || 1) + 1);
          existing.value = val * existing.layers;
          existing.duration = Math.max(existing.duration, opt.duration == null ? 1 : opt.duration);
          this.recalcStats(u);
          if (!flags.silent) this.entry('buff', `${this.unitName(u)}的${STAT_NAMES[opt.stat]}${existing.value >= 0 ? '提高' : '降低'}${pct(Math.abs(existing.value))}（${opt.sourceName || ''}，第${existing.layers}层）`, { side: u.side, uid: u.uid });
          return existing;
        }
        if (existing && !flags.allowPctStack) {
          if (!flags.silent) this.entry('buff', `${this.unitName(u)}已存在${STAT_NAMES[opt.stat]}${val >= 0 ? '提升' : '降低'}效果，无法叠加`, { side: u.side, uid: u.uid });
          return null;
        }
      } else if (opt.conflict) {
        const existing = u.statMods.find(m => m.stat === opt.stat && m.mode !== 'pct' && (m.conflict === opt.conflict || (opt.battleKey && m.battleKey === opt.battleKey)));
        if (existing && !flags.allowFlatStack) {
          existing.duration = Math.max(existing.duration, opt.duration == null ? 1 : opt.duration);
          if (Math.abs(val) > Math.abs(existing.value)) existing.value = val;
          this.recalcStats(u);
          if (!flags.silent) this.entry('buff', `${this.unitName(u)}的${STAT_NAMES[opt.stat]}${existing.value >= 0 ? '提升' : '降低'}效果已刷新`, { side: u.side, uid: u.uid });
          if (existing.value < 0) this.triggerCondDots(u, 'statDebuff');
          return existing;
        }
      }
      const mod = {
        stat: opt.stat, mode: opt.mode, value: val, duration: opt.duration == null ? 1 : opt.duration,
        sourceName: opt.sourceName || '', sourceKind: opt.sourceKind || '', conflict: opt.conflict || null,
        battleKey: opt.battleKey || null
      };
      u.statMods.push(mod);
      this.recalcStats(u);
      if (!flags.silent) {
        const txt = `${this.unitName(u)}的${STAT_NAMES[opt.stat]}${val >= 0 ? '提高' : '降低'}${Math.abs(opt.mode === 'pct' ? pct(val) : roundHalf(val))}${opt.sourceName ? '（' + opt.sourceName + '）' : ''}`;
        this.entry('buff', txt, { side: u.side, uid: u.uid });
      }
      if (val < 0) this.triggerCondDots(u, 'statDebuff');
      return mod;
    }
    addMod(target, opt, flags) {
      flags = flags || {};
      if (!target || target.dead) return null;
      const val = toNum(opt.value, 0);
      if (!val && !opt.perDistance && !opt.defPct && !opt.resPct) return null;
      if (opt.sourceKind === 'command' && !flags.force) {
        const groupMatch = (m) => {
          if (m.sourceKind !== 'command' || m.duration === 0) return false;
          if (m.side !== (opt.side || 'dealt')) return false;
          if ((m.value >= 0) !== (val >= 0)) return false;
          if (m.side === 'dealt') return true;
          return m.dtype === (opt.dtype || 'all') || m.dtype === 'all' || (opt.dtype || 'all') === 'all';
        };
        const sameGroup = target.mods.filter(groupMatch);
        const foreign = sameGroup.find(m => m.sourceName !== (opt.sourceName || ''));
        if (foreign) {
          if (!flags.silent) this.entry('buff', `${this.unitName(target)}已存在同类指挥效果，后手无效`, { side: target.side, uid: target.uid });
          return null;
        }
        if (opt.stacks && opt.stackKey) {
          const count = sameGroup.filter(m => m.stackKey === opt.stackKey).length;
          if (count >= opt.stacks) return null;
        } else {
          const own = sameGroup.find(m => !m.stackKey);
          if (own) {
            own.duration = Math.max(own.duration, opt.duration == null ? 1 : opt.duration);
            return own;
          }
        }
      } else if (opt.stacks && opt.stackKey) {
        const count = target.mods.filter(m => m.stackKey === opt.stackKey && m.duration !== 0).length;
        if (count >= opt.stacks) return null;
      }
      const m = {
        side: opt.side || 'dealt', dtype: opt.dtype || 'all', value: val,
        duration: opt.duration == null ? 1 : (opt.duration <= 0 ? 1 : opt.duration),
        sourceName: opt.sourceName || '', sourceKind: opt.sourceKind || '',
        condition: opt.condition || null, exceptFire: !!opt.exceptFire,
        vsSystem: opt.vsSystem, fromSystem: opt.fromSystem, fromSystems: opt.fromSystems,
        vsPos: opt.vsPos, vsMostTroops: !!opt.vsMostTroops, vsLeastTroops: !!opt.vsLeastTroops,
        minRound: opt.minRound, maxRound: opt.maxRound, terrain: opt.terrain,
        mainTacticOnly: !!opt.mainTacticOnly, dmgType: opt.dmgType || null,
        charges: opt.charges == null ? null : opt.charges,
        procChance: opt.procChance == null ? null : opt.procChance,
        perDistance: opt.perDistance || 0,
        commandKey: opt.sourceKind === 'command' ? (opt.side || 'dealt') + ':' + (opt.dtype || 'all') : null,
        stackKey: opt.stackKey || null,
        tacticId: opt.tacticId == null ? null : opt.tacticId,
        ownerUid: opt.ownerUid || null
      };
      target.mods.push(m);
      if (!flags.silent && val) {
        let txt;
        if (m.side === 'taken') txt = `${this.unitName(target)}受到的${dtypeName(m.dtype)}伤害${val >= 0 ? '提高' : '降低'}${pct(Math.abs(val))}`;
        else if (m.side === 'healReceive') txt = `${this.unitName(target)}受到的恢复效果提高${pct(val)}`;
        else txt = `${this.unitName(target)}造成的${dtypeName(m.dtype)}伤害${val >= 0 ? '提高' : '降低'}${pct(Math.abs(val))}`;
        this.entry('buff', txt + (m.sourceName ? '（' + m.sourceName + '）' : ''), { side: target.side, uid: target.uid });
      }
      return m;
    }
    addPierce(u, opt) {
      u.pierces.push({ defPct: opt.defPct || 0, resPct: opt.resPct || 0, duration: opt.duration == null ? 1 : opt.duration, sourceName: opt.sourceName || '' });
    }
    addRangeMod(u, opt) {
      u.rangeMods.push({ key: opt.key || 'distance', value: toNum(opt.value, 0), duration: opt.duration == null ? 1 : opt.duration, sourceName: opt.sourceName || '' });
      this.recalcStats(u);
    }
    addControl(u, control, duration, opt) {
      opt = opt || {};
      if (!u || u.dead) return false;
      if (HARD_CONTROLS.includes(control)) {
        if (u.states.some(s => s.state === 'insight' && s.duration !== 0)) {
          if (!opt.silent) this.entry('control', `${this.unitName(u)}处于洞察状态，免疫${CONTROL_NAMES[control] || control}`, { side: u.side, uid: u.uid });
          return false;
        }
        if (control === 'fear' && u.states.some(s => s.state === 'immuneFear' && s.duration !== 0)) {
          if (!opt.silent) this.entry('control', `${this.unitName(u)}免疫怯战`, { side: u.side, uid: u.uid });
          return false;
        }
      }
      const existing = u.controls.find(c => c.control === control);
      if (existing) {
        if (!opt.silent) this.entry('control', `${this.unitName(u)}已存在${CONTROL_NAMES[control] || control}效果，无法叠加`, { side: u.side, uid: u.uid });
        return false;
      }
      u.controls.push({
        control, duration: duration == null ? 1 : duration,
        sourceName: opt.sourceName || '', sourceKind: opt.sourceKind || '',
        sourceUid: opt.sourceUid || null
      });
      if (!opt.silent) this.entry('control', `${this.unitName(u)}进入${CONTROL_NAMES[control] || control}状态${duration ? '，持续' + duration + '回合' : ''}${opt.sourceName ? '（' + opt.sourceName + '）' : ''}`, { side: u.side, uid: u.uid });
      return true;
    }
    addState(u, state, duration, opt) {
      opt = opt || {};
      if (!u || u.dead) return false;
      if (state === 'cleanse') {
        this.cleanse(u, opt.sourceName);
        return true;
      }
      const stacks = opt.stacks || 1;
      const rate = opt.rate;
      const existing = u.states.find(s => s.state === state);
      if (existing) {
        existing.duration = Math.max(existing.duration || 1, duration == null ? 1 : duration);
        if (state === 'evade') existing.stacks = Math.max(existing.stacks || 1, stacks);
        if (rate != null) existing.rate = Math.max(existing.rate || 0, rate);
        if (opt.tacticId != null) existing.tacticId = opt.tacticId;
        if (opt.tacticOwnerUid) existing.tacticOwnerUid = opt.tacticOwnerUid;
        if (!opt.silent) this.entry('buff', `${this.unitName(u)}的${STATE_NAMES[state] || state}状态已刷新`, { side: u.side, uid: u.uid });
        return true;
      }
      u.states.push({
        state, duration: duration == null ? 1 : duration, stacks, rate: rate == null ? null : rate, sourceName: opt.sourceName || '',
        tacticId: opt.tacticId == null ? null : opt.tacticId, tacticOwnerUid: opt.tacticOwnerUid || null
      });
      if (!opt.silent) this.entry('buff', `${this.unitName(u)}获得${STATE_NAMES[state] || state}状态${duration ? '，持续' + duration + '回合' : ''}${opt.sourceName ? '（' + opt.sourceName + '）' : ''}`, { side: u.side, uid: u.uid });
      return true;
    }
    cleanse(u, sourceName) {
      const before = u.controls.length + u.dots.length;
      u.controls = [];
      u.dots = [];
      u.statMods = u.statMods.filter(m => !(m.value < 0));
      u.mods = u.mods.filter(m => !((m.side === 'taken' && m.value > 0) || (m.side === 'dealt' && m.value < 0) || (m.side === 'healReceive' && m.value < 0)));
      u.states = u.states.filter(s => !NEGATIVE_STATES.includes(s.state));
      this.recalcStats(u);
      this.entry('buff', `${this.unitName(u)}移除全部有害负面状态${sourceName ? '（' + sourceName + '）' : ''}`, { side: u.side, uid: u.uid });
    }
    purgeUnit(u, sourceName) {
      const had = u.states.filter(s => !NEGATIVE_STATES.includes(s.state) && s.state !== 'cleanse').length +
        u.statMods.filter(m => m.value > 0).length +
        u.mods.filter(m => (m.side === 'dealt' && m.value > 0) || (m.side === 'taken' && m.value < 0) || (m.side === 'healReceive' && m.value > 0)).length;
      u.states = u.states.filter(s => NEGATIVE_STATES.includes(s.state));
      u.statMods = u.statMods.filter(m => !(m.value > 0));
      u.mods = u.mods.filter(m => !((m.side === 'dealt' && m.value > 0) || (m.side === 'taken' && m.value < 0) || (m.side === 'healReceive' && m.value > 0)));
      this.recalcStats(u);
      this.entry('buff', `${this.unitName(u)}的${had}个有益效果被移除${sourceName ? '（' + sourceName + '）' : ''}`, { side: u.side, uid: u.uid });
    }
    hasControl(u, c) { return u.controls.some(x => x.control === c && x.duration !== 0); }
    hasState(u, s) { return u.states.some(x => x.state === s && x.duration !== 0); }
    getState(u, s) { return u.states.find(x => x.state === s && x.duration !== 0); }
    isControlled(u) { return u.controls.some(c => HARD_CONTROLS.includes(c.control) && c.duration !== 0); }
    tacticStatOf(owner, key) {
      if (!owner) return null;
      const k = key == null ? 'normal' : String(key);
      let entry = owner.tacticStats[k];
      if (!entry) entry = owner.tacticStats[k] = { casts: 0, tries: 0, damage: 0, damageHits: 0, heal: 0, healHits: 0, boost: 0 };
      return entry;
    }
    creditTactic(owner, key, field, amount) {
      if (!owner || !(amount > 0)) return;
      const entry = this.tacticStatOf(owner, key);
      if (!entry) return;
      entry[field] += amount;
      if (field === 'damage') entry.damageHits += 1;
      else if (field === 'heal') entry.healHits += 1;
    }
    addDot(target, eff, source, tactic, owner) {
      if (!target || target.dead) return;
      const srcStat = source.stats[eff.scale || (eff.dmg === 'phys' ? 'attack' : 'ruse')] || 0;
      let rate = toNum(eff.rate, 0);
      if (eff.growth) rate += eff.growth * (srcStat - 80);
      rate = Math.max(0, rate);
      const dot = {
        type: eff.dot, dmg: eff.dmg || 'strat', rate,
        // 持续 N 回合 = 结算 N 次；写明「可生效M次」的按 M 补足跳数预算
        duration: Math.max(eff.duration == null ? 1 : eff.duration, eff.maxTimes == null ? 0 : eff.maxTimes),
        sourceName: tactic ? tactic.name : '', sourceUid: source.uid, sourceUnit: source,
        tacticId: tactic ? tactic.id : null, tacticOwnerUid: (owner || source).uid,
        element: eff.element || null, ignoreEvade: !!eff.ignoreEvade,
        armedSeq: this.actionSeq,
        cond: eff.cond || null,
        left: eff.maxTimes == null ? Infinity : eff.maxTimes
      };
      // duration 就是剩余跳数：持续 N 回合 = 结算 N 次，跳完即消失（净化也会吞掉没跳完的份数）
      target.dots = target.dots.filter(d => d.type !== dot.type || (d.duration > 0 && d.left > 0));
      const existing = target.dots.find(d => d.type === dot.type);
      if (existing) {
        // 同类不叠加：数值取高的那份，持续时间一律刷新为新挂上的值
        if (rate >= existing.rate) {
          Object.assign(existing, dot);
          this.entry('dot', `${this.unitName(target)}的${DOT_NAMES[dot.type] || dot.type}效果被更强效果覆盖（伤害率${pct(rate)}）`, { side: target.side, uid: target.uid });
        } else {
          existing.duration = dot.duration;
          existing.armedSeq = dot.armedSeq;
          this.entry('dot', `${this.unitName(target)}已存在更强${DOT_NAMES[dot.type] || dot.type}效果，无法叠加`, { side: target.side, uid: target.uid });
        }
      } else {
        target.dots.push(dot);
        this.entry('dot', `${this.unitName(target)}陷入${DOT_NAMES[dot.type] || dot.type}状态，伤害率${pct(rate)}，持续${dot.duration}回合${isFinite(dot.left) ? '，最多生效' + dot.left + '次' : ''}${dot.cond ? '（' + DOT_COND_TEXT[dot.cond] + '时结算）' : ''}`, { side: target.side, uid: target.uid });
        this.fireAppliedDot(target, source, dot);
      }
    }
    fireAppliedDot(target, source, dot) {
      const list = this.triggers.filter(x => x.on === 'appliedDot' && x.unit.side !== target.side && this.isAlive(x.unit));
      for (const trig of list) {
        if (this.over) return;
        this.tryTrigger(trig, { damaged: target, source, dotType: dot.type });
      }
    }
    addHealEffect(target, eff, source, tactic, owner) {
      if (!target || target.dead) return;
      const srcStat = source.stats[eff.scale || 'ruse'] || 0;
      let rate = toNum(eff.rate, 0);
      if (eff.growth) rate += eff.growth * (srcStat - 80);
      rate = Math.max(0, rate);
      const heal = {
        mode: eff.mode, rate, rateBase: toNum(eff.rate, 0), growth: eff.growth || 0, scale: eff.scale || 'ruse',
        duration: eff.duration == null ? 1 : eff.duration, sourceName: tactic ? tactic.name : '',
        sourceUid: source.uid, sourceUnit: source, every: eff.every || null, ramp: eff.ramp || null,
        tacticId: tactic ? tactic.id : null, tacticOwnerUid: (owner || source).uid,
        tickCount: 0
      };
      if (eff.mode === 'rest') {
        const existing = target.restHeals[0];
        if (existing && heal.rate <= existing.rate) {
          existing.duration = Math.max(existing.duration, heal.duration);
          this.entry('heal', `${this.unitName(target)}已存在同等或更强的休整效果`, { side: target.side, uid: target.uid });
          return;
        }
        target.restHeals = [heal];
        this.entry('heal', `${this.unitName(target)}获得休整效果（恢复率${pct(rate)}，持续${heal.duration}回合）`, { side: target.side, uid: target.uid });
      } else {
        target.hotHeals.push(heal);
        this.entry('heal', `${this.unitName(target)}获得持续型急救效果（恢复率${pct(rate)}，持续${heal.duration}回合）`, { side: target.side, uid: target.uid });
      }
    }

    /* ---------------- 目标与距离 ---------------- */
    livingAll() { return this.units.filter(u => this.isAlive(u)); }
    livingTeam(side) { return this.teams[side].heroes.filter(u => this.isAlive(u)); }
    livingEnemies(side) { return this.livingTeam(side === 'A' ? 'B' : 'A'); }
    livingRank(u) {
      if (!this.isAlive(u)) return u.posIndex;
      return this.teams[u.side].heroes.filter(x => this.isAlive(x) && x.posIndex < u.posIndex).length;
    }
    distanceBetween(a, b) {
      if (a.side === b.side) return 0;
      return this.livingRank(a) + this.livingRank(b) + 1;
    }
    inRange(a, b, range) {
      if (!this.isAlive(b)) return false;
      return this.distanceBetween(a, b) <= range;
    }
    pick(arr) { return arr.length ? arr[Math.floor(this.rng() * arr.length)] : null; }
    resolveTargets(unit, spec, ctx) {
      spec = spec || {};
      ctx = ctx || {};
      let pool = [];
      const side = spec.side || 'enemy';
      if (spec.selfOnly || side === 'self') {
        pool = unit && this.isAlive(unit) ? [unit] : [];
      } else if (side === 'enemy') {
        pool = this.livingEnemies(unit.side);
      } else if (side === 'ally') {
        pool = this.livingTeam(unit.side);
      } else if (side === 'any') {
        pool = this.livingAll();
      } else if (side === 'attackTarget') {
        const t = ctx.attackTarget;
        pool = t && this.isAlive(t) ? [t] : [];
      } else if (side === 'damagedAlly') {
        const t = ctx.damaged;
        pool = t && this.isAlive(t) && t.side === unit.side ? [t] : [];
      } else if (side === 'damagedEnemy') {
        const t = ctx.damaged;
        pool = t && this.isAlive(t) && t.side !== unit.side ? [t] : [];
      } else if (side === 'source') {
        const s = ctx.source;
        pool = s && this.isAlive(s) ? [s] : [];
      } else if (side === 'sourceAlly') {
        const s = ctx.source;
        pool = s ? this.livingTeam(s.side) : [];
      } else if (side === 'sourceEnemy') {
        const s = ctx.source;
        pool = s ? this.livingEnemies(s.side) : [];
      } else if (side === 'adjacentDamagedEnemy') {
        const d = ctx.damaged;
        pool = d ? this.teams[d.side].heroes.filter(x => this.isAlive(x) && x !== d && Math.abs(x.posIndex - d.posIndex) === 1) : [];
      }
      if (spec.excludeSelf) pool = pool.filter(x => x !== unit);
      if (spec.excludeSource && ctx.source) pool = pool.filter(x => x !== ctx.source);
      if (side === 'enemy' || side === 'any' || side === 'sourceEnemy' || side === 'damagedEnemy') {
        pool = pool.filter(x => !this.hasState(x, 'untargetable'));
      }
      if (spec.pos) pool = pool.filter(x => x.posKey === spec.pos);
      if (spec.system) pool = pool.filter(x => x.system === spec.system);
      const distLimit = spec.distance != null ? spec.distance : (ctx.defaultDistance != null ? ctx.defaultDistance : null);
      if (distLimit != null && distLimit > 0) pool = pool.filter(x => this.distanceBetween(unit, x) <= distLimit);
      if (!pool.length && side !== 'attackTarget' && side !== 'damagedAlly' && side !== 'damagedEnemy' && spec.fallbackEnemy) {
        pool = this.livingEnemies(unit.side);
        if (distLimit != null && distLimit > 0) pool = pool.filter(x => this.distanceBetween(unit, x) <= distLimit);
      }
      if (!pool.length) return [];
      if (spec.mode === 'all') return pool.slice();
      let count = spec.count;
      if (spec.countMin != null && spec.countMax != null) count = weightedCount(this.rng, spec.countMin, spec.countMax);
      if (count == null) count = spec.mode === 'group' ? 2 : 1;
      if (spec.mode === 'single') count = 1;
      count = Math.min(count, pool.length);
      if (spec.pick) {
        const sorted = pool.slice();
        switch (spec.pick) {
          case 'rear': sorted.sort((a, b) => b.posIndex - a.posIndex); break;
          case 'front': sorted.sort((a, b) => a.posIndex - b.posIndex); break;
          case 'mostTroops': sorted.sort((a, b) => b.troops - a.troops); break;
          case 'leastTroops': sorted.sort((a, b) => a.troops - b.troops); break;
          case 'mostWounded': sorted.sort((a, b) => b.wounded - a.wounded); break;
          case 'fastest': sorted.sort((a, b) => b.stats.speed - a.stats.speed); break;
          case 'highestAttack': sorted.sort((a, b) => b.stats.attack - a.stats.attack); break;
          case 'highestRuse': sorted.sort((a, b) => b.stats.ruse - a.stats.ruse); break;
          case 'lowestRuse': sorted.sort((a, b) => a.stats.ruse - b.stats.ruse); break;
          case 'lowestDef': sorted.sort((a, b) => a.stats.def - b.stats.def); break;
          default: break;
        }
        return sorted.slice(0, count);
      }
      if (spec.mode === 'single') return [pool[Math.floor(this.rng() * pool.length)]];
      if (spec.independent) {
        const out = [];
        for (let i = 0; i < count; i++) out.push(pool[Math.floor(this.rng() * pool.length)]);
        return out;
      }
      return sample(pool, count, this.rng);
    }
    attackDistance(u) { return Math.max(0, u.distance); }
    selectNormalTarget(u) {
      const taunts = u.controls.filter(c => c.control === 'taunt').map(c => this.byUid[c.sourceUid]).filter(x => x && this.isAlive(x) && !this.hasState(x, 'untargetable'));
      let target = null;
      if (taunts.length) target = this.pick(taunts);
      else if (this.hasControl(u, 'berserk')) {
        const pool = this.livingAll().filter(x => x !== u && !this.hasState(x, 'untargetable'));
        target = this.pick(pool);
      } else {
        const cand = this.livingEnemies(u.side).filter(x => !this.hasState(x, 'untargetable') && this.distanceBetween(u, x) <= this.attackDistance(u));
        target = this.pick(cand);
      }
      if (target) {
        const guards = this.teams[target.side].heroes.filter(x => this.isAlive(x) && this.hasState(x, 'guard') && x !== target);
        if (guards.length) {
          const g = this.pick(guards);
          if (g) { target = g; }
        }
      }
      return target;
    }

    /* ---------------- 行动流程 ---------------- */
    actionOrder() {
      const all = this.units.filter(u => this.isAlive(u));
      const first = all.filter(u => this.hasState(u, 'first') || this.troopFirst(u));
      const rest = all.filter(u => !first.includes(u));
      const cmp = (a, b) => {
        const sp = b.stats.speed - a.stats.speed;
        if (sp) return sp;
        if (a.side !== b.side) return a.side === 'A' ? -1 : 1;
        return a.posIndex - b.posIndex;
      };
      first.sort(cmp); rest.sort(cmp);
      return first.concat(rest);
    }
    troopFirst(u) {
      if (u.specials.has('longBow') && this.round <= 2) return true;
      if (u.specials.has('whiteDeathSoldier') && this.round <= 2) return true;
      return false;
    }
    run() {
      for (let r = 1; r <= this.maxRounds; r++) {
        if (this.over) break;
        this.round = r;
        this.startBlock('round', '第' + r + '回合', r);
        this.resolvePrepared();
        this.fireRoundStart();
        const order = this.actionOrder();
        this.entry('order', `第${r}回合行动顺序：${order.map(u => this.unitName(u)).join(' → ')}`, { round: r });
        for (const u of order) {
          if (this.over) break;
          if (!this.isAlive(u)) continue;
          this.unitAction(u);
        }
        if (this.over) break;
        this.fireRoundEnd();
        if (this.over) break;
        if (r < this.maxRounds) this.woundedDecay();
        this.expireDurations();
        this.roundSummary(r);
      }
      if (!this.over) {
        const keyA = this.teams.A.rear, keyB = this.teams.B.rear;
        if (keyA && keyA.dead) this.finish('B');
        else if (keyB && keyB.dead) this.finish('A');
        else this.finish('draw');
      }
      return this.result();
    }
    resolvePrepared() {
      const units = this.units.filter(u => this.preparing.some(p => p.unit === u));
      for (const u of units) {
        if (this.over) return;
        const due = [];
        this.preparing = this.preparing.filter(p => {
          if (p.unit !== u) return true;
          if (p.round <= this.round) { due.push(p); return false; }
          return true;
        });
        for (const p of due) {
          if (!this.isAlive(u)) continue;
          if (this.hasControl(u, 'chaos')) {
            this.entry('tactic', `${this.unitName(u)}处于混乱状态，${this.tacticName(p.tactic.tactic)}准备中断`, { side: u.side, uid: u.uid });
            continue;
          }
          if (!this.tacticReachOk(u, p.tactic.tactic, { prepared: true })) {
            this.entry('tactic', `${this.unitName(u)}的有效距离内没有目标，准备好的${this.tacticName(p.tactic.tactic)}未能生效`, { side: u.side, uid: u.uid, fail: true });
            continue;
          }
          this.entry('tactic', `${this.unitName(u)}准备好的${this.tacticName(p.tactic.tactic)}发动！`, { side: u.side, uid: u.uid });
          this.actionSeq += 1;
          this.executeTactic(u, p.tactic, 'active', { prepared: true });
          if (this.isAlive(u)) this.fireTriggers('afterTactic', u, { owner: u, tactic: p.tactic });
        }
      }
    }
    fireRoundStart() {
      for (const u of this.actionOrder()) {
        if (this.over) break;
        this.applyRoundTrait(u);
        this.fireTriggers('roundStart', u, { owner: u });
      }
    }
    applyRoundTrait(u) {
      if (u.traitspecial.has('wenTao') && this.round >= 3) {
        this.addMod(u, { side: 'dealt', dtype: 'strat', value: 0.15, duration: 1, charges: 1, sourceName: '文韬', sourceKind: 'trait' }, { silent: false });
      }
      if (u.specials.has('heavyInfantry')) {
        this.addMod(u, { side: 'taken', dtype: 'all', value: -0.08, duration: 1, sourceName: '重步兵', sourceKind: 'troop' }, { silent: true });
      }
    }
    unitAction(u) {
      if (!this.isAlive(u)) return;
      this.entry('action', `【${u.hero.name}】行动开始`, { side: u.side, uid: u.uid, round: this.round });
      this.actionSeq += 1;
      this.tickDotsFor(u);
      if (!this.isAlive(u)) { this.entry('action', `【${u.hero.name}】无法再战`, { side: u.side, uid: u.uid, dead: true }); return; }
      for (const t of u.tactics) {
        this.fireTriggers('actionStart', u, { owner: u, tactic: t }, t);
      }
      this.tickRestHeals(u);
      if (u.dead) return;
      if (this.hasControl(u, 'chaos')) {
        this.entry('control', `${this.unitName(u)}处于混乱状态，无法执行行动`, { side: u.side, uid: u.uid });
        this.entry('action', `【${u.hero.name}】行动结束`, { side: u.side, uid: u.uid });
        return;
      }
      const hesitate = this.hasControl(u, 'hesitate');
      if (!hesitate) this.tryActiveTactics(u);
      else this.entry('control', `${this.unitName(u)}处于犹豫状态，无法发动主动战法`, { side: u.side, uid: u.uid });
      if (u.dead) { this.entry('action', `【${u.hero.name}】无法再战`, { side: u.side, uid: u.uid, dead: true }); return; }
      if (this.hasControl(u, 'fear')) {
        this.entry('control', `${this.unitName(u)}处于怯战状态，无法普通攻击，追击战法无法判定`, { side: u.side, uid: u.uid });
      } else {
        this.doNormalAttack(u);
      }
      if (this.isAlive(u)) this.entry('action', `【${u.hero.name}】行动结束`, { side: u.side, uid: u.uid });
      else this.entry('action', `【${u.hero.name}】无法再战`, { side: u.side, uid: u.uid, dead: true });
    }
    tryActiveTactics(u) {
      if (this.hasState(u, 'noActive')) {
        this.entry('control', `${this.unitName(u)}无法发动主动战法`, { side: u.side, uid: u.uid });
        return;
      }
      for (const t of u.tactics) {
        if (t.tactic.kind !== 'active') continue;
        if (this.over) return;
        const base = t.tactic.probability ? t.tactic.probability.max : 0;
        this.fireAttemptTriggers(u, t);
        const chance = this.activationChance(u, base, t);
        const cText = pct(chance);
        if (!this.tacticReachOk(u, t.tactic, {})) {
          this.entry('tactic', `${this.unitName(u)}的有效距离内没有目标，${this.tacticName(t.tactic)}无法发动`, { side: u.side, uid: u.uid, fail: true });
          continue;
        }
        this.entry('tactic', `${this.unitName(u)}的${this.tacticName(t.tactic)}当前发动率为${cText}`, { side: u.side, uid: u.uid });
        if (!this.roll(chance)) {
          this.entry('tactic', `${this.unitName(u)}未发动${this.tacticName(t.tactic)}`, { side: u.side, uid: u.uid, fail: true });
          continue;
        }
        if (t.tactic.prepare > 0) {
          this.preparing.push({ unit: u, tactic: t, round: this.round + t.tactic.prepare });
          this.entry('tactic', `${this.unitName(u)}开始准备${this.tacticName(t.tactic)}，将于${this.round + t.tactic.prepare}回合发动`, { side: u.side, uid: u.uid });
        } else {
          this.entry('tactic', `${this.unitName(u)}发动${this.tacticName(t.tactic)}！`, { side: u.side, uid: u.uid });
          this.executeTactic(u, t, 'active', {});
          if (this.isAlive(u)) this.fireTriggers('afterTactic', u, { owner: u, tactic: t });
        }
      }
    }
    activationChance(u, base, tacticEntry) {
      if (u.morale <= 0) return 0;
      let bonus = 0;
      const used = [];
      for (const m of u.activationMods) {
        if (!m.value || m.duration === 0) continue;
        if (m.dmg && m.dmg !== u.mainDamageType) continue;
        /* 限定「战法本身」的伤害类型：如「攻击类主动战法发动率提升」只吃物理攻击类战法 */
        if (m.tacticDmg && (!tacticEntry || !tacticEntry.tactic || tacticDamageKind(tacticEntry.tactic) !== m.tacticDmg)) continue;
        if (m.rounds && m.rounds.indexOf(this.round) < 0) continue;
        if (m.names && (!tacticEntry || !tacticEntry.tactic || m.names.indexOf(tacticEntry.tactic.name) < 0)) continue;
        if (m.scope === 'main') {
          if (!tacticEntry || tacticEntry.source !== 'main') continue;
        } else if (m.scope === 'prepare') {
          if (!tacticEntry || !(tacticEntry.tactic && tacticEntry.tactic.prepare > 0)) continue;
        } else if (m.scope === 'mainActiveChase') {
          if (!tacticEntry || tacticEntry.source !== 'main') continue;
          if (!tacticEntry.tactic || (tacticEntry.tactic.kind !== 'active' && tacticEntry.tactic.kind !== 'chase')) continue;
        } else if (m.scope === 'active') {
          if (tacticEntry && tacticEntry.tactic && tacticEntry.tactic.kind !== 'active') continue;
        } else if (m.scope === 'chase') {
          if (tacticEntry && tacticEntry.tactic && tacticEntry.tactic.kind !== 'chase') continue;
        }
        bonus += m.value;
        if (m.charges != null) used.push(m);
      }
      for (const m of used) {
        m.charges -= 1;
        if (m.charges <= 0) m.duration = 0;
      }
      return clamp(base * (1 + (u.morale - 100) * 0.006) + bonus, 0, 1);
    }
    chanceWithMorale(u, base) {
      if (base == null) return 1;
      if (u.morale <= 0) return 0;
      return clamp(base * (1 + (u.morale - 100) * 0.006), 0, 1);
    }
    roll(chance) { return this.rng() < chance; }
    doNormalAttack(u) {
      if (this.hasState(u, 'noNormalAttack')) {
        this.entry('attack', `${this.unitName(u)}受【不攻】效果影响，无法进行普通攻击`, { side: u.side, uid: u.uid });
        return;
      }
      const combo = this.hasState(u, 'combo');
      const times = combo ? 2 : 1;
      for (let i = 0; i < times; i++) {
        if (!this.isAlive(u) || this.over) return;
        const target = this.selectNormalTarget(u);
        if (!target) {
          this.entry('attack', `${this.unitName(u)}由于射程不足，无法进行普通攻击`, { side: u.side, uid: u.uid });
          return;
        }
        if (i > 0) this.entry('attack', `${this.unitName(u)}【连击】再次发动普通攻击`, { side: u.side, uid: u.uid });
        this.performNormalHit(u, target, i);
      }
    }
    performNormalHit(u, target, idx) {
      u.statsCount.normalAttacks++;
      this.tacticStatOf(u, 'normal').casts++;
      this.entry('attack', `${this.unitName(u)}对${this.unitName(target)}发动普通攻击`, { side: u.side, uid: u.uid, targetUid: target.uid });
      const res = this.dealDamage(u, target, {
        kind: 'normal', dmgType: 'phys', rate: 1, random: true,
        tacticName: '普通攻击', main: true, tacticId: 'normal', tacticOwnerUid: u.uid
      });
      this.fireAfterNormal(u, target);
      this.triggerCondDots(u, 'normal');
      if (res.hit) {
        this.triggerCondDots(target, 'normal');
        this.fireChase(u, target);
      }
      if (res.hit && this.isAlive(target)) this.tryCounter(target, u);
      this.triggerSplit(u, target);
      if (u.scatterTrait && !u.scatterUsed) {
        u.scatterUsed = true;
        const pool = this.livingEnemies(u.side).filter(x => x !== target);
        const extra = sample(pool, 2, this.rng);
        for (const ex of extra) {
          this.entry('attack', `${this.unitName(u)}【散射】波及${this.unitName(ex)}`, { side: u.side, uid: u.uid, targetUid: ex.uid });
          this.dealDamage(u, ex, { kind: 'split', dmgType: 'phys', rate: 0.4, tacticName: '散射', noEvadeCounter: true, tacticId: 'normal', tacticOwnerUid: u.uid });
        }
      }
    }
    fireChase(u, target) {
      for (const t of u.tactics) {
        if (t.tactic.kind !== 'chase') continue;
        if (this.over) return;
        if (!this.isAlive(target)) return;
        const base = t.tactic.probability ? t.tactic.probability.max : 0;
        this.fireAttemptTriggers(u, t);
        const chance = this.activationChance(u, base, t);
        this.entry('chase', `${this.unitName(u)}的${this.tacticName(t.tactic)}发动率为${pct(chance)}`, { side: u.side, uid: u.uid });
        if (this.roll(chance)) {
          if (!this.tacticReachOk(u, t.tactic, { attackTarget: target })) {
            this.entry('chase', `${this.unitName(u)}的有效距离内没有目标，${this.tacticName(t.tactic)}未能生效`, { side: u.side, uid: u.uid, fail: true });
            continue;
          }
          this.entry('chase', `${this.unitName(u)}发动${this.tacticName(t.tactic)}！`, { side: u.side, uid: u.uid });
          this.executeTactic(u, t, 'chase', { attackTarget: target });
        } else {
          this.entry('chase', `${this.unitName(u)}未发动${this.tacticName(t.tactic)}`, { side: u.side, uid: u.uid, fail: true });
        }
      }
    }
    tryCounter(target, attacker) {
      if (!this.isAlive(target) || !this.isAlive(attacker)) return;
      const st = this.getState(target, 'counter');
      if (!st) return;
      this.entry('counter', `${this.unitName(target)}反击${this.unitName(attacker)}`, { side: target.side, uid: target.uid, targetUid: attacker.uid });
      this.dealDamage(target, attacker, {
        kind: 'counter', dmgType: 'phys', rate: st.rate || 1, tacticName: '反击', ignoreDistance: true, noChase: true,
        tacticId: st.tacticId == null ? 'normal' : st.tacticId,
        tacticOwnerUid: st.tacticOwnerUid || target.uid
      });
    }
    triggerSplit(u, target) {
      const st = this.getState(u, 'split');
      if (!st) return;
      const enemies = this.livingEnemies(u.side).filter(x => Math.abs(x.posIndex - target.posIndex) === 1);
      for (const ex of enemies) {
        this.entry('split', `${this.unitName(u)}【分兵】波及${this.unitName(ex)}`, { side: u.side, uid: u.uid, targetUid: ex.uid });
        this.dealDamage(u, ex, {
          kind: 'split', dmgType: 'phys', rate: st.rate || 0.4, tacticName: '分兵', noEvadeCounter: true,
          tacticId: st.tacticId == null ? 'normal' : st.tacticId,
          tacticOwnerUid: st.tacticOwnerUid || u.uid
        });
      }
    }
    tickRestHeals(u) {
      if (!u.restHeals.length && !u.hotHeals.length) return;
      for (const h of u.restHeals.slice()) {
        const src = this.byUid[h.sourceUid] || h.sourceUnit;
        this.doHeal(src, u, h.rate, { sourceName: h.sourceName, mode: 'rest', tacticId: h.tacticId, tacticOwnerUid: h.tacticOwnerUid });
      }
      for (const h of u.hotHeals.slice()) {
        if (h.duration === 0) continue;
        const src = this.byUid[h.sourceUid] || h.sourceUnit;
        this.doHeal(src, u, h.rate, { sourceName: h.sourceName, mode: 'hot', tacticId: h.tacticId, tacticOwnerUid: h.tacticOwnerUid });
      }
    }

    /* ---------------- 战法触发 ---------------- */
    fireTriggers(on, unit, ctx, onlyTactic) {
      if (this.over) return;
      const list = this.triggers.filter(x => x.on === on && x.unit === unit && (!onlyTactic || x.tactic === onlyTactic));
      for (const trig of list) this.tryTrigger(trig, ctx);
    }
    tryTrigger(trig, ctx) {
      if (this.over) return;
      if (!this.isAlive(trig.unit)) return;
      ctx = ctx || {};
      const phase = trig.phase;
      if (trig.left != null && trig.left <= 0) return;
      if (!this.inWindow(phase)) return;
      if (phase.require && !this.requireOk(phase.require, trig.unit)) return;
      if (phase.ifDmgType) {
        const info = ctx.damageInfo;
        const dt = info && (info.dmgType || (info.opts && info.opts.dmgType) || (info.detail && info.detail.dmgType));
        if (dt !== phase.ifDmgType) return;
      }
      if (phase.ifTacticNames) {
        const info = ctx.damageInfo;
        const tn = info && info.opts && info.opts.tacticName;
        if (!tn || !phase.ifTacticNames.includes(tn)) return;
      }
      if (phase.firstDotHitPerRound) {
        const info = ctx.damageInfo;
        const t = ctx.damaged;
        if (!t || !info || !info.opts || info.opts.kind !== 'dot') return;
        if (t.dotHitRound === this.round) return;
        t.dotHitRound = this.round;
      }
      let chancePassed = false;
      if (phase.chance != null && !phase.independent) {
        const chance = this.chanceWithMorale(trig.unit, phase.chance);
        if (phase.chance !== 1) this.entry('trigger', `${this.unitName(trig.unit)}的${this.tacticName(trig.tactic.tactic)}生效几率为${pct(chance)}`, { side: trig.unit.side, uid: trig.unit.uid, fail: false });
        if (!this.roll(chance)) return;
        chancePassed = true;
      }
      const actor = phase.actorSource && ctx.source && this.isAlive(ctx.source) ? ctx.source : trig.unit;
      this.executePhase(actor, trig.tactic, phase, Object.assign({ kind: trig.tactic.tactic.kind, trigger: trig.on, chancePassed }, ctx, { tacticOwner: trig.unit }));
      if (trig.left != null) trig.left -= 1;
    }
    fireAttemptTriggers(caster, tactic) {
      // 每次掷发动率都记一次判定，比对时用 casts/tries 反推实际发动率
      this.tacticStatOf(caster, tactic.tactic.id).tries++;
      const list = this.triggers.filter(x => x.on === 'attemptTactic' && x.unit === caster && this.isAlive(x.unit));
      for (const trig of list) this.tryTrigger(trig, { caster, attemptedTactic: tactic });
    }
    fireBeforeDamaged(target, source, ctx) {
      const list = this.triggers.filter(x => x.on === 'beforeDamaged' && x.unit === target && this.isAlive(x.unit));
      for (const trig of list) this.tryTrigger(trig, Object.assign({ damaged: target, source }, ctx || {}));
    }
    fireAfterNormal(attacker, target) {
      const list = this.triggers.filter(x => x.on === 'afterNormal' && this.isAlive(x.unit) &&
        (x.unit === attacker || (x.phase.aura && x.unit.side === attacker.side)));
      for (const trig of list) this.tryTrigger(trig, { normalAttacker: attacker, attackTarget: target, source: attacker });
    }
    fireDealtDamage(source, target, info) {
      const list = this.triggers.filter(x => x.on === 'dealtDamage' && x.phase.aura && this.isAlive(x.unit) && x.unit.side === source.side);
      for (const trig of list) {
        if (this.over) return;
        this.tryTrigger(trig, { source, damaged: target, damageInfo: info });
      }
    }
    fireDamaged(target, source, info) {
      const list = this.triggers.filter(x => x.on === 'damaged' && (x.unit.side === target.side));
      for (const trig of list) {
        if (this.over) return;
        if (trig.phase.target && trig.phase.target.selfOnly && trig.unit !== target) continue;
        this.tryTrigger(trig, { damaged: target, source, damageInfo: info });
      }
      const enemyList = this.triggers.filter(x => x.on === 'enemyDamaged' && x.unit.side !== target.side && this.isAlive(x.unit));
      for (const trig of enemyList) this.tryTrigger(trig, { damaged: target, source, damageInfo: info });
      this.checkHpThreshold(target);
    }
    checkHpThreshold(u) {
      if (!this.isAlive(u)) return;
      const ratio = u.troops / u.initialTroops;
      for (const trig of this.triggers.filter(x => x.on === 'hpThreshold' && x.unit === u)) {
        const key = trig.tactic.tactic.id;
        u.hpTriggered[key] = u.hpTriggered[key] || {};
        const thresholds = trig.phase.threshold != null ? [toNum(trig.phase.threshold, 0)] : [0.9, 0.8, 0.7, 0.6];
        for (const th of thresholds) {
          if (ratio <= th && !u.hpTriggered[key][th] && this.inWindow(trig.phase)) {
            u.hpTriggered[key][th] = true;
            this.entry('trigger', `${this.unitName(u)}兵力首次低于${pct(th)}，${this.tacticName(trig.tactic.tactic)}触发`, { side: u.side, uid: u.uid });
            this.tryTrigger(trig, { damaged: u, source: null, trigger: 'hpThreshold' });
          }
        }
      }
    }
    inWindow(phase) {
      const w = phase && phase.window;
      if (!w) return true;
      if (w.maxRound && this.round > w.maxRound) return false;
      if (w.minRound && this.round < w.minRound) return false;
      if (Array.isArray(w.rounds) && !w.rounds.includes(this.round)) return false;
      if (w.every && this.round % w.every !== 0) return false;
      return true;
    }
    requireOk(req, u, ctx) {
      if (!req) return true;
      const list = Array.isArray(req) ? req : String(req).split(/[,+]/);
      return list.every(raw => {
        const r = String(raw).trim();
        if (!r) return true;
        if (r === 'systemsDiffer') return new Set(u.team.heroes.map(h => h.system)).size === 3;
        if (r === 'baseDistancesDiffer') return new Set(u.team.heroes.map(h => h.baseDistance)).size === 3;
        if (r === 'posFront') return u.posKey === 'front';
        if (r === 'posMid') return u.posKey === 'mid';
        if (r === 'posRear') return u.posKey === 'rear';
        if (r === 'onlyBowAndCavalry') return u.team.heroes.every(h => h.system === '弓' || h.system === '骑');
        if (r === 'enemyMoraleLower' || r === 'enemyMoraleNotLower') {
          const enemies = ((ctx && ctx.enemies) || this.livingEnemies(u.side)).filter(x => this.isAlive(x));
          if (!enemies.length) return false;
          const anyLower = enemies.some(x => toNum(x.morale, 100) < toNum(u.morale, 100));
          return r === 'enemyMoraleLower' ? anyLower : !anyLower;
        }
        return true;
      });
    }
    /* 该战法此刻是否有可作用的目标（不做随机取样，避免扰动 rng 序列）。
       只看「对敌」类效果：有效距离内没有存活敌军 → 返回 false。 */
    tacticReachOk(u, tactic, ctx) {
      if (!tactic || !tactic.phases) return true;
      const cd = this.tacticDistance(u, tactic);
      let sawEnemySpec = false;
      let enemyInRange = null;
      const hasEnemyInRange = () => {
        if (enemyInRange == null) {
          enemyInRange = this.livingEnemies(u.side)
            .filter(x => !this.hasState(x, 'untargetable') && this.distanceBetween(u, x) <= cd).length > 0;
        }
        return enemyInRange;
      };
      for (const p of tactic.phases) {
        if (p.on !== 'activate') continue;
        if (p.require && !this.requireOk(p.require, u)) continue;
        for (const eff of (p.effects || [])) {
          const spec = eff.target || p.target || {};
          const side = spec.side;
          if (side === 'attackTarget') {
            if (ctx && ctx.attackTarget) return true;
            sawEnemySpec = true;
            continue;
          }
          if (side === 'enemy' || side === 'any' || side === 'sourceEnemy' || side === 'damagedEnemy') {
            sawEnemySpec = true;
            if (hasEnemyInRange()) return true;
            continue;
          }
          /* 自身/友军/阶段共享目标等，不受射程限制 */
          return true;
        }
      }
      return !sawEnemySpec;
    }
    executeTactic(u, tacticEntry, trigger, ctx) {
      const tactic = tacticEntry.tactic || tacticEntry;
      if (!u || !this.isAlive(u)) return;
      /* 射程校验：有效距离内没有任何敌方可选时，战法不算发动、也不应记一次 casts，
         否则战报里会出现「发动了但什么都没发生」的假发动。 */
      if (!this.tacticReachOk(u, tactic, ctx)) {
        this.entry('tactic', `${this.unitName(u)}的有效距离内没有目标，${this.tacticName(tactic)}未能生效`, { side: u.side, uid: u.uid, fail: true });
        return;
      }
      u.statsCount.tactics++;
      this.tacticStatOf(u, tactic.id).casts++;
      const phases = tactic.phases.filter(p => p.on === (trigger === 'chase' ? 'activate' : 'activate'));
      const defaultDistance = this.tacticDistance(u, tactic);
      for (const p of phases) {
        this.executePhase(u, tacticEntry, p, Object.assign({ kind: tactic.kind, tacticDistance: defaultDistance }, ctx || {}));
        if (this.over) return;
      }
      /* 「发动后每回合有X%几率……」的后续效果：按本次发动所在回合推算生效窗口 */
      for (let i = 0; i < tactic.phases.length; i++) {
        const p = tactic.phases[i];
        if (!p.windowFromActivation || p.on === 'activate' || p.on === 'prep') continue;
        const dur = Math.max(1, toNum(p.duration, 1));
        const win = Object.assign({}, p.window || {}, { minRound: this.round, maxRound: this.round + dur - 1 });
        const linkId = tactic.id + ':' + i;
        this.triggers = this.triggers.filter(x => !(x.unit === u && x.phase && x.phase.linkActivateId === linkId));
        this.triggers.push({ unit: u, tactic: tacticEntry, phase: Object.assign({}, p, { window: win, linkActivateId: linkId }), on: p.on, left: p.charges == null ? null : toNum(p.charges, 1) });
      }
    }
    executePhase(u, tacticEntry, phase, ctx) {
      if (!u || !this.isAlive(u) || this.over) return;
      const tactic = tacticEntry.tactic || tacticEntry;
      const pCtx = Object.assign({ tacticDistance: this.tacticDistance(u, tactic) }, ctx || {});
      pCtx.tacticOwner = pCtx.tacticOwner || u;
      if (phase.require && !this.requireOk(phase.require, u, pCtx)) return;
      if (phase.sharedTarget && phase.target) {
        pCtx.phaseTargets = this.resolveTargets(u, phase.target, Object.assign({ defaultDistance: pCtx.tacticDistance }, pCtx));
      }
      if (phase.ifDmgType) {
        const info = pCtx.damageInfo;
        const dt = info && (info.dmgType || (info.opts && info.opts.dmgType) || (info.detail && info.detail.dmgType));
        if (dt !== phase.ifDmgType) return;
      }
      if (phase.chance != null && !phase.independent && !pCtx.chancePassed) {
        // 指挥/被动等按阶段判定的几率，同样要吃「发动率提高/降低」加成
        const ch = this.activationChance(u, phase.chance, tacticEntry);
        if (!this.roll(ch)) return;
      }
      const phaseEffects = phase.effects || [];
      let chosen = phaseEffects;
      if (phase.pickOne && phaseEffects.length) {
        // 有 branch 标记的按分支整组抽取（如「暴走 + 攻击距离/战法距离-2」属于同一分支）
        if (phaseEffects.some(e => e.branch != null)) {
          const groups = new Map();
          for (const e of phaseEffects) {
            const k = e.branch == null ? 'solo:' + phaseEffects.indexOf(e) : 'b:' + e.branch;
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(e);
          }
          const keys = Array.from(groups.keys());
          chosen = groups.get(keys[Math.floor(this.rng() * keys.length)]);
        } else {
          chosen = [phaseEffects[Math.floor(this.rng() * phaseEffects.length)]];
        }
      }
      for (const eff of chosen) {
        if (this.over) return;
        if (eff.chance != null) {
          const ch = this.chanceWithMorale(u, eff.chance);
          if (!this.roll(ch)) continue;
        }
        if (phase.independent && phase.chance != null) {
          const ch = this.chanceWithMorale(u, phase.chance);
          if (!this.roll(ch)) continue;
        }
        this.executeEffect(u, tacticEntry, phase, eff, pCtx);
      }
    }
    executeEffect(u, tacticEntry, phase, eff, ctx) {
      const tactic = tacticEntry.tactic || tacticEntry;
      if (eff.treasureType && (!u.treasure || u.treasure.type !== eff.treasureType)) return;
      if (eff.excludeTreasureTypes && u.treasure && eff.excludeTreasureTypes.includes(u.treasure.type)) return;
      const spec = eff.target || phase.target || {};
      let targets;
      if (spec.side === 'phaseTarget') targets = (ctx.phaseTargets || []).slice();
      else targets = this.resolveTargets(u, spec, Object.assign({ defaultDistance: ctx.tacticDistance }, ctx));
      if (phase.excludeCasterSource && ctx.source) targets = targets.filter(t => t !== ctx.source);
      if (!targets.length) return;
      const sourceName = tactic ? tactic.name : '';
      const owner = ctx.tacticOwner || u;
      const harmfulTo = (t) => t.side !== u.side;
      const elephantBlock = (t) => harmfulTo(t) && tactic && tactic.kind === 'command' && t.specials.has('elephant');
      if (eff.extraTargetTreasureType && u.treasure && u.treasure.type === eff.extraTargetTreasureType) {
        const chance = eff.extraTargetChance == null ? 1 : eff.extraTargetChance;
        if (this.roll(this.chanceWithMorale(u, chance))) {
          const extraSpec = Object.assign({}, spec, { count: (toNum(spec.count, 2)) + toNum(eff.extraTargetCount, 1) });
          targets = this.resolveTargets(u, extraSpec, Object.assign({ defaultDistance: ctx.tacticDistance }, ctx));
          this.entry('trigger', `${this.unitName(u)}的宝物类型使${this.tacticName(tactic)}目标数增加`, { side: u.side, uid: u.uid });
        }
      }
      switch (eff.t) {
        case 'damage': {
          const isMain = tacticEntry.source === 'main' || tactic.main;
          let total = 0;
          const hits = eff.hits || 1;
          const origRate = (ctx.damageInfo && ctx.damageInfo.opts && ctx.damageInfo.opts.rate) || 1;
          const origType = (ctx.damageInfo && ctx.damageInfo.opts && ctx.damageInfo.opts.dmgType) || 'phys';
          const dmgType = eff.dmg === 'same' ? origType : (eff.dmg === 'phys' ? 'phys' : 'strat');
          for (let hit = 0; hit < hits; hit++) {
            if (this.over) break;
            let list = targets;
            if (spec.independent) list = this.resolveTargets(u, spec, Object.assign({ defaultDistance: ctx.tacticDistance }, ctx));
            for (const t of list) {
              if (!this.isAlive(t) || this.over) continue;
              if (elephantBlock(t)) { this.entry('damage', `${this.unitName(t)}【象兵】不受敌方指挥战法影响`, { side: t.side, uid: t.uid }); continue; }
              const baseRate = eff.rateFromOriginal ? origRate * toNum(eff.rateMultiplier, 1) : toNum(eff.rate, 1);
              const rate = Math.max(0, baseRate - (eff.decay ? eff.decay * hit : 0));
              const res = this.dealDamage(u, t, {
                kind: tactic.kind === 'chase' ? 'chase' : (tactic.kind === 'active' ? 'active' : (tactic.kind || 'active')),
                dmgType,
                rate, growth: eff.growth || 0, scale: eff.scale || (dmgType === 'phys' ? 'attack' : 'ruse'),
                tacticName: sourceName, tacticId: tactic.id, tacticOwnerUid: owner.uid, main: isMain,
                ignoreRestraint: !!eff.ignoreRestraint, ignoreEvade: !!eff.ignoreEvade,
                ignoreDefPct: eff.ignoreDefPct || 0, ignoreResPct: eff.ignoreResPct || 0,
                critRate: eff.critRate != null ? eff.critRate : null,
                element: eff.element || null, random: eff.random,
                noDealtAura: ctx.trigger === 'dealtDamage'
              });
              total += res.applied || 0;
            }
          }
          if (eff.leech || (phase.effects || []).some(x => x.t === 'heal' && x.mode === 'leech')) {
            const leech = (phase.effects || []).find(x => x.t === 'heal' && x.mode === 'leech');
            if (leech && total > 0) this.doHeal(u, u, (leech.rate || 0) * total, { sourceName, mode: 'leech', tacticId: tactic.id, tacticOwnerUid: owner.uid });
          }
          break;
        }
        case 'dot':
          for (const t of targets) {
            if (!this.isAlive(t)) continue;
            if (elephantBlock(t)) continue;
            this.addDot(t, eff, u, tactic, owner);
          }
          break;
        case 'dotNow': {
          for (const t of targets) {
            if (!this.isAlive(t)) continue;
            const d = (t.dots || []).find(x => x.type === ctx.dotType);
            if (!d) continue;
            this.entry('dot', `${this.unitName(owner)}的${sourceName}立即引发${this.unitName(t)}的${DOT_NAMES[d.type] || d.type}`, { side: t.side, uid: t.uid });
            this.resolveDot(d, t, { extra: true });
          }
          break;
        }
        case 'heal': {
          if (eff.mode === 'rest' || eff.mode === 'hot') {
            for (const t of targets) this.addHealEffect(t, eff, u, tactic, owner);
          } else if (eff.mode === 'leech') {
            // 「恢复相当于本次伤害 X% 的兵力」：伤害值 × 恢复率
            const amount = ctx.damageAmount || (ctx.damageInfo && ctx.damageInfo.amount) || u._lastDamage || 0;
            const rate = Math.max(0, this.effectRate(u, eff));
            const healOpts = { sourceName, mode: 'leech', tacticId: tactic.id, tacticOwnerUid: owner.uid, rate, amount };
            if (amount > 0) {
              for (const t of targets) this.doHeal(u, t, amount, healOpts);
            } else {
              for (const t of targets) this.doHeal(u, t, Math.max(0, rate), { sourceName, mode: 'instant', tacticId: tactic.id, tacticOwnerUid: owner.uid });
            }
          } else {
            const rate = this.effectRate(u, eff);
            for (const t of targets) this.doHeal(u, t, rate, { sourceName, mode: 'instant', ramp: eff.ramp, tacticId: tactic.id, tacticOwnerUid: owner.uid });
          }
          break;
        }
        case 'stat': {
          const value = this.effectValue(u, eff);
          for (const t of targets) {
            if (elephantBlock(t)) continue;
            this.addStatMod(t, {
              stat: eff.stat, mode: eff.mode, value, duration: eff.duration == null ? phase.duration : eff.duration,
              stacks: eff.stacks, sourceName, sourceKind: tactic.kind, conflict: eff.conflict,
              battleKey: tactic.id + ':' + eff.stat + ':' + (tacticEntry.source || '')
            }, { allowPctStack: !!eff.pctStack });
          }
          break;
        }
        case 'control':
          for (const t of targets) {
            if (elephantBlock(t)) continue;
            this.addControl(t, eff.control, eff.duration == null ? phase.duration : eff.duration, {
              sourceName, sourceKind: tactic.kind, sourceUid: u.uid
            });
          }
          break;
        case 'state':
          for (const t of targets) {
            this.addState(t, eff.state, eff.duration == null ? phase.duration : eff.duration, {
              stacks: eff.stacks, rate: eff.rate, sourceName, tacticId: tactic.id, tacticOwnerUid: owner.uid
            });
          }
          break;
        case 'mod': {
          const value = this.effectValue(u, eff);
          for (const t of targets) {
            if (elephantBlock(t)) continue;
            this.addMod(t, {
              side: eff.side, dtype: eff.dtype, value, duration: eff.duration == null ? phase.duration : eff.duration,
              sourceName, sourceKind: tactic.kind, condition: eff.condition,
              charges: eff.charges, stacks: eff.stacks, stackKey: tactic.id + ':' + eff.side + ':' + eff.dtype + ':' + (tacticEntry.source || ''),
              procChance: eff.procChance == null ? null : eff.procChance,
              mainTacticOnly: eff.mainTacticOnly, terrain: eff.terrain, vsSystem: eff.vsSystem,
              fromSystem: eff.fromSystem, fromSystems: eff.fromSystems, vsPos: eff.vsPos, vsMostTroops: eff.vsMostTroops,
              minRound: eff.minRound, maxRound: eff.maxRound, exceptFire: eff.exceptFire, perDistance: eff.perDistance,
              tacticId: tactic.id, ownerUid: owner.uid
            });
          }
          break;
        }
        case 'range':
          for (const t of targets) this.addRangeMod(t, { key: eff.key, value: eff.value, duration: eff.duration == null ? phase.duration : eff.duration, sourceName });
          break;
        case 'pierce':
          for (const t of targets) this.addPierce(t, { defPct: eff.defPct, resPct: eff.resPct, duration: eff.duration == null ? phase.duration : eff.duration, sourceName });
          break;
        case 'activation': {
          const dur = eff.duration == null ? phase.duration : eff.duration;
          const value = this.effectValue(u, eff);
          for (const t of targets) {
            const mod = {
              value, scope: eff.scope || 'all', duration: dur == null ? 99 : dur, sourceName,
              charges: eff.charges == null ? null : eff.charges,
              rounds: eff.rounds || null, dmg: eff.dmg || null, names: eff.names || null,
              tacticDmg: eff.tacticDmg || null
            };
            let existing = t.activationMods.find(m => m.sourceName === sourceName && m.scope === mod.scope && m.duration !== 0);
            if (existing && eff.stacks) {
              // 可叠加：同源同作用域按层累加
              const cap = toNum(eff.stacks, 99);
              existing.layers = Math.min(cap, (existing.layers || 1) + 1);
              existing.value = value * existing.layers;
              existing.duration = Math.max(existing.duration, mod.duration);
              existing.names = mod.names || existing.names;
            } else if (existing) {
              existing.duration = Math.max(existing.duration, mod.duration);
              existing.value = Math.max(existing.value, value);
              existing.charges = mod.charges;
              if (mod.tacticDmg) existing.tacticDmg = mod.tacticDmg;
            } else {
              if (eff.stacks) mod.layers = 1;
              t.activationMods.push(mod);
            }
            this.entry('buff', `${this.unitName(t)}的战法发动率${value >= 0 ? '提高' : '降低'}${pct(Math.abs(value))}（${sourceName}${existing && eff.stacks ? '，第' + existing.layers + '层' : ''}）`, { side: t.side, uid: t.uid });
          }
          break;
        }
        case 'noNormal':
          for (const t of targets) {
            this.addState(t, 'noNormalAttack', eff.duration == null ? phase.duration : eff.duration, { sourceName });
          }
          break;
        case 'morale': {
          const val = this.effectValue(u, eff);
          for (const t of targets) {
            const before = toNum(t.morale, 100);
            t.morale = Math.max(0, Math.min(200, before + val));
            this.entry('morale', `${this.unitName(t)}士气${val >= 0 ? '提高' : '降低'}${roundHalf(Math.abs(t.morale - before))}（当前${roundHalf(t.morale)}，${sourceName}）`, { side: t.side, uid: t.uid });
          }
          break;
        }
        case 'purge':
          for (const t of targets) this.purgeUnit(t, sourceName);
          break;
        case 'steal': {
          const stats = eff.stats || ['attack', 'def', 'ruse', 'speed'];
          const stat = stats[Math.floor(this.rng() * stats.length)];
          const value = this.effectValue(u, eff);
          const dur = eff.duration == null ? phase.duration : eff.duration;
          for (const t of targets) {
            this.addStatMod(t, {
              stat, mode: eff.mode || 'flat', value: -value, duration: dur, sourceName,
              sourceKind: tactic.kind, conflict: 'steal:' + stat
            });
            if (eff.toSelf !== false && this.isAlive(u)) {
              this.addStatMod(u, {
                stat, mode: eff.mode || 'flat', value, duration: dur, sourceName,
                sourceKind: tactic.kind, conflict: 'stealGain:' + stat
              });
            }
          }
          break;
        }
        default:
          break;
      }
    }
    effectValue(u, eff) {
      let v = toNum(eff.value, 0);
      if (eff.growth) v += eff.growth * ((u.stats[eff.scale || 'ruse'] || 0) - 80);
      return v;
    }
    effectRate(u, eff) {
      let v = toNum(eff.rate, 0);
      if (eff.growth) v += eff.growth * ((u.stats[eff.scale || 'ruse'] || 0) - 80);
      return Math.max(0, v);
    }

    /* ---------------- 伤害与恢复 ---------------- */
    collectMods(source, target, opts) {
      const items = []; let sum = 0; const consume = [];
      const isDot = opts.kind === 'dot';
      const modValue = (m) => {
        let v = m.value || 0;
        if (m.perDistance) v += m.perDistance * Math.max(0, this.distanceBetween(source, target) - 1);
        return v;
      };
      const check = (m) => {
        if (!modValue(m)) return false;
        if (m.charges != null && m.charges <= 0) return false;
        if (m.minRound && this.round < m.minRound) return false;
        if (m.maxRound && this.round > m.maxRound) return false;
        if (m.terrain && m.terrain !== this.terrain) return false;
        if (m.vsSystem && target.system !== m.vsSystem) return false;
        if (m.fromSystem && source.system !== m.fromSystem) return false;
        if (m.fromSystems && !m.fromSystems.includes(source.system)) return false;
        if (m.vsPos && (!m.vsPos.includes(target.posKey))) return false;
        if (m.vsMostTroops) {
          const enemies = this.livingEnemies(source.side);
          let best = null;
          for (const e of enemies) if (!best || e.troops > best.troops) best = e;
          if (best !== target) return false;
        }
        if (m.vsLeastTroops) {
          const enemies = this.livingEnemies(source.side);
          let lowest = null;
          for (const e of enemies) if (!lowest || e.troops < lowest.troops) lowest = e;
          if (lowest !== target) return false;
        }
        if (m.dmgType && opts.dmgType !== m.dmgType) return false;
        // 「敌方（此处指伤害来源）存在妖术等持续伤害效果时」才生效
        if (m.requireSelfDot && !(source.dots || []).some(d => d.type === m.requireSelfDot)) return false;
        if (m.condition === 'controlled' && !this.isControlled(target)) return false;
        if (m.condition === 'combo' && !this.hasState(source, 'combo')) return false;
        if (m.mainTacticOnly) {
          const main = source.tactics.find(t => t.source === 'main');
          if (!opts.tacticId || !main || main.tactic.id !== opts.tacticId) return false;
        }
        if (m.exceptFire && (opts.element === 'fire' || (isDot && opts.dotType === 'burn'))) return false;
        if (isDot) {
          if (m.dtype !== 'dot') return false;
        } else {
          if (m.dtype === 'all') { /* ok */ }
          else if (m.dtype === 'phys' || m.dtype === 'strat') { if (opts.dmgType !== m.dtype) return false; }
          else if (m.dtype === 'normal') { if (opts.kind !== 'normal' && opts.kind !== 'counter' && opts.kind !== 'split') return false; }
          else if (m.dtype === 'activeChase') { if (opts.kind !== 'active' && opts.kind !== 'chase') return false; }
          else if (m.dtype === 'active' || m.dtype === 'chase' || m.dtype === 'command' || m.dtype === 'passive') { if (opts.kind !== m.dtype) return false; }
          else if (m.dtype === 'dot') { return false; }
        }
        return true;
      };
      const add = (m, who) => {
        if (!check(m)) return;
        // 「有 X% 几率使本次伤害提高/降低」：每次结算独立判定
        if (m.procChance != null && !this.roll(m.procChance)) return;
        const mv = modValue(m);
        sum += mv;
        items.push({
          source: m.sourceName || who, value: mv, side: m.side, charges: m.charges,
          tacticId: m.tacticId == null ? null : m.tacticId, ownerUid: m.ownerUid || null
        });
        if (m.charges != null) consume.push(m);
      };
      for (const m of source.mods) if (m.side === 'dealt') add(m, '战法');
      for (const m of target.mods) if (m.side === 'taken') add(m, '战法');
      if (isDot) {
        for (const b of source.dotBoosts) {
          if (b.duration == null || b.duration !== 0) { sum += b.value; items.push({ source: b.sourceName || 'DOT加成', value: b.value, side: 'dealt' }); }
        }
      }
      if (source.straightShot && !isDot) {
        const dist = this.distanceBetween(source, target);
        const v = 0.10 - Math.max(0, dist - 1) * 0.02;
        sum += v; items.push({ source: '直射', value: v, side: 'dealt' });
      }
      const restraintPenalty = this.restraintPenalty(source, target, opts);
      if (restraintPenalty) {
        sum += restraintPenalty;
        items.push({ source: '兵种克制', value: restraintPenalty, side: 'dealt' });
      }
      return { sum, items, consume, restraintPenalty };
    }
    restraintPenalty(source, target, opts) {
      if (opts && opts.ignoreRestraint) return 0;
      if (source.troopDef && source.troopDef.immuneRestraint) return 0;
      const sysS = source.system;
      const baseWeak = DATA.systems[sysS] && DATA.systems[sysS].weak;
      const srcWeak = source.troopDef && source.troopDef.weakOverride;
      const targetOverride = target.troopDef && target.troopDef.restrainOverride;
      // 兵种自带的弱项覆盖基础克制环；目标的克制覆盖可额外命中源兵种
      let countered = target.system === (srcWeak || baseWeak);
      if (targetOverride && targetOverride === sysS) countered = true;
      return countered ? -0.3 : 0;
    }
    calcDamage(source, target, opts) {
      const dmgType = opts.dmgType === 'strat' ? 'strat' : 'phys';
      const isDot = opts.kind === 'dot';
      const baseAttr = dmgType === 'phys' ? source.stats.attack : source.stats.ruse;
      const level = source.level;
      const srcTroops = source.troops;
      let rate = toNum(opts.rate, 1);
      if (opts.growth) rate += opts.growth * (baseAttr - 80);
      rate = Math.max(0, rate);
      let defPct = opts.ignoreDefPct || 0, resPct = opts.ignoreResPct || 0;
      for (const p of source.pierces) {
        if (p.duration === 0) continue;
        if (p.defPct) defPct = Math.min(1, defPct + p.defPct);
        if (p.resPct) resPct = Math.min(1, resPct + p.resPct);
      }
      let resistance;
      if (dmgType === 'phys') {
        const def = Math.max(0, target.stats.def * (1 - defPct));
        resistance = def / (def + 200 + level * 4);
      } else {
        const ruse = Math.max(0, target.stats.ruse * (1 - resPct));
        resistance = ruse / (ruse + 200 + level * 4);
      }
      let ignoreRestraint = !!opts.ignoreRestraint;
      if (!isDot && source.ignoreRestraintOnce) { ignoreRestraint = true; source.ignoreRestraintOnce = false; this.entry('buff', `${this.unitName(source)}的首次伤害无视兵种相克`, { side: source.side, uid: source.uid }); }
      const mod = this.collectMods(source, target, Object.assign({}, opts, { dmgType, dotType: opts.dotType, ignoreRestraint }));
      this.consumeMods(mod.consume);
      const modMult = Math.max(0.1, 1 + mod.sum);
      const troopMult = troopMultiplier(srcTroops);
      const random = (opts.kind === 'normal' || opts.kind === 'counter' || opts.kind === 'split') ? 0.95 + this.rng() * 0.10 : 1;
      let crit = false;
      const critRate = opts.critRate != null ? Math.max(source.critRate, toNum(opts.critRate, 0)) : source.critRate;
      if (!isDot && critRate > 0) {
        crit = this.rng() < Math.min(0.5, critRate);
        if (crit) source.statsCount.crits++;
      }
      const critMult = crit ? (1.5 + source.critDamageBonus) : 1;
      const raw = baseAttr * rate * troopMult * modMult * (1 - resistance) * random * critMult;
      return {
        raw: Math.floor(raw), baseAttr, rate, troopMult, modMult, modSum: mod.sum, modItems: mod.items,
        resistance, restraint: 1 + (mod.restraintPenalty || 0), restraintPenalty: mod.restraintPenalty || 0,
        random, crit, critMult, defPct, resPct, dmgType, sourceLevel: level
      };
    }
    consumeMods(list) {
      for (const m of list) {
        if (m.charges == null) continue;
        m.charges -= 1;
        if (m.charges <= 0) m.duration = 0;
      }
    }
    dealDamage(source, target, opts) {
      if (!this.isAlive(target) || this.over) return { hit: false, applied: 0 };
      opts = opts || {};
      if (!opts.noBeforeDamaged) {
        this.fireBeforeDamaged(target, source, { damageOpts: opts });
        if (this.over || !this.isAlive(target)) return { hit: false, applied: 0 };
      }
      const calc = this.calcDamage(source, target, opts);
      let hit = true, evaded = false, absorbed = 0;
      const ignoreEvade = !!opts.ignoreEvade || this.hasState(source, 'ignoreEvade');
      if (!ignoreEvade) {
        const ev = this.getState(target, 'evade');
        if (ev && ev.stacks > 0) {
          ev.stacks -= 1;
          evaded = true; hit = false;
          if (ev.stacks <= 0) ev.duration = 0;
          this.entry('dodge', `${this.unitName(target)}处于规避状态，${this.unitName(source)}的伤害无效`, { side: target.side, uid: target.uid, sourceUid: source.uid });
        }
      }
      let damage = evaded ? 0 : calc.raw;
      if (!evaded && target.shields.length) {
        for (const sh of target.shields) {
          if (damage <= 0) break;
          const take = Math.min(sh.value, damage);
          sh.value -= take; damage -= take; absorbed += take;
          if (sh.value <= 0) sh.duration = 0;
        }
        target.shields = target.shields.filter(s => s.duration !== 0 && s.value > 0);
        if (absorbed > 0) this.entry('shield', `${this.unitName(target)}的护盾吸收${absorbed}兵力伤害`, { side: target.side, uid: target.uid });
      }
      const amount = evaded ? 0 : Math.floor(damage);
      const detail = {
        type: opts.kind || 'active', dmgType: calc.dmgType, rate: calc.rate,
        baseAttr: calc.baseAttr, troopMult: calc.troopMult, modMult: calc.modMult,
        modSum: calc.modSum, mods: calc.modItems, resistance: calc.resistance,
        restraint: calc.restraint, restraintPenalty: calc.restraintPenalty,
        random: calc.random, crit: calc.crit, critMult: calc.critMult,
        raw: calc.raw, absorbed, final: amount, evaded
      };
      if (!evaded) this.applyLoss(source, target, amount, opts, detail);
      else {
        this.entry('damage', `${this.unitName(target)}规避了${this.unitName(source)}的${opts.tacticName || KIND_NAMES[opts.kind] || '伤害'}（0）`, {
          side: target.side, uid: target.uid, sourceUid: source.uid, amount: 0, remaining: target.troops, detail, evaded: true
        });
      }
      // 分兵/藤甲等即使被规避也由调用方处理
      return { hit, evaded, applied: evaded ? 0 : amount, crit: calc.crit, detail };
    }
    creditDamageAttribution(source, opts, detail, loss) {
      if (!(loss > 0)) return;
      const owner = opts.tacticOwnerUid ? (this.byUid[opts.tacticOwnerUid] || source) : source;
      if (opts.tacticId != null) this.creditTactic(owner, opts.tacticId, 'damage', loss);
      const mods = detail && detail.mods;
      if (!mods || !mods.length) return;
      // “增伤”只统计战法为其他队友提供的增益与对敌易伤，拥有者自身造成的伤害不计入
      const positive = mods.filter(m => m.value > 0 && m.tacticId != null && m.ownerUid &&
        m.ownerUid !== source.uid);
      if (!positive.length) return;
      const positiveSum = positive.reduce((a, m) => a + m.value, 0);
      const mult = Math.max(0.1, 1 + detail.modSum);
      const baseMult = Math.max(0.1, 1 + detail.modSum - positiveSum);
      const extra = loss * (mult - baseMult) / mult;
      if (!(extra > 0)) return;
      for (const m of positive) {
        const modOwner = this.byUid[m.ownerUid];
        if (!modOwner) continue;
        this.creditTactic(modOwner, m.tacticId, 'boost', extra * m.value / positiveSum);
      }
    }
    applyLoss(source, target, amount, opts, detail) {
      if (amount > 0) {
        const loss = Math.min(target.troops, amount);
        target.troops -= loss;
        const wounded = Math.floor(loss * 0.95);
        target.wounded += wounded;
        target.statsCount.taken += loss;
        source.statsCount.dealt += loss;
        if (opts.kind === 'dot') source.statsCount.dotDamage += loss;
        this.creditDamageAttribution(source, opts, detail, loss);
        const critTxt = detail.crit ? '（暴击）' : '';
        const attrName = detail.dmgType === 'strat' ? '谋略' : '攻击';
        const restraintTxt = detail.restraintPenalty ? `，其中兵种克制${pct(detail.restraintPenalty)}` : '';
        const detailTxt = `${attrName}${Math.round(detail.baseAttr)}×伤害率${pct(detail.rate)}×兵力${detail.troopMult.toFixed(2)}×增减伤${detail.modMult.toFixed(2)}（Σ${signPct(detail.modSum)}${restraintTxt}）×抗性${pct(1 - detail.resistance)}×浮动${detail.random.toFixed(2)}${detail.crit ? '×暴击' + detail.critMult.toFixed(2) : ''}`;
        const tacticOwner = opts.tacticName && opts.tacticOwnerUid && opts.tacticOwnerUid !== source.uid
          ? this.byUid[opts.tacticOwnerUid] : null;
        const actor = tacticOwner || source;
        this.entry('damage', `${this.unitName(actor)}的${opts.tacticName ? '【' + opts.tacticName + '】' : KIND_NAMES[opts.kind] || '伤害'}使${this.unitName(target)}损失了${loss}兵力（${target.troops}）${critTxt}`, {
          side: target.side, uid: target.uid, sourceUid: source.uid, amount: loss, remaining: target.troops,
          detail, detailText: detailTxt, crit: detail.crit, damageType: detail.dmgType, kind: opts.kind
        });
        if (detail.crit) this.entry('crit', `${this.unitName(actor)}触发暴击，暴击倍率${detail.critMult.toFixed(2)}`, { side: source.side, uid: source.uid });
      } else if (!detail.evaded) {
        this.entry('damage', `${this.unitName(target)}受到0兵力伤害（${target.troops}）`, { side: target.side, uid: target.uid, sourceUid: source.uid, amount: 0, remaining: target.troops, detail });
      }
      if (target.specials.has('vineArmor') && (opts.element === 'fire' || (opts.kind === 'dot' && opts.dotType === 'burn'))) {
        this.addControl(target, 'berserk', 2, { sourceName: '藤甲兵', silent: false });
      }
      this.afterDamage(source, target, amount, opts, detail);
    }
    afterDamage(source, target, amount, opts, detail) {
      if (!this.isAlive(target)) { this.killUnit(target, source); }
      if (this.over) return;
      if (amount > 0 && !opts.noDealtAura) this.fireDealtDamage(source, target, { amount, opts, detail, dmgType: detail.dmgType });
      if (this.over) return;
      this.fireDamaged(target, source, { amount, opts, detail });
      if (this.over) return;
      // 马良「同心」：受到伤害的武将若处于同心状态，其余处于同心状态的友军为其分摊伤害。
      // 共享伤害走正常受击流程（fireDamaged），从而触发各自的「受击恢复 / 反击」等效果。
      if (!opts.fromShare && amount > 0 && this.hasState(target, 'together')) {
        this.applyTogetherShare(source, target, amount, detail, opts);
      }
      if (amount > 0 && opts.kind !== 'dot') this.triggerCondDots(target, 'damaged');
      if (!this.isAlive(target)) { this.killUnit(target, source); }
      if (this.over) return;
    }
    applyTogetherShare(source, target, amount, detail, opts) {
      if (this.over || amount <= 0) return;
      const allies = this.livingTeam(target.side).filter(a => a !== target && this.hasState(a, 'together'));
      if (!allies.length) return;
      const share = Math.max(1, Math.floor(amount * TOGETHER_SHARE_RATIO));
      for (const a of allies) {
        if (this.over) break;
        if (!this.isAlive(a)) continue;
        const d = Object.assign({}, detail, { raw: share, final: share, dmgType: detail.dmgType });
        this.applyLoss(source, a, share, Object.assign({}, opts, {
          kind: 'shared', fromShare: true, noDealtAura: true, noBeforeDamaged: true,
          tacticName: '同心', tacticId: null, tacticOwnerUid: null, dmgType: detail.dmgType
        }), d);
        this.entry('damage', `${this.unitName(a)}通过【同心】为${this.unitName(target)}分摊了${share}兵力伤害`, { side: a.side, uid: a.uid, sourceUid: source.uid, amount: share, remaining: a.troops, detail: d, togetherShare: true });
      }
    }
    killUnit(u, killer) {
      if (u.dead) return;
      u.dead = true;
      u.deathRound = this.round;
      u.troops = 0;
      u.wounded = Math.floor(u.wounded * 0.60);
      this.preparing = this.preparing.filter(p => p.unit !== u);
      if (killer && killer !== u) killer.statsCount.kills++;
      this.entry('death', `${this.unitName(u)}兵力归零，无法再战！${u.wounded ? '剩余伤兵' + u.wounded : ''}`, { side: u.side, uid: u.uid, dead: true });
      const team = this.teams[u.side];
      const key = team.rear;
      if (key && key.uid === u.uid) {
        this.finish(u.side === 'A' ? 'B' : 'A');
      } else if (team.heroes.every(x => x.dead)) {
        this.finish(u.side === 'A' ? 'B' : 'A');
      }
    }
    doHeal(source, target, rateOrAmount, opts) {
      opts = opts || {};
      if (!target || target.dead || target.troops <= 0) return 0;
      if (this.hasControl(target, 'noheal')) {
        this.entry('heal', `${this.unitName(target)}处于围困状态，无法恢复兵力`, { side: target.side, uid: target.uid });
        return 0;
      }
      if (target.wounded <= 0) {
        if (!opts.silent) this.entry('heal', `${this.unitName(target)}没有伤兵，恢复无效`, { side: target.side, uid: target.uid });
        return 0;
      }
      let boost = 0;
      for (const m of target.mods) if (m.side === 'healReceive' && (m.duration !== 0)) boost += m.value;
      let amount;
      if (opts.mode === 'leech') {
        amount = Math.floor((opts.rate != null ? opts.rate : 1) * (opts.amount != null ? opts.amount : rateOrAmount));
      } else {
        const rate = Math.max(0, rateOrAmount);
        amount = Math.floor(target.troops * 300 / (target.troops + 3500) * rate * (1 + boost));
      }
      amount = Math.max(0, Math.min(amount, target.wounded, target.maxTroops - target.troops));
      if (!amount) {
        if (!opts.silent) this.entry('heal', `${this.unitName(target)}恢复0兵力（无可用伤兵）`, { side: target.side, uid: target.uid });
        return 0;
      }
      target.troops += amount;
      target.wounded -= amount;
      if (source) source.statsCount.healed += amount;
      else target.statsCount.healed += amount;
      if (opts.tacticId != null) {
        const owner = opts.tacticOwnerUid ? (this.byUid[opts.tacticOwnerUid] || source || target) : (source || target);
        this.creditTactic(owner, opts.tacticId, 'heal', amount);
      }
      this.entry('heal', `${this.unitName(source && source !== target ? source : target)}使${this.unitName(target)}恢复${amount}兵力（${target.troops}）${opts.sourceName ? '【' + opts.sourceName + '】' : ''}`, {
        side: target.side, uid: target.uid, sourceUid: source ? source.uid : null, amount, remaining: target.troops
      });
      return amount;
    }

    /* ---------------- 回合结算 ---------------- */
    fireRoundEnd() {
      const list = this.triggers.filter(x => x.on === 'roundEnd' && this.isAlive(x.unit));
      for (const trig of list) this.tryTrigger(trig, {});
    }
    tickDotsFor(u) {
      if (!this.isAlive(u) || !u.dots.length) return;
      for (const d of u.dots.slice()) {
        if (this.over || !this.isAlive(u)) return;
        if (d.cond) continue;
        if (d.armedSeq >= this.actionSeq) continue;
        this.resolveDot(d, u);
      }
    }
    triggerCondDots(u, kind) {
      if (!this.isAlive(u) || !u.dots.length) return;
      for (const d of u.dots.slice()) {
        if (this.over || !this.isAlive(u)) return;
        if (d.cond !== kind) continue;
        this.resolveDot(d, u);
      }
    }
    resolveDot(d, u, opt) {
      opt = opt || {};
      if (d.duration <= 0 || d.left <= 0) return;
      const src = this.byUid[d.sourceUid] || d.sourceUnit;
      if (!src) return;
      if (opt.extra) {
        // 「立即额外引发一次」只多打一跳，不吃原本的跳数与次数上限
      } else {
        d.left -= 1;
        d.duration -= 1;
      }
      this.dealDamage(src, u, {
        kind: 'dot', dmgType: d.dmg, rate: d.rate, tacticName: d.sourceName || DOT_NAMES[d.type],
        isDot: true, dotType: d.type, element: d.element, ignoreEvade: !!d.ignoreEvade,
        tacticId: d.tacticId == null ? null : d.tacticId, tacticOwnerUid: d.tacticOwnerUid || null,
        noChase: true
      });
      this.entry('dot', `${this.unitName(u)}受到${DOT_NAMES[d.type] || d.type}伤害`, { side: u.side, uid: u.uid });
    }
    woundedDecay() {
      for (const u of this.units) {
        if (u.wounded > 0) u.wounded = Math.floor(u.wounded * 0.87);
      }
    }
    expireDurations() {
      for (const u of this.units) {
        const expire = (arr) => {
          for (const x of arr) if (x.duration != null && x.duration !== 99 && x.duration > 0) x.duration -= 1;
          return arr.filter(x => x.duration == null || x.duration === 99 || x.duration > 0);
        };
        // 持续伤害的时长在结算时消耗（持续 N 回合 = 结算 N 次），回合末只负责清掉用完的
        const expireDot = (arr) => arr.filter(d => d.duration > 0 && d.left > 0);
        u.mods = expire(u.mods);
        u.statMods = expire(u.statMods);
        u.controls = expire(u.controls);
        u.dots = expireDot(u.dots);
        u.states = expire(u.states);
        u.restHeals = expire(u.restHeals);
        u.hotHeals = expire(u.hotHeals);
        u.shields = expire(u.shields);
        u.pierces = expire(u.pierces);
        u.rangeMods = expire(u.rangeMods);
        u.dotBoosts = expire(u.dotBoosts);
        u.activationMods = expire(u.activationMods);
        this.recalcStats(u);
      }
    }
    roundSummary(r) {
      const parts = [];
      for (const u of this.units) {
        parts.push(`${u.hero.name}${u.dead ? '（阵亡）' : ''}：${u.troops}兵/${u.wounded}伤`);
      }
      this.entry('summary', `第${r}回合结束兵力：${parts.join('；')}`, { round: r });
    }

    /* ---------------- 结束与结果 ---------------- */
    finish(winner) {
      if (this.over) return;
      this.over = true;
      this.winner = winner;
      this.startBlock('end', '战斗结束');
      if (winner === 'draw') {
        this.entry('end', `${this.maxRounds}回合结束，双方大营均存活，本场战斗平局。`, {});
      } else {
        const lose = winner === 'A' ? 'B' : 'A';
        this.entry('end', `${this.teams[winner].name}获胜！${this.teams[lose].name}大营无法再战。`, { winner });
        for (const u of this.teams[lose].heroes) {
          if (u.dead) {
            this.entry('end', `${this.unitName(u)}战斗后兵力为0，产生伤兵${u.wounded}`, { side: u.side, uid: u.uid });
          } else {
            const keep = u.troops + Math.floor(u.wounded * 0.87);
            this.entry('end', `${this.unitName(u)}因大营无法再战，溃逃${u.troops}兵力（战报保留${keep}，现存伤兵${u.wounded}）`, { side: u.side, uid: u.uid });
          }
        }
        for (const u of this.teams[winner].heroes) {
          this.entry('end', `${this.unitName(u)}战斗后兵力为${u.troops}，伤兵${u.wounded}`, { side: u.side, uid: u.uid });
        }
      }
      this.entry('end', '战斗结束', {});
    }
    result() {
      const mk = (u) => ({
        uid: u.uid, side: u.side, name: u.hero.name, uniqueName: u.hero.uniqueName,
        posName: u.posName, posIndex: u.posIndex, level: u.level,
        system: u.system, systemName: systemName(u.system),
        troopName: u.troopName, troopDef: u.troopDef ? u.troopDef.name : null,
        traitNames: u.traitNames, treasureName: u.treasure ? u.treasure.name : null, treasure: u.treasureInfo || null,
        tactics: u.tactics.map(t => ({ id: t.tactic.id, name: t.tactic.name, kind: t.tactic.kind, source: t.source, quality: t.tactic.quality,
          level: t.lvl != null ? t.lvl : TACTIC_LV_MAX,
          probability: t.tactic.probability ? Number(t.tactic.probability.max.toFixed(4)) : null })),
        initialTroops: u.initialTroops, troops: u.troops, wounded: u.wounded, dead: u.dead,
        lost: u.initialTroops - u.troops, stats: u.statsCount, tacticStats: u.tacticStats,
        statsFinal: { attack: u.stats.attack, def: u.stats.def, ruse: u.stats.ruse, speed: u.stats.speed },
        retreatKeep: u.side === (this.winner === 'A' ? 'B' : this.winner === 'B' ? 'A' : null) && !u.dead ? u.troops + Math.floor(u.wounded * 0.87) : null
      });
      const teams = {};
      for (const side of ['A', 'B']) {
        const t = this.teams[side];
        teams[side] = {
          name: t.name, side, morale: t.morale,
          faction: t.faction, factionPct: t.factionPct,
          system: t.system, systemName: t.system ? systemName(t.system) : null, systemPct: t.systemPct,
          facilities: t.facilities.slice(), initialTroops: t.initialTroops,
          troops: t.heroes.reduce((a, u) => a + u.troops, 0),
          wounded: t.heroes.reduce((a, u) => a + u.wounded, 0),
          heroes: t.heroes.map(mk)
        };
      }
      return {
        winner: this.winner, winnerName: this.winner === 'draw' ? '平局' : (this.teams[this.winner] ? this.teams[this.winner].name : ''),
        rounds: this.round, seed: this.seed, terrain: this.terrain,
        log: this.log,
        teams,
        units: this.units.map(mk)
      };
    }
  }

  function kindName(k) { return KIND_NAMES[k] || k || ''; }
  function dtypeName(d) {
    return ({ all: '全部', phys: '攻击', strat: '策略', normal: '普通攻击', active: '主动战法', chase: '追击战法', command: '指挥战法', passive: '被动战法', dot: '持续伤害' })[d] || d;
  }
  function systemOf(u) { return u.system; }

  /* 系数校正会就地改 DATA 里的战法数值，改完必须丢掉按等级缓存的克隆体，否则低等级战法还是老数值 */
  function invalidateTacticLevels() {
    for (const t of (DATA.tactics || [])) if (t._byLevel) delete t._byLevel;
  }

  STZB.Battle = Battle;
  STZB.invalidateTacticLevels = invalidateTacticLevels;
  STZB.engine = { troopMultiplier, roundHalf, mulberry32, findHero, findTactic, findTreasure, findTroop, findTrait, systemName, POS_NAMES, POS_KEYS, STAT_NAMES, tacticAtLevel, TACTIC_LV_MAX, fourthAppliedAffixes: Object.keys(FOURTH_APPLIED) };
})(typeof window !== 'undefined' ? window : globalThis);
