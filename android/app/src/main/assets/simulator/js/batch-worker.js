/* 批量推演 Worker：在本线程加载数据与引擎，只回传统计和逐局摘要 */
self.window = self;
importScripts('data.js', 'engine.js', 'compare-metrics.js');

const Battle = self.window.STZB.Battle;
const CMP = self.window.STZB.compare;
let baseConfig = null;
const calibUndo = {};
let calibKey = null;

/* 系数校正是对 DATA 对象的就地修改，换档时必须精确还原，否则同一线程会串档 */
function applyCalibration(profile) {
  const key = profile && profile.key ? String(profile.key) : '';
  if (calibKey === key) return;
  const invalidate = self.window.STZB && self.window.STZB.invalidateTacticLevels;
  if (calibKey && calibUndo[calibKey]) {
    for (const item of calibUndo[calibKey]) item.owner[item.field] = item.old;
    delete calibUndo[calibKey];
    if (invalidate) invalidate();
  }
  calibKey = key;
  if (!key || !profile) return;
  const DATA = self.window.STZB_DATA;
  if (!DATA) return;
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
    for (const ph of (t.phases || [])) {
      for (const e of (ph.effects || [])) scale(e, 'rate', rMul);
    }
  }
  for (const h of (DATA.heroes || [])) {
    const gMul = mulOf(profile.heroGrowMul, h.id);
    for (const k of ['attGrow', 'defGrow', 'ruseGrow', 'speedGrow', 'siegeGrow']) scale(h, k, gMul);
  }
  if (invalidate) invalidate();
  calibUndo[key] = list;
}

self.onmessage = function (ev) {
  const msg = ev.data || {};
  if (msg.type === 'init') {
    baseConfig = msg.config;
    applyCalibration(msg.calibration);
    self.postMessage({ type: 'ready' });
    return;
  }
  if (msg.type !== 'run') return;
  if (!baseConfig) {
    self.postMessage({ type: 'error', message: '并行线程尚未初始化' });
    return;
  }
  const seeds = msg.seeds;
  const n = seeds.length;
  const winners = new Uint8Array(n);
  const rounds = new Uint8Array(n);
  const remaining = new Uint32Array(n);
  const detail = msg.detail ? CMP.newDetail() : null;
  const target = msg.target || null;
  let wins = 0, draws = 0, losses = 0, roundsSum = 0;
  // 交换比：累计双方损失兵力（初始兵力 - 剩余兵力）
  let lossA = 0, lossB = 0;
  let best = null;
  try {
    for (let i = 0; i < n; i++) {
      const battle = new Battle(Object.assign({}, baseConfig, { seed: seeds[i] }));
      const res = battle.run();
      let code = 2;
      if (res.winner === 'A') { code = 0; wins++; }
      else if (res.winner === 'B') { code = 1; losses++; }
      else draws++;
      winners[i] = code;
      const rd = res.rounds || 0;
      rounds[i] = rd;
      roundsSum += rd;
      remaining[i] = res.teams.A.troops + res.teams.B.troops;
      lossA += Math.max(0, (res.teams.A.initialTroops || 0) - (res.teams.A.troops || 0));
      lossB += Math.max(0, (res.teams.B.initialTroops || 0) - (res.teams.B.troops || 0));
      if (detail) CMP.addRun(detail, res, CMP.sideSum(res.teams.A), CMP.sideSum(res.teams.B));
      if (target) {
        const m = CMP.runMetrics(res);
        const score = CMP.matchScore(m, target);
        if (!best || score > best.score) best = { score, seed: seeds[i], winner: m.winner, rounds: m.rounds, metrics: m };
      }
    }
    const out = { type: 'chunk', start: msg.start, wins, draws, losses, roundsSum, winners, rounds, remaining, lossA, lossB };
    if (detail) out.detail = detail;
    if (best) out.best = best;
    self.postMessage(out, [winners.buffer, rounds.buffer, remaining.buffer]);
  } catch (err) {
    self.postMessage({
      type: 'error',
      message: (err && (err.stack || err.message)) || String(err)
    });
  }
};
