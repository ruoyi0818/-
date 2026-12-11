// seed_refresh_check.js —— 出厂库「按版本刷新」自测
//
// 背景（真机踩出来的坑）：
//   以前 seedDatabase 只看 storage.has('/app/data.sqlite')，命中就跳过。
//   结果老用户升级 APK 之后，新版打进来的出厂库（6.5MB、几千行战报）
//   永远灌不进去，手机上一直是几百 KB 的残库（战报 125、其它表全 0）。
//   现在改成按版本号判断：版本变了就重灌，旧的备份成 data.sqlite.bak。
//
// 这个脚本把 boot.js 放进 vm 里跑，storage 换成内存 Map，
// 依次验证：首次灌入 / 同版本不重灌 / 旧版本重灌并备份 / 手工导入不被冲掉。

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HERE = __dirname;
const BOOT = path.resolve(HERE, '..', 'local', 'boot.js');
const BUFFER = path.resolve(HERE, '..', 'local', 'shim', 'buffer.js');

const SEED_BYTES = 4096;                 // 假出厂库大小
const SEED_FILL = 0x53;                  // 'S'
const SEED_VERSION = (fs.readFileSync(BOOT, 'utf8').match(/SEED_VERSION\s*=\s*'([^']+)'/) || [])[1];

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

/* ---------------- 内存版 storage（替掉 IndexedDB） ---------------- */
function makeStorage(initial) {
  const mem = new Map();
  if (initial) for (const k in initial) mem.set(k, initial[k]);
  const flushed = [];
  return {
    mem, flushed,
    init: () => Promise.resolve(),
    get: (k) => mem.get(k) || null,
    has: (k) => mem.has(k),
    size: (k) => (mem.get(k) ? mem.get(k).length : 0),
    put: (k, u8) => { mem.set(k, u8); },
    del: (k) => { mem.delete(k); },
    flush: () => { },
    flushNow: async () => { flushed.push(1); },
    clear: () => { mem.clear(); },
    list: () => [],
    keys: mem.keys(),
  };
}

/* ---------------- 造一个 WebView 沙箱 ---------------- */
function bootBrain(storage, opts) {
  opts = opts || {};
  const sandbox = {
    console: { log: () => { }, warn: () => { }, error: () => { } },
    setTimeout, clearTimeout, Promise, Date, JSON, Object, Array, String, Number,
    Math, Error, isFinite, parseInt, parseFloat, TextEncoder, TextDecoder,
    Uint8Array, ArrayBuffer, RegExp, Date, Map, Set,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.indexedDB = undefined;

  let seedReads = 0;
  sandbox.STZB = {
    getMode: () => (opts.mode || 'local'),
    getStatus: () => JSON.stringify({ mode: opts.mode || 'local' }),
    seedSize: () => SEED_BYTES,
    readSeedChunk: (off, len) => {
      seedReads++;
      const n = Math.min(len, SEED_BYTES - off);
      if (n <= 0) return '';
      const b = new Uint8Array(n).fill(SEED_FILL);
      return Buffer.from(b).toString('base64');
    },
  };

  const bufferMod = require(BUFFER);
  const stubs = {
    './shim/path': { setVirtualRoot: () => { } },
    './_preset': {},
    './shim/buffer': bufferMod,
    './shim/process': { env: {}, argv: [], platform: 'android', version: 'v20' },
    './shim/storage': storage,
    './shim/crypto': { randomBytes: (n) => new Uint8Array(n).fill(1) },
    './shim/ws': { hasHandler: () => true, runWsMessage: async () => ({}) },
    './shim/fs': {
      statSync: () => ({ size: (storage.get('/app/data.sqlite') || { length: 0 }).length }),
      readFileSync: (p) => storage.get(p) || new Uint8Array(0),
      writeFileSync: (p, buf) => storage.put(p, buf),
      fsyncSync: () => { },
    },
    '../../server/sim': {},
    '../../server/sim/engine-env': {},
    './_worker-src': {},
    '../../server/db': {
      q: {
        get: (sql) => (String(sql).includes('FROM users') ? { id: 1, username: 'admin' } : { c: 7 }),
        run: () => { },
      },
    },
    '../../server/server': () => {
      // 模拟 server.js 的 bootstrap：路由就绪后回调 __STZB_ON_APP_READY
      setTimeout(() => {
        sandbox.__STZB_ON_APP_READY({ __handle: async () => ({ status: 200, body: { ok: true } }) });
      }, 0);
    },
  };
  const req = (name) => {
    if (stubs[name]) return stubs[name];
    throw new Error('测试沙箱里没有这个模块：' + name);
  };

  const ctx = vm.createContext(sandbox);
  ctx.require = req;
  vm.runInContext(fs.readFileSync(BOOT, 'utf8'), ctx, { filename: 'boot.js' });
  return { sandbox, seedReads: () => seedReads };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async function main() {
  console.log('出厂库版本：' + SEED_VERSION + '\n');

  /* ---- 1. 首次启动：库里没有 /app/data.sqlite → 应该灌入 ---- */
  console.log('[1] 首次启动');
  let st = makeStorage(null);
  let b = bootBrain(st);
  await wait(120);
  ok('出厂库已灌入', st.has('/app/data.sqlite'), 'keys=' + [...st.mem.keys()].join(','));
  ok('出厂库大小正确', st.size('/app/data.sqlite') === SEED_BYTES, 'size=' + st.size('/app/data.sqlite'));
  ok('版本标记已写入', st.has('/app/seed.meta'));
  const meta = JSON.parse(Buffer.from(st.get('/app/seed.meta')).toString('utf8'));
  ok('版本号对得上', meta.version === SEED_VERSION, JSON.stringify(meta));
  ok('单机内核已启动', typeof b.sandbox.__localApi === 'function');
  ok('__localReady 可用', typeof b.sandbox.__localReady === 'function');

  /* ---- 2. 同版本再启动：不该重灌（否则每次开 App 都白写 6.5MB） ---- */
  console.log('\n[2] 同版本二次启动');
  const st2 = makeStorage({
    '/app/data.sqlite': st.get('/app/data.sqlite'),
    '/app/seed.meta': st.get('/app/seed.meta'),
  });
  const before = st2.get('/app/data.sqlite').slice(0, 8);
  b = bootBrain(st2);
  await wait(120);
  ok('没有重新读取出厂库', b.seedReads() === 0, 'seedReads=' + b.seedReads());
  ok('数据库没被覆盖', Buffer.compare(Buffer.from(before), Buffer.from(st2.get('/app/data.sqlite').slice(0, 8))) === 0);

  /* ---- 3. 旧版本（老用户升级）：应该重灌，并备份旧库 ---- */
  console.log('\n[3] 老用户升级（版本号是旧的）');
  const oldMeta = Buffer.from(JSON.stringify({ version: 'v0-old', size: 100, at: 1 })).toString('base64');
  const st3 = makeStorage({
    '/app/data.sqlite': new Uint8Array(100).fill(0x41),
    '/app/seed.meta': new Uint8Array(Buffer.from(oldMeta, 'base64')),
  });
  b = bootBrain(st3);
  await wait(150);
  ok('重新读取了出厂库', b.seedReads() > 0, 'seedReads=' + b.seedReads());
  ok('数据库已换成新版出厂库', st3.size('/app/data.sqlite') === SEED_BYTES, 'size=' + st3.size('/app/data.sqlite'));
  ok('旧库已备份成 data.sqlite.bak', st3.has('/app/data.sqlite.bak'),
    'keys=' + [...st3.mem.keys()].join(','));
  ok('备份内容是旧库', st3.size('/app/data.sqlite.bak') === 100);
  const meta3 = JSON.parse(Buffer.from(st3.get('/app/seed.meta')).toString('utf8'));
  ok('版本标记已更新', meta3.version === SEED_VERSION);

  /* ---- 4. 没有版本标记的老库（最早的版本）→ 也要重灌 ---- */
  console.log('\n[4] 最老的一批用户（没有版本标记）');
  const st4 = makeStorage({ '/app/data.sqlite': new Uint8Array(100).fill(0x41) });
  b = bootBrain(st4);
  await wait(150);
  ok('重新读取了出厂库', b.seedReads() > 0, 'seedReads=' + b.seedReads());
  ok('数据库已换成新版出厂库', st4.size('/app/data.sqlite') === SEED_BYTES);

  /* ---- 5. 手工导入的库不能被下一次启动冲掉 ---- */
  console.log('\n[5] 用户手工导入电脑端的库');
  const curMeta = Buffer.from(JSON.stringify({ version: SEED_VERSION, size: SEED_BYTES, at: 1 })).toString('base64');
  const st5 = makeStorage({
    '/app/data.sqlite': new Uint8Array(SEED_BYTES).fill(SEED_FILL),
    '/app/seed.meta': new Uint8Array(Buffer.from(curMeta, 'base64')),
  });
  b = bootBrain(st5);
  await wait(120);
  ok('同版本不重灌', b.seedReads() === 0, 'seedReads=' + b.seedReads());
  // 模拟「设置 → 导入 data.sqlite」：__localImportDb 会写 meta
  const imported = Buffer.from('SQLite format 3\0' + 'x'.repeat(2000)).toString('base64');
  const r = b.sandbox.__localImportDb(imported);
  ok('导入成功', r && r.ok === true, JSON.stringify(r));
  ok('导入后库已换成新文件', st5.size('/app/data.sqlite') === 2016, 'size=' + st5.size('/app/data.sqlite'));
  const meta5 = JSON.parse(Buffer.from(st5.get('/app/seed.meta')).toString('utf8'));
  ok('导入后版本标记跟着更新', meta5.version === SEED_VERSION, JSON.stringify(meta5));
  ok('导入后记下了新库大小', meta5.size === 2016, 'size=' + meta5.size);

  /* ---- 6. 站点模式：根本不碰本地库 ---- */
  console.log('\n[6] 站点模式');
  const st6 = makeStorage(null);
  b = bootBrain(st6, { mode: 'site' });
  await wait(120);
  ok('没有加载本地内核', typeof b.sandbox.__localApi !== 'function');
  ok('没有灌出厂库', !st6.has('/app/data.sqlite'), 'keys=' + [...st6.mem.keys()].join(','));
  ok('__localReady 立刻可用', typeof b.sandbox.__localReady === 'function');
  const ready = await b.sandbox.__localReady();
  ok('__localReady 返回 ok', ready && ready.ok === true && ready.mode === 'site', JSON.stringify(ready));
  ok('__localInfo 报告站点模式', b.sandbox.__localInfo().mode === 'site');

  console.log('\n────────────────────────────');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('自测异常：', e && e.stack || e);
  process.exit(1);
});
