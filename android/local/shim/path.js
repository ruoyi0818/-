// path.js — 浏览器版 path（POSIX 语义）
// server/ 里只用到 join / resolve / dirname / basename / extname / sep / normalize / relative / isAbsolute
// 这里的路径都是「虚拟路径」，真正的落盘由 fs.js 转成 Android 私有目录。

const SEP = '/';

function normalizeArray(parts, allowAboveRoot) {
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p || p === '.') continue;
    if (p === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (allowAboveRoot) out.push('..');
    } else {
      out.push(p);
    }
  }
  return out;
}

function normalize(p) {
  if (typeof p !== 'string') throw new TypeError('Path must be a string');
  if (p === '') return '.';
  const isAbs = p.charAt(0) === '/';
  const trailing = p.charAt(p.length - 1) === '/';
  let s = normalizeArray(p.split('/'), !isAbs).join('/');
  if (!s && !isAbs) s = '.';
  if (s && trailing) s += '/';
  return (isAbs ? '/' : '') + s;
}

function join() {
  const parts = [];
  for (let i = 0; i < arguments.length; i++) {
    const a = arguments[i];
    if (typeof a !== 'string') throw new TypeError('Path must be a string');
    if (a) parts.push(a);
  }
  if (!parts.length) return '.';
  return normalize(parts.join('/'));
}

function resolve() {
  let resolved = '';
  let isAbs = false;
  for (let i = arguments.length - 1; i >= -1 && !isAbs; i--) {
    const p = i >= 0 ? arguments[i] : VROOT();
    if (typeof p !== 'string') throw new TypeError('Path must be a string');
    if (!p) continue;
    resolved = p + '/' + resolved;
    isAbs = p.charAt(0) === '/';
  }
  resolved = normalizeArray(resolved.split('/'), !isAbs).join('/');
  return (isAbs ? '/' : '') + resolved || (isAbs ? '/' : '.');
}

// 虚拟根目录：由 boot 注入（Android 上是 App 私有目录）
let _vroot = '/app';
function VROOT() { return _vroot; }
function setVirtualRoot(p) { _vroot = p || '/app'; }

function dirname(p) {
  if (typeof p !== 'string') throw new TypeError('Path must be a string');
  if (!p) return '.';
  const hasRoot = p.charAt(0) === '/';
  const end = p.length - 1;
  let matched = false;
  for (let i = end; i >= 1; i--) {
    if (p.charAt(i) === '/') {
      if (!matched) { matched = true; continue; }
      return (hasRoot && i === 1 ? '/' : p.slice(0, i)) || '/';
    }
  }
  if (matched) return hasRoot ? '/' : '.';
  return hasRoot ? '/' : '.';
}

function basename(p, ext) {
  if (typeof p !== 'string') throw new TypeError('Path must be a string');
  let b = p;
  const s = b.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  if (i >= 0) b = s.slice(i + 1);
  else b = s;
  if (ext && b.slice(-ext.length) === ext && b !== ext) b = b.slice(0, -ext.length);
  return b || '';
}

function extname(p) {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  if (i <= 0) return '';
  return b.slice(i);
}

function isAbsolute(p) { return typeof p === 'string' && p.charAt(0) === '/'; }

function relative(from, to) {
  const f = resolve(from).split('/').filter(Boolean);
  const t = resolve(to).split('/').filter(Boolean);
  let i = 0;
  while (i < f.length && i < t.length && f[i] === t[i]) i++;
  const up = new Array(f.length - i).fill('..');
  return up.concat(t.slice(i)).join('/') || '';
}

function parse(p) {
  const root = isAbsolute(p) ? '/' : '';
  const dir = dirname(p);
  const base = basename(p);
  const ext = extname(p);
  return { root, dir: dir === '.' ? '' : dir, base, ext, name: ext ? base.slice(0, -ext.length) : base };
}

function format(o) {
  const dir = o.dir || o.root || '';
  const base = o.base || ((o.name || '') + (o.ext || ''));
  return dir ? (dir === o.root ? dir + base : dir + '/' + base) : base;
}

module.exports = {
  sep: SEP,
  delimiter: ':',
  normalize, join, resolve, dirname, basename, extname,
  isAbsolute, relative, parse, format,
  posix: null,
  win32: null,
  setVirtualRoot,
  getVirtualRoot: VROOT,
};
module.exports.posix = module.exports;
module.exports.win32 = module.exports;
