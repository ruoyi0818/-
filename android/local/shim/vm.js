// vm.js — 浏览器版 vm
// 服务端只用它加载前端模拟器的 data.js / engine.js（这两个文件在网页里本来就是
// 直接跑在浏览器里的），所以用 with(ctx) + new Function 即可等价实现。

function createContext(sandbox) {
  const ctx = sandbox || {};
  if (!ctx.console) ctx.console = console;
  if (!ctx.Math) ctx.Math = Math;
  if (!ctx.Date) ctx.Date = Date;
  if (!ctx.JSON) ctx.JSON = JSON;
  if (!ctx.setTimeout) ctx.setTimeout = setTimeout;
  if (!ctx.clearTimeout) ctx.clearTimeout = clearTimeout;
  if (!ctx.setInterval) ctx.setInterval = setInterval;
  if (!ctx.clearInterval) ctx.clearInterval = clearInterval;
  if (!ctx.performance) ctx.performance = { now: () => Date.now() };
  return ctx;
}

function runInContext(code, ctx, opts) {
  // 用 with 让 `window.XXX = ...` 与裸变量都能落到 ctx 上
  const fn = new Function('__ctx__', 'with(__ctx__){\n' + code + '\n}');
  return fn(createContext(ctx));
}

function runInNewContext(code, sandbox) {
  const ctx = createContext(sandbox || {});
  runInContext(code, ctx);
  return ctx;
}

function isContext(v) { return v && typeof v === 'object'; }

module.exports = { createContext, runInContext, runInNewContext, isContext, Script: null };
