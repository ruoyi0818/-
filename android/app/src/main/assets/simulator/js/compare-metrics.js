/* compare-metrics.js — 实报比对的度量与打分
 * 主线程与批量 Worker 共用：Worker 里 importScripts 本文件，页面里在 engine.js 之后加载。
 * 真实战报只有兵力口径（fullSoldier/curSoldier/siSoldier），所以模拟器侧也折算成同一口径，
 * 避免拿「伤害数值」去比「兵力损失」这种对不上的量。 */
(function (root) {
  const STZB = root.STZB || (root.STZB = {});

  const DIMS = [
    { key: 'aLoss', w: 0.20, label: '攻方战损' },
    { key: 'bLoss', w: 0.20, label: '守方战损' },
    { key: 'aWounded', w: 0.11, label: '攻方伤兵' },
    { key: 'bWounded', w: 0.11, label: '守方伤兵' },
    { key: 'aRemain', w: 0.08, label: '攻方可带回兵力' },
    { key: 'bRemain', w: 0.08, label: '守方可带回兵力' },
    { key: 'outcome', w: 0.22, label: '胜负结果' }
  ];

  function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }

  function dimScore(sim, real) {
    const base = Math.max(Math.abs(num(real)), 50);
    return Math.max(0, 1 - Math.abs(num(sim) - num(real)) / base);
  }

  /* 单侧汇总：lost=战损(死+伤)，wounded=伤兵，dead=永久死兵，remain=可带回兵力 */
  function sideSum(team) {
    const out = {
      dealt: 0, taken: 0, healed: 0, killed: 0, lost: 0, wounded: 0,
      dead: 0, remain: 0, troops: 0, casts: 0, normals: 0, dodges: 0, crits: 0, heroes: []
    };
    const list = (team && team.heroes) || [];
    for (const h of list) {
      const st = h.stats || {};
      const lost = num(h.lost);
      const wounded = num(h.wounded);
      out.dealt += num(st.dealt);
      out.taken += num(st.taken);
      out.healed += num(st.healed);
      out.killed += num(st.kills);
      out.lost += lost;
      out.wounded += wounded;
      out.dead += Math.max(0, lost - wounded);
      out.troops += num(h.troops);
      out.remain += num(h.troops) + wounded;
      out.casts += num(st.tactics);
      out.normals += num(st.normalAttacks);
      out.dodges += num(st.dodges);
      out.crits += num(st.crits);
      out.heroes.push({
        name: h.name, lost: lost, wounded: wounded,
        remain: num(h.troops) + wounded, dealt: num(st.dealt),
        taken: num(st.taken), casts: num(st.tactics)
      });
    }
    return out;
  }

  function runMetrics(res) {
    const a = sideSum(res && res.teams && res.teams.A);
    const b = sideSum(res && res.teams && res.teams.B);
    return {
      winner: res.winner, rounds: num(res.rounds),
      aLoss: a.lost, bLoss: b.lost,
      aWounded: a.wounded, bWounded: b.wounded,
      aRemain: a.remain, bRemain: b.remain
    };
  }

  function outcomeScore(got, real) {
    if (!real) return 0.5;
    if (got === real) return 1;
    return (got === 'draw' || real === 'draw') ? 0.3 : 0;
  }

  function matchScore(m, target) {
    let sum = 0;
    for (const d of DIMS) {
      sum += d.w * (d.key === 'outcome'
        ? outcomeScore(m.winner, target && target.winner)
        : dimScore(m[d.key], target && target[d.key]));
    }
    return sum;
  }

  const emptySide = () => ({
    dealt: 0, taken: 0, healed: 0, killed: 0, lost: 0, wounded: 0, dead: 0,
    remain: 0, troops: 0, casts: 0, normals: 0, dodges: 0, crits: 0, heroes: {}
  });

  /* 随机波动区间：战法发动率和伤害浮动决定「单局结果」本来就是一串分布，
   * 实测战报只是其中一次抽样。所以判定模拟器有没有问题，不能只看均值差，
   * 要先看实测值落不落在模拟分布的 p5~p95 里。用蓄水池抽样存固定条数，
   * 10 万次也不会把内存和 postMessage 打爆。 */
  const ENV_KEYS = DIMS.filter(d => d.key !== 'outcome').map(d => d.key);
  const ENV_SIZE = 1500;
  function newEnv() {
    const out = { n: 0, s: {} };
    for (const k of ENV_KEYS) out.s[k] = [];
    return out;
  }
  function pushEnv(env, m) {
    env.n += 1;
    for (const k of ENV_KEYS) {
      const arr = env.s[k];
      const v = num(m[k]);
      if (arr.length < ENV_SIZE) arr.push(v);
      else {
        const j = Math.floor(Math.random() * env.n);
        if (j < ENV_SIZE) arr[j] = v;
      }
    }
  }
  function downsample(pool) {
    for (let i = 0; i < ENV_SIZE; i++) {
      const j = i + Math.floor(Math.random() * (pool.length - i));
      const t = pool[i]; pool[i] = pool[j]; pool[j] = t;
    }
    pool.length = ENV_SIZE;
    return pool;
  }
  function mergeEnv(dst, src) {
    if (!src || !src.s) return dst;
    dst.n += src.n;
    for (const k of ENV_KEYS) {
      const pool = dst.s[k].concat(src.s[k] || []);
      dst.s[k] = pool.length > ENV_SIZE ? downsample(pool) : pool;
    }
    return dst;
  }
  function quantile(arr, q) {
    if (!arr || !arr.length) return null;
    const s = arr.slice().sort((a, b) => a - b);
    const i = (s.length - 1) * q;
    const lo = Math.floor(i), hi = Math.ceil(i);
    return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (i - lo);
  }
  function envSummary(env) {
    const out = { n: env ? env.n : 0, dims: {} };
    if (!env || !env.n) return out;
    for (const k of ENV_KEYS) {
      out.dims[k] = {
        p05: quantile(env.s[k], 0.05),
        p50: quantile(env.s[k], 0.50),
        p95: quantile(env.s[k], 0.95),
        mean: env.s[k].reduce((a, b) => a + b, 0) / Math.max(1, env.s[k].length)
      };
    }
    return out;
  }
  /* 逐维判断实测是否被随机波动解释得通；落在区间内=可解释，越界=真偏差 */
  function envelopeCheck(env, real) {
    const out = { n: env ? env.n : 0, rows: [], inside: 0, outside: 0, enough: !!env && env.n >= 300 };
    if (!out.enough || !real) return out;
    for (const d of DIMS) {
      if (d.key === 'outcome') continue;
      const rv = real[d.key];
      if (rv == null) continue;
      const e = env.dims ? env.dims[d.key] : null;
      if (!e || e.p05 == null) continue;
      const inside = num(rv) >= e.p05 && num(rv) <= e.p95;
      out.rows.push({
        key: d.key, label: d.label, weight: d.w, real: Math.round(rv),
        p05: Math.round(e.p05), p50: Math.round(e.p50), p95: Math.round(e.p95), inside
      });
      if (inside) out.inside++; else out.outside++;
    }
    out.total = out.rows.length;
    return out;
  }

  function newDetail() {
    return { n: 0, roundsHist: {}, roundsSum: 0, A: emptySide(), B: emptySide(), tactics: {}, meta: {}, env: newEnv() };
  }
  function pushSide(d, sum) {
    d.dealt += sum.dealt; d.taken += sum.taken; d.healed += sum.healed;
    d.killed += sum.killed; d.lost += sum.lost; d.wounded += sum.wounded;
    d.dead += sum.dead; d.remain += sum.remain; d.troops += sum.troops;
    d.casts += sum.casts; d.normals += sum.normals;
    d.dodges += sum.dodges; d.crits += sum.crits;
    for (const h of sum.heroes) {
      const e = d.heroes[h.name] || (d.heroes[h.name] = { lost: 0, wounded: 0, remain: 0, dealt: 0, taken: 0, casts: 0 });
      e.lost += h.lost; e.wounded += h.wounded; e.remain += h.remain;
      e.dealt += h.dealt; e.taken += h.taken; e.casts += h.casts;
    }
  }
  function addRun(detail, res, a, b) {
    detail.n += 1;
    const rd = num(res.rounds);
    detail.roundsSum += rd;
    detail.roundsHist[rd] = (detail.roundsHist[rd] || 0) + 1;
    pushSide(detail.A, a);
    pushSide(detail.B, b);
    pushEnv(detail.env, runMetrics(res));
    for (const u of (res.units || [])) {
      const ts = u.tacticStats || {};
      const own = {};
      for (const t of (u.tactics || [])) own[String(t.id)] = t;
      for (const k of Object.keys(ts)) {
        if (k === 'normal') continue;
        const e = ts[k];
        const t = detail.tactics[k] || (detail.tactics[k] = { hero: u.name, side: u.side, casts: 0, tries: 0, damage: 0, heal: 0 });
        t.casts += num(e.casts); t.tries += num(e.tries); t.damage += num(e.damage); t.heal += num(e.heal);
        if (!detail.meta[k]) {
          const src = own[k] || {};
          detail.meta[k] = {
            name: src.name || k, level: src.level == null ? null : src.level,
            probability: src.probability == null ? null : src.probability,
            kind: src.kind || '', source: src.source || ''
          };
        }
      }
    }
  }
  function mergeDetail(target, src) {
    if (!src) return target;
    target.n += src.n;
    target.roundsSum += src.roundsSum;
    for (const k of Object.keys(src.roundsHist)) {
      target.roundsHist[k] = (target.roundsHist[k] || 0) + src.roundsHist[k];
    }
    for (const side of ['A', 'B']) {
      const t = target[side], s = src[side];
      for (const k of Object.keys(t)) {
        if (k === 'heroes') continue;
        t[k] += s[k] || 0;
      }
      for (const name of Object.keys(s.heroes)) {
        const e = t.heroes[name] || (t.heroes[name] = { lost: 0, wounded: 0, remain: 0, dealt: 0, taken: 0, casts: 0 });
        const v = s.heroes[name];
        e.lost += v.lost; e.wounded += v.wounded; e.remain += v.remain;
        e.dealt += v.dealt; e.taken += v.taken; e.casts += v.casts;
      }
    }
    for (const id of Object.keys(src.tactics)) {
      const t = target.tactics[id] || (target.tactics[id] = { hero: src.tactics[id].hero, side: src.tactics[id].side, casts: 0, tries: 0, damage: 0, heal: 0 });
      t.casts += src.tactics[id].casts; t.tries += src.tactics[id].tries;
      t.damage += src.tactics[id].damage; t.heal += src.tactics[id].heal;
    }
    for (const id of Object.keys(src.meta || {})) {
      if (!target.meta[id]) target.meta[id] = src.meta[id];
    }
    mergeEnv(target.env, src.env);
    return target;
  }

  /* 把 N 局累加值折算成「场均」，并给出与真实战报的逐维误差 */
  function toAverages(detail, winnerCounts) {
    const n = Math.max(1, detail.n);
    const per = s => ({
      dealt: s.dealt / n, taken: s.taken / n, healed: s.healed / n, killed: s.killed / n,
      lost: s.lost / n, wounded: s.wounded / n, dead: s.dead / n,
      remain: s.remain / n, troops: s.troops / n, casts: s.casts / n,
      normals: s.normals / n, dodges: s.dodges / n, crits: s.crits / n
    });
    const roundsHist = {};
    for (const k of Object.keys(detail.roundsHist)) roundsHist[k] = detail.roundsHist[k] / n;
    const total = Math.max(1, (winnerCounts.wins + winnerCounts.draws + winnerCounts.losses));
    return {
      n: detail.n,
      avgRounds: detail.roundsSum / n,
      roundsHist,
      winRate: { A: winnerCounts.wins / total, draw: winnerCounts.draws / total, B: winnerCounts.losses / total },
      A: per(detail.A), B: per(detail.B),
      heroes: {
        A: Object.keys(detail.A.heroes).map(k => Object.assign({ name: k }, divHero(detail.A.heroes[k], n))),
        B: Object.keys(detail.B.heroes).map(k => Object.assign({ name: k }, divHero(detail.B.heroes[k], n)))
      },
      tactics: Object.keys(detail.tactics).map(id => {
        const m = (detail.meta && detail.meta[id]) || {};
        const t = detail.tactics[id];
        return {
          id, name: m.name || id, kind: m.kind || '', level: m.level == null ? null : m.level,
          statedProb: m.probability == null ? null : m.probability,
          hero: t.hero, side: t.side,
          casts: t.casts / n, tries: (t.tries || 0) / n,
          rate: t.tries > 0 ? t.casts / t.tries : null,
          damage: t.damage / n,
          heal: t.heal / n
        };
      }).sort((x, y) => y.casts - x.casts),
      envelope: envSummary(detail.env)
    };
  }
  function divHero(h, n) {
    return { lost: h.lost / n, wounded: h.wounded / n, remain: h.remain / n, dealt: h.dealt / n, taken: h.taken / n, casts: h.casts / n };
  }

  function grade(score) {
    if (score >= 0.90) return { label: 'S', text: '高度吻合' };
    if (score >= 0.80) return { label: 'A', text: '精度良好' };
    if (score >= 0.65) return { label: 'B', text: '基本可用' };
    if (score >= 0.45) return { label: 'C', text: '偏差明显' };
    return { label: 'D', text: '严重偏离' };
  }

  /* 逐维对比表：real 缺失（null）的维度标记为不可比，不参与加权 */
  function compareDims(real, avg) {
    const simOf = key => {
      if (key === 'outcome') return null;
      const side = key[0] === 'a' ? 'A' : 'B';
      const field = { Loss: 'lost', Wounded: 'wounded', Remain: 'remain' }[key.slice(1).replace(/^./, c => c.toUpperCase())];
      return avg[side] ? avg[side][field] : 0;
    };
    return DIMS.map(d => {
      const row = { key: d.key, label: d.label, weight: d.w };
      if (d.key === 'outcome') {
        row.real = real.winnerText || '—';
        row.sim = `${(avg.winRate.A * 100).toFixed(1)}% / ${(avg.winRate.B * 100).toFixed(1)}% / 平 ${(avg.winRate.draw * 100).toFixed(1)}%`;
        row.score = outcomeScore(avg.dominantWinner, real.winner);
        row.error = 1 - row.score;
        return row;
      }
      const rv = real[d.key], sv = simOf(d.key);
      row.real = rv == null ? null : Math.round(rv);
      row.sim = Math.round(sv);
      row.score = rv == null ? null : dimScore(sv, rv);
      row.error = rv == null ? null : (1 - row.score);
      row.direction = rv == null ? null : (sv > rv * 1.02 ? 'high' : sv < rv * 0.98 ? 'low' : 'ok');
      row.rel = rv == null || rv === 0 ? null : (sv - rv) / Math.max(Math.abs(rv), 50);
      return row;
    });
  }

  function weightedScore(rows) {
    let sum = 0, wsum = 0;
    for (const r of rows) {
      if (r.score == null) continue;
      sum += r.weight * r.score;
      wsum += r.weight;
    }
    return wsum > 0 ? sum / wsum : 0;
  }

  STZB.compare = {
    DIMS, ENV_KEYS, num, dimScore, sideSum, runMetrics, matchScore, outcomeScore,
    newDetail, addRun, mergeDetail, toAverages, compareDims, weightedScore, grade,
    quantile, envSummary, envelopeCheck
  };
})(typeof self !== 'undefined' ? self : window);
