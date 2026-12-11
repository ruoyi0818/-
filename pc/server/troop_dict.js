/* troop_dict.js — 兵种编号字典 + 专属兵种反推武将（2026-12-01）
 * ============================================================================
 * 背景：5028（13A4）的 [16] 阵位兵种串只下发「槽位,兵种编号」，编号要自己翻译；
 * 敌方卡牌串 [15] 恒空 → 游戏根本不给敌方武将。以前只登记了 11 个编号，
 * 42/52/33/153 这些「未采样编号」一律退回兵系单字（骑/骑/骑）。
 *
 * 这次用两份真实材料把字典补齐（不猜、可复核）：
 *   ① 游戏自己的字典表 code_dict（kind = d:b:troopName / d:b:troopSys，服务端库内）
 *      → 14 个官方名字 + 34 个编号的兵系（个位 = 兵系，1 弓 2 步 3 骑 4 器）；
 *   ② 战报里 hero 明细同时带 troopCode 与武将名（18000 个真实 blob 统计），
 *      用「该编号出现过的武将集合 ⊆ 某兵种的可用武将集合」反推名字：
 *        33  → 太史慈/公孙瓒/夏侯渊/步度根… → 弓骑兵（13 人候选全部命中）
 *        42  → 兀突骨/孟获            → 藤甲兵（候选 3 人，命中 2 人）
 *        52  → 祝融夫人/沙摩柯/花鬘…  → 蛮兵（候选 14 人）
 *        153 → 马超（252 次，唯一）    → 西凉铁骑
 *        173 → 姜维（11 次，唯一）     → 木牛流马（姜维-蜀-骑 的专属兵种，兵系对得上）
 *      另外 172 → 司马懿（752 次，唯一）→ 白衣死士，与游戏描述一致。
 *
 * 反推武将：兵种在「武将库 type_availible」里只对应一个武将时，该阵位的武将就
 * 唯一确定（白衣死士→司马懿、西凉铁骑→马超、木牛流马→姜维、象兵→木鹿大王）。
 * 对应 2~3 个时只给候选（藤甲兵→兀突骨/孟获/许褚），不到 2 个不反推。
 * 前端显示时必须标「兵种推断」，不能和游戏下发的真实阵容混为一谈。
 * ========================================================================== */
'use strict';

/** 兵种编号 → 兵系（来自游戏 code_dict d:b:troopSys，34 条，权威） */
const TROOP_SYSTEM = {
  1: '弓', 2: '步', 3: '骑',
  11: '弓', 12: '步', 13: '骑',
  21: '弓', 22: '步', 23: '骑',
  31: '弓', 32: '步', 33: '骑',
  41: '弓', 42: '步', 43: '骑',
  51: '弓', 52: '步', 53: '骑',
  61: '弓', 62: '步',
  81: '弓',
  92: '步', 93: '骑',
  101: '弓', 102: '步', 103: '骑',
  131: '弓',
  141: '弓', 142: '步',
  153: '骑',
  162: '步', 163: '骑',
  172: '步', 173: '骑',
};

/** 兵种编号 → 具体兵种名。前 14 条来自游戏字典；带 ★ 的是上面战报反推的。 */
const TROOP_NAMES = {
  11: '长弓兵', 12: '重步兵', 13: '重骑兵',
  21: '弩兵', 22: '长枪兵', 23: '轻骑兵',
  31: '死士', 32: '禁卫',
  33: '弓骑兵',      // ★ 战报反推（候选与弓骑兵 13 人重合）
  42: '藤甲兵',      // ★ 战报反推（兀突骨/孟获）
  43: '铁骑兵', 52: '蛮兵',    // 52 ★ 战报反推（祝融夫人/沙摩柯…）
  53: '象兵',
  153: '西凉铁骑',   // ★ 唯一武将 马超
  172: '白衣死士',   // 游戏字典 + 唯一武将 司马懿
  173: '木牛流马',   // ★ 唯一武将 姜维（姜维-蜀-骑 的专属）
};

/** 兵系基础兵种名（编号 < 10，即没转职） */
const TROOP_BASIC = { 1: '弓兵', 2: '步兵', 3: '骑兵', 4: '器械' };

const SYSTEM_FULL = { 弓: '弓兵', 步: '步兵', 骑: '骑兵', 器: '器械' };

/**
 * 兵种 → 可用武将（来自 reference/heroes/武将.txt 的 type_availible，394 位武将全量统计）。
 * 只登记 1~3 人的（专属 / 半专属才有反推价值）；长弓兵/弩兵这种几十上百人的不登记。
 */
const TROOP_HEROES = {
  白衣死士: ['司马懿'],
  西凉铁骑: ['马超'],
  木牛流马: ['姜维'],
  象兵: ['木鹿大王'],
  白毦兵: ['陈到'],
  解烦兵: ['孙权'],
  藤甲兵: ['兀突骨', '孟获', '许褚'],
};

function toCode(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function troopSystem(code) {
  const c = toCode(code);
  if (!c) return '';
  if (TROOP_SYSTEM[c]) return TROOP_SYSTEM[c];
  const unit = c % 10;
  return TROOP_SYSTEM[unit] || '';
}

function troopName(code) {
  const c = toCode(code);
  if (!c) return '';
  if (TROOP_NAMES[c]) return TROOP_NAMES[c];
  if (TROOP_BASIC[c]) return TROOP_BASIC[c];
  if (c < 10) return TROOP_BASIC[c % 10] || '';
  return '';
}

/** 展示用标签：知道名字给名字；只知道兵系给「弓兵(41)」；全不知道给「兵种(编号)」 */
function troopLabel(code) {
  const c = toCode(code);
  if (!c) return '';
  const nm = troopName(c);
  if (nm) return nm;
  const sys = troopSystem(c);
  if (sys) return (SYSTEM_FULL[sys] || (sys + '兵')) + '(' + c + ')';
  return '兵种(' + c + ')';
}

/** 该兵种的候选武将（0 个 = 不是专属，不反推） */
function heroCandidates(troopNameOrCode) {
  const name = typeof troopNameOrCode === 'number' ? troopName(troopNameOrCode) : String(troopNameOrCode || '').trim();
  return TROOP_HEROES[name] ? TROOP_HEROES[name].slice() : [];
}

/** 反推用的紧凑结果：{troop, code, position, heroes:[], exclusive:bool, label} */
function heroHint(code) {
  const c = toCode(code);
  if (!c) return null;
  const name = troopName(c);
  if (!name) return null;
  const hs = heroCandidates(name);
  if (!hs.length) return null;
  return {
    code: c,
    troop: name,
    heroes: hs,
    exclusive: hs.length === 1,
    label: hs.length === 1 ? hs[0] : ('候选 ' + hs.join('/')),
  };
}

/** 一串 seats（[{position, troopCode}]）→ 有把握的武将提示列表 */
function seatHints(seats) {
  const out = [];
  for (const s of Array.isArray(seats) ? seats : []) {
    if (!s) continue;
    const h = heroHint(s.troopCode != null ? s.troopCode : s.code);
    if (!h) continue;
    out.push({
      position: String(s.position || '').trim(),
      code: h.code,
      troop: h.troop,
      heroes: h.heroes,
      exclusive: h.exclusive,
      label: h.label,
    });
  }
  return out;
}

module.exports = {
  TROOP_SYSTEM, TROOP_NAMES, TROOP_BASIC, TROOP_HEROES,
  troopSystem, troopName, troopLabel,
  heroCandidates, heroHint, seatHints,
};
