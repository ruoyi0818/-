// worker_threads.js — 浏览器版 worker_threads（同线程内联执行）
//
// 服务端有两处用 Worker：
//   1. sim.js        —— 批量推演（纯计算，只为并行提速）
//   2. lineups.js    —— 阵容批量对撞（同上）
// 手机上只有一个 JS 线程，真正的并行拿不到，但「功能必须有」。做法是把 worker 源码
// 作为字符串内联进来，每次 new Worker 都在隔离作用域里重新执行一遍，parentPort 用
// 回调桥接。结果与开线程一致，只是串行——对单机使用完全够用。
//
// worker 源码里的 require 只涉及 'worker_threads' 与 './sim' / './engine-env'，
// 后者由 boot.js 预注册到 globalThis.__STZB_MODULES，保证拿到的是同一份模块实例。

function getSources() {
  const s = globalThis.__STZB_WORKER_SRC;
  if (!s) throw new Error('worker 源码未注入');
  return s;
}

function workerRequire(name, port, data) {
  if (name === 'worker_threads') {
    return { parentPort: port, workerData: data, isMainThread: false, threadId: 1 };
  }
  const map = globalThis.__STZB_MODULES || {};
  if (map[name]) return map[name];
  throw new Error('worker 内无法 require：' + name);
}

class Worker {
  constructor(file, opts) {
    const key = String(file || '').split(/[\\/]/).pop();
    const sources = getSources();
    const code = sources[key];
    if (!code) throw new Error('未内置的 worker 脚本：' + file);

    this._handlers = { message: [], error: [], exit: [], online: [] };
    this.threadId = 1;
    const self = this;
    const workerData = opts && opts.workerData;

    const port = {
      on(ev, cb) { (self._handlers[ev] || (self._handlers[ev] = [])).push(cb); return port; },
      once(ev, cb) { return port.on(ev, cb); },
      off() { return port; },
      postMessage(m) { self._emit('message', m); },
      start() {},
      close() {},
      ref() { return port; },
      unref() { return port; },
    };
    this._port = port;

    // 同步执行：lineup-worker 在文件顶层就跑 main()，必须等它执行完才有结果
    setTimeout(() => {
      try {
        const fn = new Function('require', 'module', 'exports', 'parentPort', 'workerData',
          '"use strict";\n' + code);
        const mod = { exports: {} };
        fn((n) => workerRequire(n, port, workerData), mod, mod.exports, port, workerData);
        self._emit('exit', 0);
      } catch (e) {
        self._emit('error', e);
      }
    }, 0);
  }

  on(ev, cb) {
    (this._handlers[ev] || (this._handlers[ev] = [])).push(cb);
    return this;
  }
  once(ev, cb) { return this.on(ev, cb); }
  off(ev, cb) {
    const a = this._handlers[ev];
    if (a) { const i = a.indexOf(cb); if (i >= 0) a.splice(i, 1); }
    return this;
  }
  removeListener(ev, cb) { return this.off(ev, cb); }
  postMessage(m) {
    // 主线程 -> worker：把消息投给 worker 注册的 message 处理器
    if (this._port && this._port._onMessage) this._port._onMessage(m);
    return this;
  }
  terminate(cb) {
    this._handlers.message = [];
    this._handlers.error = [];
    if (cb) setTimeout(() => cb(0), 0);
    return Promise.resolve(0);
  }
  ref() { return this; }
  unref() { return this; }
  _emit(ev) {
    const list = this._handlers[ev] || [];
    const args = [].slice.call(arguments, 1);
    for (const f of list.slice()) {
      try { f.apply(null, args); } catch (e) { /* ignore */ }
    }
  }
}

// parentPort 需要在 worker 内部注册 on('message')，这里补上反向通道
const origCtor = Worker;
function PatchedWorker(file, opts) {
  const w = new origCtor(file, opts);
  // worker 内部会调用 port.on('message', fn)，我们把 fn 记下来供主线程投递
  const origOn = w._port.on.bind(w._port);
  w._port.on = function (ev, cb) {
    if (ev === 'message') w._port._onMessage = cb;
    return origOn(ev, cb);
  };
  return w;
}
Object.setPrototypeOf(PatchedWorker, Worker);
PatchedWorker.prototype = Worker.prototype;

module.exports = {
  Worker: PatchedWorker,
  isMainThread: true,
  parentPort: null,
  workerData: null,
  threadId: 0,
};
