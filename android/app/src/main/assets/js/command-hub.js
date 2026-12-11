/* command-hub.js — 实时指挥系统「三端共用传输层」
 * ==================================================================
 * 网页 / 安卓 WebView / Windows 数据端 直接复用本文件，各端只写自己的渲染层。
 *  - 主通道：WebSocket /command?token=..&aid=..（服务端握手校验归属）
 *  - 降级：WS 断开自动切 /bootstrap + /poll 轮询，弱网也能用
 *  - 紧急红标指令：无论免打扰都触发 onUrgent；普通指令受免打扰控制
 *  - 统一错误上报：携带 clientType / resourceHash / 账号 / 同盟ID / buildHash
 *
 * 用法：
 *   var hub = CommandHub.create({ clientType:'web', getContext, api, ... });
 *   hub.start(); hub.publish({...}); hub.receipt(id,'executed','已到位');
 */
(function (global) {
  'use strict';

  var POLL_MS = 6000;
  var WS_RETRY_MS = 4000;
  var DND_KEY = 'stzb.cmd.dnd';
  var VOICE_KEY = 'stzb.cmd.voice';

  function noop() {}
  function ls(k, v) {
    try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); }
    catch (e) { return null; }
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function toWs(base, ctx) {
    var b = String(base || '').replace(/\/+$/, '');
    if (/^https:\/\//.test(b)) b = 'wss://' + b.slice(8);
    else if (/^http:\/\//.test(b)) b = 'ws://' + b.slice(7);
    else b = 'ws://' + b;
    return b + '/command?token=' + encodeURIComponent(ctx.token || '') + '&aid=' + encodeURIComponent(ctx.allianceId || 0);
  }

  function Hub(opts) {
    this.opts = opts || {};
    this.clientType = opts.clientType || 'web';
    this.api = opts.api || function () { return Promise.resolve({ ok: false, error: '未配置 api' }); };
    this.getContext = opts.getContext || function () { return {}; };
    this.onState = opts.onState || noop;
    this.onUrgent = opts.onUrgent || noop;
    this.onEvent = opts.onEvent || noop;
    this.onError = opts.onError || noop;
    this.meta = opts.meta || {};
    this.speakImpl = typeof opts.speakImpl === 'function' ? opts.speakImpl : null;
    this.state = { channels: [], commands: [], receipts: [], unreadCount: 0, urgentUnreadCount: 0,
      isManager: false, isDeputy: false, serverTime: '', connected: false, transport: 'off',
      lastError: '', lastSyncAt: 0 };
    this.ctx = null;
    this.ws = null;
    this.pollTimer = null;
    this.retryTimer = null;
    this.stopped = false;
    this.lastSync = '';
    // 已弹过的紧急指令做持久化：WebView 重载后内存对象清空，
    // 旧逻辑会对所有 active 未回执指令再弹一遍（用户反馈「反复弹同一条」）。
    this.seenUrgent = {};
    try { this.seenUrgent = JSON.parse(ls('stzb.cmd.seenUrgent') || '{}') || {}; } catch (e) { this.seenUrgent = {}; }
    this.channelId = 0;
  }

  Hub.prototype.markUrgentSeen = function (id) {
    this.seenUrgent[id] = 1;
    try { ls('stzb.cmd.seenUrgent', JSON.stringify(this.seenUrgent)); } catch (e) {}
  };
  Hub.prototype.urgentHandled = function (id) {
    return !!this.seenUrgent[id] || !!this.myReceipt(id);
  };

  Hub.prototype._call = function (path, method, body) {
    var self = this;
    return Promise.resolve(this.api(path, method || 'GET', body)).then(function (r) {
      if (!r) throw new Error('接口无响应');
      if (r.status === 426 || r.code === 'CLIENT_TOO_OLD') throw new Error('客户端版本过旧，请更新后再使用');
      if (r.error && !r.ok) throw new Error(r.error);
      return r;
    }).catch(function (e) {
      self.onError((e && e.message) || String(e));
      CommandHub.reportError(self.clientType, self.meta, {
        level: 'error', message: '指挥接口失败 ' + path + '：' + ((e && e.message) || e),
        source: 'command-hub.js', errorCode: 'CMD_API', page: 'command'
      });
      throw e;
    });
  };

  Hub.prototype.start = function () {
    var self = this;
    this.stopped = false;
    return Promise.resolve(this.getContext()).then(function (ctx) {
      self.ctx = ctx || {};
      if (!self.ctx.token) { self.onError('未登录站点，实时指挥不可用'); return; }
      // 关键：无论首屏拉取成功与否，都要开连接与轮询。
      // 之前 refresh() 失败会让 _openWs/_startPoll 永不执行，界面就永远停在「连接中…」。
      return self.syncVoiceSettings().catch(noop)
        .then(function () { return self.refresh().catch(noop); })
        .then(function () { self._openWs(); self._startPoll(); });
    }).catch(function (e) { self.onError((e && e.message) || String(e)); });
  };

  Hub.prototype.stop = function () {
    this.stopped = true;
    try { if (this.ws) this.ws.close(); } catch (e) {}
    this.ws = null;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.pollTimer = null; this.retryTimer = null;
    this.state.connected = false; this.state.transport = 'off';
    this.onState(this.state);
  };

  Hub.prototype._openWs = function () {
    var self = this;
    if (this.stopped || !this.ctx || !this.ctx.token) return;
    if (typeof WebSocket === 'undefined') return;
    var url = this.opts.wsUrl ? this.opts.wsUrl(this.ctx) : toWs(this.ctx.base, this.ctx);
    var ws;
    try { ws = new WebSocket(url); } catch (e) { self._scheduleRetry(); return; }
    this.ws = ws;
    ws.onopen = function () {
      self.state.connected = true; self.state.transport = 'ws';
      self._stopPoll();
      self.onState(self.state);
      try { ws.send(JSON.stringify({ type: 'heartbeat', clientType: self.clientType })); } catch (e) {}
      // 连上后补一次全量，避免握手期间漏掉事件
      self.refresh();
    };
    ws.onmessage = function (ev) {
      var m = null;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!m || !m.type) return;
      if (m.type === 'command.v1.created' || m.type === 'command.v1.updated' ||
          m.type === 'command.v1.revoked' || m.type === 'command.v1.channel') {
        self.refresh();
        var c = m.command;
        if (m.type === 'command.v1.created' && c && c.urgent && !self.urgentHandled(c.id)) {
          self.markUrgentSeen(c.id);
          self._urgent(c);
        }
      } else if (m.type === 'command.v1.receipt') {
        self.refresh();
      } else if (m.type === 'alliance.event') {
        self.onEvent(m);
      }
    };
    ws.onclose = function () {
      self.state.connected = false; self.state.transport = 'poll';
      self.onState(self.state);
      self._startPoll();
      self._scheduleRetry();
    };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
  };
  Hub.prototype._scheduleRetry = function () {
    var self = this;
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(function () { self.retryTimer = null; self._openWs(); }, WS_RETRY_MS);
  };
  Hub.prototype._startPoll = function () {
    var self = this;
    if (this.pollTimer || this.stopped) return;
    if (this.ws && this.ws.readyState === 1) return;
    this.state.transport = 'poll';
    this.pollTimer = setInterval(function () { self.poll(); }, POLL_MS);
  };
  Hub.prototype._stopPoll = function () {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
  };

  Hub.prototype.refresh = function () {
    var self = this;
    return this._call('/api/platform/v1/cmd/bootstrap', 'GET').then(function (d) {
      self.state.channels = d.channels || [];
      self.state.commands = d.commands || [];
      self.state.receipts = d.receipts || [];
      self.state.unreadCount = Number(d.unreadCount) || 0;
      self.state.urgentUnreadCount = Number(d.urgentUnreadCount) || 0;
      self.state.isManager = !!d.isManager;
      self.state.isDeputy = !!d.isDeputy;
      self.state.perms = d.perms || {};
      self.state.allianceId = Number(d.allianceId) || 0;
      self.state.serverTime = d.serverTime || '';
      self.state.lastError = '';
      self.state.lastSyncAt = Date.now();
      self.lastSync = d.serverTime || '';
      self.onState(self.state);
      // 首屏/重连时把未读紧急指令弹一次。紧急指令设计上无视免打扰（不判断 dnd），
      // 但必须同时满足：未回执 + 未弹过，否则重载/reconnect 会重复推送。
      (d.commands || []).forEach(function (c) {
        if (c.urgent && c.status === 'active' && !self.urgentHandled(c.id)) {
          var done = (d.receipts || []).some(function (x) { return x.commandId === c.id; });
          if (!done) { self.markUrgentSeen(c.id); self._urgent(c); }
        }
      });
      return self.state;
    }, function (err) {
      // 首屏失败也要把状态抛给 UI，否则界面永远停在「连接中…」看不出原因
      var m = (err && err.message) || String(err || '加载失败');
      self.state.lastError = m;
      if (!(self.ws && self.ws.readyState === 1)) self.state.transport = 'poll';
      self.onState(self.state);
      throw err;
    });
  };
  Hub.prototype.poll = function () {
    var self = this;
    if (this.ws && this.ws.readyState === 1) return Promise.resolve(this.state);
    return this._call('/api/platform/v1/cmd/poll?since=' + encodeURIComponent(this.lastSync), 'GET')
      .then(function (d) {
        self.lastSync = d.serverTime || self.lastSync;
        if (d.channels && d.channels.length) self.state.channels = d.channels;
        if (d.commands && d.commands.length) {
          var byId = {};
          (self.state.commands || []).forEach(function (c) { byId[c.id] = c; });
          d.commands.forEach(function (c) {
            byId[c.id] = c;
            if (c.urgent && c.status === 'active' && !self.urgentHandled(c.id) && !self.myReceipt(c.id)) {
              self.markUrgentSeen(c.id); self._urgent(c);
            }
          });
          self.state.commands = Object.keys(byId).map(function (k) { return byId[k]; })
            .sort(function (a, b) { return Number(b.id) - Number(a.id); });
        }
        self.state.receipts = d.receipts || self.state.receipts;
        var done = {};
        (self.state.receipts || []).forEach(function (x) { done[x.commandId] = 1; });
        self.state.unreadCount = (self.state.commands || []).filter(function (c) {
          return c.status === 'active' && !done[c.id];
        }).length;
        self.onState(self.state);
        return self.state;
      }).catch(function (e) {
        var m = (e && e.message) || '轮询失败';
        // 只在错误变化时通知一次，避免网络抖动时每秒弹一条提示
        if (self.state.lastError !== m) {
          self.state.lastError = m;
          self.onState(self.state);
        }
        return self.state;
      });
  };

  /* ---------------- 业务动作 ---------------- */
  Hub.prototype.publish = function (body) {
    return this._call('/api/platform/v1/cmd/commands', 'POST', body).then(function (r) { return r.command; });
  };
  Hub.prototype.update = function (id, body) {
    return this._call('/api/platform/v1/cmd/commands/' + id, 'PUT', body);
  };
  Hub.prototype.revoke = function (id) {
    return this._call('/api/platform/v1/cmd/commands/' + id + '/revoke', 'POST', {});
  };
  Hub.prototype.receipt = function (id, status, feedback) {
    return this._call('/api/platform/v1/cmd/commands/' + id + '/receipt', 'POST',
      { status: status || 'read', feedback: feedback || '' });
  };
  Hub.prototype.createChannel = function (name, kind) {
    return this._call('/api/platform/v1/cmd/channels', 'POST', { name: name, kind: kind || 'routine' });
  };
  Hub.prototype.updateChannel = function (id, patch) {
    return this._call('/api/platform/v1/cmd/channels/' + id, 'PUT', patch);
  };
  Hub.prototype.receiptStats = function (id) {
    return this._call('/api/platform/v1/cmd/commands/' + id + '/receipts', 'GET');
  };
  Hub.prototype.filter = function (channelId) {
    var cs = this.state.commands || [];
    return channelId ? cs.filter(function (c) { return Number(c.channelId) === Number(channelId); }) : cs;
  };
  Hub.prototype.myReceipt = function (id) {
    return (this.state.receipts || []).find(function (x) { return Number(x.commandId) === Number(id); }) || null;
  };
  Hub.prototype.dnd = function () { return ls(DND_KEY) === '1'; };
  Hub.prototype.setDnd = function (v) { ls(DND_KEY, v ? '1' : '0'); return !!v; };

  /* ---------------- 语音播报（增值扩展，三端共用） ---------------- */
  Hub.prototype.voice = function () { return ls(VOICE_KEY) !== '0'; };
  Hub.prototype.setVoice = function (on) {
    ls(VOICE_KEY, on ? '1' : '0');
    try { Promise.resolve(this.api('/api/platform/v1/plus/settings', 'PUT', { voiceEnabled: !!on }))
      .catch(function () {}); } catch (e) {}
    return !!on;
  };
  Hub.prototype.speak = function (text) {
    if (!text) return;
    try {
      if (typeof this.speakImpl === 'function') { this.speakImpl(String(text)); return; }
      if (global.speechSynthesis && global.SpeechSynthesisUtterance) {
        var u = new global.SpeechSynthesisUtterance(String(text));
        u.lang = 'zh-CN'; u.rate = 1.05;
        try { global.speechSynthesis.cancel(); } catch (e) {}
        global.speechSynthesis.speak(u);
      }
    } catch (e) { /* 播报失败不影响指挥 */ }
  };
  Hub.prototype._urgent = function (c) {
    this.onUrgent(c);
    if (this.voice()) this.speak('紧急指令：' + String((c && c.title) || '') + '。' + String((c && c.content) || ''));
  };
  Hub.prototype.syncVoiceSettings = function () {
    var self = this;
    try {
      return Promise.resolve(this.api('/api/platform/v1/plus/settings', 'GET')).then(function (d) {
        if (d && d.settings && typeof d.settings.voiceEnabled !== 'undefined')
          ls(VOICE_KEY, d.settings.voiceEnabled ? '1' : '0');
        return self.voice();
      }).catch(function () { return self.voice(); });
    } catch (e) { return Promise.resolve(self.voice()); }
  };

  /* ---------------- 统一前端错误上报 ---------------- */
  function reportError(clientType, meta, item) {
    try {
      var m = meta || {};
      var body = {
        clientType: clientType || 'unknown',
        resourceHash: m.resourceHash || '', appVersion: m.appVersion || '', buildHash: m.buildHash || '',
        account: m.account || '', allianceId: Number(m.allianceId) || 0,
        errorCode: (item && item.errorCode) || 'JS',
        page: (item && item.page) || '', context: m.context || '',
        errors: [item || {}]
      };
      var base = m.errorBase || '';
      var url = base + '/api/platform/v1/errors/report';
      var h = { 'Content-Type': 'application/json', 'X-Client-Type': clientType || 'unknown' };
      if (m.token) h.Authorization = 'Bearer ' + m.token;
      if (m.appVersion) h['X-Client-Version'] = m.appVersion;
      // 安卓 WebView 是 file:// 页面、数据获取面板是本地 http，两者都不能用相对 fetch
      // 打到站点：各端注入 send() 走原生桥 / 站点代理转发，网页端仍走 fetch
      if (typeof m.send === 'function') {
        try { return Promise.resolve(m.send(url, body, h)).catch(function () {}); }
        catch (e) { return Promise.resolve(); }
      }
      if (global.fetch) return fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body), keepalive: true })
        .catch(function () {});
    } catch (e) { /* 上报不能把页面弄挂 */ }
    return Promise.resolve();
  }

  /** 给没有独立错误采集器的端（安卓 WebView / 数据获取面板）安装全局钩子 */
  function installErrorHooks(clientType, meta) {
    if (global.__commandHubErrorHooks) return;
    global.__commandHubErrorHooks = true;
    global.addEventListener('error', function (ev) {
      reportError(clientType, meta, { level: 'error', message: ev.message || String(ev.error || '未知错误'),
        source: ev.filename || '', stack: ev.error && ev.error.stack ? String(ev.error.stack) : '', page: 'app' });
    }, true);
    global.addEventListener('unhandledrejection', function (ev) {
      var r = ev.reason;
      reportError(clientType, meta, { level: 'error', message: '未处理的 Promise 拒绝：' + ((r && r.message) || String(r)),
        stack: (r && r.stack) || '', source: 'unhandledrejection', page: 'app' });
    });
  }

  global.CommandHub = {
    create: function (opts) { return new Hub(opts); },
    reportError: reportError,
    installErrorHooks: installErrorHooks,
    esc: esc
  };
})(window);
