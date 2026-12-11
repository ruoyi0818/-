/* sync-recon.js — 本地优先 + 存在性对账（进入时一次，之后每 30 分钟一次）
 *
 * 为什么要有它（2026-12-01 定案）：
 *   旧的同步只认 sync_seq 水位 —— 它只能回答「云端在 T 之后新写了什么」，
 *   回答不了「我这条云端到底有没有」。于是这几种情况永远对不齐：
 *     · 历史行 sync_seq=0，增量拉不到，只能靠全量 bootstrap 一次性搬
 *     · 某批 push 被闸门拒了，本地留了数据、云端永远没有
 *     · 换设备 / 重装，本地空库只能整份重搬，云端多的本地也发现不了
 *   改成「按编号比有 / 没有」之后是幂等的：只要两端编号集合一致就算齐，
 *   多出来的推上去、缺的拉下来，跑多少次结果都一样。
 *
 * 编号从哪来：**由服务端下发**（/sync/manifest 的 keySpec，源自 db.js 的 SYNC_KEYS）。
 *   本地绝不自己定键 —— 本机内核是构建快照，它内置的键定义可能比服务端旧，
 *   各算各的会让两端编号对不上，表现成「永远不一致、反复全量搬运」。
 *
 * 两级对比（Merkle 分桶），全表一次对账约 8KB 摘要：
 *   ① 编号 fnv1a 取模落到 64 个桶，每桶给「行数 + 摘要」；
 *   ② 桶摘要相同 ⇒ 这一桶两边完全一致，跳过；
 *      不同才对这个桶拉具体编号，算差集。
 *
 * 🔴 客户端的 fnv1a / 摘要算法必须和服务端 server/sync.js 逐位一致，
 *    改任何一边都要同时改另一边。
 */
(function () {
  'use strict';

  // 【2026-12-04】team_user 已由服务端改为「只存档不下发」，不再参与对账，
  // 否则每 30 分钟白跑一轮，还会把别盟名单拉进本机索引。
  var RECON_TABLES = ['battle_report_other', 'battle_report', 'attack_attendance'];
  var NB = 64;                       // 桶数
  var ST_KEY = 'stzbRecon:v1';       // 最近一次对账结果（给同步页显示）
  var CID_KEY = 'stzbReconClientId';
  var INTERVAL_MS = 30 * 60 * 1000;  // 30 分钟一轮
  var FIRST_DELAY_MS = 8 * 1000;     // 进 App 后延后跑，避开启动高峰
  var PUSH_MAX = 400;                // 单批行数（服务端上限 500）
  var FETCH_MAX = 200;               // 单次按编号取行的个数（服务端上限 500）
  var BUSY = false;
  var timer = null;
  var seqNo = 0;

  var LB = {
    battle_report_other: '战报',
    battle_report: '城池战报',
    team_user: '成员名单',
    attack_attendance: '攻城考勤'
  };

  /* ------------------------------ 基础设施 ------------------------------ */
  function kernelReady() {
    return typeof window.__localReconScan === 'function' &&
      typeof window.__localIngest === 'function';
  }
  /** 自动对账不搬超过这个行数的「整表」——几万条要几十批，一进 App 就卡住，留给手动。
      window.__RECON_AUTO_MAX 只是给自测注入用的，正常没人设。 */
  function autoMax() {
    var v = Number(window.__RECON_AUTO_MAX);
    return v > 0 ? v : 2000;
  }
  /** 没登录站点账号就别打对账接口（否则每 30 分钟刷一堆 401）。 */
  function loggedIn() {
    try {
      if (typeof statusOf === 'function') {
        var st = statusOf() || {};
        return !!(st.serverUrl && st.token);
      }
    } catch (e) { }
    return true;
  }
  function clientId() {
    var v = '';
    try { v = localStorage.getItem(CID_KEY) || ''; } catch (e) { }
    if (!v) {
      v = 'rc' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      try { localStorage.setItem(CID_KEY, v); } catch (e) { }
    }
    return v;
  }
  /** FNV-1a 32bit —— 与服务端 server/sync.js 的 fnv1a 逐位相同。 */
  function fnv1a(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h >>> 0;
  }
  /** 桶摘要：桶内编号排序后 join \u001e 再哈希（与顺序无关，多/少/换一条都会变）。 */
  function digest(keys) {
    var arr = keys.slice().sort();
    var s = fnv1a(arr.join('\u001e')).toString(16);
    while (s.length < 8) s = '0' + s;
    return s;
  }
  function manifestOf(keys) {
    var buckets = [];
    var i;
    for (i = 0; i < NB; i++) buckets.push([]);
    for (i = 0; i < keys.length; i++) buckets[fnv1a(keys[i]) % NB].push(keys[i]);
    return {
      count: keys.length,
      buckets: buckets.map(function (arr, idx) {
        return { i: idx, n: arr.length, d: digest(arr) };
      })
    };
  }
  function sameTable(a, b) {
    if (!a || !b || Number(a.count) !== Number(b.count)) return false;
    var bb = b.buckets || [];
    if (bb.length !== a.buckets.length) return false;
    for (var i = 0; i < a.buckets.length; i++) {
      if (Number(a.buckets[i].n) !== Number(bb[i].n)) return false;
      if (String(a.buckets[i].d) !== String(bb[i].d)) return false;
    }
    return true;
  }
  function bucketOf(k) { return fnv1a(k) % NB; }
  function markSet(keys) {
    var o = Object.create(null);
    for (var i = 0; i < keys.length; i++) o['k' + keys[i]] = 1;
    return o;
  }
  function inSet(set, k) { return set['k' + k] === 1; }
  function chunk(arr, n) {
    var out = [];
    for (var i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
    return out;
  }
  function series(list, fn) {
    var p = Promise.resolve();
    list.forEach(function (x) { p = p.then(function () { return fn(x); }); });
    return p;
  }
  function remote(method, path, params, body, timeout) {
    if (typeof alsRemote === 'function') return alsRemote(method, path, params, body, timeout);
    return apiAsync(method, path, params, body, timeout);
  }

  /* ------------------------------ 本地侧取值 ------------------------------ */
  /** ks：服务端下发的键定义，原样传给内核，保证两端用同一套键拼编号。 */
  function scanLocal(table, ks) {
    var out = [];
    function step(off) {
      return window.__localReconScan(table, ks, off, 2000).then(function (r) {
        if (!r) return out;
        if (r.ok === false) {
          var e = new Error(r.error || '本机库读取失败');
          e.reconLocal = true;
          throw e;
        }
        for (var i = 0; i < r.keys.length; i++) out.push(r.keys[i]);
        if (r.done) return out;
        return step(off + 2000);
      });
    }
    return step(0);
  }

  /* ------------------------------ 单表对账 ------------------------------ */
  function reconcileTable(table, ks, cloud, rep, auto) {
    var r = { table: table, local: 0, cloud: 0, pulled: 0, pushed: 0, same: false, err: '' };
    rep.tables[table] = r;
    if (!cloud) { r.err = '云端没有返回该表摘要'; return Promise.resolve(); }
    if (cloud.error) { r.err = '云端读表失败：' + cloud.error; return Promise.resolve(); }
    r.cloud = Number(cloud.count) || 0;
    var localKeys = [];
    return scanLocal(table, ks).then(function (lk) {
      localKeys = lk;
      r.local = lk.length;
      if (sameTable(manifestOf(localKeys), cloud)) { r.same = true; rep.same++; return; }
      return diffAndSync(table, ks, localKeys, cloud, r, rep, auto);
    }).catch(function (e) {
      r.err = String((e && e.message) || e);
    });
  }

  function diffAndSync(table, ks, localKeys, cloud, r, rep, auto) {
    // 本地空、云端有 → 直接按 id 全量搬（比逐桶拉快，也就是「首次同步」）
    if (!localKeys.length) {
      /* 自动跑的时候不搬大库：战报几万条要几十批，用户一进 App 就卡住。
         这里只如实报「本地还空着，去做一次全量」，手动对账才真搬。 */
      if (auto && r.cloud > autoMax()) {
        r.err = '本地还是空库，云端 ' + r.cloud + ' 条 —— 去做一次全量同步（点「开始同步」）';
        return Promise.resolve();
      }
      return bootstrapTable(table, r, rep);
    }
    // 云端空、本地有 → 本地全部推上去（清库后的回灌）
    if (!cloud.count) {
      if (auto && localKeys.length > autoMax()) {
        r.err = '云端这张表是空的，本地 ' + localKeys.length + ' 条，等手动对账再推';
        return Promise.resolve();
      }
      return pushAllLocal(table, ks, localKeys, r, rep);
    }

    var mine = manifestOf(localKeys);
    var byBucket = Object.create(null);
    for (var i = 0; i < localKeys.length; i++) {
      var b = bucketOf(localKeys[i]);
      (byBucket[b] = byBucket[b] || []).push(localKeys[i]);
    }
    var diffs = [];
    for (var j = 0; j < NB; j++) {
      var cb = cloud.buckets[j] || { n: -1, d: '' };
      var mb = mine.buckets[j];
      if (Number(cb.n) !== mb.n || String(cb.d) !== mb.d) diffs.push(j);
    }
    if (!diffs.length) { r.same = true; rep.same++; return Promise.resolve(); }

    var cloudOnly = [], localOnly = [];
    return series(diffs, function (bk) {
      return remote('GET', '/api/platform/sync/keys',
        { table: table, bucket: bk, buckets: NB }, null, 60).then(function (kr) {
          if (!kr || kr.ok === false) {
            r.err = (kr && kr.error) || '取云端编号失败';
            return;
          }
          var ck = kr.keys || [];
          var lk = byBucket[bk] || [];
          var setC = markSet(ck), setL = markSet(lk);
          for (var a = 0; a < ck.length; a++) if (!inSet(setL, ck[a])) cloudOnly.push(ck[a]);
          for (var c = 0; c < lk.length; c++) if (!inSet(setC, lk[c])) localOnly.push(lk[c]);
        });
    }).then(function () {
      return pullByKeys(table, cloudOnly, r, rep);
    }).then(function () {
      return pushByKeys(table, ks, localOnly, r, rep);
    });
  }

  /* 本地缺的：按编号取整行 → 写本机库 */
  function pullByKeys(table, keys, r, rep) {
    if (!keys.length) return Promise.resolve();
    return series(chunk(keys, FETCH_MAX), function (batch) {
      return remote('POST', '/api/platform/sync/fetch', null,
        { table: table, keys: batch }, null, 60).then(function (fr) {
          var rows = (fr && fr.rows) || [];
          if (!rows.length) return;
          return alsIngest({ t: table }, rows).then(function (w) {
            if (w.err && !r.err) r.err = w.err;
            if (w.rejected && !r.err) r.err = w.rejected;
            r.pulled += (w.n || 0);
            rep.pulled += (w.n || 0);
          });
        });
    });
  }

  /* 云端缺的：从本机库取整行 → push 上去 */
  function pushByKeys(table, ks, keys, r, rep) {
    if (!keys.length) return Promise.resolve();
    if (typeof window.__localReconRows !== 'function') {
      r.err = '本机内核不支持按编号取行（旧内核）';
      return Promise.resolve();
    }
    return series(chunk(keys, PUSH_MAX), function (batch) {
      return window.__localReconRows(table, ks, batch).then(function (lr) {
        if (!lr || lr.ok === false) {
          if (!r.err) r.err = (lr && lr.error) || '本机取行失败';
          return;
        }
        var rows = lr.rows || [];
        if (!rows.length) return;
        return pushRows(table, rows).then(function (res) {
          var n = Number(res && res.inserted || 0) + Number(res && res.merged || 0);
          r.pushed += n;
          rep.pushed += n;
        });
      });
    });
  }

  function pushRows(table, rows) {
    var changes = {};
    changes[table] = rows;
    var seq = 'recon-' + table + '-' + Date.now().toString(36) + '-' + (++seqNo);
    return remote('POST', '/api/platform/sync/push', null, {
      clientId: clientId(),
      clientSeq: seq,
      updatedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
      changes: changes
    }, null, 90);
  }

  /* 本地空库：按 id 分页把云端整表搬下来 */
  function bootstrapTable(table, r, rep) {
    var afterId = 0;
    var guard = 0;
    function step() {
      if (++guard > 200) return Promise.resolve();   // 8 万行兜底，防死循环
      return remote('GET', '/api/platform/sync/bootstrap',
        { table: table, afterId: afterId, limit: 400 }, null, 90).then(function (d) {
          if (!d || d.ok === false) {
            if (!r.err) r.err = (d && d.error) || '全量搬运失败';
            return;
          }
          var rows = d.rows || [];
          afterId = Number(d.nextId) || afterId;
          if (!rows.length) return d.done ? null : step();
          return alsIngest({ t: table }, rows).then(function (w) {
            if (w.err && !r.err) r.err = w.err;
            r.pulled += (w.n || 0);
            rep.pulled += (w.n || 0);
            return d.done ? null : step();
          });
        });
    }
    return step();
  }

  /* 云端空：把本地整表推上去 */
  function pushAllLocal(table, ks, localKeys, r, rep) {
    if (typeof window.__localReconRows !== 'function') {
      r.err = '本机内核不支持按编号取行（旧内核）';
      return Promise.resolve();
    }
    return series(chunk(localKeys, PUSH_MAX), function (batch) {
      return window.__localReconRows(table, ks, batch).then(function (lr) {
        var rows = (lr && lr.rows) || [];
        if (!rows.length) return;
        return pushRows(table, rows).then(function (res) {
          var n = Number(res && res.inserted || 0) + Number(res && res.merged || 0);
          r.pushed += n; rep.pushed += n;
        });
      });
    });
  }

  /* ------------------------------ 对外入口 ------------------------------ */
  function saveState(rep) {
    try { localStorage.setItem(ST_KEY, JSON.stringify(rep)); } catch (e) { }
  }
  function loadState() {
    try { return JSON.parse(localStorage.getItem(ST_KEY) || 'null'); } catch (e) { return null; }
  }

  function runOnce(opts) {
    var o = opts || {};
    if (BUSY) return Promise.resolve({ ok: false, busy: true });
    if (!kernelReady()) return Promise.resolve({ ok: false, reason: 'no-kernel' });
    if (!loggedIn()) return Promise.resolve({ ok: false, reason: 'login' });
    BUSY = true;
    var rep = {
      at: Date.now(), reason: o.reason || 'manual',
      tables: {}, pulled: 0, pushed: 0, same: 0, err: ''
    };
    // 一次请求拿全部表的云端摘要 + 键定义（keySpec），比每表一次省 3 个往返
    return remote('GET', '/api/platform/sync/manifest',
      { tables: RECON_TABLES.join(','), buckets: NB, nocache: 1 }, null, 60)
      .then(function (mf) {
        if (!mf || mf.ok === false) throw new Error((mf && mf.error) || '取云端摘要失败');
        var spec = mf.keySpec || {};
        var tabs = mf.tables || {};
        var p = Promise.resolve();
        RECON_TABLES.forEach(function (t) {
          p = p.then(function () {
            return reconcileTable(t, spec[t] || null, tabs[t], rep, !!o.auto);
          });
        });
        return p;
      })
      .then(function () {
        BUSY = false;
        saveState(rep);
        try { if (typeof renderReconBox === 'function') renderReconBox(); } catch (e) { }
        // 【2026-12-10】对账拉到/推了新数据 → 立刻重建悬浮窗本机库阵容索引。
        // 之前 roster-index.js 只有「启动 90 秒 + 每 6 小时」两次机会，清库后本机库
        // 重新填充，索引却要等下一轮 6 小时才刷新 —— 悬浮窗一直只显示兵种、
        // 补不到武将名/战法。这里数据一变就强制重导（内部有 BUSY 去重 + 6h 锁，
        // 传 true 跳过间隔锁）。失败静默，不影响对账结果。
        if ((rep.pulled > 0 || rep.pushed > 0) &&
            typeof window.ROSTER_IDX !== 'undefined' && typeof window.ROSTER_IDX.run === 'function') {
          setTimeout(function () {
            try { window.ROSTER_IDX.run(true); } catch (e) { }
          }, 1200);
        }
        return rep;
      }, function (e) {
        BUSY = false;
        rep.err = String((e && e.message) || e);
        saveState(rep);
        try { if (typeof renderReconBox === 'function') renderReconBox(); } catch (e2) { }
        return rep;
      });
  }

  function boot() {
    if (timer) clearInterval(timer);
    timer = setInterval(function () {
      // 退到后台就不跑；回到前台由 visibilitychange 补
      try { if (document.hidden) return; } catch (e) { }
      runOnce({ reason: 'tick', auto: true });
    }, INTERVAL_MS);
    setTimeout(function () { runOnce({ reason: 'boot', auto: true }); }, FIRST_DELAY_MS);
    try {
      document.addEventListener('visibilitychange', function () {
        if (document.hidden) return;
        var st = loadState();
        // 回到前台且距上次超过 30 分钟，补跑一轮
        if (!st || Date.now() - Number(st.at || 0) > INTERVAL_MS) {
          runOnce({ reason: 'resume', auto: true });
        }
      });
    } catch (e) { }
  }

  window.RECON = {
    run: runOnce,
    boot: boot,
    state: loadState,
    tables: RECON_TABLES,
    label: function (t) { return LB[t] || t; },
    busy: function () { return BUSY; },
    /* 给同步页用：一句话总结 */
    summary: function () {
      var st = loadState();
      if (!st) return '';
      var bad = [];
      RECON_TABLES.forEach(function (t) {
        var x = st.tables && st.tables[t];
        if (x && x.err) bad.push((LB[t] || t) + '：' + x.err);
      });
      return {
        at: st.at,
        pulled: st.pulled || 0,
        pushed: st.pushed || 0,
        same: st.same || 0,
        total: RECON_TABLES.length,
        bad: bad,
        tables: st.tables || {}
      };
    }
  };
})();
