// storage.js — WebView 内的文件系统（IndexedDB 后端）
//
// 为什么不用 Android 桥传字节：
//   sql.js 的库在内存里，db.js 每次写操作后 200ms 会把整库 export() 落盘。
//   6.5MB 的库走 JavascriptInterface 要转成 base64 字符串跨桥，一次 200~500ms，
//   抓包时基本每秒都在写，必然卡。IndexedDB 是浏览器原生的二进制存储，
//   写一个 6.5MB 的 Uint8Array 只要十几毫秒，而且异步不阻塞 UI 线程。
//
// 对外是同步接口（fs 需要同步），做法是：启动时一次性把全部文件读进内存，
// 之后读走内存、写改内存 + 异步落盘。

const DB_NAME = 'stzb_fs';
const STORE = 'files';
const VER = 1;

let dbPromise = null;
const mem = new Map();      // path -> Uint8Array
const keys = new Set();     // 已知路径（用于 list/stat）
const meta = new Map();     // path -> { mtimeMs }
let ready = false;
let dirty = new Set();
let flushTimer = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB 不可用')); return; }
    const req = indexedDB.open(DB_NAME, VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
  });
  return dbPromise;
}

function tx(mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let out;
    try { out = fn(store); } catch (e) { reject(e); return; }
    t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

/** 启动时一次性载入全部文件 */
async function init() {
  if (ready) return;
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const t = db.transaction(STORE, 'readonly');
    const store = t.objectStore(STORE);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) { resolve(); return; }
      const k = String(cur.key);
      const v = cur.value;
      if (v instanceof Uint8Array) {
        mem.set(k, v);
      } else if (v && v.bytes) {
        mem.set(k, new Uint8Array(v.bytes));
        meta.set(k, { mtimeMs: v.mtimeMs || Date.now() });
      } else if (v instanceof ArrayBuffer) {
        mem.set(k, new Uint8Array(v));
      }
      keys.add(k);
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  });
  ready = true;
}

function get(key) {
  return mem.get(key) || null;
}
function has(key) {
  return mem.has(key) || keys.has(key);
}
function size(key) {
  const v = mem.get(key);
  return v ? v.length : 0;
}
function mtime(key) {
  const m = meta.get(key);
  return (m && m.mtimeMs) || 0;
}

function put(key, u8, immediate) {
  mem.set(key, u8);
  keys.add(key);
  meta.set(key, { mtimeMs: Date.now() });
  dirty.add(key);
  scheduleFlush(immediate);
}

function del(key) {
  mem.delete(key);
  keys.delete(key);
  meta.delete(key);
  tx('readwrite', (s) => s.delete(key)).catch(() => {});
}

function list(prefix) {
  const p = prefix.endsWith('/') ? prefix : prefix + '/';
  const out = new Set();
  for (const k of keys) {
    if (!k.startsWith(p)) continue;
    const rest = k.slice(p.length);
    if (!rest || rest.includes('/')) continue;
    out.add(rest);
  }
  return Array.from(out);
}

function scheduleFlush(immediate) {
  if (immediate) { flush(); return; }
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; flush(); }, 800);
}

function flush() {
  if (!dirty.size) return;
  const batch = Array.from(dirty);
  dirty = new Set();
  tx('readwrite', (store) => {
    for (const k of batch) {
      const v = mem.get(k);
      if (v) store.put({ bytes: v, mtimeMs: Date.now() }, k);
      else store.delete(k);
    }
  }).catch(() => {
    // 写失败就放回队列，下次再试
    for (const k of batch) dirty.add(k);
  });
}

/** 强制立刻落盘（切后台 / 退出前） */
async function flushNow() {
  flush();
  try { await tx('readonly', () => {}); } catch (e) { /* ignore */ }
}

function clear() {
  mem.clear();
  keys.clear();
  meta.clear();
  return tx('readwrite', (s) => s.clear()).catch(() => {});
}

module.exports = { init, get, has, size, mtime, put, del, list, flush, flushNow, clear, keys, mem };
