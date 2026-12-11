// fs.js — 浏览器版 fs
//
// 三个数据来源，按优先级：
//   1. __STZB_PRESET：打包时内联的静态文件（武将表、推演引擎），命中内存直接返回
//   2. storage（IndexedDB）：App 的可写数据（数据库、上传的图片）
//   3. __STZB_FS（Android 桥）：可选，只用于「导入 / 导出数据库文件」这类一次性操作
//
// 对外是同步语义，靠 storage 在启动时把文件全量读进内存来保证。

const { wrap, b64Encode, b64Decode, hexEncode, utf8Encode, utf8Decode } = require('./buffer');

let STORAGE = null;
function storage() {
  if (!STORAGE) STORAGE = require('./storage');
  return STORAGE;
}

function bridge() {
  return globalThis.__STZB_FS || null;
}

const cache = new Map();    // absPath -> Uint8Array
const dirCache = new Set(); // 已确认存在的目录

function presetOf(key) {
  const p = globalThis.__STZB_PRESET;
  if (!p) return null;
  const v = p[key];
  if (v === undefined) return null;
  return utf8Encode(v);
}

function norm(p) {
  let s = String(p).replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  s = s.replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function enoent(key, op) {
  const err = new Error("ENOENT: no such file or directory, " + (op || 'open') + " '" + key + "'");
  err.code = 'ENOENT';
  err.path = key;
  return err;
}

function load(key) {
  let buf = cache.get(key);
  if (buf) return buf;
  const preset = presetOf(key);
  if (preset) { cache.set(key, preset); return preset; }
  const v = storage().get(key);
  if (v) { cache.set(key, v); return v; }
  const b = bridge();
  if (b) {
    try {
      const b64 = b.read(key);
      if (b64 != null) {
        const u8 = b64Decode(b64);
        cache.set(key, u8);
        return u8;
      }
    } catch (e) { /* ignore */ }
  }
  return null;
}

function readFileSync(p, opts) {
  const key = norm(p);
  const buf = load(key);
  if (!buf) throw enoent(key);
  const copy = new Uint8Array(buf);
  if (opts && (opts === 'utf8' || opts.encoding === 'utf8')) return utf8Decode(copy);
  if (opts && opts.encoding === 'hex') return hexEncode(copy);
  if (opts && opts.encoding === 'base64') return b64Encode(copy);
  return wrap(copy);
}

function readFile(p, opts, cb) {
  if (typeof opts === 'function') { cb = opts; opts = null; }
  try { cb(null, readFileSync(p, opts)); } catch (e) { cb(e); }
}

function dirnameOf(key) {
  const i = key.lastIndexOf('/');
  return i <= 0 ? '/' : key.slice(0, i);
}

function writeFileSync(p, data) {
  const key = norm(p);
  let u8;
  if (typeof data === 'string') u8 = utf8Encode(data);
  else if (data instanceof Uint8Array) u8 = new Uint8Array(data);
  else if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
  else if (data && data.type === 'Buffer' && Array.isArray(data.data)) u8 = new Uint8Array(data.data);
  else u8 = utf8Encode(String(data));

  cache.set(key, u8);
  dirCache.add(dirnameOf(key));
  storage().put(key, u8);
}

function writeFile(p, data, opts, cb) {
  if (typeof opts === 'function') cb = opts;
  try { writeFileSync(p, data); if (cb) cb(null); } catch (e) { if (cb) cb(e); else throw e; }
}

function appendFileSync(p, data) {
  let old = null;
  try { old = new Uint8Array(readFileSync(p)); } catch (e) { /* 新文件 */ }
  const add = typeof data === 'string' ? utf8Encode(data) : new Uint8Array(data);
  const base = old || new Uint8Array(0);
  const out = new Uint8Array(base.length + add.length);
  out.set(base, 0);
  out.set(add, base.length);
  writeFileSync(p, out);
}

function existsSync(p) {
  const key = norm(p);
  if (cache.has(key)) return true;
  if (dirCache.has(key)) return true;
  if (presetOf(key)) return true;
  if (storage().has(key)) return true;
  const b = bridge();
  if (b) { try { return !!b.exists(key); } catch (e) { return false; } }
  return false;
}

function mkStat(p, size, isFile, isDir, mtimeMs) {
  const t = mtimeMs || Date.now();
  return {
    size, mtimeMs: t, mtime: new Date(t),
    isFile: () => !!isFile, isDirectory: () => !!isDir, isSymbolicLink: () => false,
    path: p, mode: isDir ? 0o40755 : 0o100644,
  };
}

function statSync(p) {
  const key = norm(p);
  const buf = load(key);
  if (buf) return mkStat(key, buf.length, true, false, storage().mtime(key));
  if (dirCache.has(key)) return mkStat(key, 0, false, true);
  const b = bridge();
  if (b) {
    try {
      const s = b.stat(key);
      if (s) {
        if (s.isDirectory) dirCache.add(key);
        return mkStat(key, s.size || 0, !!s.isFile, !!s.isDirectory, s.mtimeMs);
      }
    } catch (e) { /* ignore */ }
  }
  throw enoent(key, 'stat');
}

function renameSync(from, to) {
  const a = norm(from), b = norm(to);
  const buf = load(a);
  if (!buf) throw enoent(a, 'rename');
  cache.set(b, buf);
  cache.delete(a);
  dirCache.add(dirnameOf(b));
  storage().put(b, buf);
  storage().del(a);
}

function unlinkSync(p) {
  const key = norm(p);
  if (!existsSync(key)) throw enoent(key, 'unlink');
  cache.delete(key);
  storage().del(key);
}

function mkdirSync(p) {
  const key = norm(p);
  const parts = key.split('/').filter(Boolean);
  let cur = '';
  for (const seg of parts) {
    cur += '/' + seg;
    dirCache.add(cur);
  }
  const b = bridge();
  if (b) { try { b.mkdir(key); } catch (e) { /* ignore */ } }
}

function readdirSync(p) {
  const key = norm(p);
  const out = new Set(storage().list(key));
  const b = bridge();
  if (b) {
    try {
      const arr = b.list(key);
      if (arr) for (const n of arr) out.add(n);
    } catch (e) { /* ignore */ }
  }
  // 内存里刚写的路径也补上（还没 flush 到 IndexedDB）
  const pfx = key.endsWith('/') ? key : key + '/';
  for (const k of cache.keys()) {
    if (!k.startsWith(pfx)) continue;
    const rest = k.slice(pfx.length);
    if (rest && !rest.includes('/')) out.add(rest);
  }
  return Array.from(out);
}

function copyFileSync(from, to) {
  const a = norm(from), b = norm(to);
  const buf = load(a);
  if (!buf) throw enoent(a, 'copy');
  const cp = new Uint8Array(buf);
  cache.set(b, cp);
  storage().put(b, cp);
}

function rmdirSync(p) {
  try { unlinkSync(p); } catch (e) { /* ignore */ }
}

/* ---- 低层句柄（backup.js 会用，单机模式基本走不到） ---- */
const handles = new Map();
let nextFd = 100;

function openSync(p) {
  const fd = nextFd++;
  handles.set(fd, new Uint8Array(readFileSync(p)));
  return fd;
}
function readSync(fd, buffer, offset, length, position) {
  const src = handles.get(fd);
  if (!src) throw new Error('EBADF');
  const start = position || 0;
  const n = Math.min(length, src.length - start);
  for (let i = 0; i < n; i++) buffer[offset + i] = src[start + i];
  return n;
}
function closeSync(fd) { handles.delete(fd); }
function fsyncSync() { storage().flush(); }

function clearCache() { cache.clear(); dirCache.clear(); }

module.exports = {
  readFileSync, readFile, writeFileSync, writeFile, appendFileSync,
  existsSync, exists: (p, cb) => cb(existsSync(p)),
  statSync, renameSync, unlinkSync, mkdirSync, rmdirSync,
  readdirSync, copyFileSync, openSync, readSync, closeSync, fsyncSync,
  clearCache,
  promises: null,
  constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
};
