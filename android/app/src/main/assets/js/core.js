/* =========================================================================
   core.js —— 后端接口层 + 图鉴缓存 + 通用控件（选将器 / 阵容编辑 / 战斗回放）

   桌面端（desktop-client）所有功能都通过后端 HTTP 接口取数、跑推演；
   这里实现完全相同的调用路径，保证手机上的口径、算法、字段与 PC 一致。
   ========================================================================= */

/* ---------------- 运行模式（站点 / 单机） ---------------- */
/* site（默认）：业务数据直连网站服务器，手机和电脑看同一份库。
   local：业务数据读本机内核里的库，不连服务器（离线用）。
   判定只看显式的模式开关，**不再靠「本地内核在不在」猜** ——
   之前就栽在这：brain.js 一直在加载，window.__localApi 一直在，
   于是站点分支成了死代码，手机上永远读本机那份残库。 */
const MODE = { cur: '', at: 0 };
function appMode() {
  return 'local'; /* STANDALONE_FORCE_LOCAL 单机版：永远读本机内核 */
  const now = Date.now();
  if (MODE.cur && now - MODE.at < 2000) return MODE.cur;
  let m = '';
  try {
    if (typeof STZB !== 'undefined' && STZB.getMode) m = String(STZB.getMode() || '');
  } catch (e) { /* 没有原生桥（浏览器调试） */ }
  if (m !== 'site' && m !== 'local') {
    m = (typeof window.__localApi === 'function') ? 'local' : 'site';
  }
  MODE.cur = m;
  MODE.at = now;
  return m;
}
/** 切换模式 / 登录之后调用，让下一次取数立刻按新模式走。 */
function resetModeCache() { MODE.cur = ''; MODE.at = 0; }

/* ---------------- 接口层（Promise 化，不占 JS 线程） ---------------- */
let _apiSeq = 0;
const _apiCbs = {};

window.__apiCb = function (id, json) {
  const cb = _apiCbs[id];
  if (!cb) return;
  delete _apiCbs[id];
  let r;
  try { r = JSON.parse(json); } catch (e) { cb.reject(new Error('返回不是合法 JSON')); return; }
  if (r && r.ok) cb.resolve(r.data);
  else {
    // 🔴 保留完整响应体：会员闸门要读 needTier / tier / tierLabel。
    // 原生层（ApiBridge.kt）把服务端返回的完整 JSON 放在 data 里，
    // 只留 message 会让「等级不足」和「业务报错」分不开。
    const body = (r && r.data && typeof r.data === 'object') ? r.data : (r || {});
    const msg = r.error || body.error || body.message || ('HTTP ' + (r && r.status || 0));
    const err = new Error(msg);
    err.status = (r && r.status) || 0;
    err.body = body;
    cb.reject(err);
  }
};

function apiAsync(method, path, params, body, timeout) {
  // ── 单机模式：业务逻辑就在同一个 WebView 里，直接函数调用 ──
  // 没有端口、没有 HTTP、没有 JSON 字符串来回序列化，比原来走桥接快一个量级。
  if (appMode() === 'local' && typeof window.__localApi === 'function') {
    const qs = buildQuery(params);
    const url = qs ? (path + (path.indexOf('?') >= 0 ? '&' : '?') + qs) : path;
    const headers = {};
    const tk = window.__STZB_LOCAL_TOKEN;
    if (tk) headers.authorization = 'Bearer ' + tk;
    return window.__localApi(method, url, body || undefined, headers).then(r => {
      if (r.status >= 400) {
        const b = r.body || {};
        const err = new Error(b.error || b.message || ('HTTP ' + r.status));
        err.status = r.status;
        err.body = b;
        throw err;
      }
      return r.body;
    });
  }

  // ── 站点模式：真 HTTP，直接打网站服务器 ──
  return new Promise((resolve, reject) => {
    if (typeof STZB === 'undefined' || !STZB.apiAsync) {
      reject(new Error('桥接未就绪'));
      return;
    }
    const id = 'c' + (++_apiSeq);
    _apiCbs[id] = { resolve, reject };
    try {
      STZB.apiAsync(method, path, params ? JSON.stringify(params) : '',
        body ? JSON.stringify(body) : '', timeout || 40, id);
    } catch (e) {
      delete _apiCbs[id];
      reject(e);
    }
  });
}

/* 查询参数序列化（本地模式要用，跳过空值） */
function buildQuery(params) {
  if (!params) return '';
  const parts = [];
  Object.keys(params).forEach(k => {
    const v = params[k];
    if (v === undefined || v === null || v === '') return;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(Array.isArray(v) ? v.join(',') : v));
  });
  return parts.join('&');
}

/* 后端可能返回 snake_case（/game 下的接口），桌面端统一转 camelCase，这里同样处理 */
function camelKeys(o) {
  if (Array.isArray(o)) return o.map(camelKeys);
  if (o && typeof o === 'object') {
    const r = {};
    Object.keys(o).forEach(k => {
      r[k.replace(/_([a-z])/g, (m, c) => c.toUpperCase())] = camelKeys(o[k]);
    });
    return r;
  }
  return o;
}

/* 三个命名空间，与 desktop-client/client/api.py 一一对应 */
function gGet(p, params, t) { return apiAsync('GET', p, params, null, t).then(camelKeys); }
function gPost(p, body, t) { return apiAsync('POST', p, null, body, t); }
function pGet(p, params, t) { return apiAsync('GET', '/api/platform' + p, params, null, t); }
function pPost(p, body, t) { return apiAsync('POST', '/api/platform' + p, null, body, t); }
function pPut(p, body, t) { return apiAsync('PUT', '/api/platform' + p, null, body, t); }
function pDel(p, params, t) { return apiAsync('DELETE', '/api/platform' + p, params, null, t); }

/* ================= 数据读取分流：本机库优先（2026-12-01 用户定案） =================
 * 口径：
 *   · 队伍查询 / 战报 / 点地阵容这类「查已经发生过的事实」→ 读本机库（brain 的 sql.js）
 *   · 概览 / 成员 → 读抓取端 native 缓存（app.html 的 rowsOf 已经是这条路）
 *   · 登录、会员、同盟管理、支付这类「业务动作」→ 仍然走网站服务器（apiAsync 默认）
 *
 * 为什么不是「比新鲜度」：本机库与云端靠存在性对账（sync-recon.js）保证编号集合一致，
 * 谁新谁旧不重要，有就是有。所以这里也不做时间比较，只做「有没有」+ 失败回落：
 *   ① 本机内核算不出 / 没起  → 云端
 *   ② 本机库这张表还是空的  → 云端（用户刚装、还没同步时不至于什么都查不到）
 *   ③ 本机查询报错           → 云端（保证可用性永远不低于改造前）
 * 只读接口才走这里，写操作绝不能悄悄写本机 —— 云端才是分享给他人的那份。
 */
const LOCAL_DATA = { at: 0, rows: 0 };
/** 本机库有没有业务数据（缓存 30 秒，__localInfo 每次都要 stat + 5 次 COUNT）。 */
function localDataRows() {
  const now = Date.now();
  if (LOCAL_DATA.at && now - LOCAL_DATA.at < 30000) return LOCAL_DATA.rows;
  let n = 0;
  try {
    if (typeof window.__localInfo === 'function') {
      const t = ((window.__localInfo() || {}).tables) || {};
      n = (Number(t['战报']) || 0) + (Number(t['队伍']) || 0) + (Number(t['成员']) || 0);
    }
  } catch (e) { n = 0; }
  LOCAL_DATA.at = now; LOCAL_DATA.rows = n;
  return n;
}
/** 强制走本机内核（不回落）。内核没起 / 未登录本机 → reject。 */
function localApi(method, path, params, body) {
  if (typeof window.__localApi !== 'function') return Promise.reject(new Error('本机内核未就绪'));
  const qs = buildQuery(params);
  const url = qs ? (path + (path.indexOf('?') >= 0 ? '&' : '?') + qs) : path;
  const headers = {};
  const tk = window.__STZB_LOCAL_TOKEN;
  if (tk) headers.authorization = 'Bearer ' + tk;
  return window.__localApi(method, url, body || undefined, headers).then(r => {
    if (r.status >= 400) {
      const b = r.body || {};
      const err = new Error(b.error || b.message || ('HTTP ' + r.status));
      err.status = r.status; err.body = b;
      throw err;
    }
    return r.body;
  });
}
/** 数据读：本机库优先，任何一步不成立就回落云端。path 传完整路径（/api/platform/... 或 /game/...）。 */
function dataGet(path, params, timeout) {
  // local 模式本来就走本机内核，交给 apiAsync 即可
  if (appMode() === 'local') return apiAsync('GET', path, params, null, timeout);
  if (typeof window.__localApi !== 'function') return apiAsync('GET', path, params, null, timeout);
  if (!localDataRows()) return apiAsync('GET', path, params, null, timeout);
  return localApi('GET', path, params).then(d => {
    // 本机库这张表为空：回落云端，并把缓存标记清零，让下一次先探云端
    const empty = d == null
      || (Array.isArray(d) && !d.length)
      || (d && Array.isArray(d.content) && !d.content.length && !Number(d.totalElements));
    if (empty) { LOCAL_DATA.at = 0; return apiAsync('GET', path, params, null, timeout); }
    return d;
  }, () => apiAsync('GET', path, params, null, timeout));
}
/** 数据读（平台命名空间）：dataGet('/teams') → /api/platform/teams */
function pDataGet(p, params, timeout) { return dataGet('/api/platform' + p, params, timeout); }
/** 数据写之后让本机行数缓存失效（同步完成 / 清库之后要立刻重新判断） */
function localDataFresh() { LOCAL_DATA.at = 0; LOCAL_DATA.rows = 0; }

/* ---------------- 会员闸门判定 ----------------
 * 高级同盟会员（tier ≥ 3）独占的功能（联合指挥 / 战场沙盘）在服务端返回
 * 403 + { error, needTier, tier, tierLabel }。
 * 放在 core.js 是因为 pages.js 与 command.js 都要用，
 * 而 command.js 在 pages.js 之后加载 —— 放这里两边都能取到。
 * 安卓端的错误对象带 body（服务端返回的完整 JSON），needTier 等字段都在里面。 */
function cmdIsGate(e) {
  if (!e) return false;
  const b = e.body || {};
  if (b.needTier !== undefined || b.tier !== undefined) return true;
  return /403/.test(String(e.message || '')) && /会员|等级/.test(String(b.error || e.message || ''));
}
function cmdGateInfo(e) {
  const b = (e && e.body) || {};
  return {
    needTier: b.needTier !== undefined ? b.needTier : 3,
    tier: b.tier !== undefined ? b.tier : 0,
    tierLabel: b.tierLabel || '',
  };
}
function simGet(p, params, t) { return apiAsync('GET', '/api/sim' + p, params, null, t); }
function simPost(p, body, t) { return apiAsync('POST', '/api/sim' + p, null, body, t); }

/* ---------------- 账号 / 同盟上下文 ---------------- */
const ACCT = { me: null, aid: 0, alliance: null, groups: [], loaded: false };
let _acctPromise = null;

function ensureAccount() {
  if (ACCT.loaded) return Promise.resolve(ACCT);
  if (_acctPromise) return _acctPromise;
  _acctPromise = pGet('/auth/me').then(d => {
    ACCT.me = (d && d.user) || d || {};
    ACCT.alliance = (d && d.alliance) || ACCT.me.alliance || null;
    ACCT.aid = (ACCT.alliance && ACCT.alliance.id) || 0;
    ACCT.loaded = true;
    return ACCT;
  }).catch(e => {
    _acctPromise = null;
    throw e;
  });
  return _acctPromise;
}

/** 当前同盟 id：账号绑定为准；数据库管理器的选库键只在账号确实能访问时才生效。
 *  【2026-12-01 串库事故】旧版先读全局 stzbDbAid 就直接 return，账号还没加载，
 *  残留的旧键（换盟/重装/别人用过同一台手机）把 aid 指到别的盟库 ——
 *  X108 的页面读到 aid24 骑牛堡，成员页只显示那边的一个「君主」。
 *  现在：① 先 ensureAccount 拿真实绑定；② 只读按账号分键 stzbDbAid:<uid>，全局旧键直接删；
 *        ③ 选库键必须落在账号可访问的同盟列表里，否则丢弃并清键（保留正常的切库能力）。 */
function ensureAid() {
  return ensureAccount().then(() => {
    const bound = Number((ACCT.alliance && ACCT.alliance.id)
      || (ACCT.me && ACCT.me.alliance_id) || 0) || 0;
    const uid = Number((ACCT.me && ACCT.me.id) || 0) || 0;
    const scopedKey = uid ? ('stzbDbAid:' + uid) : '';
    let saved = 0;
    try {
      saved = Number(scopedKey ? localStorage.getItem(scopedKey) : 0) || 0;
      // 全局旧键没有任何账号归属信息，直接清掉，绝不采信
      if (localStorage.getItem('stzbDbAid')) localStorage.removeItem('stzbDbAid');
    } catch (e) { /* ignore */ }

    const finish = (list) => {
      const arr = Array.isArray(list) ? list : (list && list.items) || [];
      const canUse = (id) => arr.some(a => Number(a.id) === Number(id));
      // 选库键必须可访问；账号绑定永远可访问（不在列表里也认绑定，超管可能没进列表）
      let chosen = 0;
      if (saved && canUse(saved)) chosen = saved;
      else if (saved) { try { if (scopedKey) localStorage.removeItem(scopedKey); } catch (e) {} }
      /* 【2026-12-02 审计 M1】不再用 arr[0] 兜底。
         以前没绑定、也没选库时直接取 /alliances 的第一项 —— 站长账号能看到全部盟，
         ORDER BY kind DESC, id 的第一项正是 aid8 建宁中兴，于是「没绑盟却读到建宁中兴」。
         现在只认「账号真实绑定」或「用户自己选过且在可访问列表内的库」；
         两者都没有就返回 0，由页面提示绑定/选库。宁可不显示，也不能替用户猜一个盟。 */
      if (!chosen) chosen = bound;
      ACCT.aid = chosen;
      ACCT.alliance = arr.find(a => Number(a.id) === chosen) || ACCT.alliance || null;
      return chosen;
    };
    // 已有缓存列表时不再请求；否则拉一次（只在 aid 未确定时）
    if (ACCT.alliances) return finish(ACCT.alliances);
    return pGet('/alliances').then(list => {
      ACCT.alliances = list;
      return finish(list);
    }).catch(() => finish([]));
  });
}
/** 成员页等敏感页面调用：aid 必须等于账号真实绑定，残留选库键一律让位。 */
function ensureBoundAid() {
  return ensureAccount().then(() => Number((ACCT.alliance && ACCT.alliance.id)
    || (ACCT.me && ACCT.me.alliance_id) || 0) || 0);
}

function ensureGroups() {
  if (ACCT.groups.length) return Promise.resolve(ACCT.groups);
  // aid=0（未绑定且没选库）时不要再打 /alliances/0/groups，直接返回空让页面提示
  return ensureAid().then(aid => (aid > 0 ? pGet('/alliances/' + aid + '/groups') : []))
    .then(d => {
      const arr = Array.isArray(d) ? d : (d && d.groups) || [];
      ACCT.groups = arr;
      return arr;
    }).catch(() => []);
}

/* ---------------- 图鉴数据（/api/sim/meta，只拉一次） ---------------- */
const META = { d: null, loading: false, waiters: [], err: '' };

function ensureMeta() {
  if (META.d) return Promise.resolve(META.d);
  if (META.loading) return new Promise((ok, no) => META.waiters.push({ ok, no }));
  META.loading = true;
  return new Promise((ok, no) => {
    META.waiters.push({ ok, no });
    simGet('/meta', null, 60).then(d => {
      META.d = d || {};
      META.loading = false;
      const q = META.waiters; META.waiters = [];
      q.forEach(w => { try { w.ok(META.d); } catch (e) { console.error(e); } });
    }).catch(e => {
      META.loading = false;
      META.err = e.message;
      const q = META.waiters; META.waiters = [];
      q.forEach(w => { try { w.no(e); } catch (_) { } });
    });
  });
}

function metaHeroes() { return (META.d && META.d.heroes) || []; }
function metaTactics() { return (META.d && META.d.tactics) || []; }
function metaTreasures() { return (META.d && META.d.treasures) || []; }
function metaHero(id) { return metaHeroes().find(h => h.id === Number(id)) || null; }

const KIND_NAME = { active: '主动', chase: '追击', command: '指挥', passive: '被动', normal: '普攻', dot: '持续', all: '全部' };
const POS_ORDER_PC = [2, 1, 0];
const POS_NAME_PC = { 2: '大营', 1: '中军', 0: '前锋' };
const POS_KEY_PC = { 2: 'rear', 1: 'mid', 0: 'front' };
const POS_INDEX_PC = { rear: 2, mid: 1, front: 0 };

function qualityStars(q) {
  const s = String(q == null ? '' : q);
  const n = parseInt(s.charAt(0), 10);
  if (n >= 1 && n <= 6) return '★'.repeat(n);
  return s || '—';
}
function qualityStarNum(q) {
  const n = parseInt(String(q == null ? '' : q).charAt(0), 10);
  return isFinite(n) ? n : 0;
}
function qualityColor(q) {
  const n = qualityStarNum(q);
  if (n >= 5) return '#e74c3c';
  if (n === 4) return '#d4af37';
  if (n === 3) return '#3498db';
  return '#9aa0a6';
}

/** 按等级折算四维（不含加点），与桌面端 simwidgets.hero_stats 一致。 */
function heroStats(hero, level) {
  if (!hero) return {};
  const lv = Math.max(1, parseInt(level || 1, 10)) - 1;
  const f = (base, grow) => Math.round(num(base) + num(grow) * lv);
  return {
    '攻击': f(hero.attack, hero.attGrow),
    '防御': f(hero.def, hero.defGrow),
    '谋略': f(hero.ruse, hero.ruseGrow),
    '速度': f(hero.speed, hero.speedGrow),
    '攻城': f(hero.siege, hero.siegeGrow),
  };
}

/** 与桌面端一致：品质优先、然后 Cost 降序。 */
function heroRank(h) {
  return [-qualityStarNum(h && h.quality), -num(h && h.cost)];
}
function sortHeroesRank(list) {
  return (list || []).slice().sort((a, b) => {
    const ra = heroRank(a), rb = heroRank(b);
    if (ra[0] !== rb[0]) return ra[0] - rb[0];
    return ra[1] - rb[1];
  });
}

/* ---------------- 通用 UI ---------------- */
function loadingBox(text) {
  return '<div class="loading">' + esc(text || '加载中…') + '</div>';
}
function errBox(msg, retryId) {
  const m = String(msg || '加载失败');
  // 【2026-11-23】登录态类错误（401 / 未登录 / 令牌失效）就地补一个「立即登录」，
  // 否则每个要登录的功能页只剩一行报错，用户在 App 里找不到登录入口。
  const needLogin = /401|未登录|登录(已)?(失效|过期)|token/i.test(m);
  return '<div class="empty">⚠ ' + esc(m) +
    (retryId ? '<br><br><button class="mini" id="' + retryId + '">重试</button>' : '') +
    (needLogin ? '<br><br><button class="mini" onclick="openLoginSheet(null)" ' +
      'style="background:var(--brand);color:#0e2b21;border-color:var(--brand);font-weight:700;padding:8px 14px">立即登录</button>' : '') +
    '</div>';
}
function needCfgBox() {
  // 单机内核模式下这里的「等」只是启动那一两秒的事
  if (appMode() === 'local') {
    return '<div class="empty">⚠ 本地内核正在启动…<br><br>' +
      '首次启动要把数据库读进内存，通常 1~2 秒；之后都是秒开。</div>';
  }
  return '<div class="empty">⚠ 还没登录网站服务器<br><br>' +
    '站点模式下所有数据都从服务器取，点下面按钮用网站账号密码登录一次即可。' +
    '没有账号可以直接注册，注册时填同盟号就能一并入盟。<br><br>' +
    '<button class="mini" onclick="openLoginSheet(null)">立即登录</button> ' +
    '<button class="mini" onclick="openAllianceSheet()">加入同盟</button></div>';
}
function cfgReady() {
  // 单机内核：业务逻辑在这个 WebView 里，不需要地址也不需要 token
  if (appMode() === 'local') return true;
  // 站点模式：直连网站服务器，必须有地址 + 登录 token
  const st = statusOf();
  return !!(st.serverUrl && st.token);
}
function kv(k, v) { return '<div class="kv"><span>' + esc(k) + '</span><b>' + v + '</b></div>'; }

function chipBar(items, activeKey, dataName) {
  return '<div class="chips">' + items.map(it => {
    const v = typeof it === 'string' ? it : it[0];
    const lb = typeof it === 'string' ? it : it[1];
    return '<span class="chip' + (String(v) === String(activeKey) ? ' on' : '') +
      '" data-' + (dataName || 'chip') + '="' + esc(v) + '">' + esc(lb) + '</span>';
  }).join('') + '</div>';
}

/** 让一个渲染函数在「先出 loading，再跑异步」的模式下工作。 */
function runAsync(containerId, promise, render) {
  const box = $(containerId);
  if (!box) return;
  promise.then(d => {
    const el = $(containerId);
    if (!el) return;
    try { render(d, el); } catch (e) {
      el.innerHTML = errBox('渲染失败：' + e.message);
      console.error(e);
    }
  }).catch(e => {
    const el = $(containerId);
    if (el) el.innerHTML = errBox(e.message || '请求失败');
  });
}

/* ---------------- 选将 / 选战法 / 选宝物 弹层 ---------------- */
function pickerModal(title, items, render, onPick) {
  const mask = document.createElement('div');
  mask.className = 'mask show';
  mask.style.zIndex = 80;
  mask.innerHTML =
    '<div style="position:fixed;left:0;right:0;bottom:0;top:8vh;background:var(--surface);border-top-left-radius:16px;border-top-right-radius:16px;border:1px solid var(--line);display:flex;flex-direction:column;z-index:81">' +
    '<div style="padding:11px 14px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:10px">' +
    '<b style="font-size:14px">' + esc(title) + '</b><span style="flex:1"></span>' +
    '<button class="mini" data-x="1">关闭</button></div>' +
    '<div style="padding:9px 12px;border-bottom:1px solid var(--line)">' +
    '<input id="pkKw" placeholder="搜索…" style="margin:0" /></div>' +
    '<div id="pkList" class="pklist" style="flex:1;max-height:none;border:none;border-radius:0"></div></div>';
  document.body.appendChild(mask);

  const list = mask.querySelector('#pkList');
  const kw = mask.querySelector('#pkKw');

  function draw() {
    const q = (kw.value || '').trim().toLowerCase();
    const arr = items.filter(it => !q || (it._blob || '').toLowerCase().indexOf(q) >= 0);
    list.innerHTML = arr.length
      ? arr.slice(0, 400).map((it, i) => render(it, i)).join('')
      : '<div class="empty">没有匹配项</div>';
    list.querySelectorAll('[data-pk]').forEach(el => {
      el.onclick = () => {
        const it = items.filter(x => !q || (x._blob || '').toLowerCase().indexOf(q) >= 0)[Number(el.dataset.pk)];
        if (it) { close(); onPick(it); }
      };
    });
  }
  function close() { try { document.body.removeChild(mask); } catch (e) { } }
  kw.oninput = draw;
  mask.querySelector('[data-x]').onclick = close;
  draw();
}

function pickHero(onPick) {
  ensureMeta().then(() => {
    const items = sortHeroesRank(metaHeroes()).map(h => {
      h._blob = [h.name, h.tacticName, h.tacticDesc, h.country, h.system].join(' ');
      return h;
    });
    pickerModal('选择武将', items, h =>
      '<div class="pk" data-pk="' + items.indexOf(h) + '">' +
      '<span style="color:' + qualityColor(h.quality) + ';font-size:11px">' + esc(qualityStars(h.quality)) + '</span>' +
      '<span class="n">' + esc(h.name) + '</span>' +
      '<span class="s">' + esc(h.country || '') + '·' + esc(h.system || '') +
      '<br>Cost ' + num(h.cost) + '</span></div>', h => onPick(h));
  }).catch(e => toast('图鉴加载失败：' + e.message));
}

function pickTactic(onPick) {
  ensureMeta().then(() => {
    const items = metaTactics().map(t => {
      t._blob = [t.name, t.desc, KIND_NAME[t.kind] || t.kind].join(' ');
      return t;
    });
    pickerModal('选择战法', items, t =>
      '<div class="pk" data-pk="' + items.indexOf(t) + '">' +
      '<span style="color:' + qualityColor(t.quality) + ';font-size:11px">' + esc(qualityStars(t.quality)) + '</span>' +
      '<span class="n">' + esc(t.name) + '</span>' +
      '<span class="s">' + esc(KIND_NAME[t.kind] || t.kind || '') + ' · ' + esc(t.probability || '') + '</span></div>',
      t => onPick(t));
  }).catch(e => toast('图鉴加载失败：' + e.message));
}

function pickTreasure(onPick) {
  ensureMeta().then(() => {
    const items = metaTreasures().map(x => {
      x._blob = [x.name, x.type, x.quality, (x.skills || []).join(' ')].join(' ');
      return x;
    });
    pickerModal('选择宝物', items, x =>
      '<div class="pk" data-pk="' + items.indexOf(x) + '">' +
      '<span class="n">' + esc(x.name) + '</span>' +
      '<span class="s">' + esc(x.quality || '') + '<br>' + esc((x.skills || []).join('、')).slice(0, 20) + '</span></div>',
      x => onPick(x));
  }).catch(e => toast('图鉴加载失败：' + e.message));
}

/* ---------------- 阵容编辑器（对齐桌面端 SideEditor / HeroSlot） ---------------- */
/**
 * team 结构（与后端 /api/sim 的 config 完全一致）：
 * { name, morale, heroes:[{heroId, level, troops, position, troopType, tacticIds:[],
 *                           mainTacticLevel, tacticLevels:{}, treasureId, treasureLevel, alloc:{}}] }
 */
function emptyTeam(name, side) {
  return { name: name, morale: 100, heroes: [], _side: side };
}
function slotOf(team, pos) {
  return (team.heroes || []).find(h => h.position === POS_KEY_PC[pos]) || null;
}
function setSlot(team, pos, data) {
  team.heroes = (team.heroes || []).filter(h => h.position !== POS_KEY_PC[pos]);
  if (data) { data.position = POS_KEY_PC[pos]; team.heroes.push(data); }
  team.heroes.sort((a, b) => POS_INDEX_PC[b.position] - POS_INDEX_PC[a.position]);
}
function newHeroCfg(hero, pos) {
  return {
    heroId: hero.id,
    level: 40,
    troops: 10000,
    position: POS_KEY_PC[pos],
    troopType: (hero.availTroops || [''])[0] || '',
    traits: [],
    tacticIds: hero.tacticId ? [hero.tacticId] : [],
    mainTacticLevel: 10,
    tacticLevels: hero.tacticId ? { [String(hero.tacticId)]: 10 } : {},
    treasureId: null,
    treasureLevel: 10,
    alloc: {},
  };
}
function teamConfig(team) {
  return {
    name: (team.name || '').trim() || (team._side === 'A' ? '攻方' : '守方'),
    morale: num(team.morale) || 100,
    heroes: (team.heroes || []).map(h => {
      const c = Object.assign({}, h);
      delete c._hero;
      return c;
    }),
  };
}

/**
 * 渲染一边的阵容编辑卡。onChange 在数据变化时回调。
 * opts: { title, team, onPickSlot(pos), onClearSlot(pos), onTactic(pos,i), onTreasure(pos) }
 */
function teamEditorHtml(team, opt) {
  opt = opt || {};
  const key = opt.key || 'A';
  let h = '<div class="card"><div class="row" style="margin-bottom:6px">' +
    '<b style="font-size:13.5px">' + esc(opt.title || (key === 'A' ? '攻方' : '守方')) + '</b>' +
    '<span class="spacer" style="flex:1"></span>' +
    '<span class="sub2">兵力 ' + fmtN(team.morale) + '% 士气</span></div>';
  POS_ORDER_PC.forEach(pos => {
    const d = slotOf(team, pos);
    const posName = POS_NAME_PC[pos];
    if (!d) {
      h += '<div class="slot"><div class="hd"><span class="ps">' + posName + '</span>' +
        '<span class="empty-slot">未选择武将</span>' +
        '<button class="clr" data-pick="' + key + ':' + pos + '">＋选择</button></div></div>';
      return;
    }
    const hero = metaHero(d.heroId) || {};
    const st = heroStats(hero, d.level);
    const tacs = (d.tacticIds || []).filter(Boolean).map(id => {
      const t = metaTactics().find(x => x.id === id);
      const lv = (d.tacticLevels || {})[String(id)];
      return (t ? t.name : ('#' + id)) + (lv ? ' Lv' + lv : '');
    });
    const tre = d.treasureId ? (metaTreasures().find(x => x.id === d.treasureId) || {}) : null;
    h += '<div class="slot"><div class="hd">' +
      '<span class="ps">' + posName + '</span>' +
      '<span style="color:' + qualityColor(hero.quality) + ';font-size:11px">' + esc(qualityStars(hero.quality)) + '</span>' +
      '<span>' + esc(hero.name || ('#' + d.heroId)) + '</span>' +
      '<button class="clr" data-clear="' + key + ':' + pos + '">换</button></div>' +
      '<div class="ln"><span>等级 <b>' + num(d.level) + '</b>　兵力 <b>' + fmtN(d.troops) + '</b></span>' +
      '<span>' + esc(d.troopType || hero.system || '') + '</span></div>' +
      '<div class="ln"><span>攻 <b>' + fmtN(st['攻击']) + '</b> 防 <b>' + fmtN(st['防御']) +
      '</b> 谋 <b>' + fmtN(st['谋略']) + '</b> 速 <b>' + fmtN(st['速度']) + '</b></span></div>' +
      '<div class="tags">' +
      (tacs.length ? tacs.map((t, i) => '<span class="tag b" data-tac="' + key + ':' + pos + ':' + i + '">' + esc(t) + '</span>').join('')
        : '<span class="tag" data-tac="' + key + ':' + pos + ':0">＋战法</span>') +
      '</div>' +
      '<div class="tags">' +
      (tre ? '<span class="tag g" data-tre="' + key + ':' + pos + '">' + esc(tre.name) + ' Lv' + num(d.treasureLevel) + '</span>'
        : '<span class="tag" data-tre="' + key + ':' + pos + '">＋宝物</span>') +
      '</div></div>';
  });
  h += '</div>';
  return h;
}

/* ---------------- 战斗回放（对齐 desktop-client/client/replay.py） ---------------- */
const STEP_MS = {
  action: 170, attack: 130, normal: 230, active: 260, chase: 200, dot: 190,
  damage: 230, dodge: 200, tactic: 240, buff: 60, summary: 420, end: 900, text: 50,
};
const DMG_KINDS = ['normal', 'active', 'chase', 'dot', 'damage'];
const DMG_COLOR = {
  phys: '#e74c3c', strat: '#3498db', active: '#e74c3c', dot: '#8b7cf6',
  heal: '#2ecc71', true: '#d4af37',
};

function buildSteps(log) {
  const steps = [];
  (log || []).forEach(block => {
    const bkind = block.kind;
    if (bkind === 'prep') return;
    (block.entries || []).forEach(e => {
      const k = e.kind || 'text';
      if (['team', 'unit', 'facility', 'faction', 'systemBonus', 'system', 'speed', 'final'].indexOf(k) >= 0) return;
      if (bkind === 'prepDone') return;
      steps.push({
        kind: k,
        text: e.text || '',
        uid: e.uid,
        source: e.sourceUid,
        target: e.targetUid != null ? e.targetUid : e.uid,
        side: e.side,
        amount: e.amount,
        remaining: e.remaining,
        crit: !!e.crit,
        evaded: !!e.evaded,
        dtype: e.damageType,
        round: block.round || 0,
        block: bkind,
        ms: k === 'summary' ? STEP_MS.summary : (STEP_MS[k] || 60),
        winner: e.winner,
      });
    });
  });
  return steps;
}

const RP = { data: null, steps: [], idx: 0, playing: false, timer: null, speed: 1, units: {}, side: {} };

function rpInit(data) {
  RP.data = data || {};
  RP.steps = buildSteps(RP.data.log);
  RP.idx = 0; RP.playing = false; RP.speed = 1;
  if (RP.timer) { clearTimeout(RP.timer); RP.timer = null; }
  RP.units = {};
  RP.side = {};
  const teams = RP.data.teams || {};
  ['A', 'B'].forEach(s => {
    const t = teams[s] || {};
    RP.side[s] = t.name || (s === 'A' ? '攻方' : '守方');
    (t.heroes || []).forEach(h => {
      RP.units[h.uid] = {
        uid: h.uid, side: s, name: h.name || '?', pos: h.posName || '',
        troop: h.troopName || '', level: h.level,
        init: num(h.initialTroops) || 1, troops: num(h.initialTroops) || 1,
        dead: false, badges: [],
        tactics: (h.tactics || []).map(t => t.name).slice(0, 3),
      };
    });
  });
}

function rpResetUnits() {
  Object.keys(RP.units).forEach(k => {
    const u = RP.units[k];
    u.troops = u.init; u.dead = false; u.badges = [];
  });
}

function rpApply(st) {
  const k = st.kind, u = RP.units[st.uid];
  if (DMG_KINDS.indexOf(k) >= 0 && u) {
    if (st.remaining != null) u.troops = Math.max(0, num(st.remaining));
    else if (st.amount) u.troops = Math.max(0, u.troops - num(st.amount));
    u.dead = u.troops <= 0;
  } else if (k === 'buff' && u) {
    const txt = st.text || '';
    ['获得', '进入'].forEach(mk => {
      if (txt.indexOf(mk) >= 0) {
        let seg = txt.split(mk)[1] || '';
        seg = seg.split('，')[0].split('持续')[0].trim();
        if (seg && u.badges.indexOf(seg) < 0) u.badges = u.badges.concat([seg]).slice(-2);
      }
    });
  } else if (k === 'summary') {
    Object.keys(RP.units).forEach(k2 => { RP.units[k2].badges = []; });
  }
}

function rpUnitHtml(u, acting) {
  const pct = u.init > 0 ? Math.max(0, Math.min(100, u.troops / u.init * 100)) : 0;
  const col = u.side === 'A' ? '#e74c3c' : '#2ecc71';
  return '<div class="rp-unit' + (acting ? ' acting' : '') + (u.dead ? ' dead' : '') + '" data-uid="' + u.uid + '">' +
    '<div class="nm" style="color:' + col + '">' + esc(u.name) + '</div>' +
    '<div class="ps">' + esc(u.pos) + ' · ' + esc(u.troop) + '</div>' +
    '<div class="tr">' + fmtN(u.troops) + '</div>' +
    '<div class="hp"><i style="width:' + pct.toFixed(1) + '%"></i></div>' +
    (u.badges.length ? '<div class="bd">' + u.badges.map(b => '<span>' + esc(b) + '</span>').join('') + '</div>' : '') +
    '</div>';
}

function rpRenderStage() {
  const stage = $('rpStage');
  if (!stage) return;
  const order = { '大营': 0, '中军': 1, '前锋': 2 };
  ['A', 'B'].forEach(() => { });
  const arr = Object.keys(RP.units).map(k => RP.units[k]);
  const a = arr.filter(u => u.side === 'A').sort((x, y) => (order[x.pos] || 0) - (order[y.pos] || 0));
  const b = arr.filter(u => u.side === 'B').sort((x, y) => (order[x.pos] || 0) - (order[y.pos] || 0));
  const acting = RP._acting;
  stage.innerHTML =
    '<div class="rp-side">' + (a.map(u => rpUnitHtml(u, acting === u.uid)).join('') || '<div class="sub2">—</div>') + '</div>' +
    '<div style="text-align:center;color:var(--sub);font-size:11px;padding:3px 0" id="rpRound">' +
    '<b style="color:var(--brand)">' + esc(RP.side.A) + '</b> vs <b style="color:var(--win)">' + esc(RP.side.B) + '</b></div>' +
    '<div class="rp-side">' + (b.map(u => rpUnitHtml(u, acting === u.uid)).join('') || '<div class="sub2">—</div>') + '</div>' +
    '<div id="rpFx" style="position:absolute;inset:0;pointer-events:none"></div>';
  const rl = $('rpRound');
  if (rl && RP._round) rl.innerHTML = '<b style="color:var(--brand)">' + esc(RP.side.A) + '</b> vs <b style="color:var(--win)">' +
    esc(RP.side.B) + '</b>　<span style="color:var(--gold)">第 ' + RP._round + ' 回合</span>';
}

function rpFx(text, color, uid, big) {
  const fx = $('rpFx');
  if (!fx) return;
  if (uid != null) {
    const el = document.querySelector('.rp-unit[data-uid="' + uid + '"]');
    if (el) {
      const r = el.getBoundingClientRect(), fr = fx.getBoundingClientRect();
      const d = document.createElement('div');
      d.className = 'rp-c';
      d.style.left = Math.max(0, r.left - fr.left + r.width / 2 - 20) + 'px';
      d.style.top = Math.max(0, r.top - fr.top + 4) + 'px';
      d.style.color = color || '#fff';
      if (big) d.style.fontSize = '15px';
      d.textContent = text;
      fx.appendChild(d);
      setTimeout(() => { try { fx.removeChild(d); } catch (e) { } }, 820);
      return;
    }
  }
  rpBanner(text);
}

function rpBanner(text) {
  const fx = $('rpFx');
  if (!fx) return;
  const d = document.createElement('div');
  d.className = 'rp-banner';
  d.textContent = text;
  fx.appendChild(d);
  setTimeout(() => { try { fx.removeChild(d); } catch (e) { } }, 1000);
}

function rpStepTo(i, visual) {
  const cur = RP.steps[i];
  if (!cur) return;
  rpApply(cur);
  if (!visual) return;
  RP._acting = null;
  const k = cur.kind;
  if (k === 'action') {
    RP._acting = cur.uid;
    RP._round = cur.round;
  } else if (k === 'attack') {
    RP._acting = cur.target;
  } else if (DMG_KINDS.indexOf(k) >= 0) {
    const amt = cur.evaded ? '规避' : (cur.amount ? '-' + fmtN(cur.amount) : (cur.text || ''));
    rpFx(amt + (cur.crit ? ' 暴击' : ''), DMG_COLOR[cur.dtype] || '#fff', cur.uid, !!cur.crit);
  } else if (k === 'dodge') {
    rpFx('规避', '#9aa0a6', cur.uid);
  } else if (k === 'tactic') {
    rpBanner((cur.text || '').replace(/[【】]/g, ''));
  } else if (k === 'summary') {
    RP._round = cur.round;
    rpBanner(cur.text || '');
  } else if (k === 'end') {
    rpBanner(cur.text || '战斗结束');
  }
}

function rpSeek(i) {
  RP.idx = Math.max(0, Math.min(RP.steps.length, i));
  rpResetUnits();
  RP._round = 0; RP._acting = null;
  for (let k = 0; k < RP.idx; k++) rpStepTo(k, false);
  RP._round = RP.steps[Math.max(0, RP.idx - 1)] ? RP.steps[Math.max(0, RP.idx - 1)].round : 0;
  rpRenderStage();
  rpSyncBar();
}

function rpSyncBar() {
  const bar = $('rpProg');
  if (bar) bar.value = RP.steps.length ? Math.round(RP.idx / RP.steps.length * 1000) : 0;
  const lb = $('rpPos');
  if (lb) lb.textContent = RP.idx + ' / ' + RP.steps.length;
  const pb = $('rpPlay');
  if (pb) pb.textContent = RP.playing ? '⏸ 暂停' : '▶ 播放';
}

function rpTick() {
  if (!RP.playing) return;
  if (RP.idx >= RP.steps.length) {
    RP.playing = false; rpSyncBar(); return;
  }
  const st = RP.steps[RP.idx];
  rpStepTo(RP.idx, true);
  RP.idx++;
  rpRenderStage();
  if (RP.playing) rpSyncBar();
  if (RP.idx < RP.steps.length) {
    RP.timer = setTimeout(rpTick, Math.max(20, (st.ms || 60) / RP.speed));
  } else {
    RP.playing = false; rpSyncBar();
  }
}

function rpPlay() {
  if (RP.idx >= RP.steps.length) { rpSeek(0); }
  RP.playing = true;
  rpSyncBar();
  rpTick();
}
function rpPause() { RP.playing = false; if (RP.timer) clearTimeout(RP.timer); rpSyncBar(); }

/* 战斗回放面板（可嵌在任意页面） */
function replayPanelHtml(data, prefix) {
  rpInit(data);
  const win = data.winner;
  const txt = win === 'A' ? '攻方胜' : (win === 'B' ? '守方胜' : '平局');
  const col = win === 'A' ? 'var(--lose)' : (win === 'B' ? 'var(--win)' : 'var(--gold)');
  let h = '<div class="card"><div class="row">' +
    '<b style="color:' + col + ';font-size:14px">' + esc(txt) + '</b>' +
    '<span class="sub2">' + esc(data.winnerName || '') + ' · ' + fmtN(data.rounds) + ' 回合 · 种子 ' + esc(data.seed == null ? '—' : data.seed) + '</span>' +
    '</div>' +
    '<div class="rp-stage" id="rpStage" style="margin-top:8px"></div>' +
    '<div class="row" style="margin-top:8px;gap:6px">' +
    '<button class="mini" id="rpPlay">▶ 播放</button>' +
    '<button class="mini" id="rpSpeed">1×</button>' +
    '<button class="mini" id="rpRestart">⟲ 重看</button>' +
    '<span style="flex:1"></span><span class="sub2" id="rpPos">0 / ' + RP.steps.length + '</span></div>' +
    '<input type="range" id="rpProg" min="0" max="1000" value="0" style="width:100%;padding:0;margin:6px 0" />' +
    '<div class="rp-line" id="rpLine"></div></div>';
  return h;
}

function replayBind() {
  rpRenderStage();
  rpSyncBar();
  const pb = $('rpPlay'), sp = $('rpSpeed'), rs = $('rpRestart'), pr = $('rpProg');
  if (pb) pb.onclick = () => { RP.playing ? rpPause() : rpPlay(); };
  if (sp) sp.onclick = () => {
    RP.speed = RP.speed === 1 ? 2 : (RP.speed === 2 ? 4 : (RP.speed === 4 ? 0.5 : 1));
    sp.textContent = RP.speed + '×';
  };
  if (rs) rs.onclick = () => { rpPause(); rpSeek(0); };
  if (pr) pr.oninput = () => {
    rpPause();
    rpSeek(Math.round(pr.value / 1000 * RP.steps.length));
  };
}

/* 输出一场推演的双方统计 + 兵力交换比（与桌面端 simulator 页一致） */
function battleStatsHtml(d) {
  const teams = d.teams || {};
  const loss = t => Math.max(0, num(t && t.initialTroops) - num(t && t.troops));
  const la = loss(teams.A), lb = loss(teams.B);
  const ratio = la > 0 ? (lb / la) : (lb > 0 ? null : 0);
  const exTxt = ratio === null ? '∞·无损' : (ratio === 0 ? '—' : ratio.toFixed(2));
  const exCls = ratio === null ? 'pos' : (ratio >= 1 ? 'pos' : 'neg');
  let h = '<div class="stats">' +
    statCardStat('兵力交换比·攻方视角', exTxt, exCls) +
    statCard('攻方损失', la, '') + statCard('守方损失', lb, '') + '</div>';
  ['A', 'B'].forEach(s => {
    const t = teams[s] || {};
    h += '<div class="subt">' + esc(t.name || (s === 'A' ? '攻方' : '守方')) +
      ' <span class="num">' + fmtN(t.troops) + ' / ' + fmtN(t.initialTroops) + '</span></div>';
    (t.heroes || []).forEach(hr => {
      const st = hr.stats || {};
      h += '<div class="hrow ' + (s === 'A' ? 'a' : 'd') + '">' +
        '<span class="p">' + esc(hr.posName || '') + '</span>' +
        '<span class="n">' + esc(hr.name || '') + '</span>' +
        '<span class="lv">Lv' + num(hr.level) + '</span>' +
        '<span class="so">剩余 ' + fmtN(hr.troops) + '</span>' +
        '<span class="sk">输出 ' + fmtN(st.dealt) + '</span>' +
        (st.heal ? '<span class="gr">治疗 ' + fmtN(st.heal) + '</span>' : '') +
        (hr.dead ? '<span class="badge lose">阵亡</span>' : '') +
        '</div>';
    });
  });
  return h;
}
