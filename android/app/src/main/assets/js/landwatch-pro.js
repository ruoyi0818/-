/* landwatch-pro.js — 「悬浮窗显示」独立入口（2026-12-02）
 * ---------------------------------------------------------------------------
 * 为什么单开一页：悬浮窗是点地时最常用的东西，但设置项散在「设置」页里，
 * 而且拆迁/斯巴达/重点战法这些「看什么、不看什么」的规则以前根本没地方改。
 *
 * 页面内容 = 现有设置页的悬浮窗部分（展示方式 / 按需或持续 / 权限 / 识别统计 /
 * 测试通知）+ 查询源 + 过滤开关 + 重点战法标记。
 * 所有开关都落到原生 filesDir/land_opts.json（跨进程给 :tun 里的 LandWatch 读）。
 *
 * 老安装包没有 setLandOverlayOptions 接口：过滤区整体提示「需更新安装包」，
 * 但展示方式/形态照旧可用 —— 不能因为一个新区块把整页弄残。
 */
(function () {
  'use strict';

  var KEY_SKILLS = ['枭雄', '战必断金', '磐阵善守', '反计之策', '一夫当关', '百战无怯', '空城',
    '舍身卫主', '白衣渡江', '名其虚实', '神兵天降', '大赏三军', '避其锋芒', '无心恋战', '垒实迎击'];

  var DEFAULTS = {
    excludeOurs: true, excludeGarrison: true, excludeDemolish: true,
    excludeSparta: true, keySkillsOnly: false, keySkills: KEY_SKILLS.slice()
  };

  function $(id) { return document.getElementById(id); }
  function e(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function has(fn) { return typeof STZB !== 'undefined' && typeof STZB[fn] === 'function'; }
  function toast(msg) { try { window.toast(msg); } catch (x) { /* ignore */ } }

  function readOpts() {
    var o = null;
    if (has('getLandOverlayOptions')) {
      try { o = JSON.parse(STZB.getLandOverlayOptions() || 'null'); } catch (x) { o = null; }
    }
    var out = {};
    Object.keys(DEFAULTS).forEach(function (k) {
      out[k] = (o && typeof o[k] !== 'undefined') ? o[k] : DEFAULTS[k];
    });
    if (!Array.isArray(out.keySkills) || !out.keySkills.length) out.keySkills = KEY_SKILLS.slice();
    return out;
  }

  function saveOpts(patch, msg) {
    if (!has('setLandOverlayOptions')) { toast('当前安装包不支持这些开关，请更新到最新版'); return; }
    var o = readOpts();
    Object.keys(patch || {}).forEach(function (k) { o[k] = patch[k]; });
    try {
      var r = JSON.parse(STZB.setLandOverlayOptions(JSON.stringify(o)) || '{}');
      if (r.ok === false) { toast(r.error || '保存失败'); return; }
      toast(msg || '已保存');
    } catch (x) { toast('保存失败：' + (x.message || x)); }
  }

  function modeNow() {
    try { if (has('getLandPushMode')) return STZB.getLandPushMode() || 'notify'; } catch (x) { }
    return 'notify';
  }
  function displayNow() {
    try { if (has('getLandPushDisplay')) return STZB.getLandPushDisplay() || 'auto'; } catch (x) { }
    return 'auto';
  }
  function sourceNow() {
    try { if (has('getLandPushSource')) return STZB.getLandPushSource() || 'alliance'; } catch (x) { }
    return 'alliance';
  }

  function modeText(m, d) {
    if (m === 'off') return '已关闭：点地不提醒';
    if (m !== 'overlay') return '系统通知：点地后弹通知栏（无队伍不打扰）';
    return d === 'pin' ? '系统悬浮窗 · 持续显示：常驻小窗，点地后原地更新'
      : '系统悬浮窗 · 按需弹出：点地后弹卡片，约 9 秒自动收起';
  }

  function diagText() {
    try {
      if (!has('landStats')) return '';
      var d = JSON.parse(STZB.landStats() || '{}');
      var modes = d.modes || {}, hits = d.hits || {};
      var frames = Number(d.upFrames || 0), cand = Number(modes.click || 0), hit = Number(hits.click || 0);
      var pushN = (d.pushed == null ? '' : (' · 已弹出 ' + d.pushed + ' 次'));
      var ov = '';
      if (has('landOverlayStat')) {
        var o = JSON.parse(STZB.landOverlayStat() || '{}');
        if (o.at) {
          var t = new Date(Number(o.at) * 1000), p2 = function (n) { return String(n).padStart(2, '0'); };
          ov = ' · 悬浮窗更新 ' + p2(t.getHours()) + ':' + p2(t.getMinutes()) + ':' + p2(t.getSeconds()) + ' (' + o.x + ',' + o.y + ')';
        } else {
          ov = o.alive ? ' · 悬浮窗待命中（还没画过）' : ' · 悬浮窗未打开';
        }
      }
      return '上行 ' + frames + ' 包 · 识别点地 ' + cand + ' 次 · 有队伍 ' + hit + ' 次' + pushN + ov;
    } catch (x) { return ''; }
  }

  function swRow(opt, name, desc) {
    var o = readOpts();
    var on = !!o[opt];
    return '<div class="card tight" style="margin-top:6px">' +
      '<div class="row"><b style="font-size:13px">' + e(name) + '</b><span style="flex:1"></span>' +
      '<span class="chip' + (on ? ' on' : '') + '" data-sw="' + opt + '">' + (on ? '已开启' : '已关闭') + '</span></div>' +
      '<div class="hint" style="margin-top:2px">' + desc + '</div></div>';
  }

  function render() {
    var view = $('view');
    if (!view) return;
    var m = modeNow(), d = displayNow(), src = sourceNow();
    var o = readOpts();
    var canOpts = has('setLandOverlayOptions');
    var granted = true;
    if (has('getOverlayGranted')) { try { granted = !!STZB.getOverlayGranted(); } catch (x) { granted = true; } }

    var keyChips = KEY_SKILLS.map(function (k) { return '<span class="chip" style="font-size:11px">' + e(k) + '</span>'; }).join(' ');

    view.innerHTML =
      '<div class="subt">点地提醒</div>' +
      '<div class="card tight">' +
        '<div class="kv"><span>展示方式</span><b>' + e(modeText(m, d)) + '</b></div>' +
        '<div class="kv"><span>悬浮窗权限</span><b id="lwPerm">' + (granted ? '已授权' : '未授权（会退回系统通知）') + '</b></div>' +
        '<div class="kv"><span>查询源</span><b>' + (src === 'personal' ? '个人：只用本机抓的队伍' : '同盟：本机优先 + 服务端补全') + '</b></div>' +
        '<div class="kv" style="align-items:flex-start"><span>识别统计</span><b id="lwDiag" style="font-weight:500;text-align:right;line-height:1.5">' + e(diagText()) + '</b></div>' +
      '</div>' +
      '<div class="row" style="gap:8px;margin-top:8px">' +
        '<button id="lwModeOff" class="bigbtn ' + (m === 'off' ? 'start' : 'ghost') + '" style="flex:1;margin:0">关闭</button>' +
        '<button id="lwModeNotify" class="bigbtn ' + (m === 'notify' ? 'start' : 'ghost') + '" style="flex:1;margin:0">系统通知</button>' +
        '<button id="lwModeOverlay" class="bigbtn ' + (m === 'overlay' ? 'start' : 'ghost') + '" style="flex:1;margin:0">悬浮窗</button>' +
      '</div>' +
      '<div id="lwDispRow" style="margin-top:8px;' + (m === 'overlay' ? '' : 'display:none') + '">' +
        '<div class="row" style="gap:8px">' +
          '<button id="lwDispAuto" class="bigbtn ' + (d === 'auto' ? 'start' : 'ghost') + '" style="flex:1;margin:0">按需弹出</button>' +
          '<button id="lwDispPin" class="bigbtn ' + (d === 'pin' ? 'start' : 'ghost') + '" style="flex:1;margin:0">持续显示</button>' +
        '</div>' +
        '<div class="hint" style="margin-top:6px">按需弹出：点地才出现，约 9 秒自动收起。持续显示：常驻小窗，点地后原地更新，可拖动、可拉大小。</div>' +
      '</div>' +
      '<button id="lwPermGrant" class="bigbtn ghost" style="width:100%;margin-top:8px;' + (m === 'overlay' && !granted ? '' : 'display:none') + '">去授权悬浮窗</button>' +
      '<button id="lwTest" class="bigbtn ghost" style="width:100%;margin-top:8px">发一条测试通知</button>' +

      '<div class="subt">查询源</div>' +
      '<div class="hint">个人：只用这台手机抓到的东西（不掺同盟里别人抓的队伍）。同盟：本机优先，缺的从服务端补全。</div>' +
      '<div class="row" style="gap:8px">' +
        '<button id="lwSrcPersonal" class="bigbtn ' + (src === 'personal' ? 'start' : 'ghost') + '" style="flex:1;margin:0">个人模式</button>' +
        '<button id="lwSrcAlliance" class="bigbtn ' + (src === 'alliance' ? 'start' : 'ghost') + '" style="flex:1;margin:0">同盟模式</button>' +
      '</div>' +

      '<div class="subt">显示什么</div>' +
      (canOpts ? '' : '<div class="card tight"><div class="meta">当前安装包版本较旧，过滤开关需要更新安装包后生效；下面的展示方式仍然可用。</div></div>') +
      swRow('excludeDemolish', '过滤拆迁队', '带 冲车 / 云梯 / 投石轰击 / 陷阵营 / 土垒督战，或队伍等级 1~29 —— 判为拆迁，不显示。') +
      swRow('excludeSparta', '过滤斯巴达', '不满三个人的队伍（兵种只报两个）判为斯巴达，不显示。') +
      swRow('excludeOurs', '隐藏我方队伍', '只关心敌方动向时打开；关掉后我方队伍也会列出来。') +
      swRow('excludeGarrison', '过滤守军', '按守军标准（兵力/阵容/等级档位、驻守据点含四星）剔除守军。查询源选「同盟」时由服务端判定；选「个人」时只有本机数据，判不了守军（这一项不生效）。') +

      '<div class="subt">重点战法标记</div>' +
      '<div class="card tight">' +
        '<div class="row"><b style="font-size:13px">只显示重点战法</b><span style="flex:1"></span>' +
          '<span class="chip' + (o.keySkillsOnly ? ' on' : '') + '" data-sw="keySkillsOnly">' + (o.keySkillsOnly ? '已开启' : '已关闭') + '</span></div>' +
        '<div class="hint" style="margin-top:2px">开启后，悬浮窗里每个武将只显示下面这些战法，其余战法不显示（提示更干净，重点一眼看到）。</div>' +
        '<div style="margin-top:6px;line-height:2">' + keyChips + '</div>' +
      '</div>' +
      '<button id="lwReset" class="bigbtn ghost" style="width:100%;margin-top:8px">恢复默认（全过滤开、不限重点战法）</button>' +
      '<div class="hint">设置只影响这台手机；改完立即生效，不用重启。' +
        '「已弹出 N 次」在涨、悬浮窗却没画面 → 多半是系统悬浮窗权限没给。</div>';

    bind(m, d, src);
    startDiag();
  }

  function bind(m, d, src) {
    function chooseMode(v, msg) {
      try {
        var r = JSON.parse((STZB.setLandPushMode(v) || '{}'));
        if (r.ok === false) { toast('设置失败'); return; }
        toast(msg); render();
      } catch (x) { toast('设置失败：' + (x.message || x)); }
    }
    function chooseDisplay(v, msg) {
      try {
        JSON.parse((STZB.setLandPushDisplay(v) || '{}'));
        toast(msg); render();
      } catch (x) { toast('设置失败：' + (x.message || x)); }
    }
    var b;
    if ((b = $('lwModeOff'))) b.onclick = function () { chooseMode('off', '已关闭点地提醒'); };
    if ((b = $('lwModeNotify'))) b.onclick = function () { chooseMode('notify', '已切换为系统通知'); };
    if ((b = $('lwModeOverlay'))) b.onclick = function () { chooseMode('overlay', '已切换为悬浮窗，按提示授权后生效'); };
    if ((b = $('lwDispAuto'))) b.onclick = function () { chooseDisplay('auto', '悬浮窗改为按需弹出'); };
    if ((b = $('lwDispPin'))) b.onclick = function () { chooseDisplay('pin', '悬浮窗改为持续显示（可拖动、可拉大小）'); };
    if ((b = $('lwPermGrant'))) b.onclick = function () {
      try { STZB.openOverlaySettings(); toast('在系统设置里允许「显示在其他应用上层」，回来就生效'); }
      catch (x) { toast('打不开授权页：' + (x.message || x)); }
    };
    if ((b = $('lwTest'))) b.onclick = function () {
      try {
        var r = JSON.parse(STZB.landNotifyTest() || '{}');
        toast(r.ok ? '已发送测试通知' : ('发送失败：' + (r.error || '请检查通知权限')));
      } catch (x) { toast('发送失败：' + (x.message || x)); }
    };
    if ((b = $('lwSrcPersonal'))) b.onclick = function () {
      try { STZB.setLandPushSource('personal'); toast('已切换为个人模式：只用本机抓的队伍'); render(); }
      catch (x) { toast('设置失败：' + (x.message || x)); }
    };
    if ((b = $('lwSrcAlliance'))) b.onclick = function () {
      try { STZB.setLandPushSource('alliance'); toast('已切换为同盟模式：本机优先 + 服务端补全'); render(); }
      catch (x) { toast('设置失败：' + (x.message || x)); }
    };
    if ((b = $('lwReset'))) b.onclick = function () {
      saveOpts({
        excludeOurs: DEFAULTS.excludeOurs, excludeGarrison: DEFAULTS.excludeGarrison,
        excludeDemolish: DEFAULTS.excludeDemolish, excludeSparta: DEFAULTS.excludeSparta,
        keySkillsOnly: DEFAULTS.keySkillsOnly, keySkills: KEY_SKILLS.slice()
      }, '已恢复默认');
      render();
    };
    var box = $('view');
    if (box) {
      box.querySelectorAll('[data-sw]').forEach(function (el) {
        el.onclick = function () {
          var k = el.getAttribute('data-sw');
          var patch = {};
          patch[k] = !readOpts()[k];
          saveOpts(patch, patch[k] ? '已开启' : '已关闭');
          render();
        };
      });
    }
  }

  var diagTimer = null;
  function startDiag() {
    stopDiag();
    diagTimer = setInterval(function () {
      var el = $('lwDiag');
      if (!el) { stopDiag(); return; }
      el.textContent = diagText() || '暂无数据：点地后回到这里再看';
    }, 3000);
  }
  function stopDiag() {
    if (diagTimer) { clearInterval(diagTimer); diagTimer = null; }
  }

  window.LandWatchPro = { render: render, stop: stopDiag, KEY_SKILLS: KEY_SKILLS };
})();
