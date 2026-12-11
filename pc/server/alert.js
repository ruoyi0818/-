/* ============================== 阈值告警引擎 ==============================
 * 站长/指挥可以给关键指标设阈值，超过（或低于）就产生一条告警。
 *
 * 表：
 *   alert_rules —— 规则（同盟 + 指标 + 比较符 + 阈值 + 是否启用）
 *   alert_log   —— 触发记录（每次命中写一条，带当时的值）
 *
 * 引擎：
 *   POST /alliances/:id/alerts/check   立即跑一遍全部规则
 *   定时任务（见 server.js）每小时自动跑一次
 *
 * 去重：同一条规则、同一个指标、同一天内只记一次，
 * 否则每次轮询都会刷一堆重复告警。
 */
const express = require('express');
const DB = require('./db');
const trend = require('./trend');
const bus = require('./bus');
// 复用 features.js 的鉴权与可见性判定（alert.js 不被 features.js 引用，无循环依赖）
const F = require('./features');

const router = express.Router();
const q = DB.q;

/* ------------------------------ 表结构 ------------------------------ */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS alert_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    alliance_id INTEGER NOT NULL,
    metric TEXT NOT NULL,
    op TEXT NOT NULL DEFAULT '<',
    threshold REAL NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    level TEXT NOT NULL DEFAULT 'warn',
    note TEXT,
    created_by INTEGER,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS alert_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id INTEGER,
    alliance_id INTEGER NOT NULL,
    metric TEXT NOT NULL,
    op TEXT NOT NULL,
    threshold REAL NOT NULL,
    value REAL,
    level TEXT NOT NULL DEFAULT 'warn',
    message TEXT,
    day TEXT,
    created_at TEXT
  )`
];

/** 告警可选的指标：跟趋势接口共用一套，保证「曲线看到什么，告警就用什么」 */
const ALERT_METRICS = {
  troopExchange: { title: '兵力交换比', unit: '', digits: 2, dir: 'lower', def: 0.8 },
  winExchange: { title: '胜率交换比', unit: '', digits: 2, dir: 'lower', def: 1 },
  winRate: { title: '胜率', unit: '%', digits: 1, dir: 'lower', def: 50 },
  battles: { title: '每日交战数', unit: '场', digits: 0, dir: 'lower', def: 10 },
  conquered: { title: '每日攻占土地', unit: '块', digits: 0, dir: 'lower', def: 5 },
  lost: { title: '每日丢失土地', unit: '块', digits: 0, dir: 'higher', def: 10 },
  members: { title: '成员数', unit: '人', digits: 0, dir: 'lower', def: 300 },
  wu: { title: '每日武勋合计', unit: '', digits: 0, dir: 'lower', def: 100000 }
};

const LEVELS = { info: '提示', warn: '警告', danger: '严重' };

function now() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' '
    + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function today() { return now().slice(0, 10); }

/** 初始化表（幂等） */
function init() {
  for (const sql of TABLES) {
    try { q.run(sql); } catch (e) { /* ignore */ }
  }
}

/* ------------------------------ 规则 CRUD ------------------------------ */

router.get('/alliances/:id/alert-rules', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const id = Number(req.params.id);
  const rows = q.all('SELECT * FROM alert_rules WHERE alliance_id = ? ORDER BY id DESC', id);
  res.json({
    rules: rows.map(r => ({
      id: r.id, allianceId: r.alliance_id, metric: r.metric,
      metricTitle: (ALERT_METRICS[r.metric] || {}).title || r.metric,
      op: r.op, threshold: Number(r.threshold), enabled: !!r.enabled,
      level: r.level, note: r.note || '', createdAt: r.created_at
    })),
    metrics: Object.keys(ALERT_METRICS).map(k => ({
      key: k, title: ALERT_METRICS[k].title, unit: ALERT_METRICS[k].unit,
      digits: ALERT_METRICS[k].digits, dir: ALERT_METRICS[k].dir, def: ALERT_METRICS[k].def
    })),
    levels: LEVELS
  });
});

router.post('/alliances/:id/alert-rules', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const metric = String(b.metric || '').trim();
  if (!ALERT_METRICS[metric]) return res.status(400).json({ error: '未知的告警指标：' + metric });
  const op = String(b.op || '<') === '>' ? '>' : '<';
  const threshold = Number(b.threshold);
  if (!Number.isFinite(threshold)) return res.status(400).json({ error: '请填写有效的阈值' });
  const level = LEVELS[b.level] ? b.level : 'warn';
  const enabled = b.enabled === false || b.enabled === 0 ? 0 : 1;
  q.run(`INSERT INTO alert_rules (alliance_id,metric,op,threshold,enabled,level,note,created_by,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
    id, metric, op, threshold, enabled, level, String(b.note || '').trim(),
    (req.user && req.user.id) || null, now());
  res.json({ ok: true, id: Number(q.get('SELECT MAX(id) AS i FROM alert_rules')?.i || 0) });
});

router.put('/alliances/:id/alert-rules/:rid', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const id = Number(req.params.id);
  const rid = Number(req.params.rid);
  const r = q.get('SELECT * FROM alert_rules WHERE id = ? AND alliance_id = ?', rid, id);
  if (!r) return res.status(404).json({ error: '规则不存在' });
  const b = req.body || {};
  const metric = ALERT_METRICS[b.metric] ? String(b.metric) : r.metric;
  const op = b.op === '>' || b.op === '<' ? b.op : r.op;
  const threshold = b.threshold != null && Number.isFinite(Number(b.threshold)) ? Number(b.threshold) : Number(r.threshold);
  const level = LEVELS[b.level] ? b.level : r.level;
  const enabled = b.enabled === undefined ? r.enabled : (b.enabled ? 1 : 0);
  const note = b.note != null ? String(b.note).trim() : (r.note || '');
  q.run('UPDATE alert_rules SET metric=?,op=?,threshold=?,level=?,enabled=?,note=? WHERE id=?',
    metric, op, threshold, level, enabled, note, rid);
  res.json({ ok: true });
});

router.delete('/alliances/:id/alert-rules/:rid', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const id = Number(req.params.id);
  q.run('DELETE FROM alert_rules WHERE id = ? AND alliance_id = ?', Number(req.params.rid), id);
  res.json({ ok: true });
});

/* ------------------------------ 告警记录 ------------------------------ */

router.get('/alliances/:id/alerts', F.requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!F.visAllows(req.user, id, 'member')) return res.status(403).json({ error: '无权查看该同盟的告警' });
  const page = Math.max(0, Number(req.query.page) || 0);
  const size = Math.min(100, Math.max(1, Number(req.query.size) || 30));
  const level = String(req.query.level || '').trim();
  let where = 'alliance_id = ?';
  const params = [id];
  if (level) { where += ' AND level = ?'; params.push(level); }
  const total = Number((q.get(`SELECT COUNT(*) AS c FROM alert_log WHERE ${where}`, params) || {}).c || 0);
  const rows = q.all(
    `SELECT * FROM alert_log WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    ...params, size, page * size);
  res.json({
    content: rows.map(r => ({
      id: r.id, ruleId: r.rule_id, metric: r.metric,
      metricTitle: (ALERT_METRICS[r.metric] || {}).title || r.metric,
      op: r.op, threshold: Number(r.threshold), value: r.value == null ? null : Number(r.value),
      level: r.level, levelLabel: LEVELS[r.level] || r.level,
      message: r.message, day: r.day, createdAt: r.created_at
    })),
    totalElements: total, totalPages: Math.ceil(total / size), number: page, size
  });
});

/* ------------------------------ 引擎 ------------------------------ */

/**
 * 跑一遍某同盟的全部规则。
 * 返回 { checked, triggered:[...] }
 */
function checkAlliance(allianceId, opts) {
  opts = opts || {};
  const id = Number(allianceId);
  const rules = q.all('SELECT * FROM alert_rules WHERE alliance_id = ? AND enabled = 1', id);
  if (!rules.length) return { checked: 0, triggered: [] };

  // 按指标分组，一次取趋势数据
  const byMetric = new Map();
  for (const r of rules) {
    if (!byMetric.has(r.metric)) byMetric.set(r.metric, []);
    byMetric.get(r.metric).push(r);
  }

  const triggered = [];
  for (const [metric, list] of byMetric) {
    let data = null;
    try {
      data = trend.computeTrend(id, metric, 7);
    } catch (e) {
      console.warn('[alert] 取趋势失败', metric, e && e.message);
      continue;
    }
    if (!data || data.error) continue;
    // 只看「今天」这一天的值：points 最后一项固定是今天。
    // 如果今天还没有数据（value 为 null），就不触发 —— 否则会把昨天的
    // 旧值当成今天的状况反复告警，用户根本分不清是哪天的数据。
    const all = data.points || [];
    const latest = all.length ? all[all.length - 1] : null;
    if (!latest || latest.value == null) continue;

    for (const r of list) {
      const v = Number(latest.value);
      const th = Number(r.threshold);
      const hit = r.op === '>' ? v > th : v < th;
      if (!hit) continue;
      const day = today();
      // 同规则同天只记一次
      const dup = q.get('SELECT id FROM alert_log WHERE rule_id = ? AND day = ?', r.id, day);
      if (dup) continue;
      const meta = ALERT_METRICS[r.metric] || { title: r.metric, unit: '' };
      const msg = `${meta.title} ${r.op === '>' ? '高于' : '低于'}阈值：`
        + `${v.toFixed(meta.digits == null ? 2 : meta.digits)}${meta.unit}`
        + `（阈值 ${th}${meta.unit}，${latest.date}）`;
      q.run(`INSERT INTO alert_log (rule_id,alliance_id,metric,op,threshold,value,level,message,day,created_at)
             VALUES (?,?,?,?,?,?,?,?,?,?)`,
        r.id, id, r.metric, r.op, th, v, r.level || 'warn', msg, day, now());
      triggered.push({
        ruleId: r.id, metric: r.metric, op: r.op, threshold: th, value: v,
        level: r.level || 'warn', message: msg, date: latest.date
      });
    }
  }
  // 广播给网页端：前端收到后弹提示并刷新告警记录，
  // 用户不用守着页面等下一次轮询才发现告警了
  if (triggered.length) {
    try {
      bus.publish({
        type: 'alert',
        allianceId: id,
        count: triggered.length,
        level: triggered.some(t => t.level === 'danger') ? 'danger'
          : (triggered.some(t => t.level === 'warn') ? 'warn' : 'info'),
        messages: triggered.map(t => t.message),
        items: triggered
      });
    } catch (e) { /* ignore */ }
  }
  return { checked: rules.length, triggered };
}

router.post('/alliances/:id/alerts/check', F.requireAuth, F.requireSiteAdmin, (req, res) => {
  const id = Number(req.params.id);
  const r = checkAlliance(id);
  res.json({ ok: true, checked: r.checked, triggered: r.triggered });
});

module.exports = { router, init, checkAlliance, ALERT_METRICS, LEVELS };
