'use strict';
// job_slices.js — 把同步重活拆成小片，片与片之间让出事件循环
//
// 背景：项目用 sql.js（内存库），db.export() / 逐行 UPDATE / 全表扫描全是同步的。
//       一次性跑完增量转码或全库备份会长时间霸占事件循环，表现为
//       「端口还在 Listen、CPU 不高、但 /api/health 一直超时」。
// 为什么不用 worker_threads：sql.js 的内存库在主线程，另起实例读写同一个
//       sqlite 文件会互相覆盖（项目铁律）。所以只能做协作式分片：
//       每片跑完 await setImmediate()，把 I/O / HTTP / WS 请求放进来。
//
// 用法：
//   await jobs.runExclusive('encode', async () => {
//     for (const batch of batches) { doSyncWork(batch); await jobs.yieldLoop(); }
//   }, msg => console.warn(msg));
// ============================================================

const busy = new Set();

/* ---------------- 长任务归因 ----------------
   事件循环被堵住时，光知道「堵了 24 秒」没用，得知道堵在哪一段。
   mark() 在关键位置打点（几乎零开销），延迟心跳把它打出来；
   span() 直接包裹一段同步代码，超过阈值就自己报警。
   典型输出：
     [jobs] 事件循环延迟 16510ms（阈值 400ms，最后活动: encode:aid2 slices +16502ms） */
let _mark = { label: '(idle)', at: Date.now() };
function mark(label) { _mark = { label: String(label), at: Date.now() }; }
function currentMark() { return _mark; }
function spanThreshold() { return Math.max(100, Number(process.env.CRM_SPAN_WARN_MS) || 800); }
function span(label, fn) {
  const t0 = Date.now();
  mark(label);
  try { return fn(); }
  finally {
    const ms = Date.now() - t0;
    if (ms >= spanThreshold()) console.warn('[slow] ' + label + ' 同步占用 ' + ms + 'ms');
    mark('(after ' + label + ')');
  }
}
function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

/** 让出一次事件循环（check 阶段），让挂起的 I/O 与请求先跑 */
function yieldLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

/** 非阻塞取锁：已在跑就返回 false，调用方直接跳过本轮，绝不排队堆积 */
function tryLock(name) {
  if (busy.has(name)) return false;
  busy.add(name);
  return true;
}
function unlock(name) { busy.delete(name); }
function isBusy(name) { return busy.has(name); }

/**
 * 分片遍历。每个 item 跑完都让出一次事件循环。
 * 单项失败只记日志、不中断整批。
 */
async function eachSliced(items, worker, opts) {
  const o = opts || {};
  const onError = o.onError || (() => {});
  let ok = 0, failed = 0;
  for (let i = 0; i < items.length; i++) {
    try { await worker(items[i], i); ok++; }
    catch (e) { failed++; try { onError(items[i], e); } catch (_) {} }
    await yieldLoop();
  }
  return { ok, failed, total: items.length };
}

/** 带锁的后台作业：忙则跳过；异常不外抛，统一交给 logger */
async function runExclusive(name, fn, logger) {
  if (!tryLock(name)) {
    if (logger) logger('[jobs] ' + stamp() + ' ' + name + ' 上一轮尚未完成，跳过本轮');
    return { skipped: true };
  }
  const t0 = Date.now();
  try {
    const result = await fn();
    if (logger) logger('[jobs] ' + stamp() + ' ' + name + ' 完成，耗时 ' + (Date.now() - t0) + 'ms');
    return { skipped: false, result };
  } catch (e) {
    if (logger) logger('[jobs] ' + stamp() + ' ' + name + ' 失败：' + ((e && e.message) || e));
    return { skipped: false, error: e };
  } finally {
    unlock(name);
  }
}

/**
 * 事件循环延迟心跳。定时器本该每 everyMs 触发，实测偏差就是被同步任务
 * 堵住的时间；超过 warnMs 打日志，用来验证分片确实没有占死事件循环。
 */
function startLagWatch(opts) {
  const o = opts || {};
  const every = Math.max(250, Number(o.everyMs) || 2000);
  const warn = Math.max(50, Number(o.warnMs) || 400);
  const log = o.log || console.warn;
  let last = Date.now(), max = 0;
  const t = setInterval(() => {
    const now = Date.now();
    const lag = now - last - every;
    last = now;
    if (lag > max) max = lag;
    if (lag > warn) {
      const m = currentMark();
      // 顺带打内存：延迟如果和 rss/heap 一起跳，多半是 GC / 换页，不是业务代码
      const mem = process.memoryUsage();
      const mb = n => Math.round(n / 1048576);
      log('[jobs] ' + stamp() + ' 事件循环延迟 ' + lag + 'ms（阈值 ' + warn +
          'ms，最后活动: ' + m.label + ' +' + (now - m.at) + 'ms，rss ' + mb(mem.rss) +
          'MB / heap ' + mb(mem.heapUsed) + 'MB）');
    }
  }, every);
  if (t.unref) t.unref();
  return {
    stop() { clearInterval(t); },
    maxLag() { return max; }
  };
}

module.exports = {
  yieldLoop, tryLock, unlock, isBusy, eachSliced, runExclusive, startLagWatch,
  mark, currentMark, span, stamp
};
