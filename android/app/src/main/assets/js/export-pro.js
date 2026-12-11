/* export-pro.js — 全端页面导出 Excel（安卓端，2026-12-02）
 * ---------------------------------------------------------------------------
 * 网页端早就有 exporter.js（扫当前页的 table 导 xlsx），安卓端一直没有，
 * 于是「战报 / 成员 / 考勤 / 攻城 / 队伍查询…」在手机上只能看不能存。
 *
 * 这里做一个全局导出按钮（右下角，只在功能详情页出现），点一下把当前 #view 里的
 * 数据按三类依次收集，能收多少收多少，一个工作簿多个 sheet：
 *   ① 表格（有 thead 的 table）→ 原样行列
 *   ② 键值卡（.kv）→ 区块 / 字段 / 值
 *   ③ 都没有时兜底：整页文本按行导出（至少能存下当时看到的名单/日志）
 *
 * 保存走原生 saveFile(base64) → App 外部文件目录，避开 WebView 不支持 Blob 下载的坑。
 * 没有 xlsx 库（老安装包）时自动退成 CSV，功能不丢。
 */
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }
  function q(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function txt(el) { return String((el && (el.innerText || el.textContent)) || '').replace(/\s+/g, ' ').trim(); }
  function visible(el) {
    try {
      var st = window.getComputedStyle(el);
      return st && st.display !== 'none' && st.visibility !== 'hidden';
    } catch (e) { return true; }
  }
  function stamp() {
    var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }
  function safe(s) { return String(s || '导出').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40); }
  function toast(m) { try { window.toast(m); } catch (e) { } }

  function pageTitle() {
    try {
      var d = (window.PAGE_DESC || {})[(window.S && S.view) || ''];
      if (d && d[0]) return d[0];
    } catch (e) { }
    var h = document.querySelector('#pageHead h2');
    return (h && txt(h)) || '数据';
  }

  /** 表格 → [{name, rows}] */
  function tables(host) {
    var out = [];
    q('table', host).forEach(function (t, i) {
      if (!t.querySelector('thead')) return;                 // 布局表不要
      var body = q('tbody tr', t);
      if (!body.length) return;
      var head = q('thead th', t).map(txt);
      var rows = [];
      if (head.some(function (h) { return h; })) rows.push(head);
      body.forEach(function (tr) {
        var cells = Array.prototype.slice.call(tr.children).map(function (td) { return txt(td); });
        if (cells.some(function (c) { return c; })) rows.push(cells);
      });
      var name = '';
      var card = t.closest ? t.closest('.card,.sheet,.panel') : null;
      if (card) {
        var h = card.querySelector('b,.card-title,.subt');
        if (h) name = txt(h);
      }
      out.push({ name: (name || ('表' + (i + 1))), rows: rows });
    });
    return out;
  }

  /** 键值行（.kv）→ 区块/字段/值 */
  function kvRows(host) {
    var list = q('.kv', host).filter(visible);
    if (!list.length) return null;
    var rows = [['区块', '字段', '值']];
    list.forEach(function (kv) {
      var kids = Array.prototype.slice.call(kv.children);
      if (kids.length < 2) return;
      var k = txt(kids[0]);
      var v = kids.slice(1).map(txt).filter(Boolean).join(' ');
      if (!k && !v) return;
      var card = kv.closest ? kv.closest('.card,.sheet') : null;
      var block = '';
      if (card) {
        var b = card.querySelector('b');
        if (b) block = txt(b);
      }
      rows.push([block || '指标', k, v]);
    });
    return rows.length > 1 ? rows : null;
  }

  /** 兜底：整页文本按行 */
  function lineRows(host) {
    var raw = String(host.innerText || host.textContent || '');
    var lines = raw.split(/\n+/).map(function (s) { return s.replace(/\s+/g, ' ').trim(); })
      .filter(function (s) { return s && s.length > 1; });
    if (!lines.length) return null;
    return [['内容']].concat(lines.map(function (s) { return [s]; }));
  }

  function collect() {
    var host = $('view') || document.body;
    var out = tables(host);
    var kv = kvRows(host);
    if (kv) out.push({ name: '指标', rows: kv });
    if (!out.length) {
      var ln = lineRows(host);
      if (ln) out.push({ name: '数据', rows: ln });
    }
    return out;
  }

  /* ---------- 保存 ---------- */
  function saveBlobBase64(b64, name) {
    try {
      if (typeof STZB === 'undefined' || !STZB.saveFile) return '';
      return String(STZB.saveFile(b64, name) || '');
    } catch (e) { return ''; }
  }

  function toCsv(sheets) {
    var lines = [];
    sheets.forEach(function (s, si) {
      if (si) lines.push('');
      lines.push('### ' + s.name);
      s.rows.forEach(function (r) {
        lines.push(r.map(function (c) {
          var v = String(c == null ? '' : c);
          return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
        }).join(','));
      });
    });
    return '\ufeff' + lines.join('\r\n');
  }

  function b64utf8(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function exportPageExcel() {
    var sheets = collect();
    if (!sheets.length) { toast('本页没有可导出的数据（先查询/加载出内容再导）'); return false; }
    var title = safe(pageTitle());
    var fname = title + '-' + stamp();

    if (window.XLSX && XLSX.utils) {
      try {
        var wb = XLSX.utils.book_new();
        var used = {};
        sheets.forEach(function (s, i) {
          var nm = String(s.name || ('表' + (i + 1))).replace(/[\\\/\?\*\[\]:]/g, '').slice(0, 28) || ('表' + (i + 1));
          var n = 1, base = nm;
          while (used[nm]) { nm = base.slice(0, 25) + '_' + n; n++; }
          used[nm] = 1;
          XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.rows), nm);
        });
        var b64 = XLSX.write(wb, { bookType: 'xlsx', type: 'base64' });
        var path = saveBlobBase64(b64, fname + '.xlsx');
        if (path) { toast('已导出：' + path); return true; }
        // 没有原生保存能力（浏览器调试）：退回浏览器下载
        XLSX.writeFile(wb, fname + '.xlsx');
        toast('已导出 ' + sheets.length + ' 张表');
        return true;
      } catch (e) {
        console.warn('[导出] xlsx 失败，改 CSV', e);
      }
    }
    var csvPath = saveBlobBase64(b64utf8(toCsv(sheets)), fname + '.csv');
    if (csvPath) { toast('已导出 CSV（表格组件未加载）：' + csvPath); return true; }
    toast('导出失败：当前安装包不支持保存文件');
    return false;
  }

  /* ---------- 全局按钮 ---------- */
  var btn = null;
  function ensureBtn() {
    if (btn) return btn;
    btn = document.createElement('button');
    btn.id = 'pageExportBtn';
    btn.type = 'button';
    btn.textContent = '导出';
    btn.style.cssText = 'position:fixed;right:14px;bottom:78px;z-index:9000;' +
      'padding:9px 14px;border-radius:999px;border:1px solid var(--brand,#1f7a5a);' +
      'background:var(--brand,#1f7a5a);color:#fff;font-size:13px;font-weight:600;' +
      'box-shadow:0 4px 14px rgba(0,0,0,.22);display:none';
    btn.onclick = function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      exportPageExcel();
    };
    document.body.appendChild(btn);
    return btn;
  }

  /** 只在功能详情页显示：主页/工具页没有「本页数据」的概念 */
  function sync() {
    var b = ensureBtn();
    var show = false;
    try {
      show = document.body.classList.contains('detail') && (window.S && S.view && S.view !== 'overview');
    } catch (e) { show = false; }
    b.style.display = show ? '' : 'none';
  }

  function mount() {
    ensureBtn();
    sync();
    try {
      new MutationObserver(sync).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    } catch (e) { }
    // 页面切换（#view 内容重建）后按钮位置不变，只需保证可见性
    setInterval(sync, 1200);
  }

  window.ExportPro = { mount: mount, export: exportPageExcel, collect: collect };
})();
