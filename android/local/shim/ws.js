// ws.js — 浏览器版 WebSocket 服务端（空壳 + 消息注入）
//
// 单机模式没有网络对端，抓包数据直接由 Kotlin/Python 侧交给本地路由入库。
// 但 server.js 里有一段 200 行的 `switch (msg.type)` 入库分发逻辑很值钱（各种
// 字段清洗、去重、坐标反解都在 db.js 里实现），不能丢。
// 做法：假造一个 ws 连接，把它注册的 message 处理器截下来，之后由
// runWsMessage(msg) 直接调用 —— 等于复用了同一份入库逻辑，且没有网络层。

const connHandlers = [];
let messageHandler = null;
let lastAck = null;

class WebSocketServer {
  constructor(opts) {
    this.options = opts || {};
    this.clients = new Set();
    this._handlers = {};
  }
  on(ev, cb) {
    (this._handlers[ev] || (this._handlers[ev] = [])).push(cb);
    if (ev === 'connection') {
      connHandlers.push(cb);
      // 立刻建立一条虚拟连接，让 server.js 把 message 处理函数注册进来
      queueMicrotask(() => this._openFake());
    }
    return this;
  }
  once(ev, cb) { return this.on(ev, cb); }
  _openFake() {
    if (this._fake) return;
    const self = this;
    const fake = {
      readyState: 1,
      _handlers: {},
      __isCapture: false,
      send(s) {
        try { lastAck = typeof s === 'string' ? JSON.parse(s) : s; } catch (e) { lastAck = s; }
      },
      on(ev, cb) {
        (fake._handlers[ev] || (fake._handlers[ev] = [])).push(cb);
        if (ev === 'message') messageHandler = cb;
        return fake;
      },
      once(ev, cb) { return fake.on(ev, cb); },
      off() { return fake; },
      close() { fake.readyState = 3; },
      terminate() { fake.readyState = 3; },
      ping() {},
      _emit(ev, ...a) {
        const list = fake._handlers[ev] || [];
        for (const f of list) { try { f(...a); } catch (e) { /* ignore */ } }
      },
    };
    this._fake = fake;
    self.clients.add(fake);
    for (const cb of connHandlers) {
      try { cb(fake, { url: '/', headers: {}, socket: { remoteAddress: '127.0.0.1' } }); } catch (e) { /* ignore */ }
    }
  }
  close(cb) { if (cb) setTimeout(cb, 0); }
  handleUpgrade() { /* no-op */ }
}

/** 本地注入一条抓包消息，走 server.js 原本的入库分发逻辑 */
async function runWsMessage(msg, clientId) {
  if (!messageHandler) throw new Error('ws 消息处理器尚未注册（server 还没起完）');
  lastAck = null;
  const payload = Object.assign({}, msg, { clientId: clientId || msg.clientId || 'local' });
  await messageHandler(JSON.stringify(payload));
  return lastAck;
}

function hasHandler() { return !!messageHandler; }

module.exports = {
  WebSocketServer,
  WebSocket: WebSocketServer,
  Server: WebSocketServer,
  runWsMessage,
  hasHandler,
};
