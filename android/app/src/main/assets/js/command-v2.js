/* command-v2.js — 安卓 WebView 实时指挥 UI（复用 js/command-hub.js）
 * 与网页端同一套接口与交互规范；紧急红标强制弹窗 + 安卓系统通知。
 * 由 app.html 的 setView('commandv2') 调用 renderCommandV2()。
 */
(function () {
  'use strict';
  var esc = window.CommandHub ? window.CommandHub.esc : function (s) { return String(s == null ? '' : s); };
  var hub = null, lastState = null, channelId = 0, urgentId = 0, started = false;

  function css() {
    if (document.getElementById('cv2aCss')) return;
    var s = document.createElement('style');
    s.id = 'cv2aCss';
    s.textContent = [
      '.cv2a *{box-sizing:border-box}',
      '.cv2a-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px}',
      '.cv2a-pill{font-size:11px;padding:4px 9px;border-radius:10px;background:#eef2f7;color:#556}',
      '.cv2a-pill.on{background:#e0f3e6;color:#187a3d}.cv2a-pill.off{background:#fde9e9;color:#a33}',
      '.cv2a-tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}',
      '.cv2a-tab{padding:6px 12px;border:1px solid #d8dee7;border-radius:16px;background:transparent;cursor:pointer;font-size:12px}',
      '.cv2a-tab.on{background:#b3341f;color:#fff;border-color:#b3341f}',
      '.cv2a-form{display:grid;grid-template-columns:repeat(2,1fr);gap:8px;margin-bottom:14px}',
      '.cv2a-form input,.cv2a-form select,.cv2a-form textarea{width:100%;padding:8px;border:1px solid #d8dee7;border-radius:8px;font-size:12px;background:#fff;color:#1d2430}',
      '.cv2a-form .full{grid-column:span 2}',
      '.cv2a-btn{padding:7px 12px;border:1px solid #d8dee7;border-radius:8px;background:#fff;color:#1d2430;cursor:pointer;font-size:12px}',
      '.cv2a-btn.pri{background:#b3341f;color:#fff;border-color:#b3341f}',
      '.cv2a-item{border:1px solid #e4e8ee;border-radius:10px;padding:12px;margin-bottom:10px}',
      '.cv2a-item.urgent{border-left:5px solid #d33a25;background:rgba(211,58,37,.05)}',
      '.cv2a-item.done{opacity:.55}',
      '.cv2a-item h4{margin:0 0 6px;font-size:14px;display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
      '.cv2a-tag{font-size:10px;padding:2px 7px;border-radius:9px;background:#eef2f7;color:#556}',
      '.cv2a-tag.red{background:#fde8e4;color:#b3341f}.cv2a-tag.gray{background:#eee;color:#888}',
      '.cv2a-meta{font-size:11px;opacity:.7;margin-bottom:6px}',
      '.cv2a-content{font-size:13px;white-space:pre-wrap;margin-bottom:8px}',
      '.cv2a-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '.cv2a-coord{color:#2f6fb5;text-decoration:underline;cursor:pointer}',
      '.cv2a-mask{position:fixed;inset:0;z-index:9600;background:rgba(20,8,6,.7);display:none;align-items:center;justify-content:center;padding:20px}',
      '.cv2a-mask .box{width:100%;max-width:460px;background:#fff;border-radius:14px;overflow:hidden;color:#1d2430}',
      '.cv2a-mask .top{background:#c02e1c;color:#fff;padding:14px 16px;font-weight:700}',
      '.cv2a-mask .inner{padding:16px;font-size:14px;white-space:pre-wrap}',
      '.cv2a-mask .foot{display:flex;gap:8px;justify-content:flex-end;padding:0 16px 16px}',
      '.cv2a-stat{display:flex;gap:8px;flex-wrap:wrap;font-size:12px;margin:8px 0}',
      '.cv2a-stat span{background:#f5f7fa;padding:5px 9px;border-radius:7px}'
    ].join('');
    document.head.appendChild(s);
  }

  function cmdApi(path, method, body) {
    var rel = String(path).replace(/^\/api\/platform/, '');
    var sep = rel.indexOf('?') >= 0 ? '&' : '?';
    var q = rel + sep + 'clientType=android';
    if (method === 'GET') return pGet(q);
    if (method === 'PUT') return pPut(q, body || {});
    if (method === 'DELETE') return pDel(q, body || {});
    return pPost(q, body || {});
  }
  function getContext() {
    var st = {};
    try { st = JSON.parse(STZB.getStatus() || '{}'); } catch (e) {}
    var base = '';
    try { base = String(STZB.serverBase() || '').replace(/\/+$/, ''); } catch (e) {}
    var token = st.token || '';
    return pGet('/v1/meta?clientType=android').then(function (m) {
      return { token: token, base: base, allianceId: Number(m && m.allianceId) || 0 };
    }).catch(function () { return { token: token, base: base, allianceId: 0 }; });
  }
  function androidMeta() {
    var st = {};
    try { st = JSON.parse(STZB.getStatus() || '{}'); } catch (e) {}
    return {
      resourceHash: (window.__stzbWebVersion || ''),
      appVersion: '1.4.0', buildHash: window.__STZB_BUILD_HASH__ || '',
      account: st.siteUser || '', allianceId: (lastState && lastState.allianceId) || 0,
      token: st.token || '', errorBase: '',
      send: function (url, body, headers) {
        try { return STZB.api('POST', '/api/platform/v1/errors/report', '', JSON.stringify(body), 8) || ''; }
        catch (e) { return ''; }
      }
    };
  }

  function ensureDom() {
    css();
    if (document.getElementById('cv2aUrgent')) return;
    var d = document.createElement('div');
    d.innerHTML = '<div class="cv2a-mask" id="cv2aUrgent"><div class="box">' +
      '<div class="top">🚨 紧急指令</div><div class="inner" id="cv2aUrgentBody"></div>' +
      '<div class="foot"><button class="cv2a-btn" id="cv2aUrgentLater">稍后</button>' +
      '<button class="cv2a-btn pri" id="cv2aUrgentOk">查看并回执</button></div></div></div>';
    document.body.appendChild(d);
    document.getElementById('cv2aUrgentLater').onclick = function () {
      document.getElementById('cv2aUrgent').style.display = 'none';
      // 「稍后」只隐藏弹窗、不发回执：指令仍是 active + 未回执，
      // 下次 refresh() / WebView 重载会再弹一次。这里发一条 'later' 回执，
      // 服务端据此停止重推（用户仍能在列表里点进去正式 read）。
      if (urgentId && hub) {
        hub.receipt(urgentId, 'later', '稍后处理')
          .then(function () { return hub.refresh(); }).catch(function () {});
      }
    };
    document.getElementById('cv2aUrgentOk').onclick = function () {
      document.getElementById('cv2aUrgent').style.display = 'none';
      if (urgentId && hub) hub.receipt(urgentId, 'read', '已查看紧急指令')
        .then(function () { return hub.refresh(); }).then(render).catch(function () {});
      try { setView('commandv2'); } catch (e) {}
    };
  }
  function showUrgent(c) {
    ensureDom();
    urgentId = c && c.id;
    document.getElementById('cv2aUrgentBody').textContent =
      (c && c.title ? c.title + '\n\n' : '') + (c && c.content || '');
    document.getElementById('cv2aUrgent').style.display = 'flex';
    try {
      if (typeof STZB !== 'undefined' && STZB.notifyUrgent)
        STZB.notifyUrgent(c && c.title || '紧急指令', c && c.content || '');
    } catch (e) {}
  }

  function render() {
    var view = document.getElementById('view');
    if (!view) return;
    var st = lastState;
    if (!st) { view.innerHTML = '<div class="cv2a"><div class="empty">指挥频道加载中…</div></div>'; return; }
    var h = '<div class="cv2a"><div class="cv2a-bar">' +
      '<span class="cv2a-pill ' + (st.connected ? 'on' : 'off') + '">' +
        (st.connected ? '实时连接' : '轮询降级') + '</span>' +
      '<span class="cv2a-pill">' + (st.isManager ? '同盟管理' : (st.isDeputy ? '副手' : '同盟成员')) + '</span>' +
      '<span class="cv2a-pill">未读 ' + st.unreadCount + '</span>' +
      '<button class="cv2a-btn" id="cv2aDnd">免打扰：' + (hub && hub.dnd() ? '开' : '关') + '</button>' +
      '<button class="cv2a-btn" id="cv2aVoice">语音：' + (hub && hub.voice() ? '开' : '关') + '</button>' +
      '<button class="cv2a-btn" id="cv2aPlus">定时指令</button>' +
      '<button class="cv2a-btn" id="cv2aRefresh">刷新</button></div>';

    h += '<div class="cv2a-tabs"><button class="cv2a-tab' + (channelId === 0 ? ' on' : '') +
      '" data-ch="0">全部</button>';
    (st.channels || []).filter(function (c) { return c.enabled; }).forEach(function (c) {
      h += '<button class="cv2a-tab' + (Number(channelId) === Number(c.id) ? ' on' : '') +
        '" data-ch="' + c.id + '">' + esc(c.name) + '</button>';
    });
    if (st.isManager) h += '<button class="cv2a-tab" id="cv2aAddCh">＋ 频道</button>';
    h += '</div>';

    if (st.isManager) {
      var opts = (st.channels || []).filter(function (c) { return c.enabled; })
        .map(function (c) { return '<option value="' + c.id + '">' + esc(c.name) + '</option>'; }).join('');
      h += '<div class="cv2a-form">' +
        '<input id="cv2aTitle" placeholder="指令标题（必填）">' +
        '<select id="cv2aCh">' + opts + '</select>' +
        '<select id="cv2aPri"><option value="normal">普通</option><option value="important">重要</option>' +
          '<option value="urgent">紧急红标</option></select>' +
        '<input id="cv2aCoord" placeholder="坐标 123,456">' +
        '<input class="full" id="cv2aDue" placeholder="过期时间 2026-11-08 20:00">' +
        '<textarea class="full" id="cv2aContent" rows="2" placeholder="指令正文"></textarea>' +
        '<div class="full"><button class="cv2a-btn pri" id="cv2aPublish">发布指令</button> ' +
        '<span style="font-size:11px;opacity:.65">基础指挥永久免费</span></div></div>';
    }

    var list = hub ? hub.filter(channelId) : (st.commands || []);
    if (!list.length) h += '<div class="empty">暂无指令</div>';
    list.forEach(function (c) {
      var my = hub ? hub.myReceipt(c.id) : null;
      h += '<div class="cv2a-item ' + (c.priority === 'urgent' ? 'urgent ' : '') +
        (c.status !== 'active' ? 'done' : '') + '">' +
        '<h4>' + esc(c.title) +
        (c.priority === 'urgent' ? '<span class="cv2a-tag red">紧急</span>' : '') +
        (c.status === 'revoked' ? '<span class="cv2a-tag gray">已撤回</span>' : '') +
        (c.status === 'expired' ? '<span class="cv2a-tag gray">已过期</span>' : '') +
        (my ? '<span class="cv2a-tag">' + esc(my.statusLabel || '已读') + '</span>' :
          '<span class="cv2a-tag gray">未读</span>') + '</h4>' +
        '<div class="cv2a-meta">' + esc(c.publisherName) + ' · ' + esc(c.createdAt) + '</div>' +
        (c.content ? '<div class="cv2a-content">' + esc(c.content) + '</div>' : '') +
        '<div class="cv2a-actions">';
      if (c.coordText) h += '<span class="cv2a-coord" data-goto="' + c.id + '">📍 ' + esc(c.coordText) + '</span>';
      if (c.status === 'active') {
        h += '<button class="cv2a-btn" data-act="read" data-id="' + c.id + '">已读</button>' +
          '<button class="cv2a-btn" data-act="exec" data-id="' + c.id + '">已执行</button>' +
          '<input data-fb="' + c.id + '" placeholder="留言" style="padding:6px;border:1px solid #d8dee7;border-radius:6px;font-size:12px;max-width:130px">';
        if (st.isManager) h += '<button class="cv2a-btn" data-act="stats" data-id="' + c.id + '">回执</button>' +
          '<button class="cv2a-btn" data-act="revoke" data-id="' + c.id + '">撤回</button>';
      }
      h += '</div><div data-stat="' + c.id + '"></div></div>';
    });
    h += '<div id="cv2aPlusBox"></div></div>';
    view.innerHTML = h;
    bind(st);
  }

  /* 【v1-plus】定时指令：安卓端精简视图，完整分团看板 / 历史回放在网页增值中心 */
  function loadSchedules() {
    var box = document.getElementById('cv2aPlusBox');
    if (!box) return;
    box.innerHTML = '<div class="cv2a-meta">读取定时指令…</div>';
    cmdApi('/api/platform/v1/plus/cmd/schedules', 'GET').then(function (d) {
      var items = d.items || [];
      var h = '<div class="cv2a-item"><h4>定时指令（' + items.length + '）</h4>';
      if (d.canEdit) h += '<div class="cv2a-form"><input id="cv2aSchTitle" placeholder="指令标题">' +
        '<input id="cv2aSchAt" placeholder="2026-11-08 20:00">' +
        '<div class="full"><button class="cv2a-btn pri" id="cv2aSchAdd">创建定时指令</button></div></div>';
      h += '<div class="cv2a-meta">' + (items.length ? items.slice(0, 20).map(function (x) {
        return esc(x.scheduledAt) + ' · ' + esc(x.title) + ' [' + esc(x.status) + ']';
      }).join('<br>') : '暂无定时指令') + '</div></div>';
      box.innerHTML = h;
      var add = document.getElementById('cv2aSchAdd');
      if (add) add.onclick = function () {
        var t = document.getElementById('cv2aSchTitle'), at = document.getElementById('cv2aSchAt');
        if (!t || !t.value.trim() || !at || !at.value.trim()) return toast('请填写标题与发布时间');
        cmdApi('/api/platform/v1/plus/cmd/schedules', 'POST', {
          title: t.value.trim(), scheduledAt: at.value.trim().replace('T', ' ')
        }).then(function () { toast('定时指令已创建'); loadSchedules(); })
          .catch(function (e) { toast('创建失败：' + e.message); });
      };
    }).catch(function (e) { box.innerHTML = '<div class="cv2a-meta">' + esc(e.message) + '</div>'; });
  }

  function bind(st) {
    document.querySelectorAll('#view [data-ch]').forEach(function (b) {
      b.onclick = function () { channelId = Number(b.getAttribute('data-ch')); render(); };
    });
    var dnd = document.getElementById('cv2aDnd');
    if (dnd) dnd.onclick = function () {
      var v = hub.setDnd(!hub.dnd());
      dnd.textContent = '免打扰：' + (v ? '开' : '关');
      toast(v ? '普通消息已免打扰，紧急指令仍会提醒' : '已关闭免打扰');
    };
    var voice = document.getElementById('cv2aVoice');
    if (voice) voice.onclick = function () {
      var v = hub.setVoice(!hub.voice());
      voice.textContent = '语音：' + (v ? '开' : '关');
      toast(v ? '紧急指令将语音播报（设置三端同步）' : '已关闭语音播报');
    };
    var plus = document.getElementById('cv2aPlus');
    if (plus) plus.onclick = loadSchedules;
    var rf = document.getElementById('cv2aRefresh');
    if (rf) rf.onclick = function () { hub.refresh(); };
    var add = document.getElementById('cv2aAddCh');
    if (add) add.onclick = function () {
      var name = prompt('新频道名称');
      if (name) hub.createChannel(name, 'routine').then(function () { return hub.refresh(); }).then(render);
    };
    var pub = document.getElementById('cv2aPublish');
    if (pub) pub.onclick = function () {
      var g = function (id) { var e = document.getElementById(id); return e ? e.value.trim() : ''; };
      if (!g('cv2aTitle')) return toast('请填写指令标题');
      pub.disabled = true;
      hub.publish({ title: g('cv2aTitle'), content: g('cv2aContent'),
        channelId: Number(g('cv2aCh')) || 0, priority: g('cv2aPri') || 'normal',
        coordText: g('cv2aCoord'), dueAt: g('cv2aDue') })
        .then(function () { return hub.refresh(); }).then(function () { render(); toast('指令已发布'); })
        .catch(function (e) { toast('发布失败：' + e.message); })
        .then(function () { pub.disabled = false; });
    };
    document.querySelectorAll('#view [data-goto]').forEach(function (b) {
      b.onclick = function () {
        var c = (st.commands || []).find(function (x) { return x.id === Number(b.getAttribute('data-goto')); });
        if (!c || c.x == null) return toast('该指令没有可解析的坐标');
        try { if (STZB.gotoCoord) STZB.gotoCoord(c.x, c.y); else toast('坐标 ' + c.x + ',' + c.y); }
        catch (e) { toast('坐标 ' + c.x + ',' + c.y); }
      };
    });
    document.querySelectorAll('#view [data-act]').forEach(function (b) {
      b.onclick = function () {
        var id = Number(b.getAttribute('data-id')), act = b.getAttribute('data-act');
        if (act === 'read' || act === 'exec') {
          var fb = document.querySelector('#view [data-fb="' + id + '"]');
          hub.receipt(id, act === 'exec' ? 'executed' : 'read', fb ? fb.value.trim() : '')
            .then(function () { return hub.refresh(); }).then(function () { render(); toast('回执已提交'); })
            .catch(function (e) { toast(e.message); });
        } else if (act === 'revoke') {
          if (!confirm('确认撤回该指令？')) return;
          hub.revoke(id).then(function () { return hub.refresh(); }).then(render);
        } else if (act === 'stats') {
          hub.receiptStats(id).then(function (d) {
            var box = document.querySelector('#view [data-stat="' + id + '"]');
            if (box) box.innerHTML = '<div class="cv2a-stat"><span>应到 ' + d.stats.total + '</span>' +
              '<span>已读 ' + d.stats.read + '</span><span>已执行 ' + d.stats.executed + '</span>' +
              '<span>未响应 ' + d.stats.pending + '</span></div><div style="font-size:12px">未响应：' +
              esc((d.noResponse || []).join('、') || '无') + '</div>';
          });
        }
      };
    });
  }

  window.renderCommandV2 = function () {
    ensureDom();
    if (started) { render(); if (hub) hub.refresh(); return; }
    started = true;
    if (!window.CommandHub) { document.getElementById('view').innerHTML = '<div class="empty">指挥组件未加载</div>'; return; }
    hub = window.CommandHub.create({
      clientType: 'android',
      getContext: getContext,
      api: cmdApi,
      meta: androidMeta(),
      speakImpl: function (t) { try { if (typeof STZB !== 'undefined' && STZB.speak) STZB.speak(t); } catch (e) {} },
      onState: function (st) { lastState = st; if (S && S.view === 'commandv2') render(); },
      onUrgent: showUrgent,
      onEvent: function (e) { if (hub && !hub.dnd()) toast(e.title || '同盟变动'); },
      onError: function (m) { console.warn('[指挥]', m); }
    });
    window.CommandHub.installErrorHooks('android', androidMeta());
    hub.start();
    render();
  };
})();
