/* download_hub.js — 本站统一下载代理
 * ==================================================================
 * 目标：
 *   1. 网页端 / 官网不再暴露第三方网盘链接，统一走本站 /download/<key>；
 *   2. 「最新版」由服务端按文件名自动挑选，上传新包后无需改前端；
 *   3. 所有下载共享 16 Mbps 总带宽，避免占满上行；
 *   4. 只暴露白名单安装包，带频率 / 并发 / Range / 审计等防护。
 *
 * 路由（server.js 同时挂 /api/download 与 /download）：
 *   GET /packages        最新包清单（JSON）
 *   GET /info/:key       单个包元数据 + sha256
 *   GET /stats           运行时统计
 *   GET /:key            实际下载（支持单段 Range）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const mirror = require('./mirror');

// 【2026-11-26】COS 直链镜像：配置了 deploy/download_mirrors.json 的 base 后，
// HTTPS + GET + 无 Range 的请求 302 到 COS 香港桶直链（国内快），其余回落本站直出。

// 下载限速已解除：默认 0 = 不限速（直出全带宽）。
// 需要临时限速时用 CRM_DOWNLOAD_RATE=<bytes/s> 打开（例如 1920000 ≈ 16Mbps）。
const RATE_BPS = Math.max(0, Number(process.env.CRM_DOWNLOAD_RATE || 0));
const BURST_BYTES = RATE_BPS * 2;          // 允许 2 秒突发
const CHUNK = 64 * 1024;
const MAX_GLOBAL = 40;                      // 全站同时下载数（放宽，避免发版时 429）
const MAX_PER_IP = 4;
const REQ_WINDOW = 300 * 1000;              // 单 IP 5 分钟窗口
const REQ_MAX = 30;
const BAN_AFTER = 6;
const BAN_TIME = 10 * 60 * 1000;

// key -> 文件名规则。只有匹配白名单的文件才会被暴露，杜绝任意路径读取。
const SPECS = {
  'win-client': {
    label: 'Windows 客户端',
    re: /^windows-client-64-(\d{8}[a-z]?)\.exe$/i,
    ext: '.exe',
    mime: 'application/vnd.microsoft.portable-executable'
  },
  'win-capture': {
    label: 'Windows 数据端',
    re: /^dataend-setup-(\d{8,}[a-z]?)\.exe$/i,
    ext: '.exe',
    mime: 'application/vnd.microsoft.portable-executable'
  },
  'win-query': {
    label: 'Windows 查询端',
    re: /^teams-windows-(\d+(?:\.\d+){2,3})\.exe$/i,
    ext: '.exe',
    mime: 'application/vnd.microsoft.portable-executable'
  },
  android: {
    label: '安卓客户端',
    re: /^android-client-(\d+(?:\.\d+){2,3})\.apk$/i,
    ext: '.apk',
    mime: 'application/vnd.android.package-archive'
  },
  'android-query': {
    label: '安卓查询端',
    re: /^teams-android-(\d+(?:\.\d+){2,3})\.apk$/i,
    ext: '.apk',
    mime: 'application/vnd.android.package-archive'
  }
};

function cmpVersion(a, b) {
  // 同时兼容 1.8.4 与 20261124b：按数字段 / 字母段逐段比，
  // 保证 20261124b 排在 20261124 之后（否则旧包会被误选为最新）。
  const ta = String(a || '').match(/\d+|[A-Za-z]+/g) || [];
  const tb = String(b || '').match(/\d+|[A-Za-z]+/g) || [];
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    const x = ta[i], y = tb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
      const d = Number(x) - Number(y);
      if (d) return d > 0 ? 1 : -1;
    } else {
      const s = String(x).localeCompare(String(y));
      if (s) return s > 0 ? 1 : -1;
    }
  }
  return 0;
}

// 【2026-11-25】显式锁定：deploy/download_pins.json 里填了精确文件名的 key，
// 只认该文件，即使目录里出现版本号更大的测试包/新壳也不会被误选为公开下载。
// 文件不存在或某项为空时，该项继续走自动选最新（保持"上传即生效"的便利）。
const PINS_FILE = path.resolve(__dirname, '..', 'deploy', 'download_pins.json');
let pinsCache = null;
let pinsMtime = 0;
function readPins() {
  try {
    const st = fs.statSync(PINS_FILE);
    if (!pinsCache || st.mtimeMs !== pinsMtime) {
      pinsCache = JSON.parse(fs.readFileSync(PINS_FILE, 'utf8'));
      pinsMtime = st.mtimeMs;
    }
  } catch (e) { pinsCache = pinsCache || {}; }
  return pinsCache || {};
}

function clientIp(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').split(',')[0].trim();
  if (cf) return cf;
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xf) return xf;
  return String((req.socket && req.socket.remoteAddress) || req.ip || 'unknown').replace(/^::ffff:/, '');
}

function createHub(opts) {
  const o = opts || {};
  const dir = o.dir || path.resolve(__dirname, '..', 'server', 'uploads', 'official');
  const audit = typeof o.audit === 'function' ? o.audit : function () {};
  const rate = Math.max(0, Number(o.rate === undefined ? RATE_BPS : o.rate));

  let cache = null;
  let cacheAt = 0;
  let tokens = rate * 2;
  let lastRefill = Date.now();
  let inflight = 0;
  const ipMap = new Map();
  const hashCache = new Map();
  const stat = { startedAt: new Date().toISOString(), requests: 0, served: 0, bytes: 0, blocked: 0, rejected429: 0, rangeRejects: 0, active: 0, peakActive: 0 };
  const ipState = new Map();

  function scan() {
    const now = Date.now();
    if (cache && now - cacheAt < 30000) return cache;
    const found = Object.create(null);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { names = []; }
    for (const key of Object.keys(SPECS)) {
      const spec = SPECS[key];
      const hits = [];
      for (const name of names) {
        const m = name.match(spec.re);
        if (!m) continue;
        let st;
        try { st = fs.statSync(path.join(dir, name)); } catch (e) { continue; }
        if (!st.isFile() || st.size < 1024) continue;
        hits.push({ key, name, version: m[1], size: st.size, mtimeMs: st.mtimeMs, path: path.join(dir, name) });
      }
      if (!hits.length) continue;
      hits.sort((a, b) => cmpVersion(a.version, b.version) || a.mtimeMs - b.mtimeMs);
      let chosen = hits[hits.length - 1];
      // 显式锁定优先：pin 指定的文件名若在目录中存在，强制用它
      const pin = readPins()[key];
      if (pin) {
        const locked = hits.find(h => h.name === pin);
        if (locked) chosen = locked;
      }
      // 【2026-11-26】url 带 ?v=<版本>：固定路径 /download/android 会被部分手机浏览器 /
      // 国产下载器按 URL 复用本地已下载的旧文件（表现为「点了下载，装完还是 1.8.5」）。
      // 版本号进 query 后每次发版都是新的 URL，从根上避开这类缓存。
      found[key] = Object.assign({}, chosen, {
        label: spec.label, mime: spec.mime, ext: spec.ext,
        url: '/download/' + key + '?v=' + encodeURIComponent(String(chosen.version || '')),
        pinned: !!(pin && chosen && chosen.name === pin)
      });
    }
    cache = found;
    cacheAt = now;
    return found;
  }

  function invalidate() { cache = null; cacheAt = 0; }

  function sha256Of(item) {
    const k = item.path + ':' + item.size + ':' + item.mtimeMs;
    const hit = hashCache.get(k);
    if (hit) return hit;
    const h = crypto.createHash('sha256').update(fs.readFileSync(item.path)).digest('hex');
    if (hashCache.size > 16) hashCache.clear();
    hashCache.set(k, h);
    return h;
  }

  function acquire(n) {
    // rate<=0：不限速，直接放行（2026-11-26 起默认行为）
    if (!(rate > 0)) return Promise.resolve();
    return new Promise(resolve => {
      const tick = () => {
        const now = Date.now();
        tokens = Math.min(BURST_BYTES, tokens + (now - lastRefill) / 1000 * rate);
        lastRefill = now;
        if (tokens >= n) { tokens -= n; resolve(); return; }
        const wait = Math.max(4, Math.ceil((n - tokens) / rate * 1000));
        setTimeout(tick, wait);
      };
      tick();
    });
  }

  function allow(ip) {
    const now = Date.now();
    let s = ipMap.get(ip);
    if (!s) {
      if (ipMap.size > 20000) ipMap.clear();
      s = { tokens: REQ_MAX, last: now, viol: [], banUntil: 0 };
      ipMap.set(ip, s);
    }
    if (s.banUntil > now) return { ok: false, retry: Math.ceil((s.banUntil - now) / 1000), reason: 'banned' };
    const elapsed = now - s.last;
    if (elapsed > 0) {
      s.tokens = Math.min(REQ_MAX, s.tokens + elapsed / (REQ_WINDOW / REQ_MAX));
      s.last = now;
    }
    if (s.tokens >= 1) { s.tokens -= 1; return { ok: true, state: s }; }
    s.viol = s.viol.filter(t => now - t < REQ_WINDOW);
    s.viol.push(now);
    if (s.viol.length >= BAN_AFTER) {
      s.banUntil = now + BAN_TIME;
      s.viol = [];
      stat.blocked++;
    }
    return { ok: false, retry: 30, reason: 'rate' };
  }

  /**
   * 是否走对象存储镜像。
   * 只认应用内更新器（OkHttp UA）与显式 ?mirror=1：
   * 浏览器下载必须保留 .apk 文件名，而镜像对象是 .bin（OSS 禁分发 .apk），
   * 让浏览器 302 过去会存成 .bin、装了打不开。
   */
  function wantsMirror(req) {
    if (String((req.query && req.query.mirror) || '') === '1') return true;
    const ua = String(req.headers['user-agent'] || '');
    return /okhttp|stzb-apk|stzb-app/i.test(ua);
  }

  function reject(res, code, msg, retry) {
    if (retry) res.setHeader('Retry-After', String(retry));
    stat.rejected429++;
    res.status(code).json({ ok: false, error: msg, code: code === 429 ? 'DOWNLOAD_LIMIT' : 'BAD_RANGE' });
  }

  function publicItem(it, withHash) {
    return {
      key: it.key, label: it.label, version: it.version, size: it.size,
      filename: it.name, url: it.url, mime: it.mime,
      updatedAt: new Date(it.mtimeMs).toISOString(),
      sha256: withHash ? sha256Of(it) : undefined
    };
  }

  const router = express.Router();

  router.get('/packages', (req, res) => {
    const all = scan();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, rateLimitMbps: rate > 0 ? Math.round(rate * 8 / 1000000 * 10) / 10 : 0,
      unlimited: !(rate > 0), items: Object.keys(all).map(k => publicItem(all[k], false)) });
  });

  router.get('/stats', (req, res) => {
    res.json({ ok: true, stat: Object.assign({}, stat, { active: inflight, tokens: Math.floor(tokens) }) });
  });

  router.get('/info/:key', (req, res) => {
    const it = scan()[String(req.params.key || '')];
    if (!it) return res.status(404).json({ ok: false, error: '没有这个下载项' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, item: publicItem(it, true) });
  });

  router.get('/:key', async (req, res) => {
    const key = String(req.params.key || '');
    const ip = clientIp(req);
    const it = scan()[key];
    if (!it) return res.status(404).json({ ok: false, error: '下载项不存在或尚未上传安装包' });

    const gate = allow(ip);
    if (!gate.ok) return reject(res, 429, gate.reason === 'banned'
      ? '下载过于频繁，已被临时限制，请稍后再试' : '下载请求过于频繁，请稍后再试', gate.retry);

    // 【2026-12-02】COS 镜像分支提到并发闸门之前：
    //   1) 302 到 OSS 不占本机上行，inflight/active 的容量统计对它没有意义；
    //   2) 客户端现在按 6 段并发下载，一段一个请求，先过 MAX_PER_IP(4) 会自己把自己拦住。
    //   带 Range 也放行 —— OSS 原生支持分段/断点，比本机直出快得多。
    //   ⚠️ 只给「应用内更新器」走镜像（UA=okhttp）：
    //      OSS 默认域名禁分发 .apk，镜像对象必须叫 .bin，浏览器直接下会存成 .bin，
    //      文件名不对用户装不了。网页下载继续走本地直出（文件名正确，只是慢些）。
    //      ?mirror=1 可手动强制走镜像，便于排查。
    if (req.method === 'GET' && wantsMirror(req)) {
      const u = mirror.packageUrl(key, it.name);
      if (u && mirror.isHttpsReq(req)) {
        stat.mirrored = (stat.mirrored || 0) + 1;
        audit(req, 'download', {
          targetType: 'package', targetId: key, targetName: it.name,
          detail: `镜像302 ${it.name} ${it.version} ${ip}${req.headers.range ? ' range=' + req.headers.range : ''}`
        });
        res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        return res.redirect(302, u);
      }
    }

    if (inflight >= MAX_GLOBAL) return reject(res, 429, '当前下载人数较多，请稍后再试', 20);
    const curIp = ipMap.get(ip) || { active: 0 };
    if ((curIp.active || 0) >= MAX_PER_IP) return reject(res, 429, '同一网络同时下载任务过多', 20);

    let start = 0;
    let end = it.size - 1;
    let status = 200;
    const range = req.headers.range;
    if (range) {
      if (Array.isArray(range) || range.indexOf(',') !== -1) {
        stat.rangeRejects++;
        return reject(res, 416, '不支持多段下载');
      }
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!m) { stat.rangeRejects++; return reject(res, 416, 'Range 格式不正确'); }
      if (m[1] === '' && m[2] === '') { stat.rangeRejects++; return reject(res, 416, 'Range 格式不正确'); }
      if (m[1] === '') {
        const suffix = Number(m[2]);
        if (!Number.isFinite(suffix) || suffix <= 0) { stat.rangeRejects++; return reject(res, 416, 'Range 超出范围'); }
        start = Math.max(0, it.size - suffix);
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? it.size - 1 : Number(m[2]);
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || start >= it.size || end < start || end >= it.size) {
        stat.rangeRejects++;
        res.setHeader('Content-Range', 'bytes */' + it.size);
        return reject(res, 416, 'Range 超出文件大小');
      }
      status = 206;
    }

    inflight++;
    curIp.active = (curIp.active || 0) + 1;
    ipMap.set(ip, curIp);
    stat.requests++;
    stat.active = inflight;
    if (inflight > stat.peakActive) stat.peakActive = inflight;

    let finished = false;
    const release = () => {
      if (finished) return;
      finished = true;
      inflight = Math.max(0, inflight - 1);
      curIp.active = Math.max(0, (curIp.active || 1) - 1);
      stat.active = inflight;
    };
    res.on('close', release);
    res.on('finish', release);

    const safeName = it.name.replace(/[^\x20-\x7e]/g, '_');
    res.status(status);
    res.setHeader('Content-Type', it.mime);
    res.setHeader('Content-Length', String(end - start + 1));
    res.setHeader('Accept-Ranges', 'bytes');
    if (status === 206) res.setHeader('Content-Range', `bytes ${start}-${end}/${it.size}`);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(it.name)}`);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Download-Options', 'noopen');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'");

    if (req.method === 'HEAD') { res.end(); return; }

    audit(req, 'download', {
      targetType: 'package', targetId: key, targetName: it.name,
      detail: `本站代理下载 ${it.name} ${it.version} ${status === 206 ? 'range' : 'full'} ${ip}`
    });

    const stream = fs.createReadStream(it.path, { start, end });
    stream.on('error', () => { if (!res.headersSent) res.status(500).json({ ok: false, error: '读取安装包失败' }); else res.destroy(); });
    // 不限速：直接管道输出（零拷贝背压），只统计字节数
    if (!(rate > 0)) {
      stream.on('data', (c) => { stat.bytes += c.length; });
      stream.on('end', () => { stat.served++; });
      stream.pipe(res);
      return;
    }
    try {
      for await (const chunk of stream) {
        if (res.destroyed) { stream.destroy(); break; }
        let off = 0;
        while (off < chunk.length) {
          const n = Math.min(CHUNK, chunk.length - off);
          await acquire(n);
          if (res.destroyed) { stream.destroy(); break; }
          if (!res.write(chunk.slice(off, off + n))) {
            await new Promise(resolve => {
              const timer = setTimeout(resolve, 1500);
              const done = () => { clearTimeout(timer); resolve(); };
              res.once('drain', done);
              res.once('close', done);
            });
          }
          off += n;
          stat.bytes += n;
        }
      }
      if (!res.destroyed) res.end();
      stat.served++;
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ ok: false, error: '下载失败' });
      else res.destroy();
    }
  });

  // /uploads 直链也走同一令牌桶，避免有人绕过 /download 代理跑满带宽。
  // 这里不限制文件名（老公告/头像仍在用），只限速 + 频控 + 并发。
  function uploadThrottle(req, res, next) {
    const ip = clientIp(req);
    const gate = allow(ip);
    if (!gate.ok) return reject(res, 429, gate.reason === 'banned'
      ? '访问过于频繁，已被临时限制' : '下载请求过于频繁，请稍后再试', gate.retry);
    if (inflight >= MAX_GLOBAL) return reject(res, 429, '当前下载人数较多，请稍后再试', 20);
    const curIp = ipMap.get(ip) || { active: 0 };
    if ((curIp.active || 0) >= MAX_PER_IP) return reject(res, 429, '同时下载任务过多', 20);

    inflight++;
    curIp.active = (curIp.active || 0) + 1;
    ipMap.set(ip, curIp);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      inflight = Math.max(0, inflight - 1);
      curIp.active = Math.max(0, (curIp.active || 1) - 1);
      stat.active = inflight;
    };
    res.on('close', release);
    res.on('finish', release);

    // 不限速时不再逐块包 Promise 链（大文件下这层包装本身就有开销）
    if (!(rate > 0)) { next(); return; }

    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    let chain = Promise.resolve();
    const toBuf = (chunk, enc) => Buffer.isBuffer(chunk)
      ? chunk : Buffer.from(chunk, typeof enc === 'string' ? enc : undefined);
    const gated = (chunk, enc, cb) => {
      if (!chunk) { if (typeof enc === 'function') enc(); else if (typeof cb === 'function') cb(); return true; }
      const buf = toBuf(chunk, enc);
      chain = chain.then(() => acquire(buf.length)).then(() => {
        stat.bytes += buf.length;
        if (res.destroyed) return;
        if (typeof enc === 'function') origWrite(buf, enc);
        else if (typeof cb === 'function') origWrite(buf, undefined, cb);
        else origWrite(buf);
      });
      return true;
    };
    res.write = gated;
    res.end = function (chunk, enc, cb) {
      if (chunk) {
        const buf = toBuf(chunk, enc);
        chain = chain.then(() => acquire(buf.length)).then(() => {
          stat.bytes += buf.length;
          if (res.destroyed) return;
          if (typeof enc === 'function') origEnd(buf, enc);
          else if (typeof cb === 'function') origEnd(buf, undefined, cb);
          else origEnd(buf);
        });
      } else {
        chain = chain.then(() => {
          if (res.destroyed) return;
          if (typeof enc === 'function') origEnd(enc);
          else if (typeof cb === 'function') origEnd(undefined, cb);
          else origEnd();
        });
      }
      return res;
    };
    next();
  }

  return { router, uploadThrottle, scan, invalidate, publicItem, stat, rate };
}

module.exports = { createHub, SPECS, RATE_BPS };
