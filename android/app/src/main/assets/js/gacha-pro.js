/* =========================================================================
   gacha-pro.js —— 安卓端「抽卡记录」（对齐网页端 web/platform.js renderGacha）
   网页端行为：
     1) 20 列大表格，点一次按钮就给「下一格」按从左到右 / 从上到下染色并写时间；
     2) localStorage 立即出格（不等网络），云端异步补写，clientKey 幂等去重；
     3) 启动时本地 + 云端按 clientKey 合并排序；
     4) 离线失败留下本地格，下次进页面自动补传；
     5) 清空记录同时清本地与云端。
   接口：GET/POST/DELETE /api/platform/gacha/records
   ========================================================================= */

var GACHA_COLS = 20;
var GACHA_KINDS = {
  miss:  { label: '没出',   cls: 'g-miss',  bg: '#ffffff', ink: '#1b2521' },
  small: { label: '小保底', cls: 'g-small', bg: '#f3d675', ink: '#5a4310' },
  big:   { label: '大保底', cls: 'g-big',   bg: '#e05a4f', ink: '#ffffff' }
};

var GC = {
  uid: 0, records: [], busy: false, err: '', syncing: false, lastSync: ''
};

/* ---------------- 本机存储 ---------------- */
function gcKey() { return 'gacha.local.' + (GC.uid || 0); }

function gcLocalRead() {
  try {
    var v = JSON.parse(localStorage.getItem(gcKey()) || '[]');
    return Array.isArray(v) ? v : [];
  } catch (e) { return []; }
}

function gcLocalWrite(rows) {
  try { localStorage.setItem(gcKey(), JSON.stringify((rows || []).slice(-2000))); } catch (e) {}
}

/* 本地优先（本地格带 clientKey），云端补缺 */
function gcMerge(cloud, local) {
  var byKey = {}, order = [];
  (local || []).forEach(function (r) {
    if (!r) return;
    var k = r.clientKey ? String(r.clientKey) : ('l' + (r.id || Math.random()));
    if (!byKey[k]) { byKey[k] = r; order.push(k); }
  });
  (cloud || []).forEach(function (r) {
    if (!r) return;
    var k = r.clientKey ? String(r.clientKey) : ('c' + r.id);
    if (!byKey[k]) {
      byKey[k] = {
        id: r.id || null, seq: Number(r.seq) || 0, kind: r.kind,
        createdAt: r.createdAt, clientKey: r.clientKey || ('c' + r.id), synced: true
      };
      order.push(k);
    } else {
      // 本地已有同 key 的格：补上服务端 id / seq，标记已同步
      byKey[k].id = r.id || byKey[k].id;
      if (r.seq) byKey[k].seq = Number(r.seq);
      byKey[k].synced = true;
    }
  });
  var rows = order.map(function (k) { return byKey[k]; });
  // 没有 seq 的按当前顺序补序号
  rows.forEach(function (r, i) { if (!r.seq) r.seq = i + 1; });
  rows.sort(function (a, b) { return (Number(a.seq) || 0) - (Number(b.seq) || 0); });
  return rows;
}

function gcStats() {
  var c = { miss: 0, small: 0, big: 0 };
  GC.records.forEach(function (r) { if (c[r.kind] != null) c[r.kind]++; });
  return c;
}

/* ---------------- 表格绘制 ---------------- */
function gcGridHtml() {
  var rows = GC.records;
  var nRows = Math.max(12, Math.ceil((rows.length + 1) / GACHA_COLS));
  var h = '<div class="gc-wrap"><table class="gc-table"><tbody>';
  for (var r = 0; r < nRows; r++) {
    h += '<tr>';
    for (var c = 0; c < GACHA_COLS; c++) {
      var idx = r * GACHA_COLS + c;
      var rec = rows[idx];
      var k = rec && GACHA_KINDS[rec.kind];
      var tip = rec ? ((GACHA_KINDS[rec.kind] || {}).label || '') + ' · ' + (rec.createdAt || '') : '第 ' + (idx + 1) + ' 格';
      var style = k ? ('background:' + k.bg + ';color:' + k.ink) : '';
      h += '<td class="gc-cell' + (k ? ' ' + k.cls : '') + '" style="' + style + '" title="' + esc(tip) + '">' +
        '<span class="gc-no">' + (idx + 1) + '</span>' +
        (rec ? '<span class="gc-time">' + esc(String(rec.createdAt || '').slice(5, 10)) + '</span>' : '') +
        '</td>';
    }
    h += '</tr>';
  }
  h += '</tbody></table></div>';
  return h;
}

function gcDraw() {
  var c = gcStats();
  var total = GC.records.length;
  var h = '<div class="card tight">' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' +
      '<button class="ex-btn" data-gk="miss" type="button">没出</button>' +
      '<button class="ex-btn" data-gk="small" type="button">小保底</button>' +
      '<button class="ex-btn" data-gk="big" type="button">大保底</button>' +
      '<button class="mini" id="gcClear" type="button">清空记录</button>' +
      (GC.syncing ? '<span class="meta tiny">同步中…</span>' : '') +
    '</div>' +
    '<div class="meta" style="margin-top:8px">共 <b>' + total + '</b> 次记录　·　没出 <b>' + c.miss + '</b>' +
      '　小保底 <b>' + c.small + '</b>　大保底 <b>' + c.big + '</b>　·　下一个：第 <b>' + (total + 1) + '</b> 格</div>' +
    '<div class="meta tiny" style="margin-top:4px">' +
      (total ? '最近一次：' + esc((GACHA_KINDS[GC.records[total - 1].kind] || {}).label || '') + ' · ' + esc(GC.records[total - 1].createdAt || '') : '还没有记录，点上方按钮开始。') +
      (GC.lastSync ? '　·　' + esc(GC.lastSync) : '') +
    '</div>' +
  '</div>';

  if (GC.err) h += '<div class="card tight" style="margin-top:8px"><div class="meta" style="color:#c53030">' + esc(GC.err) + '</div></div>';

  h += '<div class="card tight" style="margin-top:8px">' + gcGridHtml() + '</div>';
  h += '<div class="card tight" style="margin-top:8px"><div class="hint tiny">' +
    '规则：每点一次，大表格按从左到右、从上到下的顺序给下一格染色，格子里写当次记录时间。白＝没出，黄＝小保底，红＝大保底。<br>' +
    '数据同时保存在本机与云端：本机立即出格不等网络，云端异步补写（断网也照记，下次进页面自动补传）。' +
    '</div></div>';

  $('view').innerHTML = h;

  document.querySelectorAll('#view [data-gk]').forEach(function (b) {
    b.onclick = function () { gcAdd(b.dataset.gk); };
  });
  var cb = $('gcClear');
  if (cb) cb.onclick = gcClear;
}

/* ---------------- 读取 / 合并 / 补传 ---------------- */
function renderGacha() {
  GC.err = '';
  $('view').innerHTML = loadingBox('读取抽卡记录…');
  ensureAccount().then(function () {
    GC.uid = Number((ACCT.me && (ACCT.me.id || ACCT.me.userId)) || 0) || 0;
    gcLoad();
  }).catch(function () {
    GC.uid = 0;
    gcLoad();
  });
}

function gcLoad() {
  var local = gcLocalRead();
  GC.records = gcMerge([], local);   // 先拿本机格立即出表格，不等网络
  gcDraw();
  pGet('/gacha/records', null, 30).then(function (d) {
    var cloud = (d && d.records) || [];
    GC.records = gcMerge(cloud, local);
    GC.err = '';
    GC.lastSync = '云端 ' + cloud.length + ' 条已合并';
    gcLocalWrite(GC.records);
    gcDraw();
    gcFlush();          // 把还没传上去的本地格补传
  }).catch(function (e) {
    GC.err = '云端读取失败（离线只显示本机记录）：' + ((e && e.message) || e);
    GC.lastSync = '';
    gcDraw();
    gcFlush();
  });
}

/* 离线补传：本机有、服务端没有（无 id）的格，按 clientKey 幂等重发 */
function gcFlush() {
  if (GC.syncing) return;
  var pending = GC.records.filter(function (r) { return !r.id && r.clientKey; });
  if (!pending.length) return;
  GC.syncing = true;
  var i = 0;
  var next = function () {
    if (i >= pending.length) {
      GC.syncing = false;
      gcLocalWrite(GC.records);
      gcDraw();
      return;
    }
    var r = pending[i++];
    pPost('/gacha/records', { kind: r.kind, clientKey: r.clientKey, createdAt: r.createdAt }, 20)
      .then(function (d) {
        var rec = (d && d.record) || {};
        if (rec.id) r.id = rec.id;
        if (rec.seq) r.seq = Number(rec.seq);
        r.synced = true;
        next();
      })
      .catch(function () { next(); });   // 还是失败就先留着，下次再补
  };
  next();
}

/* ---------------- 写入 ---------------- */
function gcAdd(kind) {
  if (!GACHA_KINDS[kind]) return;
  if (!GC.uid) { toast('登录后即可记录抽卡结果'); return; }
  if (GC.busy) return;
  GC.busy = true;

  var clientKey = 'g' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  var at = gcStamp();
  var rec = { id: null, seq: GC.records.length + 1, kind: kind, createdAt: at, clientKey: clientKey, synced: false };
  GC.records.push(rec);          // 本机立即出格，不等网络
  gcLocalWrite(GC.records);
  gcDraw();

  pPost('/gacha/records', { kind: kind, clientKey: clientKey, createdAt: at }, 20).then(function (d) {
    var r = (d && d.record) || {};
    if (r.id) rec.id = r.id;
    if (r.seq) rec.seq = Number(r.seq);
    rec.synced = true;
    gcLocalWrite(GC.records);
    GC.busy = false;
  }).catch(function (e) {
    // 云端失败保留本地格，下次进页面 gcFlush 自动补传
    GC.err = '云端写入失败，已存本机（下次自动补传）：' + ((e && e.message) || e);
    GC.busy = false;
    gcDraw();
  });
}

function gcStamp() {
  var d = new Date();
  var p = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function gcClear() {
  dbmConfirm('确定清空全部抽卡记录吗？本机与云端都会被清空，此操作不可恢复。', function () {
    GC.records = [];
    gcLocalWrite([]);
    gcDraw();
    pDel('/gacha/records', null, 20).then(function () {
      toast('已清空抽卡记录');
      GC.err = '';
      gcDraw();
    }).catch(function (e) {
      GC.err = '云端清空失败（本机已清空）：' + ((e && e.message) || e);
      gcDraw();
    });
  });
}
