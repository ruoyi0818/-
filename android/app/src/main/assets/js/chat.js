/* chat.js — 全站聊天大厅前端组件（2026-11-26）
 * ==================================================================
 * 网页 / Windows 客户端 / 安卓客户端共用同一套渲染与传输层：
 *   ChatUI.configure({api, token, wsUrl, pollMs, base, notify})
 *   ChatUI.mount(hostId)  /  ChatUI.unmount()
 *
 * 能力边界（与后端 server/chat.js 对齐）：
 *   · 登录即可发言，纯文字
 *   · 10 条/分钟（后端令牌桶，前端只做剩余条数提示）
 *   · @玩家名 → 被 @ 的人收到实时推送；本端被 @ 时弹桌面通知 / 系统通知
 *   · 站长与本人（2 分钟内）可撤回
 */
(function (global) {
  'use strict';
  var API = '/api/platform/chat';
  var CFG = { api: null, token: null, wsUrl: null, base: '', pollMs: 5000, notify: null };
  var S = {
    boot: null, me: null, msgs: [], ids: {}, lastId: 0, firstId: 0, hasMore: false,
    online: 0, ws: null, mounted: false, host: null, sending: false, left: 10,
    members: [], atOpen: false, atItems: [], atIndex: 0, atStart: -1,
    unread: 0, notifyPerm: 'default', bound: false, loadingMore: false
  };
  var pollTimer = null, reconnectTimer = null, presenceTimer = null;

  function $(s, root) { return (root || document).querySelector(s); }
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function tok() {
    if (CFG.token != null) return CFG.token;
    try { return localStorage.getItem('platformToken') || ''; } catch (e) { return ''; }
  }
  function configure(o) {
    if (!o) return;
    if (typeof o.api === 'function') CFG.api = o.api;
    if (o.token !== undefined) CFG.token = String(o.token || '');
    if (o.wsUrl !== undefined) CFG.wsUrl = o.wsUrl;
    if (o.base !== undefined) CFG.base = String(o.base || '').replace(/\/+$/, '');
    if (o.pollMs !== undefined) CFG.pollMs = Number(o.pollMs) || 0;
    if (typeof o.notify === 'function') CFG.notify = o.notify;
  }
  function api(path, method, body) {
    var full = API + path;
    if (CFG.api) return Promise.resolve(CFG.api(full, method || 'GET', body)).then(function (d) { return d || {}; });
    var h = { 'Content-Type': 'application/json' };
    if (tok()) h.Authorization = 'Bearer ' + tok();
    return fetch(CFG.base + full, {
      method: method || 'GET', headers: h,
      body: body == null ? undefined : JSON.stringify(body)
    }).then(function (r) {
      return r.json().then(function (d) { d = d || {}; d.__status = r.status; return d; })
        .catch(function () { return { __status: r.status }; });
    });
  }
  function toast(msg, kind) {
    try { if (global.STZB_REALTIME && global.STZB_REALTIME.toast) return global.STZB_REALTIME.toast(msg, kind || 'info'); } catch (e) {}
    try { if (global.showMsg) return global.showMsg(msg); } catch (e) {}
    try { if (global.toast) return global.toast(msg); } catch (e) {}
    try {
      var box = document.getElementById('dcToast');
      if (!box) { box = document.createElement('div'); box.id = 'dcToast'; box.className = 'dc-toast'; document.body.appendChild(box); }
      box.textContent = msg; box.style.opacity = '1';
      clearTimeout(box.__t); box.__t = setTimeout(function () { box.style.opacity = '0'; }, 2600);
    } catch (e) {}
  }

  /* ---------------- 样式 ---------------- */
  var CSS = [
    '.dc-wrap{display:flex;flex-direction:column;height:100%;width:100%;max-width:100%;min-width:0;min-height:420px;background:#fbfefc;border:1px solid rgba(79,174,124,.35);',
      'border-radius:14px;overflow:hidden;box-shadow:0 18px 40px -32px rgba(24,80,52,.55)}',
    '.dc-head{display:flex;align-items:center;gap:9px;padding:10px 14px;flex:0 0 auto;flex-wrap:wrap;row-gap:6px;min-width:0;',
      'background:linear-gradient(90deg,rgba(79,174,124,.16),rgba(79,174,124,.02) 62%,transparent);border-bottom:1px solid rgba(79,174,124,.26)}',
    '.dc-head b{font-size:13px;color:#2c7f52;letter-spacing:.08em}',
    '.dc-head .dc-tag{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:9px;letter-spacing:.16em;border:1px solid rgba(79,174,124,.5);',
      'padding:1px 6px;border-radius:4px;color:#2c7f52}',
    '.dc-head .dc-live{font-size:11.5px;color:#5f8a75;display:inline-flex;align-items:center;gap:5px}',
    '.dc-head .dc-live i{width:7px;height:7px;border-radius:50%;background:#25b473;display:inline-block;box-shadow:0 0 0 3px rgba(37,180,115,.16)}',
    '.dc-head .dc-sp{margin-left:auto;display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
    '.dc-unread{font-size:10.5px;color:#a0680f;background:#fdf1d8;border:1px solid rgba(224,161,26,.45);',
      'border-radius:10px;padding:1px 7px;white-space:nowrap}',
    '.dc-btn{border:1px solid rgba(79,174,124,.5);background:#fff;color:#2c7f52;border-radius:8px;padding:5px 10px;',
      'font-size:11.5px;cursor:pointer;font-family:inherit;white-space:nowrap}',
    '.dc-btn:hover{background:#eaf7f0}.dc-btn.pri{background:#2c7f52;color:#fff;border-color:#2c7f52}',
    '.dc-btn.on{background:#2c7f52;color:#fff;border-color:#2c7f52}',
    '.dc-btn:disabled{opacity:.5;cursor:not-allowed}',
    '.dc-msgs{flex:1;min-height:0;overflow:auto;padding:14px 14px 6px;background:#fbfefc;scroll-behavior:smooth}',
    '.dc-more{text-align:center;padding:2px 0 10px}',
    '.dc-row{display:flex;gap:9px;margin-bottom:12px;align-items:flex-start;min-width:0}',
    '.dc-row.mine{flex-direction:row-reverse}',
    '.dc-av{width:30px;height:30px;border-radius:9px;flex:0 0 30px;display:flex;align-items:center;justify-content:center;',
      'font-size:12px;font-weight:700;color:#fff;background:linear-gradient(135deg,#3f9e6f,#66c79b);letter-spacing:0}',
    '.dc-row.mine .dc-av{background:linear-gradient(135deg,#2c7f52,#4aa87a)}',
    '.dc-body{max-width:min(76%,620px);min-width:0;overflow-wrap:anywhere}',
    '.dc-meta{font-size:10.5px;color:#6b8c7d;margin-bottom:3px;display:flex;gap:7px;align-items:center;flex-wrap:wrap}',
    '.dc-row.mine .dc-meta{justify-content:flex-end}',
    '.dc-meta b{color:#2c7f52;font-weight:600;font-size:11.5px}',
    '.dc-bubble{display:inline-block;background:#fff;border:1px solid rgba(79,174,124,.24);border-radius:10px;',
      'padding:7px 11px;font-size:13px;line-height:1.65;color:#16352a;white-space:pre-wrap;word-break:break-word;max-width:100%}',
    '.dc-row.mine .dc-bubble{background:#e7f6ee;border-color:rgba(79,174,124,.5)}',
    '.dc-row.atme .dc-bubble{border-color:#e0a11a;background:#fffaf0;box-shadow:0 0 0 2px rgba(224,161,26,.14)}',
    '.dc-at{color:#1d7d54;background:#e8f7ef;border-radius:5px;padding:0 3px;font-weight:600}',
    '.dc-at.me{color:#a0680f;background:#fdf1d8}',
    '.dc-atall{color:#b23a2a;background:#fdecea}',
    '.dc-rev{font-size:11.5px;color:#9bb4a7;font-style:italic}',
    '.dc-row .dc-del{opacity:0;transition:opacity .15s;border:0;background:transparent;color:#b23a2a;font-size:10.5px;cursor:pointer;padding:0 2px}',
    '.dc-row:hover .dc-del{opacity:1}',
    '.dc-input{flex:0 0 auto;border-top:1px solid rgba(79,174,124,.24);padding:9px 12px 10px;background:#fff;min-width:0}',
    '.dc-input-row{display:flex;gap:8px;align-items:flex-end;min-width:0}',
    '.dc-input textarea{flex:1 1 auto;min-width:0;min-height:40px;max-height:120px;resize:vertical;border:1px solid rgba(79,174,124,.42);',
      'border-radius:10px;padding:9px 11px;font-size:13px;font-family:inherit;color:#16352a;line-height:1.6;outline:none}',
    '.dc-input textarea:focus{border-color:#4fae7c;box-shadow:0 0 0 3px rgba(79,174,124,.14)}',
    '.dc-foot{display:flex;gap:10px;align-items:center;margin-top:6px;font-size:10.5px;color:#89a899}',
    '.dc-foot .dc-left.hot{color:#c2721e}',
    '.dc-atbox{position:absolute;left:12px;right:12px;bottom:100%;margin-bottom:6px;background:#fff;border:1px solid rgba(79,174,124,.42);',
      'border-radius:10px;box-shadow:0 16px 36px -20px rgba(12,42,32,.5);max-height:220px;overflow:auto;z-index:5}',
    '.dc-atitem{display:flex;gap:8px;align-items:center;padding:7px 11px;font-size:12.5px;color:#16352a;cursor:pointer}',
    '.dc-atitem:hover,.dc-atitem.on{background:#eef8f2}',
    '.dc-atitem .dc-dot{width:7px;height:7px;border-radius:50%;background:#cfdcd5;flex:0 0 7px}',
    '.dc-atitem .dc-dot.on{background:#25b473}',
    '.dc-empty{text-align:center;color:#7d9b8d;font-size:12px;padding:36px 10px}',
    '.dc-toast{position:fixed;left:50%;bottom:30px;transform:translateX(-50%);z-index:9900;max-width:86vw;padding:9px 16px;',
      'border-radius:999px;background:rgba(16,44,32,.94);color:#e8fff2;font-size:12.5px;box-shadow:0 12px 30px -14px rgba(0,0,0,.6);',
      'opacity:0;transition:opacity .25s;pointer-events:none}',
    'html.night .dc-wrap{background:#0b1a13;border-color:rgba(126,224,176,.22)}',
    'html.night .dc-head{background:linear-gradient(90deg,rgba(126,224,176,.12),transparent 62%)}',
    'html.night .dc-head b,html.night .dc-meta b,html.night .dc-btn{color:#8ef0c0}',
    'html.night .dc-head .dc-tag{color:#8ef0c0;border-color:rgba(126,224,176,.42)}',
    'html.night .dc-msgs{background:#0a1811}',
    'html.night .dc-bubble{background:#10251b;border-color:rgba(126,224,176,.18);color:#cfe8da}',
    'html.night .dc-row.mine .dc-bubble{background:#153325;border-color:rgba(126,224,176,.4)}',
    'html.night .dc-row.atme .dc-bubble{background:#2a2413;border-color:rgba(224,161,26,.6)}',
    'html.night .dc-btn{background:#10251b;border-color:rgba(126,224,176,.3)}',
    'html.night .dc-btn.pri,html.night .dc-btn.on{background:#2c7f52;color:#eafff4}',
    'html.night .dc-input{background:#0b1a13;border-color:rgba(126,224,176,.2)}',
    'html.night .dc-input textarea{background:#10251b;color:#d6f0e2;border-color:rgba(126,224,176,.3)}',
    'html.night .dc-atbox{background:#10251b;border-color:rgba(126,224,176,.3)}',
    'html.night .dc-atitem{color:#cfe8da}html.night .dc-atitem:hover,html.night .dc-atitem.on{background:#173528}',
    'html.night .dc-at{background:#173528;color:#8ef0c0}',
    /* 窄屏（手机 / 小窗）：标题栏换行、气泡收窄，避免横向裁剪 */
    '@media(max-width:640px){',
      '.dc-head{padding:8px 10px;gap:6px}.dc-head b{font-size:12.5px}.dc-head .dc-tag{display:none}',
      '.dc-head .dc-live{font-size:10.5px}.dc-head .dc-btn{padding:4px 8px;font-size:11px}',
      '.dc-msgs{padding:10px 10px 4px}.dc-body{max-width:82%}',
      '.dc-bubble{font-size:12.5px;padding:6px 10px}.dc-av{width:26px;height:26px;flex-basis:26px;font-size:11px}',
      '.dc-input{padding:8px 10px 9px}.dc-foot{flex-wrap:wrap;row-gap:3px}',
    '}'
  ].join('');
  function injectCss() {
    if (document.getElementById('dcCss')) return;
    var s = document.createElement('style'); s.id = 'dcCss'; s.textContent = CSS;
    document.head.appendChild(s);
  }

  /* ---------------- 时间 / 渲染工具 ---------------- */
  function fmtTime(sec) {
    var d = new Date((Number(sec) || 0) * 1000);
    if (!Number.isFinite(d.getTime())) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    var now = new Date();
    var hm = p(d.getHours()) + ':' + p(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return hm;
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + hm;
  }
  function myNames() {
    var me = S.me || {};
    var out = [];
    if (me.name) out.push(String(me.name));
    if (me.gameName) out.push(String(me.gameName));
    return out;
  }
  function renderContent(text) {
    var mine = myNames();
    return esc(text).replace(/@([^\s@<]{1,20})/g, function (all, name) {
      if (name === '全体' || name === '所有人') return '<span class="dc-at dc-atall">@' + name + '</span>';
      var hit = mine.indexOf(name) >= 0;
      return '<span class="dc-at' + (hit ? ' me' : '') + '">@' + name + '</span>';
    });
  }
  function initial(name) {
    var s = String(name || '?').trim();
    return s ? s.slice(0, 1) : '?';
  }
  function mentionedMe(m) {
    if (!m) return false;
    if (m.mine) return false;
    if (m.mentionAll) return true;
    var mine = (S.me && S.me.id) || 0;
    return !!(mine && Array.isArray(m.mentions) && m.mentions.map(Number).indexOf(Number(mine)) >= 0);
  }

  /* ---------------- 挂载 ---------------- */
  function mount(hostId) {
    injectCss(); bind();
    var host = typeof hostId === 'string' ? document.getElementById(hostId) : hostId;
    if (!host) return;
    S.host = host; S.mounted = true;
    host.innerHTML =
      '<div class="dc-wrap">' +
        '<div class="dc-head"><b>聊天大厅</b><span class="dc-tag">PUBLIC CHAT</span>' +
          '<span class="dc-live" id="dcLive"><i></i><span id="dcOnline">—</span> 人在线</span>' +
          '<span class="dc-unread" id="dcUnread" style="display:none"></span>' +
          '<span class="dc-sp">' +
            '<button class="dc-btn" id="dcNoticeBtn" title="被 @ 时弹桌面通知">桌面提醒</button>' +
            '<button class="dc-btn" id="dcTopBtn" title="回到最新">最新</button>' +
          '</span></div>' +
        '<div class="dc-msgs" id="dcMsgs"><div class="dc-empty">正在连接聊天大厅…</div></div>' +
        '<div class="dc-input"><div class="dc-input-row" style="position:relative">' +
          '<textarea id="dcText" placeholder="说点什么…（Enter 发送，Shift+Enter 换行）" maxlength="500"></textarea>' +
          '<button class="dc-btn pri" id="dcSend">发送</button></div>' +
          '<div class="dc-foot"><span id="dcHint">仅支持文字 · 输入 @ 提醒玩家</span><span style="flex:1"></span>' +
          '<span class="dc-left" id="dcLeft"></span></div></div>' +
      '</div>';
    var ta = $('#dcText');
    if (ta) {
      ta.addEventListener('keydown', onKeyDown);
      ta.addEventListener('input', onInput);
    }
    $('#dcSend').onclick = function () { send(); };
    $('#dcTopBtn').onclick = function () { scrollBottom(true); };
    $('#dcNoticeBtn').onclick = askNotify;
    syncNoticeBtn();
    boot();
  }
  function unmount() {
    S.mounted = false;
    stopPoll();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; }
    S.host = null;
  }

  /* ---------------- 数据 ---------------- */
  function boot() {
    setMsgs('<div class="dc-empty">正在连接聊天大厅…</div>');
    if (!tok()) {
      setMsgs('<div class="dc-empty">聊天大厅需要登录后使用' +
        '<div style="margin-top:10px"><button class="dc-btn pri" id="dcLoginBtn">去登录</button></div></div>');
      var gta = $('#dcText'); if (gta) { gta.disabled = true; gta.placeholder = '登录后可发言'; }
      var gsb = $('#dcSend'); if (gsb) gsb.disabled = true;
      var lb = $('#dcLoginBtn');
      if (lb) lb.onclick = function () {
        try { if (global.__openAuth) return global.__openAuth('login'); } catch (e) {}
        try { if (global.showView) global.showView('home'); } catch (e) {}
        try { if (global.switchPage) global.switchPage('profile'); } catch (e) {}
      };
      return;
    }
    api('/bootstrap').then(function (d) {
      if (d && d.error) {
        var em = (d.__status === 404 || /not found/i.test(String(d.error)))
          ? '聊天服务尚未启用（后端需重启一次），稍后刷新即可'
          : d.error;
        setMsgs('<div class="dc-empty">' + esc(em) + '</div>');
        return;
      }
      S.boot = d || {};
      S.me = S.boot.me || null;
      S.online = Number(S.boot.online) || 0;
      S.left = Number(S.boot.limitPerMin) || 10;
      renderOnline();
      var un = Number(S.boot.unread) || 0;
      if (un > 0) showUnreadPill(un);
      loadHistory().then(function () { openWs(); startPoll(); loadMembers(); markRead(); });
    }).catch(function (e) {
      var msg = (e && e.body && (e.body.error || e.body.message)) || (e && e.message) || e;
      setMsgs('<div class="dc-empty">聊天大厅加载失败：' + esc(msg) + '</div>');
    });
  }
  function setMsgs(html) {
    var box = $('#dcMsgs');
    if (box) box.innerHTML = html;
  }
  function renderOnline() {
    var el = $('#dcOnline');
    if (el) el.textContent = String(S.online || 0);
  }
  function loadHistory() {
    return api('/history?limit=60').then(function (d) {
      if (!d || d.error) { setMsgs('<div class="dc-empty">' + esc((d && d.error) || '读取失败') + '</div>'); return; }
      S.msgs = []; S.ids = {}; S.notified = {}; S.lastId = 0; S.firstId = 0;
      (d.messages || []).forEach(function (m) { pushMessage(m, true); });
      S.hasMore = !!d.hasMore;
      S.online = Number(d.online) || S.online;
      renderOnline(); renderAll(); scrollBottom(true);
    });
  }
  function loadMore() {
    if (S.loadingMore || !S.firstId) return Promise.resolve();
    S.loadingMore = true;
    return api('/history?before=' + S.firstId + '&limit=50').then(function (d) {
      if (d && !d.error) {
        (d.messages || []).forEach(function (m) { pushMessage(m, true); });
        S.hasMore = !!d.hasMore;
      }
      renderAll();
      S.loadingMore = false;
    }).catch(function () { S.loadingMore = false; });
  }

  function pushMessage(m, noRender) {
    if (!m || !m.id) return false;
    if (S.ids[m.id]) return false;
    S.ids[m.id] = true;
    S.msgs.push(m);
    if (m.id > S.lastId) S.lastId = m.id;
    if (!S.firstId || m.id < S.firstId) S.firstId = m.id;
    if (!noRender) { renderAll(); }
    return true;
  }
  function poll() {
    if (!S.mounted) return;
    api('/poll?after=' + (S.lastId || 0) + '&limit=100').then(function (d) {
      if (!d || d.error) return;
      var nearBottom = isNearBottom();
      var added = 0, mentioned = [];
      (d.messages || []).forEach(function (m) {
        if (pushMessage(m, true)) {
          added++;
          if (mentionedMe(m)) mentioned.push(m);
        }
      });
      S.online = Number(d.online) || S.online;
      renderOnline();
      if (added) { renderAll(); if (nearBottom) scrollBottom(); }
      if (mentioned.length) {
        mentioned.forEach(notifyMention);
        if (!document.hidden) { markRead(); hideUnreadPill(); }
      }
    }).catch(function () { /* 忽略单次失败 */ });
  }
  function startPoll() {
    if (pollTimer || !CFG.pollMs) return;
    pollTimer = setInterval(poll, CFG.pollMs);
  }
  function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

  function wsTarget() {
    if (CFG.wsUrl === false || !global.WebSocket) return '';
    var u = CFG.wsUrl || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/channel');
    if (u.indexOf('token=') < 0) u += (u.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(tok());
    return u;
  }
  function openWs() {
    if (S.ws && S.ws.readyState <= 1) return;
    var url = wsTarget();
    if (!url) return;              // 宿主明确禁用 WS → 只走轮询
    try {
      S.ws = new WebSocket(url);
      S.ws.onopen = function () {
        stopPoll();
        try { S.ws.send(JSON.stringify({ type: 'chat.subscribe' })); } catch (e) {}
      };
      S.ws.onmessage = function (ev) {
        var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (!m || !m.type) return;
        if (m.type === 'chat.subscribed') { if (m.online != null) { S.online = Number(m.online) || 0; renderOnline(); } return; }
        if (m.type === 'chat.pong') return;
        if (m.type === 'chat.presence') { S.online = Number(m.online) || 0; renderOnline(); return; }
        if (m.type === 'chat.msg' || m.type === 'chat.mention' || m.type === 'chat.all') {
          var mm = m.message;
          if (!mm) return;
          var near = isNearBottom();
          if (pushMessage(mm, true)) { renderAll(); if (near) scrollBottom(); }
          if (mentionedMe(mm) && m.type !== 'chat.msg') {
            notifyMention(mm);
            if (!document.hidden) { markRead(); hideUnreadPill(); }
          }
          return;
        }
        if (m.type === 'chat.revoke') { markRevoked(Number(m.id) || 0); return; }
      };
      S.ws.onerror = function () { startPoll(); };
      S.ws.onclose = function () {
        S.ws = null; startPoll();
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(function () {
          reconnectTimer = null;
          if (S.mounted) openWs();
        }, 5000);
      };
    } catch (e) { startPoll(); }
  }
  function loadMembers() {
    api('/members?limit=50').then(function (d) {
      if (d && !d.error) S.members = d.items || [];
    }).catch(function () {});
  }
  /** 打开聊天页即把未读 @ 记为已读（标题上的小标记保留，点一下才消失） */
  function markRead() {
    api('/read', 'POST', { upTo: S.lastId || 0 }).catch(function () {});
    S.unread = 0;
  }
  function showUnreadPill(n) {
    var ub = $('#dcUnread');
    if (!ub) return;
    ub.style.display = '';
    ub.textContent = '未读 @ ' + n;
    ub.title = '你被 @ 了 ' + n + ' 次 · 点此跳到最近一次';
    ub.style.cursor = 'pointer';
    ub.onclick = function () {
      var box = $('#dcMsgs');
      var rows = box ? box.querySelectorAll('.dc-row.atme') : [];
      if (rows.length) rows[rows.length - 1].scrollIntoView({ block: 'center' });
      hideUnreadPill();
    };
  }
  function hideUnreadPill() {
    var ub = $('#dcUnread');
    if (ub) { ub.style.display = 'none'; ub.onclick = null; }
  }

  /* ---------------- 渲染 ---------------- */
  function renderAll() {
    if (!S.mounted) return;
    var box = $('#dcMsgs');
    if (!box) return;
    if (!S.msgs.length) {
      box.innerHTML = '<div class="dc-empty">还没有人说话，来打个招呼吧。</div>';
      return;
    }
    var html = '';
    if (S.hasMore) html += '<div class="dc-more"><button class="dc-btn" id="dcMoreBtn">加载更早的消息</button></div>';
    html += S.msgs.map(rowHtml).join('');
    box.innerHTML = html;
    var more = $('#dcMoreBtn');
    if (more) more.onclick = loadMore;
    box.querySelectorAll('[data-dc-revoke]').forEach(function (b) {
      b.onclick = function () { revoke(Number(b.getAttribute('data-dc-revoke')) || 0); };
    });
  }
  function rowHtml(m) {
    var atme = mentionedMe(m);
    var cls = 'dc-row' + (m.mine ? ' mine' : '') + (atme ? ' atme' : '');
    var name = m.gameName || m.name || ('用户' + m.uid);
    var body = m.revoked
      ? '<div class="dc-rev">该消息已被撤回</div>'
      : '<div class="dc-bubble">' + renderContent(m.content) + '</div>';
    var canRevoke = !m.revoked && (m.mine || (S.me && S.me.isAdmin));
    return '<div class="' + cls + '" data-id="' + m.id + '">' +
      '<div class="dc-av">' + esc(initial(name)) + '</div>' +
      '<div class="dc-body"><div class="dc-meta">' +
        '<b>' + esc(name) + '</b><span>' + esc(fmtTime(m.createdSec)) + '</span>' +
        (atme ? '<span class="dc-at me">@了你</span>' : '') +
        (canRevoke ? '<button class="dc-del" data-dc-revoke="' + m.id + '">撤回</button>' : '') +
      '</div>' + body + '</div></div>';
  }
  function isNearBottom() {
    var box = $('#dcMsgs');
    if (!box) return true;
    return box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  }
  function scrollBottom(force) {
    var box = $('#dcMsgs');
    if (!box) return;
    if (force || isNearBottom()) box.scrollTop = box.scrollHeight;
  }

  /* ---------------- 发送 ---------------- */
  function onKeyDown(e) {
    if (S.atOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      S.atIndex = Math.max(0, Math.min(S.atItems.length - 1, S.atIndex + (e.key === 'ArrowDown' ? 1 : -1)));
      renderAtBox();
      return;
    }
    if (S.atOpen && (e.key === 'Enter' || e.key === 'Tab')) {
      if (S.atItems[S.atIndex]) { e.preventDefault(); pickAt(S.atItems[S.atIndex].name); return; }
    }
    if (S.atOpen && e.key === 'Escape') { closeAt(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      send();
    }
  }
  function onInput() {
    var ta = $('#dcText');
    if (!ta) return;
    var val = ta.value;
    var caret = ta.selectionStart || val.length;
    var before = val.slice(0, caret);
    var m = /@([^\s@]{0,20})$/.exec(before);
    if (!m) { closeAt(); return; }
    var kw = m[1] || '';
    S.atStart = caret - kw.length - 1;
    openAt(kw);
  }
  function openAt(kw) {
    var pool = (S.members || []).map(function (x) { return { name: x.name, online: x.online }; });
    if (!pool.length) { closeAt(); return; }
    var q = String(kw || '').toLowerCase();
    S.atItems = pool.filter(function (x) { return !q || String(x.name).toLowerCase().indexOf(q) >= 0; }).slice(0, 8);
    if (!S.atItems.length) { closeAt(); return; }
    S.atOpen = true; S.atIndex = 0;
    renderAtBox();
  }
  function renderAtBox() {
    var row = $('.dc-input-row');
    if (!row) return;
    var box = $('#dcAtBox');
    if (!box) {
      box = document.createElement('div'); box.className = 'dc-atbox'; box.id = 'dcAtBox';
      row.appendChild(box);
      box.addEventListener('mousedown', function (e) { e.preventDefault(); });
    }
    box.innerHTML = S.atItems.map(function (x, i) {
      return '<div class="dc-atitem' + (i === S.atIndex ? ' on' : '') + '" data-i="' + i + '">' +
        '<span class="dc-dot' + (x.online ? ' on' : '') + '"></span><span>' + esc(x.name) + '</span>' +
        (x.online ? '<span style="margin-left:auto;font-size:10px;color:#4fae7c">在线</span>' : '') + '</div>';
    }).join('');
    box.querySelectorAll('[data-i]').forEach(function (el) {
      el.onmousedown = function (e) { e.preventDefault(); pickAt(S.atItems[Number(el.getAttribute('data-i'))].name); };
    });
  }
  function closeAt() {
    S.atOpen = false; S.atItems = []; S.atIndex = 0;
    var box = $('#dcAtBox'); if (box) box.remove();
  }
  function pickAt(name) {
    var ta = $('#dcText');
    if (!ta) return closeAt();
    var val = ta.value;
    var caret = ta.selectionStart || val.length;
    var head = S.atStart >= 0 ? val.slice(0, S.atStart) : val;
    var tail = val.slice(caret);
    var next = head + '@' + name + ' ' + tail;
    ta.value = next;
    var pos = head.length + name.length + 2;
    try { ta.setSelectionRange(pos, pos); } catch (e) {}
    closeAt();
    ta.focus();
  }
  function send() {
    if (S.sending) return;
    var ta = $('#dcText');
    if (!ta) return;
    var text = String(ta.value || '').trim();
    if (!text) { toast('说点什么再发吧'); return; }
    if (text.length > 500) { toast('一条最多 500 字'); return; }
    S.sending = true;
    closeAt();
    api('/send', 'POST', { content: text }).then(function (d) {
      S.sending = false;
      if (d && d.__status === 429) { toast(d.error || '发言太快了', 'error'); bumpLeft(0); return; }
      if (d && d.error) { toast(d.error, 'error'); return; }
      if (d && d.message) {
        pushMessage(d.message, true);
        renderAll(); scrollBottom(true);
        if (d.left != null) bumpLeft(Number(d.left));
      }
      ta.value = '';
      ta.focus();
      hideUnreadPill();
      loadMembers();
    }).catch(function (e) {
      S.sending = false;
      // 安卓/Windows 的传输层会带 e.body（服务端完整 JSON），优先用它里面的文案
      var msg = (e && e.body && (e.body.error || e.body.message)) || (e && e.message) || e;
      var status = (e && (e.status || (e.body && e.body.__status))) || 0;
      if (status === 429 || /太快/.test(String(msg))) bumpLeft(0);
      toast(String(msg).indexOf('发言太快') >= 0 ? String(msg) : ('发送失败：' + msg), 'error');
    });
  }
  function bumpLeft(n) {
    var el = $('#dcLeft');
    if (!el) return;
    var max = Number(S.boot && S.boot.limitPerMin) || 10;
    el.textContent = '每分钟最多 ' + max + ' 条，本条剩余 ' + (Number(n) || 0);
    el.classList.toggle('hot', Number(n) <= 2);
  }
  function revoke(id) {
    if (!id) return;
    api('/' + id + '/revoke', 'POST', {}).then(function (d) {
      if (d && d.error) return toast(d.error, 'error');
      markRevoked(id);
      toast('已撤回');
    });
  }
  function markRevoked(id) {
    for (var i = 0; i < S.msgs.length; i++) if (S.msgs[i].id === id) S.msgs[i].revoked = true;
    renderAll();
  }

  /* ---------------- 提醒（桌面通知 / 安卓原生通知）---------------- */
  /* 原生通知真实状态：Android 13+ 用户拒绝 POST_NOTIFICATIONS 后，
     notifyMention 调用会被系统静默丢弃。不能只看 STZB 方法在不在就显示「已开启」。 */
  function nativeNotifyState() {
    try {
      if (global.STZB && global.STZB.getNotificationState) {
        var st = JSON.parse(global.STZB.getNotificationState() || '{}');
        return { has: true, granted: !!st.granted, enabled: st.enabled !== false };
      }
      if (global.STZB && global.STZB.notifyMention) return { has: true, granted: true, enabled: true };
    } catch (e) {}
    return { has: false, granted: false, enabled: false };
  }
  function syncNoticeBtn() {
    var b = $('#dcNoticeBtn');
    if (!b) return;
    var st = 'default';
    try { st = global.Notification ? Notification.permission : 'unsupported'; } catch (e) { st = 'unsupported'; }
    S.notifyPerm = st;
    var ns = nativeNotifyState();
    if (ns.has) {
      var on = ns.granted && ns.enabled;
      b.classList.toggle('on', on);
      b.textContent = on ? '系统提醒 开' : '系统提醒被拒绝';
      return;
    }
    if (st === 'granted') { b.classList.add('on'); b.textContent = '桌面提醒 开'; }
    else if (st === 'denied') { b.classList.remove('on'); b.textContent = '提醒被拒绝'; }
    else { b.classList.remove('on'); b.textContent = '桌面提醒'; }
  }
  function askNotify() {
    var ns = nativeNotifyState();
    if (ns.has) {
      // 没有真正「打开系统权限」的桥：给用户明确指引，别假报已开启
      toast(ns.granted ? '系统通知已授权，被 @ 时会推送'
        : '系统通知权限被拒绝：请到 设置 → 应用 → 联合指挥系统 → 通知 中开启');
      syncNoticeBtn(); return;
    }
    if (!global.Notification) { toast('当前环境不支持桌面通知'); return; }
    try {
      Notification.requestPermission().then(function (p) {
        S.notifyPerm = p; syncNoticeBtn();
        toast(p === 'granted' ? '已开启桌面提醒' : '未授权，被 @ 时只在本页提示');
      });
    } catch (e) { toast('浏览器不支持桌面通知'); }
  }
  function notifyMention(m) {
    if (!m || !m.id) return;
    S.notified = S.notified || {};
    if (S.notified[m.id]) return;   // 同一条消息：chat.msg + chat.mention/poll 重叠只弹一次
    S.notified[m.id] = 1;
    var name = (m && (m.gameName || m.name)) || '有人';
    var text = String((m && m.content) || '').slice(0, 80);
    S.unread = (S.unread || 0) + 1;
    try { document.dispatchEvent(new CustomEvent('chat:mention', { detail: m })); } catch (e) {}
    // 安卓外壳：走原生「聊天提醒」专用渠道（9002），
    // 不再和同盟紧急指令共用 notifyUrgent(9001)——后者会把前一条顶掉。
    try {
      if (global.STZB && global.STZB.notifyMention) {
        global.STZB.notifyMention(name + ' @了你', text);
        return;
      }
    } catch (e) {}
    // 网页 / Windows：桌面通知（页面在后台时才有意义）
    try {
      if (global.Notification && Notification.permission === 'granted' && document.hidden) {
        var n = new Notification(name + ' 在聊天大厅 @了你', { body: text, tag: 'stzb-chat-' + (m.id || ''), renotify: true });
        n.onclick = function () { try { global.focus(); } catch (e) {} n.close(); };
        return;
      }
    } catch (e) {}
    if (typeof CFG.notify === 'function') { try { CFG.notify(m); return; } catch (e) {} }
    toast(name + ' @了你：' + text);
  }

  /* ---------------- 事件 ---------------- */
  function bind() {
    if (S.bound) return;
    S.bound = true;
    document.addEventListener('click', function (e) {
      if (!S.atOpen) return;
      var t = e.target;
      if (t && (t.closest && (t.closest('#dcAtBox') || t.closest('#dcText')))) return;
      closeAt();
    });
  }

  global.ChatUI = {
    configure: configure, mount: mount, unmount: unmount,
    refresh: function () { if (S.mounted) return loadHistory(); return Promise.resolve(); },
    unread: function () { return S.unread || 0; },
    state: S
  };
})(window);
