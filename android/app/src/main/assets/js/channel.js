/* channel.js — 联合指挥「频道模式」前端组件（2026-11-09）
 * 网页 / 安卓 / 数据端 / 队伍查询客户端共用同一套接口与渲染层。
 * 两种挂载形态：
 *   ChannelUI.mount(hostId)                      完整工作台（普通模式页面）
 *   ChannelUI.mountPro({tabs,messages,info})    专业模式：右上数据看板 / 右中消息流 / 右下频道信息
 * 频道树做成消息区顶部横向标签 + 侧栏分组，多标签切换，WS 订阅按全局频道号。
 */
(function (global) {
  'use strict';
  var API = '/api/platform/channel';
  /* 四端共用：网页默认走同源 fetch；安卓/数据端/队伍查询客户端用 configure() 注入各自传输层 */
  var CFG = { api: null, wsUrl: null, token: null, base: '', download: null, pollMs: 9000 };
  var S = { boot: null, channels: [], groups: [], cur: null, state: null, ws: null,
    tabs: [], hosts: {}, mode: 'full', busy: false, zipData: null, bound: false,
    aid: 0, alliances: [], isSiteAdmin: false };
  var pollTimer = null, reconnectTimer = null;
  try { S.aid = Number(localStorage.getItem('stzbChannelAid')) || 0; } catch (e) {}
  function $(s, root) { return (root || document).querySelector(s); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function tok() {
    if (CFG.token != null) return CFG.token;
    try { return localStorage.getItem('platformToken') || ''; } catch (e) { return ''; }
  }
  /* configure({api,wsUrl,token,base,download,pollMs}) —— 非网页端在加载本文件后调用一次 */
  function configure(o) {
    if (!o) return;
    if (typeof o.api === 'function') CFG.api = o.api;
    if (o.wsUrl !== undefined) CFG.wsUrl = o.wsUrl;
    if (o.token !== undefined) CFG.token = String(o.token || '');
    if (o.base !== undefined) CFG.base = String(o.base || '').replace(/\/+$/, '');
    if (typeof o.download === 'function') CFG.download = o.download;
    if (o.pollMs !== undefined) CFG.pollMs = Number(o.pollMs) || 0;
  }
  function api(path, method, body) {
    /* 站长无所属同盟：把选中的同盟显式带给后端（v1-plus targetAid 同口径） */
    var suffix = S.aid ? ((path.indexOf('?') >= 0 ? '&' : '?') + 'allianceId=' + encodeURIComponent(S.aid)) : '';
    var full = API + path + suffix;
    if (CFG.api) return Promise.resolve(CFG.api(full, method || 'GET', body)).then(function (d) {
      if (d && typeof d === 'object' && d.status !== undefined && d.__status === undefined) d.__status = d.status;
      return d;
    });
    var h = { 'Content-Type': 'application/json' };
    if (tok()) h.Authorization = 'Bearer ' + tok();
    return fetch(CFG.base + full, { method: method || 'GET', headers: h,
      body: body == null ? undefined : JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (d) { d.__status = r.status; return d; }); });
  }
  function toast(msg, kind) {
    try { if (global.STZB_REALTIME && global.STZB_REALTIME.toast) return global.STZB_REALTIME.toast(msg, kind || 'info'); } catch (e) {}
    try { if (global.showMsg) return global.showMsg(msg); } catch (e) {}
    /* 数据端 / 安卓 / 队伍查询端没有站点 toast，给一个就地浮层，避免操作无反馈 */
    try {
      var box = document.getElementById('chToast');
      if (!box) { box = document.createElement('div'); box.id = 'chToast'; box.className = 'ch-toast'; document.body.appendChild(box); }
      box.textContent = msg; box.style.opacity = '1';
      clearTimeout(box.__t); box.__t = setTimeout(function () { box.style.opacity = '0'; }, 2600);
      return;
    } catch (e) {}
    console.log('[channel]', msg);
  }
  function fmtTime(s) { return String(s || '').slice(5, 16); }
  function curNo() { return S.cur && S.cur.channelNo ? S.cur.channelNo : (S.cur ? String(S.cur.id) : ''); }

  /* ---------------- 样式（参考专业模式：白绿 / 斜切角 / HUD） ---------------- */
  var CSS = [
    '.ch-wrap{display:grid;grid-template-columns:210px minmax(0,1fr) 268px;gap:12px;height:100%;min-height:520px}',
    '.ch-side,.ch-info,.ch-main{background:linear-gradient(180deg,#fff,#f7fcf9);border:1px solid rgba(79,174,124,.4);',
      'border-radius:12px;box-shadow:0 16px 36px -30px rgba(24,80,52,.6);min-width:0;display:flex;flex-direction:column;overflow:hidden}',
    '.ch-main{grid-column:2}',
    '.ch-head{display:flex;align-items:center;gap:8px;padding:9px 12px;border-bottom:1px solid rgba(79,174,124,.28);',
      'background:linear-gradient(90deg,rgba(79,174,124,.18),rgba(79,174,124,.03) 60%,transparent);font-size:12px;font-weight:700;color:#2c7f52;letter-spacing:.1em}',
    '.ch-head .ch-tag{font-family:var(--site-mono);font-size:9px;letter-spacing:.16em;border:1px solid rgba(79,174,124,.5);padding:1px 6px;border-radius:4px}',
    '.ch-head .ch-sp{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap}',
    '.ch-btn{border:1px solid rgba(79,174,124,.5);background:rgba(255,255,255,.9);color:#2c7f52;border-radius:8px;',
      'padding:5px 9px;font-size:11.5px;cursor:pointer;font-family:inherit;white-space:nowrap}',
    '.ch-btn:hover{background:#eaf7f0}.ch-btn.pri{background:#2c7f52;color:#fff;border-color:#2c7f52}',
    '.ch-btn.warn{border-color:#d99a2b;color:#a0680f}.ch-btn.danger{border-color:#d05a48;color:#b23a2a}',
    '.ch-btn:disabled{opacity:.5;cursor:not-allowed}',
    '.ch-side-body,.ch-info-body{overflow:auto;padding:10px;flex:1;min-height:0}',
    '.ch-group{margin-bottom:12px}.ch-group-t{font-size:10.5px;color:#6b8c7d;letter-spacing:.16em;padding:4px 6px}',
    '.ch-item{display:block;width:100%;text-align:left;border:1px solid transparent;background:transparent;',
      'border-radius:8px;padding:7px 9px;margin-bottom:3px;cursor:pointer;font-family:inherit;color:#16352a}',
    '.ch-item:hover{background:#eef8f2}.ch-item.on{background:#e2f4ea;border-color:rgba(79,174,124,.55)}',
    '.ch-item b{font-size:12.5px;font-weight:600;display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ch-item small{font-family:var(--site-mono);font-size:9.5px;color:#6b8c7d}',
    '.ch-item .ch-badge{float:right;font-size:9px;background:#dff1e7;color:#2c7f52;border-radius:6px;padding:1px 5px}',
    '.ch-tabs{display:flex;gap:5px;overflow-x:auto;padding:7px 9px;border-bottom:1px solid rgba(79,174,124,.2);flex:0 0 auto;scrollbar-width:thin}',
    '.ch-tab{border:1px solid rgba(79,174,124,.35);background:#fff;border-radius:16px;padding:5px 11px;',
      'font-size:11.5px;color:#2c7f52;cursor:pointer;white-space:nowrap;font-family:inherit}',
    '.ch-tab.on{background:#2c7f52;color:#fff;border-color:#2c7f52}',
    '.ch-msgs{flex:1;min-height:0;overflow:auto;padding:10px 12px;background:#fbfefc}',
    '.ch-msg{border:1px solid rgba(79,174,124,.18);background:#fff;border-radius:10px;padding:8px 11px;margin-bottom:8px;position:relative}',
    '.ch-msg.pin{border-left:4px solid #e0a11a;background:#fffaf0}',
    '.ch-msg.hl{border-left:4px solid #d33a25;background:#fff5f3}',
    '.ch-msg .m-t{font-size:10px;color:#6b8c7d;display:flex;gap:7px;flex-wrap:wrap;align-items:center}',
    '.ch-msg .m-c{font-size:12.5px;color:#16352a;line-height:1.6;white-space:pre-wrap;word-break:break-word;margin-top:3px}',
    '.ch-msg .m-tag{background:#eef7f1;border-radius:5px;padding:1px 6px;font-size:10px;color:#2c7f52}',
    '.ch-msg .m-ops{position:absolute;right:8px;bottom:6px;display:none;gap:4px}',
    '.ch-msg:hover .m-ops{display:flex}',
    '.ch-msg .m-ops button{border:0;background:#eef7f1;color:#2c7f52;border-radius:5px;font-size:10px;padding:2px 6px;cursor:pointer}',
    '.ch-input{flex:0 0 auto;border-top:1px solid rgba(79,174,124,.24);padding:8px 10px;background:#fff}',
    '.ch-input-row{display:flex;gap:6px;align-items:center}',
    '.ch-input textarea{flex:1;min-height:38px;max-height:90px;resize:vertical;border:1px solid rgba(79,174,124,.4);',
      'border-radius:8px;padding:7px 9px;font-size:12.5px;font-family:inherit;color:#16352a}',
    '.ch-input select,.ch-input input{border:1px solid rgba(79,174,124,.4);border-radius:8px;padding:6px;font-size:11.5px;font-family:inherit;background:#fff;color:#16352a}',
    '.ch-sec{margin-bottom:12px}.ch-sec h4{margin:0 0 6px;font-size:11px;color:#2c7f52;letter-spacing:.1em}',
    '.ch-kv{font-size:11.5px;color:#16352a;line-height:1.7;word-break:break-all}',
    '.ch-kv b{color:#2c7f52}',
    '.ch-pill{display:inline-block;border:1px solid rgba(79,174,124,.4);border-radius:10px;padding:2px 7px;margin:2px 3px 2px 0;font-size:10.5px;background:#f4fbf7}',
    '.ch-board{border:1px solid rgba(79,174,124,.24);border-radius:8px;padding:7px 9px;margin-bottom:6px;background:#fff;font-size:11.5px}',
    '.ch-board .st{float:right;font-size:9.5px;padding:1px 6px;border-radius:7px;background:#eef7f1;color:#2c7f52}',
    '.ch-board.done{opacity:.6}.ch-board.doing .st{background:#fff2d8;color:#a0680f}',
    '.ch-empty{text-align:center;color:#7d9b8d;font-size:11.5px;padding:20px 8px}',
    '.ch-modal{position:fixed;inset:0;z-index:9800;background:rgba(8,22,16,.55);display:flex;align-items:center;justify-content:center;padding:16px}',
    '.ch-modal .box{width:min(520px,96vw);max-height:86vh;overflow:auto;background:#fff;border-radius:14px;padding:16px 18px;',
      'box-shadow:0 24px 70px rgba(0,0,0,.3);border:1px solid rgba(79,174,124,.45)}',
    '.ch-modal h3{margin:0 0 12px;font-size:15px;color:#2c7f52}',
    '.ch-field{display:flex;flex-direction:column;gap:4px;margin-bottom:9px}',
    '.ch-field label{font-size:11px;color:#6b8c7d}',
    '.ch-field input,.ch-field select,.ch-field textarea{border:1px solid rgba(79,174,124,.42);border-radius:8px;',
      'padding:8px 10px;font-size:13px;font-family:inherit;color:#16352a;background:#fff}',
    '.ch-modal .foot{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}',
    '.ch-zip-view{max-height:56vh;overflow:auto;border:1px solid rgba(79,174,124,.25);border-radius:8px;padding:8px;background:#fbfefc}',
    '.ch-online{color:#2c7f52}.ch-offline{color:#9bb4a7}',
    'html.night .ch-side,html.night .ch-info,html.night .ch-main{background:#0c1c15;border-color:rgba(126,224,176,.24)}',
    'html.night .ch-msg,html.night .ch-board,html.night .ch-modal .box{background:#10251b;color:#cfe8da;border-color:rgba(126,224,176,.18)}',
    'html.night .ch-msgs{background:#0a1811}html.night .ch-msg .m-c,html.night .ch-kv{color:#cfe8da}',
    'html.night .ch-btn,html.night .ch-tab,html.night .ch-input textarea,html.night .ch-input select,html.night .ch-input input,',
    'html.night .ch-field input,html.night .ch-field select,html.night .ch-field textarea{background:#10251b;color:#b8dfc9;border-color:rgba(126,224,176,.3)}',
    'html.night .ch-item{color:#cfe8da}html.night .ch-item.on{background:#173528}',
    '@media(max-width:1100px){.ch-wrap{grid-template-columns:170px minmax(0,1fr) 230px}}',
    '@media(max-width:820px){.ch-wrap{grid-template-columns:minmax(0,1fr);height:auto}',
      '.ch-side{display:none}.ch-info{max-height:460px}.ch-main{min-height:520px}}',
    /* 专业模式内：三块各自独立，不套 ch-wrap */
    '.ch-pro{display:flex;flex-direction:column;height:100%;min-height:0}',
    '.ch-pro .ch-msgs{flex:1}.ch-pro .ch-info-body{flex:1}',
    /* 全站「联合指挥」入口：站点统一薄荷绿胶囊，位于右下刷新条上方不重叠 */
    '.ch-fab{position:fixed;right:16px;bottom:74px;z-index:9200;display:inline-flex;align-items:center;gap:7px;',
      'height:40px;padding:0 15px;border-radius:999px;border:1px solid rgba(22,185,120,.32);',
      'background:rgba(255,255,255,.92);color:#0f7a52;font-size:13px;font-weight:600;letter-spacing:.05em;cursor:pointer;',
      'box-shadow:0 12px 32px -14px rgba(12,42,32,.5);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);',
      'font-family:inherit;transition:transform .15s ease,background .15s ease}',
    '.ch-fab:hover{background:#f2fbf6;transform:translateY(-1px)}.ch-fab:active{transform:scale(.97)}',
    'html.night .ch-fab{background:rgba(16,26,22,.92);border-color:rgba(126,224,176,.3);color:#8ef0c0}',
    '@media(max-width:640px){.ch-fab{bottom:62px}}',
    '.ch-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:9900;max-width:86vw;',
      'padding:9px 16px;border-radius:999px;background:rgba(16,44,32,.94);color:#e8fff2;font-size:12.5px;',
      'box-shadow:0 12px 30px -14px rgba(0,0,0,.6);opacity:0;transition:opacity .25s;pointer-events:none}',
    /* 站长跨盟上下文选择器 */
    '.ch-aid{margin-bottom:9px}.ch-aid label{display:block;font-size:10px;color:#6b8c7d;letter-spacing:.12em;margin-bottom:4px}',
    '.ch-aid select{width:100%;border:1px solid rgba(79,174,124,.45);border-radius:7px;padding:5px 7px;',
      'background:#fff;color:#16352a;font-size:11.5px;font-family:inherit}',
    '.ch-tabs select.ch-tab{padding:4px 8px;max-width:150px}'
  ].join('');
  function injectCss() {
    if (document.getElementById('chCss')) return;
    var s = document.createElement('style'); s.id = 'chCss'; s.textContent = CSS;
    document.head.appendChild(s);
  }

  /* ---------------- 挂载 ---------------- */
  function mount(hostId) {
    injectCss(); bind();
    var host = typeof hostId === 'string' ? document.getElementById(hostId) : hostId;
    if (!host) return;
    S.mode = 'full';
    host.innerHTML = '<div class="ch-wrap">' +
      '<div class="ch-side" id="chSide"><div class="ch-head"><b>频道</b><span class="ch-tag">CHANNELS</span></div><div class="ch-side-body" id="chSideBody"></div></div>' +
      '<div class="ch-main" id="chMain"><div class="ch-head"><b>频道消息</b><span class="ch-tag">MESSAGE FLOW</span></div>' +
        '<div class="ch-tabs" id="chTabs"></div><div class="ch-msgs" id="chMsgs"></div><div class="ch-input" id="chInput"></div></div>' +
      '<div class="ch-info" id="chInfo"><div class="ch-head"><b>频道信息</b><span class="ch-tag">INTEL</span></div><div class="ch-info-body" id="chInfoBody"></div></div>' +
      '</div>';
    S.hosts = { side: $('#chSideBody'), tabs: $('#chTabs'), msgs: $('#chMsgs'), input: $('#chInput'), info: $('#chInfoBody') };
    boot();
  }
  function mountPro(cfg) {
    injectCss(); bind();
    cfg = cfg || {};
    S.mode = 'pro';
    /* querySelector('') 会抛错 —— 没传 side 时不能传空选择器 */
    S.hosts = { tabs: cfg.tabs ? $(cfg.tabs) : null, msgs: cfg.messages ? $(cfg.messages) : null,
      input: cfg.input ? $(cfg.input) : (cfg.messages ? $(cfg.messages) : null),
      info: cfg.info ? $(cfg.info) : null, side: cfg.side ? $(cfg.side) : null };
    boot();
  }
  function unmount() {
    stopPoll();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; }
    S.hosts = {};
  }

  /* ---------------- 数据 ---------------- */
  function boot() {
    api('/bootstrap').then(function (d) {
      if (d.error) { renderAll('<div class="ch-empty">' + esc(d.error) + '</div>'); return; }
      S.boot = d; S.channels = d.channels || []; S.groups = d.groups || [];
      S.alliances = d.alliances || []; S.isSiteAdmin = !!d.isSiteAdmin;
      if (d.hint && !d.channels.length) { renderAll('<div class="ch-empty">' + esc(d.hint) + '</div>'); return; }
      if (!S.tabs.length) {
        var first = S.channels.filter(function (c) { return c.canEnter; })[0];
        if (first) S.tabs = [first.channelNo];
      }
      if (!S.cur) {
        var no = S.tabs[0];
        S.cur = S.channels.filter(function (c) { return c.channelNo === no; })[0] || null;
      }
      renderAll();
      if (S.cur) { loadState(); openWs(); }
    }).catch(function (e) { renderAll('<div class="ch-empty">频道加载失败：' + esc(e.message) + '</div>'); });
  }
  function loadState() {
    if (!S.cur) return Promise.resolve();
    var no = curNo();
    return api('/' + encodeURIComponent(no) + '/state').then(function (d) {
      if (d.error) { toast(d.error, 'error'); return; }
      S.state = d; renderAll();
      /* 待审数量单独接口，管理才拉 */
      if (d.canManage) {
        return api('/' + encodeURIComponent(no) + '/applications').then(function (a) {
          if (!a.error && S.state) { S.state.applications = a.items || []; renderInfo(); }
        });
      }
    });
  }
  function refreshChannels() {
    return api('/bootstrap').then(function (d) {
      if (!d.error) { S.boot = d; S.channels = d.channels || []; S.groups = d.groups || []; }
      renderAll();
    });
  }
  function startPoll() {
    if (pollTimer || !CFG.pollMs) return;
    pollTimer = setInterval(function () {
      if (document.hidden || !S.hosts.msgs || !S.cur) return;
      loadState();
    }, CFG.pollMs);
  }
  function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  function wsTarget() {
    /* CFG.wsUrl === false → 明确禁用 WS，只走轮询（安卓/数据端由宿主决定） */
    if (CFG.wsUrl === false || !global.WebSocket) return '';
    var u = CFG.wsUrl || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/channel');
    if (u.indexOf('token=') < 0) u += (u.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(tok());
    return u;
  }
  function openWs() {
    if (S.ws && S.ws.readyState <= 1) return;
    var url = wsTarget();
    if (!url) { startPoll(); return; }
    try {
      S.ws = new WebSocket(url);
      S.ws.onopen = function () { stopPoll(); subscribeWs(); };
      S.ws.onmessage = function (ev) {
        var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (!String(m.type || '').startsWith('channel.')) return;
        if (m.type === 'channel.subscribed' || m.type === 'channel.pong') return;
        if (m.channelNo && S.cur && m.channelNo === S.cur.channelNo) loadState();
        else if (m.type === 'channel.state' || m.type === 'channel.member_change') refreshChannels();
      };
      S.ws.onerror = function () { startPoll(); };
      S.ws.onclose = function () {
        S.ws = null; startPoll();
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(function () {
          reconnectTimer = null;
          if (S.hosts.msgs && S.cur) openWs();
        }, 4000);
      };
      startPoll();   /* 握手期间先兜底，open 后自动停 */
    } catch (e) { startPoll(); }
  }
  function subscribeWs() {
    if (!S.ws || S.ws.readyState !== 1) return;
    var ids = S.tabs.slice();
    if (S.cur && S.cur.channelNo) ids.push(S.cur.channelNo);
    S.ws.send(JSON.stringify({ type: 'channel.subscribe', channelIds: [...new Set(ids)] }));
  }
  function switchTo(no) {
    var c = S.channels.filter(function (x) { return x.channelNo === no; })[0];
    if (!c) { toast('频道不存在'); return; }
    S.cur = c;
    if (S.tabs.indexOf(no) < 0) S.tabs.push(no);
    if (S.tabs.length > 6) S.tabs.shift();
    subscribeWs(); renderAll(); loadState();
  }

  /* ---------------- 渲染 ---------------- */
  function renderAll(errHtml) {
    if (!S.hosts.tabs) return;
    renderSide(); renderTabs(); renderMsgs(errHtml); renderInput(); renderInfo();
  }
  /* 站长没有主归属同盟：给一个显式的「同盟上下文」下拉，切换后重新拉首屏 */
  function aidPickerHtml(inTab) {
    if (!S.isSiteAdmin || !S.alliances.length) return '';
    var cur = Number(S.aid || (S.boot && S.boot.allianceId) || 0);
    var opts = S.alliances.map(function (a) {
      return '<option value="' + esc(a.id) + '"' + (Number(a.id) === cur ? ' selected' : '') + '>' +
        esc(a.name || ('#' + a.id)) + '</option>';
    }).join('');
    return inTab ? '<select class="ch-tab" id="chAid" title="选择同盟上下文">' + opts + '</select>'
      : '<div class="ch-aid"><label>同盟上下文 · 站长跨盟</label><select id="chAid">' + opts + '</select></div>';
  }
  function renderSide() {
    var h = S.hosts.side; if (!h) return;
    var html = aidPickerHtml(false) + '<div class="ch-sp" style="margin-bottom:8px">' +
      '<button class="ch-btn pri" data-ch-act="join">＋ 加入频道</button>' +
      '<button class="ch-btn" data-ch-act="create">新建</button>' +
      '<button class="ch-btn" data-ch-act="import">导入备份</button></div>';
    (S.groups || []).forEach(function (g) {
      if (!g.channels.length) return;
      html += '<div class="ch-group"><div class="ch-group-t">' + esc(g.group) + ' · ' + g.channels.length + '</div>';
      g.channels.forEach(function (c) {
        html += '<button class="ch-item' + (S.cur && S.cur.channelNo === c.channelNo ? ' on' : '') +
          '" data-ch-act="switch" data-no="' + esc(c.channelNo) + '">' +
          (c.type === 'pri' ? '<span class="ch-badge">私有</span>' : '') +
          '<b>' + esc(c.name) + '</b><small>' + esc(c.channelNo) + (c.hasPassword ? ' · 🔒' : '') + '</small></button>';
      });
      html += '</div>';
    });
    h.innerHTML = html || '<div class="ch-empty">还没有频道</div>';
  }
  function renderTabs() {
    var h = S.hosts.tabs; if (!h) return;
    var html = '';
    S.tabs.forEach(function (no) {
      var c = S.channels.filter(function (x) { return x.channelNo === no; })[0];
      html += '<button class="ch-tab' + (S.cur && S.cur.channelNo === no ? ' on' : '') +
        '" data-ch-act="switch" data-no="' + esc(no) + '">' + esc(c ? c.name : no) + '</button>';
    });
    if (S.mode === 'pro') {
      html += aidPickerHtml(true) +
        '<button class="ch-tab" data-ch-act="join">＋ 加入</button>' +
        '<button class="ch-tab" data-ch-act="create">＋ 新建</button>' +
        '<button class="ch-tab" data-ch-act="import">导入备份</button>' +
        (S.cur ? '<button class="ch-tab" data-ch-act="export">导出 ZIP</button>' : '');
    }
    h.innerHTML = html || '<div class="ch-empty" style="padding:4px">未打开频道</div>';
  }
  function renderMsgs(errHtml) {
    var h = S.hosts.msgs; if (!h) return;
    if (errHtml) { h.innerHTML = errHtml; return; }
    if (!S.state) { h.innerHTML = '<div class="ch-empty">加载中…</div>'; return; }
    var msgs = S.state.messages || [], can = S.state.canManage;
    var html = '';
    msgs.forEach(function (m) {
      var typeName = (S.boot && S.boot.msgTypes && S.boot.msgTypes[m.msgType]) || m.msgType;
      html += '<div class="ch-msg' + (m.pinned ? ' pin' : '') + (m.highlight ? ' hl' : '') + '">' +
        '<div class="m-t"><b>' + esc(m.senderName || '系统') + '</b><span>' + esc(fmtTime(m.createdAt)) + '</span>' +
        '<span class="m-tag">' + esc(typeName) + '</span>' +
        (m.pinned ? '<span class="m-tag">置顶</span>' : '') +
        (m.tag ? '<span class="m-tag">' + esc(m.tag) + '</span>' : '') + '</div>' +
        '<div class="m-c">' + esc(m.content) + pointHtml(m.extra) + '</div>' +
        (can ? '<div class="m-ops">' +
          '<button data-ch-act="pin" data-id="' + m.id + '" data-v="' + (m.pinned ? 0 : 1) + '">' + (m.pinned ? '取消置顶' : '置顶') + '</button>' +
          '<button data-ch-act="hl" data-id="' + m.id + '" data-v="' + (m.highlight ? 0 : 1) + '">' + (m.highlight ? '取消标红' : '标红') + '</button>' +
          '<button data-ch-act="tag" data-id="' + m.id + '">标注</button>' +
          '<button data-ch-act="revoke" data-id="' + m.id + '">撤回</button></div>' : '') +
        '</div>';
    });
    h.innerHTML = html || '<div class="ch-empty">暂无消息，发一条开始指挥</div>';
    h.scrollTop = h.scrollHeight;
  }
  function pointHtml(ex) {
    if (!ex) return '';
    var bits = [];
    if (ex.coord) bits.push('坐标 ' + esc(ex.coord));
    if (ex.x != null && ex.y != null) bits.push('(' + esc(ex.x) + ',' + esc(ex.y) + ')');
    if (ex.meetAt || ex.dueAt) bits.push('时间 ' + esc(ex.meetAt || ex.dueAt));
    if (ex.action) bits.push(esc(ex.action));
    if (ex.mentionAll) bits.push('@全体');
    return bits.length ? '<div class="m-t" style="margin-top:4px">' + bits.join(' · ') + '</div>' : '';
  }
  function renderInput() {
    var h = S.hosts.input; if (!h || h === S.hosts.msgs) return;
    if (!S.state) { h.innerHTML = ''; return; }
    var canSend = S.state.role !== 'observer' && S.state.channel.status !== 'archived';
    var opts = [['text', '文本'], ['command', '指挥指令'], ['point', '点位卡片'], ['report', '战报上报']];
    h.innerHTML = canSend ? '<div class="ch-input-row">' +
      '<select id="chMsgType">' + opts.map(function (o) { return '<option value="' + o[0] + '">' + o[1] + '</option>'; }).join('') + '</select>' +
      '<textarea id="chText" placeholder="输入消息 / 指令（Ctrl+Enter 发送）"></textarea>' +
      '<button class="ch-btn pri" data-ch-act="send">发送</button></div>' +
      '<div class="ch-input-row" style="margin-top:6px">' +
      '<label style="font-size:11px;color:#6b8c7d"><input type="checkbox" id="chMention"> @全体</label>' +
      '<label style="font-size:11px;color:#6b8c7d"><input type="checkbox" id="chHighlight"> 标红</label>' +
      '<span style="flex:1"></span><span style="font-size:10px;color:#9bb4a7">' + esc(S.state.channel.typeLabel) + ' · 保留 ' + esc(S.state.channel.retainDays || 60) + ' 天</span></div>'
      : '<div class="ch-empty">只读频道（归档 / 观察员 / 已静音）</div>';
    var ta = $('#chText', h);
    if (ta) ta.onkeydown = function (e) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) sendMsg(); };
  }
  function renderInfo() {
    var h = S.hosts.info; if (!h) return;
    if (!S.state) { h.innerHTML = '<div class="ch-empty">加载中…</div>'; return; }
    var st = S.state, c = st.channel, can = st.canManage;
    var html = '<div class="ch-sec"><h4>频道信息</h4><div class="ch-kv">' +
      '<div><b>频道号</b> ' + esc(c.channelNo) + (c.hasPassword ? ' 🔒 需密码' : '') + '</div>' +
      '<div><b>类型</b> ' + esc(c.typeLabel) + ' · ' + esc(c.group) + '</div>' +
      '<div><b>状态</b> ' + esc(c.status === 'archived' ? '已归档（只读）' : '启用') + '</div>' +
      (c.expireTime ? '<div><b>到期</b> ' + esc(c.expireTime) + '</div>' : '') +
      '<div><b>可见范围</b> ' + esc(c.visibilityLabel) + '</div>' +
      '<div><b>我的角色</b> ' + esc((S.boot && S.boot.roles && S.boot.roles[st.role]) || st.role) + '</div></div></div>';
    // 公告（管理可编辑置顶）
    html += '<div class="ch-sec"><h4>频道公告' + (can ? ' <button class="ch-btn" data-ch-act="announce">编辑</button>' : '') + '</h4>' +
      '<div class="ch-kv">' + (st.announcement ? esc(st.announcement) : '<span style="color:#9bb4a7">暂无公告</span>') + '</div></div>';
    // 看板：集结倒计时 / 点位清单
    var board = st.board || [];
    html += '<div class="ch-sec"><h4>频道看板' + (can ? ' <button class="ch-btn" data-ch-act="board">＋ 添加</button>' : '') + '</h4>';
    if (!board.length) html += '<div class="ch-empty" style="padding:8px">暂无集结 / 点位</div>';
    board.forEach(function (b) {
      html += '<div class="ch-board ' + esc(b.status) + '"><span class="st">' +
        ({ todo: '待执行', doing: '进行中', done: '已完成' })[b.status] + '</span>' +
        '<b>' + esc(b.title) + '</b><div style="font-size:10.5px;color:#6b8c7d">' + esc(b.content || '') +
        (b.extra && b.extra.rallyAt ? ' · ' + esc(b.extra.rallyAt) : '') + '</div>' +
        (can ? '<button class="ch-btn" style="margin-top:5px" data-ch-act="board-status" data-id="' + b.id + '" data-st="' +
          (b.status === 'done' ? 'todo' : b.status === 'todo' ? 'doing' : 'done') + '">切换状态</button>' : '') + '</div>';
    });
    html += '</div>';
    // 在场人员（游戏名 + ID）
    html += '<div class="ch-sec"><h4>在场人员 · ' + (st.online || []).length + '</h4>';
    var onIds = (st.online || []).map(function (x) { return x.userId; });
    (st.members || []).forEach(function (m) {
      var on = onIds.indexOf(m.userId) >= 0;
      html += '<span class="ch-pill ' + (on ? 'ch-online' : 'ch-offline') + '" title="' + esc(m.roleLabel) + '">' +
        (on ? '● ' : '○ ') + esc(m.gameName || m.userName || m.userId) +
        (m.gameId ? ' #' + esc(m.gameId) : '') + '</span>';
    });
    if (!(st.members || []).length) html += '<div class="ch-empty" style="padding:6px">暂无成员记录</div>';
    html += '</div>';
    // 管理操作
    if (can) {
      html += '<div class="ch-sec"><h4>管理操作</h4><div style="display:flex;gap:5px;flex-wrap:wrap">' +
        '<button class="ch-btn" data-ch-act="apps">待审 (' + ((S.state.applications || []).length || '') + ')</button>' +
        '<button class="ch-btn" data-ch-act="share">分享频道</button>' +
        '<button class="ch-btn" data-ch-act="settings">频道设置</button>' +
        '<button class="ch-btn" data-ch-act="mute-all">全员静音</button>' +
        '<button class="ch-btn" data-ch-act="screenshot">拉取内政截图</button>' +
        '<button class="ch-btn" data-ch-act="export">导出 ZIP</button></div></div>';
    } else {
      html += '<div class="ch-sec"><button class="ch-btn" data-ch-act="export">导出聊天备份</button> ' +
        '<button class="ch-btn" data-ch-act="mute-self">静音切换</button></div>';
    }
    h.innerHTML = html;
  }

  /* ---------------- 操作 ---------------- */
  function sendMsg() {
    var ta = $('#chText', S.hosts.input || document); if (!ta || !S.cur) return;
    var text = String(ta.value || '').trim(); if (!text) return;
    var sel = $('#chMsgType', S.hosts.input || document);
    var body = { msgType: sel ? sel.value : 'text', content: text,
      mentionAll: !!(($('#chMention') || {}).checked), highlight: !!(($('#chHighlight') || {}).checked) };
    api('/' + encodeURIComponent(curNo()) + '/messages', 'POST', body).then(function (d) {
      if (d.error) return toast(d.error, 'error');
      ta.value = ''; loadState();
    });
  }
  function modal(title, body, foot) {
    var old = $('#chModal'); if (old) old.remove();
    var d = document.createElement('div'); d.className = 'ch-modal'; d.id = 'chModal';
    d.innerHTML = '<div class="box"><h3>' + esc(title) + '</h3>' + body + '<div class="foot">' + (foot ||
      '<button class="ch-btn" data-ch-act="close">关闭</button>') + '</div></div>';
    document.body.appendChild(d);
    d.addEventListener('click', function (e) { if (e.target === d) d.remove(); });
    return d;
  }
  function closeModal() { var d = $('#chModal'); if (d) d.remove(); }
  function field(label, id, type, ph) {
    return '<div class="ch-field"><label>' + esc(label) + '</label><input id="' + id + '" type="' + (type || 'text') +
      '" placeholder="' + esc(ph || '') + '"></div>';
  }
  function joinDialog() {
    modal('加入频道', field('频道号（系统生成，带类型属性）', 'chJoinNo', 'text', 'CH-TMP-XXXXXX') +
      field('频道密码（无密码可留空）', 'chJoinPwd', 'password', ''),
      '<button class="ch-btn" data-ch-act="close">取消</button><button class="ch-btn pri" data-ch-act="join-ok">申请加入</button>');
  }
  function createDialog() {
    var opts = Object.keys((S.boot && S.boot.types) || { main: 1, war: 1, tmp: 1, pri: 1 }).map(function (k) {
      var t = S.boot && S.boot.types && S.boot.types[k];
      return '<option value="' + k + '">' + esc(t ? t.label : k) + '</option>';
    }).join('');
    modal('新建频道', field('频道名称', 'chCName', 'text', '例如：荆州战区 / 关卡8攻坚') +
      '<div class="ch-field"><label>频道类型</label><select id="chCType">' + opts + '</select></div>' +
      field('进入密码（可留空）', 'chCPwd', 'password', '') +
      field('临时频道有效天数', 'chCDays', 'number', '7') +
      '<div class="ch-field"><label>可见范围</label><select id="chCVis">' +
      '<option value="members">仅频道成员</option><option value="owner">盟主可见</option>' +
      '<option value="admin">站长可见</option><option value="private">完全私密</option></select></div>',
      '<button class="ch-btn" data-ch-act="close">取消</button><button class="ch-btn pri" data-ch-act="create-ok">创建</button>');
  }
  function exportZip() {
    if (!S.cur) return;
    var sub = '/' + encodeURIComponent(curNo()) + '/export';
    function fire(ticket) {
      var q = [];
      if (tok()) q.push('token=' + encodeURIComponent(tok()));
      if (S.aid) q.push('allianceId=' + encodeURIComponent(S.aid));
      if (ticket) q.push('ticket=' + encodeURIComponent(ticket));
      var qs = q.join('&');
      var url = CFG.download ? CFG.download(sub, qs)
        : (CFG.base + API + sub + (qs ? '?' + qs : ''));
      /* 宿主自己接管下载时返回 true/false */
      if (url === true) { toast('备份包已开始下载（浏览器内可直接解压浏览）'); return; }
      if (!url) return;
      var a = document.createElement('a'); a.href = url; a.download = 'channel-' + curNo() + '.zip';
      document.body.appendChild(a); a.click(); a.remove();
      toast('备份包已开始下载（链接 5 分钟内有效，浏览器内可直接解压浏览）');
    }
    /* 先取一次性票据，避免长期有效的下载链接 */
    api('/' + encodeURIComponent(curNo()) + '/export-ticket', 'POST').then(function (d) {
      if (!d || !d.ticket) { toast((d && d.error) || '无法生成导出链接', 'error'); return; }
      fire(d.ticket);
    });
  }
  function importZip() {
    var inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.zip';
    inp.onchange = function () {
      var f = inp.files && inp.files[0]; if (!f) return;
      f.arrayBuffer().then(function (buf) {
        var dv = new DataView(buf), u8 = new Uint8Array(buf), files = {};
        for (var i = 0; i < u8.length - 30; i++) {
          if (u8[i] !== 0x50 || u8[i + 1] !== 0x4B || u8[i + 2] !== 3 || u8[i + 3] !== 4) continue;
          var method = dv.getUint16(i + 8, true), csize = dv.getUint32(i + 18, true);
          var nlen = dv.getUint16(i + 26, true), xlen = dv.getUint16(i + 28, true);
          var name = new TextDecoder().decode(u8.slice(i + 30, i + 30 + nlen));
          var off = i + 30 + nlen + xlen;
          if (method === 0) files[name] = new TextDecoder().decode(u8.slice(off, off + csize));
          i = off + csize - 1;
        }
        var data = files['messages.json'] ? JSON.parse(files['messages.json']) : null;
        if (!data) { toast('不是有效的频道备份包', 'error'); return; }
        var html = '<div class="ch-zip-view">';
        (data.messages || []).forEach(function (m) {
          html += '<div class="ch-msg' + (m.pinned ? ' pin' : '') + (m.highlight ? ' hl' : '') + '">' +
            '<div class="m-t"><b>' + esc(m.sender_name) + '</b><span>' + esc(m.created_at) + '</span>' +
            '<span class="m-tag">' + esc(m.msg_type) + '</span></div><div class="m-c">' + esc(m.content) + '</div></div>';
        });
        html += '</div>';
        modal('本地备份 · ' + (data.channel && data.channel.name || '频道'),
          '<div class="ch-kv" style="margin-bottom:8px">导出时间 ' + esc(data.exportedAt) + ' · ' +
          (data.messages || []).length + ' 条消息 · 仅在浏览器内读取，不上传</div>' + html);
      }).catch(function (e) { toast('解析失败：' + e.message, 'error'); });
    };
    inp.click();
  }
  function settingsDialog() {
    if (!S.state) return;
    var c = S.state.channel;
    modal('频道设置 · ' + c.name,
      field('频道名称', 'chSName', 'text', c.name).replace('type="text"', 'type="text" value="' + esc(c.name) + '"') +
      field('新密码（留空则不改；填「清除」可取消密码）', 'chSPwd', 'password', '') +
      field('公告（指挥长置顶）', 'chSAnn', 'text', '').replace('type="text"', 'type="text" value="' + esc(S.state.announcement || '') + '"') +
      '<div class="ch-field"><label>可见范围</label><select id="chSVis">' +
      ['members', 'owner', 'admin', 'private'].map(function (v) {
        return '<option value="' + v + '"' + (c.visibility === v ? ' selected' : '') + '>' +
          ({ members: '仅频道成员', owner: '盟主可见', admin: '站长可见', private: '完全私密' })[v] + '</option>';
      }).join('') + '</select></div>' +
      '<div class="ch-field"><label>WS 推送（故障隔离）</label><select id="chSWs">' +
      '<option value="1"' + (c.wsEnabled !== false ? ' selected' : '') + '>开启</option>' +
      '<option value="0"' + (c.wsEnabled === false ? ' selected' : '') + '>关闭</option></select></div>',
      '<button class="ch-btn warn" data-ch-act="regen">重置频道号</button>' +
      '<button class="ch-btn warn" data-ch-act="archive">归档只读</button>' +
      '<button class="ch-btn danger" data-ch-act="del">删除频道</button>' +
      '<button class="ch-btn pri" data-ch-act="settings-ok">保存</button>');
  }
  function appsDialog() {
    var no = curNo();
    api('/' + encodeURIComponent(no) + '/applications').then(function (d) {
      var items = d.items || [];
      var body = items.length ? items.map(function (x) {
        return '<div class="ch-board"><b>' + esc(x.userName || x.userId) + '</b> ' +
          (x.gameName ? esc(x.gameName) + ' #' + esc(x.gameId) : '') +
          '<div style="font-size:10px;color:#6b8c7d">' + (x.sourceAid ? '跨盟来源 #' + x.sourceAid : '本盟') + '</div>' +
          '<div style="margin-top:6px"><button class="ch-btn pri" data-ch-act="approve" data-uid="' + x.userId + '">通过</button> ' +
          '<button class="ch-btn danger" data-ch-act="reject" data-uid="' + x.userId + '">驳回</button></div></div>';
      }).join('') : '<div class="ch-empty">暂无待审申请</div>';
      modal('待审申请 · ' + items.length, body);
    });
  }
  function boardDialog() {
    modal('添加看板条目', field('标题', 'chBTitle', 'text', '关卡8 集结') +
      field('说明 / 坐标', 'chBContent', 'text', '21:00 前到位') +
      '<div class="ch-field"><label>类型</label><select id="chBKind">' +
      '<option value="rally">集结倒计时</option><option value="point">目标点位</option>' +
      '<option value="announcement">公告</option></select></div>' +
      field('约定时间（可选）', 'chBAt', 'text', '2026-11-09 21:00:00'),
      '<button class="ch-btn" data-ch-act="close">取消</button><button class="ch-btn pri" data-ch-act="board-ok">添加</button>');
  }
  function screenshotDialog() {
    if (!S.state) return;
    var members = S.state.members || [];
    modal('拉取成员内政截图（单次一人）',
      '<div class="ch-field"><label>选择成员</label><select id="chShotUid">' +
      members.map(function (m) { return '<option value="' + m.userId + '">' + esc(m.gameName || m.userName) + ' #' + esc(m.gameId || '') + '</option>'; }).join('') +
      '</select></div><div id="chShotBox" class="ch-empty">选择成员后点击拉取（仅在主动拉取时读取，不预取）</div>',
      '<button class="ch-btn" data-ch-act="close">关闭</button><button class="ch-btn pri" data-ch-act="shot-ok">拉取该成员</button>');
  }

  /* ---------------- 事件委托 ---------------- */
  function bind() {
    if (S.bound) return; S.bound = true;
    /* 站长切换同盟上下文：清空当前频道状态后重新拉首屏 */
    document.addEventListener('change', function (e) {
      if (!e.target || e.target.id !== 'chAid') return;
      S.aid = Number(e.target.value) || 0;
      try { localStorage.setItem('stzbChannelAid', String(S.aid)); } catch (err) {}
      S.cur = null; S.state = null; S.tabs = [];
      boot();
    });
    document.addEventListener('click', function (e) {
      var t = e.target.closest('[data-ch-act]'); if (!t) return;
      var act = t.dataset.chAct, no = curNo(), id = t.dataset.id;
      /* api() 内部已拼 API 前缀，这里只能是相对子路径 */
      var p = '/' + encodeURIComponent(no);
      function done(d, okMsg) {
        if (d && d.error) return toast(d.error, 'error');
        if (okMsg) toast(okMsg); closeModal(); refreshChannels(); loadState();
      }
      switch (act) {
        case 'switch': switchTo(t.dataset.no); break;
        case 'join': joinDialog(); break;
        case 'join-ok': {
          var jn = ($('#chJoinNo') || {}).value, jp = ($('#chJoinPwd') || {}).value;
          api('/join', 'POST', { channelNo: jn, password: jp })
            .then(function (d) {
              if (d && d.needConfirm) {
                S.joinPending = { no: jn, pwd: jp };
                modal('跨盟加入确认',
                  '<div class="ch-field" style="line-height:1.8">' + esc(d.notice || '') + '</div>',
                  '<button class="ch-btn" data-ch-act="close">取消</button>' +
                  '<button class="ch-btn pri" data-ch-act="join-confirm">我已了解，继续加入</button>');
                return;
              }
              done(d, d.pending ? '申请已提交，等待管理审核' : '已加入频道');
            });
          break;
        }
        case 'join-confirm':
          if (S.joinPending) api('/join', 'POST', { channelNo: S.joinPending.no,
            password: S.joinPending.pwd, confirm: true })
            .then(function (d) { S.joinPending = null; done(d, d.pending ? '申请已提交，等待管理审核' : '已加入频道'); });
          break;
        case 'create': createDialog(); break;
        case 'create-ok':
          api('/create', 'POST', { name: ($('#chCName') || {}).value, type: ($('#chCType') || {}).value,
            password: ($('#chCPwd') || {}).value, expireDays: Number(($('#chCDays') || {}).value) || 7,
            visibility: ($('#chCVis') || {}).value })
            .then(function (d) { done(d, '频道已创建：' + (d.channelNo || '')); if (d.channelNo) { refreshChannels().then(function () { switchTo(d.channelNo); }); } });
          break;
        case 'send': sendMsg(); break;
        case 'export': exportZip(); break;
        case 'import': importZip(); break;
        case 'close': closeModal(); break;
        case 'share': api(p + '/share', 'POST', {}).then(function (d) { done(d, '已作为公告分享到同盟'); }); break;
        case 'mute-all': api(p + '/mute', 'POST', { all: true }).then(function (d) { done(d, '已强制全员静音'); }); break;
        case 'mute-self': {
          var me = (S.boot && S.boot.me) || {};
          var mine = ((S.state && S.state.members) || []).filter(function (m) { return Number(m.userId) === Number(me.id); })[0] || {};
          api(p + '/mute', 'POST', { muted: !mine.muted })
            .then(function (d) { done(d, mine.muted ? '已取消静音' : '已静音'); });
          break;
        }
        case 'pin': api(p + '/messages/' + id, 'POST', { pinned: Number(t.dataset.v) === 1 }).then(done); break;
        case 'hl': api(p + '/messages/' + id, 'POST', { highlight: Number(t.dataset.v) === 1 }).then(done); break;
        /* 不用原生 prompt/confirm：安卓 WebView 默认屏蔽，会静默失效 */
        case 'tag':
          modal('特别标注', field('标注文字', 'chTagVal', 'text', '例如：已确认 / 勿动'),
            '<button class="ch-btn" data-ch-act="close">取消</button>' +
            '<button class="ch-btn pri" data-ch-act="tag-ok" data-id="' + id + '">保存</button>');
          break;
        case 'tag-ok': api(p + '/messages/' + id, 'POST', { tag: ($('#chTagVal') || {}).value || '' }).then(done); break;
        case 'revoke': api(p + '/messages/' + id, 'POST', { revoke: true }).then(done); break;
        case 'announce': settingsDialog(); break;
        case 'settings': settingsDialog(); break;
        case 'settings-ok': {
          var pwd = ($('#chSPwd') || {}).value;
          var body = { name: ($('#chSName') || {}).value, announcement: ($('#chSAnn') || {}).value,
            visibility: ($('#chSVis') || {}).value, wsEnabled: ($('#chSWs') || {}).value === '1' };
          if (pwd) body.password = pwd === '清除' ? '' : pwd;
          api(p, 'PUT', body).then(function (d) { done(d, '设置已保存'); });
          break;
        }
        case 'regen': api(p + '/regenerate', 'POST', {}).then(function (d) { done(d, '频道号已重置：' + (d.channelNo || '')); }); break;
        case 'archive': api(p, 'PUT', { status: 'archived' }).then(function (d) { done(d, '频道已归档（只读）'); }); break;
        case 'del':
          modal('确认删除频道', '<div class="ch-empty">删除后消息与看板将一并清除，且不可恢复。</div>',
            '<button class="ch-btn" data-ch-act="close">取消</button><button class="ch-btn danger" data-ch-act="del-ok">确认删除</button>');
          break;
        case 'del-ok': api(p, 'DELETE').then(function (d) { done(d, '频道已删除'); }); break;
        case 'apps': appsDialog(); break;
        case 'approve': api(p + '/approve', 'POST', { userId: Number(t.dataset.uid) }).then(function (d) { done(d, '已通过'); }); break;
        case 'reject': api(p + '/approve', 'POST', { userId: Number(t.dataset.uid), reject: true }).then(function (d) { done(d, '已驳回'); }); break;
        case 'board': boardDialog(); break;
        case 'board-ok':
          api(p + '/board', 'PUT', { kind: ($('#chBKind') || {}).value, title: ($('#chBTitle') || {}).value,
            content: ($('#chBContent') || {}).value, extra: { rallyAt: ($('#chBAt') || {}).value } })
            .then(function (d) { done(d, '看板已更新'); });
          break;
        case 'board-status': api(p + '/board', 'PUT', { id: Number(id), status: t.dataset.st }).then(done); break;
        case 'screenshot': screenshotDialog(); break;
        case 'shot-ok':
          api(p + '/screenshot?userId=' + encodeURIComponent(($('#chShotUid') || {}).value)).then(function (d) {
            var box = $('#chShotBox'); if (!box) return;
            box.innerHTML = d.url ? '<img src="' + esc(d.url) + '" style="max-width:100%;border:1px solid #dbe8e1;border-radius:8px">' +
              '<div class="ch-kv" style="margin-top:6px">' + esc(d.name) + ' #' + esc(d.gameId) + '</div>'
              : '<div class="ch-empty">' + esc(d.hint || '无截图') + '</div>';
          });
          break;
      }
    });
  }

  global.ChannelUI = { mount: mount, mountPro: mountPro, unmount: unmount, refresh: loadState,
    configure: configure, api: api, token: tok,
    open: function () { if (global.showView) global.showView('tool'); if (typeof global.switchPage === 'function') global.switchPage('command'); },
    state: S };
})(window);
