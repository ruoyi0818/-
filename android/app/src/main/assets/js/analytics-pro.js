/* =========================================================================
   analytics-pro.js —— 安卓端「战报统计」完整版
   对齐网页端 analyticsCenter 的 10 个页签：
     武将/战法胜率 · 对手画像 · 撞州克制 · 时段胜率 · 成员活跃
     历史回溯 · 数据导出 · 时间轴回放 · 行军预警 · 作战标注
   接口与网页端完全一致，全部走 /api/platform/analytics/*
   ========================================================================= */

var AP = {
  tab: 'hero', kw: '', minB: 5, look: 7,
  heroes: [], skills: [], loading: false, err: '',
  oKw: '', oMin: 3, cMin: 3, hLoaded: false,
  bOffset: 0, bLimit: 30, bFrom: '', bTo: '', bKw: '', bOutcome: '', rows: [], total: 0,
  tl: [], tlIdx: 0, tlTimer: null,
  csv: '', csvMsg: ''
};

var AP_TABS = [
  ['hero', '武将/战法'], ['opponent', '对手画像'], ['clash', '撞州克制'],
  ['hourly', '时段胜率'], ['member', '成员活跃'], ['battle', '历史回溯'],
  ['export', '数据导出'], ['timeline', '时间轴'], ['march', '行军预警'], ['collab', '作战标注']
];

function apRate(rate, n) {
  var r = Number(rate);
  if (!isFinite(r) || !n) return '<span class="meta">—</span>';
  var col = r >= 60 ? '#c53030' : (r >= 40 ? '#b7791f' : '#3a9d5d');
  return '<b style="color:' + col + '">' + r.toFixed(1) + '%</b>';
}
function apEx(v, n) {
  if (v === null || v === undefined || !isFinite(Number(v))) return '—';
  var x = Number(v);
  var col = x >= 1 ? '#c53030' : '#3a9d5d';
  return '<b style="color:' + col + '">' + x.toFixed(2) + '</b>';
}
function apOutcome(o) {
  return o === 'win' ? ['胜', '#c53030'] : (o === 'lose' ? ['负', '#3a9d5d'] : ['平', '#b7791f']);
}
function apEsc(v) { return esc(v == null ? '' : v); }
function apTime(t) { return apEsc(String(t || '').slice(0, 16).replace('T', ' ')); }

function renderAnalyticsPro() {
  var h = '<div class="subtabs" style="overflow-x:auto;white-space:nowrap">' +
    AP_TABS.map(function (t) {
      return '<button data-at="' + t[0] + '" class="' + (AP.tab === t[0] ? 'active' : '') + '">' + t[1] + '</button>';
    }).join('') + '</div>' +
    '<div id="apBox"></div>';
  $('view').innerHTML = h;
  document.querySelectorAll('[data-at]').forEach(function (b) {
    b.onclick = function () {
      AP.tab = b.dataset.at;
      if (AP.tlTimer) { clearInterval(AP.tlTimer); AP.tlTimer = null; }
      renderAnalyticsPro();
    };
  });
  apLoad();
}

function apLoad() {
  var box = $('apBox');
  if (!box) return;
  AP.err = '';
  if (AP.tab === 'hero') return apHero();
  if (AP.tab === 'opponent') return apOpponent();
  if (AP.tab === 'clash') return apClash();
  if (AP.tab === 'hourly') return apHourly();
  if (AP.tab === 'member') return apMember();
  if (AP.tab === 'battle') return apBattle(true);
  if (AP.tab === 'export') return apExport();
  if (AP.tab === 'timeline') return apTimeline();
  if (AP.tab === 'march') return apMarch();
  if (AP.tab === 'collab') return apCollab();
}

/* ---------------------------- 武将 / 战法 ---------------------------- */
function apHero() {
  var box = $('apBox');
  box.innerHTML = '<div class="card tight"><div class="row" style="gap:6px;flex-wrap:wrap">' +
    '<input id="apKw" placeholder="武将 / 战法名称" value="' + apEsc(AP.kw) + '" style="flex:1 1 130px;padding:8px;border-radius:9px">' +
    '<input id="apMin" type="number" value="' + AP.minB + '" style="width:76px;padding:8px;border-radius:9px">' +
    '<button class="mini" id="apGo">查询</button></div>' +
    '<div class="hint tiny" style="margin-top:5px">最少场次默认 5，按出场次数排序</div></div>' +
    '<div id="apHeroBody">' + loadingBox('查询中…') + '</div>';
  $('apGo').onclick = function () {
    AP.kw = $('apKw').value.trim(); AP.minB = num($('apMin').value) || 1; apHeroLoad();
  };
  apHeroLoad();
}

function apHeroLoad() {
  var body = $('apHeroBody'); if (!body) return;
  body.innerHTML = loadingBox('查询中…');
  pGet('/analytics/hero-winrate', { keyword: AP.kw, minBattles: AP.minB, limit: 200 }, 60).then(function (d) {
    AP.heroes = (d && d.heroes) || [];
    AP.skills = (d && d.warSkills) || [];
    apHeroDraw();
  }).catch(function (e) {
    body.innerHTML = errBox('查询失败：' + (e.message || e));
  });
}

function apHeroDraw() {
  var body = $('apHeroBody'); if (!body) return;
  var maxB = Math.max(1, num(AP.heroes[0] && AP.heroes[0].battles) || 1);
  function rows(list, isSkill) {
    if (!list.length) return '<div class="empty">暂无数据</div>';
    return '<div class="card tight">' + list.map(function (r) {
      var bw = Math.max(2, Math.round(num(r.battles) / maxB * 100));
      return '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
        '<div class="row"><span class="nm" style="font-size:12.5px">' + apEsc(r.name || '-') + '</span>' +
          '<span style="flex:1"></span>' + apRate(r.winRate, r.battles) + '</div>' +
        '<div class="row" style="margin-top:3px">' +
          '<span class="bar" style="flex:1;height:5px"><i style="width:' + bw + '%;background:var(--brand2)"></i></span>' +
          '<span class="sub2">' + num(r.battles) + ' 场 · ' + num(r.win) + '胜' + num(r.draw) + '平' + num(r.lose) + '负</span></div>' +
      '</div>';
    }).join('') + '</div>';
  }
  body.innerHTML = '<div class="subt">武将胜率（' + AP.heroes.length + '）</div>' + rows(AP.heroes, false) +
    '<div class="subt" style="margin-top:10px">战法胜率（' + AP.skills.length + '）</div>' + rows(AP.skills, true);
}

/* ---------------------------- 对手画像 ---------------------------- */
function apOpponent() {
  var box = $('apBox');
  box.innerHTML = '<div class="card tight"><div class="row" style="gap:6px;flex-wrap:wrap">' +
    '<input id="apOKw" placeholder="敌方同盟名模糊搜索" value="' + apEsc(AP.oKw) + '" style="flex:1 1 130px;padding:8px;border-radius:9px">' +
    '<input id="apOMin" type="number" value="' + AP.oMin + '" style="width:76px;padding:8px;border-radius:9px">' +
    '<button class="mini" id="apOGo">查询</button></div>' +
    '<div class="hint tiny" style="margin-top:5px">最少交战场次，默认 3</div></div>' +
    '<div id="apOBody">' + loadingBox('统计中…') + '</div>';
  $('apOGo').onclick = function () {
    AP.oKw = $('apOKw').value.trim(); AP.oMin = num($('apOMin').value) || 1; apOpponentLoad();
  };
  apOpponentLoad();
}

function apOpponentLoad() {
  var body = $('apOBody'); if (!body) return;
  body.innerHTML = loadingBox('统计中…');
  pGet('/analytics/opponent-profile', { keyword: AP.oKw, minBattles: AP.oMin }, 60).then(function (d) {
    var list = (d && d.opponents) || [];
    if (!list.length) { body.innerHTML = '<div class="empty">暂无可统计的对手<br>需要本盟战报能识别出敌方同盟名</div>'; return; }
    body.innerHTML = '<div class="hint">我方同盟：' + apEsc(d.ourUnion || '未识别') + ' · ' + list.length + ' 个对手</div>' +
      list.map(function (o) {
        var teams = (o.topTeams || []).map(function (t) {
          return '<div class="meta">· ' + apEsc(t.team) + ' · ' + num(t.battles) + ' 场 · ' + (Number(t.winRate) || 0).toFixed(1) + '%</div>';
        }).join('');
        return '<div class="card tight" style="margin-top:6px">' +
          '<div class="row"><b style="font-size:13px">' + apEsc(o.union) + '</b><span style="flex:1"></span>' + apRate(o.winRate, o.battles) + '</div>' +
          '<div class="meta" style="margin-top:3px">交战 ' + num(o.battles) + ' · ' + num(o.win) + '胜' + num(o.draw) + '平' + num(o.lose) + '负 · 最近 ' + apTime(o.lastTime) + '</div>' +
          '<div class="meta">胜率交换比 ' + apEx(o.winExchange, o.battles) + ' · 兵力交换比 ' + apEx(o.troopExchange, o.battles) + '</div>' +
          (teams ? '<div class="subt" style="margin-top:6px">常用队伍</div>' + teams : '') + '</div>';
      }).join('');
  }).catch(function (e) { body.innerHTML = errBox('加载失败：' + (e.message || e)); });
}

/* ---------------------------- 撞州 / 克制 ---------------------------- */
function apClash() {
  var box = $('apBox');
  box.innerHTML = '<div class="card tight"><div class="row" style="gap:6px">' +
    '<input id="apCMin" type="number" value="' + AP.cMin + '" style="width:90px;padding:8px;border-radius:9px">' +
    '<span class="meta" style="flex:1">同一地块最少战报数</span>' +
    '<button class="mini" id="apCGo">查询</button></div></div>' +
    '<div id="apCBody">' + loadingBox('统计中…') + '</div>';
  $('apCGo').onclick = function () { AP.cMin = num($('apCMin').value) || 2; apClashLoad(); };
  apClashLoad();
}

function apClashLoad() {
  var body = $('apCBody'); if (!body) return;
  body.innerHTML = loadingBox('统计中…');
  pGet('/analytics/clash', { minReports: AP.cMin, limit: 100 }, 60).then(function (d) {
    var list = (d && d.clashes) || [];
    if (!list.length) { body.innerHTML = '<div class="empty">暂无同地块多份战报的撞州记录</div>'; return; }
    body.innerHTML = '<div class="hint">共 ' + list.length + ' 个争夺地块</div>' + list.map(function (c) {
      var reps = (c.reports || []).map(function (r) {
        var o = apOutcome(r.outcome);
        return '<div class="meta" style="margin-top:3px"><b style="color:' + o[1] + '">' + o[0] + '</b> · ' +
          (r.side === 'attack' ? '攻' : '守') + ' · ' + apEsc(r.player) + '（' + apEsc(r.union) + '）<br>' + apEsc(r.team) + '</div>';
      }).join('');
      return '<div class="card tight" style="margin-top:6px">' +
        '<div class="row"><b style="font-size:12.5px">(' + c.x + ', ' + c.y + ')</b><span style="flex:1"></span>' +
        '<span class="meta">' + (c.reports || []).length + ' 份</span></div>' +
        '<div class="meta">wid ' + apEsc(c.wid) + ' · ' + apTime(c.time) + '</div>' + reps + '</div>';
    }).join('');
  }).catch(function (e) { body.innerHTML = errBox('加载失败：' + (e.message || e)); });
}

/* ---------------------------- 时段胜率 ---------------------------- */
function apHourly() {
  var box = $('apBox');
  box.innerHTML = loadingBox('统计中…');
  pGet('/analytics/hourly-winrate', null, 60).then(function (d) {
    var list = (d && d.hours) || [];
    if (!list.length) { box.innerHTML = '<div class="empty">暂无时段数据</div>'; return; }
    var max = Math.max.apply(null, list.map(function (h) { return num(h.battles); }).concat([1]));
    var bars = list.map(function (h) {
      var ht = h.battles ? Math.round(h.battles / max * 100) : 0;
      var col = num(h.winRate) >= 55 ? '#c53030' : (num(h.winRate) >= 45 ? '#b7791f' : '#3a9d5d');
      return '<div style="flex:1;display:flex;flex-direction:column;justify-content:flex-end;height:90px;align-items:center">' +
        '<div style="width:70%;height:' + ht + '%;min-height:2px;background:' + col + ';border-radius:2px 2px 0 0"></div>' +
        '<div style="font-size:9px;color:var(--sub);margin-top:2px">' + h.hour + '</div></div>';
    }).join('');
    box.innerHTML = '<div class="card tight"><div class="row"><b style="font-size:13px">24 小时场次分布</b><span style="flex:1"></span>' +
      '<span class="meta">共 ' + num(d.totals && d.totals.totalBattles) + ' 场</span></div>' +
      '<div style="display:flex;align-items:flex-end;gap:2px;margin-top:8px">' + bars + '</div></div>' +
      '<div class="card tight" style="margin-top:8px">' + list.map(function (h) {
        return '<div class="row" style="padding:5px 0;border-bottom:1px solid var(--line)">' +
          '<b style="font-size:12px;width:46px">' + h.hour + ':00</b>' +
          '<span class="meta" style="flex:1">' + num(h.battles) + ' 场 · ' + num(h.win) + '胜' + num(h.draw) + '平' + num(h.lose) + '负</span>' +
          apRate(h.winRate, h.battles) +
          '<span class="meta" style="margin-left:6px">兵损 ' + apEx(h.troopExchange, h.battles) + '</span></div>';
      }).join('') + '</div>';
  }).catch(function (e) { box.innerHTML = errBox('加载失败：' + (e.message || e)); });
}

/* ---------------------------- 成员活跃 ---------------------------- */
function apMember() {
  var box = $('apBox');
  box.innerHTML = '<div class="card tight"><div class="row" style="gap:6px">' +
    '<span class="meta" style="flex:1">对比往前第 N 次名单快照</span>' +
    '<select id="apLook" style="padding:7px;border-radius:9px">' +
      [2, 3, 5, 10, 20].map(function (n) { return '<option value="' + n + '"' + (AP.look === n ? ' selected' : '') + '>' + n + '</option>'; }).join('') +
    '</select><button class="mini" id="apMGo">查询</button></div></div>' +
    '<div id="apMBody">' + loadingBox('读取成员快照…') + '</div>';
  $('apMGo').onclick = function () { AP.look = num($('apLook').value) || 3; apMemberLoad(); };
  apMemberLoad();
}

function apMemberLoad() {
  var body = $('apMBody'); if (!body) return;
  body.innerHTML = loadingBox('读取成员快照…');
  pGet('/member-activity', { lookback: AP.look }, 60).then(function (d) {
    var a = (d && d.active) || [], c = (d && d.churned) || [], j = (d && d.joined) || [];
    function list(arr) {
      if (!arr.length) return '<div class="meta">无</div>';
      return arr.map(function (x) {
        return '<span class="badge" style="margin:2px 3px 0 0">' + apEsc(x.name) +
          (x.lastSeen ? ' · ' + apEsc(String(x.lastSeen).slice(5, 10)) : '') + '</span>';
      }).join('');
    }
    body.innerHTML = '<div class="card tight"><div class="meta">最新快照 ' + apEsc(String(d.latestSnap || '').slice(0, 10)) +
      ' · 对比 ' + apEsc(String(d.compareSnap || '').slice(0, 10)) + '（往前第 ' + num(d.lookback || AP.look) + ' 次）· 共 ' + num(d.snapshots) + ' 次</div></div>' +
      '<div class="card tight" style="margin-top:6px"><div class="row"><b style="font-size:13px">活跃 ' + a.length + '</b></div>' + list(a) + '</div>' +
      '<div class="card tight" style="margin-top:6px"><div class="row"><b style="font-size:13px;color:#c53030">流失预警 ' + c.length + '</b></div>' + list(c) + '</div>' +
      '<div class="card tight" style="margin-top:6px"><div class="row"><b style="font-size:13px;color:#1f9d55">新增 ' + j.length + '</b></div>' + list(j) + '</div>';
  }).catch(function (e) { body.innerHTML = errBox('读取失败：' + (e.message || e)); });
}

/* ---------------------------- 历史回溯 ---------------------------- */
function apBattle(reset) {
  if (reset) AP.bOffset = 0;
  var box = $('apBox');
  box.innerHTML = '<div class="card tight"><div class="row" style="gap:6px;flex-wrap:wrap">' +
    '<input id="apBKw" placeholder="玩家 / 武将 / 同盟" value="' + apEsc(AP.bKw) + '" style="flex:1 1 120px;padding:7px;border-radius:9px">' +
    '<input id="apBFrom" type="date" value="' + apEsc(AP.bFrom) + '" style="padding:6px;border-radius:8px">' +
    '<input id="apBTo" type="date" value="' + apEsc(AP.bTo) + '" style="padding:6px;border-radius:8px">' +
    '<select id="apBOut" style="padding:7px;border-radius:9px">' +
      [['', '全部胜负'], ['win', '我方胜'], ['lose', '我方负'], ['draw', '平']].map(function (o) {
        return '<option value="' + o[0] + '"' + (AP.bOutcome === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
      }).join('') +
    '</select><button class="mini" id="apBGo">查询</button></div></div>' +
    '<div id="apBBody">' + loadingBox('读取战报…') + '</div>';
  $('apBGo').onclick = function () {
    AP.bKw = $('apBKw').value.trim();
    AP.bFrom = $('apBFrom').value; AP.bTo = $('apBTo').value; AP.bOutcome = $('apBOut').value;
    apBattleLoad(true);
  };
  apBattleLoad(reset);
}

function apBattleLoad(reset) {
  if (reset) AP.bOffset = 0;
  var body = $('apBBody'); if (!body) return;
  body.innerHTML = loadingBox('读取战报…');
  pGet('/analytics/battle-search', {
    player: AP.bKw, hero: AP.bKw, dateFrom: AP.bFrom, dateTo: AP.bTo,
    outcome: AP.bOutcome, limit: AP.bLimit, offset: AP.bOffset, sort: 'time_desc'
  }, 90).then(function (d) {
    AP.rows = (d && d.rows) || []; AP.total = num(d && d.total);
    if (!AP.rows.length) { body.innerHTML = '<div class="empty">没有符合条件的战报</div>'; return; }
    body.innerHTML = '<div class="hint">命中 ' + fmtN(AP.total) + ' 条（本页 ' + AP.rows.length + '）</div>' +
      '<div class="card tight">' + AP.rows.map(function (r) {
        var o = apOutcome(r.outcome);
        return '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
          '<div class="row"><b style="font-size:12px;color:' + o[1] + '">' + o[0] + '</b>' +
            '<span class="meta" style="flex:1">' + apTime(r.time) + ' · ' + (r.x != null ? '(' + r.x + ',' + r.y + ')' : '') + '</span>' +
            (r.isPvp ? '<span class="badge">PVP</span>' : '') + '</div>' +
          '<div style="font-size:12.5px;margin-top:2px">' + apEsc(r.attackName) + '（' + apEsc(r.attackUnion) + '） vs ' +
            apEsc(r.defendName) + '（' + apEsc(r.defendUnion) + '）</div>' +
          '<div class="meta">' + apEsc((r.attackHeroes || []).join('/')) + ' <span class="arrow">VS</span> ' +
            apEsc((r.defendHeroes || []).join('/')) + '</div></div>';
      }).join('') + '</div>' +
      '<div class="row" style="margin-top:8px;gap:8px">' +
        '<button class="mini" id="apBPrev"' + (AP.bOffset <= 0 ? ' disabled' : '') + '>上一页</button>' +
        '<span style="flex:1;text-align:center;font-size:12px;color:var(--sub)">' + fmtN(AP.bOffset + 1) + ' - ' + fmtN(AP.bOffset + AP.rows.length) + ' / ' + fmtN(AP.total) + '</span>' +
        '<button class="mini" id="apBNext"' + (AP.bOffset + AP.bLimit >= AP.total ? ' disabled' : '') + '>下一页</button></div>';
    var p = $('apBPrev'); if (p) p.onclick = function () { AP.bOffset = Math.max(0, AP.bOffset - AP.bLimit); apBattleLoad(false); };
    var n = $('apBNext'); if (n) n.onclick = function () { AP.bOffset += AP.bLimit; apBattleLoad(false); };
  }).catch(function (e) { body.innerHTML = errBox('加载失败：' + (e.message || e)); });
}

/* ---------------------------- 数据导出 ---------------------------- */
function apExport() {
  var box = $('apBox');
  box.innerHTML = '<div class="card tight">' +
    '<div class="meta">条件与「历史回溯」一致：当前页的时间/胜负/关键词筛选。导出最多 5000 条，普通成员自动脱敏。</div>' +
    '<div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">' +
      '<input id="apBFrom2" type="date" value="' + apEsc(AP.bFrom) + '" style="padding:6px;border-radius:8px">' +
      '<input id="apBTo2" type="date" value="' + apEsc(AP.bTo) + '" style="padding:6px;border-radius:8px">' +
      '<button class="mini" id="apExpGo">生成 CSV</button></div>' +
    '<div id="apExpMsg" class="meta" style="margin-top:6px">' + apEsc(AP.csvMsg) + '</div>' +
  '</div><div id="apExpBody"></div>';
  $('apExpGo').onclick = function () {
    AP.bFrom = $('apBFrom2').value; AP.bTo = $('apBTo2').value;
    var msg = $('apExpMsg'); if (msg) msg.textContent = '生成中…';
    pGet('/analytics/battle-export', { dateFrom: AP.bFrom, dateTo: AP.bTo, limit: 5000 }, 120).then(function (d) {
      AP.csv = (d && d.csv) || '';
      AP.csvMsg = d && d.csv ? ('已生成 ' + fmtN(d.count) + ' 条' + (d.masked ? '（已脱敏）' : '')) : '无数据';
      var m = $('apExpMsg'); if (m) m.textContent = AP.csvMsg;
      var body = $('apExpBody');
      if (body && AP.csv) {
        body.innerHTML = '<div class="card tight"><textarea id="apCsv" readonly style="width:100%;height:180px;font-size:10px;background:var(--surface2);color:var(--text);border:1px solid var(--line);border-radius:8px">' +
          apEsc(AP.csv.slice(0, 60000)) + '</textarea>' +
          '<button class="mini" id="apCopy" style="margin-top:6px;width:100%">复制 CSV</button>' +
          '<div class="hint tiny" style="margin-top:4px">手机端不落地文件：复制后到电脑/表格软件粘贴即可。</div></div>';
        var cp = $('apCopy'); if (cp) cp.onclick = function () {
          var ta = $('apCsv'); ta.select(); ta.setSelectionRange(0, 99999);
          try { document.execCommand('copy'); toast('已复制 ' + AP.csv.length + ' 字符'); }
          catch (e) { toast('复制失败，请手动长按选择'); }
        };
      }
    }).catch(function (e) {
      var m = $('apExpMsg'); if (m) m.textContent = '导出失败：' + (e.message || e);
    });
  };
}

/* ---------------------------- 时间轴回放 ---------------------------- */
function apTimeline() {
  var box = $('apBox');
  box.innerHTML = '<div class="card tight"><div class="row" style="gap:6px;flex-wrap:wrap">' +
    '<input id="apTFrom" type="date" value="' + apEsc(AP.bFrom) + '" style="padding:6px;border-radius:8px">' +
    '<input id="apTTo" type="date" value="' + apEsc(AP.bTo) + '" style="padding:6px;border-radius:8px">' +
    '<button class="mini" id="apTGo">加载</button></div>' +
    '<div class="hint tiny" style="margin-top:5px">最多 1500 场，按时间正序推进</div></div>' +
    '<div id="apTBody">' + loadingBox('读取战报…') + '</div>';
  $('apTGo').onclick = function () {
    AP.bFrom = $('apTFrom').value; AP.bTo = $('apTTo').value; apTimelineLoad();
  };
  apTimelineLoad();
}

function apTimelineLoad() {
  var body = $('apTBody'); if (!body) return;
  body.innerHTML = loadingBox('读取战报…');
  pGet('/analytics/battle-search', { dateFrom: AP.bFrom, dateTo: AP.bTo, limit: 1500, sort: 'time_asc' }, 120).then(function (d) {
    AP.tl = (d && d.rows) || []; AP.tlIdx = Math.max(0, AP.tl.length - 1);
    if (!AP.tl.length) { body.innerHTML = '<div class="empty">该时间范围没有战报</div>'; return; }
    body.innerHTML = '<div class="card tight"><div class="row"><b style="font-size:12.5px">共 ' + AP.tl.length + ' 场</b>' +
      '<span style="flex:1"></span><button class="mini" id="apTPlay">▶ 播放</button></div>' +
      '<div id="apTMap" style="margin-top:6px"></div>' +
      '<input id="apTSlider" type="range" min="0" max="' + (AP.tl.length - 1) + '" value="' + AP.tlIdx + '" style="width:100%;margin-top:6px">' +
      '<div id="apTStat" class="meta" style="margin-top:4px"></div></div>';
    var sl = $('apTSlider');
    sl.oninput = function () { AP.tlIdx = num(sl.value); apTimelineDraw(); };
    $('apTPlay').onclick = apTimelinePlay;
    apTimelineDraw();
  }).catch(function (e) { body.innerHTML = errBox('加载失败：' + (e.message || e)); });
}

function apTimelineDraw() {
  var map = $('apTMap'); if (!map) return;
  var sub = AP.tl.slice(0, AP.tlIdx + 1);
  var pts = sub.filter(function (r) { return r.x != null && r.y != null; });
  if (!pts.length) {
    map.innerHTML = '<div class="empty" style="padding:16px">这批战报缺少坐标，无法绘制地图</div>';
  } else {
    var xs = pts.map(function (r) { return Number(r.x); }), ys = pts.map(function (r) { return Number(r.y); });
    var minX = Math.min.apply(null, xs), maxX = Math.max.apply(null, xs);
    var minY = Math.min.apply(null, ys), maxY = Math.max.apply(null, ys);
    var W = 320, H = 200, pad = 12;
    function sx(v) { return pad + (maxX === minX ? 0.5 : (v - minX) / (maxX - minX)) * (W - 2 * pad); }
    function sy(v) { return H - pad - (maxY === minY ? 0.5 : (v - minY) / (maxY - minY)) * (H - 2 * pad); }
    var dots = pts.map(function (r) {
      var o = apOutcome(r.outcome);
      var col = o[0] === '胜' ? '#c53030' : (o[0] === '负' ? '#2ecc71' : '#f1c40f');
      return '<circle cx="' + sx(Number(r.x)).toFixed(1) + '" cy="' + sy(Number(r.y)).toFixed(1) +
        '" r="2.6" fill="' + col + '" opacity="0.8"></circle>';
    }).join('');
    map.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" style="width:100%;height:200px;background:rgba(120,140,130,.10);border-radius:8px">' + dots + '</svg>' +
      '<div class="meta" style="margin-top:3px">红=我方胜 · 绿=负 · 黄=平 · 已显示 ' + sub.length + '/' + AP.tl.length + '</div>';
  }
  var st = $('apTStat');
  if (st) {
    var w = 0, l = 0, d2 = 0;
    sub.forEach(function (r) { if (r.outcome === 'win') w++; else if (r.outcome === 'lose') l++; else d2++; });
    var cur = AP.tl[AP.tlIdx] || {};
    st.textContent = apTime(cur.time) + '（' + (AP.tlIdx + 1) + '/' + AP.tl.length + '）· 累计 胜' + w + ' 负' + l + ' 平' + d2;
  }
}

function apTimelinePlay() {
  var btn = $('apTPlay'), sl = $('apTSlider');
  if (!btn || !sl) return;
  if (AP.tlTimer) {
    clearInterval(AP.tlTimer); AP.tlTimer = null; btn.textContent = '▶ 播放'; return;
  }
  if (AP.tlIdx >= AP.tl.length - 1) { AP.tlIdx = 0; sl.value = 0; apTimelineDraw(); }
  btn.textContent = '⏸ 暂停';
  var step = Math.max(1, Math.floor(AP.tl.length / 120));
  AP.tlTimer = setInterval(function () {
    var v = AP.tlIdx + step;
    if (v >= AP.tl.length - 1) { v = AP.tl.length - 1; clearInterval(AP.tlTimer); AP.tlTimer = null; btn.textContent = '▶ 播放'; }
    AP.tlIdx = v; sl.value = v; apTimelineDraw();
  }, 120);
}

/* ---------------------------- 行军预警 ---------------------------- */
function apMarch() {
  var box = $('apBox');
  box.innerHTML = loadingBox('统计热点…');
  Promise.all([
    pGet('/analytics/clash', { minReports: 3, limit: 20 }, 60),
    pGet('/analytics/battle-search', { sort: 'time_desc', limit: 60, onlyPvp: '1' }, 60)
  ]).then(function (arr) {
    var c = (arr[0] && arr[0].clashes) || [];
    var rows = (arr[1] && arr[1].rows) || [];
    var h = '<div class="subt">争夺热点（同地块高频交战）</div>';
    h += c.length ? c.map(function (x) {
      return '<div class="card tight" style="margin-top:4px"><div class="row"><b style="font-size:12px">(' + x.x + ', ' + x.y + ')</b>' +
        '<span style="flex:1"></span><span class="badge gold">' + (x.reports || []).length + ' 份</span></div>' +
        '<div class="meta">' + apTime(x.time) + ' · wid ' + apEsc(x.wid) + '</div></div>';
    }).join('') : '<div class="empty">暂无高频交战热点</div>';
    h += '<div class="subt" style="margin-top:10px">最近战报流</div><div class="card tight">';
    h += rows.length ? rows.map(function (r) {
      var o = apOutcome(r.outcome);
      return '<div style="padding:5px 0;border-bottom:1px solid var(--line);font-size:12px">' +
        '<b style="color:' + o[1] + '">' + o[0] + '</b> <span class="meta">' + apTime(r.time) + '</span><br>' +
        apEsc(r.attackName) + '（' + apEsc(r.attackUnion) + '） vs ' + apEsc(r.defendName) + '（' + apEsc(r.defendUnion) + '）' +
        (r.x != null ? ' <span class="meta">@' + r.x + ',' + r.y + '</span>' : '') + '</div>';
    }).join('') : '<div class="empty">暂无最近战报</div>';
    h += '</div>';
    box.innerHTML = h;
  }).catch(function (e) { box.innerHTML = errBox('加载失败：' + (e.message || e)); });
}

/* ---------------------------- 作战标注 ---------------------------- */
function apCollab() {
  var box = $('apBox');
  box.innerHTML = '<div class="card tight">' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<input id="apCX" placeholder="X" style="width:64px;padding:7px;border-radius:8px">' +
      '<input id="apCY" placeholder="Y" style="width:64px;padding:7px;border-radius:8px">' +
      '<select id="apCKind" style="padding:7px;border-radius:8px">' +
        [['note', '备注'], ['cmd', '指挥'], ['target', '目标'], ['warn', '预警']].map(function (o) {
          return '<option value="' + o[0] + '">' + o[1] + '</option>';
        }).join('') + '</select></div>' +
    '<input id="apCText" placeholder="标注内容" style="width:100%;padding:7px;border-radius:8px;margin-top:6px">' +
    '<button class="mini" id="apCAdd" style="margin-top:6px;width:100%">添加标注</button></div>' +
    '<div id="apCList">' + loadingBox('读取标注…') + '</div>';
  $('apCAdd').onclick = function () {
    var text = $('apCText').value.trim();
    if (!text) { toast('请填写标注内容'); return; }
    pPost('/analytics/map-annotations', {
      x: $('apCX').value ? num($('apCX').value) : null,
      y: $('apCY').value ? num($('apCY').value) : null,
      kind: $('apCKind').value, text: text, color: '#e67e22'
    }).then(function () { toast('已添加'); apCollabList(); })
      .catch(function (e) { toast('添加失败：' + (e.message || e)); });
  };
  apCollabList();
}

function apCollabList() {
  var body = $('apCList'); if (!body) return;
  pGet('/analytics/map-annotations', null, 40).then(function (d) {
    var list = (d && d.annotations) || [];
    if (!list.length) { body.innerHTML = '<div class="empty">暂无标注</div>'; return; }
    body.innerHTML = list.map(function (a) {
      return '<div class="card tight" style="margin-top:6px">' +
        '<div class="row"><b style="font-size:12.5px">' + apEsc(a.text) + '</b><span style="flex:1"></span>' +
        '<button class="mini" data-del="' + a.id + '">删除</button></div>' +
        '<div class="meta">' + apEsc(a.kind || 'note') + ' · ' + (a.x != null ? a.x + ',' + a.y : '无坐标') +
        (a.wid ? ' · wid ' + apEsc(a.wid) : '') + ' · ' + apEsc(a.author || '') + ' · ' + apTime(a.createdAt) + '</div></div>';
    }).join('');
    body.querySelectorAll('[data-del]').forEach(function (b) {
      b.onclick = function () {
        pDel('/analytics/map-annotations/' + b.dataset.del).then(function () { toast('已删除'); apCollabList(); })
          .catch(function (e) { toast('删除失败：' + (e.message || e)); });
      };
    });
  }).catch(function (e) { body.innerHTML = errBox('读取失败：' + (e.message || e)); });
}
