// buffer.js — 浏览器版 Buffer（只要够 server/ 用就行）
// 用法量很小：Buffer.from(x[,enc]) / Buffer.isBuffer / Buffer.alloc / Buffer.concat

const HEX = '0123456789abcdef';
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function toU8(v) {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (Array.isArray(v)) return new Uint8Array(v);
  return null;
}

function utf8Encode(s) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c >= 0xd800 && c <= 0xdbff) {
      const c2 = s.charCodeAt(++i);
      const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return new Uint8Array(out);
}

function utf8Decode(b) {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(b);
  let s = '';
  for (let i = 0; i < b.length;) {
    const c = b[i++];
    if (c < 0x80) s += String.fromCharCode(c);
    else if (c < 0xe0) s += String.fromCharCode(((c & 0x1f) << 6) | (b[i++] & 0x3f));
    else if (c < 0xf0) s += String.fromCharCode(((c & 0x0f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f));
    else {
      const cp = ((c & 0x07) << 18) | ((b[i++] & 0x3f) << 12) | ((b[i++] & 0x3f) << 6) | (b[i++] & 0x3f);
      const v = cp - 0x10000;
      s += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
    }
  }
  return s;
}

function hexEncode(b) {
  let s = '';
  for (let i = 0; i < b.length; i++) s += HEX[b[i] >> 4] + HEX[b[i] & 15];
  return s;
}

function hexDecode(s) {
  const n = s.length >> 1;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

function b64Encode(b) {
  let s = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    s += i + 1 < b.length ? B64[(n >> 6) & 63] : '=';
    s += i + 2 < b.length ? B64[n & 63] : '=';
  }
  return s;
}

function b64Decode(s) {
  const clean = String(s).replace(/[^A-Za-z0-9+/]/g, '');
  const n = clean.length;
  const out = new Uint8Array((n * 3) >> 2);
  let o = 0;
  for (let i = 0; i < n; i += 4) {
    const a = B64.indexOf(clean[i]), b2 = B64.indexOf(clean[i + 1]);
    const c = B64.indexOf(clean[i + 2]), d = B64.indexOf(clean[i + 3]);
    out[o++] = (a << 2) | (b2 >> 4);
    if (c >= 0) out[o++] = ((b2 & 15) << 4) | (c >> 2);
    if (d >= 0) out[o++] = ((c & 3) << 6) | d;
  }
  return out.subarray(0, o);
}

class Buf extends Uint8Array {
  toString(enc) {
    const e = (enc || 'utf8').toLowerCase();
    if (e === 'hex') return hexEncode(this);
    if (e === 'base64') return b64Encode(this);
    if (e === 'latin1' || e === 'binary') {
      let s = '';
      for (let i = 0; i < this.length; i++) s += String.fromCharCode(this[i]);
      return s;
    }
    return utf8Decode(this);
  }
  slice(a, b) {
    const sub = Uint8Array.prototype.subarray.call(this, a, b);
    return wrap(sub);
  }
  toJSON() { return { type: 'Buffer', data: Array.from(this) }; }
}

function wrap(u8) {
  if (u8 instanceof Buf) return u8;
  return new Buf(u8.buffer, u8.byteOffset, u8.byteLength);
}

const Buffer = {
  from(v, enc) {
    if (typeof v === 'string') {
      const e = (enc || 'utf8').toLowerCase();
      if (e === 'hex') return wrap(hexDecode(v));
      if (e === 'base64') return wrap(b64Decode(v));
      if (e === 'latin1' || e === 'binary') {
        const out = new Uint8Array(v.length);
        for (let i = 0; i < v.length; i++) out[i] = v.charCodeAt(i) & 255;
        return wrap(out);
      }
      return wrap(utf8Encode(v));
    }
    if (v && v.type === 'Buffer' && Array.isArray(v.data)) return wrap(new Uint8Array(v.data));
    const u = toU8(v);
    if (u) return wrap(u);
    if (typeof v === 'number') return wrap(new Uint8Array(v));
    throw new TypeError('Buffer.from: unsupported input');
  },
  alloc(n, fill) {
    const out = new Uint8Array(n);
    if (fill) out.fill(typeof fill === 'number' ? fill : 0);
    return wrap(out);
  },
  allocUnsafe(n) { return wrap(new Uint8Array(n)); },
  isBuffer(v) { return v instanceof Buf || v instanceof Uint8Array; },
  concat(list, total) {
    const n = total != null ? total : list.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(n);
    let o = 0;
    for (const b of list) { out.set(b, o); o += b.length; }
    return wrap(out);
  },
  byteLength(v) { return typeof v === 'string' ? utf8Encode(v).length : (v.length || 0); },
  isUtf8() { return true; },
};

module.exports = Buffer;
module.exports.Buffer = Buffer;
module.exports.hexEncode = hexEncode;
module.exports.hexDecode = hexDecode;
module.exports.b64Encode = b64Encode;
module.exports.b64Decode = b64Decode;
module.exports.utf8Encode = utf8Encode;
module.exports.utf8Decode = utf8Decode;
module.exports.wrap = wrap;
