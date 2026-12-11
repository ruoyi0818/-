/* ============================== 时间序列趋势 ==============================
 * 给「趋势曲线」和「阈值告警」共用的时序数据。
 *
 * GET /api/platform/alliances/:id/trend?metric=troopExchange&days=30
 * 返回 { metric, title, unit, points:[{date,value,...}], summary:{...} }
 *
 * 所有口径都复用 db.js 里的 ourSideOf / sideLossOf / outcomeOf，
 * 保证和「同盟交换比」「战线汇报」看板看到的是同一套数。
 */
const express = require('express');
const DB = require('./db');
const { requireAuth } = require('./features');

const router = express.Router();

const q = DB.q;

/** 可用的趋势指标 */
const METRICS = {
  troopExchange: { title: '兵力交换比', unit: '', digits: 2, desc: '敌方损失 ÷ 我方损失；我方无损时记为 ∞' },
  winExchange: { title: '胜率交换比', unit: '', digits: 2, desc: '胜场 ÷ 负场' },
  winRate: { title: '胜率', unit: '%', digits: 1, desc: '胜场 ÷ 全部交战' },
  battles: { title: '每日交战数', unit: '场', digits: 0, desc: '仅统计玩家交战' },
  conquered: { title: '每日攻占土地', unit: '块', digits: 0, desc: '我方进攻且获胜' },
  lost: { title: '每日丢失土地', unit: '块', digits: 0, desc: '我方防守且失守' },
  members: { title: '每日成员数', unit: '人', digits: 0, desc: '来自数据获取快照' },
  wu: { title: '每日武勋合计', unit: '', digits: 0, desc: '来自数据获取快照' }
};

/** 最近 N 天的日期序列（含今天），升序 */
function dayRange(days) {
  const out = [];
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  for (let i = days - 1; i >= 0; i--) {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() - i);
    out.push(t.getFullYear() + '-' + p(t.getMonth() + 1) + '-' + p(t.getDate()));
  }
  return out;
}

/** 只统计玩家交战（与全盟交换比口径一致） */
function pvpRows(union) {
  return q.all(
    `SELECT * FROM battle_report_other
      WHERE IFNULL(is_ai,0) = 0 AND IFNULL(is_city,0) = 0
        AND attack_union_name <> '' AND defend_union_name <> ''
        AND ((attack_union_name = ? AND defend_union_name <> ?)
             OR (defend_union_name = ? AND attack_union_name <> ?))`,
    union, union, union, union);
}

/**
 * 核心：算出某同盟某指标的时间序列。
 * 路由和告警引擎都调它 —— 避免两处各算一套、口径打架。
 */
function computeTrend(aid, metric, days) {
  const meta = METRICS[metric];
  if (!meta) return { error: '未知的趋势指标：' + metric };
  days = Math.min(180, Math.max(3, Number(days) || 30));
  const dates = dayRange(days);
  const from = dates[0];

  const union = DB.allianceUnionName(Number(aid) || 0) || '';
  const points = dates.map(d => ({ date: d, value: null }));

  // ---- 战报类指标：一次性把 pvp 战报按天分桶 ----
  if (metric === 'troopExchange' || metric === 'winExchange' || metric === 'winRate' || metric === 'battles') {
    if (!union) {
      return {
        metric, title: meta.title, unit: meta.unit, digits: meta.digits, desc: meta.desc,
        points, summary: { latest: null, avg: null, min: null, max: null, count: 0 },
        note: '未识别到我方同盟名（数据端主公簿），无法计算趋势'
      };
    }
    const rows = pvpRows(union);
    const bucket = new Map();
    for (const d of dates) bucket.set(d, { win: 0, lose: 0, draw: 0, ourLost: 0, enemyLost: 0 });
    for (const r of rows) {
      const ts = String(r.time_str || '');
      const day = ts.slice(0, 10);
      const b = bucket.get(day);
      if (!b) continue;
      const ourSide = DB.ourSideOf(r, union);
      if (!ourSide) continue;
      const outcome = DB.outcomeOf(Number(r.result), ourSide);
      if (!outcome) continue;
      if (outcome === 'win') b.win++;
      else if (outcome === 'lose') b.lose++;
      else b.draw++;
      b.ourLost += DB.sideLossOf(r, ourSide);
      b.enemyLost += DB.sideLossOf(r, ourSide === 'attack' ? 'defend' : 'attack');
    }
    for (const p of points) {
      const b = bucket.get(p.date);
      if (!b) continue;
      const n = b.win + b.lose + b.draw;
      if (!n) continue;
      if (metric === 'troopExchange') {
        p.value = b.ourLost > 0 ? Math.round((b.enemyLost / b.ourLost) * 100) / 100 : null;
        p.noLoss = b.ourLost === 0 && b.enemyLost > 0;
      } else if (metric === 'winExchange') {
        p.value = b.lose > 0 ? Math.round((b.win / b.lose) * 100) / 100 : (b.win > 0 ? null : 0);
        p.noLoss = b.lose === 0 && b.win > 0;
      } else if (metric === 'winRate') {
        p.value = Math.round((b.win / n) * 1000) / 10;
      } else {
        p.value = n;
      }
      p.battles = n;
      p.win = b.win;
      p.lose = b.lose;
    }
  }

  // ---- 攻占 / 丢失：涉及我方同盟的全部战报（含攻城） ----
  if (metric === 'conquered' || metric === 'lost') {
    if (!union) {
      return {
        metric, title: meta.title, unit: meta.unit, digits: meta.digits, desc: meta.desc,
        points, summary: { latest: null, avg: null, min: null, max: null, count: 0 },
        note: '未识别到我方同盟名（数据端主公簿），无法计算趋势'
      };
    }
    const rows = q.all(
      `SELECT * FROM battle_report_other WHERE IFNULL(time_str,'') >= ? ORDER BY IFNULL(time_str,'') ASC`,
      from + ' 00:00:00');
    const cnt = new Map();
    for (const d of dates) cnt.set(d, 0);
    for (const r of rows) {
      const day = String(r.time_str || '').slice(0, 10);
      if (!cnt.has(day)) continue;
      const side = DB.ourSideOf(r, union);
      if (!side) continue;
      const outcome = DB.outcomeOf(Number(r.result), side);
      if (!outcome) continue;
      if (metric === 'conquered' && side === 'attack' && outcome === 'win') cnt.set(day, cnt.get(day) + 1);
      if (metric === 'lost' && side === 'defend' && outcome === 'lose') cnt.set(day, cnt.get(day) + 1);
    }
    for (const p of points) p.value = cnt.get(p.date);
  }

  // ---- 成员数 / 武勋：来自数据获取快照 ----
  if (metric === 'members' || metric === 'wu') {
    const rows = q.all(
      `SELECT snap_date, COUNT(*) AS n, SUM(IFNULL(wu,0)) AS w
         FROM team_user WHERE substr(IFNULL(snap_date,''),1,10) >= ?
        GROUP BY substr(IFNULL(snap_date,''),1,10)`,
      from);
    const map = new Map(rows.map(r => [String(r.snap_date || '').slice(0, 10), r]));
    for (const p of points) {
      const r = map.get(p.date);
      if (!r) continue;
      p.value = metric === 'members' ? Number(r.n) || 0 : Number(r.w) || 0;
    }
  }

  const vals = points.map(p => p.value).filter(v => v != null);
  const summary = {
    latest: vals.length ? vals[vals.length - 1] : null,
    avg: vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : null,
    min: vals.length ? Math.min.apply(null, vals) : null,
    max: vals.length ? Math.max.apply(null, vals) : null,
    count: vals.length
  };

  return {
    metric, title: meta.title, unit: meta.unit, digits: meta.digits, desc: meta.desc,
    points, summary
  };
}

/* ------------------------------ 路由 ------------------------------ */
router.get('/alliances/:id/trend', requireAuth, (req, res) => {
  const metric = String(req.query.metric || 'troopExchange').trim();
  const d = computeTrend(req.params.id, metric, req.query.days);
  if (d.error) return res.status(400).json({ error: d.error });
  res.json(d);
});

module.exports = { router, METRICS, computeTrend };
