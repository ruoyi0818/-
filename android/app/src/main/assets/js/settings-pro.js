/* =========================================================================
   settings-pro.js —— 安卓端「系统设置」里与网页端对齐的三块真功能
   对齐网页端 web/index.html「系统设置」：
     1) 数据端状态：GET /api/capture/status 读在线数据端 / 最近入库 /
        战报实时入库 / 考勤条数，本页可见时 20 秒轮询，离开即停；
     2) 我的数据：GET /api/platform/auth/my-data/export 导出个人数据 JSON；
        DELETE /api/platform/auth/my-account 自助注销（需输入登录账号名确认）；
     3) 入口顺序：↑/↓ 调整「全部功能」网格顺序，存 localStorage 并立即生效。
   ========================================================================= */

/* ---------------- 1. 数据端状态 ---------------- */
var SP_CAP = { timer: null };

var SP_CAP_KIND = {
  player: '玩家数据', teamUser: '玩家队伍', battleReport: '同盟战报',
  battleReportAI: 'NPC 战报', battleReportOther: '其他战报',
  leaderboard: '排行榜', baowu: '宝物', attendance: '攻城考勤'
};

function spCaptureRefresh() {
  var online = $('capOnline');
  if (!online) return;
  apiAsync('GET', '/api/capture/status', null, null, 25).then(function (d) {
    var box = $('capOnline');
    if (!box) return;
    var live = num(d && d.captureClients);
    box.textContent = live > 0
      ? (live + ' 个数据端已连接，' + num(d && d.onlineClients) + ' 条会话活跃')
      : '暂无数据端连接';

    var last = (d && d.last) || {};
    var cl = $('capLast');
    if (cl) {
      cl.textContent = last.lastAt
        ? ((SP_CAP_KIND[last.lastKind] || last.lastKind || '数据') + ' · ' + num(last.lastRows) + ' 条 · ' + spFmtTime(last.lastAt))
        : '本次服务启动后暂无新数据';
    }
    var cb = $('capBattle');
    if (cb) {
      var b = (d && d.battle) || {};
      cb.textContent = num(b.rows) > 0
        ? (num(b.rows).toLocaleString() + ' 条 · 最近 ' + (b.lastAt ? spFmtTime(b.lastAt) : '—'))
        : '本次服务启动后尚未抓到战报';
    }
    var ca = $('capAttend');
    if (ca) ca.textContent = num(d && d.attendance) + ' 条';
  }).catch(function () {
    var box = $('capOnline');
    if (box) box.textContent = '无法读取数据端状态（检查站点地址 / 登录态）';
  });
}

function spFmtTime(v) {
  if (!v) return '—';
  var t = (typeof v === 'number') ? v : Date.parse(v);
  if (!t || !isFinite(t)) return String(v);
  var d = new Date(t);
  var p = function (n) { return (n < 10 ? '0' : '') + n; };
  return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/* 只在本页可见时轮询，离开设置页立即停（省电，也避免无谓请求） */
function spCaptureStart() {
  spCaptureRefresh();
  spCaptureStop();
  SP_CAP.timer = setInterval(function () {
    var v = $('view');
    if (!v || !$('capOnline')) { spCaptureStop(); return; }
    spCaptureRefresh();
  }, 20000);
}

function spCaptureStop() {
  if (SP_CAP.timer) { clearInterval(SP_CAP.timer); SP_CAP.timer = null; }
}

/* ---------------- 2. 我的数据：导出 / 注销 ---------------- */
function spExportMyData() {
  toast('正在生成个人数据副本…');
  apiAsync('GET', '/api/platform/auth/my-data/export', null, null, 60).then(function (d) {
    var txt = JSON.stringify(d, null, 2);
    var name = 'my-data-' + new Date().toISOString().slice(0, 10) + '.json';
    if (typeof STZB !== 'undefined' && STZB.saveFile) {
      var b64 = btoa(unescape(encodeURIComponent(txt)));
      var path = STZB.saveFile(b64, name) || '';
      toast(path ? ('已导出到 ' + path) : '导出失败：写入受阻');
    } else {
      // 浏览器调试环境：走下载链接
      try {
        var blob = new Blob([txt], { type: 'application/json' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob); a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
        toast('已开始下载 ' + name);
      } catch (e) { toast('导出失败：' + (e.message || e)); }
    }
  }).catch(function (e) {
    var msg = (e && (e.body && e.body.error)) || (e && e.message) || '';
    toast(/401|登录/.test(String(msg)) ? '请先登录后再导出个人数据' : ('导出失败：' + msg));
  });
}

function spDeleteAccount() {
  // 先让用户输入登录账号名（服务端要求 confirm === username），再用页面内确认框
  var mask = sheetOpen('spDelMask',
    '<h3>注销账号</h3>' +
    '<p>注销后个人数据将被<b>匿名化</b>并立即退出登录，<b>不可恢复</b>。站长账号不可自助注销。</p>' +
    '<input id="spDelName" placeholder="输入你的登录账号名以确认" style="width:100%;box-sizing:border-box;padding:9px 10px;border-radius:9px;border:1px solid var(--line);margin-top:8px">' +
    '<div class="btns" style="margin-top:10px">' +
      '<button id="spDelNo" type="button">取消</button>' +
      '<button id="spDelYes" class="go" type="button">确认注销</button>' +
    '</div>');
  mask.querySelector('#spDelNo').onclick = function () { sheetClose('spDelMask'); };
  mask.querySelector('#spDelYes').onclick = function () {
    var name = (mask.querySelector('#spDelName').value || '').trim();
    if (!name) { toast('请输入登录账号名'); return; }
    sheetClose('spDelMask');
    apiAsync('DELETE', '/api/platform/auth/my-account', null, { confirm: name }, 40).then(function () {
      toast('账号已注销，即将退出');
      try { STZB.logoutSite(); } catch (e) {}
      setTimeout(function () { try { STZB.reloadApp(); } catch (e) { location.reload(); } }, 1200);
    }).catch(function (e) {
      var msg = (e && e.body && e.body.error) || (e && e.message) || '注销失败';
      toast(msg);
    });
  };
}

/* ---------------- 3. 入口顺序（全部功能网格） ---------------- */
var SP_ORDER_KEY = 'stzbTileOrder';

/* 默认分组顺序（与 renderTools 里的 tileGroups 一致，只存「分组名 → 入口顺序」） */
var SP_TILE_LABEL = {
  battle: '战报', war: '攻城', warDaily: '攻城日报', attend: '考勤', member: '成员',
  march: '行军', baowu: '宝物', sim: '战斗推演', analysis: '战报推演', compare: '英雄对比',
  codex: '武将图鉴', teams: '队伍查询', sandbox: '战场沙盘', dashboard: '数据看板',
  tasks: '同盟任务', alliance: '同盟管理', battlefield: '战场监控', dbm: '数据库管理',
  data: '本机数据', forum: '论坛', feedback: '反馈', subscribe: '会员订阅',
  capture: '数据获取', service: '服务环境', search: '搜索', settings: '设置',
  memberDistribute: '会员分发'
};

function spOrderRead() {
  try {
    var v = JSON.parse(localStorage.getItem(SP_ORDER_KEY) || '{}');
    return (v && typeof v === 'object') ? v : {};
  } catch (e) { return {}; }
}

function spOrderWrite(o) {
  try { localStorage.setItem(SP_ORDER_KEY, JSON.stringify(o || {})); } catch (e) {}
  try { renderTools(); } catch (e) {}
}

/* renderTools 构建完 tileGroups 后调用：按已保存的顺序重排每个分组内的条目 */
function applyTileOrder(groups) {
  var saved = spOrderRead();
  (groups || []).forEach(function (g) {
    var name = g[0], list = g[1];
    var ord = saved[name];
    if (!Array.isArray(ord) || !ord.length) return;
    var base = {};
    list.forEach(function (t, i) { base[t.v] = i; });
    list.sort(function (a, b) {
      var ia = ord.indexOf(a.v), ib = ord.indexOf(b.v);
      if (ia < 0 && ib < 0) return base[a.v] - base[b.v];
      if (ia < 0) return 1;
      if (ib < 0) return -1;
      return ia - ib;
    });
  });
}

/* 设置页里的编辑器：按分组列出当前顺序（读的是「默认表 + 已保存顺序」） */
function spOrderGroups() {
  var saved = spOrderRead();
  var names = Object.keys(saved);
  if (!names.length) return [];
  return names.map(function (n) {
    return {
      name: n,
      list: (saved[n] || []).map(function (v) { return { v: v, lb: SP_TILE_LABEL[v] || v }; })
    };
  });
}

/* 没有保存过时，向 renderTools 要一份「当前默认顺序」来展示 */
function spOrderDefaults() {
  var out = [];
  try {
    var holder = window.__spTileGroups;
    if (Array.isArray(holder)) {
      holder.forEach(function (g) {
        out.push({ name: g[0], list: (g[1] || []).map(function (t) { return { v: t.v, lb: t.lb || SP_TILE_LABEL[t.v] || t.v }; }) });
      });
    }
  } catch (e) {}
  return out;
}

function spOrderRender() {
  var box = $('tileOrderBox');
  if (!box) return;
  var groups = spOrderGroups();
  if (!groups.length) groups = spOrderDefaults();
  if (!groups.length) { box.innerHTML = '<div class="meta">打开一次「全部功能」页后再回来即可调整顺序</div>'; return; }

  var h = '';
  groups.forEach(function (g, gi) {
    h += '<div class="hint" style="margin:6px 0 3px;color:var(--sub)">' + esc(g.name) + '</div>';
    g.list.forEach(function (t, i) {
      h += '<div class="row" data-spg="' + gi + '" data-spi="' + i + '" style="gap:6px;align-items:center;border-bottom:1px solid var(--line);padding:4px 0">' +
        '<span class="meta" style="width:22px;text-align:right">' + (i + 1) + '</span>' +
        '<span style="flex:1">' + esc(t.lb) + '</span>' +
        '<button class="mini" data-spup="' + gi + ',' + i + '" type="button">↑</button>' +
        '<button class="mini" data-spdn="' + gi + ',' + i + '" type="button">↓</button>' +
        '</div>';
    });
  });
  box.innerHTML = h;

  box.querySelectorAll('[data-spup]').forEach(function (b) {
    b.onclick = function () { spOrderMove(b.dataset.spup, -1); };
  });
  box.querySelectorAll('[data-spdn]').forEach(function (b) {
    b.onclick = function () { spOrderMove(b.dataset.spdn, 1); };
  });

  // 把展示用的顺序记下来，保存时落盘
  window.__spOrderDraft = groups;
}

function spOrderMove(pair, dir) {
  var p = String(pair || '').split(',');
  var gi = Number(p[0]), i = Number(p[1]);
  var groups = window.__spOrderDraft || [];
  var g = groups[gi];
  if (!g) return;
  var j = i + dir;
  if (j < 0 || j >= g.list.length) return;
  var tmp = g.list[i]; g.list[i] = g.list[j]; g.list[j] = tmp;
  spOrderRender();
}

function spOrderSave() {
  var groups = window.__spOrderDraft || [];
  if (!groups.length) { toast('没有可保存的顺序'); return; }
  var o = {};
  groups.forEach(function (g) {
    o[g.name] = g.list.map(function (t) { return t.v; });
  });
  spOrderWrite(o);
  toast('入口顺序已保存，立即生效');
}

function spOrderReset() {
  try { localStorage.removeItem(SP_ORDER_KEY); } catch (e) {}
  window.__spOrderDraft = null;
  try { renderTools(); } catch (e) {}
  toast('已恢复默认顺序');
  try { spOrderRender(); } catch (e) {}
}
