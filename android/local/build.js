// build.js — 把 server/ 整套打包成浏览器可执行的单文件 bundle
//
// 关键点：server/ 的源码一行都不改。这里只做四件事：
//   1. alias：把 Node 内置模块（fs/crypto/express/http/ws/vm/...）换成 local/shim/ 下的实现
//   2. define：__dirname 固定成虚拟根 /app
//   3. text loader：把两个 worker 脚本与 sql.js 的 wasm 内联成字符串
//   4. 输出 IIFE，加载即启动

const fs = require('fs');
const path = require('path');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..');          // 网站主体和抓包解析工具/
const SERVER = path.join(ROOT, 'server');
const LOCAL = HERE;
const SRC = path.join(LOCAL, '_src');
const VENDOR = path.join(LOCAL, '_vendor');

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function copyIfExists(from, to) {
  if (!fs.existsSync(from)) { console.warn('  [skip] 不存在:', from); return false; }
  fs.copyFileSync(from, to);
  return true;
}

/* ---------- 1) 准备内联资源 ---------- */
ensureDir(SRC);
ensureDir(VENDOR);

console.log('[1/4] 收集 worker 源码与静态资源');
copyIfExists(path.join(SERVER, 'sim', 'lineup-worker.js'), path.join(SRC, 'lineup-worker.txt'));
copyIfExists(path.join(SERVER, 'sim-worker.js'), path.join(SRC, 'sim-worker.txt'));
// 这两个 json 是 march_fp 的武将基础表（21KB），直接内联进虚拟文件系统
copyIfExists(path.join(SERVER, 'hero_speed.json'), path.join(SRC, 'hero_speed.txt'));
copyIfExists(path.join(SERVER, 'hero_quality.json'), path.join(SRC, 'hero_quality.txt'));

// 推演引擎三件套：本来就是网页里直接跑的纯前端 JS，内联后不用再读任何外部文件
const SIMJS = path.join(ROOT, 'web', 'simulator', 'js');
copyIfExists(path.join(SIMJS, 'data.js'), path.join(SRC, 'engine-data.txt'));
copyIfExists(path.join(SIMJS, 'engine.js'), path.join(SRC, 'engine.txt'));
copyIfExists(path.join(SIMJS, 'compare-metrics.js'), path.join(SRC, 'compare-metrics.txt'));

console.log('[2/4] 内联 sql.js 的 wasm');
const wasmPath = path.join(SERVER, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
const sqlJsPath = path.join(SERVER, 'node_modules', 'sql.js', 'dist', 'sql-wasm.js');
if (!fs.existsSync(wasmPath) || !fs.existsSync(sqlJsPath)) {
  console.error('找不到 sql.js，请先按原样保留 server/node_modules/sql.js/dist/');
  process.exit(1);
}
// wasm 转 base64 内联：省掉运行时的文件定位与加载，也不会有 MIME / 路径问题
fs.writeFileSync(path.join(SRC, 'sql-wasm.txt'), fs.readFileSync(wasmPath).toString('base64'));
copyIfExists(sqlJsPath, path.join(VENDOR, 'sql-wasm.js'));

// worker 源码索引
fs.writeFileSync(path.join(LOCAL, '_worker-src.js'), [
  "// 由 build.js 自动生成，请勿手工修改",
  "module.exports = {",
  "  'lineup-worker.js': require('./_src/lineup-worker.txt'),",
  "  'sim-worker.js': require('./_src/sim-worker.txt'),",
  "};",
  "",
].join('\n'), 'utf8');

// 内置静态文件（虚拟路径 -> 内容）
fs.writeFileSync(path.join(LOCAL, '_preset.js'), [
  "// 由 build.js 自动生成，请勿手工修改",
  "module.exports = {",
  "  '/app/hero_speed.json': require('./_src/hero_speed.txt'),",
  "  '/app/hero_quality.json': require('./_src/hero_quality.txt'),",
  "  '/web/simulator/js/data.js': require('./_src/engine-data.txt'),",
  "  '/web/simulator/js/engine.js': require('./_src/engine.txt'),",
  "  '/web/simulator/js/compare-metrics.js': require('./_src/compare-metrics.txt'),",
  "};",
  "",
].join('\n'), 'utf8');

/* ---------- 2) 打包 ---------- */
console.log('[3/4] 打包');

let esbuild;
try {
  esbuild = require('esbuild');
} catch (e) {
  // 允许放在 tools/ 下
  esbuild = require(path.join(ROOT, 'android-client', 'tools', 'node_modules', 'esbuild'));
}

const SHIM = (n) => path.join(LOCAL, 'shim', n + '.js');

const alias = {
  path: SHIM('path'),
  fs: SHIM('fs'),
  crypto: SHIM('crypto'),
  vm: SHIM('vm'),
  os: SHIM('os'),
  net: SHIM('net'),
  tls: SHIM('tls'),
  http: SHIM('http'),
  https: SHIM('http'),
  ws: SHIM('ws'),
  cors: SHIM('cors'),
  express: SHIM('express'),
  worker_threads: SHIM('worker_threads'),
  buffer: SHIM('buffer'),
  util: SHIM('util'),
  'sql.js': SHIM('sql'),
  // sql.js 的 wasm 里带了 node 分支，统一拦到 shim
  'node:fs': SHIM('fs'),
  'node:crypto': SHIM('crypto'),
  'node:path': SHIM('path'),
  'node:os': SHIM('os'),
  'node:http': SHIM('http'),
  'node:worker_threads': SHIM('worker_threads'),
};

const outfile = path.join(LOCAL, 'dist', 'brain.js');
ensureDir(path.dirname(outfile));

// 手机端不做服务端备份（App 侧直接导出 sqlite 文件更可靠，也不用在手机上多写一份 6MB）。
// 用打包时注入的方式关掉，server/backup.js 源码不动。
const mobilePatch = {
  name: 'mobile-patch',
  setup(build) {
    build.onLoad({ filter: /[\\/]server[\\/]backup\.js$/ }, async (args) => {
      const src = fs.readFileSync(args.path, 'utf8');
      const inject = `
/* --- 单机模式注入：关掉调度器与自动备份（App 侧自己做导出） --- */
if (globalThis.__STZB_MOBILE__) {
  module.exports.startScheduler = function () {
    return { doHourly: function () {}, doDaily: function () {}, status: function () { return { enabled: false }; } };
  };
  module.exports.startupSelfCheck = function () {
    return { ok: true, message: '单机模式：跳过备份自检（数据直接在手机本地）' };
  };
  module.exports.listBackups = function () { return []; };
  module.exports.createBackup = function () { return { file: '', bytes: 0, skipped: true }; };
}
`;
      return { contents: src + inject, loader: 'js', resolveDir: args.resolveDir };
    });
  },
};

esbuild.build({
  entryPoints: [path.join(LOCAL, 'boot.js')],
  outfile,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  charset: 'utf8',
  legalComments: 'none',
  minify: false,          // 先不压，报错好定位；确认稳定后再开
  sourcemap: false,
  alias,
  plugins: [mobilePatch],
  loader: { '.txt': 'text' },
  define: {
    __dirname: '"/app"',
    __filename: '"/app/boot.js"',
    global: 'globalThis',
  },
  logLevel: 'info',
}).then(() => {
  const size = fs.statSync(outfile).size;
  // 直接投放到 App 的 assets，省一次手工拷贝
  const assetsDir = path.join(ROOT, 'android-client', 'app', 'src', 'main', 'assets', 'local');
  ensureDir(assetsDir);
  const target = path.join(assetsDir, 'brain.js');
  fs.copyFileSync(outfile, target);
  console.log('[4/4] 完成:', outfile, (size / 1048576).toFixed(2) + 'MB');
  console.log('      已投放:', target);

  // 出厂数据库：把电脑端当前的 data.sqlite 一起打进 APK，
  // 首次启动由 boot.js 灌进 IndexedDB。之后 App 内的改动不再回写这个文件。
  const seedSrc = path.join(SERVER, 'data.sqlite');
  const seedDst = path.join(assetsDir, 'data.sqlite');
  if (fs.existsSync(seedSrc)) {
    fs.copyFileSync(seedSrc, seedDst);
    console.log('      出厂数据库:', (fs.statSync(seedDst).size / 1048576).toFixed(2) + 'MB →', seedDst);
  } else if (fs.existsSync(seedDst)) {
    console.log('      出厂数据库: 沿用已有的 assets/local/data.sqlite（server/data.sqlite 不存在）');
  } else {
    console.log('      出厂数据库: 无（首次启动会建空库，可在设置里导入）');
  }
}).catch((e) => {
  console.error(e);
  process.exit(1);
});
