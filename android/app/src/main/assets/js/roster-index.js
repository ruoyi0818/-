/* roster-index.js — 本机库阵容索引 → 原生悬浮窗（2026-12-01）
 * =========================================================================
 * 为什么要有它：
 *   悬浮窗 / 点地通知画在原生层（:tun 进程的 LandWatch），它读不到 WebView 里的
 *   本机库（brain 的 sql.js）。以前阵容只能问云端 `/api/platform/land/teams`，
 *   断网或云端卡住就只剩兵种 —— 用户看到的就是「悬浮窗匹配不到阵容」。
 *
 * 做法：网页侧把本机库里的「玩家 → 最近几支队伍（武将/等级/战法）」导成一份索引，
 *   写进 App 私有目录（STZB.saveRosterIndex），原生每次点地直接查这份文件。
 *   · 只导出「名字 + 等级 + 战法」，不带宝物/兵种等大字段，4000 人约 2MB
 *   · 每次覆盖写，失败静默（旧索引继续用，不会把悬浮窗弄空）
 *
 * 触发：App 启动后 90 秒跑一次、之后每 6 小时；同步/对账写完后由 RECON 顺带调一次。
 * ========================================================================= */
(function () {
  'use strict';

  var KEY = 'stzbRosterIdx.v1';
  var MAX_PLAYERS = 4000;
  var MAX_BYTES = 6 * 1024 * 1024;
  var PAGE = 50;
  var MAX_PAGES = 90;            // 4500 人上限，够了
  var BUSY = false;

  function cfg() {
    try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { return {}; }
  }
  function saveCfg(o) {
    try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (e) { }
  }
  function bridgeReady() {
    return typeof STZB !== 'undefined' && typeof STZB.saveRosterIndex === 'function';
  }
  function kernelReady() {
    return typeof window.__localApi === 'function' && typeof localApi === 'function';
  }
  function loggedIn() {
    try {
      var st = statusOf() || {};
      return !!(st.serverUrl && st.token);
    } catch (e) { return true; }
  }

  /** 本机库分页读队伍 → 精简索引 */
  function build() {
    // 【2026-12-10】带上登录账号绑定的本盟盟名：悬浮窗用它判敌我。
    // 战报队伍只带「谁攻谁守 + 对方盟名」，本身不固化我方/敌方；真正的敌我
    // 靠「本盟盟名」比对。以前悬浮窗只从 native 缓存的 cmd100 概况取本盟盟名，
    // 清库（STZB.clearLocal）把它清掉后就判不出敌军。账号绑定盟名不受清库影响，
    // 写进索引头部随阵容一起落盘，悬浮窗启动即可用。
    var myUnion = '';
    try { myUnion = String((typeof CF !== 'undefined' && CF && CF.allianceName) || '').trim(); } catch (e) { }
    var out = { at: Date.now(), v: 2, total: 0, unionName: myUnion, players: {} };
    var count = 0;
    function step(page) {
      if (page > MAX_PAGES) return Promise.resolve(out);
      return localApi('GET', '/api/platform/teams', { page: page, size: PAGE }).then(function (d) {
        var list = (d && d.content) || [];
        if (!list.length) return out;
        for (var i = 0; i < list.length; i++) {
          var g = list[i];
          var name = String((g && g.roleName) || '').trim();
          if (!name) continue;
          var teams = (g.teams || []).slice(0, 5).map(function (t) {
            return {
              k: String(t.teamKey || ''),
              lv: Number(t.levelMax) || 0,
              sk: (t.skillNames || []).join(','),
              h: (t.heros || []).map(function (hh) {
                return {
                  n: String((hh && hh.name) || ''),
                  lv: Number(hh && hh.level) || 0,
                  sk: ((hh && hh.skills) || []).map(function (s) { return (s && s.name) || ''; }).filter(Boolean)
                };
              })
            };
          });
          // 同一个玩家名只留一份（后出现的覆盖前面的，正好是最新的分页顺序）
          out.players[name] = teams;
          count++;
          if (count >= MAX_PLAYERS) return out;
        }
        if (list.length < PAGE) return out;
        return step(page + 1);
      });
    }
    return step(0).then(function (o) {
      o.total = count;
      return o;
    });
  }

  /**
   * 跑一轮导出。
   * @param {boolean} force 忽略 6 小时间隔
   */
  function run(force) {
    if (BUSY) return Promise.resolve({ ok: false, reason: 'busy' });
    if (!bridgeReady()) return Promise.resolve({ ok: false, reason: 'bridge' });
    if (!kernelReady()) return Promise.resolve({ ok: false, reason: 'kernel' });
    if (!loggedIn()) return Promise.resolve({ ok: false, reason: 'login' });
    var c = cfg();
    var every = 6 * 3600 * 1000;
    if (!force && c.at && Date.now() - Number(c.at) < every) {
      return Promise.resolve({ ok: false, reason: 'wait', at: c.at, players: c.players || 0 });
    }
    BUSY = true;
    // 和「本机库有没有数据」的判定联动：导出后很可能刚写过本机库
    if (typeof localDataFresh === 'function') localDataFresh();
    return build().then(function (o) {
      BUSY = false;
      var s;
      try { s = JSON.stringify(o); } catch (e) { return { ok: false, error: '序列化失败' }; }
      if (s.length > MAX_BYTES) return { ok: false, error: '索引过大（' + Math.round(s.length / 1048576) + 'MB），已跳过' };
      var r = '';
      try { r = String(STZB.saveRosterIndex(s) || ''); } catch (e) { r = ''; }
      var ok = /"ok"\s*:\s*true/.test(r);
      saveCfg({ at: ok ? Date.now() : (c.at || 0), players: ok ? o.total : (c.players || 0) });
      if (ok) {
        try { if (typeof alsLog === 'function') alsLog('悬浮窗阵容索引已更新：' + o.total + ' 名玩家 / ' + Math.round(s.length / 1024) + 'KB'); } catch (e) { }
      }
      return { ok: ok, players: o.total, bytes: s.length, raw: r.slice(0, 200) };
    }, function (e) {
      BUSY = false;
      return { ok: false, error: String((e && e.message) || e) };
    });
  }

  function start() {
    // 启动后 90 秒先跑一次（等登录态 / 内核 / 首轮同步就绪）
    setTimeout(function () { run(false); }, 90000);
    setInterval(function () {
      try { if (document.hidden) return; } catch (e) { }
      run(false);
    }, 30 * 60 * 1000);
  }

  window.ROSTER_IDX = {
    run: run,
    build: build,
    state: cfg,
    ready: bridgeReady
  };
  start();
})();
