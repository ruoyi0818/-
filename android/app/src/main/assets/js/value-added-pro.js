/* =========================================================================
   value-added-pro.js —— 安卓端「增值功能中心」
   对齐网页端 web/value-added.js（8 个页签，全是真接口）：
     1 战报批量解析   POST /api/platform/v1/plus/reports/batch
     2 汇总对比       GET  .../reports/summary
     3 模拟任务队列   GET/POST .../sim/jobs
     4 赛季战绩报表   GET .../season/report · POST .../season/report/generate
     5 多盟总控       GET  .../console/alliances
     6 共享队伍库     GET/POST .../teams/shared · 收藏 / 导入模拟器
     7 指挥扩展       定时发布 / 分团看板 / 历史回放 / 语音设置
     8 个人数据导出   GET .../me/export/preview · .../me/export
   与网页端差异：CSV 导出改成「本地按已取到的数据生成 CSV」（WebView 里
   拿不到跨域原始文本），JSON 导出走接口原样落文件。
   ========================================================================= */

var VA_API = '/api/platform/v1/plus';
var VA_TABS = [
  { key: 'reports', name: '战报批量解析' },
  { key: 'compare', name: '汇总对比' },
  { key: 'sim', name: '模拟任务队列' },
  { key: 'season', name: '赛季战绩报表' },
  { key: 'console', name: '多盟总控' },
  { key: 'teams', name: '共享队伍库' },
  { key: 'command', name: '指挥扩展' },
  { key: 'me', name: '个人数据导出' }
];
var VA_SUB = { schedule: '定时发布', board: '分团看板', replay: '历史回放', voice: '语音与设置' };

var VA = {
  tab: 'reports', sub: 'schedule', meta: null, seasons: [], alliances: [], allianceId: 0,
  loading: false, seasonFilter: 0, reports: null, summary: null, jobs: [], jobDetail: null,
  seasonReport: null, console: null, teams: [], groups: [], schedules: [], board: null,
  replay: null, preview: null, settings: null, msg: '', err: ''
};

/* ---------------- 样式（只注入一次） ---------------- */
var VA_CSS = [
  '.va-wrap{padding:2px 0 24px;font-size:14px;line-height:1.6}',
  '.va-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}',
  '.va-head h2{margin:0;font-size:17px;font-weight:700}',
  '.va-badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;border:1px solid rgba(127,127,127,.35);opacity:.85}',
  '.va-tabs{display:flex;gap:5px;flex-wrap:wrap;margin-bottom:10px;border-bottom:1px solid rgba(127,127,127,.22);padding-bottom:8px}',
  '.va-tab{padding:5px 10px;border:1px solid rgba(127,127,127,.3);border-radius:8px;background:transparent;color:inherit;cursor:pointer;font-size:12.5px}',
  '.va-tab.on{background:rgba(70,130,220,.18);border-color:rgba(70,130,220,.6);font-weight:600}',
  '.va-subtabs{display:flex;gap:5px;flex-wrap:wrap;margin:2px 0 10px}',
  '.va-sub{padding:4px 10px;border:1px solid rgba(127,127,127,.28);border-radius:999px;background:transparent;color:inherit;cursor:pointer;font-size:12px}',
  '.va-sub.on{background:rgba(120,170,90,.2);border-color:rgba(120,170,90,.6)}',
  '.va-card{border:1px solid rgba(127,127,127,.25);border-radius:10px;padding:10px 12px;margin-bottom:10px;background:rgba(127,127,127,.05)}',
  '.va-card h3{margin:0 0 8px;font-size:14px;font-weight:700}',
  '.va-row{display:flex;gap:7px;flex-wrap:wrap;align-items:center;margin-bottom:8px}',
  '.va-row label{font-size:12px;opacity:.8}',
  '.va-in,.va-sel,.va-ta{padding:6px 8px;border:1px solid rgba(127,127,127,.4);border-radius:7px;background:#fff;color:inherit;font-size:12.5px;min-width:100px}',
  '.va-ta{width:100%;min-height:88px;font-family:ui-monospace,Consolas,monospace;font-size:11.5px;box-sizing:border-box}',
  '.va-btn{padding:5px 11px;border:1px solid rgba(70,130,220,.55);border-radius:8px;background:rgba(70,130,220,.14);color:inherit;cursor:pointer;font-size:12.5px}',
  '.va-btn.ghost{border-color:rgba(127,127,127,.4);background:transparent}',
  '.va-btn.danger{border-color:rgba(210,80,80,.6);background:rgba(210,80,80,.12)}',
  '.va-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:7px}',
  '.va-kpi{border:1px solid rgba(127,127,127,.24);border-radius:9px;padding:7px 9px;background:rgba(127,127,127,.05)}',
  '.va-kpi b{display:block;font-size:16px;line-height:1.3}',
  '.va-kpi span{font-size:11px;opacity:.75}',
  '.va-tbl{width:100%;border-collapse:collapse;font-size:11.5px;display:block;overflow:auto;max-height:400px}',
  '.va-tbl th,.va-tbl td{border-bottom:1px solid rgba(127,127,127,.18);padding:5px 7px;text-align:left;white-space:nowrap}',
  '.va-tbl th{position:sticky;top:0;background:#eef4f1;font-weight:600;z-index:1}',
  '.va-note{padding:7px 10px;border-radius:8px;margin-bottom:9px;font-size:12.5px}',
  '.va-note.good{background:rgba(80,170,90,.14);border:1px solid rgba(80,170,90,.4)}',
  '.va-note.bad{background:rgba(210,80,80,.14);border:1px solid rgba(210,80,80,.45)}',
  '.va-muted{opacity:.7;font-size:11.5px}',
  '.va-bar{height:8px;border-radius:5px;background:rgba(127,127,127,.18);overflow:hidden;min-width:70px}',
  '.va-bar i{display:block;height:100%;background:rgba(70,150,220,.75)}',
  '.va-tag{display:inline-block;padding:1px 6px;border:1px solid rgba(127,127,127,.3);border-radius:999px;font-size:10.5px;margin-right:4px}',
  '.va-timeline{border-left:2px solid rgba(127,127,127,.3);padding-left:11px;max-height:420px;overflow:auto}',
  '.va-ev{margin-bottom:8px;position:relative}',
  '.va-ev::before{content:"";position:absolute;left:-16px;top:6px;width:7px;height:7px;border-radius:50%;background:rgba(70,150,220,.85)}',
  '.va-ev.urgent::before{background:rgba(220,70,70,.9)}',
  '.va-link{color:#2563a8;text-decoration:underline;cursor:pointer}'
].join('\n');

function vaEnsureCss() {
  if (document.getElementById('vaStyle')) return;
  var st = document.createElement('style');
  st.id = 'vaStyle'; st.textContent = VA_CSS;
  document.head.appendChild(st);
}

/* ---------------- 接口 ---------------- */
function vaWithAid(path) {
  if (!VA.allianceId) return path;
  return path + (path.indexOf('?') >= 0 ? '&' : '?') + 'allianceId=' + encodeURIComponent(VA.allianceId);
}
function vaApi(path, method, body) {
  return apiAsync(method || 'GET', VA_API + vaWithAid(path), null, body || null, 90);
}
function vaQs(o) {
  var p = [];
  Object.keys(o || {}).forEach(function (k) {
    if (o[k] === undefined || o[k] === null || o[k] === '') return;
    p.push(encodeURIComponent(k) + '=' + encodeURIComponent(o[k]));
  });
  return p.length ? '?' + p.join('&') : '';
}
function vaNum(v) { var x = Number(v); return isFinite(x) ? x : 0; }
function vaFmt(v) { return (v === null || v === undefined || v === '') ? '—' : String(v); }

/* ---------------- 通用渲染 ---------------- */
function vaKpi(label, value) {
  return '<div class="va-kpi"><b>' + esc(vaFmt(value)) + '</b><span>' + esc(label) + '</span></div>';
}
function vaTable(cols, rows, empty) {
  if (!rows || !rows.length) return '<div class="va-muted">' + esc(empty || '暂无数据') + '</div>';
  var head = '<tr>' + cols.map(function (c) { return '<th>' + esc(c.label) + '</th>'; }).join('') + '</tr>';
  var body = rows.map(function (r) {
    return '<tr>' + cols.map(function (c) {
      var v = typeof c.get === 'function' ? c.get(r) : r[c.key];
      return '<td>' + (c.html ? v : esc(vaFmt(v))) + '</td>';
    }).join('') + '</tr>';
  }).join('');
  return '<table class="va-tbl"><thead>' + head + '</thead><tbody>' + body + '</tbody></table>';
}
function vaSeasonOptions(sel) {
  var h = '<option value="0">全部（未分赛季）</option>';
  (VA.seasons || []).forEach(function (s) {
    h += '<option value="' + s.id + '"' + (String(sel || '') === String(s.id) ? ' selected' : '') + '>' +
      esc(s.name + (s.status === 'archived' ? '（已归档）' : '')) + '</option>';
  });
  return h;
}
function vaSeasonSel(id) { return '<select class="va-sel" id="' + id + '">' + vaSeasonOptions(VA.seasonFilter) + '</select>'; }
function vaBar(v, max) {
  var w = max > 0 ? Math.max(2, Math.round(vaNum(v) / max * 100)) : 0;
  return '<div class="va-bar"><i style="width:' + w + '%"></i></div>';
}

/* ---------------- 各页签 ---------------- */
function vaViewReports() {
  var d = VA.reports, sum = d && d.summary;
  return '<div class="va-card"><h3>批量解析条件</h3>' +
    '<div class="va-row"><label>起</label><input class="va-in" type="date" id="vaFrom">' +
    '<label>止</label><input class="va-in" type="date" id="vaTo">' +
    '<label>玩家</label><input class="va-in" id="vaPlayer" placeholder="模糊匹配"></div>' +
    '<div class="va-row"><label>赛季</label>' + vaSeasonSel('vaSeason') +
    '<label>条数</label><input class="va-in" type="number" id="vaLimit" value="500" style="width:84px">' +
    '<label><input type="checkbox" id="vaPvp"> 仅玩家对战</label></div>' +
    '<div class="va-row"><button class="va-btn" data-act="reports-run">解析</button>' +
    '<button class="va-btn ghost" data-act="reports-export">导出 CSV</button>' +
    '<span class="va-muted">含我方视角胜负、兵力损失、交换比、武将与坐标</span></div></div>' +
    (sum ? '<div class="va-card"><h3>本批汇总（' + vaNum(d.count) + ' 封）</h3><div class="va-grid">' +
      vaKpi('场次', sum.total) + vaKpi('胜', sum.win) + vaKpi('平', sum.draw) + vaKpi('负', sum.lose) +
      vaKpi('胜率', (sum.total ? Math.round(sum.win / sum.total * 1000) / 10 : 0) + '%') +
      vaKpi('我方损失', sum.myLoss) + vaKpi('敌方损失', sum.foeLoss) +
      vaKpi('交换比', sum.exchange == null ? '无损' : sum.exchange) + '</div></div>' : '') +
    '<div class="va-card"><h3>解析明细</h3>' +
    vaTable([
      { label: '时间', key: 'time' }, { label: '我方', key: 'myPlayer' }, { label: '对手', key: 'foePlayer' },
      { label: '结果', key: 'outcomeLabel' }, { label: '我方武将', get: function (r) { return (r.myHeroes || []).join('/'); } },
      { label: '我损', key: 'myLoss' }, { label: '敌损', key: 'foeLoss' }, { label: '交换比', key: 'exchangeText' },
      { label: '坐标', get: function (r) { return r.x && r.y ? r.x + ',' + r.y : '—'; } }
    ], d && d.items, '点「解析」加载战报明细') + '</div>' +
    (sum && sum.topPlayers && sum.topPlayers.length ? '<div class="va-card"><h3>参战成员 Top</h3>' +
      vaTable([{ label: '成员', key: 'player' }, { label: '场次', key: 'total' }, { label: '胜', key: 'win' },
        { label: '胜率', get: function (r) { return r.winRate + '%'; } }, { label: '交换比', key: 'exchange' }], sum.topPlayers) + '</div>' : '');
}

function vaViewCompare() {
  var s = VA.summary && VA.summary.summary;
  var cmp = VA.summary && VA.summary.compare;
  var trend = s ? (s.trend || []) : [];
  var maxDay = trend.reduce(function (a, x) { return Math.max(a, vaNum(x.total)); }, 0);
  return '<div class="va-card"><h3>汇总口径</h3><div class="va-row">' +
    '<label>赛季</label>' + vaSeasonSel('vaCmpSeason') +
    '<label>对比</label><select class="va-sel" id="vaCmpOther"><option value="0">不对比</option>' +
    (VA.seasons || []).map(function (x) { return '<option value="' + x.id + '">' + esc(x.name) + '</option>'; }).join('') + '</select>' +
    '<button class="va-btn" data-act="compare-run">汇总</button></div>' +
    '<div class="va-muted">交换比 = 敌方损失 / 我方损失；我损为 0 计「无损」</div></div>' +
    (s ? '<div class="va-card"><h3>整体（' + vaNum(VA.summary.count) + ' 封）</h3><div class="va-grid">' +
      vaKpi('场次', s.total) + vaKpi('胜/平/负', s.win + '/' + s.draw + '/' + s.lose) +
      vaKpi('胜率', (s.total ? Math.round(s.win / s.total * 1000) / 10 : 0) + '%') +
      vaKpi('交换比', s.exchange == null ? '无损' : s.exchange) +
      vaKpi('PVP 场次', s.pvp) + vaKpi('我方总损失', s.myLoss) + '</div></div>' : '') +
    (cmp && cmp.length ? '<div class="va-card"><h3>赛季对比</h3>' +
      vaTable([{ label: '赛季', key: 'seasonId' }, { label: '场次', key: 'count' },
        { label: '胜', get: function (r) { return r.summary.win; } },
        { label: '负', get: function (r) { return r.summary.lose; } },
        { label: '交换比', get: function (r) { return r.summary.exchange == null ? '无损' : r.summary.exchange; } },
        { label: '我方损失', get: function (r) { return r.summary.myLoss; } }], cmp) + '</div>' : '') +
    (trend.length ? '<div class="va-card"><h3>每日战况</h3>' +
      vaTable([{ label: '日期', key: 'day' }, { label: '场次', key: 'total' },
        { label: '分布', html: true, get: function (r) { return vaBar(r.total, maxDay); } },
        { label: '胜', key: 'win' }, { label: '负', key: 'lose' },
        { label: '交换比', key: 'exchange' }], trend) + '</div>' : '') +
    (s && s.topTeams && s.topTeams.length ? '<div class="va-card"><h3>常用队伍</h3>' +
      vaTable([{ label: '队伍', key: 'team' }, { label: '场次', key: 'total' }, { label: '胜', key: 'win' },
        { label: '胜率', get: function (r) { return r.winRate + '%'; } }, { label: '交换比', key: 'exchange' }], s.topTeams) + '</div>' : '');
}

function vaViewSim() {
  return '<div class="va-card"><h3>提交云端模拟任务</h3>' +
    '<div class="va-muted" style="margin-bottom:7px">本地算力不足时可把批量模拟交给服务端排队执行；免费账号单次上限 ' +
    esc((VA.meta && VA.meta.simRunsMax) || 200) + ' 局，同盟会员/管理可到 3000 局。</div>' +
    '<div class="va-row"><label>局数</label><input class="va-in" type="number" id="vaRuns" value="200" style="width:90px">' +
    '<label>模式</label><select class="va-sel" id="vaMode"><option value="analyze">战报分析</option><option value="batch">批量统计</option></select></div>' +
    '<div class="va-row"><button class="va-btn" data-act="sim-submit">提交任务</button>' +
    '<button class="va-btn ghost" data-act="sim-refresh">刷新状态</button></div>' +
    '<textarea class="va-ta" id="vaCfg" spellcheck="false">' + esc(JSON.stringify({
      attacker: { name: '我方', heroes: [] }, defender: { name: '敌方', heroes: [] }, maxRounds: 8
    }, null, 2)) + '</textarea></div>' +
    '<div class="va-card"><h3>任务队列</h3>' +
    vaTable([{ label: '编号', key: 'jobNo' }, { label: '模式', key: 'mode' }, { label: '局数', key: 'runs' },
      { label: '状态', key: 'status' }, { label: '进度', html: true, get: function (r) { return vaBar(r.progress, 100); } },
      { label: '提交时间', key: 'createdAt' },
      { label: '操作', html: true, get: function (r) {
        return '<span class="va-link" data-act="sim-detail" data-id="' + r.id + '">详情</span> ' +
          (r.status === 'pending' ? '<span class="va-link" data-act="sim-cancel" data-id="' + r.id + '">取消</span>' : '') +
          ((r.status === 'failed' || r.status === 'cancelled') ? '<span class="va-link" data-act="sim-retry" data-id="' + r.id + '">重试</span>' : '');
      } }], VA.jobs, '暂无任务；提交后约 15 秒内由后台消费') + '</div>' +
    (VA.jobDetail ? '<div class="va-card"><h3>任务详情 #' + esc(VA.jobDetail.id) + '</h3>' +
      '<div class="va-muted">状态 ' + esc(VA.jobDetail.status) + (VA.jobDetail.error ? ' · ' + esc(VA.jobDetail.error) : '') + '</div>' +
      '<textarea class="va-ta" readonly spellcheck="false">' + esc(JSON.stringify(VA.jobDetail.result || {}, null, 2).slice(0, 12000)) + '</textarea></div>' : '');
}

function vaViewSeason() {
  var r = VA.seasonReport, b = r && r.battles;
  return '<div class="va-card"><h3>赛季战绩报表</h3><div class="va-row">' +
    '<label>赛季</label>' + vaSeasonSel('vaRepSeason') + '</div>' +
    '<div class="va-row"><button class="va-btn" data-act="season-load">读取报表</button>' +
    '<button class="va-btn" data-act="season-generate">生成/刷新</button>' +
    '<button class="va-btn ghost" data-act="season-export">导出 CSV</button>' +
    '<button class="va-btn ghost" data-act="season-share">分享图</button></div>' +
    '<div class="va-muted">业务数据已绑定赛季；可查看覆盖率、按赛季隔离统计并归档对比。</div></div>' +
    (r ? '<div class="va-card"><h3>' + esc(r.seasonName) + ' · ' + esc(r.allianceName || '本盟') + '</h3>' +
      '<div class="va-grid">' + vaKpi('场次', b.total) + vaKpi('胜/负', b.win + ' / ' + b.lose) +
      vaKpi('胜率', (b.total ? Math.round(b.win / b.total * 1000) / 10 : 0) + '%') +
      vaKpi('交换比', b.exchange == null ? '无损' : b.exchange) +
      vaKpi('盟成员', r.infra.members) + vaKpi('指挥指令', r.infra.commands) +
      vaKpi('紧急指令', r.infra.urgent) + vaKpi('回执完成率', r.receiptRate + '%') +
      vaKpi('自定义上报', r.infra.submissions) + vaKpi('共享队伍', r.infra.sharedTeams) + '</div>' +
      '<div class="va-muted" style="margin-top:7px">生成时间 ' + esc(r.generatedAt) +
      (r.cached ? ' · 已缓存' : '') + (r.compare ? ' · 对比上赛季「' + esc(r.compare.name) + '」' + vaNum(r.compare.summary.total) + ' 场' : '') + '</div></div>' : '') +
    (b && b.topPlayers && b.topPlayers.length ? '<div class="va-card"><h3>成员战绩榜</h3>' +
      vaTable([{ label: '成员', key: 'player' }, { label: '场次', key: 'total' }, { label: '胜', key: 'win' },
        { label: '负', key: 'lose' }, { label: '胜率', get: function (x) { return x.winRate + '%'; } },
        { label: '我损', key: 'myLoss' }, { label: '敌损', key: 'foeLoss' }, { label: '交换比', key: 'exchange' }], b.topPlayers) + '</div>' : '') +
    (VA.seasons && VA.seasons.length ? '<div class="va-card"><h3>赛季与数据绑定</h3>' +
      vaTable([{ label: '赛季', key: 'name' }, { label: '状态', key: 'status' }, { label: '开始', key: 'startAt' },
        { label: '结束', key: 'endAt' }, { label: '战报总数', key: 'total' }, { label: '已绑定', key: 'bound' }], VA.seasons) +
      '<div class="va-row" style="margin-top:8px"><button class="va-btn ghost" data-act="season-rebind">重建赛季绑定</button>' +
      '<span class="va-muted">把尚未归属的业务数据回填到当前活跃赛季</span></div></div>' : '');
}

function vaViewConsole() {
  var d = VA.console, t = d && d.totals;
  return '<div class="va-card"><h3>多盟总控面板</h3><div class="va-row">' +
    '<button class="va-btn" data-act="console-load">刷新</button>' +
    (VA.meta && VA.meta.isSiteAdmin ? '<label><input type="checkbox" id="vaAll"> 查看全部同盟（站长）</label>' : '') + '</div>' +
    '<div class="va-muted">聚合成员数、待审核、活跃指令、未回执指令、战报量与最近战报时间</div></div>' +
    (t ? '<div class="va-card"><h3>跨盟合计</h3><div class="va-grid">' +
      vaKpi('同盟数', t.alliances) + vaKpi('成员总数', t.members) + vaKpi('战报总数', t.battles) +
      vaKpi('活跃指令', t.openCommands) + vaKpi('待审核', t.pendingRequests) + '</div></div>' : '') +
    '<div class="va-card"><h3>各盟看板</h3>' +
    vaTable([{ label: '同盟', key: 'name' }, { label: 'ID', key: 'allianceId' },
      { label: '赛季', key: 'season' }, { label: '成员', get: function (r) { return r.stats.members; } },
      { label: '战报', get: function (r) { return r.stats.battles; } },
      { label: '活跃指令', get: function (r) { return r.stats.openCommands; } },
      { label: '紧急', get: function (r) { return r.stats.urgent; } }, { label: '待审核', key: 'pendingRequests' },
      { label: '最近战报', get: function (r) { return r.stats.lastBattle || '—'; } }], d && d.items, '点「刷新」加载') + '</div>';
}

function vaViewTeams() {
  return '<div class="va-card"><h3>同盟共享队伍库</h3>' +
    '<div class="va-row"><label>方案名</label><input class="va-in" id="vaTeamName" placeholder="如：主力一队">' +
    '<label>标签</label><input class="va-in" id="vaTeamTags" placeholder="主力,拆迁"></div>' +
    '<div class="va-row"><button class="va-btn" data-act="team-add">录入</button>' +
    '<button class="va-btn ghost" data-act="team-refresh">刷新</button>' +
    '<label><input type="checkbox" id="vaFavOnly"> 只看收藏</label></div>' +
    '<div class="va-muted" style="margin-bottom:6px">武将配置 JSON：</div>' +
    '<textarea class="va-ta" id="vaTeamPayload" spellcheck="false">{"heroes":[{"name":"刘备"},{"name":"关羽"},{"name":"张飞"}]}</textarea></div>' +
    '<div class="va-card"><h3>方案列表</h3>' +
    vaTable([{ label: '方案', key: 'name' }, { label: '武将', get: function (r) { return (r.heroes || []).join('/') || '—'; } },
      { label: '标签', get: function (r) { return (r.tags || []).join('、'); } }, { label: '来源', key: 'source' },
      { label: '录入人', key: 'createdBy' }, { label: '时间', key: 'createdAt' },
      { label: '操作', html: true, get: function (r) {
        return '<span class="va-link" data-act="team-fav" data-id="' + r.id + '" data-on="' + (r.favorite ? '0' : '1') + '">' +
          (r.favorite ? '取消收藏' : '收藏') + '</span> · <span class="va-link" data-act="team-import" data-id="' + r.id + '">导入模拟器</span> · ' +
          '<span class="va-link" data-act="team-del" data-id="' + r.id + '">删除</span>';
      } }], VA.teams, '暂无共享方案') + '</div>';
}

function vaViewCommand() {
  var sub = VA.sub;
  var h = '<div class="va-subtabs">' + Object.keys(VA_SUB).map(function (k) {
    return '<button type="button" class="va-sub' + (sub === k ? ' on' : '') + '" data-sub="' + k + '">' + esc(VA_SUB[k]) + '</button>';
  }).join('') + '</div>';
  if (sub === 'schedule') {
    h += '<div class="va-card"><h3>指令定时发布</h3>' +
      '<div class="va-row"><label>标题</label><input class="va-in" id="vaSchTitle" style="min-width:180px"></div>' +
      '<div class="va-row"><label>发布时间</label><input class="va-in" type="datetime-local" id="vaSchAt">' +
      '<label>频道ID</label><input class="va-in" type="number" id="vaSchCh" value="0" style="width:74px"></div>' +
      '<div class="va-row"><label>优先级</label><select class="va-sel" id="vaSchPri">' +
      '<option value="normal">普通</option><option value="important">重要</option><option value="urgent">紧急红标</option></select>' +
      '<label>重复</label><select class="va-sel" id="vaSchRepeat"><option value="once">不重复</option><option value="daily">每天</option><option value="weekly">每周</option></select></div>' +
      '<div class="va-row"><label>坐标</label><input class="va-in" id="vaSchCoord" placeholder="305,123" style="width:100px"></div>' +
      '<textarea class="va-ta" id="vaSchContent" placeholder="指令正文（可选）" style="min-height:60px"></textarea>' +
      '<div class="va-row" style="margin-top:8px"><button class="va-btn" data-act="sch-add">创建</button>' +
      '<button class="va-btn ghost" data-act="sch-refresh">刷新</button></div></div>' +
      '<div class="va-card"><h3>待发布 / 已发布</h3>' +
      vaTable([{ label: '标题', key: 'title' }, { label: '发布时间', key: 'scheduledAt' },
        { label: '优先级', key: 'priorityLabel' }, { label: '重复', key: 'repeatLabel' },
        { label: '状态', key: 'status' }, { label: '指令ID', key: 'commandId' },
        { label: '操作', html: true, get: function (r) {
          return r.status === 'pending' ? '<span class="va-link" data-act="sch-cancel" data-id="' + r.id + '">取消</span>' : '—';
        } }], VA.schedules, '暂无定时指令') + '</div>';
  } else if (sub === 'board') {
    h += '<div class="va-card"><h3>分团分组指挥看板</h3>' +
      '<div class="va-row"><label>分团名</label><input class="va-in" id="vaGrpName"></div>' +
      '<div class="va-row"><label>成员</label><input class="va-in" id="vaGrpMembers" placeholder="逗号分隔" style="min-width:200px"></div>' +
      '<div class="va-row"><button class="va-btn" data-act="grp-add">新增分团</button>' +
      '<button class="va-btn ghost" data-act="grp-refresh">刷新看板</button></div></div>' +
      '<div class="va-card"><h3>回执统计</h3>' +
      vaTable([{ label: '分团', key: 'name' }, { label: '成员数', key: 'memberCount' },
        { label: '指令数', key: 'commands' }, { label: '响应率', get: function (r) { return r.responseRate + '%'; } },
        { label: '已执行', key: 'executed' }, { label: '待响应', key: 'pendingCommands' }],
        VA.board && VA.board.items, '暂无分团') + '</div>' +
      (VA.board && VA.board.items && VA.board.items.length && VA.board.items[0].noResponse && VA.board.items[0].noResponse.length ?
        '<div class="va-card"><h3>未响应成员</h3>' + vaTable([
          { label: '分团', get: function () { return VA.board.items[0].name; } },
          { label: '指令', key: 'title' }, { label: '成员', key: 'member' }
        ], VA.board.items[0].noResponse) + '</div>' : '') +
      '<div class="va-card"><h3>分团列表</h3>' +
      vaTable([{ label: '名称', key: 'name' }, { label: '成员', get: function (r) { return (r.memberNames || []).join('、'); } },
        { label: '备注', key: 'note' }, { label: '创建人', key: 'createdBy' },
        { label: '操作', html: true, get: function (r) { return '<span class="va-link" data-act="grp-del" data-id="' + r.id + '">删除</span>'; } }],
        VA.groups, '暂无分团') + '</div>';
  } else if (sub === 'replay') {
    h += '<div class="va-card"><h3>指挥指令历史回放</h3>' +
      '<div class="va-row"><label>起</label><input class="va-in" type="datetime-local" id="vaRepFrom">' +
      '<label>止</label><input class="va-in" type="datetime-local" id="vaRepTo"></div>' +
      '<div class="va-row"><button class="va-btn" data-act="rep-load">加载时间轴</button>' +
      '<span class="va-muted">' + (VA.replay ? '共 ' + vaNum(VA.replay.count) + ' 条事件' : '按时间正序合并指令/回执/审计') + '</span></div></div>';
    var evs = VA.replay && VA.replay.events;
    h += '<div class="va-card"><h3>时间轴</h3>' + (evs && evs.length ?
      '<div class="va-timeline">' + evs.slice(-200).map(function (e) {
        return '<div class="va-ev' + (e.priority === 'urgent' ? ' urgent' : '') + '">' +
          '<span class="va-tag">' + esc(e.at) + '</span><b>' + esc(e.label) + '</b> ' + esc(e.title) +
          (e.detail ? '<div class="va-muted">' + esc(e.detail) + '</div>' : '') + '</div>';
      }).join('') + '</div>' : '<div class="va-muted">点「加载时间轴」查看</div>') + '</div>';
  } else {
    var st = VA.settings || {};
    h += '<div class="va-card"><h3>语音播报与跨端设置</h3>' +
      '<div class="va-row"><label><input type="checkbox" id="vaVoice"' + (st.voiceEnabled === false ? '' : ' checked') + '> 紧急指令语音播报</label></div>' +
      '<div class="va-row"><label><input type="checkbox" id="vaVoiceOnly"' + (st.voiceUrgentOnly === false ? '' : ' checked') + '> 仅紧急指令播报</label></div>' +
      '<div class="va-row"><button class="va-btn" data-act="voice-save">保存设置</button></div>' +
      '<div class="va-muted">设置保存在服务端，网页/数据端/安卓三端共用。免打扰只屏蔽普通指令，紧急红标无法屏蔽。</div></div>' +
      '<div class="va-card"><h3>说明</h3><div class="va-muted">基础指挥（发布/查看/回执/紧急通知）永久免费。' +
      '定时发布、分团看板、历史回放、语音播报属于增值扩展，由站长通过灰度开关按同盟开放。</div></div>';
  }
  return h;
}

function vaViewMe() {
  var p = VA.preview;
  return '<div class="va-card"><h3>个人自有数据导出</h3>' +
    '<div class="va-muted" style="margin-bottom:8px">导出本人账号信息、同盟关联、兑换与订阅记录、抽卡记录、模拟任务、' +
    '上报与回执、共享队伍与收藏、个人设置及导出历史。不含密码/令牌/他人数据。</div>' +
    '<div class="va-row"><button class="va-btn" data-act="me-preview">刷新预览</button>' +
    '<button class="va-btn" data-act="me-json">下载 JSON</button>' +
    '<span class="va-muted">' + (p ? '合计 ' + vaNum(p.total) + ' 行' : '') + '</span></div></div>' +
    (p ? '<div class="va-card"><h3>数据分节</h3>' +
      vaTable([{ label: '数据集', key: 'name' }, { label: '行数', key: 'rows' }],
        Object.keys(p.sections || {}).map(function (k) { return { name: k, rows: p.sections[k] }; })) + '</div>' : '');
}

/* ---------------- 骨架 + 绘制 ---------------- */
function vaShell() {
  return '<div class="va-wrap" id="vaRoot">' +
    '<div class="va-head"><h2>增值功能中心</h2>' +
    '<span class="va-badge">基础能力永久免费 · 高级能力按盟灰度</span>' +
    (VA.loading ? '<span class="va-muted">处理中…</span>' : '') + '<span id="vaAidBox"></span></div>' +
    '<div id="vaMsg"></div>' +
    '<div class="va-tabs">' + VA_TABS.map(function (t) {
      return '<button type="button" class="va-tab' + (VA.tab === t.key ? ' on' : '') + '" data-tab="' + t.key + '">' + esc(t.name) + '</button>';
    }).join('') + '</div>' +
    '<div id="vaBody"></div></div>';
}

function vaPaint() {
  vaEnsureCss();
  var box = $('view');
  if (!box) return;
  box.innerHTML = vaShell();
  var body = $('vaBody');
  if (!body) return;
  var fn = ({ reports: vaViewReports, compare: vaViewCompare, sim: vaViewSim, season: vaViewSeason,
    console: vaViewConsole, teams: vaViewTeams, command: vaViewCommand, me: vaViewMe })[VA.tab] || vaViewReports;
  body.innerHTML = fn();
  var msg = $('vaMsg');
  if (msg) msg.innerHTML = VA.err ? '<div class="va-note bad">' + esc(VA.err) + '</div>' :
    (VA.msg ? '<div class="va-note good">' + esc(VA.msg) + '</div>' : '');
  vaPaintAid();
  vaBind();
}

function vaPaintAid() {
  var box = $('vaAidBox');
  if (!box) return;
  if (!VA.meta || !VA.meta.isSiteAdmin || !VA.alliances.length) { box.innerHTML = ''; return; }
  box.innerHTML = '<label class="va-muted">同盟 ' +
    '<select class="va-sel" id="vaAid">' + VA.alliances.map(function (a) {
      return '<option value="' + vaNum(a.id) + '"' + (vaNum(a.id) === vaNum(VA.allianceId) ? ' selected' : '') + '>' + esc(a.name) + '</option>';
    }).join('') + '</select></label>';
  var sel = $('vaAid');
  if (sel) sel.onchange = function () {
    VA.allianceId = vaNum(sel.value); VA.err = ''; VA.msg = '';
    vaRun(async function () { await vaLoadMeta(); await vaLoadCurrent(); vaPaint(); });
  };
}

/* 事件用委托（每次重绘都绑会重复触发） */
function vaBind() {
  var box = $('view');
  if (!box || box.__vaBound) return;
  box.__vaBound = true;
  box.addEventListener('click', function (ev) {
    var t = ev.target && ev.target.closest ? ev.target.closest('[data-tab],[data-sub],[data-act]') : null;
    if (!t) return;
    if (t.dataset.tab) {
      VA.tab = t.dataset.tab; VA.err = ''; VA.msg = '';
      vaPaint();
      vaRun(async function () { await vaLoadCurrent(); vaPaint(); });
      return;
    }
    if (t.dataset.sub) { VA.sub = t.dataset.sub; vaPaint(); return; }
    vaRun(function () { return vaAct(t.dataset.act, vaNum(t.dataset.id), t); });
  });
}

function vaVal(id) { var e = $(id); return e ? e.value : ''; }
function vaChecked(id) { var e = $(id); return !!(e && e.checked); }
function vaSeasonVal(id) { VA.seasonFilter = vaNum(vaVal(id)); return VA.seasonFilter; }
function vaNormAt(v) { return v ? String(v).replace('T', ' ').slice(0, 19) : ''; }

function vaNotice(m, isErr) {
  VA.msg = isErr ? '' : m; VA.err = isErr ? m : '';
  var el = $('vaMsg');
  if (el) el.innerHTML = m ? '<div class="va-note ' + (isErr ? 'bad' : 'good') + '">' + esc(m) + '</div>' : '';
  if (!isErr && m) toast(m);
}

function vaRun(fn) {
  VA.loading = true;
  var box = $('vaRoot');
  if (box) box.classList.add('va-busy');
  return Promise.resolve().then(fn).catch(function (e) {
    vaNotice((e && (e.body && e.body.error)) || (e && e.message) || String(e), true);
  }).then(function () {
    VA.loading = false;
  });
}

/* ---------------- 数据加载 ---------------- */
function vaLoadMeta() {
  return vaApi('/meta').then(function (m) {
    VA.meta = m;
    VA.alliances = (m && m.alliances) || [];
    if (m && m.isSiteAdmin) {
      var cur = vaNum(m.allianceId) || (VA.alliances[0] && vaNum(VA.alliances[0].id)) || 0;
      if (!VA.allianceId || !VA.alliances.some(function (a) { return vaNum(a.id) === vaNum(VA.allianceId); })) VA.allianceId = cur;
    }
    return vaApi('/seasons').then(function (d) {
      VA.seasons = (d && d.items) || [];
      return vaApi('/settings').then(function (s) { VA.settings = (s && s.settings) || {}; });
    });
  });
}
function vaRefreshReports() {
  return vaApi('/reports/batch', 'POST', {
    dateFrom: vaVal('vaFrom'), dateTo: vaVal('vaTo'), player: vaVal('vaPlayer'),
    seasonId: vaSeasonVal('vaSeason'), onlyPvp: vaChecked('vaPvp'), limit: vaNum(vaVal('vaLimit')) || 500
  }).then(function (d) { VA.reports = d; });
}
function vaRefreshCompare() {
  return vaApi('/reports/summary' + vaQs({
    seasonId: vaSeasonVal('vaCmpSeason'),
    compare: vaVal('vaCmpOther') && vaVal('vaCmpOther') !== '0' ? vaVal('vaCmpOther') : ''
  })).then(function (d) { VA.summary = d; });
}
function vaRefreshJobs() { return vaApi('/sim/jobs').then(function (d) { VA.jobs = (d && d.items) || []; }); }
function vaRefreshSeason() { return vaApi('/season/report' + vaQs({ seasonId: vaSeasonVal('vaRepSeason') })).then(function (d) { VA.seasonReport = d; }); }
function vaRefreshConsole() { return vaApi('/console/alliances' + vaQs({ all: vaChecked('vaAll') ? '1' : '' })).then(function (d) { VA.console = d; }); }
function vaRefreshTeams() { return vaApi('/teams/shared' + vaQs({ favorite: vaChecked('vaFavOnly') ? '1' : '' })).then(function (d) { VA.teams = (d && d.items) || []; }); }
function vaRefreshSchedules() { return vaApi('/cmd/schedules').then(function (d) { VA.schedules = (d && d.items) || []; }); }
function vaRefreshGroups() {
  return vaApi('/cmd/groups').then(function (d) {
    VA.groups = (d && d.items) || [];
    return vaApi('/cmd/board').then(function (b) { VA.board = b; });
  });
}
function vaRefreshPreview() { return vaApi('/me/export/preview').then(function (d) { VA.preview = d; }); }

function vaLoadCurrent() {
  var t = VA.tab;
  if (t === 'reports') return vaRefreshReports();
  if (t === 'compare') return vaRefreshCompare();
  if (t === 'sim') return vaRefreshJobs();
  if (t === 'season') return vaRefreshSeason();
  if (t === 'console') return vaRefreshConsole();
  if (t === 'teams') return vaRefreshTeams();
  if (t === 'command') return vaRefreshSchedules().then(vaRefreshGroups);
  if (t === 'me') return vaRefreshPreview();
  return Promise.resolve();
}

/* ---------------- 动作 ---------------- */
function vaAct(act, id, t) {
  if (!act) return Promise.resolve();
  if (act === 'reports-run') return vaRefreshReports().then(function () { vaPaint(); vaNotice('已解析 ' + vaNum(VA.reports.count) + ' 封战报'); });
  if (act === 'reports-export') return vaExportReportsCsv();
  if (act === 'compare-run') return vaRefreshCompare().then(function () { vaPaint(); vaNotice('汇总完成'); });
  if (act === 'sim-submit') {
    var cfg;
    try { cfg = JSON.parse(vaVal('vaCfg')); } catch (e) { throw new Error('模拟配置不是合法 JSON'); }
    return vaApi('/sim/jobs', 'POST', { runs: vaNum(vaVal('vaRuns')) || 200, mode: vaVal('vaMode'), config: cfg })
      .then(vaRefreshJobs).then(function () { vaPaint(); vaNotice('任务已提交，后台排队执行中'); });
  }
  if (act === 'sim-refresh') return vaRefreshJobs().then(vaPaint);
  if (act === 'sim-detail') return vaApi('/sim/jobs/' + id).then(function (d) { VA.jobDetail = d.job; vaPaint(); });
  if (act === 'sim-cancel') return vaApi('/sim/jobs/' + id + '/cancel', 'POST', {}).then(vaRefreshJobs).then(vaPaint);
  if (act === 'sim-retry') return vaApi('/sim/jobs/' + id + '/retry', 'POST', {}).then(vaRefreshJobs).then(vaPaint);
  if (act === 'season-load') return vaRefreshSeason().then(vaPaint);
  if (act === 'season-generate') {
    return vaApi('/season/report/generate', 'POST', { seasonId: vaSeasonVal('vaRepSeason') })
      .then(vaRefreshSeason).then(vaLoadMeta).then(function () { vaPaint(); vaNotice('赛季战绩报表已生成'); });
  }
  if (act === 'season-export') return vaExportSeasonCsv();
  if (act === 'season-share') {
    return vaApi('/season/report/share' + vaQs({ seasonId: vaSeasonVal('vaRepSeason') })).then(function (d) {
      vaDrawShareCard(d.card);
      vaNotice('分享图已生成并保存');
    });
  }
  if (act === 'season-rebind') {
    return vaApi('/seasons/rebind', 'POST', { seasonId: vaSeasonVal('vaRepSeason') }).then(function (rb) {
      return vaLoadMeta().then(function () { vaPaint(); vaNotice('已回填 ' + vaNum(rb && rb.bound) + ' 行到赛季'); });
    });
  }
  if (act === 'console-load') return vaRefreshConsole().then(vaPaint);
  if (act === 'team-add') {
    var payload;
    try { payload = JSON.parse(vaVal('vaTeamPayload') || '{}'); } catch (e) { throw new Error('队伍配置不是合法 JSON'); }
    var tags = vaVal('vaTeamTags').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    return vaApi('/teams/shared', 'POST', { name: vaVal('vaTeamName'), tags: tags, payload: payload })
      .then(vaRefreshTeams).then(function () { vaPaint(); vaNotice('共享方案已录入'); });
  }
  if (act === 'team-refresh') return vaRefreshTeams().then(vaPaint);
  if (act === 'team-fav') {
    return vaApi('/teams/favorite', 'POST', { teamId: id, on: t && t.dataset.on === '1' })
      .then(vaRefreshTeams).then(vaPaint);
  }
  if (act === 'team-del') return vaApi('/teams/shared/' + id, 'DELETE').then(vaRefreshTeams).then(vaPaint);
  if (act === 'team-import') {
    return vaApi('/teams/shared/' + id + '/import-sim', 'POST', {}).then(function (im) {
      try { localStorage.setItem('stzb.sim.import', JSON.stringify(im.config)); } catch (e) {}
      if (im.error) vaNotice('配置已生成（引擎未就绪）：' + im.error, true);
      else vaNotice('已生成模拟配置，正在打开战斗推演…');
      setTimeout(function () { try { setView('sim'); } catch (e) {} }, 400);
    });
  }
  if (act === 'sch-add') {
    return vaApi('/cmd/schedules', 'POST', {
      title: vaVal('vaSchTitle'), content: vaVal('vaSchContent'), scheduledAt: vaNormAt(vaVal('vaSchAt')),
      channelId: vaNum(vaVal('vaSchCh')), priority: vaVal('vaSchPri'), repeatKind: vaVal('vaSchRepeat'),
      coordText: vaVal('vaSchCoord')
    }).then(vaRefreshSchedules).then(function () { vaPaint(); vaNotice('定时指令已创建，到点自动发布并推送三端'); });
  }
  if (act === 'sch-refresh') return vaRefreshSchedules().then(vaPaint);
  if (act === 'sch-cancel') return vaApi('/cmd/schedules/' + id + '/cancel', 'POST', {}).then(vaRefreshSchedules).then(vaPaint);
  if (act === 'grp-add') {
    var mem = vaVal('vaGrpMembers').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    return vaApi('/cmd/groups', 'POST', { name: vaVal('vaGrpName'), memberNames: mem })
      .then(vaRefreshGroups).then(function () { vaPaint(); vaNotice('分团已创建'); });
  }
  if (act === 'grp-refresh') return vaRefreshGroups().then(vaPaint);
  if (act === 'grp-del') return vaApi('/cmd/groups/' + id, 'DELETE').then(vaRefreshGroups).then(vaPaint);
  if (act === 'rep-load') {
    return vaApi('/cmd/replay' + vaQs({ from: vaNormAt(vaVal('vaRepFrom')), to: vaNormAt(vaVal('vaRepTo')) }))
      .then(function (d) { VA.replay = d; vaPaint(); });
  }
  if (act === 'voice-save') {
    return vaApi('/settings', 'PUT', { voiceEnabled: vaChecked('vaVoice'), voiceUrgentOnly: vaChecked('vaVoiceOnly') })
      .then(function () { return vaApi('/settings'); })
      .then(function (s) {
        VA.settings = (s && s.settings) || {};
        try { localStorage.setItem('stzb.cmd.voice', vaChecked('vaVoice') ? '1' : '0'); } catch (e) {}
        vaPaint(); vaNotice('语音设置已保存（三端共用）');
      });
  }
  if (act === 'me-preview') return vaRefreshPreview().then(vaPaint);
  if (act === 'me-json') return vaExportMeJson();
  return Promise.resolve();
}

/* ---------------- 导出 ---------------- */
function vaSaveText(text, name, mime) {
  if (typeof STZB !== 'undefined' && STZB.saveFile) {
    var b64 = btoa(unescape(encodeURIComponent(text)));
    var path = STZB.saveFile(b64, name) || '';
    toast(path ? ('已保存到 ' + path) : '保存失败：写入受阻');
    return;
  }
  try {
    var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    toast('已开始下载 ' + name);
  } catch (e) { toast('导出失败：' + (e.message || e)); }
}

function vaCsv(rows, cols) {
  var esc1 = function (v) {
    var s = (v === null || v === undefined) ? '' : String(v);
    return /[",\n]/.test(s) ? ('"' + s.replace(/"/g, '""') + '"') : s;
  };
  var out = [cols.join(',')];
  (rows || []).forEach(function (r) {
    out.push(cols.map(function (k) { return esc1(typeof k === 'function' ? k(r) : r[k]); }).join(','));
  });
  return '\ufeff' + out.join('\r\n');
}

function vaExportReportsCsv() {
  var d = VA.reports;
  if (!d || !d.items || !d.items.length) { toast('先点「解析」再导出'); return Promise.resolve(); }
  var text = vaCsv(d.items, ['time', 'myPlayer', 'foePlayer', 'outcomeLabel',
    function (r) { return (r.myHeroes || []).join('/'); },
    'myLoss', 'foeLoss', 'exchangeText',
    function (r) { return r.x && r.y ? r.x + ',' + r.y : ''; }]);
  vaSaveText(text, '战报批量解析.csv', 'text/csv;charset=utf-8');
  return Promise.resolve();
}

function vaExportSeasonCsv() {
  var r = VA.seasonReport;
  if (!r) { toast('先读取报表'); return Promise.resolve(); }
  var rows = [{
    赛季: r.seasonName, 同盟: r.allianceName || '本盟',
    场次: r.battles.total, 胜: r.battles.win, 负: r.battles.lose,
    交换比: r.battles.exchange == null ? '无损' : r.battles.exchange,
    成员: r.infra.members, 指挥指令: r.infra.commands, 紧急: r.infra.urgent,
    回执完成率: r.receiptRate + '%'
  }];
  vaSaveText(vaCsv(rows, Object.keys(rows[0])), '赛季战绩.csv', 'text/csv;charset=utf-8');
  return Promise.resolve();
}

function vaExportMeJson() {
  return vaApi('/me/export?format=json').then(function (d) {
    vaSaveText(JSON.stringify(d, null, 2), '个人数据-' + new Date().toISOString().slice(0, 10) + '.json', 'application/json');
  });
}

/* 赛季战绩分享图（Canvas 绘制，与网页端同版式） */
function vaDrawShareCard(card) {
  if (!card) { toast('没有可生成的分享数据'); return; }
  var c = document.createElement('canvas');
  c.width = 1000; c.height = 720;
  var x = c.getContext('2d');
  var g = x.createLinearGradient(0, 0, 1000, 720);
  g.addColorStop(0, '#14243d'); g.addColorStop(1, '#2d4a6b');
  x.fillStyle = g; x.fillRect(0, 0, 1000, 720);
  x.strokeStyle = 'rgba(255,255,255,.08)';
  for (var i = 0; i < 6; i++) { x.beginPath(); x.arc(860 + i * 18, 90 + i * 26, 130 - i * 12, 0, Math.PI * 2); x.stroke(); }
  x.fillStyle = '#fff'; x.font = 'bold 38px "Microsoft YaHei",sans-serif';
  x.fillText(String(card.title || '赛季战绩'), 56, 92);
  x.fillStyle = 'rgba(255,255,255,.7)'; x.font = '18px "Microsoft YaHei",sans-serif';
  x.fillText(String(card.subtitle || ''), 56, 128);
  var m = card.metrics || [];
  for (var j = 0; j < m.length; j++) {
    var col = j % 4, row = Math.floor(j / 4);
    var px = 56 + col * 230, py = 180 + row * 130;
    x.fillStyle = 'rgba(255,255,255,.09)';
    x.beginPath();
    if (x.roundRect) x.roundRect(px, py, 210, 105, 12); else x.rect(px, py, 210, 105);
    x.fill();
    x.fillStyle = '#ffd479'; x.font = 'bold 32px "Microsoft YaHei",sans-serif';
    x.fillText(String(m[j].value), px + 16, py + 58);
    x.fillStyle = 'rgba(255,255,255,.72)'; x.font = '15px "Microsoft YaHei",sans-serif';
    x.fillText(String(m[j].label), px + 16, py + 86);
  }
  x.fillStyle = '#fff'; x.font = 'bold 22px "Microsoft YaHei",sans-serif';
  x.fillText('成员战绩榜', 56, 470);
  x.font = '18px "Microsoft YaHei",sans-serif'; x.fillStyle = 'rgba(255,255,255,.88)';
  (card.ranking || []).forEach(function (line, k) { x.fillText(line, 56, 508 + k * 30); });
  x.fillStyle = 'rgba(255,255,255,.5)'; x.font = '14px "Microsoft YaHei",sans-serif';
  x.fillText(String(card.footer || ''), 56, 686);

  var dataUrl = c.toDataURL('image/png');
  var name = '赛季战绩分享图.png';
  if (typeof STZB !== 'undefined' && STZB.saveFile) {
    var path = STZB.saveFile(dataUrl.split(',')[1], name) || '';
    toast(path ? ('已保存到 ' + path) : '保存失败：写入受阻');
  } else {
    try {
      var a = document.createElement('a'); a.download = name; a.href = dataUrl;
      document.body.appendChild(a); a.click(); a.remove();
    } catch (e) { toast('生成失败：' + (e.message || e)); }
  }
}

/* ---------------- 入口 ---------------- */
function renderValueAdded() {
  vaEnsureCss();
  var box = $('view');
  if (box) box.innerHTML = loadingBox('正在读取增值功能…');
  VA.err = ''; VA.msg = '';
  vaPaint();   // 先出骨架，避免某个接口未开放时整页空白
  return vaRun(function () {
    return vaLoadMeta().then(function () {
      if (VA.seasonFilter == null) VA.seasonFilter = (VA.meta && VA.meta.season && VA.meta.season.id) || 0;
    }).catch(function (e) {
      VA.err = '基础信息加载失败：' + ((e && e.message) || e);
    }).then(function () {
      return vaLoadCurrent().catch(function (e) {
        VA.err = '数据加载：' + ((e && (e.body && e.body.error)) || (e && e.message) || e);
      });
    }).then(vaPaint);
  });
}
