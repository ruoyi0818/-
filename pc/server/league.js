/* ============================== 跨盟横向对比 ==============================
 * 把多个同盟放在同一把尺子上比：成员数、参战、胜率、交换比、攻占/丢失、贡献分。
 *
 * GET /api/platform/alliance-compare?ids=2,3&weekKey=2026-W43
 *   - ids 省略时取当前用户可见的全部同盟
 *   - weekKey 省略时取本周
 *
 * 口径说明：
 *  - 参战/胜率/交换比只统计「玩家交战」（双方都是玩家且非攻城非守军），
 *    与「同盟交换比」接口一致 —— 不同盟之间必须用同一把尺子，否则没法比。
 *  - 攻占/丢失统计全部涉及该盟的战报（含攻城）。
 */
const express = require('express');
const DB = require('./db');
const F = require('./features');
const weekly = require('./weekly');

const router = express.Router();
const q = DB.q;

/** 对比表里展示的指标（顺序即列顺序） */
const COLUMNS = [
  { key: 'members', label: '成员数', unit: '人', digits: 0, better: 'high' },
  { key: 'activeMembers', label: '参战人数', unit: '人', digits: 0, better: 'high' },
  { key: 'battles', label: '交战场次', unit: '场', digits: 0, better: 'high' },
  { key: 'winRate', label: '胜率', unit: '%', digits: 1, better: 'high' },
  { key: 'troopExchange', label: '兵力交换比', unit: '', digits: 2, better: 'high' },
  { key: 'winExchange', label: '胜率交换比', unit: '', digits: 2, better: 'high' },
  { key: 'conquered', label: '攻占土地', unit: '块', digits: 0, better: 'high' },
  { key: 'lost', label: '丢失土地', unit: '块', digits: 0, better: 'low' },
  { key: 'score', label: '贡献分合计', unit: '', digits: 1, better: 'high' }
];

/** 单个同盟在某周期内的指标 */
function metricsOf(allianceId, weekKey) {
  const aid = Number(allianceId);
  const wk = weekKey || weekly.weekKeyOf(new Date());
  const range = weekly.weekRange(wk);
  const union = DB.allianceUnionName(aid) || '';
  const alliance = q.get('SELECT * FROM alliances WHERE id = ?', aid) || {};
  if (!range) return { id: aid, name: alliance.name || ('同盟 #' + aid), error: '周次格式不正确' };

  const agg = { battles: 0, win: 0, lose: 0, draw: 0, ourLost: 0, enemyLost: 0 };
  let conquered = 0, lost = 0;

  const rows = q.all(
    `SELECT * FROM battle_report_other
      WHERE IFNULL(time_str,'') >= ? AND IFNULL(time_str,'') <= ?`,
    range.start + ' 00:00:00', range.end + ' 23:59:59');

  const memberBattles = new Map();
  for (const r of rows) {
    if (!union) continue;
    const side = DB.ourSideOf(r, union);
    if (!side) continue;
    const outcome = DB.outcomeOf(Number(r.result), side);
    if (!outcome) continue;

    const isPvp = Number(r.is_ai) === 0 && Number(r.is_city) === 0
      && String(r.attack_union_name || '') !== '' && String(r.defend_union_name || '')
      && String(r.attack_union_name) !== String(r.defend_union_name);

    if (isPvp) {
      agg.battles++;
      if (outcome === 'win') agg.win++;
      else if (outcome === 'lose') agg.lose++;
      else agg.draw++;
      agg.ourLost += DB.sideLossOf(r, side);
      agg.enemyLost += DB.sideLossOf(r, side === 'attack' ? 'defend' : 'attack');
    }

    if (side === 'attack') {
      if (outcome === 'win') conquered++;
    } else if (outcome === 'lose') {
      lost++;
    }

    // 参战人数只算玩家交战 —— 必须和「交战场次」同一把尺子，
    // 否则这一列（含城战）会和旁边那几列（不含城战）互相打架
    if (isPvp) {
      const me = side === 'attack' ? r.attack_name : r.defend_name;
      if (me) memberBattles.set(me, (memberBattles.get(me) || 0) + 1);
    }
  }

  // 成员与贡献分
  const members = q.all(
    `SELECT m.member_name AS name, m.rank AS rank, m.group_name AS grp,
            IFNULL(f.wu,0) AS wu, IFNULL(f.flipped,0) AS flipped
       FROM alliance_members m
       LEFT JOIN member_files f ON f.alliance_id = m.alliance_id AND f.member_name = m.member_name
      WHERE m.alliance_id = ?`, aid);
  const cfg = q.get('SELECT * FROM alliance_contribution_config WHERE alliance_id = ?', aid)
    || { flip_score: 0.15, wu_score: 1 };
  let score = 0, totalWu = 0, totalFlipped = 0;
  const memberList = members.map(m => {
    const b = memberBattles.get(m.name) || 0;
    const s = (Number(m.flipped) || 0) * Number(cfg.flip_score || 0.15)
      + (Number(m.wu) || 0) / 10000 * Number(cfg.wu_score || 1);
    score += s;
    totalWu += Number(m.wu) || 0;
    totalFlipped += Number(m.flipped) || 0;
    return {
      name: m.name, rank: m.rank || '成员', group: m.grp || '',
      battles: b, wu: Number(m.wu) || 0, flipped: Number(m.flipped) || 0,
      score: Math.round(s * 100) / 100
    };
  }).sort((a, b) => b.battles - a.battles || b.score - a.score
    || a.name.localeCompare(b.name, 'zh-CN'));

  const ex = (n, d) => (d > 0 ? Math.round((n / d) * 100) / 100 : null);
  return {
    id: aid,
    name: alliance.name || ('同盟 #' + aid),
    gameUnion: union,
    weekKey: wk,
    start: range.start,
    end: range.end,
    metrics: {
      members: memberList.length,
      activeMembers: memberList.filter(m => m.battles > 0).length,
      battles: agg.battles,
      win: agg.win, lose: agg.lose, draw: agg.draw,
      winRate: agg.battles ? Math.round((agg.win / agg.battles) * 1000) / 10 : 0,
      troopExchange: ex(agg.enemyLost, agg.ourLost),
      winExchange: ex(agg.win, agg.lose),
      ourLostSum: agg.ourLost, enemyLostSum: agg.enemyLost,
      conquered, lost,
      score: Math.round(score * 10) / 10,
      totalWu, totalFlipped
    },
    top: memberList.slice(0, 10),
    hasUnion: !!union
  };
}

/* ------------------------------ 路由 ------------------------------ */

router.get('/alliance-compare', F.requireAuth, (req, res) => {
  const weekKey = String(req.query.weekKey || '').trim();
  let ids = String(req.query.ids || '').split(',').map(s => Number(s.trim())).filter(Boolean);

  if (!ids.length) {
    // 默认取当前用户可见的全部同盟
    const all = q.all('SELECT id FROM alliances ORDER BY id');
    ids = all.map(a => Number(a.id)).filter(id => F.visAllows(req.user, id, 'member'));
  }
  if (!ids.length) return res.json({ weekKey, columns: COLUMNS, alliances: [], note: '没有可对比的同盟' });

  const data = ids.slice(0, 12).map(id => metricsOf(id, weekKey || undefined));
  const wk = data.length ? data[0].weekKey : weekly.weekKeyOf(new Date());
  const range = weekly.weekRange(wk);

  // 每个指标的最优 / 最差值（前端据此标绿、标红）
  const best = {};
  const worst = {};
  for (const col of COLUMNS) {
    const vals = data.map(d => d.metrics ? d.metrics[col.key] : null).filter(v => v != null);
    if (!vals.length) { best[col.key] = null; worst[col.key] = null; continue; }
    if (col.better === 'high') {
      best[col.key] = Math.max.apply(null, vals);
      worst[col.key] = Math.min.apply(null, vals);
    } else {
      best[col.key] = Math.min.apply(null, vals);
      worst[col.key] = Math.max.apply(null, vals);
    }
  }

  res.json({
    weekKey: wk,
    start: range ? range.start : '',
    end: range ? range.end : '',
    columns: COLUMNS,
    best,
    worst,
    alliances: data,
    note: data.some(d => !d.hasUnion)
      ? '部分同盟没有识别到游戏内同盟名（数据端主公簿），其交战数据会偏少'
      : '参战与交换比只统计玩家交战；攻占/丢失含攻城'
  });
});

/** 某个同盟的成员明细对比（谁打得多、谁贡献高） */
router.get('/alliance-compare/members', F.requireAuth, (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(s => Number(s.trim())).filter(Boolean);
  if (!ids.length) return res.json({ rows: [] });
  const weekKey = String(req.query.weekKey || '').trim();
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
  const data = ids.slice(0, 12).map(id => metricsOf(id, weekKey || undefined));

  // 汇总成「每个成员一行，多个盟各一列」
  const names = new Map();
  for (const a of data) {
    for (const m of a.top.concat([])) {
      if (!names.has(m.name)) names.set(m.name, { name: m.name, cells: {} });
      names.get(m.name).cells[a.id] = m;
    }
  }
  const rows = [...names.values()].map(r => {
    const cells = {};
    let total = 0;
    for (const a of data) {
      const m = r.cells[a.id];
      cells[a.id] = m ? { battles: m.battles, wu: m.wu, score: m.score } : null;
      total += m ? m.battles : 0;
    }
    return { name: r.name, cells, total };
  }).sort((a, b) => b.total - a.total).slice(0, limit);

  res.json({ alliances: data.map(d => ({ id: d.id, name: d.name })), rows });
});

module.exports = { router, COLUMNS, metricsOf };
