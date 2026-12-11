/* =========================================================================
   compare-pro.js —— 安卓端「实报比对」完整版
   与网页端 compare.js 同一套口径：
     真实战报 → 本机模拟器（隐藏 iframe，postMessage）重跑 N 局
     → 7 维加权吻合度（战损/伤兵/可带回/胜负）→ S~D 评级
     → p5~p95 随机波动判定 → 偏差归因 → 本机记录
   引擎协议 stzb-compare / stzb-compare-progress / stzb-compare-result
   与 simulator/js/app.js 完全一致，无需改引擎。
   ========================================================================= */

var CP = {
  rows: [], page: 0, size: 12, total: 0, kw: '', res: '',
  sel: null, tab: 'list',
  runs: 2000, maxRounds: 8, facility: true, realTroop: true, realAlloc: true,
  busy: false, prog: '', err: '', data: null, dims: null, env: null, attrs: [], recSaved: false
};

var CP_WEIGHTS = { aLoss: 0.20, bLoss: 0.20, aWounded: 0.11, bWounded: 0.11, aRemain: 0.08, bRemain: 0.08, outcome: 0.22 };
var CP_LABEL = {
  aLoss: '攻方战损', bLoss: '守方战损', aWounded: '攻方伤兵', bWounded: '守方伤兵',
  aRemain: '攻方可带回', bRemain: '守方可带回', outcome: '胜负结果'
};

function cpWinner(code) {
  var n = Number(code);
  if ([1, 2, 3, 4, 5, 10, 18].indexOf(n) >= 0) return 'A';
  if (n === 0) return 'B';
  if ([6, 7, 8, 13].indexOf(n) >= 0) return 'draw';
  return null;
}
function cpSafe(v) { return (v === null || v === undefined) ? '' : String(v); }
function cpHeroName(h) { return cpSafe(h && h.name).split('|')[0] || '？'; }
function cpTroopOf(h) { return cpSafe(h && h.name).split('|')[1] || cpSafe(h && h.troopName); }

/* 真实战报只有兵力口径：战损=满兵-现兵，伤兵=siSoldier，可带回=现兵+伤兵 */
function cpRealOf(heroes) {
  var out = { loss: 0, wounded: 0, remain: 0, full: 0, dead: 0, heroes: [] };
  (heroes || []).forEach(function (h) {
    var full = Number(h.fullSoldier) || 0;
    var cur = Number(h.curSoldier) || 0;
    var si = Number(h.siSoldier) || 0;
    var loss = Math.max(0, full - cur);
    out.full += full; out.loss += loss; out.wounded += si;
    out.dead += Math.max(0, loss - si); out.remain += cur + si;
    var pairs = [1, 2, 3].map(function (i) {
      return { name: h['skill' + i + 'Name'], lv: Number(h['skill' + i + 'Lv']) || 0 };
    }).filter(function (p) { return p.name; });
    out.heroes.push({
      name: cpHeroName(h), pos: h.posName || '', level: h.level || 1, red: h.a1 || 0,
      troop: cpTroopOf(h), full: full, cur: cur, si: si, loss: loss,
      exp: Number(h.exp) || 0, attrs: (h.attrs && typeof h.attrs === 'object') ? h.attrs : null,
      troopName: h.troopName || '', troopSystem: h.troopSystem || '',
      troopCode: Number(h.troopCode) || 0, troopAdvance: Number(h.troopAdvance) || 0,
      skills: pairs.map(function (p) { return p.name; }),
      levels: pairs.map(function (p) { return p.lv; }),
      gear: h.gearName || '', gearLevel: Number(h.gearLevel) || 0,
      fourth: cpSafe(h.attrName).split('|')[0].trim()
    });
  });
  return out;
}

function cpTargetOf(row) {
  var a = cpRealOf(row.attackHeroInfo);
  var b = cpRealOf(row.defendHeroInfo);
  return {
    aLoss: a.loss, bLoss: b.loss, aWounded: a.wounded, bWounded: b.wounded,
    aRemain: a.remain, bRemain: b.remain, aFull: a.full, bFull: b.full,
    winner: cpWinner(row.result), winnerText: row.resultStr || '未知'
  };
}

function cpHeroesPayload(arr) {
  return (arr || []).map(function (h) {
    return {
      name: h.name, level: h.level, a1: h.a1, posName: h.posName,
      id: Number(h.id) || 0,
      fullSoldier: h.fullSoldier, curSoldier: h.curSoldier, siSoldier: h.siSoldier,
      skill1Name: h.skill1Name, skill1Lv: h.skill1Lv, skill1Id: Number(h.skill1Id) || 0,
      skill2Name: h.skill2Name, skill2Lv: h.skill2Lv, skill2Id: Number(h.skill2Id) || 0,
      skill3Name: h.skill3Name, skill3Lv: h.skill3Lv, skill3Id: Number(h.skill3Id) || 0,
      gearName: h.gearName, gearLevel: h.gearLevel,
      attr: h.attr, attrName: h.attrName,
      attrs: h.attrs || null, troopName: h.troopName || '',
      troopSystem: h.troopSystem || '', troopAdvance: Number(h.troopAdvance) || 0,
      troopCode: Number(h.troopCode) || 0
    };
  });
}

/* ---------------------------- 隐藏引擎帧 ---------------------------- */
function cpEnsureFrame() {
  var f = document.getElementById('cpFrame');
  if (!f) {
    var wrap = document.createElement('div');
    wrap.id = 'cpFrameWrap';
    wrap.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden';
    wrap.innerHTML = '<iframe id="cpFrame" style="width:1px;height:1px;border:0"></iframe>';
    document.body.appendChild(wrap);
    f = document.getElementById('cpFrame');
  }
  if (f.getAttribute('data-ready') === '1') return Promise.resolve(f);
  if (f._cpPromise) return f._cpPromise;
  f._cpPromise = new Promise(function (resolve, reject) {
    var done = false;
    var timer = setTimeout(function () {
      if (done) return; done = true;
      window.removeEventListener('message', onReady);
      f._cpPromise = null;
      reject(new Error('比对引擎加载超时，请返回重进本页重试'));
    }, 60000);
    function onReady(ev) {
      if (ev.source !== f.contentWindow) return;
      if ((ev.data || {}).type !== 'stzb-ready') return;
      done = true; clearTimeout(timer);
      window.removeEventListener('message', onReady);
      f.setAttribute('data-ready', '1');
      resolve(f);
    }
    window.addEventListener('message', onReady);
    if (!f.getAttribute('src')) f.src = 'simulator/index.html?embed=1&v=' + Date.now();
  });
  return f._cpPromise;
}

function cpRunCompare(row, opts) {
  var id = 'c' + Date.now() + '_' + Math.floor(Math.random() * 1e4);
  return cpEnsureFrame().then(function (frame) {
    return new Promise(function (resolve, reject) {
      var guard = setTimeout(function () {
        window.removeEventListener('message', onMsg);
        reject(new Error('比对超时：请降低模拟次数后重试'));
      }, opts.timeout || 900000);
      function onMsg(ev) {
        var m = ev.data || {};
        if (m.id !== id) return;
        if (m.type === 'stzb-compare-progress') {
          if (opts.onProgress) opts.onProgress(m.done, m.total, m.threads);
          return;
        }
        if (m.type !== 'stzb-compare-result') return;
        window.removeEventListener('message', onMsg);
        clearTimeout(guard);
        if (m.ok) resolve(m.data);
        else reject(new Error(m.error || '比对推演失败'));
      }
      window.addEventListener('message', onMsg);
      frame.contentWindow.postMessage({
        type: 'stzb-compare', id: id,
        attacker: { name: row.attackName || '攻方', heroes: cpHeroesPayload(row.attackHeroInfo) },
        defender: { name: row.defendName || '守方', heroes: cpHeroesPayload(row.defendHeroInfo) },
        target: cpTargetOf(row),
        runs: opts.runs, seed: opts.seed, maxRounds: opts.maxRounds,
        terrain: opts.terrain, morale: opts.morale,
        facilities: opts.facilities, realTroop: opts.realTroop, realAlloc: opts.realAlloc,
        calibration: opts.calibration || null
      }, '*');
    });
  });
}

/* ---------------------------- 打分 ---------------------------- */
function cpDimScore(sim, real) {
  var base = Math.max(Math.abs(real), 50);
  return Math.max(0, 1 - Math.abs(sim - real) / base);
}
function cpOutcomeScore(avg, realWinner) {
  if (!realWinner) return 0.5;
  var rate = realWinner === 'A' ? avg.winRate.A : realWinner === 'B' ? avg.winRate.B : avg.winRate.draw;
  return Math.max(0, 1 - Math.abs(rate - 1) * 0.9);
}
function cpBuildDims(real, avg) {
  var rows = [];
  function put(key, rv, sv, extra) {
    var row = { key: key, label: CP_LABEL[key], weight: CP_WEIGHTS[key], real: rv, sim: sv };
    if (extra) for (var k in extra) row[k] = extra[k];
    if (row.score == null) { row.score = cpDimScore(sv, rv); row.error = 1 - row.score; }
    if (row.direction == null) {
      row.direction = row.score >= 0.9 ? 'ok' : (sv > rv * 1.02 ? 'high' : (sv < rv * 0.98 ? 'low' : 'ok'));
    }
    rows.push(row);
  }
  [['aLoss', 'A', 'lost'], ['bLoss', 'B', 'lost'], ['aWounded', 'A', 'wounded'],
   ['bWounded', 'B', 'wounded'], ['aRemain', 'A', 'remain'], ['bRemain', 'B', 'remain']].forEach(function (d) {
    put(d[0], Math.round(real[d[0]]), Math.round(avg[d[1]][d[2]]));
  });
  var os = cpOutcomeScore(avg, real.winner);
  put('outcome', null, null, {
    score: os,
    realText: real.winnerText || '—',
    simText: '胜 ' + (avg.winRate.A * 100).toFixed(1) + '% / 负 ' + (avg.winRate.B * 100).toFixed(1) + '% / 平 ' + (avg.winRate.draw * 100).toFixed(1) + '%',
    direction: os >= 0.8 ? 'ok' : 'low',
    dirText: os >= 0.8 ? '一致' : (os >= 0.5 ? '偶有复现' : '未复现该结果')
  });
  return rows;
}
function cpTotalScore(dims) {
  var s = 0, w = 0;
  dims.forEach(function (d) { if (d.score == null) return; s += d.weight * d.score; w += d.weight; });
  return w > 0 ? s / w : 0;
}
function cpGrade(score) {
  if (score >= 0.9) return { label: 'S', text: '高度吻合', color: '#1f9d55' };
  if (score >= 0.8) return { label: 'A', text: '精度良好', color: '#3a9d5d' };
  if (score >= 0.65) return { label: 'B', text: '基本可用', color: '#b7791f' };
  if (score >= 0.45) return { label: 'C', text: '偏差明显', color: '#c05621' };
  return { label: 'D', text: '严重偏离', color: '#c53030' };
}
function cpEnvelope(real, avg) {
  var env = avg && avg.envelope;
  var out = { n: env ? env.n : 0, rows: [], inside: 0, outside: 0, total: 0, enough: false, verdict: 'few' };
  if (!env || !env.dims || env.n < 300) return out;
  out.enough = true;
  ['aLoss', 'bLoss', 'aWounded', 'bWounded', 'aRemain', 'bRemain'].forEach(function (k) {
    var e = env.dims[k], rv = real[k];
    if (!e || rv == null || e.p05 == null) return;
    var inside = rv >= e.p05 && rv <= e.p95;
    out.rows.push({ label: CP_LABEL[k], real: Math.round(rv), p05: Math.round(e.p05), p50: Math.round(e.p50), p95: Math.round(e.p95), inside: inside });
    out.total++; if (inside) out.inside++; else out.outside++;
  });
  var rate = real.winner === 'A' ? avg.winRate.A : real.winner === 'B' ? avg.winRate.B : avg.winRate.draw;
  out.winnerRate = rate; out.winnerInside = rate >= 0.05;
  out.total++; if (out.winnerInside) out.inside++; else out.outside++;
  out.coverage = out.total ? out.inside / out.total : 0;
  out.verdict = out.coverage >= 0.8 ? 'explained' : (out.coverage >= 0.5 ? 'partial' : 'systematic');
  return out;
}
function cpSkillLevels(row) {
  var all = [];
  ['attackHeroInfo', 'defendHeroInfo'].forEach(function (side) {
    (row[side] || []).forEach(function (h) {
      [h.skill1Lv, h.skill2Lv, h.skill3Lv].forEach(function (v) { var n = Number(v); if (n > 0) all.push(n); });
    });
  });
  if (!all.length) return { n: 0, avg: 10, below: 0 };
  return { n: all.length, avg: all.reduce(function (a, b) { return a + b; }, 0) / all.length, below: all.filter(function (v) { return v < 10; }).length };
}
function cpAttribute(row, real, avg, dims, data, env) {
  var out = [];
  function push(level, title, detail) { out.push({ level: level, title: title, detail: detail }); }
  var worst = dims.filter(function (d) { return d.error != null; }).sort(function (a, b) { return b.error - a.error; })[0];
  var lv = cpSkillLevels(row);
  var explained = !!env && env.verdict === 'explained';
  var noTreasure = 0, allocFrom = 0, allocPts = 0, totalHeroes = 0;
  [data.attacker, data.defender].forEach(function (t) {
    (t.heroes || []).forEach(function (h) {
      totalHeroes++;
      if (h.treasure) noTreasure++;
      if (h.allocFromReport) allocFrom++;
      allocPts += Number(h.allocTotal) || 0;
    });
  });
  if (lv.below > 0) push('low', '战法等级已按实战复刻（' + lv.below + '/' + lv.n + ' 个低于满级，均 ' + lv.avg.toFixed(1) + ' 级）',
    '模拟器按「1 级 50% → 满级 100%」线性折算伤害率与发动率，固定属性点数不缩放。');
  if (!CP.facility) push('low', '已关闭城建设施加成', '按「无设施」重跑，适合野战；若实战一方设施等级很高，模拟侧会偏低。');
  else push('low', '城建设施按满级全开', '战报不提供设施等级，模拟器默认满设施；实战设施不满时模拟侧会系统性偏高。');
  if (allocFrom) push('low', allocFrom + '/' + totalHeroes + ' 名武将的加点已按战报属性表还原（共 ' + Math.round(allocPts) + ' 点）',
    '属性表口径为「成长×(等级−1) ＋ 加点」，减掉成长即玩家真实加点。');
  else if (totalHeroes) push('mid', '加点方案未知，按成长最高属性分配', '这封战报没有属性表（旧数据）。玩家若走均衡或谋略加点，面板会有百分之几到十几的偏差。');
  if (noTreasure) push('mid', '宝物词条明细不全（' + noTreasure + ' 件）', '数据端只给宝物名称、强化等级和高强化第四词条，其余词条按默认组合推算。');
  var rA = real.aLoss > 0 ? real.aWounded / real.aLoss : null;
  var sA = avg.A.lost > 0 ? avg.A.wounded / avg.A.lost : null;
  if (rA != null && sA != null && Math.abs(rA - sA) > 0.12 && !explained) {
    push('high', '伤兵占比实测 ' + (rA * 100).toFixed(1) + '%，模拟 ' + (sA * 100).toFixed(1) + '%',
      '实测更低说明这局拖的回合更长或有武将阵亡，模拟倾向更快结束，即单回合伤害偏高。');
  }
  if ((real.aLoss + real.bLoss) > (real.aFull + real.bFull) * 1.05) {
    push('high', '实测战损超过两队满兵力', '该战报是多场连战累计结果，模拟器只重跑单场，口径不可比。');
  }
  if (worst && worst.error > 0.5 && worst.key !== 'outcome' && !explained) {
    push(env && env.verdict === 'partial' ? 'mid' : 'high',
      worst.label + '偏差最大（实测 ' + fmtN(worst.real) + '，模拟均值 ' + fmtN(worst.sim) + '）',
      worst.direction === 'high' ? '模拟侧偏高：优先下调战法伤害率或发动率系数。' : '模拟侧偏低：优先上调战法伤害率或发动率系数。');
  }
  var rate = real.winner === 'A' ? avg.winRate.A : real.winner === 'B' ? avg.winRate.B : avg.winRate.draw;
  if (real.winner && rate > 0.3 && rate < 0.7) {
    push('low', '该结果本身胜率仅 ' + (rate * 100).toFixed(1) + '%', '胜负处于随机波动主导区间，单场不一致属正常，不足以判定引擎有问题。');
  }
  if (explained) push('low', env.inside + '/' + env.total + ' 个维度的实测值落在模拟 p5~p95 区间内',
    '这场战报属于模拟分布内的正常抽样，不需要调整系数，也不能据此判定引擎有结构问题。');
  if (data.best) push('low', '最接近的一局吻合度 ' + (data.best.score * 100).toFixed(1) + '%（' + data.best.rounds + ' 回合，种子 ' + data.best.seed + '）',
    '这是全部采样中最贴近实测的一局，可用它对照逐武将明细。');
  return out.sort(function (a, b) { return ({ high: 0, mid: 1, low: 2 }[a.level] - { high: 0, mid: 1, low: 2 }[b.level]); });
}

/* ---------------------------- 记录 ---------------------------- */
function cpRecords() {
  try { return JSON.parse(localStorage.getItem('stzb.cp.records.v1') || '[]') || []; } catch (e) { return []; }
}
function cpSaveRecord(rec) {
  var list = cpRecords();
  list.unshift(rec);
  if (list.length > 40) list = list.slice(0, 40);
  try { localStorage.setItem('stzb.cp.records.v1', JSON.stringify(list)); } catch (e) {}
}
function cpClearRecords() {
  try { localStorage.removeItem('stzb.cp.records.v1'); } catch (e) {}
  toast('本机比对记录已清空');
  drawComparePro();
}

/* ---------------------------- 列表 ---------------------------- */
function renderBattleComparePro() {
  CP.tab = 'list'; CP.sel = null; CP.data = null; CP.dims = null; CP.env = null; CP.err = '';
  cpLoad(0);
}

function cpLoad(page) {
  CP.page = page;
  $('view').innerHTML = loadingBox('正在读取全盟战报…');
  gGet('/game/battleReport/other/new', { keyword: CP.kw.trim(), result: CP.res, page: page, size: CP.size }, 60)
    .then(function (d) {
      var rows = (d && d.content) || [];
      CP.total = num(d && d.totalElements) || rows.length;
      CP.rows = rows;
      drawComparePro();
    })
    .catch(function (e) {
      CP.rows = []; CP.total = 0; CP.err = (e && e.message) || '接口不可用';
      drawComparePro();
    });
}

function cpHeroNames(list) {
  var names = (list || []).map(function (h) { return cpHeroName(h); });
  return names.join(' / ') || '无详细阵容';
}

function drawComparePro() {
  var recs = cpRecords();
  var last = recs[0];
  var h = '<div class="card tight">' +
    '<div class="row"><b>实报比对 · 模拟器重跑</b><span style="flex:1"></span>' +
      '<button class="mini" id="cpRecs">记录 ' + recs.length + '</button></div>' +
    '<div class="hint" style="margin-top:4px">选一封实战战报，用本机模拟器按同样阵容重跑，逐维对比兵力与胜负，给出 S~D 吻合度并推测偏差来源。全程在本机计算。</div>' +
    (last ? '<div class="meta" style="margin-top:6px">最近：' + esc(last.aName) + ' vs ' + esc(last.bName) + ' · 吻合度 ' + (last.score * 100).toFixed(1) + '%（' + esc(last.grade) + '）</div>' : '') +
  '</div>';

  h += '<div class="card tight" style="margin-top:8px">' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<input id="cpKw" placeholder="玩家 / 地点 / 战报号" value="' + esc(CP.kw) + '" style="flex:1 1 130px;padding:7px;border-radius:9px">' +
      '<select id="cpRes" style="padding:7px;border-radius:9px">' +
        [['', '全部结果'], ['1', '胜利'], ['0', '失败'], ['6', '平局'], ['2', '占领'], ['3', '占城'], ['10', '剿灭']].map(function (o) {
          return '<option value="' + o[0] + '"' + (CP.res === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
        }).join('') +
      '</select>' +
      '<button class="mini" id="cpGo">查询</button>' +
    '</div>' +
  '</div>';

  if (CP.err) h += '<div class="card tight" style="margin-top:8px"><div class="meta">读取失败：' + esc(CP.err) + '</div></div>';

  if (!CP.rows.length) {
    h += '<div class="empty">没有可用的战报<br>数据端抓到战报后会自动出现在这里</div>';
  } else {
    h += '<div class="subt">可比对战报（' + fmtN(CP.total) + ' 封，本页 ' + CP.rows.length + '）</div>';
    h += CP.rows.map(function (r, i) {
      var ok = (r.attackHeroInfo || []).length && (r.defendHeroInfo || []).length;
      return '<div class="card tight" style="margin-top:6px">' +
        '<div class="row"><span class="nm atk" style="font-size:13px">' + esc(fmt(r.attackName)) + '</span>' +
          '<span class="arrow">→</span><span class="nm def" style="font-size:13px">' + esc(fmt(r.defendName)) + '</span>' +
          '<span style="flex:1"></span>' + badge(r.resultStr || '', cpWinner(r.result) === 'A' ? 'win' : (cpWinner(r.result) === 'draw' ? 'draw' : 'lose')) + '</div>' +
        '<div class="l2" style="font-size:11.5px;color:var(--sub);margin-top:3px">' +
          esc(fmt(r.timeStr)) + ' · ' + esc(fmt(r.widName)) + ' · 兵力 ' + fmtN(r.attackHp) + ' / ' + fmtN(r.defendHp) + '</div>' +
        '<div class="meta" style="margin-top:4px">' + esc(cpHeroNames(r.attackHeroInfo)) + ' <span class="arrow">VS</span> ' + esc(cpHeroNames(r.defendHeroInfo)) + '</div>' +
        '<div class="row" style="margin-top:6px"><span style="flex:1"></span>' +
          (ok ? '<button class="mini" data-cpcmp="' + i + '" style="border-color:var(--brand);color:var(--brand)">比对这封</button>'
              : '<span class="hint tiny">缺武将明细，无法比对</span>') +
        '</div></div>';
    }).join('');
    var p = CP.page;
    h += '<div class="row" style="margin-top:10px;gap:8px">' +
      '<button class="mini" id="cpPrev"' + (p <= 0 ? ' disabled' : '') + '>上一页</button>' +
      '<span style="flex:1;text-align:center;color:var(--sub);font-size:12px">第 ' + (p + 1) + ' 页</span>' +
      '<button class="mini" id="cpNext"' + ((p + 1) * CP.size >= CP.total ? ' disabled' : '') + '>下一页</button></div>';
  }

  $('view').innerHTML = h;
  var go = $('cpGo'); if (go) go.onclick = function () { CP.kw = $('cpKw').value; CP.res = $('cpRes').value; cpLoad(0); };
  var kw = $('cpKw'); if (kw) kw.onkeydown = function (e) { if (e.key === 'Enter') go.click(); };
  var pr = $('cpPrev'); if (pr) pr.onclick = function () { if (CP.page > 0) cpLoad(CP.page - 1); };
  var nx = $('cpNext'); if (nx) nx.onclick = function () { cpLoad(CP.page + 1); };
  var rc = $('cpRecs'); if (rc) rc.onclick = drawCpRecords;
  document.querySelectorAll('[data-cpcmp]').forEach(function (b) {
    b.onclick = function () { cpOpen(CP.rows[num(b.dataset.cpcmp)]); };
  });
}

function drawCpRecords() {
  var recs = cpRecords();
  var h = '<div class="card tight"><div class="row"><b>本机比对记录</b><span style="flex:1"></span>' +
    '<button class="mini" id="cpBack">返回</button></div>' +
    '<div class="hint" style="margin-top:4px">只存本机，最多 40 条，不上传。</div></div>';
  if (!recs.length) h += '<div class="empty">还没有比对记录</div>';
  else {
    h += recs.map(function (r) {
      return '<div class="card tight" style="margin-top:6px">' +
        '<div class="row"><b style="font-size:13px">' + esc(r.aName) + ' vs ' + esc(r.bName) + '</b>' +
          '<span style="flex:1"></span><span class="badge ' + (r.score >= 0.8 ? 'win' : (r.score >= 0.65 ? 'gold' : 'lose')) + '">' +
          (r.score * 100).toFixed(1) + '% ' + esc(r.grade) + '</span></div>' +
        '<div class="meta">' + esc(r.at) + ' · ' + fmtN(r.runs) + ' 局 · ' + esc(r.result || '') + '</div></div>';
    }).join('');
  }
  h += '<button class="mini" id="cpClear" style="margin-top:10px;width:100%">清空本机记录</button>';
  $('view').innerHTML = h;
  $('cpBack').onclick = drawComparePro;
  $('cpClear').onclick = cpClearRecords;
}

/* ---------------------------- 详情 ---------------------------- */
function cpOpen(row) {
  CP.sel = row; CP.tab = 'detail'; CP.data = null; CP.dims = null; CP.env = null;
  CP.attrs = null; CP.err = ''; CP.recSaved = false;
  drawCpDetail();
}

function cpHeroTable(heroes, title) {
  var t = '<div class="subt">' + title + '</div><div class="card tight">';
  (heroes || []).forEach(function (h) {
    var pct = h.full > 0 ? Math.round(h.cur / h.full * 100) : 0;
    t += '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
      '<div class="row"><b style="font-size:12.5px">' + esc(h.pos) + ' ' + esc(h.name) + '</b>' +
        '<span class="meta">Lv' + h.level + (h.red ? ' · ' + h.red + '红' : '') + (h.troop ? ' · ' + esc(h.troop) : '') + '</span>' +
        '<span style="flex:1"></span><span class="meta">' + fmtN(h.cur) + '/' + fmtN(h.full) + '</span></div>' +
      '<div style="height:4px;background:rgba(120,140,130,.22);border-radius:3px;margin-top:4px;overflow:hidden">' +
        '<div style="height:4px;width:' + pct + '%;background:' + (pct > 60 ? '#3a9d5d' : (pct > 25 ? '#b7791f' : '#c53030')) + '"></div></div>' +
      '<div class="meta" style="margin-top:3px">' + esc(h.skills.map(function (s, i) { return s + (h.levels[i] ? '(' + h.levels[i] + ')' : ''); }).join(' · ') || '无战法数据') +
        (h.gear ? ' · ' + esc(h.gear) + (h.gearLevel ? '+' + h.gearLevel : '') : '') +
        (h.fourth ? ' · ' + esc(h.fourth) : '') + '</div>' +
    '</div>';
  });
  return t + '</div>';
}

function drawCpDetail() {
  var row = CP.sel;
  if (!row) { drawComparePro(); return; }
  var real = cpTargetOf(row);
  var a = cpRealOf(row.attackHeroInfo), b = cpRealOf(row.defendHeroInfo);
  var g = CP.dims ? cpGrade(cpTotalScore(CP.dims)) : null;

  var h = '<div class="card tight"><div class="row"><b>实报比对</b><span style="flex:1"></span>' +
    '<button class="mini" id="cpBack">返回列表</button></div>' +
    '<div class="row" style="margin-top:6px"><span class="nm atk">' + esc(fmt(row.attackName)) + '</span>' +
      '<span class="arrow">→</span><span class="nm def">' + esc(fmt(row.defendName)) + '</span>' +
      '<span style="flex:1"></span>' + badge(row.resultStr || '', cpWinner(row.result) === 'A' ? 'win' : (cpWinner(row.result) === 'draw' ? 'draw' : 'lose')) + '</div>' +
    '<div class="meta">' + esc(fmt(row.timeStr)) + ' · ' + esc(fmt(row.widName)) + ' · #' + esc(row.battleId || row.id || '') + '</div></div>';

  h += '<div class="stats" style="margin-top:8px">' +
    statCardStat('攻方战损', fmtN(a.loss), '') + statCardStat('守方战损', fmtN(b.loss), '') +
    statCardStat('攻方伤兵', fmtN(a.wounded), '') + statCardStat('守方伤兵', fmtN(b.wounded), '') +
    statCardStat('攻方可带回', fmtN(a.remain), '') + statCardStat('守方可带回', fmtN(b.remain), '') + '</div>';

  h += cpHeroTable(a.heroes, '攻方阵容（实测）');
  h += cpHeroTable(b.heroes, '守方阵容（实测）');

  h += '<div class="subt">重跑参数</div><div class="card tight">' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<label class="meta">局数 <select id="cpRuns" style="padding:5px;border-radius:7px">' +
        [500, 2000, 10000, 30000].map(function (n) { return '<option value="' + n + '"' + (CP.runs === n ? ' selected' : '') + '>' + fmtN(n) + '</option>'; }).join('') +
      '</select></label>' +
      '<label class="meta">回合 <select id="cpRounds" style="padding:5px;border-radius:7px">' +
        [4, 6, 8].map(function (n) { return '<option value="' + n + '"' + (CP.maxRounds === n ? ' selected' : '') + '>' + n + '</option>'; }).join('') +
      '</select></label>' +
    '</div>' +
    '<div class="row" style="gap:10px;flex-wrap:wrap;margin-top:8px;font-size:12px">' +
      '<label><input type="checkbox" id="cpFac"' + (CP.facility ? ' checked' : '') + '> 城建满级</label>' +
      '<label><input type="checkbox" id="cpTroop"' + (CP.realTroop ? ' checked' : '') + '> 兵种取战报</label>' +
      '<label><input type="checkbox" id="cpAlloc"' + (CP.realAlloc ? ' checked' : '') + '> 加点还原</label>' +
    '</div>' +
    (row.isCity ? '<div class="meta" style="margin-top:6px">该战报发生在城池，将按城池地形重跑。</div>' : '') +
    '<button class="mini" id="cpRun" style="margin-top:10px;width:100%;background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700"' + (CP.busy ? ' disabled' : '') + '>' +
      (CP.busy ? '推演中…' : '本地重跑并比对') + '</button>' +
    '<div id="cpProg" class="meta" style="margin-top:6px;text-align:center">' + esc(CP.busy ? (CP.prog || '准备引擎…') : '') + '</div>' +
  '</div>';

  if (CP.err) h += '<div class="card tight" style="margin-top:8px"><div class="meta" style="color:#c53030">' + esc(CP.err) + '</div></div>';

  if (CP.dims && g) {
    var score = cpTotalScore(CP.dims);
    h += '<div class="card" style="margin-top:10px;text-align:center;border-color:' + g.color + '">' +
      '<div style="font-size:34px;font-weight:800;color:' + g.color + '">' + g.label + '</div>' +
      '<div style="font-size:14px;font-weight:700;color:' + g.color + '">' + g.text + ' · 吻合度 ' + (score * 100).toFixed(1) + '%</div>' +
      '<div class="meta" style="margin-top:4px">' + fmtN(CP.data && CP.data.runs || CP.runs) + ' 局 · ' + esc(String(CP.data && CP.data.threads || '?')) + ' 线程</div>' +
      '<div style="height:6px;background:rgba(120,140,130,.22);border-radius:4px;margin-top:8px;overflow:hidden">' +
        '<div style="height:6px;width:' + (score * 100).toFixed(1) + '%;background:' + g.color + '"></div></div></div>';

    h += '<div class="subt">逐项对比</div><div class="card tight">';
    CP.dims.forEach(function (d) {
      var pct = Math.round((d.score || 0) * 100);
      var rv = d.key === 'outcome' ? d.realText : fmtN(d.real);
      var sv = d.key === 'outcome' ? d.simText : fmtN(d.sim);
      h += '<div style="padding:7px 0;border-bottom:1px solid var(--line)">' +
        '<div class="row"><b style="font-size:12.5px">' + d.label + '</b><span style="flex:1"></span>' +
          '<span class="meta">权重 ' + Math.round(d.weight * 100) + '%</span>' +
          '<span class="badge ' + (pct >= 90 ? 'win' : (pct >= 70 ? 'gold' : 'lose')) + '">' + pct + '%</span></div>' +
        '<div class="meta" style="margin-top:2px">实测 ' + esc(rv) + ' · 模拟 ' + esc(sv) + (d.dirText ? ' · ' + d.dirText : '') + '</div>' +
        '<div style="height:4px;background:rgba(120,140,130,.22);border-radius:3px;margin-top:4px;overflow:hidden">' +
          '<div style="height:4px;width:' + pct + '%;background:' + (pct >= 80 ? '#3a9d5d' : (pct >= 50 ? '#b7791f' : '#c53030')) + '"></div></div>' +
      '</div>';
    });
    h += '</div>';

    if (CP.env && CP.env.enough) {
      var v = CP.env.verdict;
      var vtxt = v === 'explained' ? '随机波动可解释' : (v === 'partial' ? '部分维度超出模拟分布' : '系统性偏离');
      var vcls = v === 'explained' ? 'win' : (v === 'partial' ? 'gold' : 'lose');
      h += '<div class="subt">随机波动判定</div><div class="card tight">' +
        '<div class="row"><b style="font-size:13px">' + vtxt + '</b><span style="flex:1"></span>' +
        '<span class="badge ' + vcls + '">' + CP.env.inside + '/' + CP.env.total + '</span></div>' +
        '<div class="meta" style="margin-top:4px">实测值落在模拟 p5~p95 区间的维度数：' + CP.env.inside + '/' + CP.env.total +
        (CP.env.winnerRate != null ? '；该结果模拟胜率 ' + (CP.env.winnerRate * 100).toFixed(1) + '%' : '') + '</div>' +
        CP.env.rows.map(function (r) {
          return '<div class="kv" style="font-size:11.5px"><span>' + r.label + '</span><b>' + fmtN(r.real) +
            ' <span class="meta">[' + fmtN(r.p05) + '~' + fmtN(r.p95) + ']</span> ' + (r.inside ? '✓' : '✗') + '</b></div>';
        }).join('') + '</div>';
    } else if (CP.env) {
      h += '<div class="card tight" style="margin-top:8px"><div class="meta">模拟局数不足 300，无法做随机波动判定。加大局数后可判断偏差是否只是运气。</div></div>';
    }

    var attrs = cpAttribute(row, real, CP.data.avg, CP.dims, CP.data, CP.env);
    if (attrs.length) {
      h += '<div class="subt">偏差来源推测</div><div class="card tight">';
      attrs.forEach(function (a2) {
        var col = a2.level === 'high' ? '#c53030' : (a2.level === 'mid' ? '#b7791f' : '#3a9d5d');
        h += '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
          '<div style="font-size:12.5px;font-weight:600;color:' + col + '">' + esc(a2.title) + '</div>' +
          '<div class="meta" style="margin-top:2px">' + esc(a2.detail) + '</div></div>';
      });
      h += '</div>';
    }

    var avg = CP.data.avg;
    h += '<div class="subt">战报无法校验的维度</div><div class="card tight">' +
      '<div class="kv"><span>回合分布</span><b>' + esc(Object.keys(avg.roundsHist || {}).sort().map(function (k) {
        return k + '回合 ' + ((avg.roundsHist[k] || 0) * 100).toFixed(0) + '%';
      }).join(' · ') || '—') + '</b></div>' +
      '<div class="kv"><span>暴击 / 规避</span><b>攻 ' + (avg.A.crits || 0).toFixed(1) + ' / ' + (avg.A.dodges || 0).toFixed(1) +
        '，守 ' + (avg.B.crits || 0).toFixed(1) + ' / ' + (avg.B.dodges || 0).toFixed(1) + '</b></div>' +
      '<div class="kv"><span>恢复量</span><b>攻 ' + fmtN(Math.round(avg.A.healed || 0)) + '，守 ' + fmtN(Math.round(avg.B.healed || 0)) + '</b></div>' +
    '</div>';

    h += '<button class="mini" id="cpSave" style="margin-top:10px;width:100%">保存到本机记录</button>';
  }

  $('view').innerHTML = h;
  $('cpBack').onclick = drawComparePro;
  ['cpRuns', 'cpRounds', 'cpFac', 'cpTroop', 'cpAlloc'].forEach(function (id) {
    var el = $(id); if (!el) return;
    el.onchange = function () {
      CP.runs = num($('cpRuns').value) || 2000;
      CP.maxRounds = num($('cpRounds').value) || 8;
      CP.facility = !!$('cpFac').checked;
      CP.realTroop = !!$('cpTroop').checked;
      CP.realAlloc = !!$('cpAlloc').checked;
    };
  });
  $('cpRun').onclick = cpDoCompare;
  var sv = $('cpSave');
  if (sv) sv.onclick = function () {
    if (CP.recSaved) { toast('已保存过'); return; }
    var g2 = cpGrade(cpTotalScore(CP.dims));
    cpSaveRecord({
      at: new Date().toLocaleString('zh-CN'), aName: fmt(row.attackName), bName: fmt(row.defendName),
      score: cpTotalScore(CP.dims), grade: g2.label, runs: CP.data && CP.data.runs || CP.runs, result: row.resultStr || ''
    });
    CP.recSaved = true;
    toast('已保存到本机记录');
  };
}

function cpDoCompare() {
  var row = CP.sel;
  if (!row || CP.busy) return;
  CP.busy = true; CP.err = ''; CP.prog = '正在启动本机模拟器…';
  var run = $('cpRun'); if (run) { run.disabled = true; run.textContent = '推演中…'; }
  var box = $('cpProg'); if (box) box.textContent = CP.prog;

  cpRunCompare(row, {
    runs: CP.runs, seed: 20261024, maxRounds: CP.maxRounds,
    terrain: row.isCity ? 'city' : 'field', morale: 100,
    facilities: CP.facility, realTroop: CP.realTroop, realAlloc: CP.realAlloc,
    onProgress: function (done, total, threads) {
      CP.prog = '已推演 ' + fmtN(done) + ' / ' + fmtN(total) + ' 局（' + (threads || '?') + ' 线程）';
      var b = $('cpProg'); if (b) b.textContent = CP.prog;
    }
  }).then(function (data) {
    CP.data = data;
    var real = data.target || cpTargetOf(row);
    CP.dims = cpBuildDims(real, data.avg);
    CP.env = cpEnvelope(real, data.avg);
    CP.attrs = data.fourthApplied || null;
    CP.busy = false; CP.prog = '';
    drawCpDetail();
  }).catch(function (e) {
    CP.busy = false; CP.err = (e && e.message) || '比对失败';
    drawCpDetail();
  });
}
