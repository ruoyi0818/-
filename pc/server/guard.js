// guard.js — 应用层防护（零依赖，纯内存）
//
// 背景：站点挂在 Cloudflare 免费版后面，L3/L4 流量型 DDoS 由 CF 清洗，源站 IP 也不暴露。
// 真正打得到的是「七层小流量」：一个脚本每秒发几个请求就能把单进程 Node 拖死。
// 最要命的两个点（2026-10-31 实测）：
//   1. /auth/login 的 scrypt 校验单次约 378ms 且是同步阻塞 → 3 个并发登录就能堵死事件循环
//   2. 全站没有任何限流，写接口又是公开的
//
// 这里做四件事，都不碰业务逻辑：
//   A. 按 IP + 路由类别做令牌桶限流（不同接口不同额度）
//   B. 全局并发上限 + 单 IP 并发上限（防「慢慢发、占住连接」式耗尽）
//   C. 反复触发的 IP 临时封禁（10 分钟内被拦 40 次 → 封 15 分钟）
//   D. 登录失败渐进锁定（给 features.js 的登录路由用，必须在校验密码【之前】调用）
//
// 放行规则：来自 loopback 且没有 CF 头 = 本机工具（自测脚本 / 计划任务 / curl），直接放行。
// 从公网来的请求都经 cloudflared，源地址是 127.0.0.1 但一定带 cf-connecting-ip，不会被误放行。

'use strict';

// 额度按「单人正常使用」和「一个小同盟共用同一出口 IP」两种情况取大值：
// 30 人挤在同一个 WiFi 下，live 页每 2 秒轮询一次就是 900 次/分钟，所以读类必须给足。
// 2026-11-06 调整：之前「不管点哪都提示请求频繁」，根因是读类额度偏紧 + 任何一次超限都计入
// 封禁计数，一个页面打开时的并发请求（几十个）就能把 IP 打进 15 分钟封禁，之后所有请求全 429。
// 现在的策略：
//   1. 读类/页面额度大幅放宽（真实用户正常浏览不可能达到）；
//   2. 只有「写 / 登录 / 重活」超限才记违规，读类超限只拒绝当前请求，不累计封禁；
//   3. 封禁时长缩短到 5 分钟，避免误封后长时间不可用。
const DEFAULT_CLASSES = {
  // 登录：同盟十几个人挤在同一个 WiFi 下同时登录，出口 IP 是同一个。
  // 真正防爆破靠下面的「按账号锁定」，那才是按人算的。
  auth: { window: 60, max: 40 },
  // 注册：带内政截图的大请求，卡死一点
  signup: { window: 300, max: 8 },
  // 重活：OCR（单图 25MB）/ 战斗模拟 / 对比
  heavy: { window: 60, max: 180 },
  // 其它写接口
  write: { window: 60, max: 900 },
  // 读接口（含 live 轮询）：30 人共用一个出口 IP、每 2 秒轮询也只是 900 次/分钟
  read: { window: 60, max: 9000 },
  // 页面与静态资源
  page: { window: 60, max: 12000 }
};

const DEFAULTS = {
  classes: DEFAULT_CLASSES,
  maxInflight: 200,        // 全站在途请求上限
  maxInflightPerIp: 80,    // 单 IP 在途请求上限（一个页面打开就有几十个并发）
  banAfter: 30,            // 触发限流次数达到这个数（仅统计写/登录/重活）
  banWindow: 600,          // 统计窗口（秒）
  banTime: 300,            // 封禁时长（秒）
  maxTracked: 20000,       // IP 记录上限，防内存膨胀
  force: process.env.CRM_GUARD_FORCE === '1'
};

function classify(req) {
  const p = req.path;
  const m = req.method;
  if (p === '/api/platform/auth/login' && m === 'POST') return 'auth';
  if (p === '/api/platform/auth/register' && m === 'POST') return 'signup';
  if (p.startsWith('/api/platform/ocr/')) return 'heavy';
  if (p.startsWith('/api/sim')) return 'heavy';
  if (p.startsWith('/api/platform/compare')) return 'heavy';
  if (p.startsWith('/api')) return m === 'GET' || m === 'HEAD' ? 'read' : 'write';
  return 'page';
}

function isLoopback(addr) {
  if (!addr) return false;
  const a = String(addr);
  return a === '::1' || a === '127.0.0.1' || a.startsWith('127.') || a.startsWith('::ffff:127.');
}

function createGuard(opts) {
  const cfg = Object.assign({}, DEFAULTS, opts || {});
  const classes = Object.assign({}, DEFAULT_CLASSES, (opts && opts.classes) || {});

  const buckets = new Map();   // ip -> { seen, cls: { auth: {n, reset}, ... }, viol: [ts], bannedUntil }
  const loginMap = new Map();  // "ip:1.2.3.4" / "u:name" -> { n, last, until }
  let inflight = 0;
  let inflightPeak = 0;
  const perIp = new Map();     // ip -> 在途数

  const stat = {
    blockedTotal: 0,
    blockedByClass: Object.create(null),
    concurrencyRejects: 0,
    banRejects: 0,
    loginsBlocked: 0,
    startedAt: new Date().toISOString()
  };

  function rec(ip, nowSec) {
    let r = buckets.get(ip);
    if (!r) {
      if (buckets.size >= cfg.maxTracked) evict();
      r = { seen: nowSec, cls: Object.create(null), viol: [], bannedUntil: 0 };
      buckets.set(ip, r);
    }
    r.seen = nowSec;
    return r;
  }

  function evict() {
    // 先删 10 分钟没动静的，还不够就删最老的 10%
    const nowSec = Date.now() / 1000;
    for (const [k, v] of buckets) {
      if (nowSec - v.seen > 600 && !(v.bannedUntil > nowSec)) buckets.delete(k);
    }
    if (buckets.size >= cfg.maxTracked) {
      const arr = [...buckets.entries()].sort((a, b) => a[1].seen - b[1].seen);
      const drop = Math.max(1, Math.floor(arr.length * 0.1));
      for (let i = 0; i < drop; i++) buckets.delete(arr[i][0]);
    }
  }

  function violation(r, nowSec, cls) {
    // 读类 / 页面类超限不算「恶意」：一个 SPA 打开就是几十个请求，
    // 把它计入封禁会让正常用户莫名其妙被停用。只拒绝当次请求。
    if (cls === 'read' || cls === 'page') return;
    r.viol.push(nowSec);
    const cutoff = nowSec - cfg.banWindow;
    while (r.viol.length && r.viol[0] < cutoff) r.viol.shift();
    if (r.viol.length >= cfg.banAfter && !(r.bannedUntil > nowSec)) {
      r.bannedUntil = nowSec + cfg.banTime;
      r.viol.length = 0;
      console.warn(`[guard] IP 封禁 ${cfg.banTime}s（${cfg.banWindow}s 内被拦 ${cfg.banAfter} 次）`);
    }
  }

  function deny(res, status, msg, retryAfter) {
    if (res.headersSent) return;
    // 不再读请求体，直接断掉这条连接，避免半开连接堆积
    res.set('Connection', 'close');
    if (retryAfter) res.set('Retry-After', String(Math.max(1, Math.ceil(retryAfter))));
    res.status(status).json({ error: msg, retryAfter: retryAfter ? Math.ceil(retryAfter) : undefined });
  }

  function ipOf(req) {
    // cloudflared 会把真实客户端 IP 放在 cf-connecting-ip（CF 边缘写入，客户端伪造会被覆盖）
    const cf = req.headers['cf-connecting-ip'];
    if (cf) return String(cf).trim().slice(0, 60);
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const first = String(xff).split(',')[0].trim();
      if (first) return first.slice(0, 60);
    }
    return String((req.socket && req.socket.remoteAddress) || 'unknown');
  }

  function isTrustedLocal(req) {
    if (cfg.force) return false;
    // 只认「本机连进来且没有 CF 头」= 自测脚本 / 计划任务 / 本机 curl
    return isLoopback(req.socket && req.socket.remoteAddress) && !req.headers['cf-connecting-ip'];
  }

  function middleware(req, res, next) {
    const nowSec = Date.now() / 1000;

    if (isTrustedLocal(req)) {
      // 本机工具完全放行，但并发计数仍然要算，否则统计不准
      return track(req, res, next, '127.0.0.1');
    }

    const ip = ipOf(req);
    const r = rec(ip, nowSec);

    if (r.bannedUntil > nowSec) {
      stat.banRejects++;
      stat.blockedTotal++;
      return deny(res, 429, '访问过于频繁，请稍后再试', r.bannedUntil - nowSec);
    }

    // 全局 + 单 IP 并发上限
    if (inflight >= cfg.maxInflight) {
      stat.concurrencyRejects++;
      stat.blockedTotal++;
      return deny(res, 503, '服务器繁忙，请稍后重试', 2);
    }
    const cur = perIp.get(ip) || 0;
    if (cur >= cfg.maxInflightPerIp) {
      stat.concurrencyRejects++;
      stat.blockedTotal++;
      violation(r, nowSec, 'read');
      return deny(res, 429, '并发请求过多，请稍后重试', 3);
    }

    // 令牌桶（按固定窗口计数，够用且省内存）
    const cls = classify(req);
    const spec = classes[cls] || classes.read;
    let b = r.cls[cls];
    if (!b || nowSec >= b.reset) {
      b = { n: 0, reset: nowSec + spec.window };
      r.cls[cls] = b;
    }
    b.n++;
    if (b.n > spec.max) {
      stat.blockedTotal++;
      stat.blockedByClass[cls] = (stat.blockedByClass[cls] || 0) + 1;
      violation(r, nowSec, cls);
      return deny(res, 429, '请求过于频繁，请稍后再试', b.reset - nowSec);
    }

    return track(req, res, next, ip);
  }

  function track(req, res, next, ip) {
    inflight++;
    if (inflight > inflightPeak) inflightPeak = inflight;
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      inflight--;
      const n = (perIp.get(ip) || 1) - 1;
      if (n <= 0) perIp.delete(ip); else perIp.set(ip, n);
    };
    res.on('finish', finish);
    res.on('close', finish);
    next();
  }

  // ---------- 登录失败锁定（给 features.js 用）----------
  // 必须在【校验密码之前】调用，否则 scrypt 的 378ms 已经付出去了。
  // 两套阈值，因为维度不同：
  //   账号维度要严（防爆破某个具体账号），但仍要允许用户手抖几次；
  //   IP 维度要松（十几个人共用一个出口 IP，5 个人各错 1 次不等于攻击）。
  const ACCOUNT_LEVELS = [
    { n: 20, lock: 1800 },
    { n: 12, lock: 600 },
    { n: 8, lock: 120 },
    { n: 5, lock: 30 }
  ];
  const IP_LEVELS = [
    { n: 60, lock: 900 },
    { n: 30, lock: 300 },
    { n: 15, lock: 60 }
  ];
  const DECAY = 900; // 15 分钟没再错就清零

  function lockOf(n, levels) {
    for (const lv of levels) if (n >= lv.n) return lv.lock;
    return 0;
  }

  function loginKeyState(key, nowSec) {
    let s = loginMap.get(key);
    if (!s) return null;
    if (nowSec - s.last > DECAY) { loginMap.delete(key); return null; }
    return s;
  }

  function loginCheck(ip, username) {
    const nowSec = Date.now() / 1000;
    const keys = [`ip:${ip}`];
    const uname = username ? String(username).trim().toLowerCase().slice(0, 60) : '';
    if (uname) keys.push(`u:${uname}`);
    let wait = 0;
    for (const k of keys) {
      const s = loginKeyState(k, nowSec);
      if (s && s.until > nowSec) wait = Math.max(wait, s.until - nowSec);
    }
    if (wait > 0) {
      stat.loginsBlocked++;
      return { retryAfter: Math.ceil(wait) };
    }
    return null;
  }

  function loginFail(ip, username) {
    const nowSec = Date.now() / 1000;
    const keys = [`ip:${ip}`];
    const uname = username ? String(username).trim().toLowerCase().slice(0, 60) : '';
    if (uname) keys.push(`u:${uname}`);
    for (const k of keys) {
      let s = loginKeyState(k, nowSec);
      if (!s) { s = { n: 0, last: nowSec, until: 0 }; loginMap.set(k, s); }
      s.n++;
      s.last = nowSec;
      const lock = lockOf(s.n, k.startsWith('u:') ? ACCOUNT_LEVELS : IP_LEVELS);
      if (lock) s.until = Math.max(s.until, nowSec + lock);
    }
    if (loginMap.size > cfg.maxTracked) {
      const arr = [...loginMap.entries()].sort((a, b) => a[1].last - b[1].last);
      for (let i = 0; i < Math.floor(arr.length * 0.1); i++) loginMap.delete(arr[i][0]);
    }
  }

  function loginOk(ip, username) {
    loginMap.delete(`ip:${ip}`);
    const uname = username ? String(username).trim().toLowerCase().slice(0, 60) : '';
    if (uname) loginMap.delete(`u:${uname}`);
  }

  function stats() {
    const nowSec = Date.now() / 1000;
    let banned = 0;
    for (const v of buckets.values()) if (v.bannedUntil > nowSec) banned++;
    return {
      inflight,
      inflightPeak,
      trackedIps: buckets.size,
      bannedIps: banned,
      ...stat,
      limits: classes,
      maxInflight: cfg.maxInflight,
      maxInflightPerIp: cfg.maxInflightPerIp
    };
  }

  const timer = setInterval(() => { try { evict(); } catch (e) { /* ignore */ } }, 60000);
  if (timer.unref) timer.unref();

  return {
    middleware, ipOf, loginCheck, loginFail, loginOk, stats,
    config: cfg
  };
}

const guard = createGuard();
module.exports = guard;
module.exports.createGuard = createGuard;
