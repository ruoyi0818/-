/* =========================================================================
   command.js —— 联合指挥 / 个人数据 / 逻辑编辑器（安卓端）

   对应服务端 /api/platform/command/*，与网页端 web/command.js、
   桌面端 desktop-client/client/pages/command.py 是同一套接口与口径。

   会员闸门：联合指挥与战场沙盘为高级同盟会员（tier ≥ 3）独占。
   服务端对等级不足返回 403 + { needTier, tier, tierLabel }，
   这里识别后展示升级引导，不再继续发请求。
   ========================================================================= */

/* ---------------------------- 联合指挥 ---------------------------- */
S.cmd = {
  init: null,
  orders: [],
  reports: [],
  stats: {},
  reportType: '',
  onlyUnreplied: false,
  tab: 'orders',
  busy: false,
};

const CMD_KIND_TEXT = { focus: '集火', garrison: '驻守', notice: '通知' };
const CMD_TYPE_TEXT = {
  enemy: '敌情', fallen: '被沦陷', assembled: '集结完成',
  arrived: '部队到达', other: '其他',
};

/* 会员闸门判定（cmdIsGate / cmdGateInfo）放在 js/core.js，
 * 因为 js/pages.js（战场沙盘）也要用，而 core.js 先加载。 */

function cmdGateBox(needTier, tier, tierLabel, feature) {
  var need = needTier || 3;
  return '<div class="card" style="border-color:var(--gold)">' +
    '<div style="font-weight:700;color:var(--gold);font-size:15px">// 会员专属功能</div>' +
    '<div style="font-weight:700;font-size:15px;margin-top:6px">' + esc(feature || '联合指挥') + '</div>' +
    '<div style="margin-top:10px;font-size:13px;line-height:1.9">' +
    '当前身份：' + esc(tierLabel || '无会员') + '（等级 ' + esc(tier || 0) + '）<br>' +
    '需要身份：执世 · 专属（等级 3）或执世 · 站长签发（等级 5）<br>' +
    '联合指挥为执世级专属功能，升级后即可发布指令、响应与查看战况。' +
    '</div>' +
    '<button class="mini" id="cmdUpgrade" style="margin-top:12px;background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">' +
    '前往订阅升级</button>' +
    '<button class="mini" id="cmdUpgradeGo" style="margin-top:12px;margin-left:8px">先看看其他功能</button>' +
    '</div>';
}

function renderCommand() {
  S.cmd.init = null;
  $('view').innerHTML = '<div id="cmdBody">' + loadingBox('读取指挥数据…') + '</div>';
  pGet('/command/init').then(function (d) {
    S.cmd.init = d || {};
    // 服务端对「还没绑定同盟」返回 200 + noAlliance，属可引导状态
    if (d && d.noAlliance) {
      var nb = $('cmdBody');
      if (nb) {
        nb.innerHTML = '<div class="card"><div class="empty">' +
          '你还没有绑定同盟。<br>联合指挥按同盟隔离指令与上报，请先在网页端「个人资料」里绑定同盟。</div></div>';
      }
      return;
    }
    return pGet('/command/orders', { limit: 100 });
  }).then(function (d) {
    if (!d) return;
    S.cmd.orders = (d && d.orders) || [];
    return pGet('/command/reports', { limit: 200 });
  }).then(function (d) {
    if (!d) return;
    S.cmd.reports = (d && d.reports) || [];
    drawCommand();
  }).catch(function (e) {
    var b = $('cmdBody');
    if (!b) return;
    if (cmdIsGate(e)) {
      var gi = cmdGateInfo(e);
      b.innerHTML = cmdGateBox(gi.needTier, gi.tier, gi.tierLabel, '联合指挥');
      var up = $('cmdUpgrade');
      if (up) up.onclick = function () { setView('subscribe'); };
      var up2 = $('cmdUpgradeGo');
      if (up2) up2.onclick = function () { setView('overview'); };
    } else if (Number(e.status) === 400) {
      // 未绑定同盟：给出可操作的提示，而不是裸错误
      b.innerHTML = '<div class="card"><div class="empty">' +
        esc(e.message || '你还没有绑定同盟') +
        '<br>请在网页端「个人资料」里绑定同盟后再使用联合指挥。</div></div>';
    } else {
      b.innerHTML = errBox('联合指挥加载失败：' + e.message);
    }
  });
}

function cmdKindText(k) { return CMD_KIND_TEXT[k] || k || '通知'; }
function cmdTypeText(t) { return CMD_TYPE_TEXT[t] || t || '其他'; }

function cmdCoordText(c) {
  if (!c) return '';
  if (c.xCoord !== null && c.xCoord !== undefined &&
      c.yCoord !== null && c.yCoord !== undefined) {
    return (c.coord || '') + '（X ' + c.xCoord + ' / Y ' + c.yCoord + '）';
  }
  return c.coord || '';
}

function drawCommand() {
  var init = S.cmd.init || {};
  var canCmd = !!init.canCommand;
  var orders = S.cmd.orders || [];
  var reports = S.cmd.reports || [];

  var h = '';

  /* 顶部状态条 */
  h += '<div class="card">' +
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
    '<b style="font-size:15px">' + esc(init.allianceName || (init.alliance && init.alliance.name) || '未绑定同盟') + '</b>' +
    '<span class="chip' + (canCmd ? ' on' : '') + '">' + (canCmd ? '同盟指挥' : '同盟成员') + '</span>' +
    '<span class="tag net">' + esc(init.tierLabel || '无会员') + '</span>' +
    '</div>' +
    '<div style="margin-top:8px;font-size:12.5px;color:var(--sub);line-height:1.8">' +
    (canCmd
      ? '你可以发布集火 / 驻守指令，查看全盟上报并逐条回复。'
      : '你可以接收指令、标记已读、响应并上报战况；发布指令由同盟指挥负责。') +
    '</div></div>';

  /* 指挥发布区 */
  if (canCmd) {
    h += '<div class="card"><b style="font-size:14px">发布指挥指令</b>' +
      '<div class="chips" style="margin-top:8px" id="cmdKindBar">' +
      ['focus', 'garrison', 'notice'].map(function (k) {
        return '<span class="chip' + (S.cmd.tab === 'publish' && S.cmd.kind === k ? ' on' : '') +
          '" data-cmdkind="' + k + '">' + cmdKindText(k) + '</span>';
      }).join('') + '</div>' +
      '<div class="frm" style="margin-top:10px">' +
      '<div class="fi"><label>标题</label><input id="cmdTitle" placeholder="如：集火 100,200 要塞" /></div>' +
      '<div class="fi"><label>地块坐标</label><input id="cmdCoord" placeholder="如：100,200" /></div>' +
      '</div>' +
      '<div class="frm" style="margin-top:4px">' +
      '<div class="fi"><label>集合时间</label><input id="cmdMeet" placeholder="如：20:30" /></div>' +
      '<div class="fi"><label>备注</label><input id="cmdContent" placeholder="补充说明（可选）" /></div>' +
      '</div>' +
      '<div class="row" style="margin-top:8px">' +
      '<span class="chip' + (S.cmd.urgent ? ' on' : '') + '" id="cmdUrgent">紧急标记</span>' +
      '<span style="flex:1"></span>' +
      '<button class="mini" id="cmdPublish" style="background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">发布指令</button>' +
      '</div>' +
      '<div style="margin-top:6px;font-size:12px;color:var(--sub)">集火必须填写集合时间；驻守只填地块即可。</div>' +
      '</div>';
  }

  /* 分段：指令 / 上报 */
  h += '<div class="chips" style="margin:10px 0">' +
    '<span class="chip' + (S.cmd.tab === 'orders' ? ' on' : '') + '" data-cmdtab="orders">指挥指令（' + orders.length + '）</span>' +
    '<span class="chip' + (S.cmd.tab === 'reports' ? ' on' : '') + '" data-cmdtab="reports">战况上报（' + reports.length + '）</span>' +
    '</div>';

  if (S.cmd.tab === 'orders') {
    h += cmdOrdersHtml(orders, canCmd);
  } else {
    h += cmdReportsHtml(reports, canCmd);
  }

  $('view').innerHTML = h;
  cmdBind();
}

function cmdOrdersHtml(orders, canCmd) {
  if (!orders.length) {
    return '<div class="card"><div class="empty">暂无指挥指令</div></div>';
  }
  var h = '';
  orders.forEach(function (o) {
    var unread = !o.read;
    h += '<div class="card"' + (o.urgent ? ' style="border-color:var(--warn)"' : '') + '>' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
      '<b style="font-size:14.5px">' + esc(o.kindText || cmdKindText(o.kind)) + '</b>' +
      (o.urgent ? '<span class="tag" style="color:var(--warn)">紧急</span>' : '') +
      (unread ? '<span class="chip on">未读</span>' : '<span class="chip">已读</span>') +
      '<span style="flex:1"></span>' +
      '<span style="font-size:11.5px;color:var(--sub)">' + esc(o.createdAt || '') + '</span>' +
      '</div>' +
      '<div style="font-weight:700;margin-top:8px;font-size:14px">' + esc(o.title || '(无标题)') + '</div>' +
      (o.content ? '<div style="margin-top:5px;font-size:13px;line-height:1.7">' + esc(o.content) + '</div>' : '') +
      (cmdCoordText(o) ? '<div style="margin-top:6px;font-size:12.5px;color:var(--brandD)">地块：' + esc(cmdCoordText(o)) + '</div>' : '') +
      (o.meetAt ? '<div style="margin-top:4px;font-size:12.5px;color:var(--warn)">集合时间：' + esc(o.meetAt) + '</div>' : '') +
      '<div style="margin-top:8px;font-size:12px;color:var(--sub)">发布人：' + esc(o.createdByName || '-') +
      ' · 已响应 ' + esc(o.responseCount || o.responses || 0) + ' 人</div>';

    /* 成员动作：已读 / 响应 / 前往坐标 */
    if (!canCmd) {
      h += '<div class="row" style="margin-top:8px">' +
        (unread ? '<button class="mini" data-cmdread="' + o.id + '">标记已读</button>' : '') +
        '<button class="mini" data-cmdresp="' + o.id + '">响应</button>' +
        (o.hasCoord ? '<button class="mini" data-cmdgoto="' + o.id + '">前往坐标</button>' : '') +
        '</div>';
    } else {
      h += '<div class="row" style="margin-top:8px">' +
        '<button class="mini" data-cmddel="' + o.id + '">删除</button>' +
        '<button class="mini" data-cmdresp="' + o.id + '">查看响应</button>' +
        '</div>';
    }
    h += '</div>';
  });
  return h;
}

function cmdReportsHtml(reports, canCmd) {
  var h = '';
  /* 类型筛选 */
  h += '<div class="chips" style="margin-bottom:8px">' +
    '<span class="chip' + (!S.cmd.reportType ? ' on' : '') + '" data-cmdtype="">全部</span>' +
    Object.keys(CMD_TYPE_TEXT).map(function (k) {
      return '<span class="chip' + (S.cmd.reportType === k ? ' on' : '') +
        '" data-cmdtype="' + k + '">' + cmdTypeText(k) + '</span>';
    }).join('') + '</div>';

  var list = reports.filter(function (r) {
    return !S.cmd.reportType || r.type === S.cmd.reportType;
  });

  if (!list.length) {
    return h + '<div class="card"><div class="empty">暂无上报</div></div>';
  }

  h += '<div class="card"><b style="font-size:14px">上报战况</b>' +
    '<div class="frm" style="margin-top:10px">' +
    '<div class="fi"><label>类型</label><select id="cmdRepType">' +
    Object.keys(CMD_TYPE_TEXT).map(function (k) {
      return '<option value="' + k + '">' + cmdTypeText(k) + '</option>';
    }).join('') + '</select></div>' +
    '<div class="fi"><label>坐标（可选）</label><input id="cmdRepCoord" placeholder="如：300,400" /></div>' +
    '</div>' +
    '<div class="fi" style="margin-top:4px"><label>说明</label><input id="cmdRepContent" placeholder="描述战况（可选）" /></div>' +
    '<button class="mini" id="cmdRepSend" style="margin-top:10px;background:var(--brand);color:#1a1a1a;border-color:var(--brand);font-weight:700">提交上报</button>' +
    '</div>';

  list.forEach(function (r) {
    h += '<div class="card">' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
      '<b style="font-size:14px">' + esc(r.typeText || cmdTypeText(r.type)) + '</b>' +
      (r.hasReply ? '<span class="chip on">已回复</span>' : '<span class="chip">待回复</span>') +
      '<span style="flex:1"></span>' +
      '<span style="font-size:11.5px;color:var(--sub)">' + esc(r.createdAt || '') + '</span>' +
      '</div>' +
      '<div style="margin-top:6px;font-size:13px;line-height:1.7">' + esc(r.content || '(无说明)') + '</div>' +
      (cmdCoordText(r) ? '<div style="margin-top:5px;font-size:12.5px;color:var(--brandD)">坐标：' + esc(cmdCoordText(r)) + '</div>' : '') +
      '<div style="margin-top:6px;font-size:12px;color:var(--sub)">上报人：' + esc(r.createdByName || '-') + '</div>' +
      (r.hasReply
        ? '<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:var(--surface);font-size:13px">' +
          '指挥回复：' + esc(r.replyContent) +
          (r.replyByName ? '<span style="color:var(--sub);font-size:11.5px"> （' + esc(r.replyByName) + '）</span>' : '') +
          '</div>'
        : '') +
      (canCmd ? '<div class="row" style="margin-top:8px"><button class="mini" data-cmdreply="' + r.id + '">回复</button></div>' : '') +
      '</div>';
  });
  return h;
}

function cmdBind() {
  var canCmd = !!(S.cmd.init && S.cmd.init.canCommand);

  /* 类型筛选 */
  document.querySelectorAll('[data-cmdtype]').forEach(function (el) {
    el.onclick = function () {
      S.cmd.reportType = el.getAttribute('data-cmdtype');
      drawCommand();
    };
  });

  /* 标签切换 */
  document.querySelectorAll('[data-cmdtab]').forEach(function (el) {
    el.onclick = function () {
      S.cmd.tab = el.getAttribute('data-cmdtab');
      drawCommand();
    };
  });

  /* 发布区 */
  var urgent = $('cmdUrgent');
  if (urgent) {
    urgent.onclick = function () {
      S.cmd.urgent = !S.cmd.urgent;
      this.classList.toggle('on', S.cmd.urgent);
    };
  }
  var pub = $('cmdPublish');
  if (pub) {
    pub.onclick = function () {
      var title = ($('cmdTitle') && $('cmdTitle').value) || '';
      var coord = ($('cmdCoord') && $('cmdCoord').value) || '';
      var meet = ($('cmdMeet') && $('cmdMeet').value) || '';
      var content = ($('cmdContent') && $('cmdContent').value) || '';
      var kind = S.cmd.kind || 'notice';
      if (!title && !content) { toast('请填写指挥内容'); return; }
      if (kind === 'focus' && !meet) { toast('集火指令请指定集合时间'); return; }
      pub.disabled = true;
      pPost('/command/orders', {
        kind: kind, title: title, content: content,
        coord: coord, meetAt: meet, urgent: S.cmd.urgent ? 1 : 0,
      }).then(function () {
        toast('指令已发布');
        return pGet('/command/orders', { limit: 100 });
      }).then(function (d) {
        S.cmd.orders = (d && d.orders) || [];
        drawCommand();
      }).catch(function (e) {
        toast('发布失败：' + e.message);
        pub.disabled = false;
      });
    };
  }

  /* 标记已读 */
  document.querySelectorAll('[data-cmdread]').forEach(function (el) {
    el.onclick = function () {
      var id = el.getAttribute('data-cmdread');
      pPost('/command/orders/' + id + '/read', {}).then(function () {
        return pGet('/command/orders', { limit: 100 });
      }).then(function (d) {
        S.cmd.orders = (d && d.orders) || [];
        drawCommand();
      }).catch(function (e) { toast('操作失败：' + e.message); });
    };
  });

  /* 响应 */
  document.querySelectorAll('[data-cmdresp]').forEach(function (el) {
    el.onclick = function () {
      var id = el.getAttribute('data-cmdresp');
      if (canCmd) {
        pGet('/command/orders/' + id + '/responses').then(function (d) {
          var list = (d && d.responses) || [];
          var h = '<div class="card"><b style="font-size:14px">响应明细</b>';
          if (!list.length) h += '<div class="empty" style="margin-top:8px">还没有人响应</div>';
          list.forEach(function (r) {
            h += '<div class="kv"><span>' + esc(r.userName || r.name || '-') + '</span><b>' +
              esc(r.note || r.action || '') + '</b></div>';
          });
          h += '<button class="mini" id="cmdRespClose" style="margin-top:10px">关闭</button></div>';
          $('view').innerHTML = h;
          var c = $('cmdRespClose');
          if (c) c.onclick = drawCommand;
        }).catch(function (e) { toast('读取失败：' + e.message); });
        return;
      }
      var note = prompt('响应内容（可留空）', '');
      if (note === null) return;
      pPost('/command/orders/' + id + '/respond', {
        action: 'respond', note: String(note || '').trim(),
      }).then(function () {
        toast('已响应');
        return pGet('/command/orders', { limit: 100 });
      }).then(function (d) {
        S.cmd.orders = (d && d.orders) || [];
        drawCommand();
      }).catch(function (e) { toast('响应失败：' + e.message); });
    };
  });

  /* 前往坐标：记一次 goto 响应 → 服务端会把 command.goto 推给
     「点按钮那个玩家」自己电脑上的数据端，由它在模拟器上执行
     「打开地图 → 点放大镜 → 填 X/Y → 点跳转」。
     手机上够不到 PC 的数据端，所以额外把坐标复制一份兜底。 */
  document.querySelectorAll('[data-cmdgoto]').forEach(function (el) {
    el.onclick = function () {
      var id = el.getAttribute('data-cmdgoto');
      var o = null;
      (S.cmd.orders || []).forEach(function (x) { if (String(x.id) === String(id)) o = x; });
      if (!o) return;
      var x = o.xCoord, y = o.yCoord;
      if (x === null || x === undefined || y === null || y === undefined) {
        toast('该指令没有坐标');
        return;
      }
      var text = 'X' + x + ' Y' + y;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text);
        }
      } catch (e) { /* 部分 WebView 无剪贴板权限，忽略 */ }
      pPost('/command/orders/' + id + '/respond', {
        action: 'goto', note: text,
      }).then(function () {
        toast('已发出跳转指令（X ' + x + ' / Y ' + y + '）。'
          + '若你电脑上的数据端在线会自动跳转；坐标也已复制。');
        return pGet('/command/orders', { limit: 100 });
      }).then(function (d) {
        S.cmd.orders = (d && d.orders) || [];
        drawCommand();
      }).catch(function (e) { toast('操作失败：' + e.message); });
    };
  });

  /* 删除指令 */
  document.querySelectorAll('[data-cmddel]').forEach(function (el) {
    el.onclick = function () {
      var id = el.getAttribute('data-cmddel');
      if (!confirm('确定删除这条指令？')) return;
      pDel('/command/orders/' + id).then(function () {
        toast('已删除');
        return pGet('/command/orders', { limit: 100 });
      }).then(function (d) {
        S.cmd.orders = (d && d.orders) || [];
        drawCommand();
      }).catch(function (e) { toast('删除失败：' + e.message); });
    };
  });

  /* 提交上报 */
  var send = $('cmdRepSend');
  if (send) {
    send.onclick = function () {
      var type = ($('cmdRepType') && $('cmdRepType').value) || 'other';
      var coord = ($('cmdRepCoord') && $('cmdRepCoord').value) || '';
      var content = ($('cmdRepContent') && $('cmdRepContent').value) || '';
      if (!content && !coord) { toast('请填写坐标或说明'); return; }
      send.disabled = true;
      pPost('/command/reports', { type: type, coord: coord, content: content })
        .then(function () {
          toast('上报已提交');
          return pGet('/command/reports', { limit: 200 });
        }).then(function (d) {
          S.cmd.reports = (d && d.reports) || [];
          drawCommand();
        }).catch(function (e) {
          toast('上报失败：' + e.message);
          send.disabled = false;
        });
    };
  }

  /* 指挥回复 */
  document.querySelectorAll('[data-cmdreply]').forEach(function (el) {
    el.onclick = function () {
      var id = el.getAttribute('data-cmdreply');
      var txt = prompt('回复内容', '');
      if (txt === null || !String(txt).trim()) return;
      pPost('/command/reports/' + id + '/reply', { reply: String(txt).trim() })
        .then(function () {
          toast('已回复');
          return pGet('/command/reports', { limit: 200 });
        }).then(function (d) {
          S.cmd.reports = (d && d.reports) || [];
          drawCommand();
        }).catch(function (e) { toast('回复失败：' + e.message); });
    };
  });
}

/* ---------------------------- 个人数据 ---------------------------- */
function renderMyStats() {
  $('view').innerHTML = '<div id="msBody">' + loadingBox('读取个人数据…') + '</div>';
  pGet('/command/my-stats').then(function (d) {
    var b = $('msBody');
    if (!b) return;
    d = d || {};
    if (d.empty) {
      b.innerHTML = '<div class="card"><div class="empty">' +
        '你还没有绑定同盟，暂无个人数据。<br>请在网页端绑定同盟后再看。</div></div>';
      return;
    }
    var st = d.stats || {};
    var cfg = d.config || {};
    var h = '<div class="card"><b style="font-size:15px">' + esc(d.name || '') + '</b>' +
      '<span class="tag net" style="margin-left:8px">' + esc(d.allianceName || '-') + '</span>' +
      '<div style="margin-top:6px;font-size:12px;color:var(--sub)">赛季起点：' + esc(d.seasonStart || '未设置') + '</div></div>';

    h += '<div class="card"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
      cmdStatTile('本赛季武勋', st.wu, '点') +
      cmdStatTile('赛季翻地', st.flipped, '块') +
      cmdStatTile('赛季攻城', st.siege, '次') +
      cmdStatTile('本赛季积分', st.score, '分') +
      '</div></div>';

    h += '<div class="card"><b style="font-size:14px">赛季概览</b>' +
      '<div style="margin-top:8px;font-size:13px;line-height:1.9">' +
      '积分排名：第 ' + esc(st.rank || '-') + ' 名 / 共 ' + esc(st.memberCount || '-') + ' 人<br>' +
      '铺路任务数：' + esc(st.road || 0) + ' 条<br>' +
      '积分算法：翻地 × ' + esc(cfg.flipScore) + ' + 武勋 ÷ 10000 × ' + esc(cfg.wuScore) +
      '</div></div>';

    var top = d.top || [];
    h += '<div class="card"><b style="font-size:14px">同盟积分榜</b>' +
      '<div style="margin-top:8px">';
    if (!top.length) {
      h += '<div class="empty">暂无排行数据</div>';
    } else {
      top.forEach(function (r, i) {
        var mine = d.name && r.name === d.name;
        h += '<div class="kv"' + (mine ? ' style="background:var(--brandL);border-radius:6px"' : '') + '>' +
          '<span>' + esc(i + 1) + '. ' + esc(r.name || '-') + '</span>' +
          '<b>' + esc(r.score === null || r.score === undefined ? '—' : r.score) +
          ' 分</b></div>';
      });
    }
    h += '</div></div>';
    b.innerHTML = h;
  }).catch(function (e) {
    var b = $('msBody');
    if (!b) return;
    if (cmdIsGate(e)) {
      var gi = cmdGateInfo(e);
      b.innerHTML = cmdGateBox(gi.needTier, gi.tier, gi.tierLabel, '个人数据');
    } else if (Number(e.status) === 400) {
      b.innerHTML = '<div class="card"><div class="empty">' +
        esc(e.message || '你还没有绑定同盟') +
        '<br>请在网页端「个人资料」里绑定同盟后再查看个人数据。</div></div>';
    } else {
      b.innerHTML = errBox('个人数据加载失败：' + e.message);
    }
  });
}

function cmdStatTile(label, value, unit) {
  var v = (value === null || value === undefined) ? '—' : value;
  return '<div style="flex:1;min-width:120px;padding:12px;border-radius:10px;background:var(--surface);text-align:center">' +
    '<div style="font-size:11.5px;color:var(--sub)">' + esc(label) + '</div>' +
    '<div style="font-size:20px;font-weight:700;margin-top:4px">' + esc(v) +
    '<span style="font-size:11.5px;color:var(--sub);font-weight:400"> ' + esc(unit || '') + '</span></div>' +
    '</div>';
}

/* ---------------------------- 逻辑编辑器 ----------------------------
 * 与网页端 logic-editor.js 同一套接口（/api/platform/automation/*）：
 *   1) API Key 管理 —— 给自动化客户端签发凭证（生成 / 撤销）
 *   2) 日志窗口     —— 自动化客户端上报的运行日志
 *   3) 底层编辑器   —— 个人定制的自动化文档（可保存 / 恢复站长默认）
 * 权限：仅「执世」等级（level ≥ 3）与站长可见。
 */
var LE = { allowed: null, keys: [], logs: [], base: null, isSiteAdmin: false };

function leReq(method, path, body, t) {
  if (method === 'GET') return pGet('/automation' + path, body, t || 30);
  if (method === 'DELETE') return pDel('/automation' + path, null, t || 30);
  if (method === 'PUT') return pPut('/automation' + path, body, t || 30);
  return pPost('/automation' + path, body, t || 30);
}

function renderLogicEditor() {
  $('view').innerHTML = '<div id="leBody">' + loadingBox('检查权限…') + '</div>';
  leReq('GET', '/status').then(function (st) {
    LE.allowed = !!st.allowed;
    LE.isSiteAdmin = !!st.isSiteAdmin;
    leDraw();
    if (LE.allowed) { leLoadKeys(); leLoadLogs(); leLoadBase(); }
  }).catch(function (e) {
    var b = $('leBody');
    if (b) b.innerHTML = errBox('加载失败：' + e.message);
  });
}

function leDraw() {
  var b = $('leBody'); if (!b) return;
  var h = '';
  if (!LE.allowed) {
    h += '<div class="card"><div class="empty">逻辑编辑器仅对<b>「执世」及以上等级</b>开放。<br>' +
      '升级会员后可在这里给自动化客户端签发 API Key、查看运行日志、定制底层文档。</div></div>';
    $('view').innerHTML = h;
    return;
  }
  // ── API Key ──
  h += '<div class="card"><div class="row"><b style="font-size:14px">API Key</b>' +
    '<span style="flex:1"></span><button class="mini" id="leKeyNew">生成新 Key</button></div>' +
    '<div class="hint">给自动化客户端签发连接本站的凭证（获取 + 上传数据）。Key 只在生成时完整显示一次，请立即复制保存。</div>' +
    '<div id="leKeys" style="margin-top:6px">' + loadingBox('读取 Key…') + '</div></div>';
  // ── 日志窗口 ──
  h += '<div class="card"><div class="row"><b style="font-size:14px">运行日志</b>' +
    '<span style="flex:1"></span><button class="mini" id="leLogRefresh">刷新</button>' +
    '<button class="mini" id="leLogClear">清空</button></div>' +
    '<div class="hint tiny">自动化客户端用 <b>POST /api/platform/automation/ext/logs</b> 上报，这里实时可看。</div>' +
    '<div id="leLogs" style="margin-top:6px"></div></div>';
  // ── 底层编辑器 ──
  h += '<div class="card"><div class="row"><b style="font-size:14px">底层编辑器</b></div>' +
    '<div class="hint">站长上传默认文档；你可以定制成自己的（只对自己生效），也能导出。</div>' +
    '<div class="frm" style="margin-top:6px">' +
    '<div class="fi"><label>标题</label><input id="leBaseTitle" /></div>' +
    '<div class="fi"><label>内容</label><textarea id="leBaseText" rows="9" style="width:100%;padding:8px;border-radius:9px;font-size:12px;font-family:monospace"></textarea></div>' +
    '</div>' +
    '<div class="meta" id="leBaseMeta"></div>' +
    '<div class="row" style="gap:8px;margin-top:8px">' +
    '<button class="mini" id="leBaseSave">保存</button>' +
    '<button class="mini" id="leBaseReset">恢复站长默认</button>' +
    '<button class="mini" id="leBaseExport">导出 .md</button></div></div>';
  $('view').innerHTML = h;

  $('leKeyNew').onclick = function () {
    var name = prompt('给这把 Key 起个名字（例如「家里那台自动化客户端」）：', '自动化客户端');
    if (name === null) return;
    $('leKeyNew').disabled = true;
    leReq('POST', '/keys', { name: name }, 30).then(function (d) {
      leShowFreshKey((d && d.key) || '');
      leLoadKeys();
    }).catch(function (e) { toast(e.message || String(e)); })
      .then(function () { var el = $('leKeyNew'); if (el) el.disabled = false; });
  };
  $('leLogRefresh').onclick = leLoadLogs;
  $('leLogClear').onclick = function () {
    if (!confirm('清空日志窗口里的全部日志？')) return;
    leReq('POST', '/logs/clear').then(function () { LE.logs = []; leDrawLogs(); toast('已清空'); })
      .catch(function (e) { toast(e.message || String(e)); });
  };
  $('leBaseSave').onclick = function () {
    leReq('PUT', '/base', {
      title: ($('leBaseTitle').value || '').trim(),
      content: $('leBaseText').value || ''
    }, 40).then(function () { toast('已保存'); leLoadBase(); })
      .catch(function (e) { toast('保存失败：' + (e.message || e)); });
  };
  $('leBaseReset').onclick = function () {
    if (!confirm('放弃你的定制，恢复站长默认文档？')) return;
    leReq('DELETE', '/base').then(function () { toast('已恢复站长默认'); leLoadBase(); })
      .catch(function (e) { toast(e.message || String(e)); });
  };
  $('leBaseExport').onclick = function () {
    var text = $('leBaseText').value || '';
    var name = (($('leBaseTitle').value || '底层文档').replace(/[\\/:*?"<>|]/g, '_'));
    try {
      var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name + '.md';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
      toast('已导出');
    } catch (e) { toast('导出失败：' + e.message); }
  };
}

function leShowFreshKey(key) {
  var box = $('leKeys'); if (!box) return;
  var tip = document.createElement('div');
  tip.className = 'card';
  tip.style.borderColor = 'var(--warn)';
  tip.innerHTML = '<div class="row"><b>新 Key（只显示这一次）</b></div>' +
    '<div style="font-family:monospace;word-break:break-all;margin:6px 0">' + esc(key) + '</div>' +
    '<button class="mini" id="leCopyKey">复制 Key</button>';
  box.parentNode.insertBefore(tip, box);
  var cp = $('leCopyKey');
  if (cp) cp.onclick = function () {
    copyText(key).then(function (ok) { toast(ok ? '已复制' : '复制失败，请手动选中'); });
  };
}

function leLoadKeys() {
  leReq('GET', '/keys').then(function (d) {
    LE.keys = (d && (d.keys || d.rows)) || [];
    leDrawKeys();
  }).catch(function (e) {
    var el = $('leKeys');
    if (el) el.innerHTML = '<div class="hint">读取失败：' + esc(e.message || e) + '</div>';
  });
}

function leDrawKeys() {
  var el = $('leKeys'); if (!el) return;
  if (!LE.keys.length) { el.innerHTML = '<div class="hint">还没有 Key，点「生成新 Key」创建。</div>'; return; }
  el.innerHTML = LE.keys.map(function (k) {
    return '<div class="trow"><div class="l"><span class="nm">' + esc(k.name || '未命名') + '</span>' +
      '<span class="sub2">' + esc(String(k.createdAt || k.created_at || '').slice(0, 16)) +
      (k.lastUsedAt || k.last_used_at ? ' · 最近使用 ' + esc(String(k.lastUsedAt || k.last_used_at).slice(0, 16)) : ' · 从未使用') + '</span></div>' +
      '<div class="r"><span class="mini" data-lekey="' + esc(k.id) + '" style="color:#e05a4f;font-size:10px">撤销</span></div></div>';
  }).join('');
  el.querySelectorAll('[data-lekey]').forEach(function (x) {
    x.onclick = function () {
      if (!confirm('撤销这把 Key？使用它的客户端会立即失去连接。')) return;
      leReq('DELETE', '/keys/' + x.dataset.lekey).then(function () { toast('已撤销'); leLoadKeys(); })
        .catch(function (e) { toast(e.message || String(e)); });
    };
  });
}

function leLoadLogs() {
  leReq('GET', '/logs', { limit: 200 }).then(function (d) {
    LE.logs = (d && d.logs) || [];
    leDrawLogs();
  }).catch(function (e) {
    var el = $('leLogs');
    if (el) el.innerHTML = '<div class="hint">日志读取失败：' + esc(e.message || e) + '</div>';
  });
}

function leDrawLogs() {
  var el = $('leLogs'); if (!el) return;
  if (!LE.logs.length) { el.innerHTML = '<div class="hint">还没有日志。</div>'; return; }
  var color = { ok: 'var(--winInk,#2e7d32)', warn: '#b8860b', error: '#c62828', info: 'var(--sub)' };
  el.innerHTML = LE.logs.map(function (l) {
    return '<div class="trow"><div class="l"><span class="sub2" style="min-width:70px">' +
      esc(String(l.createdAt || l.created_at || '').slice(5, 16)) + '</span>' +
      '<span class="nm">' + esc(l.message || '') + '</span></div>' +
      '<div class="r"><span style="color:' + (color[l.level] || 'var(--sub)') + ';font-size:10.5px">' + esc(l.level || 'info') + '</span></div></div>';
  }).join('');
}

function leLoadBase() {
  leReq('GET', '/base').then(function (d) {
    LE.base = d || {};
    LE.isSiteAdmin = !!LE.base.isSiteAdmin;
    var t = $('leBaseTitle'), ta = $('leBaseText'), meta = $('leBaseMeta');
    if (t) t.value = LE.base.title || '';
    if (ta) ta.value = LE.base.content || '';
    if (meta) meta.textContent = LE.base.updatedAt
      ? '最后更新：' + esc(String(LE.base.updatedAt).slice(0, 16)) + ' · 来源：' +
        (LE.base.source === 'custom' ? '你的定制' : LE.base.source === 'default' ? '站长默认文档' : '还没有文档')
      : '（空文档，可以直接开始写）';
  }).catch(function (e) {
    var meta = $('leBaseMeta');
    if (meta) meta.textContent = '读取失败：' + (e.message || e);
  });
}
