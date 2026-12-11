// util.js — 极简 util（服务端偶尔用 inspect / format / promisify）
function format(f) {
  const args = [].slice.call(arguments, 1);
  let i = 0;
  const s = String(f).replace(/%[sdifjoO%]/g, (m) => {
    if (m === '%%') return '%';
    const v = args[i++];
    if (m === '%d' || m === '%i') return String(parseInt(v, 10));
    if (m === '%f') return String(parseFloat(v));
    if (m === '%j') { try { return JSON.stringify(v); } catch (e) { return '[Circular]'; } }
    if (m === '%s') return String(v);
    return inspect(v);
  });
  return s + (i < args.length ? ' ' + args.slice(i).map(inspect).join(' ') : '');
}

function inspect(v) {
  try {
    if (typeof v === 'string') return "'" + v + "'";
    return JSON.stringify(v);
  } catch (e) { return String(v); }
}

function promisify(fn) {
  return function () {
    const args = [].slice.call(arguments);
    return new Promise((res, rej) => {
      args.push((err, val) => (err ? rej(err) : res(val)));
      fn.apply(null, args);
    });
  };
}

module.exports = {
  format, inspect, promisify,
  inherits: (ctor, superCtor) => { ctor.prototype = Object.create(superCtor.prototype); },
  isDeepStrictEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  types: { isDate: (v) => v instanceof Date },
  TextEncoder: typeof TextEncoder !== 'undefined' ? TextEncoder : null,
  TextDecoder: typeof TextDecoder !== 'undefined' ? TextDecoder : null,
};
