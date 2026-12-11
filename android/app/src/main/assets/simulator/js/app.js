/* ==========================================================================
   战斗模拟器 · 交互层
   纯前端，无依赖；数据来自 js/data.js，战斗由 js/engine.js 计算。
   ========================================================================== */
(function () {
  'use strict';

  const DATA = window.STZB_DATA;
  const BattleCtor = window.STZB && window.STZB.Battle;
  const mulberry32 = window.STZB && window.STZB.engine && window.STZB.engine.mulberry32;
  // OCR 通道（见 js/ocr.js）：优先同源后端代理，失败回退本机 8123 直连
  const OCR = window.STZB_OCR || {
    recognize: async () => { throw new Error('OCR 通道模块未加载（js/ocr.js）'); },
    health: async () => ({ available: false, channel: '' }),
    label: () => '未连接'
  };
  if (!DATA || !BattleCtor || !mulberry32) {
    document.body.innerHTML = '<div style="padding:60px;text-align:center;font-family:sans-serif;color:#315a47;background:#f4fcf8">数据或引擎加载失败，请确认 js/data.js 与 js/engine.js 存在。</div>';
    return;
  }

  /* ------------------------------------------------------------------ *
   * 常量与数据索引
   * ------------------------------------------------------------------ */
  const KMODE = new URLSearchParams(location.search).get('kmode') === '1';
  const KMODE_ENTRY_NAMES = new Set((DATA.treasureFourthPool || []).map(a => a.name));
  const POS_KEYS = ['front', 'mid', 'rear'];
  const POS_NAMES = { front: '前锋', mid: '中军', rear: '大营' };
  const POS_ORDER = [2, 1, 0];
  const STAT_KEYS = ['attack', 'def', 'ruse', 'speed', 'siege'];
  const STAT_NAMES = { attack: '攻击', def: '防御', ruse: '谋略', speed: '速度', siege: '攻城' };
  const STAT_GROW = { attack: 'attGrow', def: 'defGrow', ruse: 'ruseGrow', speed: 'speedGrow', siege: 'siegeGrow' };
  const KIND_NAMES = { active: '主动', command: '指挥', passive: '被动', chase: '追击' };
  const DTYPE_NAMES = {
    all: '全部伤害', phys: '攻击伤害', strat: '策略伤害', normal: '普通攻击伤害',
    active: '主动战法伤害', chase: '追击战法伤害', command: '指挥战法伤害',
    passive: '被动战法伤害', dot: '持续伤害', activeChase: '主动与追击战法伤害'
  };
  const CONTROL_NAMES = { chaos: '混乱', fear: '怯战', hesitate: '犹豫', berserk: '暴走', taunt: '挑衅', noheal: '围困', silence: '沉默' };
  const STATE_NAMES = {
    insight: '洞察', evade: '规避', combo: '连击', first: '先手', counter: '反击',
    split: '分兵', guard: '援护', immuneFear: '免疫怯战', ignoreEvade: '无视规避',
    noNormalAttack: '无法普通攻击', noActive: '无法发动主动战法', untargetable: '无法被选为目标', cleanse: '净化'
  };
  const DOT_NAMES = { panic: '恐慌', burn: '燃烧', poison: '妖术', shake: '动摇' };
  const ON_NAMES = {
    activate: '发动时', prep: '准备回合', roundStart: '回合开始', attemptTactic: '尝试发动战法',
    dealtDamage: '造成伤害后', actionStart: '行动开始', damaged: '受到伤害后', hpThreshold: '兵力阈值',
    enemyDamaged: '敌军受伤后', roundEnd: '回合结束', afterNormal: '普通攻击后', beforeDamaged: '受到伤害前'
  };
  const TAG_LABELS = {
    team: '阵容', unit: '武将', morale: '士气', troop: '兵种', trait: '特性', tactic: '战法',
    order: '顺序', facility: '设施', buff: '状态', faction: '阵营', systemBonus: '兵种',
    speed: '速度', treasure: '宝物', passive: '被动', command: '指挥', attack: '攻击',
    normal: '普攻', active: '主动', split: '分兵', damage: '伤害', dodge: '规避', heal: '恢复',
    trigger: '触发', control: '控制', death: '阵亡', action: '行动', summary: '小结',
    end: '结算', system: '系统', final: '终值', crit: '暴击', chase: '追击', dot: '持续', counter: '反击'
  };
  const QUALITY_HERO_NAME = { '4-SR': '五星', '3-R': '四星', '2-UC': '三星' };
  const QUALITY_HERO_STARS = { '4-SR': 5, '3-R': 4, '2-UC': 3 };
  const QUALITY_TACTIC_RANK = { S: 5, A: 4, B: 3, C: 2, D: 1 };
  const QUALITY_HERO_RANK = { '4-SR': 3, '3-R': 2, '2-UC': 1 };
  const QUALITY_TREASURE_RANK = { '稀世': 3, '精品': 2, '罕俦': 1 };
  const COUNTRY_ORDER = ['魏', '蜀', '吴', '群', '晋', '汉'];
  const SYSTEM_ORDER = ['步', '骑', '弓', '器'];
  const TACTIC_KIND_ORDER = ['active', 'command', 'passive', 'chase'];
  const TREASURE_QUALITY_ORDER = ['稀世', '精品', '罕俦'];
  const TREASURE_MAX_LEVEL = 10;
  const TREASURE_UPGRADE_SLOTS = [6, 7, 8, 9, 10];
  const MAX_RUNS = 100000;
  const MAX_WORKERS = 12;
  const BATCH_CHUNK = 200;

  /* ------------------------------------------------------------------ *
   * 自定义数据与数据库
   * ------------------------------------------------------------------ */
  const CUSTOM_KEY = 'stzb_custom_data_v1';
  const DB_ACTIVE_KEY = 'stzb_active_db_v1';
  const HISTORY_BASE = 'stzb_history_v1';
  const LINEUP_BASE = 'stzb_battle_sim_lineup_v1';

  const dbState = { key: 'personal', label: '个人数据库', shared: false, canEditShared: false };
  try {
    const savedDb = JSON.parse(localStorage.getItem(DB_ACTIVE_KEY) || '{}');
    if (savedDb && savedDb.key) Object.assign(dbState, savedDb);
  } catch (err) { /* 忽略损坏的本地配置 */ }
  function historyKey() { return HISTORY_BASE + ':' + (dbState.key || 'personal'); }
  function lineupKey() { return LINEUP_BASE + ':' + (dbState.key || 'personal'); }

  function defaultTroopsForSystem(sys) {
    const list = (DATA.advancedTroops || []).filter(t => t.system === sys).map(t => t.name);
    return list.length ? list.slice(0, 4) : [sys + '兵'];
  }
  function sanitizeTargetSpec(t) {
    const sides = ['enemy', 'ally', 'self', 'any', 'attackTarget', 'damagedAlly', 'sourceEnemy'];
    const out = {
      side: t && sides.includes(t.side) ? t.side : 'enemy',
      mode: t && ['single', 'group', 'all'].includes(t.mode) ? t.mode : 'single'
    };
    if (t && t.count != null) out.count = Math.max(1, Math.min(5, Math.round(Number(t.count) || 1)));
    if (t && t.pick) out.pick = String(t.pick);
    if (t && t.excludeSelf) out.excludeSelf = true;
    return out;
  }
  function sanitizeCustomPhases(phases) {
    if (!Array.isArray(phases)) return [];
    return phases.slice(0, 12).map(p => {
      const baseTarget = sanitizeTargetSpec(p && p.target);
      const effects = (Array.isArray(p && p.effects) ? p.effects : []).slice(0, 12).map(eff => {
        const e = Object.assign({}, eff);
        e.target = eff && eff.target ? sanitizeTargetSpec(eff.target) : baseTarget;
        return e;
      }).filter(e => e && e.t);
      const out = { on: p && ON_NAMES[p.on] ? p.on : 'activate', target: baseTarget, effects };
      if (p && p.chance != null) out.chance = Math.max(0, Math.min(1, Number(p.chance) || 0));
      if (p && p.independent) out.independent = true;
      if (p && p.duration != null) out.duration = Math.max(0, Math.min(8, Number(p.duration) || 1));
      if (p && p.raw) out.raw = String(p.raw);
      if (p && p.every) out.every = Number(p.every) || 1;
      return out;
    }).filter(p => p.effects.length);
  }
  function sanitizeCustomTactic(t, id) {
    const prob = Number(t && t.probability);
    const chance = Math.max(0, Math.min(1, Number.isFinite(prob) ? prob : 0.35));
    return {
      id,
      name: String((t && t.name) || '自定义战法').slice(0, 20),
      kind: t && KIND_NAMES[t.kind] ? t.kind : 'active',
      quality: t && QUALITY_TACTIC_RANK[t.quality] ? t.quality : 'A',
      probability: t && t.probability != null && t.kind !== 'command' && t.kind !== 'passive'
        ? { min: chance, max: chance, raw: Math.round(chance * 1000) / 10 + '%' } : null,
      rawProbability: t && t.probability != null ? Math.round(chance * 1000) / 10 + '%' : '--',
      targetType: String((t && t.targetType) || '自定义目标'),
      distance: clampInt(t && t.distance, 1, 5, 3),
      soldierType: String((t && t.soldierType) || ''),
      effectTags: String((t && t.effectTags) || '自定义效果'),
      rawDesc: String((t && t.rawDesc) || '玩家自定义战法'),
      appendDesc: '',
      prepare: clampInt(t && t.prepare, 0, 2, 0),
      phases: sanitizeCustomPhases(t && t.phases),
      parseQuality: 'custom',
      unresolved: false,
      csv: null,
      isCustom: true
    };
  }
  function sanitizeCustomHero(h, id) {
    const sys = h && SYSTEM_ORDER.includes(h.system) ? h.system : '步';
    const quality = h && QUALITY_HERO_RANK[h.quality] ? h.quality : '4-SR';
    const name = String((h && h.name) || '').slice(0, 12);
    const tactic = DATA.tactics.find(t => t.id === Number(h && h.tacticId)) || null;
    const n = (v, d) => Number.isFinite(Number(v)) ? Number(v) : d;
    const g = (v, d) => Math.max(0, Math.min(6, n(v, d)));
    return {
      id, name,
      uniqueName: name + '·' + (h && COUNTRY_ORDER.includes(h.country) ? h.country : '群') + '·' + sys,
      country: h && COUNTRY_ORDER.includes(h.country) ? h.country : '群',
      sex: h && h.sex === '女' ? '女' : '男',
      quality,
      cost: Math.max(0.5, Math.min(10, n(h && h.cost, 3))),
      system: sys,
      distance: clampInt(h && h.distance, 1, 6, 3),
      attack: clampInt(h && h.attack, 1, 999, 80),
      def: clampInt(h && h.def, 1, 999, 80),
      ruse: clampInt(h && h.ruse, 1, 999, 80),
      speed: clampInt(h && h.speed, 1, 999, 80),
      siege: clampInt(h && h.siege, 1, 999, 20),
      attGrow: g(h && h.attGrow, 1), defGrow: g(h && h.defGrow, 1), ruseGrow: g(h && h.ruseGrow, 1),
      speedGrow: g(h && h.speedGrow, 1), siegeGrow: g(h && h.siegeGrow, 1),
      tacticId: tactic ? tactic.id : null,
      tacticName: tactic ? tactic.name : '无',
      tacticDesc: tactic ? (tactic.rawDesc || '') : '',
      learnTacticId: null, learnTacticName: '',
      availTroops: defaultTroopsForSystem(sys),
      groupName: '自定义', groupId: '',
      desc: '玩家自定义武将，不修改任何现有武将数据。',
      isCustom: true
    };
  }
  function nextCustomId(list, base) {
    const negatives = list.map(x => Number(x.id)).filter(id => id < 0);
    return (negatives.length ? Math.min.apply(null, negatives) : base) - 1;
  }
  function loadCustomData() {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(CUSTOM_KEY) || 'null'); } catch (err) { raw = null; }
    if (!raw || typeof raw !== 'object') return;
    const coreNames = new Set(DATA.tactics.map(t => t.name));
    const seenTacticIds = new Set(DATA.tactics.map(t => t.id));
    for (const t of Array.isArray(raw.tactics) ? raw.tactics : []) {
      if (!t || !t.name || coreNames.has(t.name)) continue;
      let id = Number(t.id);
      if (!(id < 0) || seenTacticIds.has(id)) id = nextCustomId(DATA.tactics, -2000);
      const clean = sanitizeCustomTactic(t, id);
      DATA.tactics.push(clean);
      seenTacticIds.add(id);
      coreNames.add(clean.name);
    }
    const coreHeroNames = new Set(DATA.heroes.map(h => h.name));
    const seenHeroIds = new Set(DATA.heroes.map(h => h.id));
    for (const h of Array.isArray(raw.heroes) ? raw.heroes : []) {
      if (!h || !h.name || coreHeroNames.has(h.name)) continue;
      let id = Number(h.id);
      if (!(id < 0) || seenHeroIds.has(id)) id = nextCustomId(DATA.heroes, -1000);
      const clean = sanitizeCustomHero(h, id);
      DATA.heroes.push(clean);
      seenHeroIds.add(id);
      coreHeroNames.add(clean.name);
    }
  }
  loadCustomData();

  function saveCustomData() {
    try {
      localStorage.setItem(CUSTOM_KEY, JSON.stringify({
        heroes: DATA.heroes.filter(h => h.isCustom).map(h => {
          const out = Object.assign({}, h);
          delete out.uniqueName;
          return out;
        }),
        tactics: DATA.tactics.filter(t => t.isCustom),
        savedAt: Date.now()
      }));
    } catch (err) { console.warn('保存自定义数据失败', err); }
  }

  const heroById = new Map(DATA.heroes.map(h => [h.id, h]));
  const heroByUniqueName = new Map(DATA.heroes.map(h => [h.uniqueName, h]));
  const tacticById = new Map(DATA.tactics.map(t => [t.id, t]));
  const mainTacticIds = new Set(DATA.heroes.map(h => h.tacticId).filter(Boolean));
  const treasureById = new Map(DATA.treasures.map(t => [t.id, t]));
  const treasureFourthPool = DATA.treasureFourthPool || DATA.treasureAffixes || [];
  const treasureAffixById = new Map(treasureFourthPool.map(a => [a.id, a]));
  const treasureTierColumns = (DATA.treasureAffixTiers && DATA.treasureAffixTiers.columns) || [];
  const treasureTierBands = (DATA.treasureAffixTiers && DATA.treasureAffixTiers.colorBands) || [];
  const treasureTierByName = new Map();
  for (const group of (DATA.treasureAffixTiers && DATA.treasureAffixTiers.groups) || []) {
    for (const row of group.rows || []) {
      treasureTierByName.set(row.name, { group: group.label, values: row.values || [], desc: row.desc || '', suffix: row.suffix || '' });
    }
  }
  const treasureAffixByLegacyId = new Map();
  for (const a of treasureFourthPool) {
    for (const legacyId of a.legacyIds || []) {
      if (!treasureAffixByLegacyId.has(Number(legacyId))) treasureAffixByLegacyId.set(Number(legacyId), a);
    }
  }
  const troopByName = new Map(DATA.advancedTroops.map(t => [t.name, t]));
  const traitByName = new Map(DATA.generalTraits.map(t => [t.name, t]));

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }
  function clampInt(v, min, max, dflt) {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n)) return dflt;
    return Math.max(min, Math.min(max, n));
  }
  function roundHalf(x) { return Math.floor(x + 0.5); }
  function fmt(n) { return Math.round(Number(n) || 0).toLocaleString('zh-CN'); }
  function pct(v, digits) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    return (Number(v) * 100).toFixed(digits == null ? 1 : digits) + '%';
  }
  function pctSigned(v, digits) {
    if (v == null || !Number.isFinite(Number(v))) return '—';
    const n = Number(v) * 100;
    return (n >= 0 ? '+' : '') + n.toFixed(digits == null ? 1 : digits) + '%';
  }
  function durationText(d) {
    if (d == null) return '';
    if (d >= 99) return '持续至战斗结束';
    return '持续' + d + '回合';
  }
  function heroQualityClass(q) { return q === '4-SR' ? 'q-sr' : q === '3-R' ? 'q-r' : 'q-uc'; }
  function heroQualityStars(q) { return '★'.repeat(QUALITY_HERO_STARS[q] || 0); }
  function heroQualityBadge(q) {
    return `<i class="q-stars ${heroQualityClass(q)}" title="${esc(heroQualityLabel(q))}" aria-label="${esc(heroQualityLabel(q))}">${heroQualityStars(q)}</i>`;
  }
  function heroQualityLabel(q) { return QUALITY_HERO_NAME[q] || q || '—'; }
  function tacticQualityClass(q) { return 'q-' + (q || 'D'); }
  function treasureQualityClass(q) { return q === '稀世' ? 'q-rare' : q === '精品' ? 'q-fine' : 'q-good'; }
  function systemName(sys) { return (DATA.systems[sys] && DATA.systems[sys].name) || sys || '—'; }
  function kindLabel(kind) { return KIND_NAMES[kind] || kind || '—'; }
  function statGrow(hero, key) { return Number(hero[STAT_GROW[key]]) || 0; }
  function statAt(hero, key, level) { return roundHalf((Number(hero[key]) || 0) + statGrow(hero, key) * (level - 1)); }
  const POINT_STATS = ['attack', 'def', 'ruse', 'speed'];
  /* 自由属性：10/20/30/40/50 级各 10 点（女性 15 点），每红度 10 点 */
  function unitPointPool(unit, hero) {
    if (!unit || !hero) return 0;
    const red = clampInt(unit.redStar, 0, 5, 5);
    /* 同盟战报导入的队伍只能拿到红度带来的自由属性 */
    if (unit.fromReport) return red * 10;
    const milestones = Math.min(5, Math.floor((Number(unit.level) || 1) / 10));
    const perMilestone = hero.sex === '女' ? 15 : 10;
    return milestones * perMilestone + red * 10;
  }
  function unitAllocTotal(unit) {
    if (!unit || !unit.alloc) return 0;
    return POINT_STATS.reduce((a, k) => a + (Number(unit.alloc[k]) || 0), 0);
  }
  function unitStatText(unit, hero, key) {
    return statAt(hero, key, unit.level) + (Number(unit.alloc && unit.alloc[key]) || 0);
  }
  function tacticProbText(t) {
    if (!t || !t.probability) return '—';
    const a = t.probability.min, b = t.probability.max;
    if (a == null && b == null) return '—';
    if (a != null && b != null && a !== b) return pct(a) + ' ~ ' + pct(b);
    return pct(b == null ? a : b);
  }
  function traitOptionsFor(sys) { return DATA.generalTraits.filter(t => t.system === sys); }
  function treasureAffixCount(tr) {
    if (!tr) return 0;
    return (tr.affixEffects || []).length || (tr.skillNames || []).length;
  }
  function defaultTreasureUpgrades(affixCount) {
    const dir = affixCount === 1 ? 'first' : 'second';
    return Array.from({ length: 5 }, () => dir);
  }
  function normalizeTreasureUpgrades(raw, affixCount) {
    if (affixCount === 1) return Array.from({ length: 5 }, () => 'first');
    const out = defaultTreasureUpgrades(affixCount);
    if (Array.isArray(raw)) {
      for (let i = 0; i < 5; i++) if (raw[i] === 'first' || raw[i] === 'second') out[i] = raw[i];
    }
    return out;
  }
  function treasureLevelLabel(level) { return '强化+' + clampInt(level, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL); }
  function treasureFourthAffix(value) {
    if (value == null || value === '') return null;
    const id = Number(value);
    return treasureAffixById.get(id) || treasureAffixByLegacyId.get(id) || null;
  }
  function treasureTierIndex(label) { return treasureTierColumns.indexOf(label); }
  function treasureTierShort(label) { return String(label || '').replace(/[（(].*?[)）]/g, ''); }
  function treasureTierBand(label) {
    const short = treasureTierShort(label);
    return treasureTierBands.find(band => (band.columns || []).includes(short)) || null;
  }
  function treasureTierClass(label) {
    const band = treasureTierBand(label);
    const key = band ? band.key : '';
    if (key === 'blueMax') return 'tier-blue-max';
    if (key === 'pink') return 'tier-pink';
    if (key === 'red') return 'tier-red';
    if (key === 'blue') return 'tier-blue';
    return 'tier-none';
  }
  function treasureDefaultFourthTier(a) {
    if (!a || !Array.isArray(a.values)) return null;
    for (let i = a.values.length - 1; i >= 0; i--) {
      if (a.values[i] != null) return treasureTierColumns[i] || null;
    }
    return null;
  }
  function normalizeFourthTier(a, tier) {
    if (!a) return null;
    const idx = treasureTierIndex(tier);
    if (idx >= 0 && a.values && a.values[idx] != null) return tier;
    return treasureDefaultFourthTier(a);
  }
  function treasureFourthTierValue(a, tier) {
    if (!a || !Array.isArray(a.values)) return null;
    const idx = treasureTierIndex(tier);
    return idx >= 0 && a.values[idx] != null ? a.values[idx] : null;
  }
  function treasureFourthValueText(a, tier) {
    const value = treasureFourthTierValue(a, tier);
    return value == null ? '' : value + (a.suffix || '');
  }
  function treasureTierOf(name) { return treasureTierByName.get(name) || null; }
  function treasureTierRangeText(tier) {
    if (!tier) return '';
    const nums = (tier.values || []).filter(v => v != null);
    const suffix = tier.suffix || '';
    return nums.length ? `${nums[0]}${suffix}→${nums[nums.length - 1]}${suffix}` : '';
  }
  function findHeroByName(name) { return DATA.heroes.find(h => h.name === name) || null; }
  function findTacticByName(name) { return DATA.tactics.find(t => t.name === name) || null; }
  function debounce(fn, wait) {
    let timer = null;
    return function () {
      const args = arguments, ctx = this;
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(ctx, args), wait);
    };
  }
  function toast(text, tone) {
    const root = $('#toastRoot');
    if (!root) return;
    const node = document.createElement('div');
    node.className = 'toast' + (tone ? ' ' + tone : '');
    node.textContent = text;
    root.appendChild(node);
    setTimeout(() => { node.style.opacity = '0'; node.style.transition = 'opacity .25s'; }, 2100);
    setTimeout(() => node.remove(), 2450);
  }

  /* ------------------------------------------------------------------ *
   * 状态与持久化
   * ------------------------------------------------------------------ */
  // 每个数据库独立保存阵容，默认沿用旧键以兼容已有本地数据
  let state = freshState();
  let result = null;
  let currentBattle = null;
  let lastConfig = null;
  let batchResult = null;
  let battleRunning = false;
  let codexRendered = false;
  let collapsedBlocks = new Set();
  let reportTab = 'log';
  let logFilters = { round: 'all', type: 'all', side: 'all', q: '', calc: true, collapse: false };
  let codex = {
    tab: 'heroes', q: '', limit: 120,
    filters: { country: 'all', system: 'all', quality: 'all', kind: 'all', type: 'all', gear: 'all', entryQuality: 'all' }
  };
  let historyCache = [];
  let historyFilters = { q: '', winner: 'all', from: '', to: '' };
  let customTab = 'heroes';
  let customEditing = { hero: null, tactic: null };
  let customDraft = null;

  function emptyTeam(name) {
    return {
      name: name,
      morale: 100,
      facilities: DATA.facilities.map(f => f.id),
      heroes: [null, null, null]
    };
  }
  function freshState() {
    return {
      teams: { A: emptyTeam('攻方'), B: emptyTeam('守方') },
      settings: { seed: 12345, maxRounds: 8, terrain: 'field', runs: 1 }
    };
  }
  function makeUnit(hero, posIndex) {
    const preferred = (hero.availTroops && hero.availTroops[0]) ||
      (DATA.advancedTroops.find(t => t.system === hero.system) || {}).name || '';
    const troopDef = troopByName.get(preferred);
    const sys = troopDef ? troopDef.system : hero.system;
    const traits = traitOptionsFor(sys).slice(0, 2).map(t => t.name);
    while (traits.length < 2) traits.push('');
    return {
      heroId: hero.id,
      level: 40,
      troops: 10000,
      position: POS_KEYS[posIndex],
      troopType: preferred,
      traits: traits,
      tacticIds: [null, null],
      treasureId: null,
      treasureLevel: TREASURE_MAX_LEVEL,
      treasureUpgrades: defaultTreasureUpgrades(0),
      treasureFourth: null,
      treasureFourthTier: null,
      redStar: 5,
      alloc: {}
    };
  }
  function sampleUnit(heroName, level, troops, troopType, traits, tacticNames, treasureId) {
    const hero = findHeroByName(heroName);
    if (!hero) return null;
    const ids = tacticNames.map(n => {
      const t = findTacticByName(n);
      return t ? t.id : null;
    });
    while (ids.length < 2) ids.push(null);
    const tr = treasureById.get(Number(treasureId));
    return {
      heroId: hero.id,
      level: level,
      troops: troops,
      position: '',
      troopType: troopType,
      traits: traits.slice(0, 2),
      tacticIds: ids.slice(0, 2),
      treasureId: tr ? tr.id : null,
      treasureLevel: TREASURE_MAX_LEVEL,
      treasureUpgrades: defaultTreasureUpgrades(treasureAffixCount(tr)),
      treasureFourth: null,
      treasureFourthTier: null,
      redStar: 5,
      alloc: {}
    };
  }
  function sampleState() {
    const s = freshState();
    s.teams.A.name = '攻方';
    s.teams.B.name = '守方';
    s.teams.A.morale = 111;
    s.teams.B.morale = 113;
    const place = (side, pos, unit) => {
      if (!unit) return;
      unit.position = POS_KEYS[pos];
      s.teams[side].heroes[pos] = unit;
    };
    place('A', 2, sampleUnit('曹彰', 43, 7772, '轻骑兵', ['疾行', '扰后'], ['击势', '五兵之烈'], 1003));
    place('A', 1, sampleUnit('张春华', 42, 7054, '长弓兵', ['地利', '直射'], ['计险远近', '始计'], 1052));
    place('A', 0, sampleUnit('典韦', 42, 6714, '重步兵', ['利刃', '守备'], ['形兵之极', '空城'], null));
    place('B', 2, sampleUnit('荀彧', 41, 10100, '长枪兵', ['列阵', '文韬'], ['众谋不懈', '三术奇谋'], null));
    place('B', 1, sampleUnit('郭嘉', 41, 7851, '轻骑兵', ['疾行', '难测'], ['无心恋战', '避其锋芒'], null));
    place('B', 0, sampleUnit('田丰', 41, 8923, '轻骑兵', ['疾行', '出奇'], ['尽言直谏', '空城'], null));
    s.settings.seed = 12345;
    return s;
  }
  function reportTacticLevel(v) {
    const n = Math.round(Number(v));
    return n >= 1 && n <= 10 ? n : null;
  }
  function reportTacticLevels(map) {
    const out = {};
    for (const k of Object.keys(map || {})) {
      const n = reportTacticLevel(map[k]);
      if (n != null) out[k] = n;
    }
    return out;
  }
  function sanitizeUnit(u, posIndex) {
    if (!u || u.heroId == null) return null;
    const hero = heroById.get(Number(u.heroId));
    if (!hero) return null;
    let troopType = String(u.troopType || '');
    const ownTroops = hero.availTroops || [];
    if (!troopByName.has(troopType) || (ownTroops.length && !ownTroops.includes(troopType))) {
      troopType = ownTroops[0] ||
        ((DATA.advancedTroops.find(t => t.system === hero.system) || {}).name || '');
    }
    const troopDef = troopByName.get(troopType);
    const sys = troopDef ? troopDef.system : hero.system;
    let traits = Array.isArray(u.traits) ? u.traits.filter(n => traitByName.has(n) && traitByName.get(n).system === sys).slice(0, 2) : [];
    traits = traits.filter((n, i) => traits.indexOf(n) === i);
    while (traits.length < 2) traits.push('');
    const ids = [null, null];
    if (Array.isArray(u.tacticIds)) {
      for (let i = 0; i < 2; i++) {
        const id = Number(u.tacticIds[i]);
        const t = tacticById.get(id);
        if (t && t.id !== hero.tacticId && ids.indexOf(t.id) < 0 && tacticFitsSystem(t, sys)) ids[i] = t.id;
      }
    }
    const tid = Number(u.treasureId);
    const tr = treasureById.get(tid);
    const fourthAffix = treasureFourthAffix(u.treasureFourth);
    /* 战法等级是复刻精度的关键：不保存的话重开页面就退回满级，模拟结果系统性偏高 */
    const levelMap = reportTacticLevels(u.tacticLevels);
    const tacticLevels = {};
    ids.forEach(id => { if (id != null && levelMap[id] != null) tacticLevels[id] = levelMap[id]; });
    const mainTacticLevel = reportTacticLevel(u.mainTacticLevel);
    return {
      heroId: hero.id,
      level: clampInt(u.level, 1, 50, 40),
      troops: clampInt(u.troops, 1, 30000, 10000),
      position: POS_KEYS[posIndex],
      troopType: troopType,
      traits: traits,
      tacticIds: ids,
      tacticLevels: tacticLevels,
      mainTacticLevel: mainTacticLevel,
      treasureId: tr ? tid : null,
      treasureLevel: clampInt(u.treasureLevel, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL),
      treasureUpgrades: normalizeTreasureUpgrades(u.treasureUpgrades, treasureAffixCount(tr)),
      treasureFourth: fourthAffix ? fourthAffix.id : null,
      treasureFourthTier: fourthAffix ? normalizeFourthTier(fourthAffix, u.treasureFourthTier) : null,
      redStar: clampInt(u.redStar, 0, 5, 5),
      fromReport: !!u.fromReport,
      alloc: POINT_STATS.reduce((a, k) => {
        a[k] = Math.max(0, Math.min(50, Math.round(Number(u.alloc && u.alloc[k]) || 0)));
        return a;
      }, {})
    };
  }
  /* 平台“阵容对位/推演推荐”下发的标准快照：字段名与战报不同，统一走 sanitizeUnit 收口 */
  function unitFromCanonical(u, fallbackIdx) {
    if (!u || u.heroId == null) return null;
    let idx = POS_KEYS.indexOf(String(u.position || ''));
    if (idx < 0) idx = [2, 1, 0][fallbackIdx] != null ? [2, 1, 0][fallbackIdx] : fallbackIdx;
    return sanitizeUnit({
      heroId: u.heroId, level: u.level, troops: u.troops,
      troopType: u.troopType, traits: u.traits,
      tacticIds: u.tacticIds, tacticLevels: u.tacticLevels, mainTacticLevel: u.mainTacticLevel,
      treasureId: u.treasureId, treasureLevel: u.treasureLevel, treasureUpgrades: u.treasureUpgrades,
      treasureFourth: u.treasureFourth, treasureFourthTier: u.treasureFourthTier,
      redStar: u.redStar, alloc: u.alloc, fromReport: u.fromReport !== false
    }, idx);
  }
  function sanitizeTeam(t, fallbackName) {
    if (!t || typeof t !== 'object') return emptyTeam(fallbackName);
    const out = emptyTeam(fallbackName);
    if (t.name) out.name = String(t.name).slice(0, 12);
    out.morale = clampInt(t.morale, 0, 200, 100);
    if (Array.isArray(t.facilities)) {
      out.facilities = t.facilities.filter(id => DATA.facilities.some(f => f.id === id));
    }
    if (Array.isArray(t.heroes)) {
      for (let i = 0; i < 3; i++) out.heroes[i] = sanitizeUnit(t.heroes[i], i);
    }
    return out;
  }
  function loadState() {
    try {
      const fallback = dbState.key === 'personal' ? localStorage.getItem(LINEUP_BASE) : null;
      const raw = localStorage.getItem(lineupKey()) || fallback;
      if (!raw) return false;
      const obj = JSON.parse(raw);
      if (!obj || !obj.teams || !obj.teams.A || !obj.teams.B) return false;
      const next = freshState();
      next.teams.A = sanitizeTeam(obj.teams.A, '攻方');
      next.teams.B = sanitizeTeam(obj.teams.B, '守方');
      if (obj.settings) {
        next.settings.seed = clampInt(obj.settings.seed, 0, 4294967295, 12345);
        next.settings.maxRounds = clampInt(obj.settings.maxRounds, 1, 8, 8);
        next.settings.terrain = obj.settings.terrain === 'city' ? 'city' : 'field';
        next.settings.runs = clampInt(obj.settings.runs, 1, MAX_RUNS, 1);
      }
      state = next;
      return true;
    } catch (err) {
      console.warn('读取本地阵容失败', err);
      return false;
    }
  }
  function saveState() {
    try {
      localStorage.setItem(lineupKey(), JSON.stringify({
        teams: state.teams,
        settings: state.settings,
        savedAt: Date.now()
      }));
    } catch (err) {
      console.warn('保存阵容失败', err);
    }
  }

  /* ------------------------------------------------------------------ *
   * 布阵渲染
   * ------------------------------------------------------------------ */
  function teamBonusInfo(team) {
    const filled = team.heroes.filter(Boolean);
    const countries = {};
    const systems = {};
    for (const u of filled) {
      const hero = heroById.get(u.heroId);
      if (!hero) continue;
      countries[hero.country] = (countries[hero.country] || 0) + 1;
      const td = troopByName.get(u.troopType);
      const sys = td ? td.system : hero.system;
      systems[sys] = (systems[sys] || 0) + 1;
    }
    const pickBest = (obj, order) => {
      let best = null, count = 0;
      for (const k of order) if ((obj[k] || 0) > count) { best = k; count = obj[k]; }
      for (const k in obj) if (obj[k] > count) { best = k; count = obj[k]; }
      return { best, count };
    };
    const fc = pickBest(countries, COUNTRY_ORDER);
    const sc = pickBest(systems, SYSTEM_ORDER);
    const chips = [];
    if (fc.count >= 2) {
      const p = pct(fc.count === 3 ? 0.1 : 0.08);
      chips.push(`<span class="bonus-chip">${esc(fc.best)}阵营 ${fc.count} 人 · 四维 +${p}</span>`);
    } else {
      chips.push('<span class="bonus-chip muted">未形成同阵营加成（需至少 2 人）</span>');
    }
    if (sc.count >= 2) {
      const p = pct(sc.count === 3 ? 0.1 : 0.08);
      chips.push(`<span class="bonus-chip">${esc(systemName(sc.best))} ${sc.count} 人 · 攻击/速度 +${p}</span>`);
    } else {
      chips.push('<span class="bonus-chip muted">未形成同兵种加成（需至少 2 人）</span>');
    }
    const total = filled.reduce((a, u) => a + (Number(u.troops) || 0), 0);
    chips.push(`<span class="bonus-chip muted">总兵力 ${fmt(total)}</span>`);
    return chips.join('');
  }

  function troopOptions(hero, selected) {
    const own = new Set(hero.availTroops || []);
    const list = DATA.advancedTroops.filter(t => own.size ? own.has(t.name) : t.system === hero.system);
    return list.map(t =>
      `<option value="${esc(t.name)}" ${t.name === selected ? 'selected' : ''}>${esc(t.name)}</option>`
    ).join('');
  }
  function unitSystem(unit) {
    const troop = troopByName.get(unit.troopType);
    if (troop) return troop.system;
    const hero = heroById.get(unit.heroId);
    return hero ? hero.system : '';
  }
  function tacticFitsSystem(tactic, sys) {
    return !tactic.soldierType || tactic.soldierType.includes(sys);
  }
  function traitCellHtml(unit, sys) {
    const selects = [0, 1].map(i => {
      const val = unit.traits[i] || '';
      const other = unit.traits[i === 0 ? 1 : 0] || '';
      const opts = traitOptionsFor(sys).map(t =>
        `<option value="${esc(t.name)}" ${t.name === val ? 'selected' : ''} ${t.name === other ? 'disabled' : ''}>${esc(t.name)}</option>`
      ).join('');
      return `<select data-field="trait${i}" title="兵种特性${i + 1}" aria-label="兵种特性${i + 1}">
        <option value="" ${val ? '' : 'selected'}>未选</option>
        ${opts}
      </select>`;
    }).join('');
    return `<div class="unit-cell trait-cell">
      <span class="cell-kicker">兵种特性</span>
      <div class="trait-selects">${selects}</div>
    </div>`;
  }
  function tacticCellHtml(tactic, slotIndex) {
    const label = slotIndex === 0 ? '学习战法一' : '学习战法二';
    if (!tactic) {
      return `<button type="button" class="unit-cell tactic-cell learn-${slotIndex} is-empty" data-slot="${slotIndex}">
        <span class="cell-kicker">${label}</span>
        <span class="cell-empty">＋ 配置战法</span>
      </button>`;
    }
    return `<button type="button" class="unit-cell tactic-cell learn-${slotIndex}" data-slot="${slotIndex}" title="${esc(tactic.rawDesc || '')}">
      <span class="cell-kicker">${label}</span>
      <span class="t-id"><span class="t-kind ${esc(tactic.kind)}">${esc(kindLabel(tactic.kind))}</span><span class="t-name">${esc(tactic.name)}</span></span>
    </button>`;
  }

  function emptySlotHtml(side, posIndex, posName) {
    return `<article class="hero-slot unit-row empty-slot pos-${posIndex}" data-side="${side}" data-pos="${posIndex}">
      <div class="unit-main">
        <div class="unit-hero empty-hero">
          <span class="pos-badge">${posName}</span>
          <button type="button" class="empty-pick" data-act="pick">
            <span class="plus">＋</span>
            <span>选择武将</span>
            <small>从全量武将中挑选</small>
          </button>
        </div>
        <div class="unit-cell tactic-cell is-main is-empty"><span class="cell-kicker">自带战法</span><span class="cell-empty">—</span></div>
        <div class="unit-cell tactic-cell learn-0 is-empty"><span class="cell-kicker">学习战法一</span><span class="cell-empty">＋ 配置战法</span></div>
        <div class="unit-cell tactic-cell learn-1 is-empty"><span class="cell-kicker">学习战法二</span><span class="cell-empty">＋ 配置战法</span></div>
        <div class="unit-cell treasure-cell is-empty"><span class="cell-kicker">宝物</span><span class="cell-empty">＋ 携带宝物</span></div>
        <div class="unit-cell trait-cell is-empty"><span class="cell-kicker">兵种特性</span><span class="cell-empty">—</span></div>
      </div>
    </article>`;
  }

  function heroSlotHtml(side, posIndex) {
    const team = state.teams[side];
    const unit = team.heroes[posIndex];
    const posName = POS_NAMES[POS_KEYS[posIndex]];
    if (!unit) return emptySlotHtml(side, posIndex, posName);
    const hero = heroById.get(unit.heroId);
    if (!hero) return emptySlotHtml(side, posIndex, posName);
    const troopDef = troopByName.get(unit.troopType);
    const sys = troopDef ? troopDef.system : hero.system;
    const main = tacticById.get(hero.tacticId);
    const t0 = tacticById.get(unit.tacticIds[0]);
    const t1 = tacticById.get(unit.tacticIds[1]);
    const tr = treasureById.get(unit.treasureId);
    const treasureLv = clampInt(unit.treasureLevel, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL);
    const fourthAffix = treasureFourthAffix(unit.treasureFourth);
    const fourthTier = fourthAffix ? normalizeFourthTier(fourthAffix, unit.treasureFourthTier) : null;
    const fourthValue = fourthAffix ? treasureFourthValueText(fourthAffix, fourthTier) : '';
    const fourthTitle = fourthAffix
      ? `第四词条：${fourthAffix.name} · ${treasureTierShort(fourthTier)}（${fourthAffix.desc}${fourthValue ? '，' + fourthValue : ''}）`
      : '';
    const treasureTitle = tr
      ? `${tr.name} ${treasureLevelLabel(treasureLv)} · ${tr.skillDesc || ''}${fourthTitle ? ' · ' + fourthTitle : ''}`
      : '';
    const attack = unitStatText(unit, hero, 'attack');
    return `<article class="hero-slot unit-row pos-${posIndex}" data-side="${side}" data-pos="${posIndex}">
      <div class="unit-main">
        <div class="unit-hero" title="攻击 ${attack} · 距离 ${hero.distance} · 统率 ${hero.cost}c">
          <div class="unit-actions">
            <button type="button" class="mini-icon" data-act="change" title="更换武将" aria-label="更换武将">⇄</button>
            <button type="button" class="mini-icon danger" data-act="clear" title="移除该武将" aria-label="移除该武将">×</button>
          </div>
          <div class="hero-center">
            <div class="hero-avatar" data-country="${esc(hero.country)}">${esc(hero.name.slice(0, 1))}</div>
            <div class="hero-id">
              <div class="hero-name-row">
                <span class="pos-badge">${posName}</span>
                <div class="hero-name" title="${esc(hero.name)}">${esc(hero.name)}</div>
              </div>
              <div class="hero-meta">
                ${heroQualityBadge(hero.quality)}
                <span class="country-tag">${esc(hero.country)}</span>
                <span class="hero-meta-text">攻击 ${attack} · ${hero.cost}c</span>
              </div>
            </div>
          </div>
          <div class="hero-footline">
            <label class="outline-chip lv" title="等级">Lv<input type="number" data-field="level" min="1" max="50" value="${unit.level}"></label>
            <label class="outline-chip troop" title="兵种"><select data-field="troopType">${troopOptions(hero, unit.troopType)}</select></label>
            <label class="outline-chip ap" title="兵力"><input type="number" data-field="troops" min="1" max="30000" value="${unit.troops}"><span>兵</span></label>
            <button type="button" class="outline-chip pts" data-act="points" title="自由属性加点：10/20/30/40/50 级各 ${hero.sex === '女' ? 15 : 10} 点，每红度 10 点；当前红度 ${clampInt(unit.redStar, 0, 5, 5)}">加点 ${unitAllocTotal(unit)}/${unitPointPool(unit, hero)}</button>
          </div>
        </div>
        <div class="unit-cell tactic-cell is-main" title="${esc(main ? main.rawDesc : '')}">
          <span class="cell-kicker">自带战法</span>
          ${main ? `<span class="t-id"><span class="t-kind ${esc(main.kind)}">${esc(kindLabel(main.kind))}</span><span class="t-name">${esc(main.name)}</span></span>` : '<span class="cell-empty">无</span>'}
        </div>
        ${tacticCellHtml(t0, 0)}
        ${tacticCellHtml(t1, 1)}
        <button type="button" class="unit-cell treasure-cell ${tr ? 'has-treasure' : 'is-empty'}" data-act="treasure" title="${esc(treasureTitle)}">
          <span class="cell-kicker">宝物</span>
          ${tr ? `<span class="tre-name">${esc(tr.name)}</span><span class="tre-sub">${esc(tr.type || '其他')} · ${esc(tr.quality)}<i class="tre-lv">+${treasureLv}</i></span>` : '<span class="cell-empty">＋ 携带宝物</span>'}
          ${tr && fourthAffix ? `<span class="tre-fourth ${treasureTierClass(fourthTier)}" title="${esc(fourthTitle)}"><i>④</i>${esc(fourthAffix.name)}${esc(fourthValue)}</span>` : ''}
        </button>
        ${traitCellHtml(unit, sys)}
      </div>
    </article>`;
  }

  function teamHtml(side) {
    const team = state.teams[side];
    const facilities = DATA.facilities.map(f => {
      const on = team.facilities.includes(f.id);
      return `<label class="facility-toggle ${on ? 'on' : ''}" title="${esc(f.desc)}">
        <input type="checkbox" class="facility-check" data-facility="${esc(f.id)}" ${on ? 'checked' : ''}>
        <span>${esc(f.name)}</span>
      </label>`;
    }).join('');
    const cost = team.heroes.filter(Boolean)
      .reduce((a, u) => a + (Number((heroById.get(u.heroId) || {}).cost) || 0), 0);
    return `<section class="team-card side-${side}" data-side="${side}">
      <div class="team-top">
        <div class="player-card">
          <div class="player-head">
            <span class="player-kicker">玩家ID</span>
            <span class="player-side">${side === 'A' ? '进攻方' : '防守方'}</span>
            <button type="button" class="team-save-btn" data-act="save-team" title="保存当前阵容到队伍存档">保存队伍</button>
          </div>
          <input class="team-name" data-role="teamName" maxlength="12" value="${esc(team.name)}" aria-label="队伍名称">
          <div class="player-meta">
            <span>队伍红度 <b class="muted-value" title="本地数据未包含武将红度信息">—</b></span>
            <span>统率 <b>${cost.toFixed(1)}c</b></span>
          </div>
        </div>
        <div class="team-side-panel">
          <div class="side-panel-row">
            <div class="morale-box" title="士气：每高于 100 点 1 点，发动率与生效几率提高 0.6%">
              <span class="morale-label">士气</span>
              <button type="button" class="morale-step" data-morale="-1">−</button>
              <input type="number" data-role="morale" min="0" max="200" value="${team.morale}" aria-label="士气">
              <button type="button" class="morale-step" data-morale="1">＋</button>
            </div>
            <div class="team-facilities">${facilities}</div>
          </div>
          <div class="team-bonus">${teamBonusInfo(team)}</div>
        </div>
      </div>
      <div class="slots">
        ${POS_ORDER.map(pos => heroSlotHtml(side, pos)).join('')}
      </div>
    </section>`;
  }

  function validationState() {
    const issues = [];
    const warns = [];
    for (const side of ['A', 'B']) {
      const team = state.teams[side];
      const label = team.name || (side === 'A' ? '攻方' : '守方');
      const seen = new Map();
      if (!team.heroes[2]) issues.push(`${label}必须配置大营才能开战`);
      for (let i = 0; i < 3; i++) {
        const u = team.heroes[i];
        if (!u) continue;
        const hero = heroById.get(u.heroId);
        if (!hero) { issues.push('存在无效武将，请重新选择'); continue; }
        if (!(Number(u.troops) > 0)) issues.push(`『${hero.name}』兵力必须大于 0`);
        if (seen.has(u.heroId)) issues.push(`${label}中武将『${hero.name}』重复上阵`);
        else seen.set(u.heroId, true);
        if (!u.tacticIds || !u.tacticIds.some(Boolean)) warns.push(`『${hero.name}』未配置学习战法`);
      }
    }
    return { issues, warns };
  }
  function renderValidation() {
    if (battleRunning) return;
    const node = $('#validateMsg');
    if (!node) return;
    const v = validationState();
    const countA = state.teams.A.heroes.filter(Boolean).length;
    const countB = state.teams.B.heroes.filter(Boolean).length;
    const totalA = state.teams.A.heroes.reduce((a, u) => a + (u ? Number(u.troops) || 0 : 0), 0);
    const totalB = state.teams.B.heroes.reduce((a, u) => a + (u ? Number(u.troops) || 0 : 0), 0);
    let html = '';
    if (v.issues.length) {
      html = '<span class="bad">' + v.issues.slice(0, 3).map(esc).join('；') + (v.issues.length > 3 ? '…' : '') + '</span>';
    } else {
      html = `<span class="ok">双方阵容可开战</span> · 攻方 ${countA} 将 / 兵力 ${fmt(totalA)} · 守方 ${countB} 将 / 兵力 ${fmt(totalB)}`;
      if (v.warns.length) html += `<br><span class="warn">${v.warns.slice(0, 3).map(esc).join('；')}${v.warns.length > 3 ? '…' : ''}</span>`;
    }
    node.innerHTML = html;
    const btn = $('#btnStart');
    if (btn) btn.disabled = v.issues.length > 0;
  }
  function syncRunModeUI() {
    const batchMode = clampInt(state.settings.runs, 1, MAX_RUNS, 1) > 1;
    const seed = $('#optSeed');
    if (seed) {
      seed.disabled = false;
      seed.title = batchMode
        ? '批量模拟以该种子为基准，每局派生不同随机种子'
        : '单局模拟使用该种子，相同种子可复现战局';
    }
    const runs = $('#optRuns');
    if (runs) runs.title = `1–${fmt(MAX_RUNS)} 局；大于 1 时进入批量模拟`;
    const rematch = $('#btnRematch');
    if (rematch) rematch.textContent = batchMode ? '再模拟一次' : '再战一局';
  }
  function renderSetup() {
    const a = $('#teamA'), b = $('#teamB');
    if (a) a.innerHTML = teamHtml('A');
    if (b) b.innerHTML = teamHtml('B');
    const seed = $('#optSeed');
    if (seed && document.activeElement !== seed) seed.value = state.settings.seed;
    const runs = $('#optRuns');
    if (runs && document.activeElement !== runs) runs.value = String(clampInt(state.settings.runs, 1, MAX_RUNS, 1));
    const rounds = $('#optRounds');
    if (rounds && document.activeElement !== rounds) rounds.value = String(state.settings.maxRounds);
    const terrain = $('#optTerrain');
    if (terrain && document.activeElement !== terrain) terrain.value = state.settings.terrain;
    syncRunModeUI();
    syncArchiveButton();
    renderValidation();
  }

  /* ------------------------------------------------------------------ *
   * 弹窗基础
   * ------------------------------------------------------------------ */
  let modalEscHandler = null;
  function openModal(opts) {
    closeModal();
    const root = $('#modalRoot');
    if (!root) return null;
    const narrow = opts.narrow ? ' modal-narrow' : '';
    root.innerHTML = `<div class="modal-overlay">
      <div class="modal${narrow}" role="dialog" aria-modal="true">
        <header class="modal-head">
          <div><h3>${esc(opts.title || '')}</h3>${opts.subtitle ? `<p>${esc(opts.subtitle)}</p>` : ''}</div>
          <button type="button" class="modal-close" data-modal-close aria-label="关闭">×</button>
        </header>
        <div class="modal-body">${opts.bodyHtml || ''}</div>
        ${opts.footHtml ? `<footer class="modal-foot">${opts.footHtml}</footer>` : ''}
      </div>
    </div>`;
    document.body.classList.add('modal-open');
    const overlay = root.firstElementChild;
    const modal = overlay && overlay.querySelector('.modal');
    overlay.addEventListener('click', ev => { if (ev.target === overlay) closeModal(); });
    modal.addEventListener('click', ev => { if (ev.target.closest('[data-modal-close]')) closeModal(); });
    modalEscHandler = ev => { if (ev.key === 'Escape') closeModal(); };
    document.addEventListener('keydown', modalEscHandler);
    if (opts.onMount) opts.onMount(modal);
    return modal;
  }
  function closeModal() {
    if (modalEscHandler) {
      document.removeEventListener('keydown', modalEscHandler);
      modalEscHandler = null;
    }
    const root = $('#modalRoot');
    if (root) root.innerHTML = '';
    document.body.classList.remove('modal-open');
  }

  /* ------------------------------------------------------------------ *
   * 队伍截图导入（本地 OCR）
   * ------------------------------------------------------------------ */
  const IMPORT_MAX_BYTES = 25 * 1024 * 1024;
  const IMPORT_ROWS = [
    { posIndex: 2, label: '大营' },
    { posIndex: 1, label: '中军' },
    { posIndex: 0, label: '前锋' }
  ];

  function normalizeOcrText(value) {
    return String(value == null ? '' : value).replace(/[^\u3400-\u9fff]/g, '');
  }
  function groupNames(list) {
    const map = new Map();
    for (const item of list) {
      const key = normalizeOcrText(item.name);
      if (!key) continue;
      if (!map.has(key)) map.set(key, { name: key, displayName: String(item.name).trim(), items: [] });
      map.get(key).items.push(item);
    }
    return Array.from(map.values());
  }
  const heroNameGroups = groupNames(DATA.heroes);
  const tacticNameGroups = groupNames(DATA.tactics);
  const treasureNameGroups = groupNames(DATA.treasures);
  const traitNameGroups = groupNames(DATA.generalTraits);

  function editDistance(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    let prev = new Array(n + 1);
    let curr = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
      curr[0] = i;
      for (let j = 1; j <= n; j++) {
        const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      const swap = prev;
      prev = curr;
      curr = swap;
    }
    return prev[n];
  }
  function textSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const maxLen = Math.max(a.length, b.length);
    const minLen = Math.min(a.length, b.length);
    let score = 1 - editDistance(a, b) / maxLen;
    if (a.includes(b) || b.includes(a)) score = Math.max(score, 0.9 * minLen / maxLen);
    return score;
  }
  function findNameGroup(text, groups, minScore) {
    const needle = normalizeOcrText(text);
    if (!needle) return null;
    let best = null;
    for (const group of groups) {
      const threshold = group.name.length <= 2 ? 1 : (minScore == null ? 0.66 : minScore);
      const score = textSimilarity(needle, group.name);
      if (score >= threshold && (!best || score > best.score)) best = { group, score };
    }
    return best;
  }
  function findNameCandidates(text, groups, minScore) {
    const needle = normalizeOcrText(text);
    if (!needle) return [];
    const out = [];
    for (const group of groups) {
      const threshold = group.name.length <= 2 ? 1 : (minScore == null ? 0.66 : minScore);
      const score = textSimilarity(needle, group.name);
      if (score >= threshold) out.push({ group, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, 6);
  }
  function normalizeOcrBox(raw) {
    if (!raw) return null;
    const x = Number(raw.x), y = Number(raw.y), w = Number(raw.w), h = Number(raw.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
    const text = String(raw.text == null ? '' : raw.text).trim();
    if (!text) return null;
    return { text, x, y, w, h, score: Number(raw.score) || 0 };
  }
  function clusterNameEntries(entries, tolerance) {
    const sorted = entries.slice().sort((a, b) => a.box.y - b.box.y);
    const clusters = [];
    for (const entry of sorted) {
      const center = entry.box.y + entry.box.h / 2;
      let cluster = null;
      for (const c of clusters) {
        if (center >= c.top - tolerance && center <= c.bottom + tolerance) { cluster = c; break; }
      }
      if (!cluster) {
        cluster = { top: entry.box.y, bottom: entry.box.y + entry.box.h, entries: [], bestScore: 0 };
        clusters.push(cluster);
      }
      cluster.entries.push(entry);
      cluster.top = Math.min(cluster.top, entry.box.y);
      cluster.bottom = Math.max(cluster.bottom, entry.box.y + entry.box.h);
      cluster.bestScore = Math.max(cluster.bestScore, entry.bestScore);
    }
    return clusters.sort((a, b) => a.top - b.top);
  }
  function buildRowAnchors(clusters, height) {
    const ratios = [0.282, 0.454, 0.628];
    const expected = ratios.map(r => r * height);
    const fallbackSpacing = height * 0.173;
    if (clusters.length === 3) {
      return clusters
        .slice()
        .sort((a, b) => a.top - b.top)
        .map((cluster, i) => ({ top: cluster.top, cluster, index: i, guessed: false }));
    }
    if (clusters.length > 3) {
      const buckets = [[], [], []];
      for (const cluster of clusters) {
        let idx = 0, best = Infinity;
        for (let i = 0; i < 3; i++) {
          const dist = Math.abs(cluster.top - expected[i]);
          if (dist < best) { best = dist; idx = i; }
        }
        buckets[idx].push(cluster);
      }
      return buckets.map((list, i) => {
        list.sort((a, b) => (b.bestScore || 0) - (a.bestScore || 0));
        return list.length
          ? { top: list[0].top, cluster: list[0], index: i, guessed: false }
          : { top: expected[i], cluster: null, index: i, guessed: true };
      });
    }
    const assigned = new Map();
    for (const cluster of clusters) {
      let idx = -1, best = Infinity;
      for (let i = 0; i < 3; i++) {
        if (assigned.has(i)) continue;
        const dist = Math.abs(cluster.top - expected[i]);
        if (dist < best) { best = dist; idx = i; }
      }
      if (idx >= 0) assigned.set(idx, cluster);
    }
    let spacing = fallbackSpacing;
    if (assigned.size === 2) {
      const arr = Array.from(assigned.entries());
      const diff = Math.abs(arr[1][1].top - arr[0][1].top);
      const idxDiff = Math.abs(arr[1][0] - arr[0][0]);
      if (idxDiff > 0) {
        const candidate = diff / idxDiff;
        if (candidate > height * 0.1 && candidate < height * 0.25) spacing = candidate;
      }
    }
    const anchors = [null, null, null];
    for (const [idx, cluster] of assigned) anchors[idx] = cluster.top;
    for (let i = 0; i < 3; i++) {
      if (anchors[i] != null) continue;
      let ref = -1;
      for (let j = 0; j < 3; j++) {
        if (anchors[j] == null) continue;
        if (ref < 0 || Math.abs(j - i) < Math.abs(ref - i)) ref = j;
      }
      anchors[i] = ref >= 0 ? anchors[ref] + (i - ref) * spacing : expected[i];
    }
    return anchors.map((top, i) => ({
      top,
      cluster: assigned.has(i) ? assigned.get(i) : null,
      index: i,
      guessed: !assigned.has(i)
    }));
  }
  function parseRowTraits(boxes, top, spacing, width) {
    const found = [];
    for (const box of boxes) {
      if (box.x < width * 0.735) continue;
      if (box.y < top - spacing * 0.08 || box.y > top + spacing * 0.78) continue;
      const match = findNameGroup(box.text, traitNameGroups, 0.66);
      if (!match) continue;
      if (found.some(m => m.group.name === match.group.name)) continue;
      found.push({ ...match, box });
    }
    found.sort((a, b) => a.box.y - b.box.y);
    return found.slice(0, 2);
  }
  function parseRowTactics(boxes, top, spacing, width) {
    const found = [];
    for (const box of boxes) {
      if (box.x < width * 0.34 || box.x > width * 0.68) continue;
      if (box.y < top + spacing * 0.03 || box.y > top + spacing * 0.9) continue;
      const match = findNameGroup(box.text, tacticNameGroups, 0.66);
      if (!match) continue;
      if (found.some(m => m.group.name === match.group.name && Math.abs(m.box.x - box.x) < width * 0.02)) continue;
      found.push({ ...match, box });
    }
    found.sort((a, b) => a.box.x - b.box.x);
    return found;
  }
  function parseRowTreasure(boxes, top, spacing, width) {
    const expected = top + spacing * 0.715;
    let best = null;
    for (const box of boxes) {
      if (box.x < width * 0.60 || box.x > width * 0.74) continue;
      if (Math.abs(box.y - expected) > spacing * 0.18) continue;
      const match = findNameGroup(box.text, treasureNameGroups, 0.66);
      if (!match) continue;
      const dist = Math.abs(box.y - expected);
      if (!best || dist < best.dist) best = { ...match, box, dist };
    }
    return best;
  }
  function parseRowLevel(boxes, top, spacing, width) {
    for (const box of boxes) {
      if (box.x < width * 0.15 || box.x > width * 0.30) continue;
      if (box.y < top + spacing * 0.45 || box.y > top + spacing * 1.0) continue;
      const match = box.text.match(/[Ll1][Vv]\s*[.．·]?\s*(\d{1,2})/);
      if (!match) continue;
      const value = Number(match[1]);
      if (value >= 1 && value <= 50) return value;
    }
    return null;
  }
  function parseRowCost(boxes, top, spacing, width) {
    for (const box of boxes) {
      if (box.x < width * 0.28 || box.x > width * 0.42) continue;
      if (box.y < top + spacing * 0.45 || box.y > top + spacing * 1.0) continue;
      const decimal = box.text.match(/(\d)\s*[.．,]\s*(\d)/);
      if (decimal) {
        const value = Number(decimal[1] + '.' + decimal[2]);
        if (value >= 1 && value <= 6) return value;
      }
      const bare = box.text.match(/(?:^|\D)([1-6])(?:\D|$)/);
      if (bare) return Number(bare[1]);
    }
    return null;
  }
  function traitSystemsOf(matches) {
    const systems = [];
    for (const match of matches) {
      const def = match.group.items[0];
      if (def && def.system && !systems.includes(def.system)) systems.push(def.system);
    }
    return systems;
  }
  function pickHeroForRow(entries, tactics, cost, traitSys) {
    let best = null;
    for (const entry of entries) {
      for (const candidate of entry.candidates) {
        for (const hero of candidate.group.items) {
          let selfScore = 0;
          for (const tile of tactics) {
            if (tile.group.items.some(t => t.id === hero.tacticId)) selfScore = Math.max(selfScore, tile.score);
          }
          const costScore = cost == null ? 0.5 : (Math.abs(cost - Number(hero.cost)) < 0.01 ? 1 : 0);
          let systemScore = 0.5;
          if (traitSys) {
            const available = (hero.availTroops || []).some(name => {
              const def = troopByName.get(name);
              return def && def.system === traitSys;
            });
            systemScore = available ? 1 : 0;
          }
          const score = candidate.score * 0.45 + selfScore * 0.35 + costScore * 0.12 + systemScore * 0.08;
          if (!best || score > best.score) {
            best = { hero, score, nameScore: candidate.score, selfScore, costScore, systemScore, entry };
          }
        }
      }
    }
    return best;
  }
  function defaultTroopFor(hero) {
    return (hero.availTroops && hero.availTroops[0]) ||
      ((DATA.advancedTroops.find(t => t.system === hero.system) || {}).name || '');
  }
  function inferTroopType(hero, traitSys) {
    if (traitSys) {
      const match = (hero.availTroops || []).find(name => {
        const def = troopByName.get(name);
        return def && def.system === traitSys;
      });
      if (match) return match;
    }
    const fallback = defaultTroopFor(hero);
    if (fallback && troopByName.has(fallback)) return fallback;
    const any = DATA.advancedTroops.find(t => t.system === hero.system);
    return any ? any.name : '';
  }
  function resolveTacticForSystem(group, sys) {
    return group.items.find(t => tacticFitsSystem(t, sys)) || group.items[0];
  }
  function parseImportRow(boxes, anchor, spacing, width) {
    const top = anchor.top;
    const traitMatches = parseRowTraits(boxes, top, spacing, width);
    const traitSystems = traitSystemsOf(traitMatches);
    const traitSys = traitSystems[0] || '';
    const tacticTiles = parseRowTactics(boxes, top, spacing, width);
    const cost = parseRowCost(boxes, top, spacing, width);
    const level = parseRowLevel(boxes, top, spacing, width);
    const entries = anchor.cluster ? anchor.cluster.entries : [];
    const pick = pickHeroForRow(entries, tacticTiles, cost, traitSys);
    const hero = pick ? pick.hero : null;
    const traits = traitMatches.map(m => m.group.items[0]);
    const notes = [];
    let troopType = '';
    let sys = '';
    let learned = [];
    let treasure = null;
    let selfTactic = null;

    if (hero) {
      selfTactic = tacticById.get(hero.tacticId);
      troopType = inferTroopType(hero, traitSys);
      sys = troopByName.get(troopType) ? troopByName.get(troopType).system : hero.system;
      if (pick.nameScore < 0.999) notes.push(`武将名称模糊匹配自「${pick.entry.raw}」`);
      if (level == null) notes.push('等级未识别，按 40 级导入');
      notes.push(traitSys ? `兵种未显示，按特性推断为${troopType}` : `兵种未显示，默认${troopType}`);
      if (traitSystems.length > 1) notes.push('两个特性的兵种不一致，请核对');
      for (const trait of traits) {
        if (trait.system !== sys) notes.push(`特性「${trait.name}」与兵种不符，导入时会忽略`);
      }
      let tiles = tacticTiles.slice();
      const selfIdx = tiles.findIndex(t => t.group.items.some(x => x.id === hero.tacticId));
      if (selfIdx >= 0) tiles.splice(selfIdx, 1);
      else if (tiles.length >= 3) tiles = tiles.slice(1);
      if (selfIdx < 0 && tacticTiles.length) notes.push('自带战法未辨认，按截图顺序推断');
      const learnedTiles = tiles.slice(0, 2);
      for (const tile of learnedTiles) {
        const variant = resolveTacticForSystem(tile.group, sys);
        if (!variant || variant.id === hero.tacticId) continue;
        if (learned.some(t => t.id === variant.id)) continue;
        if (!tacticFitsSystem(variant, sys)) {
          notes.push(`战法「${variant.name}」与兵种不符，导入时会忽略`);
          continue;
        }
        learned.push(variant);
      }
      if (learnedTiles.length < 2) notes.push('学习战法未识别完整');
      const treasureMatch = parseRowTreasure(boxes, top, spacing, width);
      if (treasureMatch) treasure = treasureMatch.group.items[0];
    } else if (entries.length) {
      const raw = entries.map(e => e.raw).filter(Boolean).join(' / ');
      if (raw) notes.push(`识别到「${raw}」，未匹配到武将`);
    }

    return {
      index: anchor.index,
      label: IMPORT_ROWS[anchor.index].label,
      top,
      hero,
      level,
      cost,
      troopType,
      sys,
      traits,
      learned,
      treasure,
      selfTactic,
      notes,
      rawName: pick ? pick.entry.raw : ((entries[0] && entries[0].raw) || ''),
      nameScore: pick ? pick.nameScore : 0
    };
  }
  function parseScreenshotTeam(data) {
    const boxes = (Array.isArray(data && data.boxes) ? data.boxes : []).map(normalizeOcrBox).filter(Boolean);
    const width = Number(data && data.width) || Math.max(0, ...boxes.map(b => b.x + b.w));
    const height = Number(data && data.height) || Math.max(0, ...boxes.map(b => b.y + b.h));
    if (!width || !height) throw new Error('未能读取截图尺寸，请更换图片重试');
    const entries = [];
    for (const box of boxes) {
      if (box.x < width * 0.13 || box.x > width * 0.30) continue;
      if (box.y < height * 0.14 || box.y > height * 0.90) continue;
      const normalized = normalizeOcrText(box.text);
      if (!normalized) continue;
      const raw = normalized.replace(/^(大营|中军|前锋)/, '');
      if (!raw) continue;
      const candidates = findNameCandidates(raw, heroNameGroups, 0.66);
      if (!candidates.length) continue;
      entries.push({ box, raw, candidates, bestScore: candidates[0].score });
    }
    const clusters = clusterNameEntries(entries, height * 0.05);
    const anchors = buildRowAnchors(clusters, height);
    const span = anchors[2].top - anchors[0].top;
    const spacing = span > height * 0.2 ? span / 2 : height * 0.173;
    const rows = anchors.map(anchor => parseImportRow(boxes, anchor, spacing, width));
    const heroIds = rows.map(row => (row.hero ? row.hero.id : null)).filter(Boolean);
    const warnings = [];
    const heroCount = heroIds.length;
    if (heroCount < 3) warnings.push(`仅识别到 ${heroCount}/3 名武将，未识别的位置导入后为空`);
    if (new Set(heroIds).size !== heroIds.length) warnings.push('识别结果中有重复武将，请核对');
    return { width, height, boxCount: boxes.length, rows, warnings };
  }

  function importStatus(modal, tone, text) {
    const root = modal.querySelector('#importStatus');
    const label = modal.querySelector('#importStatusText');
    if (!root || !label) return;
    root.dataset.tone = tone;
    label.textContent = text;
  }

  /* ------------------ OCR 通道：后端代理优先，本地直连兜底 ------------------ */
  // 实际实现见 js/ocr.js（独立模块，便于浏览器内单测）
  function importPreviewHtml(parsed) {
    const heroCount = parsed.rows.filter(row => row.hero).length;
    const rows = parsed.rows.map(row => {
      const hero = row.hero;
      const learned = row.learned.length
        ? row.learned.map(t => `<span class="import-tactic">${esc(t.name)}</span>`).join('')
        : '<span class="import-empty">未识别</span>';
      const traits = row.traits.length
        ? row.traits.map(t => `<span>${esc(t.name)}</span>`).join('')
        : '<span class="import-empty">无</span>';
      const notes = row.notes.length
        ? `<div class="import-row-notes">${row.notes.map(note => `<span>${esc(note)}</span>`).join('')}</div>`
        : '';
      return `<div class="import-row ${hero ? '' : 'is-missing'}">
        <div class="import-pos"><span>${esc(row.label)}</span></div>
        <div class="import-hero">
          ${hero ? `<b>${esc(hero.name)}</b>
            <small>${esc(hero.country)} · ${esc(QUALITY_HERO_NAME[hero.quality] || hero.quality)} · Lv.${row.level == null ? 40 : row.level}</small>`
            : `<b>未识别</b><small>${row.rawName ? '识别文字「' + esc(row.rawName) + '」' : '请导入后手动选择'}</small>`}
        </div>
        <div class="import-tactic-list">
          ${hero ? `<span class="import-tactic is-self">${esc(row.selfTactic ? row.selfTactic.name : '自带战法未辨')}</span>${learned}` : '—'}
        </div>
        <div class="import-troop">
          ${hero ? `<b>${esc(row.troopType || '—')}</b><div class="import-trait-list">${traits}</div>` : '—'}
        </div>
        <div class="import-treasure">
          ${hero ? (row.treasure ? `<b>${esc(row.treasure.name)}</b><small>强化 +${TREASURE_MAX_LEVEL}</small>` : '<span class="import-empty">未装备</span>') : '—'}
        </div>
        ${notes}
      </div>`;
    }).join('');
    return `<div class="import-summary">
      <div class="import-summary-main"><b>识别到 ${heroCount} / 3 名武将</b><span>${parsed.width}×${parsed.height} · ${parsed.boxCount} 个文本块</span></div>
      <div class="import-summary-tip">兵力未在截图中显示，按 10,000 导入；等级缺失按 40 级；宝物强化默认 +${TREASURE_MAX_LEVEL}，导入后仍可调整。</div>
      ${parsed.warnings.length ? `<div class="import-warnings">${parsed.warnings.map(w => `<span>${esc(w)}</span>`).join('')}</div>` : ''}
    </div>
    <div class="import-table-head">
      <span>位置</span><span>武将</span><span>战法（自带 / 学习）</span><span>兵种 · 特性</span><span>宝物</span>
    </div>
    <div class="import-rows">${rows}</div>`;
  }
  function openScreenshotImport() {
    let parsed = null;
    let selectedSide = 'A';
    let previewUrl = null;
    let busy = false;
    const modal = openModal({
      title: '截图导入队伍',
      subtitle: '识别「部队阵容」截图，自动填入武将、战法、宝物与兵种特性',
      bodyHtml: `<div class="import-side">
        <span class="import-side-label">导入到</span>
        <button type="button" class="import-side-btn active" data-import-side="A">攻方</button>
        <button type="button" class="import-side-btn" data-import-side="B">守方</button>
        <span class="import-side-note">将覆盖该侧现有阵容</span>
      </div>
      <div class="import-input-grid">
        <label class="import-drop" id="importDrop">
          <input type="file" id="importFile" accept="image/png,image/jpeg,image/webp,image/bmp" hidden>
          <span class="import-drop-icon">⇩</span>
          <b>选择或拖入队伍截图</b>
          <small>PNG / JPG / WebP，最大 25MB · 经站内识别服务识别，图片不外传</small>
        </label>
        <div class="import-preview" id="importPreview" hidden>
          <img alt="队伍截图预览" id="importPreviewImg">
          <button type="button" class="import-preview-clear" data-import-clear aria-label="移除截图">×</button>
        </div>
      </div>
      <div class="import-status" id="importStatus" data-tone="idle">
        <span class="import-status-dot"></span>
        <span id="importStatusText">等待选择截图</span>
      </div>
      <div class="import-result" id="importResult" hidden></div>`,
      footHtml: `<span class="import-foot-hint">识别在本机完成，截图不会上传网络</span>
        <span class="spacer"></span>
        <button type="button" class="btn ghost" data-modal-close>取消</button>
        <button type="button" class="btn primary" id="importApply" disabled>导入攻方</button>`,
      onMount(root) {
        const fileInput = root.querySelector('#importFile');
        const drop = root.querySelector('#importDrop');
        const preview = root.querySelector('#importPreview');
        const previewImg = root.querySelector('#importPreviewImg');
        const result = root.querySelector('#importResult');
        const applyBtn = root.querySelector('#importApply');
        const clearBtn = root.querySelector('[data-import-clear]');
        const sideBtns = Array.from(root.querySelectorAll('[data-import-side]'));

        const updateApplyLabel = () => {
          applyBtn.textContent = `导入${selectedSide === 'A' ? '攻方' : '守方'}`;
          applyBtn.disabled = busy || !parsed || !parsed.rows.some(row => row.hero);
        };
        const setBusy = value => {
          busy = value;
          updateApplyLabel();
        };
        const clearImage = () => {
          if (previewUrl) {
            URL.revokeObjectURL(previewUrl);
            previewUrl = null;
          }
          preview.hidden = true;
          preview.parentElement.classList.remove('has-preview');
          previewImg.removeAttribute('src');
          fileInput.value = '';
          parsed = null;
          result.hidden = true;
          result.innerHTML = '';
          importStatus(root, 'idle', '等待选择截图');
          updateApplyLabel();
        };
        const handleFile = async file => {
          if (!file || busy) return;
          if (!/^image\//.test(file.type)) {
            importStatus(root, 'bad', '请选择图片文件');
            return;
          }
          if (file.size > IMPORT_MAX_BYTES) {
            importStatus(root, 'bad', '图片超过 25MB，请压缩后重试');
            return;
          }
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          previewUrl = URL.createObjectURL(file);
          previewImg.src = previewUrl;
          preview.hidden = false;
          preview.parentElement.classList.add('has-preview');
          parsed = null;
          result.hidden = true;
          result.innerHTML = '';
          setBusy(true);
          importStatus(root, 'busy', '正在识别截图…');
          try {
            const data = await OCR.recognize(file);
            parsed = parseScreenshotTeam(data);
            result.innerHTML = importPreviewHtml(parsed);
            result.hidden = false;
            const count = parsed.rows.filter(row => row.hero).length;
            const elapsed = Number(data.elapsed);
            importStatus(root, count ? 'good' : 'bad',
              count
                ? `识别完成 · ${count}/3 名武将${Number.isFinite(elapsed) ? ' · ' + elapsed.toFixed(1) + 's' : ''} · ${OCR.label()}`
                : '未识别到武将，请确认截图包含完整队伍页面');
          } catch (err) {
            console.error('截图识别失败', err);
            parsed = null;
            result.hidden = true;
            result.innerHTML = '';
            importStatus(root, 'bad',
              ((err && err.message) || '识别失败，请重试') + '（已尝试：后端代理 → 本机 8123 直连）');
          } finally {
            setBusy(false);
          }
        };

        fileInput.addEventListener('change', () => {
          if (fileInput.files && fileInput.files[0]) handleFile(fileInput.files[0]);
        });
        ['dragenter', 'dragover'].forEach(type => drop.addEventListener(type, event => {
          event.preventDefault();
          drop.classList.add('is-drag');
        }));
        ['dragleave', 'drop'].forEach(type => drop.addEventListener(type, event => {
          event.preventDefault();
          drop.classList.remove('is-drag');
        }));
        drop.addEventListener('drop', event => {
          const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
          if (file) handleFile(file);
        });
        clearBtn.addEventListener('click', clearImage);

        sideBtns.forEach(btn => btn.addEventListener('click', () => {
          selectedSide = btn.dataset.importSide === 'B' ? 'B' : 'A';
          sideBtns.forEach(item => item.classList.toggle('active', item === btn));
          updateApplyLabel();
        }));

        applyBtn.addEventListener('click', () => {
          if (!parsed) return;
          const side = selectedSide;
          const current = state.teams[side];
          const sideName = side === 'A' ? '攻方' : '守方';
          if (current.heroes.some(Boolean) && !window.confirm(`导入将覆盖当前${sideName}阵容，是否继续？`)) return;
          const team = emptyTeam(current.name || sideName);
          team.morale = current.morale;
          team.facilities = current.facilities.slice();
          let count = 0;
          for (const row of parsed.rows) {
            if (!row.hero) continue;
            const pos = IMPORT_ROWS[row.index].posIndex;
            const unit = makeUnit(row.hero, pos);
            unit.level = row.level == null ? 40 : row.level;
            unit.troops = 10000;
            unit.troopType = row.troopType || defaultTroopFor(row.hero);
            unit.traits = [row.traits[0] ? row.traits[0].name : '', row.traits[1] ? row.traits[1].name : ''];
            unit.tacticIds = [
              row.learned[0] ? row.learned[0].id : null,
              row.learned[1] ? row.learned[1].id : null
            ];
            unit.treasureId = row.treasure ? row.treasure.id : null;
            unit.treasureLevel = TREASURE_MAX_LEVEL;
            unit.treasureUpgrades = defaultTreasureUpgrades(treasureAffixCount(row.treasure));
            unit.treasureFourth = null;
            unit.treasureFourthTier = null;
            const clean = sanitizeUnit(unit, pos);
            if (!clean) continue;
            team.heroes[pos] = clean;
            count++;
          }
          if (!count) {
            importStatus(root, 'bad', '没有可导入的武将');
            return;
          }
          state.teams[side] = team;
          saveState();
          renderSetup();
          closeModal();
          toast(`已导入 ${count} 名武将到${sideName}，请核对兵种、战法与宝物`, 'good');
        });

        OCR.health()
          .then(info => {
            if (!info.available) {
              importStatus(root, 'bad', '识别服务不可用：后端与本机 OCR 都未就绪（本地需安装 rapidocr_onnxruntime）');
            }
          })
          .catch(() => {});
        updateApplyLabel();
      }
    });
    return modal;
  }

  /* ------------------------------------------------------------------ *
   * 选择器
   * ------------------------------------------------------------------ */
  function pickerChipRow(label, key, items, local) {
    return `<div class="filter-line"><span class="filter-label">${esc(label)}</span>${items.map(([v, text]) =>
      `<button type="button" class="chip ${local[key] === v ? 'active' : ''}" data-pick-filter="${key}" data-v="${esc(v)}">${esc(text)}</button>`
    ).join('')}</div>`;
  }
  function usedHeroIds(exceptSide, exceptPos) {
    const set = new Set();
    state.teams[exceptSide].heroes.forEach((u, pos) => {
      if (u && pos !== exceptPos) set.add(u.heroId);
    });
    return set;
  }
  function teamLearnedTacticIds(side, exceptPos, exceptSlot) {
    const set = new Set();
    state.teams[side].heroes.forEach((u, pos) => {
      if (!u) return;
      (u.tacticIds || []).forEach((id, i) => {
        if (id == null) return;
        if (pos === exceptPos && i === exceptSlot) return;
        set.add(id);
      });
    });
    return set;
  }
  function heroPickCard(h, localState) {
    const used = localState.used.has(h.id);
    const current = localState.currentId === h.id;
    return `<button type="button" class="pick-card hero-pick ${used ? 'used' : ''} ${current ? 'current' : ''}"
      data-pick-hero="${h.id}" ${used ? 'disabled' : ''}>
      <span class="pick-seal" data-country="${esc(h.country)}">${esc(h.name.slice(0, 1))}</span>
      <span class="pick-main">
        <span class="pick-title">${esc(h.name)} ${heroQualityBadge(h.quality)}</span>
        <span class="pick-sub">${esc(h.country)} · ${esc(systemName(h.system))} · ${h.cost}c · 距离 ${h.distance}</span>
        <span class="pick-extra">自带【${esc(h.tacticName || '无')}】</span>
      </span>
      ${used ? '<span class="pick-mark">已上阵</span>' : current ? '<span class="pick-mark">当前</span>' : ''}
    </button>`;
  }
  function openPointsModal(side, posIndex) {
    const team = state.teams[side];
    const unit = team.heroes[posIndex];
    if (!unit) return;
    const hero = heroById.get(unit.heroId);
    if (!hero) return;
    const modal = openModal({
      title: '属性加点',
      subtitle: `${hero.name} · Lv.${unit.level} · ${hero.sex === '女' ? '女性武将（每档 15 点）' : '男性武将（每档 10 点）'} · 红度 ${clampInt(unit.redStar, 0, 5, 5)}`,
      bodyHtml: '<div data-points-panel></div>',
      footHtml: '<button type="button" class="btn tiny ghost" data-points-reset>重置加点</button><span class="spacer"></span><button type="button" class="btn tiny primary" data-modal-close>完成</button>'
    });
    if (!modal) return;
    const panel = modal.querySelector('[data-points-panel]');
    const growthBest = POINT_STATS.slice().sort((a, b) => statGrow(hero, b) - statGrow(hero, a))[0];
    function draw() {
      const pool = unitPointPool(unit, hero);
      const used = unitAllocTotal(unit);
      const left = Math.max(0, pool - used);
      const red = clampInt(unit.redStar, 0, 5, 5);
      const rows = POINT_STATS.map(k => {
        const base = statAt(hero, k, unit.level);
        const add = Number(unit.alloc && unit.alloc[k]) || 0;
        return `<div class="point-row">
          <span class="point-name">${STAT_NAMES[k]}</span>
          <span class="point-base">${base}</span>
          <span class="point-add"><input class="point-input" type="number" inputmode="numeric" min="0" max="${add + left}" step="1" value="${add}" data-pt-input="${k}" autocomplete="off"></span>
          <span class="point-total" data-pt-total="${k}">${base + add}</span>
          <span class="point-ops">
            <button type="button" class="mini-icon" data-pt="${k}" data-delta="-1" ${add <= 0 ? 'disabled' : ''}>−</button>
            <button type="button" class="mini-icon" data-pt="${k}" data-delta="1" ${left <= 0 ? 'disabled' : ''}>＋</button>
            <button type="button" class="mini-chip" data-pt-fill="${k}" ${left <= 0 ? 'disabled' : ''} title="把剩余 ${left} 点全部加到${STAT_NAMES[k]}">补满</button>
          </span>
        </div>`;
      }).join('');
      panel.innerHTML = `
        <div class="points-summary">
          <div><span>可用点数</span><b data-sum="pool">${pool}</b></div>
          <div><span>已分配</span><b data-sum="used">${used}</b></div>
          <div><span>剩余</span><b data-sum="left" class="${left > 0 ? 'has-left' : ''}">${left}</b></div>
        </div>
        <div class="points-red">
          <span>红度</span>
          <button type="button" class="mini-icon" data-redstar="-1" ${red <= 0 ? 'disabled' : ''}>−</button>
          <b>${red}</b>
          <button type="button" class="mini-icon" data-redstar="1" ${red >= 5 ? 'disabled' : ''}>＋</button>
          <small>每 1 红度提供 10 点自由属性</small>
        </div>
        <div class="points-quick">
          <span>快速分配</span>
          <button type="button" class="mini-chip" data-pt-even ${left <= 0 ? 'disabled' : ''}>剩余均分</button>
          <button type="button" class="mini-chip" data-pt-fill="${growthBest}" ${left <= 0 ? 'disabled' : ''}>全加${STAT_NAMES[growthBest]}（成长最高）</button>
          <span class="points-quick-tip">也可以直接在上面的「加点」框里输入数字</span>
        </div>
        <div class="points-head"><span class="point-name">属性</span><span class="point-base">基础</span><span class="point-add">加点</span><span class="point-total">合计</span><span></span></div>
        ${rows}
        <p class="points-note">10 / 20 / 30 / 40 / 50 级各获得 10 点自由属性，女性武将每档 15 点。属性加点会实时计入推演。</p>`;
    }
    draw();
    /* 输入后只做局部刷新，保持光标不跳；失焦/回车时再归一化重绘 */
    function refreshSummary() {
      const pool = unitPointPool(unit, hero);
      const used = unitAllocTotal(unit);
      const left = Math.max(0, pool - used);
      const setB = (key, val, warn) => {
        const el = panel.querySelector(`[data-sum="${key}"]`);
        if (!el) return;
        el.textContent = val;
        if (key === 'left') el.classList.toggle('has-left', !!warn);
      };
      setB('pool', pool); setB('used', used); setB('left', left, left > 0);
      for (const k of POINT_STATS) {
        const inp = panel.querySelector(`[data-pt-input="${k}"]`);
        const add = Number(unit.alloc && unit.alloc[k]) || 0;
        if (inp) inp.max = String(add + left);
        const total = panel.querySelector(`[data-pt-total="${k}"]`);
        if (total) total.textContent = statAt(hero, k, unit.level) + add;
      }
      for (const btn of panel.querySelectorAll('[data-pt-fill]')) btn.disabled = left <= 0;
      for (const btn of panel.querySelectorAll('[data-pt-even]')) btn.disabled = left <= 0;
    }
    function setAlloc(k, val) {
      const pool = unitPointPool(unit, hero);
      const cur = Number(unit.alloc && unit.alloc[k]) || 0;
      const maxAdd = cur + Math.max(0, pool - unitAllocTotal(unit));
      const next = clampInt(val, 0, maxAdd, maxAdd);
      unit.alloc = Object.assign({}, unit.alloc, { [k]: next });
      saveState();
      return next;
    }
    modal.addEventListener('input', ev => {
      const inp = ev.target.closest('[data-pt-input]');
      if (!inp) return;
      const k = inp.dataset.ptInput;
      const raw = String(inp.value).replace(/[^\d]/g, '');
      const v = raw === '' ? 0 : Number(raw);
      const pool = unitPointPool(unit, hero);
      const cur = Number(unit.alloc && unit.alloc[k]) || 0;
      const maxAdd = cur + Math.max(0, pool - unitAllocTotal(unit));
      if (!Number.isFinite(v) || v < 0 || v > maxAdd) { inp.classList.add('invalid'); return; }
      inp.classList.remove('invalid');
      unit.alloc = Object.assign({}, unit.alloc, { [k]: v });
      saveState();
      refreshSummary();
      renderSetup();
    });
    modal.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter') return;
      const inp = ev.target.closest('[data-pt-input]');
      if (!inp) return;
      ev.preventDefault();
      inp.blur(); // 触发 change，按上限归一化
    });
    modal.addEventListener('change', ev => {
      const inp = ev.target.closest('[data-pt-input]');
      if (!inp) return;
      setAlloc(inp.dataset.ptInput, Number(String(inp.value).replace(/[^\d]/g, '')) || 0);
      draw(); renderSetup();
    });
    modal.addEventListener('click', ev => {
      const fill = ev.target.closest('[data-pt-fill]');
      if (fill) {
        const k = fill.dataset.ptFill;
        const pool = unitPointPool(unit, hero);
        const cur = Number(unit.alloc && unit.alloc[k]) || 0;
        setAlloc(k, cur + Math.max(0, pool - unitAllocTotal(unit)));
        draw(); renderSetup();
        return;
      }
      if (ev.target.closest('[data-pt-even]')) {
        const pool = unitPointPool(unit, hero);
        let left = Math.max(0, pool - unitAllocTotal(unit));
        if (!left) return;
        const alloc = Object.assign({}, unit.alloc);
        let i = 0;
        while (left > 0) {
          const k = POINT_STATS[i % POINT_STATS.length];
          alloc[k] = (Number(alloc[k]) || 0) + 1;
          left -= 1; i += 1;
        }
        unit.alloc = alloc;
        saveState(); draw(); renderSetup();
        return;
      }
      const pt = ev.target.closest('[data-pt]');
      if (pt) {
        const k = pt.dataset.pt;
        const delta = Number(pt.dataset.delta) || 0;
        const pool = unitPointPool(unit, hero);
        const cur = Number(unit.alloc && unit.alloc[k]) || 0;
        const next = cur + delta;
        if (next < 0 || unitAllocTotal(unit) + delta > pool) return;
        unit.alloc = Object.assign({}, unit.alloc, { [k]: next });
        saveState(); draw(); renderSetup();
        return;
      }
      const red = ev.target.closest('[data-redstar]');
      if (red) {
        const next = clampInt((Number(unit.redStar) || 0) + Number(red.dataset.redstar), 0, 5, 5);
        const pool = unitPointPool(Object.assign({}, unit, { redStar: next }), hero);
        const used = unitAllocTotal(unit);
        if (used > pool) return;
        unit.redStar = next;
        saveState(); draw(); renderSetup();
        return;
      }
      if (ev.target.closest('[data-points-reset]')) {
        unit.alloc = {};
        saveState(); draw(); renderSetup();
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * 同盟战报导入：整队导入守方，战法默认满级，自由属性按红度获得
   * ------------------------------------------------------------------ */
  function findHeroForReport(name) {
    const raw = String(name || '').trim().split('|')[0];
    if (!raw) return null;
    const exact = DATA.heroes.find(h => h.name === raw);
    if (exact) return exact;
    const norm = raw.replace(/[\s·・]/g, '');
    return DATA.heroes.find(h => {
      const n = String(h.name || '').replace(/[\s·・]/g, '');
      return n === norm || (n.length > 2 && norm.length > 2 && (n.includes(norm) || norm.includes(n)));
    }) || null;
  }
  function reportPositionIndex(posName) {
    const s = String(posName || '');
    if (s.includes('大营')) return 2;
    if (s.includes('中军')) return 1;
    if (s.includes('前锋')) return 0;
    return -1;
  }
  function reportTroopSystem(row) {
    const parts = String((row && row.name) || '').split('|');
    return parts.length > 1 ? parts[1].trim() : '';
  }
  /* 数据获取的 attrName 形如「筹算|造成策略伤害的武将，主战法发动率提升10%」，
   * 只有高档宝物才有第四词条；按数值反查档位，把实战词条复刻进模拟。 */
  function fourthAffixFromReport(row) {
    const raw = String((row && row.attrName) || '');
    if (!raw) return null;
    const parts = raw.split('|');
    const name = String(parts[0] || '').trim();
    if (!name) return null;
    const desc = parts.slice(1).join('|').replace(/[，,、\s]/g, '');
    const affix = treasureFourthPool.find(a => a.name === name) ||
      treasureFourthPool.find(a => a.name && name.indexOf(a.name) >= 0) ||
      /* 数据获取词条名与档位总表用字不一致（如「坚忍」＝表里的「沉稳」），按说明文字兜底匹配 */
      (desc ? treasureFourthPool.find(a => a.desc && desc.indexOf(String(a.desc).replace(/[，,、\s]/g, '')) === 0) : null) ||
      null;
    if (!affix) return null;
    const m = /(-?\d+(?:\.\d+)?)\s*%?\s*$/.exec(String(parts[parts.length - 1] || ''));
    let tier = null;
    if (m && Array.isArray(affix.values)) {
      const val = Number(m[1]);
      for (let i = 0; i < affix.values.length; i++) {
        const v = Number(affix.values[i]);
        if (Number.isFinite(v) && Math.abs(v - val) < 0.51) { tier = treasureTierColumns[i]; break; }
      }
    }
    return { id: affix.id, tier: normalizeFourthTier(affix, tier), name: affix.name, reportName: name };
  }
  /* 战报属性表口径：attr_add = grow*(等级-1) + 加点（不含初始属性），
   * 减掉表内成长就还原出玩家这队武将的真实加点。攻城不能加点，所以只取四维。 */
  const REPORT_GROW_KEY = { attack: 'attGrow', def: 'defGrow', ruse: 'ruseGrow', speed: 'speedGrow', siege: 'siegeGrow' };
  function allocFromReport(row, hero, level) {
    const attrs = row && row.attrs;
    if (!attrs || typeof attrs !== 'object' || !hero) return null;
    const out = {};
    let hit = 0;
    POINT_STATS.forEach(k => {
      const v = Number(attrs[k]);
      const grow = Number(hero[REPORT_GROW_KEY[k]]);
      if (!Number.isFinite(v) || !Number.isFinite(grow)) return;
      /* 不做整数化：引擎算的是 roundHalf(base + grow*(等级-1) + alloc)，
       * 直接按原值回灌，模拟侧面板就等于战报里的真实总属性。 */
      const pts = Math.round((v - grow * (level - 1)) * 100) / 100;
      if (pts > 0.05) { out[k] = pts; hit++; }
    });
    return hit ? out : null;
  }

  function unitFromReport(row, opts) {
    /* 战报每个武将带卡片编号、每个战法带战法编号：同名不同品质变体（张绣 R/SR、马岱两种）
       自带战法并不一样，按编号取才不会复刻错战法；编号取不到或名字对不上才回退按名字找。 */
    const flat = s => String(s || '').replace(/[\s·・]/g, '');
    const byId = heroById.get(Number(row.id));
    const hero = (byId && flat(byId.name) === flat(String(row.name || '').split('|')[0]))
      ? byId : findHeroForReport(row.name);
    if (!hero) return null;
    const troops = clampInt(row.fullSoldier || row.curSoldier, 1, 30000, 10000);
    let troopType = (hero.availTroops && hero.availTroops[0]) ||
      (DATA.advancedTroops.find(t => t.system === hero.system) || {}).name || '';
    const realTroopSystem = reportTroopSystem(row);
    let realTroopMatched = false;
    /* 战报的武将名带「武将|兵种|势力」，比对时按实测兵种走，避免猜错兵种导致 30% 克制偏差 */
    if (opts && opts.realTroop) {
      /* 数据获取还原出的兵种名是权威值，能直接对上兵种表就优先用它 */
      const fromPacket = row.troopName && DATA.advancedTroops.find(t => t.name === row.troopName);
      if (fromPacket) {
        troopType = fromPacket.name;
        realTroopMatched = true;
      } else if (realTroopSystem) {
        const exact = DATA.advancedTroops.find(t => t.system === realTroopSystem) ||
          DATA.advancedTroops.find(t => t.name && t.name.includes(realTroopSystem));
        if (exact) { troopType = exact.name; realTroopMatched = true; }
      }
    }
    const reportLevel = clampInt(row.level, 1, 50, 40);
    const reportAlloc = (opts && opts.realAlloc) ? allocFromReport(row, hero, reportLevel) : null;
    const sys = (troopByName.get(troopType) || {}).system || hero.system;
    const traits = traitOptionsFor(sys).slice(0, 2).map(t => t.name);
    while (traits.length < 2) traits.push('');
    /* 战法等级复刻：1 级只有满级一半的数值，不复刻会让模拟侧系统性偏高 */
    const lvOf = v => { const n = Math.round(Number(v)); return n >= 1 && n <= 10 ? n : null; };
    /* 名字与等级必须成对取：战报里 AI 部队只有两个战法（第三槽为 null），
       先过滤名字再按下标取等级会让剩下的战法继承被丢掉那格的等级。
       也不能按「名字里含无」过滤——百战无怯、兵无常势、无心恋战都是真实战法名。 */
    const skillPairs = [{ id: row.skill2Id, name: row.skill2Name, lv: row.skill2Lv },
      { id: row.skill3Id, name: row.skill3Name, lv: row.skill3Lv }]
      .map(s => ({
        id: Number(s.id) || 0,
        name: String(s.name == null ? '' : s.name).split('|')[0].trim(),
        lv: lvOf(s.lv)
      }))
      .filter(s => s.id || (s.name && s.name !== '无' && !/未知/.test(s.name)));
    const tacticIds = [null, null];
    const tacticLevels = {};
    skillPairs.forEach((s, i) => {
      const t = (s.id && tacticById.get(s.id)) || findTacticByName(s.name);
      if (!t || t.id === hero.tacticId) return;
      tacticIds[i] = t.id;
      if (s.lv != null) tacticLevels[t.id] = s.lv;
    });
    const mainLevel = lvOf(row.skill1Lv);
    const tr = row.gearName && !/无/.test(row.gearName)
      ? DATA.treasures.find(t => t.name === String(row.gearName).split('|')[0]) : null;
    const fourth = fourthAffixFromReport(row);
    return {
      heroId: hero.id,
      level: reportLevel,
      troops,
      position: '',
      troopType,
      traits,
      tacticIds,
      tacticLevels,
      mainTacticLevel: mainLevel,
      treasureId: tr ? tr.id : null,
      treasureLevel: clampInt(row.gearLevel, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL),
      treasureUpgrades: defaultTreasureUpgrades(treasureAffixCount(tr)),
      treasureFourth: fourth ? fourth.id : null,
      treasureFourthTier: fourth ? fourth.tier : null,
      fourthFromReport: !!fourth,
      fourthReportName: fourth ? fourth.reportName : null,
      redStar: clampInt(row.a1, 0, 5, 5),
      fromReport: true,
      reportTroop: realTroopSystem,
      packetTroop: row.troopName || '',
      troopFromReport: realTroopMatched,
      alloc: reportAlloc || {},
      allocFromReport: !!reportAlloc
    };
  }
  function buildImportedTeam(side, src) {
    const team = emptyTeam(src.name || (side === 'A' ? '攻方' : '守方'));
    const units = Array.isArray(src.units) ? src.units : [];
    const rows = Array.isArray(src.heroes) ? src.heroes : [];
    let placed = 0;
    const putUnit = (unit, preferIdx, i) => {
      if (!unit) return;
      let idx = preferIdx >= 0 ? preferIdx : ([2, 1, 0][i] != null ? [2, 1, 0][i] : i);
      if (team.heroes[idx]) {
        const free = [2, 1, 0].find(p => !team.heroes[p]);
        if (free == null) return;
        idx = free;
      }
      unit.position = POS_KEYS[idx];
      team.heroes[idx] = unit;
      placed++;
    };
    if (units.length) {
      /* 平台下发的标准快照：位置/兵种/战法等级/加点都是战报还原值 */
      units.forEach((u, i) => putUnit(unitFromCanonical(u, i), POS_KEYS.indexOf(String(u.position || '')), i));
    } else {
      rows.forEach((row, i) => putUnit(unitFromReport(row, { realTroop: true, realAlloc: true }),
        reportPositionIndex(row.posName), i));
    }
    return { team, placed };
  }
  function importTeam(payload) {
    if (!payload) return;
    if (payload.token) {
      if (window.__lastImportToken === payload.token) return;
      window.__lastImportToken = payload.token;
    }
    if (payload.teams && typeof payload.teams === 'object') {
      let total = 0;
      ['A', 'B'].forEach(side => {
        const src = payload.teams[side];
        if (!src) return;
        const { team, placed } = buildImportedTeam(side, src);
        if (!placed) return;
        state.teams[side] = team;
        total += placed;
      });
      if (!total) {
        toast('未能匹配到导入阵容中的武将', 'bad');
        return;
      }
      saveState();
      switchPage('setup');
      renderSetup();
      toast(`已按战报还原攻守双方共 ${total} 名武将（兵种/战法等级/加点）`, 'good');
      return;
    }
    const src = payload.team || (payload.units || payload.heroes
      ? { name: payload.name, units: payload.units, heroes: payload.heroes } : null);
    if (!src) return;
    const side = payload.side === 'A' ? 'A' : 'B';
    const { team, placed } = buildImportedTeam(side, src);
    if (!placed) {
      toast('未能匹配到战报中的武将', 'bad');
      return;
    }
    state.teams[side] = team;
    saveState();
    switchPage('setup');
    renderSetup();
    toast(`已按战报还原 ${placed} 名武将到${side === 'A' ? '攻方' : '守方'}（兵种/战法等级/加点）`, 'good');
  }
  window.addEventListener('message', ev => {
    const msg = ev.data;
    if (msg && msg.type === 'stzb-import-team') {
      try { localStorage.removeItem('stzbPendingImport'); } catch (err) {}
      importTeam(msg.payload);
    }
  });

  function openHeroPicker(side, posIndex) {
    const team = state.teams[side];
    const current = team.heroes[posIndex];
    const local = {
      q: '', country: 'all', system: 'all', quality: 'all', limit: 120,
      used: usedHeroIds(side, posIndex),
      currentId: current ? current.heroId : null
    };
    const countryItems = [['all', '全部']].concat(COUNTRY_ORDER.map(c => [c, c]));
    const systemItems = [['all', '全部']].concat(SYSTEM_ORDER.map(s => [s, systemName(s)]));
    const qualityItems = [['all', '全部'], ['4-SR', heroQualityStars('4-SR')], ['3-R', heroQualityStars('3-R')], ['2-UC', heroQualityStars('2-UC')]];
    const modal = openModal({
      title: '选择武将',
      subtitle: `${team.name} · ${POS_NAMES[POS_KEYS[posIndex]]} · 全量 ${DATA.heroes.length} 位`,
      bodyHtml: `<div class="picker-toolbar">
        <div class="picker-search"><input type="search" placeholder="搜索武将名、阵营、自带战法" value=""></div>
        <div class="filter-rows">
          ${pickerChipRow('阵营', 'country', countryItems, local)}
          ${pickerChipRow('兵系', 'system', systemItems, local)}
          ${pickerChipRow('品质', 'quality', qualityItems, local)}
        </div>
      </div>
      <div class="pick-grid" data-pick-grid></div>
      <div data-pick-more></div>`,
      footHtml: '<span id="pickerCount">—</span><span class="spacer"></span><span>点击武将卡片即可上阵</span>'
    });
    if (!modal) return;
    const grid = modal.querySelector('[data-pick-grid]');
    const moreWrap = modal.querySelector('[data-pick-more]');
    const count = modal.querySelector('#pickerCount');
    function filtered() {
      const q = local.q.toLowerCase();
      return DATA.heroes.filter(h => {
        if (local.country !== 'all' && h.country !== local.country) return false;
        if (local.system !== 'all' && h.system !== local.system) return false;
        if (local.quality !== 'all' && h.quality !== local.quality) return false;
        if (!q) return true;
        return (h.name + ' ' + h.uniqueName + ' ' + h.country + ' ' + h.tacticName + ' ' + (h.groupName || '')).toLowerCase().includes(q);
      }).sort((a, b) =>
        (QUALITY_HERO_RANK[b.quality] || 0) - (QUALITY_HERO_RANK[a.quality] || 0) ||
        (b.cost || 0) - (a.cost || 0) ||
        a.name.localeCompare(b.name, 'zh')
      );
    }
    function refresh() {
      const list = filtered();
      grid.innerHTML = list.slice(0, local.limit).map(h => heroPickCard(h, local)).join('') ||
        '<div class="detail-empty" style="grid-column:1/-1;padding:20px;text-align:center">没有符合条件的武将</div>';
      moreWrap.innerHTML = list.length > local.limit
        ? `<button type="button" class="load-more" data-pick-more>显示更多（剩余 ${list.length - local.limit} 位）</button>` : '';
      count.textContent = `共 ${list.length} 位武将`;
      modal.querySelectorAll('[data-pick-filter]').forEach(btn => {
        btn.classList.toggle('active', local[btn.dataset.pickFilter] === btn.dataset.v);
      });
    }
    modal.addEventListener('click', ev => {
      const chip = ev.target.closest('[data-pick-filter]');
      if (chip) { local[chip.dataset.pickFilter] = chip.dataset.v; local.limit = 120; refresh(); return; }
      if (ev.target.closest('[data-pick-more]')) { local.limit += 120; refresh(); return; }
      const card = ev.target.closest('[data-pick-hero]');
      if (card && !card.disabled) {
        const hero = heroById.get(Number(card.dataset.pickHero));
        if (hero) assignHero(side, posIndex, hero);
      }
    });
    const search = modal.querySelector('.picker-search input');
    search.addEventListener('input', () => { local.q = search.value.trim(); local.limit = 120; refresh(); });
    refresh();
    setTimeout(() => search.focus(), 30);
  }

  function assignHero(side, posIndex, hero) {
    const team = state.teams[side];
    let unit = team.heroes[posIndex];
    if (unit && unit.heroId !== hero.id) {
      const old = heroById.get(unit.heroId);
      if (old) unit = null;
    }
    if (!unit || unit.heroId !== hero.id) unit = makeUnit(hero, posIndex);
    team.heroes[posIndex] = unit;
    saveState();
    closeModal();
    renderSetup();
    toast(`『${hero.name}』已编入${team.name} · ${POS_NAMES[POS_KEYS[posIndex]]}`, 'good');
  }

  function openTacticPicker(side, posIndex, slotIndex) {
    const team = state.teams[side];
    const unit = team.heroes[posIndex];
    if (!unit) return;
    const hero = heroById.get(unit.heroId);
    if (!hero) return;
    const currentId = unit.tacticIds[slotIndex];
    const used = teamLearnedTacticIds(side, posIndex, slotIndex);
    const sys = unitSystem(unit);
    const local = { q: '', kind: 'all', quality: 'all', limit: 120, currentId: currentId, used: used };
    const kindItems = [['all', '全部']].concat(TACTIC_KIND_ORDER.map(k => [k, kindLabel(k)]));
    const qualityItems = [['all', '全部'], ['S', 'S'], ['A', 'A'], ['B', 'B'], ['C', 'C'], ['D', 'D']];
    const modal = openModal({
      title: '选择学习战法',
      subtitle: `${hero.name} · 学习战法${slotIndex + 1} · 全量 ${DATA.tactics.length} 个 · 含其他武将主战法`,
      bodyHtml: `<div class="picker-toolbar">
        <div class="picker-search"><input type="search" placeholder="搜索战法名、描述、效果标签" value=""></div>
        <div class="filter-rows">
          ${pickerChipRow('类型', 'kind', kindItems, local)}
          ${pickerChipRow('品质', 'quality', qualityItems, local)}
        </div>
      </div>
      <div class="pick-grid" data-pick-grid></div>
      <div data-pick-more></div>`,
      footHtml: '<button type="button" class="btn tiny ghost" data-picker-clear>清除该战法</button><span class="spacer"></span><span id="pickerCount">—</span>'
    });
    if (!modal) return;
    const grid = modal.querySelector('[data-pick-grid]');
    const moreWrap = modal.querySelector('[data-pick-more]');
    const count = modal.querySelector('#pickerCount');
    function filtered() {
      const q = local.q.toLowerCase();
      return DATA.tactics.filter(t => {
        if (t.id === hero.tacticId) return false;
        if (!mainTacticIds.has(t.id) && !tacticFitsSystem(t, sys)) return false;
        if (local.kind !== 'all' && t.kind !== local.kind) return false;
        if (local.quality !== 'all' && t.quality !== local.quality) return false;
        if (!q) return true;
        return (t.name + ' ' + (t.rawDesc || '') + ' ' + (t.effectTags || '') + ' ' + (t.soldierType || '')).toLowerCase().includes(q);
      }).sort((a, b) =>
        (QUALITY_TACTIC_RANK[b.quality] || 0) - (QUALITY_TACTIC_RANK[a.quality] || 0) ||
        a.name.localeCompare(b.name, 'zh')
      );
    }
    function tacticalCard(t) {
      const disabled = local.used.has(t.id) && t.id !== local.currentId;
      const current = t.id === local.currentId;
      const isMain = mainTacticIds.has(t.id);
      return `<button type="button" class="pick-card tactic-pick ${disabled ? 'disabled' : ''} ${current ? 'current' : ''}"
        data-pick-tactic="${t.id}" ${disabled ? 'disabled' : ''}>
        <span class="tp-head">
          <span class="tp-name">${esc(t.name)}</span>
          ${isMain ? '<span class="tp-main">主战法</span>' : ''}
          <span class="kind-chip ${esc(t.kind)}">${esc(kindLabel(t.kind))}</span>
          <i class="q-badge ${tacticQualityClass(t.quality)}">${esc(t.quality)}</i>
        </span>
        <span class="tp-meta">发动率 ${esc(tacticProbText(t))} · ${esc(t.targetType || '')}${t.soldierType ? ' · ' + esc(t.soldierType) : ''}</span>
        <span class="tp-desc">${esc(t.rawDesc || '')}</span>
        ${disabled ? '<span class="pick-mark">队内已用</span>' : current ? '<span class="pick-mark">当前</span>' : ''}
      </button>`;
    }
    function refresh() {
      const list = filtered();
      grid.innerHTML = list.slice(0, local.limit).map(tacticalCard).join('') ||
        '<div class="detail-empty" style="grid-column:1/-1;padding:20px;text-align:center">没有符合条件的战法</div>';
      moreWrap.innerHTML = list.length > local.limit
        ? `<button type="button" class="load-more" data-pick-more>显示更多（剩余 ${list.length - local.limit} 个）</button>` : '';
      count.textContent = `共 ${list.length} 个战法`;
      modal.querySelectorAll('[data-pick-filter]').forEach(btn => {
        btn.classList.toggle('active', local[btn.dataset.pickFilter] === btn.dataset.v);
      });
    }
    modal.addEventListener('click', ev => {
      const chip = ev.target.closest('[data-pick-filter]');
      if (chip) { local[chip.dataset.pickFilter] = chip.dataset.v; local.limit = 120; refresh(); return; }
      if (ev.target.closest('[data-pick-more]')) { local.limit += 120; refresh(); return; }
      if (ev.target.closest('[data-picker-clear]')) {
        unit.tacticIds[slotIndex] = null;
        saveState(); closeModal(); renderSetup();
        toast('已清除该学习战法');
        return;
      }
      const card = ev.target.closest('[data-pick-tactic]');
      if (card && !card.disabled) {
        const t = tacticById.get(Number(card.dataset.pickTactic));
        if (t) {
          unit.tacticIds[slotIndex] = t.id;
          saveState(); closeModal(); renderSetup();
          toast(`已为『${hero.name}』配置【${t.name}】`, 'good');
        }
      }
    });
    const search = modal.querySelector('.picker-search input');
    search.addEventListener('input', () => { local.q = search.value.trim(); local.limit = 120; refresh(); });
    refresh();
    setTimeout(() => search.focus(), 30);
  }

  function openTreasurePicker(side, posIndex) {
    const team = state.teams[side];
    const unit = team.heroes[posIndex];
    if (!unit) return;
    const hero = heroById.get(unit.heroId);
    if (!hero) return;
    const currentTr = treasureById.get(unit.treasureId);
    const currentFourthAffix = treasureFourthAffix(unit.treasureFourth);
    const local = {
      q: '', quality: 'all', type: 'all', limit: 120,
      currentId: currentTr ? currentTr.id : null,
      selectedId: currentTr ? currentTr.id : null,
      level: clampInt(unit.treasureLevel, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL),
      upgrades: normalizeTreasureUpgrades(unit.treasureUpgrades, treasureAffixCount(currentTr)),
      fourth: currentFourthAffix ? currentFourthAffix.id : null,
      fourthTier: currentFourthAffix ? normalizeFourthTier(currentFourthAffix, unit.treasureFourthTier) : null,
      fourthQ: '', fourthLimit: 40
    };
    const qualityItems = [['all', '全部']].concat(TREASURE_QUALITY_ORDER.map(q => [q, q]));
    const types = [...new Set(DATA.treasures.map(t => t.type))];
    const typeItems = [['all', '全部']].concat(types.map(t => [t, t]));
    const modal = openModal({
      title: '宝物与强化',
      subtitle: `${hero.name} · 共 ${DATA.treasures.length} 件宝物`,
      bodyHtml: `<div class="picker-toolbar">
        <div class="picker-search"><input type="search" placeholder="搜索宝物名、技能、描述" value=""></div>
        <div class="filter-rows">
          ${pickerChipRow('品质', 'quality', qualityItems, local)}
          ${pickerChipRow('类型', 'type', typeItems, local)}
        </div>
      </div>
      <div class="treasure-workbench" data-tc-workbench></div>
      <div class="pick-grid" data-pick-grid></div>
      <div data-pick-more></div>`,
      footHtml: '<button type="button" class="btn tiny ghost" data-picker-clear>不携带宝物</button><span class="spacer"></span><span id="pickerCount">—</span><button type="button" class="btn tiny primary" data-picker-confirm disabled>装备此宝物</button>'
    });
    if (!modal) return;
    const grid = modal.querySelector('[data-pick-grid]');
    const moreWrap = modal.querySelector('[data-pick-more]');
    const workbench = modal.querySelector('[data-tc-workbench]');
    const count = modal.querySelector('#pickerCount');
    const confirmBtn = modal.querySelector('[data-picker-confirm]');
    const sortedFourthPool = treasureFourthPool;
    function filteredFourth() {
      const q = local.fourthQ.trim().toLowerCase();
      if (!q) return sortedFourthPool;
      return sortedFourthPool.filter(a => {
        const tier = treasureTierOf(a.name);
        const values = (a.values || []).map(v => v == null ? '' : v + (a.suffix || '')).join(' ');
        return (a.name + ' ' + (a.desc || '') + ' ' + a.group + ' ' + (tier ? tier.group : '') + ' ' + values).toLowerCase().includes(q);
      });
    }
    function fourthItemHtml(a) {
      const tier = treasureTierOf(a.name);
      const range = tier ? treasureTierRangeText(tier) : '';
      return `<button type="button" class="tc-fourth-item ${local.fourth === a.id ? 'active' : ''}" data-tc-fourth-pick="${a.id}">
        <span class="tci-main">
          <b>${esc(a.name)}</b>
          <em>${esc(a.group)}</em>
        </span>
        <span class="tci-desc">${esc(a.desc)}</span>
        <span class="tci-range">${range ? '档位 ' + esc(range) : ''}</span>
      </button>`;
    }
    function fourthCountLabel() {
      const n = filteredFourth().length;
      return local.fourthQ.trim() ? `匹配 ${n} 条` : `共 ${n} 条`;
    }
    function fourthListHtml() {
      const list = filteredFourth();
      const rows = list.slice(0, local.fourthLimit).map(fourthItemHtml).join('')
        || '<div class="detail-empty tc-fourth-empty">没有符合条件的词条</div>';
      const more = list.length > local.fourthLimit
        ? `<button type="button" class="load-more" data-tc-fourth-more>显示更多（剩余 ${list.length - local.fourthLimit} 条）</button>` : '';
      return rows + more;
    }
    const slotMarks = ['①', '②', '③', '④'];

    function selectedTreasure() { return treasureById.get(local.selectedId); }
    function bonusInfo(tr) {
      const level = clampInt(local.level, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL);
      const affixCount = treasureAffixCount(tr);
      const high = Math.max(0, level - 5);
      let firstExtra = 0, secondExtra = 0;
      for (let i = 0; i < high; i++) {
        if (affixCount < 2 || local.upgrades[i] === 'first') firstExtra++;
        else secondExtra++;
      }
      return { level, affixCount, high, firstBonus: Math.min(level, 5) + firstExtra, secondBonus: secondExtra };
    }
    function affixRow(slot, name, desc, state, tone) {
      return `<div class="tc-affix ${tone || ''}">
        <span class="tc-affix-slot">${slotMarks[slot - 1]}</span>
        <span class="tc-affix-main"><b>${esc(name)}</b><small>${esc(desc || '该词条以宝物描述为准')}</small></span>
        <span class="tc-affix-state">${esc(state)}</span>
      </div>`;
    }
    function workbenchHtml() {
      const tr = selectedTreasure();
      if (!tr) {
        return `<div class="tc-empty">
          <b>点击下方宝物卡片开始配置</b>
          <span>宝物默认强化+10；前5级强化第一条词条，6–10级可选择投入第一条或第二条，第三条与第四条在强化+10时生效。</span>
        </div>`;
      }
      const info = bonusInfo(tr);
      const names = tr.skillNames || [];
      const descs = tr.skillDescs || [];
      const levelOpts = Array.from({ length: TREASURE_MAX_LEVEL + 1 }, (_, lv) =>
        `<option value="${lv}" ${info.level === lv ? 'selected' : ''}>+${lv}${lv === 0 ? '（未强化）' : ''}</option>`
      ).join('');
      const dirButtons = TREASURE_UPGRADE_SLOTS.map((lv, i) => {
        const on = i < info.high;
        const firstOn = local.upgrades[i] === 'first' || info.affixCount < 2;
        return `<div class="tc-up-cell ${on ? 'on' : ''}">
          <span class="tc-up-level">${lv}级</span>
          <div class="tc-up-btns">
            <button type="button" class="tc-dir ${firstOn ? 'active' : ''}" data-tc-dir="first" data-tc-slot="${i}" title="投入第一条：${esc(names[0] || '无')}">①</button>
            <button type="button" class="tc-dir ${!firstOn ? 'active' : ''}" data-tc-dir="second" data-tc-slot="${i}" ${info.affixCount < 2 ? 'disabled' : ''} title="${info.affixCount < 2 ? '该宝物无第二词条' : '投入第二条：' + esc(names[1] || '')}">②</button>
          </div>
        </div>`;
      }).join('');
      const fourthAffix = treasureFourthAffix(local.fourth);
      const fourthTier = fourthAffix ? normalizeFourthTier(fourthAffix, local.fourthTier) : null;
      const fourthValue = fourthAffix ? treasureFourthValueText(fourthAffix, fourthTier) : '';
      const rows = [];
      rows.push(affixRow(1, names[0] || '第一词条', descs[0], info.firstBonus ? `×${(1 + info.firstBonus).toFixed(1)}` : '基础', 'is-on'));
      if (info.affixCount >= 2) {
        rows.push(affixRow(2, names[1] || '第二词条', descs[1], info.secondBonus ? `×${(1 + info.secondBonus).toFixed(1)}` : '基础', 'is-on'));
      } else {
        rows.push(`<div class="tc-affix is-off"><span class="tc-affix-slot">②</span><span class="tc-affix-main"><b>无第二词条</b><small>6–10级强化点自动投入第一条</small></span><span class="tc-affix-state">—</span></div>`);
      }
      if (info.affixCount >= 3) {
        const on = info.level >= 10;
        rows.push(affixRow(3, names[2] || '第三词条', descs[2], on ? '已生效' : '强化+10生效', on ? 'is-on' : 'is-off'));
      } else {
        rows.push(`<div class="tc-affix is-off"><span class="tc-affix-slot">③</span><span class="tc-affix-main"><b>该宝物无第三词条</b><small>稀有宝物固定携带第三条词条</small></span><span class="tc-affix-state">—</span></div>`);
      }
      if (fourthAffix) {
        const on = info.level >= 10;
        const desc = `${treasureTierShort(fourthTier)}${fourthValue ? ' · ' + fourthValue : ''} · ${fourthAffix.desc}`;
        rows.push(affixRow(4, fourthAffix.name, desc, on ? '已生效' : '强化+10生效', on ? 'is-on' : 'is-off'));
      } else {
        rows.push(`<div class="tc-affix is-off"><span class="tc-affix-slot">④</span><span class="tc-affix-main"><b>未选择第四词条</b><small>从下方 ${treasureFourthPool.length} 条档位总表词条中选择</small></span><span class="tc-affix-state">—</span></div>`);
      }
      return `<div class="tc-head">
        <div class="tc-title">${esc(tr.name)} <i class="q-badge ${treasureQualityClass(tr.quality)}">${esc(tr.quality)}</i>${tr.id === local.currentId ? '<span class="tc-current">当前装备</span>' : '<span class="tc-pending">待装备</span>'}</div>
        <div class="tc-bonus">第一条 +${info.firstBonus * 100}% · 第二条 +${info.secondBonus * 100}%</div>
      </div>
      <div class="tc-controls">
        <label class="tc-field"><span>强化等级</span><select data-tc-level>${levelOpts}</select></label>
      </div>
      <div class="tc-fourth-block">
        <div class="tc-fourth-head">
          <span class="tc-fourth-label">第四词条</span>
          <b class="tc-fourth-picked">${fourthAffix ? esc(fourthAffix.name) : '未选择'}</b>
          ${fourthAffix ? `<span class="tc-tier-pill ${treasureTierClass(fourthTier)}">${esc(treasureTierShort(fourthTier))}${fourthValue ? ' · ' + esc(fourthValue) : ''}</span>` : ''}
          <span class="tc-fourth-picked-desc">${fourthAffix ? esc(fourthAffix.desc) : `共 ${treasureFourthPool.length} 条可选（档位总表）`}</span>
          <button type="button" class="tc-fourth-clear" data-tc-fourth-clear ${fourthAffix ? '' : 'disabled'}>清除</button>
        </div>
        ${fourthAffix ? `<div class="tc-fourth-tiers">
          <span class="tc-tier-label">档位</span>
          ${treasureTierColumns.map((col, i) => {
            const value = fourthAffix.values[i];
            const on = fourthTier === col;
            return `<button type="button" class="tc-tier-chip ${treasureTierClass(col)} ${on ? 'active' : ''}" data-tc-fourth-tier="${esc(col)}" ${value == null ? 'disabled' : ''} title="${esc(treasureTierShort(col))}${value == null ? '：该词条无此档位' : '：' + fourthAffix.name + value + (fourthAffix.suffix || '')}">
              <span>${esc(treasureTierShort(col))}</span><b>${value == null ? '—' : esc(value + (fourthAffix.suffix || ''))}</b>
            </button>`;
          }).join('')}
          <span class="tc-tier-legend"><i class="tier-blue"></i>正常<i class="tier-blue-max"></i>蓝极<i class="tier-pink"></i>粉武<i class="tier-red"></i>红武</span>
        </div>` : ''}
        <div class="tc-fourth-search">
          <input type="search" data-tc-fourth-search placeholder="搜索词条名、效果、档位" value="${esc(local.fourthQ)}">
          <span class="tc-fourth-count" data-tc-fourth-count>${fourthCountLabel()}</span>
        </div>
        <div class="tc-fourth-list" data-tc-fourth-list>${fourthListHtml()}</div>
      </div>
      <div class="tc-upgrade-block">
        <div class="tc-upgrade-head"><span>6–10级升级方向</span><em>${info.affixCount >= 2 ? `① ${esc(names[0] || '第一条')} · ② ${esc(names[1] || '第二条')}` : '该宝物仅有第一条词条'}</em><span class="tc-quick"><button type="button" data-tc-all="first">全①</button><button type="button" data-tc-all="second" ${info.affixCount < 2 ? 'disabled' : ''}>全②</button></span></div>
        <div class="tc-upgrade-grid">${dirButtons}</div>
      </div>
      <div class="tc-summary">${rows.join('')}</div>`;
    }
    function syncCards() {
      grid.querySelectorAll('[data-pick-treasure]').forEach(card => {
        const id = Number(card.dataset.pickTreasure);
        card.classList.toggle('current', id === local.currentId);
        card.classList.toggle('pending', id === local.selectedId && id !== local.currentId);
      });
      if (confirmBtn) {
        confirmBtn.disabled = !local.selectedId;
        confirmBtn.textContent = local.selectedId && local.selectedId === local.currentId ? '保存配置' : '装备此宝物';
      }
    }
    function renderConfig() {
      const tr = selectedTreasure();
      if (tr) local.upgrades = normalizeTreasureUpgrades(local.upgrades, treasureAffixCount(tr));
      local.level = clampInt(local.level, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL);
      workbench.innerHTML = workbenchHtml();
      syncCards();
    }
    function renderConfigKeepingFourth() {
      const list = modal.querySelector('[data-tc-fourth-list]');
      const scrollTop = list ? list.scrollTop : 0;
      renderConfig();
      const nextList = modal.querySelector('[data-tc-fourth-list]');
      if (nextList) nextList.scrollTop = scrollTop;
    }
    function filtered() {
      const q = local.q.toLowerCase();
      return DATA.treasures.filter(t => {
        if (local.quality !== 'all' && t.quality !== local.quality) return false;
        if (local.type !== 'all' && t.type !== local.type) return false;
        if (!q) return true;
        return (t.name + ' ' + (t.skillDesc || '') + ' ' + (t.desc || '') + ' ' + (t.skillNames || []).join(' ')).toLowerCase().includes(q);
      }).sort((a, b) =>
        (QUALITY_TREASURE_RANK[b.quality] || 0) - (QUALITY_TREASURE_RANK[a.quality] || 0) ||
        a.name.localeCompare(b.name, 'zh')
      );
    }
    function card(t) {
      const current = t.id === local.currentId;
      const pending = t.id === local.selectedId && !current;
      return `<button type="button" class="pick-card ${current ? 'current' : ''} ${pending ? 'pending' : ''}" data-pick-treasure="${t.id}">
        <span class="pick-seal" style="background:linear-gradient(150deg,#c6a86b,#8f713a)">${esc(t.type ? t.type.slice(0, 1) : '宝')}</span>
        <span class="pick-main">
          <span class="pick-title">${esc(t.name)} <i class="q-badge ${treasureQualityClass(t.quality)}">${esc(t.quality)}</i></span>
          <span class="pick-sub">${esc(t.type || '其他')} · ${treasureAffixCount(t)} 条固定词条</span>
          <span class="pick-extra">${esc(t.skillDesc || '')}</span>
        </span>
        ${current ? '<span class="pick-mark">当前</span>' : pending ? '<span class="pick-mark">已选</span>' : ''}
      </button>`;
    }
    function refresh() {
      const list = filtered();
      grid.innerHTML = list.slice(0, local.limit).map(card).join('') ||
        '<div class="detail-empty" style="grid-column:1/-1;padding:20px;text-align:center">没有符合条件的宝物</div>';
      moreWrap.innerHTML = list.length > local.limit
        ? `<button type="button" class="load-more" data-pick-more>显示更多（剩余 ${list.length - local.limit} 件）</button>` : '';
      count.textContent = `共 ${list.length} 件宝物`;
      modal.querySelectorAll('[data-pick-filter]').forEach(btn => {
        btn.classList.toggle('active', local[btn.dataset.pickFilter] === btn.dataset.v);
      });
      syncCards();
    }
    modal.addEventListener('click', ev => {
      const chip = ev.target.closest('[data-pick-filter]');
      if (chip) { local[chip.dataset.pickFilter] = chip.dataset.v; local.limit = 120; refresh(); return; }
      if (ev.target.closest('[data-pick-more]')) { local.limit += 120; refresh(); return; }
      const dirBtn = ev.target.closest('[data-tc-dir]');
      if (dirBtn) {
        if (dirBtn.disabled) return;
        local.upgrades[Number(dirBtn.dataset.tcSlot)] = dirBtn.dataset.tcDir;
        renderConfig();
        return;
      }
      const allBtn = ev.target.closest('[data-tc-all]');
      if (allBtn) {
        if (allBtn.disabled) return;
        local.upgrades = Array.from({ length: 5 }, () => allBtn.dataset.tcAll);
        renderConfig();
        return;
      }
      const fourthPick = ev.target.closest('[data-tc-fourth-pick]');
      if (fourthPick) {
        const affix = treasureFourthAffix(fourthPick.dataset.tcFourthPick);
        local.fourth = affix ? affix.id : null;
        local.fourthTier = affix ? normalizeFourthTier(affix, local.fourthTier) : null;
        renderConfigKeepingFourth();
        return;
      }
      const fourthTierBtn = ev.target.closest('[data-tc-fourth-tier]');
      if (fourthTierBtn) {
        if (fourthTierBtn.disabled || !local.fourth) return;
        local.fourthTier = fourthTierBtn.dataset.tcFourthTier;
        renderConfigKeepingFourth();
        return;
      }
      if (ev.target.closest('[data-tc-fourth-more]')) {
        local.fourthLimit += 40;
        renderConfigKeepingFourth();
        return;
      }
      if (ev.target.closest('[data-tc-fourth-clear]')) {
        if (local.fourth == null) return;
        local.fourth = null;
        local.fourthTier = null;
        renderConfigKeepingFourth();
        return;
      }
      if (ev.target.closest('[data-picker-clear]')) {
        unit.treasureId = null;
        unit.treasureLevel = TREASURE_MAX_LEVEL;
        unit.treasureUpgrades = defaultTreasureUpgrades(0);
        unit.treasureFourth = null;
        unit.treasureFourthTier = null;
        saveState(); closeModal(); renderSetup();
        toast('已卸下宝物');
        return;
      }
      const tr = ev.target.closest('[data-pick-treasure]');
      if (tr) {
        const treasure = treasureById.get(Number(tr.dataset.pickTreasure));
        if (treasure) {
          local.selectedId = treasure.id;
          refresh();
          renderConfig();
        }
        return;
      }
      const confirmHit = ev.target.closest('[data-picker-confirm]');
      if (confirmHit) {
        const treasure = selectedTreasure();
        if (!treasure) return;
        unit.treasureId = treasure.id;
        unit.treasureLevel = clampInt(local.level, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL);
        unit.treasureUpgrades = normalizeTreasureUpgrades(local.upgrades, treasureAffixCount(treasure));
        const fourthAffix = treasureFourthAffix(local.fourth);
        unit.treasureFourth = fourthAffix ? fourthAffix.id : null;
        unit.treasureFourthTier = fourthAffix ? normalizeFourthTier(fourthAffix, local.fourthTier) : null;
        saveState(); closeModal(); renderSetup();
        toast(`『${hero.name}』已装备「${treasure.name}」${treasureLevelLabel(unit.treasureLevel)}`, 'good');
      }
    });
    modal.addEventListener('change', ev => {
      if (ev.target.matches('[data-tc-level]')) {
        local.level = clampInt(ev.target.value, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL);
        renderConfig();
      }
    });
    modal.addEventListener('input', ev => {
      if (!ev.target.matches('[data-tc-fourth-search]')) return;
      local.fourthQ = ev.target.value;
      local.fourthLimit = 40;
      const list = modal.querySelector('[data-tc-fourth-list]');
      if (list) list.innerHTML = fourthListHtml();
      const count = modal.querySelector('[data-tc-fourth-count]');
      if (count) count.textContent = fourthCountLabel();
    });
    const search = modal.querySelector('.picker-search input');
    search.addEventListener('input', () => { local.q = search.value.trim(); local.limit = 120; refresh(); });
    refresh();
    renderConfig();
    setTimeout(() => search.focus(), 30);
  }

  /* ------------------------------------------------------------------ *
   * 布阵交互
   * ------------------------------------------------------------------ */
  $('#page-setup').addEventListener('click', ev => {
    const moraleBtn = ev.target.closest('[data-morale]');
    if (moraleBtn) {
      const card = moraleBtn.closest('.team-card');
      if (!card) return;
      const team = state.teams[card.dataset.side];
      team.morale = Math.max(0, Math.min(200, (Number(team.morale) || 0) + Number(moraleBtn.dataset.morale)));
      saveState();
      renderSetup();
      return;
    }
    const act = ev.target.closest('[data-act]');
    if (act) {
      const card = act.closest('.team-card');
      if (!card) return;
      const side = card.dataset.side;
      const slotEl = act.closest('.hero-slot');
      const pos = slotEl ? Number(slotEl.dataset.pos) : -1;
      if (act.dataset.act === 'save-team') openSaveTeamModal(side);
      if (act.dataset.act === 'pick' || act.dataset.act === 'change') openHeroPicker(side, pos);
      if (act.dataset.act === 'clear') {
        state.teams[side].heroes[pos] = null;
        saveState(); renderSetup();
        toast('已移除该武将');
      }
      if (act.dataset.act === 'treasure') openTreasurePicker(side, pos);
      if (act.dataset.act === 'points') openPointsModal(side, pos);
      return;
    }
    const tacticBtn = ev.target.closest('.tactic-cell[data-slot]');
    if (tacticBtn) {
      const card = tacticBtn.closest('.team-card');
      const slotEl = tacticBtn.closest('.hero-slot');
      if (!card || !slotEl) return;
      openTacticPicker(card.dataset.side, Number(slotEl.dataset.pos), Number(tacticBtn.dataset.slot));
    }
  });

  $('#page-setup').addEventListener('input', ev => {
    const t = ev.target;
    if (t.dataset.role === 'teamName') {
      const card = t.closest('.team-card');
      if (card) {
        state.teams[card.dataset.side].name = t.value.slice(0, 12);
        saveState();
      }
    }
  });

  $('#page-setup').addEventListener('change', ev => {
    const t = ev.target;
    if (t.id === 'optRuns') {
      state.settings.runs = clampInt(t.value, 1, MAX_RUNS, 1);
      t.value = state.settings.runs;
      saveState();
      syncRunModeUI();
      return;
    }
    if (t.id === 'optSeed') {
      state.settings.seed = clampInt(t.value, 0, 4294967295, 12345);
      t.value = state.settings.seed;
      saveState();
      return;
    }
    if (t.id === 'optRounds') {
      state.settings.maxRounds = clampInt(t.value, 1, 8, 8);
      saveState();
      return;
    }
    if (t.id === 'optTerrain') {
      state.settings.terrain = t.value === 'city' ? 'city' : 'field';
      saveState();
      return;
    }
    const card = t.closest('.team-card');
    if (!card) return;
    const side = card.dataset.side;
    const team = state.teams[side];
    if (t.dataset.role === 'morale') {
      team.morale = clampInt(t.value, 0, 200, 100);
      t.value = team.morale;
      saveState();
      return;
    }
    if (t.dataset.facility) {
      const on = !!t.checked;
      const set = new Set(team.facilities);
      if (on) set.add(t.dataset.facility); else set.delete(t.dataset.facility);
      team.facilities = Array.from(set);
      saveState();
      renderSetup();
      return;
    }
    if (!t.dataset.field) return;
    const slotEl = t.closest('.hero-slot');
    if (!slotEl) return;
    const pos = Number(slotEl.dataset.pos);
    const unit = team.heroes[pos];
    if (!unit) return;
    const hero = heroById.get(unit.heroId);
    if (!hero) return;
    const field = t.dataset.field;
    if (field === 'level') {
      unit.level = clampInt(t.value, 1, 50, 40);
      t.value = unit.level;
    } else if (field === 'troops') {
      unit.troops = clampInt(t.value, 1, 30000, 10000);
      t.value = unit.troops;
    } else if (field === 'troopType') {
      unit.troopType = t.value;
      const td = troopByName.get(unit.troopType);
      const sys = td ? td.system : hero.system;
      const names = traitOptionsFor(sys).slice(0, 2).map(x => x.name);
      while (names.length < 2) names.push('');
      unit.traits = names;
    } else if (field === 'trait0' || field === 'trait1') {
      const idx = field === 'trait0' ? 0 : 1;
      const other = idx === 0 ? 1 : 0;
      unit.traits[idx] = t.value;
      if (t.value && unit.traits[other] === t.value) {
        unit.traits[other] = '';
        toast('同一武将不能携带两个相同特性');
      }
    }
    saveState();
    renderSetup();
  });

  $('#btnImport').addEventListener('click', openScreenshotImport);
  $('#btnArchives').addEventListener('click', openArchiveManager);
  $('#btnSample').addEventListener('click', () => {
    state = sampleState();
    saveState();
    renderSetup();
    toast('已载入示例阵容（曹彰 / 张春华 / 典韦 对阵 荀彧 / 郭嘉 / 田丰）', 'good');
  });
  $('#btnClear').addEventListener('click', () => {
    const hasHeroes = state.teams.A.heroes.some(Boolean) || state.teams.B.heroes.some(Boolean);
    if (hasHeroes && !window.confirm('清空双方当前阵容？')) return;
    state = freshState();
    saveState();
    renderSetup();
    toast('已清空双方阵容');
  });
  $('#btnRandom').addEventListener('click', randomizeBoth);

  function randomizeBoth() {
    const pool = DATA.heroes.slice();
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = pool[i]; pool[i] = pool[j]; pool[j] = t;
    }
    const six = pool.slice(0, 6);
    const next = freshState();
    next.settings = Object.assign({}, state.settings, { seed: Math.floor(Math.random() * 900000) + 1000 });
    ['A', 'B'].forEach((side, si) => {
      const team = next.teams[side];
      team.morale = 98 + Math.floor(Math.random() * 23);
      const heroes = six.slice(si * 3, si * 3 + 3);
      const mains = new Set(heroes.map(h => h.tacticId));
      const usedTactics = new Set(mains);
      const positions = [0, 1, 2];
      for (let i = positions.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = positions[i]; positions[i] = positions[j]; positions[j] = tmp;
      }
      heroes.forEach((hero, i) => {
        const pos = positions[i];
        const unit = makeUnit(hero, pos);
        unit.level = 40 + Math.floor(Math.random() * 6);
        unit.troops = 6000 + Math.floor(Math.random() * 4001);
        const tactics = [];
        let guard = 0;
        while (tactics.length < 2 && guard++ < 300) {
          const t = DATA.tactics[Math.floor(Math.random() * DATA.tactics.length)];
          if (!t || usedTactics.has(t.id)) continue;
          usedTactics.add(t.id);
          tactics.push(t.id);
        }
        while (tactics.length < 2) tactics.push(null);
        unit.tacticIds = tactics;
        if (Math.random() < 0.55) {
          const tr = DATA.treasures[Math.floor(Math.random() * DATA.treasures.length)];
          unit.treasureId = tr ? tr.id : null;
        }
        team.heroes[pos] = unit;
      });
    });
    state = next;
    saveState();
    renderSetup();
    toast('已随机生成双方阵容与随机种子', 'good');
  }

  /* ------------------------------------------------------------------ *
   * 战斗
   * ------------------------------------------------------------------ */
  function buildSideConfig(team, side) {
    const heroes = [];
    for (let i = 0; i < 3; i++) {
      const u = team.heroes[i];
      if (!u) continue;
      const fourthAffix = treasureFourthAffix(u.treasureFourth);
      heroes.push({
        heroId: u.heroId,
        level: clampInt(u.level, 1, 50, 40),
        troops: clampInt(u.troops, 1, 30000, 10000),
        position: POS_KEYS[i],
        troopType: u.troopType,
        traits: (u.traits || []).filter(Boolean).slice(0, 2),
        tacticIds: (u.tacticIds || []).filter(Boolean).slice(0, 2),
        mainTacticLevel: reportTacticLevel(u.mainTacticLevel),
        tacticLevels: reportTacticLevels(u.tacticLevels),
        treasureId: u.treasureId || undefined,
        treasureLevel: clampInt(u.treasureLevel, 0, TREASURE_MAX_LEVEL, TREASURE_MAX_LEVEL),
        treasureUpgrades: normalizeTreasureUpgrades(u.treasureUpgrades, treasureAffixCount(treasureById.get(u.treasureId))),
        treasureFourth: fourthAffix ? fourthAffix.id : null,
        treasureFourthTier: fourthAffix ? normalizeFourthTier(fourthAffix, u.treasureFourthTier) : null,
        alloc: POINT_STATS.reduce((a, k) => {
          a[k] = Math.max(0, Number(u.alloc && u.alloc[k]) || 0);
          return a;
        }, {})
      });
    }
    return {
      name: team.name || (side === 'A' ? '攻方' : '守方'),
      morale: clampInt(team.morale, 0, 200, 100),
      facilities: (team.facilities || DATA.facilities.map(f => f.id)).slice(),
      heroes: heroes
    };
  }
  function buildConfig() {
    return {
      attacker: buildSideConfig(state.teams.A, 'A'),
      defender: buildSideConfig(state.teams.B, 'B'),
      seed: clampInt(state.settings.seed, 0, 4294967295, 12345),
      maxRounds: clampInt(state.settings.maxRounds, 1, 8, 8),
      terrain: state.settings.terrain === 'city' ? 'city' : 'field'
    };
  }
  function updateBatchPreparing(threads) {
    const node = $('#validateMsg');
    if (node) node.innerHTML = `<span class="ok">批量模拟中</span> · 正在启动 ${threads} 个并行线程…`;
    const btn = $('#btnStart');
    if (btn) btn.textContent = '并行准备中…';
  }
  function updateBatchProgress(done, total, threads) {
    const node = $('#validateMsg');
    const parallel = threads > 1 ? ` · ${threads} 线程并行` : '';
    if (node) node.innerHTML = `<span class="ok">批量模拟中</span> · ${fmt(done)} / ${fmt(total)} 局${parallel}`;
    const btn = $('#btnStart');
    if (btn) btn.textContent = `模拟中 ${done}/${total}`;
  }
  function plannedBatchWorkers(runs) {
    if (typeof Worker !== 'function' || !(navigator.hardwareConcurrency > 1)) return 0;
    return Math.max(1, Math.min(navigator.hardwareConcurrency, MAX_WORKERS, Math.ceil(runs / BATCH_CHUNK)));
  }
  async function runBatchSerial(baseConfig, seeds, onProgress, opts) {
    const total = seeds.length;
    const winners = new Uint8Array(total);
    const rounds = new Uint8Array(total);
    const remaining = new Uint32Array(total);
    const detail = opts && opts.detail ? STZB.compare.newDetail() : null;
    const target = opts && opts.target ? opts.target : null;
    let best = null;
    let done = 0, wins = 0, draws = 0, losses = 0, roundsSum = 0;
    let lossA = 0, lossB = 0;
    let lastProgress = 0;
    while (done < total) {
      const sliceEnd = performance.now() + 12;
      while (done < total && performance.now() < sliceEnd) {
        const battle = new BattleCtor(Object.assign({}, baseConfig, { seed: seeds[done] }));
        const res = battle.run();
        let code = 2;
        if (res.winner === 'A') { code = 0; wins++; }
        else if (res.winner === 'B') { code = 1; losses++; }
        else draws++;
        winners[done] = code;
        const rd = res.rounds || 0;
        rounds[done] = rd;
        roundsSum += rd;
        remaining[done] = res.teams.A.troops + res.teams.B.troops;
        lossA += Math.max(0, (res.teams.A.initialTroops || 0) - (res.teams.A.troops || 0));
        lossB += Math.max(0, (res.teams.B.initialTroops || 0) - (res.teams.B.troops || 0));
        if (detail) STZB.compare.addRun(detail, res, STZB.compare.sideSum(res.teams.A), STZB.compare.sideSum(res.teams.B));
        if (target) {
          const m = STZB.compare.runMetrics(res);
          const score = STZB.compare.matchScore(m, target);
          if (!best || score > best.score) best = { score, seed: seeds[done], winner: m.winner, rounds: m.rounds, metrics: m };
        }
        done++;
      }
      const now = performance.now();
      if (done === total || now - lastProgress > 100) {
        lastProgress = now;
        onProgress(done, total, 1);
      }
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    return { wins, draws, losses, roundsSum, winners, rounds, remaining, lossA, lossB, threads: 1, detail, best };
  }
  function runBatchParallel(baseConfig, seeds, onProgress, opts) {
    const detailMode = !!(opts && opts.detail);
    const target = opts && opts.target ? opts.target : null;
    const calibration = opts && opts.calibration ? opts.calibration : null;
    const total = seeds.length;
    const workerCount = plannedBatchWorkers(total);
    return new Promise((resolve, reject) => {
      const winners = new Uint8Array(total);
      const rounds = new Uint8Array(total);
      const remaining = new Uint32Array(total);
      const detail = detailMode ? STZB.compare.newDetail() : null;
      let best = null;
      const workers = [];
      let nextIndex = 0, done = 0;
      let wins = 0, draws = 0, losses = 0, roundsSum = 0;
      let lossA = 0, lossB = 0;
      let settled = false, lastUpdate = 0;
      const cleanup = () => { for (const worker of workers) worker.terminate(); };
      const fail = err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const maybeFinish = () => {
        if (settled || done < total) return;
        settled = true;
        cleanup();
        resolve({ wins, draws, losses, roundsSum, winners, rounds, remaining, lossA, lossB, threads: workerCount, detail, best });
      };
      const dispatch = worker => {
        if (settled) return;
        if (nextIndex >= total) {
          maybeFinish();
          return;
        }
        const start = nextIndex;
        const end = Math.min(total, start + BATCH_CHUNK);
        nextIndex = end;
        const chunkSeeds = seeds.slice(start, end);
        worker.postMessage({ type: 'run', start, seeds: chunkSeeds, detail: detailMode, target }, [chunkSeeds.buffer]);
      };
      for (let i = 0; i < workerCount; i++) {
        let worker;
        try {
          worker = new Worker('js/batch-worker.js');
        } catch (err) {
          fail(err);
          return;
        }
        worker.onmessage = ev => {
          const msg = ev.data || {};
          if (settled) return;
          if (msg.type === 'ready') { dispatch(worker); return; }
          if (msg.type === 'error') { fail(new Error(msg.message || '并行线程执行失败')); return; }
          if (msg.type !== 'chunk') return;
          winners.set(msg.winners, msg.start);
          rounds.set(msg.rounds, msg.start);
          remaining.set(msg.remaining, msg.start);
          wins += msg.wins;
          draws += msg.draws;
          losses += msg.losses;
          roundsSum += msg.roundsSum;
          lossA += msg.lossA || 0;
          lossB += msg.lossB || 0;
          if (detail) STZB.compare.mergeDetail(detail, msg.detail);
          if (msg.best && (!best || msg.best.score > best.score)) best = msg.best;
          done += msg.winners.length;
          const now = performance.now();
          if (done === total || now - lastUpdate > 80) {
            lastUpdate = now;
            onProgress(done, total, workerCount);
          }
          dispatch(worker);
        };
        worker.onerror = ev => {
          if (ev && ev.preventDefault) ev.preventDefault();
          fail(new Error((ev && ev.message) || '并行线程加载失败'));
        };
        workers.push(worker);
        worker.postMessage({ type: 'init', config: baseConfig, calibration });
      }
    });
  }
  function pickBatchSample(stats, total) {
    const { winners, rounds, remaining } = stats;
    const avgRounds = stats.roundsSum / total;
    const dominant = stats.wins >= stats.losses && stats.wins >= stats.draws ? 'A' : (stats.losses >= stats.draws ? 'B' : 'draw');
    const code = dominant === 'A' ? 0 : dominant === 'B' ? 1 : 2;
    let count = 0, remainSum = 0;
    for (let i = 0; i < total; i++) {
      if (winners[i] === code) { count++; remainSum += remaining[i]; }
    }
    const avgRemaining = remainSum / Math.max(1, count);
    let sampleIndex = 0;
    let sampleDist = Infinity, sampleRemain = Infinity;
    for (let i = 0; i < total; i++) {
      if (winners[i] !== code) continue;
      const dist = Math.abs(rounds[i] - avgRounds);
      const remain = Math.abs(remaining[i] - avgRemaining);
      if (dist < sampleDist - 1e-9 || (Math.abs(dist - sampleDist) <= 1e-9 && remain < sampleRemain)) {
        sampleIndex = i;
        sampleDist = dist;
        sampleRemain = remain;
      }
    }
    return sampleIndex;
  }

  /* ------------------------------------------------------------------ *
   * 战报分析：主站 iframe 请求 1000 局推演并归因
   * ------------------------------------------------------------------ */
  function teamFromReportPayload(payload, opts) {
    const rows = payload && Array.isArray(payload.heroes) ? payload.heroes : [];
    const team = emptyTeam((payload && payload.name) || '队伍');
    rows.forEach((row, i) => {
      const unit = unitFromReport(row, opts);
      if (!unit) return;
      let idx = reportPositionIndex(row.posName);
      if (idx < 0) idx = [2, 1, 0][i] != null ? [2, 1, 0][i] : i;
      if (team.heroes[idx]) {
        const free = [2, 1, 0].find(p => !team.heroes[p]);
        if (free == null) return;
        idx = free;
      }
      unit.position = POS_KEYS[idx];
      /* 战报里没有加点信息：把红度自由属性全部加到成长最高的属性上 */
      const hero = heroById.get(unit.heroId);
      const pool = unitPointPool(unit, hero);
      if (hero && pool > 0) {
        const main = POINT_STATS.slice().sort((a, b) => statGrow(hero, b) - statGrow(hero, a))[0];
        unit.alloc = { [main]: pool };
      }
      team.heroes[idx] = unit;
    });
    return team;
  }
  function sumReportSide(team) {
    const out = { dealt: 0, taken: 0, healed: 0, kills: 0, crits: 0, dodges: 0, tactics: 0, heroes: [] };
    (team.heroes || []).forEach(h => {
      const st = (h && h.stats) || {};
      const row = {
        name: h ? h.name : '',
        position: h ? (POS_NAMES[POS_KEYS[h.posIndex]] || '') : '',
        dealt: st.dealt || 0,
        taken: st.taken || 0,
        healed: st.healed || 0,
        kills: st.kills || 0,
        share: 0
      };
      out.dealt += row.dealt; out.taken += row.taken; out.healed += row.healed;
      out.kills += row.kills; out.crits += st.crits || 0; out.dodges += st.dodges || 0;
      out.tactics += st.tactics || 0;
      out.heroes.push(row);
    });
    out.heroes.forEach(h => { h.share = out.dealt > 0 ? h.dealt / out.dealt : 0; });
    return out;
  }
  function troopSystemOfUnit(unit) {
    if (!unit) return '';
    const t = troopByName.get(unit.troopType);
    if (t && t.system) return t.system;
    const hero = heroById.get(unit.heroId);
    return (hero && hero.system) || '';
  }
  function restraintBetween(sideA, sideB) {
    let aCounter = 0, bCounter = 0;
    const notes = [];
    (sideA.heroes || []).forEach(ua => {
      (sideB.heroes || []).forEach(ub => {
        const sa = troopSystemOfUnit(ua), sb = troopSystemOfUnit(ub);
        if (!sa || !sb) return;
        if ((DATA.systems[sa] || {}).restrain === sb) {
          aCounter++;
          notes.push(`${heroById.get(ua.heroId)?.name || '武将'}（${systemName(sa)}）克制 ${heroById.get(ub.heroId)?.name || '武将'}（${systemName(sb)}）`);
        }
        if ((DATA.systems[sb] || {}).restrain === sa) {
          bCounter++;
          notes.push(`${heroById.get(ub.heroId)?.name || '武将'}（${systemName(sb)}）克制 ${heroById.get(ua.heroId)?.name || '武将'}（${systemName(sa)}）`);
        }
      });
    });
    return { aCounter, bCounter, notes };
  }
  function analyzeVerdict(rates, actualWinner) {
    if (actualWinner !== 'A' && actualWinner !== 'B') return null;
    const won = actualWinner === 'A';
    const value = Math.round((Number(rates.A) || 0) * 1000) / 10;
    const rateText = value.toFixed(1) + '%';
    let label;
    if (value < 40) label = won ? '吃顿饺子' : '受到克制';
    else if (value <= 60) label = '运气成分占比较大';
    else label = won ? '完全克制' : '被吃饺子';
    let detail;
    if (won) {
      if (value < 40) detail = `实战获胜，但攻方 1000 局推演胜率仅 ${rateText}（低于 40%），属于低概率赢下的战报。`;
      else if (value <= 60) detail = `实战获胜，攻方 1000 局推演胜率 ${rateText}，处于 40%–60% 的均势区间，结果主要由随机波动决定。`;
      else detail = `实战获胜，攻方 1000 局推演胜率 ${rateText}（高于 60%），阵容与克制关系全面占优。`;
    } else {
      if (value < 40) detail = `实战失败，攻方 1000 局推演胜率仅 ${rateText}（低于 40%），阵容本身处于被克制状态。`;
      else if (value <= 60) detail = `实战失败，攻方 1000 局推演胜率 ${rateText}，处于 40%–60% 的均势区间，结果主要由随机波动决定。`;
      else detail = `实战失败，攻方 1000 局推演胜率 ${rateText}（高于 60%），本应占优却未能打出，属于被对手吃饺子。`;
    }
    return { outcome: won ? 'win' : 'lose', label, rate: rates.A, detail };
  }
  function deriveAnalyzeReasons(ctx) {
    const { stats, sampleRes, actualWinner } = ctx;
    const total = Math.max(1, stats.wins + stats.draws + stats.losses);
    const rates = { A: stats.wins / total, B: stats.losses / total, draw: stats.draws / total };
    const dominant = rates.A >= rates.B && rates.A >= rates.draw ? 'A' : (rates.B >= rates.draw ? 'B' : 'draw');
    const reasons = [];
    const sa = sumReportSide(sampleRes.teams.A);
    const sb = sumReportSide(sampleRes.teams.B);
    const winner = sampleRes.winner;
    const loserSide = winner === 'A' ? 'B' : winner === 'B' ? 'A' : null;
    const loser = loserSide === 'A' ? sa : loserSide === 'B' ? sb : null;
    const winnerSum = winner === 'A' ? sa : winner === 'B' ? sb : null;
    const sideName = side => side === 'A' ? (sampleRes.teams.A.name || '攻方') : (sampleRes.teams.B.name || '守方');
    const rateText = dominant === 'draw' ? `平局 ${pct(rates.draw)}` : `${sideName(dominant)}胜 ${pct(rates[dominant])}`;

    if (actualWinner && actualWinner !== dominant) {
      const actualRate = actualWinner === 'draw' ? rates.draw : (actualWinner === 'A' ? rates.A : rates.B);
      const actualName = actualWinner === 'draw' ? '平局' : sideName(actualWinner) + '获胜';
      reasons.push({
        kind: 'luck', level: actualRate < 0.15 ? 'high' : 'mid', title: '运气原因',
        detail: `实战结果是${actualName}，而 1000 局推演的主流结果是${rateText}；本次实战走的正是 ${pct(actualRate)} 的分支，随机波动是主要影响因素。`
      });
    } else if (rates.draw >= 0.6) {
      reasons.push({
        kind: 'luck', level: 'mid', title: '随机波动较大',
        detail: `1000 局中平局占 ${pct(rates.draw)}，双方都难以在回合上限内击溃对手，战法发动、暴击与规避的波动决定了最终走向。`
      });
    } else if (Math.abs(rates.A - rates.B) < 0.15 && Math.min(rates.A, rates.B) >= 0.2) {
      reasons.push({
        kind: 'luck', level: 'mid', title: '运气原因',
        detail: `双方 1000 局胜率非常接近（${pct(rates.A)} 对 ${pct(rates.B)}），战法发动、暴击与规避的随机波动足以改变结果。`
      });
    }

    if (loser && winnerSum) {
      const ratio = winnerSum.dealt > 0 ? loser.dealt / winnerSum.dealt : 1;
      const weak = loser.heroes.filter(h => h.share < 0.18 || h.dealt < 2000)
        .sort((a, b) => a.dealt - b.dealt);
      if (ratio < 0.8 || weak.length) {
        const who = weak.map(h => `${h.name}${h.position ? '（' + h.position + '）' : ''} 仅 ${fmt(h.dealt)}`).join('、');
        reasons.push({
          kind: 'output', level: ratio < 0.6 ? 'high' : 'mid', title: '输出不足',
          detail: `败方总输出 ${fmt(loser.dealt)}，只有胜方的 ${pct(ratio)}${who ? '；' + who + ' 输出偏低' : ''}。建议检查战法搭配、速度顺序与兵力上限。`
        });
      }
    }
    if (loserSide) {
      const r = restraintBetween(sampleRes.teams.A, sampleRes.teams.B);
      const loseCountered = loserSide === 'A' ? r.bCounter : r.aCounter;
      const winCountered = loserSide === 'A' ? r.aCounter : r.bCounter;
      if (loseCountered > winCountered) {
        reasons.push({
          kind: 'counter', level: loseCountered >= winCountered + 2 ? 'high' : 'mid', title: '受到克制',
          detail: `败方有 ${loseCountered} 组兵种克制关系处于劣势、仅有 ${winCountered} 组占优。克制关系会带来约 30% 的伤害修正，建议调整兵种或携带对应特性。`
        });
      }
    }
    if (!reasons.length) {
      reasons.push({
        kind: 'luck', level: 'low', title: '结果符合推演',
        detail: `1000 局推演的主流结果是${rateText}，与实战一致；双方面板差距不大，可继续优化加点与战法等级。`
      });
    }
    return {
      actualWinner: actualWinner || null,
      verdict: analyzeVerdict(rates, actualWinner),
      dominant,
      rates,
      avgRounds: stats.roundsSum / total,
      sampleRounds: sampleRes.rounds || 0,
      sampleWinner: winner,
      reasons,
      attacker: {
        name: sampleRes.teams.A.name || '攻方',
        dealt: sa.dealt, taken: sa.taken, healed: sa.healed, kills: sa.kills,
        heroes: sa.heroes
      },
      defender: {
        name: sampleRes.teams.B.name || '守方',
        dealt: sb.dealt, taken: sb.taken, healed: sb.healed, kills: sb.kills,
        heroes: sb.heroes
      }
    };
  }
  async function runAnalyzeRequest(msg, source) {
    const id = msg.id || ('a' + Date.now());
    const reply = (payload) => {
      if (!source) return;
      try { source.postMessage(Object.assign({ type: 'stzb-analyze-result', id }, payload), '*'); } catch (err) {}
    };
    try {
      const attackerTeam = teamFromReportPayload(msg.attacker);
      const defenderTeam = teamFromReportPayload(msg.defender);
      if (!attackerTeam.heroes.some(Boolean) || !defenderTeam.heroes.some(Boolean)) {
        throw new Error('战报阵容解析失败，无法匹配武将');
      }
      const runs = 1000;
      const baseConfig = {
        attacker: buildSideConfig(attackerTeam, 'A'),
        defender: buildSideConfig(defenderTeam, 'B'),
        seed: 12345,
        maxRounds: 8,
        terrain: msg.terrain === 'city' ? 'city' : 'field'
      };
      const seedRng = mulberry32(clampInt(msg.seed, 0, 4294967295, 20261024));
      const seeds = new Uint32Array(runs);
      for (let i = 0; i < runs; i++) seeds[i] = Math.floor(seedRng() * 4294967296) >>> 0;
      const onProgress = (done, total, threads) => reply({ type: 'stzb-analyze-progress', done, total, threads });
      let stats;
      if (plannedBatchWorkers(runs) > 1) {
        try { stats = await runBatchParallel(baseConfig, seeds, onProgress); }
        catch (err) { stats = await runBatchSerial(baseConfig, seeds, onProgress); }
      } else {
        stats = await runBatchSerial(baseConfig, seeds, onProgress);
      }
      const sampleIndex = pickBatchSample(stats, runs);
      const sampleRes = new BattleCtor(Object.assign({}, baseConfig, { seed: seeds[sampleIndex] })).run();
      const actualWinner = msg.actualWinner === 'A' || msg.actualWinner === 'B' || msg.actualWinner === 'draw'
        ? msg.actualWinner : null;
      const data = deriveAnalyzeReasons({ stats, sampleRes, actualWinner });
      data.runs = runs;
      data.wins = stats.wins;
      data.draws = stats.draws;
      data.losses = stats.losses;
      data.threads = stats.threads;
      reply({ ok: true, data: data });
    } catch (err) {
      reply({ ok: false, error: (err && err.message) || '模拟失败' });
    }
  }

  /* ------------------------------------------------------------------ *
   * 实报比对：用真实战报的阵容与参数重跑，累加可对比的多维统计
   * ------------------------------------------------------------------ */
  const localCalibUndo = {};
  let localCalibKey = null;
  function applyLocalCalibration(profile) {
    const key = profile && profile.key ? String(profile.key) : '';
    if (localCalibKey === key) return;
    const invalidate = STZB && STZB.invalidateTacticLevels;
    if (localCalibKey && localCalibUndo[localCalibKey]) {
      for (const item of localCalibUndo[localCalibKey]) item.owner[item.field] = item.old;
      delete localCalibUndo[localCalibKey];
      if (invalidate) invalidate();
    }
    localCalibKey = key;
    if (!key || !profile) return;
    const list = [];
    const mulOf = (mulMap, id) => {
      if (mulMap == null) return 1;
      if (typeof mulMap !== 'object') return Number(mulMap) || 1;
      const hit = mulMap[String(id)];
      if (hit == null) return Number(mulMap.all != null ? mulMap.all : 1) || 1;
      return Number(hit) || 1;
    };
    const scale = (obj, field, mul) => {
      if (!obj || !(mul > 0) || mul === 1) return;
      const old = Number(obj[field]);
      if (!Number.isFinite(old)) return;
      obj[field] = old * mul;
      list.push({ owner: obj, field, old });
    };
    for (const t of (DATA.tactics || [])) {
      const pMul = mulOf(profile.tacticProbabilityMul, t.id);
      const rMul = mulOf(profile.tacticRateMul, t.id);
      if (t.probability) { scale(t.probability, 'max', pMul); scale(t.probability, 'min', pMul); }
      for (const ph of (t.phases || [])) for (const e of (ph.effects || [])) scale(e, 'rate', rMul);
    }
    for (const h of (DATA.heroes || [])) {
      const gMul = mulOf(profile.heroGrowMul, h.id);
      for (const k of ['attGrow', 'defGrow', 'ruseGrow', 'speedGrow', 'siegeGrow']) scale(h, k, gMul);
    }
    if (invalidate) invalidate();
    localCalibUndo[key] = list;
  }

  function compareSideEcho(team, side) {
    const heroes = [];
    for (let i = 0; i < 3; i++) {
      const u = team.heroes[i];
      if (!u) continue;
      const hero = heroById.get(u.heroId);
      const lvMap = u.tacticLevels || {};
      const fourth = treasureFourthAffix(u.treasureFourth);
      heroes.push({
        name: (hero && hero.name) || '未知',
        level: u.level, troops: u.troops,
        position: POS_NAMES[POS_KEYS[i]] || '',
        troopType: u.troopType || '',
        reportTroop: u.reportTroop || '',
        packetTroop: u.packetTroop || '',
        troopFromReport: !!u.troopFromReport,
        mainTactic: (() => {
          const t = hero && DATA.tactics.find(x => x.id === hero.tacticId);
          return t ? { id: t.id, name: t.name, level: reportTacticLevel(u.mainTacticLevel) || 10 } : null;
        })(),
        tactics: (u.tacticIds || []).filter(Boolean).map(id => {
          const t = DATA.tactics.find(x => x.id === id);
          return t ? { id: t.id, name: t.name, kind: t.kind, level: lvMap[id] || 10 } : null;
        }).filter(Boolean),
        treasure: u.treasureId ? (() => { const t = DATA.treasures.find(x => x.id === u.treasureId); return t ? t.name : null; })() : null,
        treasureLevel: u.treasureLevel,
        fourthAffix: fourth ? { name: fourth.name, reportName: u.fourthReportName || fourth.name, tier: u.treasureFourthTier || null, fromReport: !!u.fourthFromReport } : null,
        pointPool: unitPointPool(u, hero),
        allocTotal: POINT_STATS.reduce((a, k) => a + (Number(u.alloc && u.alloc[k]) || 0), 0),
        allocFromReport: !!u.allocFromReport,
        allocDetail: POINT_STATS.reduce((o, k) => {
          const v = Number(u.alloc && u.alloc[k]) || 0;
          if (v > 0) o[k] = v;
          return o;
        }, {})
      });
    }
    return { name: team.name, side, morale: team.morale, facilities: (team.facilities || []).length, heroes };
  }

  async function runCompareRequest(msg, source) {
    const id = msg.id || ('c' + Date.now());
    const reply = payload => {
      if (!source) return;
      try { source.postMessage(Object.assign({ type: 'stzb-compare-result', id }, payload), '*'); } catch (err) {}
    };
    try {
      const opts = { realTroop: msg.realTroop !== false, realAlloc: msg.realAlloc !== false };
      const attackerTeam = teamFromReportPayload(msg.attacker, opts);
      const defenderTeam = teamFromReportPayload(msg.defender, opts);
      if (!attackerTeam.heroes.some(Boolean) || !defenderTeam.heroes.some(Boolean)) {
        throw new Error('战报阵容解析失败，双方都要至少匹配到一名武将');
      }
      attackerTeam.morale = clampInt(msg.morale, 0, 200, 100);
      defenderTeam.morale = clampInt(msg.morale, 0, 200, 100);
      if (msg.facilities === false) {
        attackerTeam.facilities = [];
        defenderTeam.facilities = [];
      }
      const runs = clampInt(msg.runs, 1, MAX_RUNS, 2000);
      const baseConfig = {
        attacker: buildSideConfig(attackerTeam, 'A'),
        defender: buildSideConfig(defenderTeam, 'B'),
        seed: 12345,
        maxRounds: clampInt(msg.maxRounds, 1, 8, 8),
        terrain: msg.terrain === 'city' ? 'city' : 'field'
      };
      applyLocalCalibration(msg.calibration);
      const seedRng = mulberry32(clampInt(msg.seed, 0, 4294967295, 20261024));
      const seeds = new Uint32Array(runs);
      for (let i = 0; i < runs; i++) seeds[i] = Math.floor(seedRng() * 4294967296) >>> 0;
      const onProgress = (done, total, threads) => {
        if (!source) return;
        try { source.postMessage({ type: 'stzb-compare-progress', id, done, total, threads }, '*'); } catch (err) {}
      };
      const batchOpts = { detail: true, target: msg.target || null, calibration: msg.calibration || null };
      let stats;
      if (plannedBatchWorkers(runs) > 1) {
        try { stats = await runBatchParallel(baseConfig, seeds, onProgress, batchOpts); }
        catch (err) { stats = await runBatchSerial(baseConfig, seeds, onProgress, batchOpts); }
      } else {
        stats = await runBatchSerial(baseConfig, seeds, onProgress, batchOpts);
      }
      const avg = STZB.compare.toAverages(stats.detail, stats);
      const counts = { wins: stats.wins, draws: stats.draws, losses: stats.losses };
      avg.dominantWinner = stats.wins >= stats.losses && stats.wins >= stats.draws ? 'A' : (stats.losses >= stats.draws ? 'B' : 'draw');
      let sample = null;
      if (stats.best) {
        try {
          const res = new BattleCtor(Object.assign({}, baseConfig, { seed: stats.best.seed })).run();
          sample = Object.assign({}, res);
          delete sample.log;
        } catch (err) { sample = null; }
      }
      reply({
        ok: true,
        data: {
          runs, threads: stats.threads, avg, counts,
          best: stats.best || null,
          sample,
          roundHist: avg.roundsHist,
          attacker: compareSideEcho(attackerTeam, 'A'),
          defender: compareSideEcho(defenderTeam, 'B'),
          calibrationKey: msg.calibration && msg.calibration.key ? msg.calibration.key : '',
          fourthApplied: (window.STZB && window.STZB.engine && window.STZB.engine.fourthAppliedAffixes) || [],
          engineVersion: (DATA.meta && DATA.meta.version) || ''
        }
      });
    } catch (err) {
      reply({ ok: false, error: (err && err.message) || '比对推演失败' });
    }
  }

  async function startBattle() {
    if (battleRunning) return;
    const v = validationState();
    if (v.issues.length) {
      renderValidation();
      toast(v.issues[0], 'bad');
      return;
    }
    const runs = clampInt(state.settings.runs, 1, MAX_RUNS, 1);
    const baseConfig = buildConfig();
    const baseSeed = baseConfig.seed;
    saveState();
    if (runs <= 1) {
      let battle, res;
      try {
        battle = new BattleCtor(baseConfig);
        res = battle.run();
      } catch (err) {
        console.error(err);
        toast('推演失败：' + (err && err.message ? err.message : '未知错误'), 'bad');
        return;
      }
      batchResult = null;
      result = res;
      currentBattle = battle;
      lastConfig = baseConfig;
      saveHistoryRecord(res, baseConfig, null);
      collapsedBlocks = new Set();
      logFilters = { round: 'all', type: 'all', side: 'all', q: '', calc: true, collapse: false };
      reportTab = 'log';
      renderReport();
      switchPage('report');
      const winnerText = res.winner === 'draw' ? `${res.rounds}回合战平` : `${res.winnerName}获胜`;
      toast(`推演完成：${winnerText}（第 ${res.rounds} 回合）`, 'good');
      const conflicts = collectActualConflicts(res);
      if (conflicts.length) setTimeout(() => toast(`检测到 ${conflicts.length} 处战法冲突，见战报页提醒`, 'bad'), 700);
      return;
    }
    battleRunning = true;
    const btn = $('#btnStart');
    const btnLabel = btn ? btn.textContent : '开始推演';
    if (btn) {
      btn.disabled = true;
      btn.textContent = `模拟中 0/${runs}`;
    }
    const startedAt = performance.now();
    const seeds = new Uint32Array(runs);
    const seedRng = mulberry32(baseSeed);
    for (let i = 0; i < runs; i++) seeds[i] = Math.floor(seedRng() * 4294967296) >>> 0;
    const onProgress = (done, total, threads) => updateBatchProgress(done, total, threads);
    try {
      const workerCount = plannedBatchWorkers(runs);
      let stats;
      if (workerCount > 1) {
        updateBatchPreparing(workerCount);
        try {
          stats = await runBatchParallel(baseConfig, seeds, onProgress);
        } catch (err) {
          console.warn('并行批量推演不可用，已切换单线程：', err);
          toast('多线程启动失败，已切换单线程');
          updateBatchProgress(0, runs, 1);
          stats = await runBatchSerial(baseConfig, seeds, onProgress);
        }
      } else {
        stats = await runBatchSerial(baseConfig, seeds, onProgress);
      }
      const sampleIndex = pickBatchSample(stats, runs);
      const sampleConfig = Object.assign({}, baseConfig, { seed: seeds[sampleIndex] });
      const sampleBattle = new BattleCtor(sampleConfig);
      const sampleRes = sampleBattle.run();
      batchResult = {
        total: runs,
        wins: stats.wins,
        draws: stats.draws,
        losses: stats.losses,
        roundsSum: stats.roundsSum,
        lossA: stats.lossA || 0,
        lossB: stats.lossB || 0,
        elapsedMs: performance.now() - startedAt,
        baseSeed,
        threads: stats.threads,
        sampleSeed: sampleRes.seed,
        sampleWinner: sampleRes.winner,
        sampleRounds: sampleRes.rounds || 0
      };
      result = sampleRes;
      currentBattle = sampleBattle;
      lastConfig = sampleConfig;
      saveHistoryRecord(sampleRes, sampleConfig, batchResult);
      collapsedBlocks = new Set();
      logFilters = { round: 'all', type: 'all', side: 'all', q: '', calc: true, collapse: false };
      reportTab = 'log';
      renderReport();
      switchPage('report');
      const threadText = stats.threads > 1 ? ` · ${stats.threads} 线程并行` : '';
      toast(`批量模拟完成：${fmt(runs)} 局${threadText} · 胜 ${fmt(stats.wins)} / 平 ${fmt(stats.draws)} / 负 ${fmt(stats.losses)}`, 'good');
    } catch (err) {
      console.error(err);
      toast('批量推演失败：' + (err && err.message ? err.message : '未知错误'), 'bad');
    } finally {
      battleRunning = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = btnLabel || '开始推演';
      }
      renderValidation();
    }
  }
  $('#btnStart').addEventListener('click', startBattle);
  $('#btnReplay').addEventListener('click', openBattleReplay);
  $('#btnBackSetup').addEventListener('click', () => switchPage('setup'));
  $('#btnRematch').addEventListener('click', () => {
    const seed = Math.floor(Math.random() * 900000) + 1000;
    state.settings.seed = seed;
    const seedInput = $('#optSeed');
    if (seedInput) seedInput.value = String(seed);
    saveState();
    if (clampInt(state.settings.runs, 1, MAX_RUNS, 1) > 1) switchPage('setup');
    startBattle();
  });

  /* ------------------------------------------------------------------ *
   * 战报
   * ------------------------------------------------------------------ */
  function switchPage(name) {
    closeModal();
    $$('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + name));
    $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.page === name));
    if (name === 'report') {
      if (!result) {
        $('#reportEmpty').hidden = false;
        $('#reportContent').hidden = true;
        $('#reportActions').hidden = true;
      } else {
        $('#reportEmpty').hidden = true;
        $('#reportContent').hidden = false;
        $('#reportActions').hidden = false;
      }
    }
    if (name === 'codex' && !codexRendered) {
      renderCodex();
      codexRendered = true;
    }
    if (name === 'history') renderHistory();
    if (name === 'custom') renderCustom();
    // 窄屏导航变成横向滚动条：切页后把当前项滚进可视区，避免"点了但看不到高亮"
    const navBtn = document.querySelector('.nav-btn.active');
    if (navBtn && navBtn.scrollIntoView) {
      try { navBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) { /* 老浏览器忽略 */ }
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  $$('.nav-btn').forEach(btn => btn.addEventListener('click', () => switchPage(btn.dataset.page)));
  document.addEventListener('click', ev => {
    const goto = ev.target.closest('[data-goto]');
    if (goto) switchPage(goto.dataset.goto);
  });

  function renderReport() {
    const content = $('#reportContent');
    const empty = $('#reportEmpty');
    const actions = $('#reportActions');
    if (!content || !empty || !actions) return;
    if (!result) {
      empty.hidden = false;
      content.hidden = true;
      actions.hidden = true;
      const card = $('#conflictCard');
      if (card) card.hidden = true;
      return;
    }
    empty.hidden = true;
    content.hidden = false;
    actions.hidden = false;
    renderReportSummary();
    renderConflicts(result);
    renderLogToolbar();
    renderTacticStatsView();
    renderStatsView();
    renderLineupView();
    setReportTab('log');
  }
  /** 兵力交换比：敌方损失 / 我方损失（我方 = 攻方 A）。
      口径与网页端、客户端一致：≥1 盈余、<1 吃亏；我方零损失显示 ∞·无损。 */
  function exchangeRatioHtml(ourLost, enemyLost, label) {
    const o = Math.max(0, Number(ourLost) || 0);
    const e = Math.max(0, Number(enemyLost) || 0);
    let value, cls, verdict;
    if (o <= 0) {
      value = e > 0 ? '∞·无损' : '0.00';
      cls = e > 0 ? 'ex-pos' : 'ex-mid';
      verdict = e > 0 ? '我方零损失' : '双方零损失';
    } else {
      const r = e / o;
      value = r.toFixed(2);
      cls = r >= 1 ? 'ex-pos' : 'ex-neg';
      verdict = r >= 1.2 ? '稳赚' : (r >= 1 ? '盈余' : (r >= 0.5 ? '吃亏' : '大亏'));
    }
    return `<div class="summary-card ex-card-sim">
      <span class="s-label">兵力交换比${label ? ' · ' + esc(label) : ''}</span>
      <span class="s-value ${cls}">${value}</span>
      <span class="s-note">敌方损失 ${fmt(e)} / 我方损失 ${fmt(o)} · ${verdict}</span>
    </div>`;
  }
  function renderBatchSummary() {
    const b = batchResult;
    const total = Math.max(1, b.total);
    const rate = n => (n / total * 100).toFixed(1) + '%';
    const avgRounds = (b.roundsSum / total).toFixed(1);
    const elapsed = (b.elapsedMs / 1000).toFixed(1);
    // 多次模拟取平均：各局损失累加后再算比值，等价于逐局比值的平均口径
    const avgLossA = (b.lossA || 0) / total;
    const avgLossB = (b.lossB || 0) / total;
    const teamLine = side => {
      const team = result.teams[side];
      const role = side === 'A' ? '攻方' : '守方';
      const heroes = team.heroes.slice().sort((x, y) => x.posIndex - y.posIndex)
        .map(h => `<span class="batch-hero" title="${esc(h.posName)} · Lv.${h.level} · ${esc(h.troopName || '')}">${esc(h.name)}</span>`).join('');
      const teamName = team.name && team.name !== role ? `<b>${esc(team.name)}</b>` : '';
      return `<span class="batch-team side-${side}">
        <span class="bt-side">${role}</span>${teamName}
        <span class="bt-heroes">${heroes}</span>
      </span>`;
    };
    const banner = $('#resultBanner');
    banner.className = 'result-banner';
    banner.innerHTML = `
      <div class="result-eyebrow">批量模拟 · ${fmt(b.total)} 局 · 基准种子 ${b.baseSeed}</div>
      <div class="result-title">攻方胜率 ${rate(b.wins)}</div>
      <div class="result-sub">守方胜率 ${rate(b.losses)} · 平率 ${rate(b.draws)} · 胜 ${fmt(b.wins)} / 平 ${fmt(b.draws)} / 负 ${fmt(b.losses)}（以攻方视角） · 平均 ${avgRounds} 回合</div>`;
    $('#summaryGrid').innerHTML = `
      <div class="summary-card accent-A batch-win">
        <span class="s-label">攻方胜率</span>
        <span class="s-value">${rate(b.wins)}</span>
        <span class="s-note">攻方胜 ${fmt(b.wins)} 次</span>
      </div>
      <div class="summary-card batch-draw">
        <span class="s-label">平局率</span>
        <span class="s-value">${rate(b.draws)}</span>
        <span class="s-note">平局 ${fmt(b.draws)} 次</span>
      </div>
      <div class="summary-card accent-B batch-loss">
        <span class="s-label">守方胜率</span>
        <span class="s-value">${rate(b.losses)}</span>
        <span class="s-note">守方胜 ${fmt(b.losses)} 次 · 攻方败率 ${rate(b.losses)}</span>
      </div>
      ${exchangeRatioHtml(avgLossA, avgLossB, `${fmt(b.total)} 局平均`)}
      <div class="summary-card">
        <span class="s-label">模拟规模</span>
        <span class="s-value">${fmt(b.total)} 局</span>
        <span class="s-note">每局由基准种子派生 · ${b.threads > 1 ? `${b.threads} 线程并行 · ` : ''}平均 ${avgRounds} 回合 · ${elapsed} 秒</span>
      </div>
      <div class="batch-lineups">${teamLine('A')}${teamLine('B')}</div>
      <div class="batch-note">下方「战报全文 / 数据统计 / 出战阵容」展示代表局：整体以${b.sampleWinner === 'draw' ? '平局' : (b.sampleWinner === 'A' ? '攻方获胜' : '守方获胜')}为主、平均 ${avgRounds} 回合；本局 ${result.rounds} 回合（随机种子 ${b.sampleSeed}），为最接近该分布的样本。</div>
      ${battleVersusHtml('代表局 · 战后双方对比')}`;
  }
  function battleVersusHtml(title) {
    const winnerSide = result.winner === 'A' || result.winner === 'B' ? result.winner : null;
    const ratio = (part, total) => total > 0 ? Math.max(0, Math.min(100, part / total * 100)) : 0;
    const barHtml = (cur, wound, total, cls) => {
      const curPct = ratio(cur, total);
      const woundPct = Math.min(ratio(wound, total), Math.max(0, 100 - curPct));
      return `<div class="vs-bar ${cls || ''}" role="img" aria-label="余兵 ${fmt(cur)}，伤兵 ${fmt(wound)}，初始 ${fmt(total)}">
        <i class="vs-cur" style="width:${curPct.toFixed(2)}%"></i>
        <i class="vs-wound" style="width:${woundPct.toFixed(2)}%"></i>
      </div>`;
    };
    const heroCard = (h, side) => {
      const def = heroByUniqueName.get(h.uniqueName) || {};
      return `<article class="vs-card side-${side}${h.dead ? ' is-dead' : ''}">
        <div class="vs-card-top">
          <span class="vs-pos">${esc(h.posName)}</span>
          <span class="vs-lv">Lv.${h.level}</span>
          ${h.dead ? '<span class="vs-dead">阵亡</span>' : ''}
        </div>
        <div class="vs-hero">
          <span class="vs-avatar" data-country="${esc(def.country || '')}">${esc(h.name.slice(0, 1))}</span>
          <div class="vs-who">
            <span class="vs-name" title="${esc(h.name)}">${esc(h.name)}</span>
            ${def.quality ? heroQualityBadge(def.quality) : ''}
          </div>
        </div>
        <div class="vs-gear">
          <span class="vs-tag"><i>兵种</i><b title="${esc(h.troopName || '')}">${esc(h.troopName || '—')}</b></span>
          <span class="vs-tag${h.treasureName ? '' : ' is-none'}"><i>宝物</i><b title="${esc(h.treasureName || '未携带宝物')}">${esc(h.treasureName || '未携带')}</b></span>
        </div>
        ${(h.tactics || []).length ? `<div class="vs-tactics">
          ${h.tactics.map(t => `<span class="vs-tactic k-${esc(t.kind)}${t.source === 'main' ? ' is-main' : ''}" title="${esc(kindLabel(t.kind))} · ${t.source === 'main' ? '自带战法' : '学习战法'}">
            <i class="vs-tactic-dot"></i>
            <b>${esc(t.name)}</b>
            <small>${t.source === 'main' ? '自带' : '学习'}</small>
          </span>`).join('')}
        </div>` : ''}
        <div class="vs-hp">
          ${barHtml(h.troops || 0, h.wounded || 0, h.initialTroops || 0)}
          <div class="vs-nums">
            <span class="vs-cur-num">${fmt(h.troops)}<small>余兵</small></span>
            <span class="vs-wound-num">${fmt(h.wounded)}<small>伤兵</small></span>
          </div>
        </div>
      </article>`;
    };
    const sidePanel = side => {
      const team = result.teams[side];
      const heroes = team.heroes.slice().sort((a, b) => side === 'A' ? b.posIndex - a.posIndex : a.posIndex - b.posIndex);
      return `<section class="vs-side side-${side}">
        <header class="vs-team">
          <div class="vs-team-line">
            <span class="vs-role">${side === 'A' ? '攻方' : '守方'}</span>
            <b class="vs-team-name" title="${esc(team.name)}">${esc(team.name)}</b>
            <span class="vs-team-total">余 <b>${fmt(team.troops)}</b> / ${fmt(team.initialTroops)}</span>
            <span class="vs-team-total wound">伤 <b>${fmt(team.wounded)}</b></span>
          </div>
          ${barHtml(team.troops, team.wounded, team.initialTroops, 'vs-team-bar')}
        </header>
        <div class="vs-cards">${heroes.map(h => heroCard(h, side)).join('')}</div>
      </section>`;
    };
    const mark = result.winner === 'draw' ? '平' : '胜';
    const markSub = result.winner === 'draw' ? '未分胜负' : esc(result.winnerName) + ' 胜';
    return `<div class="battle-versus">
      <div class="vs-head">
        <span class="vs-title">${esc(title || '战后双方对比')}</span>
        <span class="vs-legend"><span><i class="cur"></i>余兵</span><span><i class="wound"></i>伤兵</span></span>
      </div>
      <div class="vs-board">
        ${sidePanel('A')}
        <div class="vs-mid${winnerSide ? ' win-' + winnerSide : ' draw'}">
          <span class="vs-mark">${mark}</span>
          <span class="vs-mark-sub">${markSub}</span>
        </div>
        ${sidePanel('B')}
      </div>
    </div>`;
  }
  function renderReportSummary() {
    if (batchResult) {
      renderBatchSummary();
      return;
    }
    const A = result.teams.A, B = result.teams.B;
    const sum = side => {
      const s = side.heroes.reduce((a, h) => {
        a.dealt += h.stats.dealt || 0;
        a.taken += h.stats.taken || 0;
        a.healed += h.stats.healed || 0;
        a.kills += h.stats.kills || 0;
        a.dot += h.stats.dotDamage || 0;
        a.normal += h.stats.normalAttacks || 0;
        a.tactics += h.stats.tactics || 0;
        return a;
      }, { dealt: 0, taken: 0, healed: 0, kills: 0, dot: 0, normal: 0, tactics: 0 });
      s.troops = side.troops;
      s.initialTroops = side.initialTroops;
      s.wounded = side.wounded;
      return s;
    };
    const sa = sum(A), sb = sum(B);
    const winnerSide = result.winner === 'A' || result.winner === 'B' ? result.winner : null;
    const loserSide = winnerSide === 'A' ? 'B' : winnerSide === 'B' ? 'A' : null;
    const loserRear = loserSide ? result.teams[loserSide].heroes.find(h => h.posIndex === 2) : null;
    const banner = $('#resultBanner');
    banner.className = 'result-banner' + (winnerSide ? ' win-' + winnerSide : '');
    banner.innerHTML = `
      <div class="result-eyebrow">${result.terrain === 'city' ? '城池 / 要塞' : '野外'} · 第 ${result.rounds} 回合结束 · 随机种子 ${result.seed}</div>
      <div class="result-title">${result.winner === 'draw' ? '平 局' : esc(result.winnerName) + ' · 胜利'}</div>
      <div class="result-sub">${result.winner === 'draw' ? `${result.rounds} 回合战罢，双方均未能击溃敌军大营` :
        `敌方大营${loserRear && loserRear.dead ? '阵亡' : '失守'}，战斗结束`}</div>`;
    const totalLoss = (A.initialTroops - A.troops) + (B.initialTroops - B.troops);
    const totalHeal = sa.healed + sb.healed;
    const totalKills = sa.kills + sb.kills;
    // 兵力交换比：攻方视角（敌方损失 = 守方损失，我方损失 = 攻方损失）
    const ourLost = Math.max(0, (A.initialTroops || 0) - (A.troops || 0));
    const enemyLost = Math.max(0, (B.initialTroops || 0) - (B.troops || 0));
    const grid = $('#summaryGrid');
    grid.innerHTML = `
      <div class="summary-card accent-A">
        <span class="s-label">攻方余兵</span>
        <span class="s-value">${fmt(A.troops)}</span>
        <span class="s-note">${esc(A.name)} · 初始 ${fmt(A.initialTroops)} · 伤兵 ${fmt(A.wounded)}</span>
      </div>
      <div class="summary-card accent-B">
        <span class="s-label">守方余兵</span>
        <span class="s-value">${fmt(B.troops)}</span>
        <span class="s-note">${esc(B.name)} · 初始 ${fmt(B.initialTroops)} · 伤兵 ${fmt(B.wounded)}</span>
      </div>
      ${exchangeRatioHtml(ourLost, enemyLost, '攻方视角')}
      <div class="summary-card">
        <span class="s-label">合计损失兵力</span>
        <span class="s-value">${fmt(totalLoss)}</span>
        <span class="s-note">合计恢复 ${fmt(totalHeal)} · 击杀 ${fmt(totalKills)}</span>
      </div>
      <div class="summary-card">
        <span class="s-label">战斗规模</span>
        <span class="s-value">${result.rounds} 回合</span>
        <span class="s-note">${fmt(A.initialTroops + B.initialTroops)} 兵力 · ${result.log.reduce((a, b) => a + b.entries.length, 0)} 条战报</span>
      </div>
      ${battleVersusHtml('战后双方对比')}`;
  }
  function renderLogToolbar() {
    const sel = $('#logRound');
    if (!sel) return;
    const opts = ['<option value="all">全部</option>', '<option value="prep">准备回合</option>'];
    for (let i = 1; i <= result.rounds; i++) opts.push(`<option value="${i}">第 ${i} 回合</option>`);
    opts.push('<option value="end">战斗结束</option>');
    sel.innerHTML = opts.join('');
    sel.value = logFilters.round;
    $('#logType').value = logFilters.type;
    $('#logSide').value = logFilters.side;
    $('#logSearch').value = logFilters.q;
    $('#logCalc').checked = logFilters.calc;
    $('#logCollapse').checked = logFilters.collapse;
  }
  function entryGroup(kind) {
    if (['normal', 'active', 'chase', 'dot', 'damage', 'split', 'counter'].includes(kind)) return 'damage';
    if (kind === 'heal') return 'heal';
    if (['control', 'dodge', 'death'].includes(kind)) return 'control';
    if (['action', 'attack', 'tactic'].includes(kind)) return 'action';
    if (['buff', 'passive', 'command', 'trigger', 'crit', 'summary', 'end', 'final'].includes(kind)) return 'buff';
    return 'system';
  }
  function highlight(text, q) {
    const safe = esc(text);
    if (!q) return safe;
    try {
      const pattern = esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return safe.replace(new RegExp(pattern, 'gi'), m => '<mark>' + m + '</mark>');
    } catch (err) {
      return safe;
    }
  }
  function blockRoundValue(block) {
    if (block.kind === 'prep' || block.kind === 'prepDone') return 'prep';
    if (block.kind === 'end') return 'end';
    return String(block.round);
  }
  function renderLog() {
    if (!result) return;
    const container = $('#logContainer');
    const empty = $('#logEmpty');
    if (!container) return;
    const q = logFilters.q.trim();
    const qLower = q.toLowerCase();
    let totalVisible = 0;
    const pieces = [];
    result.log.forEach((block, index) => {
      const rv = blockRoundValue(block);
      if (logFilters.round !== 'all' && logFilters.round !== rv) return;
      const entries = [];
      for (const e of block.entries) {
        if (logFilters.type !== 'all' && entryGroup(e.kind) !== logFilters.type) continue;
        if (logFilters.side !== 'all') {
          const es = e.side || 'none';
          if (es !== logFilters.side) continue;
        }
        if (qLower && !((e.text || '') + ' ' + (e.detailText || '')).toLowerCase().includes(qLower)) continue;
        entries.push(e);
      }
      if (!entries.length) return;
      totalVisible += entries.length;
      const cls = ['log-block'];
      if (block.kind === 'prep' || block.kind === 'prepDone') cls.push('prep-block');
      else if (block.kind === 'end') cls.push('end-block');
      else cls.push('round-block');
      const collapsed = collapsedBlocks.has(index) || (logFilters.collapse && (block.kind === 'prep' || block.kind === 'prepDone'));
      if (collapsed) cls.push('collapsed');
      pieces.push(`<section class="${cls.join(' ')}" data-block-index="${index}">
        <header class="log-block-head">
          <span class="b-title">${esc(block.title)}</span>
          <span class="b-count">${entries.length} 条</span>
          <span class="b-toggle">▾</span>
        </header>
        <div class="log-entries">
          ${entries.map(e => logEntryHtml(e, q)).join('')}
        </div>
      </section>`);
    });
    container.innerHTML = pieces.join('');
    if (empty) empty.hidden = totalVisible > 0;
  }
  function modsDetailHtml(e) {
    const detail = e.detail || {};
    const mods = Array.isArray(detail.mods) ? detail.mods : [];
    const rows = mods.map(m => {
      const val = Number(m.value) || 0;
      return `<span class="mod-row"><span class="mod-name">${esc(m.source || '未注明来源')}</span><span class="mod-val ${val >= 0 ? 'up' : 'down'}">${pctSigned(val)}</span></span>`;
    }).join('');
    const sum = Number(detail.modSum) || 0;
    const mult = Number.isFinite(Number(detail.modMult)) ? Number(detail.modMult) : 1;
    const atFloor = sum < -0.9 && mult <= 0.1001;
    return `<span class="mods-detail" hidden>
      <span class="mods-head">增减伤明细<em>${mods.length} 项来源</em></span>
      <span class="mods-list">${rows || '<span class="mod-empty">本次伤害没有增减伤效果</span>'}</span>
      <span class="mods-total">Σ 合计 <b>${pctSigned(sum)}</b><span class="mods-sep">·</span>最终乘数 <b>×${mult.toFixed(2)}${atFloor ? '（下限）' : ''}</b></span>
    </span>`;
  }
  function logEntryHtml(e, q) {
    const group = entryGroup(e.kind);
    const tag = TAG_LABELS[e.kind] || '战报';
    const side = e.side === 'A' ? 'A' : e.side === 'B' ? 'B' : '';
    const calc = logFilters.calc && e.detailText
      ? `<span class="calc-wrap"><span class="calc-line"><b>计算</b> · ${esc(e.detailText)}<button type="button" class="mods-toggle" aria-expanded="false">增减伤详情</button></span>${modsDetailHtml(e)}</span>` : '';
    return `<div class="log-entry k-${group}">
      ${side ? `<span class="l-side ${side}">${side === 'A' ? '攻' : '守'}</span>` : '<span class="l-side none"></span>'}
      <span class="l-tag">${esc(tag)}</span>
      <span class="l-text">${highlight(e.text || '', q)}${calc}</span>
    </div>`;
  }
  $('#logContainer').addEventListener('click', ev => {
    const modsBtn = ev.target.closest('.mods-toggle');
    if (modsBtn) {
      const wrap = modsBtn.closest('.calc-wrap');
      const detail = wrap && wrap.querySelector('.mods-detail');
      if (detail) {
        const opening = detail.hidden;
        detail.hidden = !opening;
        modsBtn.setAttribute('aria-expanded', String(opening));
      }
      return;
    }
    const head = ev.target.closest('.log-block-head');
    if (!head) return;
    const block = head.closest('.log-block');
    const index = Number(block.dataset.blockIndex);
    if (block.classList.toggle('collapsed')) collapsedBlocks.add(index);
    else collapsedBlocks.delete(index);
  });
  $('#btnExpandAll').addEventListener('click', () => {
    collapsedBlocks.clear();
    $$('#logContainer .log-block').forEach(b => b.classList.remove('collapsed'));
  });
  $('#logRound').addEventListener('change', ev => { logFilters.round = ev.target.value; renderLog(); });
  $('#logType').addEventListener('change', ev => { logFilters.type = ev.target.value; renderLog(); });
  $('#logSide').addEventListener('change', ev => { logFilters.side = ev.target.value; renderLog(); });
  $('#logCalc').addEventListener('change', ev => { logFilters.calc = ev.target.checked; renderLog(); });
  $('#logCollapse').addEventListener('change', ev => {
    logFilters.collapse = ev.target.checked;
    if (!logFilters.collapse) {
      result && result.log.forEach((b, i) => { if (b.kind === 'prep' || b.kind === 'prepDone') collapsedBlocks.delete(i); });
    }
    renderLog();
  });
  $('#logSearch').addEventListener('input', debounce(ev => {
    logFilters.q = ev.target.value;
    renderLog();
  }, 160));
  $('#reportTabs').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-rtab]');
    if (btn) setReportTab(btn.dataset.rtab);
  });
  function setReportTab(tab) {
    reportTab = tab;
    $$('#reportTabs .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.rtab === tab));
    $('#reportLogView').hidden = tab !== 'log';
    $('#reportTacticView').hidden = tab !== 'tactics';
    $('#reportStatsView').hidden = tab !== 'stats';
    $('#reportLineupView').hidden = tab !== 'lineup';
    if (tab === 'log') renderLog();
  }

  function renderTacticStatsView() {
    const host = $('#reportTacticView');
    if (!host || !result) return;
    const kindLabels = { active: '主动', chase: '追击', command: '指挥', passive: '被动' };
    const sides = ['A', 'B'].map(side => {
      const team = result.teams[side];
      const heroes = team.heroes.slice().sort((a, b) => b.posIndex - a.posIndex);
      let sumDamage = 0, sumHeal = 0, sumBoost = 0;
      const cards = heroes.map(h => {
        const stats = h.tacticStats || {};
        const items = [];
        const normal = stats.normal || {};
        const normalDamage = Math.round(normal.damage || 0);
        const normalCasts = normal.casts || 0;
        if (normalDamage > 0 || normalCasts > 0) {
          items.push({
            name: '普通攻击', tag: '普攻',
            count: `攻击 ${fmt(normalCasts)} 次`,
            damage: normalDamage, heal: 0, boost: 0
          });
        }
        for (const t of h.tactics) {
          const s = stats[t.id] || {};
          const damage = Math.round(s.damage || 0);
          const heal = Math.round(s.heal || 0);
          const boost = Math.round(s.boost || 0);
          const isCommand = t.kind === 'command' || t.kind === 'passive';
          const counts = [];
          if (isCommand) {
            if (damage > 0 && s.damageHits > 0) counts.push(`触发 ${fmt(s.damageHits)} 次`);
            if (heal > 0 && s.healHits > 0) counts.push(`恢复 ${fmt(s.healHits)} 次`);
            if (!counts.length) {
              const def = tacticById.get(t.id);
              const phases = (def && def.phases) || [];
              const windows = phases.map(p => p.window && p.window.minRound).filter(Boolean);
              const minRound = windows.length ? Math.min.apply(null, windows) : 0;
              const prepOnly = phases.length > 0 && phases.every(p => p.on === 'prep');
              counts.push(minRound && result.rounds < minRound
                ? `第 ${minRound} 回合起生效`
                : (prepOnly ? '生效 1 次' : '生效'));
            }
          } else {
            counts.push(`发动 ${fmt(s.casts || 0)} 次`);
            if (heal > 0 && s.healHits > 0) counts.push(`恢复 ${fmt(s.healHits)} 次`);
          }
          items.push({
            name: t.name,
            tag: (kindLabels[t.kind] || t.kind || '战法') + (t.source === 'main' ? ' · 自带' : ' · 学习'),
            count: counts.join(' · '),
            damage, heal, boost
          });
        }
        for (const it of items) { sumDamage += it.damage; sumHeal += it.heal; sumBoost += it.boost; }
        const lines = items.map(it => `<div class="tactic-line">
          <div class="tl-head">
            <span class="tl-name">${esc(it.name)}</span>
            <span class="tl-tag">${esc(it.tag)}</span>
          </div>
          <div class="tl-metrics">
            ${it.count ? `<span class="tm tm-count">${esc(it.count)}</span>` : ''}
            ${it.damage > 0 ? `<span class="tm tm-dmg"><em>杀伤</em><b>${fmt(it.damage)}</b></span>` : ''}
            ${it.heal > 0 ? `<span class="tm tm-heal"><em>恢复</em><b>${fmt(it.heal)}</b></span>` : ''}
            ${it.boost > 0 ? `<span class="tm tm-boost"><em>增伤</em><b>+${fmt(it.boost)}</b></span>` : ''}
          </div>
        </div>`).join('');
        return `<article class="tactic-hero">
          <header class="tactic-hero-head">
            <span class="th-pos">${esc(h.posName)}</span>
            <b class="th-name">${esc(h.name)}</b>
            <span class="th-meta"><span>Lv.${h.level}</span><span>${esc(h.troopName)}</span><span>余兵 ${fmt(h.troops)}</span></span>
          </header>
          ${lines ? `<div class="tactic-lines">${lines}</div>` : '<p class="tactic-hero-empty">本场无输出、恢复或增伤贡献</p>'}
        </article>`;
      }).join('');
      const totals = [
        sumDamage > 0 ? `<span class="tt tt-dmg"><em>直接杀伤</em><b>${fmt(sumDamage)}</b></span>` : '',
        sumHeal > 0 ? `<span class="tt tt-heal"><em>恢复</em><b>${fmt(sumHeal)}</b></span>` : '',
        sumBoost > 0 ? `<span class="tt tt-boost"><em>增伤</em><b>+${fmt(sumBoost)}</b></span>` : ''
      ].join('');
      const role = side === 'A' ? '攻方' : '守方';
      const customName = team.name && team.name !== role ? team.name : '';
      return `<section class="tactic-panel side-${side}">
        <header class="tactic-panel-head">
          <div class="tph-title">
            <span class="tph-side">${role}</span>
            <h3>${customName ? esc(customName) + ' · ' : ''}战法统计</h3>
          </div>
          <div class="tactic-totals">${totals || '<span class="tt tt-none">本场无战法贡献</span>'}</div>
        </header>
        <div class="tactic-heroes">${cards}</div>
      </section>`;
    }).join('');
    host.innerHTML = `<div class="tactic-legend">
      <span><b>杀伤</b> 该战法直接造成的兵力损失</span>
      <span><b>恢复</b> 该战法恢复的兵力</span>
      <span><b>增伤</b> 该战法为队友提供增伤或对敌易伤，使队友额外多造成的兵力损失（不含拥有者自身），按贡献占比分摊</span>
      <span>增伤已包含在杀伤中，并非额外伤害；数值为 0 的项目不显示</span>
      <span>未造成杀伤或恢复的战法仍会列出，并标注发动 / 生效情况</span>
      <span>触发型战法（如其徐如林）的伤害计入该战法自身</span>
    </div>
    <div class="tactic-grid">${sides}</div>`;
  }

  function renderStatsView() {
    const host = $('#reportStatsView');
    if (!host || !result) return;
    const allUnits = result.units.slice();
    const mvp = allUnits.slice().sort((a, b) => (b.stats.dealt || 0) - (a.stats.dealt || 0))[0];
    const panels = ['A', 'B'].map(side => {
      const team = result.teams[side];
      const heroes = team.heroes.slice().sort((a, b) => (b.stats.dealt || 0) - (a.stats.dealt || 0));
      const totals = heroes.reduce((acc, h) => {
        acc.dealt += h.stats.dealt || 0;
        acc.taken += h.stats.taken || 0;
        acc.healed += h.stats.healed || 0;
        acc.kills += h.stats.kills || 0;
        acc.normal += h.stats.normalAttacks || 0;
        acc.tactic += h.stats.tactics || 0;
        acc.dodges += h.stats.dodges || 0;
        acc.crits += h.stats.crits || 0;
        acc.dot += h.stats.dotDamage || 0;
        return acc;
      }, { dealt: 0, taken: 0, healed: 0, kills: 0, normal: 0, tactic: 0, dodges: 0, crits: 0, dot: 0 });
      const maxDealt = Math.max(1, ...heroes.map(h => h.stats.dealt || 0));
      const rows = heroes.map(h => {
        const pctHp = h.initialTroops > 0 ? h.troops / h.initialTroops * 100 : 0;
        const hpCls = pctHp <= 30 ? ' low' : pctHp <= 60 ? ' mid' : '';
        return `<tr>
          <td class="u-name">${esc(h.name)}${mvp && mvp.uid === h.uid ? '<span class="mvp-mark">MVP</span>' : ''}<small>${esc(h.posName)}</small></td>
          <td>${esc(h.troopName)}</td>
          <td class="num">${fmt(h.troops)} / ${fmt(h.initialTroops)}<span class="hp-bar${hpCls}"><i style="width:${Math.max(0, Math.min(100, pctHp))}%"></i></span></td>
          <td class="num">${fmt(h.wounded)}</td>
          <td class="num">${fmt(h.lost)}</td>
          <td class="num">${fmt(h.stats.dealt)}${h.stats.dotDamage ? `<small style="color:#a3906f">（持续${fmt(h.stats.dotDamage)}）</small>` : ''}</td>
          <td class="num">${fmt(h.stats.taken)}</td>
          <td class="num">${fmt(h.stats.healed)}</td>
          <td class="num">${fmt(h.stats.kills)}</td>
          <td class="num">${fmt(h.stats.normalAttacks)}</td>
          <td class="num">${fmt(h.stats.tactics)}</td>
          <td class="num">${fmt(h.stats.dodges)}</td>
          <td class="num">${fmt(h.stats.crits)}</td>
        </tr>`;
      }).join('');
      const bars = heroes.map(h => `<div class="bar-item side-${side}">
        <span class="bl-name">${esc(h.name)} · ${esc(h.posName)}</span>
        <span class="bl-track"><i style="width:${Math.max(1, Math.round((h.stats.dealt || 0) / maxDealt * 100))}%"></i></span>
        <span class="bl-val">${fmt(h.stats.dealt)}</span>
      </div>`).join('');
      return `<section class="stats-panel">
        <header class="stats-panel-head"><h3>${esc(team.name)} · 数据</h3><span>${side === 'A' ? '攻方' : '守方'} · 余兵 ${fmt(team.troops)} · 伤兵 ${fmt(team.wounded)}</span></header>
        <div class="stat-big-grid">
          <div class="stat-big"><span class="n">${fmt(totals.dealt)}</span><span class="l">造成伤害</span></div>
          <div class="stat-big"><span class="n">${fmt(totals.taken)}</span><span class="l">承受伤害</span></div>
          <div class="stat-big"><span class="n">${fmt(totals.healed)}</span><span class="l">恢复兵力</span></div>
          <div class="stat-big"><span class="n">${fmt(totals.kills)}</span><span class="l">击杀</span></div>
          <div class="stat-big"><span class="n">${fmt(totals.tactic)}</span><span class="l">战法释放</span></div>
          <div class="stat-big"><span class="n">${fmt(totals.crits)}</span><span class="l">暴击次数</span></div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr>
              <th>武将</th><th>兵种</th><th>兵力 / 初始</th><th>伤兵</th><th>损失</th>
              <th>造成伤害</th><th>承受伤害</th><th>恢复</th><th>击杀</th>
              <th>普攻</th><th>战法</th><th>规避</th><th>暴击</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <div class="detail-section"><h4>伤害构成</h4><div class="bar-list">${bars}</div></div>
      </section>`;
    }).join('');
    host.innerHTML = panels;
  }

  function renderLineupView() {
    const host = $('#reportLineupView');
    if (!host || !result) return;
    const sides = ['A', 'B'].map(side => {
      const team = result.teams[side];
      const heroes = team.heroes.slice().sort((a, b) => b.posIndex - a.posIndex);
      return `<section class="lineup-side side-${side}">
        <h3>${esc(team.name)} · 出战阵容</h3>
        <div class="detail-subtitle" style="margin:-4px 0 8px">士气 ${team.morale}${team.faction ? ' · ' + esc(team.faction) + '阵营加成 ' + pct(team.factionPct) : ''}${team.system ? ' · ' + esc(team.systemName || systemName(team.system)) + '兵种加成 ' + pct(team.systemPct) : ''}</div>
        ${heroes.map(h => `<div class="lineup-hero ${h.dead ? 'dead' : ''}">
          <div class="lineup-avatar" data-country="${esc((heroByUniqueName.get(h.uniqueName) || {}).country || '')}">${esc(h.name.slice(0, 1))}</div>
          <div class="lh-body">
            <div class="lh-title">${esc(h.name)}
              <span class="country-tag">${esc(h.posName)} · ${h.level}级</span>
              ${h.dead ? '<span class="country-tag" style="color:#b25c4b">阵亡</span>' : ''}
            </div>
            <div class="lh-sub">${esc(h.troopName)} · ${fmt(h.troops)} / ${fmt(h.initialTroops)} 兵力 · 伤兵 ${fmt(h.wounded)} · 攻击 ${Math.round(h.statsFinal.attack)} 防御 ${Math.round(h.statsFinal.def)} 谋略 ${Math.round(h.statsFinal.ruse)} 速度 ${Math.round(h.statsFinal.speed)}</div>
            <div class="lh-tactics">
              ${h.tactics.map(t => `<span class="lh-chip">${t.source === 'main' ? '自带' : '学习'}【${esc(t.name)}】</span>`).join('')}
              ${h.treasureName ? `<span class="lh-chip">宝物 · ${esc(h.treasureName)}</span>` : ''}
              ${(h.traitNames || []).filter(Boolean).map(n => `<span class="lh-chip">${esc(n)}</span>`).join('')}
            </div>
            <div class="lh-stats">造成 ${fmt(h.stats.dealt)} · 承受 ${fmt(h.stats.taken)} · 恢复 ${fmt(h.stats.healed)} · 击杀 ${h.stats.kills}</div>
          </div>
        </div>`).join('')}
      </section>`;
    }).join('');
    host.innerHTML = `<div class="lineup-grid">${sides}</div>`;
  }

  /* ------------------------------------------------------------------ *
   * 战报导出
   * ------------------------------------------------------------------ */
  function buildReportText() {
    if (!result) return '';
    const lines = [];
    lines.push('战斗模拟器 · 战报');
    if (batchResult) {
      const b = batchResult;
      const rate = n => (n / Math.max(1, b.total) * 100).toFixed(1) + '%';
      const lineup = side => result.teams[side].heroes.slice().sort((x, y) => x.posIndex - y.posIndex).map(h => h.name).join('、');
      lines.push(`批量模拟 ${fmt(b.total)} 局（基准种子 ${b.baseSeed}，每局派生随机种子）`);
      lines.push(`攻方胜率 ${rate(b.wins)} · 平率 ${rate(b.draws)} · 守方胜率 ${rate(b.losses)}`);
      lines.push(`攻方胜 ${fmt(b.wins)} · 平 ${fmt(b.draws)} · 守方胜 ${fmt(b.losses)}（以攻方视角）`);
      lines.push(`攻方阵容：${lineup('A')} ｜ 守方阵容：${lineup('B')}`);
      lines.push(`平均 ${(b.roundsSum / Math.max(1, b.total)).toFixed(1)} 回合 · 用时 ${(b.elapsedMs / 1000).toFixed(1)} 秒${b.threads > 1 ? ` · ${b.threads} 线程并行` : ''}`);
      lines.push(`代表局：${b.sampleWinner === 'draw' ? '平局' : (b.sampleWinner === 'A' ? '攻方获胜' : '守方获胜')}，${b.sampleRounds} 回合，随机种子 ${b.sampleSeed}（最接近整体胜率分布）`);
      lines.push('');
      lines.push('—— 代表性详细战报 ——');
    }
    lines.push(`${result.teams.A.name}（攻方） vs ${result.teams.B.name}（守方）`);
    lines.push(`随机种子 ${result.seed} · ${result.terrain === 'city' ? '城池/要塞' : '野外'} · 第 ${result.rounds} 回合结束`);
    lines.push(`结果：${result.winner === 'draw' ? '平局' : result.winnerName + ' 胜利'}`);
    lines.push('');
    for (const block of result.log) {
      lines.push(`【${block.title}】`);
      for (const e of block.entries) {
        lines.push(`[${TAG_LABELS[e.kind] || e.kind}] ${e.text}`);
        if (e.detailText) lines.push(`    计算：${e.detailText}`);
      }
      lines.push('');
    }
    lines.push('【武将结算】');
    for (const side of ['A', 'B']) {
      lines.push(`— ${result.teams[side].name} —`);
      for (const h of result.teams[side].heroes) {
        lines.push(`${h.posName} ${h.name} Lv.${h.level}：${h.troops}/${h.initialTroops} 兵力，伤兵 ${h.wounded}，损失 ${h.lost}，造成 ${h.stats.dealt}，承受 ${h.stats.taken}，恢复 ${h.stats.healed}，击杀 ${h.stats.kills}${h.dead ? '，阵亡' : ''}`);
      }
    }
    return lines.join('\n');
  }
  function copyReport() {
    const text = buildReportText();
    if (!text) return;
    const done = () => toast('战报已复制到剪贴板', 'good');
    const fail = () => toast('复制失败，请使用「下载战报」', 'bad');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done, fail));
    } else {
      fallbackCopy(text, done, fail);
    }
  }
  function fallbackCopy(text, done, fail) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) done(); else fail();
    } catch (err) {
      fail();
    }
  }
  function downloadReport() {
    if (!result) return;
    const text = buildReportText();
    const blob = new Blob(['\ufeff' + text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const batchTag = batchResult ? `批量${batchResult.total}局_` : '';
    a.download = `战报_${batchTag}${result.seed}_${result.rounds}回合.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1200);
    toast('战报已下载', 'good');
  }
  function collectReportStyles() {
    let css = '';
    for (const sheet of document.styleSheets) {
      let rules;
      try {
        rules = sheet.cssRules;
      } catch (err) {
        continue;
      }
      for (const rule of rules) css += rule.cssText + '\n';
    }
    return css;
  }
  function buildBriefHtml() {
    const versus = $('#summaryGrid .battle-versus');
    const tacticView = $('#reportTacticView');
    if (!versus || !tacticView) return '';
    const tacticClone = tacticView.cloneNode(true);
    tacticClone.removeAttribute('hidden');
    tacticClone.removeAttribute('id');
    const A = result.teams.A, B = result.teams.B;
    const winnerText = result.winner === 'draw' ? '平局' : (result.winner === 'A' ? '攻方胜利' : '守方胜利');
    const tags = [`<span class="brief-tag win">${esc(winnerText)} · ${result.rounds} 回合</span>`];
    if (batchResult) {
      const b = batchResult;
      const total = Math.max(1, b.total);
      const rate = n => (n / total * 100).toFixed(1) + '%';
      tags.push(`<span class="brief-tag">批量 ${fmt(b.total)} 局</span>`);
      tags.push(`<span class="brief-tag">攻方胜率 ${rate(b.wins)} · 平率 ${rate(b.draws)}</span>`);
      tags.push(`<span class="brief-tag">平均 ${(b.roundsSum / total).toFixed(1)} 回合</span>`);
      tags.push(`<span class="brief-tag">基准种子 ${b.baseSeed} · 代表局 ${b.sampleSeed}</span>`);
    } else {
      tags.push('<span class="brief-tag">单局推演</span>');
      tags.push(`<span class="brief-tag">随机种子 ${result.seed}</span>`);
      tags.push(`<span class="brief-tag">${result.terrain === 'city' ? '城池 / 要塞' : '野外'}</span>`);
    }
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    return `<div class="brief-root">
      <header class="brief-head">
        <div class="brief-brand">
          <span class="brief-seal">率</span>
          <div>
            <div class="brief-kicker">战斗模拟器</div>
            <h1 class="brief-title">战报简报</h1>
          </div>
        </div>
        <div class="brief-meta">
          <div class="brief-matchup"><b>${esc(A.name)}</b><span>VS</span><b>${esc(B.name)}</b></div>
          <div class="brief-tags">${tags.join('')}</div>
        </div>
      </header>
      <section class="brief-section">${versus.outerHTML}</section>
      <section class="brief-section">
        <div class="brief-section-head">
          <span class="brief-section-title">战法统计</span>
          <span class="brief-section-note">仅统计本局实际造成的杀伤、恢复与队友增伤</span>
        </div>
        ${tacticClone.outerHTML}
      </section>
      <footer class="brief-foot">
        <span>战斗模拟器 · 本地推演数据</span>
        <span>生成于 ${stamp}</span>
      </footer>
    </div>`;
  }
  function loadBriefImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('简报图片渲染失败'));
      img.src = src;
    });
  }
  async function buildBriefPng() {
    const css = collectReportStyles();
    const html = buildBriefHtml();
    if (!css) throw new Error('无法读取页面样式');
    if (!html) throw new Error('缺少简报内容');
    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.style.cssText = 'position:fixed;left:-100000px;top:0;width:1200px;height:6000px;border:0;visibility:hidden;pointer-events:none;';
    document.body.appendChild(iframe);
    try {
      const loaded = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('简报排版超时')), 10000);
        iframe.onload = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      iframe.srcdoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head><body style="margin:0;background:#eef7f1">${html}</body></html>`;
      await loaded;
      const doc = iframe.contentDocument;
      if (!doc) throw new Error('简报排版失败');
      if (doc.fonts && doc.fonts.ready) await doc.fonts.ready;
      const root = doc.querySelector('.brief-root');
      if (!root) throw new Error('简报内容为空');
      const rect = root.getBoundingClientRect();
      const width = Math.ceil(rect.width);
      const height = Math.ceil(rect.height);
      if (!width || !height) throw new Error('简报尺寸异常');
      const svgNs = 'http://www.w3.org/2000/svg';
      const xhtmlNs = 'http://www.w3.org/1999/xhtml';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('xmlns', svgNs);
      svg.setAttribute('width', String(width));
      svg.setAttribute('height', String(height));
      const foreign = document.createElementNS(svgNs, 'foreignObject');
      foreign.setAttribute('width', '100%');
      foreign.setAttribute('height', '100%');
      const wrap = document.createElement('div');
      wrap.setAttribute('xmlns', xhtmlNs);
      const style = document.createElement('style');
      style.textContent = css.replace(/:root/g, '.brief-root');
      wrap.appendChild(style);
      const holder = document.createElement('div');
      holder.innerHTML = root.outerHTML;
      while (holder.firstChild) wrap.appendChild(holder.firstChild);
      foreign.appendChild(wrap);
      svg.appendChild(foreign);
      const svgUrl = 'data:image/svg+xml;charset=utf-8,' +
        encodeURIComponent(new XMLSerializer().serializeToString(svg));
      const img = await loadBriefImage(svgUrl);
      const scale = 2;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建画布');
      ctx.fillStyle = '#eef7f1';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, width, height);
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob(b => b ? resolve(b) : reject(new Error('图片编码失败')), 'image/png');
      });
      return blob;
    } finally {
      iframe.remove();
    }
  }
  async function downloadBrief() {
    if (!result) return;
    const btn = $('#btnDownloadBrief');
    if (btn && btn.disabled) return;
    const label = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '生成中…';
    }
    try {
      const blob = await buildBriefPng();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const batchTag = batchResult ? `批量${batchResult.total}局_` : '';
      a.download = `战报简报_${batchTag}${result.seed}_${result.rounds}回合.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1200);
      toast('简报图片已下载', 'good');
    } catch (err) {
      console.error(err);
      toast('简报生成失败，请稍后重试', 'bad');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = label;
      }
    }
  }
  $('#btnCopyReport').addEventListener('click', copyReport);
  $('#btnDownloadReport').addEventListener('click', downloadReport);
  $('#btnDownloadBrief').addEventListener('click', downloadBrief);

  /* ------------------------------------------------------------------ *
   * 图鉴
   * ------------------------------------------------------------------ */
  function codexChip(label, key, value, text, active) {
    return `<button type="button" class="chip ${active ? 'active' : ''}" data-cf="${key}" data-v="${esc(value)}">${esc(text)}</button>`;
  }
  function filteredHeroes() {
    const q = codex.q.trim().toLowerCase();
    return DATA.heroes.filter(h => {
      if (codex.filters.country !== 'all' && h.country !== codex.filters.country) return false;
      if (codex.filters.system !== 'all' && h.system !== codex.filters.system) return false;
      if (codex.filters.quality !== 'all' && h.quality !== codex.filters.quality) return false;
      if (!q) return true;
      return (h.name + ' ' + h.uniqueName + ' ' + h.country + ' ' + h.tacticName + ' ' + (h.tacticDesc || '') + ' ' + (h.groupName || '')).toLowerCase().includes(q);
    }).sort((a, b) =>
      (QUALITY_HERO_RANK[b.quality] || 0) - (QUALITY_HERO_RANK[a.quality] || 0) ||
      (b.cost || 0) - (a.cost || 0) ||
      a.name.localeCompare(b.name, 'zh')
    );
  }
  function filteredTactics() {
    const q = codex.q.trim().toLowerCase();
    return DATA.tactics.filter(t => {
      if (codex.filters.kind !== 'all' && t.kind !== codex.filters.kind) return false;
      if (codex.filters.quality !== 'all' && t.quality !== codex.filters.quality) return false;
      if (!q) return true;
      return (t.name + ' ' + (t.rawDesc || '') + ' ' + (t.effectTags || '') + ' ' + (t.soldierType || '') + ' ' + (t.targetType || '')).toLowerCase().includes(q);
    }).sort((a, b) =>
      (QUALITY_TACTIC_RANK[b.quality] || 0) - (QUALITY_TACTIC_RANK[a.quality] || 0) ||
      a.name.localeCompare(b.name, 'zh')
    );
  }
  function filteredTreasures() {
    const q = codex.q.trim().toLowerCase();
    return DATA.treasures.filter(t => {
      if (codex.filters.quality !== 'all' && t.quality !== codex.filters.quality) return false;
      if (codex.filters.type !== 'all' && t.type !== codex.filters.type) return false;
      if (!q) return true;
      return (t.name + ' ' + (t.skillDesc || '') + ' ' + (t.desc || '') + ' ' + (t.skillNames || []).join(' ')).toLowerCase().includes(q);
    }).sort((a, b) =>
      (QUALITY_TREASURE_RANK[b.quality] || 0) - (QUALITY_TREASURE_RANK[a.quality] || 0) ||
      a.name.localeCompare(b.name, 'zh')
    );
  }
  function filteredTroops() {
    const q = codex.q.trim().toLowerCase();
    return DATA.advancedTroops.filter(t => !q || (t.name + ' ' + t.desc + ' ' + systemName(t.system)).toLowerCase().includes(q));
  }
  function filteredTraits() {
    const q = codex.q.trim().toLowerCase();
    return DATA.generalTraits.filter(t => !q || (t.name + ' ' + t.desc + ' ' + systemName(t.system)).toLowerCase().includes(q));
  }
  function filteredEntries() {
    const q = codex.q.trim().toLowerCase();
    const base = KMODE ? DATA.entries.filter(e => KMODE_ENTRY_NAMES.has(e.name)) : DATA.entries;
    return base.filter(e => {
      if (codex.filters.entryQuality !== 'all' && String(e.quality) !== codex.filters.entryQuality) return false;
      if (codex.filters.gear !== 'all' && String(e.gearType) !== codex.filters.gear) return false;
      if (!q) return true;
      const tier = treasureTierOf(e.name);
      return (e.name + ' ' + e.id + ' ' + (tier ? tier.group : '') + ' ' + treasureTierRangeText(tier)).toLowerCase().includes(q);
    }).sort((a, b) => (b.quality - a.quality) || (b.advance - a.advance) || a.name.localeCompare(b.name, 'zh'));
  }

  function renderCodex() {
    const tab = codex.tab;
    $$('#codexTabs .codex-tab').forEach(b => b.classList.toggle('active', b.dataset.ctab === tab));
    const toolbar = $('#codexToolbar');
    if (!toolbar) return;
    const qValue = esc(codex.q);
    let filters = '';
    if (tab === 'heroes') {
      filters = `<div class="codex-filters"><span class="filter-label">阵营</span>
        ${codexChip('全部', 'country', 'all', '全部', codex.filters.country === 'all')}
        ${COUNTRY_ORDER.map(c => codexChip(c, 'country', c, c, codex.filters.country === c)).join('')}
        </div><div class="codex-filters"><span class="filter-label">兵系</span>
        ${codexChip('全部', 'system', 'all', '全部', codex.filters.system === 'all')}
        ${SYSTEM_ORDER.map(s => codexChip(s, 'system', s, systemName(s), codex.filters.system === s)).join('')}
        </div><div class="codex-filters"><span class="filter-label">品质</span>
        ${codexChip('全部', 'quality', 'all', '全部', codex.filters.quality === 'all')}
        ${codexChip(heroQualityStars('4-SR'), 'quality', '4-SR', heroQualityStars('4-SR'), codex.filters.quality === '4-SR')}
        ${codexChip(heroQualityStars('3-R'), 'quality', '3-R', heroQualityStars('3-R'), codex.filters.quality === '3-R')}
        ${codexChip(heroQualityStars('2-UC'), 'quality', '2-UC', heroQualityStars('2-UC'), codex.filters.quality === '2-UC')}
      </div>`;
    } else if (tab === 'tactics') {
      filters = `<div class="codex-filters"><span class="filter-label">类型</span>
        ${codexChip('all', 'kind', 'all', '全部', codex.filters.kind === 'all')}
        ${TACTIC_KIND_ORDER.map(k => codexChip(k, 'kind', k, kindLabel(k), codex.filters.kind === k)).join('')}
        </div><div class="codex-filters"><span class="filter-label">品质</span>
        ${codexChip('all', 'quality', 'all', '全部', codex.filters.quality === 'all')}
        ${['S', 'A', 'B', 'C', 'D'].map(k => codexChip(k, 'quality', k, k, codex.filters.quality === k)).join('')}
      </div>`;
    } else if (tab === 'treasures') {
      filters = `<div class="codex-filters"><span class="filter-label">品质</span>
        ${codexChip('all', 'quality', 'all', '全部', codex.filters.quality === 'all')}
        ${TREASURE_QUALITY_ORDER.map(k => codexChip(k, 'quality', k, k, codex.filters.quality === k)).join('')}
        </div><div class="codex-filters"><span class="filter-label">类型</span>
        ${codexChip('all', 'type', 'all', '全部', codex.filters.type === 'all')}
        ${[...new Set(DATA.treasures.map(t => t.type))].map(k => codexChip(k, 'type', k, k, codex.filters.type === k)).join('')}
      </div>`;
    } else if (tab === 'entries') {
      filters = `<div class="codex-filters"><span class="filter-label">品质</span>
        <select class="codex-select" data-cf-select="entryQuality">
          <option value="all" ${codex.filters.entryQuality === 'all' ? 'selected' : ''}>全部品质</option>
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(q => `<option value="${q}" ${codex.filters.entryQuality === String(q) ? 'selected' : ''}>品质 ${q}</option>`).join('')}
        </select></div>
        <div class="codex-filters"><span class="filter-label">装备类型</span>
        <select class="codex-select" data-cf-select="gear">
          <option value="all" ${codex.filters.gear === 'all' ? 'selected' : ''}>全部类型</option>
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(g => `<option value="${g}" ${codex.filters.gear === String(g) ? 'selected' : ''}>类型 ${g}</option>`).join('')}
        </select></div>`;
    }
    toolbar.innerHTML = `<div class="codex-search"><input id="codexSearch" type="search" placeholder="${tab === 'heroes' ? '搜索武将名、阵营、自带战法' : tab === 'tactics' ? '搜索战法名、描述、效果标签' : tab === 'treasures' ? '搜索宝物名、技能、描述' : tab === 'entries' ? '搜索词条名或编号' : '搜索兵种、特性'}" value="${qValue}"></div>${filters}`;
    renderCodexMeta();
    renderCodexContent();
  }
  function renderCodexMeta() {
    const meta = $('#codexMeta');
    if (!meta) return;
    let total = 0, shown = 0;
    if (codex.tab === 'heroes') { total = filteredHeroes().length; shown = Math.min(codex.limit, total); }
    else if (codex.tab === 'tactics') { total = filteredTactics().length; shown = Math.min(codex.limit, total); }
    else if (codex.tab === 'treasures') { total = filteredTreasures().length; shown = Math.min(codex.limit, total); }
    else if (codex.tab === 'troops') { total = filteredTroops().length; shown = total; }
    else if (codex.tab === 'traits') { total = filteredTraits().length; shown = total; }
    else if (codex.tab === 'entries') { total = filteredEntries().length; shown = Math.min(codex.limit, total); }
    const tabName = { heroes: '武将', tactics: '战法', treasures: '宝物', troops: '兵种', traits: '兵种特性', entries: '宝物词条' }[codex.tab];
    meta.innerHTML = `<span>${tabName} · 共 ${fmt(total)} 条${shown < total ? '，当前显示 ' + fmt(shown) + ' 条' : ''}</span><span>点击条目查看详情${codex.tab === 'heroes' ? '，可一键编入阵容' : ''}</span>`;
  }
  function renderCodexContent() {
    const host = $('#codexContent');
    if (!host) return;
    const tab = codex.tab;
    if (tab === 'heroes') {
      const list = filteredHeroes();
      const cards = list.slice(0, codex.limit).map(h => `<button type="button" class="codex-card has-ribbon hero-codex" data-codex="hero" data-id="${h.id}">
        <span class="codex-ribbon" data-country="${esc(h.country)}">${esc(h.country)}</span>
        <div class="codex-card-head"><h4>${esc(h.name)}</h4>${heroQualityBadge(h.quality)}${heroSimBadge(h)}</div>
        <div class="codex-sub">${esc(h.country)} · ${esc(systemName(h.system))} · ${h.cost}c · 距离 ${h.distance}</div>
        <div class="codex-desc">自带【${esc(h.tacticName || '无')}】：${esc(h.tacticDesc || '')}</div>
        <div class="codex-tags">
          <span>攻 ${h.attack}</span><span>防 ${h.def}</span><span>谋 ${h.ruse}</span><span>速 ${h.speed}</span><span class="card-stars ${heroQualityClass(h.quality)}">${heroQualityStars(h.quality)}</span>
        </div>
      </button>`).join('');
      host.innerHTML = `<div class="codex-grid">${cards || '<div class="detail-empty" style="padding:24px">没有符合条件的武将</div>'}</div>` + (list.length > codex.limit ? `<button type="button" class="load-more" data-act="codex-more">加载更多武将（剩余 ${list.length - codex.limit}）</button>` : '');
    } else if (tab === 'tactics') {
      const list = filteredTactics();
      const cards = list.slice(0, codex.limit).map(t => `<button type="button" class="codex-card" data-codex="tactic" data-id="${t.id}">
        <div class="codex-card-head"><h4>${esc(t.name)}</h4><i class="q-badge ${tacticQualityClass(t.quality)}">${esc(t.quality)}</i><span class="kind-chip ${esc(t.kind)}">${esc(kindLabel(t.kind))}</span>${simStatusBadge(t)}</div>
        <div class="codex-sub">发动率 ${esc(tacticProbText(t))} · ${esc(t.targetType || '')}${t.soldierType ? ' · ' + esc(t.soldierType) : ''}</div>
        <div class="codex-desc">${esc(t.rawDesc || '')}</div>
        <div class="codex-tags">${String(t.effectTags || '').split(/[;；,，]/).filter(Boolean).slice(0, 4).map(x => `<span>${esc(x.trim())}</span>`).join('')}</div>
      </button>`).join('');
      host.innerHTML = `<div class="codex-grid wide-grid">${cards || '<div class="detail-empty" style="padding:24px">没有符合条件的战法</div>'}</div>` + (list.length > codex.limit ? `<button type="button" class="load-more" data-act="codex-more">加载更多战法（剩余 ${list.length - codex.limit}）</button>` : '');
    } else if (tab === 'treasures') {
      const list = filteredTreasures();
      const cards = list.slice(0, codex.limit).map(t => `<button type="button" class="codex-card" data-codex="treasure" data-id="${t.id}">
        <div class="codex-card-head"><h4>${esc(t.name)}</h4><i class="q-badge ${treasureQualityClass(t.quality)}">${esc(t.quality)}</i></div>
        <div class="codex-sub">${esc(t.type || '其他')} · ${(t.skillNames || []).length} 项技能</div>
        <div class="codex-desc">${esc(t.skillDesc || '')}</div>
        <div class="codex-tags">${(t.skillNames || []).map(n => `<span>${esc(n)}</span>`).join('')}</div>
      </button>`).join('');
      host.innerHTML = `<div class="codex-grid">${cards || '<div class="detail-empty" style="padding:24px">没有符合条件的宝物</div>'}</div>` + (list.length > codex.limit ? `<button type="button" class="load-more" data-act="codex-more">加载更多宝物（剩余 ${list.length - codex.limit}）</button>` : '');
    } else if (tab === 'troops') {
      const list = filteredTroops();
      const groups = SYSTEM_ORDER.map(sys => {
        const items = list.filter(t => t.system === sys);
        if (!items.length) return '';
        return `<section class="troop-group">
          <div class="troop-group-head"><span class="sys-seal">${esc(sys)}</span><h3>${esc(systemName(sys))}进阶兵种</h3><span>${items.length} 种</span></div>
          <div class="codex-grid">${items.map(t => `<button type="button" class="codex-card" data-codex="troop" data-id="${esc(t.name)}">
            <div class="codex-card-head"><h4>${esc(t.name)}</h4><span class="country-tag">${esc(systemName(t.system))}</span></div>
            <div class="codex-desc">${esc(t.desc)}</div>
            <div class="codex-tags">${(t.special || []).map(s => `<span>${esc(s)}</span>`).join('')}${(t.mods || []).slice(0, 3).map(m => `<span>${m.side === 'dealt' ? '增伤' : '减伤'} ${esc(DTYPE_NAMES[m.dtype] || m.dtype)} ${pctSigned(m.value)}</span>`).join('')}</div>
          </button>`).join('')}</div>
        </section>`;
      }).join('');
      host.innerHTML = groups || '<div class="detail-empty" style="padding:24px">没有符合条件的兵种</div>';
    } else if (tab === 'traits') {
      const list = filteredTraits();
      const groups = SYSTEM_ORDER.map(sys => {
        const items = list.filter(t => t.system === sys);
        if (!items.length) return '';
        return `<section class="troop-group">
          <div class="troop-group-head"><span class="sys-seal">${esc(sys)}</span><h3>${esc(systemName(sys))}兵种特性</h3><span>${items.length} 项</span></div>
          <div class="codex-grid">${items.map(t => `<button type="button" class="codex-card" data-codex="trait" data-id="${esc(t.name)}">
            <div class="codex-card-head"><h4>${esc(t.name)}</h4><span class="country-tag">${esc(systemName(t.system))}</span></div>
            <div class="codex-desc">${esc(t.desc)}</div>
            <div class="codex-tags">${(t.mods || []).map(m => `<span>${m.side === 'dealt' ? '增伤' : '减伤'} ${esc(DTYPE_NAMES[m.dtype] || m.dtype)} ${pctSigned(m.value)}</span>`).join('')}${(t.special || []).map(s => `<span>${esc(s)}</span>`).join('')}</div>
          </button>`).join('')}</div>
        </section>`;
      }).join('');
      host.innerHTML = groups || '<div class="detail-empty" style="padding:24px">没有符合条件的兵种特性</div>';
    } else if (tab === 'entries') {
      const list = filteredEntries();
      const rows = list.slice(0, codex.limit).map(e => {
        const tier = treasureTierOf(e.name);
        const tierText = tier ? `${tier.group} · ${treasureTierRangeText(tier)}` : '无详细信息';
        return `<tr class="entry-row" data-codex="entry" data-id="${e.id}" tabindex="0">
        <td class="num">${e.id}</td>
        <td class="u-name">${esc(e.name)}</td>
        <td class="num">品质 ${e.quality}</td>
        <td>${e.advance ? '进阶' : '基础'}</td>
        <td>类型 ${e.gearType}</td>
        <td class="entries-tier">${esc(tierText)}</td>
      </tr>`;
      }).join('');
      host.innerHTML = `<div class="entry-table-wrap"><table class="data-table">
        <thead><tr><th>编号</th><th>词条</th><th>品质</th><th>进阶</th><th>装备类型</th><th>档位数值</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="6" style="text-align:center;padding:24px">没有符合条件的词条</td></tr>'}</tbody>
      </table></div>` + (list.length > codex.limit ? `<button type="button" class="load-more" data-act="codex-more">加载更多词条（剩余 ${list.length - codex.limit}）</button>` : '');
    }
  }
  $('#codexTabs').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-ctab]');
    if (!btn) return;
    codex.tab = btn.dataset.ctab;
    codex.q = '';
    codex.limit = 120;
    codex.filters = { country: 'all', system: 'all', quality: 'all', kind: 'all', type: 'all', gear: 'all', entryQuality: 'all' };
    renderCodex();
  });
  $('#codexToolbar').addEventListener('input', debounce(ev => {
    if (ev.target.id !== 'codexSearch') return;
    codex.q = ev.target.value;
    codex.limit = 120;
    renderCodexContent();
    renderCodexMeta();
  }, 130));
  $('#codexToolbar').addEventListener('click', ev => {
    const chip = ev.target.closest('[data-cf]');
    if (!chip) return;
    codex.filters[chip.dataset.cf] = chip.dataset.v;
    codex.limit = 120;
    renderCodex();
  });
  $('#codexToolbar').addEventListener('change', ev => {
    const sel = ev.target.closest('[data-cf-select]');
    if (!sel) return;
    codex.filters[sel.dataset.cfSelect] = sel.value;
    codex.limit = 120;
    renderCodex();
  });
  $('#codexContent').addEventListener('click', ev => {
    const more = ev.target.closest('[data-act="codex-more"]');
    if (more) {
      codex.limit += 120;
      renderCodexContent();
      renderCodexMeta();
      return;
    }
    const card = ev.target.closest('[data-codex]');
    if (card) openCodexDetail(card.dataset.codex, card.dataset.id);
  });

  /* ------------------------------------------------------------------ *
   * 详情
   * ------------------------------------------------------------------ */
  function openCodexDetail(type, id) {
    if (type === 'hero') openHeroDetail(heroById.get(Number(id)));
    else if (type === 'tactic') openTacticDetail(tacticById.get(Number(id)));
    else if (type === 'treasure') openTreasureDetail(treasureById.get(Number(id)));
    else if (type === 'troop') openTroopDetail(troopByName.get(String(id)));
    else if (type === 'trait') openTraitDetail(traitByName.get(String(id)));
    else if (type === 'entry') openEntryDetail(DATA.entries.find(e => e.id === Number(id)));
  }
  function targetText(spec) {
    if (!spec) return '目标';
    const sideNames = {
      self: '自身', ally: '我军', enemy: '敌军', any: '随机目标', attackTarget: '攻击目标',
      damagedAlly: '受伤友军', damagedEnemy: '受伤敌军', adjacentDamagedEnemy: '相邻受伤敌军',
      source: '伤害来源', phaseTarget: '本阶段目标'
    };
    let side = sideNames[spec.side] || '目标';
    if (spec.side === 'self') return '自身';
    if (spec.side === 'any') return spec.mode === 'all' ? '随机全体目标' : '随机单体目标';
    if (spec.mode === 'all') side += '全体';
    else if (spec.mode === 'group') side += (spec.count ? `${spec.count}个目标` : '群体');
    else side += '单体';
    if (spec.distance != null) side += `（距离${spec.distance}以内）`;
    return side;
  }
  function simInlineTag(extraTitle) {
    return `<span class="sim-inline" title="${esc(extraTitle || '该数值无实测数据，为模拟值')}">模拟</span>`;
  }
  function tacticHasSimGrowth(t) {
    return !!(t && (t.phases || []).some(p => (p.effects || []).some(e => e.growthEst)));
  }
  function simStatusBadge(t) {
    if (!t) return '';
    const st = (t.csv && t.csv.status) || '';
    if (tacticHasSimGrowth(t)) return '<span class="sim-tag" title="含无实测数据的模拟成长率">模拟数值</span>';
    if (st === '版本变动') return '<span class="sim-tag changed" title="该战法数据经历版本变动，待核对">版本变动</span>';
    return '';
  }
  function heroSimBadge(h) {
    const t = h && tacticById.get(h.tacticId);
    if (!t || !tacticHasSimGrowth(t)) return '';
    return `<span class="sim-tag" title="自带战法『${esc(t.name)}』含模拟成长率（无实测数据）">模拟数值</span>`;
  }
  function tacticGrowthSummary(t) {
    if (!t) return '';
    const seen = new Set();
    const items = [];
    (t.phases || []).forEach(p => (p.effects || []).forEach(e => {
      if ((e.t === 'damage' || e.t === 'dot') && e.dmg !== 'phys' && e.growth != null && e.growth > 0) {
        const txt = `伤害增长率 +${pct(e.growth, 2)}/点${STAT_NAMES[e.scale] || '属性'}`;
        if (seen.has(txt)) return;
        seen.add(txt);
        items.push(txt + (e.growthEst ? ' ' + simInlineTag() : ''));
      }
    }));
    if (!items.length) return '';
    return `<div style="margin-top:6px;color:#8a6d3a;font-size:11.5px;line-height:1.6">${items.join('；')}</div>`;
  }
  function tacticStatusHtml(status) {
    const s = status || '—';
    if (s === '无详细信息') return '<span style="color:#9a8b74">无详细信息</span>';
    if (s === '版本变动') return '<span style="color:#8a6d3a">版本变动</span>';
    if (s === '已实测' || s === '部分实测') return `<span style="color:#3f8f6a">${esc(s)}</span>`;
    if (s === '不受属性影响') return '不受属性影响（物理）';
    return esc(s);
  }
  function effectText(e) {
    if (!e) return '';
    const tgt = targetText(e.target);
    switch (e.t) {
      case 'damage': {
        const dmg = e.dmg === 'same' ? '等量伤害' : (e.dmg === 'phys' ? '攻击伤害' : '策略伤害');
        const parts = [`对${tgt}造成${dmg}`];
        if (e.rate != null && e.dmg !== 'same') parts.push(`伤害率 ${pct(e.rate)}`);
        if (e.rateFromOriginal) parts.push(`伤害率取原战法${e.rateMultiplier ? '的 ' + pct(e.rateMultiplier) : ''}`);
        if (e.hits && e.hits > 1) parts.push(`${e.hits} 次`);
        if (e.growth != null && e.growth !== 0) {
          parts.push(`伤害增长率 +${pct(e.growth, 2)}/点${STAT_NAMES[e.scale] || '属性'}${e.growthEst ? ' ' + simInlineTag() : ''}`);
        } else if (e.dmg === 'phys') {
          parts.push('物理伤害率不受属性影响');
        } else if (e.growthEst) {
          parts.push(simInlineTag());
        }
        if (e.ignoreDefPct) parts.push(`无视 ${pct(e.ignoreDefPct)} 防御`);
        if (e.ignoreResPct) parts.push(`无视 ${pct(e.ignoreResPct)} 谋略`);
        if (e.ignoreRestraint) parts.push('无视兵种相克');
        if (e.ignoreEvade) parts.push('无视规避');
        if (e.extraTargetChance) parts.push(`有 ${pct(e.extraTargetChance)} 几率额外选择 ${e.extraTargetCount || 1} 个目标`);
        if (e.decay) parts.push(`每段递减 ${pct(e.decay)}`);
        return parts.join('，');
      }
      case 'dot': {
        const type = DOT_NAMES[e.dot] || '持续伤害';
        const parts = [`使${tgt}陷入${type}`];
        if (e.rate != null) parts.push(`每回合伤害率 ${pct(e.rate)}`);
        if (e.growth != null && e.growth !== 0) {
          parts.push(`伤害增长率 +${pct(e.growth, 2)}/点${STAT_NAMES[e.scale] || '属性'}${e.growthEst ? ' ' + simInlineTag() : ''}`);
        } else if (e.growthEst) {
          parts.push(simInlineTag());
        }
        if (e.duration != null) parts.push(durationText(e.duration));
        return parts.join('，');
      }
      case 'heal': {
        let txt;
        if (e.mode === 'leech') txt = `按造成伤害的 ${pct(e.rate == null ? 1 : e.rate)} 恢复自身兵力`;
        else if (e.mode === 'rest' || e.mode === 'hot') txt = `使${tgt}进入${e.mode === 'rest' ? '休整' : '持续恢复'}，恢复率 ${pct(e.rate)}${e.duration != null ? '，' + durationText(e.duration) : ''}`;
        else txt = `为${tgt}恢复兵力，恢复率 ${pct(e.rate)}${e.hits && e.hits > 1 ? '，' + e.hits + ' 次' : ''}`;
        if (e.growthEst) txt += ' ' + simInlineTag('该恢复成长率为模拟值（无实测数据）');
        return txt;
      }
      case 'stat': {
        const val = e.mode === 'pct' ? pctSigned(e.value) : (e.value >= 0 ? '+' : '') + e.value;
        const grow = e.growth ? `（受属性成长${e.growthEst ? ' ' + simInlineTag('该属性成长率为模拟值（无实测数据）') : ''}）` : '';
        return `使${tgt}${STAT_NAMES[e.stat] || e.stat}属性${e.mode === 'pct' ? '百分比' : '数值'}变化 ${val}${grow}${e.duration != null ? '，' + durationText(e.duration) : ''}`;
      }
      case 'mod': {
        const sideTxt = e.side === 'dealt' ? '造成' : e.side === 'taken' ? '受到' : '受疗';
        const parts = [`使${tgt}${sideTxt}的${DTYPE_NAMES[e.dtype] || '全部伤害'}${e.value >= 0 ? '提高' : '降低'} ${pct(Math.abs(e.value))}`];
        if (e.growth) parts.push('受属性成长影响');
        if (e.duration != null) parts.push(durationText(e.duration));
        if (e.stacks) parts.push(`最多叠加 ${e.stacks === 99 ? '不限' : e.stacks} 层`);
        if (e.perDistance) parts.push(`与目标每相距 1 格额外 ${pctSigned(e.perDistance)}`);
        if (e.growthEst) parts.push(simInlineTag('该伤害修正成长率为模拟值（无实测数据）'));
        return parts.join('，');
      }
      case 'control':
        return `使${tgt}进入${CONTROL_NAMES[e.control] || e.control}状态${e.duration != null ? '，' + durationText(e.duration) : ''}`;
      case 'state': {
        if (e.state === 'cleanse') return `清除${tgt}的负面效果`;
        return `使${tgt}获得${STATE_NAMES[e.state] || e.state}状态${e.duration != null ? '，' + durationText(e.duration) : ''}${e.stacks ? '，' + e.stacks + ' 层' : ''}`;
      }
      case 'range':
        return `使${tgt}${e.key === 'distance' ? '攻击距离' : '主动战法距离'} ${e.value >= 0 ? '+' : ''}${e.value}${e.duration != null ? '，' + durationText(e.duration) : ''}`;
      case 'pierce':
        return `使${tgt}无视 ${pct(e.defPct || 0)} 防御${e.resPct ? '、' + pct(e.resPct) + ' 谋略' : ''}${e.duration != null ? '，' + durationText(e.duration) : ''}`;
      case 'activation':
        return `使${tgt}战法发动率${e.value >= 0 ? '提高' : '降低'} ${pct(Math.abs(e.value))}${e.scope ? '（' + e.scope + '）' : ''}${e.duration != null ? '，' + durationText(e.duration) : ''}`;
      case 'noNormal':
        return `使${tgt}无法普通攻击${e.duration != null ? '，' + durationText(e.duration) : ''}`;
      case 'noActive':
        return `使${tgt}无法发动主动战法${e.duration != null ? '，' + durationText(e.duration) : ''}`;
      case 'purge':
        return `移除${tgt}的有益效果`;
      case 'steal':
        return `夺取${tgt}的${STAT_NAMES[e.stat] || '属性'}${e.value != null ? ' ' + e.value : ''}${e.duration != null ? '，' + durationText(e.duration) : ''}`;
      default:
        return `特殊效果（${e.t}）`;
    }
  }
  function phaseWindowText(w) {
    if (!w) return '';
    if (w.minRound && w.maxRound) return `第 ${w.minRound}-${w.maxRound} 回合`;
    if (w.maxRound) return `前 ${w.maxRound} 回合`;
    if (w.minRound) return `第 ${w.minRound} 回合起`;
    return '';
  }
  function phaseCondition(p) {
    const parts = [];
    if (p.window) { const t = phaseWindowText(p.window); if (t) parts.push(t); }
    if (p.chance != null) parts.push(`${pct(p.chance, 0)} 几率`);
    if (p.pickOne) parts.push('随机获得一种');
    if (p.prepare) parts.push(`准备 ${p.prepare} 回合`);
    if (p.ifDmgType) parts.push(`仅${DTYPE_NAMES[p.ifDmgType] || p.ifDmgType}`);
    if (p.aura) parts.push('光环：以实际伤害来源结算');
    if (p.threshold) parts.push(`兵力低于 ${pct(p.threshold, 0)}`);
    return parts.join(' · ');
  }
  function tacticEffectHtml(t) {
    const phases = t.phases || [];
    if (!phases.length) return '<div class="detail-empty">该战法暂无结构化效果，请以战法描述为准。</div>';
    return `<div class="effect-list">${phases.map((p, i) => {
      const cond = phaseCondition(p);
      const effects = (p.effects || []).map(effectText).join('<br>');
      const raw = p.raw && p.raw !== '[精确模型]' ? `<div style="margin-top:4px;color:#9a8769">${esc(p.raw)}</div>` : '';
      return `<div class="effect-row">
        <span class="er-tag">${esc(ON_NAMES[p.on] || p.on || ('效果' + (i + 1)))}</span>
        <span class="er-body">${cond ? `<b style="color:#7c5c32">${esc(cond)}</b><br>` : ''}${effects || '无具体效果'}${raw}</span>
      </div>`;
    }).join('')}</div>`;
  }
  function openHeroDetail(hero) {
    if (!hero) return;
    const main = tacticById.get(hero.tacticId);
    const learn = hero.learnTacticId && hero.learnTacticId !== hero.tacticId ? tacticById.get(hero.learnTacticId) : null;
    const statBoxes = STAT_KEYS.map(k => `<div class="stat-box">
      <span class="sb-name">${STAT_NAMES[k]}</span>
      <span class="sb-value">${hero[k]}</span>
      <span class="sb-grow">成长 +${statGrow(hero, k).toFixed(2)} · 50级约 ${statAt(hero, k, 50)}</span>
    </div>`).join('');
    const body = `<div class="detail-top">
      <div class="detail-seal" data-country="${esc(hero.country)}">${esc(hero.name.slice(0, 1))}</div>
      <div class="detail-title-wrap">
        <div class="detail-title">${esc(hero.name)}
          ${heroQualityBadge(hero.quality)}
          <span class="country-tag">${esc(hero.country)}</span>
          <span class="country-tag">${esc(systemName(hero.system))}</span>
        </div>
        <div class="detail-subtitle">${esc(hero.uniqueName)} · ${esc(hero.sex)} · 统率 ${hero.cost}c · 攻击距离 ${hero.distance}</div>
        <div class="detail-actions">
          <button type="button" class="btn tiny primary" data-add-hero="A" data-hero-id="${hero.id}">编入攻方</button>
          <button type="button" class="btn tiny" data-add-hero="B" data-hero-id="${hero.id}">编入守方</button>
        </div>
      </div>
    </div>
    <div class="detail-section"><h4>属性面板</h4><div class="stat-grid">${statBoxes}</div></div>
    <div class="detail-section"><h4>自带战法</h4>
      ${main ? `<button type="button" class="btn tiny ghost" data-tactic-link="${main.id}">【${esc(main.name)}】 · ${esc(kindLabel(main.kind))} · ${esc(main.quality)}级</button>
      <div class="detail-raw" style="margin-top:8px">${esc(main.rawDesc || '')}</div>${tacticGrowthSummary(main)}` : '<div class="detail-empty">无</div>'}
      ${learn ? `<div class="detail-text" style="margin-top:8px">可学习：<button type="button" class="text-btn" data-tactic-link="${learn.id}">【${esc(learn.name)}】</button></div>` : ''}
    </div>
    <div class="detail-section"><h4>可转进阶兵种</h4>
      <div class="detail-tags">${(hero.availTroops || []).map(n => `<span>${esc(n)}</span>`).join('') || '<span>无记录</span>'}</div>
    </div>
    ${hero.groupName ? `<div class="detail-section"><h4>羁绊 / 分组</h4><div class="detail-text">${esc(hero.groupName)}</div></div>` : ''}
    <div class="detail-section"><h4>人物传记</h4><div class="detail-text">${esc(hero.desc || '暂无传记')}</div></div>`;
    openModal({
      title: '武将详情',
      subtitle: `${hero.country} · ${systemName(hero.system)} · ${heroQualityStars(hero.quality)}`,
      bodyHtml: body
    });
  }
  function openTacticDetail(t) {
    if (!t) return;
    const metaBoxes = [
      ['类型', kindLabel(t.kind)],
      ['品质', t.quality || '—'],
      ['发动率', tacticProbText(t)],
      ['距离', t.distance != null ? String(t.distance) : '—'],
      ['准备', t.prepare ? t.prepare + ' 回合' : '无'],
      ['兵种', t.soldierType || '—']
    ].map(([n, v]) => `<div class="stat-box"><span class="sb-name">${esc(n)}</span><span class="sb-value" style="font-size:16px">${esc(v)}</span></div>`).join('');
    const tags = String(t.effectTags || '').split(/[;；,，]/).filter(Boolean).map(x => `<span>${esc(x.trim())}</span>`).join('');
    const status = (t.csv && t.csv.status) || '';
    const simStatus = tacticHasSimGrowth(t);
    const csv = t.csv || {};
    const body = `<div class="detail-top">
      <div class="detail-title-wrap">
        <div class="detail-title">${esc(t.name)}
          <i class="q-badge ${tacticQualityClass(t.quality)}">${esc(t.quality)}</i>
          <span class="kind-chip ${esc(t.kind)}">${esc(kindLabel(t.kind))}</span>
          ${simStatus ? '<span class="sim-tag" title="含无实测数据的模拟成长率">模拟数值</span>' : (status === '版本变动' ? '<span class="sim-tag changed" title="该战法数据经历版本变动，待核对">版本变动</span>' : '')}
        </div>
        <div class="detail-subtitle">${esc(t.targetType || '')}${t.soldierType ? ' · 兵种限制：' + esc(t.soldierType) : ''}</div>
        <div class="detail-tags">${tags}</div>
      </div>
    </div>
    <div class="detail-section"><h4>基础参数</h4><div class="stat-grid stat-grid-six">${metaBoxes}</div></div>
    <div class="detail-section"><h4>战法描述</h4><div class="detail-raw">${esc(t.rawDesc || '暂无描述')}${t.appendDesc ? '\n' + esc(t.appendDesc) : ''}</div></div>
    <div class="detail-section"><h4>效果解析</h4>${tacticEffectHtml(t)}</div>
    <div class="detail-section"><h4>数据校准</h4>
      <div class="effect-list">
        <div class="effect-row"><span class="er-tag">受属性</span><span class="er-body">${esc(csv.attr || '—')} · ${esc(csv.baseText || '—')}</span></div>
        <div class="effect-row"><span class="er-tag">成长率</span><span class="er-body">${csv.growth == null ? '—' : '+' + esc(String(csv.growth)) + '%/点'} · ${tacticStatusHtml(csv.status)}${tacticHasSimGrowth(t) ? ' ' + simInlineTag('含模拟成长率（无实测数据）') : ''}</span></div>
        <div class="effect-row"><span class="er-tag">解析状态</span><span class="er-body">${esc(t.parseQuality || '—')}${t.unresolved ? ' · 存在未解析部分' : ''}</span></div>
      </div>
      <div class="detail-text" style="margin-top:8px;font-size:11px">成长率指「每点相关属性（80 基线之上）带来的伤害率增幅」，用于引擎伤害计算；标注「模拟」者为无实测数据、按经验估算。</div>
    </div>`;
    openModal({
      title: '战法详情',
      subtitle: `${kindLabel(t.kind)} · ${t.quality} 级 · ${tacticProbText(t)}`,
      bodyHtml: body
    });
  }
  function openTreasureDetail(t) {
    if (!t) return;
    const effects = (t.effects || []).map(e => `<div class="effect-row"><span class="er-tag">${esc(e.t === 'stat' ? '属性' : e.t === 'mod' ? '伤害修正' : e.t === 'range' ? '距离' : '效果')}</span><span class="er-body">${esc(effectText(e))}${e.t === 'stat' ? `（${e.mode === 'pct' ? '百分比' : '固定值'}）` : ''}</span></div>`).join('');
    const body = `<div class="detail-top">
      <div class="detail-seal" style="background:linear-gradient(150deg,#c6a86b,#8f713a)">${esc(t.type ? t.type.slice(0, 1) : '宝')}</div>
      <div class="detail-title-wrap">
        <div class="detail-title">${esc(t.name)} <i class="q-badge ${treasureQualityClass(t.quality)}">${esc(t.quality)}</i></div>
        <div class="detail-subtitle">${esc(t.type || '其他')} · ${(t.skillNames || []).length} 项技能</div>
      </div>
    </div>
    <div class="detail-section"><h4>技能效果</h4><div class="detail-raw">${esc(t.skillDesc || '—')}</div>
      <div class="detail-tags" style="margin-top:8px">${(t.skillNames || []).map((n, i) => `<span>${esc(n)}：${esc((t.skillDescs || [])[i] || '')}</span>`).join('')}</div>
    </div>
    <div class="detail-section"><h4>强化与第四词条</h4>
      <div class="detail-text">强化 +10：前 5 级使第一条词条效果 +500%；6–10 级每级可将 +100% 投入第一条或第二条（第二条至多 +500%）；第三条词条在 +10 时生效。第四词条可从词条库自选，同样在 +10 时生效。</div>
      <div class="detail-text" style="margin-top:6px">第四词条严格取自宝物档位总表，共 ${treasureFourthPool.length} 条；可选表内收录的初档、8–13档、15档（无对应数值的档位不可选），蓝/深蓝/粉/红分别对应正常、蓝极、粉武、红武档位。档位数值暂不计入模拟战斗。</div>
    </div>
    <div class="detail-section"><h4>结构化效果</h4>${effects ? `<div class="effect-list">${effects}</div>` : '<div class="detail-empty">该宝物效果以技能描述为准。</div>'}</div>
    <div class="detail-section"><h4>宝物说明</h4><div class="detail-text">${esc(t.desc || '暂无说明')}</div>
      ${t.obtain ? `<div class="detail-text" style="margin-top:6px">获取：${esc(t.obtain)}</div>` : ''}
      ${t.condition ? `<div class="detail-text" style="margin-top:4px">条件：${esc(t.condition)}</div>` : ''}
    </div>`;
    openModal({
      title: '宝物详情',
      subtitle: `${t.quality} · ${t.type || '其他'}`,
      bodyHtml: body
    });
  }
  function openTroopDetail(t) {
    if (!t) return;
    const mods = (t.mods || []).map(m => `<div class="effect-row"><span class="er-tag">${m.side === 'dealt' ? '增伤' : '减伤'}</span><span class="er-body">${esc(DTYPE_NAMES[m.dtype] || m.dtype)} ${pctSigned(m.value)}${m.terrain ? '（' + (m.terrain === 'city' ? '城池' : '野外') + '）' : ''}${m.minRound ? '，第 ' + m.minRound + ' 回合起' : ''}</span></div>`).join('');
    const body = `<div class="detail-top"><div class="detail-title-wrap">
      <div class="detail-title">${esc(t.name)} <span class="country-tag">${esc(systemName(t.system))}</span></div>
      <div class="detail-subtitle">进阶兵种 · ${esc(systemName(t.system))}系</div>
    </div></div>
    <div class="detail-section"><h4>兵种说明</h4><div class="detail-raw">${esc(t.desc || '')}</div></div>
    <div class="detail-section"><h4>数值与机制</h4>${mods || '<div class="detail-empty">无额外增减伤修正。</div>'}
      <div class="detail-tags" style="margin-top:8px">${(t.special || []).map(s => `<span>${esc(s)}</span>`).join('')}${(t.static ? Object.keys(t.static).map(k => `<span>${esc(STAT_NAMES[k] || k)} ${t.static[k] >= 0 ? '+' : ''}${t.static[k]}</span>`).join('') : '')}</div>
    </div>`;
    openModal({ title: '兵种详情', subtitle: `${t.name} · ${systemName(t.system)}`, bodyHtml: body, narrow: true });
  }
  function openTraitDetail(t) {
    if (!t) return;
    const mods = (t.mods || []).map(m => `<div class="effect-row"><span class="er-tag">${m.side === 'dealt' ? '增伤' : '减伤'}</span><span class="er-body">${esc(DTYPE_NAMES[m.dtype] || m.dtype)} ${pctSigned(m.value)}${m.vsSystem ? '（对' + systemName(m.vsSystem) + '）' : ''}${m.minRound ? '，第 ' + m.minRound + ' 回合起' : ''}</span></div>`).join('');
    const body = `<div class="detail-top"><div class="detail-title-wrap">
      <div class="detail-title">${esc(t.name)} <span class="country-tag">${esc(systemName(t.system))}</span></div>
      <div class="detail-subtitle">兵种特性 · ${esc(systemName(t.system))}系</div>
    </div></div>
    <div class="detail-section"><h4>特性说明</h4><div class="detail-raw">${esc(t.desc || '')}</div></div>
    <div class="detail-section"><h4>数值与机制</h4>${mods || '<div class="detail-empty">无额外增减伤修正。</div>'}
      <div class="detail-tags" style="margin-top:8px">${(t.special || []).map(s => `<span>${esc(s)}</span>`).join('')}</div>
    </div>`;
    openModal({ title: '兵种特性详情', subtitle: `${t.name} · ${systemName(t.system)}`, bodyHtml: body, narrow: true });
  }
  function openEntryDetail(e) {
    if (!e) return;
    const tier = treasureTierOf(e.name);
    const tierHtml = tier
      ? `<div class="affix-tier-wrap"><table class="affix-tier-table">
          <thead><tr>${treasureTierColumns.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>
          <tbody><tr>${tier.values.map(v => `<td>${v == null ? '—' : esc(v + (tier.suffix || ''))}</td>`).join('')}</tr></tbody>
        </table></div>
        ${tier.desc ? `<div class="affix-tier-note">效果：${esc(tier.desc)}</div>` : ''}
        <div class="affix-tier-note">表中为档位表收录的锻造节点，未列出的档位（1–7、14档）暂无数据；数值单位以词条实际效果为准。</div>`
      : '<div class="detail-empty">无详细信息：档位表未收录该词条。</div>';
    const body = `<div class="detail-top"><div class="detail-title-wrap">
      <div class="detail-title">${esc(e.name)}<span class="country-tag">词条 ${e.id}</span></div>
      <div class="detail-subtitle">品质 ${e.quality} · ${e.advance ? '进阶词条' : '基础词条'} · 装备类型 ${e.gearType}${tier ? ' · ' + esc(tier.group) : ''}</div>
    </div></div>
    <div class="detail-section"><h4>词条信息</h4>
      <div class="stat-grid" style="grid-template-columns:repeat(3,minmax(0,1fr))">
        <div class="stat-box"><span class="sb-name">品质</span><span class="sb-value">${e.quality}</span></div>
        <div class="stat-box"><span class="sb-name">进阶</span><span class="sb-value">${e.advance ? '是' : '否'}</span></div>
        <div class="stat-box"><span class="sb-name">装备类型</span><span class="sb-value">${e.gearType}</span></div>
      </div>
    </div>
    <div class="detail-section"><h4>锻造档位数值</h4>${tierHtml}</div>`;
    openModal({ title: '宝物词条', subtitle: `${e.name} · 品质 ${e.quality}${tier ? ' · ' + tier.group : ''}`, bodyHtml: body, narrow: true });
  }

  $('#modalRoot').addEventListener('click', ev => {
    const add = ev.target.closest('[data-add-hero]');
    if (add) {
      addHeroFromCodex(add.dataset.addHero, Number(add.dataset.heroId));
      return;
    }
    const link = ev.target.closest('[data-tactic-link]');
    if (link) {
      openTacticDetail(tacticById.get(Number(link.dataset.tacticLink)));
    }
  });
  function addHeroFromCodex(side, heroId) {
    const hero = heroById.get(heroId);
    if (!hero) return;
    const team = state.teams[side];
    if (team.heroes.some(u => u && u.heroId === hero.id)) {
      toast(`『${hero.name}』已在本队阵中，不能重复上阵`, 'bad');
      return;
    }
    const emptyPos = POS_ORDER.find(pos => !team.heroes[pos]);
    if (emptyPos == null) {
      toast(`${team.name}阵容已满，请先移除一名武将`, 'bad');
      return;
    }
    team.heroes[emptyPos] = makeUnit(hero, emptyPos);
    saveState();
    closeModal();
    renderSetup();
    switchPage('setup');
    toast(`『${hero.name}』已编入${team.name} · ${POS_NAMES[POS_KEYS[emptyPos]]}`, 'good');
  }

  /* ------------------------------------------------------------------ *
   * 战斗动画回放
   * ------------------------------------------------------------------ */
  const REPLAY_SPEED_KEY = 'stzb_replay_speed_v1';
  /* 播放节奏基准：现在面板上的 ×1 = 旧版 0.3 倍速，×2 / ×3 依次放大。
     实际除数 = 0.3 × 面板倍数（旧版直接拿倍数当除数）。 */
  const REPLAY_SPEED_BASE = 0.3;
  const REPLAY_SPEED_STEPS = [1, 2, 3, 4, 5];
  let battleReplay = null;

  function replaySpeedFactor(n) {
    const s = Number(n);
    return REPLAY_SPEED_BASE * (REPLAY_SPEED_STEPS.includes(s) ? s : 2);
  }

  function replayDefaultSpeed() {
    try {
      const n = Number(localStorage.getItem(REPLAY_SPEED_KEY));
      return REPLAY_SPEED_STEPS.includes(n) ? n : 2;
    } catch (err) { return 2; }
  }

  function replayCardHtml(unit, side) {
    const def = heroByUniqueName.get(unit.uniqueName) || {};
    const country = def.country || '';
    const quality = def.quality ? `<i class="br-quality">${heroQualityStars(def.quality)}</i>` : '';
    const tactics = (unit.tactics || []).slice(0, 3);
    return `<article class="br-card br-card-${side}" data-uid="${esc(unit.uid)}" data-side="${side}">
      <header class="br-card-head">
        <span class="br-pos">${esc(unit.posName)}</span>
        <span class="br-lv">Lv.${esc(unit.level)}</span>
      </header>
      <div class="br-card-body">
        <div class="br-portrait" data-country="${esc(country)}">${esc(unit.name.slice(0, 1))}${quality}</div>
        <div class="br-id">
          <b title="${esc(unit.name)}">${esc(unit.name)}</b>
          <span>${esc(unit.troopName || '')} · ${esc(unit.systemName || '')}</span>
        </div>
      </div>
      <div class="br-buffs" data-br-buffs></div>
      <div class="br-hp"><i data-br-hp style="width:100%"></i><i class="br-hp-w" data-br-hp-w style="width:0%"></i></div>
      <div class="br-nums"><b data-br-troops>${fmt(unit.initialTroops)}</b><span>/ ${fmt(unit.initialTroops)}</span></div>
      <div class="br-card-tactics">${tactics.map(t => `<span title="${esc(t.name)} · ${esc(kindLabel(t.kind))}">${esc(t.name)}</span>`).join('')}</div>
      <div class="br-dead" data-br-dead hidden>阵亡</div>
      <div class="br-pop-layer"></div>
    </article>`;
  }

  function replaySideHtml(res, side, label) {
    const team = res.teams[side];
    const heroes = team.heroes.slice().sort((a, b) => b.posIndex - a.posIndex);
    return `<section class="br-side br-side-${side.toLowerCase()}" data-br-team="${side}">
      <header class="br-side-head">
        <span class="br-side-tag">${label}</span>
        <b>${esc(team.name)}</b>
        <small data-br-team-total="${side}">余 ${fmt(team.initialTroops)} / ${fmt(team.initialTroops)}</small>
      </header>
      <div class="br-team-hp" data-br-team-hp="${side}"><i data-br-team-hp-f style="width:100%"></i><i class="br-hp-w" data-br-team-hp-w style="width:0%"></i></div>
      <div class="br-cards">${heroes.map(h => replayCardHtml(h, side)).join('')}</div>
    </section>`;
  }

  function replayEntryDuration(e) {
    const kind = e.kind || '';
    const base = {
      damage: 560, heal: 500, death: 980, attack: 430, tactic: 390, action: 230,
      normal: 520, active: 560, split: 480, chase: 480, counter: 480, dot: 480,
      control: 390, dodge: 430, crit: 300, buff: 220, passive: 240,
      command: 240, trigger: 270, summary: 520, end: 760, order: 230, system: 230,
      morale: 260, team: 220, unit: 220, troop: 240, trait: 240, facility: 220,
      faction: 220, systemBonus: 220, speed: 220, treasure: 240
    }[kind] || 260;
    const text = String(e.text || '');
    if (kind === 'tactic' && /(未发动|发动率|已存在|无法发动)/.test(text)) return 190;
    return base;
  }

  function buildReplaySteps(res) {
    const steps = [{ type: 'intro', duration: 1500 }];
    (res.log || []).forEach(block => {
      if (block.kind === 'prep' || block.kind === 'prepDone') return;
      if (block.kind === 'round' && block.round != null) {
        steps.push({ type: 'round', round: block.round, title: block.title || `第 ${block.round} 回合`, duration: 880 });
      }
      (block.entries || []).forEach(e => {
        steps.push({ type: 'entry', entry: e, round: block.round, duration: replayEntryDuration(e) });
      });
    });
    steps.push({ type: 'final', duration: 0 });
    return steps;
  }

  function openBattleReplay() {
    if (!result) { toast('请先完成一次推演，再观看战斗动画', 'bad'); return; }
    closeModal();
    if (battleReplay) closeBattleReplay();
    closeBattleReplayRoot();
    const root = document.createElement('div');
    root.id = 'battleReplayRoot';
    document.body.appendChild(root);
    document.body.classList.add('replay-open');

    const res = result;
    const terrain = res.terrain === 'city' ? '城池 / 要塞' : '野外';
    const speed = replayDefaultSpeed();
    root.innerHTML = `<div class="br-overlay" role="dialog" aria-modal="true" aria-label="战斗动画回放">
      <div class="br-landscape" aria-hidden="true">
        <i class="br-sun"></i>
        <i class="br-mountain m3"></i><i class="br-mountain m2"></i><i class="br-mountain m1"></i>
        <i class="br-banner b1"></i><i class="br-banner b2"></i>
      </div>
      <header class="br-hud">
        <div class="br-brand">
          <span class="br-eyebrow">BATTLE REPLAY</span>
          <b>战斗回放</b>
        </div>
        <div class="br-round">
          <span>${terrain} · 随机种子 ${esc(res.seed)}</span>
          <strong data-br-round>准备回合</strong>
        </div>
        <div class="br-hud-actions">
          <div class="br-speed" aria-label="播放速度">${REPLAY_SPEED_STEPS.map(s => `<button type="button" data-br-speed="${s}" title="×${s} · 实际 ${(REPLAY_SPEED_BASE * s).toFixed(1)} 倍速" class="${s === speed ? 'is-active' : ''}">×${s}</button>`).join('')}</div>
          <button type="button" class="br-hud-btn is-primary" data-br-play>暂停</button>
          <button type="button" class="br-hud-btn" data-br-skip>结算</button>
          <button type="button" class="br-hud-btn is-close" data-br-close>退出</button>
        </div>
      </header>

      <div class="br-arena">
        ${replaySideHtml(res, 'B', '守方')}
        <div class="br-center">
          <div class="br-clash" aria-hidden="true"><span></span><i>战</i><span></span></div>
          <div class="br-skill" data-br-skill><small>战法</small><b></b></div>
          <div class="br-action" data-br-action aria-live="polite">双方列阵，战斗即将开始</div>
        </div>
        ${replaySideHtml(res, 'A', '攻方')}
      </div>

      <div class="br-round-flash" data-br-flash aria-hidden="true"><b></b><small></small></div>

      <footer class="br-footer">
        <div class="br-feed" data-br-feed aria-live="polite"></div>
        <div class="br-timeline">
          <span data-br-progress-label>0%</span>
          <div class="br-track"><i data-br-progress></i></div>
          <span data-br-step-label>0 / 0</span>
        </div>
      </footer>

      <div class="br-final" data-br-final hidden>
        <div class="br-final-card" data-br-final-card>
          <span class="br-final-eyebrow">战斗结束</span>
          <h2 data-br-final-title></h2>
          <p data-br-final-sub></p>
          <div class="br-final-stats" data-br-final-stats></div>
          <div class="br-final-actions">
            <button type="button" class="br-final-btn is-primary" data-br-again>重新播放</button>
            <button type="button" class="br-final-btn" data-br-inspect>查看完整战报</button>
            <button type="button" class="br-final-btn" data-br-close>关闭动画</button>
          </div>
        </div>
      </div>
    </div>`;

    const cards = {};
    root.querySelectorAll('.br-card').forEach(card => { cards[card.dataset.uid] = card; });
    const replay = {
      root, res, cards, speed, idx: -1, running: false, ended: false,
      timer: null, skillTimer: null, flashTimer: null,
      steps: buildReplaySteps(res),
      units: {},
      currentRound: 0,
      el: {
        overlay: root.querySelector('.br-overlay'),
        round: root.querySelector('[data-br-round]'),
        action: root.querySelector('[data-br-action]'),
        skill: root.querySelector('[data-br-skill]'),
        flash: root.querySelector('[data-br-flash]'),
        feed: root.querySelector('[data-br-feed]'),
        progress: root.querySelector('[data-br-progress]'),
        progressLabel: root.querySelector('[data-br-progress-label]'),
        stepLabel: root.querySelector('[data-br-step-label]'),
        play: root.querySelector('[data-br-play]'),
        final: root.querySelector('[data-br-final]'),
        finalCard: root.querySelector('[data-br-final-card]'),
        finalTitle: root.querySelector('[data-br-final-title]'),
        finalSub: root.querySelector('[data-br-final-sub]'),
        finalStats: root.querySelector('[data-br-final-stats]')
      }
    };
    res.units.forEach(u => {
      const max = Math.max(1, Number(u.initialTroops) || 1);
      replay.units[u.uid] = { max, troops: max, wounded: 0, dead: false };
    });
    replay.badges = {};
    battleReplay = replay;

    root.addEventListener('click', ev => {
      const speedBtn = ev.target.closest('[data-br-speed]');
      if (speedBtn) { setReplaySpeed(replay, Number(speedBtn.dataset.brSpeed)); return; }
      if (ev.target.closest('[data-br-close]')) { closeBattleReplay(); return; }
      if (ev.target.closest('[data-br-play]')) { toggleReplayPause(replay); return; }
      if (ev.target.closest('[data-br-skip]')) { finishReplay(replay, true); return; }
      if (ev.target.closest('[data-br-again]')) { startReplay(replay); return; }
      if (ev.target.closest('[data-br-inspect]')) {
        closeBattleReplay();
        switchPage('report');
        setReportTab('log');
      }
    });
    replay.keyHandler = ev => {
      if (battleReplay !== replay) return;
      if (ev.key === 'Escape') { ev.preventDefault(); closeBattleReplay(); return; }
      if ((ev.code === 'Space' || ev.key === ' ') && !ev.target.closest('button,input,select,textarea')) {
        ev.preventDefault();
        toggleReplayPause(replay);
      }
    };
    document.addEventListener('keydown', replay.keyHandler);
    startReplay(replay);
  }

  function closeBattleReplayRoot() {
    const old = document.getElementById('battleReplayRoot');
    if (old) old.remove();
    document.body.classList.remove('replay-open');
  }

  function closeBattleReplay() {
    const replay = battleReplay;
    if (!replay) return;
    clearTimeout(replay.timer);
    clearTimeout(replay.skillTimer);
    clearTimeout(replay.flashTimer);
    if (replay.keyHandler) document.removeEventListener('keydown', replay.keyHandler);
    battleReplay = null;
    closeBattleReplayRoot();
  }

  function startReplay(replay) {
    if (!replay) return;
    clearTimeout(replay.timer);
    clearTimeout(replay.skillTimer);
    clearTimeout(replay.flashTimer);
    replay.idx = -1;
    replay.running = true;
    replay.ended = false;
    replay.currentRound = 0;
    replay.badges = {};
    Object.keys(replay.units).forEach(uid => {
      const st = replay.units[uid];
      st.troops = st.max;
      st.wounded = 0;
      st.dead = false;
      const card = replay.cards[uid];
      if (!card) return;
      card.classList.remove('is-dead', 'is-hit', 'is-low', 'is-active', 'lunge-up', 'lunge-down');
      const dead = card.querySelector('[data-br-dead]');
      if (dead) dead.hidden = true;
      const hp = card.querySelector('[data-br-hp]');
      if (hp) hp.style.width = '100%';
      const hpw = card.querySelector('[data-br-hp-w]');
      if (hpw) hpw.style.width = '0%';
      const buffs = card.querySelector('[data-br-buffs]');
      if (buffs) buffs.innerHTML = '';
      const num = card.querySelector('[data-br-troops]');
      if (num) num.textContent = fmt(st.max);
    });
    seedReplayPrepBadges(replay);
    replay.el.feed.innerHTML = '';
    replay.el.final.hidden = true;
    replay.el.final.classList.remove('is-show');
    replay.el.overlay.classList.remove('is-ended', 'is-paused');
    replay.el.round.textContent = '准备回合';
    replay.el.action.textContent = '双方列阵，战斗即将开始';
    replay.el.skill.classList.remove('is-show');
    replay.el.flash.classList.remove('is-show');
    replay.el.play.textContent = '暂停';
    replay.el.play.disabled = false;
    replay.el.progress.style.width = '0%';
    replay.el.progressLabel.textContent = '0%';
    replay.el.stepLabel.textContent = `0 / ${replay.steps.length - 1}`;
    updateReplayTeams(replay);
    replay.timer = setTimeout(() => tickReplay(replay), Math.max(200, 420 / replaySpeedFactor(replay.speed)));
  }

  function tickReplay(replay) {
    if (battleReplay !== replay || !replay.running || replay.ended) return;
    replay.idx += 1;
    const step = replay.steps[replay.idx];
    if (!step) { finishReplay(replay, false); return; }
    applyReplayStep(replay, step);
    updateReplayProgress(replay);
    const factor = replaySpeedFactor(replay.speed);
    if (step.type === 'final') {
      replay.timer = setTimeout(() => finishReplay(replay, false), Math.max(200, 520 / factor));
      return;
    }
    replay.timer = setTimeout(() => tickReplay(replay), Math.max(120, (step.duration || 260) / factor));
  }

  function applyReplayStep(replay, step) {
    if (step.type === 'intro') {
      replay.el.round.textContent = '准备回合';
      setReplayAction(replay, `双方列阵，${replay.res.teams.A.name} 对阵 ${replay.res.teams.B.name}`);
      addReplayFeed(replay, 'system', null, `战斗开始，共 ${replay.res.rounds} 回合`);
      return;
    }
    if (step.type === 'round') {
      replay.currentRound = step.round;
      replay.el.round.textContent = `第 ${step.round} 回合`;
      setReplayAction(replay, `第 ${step.round} 回合 · 双方开始行动`);
      showReplayRoundFlash(replay, step.round);
      addReplayFeed(replay, 'round', null, step.title || `第 ${step.round} 回合`);
      return;
    }
    if (step.type === 'final') {
      setReplayAction(replay, '战斗结束');
      return;
    }
    applyReplayEntry(replay, step.entry, step);
  }

  function applyReplayEntry(replay, e, step) {
    if (!e) return;
    const text = String(e.text || '');
    const targetCard = e.uid ? replay.cards[e.uid] : null;
    const sourceCard = e.sourceUid ? replay.cards[e.sourceUid] : null;
    const actorCard = ['action', 'tactic', 'attack', 'crit'].includes(e.kind) ? targetCard : sourceCard;
    if (actorCard) {
      Object.values(replay.cards).forEach(c => c.classList.remove('is-active'));
      actorCard.classList.add('is-active');
    }
    applyReplayBuffs(replay, e);
    const isDmg = e.kind !== 'heal' && typeof e.amount === 'number' && typeof e.remaining === 'number' && text.indexOf('损失了') >= 0;
    if (e.kind === 'attack') {
      replayLunge(replay, e.uid, e.targetUid);
      setReplayAction(replay, text);
    } else if (isDmg || e.kind === 'damage') {
      const st = targetCard ? replay.units[e.uid] : null;
      if (st && isDmg) {
        st.troops = Math.max(0, Number(e.remaining));
        st.wounded = Math.max(0, Math.min(st.max - st.troops, st.wounded + Math.floor((Number(e.amount) || 0) * 0.95)));
        if (st.troops <= 0) { st.dead = true; markReplayCardDead(replay, e.uid); }
        updateReplayCard(replay, e.uid);
        updateReplayTeams(replay);
      }
      if (targetCard && isDmg) {
        replayLunge(replay, e.sourceUid, e.uid);
        hitReplayCard(targetCard);
        popupReplayText(targetCard, `-${fmt(e.amount || 0)}`, e.crit ? 'crit' : 'damage');
        if (e.crit) popupReplayText(targetCard, '暴击', 'crit-sub');
      }
      setReplayAction(replay, text);
    } else if (e.kind === 'heal') {
      const st = targetCard ? replay.units[e.uid] : null;
      if (st) {
        if (Number.isFinite(Number(e.remaining))) st.troops = Math.max(0, Number(e.remaining));
        else st.troops = Math.min(st.max, st.troops + (Number(e.amount) || 0));
        st.wounded = Math.max(0, Math.min(st.max - st.troops, st.wounded - (Number(e.amount) || 0)));
        updateReplayCard(replay, e.uid);
        updateReplayTeams(replay);
      }
      if (targetCard) {
        popupReplayText(targetCard, `+${fmt(e.amount || 0)}`, 'heal');
        targetCard.classList.remove('is-healed');
        void targetCard.offsetWidth;
        targetCard.classList.add('is-healed');
      }
      setReplayAction(replay, text);
    } else if (e.kind === 'death') {
      const st = replay.units[e.uid];
      if (st) { st.wounded = Math.floor(st.wounded * 0.6); }
      markReplayCardDead(replay, e.uid);
      if (targetCard) popupReplayText(targetCard, '阵亡', 'death');
      updateReplayTeams(replay);
      setReplayAction(replay, text);
    } else if (e.kind === 'dodge') {
      if (targetCard) popupReplayText(targetCard, '规避', 'control');
      setReplayAction(replay, text);
    } else if (e.kind === 'control') {
      const control = text.match(/进入(混乱|怯战|犹豫|暴走|挑衅|围困|沉默)状态/);
      if (targetCard && control) popupReplayText(targetCard, control[1], 'control');
      setReplayAction(replay, text);
    } else if (e.kind === 'crit') {
      if (actorCard) popupReplayText(actorCard, '暴击', 'crit-sub');
      setReplayAction(replay, text);
    } else if (e.kind === 'tactic') {
      if (/(发动|准备).*【/.test(text) && !/(未发动|发动率|已存在)/.test(text)) {
        showReplaySkill(replay, text, e.side);
      }
      setReplayAction(replay, text);
    } else if (e.kind === 'summary') {
      replayRoundEnd(replay, e);
      setReplayAction(replay, text);
    } else if (e.kind === 'action' || e.kind === 'end') {
      setReplayAction(replay, text);
    }
    addReplayFeed(replay, e.kind, e.side, text);
  }

  function markReplayCardDead(replay, uid) {
    const st = replay.units[uid];
    if (!st) return;
    st.dead = true;
    st.troops = 0;
    const card = replay.cards[uid];
    if (!card) return;
    card.classList.add('is-dead');
    const dead = card.querySelector('[data-br-dead]');
    if (dead) dead.hidden = false;
    updateReplayCard(replay, uid);
  }

  function updateReplayCard(replay, uid) {
    const st = replay.units[uid];
    const card = replay.cards[uid];
    if (!st || !card) return;
    const pct = Math.max(0, Math.min(100, st.troops / st.max * 100));
    const wPct = Math.max(0, Math.min(100 - pct, (st.wounded || 0) / st.max * 100));
    const hp = card.querySelector('[data-br-hp]');
    if (hp) hp.style.width = pct + '%';
    const hpw = card.querySelector('[data-br-hp-w]');
    if (hpw) hpw.style.width = wPct + '%';
    const num = card.querySelector('[data-br-troops]');
    if (num) num.textContent = fmt(st.troops);
    card.classList.toggle('is-low', pct <= 30 && !st.dead);
  }

  function updateReplayTeams(replay) {
    ['A', 'B'].forEach(side => {
      const team = replay.res.teams[side];
      let total = 0, wounded = 0;
      team.heroes.forEach(h => {
        const st = replay.units[h.uid];
        if (st) { total += st.troops; wounded += st.wounded || 0; }
      });
      const init = Math.max(1, team.initialTroops || 1);
      const el = replay.root.querySelector(`[data-br-team-total="${side}"]`);
      if (el) el.textContent = `余 ${fmt(total)} / ${fmt(init)} · 伤 ${fmt(wounded)}`;
      const bar = replay.root.querySelector(`[data-br-team-hp="${side}"]`);
      if (bar) {
        const f = bar.querySelector('[data-br-team-hp-f]');
        const w = bar.querySelector('[data-br-team-hp-w]');
        const pct = Math.max(0, Math.min(100, total / init * 100));
        const wPct = Math.max(0, Math.min(100 - pct, wounded / init * 100));
        if (f) f.style.width = pct + '%';
        if (w) w.style.width = wPct + '%';
      }
    });
  }

  function updateReplayProgress(replay) {
    const total = Math.max(1, replay.steps.length - 1);
    const pct = Math.max(0, Math.min(100, Math.round(replay.idx / total * 100)));
    replay.el.progress.style.width = pct + '%';
    replay.el.progressLabel.textContent = pct + '%';
    replay.el.stepLabel.textContent = `${Math.max(0, Math.min(replay.idx + 1, replay.steps.length))} / ${replay.steps.length - 1}`;
  }

  const REPLAY_BAD_STATES = ['无法普通攻击', '无法发动主动战法', '无法被选为目标'];
  function replayDtypeShort(d) {
    if (!d || d === '全部') return '';
    if (d === '攻击') return '武';
    if (d === '策略') return '谋';
    return String(d).slice(0, 2);
  }
  function addReplayBadge(replay, uid, label, cls, rounds) {
    if (!replay.badges) replay.badges = {};
    const list = replay.badges[uid] || (replay.badges[uid] = []);
    const ex = list.find(b => b.label === label);
    if (ex) {
      if (rounds != null && ex.rounds != null) ex.rounds = Math.max(ex.rounds, rounds);
    } else {
      list.push({ label, cls, rounds });
      if (list.length > 8) list.splice(0, list.length - 8);
    }
    renderReplayBuffs(replay, uid);
  }
  function clearReplayBadges(replay, uid, cls) {
    const list = (replay.badges || {})[uid];
    if (!list) return;
    replay.badges[uid] = cls ? list.filter(b => b.cls !== cls) : [];
    renderReplayBuffs(replay, uid);
  }
  function renderReplayBuffs(replay, uid) {
    const card = replay.cards[uid];
    if (!card) return;
    const box = card.querySelector('[data-br-buffs]');
    if (!box) return;
    const list = (replay.badges || {})[uid] || [];
    box.innerHTML = list.map(b => `<span class="br-buff ${b.cls}">${esc(b.label)}${b.rounds != null ? `<em>${b.rounds}</em>` : ''}</span>`).join('');
  }
  function applyReplayBuffs(replay, e) {
    if (!e || !e.uid || !replay.units[e.uid]) return;
    const text = String(e.text || '');
    const uid = e.uid;
    const prep = replay.currentRound === 0;
    let m = text.match(/进入(.+?)状态(?:，持续(\d+)回合)?/);
    if (e.kind === 'control') {
      if (m) addReplayBadge(replay, uid, m[1], 'bad', m[2] != null ? Number(m[2]) : (prep ? null : 1));
      return;
    }
    if (e.kind === 'dot') {
      m = text.match(/陷入(.+?)状态，伤害率[\d.]+%，持续(\d+)回合/);
      if (m) addReplayBadge(replay, uid, m[1], 'bad', Number(m[2]));
      return;
    }
    if (e.kind !== 'buff') return;
    if (/移除全部有害负面状态/.test(text)) { clearReplayBadges(replay, uid, 'bad'); return; }
    if (/个有益效果被移除/.test(text)) { clearReplayBadges(replay, uid, 'good'); return; }
    m = text.match(/的(.+?)状态已刷新/);
    if (m) {
      const list = (replay.badges || {})[uid] || [];
      const ex = list.find(b => b.label === m[1]);
      if (ex && ex.rounds != null) ex.rounds = Math.max(ex.rounds, prep ? ex.rounds : 1);
      return;
    }
    if (/已存在|无法叠加|后手无效|无视兵种相克|免疫/.test(text)) return;
    m = text.match(/获得(.+?)状态(?:，持续(\d+)回合)?/);
    if (m) { addReplayBadge(replay, uid, m[1], REPLAY_BAD_STATES.includes(m[1]) ? 'bad' : 'good', m[2] != null ? Number(m[2]) : (prep ? null : 1)); return; }
    m = text.match(/战法发动率提高([\d.]+%)/);
    if (m) { addReplayBadge(replay, uid, `发动+${m[1]}`, 'good', prep ? null : 1); return; }
    m = text.match(/造成的(.+?)伤害(提高|降低)([\d.]+%)/);
    if (m) { addReplayBadge(replay, uid, replayDtypeShort(m[1]) + (m[2] === '提高' ? `增伤${m[3]}` : `伤减${m[3]}`), m[2] === '提高' ? 'good' : 'bad', prep ? null : 1); return; }
    m = text.match(/受到的(.+?)伤害(提高|降低)([\d.]+%)/);
    if (m) { addReplayBadge(replay, uid, replayDtypeShort(m[1]) + (m[2] === '提高' ? `易伤${m[3]}` : `减伤${m[3]}`), m[2] === '提高' ? 'bad' : 'good', prep ? null : 1); return; }
    m = text.match(/受到的恢复效果提高([\d.]+%)/);
    if (m) { addReplayBadge(replay, uid, `受疗+${m[1]}`, 'good', prep ? null : 1); return; }
    m = text.match(/的(攻击|防御|谋略|速度|攻城)(提高|降低)([\d.]+%|\d+)/);
    if (m) { addReplayBadge(replay, uid, m[1].slice(0, 1) + (m[2] === '提高' ? '+' : '-') + m[3], m[2] === '提高' ? 'good' : 'bad', prep ? null : 1); return; }
  }
  function replayRoundEnd(replay, e) {
    const round = Number(e && e.round);
    const res = replay.res;
    Object.keys(replay.units).forEach(uid => {
      const st = replay.units[uid];
      if (round > 0 && round < res.rounds) st.wounded = Math.floor((st.wounded || 0) * 0.87);
      const list = (replay.badges || {})[uid];
      if (list) {
        for (const b of list) if (b.rounds != null) b.rounds -= 1;
        replay.badges[uid] = list.filter(b => b.rounds == null || b.rounds > 0);
        renderReplayBuffs(replay, uid);
      }
      updateReplayCard(replay, uid);
    });
    updateReplayTeams(replay);
  }
  function seedReplayPrepBadges(replay) {
    (replay.res.log || []).forEach(block => {
      if (block.kind !== 'prep') return;
      (block.entries || []).forEach(e => applyReplayBuffs(replay, e));
    });
  }

  function setReplayAction(replay, text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    replay.el.action.textContent = clean;
    replay.el.action.classList.remove('is-pop');
    void replay.el.action.offsetWidth;
    replay.el.action.classList.add('is-pop');
  }

  function showReplaySkill(replay, text, side) {
    const match = String(text || '').match(/【([^】]{1,16})】/);
    if (!match) return;
    const el = replay.el.skill;
    el.querySelector('b').textContent = match[1];
    el.dataset.side = side || '';
    el.classList.remove('is-show');
    void el.offsetWidth;
    el.classList.add('is-show');
    clearTimeout(replay.skillTimer);
    replay.skillTimer = setTimeout(() => el.classList.remove('is-show'), 1150);
  }

  function showReplayRoundFlash(replay, round) {
    const el = replay.el.flash;
    el.querySelector('b').textContent = `第 ${round} 回合`;
    el.querySelector('small').textContent = `${replay.res.teams.A.name} 对阵 ${replay.res.teams.B.name}`;
    el.classList.remove('is-show');
    void el.offsetWidth;
    el.classList.add('is-show');
    clearTimeout(replay.flashTimer);
    replay.flashTimer = setTimeout(() => el.classList.remove('is-show'), 1050);
  }

  function replayLunge(replay, actorUid, targetUid) {
    if (!actorUid || !targetUid || actorUid === targetUid) return;
    const card = replay.cards[actorUid];
    if (!card) return;
    const cls = card.dataset.side === 'A' ? 'lunge-up' : 'lunge-down';
    card.classList.remove('lunge-up', 'lunge-down');
    void card.offsetWidth;
    card.classList.add(cls);
    setTimeout(() => card.classList.remove(cls), 430);
  }

  function hitReplayCard(card) {
    if (!card) return;
    card.classList.remove('is-hit');
    void card.offsetWidth;
    card.classList.add('is-hit');
    setTimeout(() => card.classList.remove('is-hit'), 420);
  }

  function popupReplayText(card, text, cls) {
    if (!card) return;
    const layer = card.querySelector('.br-pop-layer');
    if (!layer) return;
    const el = document.createElement('span');
    el.className = `br-pop ${cls || ''}`;
    el.textContent = text;
    el.style.left = `${34 + Math.random() * 32}%`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 1250);
  }

  function addReplayFeed(replay, kind, side, text) {
    const row = document.createElement('div');
    row.className = `br-feed-row k-${entryGroup(kind)}`;
    const tag = TAG_LABELS[kind] || (kind === 'round' ? '回合' : '战报');
    row.innerHTML = `<span class="br-feed-tag">${esc(tag)}</span>${side ? `<span class="br-feed-side s-${side}">${side === 'A' ? '攻' : '守'}</span>` : ''}<span class="br-feed-text">${esc(text || '')}</span>`;
    replay.el.feed.appendChild(row);
    while (replay.el.feed.children.length > 7) replay.el.feed.firstElementChild.remove();
  }

  function setReplaySpeed(replay, speed) {
    if (!REPLAY_SPEED_STEPS.includes(speed)) return;
    replay.speed = speed;
    try { localStorage.setItem(REPLAY_SPEED_KEY, String(speed)); } catch (err) {}
    replay.root.querySelectorAll('[data-br-speed]').forEach(btn => {
      btn.classList.toggle('is-active', Number(btn.dataset.brSpeed) === speed);
    });
    if (replay.running && !replay.ended) {
      clearTimeout(replay.timer);
      replay.timer = setTimeout(() => tickReplay(replay), 100);
    }
  }

  function toggleReplayPause(replay) {
    if (!replay) return;
    if (replay.ended) { startReplay(replay); return; }
    replay.running = !replay.running;
    clearTimeout(replay.timer);
    replay.el.overlay.classList.toggle('is-paused', !replay.running);
    replay.el.play.textContent = replay.running ? '暂停' : '继续';
    if (replay.running) replay.timer = setTimeout(() => tickReplay(replay), 100);
  }

  function finishReplay(replay, skipped) {
    if (!replay || replay.ended) return;
    clearTimeout(replay.timer);
    replay.running = false;
    replay.ended = true;
    replay.idx = replay.steps.length - 1;
    const res = replay.res;
    res.units.forEach(u => {
      const st = replay.units[u.uid];
      if (!st) return;
      st.troops = Math.max(0, Number(u.troops) || 0);
      st.wounded = Math.max(0, Number(u.wounded) || 0);
      st.dead = !!u.dead || st.troops <= 0;
      updateReplayCard(replay, u.uid);
      if (st.dead) {
        const card = replay.cards[u.uid];
        if (card) {
          card.classList.add('is-dead');
          const dead = card.querySelector('[data-br-dead]');
          if (dead) dead.hidden = false;
        }
      }
    });
    updateReplayTeams(replay);
    updateReplayProgress(replay);
    replay.el.round.textContent = `第 ${res.rounds} 回合`;
    replay.el.overlay.classList.remove('is-paused');
    replay.el.overlay.classList.add('is-ended');
    replay.el.play.textContent = '重新播放';
    if (skipped) addReplayFeed(replay, 'system', null, '已跳到结算');
    setReplayAction(replay, res.winner === 'draw' ? '战斗结束 · 平局' : `战斗结束 · ${res.winnerName}获胜`);
    const winner = res.winner === 'A' || res.winner === 'B' ? res.winner : 'draw';
    replay.el.finalCard.dataset.win = winner;
    replay.el.finalTitle.textContent = res.winner === 'draw' ? '平 局' : `${res.winnerName} 获胜`;
    replay.el.finalSub.textContent = res.winner === 'draw'
      ? `${res.rounds} 回合战罢，双方均未能击溃敌军大营。`
      : `第 ${res.rounds} 回合，敌方大营失守，战斗结束。`;
    replay.el.finalStats.innerHTML = ['A', 'B'].map(side => {
      const team = res.teams[side];
      const roleLabel = side === 'A' ? '攻方' : '守方';
      // 示例队伍名就叫「攻方 / 守方」，别把标签重复两遍
      const nameText = String(team.name || '').trim();
      const head = !nameText || nameText === roleLabel ? roleLabel : `${roleLabel} · ${nameText}`;
      return `<div class="br-final-stat s-${side}">
        <span>${esc(head)}</span>
        <b>${fmt(team.troops)}</b>
        <small>余兵 / 初始 ${fmt(team.initialTroops)} · 伤兵 ${fmt(team.wounded)}</small>
      </div>`;
    }).join('<i class="br-final-vs">VS</i>');
    replay.el.final.hidden = false;
    replay.el.final.classList.remove('is-show');
    void replay.el.final.offsetWidth;
    replay.el.final.classList.add('is-show');
  }

  /* ------------------------------------------------------------------ *
   * 历史战报
   * ------------------------------------------------------------------ */
  let suppressHistorySave = false;
  let dbFileHandle = null;

  function loadHistory() {
    try {
      const raw = JSON.parse(localStorage.getItem(historyKey()) || '[]');
      return Array.isArray(raw) ? raw.filter(r => r && r.id && r.config) : [];
    } catch (err) { return []; }
  }
  function persistHistory(list) {
    historyCache = list.slice(0, 400);
    try { localStorage.setItem(historyKey(), JSON.stringify(historyCache)); } catch (err) { console.warn('保存历史战报失败', err); }
    writeDbFile(historyCache);
  }
  function dbPayload(list) {
    return { version: 1, kind: 'stzb-sim-db', db: dbState.key, label: dbState.label, exportedAt: new Date().toISOString(), history: list };
  }
  async function writeDbFile(list) {
    if (!dbFileHandle) return;
    try {
      const w = await dbFileHandle.createWritable();
      await w.write(JSON.stringify(dbPayload(list), null, 2));
      await w.close();
    } catch (err) {
      console.warn('写入数据库文件失败', err);
      toast('写入数据库文件失败：' + (err && err.message ? err.message : err), 'bad');
    }
  }
  async function openDbFile() {
    if (dbState.shared && !dbState.canEditShared) { toast('当前账号对同盟共享库只读', 'bad'); return; }
    if (!window.showOpenFilePicker) { toast('当前浏览器不支持选择文件路径，已改用导入', 'bad'); const inp = $('#historyImportInput'); if (inp) inp.click(); return; }
    try {
      const [handle] = await window.showOpenFilePicker({
        multiple: false,
        types: [{ description: '战斗模拟数据库', accept: { 'application/json': ['.json', '.stzb'] } }]
      });
      const file = await handle.getFile();
      const parsed = JSON.parse(await file.text());
      const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.history) ? parsed.history : []);
      const valid = rows.filter(r => r && r.id && r.config);
      if (!valid.length) { toast('文件中没有可用的战报数据', 'bad'); return; }
      if (!confirm(`将用「${file.name}」中的 ${valid.length} 条战报替换当前数据库（当前 ${loadHistory().length} 条），继续？`)) return;
      dbFileHandle = handle;
      persistHistory(valid.sort((a, b) => b.time - a.time));
      renderHistory();
      toast(`已定位数据库文件「${file.name}」`, 'good');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      toast('打开数据库失败：' + (err && err.message ? err.message : err), 'bad');
    }
  }
  async function saveDbFileAs() {
    if (dbState.shared && !dbState.canEditShared) { toast('当前账号对同盟共享库只读', 'bad'); return; }
    if (!window.showSaveFilePicker) { exportHistoryFile(); return; }
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: `stzb-history-${dbState.key.replace(/[^\w-]+/g, '_')}.json`,
        types: [{ description: '战斗模拟数据库', accept: { 'application/json': ['.json'] } }]
      });
      dbFileHandle = handle;
      await writeDbFile(loadHistory());
      renderHistory();
      toast('数据库已保存到所选路径', 'good');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      toast('保存数据库失败：' + (err && err.message ? err.message : err), 'bad');
    }
  }
  function saveHistoryRecord(res, config, batch) {
    if (suppressHistorySave) return;
    if (dbState.shared && !dbState.canEditShared) return;
    if (!res || !config) return;
    const heroesOf = side => (config[side] ? config[side].heroes : []).map(h => {
      const hero = heroById.get(Number(h.heroId));
      return hero ? hero.name : '';
    }).filter(Boolean);
    const rec = {
      id: 'h' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36),
      time: Date.now(),
      db: dbState.key,
      A: config.attacker.name || '攻方',
      B: config.defender.name || '守方',
      heroesA: heroesOf('attacker'),
      heroesB: heroesOf('defender'),
      winner: res.winner,
      winnerName: res.winner === 'draw' ? '平局' : (res.winnerName || ''),
      rounds: res.rounds,
      seed: config.seed,
      terrain: config.terrain,
      config,
      batch: batch ? {
        total: batch.total, wins: batch.wins, draws: batch.draws, losses: batch.losses,
        roundsSum: batch.roundsSum, elapsedMs: batch.elapsedMs, baseSeed: batch.baseSeed,
        threads: batch.threads, sampleSeed: batch.sampleSeed, sampleWinner: batch.sampleWinner,
        sampleRounds: batch.sampleRounds
      } : null
    };
    const list = loadHistory();
    list.unshift(rec);
    persistHistory(list);
  }
  function fmtHistoryTime(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function historyFiltered() {
    const f = historyFilters;
    const q = (f.q || '').trim().toLowerCase();
    const from = f.from ? new Date(f.from + 'T00:00:00').getTime() : null;
    const to = f.to ? new Date(f.to + 'T23:59:59').getTime() : null;
    return loadHistory().filter(r => {
      if (f.winner !== 'all' && r.winner !== f.winner) return false;
      if (from != null && r.time < from) return false;
      if (to != null && r.time > to) return false;
      if (!q) return true;
      const text = [r.A, r.B, (r.heroesA || []).join(' '), (r.heroesB || []).join(' '), String(r.seed)].join(' ').toLowerCase();
      return text.includes(q);
    });
  }
  function renderDbBar() {
    const bar = $('#dbBar');
    if (!bar) return;
    const options = [
      { key: 'personal', label: '个人数据库' },
      { key: 'shared', label: '同盟共享数据库' }
    ];
    if (!options.some(o => o.key === dbState.key)) options.push({ key: dbState.key, label: dbState.label || dbState.key });
    bar.innerHTML = `当前数据库
      <select id="dbSelect">${options.map(o => `<option value="${esc(o.key)}" ${o.key === dbState.key ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>
      <button type="button" class="btn tiny ghost" id="dbOpenFile">打开数据库文件</button>
      <button type="button" class="btn tiny ghost" id="dbSaveFile">另存到路径</button>
      <span class="db-hint">战报与阵容按数据库分开保存，默认存放在浏览器本地；可直接定位或另存为本地数据库文件，也可用右上角导入 / 导出迁移。${dbFileHandle ? ' 当前文件：' + esc(dbFileHandle.name) : ''}</span>
      ${dbState.shared && !dbState.canEditShared ? '<span class="db-lock">当前账号对同盟共享库只读</span>' : ''}`;
  }
  function renderHistory() {
    const host = $('#historyList');
    if (!host) return;
    renderDbBar();
    const list = historyFiltered();
    const count = $('#historyCount');
    if (count) count.textContent = `共 ${list.length} 条 · 数据库 ${dbState.label || dbState.key}`;
    if (!list.length) {
      host.innerHTML = '<div class="history-empty">当前筛选条件下没有历史战报。完成一次推演后会自动归档到这里。</div>';
      return;
    }
    host.innerHTML = `<div class="history-list">${list.slice(0, 200).map(r => {
      const badge = r.winner === 'A' ? '<span class="win-badge A">攻方胜</span>'
        : r.winner === 'B' ? '<span class="win-badge B">守方胜</span>'
          : '<span class="win-badge draw">平局</span>';
      const batchText = r.batch ? ` · 批量 ${fmt(r.batch.total)} 局（胜 ${fmt(r.batch.wins)} / 平 ${fmt(r.batch.draws)} / 负 ${fmt(r.batch.losses)}）` : '';
      return `<div class="history-row" data-hid="${esc(r.id)}">
        <div class="history-time">${esc(fmtHistoryTime(r.time))}<br>种子 ${esc(r.seed)}</div>
        <div class="history-main">
          <div class="history-vs"><b>${esc(r.A)}</b><span>vs</span><b>${esc(r.B)}</b>${badge}<span class="history-meta">第 ${esc(r.rounds)} 回合</span></div>
          <div class="history-meta">攻方：${esc((r.heroesA || []).join(' / ') || '—')}　守方：${esc((r.heroesB || []).join(' / ') || '—')}${esc(batchText)}</div>
        </div>
        <div class="history-actions">
          <button type="button" class="btn tiny ghost" data-hist-view>查看</button>
          <button type="button" class="btn tiny ghost" data-hist-anim>动画</button>
          <button type="button" class="btn tiny ghost" data-hist-lineup>导入阵容</button>
          <button type="button" class="btn tiny ghost" data-hist-del>删除</button>
        </div>
      </div>`;
    }).join('')}</div>`;
  }
  function replayHistory(id, withAnimation) {
    const rec = loadHistory().find(r => r.id === id);
    if (!rec) { toast('该历史战报已被删除', 'bad'); return; }
    try {
      const battle = new BattleCtor(rec.config);
      const res = battle.run();
      result = res;
      currentBattle = battle;
      lastConfig = rec.config;
      batchResult = rec.batch ? {
        total: rec.batch.total, wins: rec.batch.wins, draws: rec.batch.draws, losses: rec.batch.losses,
        roundsSum: rec.batch.roundsSum, elapsedMs: rec.batch.elapsedMs,
        lossA: rec.batch.lossA || 0, lossB: rec.batch.lossB || 0,
        baseSeed: rec.batch.baseSeed, threads: rec.batch.threads,
        sampleSeed: rec.config.seed, sampleWinner: res.winner, sampleRounds: res.rounds
      } : null;
      collapsedBlocks = new Set();
      logFilters = { round: 'all', type: 'all', side: 'all', q: '', calc: true, collapse: false };
      reportTab = 'log';
      renderReport();
      switchPage('report');
      if (withAnimation) setTimeout(openBattleReplay, 30);
      toast(withAnimation ? '已从历史战报打开战斗动画' : '已从历史战报回放（相同种子可复现）', 'good');
    } catch (err) {
      console.error(err);
      toast('回放失败：' + (err && err.message ? err.message : '配置已失效'), 'bad');
    }
  }
  function importHistoryRecord(id) {
    const rec = loadHistory().find(r => r.id === id);
    if (!rec) return;
    state.teams.A = sanitizeTeam({
      name: rec.config.attacker.name, morale: rec.config.attacker.morale,
      facilities: rec.config.attacker.facilities,
      heroes: rec.config.attacker.heroes.map(h => ({
        heroId: h.heroId, level: h.level, troops: h.troops, troopType: h.troopType,
        traits: h.traits, tacticIds: h.tacticIds, treasureId: h.treasureId,
        treasureLevel: h.treasureLevel, treasureUpgrades: h.treasureUpgrades,
        treasureFourth: h.treasureFourth, treasureFourthTier: h.treasureFourthTier,
        redStar: h.redStar, alloc: h.alloc
      }))
    }, '攻方');
    state.teams.B = sanitizeTeam({
      name: rec.config.defender.name, morale: rec.config.defender.morale,
      facilities: rec.config.defender.facilities,
      heroes: rec.config.defender.heroes.map(h => ({
        heroId: h.heroId, level: h.level, troops: h.troops, troopType: h.troopType,
        traits: h.traits, tacticIds: h.tacticIds, treasureId: h.treasureId,
        treasureLevel: h.treasureLevel, treasureUpgrades: h.treasureUpgrades,
        treasureFourth: h.treasureFourth, treasureFourthTier: h.treasureFourthTier,
        redStar: h.redStar, alloc: h.alloc
      }))
    }, '守方');
    state.settings.seed = rec.config.seed;
    state.settings.maxRounds = rec.config.maxRounds;
    state.settings.terrain = rec.config.terrain;
    saveState();
    renderSetup();
    switchPage('setup');
    toast('已把历史阵容导入到战斗模拟', 'good');
  }
  function deleteHistoryRecord(id) {
    if (!confirm('确定删除这条历史战报吗？')) return;
    persistHistory(loadHistory().filter(r => r.id !== id));
    renderHistory();
    toast('已删除');
  }

  /* ------------------------------------------------------------------ *
   * 队伍存档（本地保存 + 登录后同步云端候选池）
   * ------------------------------------------------------------------ */
  const ARCHIVE_BASE = 'stzb_team_archive_v1';
  const ARCHIVE_SIDES = { A: '攻方', B: '守方' };
  let archiveSyncError = '';

  function archiveKey() { return ARCHIVE_BASE + ':' + (dbState.key || 'personal'); }
  function loadArchives() {
    try {
      const list = JSON.parse(localStorage.getItem(archiveKey()) || '[]');
      return Array.isArray(list) ? list.filter(r => r && r.name && r.team) : [];
    } catch (err) { return []; }
  }
  function persistArchives(list) {
    try { localStorage.setItem(archiveKey(), JSON.stringify(list)); } catch (err) {
      toast('本地存档空间不足，请删除部分存档', 'bad');
    }
    syncArchiveButton();
  }
  function newArchiveId() { return 't' + Date.now().toString(36) + Math.floor(Math.random() * 1000).toString(36); }
  function cloneJson(v) { return JSON.parse(JSON.stringify(v)); }
  function currentPlatformToken() {
    try { return localStorage.getItem('platformToken') || ''; } catch (err) { return ''; }
  }
  async function platformApi(path, opts) {
    const token = currentPlatformToken();
    if (!token) throw new Error('尚未登录平台账号');
    const res = await fetch('/api/platform' + path, Object.assign({}, opts, {
      headers: Object.assign({
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token
      }, (opts && opts.headers) || {})
    }));
    let data = null;
    try { data = await res.json(); } catch (err) { data = null; }
    if (!res.ok) throw new Error((data && (data.error || data.message)) || ('请求失败 ' + res.status));
    return data || {};
  }
  function archiveHeroNames(team) {
    return (team.heroes || []).filter(Boolean)
      .map(u => (heroById.get(Number(u.heroId)) || {}).name || '')
      .filter(Boolean);
  }
  /* 存档同时写入标准武将快照，登录后由后端直接汇入推演推荐候选池 */
  function canonicalHeroesForTeam(team) {
    return (team.heroes || []).filter(Boolean).map(u => {
      const hero = heroById.get(Number(u.heroId));
      if (!hero) return null;
      const skills = [];
      const main = tacticById.get(Number(hero.tacticId));
      skills.push({ slot: 1, id: hero.tacticId, name: main ? main.name : hero.tacticName, level: reportTacticLevel(u.mainTacticLevel) });
      (u.tacticIds || []).forEach((id, i) => {
        const tactic = tacticById.get(Number(id));
        if (!tactic) return;
        const level = reportTacticLevel((u.tacticLevels || {})[tactic.id]);
        skills.push({ slot: i + 2, id: tactic.id, name: tactic.name, level });
      });
      const treasure = treasureById.get(Number(u.treasureId));
      let attrName = '';
      if (treasure && u.treasureFourth) {
        const affix = treasureFourthAffix(u.treasureFourth);
        if (affix) {
          const tier = normalizeFourthTier(affix, u.treasureFourthTier);
          attrName = [affix.name, affix.desc, treasureFourthValueText(affix, tier)].filter(Boolean).join('|');
        }
      }
      return {
        id: hero.id,
        name: hero.name,
        level: u.level,
        troops: u.troops,
        posName: POS_NAMES[u.position] || '',
        troopName: u.troopType,
        skills,
        gearName: treasure ? treasure.name : '',
        gearLevel: u.treasureLevel,
        attrName,
        alloc: cloneJson(u.alloc || {}),
        redStar: u.redStar
      };
    }).filter(Boolean);
  }
  function upsertArchiveLocal(rec) {
    const list = loadArchives();
    const idx = list.findIndex(r => r.id === rec.id || (r.name === rec.name));
    if (idx >= 0) list[idx] = rec;
    else list.unshift(rec);
    persistArchives(list);
  }
  function removeArchiveLocal(id) {
    persistArchives(loadArchives().filter(r => r.id !== id));
  }
  async function pushArchiveToServer(rec) {
    if (!currentPlatformToken()) return { skipped: true };
    try {
      const data = await platformApi('/sim/teams', {
        method: 'POST',
        body: JSON.stringify({
          name: rec.name,
          side: rec.side,
          heroes: canonicalHeroesForTeam(rec.team),
          payload: { team: rec.team, db: dbState.key, version: 1 },
          source: 'simulator'
        })
      });
      if (data.team && data.team.id) {
        rec.remoteId = data.team.id;
        rec.updatedAt = data.team.updatedAt || rec.updatedAt;
        upsertArchiveLocal(rec);
      }
      return data;
    } catch (err) {
      return { error: err };
    }
  }
  async function mergeRemoteArchives() {
    archiveSyncError = '';
    if (!currentPlatformToken()) return false;
    try {
      const data = await platformApi('/sim/teams');
      const remote = Array.isArray(data.teams) ? data.teams : [];
      const list = loadArchives();
      for (const rt of remote) {
        const teamRaw = rt && rt.payload && rt.payload.team;
        if (!rt || !rt.name || !teamRaw) continue;
        const team = sanitizeTeam(teamRaw, ARCHIVE_SIDES[rt.side] || '攻方');
        if (!team.heroes.some(Boolean)) continue;
        const existing = list.find(r => r.name === rt.name || (rt.id && r.remoteId === rt.id));
        const remoteAt = Date.parse(rt.updatedAt) || 0;
        if (!existing) {
          list.push({
            id: newArchiveId(),
            remoteId: rt.id,
            name: rt.name,
            side: rt.side === 'B' ? 'B' : 'A',
            team,
            createdAt: rt.createdAt || new Date().toISOString(),
            updatedAt: rt.updatedAt || new Date().toISOString(),
            source: rt.source || 'simulator'
          });
        } else {
          existing.remoteId = rt.id;
          const localAt = Date.parse(existing.updatedAt) || 0;
          if (remoteAt > localAt) {
            existing.team = team;
            existing.side = rt.side === 'B' ? 'B' : 'A';
            existing.updatedAt = rt.updatedAt;
          }
        }
      }
      persistArchives(list);
      return true;
    } catch (err) {
      archiveSyncError = err && err.message ? err.message : '云端同步失败';
      return false;
    }
  }
  function syncArchiveButton() {
    const btn = $('#btnArchives');
    if (!btn) return;
    const n = loadArchives().length;
    btn.textContent = n ? `队伍存档 · ${n}` : '队伍存档';
  }
  function archiveRowHtml(rec) {
    const names = archiveHeroNames(rec.team);
    return `<div class="archive-row" data-archive-id="${esc(rec.id)}">
      <div class="archive-main">
        <div class="archive-title"><b>${esc(rec.name)}</b><span class="archive-side ${rec.side === 'B' ? 'is-b' : 'is-a'}">${rec.side === 'B' ? '守方' : '攻方'}</span></div>
        <div class="archive-heroes">${esc(names.join(' / ') || '无武将')}</div>
        <div class="archive-meta">更新 ${esc(fmtHistoryTime(rec.updatedAt || Date.now()))} · ${rec.remoteId ? '已同步云端' : '仅本地'}</div>
      </div>
      <div class="archive-actions">
        <button type="button" class="btn tiny ghost" data-archive-import="A">导入攻方</button>
        <button type="button" class="btn tiny ghost" data-archive-import="B">导入守方</button>
        <button type="button" class="btn tiny ghost" data-archive-edit>编辑</button>
        <button type="button" class="btn tiny ghost" data-archive-del>删除</button>
      </div>
    </div>`;
  }
  function openSaveTeamModal(side) {
    const team = state.teams[side];
    if (!team.heroes.some(Boolean)) { toast('当前阵容为空，无法保存', 'bad'); return; }
    const list = loadArchives();
    const fallback = ARCHIVE_SIDES[side] + '阵容';
    const defaultName = team.name && !['攻方', '守方'].includes(team.name) ? team.name : fallback;
    const names = archiveHeroNames(team);
    const modal = openModal({
      title: '保存队伍',
      subtitle: `${ARCHIVE_SIDES[side]} · ${names.join(' / ') || '无武将'}`,
      bodyHtml: `<div class="archive-form">
        <label class="archive-field">存档名称
          <input id="archiveSaveName" maxlength="30" value="${esc(defaultName)}" placeholder="例如：弓兵主力">
        </label>
        <p class="archive-hint">同名存档会被覆盖。登录平台账号后会自动同步云端，并纳入推演推荐的候选池。</p>
        <p class="archive-hint" data-archive-dup hidden></p>
      </div>`,
      footHtml: `<button type="button" class="btn ghost" data-modal-close>取消</button>
        <button type="button" class="btn primary" id="archiveSaveConfirm">保存存档</button>`
    });
    if (!modal) return;
    const input = modal.querySelector('#archiveSaveName');
    const dup = modal.querySelector('[data-archive-dup]');
    const checkDup = () => {
      const name = (input.value || '').trim();
      const hit = list.find(r => r.name === name);
      dup.hidden = !hit;
      if (hit) dup.textContent = `已存在同名存档「${hit.name}」，保存后将覆盖原来的${ARCHIVE_SIDES[hit.side]}阵容。`;
    };
    input.addEventListener('input', checkDup);
    checkDup();
    setTimeout(() => { input.focus(); input.select(); }, 40);
    modal.querySelector('#archiveSaveConfirm').addEventListener('click', async () => {
      const name = (input.value || '').trim();
      if (!name) { toast('请填写存档名称', 'bad'); return; }
      const old = list.find(r => r.name === name);
      if (old && !confirm(`已存在同名存档「${name}」，覆盖原阵容？`)) return;
      const now = new Date().toISOString();
      const rec = {
        id: old ? old.id : newArchiveId(),
        remoteId: old ? old.remoteId : null,
        name,
        side,
        team: cloneJson(team),
        createdAt: old ? old.createdAt : now,
        updatedAt: now,
        source: 'simulator'
      };
      upsertArchiveLocal(rec);
      closeModal();
      toast(currentPlatformToken() ? `已保存「${name}」，正在同步云端…` : `已保存「${name}」到本地存档`, 'good');
      const pushed = await pushArchiveToServer(rec);
      if (pushed && pushed.error) toast('云端同步失败：' + pushed.error.message, 'bad');
      else if (pushed && !pushed.skipped) toast('「' + name + '」已同步云端，可作为推演推荐候选', 'good');
    });
  }
  function openArchiveEditModal(id) {
    const rec = loadArchives().find(r => r.id === id);
    if (!rec) { toast('该存档已不存在', 'bad'); return; }
    const names = archiveHeroNames(rec.team);
    const modal = openModal({
      title: '编辑队伍存档',
      subtitle: `${names.join(' / ') || '无武将'}`,
      bodyHtml: `<div class="archive-form">
        <label class="archive-field">存档名称
          <input id="archiveEditName" maxlength="30" value="${esc(rec.name)}">
        </label>
        <label class="archive-field">默认阵营
          <select id="archiveEditSide">
            <option value="A" ${rec.side !== 'B' ? 'selected' : ''}>攻方</option>
            <option value="B" ${rec.side === 'B' ? 'selected' : ''}>守方</option>
          </select>
        </label>
        <div class="archive-hint">用当前布阵覆盖：把当前攻方 / 守方阵容写入此存档；载入继续编辑：把存档放回布阵页，改完再点该阵营的「保存队伍」覆盖同名存档。</div>
        <div class="archive-edit-actions">
          <button type="button" class="btn tiny ghost" data-archive-overwrite="A">用当前攻方覆盖</button>
          <button type="button" class="btn tiny ghost" data-archive-overwrite="B">用当前守方覆盖</button>
          <button type="button" class="btn tiny ghost" data-archive-load="A">载入攻方继续编辑</button>
          <button type="button" class="btn tiny ghost" data-archive-load="B">载入守方继续编辑</button>
        </div>
      </div>`,
      footHtml: `<button type="button" class="btn ghost" data-modal-close>取消</button>
        <button type="button" class="btn primary" id="archiveEditSave">保存修改</button>`
    });
    if (!modal) return;
    const nameInput = modal.querySelector('#archiveEditName');
    const sideSelect = modal.querySelector('#archiveEditSide');
    modal.querySelectorAll('[data-archive-overwrite]').forEach(btn => {
      btn.addEventListener('click', () => {
        const side = btn.dataset.archiveOverwrite;
        const team = state.teams[side];
        if (!team.heroes.some(Boolean)) { toast(`${ARCHIVE_SIDES[side]}当前没有武将，无法覆盖`, 'bad'); return; }
        rec.team = cloneJson(team);
        rec.side = side;
        rec.updatedAt = new Date().toISOString();
        upsertArchiveLocal(rec);
        toast(`已用当前${ARCHIVE_SIDES[side]}阵容覆盖「${rec.name}」`, 'good');
        pushArchiveToServer(rec).then(r => { if (r && r.error) toast('云端同步失败：' + r.error.message, 'bad'); });
        closeModal();
      });
    });
    modal.querySelectorAll('[data-archive-load]').forEach(btn => {
      btn.addEventListener('click', () => {
        const side = btn.dataset.archiveLoad;
        importArchiveToSide(rec.id, side);
      });
    });
    modal.querySelector('#archiveEditSave').addEventListener('click', async () => {
      const name = (nameInput.value || '').trim();
      if (!name) { toast('请填写存档名称', 'bad'); return; }
      const clash = loadArchives().find(r => r.name === name && r.id !== rec.id);
      if (clash) { toast('已存在同名存档，请换一个名称', 'bad'); return; }
      rec.name = name;
      rec.side = sideSelect.value === 'B' ? 'B' : 'A';
      rec.updatedAt = new Date().toISOString();
      upsertArchiveLocal(rec);
      closeModal();
      toast('存档已更新', 'good');
      if (rec.remoteId && currentPlatformToken()) {
        try {
          await platformApi('/sim/teams/' + rec.remoteId, {
            method: 'PUT',
            body: JSON.stringify({
              name: rec.name,
              side: rec.side,
              heroes: canonicalHeroesForTeam(rec.team),
              payload: { team: rec.team, db: dbState.key, version: 1 }
            })
          });
        } catch (err) {
          toast('云端同步失败：' + (err && err.message ? err.message : '未知错误'), 'bad');
        }
      } else {
        const pushed = await pushArchiveToServer(rec);
        if (pushed && pushed.error) toast('云端同步失败：' + pushed.error.message, 'bad');
      }
    });
  }
  function importArchiveToSide(id, side) {
    const rec = loadArchives().find(r => r.id === id);
    if (!rec) { toast('该存档已不存在', 'bad'); return; }
    const team = sanitizeTeam(cloneJson(rec.team), ARCHIVE_SIDES[side]);
    if (!team.heroes.some(Boolean)) { toast('该存档没有有效武将', 'bad'); return; }
    team.name = rec.name.slice(0, 12) || ARCHIVE_SIDES[side];
    state.teams[side] = team;
    saveState();
    renderSetup();
    closeModal();
    switchPage('setup');
    toast(`已将「${rec.name}」导入${ARCHIVE_SIDES[side]}`, 'good');
  }
  async function deleteArchiveById(id) {
    const rec = loadArchives().find(r => r.id === id);
    if (!rec) return;
    if (!confirm(`删除存档「${rec.name}」？`)) return;
    removeArchiveLocal(id);
    if (rec.remoteId && currentPlatformToken()) {
      try { await platformApi('/sim/teams/' + rec.remoteId, { method: 'DELETE' }); }
      catch (err) { toast('本地已删除，云端删除失败：' + (err && err.message ? err.message : '未知错误'), 'bad'); }
    }
    toast(`已删除「${rec.name}」`);
    refreshArchiveManager();
  }
  function archiveManagerHtml() {
    const list = loadArchives();
    if (!list.length) {
      return '<div class="archive-empty">还没有队伍存档。在攻方或守方卡片点击「保存队伍」即可创建第一条存档。</div>';
    }
    return `<div class="archive-list" data-archive-list>${list.map(archiveRowHtml).join('')}</div>`;
  }
  function refreshArchiveManager() {
    const node = $('#archiveManagerList');
    if (node) node.innerHTML = archiveManagerHtml();
    syncArchiveButton();
  }
  function openArchiveManager() {
    const modal = openModal({
      title: '队伍存档',
      subtitle: '保存、重命名、编辑队伍配置，并一键导入攻方或守方',
      bodyHtml: `<div class="archive-toolbar">
          <input type="search" id="archiveSearch" placeholder="搜索存档名称 / 武将">
          <button type="button" class="btn tiny ghost" data-archive-save-side="A">保存当前攻方</button>
          <button type="button" class="btn tiny ghost" data-archive-save-side="B">保存当前守方</button>
        </div>
        <p class="archive-hint" data-archive-sync>${currentPlatformToken() ? '正在同步云端存档…' : '未登录平台账号：存档只保存在本机浏览器，登录后自动同步云端。'}</p>
        <div id="archiveManagerList">${archiveManagerHtml()}</div>`,
      footHtml: `<span class="archive-count">${loadArchives().length} 条存档</span><span class="spacer"></span><span class="archive-hint">存档也可在登录后进入推荐候选池</span>`
    });
    if (!modal) return;
    const local = { q: '' };
    const search = modal.querySelector('#archiveSearch');
    const listHost = () => modal.querySelector('#archiveManagerList');
    const renderFiltered = () => {
      const q = local.q.trim().toLowerCase();
      if (!q) { refreshArchiveManager(); return; }
      const hits = loadArchives().filter(r => (r.name + ' ' + archiveHeroNames(r.team).join(' ')).toLowerCase().includes(q));
      const host = listHost();
      if (host) host.innerHTML = hits.length
        ? `<div class="archive-list">${hits.map(archiveRowHtml).join('')}</div>`
        : '<div class="archive-empty">没有匹配的存档。</div>';
    };
    if (search) search.addEventListener('input', () => { local.q = search.value; renderFiltered(); });
    modal.addEventListener('click', ev => {
      const saveSide = ev.target.closest('[data-archive-save-side]');
      if (saveSide) { openSaveTeamModal(saveSide.dataset.archiveSaveSide); return; }
      const row = ev.target.closest('[data-archive-id]');
      if (!row) return;
      const id = row.dataset.archiveId;
      const imp = ev.target.closest('[data-archive-import]');
      if (imp) { importArchiveToSide(id, imp.dataset.archiveImport); return; }
      if (ev.target.closest('[data-archive-edit]')) { openArchiveEditModal(id); return; }
      if (ev.target.closest('[data-archive-del]')) deleteArchiveById(id);
    });
    mergeRemoteArchives().then(ok => {
      if (!document.body.contains(modal)) return;
      const note = modal.querySelector('[data-archive-sync]');
      if (!currentPlatformToken()) return;
      if (note) note.textContent = ok
        ? '云端存档已同步；已登录账号的存档会作为推演推荐候选。'
        : ('云端同步失败：' + (archiveSyncError || '未知错误'));
      renderFiltered();
    });
  }

  function exportHistoryFile() {
    const payload = { version: 1, kind: 'stzb-sim-db', db: dbState.key, label: dbState.label, exportedAt: new Date().toISOString(), history: loadHistory() };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `stzb-history-${dbState.key.replace(/[^\w-]+/g, '_')}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast('数据库已导出');
  }
  function importHistoryFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || ''));
        const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.history) ? parsed.history : []);
        const valid = rows.filter(r => r && r.id && r.config);
        if (!valid.length) { toast('文件中没有可用的战报数据', 'bad'); return; }
        const existing = loadHistory();
        const ids = new Set(existing.map(r => r.id));
        const merged = existing.concat(valid.filter(r => !ids.has(r.id))).sort((a, b) => b.time - a.time);
        persistHistory(merged);
        renderHistory();
        toast(`已导入 ${valid.length} 条历史战报`);
      } catch (err) {
        toast('导入失败：文件不是有效的战报数据库', 'bad');
      }
    };
    reader.readAsText(file);
  }

  /* ------------------------------------------------------------------ *
   * 战法冲突提醒
   * ------------------------------------------------------------------ */
  const CONFLICT_TEXT = /无法叠加|后手无效|已存在同类|已存在更强|被更强效果覆盖|已存在同等/;
  function collectActualConflicts(res) {
    const out = [];
    const seen = new Set();
    for (const block of (res && res.log) || []) {
      for (const e of block.entries || []) {
        const text = String(e.text || '');
        if (!CONFLICT_TEXT.test(text)) continue;
        if (seen.has(text)) continue;
        seen.add(text);
        out.push({ level: 'high', text });
      }
    }
    return out;
  }
  function tacticNamesForSide(side) {
    const config = lastConfig && lastConfig[side === 'A' ? 'attacker' : 'defender'];
    if (!config) return [];
    const list = [];
    for (const hc of config.heroes || []) {
      const hero = heroById.get(Number(hc.heroId));
      if (!hero) continue;
      const ids = [hero.tacticId].concat(hc.tacticIds || []);
      for (const id of ids) {
        const t = tacticById.get(Number(id));
        if (t) list.push({ hero: hero.name, tactic: t });
      }
    }
    return list;
  }
  function staticConflictRisks() {
    const risks = [];
    for (const side of ['A', 'B']) {
      const entries = tacticNamesForSide(side);
      const groups = new Map();
      const add = (key, label, entry) => {
        const item = groups.get(key) || { label, names: new Set() };
        item.names.add(entry.tactic.name);
        groups.set(key, item);
      };
      for (const entry of entries) {
        for (const phase of entry.tactic.phases || []) {
          for (const eff of phase.effects || []) {
            const sideKey = eff.target && eff.target.side;
            if (eff.t === 'mod' && phase.on === 'prep') {
              add(['cmdmod', eff.side, eff.value >= 0 ? 'up' : 'down', eff.dtype || 'all'].join(':'),
                eff.side === 'dealt' ? '同类指挥增伤' : '同类指挥减伤', entry);
            } else if (eff.t === 'heal' && (eff.mode === 'rest') && phase.on === 'prep') {
              add('cmdheal:rest', '同类指挥休整', entry);
            } else if (eff.t === 'state' && sideKey === 'ally') {
              add('state:' + eff.state, '同类状态（' + (STATE_NAMES[eff.state] || eff.state) + '）', entry);
            } else if (eff.t === 'control' && sideKey === 'enemy') {
              add('control:' + eff.control, '同类控制（' + (CONTROL_NAMES[eff.control] || eff.control) + '）', entry);
            } else if (eff.t === 'dot' && sideKey === 'enemy') {
              add('dot:' + eff.dot, '同类持续伤害（' + (DOT_NAMES[eff.dot] || eff.dot) + '）', entry);
            }
          }
        }
      }
      for (const item of groups.values()) {
        if (item.names.size < 2) continue;
        const names = [...item.names];
        risks.push({
          level: item.label.includes('指挥') ? 'high' : 'mid',
          text: `${side === 'A' ? '攻方' : '守方'} ${names.join(' / ')}：${item.label}只保留一个，后施放或数值较低者可能无效。`
        });
      }
    }
    const seen = new Set();
    return risks.filter(r => { if (seen.has(r.text)) return false; seen.add(r.text); return true; });
  }
  function renderConflicts(res) {
    const card = $('#conflictCard');
    if (!card) return;
    if (!res) { card.hidden = true; return; }
    const actual = collectActualConflicts(res);
    const risks = staticConflictRisks();
    if (!actual.length && !risks.length) { card.hidden = true; return; }
    card.hidden = false;
    card.className = 'conflict-card' + (actual.length ? ' has-actual' : '');
    card.innerHTML = `<div class="conflict-head">
        <h4>战法冲突提醒</h4>
        <span class="conflict-count">实战触发 ${actual.length} 处 · 潜在 ${risks.length} 处</span>
      </div>
      <div class="conflict-list">
        ${actual.map(r => `<div class="conflict-item ${r.level}"><i>已触发</i><span>${esc(r.text)}</span></div>`).join('')}
        ${risks.map(r => `<div class="conflict-item ${r.level}"><i>潜在</i><span>${esc(r.text)}</span></div>`).join('')}
      </div>`;
  }

  /* ------------------------------------------------------------------ *
   * 自定义武将 / 战法
   * ------------------------------------------------------------------ */
  const EFFECT_TYPES = [
    ['damage', '伤害'], ['dot', '持续伤害'], ['heal', '恢复'], ['stat', '属性'],
    ['control', '控制'], ['state', '状态'], ['mod', '增减伤'], ['activation', '发动率'],
    ['noNormal', '禁普攻'], ['purge', '净化'], ['steal', '属性窃取']
  ];
  const PICK_OPTIONS = [['', '默认'], ['front', '前锋优先'], ['rear', '大营优先'], ['mostTroops', '兵力最多'], ['leastTroops', '兵力最少'], ['fastest', '速度最快'], ['highestAttack', '攻击最高'], ['highestRuse', '谋略最高'], ['lowestDef', '防御最低'], ['mostWounded', '伤兵最多']];
  const MOD_DTYPES = [['all', '全部伤害'], ['phys', '攻击伤害'], ['strat', '策略伤害'], ['normal', '普通攻击'], ['active', '主动战法'], ['chase', '追击战法'], ['dot', '持续伤害']];

  function blankEffect(t) {
    return {
      t: t || 'damage', side: 'enemy', mode: 'single', count: 2, pick: '',
      dmg: 'phys', rate: 120, growth: 0, hits: 1, ignoreDefPct: 0, ignoreResPct: 0,
      ignoreRestraint: false, ignoreEvade: false, critRate: '',
      dot: 'panic', healMode: 'instant', stat: 'attack', statMode: 'flat', value: 20,
      duration: 2, control: 'chaos', state: 'insight', stacks: 1,
      modSide: 'dealt', modDtype: 'all', modValue: 20, activation: 15, chance: ''
    };
  }
  function effectFromTactic(tactic) {
    const phase = (tactic.phases || []).find(p => p.effects && p.effects.length) || (tactic.phases || [])[0];
    const eff = phase && phase.effects && phase.effects[0];
    if (!eff) return blankEffect();
    const base = blankEffect(eff.t);
    base.side = (eff.target && eff.target.side) || 'enemy';
    base.mode = (eff.target && eff.target.mode) || 'single';
    base.count = (eff.target && eff.target.count) || 2;
    base.pick = (eff.target && eff.target.pick) || '';
    if (eff.t === 'damage') {
      base.dmg = eff.dmg || 'phys';
      base.rate = Math.round((Number(eff.rate) || 0) * 1000) / 10;
      base.growth = Number(eff.growth) || 0;
      base.hits = eff.hits || 1;
      base.ignoreDefPct = Math.round((Number(eff.ignoreDefPct) || 0) * 1000) / 10;
      base.ignoreResPct = Math.round((Number(eff.ignoreResPct) || 0) * 1000) / 10;
      base.ignoreRestraint = !!eff.ignoreRestraint;
      base.ignoreEvade = !!eff.ignoreEvade;
      base.critRate = eff.critRate != null ? Math.round(Number(eff.critRate) * 1000) / 10 : '';
    } else if (eff.t === 'dot') {
      base.dot = eff.dot || 'panic';
      base.rate = Math.round((Number(eff.rate) || 0) * 1000) / 10;
      base.growth = Number(eff.growth) || 0;
      base.duration = eff.duration == null ? 2 : eff.duration;
    } else if (eff.t === 'heal') {
      base.healMode = eff.mode || 'instant';
      base.rate = Math.round((Number(eff.rate) || 0) * 1000) / 10;
      base.duration = eff.duration == null ? 2 : eff.duration;
    } else if (eff.t === 'stat') {
      base.stat = eff.stat || 'attack';
      base.statMode = eff.mode || 'flat';
      base.value = base.statMode === 'pct' ? Math.round((Number(eff.value) || 0) * 1000) / 10 : Number(eff.value) || 0;
      base.duration = eff.duration == null ? 2 : eff.duration;
    } else if (eff.t === 'control') {
      base.control = eff.control || 'chaos';
      base.duration = eff.duration == null ? 2 : eff.duration;
    } else if (eff.t === 'state') {
      base.state = eff.state || 'insight';
      base.duration = eff.duration == null ? 2 : eff.duration;
      base.stacks = eff.stacks || 1;
    } else if (eff.t === 'mod') {
      base.modSide = eff.side || 'dealt';
      base.modDtype = eff.dtype || 'all';
      base.modValue = Math.round((Number(eff.value) || 0) * 1000) / 10;
      base.duration = eff.duration == null ? 2 : eff.duration;
    } else if (eff.t === 'activation') {
      base.activation = Math.round((Number(eff.value) || 0) * 1000) / 10;
      base.duration = eff.duration == null ? 2 : eff.duration;
    } else if (eff.t === 'noNormal') {
      base.duration = eff.duration == null ? 1 : eff.duration;
    } else if (eff.t === 'steal') {
      base.value = eff.mode === 'pct' ? Math.round((Number(eff.value) || 0) * 1000) / 10 : Number(eff.value) || 0;
      base.statMode = eff.mode || 'flat';
      base.duration = eff.duration == null ? 2 : eff.duration;
    }
    base.chance = eff.chance != null ? Math.round(Number(eff.chance) * 1000) / 10 : '';
    return base;
  }
  function tacticToDraft(tactic) {
    const phase = (tactic.phases || [])[0] || {};
    const effects = ((tactic.phases || []).find(p => p.effects && p.effects.length) || {}).effects || [];
    return {
      name: tactic.name, kind: tactic.kind, quality: tactic.quality,
      chance: tactic.probability ? Math.round(tactic.probability.max * 1000) / 10 : '',
      distance: tactic.distance, prepare: tactic.prepare || 0,
      soldierType: tactic.soldierType || '', trigger: phase.on || 'activate',
      desc: tactic.rawDesc || '',
      effects: effects.length ? effects.map(e => effectFromTactic({ phases: [{ effects: [e] }] })) : [blankEffect()]
    };
  }
  function sealOptions(list, cur) {
    return list.map(([v, label]) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(label)}</option>`).join('');
  }
  function targetOptions(cur) {
    return sealOptions([['enemy', '敌军'], ['ally', '我军'], ['self', '自身']], cur);
  }
  function modeOptions(cur) {
    return sealOptions([['single', '单体'], ['group', '群体'], ['all', '全体']], cur);
  }
  function effectSpecificHtml(e) {
    const num = (key, label, step) => `<label>${label}<input type="number" step="${step || 1}" data-ef="${key}" value="${esc(e[key] == null ? '' : e[key])}"></label>`;
    const sel = (key, label, list) => `<label>${label}<select data-ef="${key}">${sealOptions(list, e[key])}</select></label>`;
    switch (e.t) {
      case 'damage':
        return sel('dmg', '伤害类型', [['phys', '攻击伤害'], ['strat', '策略伤害']])
          + num('rate', '伤害率 %', 0.1) + num('growth', '成长率', 0.001) + num('hits', '段数')
          + num('critRate', '暴击率 %（留空沿用武将默认）', 0.1)
          + num('ignoreDefPct', '无视防御 %', 0.1) + num('ignoreResPct', '无视谋略 %', 0.1)
          + `<label><span>无视兵种相克</span><input type="checkbox" data-ef="ignoreRestraint" ${e.ignoreRestraint ? 'checked' : ''}></label>`
          + `<label><span>无视规避</span><input type="checkbox" data-ef="ignoreEvade" ${e.ignoreEvade ? 'checked' : ''}></label>`;
      case 'dot':
        return sel('dot', '持续类型', [['panic', '恐慌'], ['burn', '燃烧'], ['poison', '妖术'], ['shake', '动摇']])
          + num('rate', '每回合伤害率 %', 0.1) + num('growth', '成长率', 0.001) + num('duration', '持续回合');
      case 'heal':
        return sel('healMode', '恢复方式', [['instant', '立即恢复'], ['rest', '休整'], ['hot', '持续急救']])
          + num('rate', '恢复率 %', 0.1) + num('duration', '持续回合');
      case 'stat':
        return sel('stat', '属性', [['attack', '攻击'], ['def', '防御'], ['ruse', '谋略'], ['speed', '速度']])
          + sel('statMode', '方式', [['flat', '固定值'], ['pct', '百分比']])
          + num('value', '数值', 0.1) + num('duration', '持续回合');
      case 'control':
        return sel('control', '控制类型', [['chaos', '混乱'], ['fear', '怯战'], ['hesitate', '犹豫'], ['berserk', '暴走'], ['taunt', '挑衅'], ['noheal', '围困'], ['silence', '沉默']])
          + num('duration', '持续回合');
      case 'state':
        return sel('state', '状态', Object.keys(STATE_NAMES).map(k => [k, STATE_NAMES[k]]))
          + num('duration', '持续回合') + num('stacks', '层数');
      case 'mod':
        return sel('modSide', '方向', [['dealt', '造成伤害'], ['taken', '受到伤害']])
          + sel('modDtype', '伤害类型', MOD_DTYPES)
          + num('modValue', '数值 %（正增负减）', 0.1) + num('duration', '持续回合');
      case 'activation':
        return num('activation', '发动率提升 %', 0.1) + num('duration', '持续回合');
      case 'noNormal':
        return num('duration', '持续回合');
      case 'steal':
        return sel('stat', '属性', [['attack', '攻击'], ['def', '防御'], ['ruse', '谋略'], ['speed', '速度']])
          + sel('statMode', '方式', [['flat', '固定值'], ['pct', '百分比']])
          + num('value', '数值', 0.1) + num('duration', '持续回合');
      default:
        return '<div class="custom-hint">该效果无需额外参数。</div>';
    }
  }
  function effectRowHtml(e, i, arr) {
    const last = (arr ? arr.length : 0) - 1;
    return `<div class="effect-row" data-ei="${i}">
      <div class="effect-row-head">
        <span class="er-index">效果 ${i + 1}</span>
        <label>类型 <select data-ef="t">${sealOptions(EFFECT_TYPES, e.t)}</select></label>
        <span class="spacer"></span>
        <button type="button" class="btn tiny ghost" data-er-up="${i}" ${i === 0 ? 'disabled' : ''} title="上移（先结算）">↑</button>
        <button type="button" class="btn tiny ghost" data-er-down="${i}" ${i === last ? 'disabled' : ''} title="下移（后结算）">↓</button>
        <button type="button" class="btn tiny ghost" data-er-del="${i}">删除</button>
      </div>
      <div class="effect-grid">
        <label>作用目标<select data-ef="side">${targetOptions(e.side)}</select></label>
        <label>范围<select data-ef="mode">${modeOptions(e.mode)}</select></label>
        ${e.mode === 'group' ? `<label>目标数量<input type="number" min="1" max="5" data-ef="count" value="${esc(e.count)}"></label>` : ''}
        <label>优先目标<select data-ef="pick">${sealOptions(PICK_OPTIONS, e.pick)}</select></label>
        <label>效果几率 %<input type="number" step="0.1" data-ef="chance" value="${esc(e.chance)}" placeholder="可选"></label>
        ${effectSpecificHtml(e)}
      </div>
    </div>`;
  }
  function currentCustomDraft() {
    if (!customDraft) customDraft = { name: '', kind: 'active', quality: 'A', chance: 35, distance: 3, prepare: 0, soldierType: '', trigger: 'activate', desc: '', effects: [blankEffect()] };
    return customDraft;
  }
  function renderCustomHeroes() {
    const editing = customEditing.hero != null ? heroById.get(customEditing.hero) : null;
    const src = editing || {
      name: '', country: '群', sex: '男', quality: '4-SR', cost: 3, system: '步', distance: 3,
      attack: 80, def: 80, ruse: 80, speed: 80, siege: 20,
      attGrow: 1, defGrow: 1, ruseGrow: 1, speedGrow: 1, siegeGrow: 1, tacticId: null
    };
    const customs = DATA.tactics.filter(t => t.isCustom);
    const customHeroes = DATA.heroes.filter(h => h.isCustom);
    $('#customBody').innerHTML = `<div class="custom-grid">
      <div class="custom-card">
        <h4>${editing ? '编辑' : '新建'}自定义武将 <span class="code">HERO</span></h4>
        <div class="custom-form">
          <label>名称<input id="chName" maxlength="12" value="${esc(src.name)}" placeholder="例如 自定义主将"></label>
          <label>阵营<select id="chCountry">${sealOptions(COUNTRY_ORDER.map(c => [c, c]), src.country)}</select></label>
          <label>性别<select id="chSex">${sealOptions([['男', '男'], ['女', '女']], src.sex)}</select></label>
          <label>星级<select id="chQuality">${sealOptions([['4-SR', '五星'], ['3-R', '四星'], ['2-UC', '三星']], src.quality)}</select></label>
          <label>统率<input id="chCost" type="number" step="0.5" min="0.5" max="10" value="${esc(src.cost)}"></label>
          <label>兵系<select id="chSystem">${sealOptions(SYSTEM_ORDER.map(s => [s, systemName(s)]), src.system)}</select></label>
          <label>攻击距离<input id="chDistance" type="number" min="1" max="6" value="${esc(src.distance)}"></label>
          <label>自带战法<select id="chTactic"><option value="">无</option>${customs.map(t => `<option value="${t.id}" ${t.id === src.tacticId ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>
          ${['attack', 'def', 'ruse', 'speed', 'siege'].map(k => {
            const growKey = { attack: 'attGrow', def: 'defGrow', ruse: 'ruseGrow', speed: 'speedGrow', siege: 'siegeGrow' }[k];
            return `<label>${STAT_NAMES[k]}基础<input id="ch_${k}" type="number" min="1" max="999" value="${esc(src[k])}"></label>
              <label>${STAT_NAMES[k]}成长<input id="ch_${growKey}" type="number" step="0.01" min="0" max="6" value="${esc(src[growKey])}"></label>`;
          }).join('')}
          <div class="custom-actions">
            <button type="button" class="btn primary" id="customHeroSave">${editing ? '保存修改' : '创建武将'}</button>
            <button type="button" class="btn ghost" id="customHeroReset">${editing ? '取消编辑' : '重置'}</button>
            <span class="custom-hint">自定义武将只新增，不改动任何现有武将。</span>
          </div>
        </div>
      </div>
      <div class="custom-card">
        <h4>已创建武将 <span class="code">${customHeroes.length}</span></h4>
        <div class="custom-list">${customHeroes.length ? customHeroes.map(h => `<div class="custom-list-row">
          <span class="cl-name">${esc(h.name)}</span>
          <span class="cl-meta">${esc(h.country)} · ${esc(systemName(h.system))} · ${heroQualityStars(h.quality)} · 自带 ${esc(h.tacticName || '无')}</span>
          <span class="cl-ops">
            <button type="button" class="btn tiny ghost" data-custom-edit-hero="${h.id}">编辑</button>
            <button type="button" class="btn tiny ghost" data-custom-del-hero="${h.id}">删除</button>
          </span>
        </div>`).join('') : '<div class="custom-empty">还没有自定义武将</div>'}</div>
      </div>
    </div>`;
  }
  function renderCustomTactics() {
    const draft = currentCustomDraft();
    const editing = customEditing.tactic != null ? tacticById.get(customEditing.tactic) : null;
    const customs = DATA.tactics.filter(t => t.isCustom);
    const triggerList = draft.kind === 'command'
      ? [['prep', '准备回合'], ['roundStart', '回合开始'], ['actionStart', '行动开始'], ['roundEnd', '回合结束']]
      : draft.kind === 'passive'
        ? [['prep', '准备回合'], ['actionStart', '行动开始'], ['roundStart', '回合开始'], ['afterNormal', '普通攻击后'], ['beforeDamaged', '受到伤害前'], ['damaged', '受到伤害后'], ['dealtDamage', '造成伤害后'], ['enemyDamaged', '敌军受伤后'], ['roundEnd', '回合结束']]
        : [['activate', '发动时']];
    $('#customBody').innerHTML = `<div class="custom-grid">
      <div class="custom-card">
        <h4>${editing ? '编辑' : '新建'}自定义战法 <span class="code">TACTIC</span></h4>
        <div class="custom-form">
          <label>名称<input id="ctName" maxlength="20" value="${esc(draft.name)}" placeholder="例如 自定义火攻"></label>
          <label>类型<select id="ctKind">${sealOptions([['active', '主动'], ['command', '指挥'], ['passive', '被动'], ['chase', '追击']], draft.kind)}</select></label>
          <label>品质<select id="ctQuality">${sealOptions([['S', 'S'], ['A', 'A'], ['B', 'B'], ['C', 'C'], ['D', 'D']], draft.quality)}</select></label>
          <label>${draft.kind === 'passive' ? '触发几率 %' : '发动率 %'}<input id="ctChance" type="number" step="0.1" min="0" max="100" value="${esc(draft.chance)}" ${draft.kind === 'command' ? 'disabled' : ''}></label>
          <label>作用距离<input id="ctDistance" type="number" min="1" max="5" value="${esc(draft.distance)}"></label>
          <label>准备回合<input id="ctPrepare" type="number" min="0" max="2" value="${esc(draft.prepare)}"></label>
          <label>触发时机<select id="ctTrigger">${sealOptions(triggerList, draft.trigger)}</select></label>
          <label class="full">适用兵种（不选=全部）<span class="custom-hint">${SYSTEM_ORDER.map(sys => `<label style="display:inline-flex;flex-direction:row;gap:4px;margin-right:10px"><input type="checkbox" data-ct-sys="${sys}" ${draft.soldierType.includes(sys) ? 'checked' : ''}> ${systemName(sys)}</label>`).join('')}</span></label>
          <label class="full">战法描述<textarea id="ctDesc" placeholder="给玩家看的说明，留空则自动生成">${esc(draft.desc)}</textarea></label>
          <div class="full">
            <div class="custom-hint" style="margin-bottom:6px">效果按从上到下的顺序结算，可用 ↑ / ↓ 调整。</div>
            <div class="effect-editor" id="ctEffects">${draft.effects.map(effectRowHtml).join('')}</div>
            <div class="custom-actions">
              <button type="button" class="btn ghost" id="ctAddEffect">添加效果</button>
              <button type="button" class="btn primary" id="customTacticSave">${editing ? '保存修改' : '创建战法'}</button>
              <button type="button" class="btn ghost" id="customTacticReset">${editing ? '取消编辑' : '重置'}</button>
            </div>
          </div>
        </div>
      </div>
      <div class="custom-card">
        <h4>已创建战法 <span class="code">${customs.length}</span></h4>
        <div class="custom-list">${customs.length ? customs.map(t => `<div class="custom-list-row">
          <span class="cl-name">${esc(t.name)}</span>
          <span class="cl-meta">${esc(KIND_NAMES[t.kind] || t.kind)} · ${esc(t.quality)} · ${esc(t.soldierType || '全兵种')} · ${(t.phases || []).reduce((n, p) => n + (p.effects || []).length, 0)} 个效果</span>
          <span class="cl-ops">
            <button type="button" class="btn tiny ghost" data-custom-edit-tactic="${t.id}">编辑</button>
            <button type="button" class="btn tiny ghost" data-custom-del-tactic="${t.id}">删除</button>
          </span>
        </div>`).join('') : '<div class="custom-empty">还没有自定义战法</div>'}</div>
      </div>
    </div>`;
  }
  function renderCustom() {
    if (customTab === 'tactics') renderCustomTactics();
    else renderCustomHeroes();
  }
  function syncTacticDraft() {
    const draft = currentCustomDraft();
    const $v = id => { const el = $('#' + id); return el ? el.value : ''; };
    draft.name = $v('ctName');
    draft.kind = $v('ctKind') || draft.kind;
    draft.quality = $v('ctQuality') || draft.quality;
    draft.chance = $v('ctChance');
    draft.distance = Number($v('ctDistance')) || 3;
    draft.prepare = Number($v('ctPrepare')) || 0;
    draft.trigger = $v('ctTrigger') || 'activate';
    draft.soldierType = $$('[data-ct-sys]').filter(cb => cb.checked).map(cb => cb.dataset.ctSys).join('');
    draft.desc = $v('ctDesc');
    $$('#ctEffects .effect-row').forEach(row => {
      const i = Number(row.dataset.ei);
      const e = draft.effects[i];
      if (!e) return;
      row.querySelectorAll('[data-ef]').forEach(inp => {
        const k = inp.dataset.ef;
        if (inp.type === 'checkbox') e[k] = inp.checked;
        else if (inp.type === 'number') e[k] = inp.value === '' ? '' : Number(inp.value);
        else e[k] = inp.value;
      });
    });
  }
  function buildEffectTarget(e) {
    const t = { side: e.side || 'enemy', mode: e.mode || 'single' };
    if (t.mode === 'group') t.count = Math.max(1, Math.min(5, Number(e.count) || 2));
    if (e.pick) t.pick = e.pick;
    return t;
  }
  function serializeEffect(e) {
    const target = buildEffectTarget(e);
    const out = { t: e.t, target };
    if (e.chance !== '' && e.chance != null && Number.isFinite(Number(e.chance))) {
      out.chance = Math.max(0, Math.min(1, Number(e.chance) / 100));
    }
    const num = v => Number(v) || 0;
    const pctVal = v => Math.max(0, num(v) / 100);
    switch (e.t) {
      case 'damage':
        out.dmg = e.dmg === 'strat' ? 'strat' : 'phys';
        out.rate = pctVal(e.rate);
        out.growth = num(e.growth);
        out.hits = Math.max(1, Math.min(8, Math.round(num(e.hits) || 1)));
        out.ignoreDefPct = pctVal(e.ignoreDefPct);
        out.ignoreResPct = pctVal(e.ignoreResPct);
        if (e.ignoreRestraint) out.ignoreRestraint = true;
        if (e.ignoreEvade) out.ignoreEvade = true;
        if (e.critRate !== '' && e.critRate != null && Number.isFinite(Number(e.critRate))) {
          out.critRate = Math.max(0, Math.min(1, Number(e.critRate) / 100));
        }
        out.scale = out.dmg === 'phys' ? 'attack' : 'ruse';
        break;
      case 'dot':
        out.dot = e.dot || 'panic';
        out.rate = pctVal(e.rate);
        out.growth = num(e.growth);
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        out.scale = 'ruse';
        break;
      case 'heal':
        out.mode = e.healMode || 'instant';
        out.rate = pctVal(e.rate);
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        out.scale = 'ruse';
        break;
      case 'stat':
        out.stat = e.stat || 'attack';
        out.mode = e.statMode === 'pct' ? 'pct' : 'flat';
        out.value = out.mode === 'pct' ? num(e.value) / 100 : num(e.value);
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        break;
      case 'control':
        out.control = e.control || 'chaos';
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        break;
      case 'state':
        out.state = e.state || 'insight';
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        out.stacks = Math.max(1, Math.round(num(e.stacks) || 1));
        break;
      case 'mod':
        out.side = e.modSide === 'taken' ? 'taken' : 'dealt';
        out.dtype = e.modDtype || 'all';
        out.value = num(e.modValue) / 100;
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        break;
      case 'activation':
        out.value = num(e.activation) / 100;
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        out.scope = 'all';
        break;
      case 'noNormal':
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        break;
      case 'steal':
        out.stats = [e.stat || 'attack'];
        out.mode = e.statMode === 'pct' ? 'pct' : 'flat';
        out.value = out.mode === 'pct' ? num(e.value) / 100 : num(e.value);
        out.duration = Math.max(1, Math.min(8, Math.round(num(e.duration) || 1)));
        break;
      default:
        break;
    }
    return out;
  }
  function buildCustomTacticRecord(name, id) {
    const d = customDraft;
    const kind = d.kind;
    const chance = Math.max(0, Math.min(1, (Number(d.chance) || 0) / 100));
    const effects = (d.effects || []).map(serializeEffect);
    const phase = {
      on: kind === 'active' || kind === 'chase' ? 'activate' : (d.trigger || 'prep'),
      target: effects[0] ? effects[0].target : { side: 'enemy', mode: 'all' },
      effects,
      duration: 1,
      raw: '自定义战法'
    };
    if (kind === 'passive' && chance > 0) phase.chance = chance;
    if ((kind === 'active' || kind === 'chase') && d.prepare > 0) phase.prepare = Number(d.prepare);
    const summary = effects.map(describeCustomEffect).join('；');
    return sanitizeCustomTactic({
      name, kind, quality: d.quality, probability: kind === 'active' || kind === 'chase' ? chance : null,
      targetType: '自定义目标', distance: d.distance, soldierType: d.soldierType,
      effectTags: '自定义效果', rawDesc: d.desc || summary || '玩家自定义战法',
      prepare: d.prepare, phases: [phase]
    }, id);
  }
  function describeCustomEffect(e) {
    const side = { enemy: '敌军', ally: '我军', self: '自身' }[e.side] || '目标';
    const mode = e.mode === 'all' ? '全体' : e.mode === 'group' ? '群体' : '单体';
    const who = side + mode;
    const num = v => Number(v) || 0;
    switch (e.t) {
      case 'damage': return `对${who}造成${num(e.rate)}%${e.dmg === 'strat' ? '策略' : '攻击'}伤害${num(e.critRate) > 0 ? `（暴击率 ${num(e.critRate)}%）` : ''}`;
      case 'dot': return `使${who}陷入${DOT_NAMES[e.dot] || '持续伤害'}（${num(e.rate)}%，${num(e.duration)}回合）`;
      case 'heal': return `为${who}恢复${num(e.rate)}%兵力`;
      case 'stat': return `使${who}${STAT_NAMES[e.stat] || '属性'}${e.statMode === 'pct' ? '百分比' : '固定'}变化${num(e.value)}`;
      case 'control': return `使${who}陷入${CONTROL_NAMES[e.control] || '控制'}`;
      case 'state': return `使${who}获得${STATE_NAMES[e.state] || '状态'}`;
      case 'mod': return `使${who}${e.modSide === 'taken' ? '受到伤害降低' : '造成伤害提高'}${num(e.modValue)}%`;
      case 'activation': return `使${who}战法发动率提高${num(e.activation)}%`;
      case 'noNormal': return `使${who}无法普通攻击`;
      case 'purge': return `净化${who}`;
      case 'steal': return `窃取${who}${STAT_NAMES[e.stat] || '属性'}${num(e.value)}`;
      default: return '';
    }
  }
  function saveCustomHero() {
    const raw = {
      name: ($('#chName') || {}).value || '', country: ($('#chCountry') || {}).value,
      sex: ($('#chSex') || {}).value, quality: ($('#chQuality') || {}).value,
      cost: ($('#chCost') || {}).value, system: ($('#chSystem') || {}).value,
      distance: ($('#chDistance') || {}).value, tacticId: ($('#chTactic') || {}).value,
      attack: ($('#ch_attack') || {}).value, def: ($('#ch_def') || {}).value,
      ruse: ($('#ch_ruse') || {}).value, speed: ($('#ch_speed') || {}).value,
      siege: ($('#ch_siege') || {}).value,
      attGrow: ($('#ch_attGrow') || {}).value, defGrow: ($('#ch_defGrow') || {}).value,
      ruseGrow: ($('#ch_ruseGrow') || {}).value, speedGrow: ($('#ch_speedGrow') || {}).value,
      siegeGrow: ($('#ch_siegeGrow') || {}).value
    };
    raw.name = String(raw.name || '').trim();
    if (!raw.name) { toast('请填写武将名称', 'bad'); return; }
    if (DATA.heroes.some(h => h.name === raw.name && h.id !== customEditing.hero)) {
      toast('已存在同名武将，请换一个名称', 'bad'); return;
    }
    const editId = customEditing.hero;
    const id = editId != null ? editId : nextCustomId(DATA.heroes, -1000);
    const hero = sanitizeCustomHero(raw, id);
    const idx = DATA.heroes.findIndex(h => h.id === id);
    if (idx >= 0) DATA.heroes[idx] = hero; else DATA.heroes.push(hero);
    heroById.set(id, hero);
    heroByUniqueName.set(hero.uniqueName, hero);
    saveCustomData();
    customEditing.hero = null;
    renderCustom();
    toast(`自定义武将『${hero.name}』已保存`, 'good');
  }
  function saveCustomTactic() {
    syncTacticDraft();
    const d = customDraft;
    const name = String(d.name || '').trim();
    if (!name) { toast('请填写战法名称', 'bad'); return; }
    if (DATA.tactics.some(t => t.name === name && t.id !== customEditing.tactic)) {
      toast('已存在同名战法，请换一个名称', 'bad'); return;
    }
    if (!d.effects || !d.effects.length) { toast('请至少添加一个效果', 'bad'); return; }
    const editId = customEditing.tactic;
    const id = editId != null ? editId : nextCustomId(DATA.tactics, -2000);
    const tactic = buildCustomTacticRecord(name, id);
    const idx = DATA.tactics.findIndex(t => t.id === id);
    if (idx >= 0) DATA.tactics[idx] = tactic; else DATA.tactics.push(tactic);
    tacticById.set(id, tactic);
    for (const h of DATA.heroes) if (h.isCustom && h.tacticId === id) {
      h.tacticName = tactic.name; h.tacticDesc = tactic.rawDesc;
    }
    saveCustomData();
    customEditing.tactic = null;
    customDraft = null;
    renderCustom();
    toast(`自定义战法『${tactic.name}』已保存`, 'good');
  }
  function deleteCustomHero(id) {
    const hero = heroById.get(id);
    if (!hero) return;
    if (!confirm(`确定删除自定义武将『${hero.name}』吗？使用该武将的阵容会被移出。`)) return;
    for (const side of ['A', 'B']) {
      state.teams[side].heroes = state.teams[side].heroes.map(u => u && u.heroId === id ? null : u);
    }
    saveState();
    const idx = DATA.heroes.findIndex(h => h.id === id);
    if (idx >= 0) DATA.heroes.splice(idx, 1);
    heroById.delete(id);
    for (const [key, value] of heroByUniqueName) if (value.id === id) heroByUniqueName.delete(key);
    if (customEditing.hero === id) customEditing.hero = null;
    saveCustomData();
    renderCustom();
    toast('已删除自定义武将');
  }
  function deleteCustomTactic(id) {
    const tactic = tacticById.get(id);
    if (!tactic) return;
    if (!confirm(`确定删除自定义战法『${tactic.name}』吗？`)) return;
    for (const side of ['A', 'B']) {
      for (const u of state.teams[side].heroes) {
        if (u && Array.isArray(u.tacticIds)) u.tacticIds = u.tacticIds.map(tid => tid === id ? null : tid);
      }
    }
    saveState();
    for (const h of DATA.heroes) if (h.isCustom && h.tacticId === id) {
      h.tacticId = null; h.tacticName = '无'; h.tacticDesc = '';
    }
    const idx = DATA.tactics.findIndex(t => t.id === id);
    if (idx >= 0) DATA.tactics.splice(idx, 1);
    tacticById.delete(id);
    if (customEditing.tactic === id) { customEditing.tactic = null; customDraft = null; }
    saveCustomData();
    renderCustom();
    toast('已删除自定义战法');
  }
  function exportCustomFile() {
    const payload = {
      version: 1, kind: 'stzb-custom-data', exportedAt: new Date().toISOString(),
      heroes: DATA.heroes.filter(h => h.isCustom),
      tactics: DATA.tactics.filter(t => t.isCustom)
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'stzb-custom-data.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast('自定义数据已导出');
  }
  function importCustomFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || ''));
        const heroes = Array.isArray(parsed) ? [] : (Array.isArray(parsed.heroes) ? parsed.heroes : []);
        const tactics = Array.isArray(parsed) ? [] : (Array.isArray(parsed.tactics) ? parsed.tactics : []);
        if (!heroes.length && !tactics.length) { toast('文件中没有自定义数据', 'bad'); return; }
        const coreTactics = new Set(DATA.tactics.filter(t => !t.isCustom).map(t => t.name));
        const seenT = new Set(DATA.tactics.map(t => t.id));
        for (const t of tactics) {
          if (!t || !t.name || coreTactics.has(t.name) || DATA.tactics.some(x => x.name === t.name)) continue;
          let id = Number(t.id);
          if (!(id < 0) || seenT.has(id)) id = nextCustomId(DATA.tactics, -2000);
          const clean = sanitizeCustomTactic(t, id);
          DATA.tactics.push(clean); tacticById.set(id, clean); seenT.add(id);
        }
        const coreHeroes = new Set(DATA.heroes.filter(h => !h.isCustom).map(h => h.name));
        const seenH = new Set(DATA.heroes.map(h => h.id));
        for (const h of heroes) {
          if (!h || !h.name || coreHeroes.has(h.name) || DATA.heroes.some(x => x.name === h.name)) continue;
          let id = Number(h.id);
          if (!(id < 0) || seenH.has(id)) id = nextCustomId(DATA.heroes, -1000);
          const clean = sanitizeCustomHero(h, id);
          if (!tacticById.has(clean.tacticId)) { clean.tacticId = null; clean.tacticName = '无'; clean.tacticDesc = ''; }
          DATA.heroes.push(clean); heroById.set(id, clean); heroByUniqueName.set(clean.uniqueName, clean); seenH.add(id);
        }
        saveCustomData();
        renderCustom();
        toast('自定义数据已导入');
      } catch (err) {
        toast('导入失败：文件格式不正确', 'bad');
      }
    };
    reader.readAsText(file);
  }

  function setActiveDb(spec) {
    if (!spec || !spec.key) return;
    const nextKey = String(spec.key);
    if (nextKey === dbState.key && spec.label == null) return;
    saveState();
    if (nextKey !== dbState.key) dbFileHandle = null;
    dbState.key = nextKey;
    dbState.label = spec.label || (nextKey === 'personal' ? '个人数据库' : nextKey === 'shared' ? '同盟共享数据库' : nextKey);
    dbState.shared = spec.shared != null ? !!spec.shared : nextKey === 'shared';
    if (spec.canEditShared != null) dbState.canEditShared = !!spec.canEditShared;
    try { localStorage.setItem(DB_ACTIVE_KEY, JSON.stringify(dbState)); } catch (err) {}
    if (!loadState()) state = sampleState();
    renderSetup();
    if ($('#page-history') && $('#page-history').classList.contains('active')) renderHistory();
    toast(`已切换到「${dbState.label}」`, 'good');
  }

  function bindNewModules() {
    const histSearch = $('#historySearch');
    if (histSearch) histSearch.addEventListener('input', debounce(() => { historyFilters.q = histSearch.value; renderHistory(); }, 120));
    const histWinner = $('#historyWinner');
    if (histWinner) histWinner.addEventListener('change', () => { historyFilters.winner = histWinner.value; renderHistory(); });
    const histFrom = $('#historyFrom');
    if (histFrom) histFrom.addEventListener('change', () => { historyFilters.from = histFrom.value; renderHistory(); });
    const histTo = $('#historyTo');
    if (histTo) histTo.addEventListener('change', () => { historyFilters.to = histTo.value; renderHistory(); });
    const reset = $('#btnHistoryReset');
    if (reset) reset.addEventListener('click', () => {
      historyFilters = { q: '', winner: 'all', from: '', to: '' };
      if (histSearch) histSearch.value = '';
      if (histWinner) histWinner.value = 'all';
      if (histFrom) histFrom.value = '';
      if (histTo) histTo.value = '';
      renderHistory();
    });
    const exportBtn = $('#btnHistoryExport');
    if (exportBtn) exportBtn.addEventListener('click', exportHistoryFile);
    const importBtn = $('#btnHistoryImport');
    const importInput = $('#historyImportInput');
    if (importBtn && importInput) {
      importBtn.addEventListener('click', () => { if (dbState.shared && !dbState.canEditShared) { toast('当前账号对同盟共享库只读', 'bad'); return; } importInput.click(); });
      importInput.addEventListener('change', () => { importHistoryFile(importInput.files && importInput.files[0]); importInput.value = ''; });
    }
    const list = $('#historyList');
    if (list) list.addEventListener('click', ev => {
      const row = ev.target.closest('[data-hid]');
      if (!row) return;
      const id = row.dataset.hid;
      if (ev.target.closest('[data-hist-view]')) replayHistory(id);
      else if (ev.target.closest('[data-hist-anim]')) replayHistory(id, true);
      else if (ev.target.closest('[data-hist-lineup]')) importHistoryRecord(id);
      else if (ev.target.closest('[data-hist-del]')) deleteHistoryRecord(id);
    });
    const dbBar = $('#dbBar');
    if (dbBar) {
      dbBar.addEventListener('change', ev => {
        if (ev.target.id !== 'dbSelect') return;
        const key = ev.target.value;
        const label = ev.target.options[ev.target.selectedIndex].textContent;
        setActiveDb({ key, label, shared: key === 'shared', canEditShared: dbState.canEditShared });
      });
      dbBar.addEventListener('click', ev => {
        if (ev.target.closest('#dbOpenFile')) openDbFile();
        else if (ev.target.closest('#dbSaveFile')) saveDbFileAs();
      });
    }
    const tabs = document.querySelector('.custom-tabs');
    if (tabs) tabs.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-custom-tab]');
      if (!btn) return;
      customTab = btn.dataset.customTab;
      $$('[data-custom-tab]').forEach(b => b.classList.toggle('active', b === btn));
      renderCustom();
    });
    const body = $('#customBody');
    if (body) {
      body.addEventListener('click', ev => {
        const addEff = ev.target.closest('#ctAddEffect');
        if (addEff) {
          syncTacticDraft();
          customDraft.effects.push(blankEffect());
          renderCustomTactics();
          return;
        }
        const upEff = ev.target.closest('[data-er-up]');
        if (upEff) {
          syncTacticDraft();
          const i = Number(upEff.dataset.erUp);
          if (i > 0) {
            const moved = customDraft.effects.splice(i, 1)[0];
            customDraft.effects.splice(i - 1, 0, moved);
            renderCustomTactics();
          }
          return;
        }
        const downEff = ev.target.closest('[data-er-down]');
        if (downEff) {
          syncTacticDraft();
          const i = Number(downEff.dataset.erDown);
          if (i < customDraft.effects.length - 1) {
            const moved = customDraft.effects.splice(i, 1)[0];
            customDraft.effects.splice(i + 1, 0, moved);
            renderCustomTactics();
          }
          return;
        }
        const delEff = ev.target.closest('[data-er-del]');
        if (delEff) {
          syncTacticDraft();
          const i = Number(delEff.dataset.erDel);
          customDraft.effects.splice(i, 1);
          if (!customDraft.effects.length) customDraft.effects.push(blankEffect());
          renderCustomTactics();
          return;
        }
        if (ev.target.closest('#customHeroSave')) { saveCustomHero(); return; }
        if (ev.target.closest('#customHeroReset')) { customEditing.hero = null; renderCustomHeroes(); return; }
        if (ev.target.closest('#customTacticSave')) { saveCustomTactic(); return; }
        if (ev.target.closest('#customTacticReset')) { customEditing.tactic = null; customDraft = null; renderCustomTactics(); return; }
        const editHero = ev.target.closest('[data-custom-edit-hero]');
        if (editHero) { customEditing.hero = Number(editHero.dataset.customEditHero); renderCustomHeroes(); return; }
        const delHero = ev.target.closest('[data-custom-del-hero]');
        if (delHero) { deleteCustomHero(Number(delHero.dataset.customDelHero)); return; }
        const editTactic = ev.target.closest('[data-custom-edit-tactic]');
        if (editTactic) {
          const tactic = tacticById.get(Number(editTactic.dataset.customEditTactic));
          if (tactic) {
            customEditing.tactic = tactic.id;
            customDraft = tacticToDraft(tactic);
            renderCustomTactics();
          }
          return;
        }
        const delTactic = ev.target.closest('[data-custom-del-tactic]');
        if (delTactic) { deleteCustomTactic(Number(delTactic.dataset.customDelTactic)); return; }
      });
      body.addEventListener('change', ev => {
        if (ev.target.id === 'ctKind') {
          syncTacticDraft();
          customDraft.trigger = customDraft.kind === 'command' ? 'prep' : customDraft.kind === 'passive' ? 'actionStart' : 'activate';
          renderCustomTactics();
          return;
        }
        if (ev.target.matches('[data-ef="t"]') || ev.target.matches('[data-ef="mode"]')) {
          syncTacticDraft();
          renderCustomTactics();
        }
      });
    }
    const exp = $('#btnCustomExport');
    if (exp) exp.addEventListener('click', exportCustomFile);
    const imp = $('#btnCustomImport');
    const impInput = $('#customImportInput');
    if (imp && impInput) {
      imp.addEventListener('click', () => impInput.click());
      impInput.addEventListener('change', () => { importCustomFile(impInput.files && impInput.files[0]); impInput.value = ''; });
    }
  }

  /* ------------------------------------------------------------------ *
   * 初始化
   * ------------------------------------------------------------------ */
  function initCounts() {
    const counts = {
      heroes: DATA.heroes.length,
      tactics: DATA.tactics.length,
      treasures: DATA.treasures.length,
      entries: KMODE ? KMODE_ENTRY_NAMES.size : DATA.entries.length,
      estimates: (DATA.meta && DATA.meta.growthEstimates) || 0
    };
    $$('[data-count]').forEach(el => {
      el.textContent = counts[el.dataset.count] != null ? fmt(counts[el.dataset.count]) : '—';
    });
    const total = $('#codexTotal');
    if (total) total.textContent = KMODE
      ? `武将 ${DATA.heroes.length} · 战法 ${DATA.tactics.length} · 宝物 ${DATA.treasures.length} · 可选第四词条 ${KMODE_ENTRY_NAMES.size}`
      : `武将 ${DATA.heroes.length} · 战法 ${DATA.tactics.length} · 宝物 ${DATA.treasures.length} · 词条 ${DATA.entries.length}`;
  }

  /* ---------- 知识库模式 & 夜间主题 ---------- */
  function applyNightTheme(on) {
    document.documentElement.classList.toggle('night', !!on);
  }
  try {
    if (localStorage.getItem('nightMode') === '1') applyNightTheme(true);
  } catch (err) {}
  window.addEventListener('message', ev => {
    const msg = ev.data || {};
    if (msg.type === 'stzb-theme') applyNightTheme(msg.night);
    if (msg.type === 'stzb-analyze') runAnalyzeRequest(msg, ev.source);
    if (msg.type === 'stzb-compare') runCompareRequest(msg, ev.source);
    if (msg.type === 'stzb-db') setActiveDb(msg);
    if (msg.type === 'stzb-perms') {
      dbState.canEditShared = !!msg.canEditShared;
      if ($('#page-history') && $('#page-history').classList.contains('active')) renderHistory();
    }
  });

  function init() {
    if (KMODE) document.documentElement.classList.add('kmode');
    initCounts();
    if (!loadState()) {
      state = sampleState();
    }
    renderSetup();
    renderReport();
    try {
      const raw = localStorage.getItem('stzbPendingImport');
      if (raw) {
        localStorage.removeItem('stzbPendingImport');
        importTeam(JSON.parse(raw));
      }
    } catch (err) { console.warn('导入战报阵容失败', err); }
    const urlTab = (location.hash || '').replace('#', '');
    if (['setup', 'report', 'history', 'codex', 'custom', 'rules'].includes(urlTab)) switchPage(urlTab);
    else switchPage('setup');
    window.addEventListener('hashchange', () => {
      const tab = (location.hash || '').replace('#', '');
      if (['setup', 'report', 'history', 'codex', 'custom', 'rules'].includes(tab)) switchPage(tab);
    });
    bindNewModules();
    try { if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'stzb-ready' }, '*'); } catch (err) {}
  }
  init();
})();
