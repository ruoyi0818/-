/* cache-drain.js — 抓取缓存 → 本机库 的搬运器（2026-12-01）
 * =========================================================================
 * 目标（用户定案）：「缓存只存近期少量数据，剩下的一律入本机库」。
 *
 * 现状：抓取端把每条解码后的报文写进 native 的 capture_msg（最多 30 万行，
 *   一条战报 raw 就有几 KB，手机上能吃掉几百 MB），而页面又要靠它显示。
 *
 * 做法（每轮只做一小步，随时可中断）：
 *   ① 缓存里永远保留最近 KEEP 条（页面实时看的那一段）；
 *   ② 更老的按批取出（一次 BATCH 条，从最老的开始），按 type 分组写进本机库；
 *   ③ 这一批里认识的类型全部写入成功 → STZB.dropMessagesBefore(最大 id) 删掉它们；
 *      任何一条写失败就本轮停手，不删（宁可下次重搬，也不能丢数据）。
 *   __localIngest 是幂等的（业务键去重），重复搬同一段不会产生重复行。
 *
 * 只在「有本机内核 + APK 支持 dropMessagesBefore」时启用；老包自动跳过，
 * 行为与改造前完全一致（不会因为缺接口把数据删了）。
 * ========================================================================= */
(function () {
  'use strict';

  var KEEP = 8000;          // 缓存里保留的「近期」条数
  var BATCH = 300;          // 每轮最多搬多少条（300 条 raw 约 1~3MB，不会卡主线程）
  var TICK_MS = 45000;      // 每 45 秒推进一批（搬完 30 万条约 1 天，全程无感）
  var ST_KEY = 'stzbCacheDrain.v1';

  /** brain 入库通道认识的类型；不认识的（mapClick/原始帧）只删不搬 —— 它们只是诊断用。 */
  var INGEST_TYPES = {
    player: 1, teamUser: 1, battleReport: 1, battleReportAI: 1, battleReportOther: 1,
    marchAction: 1, marchTeam: 1, enemySighting: 1, teamStatus: 1, buildStatus: 1,
    baowu: 1, leaderboard: 1, battleChallenge: 1, attendance: 1
  };

  var BUSY = false;

  function cfg() {
    try { return JSON.parse(localStorage.getItem(ST_KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function saveCfg(o) {
    try { localStorage.setItem(ST_KEY, JSON.stringify(o)); } catch (e) { }
  }
  function ready() {
    return typeof STZB !== 'undefined'
      && typeof STZB.getAll === 'function'
      && typeof STZB.dropMessagesBefore === 'function'
      && typeof window.__localIngest === 'function';
  }
  function statusOf2() {
    try { return statusOf(); } catch (e) { return {}; }
  }

  /** 一批报文按 type 分组（__localIngest 一次只认一种 type）。 */
  function groupByType(list) {
    var groups = {};
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      var o = null;
      try { o = JSON.parse(m.raw); } catch (e) { continue; }
      if (!o || !o.type) continue;
      (groups[o.type] = groups[o.type] || []).push(o);
    }
    return groups;
  }

  /** 把一组消息按 100 条切块写本机库；返回 {n, err} */
  function ingest(type, msgs) {
    var n = 0, err = '';
    var p = Promise.resolve();
    for (var i = 0; i < msgs.length; i += 100) {
      (function (chunk) {
        p = p.then(function () {
          if (err) return;
          return window.__localIngest({ type: type, data: chunk }).then(function (r) {
            if (!r) { err = '内核无回执'; return; }
            if (r.type === 'error') { err = String(r.msg || '写入失败'); return; }
            if (r.rejected) { err = '被拒：' + String(r.detail || r.rejected); return; }
            n += Number(r.rows || 0);
          }, function (e) { err = String((e && e.message) || e); });
        });
      })(msgs.slice(i, i + 100));
    }
    return p.then(function () { return { n: n, err: err }; });
  }

  /**
   * 推进一批。
   * @param {boolean} force 忽略间隔（「立即整理」按钮）
   */
  function run(force) {
    if (BUSY) return Promise.resolve({ ok: false, reason: 'busy' });
    if (!ready()) return Promise.resolve({ ok: false, reason: 'unsupported' });
    var c = cfg();
    if (!force && c.at && Date.now() - Number(c.at) < 20000) {
      return Promise.resolve({ ok: false, reason: 'wait' });
    }
    var st = statusOf2();
    var total = Number(st.total) || 0;
    var can = total - KEEP;
    if (can <= 0) {
      if (c.total !== total) saveCfg({ at: Date.now(), total: total, moved: c.moved || 0 });
      return Promise.resolve({ ok: true, moved: 0, total: total, reason: 'keep' });
    }
    var n = Math.min(can, BATCH);
    var offset = total - n;          // getAll 是 id DESC，offset 越大越老
    var arr;
    try { arr = JSON.parse(STZB.getAll(n, offset) || '[]'); } catch (e) { arr = []; }
    if (!arr.length) return Promise.resolve({ ok: true, moved: 0, total: total });

    BUSY = true;
    var maxId = 0;
    for (var i = 0; i < arr.length; i++) {
      var id = Number(arr[i] && arr[i].id) || 0;
      if (id > maxId) maxId = id;
    }
    var groups = groupByType(arr);
    var types = Object.keys(groups);
    var moved = 0, err = '';
    var p = Promise.resolve();
    types.forEach(function (t) {
      p = p.then(function () {
        if (err) return;
        if (!INGEST_TYPES[t]) return;      // 不认识的类型：只删不搬
        return ingest(t, groups[t]).then(function (r) {
          moved += r.n;
          if (r.err) err = t + '：' + r.err;
        });
      });
    });
    return p.then(function () {
      BUSY = false;
      if (err) {
        // 有失败：这一批不删，下次重搬；连错 3 次就把间隔拉长，别反复打日志
        var fails = Number(c.fails || 0) + 1;
        saveCfg({ at: Date.now(), total: total, moved: c.moved || 0, fails: fails, err: err });
        return { ok: false, moved: 0, error: err, fails: fails };
      }
      var dropped = 0;
      try {
        var r2 = JSON.parse(STZB.dropMessagesBefore(maxId) || '{}');
        dropped = Number(r2.dropped) || 0;
      } catch (e) { dropped = 0; }
      saveCfg({
        at: Date.now(), total: Math.max(0, total - dropped),
        moved: Number(c.moved || 0) + moved, fails: 0, err: '', maxId: maxId
      });
      if (typeof localDataFresh === 'function') localDataFresh();
      return { ok: true, moved: moved, dropped: dropped, maxId: maxId };
    }, function (e) {
      BUSY = false;
      saveCfg({ at: Date.now(), total: total, moved: c.moved || 0, err: String((e && e.message) || e) });
      return { ok: false, error: String((e && e.message) || e) };
    });
  }

  function start() {
    setTimeout(function () { run(false); }, 60000);   // 启动 60 秒后先推一批
    setInterval(function () {
      try { if (document.hidden) return; } catch (e) { }
      run(false);
    }, TICK_MS);
  }

  window.CACHE_DRAIN = {
    run: run,
    state: cfg,
    ready: ready,
    keep: KEEP,
    batch: BATCH
  };
  start();
})();
