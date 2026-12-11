/* =========================================================================
   memberfile-pro.js —— 安卓端「成员档案」完整版
   对齐网页端 memberFile：翻地/武勋/铺路/攻城、赛季贡献与交换比、
   特别关注（自定义分组、只看关注、关注置顶）、君主编辑 / 本人写备注。
   写接口与网页端一致（PUT member-files / PUT-DELETE member-focus）。
   ========================================================================= */

var MF = {
  aid: 0, rows: [], focus: [], config: null, seasonStart: '',
  kw: '', onlyFocus: false, group: '', editing: null, err: '', loading: false
};

function renderMemberFilePro() {
  ensureAid().then(function (aid) {
    MF.aid = aid;
    mfLoad();
  }).catch(function (e) {
    $('view').innerHTML = errBox('还未绑定同盟：' + (e.message || e));
  });
}

/* 【2026-12-04 用户口径】成员档案必须和「同盟成员」同源：
   名单以本机快照（collectMembers，和成员页同一个函数）为骨架，
   服务端的 member-files 只用来补翻地/武勋/铺路/攻城等统计数据。
   以前整页只读 /member-files —— 那个接口只认「已注册成员」，
   没在站内注册的队友全部消失，人数比成员页少一大截。 */
function mfLocalRows() {
  var list = [];
  try { list = (typeof collectMembers === 'function') ? (collectMembers() || []) : []; } catch (e) { list = []; }
  return list.map(function (m) {
    return {
      name: m.name,
      group: m.group || m.groupName || '',
      rank: '', coord: m.coord || '',
      flipped: 0, wu: num(m.wu) || 0, roadTasks: 0, siegeCount: 0,
      weekContrib: num(m.weekContrib) || 0,
      seasonScore: 0, seasonFlipped: 0, seasonWu: 0, seasonExchange: {},
      selfNote: '', intro: '', __local: true
    };
  });
}

function mfMerge(base, srv) {
  if (!base.length) return srv || [];
  var byName = {};
  (srv || []).forEach(function (r) { if (r && r.name) byName[r.name] = r; });
  var keys = ['group', 'rank', 'coord', 'flipped', 'wu', 'roadTasks', 'siegeCount',
    'weekContrib', 'seasonScore', 'seasonFlipped', 'seasonWu', 'seasonExchange', 'selfNote', 'intro'];
  return base.map(function (b) {
    var s = byName[b.name];
    if (!s) return b;
    var o = {};
    for (var k in b) o[k] = b[k];
    keys.forEach(function (k) {
      var v = s[k];
      if (v === undefined || v === null || v === '') return;
      if (k === 'seasonExchange' && typeof v !== 'object') return;
      o[k] = v;
    });
    o.__local = false;
    return o;
  });
}

function mfLoad() {
  $('view').innerHTML = loadingBox('读取成员档案…');
  var base = mfLocalRows();
  if (base.length) { MF.rows = base; mfDraw(); }   // 先出本机名单，不等云端
  Promise.all([
    pGet('/alliances/' + MF.aid + '/member-files', null, 60),
    pGet('/alliances/' + MF.aid + '/member-focus', null, 40).catch(function () { return []; })
  ]).then(function (arr) {
    var d = arr[0] || {};
    MF.rows = mfMerge(base, d.rows || []);
    MF.config = d.config || null;
    MF.seasonStart = d.seasonStart || '';
    MF.focus = (arr[1] || []).map(function (x) {
      return { name: x.memberName || x.name, group: x.groupName || x.group || '特别关注' };
    });
    mfDraw();
  }).catch(function (e) {
    if (!base.length) { $('view').innerHTML = errBox('读取失败：' + (e.message || e)); return; }
    toast('云端统计读取失败，已显示本机名单（' + base.length + ' 人）');
  });
}

function mfFocusOf(name) {
  var f = MF.focus.filter(function (x) { return x.name === name; })[0];
  return f || null;
}

function mfGroups() {
  var seen = {};
  MF.focus.forEach(function (f) { seen[f.group] = (seen[f.group] || 0) + 1; });
  return Object.keys(seen).map(function (g) { return [g, seen[g]]; });
}

function mfDraw() {
  var rows = MF.rows.slice();
  var kw = MF.kw.trim();
  if (kw) rows = rows.filter(function (r) {
    return [r.name, r.group, r.subGroup, r.selfNote, r.intro].some(function (v) {
      return String(v || '').indexOf(kw) >= 0;
    });
  });
  if (MF.group) rows = rows.filter(function (r) { var f = mfFocusOf(r.name); return f && f.group === MF.group; });
  if (MF.onlyFocus) rows = rows.filter(function (r) { return !!mfFocusOf(r.name); });
  // 关注置顶，再按赛季贡献降序
  rows.sort(function (a, b) {
    var fa = mfFocusOf(a.name) ? 0 : 1, fb = mfFocusOf(b.name) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return (Number(b.seasonScore) || 0) - (Number(a.seasonScore) || 0);
  });

  var h = '<div class="card tight">' +
    '<div class="row" style="gap:6px"><input id="mfKw" placeholder="成员 / 分组 / 备注" value="' + esc(MF.kw) + '" style="flex:1;padding:7px;border-radius:9px">' +
      '<button class="mini" id="mfGo">搜索</button></div>' +
    '<div class="row" style="gap:10px;margin-top:6px;font-size:12px">' +
      '<label><input type="checkbox" id="mfOnly"' + (MF.onlyFocus ? ' checked' : '') + '> 只看关注</label>' +
      '<span style="flex:1"></span><span class="meta">' + (MF.seasonStart ? '赛季起点 ' + esc(MF.seasonStart) : '') + '</span></div>' +
    '<div style="margin-top:6px;overflow-x:auto;white-space:nowrap">' +
      '<span class="badge' + (MF.group === '' ? ' gold' : '') + '" data-mfg="" style="margin-right:4px">全部</span>' +
      mfGroups().map(function (g) {
        return '<span class="badge' + (MF.group === g[0] ? ' gold' : '') + '" data-mfg="' + esc(g[0]) + '" style="margin-right:4px">' + esc(g[0]) + ' ' + g[1] + '</span>';
      }).join('') + '</div>' +
    '<div class="hint tiny" style="margin-top:5px">名单 ' + MF.rows.length + ' 人（与「同盟成员」同源）· 当前显示 ' + rows.length + ' 人 · 赛季贡献 = 赛季翻地×系数 + 赛季武勋÷1万×系数；交换比只统计玩家对战。君主可改数据，本人只能写备注/介绍。</div>' +
  '</div>';

  if (!rows.length) {
    h += '<div class="empty">没有符合条件的成员</div>';
  } else {
    h += rows.map(function (r) {
      var f = mfFocusOf(r.name);
      var ex = r.seasonExchange || {};
      return '<div class="card tight" style="margin-top:6px">' +
        '<div class="row"><span data-mfstar="' + esc(r.name) + '" style="font-size:16px;padding:0 4px">' + (f ? '★' : '☆') + '</span>' +
          '<b style="font-size:13px">' + esc(r.name) + '</b>' +
          (r.rank ? '<span class="badge">' + esc(r.rank) + '</span>' : '') +
          '<span style="flex:1"></span>' +
          '<button class="mini" data-mfedit="' + esc(r.name) + '">编辑</button></div>' +
        '<div class="meta" style="margin-top:2px">' + (r.group ? esc(r.group) : '未分组') +
          (f ? ' · 关注：' + esc(f.group) : '') + (r.coord ? ' · ' + esc(r.coord) : '') + '</div>' +
        '<div class="row" style="margin-top:4px;flex-wrap:wrap;gap:8px;font-size:11.5px">' +
          '<span>翻地 <b>' + fmtN(r.flipped) + '</b></span>' +
          '<span>武勋 <b>' + fmtN(r.wu) + '</b></span>' +
          '<span>铺路 <b>' + fmtN(r.roadTasks) + '</b></span>' +
          '<span>攻城 <b>' + fmtN(r.siegeCount) + '</b></span>' +
          '<span>周贡献 <b>' + fmtN(r.weekContrib) + '</b></span></div>' +
        '<div class="row" style="margin-top:3px;flex-wrap:wrap;gap:8px;font-size:11.5px">' +
          '<span>赛季贡献 <b style="color:var(--brand)">' + (Number(r.seasonScore) || 0).toFixed(1) + '</b></span>' +
          '<span>赛季翻地 <b>' + fmtN(r.seasonFlipped) + '</b></span>' +
          '<span>赛季武勋 <b>' + fmtN(r.seasonWu) + '</b></span>' +
          '<span>胜率交换 <b>' + (ex.winExchange != null ? Number(ex.winExchange).toFixed(2) : '—') + '</b></span>' +
          '<span>兵损交换 <b>' + (ex.troopExchange != null ? Number(ex.troopExchange).toFixed(2) : '—') + '</b></span></div>' +
        (r.selfNote || r.intro ? '<div class="meta" style="margin-top:4px">' + (r.selfNote ? '备注：' + esc(r.selfNote) : '') +
          (r.intro ? '<br>介绍：' + esc(r.intro) : '') + '</div>' : '') +
      '</div>';
    }).join('');
  }

  if (MF.editing) h += mfEditHtml(MF.editing);
  $('view').innerHTML = h;

  var go = $('mfGo'); if (go) go.onclick = function () { MF.kw = $('mfKw').value; mfDraw(); };
  var kwEl = $('mfKw'); if (kwEl) kwEl.onkeydown = function (e) { if (e.key === 'Enter') go.click(); };
  var only = $('mfOnly'); if (only) only.onchange = function () { MF.onlyFocus = only.checked; mfDraw(); };
  document.querySelectorAll('[data-mfg]').forEach(function (b) {
    b.onclick = function () { MF.group = b.dataset.mfg; mfDraw(); };
  });
  document.querySelectorAll('[data-mfstar]').forEach(function (b) {
    b.onclick = function () { mfToggleFocus(b.dataset.mfstar); };
  });
  document.querySelectorAll('[data-mfedit]').forEach(function (b) {
    b.onclick = function () {
      var row = MF.rows.filter(function (x) { return x.name === b.dataset.mfedit; })[0];
      MF.editing = row; mfDraw();
    };
  });
  if (MF.editing) mfBindEdit();
}

function mfToggleFocus(name) {
  var f = mfFocusOf(name);
  if (f) {
    pDel('/alliances/' + MF.aid + '/member-focus/' + encodeURIComponent(name), null, 30).then(function () {
      MF.focus = MF.focus.filter(function (x) { return x.name !== name; });
      toast('已取消关注'); mfDraw();
    }).catch(function (e) { toast('操作失败：' + (e.message || e)); });
  } else {
    pPut('/alliances/' + MF.aid + '/member-focus', { memberName: name, groupName: MF.group || '特别关注' }, 30).then(function () {
      MF.focus.push({ name: name, group: MF.group || '特别关注' });
      toast('已加入关注'); mfDraw();
    }).catch(function (e) { toast('操作失败：' + (e.message || e)); });
  }
}

function mfEditHtml(r) {
  return '<div class="card" style="margin-top:10px;border-color:var(--brand)">' +
    '<div class="row"><b>编辑 ' + esc(r.name) + '</b><span style="flex:1"></span>' +
      '<button class="mini" id="mfCancel">取消</button></div>' +
    '<div class="frm" style="margin-top:8px">' +
      '<div class="fi"><label>翻地</label><input id="mfFlipped" type="number" value="' + (r.flipped == null ? '' : r.flipped) + '"></div>' +
      '<div class="fi"><label>武勋</label><input id="mfWu" type="number" value="' + (r.wu == null ? '' : r.wu) + '"></div>' +
      '<div class="fi"><label>铺路任务</label><input id="mfRoad" type="number" value="' + (r.roadTasks == null ? '' : r.roadTasks) + '"></div>' +
      '<div class="fi"><label>攻城</label><input id="mfSiege" type="number" value="' + (r.siegeCount == null ? '' : r.siegeCount) + '"></div>' +
    '</div>' +
    '<div style="margin-top:6px"><label class="meta">备注（本人可写）</label>' +
      '<input id="mfNote" value="' + esc(r.selfNote || '') + '" style="width:100%;padding:7px;border-radius:8px"></div>' +
    '<div style="margin-top:6px"><label class="meta">介绍</label>' +
      '<textarea id="mfIntro" style="width:100%;height:60px;padding:7px;border-radius:8px;background:var(--surface2);color:var(--text);border:1px solid var(--line)">' + esc(r.intro || '') + '</textarea></div>' +
    '<div class="meta" style="margin-top:4px">非君主账号修改翻地/武勋/铺路/攻城会被服务端拒绝（只允许改自己的备注/介绍）。</div>' +
    '<button class="mini" id="mfSave" style="margin-top:8px;width:100%;background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">保存</button>' +
  '</div>';
}

function mfBindEdit() {
  var r = MF.editing;
  $('mfCancel').onclick = function () { MF.editing = null; mfDraw(); };
  $('mfSave').onclick = function () {
    var body = {
      flipped: $('mfFlipped').value === '' ? undefined : num($('mfFlipped').value),
      wu: $('mfWu').value === '' ? undefined : num($('mfWu').value),
      roadTasks: $('mfRoad').value === '' ? undefined : num($('mfRoad').value),
      siegeCount: $('mfSiege').value === '' ? undefined : num($('mfSiege').value),
      selfNote: $('mfNote').value,
      intro: $('mfIntro').value
    };
    pPut('/alliances/' + MF.aid + '/member-files/' + encodeURIComponent(r.name), body, 40).then(function () {
      toast('已保存');
      MF.editing = null;
      mfLoad();
    }).catch(function (e) {
      toast('保存失败：' + (e.message || e));
    });
  };
}
