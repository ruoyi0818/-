/* =========================================================================
   war-daily-pro.js —— 安卓端「攻城日报」
   对齐网页端 攻城战报页里的「成员每日攻城统计」：
     按日期/坐标/分组统计每人进攻次数、战报数、拆迁、主力、涉及目标，
     首领可「每日一存」写入存档、按日期+坐标删除存档。
   接口：GET/POST/DELETE /api/platform/alliances/:id/siege-daily
   ========================================================================= */

var WD = {
  aid: 0, date: '', coord: '', group: '', rows: [], saved: [], groups: { game: [], web: [] },
  loading: false, err: '', savedMsg: ''
};

function renderWarDaily() {
  ensureAid().then(function (aid) {
    WD.aid = aid;
    if (!WD.date) WD.date = new Date().toISOString().slice(0, 10);
    wdLoad();
  }).catch(function (e) {
    $('view').innerHTML = errBox('还未绑定同盟：' + (e.message || e));
  });
}

function wdLoad() {
  $('view').innerHTML = loadingBox('统计当日攻城…');
  var params = { date: WD.date, coord: WD.coord };
  if (WD.group) params.groups = 'g:' + WD.group;
  pGet('/alliances/' + WD.aid + '/siege-daily', params, 90).then(function (d) {
    WD.rows = (d && d.rows) || [];
    WD.saved = (d && d.saved) || [];
    WD.groups = (d && d.groups) || { game: [], web: [] };
    WD.date = (d && d.date) || WD.date;
    WD.err = '';
    wdDraw();
  }).catch(function (e) {
    WD.err = (e && e.message) || '读取失败';
    WD.rows = []; WD.saved = [];
    wdDraw();
  });
}

function wdDraw() {
  var h = '<div class="card tight">' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<input id="wdDate" type="date" value="' + esc(WD.date) + '" style="padding:6px;border-radius:8px">' +
      '<input id="wdCoord" placeholder="坐标 x,y 或 x1,y1~x2,y2" value="' + esc(WD.coord) + '" style="flex:1 1 120px;padding:7px;border-radius:8px">' +
      '<button class="mini" id="wdGo">统计</button></div>' +
    '<div class="row" style="gap:8px;margin-top:6px">' +
      '<select id="wdGroup" style="flex:1;padding:7px;border-radius:8px">' +
        '<option value="">全部分组</option>' +
        (WD.groups.game || []).map(function (g) {
          return '<option value="' + esc(g) + '"' + (WD.group === g ? ' selected' : '') + '>' + esc(g) + '</option>';
        }).join('') + '</select>' +
      '<button class="mini" id="wdClear">全部坐标</button></div>' +
    '<div class="hint tiny" style="margin-top:5px">只统计玩家进攻城池的战报；打到「守城精兵」记为拆迁，其余城池守军/城防记为主力。</div>' +
  '</div>';

  if (WD.err) h += '<div class="card tight" style="margin-top:8px"><div class="meta" style="color:#c53030">' + esc(WD.err) + '</div></div>';

  var totalAtt = 0, totalDem = 0, totalMain = 0;
  WD.rows.forEach(function (r) { totalAtt += num(r.attacks); totalDem += num(r.demolish); totalMain += num(r.main); });

  h += '<div class="stats" style="margin-top:8px">' +
    statCard('参战人数', WD.rows.length, '人') +
    statCard('进攻次数', totalAtt, '') +
    statCard('主力', totalMain, '') +
    statCard('拆迁', totalDem, '') + '</div>';

  if (!WD.rows.length) {
    h += '<div class="empty">' + esc(WD.date) + (WD.coord ? ' · ' + esc(WD.coord) : '') + ' 没有攻城战报<br>换个日期或坐标试试</div>';
  } else {
    h += '<div class="card tight" style="margin-top:8px">' + WD.rows.map(function (r, i) {
      return '<div style="padding:6px 0;border-bottom:1px solid var(--line)">' +
        '<div class="row"><span class="sub2" style="min-width:18px">' + (i + 1) + '</span>' +
          '<b style="font-size:12.5px">' + esc(r.name) + '</b>' +
          (r.group ? '<span class="badge">' + esc(r.group) + '</span>' : '') +
          '<span style="flex:1"></span><b style="font-size:12.5px">' + num(r.attacks) + ' 次</b></div>' +
        '<div class="meta" style="margin-top:2px">战报 ' + num(r.reports) + ' · 主力 ' + num(r.main) + ' · 拆迁 ' + num(r.demolish) +
          ((r.cities || []).length ? ' · ' + esc(r.cities.slice(0, 3).join('、')) : '') + '</div></div>';
    }).join('') + '</div>';
  }

  h += '<div class="subt" style="margin-top:10px">存档</div>';
  h += '<div class="card tight">' +
    '<div class="row" style="gap:6px"><span class="meta" style="flex:1">' + esc(WD.date) + (WD.coord ? ' · ' + esc(WD.coord) : ' · 全部坐标') + '</span>' +
      '<button class="mini" id="wdSave">每日一存</button>' +
      '<button class="mini" id="wdDel" style="color:#c53030;border-color:#c53030">删存档</button></div>' +
    (WD.savedMsg ? '<div class="meta" style="margin-top:4px">' + esc(WD.savedMsg) + '</div>' : '') +
  '</div>';

  if (!WD.saved.length) {
    h += '<div class="hint" style="margin-top:6px">该日期还没有存档。存档后即使战报被清理，也能回看当天数据。</div>';
  } else {
    h += '<div class="card tight" style="margin-top:6px">' +
      '<div class="row" style="font-size:11.5px;color:var(--sub)"><span style="flex:1">成员</span><span>进攻</span><span style="margin-left:10px">主力</span><span style="margin-left:10px">拆迁</span></div>' +
      WD.saved.map(function (s) {
        return '<div class="row" style="padding:4px 0;border-bottom:1px solid var(--line);font-size:12px">' +
          '<span style="flex:1">' + esc(s.memberName) + (s.group ? ' <span class="meta">' + esc(s.group) + '</span>' : '') + '</span>' +
          '<b>' + num(s.attacks) + '</b><span style="margin-left:10px">' + num(s.main) + '</span><span style="margin-left:10px">' + num(s.demolish) + '</span></div>';
      }).join('') + '</div>';
  }

  $('view').innerHTML = h;
  $('wdGo').onclick = function () {
    WD.date = $('wdDate').value || WD.date;
    WD.coord = $('wdCoord').value.trim();
    WD.group = $('wdGroup').value;
    WD.savedMsg = '';
    wdLoad();
  };
  $('wdClear').onclick = function () { WD.coord = ''; WD.savedMsg = ''; wdLoad(); };
  $('wdSave').onclick = wdSave;
  $('wdDel').onclick = wdDelete;
}

function wdSave() {
  if (!WD.rows.length) { toast('当天没有数据可存'); return; }
  var payload = {
    date: WD.date, coord: WD.coord,
    rows: WD.rows.map(function (r) {
      return {
        name: r.name, group: r.group, attacks: r.attacks, reports: r.reports,
        demolish: r.demolish, main: r.main, cities: r.cities || []
      };
    })
  };
  pPost('/alliances/' + WD.aid + '/siege-daily/save', payload, 60).then(function (d) {
    toast('已存档 ' + num(d && d.saved) + ' 人');
    WD.savedMsg = '已保存 ' + num(d && d.saved) + ' 人（' + WD.date + (WD.coord ? ' · ' + WD.coord : '') + '）';
    wdLoad();
  }).catch(function (e) {
    toast('存档失败：' + (e.message || e) + '（需要首领权限）');
  });
}

function wdDelete() {
  var tip = '确认删除 ' + WD.date + (WD.coord ? ' · ' + WD.coord : ' · 全部坐标') + ' 的存档？';
  if (!confirm(tip)) return;
  pDel('/alliances/' + WD.aid + '/siege-daily', { date: WD.date, coord: WD.coord }, 40).then(function () {
    toast('已删除存档');
    WD.savedMsg = '已删除 ' + WD.date + ' 的存档';
    wdLoad();
  }).catch(function (e) {
    toast('删除失败：' + (e.message || e) + '（需要首领权限）');
  });
}
