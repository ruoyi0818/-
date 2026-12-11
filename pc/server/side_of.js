// -*- coding: utf-8 -*-
/**
 * side_of.js — 敌我判定唯一实现（服务端三处 + 自测共用）
 * ================================================================
 * 调用方：land_push.matchAt（点地）、march.scopeMarches（行军列表/悬浮窗）。
 *
 * 🔴【2026-12-03 第二轮事故：同服/跨服同名敌人被隐藏】
 * 上一版把「角色ID ∈ 成员名单 → 我方」放在最前面，职业上没错，但真实数据里
 * **5028 行军行几乎不带角色ID**（线上 march_team_fp 3357 支队伍 role_id 全空），
 * 于是实际生效的只有「玩家名 ∈ 名单」这一条，而它极不可靠：
 *   · 名单是快照，人会转盟 —— 10:11 在本盟、13:11 已经去敌对盟的人，名字仍在名单里；
 *   · 名字跨服重名 —— 本服「听雨丨十八」与别服「听雨丨飞地盟」的「听雨丨十八」同名。
 * 用真实数据回归：3357 支队伍里 805 支（24%）盟名明确是外盟，却被名字判成「我方」，
 * 「隐藏我方」把它们一起隐藏 —— 用户看到的就是「所有敌人都被当成我方」。
 *
 * 现在的顺序（关键：**游戏实时下发的盟名 > 静态名单**）：
 *   ① 队伍带盟名，且本盟有登记名（scope.names / alliances 兜底名）→ 盟名能判定，
 *      命中即我方、不命中即敌方，**到此为止**（不再让名字/unionId 推翻它）。
 *      理由：盟名是「这一刻属于哪个盟」的实时事实，名单只是某时刻的快照。
 *   ② 盟名缺失（增量帧常有）→ 才退回：角色ID ∈ 名单 > 玩家名 ∈ 名单 > unionId 命中。
 *   ③ 有证据都对不上 → 敌方。
 *   ④ 什么证据都没有 → 空串（不猜）。
 *
 * 冲突一律「倾向显示」：判不出 / 证据互相矛盾时给敌方或空串，绝不给「我方」，
 * 因为漏显示一个敌人比多显示一个队友危险得多（用户口径也是这个）。
 */
'use strict';

const allianceScope = require('./alliance_scope');

/** 盟名归一化：去掉「丨｜」这类装饰符与空白，繁体「漢」并到简体「汉」。 */
function normUnionName(s) {
  return String(s || '').replace(/[丨|｜\s\u3000]/g, '').replace(/^漢/, '汉').toLowerCase();
}

/**
 * 这个盟名是不是「我们的盟」（含合并家族）。
 * 双保险：先用 allianceScope.matchesUnion（scope 已按区服过滤过别服撞号盟名），
 * 再用 scope.names + 兜底名做一次带长度门槛的包含匹配。
 */
function unionNameIsOurs(al, ownScope, scopeNames, extra) {
  if (!al) return false;
  if (ownScope) {
    try { if (allianceScope.matchesUnion(ownScope, al)) return true; } catch (e) { /* 走下面 */ }
  }
  const na = normUnionName(al);
  if (!na) return false;
  const cand = (Array.isArray(scopeNames) ? scopeNames : []).concat(Array.isArray(extra) ? extra : []);
  for (const n of cand) {
    const nn = normUnionName(n);
    if (!nn || nn.length < 2) continue;
    if (na === nn) return true;
    // 双向包含只允许「双方都 ≥3 字」：避免「战」「倾」这种短名把不相干的盟认成自家
    if (na.length >= 3 && nn.length >= 3 && (na.indexOf(nn) >= 0 || nn.indexOf(na) >= 0)) return true;
  }
  return false;
}

/**
 * @param t         队伍行（unionId / alliance / roleId / player）
 * @param ownScope  alliance_scope.scopeOf(aid)（names / zones），可为 null
 * @param ownUnions 本盟（含家族）登记的游戏 union_id 列表
 * @param ownNames  allianceScope 没登记时的兜底盟名（alliances 表直查）
 * @param ownMembers allianceScope.memberIndex：{ ids:Set<角色ID>, names:Set<归一化名>, size }
 * @returns 'ours' | 'enemy' | ''
 */
function sideOfTeam(t, ownScope, ownUnions, ownNames, ownMembers) {
  const uid = String((t && t.unionId) || '').trim();
  const al = String((t && t.alliance) || '').trim();
  const rid = String((t && t.roleId) == null ? '' : (t && t.roleId)).replace(/\D/g, '');
  const player = String((t && t.player) || '').trim();
  const unions = Array.isArray(ownUnions) ? ownUnions.map(String) : [];
  const scopeNames = (ownScope && Array.isArray(ownScope.names)) ? ownScope.names : [];
  const extra = Array.isArray(ownNames) ? ownNames : [];
  const members = ownMembers || null;
  const mIds = members && members.ids instanceof Set ? members.ids : null;
  const mNames = members && members.names instanceof Set ? members.names : null;
  const known = unions.length > 0 || scopeNames.length > 0 || extra.length > 0
    || (members && Number(members.size) > 0);
  if (!known) return '';                       // 完全不知道查看者是谁：不猜

  // ① 盟名优先（实时归属）。能判定就定死，不再让名字/unionId 覆盖。
  if (al && (scopeNames.length > 0 || extra.length > 0)) {
    return unionNameIsOurs(al, ownScope, scopeNames, extra) ? 'ours' : 'enemy';
  }

  // ② 盟名缺失：角色ID（最硬）→ 玩家名（弱）→ unionId（撞号风险，最后）
  if (mIds && rid && mIds.has(rid)) return 'ours';
  if (mNames && player) {
    let pn = '';
    try { pn = allianceScope.norm(player); } catch (e) { pn = normUnionName(player); }
    if (pn && pn.length >= 2 && mNames.has(pn)) return 'ours';
  }
  if (uid && unions.indexOf(uid) >= 0) return 'ours';

  // ③ 有证据但都对不上 → 敌方
  if (uid || rid || player) return 'enemy';
  return '';
}

/**
 * 给调用方组装判定上下文（scope / unionIds / 兜底名 / 成员索引）。
 * 点地一次要判十几支队伍，scopeOf/memberIndex 内部都有缓存，这里只是省重复 try。
 */
function contextOf(aid, deps) {
  const a = Number(aid) || 0;
  const out = { aid: a, ownScope: null, ownUnions: [], ownNames: [], ownMembers: null };
  if (!a) return out;
  const D = deps || {};
  const AS = D.allianceScope || allianceScope;
  try { out.ownUnions = (AS.familyUnionIds(a) || []).map(String); } catch (e) { out.ownUnions = []; }
  try { out.ownScope = AS.scopeOf(a); } catch (e) { out.ownScope = null; }
  try { out.ownMembers = AS.memberIndex(a); } catch (e) { out.ownMembers = null; }
  // allianceScope 没登记过（新盟 / 刚改名）时，从 alliances 表直接取登记名兜底，
  // 否则「隐藏我方」会因为「查不到本盟名字」整个失效。
  if (!out.ownScope || !((out.ownScope.names || []).length)) {
    try {
      const db = D.db || require('./db');
      const rows = db.q.all('SELECT name, game_union_name FROM alliances WHERE id = ? OR data_root_id = ?',
        [a, a]) || [];
      const names = [];
      rows.forEach(r => [r.name, r.game_union_name].forEach(v => {
        const s = String(v || '').trim();
        if (s.length >= 2 && names.indexOf(s) < 0) names.push(s);
      }));
      if (names.length) out.ownNames = names;
    } catch (e) { out.ownNames = []; }
  }
  return out;
}

module.exports = { sideOfTeam, unionNameIsOurs, normUnionName, contextOf };
