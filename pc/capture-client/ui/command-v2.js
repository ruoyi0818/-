/* command-v2.js — Windows 数据端面板「实时指挥」卡片
 * 复用 /ui/command-hub.js 传输层，站点请求经本机 /api/site/proxy 带 token 转发。
 * 紧急红标指令强制弹窗；普通指令可免打扰。基础指挥永久免费。
 */
(function () {
  'use strict';
  var esc = window.CommandHub ? window.CommandHub.esc : function (s) { return String(s == null ? '' : s); };
  var hub = null, st = null, channelId = 0, urgentId = 0, started = false;

  function css() {
    if (document.getElementById('cv2cCss')) return;
    var s = document.createElement('style');
    s.id = 'cv2cCss';
    s.textContent = [
      '.cv2c-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}',
      '.cv2c-tab{padding:5px 11px;border:1px solid var(--line,#d8dee7);border-radius:14px;background:transparent;color:inherit;cursor:pointer;font-size:12px}',
      '.cv2c-tab.on{background:#b3341f;color:#fff;border-color:#b3341f}',
      '.cv2c-item{border:1px solid var(--line,#e4e8ee);border-radius:9px;padding:10px;margin-bottom:8px}',
      '.cv2c-item.urgent{border-left:5px solid #d33a25;background:rgba(211,58,37,.06)}',
      '.cv2c-item.done{opacity:.55}',
      '.cv2c-item h4{margin:0 0 5px;font-size:13px;display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
      '.cv2c-tag{font-size:10px;padding:2px 6px;border-radius:8px;background:#eef2f7;color:#556}',
      '.cv2c-tag.red{background:#fde8e4;color:#b3341f}.cv2c-tag.gray{background:#eee;color:#888}',
      '.cv2c-meta{font-size:11px;opacity:.7;margin-bottom:5px}',
      '.cv2c-content{font-size:12px;white-space:pre-wrap;margin-bottom:6px}',
      '.cv2c-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '.cv2c-coord{color:#2f6fb5;text-decoration:underline;cursor:pointer}',
      '.cv2c-form{display:grid;grid-template-columns:repeat(3,1fr);gap:7px;margin:8px 0}',
      '.cv2c-form input,.cv2c-form select,.cv2c-form textarea{width:100%;padding:6px 8px;border:1px solid var(--line,#d8dee7);border-radius:6px;font-size:12px}',
      '.cv2c-form .full{grid-column:span 3}',
      '.cv2c-mask{position:fixed;inset:0;z-index:9600;background:rgba(20,8,6,.7);display:none;align-items:center;justify-content:center;padding:20px}',
      '.cv2c-mask .box{width:min(480px,94vw);background:#fff;color:#1d2430;border-radius:12px;overflow:hidden}',
      '.cv2c-mask .top{background:#c02e1c;color:#fff;padding:12px 16px;font-weight:700}',
      '.cv2c-mask .inner{padding:16px;font-size:13px;white-space:pre-wrap}',
      '.cv2c-mask .foot{display:flex;gap:8px;justify-content:flex-end;padding:0 16px 16px}',
      '.cv2c-stat{display:flex;gap:8px;flex-wrap:wrap;font-size:11px;margin:6px 0}',
      '.cv2c-stat span{background:var(--bg,#f5f7fa);padding:4px 8px;border-radius:6px}'
    ].join('');
    document.head.appendChild(s);
  }

  function post(path, body) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}) }).then(function (r) { return r.json(); });
  }
  function cmdApi(path, method, body) {
    return post('/api/site/proxy', { path: path, method: method || 'GET', body: body || null })
      .then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || '站点请求失败');
        var d = r.data || {};
        d.status = r.status;
        return d;
      });
  }
  function getContext() {
    return fetch('/api/site/bridge', { cache: 'no-store' }).then(function (r) { return r.json(); })
      .then(function (b) {
        return cmdApi('/api/platform/v1/meta', 'GET').then(function (m) {
          return { token: b.token || '', base: b.base || '', allianceId: Number(m && m.allianceId) || 0 };
        }).catch(function () { return { token: b.token || '', base: b.base || '', allianceId: 0 }; });
      });
  }
  function capMeta() {
    return { resourceHash: window.__stzbCaptureVersion || '', appVersion: '1.4.0',
      buildHash: '', account: '', allianceId: (st && st.allianceId) || 0,
      errorBase: '',
      send: function (url, body, headers) {
        return post('/api/site/proxy', {
          path: '/api/platform/v1/errors/report', method: 'POST', body: body || {}
        });
      } };
  }

  function ensureDom() {
    css();
    if (document.getElementById('cv2cUrgent')) return;
    var d = document.createElement('div');
    d.innerHTML = '<div class="cv2c-mask" id="cv2cUrgent"><div class="box">' +
      '<div class="top">🚨 紧急指令</div><div class="inner" id="cv2cUrgentBody"></div>' +
      '<div class="foot"><button class="btn" id="cv2cUrgentLater">稍后</button>' +
      '<button class="btn primary" id="cv2cUrgentOk">查看并回执</button></div></div></div>';
    document.body.appendChild(d);
    document.getElementById('cv2cUrgentLater').onclick = function () {
      document.getElementById('cv2cUrgent').style.display = 'none';
    };
    document.getElementById('cv2cUrgentOk').onclick = function () {
      document.getElementById('cv2cUrgent').style.display = 'none';
      if (urgentId && hub) hub.receipt(urgentId, 'read', '已查看紧急指令')
        .then(function () { return hub.refresh(); }).then(render).catch(function () {});
    };
  }
  function showUrgent(c) {
    ensureDom();
    urgentId = c && c.id;
    document.getElementById('cv2cUrgentBody').textContent =
      (c && c.title ? c.title + '\n\n' : '') + (c && c.content || '');
    document.getElementById('cv2cUrgent').style.display = 'flex';
  }

  function render() {
    var body = document.getElementById('cv2cBody');
    if (!body) return;
    if (!st) { body.innerHTML = '<div class="sub">指挥频道加载中…</div>'; return; }
    var h = '<div class="row" style="gap:8px;flex-wrap:wrap">' +
      '<span class="sub" id="cv2cPill">' + (st.connected ? '实时连接' : '轮询降级') + '</span>' +
      '<span class="sub">' + (st.isManager ? '同盟管理' : (st.isDeputy ? '副手' : '同盟成员')) + '</span>' +
      '<span class="sub">未读 ' + st.unreadCount + '</span>' +
      '<button class="btn" id="cv2cDnd">免打扰：' + (hub && hub.dnd() ? '开' : '关') + '</button>' +
      '<button class="btn" id="cv2cVoice">语音：' + (hub && hub.voice() ? '开' : '关') + '</button>' +
      '<button class="btn" id="cv2cPlus">定时指令</button>' +
      '<button class="btn" id="cv2cRefresh">刷新</button></div>';
    h += '<div class="cv2c-tabs"><button class="cv2c-tab' + (channelId === 0 ? ' on' : '') +
      '" data-ch="0">全部</button>';
    (st.channels || []).filter(function (c) { return c.enabled; }).forEach(function (c) {
      h += '<button class="cv2c-tab' + (Number(channelId) === Number(c.id) ? ' on' : '') +
        '" data-ch="' + c.id + '">' + esc(c.name) + '</button>';
    });
    if (st.isManager) h += '<button class="cv2c-tab" id="cv2cAddCh">＋ 频道</button>';
    h += '</div>';
    if (st.isManager) {
      var opts = (st.channels || []).filter(function (c) { return c.enabled; })
        .map(function (c) { return '<option value="' + c.id + '">' + esc(c.name) + '</option>'; }).join('');
      h += '<div class="cv2c-form"><input id="cv2cTitle" placeholder="指令标题（必填）">' +
        '<select id="cv2cCh">' + opts + '</select>' +
        '<select id="cv2cPri"><option value="normal">普通</option><option value="important">重要</option>' +
        '<option value="urgent">紧急红标</option></select>' +
        '<input id="cv2cCoord" placeholder="坐标 123,456">' +
        '<input id="cv2cDue" placeholder="过期时间">' +
        '<input id="cv2cContent" placeholder="指令正文">' +
        '<div class="full"><button class="btn primary" id="cv2cPublish">发布指令</button></div></div>';
    }
    var list = hub ? hub.filter(channelId) : (st.commands || []);
    if (!list.length) h += '<div class="sub" style="padding:14px;text-align:center">暂无指令</div>';
    list.forEach(function (c) {
      var my = hub ? hub.myReceipt(c.id) : null;
      h += '<div class="cv2c-item ' + (c.priority === 'urgent' ? 'urgent ' : '') +
        (c.status !== 'active' ? 'done' : '') + '"><h4>' + esc(c.title) +
        (c.priority === 'urgent' ? '<span class="cv2c-tag red">紧急</span>' : '') +
        (c.status === 'revoked' ? '<span class="cv2c-tag gray">已撤回</span>' : '') +
        (c.status === 'expired' ? '<span class="cv2c-tag gray">已过期</span>' : '') +
        (my ? '<span class="cv2c-tag">' + esc(my.statusLabel || '已读') + '</span>' :
          '<span class="cv2c-tag gray">未读</span>') + '</h4>' +
        '<div class="cv2c-meta">' + esc(c.publisherName) + ' · ' + esc(c.createdAt) + '</div>' +
        (c.content ? '<div class="cv2c-content">' + esc(c.content) + '</div>' : '') +
        '<div class="cv2c-actions">';
      if (c.coordText) h += '<span class="cv2c-coord" data-goto="' + c.id + '">📍 ' + esc(c.coordText) + '</span>';
      if (c.status === 'active') {
        h += '<button class="btn" data-act="read" data-id="' + c.id + '">已读</button>' +
          '<button class="btn" data-act="exec" data-id="' + c.id + '">已执行</button>';
        if (st.isManager) h += '<button class="btn" data-act="stats" data-id="' + c.id + '">回执</button>' +
          '<button class="btn" data-act="revoke" data-id="' + c.id + '">撤回</button>';
      }
      h += '</div><div data-stat="' + c.id + '"></div></div>';
    });
    h += '<div id="cv2cPlusBox"></div>';
    body.innerHTML = h;
    bind();
  }

  /* 【v1-plus】定时指令：数据端精简视图，完整能力在网页增值中心 */
  function loadSchedules() {
    var box = document.getElementById('cv2cPlusBox');
    if (!box) return;
    box.innerHTML = '<div class="sub">读取定时指令…</div>';
    cmdApi('/api/platform/v1/plus/cmd/schedules', 'GET').then(function (d) {
      var items = d.items || [];
      var h = '<div class="cv2c-item"><h4>定时指令（' + items.length + '）</h4>';
      if (d.canEdit) h += '<div class="cv2c-form"><input id="cv2cSchTitle" placeholder="指令标题">' +
        '<input id="cv2cSchAt" placeholder="2026-11-08 20:00">' +
        '<div class="full"><button class="btn primary" id="cv2cSchAdd">创建定时指令</button></div></div>';
      h += '<div class="cv2c-meta">' + (items.length ? items.slice(0, 20).map(function (x) {
        return esc(x.scheduledAt) + ' · ' + esc(x.title) + ' [' + esc(x.status) + ']';
      }).join('<br>') : '暂无定时指令') + '</div></div>';
      box.innerHTML = h;
      var add = document.getElementById('cv2cSchAdd');
      if (add) add.onclick = function () {
        var t = document.getElementById('cv2cSchTitle'), at = document.getElementById('cv2cSchAt');
        if (!t || !t.value.trim() || !at || !at.value.trim()) return alert('请填写标题与发布时间');
        cmdApi('/api/platform/v1/plus/cmd/schedules', 'POST', {
          title: t.value.trim(), scheduledAt: at.value.trim().replace('T', ' ')
        }).then(function () { alert('定时指令已创建'); loadSchedules(); })
          .catch(function (e) { alert('创建失败：' + e.message); });
      };
    }).catch(function (e) { box.innerHTML = '<div class="sub">' + esc(e.message) + '</div>'; });
  }

  function bind() {
    var card = document.getElementById('cv2cBody');
    if (!card) return;
    var pill = document.getElementById('cv2cPill');
    if (pill) pill.textContent = (st && st.connected) ? '实时连接' : '轮询降级';
    card.querySelectorAll('[data-ch]').forEach(function (b) {
      b.onclick = function () { channelId = Number(b.getAttribute('data-ch')); render(); };
    });
    var dnd = document.getElementById('cv2cDnd');
    if (dnd) dnd.onclick = function () {
      var v = hub.setDnd(!hub.dnd()); dnd.textContent = '免打扰：' + (v ? '开' : '关');
      alert(v ? '普通消息已免打扰，紧急指令仍会弹窗' : '已关闭免打扰');
    };
    var voice = document.getElementById('cv2cVoice');
    if (voice) voice.onclick = function () {
      var v = hub.setVoice(!hub.voice());
      voice.textContent = '语音：' + (v ? '开' : '关');
      alert(v ? '紧急指令将语音播报（设置三端同步）' : '已关闭语音播报');
    };
    var plus = document.getElementById('cv2cPlus');
    if (plus) plus.onclick = loadSchedules;
    var rf = document.getElementById('cv2cRefresh');
    if (rf) rf.onclick = function () { hub.refresh(); };
    var add = document.getElementById('cv2cAddCh');
    if (add) add.onclick = function () {
      var name = prompt('新频道名称');
      if (name) hub.createChannel(name, 'routine').then(function () { return hub.refresh(); }).then(render);
    };
    var pub = document.getElementById('cv2cPublish');
    if (pub) pub.onclick = function () {
      var g = function (id) { var e = document.getElementById(id); return e ? e.value.trim() : ''; };
      if (!g('cv2cTitle')) return alert('请填写指令标题');
      pub.disabled = true;
      hub.publish({ title: g('cv2cTitle'), content: g('cv2cContent'),
        channelId: Number(g('cv2cCh')) || 0, priority: g('cv2cPri') || 'normal',
        coordText: g('cv2cCoord'), dueAt: g('cv2cDue') })
        .then(function () { return hub.refresh(); }).then(render)
        .catch(function (e) { alert('发布失败：' + e.message); })
        .then(function () { pub.disabled = false; });
    };
    card.querySelectorAll('[data-goto]').forEach(function (b) {
      b.onclick = function () {
        var c = (st.commands || []).find(function (x) { return x.id === Number(b.getAttribute('data-goto')); });
        if (c && c.x != null) alert('坐标 ' + c.x + ',' + c.y + '（可在游戏地图定位）');
      };
    });
    card.querySelectorAll('[data-act]').forEach(function (b) {
      b.onclick = function () {
        var id = Number(b.getAttribute('data-id')), act = b.getAttribute('data-act');
        if (act === 'read' || act === 'exec')
          hub.receipt(id, act === 'exec' ? 'executed' : 'read', '')
            .then(function () { return hub.refresh(); }).then(render).catch(function (e) { alert(e.message); });
        else if (act === 'revoke') {
          if (!confirm('确认撤回该指令？')) return;
          hub.revoke(id).then(function () { return hub.refresh(); }).then(render);
        } else if (act === 'stats')
          hub.receiptStats(id).then(function (d) {
            var box = card.querySelector('[data-stat="' + id + '"]');
            if (box) box.innerHTML = '<div class="cv2c-stat"><span>应到 ' + d.stats.total + '</span>' +
              '<span>已读 ' + d.stats.read + '</span><span>已执行 ' + d.stats.executed + '</span>' +
              '<span>未响应 ' + d.stats.pending + '</span></div>';
          });
      };
    });
  }

  function boot() {
    if (started) return;
    started = true;
    ensureDom();
    var main = document.querySelector('main');
    if (!main) return;
    var card = document.createElement('section');
    card.className = 'card';
    card.innerHTML = '<h3 style="margin:0 0 6px">实时指挥 <span class="sub" style="font-weight:400">· 三端互通 / 基础功能永久免费</span></h3>' +
      '<div id="cv2cBody"><div class="sub">连接中…</div></div>';
    main.appendChild(card);
    if (!window.CommandHub) return;
    hub = window.CommandHub.create({
      clientType: 'capture',
      getContext: getContext,
      api: cmdApi,
      meta: capMeta(),
      speakImpl: function (t) {
        try {
          if (window.speechSynthesis && window.SpeechSynthesisUtterance) {
            var u = new SpeechSynthesisUtterance(String(t)); u.lang = 'zh-CN';
            window.speechSynthesis.cancel(); window.speechSynthesis.speak(u);
          }
        } catch (e) {}
      },
      onState: function (s) { st = s; render(); },
      onUrgent: showUrgent,
      onEvent: function (e) { if (!hub || !hub.dnd()) console.log('[同盟变动]', e.title); },
      onError: function (m) { console.warn('[指挥]', m); }
    });
    window.CommandHub.installErrorHooks('capture', capMeta());
    hub.start();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
