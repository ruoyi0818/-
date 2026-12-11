// sql.js — 把 wasm 内联进来，避免运行时去猜文件路径
// db.js 里是 `await initSqlJs()`（不传参数），所以这里必须自带 wasmBinary。

const { b64Decode } = require('./buffer');
const wasmB64 = require('../_src/sql-wasm.txt');

let initFn = null;
let wasmBinary = null;

module.exports = function initSqlJs(opts) {
  if (!initFn) initFn = require('../_vendor/sql-wasm.js');
  if (!wasmBinary) wasmBinary = b64Decode(wasmB64);
  const o = Object.assign({ wasmBinary, locateFile: (f) => f }, opts || {});
  return initFn(o);
};
module.exports.default = module.exports;
