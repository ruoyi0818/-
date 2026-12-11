// -*- coding: utf-8 -*-
/**
 * land_push.js — 点地队伍匹配（点地推送的公共数据层）
 * ================================================================
 * 触发：客户端在游戏里点某块地 → 上报坐标 (x,y) → 调本模块查这块地上的队伍。
 *
 * 数据来源与判定口径：
 *   - 队伍来自 5028 行军广播（march.list() 内存态），按 from/to 坐标匹配；
 *     「指向这个位置」优先取 dir=to（正在赶来），也保留 from（从本格出发）；
 *     锚点（anchor＝上一站/驻地）不再算「在这一格」—— 点到的格跟那队没关系；
 *   - 要塞/城池占多格：请求带点击格的据点名时，同据点（名字相同 + ≤3 格）的驻守队
 *     一并列出并标「同据点驻守」，不会把隔壁那座要塞的队伍拉进来；
 *   - 「撤退记录」过滤：state=retreat 或 status=returned 的默认剔除（可用 includeRetreat 放宽）；
 *   - 5028 的「卡牌串」是 101xxx 卡牌ID，本地武将表对不上 → 解出来是 #编号假武将，
 *     且 5028 根本不含战法。这与网页端战场监控是同一个问题，解法也一致：
 *     ① march.js 入库时已用 march_fp 指纹（速度反查战报）把假编号换成真阵容；
 *     ② 本模块再按玩家名 → getRoleTeamDetail 取战报解析出的 player_team 阵容：
 *        · 假编号/空阵容 → 整队套用最匹配的一套（含真名+战法+宝物，rosterFrom 标注来源）；
 *        · 真武将名（己方队伍）→ 逐将按名字补 skills/gear。
 *     player_team 里也没有的玩家，才留空（前端显示「—」），不阻断推送。
 *
 * 纯查询、无副作用、不广播：谁点谁查，结果只回给请求方，Implement「仅点击者本机」。
 * 挂载见 server.js: app.use('/api/platform', landPush.router)
 */
'use strict';

const express = require('express');
const march = require('./march');
const db = require('./db');
const fp = require('./march_fp');
const troopDict = require('./troop_dict');
const { requireAuth } = require('./features');
const allianceScope = require('./alliance_scope');
const sideOfMod = require('./side_of');

const router = express.Router();

// 方向语义（给悬浮窗/通知用的人话）：驻守队以前显示成「朝向 to」，像是还在路上
const DIR_LABELS = {
  garrison: '本格驻守',
  to: '正在赶来',
  arrived: '已到达',      // 倒计时走完但还没收到后续「停留/驻守」帧：确实站在这一格了
  from: '从本格出发',
  leave: '正在撤离',      // 刚从这里撤走（多半是地块被敌方占了 / 停留到期），队伍还在这格附近
};
// 【2026-11-28】「锚点路过」不再出现：锚点是这队的「上一站/驻地」，跟玩家点的这一格
// 没有关系，列出来只会让悬浮窗多一堆看不懂的队伍（用户反馈：用处不大）。

// 同一座要塞/城池里的另一格：算这块地上的驻守，但必须标清楚不是本格
const SAME_POINT_LABEL = '同据点驻守';

// 状态兜底中文（数据端没带 stateLabel 时别让前端自己去猜英文）
const STATE_LABEL_FALLBACK = {
  garrison: '驻守', march: '出征', transfer: '调动', retreat: '撤退',
};

/**
 * 同一支队伍的稳定标识。
 * 13A4 的 marchId 形如「行军号*10 + 队伍槽位」——前缀每趟行军都换，
 * 只有末位 1~5 是队伍槽位（线上 559 条记录实测末位只有 1~5）。
 * 所以真正认一支队伍要用「角色ID + 槽位」，直接用 marchId 会把同一支队伍
 * 在不同时间点的多趟行军当成好几支，点开一块地就冒出「多余的队伍」。
 */
function teamKeyOf(t) {
  if (!t) return '';
  const rid = String(t.roleId || '').trim();
  const mid = String(t.marchId || t.id || '').trim();
  const slot = /^\d+$/.test(mid) ? String(Number(mid) % 10) : '';
  if (rid && slot) return rid + '#' + slot;
  if (mid) return mid;
  return String(t.player || '') + '@' + String(t.mainId || '');
}

// 玩家阵容查询的短时缓存：同一批点地往往连续查同一坐标，避免反复扫 player_team。
const rosterCache = new Map();       // roleName -> { at, teams }
const ROSTER_TTL = 30 * 1000;
const ROSTER_MAX = 400;

function coordKey(v) {
  const nums = String(v == null ? '' : v).match(/-?\d+/g);
  if (!nums || nums.length < 2) return '';
  return (Number(nums[0]) || 0) + ',' + (Number(nums[1]) || 0);
}

// 「同一座要塞/城池」的判定：据点名相同 + 坐标不超过 3 格。
// 据点表只登记中心/锚点，一座要塞占地多格，靠名字才认得回来；
// 光看距离会把隔壁那座要塞的驻守队也算进来（用户反馈的「多余的驻守」）。
const POINT_NEAR_GRID = 3;
function pointNameOf(t) { return String((t && t.pointName) || '').trim(); }
function pointCoordOf(t) {
  return coordKey(t && t.pointCoord) || coordKey(t && t.toCoord)
    || coordKey(t && t.anchorCoord) || coordKey(t && t.fromCoord);
}
function pointDist(t, cx, cy) {
  const pc = pointCoordOf(t);
  if (!pc) return 99;
  const parts = pc.split(',').map(Number);
  return Math.max(Math.abs(parts[0] - cx), Math.abs(parts[1] - cy));
}

function rosterOf(player) {
  const key = String(player || '').trim();
  if (!key) return [];
  const hit = rosterCache.get(key);
  const now = Date.now();
  if (hit && now - hit.at < ROSTER_TTL) return hit.teams;
  let detail = null;
  try { detail = db.getRoleTeamDetail(key); } catch (e) { detail = null; }
  const teams = (detail && Array.isArray(detail.teams)) ? detail.teams : [];
  if (rosterCache.size > ROSTER_MAX) rosterCache.clear();
  rosterCache.set(key, { at: now, teams });
  return teams;
}

/** 把 player_team 里该武将的战法/宝物补到一行 5028 hero 上（按名字精确→去空格包含）。 */
function enrichHero(h, rosterTeams) {
  const out = Object.assign({}, h);
  const name = String(h.name || '').replace(/\s+/g, '');
  if (!name || !rosterTeams || !rosterTeams.length) {
    out.skills = [];
    out.gear = '';
    out.skillSource = null;
    return out;
  }
  let best = null;
  let bestScore = -1;
  for (const team of rosterTeams) {
    const heroes = Array.isArray(team.heros) ? team.heros : [];
    for (const rh of heroes) {
      const rn = String(rh.name || '').replace(/\s+/g, '');
      if (!rn) continue;
      let score = 0;
      if (rn === name) score = 3;
      else if (rn.indexOf(name) >= 0 || name.indexOf(rn) >= 0) score = 1;
      if (score > bestScore) { bestScore = score; best = rh; }
    }
  }
  if (best && bestScore >= 1) {
    out.skills = Array.isArray(best.skills) ? best.skills.map(s => ({
      slot: s.slot == null ? null : s.slot,
      name: s.name || null,
      level: s.level == null ? null : s.level,
      id: s.id || null
    })) : [];
    out.gear = best.gear || '';
    out.skillSource = bestScore === 3 ? 'exact' : 'fuzzy';
  } else {
    out.skills = [];
    out.gear = '';
    out.skillSource = null;
  }
  return out;
}

/** 5028 只给 101xxx 卡牌ID（本地武将表对不上→显示 #编号）或干脆空阵容时，都不算真阵容。 */
function isFakeRoster(heroes) {
  const arr = Array.isArray(heroes) ? heroes : [];
  if (!arr.length) return true;
  return arr.every(h => {
    const n = String((h && h.name) || '').trim();
    return !n || /^#\d+$/.test(n);
  });
}

/* ============================================================================
 * 阵容判定（2026-11-27 重写）
 * ----------------------------------------------------------------------------
 * 背景：13A4 里敌方队伍的卡牌串 [15] 是**空的**（游戏不下发敌方武将），唯一
 * 可靠信息是 [16] 的阵位兵种串（大营/中军/前锋各是什么兵）。所以「显示吕布」
 * 从来不是 5028 给的，而是拿该玩家战报库里的哪一套阵容去套。
 *
 * 旧逻辑的两个硬伤（实测导致「同一格先显示吕布、再点变成没有、敌方到了变
 * 成另一队」）：
 *   ① 兵种只判「有任意一个兵种相同」就取第一套（roster.find），既不校验阵位
 *      也不校验人数 —— 3 人步兵队会被套成「高览/冯紞」这种 2 人步弓队；
 *   ② roster 按 update_time DESC 排序，中间来一条新战报顺序就变，于是同一支
 *      行军队伍每次点地都能套出不同的阵容（漂移）。
 *
 * 新口径（宁可不显示，也不能显示错）：
 *   · 指纹（速度反查）优先，但必须与 5028 的阵位兵种不冲突，冲突就作废；
 *   · 兵种匹配改为**逐阵位对齐**（大营/中军/前锋的兵系必须逐个相等），
 *     具体兵种名（禁卫/长枪兵）相同再加分；
 *   · 只有「唯一最优」才采用，多套并列一律不猜；
 *   · 判定结果按 marchId 锁定（30 分钟或兵种变化才重算），保证前后一致；
 *   · 判不出来就返回空阵容 + 兵种明细，由前端显示「步兵队 · 大营禁卫/中军
 *     禁卫/前锋长枪兵」，绝不拿别的队伍的武将名顶上去。
 * ==========================================================================*/

const SYS_ORDER = ['骑', '弓', '步', '器'];

/** "骑兵"/"轻骑兵"/"铁骑兵" → '骑'；空串/未知 → null */
function sysOfText(s) {
  const t = String(s == null ? '' : s);
  for (const k of SYS_ORDER) if (t.indexOf(k) >= 0) return k;
  return null;
}

/** 5028 的 troopSeats → [{position, system, name, code}]，只留兵种有效的阵位。
 *  【2026-12-01】兵种名不再只靠数据端给：按 troopCode 查 troop_dict 兜底补齐
 *  （老数据端的 troopName 可能是空的，编号却一直在），兵系也按编号校准。 */
function seatList(t) {
  const seats = Array.isArray(t && t.troopSeats) ? t.troopSeats : [];
  const out = [];
  for (const s of seats) {
    if (!s || typeof s !== 'object') continue;
    const code = Number(s.troopCode || s.code || 0) || 0;
    const name = String(s.troopName || s.troop || '').trim()
      || (code ? troopDict.troopName(code) : '');
    const sys = String(s.troopSystem || '').trim() || troopDict.troopSystem(code)
      || sysOfText(name) || sysOfText(s.troop);
    if (!sys && !name && !code) continue;
    out.push({
      position: String(s.position || '').trim(),
      system: sys || '',
      name: name || null,
      code: code || null,
      // 未知编号也给出可读标签（骑兵(62)），而不是空
      label: name || (code ? troopDict.troopLabel(code) : '') || '',
    });
  }
  return out;
}

// 阵位顺序：悬浮窗里固定写「大营/中军/前锋」的兵种，别跟着帧里顺序漂
const SEAT_ORDER = { '大营': 0, '中军': 1, '前锋': 2 };

/**
 * 阵位兵种三元组（2026-11-28）。
 * 13A4 下发的 I_SEATS 每格是「槽位,兵种编号」，编号能查到具体兵种（轻骑兵/象兵/禁卫…）
 * 时给名字，查不到（42/52/33/153 等未采样编号）就退回兵系单字（骑/弓/步/器）。
 * 只要有一位是「未知编号」，整条就统一用兵系单字 —— 半截轻骑兵半截骑看着像两套口径。
 *
 * 【2026-11-29】逐阵位退化：某个阵位的编号查不到具体名字（42/52/33/153 这类
 * 未采样编号，按铁律不猜名字）时，只有**那一位**退回兵系单字，其余照常给
 * 具体兵种（重骑兵/死士/禁卫…）。以前是「有一位未知整条退兵系」，用户想看
 * 的死士、重骑兵就被 一/两 个未知编号连坐成了 骑/骑/骑。
 *
 * 返回 troopSlotText：'轻骑兵/死士/重骑兵' 或 '骑/骑/骑'（前端加括号直接显示）
 */
function troopTuple(t) {
  const seats = seatList(t).map((s, i) => ({
    position: s.position || '',
    name: s.name || '',
    code: s.code || 0,
    system: s.system || '',
    _o: SEAT_ORDER[s.position] == null ? 10 + i : SEAT_ORDER[s.position],
  })).sort((a, b) => a._o - b._o);
  const slots = seats.map(s => ({
    position: s.position,
    name: s.name,
    code: s.code || null,
    system: s.system,
    // 未知编号也带编号，前端能看到「骑兵(62)」而不是只剩一个「骑」
    text: s.name || (s.code ? troopDict.troopLabel(s.code) : '') || s.system || '?',
  }));
  if (!slots.length) return { troopSlots: [], troopSlotText: '' };
  const text = slots.map(s => s.text).join('/');
  return { troopSlots: slots, troopSlotText: text };
}

/** player_team 的一套阵容 → [{position, system, name, hero}] */function rosterHeroes(team) {
  const hs = Array.isArray(team && team.heros) ? team.heros : [];
  return hs.map(h => ({
    position: String((h && (h.pos || h.position)) || '').trim(),
    system: String((h && h.troopSystem) || '').trim() || sysOfText(h && h.troop) || sysOfText(h && h.troopName),
    name: String((h && (h.troop || h.troopName)) || '').trim() || null,
    hero: h,
  }));
}

/**
 * 阵位级比对：返回 {total, sysOk, exact, conflict, missing, count}
 *   conflict > 0 → 这套阵容与 5028 的兵种矛盾，直接排除
 *   sysOk === total → 每个有效阵位的兵系都对上了
 */
function seatMatch(seats, team) {
  const heroes = rosterHeroes(team);
  const byPos = {};
  for (const h of heroes) if (h.position) byPos[h.position] = h;
  let total = 0, sysOk = 0, exact = 0, conflict = 0, missing = 0;
  for (const s of seats) {
    total += 1;
    const h = byPos[s.position];
    if (!h) { missing += 1; continue; }
    if (!h.system || h.system !== s.system) { conflict += 1; continue; }
    sysOk += 1;
    if (s.name && h.name && s.name === h.name) exact += 1;
  }
  return { total, sysOk, exact, conflict, missing, count: heroes.length };
}

/* 拆迁队判据（2026-12-01 与 db.js 统一，全端唯一标准）：
 *   ① 带 冲车 / 云梯 / 投石轰击 / 陷阵营 任一战法 → 拆迁
 *   ② 队伍最高等级 1~29 → 拆迁（30 级及以上才是主力）
 * 以前这里和 db.js 各有一份、关键词还是「拆迁/鼓舞/统御/火攻/焚城」这种宽词，
 * 结果悬浮窗把正常队伍也当拆迁筛掉了，用户点地经常看到「无队伍」。
 * ⚠️ 客户端（js/pages.js、app.html、安卓 LandWatch.kt）各有一份同样的常量，要一起改。 */
const DEMOLISH_SKILLS = ['冲车', '云梯', '投石轰击', '陷阵营', '土垒督战'];
const DEMOLISH_LEVEL_MAX = 29;

/** 是否为拆迁队（这类队伍在队伍查询 / 悬浮窗里都要去掉） */
function isDemolishTeam(team) {
  if (!team) return false;
  if (team.demolish === true) return true;
  const names = Array.isArray(team.skillNames)
    ? team.skillNames
    : (Array.isArray(team.skills) ? team.skills.map(s => (s && s.name) || s)
      : String(team.skillNames || '').split(','));
  if (names.some(n => DEMOLISH_SKILLS.some(d => String(n || '').indexOf(d) >= 0))) return true;
  const lv = Number(team.levelMax != null ? team.levelMax : team.level_max) || 0;
  return lv >= 1 && lv <= DEMOLISH_LEVEL_MAX;
}

/* 斯巴达判定（2026-12-02 用户口径）：不满三个人 —— 游戏下发的阵位兵种只报了两个
 * （或战报阵容只有两个武将），就是一队斯巴达，悬浮窗/点地默认不显示。
 * 为什么用「阵位数」而不是「武将数」：敌方 5028 不下发武将，兵种串是游戏明说的；
 * 阵位报 2 个 = 这队真的只有 2 人（1 人队同理），不是数据缺失（缺失是 0 个）。
 * 拿不到任何人数信息（0）时不判 —— 宁可多显示一队，也不能把数据不全的整队藏掉。 */
const SPARTAN_MAX_HEROES = 3;
function spartanOf(r) {
  if (!r) return false;
  if (r.spartan === true) return true;
  const seatN = Array.isArray(r.troopSeats) ? r.troopSeats.filter(s => {
    if (!s || typeof s !== 'object') return false;
    return !!(s.troopCode || s.code || s.troopName || s.troop || s.troopSystem);
  }).length : 0;
  const heroN = Array.isArray(r.heroes)
    ? r.heroes.filter(h => h && String(h.name || '').trim()).length : 0;
  const n = Math.max(seatN, heroN);
  return n > 0 && n < SPARTAN_MAX_HEROES;
}

/* 从 heroes 明细里抽「最高等级 / 战法名」给拆迁判定用。
   heroes 可能来自游戏下发（raw）、速度指纹（fingerprint）或兵种阵位推断（troop-seat）：
   战法名一律可信（带冲车就是拆迁），等级只在不是推断阵容时才拿来判。 */
function heroMaxLevel(list) {
  let mx = 0;
  for (const h of (Array.isArray(list) ? list : [])) {
    const lv = Number(h && h.level) || 0;
    if (lv > mx) mx = lv;
  }
  return mx;
}
function heroSkillNames(list) {
  const out = [];
  for (const h of (Array.isArray(list) ? list : [])) {
    const sk = Array.isArray(h && h.skills) ? h.skills : [];
    for (const s of sk) {
      const nm = String((s && s.name) || s || '').trim();
      if (nm && out.indexOf(nm) < 0) out.push(nm);
    }
  }
  return out;
}

/**
 * 在玩家战报库里挑阵容。返回 { team, confidence, note, candidates }
 * confidence: 'fingerprint' | 'troop-seat' | 'none'
 */
function pickRoster(t, roster) {
  const all = Array.isArray(roster) ? roster.filter(x => x && !isDemolishTeam(x)) : [];
  // mapTeams 会把「同一武将出现在多支队伍里」的旧阵容标 stale —— 那套阵容的武将
  // 已经被调到别的队了，拿它当候选只会制造并列。有新鲜阵容就只在新鲜里挑。
  const fresh = all.filter(x => {
    const hs = Array.isArray(x.heros) ? x.heros : [];
    return hs.length > 0 && !hs.some(h => h && h.stale);
  });
  const list = fresh.length ? fresh : all;
  const seats = seatList(t);
  const none = (note, candidates) => ({ team: null, confidence: 'none', note, candidates: candidates || 0 });
  if (!list.length) return none('该玩家没有战报阵容记录');

  // 1) 指纹（速度反查）优先，但必须与 5028 的兵种不冲突
  if (t.fpTeamKey) {
    const byKey = list.find(x => String(x.teamKey || '') === String(t.fpTeamKey));
    if (byKey) {
      const m = seatMatch(seats, byKey);
      if (!seats.length || m.conflict === 0) {
        return { team: byKey, confidence: 'fingerprint', note: '速度指纹匹配', candidates: 1 };
      }
      // 指纹说 A，兵种说是别的兵系 → 指纹作废，落到兵种匹配
    }
  }

  // 2) 没有可用兵种信息 → 不猜
  if (!seats.length) return none('游戏未下发武将，也缺阵位兵种');

  // 3) 逐阵位兵种匹配
  const scored = [];
  for (const team of list) {
    const m = seatMatch(seats, team);
    if (m.conflict > 0) continue;                       // 有阵位兵系对不上
    if (m.sysOk !== m.total) continue;                  // 必须每个有效阵位都对上
    if (m.count < m.total) continue;                    // 队伍人数不够，套不上
    scored.push({ team, exact: m.exact, sysOk: m.sysOk, total: m.total });
  }
  if (!scored.length) return none('没有阵位兵种完全吻合的阵容', 0);

  scored.sort((a, b) => {
    if (b.exact !== a.exact) return b.exact - a.exact;
    return String(b.team.updateTime || b.team.battleTime || '')
      .localeCompare(String(a.team.updateTime || a.team.battleTime || ''));
  });
  const top = scored[0];
  const tie = scored.filter(x => x.exact === top.exact);
  if (tie.length > 1) {
    // 同一兵种编队有多套（玩家常有好几支弓队）：分不清就老实说分不清
    return none('兵种吻合的有 ' + tie.length + ' 套，分不清是哪一套', tie.length);
  }
  return {
    team: top.team,
    confidence: 'troop-seat',
    note: top.exact > 0
      ? ('兵种阵位匹配 ' + top.exact + '/' + top.total + ' 位具体兵种一致')
      : ('兵种阵位匹配 ' + top.total + ' 位兵系一致'),
    candidates: 1,
  };
}

/**
 * 判定一支行军队伍的阵容，结果按 marchId 锁定，保证同一次点地/多次点地一致。
 * 锁定条件：同一支队伍（id 不变）+ 兵种串没变 + 30 分钟内。
 */
const ROSTER_LOCK_MS = 30 * 60 * 1000;
function judgeRoster(t, rosterOverride) {
  const roster = Array.isArray(rosterOverride) ? rosterOverride : rosterOf(t.player);
  const seats = seatList(t);
  const sig = [String(t.player || ''), (t.troopTypes || []).join('/'),
               seats.map(s => s.position + ':' + s.system + ':' + (s.name || '')).join('|')].join('~');
  const cached = t._rosterJudge;
  if (cached && cached.sig === sig && (Date.now() - cached.at) < ROSTER_LOCK_MS) {
    return Object.assign({}, cached, { roster });
  }
  const pick = pickRoster(t, roster);
  const judged = {
    sig, at: Date.now(),
    confidence: pick.confidence,
    note: pick.note,
    candidates: pick.candidates,
    teamKey: pick.team ? (pick.team.teamKey || null) : null,
    team: pick.team || null,
  };
  try { t._rosterJudge = judged; } catch (e) { /* ignore */ }
  return Object.assign({}, judged, { roster });
}

/** 兼容旧调用：返回挑中的阵容（无把握时 null） */
function rosterCandidate(t, roster) {
  const p = pickRoster(t, roster);
  return p.team || null;
}

/** player_team 里的一套阵容 → 弹窗/战场页可直接显示的 heroes（含战法/宝物）。 */
function heroesFromRoster(team, source) {
  const rs = Array.isArray(team && team.heros) ? team.heros : [];
  return rs.map(rh => ({
    name: rh.name || null,
    id: rh.id || null,
    level: rh.level == null ? null : rh.level,
    position: rh.pos || rh.position || null,
    troop: rh.troop || rh.troopSystem || null,
    troopSystem: rh.troopSystem || null,
    // 【2026-11-29】满兵数：守军判定（兵力档位/35000 城池线）要用总兵力。
    // player_team.heros 是 hero_codec 原生解码（fullSoldier）；normalizeTeamHeros
    // 形态则叫 soldierMax —— 两种来源都兼容。
    soldierMax: Number(rh && (rh.soldierMax != null ? rh.soldierMax : rh.fullSoldier)) || 0,
    skills: Array.isArray(rh.skills) ? rh.skills.map(s => ({
      slot: s.slot == null ? null : s.slot,
      name: s.name || null,
      level: s.level == null ? null : s.level,
      id: s.id || null
    })) : [],
    gear: rh.gear || '',
    from: source || '战报推测',
    skillSource: 'roster',
  }));
}

/* 悬浮窗队伍的守军判定（march_fp 的战报侧守军判定 garrisonSideOf 只管指纹库准入；
   这里是展示侧，判的是「点地看到的这支队伍」）。
   🔴【2026-12-03 事故修复】以前这里按「总兵力 > 35000 / 已知守军阵容 / 资源地守军标准 /
   驻守据点含四星及以下武将」四套判据剔队伍。四条全都要 heroes，而 heroes 只有**有玩家名**
   的队伍才拿得到（player_team / 战报 / 本机库阵容都按玩家名索引），NPC 守军根本没有名字，
   压根走不到这里 —— 这套「守军判定」实际上只杀玩家队伍：2026-12-02 的 gate_log 里
   land-garrison 拦截全是「驻守据点且含四星及以下武将」的真实玩家驻守队（星级 3/3、4/4/5…），
   用户看到的就是「悬浮窗显示不出来驻守信息」。
   现在只保留结构判据：无玩家名 + 无盟名 + 驻守 = 土地守军/NPC。
   有玩家名的队伍一律是玩家队伍，绝不按兵力/等级/星级剔（宁多显示一队，不吞用户军情）。 */
function displayHeroSig(heroes) {
  const parts = [];
  for (const h of (Array.isArray(heroes) ? heroes : [])) {
    const id = Number(h && h.id) || 0;
    if (!id) continue;
    const sk = ((h && h.skills) || [])
      .map(s => Number(s && s.id) || 0).filter(Boolean).sort((a, b) => a - b).join('.');
    parts.push(id + ':' + sk);
  }
  return parts.length ? parts.sort().join('|') : null;
}
function garrisonReasonOf(r) {
  if (!r) return null;
  const player = String(r.player || '').trim();
  const alliance = String(r.alliance || '').trim();
  if (player || alliance) return null;             // 有名字 = 玩家队伍，永不判守军
  // 据点里的无名驻守队也保留：增量帧漏玩家表时会「暂时无名」，那仍是玩家的驻守队。
  if (r.inPoint === true) return null;
  const st = String(r.state || '').toLowerCase();
  if (st === 'garrison' || r.stationary === true) {
    return '无名无盟的驻守队伍（土地守军/NPC）';
  }
  return null;
}

/** 盟名归一化（与 side_of.js 同一实现，保留本地别名给老代码用）。 */
const normUnionName = sideOfMod.normUnionName;

/**
 * 敌我判定：唯一实现已抽到 side_of.js（点地 / 行军列表 / 悬浮窗共用一份，
 * 避免两处漂移）。判定顺序见该文件头部注释 —— 核心是
 * **游戏实时盟名 > 成员名单 ID > 玩家名 > unionId**。
 * @returns 'ours' | 'enemy' | ''
 */
const sideOfTeam = sideOfMod.sideOfTeam;

/**
 * 核心匹配：某坐标上的队伍 + 战法补全。
 * @param {number} x 坐标 x
 * @param {number} y 坐标 y
 * @param {object} opts { includeRetreat:boolean 是否包含撤退, limit:number }
 * @returns {{x,y,wid,count,teams:[...],matchedAt}}
 */
function matchAt(x, y, opts) {
  const o = opts || {};
  const cx = Number(x), cy = Number(y);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) {
    return { x, y, count: 0, teams: [], error: '坐标无效' };
  }
  const key = cx + ',' + cy;
  const includeRetreat = o.includeRetreat === true;
  // 数据端点地时可能把「这一格属于哪个据点」一起报上来：据点表只给要塞中心/锚点，
  // 玩家点的往往是要塞占地的边角格，光靠坐标对不上，只能靠据点名认。
  const wantPoint = String(o.pointName == null ? '' : o.pointName).trim();
  // 【2026-11-29 只显示本格】同据点兜底整段撤掉：点 A 格就只列 A 格坐标精确
  // 对上的队伍。以前「据点名相同 + ≤3 格」会把整座要塞占地的队伍拉进来，
  // 用户看到的就是「点一块地冒出一个范围的队伍」。o.near / pointName 参数
  // 收下只为老客户端兼容，不再影响结果。
  // 【2026-11-29 恢复共享展示】5028 军情读取恢复全池（写入仍按上报者归属审计），
  // 不再按查看者 scope 过滤；默认筛掉土地守军/NPC 队伍（includeNpc=true 才显示）。
  const all = march.list({ includeNpc: o.includeNpc === true });   // 已刷新倒计时/状态
  // 【2026-11-29 敌我标记】队伍查询「分不清敌我」的根子：5028 广播本来就是
  // 敌我混在一份军情里（这正是战场监控的价值），但增量帧经常不带玩家表，
  // alliance 名一丢，悬浮窗/面板上就只剩玩家名，看不出是敌是友。
  // 现在三条硬证据判「我方」，从硬到软：
  //   ① 队伍主角色ID / 玩家名 ∈ 本盟成员名单（team_user 最新快照 + alliance_members）；
  //   ② 队伍主的 unionId（5028 玩家表）∈ 查看者盟登记的游戏 union_id（含合并家族）；
  //   ③ alliance 名与查看者盟的登记名/游戏名吻合（含前后缀包含，复用 matchesUnion）。
  // 有证据但都对不上 → 敌方；什么证据都没有 → 空串（不猜）。
  // 无盟查看者（个人 scope）不标——服务端不知道他自己的 unionId，宁可不给。
  let ownUnions = null, ownScope = null, ownNames = null, ownMembers = null;
  const scopeAid = Number(o.scope && o.scope.aid) || 0;
  if (scopeAid > 0) {
    try { ownUnions = (allianceScope.familyUnionIds(scopeAid) || []).map(String); } catch (e) { ownUnions = []; }
    try { ownScope = allianceScope.scopeOf(scopeAid); } catch (e) { ownScope = null; }
    // 【2026-12-03】成员名单优先：roleId/玩家名命中即我方，不依赖游戏有没有下发 union_id。
    try { ownMembers = allianceScope.memberIndex(scopeAid); } catch (e) { ownMembers = null; }
    // 【2026-12-02】allianceScope 没登记过（新盟 / 刚改名 / 该盟只在 alliances 表里）
    // 时，从表里直接取登记名兜底 —— 与 march.scopeMarches 同口径，否则「隐藏我方」
    // 会因为「查不到本盟名字」整个失效。
    try {
      if (!ownScope || !((ownScope.names || []).length)) {
        const rows = db.q.all('SELECT name, game_union_name FROM alliances WHERE id = ? OR data_root_id = ?',
          [scopeAid, scopeAid]) || [];
        const names = [];
        rows.forEach(r => [r.name, r.game_union_name].forEach(v => {
          const s = String(v || '').trim();
          if (s.length >= 2 && names.indexOf(s) < 0) names.push(s);
        }));
        if (names.length) ownNames = names;
      }
    } catch (e) { ownNames = null; }
  }
  const SIDE_LABELS = { ours: '我方', enemy: '敌方' };
  const sideOf = (t) => sideOfTeam(t, ownScope, ownUnions, ownNames, ownMembers);
  // 【2026-11-27】同一支队伍只认「最后收到」的那条。
  // 13A4 的 marchId 前缀每趟行军都会变，同一支队伍来回走几趟就在内存里留下多条
  // 记录，点开它待过的任意一格都会把它们全列出来 —— 用户看到的就是「这块地明明
  // 只有一队在赶来，左边却提示一堆队伍」。
  // 取「最后收到」而不是「到达时间最晚」：ts 是到达时刻（在途队伍是未来时间），
  // 拿它排序会把还没到的老记录排到最前，反而选错。
  const byTeam = new Map();
  for (const t of all) {
    const tk = teamKeyOf(t);
    if (!tk) { byTeam.set('#id:' + t.id, { t, at: Number(t.updatedAt || 0) || Number(t.ts || 0) }); continue; }
    const at = Number(t.updatedAt || 0) || Number(t.ts || 0);
    const prev = byTeam.get(tk);
    if (!prev) byTeam.set(tk, { t, at });
    else if (at >= prev.at) { prev.t = t; prev.at = at; }
  }
  const pool = [];
  for (const v of byTeam.values()) pool.push(v.t);
  const hits = [];
  for (const t of pool) {
    const st = String(t.state || '').toLowerCase();
    const status = String(t.status || '').toLowerCase();
    // 驻守/待命/停留（13A4 状态码 5/6/7）：队伍就站在这一格上，是最该优先展示的
    // 军情。以前 from/to/anchor 三个坐标相同，dir 会被判成 "to"（正在赶来），
    // 悬浮窗里一支驻守队看着像还在路上 —— 这是「缺少驻守信息」的直接原因。
    const stationary = st === 'garrison' || t.stationary === true;
    // 撤退（13A4 状态码 4，真实帧 229/229 都是 anchor==to）：to 是它要回去的驻地，
    // from 才是它此刻站着的那一格。
    const retreating = st === 'retreat' || status === 'returned';
    let dir = '';
    if (stationary) {
      // 只在「当前所在地」认驻守：from==to 时两个都一样；万一游戏给了不同的两个
      // 坐标（出发地 → 停留地），只有停留地（to）算站在这儿，别把出发地也说成驻守。
      const toK = coordKey(t.toCoord);
      const fromK = coordKey(t.fromCoord);
      const ancK = coordKey(t.anchorCoord);
      if (toK === key) dir = 'garrison';
      else if (!toK && fromK === key) dir = 'garrison';
      // 【2026-11-27】要塞驻守帧常常只给锚点（from/to 为空），以前这里不认 anchor，
      // 于是「点要塞里的队伍」什么都查不到。锚点只在 to/from 都缺时兜底，不改变原口径。
      else if (!toK && !fromK && ancK === key) dir = 'garrison';
      // 【2026-11-29 只显示本格】原「同据点 ≤3 格兜底」已按用户要求撤掉：
      // 点一块地只看这一格，别把整个据点占地的队伍都拉进来。
    } else if (retreating) {
      // 【2026-11-27】以前这里整条 `continue` 掉了 —— 于是队伍一从「停留」转成
      // 「撤退」，用户点它刚站过的地块（往往就是那块刚被敌方占领的地）就什么都
      // 看不到，看着像「停留的队伍不显示」。现在保留在 from（它所在格）并标
      // 「正在撤离」，只丢掉 to（那是回程驻地，不能算「正在赶来」）。
      if (coordKey(t.fromCoord) !== key) continue;
      if (!includeRetreat && status === 'returned') continue;  // 已经回到驻地，这格上确实没人了
      dir = 'leave';
    } else {
      const toK = coordKey(t.toCoord);
      if (toK === key) {
        // 倒计时走完却还没等到后续的「停留/驻守」帧（数据端漏帧很常见）：
        // 这队确实已经站在这一格了，不能再写「正在赶来」，否则点开一块地会看到
        // 一串早就到了的「在路上」，也是「多余队伍」的来源之一。
        const done = status === 'arrived' || (t.remainSec != null && Number(t.remainSec) <= 0);
        dir = done ? 'arrived' : 'to';
      } else if (coordKey(t.fromCoord) === key) dir = 'from';
      // 【2026-11-28】anchor（锚点＝上一站/驻地）不再算「在这一格」：
      // 点到的格子跟这支队伍没有关系，列出来只是噪音。
    }
    if (!dir) continue;
    hits.push({ t, dir, near: false });
  }
  const nearUsed = hits.some(h => h.near === true);
  // 排序：本格驻守 → 同据点驻守 → 已到达 → 正在赶来(to) → 从此出发(from) → 正在撤离(leave)；
  // 再按剩余时间短的优先。同据点排在本格之后：差一格对指挥判断是两回事。
  const rank = { garrison: 0, arrived: 1, to: 2, from: 3, leave: 4 };
  hits.sort((a, b) => {
    const ra = (rank[a.dir] == null ? 9 : rank[a.dir]) + (a.near ? 0.5 : 0);
    const rb = (rank[b.dir] == null ? 9 : rank[b.dir]) + (b.near ? 0.5 : 0);
    if (ra !== rb) return ra - rb;
    return (Number(a.t.remainSec) || 1e9) - (Number(b.t.remainSec) || 1e9);
  });
  const limit = Math.max(1, Math.min(20, Number(o.limit) || 8));
  const mapped = hits.map(({ t, dir, near }) => {
    const side = sideOf(t);
    const roster = rosterOf(t.player);
    const rawHeroes = Array.isArray(t.heroes) ? t.heroes : [];
    let heroes = [];
    let rosterGuess = [];       // 兵种推出来的阵容：只备查，不默认显示
    let rosterFrom = null;
    let rosterConfidence = 'none';
    let rosterNote = '';
    if (!isFakeRoster(rawHeroes)) {
      // 5028 真给了可读武将名（己方队伍常见）：以它为准，只按名字补战法/宝物
      heroes = rawHeroes.map(h => enrichHero(h, roster));
      rosterConfidence = 'raw';
      rosterNote = '游戏下发';
    } else {
      // 敌方队伍游戏不下发武将（卡牌串为空 / 101xxx 卡牌ID），只能按兵种阵位推断。
      // 【2026-11-28】推断结果不再当 heroes 显示：同一兵系往往有好几套阵容，
      // 猜错了用户看到的就是「队伍明明是斯巴达，面板却写曹彰」。现在只给兵种三元组
      // （轻骑兵/轻骑兵/重骑兵 或 骑/骑/骑），推测阵容放 rosterGuess 里备用，
      // 前端默认不显示 —— 宁可少一条武将，也不给错的。
      const jr = judgeRoster(t);
      rosterConfidence = jr.confidence;
      rosterNote = jr.note || '';
      if (jr.team && jr.confidence === 'fingerprint') {
        heroes = heroesFromRoster(jr.team, '指纹匹配');
        rosterFrom = jr.teamKey || null;
      } else if (jr.team) {
        rosterGuess = heroesFromRoster(jr.team, '兵种推测');
        rosterFrom = jr.teamKey || null;
        /* 【2026-12-01 用户反馈修复】兵种阵位「唯一命中」也当阵容下发。
           以前这里只塞 rosterGuess —— 而三个客户端（安卓悬浮窗 Kotlin、数据端
           Python、壳层 shell.html）从来只读 heroes、不读 rosterGuess，于是
           兵种阵位匹配出来的阵容永远显示不出来，用户看到的就是「只能匹配到兵种」。
           不瞎猜的前提没变：pickRoster 只在「唯一最优」时返回 team，同一兵系
           多套并列一律返回 none（那时仍然只显示兵种）。
           前端会按 rosterConfidence='troop-seat' 标「阵容按兵种阵位匹配」，
           与「游戏下发 / 速度指纹」区分开。 */
        heroes = heroesFromRoster(jr.team, '兵种阵位推断');
      }
    }
    const seats = seatList(t);
    const tt = troopTuple(t);
    /* 【2026-12-01】专属兵种反推武将：敌方卡牌串恒空，但阵位兵种是游戏下发的。
       白衣死士→司马懿、西凉铁骑→马超、木牛流马→姜维、象兵→木鹿大王 这类
       「全服只有一个武将能带」的兵种，等于把该阵位的武将也确定了。
       藤甲兵（3 人）只给候选。前端必须标「兵种推断」，不能当成真实阵容。 */
    let heroHints = [];
    try { heroHints = troopDict.seatHints(t.troopSeats || []); } catch (e) { heroHints = []; }
    return {
      id: t.id,
      player: t.player || null,
      alliance: t.alliance || null,
      // 【2026-11-29 敌我标记】ours=我方 / enemy=敌方 / ''=证据不足不猜。
      // sideLabel 是现成中文，老客户端直接拼；新客户端可用 side 判断颜色。
      side,
      sideLabel: SIDE_LABELS[side] || '',
      unionId: t.unionId || '',
      // 【2026-12-03】角色ID 一并下发：客户端「隐藏我方」可以按成员名单自己核对，
      // 不必只依赖服务端的 side（个人查询源根本不连服务端）。
      roleId: t.roleId || '',
      dir,
      // 同据点（要塞占地的另一格）必须写清楚，不能冒充「本格驻守」
      dirLabel: near ? SAME_POINT_LABEL : (DIR_LABELS[dir] || dir),
      near: near === true,
      state: t.state || null,
      // 这几个字段以前直接传 null。老安装包的悬浮窗用的是 JSONObject.getString()，
      // 遇到 JSON null 会变成字符串 "null" 原样打在面板上（用户看到「· null ·」）。
      // 统一给空串，新旧客户端都不会再出现 null 字样。
      stateLabel: t.stateLabel || STATE_LABEL_FALLBACK[String(t.state || '').toLowerCase()] || '',
      stateDetail: t.stateDetail || '',        // 驻守 / 待命 / 停留（13A4 状态码细分）
      stationary: t.stationary === true || String(t.state || '') === 'garrison',
      status: t.status || null,
      teamType: t.teamType || null,
      fromCoord: t.fromCoord || null,
      toCoord: t.toCoord || null,
      arriveAt: t.arriveAt || null,
      remainSec: t.remainSec == null ? null : t.remainSec,
      // 驻守队在哪座要塞/建筑里（13A2 场景缓存 + 13A4 据点表[14] 对齐的结果）
      // 同样不用 null：老客户端会把 JSON null 打成 "null" 显示在队伍后面。
      pointName: t.pointName || '',
      pointType: t.pointType == null ? null : t.pointType,
      pointCoord: t.pointCoord || '',
      inPoint: t.inPoint === true,
      heroes,
      /* 【2026-12-01】拆迁判定与角标：战法列 + 最高等级。前端（含安卓悬浮窗）
         直接读这两个字段就能判「是不是拆迁队」，不用自己再解析 heroes。
         【2026-12-02】再加 demolish / spartan 两个布尔标记 —— 客户端不要各算各的，
         服务端判一致，悬浮窗、通知、点地面板才不会出现「这边滤了那边还在弹」。 */
      skillNames: heroSkillNames(heroes.length ? heroes : rawHeroes),
      levelMax: heroMaxLevel(heroes.length ? heroes : rawHeroes),
      demolish: isDemolishTeam({
        skillNames: heroSkillNames(heroes.length ? heroes : rawHeroes),
        levelMax: heroMaxLevel(heroes.length ? heroes : rawHeroes),
      }),
      // 不满三人 = 斯巴达（阵位兵种只报两个 / 阵容只有两个武将）
      spartan: (function () {
        const seatN = seatList(t).length;
        const heroN = (heroes.length ? heroes : rawHeroes)
          .filter(h => h && String(h.name || '').trim()).length;
        const n = Math.max(seatN, heroN);
        return n > 0 && n < SPARTAN_MAX_HEROES;
      })(),
      rosterGuess,
      rosterFrom,
      // 阵容可信度：raw=游戏下发 / fingerprint=速度指纹 / troop-seat=兵种阵位推测 / none=判不出
      rosterConfidence,
      rosterNote,
      troopTypes: t.troopTypes || [],
      troopSeats: t.troopSeats || [],
      // 阵位兵种三元组：前端直接写成 (骑/骑/骑) 或 (轻骑兵/轻骑兵/重骑兵)
      troopSlots: tt.troopSlots,
      troopSlotText: tt.troopSlotText,
      // 专属兵种反推出来的武将（[{position, troop, heroes, exclusive, label}]）
      heroHints,
      // 一句人话的阵位兵种（带阵位名），行军监控/战报页还在用
      troopSeatText: seats.map(s => (s.position || '') + (s.label || s.name || (s.system + '兵'))).join(' / ')
    };
  });
  /* 【2026-11-29 用户口径】展示层过滤（先过滤再截断，避免守军占掉 limit 名额）：
     ① excludeOurs：运算视角我方队伍整个剔除（悬浮窗/点地只看敌方动向）；
     ② excludeGarrison（默认开）：按用户守军标准剔除（garrisonReasonOf）；
     ③ excludeDemolish（默认开）：拆迁队整支剔除（冲车/云梯/投石轰击/陷阵营/土垒督战，
        或等级 1~29）。判定与队伍查询同一套口径，见 isDemolishTeam。
     ④ excludeSparta（默认开，2026-12-02）：不满三人的队伍判为斯巴达，同样剔除
        （兵种只报两个 = 1~2 人队，点地看它没有指挥价值）。
     includeNpc=true 时跳过守军剔除 —— 调试/想看完整名单时用。
     被剔除的数量放在 demolishHidden / spartanHidden 里回给前端，面板可以写
     「已隐藏 N 支拆迁队 / M 支斯巴达」，否则用户点一块有队伍的地却显示「无队伍」，
     会以为数据没抓到。 */
  let demolishHidden = 0;
  let spartanHidden = 0;
  const teams = mapped.filter(r => {
    if (o.excludeOurs === true && r.side === 'ours') return false;
    if (o.excludeGarrison !== false && o.includeNpc !== true) {
      const gr = garrisonReasonOf(r);
      if (gr) {
        db.logGate && db.logGate({
          clientId: 'land/teams', kind: 'land-garrison', decision: 'reject',
          reason: gr, members: (r.heroes || []).length,
        });
        return false;
      }
    }
    if (o.excludeDemolish !== false && r.demolish === true) {
      demolishHidden++;
      return false;
    }
    if (o.excludeSparta !== false && r.spartan === true) {
      spartanHidden++;
      return false;
    }
    return true;
  }).slice(0, limit);
  return {
    x: cx, y: cy, wid: cx * 10000 + cy, count: teams.length, teams,
    demolishHidden,
    spartanHidden,
    near: nearUsed,
    pointName: wantPoint || (teams[0] && teams[0].near ? (teams[0].pointName || '') : ''),
    matchedAt: new Date().toISOString(),
  };
}

/**
 * 【2026-12-02】请求参数布尔归一化。
 * 老客户端 / 网页表单会传 "false"、0、"0" 这类字符串，用 `v !== false` 判断会把
 * 「用户关掉的开关」当成开着（"false" !== false → true），表现为「过滤关不掉」；
 * 反过来 `v === true` 又会把 "true" 当成没开，表现为「过滤开不了」。
 * 两种都必须归一化，否则开关只在一端有效。
 */
function boolOf(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return dflt;
}

// POST /api/platform/land/teams  body: {x, y, includeRetreat, pointName, pointCoord, near, includeNpc}
// 【2026-11-29】点地面板恢复全池共享（不再按查看者过滤）；默认筛掉土地守军/NPC 队伍；
// 只显示本格（不再拉同据点/附近格的队伍）。
router.post('/land/teams', requireAuth, (req, res) => {
  const b = req.body || {};
  const out = matchAt(b.x, b.y, {
    // 🔴【2026-12-02】敌我判定必须知道「查看者是谁」：
    // 以前这里没传 scope，matchAt 里 ownScope 恒 null → sideOf 一律返回 ''，
    // 于是 excludeOurs 的 `r.side === 'ours'` 永远不成立，悬浮窗「隐藏我方队伍」
    // 开了也照样显示队友。scope 只能由服务端从登录态解析，客户端传的不认。
    scope: march.scopeOfUser(req.user),
    includeRetreat: boolOf(b.includeRetreat, false),
    limit: b.limit,
    pointName: b.pointName,
    pointCoord: b.pointCoord,
    near: boolOf(b.near, false),
    includeNpc: boolOf(b.includeNpc, false),
    // 【2026-11-29】excludeOurs=true：悬浮窗剔除运算视角我方队伍；
    // excludeGarrison 默认开（守军标准判定），includeNpc=true 时整体放宽；
    // 【2026-12-01】excludeDemolish 默认开（拆迁队整支剔除），includeDemolish=true 可看全量
    excludeOurs: boolOf(b.excludeOurs, false),
    excludeGarrison: boolOf(b.excludeGarrison, true),
    excludeDemolish: boolOf(b.includeDemolish, false) ? false : boolOf(b.excludeDemolish, true),
    // 【2026-12-02】斯巴达（不满三人）默认也剔除；includeSparta=true 可看全量
    excludeSparta: boolOf(b.includeSparta, false) ? false : boolOf(b.excludeSparta, true),
  });
  if (out.error) return res.status(400).json({ ok: false, error: out.error });
  res.json(Object.assign({ ok: true }, out));
});

// GET 版本便于调试/自检：?x=&y=&pointName=&near=1&includeNpc=1&excludeOurs=1
router.get('/land/teams', requireAuth, (req, res) => {
  const q = req.query || {};
  const out = matchAt(q.x, q.y, {
    scope: march.scopeOfUser(req.user),   // 同上：不传 scope 就判不出敌我
    includeRetreat: boolOf(q.includeRetreat, false), limit: q.limit,
    pointName: q.pointName, pointCoord: q.pointCoord,
    near: boolOf(q.near, false),
    includeNpc: boolOf(q.includeNpc, false),
    excludeOurs: boolOf(q.excludeOurs, false),
    excludeGarrison: boolOf(q.excludeGarrison, true),
    excludeDemolish: boolOf(q.includeDemolish, false) ? false : boolOf(q.excludeDemolish, true),
    excludeSparta: boolOf(q.includeSparta, false) ? false : boolOf(q.excludeSparta, true),
  });
  if (out.error) return res.status(400).json({ ok: false, error: out.error });
  res.json(Object.assign({ ok: true }, out));
});

module.exports = {
  router, matchAt, enrichHero, rosterOf, isFakeRoster, rosterCandidate, heroesFromRoster,
  pickRoster, judgeRoster, seatList, seatMatch, isDemolishTeam, teamKeyOf, troopTuple,
  garrisonReasonOf, displayHeroSig, spartanOf, SPARTAN_MAX_HEROES, DEMOLISH_SKILLS,
  boolOf, sideOfTeam,
};
