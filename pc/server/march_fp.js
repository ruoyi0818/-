// -*- coding: utf-8 -*-
/**
 * 队伍指纹 —— 从「实测行军速度」反查「这是哪一支队伍」
 * ==================================================
 *
 * 5028 只广播「谁、从哪、到哪、几点到」，**不给阵容**（非己方队伍的卡牌串全 0）。
 * 所以阵容只能从另外两条路来：
 *   1. 队伍查询（player_team 表，来源是同盟战报解析）
 *   2. 同盟战报（battle_report_other，带时间 + 坐标 + 双方阵容等级）
 *
 * 本模块把两条路接起来，做法是「按时间对齐」：
 *
 *   5028 说：玩家 A 的某队 **02:45:00 到达 (949,0361)**
 *   战报说：玩家 A 在 **02:45:03** 于 (949,0361) 打了一仗，阵容「大乔/张机/孙权 Lv40」
 *   → 关联成立：这次行军 = 这套阵容，记下它的理论速度当作指纹
 *
 * 之后 5028 再看到玩家 A 从别处出发，用实测速度去比对指纹：
 *   - 差值 ≤ 6        同队同等级（exact）
 *   - 差值 6~25       同队但等级/加点变了（levelChange → 升级或加点）
 *   - 差值 25~60      同队但装备/宝物/兵种变了（drifted）
 *   - 差值 > 60       不是这套 → 未记录队伍（unrecorded）
 *   - 比该玩家所有已知队伍都快 40+ → 疑斯巴达（spartan，轻装快队）
 *
 * 速度口径（与 capture-client/game_march.py 完全一致）：
 *   队伍面板速度 = 80（基础）+ 20（疾风营）+ min(武将面板速度)
 *   武将面板速度 = 初始速度 + 速度成长 × (等级-1) + 加点 + 宝物
 *   实测速度 = 面板速度 × 状态倍率 × 政令倍率 × 夜间倍率
 */

'use strict';

const fs = require('fs');
const path = require('path');
const db = require('./db');
const bec = require('./battle_extra_codec');

const SPEED_BASE = 80;
const SPEED_JF = 20;

// 差值分档（单位：格/时，也就是速度点）
const TOL_EXACT = 6;      // 同队同等级
const TOL_LEVEL = 25;     // 同队，等级/加点变了
const TOL_DRIFT = 60;     // 同队，装备/宝物/兵种变了
const SPARTAN_GAP = 40;   // 比已知最快的队还快这么多 → 疑斯巴达

// 战报对齐窗口（秒）：5028 的到达时间与战报时间最多差这么多
const REPORT_WINDOW = 240;

// 自动占位指纹前缀：没有战报佐证时，先按速度登记一支「未记录队」，
// 下次同速出现就能认出来，不至于每次都显示「未知」。
const AUTO_PREFIX = '@auto:';

let HERO_SPEED = null;

function heroSpeed() {
  if (HERO_SPEED) return HERO_SPEED;
  HERO_SPEED = {};
  const p = path.join(__dirname, 'hero_speed.json');
  try {
    HERO_SPEED = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    console.warn('[march_fp] 缺少 hero_speed.json（跑 capture-client/gen_hero_speed.py 生成）:', e.message);
  }
  return HERO_SPEED;
}

/** 武将面板速度：初始 + 成长 × (等级-1)。查不到返回 null。 */
function heroPanelSpeed(heroId, level) {
  const t = heroSpeed()[String(heroId)];
  if (!t) return null;
  const base = Number(t[1]) || 0;
  const grow = Number(t[2]) || 0;
  const lv = Math.max(1, Number(level) || 1);
  return Math.round((base + grow * (lv - 1)) * 10) / 10;
}

/**
 * 一组武将 → 队伍面板速度。
 * 行军速度取**最慢**的武将（玩家确认口径），所以这里取 min。
 * 返回 { panelSpeed, heroMinSpeed, levels, known }；一个都算不出就 null。
 */
function panelFromHeroes(heros) {
  if (!Array.isArray(heros) || !heros.length) return null;
  const speeds = [];
  let known = 0;
  for (const h of heros) {
    if (!h) continue;
    const s = heroPanelSpeed(h.id, h.level);
    if (s == null) continue;
    known++;
    speeds.push({ name: h.name || ('#' + h.id), id: h.id, level: Number(h.level) || 0, speed: s });
  }
  if (!speeds.length) return null;
  speeds.sort((a, b) => a.speed - b.speed);
  const heroMinSpeed = speeds[0].speed;
  return {
    panelSpeed: Math.round((heroMinSpeed + SPEED_BASE + SPEED_JF) * 10) / 10,
    heroMinSpeed,
    slowest: speeds[0].name,
    levels: speeds.map(s => s.name + ' Lv' + s.level).join('/'),
    known,
    heroes: speeds,
  };
}

function nowStr() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function teamKeyOf(heros) {
  if (!Array.isArray(heros) || !heros.length) return null;
  const order = { '大营': 0, '中军': 1, '前锋': 2 };
  return heros.slice()
    .sort((a, b) => (order[a.pos] == null ? 9 : order[a.pos]) - (order[b.pos] == null ? 9 : order[b.pos]))
    .map(h => h.name).filter(Boolean).join('/');
}

// ---------------------------------------------------------------- 队伍筛选

/**
 * 并不是 player_team 里的每一套阵容都该进指纹库。
 * 两类必须挡在外面，否则会出现「认错人」：
 *
 *   1) 拆迁队（带拆迁战法）。拆迁队速度低，和主力速度谱完全错开；
 *      放进库里，一支没记录过的主力会被「匹配到拆迁队」，比认不出更糟。
 *   2) 土地守军 / NPC 守军。打地打城时守方根本不是玩家，
 *      但战报里会把它记成一块地的守将名，照抄就凭空长出一套不存在的阵容。
 *      例：老友记丨招财 打「土地Lv.5」，守方被记成「子曰丨幻翠」，
 *      于是 张绣/司马徽/孙桓 变成了 子曰丨幻翠 的队伍。
 */

// 与 mainforce 模块共用同一份规则（site_settings.mainforceRules.demolishSkills），
// 避免两处口径打架。读不到就用这组默认值。
const DEFAULT_DEMOLISH_SKILLS = ['冲车', '云梯', '投石轰击', '陷阵营', '土垒督战'];

// 无主目标（流寇/中中怪/营地）：守方一定是 NPC
const NPC_CAMP_RE = /流寇|中中怪|营地/i;

// 战报里守方直接写「守军」这类占位名（没有对应的真实玩家）
const NPC_ROLE_NAMES = new Set(['守军', '土地守军', '守军部队', '系统守军', 'NPC', 'npc']);

/**
 * 🔴 资源地系统守军的标准配置（玩家给的口径，已用 254 条土地战报实测核对）。
 *   「在 N 级地交战」+ 武将等级 + 总兵力，三条命中两条即判守军。
 *   实测佐证：2级=900/5级、3级=2550/8级、4级=7200/15级、5级=10800/20级、
 *            6级=19800/28级、7级=25200/36级、8级=30000/42级、9级=36000/45级。
 *   1 级地守军：武将 2 级、兵力 200。
 */
const LAND_GARRISON = {
  1: { level: 2, soldiers: 200 },
  2: { level: 5, soldiers: 900 },
  3: { level: 8, soldiers: 2550 },
  4: { level: 15, soldiers: 7200 },
  5: { level: 20, soldiers: 10800 },
  6: { level: 28, soldiers: 19800 },
  7: { level: 36, soldiers: 25200 },
  8: { level: 42, soldiers: 30000 },
  9: { level: 45, soldiers: 36000 },
};

// 兵力超过这个数一定是城池守军（白帝 45000、梓潼 37500 都落在这里）
const CITY_GARRISON_HP = 35000;
// 兵力容差：守军兵力是固定值，留一点余量防止版本微调
const HP_TOL = 0.08;
// 武将等级容差
const LEVEL_TOL = 1;
// 星级 ≤ 这个值算「低星武将」= 四星及以下（表内档位 +1 见 hero_quality.json）
const LOW_STAR_MAX = 4;

let DEMOLISH_CACHE = null;
function demolishSkills() {
  if (DEMOLISH_CACHE) return DEMOLISH_CACHE;
  let list = DEFAULT_DEMOLISH_SKILLS;
  try {
    const row = db.q.get(`SELECT value FROM site_settings WHERE key = 'mainforceRules'`);
    if (row && row.value) {
      const cfg = JSON.parse(row.value);
      if (Array.isArray(cfg.demolishSkills) && cfg.demolishSkills.length) {
        list = cfg.demolishSkills;
      }
    }
  } catch (e) { /* ignore */ }
  DEMOLISH_CACHE = list;
  return list;
}

let REPORT_MAP = null;
/** id → 战报行（battle_ref 就指向它），一次全量读进内存，616 条队伍不用逐条查库 */
function reportMap(force) {
  if (REPORT_MAP && !force) return REPORT_MAP;
  const m = new Map();
  try {
    // 守军判定要看兵力（defend_hp）和守方阵容（defend_hero），一起带出来省得逐条回查
    for (const r of db.q.all(
      `SELECT id, attack_name, defend_name, wid_name, x_coord, y_coord,
              defend_hp, defend_union_name, defend_hero
         FROM battle_report_other`)) {
      m.set(String(r.id), r);
    }
  } catch (e) { /* ignore */ }
  REPORT_MAP = m;
  return m;
}

// ---------------------------------------------------------------- 守军指纹

let HERO_QUALITY = null;
/** 武将星级：{ "102007": 4, ... }（由 gen_hero_quality.py 生成，表内档位 +1 = 真实星级） */
function heroQuality() {
  if (HERO_QUALITY) return HERO_QUALITY;
  HERO_QUALITY = {};
  try {
    HERO_QUALITY = JSON.parse(fs.readFileSync(path.join(__dirname, 'hero_quality.json'), 'utf8'));
  } catch (e) { /* 没表就当作全部未知（=五星），宁可漏判不误伤 */ }
  return HERO_QUALITY;
}

/** 队伍里的星级列表；查不到的武将返回 null（多半是表里没收录的五星） */
function heroStars(heroes) {
  const q = heroQuality();
  if (!Array.isArray(heroes)) return [];
  return heroes.map(h => q[String(h && h.id)] || null);
}

/** 队伍里是否含「四星及以下」的武将（查不到的按五星处理，不误伤玩家主力） */
function hasLowStar(heroes) {
  const stars = heroStars(heroes);
  return stars.some(s => s != null && s <= LOW_STAR_MAX);
}

/**
 * 阵容签名：武将编号 + 三个战法编号（排序后拼接）。
 * 用来实现「武将配置完全相同、战法也相同但兵力低一些的，同样是守军」。
 */
function heroSig(heroes) {
  if (!Array.isArray(heroes) || !heroes.length) return null;
  const parts = [];
  for (const h of heroes) {
    const id = Number(h && h.id) || 0;
    if (!id) continue;
    const sk = [h.skill1Id, h.skill2Id, h.skill3Id]
      .map(x => Number(x) || 0).filter(Boolean).sort((a, b) => a - b).join('.');
    parts.push(id + ':' + sk);
  }
  if (!parts.length) return null;
  return parts.sort().join('|');
}

let GARRISON_SIGS = null;
/** 已经能确认是城池守军的阵容签名集合（兵力 > 35000 的那些） */
function garrisonSigs(force) {
  if (GARRISON_SIGS && !force) return GARRISON_SIGS;
  const s = new Set();
  try {
    for (const r of db.q.all(
      `SELECT defend_hero FROM battle_report_other
        WHERE defend_hp > ${CITY_GARRISON_HP} AND defend_hero IS NOT NULL AND defend_hero != ''`)) {
      const hs = db.parseHeroJson(r.defend_hero);
      if (!hs.length) continue;
      const sig = heroSig(hs);
      if (sig) s.add(sig);
    }
  } catch (e) { /* ignore */ }
  GARRISON_SIGS = s;
  return s;
}

/** 把 "土地Lv.6" / "沃土Lv.3" / "土地（Lv.5）" 解析成 6/3/5；不是资源地返回 0 */
function landLevel(widName) {
  const m = String(widName || '').match(/(土地|沃土)\s*[（(]?\s*L?v?\.?\s*(\d+)/i);
  return m ? Number(m[2]) || 0 : 0;
}

/** 武将等级取中位数（1 级地守军会出现 0/2/2 这种脏数据，均值会被 0 拉偏） */
function medianLevel(heroes) {
  const arr = (Array.isArray(heroes) ? heroes : [])
    .map(h => Number(h && h.level) || 0).sort((a, b) => a - b);
  if (!arr.length) return null;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : Math.round((arr[mid - 1] + arr[mid]) / 2);
}

/** 总兵力：优先 defend_hp，缺失时用各武将满兵之和兜底 */
function totalSoldiers(row, heroes) {
  const hp = Number(row && row.defend_hp);
  if (hp > 0) return hp;
  if (!Array.isArray(heroes)) return 0;
  return heroes.reduce((n, h) => n + (Number(h && h.fullSoldier) || 0), 0);
}

/** 队伍实际带的战法文本（player_team.skill_names 有时不全，补 heros 里的） */
function skillsTextOf(pt, heros) {
  const parts = [String(pt.skill_names || '')];
  if (Array.isArray(heros)) {
    for (const h of heros) {
      for (const sk of (h && h.skills) || []) {
        if (sk && sk.name) parts.push(String(sk.name));
      }
    }
  }
  return parts.join(',');
}

function demolishHit(pt, heros) {
  const text = skillsTextOf(pt, heros);
  if (!text) return null;
  return demolishSkills().find(k => text.includes(k)) || null;
}

/**
 * 守方是不是 NPC。只有 side='defend' 才需要判 —— 攻方永远是玩家。
 * 返回判据字符串（用于日志）或 null。
 */
/**
 * 守军判定 —— 只认「这一仗是不是在守地」，不看名字。
 *
 * 🔴 关键事实（用户 2026-10-29 纠正）：**玩家的土地同样有守军队伍**，
 * 守方记录里出现真实玩家名 + 同盟名是常态。所以「守方有玩家名」不能
 * 当成「不是守军」的理由——按那种判法，154 条玩家守军会全部漏进指纹库，
 * 再被拿去匹配行军中的队伍，就会在战场页冒出「某队 = 司马徽/孙桓/张绣」
 * 这种根本不成立的阵容。
 *
 * 判据（只对 side='defend' 生效）：
 *   目标地是 土地 / 沃土 / 流寇 / 中中怪 / 营地 → 守军（玩家守军与 NPC 守军同等对待）
 *   目标地是 城池 / 要塞 / 关卡          → 玩家驻守主力，保留
 *   攻方打地                             → 玩家出征，保留
 *
 * 返回 null（保留）或 { reason, playerGarrison }。
 */
function garrisonSideOf(pt) {
  const roleName = String(pt.role_name || '');
  // 占位名 = 没有对应真实玩家，系统/NPC
  if (NPC_ROLE_NAMES.has(roleName)) {
    return { reason: '角色名是占位名「' + roleName + '」', playerGarrison: false, kindTag: 'npc' };
  }
  // 攻方不是守军：打地同样是玩家的真实出行
  if (String(pt.side || '') !== 'defend') return null;

  const ref = pt.battle_ref ? String(pt.battle_ref) : '';
  const r = ref ? reportMap().get(ref) : null;
  if (!r) return null;

  const dn = String(r.defend_name || '');
  if (NPC_ROLE_NAMES.has(dn)) {
    return { reason: '守方是占位名「' + dn + '」', playerGarrison: false, kindTag: 'npc' };
  }

  const wid = String(r.wid_name || '');
  const heroes = db.parseHeroJson(r.defend_hero);
  const hp = totalSoldiers(r, heroes);
  const lv = medianLevel(heroes);

  // ---------- 零、流寇 / 中中怪 / 营地：无主目标，守方必是 NPC ----------
  if (NPC_CAMP_RE.test(wid)) {
    return {
      reason: '守「' + wid + '」是无主 NPC 目标，守方是 NPC 部队',
      playerGarrison: false, kindTag: 'npc',
    };
  }

  // ---------- 一、资源地守军：地等级 + 武将等级 + 总兵力，三条命中两条 ----------
  const landLv = landLevel(wid);
  if (landLv) {
    const std = LAND_GARRISON[landLv];
    if (!std) return null;   // 10 级地之类，标准未知，不判
    const hits = [];
    // 地等级就是取标准的依据，等于已命中一条
    hits.push(landLv + '级地');
    if (lv != null && Math.abs(lv - std.level) <= LEVEL_TOL) {
      hits.push('武将 ' + lv + ' 级≈' + std.level + ' 级');
    }
    if (hp > 0 && std.soldiers > 0 && Math.abs(hp - std.soldiers) <= std.soldiers * HP_TOL) {
      hits.push('兵力 ' + hp + '≈' + std.soldiers);
    }
    if (hits.length >= 2) {
      return {
        reason: '守「' + wid + '」符合 ' + landLv + ' 级地守军标准（' + hits.join(' + ') + '）',
        playerGarrison: false,   // 系统守军，不是玩家的部队
        kindTag: 'land',
        hits,
      };
    }
    // 不够两条 → 是玩家驻守在这块地上的部队，不是守军
    return null;
  }

  // ---------- 二、城池 / 要塞 / 关卡守军 ----------
  // 2.0 没有守方玩家 = 系统守军。白帝那 147 条就是这样：defend_name 为 NULL、
  //     没有阵容、兵力从 45000 一路被磨到 6000 —— 光靠兵力阈值覆盖不到后期。
  if (!dn) {
    return {
      reason: '守「' + wid + '」没有守方玩家，是城池 NPC 守军（' + hp + ' 兵）',
      playerGarrison: false, kindTag: 'city',
    };
  }
  // 2.1 兵力超过阈值，一定是城池守军
  if (hp > CITY_GARRISON_HP) {
    return {
      reason: '守「' + wid + '」兵力 ' + hp + ' > ' + CITY_GARRISON_HP + '，是城池守军',
      playerGarrison: false, kindTag: 'city',
    };
  }
  // 2.2 同一套阵容（武将+战法全同）已在别的场次被确认为守军 → 低兵力版也是守军
  const sig = heroSig(heroes);
  if (sig && garrisonSigs().has(sig)) {
    return {
      reason: '守「' + wid + '」与已知城池守军阵容完全一致（' + hp + ' 兵）',
      playerGarrison: false, kindTag: 'city',
    };
  }
  // 2.3 城池/城区守军只要带四星及以下武将就判（玩家攻城主力是五星，不会误伤）
  if (hasLowStar(heroes)) {
    const stars = heroStars(heroes).map(s => (s == null ? '?' : s)).join('/');
    return {
      reason: '守「' + wid + '」含四星及以下武将（星级 ' + stars + '）',
      playerGarrison: false, kindTag: 'city',
    };
  }
  return null;
}

/**
 * 准入判定：这套阵容能不能进指纹库。
 * @returns {{ok:boolean, reason?:string, kind?:'demolish'|'npc'}}
 */
function screenTeam(pt, heros) {
  if (!pt) return { ok: false, kind: 'npc', reason: '空记录', playerGarrison: false, kindTag: 'npc' };
  // 先判守军：守军哪怕带拆迁战法，根因也是「系统守军」，不是「拆迁队」。
  // 顺序反了会把守军标成拆迁，解释错、统计也错。
  const gs = garrisonSideOf(pt);
  if (gs) {
    return {
      ok: false, kind: 'npc', reason: gs.reason,
      playerGarrison: !!gs.playerGarrison, kindTag: gs.kindTag || 'npc',
    };
  }
  const dm = demolishHit(pt, heros);
  if (dm) {
    return { ok: false, kind: 'demolish', reason: '拆迁战法：' + dm, playerGarrison: false, kindTag: 'demolish' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------- 指纹入库

/**
 * 写/更新一条指纹。同 (role_key, team_key) 唯一，重复出现只加 evidence_count。
 * 注意 panel_speed 会随等级变，所以每次都重算覆盖（等级只会升）。
 */
function upsertFp(fp) {
  if (!fp || !fp.roleKey || !fp.teamKey) return 0;
  const panel = Number(fp.panelSpeed) || 0;
  const ts = nowStr();
  // 【2026-11-28 数据隔离】指纹带上「学到它的上报者归属」：同盟 → src_aid；个人 → src_aid=0+src_uid
  const srcAid = Number(fp.srcAid) || 0;
  const srcUid = srcAid ? 0 : (Number(fp.srcUid) || 0);
  const exist = db.q.get(
    'SELECT id, evidence_count FROM march_team_fp WHERE role_key = ? AND team_key = ?',
    fp.roleKey, fp.teamKey);
  const heroesJson = JSON.stringify(fp.heroes || []);
  if (exist) {
    db.q.run(
      `UPDATE march_team_fp SET role_id=?, alliance_name=?, heroes=?, hero_count=?,
         level_max=?, hero_min_speed=?, panel_speed=?, troop=?, side=?,
         evidence_count=evidence_count+1, last_seen=?, battle_ref=?, src_aid=?, src_uid=? WHERE id=?`,
      fp.roleId || null, fp.alliance || null, heroesJson, (fp.heroes || []).length,
      fp.levelMax || 0, fp.heroMinSpeed || null, panel || null, fp.troop || null,
      fp.side || null, ts, fp.battleRef || null, srcAid, srcUid, exist.id);
    return 0;
  }
  db.q.run(
    `INSERT INTO march_team_fp (role_key, role_id, alliance_name, team_key, heroes,
       hero_count, level_max, hero_min_speed, panel_speed, troop, side, source,
       evidence_count, first_seen, last_seen, battle_ref, src_aid, src_uid)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
    fp.roleKey, fp.roleId || null, fp.alliance || null, fp.teamKey, heroesJson,
    (fp.heroes || []).length, fp.levelMax || 0, fp.heroMinSpeed || null, panel || null,
    fp.troop || null, fp.side || null, fp.source || 'teamquery', ts, ts, fp.battleRef || null,
    srcAid, srcUid);
  return 1;
}

/**
 * 从 player_team（队伍查询 / 战报解析的产物）重建指纹。
 * 这是主力数据源：只要战报里出现过这个玩家，他的每一套阵容都能算出一个理论速度。
 *
 * opts.clean = true 时先清空重建（保留 @auto: 实测占位），
 * 用于把早期误收的拆迁队 / 土地守军一次性清出去。
 */
function refreshFromPlayerTeam(limit, opts) {
  const o = opts || {};
  let rows = [];
  if (o.clean) purgeStale();
  reportMap(true);      // 重建时刷一次战报索引，避免用到启动前的旧快照
  garrisonSigs(true);   // 「兵力>35000 的守军阵容签名」也要重扫，否则新战报当天学不到

  try {
    rows = db.q.all(
      `SELECT role_key, role_name, role_id, alliance_name, team_key, heros, troop,
              level_max, side, battle_ref, time_str, skill_names
         FROM player_team WHERE heros IS NOT NULL AND heros != ''
         ORDER BY id DESC LIMIT ?`, limit || 4000);
  } catch (e) {
    return { scanned: 0, added: 0, skipped: 0, error: e.message };
  }
  let added = 0, scanned = 0, skipped = 0;
  // 挡掉的按原因拆开：资源地守军 / 城池守军 / 占位名 / 拆迁，条数要能分开看到
  const skipKinds = { garrison: 0, land: 0, city: 0, npc: 0, playerGarrison: 0, demolish: 0 };
  const skipSample = [];
  for (const r of rows) {
    const heros = db.parseHeroJson(r.heros);
    if (!heros.length) continue;
    // 先筛再算：系统守军 / 拆迁队不该进库
    const gate = screenTeam(r, heros);
    if (!gate.ok) {
      skipped++;
      const tag = gate.kindTag || (gate.kind === 'demolish' ? 'demolish' : 'npc');
      skipKinds[tag] = (skipKinds[tag] || 0) + 1;
      if (tag !== 'demolish') skipKinds.garrison++;   // 守军小计（不含拆迁）
      if (gate.playerGarrison) skipKinds.playerGarrison++;
      if (skipSample.length < 8) {
        skipSample.push((r.role_name || '?') + ' → ' + gate.reason);
      }
      continue;
    }
    const calc = panelFromHeroes(heros);
    if (!calc) continue;
    scanned++;
    // 【2026-11-28 启动重建】归属取当前切库上下文：盟库 ctx 内 → src_aid=aid；
    // 无 ctx（主库/个人库）→ src_aid=0 + src_uid。重建出来的指纹必须带归属，
    // 否则 scoped 查询（fpScopeWhere）看不见，等于白学。
    let _srcAid = 0, _srcUid = 0;
    try { _srcAid = Number(db.currentAid && db.currentAid()) || 0; } catch (e) { /* ignore */ }
    if (!_srcAid) { try { _srcUid = Number(db.currentUid && db.currentUid()) || 0; } catch (e) { /* ignore */ } }
    added += upsertFp({
      roleKey: r.role_key || r.role_name,
      roleId: r.role_id || null,
      alliance: r.alliance_name || null,
      teamKey: r.team_key || calc.levels,
      heroes: calc.heroes,
      heroMinSpeed: calc.heroMinSpeed,
      panelSpeed: calc.panelSpeed,
      levelMax: r.level_max || Math.max(...heros.map(h => Number(h.level) || 0)),
      troop: r.troop || null,
      side: r.side || null,
      source: 'teamquery',
      battleRef: r.battle_ref || null,
      srcAid: _srcAid,
      srcUid: _srcUid,
    });
  }
  return { scanned, added, skipped, skipKinds, skipSample, total: rows.length };
}

/**
 * 清掉「推导型」指纹（source=teamquery/battle）重新建；@auto: 是实测学到的，保留。
 */
function purgeStale() {
  let before = 0;
  try {
    const row = db.q.get('SELECT COUNT(*) c FROM march_team_fp');
    before = row ? row.c : 0;
    db.q.run(`DELETE FROM march_team_fp WHERE team_key NOT LIKE '@auto:%'`);
    // 【2026-11-28 数据隔离】清掉没有归属的老指纹（改造前混池学来的，谁都不该再看到）
    try { db.q.run(`DELETE FROM march_team_fp WHERE src_aid IS NULL`); } catch (e2) { /* 列还没补 */ }
  } catch (e) { /* ignore */ }
  return before;
}

/* ===================== 指纹库共享（2026-11-29 恢复） =====================
 * march_team_fp 是同盟例外共享表：无论谁学到的指纹都进同一个匹配池，
 * 写入仍带 src_aid/src_uid 归属（审计用）。scope=null = 不过滤。
 * 【教训】11-28 把匹配也按上报者 scope 隔离后，个人库指纹断粮，
 * 守军筛选/阵容识别随之失效 —— 用户实测「土地守军筛选消失」。 */
function fpScopeWhere(scope) {
  if (!scope) return { sql: '1=1', args: [] };
  const aid = Number(scope && scope.aid) || 0;
  const uid = Number(scope && scope.uid) || 0;
  if (aid > 0) return { sql: 'src_aid = ?', args: [aid] };
  return { sql: "(src_aid = 0 AND src_uid = ?)", args: [uid] };
}

/** 某玩家的全部指纹（按理论速度排序），scope={aid, uid} 限定归属 */
function listFp(roleKey, scope) {
  if (!roleKey) return [];
  try {
    const w = fpScopeWhere(scope);
    return db.q.all(
      `SELECT * FROM march_team_fp WHERE role_key = ? AND ${w.sql} ORDER BY panel_speed ASC`,
      roleKey, ...w.args);
  } catch (e) {
    return [];
  }
}

/** 指纹库总览（/march/fp 不带 player 时用），同样按 scope 过滤 */
function listFpAll(scope, limit) {
  try {
    const w = fpScopeWhere(scope);
    return db.q.all(
      `SELECT * FROM march_team_fp WHERE ${w.sql} ORDER BY evidence_count DESC, last_seen DESC LIMIT ?`,
      ...w.args, Number(limit) || 100);
  } catch (e) {
    return [];
  }
}

// ---------------------------------------------------------------- 据点归属

/** 记一条「这个坐标是谁的地盘」（来自驻守队 / 战报） */
function notePoint(coord, alliance, roleName) {
  if (!coord) return;
  const ts = nowStr();
  try {
    const ex = db.q.get('SELECT coord, alliance, hits FROM march_point WHERE coord = ?', coord);
    if (ex) {
      // 同盟名只在有值时才覆盖，避免被空值冲掉
      db.q.run('UPDATE march_point SET alliance = ?, owner_role = ?, hits = hits + 1, last_seen = ? WHERE coord = ?',
        alliance || ex.alliance || null, roleName || null, ts, coord);
    } else {
      db.q.run('INSERT INTO march_point (coord, alliance, owner_role, hits, first_seen, last_seen) VALUES (?, ?, ?, 1, ?, ?)',
        coord, alliance || null, roleName || null, ts, ts);
    }
  } catch (e) { /* 归属是辅助信号，失败不影响主链路 */ }
}

function pointOwner(coord) {
  if (!coord) return null;
  try {
    return db.q.get('SELECT * FROM march_point WHERE coord = ?', coord);
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------- 战报对齐

/** "2026-10-26 22:39:56"（东八区）→ 真 UTC unix 秒 */
function cstToUnix(s) {
  if (!s) return null;
  const m = String(s).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Math.floor(t / 1000) - 8 * 3600;   // 字符串是东八区钟点，减 8 小时得 UTC
}

/** "949,0361" → 9490361（战报的 wid 就是这个拼接形式） */
function coordToWid(coord) {
  if (!coord) return null;
  const m = String(coord).match(/^(\d+)\s*,\s*(\d+)$/);
  if (!m) return null;
  return Number(m[1]) * 10000 + Number(m[2]);
}

/**
 * wid → "949,0361"。
 * 🔴 战报的坐标原始形态只有 battle_extra.wid（= x*10000+y）；x_coord/y_coord 两列
 * 在 2026-10-30 之前一直是空的，之后由 db.insertBattleOther() 入库时反解补齐，
 * 历史数据用 server/maintenance/_backfill_coord.js 补。widToCoord 用于没有 x/y 的老战报兜底。
 */
function widToCoord(wid) {
  const n = Number(wid);
  if (!n || !isFinite(n)) return null;
  const x = Math.floor(n / 10000);
  const y = n % 10000;
  if (!x || !y) return null;
  return x + ',' + String(y).padStart(4, '0');
}

/**
 * 给一支 5028 队伍找「可能对应的战报」。
 * 条件：同玩家（攻/守任一）+ 时间在到达时刻 ±REPORT_WINDOW 内（+ 坐标吻合优先）。
 */
/* 【2026-11-28 数据隔离】按上报者归属路由战报/队伍库读取：
 *   同盟数据端（srcAid>0）→ 该盟独立库；无盟个人（srcUid>0）→ 本人 user_data 库。
 * 之前的 db.q 直读主库是个跨盟混合池，别的盟抓的战报会被拿来当自己的情报学。 */
function scopedDb(fn, t) {
  const aid = Number(t && t.srcAid) || 0;
  const uid = Number(t && t.srcUid) || 0;
  try { return db.allianceCtx.run({ aid: aid, uid: uid }, fn); } catch (e) { return fn(); }
}

function findReports(t) {
  const arrive = Number(t.arriveAt) || 0;
  if (!arrive || !t.player) return [];
  let rows = [];
  try {
    rows = scopedDb(() => db.allA(
      `SELECT id, attack_name, defend_name, result_str, time_str, x_coord, y_coord,
              attack_hero, defend_hero, battle_extra, is_city, is_ai
         FROM battle_report_other
        WHERE (attack_name = ? OR defend_name = ?)
        ORDER BY id DESC LIMIT 400`, t.player, t.player), t);
  } catch (e) {
    return [];
  }
  const wid = coordToWid(t.toCoord);
  const out = [];
  for (const r of rows) {
    const ts = cstToUnix(r.time_str);
    if (ts == null) continue;
    const dt = Math.abs(ts - arrive);
    if (dt > REPORT_WINDOW) continue;
    // 这一仗里我们是攻方还是守方 —— 必须带出去，否则会把他「守地」那场的阵容
    // 安到「行军」的这支队上（同一玩家同一时刻可能两边都有战报）
    const role = r.attack_name === t.player ? 'attack' : 'defend';
    let widHit = false;
    let repWid = null;
    try {
      // 附加字段已代号化（H[...]），decode 兼容历史明文 JSON
      const extra = r.battle_extra ? bec.decode(r.battle_extra) : null;
      if (extra && extra.wid) repWid = Number(extra.wid) || null;
    } catch (e) { /* ignore */ }
    if (wid && repWid && wid === repWid) widHit = true;
    out.push({ row: r, dt, widHit, repWid, role });
  }
  // 坐标吻合优先 → 攻方优先（行军是主动出击）→ 时间最近
  out.sort((a, b) => (b.widHit - a.widHit)
    || ((b.role === 'attack' ? 1 : 0) - (a.role === 'attack' ? 1 : 0))
    || (a.dt - b.dt));
  return out;
}

/**
 * 用战报给 5028 队伍「补阵容」：命中后把该玩家的队伍指纹刷新一遍并加印证。
 * 返回 { matched, report, teams } 。
 */
function associateFromReport(t) {
  const reps = findReports(t);
  if (!reps.length) return { matched: false, reason: 'no-report' };
  const best = reps[0];
  const r = best.row;
  const wantSide = best.role;   // attack / defend：只取「这一仗里的我方」那侧阵容
  // player_team 的 time_str 与战报一致，直接按「玩家 + 该时刻 + 我方角色」取阵容
  let teams = [];
  try {
    teams = scopedDb(() => db.allA(
      `SELECT * FROM player_team WHERE role_key = ? AND time_str = ? AND side = ?`,
      t.player, r.time_str, wantSide), t);
    if (!teams.length) {
      // 时间戳可能有 1 秒误差，放宽到同一个 battle_ref（侧别仍然要对上）
      teams = scopedDb(() => db.allA(
        `SELECT * FROM player_team WHERE role_key = ? AND battle_ref = ? AND side = ?`,
        t.player, String(r.id), wantSide), t);
    }
  } catch (e) { /* ignore */ }
  let learned = 0, skipped = 0;
  for (const pt of teams) {
    const heros = db.parseHeroJson(pt.heros);
    if (!heros.length) continue;
    // 同 refreshFromPlayerTeam：拆迁队 / 土地守军不进库
    if (!screenTeam(pt, heros).ok) { skipped++; continue; }
    const calc = panelFromHeroes(heros);
    if (!calc) continue;
    learned += upsertFp({
      roleKey: pt.role_key, roleId: pt.role_id, alliance: pt.alliance_name,
      teamKey: pt.team_key || calc.levels, heroes: calc.heroes,
      heroMinSpeed: calc.heroMinSpeed, panelSpeed: calc.panelSpeed,
      levelMax: pt.level_max, troop: pt.troop, side: pt.side,
      source: 'battle', battleRef: pt.battle_ref,
      // 【2026-11-28 数据隔离】学到谁头上就归谁
      srcAid: t.srcAid, srcUid: t.srcUid,
    }) || 1;   // 已存在也算「印证到一套阵容」
  }
  // 战报坐标能反推据点归属：守方的同盟就是这座城/地的主人。
  // 坐标两条来源都必须产出「x,0yyy」四位补零格式 —— march_point.coord 是 TEXT 主键，
  // 格式不一致会把同一块地存成两行（入库时 db.js 已从 battle_extra.wid 反解 x/y，
  // 所以现在一般走第一条分支；widToCoord 是兜底）。
  const coord = (r.x_coord != null && r.y_coord != null)
    ? (String(r.x_coord) + ',' + String(r.y_coord).padStart(4, '0'))
    : widToCoord(best.repWid);
  if (coord) {
    notePoint(coord, r.defend_union_name || null, r.defend_name || null);
  }
  return {
    matched: true,
    reportId: r.id,
    role: wantSide,
    dtSec: best.dt,
    widHit: best.widHit,
    teams: teams.length,
    learned,
  };
}

// ---------------------------------------------------------------- 匹配

/**
 * 用指纹给一支 5028 队伍定「是哪个阵容 + 用了什么倍率」。
 *
 * `t.speedCandidates` 是解码器算好的全部倍率组合（出征/调动 × 加速 × 夜间），
 * 这里拿每个组合的面板速度和每个指纹的理论速度算距离，取全局最小。
 *
 * 返回：
 *   { kind, teamKey, heroes, levelMax, panelSpeed, heroMinSpeed, diff,
 *     state, boosted, factor, note }
 * kind: exact | levelChange | drifted | unrecorded | spartan | unknown
 */
function match(t) {
  const cands = Array.isArray(t.speedCandidates) ? t.speedCandidates : [];
  if (!cands.length) return { kind: 'unknown', reason: 'no-speed' };
  // 【2026-11-29 指纹共享】march_team_fp 是共享池：不再按上报者 scope 过滤，
  // 任何数据端学到的阵容都能用来识别守军/阵容（写入仍带 src 归属审计）。
  const fps = listFp(t.player, null).filter(f => Number(f.panel_speed) > 0);
  if (!fps.length) return { kind: 'unknown', reason: 'no-fingerprint' };

  let best = null;
  for (const fp of fps) {
    for (const c of cands) {
      const d = Math.abs(Number(c.panelSpeed) - Number(fp.panel_speed));
      if (!best || d < best.d) best = { fp, c, d };
    }
  }
  const fastest = fps.reduce((a, b) => (Number(a.panel_speed) >= Number(b.panel_speed) ? a : b));
  const slowest = fps.reduce((a, b) => (Number(a.panel_speed) <= Number(b.panel_speed) ? a : b));
  const obsPanel = Number(best.c.panelSpeed);

  let kind = 'unrecorded';
  let note = '';
  if (best.d <= TOL_EXACT) {
    kind = 'exact';
  } else if (best.d <= TOL_LEVEL) {
    kind = 'levelChange';
    const grow = speedGrowOf(best.fp);
    const lv = grow > 0 ? Math.round(best.d / grow) : 0;
    note = obsPanel > Number(best.fp.panel_speed)
      ? ('等级/加点提升 ≈' + (lv > 0 ? lv + ' 级等效' : Math.round(best.d) + ' 速'))
      : ('比记录低 ' + Math.round(best.d) + ' 速（换兵种/降级/换装备）');
  } else if (best.d <= TOL_DRIFT) {
    kind = 'drifted';
    note = '同阵容但速度差 ' + Math.round(best.d) + '（加点/宝物/兵种变化）';
  } else if (obsPanel > Number(fastest.panel_speed) + SPARTAN_GAP) {
    kind = 'spartan';
    note = '比该玩家已知最快队还快 ' + Math.round(obsPanel - Number(fastest.panel_speed)) + ' 速';
    best = null;   // 这支不是已知的任何一队
  } else if (obsPanel < Number(slowest.panel_speed) - SPARTAN_GAP) {
    kind = 'unrecorded';
    note = '比已知最慢队还慢 ' + Math.round(Number(slowest.panel_speed) - obsPanel) + ' 速（疑低等级队）';
    best = null;
  } else {
    kind = 'unrecorded';
    note = '最接近的一套差 ' + Math.round(best.d) + ' 速，不够像';
    best = null;
  }

  const out = {
    kind,
    note,
    obsPanel,
    diff: best ? Math.round(best.d * 10) / 10 : null,
    state: best ? best.c.state : null,
    boosted: best ? !!best.c.boosted : null,
    factor: best ? Number(best.c.mul) : null,
    panelSpeed: best ? Number(best.c.panelSpeed) : null,
    heroMinSpeed: best ? Number(best.c.minHeroSpeed) : null,
    teamKey: best ? best.fp.team_key : null,
    levelMax: best ? best.fp.level_max : null,
    heroes: best ? safeJson(best.fp.heroes, []) : [],
    evidence: best ? best.fp.evidence_count : null,
    source: best ? best.fp.source : null,
  };
  return out;
}

function speedGrowOf(fp) {
  // 最慢那个武将的速度成长，用来把「速度差」换算成「等效等级」
  const heros = safeJson(fp.heroes, []);
  if (!heros.length) return 0;
  const slow = heros[0];
  const t = heroSpeed()[String(slow.id)];
  return t ? Number(t[2]) || 0 : 0;
}

function safeJson(s, dft) {
  if (!s) return dft;
  if (typeof s === 'object') return s;
  try { return JSON.parse(s); } catch (e) { return dft; }
}

/**
 * 把一次匹配结果应用到队伍上（就地改字段），返回是否改了倍率。
 * 只有在「指纹把倍率定死」时才改写解码器的结论，避免互相打架。
 */
function applyMatch(t, m) {
  if (!t || !m) return false;
  t.fpKind = m.kind || null;
  t.fpNote = m.note || null;
  t.fpTeamKey = m.teamKey || null;
  t.fpLevelMax = m.levelMax || null;
  t.fpDiff = m.diff == null ? null : m.diff;
  t.fpEvidence = m.evidence == null ? null : m.evidence;
  // 5028 给的「卡牌串」是 101xxx 卡牌ID，本地武将表（100xxx 编号）对不上，
  // 解码器只能显示成 #101417 这种假武将。这类“假 heroes”和空 heroes 一样，
  // 都不算真阵容，必须允许指纹/战报推测出来的真阵容覆盖，否则弹窗/战场页
  // 会一直显示 #编号、战法也永远为空（按 #编号去 player_team 匹配必然失败）。
  const heroesFake = !Array.isArray(t.heroes) || !t.heroes.length || t.heroes.every(h => {
    const n = String((h && h.name) || '').trim();
    return !n || /^#\d+$/.test(n);
  });
  if (Array.isArray(m.heroes) && m.heroes.length && heroesFake) {
    t.heroes = m.heroes.map((h, i) => ({
      name: h.name, level: h.level, id: h.id || null,
      // 指纹库的 heroes 不含阵位，按入库顺序兜底成大营/中军/前锋
      position: h.position || ['大营', '中军', '前锋'][i] || null,
      from: '指纹',
    }));
    t.heroesSource = 'fingerprint';
  }
  const decisive = m.kind === 'exact' || m.kind === 'levelChange'
    || m.kind === 'drifted' || m.kind === 'spartan';
  if (decisive && m.state && m.panelSpeed) {
    t.state = m.state;
    t.stateLabel = m.state === 'transfer' ? '调动'
      : (m.state === 'retreat' ? '撤退' : '出征');
    t.panelSpeed = m.panelSpeed;
    t.minHeroSpeed = m.heroMinSpeed;
    t.mayBoosted = !!m.boosted;
    t.speedFactor = m.factor;
    t.speedSource = 'fingerprint';
    return true;
  }
  return false;
}

/* ===================== 启动自动重建（2026-11-28） =====================
 * 指纹隔离上线后，盟库指纹从零开始：旧混池指纹（src 归属 NULL）在 scoped 查询里
 * 永远不可见，实时学习一晚也只能攒十几条 —— 用户看到的就是「队伍识别不出来」。
 * 而各盟库里 player_team（队伍查询抓的阵容）是现成的学习素材。启动时按盟全量
 * 重建一次，识别立即恢复；主库顺带清一次无归属旧指纹（隔离后谁也看不到它）。
 */
async function autoRebuildOnBoot() {
  try { await db.ready; } catch (e) { return []; }
  let aids = [];
  try { aids = db.listAllianceFiles ? Array.from(db.listAllianceFiles().keys()) : []; }
  catch (e) { aids = []; }
  const results = [];
  for (const aid of aids) {
    try {
      const r = db.allianceCtx.run({ aid }, () => refreshFromPlayerTeam(4000, { clean: true }));
      results.push(Object.assign({ aid }, r));
      if (r.added > 0) console.log(`[fp] 盟 ${aid} 指纹自动重建：+${r.added} 套（扫 ${r.scanned} / 略 ${r.skipped}）`);
    } catch (e) {
      results.push({ aid, error: e.message });
    }
    // 【2026-12-01】每库之间把事件循环让出去：17 个库连着跑会把 HTTP/WS 饿死
    await new Promise((r) => setImmediate(r));
  }
  // 主库：清掉无归属旧指纹（改造前混池学来的，scoped 查询永远不可见）
  try { purgeStale(); } catch (e) { /* ignore */ }
  return results;
}
if (typeof require !== 'undefined') {
  // 生产启动（server.js require）自动跑一次；测试/工具脚本 require 也安全（沙箱隔离）。
  (async () => {
    // 【2026-12-01 事故】启动瞬间同时做「17 个盟库指纹重建 + 全库落盘」，
    // 事件循环被堵 66~81 秒（[jobs] 事件循环延迟 66895ms），HTTP 完全不可用。
    // 先让服务把端口、健康检查、首屏请求处理完，再慢慢重建指纹。
    await new Promise((r) => setTimeout(r, 40000));
    try {
      const r = await autoRebuildOnBoot();
      if (r && r.length) console.log(`[fp] 启动指纹重建完成：${r.length} 个盟库`);
    } catch (e) { console.error('[fp] 启动指纹重建失败:', (e && e.message) || e); }
  })();
}

module.exports = {
  heroSpeed,
  heroPanelSpeed,
  heroQuality,
  heroStars,
  hasLowStar,
  heroSig,
  garrisonSigs,
  // 【2026-11-29】守军标准表给 land_push 复用（悬浮窗队伍守军判定）
  landGarrisonStd: LAND_GARRISON,
  garrisonLevelTol: LEVEL_TOL,
  garrisonHpTol: HP_TOL,
  cityGarrisonHp: CITY_GARRISON_HP,
  medianLevel,
  panelFromHeroes,
  teamKeyOf,
  upsertFp,
  refreshFromPlayerTeam,
  purgeStale,
  screenTeam,
  demolishSkills,
  listFp,
  listFpAll,
  autoRebuildOnBoot,
  notePoint,
  pointOwner,
  findReports,
  associateFromReport,
  match,
  applyMatch,
  coordToWid,
  widToCoord,
  cstToUnix,
  landLevel,
  medianLevel,
  totalSoldiers,
  LAND_GARRISON,
  CITY_GARRISON_HP,
  TOL_EXACT,
  TOL_LEVEL,
  TOL_DRIFT,
  SPARTAN_GAP,
};
