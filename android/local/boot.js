// boot.js — 运行模式入口（跑在 WebView 里）
//
// 两种模式，**同一个 APK 里可以随时切**（设置页 → 运行模式）：
//
//   site（默认）—— 业务数据直连网站服务器。
//     **不起本地内核**：本地内核会把 6.5MB 的库整个读进 sql.js 的内存里，
//     又慢又占内存，而且那份库只是打包时的快照，很快就是过时的。
//     抓到的数据由 WsUploader 直接上报到站点，手机和电脑看同一份库。
//
//   local —— 单机模式：把「PC 端那套 Node 服务端」原封不动地拉起来，
//     业务逻辑直接函数调用，没有端口、没有 HTTP、没有进程间通信。
//
// local 模式做的事：
//   1. 给全局补上 process / Buffer / __dirname 这些 Node 才有的东西
//   2. 注入文件系统桥（Android 原生同步读写）
//   3. require server.js —— 它的 bootstrap 会建表、建索引、挂 246 条路由
//   4. 把 app 暴露成 __localApi(method, path, body)，前端直接函数调用

/* eslint-disable no-var */

const log = (m) => { try { console.log(m); } catch (e) { /* ignore */ } };

/**
 * 出厂库版本号。
 * **每次换 server/data.sqlite（重新打进 APK）就把这里 +1**，
 * 否则老用户升级后手机里还是旧库，新出厂库永远灌不进去。
 * （曾经栽在这：seedDatabase 只看 storage.has()，命中就跳过。）
 */
const SEED_VERSION = 'v2-20261101';

const SEED_DB = '/app/data.sqlite';
const SEED_META = '/app/seed.meta';
const SEED_BAK = '/app/data.sqlite.bak';

/** 读取运行模式：site（连网站服务器，默认）/ local（本机内核）。 */
function detectMode() {
  try {
    const b = globalThis.STZB;
    if (b && typeof b.getMode === 'function') {
      const m = String(b.getMode() || '').trim();
      if (m === 'local' || m === 'site') return m;
    }
  } catch (e) { /* 没有原生桥（浏览器里调试） */ }
  // 浏览器里调试：有本地内核就是单机
  return 'local';
}

const MODE = detectMode();
globalThis.__STZB_MODE = MODE;
log('[boot] 运行模式：' + MODE);

if (MODE === 'site') {
  // ─────────────────────────────────────────────── 站点模式
  // 不加载本地内核。前端只需要两个信号：
  //   __localReady —— 「可以开始取数了」（站点模式是立刻就绪）
  //   __localInfo  —— 「服务环境」页要显示的环境信息
  globalThis.__localReady = function () {
    return Promise.resolve({ ok: true, mode: 'site' });
  };
  globalThis.__localInfo = function () {
    return { mode: 'site', dbBytes: 0, bootMs: 0, tables: {}, user: '' };
  };
  log('[boot] 站点模式：本地内核未启动，业务数据全部走网站服务器');
} else {
  // ─────────────────────────────────────────────── 单机模式
  const path = require('./shim/path');

  // 虚拟根：/app 对应 App 私有目录，文件读写由 __STZB_FS 转发到原生
  path.setVirtualRoot('/app');

  // 单机模式标记：backup.js 在打包时被注入了一段判断，看到这个标记就关掉
  // 定时备份与自动备份（数据本来就在手机里，再备份一份纯属浪费空间）
  globalThis.__STZB_MOBILE__ = true;

  // 内置静态文件（武将基础表），直接命中内存，不落地
  globalThis.__STZB_PRESET = require('./_preset');

  globalThis.Buffer = require('./shim/buffer');
  globalThis.process = require('./shim/process');

  // 工作线程要用的模块实例（保证与主流程是同一份，别各自加载一次引擎）
  globalThis.__STZB_MODULES = {
    './sim': require('../../server/sim'),
    './engine-env': require('../../server/sim/engine-env'),
  };
  globalThis.__STZB_WORKER_SRC = require('./_worker-src');

  // 单机模式本来就不做备份（数据就在手机里，App 侧另有「导出数据库」），
  // server.js 那句「首次备份：（0 字节）」留着只会让人以为出错了，直接滤掉。
  const _consoleLog = console.log;
  console.log = function (...args) {
    const first = String((args && args[0]) || '');
    if (first.indexOf('[server] 首次备份') === 0) return;
    _consoleLog.apply(console, args);
  };

  let resolveApp = null;
  let appReject = null;
  const appReady = new Promise((res, rej) => { resolveApp = res; appReject = rej; });
  const T_BOOT = Date.now();

  globalThis.__STZB_ON_APP_READY = (app) => {
    try { setupLocalAuth(); } catch (e) { log('[local] 本地登录态初始化失败: ' + e.message); }
    globalThis.__STZB_BOOT_MS = Date.now() - T_BOOT;
    log('[local] 路由已就绪（' + globalThis.__STZB_BOOT_MS + ' ms）');
    resolveApp(app);
  };

  /**
   * 单机模式没有登录流程：直接给站长签发一个长期 token，写进全局变量，
   * 前端每个请求自动带上，鉴权中间件照常工作（不需要给它开后门）。
   */
  function setupLocalAuth() {
    const db = require('../../server/db');
    const crypto = require('./shim/crypto');
    const admin = db.q.get("SELECT * FROM users WHERE username = 'admin'")
      || db.q.get('SELECT * FROM users ORDER BY id LIMIT 1');
    if (!admin) { log('[local] 没有可用账号，跳过'); return; }

    const FOREVER = '2099-01-01 00:00:00';
    const hit = db.q.get('SELECT token FROM auth_tokens WHERE user_id = ? AND expires_at = ?', admin.id, FOREVER);
    let token = hit && hit.token;
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
      db.q.run('INSERT OR REPLACE INTO auth_tokens (token,user_id,expires_at,created_at) VALUES (?,?,?,?)',
        token, admin.id, FOREVER, now);
    }
    globalThis.__STZB_LOCAL_TOKEN = token;
    log('[local] 本地登录态就绪 user=' + admin.username + ' id=' + admin.id);
  }

  // 启动超时兜底：60 秒还没起来就直接报错，不要一直转圈
  setTimeout(() => {
    appReject(new Error('本地服务启动超时（60s）'));
  }, 60000).unref && setTimeout(() => {}, 0);

  let booted = false;
  function boot() {
    if (booted) return;
    booted = true;
    // 先等文件系统就绪（IndexedDB 全量载入），否则 db.js 会以为库不存在而新建一个空库
    const storage = require('./shim/storage');
    storage.init()
      .then(() => seedDatabase(storage))
      .then(() => {
        log('[local] 存储就绪（IndexedDB）');
        require('../../server/server');
      })
      .catch((e) => {
        if (globalThis.__STZB_FS) {
          log('[local] IndexedDB 不可用，改用原生文件桥：' + e.message);
          require('../../server/server');
        } else {
          log('[local] 存储初始化失败：' + e.message);
          appReject(e);
        }
      });
  }

  /**
   * 出厂库灌入：只在「本机没有库」或「出厂库换版本了」时重灌。
   *
   * 以前是 storage.has(DB) 一命中就跳过 —— 结果老用户升级 APK 之后，
   * 新版打进来的出厂库（6.5MB、几千行战报）永远灌不进去，
   * 手机上一直是那个几百 KB 的残库（战报 125、其它表全是 0）。
   *
   * 现在按版本号判断：版本变了就重灌，旧的备份成 data.sqlite.bak（还能捞回来）。
   * 用户手工导入的库也会被记成当前版本，不会被下一次启动冲掉。
   */
  async function seedDatabase(storage) {
    const have = storage.has(SEED_DB);
    const cur = readSeedMeta(storage);
    if (have && cur && cur.version === SEED_VERSION) return false;   // 已经是这一版

    const buf = await loadSeed();
    if (!buf || !buf.length) {
      log('[local] 取不到出厂数据库，保留现有库（不覆盖）');
      return false;
    }
    // 备份旧的（只留一份）：万一用户在这台手机上攒过东西，还能从设置里导回来
    if (have) {
      try {
        const old = storage.get(SEED_DB);
        if (old && old.length) {
          storage.put(SEED_BAK, old, true);
          log('[local] 旧库已备份到 ' + SEED_BAK);
        }
      } catch (e) { /* 备份失败不阻断 */ }
    }
    storage.put(SEED_DB, buf);
    writeSeedMeta(storage, buf.length);
    await storage.flushNow();
    log('[local] 已灌入出厂数据库 ' + buf.length + ' 字节' + (have ? '（覆盖旧库）' : ''));
    return true;
  }

  function readSeedMeta(storage) {
    try {
      const b = storage.get(SEED_META);
      if (!b || !b.length) return null;
      return JSON.parse(require('./shim/buffer').utf8Decode(b));
    } catch (e) { return null; }
  }

  function writeSeedMeta(storage, size) {
    try {
      const s = JSON.stringify({ version: SEED_VERSION, size: size || 0, at: Date.now() });
      storage.put(SEED_META, require('./shim/buffer').utf8Encode(s));
    } catch (e) { /* ignore */ }
  }

  /** 取出厂数据库：优先原生桥分块读 assets，其次同目录 fetch（浏览器调试用） */
  async function loadSeed() {
    const b = globalThis.STZB;
    if (b && typeof b.seedSize === 'function') {
      try {
        const total = Number(b.seedSize()) || 0;
        if (total > 0) {
          const CHUNK = 128 * 1024;
          const parts = [];
          for (let off = 0; off < total; off += CHUNK) {
            const seg = b.readSeedChunk(off, CHUNK);
            if (!seg) break;
            parts.push(seg);
          }
          const { b64Decode } = require('./shim/buffer');
          const out = b64Decode(parts.join(''));
          if (out && out.length) return out;
        }
      } catch (e) {
        log('[local] 读出厂数据库失败：' + e.message);
      }
    }
    if (typeof fetch === 'function') {
      try {
        const r = await fetch('local/data.sqlite');
        if (r.ok) return new Uint8Array(await r.arrayBuffer());
      } catch (e) { /* 忽略：没有就是没有 */ }
    }
    return null;
  }

  boot();

  /**
   * 前端唯一的调用入口。
   * @param {string} method GET/POST/...
   * @param {string} url    /api/platform/...
   * @param {any}    body   请求体（对象）
   * @returns {Promise<{status:number, body:any}>}
   */
  globalThis.__localApi = async function (method, url, body, headers) {
    const app = await appReady;
    return app.__handle(method, url, body, headers);
  };

  /** 等本地服务起来（前端启动页用） */
  globalThis.__localReady = function () {
    return appReady.then(() => ({ ok: true, mode: 'local' })).catch((e) => ({ ok: false, error: e.message }));
  };

  /** 抓包数据入库：复用 server.js 里的 WS 分发逻辑 */
  globalThis.__localIngest = async function (msg) {
    await appReady;
    const ws = require('./shim/ws');
    if (!ws.hasHandler()) throw new Error('入库通道未就绪');
    return ws.runWsMessage(msg, msg && msg.clientId);
  };

  /** 立即把内存库落盘（切后台 / 退出前调用） */
  globalThis.__localFlush = function () {
    try {
      require('./shim/storage').flush();
      return true;
    } catch (e) {
      return false;
    }
  };

  /** 导出整库（返回 base64），供「导出到手机文件」用 */
  globalThis.__localExportDb = function () {
    try {
      const fs = require('./shim/fs');
      const buf = fs.readFileSync(SEED_DB);
      return require('./shim/buffer').b64Encode(buf);
    } catch (e) {
      return '';
    }
  };

  /** 导入整库（base64），立刻落盘；调用方刷新页面即可生效 */
  globalThis.__localImportDb = function (b64) {
    try {
      const fs = require('./shim/fs');
      const storage = require('./shim/storage');
      const { b64Decode } = require('./shim/buffer');
      const buf = b64Decode(b64);
      if (!buf || buf.length < 1024) return { ok: false, error: '文件太小，不像完整数据库' };
      // SQLite 文件头固定是 "SQLite format 3\0"
      const head = Array.prototype.slice.call(buf, 0, 15).map((c) => String.fromCharCode(c)).join('');
      if (head !== 'SQLite format 3') return { ok: false, error: '不是 SQLite 数据库文件' };
      fs.writeFileSync(SEED_DB, buf);
      fs.fsyncSync();
      // fsyncSync 只保证写进内存缓存，这里再显式推一次 IndexedDB
      if (typeof storage.flush === 'function') storage.flush();
      // 手工导入的库算「当前版本」，别被下一次启动的出厂库冲掉
      writeSeedMeta(storage, buf.length);
      log('[local] 已导入数据库 ' + buf.length + ' 字节');
      return { ok: true, bytes: buf.length };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };

  /**
   * 单机模式概览（「服务环境」页用）。
   * 没有端口、没有进程，所以这里报的是「库文件多大、几张主表多少行」，
   * 而不是远程模式下的地址 / Token / 健康检查。
   */
  globalThis.__localInfo = function () {
    const out = {
      mode: 'local',
      dbBytes: 0,
      bootMs: globalThis.__STZB_BOOT_MS || 0,
      tables: {},
      user: '',
    };
    try {
      out.dbBytes = require('./shim/fs').statSync(SEED_DB).size || 0;
    } catch (e) { out.dbErr = e.message; }
    try {
      const db = require('../../server/db');
      const want = [
        ['战报', 'battle_report_other'],
        ['行军', 'march_point'],
        ['队伍', 'player_team'],
        ['成员', 'team_user'],
        ['同盟', 'alliances'],
      ];
      want.forEach(([label, t]) => {
        try {
          const row = db.q.get('SELECT COUNT(*) AS c FROM ' + t);
          out.tables[label] = row ? row.c : 0;
        } catch (e) { out.tables[label] = null; }
      });
      const u = db.q.get("SELECT username FROM users WHERE username = 'admin'")
        || db.q.get('SELECT username FROM users ORDER BY id LIMIT 1');
      out.user = u ? u.username : '';
    } catch (e) { out.dbErr = out.dbErr || e.message; }
    return out;
  };

  log('[local] boot.js 已加载');
}
