'use strict';
/**
 * 成员快照选片规则 —— 全站唯一实现（2026-12-03）。
 *
 * 🔴 事故背景：12-03 11:40 某盟库出现一份 534 人的快照，里面是「自家 186 +
 * 另一个区服 348」（union_id 都是 #1007，跨服撞号，闸门按 union_id 放行）。
 * 读侧一律 `MAX(snap_date)`，于是成员页把两个服的人显示成同一个盟（用户：
 * 「把所有人都放在一个盟里」），memberIndex 也吃进那 348 个**别服角色ID**，
 * 而角色ID 每服各自递增 —— 撞号后敌我判定把大批敌人判成「我方」，
 * 悬浮窗「隐藏我方」就把敌方一起隐藏了。
 *
 * 规则（两条都要满足）：
 *   ① 人数必须 ≤ 游戏单盟上限（380）：超了就是多服/多盟混合名单，永远不碰；
 *   ② 必须是「抓完整」的那一份：人数 ≥ 最干净快照的 60%。
 *      一次抓取是分帧写入的，刚开的快照只有几十行 —— 如果直接取最新，
 *      点地/成员页会瞬间只剩几十个人，敌我判定全变「判不出」。
 *
 * 返回 '' 表示没有可用快照（调用方自己决定退回 MAX 还是不判）。
 */
const CAP = 380;

function pickSnapDate(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const clean = [];
  for (const r of list) {
    const d = String((r && (r.d || r.snap_date || r.date)) || '').trim();
    const n = Number(r && (r.n != null ? r.n : r.count)) || 0;
    if (!d || n <= 0 || n > CAP) continue;
    clean.push({ d, n });
  }
  if (!clean.length) return '';
  // 输入按 snap_date 倒序（SQL 里 ORDER BY snap_date DESC），保持「新→旧」
  let maxN = 0;
  for (const c of clean) if (c.n > maxN) maxN = c.n;
  // 🔴 2026-12-03 晚：门槛 0.6 → 0.85。
  // 事故：X0108 22:00 抓到 380 人（完整），22:09 又落了一份 244 人的**中间态**
  // （数据端分帧写入，抓一半就断开）。244/380 = 64% > 60%，于是「最新且合格」
  // 选中了 244 那份，成员页瞬间少 136 人 —— 用户反馈「还是抓不到成员」。
  // 分帧写入必然产生中间态，读侧必须能识别：只有接近历史最大人数的那份才算抓完。
  const fitAt = Math.max(1, Math.floor(maxN * 0.85));
  for (const c of clean) if (c.n >= fitAt) return c.d;
  // 🔴 找不到合格快照时也不能退回「最新」——最新恰恰最可能是中间态。
  // 退而求其次选**人数最多**的那份（它至少是一份抓完的名单）。
  let best = clean[0];
  for (const c of clean) if (c.n > best.n) best = c;
  return best.d;
}

/** 单条快照是否「可用」（人数合规）。 */
function isClean(n) {
  const v = Number(n) || 0;
  return v > 0 && v <= CAP;
}

/** 合规快照列表（新→旧），最多 limit 份。 */
function cleanList(rows, limit) {
  const list = Array.isArray(rows) ? rows : [];
  const all = [];
  for (const r of list) {
    const d = String((r && (r.d || r.snap_date || r.date)) || '').trim();
    const n = Number(r && (r.n != null ? r.n : r.count)) || 0;
    if (!d || !isClean(n)) continue;
    all.push({ d, n });
  }
  if (!all.length) return [];
  // 分帧写入的残缺快照（例如刚抓到 1 行）不能当"一份完整名单"参与投票，
  // 否则它会把所有真成员的出现率拉到 50% 以下，投票结果变成空名单。
  let maxN = 0;
  for (const c of all) if (c.n > maxN) maxN = c.n;
  const fitAt = Math.max(1, Math.floor(maxN * 0.6));
  const out = [];
  for (const c of all) {
    if (c.n < fitAt) continue;
    out.push(c);
    if (out.length >= (limit || 12)) break;
  }
  return out;
}

function digits(v) { return String(v == null ? '' : v).replace(/\D/g, ''); }
function normName(v) {
  return String(v == null ? '' : v).replace(/[\s\u3000]/g, '')
    .replace(/[|｜丨·・.。,，、;；:：\-—_~!！?？'"'"`()（）\[\]【】<>《》]/g, '').toLowerCase();
}

/**
 * 可信快照 + 可信成员集合（跨快照投票）—— 2026-12-03 第二轮事故后新增。
 *
 * 🔴 为什么光有「人数 ≤380」不够：X0108 实测有两份 368/378 人的快照，
 * 10:10 那份 360/378 是自家队伍（干净），10:11 那份只有 177 是自家，
 * 另外 129 人挂着「蜀丨剑指中原」、27 人挂着「听雨丨飞地盟」—— 一份**跨盟混抓**
 * 的名单，人数照样在 380 以内。按人数判干净就会选中它，于是：
 *   · 成员页把人按错误的盟显示（用户：「把所有人都放在一个盟里」）；
 *   · memberIndex 吃进敌盟角色ID，敌我判定把敌人判成我方，「隐藏我方」连敌人一起隐藏。
 *
 * 判据换成「跨快照投票」：真成员会在多数完整快照里出现，混进来的人只出现一两次。
 *   ① 只取合规快照（≤380 且 ≥最干净 60%），最多 10 份；
 *   ② 统计每个角色ID / 名字出现的**份数**；
 *   ③ 出现份数 ≥ max(2, 份数×50%) 才算可信成员（只有 1 份快照时全收，无从投票）；
 *   ④ 展示用的快照选「覆盖可信成员最多」的那一份（平手取较新）。
 * 副作用是刚入盟的新人（只在最新一份里）不进名单 —— 那只是「判不出」，不会被误隐藏。
 *
 * @param rows     [{d,n}] 按 snap_date 倒序
 * @param loadRows (date) => [{name, role_id}] 该快照的全部成员行（同步返回）
 * @param opts     { limit, minFrac }
 * @returns {date, ids:Set, names:Set, snaps:number, kept:number, total:number, enough:boolean}
 */
function pickTrustedSnap(rows, loadRows, opts) {
  const o = opts || {};
  const cleans = cleanList(rows, o.limit || 10);
  const empty = { date: '', ids: new Set(), names: new Set(), snaps: 0, kept: 0, total: 0, enough: false };
  if (!cleans.length) return empty;
  // 少于 3 份完整快照时投票没有统计意义（2 份里任何一边缺一个人就会被判"不稳定"），
  // 直接取最新一份 —— 这时候"人数合规 + 抓完整"已经是能做到的最好判断。
  if (cleans.length < 3 || typeof loadRows !== 'function') {
    const one = cleans[0];
    let list = [];
    try { list = loadRows(one.d) || []; } catch (e) { list = []; }
    const ids = new Set(), names = new Set();
    for (const r of list) {
      const rid = digits(r && r.role_id); if (rid) ids.add(rid);
      const nm = normName(r && r.name); if (nm.length >= 2) names.add(nm);
    }
    return { date: one.d, ids, names, snaps: 1, kept: ids.size, total: ids.size, enough: false };
  }

  const cntId = new Map(), cntName = new Map(), perSnap = [];
  for (const c of cleans) {
    let list = [];
    try { list = loadRows(c.d) || []; } catch (e) { list = []; }
    const seenId = new Set(), seenName = new Set();
    for (const r of list) {
      const rid = digits(r && r.role_id);
      if (rid && !seenId.has(rid)) { seenId.add(rid); cntId.set(rid, (cntId.get(rid) || 0) + 1); }
      const nm = normName(r && r.name);
      if (nm.length >= 2 && !seenName.has(nm)) { seenName.add(nm); cntName.set(nm, (cntName.get(nm) || 0) + 1); }
    }
    perSnap.push({ d: c.d, ids: seenId, n: c.n });
  }
  const total = cleans.length;
  const minCnt = Math.max(2, Math.ceil(total * (o.minFrac == null ? 0.5 : o.minFrac)));
  const ids = new Set(), names = new Set();
  for (const [k, v] of cntId) if (v >= minCnt) ids.add(k);
  for (const [k, v] of cntName) if (v >= minCnt) names.add(k);

  // 展示快照：覆盖可信 ID 最多的那一份
  let best = perSnap[0], bestHit = -1;
  for (const s of perSnap) {
    let hit = 0;
    for (const id of s.ids) if (ids.has(id)) hit++;
    if (hit > bestHit) { bestHit = hit; best = s; }
  }
  return {
    date: best.d, ids, names, snaps: total, kept: ids.size,
    total: cntId.size, enough: true,
  };
}

module.exports = { pickSnapDate, pickTrustedSnap, cleanList, isClean, CAP };
