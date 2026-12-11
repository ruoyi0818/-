// compare.js — 实战战报比对：样本收集 / 精度看板 / 系数校正建议与审批日志
// 比对与打分全部在前端本地完成，这里只接收用户显式确认上传后的结果样本；
// 系数建议由样本加权统计自动生成，但必须站长审批才会下发给客户端，绝不自动改模拟器。
const express = require('express');
const crypto = require('crypto');
const features = require('./features');
const db = require('./db');

const q = db.q;
const router = express.Router();
const requireAuth = features.requireAuth;
const requireSiteAdmin = features.requireSiteAdmin;

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function stamp() {
  return 'cmp' + crypto.randomBytes(5).toString('hex');
}
function wrap(fn) {
  return async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (err) {
      if (!err || err.status !== 400) console.error('[compare] ' + req.method + ' ' + req.originalUrl, err && err.stack || err);
      res.status(err && err.status === 400 ? 400 : 500)
        .json({ error: (err && (err.message || (typeof err === 'string' ? err : ''))) || '服务端错误' });
    }
  };
}
function badRequest(msg) { const e = new Error(msg); e.status = 400; throw e; }
// server.js 会把 res.json 的 key 统一 camelCase；比对样本要按上传时的原样存取，
// 所以这里绕开那层转换。
function sendJson(res, payload) {
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(payload));
}

/* ============================== 建表 ============================== */
const TABLES = [
  `CREATE TABLE IF NOT EXISTS compare_sample (
    id TEXT PRIMARY KEY,
    user_id INTEGER,
    user_name TEXT,
    report_id INTEGER,
    report_meta TEXT,
    real TEXT,
    sim TEXT,
    dims TEXT,
    attribution TEXT,
    calibration TEXT,
    runs INTEGER,
    threads INTEGER,
    score REAL,
    grade TEXT,
    tactic_ids TEXT,
    noise TEXT,
    created_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS compare_tuning (
    id TEXT PRIMARY KEY,
    kind TEXT,
    target TEXT,
    target_name TEXT,
    field TEXT,
    from_value REAL,
    to_value REAL,
    mul REAL,
    samples INTEGER,
    weight REAL,
    status TEXT,
    note TEXT,
    created_at TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS compare_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor TEXT,
    action TEXT,
    target TEXT,
    detail TEXT,
    created_at TEXT
  )`
];
let ready = false;
function ensure() {
  if (ready) return;
  for (const sql of TABLES) q.run(sql);
  // 老库补列：随机波动判定结果，只有越出模拟区间的样本才参与系数建议
  try { q.run('ALTER TABLE compare_sample ADD COLUMN noise TEXT'); } catch (e) { /* 列已存在 */ }
  ready = true;
}
function init() { ensure(); }

function parseNoise(raw) {
  if (!raw) return null;
  try {
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!o || typeof o !== 'object') return null;
    const verdict = ['explained', 'partial', 'systematic'].includes(o.verdict) ? o.verdict : 'unknown';
    return { verdict, inside: Number(o.inside) || 0, outside: Number(o.outside) || 0, total: Number(o.total) || 0, sampled: Number(o.sampled) || 0 };
  } catch (e) { return null; }
}

function log(actor, action, target, detail) {
  ensure();
  q.run(`INSERT INTO compare_log (actor,action,target,detail,created_at) VALUES (?,?,?,?,?)`,
    actor || '系统', action, target || '', detail ? String(detail).slice(0, 500) : '', now());
}

/* ============================== 样本 ============================== */
// 只接受前端算好的结果，服务端不重算，避免把真实战报原文长期留在云端。
function sanitizeSample(body) {
  const runs = Math.max(1, Math.min(1000000, Number(body.runs) || 0));
  const score = Math.max(0, Math.min(1, Number(body.score)));
  if (!Number.isFinite(score)) badRequest('缺少有效的精度得分');
  const dims = Array.isArray(body.dims) ? body.dims.slice(0, 12).map(d => ({
    key: String(d.key || '').slice(0, 24),
    label: String(d.label || '').slice(0, 40),
    weight: Math.max(0, Math.min(1, Number(d.weight) || 0)),
    real: d.real == null ? null : Number(d.real),
    sim: d.sim == null ? null : Number(d.sim),
    error: d.error == null ? null : Math.max(0, Math.min(2, Number(d.error))),
    direction: ['high', 'low', 'ok', null].includes(d.direction) ? d.direction : null
  })) : [];
  if (!dims.length) badRequest('缺少对比维度');
  const meta = body.reportMeta && typeof body.reportMeta === 'object' ? body.reportMeta : {};
  const attribution = Array.isArray(body.attribution) ? body.attribution.slice(0, 12).map(a => ({
    kind: String(a.kind || '').slice(0, 24),
    level: ['high', 'mid', 'low'].includes(a.level) ? a.level : 'low',
    title: String(a.title || '').slice(0, 60),
    detail: String(a.detail || '').slice(0, 400)
  })) : [];
  const tacticIds = Array.isArray(body.tacticIds)
    ? body.tacticIds.map(t => String(t).replace(/[^\w-]/g, '').slice(0, 24)).filter(Boolean).slice(0, 40)
    : [];
  const cal = body.calibration && typeof body.calibration === 'object' ? body.calibration : {};
  const numObj = (o, maxKeys) => {
    if (!o || typeof o !== 'object') return {};
    const out = {};
    for (const k of Object.keys(o).slice(0, maxKeys)) {
      const v = Number(o[k]);
      if (Number.isFinite(v)) out[String(k).replace(/[^\w.-]/g, '').slice(0, 24)] = round3(v);
    }
    return out;
  };
  const clampMul = (o, maxKeys) => {
    if (!o || typeof o !== 'object') return {};
    const out = {};
    for (const k of Object.keys(o).slice(0, maxKeys)) {
      const v = Number(o[k]);
      if (Number.isFinite(v)) out[String(k).replace(/[^\w.-]/g, '').slice(0, 24)] = round3(Math.max(0.5, Math.min(1.6, v)));
    }
    return out;
  };
  const mulMap = k => clampMul(cal[k], 40);
  const noise = parseNoise(body.noise) || { verdict: 'unknown', inside: 0, outside: 0, total: 0, sampled: 0 };
  return {
    runs,
    score,
    grade: String(body.grade || '').slice(0, 4),
    reportId: Number(body.reportId) || null,
    meta: {
      attackName: String(meta.attackName || '').slice(0, 60),
      defendName: String(meta.defendName || '').slice(0, 60),
      resultStr: String(meta.resultStr || '').slice(0, 40),
      timeStr: String(meta.timeStr || '').slice(0, 30),
      place: String(meta.place || '').slice(0, 60)
    },
    real: numObj(body.real, 16),
    sim: numObj(body.sim, 16),
    dims,
    attribution,
    tacticIds,
    calibration: {
      name: String(cal.name || '').slice(0, 40),
      tacticProbabilityMul: mulMap('tacticProbabilityMul'),
      tacticRateMul: mulMap('tacticRateMul'),
      heroGrowMul: mulMap('heroGrowMul')
    },
    noise
  };
}

router.post('/samples', requireAuth, wrap(async (req, res) => {
  ensure();
  const s = sanitizeSample(req.body || {});
  const id = stamp();
  const u = req.user;
  const name = u.game_name || u.nickname || u.username;
  q.run(`INSERT INTO compare_sample (id,user_id,user_name,report_id,report_meta,real,sim,dims,attribution,calibration,runs,threads,score,grade,tactic_ids,noise,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, u.id, name, s.reportId, JSON.stringify(s.meta), JSON.stringify(s.real), JSON.stringify(s.sim),
    JSON.stringify(s.dims), JSON.stringify(s.attribution), JSON.stringify(s.calibration),
    s.runs, Number(req.body.threads) || 1, s.score, s.grade, JSON.stringify(s.tacticIds), JSON.stringify(s.noise), now());
  log(name, '上传样本', id, `得分 ${(s.score * 100).toFixed(1)}% · ${s.runs} 局 · 波动判定 ${s.noise.verdict}${s.noise.verdict === 'explained' ? '（不进入系数建议）' : ''}`);
  sendJson(res, { ok: true, id });
}));

function sampleQuery(req, res) {
  ensure();
  const admin = req.user.platform_role === '站长';
  const scope = req.query.scope === 'all' && admin ? 'all' : 'mine';
  const where = scope === 'all' ? '' : 'WHERE user_id = ' + Number(req.user.id);
  const limit = Math.max(1, Math.min(200, Number(req.query.size) || 50));
  const offset = Math.max(0, Number(req.query.page || 0) * limit);
  const rows = q.all(`SELECT * FROM compare_sample ${where} ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}`)
    .map(row => Object.assign({}, row, {
      report_meta: JSON.parse(row.report_meta || '{}'),
      real: JSON.parse(row.real || '{}'),
      sim: JSON.parse(row.sim || '{}'),
      dims: JSON.parse(row.dims || '[]'),
      attribution: JSON.parse(row.attribution || '[]'),
      calibration: JSON.parse(row.calibration || '{}'),
      tactic_ids: JSON.parse(row.tactic_ids || '[]'),
      noise: parseNoise(row.noise)
    }));
  const total = Number(q.get(`SELECT COUNT(*) AS c FROM compare_sample ${where}`).c);
  sendJson(res, { ok: true, scope, total, rows });
}
router.get('/samples', requireAuth, sampleQuery);

router.delete('/samples/:id', requireAuth, requireSiteAdmin, wrap(async (req, res) => {
  ensure();
  const row = q.get('SELECT * FROM compare_sample WHERE id = ?', req.params.id);
  if (!row) badRequest('样本不存在');
  q.run('DELETE FROM compare_sample WHERE id = ?', req.params.id);
  log(req.user.game_name || req.user.username, '删除样本', req.params.id, `原上传人 ${row.user_name}`);
  sendJson(res, { ok: true });
}));

/* ============================== 精度看板 ============================== */
// 按维度聚合：加权平均误差 + 系统性偏高/偏低方向，用来判断该动哪个系数
router.get('/dashboard', requireAuth, wrap(async (req, res) => {
  ensure();
  const admin = req.user.platform_role === '站长';
  const where = req.query.scope === 'all' && admin ? '' : 'WHERE user_id = ' + Number(req.user.id);
  const rows = q.all(`SELECT score,grade,runs,dims,tactic_ids,calibration,noise,created_at FROM compare_sample ${where} ORDER BY created_at DESC LIMIT 2000`);
  const byDim = {};
  let sumScore = 0, wsum = 0;
  const grades = {};
  const verdicts = { explained: 0, partial: 0, systematic: 0, unknown: 0 };
  for (const r of rows) {
    const weight = 1 + Math.min(4, Math.log10(Math.max(10, Number(r.runs) || 1)));
    sumScore += (Number(r.score) || 0) * weight;
    wsum += weight;
    grades[r.grade || '—'] = (grades[r.grade || '—'] || 0) + 1;
    const nz = parseNoise(r.noise);
    const verdict = nz ? nz.verdict : 'unknown';
    verdicts[verdict] = (verdicts[verdict] || 0) + 1;
    // 落在模拟波动区间内的样本只算精度，不参与「该动哪个系数」的方向统计
    if (verdict === 'explained') continue;
    for (const d of JSON.parse(r.dims || '[]')) {
      if (d.error == null) continue;
      const b = byDim[d.key] || (byDim[d.key] = { label: d.label, n: 0, err: 0, high: 0, low: 0, ok: 0, wsum: 0 });
      b.n++;
      b.err += Number(d.error) * weight;
      b.wsum += weight;
      if (d.direction === 'high') b.high++;
      else if (d.direction === 'low') b.low++;
      else b.ok++;
    }
  }
  const dims = Object.keys(byDim).map(k => ({
    key: k, label: byDim[k].label, n: byDim[k].n,
    avgError: byDim[k].err / Math.max(1, byDim[k].wsum),
    high: byDim[k].high, low: byDim[k].low, ok: byDim[k].ok
  })).sort((a, b) => b.avgError - a.avgError);
  const recent = rows.slice(0, 12).map(r => ({
    score: Number(r.score), grade: r.grade, runs: r.runs, created_at: r.created_at
  }));
  const trend = rows.length ? Number(rows[0].score) - Number(rows[rows.length - 1].score) : 0;
  sendJson(res, {
    ok: true,
    samples: rows.length,
    verdicts,
    tunable: rows.length - (verdicts.explained || 0),
    avgScore: wsum > 0 ? sumScore / wsum : 0,
    trend,
    grades,
    dims,
    recent
  });
}));

/* ============================== 系数建议 ============================== */
const KINDS = {
  tacticProbabilityMul: { kind: '战法发动率', field: 'probability.max', cap: [0.7, 1.3] },
  tacticRateMul: { kind: '战法伤害率', field: 'phases.effects.rate', cap: [0.7, 1.3] },
  heroGrowMul: { kind: '武将成长率', field: '*Grow', cap: [0.95, 1.05] }
};

function round3(v) { return Math.round(Number(v) * 1000) / 1000; }
function clampMul(v, cap) { return round3(Math.max(cap[0], Math.min(cap[1], v))); }

// 战损整体偏高 → 略微下调相关系数；偏低 → 上调。单样本不足以定论，
// 所以要求至少 3 封战报、且加权置信度达标才生成建议。
function buildSuggestions(rows) {
  const agg = {};
  for (const r of rows) {
    const real = JSON.parse(r.real || '{}');
    const sim = JSON.parse(r.sim || '{}');
    const ids = JSON.parse(r.tactic_ids || '[]');
    const weight = (1 + Math.min(4, Math.log10(Math.max(10, Number(r.runs) || 1)))) *
      (0.5 + Math.max(0, 1 - (Number(r.score) || 0)) * 0.5);
    const totalReal = (Number(real.aLoss) || 0) + (Number(real.bLoss) || 0);
    const totalSim = (Number(sim.aLoss) || 0) + (Number(sim.bLoss) || 0);
    if (!(totalReal > 0 && totalSim > 0)) continue;
    const ratio = totalReal / totalSim;
    const keys = ['tacticProbabilityMul', 'tacticRateMul'];
    for (const key of keys) {
      for (const id of ids.length ? ids : ['all']) {
        const a = agg[key + ':' + id] || (agg[key + ':' + id] = { key, id, n: 0, w: 0, rw: 0 });
        a.n++;
        a.w += weight;
        a.rw += ratio * weight;
      }
    }
  }
  const out = [];
  for (const a of Object.values(agg)) {
    if (a.n < 3) continue;
    const meta = KINDS[a.key];
    const mul = clampMul(a.rw / a.w, meta.cap);
    if (Math.abs(mul - 1) < 0.02) continue;
    out.push({
      id: stamp(), kind: a.key, kindLabel: meta.kind, target: a.id, field: meta.field,
      mul, samples: a.n, weight: round3(a.w),
      note: `${a.n} 封战报的实测战损/模拟战损加权比值为 ${round3(a.rw / a.w)}，建议将该${meta.kind}整体乘以 ${mul}（限幅 ${meta.cap[0]}~${meta.cap[1]}）。`,
      status: 'pending', created_at: null
    });
  }
  return out.sort((x, y) => y.weight - x.weight);
}

router.post('/suggestions/recompute', requireAuth, requireSiteAdmin, wrap(async (req, res) => {
  ensure();
  const all = q.all('SELECT runs,score,real,sim,tactic_ids,noise FROM compare_sample ORDER BY created_at DESC LIMIT 2000');
  // 差距若能被发动率与伤害浮动解释（实测落在模拟 p5~p95），这类样本不参与系数建议，
  // 否则会把随机抽样当成系统性偏移，越调越偏。
  let explained = 0;
  const rows = all.filter(r => {
    const n = parseNoise(r.noise);
    if (n && n.verdict === 'explained') { explained++; return false; }
    return true;
  });
  const sugg = buildSuggestions(rows);
  q.run("DELETE FROM compare_tuning WHERE status = 'pending'");
  for (const s of sugg) {
    q.run(`INSERT INTO compare_tuning (id,kind,target,target_name,field,from_value,to_value,mul,samples,weight,status,note,created_at,reviewed_by,reviewed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      s.id, s.kind, s.target, '', s.field, 1, null, s.mul, s.samples, s.weight, 'pending', s.note, now(), null, null);
  }
  log(req.user.game_name || req.user.username, '重算系数建议', '',
    `生成 ${sugg.length} 条待审批建议 · 有效样本 ${rows.length} 条 · 跳过随机波动可解释样本 ${explained} 条`);
  sendJson(res, { ok: true, count: sugg.length, samples: rows.length, skippedExplained: explained });
}));

// 客户端本地寻优出的方案也可以提交审批，但仍要站长点头才会下发给其他人
router.post('/suggestions/manual', requireAuth, wrap(async (req, res) => {
  ensure();
  const rows = Array.isArray((req.body || {}).rows) ? req.body.rows : [];
  if (!rows.length) badRequest('缺少方案内容');
  const mulOf = v => {
    const n = Number(v);
    if (!Number.isFinite(n)) badRequest('系数必须是数值');
    if (n < 0.5 || n > 1.6) badRequest('系数只能在 0.5 ~ 1.6 之间');
    return round3(n);
  };
  const plan = rows.map(r => {
    const kind = String(r.kind || '');
    if (!KINDS[kind]) badRequest('未知的系数类型：' + kind);
    const target = String(r.target || 'all').replace(/[^\w.-]/g, '').slice(0, 24) || 'all';
    return { kind, target, mul: mulOf(r.mul) };
  }).filter(p => Math.abs(p.mul - 1) >= 0.005);
  let inserted = 0;
  const who = req.user.game_name || req.user.username;
  for (const p of plan) {
    const dup = q.get("SELECT id FROM compare_tuning WHERE kind=? AND target=? AND status='pending'", p.kind, p.target);
    if (dup) {
      q.run('UPDATE compare_tuning SET mul=?, note=?, samples=?, weight=?, created_at=? WHERE id=?',
        p.mul, String(req.body.note || '').slice(0, 300), 1, 1, now(), dup.id);
      continue;
    }
    q.run(`INSERT INTO compare_tuning (id,kind,target,target_name,field,from_value,to_value,mul,samples,weight,status,note,created_at,reviewed_by,reviewed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      stamp(), p.kind, p.target, '', KINDS[p.kind].field, 1, null, p.mul, 1, 1, 'pending',
      `${who} 通过本地寻优提交：${KINDS[p.kind].kind} ×${p.mul}。${String(req.body.note || '').slice(0, 200)}`, now(), null, null);
    inserted++;
  }
  log(req.user.game_name || req.user.username, '提交系数方案', '', `新增 ${inserted} 条待审批`);
  sendJson(res, { ok: true, inserted });
}));

function listTuning(status) {
  ensure();
  const where = status ? 'WHERE status = ?' : '';
  const rows = status
    ? q.all(`SELECT * FROM compare_tuning ${where} ORDER BY created_at DESC LIMIT 300`, status)
    : q.all('SELECT * FROM compare_tuning ORDER BY created_at DESC LIMIT 300');
  return rows;
}
router.get('/tuning', requireAuth, wrap(async (req, res) => {
  sendJson(res, { ok: true, rows: listTuning(req.query.status || '') });
}));

// 客户端只取已批准的系数，游客也能读（不含任何战报内容）
router.get('/tuning/applied', wrap(async (req, res) => {
  ensure();
  const rows = q.all("SELECT kind,target,mul,id,note FROM compare_tuning WHERE status = 'approved'");
  const profile = { key: 'server', tacticProbabilityMul: {}, tacticRateMul: {}, heroGrowMul: {}, rows: [] };
  for (const r of rows) {
    if (!profile[r.kind]) continue;
    profile[r.kind][r.target] = Number(r.mul) || 1;
    profile.rows.push({ kind: r.kind, target: r.target, mul: Number(r.mul), note: r.note });
  }
  sendJson(res, { ok: true, profile });
}));

function review(req, res, status) {
  ensure();
  const row = q.get('SELECT * FROM compare_tuning WHERE id = ?', req.params.id);
  if (!row) badRequest('建议不存在');
  if (row.status !== 'pending') badRequest('该建议已处理过');
  q.run('UPDATE compare_tuning SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?',
    status, req.user.game_name || req.user.username, now(), req.params.id);
  log(req.user.game_name || req.user.username, status === 'approved' ? '批准系数校正' : '驳回系数校正',
    row.id, `${row.kind} ${row.target} ×${row.mul}（样本 ${row.samples}）`);
  sendJson(res, { ok: true });
}
router.post('/tuning/:id/approve', requireAuth, requireSiteAdmin, wrap((req, res) => review(req, res, 'approved')));
router.post('/tuning/:id/reject', requireAuth, requireSiteAdmin, wrap((req, res) => review(req, res, 'rejected')));

router.get('/log', requireAuth, requireSiteAdmin, wrap(async (req, res) => {
  ensure();
  sendJson(res, { ok: true, rows: q.all('SELECT * FROM compare_log ORDER BY id DESC LIMIT 300') });
}));

/* 站长后台的概览数据，供 admin.js 直接调用 */
function stats() {
  ensure();
  const c = Number(q.get('SELECT COUNT(*) AS c FROM compare_sample').c);
  const avg = Number(q.get('SELECT AVG(score) AS a FROM compare_sample').a || 0);
  return {
    samples: c,
    avgScore: round3(avg),
    pending: Number(q.get("SELECT COUNT(*) AS c FROM compare_tuning WHERE status='pending'").c),
    approved: Number(q.get("SELECT COUNT(*) AS c FROM compare_tuning WHERE status='approved'").c)
  };
}

module.exports = { router, init, stats, log };
