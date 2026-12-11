// process.js — 浏览器版 process
// server/ 里用到：env / exit / on / cwd / platform / version / pid / uptime / memoryUsage / arch / exitCode / nextTick
// 全部做成无害实现：exit 不真的退出（手机上退出等于白屏），只记一条日志。

const listeners = Object.create(null);

const shim = {
  env: { NODE_ENV: 'production' },
  platform: 'android',
  arch: 'arm64',
  version: 'v18.20.4',
  versions: { node: '18.20.4' },
  pid: 1,
  exitCode: 0,
  argv: ['node', 'boot.js'],
  cwd() { return '/app'; },
  uptime() { return (Date.now() - START) / 1000; },
  memoryUsage() {
    const m = (typeof performance !== 'undefined' && performance.memory) || {};
    return {
      rss: m.usedJSHeapSize || 0,
      heapTotal: m.totalJSHeapSize || 0,
      heapUsed: m.usedJSHeapSize || 0,
      external: 0,
    };
  },
  nextTick(fn) {
    Promise.resolve().then(fn);
  },
  on(ev, cb) {
    (listeners[ev] || (listeners[ev] = [])).push(cb);
    return shim;
  },
  once(ev, cb) { return shim.on(ev, cb); },
  off(ev, cb) {
    const a = listeners[ev];
    if (a) {
      const i = a.indexOf(cb);
      if (i >= 0) a.splice(i, 1);
    }
    return shim;
  },
  removeListener(ev, cb) { return shim.off(ev, cb); },
  emit(ev) {
    const a = listeners[ev];
    if (!a) return false;
    for (const f of a) { try { f.apply(null, [].slice.call(arguments, 1)); } catch (e) { /* ignore */ } }
    return true;
  },
  exit(code) {
    shim.exitCode = code || 0;
    // 不真退出：只把致命错误抛出来，让外层能记录
    throw new Error('process.exit(' + (code || 0) + ') called');
  },
  abort() { throw new Error('process.abort() called'); },
  hrtime: Object.assign(function hrtime(prev) {
    const ns = Date.now() * 1e6;
    const t = [Math.floor(ns / 1e9), ns % 1e9];
    if (!prev) return t;
    let s = t[0] - prev[0];
    let n = t[1] - prev[1];
    if (n < 0) { s--; n += 1e9; }
    return [s, n];
  }, { bigint: () => BigInt(Date.now()) * 1000000n }),
  stdout: { write(s) { log(s); return true; }, isTTY: false },
  stderr: { write(s) { log(s); return true; }, isTTY: false },
};

const START = Date.now();
function log(s) {
  try {
    const t = String(s == null ? '' : s).replace(/\n$/, '');
    if (!t) return;
    if (typeof console !== 'undefined' && console.log) console.log(t);
  } catch (e) { /* ignore */ }
}

process_noConflict();
function process_noConflict() { /* 占位：保持函数声明提升，避免被压缩器误删 */ }

module.exports = shim;
