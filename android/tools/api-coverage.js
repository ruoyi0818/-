// 接口覆盖比对：把安卓前端实际调用的每个后端路径，和内置服务端注册的路由做一次对账。
// 用法：node tools/api-coverage.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ASSETS = path.join(ROOT, 'app/src/main/assets');
const SERVER = path.join(ROOT, 'embedded/server');

/* ---------- 1) 服务端路由 ---------- */
function routesOf(file, prefix) {
  const src = fs.readFileSync(file, 'utf8');
  const out = [];
  const re = /router\.(get|post|put|delete|patch)\(\s*['"`]([^'"`]+)['"`]/g;
  let m;
  while ((m = re.exec(src))) {
    out.push({ method: m[1].toUpperCase(), p: prefix + m[2] });
  }
  return out;
}

const mounts = [
  ['api/game.js', '/game'],
  ['lineups.js', '/game/lineups'],
  ['api/role.js', '/role'],
  ['api/home.js', '/api/home'],
  ['api/sim.js', '/api/sim'],
  ['admin.js', '/api/platform/admin'],
  ['music.js', '/api/platform/music'],
  ['compare.js', '/api/platform/compare'],
  ['search.js', '/api/platform'],
  ['trend.js', '/api/platform'],
  ['alert.js', '/api/platform'],
  ['weekly.js', '/api/platform'],
  ['league.js', '/api/platform'],
  ['clientlog.js', '/api/platform'],
  ['march.js', '/api/platform'],
  ['features.js', '/api/platform'],
];

let routes = [];
for (const [f, prefix] of mounts) {
  const p = path.join(SERVER, f);
  if (!fs.existsSync(p)) continue;
  routes = routes.concat(routesOf(p, prefix));
}
console.log('服务端路由：' + routes.length + ' 条');

/* ---------- 2) 前端调用 ---------- */
const NS = { g: '', p: '/api/platform', s: '/api/sim', h: '/api/home', r: '/role' };
const calls = new Map();
for (const f of fs.readdirSync(path.join(ASSETS, 'js'))) {
  if (!f.endsWith('.js')) continue;
  const src = fs.readFileSync(path.join(ASSETS, 'js', f), 'utf8');
  const re = /\b(g|p|s|h|r)(Get|Post|Put|Del)\(\s*'([^']*)'/g;
  let m;
  while ((m = re.exec(src))) {
    const full = (NS[m[1]] || '') + m[3];
    const key = m[2].toUpperCase().replace('DEL', 'DELETE') + ' ' + full;
    if (!calls.has(key)) calls.set(key, f);
  }
  // apiAsync 直接写的绝对路径
  const re2 = /apiAsync\(\s*'(GET|POST|PUT|DELETE)'\s*,\s*'([^']*)'/g;
  while ((m = re2.exec(src))) {
    const key = m[1] + ' ' + m[2];
    if (!calls.has(key)) calls.set(key, f);
  }
}
console.log('前端调用：' + calls.size + ' 个路径（含动态片段）');

/* ---------- 3) 对账（把 :id 这类动态段归一） ---------- */
function norm(p) {
  return p.replace(/\$\{[^}]*\}/g, ':x')
    .replace(/(^|\/)\d+(?=\/|$)/g, '/:x')
    .replace(/\/[0-9a-f]{16,}/g, '/:x')
    .replace(/\/{2,}/g, '/')
    .replace(/\/$/, '') || '/';
}
const table = routes.map(r => ({ method: r.method, key: norm(r.p) }));
const exact = new Set(table.map(r => r.method + ' ' + r.key));
const anys = new Map();
for (const r of table) {
  const k = r.method + ' ' + r.key;
  anys.set(k, true);
}

const missing = [];
for (const [key, file] of calls) {
  const [method, p] = key.split(' ');
  const n = norm(p);
  if (exact.has(method + ' ' + n)) continue;
  // 允许「父路径 + 子段」命中（前端有 `/alliances/${id}/members` 这类拼接）
  let hit = false;
  for (const r of table) {
    if (r.method !== method) continue;
    if (n.startsWith(r.key + '/')) { hit = true; break; }
  }
  if (!hit) missing.push(file + '  →  ' + method + ' ' + p);
}

console.log('\n对不上的调用：' + missing.length);
missing.forEach(x => console.log('  ' + x));
