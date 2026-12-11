/* =========================================================================
   simpages.js —— 战报推演 / 战斗推演 / 英雄对比 / 武将图鉴
   全部走 /api/sim/*（与 PC 端 desktop-client 用的是同一个后端推演引擎）
   ========================================================================= */

/* ============================ 战斗推演 ============================ */
S.sim = {
  terrain: 'field', rounds: 8, seed: '', runs: '300',
  A: null, B: null,
  single: null, batch: null, ready: false, busy: false,
};

function simEnsureTeams() {
  if (S.sim.A) return;
  S.sim.A = emptyTeam('攻方', 'A');
  S.sim.B = emptyTeam('守方', 'B');
}

/** 默认填两组强度接近的阵容，打开就能直接点推演（复刻桌面端 _fill_default） */
function simFillDefault() {
  const heroes = sortHeroesRank(metaHeroes());
  if (heroes.length < 6) return;
  const pool = metaTactics().filter(t => t.kind === 'active' || t.kind === 'chase');
  const rank = { S: 5, A: 4, B: 3, C: 2 };
  const qRank = t => {
    const s = String(t.quality || '');
    return rank[s.charAt(0)] || rank[s.charAt(s.length - 1)] || 0;
  };
  pool.sort((a, b) => qRank(b) - qRank(a));
  const tactics = pool.slice(0, 24).map(t => t.id);
  let ti = 0;
  const fill = (team, pos, hero) => {
    const d = newHeroCfg(hero, pos);
    const ids = tactics.slice(ti % Math.max(1, tactics.length)).slice(0, 2);
    ti += 2;
    if (ids.length) {
      d.tacticIds = ids;
      const lv = {};
      ids.forEach(id => { lv[String(id)] = 10; });
      d.tacticLevels = lv;
    }
    d.treasureId = null;
    setSlot(team, pos, d);
  };
  [2, 1, 0].forEach((pos, i) => { if (i < 3 && heroes[i]) fill(S.sim.A, pos, heroes[i]); });
  [2, 1, 0].forEach((pos, i) => { const h = heroes[3 + i]; if (h) fill(S.sim.B, pos, h); });
}

/* 【2026-11-29 用户拍板】战斗推演直接内嵌网页端的战斗模拟器页面文件
   （assets/simulator/，与 web/simulator/ 同源同步）：
   选将/配法/携宝、多回合自动战斗、完整战报回放、图鉴全在本地 data.js 里，
   纯离线可用；「OCR 识别截图导入阵容」需要服务端 OCR，手机端不可用（按钮会提示失败）。
   iframe 用相对路径：热更页面（filesDir/web/app.html）解析到 filesDir/web/simulator/，
   内置页面解析到 android_asset/simulator/，两处都有同一份文件。 */
function renderSim() {
  $('view').innerHTML =
    '<div class="card tight" style="padding:0;overflow:hidden">' +
    '<iframe id="simEmbedFrame" src="simulator/index.html?embed=1" ' +
    'style="width:100%;height:calc(100vh - 118px);min-height:480px;border:0;display:block;background:#0f1115">' +
    '</iframe></div>';
}

function drawSim() {
  const sm = S.sim;
  let h =
    '<div class="card"><div class="frm">' +
    '<div class="fi"><label>地形</label><select id="simTerrain">' +
    '<option value="field"' + (sm.terrain === 'field' ? ' selected' : '') + '>野战</option>' +
    '<option value="city"' + (sm.terrain === 'city' ? ' selected' : '') + '>攻城</option></select></div>' +
    '<div class="fi"><label>回合上限</label><select id="simRounds">' +
    [1, 2, 3, 4, 5, 6, 7, 8].map(n => '<option value="' + n + '"' + (num(sm.rounds) === n ? ' selected' : '') + '>' + n + '</option>').join('') +
    '</select></div>' +
    '<div class="fi"><label>种子（可空）</label><input id="simSeed" value="' + esc(sm.seed) + '" placeholder="随机" /></div>' +
    '<div class="fi"><label>批量局数</label><select id="simRuns">' +
    ['100', '300', '500', '1000', '2000'].map(n => '<option value="' + n + '"' + (sm.runs === n ? ' selected' : '') + '>' + n + '</option>').join('') +
    '</select></div></div>' +
    '<div class="row" style="margin-top:8px;gap:6px;flex-wrap:wrap">' +
    '<button class="mini" id="simPick">从战报载入</button>' +
    '<button class="mini" id="simClear">清空</button>' +
    '<span style="flex:1"></span>' +
    '<button class="mini" id="simBatch" style="border-color:var(--brand);color:var(--brand)">批量胜率</button>' +
    '<button class="mini" id="simRun" style="background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">开始推演</button>' +
    '</div></div>' +

    '<div id="simA">' + teamEditorHtml(sm.A, { key: 'A', title: '攻方' }) + '</div>' +
    '<div id="simB">' + teamEditorHtml(sm.B, { key: 'B', title: '守方' }) + '</div>' +

    '<div class="subt">推演结果</div>' +
    '<div id="simRes">' + (sm.single ? '' : '<div class="hint">点「开始推演」看一局并播放战斗动画，点「批量胜率」看 N 局分布。</div>') + '</div>' +
    '<div id="simBatchBox"></div>';

  $('view').innerHTML = h;

  $('simTerrain').onchange = e => { sm.terrain = e.target.value; };
  $('simRounds').onchange = e => { sm.rounds = num(e.target.value); };
  $('simSeed').oninput = e => { sm.seed = e.target.value.trim(); };
  $('simRuns').onchange = e => { sm.runs = e.target.value; };
  $('simPick').onclick = simPickReport;
  $('simClear').onclick = () => {
    sm.A = emptyTeam('攻方', 'A'); sm.B = emptyTeam('守方', 'B');
    sm.single = null; sm.batch = null;
    drawSim();
  };
  $('simRun').onclick = simRunSingle;
  $('simBatch').onclick = simRunBatch;
  bindTeamEditor('A');
  bindTeamEditor('B');

  if (sm.single) showSimSingle();
  if (sm.batch) showSimBatch();
}

/* 阵容编辑器的交互（选将 / 换将 / 点战法 / 点宝物） */
function bindTeamEditor(key) {
  const team = S.sim[key === 'A' ? 'A' : 'B'];
  const root = $(key === 'A' ? 'simA' : 'simB');
  if (!root) return;
  root.querySelectorAll('[data-pick]').forEach(el => {
    el.onclick = () => {
      const pos = num(el.dataset.pick.split(':')[1]);
      pickHero(hero => {
        setSlot(team, pos, newHeroCfg(hero, pos));
        $(key === 'A' ? 'simA' : 'simB').innerHTML = teamEditorHtml(team, { key: key });
        bindTeamEditor(key);
      });
    };
  });
  root.querySelectorAll('[data-clear]').forEach(el => {
    el.onclick = () => {
      const pos = num(el.dataset.clear.split(':')[1]);
      setSlot(team, pos, null);
      $(key === 'A' ? 'simA' : 'simB').innerHTML = teamEditorHtml(team, { key: key });
      bindTeamEditor(key);
    };
  });
  root.querySelectorAll('[data-tac]').forEach(el => {
    el.onclick = () => {
      const p = el.dataset.tac.split(':');
      const pos = num(p[1]), idx = num(p[2]);
      const d = slotOf(team, pos);
      if (!d) return;
      pickTactic(t => {
        const ids = (d.tacticIds || []).filter(Boolean).slice();
        ids[idx] = t.id;
        d.tacticIds = ids.filter(Boolean).slice(0, 2);
        d.tacticLevels = d.tacticLevels || {};
        d.tacticLevels[String(t.id)] = num(d.tacticLevels[String(t.id)]) || 10;
        $(key === 'A' ? 'simA' : 'simB').innerHTML = teamEditorHtml(team, { key: key });
        bindTeamEditor(key);
      });
    };
  });
  root.querySelectorAll('[data-tre]').forEach(el => {
    el.onclick = () => {
      const pos = num(el.dataset.tre.split(':')[1]);
      const d = slotOf(team, pos);
      if (!d) return;
      pickTreasure(x => {
        d.treasureId = x.id;
        d.treasureLevel = num(d.treasureLevel) || 10;
        $(key === 'A' ? 'simA' : 'simB').innerHTML = teamEditorHtml(team, { key: key });
        bindTeamEditor(key);
      });
    };
  });
}

function simConfig() {
  const sm = S.sim;
  if (!(sm.A.heroes || []).length) throw new Error('请先给攻方选择武将');
  if (!(sm.B.heroes || []).length) throw new Error('请先给守方选择武将');
  const cfg = {
    attacker: teamConfig(sm.A),
    defender: teamConfig(sm.B),
    maxRounds: num(sm.rounds) || 8,
    terrain: sm.terrain === 'city' ? 'city' : 'field',
  };
  if (/^\d+$/.test(sm.seed)) cfg.seed = num(sm.seed);
  return cfg;
}

function simRunSingle() {
  let cfg;
  try { cfg = simConfig(); } catch (e) { toast(e.message); return; }
  const box = $('simRes');
  if (box) box.innerHTML = loadingBox('推演中…');
  simPost('/battle', { config: cfg }, 90).then(d => {
    S.sim.single = d;
    showSimSingle();
  }).catch(e => { if (box) box.innerHTML = errBox('推演失败：' + e.message); });
}

function showSimSingle() {
  const d = S.sim.single;
  const box = $('simRes');
  if (!d || !box) return;
  const win = d.winner;
  const txt = win === 'A' ? '攻方胜' : (win === 'B' ? '守方胜' : '平局');
  const col = win === 'A' ? 'var(--lose)' : (win === 'B' ? 'var(--win)' : 'var(--gold)');
  box.innerHTML =
    '<div class="card tight"><div class="row"><b style="color:' + col + ';font-size:14px">' + esc(txt) + '</b>' +
    '<span class="sub2">' + esc(d.winnerName || '') + ' · ' + fmtN(d.rounds) + ' 回合 · 种子 ' + esc(d.seed) + '</span></div></div>' +
    '<div id="simStat">' + battleStatsHtml(d) + '</div>' +
    '<div class="subt">战斗回放</div>' + replayPanelHtml(d);
  replayBind();
}

function simRunBatch() {
  let cfg;
  try { cfg = simConfig(); } catch (e) { toast(e.message); return; }
  const runs = num(S.sim.runs) || 300;
  const box = $('simBatchBox');
  if (box) box.innerHTML = loadingBox('批量推演中（' + runs + ' 局）…');
  const t0 = Date.now();
  simPost('/batch', { config: cfg, runs: runs }, 180).then(d => {
    if (d && typeof d === 'object') d.elapsedMs = Date.now() - t0;
    S.sim.batch = d;
    showSimBatch();
  }).catch(e => { if (box) box.innerHTML = errBox('批量推演失败：' + e.message); });
}

/** 批量推演的并行说明：单机模式是同一线程依次算，用词别写成「线程并行」。 */
function simParallelHint(d) {
  if (appMode() === 'local') {
    const ms = num(d && d.elapsedMs);
    return ms > 0 ? ('本机依次计算 · ' + ms + ' ms') : '本机依次计算';
  }
  return num(d && d.threads) + ' 线程并行';
}

function showSimBatch() {
  const d = S.sim.batch;
  const box = $('simBatchBox');
  if (!d || !box) return;
  const rates = d.rates || {};
  const ex = d.troopExchange;
  const exTxt = ex == null ? '—' : (ex === 0 ? '—' : Number(ex).toFixed(2));
  const exCls = ex == null ? '' : (Number(ex) >= 1 ? 'pos' : 'neg');
  box.innerHTML =
    '<div class="stats">' +
    statCard('局数', d.runs, '') +
    statCardStat('攻方胜率', ((rates.A || 0) * 100).toFixed(1) + '%', 'pos') +
    statCardStat('守方胜率', ((rates.B || 0) * 100).toFixed(1) + '%', 'neg') +
    statCardStat('平局率', ((rates.draw || 0) * 100).toFixed(1) + '%', '') +
    statCard('平均回合', (d.avgRounds || 0).toFixed(1), '') +
    statCardStat('兵力交换比', exTxt, exCls) +
    '</div>' +
    rateBar(rates, ['攻方', '平局', '守方']) +
    '<div class="hint">' + fmtN(d.avgLossA) + ' 攻方平均损失 · ' + fmtN(d.avgLossB) +
    ' 守方平均损失 · ' + simParallelHint(d) + '</div>' +
    '<div class="hint">换几个战法或加点再点一次，可以直接比较两版阵容的差距。</div>';
}

function rateBar(rates, labels) {
  labels = labels || ['A', '平局', 'B'];
  const a = Math.max(0, num(rates.A)), d = Math.max(0, num(rates.draw)), b = Math.max(0, num(rates.B));
  const tot = a + d + b || 1;
  const p = v => (v / tot * 100);
  return '<div class="ratebar">' +
    '<i style="width:' + p(a) + '%;background:#c0392b">' + (p(a) > 12 ? esc(labels[0]) + ' ' + (p(a)).toFixed(0) + '%' : '') + '</i>' +
    '<i style="width:' + p(d) + '%;background:#7f8c8d">' + (p(d) > 12 ? esc(labels[1]) + ' ' + (p(d)).toFixed(0) + '%' : '') + '</i>' +
    '<i style="width:' + p(b) + '%;background:#27ae60">' + (p(b) > 12 ? esc(labels[2]) + ' ' + (p(b)).toFixed(0) + '%' : '') + '</i>' +
    '</div>';
}

/* 从战报载入阵容（复刻桌面端 ReportPicker） */
function simPickReport() {
  const mask = document.createElement('div');
  mask.className = 'mask show';
  mask.style.zIndex = 80;
  mask.innerHTML =
    '<div style="position:fixed;left:0;right:0;bottom:0;top:10vh;background:var(--surface);border-top-left-radius:16px;border-top-right-radius:16px;border:1px solid var(--line);display:flex;flex-direction:column;z-index:81">' +
    '<div style="padding:11px 14px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:8px">' +
    '<b style="font-size:13.5px">从战报载入</b><span style="flex:1"></span>' +
    '<button class="mini" data-x="1">关闭</button></div>' +
    '<div style="padding:9px 12px;border-bottom:1px solid var(--line)">' +
    '<input id="rpKw" placeholder="搜索攻方 / 守方 / 地点" style="margin:0" /></div>' +
    '<div id="rpList" class="pklist" style="flex:1;max-height:none;border:none;border-radius:0">' +
    loadingBox('加载战报…') + '</div></div>';
  document.body.appendChild(mask);
  const close = () => { try { document.body.removeChild(mask); } catch (e) { } };
  mask.querySelector('[data-x]').onclick = close;

  const list = mask.querySelector('#rpList');
  const kw = mask.querySelector('#rpKw');

  function load() {
    list.innerHTML = loadingBox('加载战报…');
    gGet('/game/battleReport/other/new', { keyword: kw.value.trim(), page: 0, size: 60, ready: '1' }, 40).then(d => {
      const rows = (d && d.content) || [];
      if (!rows.length) { list.innerHTML = '<div class="empty">没有双方明细齐全的战报<br>数据获取后翻一次战报列表再来</div>'; return; }
      list.innerHTML = rows.map((r, i) =>
        '<div class="pk" data-i="' + i + '"><div style="flex:1;min-width:0">' +
        '<div style="font-size:12.5px"><span class="atk">' + esc(r.attackName || '攻方') + '</span> ' +
        '<span class="arrow">vs</span> <span class="def">' + esc(r.defendName || '守方') + '</span>' +
        '<span class="badge">' + esc(r.resultStr || '') + '</span></div>' +
        '<div class="sub2">' + esc(r.timeStr || '') + ' · ' + esc(r.widName || '') +
        ' · ' + fmtN(r.attackHp) + '/' + fmtN(r.defendHp) + '</div></div></div>').join('');
      list.querySelectorAll('[data-i]').forEach(el => {
        el.onclick = () => {
          const r = rows[num(el.dataset.i)];
          loadReportConfig(r.id, close);
        };
      });
    }).catch(e => {
      list.innerHTML = errBox(e.message === 'HTTP 401' ? '登录已失效，请到设置里更新 Token' : e.message);
    });
  }
  kw.oninput = () => { clearTimeout(kw._t); kw._t = setTimeout(load, 350); };
  load();
}

function loadReportConfig(bid, close) {
  toast('正在复刻阵容…');
  simGet('/report/' + bid, null, 40).then(d => {
    const cfg = (d && d.config) || {};
    S.sim.A = teamFromConfig(cfg.attacker, 'A', '攻方');
    S.sim.B = teamFromConfig(cfg.defender, 'B', '守方');
    S.sim.terrain = cfg.terrain === 'city' ? 'city' : 'field';
    S.sim.single = null; S.sim.batch = null;
    if (close) close();
    drawSim();
    toast('阵容已载入，可直接推演或看胜率');
  }).catch(e => toast('复刻失败：' + e.message));
}

function teamFromConfig(cfg, side, dflt) {
  const t = emptyTeam((cfg && cfg.name) || dflt, side);
  t.morale = num(cfg && cfg.morale) || 100;
  ((cfg && cfg.heroes) || []).forEach(h => {
    const c = Object.assign({}, h);
    c.position = POS_INDEX_PC[c.position] != null ? c.position : 'rear';
    t.heroes.push(c);
  });
  t.heroes.sort((a, b) => POS_INDEX_PC[b.position] - POS_INDEX_PC[a.position]);
  return t;
}

/* ============================ 战报推演 ============================ */
S.analysis = { bid: 0, info: null, runs: 500, data: null, busy: false };

function renderAnalysis() {
  const a = S.analysis;
  let h = '<div class="card"><div class="frm">' +
    '<div class="fi" style="flex:1 1 100%"><label>选择战报（只列双方明细齐全的）</label>' +
    '<input id="anKw" placeholder="搜索关键词后点右侧载入列表" /></div>' +
    '<div class="fi"><label>推演局数</label><select id="anRuns">' +
    [200, 500, 1000].map(n => '<option value="' + n + '"' + (a.runs === n ? ' selected' : '') + '>' + n + '</option>').join('') +
    '</select></div></div>' +
    '<div class="row" style="margin-top:8px"><button class="mini" id="anPick" style="flex:1;border-color:var(--brand);color:var(--brand)">选择战报</button></div></div>' +
    '<div id="anHead"></div>' +
    '<div id="anBody">' + (a.data ? '' : '<div class="empty">选一条战报后，这里会用它的双方阵容跑 ' + fmtN(a.runs) + ' 局推演<br>并给出胜率、输出占比与归因</div>') + '</div>';
  $('view').innerHTML = h;
  $('anRuns').onchange = e => { a.runs = num(e.target.value); };
  $('anPick').onclick = () => analysisPick($('anKw').value.trim());
  if (a.data) drawAnalysis();
  else if (a.info) drawAnalysisHead();
}

/* 战报选择弹窗：与网页端 analysis 页同口径的筛选
 *   结果筛选（11 选项精简）+ 只看某玩家 + 只看可推演 + 加载更多 */
const AN_RES_OPTS = [
  ['', '全部结果'], ['1', '胜利'], ['0', '失败'], ['6', '平局'],
  ['2', '胜利·占领'], ['3', '胜利·占城'], ['10', '胜利·剿灭']
];

function analysisPick(kw) {
  S.anPick = { kw: kw || '', res: '', mine: '', ready: true, page: 0, rows: [], total: 0 };
  const mask = document.createElement('div');
  mask.className = 'mask show';
  mask.style.zIndex = 80;
  mask.innerHTML =
    '<div style="position:fixed;left:0;right:0;bottom:0;top:10vh;background:var(--surface);border-top-left-radius:16px;border-top-right-radius:16px;border:1px solid var(--line);display:flex;flex-direction:column;z-index:81">' +
    '<div style="padding:11px 14px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
    '<b style="font-size:13.5px">选择战报</b>' +
    '<input id="anMineKw" placeholder="只看某玩家（留空=全部）" style="flex:1 1 120px;min-width:110px;padding:7px;border-radius:9px" />' +
    '<select id="anResSel" style="padding:7px;border-radius:9px">' +
    AN_RES_OPTS.map(o => '<option value="' + o[0] + '">' + o[1] + '</option>').join('') +
    '</select>' +
    '<button class="mini" id="anGo">查询</button>' +
    '<button class="mini" data-x="1">关闭</button></div>' +
    '<div id="anList" class="pklist" style="flex:1;max-height:none;border:none;border-radius:0">' + loadingBox('加载…') + '</div></div>';
  document.body.appendChild(mask);
  const close = () => { try { document.body.removeChild(mask); } catch (e) { } };
  mask.querySelector('[data-x]').onclick = close;
  const list = mask.querySelector('#anList');
  const anMineEl = mask.querySelector('#anMineKw');
  if (anMineEl) {
    anMineEl.value = kw || '';
    anMineEl.onkeydown = e => { if (e.key === 'Enter') mask.querySelector('#anGo').click(); };
  }
  const anLoad = (more) => {
    const p = S.anPick;
    if (more) p.page += 1; else { p.page = 0; p.rows = []; }
    const mine = (anMineEl ? anMineEl.value : '').trim();
    if (mine) p.mine = mine;
    list.innerHTML = loadingBox(more ? '加载更多…' : '加载…');
    gGet('/game/battleReport/other/new', {
      keyword: p.mine || p.kw || '', result: p.res,
      page: p.page, size: 40, ready: p.ready ? '1' : ''
    }, 40).then(d => {
      const rows = (d && d.content) || [];
      p.rows = p.rows.concat(rows);
      p.total = num(d && d.totalElements) || p.rows.length;
      if (!p.rows.length) { list.innerHTML = '<div class="empty">没有可用战报</div>'; return; }
      // 能推演的排前面，缺明细的留作参考（与网页端同口径）
      const shown = p.rows.slice().sort((a, b) =>
        (((b.attackHeroInfo || []).length && (b.defendHeroInfo || []).length) ? 1 : 0) -
        (((a.attackHeroInfo || []).length && (a.defendHeroInfo || []).length) ? 1 : 0));
      list.innerHTML = shown.map((r, i) =>
        '<div class="pk" data-i="' + i + '"><div style="flex:1;min-width:0">' +
        '<div style="font-size:12.5px"><span class="atk">' + esc(r.attackName || '攻方') + '</span> vs ' +
        '<span class="def">' + esc(r.defendName || '守方') + '</span><span class="badge">' + esc(r.resultStr || '') + '</span></div>' +
        '<div class="sub2">' + esc(r.timeStr || '') + ' · ' + esc(r.widName || '') +
        ' · 战报号 ' + esc(r.id) + '</div></div></div>').join('') +
        (p.rows.length < p.total
          ? '<button class="mini" id="anMore" style="margin:8px auto;display:block">还有 ' + fmtN(p.total - p.rows.length) + ' 条，加载更多</button>'
          : '');
      list.querySelectorAll('[data-i]').forEach(el => {
        el.onclick = () => {
          const r = shown[num(el.dataset.i)];
          S.analysis.bid = r.id; S.analysis.info = r; S.analysis.data = null;
          close();
          renderAnalysis();
          runAnalysis();
        };
      });
      const moreBtn = list.querySelector('#anMore');
      if (moreBtn) moreBtn.onclick = () => anLoad(true);
    }).catch(e => { list.innerHTML = errBox(e.message); });
  };
  mask.querySelector('#anGo').onclick = () => { S.anPick.res = mask.querySelector('#anResSel').value; anLoad(false); };
  anLoad(false);
}

function runAnalysis() {
  const a = S.analysis;
  if (!a.bid) return;
  $('anBody').innerHTML = loadingBox('推演中（' + a.runs + ' 局）…');
  simPost('/analyze', { battleId: a.bid, runs: a.runs }, 180).then(d => {
    a.data = d;
    drawAnalysis();
  }).catch(e => { $('anBody').innerHTML = errBox('推演失败：' + e.message); });
}

function drawAnalysisHead() {
  const a = S.analysis, info = a.info || {};
  $('anHead').innerHTML =
    '<div class="card tight"><div class="row">' +
    '<b class="atk">' + esc(info.attackName || '攻方') + '</b><span class="arrow">VS</span>' +
    '<b class="def">' + esc(info.defendName || '守方') + '</b>' +
    (info.resultStr ? '<span class="badge info">实测：' + esc(info.resultStr) + '</span>' : '') +
    '</div><div class="meta">' + esc(info.timeStr || '') + '　' + esc(info.widName || '') +
    '　兵力 ' + fmtN(info.attackHp) + ' / ' + fmtN(info.defendHp) + '</div></div>';
}

function drawAnalysis() {
  const a = S.analysis, d = a.data;
  if (!d) { renderAnalysis(); return; }
  drawAnalysisHead();
  const att = d.attacker || {}, dfd = d.defender || {};
  const rt = d.ratesText || {};
  let reasons = '';
  (d.reasons || []).forEach(r => {
    const col = r.level === 'high' ? 'var(--lose)' : (r.level === 'mid' ? 'var(--gold)' : 'var(--info)');
    reasons += '<div style="margin-bottom:9px"><div style="color:' + col + ';font-size:12.5px;font-weight:700">● ' +
      esc(r.title) + '</div><div class="meta" style="margin-top:2px">' + esc(r.detail) + '</div></div>';
  });

  // 输出占比（单局样本）
  let bars = '';
  const all = [];
  (att.heroes || []).forEach(x => all.push([x, 'var(--atr, #c0392b)']));
  (dfd.heroes || []).forEach(x => all.push([x, '#27ae60']));
  const top = Math.max.apply(null, all.map(x => num(x[0].dealt)).concat([1]));
  all.forEach(([hr, col]) => {
    const w = Math.max(2, Math.round(num(hr.dealt) / top * 100));
    bars += '<div style="display:flex;align-items:center;gap:6px;margin:3px 0;font-size:11.5px">' +
      '<span style="width:56px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(hr.name || '') + '</span>' +
      '<span style="width:22px;color:var(--sub);font-size:10px">' + esc(hr.position || '') + '</span>' +
      '<span class="bar" style="flex:1;margin:0"><i style="width:' + w + '%;background:' + col + '"></i></span>' +
      '<span style="width:52px;text-align:right;color:var(--sub)">' + fmtN(hr.dealt) + '</span></div>';
  });

  $('anBody').innerHTML =
    '<div class="stats">' +
    statCardStat('推演胜率', (rt.A || '—') + ' / ' + (rt.B || '—'), '') +
    statCard('平均回合', (num(d.avgRounds)).toFixed(1), '') +
    statCard('局数·平局', fmtN(d.runs) + ' · ' + (rt.draw || '—'), '') +
    statCard('攻方输出', fmtN(att.dealt), '') +
    statCard('守方输出', fmtN(dfd.dealt), '') +
    statCard('剩余兵力', fmtN(att.left) + ' / ' + fmtN(dfd.left), '') +
    '</div>' +
    rateBar(d.rates || {}, [att.name || '攻方', '平局', dfd.name || '守方']) +
    '<div class="hint">' + esc(d.verdict || '') + '</div>' +
    '<div class="subt">输出占比<span class="num">单局样本</span></div>' +
    (bars || '<div class="hint">没有武将输出数据</div>') +
    '<div class="subt">推演结论</div><div class="card">' + reasons + '</div>' +
    '<button class="bigbtn ghost" id="anReplay">回放这一局样本</button>';

  const btn = $('anReplay');
  if (btn) btn.onclick = () => {
    const cfg = Object.assign({}, (d.config || {}));
    if (d.sample && d.sample.seed != null) cfg.seed = d.sample.seed;
    btn.textContent = '正在取回放样本…';
    simPost('/battle', { config: cfg }, 90).then(rep => {
      $('anBody').insertAdjacentHTML('beforeend', '<div class="subt">战斗回放</div>' + replayPanelHtml(rep));
      replayBind();
      btn.disabled = true; btn.textContent = '已生成回放';
    }).catch(e => { btn.textContent = '回放失败：' + e.message; });
  };
}

/* ============================ 英雄对比 ============================ */
S.compare = { level: 40, troops: 10000, runs: '100', A: null, B: null, batch: null, single: null, ready: false };

function renderCompare() {
  const c = S.compare;
  $('view').innerHTML = '<div id="cmBody">' + loadingBox('加载武将图鉴…') + '</div>';
  ensureMeta().then(() => {
    if (!c.ready) {
      c.ready = true;
      const best = sortHeroesRank(metaHeroes());
      if (best.length >= 2) {
        c.A = newHeroCfg(best[0], 2);
        c.B = newHeroCfg(best[1], 2);
        c.A.level = c.level; c.B.level = c.level;
        c.A.troops = c.troops; c.B.troops = c.troops;
      }
    }
    drawCompare();
  }).catch(e => { $('cmBody').innerHTML = errBox('图鉴加载失败：' + e.message); });
}

function drawCompare() {
  const c = S.compare;
  const heroA = c.A ? metaHero(c.A.heroId) : null;
  const heroB = c.B ? metaHero(c.B.heroId) : null;

  let h = '<div class="card"><div class="frm">' +
    '<div class="fi"><label>等级</label><input id="cmLevel" type="number" value="' + num(c.level) + '" min="1" max="50" /></div>' +
    '<div class="fi"><label>兵力</label><input id="cmTroops" type="number" value="' + num(c.troops) + '" min="1000" max="30000" step="500" /></div>' +
    '<div class="fi"><label>局数</label><select id="cmRuns">' +
    ['50', '100', '200', '500'].map(n => '<option value="' + n + '"' + (c.runs === n ? ' selected' : '') + '>' + n + '</option>').join('') +
    '</select></div></div>' +
    '<div class="row" style="margin-top:8px"><button class="mini" id="cmRun" style="flex:1;background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">开始对比</button></div></div>' +

    '<div class="row2">' +
    '<div class="card" style="margin:0"><div class="row"><b style="color:var(--atk)">' +
    (heroA ? esc(heroA.name) : '选择武将') + '</b><span style="flex:1"></span>' +
    '<button class="mini" id="cmPickA">换</button></div>' +
    '<div class="meta">' + (heroA ? esc(heroA.country || '') + ' · ' + esc(heroA.system || '') + ' · Cost ' + num(heroA.cost) : '—') + '</div></div>' +
    '<div class="card" style="margin:0"><div class="row"><b style="color:var(--def)">' +
    (heroB ? esc(heroB.name) : '选择武将') + '</b><span style="flex:1"></span>' +
    '<button class="mini" id="cmPickB">换</button></div>' +
    '<div class="meta">' + (heroB ? esc(heroB.country || '') + ' · ' + esc(heroB.system || '') + ' · Cost ' + num(heroB.cost) : '—') + '</div></div>' +
    '</div>' +

    '<div id="cmGrid"></div>' +
    '<div id="cmRes"></div>';

  $('view').innerHTML = h;
  $('cmLevel').oninput = e => { S.compare.level = num(e.target.value) || 40; };
  $('cmTroops').oninput = e => { S.compare.troops = num(e.target.value) || 10000; };
  $('cmRuns').onchange = e => { S.compare.runs = e.target.value; };
  $('cmRun').onclick = runCompare;
  $('cmPickA').onclick = () => pickHero(x => {
    S.compare.A = newHeroCfg(x, 2);
    S.compare.A.level = S.compare.level; S.compare.A.troops = S.compare.troops;
    drawCompare();
  });
  $('cmPickB').onclick = () => pickHero(x => {
    S.compare.B = newHeroCfg(x, 2);
    S.compare.B.level = S.compare.level; S.compare.B.troops = S.compare.troops;
    drawCompare();
  });
  drawCompareGrid();
  if (S.compare.batch) showCompareResult();
}

const CMP_ATTRS = [['攻击', 'attack', 'attGrow'], ['防御', 'def', 'defGrow'],
['谋略', 'ruse', 'ruseGrow'], ['速度', 'speed', 'speedGrow'], ['攻城', 'siege', 'siegeGrow']];

function drawCompareGrid() {
  const c = S.compare;
  const box = $('cmGrid');
  if (!box) return;
  const ha = c.A ? metaHero(c.A.heroId) : null;
  const hb = c.B ? metaHero(c.B.heroId) : null;
  if (!ha || !hb) { box.innerHTML = '<div class="hint">左右各选一名武将后即可对照</div>'; return; }
  let h = '<div class="subt">逐项对照<span class="num">Lv' + num(c.level) + '</span></div>';
  CMP_ATTRS.forEach(([label, key, grow]) => {
    const va = heroStats(ha, num(c.level))[label] || 0;
    const vb = heroStats(hb, num(c.level))[label] || 0;
    const tot = Math.max(1, va + vb);
    const pa = va / tot * 100, pb = vb / tot * 100;
    h += '<div style="display:flex;align-items:center;gap:5px;margin:3px 0;font-size:11.5px">' +
      '<span style="width:32px;text-align:right;color:' + (va >= vb ? 'var(--atk)' : 'var(--sub)') + '">' + va + '</span>' +
      '<span class="bar" style="flex:1;margin:0;justify-content:flex-end"><i style="width:' + pa + '%;background:#c0392b"></i></span>' +
      '<span style="width:32px;text-align:center;color:var(--sub);font-size:10px">' + esc(label) + '</span>' +
      '<span class="bar" style="flex:1;margin:0"><i style="width:' + pb + '%;background:#27ae60"></i></span>' +
      '<span style="width:32px;color:' + (vb >= va ? 'var(--def)' : 'var(--sub)') + '">' + vb + '</span></div>';
  });
  h += '<div class="subt">自带战法</div>' +
    '<div class="card tight"><div style="font-size:12px;color:var(--atk)">【' + esc(ha.tacticName || '—') + '】</div>' +
    '<div class="meta">' + esc((ha.tacticDesc || '').slice(0, 160)) + '</div>' +
    '<div style="font-size:12px;color:var(--def);margin-top:7px">【' + esc(hb.tacticName || '—') + '】</div>' +
    '<div class="meta">' + esc((hb.tacticDesc || '').slice(0, 160)) + '</div></div>';
  box.innerHTML = h;
}

function runCompare() {
  const c = S.compare;
  if (!c.A || !c.B) { toast('左右两边都要先选武将'); return; }
  c.A.level = num(c.level) || 40; c.B.level = num(c.level) || 40;
  c.A.troops = num(c.troops) || 10000; c.B.troops = num(c.troops) || 10000;
  drawCompareGrid();
  const cfg = {
    attacker: { name: (metaHero(c.A.heroId) || {}).name || '甲', morale: 100, heroes: [Object.assign({}, c.A, { position: 'rear' })] },
    defender: { name: (metaHero(c.B.heroId) || {}).name || '乙', morale: 100, heroes: [Object.assign({}, c.B, { position: 'rear' })] },
    maxRounds: 8, terrain: 'field',
  };
  const box = $('cmRes');
  box.innerHTML = loadingBox('单挑推演中（' + c.runs + ' 局）…');
  simPost('/batch', { config: cfg, runs: num(c.runs) || 100 }, 120).then(d => {
    S.compare.batch = d; S.compare.cfg = cfg;
    showCompareResult();
  }).catch(e => { box.innerHTML = errBox('推演失败：' + e.message); });
}

function showCompareResult() {
  const c = S.compare, d = c.batch;
  const box = $('cmRes');
  if (!d || !box) return;
  const rates = d.rates || {};
  const ha = metaHero(c.A.heroId) || {}, hb = metaHero(c.B.heroId) || {};
  const ex = d.troopExchange;
  box.innerHTML = '<div class="subt">单挑推演<span class="num">' + fmtN(d.runs) + ' 局</span></div>' +
    rateBar(rates, [ha.name || '甲', '平局', hb.name || '乙']) +
    '<div class="stats">' +
    statCardStat(ha.name || '甲', ((rates.A || 0) * 100).toFixed(1) + '%', 'neg') +
    statCardStat(hb.name || '乙', ((rates.B || 0) * 100).toFixed(1) + '%', 'pos') +
    statCard('平均回合', (num(d.avgRounds)).toFixed(1), '') +
    statCardStat('交换比', ex == null ? '—' : Number(ex).toFixed(2), (ex != null && Number(ex) >= 1) ? 'pos' : 'neg') +
    '</div>' +
    '<button class="bigbtn ghost" id="cmReplay">看回放</button>';
  const btn = $('cmReplay');
  if (btn) btn.onclick = () => {
    btn.textContent = '取回放样本…';
    const cfg = Object.assign({}, c.cfg);
    simPost('/battle', { config: cfg }, 90).then(rep => {
      box.insertAdjacentHTML('beforeend', '<div class="subt">战斗回放</div>' + replayPanelHtml(rep));
      replayBind();
      btn.disabled = true; btn.textContent = '已生成回放';
    }).catch(e => { btn.textContent = '回放失败：' + e.message; });
  };
}

/* ============================ 武将图鉴 ============================ */
S.codex = { tab: 'hero', kw: '', c1: '', c2: '', sort: '品质', open: {}, limit: 60 };

const CODEX_TABS = [
  ['hero', '武将'],
  ['tactic', '战法'],
  ['treasure', '宝物'],
];
const CODEX_FILTERS = {
  hero: [['势力', ['魏', '蜀', '吴', '群', '汉', '晋']], ['兵种', ['步', '骑', '弓', '器']],
  ['排序', ['品质', 'Cost', '攻击', '防御', '谋略', '速度']]],
  tactic: [['类型', ['主动', '追击', '指挥', '被动']], ['品质', ['S', 'A', 'B', 'C']],
  ['排序', ['品质']]],
  treasure: [['类型', ['武器', '防具', '坐骑', '其他']], ['品质', ['稀世', '珍品', '精品']],
  ['排序', ['品质']]],
};

function renderCodex() {
  const cx = S.codex;
  $('view').innerHTML = '<div id="cxBody">' + loadingBox('加载图鉴（约 800KB，首次较慢）…') + '</div>';
  ensureMeta().then(() => drawCodex()).catch(e => {
    $('cxBody').innerHTML = errBox('图鉴加载失败：' + e.message);
  });
}

function drawCodex() {
  const cx = S.codex;
  const f = CODEX_FILTERS[cx.tab] || CODEX_FILTERS.hero;
  const rows = codexRows();
  const shown = rows.slice(0, cx.limit);

  let h = '<div class="subtabs">' + CODEX_TABS.map(([k, n]) =>
    '<button data-ctab="' + k + '" class="' + (cx.tab === k ? 'active' : '') + '">' + n + '</button>').join('') + '</div>' +
    '<input id="cxKw" placeholder="搜索名称 / 战法 / 效果" value="' + esc(cx.kw) + '" />' +
    '<div class="frm" style="margin-top:2px">' +
    f.map((g, i) => {
      const cur = i === 0 ? cx.c1 : (i === 1 ? cx.c2 : cx.sort);
      // 第 3 个是排序：没有「全部」这个选项
      const isSort = i === 2;
      return '<div class="fi" style="flex:1 1 30%"><select data-cf="' + i + '">' +
        (isSort ? '' : '<option value="">' + esc(g[0]) + '：全部</option>') +
        g[1].map(v => '<option value="' + esc(v) + '"' + (cur === v ? ' selected' : '') + '>' +
          esc(isSort ? '排序：' + v : v) + '</option>').join('') +
        '</select></div>';
    }).join('') + '</div>' +
    '<div class="hint">共 ' + rows.length + ' 条' + (rows.length > shown.length ? '，已显示前 ' + shown.length + ' 条' : '') + '</div>';

  h += shown.map((r, i) =>
    '<div class="card tight" data-cx="' + i + '" style="cursor:pointer">' +
    '<div class="row"><b style="font-size:13px">' + esc(r.name) + '</b>' +
    (r.c1 ? '<span class="badge">' + esc(r.c1) + '</span>' : '') +
    (r.c2 ? '<span class="badge gold">' + esc(r.c2) + '</span>' : '') +
    (r.c3 ? '<span class="badge info">' + esc(r.c3) + '</span>' : '') +
    '<span style="flex:1"></span><span class="sub2">' + (cx.open[r.id] ? '收起' : '详情') + '</span></div>' +
    '<div class="meta">' + esc(r.c4 || '') + '</div>' +
    (cx.open[r.id] ? codexDetail(r) : '') +
    '</div>').join('');

  if (rows.length > shown.length) {
    h += '<button class="more" id="cxMore">加载更多（还有 ' + (rows.length - shown.length) + ' 条）</button>';
  }
  if (!rows.length) h += '<div class="empty">没有匹配结果<br>换个关键词或清空筛选试试</div>';

  $('view').innerHTML = h;

  document.querySelectorAll('[data-ctab]').forEach(el => {
    el.onclick = () => {
      S.codex.tab = el.dataset.ctab;
      S.codex.c1 = ''; S.codex.c2 = ''; S.codex.sort = '品质'; S.codex.open = {}; S.codex.limit = 60;
      drawCodex();
    };
  });
  const kw = $('cxKw');
  kw.oninput = () => { S.codex.kw = kw.value; S.codex.limit = 60; drawCodex(); setTimeout(() => { const e = $('cxKw'); if (e) { e.focus(); e.setSelectionRange(e.value.length, e.value.length); } }, 0); };
  document.querySelectorAll('[data-cf]').forEach(el => {
    el.onchange = () => {
      const i = num(el.dataset.cf);
      if (i === 0) S.codex.c1 = el.value;
      else if (i === 1) S.codex.c2 = el.value;
      else S.codex.sort = el.value || '品质';
      S.codex.limit = 60;
      drawCodex();
    };
  });
  document.querySelectorAll('[data-cx]').forEach(el => {
    el.onclick = () => {
      const r = shown[num(el.dataset.cx)];
      if (!r) return;
      S.codex.open[r.id] = !S.codex.open[r.id];
      drawCodex();
    };
  });
  const more = $('cxMore');
  if (more) more.onclick = () => { S.codex.limit += 100; drawCodex(); };
}

function codexRows() {
  const cx = S.codex;
  const kw = (cx.kw || '').trim().toLowerCase();
  let rows = [];
  if (cx.tab === 'hero') {
    rows = metaHeroes().map(h => ({
      id: 'h' + h.id,
      name: h.name || '',
      c1: h.country || '',
      c2: h.system || '',
      c3: qualityStars(h.quality),
      c4: '四维 ' + [h.attack, h.def, h.ruse, h.speed].join(' / ') + '　自带【' + (h.tacticName || '—') + '】',
      _blob: [h.name, h.tacticName, h.tacticDesc, h.country, h.system].join(' '),
      _h: h,
    }));
  } else if (cx.tab === 'tactic') {
    rows = metaTactics().map(t => ({
      id: 't' + t.id,
      name: t.name || '',
      c1: KIND_NAME[t.kind] || t.kind || '',
      c2: qualityStars(t.quality),
      c3: t.probability || '',
      c4: '目标 ' + (t.targetType || '—') + '　' + String(t.desc || '').slice(0, 46),
      _blob: [t.name, t.desc, KIND_NAME[t.kind]].join(' '),
      _t: t,
    }));
  } else {
    rows = metaTreasures().map(x => ({
      id: 'x' + x.id,
      name: x.name || '',
      c1: x.type || '',
      c2: x.quality || '',
      c3: '',
      c4: '词条 ' + ((x.skills || []).join('、') || '—'),
      _blob: [x.name, x.type, x.quality, (x.skills || []).join(' ')].join(' '),
      _x: x,
    }));
  }
  rows = rows.filter(r => {
    if (cx.c1 && r.c1 !== cx.c1) return false;
    if (cx.c2 && r.c2 !== cx.c2) return false;
    if (kw && (r._blob || '').toLowerCase().indexOf(kw) < 0) return false;
    return true;
  });
  const order = { 'S': 5, 'A': 4, 'B': 3, 'C': 2, '稀世': 5, '珍品': 4, '精品': 3 };
  if (cx.tab === 'hero') {
    if (cx.sort === '品质') rows.sort((a, b) => qualityStarNum(b._h.quality) - qualityStarNum(a._h.quality));
    else if (cx.sort === 'Cost') rows.sort((a, b) => num(b._h.cost) - num(a._h.cost));
    else {
      const f = { '攻击': 'attack', '防御': 'def', '谋略': 'ruse', '速度': 'speed' }[cx.sort];
      if (f) rows.sort((a, b) => num(b._h[f]) - num(a._h[f]));
    }
  } else {
    rows.sort((a, b) => (order[b.c2] || 0) - (order[a.c2] || 0));
  }
  return rows;
}

function codexDetail(r) {
  if (r._h) {
    const h = r._h, st = heroStats(h, 50);
    return '<div class="detail">' +
      '<div class="sub2">' + esc(h.uniqueName || '') + ' · 品质 ' + esc(h.quality || '') + ' · Cost ' + num(h.cost) + '</div>' +
      kv('50 级四维', st['攻击'] + ' / ' + st['防御'] + ' / ' + st['谋略'] + ' / ' + st['速度'] + ' / 攻城 ' + st['攻城']) +
      kv('成长', '攻 ' + num(h.attGrow).toFixed(2) + ' 防 ' + num(h.defGrow).toFixed(2) +
        ' 谋 ' + num(h.ruseGrow).toFixed(2) + ' 速 ' + num(h.speedGrow).toFixed(2)) +
      kv('自带战法', '【' + esc(h.tacticName || '—') + '】') +
      '<div class="meta">' + esc(h.tacticDesc || '') + '</div>' +
      kv('可带兵种', esc((h.availTroops || []).join('、') || '—')) +
      (h.desc ? '<div class="meta" style="margin-top:6px;color:var(--sub)">' + esc(String(h.desc).slice(0, 300)) + '</div>' : '') +
      '</div>';
  }
  if (r._t) {
    const t = r._t;
    return '<div class="detail">' +
      '<div class="sub2">' + esc(KIND_NAME[t.kind] || t.kind || '') + '战法 · 品质 ' + esc(t.quality || '') + '</div>' +
      kv('发动率', esc(t.probability || '—')) +
      kv('目标', esc(t.targetType || '—')) +
      kv('兵种限制', esc(t.soldierType || '无')) +
      kv('距离', esc(t.distance == null ? '—' : t.distance)) +
      '<div class="meta">' + esc(t.desc || '—') + '</div></div>';
  }
  if (r._x) {
    const x = r._x;
    return '<div class="detail">' +
      '<div class="sub2">' + esc(x.type || '') + ' · ' + esc(x.quality || '') + '</div>' +
      kv('词条', esc((x.skills || []).join('、') || '—')) +
      '<div class="meta">' + esc(x.desc || '—') + '</div></div>';
  }
  return '';
}
