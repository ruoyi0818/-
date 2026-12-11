/* auto-sync.js — 本机库「自动拉取」+ 本机内核启用（2026-12-01）
 * =========================================================================
 * 背景：手机上「同步同盟数据」页原来是纯手动 —— 点一次开始同步，全量 bootstrap
 * 搬几万条战报，然后就没有然后了；之后云端新增的战报不会再落到本机库，
 * 于是「本机库 + 战报查询/考勤/成员」这些要读本机的页面一直是旧数据。
 *
 * 这个模块补三件事：
 *   ① 自动拉取：按固定间隔只跑「增量 pull」（sync_seq 水位，几十到几百条），
 *      不再重跑全量；只在页面可见、已登录、有本机内核时执行，失败静默重试。
 *   ② 水位与记账沿用 pages.js 的 alsState/alsSave（同一个 stzbAllySync:<aid>），
 *      手动同步和自动拉取不会各记一套、互相覆盖。
 *   ③ 本机内核启用：站点模式下 __localIngest 不存在（brain.js 只在 local 模式启内核），
 *      同步页以前只能显示「本机库未就绪」死路 —— 这里给一键切到 local 并重载。
 * ========================================================================= */
(function () {
  var KEY = 'stzb.autoSync.v1';
  var DEF = { on: true, minutes: 30, lastAt: 0, lastRows: 0, lastErr: '', lastAid: 0 };
  var RUN = { busy: false, timer: null };

  function cfg() {
    try {
      var o = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
      return Object.assign({}, DEF, o);
    } catch (e) { return Object.assign({}, DEF); }
  }
  function saveCfg(o) {
    try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) { }
  }

  function kernelReady() { return typeof window.__localIngest === 'function'; }
  function loggedIn() {
    try { var st = statusOf(); return !!(st && st.serverUrl && st.token); } catch (e) { return false; }
  }
  function visible() {
    try { return document.visibilityState !== 'hidden'; } catch (e) { return true; }
  }

  /** 当前账号的同盟 ID：优先用已经缓存的 CF（client/features），没有就问一次 */
  function currentAid() {
    try { if (typeof CF !== 'undefined' && CF && CF.allianceId) return Promise.resolve(Number(CF.allianceId) || 0); } catch (e) { }
    return alsRemote('GET', '/api/platform/client/features', null, null, 30)
      .then(function (d) { return Number((d && d.allianceId) || 0); })
      .catch(function () { return 0; });
  }

  /** 只跑增量：按 sync_seq 补新增/改动的行；不跑 bootstrap 全量。
   *  返回 {n, err}：写入失败时绝不能推进水位，否则这段数据永远拉不到。 */
  function pullTable(tb, aid, saved) {
    var st0 = saved.tables[tb.t] || {};
    var since = Number(st0.since || 0);
    if (!since) return Promise.resolve({ n: 0, err: '' });   // 还没做过全量：留给手动同步
    return alsRemote('GET', '/api/platform/sync/pull',
      { since: since, tables: tb.t, limit: 200, clientId: 'stzb-auto-' + aid }, null, 90
    ).then(function (d) {
      var rows = (d && d.changes && d.changes[tb.k]) || [];
      if (!rows.length) return { n: 0, err: '' };
      var mx = since;
      rows.forEach(function (r) {
        var v = Number(r.syncSeq || 0);
        if (v > mx) mx = v;
      });
      return alsIngest(tb, rows).then(function (res) {
        if (res.err || res.rejected) {
          return { n: 0, err: (res.rejected ? ('被拒：' + res.rejected) : res.err) };
        }
        var prev = saved.tables[tb.t] || {};
        saved.tables[tb.t] = {
          since: mx, cursor: prev.cursor || 0, cloud: prev.cloud || 0,
          rows: Number(prev.rows || 0) + res.n, at: Date.now()
        };
        alsSave(aid, saved);
        return { n: res.n, err: '' };
      });
    }).catch(function (e) { return { n: 0, err: String((e && e.message) || e) }; });
  }

  /**
   * 跑一轮自动拉取。
   * @param {boolean} force true = 忽略间隔限制（「立即拉取」按钮）
   * @returns {Promise<{ok:boolean, rows:number, reason?:string}>}
   */
  function run(force) {
    var c = cfg();
    if (!c.on && !force) return Promise.resolve({ ok: false, rows: 0, reason: 'off' });
    if (RUN.busy) return Promise.resolve({ ok: false, rows: 0, reason: 'busy' });
    if (!loggedIn()) return Promise.resolve({ ok: false, rows: 0, reason: 'login' });
    if (!kernelReady()) return Promise.resolve({ ok: false, rows: 0, reason: 'kernel' });
    if (!force && (!visible() || Date.now() - Number(c.lastAt || 0) < Number(c.minutes || 30) * 60000)) {
      return Promise.resolve({ ok: false, rows: 0, reason: 'wait' });
    }
    RUN.busy = true;
    return currentAid().then(function (aid) {
      if (!aid) { RUN.busy = false; return { ok: false, rows: 0, reason: 'noaid' }; }
      /* 🔴 换盟保护（2026-12-01）：本机库归属还是别的盟时，先清干净再拉。
         否则增量会把新盟的行灌进旧盟的库里，页面继续显示旧盟 —— 用户看到的就是
         「换了盟、数据还是旧的」。清理交给 pages.js 的 alsCheckAllianceSwitch
         （它清完会自己触发一轮全量），这里只负责不并发去写。 */
      if (typeof alsCheckAllianceSwitch !== 'function') return runTables(aid);
      var nm = '';
      try { nm = (CF && CF.allianceName) || ''; } catch (e) { }
      return alsCheckAllianceSwitch({ allianceId: aid, allianceName: nm }).then(function (sw) {
        if (!sw) return runTables(aid);
        RUN.busy = false;
        var c0 = cfg();
        c0.lastAt = Date.now(); c0.lastRows = 0; c0.lastAid = aid;
        c0.lastErr = '检测到换盟，已清空旧盟数据，正在重载新盟';
        saveCfg(c0);
        return { ok: true, rows: 0, reason: 'switched', aid: aid };
      });
    }).catch(function (e) {
      RUN.busy = false;
      var c3 = cfg();
      c3.lastErr = String((e && e.message) || e);
      saveCfg(c3);
      return { ok: false, rows: 0, reason: 'error', error: c3.lastErr };
    });

    function runTables(aid) {
      var saved = alsState(aid);
      saved.tables = saved.tables || {};
      saved.name = saved.name || '';
      var total = 0, errs = [];
      var p = Promise.resolve();
      ALS_TABLES.forEach(function (tb) {
        p = p.then(function () {
          return pullTable(tb, aid, saved).then(function (r) {
            total += r.n;
            if (r.err) errs.push(tb.lb + '：' + r.err);
          });
        });
      });
      return p.then(function () {
        /* 增量只能补 sync_seq>0 的新行；历史行的 seq 是 0，全靠全量 bootstrap。
           所以「记账 0 条但游标已经跑到表尾」这种状态下，自动拉取永远是 0 条，
           必须提示用户手动点一次「开始同步」把全量跑通（跑通后自愈逻辑会自动重搬）。 */
        var needFull = ALS_TABLES.some(function (tb) {
          var st = saved.tables[tb.t] || {};
          return Number(st.rows || 0) === 0 &&
            (Number(st.cursor || 0) > 0 || Number(st.cloud || 0) > 0);
        });
        if (needFull && !errs.length) errs.push('本机库还没数据，需要手动点一次「开始同步」做全量');
        var c2 = cfg();
        c2.lastAt = Date.now(); c2.lastRows = total; c2.lastErr = errs.length ? errs[0] : ''; c2.lastAid = aid;
        saveCfg(c2);
        RUN.busy = false;
        try {
          if (typeof alsLog === 'function') {
            alsLog('自动拉取：补 ' + total + ' 条' + (errs.length ? ('（失败 ' + errs[0] + '）') : ''));
          }
        } catch (e) { }
        // 正在看同步页就顺手把「云端 vs 本机」重画一次
        try { if (typeof renderAllySync === 'function' && S && S.view === 'allySync') renderAllySync(); } catch (e) { }
        // 【2026-12-10】自动拉取到新数据 → 重建悬浮窗本机库阵容索引。
        // 之前 roster-index.js 只有「启动 90 秒 + 每 6 小时」两次机会，清库后本机库
        // 重新填充，索引却不刷新，悬浮窗只显示兵种、补不到真武将名/战法。
        // 数据一落地就强制重导（内部 BUSY 去重 + run(true) 跳过 6h 间隔锁），失败静默。
        if (total > 0 && typeof window.ROSTER_IDX !== 'undefined' && typeof window.ROSTER_IDX.run === 'function') {
          setTimeout(function () {
            try { window.ROSTER_IDX.run(true); } catch (e) { }
          }, 1200);
        }
        return { ok: true, rows: total, aid: aid };
      });
    }
  }

  function tick() {
    run(false).catch(function () { });
  }

  function start() {
    if (RUN.timer) return;
    // 启动后 20 秒先试一次（等登录态/内核就绪），之后每 60 秒检查一次间隔
    setTimeout(tick, 20000);
    RUN.timer = setInterval(tick, 60000);
  }

  /** 站点模式下切到本机内核（brain.js 只在 local 模式启动 sql.js 内核） */
  function enableKernel() {
    try {
      if (typeof STZB !== 'undefined' && STZB.setMode) {
        STZB.setMode('local');
        try { toast('已切到本机内核，正在重启页面…'); } catch (e) { }
        setTimeout(function () { location.reload(); }, 900);
        return true;
      }
    } catch (e) { }
    try { toast('这个环境没有本机内核（浏览器调试时不可用）'); } catch (e) { }
    return false;
  }

  window.autoSyncRun = run;
  window.autoSyncCfg = cfg;
  window.autoSyncSave = function (patch) {
    var c = Object.assign({}, cfg(), patch || {});
    saveCfg(c);
    return c;
  };
  window.autoSyncKernelReady = kernelReady;
  window.enableLocalKernel = enableKernel;
  start();
})();
