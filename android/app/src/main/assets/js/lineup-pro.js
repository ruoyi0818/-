/* =========================================================================
   lineup-pro.js —— 安卓端「阵容对位」完整版
   对齐网页端 lineup：
     敌方阵容聚合 → 对位详情 → 推演推荐（异步 job + 轮询）
     → 对位矩阵（N×N 网格热力表）→ 导入模拟器（真实 postMessage 到引擎）
   接口与网页端一致：/game/lineups/summary|detail|recommend|matrix|job
   ========================================================================= */

var LP = {
  minSample: 1, enemyAlliance: '', from: '', to: '', minLevel: '', includeNight: false, includeSiege: false,
  list: [], cur: null, detail: null, stats: null, note: '',
  recRuns: 200, recJob: null, recTimer: null, recResult: null, recErr: '',
  mxGrid: 5, mxRuns: 30, mxJob: null, mxTimer: null, mxResult: null, mxErr: '',
  tab: 'detail'
};

function lpNames(heroes) { return (heroes || []).map(function (h) { return h.heroName; }).filter(Boolean).join(' / '); }
function lpFilterParams(extra) {
  var p = {};
  if (LP.enemyAlliance) p.enemyAlliance = LP.enemyAlliance;
  if (LP.from) p.dateFrom = LP.from;
  if (LP.to) p.dateTo = LP.to;
  if (LP.minLevel) p.minLevel = LP.minLevel;
  if (LP.includeNight) p.includeNight = '1';
  if (LP.includeSiege) p.includeSiege = '1';
  if (extra) for (var k in extra) if (extra[k] !== '' && extra[k] != null) p[k] = extra[k];
  return p;
}

function renderLineupPro() {
  var h = '<div class="card tight">' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<input id="lpFrom" type="date" value="' + esc(LP.from) + '" style="padding:6px;border-radius:8px">' +
      '<input id="lpTo" type="date" value="' + esc(LP.to) + '" style="padding:6px;border-radius:8px">' +
      '<input id="lpEnemy" placeholder="敌方同盟" value="' + esc(LP.enemyAlliance) + '" style="flex:1 1 100px;padding:7px;border-radius:8px">' +
      '<input id="lpMin" type="number" value="' + LP.minSample + '" style="width:70px;padding:7px;border-radius:8px">' +
      '<button class="mini" id="lpGo">查询</button></div>' +
    '<div class="row" style="gap:10px;margin-top:6px;font-size:12px">' +
      '<label><input type="checkbox" id="lpNight"' + (LP.includeNight ? ' checked' : '') + '> 含夜战</label>' +
      '<label><input type="checkbox" id="lpSiege"' + (LP.includeSiege ? ' checked' : '') + '> 含攻城</label>' +
      '<input id="lpLv" type="number" placeholder="最低等级" value="' + esc(LP.minLevel) + '" style="width:84px;padding:5px;border-radius:7px">' +
    '</div>' +
    '<div class="hint tiny" style="margin-top:5px">最少样本默认 1；未指定我方同盟时按攻方视角聚合</div>' +
  '</div><div id="lpBody">' + loadingBox('统计敌方阵容…') + '</div>';
  $('view').innerHTML = h;
  $('lpGo').onclick = function () {
    LP.from = $('lpFrom').value; LP.to = $('lpTo').value;
    LP.enemyAlliance = $('lpEnemy').value.trim();
    LP.minSample = num($('lpMin').value) || 1;
    LP.minLevel = $('lpLv').value;
    LP.includeNight = !!$('lpNight').checked; LP.includeSiege = !!$('lpSiege').checked;
    lpLoadSummary();
  };
  lpLoadSummary();
}

function lpLoadSummary() {
  var body = $('lpBody'); if (!body) return;
  body.innerHTML = loadingBox('统计敌方阵容…');
  gGet('/game/lineups/summary', lpFilterParams({ minSample: LP.minSample }), 90).then(function (d) {
    LP.list = (d && d.lineups) || [];
    LP.stats = (d && d.stats) || null;
    LP.note = (d && d.note) || '';
    if (!LP.list.length) {
      body.innerHTML = '<div class="empty">当前筛选下没有达到样本量的敌方阵容' +
        (LP.minSample > 1 ? '<br>可以调低「最少样本」再查' : '') + '</div>';
      return;
    }
    if (!LP.cur || !LP.list.some(function (x) { return x.key === LP.cur; })) LP.cur = LP.list[0].key;
    lpDrawList();
    lpLoadDetail(LP.cur);
  }).catch(function (e) {
    body.innerHTML = errBox('加载失败：' + (e.message || e));
  });
}

function lpStatsHtml() {
  var s = LP.stats || {};
  return '<div class="card tight"><div class="row" style="flex-wrap:wrap;gap:6px;font-size:11.5px">' +
    '<span class="badge">有效 ' + num(s.included) + '</span>' +
    '<span class="badge">扫描 ' + num(s.scanned) + '</span>' +
    '<span class="badge">夜战剔除 ' + num(s.excludedNight) + '</span>' +
    '<span class="badge">阵容不全 ' + num(s.excludedLineup) + '</span>' +
    '<span class="badge">结果未知 ' + num(s.excludedResult) + '</span></div>' +
    (LP.note ? '<div class="meta" style="margin-top:4px">' + esc(LP.note) + '</div>' : '') + '</div>';
}

function lpDrawList() {
  var body = $('lpBody'); if (!body) return;
  body.innerHTML = lpStatsHtml() +
    '<div class="subt">敌方阵容（' + LP.list.length + '）</div>' +
    '<div style="overflow-x:auto;white-space:nowrap;padding-bottom:4px">' +
      LP.list.map(function (x) {
        return '<div class="card tight" data-lpkey="' + esc(x.key) + '" style="display:inline-block;width:200px;white-space:normal;margin-right:6px;vertical-align:top;' +
          (x.key === LP.cur ? 'border-color:var(--brand)' : '') + '">' +
          '<div class="row"><b style="font-size:12px">' + esc(lpNames(x.heroes)) + '</b></div>' +
          '<div class="meta" style="margin-top:2px">' + num(x.battles) + ' 场 · ' + num(x.win) + '胜' + num(x.draw) + '平' + num(x.lose) + '负</div>' +
          '<div class="row" style="margin-top:2px"><span class="meta">我方胜率</span><span style="flex:1"></span>' + lpRate(x.winRate, x.battles) + '</div>' +
          '<div class="meta">均 Lv.' + num(x.avgLevel) + ' · 均兵 ' + fmtN(x.avgTroops) + ' · ' + num(x.ourLineupCount) + ' 支打过</div>' +
        '</div>';
      }).join('') + '</div>' +
    '<div id="lpDetail" style="margin-top:8px">' + loadingBox('加载对位详情…') + '</div>';
  body.querySelectorAll('[data-lpkey]').forEach(function (el) {
    el.onclick = function () { LP.cur = el.dataset.lpkey; lpDrawList(); lpLoadDetail(LP.cur); };
  });
}

function lpRate(rate, n) {
  var r = Number(rate);
  if (!isFinite(r) || !n) return '<span class="meta">—</span>';
  return '<b style="color:' + (r >= 60 ? '#c53030' : (r >= 40 ? '#b7791f' : '#3a9d5d')) + '">' + r.toFixed(1) + '%</b>';
}

function lpLoadDetail(key) {
  var box = $('lpDetail'); if (!box) return;
  box.innerHTML = loadingBox('加载对位详情…');
  gGet('/game/lineups/detail', lpFilterParams({ key: key }), 90).then(function (d) {
    LP.detail = d;
    lpDrawDetail();
  }).catch(function (e) {
    box.innerHTML = errBox('对位加载失败：' + (e.message || e));
  });
}

function lpTeamCards(heroes) {
  return '<div class="card tight">' + (heroes || []).map(function (h) {
    var skills = [h.mainTactic].concat((h.tacticNames || []).filter(function (n) { return n && n !== h.mainTactic; })).filter(Boolean).join(' / ') || '—';
    var gear = h.gearName ? (h.gearName + (h.gearLevel ? ' +' + h.gearLevel : '') + (h.fourthName ? ' · ' + h.fourthName : '')) : '无宝物';
    var alloc = h.alloc && Object.keys(h.alloc).length
      ? Object.keys(h.alloc).map(function (k) { return ({ attack: '攻', def: '防', ruse: '谋', speed: '速' }[k] || k) + '+' + h.alloc[k]; }).join(' ')
      : '';
    return '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
      '<div class="row"><b style="font-size:12.5px">' + esc(h.posName || '') + ' ' + esc(h.heroName) + '</b>' +
        '<span class="meta">Lv.' + num(h.level) + ' · ' + esc(h.troopName || '未记兵种') + ' · ' + num(h.redStar) + '红</span>' +
        '<span style="flex:1"></span><span class="meta">兵 ' + fmtN(h.troops) + '</span></div>' +
      '<div class="meta" style="margin-top:2px">战法 ' + esc(skills) + '</div>' +
      '<div class="meta">宝物 ' + esc(gear) + (alloc ? ' · 加点 ' + esc(alloc) : '') + '</div></div>';
  }).join('') + '</div>';
}

function lpDrawDetail() {
  var d = LP.detail, box = $('lpDetail'); if (!box || !d) return;
  var e = d.enemy || {}, t = d.totals || {};
  var h = '<div class="card tight"><div class="row"><b style="font-size:13px">敌方阵容</b><span style="flex:1"></span>' +
    '<button class="mini" id="lpImpEnemy">导入敌方</button>' +
    '<button class="mini" id="lpMxGo" style="border-color:var(--brand);color:var(--brand)">对位矩阵</button></div>' +
    '<div class="meta" style="margin-top:3px">' + num(t.battles) + ' 场 · 我方 ' + num(t.win) + '胜' + num(t.draw) + '平' + num(t.lose) + '负 · 胜率 ' + (Number(t.winRate) || 0).toFixed(1) + '%</div>' +
    '<div class="meta">敌方均 Lv.' + num(e.avgLevel) + ' · 均兵 ' + fmtN(e.avgTroops) +
      ((e.players || []).length ? ' · 对手 ' + esc(e.players.slice(0, 3).join('、')) : '') + '</div>' +
    '</div>' + lpTeamCards(e.heroes);

  h += '<div class="subt">我方观测对位（' + ((d.matchups || []).length) + '）</div>';
  if (!(d.matchups || []).length) h += '<div class="empty">暂无观测对位</div>';
  else {
    h += '<div class="card tight">' + d.matchups.map(function (m, i) {
      return '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
        '<div class="row"><b style="font-size:12px">' + esc(lpNames(m.heroes)) + '</b>' +
          '<span style="flex:1"></span>' + lpRate(m.winRate, m.battles) + '</div>' +
        '<div class="meta">' + num(m.battles) + ' 场 · ' + num(m.win) + '胜' + num(m.draw) + '平' + num(m.lose) + '负 · ' +
          esc((m.players || []).slice(0, 3).join('、') || '—') + '</div>' +
        '<div class="row" style="margin-top:4px"><span style="flex:1"></span>' +
          '<button class="mini" data-lpimp="' + i + '">导入我方</button>' +
          '<button class="mini" data-lpimpboth="' + i + '">双方导入</button></div></div>';
    }).join('') + '</div>';
  }

  h += '<div class="subt" style="margin-top:10px">推演推荐</div>' +
    '<div class="card tight">' +
      '<div class="row" style="gap:6px"><span class="meta" style="flex:1">固定我方攻、敌方守，满设施、士气 100、8 回合</span>' +
      '<select id="lpRuns" style="padding:6px;border-radius:8px">' +
        [100, 200, 500].map(function (v) { return '<option value="' + v + '"' + (LP.recRuns === v ? ' selected' : '') + '>' + v + ' 次/队</option>'; }).join('') +
      '</select><button class="mini" id="lpRecGo">' + (LP.recResult ? '重新推演' : '开始推演') + '</button></div>' +
      '<div id="lpRecBody" style="margin-top:6px">' + lpRecHtml() + '</div>' +
    '</div>';

  h += '<div class="subt" style="margin-top:10px">对位矩阵</div><div id="lpMxBox">' + lpMxHtml() + '</div>';

  box.innerHTML = h;
  $('lpImpEnemy').onclick = function () { lpImport('B', { name: '敌方阵容', heroes: e.heroes }); };
  $('lpMxGo').onclick = function () { lpRunMatrix(); };
  $('lpRecGo').onclick = function () { LP.recRuns = num($('lpRuns').value) || 200; lpRunRecommend(); };
  box.querySelectorAll('[data-lpimp]').forEach(function (b) {
    b.onclick = function () {
      var m = LP.detail.matchups[num(b.dataset.lpimp)];
      lpImport('A', { name: '我方阵容', heroes: m.heroes });
    };
  });
  box.querySelectorAll('[data-lpimpboth]').forEach(function (b) {
    b.onclick = function () {
      var m = LP.detail.matchups[num(b.dataset.lpimpboth)];
      lpImportPair(m.heroes, LP.detail.enemy.heroes);
    };
  });
  if (LP.recJob) lpRecHtml(); // 保持进度
}

function lpRecHtml() {
  if (LP.recErr) return '<div class="meta" style="color:#c53030">' + esc(LP.recErr) + '</div>';
  if (LP.recJob) {
    var p = LP.recJob;
    var pct = p.total ? Math.min(100, Math.round(p.progress / p.total * 100)) : 0;
    return '<div class="meta">推演中 ' + num(p.progress) + '/' + num(p.total) + '（' + pct + '%）</div>' +
      '<div style="height:5px;background:rgba(120,140,130,.22);border-radius:3px;margin-top:4px;overflow:hidden">' +
      '<div style="height:5px;width:' + pct + '%;background:var(--brand)"></div></div>';
  }
  var r = LP.recResult;
  if (!r) return '<div class="hint tiny">开始后逐支候选跑推演，按 Wilson 95% 下限排序；观测≥20 场时按 0.6×模拟 + 0.4×观测综合。</div>';
  var rows = (r.results || []).map(function (x, i) {
    return '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
      '<div class="row"><b style="font-size:12px">#' + (i + 1) + ' ' + esc(lpNames(x.heroes)) + '</b>' +
        '<span style="flex:1"></span>' + lpRate(x.simWinRate, x.runs) + '</div>' +
      '<div class="meta">模拟 ' + num(x.wins) + '胜' + num(x.draws) + '平' + num(x.losses) + '负 · 下限 ' + (Number(x.simLower) || 0).toFixed(3) +
        ' · 综合 ' + (Number(x.combined) || 0).toFixed(3) + (x.basis === 'sim+obs' ? '（模拟+观测）' : '（模拟）') +
        ' · 观测 ' + (x.observed && x.observed.battles ? (num(x.observed.battles) + ' 场 ' + Number(x.observed.winRate).toFixed(1) + '%') : '—') + '</div>' +
      '<div class="row" style="margin-top:3px"><span style="flex:1"></span><button class="mini" data-lpcrec="' + i + '">导入我方</button></div></div>';
  }).join('');
  return '<div class="meta">' + (r.results || []).length + ' 支候选 · 每支 ' + num(r.runs) + ' 局 · 用时 ' + ((r.elapsedMs || 0) / 1000).toFixed(1) + 's</div>' +
    (r.best ? '<div class="meta">首选 ' + esc(lpNames(r.best.heroes)) + '</div>' : '') + rows;
}

function lpRunRecommend() {
  if (LP.recJob || !LP.cur) return;
  LP.recErr = ''; LP.recResult = null;
  LP.recJob = { progress: 0, total: 0 };
  var body = $('lpRecBody'); if (body) body.innerHTML = lpRecHtml();
  gPost('/game/lineups/recommend', lpFilterParams({ enemyKey: LP.cur, runs: LP.recRuns, top: 10 }), 90).then(function (d) {
    if (d.cached && d.result) { LP.recJob = null; LP.recResult = d.result; lpDrawDetail(); return; }
    lpPollJob(d.jobId, 'rec');
  }).catch(function (e) {
    LP.recJob = null; LP.recErr = '推演失败：' + (e.message || e);
    var b = $('lpRecBody'); if (b) b.innerHTML = lpRecHtml();
  });
}

function lpRunMatrix() {
  if (LP.mxJob || !LP.cur) return;
  LP.mxErr = ''; LP.mxResult = null;
  LP.mxJob = { progress: 0, total: 0, grid: LP.mxGrid, runs: LP.mxRuns };
  var box = $('lpMxBox'); if (box) box.innerHTML = lpMxHtml();
  gPost('/game/lineups/matrix', lpFilterParams({ runs: LP.mxRuns, grid: LP.mxGrid }), 90).then(function (d) {
    if (d.cached && d.result) { LP.mxJob = null; LP.mxResult = d.result; lpDrawDetail(); return; }
    lpPollJob(d.jobId, 'mx');
  }).catch(function (e) {
    LP.mxJob = null; LP.mxErr = '矩阵失败：' + (e.message || e);
    var b = $('lpMxBox'); if (b) b.innerHTML = lpMxHtml();
  });
}

function lpPollJob(jobId, which) {
  if (which === 'rec' && LP.recTimer) clearInterval(LP.recTimer);
  if (which === 'mx' && LP.mxTimer) clearInterval(LP.mxTimer);
  var timer = setInterval(function () {
    gGet('/game/lineups/job/' + encodeURIComponent(jobId), null, 60).then(function (d) {
      if (which === 'rec') {
        if (!LP.recJob) { clearInterval(timer); return; }
        LP.recJob.progress = num(d.progress); LP.recJob.total = num(d.total);
        var b = $('lpRecBody'); if (b) b.innerHTML = lpRecHtml();
        if (d.status === 'done') {
          clearInterval(timer); LP.recTimer = null; LP.recJob = null; LP.recResult = d.result;
          lpDrawDetail();
        } else if (d.status === 'error') {
          clearInterval(timer); LP.recTimer = null; LP.recJob = null; LP.recErr = d.error || '推演失败';
          var b2 = $('lpRecBody'); if (b2) b2.innerHTML = lpRecHtml();
        }
      } else {
        if (!LP.mxJob) { clearInterval(timer); return; }
        LP.mxJob.progress = num(d.progress); LP.mxJob.total = num(d.total);
        var mb = $('lpMxBox'); if (mb) mb.innerHTML = lpMxHtml();
        if (d.status === 'done') {
          clearInterval(timer); LP.mxTimer = null; LP.mxJob = null; LP.mxResult = d.result;
          lpDrawDetail();
        } else if (d.status === 'error') {
          clearInterval(timer); LP.mxTimer = null; LP.mxJob = null; LP.mxErr = d.error || '矩阵失败';
          var mb2 = $('lpMxBox'); if (mb2) mb2.innerHTML = lpMxHtml();
        }
      }
    }).catch(function (e) {
      clearInterval(timer);
      if (which === 'rec') { LP.recTimer = null; LP.recJob = null; LP.recErr = '任务中断：' + (e.message || e); }
      else { LP.mxTimer = null; LP.mxJob = null; LP.mxErr = '任务中断：' + (e.message || e); }
      lpDrawDetail();
    });
  }, 900);
  if (which === 'rec') LP.recTimer = timer; else LP.mxTimer = timer;
}

function lpMxHtml() {
  if (LP.mxErr) return '<div class="card tight"><div class="meta" style="color:#c53030">' + esc(LP.mxErr) + '</div></div>';
  if (LP.mxJob) {
    var p = LP.mxJob, pct = p.total ? Math.min(100, Math.round(p.progress / p.total * 100)) : 0;
    return '<div class="card tight"><div class="meta">矩阵推演中 ' + num(p.progress) + '/' + num(p.total) + '（' + pct + '%）</div>' +
      '<div style="height:5px;background:rgba(120,140,130,.22);border-radius:3px;margin-top:4px;overflow:hidden">' +
      '<div style="height:5px;width:' + pct + '%;background:var(--brand)"></div></div>' +
      '<div class="meta" style="margin-top:4px">共 ' + (p.grid * p.grid * p.runs) + ' 局，完成后一次性出表</div></div>';
  }
  var r = LP.mxResult;
  if (!r) {
    return '<div class="card tight"><div class="row" style="gap:6px">' +
      '<select id="lpMxGrid" style="padding:6px;border-radius:8px">' +
        [3, 5, 8].map(function (v) { return '<option value="' + v + '"' + (LP.mxGrid === v ? ' selected' : '') + '>' + v + '×' + v + '</option>'; }).join('') +
      '</select><select id="lpMxRuns" style="padding:6px;border-radius:8px">' +
        [20, 30, 50].map(function (v) { return '<option value="' + v + '"' + (LP.mxRuns === v ? ' selected' : '') + '>' + v + ' 次/格</option>'; }).join('') +
      '</select><button class="mini" id="lpMxRun">开始矩阵</button></div>' +
      '<div class="hint tiny" style="margin-top:5px">敌 × 我 网格，单元格为模拟我方胜率，点单元格导入该对位</div></div>';
  }
  var enemies = r.enemies || [], cands = r.candidates || [];
  var cells = {};
  (r.cells || []).forEach(function (c) { cells[c.enemyKey + '|' + c.ourKey] = c; });
  var h = '<div class="card tight"><div class="meta">' + enemies.length + ' 支敌方 × ' + cands.length + ' 支我方 · 每格 ' + num(r.runs) + ' 局 · 用时 ' + ((r.elapsedMs || 0) / 1000).toFixed(1) + 's</div>' +
    '<div style="overflow:auto;margin-top:6px"><table style="border-collapse:collapse;font-size:10.5px;min-width:' + (90 + cands.length * 52) + 'px">' +
    '<tr><th style="position:sticky;left:0;background:var(--surface);padding:3px;border:1px solid var(--line)">敌\\我</th>' +
    cands.map(function (c) { return '<th style="padding:3px;border:1px solid var(--line);max-width:60px">' + esc(lpNames(c.heroes)) + '</th>'; }).join('') + '</tr>';
  enemies.forEach(function (e) {
    h += '<tr><th style="position:sticky;left:0;background:var(--surface);padding:3px;border:1px solid var(--line);text-align:left;max-width:80px">' + esc(lpNames(e.heroes)) + '</th>';
    cands.forEach(function (c) {
      var cell = cells[e.key + '|' + c.key];
      if (!cell) { h += '<td style="padding:3px;border:1px solid var(--line);text-align:center">—</td>'; return; }
      var rate = Math.round(cell.winRate * 1000) / 10;
      var bg = rate >= 60 ? 'rgba(197,48,48,.22)' : (rate >= 40 ? 'rgba(183,121,31,.20)' : 'rgba(58,157,93,.20)');
      h += '<td data-mxe="' + esc(e.key) + '" data-mxc="' + esc(c.key) + '" style="padding:3px;border:1px solid var(--line);text-align:center;background:' + bg + '">' + rate.toFixed(1) + '%</td>';
    });
    h += '</tr>';
  });
  h += '</table></div></div>';
  setTimeout(function () {
    document.querySelectorAll('[data-mxe]').forEach(function (td) {
      td.onclick = function () {
        var e = enemies.filter(function (x) { return x.key === td.dataset.mxe; })[0];
        var c = cands.filter(function (x) { return x.key === td.dataset.mxc; })[0];
        if (e && c) lpImportPair(c.heroes, e.heroes);
      };
    });
    var g = $('lpMxGrid'), rr = $('lpMxRuns'), btn = $('lpMxRun');
    if (g) g.onchange = function () { LP.mxGrid = num(g.value) || 5; };
    if (rr) rr.onchange = function () { LP.mxRuns = num(rr.value) || 30; };
    if (btn) btn.onclick = function () { LP.mxResult = null; lpDrawDetail(); lpRunMatrix(); };
  }, 0);
  return h;
}

/* ------------------------- 导入模拟器（真实生效） ------------------------- */
function lpUnitRow(h) {
  var tac = [h.mainTactic].concat(h.tacticNames || []).filter(function (n, i, a) { return n && a.indexOf(n) === i; });
  return {
    name: h.heroName, posName: h.posName, level: h.level, a1: h.redStar,
    fullSoldier: h.troops, curSoldier: h.troops, siSoldier: 0,
    troopName: h.troopName, troopSystem: h.troopSystem || '',
    skill1Name: tac[0] || '', skill1Lv: h.mainTacticLevel || 10,
    skill2Name: tac[1] || '', skill2Lv: 10,
    skill3Name: tac[2] || '', skill3Lv: 10,
    gearName: h.gearName, gearLevel: h.gearLevel,
    attrName: h.fourthName || '', attrs: h.attrs || null,
    alloc: h.alloc || null
  };
}

function lpImport(side, team) {
  lpImportSend({ teams: (function () { var o = {}; o[side] = { name: team.name, heroes: (team.heroes || []).map(lpUnitRow) }; return o; })() });
}

function lpImportPair(ourHeroes, enemyHeroes) {
  lpImportSend({
    teams: {
      A: { name: '我方阵容', heroes: (ourHeroes || []).map(lpUnitRow) },
      B: { name: '敌方阵容', heroes: (enemyHeroes || []).map(lpUnitRow) }
    }
  });
}

function lpImportSend(payload) {
  payload.token = 'lp-' + Date.now();
  setView('sim');
  var tries = 0;
  function send() {
    var f = document.getElementById('simEmbedFrame');
    if (f && f.contentWindow) {
      try { f.contentWindow.postMessage({ type: 'stzb-import-team', payload: payload }, '*'); } catch (e) {}
    }
    if (tries++ < 12) setTimeout(send, 500);
  }
  setTimeout(send, 500);
  toast('正在导入模拟器…');
}
