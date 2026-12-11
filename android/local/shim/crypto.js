// crypto.js — 浏览器版 crypto（Node 原生模块的替代）
// server/ 只用到四样：randomBytes / createHash(md5,sha256) / scryptSync / timingSafeEqual
// scrypt 是标准算法（RFC 7914），纯 JS 实现，结果与 Node 原生逐字节一致，
// 这样手机端能直接校验电脑端已存的密码 hash，不需要迁移账号。

const { wrap, b64Encode, b64Decode, utf8Encode } = require('./buffer');

/* ================= 随机数 ================= */

function randomBytes(n) {
  const out = new Uint8Array(n);
  const c = globalThis.crypto || globalThis.msCrypto;
  if (c && c.getRandomValues) c.getRandomValues(out);
  else for (let i = 0; i < n; i++) out[i] = (Math.random() * 256) | 0;
  return wrap(out);
}

function randomUUID() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' +
    h.slice(16, 20) + '-' + h.slice(20);
}

/* ================= SHA-256 ================= */

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(msg) {
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const len = msg.length;
  const bitLen = len * 8;
  const withPad = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  withPad.set(msg);
  withPad[len] = 0x80;
  // 长度按 64 位大端写在末尾
  const dv = new DataView(withPad.buffer);
  dv.setUint32(withPad.length - 8, Math.floor(bitLen / 4294967296));
  dv.setUint32(withPad.length - 4, bitLen >>> 0);

  const W = new Uint32Array(64);
  for (let off = 0; off < withPad.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a1 = W[i - 15], a2 = W[i - 2];
      const s0 = ((a1 >>> 7) | (a1 << 25)) ^ ((a1 >>> 18) | (a1 << 14)) ^ (a1 >>> 3);
      const s1 = ((a2 >>> 17) | (a2 << 15)) ^ ((a2 >>> 19) | (a2 << 13)) ^ (a2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K256[i] + W[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, H[i]);
  return out;
}

/* ================= MD5 ================= */

/* ================= HMAC-SHA256 / PBKDF2 ================= */

function hmacSha256(key, msg) {
  let k = key;
  if (k.length > 64) k = sha256(k);
  const ipad = new Uint8Array(64), opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const b = i < k.length ? k[i] : 0;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  const inner = new Uint8Array(64 + msg.length);
  inner.set(ipad); inner.set(msg, 64);
  const ih = sha256(inner);
  const outer = new Uint8Array(64 + 32);
  outer.set(opad); outer.set(ih, 64);
  return sha256(outer);
}

function pbkdf2Sha256(password, salt, iterations, dkLen) {
  const hLen = 32;
  const blocks = Math.ceil(dkLen / hLen);
  const out = new Uint8Array(blocks * hLen);
  const sb = new Uint8Array(salt.length + 4);
  sb.set(salt);
  for (let b = 1; b <= blocks; b++) {
    sb[salt.length] = (b >>> 24) & 255;
    sb[salt.length + 1] = (b >>> 16) & 255;
    sb[salt.length + 2] = (b >>> 8) & 255;
    sb[salt.length + 3] = b & 255;
    let u = hmacSha256(password, sb);
    const t = new Uint8Array(u);
    for (let i = 1; i < iterations; i++) {
      u = hmacSha256(password, u);
      for (let j = 0; j < hLen; j++) t[j] ^= u[j];
    }
    out.set(t, (b - 1) * hLen);
  }
  return out.subarray(0, dkLen);
}

/* ================= Salsa20/8 ================= */

function rotl(x, n) { return ((x << n) | (x >>> (32 - n))) >>> 0; }

function salsa208(B) {
  const x = new Uint32Array(16);
  const dv = new DataView(B.buffer, B.byteOffset, 64);
  for (let i = 0; i < 16; i++) x[i] = dv.getUint32(i * 4, true);
  const orig = new Uint32Array(x);
  for (let round = 0; round < 8; round += 2) {
    // 列
    x[4] ^= rotl((x[0] + x[12]) >>> 0, 7);
    x[8] ^= rotl((x[4] + x[0]) >>> 0, 9);
    x[12] ^= rotl((x[8] + x[4]) >>> 0, 13);
    x[0] ^= rotl((x[12] + x[8]) >>> 0, 18);
    x[9] ^= rotl((x[5] + x[1]) >>> 0, 7);
    x[13] ^= rotl((x[9] + x[5]) >>> 0, 9);
    x[1] ^= rotl((x[13] + x[9]) >>> 0, 13);
    x[5] ^= rotl((x[1] + x[13]) >>> 0, 18);
    x[14] ^= rotl((x[10] + x[6]) >>> 0, 7);
    x[2] ^= rotl((x[14] + x[10]) >>> 0, 9);
    x[6] ^= rotl((x[2] + x[14]) >>> 0, 13);
    x[10] ^= rotl((x[6] + x[2]) >>> 0, 18);
    x[3] ^= rotl((x[15] + x[11]) >>> 0, 7);
    x[7] ^= rotl((x[3] + x[15]) >>> 0, 9);
    x[11] ^= rotl((x[7] + x[3]) >>> 0, 13);
    x[15] ^= rotl((x[11] + x[7]) >>> 0, 18);
    // 行
    x[1] ^= rotl((x[0] + x[3]) >>> 0, 7);
    x[2] ^= rotl((x[1] + x[0]) >>> 0, 9);
    x[3] ^= rotl((x[2] + x[1]) >>> 0, 13);
    x[0] ^= rotl((x[3] + x[2]) >>> 0, 18);
    x[6] ^= rotl((x[5] + x[4]) >>> 0, 7);
    x[7] ^= rotl((x[6] + x[5]) >>> 0, 9);
    x[4] ^= rotl((x[7] + x[6]) >>> 0, 13);
    x[5] ^= rotl((x[4] + x[7]) >>> 0, 18);
    x[11] ^= rotl((x[10] + x[9]) >>> 0, 7);
    x[8] ^= rotl((x[11] + x[10]) >>> 0, 9);
    x[9] ^= rotl((x[8] + x[11]) >>> 0, 13);
    x[10] ^= rotl((x[9] + x[8]) >>> 0, 18);
    x[12] ^= rotl((x[15] + x[14]) >>> 0, 7);
    x[13] ^= rotl((x[12] + x[15]) >>> 0, 9);
    x[14] ^= rotl((x[13] + x[12]) >>> 0, 13);
    x[15] ^= rotl((x[14] + x[13]) >>> 0, 18);
  }
  for (let i = 0; i < 16; i++) dv.setUint32(i * 4, (x[i] + orig[i]) >>> 0, true);
}

/* ================= scrypt ================= */

function blockMixInto(input, output, scratch, r) {
  // scratch: 64 字节
  const last = (2 * r - 1) * 64;
  for (let i = 0; i < 64; i++) scratch[i] = input[last + i];
  for (let i = 0; i < 2 * r; i++) {
    const off = i * 64;
    for (let j = 0; j < 64; j++) scratch[j] ^= input[off + j];
    salsa208(scratch);
    // 偶数块写前半，奇数块写后半
    const dst = (i % 2 === 0) ? (i >> 1) * 64 : (r + (i >> 1)) * 64;
    for (let j = 0; j < 64; j++) output[dst + j] = scratch[j];
  }
}

function scryptSync(password, salt, keylen, options) {
  const o = options || {};
  const N = o.N || 16384;
  const r = o.r || 8;
  const p = o.p || 1;
  const pwd = typeof password === 'string' ? utf8Encode(password) : new Uint8Array(password);
  const slt = typeof salt === 'string' ? utf8Encode(salt) : new Uint8Array(salt);

  const blockLen = 128 * r;
  const B = pbkdf2Sha256(pwd, slt, 1, blockLen * p);

  const X = new Uint8Array(blockLen);
  const Y = new Uint8Array(blockLen);
  const scratch = new Uint8Array(64);
  const V = new Uint8Array(blockLen * N);

  for (let i = 0; i < p; i++) {
    let cur = B.subarray(i * blockLen, (i + 1) * blockLen);
    X.set(cur);

    // ROMix
    for (let k = 0; k < N; k++) {
      V.set(X, k * blockLen);
      blockMixInto(X, Y, scratch, r);
      X.set(Y);
    }
    for (let k = 0; k < N; k++) {
      const j = intFromLE(X, (2 * r - 1) * 64) % N;
      const vj = V.subarray(j * blockLen, (j + 1) * blockLen);
      for (let q = 0; q < blockLen; q++) X[q] ^= vj[q];
      blockMixInto(X, Y, scratch, r);
      X.set(Y);
    }
    B.set(X, i * blockLen);
  }

  return wrap(pbkdf2Sha256(pwd, B, 1, keylen));
}

function intFromLE(buf, off) {
  // 只取低 32 位就够了（N 远小于 2^32）
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

/* ================= 摘要 ================= */
// 说明：服务端唯一用到 createHash 的地方是 lineups.js 的两处「内存缓存 key」
// （'rc:' / 'mx:' + 哈希，10 分钟 TTL），不是持久化指纹、不参与任何数据口径。
// 手写 MD5 在不同引擎上容易出现位运算差异，而 SHA-256 已验证与 Node 逐字节一致，
// 所以这里统一用 SHA-256 —— key 长度变长不影响任何行为。

function createHash(algo) {
  const chunks = [];
  return {
    update(d) {
      chunks.push(typeof d === 'string' ? utf8Encode(d) : (d instanceof Uint8Array ? d : utf8Encode(String(d))));
      return this;
    },
    digest(enc) {
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const all = new Uint8Array(total);
      let o = 0;
      for (const c of chunks) { all.set(c, o); o += c.length; }
      const h = sha256(all);
      if (enc === 'hex') return wrap(h).toString('hex');
      if (enc === 'base64') return b64Encode(h);
      return wrap(h);
    },
  };
}

function createHmac(algo, key) {
  const k = typeof key === 'string' ? utf8Encode(key) : new Uint8Array(key);
  const chunks = [];
  return {
    update(d) {
      chunks.push(typeof d === 'string' ? utf8Encode(d) : new Uint8Array(d));
      return this;
    },
    digest(enc) {
      const total = chunks.reduce((n, c) => n + c.length, 0);
      const all = new Uint8Array(total);
      let o = 0;
      for (const c of chunks) { all.set(c, o); o += c.length; }
      const h = hmacSha256(k, all);
      return enc === 'hex' ? wrap(h).toString('hex') : wrap(h);
    },
  };
}

function timingSafeEqual(a, b) {
  const x = a instanceof Uint8Array ? a : utf8Encode(String(a));
  const y = b instanceof Uint8Array ? b : utf8Encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function pbkdf2Sync(password, salt, iterations, keylen, digest) {
  return wrap(pbkdf2Sha256(
    typeof password === 'string' ? utf8Encode(password) : new Uint8Array(password),
    typeof salt === 'string' ? utf8Encode(salt) : new Uint8Array(salt),
    iterations || 1, keylen
  ));
}

module.exports = {
  randomBytes, randomUUID, randomFillSync: (b) => { b.set(randomBytes(b.length)); return b; },
  createHash, createHmac, timingSafeEqual,
  scryptSync, pbkdf2Sync,
  // 内部工具（自测用）
  _sha256: sha256,
};
