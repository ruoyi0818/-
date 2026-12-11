// express.js — 浏览器版 express（只实现本项目用到的子集）
//
// 目标：server/ 里 246 条 `app.use / router.get(...)` 一行不改就能跑。
// 差别只在于「请求从哪来」：真实环境是 socket，这里是 JS 直接调用
// （app.__handle(method, url, body, headers) -> Promise<{status, body}>）。
// 所以没有端口、没有 HTTP 序列化、没有 JSON 往返。

const URL_RE = /^(?:[a-z]+:\/\/[^/]+)?([^?#]*)(?:\?([^#]*))?/i;

function parseQuery(qs) {
  const out = {};
  if (!qs) return out;
  for (const pair of qs.split('&')) {
    if (!pair) continue;
    const i = pair.indexOf('=');
    const k = i < 0 ? pair : pair.slice(0, i);
    const v = i < 0 ? '' : pair.slice(i + 1);
    const key = decodeURIComponent(k.replace(/\+/g, ' '));
    const val = decodeURIComponent(v.replace(/\+/g, ' '));
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      if (Array.isArray(out[key])) out[key].push(val);
      else out[key] = [out[key], val];
    } else {
      out[key] = val;
    }
  }
  return out;
}

function normalizePath(p) {
  let s = String(p || '/');
  const i = s.indexOf('?');
  if (i >= 0) s = s.slice(0, i);
  if (!s) s = '/';
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s || '/';
}

/** 前缀匹配（app.use 用）。返回剥离前缀后的剩余路径；不匹配返回 null */
function matchPrefix(mount, path) {
  const m = normalizePath(mount);
  const p = normalizePath(path);
  if (m === '/' || m === '') return p;
  if (p === m) return '/';
  if (p.startsWith(m + '/')) return p.slice(m.length) || '/';
  return null;
}

/** 精确路由匹配（get/post 用）。支持 :param 与 '*' */
function matchRoute(pattern, path) {
  const pat = normalizePath(pattern);
  const p = normalizePath(path);
  if (pat === '*') return {};
  if (pat === p) return {};
  const pp = pat.split('/');
  const ap = p.split('/');
  if (pp.length !== ap.length) return null;
  const params = {};
  for (let i = 0; i < pp.length; i++) {
    const seg = pp[i];
    if (seg && seg[0] === ':') {
      params[seg.slice(1)] = decodeURIComponent(ap[i] || '');
    } else if (seg !== ap[i]) {
      return null;
    }
  }
  return params;
}

/* ---------------- 响应对象 ---------------- */

function guessType(p) {
  const s = String(p).toLowerCase();
  if (s.endsWith('.html')) return 'text/html; charset=utf-8';
  if (s.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (s.endsWith('.css')) return 'text/css; charset=utf-8';
  if (s.endsWith('.json')) return 'application/json; charset=utf-8';
  if (s.endsWith('.png')) return 'image/png';
  if (s.endsWith('.jpg') || s.endsWith('.jpeg')) return 'image/jpeg';
  if (s.endsWith('.webp')) return 'image/webp';
  if (s.endsWith('.svg')) return 'image/svg+xml';
  if (s.endsWith('.mp3')) return 'audio/mpeg';
  return 'application/octet-stream';
}

function makeRes(resolve) {
  const res = {
    statusCode: 200,
    headers: {},
    locals: {},
    app: null,
    _sent: false,
    status(code) { res.statusCode = Number(code) || 200; return res; },
    setHeader(k, v) { res.headers[String(k).toLowerCase()] = v; return res; },
    set(k, v) {
      if (typeof k === 'object') { Object.keys(k).forEach(x => res.setHeader(x, k[x])); return res; }
      return res.setHeader(k, v);
    },
    get(k) { return res.headers[String(k).toLowerCase()]; },
    type(t) { res.headers['content-type'] = t; return res; },
    json(body) {
      if (res._sent) return res;
      res._sent = true;
      res.headers['content-type'] = res.headers['content-type'] || 'application/json; charset=utf-8';
      resolve({ status: res.statusCode, body: body === undefined ? null : body, headers: res.headers });
      return res;
    },
    send(body) {
      if (res._sent) return res;
      if (body && typeof body === 'object' && !(body instanceof Uint8Array)) return res.json(body);
      res._sent = true;
      resolve({ status: res.statusCode, body: body === undefined ? '' : body, headers: res.headers });
      return res;
    },
    end(body) { return res.send(body); },
    redirect(code, url) {
      if (typeof code === 'string') { url = code; code = 302; }
      res.statusCode = code;
      res.headers['location'] = url;
      return res.send('');
    },
    sendFile(p) {
      const fs = require('./fs');
      try {
        const buf = fs.readFileSync(p);
        res.headers['content-type'] = res.headers['content-type'] || guessType(p);
        return res.send(buf);
      } catch (e) {
        return res.status(404).json({ error: '文件不存在: ' + p });
      }
    },
    download(p, name) {
      res.headers['content-disposition'] = 'attachment; filename="' + (name || 'download') + '"';
      return res.sendFile(p);
    },
  };
  return res;
}

/* ---------------- Router ---------------- */

class Router {
  constructor() {
    this.stack = [];
    this.locals = {};
  }

  _add(method, mountPath, handlers) {
    const items = [];
    for (const h of handlers) {
      if (h instanceof Router) items.push({ router: h });
      else if (typeof h === 'function') items.push({ fn: h });
    }
    this.stack.push({ method, path: mountPath, items });
    return this;
  }

  use(...args) {
    let p = '/';
    let i = 0;
    if (typeof args[0] === 'string') { p = args[0]; i = 1; }
    return this._add('use', p, args.slice(i));
  }

  _route(method) {
    return (...args) => {
      let p = '/';
      let i = 0;
      if (typeof args[0] === 'string') { p = args[0]; i = 1; }
      return this._add(method, p, args.slice(i));
    };
  }

  get(...a) { return this._route('GET')(...a); }
  post(...a) { return this._route('POST')(...a); }
  put(...a) { return this._route('PUT')(...a); }
  delete(...a) { return this._route('DELETE')(...a); }
  patch(...a) { return this._route('PATCH')(...a); }
  all(...a) { return this._route('ALL')(...a); }
}

/* ---------------- 分发 ---------------- */

/**
 * 在一层 stack 上分发。
 * req.path 是「当前层看到的路径」（子 router 里已被剥掉挂载前缀）。
 * 返回 false 表示完全没有命中，让调用方继续往外层走。
 */
function dispatchStack(stack, req, res, done) {
  const hits = [];
  for (const layer of stack) {
    if (layer.method === 'use') {
      const rest = matchPrefix(layer.path, req.path);
      if (rest !== null) hits.push({ layer, kind: 'use', rest });
    } else {
      const params = matchRoute(layer.path, req.path);
      if (params !== null) hits.push({ layer, kind: 'route', params });
    }
  }
  if (!hits.length) { done(); return false; }

  let i = 0;
  function next(err) {
    if (res._sent) return;
    if (i >= hits.length) return done(err);
    const hit = hits[i++];
    const layer = hit.layer;

    if (hit.kind === 'route') {
      if (err) return next(err);
      if (layer.method !== 'ALL' && layer.method !== req.method) return next();
      Object.assign(req.params, hit.params);
      runItems(layer.items, req, res, next);
      return;
    }

    // use 挂载：子层看剩余路径
    const prevPath = req.path;
    req.path = hit.rest;
    runItems(layer.items, req, res, (e) => { req.path = prevPath; next(e); });
  }
  next();
  return true;
}

function runItems(items, req, res, next) {
  let i = 0;
  function step(err) {
    if (res._sent) return;
    if (i >= items.length) return next(err);
    const item = items[i++];

    if (item.router) {
      dispatchStack(item.router.stack, req, res, step);
      return;
    }

    const fn = item.fn;
    if (fn.length >= 4) {                 // (err, req, res, next)
      if (!err) return step();
      try { fn(err, req, res, step); } catch (e) { step(e); }
      return;
    }
    if (err) return step(err);
    try {
      const r = fn(req, res, step);
      if (r && typeof r.catch === 'function') r.catch(step);
    } catch (e) {
      step(e);
    }
  }
  step();
}

/* ---------------- app ---------------- */

function createApp() {
  const app = new Router();
  app.locals = {};
  app.settings = {};

  app.set = function (k, v) { app.settings[k] = v; };
  app.getSetting = function (k) { return app.settings[k]; };

  app.__handle = function (method, url, body, headers) {
    return new Promise((resolve) => {
      const parsed = URL_RE.exec(String(url || '/')) || [];
      const pathname = normalizePath(parsed[1] || '/');
      const query = parseQuery(parsed[2] || '');

      let settled = false;
      const finish = (r) => { if (!settled) { settled = true; resolve(r); } };

      const hdrs = {};
      if (headers) for (const k of Object.keys(headers)) hdrs[k.toLowerCase()] = headers[k];
      if (!hdrs['content-type'] && body !== undefined) hdrs['content-type'] = 'application/json';

      const req = {
        method: String(method || 'GET').toUpperCase(),
        url: String(url || '/'),
        originalUrl: String(url || '/'),
        path: pathname,
        query,
        params: {},
        headers: hdrs,
        body: body === undefined ? {} : body,
        get(k) { return hdrs[String(k).toLowerCase()]; },
        header(k) { return req.get(k); },
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
      };

      const res = makeRes(finish);
      res.app = app;
      res.req = req;
      req.res = res;

      try {
        const handled = dispatchStack(app.stack, req, res, () => {});
        if (handled === false) {
          finish({ status: 404, body: { error: 'Not Found: ' + req.method + ' ' + pathname } });
        }
      } catch (e) {
        finish({ status: 500, body: { error: (e && e.message) || String(e) } });
      }

      // 兜底：路由里异常/忘了返回时不要挂死
      setTimeout(() => finish({ status: 504, body: { error: '请求超时（路由未返回响应）: ' + pathname } }), 120000);
    });
  };

  return app;
}

/* ---------------- 内置中间件 ---------------- */

const jsonBody = () => (req, res, next) => {
  if (req.body === undefined || req.body === null) req.body = {};
  next();
};
const passthrough = () => (req, res, next) => next();

const express = function () { return createApp(); };
express.Router = function () { return new Router(); };
express.json = jsonBody;
express.urlencoded = passthrough;
express.static = passthrough;
express.raw = passthrough;
express.text = passthrough;
express.query = passthrough;

module.exports = express;
module.exports.default = express;
module.exports.Router = express.Router;
module.exports.matchRoute = matchRoute;
module.exports.matchPrefix = matchPrefix;
module.exports.parseQuery = parseQuery;
module.exports.RouterClass = Router;
