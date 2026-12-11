/* =========================================================================
   战场执行（安卓端）
   -------------------------------------------------------------------------
   与网页端 / Windows 客户端同一套后端：/api/battlefield/*
   能力：时间范围（精确到小时，最长 60 天）· 多盟合并 · 双方损失 ·
        战线回放 · 逐人战报/翻地/被翻表格（点表头排序）· 分享与接受
   战场判定：同一天内 50 格范围内战报数 > 阈值（默认 50）
   ========================================================================= */

S.bfx = S.bfx || {
  from: '', to: '', min: 50, aids: [], list: null,
  data: null, frames: [], idx: 0, playing: false, timer: 0, speed: 900,
  sort: { key: 'reports', dir: -1 }, shareToken: '', accepted: []
};

function bfxNowHour(offset) {
  const d = new Date(Date.now() + (offset || 0) * 3600 * 1000);
  const p = n => (n < 10 ? '0' : '') + n;
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':00';
}

function bfxInitRange() {
  const b = S.bfx;
  if (!b.from) b.from = bfxNowHour(-72);
  if (!b.to) b.to = bfxNowHour(1);
}

function renderBattlefieldExec() {
  const box = $('view'); if (!box) return;
  const b = S.bfx;
  bfxInitRange();
  box.innerHTML =
    '<div class="card">' +
      '<div class="row" style="gap:8px;flex-wrap:wrap">' +
        '<label class="hint tiny" style="width:100%">时间范围（精确到小时 · 最长 60 天）</label>' +
        '<input id="bfxFrom" type="datetime-local" step="3600" value="' + esc(b.from) + '" style="flex:1;min-width:150px" />' +
        '<input id="bfxTo" type="datetime-local" step="3600" value="' + esc(b.to) + '" style="flex:1;min-width:150px" />' +
      '</div>' +
      '<div class="row" style="gap:8px;margin-top:8px;flex-wrap:wrap">' +
        '<input id="bfxMin" type="number" min="5" max="2000" step="5" value="' + esc(b.min) + '" style="width:96px" title="50×50 范围内战报数超过该值判定为战场" />' +
        '<button class="mini" id="bfxRun" style="background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">生成战场</button>' +
        '<button class="mini" id="bfxAll">全选同盟</button>' +
      '</div>' +
      '<div id="bfxAids" class="hint tiny" style="margin-top:8px">正在读取同盟…</div>' +
      '<div class="hint tiny" style="margin-top:6px">判定：同一天内 50 格范围内战报数 &gt; 阈值（默认 50）即视为战场</div>' +
    '</div>' +
    '<div id="bfxBody"><div class="empty">选择时间范围与同盟后点「生成战场」</div></div>';

  $('bfxRun').onclick = bfxRun;
  $('bfxAll').onclick = function () {
    const all = ((S.bfx.list || {}).alliances || []).map(a => Number(a.id));
    S.bfx.aids = (S.bfx.aids.length === all.length) ? [] : all;
    bfxPaintAids();
  };
  bfxPaintAids();
  bfxLoadShares();

  if (!S.bfx.list) {
    gGet('/api/battlefield/exec/alliances').then(d => {
      S.bfx.list = d || {};
      const list = (d && d.alliances) || [];
      if (!S.bfx.aids.length) {
        const mine = list.filter(a => a.isMine)[0];
        S.bfx.aids = mine ? [Number(mine.id)] : (list[0] ? [Number(list[0].id)] : []);
      }
      bfxPaintAids();
    }).catch(e => {
      $('bfxAids').innerHTML = '<span style="color:#c0392b">同盟列表读取失败：' + esc(e.message) + '</span>';
    });
  } else {
    bfxPaintAids();
  }
}

function bfxPaintAids() {
  const box = $('bfxAids'); if (!box) return;
  const list = ((S.bfx.list || {}).alliances) || [];
  if (!list.length) { box.innerHTML = '没有可查看的同盟'; return; }
  box.innerHTML = '<div class="row" style="gap:6px;flex-wrap:wrap;margin-top:2px">' + list.map(a => {
    const on = S.bfx.aids.indexOf(Number(a.id)) >= 0;
    return '<span class="chip" data-aid="' + a.id + '" style="cursor:pointer;' +
      (on ? 'background:var(--brand);color:#14261d;font-weight:700;border-color:var(--brand)' : '') + '">' +
      esc(a.name) + ' · ' + Number(a.reports || 0).toLocaleString() + ' 报</span>';
  }).join('') + '</div>';
  Array.prototype.forEach.call(box.querySelectorAll('[data-aid]'), el => {
    el.onclick = () => {
      const aid = Number(el.getAttribute('data-aid'));
      const i = S.bfx.aids.indexOf(aid);
      if (i >= 0) S.bfx.aids.splice(i, 1); else S.bfx.aids.push(aid);
      bfxPaintAids();
    };
  });
}

function bfxRun() {
  const g = id => $(id);
  const from = (g('bfxFrom').value || '').slice(0, 13);
  const to = (g('bfxTo').value || '').slice(0, 13);
  if (from.length < 13 || to.length < 13) return toast('请选择开始与结束时间');
  if (to <= from) return toast('结束时间要晚于开始时间');
  const spanH = (new Date(to.replace(' ', 'T') + ':00') - new Date(from.replace(' ', 'T') + ':00')) / 3600000;
  if (spanH > 60 * 24) return toast('时间范围最长 60 天');
  const aids = S.bfx.aids.slice();
  if (!aids.length) return toast('请至少选择一个同盟');
  const min = Math.max(5, Math.min(2000, Number(g('bfxMin').value) || 50));

  S.bfx.from = from; S.bfx.to = to; S.bfx.min = min;
  $('bfxBody').innerHTML = '<div class="empty">正在扫描战报并识别战场…<br>时间范围越大耗时越久</div>';

  gPost('/api/battlefield/exec/overview', {
    from: from + ':00', to: to + ':59', aids: aids, minReports: min,
    shares: (S.bfx.accepted || []).slice(0, 5)
  }).then(d => {
    S.bfx.data = d || {};
    S.bfx.frames = (d && d.timeline) || [];
    S.bfx.idx = 0;
    bfxPaintBody();
  }).catch(e => {
    $('bfxBody').innerHTML = '<div class="empty" style="color:#c0392b">' + esc(e.message || '加载失败') + '</div>';
  });
}

function bfxNum(v) { const n = Number(v) || 0; return n.toLocaleString('zh-CN'); }
function bfxShort(v) {
  const n = Number(v) || 0;
  if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(1) + '万';
  return String(n);
}

function bfxPaintBody() {
  const d = S.bfx.data; if (!d) return;
  const t = d.totals || {};
  const ex = t.exchange;
  const bf = d.battlefields || [];
  const box = $('bfxBody');
  box.innerHTML =
    '<div class="card">' +
      '<div class="tiles" style="margin:0">' +
        bfxTile('战报总数', bfxNum(t.reports)) +
        bfxTile('我方损失', bfxShort(t.ourLost), '#c0392b') +
        bfxTile('敌方损失', bfxShort(t.enemyLost), '#0f7a52') +
        bfxTile('交换比', ex == null ? '无损' : Number(ex).toFixed(2)) +
        bfxTile('战场数', bfxNum(t.battlefields)) +
        bfxTile('参战人员', bfxNum(t.members)) +
      '</div>' +
      '<div class="hint tiny" style="margin-top:8px">' + esc(d.range ? (d.range.from + ' → ' + d.range.to) : '') + ' · ' + esc(d.rule || '') + '</div>' +
    '</div>' +
    '<div class="card">' +
      '<div class="row"><b>战线演变</b><span style="flex:1"></span>' +
        '<button class="mini" id="bfxPlay">▶ 播放</button></div>' +
      '<div id="bfxClock" class="hint tiny" style="margin:6px 0;font-family:ui-monospace,Consolas,monospace"></div>' +
      '<canvas id="bfxCanvas" style="width:100%;height:260px;border-radius:12px;background:rgba(240,249,245,.7)"></canvas>' +
      '<input id="bfxRange" type="range" min="0" max="' + Math.max(0, S.bfx.frames.length - 1) + '" value="0" style="width:100%;margin-top:8px" />' +
    '</div>' +
    '<div class="card">' +
      '<div class="row"><b>成员战场数据</b><span style="flex:1"></span><span class="hint tiny">点表头排序</span></div>' +
      '<div style="overflow:auto;max-height:52vh;margin-top:6px"><table id="bfxTable" style="width:100%;border-collapse:collapse;font-size:12px"></table></div>' +
    '</div>' +
    '<div class="card">' +
      '<div class="row"><b>分享 / 接受</b></div>' +
      '<div class="hint tiny">分享码让对方把这批战场快照并入自己的视图，不含原始战报。</div>' +
      '<div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">' +
        '<button class="mini" id="bfxShare">生成分享码</button>' +
        '<span id="bfxShareOut" class="hint tiny">' + (S.bfx.shareToken ? '分享码 ' + esc(S.bfx.shareToken) : '') + '</span>' +
      '</div>' +
      '<div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">' +
        '<input id="bfxCode" placeholder="BF-XXXXXX" maxlength="12" style="flex:1;min-width:120px;text-transform:uppercase" />' +
        '<button class="mini" id="bfxAccept">接受</button>' +
      '</div>' +
    '</div>';

  $('bfxPlay').onclick = bfxTogglePlay;
  $('bfxRange').oninput = function () {
    S.bfx.idx = Number(this.value) || 0;
    bfxDraw();
  };
  $('bfxShare').onclick = bfxMakeShare;
  $('bfxAccept').onclick = bfxAccept;
  bfxPaintTable();
  bfxDraw();
}

function bfxTile(k, v, color) {
  return '<div class="tile" style="min-width:96px"><div class="k">' + esc(k) + '</div>' +
    '<div class="v" style="color:' + (color || 'inherit') + '">' + esc(v) + '</div></div>';
}

var BFX_COLS = [
  ['name', '成员', 'left'], ['union', '同盟', 'left'],
  ['reports', '战报'], ['flip', '翻地'], ['beFlipped', '被翻'],
  ['win', '胜'], ['lose', '负'], ['draw', '平'],
  ['ourLost', '我损'], ['enemyLost', '敌损']
];

function bfxPaintTable() {
  const tb = $('bfxTable'); if (!tb) return;
  const rows = ((S.bfx.data || {}).players || []).slice();
  rows.sort((a, b) => {
    const k = S.bfx.sort.key, d = S.bfx.sort.dir;
    const av = a[k], bv = b[k];
    if (typeof av === 'string' || typeof bv === 'string') return d * String(av || '').localeCompare(String(bv || ''), 'zh-CN');
    return d * ((Number(av) || 0) - (Number(bv) || 0));
  });
  const head = '<tr>' + BFX_COLS.map(c => {
    const on = S.bfx.sort.key === c[0];
    return '<th data-k="' + c[0] + '" style="position:sticky;top:0;background:var(--panel,#fff);padding:8px 6px;text-align:' +
      (c[2] || 'right') + ';white-space:nowrap;font-size:11px;color:' + (on ? 'var(--brand)' : 'inherit') + ';cursor:pointer;border-bottom:1px solid rgba(0,0,0,.08)">' +
      c[1] + (on ? (S.bfx.sort.dir > 0 ? ' ▲' : ' ▼') : '') + '</th>';
  }).join('') + '</tr>';
  const body = rows.slice(0, 200).map(r =>
    '<tr>' +
      '<td style="padding:7px 6px;font-weight:600;white-space:nowrap">' + esc(r.name) + '</td>' +
      '<td style="padding:7px 6px;color:#64748b;font-size:11px;white-space:nowrap">' + esc(r.union || '—') + '</td>' +
      '<td style="padding:7px 6px;text-align:right">' + bfxNum(r.reports) + '</td>' +
      '<td style="padding:7px 6px;text-align:right;color:#0f7a52;font-weight:600">' + bfxNum(r.flip) + '</td>' +
      '<td style="padding:7px 6px;text-align:right;color:#c0392b;font-weight:600">' + bfxNum(r.beFlipped) + '</td>' +
      '<td style="padding:7px 6px;text-align:right">' + bfxNum(r.win) + '</td>' +
      '<td style="padding:7px 6px;text-align:right">' + bfxNum(r.lose) + '</td>' +
      '<td style="padding:7px 6px;text-align:right">' + bfxNum(r.draw) + '</td>' +
      '<td style="padding:7px 6px;text-align:right">' + bfxShort(r.ourLost) + '</td>' +
      '<td style="padding:7px 6px;text-align:right">' + bfxShort(r.enemyLost) + '</td>' +
    '</tr>').join('');
  tb.innerHTML = head + (body || '<tr><td colspan="10" class="empty">没有成员数据</td></tr>');
  Array.prototype.forEach.call(tb.querySelectorAll('th'), th => {
    th.onclick = () => {
      const k = th.getAttribute('data-k');
      if (S.bfx.sort.key === k) S.bfx.sort.dir = -S.bfx.sort.dir;
      else { S.bfx.sort.key = k; S.bfx.sort.dir = (k === 'name' || k === 'union') ? 1 : -1; }
      bfxPaintTable();
    };
  });
}

/* ---------------- 绘制 ---------------- */
function bfxBounds() {
  const bf = ((S.bfx.data || {}).battlefields) || [];
  if (!bf.length) return [0, 0, 100, 100];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  bf.forEach(b => {
    x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0);
    x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1);
  });
  const mx = Math.max(12, (x1 - x0) * 0.08), my = Math.max(12, (y1 - y0) * 0.08);
  return [x0 - mx, y0 - my, x1 + mx, y1 + my];
}

function bfxDraw() {
  const cv = $('bfxCanvas'); if (!cv) return;
  const frames = S.bfx.frames || [];
  const dpr = window.devicePixelRatio || 1;
  const cssW = cv.clientWidth || 320, cssH = cv.clientHeight || 260;
  cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  if (!frames.length) {
    ctx.fillStyle = '#64748b'; ctx.font = '12px system-ui'; ctx.fillText('暂无数据', 12, 22);
    return;
  }
  const idx = Math.max(0, Math.min(S.bfx.idx, frames.length - 1));
  const b = bfxBounds();
  const spanX = Math.max(1, b[2] - b[0]), spanY = Math.max(1, b[3] - b[1]);
  const scale = Math.min((cssW - 16) / spanX, (cssH - 16) / spanY);
  const ox = (cssW - spanX * scale) / 2 - b[0] * scale;
  const oy = (cssH - spanY * scale) / 2 - b[1] * scale;
  const X = x => ox + x * scale, Y = y => oy + y * scale;

  const step = spanX > 900 ? 100 : spanX > 400 ? 50 : 25;
  ctx.strokeStyle = 'rgba(12,42,32,.08)'; ctx.lineWidth = 1;
  for (let gx = Math.ceil(b[0] / step) * step; gx <= b[2]; gx += step) {
    ctx.beginPath(); ctx.moveTo(X(gx), Y(b[1])); ctx.lineTo(X(gx), Y(b[3])); ctx.stroke();
  }
  for (let gy = Math.ceil(b[1] / step) * step; gy <= b[3]; gy += step) {
    ctx.beginPath(); ctx.moveTo(X(b[0]), Y(gy)); ctx.lineTo(X(b[2]), Y(gy)); ctx.stroke();
  }
  ((S.bfx.data || {}).battlefields || []).forEach(o => {
    ctx.strokeStyle = 'rgba(22,185,120,.4)';
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(X(o.x0), Y(o.y0), Math.max(18, X(o.x1) - X(o.x0)), Math.max(18, Y(o.y1) - Y(o.y0)));
    ctx.setLineDash([]);
    ctx.fillStyle = '#0f7a52'; ctx.font = '10px system-ui';
    ctx.fillText('#' + o.pid + ' · ' + o.reports, X(o.x0) + 3, Y(o.y0) - 4);
  });
  for (let i = 1; i <= idx; i++) {
    const a = (frames[i - 1].centers || [])[0], c = (frames[i].centers || [])[0];
    if (!a || !c) continue;
    ctx.beginPath(); ctx.moveTo(X(a[1]), Y(a[2])); ctx.lineTo(X(c[1]), Y(c[2]));
    ctx.strokeStyle = 'rgba(22,185,120,.35)'; ctx.lineWidth = 2; ctx.stroke();
  }
  const cur = frames[idx];
  (cur.pts || []).forEach(p => {
    const n = p[2] || 1;
    const r = Math.min(18, 3 + Math.sqrt(n) * 2.2);
    ctx.beginPath(); ctx.arc(X(p[0]), Y(p[1]), r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(239,68,68,.18)'; ctx.fill();
    ctx.beginPath(); ctx.arc(X(p[0]), Y(p[1]), Math.max(2, r * .4), 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(239,68,68,.65)'; ctx.fill();
  });
  (cur.centers || []).forEach(c => {
    ctx.beginPath(); ctx.arc(X(c[1]), Y(c[2]), 5, 0, Math.PI * 2);
    ctx.fillStyle = '#16b978'; ctx.fill();
  });
  const clock = $('bfxClock');
  if (clock) {
    clock.textContent = cur.t.replace('T', ' ') + '　战报 ' + bfxNum(cur.n) +
      '　我损 ' + bfxShort(cur.ourLost) + '　敌损 ' + bfxShort(cur.enemyLost);
  }
}

function bfxTogglePlay() {
  const b = S.bfx;
  if (b.playing) {
    b.playing = false; clearInterval(b.timer);
    const btn = $('bfxPlay'); if (btn) btn.textContent = '▶ 播放';
    return;
  }
  if (!b.frames.length) return;
  b.playing = true;
  const btn = $('bfxPlay'); if (btn) btn.textContent = '❚❚ 暂停';
  b.timer = setInterval(() => {
    if (b.idx >= b.frames.length - 1) {
      b.playing = false; clearInterval(b.timer);
      const pb = $('bfxPlay'); if (pb) pb.textContent = '▶ 播放';
      return;
    }
    b.idx++;
    const r = $('bfxRange'); if (r) r.value = b.idx;
    bfxDraw();
  }, 700);
}

/* ---------------- 分享 ---------------- */
function bfxLoadShares() {
  if (typeof gGet !== 'function') return;
  gGet('/api/battlefield/shares').then(d => {
    S.bfx.accepted = ((d && d.accepted) || []).map(x => x.token);
  }).catch(() => {});
}

function bfxMakeShare() {
  if (!S.bfx.data) return toast('先生成战场数据');
  gPost('/api/battlefield/share', {
    from: S.bfx.from + ':00', to: S.bfx.to + ':59',
    aids: S.bfx.aids, minReports: S.bfx.min
  }).then(d => {
    S.bfx.shareToken = d.token || '';
    const out = $('bfxShareOut');
    if (out) out.textContent = '分享码 ' + S.bfx.shareToken + '（' + String(d.expiresAt || '').slice(0, 10) + ' 前有效）';
    toast('分享码已生成');
  }).catch(e => toast(e.message || '生成失败'));
}

function bfxAccept() {
  const code = ($('bfxCode').value || '').trim().toUpperCase();
  if (!code) return toast('请输入分享码');
  gPost('/api/battlefield/share/' + encodeURIComponent(code) + '/accept', {}).then(() => {
    toast('已接受，正在并入…');
    bfxLoadShares();
    setTimeout(bfxRun, 400);
  }).catch(e => toast(e.message || '接受失败'));
}
