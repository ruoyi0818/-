// http.js — 浏览器版 http（空壳）
// server.js 是 `const server = http.createServer(app); server.listen(PORT, cb)`。
// 这里把 app 抓出来，listen 时立刻回调，不占端口、不建 socket。

let capturedApp = null;
const listeners = {};

function createServer(app) {
  if (app) capturedApp = app;
  const server = {
    listening: false,
    _handlers: {},
    on(ev, cb) { (server._handlers[ev] || (server._handlers[ev] = [])).push(cb); return server; },
    once(ev, cb) { return server.on(ev, cb); },
    off(ev, cb) { return server; },
    listen(port, host, cb) {
      if (typeof host === 'function') { cb = host; host = '127.0.0.1'; }
      server.listening = true;
      // 通知外层「路由已就绪」
      if (globalThis.__STZB_ON_APP_READY) {
        try { globalThis.__STZB_ON_APP_READY(capturedApp); } catch (e) { /* ignore */ }
      }
      if (cb) setTimeout(cb, 0);
      return server;
    },
    close(cb) { server.listening = false; if (cb) setTimeout(cb, 0); return server; },
    address() { return { address: '127.0.0.1', family: 'IPv4', port: 0 }; },
    setTimeout() { return server; },
    ref() { return server; },
    unref() { return server; },
    emit(ev) {
      const a = server._handlers[ev] || [];
      for (const f of a) { try { f(); } catch (e) { /* ignore */ } }
    },
  };
  return server;
}

module.exports = {
  createServer,
  Server: function () { return createServer(); },
  STATUS_CODES: { 200: 'OK', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 500: 'Internal Server Error' },
  getApp: () => capturedApp,
};
