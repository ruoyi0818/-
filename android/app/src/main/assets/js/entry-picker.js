/* entry-picker.js — 自定义功能入口（安卓端）
 * 与网页端同规则：首次进入弹一次（每设备一次），勾选的入口显示在工具页；
 * 取消的不显示；设置里可重开。与服务端权限裁剪 entryAllowed() 叠加。
 * 存储：stzb.entryHidden = [navKey,...]，stzb.entryPicked = '1'
 */
(function () {
  'use strict';
  if (window.EntryPicker) return;
  var KEY_HIDDEN = 'stzb.entryHidden';
  var KEY_SEEN = 'stzb.entryPicked';
  // 主页/设置/服务环境不可隐藏，避免把用户锁死在工具页
  var LOCK = ['overview', 'settings', 'service'];
  var h = [];

  function get() {
    try { var a = JSON.parse(localStorage.getItem(KEY_HIDDEN) || '[]'); h = Array.isArray(a) ? a : []; } catch (e) { h = []; }
  }
  function save(list) {
    h = list || [];
    try { localStorage.setItem(KEY_HIDDEN, JSON.stringify(h)); localStorage.setItem(KEY_SEEN, '1'); } catch (e) {}
    try { if (typeof renderTools === 'function') renderTools(); } catch (e) {}
  }
  function allowed(nav) {
    if (!nav || LOCK.indexOf(nav) >= 0) return true;
    /* 【2026-12-10 修复】原来这里反向调用 entryAllowed(nav)，而 entryAllowed 又调
       EntryPicker.allowed() —— 无限递归爆栈（被 try/catch 吞掉才没崩，还拖慢渲染）。
       allowed 只负责「本机隐藏偏好」这一件事，权限裁剪是 entryAllowed 里其余部分的职责，
       绝不能在这里回 call，否则循环。 */
    return h.indexOf(nav) < 0;
  }
  function allItems() {
    try { return (typeof NAV_ITEMS !== 'undefined' && Array.isArray(NAV_ITEMS)) ? NAV_ITEMS : []; } catch (e) { return []; }
  }
  function nameOf(it) { return it[1] || it[0] || ''; }

  function open(force) {
    var all = allItems().filter(function (it) {
      if (it[0] === 'g' || !it[0]) return false;           // 分组标题
      if (LOCK.indexOf(it[0]) >= 0) return false;          // 锁定的不列
      /* 【2026-12-10 修复】skipHidden=true：只按权限裁剪候选项，不看本机隐藏偏好。
         原来用 entryAllowed(it[0])（默认会查隐藏偏好），导致已关闭的入口被判为
         「不允许」直接从弹窗消失 —— 关掉后再想打开只能全选重调。现在关掉的入口
         照常列出、显示为未勾选，随时可重新勾上。 */
      try { if (typeof entryAllowed === 'function' && !entryAllowed(it[0], true)) return false; } catch (e) {}
      return true;
    });
    if (!all.length) return;
    var mask = document.createElement('div');
    mask.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(6,18,12,.55);display:flex;align-items:center;justify-content:center;padding:14px';
    var grid = all.map(function (it) {
      var on = h.indexOf(it[0]) < 0;
      return '<label style="display:flex;align-items:center;gap:7px;padding:9px 8px;border:1px solid var(--line,#dceae2);border-radius:9px;font-size:12.5px;cursor:pointer;background:var(--card,#fff)">' +
        '<input type="checkbox" data-nav="' + it[0] + '"' + (on ? ' checked' : '') + ' style="accent-color:#5fbf95">' +
        '<span>' + nameOf(it) + '</span></label>';
    }).join('');
    mask.innerHTML = '<div style="width:min(96vw,520px);max-height:86vh;overflow:auto;background:var(--card,#fff);color:var(--ink,#0f1c17);border-radius:16px;padding:18px">' +
      '<div style="font-size:16px;font-weight:700;margin-bottom:4px">选择你要用的功能</div>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:12px">取消勾选的入口不在工具页显示；概览和设置始终保留。之后可在「设置 → 自定义入口」重新调整。</div>' +
      '<div id="epGrid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(112px,1fr));gap:7px">' + grid + '</div>' +
      '<div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap">' +
      '<button id="epSave" style="flex:1;padding:11px;border:0;border-radius:10px;background:#5fbf95;color:#06251a;font-weight:700;font-size:13px">保存</button>' +
      '<button id="epAll" style="padding:11px 12px;border:1px solid var(--line,#dceae2);border-radius:10px;background:transparent;font-size:12px">全选</button>' +
      (force ? '' : '<button id="epCancel" style="padding:11px 12px;border:1px solid var(--line,#dceae2);border-radius:10px;background:transparent;font-size:12px">关闭</button>') +
      '</div></div>';
    document.body.appendChild(mask);
    mask.querySelector('#epAll').onclick = function () {
      mask.querySelectorAll('[data-nav]').forEach(function (c) { c.checked = true; });
    };
    var cancel = mask.querySelector('#epCancel');
    if (cancel) cancel.onclick = function () { mask.remove(); };
    mask.querySelector('#epSave').onclick = function () {
      var off = [];
      mask.querySelectorAll('[data-nav]').forEach(function (c) { if (!c.checked) off.push(c.getAttribute('data-nav')); });
      save(off);
      mask.remove();
      try { window.Vision && window.Vision.toast && window.Vision.toast('入口已更新'); } catch (e) {}
    };
  }

  function firstRun() {
    var seen = false;
    try { seen = localStorage.getItem(KEY_SEEN) === '1'; } catch (e) {}
    if (seen) return;
    setTimeout(function () {
      var s2 = false;
      try { s2 = localStorage.getItem(KEY_SEEN) === '1'; } catch (e) {}
      if (!s2) open(true);
    }, 1000);
  }

  get();
  window.EntryPicker = { open: open, save: save, allowed: allowed, hidden: function () { return h.slice(); } };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', firstRun);
  else firstRun();
})();
